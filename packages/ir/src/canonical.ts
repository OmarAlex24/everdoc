/**
 * Deterministic JSON serialization.
 *
 * `canonicalStringify` produces byte-identical output for structurally equal
 * values regardless of key insertion order, which makes it the single source of
 * truth for hashing, diffing, and writing snapshots to disk.
 */

export interface CanonicalStringifyOptions {
  /** Pretty-print with this many spaces per level. Omit for compact output. */
  indent?: number;
}

/**
 * Serializes `value` to JSON with recursively sorted object keys.
 *
 * Rules (stricter than `JSON.stringify` so non-determinism fails loudly):
 * - object keys are sorted by UTF-16 code unit order;
 * - `undefined` object properties are omitted, `undefined` array items become `null`;
 * - `-0` is written as `0`;
 * - `toJSON()` is honored (e.g. `Date`);
 * - `NaN`/`Infinity`, `bigint`, functions, symbols, non-plain objects (`Map`, `Set`,
 *   class instances without `toJSON`), and circular references throw a `TypeError`.
 */
export function canonicalStringify(value: unknown, options: CanonicalStringifyOptions = {}): string {
  const indent = options.indent && options.indent > 0 ? " ".repeat(options.indent) : "";
  const out = write(value, "$", indent, "", new Set<object>());
  if (out === undefined) {
    throw new TypeError("canonicalStringify: top-level value is not serializable (undefined)");
  }
  return out;
}

function write(
  input: unknown,
  path: string,
  indent: string,
  currentIndent: string,
  ancestors: Set<object>,
): string | undefined {
  let value = input;
  if (
    value !== null &&
    typeof value === "object" &&
    typeof (value as { toJSON?: unknown }).toJSON === "function"
  ) {
    value = (value as { toJSON: () => unknown }).toJSON();
  }

  switch (typeof value) {
    case "undefined":
      return undefined;
    case "string":
      return JSON.stringify(value);
    case "boolean":
      return value ? "true" : "false";
    case "number":
      if (!Number.isFinite(value)) {
        throw new TypeError(`canonicalStringify: non-finite number at ${path}`);
      }
      return Object.is(value, -0) ? "0" : JSON.stringify(value);
    case "bigint":
    case "symbol":
    case "function":
      throw new TypeError(`canonicalStringify: unsupported ${typeof value} at ${path}`);
    case "object":
      break;
  }

  if (value === null) return "null";
  const obj = value as object;
  if (ancestors.has(obj)) {
    throw new TypeError(`canonicalStringify: circular reference at ${path}`);
  }

  const nextIndent = currentIndent + indent;
  const open = indent ? `\n${nextIndent}` : "";
  const close = indent ? `\n${currentIndent}` : "";
  const sep = indent ? `,\n${nextIndent}` : ",";
  const colon = indent ? ": " : ":";

  ancestors.add(obj);
  try {
    if (Array.isArray(obj)) {
      if (obj.length === 0) return "[]";
      const items: string[] = [];
      for (let i = 0; i < obj.length; i++) {
        items.push(write(obj[i], `${path}[${i}]`, indent, nextIndent, ancestors) ?? "null");
      }
      return `[${open}${items.join(sep)}${close}]`;
    }

    const proto = Object.getPrototypeOf(obj) as unknown;
    if (proto !== Object.prototype && proto !== null) {
      const name = (obj as { constructor?: { name?: string } }).constructor?.name ?? "unknown";
      throw new TypeError(`canonicalStringify: non-plain object (${name}) at ${path}`);
    }

    const record = obj as Record<string, unknown>;
    const entries: string[] = [];
    for (const key of Object.keys(record).sort()) {
      const item = write(record[key], `${path}.${key}`, indent, nextIndent, ancestors);
      if (item !== undefined) entries.push(`${JSON.stringify(key)}${colon}${item}`);
    }
    if (entries.length === 0) return "{}";
    return `{${open}${entries.join(sep)}${close}}`;
  } finally {
    ancestors.delete(obj);
  }
}
