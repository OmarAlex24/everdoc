import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { makeEntityId, type Flow, type RefEntity, type Snapshot, type SnapshotDiff } from "@everdoc/ir";
import { MAX_FLOW_PAGES, MAX_SCHEMAS_PER_PAGE, buildSiteManifest, renderLlmsFullTxt, renderLlmsTxt } from "@everdoc/llms";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildSnapshot } from "../../ir/test/fixture.js";
import {
  analyticsHead,
  packFlowRows,
  unpackFlowRows,
  buildMapView,
  buildSearchIndex,
  channelData,
  channelDataFiles,
  classifyClient,
  edgeDetails,
  envRows,
  packEnvRows,
  packSearchIndex,
  readAnalytics,
  telemetryChannel,
  telemetrySurface,
  unpackEnvData,
  unpackSearchIndex,
  buildSequence,
  channelContext,
  compactChanges,
  docSlug,
  fileBudget,
  finalizeSite,
  flowList,
  loadSiteData,
  normalizeBase,
  planSite,
  searchItems,
  unionDiscriminant,
  type SiteData,
} from "../src/index.js";

const stable = buildSnapshot();
const ipc = stable.entities.find((entity) => entity.kind === "ipc-channel") as RefEntity;
const nightly: Snapshot = buildSnapshot({
  meta: { ...stable.meta, channel: "nightly", ref: "main", commit: "fedcba9876543210fedcba9876543210fedcba98" },
  graph: { ...stable.graph, edges: stable.graph.edges.map((edge) => ({ ...edge, entities: [edge.via as string, ipc.id] })) },
});
const rpcId = stable.entities.find((entity) => entity.kind === "rpc")?.id as string;

const diff: SnapshotDiff = {
  schemaVersion: 1,
  base: { commit: stable.meta.commit, ref: "v1.0.0", channel: "stable", contentHash: stable.contentHash },
  head: { commit: nightly.meta.commit, ref: "main", channel: "nightly", contentHash: nightly.contentHash },
  identical: false,
  headline: "1 breaking",
  summary: {
    entities: { added: 0, removed: 1, modified: 1, renamed: 0, moved: 0 },
    severity: { breaking: 1, notable: 0, patch: 1 },
    byKind: { rpc: { added: 0, removed: 0, modified: 1, renamed: 0, moved: 0 } },
    graph: { nodesAdded: 0, nodesRemoved: 0, edgesAdded: 0, edgesRemoved: 0, layerViolationsIntroduced: 0 },
    flows: { added: 0, removed: 0, modified: 0 },
    docs: { becameStale: 0, fixed: 0 },
  },
  entities: [
    {
      id: rpcId,
      kind: "rpc",
      name: "thread.create",
      op: "modified",
      owner: makeEntityId("workspace", "@acme/server"),
      severity: "breaking",
      breaking: true,
      reasons: ["input gained required field `projectId`"],
      fieldChanges: [{ path: "input.projectId", op: "added", after: "string", breaking: true, severity: "breaking", reason: "input gained required field" }],
      evidence: [{ sha: "c".repeat(40), subject: "feat: projects (#42)", pr: 42, match: "symbol" }],
    },
    { id: makeEntityId("env-var", "ACME_PORT"), kind: "env-var", name: "ACME_PORT", op: "removed", severity: "patch", breaking: false, reasons: ["env var removed"], fieldChanges: [], evidence: [] },
  ],
  graph: { nodesAdded: [], nodesRemoved: [], edgesAdded: [], edgesRemoved: [], layerViolations: [] },
  flows: { added: [], removed: [], modified: [] },
  docs: { added: [], removed: [], becameStale: [], fixed: [] },
  commits: { source: "git", base: stable.meta.commit, head: nightly.meta.commit, total: 1, cited: 1 },
  notes: [],
};

function writeDataDir(dir: string, channels: Array<{ name: string; label?: string; snapshot: Snapshot }>, diffs: SnapshotDiff[] = []): void {
  const put = (path: string, text: string) => {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  };
  const ctx = { title: "Acme Atlas", channels, diffs };
  put("everdoc.json", JSON.stringify(buildSiteManifest(ctx), null, 2));
  put("llms.txt", renderLlmsTxt(ctx));
  for (const channel of channels) {
    put(`${channel.name}/snapshot.json`, JSON.stringify(channel.snapshot, null, 2));
    put(`${channel.name}/llms-full.txt`, renderLlmsFullTxt(channel.snapshot));
  }
  for (const item of diffs) put(`compare/${item.base.channel}...${item.head.channel}/diff.json`, JSON.stringify(item, null, 2));
}

let root: string;
let data: SiteData;

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "everdoc-site-"));
  writeDataDir(join(root, "data"), [
    { name: "stable", label: "Stable", snapshot: stable },
    { name: "nightly", label: "Nightly", snapshot: nightly },
  ], [diff]);
  data = loadSiteData(join(root, "data"));
});

afterAll(() => rmSync(root, { recursive: true, force: true }));

describe("data loading", () => {
  it("reads channels in manifest order with labels, and diffs between known channels", () => {
    expect(data.channels.map((channel) => [channel.name, channel.label])).toEqual([
      ["stable", "Stable"],
      ["nightly", "Nightly"],
    ]);
    expect(data.diffs).toHaveLength(1);
    expect(data.manifest.title).toBe("Acme Atlas");
  });

  it("discovers channels without a manifest (stable first)", () => {
    const dir = join(root, "bare");
    writeDataDir(dir, [{ name: "nightly", snapshot: nightly }, { name: "stable", snapshot: stable }]);
    rmSync(join(dir, "everdoc.json"));
    const bare = loadSiteData(dir);
    expect(bare.channels.map((channel) => channel.name)).toEqual(["stable", "nightly"]);
    expect(bare.manifest.channels.map((channel) => channel.name)).toEqual(["stable", "nightly"]);
  });

  it("reads the AI summaries overlay, dropping entries whose snapshot or diff hashes no longer match", () => {
    const dir = join(root, "summaries");
    writeDataDir(dir, [{ name: "stable", snapshot: stable }, { name: "nightly", snapshot: nightly }], [diff]);
    expect(loadSiteData(dir).summaries).toBeUndefined();
    const text = (value: string) => ({ text: value, hash: "h" });
    const overlay = {
      version: 1,
      provider: "anthropic",
      model: "claude-haiku-5-5",
      promptVersion: 1,
      channels: {
        stable: { contentHash: stable.contentHash, overview: text("Acme is a web app and an API."), workspaces: { [makeEntityId("workspace", "@acme/web")]: text("The web client.") }, flows: {}, features: { [makeEntityId("feature", "workflow")]: text("Workflow chains steps.") } },
        nightly: { contentHash: "stale", overview: text("Old nightly."), workspaces: {}, flows: {} },
      },
      compare: { "stable...nightly": { ...text("One breaking RPC change."), baseHash: diff.base.contentHash, headHash: diff.head.contentHash } },
    };
    writeFileSync(join(dir, "summaries.json"), JSON.stringify(overlay));
    const loaded = loadSiteData(dir);
    expect(Object.keys(loaded.summaries?.channels ?? {})).toEqual(["stable"]);
    expect(loaded.summaries?.compare["stable...nightly"]?.text).toBe("One breaking RPC change.");
    expect(channelContext(loaded, "stable").summaries?.overview?.text).toBe("Acme is a web app and an API.");
    expect(channelContext(loaded, "stable").summaryModel).toBe("anthropic claude-haiku-5-5");
    expect(channelContext(loaded, "stable").summaries?.features?.[makeEntityId("feature", "workflow")]?.text).toBe("Workflow chains steps.");
    expect(channelContext(loaded, "nightly").summaries).toBeUndefined();
    expect(planSite(loaded).dataFiles).toContain("summaries.json");
    writeFileSync(join(dir, "summaries.json"), "{not json");
    expect(loadSiteData(dir).summaries).toBeUndefined();
  });

  it("normalizes base paths and doc slugs", () => {
    expect(normalizeBase(undefined)).toBe("/");
    expect(normalizeBase("atlas")).toBe("/atlas/");
    expect(normalizeBase("/atlas/")).toBe("/atlas/");
    expect(docSlug("docs/internals/01_Architecture.md")).toBe("docs/internals/01_architecture");
    expect(docSlug("apps/docs/src/content/docs/agents/index.mdx")).toBe("apps/docs/src/content/docs/agents");
    expect(docSlug("index.md")).toBe("index");
  });
});

describe("route plan", () => {
  it("plans every page of every channel from the data, with .md siblings where the Markdown mirror has the page", () => {
    const plan = planSite(data);
    const paths = new Set(plan.routes.map((route) => route.path));
    for (const path of ["", "stable", "stable/architecture", "stable/architecture/acme-web", "stable/flows", "stable/flows/create-thread", "stable/reference", "stable/reference/cli", "stable/reference/env", "stable/reference/rpc", "stable/reference/rpc/thread", "stable/reference/http", "stable/reference/ipc", "stable/reference/mcp", "stable/reference/routes", "stable/reference/schemas", "stable/guides", "stable/guides/readme", "stable/changes", "stable/about/coverage", "nightly", "compare/stable...nightly"]) {
      expect(paths, path).toContain(path);
    }
    const byPath = new Map(plan.routes.map((route) => [route.path, route]));
    expect(byPath.get("stable")?.md).toBe("stable/index.md");
    expect(byPath.get("stable/architecture")?.md).toBe("stable/architecture.md");
    expect(byPath.get("stable/guides/readme")?.md).toBe("stable/guides/readme.md");
    expect(byPath.get("compare/stable...nightly")?.md).toBe("compare/stable...nightly.md");
    // Every page has a Markdown sibling (indexes included); only the root borrows the default channel's.
    expect(byPath.get("stable/reference")?.md).toBe("stable/reference.md");
    expect(byPath.get("stable/guides")?.md).toBe("stable/guides.md");
    expect(byPath.get("stable/walkthroughs")?.md).toBe("stable/walkthroughs.md");
    expect(plan.routes.filter((route) => route.kind !== "root" && !route.md).map((route) => route.path)).toEqual([]);
    expect(plan.dataFiles).toEqual(expect.arrayContaining(["everdoc.json", "llms.txt", "stable/snapshot.json", "nightly/llms-full.txt", "compare/stable...nightly/diff.json"]));
    expect(plan.jsonFiles).toEqual(expect.arrayContaining(["stable/search-index.json", "stable/data/flows.json", "stable/data/sequences.json", "stable/data/env.json", "stable/data/edge-entities.json", "compare/stable...nightly/changes.json"]));
    expect(plan.jsonFiles).not.toContain("stable/flows.json");
  });

  it("only gives the top-ranked flows a standalone page and .md", () => {
    const flows: Flow[] = Array.from({ length: MAX_FLOW_PAGES + 25 }, (_, index) => ({
      id: makeEntityId("flow", `f${String(index).padStart(3, "0")}`),
      title: `Flow ${index}`,
      trigger: { kind: "rpc", label: `rpc ${index}` },
      steps: [],
      pinned: index === 70,
      score: index,
    }));
    const big = buildSnapshot({ flows });
    const dir = join(root, "flows");
    writeDataDir(dir, [{ name: "stable", snapshot: big }]);
    const plan = planSite(loadSiteData(dir));
    const flowRoutes = plan.routes.filter((route) => route.kind === "flow");
    expect(flowRoutes).toHaveLength(MAX_FLOW_PAGES);
    expect(flowRoutes.every((route) => route.md)).toBe(true);
    expect(flowRoutes.map((route) => route.param)).toContain("f070");
    expect(flowRoutes.map((route) => route.param)).not.toContain("f000");
  });
});

/** A synthetic repository the size of a large monorepo (thousands of schemas, hundreds of flows). */
function largeSnapshot(channel: string): Snapshot {
  const base = buildSnapshot();
  const workspaces = Array.from({ length: 40 }, (_, index) => ({ ...base.workspaces[1], id: makeEntityId("workspace", `@big/pkg-${index}`), name: `@big/pkg-${index}`, path: `packages/pkg-${index}`, dependencies: [] }) as Snapshot["workspaces"][number]);
  const entities: RefEntity[] = [];
  for (let index = 0; index < 4200; index++) {
    const workspace = index < 1800 ? 0 : (index % 39) + 1;
    entities.push({ id: makeEntityId("schema", `S${index}`), kind: "schema", name: `S${index}`, source: { path: `packages/pkg-${workspace}/src/${index < 1800 ? `area${index % 40}` : "types"}/file${index % 7}.ts`, line: 1 }, workspace: makeEntityId("workspace", `@big/pkg-${workspace}`), shape: { kind: "object", fields: [] } });
  }
  for (let index = 0; index < 300; index++) entities.push({ id: makeEntityId("rpc", `ns${index % 50}.m${index}`), kind: "rpc", name: `ns${index % 50}.m${index}`, method: `ns${index % 50}.m${index}`, source: { path: "packages/pkg-0/src/rpc.ts", line: index + 1 } });
  for (let index = 0; index < 120; index++) entities.push({ id: makeEntityId("http-route", "GET", `/api/g${index % 20}/r${index}`), kind: "http-route", name: `GET /api/g${index % 20}/r${index}`, method: "GET", path: `/api/g${index % 20}/r${index}`, source: { path: "packages/pkg-1/src/http.ts", line: index + 1 } });
  const flows: Flow[] = Array.from({ length: 800 }, (_, index) => ({ id: makeEntityId("flow", `flow-${index}`), title: `Flow ${index}`, trigger: { kind: "rpc", label: `m${index}` }, steps: [], pinned: false, score: index }));
  const docs = Array.from({ length: 100 }, (_, index) => ({ ...base.docs[0], id: makeEntityId("doc", `docs/page-${index}.md`), path: `docs/page-${index}.md`, title: `Page ${index}` }) as Snapshot["docs"][number]);
  return buildSnapshot({ meta: { ...base.meta, channel }, workspaces, entities, flows, docs });
}

describe("file budget", () => {
  it("keeps a two-channel build of a large monorepo far below Cloudflare Pages' 20,000-file cap", () => {
    const dir = join(root, "large");
    writeDataDir(dir, [{ name: "stable", snapshot: largeSnapshot("stable") }, { name: "nightly", snapshot: largeSnapshot("nightly") }]);
    const plan = planSite(loadSiteData(dir));
    const budget = fileBudget(plan);
    expect(budget.total).toBeLessThan(2500);
    const schemaPages = plan.routes.filter((route) => route.kind === "schema-group" && route.channel === "stable");
    expect(schemaPages.length).toBeLessThan(200);
    const ctx = channelContext(loadSiteData(dir), "stable");
    for (const list of ctx.plan.schemaModules.values()) expect(list.length).toBeLessThanOrEqual(Math.max(MAX_SCHEMAS_PER_PAGE, 600));
    expect(plan.routes.filter((route) => route.kind === "flow" && route.channel === "stable")).toHaveLength(MAX_FLOW_PAGES);
  });
});

describe("search index", () => {
  it("covers pages, workspaces, flows, docs, and entities with channel-relative links", () => {
    const index = buildSearchIndex(channelContext(data, "stable"));
    expect(index.base).toBe("/stable/");
    const types = new Set(index.items.map((item) => item.t));
    expect([...types].sort()).toEqual(["d", "e", "f", "p", "w"]);
    const rpc = index.items.find((item) => item.t === "e" && item.k === "rpc");
    expect(rpc?.h).toMatch(/^reference\/rpc\/thread#/);
    expect(index.items.every((item) => !item.h.startsWith("/stable/"))).toBe(true);
  });

  it("ranks exact and prefix matches first and honors kind prefixes", () => {
    const items = buildSearchIndex(channelContext(data, "stable")).items;
    expect(searchItems(items, "thread.create")[0]?.n).toBe("thread.create");
    const env = searchItems(items, "env port");
    expect(env.length).toBeGreaterThan(0);
    expect(env.every((item) => item.k === "env-var")).toBe(true);
    expect(searchItems(items, "flow ").every((item) => item.t === "f")).toBe(true);
    expect(searchItems(items, "zzzz-not-there")).toEqual([]);
  });
});

describe("view models", () => {
  it("builds map views with graph nesting, served entities, and the entities each edge carries", () => {
    const view = buildMapView(channelContext(data, "nightly"), "view:overview");
    // Nesting comes from the graph (`node.parent`), never from layout boxes.
    expect(view?.nodes.map((node) => [node.label, node.container, node.parent])).toEqual([
      ["web", false, undefined],
      ["server", false, undefined],
    ]);
    expect(view?.nodes[1]?.serves).toEqual({ protocol: "rpc", count: 2 });
    const edge = view?.edges[0];
    expect(edge?.protocol).toBe("rpc");
    expect(edge?.entities.map((entity) => entity.name)).toEqual(["thread.create", ipc.name]);
    expect(edge?.entities[0]?.href).toMatch(/^\/nightly\/reference\/rpc\/thread#/);
  });

  it("puts head-diff delta counters on workspace nodes", () => {
    const server = makeEntityId("workspace", "@acme/server");
    const head = buildSnapshot({
      meta: nightly.meta,
      graph: { nodes: [...nightly.graph.nodes, { id: server, kind: "workspace", label: "@acme/server" }], edges: [], views: [{ id: "view:workspaces", title: "Workspaces", nodes: [server], edges: [], layout: [{ node: server, x: 10, y: 20, width: 120, height: 40 }] }] },
    });
    const dir = join(root, "delta");
    writeDataDir(dir, [{ name: "stable", snapshot: stable }, { name: "nightly", snapshot: head }], [diff]);
    const view = buildMapView(channelContext(loadSiteData(dir), "nightly"), "view:workspaces");
    expect(view?.nodes[0]).toMatchObject({ label: "@acme/server", href: "/nightly/architecture/acme-server", delta: { added: 0, removed: 0, modified: 1, breaking: 1 } });
  });

  it("builds sequence models with lifelines in first-seen order and protocol-classified steps", () => {
    const ctx = channelContext(data, "stable");
    const model = buildSequence(ctx, stable.flows[0] as Flow);
    expect(model.lifelines.map((lifeline) => lifeline.label)).toEqual(["web", "server"]);
    expect(model.steps[0]).toMatchObject({ from: 0, to: 1, kind: "request", protocol: "rpc", async: true });
    expect(model.steps[0]?.source?.href).toBe("https://github.com/acme/acme/blob/0123456789abcdef0123456789abcdef01234567/apps/web/src/rpc.ts#L5");
    expect(model.steps[0]?.entity?.signature).toContain("title: string");
    expect(flowList(ctx)[0]).toMatchObject({ slug: "create-thread", key: true, href: "/stable/flows/create-thread" });
  });

  it("compacts diffs with links into the head channel (base channel for removals) and PR evidence", () => {
    const changes = compactChanges(data, diff);
    expect(changes[0]).toMatchObject({ mark: "breaking", severity: "breaking" });
    expect(changes[0]?.href).toMatch(/^\/nightly\/reference\/rpc\/thread#/);
    expect(changes[0]?.evidence[0]?.href).toBe("https://github.com/acme/acme/pull/42");
    expect(changes[1]).toMatchObject({ mark: "removed" });
    expect(changes[1]?.href).toMatch(/^\/stable\/reference\/env#/);
  });

  it("detects union discriminants", () => {
    const member = (tag: string) => ({ kind: "object" as const, fields: [{ name: "type", type: { kind: "literal" as const, value: tag } }, { name: "id", type: { kind: "primitive" as const, name: "string" as const } }] });
    expect(unionDiscriminant([member("a"), member("b")])).toBe("type");
    expect(unionDiscriminant([member("a"), member("a")])).toBeUndefined();
    expect(unionDiscriminant([member("a"), { kind: "primitive", name: "string" }])).toBeUndefined();
  });
});

describe("finalize", () => {
  it("copies data files (JSON minified), writes the Cloudflare MCP worker for the base path, and headers", () => {
    const out = join(root, "out");
    const worker = join(root, "worker.js");
    writeFileSync(worker, 'const BASE="/__EVERDOC_BASE__/",DEFAULT_CHANNEL="__EVERDOC_DEFAULT_CHANNEL__",CHANNELS="__EVERDOC_CHANNELS__",NOINDEX="__EVERDOC_NOINDEX__";export default {};');
    const result = finalizeSite({ outDir: out, dataDir: join(root, "data"), base: "/atlas", workerPath: worker }, data);
    expect(result).toEqual({ dataFiles: 7, assetFiles: 0, worker: true });
    const snapshot = readFileSync(join(out, "stable/snapshot.json"), "utf8");
    expect(snapshot.split("\n")).toHaveLength(2);
    expect(JSON.parse(snapshot).contentHash).toBe(stable.contentHash);
    expect(existsSync(join(out, "compare/stable...nightly/diff.json"))).toBe(true);
    expect(readFileSync(join(out, "_worker.js"), "utf8")).toContain('BASE="/atlas/",DEFAULT_CHANNEL="stable",CHANNELS="stable,nightly",NOINDEX=""');
    // Pages, Markdown, llms.txt, and /mcp run the worker (content negotiation, MCP, telemetry); static files skip it.
    const routes = JSON.parse(readFileSync(join(out, "_routes.json"), "utf8")) as { include: string[]; exclude: string[] };
    expect(routes.include).toEqual(["/atlas/*"]);
    expect(routes.exclude).toEqual(expect.arrayContaining(["/atlas/_astro/*", "/atlas/*.json", "/atlas/*.png"]));
    expect(routes.exclude.some((pattern) => pattern.endsWith(".md") || pattern.endsWith(".txt") && !pattern.endsWith("robots.txt"))).toBe(false);
    const headers = readFileSync(join(out, "_headers"), "utf8");
    expect(headers).toContain("/atlas/*.md\n  Content-Type: text/markdown; charset=utf-8");
    expect(headers).toContain('/atlas/*\n  Link: </atlas/llms.txt>; rel="alternate"; type="text/markdown"');
    expect(readFileSync(join(out, "favicon.svg"), "utf8")).toContain("prefers-color-scheme:dark");
  });

  it("generates llms.txt and llms-full.txt when the data directory lacks them", () => {
    const dir = join(root, "nollms");
    writeDataDir(dir, [{ name: "stable", snapshot: stable }]);
    rmSync(join(dir, "llms.txt"));
    rmSync(join(dir, "stable/llms-full.txt"));
    const out = join(root, "out-nollms");
    finalizeSite({ outDir: out, dataDir: dir, workerPath: join(root, "missing.js") });
    expect(readFileSync(join(out, "llms.txt"), "utf8")).toMatch(/^# Acme Atlas/);
    expect(readFileSync(join(out, "stable/llms-full.txt"), "utf8")).toContain("acme/acme");
    expect(existsSync(join(out, "_worker.js"))).toBe(false);
  });
});

describe("lazy-loaded island data", () => {
  it("packs the search index losslessly, leaving out derivable anchors and repeated strings", () => {
    const index = buildSearchIndex(channelContext(data, "stable"));
    const packed = packSearchIndex(index);
    expect(packed).toMatchObject({ v: 2, channel: "stable", base: "/stable/" });
    expect(unpackSearchIndex(packed)).toEqual(index);
    expect(unpackSearchIndex(index)).toBe(index);
    expect(JSON.stringify(packed).length).toBeLessThan(JSON.stringify(index).length * 0.75);
    // An entity whose anchor is its `<kind>-<name>` slug stores 0; pages without an anchor store nothing.
    const rpc = index.items.findIndex((item) => item.t === "e" && item.k === "rpc");
    expect(packed.i[rpc]?.[3]).toBe(0);
    const page = index.items.findIndex((item) => item.t === "p");
    expect(packed.s[packed.i[page]?.[0] as number]).toBe("p:reference");
    expect(packed.i[page]?.[3]).toBeNull();
    // Search quality is unchanged: the same ranking over the unpacked items.
    expect(searchItems(unpackSearchIndex(packed).items, "env port")).toEqual(searchItems(index.items, "env port"));
  });

  it("ships env rows compactly (workspaces and permalink prefixes factored out) and restores them exactly", () => {
    const ctx = channelContext(data, "stable");
    const rows = envRows(ctx);
    expect(rows.length).toBeGreaterThan(0);
    const packed = packEnvRows(rows);
    expect(unpackEnvData(packed)).toEqual(rows);
    expect(unpackEnvData(JSON.parse(JSON.stringify(packed)))).toEqual(rows);
    const linked = rows.flatMap((row) => row.readers).filter((reader) => reader.href);
    expect(linked.length).toBeGreaterThan(0);
    expect(packed.linkBase).toMatch(/^https:\/\/github\.com\/acme\/acme\/blob\/[0-9a-f]{40}\/.*\/$/);
    expect(JSON.stringify(packed).length).toBeLessThan(JSON.stringify(rows).length);
    // Hand-made rows: a family owner differs from its workspace's and survives; absolute links stay absolute.
    const sample = [
      { name: "A_ONE", anchor: "env-var-a_one", phase: "runtime" as const, via: "process.env", required: true, secret: false, workspace: "server", workspaceHref: "/stable/architecture/server", owner: "server", readers: [{ label: "apps/server/src/a.ts:1", href: "https://git.example/acme/blob/abc/apps/server/src/a.ts#L1" }], readerTotal: 4 },
      { name: "A_TWO", anchor: "env-var-a_two", phase: "both" as const, via: "process.env, define", required: false, default: "1", secret: true, workspace: "server", workspaceHref: "/stable/architecture/server", owner: "provider-*", description: "Two", readers: [{ label: "x.ts:2", href: "https://other.example/x.ts#L2" }, { label: "y.ts" }], readerTotal: 2, mark: "added" as const },
    ];
    const roundTrip = unpackEnvData(packEnvRows(sample));
    expect(roundTrip).toEqual(sample);
    expect(packEnvRows(sample).workspaces).toEqual([{ name: "server", href: "/stable/architecture/server", owner: "server" }]);
  });

  it("emits graph views without edge entity lists, and those lists in edge-entities.json", () => {
    // The fixture's one view, published as the system view.
    const system = { ...stable, graph: { ...stable.graph, views: stable.graph.views.map((view, index) => (index === 0 ? { ...view, id: "view:system" } : view)) } };
    const dir = join(root, "data-system");
    writeDataDir(dir, [{ name: "stable", snapshot: system }]);
    const ctx = channelContext(loadSiteData(dir), "stable");
    const files = channelDataFiles(system);
    expect(files).toEqual(["env", "flows", "sequences", "edge-entities", "graph-system"]);
    expect(channelDataFiles(stable)).toEqual(["env", "flows", "sequences", "edge-entities"]);
    expect(files.slice(0, 4)).toEqual(["env", "flows", "sequences", "edge-entities"]);
    for (const name of files) expect(() => JSON.stringify(channelData(ctx, name)), name).not.toThrow();
    expect(() => channelData(ctx, "graph-nope")).toThrow(/Unknown data file/);
    const views = files.filter((name) => name.startsWith("graph-"));
    expect(views.length).toBeGreaterThan(0);
    const details = edgeDetails(ctx);
    for (const name of views) {
      const view = channelData(ctx, name) as { edges: Array<Record<string, unknown>> };
      for (const edge of view.edges) {
        expect(edge).not.toHaveProperty("entities");
        expect(edge).not.toHaveProperty("sources");
        expect(edge).toHaveProperty("entityTotal");
      }
    }
    const full = buildMapView(ctx, "view:system");
    const carrying = full?.edges.find((edge) => edge.entities.length > 0);
    expect(carrying).toBeDefined();
    expect(details[carrying?.id as string]).toEqual({ entities: carrying?.entities, sources: carrying?.sources });
    expect((channelData(ctx, "flows") as unknown[]).length).toBe(flowList(ctx).length);
  });
});

describe("packed island props", () => {
  it("round-trips flow rows through one tab-separated string", () => {
    const ctx = channelContext(data, "stable");
    const rows = flowList(ctx).map(({ id: _id, score: _score, ...row }) => row);
    const base = ctx.url("flows");
    const packed = packFlowRows(rows, base);
    expect(unpackFlowRows(packed, base)).toEqual(rows);
    expect(packed).not.toContain('"');
    expect(packed.length).toBeLessThan(JSON.stringify(rows).length / 2);
    const odd = [{ slug: "a", title: "Tab\there", triggerKind: "cli-command", triggerLabel: "acme\nrun", steps: 1, key: false, protocol: "cli" as const, href: "https://elsewhere.example/a", diff: "changed" as const }];
    expect(unpackFlowRows(packFlowRows(odd, base), base)).toEqual([{ ...odd[0], title: "Tab here", triggerLabel: "acme run" }]);
    expect(unpackFlowRows("", base)).toEqual([]);
  });

  it("round-trips the sidebar navigation for the mobile sheet", async () => {
    const { packNav, unpackNav } = await import("../src/components/nav.js");
    const groups = [
      { title: "Explore", items: [{ href: "/stable", label: "Overview", active: true }, { href: "/stable/flows", label: "Flows", count: 767 }] },
      { title: "Reference", href: "/stable/reference", items: [{ href: "/stable/reference/env", label: "Environment", count: 0 }] },
      { title: "Project", items: [{ href: "/compare/stable...nightly", label: "Compare", detail: "stable...nightly" }, { href: "/llms.txt", label: "llms.txt", mono: true }] },
    ];
    const packed = packNav(groups);
    expect(unpackNav(packed)).toEqual(groups);
    expect(packed.split("\n")[0]).toBe("#Explore");
  });
});

describe("analytics", () => {
  it("emits nothing without a provider", () => {
    expect(analyticsHead(undefined)).toBe("");
    expect(analyticsHead({})).toBe("");
    expect(readAnalytics({})).toBeUndefined();
    expect(readAnalytics({ EVERDOC_ANALYTICS: "{not json" })).toBeUndefined();
  });

  it("emits one deferred, escaped script tag per configured provider", () => {
    expect(analyticsHead({ cloudflare: { token: "cf123" } })).toBe('<script defer src="https://static.cloudflareinsights.com/beacon.min.js" data-cf-beacon="{&quot;token&quot;:&quot;cf123&quot;}"></script>');
    expect(analyticsHead({ plausible: { domain: "docs.example.com" } })).toBe('<script defer data-domain="docs.example.com" src="https://plausible.io/js/script.js"></script>');
    expect(analyticsHead({ plausible: { domain: "docs.example.com", src: "https://stats.example.com/js/script.js" } })).toBe('<script defer data-domain="docs.example.com" src="https://stats.example.com/js/script.js"></script>');
    expect(analyticsHead({ umami: { websiteId: "94db1cb1", src: "https://cloud.umami.is/script.js" } })).toBe('<script defer src="https://cloud.umami.is/script.js" data-website-id="94db1cb1"></script>');
    const posthog = analyticsHead({ posthog: { key: "phc_abc", host: "https://eu.i.posthog.com/" } });
    expect(posthog).toMatch(/^<script>!function\(t,e\)\{.*p\.async=!0.*\}\(document,window\.posthog\|\|\[\]\);posthog\.init\("phc_abc",\{"api_host":"https:\/\/eu\.i\.posthog\.com","person_profiles":"identified_only"\}\);<\/script>$/);
    expect(analyticsHead({ posthog: { key: "phc_abc" } })).toContain('"api_host":"https://us.i.posthog.com"');
    // Injection-proof even if validation were bypassed.
    expect(analyticsHead({ plausible: { domain: '"><script>alert(1)</script>' } })).not.toContain("<script>alert");
    expect(analyticsHead({ posthog: { key: "</script><script>alert(1)//" } })).not.toContain("</script><script>");
    const all = analyticsHead({ cloudflare: { token: "a" }, plausible: { domain: "b" }, umami: { websiteId: "c", src: "https://u.example/s.js" }, posthog: { key: "d" } });
    expect(all.split("\n")).toHaveLength(4);
    expect(readAnalytics({ EVERDOC_ANALYTICS: JSON.stringify({ plausible: { domain: "b" } }) })).toEqual({ plausible: { domain: "b" } });
  });
});

describe("edge telemetry classification", () => {
  it("classifies clients by family without keeping the user agent", () => {
    const cases: Array<[string | null, string]> = [
      ["Claude-User (claude-code/2.1.0; +https://support.anthropic.com/)", "claude"],
      ["ClaudeBot/1.0; +claudebot@anthropic.com", "claude"],
      ["Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; ClaudeBot/1.0)", "claude"],
      ["Cursor/1.4.2 (darwin arm64)", "cursor"],
      ["Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko); compatible; ChatGPT-User/1.0; +https://openai.com/bot", "openai"],
      ["GPTBot/1.2", "openai"],
      ["curl/8.7.1", "curl"],
      ["Wget/1.21", "curl"],
      ["Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36", "browser"],
      ["Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)", "bot"],
      ["node", "other"],
      ["", "other"],
      [null, "other"],
    ];
    for (const [ua, family] of cases) expect(classifyClient(ua), String(ua)).toBe(family);
  });

  it("names the surface and channel of a request", () => {
    expect(telemetrySurface("mcp", { mcp: true, page: false, contentType: "application/json" })).toBe("mcp");
    expect(telemetrySurface("llms.txt", { mcp: false, page: false, contentType: "text/plain" })).toBe("llms-txt");
    expect(telemetrySurface("stable/llms-full.txt", { mcp: false, page: false, contentType: "text/plain" })).toBe("llms-txt");
    expect(telemetrySurface("stable/architecture.md", { mcp: false, page: false, contentType: "text/markdown" })).toBe("md-file");
    expect(telemetrySurface("stable/architecture", { mcp: false, page: true, contentType: "text/markdown; charset=utf-8" })).toBe("markdown-negotiated");
    expect(telemetrySurface("stable/architecture", { mcp: false, page: true, contentType: "text/html; charset=utf-8" })).toBe("html");
    expect(telemetrySurface("stable/snapshot.json", { mcp: false, page: false, contentType: "application/json" })).toBeUndefined();
    expect(telemetrySurface("stable/missing", { mcp: false, page: true, contentType: "text/plain" })).toBeUndefined();
    expect(telemetryChannel("stable/architecture", ["stable", "nightly"])).toBe("stable");
    expect(telemetryChannel("nightly/mcp", ["stable", "nightly"])).toBe("nightly");
    expect(telemetryChannel("compare/stable...nightly", ["stable", "nightly"])).toBe("root");
    expect(telemetryChannel("", ["stable"])).toBe("root");
  });
});
