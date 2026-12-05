import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";

/**
 * Git config injected through the environment (`GIT_CONFIG_COUNT`/`GIT_CONFIG_KEY_n`/
 * `GIT_CONFIG_VALUE_n`, the environment form of `git -c`): never written to any `.git/config`,
 * and never on a command line, where other users of the machine could read it with `ps`.
 */
const injectedConfig: Array<[key: string, value: string]> = [];
/** Strings scrubbed from every git error message (tokens and their encoded forms). */
const secrets = new Set<string>();

/**
 * Environment for every git invocation: never take optional locks (so reads
 * never refresh the index of a source repository), never prompt, and ignore
 * system config that could change output formats.
 */
function buildGitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_NOSYSTEM: "1", LC_ALL: "C" };
  if (injectedConfig.length > 0) {
    // Keep entries the caller's environment already injects; ours follow them.
    const inherited = Number(process.env["GIT_CONFIG_COUNT"]) || 0;
    injectedConfig.forEach(([key, value], index) => {
      env[`GIT_CONFIG_KEY_${inherited + index}`] = key;
      env[`GIT_CONFIG_VALUE_${inherited + index}`] = value;
    });
    env["GIT_CONFIG_COUNT"] = String(inherited + injectedConfig.length);
  }
  return env;
}

let GIT_ENV = buildGitEnv();

/** The environment git runs with (including injected credentials), for callers that spawn git themselves. */
export function gitEnv(): NodeJS.ProcessEnv {
  return GIT_ENV;
}

const LOOPBACK = /^(?:localhost|127(?:\.\d{1,3}){3}|\[::1\])$/i;

/**
 * Sends `token` as an HTTP `Authorization` header on git requests to the host of `url` (and only
 * that host), via `http.<scheme>://<host>/.extraheader`. The remote URL is never rewritten and the
 * header is never written to disk. Tokens are refused over plain HTTP except to loopback hosts.
 * Returns the URL prefix the header is scoped to.
 */
export function registerGitToken(url: string, token: string): string {
  const parsed = new URL(url);
  if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && LOOPBACK.test(parsed.hostname))) {
    throw new Error(`Refusing to send a git token over ${parsed.protocol.replace(/:$/, "")} to ${parsed.host}; use an https:// remote`);
  }
  const value = token.trim();
  if (value === "") throw new Error("Empty git token");
  const scope = `${parsed.protocol}//${parsed.host}/`;
  // GitHub accepts any user name with a token, GitLab wants `oauth2`, Bitbucket `x-token-auth`;
  // a `user:secret` value is used as is.
  const user = value.includes(":") ? "" : /gitlab/i.test(parsed.hostname) ? "oauth2:" : /bitbucket/i.test(parsed.hostname) ? "x-token-auth:" : "x-access-token:";
  const basic = Buffer.from(`${user}${value}`).toString("base64");
  secrets.add(value);
  secrets.add(basic);
  for (const part of value.split(":")) if (part.length >= 8) secrets.add(part);
  const key = `http.${scope}.extraheader`;
  const existing = injectedConfig.findIndex(([name]) => name === key);
  if (existing >= 0) injectedConfig.splice(existing, 1);
  injectedConfig.push([key, `Authorization: Basic ${basic}`]);
  GIT_ENV = buildGitEnv();
  return scope;
}

/** Forgets every registered git token (tests and long-lived processes). */
export function clearGitTokens(): void {
  injectedConfig.length = 0;
  secrets.clear();
  GIT_ENV = buildGitEnv();
}

/**
 * Scrubs credentials from text bound for logs or error messages: registered tokens (raw and
 * base64), `Authorization` header values, and `user:password@` in URLs.
 */
export function redactSecrets(text: string): string {
  let out = text;
  for (const secret of [...secrets].sort((a, b) => b.length - a.length)) out = out.split(secret).join("***");
  return out
    .replace(/(authorization:\s*)(basic|bearer|token)\s+[^\s"']+/gi, "$1$2 ***")
    .replace(/\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@]+@/gi, "$1***@");
}

const AUTH_FAILURE = /Authentication failed|could not read (?:Username|Password)|terminal prompts disabled|HTTP Basic: Access denied|The requested URL returned error: 40[13]|Invalid username or password|Repository not found|Permission denied \(publickey/i;

export class GitError extends Error {
  readonly args: readonly string[];
  readonly stderr: string;
  readonly status: number | null;

  constructor(args: readonly string[], stderr: string, status: number | null) {
    const safeArgs = args.map(redactSecrets);
    const safeStderr = redactSecrets(stderr);
    const hint = AUTH_FAILURE.test(safeStderr)
      ? " (private repository? set repo.tokenEnv in the config, or GROUNDTRUTH_GIT_TOKEN, to the name of a variable holding an access token; SSH remotes use your SSH agent)"
      : "";
    super(`git ${safeArgs.join(" ")} failed (${status ?? "signal"}): ${safeStderr.trim().split("\n").slice(-3).join(" | ")}${hint}`);
    this.name = "GitError";
    this.args = safeArgs;
    this.stderr = safeStderr;
    this.status = status;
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
