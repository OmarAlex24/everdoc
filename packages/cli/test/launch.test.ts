import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig } from "@everdoc/engine";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { inspectRepo, main, serveSite } from "../src/index.js";
import { createFixtureRepo } from "./fixture-repo.js";
import { checkSiteLinks } from "./site-links.js";

const REPO_ROOT = fileURLToPath(new URL("../../..", import.meta.url));
const roots: string[] = [];
const tempDir = (prefix: string) => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  roots.push(dir);
  return dir;
};
afterAll(() => {
  for (const dir of roots) rmSync(dir, { recursive: true, force: true });
});

function run(args: string[]): Promise<{ code: number; out: string }> {
  const lines: string[] = [];
  return main(args, { out: (text) => lines.push(text), err: (text) => lines.push(text) }).then((code) => ({ code, out: lines.join("\n") }));
}

function put(root: string, path: string, text: string): void {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), text);
}

/** A polyglot product: pnpm workspace, Cargo workspace, Swift package, docs, a fixture, two releases. */
function productRepo(): string {
  const root = tempDir("everdoc-init-");
  put(root, "package.json", JSON.stringify({ name: "widgets", private: true }));
  put(root, "pnpm-workspace.yaml", "packages:\n  - packages/*\n");
  put(root, "pnpm-lock.yaml", "lockfileVersion: '9.0'\n");
  put(root, "packages/web/package.json", JSON.stringify({ name: "@widgets/web" }));
  put(root, "Cargo.toml", '[workspace]\nmembers = ["crates/*"]\n');
  put(root, "crates/core/Cargo.toml", '[package]\nname = "core"\nversion = "0.1.0"\n');
  put(root, "apps/ios/Package.swift", "// swift-tools-version:5.9\n");
  put(root, "README.md", "# Widgets\n");
  put(root, "docs/guide.md", "# Guide\n");
  put(root, "test/fixtures/demo/package.json", JSON.stringify({ name: "demo" }));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, stdio: "pipe", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" } });
  git("init", "-q", "-b", "main");
  git("remote", "add", "origin", "git@github.com:Acme/Widgets.git");
  git("add", "-A");
  git("commit", "-q", "-m", "feat: widgets");
  git("tag", "v1.0.0");
  git("tag", "v1.10.0");
  git("tag", "v1.2.0");
  return root;
}

describe("everdoc init", () => {
  it("inspects git, JS/TS, Cargo, Swift, docs, fixtures, and release tags", () => {
    const inspection = inspectRepo(productRepo());
    expect(inspection).toMatchObject({
      git: true,
      github: { owner: "Acme", repo: "Widgets" },
      branch: "main",
      tags: { style: "v", names: ["v1.10.0", "v1.2.0", "v1.0.0"] },
      js: { packages: 2, manager: "pnpm" },
      cargo: { crates: 1, workspace: true },
      swift: { projects: 1 },
      docs: { readme: true, docsDir: true, markdown: 2 },
      fixtures: ["fixtures"],
    });
  });

  it("writes a short, valid config and a GitHub Pages workflow that uses the reusable action", async () => {
    const repo = productRepo();
    const { code, out } = await run(["init", "--dir", repo, "--yes"]);
    expect(code, out).toBe(0);
    expect(out).toContain("wrote   everdoc.config.ts");
    expect(out).toContain("wrote   .github/workflows/everdoc.yml");
    const config = readFileSync(join(repo, "everdoc.config.ts"), "utf8");
    expect(config.split("\n").length).toBeLessThanOrEqual(30);
    expect(config).toContain('repo: "."');
    expect(config).toContain('title: "Widgets"');
    expect(config).toContain('baseUrl: "https://acme.github.io/Widgets"');
    expect(config).toContain("stable: { tag: /^v\\d+\\.\\d+\\.\\d+$/ }");
    expect(config).toContain('nightly: { branch: "main" }');
    expect(config).toContain('compare: [{ base: "stable", head: "nightly" }]');
    expect(config).toContain('exclude: ["**/fixtures/**"]');
    expect(config).toContain("2 JS/TS packages (pnpm), 1 Cargo crate (workspace), 1 Swift project, README + docs/ (2 Markdown files)");
    // Valid as written: it loads, and its channels resolve against the repository.
    const loaded = await loadConfig(join(repo, "everdoc.config.ts"));
    expect(loaded.config.channels.map((channel) => channel.name)).toEqual(["nightly", "stable"]);
    expect((await run(["resolve", "--config", join(repo, "everdoc.config.ts"), "--print-key"])).code).toBe(0);
    const workflow = readFileSync(join(repo, ".github/workflows/everdoc.yml"), "utf8");
    expect(workflow).toContain("uses: OmarAlex24/everdoc@main");
    expect(workflow).toContain("branches: [main]");
    expect(workflow).toContain("actions/deploy-pages@v4");
    expect(workflow).toContain("fetch-depth: 0");
    expect(workflow).not.toMatch(/\{\{[A-Z]+\}\}/);
    expect(existsSync(join(repo, ".github/workflows/everdoc-pr-check.yml"))).toBe(false);
  });

  it("never overwrites existing files without --force, and adds the PR check on request", async () => {
    const repo = productRepo();
    put(repo, "everdoc.config.ts", "// mine\n");
    const kept = await run(["init", "--dir", repo, "--yes", "--with-pr-check", "--site-title", "Widgets Atlas"]);
    expect(kept.code).toBe(0);
    expect(kept.out).toContain("kept    everdoc.config.ts (exists; pass --force to overwrite)");
    expect(readFileSync(join(repo, "everdoc.config.ts"), "utf8")).toBe("// mine\n");
    const check = readFileSync(join(repo, ".github/workflows/everdoc-pr-check.yml"), "utf8");
    expect(check).toContain("command: pr-check");
    expect(check).toContain("<!-- everdoc:pr-check -->");
    const forced = await run(["init", "--dir", repo, "--yes", "--force", "--no-ci", "--site-title", "Widgets Atlas", "--site-url", "https://docs.widgets.dev/"]);
    expect(forced.code).toBe(0);
    const config = readFileSync(join(repo, "everdoc.config.ts"), "utf8");
    expect(config).toContain('title: "Widgets Atlas"');
    expect(config).toContain('baseUrl: "https://docs.widgets.dev"');
  });

  it("starts from a plain directory or a named repository with only a nightly channel", async () => {
    const plain = tempDir("everdoc-init-plain-");
    put(plain, "package.json", JSON.stringify({ name: "solo" }));
    const { code } = await run(["init", "--dir", plain, "--yes", "--repo", "acme/solo", "--no-ci"]);
    expect(code).toBe(0);
    const config = readFileSync(join(plain, "everdoc.config.ts"), "utf8");
    expect(config).toContain('repo: "acme/solo"');
    expect(config).toContain('baseUrl: "https://acme.github.io/solo"');
    expect(config).toContain("After the first release tag, add: stable: { tag: /^v\\d+\\.\\d+\\.\\d+$/ }");
    expect(config).not.toMatch(/^\s+stable:/m);
    expect(existsSync(join(plain, ".github"))).toBe(false);
  });
});

describe("branded build: site.logo, social card, canonical URLs, and Markdown for agents", () => {
  const siteUrl = "https://acme.example/atlas";
  let site: string;
  let server: Server | undefined;
  let origin: string;
  const html = (path: string) => readFileSync(join(site, path), "utf8");

  beforeAll(async () => {
    const repo = createFixtureRepo();
    roots.push(dirname(repo));
    put(repo, "brand/logo.svg", '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><rect width="10" height="10" fill="#e11d48"/></svg>');
    const fixture = readFileSync(join(repo, "everdoc.config.ts"), "utf8");
    put(repo, "everdoc.brand.config.ts", fixture.replace("  channels: {", `  site: { title: "Acme Atlas", baseUrl: "${siteUrl}", logo: "./brand/logo.svg" },\n  channels: {`));
    site = join(dirname(repo), "site-brand");
    const { code, out } = await run(["build", "--config", join(repo, "everdoc.brand.config.ts"), "--local-repo", repo, "--out", site, "--work-dir", join(dirname(repo), ".everdoc-brand"), "--quiet"]);
    expect(code, out).toBe(0);
    expect(out).toContain("social card og.png");
    server = await serveSite({ dir: site, port: 0, base: "/atlas/" });
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }, 240_000);

  afterAll(() => server?.close());

  it("derives the base path from site.baseUrl and keeps every link under it", () => {
    expect(html("index.html")).toMatch(/href="\/atlas\/_astro\//);
    expect(checkSiteLinks(site, "/atlas/", { siteUrl }).problems).toEqual([]);
  });

  it("shows the project logo in the header and as the favicon", () => {
    expect(readFileSync(join(site, "logo.svg"), "utf8")).toContain("#e11d48");
    const home = html("stable.html");
    expect(home).toMatch(/<img class="[^"]*" src="\/atlas\/logo\.svg"/);
    expect(home).toContain('<link rel="icon" href="/atlas/logo.svg" type="image/svg+xml">');
    expect(readFileSync(join(site, "favicon.svg"), "utf8")).toContain("currentColor");
  });

  it("writes a 1200×630 og.png and full Open Graph and Twitter tags on every page", () => {
    const png = readFileSync(join(site, "og.png"));
    expect([png.readUInt32BE(16), png.readUInt32BE(20)]).toEqual([1200, 630]);
    for (const page of ["index.html", "stable/architecture.html", "compare/stable...nightly.html"]) {
      const text = html(page);
      for (const tag of ['<meta property="og:title"', '<meta property="og:description"', `<meta property="og:image" content="${siteUrl}/og.png">`, '<meta property="og:url"', '<meta property="og:type" content="website">', '<meta name="twitter:card" content="summary_large_image">', `<meta name="twitter:image" content="${siteUrl}/og.png">`]) {
        expect(text, `${page}: ${tag}`).toContain(tag);
      }
    }
  });

  it("emits clean canonical URLs (never index.html) and a Markdown alternate on every page", () => {
    expect(html("index.html")).toContain(`<link rel="canonical" href="${siteUrl}/">`);
    expect(html("stable.html")).toContain(`<link rel="canonical" href="${siteUrl}/stable">`);
    expect(html("stable/architecture.html")).toContain(`<link rel="canonical" href="${siteUrl}/stable/architecture">`);
    expect(html("index.html")).toContain('<link rel="alternate" type="text/markdown" href="/atlas/stable/index.md" title="Markdown">');
    const pages: string[] = [];
    const walk = (dir: string) => {
      for (const entry of readdirSync(join(site, dir), { withFileTypes: true })) {
        const path = dir ? `${dir}/${entry.name}` : entry.name;
        if (entry.isDirectory() && path !== "_astro") walk(path);
        else if (path.endsWith(".html")) pages.push(path);
      }
    };
    walk("");
    expect(pages.length).toBeGreaterThan(30);
    for (const page of pages.filter((path) => path !== "404.html")) {
      const text = html(page);
      expect(text, page).not.toMatch(/rel="canonical" href="[^"]*index(\.html)?"/);
      const alternate = /<link rel="alternate" type="text\/markdown" href="\/atlas\/([^"]+)"/.exec(text)?.[1];
      expect(alternate, page).toBeDefined();
      expect(existsSync(join(site, alternate as string)), `${page} → ${alternate}`).toBe(true);
      expect(text, page).toContain('<link rel="alternate" type="text/plain" href="/atlas/llms.txt" title="llms.txt">');
    }
  });

  it("everdoc serve answers Accept: text/markdown with the page's Markdown, and links llms.txt from pages", async () => {
    const link = '</atlas/llms.txt>; rel="alternate"; type="text/markdown"';
    for (const [path, heading] of [["/atlas/", "# Acme architecture"], ["/atlas/stable/architecture", "# Architecture"], ["/atlas/stable/flows.html", "# Flows"], ["/atlas/compare/stable...nightly", "stable"]] as const) {
      const response = await fetch(`${origin}${path}`, { headers: { accept: "text/markdown" } });
      expect(response.status, path).toBe(200);
      expect(response.headers.get("content-type"), path).toBe("text/markdown; charset=utf-8");
      expect(response.headers.get("vary"), path).toBe("Accept");
      expect(response.headers.get("link"), path).toBe(link);
      expect(await response.text(), path).toContain(heading);
    }
    const page = await fetch(`${origin}/atlas/stable/architecture`, { headers: { accept: "text/html,application/xhtml+xml,*/*;q=0.8" } });
    expect(page.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(page.headers.get("link")).toBe(link);
    expect(page.headers.get("vary")).toBe("Accept");
    const data = await fetch(`${origin}/atlas/stable/snapshot.json`, { headers: { accept: "text/markdown" } });
    expect(data.headers.get("content-type")).toBe("application/json; charset=utf-8");
    expect(data.headers.get("link")).toBeNull();
  });
});

describe("brand hygiene", () => {
  it("leaves no trace of the previous name in tracked files or paths", () => {
    // Built from parts so this test does not match itself.
    const stale = new RegExp([["ground", "truth"].join(""), `\\b${["g", "rt"].join("")}\\b`, `(?<![\\w-])\\.${"g"}t/`, `\\b${"g"}t-(?:theme|toc|diagram)\\b`].join("|"), "i");
    const files = execFileSync("git", ["ls-files", "-co", "--exclude-standard"], { cwd: REPO_ROOT, encoding: "utf8" }).split("\n").filter(Boolean);
    expect(files.length).toBeGreaterThan(100);
    const hits: string[] = [];
    for (const file of files) {
      if (stale.test(file)) hits.push(`${file} (path)`);
      if (/\.(?:png|jpe?g|webp|ico|woff2?)$/i.test(file) || !existsSync(join(REPO_ROOT, file))) continue;
      readFileSync(join(REPO_ROOT, file), "utf8").split("\n").forEach((line, index) => {
        if (stale.test(line)) hits.push(`${file}:${index + 1}: ${line.trim().slice(0, 120)}`);
      });
    }
    expect(hits).toEqual([]);
  });
});
