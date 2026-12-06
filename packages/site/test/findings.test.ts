import { makeEntityId, type Snapshot, type SnapshotDiff } from "@everdoc/ir";
import { renderToStaticMarkup } from "react-dom/server";
import { createElement } from "react";
import { describe, expect, it } from "vitest";
import { buildSnapshot } from "../../ir/test/fixture.js";
import { channelContext, planSite, type SiteData } from "../src/index.js";
import { countFindings, diffFindings, findingsModel, groupFindings, hasFindings, isPrimary, renderFindingsMarkdown, snapshotFindings, type Finding } from "../src/lib/findings.js";
import { CompareSummary } from "../src/views/compare.js";
import { FindingsBody, MAX_PRIMARY_CARDS, MAX_SECONDARY_CARDS } from "../src/views/findings.js";
import { InsightLinkCards } from "../src/views/insights.js";

const rpc = makeEntityId("rpc", "thread.create");
const web = makeEntityId("workspace", "@acme/web");

function finding(id: string, extra: Partial<Finding> = {}): Finding {
  return {
    id,
    check: "contract/unhandled-rpc",
    tier: "defect",
    basis: "proven",
    severity: "error",
    title: "Handle `thread.create` on the server",
    why: "The web client calls an RPC that no server registers, so the call fails at runtime.",
    fix: "Register a handler for `thread.create` in `apps/server/src/rpc.ts`.",
    location: { path: "apps/web/src/rpc.ts", line: 5 },
    evidence: [{ text: "Declared in the shared contract", path: "packages/contracts/src/rpc.ts", line: 20, entity: rpc }],
    ...extra,
  };
}

const defect = finding("f-defect-1", { entity: rpc, workspace: web, history: { hotspot: true, fixes: 7 }, docs: "https://acme.dev/docs/rpc" });
const sameCause = finding("f-defect-2", { entity: rpc, location: { path: "apps/web/src/threads.ts", line: 12 } });
const provenRisk = finding("f-risk-proven", { check: "env/unset-in-deploy", tier: "risk", severity: "warning", title: "Set `ACME_PORT` in the deploy manifest", location: { path: "apps/server/src/index.ts", line: 3 } });
const conventionRisk = finding("f-risk-convention", {
  check: "norm/zod-parse-input",
  tier: "risk",
  basis: "convention",
  severity: "warning",
  title: "Validate the input of `thread.rename`",
  location: { path: "apps/server/src/rename.ts", line: 9 },
  peers: { comply: 37, total: 42, samples: [{ path: "apps/server/src/create.ts", line: 4 }, { path: "apps/server/src/delete.ts", line: 8 }] },
});
const hygiene = finding("f-hygiene", { check: "hygiene/unused-export", tier: "hygiene", basis: "convention", severity: "info", title: "Remove the unused export `legacyThread`", location: { path: "packages/contracts/src/legacy.ts", line: 2 } });
const all = [hygiene, conventionRisk, provenRisk, sameCause, defect];

const withFindings = (findings: readonly Finding[] | undefined, base: Snapshot = buildSnapshot()): Snapshot => (findings ? ({ ...base, findings } as Snapshot) : base);

function site(snapshot: Snapshot, diffs: SnapshotDiff[] = []): SiteData {
  return { channels: [{ name: "stable", label: "Stable", snapshot }], diffs, manifest: { title: "acme", channels: [], compare: [] } } as unknown as SiteData;
}

const render = (snapshot: Snapshot) => {
  const ctx = channelContext(site(snapshot), "stable");
  return renderToStaticMarkup(createElement(FindingsBody, { ctx, model: findingsModel(snapshot) }));
};

describe("findings view model", () => {
  it("shows defects and proven risks by default and collapses convention risks and hygiene", () => {
    expect(all.filter(isPrimary).map((item) => item.id).sort()).toEqual(["f-defect-1", "f-defect-2", "f-risk-proven"]);
    const model = findingsModel(withFindings(all));
    expect(model.present).toBe(true);
    expect(model.primary.map((group) => group.lead.id)).toEqual(["f-defect-1", "f-risk-proven"]);
    expect(model.secondary.map((group) => group.lead.id)).toEqual(["f-risk-convention", "f-hygiene"]);
    expect(model.counts).toEqual({ defects: 2, risks: 2, provenRisks: 1, conventionRisks: 1, hygiene: 1, total: 5 });
    expect(countFindings([])).toEqual({ defects: 0, risks: 0, provenRisks: 0, conventionRisks: 0, hygiene: 0, total: 0 });
  });

  it("groups one check on one entity into a single root cause, in the same order for any input order", () => {
    const groups = groupFindings([sameCause, provenRisk, defect]);
    expect(groups).toHaveLength(2);
    expect(groups[0]?.members.map((item) => item.id)).toEqual(["f-defect-1", "f-defect-2"]);
    expect(groupFindings([defect, provenRisk, sameCause])).toEqual(groups);
    // Findings without an entity never merge, even with the same check.
    expect(groupFindings([finding("a"), finding("b")])).toHaveLength(2);
  });

  it("reads findings from snapshots and diffs and tells a missing field from an empty one", () => {
    const bare = buildSnapshot();
    expect(snapshotFindings(bare)).toEqual([]);
    expect(hasFindings(bare)).toBe(false);
    expect(hasFindings(withFindings([]))).toBe(true);
    expect(snapshotFindings(withFindings(all))).toHaveLength(5);
    expect(diffFindings({} as SnapshotDiff)).toEqual([]);
    expect(diffFindings({ findings: [defect] } as unknown as SnapshotDiff)).toEqual([defect]);
  });
});

describe("findings page", () => {
  it("renders a card with tier, basis, hotspot, permalinks, evidence, peers, fix, and docs", () => {
    const html = render(withFindings(all));
    expect(html).toContain('<span class="fd-tier">Defect</span>');
    expect(html).toContain('data-basis="proven">Proven</span>');
    expect(html).toContain("Hotspot · 7 fixes");
    expect(html).toContain('href="https://github.com/acme/acme/blob/0123456789abcdef0123456789abcdef01234567/apps/web/src/rpc.ts#L5"');
    expect(html).toContain("Reached from 2 call sites");
    expect(html).toContain("apps/web/src/threads.ts:12");
    expect(html).toContain("packages/contracts/src/rpc.ts:20");
    expect(html).toContain('<code class="fd-check">contract/unhandled-rpc</code>');
    expect(html).toContain('href="https://acme.dev/docs/rpc"');
    expect(html).toContain("<strong>37/42</strong> peers comply");
    expect(html).toContain('style="width:88%"');
    expect(html).toContain("No LLM in the loop");
  });

  it("collapses convention risks and hygiene behind a details element", () => {
    const html = render(withFindings(all));
    const details = html.slice(html.indexOf('<details id="more"'));
    expect(html.indexOf('<details id="more"')).toBeGreaterThan(html.indexOf("Set <code"));
    expect(details).toContain("Convention risks and hygiene <span>2</span>");
    expect(details).toContain('data-basis="convention">Convention</span>');
    expect(details).toContain("legacyThread");
    expect(details).not.toContain("Handle <code");
  });

  it("explains an empty snapshot and one extracted before findings existed", () => {
    expect(render(withFindings([]))).toContain("No verified defects or proven risks in this snapshot");
    expect(render(withFindings([]))).toContain("Every check passed on 0123456");
    expect(render(withFindings([hygiene]))).toContain("1 convention or hygiene note are listed below");
    expect(render(withFindings(undefined))).toContain("Findings were not computed for this snapshot");
  });

  it("caps the cards per section so a large snapshot stays lean", () => {
    const evidence = Array.from({ length: 8 }, (_, line) => ({ text: "Read by the server handler", path: "apps/server/src/handlers/threads.ts", line: line + 1 }));
    const peers = { comply: 37, total: 42, samples: [{ path: "apps/server/src/create.ts", line: 4 }, { path: "apps/server/src/delete.ts", line: 8 }, { path: "apps/server/src/list.ts", line: 2 }] };
    const many = Array.from({ length: 300 }, (_, index) => finding(`f-${String(index).padStart(3, "0")}`, { entity: makeEntityId("rpc", `m${index}`), evidence, peers, history: { hotspot: true, fixes: 3 } }));
    const notes = many.map((item) => ({ ...item, id: `n-${item.id}`, tier: "hygiene" as const, basis: "convention" as const }));
    const html = render(withFindings([...many, ...notes]));
    expect(html.match(/<article /g)).toHaveLength(MAX_PRIMARY_CARDS + MAX_SECONDARY_CARDS);
    expect(html).toContain(`${300 - MAX_PRIMARY_CARDS} more findings in`);
    expect(html).toContain("+5 more in findings.md");
    // The page budget is 80 KB; the layout takes about 33 KB on the T3 Code benchmark, so even rich cards stay under 45 KB.
    expect(html.length).toBeLessThan(45_000);
  });
});

describe("findings across the site", () => {
  it("plans a findings page per channel", () => {
    expect(planSite(site(withFindings(all))).routes.find((route) => route.path === "stable/findings")).toMatchObject({ kind: "findings", md: "stable/findings.md" });
  });

  it("renders every finding as Markdown for agents, uncapped and grouped like the page", () => {
    const snapshot = withFindings(all);
    const md = renderFindingsMarkdown(snapshot, channelContext(site(snapshot), "stable").permalink);
    expect(md).toContain("2 defects · 1 proven risk · 1 convention risk · 1 hygiene.");
    expect(md).toContain("- **Defect** · proven · `contract/unhandled-rpc` · hotspot (7 fixes)");
    expect(md).toContain("- Where: [apps/web/src/rpc.ts:5](https://github.com/acme/acme/blob/0123456789abcdef0123456789abcdef01234567/apps/web/src/rpc.ts#L5), [apps/web/src/threads.ts:12]");
    expect(md).toContain("- Peers: 37/42 comply, such as [apps/server/src/create.ts:4]");
    expect(md.indexOf("## Convention risks and hygiene")).toBeGreaterThan(md.indexOf("### Set `ACME_PORT`"));
    expect(renderFindingsMarkdown(snapshot, () => undefined)).toBe(renderFindingsMarkdown(snapshot, () => undefined));
    expect(renderFindingsMarkdown(withFindings([]), () => undefined)).toContain("No verified defects or proven risks in this snapshot.");
    expect(renderFindingsMarkdown(withFindings(undefined), () => undefined)).toContain("Findings were not computed");
  });

  it("links the overview to findings only when the checks ran", () => {
    const html = (snapshot: Snapshot) => renderToStaticMarkup(createElement(InsightLinkCards, { ctx: channelContext(site(snapshot), "stable") }));
    expect(html(withFindings(all))).toContain('href="/stable/findings"');
    expect(html(withFindings(all))).toContain("2 defects · 1 proven risk · 2 convention and hygiene notes");
    expect(html(withFindings(undefined))).not.toContain("/stable/findings");
  });

  it("counts new findings on the compare page", () => {
    const snapshot = withFindings(all);
    const diff = {
      schemaVersion: 1,
      base: { commit: snapshot.meta.commit, channel: "stable", contentHash: "a" },
      head: { commit: snapshot.meta.commit, channel: "stable", contentHash: "b" },
      identical: false,
      headline: "",
      summary: { entities: { added: 0, removed: 0, modified: 0, renamed: 0, moved: 0 }, severity: { breaking: 0, notable: 0, patch: 0 }, byKind: {}, graph: { nodesAdded: 0, nodesRemoved: 0, edgesAdded: 0, edgesRemoved: 0, layerViolationsIntroduced: 0 }, flows: { added: 0, removed: 0, modified: 0 }, docs: { becameStale: 0, fixed: 0 } },
      entities: [],
      graph: { nodesAdded: [], nodesRemoved: [], edgesAdded: [], edgesRemoved: [], layerViolations: [] },
      flows: { added: [], removed: [], modified: [] },
      docs: { becameStale: [], fixed: [], added: [], removed: [] },
      commits: { total: 0, cited: 0, source: "git" },
      notes: [],
      findings: [defect, conventionRisk],
    } as unknown as SnapshotDiff;
    const ctx = channelContext(site(snapshot, [diff]), "stable");
    const html = renderToStaticMarkup(createElement(CompareSummary, { diff, head: ctx, base: ctx, md: "compare/x.md", pair: "x" }));
    expect(html).toContain("2 new findings in Stable");
    expect(html).toContain("1 defect · 0 proven risks · 1 convention and hygiene note");
    expect(html).toContain('href="/stable/findings"');
    const quiet = renderToStaticMarkup(createElement(CompareSummary, { diff: { ...diff, findings: [] } as SnapshotDiff, head: ctx, base: ctx, md: "compare/x.md", pair: "x" }));
    expect(quiet).not.toContain("new finding");
  });
});
