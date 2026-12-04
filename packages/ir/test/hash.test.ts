import { describe, expect, it } from "vitest";
import {
  HASH_LENGTH,
  computeShapeHash,
  computeSnapshotContentHash,
  hashContent,
  hashValue,
  type TypeShape,
} from "../src/index.js";
import { buildSnapshot } from "./fixture.js";

describe("hashing", () => {
  it("hashContent is SHA-256 truncated to HASH_LENGTH hex chars", () => {
    expect(hashContent("")).toBe("e3b0c44298fc1c149afbf4c8996fb924".slice(0, HASH_LENGTH));
    expect(hashContent("abc")).toMatch(new RegExp(`^[0-9a-f]{${HASH_LENGTH}}$`));
    expect(hashContent(new TextEncoder().encode("abc"))).toBe(hashContent("abc"));
  });

  it("hashValue ignores key order", () => {
    expect(hashValue({ a: 1, b: [1, 2] })).toBe(hashValue({ b: [1, 2], a: 1 }));
    expect(hashValue({ a: 1, b: [1, 2] })).not.toBe(hashValue({ a: 1, b: [2, 1] }));
  });

  it("snapshot content hash excludes meta and contentHash", () => {
    const a = buildSnapshot();
    const b = structuredClone(a);
    b.meta = { ...b.meta, commit: "f".repeat(40), generatedAt: "2030-01-01T00:00:00Z", durationMs: 1 };
    b.contentHash = "deadbeef";
    expect(computeSnapshotContentHash(b)).toBe(computeSnapshotContentHash(a));
    expect(computeSnapshotContentHash(a)).toBe(a.contentHash);
  });

  it("snapshot content hash changes when content changes", () => {
    const a = buildSnapshot();
    const b = structuredClone(a);
    b.workspaces[0]!.description = "changed";
    expect(computeSnapshotContentHash(b)).not.toBe(a.contentHash);
  });

  it("shape hash ignores field order, union order, and descriptions", () => {
    const s: TypeShape = { kind: "primitive", name: "string" };
    const n: TypeShape = { kind: "primitive", name: "number" };
    const a: TypeShape = {
      kind: "object",
      fields: [
        { name: "x", type: { kind: "union", members: [s, n] }, description: "x" },
        { name: "y", type: s },
      ],
    };
    const b: TypeShape = {
      kind: "object",
      fields: [
        { name: "y", type: s },
        { name: "x", type: { kind: "union", members: [n, s] } },
      ],
    };
    expect(computeShapeHash(a)).toBe(computeShapeHash(b));
    const c: TypeShape = { kind: "object", fields: [{ name: "x", type: s, optional: true }, { name: "y", type: s }] };
    expect(computeShapeHash(c)).not.toBe(computeShapeHash(b));
  });
});
