import { computeSnapshotContentHash, makeEntityId, SnapshotValidationError, type Snapshot } from "@groundtruth/ir";
import { describe, expect, it } from "vitest";
import { assertSnapshotDeterministic, NondeterministicSnapshotError } from "../src/index.js";

function makeSnapshot(envNames: string[], generatedAt = new Date().toISOString()): Snapshot {
  const snapshot: Snapshot = {
    schemaVersion: 1,
    contentHash: "",
    meta: {
      repo: { url: "https://github.com/acme/acme", name: "acme/acme" },
      commit: "abc123",
      generatedAt,
      generator: { name: "groundtruth", version: "0.0.0-test" },
    },
    workspaces: [],
    graph: { nodes: [], edges: [], views: [] },
    flows: [],
    entities: envNames.map((name) => ({
      id: makeEntityId("env-var", name),
      kind: "env-var",
      name,
      source: { path: "src/env.ts", line: 1 },
    })),
    docs: [],
    diagnostics: [],
  };
  snapshot.contentHash = computeSnapshotContentHash(snapshot);
  return snapshot;
}

describe("assertSnapshotDeterministic", () => {
  it("passes when content is stable, ignoring meta, and returns the first snapshot", async () => {
    let run = 0;
    const result = await assertSnapshotDeterministic(async () => makeSnapshot(["A", "B"], `2026-01-0${++run}T00:00:00Z`));
    expect(run).toBe(3);
    expect(result.meta.generatedAt).toBe("2026-01-01T00:00:00Z");
  });

  it("pinpoints the first difference between runs", async () => {
    let run = 0;
    const produce = () => makeSnapshot(++run === 2 ? ["B", "A"] : ["A", "B"]);
    const error = await assertSnapshotDeterministic(produce).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(NondeterministicSnapshotError);
    expect((error as NondeterministicSnapshotError).path).toBe("$.contentHash");
  });

  it("reports the entity path when hashes are skipped", async () => {
    let run = 0;
    const produce = () => {
      const snapshot = makeSnapshot(["A", "B"]);
      if (++run === 3) snapshot.entities[1]!.description = "flaky";
      return snapshot;
    };
    const error = await assertSnapshotDeterministic(produce, { verifyHash: false }).catch((e: unknown) => e);
    expect((error as NondeterministicSnapshotError).path).toBe("$.entities[1].description");
    expect((error as Error).message).toMatch(/run 1 and run 3 differ at \$\.entities\[1\]\.description/);
  });

  it("rejects invalid snapshots", async () => {
    const produce = () => ({ ...makeSnapshot(["A"]), contentHash: "0".repeat(32) });
    await expect(assertSnapshotDeterministic(produce)).rejects.toBeInstanceOf(SnapshotValidationError);
  });

  it("requires at least two runs", async () => {
    await expect(assertSnapshotDeterministic(() => makeSnapshot([]), { runs: 1 })).rejects.toThrow(RangeError);
  });
});
