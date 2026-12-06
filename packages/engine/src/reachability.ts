import type { Id, RefEntity } from "@everdoc/ir";
import type { CallSite, EntityLink, StaticValue } from "@everdoc/sdk";
import type { Program } from "./program.js";

/** Protocol family of a request-handler link, with Effect transports distinguished when known. */
export type HandlerKind = "http" | "rpc" | "ipc" | "effect-rpc" | "effect-http-api" | "other";

/** Link input accepted by reachability analysis. Engine-resolved links already carry `kind`. */
export type ReachabilityLink = EntityLink & {
  kind?: RefEntity["kind"];
  transport?: string;
  framework?: string;
  extractor?: string;
};

/** Stable key of a function in the analyzed program. */
export function reachabilityKey(module: string, fn: number): string {
  return `${module}\0${fn}`;
}

export interface HandlerReachabilityEntry {
  module: string;
  fn: number;
  /** Handler links whose bodies can reach this function. */
  handlers: ReachabilityLink[];
  /** Entity IDs of those handlers, sorted in code-point order. */
  entities: Id[];
  /** Protocol families of those handlers, sorted in code-point order. */
  kinds: HandlerKind[];
  /** Reachable from module startup code. */
  startup: boolean;
  /** Reachable from at least one request handler. */
  request: boolean;
  /** Reachable from startup code and from no request handler. */
  startupOnly: boolean;
}

interface Origin {
  link: ReachabilityLink;
  entity: Id;
  kind: HandlerKind;
}

interface FnTarget {
  module: string;
  fn: number;
}

/**
 * Computes the static call graph reachable from HTTP/RPC/IPC handler implementations
 * and, independently, from module startup code. The traversal intentionally mirrors
 * the flow tracer: local functions are followed through imports, aliases, and the
 * Effect service-implementation convention; dynamic receivers are not guessed.
 *
 * The returned map is sorted by function key in code-point order, and every nested
 * list is explicitly sorted, so equal programs produce byte-identical results.
 */
export function computeHandlerReachability(program: Program, links: readonly ReachabilityLink[]): Map<string, HandlerReachabilityEntry> {
  const handlerOrigins = new Map<string, Origin[]>();
  const startupKeys = new Set<string>();

  const seeds: Array<{ target: FnTarget; origin: Origin }> = [];
  links.forEach((link) => {
    if (!link.handler || (link.role !== "handle" && link.role !== "define")) return;
    const target = findFunction(program, link.handler);
    if (!target) return;
    seeds.push({
      target,
      origin: { link, entity: link.entity, kind: handlerKind(program, link) },
    });
  });
  seeds.sort((a, b) => compareOrigins(a.origin, b.origin) || compareTargets(a.target, b.target));

  for (const seed of seeds) {
    const seen = new Set<string>();
    visit(program, seed.target.module, seed.target.fn, (module, fn) => {
      const key = reachabilityKey(module, fn);
      if (!seen.add(key)) return false;
      let list = handlerOrigins.get(key);
      if (!list) handlerOrigins.set(key, (list = []));
      if (!list.some((origin) => sameOrigin(origin, seed.origin))) list.push(seed.origin);
      return true;
    });
  }

  const startupSeeds: FnTarget[] = [];
  for (const [module, rec] of program.rawCalls()) {
    if (rec.f >= 0) continue;
    startupSeeds.push(...callTargets(program, program.callSite(module, rec)));
  }
  startupSeeds.sort(compareTargets);
  const startupSeen = new Set<string>();
  for (const seed of startupSeeds) {
    visit(program, seed.module, seed.fn, (module, fn) => {
      const key = reachabilityKey(module, fn);
      if (!startupSeen.add(key)) return false;
      startupKeys.add(key);
      return true;
    });
  }

  const keys = [...new Set([...handlerOrigins.keys(), ...startupKeys])].sort(compareText);
  const out = new Map<string, HandlerReachabilityEntry>();
  for (const key of keys) {
    const [module, fnText] = key.split("\0");
    const fn = Number(fnText);
    const origins = [...(handlerOrigins.get(key) ?? [])].sort(compareOrigins);
    const handlers: ReachabilityLink[] = [];
    for (const origin of origins) if (!handlers.includes(origin.link)) handlers.push(origin.link);
    const entities = [...new Set(origins.map((origin) => origin.entity))].sort(compareText);
    const kinds = [...new Set(origins.map((origin) => origin.kind))].sort(compareText);
    const startup = startupKeys.has(key);
    const request = handlers.length > 0;
    out.set(key, {
      module: module ?? "",
      fn,
      handlers,
      entities,
      kinds,
      startup,
      request,
      startupOnly: startup && !request,
    });
  }
  return out;
}

function visit(program: Program, module: string, fn: number, enter: (module: string, fn: number) => boolean): void {
  if (!enter(module, fn)) return;
  const calls = program.functionCalls(module, fn, true);
  for (const call of calls) {
    const targets = callTargets(program, call).sort(compareTargets);
    for (const target of targets) visit(program, target.module, target.fn, enter);
  }
}

/** Resolves the local function targets of a call using the same rules as the flow tracer. */
function callTargets(program: Program, call: CallSite): FnTarget[] {
  const callee = program.canonical(call.callee);
  if (callee.kind !== "local") return [];
  let value = program.deref(call.callee);
  if (value.kind !== "function" && callee.path.length === 0) value = program.evaluate(callee.module, callee.name);
  if (value.kind !== "function" && callee.path.length === 1) {
    const impl = program.serviceImplementation(callee.module, callee.name);
    const method = impl?.kind === "object" ? impl.entries.find((entry) => entry.key === callee.path[0])?.value : undefined;
    const fn = findFunction(program, method);
    if (fn) value = program.functionValue(fn.module, fn.fn);
  }
  return value.kind === "function" ? [{ module: value.module, fn: value.fn }] : [];
}

/** Finds the implementation function inside a handler value (`fn`, wrappers, nested calls). */
function findFunction(program: Program, value: StaticValue | undefined, depth = 0): FnTarget | undefined {
  if (!value || depth > 4) return undefined;
  const resolved = program.deref(value);
  switch (resolved.kind) {
    case "function":
      return { module: resolved.module, fn: resolved.fn };
    case "call": {
      for (const arg of [...resolved.args].reverse()) {
        const found = findFunction(program, arg, depth + 1);
        if (found) return found;
      }
      return resolved.callee.kind === "call" ? findFunction(program, resolved.callee, depth + 1) : undefined;
    }
    case "alt":
      for (const option of resolved.options) {
        const found = findFunction(program, option, depth + 1);
        if (found) return found;
      }
      return undefined;
    default:
      return undefined;
  }
}

function handlerKind(program: Program, link: ReachabilityLink): HandlerKind {
  const entity = link.entity;
  const kind = link.kind ?? (entity.startsWith("http-route:") ? "http-route" : entity.startsWith("rpc:") ? "rpc" : entity.startsWith("ipc-channel:") ? "ipc-channel" : undefined);
  if (kind === "ipc-channel") return "ipc";
  if (kind !== "http-route" && kind !== "rpc") return "other";
  const meta = `${link.transport ?? ""}\n${link.framework ?? ""}\n${link.extractor ?? ""}`.toLowerCase();
  const effect = meta.includes("effect") || handlerUsesEffectApi(program, link.handler);
  if (kind === "http-route") return effect ? "effect-http-api" : "http";
  return effect ? "effect-rpc" : "rpc";
}

function handlerUsesEffectApi(program: Program, value: StaticValue | undefined, depth = 0): boolean {
  if (!value || depth > 6) return false;
  const resolved = program.deref(value);
  if (resolved.kind === "external") return resolved.module === "effect" || resolved.module.startsWith("effect/") || resolved.module.startsWith("@effect/");
  if (resolved.kind === "call") return handlerUsesEffectApi(program, resolved.callee, depth + 1) || resolved.args.some((arg) => handlerUsesEffectApi(program, arg, depth + 1));
  if (resolved.kind === "member") return handlerUsesEffectApi(program, resolved.object, depth + 1);
  if (resolved.kind === "object") return resolved.entries.some((entry) => handlerUsesEffectApi(program, entry.value, depth + 1));
  if (resolved.kind === "array") return resolved.items.some((item) => handlerUsesEffectApi(program, item, depth + 1));
  if (resolved.kind === "alt") return resolved.options.some((option) => handlerUsesEffectApi(program, option, depth + 1));
  return false;
}

function sameOrigin(a: Origin, b: Origin): boolean {
  return a.entity === b.entity && a.kind === b.kind && a.link.role === b.link.role && a.link.source.path === b.link.source.path && (a.link.source.line ?? 0) === (b.link.source.line ?? 0) && (a.link.source.column ?? 0) === (b.link.source.column ?? 0);
}

function compareOrigins(a: Origin, b: Origin): number {
  return compareText(a.entity, b.entity) || compareText(a.link.source.path, b.link.source.path) || (a.link.source.line ?? 0) - (b.link.source.line ?? 0) || (a.link.source.column ?? 0) - (b.link.source.column ?? 0) || compareText(a.link.role, b.link.role) || compareText(a.kind, b.kind);
}

function compareTargets(a: FnTarget, b: FnTarget): number {
  return compareText(a.module, b.module) || a.fn - b.fn;
}

/** Code-point ascending comparison (not locale-dependent, not UTF-16 surrogate order). */
function compareText(a: string, b: string): number {
  const aa = [...a];
  const bb = [...b];
  const length = Math.min(aa.length, bb.length);
  for (let index = 0; index < length; index++) {
    const ac = aa[index]?.codePointAt(0) ?? 0;
    const bc = bb[index]?.codePointAt(0) ?? 0;
    if (ac !== bc) return ac - bc;
  }
  return aa.length - bb.length;
}
