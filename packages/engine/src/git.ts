import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";

/**
 * Environment for every git invocation: never take optional locks (so reads
 * never refresh the index of a source repository), never prompt, and ignore
 * user/system config that could change output formats.
 */
const GIT_ENV: NodeJS.ProcessEnv = {
  ...process.env,
  GIT_OPTIONAL_LOCKS: "0",
  GIT_TERMINAL_PROMPT: "0",
  GIT_CONFIG_NOSYSTEM: "1",
  LC_ALL: "C",
};

export class GitError extends Error {
  constructor(
    readonly args: readonly string[],
    readonly stderr: string,
    readonly status: number | null,
  ) {
    super(`git ${args.join(" ")} failed (${status ?? "signal"}): ${stderr.trim().split("\n").slice(-3).join(" | ")}`);
    this.name = "GitError";
  }
}

/** Runs git synchronously and returns stdout. */
export function git(cwd: string, args: readonly string[], options: { input?: string; allowFailure?: boolean; env?: NodeJS.ProcessEnv } = {}): string {
  const result = spawnSync("git", args as string[], {
    cwd,
    env: options.env ? { ...GIT_ENV, ...options.env } : GIT_ENV,
    encoding: "utf8",
    maxBuffer: 1024 * 1024 * 1024,
    input: options.input,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    if (options.allowFailure) return "";
    throw new GitError(args, result.stderr ?? "", result.status);
  }
  return result.stdout;
}

/** Runs git asynchronously (for long operations such as clones). */
export function gitAsync(cwd: string, args: readonly string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn("git", args as string[], { cwd, env: GIT_ENV });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => out.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => err.push(chunk));
    child.on("error", reject);
    child.on("close", (status) => {
      if (status === 0) resolve(Buffer.concat(out).toString("utf8"));
      else reject(new GitError(args, Buffer.concat(err).toString("utf8"), status));
    });
  });
}

export interface TreeEntry {
  path: string;
  /** Git blob SHA: a free, content-addressed hash of the file. */
  sha: string;
  /** Size in bytes; 0 when listed without sizes. */
  size: number;
}

/**
 * Every blob of `commit` (`git ls-tree -r [-l]`), sorted by path. Submodules are skipped.
 * Pass `sizes: false` in a partial clone: reading sizes there lazily fetches every missing
 * blob in its own request.
 */
export function listTree(repo: string, commit: string, options: { sizes?: boolean } = {}): TreeEntry[] {
  const out = git(repo, ["ls-tree", "-r", ...(options.sizes === false ? [] : ["-l"]), "-z", "--full-tree", commit]);
  const entries: TreeEntry[] = [];
  for (const record of out.split("\0")) {
    if (record === "") continue;
    const tab = record.indexOf("\t");
    const [, type, sha, size] = record.slice(0, tab).split(/\s+/);
    if (type !== "blob" || sha === undefined) continue;
    entries.push({ path: record.slice(tab + 1), sha, size: Number(size) || 0 });
  }
  return entries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

/** Objects of `commit` (its tree, recursively) missing from a partial clone. Never fetches. */
export function missingObjects(repo: string, commit: string): Set<string> {
  const out = git(repo, ["rev-list", "--objects", "--no-walk", "--missing=print", commit]);
  return new Set(out.split("\n").filter((line) => line.startsWith("?")).map((line) => line.slice(1)));
}

/** Sizes of blobs present in `repo`, from one `git cat-file --batch-check` process. */
export function blobSizes(repo: string, shas: readonly string[]): Map<string, number> {
  const sizes = new Map<string, number>();
  if (shas.length === 0) return sizes;
  const out = git(repo, ["cat-file", "--batch-check=%(objectname) %(objectsize)"], { input: [...new Set(shas)].join("\n") + "\n" });
  for (const line of out.split("\n")) {
    const [sha, size] = line.split(" ");
    if (sha && size && size !== "missing") sizes.set(sha, Number(size));
  }
  return sizes;
}

/**
 * Reads many blobs with a single `git cat-file --batch` process. Returns a map
 * from blob SHA to content. Never touches the working tree.
 */
export function readBlobs(repo: string, shas: readonly string[]): Promise<Map<string, Buffer>> {
  const unique = [...new Set(shas)];
  const result = new Map<string, Buffer>();
  if (unique.length === 0) return Promise.resolve(result);
  return new Promise((resolve, reject) => {
    const child = spawn("git", ["cat-file", "--batch"], { cwd: repo, env: GIT_ENV });
    let buffer: Buffer = Buffer.alloc(0);
    let index = 0;
    const err: Buffer[] = [];
    child.stderr.on("data", (chunk: Buffer) => err.push(chunk));
    child.on("error", reject);
    child.stdout.on("data", (chunk: Buffer) => {
      buffer = buffer.length === 0 ? chunk : Buffer.concat([buffer, chunk]);
      for (;;) {
        const newline = buffer.indexOf(10);
        if (newline < 0) return;
        const header = buffer.subarray(0, newline).toString("utf8");
        const parts = header.split(" ");
        if (parts[1] === "missing") {
          buffer = buffer.subarray(newline + 1);
          index++;
          continue;
        }
        const size = Number(parts[2]);
        if (buffer.length < newline + 1 + size + 1) return;
        const sha = parts[0] as string;
        result.set(sha, Buffer.from(buffer.subarray(newline + 1, newline + 1 + size)));
        buffer = buffer.subarray(newline + 1 + size + 1);
        index++;
      }
    });
    child.on("close", (status) => {
      if (status !== 0 && index < unique.length) {
        reject(new GitError(["cat-file", "--batch"], Buffer.concat(err).toString("utf8"), status));
      } else {
        resolve(result);
      }
    });
    child.stdin.end(unique.join("\n") + "\n");
  });
}

export interface RefInfo {
  /** Short name, e.g. `v1.2.3` or `main`. */
  name: string;
  /** Peeled commit SHA. */
  commit: string;
}

/** Lists tags (peeled to commits) of a local repository. */
export function localTags(repo: string): RefInfo[] {
  const out = git(repo, [
    "for-each-ref",
    "--format=%(refname:strip=2)%00%(objectname)%00%(*objectname)",
    "refs/tags",
  ]);
  return out
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const [name, object, peeled] = line.split("\0");
      return { name: name as string, commit: peeled || (object as string) };
    });
}

/** Lists tags of a remote repository via `git ls-remote` (peeled entries preferred). */
export function remoteTags(url: string, cwd: string): RefInfo[] {
  const out = git(cwd, ["ls-remote", "--tags", url]);
  const byName = new Map<string, string>();
  for (const line of out.split("\n")) {
    const [sha, ref] = line.split("\t");
    if (!sha || !ref?.startsWith("refs/tags/")) continue;
    const peeled = ref.endsWith("^{}");
    const name = ref.slice("refs/tags/".length).replace(/\^\{\}$/, "");
    if (peeled || !byName.has(name)) byName.set(name, sha);
  }
  return [...byName].map(([name, commit]) => ({ name, commit }));
}

export function resolveLocalRef(repo: string, ref: string): string | undefined {
  for (const candidate of [`${ref}^{commit}`, `refs/heads/${ref}^{commit}`, `refs/remotes/origin/${ref}^{commit}`, `refs/tags/${ref}^{commit}`]) {
    const out = git(repo, ["rev-parse", "--verify", "--quiet", candidate], { allowFailure: true }).trim();
    if (/^[0-9a-f]{40,64}$/.test(out)) return out;
  }
  return undefined;
}

export function resolveRemoteRef(url: string, ref: string, cwd: string): string | undefined {
  if (/^[0-9a-f]{40,64}$/.test(ref)) return ref;
  const out = git(cwd, ["ls-remote", url, ref, `refs/heads/${ref}`, `refs/tags/${ref}`, `refs/tags/${ref}^{}`]);
  let found: string | undefined;
  for (const line of out.split("\n")) {
    const [sha, name] = line.split("\t");
    if (!sha || !name) continue;
    if (name.endsWith("^{}")) return sha;
    found ??= sha;
  }
  return found;
}

/** ISO-8601 committer date of a commit. */
export function commitDate(repo: string, commit: string): string {
  return git(repo, ["show", "-s", "--format=%cI", commit]).trim();
}

/** True when `path` is a git repository (bare or not). */
export function isGitRepo(path: string): boolean {
  // A missing directory cannot be a cwd: spawning git there throws ENOENT instead of failing.
  return existsSync(path) && git(path, ["rev-parse", "--git-dir"], { allowFailure: true }).trim() !== "";
}
