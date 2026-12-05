import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { basename, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { remoteWebUrl } from "@groundtruth/ir";
import type { ResolvedConfig, ResolvedRepoConfig } from "@groundtruth/sdk";
import { git, isGitRepo, registerGitToken } from "./git.js";

/** Drops `user[:password]@` from an HTTP(S) remote URL; other remotes are returned unchanged. */
export function sanitizeRemoteUrl(url: string): string {
  return url.trim().replace(/^(https?:\/\/)[^@/]*@/i, "$1");
}

/**
 * Completes the `repo` of a config whose repository is a local clone (`repo: "."`, `repo: { local }`):
 * resolves the path against the config file's directory and moves to the git root, reads the `origin`
 * remote (credentials dropped) for permalinks, and derives the display name. Only `git rev-parse` and
 * `git config --get` run: the clone's working tree, index, refs, and branch are never touched.
 */
export function resolveLocalRepo(config: ResolvedConfig, baseDir: string, explicit: { name?: boolean; title?: boolean } = {}): ResolvedConfig {
  const repo = config.repo;
  if (repo.local === undefined) return config;
  let path = repo.local.startsWith("file://") ? fileURLToPath(repo.local) : repo.local.replace(/^~(?=$|[\\/])/, homedir());
  path = resolve(baseDir, path);
  let root = path;
  let origin = "";
  if (existsSync(path) && isGitRepo(path)) {
    root = git(path, ["rev-parse", "--show-toplevel"], { allowFailure: true }).trim() || path;
    origin = sanitizeRemoteUrl(git(root, ["config", "--get", "remote.origin.url"], { allowFailure: true }));
  }
  const url = repo.url || origin;
  const web = repo.webUrl ?? remoteWebUrl(url);
  const name = explicit.name ? repo.name : (web ? new URL(web).pathname.replace(/^\/+/, "") : "") || basename(root);
  const resolved: ResolvedRepoConfig = {
    url,
    name,
    ...(web !== undefined && web !== url ? { webUrl: web } : {}),
    local: root,
    ...(repo.tokenEnv !== undefined ? { tokenEnv: repo.tokenEnv } : {}),
  };
  return { ...config, repo: resolved, site: { ...config.site, title: explicit.title ? config.site.title : name } };
}

export interface GitAuthResult {
  /** `token`: `repo.tokenEnv`; `fallback`: a well-known variable after an anonymous request was refused. */
  mode: "token" | "fallback" | "none";
  /** Name (never the value) of the variable the token came from. */
  envName?: string;
  /** URL prefix the header is scoped to, e.g. `https://github.com/`. */
  scope?: string;
}

const configured = new Map<string, GitAuthResult>();

function fallbackTokens(host: string, env: NodeJS.ProcessEnv): string[] {
  const hostOf = (value: string | undefined) => {
    try {
      return value ? new URL(value.includes("://") ? value : `https://${value}`).hostname.toLowerCase() : undefined;
    } catch {
      return undefined;
    }
  };
  const names = ["GROUNDTRUTH_GIT_TOKEN"];
  if (host === "github.com" || host === hostOf(env["GITHUB_SERVER_URL"])) names.push("GITHUB_TOKEN");
  if (/(^|\.)gitlab\./.test(host) || host === "gitlab.com" || host === hostOf(env["CI_SERVER_HOST"])) names.push("GITLAB_TOKEN");
  return names.filter((name) => (env[name] ?? "").trim() !== "");
}

/**
 * Prepares authentication for fetching `repo.url` over HTTPS. A `repo.tokenEnv` token is always
 * used. Otherwise `GROUNDTRUTH_GIT_TOKEN`, `GITHUB_TOKEN` (GitHub hosts), or `GITLAB_TOKEN` (GitLab
 * hosts) is used only after one anonymous `git ls-remote` is refused, so public repositories are read
 * exactly as before. SSH remotes authenticate with the user's SSH agent and keys. Idempotent per URL.
 */
export function configureGitAuth(repo: Pick<ResolvedRepoConfig, "url" | "tokenEnv">, options: { cwd?: string; env?: NodeJS.ProcessEnv; log?: (message: string) => void } = {}): GitAuthResult {
  const env = options.env ?? process.env;
  const key = `${repo.url}\0${repo.tokenEnv ?? ""}`;
  const cached = configured.get(key);
  if (cached) return cached;
  let result: GitAuthResult = { mode: "none" };
  if (!/^https?:\/\//i.test(repo.url)) {
    if (repo.tokenEnv) options.log?.(`git auth: repo.tokenEnv applies to HTTPS remotes; ${repo.url} authenticates with your SSH agent and keys`);
  } else if (repo.tokenEnv) {
    const token = (env[repo.tokenEnv] ?? "").trim();
    if (token === "") {
      options.log?.(`git auth: ${repo.tokenEnv} is not set; fetching ${repo.url} without a token`);
    } else {
      result = { mode: "token", envName: repo.tokenEnv, scope: registerGitToken(repo.url, token) };
    }
  } else {
    const host = new URL(repo.url).hostname.toLowerCase();
    const candidates = fallbackTokens(host, env);
    if (candidates.length > 0) {
      const anonymous = git(options.cwd ?? process.cwd(), ["ls-remote", repo.url, "HEAD"], { allowFailure: true });
      if (anonymous.trim() === "") {
        const envName = candidates[0] as string;
        result = { mode: "fallback", envName, scope: registerGitToken(repo.url, env[envName] as string) };
      }
    }
  }
  if (result.mode !== "none") options.log?.(`git auth: sending $${result.envName} to ${result.scope} (header only; never stored or logged)`);
  configured.set(key, result);
  return result;
}

/** Forgets cached {@link configureGitAuth} results (tests). */
export function resetGitAuth(): void {
  configured.clear();
}
