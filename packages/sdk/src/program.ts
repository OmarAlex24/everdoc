import type { Id, SourceRef } from "@everdoc/ir";

/**
 * A statically evaluated JavaScript/TypeScript value. The engine's constant
 * evaluator folds literals, `as const` maps, template literals, object spreads,
 * and imported constants across modules; whatever cannot be folded stays
 * symbolic (`ref`, `external`, `call`, ...) so extractors can still reason
 * about it. Every variant is plain JSON.
 */
export type StaticValue =
  | LiteralValue
  | ObjectValue
  | ArrayValue
  | TemplateValue
  | CallValue
  | MemberValue
  | ExternalValue
  | GlobalValue
  | RefValue
  | NamespaceValue
  | FunctionValue
  | ClassValue
  | ParamValue
  | AltValue
  | UnknownValue;

export interface LiteralValue {
  kind: "literal";
  /** `undefined` literals are encoded with `undefined: true` and `value: null`. */
  value: string | number | boolean | null;
  undefined?: true;
}

export interface ObjectEntry {
  key: string;
  value: StaticValue;
  /** True when the key was written as `[expr]` and folded to `key`. */
  computed?: true;
  /** Original computed key expression, when it was not a plain literal. */
  keyValue?: StaticValue;
  source?: SourceRef;
}

export interface ObjectValue {
  kind: "object";
  entries: ObjectEntry[];
  /** True when a spread or computed key could not be folded, so `entries` may be incomplete. */
  partial?: true;
  source?: SourceRef;
}

export interface ArrayValue {
  kind: "array";
  items: StaticValue[];
  partial?: true;
}

/** A template literal or string concatenation with at least one dynamic part. */
export interface TemplateValue {
  kind: "template";
  /** `quasis.length === exprs.length + 1`. */
  quasis: string[];
  exprs: StaticValue[];
}

export interface CallValue {
  kind: "call";
  callee: StaticValue;
  args: StaticValue[];
  new?: true;
  source?: SourceRef;
}

export interface MemberValue {
  kind: "member";
  object: StaticValue;
  property: string;
}

/** A symbol imported from a package outside the analyzed workspaces, e.g. `electron#ipcMain.handle`. */
export interface ExternalValue {
  kind: "external";
  /** Import specifier, e.g. `effect/Schema`, `electron`, `node:child_process`. */
  module: string;
  /** Access path from the import; `[]` for a namespace import, `["default"]` for a default import. */
  path: string[];
}

/** A global such as `process.env` or `import.meta.env`. */
export interface GlobalValue {
  kind: "global";
  path: string[];
}

/** A module-level declaration that was not inlined (functions, classes, objects, calls). */
export interface RefValue {
  kind: "ref";
  /** Repository-relative module path. */
  module: string;
  name: string;
}

/** `import * as ns from "./local"` of an analyzed module. */
export interface NamespaceValue {
  kind: "namespace";
  module: string;
}

export interface FunctionValue {
  kind: "function";
  module: string;
  /** Module-unique function index (see {@link ProgramView.functionCalls}). */
  fn: number;
  name?: string;
  params: string[];
  source?: SourceRef;
}

export interface ClassValue {
  kind: "class";
  module: string;
  name?: string;
  /** Evaluated `extends` clause, e.g. `Schema.TaggedError<X>()("X", {...})`. */
  extends?: StaticValue;
  source?: SourceRef;
}

/** A (possibly destructured) parameter of the enclosing function. */
export interface ParamValue {
  kind: "param";
  /** Function index within the module. */
  fn: number;
  index: number;
  /** Property path for destructured parameters, e.g. `["channel"]` for `({ channel })`. */
  path: string[];
  name: string;
}

/** One of several values, e.g. both branches of `a ? b : c` or `a ?? b`. */
export interface AltValue {
  kind: "alt";
  options: StaticValue[];
}

export interface UnknownValue {
  kind: "unknown";
  /** Identifier name or short source excerpt, for diagnostics and name-based matching. */
  name?: string;
}

/** A top-level declaration of an analyzed module. */
export interface DeclarationInfo {
  module: string;
  name: string;
  kind: "const" | "let" | "var" | "function" | "class" | "enum" | "type" | "interface";
  exported: boolean;
  source: SourceRef;
}

/** A call expression found in an analyzed module, with callee and arguments evaluated. */
export interface CallSite {
  module: string;
  workspace?: Id;
  source: SourceRef;
  callee: StaticValue;
  /** Canonical callee, e.g. `electron#ipcMain.handle` or `apps/x/src/a.ts#makeIpcMethod` (see {@link calleeName}). */
  calleeName: string;
  args: StaticValue[];
  /** Function index of the enclosing function, if any. */
  fn?: number;
  /** True when the call result is discarded (the call is a bare expression statement). */
  discarded?: true;
}

export type ReferenceContext = "computed-key" | "computed-member" | "argument" | "property" | "element" | "other";

/** A read of a constant member such as `METHODS.create` or `CHANNELS.OPEN` outside its definition. */
export interface ReferenceSite {
  module: string;
  workspace?: Id;
  source: SourceRef;
  /** The referenced value, folded when possible (usually a string literal key). */
  value: StaticValue;
  /** Unfolded access path, e.g. `METHODS.create`. */
  text: string;
  context: ReferenceContext;
  /** Callee of the enclosing call for `argument` references. */
  calleeName?: string;
  fn?: number;
}

/** A `[KEY]: value` entry of an object literal, with the key folded when possible. */
export interface ComputedEntrySite {
  module: string;
  workspace?: Id;
  source: SourceRef;
  key: StaticValue;
  keyText: string;
  value: StaticValue;
  /** Canonical callee of the call the object literal is passed to, if any. */
  ownerCallee?: string;
  fn?: number;
}

/** A TypeScript `type`/`interface` declaration converted to a type shape. */
export interface TypeDeclarationInfo {
  module: string;
  name: string;
  exported: boolean;
  source: SourceRef;
  /** JSON-encoded `TypeShape` from `@everdoc/ir`. */
  shape: import("@everdoc/ir").TypeShape;
}

export interface ImportInfo {
  module: string;
  specifier: string;
  /** Resolved analyzed module, when the import points inside the repository. */
  resolved?: string;
  /** Package name for bare specifiers (`@scope/pkg`, `pkg`). */
  packageName?: string;
  typeOnly: boolean;
  dynamic: boolean;
  source: SourceRef;
}

/** Function metadata for the analyzed modules. */
export interface FunctionInfo {
  module: string;
  fn: number;
  name?: string;
  /** Function index of the lexically enclosing function. */
  parent?: number;
  source: SourceRef;
  params: string[];
}


/** Finds the implementation function inside a static handler-like value, following nested calls, wrappers, and alternatives. */
export function findFunctionValue(program: ProgramView, value: StaticValue | undefined, depth = 0): { module: string; fn: number } | undefined {
  if (!value || depth > 4) return undefined;
  const resolved = program.deref(value);
  switch (resolved.kind) {
    case "function":
      return { module: resolved.module, fn: resolved.fn };
    case "call": {
      for (const arg of [...resolved.args].reverse()) {
        const found = findFunctionValue(program, arg, depth + 1);
        if (found) return found;
      }
      return resolved.callee.kind === "call" ? findFunctionValue(program, resolved.callee, depth + 1) : undefined;
    }
    case "alt":
      for (const option of resolved.options) {
        const found = findFunctionValue(program, option, depth + 1);
        if (found) return found;
      }
      return undefined;
    default:
      return undefined;
  }
}

/**
 * Read-only, cross-module view of every analyzed JavaScript/TypeScript module,
 * handed to extractor `link` phases. All lists are in deterministic order.
 */
export interface ProgramView {
  /** Analyzed module paths, sorted. */
  readonly modules: readonly string[];
  workspaceOf(module: string): Id | undefined;
  declarations(module?: string): readonly DeclarationInfo[];
  types(module?: string): readonly TypeDeclarationInfo[];
  imports(module?: string): readonly ImportInfo[];
  /** Evaluated value of a top-level declaration (`unknown` if absent). */
  evaluate(module: string, name: string): StaticValue;
  /**
   * Follows `ref`, `namespace` member, and folded member chains until reaching a
   * value that is not a module-level reference.
   */
  deref(value: StaticValue): StaticValue;
  /** Evaluated return value of a function (`alt` for several returns). */
  returns(fn: FunctionValue): StaticValue;
  calls(): readonly CallSite[];
  /** Calls made lexically inside a function (including nested closures when `deep`). */
  functionCalls(module: string, fn: number, deep?: boolean): readonly CallSite[];
  functions(module?: string): readonly FunctionInfo[];
  references(): readonly ReferenceSite[];
  computedEntries(): readonly ComputedEntrySite[];
  /** Canonical name of a callee value (see {@link calleeName}). */
  calleeName(value: StaticValue): string;
}

// ---------------------------------------------------------------------------
// Helpers for extractors.
// ---------------------------------------------------------------------------

/** The string a value folds to, or `undefined`. Numbers and booleans are stringified. */
export function staticString(value: StaticValue | undefined): string | undefined {
  if (value?.kind !== "literal" || value.undefined) return undefined;
  if (value.value === null) return undefined;
  return String(value.value);
}

/**
 * Renders a value as a pattern string, replacing dynamic template parts with
 * `placeholder(index, expr)` (default `:param`). Returns `undefined` when the
 * value is neither a literal nor a template.
 */
export function staticPattern(
  value: StaticValue | undefined,
  placeholder: (index: number, expr: StaticValue) => string = (index) => `:param${index === 0 ? "" : index}`,
): string | undefined {
  if (!value) return undefined;
  if (value.kind === "literal") return staticString(value);
  if (value.kind !== "template") return undefined;
  let out = value.quasis[0] ?? "";
  value.exprs.forEach((expr, index) => {
    out += placeholder(index, expr) + (value.quasis[index + 1] ?? "");
  });
  return out;
}

/** Looks up an object entry by key (last write wins, like JavaScript). */
export function getEntry(value: StaticValue | undefined, key: string): StaticValue | undefined {
  if (value?.kind !== "object") return undefined;
  for (let i = value.entries.length - 1; i >= 0; i--) {
    const entry = value.entries[i] as ObjectEntry;
    if (entry.key === key) return entry.value;
  }
  return undefined;
}

/** True for `literal` values that are not `undefined`/`null`. */
export function isDefinedLiteral(value: StaticValue | undefined): boolean {
  return value?.kind === "literal" && !value.undefined && value.value !== null;
}

/**
 * Canonical, human-readable name for a callee value, ignoring intermediate calls:
 * - `external` → `<module>#<path>` (e.g. `effect/Schema#Struct`);
 * - `global` → `global#<path>` (e.g. `global#process.env`);
 * - `ref` → `<module>#<name>`;
 * - `member` chains append `.property`; `call` results are transparent.
 * Unresolvable roots render as `?#<name>`.
 */
export function calleeName(value: StaticValue): string {
  const parts: string[] = [];
  let current: StaticValue = value;
  for (let guard = 0; guard < 64; guard++) {
    switch (current.kind) {
      case "member":
        parts.unshift(current.property);
        current = current.object;
        continue;
      case "call":
        current = current.callee;
        continue;
      case "external":
        return `${current.module}#${[...current.path, ...parts].join(".")}`;
      case "global":
        return `global#${[...current.path, ...parts].join(".")}`;
      case "ref":
        return `${current.module}#${[current.name, ...parts].join(".")}`;
      case "namespace":
        return `${current.module}#${parts.join(".")}`;
      case "function":
        return `${current.module}#${[current.name ?? `fn${current.fn}`, ...parts].join(".")}`;
      case "class":
        return `${current.module}#${[current.name ?? "class", ...parts].join(".")}`;
      case "param":
        return `?#${[current.name, ...parts].join(".")}`;
      case "unknown":
        return `?#${[current.name ?? "?", ...parts].join(".")}`;
      default:
        return `?#${["?", ...parts].join(".")}`;
    }
  }
  return "?#?";
}

/** Splits a canonical callee name into `[module, path]`. */
export function splitCalleeName(name: string): [string, string] {
  const index = name.lastIndexOf("#");
  return index < 0 ? ["", name] : [name.slice(0, index), name.slice(index + 1)];
}

/** Flattens `alt` values into their options (recursively); other values yield themselves. */
export function alternatives(value: StaticValue | undefined): StaticValue[] {
  if (!value) return [];
  if (value.kind !== "alt") return [value];
  return value.options.flatMap(alternatives);
}

/**
 * Walks a `.pipe(...)` chain such as `make("x").pipe(withA(1), withB(2))` or
 * `pipe(make("x"), withA(1))` and returns the head value plus every operator call.
 */
export function unwrapPipe(value: StaticValue, calleeOf: (value: StaticValue) => string = calleeName): {
  head: StaticValue;
  operators: CallValue[];
} {
  const operators: CallValue[] = [];
  let current = value;
  for (let guard = 0; guard < 32; guard++) {
    if (current.kind === "call" && current.callee.kind === "member" && current.callee.property === "pipe") {
      operators.unshift(...current.args.filter((arg): arg is CallValue => arg.kind === "call"));
      current = current.callee.object;
      continue;
    }
    if (current.kind === "call" && /(^|[#.])pipe$/.test(calleeOf(current.callee)) && current.args.length > 0) {
      operators.unshift(...current.args.slice(1).filter((arg): arg is CallValue => arg.kind === "call"));
      current = current.args[0] as StaticValue;
      continue;
    }
    break;
  }
  return { head: current, operators };
}
