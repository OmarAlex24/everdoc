import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { clearGitTokens, configureGitAuth, git, GitError, gitEnv, loadConfig, redactSecrets, registerGitToken, resetGitAuth, sanitizeRemoteUrl } from "../src/index.js";

const TOKEN = "ghp_TestToken0123456789abcdefABCDEF";

afterEach(() => {
  clearGitTokens();
  resetGitAuth();
});

describe("git token injection", () => {
  it("scopes an Authorization header to the remote's host through GIT_CONFIG_* (never argv or disk)", () => {
    const scope = registerGitToken("https://github.example.com/org/repo", TOKEN);
    expect(scope).toBe("https://github.example.com/");
    const env = gitEnv();
    const count = Number(env["GIT_CONFIG_COUNT"]);
    const keys = Array.from({ length: count }, (_, index) => env[`GIT_CONFIG_KEY_${index}`]);
    const index = keys.indexOf("http.https://github.example.com/.extraheader");
    expect(index).toBeGreaterThanOrEqual(0);
    const header = env[`GIT_CONFIG_VALUE_${index}`] as string;
    expect(header).toBe(`Authorization: Basic ${Buffer.from(`x-access-token:${TOKEN}`).toString("base64")}`);
    // git itself sees the header for that host only.
    const dir = mkdtempSync(join(tmpdir(), "grt-auth-"));
    try {
      expect(git(dir, ["config", "--get-urlmatch", "http.extraheader", "https://github.example.com/org/repo"]).trim()).toBe(header);
      expect(git(dir, ["config", "--get-urlmatch", "http.extraheader", "https://evil.example.com/org/repo"], { allowFailure: true }).trim()).toBe("");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("uses oauth2 for GitLab hosts and refuses plain HTTP except to loopback", () => {
    registerGitToken("https://gitlab.example.com/g/p", "glpat-abcdefghijklmnop");
    expect(Object.values(gitEnv()).some((value) => value === `Authorization: Basic ${Buffer.from("oauth2:glpat-abcdefghijklmnop").toString("base64")}`)).toBe(true);
    expect(() => registerGitToken("http://git.example.com/g/p", TOKEN)).toThrow(/Refusing to send a git token over http/);
    expect(registerGitToken("http://127.0.0.1:8080/acme", TOKEN)).toBe("http://127.0.0.1:8080/");
  });

  it("redacts tokens, their base64 form, Authorization values, and URL credentials", () => {
    registerGitToken("https://github.example.com/org/repo", TOKEN);
    const basic = Buffer.from(`x-access-token:${TOKEN}`).toString("base64");
    const text = `fatal: token ${TOKEN} header ${basic}\nAuthorization: Bearer abc.def.ghi\nhttps://user:${TOKEN}@github.example.com/org/repo`;
    const clean = redactSecrets(text);
    expect(clean).not.toContain(TOKEN);
    expect(clean).not.toContain(basic);
    expect(clean).not.toContain("abc.def.ghi");
    expect(clean).toContain("https://***@github.example.com/org/repo");
  });

  it("never puts a token in a GitError message, even when git echoes it", () => {
    registerGitToken("https://github.example.com/org/repo", TOKEN);
    const error = new GitError(["fetch", "origin"], `fatal: Authentication failed for 'https://x-access-token:${TOKEN}@github.example.com/org/repo/'\n`, 128);
    expect(error.message).not.toContain(TOKEN);
    expect(error.stderr).not.toContain(TOKEN);
    expect(error.message).toMatch(/private repository\? set repo\.tokenEnv/);
  });

  it("uses repo.tokenEnv when set, and ignores it for SSH remotes", () => {
    const logs: string[] = [];
    expect(configureGitAuth({ url: "https://github.example.com/org/repo", tokenEnv: "ORG_TOKEN" }, { env: { ORG_TOKEN: TOKEN }, log: (line) => logs.push(line) })).toEqual({ mode: "token", envName: "ORG_TOKEN", scope: "https://github.example.com/" });
    expect(logs.join("\n")).toContain("$ORG_TOKEN");
    expect(logs.join("\n")).not.toContain(TOKEN);
    expect(configureGitAuth({ url: "git@github.com:org/repo.git", tokenEnv: "ORG_TOKEN" }, { env: { ORG_TOKEN: TOKEN }, log: (line) => logs.push(line) })).toEqual({ mode: "none" });
  });

  it("drops credentials from remote URLs", () => {
    expect(sanitizeRemoteUrl(`https://x-access-token:${TOKEN}@github.com/acme/app.git`)).toBe("https://github.com/acme/app.git");
    expect(sanitizeRemoteUrl("git@github.com:acme/app.git")).toBe("git@github.com:acme/app.git");
  });
});

describe("in-repo mode (repo: \".\")", () => {
  let root: string;
  let repo: string;
  const run = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, stdio: "pipe", env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", HOME: root, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } }).toString();

  beforeAll(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "grt-inrepo-")));
    repo = join(root, "private-app");
    mkdirSync(join(repo, "tools"), { recursive: true });
    run(root, "init", "-q", "-b", "trunk", repo);
    writeFileSync(join(repo, "package.json"), '{ "name": "private-app" }\n');
    writeFileSync(join(repo, "groundtruth.config.ts"), 'export default { repo: "." };\n');
    writeFileSync(join(repo, "tools", "groundtruth.config.ts"), 'export default { repo: { local: "..", name: "Private App" }, site: { title: "Atlas" } };\n');
    run(repo, "add", "-A");
    run(repo, "commit", "-q", "-m", "init");
  });

  afterAll(() => rmSync(root, { recursive: true, force: true }));

  it("reads the git root and the SSH origin for permalinks", async () => {
    run(repo, "remote", "add", "origin", "git@github.com:acme/private-app.git");
    const { config } = await loadConfig(join(repo, "groundtruth.config.ts"));
    expect(config.repo).toStrictEqual({ url: "git@github.com:acme/private-app.git", name: "acme/private-app", webUrl: "https://github.com/acme/private-app", local: repo });
    expect(config.site.title).toBe("acme/private-app");
    run(repo, "remote", "remove", "origin");
  });

  it("drops credentials from an HTTPS origin and resolves paths against the config file", async () => {
    run(repo, "remote", "add", "origin", `https://x-access-token:${TOKEN}@github.com/acme/private-app.git`);
    const { config } = await loadConfig(join(repo, "tools", "groundtruth.config.ts"));
    expect(config.repo).toStrictEqual({ url: "https://github.com/acme/private-app.git", name: "Private App", webUrl: "https://github.com/acme/private-app", local: repo });
    expect(config.site.title).toBe("Atlas");
    expect(JSON.stringify(config)).not.toContain(TOKEN);
    run(repo, "remote", "remove", "origin");
  });

  it("falls back to the directory name without a remote, leaving the clone untouched", async () => {
    const before = [run(repo, "status", "--porcelain"), run(repo, "branch", "--show-current"), run(repo, "rev-parse", "HEAD")];
    const { config } = await loadConfig(join(repo, "groundtruth.config.ts"));
    expect(config.repo).toStrictEqual({ url: "", name: "private-app", local: repo });
    expect([run(repo, "status", "--porcelain"), run(repo, "branch", "--show-current"), run(repo, "rev-parse", "HEAD")]).toEqual(before);
  });
});
