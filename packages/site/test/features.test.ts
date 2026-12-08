import { computeShapeHash, makeEntityId, type ChangelogBucket, type Feature, type FeatureDiff, type RefEntity, type Snapshot, type SnapshotDiff, type StateMachine, type TypeShape } from "@everdoc/ir";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { buildSnapshot } from "../../ir/test/fixture.js";
import { buildSearchIndex, channelContext, groupSearchResults, packSearchIndex, planSite, searchItems, unpackSearchIndex, type SiteData } from "../src/index.js";
import { featureDetail, featureFacts, rankFeatures } from "../src/lib/features.js";
import { sidebarGroups } from "../src/lib/sidebar.js";
import { drawableStateMachine, layoutStateMachine, MAX_DIAGRAM_STATES, mergedEventLabel } from "../src/lib/state-diagram.js";
import { CompareFeatures } from "../src/views/compare.js";
import { FeatureBody, FeatureSummary, FeaturesIndex, featureModel } from "../src/views/features.js";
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
  it("renders the index ranked by score with facts and diff badges", () => {
    const markup = html(createElement(FeaturesIndex, { ctx: channelContext(twoChannels(), "nightly") }));
    expect(markup.indexOf(">Workflow<")).toBeLessThan(markup.indexOf(">Billing<"));
    expect(markup).toContain('href="/nightly/features/workflow"');
    expect(markup).toContain("Expanded since Stable");
    expect(markup).toContain("New since Stable");
    expect(markup).toContain('<code class="ui-site-2">workflows</code> RPCs');
    expect(markup).toMatch(/<strong>2<\/strong>RPCs/);
    expect(markup).toContain("2 workspaces: server · web");
    expect(markup).toContain('href="/compare/stable...nightly#features"');
  });

  it("renders the vertical slice: routes, API, tables with reader/writer context, an SVG state machine, config, flows, docs, and changes", () => {
    const ctx = channelContext(twoChannels(), "nightly");
    const model = featureModel(ctx, workflow);
    expect(model.sections.map((section) => section.id)).toEqual(["slice", "entrypoints", "api", "implementation", "persistence", "state-machines", "configuration", "flows", "related", "changes"]);
    const markup = html(createElement("div", null, createElement(FeatureSummary, { ctx, model }), createElement(FeatureBody, { ctx, model, md: "nightly/features/workflow.md" })));
    expect(markup).toContain('<h2 id="api"');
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
    const labels = layout.edges.filter((edge) => edge.label).map((edge) => {
      const width = (edge.label as string).length * 6.3 + 6;
      const left = edge.anchor === "start" ? edge.lx : edge.anchor === "end" ? edge.lx - width : edge.lx - width / 2;
      return { left, right: left + width, top: edge.ly - 14, bottom: edge.ly };
    });
    for (let a = 0; a < labels.length; a++) {
      for (let b = a + 1; b < labels.length; b++) {
        const x = labels[a] as (typeof labels)[number];
        const y = labels[b] as (typeof labels)[number];
        expect(x.left < y.right && x.right > y.left && x.top < y.bottom && x.bottom > y.top, `labels ${a} and ${b} overlap`).toBe(false);
      }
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
    expect(markup).toContain('<details class="cl-platform ft-details"><summary>Platform / cross-cutting · 1 commit</summary>');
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

  it("keeps Features above Reference even when a reference entry matches better, and pages first when they win", () => {
    const grouped = groupSearchResults([
      { t: "e", k: "schema", n: "workflow_runs", h: "a" },
      { t: "p", k: "page", n: "Flows", h: "b" },
      { t: "ft", k: "feature", n: "Workflow", h: "c" },
    ]).map((group) => group.t);
    expect(grouped).toEqual(["ft", "e", "p"]);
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
