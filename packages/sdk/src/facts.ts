import { canonicalStringify, type Id, type SourceRef } from "@groundtruth/ir";

/**
 * An atomic, JSON-serializable observation made by an extractor, e.g.
 * "`ipcMain.handle('open-file')` is called at main.ts:12". Facts are the only
 * thing extractors share; the link phase turns them into IR entities and edges.
 */
export interface Fact<TType extends string = string, TData extends Record<string, unknown> = Record<string, unknown>> {
  /** Namespaced fact type, e.g. `ipc.handle`, `env.read`, `import`. */
  type: TType;
  /** Identity of the observed thing within `type`, e.g. the channel name. */
  key: string;
  /** Name of the extractor that emitted the fact (stamped by the engine). */
  extractor: string;
  source: SourceRef;
  workspace?: Id;
  data: TData;
}

/** A fact as emitted by an extractor, before the engine stamps `extractor`. */
export type FactInput<TType extends string = string, TData extends Record<string, unknown> = Record<string, unknown>> = Omit<
  Fact<TType, TData>,
  "extractor"
>;

export interface FactQuery {
  type?: string;
  key?: string;
  workspace?: Id;
  extractor?: string;
}

/** Read-only view handed to the link phase. */
export interface ReadonlyFactStore {
  readonly size: number;
  /** Matching facts in deterministic order (type, key, path, line, column, content). */
  query<F extends Fact = Fact>(query?: FactQuery): readonly F[];
  has(type: string, key?: string): boolean;
}

export interface FactStore extends ReadonlyFactStore {
  /**
   * Stores a deep-frozen, canonicalized copy of `fact`. Returns `false` if an
   * identical fact was already stored. Throws if the fact is not JSON-serializable.
   */
  add(fact: Fact): boolean;
}

/**
 * In-memory {@link FactStore}. Insertion order never affects query results,
 * so extractors may run in any order or in parallel.
 */
export function createMemoryFactStore(initial: Iterable<Fact> = []): FactStore {
  const byIdentity = new Map<string, Fact>();
  let sorted: Fact[] | undefined;

  const store: FactStore = {
    get size() {
      return byIdentity.size;
    },
    add(fact) {
      assertFactShape(fact);
      const identity = canonicalStringify(fact);
      if (byIdentity.has(identity)) return false;
      byIdentity.set(identity, deepFreeze(JSON.parse(identity) as Fact));
      sorted = undefined;
      return true;
    },
    query<F extends Fact = Fact>(query: FactQuery = {}): readonly F[] {
      sorted ??= [...byIdentity.entries()].sort(compareEntries).map(([, fact]) => fact);
      return sorted.filter(
        (fact) =>
          (query.type === undefined || fact.type === query.type) &&
          (query.key === undefined || fact.key === query.key) &&
          (query.workspace === undefined || fact.workspace === query.workspace) &&
          (query.extractor === undefined || fact.extractor === query.extractor),
      ) as F[];
    },
    has(type, key) {
      for (const fact of byIdentity.values()) {
        if (fact.type === type && (key === undefined || fact.key === key)) return true;
      }
      return false;
    },
  };

  for (const fact of initial) store.add(fact);
  return store;
}

function assertFactShape(fact: Fact): void {
  const problems: string[] = [];
  if (typeof fact.type !== "string" || fact.type === "") problems.push("type must be a non-empty string");
  if (typeof fact.key !== "string") problems.push("key must be a string");
  if (typeof fact.extractor !== "string" || fact.extractor === "") problems.push("extractor must be a non-empty string");
  if (typeof fact.source?.path !== "string" || fact.source.path === "") problems.push("source.path must be a non-empty string");
  if (typeof fact.data !== "object" || fact.data === null || Array.isArray(fact.data)) problems.push("data must be an object");
  if (problems.length > 0) {
    throw new TypeError(`Invalid fact (${String(fact.type)}:${String(fact.key)}): ${problems.join("; ")}`);
  }
}

function compareEntries([aId, a]: [string, Fact], [bId, b]: [string, Fact]): number {
  return (
    cmp(a.type, b.type) ||
    cmp(a.key, b.key) ||
    cmp(a.source.path, b.source.path) ||
    (a.source.line ?? 0) - (b.source.line ?? 0) ||
    (a.source.column ?? 0) - (b.source.column ?? 0) ||
    cmp(aId, bId)
  );
}

function cmp(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function deepFreeze<T>(value: T): T {
  if (typeof value === "object" && value !== null) {
    for (const item of Object.values(value)) deepFreeze(item);
    Object.freeze(value);
  }
  return value;
}
