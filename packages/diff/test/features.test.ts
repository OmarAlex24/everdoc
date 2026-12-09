import { computeSnapshotContentHash, type Feature, type Snapshot } from "@everdoc/ir";
import { describe, expect, it } from "vitest";
import { buildSnapshot } from "../../ir/test/fixture.js";
import { diffSnapshots } from "../src/index.js";

function feature(snapshot: Snapshot, slug: string, entities: string[], tier?: "product" | "internal"): Feature {
  return {
    id: `feature:${slug}`,
    slug,
    title: slug,
    seeds: [],
    workspaces: [snapshot.workspaces[0]!.id],
    modules: [snapshot.graph.nodes[0]!.id],
    entities,
    flows: entities.length > 2 ? [snapshot.flows[0]!.id] : [],
    ...(tier ? { tier } : {}),
  };
}

function pair() {
  const base = buildSnapshot();
  const head = buildSnapshot();
  head.meta = { ...head.meta, channel: "nightly", ref: "main", commit: "f".repeat(40) };
  const rpc = "rpc:thread.create";
  const http = base.entities.find((entity) => entity.kind === "http-route")!.id;
  const route = base.entities.find((entity) => entity.kind === "route")!.id;
  const schema = base.entities.find((entity) => entity.kind === "schema")!.id;
  base.features = [feature(base, "threads", [rpc, http]), feature(base, "retired", [schema])];
  head.features = [feature(head, "threads", [rpc, http, route]), feature(head, "search", [schema])];
  for (const snapshot of [base, head]) {
    snapshot.history!.commits = [{ sha: "a".repeat(40), subject: "feat: expand threads", date: "2026-12-02T00:00:00Z", type: "feat", features: ["feature:threads"] }];
    snapshot.contentHash = computeSnapshotContentHash(snapshot);
  }
  return { base, head };
}

describe("diffFeatures", () => {
  it("emits expanded, added, and removed feature diffs with commit evidence", () => {
    const { base, head } = pair();
    const diff = diffSnapshots(base, head);
    const bySlug = new Map((diff.features ?? []).map((feature) => [feature.slug, feature]));
    expect(bySlug.get("threads")?.status).toBe("expanded");
    expect(bySlug.get("threads")?.addedEntities).toHaveLength(1);
    expect(bySlug.get("threads")?.evidence[0]).toMatchObject({ sha: "a".repeat(40), match: "history" });
    expect(bySlug.get("threads")?.headline).toContain("+1 entity");
    expect(bySlug.get("search")?.status).toBe("added");
    expect(bySlug.get("retired")?.status).toBe("removed");
  });

  it("matches renamed slugs by entity overlap", () => {
    const { base, head } = pair();
    head.features = head.features!.map((feature) => feature.slug === "threads" ? { ...feature, id: "feature:threading", slug: "threading" } : feature);
    head.contentHash = computeSnapshotContentHash(head);
    const diff = diffSnapshots(base, head);
    const threading = diff.features?.find((feature) => feature.slug === "threading");
    expect(threading?.status).toBe("expanded");
    expect(threading?.addedEntities).toHaveLength(1);
  });

  it("populates evidence on the git-range path by matching entity files", () => {
    const { base, head } = pair();
    const fileCommit = { sha: "c".repeat(40), subject: "feat: expand threads in range", date: "2026-01-03T00:00:00Z", type: "feat" as const, files: ["packages/contracts/src/rpc.ts"] };
    const diff = diffSnapshots(base, head, { commits: [fileCommit] });
    const threads = diff.features?.find((feature) => feature.slug === "threads");
    expect(threads?.evidence.length).toBeGreaterThan(0);
    expect(threads?.evidence[0]?.sha).toBe("c".repeat(40));
  });

  it("never cites commits that predate the base snapshot on the history path", () => {
    const { base, head } = pair();
    base.meta = { ...base.meta, committedAt: "2026-01-05T00:00:00Z" };
    const oldCommit = { sha: "d".repeat(40), subject: "feat: old pre-base work", date: "2026-01-01T00:00:00Z", type: "feat" as const, features: ["feature:threads"] };
    const newCommit = { sha: "e".repeat(40), subject: "feat: in-range work", date: "2026-01-06T00:00:00Z", type: "feat" as const, features: ["feature:threads"] };
    head.history!.commits = [oldCommit, newCommit];
    const diff = diffSnapshots(base, head);
    const threads = diff.features?.find((feature) => feature.slug === "threads");
    const shas = (threads?.evidence ?? []).map((entry) => entry.sha);
    expect(shas).not.toContain("d".repeat(40));
    expect(shas).toContain("e".repeat(40));
  });

  it("returns real evidence when 5-10 in-range git commits touch a feature", () => {
    const { base, head } = pair();
    const commits = Array.from({ length: 7 }, (_, index) => ({
      sha: String(index + 1).padStart(40, "0"),
      subject: `feat: threads work ${index}`,
      date: `2026-01-0${index + 1}T00:00:00Z`,
      type: "feat" as const,
      files: ["packages/contracts/src/rpc.ts"],
    }));
    const diff = diffSnapshots(base, head, { commits });
    const threads = diff.features?.find((feature) => feature.slug === "threads");
    expect(threads?.evidence.length).toBeGreaterThan(0);
    expect(threads?.evidence.length).toBeLessThanOrEqual(5);
    expect(threads?.evidence[0]?.match).toBe("file");
  });

  it("returns empty evidence on the history path when no post-base commit matches", () => {
    const { base, head } = pair();
    head.history!.commits = [{ sha: "d".repeat(40), subject: "feat: ancient pre-base work", date: "2020-01-01T00:00:00Z", type: "feat", features: ["feature:threads"] }];
    const diff = diffSnapshots(base, head);
    const threads = diff.features?.find((feature) => feature.slug === "threads");
    const shas = (threads?.evidence ?? []).map((entry) => entry.sha);
    expect(shas).not.toContain("d".repeat(40));
  });
});

describe("feature tiers", () => {
  it("propagates tiers and orders product feature diffs before internal subsystems", () => {
    const { base, head } = pair();
    base.features = base.features!.map((item) => item.slug === "threads" ? { ...item, tier: "product" as const } : { ...item, tier: "internal" as const });
    head.features = head.features!.map((item) => item.slug === "threads" ? { ...item, tier: "product" as const } : { ...item, tier: "internal" as const });
    for (const snapshot of [base, head]) snapshot.contentHash = computeSnapshotContentHash(snapshot);
    const diff = diffSnapshots(base, head);
    const features = diff.features ?? [];
    expect(features.find((item) => item.slug === "threads")?.tier).toBe("product");
    expect(features.find((item) => item.slug === "search")?.tier).toBe("internal");
    expect(features.findIndex((item) => item.slug === "threads")).toBeLessThan(features.findIndex((item) => item.slug === "search"));
  });
});
