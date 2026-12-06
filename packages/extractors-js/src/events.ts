import { posix } from "node:path";
import { makeEntityId, type EventEntity, type ExternalProcessEntity, type SourceRef, type SpawnMethod } from "@everdoc/ir";
import { defineExtractor, staticPattern, staticString, type ProgramView, type StaticValue } from "@everdoc/sdk";
import { EFFECT_MODULES, sinkData } from "./util.js";

const EMITTER_MODULES = ["events", "node:events", "eventemitter3", "mitt", "emittery", "tiny-emitter"];
const CHILD_PROCESS = ["child_process", "node:child_process"];
const EFFECT_PROCESS = ["@effect/platform", "effect/process", "effect/unstable/process", "effect/platform"];

/** Name of an event hub value: module-level declaration name, or `file:name` for locals. */
function hubName(value: StaticValue | undefined, source: SourceRef): string | undefined {
  if (!value) return undefined;
  if (value.kind === "ref") return value.name;
  if (value.kind === "member") {
    const object = hubName(value.object, source);
    return object ? `${object}.${value.property}` : value.property;
  }
  if ((value.kind === "unknown" || value.kind === "param") && value.name && value.name !== "?" && value.name !== "this") {
    return `${posix.basename(source.path).replace(/\.[^.]+$/, "")}:${value.name}`;
  }
  return undefined;
}

/** First token of a command (`/usr/bin/git` → `git`); `undefined` when dynamic. */
function commandName(program: ProgramView, value: StaticValue | undefined): string | undefined {
  if (!value) return undefined;
  const resolved = program.deref(value);
  if (resolved.kind === "array") return commandName(program, resolved.items[0]);
  const text = resolved.kind === "literal" ? staticString(resolved) : resolved.kind === "template" ? staticPattern(resolved, () => "\u0000") : undefined;
  if (!text) return undefined;
  const token = text.trim().split(/\s+/)[0] ?? "";
  if (token === "" || token.includes("\u0000")) return undefined;
  const base = posix.basename(token.replace(/\\/g, "/"));
  return /^[\w.+-]+$/.test(base) ? base : undefined;
}

function literalArgs(program: ProgramView, value: StaticValue | undefined): string[] | undefined {
  if (!value) return undefined;
  const resolved = program.deref(value);
  if (resolved.kind !== "array") return undefined;
  const out: string[] = [];
  for (const item of resolved.items.slice(0, 6)) {
    const text = staticString(item);
    if (text === undefined) break;
    out.push(text);
  }
  return out.length > 0 ? out : undefined;
}

function spawnMethod(callee: string): SpawnMethod {
  const last = callee.split(/[.#]/).pop() ?? "";
  if (/^fork/.test(last)) return "fork";
  if (/^execFile/.test(last)) return "execFile";
  if (/^exec/.test(last) && !/execa/.test(callee)) return "exec";
  if (/spawn/i.test(last)) return "spawn";
  return "other";
}

/**
 * Events (`EventEmitter`/`mitt` literal events, Effect `PubSub` hubs,
 * `CustomEvent`/`BroadcastChannel` names) and spawned external processes
 * (`child_process`, `execa`, `cross-spawn`, `Bun.spawn`, Effect `Command`/`ChildProcess`).
 */
export const eventsExtractor = defineExtractor({
  name: "events",
  version: "1",
  description: "Event emitters/hubs and spawned external processes",
  sinks: [
    { id: "emit", module: EMITTER_MODULES, callee: "**.emit", fact: "event.emit", args: [{ index: 0, role: "name" }], follow: false, matchByName: false },
    ...["on", "once", "addListener"].map((method) => ({ id: `on-${method}`, module: EMITTER_MODULES, callee: `**.${method}`, fact: "event.subscribe", args: [{ index: 0, role: "name" as const }], follow: false, matchByName: false })),
    { id: "pubsub-publish", module: [...EFFECT_MODULES], callee: "PubSub.publish", fact: "event.hub-emit", args: [{ index: 0, role: "payload" }], follow: false, matchByName: false },
    { id: "pubsub-publish-all", module: [...EFFECT_MODULES], callee: "PubSub.publishAll", fact: "event.hub-emit", args: [{ index: 0, role: "payload" }], follow: false, matchByName: false },
    { id: "pubsub-subscribe", module: [...EFFECT_MODULES], callee: "PubSub.subscribe", fact: "event.hub-subscribe", args: [{ index: 0, role: "payload" }], follow: false, matchByName: false },
    { id: "custom-event", callee: "CustomEvent", fact: "event.emit", args: [{ index: 0, role: "name" }], follow: false },
    { id: "broadcast-channel", callee: "BroadcastChannel", fact: "event.channel", args: [{ index: 0, role: "name" }], follow: false },
    ...["spawn", "spawnSync", "exec", "execSync", "execFile", "execFileSync", "fork"].map((fn) => ({ id: `cp-${fn}`, module: CHILD_PROCESS, callee: fn, fact: "process.spawn", args: [{ index: 0, role: "command" as const }, { index: 1, role: "args" as const }, { index: 2, role: "options" as const }], follow: true })),
    ...["execa", "execaSync", "execaCommand", "execaCommandSync", "execaNode", "$"].map((fn) => ({ id: `execa-${fn.replace("$", "dollar")}`, module: "execa", callee: fn, fact: "process.spawn", args: [{ index: 0, role: "command" as const }, { index: 1, role: "args" as const }], follow: true })),
    { id: "cross-spawn", module: "cross-spawn", callee: "default", fact: "process.spawn", args: [{ index: 0, role: "command" }, { index: 1, role: "args" }] },
    { id: "bun-spawn", callee: "Bun.spawn", fact: "process.spawn", args: [{ index: 0, role: "command" }] },
    { id: "bun-spawn-sync", callee: "Bun.spawnSync", fact: "process.spawn", args: [{ index: 0, role: "command" }] },
    { id: "effect-command", module: EFFECT_PROCESS, callee: "Command.make", fact: "process.spawn", args: [{ index: 0, role: "command" }, { index: 1, role: "args" }], matchByName: false },
    { id: "effect-child-process", module: EFFECT_PROCESS, callee: "ChildProcess.make", fact: "process.spawn", args: [{ index: 0, role: "command" }, { index: 1, role: "args" }], matchByName: false },
  ],
  link(ctx) {
    const program = ctx.program;
    interface EventInfo {
      name: string;
      channel: string;
      source: SourceRef;
      workspace?: string;
      emitters: SourceRef[];
      subscribers: SourceRef[];
    }
    const events = new Map<string, EventInfo>();
    const record = (name: string, channel: string, source: SourceRef, workspace: string | undefined, role: "emit" | "subscribe" | "define") => {
      const id = makeEntityId("event", name);
      let info = events.get(id);
      if (!info) events.set(id, (info = { name, channel, source, emitters: [], subscribers: [], ...(workspace ? { workspace } : {}) }));
      if (role === "emit") info.emitters.push(source);
      if (role === "subscribe") info.subscribers.push(source);
      if (role === "emit" || role === "define") {
        if (role === "define" || info.emitters.length === 1) {
          info.source = source;
          if (workspace) info.workspace = workspace;
        }
      }
      ctx.addLink({ entity: id, role: role === "define" ? "define" : role, source });
    };
    for (const fact of ctx.facts.query({ type: "event.emit" })) if (fact.key) record(fact.key, sinkData(fact).callee.includes("CustomEvent") ? "dom" : "emitter", fact.source, fact.workspace, "emit");
    for (const fact of ctx.facts.query({ type: "event.channel" })) if (fact.key) record(fact.key, "broadcast-channel", fact.source, fact.workspace, "define");
    const emitted = new Set([...events.values()].map((info) => info.name));
    for (const fact of ctx.facts.query({ type: "event.subscribe" })) if (fact.key && emitted.has(fact.key)) record(fact.key, "emitter", fact.source, fact.workspace, "subscribe");
    for (const fact of ctx.facts.query({ type: "event.hub-emit" })) {
      const name = hubName(sinkData(fact).args.payload, fact.source);
      if (name) record(name, "pubsub", fact.source, fact.workspace, "emit");
    }
    const hubs = new Set([...events.values()].filter((info) => info.channel === "pubsub").map((info) => info.name));
    for (const fact of ctx.facts.query({ type: "event.hub-subscribe" })) {
      const name = hubName(sinkData(fact).args.payload, fact.source);
      if (name && hubs.has(name)) record(name, "pubsub", fact.source, fact.workspace, "subscribe");
    }
    for (const [id, info] of [...events.entries()].sort(([a], [b]) => (a < b ? -1 : 1))) {
      const entity: EventEntity = { id, kind: "event", name: info.name, channel: info.channel, source: info.source };
      if (info.workspace) entity.workspace = info.workspace;
      const sort = (refs: SourceRef[]) => [...new Map(refs.map((ref) => [`${ref.path}:${ref.line}`, ref])).values()].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : (a.line ?? 0) - (b.line ?? 0))).slice(0, 50);
      if (info.emitters.length > 0) entity.emitters = sort(info.emitters);
      if (info.subscribers.length > 0) entity.subscribers = sort(info.subscribers);
      ctx.addEntity(entity);
    }

    if (!program) return;
    const processes = new Map<string, { command: string; source: SourceRef; workspace?: string; via: SpawnMethod; args?: string[] }>();
    for (const fact of ctx.facts.query({ type: "process.spawn" })) {
      const data = sinkData(fact);
      const command = commandName(program, data.args.command ?? (data.args.command === undefined ? undefined : undefined));
      if (!command) continue;
      const id = makeEntityId("external-process", command);
      if (!processes.has(id)) {
        const args = literalArgs(program, data.args.args) ?? literalArgs(program, data.args.command)?.slice(1);
        processes.set(id, { command, source: fact.source, via: spawnMethod(data.callee), ...(fact.workspace ? { workspace: fact.workspace } : {}), ...(args && args.length > 0 ? { args } : {}) });
      }
      ctx.addLink({ entity: id, role: "spawn", source: fact.source, ...(data.fn !== undefined ? { fn: data.fn } : {}) });
    }
    for (const [id, info] of [...processes.entries()].sort(([a], [b]) => (a < b ? -1 : 1))) {
      const entity: ExternalProcessEntity = { id, kind: "external-process", name: info.command, command: info.command, source: info.source, via: info.via };
      if (info.workspace) entity.workspace = info.workspace;
      if (info.args) entity.args = info.args;
      ctx.addEntity(entity);
    }
  },
});
