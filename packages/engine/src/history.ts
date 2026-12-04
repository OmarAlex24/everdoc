import type { CommitInfo, History, Id, ReleaseInfo, RefEntity, Workspace } from "@groundtruth/ir";
import type { ResolvedConfig } from "@groundtruth/sdk";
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
      if (/^https?:\/\/(www\.)?github\.com\//.test(config.repo.url)) release.url = `${config.repo.url}/releases/tag/${encodeURIComponent(tag.name)}`;
      releases.push(release);
    });
  }
  releases.sort((a, b) => Date.parse(b.date) - Date.parse(a.date) || (a.tag < b.tag ? 1 : -1));

  const range = lock.previous ? [`${lock.previous.commit}..${lock.commit}`] : [`-n${BRANCH_COMMITS}`, lock.commit];
  const raw = git(repoDir, ["log", "--no-merges", "--format=%x01%H%x00%cI%x00%an%x00%s%x00%b%x02", "--name-only", `--max-count=${MAX_COMMITS}`, ...range]);
  const entitiesByFile = new Map<string, Id[]>();
  for (const entity of input.entities) {
    let list = entitiesByFile.get(entity.source.path);
    if (!list) entitiesByFile.set(entity.source.path, (list = []));
    list.push(entity.id);
  }
  const commits: CommitInfo[] = [];
  for (const record of raw.split("\x01")) {
    if (!record.trim()) continue;
    const [header, filesPart = ""] = record.split("\x02");
    const [sha, date, author, subject, body = ""] = (header as string).split("\0");
    if (!sha || !date) continue;
    const files = filesPart.split("\n").map((line) => line.trim()).filter(Boolean);
    const commit: CommitInfo = { sha, subject: subject ?? "", date, ...parseConventional(subject ?? "", body) };
    if (author) commit.author = author;
    const workspaceCounts = new Map<string, number>();
    const touched = new Set<Id>();
    for (const file of files) {
      const workspace = input.workspaceOf(file);
      if (workspace) workspaceCounts.set(workspace.name, (workspaceCounts.get(workspace.name) ?? 0) + 1);
      for (const id of entitiesByFile.get(file) ?? []) touched.add(id);
    }
    const majority = [...workspaceCounts.entries()].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))[0]?.[0];
    const shortName = majority?.replace(/^@[^/]+\//, "");
    const rawSubsystem = config.subsystems.from === "commit-scope" ? (commit.scope ?? shortName) : shortName;
    if (rawSubsystem) commit.subsystem = config.subsystems.alias[rawSubsystem] ?? rawSubsystem;
    if (touched.size > 0) commit.entities = [...touched].sort().slice(0, MAX_ENTITIES_PER_COMMIT);
    commits.push(commit);
  }
  return { releases, commits };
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
