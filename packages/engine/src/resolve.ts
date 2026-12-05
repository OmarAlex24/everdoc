import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { canonicalStringify, hashValue } from "@groundtruth/ir";
import type { ResolvedChannel, ResolvedConfig } from "@groundtruth/sdk";
import { commitDate, isGitRepo, localTags, remoteTags, resolveLocalRef, resolveRemoteRef, type RefInfo } from "./git.js";
import { configureGitAuth } from "./repo.js";

/** Where channel refs are resolved and trees are read from. */
export type RepoSource =
  | { kind: "local"; path: string }
  | { kind: "remote"; url: string };

export interface ChannelLock {
  name: string;
  kind: ResolvedChannel["kind"];
  /** Tag pattern source, branch, or ref as configured. */
  spec: string;
  /** Resolved tag/branch/ref name. */
  ref: string;
  commit: string;
  /** Previous release on the same channel (tag channels only). */
  previous?: { ref: string; commit: string };
}

export interface RefsLock {
  version: 1;
  repo: string;
  channels: Record<string, ChannelLock>;
  /** Deterministic cache key over the repository URL and every resolved commit. */
  key: string;
}

export class ChannelResolutionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ChannelResolutionError";
  }
}

/**
 * Compares version-like tag names token by token (numbers numerically), so
 * `v1.10.0 > v1.9.0` and `v0.1.14-nightly.20261204.5719 > v0.1.14-nightly.20261203.5677`.
 */
export function compareVersions(a: string, b: string): number {
  const ta = a.match(/\d+|[^\d]+/g) ?? [];
  const tb = b.match(/\d+|[^\d]+/g) ?? [];
  for (let i = 0; i < Math.max(ta.length, tb.length); i++) {
    const x = ta[i];
    const y = tb[i];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    const nx = /^\d+$/.test(x);
    const ny = /^\d+$/.test(y);
    if (nx && ny) {
      const diff = Number(x) - Number(y);
      if (diff !== 0) return diff < 0 ? -1 : 1;
    } else if (x !== y) {
      return x < y ? -1 : 1;
    }
  }
  return 0;
}

/** Tags matching a channel pattern, newest first. */
export function channelTags(tags: readonly RefInfo[], pattern: RegExp): RefInfo[] {
  return tags.filter((tag) => pattern.test(tag.name)).sort((a, b) => compareVersions(b.name, a.name));
}

export interface ResolveOptions {
  source: RepoSource;
  /** Only resolve these channels (default: all). */
  channels?: readonly string[];
  /** Working directory for `git ls-remote`. */
  cwd?: string;
  log?: (message: string) => void;
}

/** Resolves every configured channel to an exact commit. */
export function resolveChannels(config: ResolvedConfig, options: ResolveOptions): RefsLock {
  const { source } = options;
  const cwd = options.cwd ?? process.cwd();
  if (source.kind === "local" && !isGitRepo(source.path)) {
    throw new ChannelResolutionError(`${source.path} is not a git repository (--local-repo or repo.local)`);
  }
  if (source.kind === "remote") configureGitAuth({ url: source.url, ...(config.repo.tokenEnv ? { tokenEnv: config.repo.tokenEnv } : {}) }, { cwd, ...(options.log ? { log: options.log } : {}) });
  const wanted = options.channels && options.channels.length > 0 ? new Set(options.channels) : undefined;
  const channels = config.channels.length > 0
    ? config.channels
    : [{ name: "default", kind: "ref", ref: "HEAD", label: "default" } as ResolvedChannel];
  for (const name of wanted ?? []) {
    if (!channels.some((channel) => channel.name === name)) {
      throw new ChannelResolutionError(`Unknown channel "${name}" (configured: ${channels.map((c) => c.name).join(", ")})`);
    }
  }

  let tags: RefInfo[] | undefined;
  const allTags = () => (tags ??= source.kind === "local" ? localTags(source.path) : remoteTags(source.url, cwd));

  const locks: Record<string, ChannelLock> = {};
  for (const channel of channels) {
    if (wanted && !wanted.has(channel.name)) continue;
    if (channel.kind === "tag") {
      const matching = channelTags(allTags(), channel.pattern);
      const newest = matching[0];
      if (!newest) throw new ChannelResolutionError(`Channel "${channel.name}": no tag matches ${String(channel.pattern)}`);
      const previous = matching.find((tag) => tag.commit !== newest.commit);
      locks[channel.name] = {
        name: channel.name,
        kind: "tag",
        spec: channel.pattern.source,
        ref: newest.name,
        commit: newest.commit,
        ...(previous ? { previous: { ref: previous.name, commit: previous.commit } } : {}),
      };
    } else {
      const ref = channel.kind === "branch" ? channel.branch : channel.ref;
      const commit = source.kind === "local" ? resolveLocalRef(source.path, ref) : resolveRemoteRef(source.url, ref, cwd);
      if (!commit) throw new ChannelResolutionError(`Channel "${channel.name}": cannot resolve ${channel.kind} "${ref}"`);
      locks[channel.name] = { name: channel.name, kind: channel.kind, spec: ref, ref, commit };
    }
  }

  const repo = config.repo.url;
  const key = hashValue({
    repo,
    channels: Object.fromEntries(Object.entries(locks).map(([name, lock]) => [name, lock.commit])),
  });
  return { version: 1, repo, channels: locks, key };
}

export function writeRefsLock(path: string, lock: RefsLock): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, canonicalStringify(lock, { indent: 2 }) + "\n");
}

/** Commit date helper re-exported for callers that only have a lock. */
export function lockCommitDate(repoDir: string, lock: ChannelLock): string {
  return commitDate(repoDir, lock.commit);
}
