import type { CommitInfo, GitRangeCommit, History, Id, ReleaseInfo, RefEntity, Workspace } from "@everdoc/ir";
import { resolvedRepoWebUrl, type ResolvedConfig } from "@everdoc/sdk";
import { spawn } from "node:child_process";
import { git } from "./git.js";
import { compareVersions, type ChannelLock } from "./resolve.js";

const MAX_RELEASES_PER_CHANNEL = 10;
const MAX_COMMITS = 400;
const MAX_ENTITIES_PER_COMMIT = 40;
const BRANCH_COMMITS = 50;

interface TagInfo {
  name: string;
  commit: string;
  date: string;
}

function listTagsWithDates(repo: string): TagInfo[] {
  const out = git(repo, [
    "for-each-ref",
    "--format=%(refname:strip=2)%00%(objectname)%00%(*objectname)%00%(creatordate:iso-strict)%00%(*committerdate:iso-strict)%00%(committerdate:iso-strict)",
    "refs/tags",
  ]);
  return out
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const [name, object, peeled, creator, peeledDate, ownDate] = line.split("\0");
      return { name: name as string, commit: peeled || (object as string), date: (peeledDate || ownDate || creator) as string };
    });
}

/** Parses a conventional-commit subject: `type(scope)!: subject (#123)`. */
export function parseConventional(subject: string, body = ""): Pick<CommitInfo, "type" | "scope" | "breaking" | "pr"> {
  const out: Pick<CommitInfo, "type" | "scope" | "breaking" | "pr"> = {};
  const match = /^(\w+)(?:\(([^)]+)\))?(!)?:\s*\S/.exec(subject);
  if (match) {
    out.type = (match[1] as string).toLowerCase();
    if (match[2]) out.scope = (match[2] as string).trim();
    if (match[3]) out.breaking = true;
  }
  if (/^BREAKING[ -]CHANGE:/m.test(body)) out.breaking = true;
  const pr = /\(#(\d+)\)\s*$/.exec(subject) ?? /^Merge pull request #(\d+)/.exec(subject);
  if (pr) out.pr = Number(pr[1]);
  return out;
}

export interface HistoryInput {
  repoDir: string;
  config: ResolvedConfig;
  lock: ChannelLock;
  committedAt: string;
  entities: readonly RefEntity[];
  workspaceOf(path: string): Workspace | undefined;
}

/**
 * Releases of every tag channel (up to the snapshot's commit date) and the
 * commits since the previous release on the snapshot's own channel, with
 * conventional-commit metadata, subsystem, and touched entities.
 */
export function collectHistory(input: HistoryInput): History {
  const { config, lock, repoDir } = input;
  const tags = listTagsWithDates(repoDir);
  const cutoff = Date.parse(input.committedAt);
  const releases: ReleaseInfo[] = [];
  const web = input.config.privacy?.stripSourceLinks ? undefined : resolvedRepoWebUrl(input.config.repo);
  for (const channel of config.channels) {
    if (channel.kind !== "tag") continue;
    const matching = tags
      .filter((tag) => channel.pattern.test(tag.name) && Date.parse(tag.date) <= cutoff)
      .sort((a, b) => compareVersions(b.name, a.name))
      .slice(0, MAX_RELEASES_PER_CHANNEL + 1);
    matching.slice(0, MAX_RELEASES_PER_CHANNEL).forEach((tag, index) => {
      const release: ReleaseInfo = { tag: tag.name, channel: channel.name, commit: tag.commit, date: tag.date };
      const previous = matching[index + 1];
      if (previous) release.previousTag = previous.name;
      if (tag.name.includes("-")) release.prerelease = true;
      if (web && /^https?:\/\/(www\.)?github\.com\//.test(web)) release.url = `${web}/releases/tag/${encodeURIComponent(tag.name)}`;
      releases.push(release);
    });
  }
  releases.sort((a, b) => Date.parse(b.date) - Date.parse(a.date) || (a.tag < b.tag ? 1 : -1));

  const range = lock.previous ? [`${lock.previous.commit}..${lock.commit}`] : [`-n${BRANCH_COMMITS}`, lock.commit];
  const raw = git(repoDir, ["log", "--no-merges", LOG_FORMAT, "--name-only", `--max-count=${MAX_COMMITS}`, ...range]);
  const toCommit = commitResolver(config, input.entities, input.workspaceOf);
  const commits = parseLog(raw).map((record) => toCommit(record).commit);
  return { releases, commits };
}

/**
 * Actual per-release commit membership from git ancestry: for each release in ascending
 * version order, the full `rev-list` of its tag, first-containing-release wins. This is the
 * only correct answer for late-merged branches (a commit authored before `v1.0.0` but merged
 * into `v1.1.0` belongs to `v1.1.0` no matter its date) and for maintenance tags cut after
 * newer majors (`v1.0.1` tagged after `v2.0.0` does not contain trunk commits).
 *
 * Purely in-memory: the map is passed to the changelog builder but never persisted.
 */
export function collectReleaseMembership(repoDir: string, releases: readonly ReleaseInfo[]): Map<string, string> {
  const membership = new Map<string, string>();
  const ordered = [...releases].sort((a, b) => compareVersions(a.tag.replace(/^v/, ""), b.tag.replace(/^v/, "")) || (a.tag < b.tag ? -1 : 1));
  for (const release of ordered) {
    const out = git(repoDir, ["rev-list", "--no-merges", release.commit], { env: NO_LAZY_FETCH, allowFailure: true });
    for (const sha of out.split("\n").filter(Boolean)) {
      if (!membership.has(sha)) membership.set(sha, release.tag);
    }
  }
  return membership;
}

export interface ChangeRecord {
  sha: string;
  /** ISO-8601 committer date. */
  date: string;
  subject: string;
  body: string;
  /** Repository-relative paths the commit touched. */
  files: string[];
}

/**
 * The last `maxCommits` non-merge commits reachable from `commit` (newest first) with the files
 * each touched. Read-only and offline: rename detection (which needs blobs) is off and lazy
 * fetching is disabled, so partial clones never download anything.
 */
export function readChangeLog(repoDir: string, commit: string, maxCommits: number): ChangeRecord[] {
  const raw = git(repoDir, ["-c", "core.quotepath=off", "log", "--no-merges", "--no-renames", LOG_FORMAT, "--name-only", `--max-count=${maxCommits}`, commit], { env: { GIT_NO_LAZY_FETCH: "1" } });
  return parseLog(raw).map(({ sha, date, subject, body, files }) => ({ sha, date, subject, body, files }));
}

const LOG_FORMAT = "--format=%x01%H%x00%cI%x00%an%x00%s%x00%b%x02";

interface LogRecord {
  sha: string;
  date: string;
  author: string;
  subject: string;
  body: string;
  files: string[];
  /** Blob SHAs per file (`--raw` output only): `[before, after]`, all-zero when absent. */
  blobs: Map<string, [string, string]>;
}

/** Parses `git log` output produced with {@link LOG_FORMAT} and `--name-only` or `--raw`. */
function parseLog(raw: string): LogRecord[] {
  const records: LogRecord[] = [];
  for (const chunk of raw.split("\x01")) {
    if (!chunk.trim()) continue;
    const [header, filesPart = ""] = chunk.split("\x02");
    const [sha, date, author = "", subject = "", body = ""] = (header as string).split("\0");
    if (!sha || !date) continue;
    const files: string[] = [];
    const blobs = new Map<string, [string, string]>();
    for (const line of filesPart.split("\n")) {
      if (!line.trim()) continue;
      if (line.startsWith(":")) {
        // :<mode> <mode> <before> <after> <status>\t<path>
        const tab = line.indexOf("\t");
        const [, , before, after] = line.slice(1, tab).split(" ");
        const path = line.slice(tab + 1);
        files.push(path);
        blobs.set(path, [before ?? "", after ?? ""]);
      } else {
        files.push(line.trim());
      }
    }
    records.push({ sha, date, author, subject, body, files, blobs });
  }
  return records;
}

/** Turns log records into {@link CommitInfo}: conventional metadata, subsystem, and touched entities. */
function commitResolver(
  config: Pick<ResolvedConfig, "subsystems">,
  entities: readonly RefEntity[],
  workspaceOf: (path: string) => Workspace | undefined,
): (record: LogRecord) => { commit: CommitInfo } {
  const entitiesByFile = new Map<string, Id[]>();
  for (const entity of entities) {
    let list = entitiesByFile.get(entity.source.path);
    if (!list) entitiesByFile.set(entity.source.path, (list = []));
    if (!list.includes(entity.id)) list.push(entity.id);
  }
  return (record) => {
    const commit: CommitInfo = { sha: record.sha, subject: record.subject, date: record.date, ...parseConventional(record.subject, record.body) };
    if (record.author) commit.author = record.author;
    const workspaceCounts = new Map<string, number>();
    const touched = new Set<Id>();
    for (const file of record.files) {
      const workspace = workspaceOf(file);
      if (workspace) {
        const name = workspaceSubsystemName(workspace);
        workspaceCounts.set(name, (workspaceCounts.get(name) ?? 0) + 1);
      }
      for (const id of entitiesByFile.get(file) ?? []) touched.add(id);
    }
    const majority = [...workspaceCounts.entries()].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))[0]?.[0];
    const rawSubsystem = config.subsystems.from === "commit-scope" ? (commit.scope ?? majority) : majority;
    if (rawSubsystem) commit.subsystem = config.subsystems.alias[rawSubsystem] ?? rawSubsystem;
    if (touched.size > 0) commit.entities = [...touched].sort().slice(0, MAX_ENTITIES_PER_COMMIT);
    return { commit };
  };
}

/**
 * Subsystem name of a workspace: its directory name (`server` for `apps/server`), which is
 * what conventional-commit scopes usually use; the package short name for the root package.
 */
export function workspaceSubsystemName(workspace: Workspace): string {
  return workspace.path === "." ? workspace.name.replace(/^@[^/]+\//, "") : (workspace.path.split("/").pop() as string);
}

/** Workspace owning a path: the longest matching workspace directory (`.` matches everything). */
export function workspaceLookup(workspaces: readonly Workspace[]): (path: string) => Workspace | undefined {
  const sorted = [...workspaces].sort((a, b) => b.path.length - a.path.length || (a.path < b.path ? -1 : 1));
  return (path) => sorted.find((workspace) => workspace.path === "." || path === workspace.path || path.startsWith(`${workspace.path}/`));
}

export interface GitRangeOptions {
  /** Workspaces used to resolve each commit's subsystem (usually the head snapshot's). */
  workspaces?: readonly Workspace[];
  /** Entities used to fill `CommitInfo.entities` (usually both snapshots'). */
  entities?: readonly RefEntity[];
  /** Collect added/removed lines for these paths, for symbol-level evidence. */
  paths?: readonly string[];
  /**
   * In a partial (blobless) clone, fetch the blobs needed for `paths` in one batch.
   * Only enable for repositories Everdoc owns (e.g. its remote mirror); without it,
   * commits whose blobs are missing fall back to file-level evidence and nothing is fetched.
   */
  fetchMissing?: boolean;
  /** Default 10 000. */
  maxCommits?: number;
}

const ZERO_SHA = /^0+$/;
const MAX_CHANGE_CHARS = 64 * 1024;
const SHOW_BATCH = 64;

/**
 * Every non-merge commit in `baseSha..headSha` (newest first) with conventional-commit
 * metadata, subsystem, touched files, and, for `options.paths`, the added/removed lines.
 *
 * Unlike `snapshot.history` (commits since the previous release of one channel), this
 * covers the full range between two snapshots, e.g. `v0.1.13..nightly`. Read-only: git is
 * run with lazy fetching disabled unless `fetchMissing` is set.
 */
export function collectGitRangeCommits(
  repoPath: string,
  baseSha: string,
  headSha: string,
  config: Pick<ResolvedConfig, "subsystems">,
  options: GitRangeOptions = {},
): GitRangeCommit[] {
  const raw = git(repoPath, ["-c", "core.quotepath=off", "log", "--no-merges", "--no-renames", "--raw", "--no-abbrev", LOG_FORMAT, `--max-count=${options.maxCommits ?? 10_000}`, `${baseSha}..${headSha}`], { env: NO_LAZY_FETCH });
  const records = parseLog(raw);
  const toCommit = commitResolver(config, options.entities ?? [], workspaceLookup(options.workspaces ?? []));
  const commits: GitRangeCommit[] = records.map((record) => ({ ...toCommit(record).commit, files: record.files }));

  const wanted = new Set(options.paths ?? []);
  if (wanted.size === 0) return commits;
  const relevant = records.filter((record) => record.files.some((file) => wanted.has(file)));
  const needed = new Set<string>();
  for (const record of relevant) {
    for (const [path, pair] of record.blobs) if (wanted.has(path)) for (const sha of pair) if (sha && !ZERO_SHA.test(sha)) needed.add(sha);
  }
  let present = presentObjects(repoPath);
  if (present && options.fetchMissing) {
    const missing = [...needed].filter((sha) => !present?.has(sha));
    const remote = promisorRemote(repoPath);
    if (missing.length > 0 && remote) {
      git(repoPath, ["-c", "gc.auto=0", "-c", "maintenance.auto=false", "fetch", "--no-tags", "--no-write-fetch-head", "--filter=blob:none", "--stdin", remote], { input: missing.join("\n") + "\n", allowFailure: true });
      present = presentObjects(repoPath);
    }
  }
  const complete = relevant.filter((record) => {
    if (!present) return true;
    for (const [path, pair] of record.blobs) if (wanted.has(path)) for (const sha of pair) if (sha && !ZERO_SHA.test(sha) && !present.has(sha)) return false;
    return true;
  });
  const changes = new Map<string, Record<string, string>>();
  const paths = [...wanted].sort();
  for (let index = 0; index < complete.length; index += SHOW_BATCH) {
    const batch = complete.slice(index, index + SHOW_BATCH).map((record) => record.sha);
    const out = git(repoPath, ["-c", "core.quotepath=off", "show", "-U0", "--no-renames", "--no-ext-diff", "--no-color", "--format=%x01%H", ...batch, "--", ...paths], { env: NO_LAZY_FETCH, allowFailure: true });
    for (const [sha, perFile] of parsePatches(out)) changes.set(sha, perFile);
  }
  for (const commit of commits) {
    const perFile = changes.get(commit.sha);
    if (perFile && Object.keys(perFile).length > 0) commit.changes = perFile;
  }
  return commits;
}

const NO_LAZY_FETCH: NodeJS.ProcessEnv = { GIT_NO_LAZY_FETCH: "1" };

/** Object IDs present locally, or `undefined` when the repository is not a partial clone. */
function presentObjects(repoPath: string): Set<string> | undefined {
  if (!promisorRemote(repoPath)) return undefined;
  const out = git(repoPath, ["cat-file", "--batch-all-objects", "--batch-check=%(objectname)"], { env: NO_LAZY_FETCH, allowFailure: true });
  return new Set(out.split("\n").filter(Boolean));
}

function promisorRemote(repoPath: string): string | undefined {
  const out = git(repoPath, ["config", "--get-regexp", "^remote\\..*\\.promisor$"], { allowFailure: true });
  for (const line of out.split("\n")) {
    const match = /^remote\.(.+)\.promisor\s+true$/i.exec(line.trim());
    if (match) return match[1];
  }
  return undefined;
}

/** Splits `git show -U0` output into added/removed lines per commit and file. */
function parsePatches(out: string): Map<string, Record<string, string>> {
  const result = new Map<string, Record<string, string>>();
  for (const chunk of out.split("\x01")) {
    if (!chunk.trim()) continue;
    const newline = chunk.indexOf("\n");
    const sha = (newline < 0 ? chunk : chunk.slice(0, newline)).trim();
    if (!/^[0-9a-f]{40,64}$/.test(sha)) continue;
    const perFile: Record<string, string> = {};
    let current: string | undefined;
    let before: string | undefined;
    for (const line of chunk.slice(newline + 1).split("\n")) {
      if (line.startsWith("diff --git ")) {
        current = undefined;
        before = undefined;
      } else if (line.startsWith("--- ")) {
        before = line === "--- /dev/null" ? undefined : line.slice(6);
      } else if (line.startsWith("+++ ")) {
        current = line === "+++ /dev/null" ? before : line.slice(6);
      } else if (current && (line.startsWith("+") || line.startsWith("-"))) {
        const text = perFile[current] ?? "";
        if (text.length < MAX_CHANGE_CHARS) perFile[current] = text + line.slice(1) + "\n";
      }
    }
    result.set(sha, perFile);
  }
  return result;
}

/**
 * Last commit date (ISO-8601) of each path at `commit`: a single streaming
 * `git log --name-only` walk that is stopped as soon as every path is found
 * (or at `since`; paths last touched earlier are omitted).
 */
export function lastModified(repoDir: string, commit: string, paths: readonly string[], since?: string): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const wanted = new Set(paths);
  if (wanted.size === 0) return Promise.resolve(out);
  return new Promise((resolve, reject) => {
    const child = spawn("git", ["log", "--format=%x01%cI", "--name-only", "--no-renames", ...(since ? [`--since=${since}`] : []), commit, "--", ...[...wanted].sort()], {
      cwd: repoDir,
      env: { ...process.env, GIT_OPTIONAL_LOCKS: "0", LC_ALL: "C" },
    });
    let buffer = "";
    let date: string | undefined;
    let done = false;
    const consume = (line: string) => {
      if (line.startsWith("\x01")) date = line.slice(1).trim();
      else if (line.trim() && date && wanted.has(line.trim()) && !out.has(line.trim())) out.set(line.trim(), date);
    };
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      if (done) return;
      buffer += chunk;
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      for (const line of lines) consume(line);
      if (out.size === wanted.size) {
        done = true;
        child.kill();
        resolve(out);
      }
    });
    child.on("error", reject);
    child.on("close", () => {
      if (done) return;
      if (buffer) consume(buffer);
      resolve(out);
    });
  });
}
