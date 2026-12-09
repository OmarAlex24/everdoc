import { makeEntityId, type ChangelogBucket, type Feature, type FeatureDiff, type FeatureFlag, type RefEntity, type Snapshot, type SnapshotDiff, type StateMachine, type VisualFlow } from "@everdoc/ir";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { buildSnapshot } from "../../ir/test/fixture.js";
import { buildSearchIndex, channelContext, groupSearchResults, packSearchIndex, searchItems, unpackSearchIndex, type SiteData } from "../src/index.js";
import { hasSchematic, layoutFeatureSchematic, layoutFeatureThumb, lifecycleStates, schematicSignals, schematicStages, textBox, type SchematicLayout, type SchematicShape } from "../src/lib/feature-schematic.js";
import { featureDescription, featureFacts, featureFlags, featureMachines, resolveFeatureVisuals, splitFeatureDiffs } from "../src/lib/features.js";
import { CompareFeatures } from "../src/views/compare.js";
import { SchematicSvg } from "../src/views/feature-visuals.js";
import { FeatureBody, FeatureHero, featuresLede, FeaturesIndex, featureModel, MAX_ENTRY_POINTS, techSummary } from "../src/views/features.js";
import { HomeFeatures, MAX_HOME_PRODUCT_FEATURES } from "../src/views/home.js";
import { ChangesView } from "../src/views/project.js";

const ws = { web: makeEntityId("workspace", "@acme/web"), server: makeEntityId("workspace", "@acme/server") };
const src = (path: string, line = 1) => ({ path, line });
const html = (element: Parameters<typeof renderToStaticMarkup>[0]) => renderToStaticMarkup(element);

const e = {
  groupRoute: makeEntityId("route", "/boards/groups/$groupId"),
  groupList: makeEntityId("rpc", "boardGroups.list"),
  groupCreate: makeEntityId("rpc", "boardGroups.create"),
  groupTable: makeEntityId("schema", "db-table", "board_groups"),
  runsRoute: makeEntityId("route", "/workflows/$workflowId"),
  runsLayout: makeEntityId("route", "/workflows"),
  runCancel: makeEntityId("rpc", "workflows.cancel"),
  runStart: makeEntityId("rpc", "workflows.run"),
  runsTable: makeEntityId("schema", "db-table", "workflow_runs"),
  exportCli: makeEntityId("cli-command", "acme", "export"),
  linkCreate: makeEntityId("rpc", "guestLinks.create"),
  linkRevoke: makeEntityId("rpc", "guestLinks.revoke"),
  cacheStats: makeEntityId("rpc", "cache.stats"),
  cacheSchema: makeEntityId("schema", "CacheStats"),
  boardGroupSchema: makeEntityId("schema", "BoardGroup"),
  groupTool: makeEntityId("mcp-tool", "acme_board_group"),
};

const table = (id: string, name: string): RefEntity => ({ id, kind: "schema", name, source: src("apps/api/migrations/001.sql", 3), workspace: ws.server, shape: { kind: "object", fields: [{ name: "id", type: { kind: "primitive", name: "string" } }] }, shapeHash: "h", tags: ["database", "db-table"] });
const rpc = (id: string, name: string): RefEntity => ({ id, kind: "rpc", name, method: name, source: src(`apps/api/src/${name.split(".")[0]}/rpc.ts`, 4), workspace: ws.server });
const entities: RefEntity[] = [
  { id: e.groupRoute, kind: "route", name: "/boards/groups/$groupId", path: "/boards/groups/$groupId", source: src("apps/web/src/routes/boards.groups.$groupId.tsx"), workspace: ws.web },
  rpc(e.groupList, "boardGroups.list"),
  rpc(e.groupCreate, "boardGroups.create"),
  table(e.groupTable, "board_groups"),
  { id: e.runsRoute, kind: "route", name: "/workflows/$workflowId", path: "/workflows/$workflowId", source: src("apps/web/src/routes/workflows.$workflowId.tsx"), workspace: ws.web },
  { id: e.runsLayout, kind: "route", name: "/workflows", path: "/workflows", layout: true, source: src("apps/web/src/routes/workflows.tsx"), workspace: ws.web },
  rpc(e.runCancel, "workflows.cancel"),
  rpc(e.runStart, "workflows.run"),
  table(e.runsTable, "workflow_runs"),
  { id: e.exportCli, kind: "cli-command", name: "acme export", command: ["acme", "export"], flags: [], args: [], source: src("apps/cli/src/cli.ts", 3), workspace: ws.server },
  rpc(e.linkCreate, "guestLinks.create"),
  rpc(e.linkRevoke, "guestLinks.revoke"),
  rpc(e.cacheStats, "cache.stats"),
  { id: e.cacheSchema, kind: "schema", name: "CacheStats", source: src("packages/cache/src/index.ts", 2), shape: { kind: "object", fields: [] }, shapeHash: "c" },
  { id: e.boardGroupSchema, kind: "schema", name: "BoardGroup", source: src("packages/contracts/src/index.ts", 9), shape: { kind: "object", fields: [] }, shapeHash: "b" },
  { id: makeEntityId("schema", "Workflow"), kind: "schema", name: "Workflow", source: src("packages/contracts/src/index.ts", 4), shape: { kind: "object", fields: [] }, shapeHash: "w" },
  { id: e.groupTool, kind: "mcp-tool", name: "acme_board_group", source: src("apps/mcp/src/server.ts", 7), workspace: ws.server },
];

const flags: FeatureFlag[] = [
  { id: makeEntityId("feature-flag", "boardGroupsEnabled"), key: "boardGroupsEnabled", label: "Board groups", description: "Group related boards in the sidebar.", defaultValue: false, maturity: "beta", kind: "setting", source: src("packages/contracts/src/settings.ts", 5), gates: [src("apps/web/src/board-groups/Sidebar.tsx", 2)] },
  { id: makeEntityId("feature-flag", "WORKFLOW_RUNNER"), key: "WORKFLOW_RUNNER", defaultValue: "local", kind: "env", source: src("apps/api/src/workflows/runner.ts", 3) },
];

const machine: StateMachine = {
  id: makeEntityId("state-machine", "RunStatus", "apps/api/src/workflows/machine.ts"),
  name: "RunStatus",
  source: src("apps/api/src/workflows/machine.ts", 1),
  states: ["cancelled", "failed", "queued", "running", "succeeded"],
  initialStates: ["queued"],
  transitions: [
    { from: "queued", to: "running", event: "start", source: src("apps/api/src/workflows/machine.ts", 4) },
    { from: "queued", to: "cancelled", event: "cancel", source: src("apps/api/src/workflows/machine.ts", 5) },
    { from: "running", to: "succeeded", event: "finish", source: src("apps/api/src/workflows/machine.ts", 8) },
    { from: "running", to: "failed", event: "fail", source: src("apps/api/src/workflows/machine.ts", 9) },
    { from: "failed", to: "queued", event: "retry", source: src("apps/api/src/workflows/machine.ts", 12) },
  ],
};

const image = (flow: string, step: string, theme: string) => ({ path: `${flow}/${step}.${theme}.abc.png`, hash: `${step}-${theme}`, width: 1280, height: 800 });
const visualFlows: VisualFlow[] = [
  {
    id: "organize-boards",
    title: "Organize boards",
    source: "static",
    steps: [
      { id: "board-group", title: "Board groups", caption: "Related boards collapse into one group.", route: "/boards/groups/$groupId", images: { light: image("organize-boards", "board-group", "light"), dark: image("organize-boards", "board-group", "dark") } },
      { id: "uncaptured", title: "Not captured", route: "/boards", images: {} },
    ],
  },
  {
    id: "automate-work",
    title: "Automate work",
    source: "static",
    steps: [
      { id: "workflow-run", title: "A workflow run", route: "/workflows/$workflowId", images: { light: image("automate-work", "workflow-run", "light") } },
      { id: "workflow", title: "Workflows", route: "/workflows", images: { dark: image("automate-work", "workflow", "dark") } },
    ],
  },
];

const feature = (slug: string, title: string, rest: Partial<Feature>): Feature => ({ id: makeEntityId("feature", slug), slug, title, seeds: [{ kind: "rpc-namespace", value: slug }], workspaces: [ws.server], modules: [], entities: [], flows: [], ...rest });
const boardGroup = feature("board-group", "Board groups", {
  summary: "Group related boards in the sidebar.",
  tier: "product",
  workspaces: [ws.server, ws.web],
  entities: [e.groupRoute, e.groupList, e.groupCreate, e.boardGroupSchema, e.groupTool],
  tables: [e.groupTable],
  flags: [flags[0]?.id as string],
  visuals: [
    { flowId: "organize-boards", stepId: "board-group", title: "Board groups", route: "/boards/groups/$groupId" },
    { flowId: "organize-boards", stepId: "uncaptured", title: "Not captured" },
    { flowId: "gone", stepId: "gone", title: "Removed walkthrough" },
  ],
  score: 90,
});
const workflow = feature("workflow", "Workflows", {
  summary: "Automate repetitive board updates with multi-step workflows.",
  tier: "product",
  workspaces: [ws.server, ws.web],
  entities: [e.runsRoute, e.runsLayout, e.runCancel, e.runStart, e.exportCli],
  tables: [e.runsTable],
  stateMachines: [machine.id],
  flags: [flags[1]?.id as string],
  visuals: [
    { flowId: "automate-work", stepId: "workflow-run", title: "A workflow run", description: "Each run moves from queued to a final state.", route: "/workflows/$workflowId" },
    { flowId: "automate-work", stepId: "workflow", title: "Workflows", route: "/workflows" },
  ],
  recentCommits: [{ sha: "a".repeat(40), subject: "feat(workflows): pause runs (#14)", date: "2026-11-04T10:00:00Z", type: "feat", pr: 14 }],
  score: 80,
});
const guestLink = feature("guest-link", "Guest links", { summary: "Spans 1 workspace with 2 RPC actions.", tier: "product", entities: [e.linkCreate, e.linkRevoke], score: 40 });
const cache = feature("cache", "Cache", { summary: "Spans 1 workspace with 1 RPC action.", tier: "internal", entities: [e.cacheStats, e.cacheSchema], modules: [makeEntityId("module", "@acme/cache", "src")], score: 95 });
const telemetry = feature("telemetry", "Telemetry", { tier: "internal", score: 10 });

const item = (sha: string, subject: string, type?: string) => ({ sha: sha.repeat(40), subject, date: "2026-11-04T10:00:00Z", ...(type ? { type } : {}) });
const group = (f: Feature, tier: Feature["tier"], items: Partial<Record<"features" | "fixes" | "other", ReturnType<typeof item>[]>>) => ({ featureId: f.id, slug: f.slug, title: f.title, ...(tier ? { tier } : {}), breaking: [], features: items.features ?? [], fixes: items.fixes ?? [], other: items.other ?? [] });
const changelog: ChangelogBucket[] = [
  {
    id: "window:2026-W45",
    kind: "window",
    label: "2026-W45",
    date: "2026-11-02T10:00:00Z",
    groups: [group(cache, "internal", { other: [item("c", "refactor(cache): reset hook (#16)", "refactor")] }), group(boardGroup, "product", { features: [item("b", "feat(boards): board group administration (#12)", "feat")] })],
    platform: [item("d", "ci: run tests on every push (#17)", "ci")],
    counts: { commits: 3, breaking: 0, features: 1, fixes: 0 },
  },
  {
    id: "release:v1.1.0",
    kind: "release",
    label: "v1.1.0",
    date: "2026-10-21T10:00:00Z",
    groups: [group(telemetry, "internal", { fixes: [item("e", "fix(telemetry): flush on exit", "fix")] })],
    platform: [item("f", "docs: export guide (#4)", "docs")],
    counts: { commits: 2, breaking: 0, features: 0, fixes: 1 },
  },
];

function snapshot(overrides: Partial<Snapshot> = {}): Snapshot {
  const base = buildSnapshot();
  return buildSnapshot({
    entities: [...base.entities, ...entities],
    stateMachines: [machine],
    featureFlags: flags,
    features: [cache, boardGroup, workflow, guestLink, telemetry],
    visualFlows,
    history: { ...(base.history as NonNullable<Snapshot["history"]>), changelog },
    ...overrides,
  });
}

const site = (channels: Array<{ name: string; label: string; snapshot: Snapshot }>, diffs: SnapshotDiff[] = []): SiteData => ({ channels, diffs, manifest: { title: "Acme Boards", channels: [], compare: [] } }) as unknown as SiteData;
const one = (snap = snapshot()) => site([{ name: "nightly", label: "Nightly", snapshot: snap }]);

const change = (f: Feature, status: FeatureDiff["status"], tier?: Feature["tier"]): FeatureDiff => ({ id: f.id, slug: f.slug, title: f.title, ...(tier ? { tier } : {}), status, addedEntities: [], removedEntities: [], addedFlows: [], addedTables: [], addedStateMachines: [], headline: status === "added" ? "feature added" : "+1 entity", evidence: [] });
function twoChannels(): SiteData {
  const head = snapshot({ meta: { ...buildSnapshot().meta, channel: "nightly", commit: "f".repeat(40) } });
  const base = snapshot({ features: [cache, workflow] });
  const diff = {
    schemaVersion: 1,
    base: { commit: base.meta.commit, channel: "stable", contentHash: base.contentHash },
    head: { commit: head.meta.commit, channel: "nightly", contentHash: head.contentHash },
    identical: false,
    headline: "2 features",
    summary: { entities: { added: 0, removed: 0, modified: 0, renamed: 0, moved: 0 }, severity: { breaking: 0, notable: 0, patch: 0 }, byKind: {}, graph: { nodesAdded: 0, nodesRemoved: 0, edgesAdded: 0, edgesRemoved: 0, layerViolationsIntroduced: 0 }, flows: { added: 0, removed: 0, modified: 0 }, docs: { becameStale: 0, fixed: 0 } },
    entities: [],
    graph: { nodesAdded: [], nodesRemoved: [], edgesAdded: [], edgesRemoved: [], layerViolations: [] },
    flows: { added: [], removed: [], modified: [] },
    docs: { added: [], removed: [], becameStale: [], fixed: [] },
    commits: { source: "git", base: base.meta.commit, head: head.meta.commit, total: 3, cited: 0 },
    notes: [],
    features: [change(cache, "expanded", "internal"), change(workflow, "expanded", "product"), change(boardGroup, "added", "product")],
  } as unknown as SnapshotDiff;
  return site([{ name: "stable", label: "Stable", snapshot: base }, { name: "nightly", label: "Nightly", snapshot: head }], [diff]);
}

/** Pairs of text boxes that overlap, and text that leaves the drawing. */
function textProblems(layout: SchematicLayout): string[] {
  const texts = layout.shapes.filter((shape): shape is Extract<SchematicLayout["shapes"][number], { t: "text" }> => shape.t === "text");
  const out: string[] = [];
  for (const [index, a] of texts.entries()) {
    const box = textBox(a);
    if (box.left < 0 || box.right > layout.width + 0.01 || box.top < 0 || box.bottom > layout.height) out.push(`outside: ${a.text}`);
    for (const b of texts.slice(index + 1)) {
      const other = textBox(b);
      if (box.left < other.right && box.right > other.left && box.top < other.bottom && box.bottom > other.top) out.push(`${a.text} × ${b.text}`);
    }
  }
  return out;
}

describe("feature visuals", () => {
  it("resolves a feature's screenshots under the site base, theme by theme, dropping steps without captures or walkthroughs", () => {
    const ctx = channelContext(one(), "nightly", "/atlas/");
    expect(resolveFeatureVisuals(ctx, boardGroup)).toEqual([
      {
        flowId: "organize-boards",
        flowTitle: "Organize boards",
        stepId: "board-group",
        title: "Board groups",
        description: "Related boards collapse into one group.",
        route: "/boards/groups/$groupId",
        walkthroughHref: "/atlas/nightly/walkthroughs/organize-boards#board-group",
        light: { url: "/atlas/assets/visuals/nightly/organize-boards/board-group.light.abc.png", width: 1280, height: 800 },
        dark: { url: "/atlas/assets/visuals/nightly/organize-boards/board-group.dark.abc.png", width: 1280, height: 800 },
      },
    ]);
    const runs = resolveFeatureVisuals(ctx, workflow);
    expect(runs.map((visual) => [visual.stepId, Boolean(visual.light), Boolean(visual.dark)])).toEqual([["workflow-run", true, false], ["workflow", false, true]]);
    expect(resolveFeatureVisuals(ctx, guestLink)).toEqual([]);
    // No walkthroughs in the snapshot at all: nothing, never a broken image.
    expect(resolveFeatureVisuals(channelContext(one(snapshot({ visualFlows: [] })), "nightly"), boardGroup)).toEqual([]);
  });

  it("describes a feature with its cached AI summary, else its extracted summary, else its clustering evidence", () => {
    const ctx = channelContext(one(), "nightly");
    expect(featureDescription(ctx, workflow)).toBe("Automate repetitive board updates with multi-step workflows.");
    expect(featureDescription(ctx, telemetry)).toBe("Clustered from `telemetry` RPCs.");
    const withAi = { ...ctx, summaries: { contentHash: "x", workspaces: {}, flows: {}, features: { [workflow.id]: { text: "Workflows run board chores for you.", hash: "h" } } } };
    expect(featureDescription(withAi, workflow)).toBe("Workflows run board chores for you.");
  });
});

describe("feature schematics", () => {
  const ctx = channelContext(one(), "nightly");
  const signalsOf = (f: Feature) => schematicSignals({ title: f.title, facts: featureFacts(f, ctx.entities, ctx.snapshot), flags: featureFlags(f, ctx.snapshot), machines: featureMachines(ctx.snapshot, f), workspaces: f.workspaces.map((id) => ctx.shortName(id) ?? id) });

  it("draws a lifecycle path only from a declared initial state, along real transitions", () => {
    expect(lifecycleStates(machine)).toEqual({ states: ["queued", "running", "failed"], ordered: true, total: 5 });
    expect(lifecycleStates({ ...machine, initialStates: [] })).toEqual({ states: ["cancelled", "failed", "queued", "running", "succeeded"], ordered: false, total: 5 });
    // States past the drawn path are counted, never dropped: on the row when there is room, else on the next one.
    for (const mode of ["wide", "narrow"] as const) {
      const markup = html(createElement(SchematicSvg, { layout: layoutFeatureSchematic({ title: "Runs", flags: [], screens: [], commands: [], actions: [], core: [], tables: ["runs"], lifecycle: { name: "RunStatus", ...lifecycleStates(machine) } }, mode) }));
      expect(markup, mode).toContain(">+2 more</text>");
    }
  });

  it("builds the stages present on a feature from literal names, at most four", () => {
    const stages = schematicStages(signalsOf(workflow));
    expect(stages.map((stage) => [stage.id, stage.title])).toEqual([["start", "Turn it on"], ["actions", "2 calls"], ["lifecycle", "RunStatus"], ["storage", "1 table"]]);
    // The start stage: the env switch, the screen (the layout route is left out), and the CLI command.
    expect(stages[0]?.items.map((entry) => entry.label)).toEqual(["WORKFLOW_RUNNER", "/workflows/$workflowId", "acme export"]);
    expect(schematicStages(signalsOf(guestLink)).map((stage) => stage.id)).toEqual(["actions", "core"]);
    expect(hasSchematic(signalsOf(telemetry))).toBe(false);
  });

  it("is deterministic and keeps every label inside the drawing without overlaps, in every mode", () => {
    for (const f of [boardGroup, workflow, guestLink, cache, telemetry]) {
      const signals = signalsOf(f);
      for (const layout of [layoutFeatureThumb(signals), layoutFeatureSchematic(signals, "wide"), layoutFeatureSchematic(signals, "narrow")]) {
        expect(textProblems(layout), `${f.slug} ${layout.mode}`).toEqual([]);
        expect(html(createElement(SchematicSvg, { layout }))).toBe(html(createElement(SchematicSvg, { layout: JSON.parse(JSON.stringify(layout)) as SchematicLayout })));
      }
      expect(layoutFeatureThumb(signals)).toEqual(layoutFeatureThumb(signalsOf(JSON.parse(JSON.stringify(f)) as Feature)));
    }
    // Long names are cut with an ellipsis, with the full name as a tooltip.
    const long = { ...signalsOf(guestLink), actions: [{ label: `guestLinks.${"x".repeat(120)}`, protocol: "rpc" as const }] };
    const layout = layoutFeatureSchematic(long, "narrow");
    expect(textProblems(layout)).toEqual([]);
    expect(html(createElement(SchematicSvg, { layout }))).toMatch(/<title>guestLinks\.x{120}<\/title>guestLinks\.x+…<\/text>/);
  });

  it("keeps a `+N more` note whole after a lone over-wide chip, in the room reserved for it", () => {
    const base = { title: "Big", flags: [], screens: [], commands: [], core: [], tables: [] };
    // The second row starts with a chip wider than the row; 36 more actions follow it.
    const actions = [{ label: "boards.list", protocol: "rpc" as const }, ...Array.from({ length: 37 }, (_, index) => ({ label: `boards.${"x".repeat(80)}${index}`, protocol: "rpc" as const }))];
    const layout = layoutFeatureThumb({ ...base, actions });
    const notes = layout.shapes.filter((shape) => shape.t === "text" && shape.text.startsWith("+")).map((shape) => (shape.t === "text" ? shape.text : ""));
    expect(notes).toEqual(["+36 more"]);
    expect(textProblems(layout)).toEqual([]);
    // Every count and chip width: no note is ever cut.
    for (let more = 1; more <= 120; more += 7) {
      for (const len of [4, 20, 60, 120]) {
        const many = Array.from({ length: more + 2 }, (_, index) => ({ label: `m${index}`.padEnd(len, "x"), protocol: "rpc" as const }));
        for (const drawn of [layoutFeatureThumb({ ...base, actions: many }), layoutFeatureSchematic({ ...base, actions: many }, "wide"), layoutFeatureSchematic({ ...base, actions: many }, "narrow")]) {
          expect(drawn.shapes.filter((shape) => shape.t === "text" && shape.full?.startsWith("+")), `${drawn.mode} ${more} ${len}`).toEqual([]);
        }
      }
    }
  });

  it("outlines only the initial state of a wrapped six-state lifecycle, and carries its arrows across the wrap", () => {
    const states = ["queued", "provisioning", "running", "awaiting_approval", "succeeded", "archived"];
    const six: StateMachine = {
      id: makeEntityId("state-machine", "Deploy", "apps/api/src/deploy.ts"),
      name: "Deploy",
      source: src("apps/api/src/deploy.ts"),
      states,
      initialStates: ["queued"],
      transitions: states.slice(1).map((to, index) => ({ from: states[index] as string, to, event: `e${index}`, source: src("apps/api/src/deploy.ts", index + 2) })),
    };
    const lifecycle = { name: "Deploy", ...lifecycleStates(six) };
    expect(lifecycle).toMatchObject({ states, ordered: true, total: 6 });
    const layout = layoutFeatureSchematic({ title: "Deploys", flags: [], screens: [], commands: [], actions: [], core: [], tables: ["deploys"], lifecycle }, "narrow");
    const chips = layout.shapes.filter((shape): shape is Extract<SchematicShape, { t: "rect" }> => shape.t === "rect" && shape.cls.startsWith("fs-chip") && shape.r === shape.h / 2);
    expect(chips).toHaveLength(6);
    const rows = [...new Set(chips.map((chip) => chip.y))];
    expect(rows).toHaveLength(3);
    // One outline, on the declared initial state at the very start; no continuation row starts with one.
    expect(chips.filter((chip) => chip.cls.includes("fs-chip-1"))).toEqual([chips[0]]);
    expect(layout.shapes.filter((shape) => shape.t === "circle" && shape.cls === "fs-initial")).toHaveLength(1);
    // Every chip after the first is led in by an arrowhead on its own row, including the first chip of each wrapped row.
    const arrows = layout.shapes.filter((shape): shape is Extract<SchematicShape, { t: "path" }> => shape.t === "path" && shape.cls === "fs-arrow");
    const heads = arrows.map((arrow) => /^M([\d.]+) ([\d.]+)/.exec(arrow.d)).map((match) => ({ x: Number(match?.[1]), y: Number(match?.[2]) + 3.5 }));
    for (const chip of chips.slice(1)) {
      expect(heads.some((head) => Math.abs(head.y - (chip.y + chip.h / 2)) < 0.01 && head.x < chip.x && chip.x - head.x <= 8), chip.x + " " + chip.y).toBe(true);
    }
    expect(textProblems(layout)).toEqual([]);
    expect(layout.shapes.filter((shape) => shape.t === "text" && /…$/.test(shape.text))).toEqual([]);
  });

  it("draws the settings toggle of a flagged feature in its card thumbnail, with its label, maturity, and default", () => {
    const markup = html(createElement(SchematicSvg, { layout: layoutFeatureThumb(signalsOf(boardGroup)), decorative: true }));
    expect(markup).toContain('aria-hidden="true"');
    expect(markup).toContain(">Board groups</text>");
    expect(markup).toContain(">Beta</text>");
    expect(markup).toContain(">Group related boards in the sidebar.</text>");
    expect(markup).toContain(">/boards/groups/$groupId</text>");
    expect(markup).not.toContain("data-on");
  });
});

describe("features index", () => {
  it("shows product features as a visual showcase and folds internal subsystems below, closed", () => {
    const markup = html(createElement(FeaturesIndex, { ctx: channelContext(one(), "nightly", "/atlas/") }));
    const showcase = markup.slice(markup.indexOf('class="ft-showcase"'), markup.indexOf('id="internal-subsystems"'));
    // Product features in rank order, even though the internal Cache outscores them.
    expect([...showcase.matchAll(/<h3 class="ft-title"><a href="[^"]+">([^<]+)</g)].map((match) => match[1])).toEqual(["Board groups", "Workflows", "Guest links"]);
    expect(showcase).not.toContain(">Cache<");
    // Real screenshots, theme-aware, under the base path; the feature without one gets its schematic.
    expect(showcase).toContain('src="/atlas/assets/visuals/nightly/organize-boards/board-group.light.abc.png" alt="Board groups: Board groups" loading="lazy" decoding="async" width="1280" height="800" class="dark:hidden"');
    expect(showcase).toContain('src="/atlas/assets/visuals/nightly/organize-boards/board-group.dark.abc.png"');
    expect(showcase).toContain('class="hidden dark:block"');
    expect(showcase.match(/<svg class="fs-svg"/g)).toHaveLength(1);
    expect(showcase).toContain('<span class="ft-mat" data-maturity="beta" title="Declared beta in source">Beta</span>');
    expect(showcase).toContain('<p class="ft-pfoot"><code>/boards/groups/$groupId</code><span>3 APIs</span></p>');
    expect(markup).toContain('<details id="internal-subsystems" class="ft-internal-disclosure"><summary>');
    expect(markup).toContain("Internal subsystems <span>(2)</span>");
    expect(markup.slice(markup.indexOf('id="internal-subsystems"'))).toContain('href="/atlas/nightly/features/cache">Cache</a>');
  });

  it("promises screens, toggles, and a technical reference only where the code has them", () => {
    const lede = featuresLede(channelContext(one(), "nightly"));
    expect(lede).toBe("What acme/acme lets people do: 3 product features assembled from routes, flags, and APIs, with captured screens, settings toggles, and a technical reference where the code has them. The 2 internal subsystems behind them are folded below. Compiled from the code.");
    expect(lede).not.toContain("each with its screens");
    expect(featuresLede(channelContext(one(snapshot({ features: [cache] })), "nightly"))).toBe("1 internal subsystem of acme/acme, each from its API surface down to the workspaces, tables, and state machines behind it. Compiled from the code.");
  });

  it("opens the internal subsystems when there is no product feature, and renders nothing for a snapshot without features", () => {
    const internalOnly = html(createElement(FeaturesIndex, { ctx: channelContext(one(snapshot({ features: [cache, telemetry] })), "nightly") }));
    expect(internalOnly).toContain('<details id="internal-subsystems" class="ft-internal-disclosure" open="">');
    expect(internalOnly).not.toContain("ft-showcase");
    const none = html(createElement(FeaturesIndex, { ctx: channelContext(one(buildSnapshot()), "nightly") }));
    expect(none).not.toContain("<details");
    expect(none).not.toContain("<img");
  });
});

describe("feature page", () => {
  const render = (f: Feature, base = "/atlas/") => {
    const ctx = channelContext(one(), "nightly", base);
    const model = featureModel(ctx, f);
    return { model, markup: html(createElement("div", null, createElement(FeatureHero, { ctx, model, md: `nightly/features/${f.slug}.md` }), createElement(FeatureBody, { ctx, model, md: `nightly/features/${f.slug}.md` }))) };
  };

  it("notes the commands past the display limit, like the screens beside them", () => {
    const commands = Array.from({ length: MAX_ENTRY_POINTS + 3 }, (_, index): RefEntity => ({ id: makeEntityId("cli-command", "acme", `job${index}`), kind: "cli-command", name: `acme job${index}`, command: ["acme", `job${index}`], flags: [], args: [], source: src("apps/cli/src/cli.ts", 10 + index), workspace: ws.server }));
    const jobs = feature("jobs", "Jobs", { tier: "product", entities: commands.map((entity) => entity.id), score: 30 });
    const ctx = channelContext(one(snapshot({ entities: [...buildSnapshot().entities, ...entities, ...commands], features: [jobs] })), "nightly");
    const markup = html(createElement(FeatureBody, { ctx, model: featureModel(ctx, jobs), md: "" }));
    const enable = markup.slice(markup.indexOf("Run its commands"));
    expect(enable).toContain("$ acme job5");
    expect(enable).not.toContain("$ acme job6");
    expect(enable).toContain('<p class="ft-entry-more">+3 more</p>');
    const few = feature("few", "Few", { tier: "product", entities: commands.slice(0, MAX_ENTRY_POINTS).map((entity) => entity.id), score: 30 });
    const fewCtx = channelContext(one(snapshot({ entities: [...buildSnapshot().entities, ...entities, ...commands], features: [few] })), "nightly");
    expect(html(createElement(FeatureBody, { ctx: fewCtx, model: featureModel(fewCtx, few), md: "" }))).not.toContain("ft-entry-more");
  });

  it("puts the screenshots, how to enable it, and how it works above a collapsed technical reference for product features", () => {
    const { model, markup } = render(boardGroup);
    expect(model.sections.map((section) => section.id)).toEqual(["screenshots", "enable", "slice", "technical-reference"]);
    const at = (needle: string) => {
      const index = markup.indexOf(needle);
      expect(index, needle).toBeGreaterThanOrEqual(0);
      return index;
    };
    // Hero: breadcrumb, maturity, title, the description, the jump link and the Markdown for agents.
    expect(at('href="/atlas/nightly/features"')).toBeLessThan(at("<h1"));
    expect(markup).toContain('href="#technical-reference"');
    expect(markup).toContain('href="/atlas/nightly/features/board-group.md"');
    // The screenshot, above the fold, linking to its walkthrough step.
    expect(markup).toContain('href="/atlas/nightly/walkthroughs/organize-boards#board-group"');
    expect(markup).toContain('src="/atlas/assets/visuals/nightly/organize-boards/board-group.light.abc.png" alt="Board groups: Board groups" loading="lazy"');
    expect(markup).toContain("Open walkthrough →");
    // The settings toggle preview: label, maturity, description, the switch off by default, key and source.
    const toggle = markup.slice(at('<li class="ft-toggle">'), markup.indexOf("</li>", at('<li class="ft-toggle">')));
    expect(toggle).toContain("<span>Board groups</span>");
    expect(toggle).toContain('data-maturity="beta"');
    expect(toggle).toContain('<p class="ft-toggle-d">Group related boards in the sidebar.</p>');
    expect(toggle).toContain('<span class="ft-switch" role="img" aria-label="Off by default"><span></span></span>');
    expect(toggle).toContain("<code>boardGroupsEnabled</code>");
    expect(toggle).toContain("packages/contracts/src/settings.ts:5");
    // The screen to open, linked to its reference entry.
    expect(markup).toContain("<code>/boards/groups/$groupId</code>");
    // How it works: the wide and the stacked schematic, described in words.
    expect(markup).toContain('<svg class="fs-svg fs-wide" data-mode="wide"');
    expect(markup).toContain('<svg class="fs-svg fs-narrow" data-mode="narrow"');
    expect(markup).toContain('aria-label="Board groups: start (Board groups, /boards/groups/$groupId), then actions (boardGroups.create, boardGroups.list, acme_board_group), then core (server, web), then storage (board_groups)."');
    // The human sections come first; the technical reference is collapsed, and says what it holds.
    expect(at('id="enable"')).toBeLessThan(at('id="slice"'));
    expect(at('id="slice"')).toBeLessThan(at('<details id="technical-reference" class="ft-tech-details">'));
    expect(markup).toContain(`<span class="ft-tech-s">${techSummary(model)}</span>`);
    expect(techSummary(model)).toBe("1 UI route · 2 RPCs · 1 MCP entry · 1 table · 1 flag");
  });

  it("keeps every technical section and anchor inside the technical reference", () => {
    const { model, markup } = render(workflow);
    const reference = markup.slice(markup.indexOf('<details id="technical-reference"'));
    expect(model.technical.map((section) => section.id)).toEqual(["entrypoints", "api", "persistence", "implementation", "flags", "seeds"]);
    for (const { id } of model.technical) expect(reference, id).toContain(`<h3 id="${id}"`);
    expect(reference).toContain("workflows.cancel");
    expect(reference).toContain("workflow_runs");
    expect(reference).toContain('<code class="ff-key">WORKFLOW_RUNNER</code>');
    expect(reference).toContain(">RPC namespace</span>");
    // Outside it: the lifecycle diagram (tested drawing intact), the CLI command, and recent changes.
    const human = markup.slice(0, markup.indexOf('<details id="technical-reference"'));
    expect(human).toContain('<svg class="sm-svg" role="img"');
    expect(human).toContain("$ acme export");
    expect(human).toContain('id="changes"');
    // An env switch is not a settings toggle: listed plainly, with its literal default.
    expect(human).not.toContain('<li class="ft-toggle">');
    expect(human).toContain("<span>Environment variable</span><code>WORKFLOW_RUNNER</code><span>default &quot;local&quot;</span>");
    // Two screenshots: the hero (light only) and a thumbnail (dark only), no broken theme pair.
    expect(human.match(/<img /g)).toHaveLength(2);
  });

  it("opens the technical reference for internal subsystems and marks them in the hero", () => {
    const { model, markup } = render(cache);
    expect(markup).toContain('<span class="ft-tier">Internal subsystem</span>');
    expect(markup).toContain('<details id="technical-reference" class="ft-tech-details" open="">');
    expect(model.sections.map((section) => section.id)).toEqual(["slice", "technical-reference"]);
    expect(markup).not.toContain("<img");
    expect(markup).not.toContain('id="enable"');
  });

  it("uses root-relative links without a base path", () => {
    const { markup } = render(boardGroup, "/");
    expect(markup).toContain('src="/assets/visuals/nightly/organize-boards/board-group.light.abc.png"');
    expect(markup).toContain('href="/nightly/walkthroughs/organize-boards#board-group"');
    expect(markup).not.toContain("/atlas/");
  });
});

describe("product-first changelog", () => {
  it("leads each bucket with product feature cards and folds internal subsystems and platform commits", () => {
    const markup = html(createElement(ChangesView, { ctx: channelContext(one(), "nightly", "/atlas/") }));
    const week = markup.slice(markup.indexOf('id="window:2026-W45"'), markup.indexOf('id="release:v1.1.0"'));
    // The product card: screenshot thumbnail, title with maturity, what the feature does, its commits.
    expect(week).toContain('<article class="cl-group cl-pcard">');
    expect(week).toContain('src="/atlas/assets/visuals/nightly/organize-boards/board-group.light.abc.png"');
    expect(week).toContain('<span class="cl-group-t"><a href="/atlas/nightly/features/board-group">Board groups</a><span class="ft-mat" data-maturity="beta" title="Declared beta in source">Beta</span></span>');
    expect(week).toContain('<p class="cl-summary">Group related boards in the sidebar.</p>');
    expect(week).toContain("feat(boards): board group administration (#12)");
    // The internal Cache group and the platform commit fold below, closed.
    expect(week.indexOf("cl-pcard")).toBeLessThan(week.indexOf("cl-internal"));
    expect(week).toContain('<details class="cl-internal ft-details"><summary>Internal &amp; platform changes (2 commits)</summary>');
    expect(week.slice(week.indexOf("cl-internal"))).toContain('href="/atlas/nightly/features/cache">Cache</a>');
    expect(week.slice(week.indexOf("cl-internal"))).toContain("ci: run tests on every push (#17)");
  });

  it("keeps the fold open in a bucket that changed no product feature, so it never looks empty", () => {
    const markup = html(createElement(ChangesView, { ctx: channelContext(one(), "nightly") }));
    const release = markup.slice(markup.indexOf('id="release:v1.1.0"'));
    expect(release).not.toContain("cl-pcard");
    expect(release).toContain('<details class="cl-internal ft-details" open=""><summary>Internal &amp; platform changes (2 commits)</summary>');
    expect(release).toContain("fix(telemetry): flush on exit");
  });
});

describe("product-first compare and home", () => {
  it("highlights product feature changes first as cards, then internal subsystems as rows", () => {
    const data = twoChannels();
    const head = channelContext(data, "nightly", "/atlas/");
    const base = channelContext(data, "stable", "/atlas/");
    expect(splitFeatureDiffs(data.diffs[0]).updated.map((entry) => entry.slug)).toEqual(["board-group", "workflow", "cache"]);
    const markup = html(createElement(CompareFeatures, { diff: data.diffs[0] as SnapshotDiff, head, base, md: "", pair: "stable...nightly" }));
    const cards = markup.slice(markup.indexOf('aria-label="New and updated product features"'), markup.indexOf('aria-label="New and updated internal subsystems"'));
    expect(cards.indexOf(">Board groups<")).toBeLessThan(cards.indexOf(">Workflows<"));
    expect(cards).toContain('data-status="added"');
    expect(cards).toContain('src="/atlas/assets/visuals/nightly/organize-boards/board-group.light.abc.png"');
    expect(cards).toContain('data-maturity="beta"');
    expect(cards).not.toContain(">Cache<");
    expect(markup.slice(markup.indexOf('aria-label="New and updated internal subsystems"'))).toContain(">Cache</a>");
  });

  it("gives a compare card without a screenshot the light HTML stage, never a scaled-down schematic", () => {
    const data = twoChannels();
    const diff = { ...(data.diffs[0] as SnapshotDiff), features: [...((data.diffs[0] as SnapshotDiff).features ?? []), change(guestLink, "added", "product")] } as SnapshotDiff;
    const head = channelContext({ ...data, diffs: [diff] }, "nightly");
    const base = channelContext({ ...data, diffs: [diff] }, "stable");
    const markup = html(createElement(CompareFeatures, { diff, head, base, md: "", pair: "stable...nightly" }));
    const cards = markup.slice(markup.indexOf('aria-label="New and updated product features"'), markup.indexOf('aria-label="New and updated internal subsystems"'));
    const card = (title: string) => cards.slice(cards.lastIndexOf('<li class="cmp-feature"', cards.indexOf(`>${title}<`)), cards.indexOf("</li>", cards.indexOf(`>${title}<`)));
    expect(card("Board groups")).toContain('src="/assets/visuals/nightly/organize-boards/board-group.light.abc.png"');
    expect(card("Board groups")).toContain('src="/assets/visuals/nightly/organize-boards/board-group.dark.abc.png"');
    expect(card("Guest links")).toContain('<span class="ft-lite"><code>Guest links</code><span>guestLinks.create</span><span>guestLinks.revoke</span></span>');
    expect(cards).not.toContain("<svg");
  });

  it("shows the top product features on the home page, and nothing without one", () => {
    // Three cards keep the real T3 Code `/<channel>` home under its 100 KB budget (six reached 101 KB).
    expect(MAX_HOME_PRODUCT_FEATURES).toBe(3);
    const many = Array.from({ length: MAX_HOME_PRODUCT_FEATURES + 2 }, (_, index) => feature(`p${index}`, `Product ${index}`, { tier: "product", score: 50 - index }));
    const markup = html(createElement(HomeFeatures, { ctx: channelContext(one(snapshot({ features: [cache, ...many] })), "nightly") }));
    expect(markup.match(/class="ft-pcard" data-compact=""/g)).toHaveLength(MAX_HOME_PRODUCT_FEATURES);
    // Budgeted page: no schematic SVG, a light HTML stage with literal names instead.
    expect(markup).not.toContain("<svg class=\"fs-svg\"");
    const real = html(createElement(HomeFeatures, { ctx: channelContext(one(), "nightly") }));
    expect(real).toContain('<span class="ft-lite"><code>Guest links</code><span>guestLinks.create</span><span>guestLinks.revoke</span></span>');
    expect(real).toContain('src="/assets/visuals/nightly/organize-boards/board-group.light.abc.png"');
    expect(markup).not.toContain(">Cache<");
    expect(markup).toContain(`All ${MAX_HOME_PRODUCT_FEATURES + 2}`);
    expect(html(createElement(HomeFeatures, { ctx: channelContext(one(snapshot({ features: [cache] })), "nightly") }))).toBe("");
    expect(html(createElement(HomeFeatures, { ctx: channelContext(one(buildSnapshot()), "nightly") }))).toBe("");
  });
});

describe("command palette ranking", () => {
  const items = buildSearchIndex(channelContext(one(), "nightly")).items;

  it("indexes product features first with their tier and maturity, through the wire format", () => {
    const features = items.filter((entry) => entry.t === "ft");
    expect(features.map((entry) => [entry.n, entry.r, entry.m])).toEqual([["Board groups", "product", "beta"], ["Workflows", "product", undefined], ["Guest links", "product", undefined], ["Cache", "internal", undefined], ["Telemetry", "internal", undefined]]);
    const index = buildSearchIndex(channelContext(one(), "nightly"));
    expect(unpackSearchIndex(packSearchIndex(index))).toEqual(index);
  });

  it("ranks a product feature first for a partial query, above internal subsystems and the same-named schema and tool", () => {
    const results = searchItems(items, "group");
    expect(results[0]).toMatchObject({ t: "ft", n: "Board groups", m: "beta" });
    expect(results.findIndex((entry) => entry.n === "BoardGroup")).toBeGreaterThan(0);
    expect(results.findIndex((entry) => entry.n === "acme_board_group")).toBeGreaterThan(0);
    expect(groupSearchResults(results)[0]?.items[0]?.n).toBe("Board groups");
    // Product before internal at the same match quality.
    const mixed = [
      { t: "e" as const, k: "schema", n: "CacheStore", h: "a" },
      { t: "ft" as const, k: "feature", n: "Cache warming", h: "b", r: "internal" as const },
      { t: "ft" as const, k: "feature", n: "Cache browser", h: "c", r: "product" as const },
    ];
    expect(searchItems(mixed, "cache").map((entry) => entry.n)).toEqual(["Cache browser", "Cache warming", "CacheStore"]);
  });

  it("treats a feature title that differs only by a plural ending as exact, ahead of the same-named schema", () => {
    const results = searchItems(items, "workflow");
    expect(results[0]).toMatchObject({ t: "ft", n: "Workflows" });
    expect(results.findIndex((entry) => entry.t === "e" && entry.n === "Workflow")).toBeGreaterThan(0);
    const plural = [
      { t: "e" as const, k: "schema", n: "Workflow", h: "a" },
      { t: "ft" as const, k: "feature", n: "Workflows", h: "b", r: "product" as const, m: "beta" as const },
    ];
    expect(groupSearchResults(searchItems(plural, "workflow")).map((group) => group.t)).toEqual(["ft", "e"]);
    expect(searchItems(plural, "workflows")[0]?.n).toBe("Workflows");
  });

  it("still opens with an exact reference name (PORT) over partial feature matches", () => {
    const exact = [
      { t: "ft" as const, k: "feature", n: "Port forwarding", h: "a", r: "product" as const, m: "beta" as const },
      { t: "ft" as const, k: "feature", n: "Port registry", h: "b", r: "internal" as const },
      { t: "e" as const, k: "env-var", n: "PORT", h: "c" },
    ];
    const results = searchItems(exact, "PORT");
    expect(results[0]).toMatchObject({ t: "e", n: "PORT" });
    expect(groupSearchResults(results)[0]?.t).toBe("e");
  });

  // The T3 Code shapes the review measured: a short or partial query must not be swallowed by features.
  const realistic = [
    { t: "e" as const, k: "env-var", n: "PORT", h: "reference/env#port" },
    { t: "e" as const, k: "schema", n: "PortSchema", h: "reference/schemas#port" },
    { t: "e" as const, k: "env-var", n: "SSH_TTY", h: "reference/env#ssh-tty" },
    { t: "e" as const, k: "external-process", n: "ssh.exe", h: "reference/processes#ssh" },
    { t: "e" as const, k: "schema", n: "ThreadGroup", h: "reference/schemas#thread-group" },
    { t: "e" as const, k: "schema", n: "Workflow", h: "reference/schemas#workflow" },
    { t: "e" as const, k: "schema", n: "Release", h: "reference/schemas#release" },
    { t: "e" as const, k: "schema", n: "Request", h: "reference/schemas#request" },
    { t: "e" as const, k: "external-process", n: "sh", h: "reference/processes#sh" },
    { t: "e" as const, k: "env-var", n: "SNAP", h: "reference/env#snap" },
    { t: "ft" as const, k: "feature", n: "Thread groups", h: "features/thread-group", r: "product" as const, m: "beta" as const },
    { t: "ft" as const, k: "feature", n: "Workflows", h: "features/workflow", r: "product" as const, m: "beta" as const },
    { t: "ft" as const, k: "feature", n: "Review", h: "features/review", r: "product" as const },
    { t: "ft" as const, k: "feature", n: "Preview", h: "features/preview", r: "product" as const },
    { t: "ft" as const, k: "feature", n: "Pull Request", h: "features/pull-request", r: "product" as const },
    { t: "ft" as const, k: "feature", n: "Scheduled Task", h: "features/scheduled-task", r: "product" as const },
    { t: "ft" as const, k: "feature", n: "Source Control", h: "features/source-control", r: "product" as const },
    ...["Port Forward List", "Port Forward Start", "Port Forward Stop", "Port Forward Shares Loopback", "Preview Import Cooky", "Preview Import Source"].map((n) => ({ t: "ft" as const, k: "feature", n, h: `features/${n}`, r: "internal" as const })),
    ...["Discover Ssh Host", "Fetch Ssh Session State", "Resolve Ssh Host", "Release Ssh Tunnel Claim", "Bootstrap Ssh Bearer Session", "Disconnect Ssh Environment", "Resolve Ssh Password Prompt", "Fetch Ssh Environment Descriptor"].map((n) => ({ t: "ft" as const, k: "feature", n, h: `features/${n}`, r: "internal" as const })),
  ];
  const top = (query: string, n = 1) => searchItems(realistic, query).slice(0, n).map((entry) => entry.n);

  it("opens a partial query (POR) with the reference prefix match, not internal subsystems that merely contain it", () => {
    expect(top("POR")).toEqual(["PORT"]);
    expect(top("PORT")).toEqual(["PORT"]);
    expect(groupSearchResults(searchItems(realistic, "POR"))[0]).toMatchObject({ t: "e", items: [{ n: "PORT" }, { n: "PortSchema" }] });
    // Internal subsystems rank as the names they are: a prefix match on them sits below the shorter reference prefixes.
    const por = searchItems(realistic, "POR").map((entry) => entry.n);
    expect(por.indexOf("PortSchema")).toBeLessThan(por.indexOf("Port Forward List"));
    expect(por.indexOf("Port Forward List")).toBeLessThan(por.indexOf("Preview Import Cooky"));
  });

  it("puts reference rows for ssh above the internal subsystems that only contain it", () => {
    expect(top("ssh", 2)).toEqual(["SSH_TTY", "ssh.exe"]);
    expect(groupSearchResults(searchItems(realistic, "ssh"))[0]?.t).toBe("e");
  });

  it("keeps the product-first guarantees for whole words and plurals: group, workflow", () => {
    expect(searchItems(realistic, "group")[0]).toMatchObject({ t: "ft", n: "Thread groups", m: "beta" });
    expect(top("group", 2)).toEqual(["Thread groups", "ThreadGroup"]);
    expect(searchItems(realistic, "workflow")[0]).toMatchObject({ t: "ft", n: "Workflows", m: "beta" });
    expect(top("workflow", 2)).toEqual(["Workflows", "Workflow"]);
    expect(groupSearchResults(searchItems(realistic, "group"))[0]?.t).toBe("ft");
  });

  it("stays balanced on one- and two-letter queries: features lead only where they match as well", () => {
    for (const query of ["s", "re"]) {
      const results = searchItems(realistic, query);
      const features = results.filter((entry) => entry.t === "ft");
      expect(features.length, query).toBeLessThan(results.length);
      // Features that only contain the letters never outrank a reference name that starts with them.
      const firstReference = results.findIndex((entry) => entry.t === "e" && entry.n.toLowerCase().startsWith(query));
      for (const [index, entry] of results.entries()) if (entry.t === "ft" && !entry.n.toLowerCase().startsWith(query)) expect(index, `${query} ${entry.n}`).toBeGreaterThan(firstReference);
    }
    expect(top("re")).toEqual(["Review"]);
    expect(top("re", 8)).toContain("Release");
  });
});

describe("feature stylesheet", () => {
  const css = readFileSync(new URL("../src/styles/global.css", import.meta.url), "utf8");
  const rule = (selector: string) => new RegExp(`\\n  ${selector.replace(/[.*+?^${}()|[\]\\>]/g, "\\$&")} \\{\\n([^}]*)\\}`).exec(css)?.[1] ?? "";

  it("defines no schematic class that nothing draws", () => {
    const dir = new URL("../src/", import.meta.url).pathname;
    const sources = (path: string): string[] => readdirSync(path, { withFileTypes: true }).flatMap((entry) => (entry.isDirectory() ? sources(join(path, entry.name)) : /\.(ts|tsx|astro)$/.test(entry.name) ? [readFileSync(join(path, entry.name), "utf8")] : []));
    const code = sources(dir).join("\n");
    const defined = [...new Set([...css.matchAll(/\.(fs-[a-z0-9-]+)/g)].map((match) => match[1] as string))];
    // Classes built from a value (`fs-stage-${id}`, `fs-mat-${maturity}`) are used through their prefix.
    const unused = defined.filter((name) => !code.includes(name) && !/^fs-(stage|mat|mat-t)-/.test(name));
    expect(unused).toEqual([]);
    expect(defined).not.toContain("fs-text-f");
  });

  it("keeps feature rows and entry chips inside a phone-width row", () => {
    expect(rule(".ft-end")).toContain("max-w-full");
    expect(rule(".ft-entry-chips > li")).toMatch(/min-w-0 max-w-full/);
    expect(rule(".ft-entry-chips code")).toContain("min-w-0");
  });
});
