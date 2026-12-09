import { canonicalStringify, computeShapeHash, makeEntityId, type CommitInfo, type Feature, type FeatureFlag, type FeatureVisualRef, type Flow, type History, type Id, type RefEntity, type StateMachine, type VisualFlow, type Workspace } from "@everdoc/ir";
import { resolveConfig } from "@everdoc/sdk";
import { describe, expect, it } from "vitest";
import { buildFeatureChangelog, isoWeek, isSemverTag } from "../src/changelog.js";
import { buildFeatures, linkFeatureVisuals, normalizeFeatureFlagStem, singularizeDomainStem } from "../src/features.js";
import type { BuiltGraph, ResolvedLink } from "../src/graph.js";

const ws = {
  web: makeEntityId("workspace", "@acme/web"),
  server: makeEntityId("workspace", "@acme/server"),
  vcs: makeEntityId("workspace", "@acme/vcs"),
};
const workspaces: Workspace[] = [
  { id: ws.web, name: "@acme/web", path: "apps/web", role: "web", runtimes: ["browser"], dependencies: [], entrypoints: [], manifest: { path: "apps/web/package.json" } },
  { id: ws.server, name: "@acme/server", path: "apps/server", role: "server", runtimes: ["node"], dependencies: [], entrypoints: [], manifest: { path: "apps/server/package.json" } },
  { id: ws.vcs, name: "@acme/vcs", path: "packages/vcs", role: "library", runtimes: ["node"], dependencies: [], entrypoints: [], manifest: { path: "packages/vcs/package.json" } },
];
const config = resolveConfig({ repo: { url: "https://github.com/acme/widgets" } });
const src = (path: string, line = 1) => ({ path, line });
const shape = { kind: "object" as const, fields: [] };

function rpc(method: string, path: string, workspace?: Id): RefEntity {
  return { id: makeEntityId("rpc", method), kind: "rpc", name: method, method, namespace: method.split(".")[0], source: src(path, 3), ...(workspace ? { workspace } : {}) };
}
function http(method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE" | "HEAD" | "OPTIONS" | "ANY", path: string, file: string, workspace?: Id): RefEntity {
  return { id: makeEntityId("http-route", method, path), kind: "http-route", name: `${method} ${path}`, method, path, source: src(file, 4), ...(workspace ? { workspace } : {}) };
}
function table(name: string, file: string, workspace?: Id): RefEntity {
  return { id: makeEntityId("schema", "db-table", name), kind: "schema", name, source: src(file, 2), shape, shapeHash: computeShapeHash(shape), tags: ["database", "db-table"], ...(workspace ? { workspace } : {}) };
}
function schema(name: string, file: string, workspace?: Id): RefEntity {
  return { id: makeEntityId("schema", name), kind: "schema", name, source: src(file, 2), shape, shapeHash: computeShapeHash(shape), ...(workspace ? { workspace } : {}) };
}

function harness(entities: RefEntity[], links: ResolvedLink[], stateMachines: StateMachine[], flows: Flow[], docs: any[] = [], files: string[] = [], imports: { from: string; to: string; line: number }[] = [], featureFlags: FeatureFlag[] = [], moduleKey: (path: string) => string = (path) => path) {
  const moduleIds = new Map<string, Id>();
  for (const path of new Set([...entities.map((entity) => entity.source.path), ...links.map((link) => link.source.path), ...stateMachines.map((machine) => machine.source.path)])) moduleIds.set(path, `module:${moduleKey(path)}` as Id);
  const graph = {
    nodes: [...moduleIds].map(([path, id]) => ({ id, kind: "module" as const, label: path, source: src(path) })),
    nodes_: new Map([...moduleIds].map(([path, id]) => [id, { id, kind: "module" as const, label: path, source: src(path) }])),
    edges: [],
    views: [],
    moduleNodeOf: (path: string) => moduleIds.get(path),
  } as unknown as BuiltGraph;
  const workspaceOf = (path: string) => workspaces.find((workspace) => path === workspace.path || path.startsWith(`${workspace.path}/`));
  return buildFeatures({ config, workspaces, entities, links, imports, graph, flows, stateMachines, featureFlags, docs, files, workspaceOf });
}

function link(entity: Id, role: ResolvedLink["role"], path: string): ResolvedLink {
  return { entity, kind: "rpc", role, source: src(path, 5) };
}

function productFixture() {
  const rpcEntity = rpc("workflows.create", "packages/contracts/src/workflows.ts");
  const httpEntity = http("GET", "/api/workflows/:id", "apps/server/src/workflows/http.ts", ws.server);
  const runs = table("workflow_runs", "apps/server/src/workflows/db.ts", ws.server);
  const steps = table("workflow_steps", "apps/server/src/workflows/db.ts", ws.server);
  const payload = schema("WorkflowPayload", "packages/contracts/src/workflows.ts");
  const entities = [rpcEntity, httpEntity, runs, steps, payload];
  const links = [
    link(rpcEntity.id, "define", "packages/contracts/src/workflows.ts"),
    link(rpcEntity.id, "handle", "apps/server/src/workflows/handlers.ts"),
    link(rpcEntity.id, "call", "apps/web/src/workflows/client.ts"),
    link(httpEntity.id, "handle", "apps/server/src/workflows/http.ts"),
    link(runs.id, "write", "apps/server/src/workflows/handlers.ts"),
    link(steps.id, "write", "apps/server/src/workflows/handlers.ts"),
  ];
  const machine: StateMachine = {
    id: makeEntityId("state-machine", "workflow-run", "apps/server/src/workflows/machine.ts"),
    name: "workflow-run",
    source: src("apps/server/src/workflows/machine.ts"),
    workspace: ws.server,
    states: ["queued", "running", "done"],
    initialStates: ["queued"],
    transitions: [{ from: "queued", to: "running", event: "start", source: src("apps/server/src/workflows/machine.ts", 8) }],
  };
  const flow: Flow = { id: makeEntityId("flow", "run-workflow"), title: "Run workflow", pinned: false, trigger: { kind: "rpc", label: "Create", entity: rpcEntity.id }, steps: [{ id: makeEntityId("step", "run-workflow", 1), title: "Create", from: "module:apps/web/src/workflows/client.ts" as Id, to: "module:apps/server/src/workflows/handlers.ts" as Id, entity: rpcEntity.id }] };
  const docs = [{ id: makeEntityId("doc", "docs/workflows.md"), path: "docs/workflows.md", title: "Workflows", headings: [], links: [], mentions: [{ entity: rpcEntity.id, text: "workflows.create", line: 3 }], drift: [], hash: "x" }];
  return { entities, links, machine, flow, docs, rpcEntity, httpEntity, runs, steps };
}

describe("buildFeatures", () => {
  it("assembles a vertical cross-workspace feature from RPC, HTTP, tables, state machine, flow, and docs", () => {
    const fixture = productFixture();
    const result = harness(fixture.entities, fixture.links, [fixture.machine], [fixture.flow], fixture.docs);
    const feature = result.features.find((candidate) => candidate.slug === "workflow");
    expect(feature).toBeDefined();
    expect(feature?.entities).toEqual(expect.arrayContaining([fixture.rpcEntity.id, fixture.httpEntity.id, fixture.runs.id, fixture.steps.id]));
    expect(feature?.tables).toEqual(expect.arrayContaining([fixture.runs.id, fixture.steps.id]));
    expect(feature?.stateMachines).toEqual([fixture.machine.id]);
    expect(feature?.flows).toEqual([fixture.flow.id]);
    expect(feature?.docs).toEqual(fixture.docs.map((doc) => doc.id));
    expect(feature?.workspaces).toEqual(expect.arrayContaining([ws.web, ws.server]));
    expect(feature?.summary).toContain("lifecycle");
  });

  it("does not merge disconnected same-name workflow homonyms across packages", () => {
    const fixture = productFixture();
    const foreignRpc = rpc("workflows.list", "packages/vcs/src/workflows/api.ts", ws.vcs);
    const foreignHttp = http("GET", "/vcs/workflows", "packages/vcs/src/workflows/http.ts", ws.vcs);
    const entities = [...fixture.entities, foreignRpc, foreignHttp];
    const links = [...fixture.links, link(foreignRpc.id, "define", "packages/vcs/src/workflows/api.ts"), link(foreignHttp.id, "handle", "packages/vcs/src/workflows/http.ts")];
    const result = harness(entities, links, [fixture.machine], [fixture.flow], fixture.docs);
    const product = result.features.find((feature) => feature.entities.includes(fixture.rpcEntity.id));
    const foreign = result.features.find((feature) => feature.entities.includes(foreignRpc.id));
    expect(product).toBeDefined();
    expect(foreign).toBeDefined();
    expect(product?.id).not.toBe(foreign?.id);
    expect(product?.entities).not.toContain(foreignRpc.id);
    expect(foreign?.entities).not.toContain(fixture.rpcEntity.id);
    expect(foreign?.workspaces).toEqual([ws.vcs]);
  });

  it("aliases graph-connected domain stems without merging clear unrelated neighbors", () => {
    const linkRpc = rpc("peerLinks.link", "packages/contracts/src/peerLinks.ts");
    const unlinkRpc = rpc("peerLinks.unlink", "packages/contracts/src/peerLinks.ts");
    const peerHttp = http("POST", "/api/peer/:id", "apps/server/src/peer/http.ts", ws.server);
    const linkedRoute: RefEntity = { id: makeEntityId("route", "/linked"), kind: "route", name: "/linked", path: "/linked", source: src("apps/web/src/routes/linked.tsx", 2), workspace: ws.web };
    const entities = [linkRpc, unlinkRpc, peerHttp, linkedRoute];
    const links = [
      link(linkRpc.id, "define", "packages/contracts/src/peerLinks.ts"),
      link(unlinkRpc.id, "define", "packages/contracts/src/peerLinks.ts"),
      link(linkRpc.id, "handle", "apps/server/src/peer/service.ts"),
      link(unlinkRpc.id, "handle", "apps/server/src/peer/service.ts"),
      link(peerHttp.id, "handle", "apps/server/src/peer/service.ts"),
      link(linkRpc.id, "call", "apps/web/src/routes/linked.tsx"),
      link(unlinkRpc.id, "call", "apps/web/src/routes/linked.tsx"),
      link(linkedRoute.id, "define", "apps/web/src/routes/linked.tsx"),
    ];
    const result = harness(entities, links, [], []);
    const feature = result.features.find((candidate) => candidate.entities.includes(linkRpc.id));
    expect(feature).toBeDefined();
    expect(feature?.entities).toEqual(expect.arrayContaining([linkRpc.id, unlinkRpc.id, peerHttp.id, linkedRoute.id]));
    expect(feature?.slug).toMatch(/^peer/);
  });

  it("does not absorb a foreign protocol surface through import-only service dependencies", () => {
    const fixture = productFixture();
    const foreignHttp = http("GET", "/api/auth/session", "packages/contracts/src/environmentHttp.ts", ws.server);
    const entities = [...fixture.entities, foreignHttp];
    const links = [...fixture.links, link(foreignHttp.id, "define", "packages/contracts/src/environmentHttp.ts"), link(foreignHttp.id, "handle", "apps/server/src/auth/http.ts")];
    const result = harness(entities, links, [fixture.machine], [fixture.flow], fixture.docs, [], [{ from: "apps/server/src/auth/http.ts", to: "apps/server/src/workflows/handlers.ts", line: 1 }]);
    const feature = result.features.find((candidate) => candidate.entities.includes(fixture.rpcEntity.id));
    expect(feature).toBeDefined();
    expect(feature?.entities).not.toContain(foreignHttp.id);
  });

  it("unifies same-stem protocol and database slices across workspaces", () => {
    const rpcEntity = rpc("orchestration.start", "packages/contracts/src/orchestration.ts");
    const events = table("orchestration_events", "apps/server/src/persistence/Migrations/001_OrchestrationEvents.ts", ws.server);
    const receipts = table("orchestration_receipts", "apps/server/src/persistence/Migrations/002_OrchestrationReceipts.ts", ws.server);
    const entities = [rpcEntity, events, receipts];
    const links = [
      link(rpcEntity.id, "define", "packages/contracts/src/orchestration.ts"),
      link(rpcEntity.id, "call", "packages/client-runtime/src/state/orchestration.ts"),
      link(events.id, "write", "apps/server/src/orchestration/store.ts"),
      link(receipts.id, "write", "apps/server/src/orchestration/store.ts"),
    ];
    const result = harness(entities, links, [], [], [], [], [{ from: "apps/server/src/orchestration/store.ts", to: "packages/contracts/src/orchestration.ts", line: 1 }]);
    const matching = result.features.filter((feature) => feature.entities.includes(rpcEntity.id) || feature.entities.includes(events.id));
    expect(matching).toHaveLength(1);
    expect(matching[0]?.entities).toEqual(expect.arrayContaining([rpcEntity.id, events.id, receipts.id]));
    expect(matching[0]?.slug).toBe("orchestration");
  });

  it("does not attach widely shared database tables through one incidental feature access", () => {
    const fixture = productFixture();
    const globalTable = table("projection_projects", "apps/server/src/persistence/Migrations/005_Projections.ts", ws.server);
    const privateTable = table("notification_preferences", "apps/server/src/persistence/Migrations/006_Notifications.ts", ws.server);
    const entities = [...fixture.entities, globalTable, privateTable];
    const links = [
      ...fixture.links,
      link(globalTable.id, "define", "apps/server/src/persistence/Migrations/005_Projections.ts"),
      link(globalTable.id, "read", "apps/server/src/workflows/handlers.ts"),
      link(globalTable.id, "read", "apps/server/src/projects/store.ts"),
      link(globalTable.id, "read", "apps/server/src/serverSettings.ts"),
      link(globalTable.id, "write", "apps/server/src/orchestration/projectStore.ts"),
      link(privateTable.id, "define", "apps/server/src/persistence/Migrations/006_Notifications.ts"),
      link(privateTable.id, "write", "apps/server/src/workflows/handlers.ts"),
    ];
    const result = harness(entities, links, [fixture.machine], [fixture.flow], fixture.docs);
    const feature = result.features.find((candidate) => candidate.entities.includes(fixture.rpcEntity.id));
    expect(feature?.tables).toEqual(expect.arrayContaining([fixture.runs.id, fixture.steps.id, privateTable.id]));
    expect(feature?.tables).not.toContain(globalTable.id);
  });

  it("attributes implementation-only files inside a feature directory to that feature", () => {
    const fixture = productFixture();
    const implementationFile = "apps/server/src/workflows/service.ts";
    const result = harness(fixture.entities, fixture.links, [fixture.machine], [fixture.flow], fixture.docs, [
      implementationFile,
      "apps/server/src/workflows/handlers.ts",
    ]);
    const feature = result.features.find((candidate) => candidate.entities.includes(fixture.rpcEntity.id))!;
    const history: History = { releases: [], commits: [{ sha: "c".repeat(40), subject: "fix: workflow service edge case", date: "2026-01-05T00:00:00Z", type: "fix" as const }] };
    const assembled = buildFeatureChangelog({ history, features: [feature], files: result.files, changeLog: [{ sha: "c".repeat(40), subject: "fix: workflow service edge case", date: "2026-01-05T00:00:00Z", body: "", files: [implementationFile] }] });
    expect(assembled.commits[0]?.features).toEqual([feature.id]);
    expect(assembled.changelog[0]?.groups[0]?.slug).toBe("workflow");
    expect(assembled.changelog[0]?.platform ?? []).toEqual([]);
  });

  it("never seeds features from action verbs and extracts snake_case domain stems", () => {
    const mcp = (name: string, file: string): RefEntity => ({ id: makeEntityId("mcp-tool", name), kind: "mcp-tool", name, source: src(file, 2), input: shape, output: shape });
    const entities = [
      mcp("get_feature", "packages/contracts/src/mcp.ts"),
      mcp("list_features", "packages/contracts/src/mcp.ts"),
      mcp("get_changelog", "packages/contracts/src/mcp.ts"),
      mcp("orders_create_draft", "apps/server/src/mcp/orders.ts"),
      mcp("orders_cancel_draft", "apps/server/src/mcp/orders.ts"),
      mcp("orders_list_open", "apps/server/src/mcp/orders.ts"),
    ];
    const links = entities.flatMap((entity) => [link(entity.id, "define", entity.source.path), link(entity.id, "handle", entity.kind === "mcp-tool" && entity.name.startsWith("orders_") ? "apps/server/src/mcp/orders.ts" : entity.source.path)]);
    const result = harness(entities, links, [], []);
    const slugs = result.features.map((feature) => feature.slug);
    expect(slugs).not.toContain("get");
    expect(slugs).not.toContain("list");
    const orderEntities = entities.filter((entity) => entity.name.startsWith("orders_")).map((entity) => entity.id);
    const ordersFeature = result.features.find((feature) => orderEntities.some((id) => feature.entities.includes(id)));
    expect(ordersFeature).toBeDefined();
    expect(ordersFeature?.entities).toEqual(expect.arrayContaining(orderEntities));
  });

  it("keeps homonym feature ids stable when unrelated routes are added", () => {
    const fixture = productFixture();
    const foreignRpc = rpc("workflows.list", "packages/vcs/src/workflows/api.ts", ws.vcs);
    const foreignHttp = http("GET", "/vcs/workflows", "packages/vcs/src/workflows/http.ts", ws.vcs);
    const baseEntities = [...fixture.entities, foreignRpc, foreignHttp];
    const baseLinks = [...fixture.links, link(foreignRpc.id, "define", "packages/vcs/src/workflows/api.ts"), link(foreignHttp.id, "handle", "packages/vcs/src/workflows/http.ts")];
    const buildWith = (extraRoutes: RefEntity[]) => harness([...baseEntities, ...extraRoutes], baseLinks, [fixture.machine], [fixture.flow], fixture.docs).features;
    const routeA: RefEntity = { id: makeEntityId("route", "/alpha"), kind: "route", name: "/alpha", path: "/alpha", source: src("apps/web/src/routes/alpha.tsx", 1), workspace: ws.web };
    const routeB: RefEntity = { id: makeEntityId("route", "/beta"), kind: "route", name: "/beta", path: "/beta", source: src("apps/web/src/routes/beta.tsx", 1), workspace: ws.web };
    const before = buildWith([]);
    const after = buildWith([routeA, routeB]);
    const idOf = (features: typeof before, entity: string) => features.find((feature) => feature.entities.includes(entity))?.id;
    expect(idOf(before, fixture.rpcEntity.id)).toBeDefined();
    expect(idOf(before, fixture.rpcEntity.id)).toBe(idOf(after, fixture.rpcEntity.id));
    expect(idOf(before, foreignRpc.id)).toBe(idOf(after, foreignRpc.id));
    expect(idOf(after, fixture.rpcEntity.id)).not.toBe(idOf(after, foreignRpc.id));
  });

  it("does not leak entrypoint env vars onto unrelated features", () => {
    const fixture = productFixture();
    const envVar = (name: string): RefEntity => ({ id: makeEntityId("env-var", name), kind: "env-var", name, source: src("apps/server/src/env.ts", 1), workspace: ws.server });
    const port = envVar("PORT");
    const logLevel = envVar("LOG_LEVEL");
    const billingRpc = rpc("billing.charge", "packages/contracts/src/billing.ts");
    const entities = [...fixture.entities, port, logLevel, billingRpc];
    const links = [
      ...fixture.links,
      link(billingRpc.id, "define", "packages/contracts/src/billing.ts"),
      link(billingRpc.id, "handle", "apps/server/src/billing/handlers.ts"),
      link(port.id, "read", "apps/server/src/main.ts"),
      link(logLevel.id, "read", "apps/server/src/main.ts"),
    ];
    const result = harness(entities, links, [fixture.machine], [fixture.flow], fixture.docs);
    for (const feature of result.features) {
      expect(feature.entities).not.toContain(port.id);
      expect(feature.entities).not.toContain(logLevel.id);
    }
  });

  it("matches features.exclude against both stem and disambiguated slug", () => {
    const fixture = productFixture();
    const foreignRpc = rpc("workflows.list", "packages/vcs/src/workflows/api.ts", ws.vcs);
    const foreignHttp = http("GET", "/vcs/workflows", "packages/vcs/src/workflows/http.ts", ws.vcs);
    const entities = [...fixture.entities, foreignRpc, foreignHttp];
    const links = [...fixture.links, link(foreignRpc.id, "define", "packages/vcs/src/workflows/api.ts"), link(foreignHttp.id, "handle", "packages/vcs/src/workflows/http.ts")];
    const baseConfig = config;
    const all = harness(entities, links, [fixture.machine], [fixture.flow], fixture.docs);
    const foreign = all.features.find((feature) => feature.entities.includes(foreignRpc.id));
    expect(foreign).toBeDefined();
    const excluded = resolveConfig({ repo: { url: "https://github.com/acme/widgets" }, features: { exclude: [foreign!.slug] } });
    void baseConfig;
    const moduleIds = new Map<string, Id>();
    for (const path of new Set([...entities.map((entity) => entity.source.path), ...links.map((entry) => entry.source.path)])) moduleIds.set(path, `module:${path}` as Id);
    const graph = {
      nodes: [...moduleIds].map(([path, id]) => ({ id, kind: "module" as const, label: path, source: src(path) })),
      nodes_: new Map([...moduleIds].map(([path, id]) => [id, { id, kind: "module" as const, label: path, source: src(path) }])),
      edges: [],
      views: [],
      moduleNodeOf: (path: string) => moduleIds.get(path),
    } as unknown as BuiltGraph;
    const workspaceOf = (path: string) => workspaces.find((workspace) => path === workspace.path || path.startsWith(`${workspace.path}/`));
    const filtered = buildFeatures({ config: excluded, workspaces, entities, links, imports: [], graph, flows: [fixture.flow], stateMachines: [fixture.machine], docs: fixture.docs, workspaceOf });
    expect(filtered.features.some((feature) => feature.slug === foreign!.slug)).toBe(false);
    expect(filtered.features.some((feature) => feature.entities.includes(fixture.rpcEntity.id))).toBe(true);
  });



  it("confines a flag to its own feature when features share coarse routes and api modules", () => {
    const workflowRpc = rpc("workflows.create", "packages/contracts/src/workflows.ts");
    const billingRpc = rpc("billing.create", "packages/contracts/src/billing.ts");
    const projectRpc = rpc("projects.create", "packages/contracts/src/projects.ts");
    const entities = [workflowRpc, billingRpc, projectRpc];
    const links = [
      link(workflowRpc.id, "define", "packages/contracts/src/workflows.ts"),
      link(workflowRpc.id, "handle", "apps/server/src/workflows/handler.ts"),
      link(workflowRpc.id, "call", "apps/web/src/api/workflows/client.ts"),
      link(billingRpc.id, "define", "packages/contracts/src/billing.ts"),
      link(billingRpc.id, "handle", "apps/server/src/billing/handler.ts"),
      link(billingRpc.id, "call", "apps/web/src/api/billing/client.ts"),
      link(projectRpc.id, "define", "packages/contracts/src/projects.ts"),
      link(projectRpc.id, "handle", "apps/server/src/projects/handler.ts"),
      link(projectRpc.id, "call", "apps/web/src/api/projects/client.ts"),
    ];
    const imports = [
      { from: "apps/web/src/api/workflows/client.ts", to: "apps/web/src/routes/index.ts", line: 1 },
      { from: "apps/web/src/api/billing/client.ts", to: "apps/web/src/routes/index.ts", line: 2 },
      { from: "apps/web/src/api/projects/client.ts", to: "apps/web/src/routes/index.ts", line: 3 },
    ];
    const flag: FeatureFlag = {
      id: makeEntityId("feature-flag", "workflowsEnabled"),
      key: "workflowsEnabled",
      kind: "setting",
      source: { path: "packages/contracts/src/settings.ts", line: 3 },
      gates: [
        { path: "apps/web/src/api/workflows/client.ts", line: 8 },
        { path: "apps/server/src/workflows/handler.ts", line: 12 },
      ],
    };
    const moduleKey = (path: string) => path.startsWith("apps/web/src/api/") ? "apps/web/src/api" : path.startsWith("apps/web/src/routes/") ? "apps/web/src/routes" : path;
    const result = harness(entities, links, [], [], [], [], imports, [flag], moduleKey);
    const flagsOf = (slug: string) => result.features.find((feature) => feature.slug === slug)?.flags ?? [];
    expect(result.features.map((feature) => feature.slug).sort()).toEqual(["billing", "project", "workflow"]);
    expect(flagsOf("workflow")).toEqual([flag.id]);
    expect(flagsOf("billing")).toEqual([]);
    expect(flagsOf("project")).toEqual([]);
  });

  it("does not attach a disconnected homonym flag by name alone", () => {
    const fixture = productFixture();
    const flag: FeatureFlag = {
      id: makeEntityId("feature-flag", "workflowEnabled"),
      key: "workflowEnabled",
      kind: "setting",
      source: { path: "packages/contracts/src/settings.ts", line: 3 },
      gates: [{ path: "apps/web/src/unrelated/view.ts", line: 8 }],
    };
    const result = harness(fixture.entities, fixture.links, [fixture.machine], [fixture.flow], fixture.docs, [], [], [flag]);
    const workflow = result.features.find((feature) => feature.slug === "workflow");
    expect(workflow).toBeDefined();
    expect(workflow?.flags ?? []).not.toContain(flag.id);
  });

  it("attaches a flag through concentrated runtime gates", () => {
    const fixture = productFixture();
    const flag: FeatureFlag = {
      id: makeEntityId("feature-flag", "acmeAutomation"),
      key: "acmeAutomation",
      kind: "setting",
      source: { path: "packages/contracts/src/settings.ts", line: 3 },
      gates: [
        { path: "apps/server/src/workflows/handlers.ts", line: 8 },
        { path: "apps/web/src/workflows/client.ts", line: 12 },
      ],
    };
    const result = harness(fixture.entities, fixture.links, [fixture.machine], [fixture.flow], fixture.docs, [], [], [flag]);
    const workflow = result.features.find((feature) => feature.slug === "workflow");
    expect(workflow?.flags).toEqual([flag.id]);
  });

  it("is deterministic for repeated canonical construction", () => {
    const fixture = productFixture();
    const a = harness(fixture.entities, fixture.links, [fixture.machine], [fixture.flow], fixture.docs).features;
    const b = harness([...fixture.entities].reverse(), [...fixture.links].reverse(), [fixture.machine], [fixture.flow], fixture.docs).features;
    expect(a).toEqual(b);
  });
});

function bareFeature(id: string): Feature {
  return { id: makeEntityId("feature", id), slug: id, title: id, seeds: [], workspaces: [], modules: [], entities: [], flows: [] };
}

describe("singularizeDomainStem", () => {
  it("never mangles invariant nouns or endings", () => {
    for (const word of ["status", "canvas", "redis", "series", "species", "kubernetes", "news", "alias", "basis", "lens", "postgres"]) {
      expect(singularizeDomainStem(word), word).toBe(word);
    }
  });
  it("singularizes ordinary plurals", () => {
    expect(singularizeDomainStem("reports")).toBe("report");
    expect(singularizeDomainStem("features")).toBe("feature");
    expect(singularizeDomainStem("companies")).toBe("company");
    expect(singularizeDomainStem("metrics")).toBe("metric");
  });
});

describe("buildFeatures regression coverage", () => {
  const mcp = (name: string, file: string): RefEntity => ({ id: makeEntityId("mcp-tool", name), kind: "mcp-tool", name, source: src(file, 2), input: shape, output: shape });

  it("never seeds verb-only stems and unifies compound pull_request domains", () => {
    const tools = [mcp("subscribe_updates", "packages/contracts/src/mcp/sub.ts"), mcp("unsubscribe_updates", "packages/contracts/src/mcp/sub.ts"), mcp("pull_request_list", "apps/server/src/mcp/pulls.ts"), mcp("pull_request_get", "apps/server/src/mcp/pulls.ts"), mcp("pull_request_create", "apps/server/src/mcp/pulls.ts")];
    const links = tools.flatMap((tool) => [link(tool.id, "define", tool.source.path), link(tool.id, "handle", tool.source.path)]);
    const result = harness(tools, links, [], []);
    const slugs = result.features.map((feature) => feature.slug);
    expect(slugs).not.toContain("subscribe");
    expect(slugs).not.toContain("unsubscribe");
    expect(slugs).not.toContain("pull");
    expect(slugs).toContain("pull-request");
    const pr = result.features.find((feature) => feature.slug === "pull-request");
    expect(pr?.entities).toEqual(expect.arrayContaining(tools.filter((tool) => tool.name.startsWith("pull_request")).map((tool) => tool.id)));
  });

  it("never seeds features from fixture or test directories", () => {
    const rpcEntity = rpc("issues.list", "apps/server/src/fixtures/issue-18188/api.ts", ws.server);
    const httpEntity = http("GET", "/api/issues", "apps/server/src/fixtures/issue-18188/http.ts", ws.server);
    const links = [link(rpcEntity.id, "define", "apps/server/src/fixtures/issue-18188/api.ts"), link(rpcEntity.id, "handle", "apps/server/src/fixtures/issue-18188/handlers.ts"), link(httpEntity.id, "handle", "apps/server/src/fixtures/issue-18188/http.ts")];
    const result = harness([rpcEntity, httpEntity], links, [], []);
    expect(result.features.some((feature) => feature.slug.includes("18188"))).toBe(false);
  });

  it("attaches entities defined nine-deep in a single-domain toolkit file", () => {
    const rpcs = Array.from({ length: 9 }, (_, index) => rpc(`toolkit.op${index}`, "packages/contracts/src/toolkit.ts"));
    const links = rpcs.flatMap((entity) => [link(entity.id, "define", "packages/contracts/src/toolkit.ts"), link(entity.id, "handle", "apps/server/src/toolkit/handlers.ts")]);
    const result = harness(rpcs, links, [], []);
    const feature = result.features.find((candidate) => candidate.entities.includes(rpcs[0]!.id));
    expect(feature).toBeDefined();
    expect(feature?.entities).toEqual(expect.arrayContaining(rpcs.map((entity) => entity.id)));
  });

  it("expands schema reference chains order-independently", () => {
    const build = (mid: string, leaf: string) => {
      const leafSchema: RefEntity = { id: makeEntityId("schema", leaf), kind: "schema", name: leaf, source: src("packages/contracts/src/schemas.ts", 2), shape, shapeHash: computeShapeHash(shape) };
      const midSchema: RefEntity = { id: makeEntityId("schema", mid), kind: "schema", name: mid, source: src("packages/contracts/src/schemas.ts", 3), shape: { kind: "ref" as const, name: leaf, target: leafSchema.id }, shapeHash: computeShapeHash(shape) };
      const input: RefEntity = { id: makeEntityId("schema", "ChargeInput"), kind: "schema", name: "ChargeInput", source: src("packages/contracts/src/billing.ts", 2), shape: { kind: "ref" as const, name: mid, target: midSchema.id }, shapeHash: computeShapeHash(shape) };
      const rpcEntity = { ...rpc("billing.charge", "packages/contracts/src/billing.ts"), input: { kind: "ref" as const, name: "ChargeInput", target: input.id } };
      const links = [link(rpcEntity.id, "define", "packages/contracts/src/billing.ts"), link(rpcEntity.id, "handle", "apps/server/src/billing/handlers.ts")];
      const result = harness([rpcEntity, input, midSchema, leafSchema], links, [], []);
      const feature = result.features.find((candidate) => candidate.entities.includes(rpcEntity.id));
      return { inputIn: feature?.entities.includes(input.id) ?? false, midIn: feature?.entities.includes(midSchema.id) ?? false, leafIn: feature?.entities.includes(leafSchema.id) ?? false };
    };
    const forward = build("Amount", "Zone");
    const swapped = build("Zone", "Amount");
    expect(forward).toEqual(swapped);
    expect(forward.inputIn).toBe(true);
    expect(forward.midIn).toBe(true);
    expect(forward.leafIn).toBe(true);
  });

  it("excludes ubiquitous utility schemas referenced across many features", () => {
    const shared: RefEntity = { id: makeEntityId("schema", "TrimmedNonEmptyString"), kind: "schema", name: "TrimmedNonEmptyString", source: src("packages/contracts/src/util.ts", 2), shape, shapeHash: computeShapeHash(shape) };
    const entities: RefEntity[] = [shared];
    const links: ResolvedLink[] = [];
    for (let index = 0; index < 6; index++) {
      const rpcEntity = { ...rpc(`domain${index}.act`, `packages/contracts/src/domain${index}.ts`), input: { kind: "ref" as const, name: "TrimmedNonEmptyString", target: shared.id } };
      entities.push(rpcEntity);
      links.push(link(rpcEntity.id, "define", `packages/contracts/src/domain${index}.ts`), link(rpcEntity.id, "handle", `apps/server/src/domain${index}/handlers.ts`));
    }
    const result = harness(entities, links, [], []);
    expect(result.features.length).toBeGreaterThanOrEqual(5);
    for (const feature of result.features) expect(feature.entities).not.toContain(shared.id);
  });

  it("expands deep schema chains identically regardless of ascending vs descending names (5a)", () => {
    const run = (names: readonly [string, string, string, string, string, string]) => {
      const schemas: RefEntity[] = [];
      for (let index = names.length - 1; index >= 0; index--) {
        const next = schemas[0];
        const currentShape = next ? { kind: "ref" as const, name: next.name, target: next.id } : shape;
        schemas.unshift({
          id: makeEntityId("schema", names[index]!),
          kind: "schema",
          name: names[index]!,
          source: src(`packages/contracts/src/chain-${index}.ts`, 1),
          shape: currentShape,
          shapeHash: computeShapeHash(currentShape),
        });
      }
      const rpcEntity = { ...rpc("orders.place", "packages/contracts/src/orders.ts"), input: { kind: "ref" as const, name: names[0], target: schemas[0]!.id } };
      const links = [link(rpcEntity.id, "define", "packages/contracts/src/orders.ts"), link(rpcEntity.id, "handle", "apps/server/src/orders/handlers.ts")];
      const result = harness([rpcEntity, ...schemas], links, [], []);
      const feature = result.features.find((candidate) => candidate.entities.includes(rpcEntity.id));
      return schemas.map((schema) => feature?.entities.includes(schema.id) ?? false);
    };
    const asc = run(["AOrder", "BLineItem", "CProduct", "DPrice", "ECurrency", "FLocale"]);
    const desc = run(["ZOrder", "YLineItem", "XProduct", "WPrice", "VCurrency", "ULocale"]);
    expect(asc).toEqual(desc);
    expect(asc).toEqual([true, true, true, true, false, false]);
  });

  it("keeps 2-feature shared schemas stable regardless of unrelated cluster count (5b)", () => {
    const withUnrelated = (extraDomains: number) => {
      const money: RefEntity = { id: makeEntityId("schema", "Money"), kind: "schema", name: "Money", source: src("packages/contracts/src/money.ts", 1), shape, shapeHash: computeShapeHash(shape) };
      const billingRpc = { ...rpc("billing.charge", "packages/contracts/src/billing.ts"), input: { kind: "ref" as const, name: "Money", target: money.id } };
      const invoiceRpc = { ...rpc("invoice.issue", "packages/contracts/src/invoice.ts"), input: { kind: "ref" as const, name: "Money", target: money.id } };
      const entities: RefEntity[] = [money, billingRpc, invoiceRpc];
      const links: ResolvedLink[] = [
        link(billingRpc.id, "define", "packages/contracts/src/billing.ts"),
        link(billingRpc.id, "handle", "apps/server/src/billing/handlers.ts"),
        link(invoiceRpc.id, "define", "packages/contracts/src/invoice.ts"),
        link(invoiceRpc.id, "handle", "apps/server/src/invoice/handlers.ts"),
      ];
      for (let index = 0; index < extraDomains; index++) {
        const extra = rpc(`extra${index}.run`, `packages/contracts/src/extra${index}.ts`);
        entities.push(extra);
        links.push(link(extra.id, "define", `packages/contracts/src/extra${index}.ts`), link(extra.id, "handle", `apps/server/src/extra${index}/handlers.ts`));
      }
      const result = harness(entities, links, [], []);
      return {
        billing: result.features.find((feature) => feature.slug === "billing")?.entities.includes(money.id) ?? false,
        invoice: result.features.find((feature) => feature.slug === "invoice")?.entities.includes(money.id) ?? false,
      };
    };
    expect(withUnrelated(2)).toEqual({ billing: true, invoice: true });
    expect(withUnrelated(4)).toEqual({ billing: true, invoice: true });
    expect(withUnrelated(8)).toEqual({ billing: true, invoice: true });
  });

  it("groups colon-delimited IPC channels under one namespace feature without a 6->7 hub cliff", () => {
    const channels = ["git:status", "git:diff", "git:log", "git:blame", "git:config", "git:stash", "git:history"];
    const entities: RefEntity[] = channels.map((channel, index) => ({
      id: makeEntityId("ipc-channel", channel),
      kind: "ipc-channel",
      name: channel,
      channel,
      direction: "renderer-to-main",
      source: src("apps/desktop/src/ipc/git.ts", index + 1),
    }));
    const links: ResolvedLink[] = entities.flatMap((entity) => [
      link(entity.id, "define", "apps/desktop/src/ipc/git.ts"),
      link(entity.id, "handle", "apps/desktop/src/git/handlers.ts"),
    ]);
    const result = harness(entities, links, [], []);
    expect(result.features.map((feature) => feature.slug)).toEqual(["git"]);
    expect(result.features[0]?.entities).toHaveLength(7);
  });

  it("clusters 200 domains across 5k files in under two seconds", () => {
    const entities: RefEntity[] = [];
    const links: ResolvedLink[] = [];
    const files: string[] = [];
    for (let index = 0; index < 5000; index++) files.push(`packages/w${index % 20}/src/f${index}.ts`);
    for (let domain = 0; domain < 200; domain++) {
      for (const op of ["create", "list"]) {
        const entity = rpc(`domain${domain}.${op}`, `packages/w${domain % 20}/src/contracts/d${domain}.ts`);
        entities.push(entity);
        links.push(link(entity.id, "define", `packages/w${domain % 20}/src/contracts/d${domain}.ts`), link(entity.id, "handle", `packages/w${domain % 20}/src/domain${domain}/handlers.ts`));
      }
    }
    const started = performance.now();
    const result = harness(entities, links, [], [], [], files);
    const elapsed = performance.now() - started;
    expect(result.features.length).toBeGreaterThan(100);
    expect(elapsed, `clustering took ${elapsed.toFixed(0)}ms`).toBeLessThan(2000);
  });
});

describe("buildFeatureChangelog", () => {
  it("down-weights shared infrastructure paths and populates commit/feature attribution", () => {
    const feature = bareFeature("workflows");
    const history: History = { releases: [], commits: [{ sha: "a".repeat(40), subject: "feat: improve workflows", date: "2026-01-03T00:00:00Z", type: "feat" as const }] };
    const files = new Map([
      ["apps/server/src/workflows/handlers.ts", new Map([[feature.id, 10]])],
      ["packages/ui/components/button.tsx", new Map([[feature.id, 10]])],
    ]);
    const assembled = buildFeatureChangelog({ history, features: [feature], files, changeLog: [{ sha: "a".repeat(40), subject: "feat: improve workflows", date: "2026-01-03T00:00:00Z", body: "", files: ["apps/server/src/workflows/handlers.ts", "packages/ui/components/ui/button.tsx"] }] });
    expect(assembled.commits[0]?.features).toEqual([feature.id]);
    expect(assembled.features[0]?.recentCommits?.[0]?.sha).toBe("a".repeat(40));
    expect(assembled.features[0]?.lastChangedAt).toBe("2026-01-03T00:00:00Z");
    expect(assembled.changelog[0]?.groups[0]?.features).toHaveLength(1);
  });

  it("rolls high-entropy commits up to platform instead of duplicating them into every feature", () => {
    const features = [bareFeature("alpha"), bareFeature("beta"), bareFeature("gamma"), bareFeature("delta")];
    const files: Map<string, Map<Id, number>> = new Map(features.map((feature, index) => [`packages/p${index}/src/file.ts`, new Map([[feature.id, 10]])] as const));
    const touched = Array.from({ length: 21 }, (_, index) => `packages/p${index % 4}/src/file${index}.ts`);
    for (const file of touched) if (!files.has(file)) files.set(file, new Map([[features[Number(file.match(/p(\d)/)?.[1] ?? 0)]!.id, 10]]));
    const history: History = { releases: [], commits: [{ sha: "b".repeat(40), subject: "chore: repository-wide cleanup", date: "2026-01-04T00:00:00Z", type: "chore" as const }] };
    const assembled = buildFeatureChangelog({ history, features, files, changeLog: [{ sha: "b".repeat(40), subject: "chore: repository-wide cleanup", date: "2026-01-04T00:00:00Z", body: "", files: touched }] });
    expect(assembled.commits[0]?.features).toBeUndefined();
    expect(assembled.changelog[0]?.platform?.[0]?.sha).toBe("b".repeat(40));
    expect(assembled.changelog[0]?.groups).toEqual([]);
  });

  it("assigns every commit to the first release whose ancestry contains it", () => {
    const mk = (n: number, sha: string): CommitInfo => ({ sha: sha.repeat(40).slice(0, 40), subject: `commit ${n}`, date: `2026-01-${String(n).padStart(2, "0")}T12:00:00Z`, breaking: false });
    // Newest-first: indices 0..11. v2.0.0 tags commit at index 5, v1.0.0 tags index 10.
    const commits = Array.from({ length: 12 }, (_, index) => mk(20 - index, String.fromCharCode(97 + index)));
    const feature = bareFeature("products");
    const file = "apps/server/src/products/handlers.ts";
    const files = new Map([[file, new Map([[feature.id, 10]])]]);
    const history: History = {
      commits,
      releases: [
        { tag: "v1.0.0", channel: "main", date: "2026-01-10T12:00:00Z", commit: commits[10]!.sha },
        { tag: "v2.0.0", channel: "main", date: "2026-01-15T12:00:00Z", commit: commits[5]!.sha, previousTag: "v1.0.0" },
      ],
    };
    const changeLog = commits.map((commit) => ({ ...commit, body: "", files: [file] }));
    const out = buildFeatureChangelog({ history, features: [feature], files, changeLog });
    const v1 = out.changelog.find((bucket) => bucket.tag === "v1.0.0");
    const v2 = out.changelog.find((bucket) => bucket.tag === "v2.0.0");
    expect(v1).toBeDefined();
    expect(v2).toBeDefined();
    expect(v2?.previousTag).toBe("v1.0.0");
    // v2 contains indices 5..9 (its tag down to just after v1's tag); v1 contains 10..11.
    const shasIn = (bucket: typeof v1) => new Set((bucket?.groups ?? []).flatMap((group) => [...group.features, ...group.fixes, ...group.other, ...group.breaking].map((entry) => entry.sha)));
    const v2shas = shasIn(v2);
    const v1shas = shasIn(v1);
    for (let index = 0; index < 12; index++) {
      const sha = commits[index]!.sha;
      if (index >= 5 && index < 10) expect(v2shas.has(sha), `commit ${index} in v2`).toBe(true);
      else expect(v2shas.has(sha), `commit ${index} not in v2`).toBe(false);
      if (index >= 10) expect(v1shas.has(sha), `commit ${index} in v1`).toBe(true);
      else expect(v1shas.has(sha), `commit ${index} not in v1`).toBe(false);
    }
    // Commits newer than v2's tag fall into rolling windows, not the release.
    expect(out.changelog.some((bucket) => bucket.kind === "window")).toBe(true);
  });

  it("assigns commits for merge-commit tags by the release instant boundary", () => {
    const commits: CommitInfo[] = [
      { sha: "a".repeat(40), subject: "newest", date: "2026-01-15T12:00:00Z", breaking: false },
      { sha: "b".repeat(40), subject: "shipped in rc", date: "2026-01-10T12:00:00Z", breaking: false },
      { sha: "c".repeat(40), subject: "before rc", date: "2026-01-05T12:00:00Z", breaking: false },
    ];
    const feature = bareFeature("products");
    const file = "apps/server/src/products/handlers.ts";
    const files = new Map([[file, new Map([[feature.id, 10]])]]);
    // v1.0.0-rc.1 is tagged on a merge commit that never appears in this non-merge list.
    const history: History = {
      commits,
      releases: [{ tag: "v1.0.0-rc.1", channel: "main", date: "2026-01-08T12:00:00Z", commit: "f".repeat(40) }],
    };
    const changeLog = commits.map((commit) => ({ ...commit, body: "", files: [file] }));
    const out = buildFeatureChangelog({ history, features: [feature], files, changeLog });
    const rc = out.changelog.find((bucket) => bucket.tag === "v1.0.0-rc.1");
    expect(rc).toBeDefined();
    const rcShas = new Set((rc?.groups ?? []).flatMap((group) => [...group.features, ...group.fixes, ...group.other, ...group.breaking].map((entry) => entry.sha)));
    expect(rcShas.has("c".repeat(40))).toBe(true);
    expect(rcShas.has("b".repeat(40))).toBe(false);
    expect(rcShas.has("a".repeat(40))).toBe(false);
  });

  it("computes identical ISO weeks and ordering for identical instants across offsets", () => {
    expect(isoWeek("2026-01-05T09:00:00+09:00")).toBe(isoWeek("2026-01-05T00:00:00Z"));
    expect(isoWeek("2026-01-04T23:30:00-02:00")).toBe(isoWeek("2026-01-05T01:30:00Z"));
    const feature = bareFeature("products");
    const file = "apps/server/src/products/handlers.ts";
    const files = new Map([[file, new Map([[feature.id, 10]])]]);
    const commits: CommitInfo[] = [
      { sha: "a".repeat(40), subject: "same instant, zulu", date: "2026-01-05T00:00:00Z", breaking: false },
      { sha: "b".repeat(40), subject: "same instant, +09:00", date: "2026-01-05T09:00:00+09:00", breaking: false },
    ];
    const history: History = { commits, releases: [] };
    const changeLog = commits.map((commit) => ({ ...commit, body: "", files: [file] }));
    const out = buildFeatureChangelog({ history, features: [feature], files, changeLog });
    const windows = out.changelog.filter((bucket) => bucket.kind === "window");
    expect(windows).toHaveLength(1);
    expect(windows[0]?.counts.commits).toBe(2);
  });

  it("filters non-semver CI/build artifact tags", () => {
    expect(isSemverTag("v1.2.3")).toBe(true);
    expect(isSemverTag("1.2.3")).toBe(true);
    expect(isSemverTag("build-2026-01-01")).toBe(false);
    expect(isSemverTag("nightly")).toBe(false);
  });
});

describe("product feature flags, visuals, tiers, and summaries", () => {
  it("normalizes product flag stems without seeding low-level UI preferences", () => {
    expect(normalizeFeatureFlagStem("boardGroupsEnabled")).toBe("board-group");
    expect(normalizeFeatureFlagStem("nextActionHintsEnabled")).toBe("next-action-hint");
    expect(normalizeFeatureFlagStem("remoteRunnerHostsEnabled")).toBe("remote-runner-host");
    expect(normalizeFeatureFlagStem("workflowsEnabled")).toBe("workflow");
    expect(normalizeFeatureFlagStem("linkedEnvironmentsEnabled")).toBe("linked-environment");
    expect(normalizeFeatureFlagStem("mcpGatewayEnabled")).toBe("mcp-gateway");
    expect(normalizeFeatureFlagStem("auditMode")).toBe("audit");

    const fixture = productFixture();
    const flag = (key: string, label: string): FeatureFlag => ({
      id: makeEntityId("feature-flag", key),
      key,
      label,
      kind: "setting",
      source: src("apps/server/src/settings.ts", 2),
      gates: [src("apps/web/src/workflows/client.ts", 8)],
    });
    const result = harness(fixture.entities, fixture.links, [fixture.machine], [fixture.flow], fixture.docs, [], [], [
      flag("hideSidebar", "Hide sidebar"),
      flag("plainPanelEnabled", "Plain panel"),
      flag("confirmBeforeClose", "Confirm before close"),
    ]);
    expect(result.features.some((feature) => feature.seeds.some((seed) => seed.kind === "feature-flag"))).toBe(false);
  });

  it("creates an isolated product feature from a beta flag, matching lexical entities, flow, and commit phrase", () => {
    const orchestrationRpc = rpc("orchestration.start", "packages/contracts/src/orchestration.ts");
    const groupSchema = schema("BoardGroup", "apps/server/src/orchestration/tools.ts", ws.server);
    const groupTool: RefEntity = { id: makeEntityId("mcp-tool", "acme_board_group"), kind: "mcp-tool", name: "acme_board_group", source: src("apps/server/src/orchestration/tools.ts", 9), workspace: ws.server, input: shape, output: shape };
    const orchestrationSchema = schema("OrchestrationRun", "apps/server/src/orchestration/service.ts", ws.server);
    const entities = [orchestrationRpc, orchestrationSchema, groupSchema, groupTool];
    const links = [
      link(orchestrationRpc.id, "define", "packages/contracts/src/orchestration.ts"),
      link(orchestrationRpc.id, "handle", "apps/server/src/orchestration/service.ts"),
      link(orchestrationRpc.id, "call", "apps/web/src/orchestration/client.ts"),
      link(groupTool.id, "define", "apps/server/src/orchestration/tools.ts"),
    ];
    const flag: FeatureFlag = {
      id: makeEntityId("feature-flag", "boardGroupsEnabled"),
      key: "boardGroupsEnabled",
      label: "Board groups",
      description: "grouped conversations for people and agents. Off hides group controls.",
      maturity: "beta",
      kind: "setting",
      source: src("apps/server/src/settings.ts", 4),
      gates: [
        src("apps/web/src/orchestration/panel.tsx", 7),
        src("apps/server/src/orchestration/tools.ts", 12),
      ],
    };
    const groupFlow: Flow = { id: makeEntityId("flow", "board-group-tool"), title: "Inspect a board group", pinned: false, trigger: { kind: "mcp", label: "Board group", entity: groupTool.id }, steps: [] };
    const result = harness(entities, links, [], [groupFlow], [], [], [], [flag]);
    const group = result.features.find((feature) => feature.slug === "board-group");
    const orchestration = result.features.find((feature) => feature.slug === "orchestration");
    expect(group).toBeDefined();
    expect(group?.tier).toBe("product");
    expect(group?.title).toBe("Board groups");
    expect(group?.summary).toBe("Grouped conversations for people and agents. Off hides group controls.");
    expect(group?.seeds).toEqual(expect.arrayContaining([expect.objectContaining({ kind: "feature-flag", value: "boardGroupsEnabled" })]));
    expect(group?.flags).toEqual([flag.id]);
    expect(group?.entities).toEqual(expect.arrayContaining([groupSchema.id, groupTool.id]));
    expect(group?.flows).toEqual([groupFlow.id]);
    expect(orchestration).toBeDefined();
    expect(orchestration?.flags ?? []).not.toContain(flag.id);
    expect(orchestration?.entities ?? []).not.toContain(groupSchema.id);

    const history: History = { releases: [], commits: [{ sha: "b".repeat(40), subject: "feat: add board group administration", date: "2026-01-05T00:00:00Z", type: "feat" }] };
    const assembled = buildFeatureChangelog({ history, features: result.features, files: result.files, changeLog: [{ sha: "b".repeat(40), subject: history.commits[0]!.subject, date: history.commits[0]!.date, body: "", files: ["apps/server/src/orchestration/tools.ts"] }] });
    expect(assembled.commits[0]?.features).toContain(group?.id);
    expect(assembled.changelog[0]?.groups.find((entry) => entry.featureId === group?.id)?.tier).toBe("product");
  });

  it("still seeds a standalone product feature when a maturity flag is declared and gated only inside flag-hub files", () => {
    const groupSchema: RefEntity = {
      id: makeEntityId("schema", "BoardGroup"),
      kind: "schema",
      name: "BoardGroup",
      source: src("packages/contracts/src/orchestration.ts", 20),
      workspace: makeEntityId("workspace", "@acme/contracts"),
      shape,
      shapeHash: computeShapeHash(shape),
    };
    const groupTool: RefEntity = {
      id: makeEntityId("mcp-tool", "acme_board_group"),
      kind: "mcp-tool",
      name: "acme_board_group",
      source: src("apps/server/src/mcp/tools.ts", 10),
      workspace: makeEntityId("workspace", "@acme/server"),
    };
    const exportRpc = rpc("export.run", "packages/contracts/src/export.ts");
    const reportRpc = rpc("report.run", "packages/contracts/src/report.ts");
    const entities: RefEntity[] = [groupSchema, groupTool, exportRpc, reportRpc];
    const links: ResolvedLink[] = [
      link(exportRpc.id, "define", "packages/contracts/src/export.ts"),
      link(exportRpc.id, "handle", "apps/server/src/export/handler.ts"),
      link(reportRpc.id, "define", "packages/contracts/src/report.ts"),
      link(reportRpc.id, "handle", "apps/server/src/report/handler.ts"),
      link(groupTool.id, "define", "apps/server/src/mcp/tools.ts"),
    ];
    // Four flags declared in settings.ts and three gated in McpServer.ts -> both files are flag hubs!
    const flags: FeatureFlag[] = [
      { id: makeEntityId("feature-flag", "boardGroupsEnabled"), key: "boardGroupsEnabled", label: "Board groups", description: "Group related boards in the sidebar.", maturity: "beta", kind: "setting", source: src("packages/contracts/src/settings.ts", 5), workspace: makeEntityId("workspace", "@acme/contracts"), gates: [src("apps/server/src/mcp/McpServer.ts", 20)] },
      { id: makeEntityId("feature-flag", "exportEnabled"), key: "exportEnabled", label: "Export", maturity: "beta", kind: "setting", source: src("packages/contracts/src/settings.ts", 10), workspace: makeEntityId("workspace", "@acme/contracts"), gates: [src("apps/server/src/mcp/McpServer.ts", 21)] },
      { id: makeEntityId("feature-flag", "reportEnabled"), key: "reportEnabled", label: "Report", maturity: "beta", kind: "setting", source: src("packages/contracts/src/settings.ts", 15), workspace: makeEntityId("workspace", "@acme/contracts"), gates: [src("apps/server/src/mcp/McpServer.ts", 22)] },
      { id: makeEntityId("feature-flag", "remoteHostsEnabled"), key: "remoteHostsEnabled", label: "Remote hosts", description: "Lease remote device hosts.", maturity: "alpha", kind: "setting", source: src("packages/contracts/src/settings.ts", 20), workspace: makeEntityId("workspace", "@acme/contracts") },
    ];
    const result = harness(entities, links, [], [], [], [], [], flags);
    const boardGroup = result.features.find((feature) => feature.slug === "board-group");
    const remoteHost = result.features.find((feature) => feature.slug === "remote-host");
    const exportFeature = result.features.find((feature) => feature.slug === "export");
    expect(boardGroup).toBeDefined();
    expect(boardGroup?.tier).toBe("product");
    expect(boardGroup?.title).toBe("Board groups");
    expect(boardGroup?.summary).toBe("Group related boards in the sidebar.");
    expect(boardGroup?.flags).toEqual([makeEntityId("feature-flag", "boardGroupsEnabled")]);
    expect(boardGroup?.entities).toEqual(expect.arrayContaining([groupSchema.id, groupTool.id]));
    expect(remoteHost).toBeDefined();
    expect(remoteHost?.tier).toBe("product");
    expect(remoteHost?.flags).toEqual([makeEntityId("feature-flag", "remoteHostsEnabled")]);
    expect(exportFeature?.flags).toEqual([makeEntityId("feature-flag", "exportEnabled")]);
    expect(exportFeature?.flags).not.toContain(makeEntityId("feature-flag", "boardGroupsEnabled"));
  });

  it("does not collapse dynamic child routes like /settings/$section onto the parent /settings visual step", () => {
    const dynRoute: RefEntity = { id: makeEntityId("route", "/settings/$section"), kind: "route", name: "/settings/$section", path: "/settings/$section", source: src("apps/web/src/routes/settings.$section.tsx", 1) };
    const feature: Feature = { id: makeEntityId("feature", "custom-section"), slug: "custom-section", title: "Custom Section", tier: "product", seeds: [{ kind: "route-prefix", value: "settings" }], workspaces: [], modules: [], entities: [dynRoute.id], flows: [] };
    const visualFlows: VisualFlow[] = [{ id: "settings", title: "Settings", source: "capture", steps: [{ id: "root", title: "Settings home", route: "/settings", images: {} }] }];
    const [linked] = linkFeatureVisuals({ features: [feature], visualFlows, entities: [dynRoute] });
    expect(linked?.visuals).toBeUndefined();
  });

  it("prefers a human flag label for an owned workflow feature", () => {
    const fixture = productFixture();
    const flag: FeatureFlag = {
      id: makeEntityId("feature-flag", "workflowsEnabled"),
      key: "workflowsEnabled",
      label: "Workflows",
      maturity: "beta",
      kind: "setting",
      source: src("apps/server/src/settings.ts", 4),
      gates: [src("apps/server/src/settings/runtime.ts", 8)],
    };
    const result = harness(fixture.entities, fixture.links, [fixture.machine], [fixture.flow], fixture.docs, [], [], [flag]);
    const workflow = result.features.find((feature) => feature.slug === "workflow");
    expect(workflow?.title).toBe("Workflows");
    expect(workflow?.tier).toBe("product");
    expect(workflow?.flags).toEqual([flag.id]);
  });

  it("merges a differently named product flag into the feature that concentrates its gates", () => {
    const fixture = productFixture();
    const flag: FeatureFlag = {
      id: makeEntityId("feature-flag", "linkedEnvironmentsEnabled"),
      key: "linkedEnvironmentsEnabled",
      label: "Linked environments",
      maturity: "beta",
      kind: "setting",
      source: src("apps/server/src/settings.ts", 4),
      gates: [src("apps/server/src/workflows/handlers.ts", 8), src("apps/web/src/workflows/client.ts", 9)],
    };
    const result = harness(fixture.entities, fixture.links, [fixture.machine], [fixture.flow], fixture.docs, [], [], [flag]);
    const workflow = result.features.find((feature) => feature.slug === "workflow");
    expect(workflow).toBeDefined();
    expect(workflow?.title).toBe("Linked environments");
    expect(workflow?.flags).toEqual([flag.id]);
    expect(result.features.some((feature) => feature.slug === "linked-environment")).toBe(false);
  });

  it("never seeds standalone helper predicates", () => {
    const route = (path: string, file: string): RefEntity => ({ id: makeEntityId("route", path), kind: "route", name: path, path, source: src(file, 1), workspace: ws.web });
    const entities = [route("/is-custom-theme", "apps/web/src/routes/is-custom.tsx"), route("/restore-bundled-theme", "apps/web/src/routes/restore.tsx")];
    const links = entities.map((entity) => link(entity.id, "define", entity.source.path));
    const result = harness(entities, links, [], []);
    expect(result.features.map((feature) => feature.slug)).not.toEqual(expect.arrayContaining(["is-custom-theme", "restore-bundled-theme"]));
    expect(result.features).toEqual([]);
  });

  it("keeps predicate-rejected IPC helpers from bleeding into import-adjacent features", () => {
    const captureChannel: RefEntity = { id: makeEntityId("ipc-channel", "desktop:capture-frame"), kind: "ipc-channel", name: "desktop:capture-frame", channel: "desktop:capture-frame", direction: "renderer-to-main", source: src("apps/desktop/src/captureFrame.ts", 5), workspace: ws.server };
    const settingsSchema = schema("ClientThemeConfig", "packages/contracts/src/settings.ts", ws.vcs);
    const getSettings: RefEntity = { id: makeEntityId("ipc-channel", "desktop:get-client-settings"), kind: "ipc-channel", name: "desktop:get-client-settings", channel: "desktop:get-client-settings", direction: "renderer-to-main", response: { kind: "ref", target: settingsSchema.id, name: "ClientThemeConfig" }, source: src("apps/desktop/src/clientSettings.ts", 5), workspace: ws.server };
    const setSettings: RefEntity = { id: makeEntityId("ipc-channel", "desktop:set-client-settings"), kind: "ipc-channel", name: "desktop:set-client-settings", channel: "desktop:set-client-settings", direction: "renderer-to-main", source: src("apps/desktop/src/clientSettings.ts", 12), workspace: ws.server };
    const entities = [captureChannel, getSettings, setSettings, settingsSchema];
    const links = [
      link(captureChannel.id, "define", "apps/desktop/src/captureFrame.ts"),
      link(captureChannel.id, "handle", "apps/desktop/src/captureFrame.ts"),
      link(getSettings.id, "define", "apps/desktop/src/clientSettings.ts"),
      link(setSettings.id, "define", "apps/desktop/src/clientSettings.ts"),
    ];
    const imports = [{ from: "apps/desktop/src/captureFrame.ts", to: "apps/desktop/src/clientSettings.ts", line: 1 }];
    const result = harness(entities, links, [], [], [], [], imports);
    const capture = result.features.find((feature) => feature.slug === "capture-frame");
    expect(capture).toBeDefined();
    expect(capture?.entities).not.toContain(getSettings.id);
    expect(capture?.entities).not.toContain(setSettings.id);
    expect(capture?.entities).not.toContain(settingsSchema.id);
  });

  it("treats same-family flags in one file as one family instead of a multi-feature flag hub", () => {
    const captureChannel: RefEntity = { id: makeEntityId("ipc-channel", "desktop:capture-frame"), kind: "ipc-channel", name: "desktop:capture-frame", channel: "desktop:capture-frame", direction: "renderer-to-main", source: src("apps/desktop/src/captureFrame.ts", 5), workspace: ws.server };
    const captureState: RefEntity = { id: makeEntityId("ipc-channel", "desktop:get-capture-frame-state"), kind: "ipc-channel", name: "desktop:get-capture-frame-state", channel: "desktop:get-capture-frame-state", direction: "renderer-to-main", source: src("apps/desktop/src/captureFrame.ts", 15), workspace: ws.server };
    const captureFlags: FeatureFlag[] = [
      { id: makeEntityId("feature-flag", "captureFrameEnabled"), key: "captureFrameEnabled", label: "Capture frame", kind: "setting", source: src("packages/contracts/src/settings.ts", 1), gates: [src("apps/desktop/src/captureFrame.ts", 20)] },
      { id: makeEntityId("feature-flag", "captureFrameAnimations"), key: "captureFrameAnimations", kind: "setting", source: src("packages/contracts/src/settings.ts", 2), gates: [src("apps/desktop/src/captureFrame.ts", 25)] },
      { id: makeEntityId("feature-flag", "captureFrameFlash"), key: "captureFrameFlash", kind: "setting", source: src("packages/contracts/src/settings.ts", 3), gates: [src("apps/desktop/src/captureFrame.ts", 30)] },
      { id: makeEntityId("feature-flag", "captureFrameAudio"), key: "captureFrameAudio", kind: "setting", source: src("packages/contracts/src/settings.ts", 4), gates: [src("apps/desktop/src/captureFrame.ts", 35)] },
    ];
    // Two unrelated settings flags make settings.ts a real 3-family flag hub while captureFrame.ts stays 1 family.
    const unrelatedFlags: FeatureFlag[] = [
      { id: makeEntityId("feature-flag", "wordWrap"), key: "wordWrap", kind: "setting", source: src("packages/contracts/src/settings.ts", 10) },
      { id: makeEntityId("feature-flag", "fontSmoothing"), key: "fontSmoothing", kind: "setting", source: src("packages/contracts/src/settings.ts", 11) },
    ];
    const links = [
      link(captureChannel.id, "define", "apps/desktop/src/captureFrame.ts"),
      link(captureChannel.id, "handle", "apps/desktop/src/captureFrame.ts"),
      link(captureState.id, "define", "apps/desktop/src/captureFrame.ts"),
    ];
    const result = harness([captureChannel, captureState], links, [], [], [], [], [], [...captureFlags, ...unrelatedFlags]);
    const capture = result.features.find((feature) => feature.slug === "capture-frame");
    expect(capture).toBeDefined();
    expect(capture?.flags).toEqual(expect.arrayContaining(captureFlags.map((flag) => flag.id)));
    expect(capture?.flags).not.toContain(unrelatedFlags[0]!.id);
    // Co-located predicate-rejected channel in the feature's own file still attaches.
    expect(capture?.entities).toContain(captureState.id);
  });

  it("keeps verb-leading IPC-only helpers internal while promoting noun-leading IPC features", () => {
    const startDrag: RefEntity = { id: makeEntityId("ipc-channel", "desktop:start-file-drag"), kind: "ipc-channel", name: "desktop:start-file-drag", channel: "desktop:start-file-drag", direction: "renderer-to-main", source: src("apps/desktop/src/drag.ts", 5), workspace: ws.server };
    const endDrag: RefEntity = { id: makeEntityId("ipc-channel", "desktop:end-file-drag"), kind: "ipc-channel", name: "desktop:end-file-drag", channel: "desktop:end-file-drag", direction: "renderer-to-main", source: src("apps/desktop/src/drag.ts", 12), workspace: ws.server };
    const clipRead: RefEntity = { id: makeEntityId("ipc-channel", "clipboard:read"), kind: "ipc-channel", name: "clipboard:read", channel: "clipboard:read", direction: "renderer-to-main", source: src("apps/desktop/src/clipboard.ts", 5), workspace: ws.server };
    const clipWrite: RefEntity = { id: makeEntityId("ipc-channel", "clipboard:write"), kind: "ipc-channel", name: "clipboard:write", channel: "clipboard:write", direction: "renderer-to-main", source: src("apps/desktop/src/clipboard.ts", 12), workspace: ws.server };
    const links = [
      link(startDrag.id, "define", "apps/desktop/src/drag.ts"),
      link(startDrag.id, "handle", "apps/desktop/src/drag.ts"),
      link(endDrag.id, "define", "apps/desktop/src/drag.ts"),
      link(clipRead.id, "define", "apps/desktop/src/clipboard.ts"),
      link(clipRead.id, "handle", "apps/desktop/src/clipboard.ts"),
      link(clipWrite.id, "define", "apps/desktop/src/clipboard.ts"),
    ];
    const result = harness([startDrag, endDrag, clipRead, clipWrite], links, [], []);
    expect(result.features.find((feature) => feature.slug === "start-file-drag")?.tier).toBe("internal");
    expect(result.features.find((feature) => feature.slug === "clipboard")?.tier).toBe("product");
  });

  it("links walkthroughs by routes and exact stems, uses labs only as fallback, and ignores non-matching onboarding screens", () => {
    const route = (path: string): RefEntity => ({ id: makeEntityId("route", path), kind: "route", name: path, path, source: src("apps/web/src/routes.tsx", 1), workspace: ws.web });
    const workflowRoute = route("/workflows/$id");
    const betaFlag: FeatureFlag = { id: makeEntityId("feature-flag", "mediaEnabled"), key: "mediaEnabled", maturity: "beta", kind: "setting", source: src("apps/server/src/settings.ts", 2) };
    const bare = (slug: string, entities: Id[] = [], flags: Id[] = []): Feature => ({ id: makeEntityId("feature", slug), slug, title: slug, seeds: [], workspaces: [], modules: [], entities, flows: [], ...(flags.length ? { flags } : {}), tier: "internal" });
    const features = [bare("workflow", [workflowRoute.id]), bare("voice"), bare("media", [], [betaFlag.id]), bare("unrelated")];
    const step = (id: string, title: string, routePath?: string) => ({ id, title, ...(routePath ? { route: routePath } : {}), images: {} });
    const visualFlows: VisualFlow[] = [{ id: "product-tour", title: "Product tour", source: "capture", steps: [step("workflows", "Workflows", "/workflows"), step("voice", "Voice"), step("labs", "Labs", "/settings/labs"), step("onboarding", "Onboarding", "/onboarding"), step("root", "Root", "/")] }];
    const linked = linkFeatureVisuals({ features, visualFlows, entities: [workflowRoute], featureFlags: [betaFlag] });
    const bySlug = new Map(linked.map((feature) => [feature.slug, feature]));
    expect(bySlug.get("workflow")?.visuals?.[0]).toMatchObject({ flowId: "product-tour", stepId: "workflows", route: "/workflows" });
    expect(bySlug.get("workflow")?.tier).toBe("product");
    expect(bySlug.get("voice")?.visuals?.map((visual) => visual.stepId)).toEqual(["voice"]);
    expect(bySlug.get("voice")?.tier).toBe("product");
    expect(bySlug.get("media")?.visuals?.map((visual) => visual.stepId)).toEqual(["labs"]);
    expect(bySlug.get("unrelated")?.visuals).toBeUndefined();
    expect(bySlug.get("unrelated")?.visuals?.some((visual) => visual.stepId === "root")).not.toBe(true);
  });

  it("is deterministic with canonical serialization across reversed inputs", () => {
    const fixture = productFixture();
    const flag: FeatureFlag = { id: makeEntityId("feature-flag", "workflowsEnabled"), key: "workflowsEnabled", label: "Workflows", maturity: "beta", kind: "setting", source: src("apps/server/src/settings.ts", 2), gates: [src("apps/server/src/workflows/handlers.ts", 8)] };
    const forward = harness(fixture.entities, fixture.links, [fixture.machine], [fixture.flow], fixture.docs, [], [], [flag]).features;
    const reverse = harness([...fixture.entities].reverse(), [...fixture.links].reverse(), [fixture.machine], [fixture.flow], fixture.docs, [], [], [flag]).features;
    expect(canonicalStringify(reverse)).toBe(canonicalStringify(forward));
  });

  it("serializes visual links deterministically across repeated and reversed runs", () => {
    const routeEntity: RefEntity = { id: makeEntityId("route", "/workflows"), kind: "route", name: "Workflows", path: "/workflows", source: src("apps/web/src/routes.tsx", 1), workspace: ws.web };
    const feature: Feature = { id: makeEntityId("feature", "workflow"), slug: "workflow", title: "Workflows", seeds: [], workspaces: [], modules: [], entities: [routeEntity.id], flows: [], tier: "internal" };
    const visualFlows: VisualFlow[] = [{ id: "product-tour", title: "Product tour", source: "capture", steps: [{ id: "workflows", title: "Workflows", route: "/workflows", images: {} }] }];
    const first = linkFeatureVisuals({ features: [feature], visualFlows, entities: [routeEntity] });
    const second = linkFeatureVisuals({ features: [feature], visualFlows, entities: [routeEntity] });
    expect(canonicalStringify(second)).toBe(canonicalStringify(first));
    const reversed = linkFeatureVisuals({ features: [feature], visualFlows: [{ ...visualFlows[0]!, steps: [...visualFlows[0]!.steps].reverse() }], entities: [routeEntity] });
    expect(canonicalStringify(reversed)).toBe(canonicalStringify(first));
  });
});

describe("adversarial flag, visual, and predicate regressions", () => {
  it("drops only getter/setter/boolean helper predicates while preserving product domains", () => {
    const names = ["reset-password.create", "build-cache.refresh", "update-channel.publish", "get-wsl-state.read", "set-wsl-only.write", "is-custom-theme.check"];
    const entities = names.map((name) => rpc(name, `packages/contracts/src/${name}.ts`));
    const links = entities.flatMap((entity) => [link(entity.id, "define", entity.source.path), link(entity.id, "handle", `apps/server/src/${entity.name}.ts`)]);
    const result = harness(entities, links, [], []);
    const slugs = result.features.map((feature) => feature.slug);
    expect(slugs).toEqual(expect.arrayContaining(["reset-password", "build-cache", "update-channel"]));
    expect(slugs).not.toEqual(expect.arrayContaining(["get-wsl-state", "set-wsl-only", "is-custom-theme"]));
  });

  it("does not retitle or re-summarize a feature from an incidental mismatched flag", () => {
    const fixture = productFixture();
    const flag: FeatureFlag = { id: makeEntityId("feature-flag", "alphaPanel"), key: "alphaPanel", label: "Alpha panel", description: "incidental alpha panel copy.", kind: "setting", source: src("apps/server/src/settings.ts", 2), gates: [src("apps/server/src/workflows/handlers.ts", 8), src("apps/web/src/workflows/client.ts", 9)] };
    const result = harness(fixture.entities, fixture.links, [fixture.machine], [fixture.flow], fixture.docs, [], [], [flag]);
    const workflow = result.features.find((feature) => feature.slug === "workflow");
    expect(workflow?.flags).toEqual([flag.id]);
    expect(workflow?.title).toBe("Workflow");
    expect(workflow?.summary).not.toContain("alpha panel");
  });

  it("keeps shared flag hubs out of seed evidence and prevents cross-flag leakage", () => {
    const shared = "apps/web/src/settings-panel.tsx";
    const flag = (key: string, own: string): FeatureFlag => ({ id: makeEntityId("feature-flag", key), key, maturity: "beta", kind: "setting", source: src("apps/server/src/settings.ts", 2), gates: [src(shared, 1), src(own, 2)] });
    const flags = [flag("alphaBoardsEnabled", "apps/web/src/alpha.tsx"), flag("betaBoardsEnabled", "apps/web/src/beta.tsx"), flag("gammaBoardsEnabled", "apps/web/src/gamma.tsx")];
    const result = harness([], [], [], [], [], [], [], flags);
    for (const feature of result.features) expect(feature.flags ?? []).toHaveLength(1);
    expect(result.features.flatMap((feature) => feature.flags ?? [])).toHaveLength(3);
  });

  it("does not use parent layout routes as visual prefix evidence", () => {
    const layout: RefEntity = { id: makeEntityId("route", "/settings"), kind: "route", name: "Settings", path: "/settings", layout: true, source: src("apps/web/src/settings.tsx", 1), workspace: ws.web };
    const feature: Feature = { id: makeEntityId("feature", "voice"), slug: "voice", title: "Voice", seeds: [], workspaces: [], modules: [], entities: [layout.id], flows: [], tier: "internal" };
    const visualFlows: VisualFlow[] = [{ id: "tour", title: "Tour", source: "capture", steps: [{ id: "screen", title: "Settings screen", route: "/settings/voice", images: {} }] }];
    const linked = linkFeatureVisuals({ features: [feature], visualFlows, entities: [layout] });
    expect(linked[0]?.visuals).toBeUndefined();
  });
});
