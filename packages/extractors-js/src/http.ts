import { HTTP_METHODS, makeEntityId, type Field, type HttpMethod, type HttpRouteEntity, type Id, type SourceRef, type TypeShape } from "@groundtruth/ir";
import { defineExtractor, getEntry, staticPattern, staticString, type ProgramView, type StaticValue } from "@groundtruth/sdk";
import { shapeContext } from "./schemas.js";
import { namespaceCall, sinkData, splitPath, text, toShape } from "./util.js";

const EFFECT_HTTP = ["@effect/platform", "effect/http", "effect/http-api", "effect/unstable/http", "effect/unstable/httpapi", "effect/platform"];
const VERBS = ["get", "post", "put", "patch", "delete", "del", "options", "head", "all"] as const;
const SERVER_FRAMEWORKS: ReadonlyArray<{ module: string | readonly string[]; framework: string }> = [
  { module: "express", framework: "express" },
  { module: "hono", framework: "hono" },
  { module: "fastify", framework: "fastify" },
  { module: "elysia", framework: "elysia" },
  { module: ["@koa/router", "koa-router"], framework: "koa-router" },
] as const;

interface RouteInfo {
  method: HttpMethod;
  path: string;
  source: SourceRef;
  workspace?: Id;
  framework: string;
  name?: string;
  body?: TypeShape;
  query?: TypeShape;
  response?: TypeShape;
  description?: string;
  handler?: StaticValue;
}

function normalizeMethod(value: string | undefined): HttpMethod | undefined {
  if (!value) return undefined;
  const upper = value.toUpperCase();
  if (upper === "DEL") return "DELETE";
  if (upper === "ALL" || upper === "*") return "ANY";
  return (HTTP_METHODS as readonly string[]).includes(upper) ? (upper as HttpMethod) : undefined;
}

/** Route path from a literal/template (`${PREFIX}/x` folds; dynamic parts become `:param`). */
function routePath(value: StaticValue | undefined): string | undefined {
  const pattern = staticPattern(value);
  if (!pattern || !(pattern.startsWith("/") || pattern === "*")) return undefined;
  return pattern;
}

function paramsOf(path: string): Field[] {
  const out: Field[] = [];
  for (const match of path.matchAll(/[:$]([A-Za-z_][\w]*)|\{([A-Za-z_][\w]*)\}/g)) {
    out.push({ name: (match[1] ?? match[2]) as string, type: { kind: "primitive", name: "string" } });
  }
  return out;
}

/** Normalized path pattern used to match client calls to routes. */
function routeSegments(path: string): string[] {
  return splitPath(path).map((segment) => (/^[:$]|^\{.*\}$|^\*$/.test(segment) ? "*" : segment));
}

/** Path of a client request URL: drops origins, query strings, and dynamic base-URL prefixes. */
function clientPath(program: ProgramView, value: StaticValue | undefined, depth = 0): string | undefined {
  if (!value || depth > 3) return undefined;
  let resolved = program.deref(value);
  // URL builders such as `apiUrl("/x")` / `new URL("/x", base)`.
  if (resolved.kind === "call" && resolved.args.length >= 1) {
    const inner = clientPath(program, resolved.args[0], depth + 1);
    if (inner) return inner;
    return undefined;
  }
  const pattern = staticPattern(resolved, () => "\u0000");
  if (pattern === undefined) return undefined;
  let path = pattern.replace(/^[a-z][a-z0-9+.-]*:\/\/[^/]*/i, "");
  if (path.startsWith("\u0000")) path = path.replace(/^\u0000+/, "");
  path = path.split("?")[0]?.split("#")[0] ?? "";
  if (!path.startsWith("/")) return undefined;
  resolved = { kind: "literal", value: path };
  return staticString(resolved);
}

function matchesRoute(route: string[], call: string[]): boolean {
  if (route.length !== call.length) {
    return route[route.length - 1] === "*" && call.length >= route.length - 1 && route.slice(0, -1).every((segment, i) => segment === "*" || segment === call[i] || call[i]?.includes("\u0000"));
  }
  return route.every((segment, i) => segment === "*" || segment === call[i] || (call[i] ?? "").includes("\u0000"));
}

/**
 * HTTP routes from `@effect/platform` (`HttpApiEndpoint.*`, `HttpRouter.add`/verbs),
 * express, hono, fastify, elysia, and koa-router. Effect `handlers.handle("name")`
 * implementations and `fetch`/`axios`/`ky` client calls are paired to routes.
 */
export const httpExtractor = defineExtractor({
  name: "http",
  version: "1",
  description: "HTTP routes, handlers, and client calls",
  sinks: [
    ...VERBS.map((verb) => ({
      id: `effect-endpoint-${verb}`,
      module: EFFECT_HTTP,
      callee: `HttpApiEndpoint.${verb}`,
      fact: "http.effect.endpoint",
      args: [{ index: 0, role: "name" as const }, { index: 1, role: "path" as const }, { index: 2, role: "options" as const }],
      follow: false,
    })),
    { id: "effect-router-add", module: EFFECT_HTTP, callee: "HttpRouter.add", fact: "http.route", args: [{ index: 0, role: "method" as const }, { index: 1, role: "path" as const }, { index: 2, role: "handler" as const }], key: "path" as const, follow: false },
    ...VERBS.map((verb) => ({ id: `effect-router-${verb}`, module: EFFECT_HTTP, callee: `HttpRouter.${verb}`, fact: "http.route", args: [{ index: 0, role: "path" as const }, { index: 1, role: "handler" as const }], key: "path" as const, follow: false })),
    ...SERVER_FRAMEWORKS.flatMap(({ module, framework }) =>
      VERBS.map((verb) => ({ id: `${framework}-${verb}`, module, callee: `**.${verb}`, fact: "http.route", args: [{ index: 0, role: "path" as const }, { index: 1, role: "handler" as const }], key: "path" as const, follow: false, matchByName: false })),
    ),
    { id: "fastify-route", module: "fastify", callee: "**.route", fact: "http.route.options", args: [{ index: 0, role: "options" as const }], follow: false, matchByName: false },
    { id: "hono-on", module: "hono", callee: "**.on", fact: "http.route", args: [{ index: 0, role: "method" as const }, { index: 1, role: "path" as const }, { index: 2, role: "handler" as const }], key: "path" as const, follow: false, matchByName: false },
    { id: "fetch", callee: "fetch", fact: "http.call", args: [{ index: 0, role: "path" as const }, { index: 1, role: "options" as const }], key: "path" as const, follow: false },
    ...["get", "post", "put", "patch", "delete", "head", "options", "request"].map((verb) => ({ id: `axios-${verb}`, module: ["axios", "ky", "ofetch", "redaxios"], callee: `**.${verb}`, fact: "http.call", args: [{ index: 0, role: "path" as const }], key: "path" as const, follow: false, matchByName: false })),
    { id: "axios", module: ["axios", "ky", "ofetch"], callee: "default", fact: "http.call", args: [{ index: 0, role: "path" as const }, { index: 1, role: "options" as const }], key: "path" as const, follow: false },
  ],
  link(ctx) {
    const program = ctx.program;
    if (!program) return;
    const shapes = shapeContext(program);
    const routes = new Map<string, RouteInfo>();
    const add = (info: RouteInfo) => {
      const id = makeEntityId("http-route", info.method, info.path);
      if (!routes.has(id)) routes.set(id, info);
      return id;
    };

    const endpointsByName = new Map<string, Id[]>();
    for (const fact of ctx.facts.query({ type: "http.effect.endpoint" })) {
      const data = sinkData(fact);
      const verb = namespaceCall(data.callee, EFFECT_HTTP, "HttpApiEndpoint")?.[0];
      const method = normalizeMethod(verb);
      const path = routePath(data.args.path);
      if (!method || !path) continue;
      const options = program.deref(data.args.options ?? { kind: "unknown" });
      const info: RouteInfo = { method, path, source: fact.source, framework: "effect-httpapi" };
      if (fact.workspace) info.workspace = fact.workspace;
      const name = staticString(data.args.name);
      if (name) info.name = name;
      const payload = getEntry(options, "payload");
      const success = getEntry(options, "success");
      const query = getEntry(options, "urlParams") ?? getEntry(options, "query");
      if (payload) info.body = toShape(shapes, payload);
      if (success) info.response = toShape(shapes, success);
      if (query) info.query = toShape(shapes, query);
      const description = text(getEntry(options, "description"));
      if (description) info.description = description;
      const id = add(info);
      if (name) {
        let list = endpointsByName.get(name);
        if (!list) endpointsByName.set(name, (list = []));
        if (!list.includes(id)) list.push(id);
      }
    }

    for (const fact of ctx.facts.query({ type: "http.route" })) {
      const data = sinkData(fact);
      const path = routePath(data.args.path);
      if (!path) continue;
      const verb = data.callee.split(".").pop();
      const method = normalizeMethod(staticString(data.args.method) ?? verb) ?? (data.args.method ? undefined : "ANY");
      if (!method) continue;
      const framework = data.sink.split("/")[1]?.split("-")[0] ?? "http";
      const info: RouteInfo = { method, path, source: fact.source, framework: framework === "effect" ? "effect-router" : framework };
      if (fact.workspace) info.workspace = fact.workspace;
      if (data.args.handler) info.handler = data.args.handler;
      const id = add(info);
      ctx.addLink({ entity: id, role: "handle", source: fact.source, ...(data.args.handler ? { handler: data.args.handler } : {}) });
    }
    for (const fact of ctx.facts.query({ type: "http.route.options" })) {
      const options = program.deref(sinkData(fact).args.options ?? { kind: "unknown" });
      const path = routePath(getEntry(options, "url") ?? getEntry(options, "path"));
      const methodValue = getEntry(options, "method");
      const methods = methodValue?.kind === "array" ? methodValue.items.map(staticString) : [staticString(methodValue)];
      if (!path) continue;
      for (const raw of methods) {
        const method = normalizeMethod(raw);
        if (!method) continue;
        const info: RouteInfo = { method, path, source: fact.source, framework: "fastify" };
        if (fact.workspace) info.workspace = fact.workspace;
        const handler = getEntry(options, "handler");
        const id = add(info);
        ctx.addLink({ entity: id, role: "handle", source: fact.source, ...(handler ? { handler } : {}) });
      }
    }

    // Effect HttpApiBuilder: `handlers.handle("endpointName", impl)`.
    if (endpointsByName.size > 0) {
      for (const call of program.calls()) {
        if (!/(^\?#|[#.])(handle|handleRaw)$/.test(call.calleeName) || !call.calleeName.startsWith("?#")) continue;
        const name = staticString(call.args[0]);
        const ids = name ? endpointsByName.get(name) : undefined;
        if (!ids) continue;
        for (const id of ids) ctx.addLink({ entity: id, role: "handle", source: call.source, ...(call.args[1] ? { handler: call.args[1] } : {}) });
      }
    }

    // Client calls matched to routes by path pattern (and method when known).
    // Catch-all routes (`*`, `/*`) are fallbacks and never absorb client calls.
    const patterns = [...routes.entries()]
      .map(([id, info]) => ({ id, method: info.method, segments: routeSegments(info.path) }))
      .filter((pattern) => pattern.segments.some((segment) => segment !== "*"));
    for (const fact of ctx.facts.query({ type: "http.call" })) {
      const data = sinkData(fact);
      const path = clientPath(program, data.args.path);
      if (!path) continue;
      const segments = splitPath(path);
      const options = data.args.options ? program.deref(data.args.options) : undefined;
      const verb = data.callee.split(".").pop() ?? "";
      const declared = normalizeMethod(staticString(getEntry(options, "method"))) ?? normalizeMethod(VERBS.includes(verb as (typeof VERBS)[number]) ? verb : undefined);
      // `fetch(url)` / `fetch(url, { body })` default to GET; dynamic options leave the method open.
      const staticOptions = options === undefined || (options.kind === "literal" && options.undefined) || (options.kind === "object" && !options.partial);
      const method = declared ?? (data.callee === "global#fetch" && staticOptions ? "GET" : undefined);
      const matches = patterns.filter((pattern) => matchesRoute(pattern.segments, segments) && (!method || pattern.method === method || pattern.method === "ANY"));
      // Prefer the most specific routes (fewest wildcard segments).
      const specificity = (pattern: (typeof patterns)[number]) => pattern.segments.filter((segment) => segment !== "*").length;
      const best = Math.max(0, ...matches.map(specificity));
      for (const match of matches.filter((pattern) => specificity(pattern) === best).slice(0, 3)) {
        ctx.addLink({ entity: match.id, role: "call", source: fact.source, ...(data.fn !== undefined ? { fn: data.fn } : {}) });
      }
    }

    for (const [id, info] of [...routes.entries()].sort(([a], [b]) => (a < b ? -1 : 1))) {
      const entity: HttpRouteEntity = {
        id,
        kind: "http-route",
        name: `${info.method} ${info.path}`,
        method: info.method,
        path: info.path,
        source: info.source,
        attributes: { framework: info.framework },
      };
      if (info.name) entity.attributes = { ...entity.attributes, endpoint: info.name };
      if (info.workspace) entity.workspace = info.workspace;
      const params = paramsOf(info.path);
      if (params.length > 0) entity.params = params;
      if (info.body) entity.body = info.body;
      if (info.query) entity.query = info.query;
      if (info.response) entity.response = info.response;
      if (info.description) entity.description = info.description;
      ctx.addEntity(entity);
      ctx.addLink({ entity: id, role: "define", source: info.source, ...(info.handler ? { handler: info.handler } : {}) });
    }
  },
});

