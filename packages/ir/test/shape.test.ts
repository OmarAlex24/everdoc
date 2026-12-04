import { describe, expect, it } from "vitest";
import { canonicalStringify, normalizeTypeShape, type TypeShape } from "../src/index.js";

const str: TypeShape = { kind: "primitive", name: "string" };
const num: TypeShape = { kind: "primitive", name: "number" };
const nul: TypeShape = { kind: "primitive", name: "null" };

describe("normalizeTypeShape", () => {
  it("sorts object fields by name and drops optional: false", () => {
    const shape: TypeShape = {
      kind: "object",
      fields: [
        { name: "b", type: str, optional: false },
        { name: "a", type: num, optional: true },
      ],
    };
    expect(normalizeTypeShape(shape)).toEqual({
      kind: "object",
      fields: [
        { name: "a", type: num, optional: true },
        { name: "b", type: str },
      ],
    });
  });

  it("makes union member order irrelevant, flattens, and dedupes", () => {
    const a: TypeShape = { kind: "union", members: [str, { kind: "union", members: [nul, str] }, num] };
    const b: TypeShape = { kind: "union", members: [num, nul, str] };
    expect(canonicalStringify(normalizeTypeShape(a))).toBe(canonicalStringify(normalizeTypeShape(b)));
    const normalized = normalizeTypeShape(a);
    expect(normalized.kind === "union" && normalized.members).toHaveLength(3);
  });

  it("collapses single-member and empty unions/intersections", () => {
    expect(normalizeTypeShape({ kind: "union", members: [str, str] })).toEqual(str);
    expect(normalizeTypeShape({ kind: "union", members: [] })).toEqual({ kind: "primitive", name: "never" });
    expect(normalizeTypeShape({ kind: "intersection", members: [] })).toEqual({ kind: "primitive", name: "unknown" });
  });

  it("sorts intersection members but preserves tuple order", () => {
    const x: TypeShape = { kind: "object", fields: [{ name: "x", type: str }] };
    const y: TypeShape = { kind: "object", fields: [{ name: "y", type: str }] };
    expect(normalizeTypeShape({ kind: "intersection", members: [y, x] })).toEqual(
      normalizeTypeShape({ kind: "intersection", members: [x, y] }),
    );
    expect(normalizeTypeShape({ kind: "tuple", elements: [num, str] })).toEqual({ kind: "tuple", elements: [num, str] });
  });

  it("normalizes nested shapes (arrays, records, additional, union inside fields)", () => {
    const shape: TypeShape = {
      kind: "record",
      key: str,
      value: {
        kind: "array",
        element: {
          kind: "object",
          fields: [{ name: "v", type: { kind: "union", members: [str, nul] } }],
          additional: { kind: "union", members: [num, str] },
        },
      },
    };
    const normalized = normalizeTypeShape(shape);
    expect(canonicalStringify(normalized)).toBe(
      canonicalStringify({
        kind: "record",
        key: str,
        value: {
          kind: "array",
          element: {
            kind: "object",
            fields: [{ name: "v", type: { kind: "union", members: [nul, str] } }],
            additional: { kind: "union", members: [num, str] },
          },
        },
      }),
    );
  });

  it("strips descriptions only in structural mode", () => {
    const shape: TypeShape = { kind: "object", fields: [{ name: "a", type: str, description: "doc", deprecated: true }] };
    expect(normalizeTypeShape(shape)).toEqual(shape);
    expect(normalizeTypeShape(shape, { structural: true })).toEqual({
      kind: "object",
      fields: [{ name: "a", type: str, deprecated: true }],
    });
  });

  it("never mutates its input and is idempotent", () => {
    const shape: TypeShape = { kind: "union", members: [str, nul, { kind: "ref", name: "T", target: undefined }] };
    const before = structuredClone(shape);
    const once = normalizeTypeShape(shape);
    expect(shape).toEqual(before);
    expect(normalizeTypeShape(once)).toEqual(once);
    expect(canonicalStringify(once)).not.toContain("target");
  });
});
