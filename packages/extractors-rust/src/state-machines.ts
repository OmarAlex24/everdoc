import { computeFindingId, type Id, type SourceRef } from "@everdoc/ir";
import { defineExtractor } from "@everdoc/sdk";
import type { Token } from "./lexer.js";
import { armArrow, armBody, enclosingFn, inSkipped, parseRust, readPath, type EnumItem, type RustFile } from "./parse.js";

/**
 * Deterministic extraction of implicit state machines from Rust enums and
 * `match` arms. A transition is emitted only when an arm for one variant of an
 * enum statically constructs another variant of that same enum.
 */

export interface RustStateMachineSourceFile {
  /** Repository-relative POSIX path. */
  path: string;
  text: string;
  workspace?: Id;
}

export type RustStateMachineSourceFiles = readonly RustStateMachineSourceFile[] | Record<string, string>;

export interface StateMachineTransition {
  from: string;
  to: string;
  event?: string;
  source: SourceRef;
}

export interface NonExhaustiveSwitch {
  source: SourceRef;
  handledStates: string[];
  missingStates: string[];
}

/** Structural twin of the JS/TS extraction result, so one audit can consume both languages. */
export interface ImplicitStateMachine {
  id: string;
  name: string;
  states: string[];
  stateSources: Record<string, SourceRef | undefined>;
  initialStates: string[];
  transitions: StateMachineTransition[];
  unreachableStates: string[];
  nonExhaustiveSwitches: NonExhaustiveSwitch[];
  source: SourceRef;
  workspace?: Id;
}

interface Candidate {
  key: string;
  name: string;
  states: string[];
  stateSet: Set<string>;
  stateSources: Map<string, SourceRef>;
  source: SourceRef;
  workspace?: Id;
  initial: Map<string, SourceRef>;
  transitions: StateMachineTransition[];
}

interface ParsedInput {
  input: RustStateMachineSourceFile;
  file: RustFile;
}

interface VariantUse {
  variant: string;
  source: SourceRef;
}

function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function uniqueSorted(values: Iterable<string>): string[] {
  return [...new Set(values)].sort(compare);
}

function idPart(text: string): string {
  return text.replace(/%/g, "%25").replace(/:/g, "%3A");
}

function machineId(name: string, path: string): string {
  return `state-machine:${idPart(name)}:${idPart(path)}`;
}

function normalizeFiles(input: RustStateMachineSourceFiles): RustStateMachineSourceFile[] {
  if (Array.isArray(input)) return [...(input as readonly RustStateMachineSourceFile[])].sort((a, b) => compare(a.path, b.path));
  return Object.keys(input as Record<string, string>)
    .sort(compare)
    .map((path) => ({ path, text: (input as Record<string, string>)[path] as string }));
}

function isUpperCamel(name: string): boolean {
  const code = name.charCodeAt(0);
  return code >= 65 && code <= 90;
}

function source(path: string, line: number, symbol?: string): SourceRef {
  return { path, line, ...(symbol ? { symbol } : {}) };
}

const LIFECYCLE_NAME = /(?:State|Status|Phase|Stage|Lifecycle|Mode)s?$/;

function collectCandidates(parsed: readonly ParsedInput[]): Candidate[] {
  const out: Candidate[] = [];
  for (const item of parsed) {
    for (const declaration of item.file.items) {
      if (declaration.kind !== "enum" || declaration.variants.length < 3) continue;
      if (!LIFECYCLE_NAME.test(declaration.name)) continue;
      addEnum(item, declaration, out);
    }
  }
  return out.sort((a, b) => compare(a.key, b.key));
}

function addEnum(item: ParsedInput, declaration: EnumItem, out: Candidate[]): void {
  const path = item.input.path;
  const module = declaration.mod.length > 0 ? `${declaration.mod.join("::")}::` : "";
  const candidate: Candidate = {
    key: `${path}#${module}${declaration.name}`,
    name: declaration.name,
    states: [],
    stateSet: new Set(),
    stateSources: new Map(),
    source: source(path, declaration.line, declaration.name),
    ...(item.input.workspace ? { workspace: item.input.workspace } : {}),
    initial: new Map(),
    transitions: [],
  };
  for (const variant of declaration.variants) {
    candidate.stateSet.add(variant.name);
    candidate.stateSources.set(variant.name, source(path, variant.line, variant.name));
    if (variant.attrs.some((attr) => attr.path === "default" || attr.path.endsWith("::default"))) candidate.initial.set(variant.name, source(path, variant.line, variant.name));
  }
  candidate.states = [...candidate.stateSet].sort(compare);
  out.push(candidate);
}

function pickCandidate(candidates: readonly Candidate[], path: string): Candidate | undefined {
  if (candidates.length === 0) return undefined;
  const local = candidates.filter((candidate) => candidate.source.path === path);
  const pool = local.length > 0 ? local : [...candidates];
  return pool.length === 1 ? pool[0] : undefined;
}

function candidatesNamed(candidates: readonly Candidate[], name: string): Candidate[] {
  return candidates.filter((candidate) => candidate.name === name);
}

function candidatesWithVariant(candidates: readonly Candidate[], variant: string): Candidate[] {
  return candidates.filter((candidate) => candidate.stateSet.has(variant));
}

/**
 * Reads a variant at `index`. Qualified forms (`Enum::Variant`, `Self::Variant`,
 * `crate::x::Enum::Variant`) are preferred; bare variants are accepted when the
 * variant name belongs to exactly one visible enum candidate.
 */
function variantAt(
  t: readonly Token[],
  index: number,
  end: number,
  candidates: readonly Candidate[],
  path: string,
  implName?: string,
): { candidate: Candidate; variant: string; next: number; qualified: boolean } | undefined {
  const tok = t[index];
  if (!tok || tok.k !== "id") return undefined;
  const prev = t[index - 1];
  if (prev?.v === "::" || prev?.v === "." || prev?.v === "fn") return undefined;
  const read = readPath(t as Token[], index, end);
  if (read && read.segments.length >= 2) {
    const variant = read.segments[read.segments.length - 1] as string;
    let owner = read.segments[read.segments.length - 2] as string;
    if (owner === "Self") owner = implName ?? owner;
    if (!isUpperCamel(variant)) return undefined;
    const candidate = pickCandidate(candidatesNamed(candidates, owner).filter((item) => item.stateSet.has(variant)), path);
    return candidate ? { candidate, variant, next: read.next, qualified: true } : undefined;
  }
  if (!isUpperCamel(tok.v)) return undefined;
  const candidate = pickCandidate(candidatesWithVariant(candidates, tok.v), path);
  return candidate ? { candidate, variant: tok.v, next: index + 1, qualified: false } : undefined;
}

/** Top-level `=>` tokens inside a match body (nested brace bodies are hidden). */
function topLevelArrows(t: readonly Token[], start: number, end: number): number[] {
  const out: number[] = [];
  let braces = 0;
  for (let index = start; index < end; index++) {
    const tok = t[index] as Token;
    if (tok.k === "{") braces++;
    else if (tok.k === "}") braces = Math.max(0, braces - 1);
    else if (tok.v === "=>" && braces === 0) out.push(index);
  }
  return out;
}

/** Start of the comma-separated match arm containing a top-level arrow. */
function armStart(t: readonly Token[], arrow: number, start: number): number {
  let braces = 0;
  for (let index = arrow - 1; index >= start; index--) {
    const tok = t[index] as Token;
    if (tok.k === "}") braces++;
    else if (tok.k === "{") braces = Math.max(0, braces - 1);
    else if (tok.v === "," && braces === 0) return index + 1;
  }
  return start;
}

function scanVariantUses(t: readonly Token[], start: number, end: number, candidate: Candidate, path: string, implName?: string): VariantUse[] {
  const out: VariantUse[] = [];
  const seen = new Set<string>();
  for (let index = start; index < end; index++) {
    const use = variantAt(t, index, end, [candidate], path, implName);
    if (!use || use.candidate !== candidate) continue;
    // A variant in a nested match pattern is a discriminator, not a construction.
    if (armArrow([...t] as Token[], use.next, end) >= 0) continue;
    const key = `${use.variant}\0${t[index]?.line ?? 0}`;
    if (!seen.has(key)) {
      seen.add(key);
      out.push({ variant: use.variant, source: source(path, t[index]?.line ?? 1, use.variant) });
    }
    index = Math.max(index, use.next - 1);
  }
  return out.sort((a, b) => compare(a.variant, b.variant) || (a.source.line ?? 0) - (b.source.line ?? 0));
}

function scanMatchBody(parsed: ParsedInput, openIndex: number, candidates: readonly Candidate[]): void {
  const t = parsed.file.tokens;
  const open = t[openIndex];
  if (!open || open.k !== "{" || open.end === undefined) return;
  const end = open.end;
  const path = parsed.input.path;
  for (const arrow of topLevelArrows(t, openIndex + 1, end)) {
    const start = armStart(t, arrow, openIndex + 1);
    const arms = new Map<string, { candidate: Candidate; variant: string }>();
    for (let index = start; index < arrow; index++) {
      const fn = enclosingFn(parsed.file, index);
      const use = variantAt(t, index, arrow, candidates, path, fn?.impl);
      if (!use || !use.candidate.stateSet.has(use.variant)) continue;
      arms.set(`${use.candidate.key}\0${use.variant}`, { candidate: use.candidate, variant: use.variant });
      index = Math.max(index, use.next - 1);
    }
    if (arms.size === 0) continue;
    const [bodyStart, bodyEnd] = armBody(t as Token[], arrow, end);
    for (const arm of [...arms.values()].sort((a, b) => compare(a.candidate.key, b.candidate.key) || compare(a.variant, b.variant))) {
      const fn = enclosingFn(parsed.file, arrow);
      const targets = scanVariantUses(t, bodyStart, bodyEnd, arm.candidate, path, fn?.impl);
      for (const target of targets) {
        arm.candidate.transitions.push({ from: arm.variant, to: target.variant, source: target.source });
      }
    }
  }
}

function scanMatches(parsed: readonly ParsedInput[], candidates: readonly Candidate[]): void {
  for (const item of parsed) {
    const t = item.file.tokens;
    for (let index = 0; index < t.length; index++) {
      const tok = t[index] as Token;
      if (tok.k !== "id" || tok.v !== "match" || inSkipped(item.file, index)) continue;
      let openIndex = index + 1;
      while (openIndex < t.length && t[openIndex]?.k !== "{") {
        const current = t[openIndex] as Token;
        if ((current.k === "(" || current.k === "[") && current.end !== undefined) openIndex = current.end;
        else if (current.v === ";" || current.v === "=>") break;
        openIndex++;
      }
      if (t[openIndex]?.k === "{") scanMatchBody(item, openIndex, candidates);
    }
  }
}

function firstMatchToken(t: readonly Token[], start: number, end: number): number {
  for (let index = start; index < end; index++) if (t[index]?.k === "id" && t[index]?.v === "match") return index;
  return end;
}

function scanInitials(parsed: readonly ParsedInput[], candidates: readonly Candidate[]): void {
  for (const item of parsed) {
    const t = item.file.tokens;
    const path = item.input.path;
    for (const candidate of candidates) {
      for (const fn of item.file.fns) {
        if (fn.body === undefined || fn.impl !== candidate.name) continue;
        const initialish = fn.name === "new" || (fn.name === "default" && (fn.trait === "Default" || fn.impl === candidate.name));
        if (!initialish) continue;
        const bodyOpen = t[fn.body];
        if (!bodyOpen || bodyOpen.end === undefined) continue;
        // Only the straightforward constructor prefix is initial evidence; a
        // match inside the constructor is transition logic, not a default.
        const limit = firstMatchToken(t, fn.body + 1, bodyOpen.end);
        for (const use of scanVariantUses(t, fn.body + 1, limit, candidate, path, fn.impl)) {
          if (!candidate.initial.has(use.variant)) candidate.initial.set(use.variant, use.source);
        }
      }

      for (const declaration of item.file.items) {
        if (declaration.kind !== "const") continue;
        const typeStart = declaration.type[0];
        const typeEnd = declaration.type[1];
        const typePath = typeStart < typeEnd ? readPath(t as Token[], typeStart, typeEnd) : undefined;
        const typeName = typePath?.segments[typePath.segments.length - 1];
        if (typeName !== candidate.name) continue;
        for (const use of scanVariantUses(t, declaration.value[0], declaration.value[1], candidate, path)) {
          if (!candidate.initial.has(use.variant)) candidate.initial.set(use.variant, use.source);
        }
      }
    }
  }
}

function sortTransitions(transitions: Iterable<StateMachineTransition>): StateMachineTransition[] {
  const dedup = new Map<string, StateMachineTransition>();
  for (const transition of transitions) {
    const key = [transition.from, transition.to, transition.event ?? "", transition.source.path, transition.source.line ?? 0, transition.source.column ?? 0].join("\0");
    if (!dedup.has(key)) dedup.set(key, transition);
  }
  return [...dedup.values()].sort(
    (a, b) =>
      compare(a.from, b.from) ||
      compare(a.to, b.to) ||
      compare(a.event ?? "", b.event ?? "") ||
      compare(a.source.path, b.source.path) ||
      (a.source.line ?? 0) - (b.source.line ?? 0) ||
      (a.source.column ?? 0) - (b.source.column ?? 0),
  );
}

/** Extracts implicit enum state machines from Rust files. */
export function extractRustStateMachines(files: RustStateMachineSourceFiles): ImplicitStateMachine[] {
  const parsed = normalizeFiles(files).map((input) => ({ input, file: parseRust(input.text) }));
  const candidates = collectCandidates(parsed);
  scanMatches(parsed, candidates);
  scanInitials(parsed, candidates);

  const machines: ImplicitStateMachine[] = [];
  for (const candidate of candidates) {
    const transitions = sortTransitions(candidate.transitions);
    if (transitions.length < 2) continue;
    const initialStates = uniqueSorted(candidate.initial.keys()).filter((state) => candidate.stateSet.has(state));
    const incoming = new Set(transitions.map((transition) => transition.to));
    const stateSources: Record<string, SourceRef | undefined> = {};
    for (const state of candidate.states) stateSources[state] = candidate.stateSources.get(state);
    machines.push({
      id: machineId(candidate.name, candidate.source.path),
      name: candidate.name,
      states: [...candidate.states],
      stateSources,
      initialStates,
      transitions,
      unreachableStates: candidate.states.filter((state) => !incoming.has(state) && !initialStates.includes(state)),
      nonExhaustiveSwitches: [],
      source: candidate.source,
      ...(candidate.workspace ? { workspace: candidate.workspace } : {}),
    });
  }
  return machines.sort((a, b) => compare(a.name, b.name) || compare(a.source.path, b.source.path) || (a.source.line ?? 0) - (b.source.line ?? 0));
}

/** Alias mirroring the JS extraction entry point. */
export function extractImplicitRustStateMachines(files: RustStateMachineSourceFiles): ImplicitStateMachine[] {
  return extractRustStateMachines(files);
}

/** Built-in extractor running deterministic Rust implicit state-machine checks on analyzed `.rs` files. */
export const rustStateMachinesExtractor = defineExtractor({
  name: "rust-state-machines",
  version: "1",
  description: "Implicit enum state-machine transitions and deterministic state checks for Rust",
  async link(ctx) {
    if (!ctx.addFinding) return;
    const sources: RustStateMachineSourceFile[] = [];
    for (const path of ctx.files) {
      if (!path.endsWith(".rs")) continue;
      try {
        const text = await ctx.readFile(path);
        const workspace = ctx.workspaceOf(path);
        sources.push({ path, text, ...(workspace ? { workspace } : {}) });
      } catch {
        // Skip unreadable files.
      }
    }
    if (sources.length === 0) return;
    for (const machine of extractImplicitRustStateMachines(sources)) {
      if (machine.transitions.length < 3) continue;
      for (const state of machine.unreachableStates) {
        const location = machine.stateSources[state] ?? machine.source;
        const workspace = machine.workspace ?? ctx.workspaceOf(location.path);
        ctx.addFinding({
          id: computeFindingId("state-machine/unreachable-state", location.path, `${machine.name}::${state}`, state),
          check: "state-machine/unreachable-state",
          tier: "risk",
          basis: "proven",
          severity: "warning",
          title: `State \`${machine.name}::${state}\` has no incoming transition`,
          why: `\`${machine.name}\` declares \`${state}\`, but across ${machine.transitions.length} observed transitions nothing enters or initializes it.`,
          fix: `Add a transition into \`${machine.name}::${state}\`, initialize it explicitly, or remove the dead variant.`,
          location,
          ...(workspace ? { workspace } : {}),
          evidence: [{ text: `Declared in ${machine.name}`, path: machine.source.path, ...(machine.source.line !== undefined ? { line: machine.source.line } : {}), ...(workspace ? { workspace } : {}) }],
        });
      }
    }
  },
});
