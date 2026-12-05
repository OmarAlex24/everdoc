import { execFileSync, spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { clearGitTokens, resetGitAuth, runExtract } from "@everdoc/engine";
import { jsExtractors } from "@everdoc/extractors-js";
import type { EnvVarEntity, Snapshot } from "@everdoc/ir";
import { createRemoteDataSource } from "@everdoc/mcp";
import { finalizeSite } from "@everdoc/site";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { main, resolveStaticFile, serveSite } from "../src/index.js";
import { createFixtureRepo } from "./fixture-repo.js";
import { startPrivateGitServer, type PrivateGitServer } from "./git-server.js";
import { checkSiteLinks } from "./site-links.js";

const GIT_TOKEN = "ghp_PrivateGitToken0123456789abcdefXYZ";
const SITE_TOKEN = "everdoc_site_token_0123456789abcdef0123456789";
const SECRET_DEFAULT = "sk-live-DO-NOT-PUBLISH-42";
const BIN = fileURLToPath(new URL("../bin/everdoc.js", import.meta.url));

let repo: string;
let root: string;

const capture = () => {
  const lines: string[] = [];
  return { lines, text: () => lines.join("\n"), io: { out: (line: string) => lines.push(line), err: (line: string) => lines.push(line) } };
};

/** Repository-relative paths of files under `dir` whose content contains `needle`. */
function filesContaining(dir: string, needle: string): string[] {
  const hits: string[] = [];
  const walk = (current: string) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const path = join(current, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (statSync(path).size < 64 * 1024 * 1024 && readFileSync(path).includes(needle)) hits.push(path.slice(dir.length + 1));
    }
  };
  if (existsSync(dir)) walk(dir);
  return hits.sort();
}

function gitIn(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    stdio: "pipe",
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", HOME: root, GIT_AUTHOR_NAME: "Acme Dev", GIT_AUTHOR_EMAIL: "dev@acme.test", GIT_COMMITTER_NAME: "Acme Dev", GIT_COMMITTER_EMAIL: "dev@acme.test", GIT_AUTHOR_DATE: "2026-01-09T12:00:00Z", GIT_COMMITTER_DATE: "2026-01-09T12:00:00Z" },
  }).toString();
}

function writeConfig(dir: string, body: string): string {
  mkdirSync(dir, { recursive: true });
  const path = join(dir, "everdoc.config.ts");
  writeFileSync(path, `export default ${body};\n`);
  return path;
}

const CHANNELS = `channels: { stable: { tag: "^v\\\\d+\\\\.\\\\d+\\\\.\\\\d+$" }, nightly: { branch: "main" } }, compare: [{ base: "stable", head: "nightly" }], docs: { include: ["README.md", "docs/**/*.md"] }`;

beforeAll(() => {
  repo = createFixtureRepo();
  root = dirname(repo);
  // One secret and one ordinary default, released as v1.2.0 (stable) and on main (nightly).
  appendFileSync(join(repo, "apps/api/src/db.ts"), `\nconst { API_SIGNING_SECRET = "${SECRET_DEFAULT}", DEPLOY_REGION = "eu-west-3" } = process.env;\nexport const settings = { API_SIGNING_SECRET, DEPLOY_REGION };\n`);
  gitIn(repo, "add", "-A");
  gitIn(repo, "commit", "-q", "-m", "feat(api): signing key and region");
  gitIn(repo, "tag", "v1.2.0");
});

afterAll(() => {
  if (root) rmSync(root, { recursive: true, force: true });
});

describe("private HTTPS remote: token auth via an env-injected Authorization header", () => {
  let git: PrivateGitServer;
  const resetAuth = () => {
    delete process.env["ACME_GIT_TOKEN"];
    delete process.env["EVERDOC_GIT_TOKEN"];
    clearGitTokens();
    resetGitAuth();
  };

  beforeAll(async () => {
    const bare = join(root, "srv", "acme");
    execFileSync("git", ["clone", "--bare", "-q", repo, bare]);
    execFileSync("git", ["-C", bare, "config", "uploadpack.allowFilter", "true"]);
    execFileSync("git", ["-C", bare, "config", "uploadpack.allowAnySHA1InWant", "true"]);
    git = await startPrivateGitServer(join(root, "srv"), GIT_TOKEN, join(root, "git-requests.jsonl"));
  });

  afterEach(resetAuth);
  afterAll(async () => {
    resetAuth();
    await git?.close();
  });

  it("clones and extracts with repo.tokenEnv, never writing the token anywhere", async () => {
    const config = writeConfig(join(root, "remote-cfg"), `{ repo: { url: "${git.origin}/acme.git", tokenEnv: "ACME_GIT_TOKEN", name: "Acme" }, ${CHANNELS} }`);
    process.env["ACME_GIT_TOKEN"] = GIT_TOKEN;
    const out = join(root, "remote-out");
    const work = join(root, "remote-gt");
    const run = capture();
    const code = await main(["extract", "--config", config, "--out", out, "--work-dir", work, "--quiet"], run.io);
    expect(code, run.text()).toBe(0);
    const snapshot = JSON.parse(readFileSync(join(out, "stable", "snapshot.json"), "utf8")) as Snapshot;
    expect(snapshot.meta).toMatchObject({ ref: "v1.2.0", repo: { url: `${git.origin}/acme`, name: "Acme" } });
    expect(existsSync(join(out, "compare", "stable...nightly", "diff.json"))).toBe(true);
    // The blobless mirror's config names the remote but holds no credentials.
    const mirrors = readdirSync(join(work, "git"));
    expect(mirrors).toHaveLength(1);
    expect(readFileSync(join(work, "git", mirrors[0] as string, "config"), "utf8")).toContain(`url = ${git.origin}/acme`);
    const basic = Buffer.from(`x-access-token:${GIT_TOKEN}`).toString("base64");
    for (const needle of [GIT_TOKEN, basic]) {
      expect(filesContaining(work, needle)).toEqual([]);
      expect(filesContaining(out, needle)).toEqual([]);
    }
    expect(run.text()).not.toContain(GIT_TOKEN);
    // Every request authenticated with the header; the URL never carried the token.
    const requests = git.requests();
    expect(requests.length).toBeGreaterThan(2);
    expect(requests.every((request) => request.authorization === `Basic ${basic}` && !request.url.includes(GIT_TOKEN))).toBe(true);
  }, 120_000);

  it("fails with a clear, token-free error without a token or with a wrong one", async () => {
    const config = writeConfig(join(root, "remote-cfg-2"), `{ repo: { url: "${git.origin}/acme", tokenEnv: "ACME_GIT_TOKEN" }, ${CHANNELS} }`);
    const anonymous = capture();
    expect(await main(["extract", "--config", config, "--out", join(root, "o2"), "--work-dir", join(root, "w2"), "--quiet"], anonymous.io)).toBe(1);
    expect(anonymous.text()).toMatch(/private repository\? set repo\.tokenEnv/);
    resetAuth();
    const wrong = "ghp_WrongToken9876543210zyxwvu";
    process.env["ACME_GIT_TOKEN"] = wrong;
    const rejected = capture();
    expect(await main(["extract", "--config", config, "--out", join(root, "o3"), "--work-dir", join(root, "w3"), "--quiet"], rejected.io)).toBe(1);
    expect(rejected.text()).toMatch(/git .* failed/);
    expect(rejected.text()).not.toContain(wrong);
    expect(rejected.text()).not.toContain(Buffer.from(`x-access-token:${wrong}`).toString("base64"));
  }, 120_000);

  it("falls back to EVERDOC_GIT_TOKEN only after an anonymous request is refused", async () => {
    const config = writeConfig(join(root, "remote-cfg-3"), `{ repo: "${git.origin}/acme", ${CHANNELS} }`);
    process.env["EVERDOC_GIT_TOKEN"] = GIT_TOKEN;
    const run = capture();
    expect(await main(["resolve", "--config", config, "--out", join(root, "refs.lock.json")], run.io), run.text()).toBe(0);
    expect(run.text()).toContain("git auth: sending $EVERDOC_GIT_TOKEN");
    expect(run.text()).not.toContain(GIT_TOKEN);
  }, 60_000);
});

describe("privacy, authenticated everdoc serve, remote MCP, and the Cloudflare worker", () => {
  let site: string;
  let data: string;
  let server: Server | undefined;
  let origin: string;
  let stable: Snapshot;

  beforeAll(async () => {
    const config = writeConfig(join(root, "privacy-cfg"), `{ repo: { url: "https://github.com/acme/acme", name: "Acme" }, ${CHANNELS}, privacy: { stripSourceLinks: true, redactEnvDefaults: "secrets", noindex: true } }`);
    site = join(root, "private-site");
    const work = join(root, "private-gt");
    data = join(work, "out");
    const run = capture();
    const code = await main(["build", "--config", config, "--local-repo", repo, "--out", site, "--work-dir", work, "--quiet"], run.io);
    expect(code, run.text()).toBe(0);
    stable = JSON.parse(readFileSync(join(site, "stable", "snapshot.json"), "utf8")) as Snapshot;
    server = await serveSite({ dir: site, port: 0, token: SITE_TOKEN });
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }, 240_000);

  afterAll(() => server?.close());

  const env = (snapshot: Snapshot, name: string) => snapshot.entities.find((entity): entity is EnvVarEntity => entity.kind === "env-var" && entity.name === name);

  it("redacts secret env defaults before snapshot.json, llms.txt, Markdown, and HTML are written", () => {
    expect(env(stable, "API_SIGNING_SECRET")?.default).toBe("[redacted]");
    expect(env(stable, "DEPLOY_REGION")?.default).toBe("eu-west-3");
    expect(stable.meta.privacy).toEqual({ stripSourceLinks: true, noindex: true, redactedEnvDefaults: 1 });
    expect(filesContaining(site, SECRET_DEFAULT)).toEqual([]);
    expect(filesContaining(data, SECRET_DEFAULT)).toEqual([]);
    expect(readFileSync(join(site, "stable", "reference", "env.md"), "utf8")).toContain("[redacted]");
    // The Env Explorer's rows ship in data/env.json (the page carries the outline).
    expect(filesContaining(site, "eu-west-3")).toContain("stable/data/env.json");
    expect(readFileSync(join(site, "stable", "reference", "env.html"), "utf8")).toContain('id="env-var-deploy_region"');
  });

  it("redacts every default with true and matching names with regexes", async () => {
    const extract = async (privacy: string) => {
      const config = writeConfig(join(root, `redact-${privacy.length}`), `{ repo: { url: "https://github.com/acme/acme" }, ${CHANNELS}, privacy: ${privacy} }`);
      const result = await runExtract({ configPath: config, localRepo: repo, channels: ["stable"], out: join(root, `redact-out-${privacy.length}`), workDir: join(root, "private-gt"), extractors: jsExtractors });
      return result.channels[0]?.snapshot as Snapshot;
    };
    const all = await extract("{ redactEnvDefaults: true }");
    expect([env(all, "API_SIGNING_SECRET")?.default, env(all, "DEPLOY_REGION")?.default, env(all, "LOG_LEVEL")?.default]).toEqual(["[redacted]", "[redacted]", "[redacted]"]);
    const custom = await extract('{ redactEnvDefaults: ["^DEPLOY_"] }');
    expect([env(custom, "API_SIGNING_SECRET")?.default, env(custom, "DEPLOY_REGION")?.default]).toEqual([SECRET_DEFAULT, "[redacted]"]);
  }, 120_000);

  it("strips external repository links but keeps repository-relative paths", () => {
    expect(stable.meta.repo).toEqual({ url: "Acme", name: "Acme" });
    expect(stable.history?.releases.every((release) => release.url === undefined)).toBe(true);
    expect(filesContaining(site, "github.com/acme/acme")).toEqual([]);
    expect(readFileSync(join(site, "llms.txt"), "utf8")).toContain("static analysis of Acme (no LLM");
    const env = readFileSync(join(site, "stable", "data", "env.json"), "utf8");
    expect(env).toContain("apps/api/src/db.ts");
    expect(JSON.parse(env)).toMatchObject({ v: 1, linkBase: "" });
    expect(checkSiteLinks(site, "/").problems).toEqual([]);
  });

  it("emits noindex meta tags, X-Robots-Tag, and a Disallow-all robots.txt", () => {
    expect(readFileSync(join(site, "robots.txt"), "utf8")).toBe("User-agent: *\nDisallow: /\n");
    for (const page of ["index.html", "stable.html", "stable/reference/env.html", "compare/stable...nightly.html", "404.html"]) {
      expect(readFileSync(join(site, page), "utf8"), page).toMatch(/<meta name="robots" content="noindex, nofollow"\s*\/?>/);
    }
    expect(readFileSync(join(site, "_headers"), "utf8")).toContain('/*\n  Link: </llms.txt>; rel="alternate"; type="text/markdown"\n  X-Robots-Tag: noindex, nofollow');
  });

  it("everdoc serve: /healthz is open; MCP and data need the token; browsers are sent to sign in", async () => {
    const health = await fetch(`${origin}/healthz`);
    expect(health.status).toBe(200);
    expect(await health.json()).toEqual({ ok: true });
    const mcp = await fetch(`${origin}/mcp`, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" }, body: "{}" });
    expect(mcp.status).toBe(401);
    expect(mcp.headers.get("www-authenticate")).toBe('Bearer realm="everdoc"');
    const page = await fetch(`${origin}/stable/architecture?tab=1`, { headers: { accept: "text/html" }, redirect: "manual" });
    expect(page.status).toBe(302);
    expect(page.headers.get("location")).toBe("/_auth/login?next=%2Fstable%2Farchitecture%3Ftab%3D1");
    expect((await fetch(`${origin}/`, { headers: { accept: "text/html" }, redirect: "manual" })).headers.get("location")).toBe("/_auth/login?next=%2F");
    expect((await fetch(`${origin}/stable/snapshot.json`)).status).toBe(401);
    expect((await fetch(`${origin}/stable/snapshot.json`, { headers: { authorization: "Bearer wrong-token-0123456789" } })).status).toBe(401);
    const ok = await fetch(`${origin}/stable/architecture`, { headers: { authorization: `Bearer ${SITE_TOKEN}` } });
    expect(ok.status).toBe(200);
    expect(ok.headers.get("cache-control")).toBe("private, no-cache");
    const login = await fetch(`${origin}/_auth/login?next=%2Fstable`);
    expect(login.status).toBe(200);
    const html = await login.text();
    expect(html).toContain("<h1>Acme</h1>");
    expect(html).toContain('value="/stable"');
    expect(html).not.toContain(SITE_TOKEN);
  });

  it("everdoc serve: browser sign-in sets an HttpOnly session cookie that opens pages (not MCP)", async () => {
    const form = (token: string, next = "/stable") => new URLSearchParams({ token, next }).toString();
    const post = (body: string, headers: Record<string, string> = {}) => fetch(`${origin}/_auth/login`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", ...headers }, body, redirect: "manual" });
    const bad = await post(form("not-the-token"));
    expect(bad.status).toBe(401);
    expect(bad.headers.get("set-cookie")).toBeNull();
    expect(await bad.text()).toContain("That token is not valid.");
    const good = await post(form(SITE_TOKEN));
    expect(good.status).toBe(303);
    expect(good.headers.get("location")).toBe("/stable");
    const cookie = good.headers.get("set-cookie") as string;
    expect(cookie).toMatch(/^everdoc_session=\d+\.[A-Za-z0-9_-]{43}; Max-Age=604800; Path=\/; HttpOnly; SameSite=Lax$/);
    expect(cookie).not.toContain(SITE_TOKEN);
    const session = cookie.split(";")[0] as string;
    const home = await fetch(`${origin}/`, { headers: { cookie: session, accept: "text/html" }, redirect: "manual" });
    expect(home.status).toBe(200);
    expect(await home.text()).toContain("<title>Acme</title>");
    expect((await fetch(`${origin}/stable/search-index.json`, { headers: { cookie: session } })).status).toBe(200);
    expect((await fetch(`${origin}/mcp`, { method: "POST", headers: { cookie: session, "content-type": "application/json" }, body: "{}" })).status).toBe(401);
    expect((await fetch(`${origin}/`, { headers: { cookie: `${session.slice(0, -2)}xx`, accept: "text/html" }, redirect: "manual" })).status).toBe(302);
    // Behind an HTTPS proxy the cookie is Secure; open redirects and cross-site posts are refused.
    expect((await post(form(SITE_TOKEN), { "x-forwarded-proto": "https" })).headers.get("set-cookie")).toMatch(/; Secure$/);
    expect((await post(form(SITE_TOKEN, "https://evil.example/phish"))).headers.get("location")).toBe("/");
    expect((await post(form(SITE_TOKEN, "//evil.example"))).headers.get("location")).toBe("/");
    expect((await post(form(SITE_TOKEN), { origin: "https://evil.example" })).status).toBe(403);
    const logout = await fetch(`${origin}/_auth/logout`, { method: "POST", headers: { cookie: session }, redirect: "manual" });
    expect(logout.status).toBe(303);
    expect(logout.headers.get("set-cookie")).toBe("everdoc_session=; Max-Age=0; Path=/; HttpOnly; SameSite=Lax");
  });

  it("everdoc mcp --remote --token-env answers search, get_entity, and diff_channels through the protected server", async () => {
    const child = spawn(process.execPath, [BIN, "mcp", "--remote", origin, "--token-env", "EVERDOC_SITE_TOKEN"], { env: { ...process.env, EVERDOC_SITE_TOKEN: SITE_TOKEN }, stdio: ["pipe", "pipe", "pipe"] }) as ChildProcessWithoutNullStreams;
    const stderr: string[] = [];
    child.stderr.on("data", (chunk: Buffer) => stderr.push(chunk.toString()));
    const pending = new Map<number, (message: Record<string, any>) => void>();
    let buffer = "";
    child.stdout.on("data", (chunk: Buffer) => {
      buffer += chunk.toString();
      for (let newline = buffer.indexOf("\n"); newline >= 0; newline = buffer.indexOf("\n")) {
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        if (!line) continue;
        const message = JSON.parse(line) as Record<string, any>;
        if (typeof message["id"] === "number") pending.get(message["id"])?.(message);
      }
    });
    let id = 0;
    const request = (method: string, params: Record<string, unknown>) =>
      new Promise<Record<string, any>>((resolve, reject) => {
        const current = ++id;
        const timer = setTimeout(() => reject(new Error(`${method} timed out; stderr: ${stderr.join("")}`)), 20_000);
        pending.set(current, (message) => {
          clearTimeout(timer);
          resolve(message);
        });
        child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: current, method, params })}\n`);
      });
    const tool = async (name: string, args: Record<string, unknown>) => {
      const response = await request("tools/call", { name, arguments: args });
      const result = response["result"] as { content: Array<{ text: string }>; isError?: boolean };
      expect(result.isError, result.content[0]?.text).toBeFalsy();
      return JSON.parse(result.content[0]?.text ?? "null") as Record<string, any>;
    };
    try {
      const init = await request("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "e2e", version: "1" } });
      expect(init["result"]?.serverInfo?.name).toBe("everdoc");
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
      const search = await tool("search", { query: "DEPLOY_REGION" });
      expect(JSON.stringify(search)).toContain("env-var:DEPLOY_REGION");
      const entity = await tool("get_entity", { id: "env-var:API_SIGNING_SECRET" });
      expect(JSON.stringify(entity)).toContain("[redacted]");
      expect(JSON.stringify(entity)).not.toContain(SECRET_DEFAULT);
      expect(JSON.stringify(entity)).not.toContain("github.com/acme/acme");
      const diff = await tool("diff_channels", { base: "stable", head: "nightly" });
      expect(diff["base"]?.channel ?? diff["diff"]?.base?.channel ?? JSON.stringify(diff)).toContain("stable");
    } finally {
      child.kill();
    }
    expect(stderr.join("")).toContain(`everdoc mcp: serving stable, nightly from ${origin}`);
    expect(stderr.join("")).not.toContain(SITE_TOKEN);
  }, 60_000);

  it("everdoc mcp --remote without a token (or a wrong one) fails with a clear error that never echoes the token", async () => {
    const run = capture();
    expect(await main(["mcp", "--remote", origin], run.io)).toBe(1);
    expect(run.text()).toContain("401 Unauthorized (this site requires a token: pass --token-env <VAR>)");
    const wrong = "wrong-token-abcdefghijklmnop";
    await expect(createRemoteDataSource(origin, { token: wrong }).channels()).rejects.toThrow(/401 Unauthorized \(the token was rejected\)/);
    await expect(createRemoteDataSource(origin, { token: wrong }).channels()).rejects.not.toThrow(wrong);
    expect(await createRemoteDataSource(origin, { token: SITE_TOKEN }).channels()).toEqual(["stable", "nightly"]);
  });

  it("Cloudflare _worker.js: open without EVERDOC_TOKEN, Bearer-protected MCP with it, everything with EVERDOC_PROTECT_ALL", async () => {
    const worker = (await import(pathToFileURL(join(site, "_worker.js")).href)) as { default: { fetch(request: Request, env: Record<string, unknown>): Promise<Response> } };
    const ASSETS = {
      async fetch(request: Request) {
        const file = resolveStaticFile(site, new URL(request.url).pathname);
        return file ? new Response(readFileSync(file), { status: 200 }) : new Response("Not found", { status: 404 });
      },
    };
    const initialize = (headers: Record<string, string> = {}) =>
      new Request("https://atlas.example/mcp", {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "e2e", version: "1" } } }),
      });
    const page = (headers: Record<string, string> = {}) => new Request("https://atlas.example/stable/architecture", { headers });
    const call = (request: Request, env: Record<string, unknown> = {}) => worker.default.fetch(request, { ASSETS, ...env });
    // Unset token: 100% open, as before.
    expect((await call(initialize())).status).toBe(200);
    expect((await call(page())).status).toBe(200);
    // EVERDOC_TOKEN: MCP needs the Bearer token; pages stay open.
    const secured = { EVERDOC_TOKEN: SITE_TOKEN };
    const denied = await call(initialize(), secured);
    expect(denied.status).toBe(401);
    expect(denied.headers.get("www-authenticate")).toBe('Bearer realm="everdoc"');
    expect((await call(initialize({ authorization: "Bearer nope" }), secured)).status).toBe(401);
    const allowed = await call(initialize({ authorization: `Bearer ${SITE_TOKEN}` }), secured);
    expect(allowed.status).toBe(200);
    expect(JSON.stringify(await allowed.json())).toContain('"name":"everdoc"');
    expect((await call(page(), secured)).status).toBe(200);
    // EVERDOC_PROTECT_ALL: every route needs the token.
    const all = { ...secured, EVERDOC_PROTECT_ALL: "true" };
    expect((await call(page(), all)).status).toBe(401);
    expect((await call(page({ authorization: `Bearer ${SITE_TOKEN}` }), all)).status).toBe(200);
    // _routes.json sends pages, Markdown, llms.txt, and MCP through the worker; static files skip it except in protect-all builds.
    const routes = JSON.parse(readFileSync(join(site, "_routes.json"), "utf8")) as { include: string[]; exclude: string[] };
    expect(routes.include).toEqual(["/*"]);
    expect(routes.exclude).toEqual(expect.arrayContaining(["/_astro/*", "/*.json", "/assets/*"]));
    expect(routes.exclude).not.toContain("/*.md");
    // A noindex site's worker keeps X-Robots-Tag on what it serves.
    const markdown = await call(new Request("https://atlas.example/stable/reference/env.md"), secured);
    expect(markdown.headers.get("content-type")).toBe("text/markdown; charset=utf-8");
    expect(markdown.headers.get("x-robots-tag")).toBe("noindex, nofollow");
    const copy = join(root, "protect-all-site");
    finalizeSite({ outDir: copy, dataDir: data, protectAll: true });
    expect(JSON.parse(readFileSync(join(copy, "_routes.json"), "utf8"))).toMatchObject({ include: ["/*"], exclude: [] });
  }, 60_000);
});
