import { computeShapeHash, makeEntityId, type ChangelogBucket, type Feature, type FeatureDiff, type FeatureFlag, type RefEntity, type Snapshot, type SnapshotDiff, type StateMachine, type TypeShape } from "@everdoc/ir";
import { renderMarkdownPages } from "@everdoc/llms";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { buildSnapshot } from "../../ir/test/fixture.js";
import { buildSearchIndex, channelContext, groupSearchResults, packSearchIndex, planSite, searchItems, unpackSearchIndex, type SiteData } from "../src/index.js";
import { featureDetail, featureFacts, featureFlags, flagsMaturity, rankFeatures } from "../src/lib/features.js";
import { sidebarGroups } from "../src/lib/sidebar.js";
import { drawableStateMachine, labelBox, layoutStateMachine, MAX_DIAGRAM_STATES, mergedEventLabel, overlaps, type StateLayout } from "../src/lib/state-diagram.js";
import { MAX_EMPTY_QUERY_FEATURES } from "../src/lib/search-query.js";
import { CompareFeatures } from "../src/views/compare.js";
import { FeatureBody, FeatureHero, FeaturesIndex, featureModel, MAX_FEATURE_MODULES, MAX_FEATURE_ROWS, MAX_FEATURE_SCHEMAS, MAX_FLAG_GATES } from "../src/views/features.js";
import { HomeBody, HomeHero } from "../src/views/home.js";
import { ChangesView } from "../src/views/project.js";

const ws = { web: makeEntityId("workspace", "@acme/web"), server: makeEntityId("workspace", "@acme/server") };
const src = (path: string, line = 1) => ({ path, line });
const tableShape: TypeShape = { kind: "object", fields: [{ name: "id", type: { kind: "primitive", name: "string" } }, { name: "status", type: { kind: "primitive", name: "string" } }] };

const ids = {
  rpcCreate: makeEntityId("rpc", "workflows.create"),
  rpcRun: makeEntityId("rpc", "workflows.run"),
  http: makeEntityId("http-route", "GET", "/api/workflows/:id"),
  route: makeEntityId("route", "/workflows/$id"),
  runs: makeEntityId("schema", "db-table", "workflow_runs"),
  payload: makeEntityId("schema", "Workflow"),
  env: makeEntityId("env-var", "WORKFLOW_CONCURRENCY"),
  machine: makeEntityId("state-machine", "RunStatus", "apps/server/src/workflows/machine.ts"),
  flow: makeEntityId("flow", "run-workflow"),
  workflow: makeEntityId("feature", "workflow"),
  billing: makeEntityId("feature", "billing"),
  legacy: makeEntityId("feature", "legacy"),
};

const workflowEntities: RefEntity[] = [
  { id: ids.rpcCreate, kind: "rpc", name: "workflows.create", method: "workflows.create", namespace: "workflows", source: src("apps/server/src/workflows/router.ts", 9), workspace: ws.server },
  { id: ids.rpcRun, kind: "rpc", name: "workflows.run", method: "workflows.run", namespace: "workflows", source: src("apps/server/src/workflows/router.ts", 10), workspace: ws.server },
  { id: ids.http, kind: "http-route", name: "GET /api/workflows/:id", method: "GET", path: "/api/workflows/:id", source: src("apps/server/src/index.ts", 6), workspace: ws.server },
  { id: ids.route, kind: "route", name: "/workflows/$id", path: "/workflows/$id", source: src("apps/web/src/routes/workflows.$id.tsx"), workspace: ws.web },
  { id: ids.runs, kind: "schema", name: "workflow_runs", source: src("apps/server/migrations/001_init.sql", 3), workspace: ws.server, shape: tableShape, shapeHash: computeShapeHash(tableShape), tags: ["database", "db-table"], attributes: { dialect: "sqlite", readers: 2, writers: 1 } },
  { id: ids.payload, kind: "schema", name: "Workflow", source: src("packages/contracts/src/workflows.ts", 3), shape: tableShape, shapeHash: computeShapeHash(tableShape) },
  { id: ids.env, kind: "env-var", name: "WORKFLOW_CONCURRENCY", source: src("apps/server/src/workflows/router.ts", 6), workspace: ws.server, required: true },
];

const machine: StateMachine = {
  id: ids.machine,
  name: "RunStatus",
  source: src("apps/server/src/workflows/machine.ts", 2),
  workspace: ws.server,
  states: ["cancelled", "failed", "paused", "queued", "running", "succeeded"],
  initialStates: ["queued"],
  transitions: [
    { from: "queued", to: "running", event: "start", source: src("apps/server/src/workflows/machine.ts", 7) },
    { from: "queued", to: "cancelled", event: "cancel", source: src("apps/server/src/workflows/machine.ts", 8) },
    { from: "running", to: "paused", event: "pause", source: src("apps/server/src/workflows/machine.ts", 11) },
    { from: "running", to: "succeeded", event: "finish", source: src("apps/server/src/workflows/machine.ts", 12) },
    { from: "running", to: "failed", event: "fail", source: src("apps/server/src/workflows/machine.ts", 13) },
    { from: "running", to: "running", source: src("apps/server/src/workflows/machine.ts", 14) },
    { from: "paused", to: "running", event: "resume", source: src("apps/server/src/workflows/machine.ts", 16) },
    { from: "paused", to: "cancelled", event: "cancel", source: src("apps/server/src/workflows/machine.ts", 17) },
    { from: "failed", to: "queued", event: "retry", source: src("apps/server/src/workflows/machine.ts", 20) },
  ],
};

const workflow: Feature = {
  id: ids.workflow,
  slug: "workflow",
  title: "Workflow",
  summary: "2 workspaces · 7 entities · 4 protocol entries · 1 table · 1 state machine · 1 flow",
  seeds: [
    { kind: "rpc-namespace", value: "workflows" },
    { kind: "http-prefix", value: "/api/workflows" },
  ],
  workspaces: [ws.server, ws.web],
  modules: [],
  entities: workflowEntities.map((entity) => entity.id),
  flows: [ids.flow],
  tables: [ids.runs],
  stateMachines: [ids.machine],
  docs: [makeEntityId("doc", "README.md")],
  recentCommits: [{ sha: "a".repeat(40), subject: "feat(workflows): cron schedules (#24)", date: "2026-11-02T12:00:00Z", type: "feat", pr: 24 }],
  score: 90,
};
const billing: Feature = { id: ids.billing, slug: "billing", title: "Billing", seeds: [{ kind: "rpc-namespace", value: "billing" }], workspaces: [ws.server], modules: [], entities: [], flows: [], score: 40 };

const changelog: ChangelogBucket[] = [
  {
    id: "window:2026-W45",
    kind: "window",
    label: "2026-W45",
    date: "2026-11-02T12:00:00Z",
    from: "2026-11-02T12:00:00Z",
    to: "2026-11-04T12:00:00Z",
    groups: [{ featureId: ids.workflow, slug: "workflow", title: "Workflow", breaking: [], features: [{ sha: "a".repeat(40), subject: "feat(workflows): cron schedules (#24)", date: "2026-11-02T12:00:00Z", type: "feat", pr: 24 }], fixes: [{ sha: "b".repeat(40), subject: "fix(workflows): cap retries", date: "2026-11-03T12:00:00Z", type: "fix" }], other: [] }],
    platform: [{ sha: "c".repeat(40), subject: "chore: bump deps", date: "2026-11-04T12:00:00Z", type: "chore" }],
    counts: { commits: 3, breaking: 0, features: 1, fixes: 1 },
  },
  {
    id: "release:v1.0.0",
    kind: "release",
    label: "v1.0.0",
    date: "2026-11-01",
    tag: "v1.0.0",
    url: "https://github.com/acme/acme/releases/tag/v1.0.0",
    groups: [{ featureId: ids.billing, slug: "billing", title: "Billing", breaking: [{ sha: "d".repeat(40), subject: "feat(billing)!: late fees", date: "2026-11-01T10:00:00Z", type: "feat", breaking: true }], features: [], fixes: [], other: [] }],
    counts: { commits: 1, breaking: 1, features: 1, fixes: 0 },
  },
];

function featured(overrides: Partial<Snapshot> = {}): Snapshot {
  const base = buildSnapshot();
  const flow = { ...base.flows[0], id: ids.flow, title: "Run workflow" } as Snapshot["flows"][number];
  return buildSnapshot({
    entities: [...base.entities, ...workflowEntities],
    flows: [...base.flows, flow],
    stateMachines: [machine],
    features: [billing, workflow],
    history: { ...(base.history as NonNullable<Snapshot["history"]>), changelog },
    ...overrides,
  });
}

const headSnapshot = featured({ meta: { ...buildSnapshot().meta, channel: "nightly", ref: "main", commit: "f".repeat(40) } });
const baseSnapshot = featured({ features: [{ ...workflow, entities: workflow.entities.filter((id) => id !== ids.rpcRun), tables: [] }, { ...billing, id: ids.legacy, slug: "legacy", title: "Legacy exports" }] });

const featureDiffs: FeatureDiff[] = [
  { id: ids.workflow, slug: "workflow", title: "Workflow", status: "expanded", addedEntities: [ids.rpcRun], removedEntities: [], addedFlows: [], addedTables: [ids.runs], addedStateMachines: [], headline: "+1 entity · +1 table", evidence: [{ sha: "a".repeat(40), subject: "feat(workflows): cron schedules (#24)", pr: 24, match: "file" }] },
  { id: ids.billing, slug: "billing", title: "Billing", status: "added", addedEntities: [], removedEntities: [], addedFlows: [], addedTables: [], addedStateMachines: [], headline: "feature added", evidence: [] },
  { id: ids.legacy, slug: "legacy", title: "Legacy exports", status: "removed", addedEntities: [], removedEntities: [], addedFlows: [], addedTables: [], addedStateMachines: [], headline: "feature removed", evidence: [] },
];

function diffOf(features?: FeatureDiff[]): SnapshotDiff {
  return {
    schemaVersion: 1,
    base: { commit: baseSnapshot.meta.commit, ref: "v1.0.0", channel: "stable", contentHash: baseSnapshot.contentHash },
    head: { commit: headSnapshot.meta.commit, ref: "main", channel: "nightly", contentHash: headSnapshot.contentHash },
    identical: false,
    headline: "+1 RPC · 2 features",
    summary: {
      entities: { added: 1, removed: 0, modified: 0, renamed: 0, moved: 0 },
      severity: { breaking: 0, notable: 1, patch: 0 },
      byKind: {},
      graph: { nodesAdded: 0, nodesRemoved: 0, edgesAdded: 0, edgesRemoved: 0, layerViolationsIntroduced: 0 },
      flows: { added: 0, removed: 0, modified: 0 },
      docs: { becameStale: 0, fixed: 0 },
    },
    entities: [],
    graph: { nodesAdded: [], nodesRemoved: [], edgesAdded: [], edgesRemoved: [], layerViolations: [] },
    flows: { added: [], removed: [], modified: [] },
    docs: { added: [], removed: [], becameStale: [], fixed: [] },
    commits: { source: "git", base: baseSnapshot.meta.commit, head: headSnapshot.meta.commit, total: 3, cited: 1 },
    notes: [],
    ...(features ? { features } : {}),
  };
}

function site(channels: Array<{ name: string; label: string; snapshot: Snapshot }>, diffs: SnapshotDiff[] = []): SiteData {
  return { channels, diffs, manifest: { title: "Acme Atlas", channels: [], compare: [] } } as unknown as SiteData;
}

const twoChannels = () => site([{ name: "stable", label: "Stable", snapshot: baseSnapshot }, { name: "nightly", label: "Nightly", snapshot: headSnapshot }], [diffOf(featureDiffs)]);
const plain = () => site([{ name: "stable", label: "Stable", snapshot: buildSnapshot() }]);
const html = (element: Parameters<typeof renderToStaticMarkup>[0]) => renderToStaticMarkup(element);


/** Pairs of label boxes that overlap each other, a state box, or a start marker. */
function labelCollisions(layout: StateLayout): string[] {
  const out: string[] = [];
  const labels = layout.edges.filter((edge) => edge.label).map((edge) => ({ name: `${edge.from}→${edge.to}:${edge.label}`, box: labelBox(edge) }));
  const states = layout.nodes.map((node) => ({ name: node.name, box: { left: node.x, right: node.x + node.w, top: node.y, bottom: node.y + node.h } }));
  for (let a = 0; a < labels.length; a++) {
    const label = labels[a] as (typeof labels)[number];
    for (const other of labels.slice(a + 1)) if (overlaps(label.box, other.box)) out.push(`${label.name} × ${other.name}`);
    for (const state of states) if (overlaps(label.box, state.box)) out.push(`${label.name} × state ${state.name}`);
    for (const start of layout.starts) if (overlaps(label.box, { left: start.cx - 5, right: start.cx + 5, top: start.cy - 5, bottom: start.cy + 30 })) out.push(`${label.name} × start`);
  }
  return out;
}

/** Points sampled along an SVG path made of M, L, V, C, and Q commands. */
function samplePath(d: string): Array<[number, number]> {
  const points: Array<[number, number]> = [];
  let x = 0;
  let y = 0;
  for (const [, command, args] of d.matchAll(/([MLVCQ])([^MLVCQ]*)/g)) {
    const n = (args ?? "").trim().split(/[\s,]+/).filter(Boolean).map(Number);
    const steps = 24;
    if (command === "M") [x, y] = [n[0] as number, n[1] as number];
    else if (command === "V" || command === "L") {
      const [tx, ty] = command === "V" ? [x, n[0] as number] : [n[0] as number, n[1] as number];
      for (let i = 1; i <= steps; i++) points.push([x + ((tx - x) * i) / steps, y + ((ty - y) * i) / steps]);
      [x, y] = [tx, ty];
    } else if (command === "Q") {
      const [qx, qy, tx, ty] = n as [number, number, number, number];
      for (let i = 1; i <= steps; i++) {
        const t = i / steps;
        points.push([(1 - t) ** 2 * x + 2 * (1 - t) * t * qx + t * t * tx, (1 - t) ** 2 * y + 2 * (1 - t) * t * qy + t * t * ty]);
      }
      [x, y] = [tx, ty];
    } else if (command === "C") {
      const [ax, ay, bx, by, tx, ty] = n as [number, number, number, number, number, number];
      for (let i = 1; i <= steps; i++) {
        const t = i / steps;
        const u = 1 - t;
        points.push([u ** 3 * x + 3 * u * u * t * ax + 3 * u * t * t * bx + t ** 3 * tx, u ** 3 * y + 3 * u * u * t * ay + 3 * u * t * t * by + t ** 3 * ty]);
      }
      [x, y] = [tx, ty];
    }
  }
  return points;
}

/** Edges that pass through the inside of any state box (endpoints sit on borders, so a 1px inset is clear). */
function edgeCrossings(layout: StateLayout): string[] {
  const out: string[] = [];
  for (const edge of layout.edges) {
    for (const node of layout.nodes) {
      if (samplePath(edge.d).some(([x, y]) => x > node.x + 1 && x < node.x + node.w - 1 && y > node.y + 1 && y < node.y + node.h - 1)) out.push(`${edge.from}→${edge.to} crosses ${node.name}`);
    }
  }
  return out;
}

describe("feature routes and navigation", () => {
  it("plans /features and /features/<slug> with Markdown siblings, ranked by score", () => {
    const plan = planSite(twoChannels());
    const routes = plan.routes.filter((route) => route.channel === "nightly" && (route.kind === "features" || route.kind === "feature"));
    expect(routes.map((route) => [route.path, route.kind, route.md])).toEqual([
      ["nightly/features", "features", "nightly/features.md"],
      ["nightly/features/workflow", "feature", "nightly/features/workflow.md"],
      ["nightly/features/billing", "feature", "nightly/features/billing.md"],
    ]);
  });

  it("plans no feature pages, and no sidebar entry, for snapshots without features", () => {
    const data = plain();
    expect(planSite(data).routes.filter((route) => route.kind === "features" || route.kind === "feature")).toEqual([]);
    const explore = sidebarGroups(channelContext(data, "stable"), { sub: "", compares: [] })[0];
    expect(explore?.items.map((item) => item.label)).toEqual(["Overview", "Architecture", "Flows", "Findings", "Insights", "Suggested rules"]);
  });

  it("lists Features with its count right after Architecture, active on feature pages", () => {
    const ctx = channelContext(twoChannels(), "nightly");
    const groups = sidebarGroups(ctx, { sub: "features/workflow", compares: [{ pair: "stable...nightly", label: "stable → nightly" }] });
    expect(groups[0]?.items.slice(0, 4).map((item) => item.label)).toEqual(["Overview", "Architecture", "Features", "Flows"]);
    expect(groups[0]?.items[2]).toEqual({ href: "/nightly/features", label: "Features", count: 2, active: true });
    expect(groups[2]?.items.at(-1)).toEqual({ href: "/compare/stable...nightly", label: "Compare", detail: "stable...nightly" });
  });

  it("resolves feature links by ID or slug, and nothing for unknown features", () => {
    const ctx = channelContext(twoChannels(), "nightly");
    expect(ctx.featureHref(ids.workflow)).toBe("/nightly/features/workflow");
    expect(ctx.featureHref("billing")).toBe("/nightly/features/billing");
    expect(ctx.featureHref("feature:missing")).toBeUndefined();
    expect(channelContext(plain(), "stable").featureHref("workflow")).toBeUndefined();
  });
});

describe("feature view model", () => {
  it("counts the API surface by protocol, tables, state machines, and flows", () => {
    const ctx = channelContext(twoChannels(), "nightly");
    const facts = featureFacts(workflow, ctx.entities, ctx.snapshot);
    expect(facts.surface.map((item) => [item.key, item.count])).toEqual([["route", 1], ["rpc", 2], ["http", 1]]);
    expect([facts.apis, facts.tables, facts.machines, facts.flows]).toEqual([4, 1, 1, 1]);
    expect(featureDetail(facts)).toBe("2 workspaces · 1 UI route · 2 RPCs · 1 HTTP route · 1 table · 1 state machine · 1 flow");
    expect(rankFeatures([billing, workflow]).map((feature) => feature.slug)).toEqual(["workflow", "billing"]);
  });
});

describe("feature pages", () => {
  it("renders the index ranked by score as showcase cards with a description, diff pills, and a quiet footer", () => {
    const markup = html(createElement(FeaturesIndex, { ctx: channelContext(twoChannels(), "nightly") }));
    expect(markup.indexOf(">Workflow<")).toBeLessThan(markup.indexOf(">Billing<"));
    expect(markup).toContain('href="/nightly/features/workflow"');
    expect(markup).toContain('title="Expanded since Stable: +1 entity · +1 table"');
    expect(markup).toContain('title="New since Stable: feature added"');
    // The extracted summary is the description; the footer names where the feature starts and its API count.
    expect(markup).toContain('<p class="ft-pdesc">2 workspaces · 7 entities · 4 protocol entries · 1 table · 1 state machine · 1 flow</p>');
    expect(markup).toContain('<p class="ft-pfoot"><code>/workflows/$id</code><span>3 APIs</span></p>');
    // Billing has no summary: it is described by what it was clustered from.
    expect(markup).toContain('Clustered from <code class="ui-site-2">billing</code> RPCs.');
    expect(markup).toContain('href="/compare/stable...nightly#features"');
  });

  it("renders the vertical slice: routes, API, tables with reader/writer context, an SVG state machine, config, flows, docs, and changes", () => {
    const ctx = channelContext(twoChannels(), "nightly");
    const model = featureModel(ctx, workflow);
    expect(model.sections.map((section) => section.id)).toEqual(["enable", "slice", "state-machines", "changes", "technical-reference"]);
    expect(model.technical.map((section) => section.id)).toEqual(["entrypoints", "api", "persistence", "flows", "implementation", "configuration", "related", "seeds"]);
    const markup = html(createElement("div", null, createElement(FeatureHero, { ctx, model }), createElement(FeatureBody, { ctx, model, md: "nightly/features/workflow.md" })));
    expect(markup).toContain('<h3 id="api"');
    expect(markup).toContain("/workflows/$id");
    expect(markup).toContain("workflows.create");
    expect(markup).toContain("2 columns · 2 readers · 1 writer · sqlite");
    expect(markup).toContain('<svg class="sm-svg" role="img"');
    expect(markup).toContain('<title id="sm0t">State machine RunStatus: 6 states, 9 transitions</title>');
    expect(markup).toContain('class="sm-start"');
    expect(markup).toContain(">resume</text>");
    expect(markup).toContain("stateDiagram-v2");
    expect(markup).toContain("WORKFLOW_CONCURRENCY");
    expect(markup).toContain("required · server");
    expect(markup).toContain(`href="${ctx.flowHref(ids.flow)}"`);
    expect(markup).toContain("feat(workflows): cron schedules (#24)");
    // The change against the base channel links to the comparison, with its evidence.
    expect(markup).toContain('href="/compare/stable...nightly#features"');
    expect(markup).toContain("+1 entity · +1 table");
    // Entities new since the base channel are marked.
    expect(markup.match(/aria-label="Added"/g)?.length).toBeGreaterThanOrEqual(2);
  });
});

describe("feature page honesty", () => {
  it("links real module directories and leaves synthetic buckets like (root) and (other) unlinked", () => {
    const base = buildSnapshot();
    const modules = [makeEntityId("module", "@acme/server", "(root)"), makeEntityId("module", "@acme/server", "src/workflows"), makeEntityId("module", "@acme/web", "(other)")];
    const nodes = [
      { id: modules[0] as string, kind: "module" as const, label: "(root)", workspace: ws.server },
      { id: modules[1] as string, kind: "module" as const, label: "src/workflows", workspace: ws.server },
      { id: modules[2] as string, kind: "module" as const, label: "(other)", workspace: ws.web },
    ];
    const snapshot = featured({ graph: { ...base.graph, nodes: [...base.graph.nodes, ...nodes] }, features: [{ ...workflow, modules }] });
    const ctx = channelContext(site([{ name: "stable", label: "Stable", snapshot }]), "stable");
    const markup = html(createElement(FeatureBody, { ctx, model: featureModel(ctx, snapshot.features?.[0] as Feature) }));
    expect(markup).toContain('<span class="fd-src">(root)</span>');
    expect(markup).toContain('<span class="fd-src">(other)</span>');
    expect(markup).not.toMatch(/href="[^"]*\(root\)/);
    expect(markup).not.toMatch(/href="[^"]*\(other\)/);
    expect(markup).toContain(`href="https://github.com/acme/acme/blob/${snapshot.meta.commit}/apps/server/src/workflows"`);
  });

  it("claims the Markdown page only for sections whose full list features/<slug>.md renders", () => {
    const base = buildSnapshot();
    const extra = (count: number, make: (index: number) => RefEntity) => Array.from({ length: count }, (_, index) => make(index));
    const rpcs = extra(MAX_FEATURE_ROWS + 5, (index) => ({ id: makeEntityId("rpc", `jobs.m${String(index).padStart(2, "0")}`), kind: "rpc", name: `jobs.m${String(index).padStart(2, "0")}`, method: `jobs.m${String(index).padStart(2, "0")}`, source: src("apps/server/src/jobs.ts", index + 1), workspace: ws.server }));
    const schemas = extra(MAX_FEATURE_SCHEMAS + 3, (index) => ({ id: makeEntityId("schema", `JobShape${index}`), kind: "schema", name: `JobShape${index}`, source: src("packages/contracts/src/jobs.ts", index + 1), shape: tableShape, shapeHash: computeShapeHash(tableShape) }));
    const modules = Array.from({ length: MAX_FEATURE_MODULES + 4 }, (_, index) => makeEntityId("module", "@acme/server", `src/jobs/m${index}`));
    const nodes = modules.map((id, index) => ({ id, kind: "module" as const, label: `src/jobs/m${index}`, workspace: ws.server }));
    const jobs: Feature = { id: makeEntityId("feature", "jobs"), slug: "jobs", title: "Jobs", seeds: [{ kind: "rpc-namespace", value: "jobs" }], workspaces: [ws.server], modules, entities: [...rpcs, ...schemas].map((entity) => entity.id), flows: [], score: 10 };
    const snapshot = buildSnapshot({ entities: [...base.entities, ...rpcs, ...schemas], graph: { ...base.graph, nodes: [...base.graph.nodes, ...nodes] }, features: [jobs] });
    const ctx = channelContext(site([{ name: "stable", label: "Stable", snapshot }]), "stable");
    const model = featureModel(ctx, jobs);
    const markup = html(createElement(FeatureBody, { ctx, model, md: "stable/features/jobs.md" }));
    const markdown = renderMarkdownPages(snapshot)["features/jobs.md"] as string;
    // Each "+N more … in the Markdown page" belongs to a section; that section's every entry is in the Markdown page.
    const claims = [...markup.matchAll(/the Markdown page<\/a>/g)].map((match) => [...markup.slice(0, match.index).matchAll(/<h[23] id="([^"]+)"/g)].at(-1)?.[1]);
    expect(claims).toEqual(["api"]);
    const listed: Record<string, string[]> = { entrypoints: model.facts.routes.map((entity) => entity.name), api: model.facts.endpoints.map((entity) => entity.name), persistence: model.facts.tableEntities.map((entity) => entity.name), configuration: model.facts.config.map((entity) => entity.name), flows: model.flows.map((flow) => flow.title) };
    for (const section of claims) for (const name of listed[section as string] ?? ["(unlisted section)"]) expect(markdown, `${section}: ${name}`).toContain(name);
    // Modules and non-table schemas are only counted in the Markdown page, so their rest is a plain count.
    expect(markup).toContain(">+4 more modules</p>");
    expect(markup).toContain(">+3 more</span>");
    expect(markdown).not.toContain("src/jobs/m43");
    expect(markdown).not.toContain("JobShape20");
  });

  it("leaves the How it works schematic, and its outline entry, out of an empty feature", () => {
    const empty: Feature = { id: makeEntityId("feature", "empty"), slug: "empty", title: "Empty", seeds: [], workspaces: [], modules: [], entities: [], flows: [] };
    const snapshot = featured({ features: [empty, workflow] });
    const ctx = channelContext(site([{ name: "stable", label: "Stable", snapshot }]), "stable");
    const model = featureModel(ctx, empty);
    // Only the (empty) technical reference remains, so the hero's jump link still has a target.
    expect(model.sections).toEqual([{ id: "technical-reference", label: "Technical reference" }]);
    expect(model.technical).toEqual([]);
    const markup = html(createElement(FeatureBody, { ctx, model }));
    expect(markup).not.toContain('id="slice"');
    expect(markup).not.toContain("<svg");
    expect(markup).toContain('id="technical-reference"');
    expect(featureModel(ctx, workflow).sections.map((section) => section.id)).toContain("slice");
  });
});

describe("feature flags and AI summaries", () => {
  const gates = Array.from({ length: MAX_FLAG_GATES + 2 }, (_, index) => src(`apps/web/src/workflows/gate${index}.tsx`, index + 4));
  const flagIds = { builder: makeEntityId("feature-flag", "workflowBuilder"), env: makeEntityId("feature-flag", "WORKFLOW_RUNNER") };
  const builder: FeatureFlag = {
    id: flagIds.builder,
    key: "workflowBuilder",
    label: "Workflow builder",
    description: "Beta: compose multi-step workflows from the sidebar.",
    defaultValue: false,
    maturity: "beta",
    kind: "setting",
    source: src("packages/contracts/src/settings.ts", 12),
    gates,
  };
  const runner: FeatureFlag = { id: flagIds.env, key: "WORKFLOW_RUNNER", defaultValue: "local", kind: "env", source: src("apps/server/src/workflows/runner.ts", 3) };
  const flagged = (flags: FeatureFlag[] = [builder, runner], ids: string[] = [flagIds.env, flagIds.builder]) => {
    const snapshot = featured({ featureFlags: flags, features: [billing, { ...workflow, flags: ids }] });
    return { snapshot, ctx: channelContext(site([{ name: "stable", label: "Stable", snapshot }]), "stable") };
  };

  it("resolves a feature's flags by key, drops unknown IDs, and reports the least mature declared maturity", () => {
    const { snapshot } = flagged([builder, runner], [flagIds.env, makeEntityId("feature-flag", "ghost"), flagIds.builder]);
    const flags = featureFlags(snapshot.features?.[1] as Feature, snapshot);
    expect(flags.map((flag) => flag.key)).toEqual(["WORKFLOW_RUNNER", "workflowBuilder"]);
    expect(flagsMaturity(flags)).toBe("beta");
    expect(flagsMaturity([runner, { ...builder, maturity: "alpha" }, { ...runner, maturity: "experimental" }])).toBe("experimental");
    expect(flagsMaturity([runner])).toBeUndefined();
  });

  it("renders Activation & feature flags with label, key, maturity, kind, default, description, source, and gates", () => {
    const { snapshot, ctx } = flagged();
    const model = featureModel(ctx, snapshot.features?.[1] as Feature);
    expect(model.technical.find((section) => section.id === "flags")).toEqual({ id: "flags", label: "Feature flags" });
    expect(model.technical.map((section) => section.id).indexOf("flags")).toBe(model.technical.map((section) => section.id).indexOf("configuration") + 1);
    const markup = html(createElement("div", null, createElement(FeatureHero, { ctx, model }), createElement(FeatureBody, { ctx, model, md: "stable/features/workflow.md" })));
    expect(markup).toContain('<h3 id="flags"');
    expect(markup).toContain('<span class="ff-label">Workflow builder</span>');
    expect(markup).toContain('<code class="ff-key">workflowBuilder</code>');
    expect(markup).toContain('<code class="ff-key">WORKFLOW_RUNNER</code>');
    expect(markup).toContain('data-maturity="beta"');
    expect(markup).toContain(">Beta</span>");
    expect(markup).toMatch(/>setting<\/span>/);
    expect(markup).toMatch(/>env<\/span>/);
    expect(markup).toContain(">default: false</span>");
    expect(markup).toContain(">default: &quot;local&quot;</span>");
    expect(markup).toContain("Beta: compose multi-step workflows from the sidebar.");
    expect(markup).toContain(`href="https://github.com/acme/acme/blob/${snapshot.meta.commit}/packages/contracts/src/settings.ts#L12"`);
    expect(markup).toContain("apps/web/src/workflows/gate0.tsx:4");
    expect(markup).toContain(`apps/web/src/workflows/gate${MAX_FLAG_GATES - 1}.tsx`);
    expect(markup).not.toContain(`apps/web/src/workflows/gate${MAX_FLAG_GATES}.tsx`);
    // The hero carries the declared maturity.
    expect(markup).toContain('<span class="ft-mat" data-maturity="beta" title="Gated by 2 feature flags, declared beta in source">Beta</span>');
    // The technical rows are sorted by key: the runner (no label) before the builder.
    const rows = markup.slice(markup.indexOf('<h3 id="flags"'));
    expect(rows.indexOf("WORKFLOW_RUNNER")).toBeLessThan(rows.indexOf("workflowBuilder"));
  });

  it("counts gates past the inline cap while the Markdown page lists every gate", () => {
    const { snapshot, ctx } = flagged();
    const markup = html(createElement(FeatureBody, { ctx, model: featureModel(ctx, snapshot.features?.[1] as Feature), md: "stable/features/workflow.md" }));
    const flagsSection = markup.slice(markup.indexOf('<h3 id="flags"'), markup.indexOf('<h3 id="related"'));
    expect(flagsSection).toContain("<span>+2 more</span>");
    expect(flagsSection).not.toContain("Markdown page");
    const markdown = renderMarkdownPages(snapshot)["features/workflow.md"] as string;
    expect(markdown).toContain("## Activation & feature flags");
    expect(markdown).toContain(`gate${MAX_FLAG_GATES}.tsx`);
    expect(markdown).toContain(`gate${MAX_FLAG_GATES + 1}.tsx`);
  });

  it("leaves the flags section, outline entry, and header line out of features without resolvable flags", () => {
    for (const { snapshot, ctx } of [flagged([], []), flagged([builder], [makeEntityId("feature-flag", "ghost")])]) {
      const feature = snapshot.features?.[1] as Feature;
      const model = featureModel(ctx, feature);
      expect(model.technical.map((section) => section.id)).not.toContain("flags");
      const markup = html(createElement("div", null, createElement(FeatureHero, { ctx, model }), createElement(FeatureBody, { ctx, model })));
      expect(markup).not.toContain('id="flags"');
      expect(markup).not.toContain("ft-mat");
      expect(markup).not.toContain("feature flag");
    }
  });

  it("leads the hero with the cached AI summary only when the overlay has one, keeping the extracted summary beside it", () => {
    const { snapshot, ctx } = flagged();
    const feature = snapshot.features?.[1] as Feature;
    const withSummary = { ...ctx, summaries: { contentHash: snapshot.contentHash, workspaces: {}, flows: {}, features: { [feature.id]: { text: "Workflow lets users chain steps and run them on a schedule.", hash: "h" } } }, summaryModel: "anthropic claude-haiku-5-5" };
    const markup = html(createElement(FeatureHero, { ctx: withSummary, model: featureModel(withSummary, feature) }));
    expect(markup).toContain("Workflow lets users chain steps and run them on a schedule.</p>");
    expect(markup).toContain('<p class="ft-hero-ai" title="Written by anthropic claude-haiku-5-5');
    expect(markup).toContain("AI summary · cached");
    // The deterministic summary says something else, so it follows the AI one.
    expect(markup.indexOf("Workflow lets users chain")).toBeLessThan(markup.indexOf(`<p class="ft-hero-second">${feature.summary}</p>`));
    // An AI summary identical to the extracted one is not repeated.
    const same = { ...withSummary, summaries: { ...withSummary.summaries, features: { [feature.id]: { text: `${feature.summary}.`, hash: "h" } } } };
    expect(html(createElement(FeatureHero, { ctx: same, model: featureModel(same, feature) }))).not.toContain("ft-hero-second");
    // Absent overlay, an overlay without features, or one for another feature: nothing.
    for (const summaries of [undefined, { contentHash: snapshot.contentHash, workspaces: {}, flows: {} }, { contentHash: snapshot.contentHash, workspaces: {}, flows: {}, features: { [ids.billing]: { text: "Billing.", hash: "h" } } }]) {
      const other = { ...ctx, ...(summaries ? { summaries } : {}) };
      const plainHero = html(createElement(FeatureHero, { ctx: other, model: featureModel(other, feature) }));
      expect(plainHero).not.toContain("AI summary");
      expect(plainHero).toContain(`>${feature.summary}</p>`);
    }
  });

  it("marks flagged features on index cards and beta features in the changelog, leaving the rest unchanged", () => {
    const plainIndex = html(createElement(FeaturesIndex, { ctx: channelContext(site([{ name: "stable", label: "Stable", snapshot: featured() }]), "stable") }));
    const plainChanges = html(createElement(ChangesView, { ctx: channelContext(site([{ name: "stable", label: "Stable", snapshot: featured() }]), "stable") }));
    expect(plainIndex).not.toContain("ft-mat");
    expect(plainChanges).not.toContain("ft-mat");

    const { ctx } = flagged();
    const index = html(createElement(FeaturesIndex, { ctx }));
    expect(index).toContain('<span class="ft-tags"><span class="ft-mat" data-maturity="beta" title="Declared beta in source">Beta</span></span>');
    expect(index.match(/class="ft-mat"/g)).toHaveLength(1);
    // Billing has no flags: its card is byte-identical to the unflagged index.
    const card = (markup: string, title: string) => markup.slice(markup.lastIndexOf("<li", markup.indexOf(`>${title}<`)), markup.indexOf("</li>", markup.indexOf(`>${title}<`)));
    expect(card(index, "Billing")).toBe(card(plainIndex, "Billing"));

    const changes = html(createElement(ChangesView, { ctx }));
    expect(changes).toContain('<span class="cl-group-t"><a href="/stable/features/workflow">Workflow</a><span class="ft-mat" data-maturity="beta" title="Declared beta in source">Beta</span></span>');
    expect(changes.match(/class="ft-mat"/g)).toHaveLength(1);

    // Flags without a declared maturity: "Flagged" on the card, nothing in the changelog.
    const { ctx: undeclared } = flagged([runner], [flagIds.env]);
    expect(html(createElement(FeaturesIndex, { ctx: undeclared }))).toContain('data-maturity="flagged" title="Behind a feature flag">Flagged</span>');
    expect(html(createElement(ChangesView, { ctx: undeclared }))).not.toContain("ft-mat");
  });
});

describe("state diagram layout", () => {
  const layout = layoutStateMachine(machine);

  it("is deterministic and puts initial states on the first row with a start marker", () => {
    expect(layoutStateMachine(JSON.parse(JSON.stringify(machine)) as StateMachine)).toEqual(layout);
    const queued = layout.nodes.find((node) => node.name === "queued");
    expect(queued?.row).toBe(0);
    expect(queued?.initial).toBe(true);
    expect(layout.starts).toEqual([{ cx: (queued?.x ?? 0) + (queued?.w ?? 0) / 2, cy: (queued?.y ?? 0) - 30, d: expect.any(String) }]);
    expect(layout.nodes.filter((node) => node.row === 1).map((node) => node.name).sort()).toEqual(["cancelled", "running"]);
  });

  it("routes every transition between rows through the top or bottom of its states, never through another state", () => {
    const boxes = new Map(layout.nodes.map((node) => [node.name, node]));
    for (const edge of layout.edges.filter((candidate) => candidate.kind === "forward" || candidate.kind === "lane")) {
      const numbers = edge.d.match(/-?\d+(?:\.\d+)?/g)?.map(Number) ?? [];
      const [x0, y0] = numbers as [number, number];
      const [x1, y1] = numbers.slice(-2) as [number, number];
      const from = boxes.get(edge.from);
      const to = boxes.get(edge.to);
      expect([from?.y, (from?.y ?? 0) + (from?.h ?? 0)]).toContain(y0);
      expect([to?.y, (to?.y ?? 0) + (to?.h ?? 0)]).toContain(y1);
      expect(x0).toBeGreaterThanOrEqual(from?.x ?? 0);
      expect(x1).toBeLessThanOrEqual((to?.x ?? 0) + (to?.w ?? 0));
    }
    // failed → queued spans two rows: it takes a side lane outside every state of those rows.
    const lane = layout.edges.find((edge) => edge.from === "failed" && edge.to === "queued");
    expect(lane?.kind).toBe("lane");
    const xs = [...(lane?.d ?? "").matchAll(/[LQ](-?[\d.]+) /g)].map((match) => Number(match[1]));
    const spanned = layout.nodes.filter((node) => node.row <= 2);
    const outside = (x: number) => x < Math.min(...spanned.map((node) => node.x)) || x > Math.max(...spanned.map((node) => node.x + node.w));
    expect(xs.some(outside)).toBe(true);
  });

  it("merges events between the same states, loops self-transitions, and never overlaps labels", () => {
    expect(mergedEventLabel(["b", "a", "a", "c"])).toBe("a, b +1");
    expect(layout.edges.find((edge) => edge.kind === "self")?.from).toBe("running");
    expect(labelCollisions(layout)).toEqual([]);
    expect(edgeCrossings(layout)).toEqual([]);
  });

  it("places sibling labels (fail, finish, abort) without overlapping each other or any state", () => {
    // 6 states, 9 transitions: three forward edges leave `running` into one row, whose labels used to collide.
    const t = (from: string, to: string, event: string, line: number) => ({ from, to, event, source: src("apps/server/src/jobs/machine.ts", line) });
    const jobs: StateMachine = {
      id: makeEntityId("state-machine", "JobStatus", "apps/server/src/jobs/machine.ts"),
      name: "JobStatus",
      source: src("apps/server/src/jobs/machine.ts"),
      states: ["cancelled", "done", "failed", "idle", "queued", "running"],
      initialStates: ["idle"],
      transitions: [t("idle", "queued", "enqueue", 3), t("queued", "running", "start", 4), t("queued", "cancelled", "cancel", 5), t("running", "failed", "fail", 6), t("running", "done", "finish", 7), t("running", "cancelled", "abort", 8), t("failed", "queued", "retry", 9), t("done", "idle", "reset", 10), t("cancelled", "idle", "reset", 11)],
    };
    const drawn = layoutStateMachine(jobs);
    expect(drawn.nodes).toHaveLength(6);
    expect(drawn.edges).toHaveLength(9);
    expect(drawn.edges.filter((edge) => edge.label).map((edge) => edge.label).sort()).toEqual(["abort", "cancel", "enqueue", "fail", "finish", "reset", "reset", "retry", "start"]);
    expect(labelCollisions(drawn)).toEqual([]);
    expect(edgeCrossings(drawn)).toEqual([]);
    // Every label stays inside the drawing.
    for (const edge of drawn.edges) {
      const box = labelBox(edge);
      expect(box.left >= drawn.x && box.right <= drawn.x + drawn.width && box.top >= drawn.y && box.bottom <= drawn.y + drawn.height, edge.label).toBe(true);
    }
  });

  it("stops drawing past the inline limit (the Mermaid source still has every state)", () => {
    const states = Array.from({ length: MAX_DIAGRAM_STATES + 1 }, (_, index) => `s${index}`);
    expect(drawableStateMachine({ ...machine, states, transitions: [] })).toBe(false);
    expect(drawableStateMachine(machine)).toBe(true);
  });
});

describe("feature changelog", () => {
  it("renders release and weekly buckets newest first, groups linked to their feature pages, and folds platform commits", () => {
    const markup = html(createElement(ChangesView, { ctx: channelContext(twoChannels(), "nightly") }));
    expect(markup).toContain('id="changelog"');
    expect(markup.indexOf("2026-W45")).toBeLessThan(markup.indexOf(">v1.0.0<"));
    expect(markup).toContain("2026-11-02 – 2026-11-04");
    expect(markup).toContain('href="https://github.com/acme/acme/releases/tag/v1.0.0"');
    expect(markup).toContain(">1 breaking<");
    expect(markup).toContain('href="/nightly/features/workflow">How it works →</a>');
    expect(markup).toContain('data-sec="breaking"');
    // Cross-cutting commits fold under the product cards; closed, since the bucket changed a product feature.
    expect(markup).toContain('<details class="cl-internal ft-details"><summary>Internal &amp; platform changes (1 commit)</summary>');
    expect(markup).toContain("Platform / cross-cutting");
    // Releases stay listed below; commits by subsystem give way to the changelog.
    expect(markup.indexOf('id="changelog"')).toBeLessThan(markup.indexOf('id="releases"'));
    expect(markup).not.toContain('id="commits"');
  });

  it("keeps the subsystem view, unchanged, when no commit maps to a feature", () => {
    const base = buildSnapshot();
    const zero = buildSnapshot({ features: [], history: { ...(base.history as NonNullable<Snapshot["history"]>), changelog: [{ ...(changelog[0] as ChangelogBucket), groups: [] }] } });
    const markup = html(createElement(ChangesView, { ctx: channelContext(site([{ name: "stable", label: "Stable", snapshot: zero }]), "stable") }));
    const before = html(createElement(ChangesView, { ctx: channelContext(site([{ name: "stable", label: "Stable", snapshot: base }]), "stable") }));
    expect(markup).not.toContain("Feature changelog");
    expect(markup).toContain('id="commits"');
    expect(markup).toBe(before);
  });
});

describe("search", () => {
  it("indexes features with a compact factual detail and keeps them through the wire format", () => {
    const index = buildSearchIndex(channelContext(twoChannels(), "nightly"));
    const feature = index.items.find((item) => item.t === "ft" && item.n === "Workflow");
    expect(feature).toEqual({ t: "ft", k: "feature", n: "Workflow", h: "features/workflow", d: "2 workspaces · 1 UI route · 2 RPCs · 1 HTTP route · 1 table · 1 state machine · 1 flow" });
    expect(index.items.find((item) => item.t === "p" && item.n === "Features")?.h).toBe("features");
    expect(unpackSearchIndex(packSearchIndex(index))).toEqual(index);
    expect(buildSearchIndex(channelContext(plain(), "stable")).items.some((item) => item.t === "ft" || item.n === "Features")).toBe(false);
  });

  it("ranks the feature above the same-named schema and groups Features before Reference", () => {
    const items = buildSearchIndex(channelContext(twoChannels(), "nightly")).items;
    const results = searchItems(items, "workflow");
    expect(results[0]).toMatchObject({ t: "ft", n: "Workflow" });
    expect(results.findIndex((item) => item.t === "ft")).toBeLessThan(results.findIndex((item) => item.t === "e" && item.k === "schema" && item.n === "Workflow"));
    const groups = groupSearchResults(results).map((group) => group.t);
    expect(groups[0]).toBe("ft");
    expect(groups.indexOf("ft")).toBeLessThan(groups.indexOf("e"));
    expect(searchItems(items, "feature ").every((item) => item.t === "ft")).toBe(true);
  });

  it("never demotes an exact name match below a partial feature match", () => {
    const items = [
      { t: "ft" as const, k: "feature", n: "Port Forward List", h: "features/port-forward-list" },
      { t: "e" as const, k: "env-var", n: "PORT", h: "reference/env#env-var-port" },
      { t: "e" as const, k: "rpc", n: "ports.list", h: "reference/rpc/ports" },
    ];
    const results = searchItems(items, "PORT");
    expect(results[0]).toMatchObject({ t: "e", n: "PORT" });
    const groups = groupSearchResults(results);
    expect(groups[0]?.t).toBe("e");
    expect(groups[0]?.items[0]?.n).toBe("PORT");
    // A partial query: the prefix match on the shorter reference name leads, the product feature right after it.
    expect(searchItems(items, "por").map((item) => item.n)).toEqual(["PORT", "Port Forward List", "ports.list"]);
    expect(groupSearchResults(searchItems(items, "por"))[0]?.t).toBe("e");
  });

  it("samples every type in the empty palette, listing only the first features", () => {
    const many = Array.from({ length: 50 }, (_, index): Feature => ({ id: makeEntityId("feature", `f${String(index).padStart(2, "0")}`), slug: `f${String(index).padStart(2, "0")}`, title: `Feature ${index}`, seeds: [], workspaces: [], modules: [], entities: [], flows: [], score: 100 - index }));
    const items = buildSearchIndex(channelContext(site([{ name: "stable", label: "Stable", snapshot: featured({ features: many }) }]), "stable")).items;
    const empty = searchItems(items, "", 60);
    expect(empty.filter((item) => item.t === "ft")).toHaveLength(MAX_EMPTY_QUERY_FEATURES);
    expect(empty.some((item) => item.t === "w")).toBe(true);
    expect(searchItems(items, "feature ", 60).filter((item) => item.t === "ft")).toHaveLength(50);
  });

  it("orders groups by their best result, so a better reference match leads and pages come first when they win", () => {
    const grouped = groupSearchResults([
      { t: "e", k: "schema", n: "workflow_runs", h: "a" },
      { t: "p", k: "page", n: "Flows", h: "b" },
      { t: "ft", k: "feature", n: "Workflow", h: "c" },
    ]).map((group) => group.t);
    expect(grouped).toEqual(["e", "p", "ft"]);
    expect(groupSearchResults([{ t: "p", k: "page", n: "Flows", h: "b" }, { t: "ft", k: "feature", n: "Workflow", h: "c" }]).map((group) => group.t)).toEqual(["p", "ft"]);
  });
});

describe("compare and home highlights", () => {
  it("lists new and updated features with status, headline, evidence, and How it works links; removed ones separately", () => {
    const data = twoChannels();
    const head = channelContext(data, "nightly");
    const base = channelContext(data, "stable");
    const markup = html(createElement(CompareFeatures, { diff: data.diffs[0] as SnapshotDiff, head, base, md: "compare/stable...nightly.md", pair: "stable...nightly" }));
    expect(markup).toContain('<h2 id="features"');
    expect(markup).toContain("2 new and updated in Nightly · 1 removed");
    expect(markup.indexOf('data-status="added"')).toBeLessThan(markup.indexOf('data-status="expanded"'));
    expect(markup).toContain('href="/nightly/features/workflow">How it works →</a>');
    expect(markup).toContain("+1 entity · +1 table");
    expect(markup).toContain('href="https://github.com/acme/acme/pull/24"');
    expect(markup).toContain('aria-label="Removed features"');
    // A removed feature links to the base channel, where it still exists.
    expect(markup).toContain('href="/stable/features/legacy"');
    expect(html(createElement(CompareFeatures, { diff: diffOf(), head, base, md: "", pair: "stable...nightly" }))).toBe("");
  });

  it("adds a Features stat and up to four new or expanded feature chips that link to the head channel", () => {
    const data = twoChannels();
    const head = channelContext(data, "nightly");
    const hero = html(createElement(HomeHero, { ctx: head }));
    expect(hero).toContain('href="/nightly/features"');
    const body = html(createElement(HomeBody, { ctx: head }));
    expect(body).toContain('aria-label="New and expanded features"');
    expect(body).toContain('href="/nightly/features/billing"');
    expect(body).toContain('href="/nightly/features/workflow"');
    expect(body).not.toContain("/features/legacy");
    // The base channel's "Coming in" card links forward to the head channel's pages.
    expect(html(createElement(HomeBody, { ctx: channelContext(data, "stable") }))).toContain('href="/nightly/features/workflow"');
    // No features: no stat, no chips.
    const none = channelContext(plain(), "stable");
    expect(html(createElement(HomeHero, { ctx: none }))).not.toContain("/features");
    expect(html(createElement(HomeBody, { ctx: none }))).not.toContain("ft-chip");
  });
});
