import { describe, expect, it } from "vitest";
import { canonicalStringify } from "../src/index.js";

describe("canonicalStringify", () => {
  it("sorts keys recursively regardless of insertion order", () => {
    const a = { b: 1, a: { d: [1, { z: 1, y: 2 }], c: "x" } };
    const b = { a: { c: "x", d: [1, { y: 2, z: 1 }] }, b: 1 };
    expect(canonicalStringify(a)).toBe('{"a":{"c":"x","d":[1,{"y":2,"z":1}]},"b":1}');
    expect(canonicalStringify(b)).toBe(canonicalStringify(a));
  });

  it("preserves array order", () => {
    expect(canonicalStringify([3, 1, 2])).toBe("[3,1,2]");
  });

  it("omits undefined properties and nulls undefined array items", () => {
    expect(canonicalStringify({ a: undefined, b: null, c: [undefined] })).toBe('{"b":null,"c":[null]}');
  });

  it("normalizes -0 and honors toJSON", () => {
    expect(canonicalStringify({ n: -0, d: new Date("2026-01-01T00:00:00Z") })).toBe(
      '{"d":"2026-01-01T00:00:00.000Z","n":0}',
    );
  });

  it("escapes strings and keys like JSON", () => {
    expect(canonicalStringify({ 'q"': "line\nbreak" })).toBe('{"q\\"":"line\\nbreak"}');
  });

  it("pretty-prints deterministically with indent", () => {
    expect(canonicalStringify({ b: [1], a: {}, c: [] }, { indent: 2 })).toBe(
      '{\n  "a": {},\n  "b": [\n    1\n  ],\n  "c": []\n}',
    );
    const value = { z: { y: [1, 2], x: "s" } };
    expect(JSON.parse(canonicalStringify(value, { indent: 2 }))).toEqual(value);
  });

  it("accepts null-prototype objects", () => {
    const obj = Object.assign(Object.create(null) as object, { b: 1, a: 2 });
    expect(canonicalStringify(obj)).toBe('{"a":2,"b":1}');
  });

  it.each([
    ["NaN", { a: Number.NaN }, /non-finite number at \$\.a/],
    ["Infinity", [Infinity], /non-finite number at \$\[0\]/],
    ["bigint", { a: 1n }, /unsupported bigint/],
    ["function", { a: () => 1 }, /unsupported function/],
    ["symbol", { a: Symbol("x") }, /unsupported symbol/],
    ["Map", { a: new Map() }, /non-plain object \(Map\)/],
    ["undefined", undefined, /top-level value/],
  ])("rejects %s", (_name, value, message) => {
    expect(() => canonicalStringify(value)).toThrow(message);
  });

  it("rejects circular references but allows shared references", () => {
    const shared = { x: 1 };
    expect(canonicalStringify({ a: shared, b: shared })).toBe('{"a":{"x":1},"b":{"x":1}}');
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    expect(() => canonicalStringify(cyclic)).toThrow(/circular reference at \$\.self/);
  });
});
