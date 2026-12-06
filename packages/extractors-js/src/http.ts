import { makeEntityId, type HttpMethod, type HttpRouteEntity, type Id, type SourceRef, type TypeShape } from "@everdoc/ir";
import {
  clientRequestPath,
  defineExtractor,
  matchCallee,
  getEntry,
  httpPathParams,
  httpRouteMatches,
  httpRouteSegments,
  normalizeHttpMethod,
  splitSegments,
  staticPattern,
  staticString,
  type ProgramView,
  type StaticValue,
} from "@everdoc/sdk";
import { shapeContext } from "./schemas.js";
import { namespaceCall, sinkData, text, toShape } from "./util.js";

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
  definitionRefs?: SourceRef[];
}

/** Route path from a literal/template (`${PREFIX}/x` folds; dynamic parts become `:param`). */
function routePath(value: StaticValue | undefined): string | undefined {
  const pattern = staticPattern(value);
  if (!pattern || !(pattern.startsWith("/") || pattern === "*")) return undefined;
  return pattern;
}

/** Identity of an Effect endpoint declaration: file, line, endpoint name, and declared path. */
const endpointKey = (source: SourceRef | undefined, name: string | undefined, path: string | undefined) => `${source?.path ?? ""}\0${source?.line ?? 0}\0${name ?? ""}\0${path ?? ""}`;

/**
 * Group prefixes of Effect endpoints: `HttpApiGroup.make("g").add(a).prefix("/x").add(b).prefix("/y")` serves
 * `a` under `/y/x` and `b` under `/y`, because `prefix` applies to the endpoints added before it.
 * Keyed by {@link endpointKey}. Every `.prefix(...)` call of a chain is recorded, and the outermost one sees
 * the most prefixes, so the longest prefix found for an endpoint wins.
 */
function effectGroupPrefixes(program: ProgramView): Map<string, string> {
  const out = new Map<string, string>();
  for (const call of program.calls()) {
    if (!matchCallee(call.calleeName, EFFECT_HTTP, "HttpApiGroup.**.prefix")) continue;
    let stack = "";
    let current: StaticValue = { kind: "call", callee: call.callee, args: call.args };
    for (let guard = 0; guard < 256 && current.kind === "call" && current.callee.kind === "member"; guard++) {
      const method = current.callee.property;
      if (method === "prefix") {
        const prefix = routePath(current.args[0]);
        if (!prefix) break;
        // Walking outward-in: prefixes met later were applied earlier, so they sit closer to the endpoint path.
        stack = `${stack}${prefix.replace(/\/+$/, "")}`;
      } else if (method === "add" && stack) {
        for (const arg of current.args) {
          const endpoint = program.deref(arg);
          if (endpoint.kind !== "call" || !matchCallee(program.calleeName(endpoint.callee), EFFECT_HTTP, "HttpApiEndpoint.*")) continue;
          const key = endpointKey(endpoint.source, staticString(endpoint.args[0]), routePath(endpoint.args[1]));
          const known = out.get(key);
          if (known === undefined || stack.length > known.length || (stack.length === known.length && stack < known)) out.set(key, stack);
        }
      }
      current = current.callee.object;
    }
  }
  return out;
}

/**
 * HTTP routes from `@effect/platform` (`HttpApiEndpoint.*` under their `HttpApiGroup` prefixes, `HttpRouter.add`/verbs),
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
    // Recorded so group prefixes can be applied to the endpoints they contain (see effectGroupPrefixes).
    { id: "effect-group-prefix", module: EFFECT_HTTP, callee: "HttpApiGroup.**.prefix", fact: "http.effect.prefix", args: [{ index: 0, role: "path" as const }], follow: false },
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
      const existing = routes.get(id);
      if (!existing) {
        info.definitionRefs = [info.source];
        routes.set(id, info);
      } else if (!existing.definitionRefs?.some((ref) => ref.path === info.source.path && ref.line === info.source.line)) {
        existing.definitionRefs?.push(info.source);
      }
      return id;
    };

    const endpointsByName = new Map<string, Id[]>();
    const endpointFacts = ctx.facts.query({ type: "http.effect.endpoint" });
    const groupPrefixes = endpointFacts.length > 0 ? effectGroupPrefixes(program) : new Map<string, string>();
    for (const fact of endpointFacts) {
      const data = sinkData(fact);
      const verb = namespaceCall(data.callee, EFFECT_HTTP, "HttpApiEndpoint")?.[0];
      const method = normalizeHttpMethod(verb);
      const declared = routePath(data.args.path);
      if (!method || !declared) continue;
      const prefix = groupPrefixes.get(endpointKey(fact.source, staticString(data.args.name), declared));
      const path = prefix ? (declared === "/" ? prefix : `${prefix}${declared}`) : declared;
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
      const method = normalizeHttpMethod(staticString(data.args.method) ?? verb) ?? (data.args.method ? undefined : "ANY");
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
        const method = normalizeHttpMethod(raw);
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
      .map(([id, info]) => ({ id, method: info.method, segments: httpRouteSegments(info.path) }))
      .filter((pattern) => pattern.segments.some((segment) => segment !== "*"));
    for (const fact of ctx.facts.query({ type: "http.call" })) {
      const data = sinkData(fact);
      const path = clientRequestPath(program, data.args.path);
      if (!path) continue;
      const segments = splitSegments(path);
      const options = data.args.options ? program.deref(data.args.options) : undefined;
      const verb = data.callee.split(".").pop() ?? "";
      const declared = normalizeHttpMethod(staticString(getEntry(options, "method"))) ?? normalizeHttpMethod(VERBS.includes(verb as (typeof VERBS)[number]) ? verb : undefined);
      // `fetch(url)` / `fetch(url, { body })` default to GET; dynamic options leave the method open.
      const staticOptions = options === undefined || (options.kind === "literal" && options.undefined) || (options.kind === "object" && !options.partial);
      const method = declared ?? (data.callee === "global#fetch" && staticOptions ? "GET" : undefined);
      const matches = patterns.filter((pattern) => httpRouteMatches(pattern.segments, segments) && (!method || pattern.method === method || pattern.method === "ANY"));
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
      if ((info.definitionRefs?.length ?? 0) > 1) entity.attributes = { ...entity.attributes, routeDefinitions: info.definitionRefs?.length ?? 0, definitionSources: JSON.stringify([...(info.definitionRefs ?? [])].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : (a.line ?? 0) - (b.line ?? 0)))) };
      if (info.name) entity.attributes = { ...entity.attributes, endpoint: info.name };
      if (info.workspace) entity.workspace = info.workspace;
      const params = httpPathParams(info.path);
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

