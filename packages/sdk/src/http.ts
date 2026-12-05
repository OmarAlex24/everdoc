import { HTTP_METHODS, type Field, type HttpMethod } from "@groundtruth/ir";
import { staticPattern, staticString, type ProgramView, type StaticValue } from "./program.js";

/**
 * HTTP path helpers shared by every extractor that defines routes or pairs client calls with
 * them, whatever the language: a Rust route can then be matched with a TypeScript `fetch`.
 */

/** Marks a dynamic part of a client URL (`/users/${id}`), which matches any route segment. */
export const DYNAMIC_SEGMENT = "\u0000";

/** `GET`, `del` → `DELETE`, `all`/`*` → `ANY`; `undefined` for anything else. */
export function normalizeHttpMethod(value: string | undefined): HttpMethod | undefined {
  if (!value) return undefined;
  const upper = value.toUpperCase();
  if (upper === "DEL") return "DELETE";
  if (upper === "ALL" || upper === "*") return "ANY";
  return (HTTP_METHODS as readonly string[]).includes(upper) ? (upper as HttpMethod) : undefined;
}

/** Path parameters of a route pattern: `:id`, `$id`, and `{id}` (`{*rest}` and `<id>` too). */
export function httpPathParams(path: string): Field[] {
  const out: Field[] = [];
  for (const match of path.matchAll(/[:$]([A-Za-z_][\w]*)|\{\*?([A-Za-z_][\w]*)\}|<([A-Za-z_][\w]*)(?:\.\.)?>/g)) {
    out.push({ name: (match[1] ?? match[2] ?? match[3]) as string, type: { kind: "primitive", name: "string" } });
  }
  return out;
}

/** Normalized segments of a route pattern used to match client calls: parameters become `*`. */
export function httpRouteSegments(path: string): string[] {
  return splitSegments(path).map((segment) => (/^[:$]|^\{.*\}$|^<.*>$|^\*$/.test(segment) ? "*" : segment));
}

/** True when a client path (split into segments) matches route segments from {@link httpRouteSegments}. */
export function httpRouteMatches(route: readonly string[], call: readonly string[]): boolean {
  const same = (segment: string, i: number) => segment === "*" || segment === call[i] || (call[i] ?? "").includes(DYNAMIC_SEGMENT);
  if (route.length !== call.length) {
    return route[route.length - 1] === "*" && call.length >= route.length - 1 && route.slice(0, -1).every(same);
  }
  return route.every(same);
}

/**
 * Path of a client request URL pattern: drops the origin, query string, fragment, and a dynamic
 * base-URL prefix (`${base}/x` → `/x`). Dynamic parts stay as {@link DYNAMIC_SEGMENT}. Returns
 * `undefined` unless the result is an absolute path.
 */
export function clientPathFromPattern(pattern: string): string | undefined {
  let path = pattern.replace(/^[a-z][a-z0-9+.-]*:\/\/[^/]*/i, "");
  if (path.startsWith(DYNAMIC_SEGMENT)) path = path.replace(new RegExp(`^${DYNAMIC_SEGMENT}+`), "");
  path = path.split("?")[0]?.split("#")[0] ?? "";
  return path.startsWith("/") ? path : undefined;
}

/** Path of a JS/TS client request URL value (`fetch(url)`, `axios.get(url)`, `apiUrl("/x")`). */
export function clientRequestPath(program: ProgramView, value: StaticValue | undefined, depth = 0): string | undefined {
  if (!value || depth > 3) return undefined;
  const resolved = program.deref(value);
  // URL builders such as `apiUrl("/x")` / `new URL("/x", base)`.
  if (resolved.kind === "call" && resolved.args.length >= 1) return clientRequestPath(program, resolved.args[0], depth + 1);
  const pattern = staticPattern(resolved, () => DYNAMIC_SEGMENT);
  if (pattern === undefined) return undefined;
  const path = clientPathFromPattern(pattern);
  return path === undefined ? undefined : staticString({ kind: "literal", value: path });
}

/** Path segments without empty parts. */
export function splitSegments(path: string): string[] {
  return path.split("/").filter((segment) => segment !== "");
}
