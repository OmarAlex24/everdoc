import { makeEntityId, type Id, type RpcEntity, type SourceRef, type TypeShape } from "@groundtruth/ir";
import { defineExtractor, getEntry, staticString, type LinkCtx, type ProgramView, type StaticValue } from "@groundtruth/sdk";
import { shapeContext } from "./schemas.js";
import { namespaceOf, sinkData, text, toShape } from "./util.js";

const EFFECT_RPC = ["@effect/rpc", "effect/rpc", "effect/unstable/rpc"];
const TRPC = ["@trpc/server"];

interface RpcInfo {
  method: string;
  source: SourceRef;
  workspace?: Id;
  transport: string;
  stream?: boolean;
  input?: TypeShape;
  output?: TypeShape;
  error?: TypeShape;
  description?: string;
}

function isFunctionish(program: ProgramView, value: StaticValue | undefined, depth = 0): boolean {
  if (!value || depth > 4) return false;
  const resolved = program.deref(value);
  if (resolved.kind === "function") return true;
  if (resolved.kind === "call") return resolved.args.some((arg) => isFunctionish(program, arg, depth + 1)) || isFunctionish(program, resolved.callee, depth + 1);
  return false;
}

/** Walks a tRPC procedure chain: `.input(x).output(y).query(fn)`. */
function trpcProcedure(program: ProgramView, value: StaticValue): { kind: string; input?: StaticValue; output?: StaticValue; handler?: StaticValue } | undefined {
  let current = program.deref(value);
  const out: { kind: string; input?: StaticValue; output?: StaticValue; handler?: StaticValue } = { kind: "" };
  for (let guard = 0; guard < 32 && current.kind === "call" && current.callee.kind === "member"; guard++) {
    const method = current.callee.property;
    if ((method === "query" || method === "mutation" || method === "subscription") && !out.kind) {
      out.kind = method;
      if (current.args[0]) out.handler = current.args[0];
    } else if (method === "input" && !out.input && current.args[0]) out.input = current.args[0];
    else if (method === "output" && !out.output && current.args[0]) out.output = current.args[0];
    current = program.deref(current.callee.object);
  }
  return out.kind ? out : undefined;
}

function collectTrpc(ctx: LinkCtx, program: ProgramView, rpcs: Map<string, RpcInfo>): void {
  const shapes = shapeContext(program);
  const seen = new Set<string>();
  const walk = (routerValue: StaticValue | undefined, prefix: string, depth: number) => {
    if (!routerValue || depth > 6) return;
    const resolved = program.deref(routerValue);
    const definition = resolved.kind === "call" ? program.deref(resolved.args[0] ?? { kind: "unknown" }) : resolved;
    if (definition.kind !== "object") return;
    for (const item of definition.entries) {
      if (item.key.startsWith("[")) continue;
      const method = prefix ? `${prefix}.${item.key}` : item.key;
      const procedure = trpcProcedure(program, item.value);
      if (procedure) {
        if (seen.has(method)) continue;
        seen.add(method);
        const source = (program.deref(item.value).kind === "call" ? (program.deref(item.value) as { source?: SourceRef }).source : undefined) ?? (resolved.kind === "call" ? resolved.source : undefined);
        if (!source) continue;
        const info: RpcInfo = { method, source, transport: "trpc" };
        const ws = ctx.workspaceOf(source.path);
        if (ws) info.workspace = ws;
        if (procedure.kind === "subscription") info.stream = true;
        if (procedure.input) info.input = toShape(shapes, procedure.input);
        if (procedure.output) info.output = toShape(shapes, procedure.output);
        rpcs.set(method, info);
        if (procedure.handler) ctx.addLink({ entity: makeEntityId("rpc", method), role: "handle", source, handler: procedure.handler });
      } else {
        walk(item.value, method, depth + 1);
      }
    }
  };
  for (const fact of ctx.facts.query({ type: "rpc.trpc.router" })) {
    const data = sinkData(fact);
    walk({ kind: "call", callee: { kind: "unknown" }, args: [data.args.options ?? { kind: "unknown" }], source: fact.source }, "", 0);
  }
}

/**
 * RPC methods from `@effect/rpc` (`Rpc.make`, `RpcGroup` handler maps),
 * method-registry objects with computed-key handler maps (`[METHODS.x]: handler`),
 * and tRPC routers; client call sites are paired by the resolved method key.
 */
export const rpcExtractor = defineExtractor({
  name: "rpc",
  version: "1",
  description: "RPC contracts, handlers, and callers paired by method key",
  sinks: [
    { id: "effect-rpc", module: EFFECT_RPC, callee: "Rpc.make", fact: "rpc.effect.define", entity: "rpc", args: [{ index: 0, role: "name" }, { index: 1, role: "options" }] },
    { id: "effect-group-of", module: EFFECT_RPC, callee: "RpcGroup.make.**.of", fact: "rpc.effect.handlers", args: [{ index: 0, role: "handler" }], follow: false, matchByName: false },
    { id: "effect-group-layer", module: EFFECT_RPC, callee: "RpcGroup.make.**.toLayer", fact: "rpc.effect.handlers", args: [{ index: 0, role: "handler" }], follow: false, matchByName: false },
    { id: "effect-group-handlers", module: EFFECT_RPC, callee: "RpcGroup.make.**.toHandlers", fact: "rpc.effect.handlers", args: [{ index: 0, role: "handler" }], follow: false, matchByName: false },
    { id: "trpc-router", module: TRPC, callee: "**.router", fact: "rpc.trpc.router", args: [{ index: 0, role: "options" }], follow: false, matchByName: false },
    { id: "trpc-create-router", module: TRPC, callee: "**.createTRPCRouter", fact: "rpc.trpc.router", args: [{ index: 0, role: "options" }], follow: false, matchByName: false },
  ],
  link(ctx) {
    const program = ctx.program;
    if (!program) return;
    const shapes = shapeContext(program);
    const rpcs = new Map<string, RpcInfo>();
    const definitionSites = new Set<string>();

    for (const fact of ctx.facts.query({ type: "rpc.effect.define" })) {
      if (!fact.key) continue;
      const data = sinkData(fact);
      const options = program.deref(data.args.options ?? { kind: "unknown" });
      const info: RpcInfo = { method: fact.key, source: fact.source, transport: "effect-rpc" };
      if (fact.workspace) info.workspace = fact.workspace;
      const payload = getEntry(options, "payload");
      const success = getEntry(options, "success");
      const error = getEntry(options, "error");
      if (payload) info.input = toShape(shapes, payload);
      if (success) info.output = toShape(shapes, success);
      if (error) info.error = toShape(shapes, error);
      const stream = getEntry(options, "stream");
      if (stream?.kind === "literal" && stream.value === true) info.stream = true;
      const description = text(getEntry(options, "description"));
      if (description) info.description = description;
      if (!rpcs.has(fact.key)) rpcs.set(fact.key, info);
      definitionSites.add(`${fact.source.path}:${fact.source.line}`);
    }

    if (ctx.facts.has("rpc.trpc.router")) collectTrpc(ctx, program, rpcs);

    // Handler maps: `Group.of({ method: handler })` and computed `[REGISTRY.x]: handler` entries.
    const handlerSites = new Set<string>();
    const handle = (method: string, source: SourceRef, handler: StaticValue) => {
      const key = `${method}\0${source.path}:${source.line}`;
      if (handlerSites.has(key)) return;
      handlerSites.add(key);
      ctx.addLink({ entity: makeEntityId("rpc", method), role: "handle", source, handler });
    };
    for (const fact of ctx.facts.query({ type: "rpc.effect.handlers" })) {
      const handlers = program.deref(sinkData(fact).args.handler ?? { kind: "unknown" });
      if (handlers.kind !== "object") continue;
      for (const item of handlers.entries) {
        if (item.key.startsWith("[") || !rpcs.has(item.key)) continue;
        handle(item.key, fact.source, item.value);
      }
    }
    const registryHandlers = new Map<string, Array<{ source: SourceRef; handler: StaticValue; registry: string }>>();
    for (const entry of program.computedEntries()) {
      const key = staticString(entry.key);
      if (!key || !isFunctionish(program, entry.value)) continue;
      if (rpcs.has(key)) {
        handle(key, entry.source, entry.value);
        continue;
      }
      // Method registries: `[METHODS.x]` where METHODS is a constant map of method names.
      const registry = /^([A-Za-z_$][\w$]*)\./.exec(entry.keyText)?.[1];
      if (!registry || !/^[A-Z][A-Z0-9_]*$/.test(registry)) continue;
      let list = registryHandlers.get(key);
      if (!list) registryHandlers.set(key, (list = []));
      list.push({ source: entry.source, handler: entry.value, registry });
    }
    // Registries used for at least two handler keys define RPC methods on their own.
    const registryUse = new Map<string, number>();
    for (const list of registryHandlers.values()) for (const item of list) registryUse.set(item.registry, (registryUse.get(item.registry) ?? 0) + 1);
    for (const [method, list] of [...registryHandlers.entries()].sort(([a], [b]) => (a < b ? -1 : 1))) {
      const viable = list.filter((item) => (registryUse.get(item.registry) ?? 0) >= 2);
      if (viable.length === 0) continue;
      if (!rpcs.has(method)) {
        const first = viable[0] as (typeof viable)[number];
        const info: RpcInfo = { method, source: first.source, transport: "registry" };
        const ws = ctx.workspaceOf(first.source.path);
        if (ws) info.workspace = ws;
        rpcs.set(method, info);
      }
      for (const item of viable) handle(method, item.source, item.handler);
    }

    // Callers: references to method keys outside definitions and handler maps.
    const callSites = new Set<string>();
    for (const ref of program.references()) {
      if (ref.context === "computed-key" || ref.context === "other") continue;
      const method = staticString(ref.value);
      if (!method || !rpcs.has(method)) continue;
      if (definitionSites.has(`${ref.source.path}:${ref.source.line}`)) continue;
      if (ref.calleeName && /(^|[#.])(Rpc\.make|make)$/.test(ref.calleeName) && /rpc/i.test(ref.calleeName)) continue;
      const key = `${method}\0${ref.source.path}:${ref.source.line}`;
      if (callSites.has(key)) continue;
      callSites.add(key);
      ctx.addLink({ entity: makeEntityId("rpc", method), role: "call", source: ref.source, ...(ref.fn !== undefined ? { fn: ref.fn } : {}) });
    }

    for (const info of [...rpcs.values()].sort((a, b) => (a.method < b.method ? -1 : 1))) {
      const id = makeEntityId("rpc", info.method);
      const entity: RpcEntity = { id, kind: "rpc", name: info.method, method: info.method, source: info.source, transport: info.transport };
      const namespace = namespaceOf(info.method);
      if (namespace) entity.namespace = namespace;
      if (info.workspace) entity.workspace = info.workspace;
      if (info.stream) entity.stream = true;
      if (info.input) entity.input = info.input;
      if (info.output) entity.output = info.output;
      if (info.error) entity.error = info.error;
      if (info.description) entity.description = info.description;
      ctx.addEntity(entity);
      ctx.addLink({ entity: id, role: "define", source: info.source });
    }
  },
});
