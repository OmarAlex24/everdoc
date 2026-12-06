import type { Id, SourceRef } from "@everdoc/ir";
import {
  calleeName as sdkCalleeName,
  type CallSite,
  type ComputedEntrySite,
  type DeclarationInfo,
  type FunctionInfo,
  type FunctionValue,
  type ImportInfo,
  type ObjectEntry,
  type ProgramView,
  type ReferenceSite,
  type StaticValue,
  type TypeDeclarationInfo,
} from "@everdoc/sdk";
import { packageNameOf } from "@everdoc/sdk";
import type { ModuleResolver } from "./modules.js";
import type { CallRec, DeclRec, ImportRec, ModuleSummary, Sym } from "./summary.js";

const UNKNOWN: StaticValue = { kind: "unknown" };
const MAX_DEPTH = 48;

/** Structured canonical callee used for sink matching. */
export type CanonicalCallee =
  | { kind: "external"; module: string; path: string[] }
  | { kind: "global"; path: string[] }
  | { kind: "local"; module: string; name: string; path: string[] }
  | { kind: "unresolved"; path: string[] };

interface ModuleIndex {
  path: string;
  summary: ModuleSummary;
  workspace?: Id;
  imports: Map<string, ImportRec>;
  decls: Map<string, DeclRec>;
  exports: Map<string, string>;
}

/**
 * Cross-module program view: resolves imports through the module graph and
 * folds constants (literals, `as const` maps, templates, spreads, enums)
 * across files. Implements the SDK {@link ProgramView}.
 */
export class Program implements ProgramView {
  readonly modules: readonly string[];
  private readonly index = new Map<string, ModuleIndex>();
  private readonly declCache = new Map<string, StaticValue>();
  private readonly exportCache = new Map<string, StaticValue>();
  private readonly inProgress = new Set<string>();
  private readonly returnsCache = new Map<string, StaticValue>();
  private callsCache?: CallSite[];
  private refsCache?: ReferenceSite[];
  private computedCache?: ComputedEntrySite[];
  private importsCache?: ImportInfo[];
  private fnCallIndex?: Map<string, CallSite[]>;
  private services?: Map<string, StaticValue>;

  constructor(
    summaries: ReadonlyMap<string, ModuleSummary>,
    readonly resolver: ModuleResolver,
  ) {
    this.modules = [...summaries.keys()].sort();
    for (const path of this.modules) {
      const summary = summaries.get(path) as ModuleSummary;
      const imports = new Map<string, ImportRec>();
      for (const rec of summary.imports) if (!rec.type) imports.set(rec.local, rec);
      for (const rec of summary.imports) if (rec.type && !imports.has(rec.local)) imports.set(rec.local, rec);
      const workspace = resolver.workspaceOf(path)?.id;
      this.index.set(path, {
        path,
        summary,
        ...(workspace ? { workspace } : {}),
        imports,
        decls: new Map(summary.decls),
        exports: new Map(summary.exports),
      });
    }
  }

  summary(module: string): ModuleSummary | undefined {
    return this.index.get(module)?.summary;
  }

  workspaceOf(module: string): Id | undefined {
    return this.index.get(module)?.workspace ?? this.resolver.workspaceOf(module)?.id;
  }

  // -------------------------------------------------------------------------
  // Evaluation
  // -------------------------------------------------------------------------

  /** Evaluates a module-local symbol. */
  evalSym(module: string, sym: Sym, depth = 0): StaticValue {
    if (depth > MAX_DEPTH) return UNKNOWN;
    const next = depth + 1;
    switch (sym.t) {
      case "lit":
        return { kind: "literal", value: sym.v };
      case "undef":
        return { kind: "literal", value: null, undefined: true };
      case "id":
        return this.identifier(module, sym.n, next);
      case "imp": {
        const target = this.resolver.resolve(module, sym.m);
        return target && this.index.has(target) ? { kind: "namespace", module: target } : { kind: "external", module: sym.m, path: [] };
      }
      case "param":
        return { kind: "param", fn: sym.f, index: sym.i, path: [...sym.p], name: sym.n };
      case "mem":
        return this.member(this.evalSym(module, sym.o, next), sym.p, next);
      case "cmem": {
        const key = this.evalSym(module, sym.k, next);
        const object = this.evalSym(module, sym.o, next);
        if (key.kind === "literal" && key.value !== null && !key.undefined) return this.member(object, String(key.value), next);
        return { kind: "member", object, property: "[?]" };
      }
      case "call": {
        const callee = this.evalSym(module, sym.c, next);
        const args = sym.a.map((arg) => this.evalSym(module, arg, next));
        const folded = foldCall(callee, args);
        if (folded) return folded;
        const out: StaticValue = { kind: "call", callee, args, source: { path: module, line: sym.l } };
        if (sym.nw) out.new = true;
        return out;
      }
      case "obj": {
        const entries: ObjectEntry[] = [];
        let partial = false;
        for (const entry of sym.e) {
          if ("s" in entry) {
            const spread = this.deref(this.evalSym(module, entry.s, next), next);
            if (spread.kind === "object") {
              entries.push(...spread.entries);
              if (spread.partial) partial = true;
            } else if (!(spread.kind === "literal" && (spread.value === null || spread.undefined))) {
              partial = true;
            }
          } else if ("ck" in entry) {
            const key = this.evalSym(module, entry.ck, next);
            const value = this.evalSym(module, entry.v, next);
            if (key.kind === "literal" && key.value !== null && !key.undefined) {
              entries.push({ key: String(key.value), value, computed: true });
            } else {
              partial = true;
              entries.push({ key: "[?]", value, computed: true, keyValue: key });
            }
          } else {
            entries.push({ key: entry.k, value: this.evalSym(module, entry.v, next) });
          }
        }
        const out: StaticValue = { kind: "object", entries };
        if (partial) out.partial = true;
        return out;
      }
      case "arr": {
        const items: StaticValue[] = [];
        let partial = false;
        for (const element of sym.e) {
          if (element.t === "spread") {
            const spread = this.deref(this.evalSym(module, element.s, next), next);
            if (spread.kind === "array") items.push(...spread.items);
            else partial = true;
          } else {
            items.push(this.evalSym(module, element, next));
          }
        }
        const out: StaticValue = { kind: "array", items };
        if (partial) out.partial = true;
        return out;
      }
      case "spread":
        return this.evalSym(module, sym.s, next);
      case "tpl": {
        const quasis = [...sym.q];
        const exprs = sym.e.map((expr) => this.evalSym(module, expr, next));
        return concat(quasis, exprs);
      }
      case "bin": {
        const a = this.evalSym(module, sym.a, next);
        const b = this.evalSym(module, sym.b, next);
        if (a.kind === "literal" && b.kind === "literal" && typeof a.value === "number" && typeof b.value === "number") {
          return { kind: "literal", value: a.value + b.value };
        }
        return concat(["", "", ""], [a, b]);
      }
      case "alt": {
        const options: StaticValue[] = [];
        for (const option of sym.o) {
          const value = this.evalSym(module, option, next);
          if (value.kind === "alt") options.push(...value.options);
          else options.push(value);
        }
        return options.length === 1 ? (options[0] as StaticValue) : { kind: "alt", options };
      }
      case "fn":
        return this.functionValue(module, sym.f);
      case "cls": {
        const out: StaticValue = { kind: "class", module, source: { path: module, line: sym.l } };
        if (sym.n) out.name = sym.n;
        if (sym.s) out.extends = this.evalSym(module, sym.s, next);
        return out;
      }
      case "unk":
        return sym.n ? { kind: "unknown", name: sym.n } : UNKNOWN;
    }
  }

  functionValue(module: string, fn: number): FunctionValue {
    const rec = this.index.get(module)?.summary.fns[fn];
    const out: FunctionValue = { kind: "function", module, fn, params: rec ? [...rec.ps] : [] };
    if (rec?.n) out.name = rec.n;
    if (rec) out.source = { path: module, line: rec.l, ...(rec.el > rec.l ? { endLine: rec.el } : {}) };
    return out;
  }

  private identifier(module: string, name: string, depth: number): StaticValue {
    const mod = this.index.get(module);
    if (!mod) return { kind: "unknown", name };
    const imported = mod.imports.get(name);
    if (imported) return this.importValue(module, imported, depth);
    if (mod.decls.has(name)) return this.declValue(module, name, depth);
    if (name === "import.meta") return { kind: "global", path: ["import.meta"] };
    return { kind: "global", path: [name] };
  }

  private importValue(module: string, rec: ImportRec, depth: number): StaticValue {
    const target = this.resolver.resolve(module, rec.source);
    if (target && this.index.has(target)) {
      return rec.imported === "*" ? { kind: "namespace", module: target } : this.resolveExport(target, rec.imported, depth);
    }
    return { kind: "external", module: rec.source, path: rec.imported === "*" ? [] : [rec.imported] };
  }

  /**
   * Value of an identifier bound to a module-level declaration: literals and
   * templates are inlined, aliases followed, functions/classes returned as such,
   * anything else stays a `ref` (dereferenced on member access).
   */
  private declValue(module: string, name: string, depth: number): StaticValue {
    const decl = this.index.get(module)?.decls.get(name);
    if (!decl) return { kind: "unknown", name };
    if (decl.k === "function" && decl.v?.t === "fn") return this.functionValue(module, decl.v.f);
    const value = this.evaluate(module, name, depth);
    switch (value.kind) {
      case "literal":
      case "template":
      case "function":
      case "class":
      case "external":
      case "global":
      case "namespace":
        return value;
      case "ref":
        return value;
      default:
        return { kind: "ref", module, name };
    }
  }

  evaluate(module: string, name: string, depth = 0): StaticValue {
    const key = `${module}\0${name}`;
    const cached = this.declCache.get(key);
    if (cached) return cached;
    if (this.inProgress.has(key) || depth > MAX_DEPTH) return { kind: "unknown", name };
    const decl = this.index.get(module)?.decls.get(name);
    if (!decl?.v) return { kind: "unknown", name };
    this.inProgress.add(key);
    try {
      let value = this.evalSym(module, decl.v, depth + 1);
      if (value.kind === "class" && !value.name) value = { ...value, name };
      this.declCache.set(key, value);
      return value;
    } finally {
      this.inProgress.delete(key);
    }
  }

  /** Follows exports, re-exports, and `export *` to the value an export refers to. */
  resolveExport(module: string, name: string, depth = 0): StaticValue {
    const key = `${module}\0${name}`;
    const cached = this.exportCache.get(key);
    if (cached) return cached;
    if (this.inProgress.has(`export\0${key}`) || depth > MAX_DEPTH) return { kind: "unknown", name };
    this.inProgress.add(`export\0${key}`);
    try {
      const value = this.resolveExportUncached(module, name, depth + 1);
      this.exportCache.set(key, value);
      return value;
    } finally {
      this.inProgress.delete(`export\0${key}`);
    }
  }

  private resolveExportUncached(module: string, name: string, depth: number): StaticValue {
    const mod = this.index.get(module);
    if (!mod) return { kind: "unknown", name };
    const local = mod.exports.get(name);
    if (local !== undefined) {
      if (mod.imports.has(local)) return this.importValue(module, mod.imports.get(local) as ImportRec, depth);
      if (mod.decls.has(local)) return this.declValue(module, local, depth);
    }
    for (const rec of mod.summary.reexports) {
      if (rec.exported !== name) continue;
      const target = this.resolver.resolve(module, rec.source);
      if (!target || !this.index.has(target)) {
        return { kind: "external", module: rec.source, path: rec.imported === "*" ? [] : [rec.imported] };
      }
      return rec.imported === "*" ? { kind: "namespace", module: target } : this.resolveExport(target, rec.imported, depth);
    }
    if (mod.decls.has(name) && local === undefined && name === "default") return this.declValue(module, name, depth);
    for (const rec of mod.summary.reexports) {
      if (rec.exported !== "*") continue;
      const target = this.resolver.resolve(module, rec.source);
      if (!target || !this.index.has(target)) continue;
      const value = this.resolveExport(target, name, depth);
      if (!(value.kind === "unknown" && value.name === name)) return value;
    }
    return { kind: "unknown", name };
  }

  /** Property access with constant folding. */
  member(object: StaticValue, property: string, depth = 0): StaticValue {
    if (depth > MAX_DEPTH) return UNKNOWN;
    switch (object.kind) {
      case "namespace":
        return this.resolveExport(object.module, property, depth + 1);
      case "external":
        return { kind: "external", module: object.module, path: [...object.path, property] };
      case "global":
        return { kind: "global", path: [...object.path, property] };
      case "param":
        return { ...object, path: [...object.path, property] };
      case "ref": {
        const target = this.evaluate(object.module, object.name, depth + 1);
        if (target.kind === "object" || target.kind === "namespace" || target.kind === "external" || target.kind === "global" || target.kind === "ref" || target.kind === "alt") {
          const value = this.member(target, property, depth + 1);
          if (value.kind !== "unknown") return value;
        }
        return { kind: "member", object, property };
      }
      case "object": {
        for (let i = object.entries.length - 1; i >= 0; i--) {
          const entry = object.entries[i] as ObjectEntry;
          if (entry.key === property) return entry.value;
        }
        return object.partial ? { kind: "unknown", name: property } : { kind: "literal", value: null, undefined: true };
      }
      case "alt":
        return { kind: "alt", options: object.options.map((option) => this.member(option, property, depth + 1)) };
      default:
        return { kind: "member", object, property };
    }
  }

  deref(value: StaticValue, depth = 0): StaticValue {
    let current = value;
    for (let guard = 0; guard < 16 && depth + guard < MAX_DEPTH; guard++) {
      if (current.kind === "ref") {
        const next = this.evaluate(current.module, current.name, depth + guard);
        if (next.kind === "unknown") return current;
        current = next;
      } else if (current.kind === "member") {
        const object = this.deref(current.object, depth + guard + 1);
        if (object === current.object) return current;
        const next = this.member(object, current.property, depth + guard + 1);
        if (next.kind === "member" && next.object === object) return next;
        current = next;
      } else {
        return current;
      }
    }
    return current;
  }

  returns(fn: FunctionValue): StaticValue {
    const key = `${fn.module}\0${fn.fn}`;
    const cached = this.returnsCache.get(key);
    if (cached) return cached;
    const rec = this.index.get(fn.module)?.summary.fns[fn.fn];
    const values = (rec?.r ?? []).map((sym) => this.evalSym(fn.module, sym));
    const value: StaticValue = values.length === 0 ? UNKNOWN : values.length === 1 ? (values[0] as StaticValue) : { kind: "alt", options: values };
    this.returnsCache.set(key, value);
    return value;
  }

  // -------------------------------------------------------------------------
  // Canonical callees
  // -------------------------------------------------------------------------

  /** Resolves a callee value through declarations to its canonical origin. */
  canonical(value: StaticValue, depth = 0): CanonicalCallee {
    const suffix: string[] = [];
    let current = value;
    for (let guard = 0; guard < 48 && depth < MAX_DEPTH; guard++) {
      switch (current.kind) {
        case "member":
          suffix.unshift(current.property);
          current = current.object;
          continue;
        case "call":
          current = current.callee;
          continue;
        case "external":
          return { kind: "external", module: current.module, path: [...current.path, ...suffix] };
        case "global":
          return { kind: "global", path: [...current.path, ...suffix] };
        case "ref": {
          const target = this.evaluate(current.module, current.name, depth + guard);
          if (target.kind === "call" || target.kind === "member" || target.kind === "external" || target.kind === "global" || target.kind === "ref") {
            current = target;
            continue;
          }
          if (target.kind === "function") return { kind: "local", module: target.module, name: target.name ?? current.name, path: suffix };
          return { kind: "local", module: current.module, name: current.name, path: suffix };
        }
        case "function":
          return { kind: "local", module: current.module, name: current.name ?? `fn${current.fn}`, path: suffix };
        case "class":
          return { kind: "local", module: current.module, name: current.name ?? "class", path: suffix };
        case "namespace":
          return suffix.length > 0
            ? { kind: "local", module: current.module, name: suffix[0] as string, path: suffix.slice(1) }
            : { kind: "local", module: current.module, name: "*", path: [] };
        case "param":
          return { kind: "unresolved", path: [current.name, ...current.path, ...suffix] };
        case "unknown":
          return { kind: "unresolved", path: [current.name ?? "?", ...suffix] };
        case "alt":
          current = current.options[0] ?? UNKNOWN;
          continue;
        default:
          return { kind: "unresolved", path: ["?", ...suffix] };
      }
    }
    return { kind: "unresolved", path: ["?", ...suffix] };
  }

  calleeName(value: StaticValue): string {
    return canonicalName(this.canonical(value));
  }

  // -------------------------------------------------------------------------
  // ProgramView lists
  // -------------------------------------------------------------------------

  declarations(module?: string): readonly DeclarationInfo[] {
    const out: DeclarationInfo[] = [];
    for (const path of module ? [module] : this.modules) {
      const mod = this.index.get(path);
      if (!mod) continue;
      const exported = new Set(mod.exports.values());
      for (const [name, decl] of mod.summary.decls) {
        out.push({
          module: path,
          name,
          kind: decl.k,
          exported: decl.x === 1 || exported.has(name),
          source: { path, line: decl.l, ...(decl.el > decl.l ? { endLine: decl.el } : {}), symbol: name },
        });
      }
    }
    return out;
  }

  types(module?: string): readonly TypeDeclarationInfo[] {
    const out: TypeDeclarationInfo[] = [];
    for (const path of module ? [module] : this.modules) {
      const mod = this.index.get(path);
      if (!mod) continue;
      for (const rec of mod.summary.types) {
        out.push({ module: path, name: rec.n, exported: rec.x === 1, source: { path, line: rec.l, symbol: rec.n }, shape: rec.s });
      }
    }
    return out;
  }

  imports(module?: string): readonly ImportInfo[] {
    if (!module && this.importsCache) return this.importsCache;
    const out: ImportInfo[] = [];
    for (const path of module ? [module] : this.modules) {
      const mod = this.index.get(path);
      if (!mod) continue;
      for (const dep of mod.summary.deps) {
        const resolved = this.resolver.resolve(path, dep.source);
        const packageName = packageNameOf(dep.source);
        out.push({
          module: path,
          specifier: dep.source,
          ...(resolved ? { resolved } : {}),
          ...(packageName ? { packageName } : {}),
          typeOnly: dep.type === 1,
          dynamic: dep.dyn === 1,
          source: { path, line: dep.l },
        });
      }
    }
    if (!module) this.importsCache = out;
    return out;
  }

  /** Raw call records with their module, for the sink matcher. */
  *rawCalls(): Generator<[string, CallRec]> {
    for (const path of this.modules) {
      for (const rec of (this.index.get(path) as ModuleIndex).summary.calls) yield [path, rec];
    }
  }

  callSite(module: string, rec: CallRec): CallSite {
    const callee = this.evalSym(module, rec.c);
    const workspace = this.workspaceOf(module);
    const site: CallSite = {
      module,
      ...(workspace ? { workspace } : {}),
      source: { path: module, line: rec.l, column: rec.col },
      callee,
      calleeName: this.calleeName(callee),
      args: rec.a.map((arg) => this.evalSym(module, arg)),
    };
    if (rec.f >= 0) site.fn = rec.f;
    if (rec.d === 1) site.discarded = true;
    return site;
  }

  calls(): readonly CallSite[] {
    if (this.callsCache) return this.callsCache;
    const out: CallSite[] = [];
    for (const [module, rec] of this.rawCalls()) out.push(this.callSite(module, rec));
    this.callsCache = out;
    return out;
  }

  functionCalls(module: string, fn: number, deep = false): readonly CallSite[] {
    if (!this.fnCallIndex) {
      this.fnCallIndex = new Map();
      for (const site of this.calls()) {
        if (site.fn === undefined) continue;
        const key = `${site.module}\0${site.fn}`;
        let list = this.fnCallIndex.get(key);
        if (!list) this.fnCallIndex.set(key, (list = []));
        list.push(site);
      }
    }
    const direct = this.fnCallIndex.get(`${module}\0${fn}`) ?? [];
    if (!deep) return direct;
    const fns = this.index.get(module)?.summary.fns ?? [];
    const descendants = new Set<number>([fn]);
    for (let i = fn + 1; i < fns.length; i++) {
      const parent = (fns[i] as ModuleSummary["fns"][number]).p;
      if (descendants.has(parent)) descendants.add(i);
    }
    const out: CallSite[] = [];
    for (const index of [...descendants].sort((a, b) => a - b)) out.push(...(this.fnCallIndex.get(`${module}\0${index}`) ?? []));
    return out.sort((a, b) => (a.source.line ?? 0) - (b.source.line ?? 0) || (a.source.column ?? 0) - (b.source.column ?? 0));
  }

  functions(module?: string): readonly FunctionInfo[] {
    const out: FunctionInfo[] = [];
    for (const path of module ? [module] : this.modules) {
      const mod = this.index.get(path);
      if (!mod) continue;
      mod.summary.fns.forEach((rec, fn) => {
        const info: FunctionInfo = { module: path, fn, source: { path, line: rec.l }, params: [...rec.ps] };
        if (rec.n) info.name = rec.n;
        if (rec.p >= 0) info.parent = rec.p;
        out.push(info);
      });
    }
    return out;
  }

  references(): readonly ReferenceSite[] {
    if (this.refsCache) return this.refsCache;
    const out: ReferenceSite[] = [];
    for (const path of this.modules) {
      const mod = this.index.get(path) as ModuleIndex;
      const workspace = mod.workspace;
      for (const rec of mod.summary.refs) {
        const site: ReferenceSite = {
          module: path,
          ...(workspace ? { workspace } : {}),
          source: { path, line: rec.l, column: rec.col },
          value: this.evalSym(path, rec.s),
          text: rec.x,
          context: rec.ctx,
        };
        if (rec.cc) site.calleeName = this.calleeName(this.evalSym(path, rec.cc));
        if (rec.f >= 0) site.fn = rec.f;
        out.push(site);
      }
    }
    this.refsCache = out;
    return out;
  }

  computedEntries(): readonly ComputedEntrySite[] {
    if (this.computedCache) return this.computedCache;
    const out: ComputedEntrySite[] = [];
    for (const path of this.modules) {
      const mod = this.index.get(path) as ModuleIndex;
      const workspace = mod.workspace;
      for (const rec of mod.summary.computed) {
        const site: ComputedEntrySite = {
          module: path,
          ...(workspace ? { workspace } : {}),
          source: { path, line: rec.l, column: rec.col },
          key: this.evalSym(path, rec.k),
          keyText: rec.kx,
          value: this.evalSym(path, rec.v),
        };
        if (rec.oc) site.ownerCallee = this.calleeName(this.evalSym(path, rec.oc));
        if (rec.f >= 0) site.fn = rec.f;
        out.push(site);
      }
    }
    this.computedCache = out;
    return out;
  }

  /**
   * Implementation object of a service declared as a class/tag, from
   * `Service.of({ ... })` or `Layer.succeed(Service, { ... })` calls (Effect's
   * `Context.Service`/`Context.Tag` convention). Keyed by `module#name`.
   */
  serviceImplementation(module: string, name: string): StaticValue | undefined {
    if (!this.services) {
      this.services = new Map();
      for (const [path, rec] of this.rawCalls()) {
        let tag: Sym | undefined;
        let impl: Sym | undefined;
        if (rec.c.t === "mem" && rec.c.p === "of" && rec.a[0]?.t === "obj") {
          tag = rec.c.o;
          impl = rec.a[0];
        } else if (rec.a.length >= 2 && rec.a[1]?.t === "obj" && rec.c.t === "mem" && (rec.c.p === "succeed" || rec.c.p === "sync")) {
          tag = rec.a[0];
          impl = rec.a[1];
        }
        if (!tag || !impl) continue;
        const target = this.canonical(this.evalSym(path, tag));
        if (target.kind !== "local" || target.path.length > 0) continue;
        const key = `${target.module}#${target.name}`;
        if (!this.services.has(key)) this.services.set(key, this.evalSym(path, impl));
      }
    }
    return this.services.get(`${module}#${name}`);
  }

  /** Source location of a function. */
  functionSource(module: string, fn: number): SourceRef | undefined {
    const rec = this.index.get(module)?.summary.fns[fn];
    return rec ? { path: module, line: rec.l, ...(rec.el > rec.l ? { endLine: rec.el } : {}) } : undefined;
  }
}

export function canonicalName(callee: CanonicalCallee): string {
  switch (callee.kind) {
    case "external":
      return `${callee.module}#${callee.path.join(".")}`;
    case "global":
      return `global#${callee.path.join(".")}`;
    case "local":
      return `${callee.module}#${[callee.name, ...callee.path].join(".")}`;
    case "unresolved":
      return `?#${callee.path.join(".")}`;
  }
}

/** Folds a few well-known identity calls (`Object.freeze(x)`, `String(x)`). */
function foldCall(callee: StaticValue, args: StaticValue[]): StaticValue | undefined {
  const name = sdkCalleeName(callee);
  if (name === "global#Object.freeze" && args[0]) return args[0];
  if (name === "global#String" && args[0]?.kind === "literal") return { kind: "literal", value: String(args[0].value) };
  return undefined;
}

/** Concatenates template parts, folding to a literal when every part is constant. */
function concat(quasis: string[], exprs: StaticValue[]): StaticValue {
  const outQuasis: string[] = [quasis[0] ?? ""];
  const outExprs: StaticValue[] = [];
  exprs.forEach((expr, index) => {
    const tail = quasis[index + 1] ?? "";
    if (expr.kind === "literal" && !expr.undefined && expr.value !== null) {
      outQuasis[outQuasis.length - 1] += String(expr.value) + tail;
    } else if (expr.kind === "template") {
      outQuasis[outQuasis.length - 1] += expr.quasis[0] ?? "";
      expr.exprs.forEach((inner, i) => {
        outExprs.push(inner);
        outQuasis.push(expr.quasis[i + 1] ?? "");
      });
      outQuasis[outQuasis.length - 1] += tail;
    } else {
      outExprs.push(expr);
      outQuasis.push(tail);
    }
  });
  if (outExprs.length === 0) return { kind: "literal", value: outQuasis[0] ?? "" };
  return { kind: "template", quasis: outQuasis, exprs: outExprs };
}
