import { describe, expect, it } from "vitest";
import { ConfigError, looksSecret, resolveConfig, resolvedRepoWebUrl, shouldRedactEnvDefault, type EverdocConfig } from "../src/index.js";

function issuesOf(config: EverdocConfig): string[] {
  try {
    resolveConfig(config);
  } catch (error) {
    expect(error).toBeInstanceOf(ConfigError);
    return (error as ConfigError).issues.map((issue) => `${issue.path}: ${issue.message}`);
  }
  return [];
}

describe("repo forms", () => {
  it("keeps HTTPS URLs and { url, name } exactly as before", () => {
    expect(resolveConfig({ repo: { url: "https://github.com/pingdotgg/t3code", name: "T3 Code" } }).repo).toStrictEqual({ url: "https://github.com/pingdotgg/t3code", name: "T3 Code" });
    expect(resolveConfig({ repo: "https://github.com/acme/app.git" }).repo).toStrictEqual({ url: "https://github.com/acme/app", name: "acme/app" });
  });

  it("expands GitHub owner/repo shorthand", () => {
    expect(resolveConfig({ repo: "acme/app" }).repo).toStrictEqual({ url: "https://github.com/acme/app", name: "acme/app" });
    expect(resolveConfig({ repo: { url: "acme/app", name: "App" } }).repo).toStrictEqual({ url: "https://github.com/acme/app", name: "App" });
    expect(issuesOf({ repo: { url: "../app" } })).toEqual(['repo.url: must be a valid URL, received "../app"']);
  });

  it("fetches SSH remotes as configured and derives an HTTPS web URL", () => {
    const scp = resolveConfig({ repo: "git@github.com:acme/private-app.git" });
    expect(scp.repo).toStrictEqual({ url: "git@github.com:acme/private-app.git", name: "acme/private-app", webUrl: "https://github.com/acme/private-app" });
    expect(scp.site.title).toBe("acme/private-app");
    const ssh = resolveConfig({ repo: { url: "ssh://git@gitlab.corp.example:2222/platform/sub/api.git" } });
    expect(ssh.repo).toMatchObject({ url: "ssh://git@gitlab.corp.example:2222/platform/sub/api.git", webUrl: "https://gitlab.corp.example/platform/sub/api", name: "platform/sub/api" });
    expect(resolvedRepoWebUrl(ssh.repo)).toBe("https://gitlab.corp.example/platform/sub/api");
  });

  it("lets repo.webUrl override the browsable URL (GitHub Enterprise, self-hosted GitLab)", () => {
    const config = resolveConfig({ repo: { url: "git@git.corp.example:org/repo.git", webUrl: "https://code.corp.example/org/repo/", tokenEnv: "CORP_TOKEN" } });
    expect(config.repo).toStrictEqual({ url: "git@git.corp.example:org/repo.git", name: "org/repo", webUrl: "https://code.corp.example/org/repo", tokenEnv: "CORP_TOKEN" });
  });

  it("accepts local clones: '.', relative and absolute paths, and { local }", () => {
    expect(resolveConfig({ repo: "." }).repo).toStrictEqual({ url: "", name: "", local: "." });
    expect(resolveConfig({ repo: "../app" }).repo).toMatchObject({ local: "../app" });
    expect(resolveConfig({ repo: "/srv/app" }).repo).toMatchObject({ local: "/srv/app" });
    expect(resolveConfig({ repo: { local: ".", url: "https://github.com/acme/app", name: "App" } }).repo).toStrictEqual({ url: "https://github.com/acme/app", name: "App", local: "." });
  });

  it("rejects embedded credentials, bad token variable names, and bad web URLs", () => {
    expect(issuesOf({ repo: { url: "https://x-access-token:ghp_secret@github.com/acme/app" } })).toEqual([
      "repo.url: must not embed credentials; set repo.tokenEnv to the name of an environment variable holding the token",
    ]);
    expect(issuesOf({ repo: { url: "https://github.com/a/b", tokenEnv: "not a var" } })).toEqual(["repo.tokenEnv: must be an environment variable name"]);
    expect(issuesOf({ repo: { url: "https://github.com/a/b", webUrl: "github.com/a/b" } })).toEqual(["repo.webUrl: must be an http(s) URL with the repository path"]);
    expect(issuesOf({ repo: { local: "" } })).toEqual(["repo.local: must be a non-empty path"]);
  });
});

describe("privacy", () => {
  it("is absent unless configured, so existing configs resolve unchanged", () => {
    expect("privacy" in resolveConfig({ repo: "acme/app" })).toBe(false);
  });

  it("redacts every default with true, likely secrets with 'secrets', and custom patterns with regexes", () => {
    const all = resolveConfig({ repo: "acme/app", privacy: { redactEnvDefaults: true } }).privacy;
    const secrets = resolveConfig({ repo: "acme/app", privacy: { redactEnvDefaults: "secrets", stripSourceLinks: true, noindex: true } }).privacy;
    const custom = resolveConfig({ repo: "acme/app", privacy: { redactEnvDefaults: ["^INTERNAL_", "_URL$"] } }).privacy;
    expect(secrets).toMatchObject({ redactEnvDefaults: "secrets", stripSourceLinks: true, noindex: true });
    for (const name of ["PORT", "LOG_LEVEL", "STRIPE_API_KEY"]) expect(shouldRedactEnvDefault(all, name)).toBe(true);
    for (const name of ["STRIPE_API_KEY", "JWT_SECRET", "GITHUB_TOKEN", "DB_PASSWORD", "SMTP_PASS", "PRIVATE_KEY_PEM", "GCP_CREDENTIALS", "SENTRY_DSN", "SLACK_WEBHOOK_URL", "AUTH_ISSUER"]) {
      expect(shouldRedactEnvDefault(secrets, name), name).toBe(true);
    }
    for (const name of ["PORT", "LOG_LEVEL", "REGION"]) expect(shouldRedactEnvDefault(secrets, name), name).toBe(false);
    expect(shouldRedactEnvDefault(secrets, "SESSION_SIGNER", true)).toBe(true);
    expect(shouldRedactEnvDefault(custom, "INTERNAL_HOST")).toBe(true);
    expect(shouldRedactEnvDefault(custom, "api_url")).toBe(true);
    expect(shouldRedactEnvDefault(custom, "JWT_SECRET")).toBe(false);
    expect(shouldRedactEnvDefault(undefined, "JWT_SECRET")).toBe(false);
  });

  it("reports invalid redaction patterns", () => {
    expect(issuesOf({ repo: "acme/app", privacy: { redactEnvDefaults: ["(" ] } })).toEqual([expect.stringMatching(/^privacy\.redactEnvDefaults\[0\]: invalid regular expression/)]);
  });
});

describe("looksSecret", () => {
  it("flags credential-like names", () => {
    for (const name of ["OAUTH_CLIENT_SECRET", "VITE_OAUTH_CLIENT_SECRET", "ACME_PRIVATE_KEY", "STRIPE_API_KEY", "GITHUB_TOKEN", "JWT_SECRET", "DB_PASSWORD", "AWS_ACCESS_KEY_ID", "AUTH_SECRET", "SENTRY_DSN", "WEBHOOK_SIGNING_SECRET", "GCP_CREDENTIALS"]) {
      expect(looksSecret(name), name).toBe(true);
    }
  });

  it("does not flag public OAuth client IDs or ordinary settings", () => {
    for (const name of ["OAUTH_CLIENT_ID", "VITE_OAUTH_CLIENT_ID", "NEXT_PUBLIC_AUTH0_CLIENT_ID", "GOOGLE_CLIENT_ID", "client_id", "PORT", "LOG_LEVEL", "REGION"]) {
      expect(looksSecret(name), name).toBe(false);
    }
  });
});
