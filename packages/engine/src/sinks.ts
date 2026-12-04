import type { Diagnostic, SourceRef } from "@groundtruth/ir";
import {
  getEntry,
  staticString,
  type Extractor,
  type Fact,
  type Sink,
  type SinkArgRole,
  type SinkFactData,
  type StaticValue,
} from "@groundtruth/sdk";
import { compileSinkPattern, externalMatches, globalMatches, nameMatches, splitCallee, type CompiledSinkPattern } from "@groundtruth/sdk";
import { canonicalName, type CanonicalCallee, type Program } from "./program.js";
import type { CallRec, ModuleSummary } from "./summary.js";

/** Maximum number of wrapper hops followed from a registered sink. */
export const MAX_WRAPPER_HOPS = 2;

const KEY_ROLES: readonly SinkArgRole[] = ["name", "path", "method", "command"];

interface ArgSlot {
  role: SinkArgRole;
  index: number;
  /** Property path inside the argument (object options). */
  path: string[];
}

export interface RegisteredSink {
  extractor: string;
  sink: Sink;
  pattern: CompiledSinkPattern;
  slots: ArgSlot[];
  keyRole?: SinkArgRole;
}

interface DerivedSink {
  base: RegisteredSink;
  /** Canonical name of the wrapper function (`module#name`). */
  target: string;
  slots: ArgSlot[];
  /** Index of the options-object argument whose other properties become `extra`. */
  optionsIndex?: number;
  via: string[];
  hops: number;
}

export function registerSinks(extractors: readonly Extractor[]): RegisteredSink[] {
  const out: RegisteredSink[] = [];
  for (const extractor of extractors) {
    for (const sink of extractor.sinks ?? []) {
      if (sink.match === "member") continue;
      const slots = (sink.args ?? []).map((arg) => ({ role: arg.role, index: arg.index, path: arg.property ? arg.property.split(".") : [] }));
      const keyRole = sink.key ?? KEY_ROLES.find((role) => slots.some((slot) => slot.role === role));
      out.push({ extractor: extractor.name, sink, pattern: compileSinkPattern(sink), slots, ...(keyRole ? { keyRole } : {}) });
    }
  }
  return out;
}

export interface MemberSink {
  extractor: string;
  sink: Sink;
  path: string[];
  modules: readonly string[] | null;
}

export function registerMemberSinks(extractors: readonly Extractor[]): MemberSink[] {
  const out: MemberSink[] = [];
  for (const extractor of extractors) {
    for (const sink of extractor.sinks ?? []) {
      if (sink.match !== "member") continue;
      const modules = sink.module === undefined ? null : typeof sink.module === "string" ? [sink.module] : [...sink.module];
      out.push({ extractor: extractor.name, sink, path: splitCallee(sink.callee), modules });
    }
  }
  return out;
}

export interface SinkMatchResult {
  facts: Fact[];
  diagnostics: Diagnostic[];
  /** Wrapper functions promoted to derived sinks (for reporting). */
  derived: Array<{ target: string; sink: string; hops: number }>;
}

/**
 * Matches every recorded call against registered sinks (by import, global,
 * or receiver name), then follows wrappers: when a sink's key slot receives a
 * parameter of a module-level function — directly, or through a builder in the
 * same module that returns `{ key: param.key }` — that function becomes a
 * derived sink whose call sites emit facts with statically resolved keys.
 */
export function matchSinks(program: Program, sinks: readonly RegisteredSink[], memberSinks: readonly MemberSink[]): SinkMatchResult {
  const facts: Fact[] = [];
  const diagnostics: Diagnostic[] = [];
  const derivedOut: SinkMatchResult["derived"] = [];

  // Canonical callee of every call, computed once.
  const calls: Array<{ module: string; rec: CallRec; callee: CanonicalCallee; name: string }> = [];
  for (const [module, rec] of program.rawCalls()) {
    const callee = program.canonical(program.evalSym(module, rec.c));
    calls.push({ module, rec, callee, name: canonicalName(callee) });
  }

  const byLast = new Map<string, RegisteredSink[]>();
  const wildcard: RegisteredSink[] = [];
  for (const sink of sinks) {
    const last = sink.pattern.callee[sink.pattern.callee.length - 1] as string;
    if (last === "*" || last === "**") wildcard.push(sink);
    else {
      let list = byLast.get(last);
      if (!list) byLast.set(last, (list = []));
      list.push(sink);
    }
  }

  const derived = new Map<string, DerivedSink[]>();
  const derivedSeen = new Set<string>();

  const emit = (
    base: RegisteredSink,
    module: string,
    rec: CallRec,
    args: Partial<Record<SinkArgRole, StaticValue>>,
    calleeName: string,
    extra: Record<string, StaticValue> | undefined,
    via: string[] | undefined,
    byName: boolean,
  ): void => {
    const keyValue = base.keyRole ? args[base.keyRole] : undefined;
    const key = staticString(keyValue) ?? "";
    const source: SourceRef = { path: module, line: rec.l, column: rec.col };
    const data: SinkFactData = { sink: `${base.extractor}/${base.sink.id}`, callee: calleeName, args };
    if (extra && Object.keys(extra).length > 0) data.extra = extra;
    if (via && via.length > 0) data.via = via;
    if (base.keyRole && key === "") data.unresolved = true;
    if (rec.f >= 0) data.fn = rec.f;
    if (byName) data.byName = true;
    const workspace = program.workspaceOf(module);
    facts.push({
      type: base.sink.fact,
      key,
      extractor: base.extractor,
      source,
      ...(workspace ? { workspace } : {}),
      data: data as unknown as Record<string, unknown>,
    });
  };

  const evalArgs = (module: string, rec: CallRec, slots: readonly ArgSlot[]) => {
    const args: Partial<Record<SinkArgRole, StaticValue>> = {};
    const evaluated = new Map<number, StaticValue>();
    const arg = (index: number): StaticValue => {
      let value = evaluated.get(index);
      if (!value) {
        const sym = rec.a[index];
        value = sym ? program.evalSym(module, sym) : { kind: "literal", value: null, undefined: true };
        evaluated.set(index, value);
      }
      return value;
    };
    for (const slot of slots) {
      let value = arg(slot.index);
      for (const step of slot.path) value = program.member(program.deref(value), step);
      args[slot.role] = value;
    }
    return { args, arg };
  };

  /** Tries to promote the function owning a parameter-derived key into a derived sink. */
  const promote = (
    base: RegisteredSink,
    module: string,
    slots: readonly ArgSlot[],
    args: Partial<Record<SinkArgRole, StaticValue>>,
    via: string[],
    hops: number,
  ): boolean => {
    if (hops >= MAX_WRAPPER_HOPS || base.sink.follow === false || !base.keyRole) return false;
    const key = args[base.keyRole];
    if (key?.kind !== "param") return false;
    const summary = program.summary(module) as ModuleSummary;
    const fnRec = summary.fns[key.fn];
    if (!fnRec) return false;

    const newSlots: ArgSlot[] = [];
    for (const slot of slots) {
      const value = args[slot.role];
      if (value?.kind === "param" && value.fn === key.fn) newSlots.push({ role: slot.role, index: value.index, path: [...value.path] });
    }
    const targets: Array<{ target: string; slots: ArgSlot[]; optionsIndex?: number }> = [];
    // A direct wrapper is a module-level binding whose value is this very function.
    const binding = fnRec.n ? summary.decls.find(([name]) => name === fnRec.n)?.[1] : undefined;
    if (fnRec.n && fnRec.p === -1 && binding?.v?.t === "fn" && binding.v.f === key.fn) {
      const optionsIndex = key.path.length > 0 ? key.index : undefined;
      targets.push({ target: `${module}#${fnRec.n}`, slots: newSlots, ...(optionsIndex !== undefined ? { optionsIndex } : {}) });
    } else if (key.path.length > 0) {
      // Builder pattern: a module-level function in the same module returns
      // `{ [key.path[0]]: param.x }`, producing the object this function destructures.
      const property = key.path[0] as string;
      summary.fns.forEach((candidate, index) => {
        if (index === key.fn || !candidate.n || candidate.p !== -1) return;
        const candidateBinding = summary.decls.find(([name]) => name === candidate.n)?.[1];
        if (candidateBinding?.v?.t !== "fn" || candidateBinding.v.f !== index) return;
        const returned = program.returns(program.functionValue(module, index));
        for (const option of returned.kind === "alt" ? returned.options : [returned]) {
          const forwarded = getEntry(option, property);
          if (forwarded?.kind !== "param" || forwarded.fn !== index) continue;
          const builderSlots: ArgSlot[] = [];
          for (const slot of newSlots) {
            const prop = slot.path[0];
            const value = prop === undefined ? undefined : getEntry(option, prop);
            if (value?.kind === "param" && value.fn === index) builderSlots.push({ role: slot.role, index: value.index, path: [...value.path] });
          }
          targets.push({ target: `${module}#${candidate.n}`, slots: builderSlots, optionsIndex: forwarded.index });
          break;
        }
      });
    }
    let promoted = false;
    for (const target of targets) {
      const id = `${target.target}\0${base.extractor}/${base.sink.id}`;
      if (derivedSeen.has(id)) {
        promoted = true;
        continue;
      }
      derivedSeen.add(id);
      const entry: DerivedSink = { base, target: target.target, slots: target.slots, via: [target.target, ...via], hops: hops + 1 };
      if (target.optionsIndex !== undefined) entry.optionsIndex = target.optionsIndex;
      let list = derived.get(target.target);
      if (!list) derived.set(target.target, (list = []));
      list.push(entry);
      derivedOut.push({ target: target.target, sink: `${base.extractor}/${base.sink.id}`, hops: hops + 1 });
      promoted = true;
    }
    return promoted;
  };

  // Pass 1: registered sinks.
  for (const call of calls) {
    const { callee } = call;
    const last = callee.kind === "local" ? (callee.path[callee.path.length - 1] ?? callee.name) : callee.path[callee.path.length - 1];
    const candidates = last === undefined ? wildcard : [...(byLast.get(last) ?? []), ...wildcard];
    for (const sink of candidates) {
      let matched = false;
      let byName = false;
      if (callee.kind === "external") matched = externalMatches(sink.pattern, callee.module, callee.path);
      else if (callee.kind === "global") matched = globalMatches(sink.pattern, callee.path) || nameMatches(sink.pattern, callee.path);
      else if (callee.kind === "unresolved") byName = matched = nameMatches(sink.pattern, callee.path);
      if (!matched) continue;
      const { args } = evalArgs(call.module, call.rec, sink.slots);
      if (promote(sink, call.module, sink.slots, args, [], 0)) continue;
      emit(sink, call.module, call.rec, args, call.name, undefined, undefined, byName);
    }
  }

  // Passes 2..: derived (wrapper) sinks, one hop at a time.
  for (let hop = 1; hop <= MAX_WRAPPER_HOPS; hop++) {
    const current = new Map<string, DerivedSink[]>();
    for (const [target, list] of derived) {
      const filtered = list.filter((entry) => entry.hops === hop);
      if (filtered.length > 0) current.set(target, filtered);
    }
    if (current.size === 0) break;
    for (const call of calls) {
      if (call.callee.kind !== "local" || call.callee.path.length > 0) continue;
      const entries = current.get(`${call.callee.module}#${call.callee.name}`);
      if (!entries) continue;
      for (const entry of entries) {
        const { args, arg } = evalArgs(call.module, call.rec, entry.slots);
        if (promote(entry.base, call.module, entry.slots, args, entry.via, entry.hops)) continue;
        let extra: Record<string, StaticValue> | undefined;
        if (entry.optionsIndex !== undefined) {
          const options = program.deref(arg(entry.optionsIndex));
          if (options.kind === "object") {
            const used = new Set(entry.slots.filter((slot) => slot.index === entry.optionsIndex).map((slot) => slot.path[0]));
            extra = {};
            for (const item of options.entries) if (!used.has(item.key) && !item.key.startsWith("[")) extra[item.key] = item.value;
          }
        }
        emit(entry.base, call.module, call.rec, args, call.name, extra, entry.via, false);
      }
    }
  }

  // Member sinks (e.g. `process.env.X`, `import.meta.env.X`).
  if (memberSinks.length > 0) {
    for (const module of program.modules) {
      const summary = program.summary(module) as ModuleSummary;
      for (const read of summary.reads) {
        const value = program.evalSym(module, read.s);
        const callee = program.canonical(value);
        if (callee.kind !== "global" && callee.kind !== "external") continue;
        for (const sink of memberSinks) {
          let rest: string[] | undefined;
          if (callee.kind === "global" && sink.modules === null) rest = prefixRest(sink.path, callee.path);
          else if (callee.kind === "external" && sink.modules?.includes(callee.module)) rest = prefixRest(sink.path, callee.path);
          if (!rest || rest.length !== 1) continue;
          const key = rest[0] === "[?]" ? "" : (rest[0] as string);
          const data: Record<string, unknown> = { sink: `${sink.extractor}/${sink.sink.id}`, callee: canonicalName(callee), args: {} };
          if (key === "") data["unresolved"] = true;
          if (read.d) data["default"] = program.evalSym(module, read.d);
          if (read.f >= 0) data["fn"] = read.f;
          const workspace = program.workspaceOf(module);
          facts.push({
            type: sink.sink.fact,
            key,
            extractor: sink.extractor,
            source: { path: module, line: read.l, column: read.col },
            ...(workspace ? { workspace } : {}),
            data,
          });
        }
      }
    }
  }

  return { facts, diagnostics, derived: derivedOut.sort((a, b) => (a.target < b.target ? -1 : a.target > b.target ? 1 : 0)) };
}

function prefixRest(prefix: readonly string[], path: readonly string[]): string[] | undefined {
  if (path.length < prefix.length) return undefined;
  for (let i = 0; i < prefix.length; i++) if (prefix[i] !== path[i]) return undefined;
  return path.slice(prefix.length);
}
