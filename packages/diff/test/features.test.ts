import { computeSnapshotContentHash, type Feature, type Snapshot } from "@everdoc/ir";
import { describe, expect, it } from "vitest";
import { buildSnapshot } from "../../ir/test/fixture.js";
import { diffSnapshots } from "../src/index.js";

function feature(snapshot: Snapshot, slug: string, entities: string[]): Feature {
  return {
    id: `feature:${slug}`,
    slug,
    title: slug,
    seeds: [],
    workspaces: [snapshot.workspaces[0]!.id],
    modules: [snapshot.graph.nodes[0]!.id],
    entities,
    flows: entities.length > 2 ? [snapshot.flows[0]!.id] : [],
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
    snapshot.history!.commits = [{ sha: "a".repeat(40), subject: "feat: expand threads", date: "2026-01-02T00:00:00Z", type: "feat", features: ["feature:threads"] }];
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
});
