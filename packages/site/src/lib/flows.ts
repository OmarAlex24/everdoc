import { formatTypeShape, type Flow, type FlowStep, type RefEntity, type TypeShape } from "@groundtruth/ir";
import { isKeyFlow, rankFlows } from "@groundtruth/llms";
import type { ChannelContext } from "./context.js";
import { edgeProtocol, entityProtocol, type DiffMark } from "./protocol.js";
import type { FlowListItem, SequenceLifeline, SequenceModel, SequenceStep, StepKind } from "./types.js";

const SIGNATURE = { maxDepth: 2, maxItems: 8, maxLength: 220 } as const;

function stepKind(step: FlowStep, entity: RefEntity | undefined): StepKind {
  if (step.unresolved) return "unresolved";
  switch (step.via) {
    case "rpc":
      return entity?.kind === "rpc" && entity.stream ? "stream" : "request";
    case "http":
    case "ipc":
    case "mcp":
      return "request";
    case "emits":
    case "subscribes":
      return "emit";
    case "spawns":
      return "spawn";
    default:
      return "call";
  }
}

/** Compact signature of an entity's main shapes, e.g. `input → output`. */
export function entitySignature(entity: RefEntity): string | undefined {
  const fmt = (shape: TypeShape | undefined) => (shape ? formatTypeShape(shape, SIGNATURE) : undefined);
  switch (entity.kind) {
    case "rpc":
    case "mcp-tool": {
      const input = fmt(entity.input);
      const output = fmt(entity.output);
      return input || output ? `(${input ?? ""}) → ${output ?? "void"}` : undefined;
    }
    case "http-route":
      return `${entity.method} ${entity.path}${entity.body ? ` body ${fmt(entity.body)}` : ""}${entity.response ? ` → ${fmt(entity.response)}` : ""}`;
    case "ipc-channel":
      return `${entity.channel}${entity.payload ? ` (${fmt(entity.payload)})` : ""}${entity.response ? ` → ${fmt(entity.response)}` : ""}`;
    case "cli-command":
      return [...entity.command, ...entity.flags.slice(0, 6).map((flag) => `--${flag.name}`)].join(" ");
    case "schema":
      return fmt(entity.shape);
    case "external-process":
      return [entity.command, ...(entity.args ?? [])].join(" ");
    case "event":
      return entity.payload ? fmt(entity.payload) : entity.channel;
    default:
      return undefined;
  }
}

/** The serializable sequence-diagram model of a flow for the `FlowSequenceViewer` island. */
export function buildSequence(ctx: ChannelContext, flow: Flow): SequenceModel {
  const lifelines: SequenceLifeline[] = [];
  const index = new Map<string, number>();
  const lane = (id: string): number => {
    const hit = index.get(id);
    if (hit !== undefined) return hit;
    const node = ctx.nodes.get(id);
    const workspace = node?.workspace ? ctx.workspaces.get(node.workspace) : node?.kind === "workspace" ? ctx.workspaces.get(id) : undefined;
    const short = workspace?.name.replace(/^@[^/]+\//, "");
    const label = node?.kind === "module" && short && !node.label.startsWith(workspace?.name ?? "\0") ? node.label : (node?.label ?? id.replace(/^[a-z-]+:/, ""));
    const sub = node?.kind === "module" ? [short, node.runtime].filter(Boolean).join(" · ") : [node?.role, node?.runtime].filter(Boolean).join(" · ");
    const href = ctx.workspaceHref(workspace?.id);
    lifelines.push({ id, label, ...(sub ? { sub } : {}), ...(href ? { href } : {}) });
    index.set(id, lifelines.length - 1);
    return lifelines.length - 1;
  };
  const steps: SequenceStep[] = flow.steps.map((step) => {
    const from = lane(step.from);
    const to = lane(step.to);
    const entity = step.entity ? ctx.entities.get(step.entity) : undefined;
    const protocol = step.via ? edgeProtocol(step.via) : entity ? (entityProtocol(entity.kind) ?? "import") : "import";
    const out: SequenceStep = { id: step.id, from, to, title: step.title, kind: stepKind(step, entity), protocol, async: !!step.async, unresolved: !!step.unresolved, hops: [] };
    if (step.via) out.via = step.via;
    if (step.description) out.description = step.description;
    if (step.source) {
      const range = step.source.line !== undefined ? `L${step.source.line}${step.source.endLine && step.source.endLine > step.source.line ? `–L${step.source.endLine}` : ""}` : undefined;
      const href = ctx.permalink(step.source);
      out.source = { label: `${step.source.path}${step.source.line !== undefined ? `:${step.source.line}` : ""}`, path: step.source.path, ...(range ? { range } : {}), ...(href ? { href } : {}) };
    }
    if (entity) {
      const href = ctx.entityHref(entity.id);
      const signature = entitySignature(entity);
      out.entity = { id: entity.id, name: entity.name, kind: entity.kind, ...(href ? { href } : {}), ...(signature ? { signature } : {}) };
    }
    if (step.payload) out.payload = formatTypeShape(step.payload, SIGNATURE);
    out.hops = (step.collapsed ?? []).map((ref) => {
      const href = ctx.permalink(ref);
      return { label: `${ref.path}${ref.line !== undefined ? `:${ref.line}${ref.endLine && ref.endLine > ref.line ? `–${ref.endLine}` : ""}` : ""}`, ...(href ? { href } : {}) };
    });
    return out;
  });
  const triggerHref = ctx.entityHref(flow.trigger.entity);
  return {
    id: flow.id,
    slug: ctx.plan.flows.get(flow.id) ?? flow.id,
    title: flow.title,
    ...(flow.summary ? { summary: flow.summary } : {}),
    trigger: { kind: flow.trigger.kind, label: flow.trigger.label, ...(triggerHref ? { href: triggerHref } : {}) },
    ...(flow.completeness ? { completeness: flow.completeness } : {}),
    key: isKeyFlow(flow),
    ...(flow.score !== undefined ? { score: flow.score } : {}),
    commit: ctx.snapshot.meta.commit,
    lifelines,
    steps,
  };
}

/** Ranked list items for the flows explorer (key flows first). */
export function flowList(ctx: ChannelContext): FlowListItem[] {
  const diff = ctx.headDiff;
  const added = new Set(diff?.flows.added ?? []);
  const modified = new Set(diff?.flows.modified ?? []);
  return rankFlows(ctx.snapshot.flows).map((flow) => {
    const mark: DiffMark | undefined = added.has(flow.id) ? "added" : modified.has(flow.id) ? "changed" : undefined;
    const first = flow.steps[0];
    return {
      id: flow.id,
      slug: ctx.plan.flows.get(flow.id) ?? flow.id,
      title: flow.title,
      triggerKind: flow.trigger.kind,
      triggerLabel: flow.trigger.label,
      steps: flow.steps.length,
      ...(flow.completeness ? { completeness: flow.completeness } : {}),
      ...(flow.score !== undefined ? { score: flow.score } : {}),
      key: isKeyFlow(flow),
      ...(ctx.plan.flowPages.has(flow.id) ? { href: ctx.flowHref(flow.id) } : {}),
      protocol: entityProtocol(flow.trigger.kind) ?? edgeProtocol(first?.via),
      ...(mark ? { diff: mark } : {}),
    };
  });
}
