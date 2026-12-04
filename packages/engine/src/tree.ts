import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname, join, resolve } from "node:path";
import type { ResolvedConfig } from "@groundtruth/sdk";
import picomatch from "picomatch";
import { git, gitAsync, isGitRepo, listTree, readBlobs, type TreeEntry } from "./git.js";
import type { RepoSource } from "./resolve.js";

/** Files above this size are never analyzed. */
export const MAX_FILE_BYTES = 1024 * 1024;

const EXCLUDED_DIRS = new Set(["node_modules", "vendor", "dist", "build", "__tests__", "coverage", "out"]);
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
const TESTS = /\.(test|spec|e2e|bench|stories)\.[a-z0-9]+$/i;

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
  if (TESTS.test(base)) return "test";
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
  const repoDir = options.source.kind === "local" ? resolve(options.source.path) : await ensureMirror(options.source.url, options.workDir, options.commit);
  const entries = listTree(repoDir, options.commit);
  const selected = entries.filter(options.select);
  const treeDir = resolve(options.workDir, "src", options.channel);
  const marker = join(treeDir, ".grt-tree");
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
  if (options.source.kind === "remote") await prefetchBlobs(repoDir, selected.map((entry) => entry.sha));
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

async function ensureMirror(url: string, workDir: string, commit: string): Promise<string> {
  const name = createHash("sha256").update(url).digest("hex").slice(0, 16);
  const mirror = resolve(workDir, "git", `${name}.git`);
  if (!isGitRepo(mirror)) {
    mkdirSync(dirname(mirror), { recursive: true });
    await gitAsync(workDir, ["clone", "--bare", "--filter=blob:none", "--no-tags", url, mirror]);
  }
  if (git(mirror, ["rev-parse", "--verify", "--quiet", `${commit}^{commit}`], { allowFailure: true }).trim() === "") {
    await gitAsync(mirror, ["fetch", "--filter=blob:none", "--tags", "--force", "origin", "+refs/heads/*:refs/heads/*"]);
  }
  return mirror;
}

async function prefetchBlobs(mirror: string, shas: readonly string[]): Promise<void> {
  const missing = git(mirror, ["cat-file", "--batch-check"], { input: shas.join("\n") + "\n" })
    .split("\n")
    .filter((line) => line.endsWith(" missing"))
    .map((line) => line.split(" ")[0] as string);
  if (missing.length === 0) return;
  git(mirror, ["fetch", "--no-tags", "--no-write-fetch-head", "--filter=blob:none", "--stdin", "origin"], {
    input: missing.join("\n") + "\n",
  });
}
