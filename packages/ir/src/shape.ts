import { canonicalStringify } from "./canonical.js";

/**
 * Language-agnostic description of a data type (RPC payloads, env var types,
 * config shapes, CLI flag types, ...). Shapes are normalized with
 * {@link normalizeTypeShape} before they are hashed or diffed.
 */
export type TypeShape =
  | PrimitiveShape
  | LiteralShape
  | ObjectShape
  | ArrayShape
  | TupleShape
  | UnionShape
  | IntersectionShape
  | RecordShape
  | RefShape
  | OpaqueShape;

export const PRIMITIVE_NAMES = [
  "string",
  "number",
  "bigint",
  "boolean",
  "symbol",
  "null",
  "undefined",
  "void",
  "never",
  "unknown",
  "any",
  "date",
] as const;
export type PrimitiveName = (typeof PRIMITIVE_NAMES)[number];

export interface PrimitiveShape {
  kind: "primitive";
  name: PrimitiveName;
}

export interface LiteralShape {
  kind: "literal";
  value: string | number | boolean | null;
}

export interface ObjectShape {
  kind: "object";
  fields: Field[];
  /** Type of extra keys (index signature / passthrough), if allowed. */
  additional?: TypeShape;
}

export interface ArrayShape {
  kind: "array";
  element: TypeShape;
}

export interface TupleShape {
  kind: "tuple";
  elements: TypeShape[];
}

export interface UnionShape {
  kind: "union";
  members: TypeShape[];
}

export interface IntersectionShape {
  kind: "intersection";
  members: TypeShape[];
}

export interface RecordShape {
  kind: "record";
  key: TypeShape;
  value: TypeShape;
}

/** Reference to a named type, optionally resolved to a `schema` entity. */
export interface RefShape {
  kind: "ref";
  name: string;
  target?: string;
}

/** Escape hatch for types the extractors cannot model; `text` is the source text. */
export interface OpaqueShape {
  kind: "opaque";
  text: string;
}

export const TYPE_SHAPE_KINDS = [
  "primitive",
  "literal",
  "object",
  "array",
  "tuple",
  "union",
  "intersection",
  "record",
  "ref",
  "opaque",
] as const satisfies readonly TypeShape["kind"][];

/** A named member of an object shape, an MCP prompt argument, a route param, ... */
export interface Field {
  name: string;
  type: TypeShape;
  optional?: boolean;
  /** Default value rendered as source text. */
  default?: string;
  description?: string;
  deprecated?: boolean;
}

/** A command-line flag of a `cli-command` entity. */
export interface CliFlag {
  /** Long name without dashes, e.g. `port` for `--port`. */
  name: string;
  /** Single-character short name without dash, e.g. `p` for `-p`. */
  short?: string;
  aliases?: string[];
  type: TypeShape;
  required?: boolean;
  repeatable?: boolean;
  default?: string;
  description?: string;
  deprecated?: boolean;
}

export interface NormalizeTypeShapeOptions {
  /**
   * Drop documentation-only data (`description`) so that the result only
   * reflects structure. Used by `computeShapeHash`.
   */
  structural?: boolean;
}

/**
 * Returns a deterministic, canonical copy of `shape`:
 * - object fields are sorted by name (`optional: false` is dropped);
 * - union and intersection members are flattened, deduplicated, and sorted by
 *   their canonical JSON; a single remaining member replaces the union;
 *   an empty union becomes `never`, an empty intersection becomes `unknown`;
 * - tuple element order is preserved;
 * - `undefined` properties are removed.
 *
 * The input is never mutated.
 */
export function normalizeTypeShape(shape: TypeShape, options: NormalizeTypeShapeOptions = {}): TypeShape {
  const structural = options.structural === true;

  const normalizeField = (field: Field): Field => {
    const out: Field = { name: field.name, type: visit(field.type) };
    if (field.optional) out.optional = true;
    if (field.default !== undefined) out.default = field.default;
    if (!structural && field.description !== undefined) out.description = field.description;
    if (field.deprecated) out.deprecated = true;
    return out;
  };

  const normalizeMembers = (kind: "union" | "intersection", members: TypeShape[]): TypeShape[] => {
    const flat: TypeShape[] = [];
    const collect = (member: TypeShape): void => {
      const normalized = visit(member);
      if (normalized.kind === kind) normalized.members.forEach(collect);
      else flat.push(normalized);
    };
    members.forEach(collect);
    const byKey = new Map<string, TypeShape>();
    for (const member of flat) byKey.set(canonicalStringify(member), member);
    return [...byKey.keys()].sort().map((key) => byKey.get(key) as TypeShape);
  };

  const visit = (node: TypeShape): TypeShape => {
    switch (node.kind) {
      case "primitive":
        return { kind: "primitive", name: node.name };
      case "literal":
        return { kind: "literal", value: node.value };
      case "ref":
        return node.target === undefined
          ? { kind: "ref", name: node.name }
          : { kind: "ref", name: node.name, target: node.target };
      case "opaque":
        return { kind: "opaque", text: node.text };
      case "array":
        return { kind: "array", element: visit(node.element) };
      case "tuple":
        return { kind: "tuple", elements: node.elements.map(visit) };
      case "record":
        return { kind: "record", key: visit(node.key), value: visit(node.value) };
      case "object": {
        const fields = node.fields
          .map(normalizeField)
          .map((field) => ({ field, key: canonicalStringify(field) }))
          .sort((a, b) => compareStrings(a.field.name, b.field.name) || compareStrings(a.key, b.key))
          .map(({ field }) => field);
        const out: ObjectShape = { kind: "object", fields };
        if (node.additional !== undefined) out.additional = visit(node.additional);
        return out;
      }
      case "union":
      case "intersection": {
        const members = normalizeMembers(node.kind, node.members);
        if (members.length === 1) return members[0] as TypeShape;
        if (members.length === 0) {
          return { kind: "primitive", name: node.kind === "union" ? "never" : "unknown" };
        }
        return { kind: node.kind, members };
      }
    }
  };

  return visit(shape);
}

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export interface FormatTypeShapeOptions {
  /** Nesting depth rendered before collapsing to `{…}` / `[…]`. Default 2. */
  maxDepth?: number;
  /** Object fields / union members rendered per level before `…+N`. Default 8. */
  maxItems?: number;
  /** Hard cap on the output length (ends with `…`). Default 160. */
  maxLength?: number;
}

/**
 * Renders a shape as compact, TypeScript-like text for references, diffs, and
 * LLM-facing exports, e.g. `{ id: string; title?: string; tags: string[] }`.
 * Deterministic and bounded by {@link FormatTypeShapeOptions}.
 */
export function formatTypeShape(shape: TypeShape, options: FormatTypeShapeOptions = {}): string {
  const maxDepth = options.maxDepth ?? 2;
  const maxItems = options.maxItems ?? 8;
  const maxLength = options.maxLength ?? 160;
  const more = (total: number) => (total > maxItems ? [`…+${total - maxItems}`] : []);
  const wrap = (node: TypeShape, text: string) => (node.kind === "union" || node.kind === "intersection" ? `(${text})` : text);
  const visit = (node: TypeShape, depth: number): string => {
    switch (node.kind) {
      case "primitive":
        return node.name;
      case "literal":
        return JSON.stringify(node.value);
      case "ref":
        return node.name;
      case "opaque":
        return node.text.length > 40 ? `${node.text.slice(0, 39)}…` : node.text;
      case "array":
        return depth >= maxDepth + 1 ? "[…]" : `${wrap(node.element, visit(node.element, depth + 1))}[]`;
      case "tuple":
        if (depth >= maxDepth) return "[…]";
        return `[${[...node.elements.slice(0, maxItems).map((element) => visit(element, depth + 1)), ...more(node.elements.length)].join(", ")}]`;
      case "record":
        return depth >= maxDepth ? "Record<…>" : `Record<${visit(node.key, depth + 1)}, ${visit(node.value, depth + 1)}>`;
      case "object": {
        if (node.fields.length === 0 && !node.additional) return "{}";
        if (depth >= maxDepth) return "{…}";
        const fields = node.fields.slice(0, maxItems).map((field) => `${field.name}${field.optional ? "?" : ""}: ${visit(field.type, depth + 1)}`);
        if (node.additional) fields.push(`[key: string]: ${visit(node.additional, depth + 1)}`);
        return `{ ${[...fields, ...more(node.fields.length)].join("; ")} }`;
      }
      case "union":
      case "intersection": {
        const separator = node.kind === "union" ? " | " : " & ";
        return [...node.members.slice(0, maxItems).map((member) => visit(member, depth)), ...more(node.members.length)].join(separator);
      }
    }
  };
  const text = visit(shape, 0);
  return text.length > maxLength ? `${text.slice(0, maxLength - 1)}…` : text;
}
