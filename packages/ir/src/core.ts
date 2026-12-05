/**
 * Core primitives shared by every part of the canonical IR.
 */

/**
 * Stable, human-readable identifier. Built with {@link makeEntityId} so the same
 * logical thing always gets the same ID across runs, machines, and commits.
 */
export type Id = string;

/** Lowercase hex digest produced by {@link hashContent}. */
export type Hash = string;

/** The IR schema version written into every snapshot. */
export const SCHEMA_VERSION = 1 as const;
export type SchemaVersion = typeof SCHEMA_VERSION;

/**
 * A location in the analyzed repository. Paths are POSIX-style and relative to the
 * repository root; lines and columns are 1-based. A `SourceRef` deliberately does
 * not carry a commit: the snapshot's `meta.commit` pins it, which keeps content
 * hashes stable across commits that do not change structure.
 */
export interface SourceRef {
  path: string;
  line?: number;
  endLine?: number;
  column?: number;
  /** Name of the enclosing or declared symbol, when known. */
  symbol?: string;
}

export const RUNTIMES = [
  "node",
  "bun",
  "deno",
  "browser",
  "electron-main",
  "electron-preload",
  "electron-renderer",
  "react-native",
  "worker",
  "edge",
  "rust",
  "wasm",
  "native",
  "ios",
  "unknown",
] as const;
/**
 * Where a workspace or module executes. `rust` is a native Rust binary or library built by Cargo,
 * `wasm` a WebAssembly module (e.g. a `cdylib` built for the browser), `native` a native library
 * loaded through FFI (`cdylib`/`staticlib`) or a native desktop app, and `ios` an Apple mobile app.
 */
export type Runtime = (typeof RUNTIMES)[number];

export const ROLES = [
  "app",
  "server",
  "client",
  "web",
  "desktop",
  "mobile",
  "cli",
  "library",
  "contracts",
  "adapter",
  "shared",
  "tooling",
  "test",
  "docs",
  "unknown",
] as const;
/** The architectural role a workspace or node plays. */
export type Role = (typeof ROLES)[number];

export const EDGE_KINDS = [
  "imports",
  "depends-on",
  "calls",
  "rpc",
  "http",
  "ipc",
  "mcp",
  "spawns",
  "emits",
  "subscribes",
  "reads-env",
  "reads-config",
  "renders",
  "routes-to",
  "uses-schema",
] as const;
/** The relationship an architecture graph edge or flow step represents. */
export type EdgeKind = (typeof EDGE_KINDS)[number];

export const SEVERITIES = ["error", "warning", "info"] as const;
export type Severity = (typeof SEVERITIES)[number];

/** A problem or notice raised while building a snapshot. */
export interface Diagnostic {
  /** Stable machine-readable code, e.g. `extractor/parse-failed`. */
  code: string;
  severity: Severity;
  message: string;
  source?: SourceRef;
  /** Name of the extractor that raised it, if any. */
  extractor?: string;
}

/**
 * Builds a browsable permalink for a {@link SourceRef} pinned to an exact commit.
 *
 * Supports GitHub-style (`/blob/<sha>/path#L1-L2`) and GitLab-style
 * (`/-/blob/<sha>/path#L1-2`) hosts. SSH remotes (`git@host:owner/repo.git`) are
 * converted to HTTPS.
 */
export function formatPermalink(repoUrl: string, commit: string, ref: SourceRef): string {
  if (commit.trim() === "") {
    throw new TypeError("formatPermalink: commit must be a non-empty string");
  }
  const base = normalizeRepoUrl(repoUrl);
  const isGitLab = /^https?:\/\/[^/]*gitlab\./i.test(base);
  const path = ref.path
    .replace(/\\/g, "/")
    .replace(/^(\.\/)+/, "")
    .replace(/^\/+/, "")
    .split("/")
    .map(encodeURIComponent)
    .join("/");
  const blob = isGitLab ? "-/blob" : "blob";
  let url = `${base}/${blob}/${encodeURIComponent(commit.trim())}/${path}`;
  if (ref.line !== undefined) {
    url += `#L${ref.line}`;
    if (ref.endLine !== undefined && ref.endLine > ref.line) {
      url += isGitLab ? `-${ref.endLine}` : `-L${ref.endLine}`;
    }
  }
  return url;
}

function normalizeRepoUrl(repoUrl: string): string {
  return remoteWebUrl(repoUrl) ?? repoUrl.trim().replace(/\/+$/, "").replace(/\.git$/, "");
}

/**
 * Browsable HTTPS base of a git remote, or `undefined` when it has none (a bare name or a local path).
 *
 * - `https://[user[:token]@]host/org/repo[.git]` → `https://host/org/repo` (credentials are dropped)
 * - `git@host:org/repo.git`, `ssh://git@host[:port]/org/repo.git`, `git://host/org/repo` → `https://host/org/repo`
 */
export function remoteWebUrl(remote: string): string | undefined {
  const url = remote.trim().replace(/\/+$/, "").replace(/\.git$/, "").replace(/\/+$/, "");
  const http = /^(https?):\/\/(?:[^@/]*@)?([^/]+)(\/.*)?$/i.exec(url);
  if (http) return http[3] && http[3] !== "/" ? `${(http[1] as string).toLowerCase()}://${http[2]}${http[3]}` : undefined;
  const scheme = /^(?:ssh|git|git\+ssh|ssh\+git):\/\/(?:[^@/]*@)?([^/:]+)(?::\d+)?\/(.+)$/i.exec(url);
  if (scheme) return `https://${scheme[1]}/${scheme[2]}`;
  const scp = /^(?:([^@/:\s]+)@)?([^@/:\s]+):(?!\/\/)\/?([^\s]+)$/.exec(url);
  if (scp && (scp[1] !== undefined || (scp[2] as string).includes("."))) return `https://${scp[2]}/${scp[3]}`;
  return undefined;
}
