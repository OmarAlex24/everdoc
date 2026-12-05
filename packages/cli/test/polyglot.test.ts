import { execFileSync } from "node:child_process";
import { appendFileSync, cpSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { runExtract } from "@groundtruth/engine";
import { validateSnapshot, type GraphEdge, type RefEntity, type Snapshot, type SnapshotDiff } from "@groundtruth/ir";
import { assertSnapshotDeterministic } from "@groundtruth/sdk";
import { buildMapView, channelContext, layoutDiagram, loadSiteData } from "@groundtruth/site";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { builtInExtractors, doctor, main } from "../src/index.js";

/** A generic polyglot product: a Cargo workspace (proto, server, wasm), a TS web app, and a guide. */
const FIXTURE = fileURLToPath(new URL("./fixtures/polyglot", import.meta.url));

/** Copies the fixture into a git repository: `v1.0.0` (stable), then one commit on `main` (nightly). */
function createPolyglotRepo(): string {
  const root = mkdtempSync(join(tmpdir(), "grt-polyglot-"));
  const repo = join(root, "repo");
  cpSync(FIXTURE, repo, { recursive: true });
  let tick = 0;
  const git = (...args: string[]) => {
    const date = `2026-02-0${1 + tick}T12:00:00Z`;
    execFileSync("git", args, {
      cwd: repo,
      stdio: "pipe",
      env: { ...process.env, GIT_AUTHOR_NAME: "Acme Dev", GIT_AUTHOR_EMAIL: "dev@acme.test", GIT_COMMITTER_NAME: "Acme Dev", GIT_COMMITTER_EMAIL: "dev@acme.test", GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date, GIT_CONFIG_NOSYSTEM: "1", HOME: root },
    });
  };
  git("init", "-q", "-b", "main");
  git("add", "-A");
  git("commit", "-q", "-m", "feat(server): polyglot Acme workspace");
  git("tag", "v1.0.0");
  tick++;
  const routes = join(repo, "crates/acme-server/src/routes.rs");
  const text = readFileSync(routes, "utf8").replace('.route("/todos/{id}", get(get_todo).delete(delete_todo))', '.route("/todos/{id}", get(get_todo).delete(delete_todo).patch(update_todo))');
  execFileSync("node", ["-e", `require("fs").writeFileSync(${JSON.stringify(routes)}, ${JSON.stringify(text)})`]);
  appendFileSync(routes, "\nasync fn update_todo() {\n    store_todo();\n}\n");
  git("add", "-A");
  git("commit", "-q", "-m", "feat(server): update todos (#3)");
  return repo;
}

let repo: string;
let out: string;
let stable: Snapshot;
let nightly: Snapshot;

const extract = (dir: string, cache = true) =>
  runExtract({ configPath: join(repo, "groundtruth.config.ts"), localRepo: repo, out: join(dirname(repo), dir), workDir: join(dirname(repo), ".gt"), cache, extractors: builtInExtractors });

const entity = <K extends RefEntity["kind"]>(snapshot: Snapshot, kind: K, name: string) =>
  snapshot.entities.find((item) => item.kind === kind && item.name === name) as Extract<RefEntity, { kind: K }> | undefined;

const attr = (item: RefEntity | undefined, key: string) => item?.attributes?.[key];

beforeAll(async () => {
  repo = createPolyglotRepo();
  out = join(dirname(repo), "out");
  const lines: string[] = [];
  const code = await main(["extract", "--config", join(repo, "groundtruth.config.ts"), "--local-repo", repo, "--out", out, "--work-dir", join(dirname(repo), ".gt")], { out: (text) => lines.push(text), err: () => {} });
  expect(code, lines.join("\n")).toBe(0);
  stable = JSON.parse(readFileSync(join(out, "stable/snapshot.json"), "utf8")) as Snapshot;
  nightly = JSON.parse(readFileSync(join(out, "nightly/snapshot.json"), "utf8")) as Snapshot;
}, 120_000);

afterAll(() => {
  if (repo) rmSync(dirname(repo), { recursive: true, force: true });
});

describe("polyglot fixture (Cargo workspace + TS web app)", () => {
  it("produces valid, deterministic snapshots for every channel", async () => {
    expect(validateSnapshot(stable).errors).toEqual([]);
    expect(validateSnapshot(nightly).errors).toEqual([]);
    const report = doctor(nightly);
    expect(report.validationErrors).toBe(0);
    expect(report.ok).toBe(true);
    expect(report.text).toContain("validateSnapshot: 0 errors");
    expect(report.text).toMatch(/http with handler\s+6\/6/);
    expect(report.text).toMatch(/cli with handler\s+6\/6/);
    let run = 0;
    await assertSnapshotDeterministic(async () => (await extract(`det-${run}`, run++ % 2 === 0)).channels.find((channel) => channel.channel === "nightly")?.snapshot as Snapshot, { runs: 2 });
  }, 120_000);

  it("discovers Cargo crates and JS/TS packages side by side with roles and runtimes", () => {
    const byName = new Map(nightly.workspaces.map((workspace) => [workspace.name, workspace]));
    expect([...byName.keys()].sort()).toEqual(["@acme/web", "acme-proto", "acme-server", "acme-wasm"]);
    expect(byName.get("acme-server")).toMatchObject({ role: "app", runtimes: ["rust"], version: "0.3.0", private: true, manifest: { path: "crates/acme-server/Cargo.toml" }, dependencies: ["workspace:acme-proto"] });
    expect(byName.get("acme-server")?.entrypoints).toEqual([{ path: "crates/acme-server/src/main.rs", symbol: "acme" }]);
    expect(byName.get("acme-proto")).toMatchObject({ role: "contracts", runtimes: ["rust"], description: "Wire types shared by the Acme server and its clients" });
    expect(byName.get("acme-wasm")).toMatchObject({ role: "adapter", runtimes: ["wasm"] });
    expect(byName.get("@acme/web")?.runtimes).toEqual(["browser"]);
    expect(byName.get("acme-server")?.externalDependencies).toEqual(expect.arrayContaining(["axum", "clap", "tokio"]));
  });

  it("connects crates through Rust `use` imports", () => {
    const imports = nightly.graph.edges.filter((edge) => edge.kind === "imports" && edge.from.startsWith("workspace:") && edge.to.startsWith("workspace:")).map((edge) => `${edge.from} -> ${edge.to}`);
    expect(imports).toEqual(expect.arrayContaining(["workspace:acme-server -> workspace:acme-proto", "workspace:acme-wasm -> workspace:acme-proto"]));
  });

  it("extracts clap commands with flags, env links, defaults from constants, and dispatch handlers", () => {
    const root = entity(nightly, "cli-command", "acme");
    expect(root?.flags.map((flag) => flag.name)).toEqual(["verbose", "token"]);
    expect(root?.description).toBe("Acme: todos for people and agents.");
    const serve = entity(nightly, "cli-command", "acme serve");
    expect(serve?.flags).toEqual([
      { name: "port", short: "p", type: { kind: "primitive", name: "number" }, default: "8080", description: "Port to listen on. [env: ACME_PORT]" },
      { name: "bind", type: { kind: "primitive", name: "string" }, description: "Address to bind." },
    ]);
    const add = entity(nightly, "cli-command", "acme todo add");
    expect(add?.args).toEqual([{ name: "title", type: { kind: "primitive", name: "string" }, description: "Title of the todo." }]);
    expect(add?.flags.map((flag) => flag.name)).toEqual(["done"]);
    expect(attr(entity(nightly, "cli-command", "acme todo list"), "aliases")).toBe("ls");
    for (const name of ["acme", "acme serve", "acme todo", "acme todo add", "acme todo list", "acme mcp"]) expect(attr(entity(nightly, "cli-command", name), "handlers"), name).toBeGreaterThan(0);
  });

  it("extracts axum routes with nested constant prefixes, handlers, and TypeScript fetch callers", () => {
    const names = nightly.entities.filter((item) => item.kind === "http-route").map((item) => item.name).sort();
    expect(names).toEqual(["DELETE /api/v1/todos/{id}", "GET /api/v1/todos", "GET /api/v1/todos/{id}", "GET /health", "PATCH /api/v1/todos/{id}", "POST /api/v1/todos"]);
    const list = entity(nightly, "http-route", "GET /api/v1/todos");
    expect(list?.attributes).toMatchObject({ framework: "axum", language: "rust", handler: "list_todos", handlers: 1, callers: 1 });
    expect(list?.usages).toEqual(expect.arrayContaining([expect.objectContaining({ path: "apps/web/src/api.ts" })]));
    expect(attr(entity(nightly, "http-route", "DELETE /api/v1/todos/{id}"), "callers")).toBe(1);
    expect(entity(nightly, "http-route", "DELETE /api/v1/todos/{id}")?.params).toEqual([{ name: "id", type: { kind: "primitive", name: "string" } }]);
  });

  it("extracts serde schemas and a tagged wire protocol paired with its handler and callers", () => {
    expect(entity(nightly, "schema", "Todo")?.shape).toEqual({
      kind: "object",
      fields: [
        { name: "id", type: { kind: "primitive", name: "number" } },
        { name: "title", type: { kind: "primitive", name: "string" }, description: "What to do." },
        { name: "done", type: { kind: "primitive", name: "boolean" }, optional: true },
        { name: "dueDate", type: { kind: "primitive", name: "string" }, optional: true },
      ],
    });
    const add = entity(nightly, "rpc", "Request.add_todo");
    expect(add).toMatchObject({ method: "add_todo", namespace: "Request", workspace: "workspace:acme-proto", description: "Add a todo." });
    expect(add?.input).toEqual({ kind: "object", fields: [{ name: "title", type: { kind: "primitive", name: "string" } }, { name: "done", type: { kind: "primitive", name: "boolean" } }] });
    expect(add?.attributes).toMatchObject({ handlers: 1, callers: 1, tag: "op" });
    expect(attr(entity(nightly, "rpc", "Request.ping"), "callers")).toBe(0);
  });

  it("extracts env vars, MCP tools, and process spawns", () => {
    expect(entity(nightly, "env-var", "DATABASE_URL")).toMatchObject({ required: true });
    expect(entity(nightly, "env-var", "ACME_LOG")).toMatchObject({ required: false, default: "info" });
    expect(entity(nightly, "env-var", "ACME_PORT")).toMatchObject({ default: "8080", description: "Port to listen on." });
    expect(entity(nightly, "env-var", "ACME_TOKEN")).toMatchObject({ secret: true });
    expect(entity(nightly, "env-var", "NOT_EXTRACTED")).toBeUndefined();
    const search = entity(nightly, "mcp-tool", "search_todos");
    expect(search).toMatchObject({ description: "Find todos by text.", attributes: expect.objectContaining({ handlers: 1 }) });
    expect(search?.input).toEqual({ kind: "object", fields: [{ name: "query", type: { kind: "primitive", name: "string" }, description: "text to look for" }, { name: "limit", type: { kind: "primitive", name: "number" }, optional: true }] });
    expect(entity(nightly, "external-process", "git")).toMatchObject({ args: ["rev-parse", "HEAD"], via: "spawn" });
  });

  it("wires TypeScript to WebAssembly and to the Rust HTTP server on the system map", () => {
    const system = nightly.graph.views.find((view) => view.id === "view:system");
    const edges = (system?.edges ?? []).map((id) => nightly.graph.edges.find((edge) => edge.id === id) as GraphEdge);
    const protocol = edges.filter((edge) => edge.kind !== "imports").map((edge) => `${edge.from} -${edge.kind}-> ${edge.to}`);
    expect(protocol).toEqual(expect.arrayContaining(["workspace:@acme/web -http-> workspace:acme-server", "workspace:@acme/web -rpc-> workspace:acme-wasm", "external:mcp-client -mcp-> workspace:acme-server", "workspace:acme-server -spawns-> external:git"]));
    expect(entity(nightly, "rpc", "acme_wasm.validateTitle")).toMatchObject({ transport: "wasm-bindgen", attributes: expect.objectContaining({ callers: 1, handlers: 1 }) });
    // The site lays the view out with a box per node and a bundle per cross-language edge.
    const view = buildMapView(channelContext(loadSiteData(out), "nightly"), "view:system");
    expect(view).toBeDefined();
    const layout = layoutDiagram(view as NonNullable<typeof view>);
    const labels = layout.boxes.map((box) => view?.nodes.find((node) => node.id === box.id)?.label);
    expect(labels).toEqual(expect.arrayContaining(["@acme/web", "acme-server", "acme-wasm"]));
    for (const box of layout.boxes) expect(Number.isFinite(box.x) && Number.isFinite(box.y) && box.w > 0 && box.h > 0).toBe(true);
    const bundles = layout.bundles.map((bundle) => `${bundle.from}|${bundle.to}|${bundle.protocol}`);
    expect(bundles).toEqual(expect.arrayContaining(["workspace:@acme/web|workspace:acme-server|http", "workspace:@acme/web|workspace:acme-wasm|rpc"]));
  });

  it("traces flows across languages and indexes the guide", () => {
    const remove = nightly.flows.find((flow) => flow.title === "DELETE /api/v1/todos/{id}");
    expect(remove?.completeness).toBe("complete");
    expect(remove?.steps.map((step) => step.via)).toEqual(["http", "spawns"]);
    const todo = nightly.flows.find((flow) => flow.title === "acme todo");
    expect(todo?.steps.some((step) => step.entity === "rpc:Request.add_todo")).toBe(true);
    // The guide mentions Rust entities; nightly changed the routes file after the guide was written.
    expect(stable.docs.find((page) => page.path === "docs/guide.md")?.status).toBe("fresh");
    const guide = nightly.docs.find((page) => page.path === "docs/guide.md");
    expect(guide?.mentions.map((mention) => mention.entity)).toEqual(expect.arrayContaining(["env-var:ACME_PORT", "env-var:DATABASE_URL", "http-route:GET:/api/v1/todos"]));
    expect(guide?.status).toBe("stale");
    expect(guide?.drift.some((drift) => drift.kind === "stale-mention")).toBe(true);
  });

  it("diffs stable against nightly structurally", () => {
    const diff = JSON.parse(readFileSync(join(out, "compare/stable...nightly/diff.json"), "utf8")) as SnapshotDiff;
    const added = diff.entities.filter((change) => change.op === "added").map((change) => change.id);
    expect(added).toContain("http-route:PATCH:/api/v1/todos/{id}");
  });

  it("mentions nothing outside the fixture", () => {
    const outputs = [JSON.stringify(stable), JSON.stringify(nightly), readFileSync(join(out, "compare/stable...nightly/diff.json"), "utf8")];
    for (const text of outputs) expect(text).not.toMatch(/klav/i);
  });
});
