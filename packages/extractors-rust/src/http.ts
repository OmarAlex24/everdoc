import { makeEntityId, type HttpMethod, type HttpRouteEntity, type Id, type SourceRef } from "@groundtruth/ir";
import {
  DYNAMIC_SEGMENT,
  clientPathFromPattern,
  clientRequestPath,
  defineExtractor,
  getEntry,
  httpPathParams,
  httpRouteMatches,
  httpRouteSegments,
  normalizeHttpMethod,
  splitSegments,
  staticString,
  type SinkFactData,
  type TraceCall,
} from "@groundtruth/sdk";
import type { Token } from "./lexer.js";
import { attrArgs, collectCalls, enclosingFn, inSkipped, parseRust, readPath, splitTopLevel, stringLiteral, strExpr, type CallRef, type RustFile, type StrExpr } from "./parse.js";
import { RUST_FILES } from "./program.js";
import { rustIndex, type RustIndex } from "./resolve.js";

const VERBS = new Set(["get", "post", "put", "delete", "patch", "head", "options", "trace", "connect", "any"]);
const ROUTE_ATTRS = new Set(["get", "post", "put", "delete", "patch", "head", "options", "route"]);

interface RouteData extends Record<string, unknown> {
  method: string;
  path: StrExpr;
  /** Enclosing function index (`rust.file` order), the router function. */
  fn?: number;
  /** Inline prefixes (`nest("/p", Router::new().route(..))`, `web::scope("/p")`), outermost first. */
  prefixes: StrExpr[];
  /** Handler function path, when named. */
  handler?: string[];
  /** Calls of an inline closure handler. */
  closure?: CallRef[];
  framework: string;
}

interface NestData extends Record<string, unknown> {
  fn?: number;
  prefix?: StrExpr;
  /** Router function called (`routes::api()`, or the call bound to a local variable). */
  target: string[];
}

interface MountData extends Record<string, unknown> {
  prefix: StrExpr;
  handlers: string[][];
}

interface ClientData extends Record<string, unknown> {
  method?: string;
  url: StrExpr;
}

function isOpen(token: Token | undefined): boolean {
  return token !== undefined && (token.k === "(" || token.k === "[" || token.k === "{");
}

/** End of the method chain or expression containing `start` (next `,`/`;` or closing delimiter at its level). */
function chainEnd(t: Token[], start: number, limit: number): number {
  let j = start;
  while (j < limit) {
    const tok = t[j] as Token;
    if (isOpen(tok) && tok.end !== undefined) {
      j = tok.end + 1;
      continue;
    }
    if (tok.v === "," || tok.v === ";" || tok.k === ")" || tok.k === "]" || tok.k === "}") return j;
    j++;
  }
  return limit;
}

/** `[start, end)` ranges of the arguments of the call whose `(` is at `open`. */
function argsOf(t: Token[], open: number): Array<[number, number]> {
  return splitTopLevel(t, open + 1, t[open]?.end ?? open);
}

/** The call bound to `let name = <call>` in the function before `before`, if any. */
function letBinding(t: Token[], fnStart: number, before: number, name: string): string[] | undefined {
  for (let j = before - 1; j > fnStart; j--) {
    if (t[j]?.v !== "let") continue;
    let k = j + 1;
    if (t[k]?.v === "mut") k++;
    if (t[k]?.v !== name) continue;
    while (k < before && t[k]?.v !== "=") k++;
    const path = readPath(t, k + 1, before);
    if (path && t[path.next]?.k === "(") return path.segments;
    return undefined;
  }
  return undefined;
}

/** Expression range `[start, end)` of `let name = <expr>;` in the function before `before`, if any. */
function letExpression(t: Token[], fnStart: number, before: number, name: string): [number, number] | undefined {
  for (let j = before - 1; j > fnStart; j--) {
    if (t[j]?.v !== "let") continue;
    let k = j + 1;
    if (t[k]?.v === "mut") k++;
    if (t[k]?.v !== name) continue;
    while (k < before && t[k]?.v !== "=") k++;
    let end = k + 1;
    while (end < before && t[end]?.v !== ";") end = isOpen(t[end]) && t[end]?.end !== undefined ? (t[end]?.end as number) + 1 : end + 1;
    return [k + 1, end];
  }
  return undefined;
}

/** A handler expression: a function path, or an inline closure (its calls). */
function handlerOf(t: Token[], start: number, end: number): { handler?: string[]; closure?: CallRef[] } {
  let s = start;
  while (s < end && (t[s]?.v === "&" || t[s]?.v === "move")) s++;
  if (t[s]?.v === "|" || t[s]?.v === "||" || t[s]?.v === "async") return { closure: collectCalls(t, s, end, 40) };
  const path = readPath(t, s, end);
  if (path && path.next === end) return { handler: path.segments };
  if (path && t[path.next]?.k === "(") {
    // Wrapped handlers such as `handler.with_state(..)` or `make(handler)`: keep the first path.
    return { handler: path.segments };
  }
  return {};
}

/** HTTP declarations and client calls of one file. */
export function httpFacts(file: RustFile): { routes: Array<RouteData & { line: number }>; nests: Array<NestData & { line: number }>; mounts: Array<MountData & { line: number }>; clients: Array<ClientData & { line: number }> } {
  const t = file.tokens;
  const routes: Array<RouteData & { line: number }> = [];
  const nests: Array<NestData & { line: number }> = [];
  const mounts: Array<MountData & { line: number }> = [];
  const clients: Array<ClientData & { line: number }> = [];
  const fnIndex = new Map(file.fns.map((fn, index) => [fn, index]));
  // Prefix scopes: inline nest arguments and actix `scope(...)` chains.
  const scopes: Array<{ start: number; end: number; prefix: StrExpr }> = [];
  for (let i = 0; i < t.length; i++) {
    const tok = t[i] as Token;
    if (tok.k !== "id" || t[i + 1]?.k !== "(") continue;
    if (tok.v === "nest" && t[i - 1]?.v === ".") {
      const args = argsOf(t, i + 1);
      if (args.length < 2) continue;
      const [ts, te] = args[1] as [number, number];
      const prefix = strExpr(t, (args[0] as [number, number])[0], (args[0] as [number, number])[1]);
      scopes.push({ start: ts, end: te, prefix });
      // `let api = Router::new().route(..); router.nest("/api", api)`: the bound router gets the prefix.
      const fn = enclosingFn(file, i);
      if (te - ts === 1 && t[ts]?.k === "id" && fn?.body !== undefined) {
        const bound = letExpression(t, fn.body, i, t[ts]?.v as string);
        if (bound) scopes.push({ start: bound[0], end: bound[1], prefix });
      }
    } else if (tok.v === "scope" && (t[i - 1]?.v === "::" || t[i - 1]?.v === ".")) {
      const args = argsOf(t, i + 1);
      const fn = enclosingFn(file, i);
      const limit = fn?.body !== undefined ? (t[fn.body]?.end ?? t.length) : t.length;
      if (args.length >= 1) scopes.push({ start: i, end: chainEnd(t, (t[i + 1]?.end ?? i) + 1, limit), prefix: strExpr(t, (args[0] as [number, number])[0], (args[0] as [number, number])[1]) });
    }
  }
  const prefixesAt = (index: number, exclude?: number) =>
    scopes
      .filter((scope) => scope.start <= index && index < scope.end && scope.start !== exclude)
      .sort((a, b) => a.start - b.start)
      .map((scope) => scope.prefix);

  for (let i = 0; i < t.length; i++) {
    const tok = t[i] as Token;
    if (tok.k !== "id" || inSkipped(file, i)) continue;
    const open = i + 1;
    if (t[open]?.k !== "(") continue;
    const method = t[i - 1]?.v === ".";
    const fn = enclosingFn(file, i);
    const fnIdx = fn ? fnIndex.get(fn) : undefined;
    const withFn = <T extends Record<string, unknown>>(data: T) => (fnIdx !== undefined ? { ...data, fn: fnIdx } : data);
    if (method && tok.v === "route") {
      const args = argsOf(t, open);
      if (args.length < 2) continue;
      const [ps, pe] = args[0] as [number, number];
      const [rs, re] = args[1] as [number, number];
      const found = methodRouter(t, rs, re);
      if (found.length === 0) continue;
      for (const entry of found) routes.push({ ...withFn({ method: entry.method, path: strExpr(t, ps, pe), prefixes: prefixesAt(i), framework: entry.framework, ...entry.handler }), line: tok.line });
      continue;
    }
    if (method && (tok.v === "route_service" || tok.v === "nest_service")) {
      const args = argsOf(t, open);
      if (args.length < 2) continue;
      const [ps, pe] = args[0] as [number, number];
      routes.push({ ...withFn({ method: "ANY", path: strExpr(t, ps, pe), prefixes: prefixesAt(i), framework: "axum" }), line: tok.line });
      continue;
    }
    if (method && (tok.v === "nest" || tok.v === "merge")) {
      const args = argsOf(t, open);
      const target = tok.v === "nest" ? args[1] : args[0];
      if (!target) continue;
      let segments: string[] | undefined;
      const path = readPath(t, target[0], target[1]);
      if (path && t[path.next]?.k === "(") segments = path.segments;
      else if (path && path.next === target[1] && path.segments.length === 1 && fn?.body !== undefined) segments = letBinding(t, fn.body, i, path.segments[0] as string);
      if (!segments || segments[segments.length - 1] === "new") continue;
      const data: NestData = { target: segments };
      if (tok.v === "nest" && args[0]) data.prefix = strExpr(t, args[0][0], args[0][1]);
      nests.push({ ...withFn(data), line: tok.line });
      continue;
    }
    if (!method && tok.v === "resource" && t[i - 1]?.v === "::") {
      // actix: `web::resource("/p").route(web::get().to(h))` / `.to(h)`.
      const args = argsOf(t, open);
      if (args.length < 1) continue;
      const limit = fn?.body !== undefined ? (t[fn.body]?.end ?? t.length) : t.length;
      const end = chainEnd(t, (t[open]?.end ?? open) + 1, limit);
      const path = strExpr(t, (args[0] as [number, number])[0], (args[0] as [number, number])[1]);
      for (let j = (t[open]?.end ?? open) + 1; j < end; j++) {
        if (t[j]?.v !== "." || t[j + 2]?.k !== "(") continue;
        const name = t[j + 1]?.v;
        if (name === "route") {
          const inner = argsOf(t, j + 2)[0];
          if (inner) for (const entry of methodRouter(t, inner[0], inner[1])) routes.push({ ...withFn({ method: entry.method, path, prefixes: prefixesAt(i, i), framework: "actix-web", ...entry.handler }), line: tok.line });
        } else if (name === "to") {
          const inner = argsOf(t, j + 2)[0];
          if (inner) routes.push({ ...withFn({ method: "ANY", path, prefixes: prefixesAt(i, i), framework: "actix-web", ...handlerOf(t, inner[0], inner[1]) }), line: tok.line });
        }
        j = t[j + 2]?.end ?? j;
      }
      continue;
    }
    if (method && tok.v === "mount") {
      // rocket: `.mount("/base", routes![a, b])`.
      const args = argsOf(t, open);
      if (args.length < 2) continue;
      const [ms, me] = args[1] as [number, number];
      if (t[ms]?.v !== "routes" || t[ms + 1]?.v !== "!" || !isOpen(t[ms + 2])) continue;
      const handlers = splitTopLevel(t, ms + 3, Math.min(me, t[ms + 2]?.end ?? me)).map(([s, e]) => readPath(t, s, e)?.segments).filter((segments): segments is string[] => segments !== undefined);
      mounts.push({ prefix: strExpr(t, (args[0] as [number, number])[0], (args[0] as [number, number])[1]), handlers, line: tok.line });
      continue;
    }
    // Client calls: `(Method::POST, "/v1/x", ..)` and `client.get(url)`.
    const args = argsOf(t, open);
    if (args.length >= 2) {
      const [ms, me] = args[0] as [number, number];
      const path = readPath(t, ms, me);
      const verb = path && path.next === me && path.segments.length >= 2 && path.segments[path.segments.length - 2] === "Method" ? normalizeHttpMethod(path.segments[path.segments.length - 1]) : undefined;
      if (verb) {
        clients.push({ method: verb, url: strExpr(t, (args[1] as [number, number])[0], (args[1] as [number, number])[1]), line: tok.line });
        continue;
      }
    }
    if (method && args.length >= 1 && VERBS.has(tok.v) && tok.v !== "any") {
      const url = strExpr(t, (args[0] as [number, number])[0], (args[0] as [number, number])[1]);
      if ("s" in url || "fmt" in url || "concat" in url) clients.push({ method: tok.v.toUpperCase(), url, line: tok.line });
    }
  }
  // Attribute routes (actix-web, rocket): `#[get("/x")] async fn h()`.
  for (const fn of file.fns) {
    for (const attr of fn.attrs) {
      const name = attr.path.split("::").pop() as string;
      if (!ROUTE_ATTRS.has(name) || attr.group === undefined) continue;
      const args = attrArgs(t, attr);
      const first = args.positional[0];
      const path = first ? stringLiteral(t, first[0], first[1]) : undefined;
      if (path === undefined || !path.startsWith("/")) continue;
      const methods: string[] = [];
      if (name === "route") {
        for (const [s, e] of splitTopLevel(t, attr.group + 1, t[attr.group]?.end ?? attr.group)) if (t[s]?.v === "method") methods.push(stringLiteral(t, s + 2, e) ?? "ANY");
        if (methods.length === 0) methods.push("ANY");
      } else {
        methods.push(name.toUpperCase());
      }
      for (const verb of methods) routes.push({ method: verb, path: { s: path }, prefixes: [], handler: [fn.name], framework: attr.path.includes("rocket") ? "rocket" : "actix-web", line: fn.line });
    }
  }
  return { routes, nests, mounts, clients };
}

/** HTTP methods and handlers of an axum/actix method router (`get(h).post(h2)`, `web::get().to(h)`, `on(MethodFilter::GET, h)`). */
function methodRouter(t: Token[], start: number, end: number): Array<{ method: string; framework: string; handler: { handler?: string[]; closure?: CallRef[] } }> {
  const out: Array<{ method: string; framework: string; handler: { handler?: string[]; closure?: CallRef[] } }> = [];
  for (let j = start; j < end; j++) {
    const tok = t[j] as Token;
    if (tok.k !== "id" || t[j + 1]?.k !== "(") continue;
    const prev = t[j - 1]?.v;
    if (j !== start && prev !== "." && prev !== "::") continue;
    const open = j + 1;
    const close = t[open]?.end ?? open;
    const name = tok.v.replace(/_service$/, "");
    if (VERBS.has(name)) {
      const args = argsOf(t, open);
      let handler: { handler?: string[]; closure?: CallRef[] } = {};
      let framework = "axum";
      if (args[0]) handler = handlerOf(t, args[0][0], args[0][1]);
      else {
        // actix: `web::get().to(handler)`.
        framework = "actix-web";
        if (t[close + 1]?.v === "." && t[close + 2]?.v === "to" && t[close + 3]?.k === "(") {
          const inner = argsOf(t, close + 3)[0];
          if (inner) handler = handlerOf(t, inner[0], inner[1]);
        }
      }
      out.push({ method: name === "any" ? "ANY" : name.toUpperCase(), framework, handler });
      j = close;
    } else if (name === "on") {
      const args = argsOf(t, open);
      const filter = args[0] ? readPath(t, args[0][0], args[0][1])?.segments.pop() : undefined;
      const method = normalizeHttpMethod(filter);
      if (method && args[1]) out.push({ method, framework: "axum", handler: handlerOf(t, args[1][0], args[1][1]) });
      j = close;
    }
  }
  return out;
}

function joinPath(...parts: string[]): string {
  let out = parts.join("/").replace(/\/{2,}/g, "/");
  if (!out.startsWith("/")) out = `/${out}`;
  if (out.length > 1 && out.endsWith("/")) out = out.slice(0, -1);
  return out;
}

/** Route path with unresolved parts as `{param}`; undefined when nothing resolved. */
function routePath(index: RustIndex, expr: StrExpr, path: string, line: number): string | undefined {
  const { value } = index.evalStr(expr, path, line);
  if (value === DYNAMIC_SEGMENT || value === "") return value === "" ? "" : undefined;
  return value.split(DYNAMIC_SEGMENT).join("{param}");
}

interface Route {
  id: Id;
  method: HttpMethod;
  path: string;
  source: SourceRef;
  framework: string;
  handler?: { source: SourceRef; calls: TraceCall[]; name: string };
  segments: string[];
}

/**
 * HTTP routes from axum (`.route("/p", get(h).post(h2))`, `.nest("/prefix", router())`,
 * `.merge(..)`), actix-web (`#[get("/p")]`, `web::resource`, `web::scope`), and rocket
 * (`#[get("/p")]`, `.mount("/base", routes![..])`), with paths built from constants and
 * `format!`, paired with handler functions and with Rust (`(Method::POST, "/p")`,
 * `client.get(url)`) and JS/TS (`fetch`, axios) client calls.
 */
export const rustHttpExtractor = defineExtractor({
  name: "rust-http",
  version: "1",
  description: "axum/actix-web/rocket routes with nested prefixes, handlers, and Rust and JS/TS client calls",
  files: RUST_FILES,
  file(ctx) {
    if (ctx.language !== "rust" || !/\.(route|nest|merge|mount|get|post|put|patch|delete|service)\s*\(|Method::|#\[(get|post|put|delete|patch|route)\s*\(/.test(ctx.text)) return;
    const { routes, nests, mounts, clients } = httpFacts(parseRust(ctx.text));
    for (const { line, ...data } of routes) ctx.emit({ type: "rust.http.route", key: data.method, source: { path: ctx.path, line }, data });
    for (const { line, ...data } of nests) ctx.emit({ type: "rust.http.nest", key: data.target.join("::"), source: { path: ctx.path, line }, data });
    for (const { line, ...data } of mounts) ctx.emit({ type: "rust.http.mount", key: "mount", source: { path: ctx.path, line }, data });
    for (const { line, ...data } of clients) ctx.emit({ type: "rust.http.call", key: data.method ?? "", source: { path: ctx.path, line }, data });
  },
  async link(ctx) {
    const index = await rustIndex(ctx);
    const routeFacts = ctx.facts.query({ type: "rust.http.route" });
    if (routeFacts.length === 0) return;
    // Router functions and the prefixes they are mounted under.
    const fnKey = (path: string, fn: number | undefined) => `${path}#${fn ?? -1}`;
    const incoming = new Map<string, Array<{ from: string; prefix: string }>>();
    for (const fact of ctx.facts.query({ type: "rust.http.nest" })) {
      const data = fact.data as NestData;
      const file = index.files.get(fact.source.path);
      if (!file) continue;
      const caller = data.fn !== undefined ? index.fnsOf(file.path)[data.fn] : undefined;
      const target = index.resolveFn(file, caller?.mod ?? file.mod, data.target, caller?.impl);
      if (!target) continue;
      const targetIdx = index.fnsOf(target.file.path).indexOf(target);
      const prefix = data.prefix ? (routePath(index, data.prefix, fact.source.path, fact.source.line ?? 0) ?? "") : "";
      const key = fnKey(target.file.path, targetIdx);
      let list = incoming.get(key);
      if (!list) incoming.set(key, (list = []));
      list.push({ from: fnKey(fact.source.path, data.fn), prefix });
    }
    for (const fact of ctx.facts.query({ type: "rust.http.mount" })) {
      const data = fact.data as MountData;
      const file = index.files.get(fact.source.path);
      if (!file) continue;
      const prefix = routePath(index, data.prefix, fact.source.path, fact.source.line ?? 0) ?? "";
      for (const handler of data.handlers) {
        const target = index.resolveFn(file, file.mod, handler);
        if (!target) continue;
        const key = fnKey(target.file.path, index.fnsOf(target.file.path).indexOf(target));
        let list = incoming.get(key);
        if (!list) incoming.set(key, (list = []));
        list.push({ from: fnKey(fact.source.path, -2), prefix });
      }
    }
    const mounts = new Map<string, string[]>();
    const mountsOf = (key: string, depth = 0): string[] => {
      const cached = mounts.get(key);
      if (cached) return cached;
      const edges = incoming.get(key);
      if (!edges || depth > 8) return [""];
      mounts.set(key, [""]);
      const out = [...new Set(edges.flatMap((edge) => mountsOf(edge.from, depth + 1).map((base) => `${base}/${edge.prefix}`)))].sort().slice(0, 4);
      mounts.set(key, out);
      return out;
    };

    const routes = new Map<Id, Route>();
    for (const fact of routeFacts) {
      const data = fact.data as RouteData;
      const method = normalizeHttpMethod(data.method);
      if (!method) continue;
      const file = index.files.get(fact.source.path);
      const line = fact.source.line ?? 0;
      const local = routePath(index, data.path, fact.source.path, line);
      if (local === undefined) continue;
      const inline = data.prefixes.map((prefix) => routePath(index, prefix, fact.source.path, line) ?? "{param}");
      // Attribute routes are mounted by their handler function; builder routes by their router function.
      const owner = data.handler && data.fn === undefined && file ? index.fnsOf(file.path).findIndex((fn) => fn.name === data.handler?.[0]) : data.fn;
      for (const base of mountsOf(fnKey(fact.source.path, owner))) {
        const path = joinPath(base, ...inline, local);
        const id = makeEntityId("http-route", method, path);
        if (routes.has(id)) continue;
        const route: Route = { id, method, path, source: fact.source, framework: data.framework, segments: httpRouteSegments(path) };
        if (file && data.handler) {
          const caller = data.fn !== undefined ? index.fnsOf(file.path)[data.fn] : undefined;
          const fn = index.resolveFn(file, caller?.mod ?? file.mod, data.handler, caller?.impl);
          if (fn) route.handler = { source: { path: fn.file.path, line: fn.line, symbol: fn.name }, calls: index.traceFn(fn), name: fn.impl ? `${fn.impl}::${fn.name}` : fn.name };
        } else if (file && data.closure) {
          route.handler = { source: fact.source, calls: index.trace(file.path, data.closure), name: "closure" };
        }
        routes.set(id, route);
      }
    }

    for (const route of [...routes.values()].sort((a, b) => (a.id < b.id ? -1 : 1))) {
      const entity: HttpRouteEntity = { id: route.id, kind: "http-route", name: `${route.method} ${route.path}`, method: route.method, path: route.path, source: route.source, attributes: { framework: route.framework, language: "rust" } };
      const workspace = ctx.workspaceOf(route.source.path);
      if (workspace) entity.workspace = workspace;
      const params = httpPathParams(route.path);
      if (params.length > 0) entity.params = params;
      if (route.handler) entity.attributes = { ...entity.attributes, handler: route.handler.name };
      ctx.addEntity(entity);
      ctx.addLink({ entity: route.id, role: "define", source: route.source });
      if (route.handler) ctx.addLink({ entity: route.id, role: "handle", source: route.handler.source, calls: route.handler.calls });
    }

    // Client calls (Rust and JS/TS) matched to routes by path pattern and method.
    const patterns = [...routes.values()].filter((route) => route.segments.some((segment) => segment !== "*"));
    const specificity = (route: Route) => route.segments.filter((segment) => segment !== "*").length;
    const match = (path: string, method: HttpMethod | undefined, source: SourceRef, fn?: number) => {
      const segments = splitSegments(path);
      const found = patterns.filter((route) => httpRouteMatches(route.segments, segments) && (!method || route.method === method || route.method === "ANY"));
      const best = Math.max(0, ...found.map(specificity));
      for (const route of found.filter((candidate) => specificity(candidate) === best).slice(0, 3)) ctx.addLink({ entity: route.id, role: "call", source, ...(fn !== undefined ? { fn } : {}) });
    };
    for (const fact of ctx.facts.query({ type: "rust.http.call" })) {
      const data = fact.data as ClientData;
      const { value } = index.evalStr(data.url, fact.source.path, fact.source.line ?? 0);
      const path = clientPathFromPattern(value);
      if (path) match(path, normalizeHttpMethod(data.method), fact.source);
    }
    const program = ctx.program;
    if (program) {
      for (const fact of ctx.facts.query({ type: "http.call" })) {
        const data = fact.data as SinkFactData;
        const path = clientRequestPath(program, data.args.path);
        if (!path) continue;
        const options = data.args.options ? program.deref(data.args.options) : undefined;
        const verb = data.callee.split(".").pop() ?? "";
        const declared = normalizeHttpMethod(staticString(getEntry(options, "method"))) ?? (VERBS.has(verb) ? normalizeHttpMethod(verb) : undefined);
        const staticOptions = options === undefined || (options.kind === "literal" && options.undefined) || (options.kind === "object" && !options.partial);
        match(path, declared ?? (data.callee === "global#fetch" && staticOptions ? "GET" : undefined), fact.source, data.fn);
      }
    }
  },
});
