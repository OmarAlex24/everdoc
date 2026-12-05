import { makeEntityId, type EdgeKind, type Flow, type FlowStep, type Id, type RefEntity, type Runtime, type SourceRef, type Workspace } from "@groundtruth/ir";
import type { ResolvedConfig, StaticValue } from "@groundtruth/sdk";
import type { BuiltGraph, ResolvedLink } from "./graph.js";
import { PROTOCOL_EDGE } from "./graph.js";
import type { Program } from "./program.js";

/** Entity kinds whose entities seed flows. */
export const FLOW_SEED_KINDS: ReadonlySet<RefEntity["kind"]> = new Set(["cli-command", "rpc", "http-route", "ipc-channel", "mcp-tool"]);

const MAX_STEPS = 12;
const MAX_TRACE_DEPTH = 3;
const MAX_CALLS_PER_FUNCTION = 40;

export interface FlowLink extends ResolvedLink {
  handler?: StaticValue;
}

export interface FlowInput {
  config: ResolvedConfig;
  entities: readonly RefEntity[];
  links: readonly FlowLink[];
  graph: BuiltGraph;
  program?: Program;
  workspaceOf(path: string): Workspace | undefined;
  nodeRuntime(node: Id): Runtime | undefined;
}

/** Boundary call sites (calls that are themselves entity links), by `path:line`. */
type BoundaryIndex = Map<string, FlowLink[]>;

/**
 * Traces end-to-end flows from boundary entities: caller → protocol hop →
 * paired handler → downstream calls into other modules/workspaces and further
 * boundary hops. Same-module helper calls are folded into `collapsed`;
 * calls through dynamic receivers make the flow `partial`.
 */
export function traceFlows(input: FlowInput): Flow[] {
  const { graph, program } = input;
  const linksByEntity = new Map<Id, FlowLink[]>();
  const boundaries: BoundaryIndex = new Map();
  for (const link of input.links) {
    let list = linksByEntity.get(link.entity);
    if (!list) linksByEntity.set(link.entity, (list = []));
    list.push(link);
    if (link.role === "call" || link.role === "spawn") {
      const key = `${link.source.path}:${link.source.line ?? 0}`;
      let at = boundaries.get(key);
      if (!at) boundaries.set(key, (at = []));
      at.push(link);
    }
  }
  const entityById = new Map(input.entities.map((entity) => [entity.id, entity]));
  const pins = new Set(input.config.flows.pin);

  const flows: Flow[] = [];
  for (const entity of input.entities) {
    if (!FLOW_SEED_KINDS.has(entity.kind)) continue;
    const links = linksByEntity.get(entity.id) ?? [];
    const handlers = links.filter((link) => link.role === "handle");
    const defines = links.filter((link) => link.role === "define");
    const handler = handlers[0] ?? (entity.kind === "cli-command" || entity.kind === "mcp-tool" || entity.kind === "http-route" ? defines.find((link) => link.handler) ?? defines[0] : undefined);
    const callers = links.filter((link) => link.role === "call");
    if (!handler && callers.length === 0) continue;

    const steps: FlowStep[] = [];
    let partial = false;
    const flowId = makeEntityId("flow", entity.id);
    const via: EdgeKind = PROTOCOL_EDGE[entity.kind] ?? "calls";
    const nodeOf = (path: string): Id | undefined => graph.moduleNodeOf(path) ?? input.workspaceOf(path)?.id;
    const push = (step: Omit<FlowStep, "id">) => {
      if (steps.length >= MAX_STEPS) return;
      const last = steps[steps.length - 1];
      if (last && last.from === step.from && last.to === step.to && last.via === step.via && last.entity === step.entity) return;
      steps.push({ id: makeEntityId("step", flowId, steps.length + 1), ...step });
    };

    const handlerNode = handler ? nodeOf(handler.source.path) : undefined;
    // 1. Caller → handler across the protocol.
    const caller = pickCaller(callers, handler, input.workspaceOf);
    if (caller && handlerNode) {
      const from = nodeOf(caller.source.path);
      if (from) {
        push({
          title: `${input.workspaceOf(caller.source.path)?.name ?? caller.source.path} → ${entity.name}`,
          from,
          to: handlerNode,
          via,
          entity: entity.id,
          async: via !== "calls",
          source: caller.source,
        });
      }
    } else if (handlerNode && (entity.kind === "mcp-tool" || entity.kind === "http-route") && callers.length === 0) {
      push({
        title: `${entity.kind === "mcp-tool" ? "MCP client" : "HTTP client"} → ${entity.name}`,
        from: graph.externalNode(entity.kind === "mcp-tool" ? "mcp-client" : "http-client"),
        to: handlerNode,
        via,
        entity: entity.id,
        async: true,
        source: entity.source,
      });
    } else if (handlerNode && entity.kind === "cli-command") {
      push({ title: `user runs ${entity.name}`, from: graph.externalNode("user"), to: handlerNode, via: "calls", entity: entity.id, source: entity.source });
    } else if (!handlerNode) {
      partial = true;
    }

    // 2. Handler body: downstream hops.
    if (handler && handlerNode && handler.calls) {
      // Pre-traced by the extractor (languages the engine does not evaluate): calls in source order
      // with their nesting depth below the handler.
      const fromAt: Id[] = [handlerNode];
      for (const call of handler.calls) {
        if (steps.length >= MAX_STEPS) break;
        const depth = Math.max(0, Math.min(call.depth ?? 0, fromAt.length - 1));
        const fromNode = fromAt[depth] as Id;
        fromAt.length = depth + 1;
        const boundary = boundaries.get(`${call.source.path}:${call.source.line ?? 0}`)?.find((link) => link.entity !== entity.id);
        if (boundary) {
          const target = boundaryTarget(boundary, entityById, linksByEntity, graph, nodeOf);
          const boundaryEntity = entityById.get(boundary.entity);
          if (target && boundaryEntity) {
            push({
              title: `${boundary.role === "spawn" ? "spawns" : "calls"} ${boundaryEntity.name}`,
              from: fromNode,
              to: target,
              via: PROTOCOL_EDGE[boundaryEntity.kind] ?? "calls",
              entity: boundaryEntity.id,
              async: true,
              source: call.source,
            });
          }
          fromAt.push(fromNode);
          continue;
        }
        const targetNode = call.target ? nodeOf(call.target.path) : undefined;
        if (!targetNode) {
          fromAt.push(fromNode);
          continue;
        }
        if (targetNode === fromNode) {
          const last = steps[steps.length - 1];
          if (last && call.target) (last.collapsed ??= []).push(call.target);
        } else {
          push({ title: `calls ${call.name ?? call.target?.symbol ?? "function"}`, from: fromNode, to: targetNode, via: "calls", source: call.source });
        }
        fromAt.push(targetNode);
      }
    } else if (handler && handlerNode && program) {
      const fn = findFunction(program, handler.handler);
      if (!fn) {
        partial = true;
      } else {
        const visited = new Set<string>();
        const trace = (module: string, index: number, fromNode: Id, depth: number): void => {
          const key = `${module}\0${index}`;
          if (visited.has(key) || depth > MAX_TRACE_DEPTH || steps.length >= MAX_STEPS) return;
          visited.add(key);
          const calls = program.functionCalls(module, index, true).slice(0, MAX_CALLS_PER_FUNCTION);
          for (const call of calls) {
            if (steps.length >= MAX_STEPS) return;
            const boundary = boundaries.get(`${call.source.path}:${call.source.line ?? 0}`)?.find((link) => link.entity !== entity.id);
            if (boundary) {
              const target = boundaryTarget(boundary, entityById, linksByEntity, graph, nodeOf);
              const boundaryEntity = entityById.get(boundary.entity);
              if (target && boundaryEntity) {
                push({
                  title: `${boundary.role === "spawn" ? "spawns" : "calls"} ${boundaryEntity.name}`,
                  from: fromNode,
                  to: target,
                  via: PROTOCOL_EDGE[boundaryEntity.kind] ?? "calls",
                  entity: boundaryEntity.id,
                  async: true,
                  source: call.source,
                });
              }
              continue;
            }
            const callee = program.canonical(call.callee);
            if (callee.kind === "local") {
              let value = program.deref(call.callee);
              if (value.kind !== "function" && callee.path.length === 0) value = program.evaluate(callee.module, callee.name);
              if (value.kind !== "function" && callee.path.length === 1) {
                // Service method: `Service.method(...)` dispatched to its `Service.of({ method })` implementation.
                const impl = program.serviceImplementation(callee.module, callee.name);
                const method = impl?.kind === "object" ? impl.entries.find((entry) => entry.key === callee.path[0])?.value : undefined;
                const fn = findFunction(program, method);
                if (fn) value = program.functionValue(fn.module, fn.fn);
                else if (impl === undefined) partial = true;
              }
              if (value.kind !== "function") continue;
              const targetNode = nodeOf(value.module);
              if (!targetNode) continue;
              if (targetNode === fromNode) {
                const last = steps[steps.length - 1];
                if (last && value.source) (last.collapsed ??= []).push(value.source);
                trace(value.module, value.fn, fromNode, depth + 1);
              } else {
                push({
                  title: `calls ${value.name ?? callee.name}`,
                  from: fromNode,
                  to: targetNode,
                  via: "calls",
                  source: call.source,
                });
                trace(value.module, value.fn, targetNode, depth + 1);
              }
            } else if (callee.kind === "unresolved" && callee.path.length >= 2 && callee.path[0] !== "?") {
              // Method call on a dynamically provided service: cannot be resolved statically.
              partial = true;
            }
          }
        };
        trace(fn.module, fn.fn, handlerNode, 0);
      }
    } else if (handler && !program) {
      partial = true;
    }

    if (steps.length === 0) continue;
    if (partial) {
      const last = steps[steps.length - 1] as FlowStep;
      last.unresolved = true;
    }
    for (const step of steps) step.collapsed?.sort(compareRefs);

    const workspacesCrossed = new Set<string>();
    let crossings = 0;
    for (const step of steps) {
      const fromWs = graph.workspaceOfNode(step.from);
      const toWs = graph.workspaceOfNode(step.to);
      if (step.via !== "calls" || fromWs !== toWs) crossings++;
      if (fromWs) workspacesCrossed.add(fromWs);
      if (toWs) workspacesCrossed.add(toWs);
    }
    const runtimes = new Set<string>();
    for (const step of steps) {
      for (const node of [step.from, step.to]) {
        const runtime = input.nodeRuntime(node);
        if (runtime) runtimes.add(runtime);
      }
    }
    const usage = Math.max(1, callers.length + (entity.usages?.length ?? 0));
    const score = Math.max(1, crossings) * usage * Math.max(1, runtimes.size);
    const pinned = pins.has(entity.id) || pins.has(entity.name);
    flows.push({
      id: flowId,
      title: entity.name,
      summary: `${steps.length} step${steps.length === 1 ? "" : "s"} across ${workspacesCrossed.size} workspace${workspacesCrossed.size === 1 ? "" : "s"}`,
      trigger: { kind: entity.kind, label: entity.name, entity: entity.id },
      steps,
      pinned,
      score,
      completeness: partial ? "partial" : "complete",
    });
  }

  const ranked = [...flows].sort((a, b) => (b.score ?? 0) - (a.score ?? 0) || (a.id < b.id ? -1 : 1));
  const key = new Set(ranked.filter((flow) => !flow.pinned).slice(0, input.config.flows.maxKeyFlows).map((flow) => flow.id));
  for (const flow of flows) if (flow.pinned || key.has(flow.id)) flow.tags = ["key"];
  return ranked.sort((a, b) => Number(b.pinned) - Number(a.pinned) || Number(!!b.tags) - Number(!!a.tags) || (b.score ?? 0) - (a.score ?? 0) || (a.id < b.id ? -1 : 1));
}

function pickCaller(callers: readonly FlowLink[], handler: FlowLink | undefined, workspaceOf: FlowInput["workspaceOf"]): FlowLink | undefined {
  if (callers.length === 0) return undefined;
  const handlerWs = handler ? workspaceOf(handler.source.path)?.id : undefined;
  return callers.find((link) => workspaceOf(link.source.path)?.id !== handlerWs) ?? callers[0];
}

function boundaryTarget(
  link: FlowLink,
  entities: ReadonlyMap<Id, RefEntity>,
  linksByEntity: ReadonlyMap<Id, FlowLink[]>,
  graph: BuiltGraph,
  nodeOf: (path: string) => Id | undefined,
): Id | undefined {
  const entity = entities.get(link.entity);
  if (!entity) return undefined;
  if (link.role === "spawn") return graph.externalNode(link.target ?? entity.name);
  const handler = (linksByEntity.get(entity.id) ?? []).find((other) => other.role === "handle") ??
    (linksByEntity.get(entity.id) ?? []).find((other) => other.role === "define");
  return handler ? nodeOf(handler.source.path) : undefined;
}

/** Finds the implementation function inside a handler value (`fn`, `Effect.fn(...)(fn)`, wrappers). */
function findFunction(program: Program, value: StaticValue | undefined, depth = 0): { module: string; fn: number } | undefined {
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

function compareRefs(a: SourceRef, b: SourceRef): number {
  return a.path < b.path ? -1 : a.path > b.path ? 1 : (a.line ?? 0) - (b.line ?? 0);
}
