import { readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { runExtract } from "@groundtruth/engine";
import { jsExtractors } from "@groundtruth/extractors-js";
import { validateSnapshot, type RefEntity, type Snapshot } from "@groundtruth/ir";
import { assertSnapshotDeterministic } from "@groundtruth/sdk";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { main } from "../src/index.js";
import { createFixtureRepo } from "./fixture-repo.js";

let repo: string;
let snapshot: Snapshot;
let nightly: Snapshot;
let snapshotPath: string;

const extract = (out: string, cache = true) =>
  runExtract({ configPath: join(repo, "groundtruth.config.ts"), localRepo: repo, out: join(dirname(repo), out), workDir: join(dirname(repo), ".gt"), cache, extractors: jsExtractors });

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

  it("builds a protocol-level system view and laid-out views", () => {
    const system = snapshot.graph.views.find((view) => view.id === "view:system");
    const edges = system?.edges.map((id) => snapshot.graph.edges.find((edge) => edge.id === id));
    expect(edges?.some((edge) => edge?.kind === "http" && edge.from === "workspace:@acme/web" && edge.to === "workspace:@acme/api")).toBe(true);
    expect(edges?.some((edge) => edge?.kind === "ipc" && edge.via?.startsWith("ipc-channel:"))).toBe(true);
    expect(edges?.some((edge) => edge?.kind === "spawns")).toBe(true);
    for (const view of snapshot.graph.views) expect(view.layout?.length).toBe(view.nodes.length);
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

  it("grt doctor reports coverage for the snapshot", async () => {
    const out: string[] = [];
    const code = await main(["doctor", snapshotPath], { out: (text) => out.push(text), err: (text) => out.push(text) });
    expect(code).toBe(0);
    expect(out.join("\n")).toContain("validateSnapshot: 0 errors");
    expect(out.join("\n")).toMatch(/http with handler\s+4\/4/);
  });

  it("grt resolve prints a deterministic cache key", async () => {
    const keys: string[] = [];
    for (let i = 0; i < 2; i++) {
      await main(["resolve", "--config", join(repo, "groundtruth.config.ts"), "--local-repo", repo, "--print-key"], { out: (text) => keys.push(text), err: () => {} });
    }
    expect(keys[0]).toMatch(/^[0-9a-f]{32}$/);
    expect(keys[0]).toBe(keys[1]);
  });
});
