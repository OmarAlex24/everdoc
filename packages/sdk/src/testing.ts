import {
  assertValidSnapshot,
  canonicalStringify,
  type Snapshot,
  type ValidateSnapshotOptions,
} from "@groundtruth/ir";

export interface AssertSnapshotDeterministicOptions extends ValidateSnapshotOptions {
  /** How many times to run `produce`. Defaults to 3. Must be at least 2. */
  runs?: number;
}

/** Thrown when two runs of a snapshot producer disagree. */
export class NondeterministicSnapshotError extends Error {
  readonly path: string;

  constructor(run: number, path: string, before: unknown, after: unknown) {
    super(
      `Snapshot is not deterministic: run 1 and run ${run} differ at ${path}\n` +
        `  run 1:   ${preview(before)}\n  run ${run}: ${preview(after)}`,
    );
    this.name = "NondeterministicSnapshotError";
    this.path = path;
  }
}

/**
 * Fixture-test helper: runs `produce` several times and asserts that every run
 * yields a valid snapshot (including a correct `contentHash`) with identical
 * content. `meta` (commit, timestamps, durations) is ignored. Returns the
 * snapshot from the first run.
 *
 * @example
 * const snapshot = await assertSnapshotDeterministic(() => analyze("fixtures/monorepo"));
 */
export async function assertSnapshotDeterministic(
  produce: () => Snapshot | Promise<Snapshot>,
  options: AssertSnapshotDeterministicOptions = {},
): Promise<Snapshot> {
  const runs = options.runs ?? 3;
  if (!Number.isInteger(runs) || runs < 2) {
    throw new RangeError(`assertSnapshotDeterministic: runs must be an integer >= 2, received ${runs}`);
  }

  let first: Snapshot | undefined;
  let firstContent: unknown;
  let firstCanonical = "";
  for (let run = 1; run <= runs; run++) {
    const snapshot = await produce();
    assertValidSnapshot(snapshot, options);
    const { meta: _meta, ...rest } = snapshot;
    const canonical = canonicalStringify(rest);
    if (first === undefined) {
      first = snapshot;
      firstCanonical = canonical;
      firstContent = JSON.parse(canonical);
    } else if (canonical !== firstCanonical) {
      const [path, before, after] = firstDifference(firstContent, JSON.parse(canonical), "$");
      throw new NondeterministicSnapshotError(run, path, before, after);
    }
  }
  return first as Snapshot;
}

/** Locates the first differing path between two canonical JSON values. */
function firstDifference(a: unknown, b: unknown, path: string): [string, unknown, unknown] {
  if (Array.isArray(a) && Array.isArray(b)) {
    for (let i = 0; i < Math.max(a.length, b.length); i++) {
      if (canonicalStringify(a[i] ?? null) !== canonicalStringify(b[i] ?? null) || i >= a.length || i >= b.length) {
        return firstDifference(a[i], b[i], `${path}[${i}]`);
      }
    }
  } else if (isObject(a) && isObject(b)) {
    for (const key of [...new Set([...Object.keys(a), ...Object.keys(b)])].sort()) {
      if (!(key in a) || !(key in b) || canonicalStringify(a[key]) !== canonicalStringify(b[key])) {
        return firstDifference(a[key], b[key], `${path}.${key}`);
      }
    }
  }
  return [path, a, b];
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function preview(value: unknown): string {
  if (value === undefined) return "(missing)";
  const text = canonicalStringify(value);
  return text.length > 120 ? `${text.slice(0, 117)}...` : text;
}
