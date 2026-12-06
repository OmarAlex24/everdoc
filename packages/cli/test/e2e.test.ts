import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { dirname, join } from "node:path";
import { runExtract } from "@everdoc/engine";
import { jsExtractors } from "@everdoc/extractors-js";
import { validateSnapshot, type RefEntity, type Snapshot, type SnapshotDiff } from "@everdoc/ir";
import { assertSnapshotDeterministic } from "@everdoc/sdk";
import { buildMapView, channelContext, layoutDiagram, loadSiteData } from "@everdoc/site";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { main, serveSite } from "../src/index.js";
import { createFixtureRepo } from "./fixture-repo.js";
import { checkSiteLinks } from "./site-links.js";

let repo: string;
let snapshot: Snapshot;
let nightly: Snapshot;
let snapshotPath: string;

const extract = (out: string, cache = true) =>
  runExtract({ configPath: join(repo, "everdoc.config.ts"), localRepo: repo, out: join(dirname(repo), out), workDir: join(dirname(repo), ".everdoc"), cache, extractors: jsExtractors });

const entity = <K extends RefEntity["kind"]>(kind: K, name: string) =>
  snapshot.entities.find((item) => item.kind === kind && item.name === name) as Extract<RefEntity, { kind: K }> | undefined;

beforeAll(async () => {
  repo = createFixtureRepo();
  const result = await extract("out");
  snapshot = result.channels.find((channel) => channel.channel === "stable")?.snapshot as Snapshot;
  nightly = result.channels.find((channel) => channel.channel === "nightly")?.snapshot as Snapshot;
  snapshotPath = result.channels.find((channel) => channel.channel === "stable")?.snapshotPath as string;
}, 120_000);

afterAll(() => {
  if (repo) rmSync(dirname(repo), { recursive: true, force: true });
});

describe("generic fixture repository (express + zod + commander + MCP SDK + Electron)", () => {
  it("produces valid snapshots for every channel", () => {
    expect(validateSnapshot(snapshot).errors).toEqual([]);
    expect(validateSnapshot(nightly).errors).toEqual([]);
    expect(snapshot.meta.ref).toBe("v1.1.0");
    expect(nightly.meta.ref).toBe("main");
  });

  it("discovers workspaces, roles, runtimes, and package families", () => {
    const byName = new Map(snapshot.workspaces.map((workspace) => [workspace.name, workspace]));
    expect([...byName.keys()].sort()).toEqual([
      "@acme/api",
      "@acme/cli",
      "@acme/contracts",
      "@acme/desktop",
      "@acme/mcp",
      "@acme/storage-core",
      "@acme/storage-gcs",
      "@acme/storage-local",
      "@acme/storage-s3",
      "@acme/web",
    ]);
    expect(byName.get("@acme/contracts")?.role).toBe("contracts");
    expect(byName.get("@acme/api")?.role).toBe("app");
    expect(byName.get("@acme/desktop")?.runtimes).toEqual(["electron-main", "electron-preload"]);
    expect(byName.get("@acme/web")?.runtimes).toContain("browser");
    expect(byName.get("@acme/storage-s3")?.role).toBe("adapter");
    expect(byName.get("@acme/api")?.dependencies).toEqual(["workspace:@acme/contracts"]);
    const family = snapshot.graph.nodes.find((node) => node.kind === "family");
    expect(family?.label).toBe("storage-*");
    expect(snapshot.graph.nodes.filter((node) => node.parent === family?.id).map((node) => node.label).sort()).toEqual([
      "@acme/storage-core",
      "@acme/storage-gcs",
      "@acme/storage-local",
      "@acme/storage-s3",
    ]);
  });

  it("extracts express routes with constant-folded paths, handlers, and fetch callers", () => {
    const list = entity("http-route", "GET /api/users");
    expect(list?.attributes).toMatchObject({ framework: "express", handlers: 1, callers: 1 });
    expect(entity("http-route", "GET /api/users/:id")?.params?.map((param) => param.name)).toEqual(["id"]);
    expect(entity("http-route", "POST /api/users")?.attributes).toMatchObject({ callers: 1 });
    expect(entity("http-route", "DELETE /api/users/:id")).toBeDefined();
  });

  it("extracts zod schemas and TypeScript discriminated unions", () => {
    const user = entity("schema", "User");
    expect(user?.shape).toEqual({
      kind: "object",
      fields: [
        { name: "id", type: { kind: "primitive", name: "string" } },
        { name: "name", type: { kind: "primitive", name: "string" }, description: "Display name" },
        { name: "email", type: { kind: "primitive", name: "string" }, optional: true },
      ],
    });
    expect(entity("schema", "UserEvent")?.attributes).toMatchObject({ framework: "typescript" });
  });

  it("extracts the commander CLI tree with flags and arguments", () => {
    expect(entity("cli-command", "acme")).toBeDefined();
    const serve = entity("cli-command", "acme serve");
    expect(serve?.description).toBe("Start the API server");
    expect(serve?.flags).toEqual([
      { name: "port", short: "p", type: { kind: "primitive", name: "string" }, description: "Port to listen on", default: "3000" },
      { name: "verbose", type: { kind: "primitive", name: "boolean" }, description: "Log every request" },
    ]);
    expect(entity("cli-command", "acme migrate")?.args).toEqual([{ name: "dir", type: { kind: "primitive", name: "string" } }]);
  });

  it("extracts MCP SDK tools and prompts with input shapes", () => {
    expect(entity("mcp-tool", "search_users")?.description).toBe("Search users by name");
    expect(entity("mcp-tool", "search_users")?.input).toEqual({ kind: "object", fields: [{ name: "query", type: { kind: "primitive", name: "string" } }] });
    expect(entity("mcp-tool", "create_user")?.input).toMatchObject({ kind: "object" });
    expect(entity("mcp-prompt", "summarize_user")?.args.map((arg) => arg.name)).toEqual(["id"]);
  });

  it("pairs Electron IPC channels through constants, templates, and wrapper functions", () => {
    const open = entity("ipc-channel", "app:open-file");
    expect(open?.direction).toBe("renderer-to-main");
    expect(open?.attributes).toMatchObject({ handlers: 1, callers: 1, bridge: "acme.openFile" });
    const version = entity("ipc-channel", "app:get-version");
    expect(version?.attributes).toMatchObject({ handlers: 1, callers: 1, via: "registerHandler" });
  });

  it("populates deterministic findings for broken IPC, insecure windows, duplicate routes, secret logs, and conflicting env defaults", async () => {
    const brokenRepo = createFixtureRepo();
    try {
      appendFileSync(join(brokenRepo, "apps/desktop/src/preload.ts"), "\nexport const missing = () => ipcRenderer.invoke(\"app:missing\");\n");
      const mainPath = join(brokenRepo, "apps/desktop/src/main.ts");
      writeFileSync(mainPath, readFileSync(mainPath, "utf8").replace('preload: "preload.js"', 'preload: "preload.js", contextIsolation: false'));
      appendFileSync(join(brokenRepo, "apps/api/src/server.ts"), "\napp.get(API_ROUTES.users, listUsers);\nconsole.log(\"debug\", process.env.ACME_SECRET_TOKEN);\nconst { ACME_MODE: API_MODE = \"api\" } = process.env;\nexport const apiMode = API_MODE;\n");
      appendFileSync(join(brokenRepo, "apps/web/src/api.ts"), "\nconst { ACME_MODE: WEB_MODE = \"web\" } = import.meta.env;\nexport const webMode = WEB_MODE;\n");
      execFileSync("git", ["add", "-A"], { cwd: brokenRepo });
      execFileSync("git", ["-c", "user.name=Acme Dev", "-c", "user.email=dev@acme.test", "commit", "-q", "-m", "test: introduce static defects"], { cwd: brokenRepo, env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1" } });
      const result = await runExtract({ configPath: join(brokenRepo, "everdoc.config.ts"), localRepo: brokenRepo, out: join(brokenRepo, ".findings-out"), workDir: join(brokenRepo, ".findings-work"), cache: false, extractors: jsExtractors });
      const broken = result.channels.find((channel) => channel.channel === "nightly")?.snapshot;
      const checks = new Set((broken?.findings ?? []).map((finding) => finding.check));
      expect(checks).toContain("ipc/invoke-without-handler");
      expect(checks).toContain("security/insecure-browser-window");
      expect(checks).toContain("http/duplicate-route");
      expect(checks).toContain("security/secret-in-log");
      expect(checks).toContain("env/conflicting-defaults");
      expect(JSON.stringify(broken?.findings)).not.toContain("ACME_SECRET_TOKEN_VALUE");
      expect((broken?.findings ?? []).every((finding) => finding.id === `${finding.check}/${finding.id.split("/").pop()}`)).toBe(true);
    } finally {
      rmSync(dirname(brokenRepo), { recursive: true, force: true });
    }
  }, 120_000);

  it("extracts env vars from process.env, destructuring defaults, import.meta.env, and .env.example", () => {
    expect(entity("env-var", "PORT")?.description).toBe("Port the API listens on");
    expect(entity("env-var", "DATABASE_URL")?.attributes).toMatchObject({ via: ".env.example,process.env" });
    expect(entity("env-var", "LOG_LEVEL")?.default).toBe("info");
    expect(entity("env-var", "VITE_API_BASE")?.attributes).toMatchObject({ via: "import.meta.env" });
  });

  it("extracts file-based TanStack routes with params and pathless layouts", () => {
    const routes = snapshot.entities.filter((item) => item.kind === "route").map((item) => [item.name, item.kind === "route" && item.layout === true]);
    expect(routes).toEqual([
      ["/", false],
      ["/", true],
      ["/settings", false],
      ["/users/:userId", false],
    ]);
    expect(entity("route", "/users/:userId")?.params?.map((param) => param.name)).toEqual(["userId"]);
  });

  it("extracts spawned processes", () => {
    expect(entity("external-process", "git")?.args).toEqual(["bundle", "create", "backup.bundle", "--all"]);
  });

  it("builds a protocol-level system view that the diagram engine lays out in semantic swimlanes", () => {
    const system = snapshot.graph.views.find((view) => view.id === "view:system");
    const edges = system?.edges.map((id) => snapshot.graph.edges.find((edge) => edge.id === id));
    expect(edges?.some((edge) => edge?.kind === "http" && edge.from === "workspace:@acme/web" && edge.to === "workspace:@acme/api")).toBe(true);
    expect(edges?.some((edge) => edge?.kind === "ipc" && edge.via?.startsWith("ipc-channel:"))).toBe(true);
    expect(edges?.some((edge) => edge?.kind === "spawns")).toBe(true);
    // Snapshots carry no coordinates: the site lays every view out itself.
    for (const view of snapshot.graph.views) expect(view.layout).toBeUndefined();
    const ctx = channelContext(loadSiteData(join(dirname(repo), "out")), "stable");
    for (const view of snapshot.graph.views) {
      const map = buildMapView(ctx, view.id);
      if (!map) continue;
      const layout = layoutDiagram(map, { aspect: 1.8 });
      expect(layout.boxes.filter((box) => !box.parent)).toHaveLength(map.nodes.filter((node) => !node.parent || !map.nodes.some((other) => other.id === node.parent)).length);
      const cards = layout.boxes.filter((box) => !box.container);
      for (const [i, a] of cards.entries()) for (const b of cards.slice(i + 1)) expect(a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h, `${view.id}: ${a.id} overlaps ${b.id}`).toBe(false);
    }
    const diagram = layoutDiagram(buildMapView(ctx, "view:system") as NonNullable<ReturnType<typeof buildMapView>>);
    expect(diagram.mode).toBe("tiers");
    expect(diagram.boxes.find((box) => box.id === "workspace:@acme/api")?.band).toBe("core");
    expect(diagram.boxes.find((box) => box.id === "workspace:@acme/web")?.band).toBe("client");
  });

  it("traces flows from callers through handlers to downstream modules", () => {
    const flow = snapshot.flows.find((item) => item.title === "GET /api/users");
    expect(flow?.pinned).toBe(true);
    expect(flow?.steps[0]).toMatchObject({ from: "module:@acme/web:src", to: "module:@acme/api:src", via: "http" });
    expect(flow?.completeness).toBe("complete");
    expect(snapshot.flows.filter((item) => item.tags?.includes("key")).length).toBeGreaterThan(0);
  });

  it("detects documentation drift: broken links and entity mentions", () => {
    const page = snapshot.docs.find((doc) => doc.path === "docs/architecture.md");
    expect(page?.status).toBe("broken");
    expect(page?.links.filter((link) => link.broken).map((link) => link.target)).toEqual(["./runbook.md"]);
    expect(page?.links.find((link) => link.target === "../apps/api/src/server.ts")?.broken).toBeUndefined();
    expect(page?.mentions.map((mention) => mention.entity).sort()).toEqual(["cli-command:acme:serve", "env-var:PORT", "http-route:GET:/api/users", "ipc-channel:app%3Aopen-file"]);
    expect(snapshot.docs.find((doc) => doc.path === "README.md")?.status).toBe("fresh");
  });

  it("collects releases and conventional commits since the previous release", () => {
    expect(snapshot.history?.releases.map((release) => release.tag)).toEqual(["v1.1.0", "v1.0.0"]);
    expect(snapshot.history?.commits).toEqual([
      expect.objectContaining({ subject: "docs(cli): document acme serve (#7)", type: "docs", scope: "cli", subsystem: "cli", pr: 7 }),
    ]);
    expect(nightly.history?.commits[0]).toMatchObject({ type: "feat", scope: "api", breaking: true });
  });

  it("is deterministic: repeated and cached extractions are byte-identical", async () => {
    const first = readFileSync(snapshotPath, "utf8");
    const cached = await extract("out-cached");
    const uncached = await extract("out-uncached", false);
    expect(readFileSync(cached.channels.find((c) => c.channel === "stable")?.snapshotPath as string, "utf8")).toBe(first);
    expect(readFileSync(uncached.channels.find((c) => c.channel === "stable")?.snapshotPath as string, "utf8")).toBe(first);
    let run = 0;
    await assertSnapshotDeterministic(async () => (await extract(`out-${run++}`)).channels[1]?.snapshot as Snapshot, { runs: 2 });
  }, 120_000);

  it("everdoc doctor reports coverage for the snapshot", async () => {
    const out: string[] = [];
    const code = await main(["doctor", snapshotPath], { out: (text) => out.push(text), err: (text) => out.push(text) });
    expect(code).toBe(0);
    expect(out.join("\n")).toContain("validateSnapshot: 0 errors");
    expect(out.join("\n")).toMatch(/http with handler\s+4\/4/);
  });

  it("everdoc resolve prints a deterministic cache key", async () => {
    const keys: string[] = [];
    for (let i = 0; i < 2; i++) {
      await main(["resolve", "--config", join(repo, "everdoc.config.ts"), "--local-repo", repo, "--print-key"], { out: (text) => keys.push(text), err: () => {} });
    }
    expect(keys[0]).toMatch(/^[0-9a-f]{32}$/);
    expect(keys[0]).toBe(keys[1]);
  });
});

describe("Phase 2 outputs: diffs, llms.txt, Markdown", () => {
  let out: string;
  const io = () => {
    const lines: string[] = [];
    return { lines, io: { out: (text: string) => lines.push(text), err: (text: string) => lines.push(text) } };
  };

  beforeAll(async () => {
    out = join(dirname(repo), "out-phase2");
    const { io: sink, lines } = io();
    const code = await main(["extract", "--config", join(repo, "everdoc.config.ts"), "--local-repo", repo, "--out", out, "--work-dir", join(dirname(repo), ".everdoc"), "--llms", "--site-url", "https://acme.dev/atlas", "--quiet"], sink);
    expect(code, lines.join("\n")).toBe(0);
  }, 120_000);

  it("everdoc extract writes compare/<base>...<head>/diff.json with git range evidence", () => {
    const diff = JSON.parse(readFileSync(join(out, "compare", "stable...nightly", "diff.json"), "utf8")) as SnapshotDiff;
    expect(diff.base).toMatchObject({ channel: "stable", ref: "v1.1.0" });
    expect(diff.head).toMatchObject({ channel: "nightly", ref: "main" });
    expect(diff.commits).toMatchObject({ source: "git", total: 1, cited: 1 });
    const added = diff.entities.find((change) => change.id === "env-var:USERS_TABLE");
    expect(added).toMatchObject({ op: "added", severity: "notable", subsystem: "api" });
    expect(added?.evidence).toEqual([{ sha: expect.stringMatching(/^[0-9a-f]{40}$/), subject: "feat(api)!: name the users table", match: "symbol" }]);
    // The breaking commit is only cited by a notable change, so it stays under Breaking Changes.
    expect(diff.notes.find((note) => note.subsystem === "api")?.sections.map((section) => section.kind)).toEqual(["breaking", "api"]);
    expect(diff.headline).toBe("+1 env var · 1 feature");
  });

  it("everdoc extract --llms writes llms.txt, llms-full.txt, the Markdown tree, and the manifest", () => {
    const llms = readFileSync(join(out, "llms.txt"), "utf8");
    expect(llms.startsWith("# Acme\n")).toBe(true);
    expect(llms).toContain("- [stable (v1.1.0)](https://acme.dev/atlas/stable/index.md)");
    expect(llms).toContain("- [stable → nightly](https://acme.dev/atlas/compare/stable...nightly.md): +1 env var · 1 feature");
    expect(readFileSync(join(out, "nightly", "llms-full.txt"), "utf8")).toContain("## Changes stable → nightly");
    for (const path of ["stable/index.md", "stable/architecture.md", "stable/reference/cli.md", "stable/reference/env.md", "stable/flows.md", "nightly/about/coverage.md", "compare/stable...nightly.md"]) {
      expect(existsSync(join(out, path)), path).toBe(true);
    }
    expect(JSON.parse(readFileSync(join(out, "everdoc.json"), "utf8"))).toMatchObject({ generator: "everdoc", siteUrl: "https://acme.dev/atlas", channels: [{ name: "stable" }, { name: "nightly" }], compare: [{ base: "stable", head: "nightly" }] });
  });

  it("everdoc diff compares two snapshot files and writes JSON and Markdown", async () => {
    const { io: sink, lines } = io();
    const code = await main(["diff", join(out, "stable", "snapshot.json"), join(out, "nightly", "snapshot.json"), "--repo", repo, "--config", join(repo, "everdoc.config.ts"), "--out", join(out, "d.json"), "--markdown", join(out, "d.md"), "--quiet"], sink);
    expect(code, lines.join("\n")).toBe(0);
    expect(lines[0]).toBe("stable → nightly: +1 env var · 1 feature");
    expect(readFileSync(join(out, "d.json"), "utf8")).toBe(readFileSync(join(out, "compare", "stable...nightly", "diff.json"), "utf8"));
    expect(readFileSync(join(out, "d.md"), "utf8")).toContain("# stable → nightly");
  });

  it("everdoc llms regenerates byte-identical outputs", async () => {
    const before = readFileSync(join(out, "llms.txt"), "utf8");
    const page = readFileSync(join(out, "stable", "reference", "env.md"), "utf8");
    const { io: sink, lines } = io();
    expect(await main(["llms", "--dir", out, "--config", join(repo, "everdoc.config.ts"), "--site-url", "https://acme.dev/atlas"], sink), lines.join("\n")).toBe(0);
    expect(readFileSync(join(out, "llms.txt"), "utf8")).toBe(before);
    expect(readFileSync(join(out, "stable", "reference", "env.md"), "utf8")).toBe(page);
  });
});

describe("Phase 3: everdoc build and everdoc serve", () => {
  let site: string;
  let server: Server | undefined;
  let origin: string;

  beforeAll(async () => {
    site = join(dirname(repo), "site");
    const lines: string[] = [];
    const code = await main(["build", "--config", join(repo, "everdoc.config.ts"), "--local-repo", repo, "--out", site, "--work-dir", join(dirname(repo), ".everdoc-build"), "--quiet"], { out: (text) => lines.push(text), err: (text) => lines.push(text) });
    expect(code, lines.join("\n")).toBe(0);
    expect(lines.join("\n")).toMatch(/site: \d+ pages, \d+ \.md/);
    server = await serveSite({ dir: site, port: 0 });
    const address = server.address() as AddressInfo;
    origin = `http://127.0.0.1:${address.port}`;
  }, 240_000);

  afterAll(() => server?.close());

  it("everdoc build writes the static site with .md siblings, data files, and the Cloudflare MCP worker", () => {
    for (const path of ["index.html", "stable.html", "stable/architecture.html", "stable/flows.html", "stable/reference/cli.html", "stable/reference/env.html", "stable/guides.html", "stable/about/coverage.html", "compare/stable...nightly.html", "stable/index.md", "stable/architecture.md", "compare/stable...nightly.md", "stable/search-index.json", "stable/data/flows.json", "stable/data/sequences.json", "stable/data/env.json", "stable/data/edge-entities.json", "stable/data/graph-system.json", "llms.txt", "everdoc.json", "stable/snapshot.json", "nightly/llms-full.txt", "compare/stable...nightly/diff.json", "compare/stable...nightly/changes.json", "_worker.js", "_routes.json", "_headers"]) {
      expect(existsSync(join(site, path)), path).toBe(true);
    }
    const home = readFileSync(join(site, "stable.html"), "utf8");
    expect(home).toContain("<title>Acme</title>");
    expect(home).not.toMatch(/t3code|T3 Code/i);
  });

  it("keeps datasets out of the pages: islands load them from <channel>/data/*.json on demand", () => {
    const props = (page: string) => [...readFileSync(join(site, page), "utf8").matchAll(/\sprops="([^"]*)"/g)].map((match) => match[1] as string).join("\n");
    // The maps carry only where their views live; the edge entities load when an edge is opened.
    for (const page of ["stable.html", "stable/architecture.html"]) {
      const html = readFileSync(join(site, page), "utf8");
      expect(html, page).toMatch(/component-url="[^"]*ArchitectureMap[^"]*"[^>]*client="(?:visible|idle)"/);
      expect(props(page), page).toContain("data/graph-system.json");
      expect(props(page), page).toContain("data/edge-entities.json");
      expect(props(page), page).not.toContain("&quot;entities&quot;");
    }
    const graph = JSON.parse(readFileSync(join(site, "stable", "data", "graph-system.json"), "utf8")) as { edges: Array<Record<string, unknown>> };
    expect(graph.edges.every((edge) => !("entities" in edge) && !("sources" in edge))).toBe(true);
    // The env page ships an outline (every variable as an anchor) and the explorer fetches env.json at idle.
    const env = readFileSync(join(site, "stable", "reference", "env.html"), "utf8");
    expect(env).toMatch(/component-url="[^"]*EnvTable[^"]*"[^>]*client="idle"/);
    expect(env).toContain('id="env-var-port"');
    expect(props("stable/reference/env.html")).not.toContain("readers");
    // The flows page ships packed top rows; the palette's index is fetched on first open, never inlined.
    expect(props("stable/flows.html")).toContain("data/flows.json");
    expect(props("stable/flows.html")).not.toContain("&quot;triggerLabel&quot;");
    expect(JSON.parse(readFileSync(join(site, "stable", "search-index.json"), "utf8"))).toMatchObject({ v: 2, base: "/stable/" });
    for (const page of ["stable.html", "stable/flows.html", "stable/reference/env.html"]) expect(readFileSync(join(site, page), "utf8"), page).not.toContain('"v":2');
  });

  it("everdoc build renders the coss ui shell with its theme tokens and component classes compiled", () => {
    const home = readFileSync(join(site, "stable.html"), "utf8");
    for (const slot of ["frame", "frame-panel", "badge", "card"]) expect(home, slot).toContain(`data-slot="${slot}"`);
    const css = readdirSync(join(site, "_astro"))
      .filter((file) => file.endsWith(".css"))
      .map((file) => readFileSync(join(site, "_astro", file), "utf8"))
      .join("\n");
    // Light and dark coss tokens, and classes that only appear in the vendored coss components
    // (missing if Tailwind stops scanning the package, e.g. when installed under node_modules).
    expect(css).toMatch(/--sidebar:/);
    expect(css).toMatch(/\[data-theme=["]?dark["]?\]/);
    for (const selector of [".bg-sidebar", ".bg-muted\\/72", ".rounded-2xl", ".shadow-xs\\/5"]) expect(css, selector).toContain(selector);
  });

  it("everdoc build renders insights, suggested rules with exports, blast radius, and the walkthrough storyboard", () => {
    for (const path of ["stable/insights.html", "stable/rules.html", "stable/insights.md", "stable/rules.md", "stable/skill.md", "stable/walkthroughs.html", "stable/walkthroughs/find-a-user.html", "nightly/walkthroughs/find-a-user.html"]) {
      expect(existsSync(join(site, path)), path).toBe(true);
    }
    const home = readFileSync(join(site, "stable.html"), "utf8");
    expect(home).toContain("Start here");
    expect(home).toContain('href="/stable/insights"');
    expect(home).toContain('href="/stable/rules"');
    expect(home).toContain('href="/stable/walkthroughs"');
    const rules = readFileSync(join(site, "stable/rules.html"), "utf8");
    for (const label of ["Copy AGENTS.md", "Copy SKILL.md", "Copy .cursor/rules"]) expect(rules).toContain(label);
    expect(readFileSync(join(site, "stable/skill.md"), "utf8")).toMatch(/^---\nname: acme-engineering-rules\ndescription: /);
    expect(readFileSync(join(site, "stable/architecture/acme-contracts.html"), "utf8")).toContain("Blast radius");
    const storyboard = readFileSync(join(site, "stable/walkthroughs/find-a-user.html"), "utf8");
    const images = [...storyboard.matchAll(/src="(\/assets\/visuals\/stable\/find-a-user\/[^"]+\.png)"/g)].map((match) => match[1] as string);
    expect(images.length).toBeGreaterThan(0);
    for (const image of images) expect(existsSync(join(site, image)), image).toBe(true);
    // Nightly changed the profile screenshot, so the stable page compares that step (and only that one).
    expect(storyboard).toContain("Compare with Nightly");
    const compare = /<astro-island[^>]*component-url="[^"]*Storyboard[^"]*"[^>]*props="([^"]*)"/.exec(storyboard)?.[1]?.replaceAll("&quot;", '"') ?? "";
    expect(compare).toMatch(/"compare":\[0,\{"channelLabel":\[0,"Nightly"\],"steps":\[0,\{"profile":/);
    expect(compare).not.toMatch(/"steps":\[0,\{[^}]*"home":/);
    expect(readFileSync(join(site, "llms.txt"), "utf8")).toContain("](/stable/skill.md)");
  });

  it("everdoc build renders the editorial chrome: agent actions, CLI quickstart, attribution, JSON-LD, and Markdown frontmatter", () => {
    const home = readFileSync(join(site, "stable.html"), "utf8");
    // "Connect agent" and "Copy page" share the header island; the sidebar foot and the footer link back to Everdoc.
    expect(home).toMatch(/component-url="[^"]*LlmsDialog[^"]*"[^>]*props="[^"]*&quot;skill&quot;:\[0,&quot;stable\/skill.md&quot;\]/);
    expect(home).toContain("Connect agent");
    expect(home).toContain('<a href="/llms.txt">llms.txt</a>');
    expect(home).toContain('<a href="/stable/skill.md">skill.md</a>');
    expect(home.match(/<a class="(?:sb-link|pf-link)" href="https:\/\/everdoc\.dev" target="_blank" rel="noopener">/g)).toHaveLength(2);
    expect(home).toContain('href="https://github.com/OmarAlex24/everdoc"');
    // The fixture's `acme` binary (package.json#bin + commander) becomes a quickstart stepper.
    expect(home).toContain('id="quickstart"');
    expect(home).toContain('class="stepper"');
    expect(home).toMatch(/acme serve +# Start the API server/);
    const ld = /<script type="application\/ld\+json">([^<]+)<\/script>/.exec(home)?.[1];
    expect(JSON.parse(ld ?? "{}")).toMatchObject({ "@context": "https://schema.org", "@type": "WebSite", name: "Acme" });
    expect(readFileSync(join(site, "stable", "index.md"), "utf8")).toMatch(/^---\ntitle: "[^"]+"\ndescription: "[^"]+"\nchannel: "stable"\n---\n\n# /);
    expect(readFileSync(join(site, "compare", "stable...nightly.md"), "utf8")).toMatch(/^---\ntitle: "stable → nightly"\n/);
    // Reference pages get the right rail with "For agents".
    expect(readFileSync(join(site, "stable", "reference", "cli.html"), "utf8")).toContain('<a class="rail-a" href="/stable/reference/cli.md">');
  });

  it("everdoc build output has no broken links", () => {
    const report = checkSiteLinks(site, "/");
    expect(report.problems).toEqual([]);
    expect(report.checked).toBeGreaterThan(1000);
  });

  it("everdoc serve serves clean URLs, Markdown, and JSON with the right content types", async () => {
    const get = (path: string) => fetch(`${origin}${path}`);
    const page = await get("/stable/architecture");
    expect(page.status).toBe(200);
    expect(page.headers.get("content-type")).toBe("text/html; charset=utf-8");
    const md = await get("/stable/index.md");
    expect(md.headers.get("content-type")).toBe("text/markdown; charset=utf-8");
    expect(await md.text()).toContain("# Acme architecture");
    expect((await get("/llms.txt")).headers.get("content-type")).toBe("text/plain; charset=utf-8");
    expect((await get("/stable/search-index.json")).headers.get("content-type")).toBe("application/json; charset=utf-8");
    expect((await fetch(`${origin}/stable/architecture`, { method: "HEAD" })).status).toBe(200);
    expect((await get("/stable/nope")).status).toBe(404);
    expect((await get("/_worker.js")).status).toBe(404);
    expect((await get("/%2e%2e/%2e%2e/etc/passwd")).status).toBe(404);
  });

  it("everdoc serve mounts the MCP endpoint at /mcp and /<channel>/mcp", async () => {
    const rpc = async (path: string, body: unknown) => {
      const response = await fetch(`${origin}${path}`, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify(body) });
      expect(response.status).toBe(200);
      return (await response.json()) as { result: Record<string, unknown> };
    };
    const init = await rpc("/mcp", { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "e2e", version: "1" } } });
    expect(init.result["serverInfo"]).toMatchObject({ name: "everdoc" });
    const tools = await rpc("/nightly/mcp", { jsonrpc: "2.0", id: 2, method: "tools/list" });
    expect((tools.result["tools"] as Array<{ name: string }>).map((tool) => tool.name)).toContain("search");
  });
});

describe("non-root --base (GitHub Pages project site)", () => {
  const base = "/t3code-atlas/";
  let site: string;
  let server: Server | undefined;
  let origin: string;

  beforeAll(async () => {
    site = join(dirname(repo), "site-base");
    const lines: string[] = [];
    // No trailing slash on purpose: the base is normalized everywhere.
    const code = await main(["build", "--config", join(repo, "everdoc.config.ts"), "--local-repo", repo, "--out", site, "--work-dir", join(dirname(repo), ".everdoc-base"), "--base", "/t3code-atlas", "--quiet"], { out: (text) => lines.push(text), err: (text) => lines.push(text) });
    expect(code, lines.join("\n")).toBe(0);
    server = await serveSite({ dir: site, port: 0, base });
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }, 240_000);

  afterAll(() => server?.close());

  it("keeps every page link, asset, island prop, JSON href, and llms.txt link under the base", () => {
    const report = checkSiteLinks(site, base);
    expect(report.problems).toEqual([]);
    expect(report.checked).toBeGreaterThan(1000);
    expect(readFileSync(join(site, "index.html"), "utf8")).toMatch(/(?:src|href)="\/t3code-atlas\/_astro\//);
    expect(readFileSync(join(site, "compare", "stable...nightly.html"), "utf8")).toContain('href="/t3code-atlas/compare/stable...nightly.md"');
    expect(readFileSync(join(site, "llms.txt"), "utf8")).toContain("](/t3code-atlas/stable/index.md)");
    expect(JSON.parse(readFileSync(join(site, "stable", "search-index.json"), "utf8"))).toMatchObject({ base: "/t3code-atlas/stable/" });
    expect(JSON.parse(readFileSync(join(site, "_routes.json"), "utf8"))).toMatchObject({ include: ["/t3code-atlas/*"] });
  });

  it("prefixes walkthrough screenshots with the base, and they resolve", async () => {
    const storyboard = readFileSync(join(site, "stable", "walkthroughs", "find-a-user.html"), "utf8");
    const images = [...new Set([...storyboard.matchAll(/(?:src|&quot;url&quot;:\[0,&quot;)="?(\/[^"&]+\.png)/g)].map((match) => match[1] as string))];
    expect(images.length).toBeGreaterThanOrEqual(2);
    for (const image of images) {
      expect(image.startsWith("/t3code-atlas/assets/visuals/stable/find-a-user/")).toBe(true);
      const response = await fetch(`${origin}${image}`);
      expect(response.status, image).toBe(200);
      expect(response.headers.get("content-type")).toBe("image/png");
    }
    expect(readdirSync(join(site, "assets", "visuals", "stable", "find-a-user"))).toHaveLength(4);
  });

  it("everdoc serve --base serves pages, data, and MCP under the base and redirects the rest", async () => {
    const get = (path: string) => fetch(`${origin}${path}`, { redirect: "manual" });
    for (const path of ["/t3code-atlas/", "/t3code-atlas/stable/architecture", "/t3code-atlas/compare/stable...nightly", "/t3code-atlas/llms.txt", "/t3code-atlas/stable/search-index.json", "/t3code-atlas/compare/stable...nightly/changes.json"]) {
      expect((await get(path)).status, path).toBe(200);
    }
    for (const path of ["/", "/stable/architecture"]) {
      const response = await get(path);
      expect(response.status, path).toBe(302);
      expect(response.headers.get("location")).toBe(base);
    }
    const init = await fetch(`${origin}/t3code-atlas/mcp`, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "e2e", version: "1" } } }) });
    expect(init.status).toBe(200);
  });
});

describe("protocol edges", () => {
  it("list every entity they carry, sorted, including the representative via", () => {
    const protocol = snapshot.graph.edges.filter((edge) => edge.kind !== "imports");
    expect(protocol.length).toBeGreaterThan(0);
    for (const edge of protocol) {
      expect(edge.entities, edge.id).toBeDefined();
      expect(edge.entities).toContain(edge.via);
      expect(edge.entities).toEqual([...(edge.entities ?? [])].sort());
      expect(edge.entities?.length).toBe(edge.weight);
    }
  });
});
