import type { EdgeKind, Id } from "./core.js";
import { REF_ENTITY_KINDS, type RefEntityKind } from "./entities.js";

export const ID_KINDS = [
  ...REF_ENTITY_KINDS,
  "workspace",
  "module",
  "subsystem",
  "family",
  "external",
  "edge",
  "view",
  "flow",
  "step",
  "doc",
  "feature",
  "feature-flag",
  "state-machine",
] as const;
/** Namespaces for canonical IDs: every {@link RefEntityKind} plus structural kinds. */
export type IdKind = (typeof ID_KINDS)[number];

const ID_KIND_SET: ReadonlySet<string> = new Set(ID_KINDS);

/**
 * Builds a canonical, stable ID: `<kind>:<part>[:<part>...]`.
 *
 * Parts are escaped (`%` → `%25`, `:` → `%3A`) so any string, including
 * route paths like `/users/:id`, round-trips through {@link parseEntityId}.
 *
 * @example makeEntityId("http-route", "GET", "/users/:id") // "http-route:GET:/users/%3Aid"
 * @example makeEntityId("env-var", "DATABASE_URL")          // "env-var:DATABASE_URL"
 */
export function makeEntityId(kind: IdKind, ...parts: Array<string | number>): Id {
  if (!ID_KIND_SET.has(kind)) {
    throw new TypeError(`makeEntityId: unknown kind "${String(kind)}"`);
  }
  if (parts.length === 0) {
    throw new TypeError(`makeEntityId: "${kind}" requires at least one part`);
  }
  const encoded = parts.map((part, index) => {
    const text = String(part);
    if (text === "") {
      throw new TypeError(`makeEntityId: part ${index} of "${kind}" is empty`);
    }
    return text.replace(/%/g, "%25").replace(/:/g, "%3A");
  });
  return `${kind}:${encoded.join(":")}`;
}

/** Builds the canonical ID of a graph edge. */
export function makeEdgeId(from: Id, kind: EdgeKind, to: Id): Id {
  return makeEntityId("edge", from, kind, to);
}

export interface ParsedId {
  kind: IdKind;
  parts: string[];
}

/** Inverse of {@link makeEntityId}. Throws on malformed IDs. */
export function parseEntityId(id: Id): ParsedId {
  const segments = id.split(":");
  const kind = segments.shift() as string;
  if (!ID_KIND_SET.has(kind)) {
    throw new TypeError(`parseEntityId: unknown kind in "${id}"`);
  }
  if (segments.length === 0 || segments.some((segment) => segment === "")) {
    throw new TypeError(`parseEntityId: malformed id "${id}"`);
  }
  return {
    kind: kind as IdKind,
    parts: segments.map((segment) => segment.replace(/%3A/gi, ":").replace(/%25/g, "%")),
  };
}

/** True if `kind` names a reference entity (as opposed to a structural ID kind). */
export function isRefEntityKind(kind: string): kind is RefEntityKind {
  return (REF_ENTITY_KINDS as readonly string[]).includes(kind);
}
