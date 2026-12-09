import { makeEntityId, type ChangelogBucket, type Feature, type Snapshot } from "@everdoc/ir";
import { describe, expect, it } from "vitest";
import { buildSnapshot } from "../../ir/test/fixture.js";
import { changelogOf, featureDetails, featuresOf, findFeature } from "../src/query.js";

function feature(slug: string, title?: string): Feature {
  return { id: makeEntityId("feature", slug), slug, title: title ?? slug, seeds: [], workspaces: [], modules: [], entities: [], flows: [] };
}

function bucket(): ChangelogBucket {
  return {
    id: "window:2026-W01",
    kind: "window",
    label: "2026-W01",
    date: "2026-01-05T00:00:00Z",
    groups: [
      { featureId: makeEntityId("feature", "workflow"), slug: "workflow", title: "Workflow", breaking: [], features: [{ sha: "a".repeat(40), subject: "feat: workflow", date: "2026-01-05T00:00:00Z", type: "feat" }], fixes: [], other: [] },
      { featureId: makeEntityId("feature", "billing"), slug: "billing", title: "Billing", breaking: [], features: [], fixes: [{ sha: "b".repeat(40), subject: "fix: billing", date: "2026-01-05T00:00:00Z", type: "fix" }], other: [] },
    ],
    platform: [{ sha: "c".repeat(40), subject: "chore: cleanup", date: "2026-01-05T00:00:00Z", type: "chore" }],
    counts: { commits: 3, breaking: 0, features: 1, fixes: 1 },
  };
}

function snapshot(): Snapshot {
  const snap = buildSnapshot();
  snap.features = [feature("workflow"), feature("workflow-vcs"), feature("billing")];
  snap.history = { commits: [], releases: [], changelog: [bucket()] } as Snapshot["history"];
  return snap;
}

describe("changelogOf feature filtering", () => {
  it("excludes platform commits, drops empty buckets, and recomputes counts", () => {
    const out = changelogOf(snapshot(), "stable", { feature: "workflow" });
    expect(out.total).toBe(1);
    const entry = out.buckets[0]!;
    expect(entry.groups).toHaveLength(1);
    expect(entry.groups[0]?.slug).toBe("workflow");
    expect((entry as { platform?: unknown }).platform).toBeUndefined();
    expect(entry.counts.commits).toBe(1);
    expect(entry.counts.features).toBe(1);
    expect(entry.counts.fixes).toBe(0);
  });

  it("drops buckets with zero matching groups", () => {
    const snap = snapshot();
    const out = changelogOf(snap, "stable", { feature: "billing" });
    expect(out.buckets[0]?.counts.commits).toBe(1);
    expect(out.buckets[0]?.counts.fixes).toBe(1);
    const none = changelogOf(snap, "stable", { feature: "workflow-vcs" });
    expect(none.total).toBe(0);
    expect(none.buckets).toHaveLength(0);
  });
});

describe("findFeature unique partial matching", () => {
  it("returns exact matches directly", () => {
    expect(findFeature(snapshot(), "workflow")?.slug).toBe("workflow");
  });

  it("throws with candidates for ambiguous partial matches", () => {
    expect(() => findFeature(snapshot(), "workfl")).toThrow(/Ambiguous feature/);
    expect(() => findFeature(snapshot(), "workfl")).toThrow(/workflow-vcs/);
  });

  it("returns undefined when nothing matches", () => {
    expect(findFeature(snapshot(), "nonexistent-xyz")).toBeUndefined();
  });
});

describe("feature tier and visuals exposure", () => {
  it("returns tiers/visuals and filters list_features by tier", () => {
    const snap = snapshot();
    snap.features = [
      { ...feature("workflow", "Workflow"), tier: "product", visuals: [{ flowId: "product-tour", stepId: "workflow", title: "Workflow", route: "/workflows" }] },
      { ...feature("projection", "Projection"), tier: "internal" },
    ];
    const all = featuresOf(snap, "stable");
    expect(all.features.find((item) => item.slug === "workflow")).toMatchObject({ tier: "product", visuals: [expect.objectContaining({ stepId: "workflow" })] });
    const product = featuresOf(snap, "stable", { tier: "product" });
    expect(product.total).toBe(1);
    expect(product.features.map((item) => item.slug)).toEqual(["workflow"]);
    const internal = featuresOf(snap, "stable", { tier: "internal" });
    expect(internal.total).toBe(1);
    expect(internal.features.map((item) => item.slug)).toEqual(["projection"]);
  });

  it("embeds tier, visuals, and stable walkthrough docs links in get_feature", () => {
    const snap = snapshot();
    snap.features = [{ ...feature("workflow", "Workflow"), tier: "product", visuals: [{ flowId: "product-tour", stepId: "workflow", title: "Workflow", route: "/workflows" }] }];
    const detail = featureDetails(snap, "stable", "workflow");
    expect(detail.tier).toBe("product");
    expect(detail.visuals[0]).toMatchObject({ stepId: "workflow", docs: "docs://stable/walkthroughs/product-tour.md#workflow" });
  });
});
