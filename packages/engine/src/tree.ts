import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname, join, resolve } from "node:path";
import type { ResolvedConfig } from "@everdoc/sdk";
import picomatch from "picomatch";
import { blobSizes, git, gitAsync, isGitRepo, listTree, missingObjects, readBlobs, type TreeEntry } from "./git.js";
import type { RepoSource } from "./resolve.js";

/** Files above this size are never analyzed. */
export const MAX_FILE_BYTES = 1024 * 1024;

// `target` is Cargo's build output directory.
const EXCLUDED_DIRS = new Set(["node_modules", "vendor", "dist", "build", "__tests__", "__mocks__", "__fixtures__", "coverage", "out", "target"]);
const LOCKFILES = new Set([
  "pnpm-lock.yaml",
  "package-lock.json",
  "npm-shrinkwrap.json",
  "yarn.lock",
  "bun.lock",
  "bun.lockb",
  "deno.lock",
  "Cargo.lock",
  "Gemfile.lock",
  "poetry.lock",
  "composer.lock",
  "go.sum",
]);
const GENERATED = /\.(gen|generated)\.[cm]?[jt]sx?$|\.d\.[cm]?ts$|\.min\.js$/;
const TESTS = /\.(test|spec|e2e|bench|stories|fixture|fixtures|mock|mocks)\.[a-z0-9]+$/i;
// Rust integration tests and benches (`<crate>/tests/**`, `<crate>/benches/**`), test-only modules
// (`tests.rs`, `foo_tests.rs`), and Swift test targets (`AppTests/**`).
const RUST_TESTS = /(^|\/)(tests|benches)\/.*\.rs$|(^|\/)(tests?|[\w-]+_tests?)\.rs$/;
const SWIFT_TESTS = /(^|\/)[\w-]*Tests\/.*\.swift$|Tests?\.swift$/;

/** Why a path is excluded by the built-in rules, or `undefined` when it is kept. */
export function defaultExclusion(path: string, size = 0): string | undefined {
  const segments = path.split("/");
  const base = segments[segments.length - 1] as string;
  for (let i = 0; i < segments.length - 1; i++) {
    const segment = segments[i] as string;
    if (segment.startsWith(".")) return "dot-directory";
    if (EXCLUDED_DIRS.has(segment)) return `${segment}/`;
  }
  if (LOCKFILES.has(base)) return "lockfile";
  if (GENERATED.test(base)) return "generated";
  if (TESTS.test(base) || RUST_TESTS.test(path) || SWIFT_TESTS.test(path)) return "test";
  if (size > MAX_FILE_BYTES) return "too-large";
  return undefined;
}

/** Directory exclusions only (used for manifests and docs, which tests rules do not apply to). */
export function excludedDirectory(path: string): boolean {
  const segments = path.split("/");
  for (let i = 0; i < segments.length - 1; i++) {
    const segment = segments[i] as string;
    if (segment.startsWith(".") || segment === "node_modules" || segment === "vendor") return true;
  }
  return false;
}

export interface FileFilter {
  (path: string, size?: number): boolean;
}

/** Builds the analysis filter: built-in exclusions, `config.include`, and `config.exclude`. */
export function makeFileFilter(config: Pick<ResolvedConfig, "include" | "exclude">): FileFilter {
  const include = picomatch(config.include.length > 0 ? config.include : ["**/*"], { dot: true });
  const exclude = config.exclude.length > 0 ? picomatch(config.exclude, { dot: true }) : () => false;
  return (path, size = 0) => defaultExclusion(path, size) === undefined && include(path) && !exclude(path);
}

export interface ChannelTree {
  /** Repository used for git queries (ls-tree, log). Never written to for local sources. */
  repoDir: string;
  /** Directory holding the materialized files of the commit. */
  treeDir: string;
  commit: string;
  /** Every tracked blob of the commit, sorted by path. */
  entries: TreeEntry[];
}

export interface MaterializeOptions {
  source: RepoSource;
  workDir: string;
  channel: string;
  commit: string;
  /** Which tracked paths must be written to disk. */
  select: (entry: TreeEntry) => boolean;
}

/**
 * Materializes the selected files of `commit` into `<workDir>/src/<channel>`.
 *
 * - Local sources are read with `git ls-tree`/`git cat-file --batch` only, so the
 *   source repository (working tree, index, refs, config) is never modified.
 * - Remote sources use a blobless bare mirror in `<workDir>/git/`, fetch exactly
 *   the needed blobs in one request, then write them out the same way.
 *
 * A marker file records the commit and file selection so unchanged trees are reused.
 */
export async function materialize(options: MaterializeOptions): Promise<ChannelTree> {
  const remote = options.source.kind === "remote";
  const repoDir = options.source.kind === "local" ? resolve(options.source.path) : await ensureMirror(options.source.url, options.workDir, options.commit);
  // The blobless mirror has no blob sizes: select by path first (sizes read as 0), fetch those
  // candidates in one request, then apply the selection again with their real sizes.
  const entries = listTree(repoDir, options.commit, { sizes: !remote });
  if (remote) {
    const candidates = entries.filter(options.select);
    prefetchBlobs(repoDir, options.commit, candidates.map((entry) => entry.sha));
    const sizes = blobSizes(repoDir, candidates.map((entry) => entry.sha));
    for (const entry of candidates) entry.size = sizes.get(entry.sha) ?? 0;
  }
  const selected = entries.filter(options.select);
  const treeDir = resolve(options.workDir, "src", options.channel);
  const marker = join(treeDir, ".everdoc-tree");
  const fingerprint = createHash("sha256")
    .update(options.commit)
    .update("\0")
    .update(selected.map((entry) => `${entry.sha} ${entry.path}`).join("\n"))
    .digest("hex");
  if (existsSync(marker) && readFileSync(marker, "utf8") === fingerprint) {
    return { repoDir, treeDir, commit: options.commit, entries };
  }

  rmSync(treeDir, { recursive: true, force: true });
  mkdirSync(treeDir, { recursive: true });
  const blobs = await readBlobs(repoDir, selected.map((entry) => entry.sha));
  const dirs = new Set<string>();
  for (const entry of selected) {
    const blob = blobs.get(entry.sha);
    if (!blob) continue;
    const target = join(treeDir, entry.path);
    const dir = dirname(target);
    if (!dirs.has(dir)) {
      mkdirSync(dir, { recursive: true });
      dirs.add(dir);
    }
    writeFileSync(target, blob);
  }
  writeFileSync(marker, fingerprint);
  return { repoDir, treeDir, commit: options.commit, entries };
}

/** Mirrors whose branches and tags were refreshed by this process. */
const refreshedMirrors = new Set<string>();

/**
 * The blobless bare mirror of `url`, with every branch and every tag (commits and trees only).
 *
 * Tags are part of the contract: release history (`snapshot.history.releases`) is read from
 * the mirror's `refs/tags`. A mirror is refreshed once per process (a cheap, blob-free
 * negotiation when nothing changed), so a fresh mirror whose commits are already reachable
 * from a branch still receives its tags, and a warm one picks up tags created upstream since.
 */
async function ensureMirror(url: string, workDir: string, commit: string): Promise<string> {
  const name = createHash("sha256").update(url).digest("hex").slice(0, 16);
  const mirror = resolve(workDir, "git", `${name}.git`);
  if (!isGitRepo(mirror)) {
    mkdirSync(dirname(mirror), { recursive: true });
    await gitAsync(workDir, ["clone", "--bare", "--filter=blob:none", url, mirror]);
  }
  if (!refreshedMirrors.has(mirror) || git(mirror, ["rev-parse", "--verify", "--quiet", `${commit}^{commit}`], { allowFailure: true }).trim() === "") {
    await gitAsync(mirror, ["fetch", "--filter=blob:none", "--tags", "--force", "origin", "+refs/heads/*:refs/heads/*"]);
    refreshedMirrors.add(mirror);
  }
  return mirror;
}

/** Fetches the blobs of `commit` among `shas` that the mirror lacks, in one request. */
function prefetchBlobs(mirror: string, commit: string, shas: readonly string[]): void {
  // Probing with `cat-file --batch-check` would lazily fetch each missing blob on its own.
  const absent = missingObjects(mirror, commit);
  const missing = [...new Set(shas)].filter((sha) => absent.has(sha));
  if (missing.length === 0) return;
  // `noop` negotiation (as git's own lazy fetch uses): "have" commits would let the server skip blobs.
  git(mirror, ["-c", "fetch.negotiationAlgorithm=noop", "fetch", "--no-tags", "--no-write-fetch-head", "--filter=blob:none", "--stdin", "origin"], {
    input: missing.join("\n") + "\n",
  });
}
