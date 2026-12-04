import { describe, expect, it } from "vitest";
import { createMemoryFactStore, type Fact } from "../src/index.js";

const fact = (type: string, key: string, path: string, line: number, data: Record<string, unknown> = {}): Fact => ({
  type,
  key,
  extractor: "test",
  source: { path, line },
  data,
});

describe("createMemoryFactStore", () => {
  const facts = [
    fact("ipc.handle", "open-file", "b.ts", 3),
    fact("env.read", "PORT", "a.ts", 9),
    fact("ipc.handle", "open-file", "a.ts", 10),
    fact("env.read", "HOST", "a.ts", 1),
    fact("ipc.handle", "open-file", "a.ts", 2),
  ];

  it("returns facts in a deterministic order independent of insertion order", () => {
    const forward = createMemoryFactStore(facts).query();
    const backward = createMemoryFactStore([...facts].reverse()).query();
    expect(backward).toEqual(forward);
    expect(forward.map((f) => `${f.type}|${f.key}|${f.source.path}:${f.source.line}`)).toEqual([
      "env.read|HOST|a.ts:1",
      "env.read|PORT|a.ts:9",
      "ipc.handle|open-file|a.ts:2",
      "ipc.handle|open-file|a.ts:10",
      "ipc.handle|open-file|b.ts:3",
    ]);
  });

  it("dedupes identical facts regardless of key order", () => {
    const store = createMemoryFactStore();
    expect(store.add(fact("env.read", "PORT", "a.ts", 1, { a: 1, b: 2 }))).toBe(true);
    expect(store.add({ data: { b: 2, a: 1 }, source: { line: 1, path: "a.ts" }, extractor: "test", key: "PORT", type: "env.read" })).toBe(false);
    expect(store.add(fact("env.read", "PORT", "a.ts", 1, { a: 1, b: 3 }))).toBe(true);
    expect(store.size).toBe(2);
  });

  it("filters by type, key, workspace, and extractor", () => {
    const store = createMemoryFactStore([
      ...facts,
      { ...fact("env.read", "PORT", "c.ts", 1), workspace: "workspace:web", extractor: "other" },
    ]);
    expect(store.query({ type: "env.read" })).toHaveLength(3);
    expect(store.query({ type: "ipc.handle", key: "open-file" })).toHaveLength(3);
    expect(store.query({ workspace: "workspace:web" })).toHaveLength(1);
    expect(store.query({ extractor: "other" })).toHaveLength(1);
    expect(store.has("env.read")).toBe(true);
    expect(store.has("env.read", "HOST")).toBe(true);
    expect(store.has("env.read", "NOPE")).toBe(false);
  });

  it("stores frozen copies so callers cannot mutate stored facts", () => {
    const input = fact("env.read", "PORT", "a.ts", 1, { nested: { value: 1 } });
    const store = createMemoryFactStore([input]);
    (input.data.nested as { value: number }).value = 2;
    const [stored] = store.query();
    expect(stored?.data).toEqual({ nested: { value: 1 } });
    expect(Object.isFrozen(stored)).toBe(true);
    expect(Object.isFrozen(stored?.data.nested)).toBe(true);
  });

  it("rejects malformed and non-serializable facts", () => {
    const store = createMemoryFactStore();
    expect(() => store.add({ ...fact("", "k", "a.ts", 1) })).toThrow(/type must be a non-empty string/);
    expect(() => store.add({ ...fact("t", "k", "", 1) })).toThrow(/source\.path/);
    expect(() => store.add({ ...fact("t", "k", "a.ts", 1), data: [] as never })).toThrow(/data must be an object/);
    expect(() => store.add(fact("t", "k", "a.ts", 1, { fn: () => 1 }))).toThrow(/unsupported function/);
    expect(store.size).toBe(0);
  });
});
