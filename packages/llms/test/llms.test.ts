import { canonicalStringify, makeEntityId, type Feature, type Snapshot } from "@everdoc/ir";
import { describe, expect, it } from "vitest";
import { buildSnapshot } from "../../ir/test/fixture.js";
import { canonicalUrl, comparePagePath, flowDocPath, MAX_FLOW_PAGES, MAX_SCHEMAS_PER_PAGE, planPages, rankFlows, renderComparePage, renderDiffMarkdown, renderLlmsFullTxt, renderLlmsTxt, renderMarkdownPages, schemaGroups, withFrontmatter } from "../src/index.js";
import type { SnapshotDiff } from "@everdoc/ir";

const stable = buildSnapshot();
const nightly: Snapshot = buildSnapshot({ meta: { ...stable.meta, channel: "nightly", ref: "main", commit: "fedcba9876543210fedcba9876543210fedcba98" } });

const diff: SnapshotDiff = {
  schemaVersion: 1,
  base: { commit: stable.meta.commit, ref: "v1.0.0", channel: "stable", contentHash: stable.contentHash },
  head: { commit: nightly.meta.commit, ref: "main", channel: "nightly", contentHash: nightly.contentHash },
  identical: false,
  headline: "+1 RPC · 1 breaking · 2 fixes",
  summary: {
    entities: { added: 1, removed: 0, modified: 1, renamed: 0, moved: 0 },
    severity: { breaking: 1, notable: 1, patch: 0 },
    byKind: { rpc: { added: 1, removed: 0, modified: 1, renamed: 0, moved: 0 } },
    graph: { nodesAdded: 0, nodesRemoved: 0, edgesAdded: 0, edgesRemoved: 0, layerViolationsIntroduced: 0 },
    flows: { added: 0, removed: 0, modified: 0 },
    docs: { becameStale: 0, fixed: 0 },
    findingsIntroduced: 0,
  },
  entities: [
    {
      id: makeEntityId("rpc", "thread.create"),
      kind: "rpc",
      name: "thread.create",
      op: "modified",
      severity: "breaking",
      breaking: true,
      reasons: ["input gained required field `projectId`"],
      fieldChanges: [{ path: "input.projectId", op: "added", after: "string", breaking: true, severity: "breaking", reason: "input gained required field `projectId`" }],
      subsystem: "server",
      evidence: [{ sha: "c".repeat(40), subject: "feat(server): require projects (#42)", pr: 42, match: "symbol" }],
    },
    { id: makeEntityId("rpc", "thread.archive"), kind: "rpc", name: "thread.archive", op: "added", severity: "notable", breaking: false, reasons: ["RPC added"], fieldChanges: [], evidence: [] },
  ],
  graph: { nodesAdded: [], nodesRemoved: [], edgesAdded: [], edgesRemoved: [], layerViolations: [] },
  flows: { added: [], removed: [], modified: [] },
  docs: { added: [], removed: [], becameStale: [], fixed: [] },
  findings: { introduced: [], resolved: [], persisting: [] },
  commits: { source: "git", base: stable.meta.commit, head: nightly.meta.commit, total: 3, cited: 1 },
  notes: [
    {
      subsystem: "server",
      title: "Server",
      headline: "1 breaking · 2 fixes",
      counts: { breaking: 1, notable: 1, patch: 0, features: 0, fixes: 2, performance: 0, added: { rpc: 1 }, removed: {} },
      sections: [
        { kind: "breaking", title: "Breaking Changes", items: [{ text: "RPC `thread.create`: input gained required field `projectId`", entities: ["rpc:thread.create"], commits: ["c".repeat(40)], prs: [42], severity: "breaking" }] },
        { kind: "fixes", title: "Fixes", items: [{ text: "fix(server): a (#43)", entities: [], commits: ["d".repeat(40)], prs: [43] }, { text: "fix(server): b", entities: [], commits: ["e".repeat(40)], prs: [] }] },
      ],
    },
  ],
};

describe("llms.txt", () => {
  const text = renderLlmsTxt({ title: "Acme Atlas", description: "Acme, mapped.", siteUrl: "https://acme.dev/atlas/", channels: [{ name: "stable", label: "Stable", snapshot: stable }, { name: "nightly", snapshot: nightly }], diffs: [diff] });

  it("follows the llms.txt structure: H1, blockquote, H2 link sections, Optional last", () => {
    const lines = text.split("\n");
    expect(lines[0]).toBe("# Acme Atlas");
    expect(lines[2]).toBe("> Acme, mapped.");
    const sections = lines.filter((line) => line.startsWith("## "));
    expect(sections).toEqual(["## Channels", "## Architecture", "## Flows", "## Reference", "## Insights and rules", "## Compare", "## MCP", "## Optional"]);
    for (const line of lines.filter((item) => item.startsWith("- "))) expect(line).toMatch(/^- \[[^\]]+\]\([^)]+\)(: .+)?$/);
  });

  it("links channels, references, the compare page, and the MCP endpoint", () => {
    expect(text).toContain("- [Stable (v1.0.0)](https://acme.dev/atlas/stable/index.md): commit 0123456789ab from 2026-11-01");
    expect(text).toContain("(https://acme.dev/atlas/stable/reference/rpc/thread.md): 1 methods");
    expect(text).toContain("- [stable → nightly](https://acme.dev/atlas/compare/stable...nightly.md): +1 RPC · 1 breaking · 2 fixes");
    expect(text).toContain("- [MCP endpoint](https://acme.dev/atlas/mcp): Streamable HTTP");
    expect(text).toContain("- [Full dump: nightly](https://acme.dev/atlas/nightly/llms-full.txt)");
  });

  it("uses root-relative links without a site URL", () => {
    expect(renderLlmsTxt({ title: "Acme", channels: [{ name: "stable", snapshot: stable }] })).toContain("](/stable/architecture.md)");
  });

  it("prefixes root-relative links with a non-root base path", () => {
    for (const basePath of ["/atlas/", "atlas", "/atlas"]) {
      const links = [...renderLlmsTxt({ title: "Acme", basePath, channels: [{ name: "stable", snapshot: stable }], diffs: [diff] }).matchAll(/\]\(([^)]+)\)/g)].map((match) => match[1] as string).filter((link) => !link.startsWith("http"));
      expect(links.length).toBeGreaterThan(5);
      expect(links.filter((link) => !link.startsWith("/atlas/")), basePath).toEqual([]);
      expect(links).toContain("/atlas/mcp");
    }
    expect(renderLlmsTxt({ title: "Acme", basePath: "/atlas/", siteUrl: "https://acme.dev/docs", channels: [{ name: "stable", snapshot: stable }] })).toContain("](https://acme.dev/docs/stable/architecture.md)");
  });
});

describe("llms-full.txt", () => {
  const full = renderLlmsFullTxt(stable, diff);

  it("dumps every surface compactly with required/default markers", () => {
    expect(full.startsWith("# acme/acme (stable: v1.0.0)\n")).toBe(true);
    for (const heading of ["## Workspaces (2)", "## CLI commands (1)", "## Environment variables (1)", "## RPC methods (1)", "## HTTP routes (1)", "## IPC channels (1)", "## MCP (1 tools, 1 resources, 1 prompts)", "## UI routes (1)", "## Schemas (1)", "## Key flows (1 of 1)", "## Docs (1 indexed, 0 drifting)"]) {
      expect(full).toContain(heading);
    }
    expect(full).toContain("- `acme serve <cwd?>` --port=3773 — Start the server");
    expect(full).toContain("- `thread.create`({ title: string }) → Thread ! \"NotFound\" | 404");
  });

  it("appends breaking and notable changes when given a diff", () => {
    expect(full).toContain("## Changes stable → nightly");
    expect(full).toContain("- BREAKING rpc `thread.create` modified: input gained required field `projectId`");
  });
});

describe("markdown pages", () => {
  const pages = renderMarkdownPages(stable, [diff]);
  const keys = Object.keys(pages);

  it("mirrors the site IA with sorted, deterministic keys", () => {
    expect(keys).toEqual([...keys].sort());
    for (const key of ["index.md", "architecture.md", "architecture/acme-web.md", "architecture/acme-server.md", "flows.md", "flows/create-thread.md", "reference/cli.md", "reference/env.md", "reference/rpc/thread.md", "reference/http/api-threads.md", "reference/ipc.md", "reference/mcp.md", "reference/routes.md", "changes.md", "about/coverage.md", "compare/stable...nightly.md"]) {
      expect(keys).toContain(key);
    }
    expect(keys.some((key) => key.startsWith("reference/schemas/"))).toBe(true);
    expect(comparePagePath(diff)).toBe("compare/stable...nightly.md");
  });

  it("anchors every entity on the page the plan assigns it", () => {
    const plan = planPages(stable);
    for (const entity of stable.entities) {
      const page = plan.entities.get(entity.id);
      expect(page, entity.id).toBeDefined();
      expect(pages[page?.path as string], entity.id).toContain(`<a id="${page?.anchor}"></a>`);
    }
  });

  it("has no broken relative links between pages", () => {
    for (const [path, content] of Object.entries(pages)) {
      for (const match of content.matchAll(/\]\(((?:\.\.\/|[a-z])[^)#:]*\.md)(#[^)]*)?\)/g)) {
        const target = new URL(match[1] as string, `https://x/${path}`).pathname.slice(1);
        if (target.startsWith("compare/") || path.startsWith("compare/")) continue;
        expect(keys, `${path} → ${match[1]}`).toContain(target);
      }
    }
  });

  it("renders entity details with permalinks pinned to the commit", () => {
    expect(pages["reference/rpc/thread.md"]).toContain("- Input: `{ title: string }`");
    expect(pages["reference/rpc/thread.md"]).toContain("(https://github.com/acme/acme/blob/0123456789abcdef0123456789abcdef01234567/packages/contracts/src/rpc.ts#L20-L28)");
    expect(pages["flows/create-thread.md"]).toContain("1. **Send RPC**: web → server via rpc");
  });

  it("renders compare pages with evidence links and capped release notes", () => {
    const compare = renderDiffMarkdown(diff, { repoUrl: "https://github.com/acme/acme", maxNoteItems: 1 });
    expect(compare).toContain("> **+1 RPC · 1 breaking · 2 fixes**");
    expect(compare).toContain("- **RPC `thread.create`** · modified: input gained required field `projectId` ([#42](https://github.com/acme/acme/pull/42))");
    expect(compare).toContain("#### Fixes (2)\n\n- fix(server): a ([#43](https://github.com/acme/acme/pull/43))\n- … and 1 more");
    expect(pages["compare/stable...nightly.md"]).toBe(renderComparePage(diff, stable));
    expect(pages["compare/stable...nightly.md"]).toContain(renderDiffMarkdown(diff, { repoUrl: stable.meta.repo.url }));
  });

  it("starts every page with YAML frontmatter: title, description, canonical HTML URL, and channel", () => {
    const withSite = renderMarkdownPages(stable, [diff], { siteUrl: "https://atlas.acme.dev/docs/" });
    const fields = (page: string) => Object.fromEntries([.../^---\n([\s\S]*?)\n---\n\n# /.exec(page)?.[1]?.matchAll(/^(\w+): (.+)$/gm) ?? []].map((match) => [match[1], JSON.parse(match[2] as string) as string]));
    expect(fields(withSite["architecture.md"] as string)).toEqual({ title: "Architecture", description: expect.any(String), canonical: "https://atlas.acme.dev/docs/stable/architecture", channel: "stable" });
    expect(fields(withSite["index.md"] as string)).toMatchObject({ description: `Architecture, flows, and API reference for ${stable.meta.repo.name}, compiled from source by Everdoc.`, canonical: "https://atlas.acme.dev/docs/stable" });
    expect(fields(withSite["reference/rpc/thread.md"] as string).canonical).toBe("https://atlas.acme.dev/docs/stable/reference/rpc/thread");
    expect(fields(withSite["compare/stable...nightly.md"] as string)).toEqual({ title: "stable → nightly", description: `stable → nightly: ${diff.headline}`, canonical: "https://atlas.acme.dev/docs/compare/stable...nightly" });
    for (const [path, page] of Object.entries(withSite)) {
      if (path === "skill.md") continue;
      const meta = fields(page);
      expect(meta.title, path).toBeTruthy();
      expect(meta.description?.length, path).toBeLessThanOrEqual(200);
    }
    // The Agent Skill keeps its own frontmatter; without a site URL there is no canonical link.
    expect(withSite["skill.md"]).toMatch(/^---\nname: /);
    expect(pages["architecture.md"]).not.toContain("canonical:");
    expect(pages["architecture.md"]).toMatch(/^---\ntitle: "Architecture"\ndescription: "[^"]+"\nchannel: "stable"\n---\n\n# Architecture\n/);
  });

  it("describes a page by its first prose paragraph, as plain text, and quotes values safely", () => {
    const page = withFrontmatter('# The `api` "core"\n\n> provenance\n\n| a | b |\n\nSee [the **guide**](x.md) for `serve`: it starts the server.\n', { channel: "stable" });
    expect(page.split("\n").slice(0, 5)).toEqual(["---", 'title: "The api \\"core\\""', 'description: "See the guide for serve: it starts the server."', 'channel: "stable"', "---"]);
    expect(withFrontmatter("# Empty\n\n## Only headings\n", { repoName: "Acme" })).toContain('description: "Empty for Acme, compiled from source by Everdoc."');
    expect(withFrontmatter(`# Long\n\n${"word ".repeat(80)}\n`)).toMatch(/description: "(?:word ){30,}word…"/);
    expect(withFrontmatter("no title")).toBe("no title");
    expect(withFrontmatter(page)).toBe(page);
    expect(canonicalUrl("https://acme.dev/", "stable/index.md")).toBe("https://acme.dev/stable");
    expect(canonicalUrl(undefined, "stable/index.md")).toBeUndefined();
  });

  it("is deterministic across runs and JSON round-trips", () => {
    const again = renderMarkdownPages(JSON.parse(canonicalStringify(stable)) as Snapshot, [diff]);
    expect(canonicalStringify(again)).toBe(canonicalStringify(pages));
    expect(renderLlmsFullTxt(JSON.parse(JSON.stringify(stable)) as Snapshot)).toBe(renderLlmsFullTxt(stable));
  });
});

describe("page plan limits", () => {
  it("groups schemas by owning workspace and splits a large group by directory, then by file", () => {
    const web = stable.workspaces[0] as Snapshot["workspaces"][number];
    const schema = (name: string, path: string): Extract<Snapshot["entities"][number], { kind: "schema" }> => ({ id: makeEntityId("schema", name), kind: "schema", name, source: { path, line: 1 }, workspace: web.id, shape: { kind: "object", fields: [] } });
    const small = schemaGroups([schema("A", "apps/web/src/a.ts"), schema("B", "apps/web/src/deep/b.ts")], new Map([[web.id, web]]));
    expect([...small.keys()]).toEqual(["web"]);
    const many = [
      ...Array.from({ length: MAX_SCHEMAS_PER_PAGE }, (_, index) => schema(`X${index}`, `apps/web/src/state/x${index % 3}.ts`)),
      ...Array.from({ length: 10 }, (_, index) => schema(`Y${index}`, `apps/web/src/y.ts`)),
    ];
    const split = schemaGroups(many, new Map([[web.id, web]]));
    expect([...split.keys()]).toEqual(["web/state", "web/y"]);
    expect(split.get("web/state")).toHaveLength(MAX_SCHEMAS_PER_PAGE);
    const plan = planPages(buildSnapshot({ entities: [...stable.entities.filter((entity) => entity.kind !== "schema"), ...many] }));
    expect([...plan.schemaLabels.values()]).toEqual(["web/state", "web/y"]);
    expect(plan.entities.get(makeEntityId("schema", "Y1"))?.path).toBe("reference/schemas/web-y.md");
  });

  it("gives only the top-ranked flows a page and lists the rest on flows.md", () => {
    const flows = Array.from({ length: MAX_FLOW_PAGES + 5 }, (_, index) => ({ id: makeEntityId("flow", `f${index}`), title: `Flow ${index}`, trigger: { kind: "rpc", label: `m${index}` }, steps: [], pinned: false, score: index }));
    const snapshot = buildSnapshot({ flows });
    const plan = planPages(snapshot);
    expect(plan.flowPages.size).toBe(MAX_FLOW_PAGES);
    expect(rankFlows(flows)[0]?.id).toBe(makeEntityId("flow", `f${MAX_FLOW_PAGES + 4}`));
    expect(flowDocPath(plan, makeEntityId("flow", "f0"))).toBe("flows.md#f0");
    expect(flowDocPath(plan, makeEntityId("flow", `f${MAX_FLOW_PAGES + 4}`))).toBe(`flows/f${MAX_FLOW_PAGES + 4}.md`);
    const pages = renderMarkdownPages(snapshot);
    expect(Object.keys(pages).filter((path) => path.startsWith("flows/"))).toHaveLength(MAX_FLOW_PAGES);
    expect(pages["flows.md"]).toContain('<a id="f0"></a>');
    expect(pages["flows.md"]).toContain("[Flow 0](#f0)");
  });

  it("ranks pinned flows ahead of higher-scoring discovered key flows", () => {
    const flow = (name: string, score: number, extra: { pinned?: boolean; tags?: string[] }) => ({ id: makeEntityId("flow", name), title: name, trigger: { kind: "rpc", label: name }, steps: [], pinned: false, score, ...extra });
    const flows = [flow("hot", 900, { tags: ["key"] }), flow("plain", 500, {}), flow("pinned", 3, { pinned: true, tags: ["key"] })];
    expect(rankFlows(flows).map((item) => item.title)).toEqual(["pinned", "hot", "plain"]);
  });
});

describe("vertical feature markdown", () => {
  function featuredSnapshot(): Snapshot {
    const snapshot = buildSnapshot();
    const rpc = snapshot.entities.find((entity) => entity.kind === "rpc")!;
    const machine = {
      id: makeEntityId("state-machine", "thread", "packages/contracts/src/machine.ts"),
      name: "thread",
      source: { path: "packages/contracts/src/machine.ts", line: 2 },
      states: ["draft", "open"],
      initialStates: ["draft"],
      transitions: [{ from: "draft", to: "open", event: "publish", source: { path: "packages/contracts/src/machine.ts", line: 4 } }],
    };
    const feature: Feature = {
      id: makeEntityId("feature", "threads"),
      slug: "threads",
      title: "Threads",
      summary: "2 workspaces · 2 entities · 1 state machine",
      seeds: [{ kind: "rpc-namespace" as const, value: "thread" }],
      workspaces: snapshot.workspaces.map((workspace) => workspace.id),
      modules: snapshot.graph.nodes.map((node) => node.id),
      entities: [rpc.id],
      flows: [snapshot.flows[0]!.id],
      stateMachines: [machine.id],
      docs: [snapshot.docs[0]!.id],
      score: 30,
    };
    const flag = {
      id: makeEntityId("feature-flag", "threadsEnabled"),
      key: "threadsEnabled",
      kind: "setting" as const,
      maturity: "beta" as const,
      defaultValue: false,
      label: "Threads",
      description: "Enables threaded discussions",
      source: { path: "packages/contracts/src/settings.ts", line: 3 },
      gates: [{ path: "apps/server/src/http.ts", line: 9 }, { path: "apps/server/src/jobs.ts", line: 11 }, { path: "apps/web/src/routes.tsx", line: 14 }, { path: "apps/web/src/thread-list.tsx", line: 22 }],
    };
    feature.flags = [flag.id];
    snapshot.stateMachines = [machine];
    snapshot.featureFlags = [flag];
    snapshot.features = [feature];
    snapshot.history!.commits[0]!.features = [feature.id];
    snapshot.history!.changelog = [{
      id: "release:v1.0.0",
      kind: "release",
      label: "v1.0.0",
      date: "2026-11-01",
      tag: "v1.0.0",
      groups: [{ featureId: feature.id, slug: feature.slug, title: feature.title, breaking: [], features: [{ sha: "0123456", subject: "feat(server): add threads", date: "2026-11-01T12:00:00Z", type: "feat" }], fixes: [], other: [] }],
      counts: { commits: 1, breaking: 0, features: 1, fixes: 0 },
    }];
    return snapshot;
  }

  it("plans and renders features.md plus vertical feature pages with Mermaid state machines", () => {
    const snapshot = featuredSnapshot();
    const plan = planPages(snapshot);
    expect(plan.features.get("feature:threads")).toBe("threads");
    const pages = renderMarkdownPages(snapshot);
    expect(pages["features.md"]).toContain("| [Threads](features/threads.md) |");
    expect(pages["features/threads.md"]).toContain("## API surface");
    expect(pages["features/threads.md"]).toContain("```mermaid");
    expect(pages["features/threads.md"]).toContain("stateDiagram-v2");
    expect(pages["features/threads.md"]).toContain("## Activation & feature flags");
    expect(pages["features/threads.md"]).toContain("`threadsEnabled`");
    expect(pages["features/threads.md"]).toContain("beta");
    expect(pages["features/threads.md"]).toContain("Enables threaded discussions");
    expect(pages["features/threads.md"]).toContain("apps/server/src/http.ts#L9");
    expect(pages["features/threads.md"]).toContain("apps/server/src/jobs.ts#L11");
    expect(pages["features/threads.md"]).toContain("apps/web/src/routes.tsx#L14");
    expect(pages["features/threads.md"]).toContain("apps/web/src/thread-list.tsx#L22");
    expect(pages["features/threads.md"]).not.toContain("+1");
  });

  it("uses feature-grouped changelog buckets in changes.md and feature sections in llms outputs", () => {
    const snapshot = featuredSnapshot();
    const pages = renderMarkdownPages(snapshot);
    expect(pages["changes.md"]).toContain("## Feature changelog");
    expect(pages["changes.md"]).toContain("[Threads](features/threads.md)");
    expect(pages["changes.md"]).not.toContain("## Commits since the previous release");
    const txt = renderLlmsTxt({ title: "Acme", channels: [{ name: "stable", snapshot }] });
    expect(txt).toContain("## Features");
    expect(txt).toContain("- [Threads](/stable/features/threads.md)");
    expect(renderLlmsFullTxt(snapshot)).toContain("## Features (1)");
  });

  it("renders New & updated features in compare markdown", () => {
    const withFeatures: SnapshotDiff = { ...diff, features: [{ id: "feature:threads", slug: "threads", title: "Threads", status: "expanded", addedEntities: ["rpc:thread.archive"], removedEntities: [], addedFlows: [], addedTables: [], addedStateMachines: [], headline: "+1 entity", evidence: [{ sha: "c".repeat(40), subject: "feat: expand", match: "history" }] }] };
    expect(renderDiffMarkdown(withFeatures)).toContain("## New & updated features");
    expect(renderDiffMarkdown(withFeatures)).toContain("**Threads** · expanded: +1 entity");
  });

  it("separates removed features from new & updated in compare markdown", () => {
    const mixed: SnapshotDiff = { ...diff, features: [
      { id: "feature:threads", slug: "threads", title: "Threads", status: "expanded", addedEntities: [], removedEntities: [], addedFlows: [], addedTables: [], addedStateMachines: [], headline: "+1 entity", evidence: [] },
      { id: "feature:legacy", slug: "legacy", title: "Legacy", status: "removed", addedEntities: [], removedEntities: ["rpc:legacy.run"], addedFlows: [], addedTables: [], addedStateMachines: [], headline: "removed", evidence: [] },
    ] };
    const md = renderDiffMarkdown(mixed);
    expect(md).toContain("## New & updated features");
    expect(md).toContain("## Removed features");
    const updated = md.indexOf("## New & updated features");
    const removed = md.indexOf("## Removed features");
    expect(md.indexOf("**Legacy**")).toBeGreaterThan(removed);
    expect(md.indexOf("**Threads**")).toBeGreaterThan(updated);
    expect(md.indexOf("**Threads**")).toBeLessThan(removed);
  });

  it("marks truncated changelog lists so counts never disagree silently", () => {
    const snapshot = featuredSnapshot();
    const items = Array.from({ length: 25 }, (_, index) => ({ sha: String(index).padStart(40, "0"), subject: `feat: item ${index}`, date: "2026-11-01T12:00:00Z", type: "feat" as const }));
    snapshot.history!.changelog = [{
      id: "release:v1.0.0",
      kind: "release",
      label: "v1.0.0",
      date: "2026-11-01",
      tag: "v1.0.0",
      groups: [{ featureId: "feature:threads", slug: "threads", title: "Threads", breaking: [], features: items, fixes: [], other: [] }],
      counts: { commits: 25, breaking: 0, features: 25, fixes: 0 },
    }];
    const pages = renderMarkdownPages(snapshot);
    expect(pages["changes.md"]).toContain("… and 5 more");
  });

  it("keeps the full commits-by-type changes.md for zero-feature repositories without truncating past 20 commits", () => {
    const snapshot = buildSnapshot();
    snapshot.features = [];
    snapshot.history!.commits = Array.from({ length: 25 }, (_, index) => ({
      sha: String(index + 1).padStart(40, "a"),
      subject: `feat(server): add item ${index + 1}`,
      date: `2026-11-01T12:${String(index).padStart(2, "0")}:00Z`,
      type: "feat",
    }));
    snapshot.history!.changelog = [{
      id: "window:2026-W44",
      kind: "window",
      label: "2026-W44",
      date: "2026-11-01",
      groups: [],
      platform: [{ sha: "a".repeat(40), subject: "feat(server): add item 1", date: "2026-11-01T12:00:00Z", type: "feat" }],
      counts: { commits: 1, breaking: 0, features: 1, fixes: 0 },
    }];
    const pages = renderMarkdownPages(snapshot);
    expect(pages["changes.md"]).not.toContain("## Feature changelog");
    expect(pages["changes.md"]).not.toContain("Platform / cross-cutting");
    expect(pages["changes.md"]).toContain("## Commits since the previous release (25)");
    expect(pages["changes.md"]).toContain("feat(server): add item 25");
    expect(pages["changes.md"]).not.toContain("… and 5 more");
  });

  it("keeps the releases table in changes.md even when changelog buckets exist", () => {
    const snapshot = featuredSnapshot();
    snapshot.history!.releases = [{ tag: "v1.0.0", channel: "stable", date: "2026-11-01T12:00:00Z", commit: "0".repeat(40) }];
    const pages = renderMarkdownPages(snapshot);
    expect(pages["changes.md"]).toContain("## Releases");
    expect(pages["changes.md"]).toContain("## Feature changelog");
  });

  it("links feature pages to their canonical HTML routes", () => {
    const snapshot = featuredSnapshot();
    const pages = renderMarkdownPages(snapshot, [], { siteUrl: "https://docs.example.com" });
    expect(pages["features.md"]).toContain('canonical: "https://docs.example.com/stable/features"');
    expect(pages["features/threads.md"]).toContain('canonical: "https://docs.example.com/stable/features/threads"');
    expect(pages["index.md"]).toContain("canonical:");
  });

  it("groups product features before internal subsystems and links walkthrough screens", () => {
    const snapshot = featuredSnapshot();
    const product = snapshot.features![0]!;
    product.tier = "product";
    product.visuals = [{ flowId: "product-tour", stepId: "threads", title: "Threads", route: "/threads" }];
    const internal: Feature = { id: "feature:projection", slug: "projection", title: "Projection", seeds: [], workspaces: [], modules: [], entities: [], flows: [], tier: "internal" };
    snapshot.features = [internal, product];
    snapshot.visualFlows = [{ id: "product-tour", title: "Product tour", source: "capture", steps: [{ id: "threads", title: "Threads", route: "/threads", images: {} }] }];
    snapshot.history!.changelog![0]!.groups = [
      { featureId: internal.id, slug: internal.slug, title: internal.title, tier: "internal", breaking: [], features: [{ sha: "0123456", subject: "feat: internal projection", date: "2026-11-01T12:00:00Z", type: "feat" }], fixes: [], other: [] },
      { ...snapshot.history!.changelog![0]!.groups[0]!, tier: "product" },
    ];
    const pages = renderMarkdownPages(snapshot);
    expect(pages["features.md"]).toContain("## Product features");
    expect(pages["features.md"]).toContain("## Internal subsystems");
    expect(pages["features.md"]!.indexOf("[Threads](features/threads.md)")).toBeLessThan(pages["features.md"]!.indexOf("[Projection](features/projection.md)"));
    expect(pages["features/threads.md"]).toContain("## Walkthrough screens");
    expect(pages["features/threads.md"]).toContain("[Threads](../walkthroughs/product-tour.md#threads)");
    const changes = pages["changes.md"]!;
    expect(changes.indexOf("[Threads](features/threads.md)")).toBeLessThan(changes.indexOf("[Projection](features/projection.md)"));
  });

  it("orders product feature diffs before internal feature diffs in compare markdown", () => {
    const withFeatures: SnapshotDiff = { ...diff, features: [
      { id: "feature:projection", slug: "projection", title: "Projection", tier: "internal", status: "added", addedEntities: [], removedEntities: [], addedFlows: [], addedTables: [], addedStateMachines: [], headline: "added", evidence: [] },
      { id: "feature:threads", slug: "threads", title: "Threads", tier: "product", status: "expanded", addedEntities: [], removedEntities: [], addedFlows: [], addedTables: [], addedStateMachines: [], headline: "+1 entity", evidence: [] },
    ] };
    const md = renderDiffMarkdown(withFeatures);
    expect(md.indexOf("**Threads**")).toBeLessThan(md.indexOf("**Projection**"));
  });

  it("renders env vars and config files under Configuration, not the API surface", () => {
    const snapshot = featuredSnapshot();
    const envEntity = snapshot.entities.find((entity) => entity.kind === "config-file") ?? snapshot.entities.find((entity) => entity.kind === "env-var");
    if (!envEntity) throw new Error("fixture needs a config-file or env-var entity");
    snapshot.features = [{ ...snapshot.features![0]!, entities: [...snapshot.features![0]!.entities, envEntity.id] }];
    const pages = renderMarkdownPages(snapshot);
    const page = pages["features/threads.md"]!;
    expect(page).toContain("## Configuration");
    const apiSurface = page.indexOf("## API surface");
    const config = page.indexOf("## Configuration");
    const mention = page.indexOf(envEntity.name);
    expect(mention).toBeGreaterThan(config);
  });
});
