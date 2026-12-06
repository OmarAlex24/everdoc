import { describe, expect, it } from "vitest";
import {
  computeBlastRadius,
  computeReadingOrder,
  computeSnapshotContentHash,
  findOrphanContracts,
  formatPercent,
  layerViolations,
  makeEdgeId,
  makeEntityId,
  synthesizeFindings,
  synthesizeRules,
  validateSnapshot,
  type GraphEdge,
  type Insights,
  type RefEntity,
  type Snapshot,
  type Workspace,
} from "../src/index.js";
import { buildSnapshot } from "./fixture.js";

const id = (name: string) => makeEntityId("workspace", name);
const W = { contracts: id("@x/contracts"), shared: id("@x/shared"), server: id("@x/server"), web: id("@x/web"), desktop: id("@x/desktop"), s3: id("@x/storage-s3"), gcs: id("@x/storage-gcs"), tooling: id("@x/scripts") };

const workspace = (wsId: string, path: string, role: Workspace["role"], runtimes: Workspace["runtimes"], dependencies: string[]): Workspace => ({
  id: wsId,
  name: wsId.slice("workspace:".length),
  path,
  role,
  runtimes,
  dependencies,
  entrypoints: [],
  manifest: { path: `${path}/package.json` },
});

const rpc = (method: string, handlers: number, callers: number, extra: Partial<RefEntity> = {}): RefEntity =>
  ({ id: makeEntityId("rpc", method), kind: "rpc", name: method, method, source: { path: "packages/contracts/src/rpc.ts", line: 1 }, workspace: W.contracts, attributes: { definitions: 1, handlers, callers }, ...extra }) as RefEntity;

/**
 * contracts ← shared ← server ← web/desktop, a storage adapter family, and one upward edge
 * (shared → web) in the workspaces view.
 */
function layered(): Snapshot {
  const workspaces = [
    workspace(W.contracts, "packages/contracts", "contracts", ["node"], []),
    workspace(W.shared, "packages/shared", "library", ["node"], [W.contracts]),
    workspace(W.server, "apps/server", "app", ["node"], [W.contracts, W.shared, W.s3]),
    workspace(W.web, "apps/web", "web", ["browser"], [W.contracts, W.shared]),
    workspace(W.desktop, "apps/desktop", "desktop", ["electron-main"], [W.contracts, W.shared, W.web]),
    workspace(W.s3, "packages/storage-s3", "adapter", ["node"], [W.contracts]),
    workspace(W.gcs, "packages/storage-gcs", "adapter", ["node"], [W.contracts]),
    workspace(W.tooling, "scripts", "tooling", ["node"], [W.shared]),
  ].sort((a, b) => (a.id < b.id ? -1 : 1));
  const family = makeEntityId("family", "storage");
  const nodes = [
    ...workspaces.map((ws) => ({ id: ws.id, kind: "workspace" as const, label: ws.name, workspace: ws.id, role: ws.role, ...(ws.path.includes("storage") ? { parent: family } : {}) })),
    { id: family, kind: "family" as const, label: "storage-*", role: "adapter" as const },
  ];
  const imports = (from: string, to: string): GraphEdge => ({ id: makeEdgeId(from, "imports", to), from, to, kind: "imports" });
  const rpcEdge: GraphEdge = { id: makeEdgeId(W.web, "rpc", W.server), from: W.web, to: W.server, kind: "rpc", via: makeEntityId("rpc", "thread.create"), entities: [makeEntityId("rpc", "thread.create")], weight: 1 };
  const upward = imports(W.shared, W.web);
  const edges = [imports(W.shared, W.contracts), imports(W.server, W.shared), imports(W.web, W.shared), imports(W.desktop, W.web), upward, rpcEdge].sort((a, b) => (a.id < b.id ? -1 : 1));
  const entities: RefEntity[] = [
    rpc("thread.create", 1, 2, { usages: [{ path: "apps/server/src/handlers.ts", line: 3 }, { path: "apps/web/src/api.ts", line: 9 }], output: { kind: "ref", name: "Thread", target: makeEntityId("schema", "Thread") } } as Partial<RefEntity>),
    rpc("thread.delete", 1, 1, { usages: [{ path: "apps/server/src/handlers.ts", line: 9 }, { path: "apps/desktop/src/menu.ts", line: 2 }] }),
    rpc("thread.rename", 1, 1),
    rpc("thread.archive", 1, 1),
    rpc("thread.export", 1, 0),
    rpc("thread.ghost", 0, 1),
    { id: makeEntityId("schema", "Thread"), kind: "schema", name: "Thread", source: { path: "packages/contracts/src/thread.ts", line: 1 }, workspace: W.contracts, shape: { kind: "object", fields: [] } },
    { id: makeEntityId("ipc-channel", "app:push"), kind: "ipc-channel", name: "app:push", channel: "app:push", direction: "main-to-renderer", source: { path: "apps/desktop/src/main.ts", line: 1 }, workspace: W.desktop, attributes: { definitions: 0, handlers: 0, callers: 0 } },
    { id: makeEntityId("ipc-channel", "app:open"), kind: "ipc-channel", name: "app:open", channel: "app:open", direction: "renderer-to-main", source: { path: "apps/desktop/src/main.ts", line: 5 }, workspace: W.desktop, attributes: { definitions: 0, handlers: 0, callers: 2 } },
    { id: makeEntityId("http-route", "GET", "/health"), kind: "http-route", name: "GET /health", method: "GET", path: "/health", source: { path: "apps/server/src/http.ts", line: 1 }, workspace: W.server, attributes: { definitions: 1, handlers: 1, callers: 0 } },
    { id: makeEntityId("mcp-tool", "search"), kind: "mcp-tool", name: "search", source: { path: "apps/server/src/mcp.ts", line: 1 }, workspace: W.server, attributes: { definitions: 1, handlers: 0, callers: 0 } },
  ].sort((a, b) => (a.id < b.id ? -1 : 1)) as RefEntity[];
  const flow = (name: string, from: string, to: string) => ({
    id: makeEntityId("flow", name),
    title: name,
    trigger: { kind: "rpc", label: name },
    steps: [{ id: makeEntityId("step", name, 1), title: name, from, to, via: "rpc" as const }],
    pinned: false,
    tags: ["key"],
    score: 1,
  });
  return buildSnapshot({
    workspaces,
    graph: {
      nodes: nodes.sort((a, b) => (a.id < b.id ? -1 : 1)),
      edges,
      views: [{ id: makeEntityId("view", "workspaces"), title: "Workspaces", nodes: nodes.map((node) => node.id).sort(), edges: edges.filter((edge) => edge.kind === "imports").map((edge) => edge.id) }],
    },
    flows: [flow("create", W.web, W.server), flow("menu", W.desktop, W.server)],
    entities,
    docs: [],
    history: { releases: [], commits: [] },
    diagnostics: [],
  });
}

const insightsFor = (snapshot: Snapshot): Insights => ({
  window: { commits: 40, fixes: 12, reverts: 1, from: "2026-11-01T00:00:00Z", to: "2026-11-20T00:00:00Z" },
  hotspots: {
    files: [{ id: "apps/server/src/handlers.ts", workspace: W.server, totalCommits: 10, fixCount: 7, revertCount: 1, followUpFixes: 3, fixDensity: 0.7, samples: [{ sha: "a".repeat(40), subject: "fix(server): retry", date: "2026-11-19T00:00:00Z", pr: 12 }] }],
    workspaces: [{ id: W.server, totalCommits: 20, fixCount: 9, revertCount: 1, followUpFixes: 4, fixDensity: 0.45, samples: [] }],
    entities: [{ id: makeEntityId("rpc", "thread.create"), workspace: W.contracts, totalCommits: 5, fixCount: 3, revertCount: 0, followUpFixes: 1, fixDensity: 0.6, samples: [] }],
  },
  coChanges: [
    { scope: "file", a: "apps/server/src/ws.ts", b: "packages/contracts/src/rpc.ts", coChangeCount: 18, commitsA: 21, commitsB: 30, confidence: 0.857, hiddenCoupling: true, samples: [{ sha: "b".repeat(40), subject: "feat: add rpc", date: "2026-11-18T00:00:00Z" }] },
    { scope: "workspace", a: W.server, b: W.web, coChangeCount: 6, commitsA: 20, commitsB: 8, confidence: 0.75, hiddenCoupling: true, samples: [] },
  ],
  orphans: findOrphanContracts(snapshot),
  layerViolations: layerViolations(snapshot),
  readingOrder: computeReadingOrder(snapshot),
});

const withInsights = (snapshot: Snapshot): Snapshot => {
  const out: Snapshot = { ...snapshot, insights: insightsFor(snapshot) };
  out.rules = synthesizeRules(out);
  out.contentHash = computeSnapshotContentHash(out);
  return out;
};

describe("orphan contracts", () => {
  it("flags unhandled and uncalled RPCs, unhandled IPC and MCP, and skips main→renderer pushes", () => {
    const orphans = findOrphanContracts(layered());
    expect(orphans.map((orphan) => `${orphan.reason} ${orphan.entity}`)).toEqual([
      "no-callers rpc:thread.export",
      "no-handler ipc-channel:app%3Aopen",
      "no-handler rpc:thread.ghost",
    ]);
    // MCP tools defined with a handler (definitions > 0) and HTTP routes with handlers are wired.
    expect(orphans.some((orphan) => orphan.kind === "mcp-tool" || orphan.kind === "http-route")).toBe(false);
  });

  it("treats one-sided external RPC scopes as external boundaries while still flagging dead methods", () => {
    const base = layered();
    const extWs = id("@x/ext-protocol");
    const daemonWs = id("@x/daemon");
    const extRpc = (method: string, handlers: number, callers: number): RefEntity =>
      ({ id: makeEntityId("rpc", method), kind: "rpc", name: method, method, transport: "effect-rpc", source: { path: "packages/ext-protocol/src/rpc.ts", line: 1 }, workspace: extWs, attributes: { definitions: 1, handlers, callers } }) as RefEntity;
    const rustRpc = (method: string, handlers: number, callers: number): RefEntity =>
      ({ id: makeEntityId("rpc", `Command.${method}`), kind: "rpc", name: `Command.${method}`, method, namespace: "Command", transport: "json", source: { path: "native/daemon/src/main.rs", line: 1 }, workspace: daemonWs, attributes: { definitions: 1, handlers, callers, framework: "serde", language: "rust", enum: "Command" } }) as RefEntity;
    const snapshot: Snapshot = {
      ...base,
      entities: [
        ...base.entities,
        // External bidirectional client/callback protocol (0 paired in-repo): active one-sided RPCs are not orphans.
        extRpc("ext/auth", 0, 1),
        extRpc("ext/logout", 0, 1),
        extRpc("ext/read_file", 2, 0),
        extRpc("ext/write_file", 2, 0),
        // Cross-language Rust command enum (0 callers in Rust): handled variants are not orphans, dead variant is.
        rustRpc("configure", 1, 0),
        rustRpc("shutdown", 1, 0),
        rustRpc("unused", 0, 0),
      ].sort((a, b) => (a.id < b.id ? -1 : 1)),
    };
    const orphans = findOrphanContracts(snapshot);
    expect(orphans.map((orphan) => `${orphan.reason} ${orphan.entity}`)).toEqual([
      "no-callers rpc:thread.export",
      "no-handler ipc-channel:app%3Aopen",
      "no-handler rpc:Command.unused",
      "no-handler rpc:thread.ghost",
    ]);
    const rules = synthesizeRules({ ...snapshot, insights: { ...insightsFor(snapshot), orphans } });
    // External client stubs (ext/auth, ext/logout) do not inflate unhandled RPC counts;
    // external callbacks and Rust daemon commands do not inflate uncalled RPC counts.
    expect(rules.find((rule) => rule.id === "contract/rpc-handled")?.statement).toContain("(9/11)");
    expect(rules.find((rule) => rule.id === "contract/rpc-called")?.statement).toContain("(4/5)");
  });

  it("treats FFI export transports as external boundaries even when some exports are paired", () => {
    const ffiWs = id("@x/ffi-native");
    const ffiRpc = (method: string, transport: string, handlers: number, callers: number): RefEntity =>
      ({ id: makeEntityId("rpc", method), kind: "rpc", name: method, method, transport, source: { path: "crates/acme-ffi/src/lib.rs", line: 1 }, workspace: ffiWs, attributes: { definitions: 1, handlers, callers, framework: transport, language: "rust" } }) as RefEntity;
    const internalRpc = (method: string, transport: string): RefEntity =>
      ({ id: makeEntityId("rpc", method), kind: "rpc", name: method, method, transport, source: { path: "packages/contracts/src/internal.ts", line: 1 }, workspace: W.contracts, attributes: { definitions: 1, handlers: 1, callers: 0 } }) as RefEntity;
    const ffiEntities = [
      ffiRpc("acme.uniffiShared", "uniffi", 1, 1),
      ffiRpc("acme.uniffiOnly", "uniffi", 1, 0),
      ffiRpc("acme.wasmShared", "wasm-bindgen", 1, 1),
      ffiRpc("acme.wasmOnly", "wasm-bindgen", 1, 0),
      ffiRpc("acme.nativeOnly", "c-abi", 1, 0),
      ffiRpc("acme.dead", "c-abi", 0, 0),
    ];
    const internalEntities = [internalRpc("acme.internalJson", "json-rpc"), internalRpc("acme.internalWs", "ws")];
    const snapshot = buildSnapshot({ entities: [...ffiEntities, ...internalEntities].sort((a, b) => (a.id < b.id ? -1 : 1)) });
    const ffiIds = new Set(ffiEntities.map((entity) => entity.id));
    const orphans = findOrphanContracts(snapshot);
    expect(orphans.filter((orphan) => orphan.reason === "no-callers" && ffiIds.has(orphan.entity))).toEqual([]);
    expect(orphans.filter((orphan) => orphan.reason === "no-callers").map((orphan) => orphan.entity)).toEqual([
      makeEntityId("rpc", "acme.internalJson"),
      makeEntityId("rpc", "acme.internalWs"),
    ]);
    expect(orphans.some((orphan) => orphan.reason === "no-handler" && orphan.entity === makeEntityId("rpc", "acme.dead"))).toBe(true);

    const uncalledFindings = synthesizeFindings(snapshot).filter((finding) => finding.check === "contract/uncalled-handler").map((finding) => finding.entity);
    expect(uncalledFindings).toEqual(expect.arrayContaining([makeEntityId("rpc", "acme.internalJson"), makeEntityId("rpc", "acme.internalWs")]));
    for (const entityId of ffiIds) expect(uncalledFindings).not.toContain(entityId);
  });
});

describe("layer violations", () => {
  it("reports workspaces-view edges that point up the stack", () => {
    expect(layerViolations(layered())).toEqual([{ edge: makeEdgeId(W.shared, "imports", W.web), from: W.shared, to: W.web, fromRole: "library", toRole: "web" }]);
  });

  it("evaluates dual Cargo lib+bin crates at their library dependency layer without changing their role", () => {
    const targetId = id("@x/acme-tool");
    const target = (role: Workspace["role"], cargoLib: string | undefined): Workspace => ({
      ...workspace(targetId, "crates/acme-tool", role, ["rust"], []),
      manifest: { path: "crates/acme-tool/Cargo.toml" },
      ...(cargoLib ? { libraryEntrypoint: { path: cargoLib, symbol: "acme_tool" } } : {}),
    });
    const caseSnapshot = (fromRole: Workspace["role"], to: Workspace): Snapshot => {
      const fromId = id(`@x/${fromRole}-importer`);
      const from = workspace(fromId, `packages/${fromRole}-importer`, fromRole, ["rust"], []);
      const edge: GraphEdge = { id: makeEdgeId(fromId, "imports", to.id), from: fromId, to: to.id, kind: "imports" };
      return buildSnapshot({
        workspaces: [from, to],
        graph: {
          nodes: [from, to].map((item) => ({ id: item.id, kind: "workspace" as const, label: item.name, workspace: item.id, role: item.role })),
          edges: [edge],
          views: [],
        },
        entities: [],
        flows: [],
        docs: [],
        diagnostics: [],
      });
    };

    expect(layerViolations(caseSnapshot("library", target("cli", "crates/acme-tool/src/lib.rs")))).toEqual([]);
    expect(layerViolations(caseSnapshot("adapter", target("app", "crates/acme-tool/custom/library.rs")))).toEqual([]);
    expect(layerViolations(caseSnapshot("contracts", target("app", "crates/acme-tool/src/lib.rs")))).toEqual([
      { edge: makeEdgeId(id("@x/contracts-importer"), "imports", targetId), from: id("@x/contracts-importer"), to: targetId, fromRole: "contracts", toRole: "app" },
    ]);
    expect(layerViolations(caseSnapshot("library", target("cli", undefined)))).toEqual([
      { edge: makeEdgeId(id("@x/library-importer"), "imports", targetId), from: id("@x/library-importer"), to: targetId, fromRole: "library", toRole: "cli" },
    ]);

    const jsApp = workspace(targetId, "apps/acme-web", "app", ["node"], []);
    expect(layerViolations(caseSnapshot("library", jsApp))).toEqual([
      { edge: makeEdgeId(id("@x/library-importer"), "imports", targetId), from: id("@x/library-importer"), to: targetId, fromRole: "library", toRole: "app" },
    ]);
  });

  it("evaluates uncollapsed workspace edges so family collapsing does not invent upward edges", () => {
    const base = layered();
    const defs = id("@x/storage-definitions");
    const family = makeEntityId("family", "storage");
    const validEdge: GraphEdge = { id: makeEdgeId(W.shared, "imports", defs), from: W.shared, to: defs, kind: "imports" };
    // Collapsed view edge mimics graph.ts folding `storage-definitions` (contracts) into `family:storage` (adapter).
    const collapsedEdge: GraphEdge = { id: makeEdgeId(W.shared, "imports", family), from: W.shared, to: family, kind: "imports" };
    const snapshot: Snapshot = {
      ...base,
      workspaces: [...base.workspaces, workspace(defs, "packages/storage-definitions", "contracts", ["node"], [])],
      graph: {
        nodes: [...base.graph.nodes, { id: defs, kind: "workspace", label: "@x/storage-definitions", workspace: defs, role: "contracts", parent: family }],
        edges: [...base.graph.edges, validEdge, collapsedEdge],
        views: base.graph.views.map((view) => ({ ...view, edges: [...view.edges, collapsedEdge.id] })),
      },
    };
    expect(layerViolations(snapshot)).toEqual([{ edge: makeEdgeId(W.shared, "imports", W.web), from: W.shared, to: W.web, fromRole: "library", toRole: "web" }]);
    const rules = synthesizeRules({ ...snapshot, insights: insightsFor(snapshot) });
    expect(rules.find((rule) => rule.id === "boundary/layer-stack")?.statement).toContain("5 of 6 layered workspace edges");
  });
});

describe("reading order", () => {
  it("tours contracts → core (server + hubs) → apps → adapters, citing key flows", () => {
    const steps = computeReadingOrder(layered());
    expect(steps.map((step) => [step.order, step.kind])).toEqual([
      [1, "contracts"],
      [2, "core"],
      [3, "apps"],
      [4, "adapters"],
    ]);
    expect(steps[0]?.workspaces).toEqual([W.contracts]);
    // The node server app receives the RPC edge, so it is core rather than an app; tooling is never cited.
    expect(steps[1]?.workspaces[0]).toBe(W.server);
    expect(steps[1]?.workspaces).toContain(W.shared);
    expect([...(steps[2]?.workspaces ?? [])].sort()).toEqual([W.desktop, W.web].sort());
    expect([...(steps[3]?.workspaces ?? [])].sort()).toEqual([W.gcs, W.s3].sort());
    expect(steps[1]?.flows).toEqual([makeEntityId("flow", "create"), makeEntityId("flow", "menu")]);
    expect(steps.flatMap((step) => step.workspaces)).not.toContain(W.tooling);
    expect(computeReadingOrder(layered())).toEqual(steps);
  });
});

describe("blast radius", () => {
  it("reaches direct and transitive dependents of a workspace, with apps and contracts", () => {
    const radius = computeBlastRadius(layered(), W.shared);
    expect(radius.owners).toEqual([W.shared]);
    expect(radius.direct).toEqual([W.desktop, W.server, W.tooling, W.web].sort());
    expect(radius.transitive).toEqual([]);
    expect(radius.apps).toEqual([W.desktop, W.server, W.web].sort());
    expect(radius.runtimes).toEqual(["browser", "electron-main", "node"]);
    const contracts = computeBlastRadius(layered(), W.contracts);
    expect(contracts.direct).toHaveLength(6);
    expect(contracts.contracts.rpc).toBe(6);
  });

  it("follows usages, protocol edges, and shape references for entities", () => {
    const radius = computeBlastRadius(layered(), makeEntityId("rpc", "thread.create"));
    expect(radius.owners).toEqual([W.contracts]);
    expect(radius.direct).toEqual([W.server, W.web].sort());
    // The web app's dependents include `shared` through its upward import, and `scripts` through `shared`.
    expect(radius.transitive).toEqual([W.desktop, W.shared, W.tooling].sort());
    expect(radius.contracts).toEqual({ rpc: 1, http: 0, ipc: 0, mcp: 0, cli: 0 });
    // A schema reaches the RPCs whose shapes reference it.
    const schema = computeBlastRadius(layered(), makeEntityId("schema", "Thread"));
    expect(schema.contracts.rpc).toBe(1);
    expect(schema.direct).toEqual([W.server, W.web].sort());
    // Several targets at once (a reference page).
    expect(computeBlastRadius(layered(), [makeEntityId("rpc", "thread.create"), makeEntityId("rpc", "thread.delete")]).direct).toEqual([W.desktop, W.server, W.web].sort());
    expect(() => computeBlastRadius(layered(), "workspace:nope")).toThrow(/Unknown/);
  });
});

describe("rule synthesis", () => {
  const snapshot = withInsights(layered());
  const rules = snapshot.rules ?? [];
  const byId = new Map(rules.map((rule) => [rule.id, rule]));

  it("emits factual rules with ratios and citations in every category", () => {
    expect([...new Set(rules.map((rule) => rule.category))]).toEqual(["boundary", "contract", "co-change", "hotspot"]);
    expect(byId.get("boundary/leaf-x-contracts")?.statement).toBe("`@x/contracts` must not import apps, adapters, or libraries: 6 workspaces depend on it, and it imports no other workspace.");
    expect(byId.get("boundary/layer-stack")).toMatchObject({ severity: "error", evidenceCount: 5 });
    expect(byId.get("boundary/layer-stack")?.statement).toContain("4 of 5 layered workspace edges (80%) comply");
    expect(byId.get("contract/rpc-handled")?.statement).toBe("83.3% of RPCs (5/6) are paired with handlers — do not leave new RPCs unhandled; 1 current orphan listed below.");
    expect(byId.get("contract/rpc-handled")?.evidence[0]).toMatchObject({ entity: makeEntityId("rpc", "thread.ghost"), path: "packages/contracts/src/rpc.ts", line: 1 });
    expect(byId.get("co-change/apps-server-src-ws-ts--packages-contracts-src-rpc-ts")).toMatchObject({
      severity: "warning",
      statement: "When modifying `apps/server/src/ws.ts`, also inspect/update `packages/contracts/src/rpc.ts` — co-changed in 18/21 commits (85.7%).",
    });
    expect(byId.get("hotspot/apps-server-src-handlers-ts")?.statement).toBe("`apps/server/src/handlers.ts` absorbed 7 bug fixes and 1 revert recently — verify edge cases and run targeted tests before editing.");
    for (const rule of rules) {
      expect(rule.confidence).toBeGreaterThanOrEqual(0);
      expect(rule.confidence).toBeLessThanOrEqual(1);
      expect(rule.evidence.length).toBeLessThanOrEqual(10);
    }
    expect(synthesizeRules(snapshot)).toEqual(rules);
  });

  it("adds docs-hygiene rules for broken links and stale guides", () => {
    const base = buildSnapshot();
    const docs = [
      { ...base.docs[0]!, links: [{ target: "./missing.md", line: 3, broken: true }, { target: "./ok.md", line: 4 }], status: "broken" as const },
      { ...base.docs[0]!, id: makeEntityId("doc", "docs/guide.md"), path: "docs/guide.md", status: "stale" as const },
    ];
    const rules = synthesizeRules({ ...base, docs });
    expect(rules.find((rule) => rule.id === "docs-hygiene/broken-links")?.statement).toBe("Fix 1 broken link in 1 guide and check links when moving files: 66.7% of 3 doc links resolve.");
    expect(rules.find((rule) => rule.id === "docs-hygiene/stale-guides")?.evidence[0]).toMatchObject({ path: "docs/guide.md", line: 8 });
  });

  it("formats ratios the way the rules quote them", () => {
    expect([formatPercent(18 / 21), formatPercent(0.982), formatPercent(1), formatPercent(0.05)]).toEqual(["85.7%", "98.2%", "100%", "5%"]);
  });
});

describe("snapshot validation of the additive fields", () => {
  it("accepts snapshots with insights, rules, and visual flows, and keeps older snapshots valid", () => {
    const old = buildSnapshot();
    expect(validateSnapshot(old).errors).toEqual([]);
    expect(old.insights).toBeUndefined();
    const snapshot = withInsights(layered());
    snapshot.workspaces = snapshot.workspaces.map((item) => item.id === W.server
      ? { ...item, manifest: { path: "crates/acme-server/Cargo.toml" }, libraryEntrypoint: { path: "crates/acme-server/src/lib.rs", symbol: "acme_server" } }
      : item);
    snapshot.visualFlows = [{ id: "onboarding", title: "Onboarding", source: "static", steps: [{ id: "home", title: "Home", route: "/", linkedEntity: makeEntityId("rpc", "thread.create"), images: { light: { path: "onboarding/home.light.0123456789ab.png", hash: "0123456789abcdef0123456789abcdef", width: 2560, height: 1600 } } }] }];
    snapshot.contentHash = computeSnapshotContentHash(snapshot);
    expect(validateSnapshot(snapshot).errors).toEqual([]);
  });

  it("rejects dangling references, out-of-range ratios, and duplicate IDs", () => {
    const snapshot = withInsights(layered());
    const broken: Snapshot = {
      ...snapshot,
      insights: { ...(snapshot.insights as Insights), orphans: [{ entity: "rpc:missing", kind: "rpc", reason: "no-handler", handlers: 0, callers: 0 }], coChanges: [{ ...(snapshot.insights as Insights).coChanges[0]!, confidence: 1.5 }] },
      rules: [...(snapshot.rules ?? []), (snapshot.rules ?? [])[0]!],
      visualFlows: [{ id: "a", title: "A", source: "capture", steps: [{ id: "s", title: "S", linkedEntity: "route:/nope", images: {} }] }],
    };
    const errors = validateSnapshot(broken, { verifyHash: false });
    expect(errors.ok).toBe(false);
    const paths = errors.ok ? [] : errors.errors.map((error) => `${error.code} ${error.path}`);
    expect(paths).toContain("invalid-value $.insights.coChanges[0].confidence");
    const semantic = validateSnapshot({ ...broken, insights: { ...(broken.insights as Insights), coChanges: [] } }, { verifyHash: false });
    const semanticPaths = semantic.ok ? [] : semantic.errors.map((error) => `${error.code} ${error.path}`);
    expect(semanticPaths).toEqual(expect.arrayContaining(["dangling-reference $.insights.orphans[0].entity", `duplicate-id $.rules[${(snapshot.rules ?? []).length}].id`, "dangling-reference $.visualFlows[0].steps[0].linkedEntity"]));
  });
});
