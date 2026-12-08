import { computeShapeHash, makeEntityId, type Feature, type Flow, type History, type Id, type RefEntity, type StateMachine, type Workspace } from "@everdoc/ir";
import { resolveConfig } from "@everdoc/sdk";
import { describe, expect, it } from "vitest";
import { buildFeatureChangelog, isSemverTag } from "../src/changelog.js";
import { buildFeatures } from "../src/features.js";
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

function harness(entities: RefEntity[], links: ResolvedLink[], stateMachines: StateMachine[], flows: Flow[], docs: any[] = [], files: string[] = [], imports: { from: string; to: string; line: number }[] = []) {
  const moduleIds = new Map<string, Id>();
  for (const path of new Set([...entities.map((entity) => entity.source.path), ...links.map((link) => link.source.path), ...stateMachines.map((machine) => machine.source.path)])) moduleIds.set(path, `module:${path}` as Id);
  const graph = {
    nodes: [...moduleIds].map(([path, id]) => ({ id, kind: "module" as const, label: path, source: src(path) })),
    nodes_: new Map([...moduleIds].map(([path, id]) => [id, { id, kind: "module" as const, label: path, source: src(path) }])),
    edges: [],
    views: [],
    moduleNodeOf: (path: string) => moduleIds.get(path),
  } as unknown as BuiltGraph;
  const workspaceOf = (path: string) => workspaces.find((workspace) => path === workspace.path || path.startsWith(`${workspace.path}/`));
  return buildFeatures({ config, workspaces, entities, links, imports, graph, flows, stateMachines, docs, files, workspaceOf });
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
    expect(feature?.summary).toContain("state machine");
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
    buildFeatureChangelog({ history, features: [feature], files: result.files, changeLog: [{ sha: "c".repeat(40), subject: "fix: workflow service edge case", date: "2026-01-05T00:00:00Z", files: [implementationFile], changes: {} }] });
    expect(history.commits[0]?.features).toEqual([feature.id]);
    expect(history.changelog?.[0]?.groups[0]?.slug).toBe("workflow");
    expect(history.changelog?.[0]?.platform ?? []).toEqual([]);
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

describe("buildFeatureChangelog", () => {
  it("down-weights shared infrastructure paths and populates commit/feature attribution", () => {
    const feature = bareFeature("workflows");
    const history: History = { releases: [], commits: [{ sha: "a".repeat(40), subject: "feat: improve workflows", date: "2026-01-03T00:00:00Z", type: "feat" as const }] };
    const files = new Map([
      ["apps/server/src/workflows/handlers.ts", new Map([[feature.id, 10]])],
      ["packages/ui/components/button.tsx", new Map([[feature.id, 10]])],
    ]);
    buildFeatureChangelog({ history, features: [feature], files, changeLog: [{ sha: "a".repeat(40), subject: "feat: improve workflows", date: "2026-01-03T00:00:00Z", files: ["apps/server/src/workflows/handlers.ts", "packages/ui/components/ui/button.tsx"], changes: {} }] });
    expect(history.commits[0]?.features).toEqual([feature.id]);
    expect(feature.recentCommits?.[0]?.sha).toBe("a".repeat(40));
    expect(feature.lastChangedAt).toBe("2026-01-03T00:00:00Z");
    expect(history.changelog?.[0]?.groups[0]?.features).toHaveLength(1);
  });

  it("rolls high-entropy commits up to platform instead of duplicating them into every feature", () => {
    const features = [bareFeature("alpha"), bareFeature("beta"), bareFeature("gamma"), bareFeature("delta")];
    const files: Map<string, Map<Id, number>> = new Map(features.map((feature, index) => [`packages/p${index}/src/file.ts`, new Map([[feature.id, 10]])] as const));
    const touched = Array.from({ length: 21 }, (_, index) => `packages/p${index % 4}/src/file${index}.ts`);
    for (const file of touched) if (!files.has(file)) files.set(file, new Map([[features[Number(file.match(/p(\d)/)?.[1] ?? 0)]!.id, 10]]));
    const history: History = { releases: [], commits: [{ sha: "b".repeat(40), subject: "chore: repository-wide cleanup", date: "2026-01-04T00:00:00Z", type: "chore" as const }] };
    buildFeatureChangelog({ history, features, files, changeLog: [{ sha: "b".repeat(40), subject: "chore: repository-wide cleanup", date: "2026-01-04T00:00:00Z", files: touched, changes: {} }] });
    expect(history.commits[0]?.features).toBeUndefined();
    expect(history.changelog?.[0]?.platform?.[0]?.sha).toBe("b".repeat(40));
    expect(history.changelog?.[0]?.groups).toEqual([]);
  });

  it("filters non-semver CI/build artifact tags", () => {
    expect(isSemverTag("v1.2.3")).toBe(true);
    expect(isSemverTag("1.2.3")).toBe(true);
    expect(isSemverTag("build-2026-01-01")).toBe(false);
    expect(isSemverTag("nightly")).toBe(false);
  });
});
