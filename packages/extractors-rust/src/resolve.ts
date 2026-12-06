import type { Id, SourceRef, Workspace } from "@everdoc/ir";
import { DYNAMIC_SEGMENT, type Fact, type FileImportInput, type LinkCtx, type ReadonlyFactStore, type TraceCall } from "@everdoc/sdk";
import { defaultBins, libName, parseCargoManifest, type CargoManifest } from "./cargo.js";
import type { CallRef, StrExpr } from "./parse.js";
import type { RustFileData } from "./program.js";

/** A crate of the analyzed workspace. */
export interface CrateInfo {
  id: Id;
  name: string;
  /** Library name used in paths (`acme-core` → `acme_core`). */
  lib: string;
  dir: string;
  workspace: Workspace;
  manifest?: CargoManifest;
  /** Library root file, when the crate has a library target. */
  libFile?: string;
  /** Binary root files → binary names. */
  bins: Map<string, string>;
  /** Workspace IDs of internal dependencies. */
  deps: Set<Id>;
}

export interface FileInfo {
  path: string;
  crate: CrateInfo;
  /** Module path of the file inside its crate (`src/a/b.rs` → `["a", "b"]`). */
  mod: string[];
  data: RustFileData;
}

export interface FnEntry {
  name: string;
  file: FileInfo;
  /** Absolute module path inside the crate (file module + inline modules). */
  mod: string[];
  impl?: string;
  trait?: string;
  line: number;
  endLine: number;
  calls: CallRef[];
  pub: boolean;
}

export interface HandlerArm {
  crate: CrateInfo;
  source: SourceRef;
  calls: () => TraceCall[];
}

export interface ConstEntry {
  name: string;
  file: FileInfo;
  mod: string[];
  value: StrExpr;
  line: number;
}

/** Method names too generic to resolve by name alone. */
const COMMON_METHODS = new Set([
  "new", "default", "get", "set", "insert", "remove", "push", "pop", "len", "is_empty", "iter", "map", "filter", "clone", "into", "from", "to_string",
  "as_ref", "as_str", "unwrap", "expect", "send", "recv", "call", "run", "start", "stop", "open", "close", "read", "write", "flush", "build", "parse",
  "load", "save", "handle", "apply", "update", "create", "delete", "list", "status", "lock", "unlock", "sync", "next", "poll", "join", "spawn",
  "with", "init", "reset", "clear", "contains", "find", "name", "id", "kind", "value", "key", "path", "fmt", "eq", "cmp", "hash", "drop",
]);

const MAX_TRACE = 60;
const MAX_TRACE_DEPTH = 2;

/** Link-time index of every Rust file, function, and constant of the workspace. */
export class RustIndex {
  readonly crates: CrateInfo[];
  readonly files = new Map<string, FileInfo>();
  private readonly crateByLib = new Map<string, CrateInfo>();
  private readonly crateById = new Map<Id, CrateInfo>();
  private readonly fnsByName = new Map<string, FnEntry[]>();
  private readonly constsByName = new Map<string, ConstEntry[]>();
  private readonly fnsByFile = new Map<string, FnEntry[]>();
  private readonly modFiles = new Map<Id, Map<string, string>>();

  constructor(crates: CrateInfo[], facts: readonly Fact[]) {
    this.crates = [...crates].sort((a, b) => b.dir.length - a.dir.length || (a.id < b.id ? -1 : 1));
    for (const crate of crates) {
      this.crateById.set(crate.id, crate);
      if (!this.crateByLib.has(crate.lib)) this.crateByLib.set(crate.lib, crate);
    }
    for (const fact of facts) {
      const crate = this.crateOfPath(fact.key);
      if (!crate) continue;
      const info: FileInfo = { path: fact.key, crate, mod: moduleOf(crate, fact.key), data: fact.data as RustFileData };
      this.files.set(fact.key, info);
      let mods = this.modFiles.get(crate.id);
      if (!mods) this.modFiles.set(crate.id, (mods = new Map()));
      const key = info.mod.join("::");
      // The library root wins over binary roots for the crate root module.
      if (!mods.has(key) || (key === "" && crate.libFile === fact.key)) mods.set(key, fact.key);
      const fns: FnEntry[] = [];
      for (const fn of info.data.fns) {
        const entry: FnEntry = { name: fn.n, file: info, mod: [...info.mod, ...fn.m], line: fn.l, endLine: fn.e, calls: fn.c, pub: fn.p === 1 };
        if (fn.i) entry.impl = fn.i;
        if (fn.t) entry.trait = fn.t;
        fns.push(entry);
        push(this.fnsByName, fn.n, entry);
      }
      this.fnsByFile.set(fact.key, fns);
      for (const value of info.data.consts) push(this.constsByName, value.n, { name: value.n, file: info, mod: [...info.mod, ...value.m], value: value.v, line: value.l });
    }
  }

  crateOfPath(path: string): CrateInfo | undefined {
    return this.crates.find((crate) => crate.dir === "." || path.startsWith(`${crate.dir}/`));
  }

  crateByLibName(lib: string): CrateInfo | undefined {
    return this.crateByLib.get(lib);
  }

  crate(id: Id): CrateInfo | undefined {
    return this.crateById.get(id);
  }

  /** Functions of a file in source order (index-aligned with `rust.file` data `fns`). */
  fnsOf(path: string): readonly FnEntry[] {
    return this.fnsByFile.get(path) ?? [];
  }

  /** The innermost function of `path` whose lines contain `line`. */
  fnAt(path: string, line: number): FnEntry | undefined {
    let found: FnEntry | undefined;
    for (const fn of this.fnsOf(path)) if (fn.line <= line && line <= fn.endLine && (!found || fn.line >= found.line)) found = fn;
    return found;
  }

  /** Scope (absolute module path) of a line in a file. */
  scopeAt(path: string, line: number): string[] {
    return this.fnAt(path, line)?.mod ?? this.files.get(path)?.mod ?? [];
  }

  // -------------------------------------------------------------------------
  // Path resolution
  // -------------------------------------------------------------------------

  /** Expands a path written in `from` (use aliases, `crate`/`self`/`super`, crate names) to a target crate and qualifiers. */
  private expand(from: FileInfo, scope: string[], segments: readonly string[], impl?: string): { crate: CrateInfo; rooted: boolean; base: string[]; rest: string[] } {
    let segs = [...segments];
    for (let guard = 0; guard < 4; guard++) {
      const first = segs[0] as string;
      if (first === "crate") return { crate: from.crate, rooted: true, base: [], rest: segs.slice(1) };
      if (first === "self") return { crate: from.crate, rooted: true, base: scope, rest: segs.slice(1) };
      if (first === "super") {
        let n = 0;
        while (segs[n] === "super") n++;
        return { crate: from.crate, rooted: true, base: scope.slice(0, Math.max(0, scope.length - n)), rest: segs.slice(n) };
      }
      if (first === "Self" && impl) {
        segs = [impl, ...segs.slice(1)];
        break;
      }
      if (segs.length >= 1) {
        const alias = from.data.uses.find((use) => !use.g && use.a === first && use.p.length > 0 && !(use.p.length === 1 && use.p[0] === first));
        if (alias) {
          segs = [...alias.p, ...segs.slice(1)];
          continue;
        }
      }
      const crate = this.crateByLib.get(first);
      if (crate && segs.length > 1) return { crate, rooted: true, base: [], rest: segs.slice(1) };
      break;
    }
    return { crate: from.crate, rooted: false, base: scope, rest: segs };
  }

  private pick<T extends { file: FileInfo; mod: string[]; line: number }>(
    candidates: readonly T[],
    from: FileInfo,
    scope: string[],
    target: { crate: CrateInfo; rooted: boolean; base: string[]; rest: string[] },
    qualifiers: string[],
    extra: (candidate: T, qualifiers: string[]) => { score: number; qualifiers: string[] } | undefined,
  ): T | undefined {
    let best: { candidate: T; score: number } | undefined;
    let tie = false;
    for (const candidate of candidates) {
      const crate = candidate.file.crate;
      let score: number;
      if (crate === target.crate) score = 100;
      else if (target.crate === from.crate && from.crate.deps.has(crate.id)) score = 20;
      else if (target.crate !== from.crate && target.crate.deps.has(crate.id)) score = 15;
      else continue;
      const adjusted = extra(candidate, qualifiers);
      if (!adjusted) continue;
      score += adjusted.score;
      const q = adjusted.qualifiers;
      if (target.rooted) {
        const wanted = [...target.base, ...q];
        score += same(candidate.mod, wanted) ? 50 : 5 * trailing(candidate.mod, q) - 10;
      } else if (q.length === 0) {
        if (candidate.file === from) score += 40;
        else if (crate === from.crate && same(candidate.mod, scope)) score += 30;
        else {
          for (const glob of from.data.uses.filter((use) => use.g)) {
            const expanded = this.expand(from, scope, [...glob.p, "_"]);
            if (expanded.crate === crate && same(candidate.mod, [...expanded.base, ...expanded.rest.slice(0, -1)])) score += 25;
          }
        }
      } else {
        score += same(candidate.mod, [...scope, ...q]) ? 50 : trailing(candidate.mod, q) === q.length ? 30 : 5 * trailing(candidate.mod, q) - 10;
      }
      if (!best || score > best.score) {
        best = { candidate, score };
        tie = false;
      } else if (score === best.score) {
        tie = true;
      }
    }
    if (!best) return undefined;
    if (best.score >= 120 && !tie) return best.candidate;
    // No module evidence: accept a name that is unique in its crate.
    const inCrate = candidates.filter((candidate) => candidate.file.crate === best.candidate.file.crate);
    return best.score >= 100 && !tie && inCrate.length === 1 ? best.candidate : undefined;
  }

  /** Resolves a function path (`f`, `module::f`, `Type::method`, `Self::method`, `other_crate::x::f`). */
  resolveFn(from: FileInfo, scope: string[], segments: readonly string[], impl?: string): FnEntry | undefined {
    const target = this.expand(from, scope, segments, impl);
    const name = target.rest[target.rest.length - 1];
    if (!name) return undefined;
    const candidates = this.fnsByName.get(name) ?? [];
    if (candidates.length === 0) return undefined;
    const qualifiers = target.rest.slice(0, -1);
    return this.pick(candidates, from, scope, target, qualifiers, (candidate, q) => {
      if (candidate.impl) {
        // Methods need a `Type::` qualifier naming their impl type.
        if (q[q.length - 1] !== candidate.impl) return undefined;
        return { score: 60, qualifiers: q.slice(0, -1) };
      }
      return { score: 0, qualifiers: q };
    });
  }

  /** Resolves a method call `.name(...)` made inside `impl` (by impl type, else by a unique, specific name). */
  resolveMethod(from: FileInfo, name: string, impl?: string): FnEntry | undefined {
    const candidates = (this.fnsByName.get(name) ?? []).filter((fn) => fn.impl !== undefined && (fn.file.crate === from.crate || from.crate.deps.has(fn.file.crate.id)));
    if (candidates.length === 0) return undefined;
    if (impl) {
      const own = candidates.filter((fn) => fn.impl === impl && fn.file.crate === from.crate);
      if (own.length === 1) return own[0];
    }
    // Without the receiver's type, only a specific (multi-word) name that one impl defines is safe:
    // one-word names (`trim`, `parse`, `decode`) are as likely to be standard-library methods.
    if (COMMON_METHODS.has(name) || !name.includes("_")) return undefined;
    const concrete = candidates.filter((fn) => !fn.trait);
    return concrete.length === 1 ? concrete[0] : candidates.length === 1 ? candidates[0] : undefined;
  }

  /** Resolves a constant path. */
  resolveConst(from: FileInfo, scope: string[], segments: readonly string[], impl?: string): ConstEntry | undefined {
    const target = this.expand(from, scope, segments, impl);
    const name = target.rest[target.rest.length - 1];
    if (!name) return undefined;
    const candidates = this.constsByName.get(name) ?? [];
    if (candidates.length === 0) return undefined;
    return this.pick(candidates, from, scope, target, target.rest.slice(0, -1), (_candidate, q) => ({ score: 0, qualifiers: q }));
  }

  /**
   * Evaluates a string expression written at `path:line`. Unresolved parts become
   * {@link DYNAMIC_SEGMENT}; `complete` is false when any part was unresolved.
   */
  evalStr(expr: StrExpr, path: string, line: number, depth = 0): { value: string; complete: boolean } {
    const from = this.files.get(path);
    if ("s" in expr) return { value: expr.s, complete: true };
    if ("dyn" in expr || !from || depth > 6) return { value: DYNAMIC_SEGMENT, complete: false };
    if ("ref" in expr) {
      const found = this.resolveConst(from, this.scopeAt(path, line), expr.ref, this.fnAt(path, line)?.impl);
      return found ? this.evalStr(found.value, found.file.path, found.line, depth + 1) : { value: DYNAMIC_SEGMENT, complete: false };
    }
    if ("concat" in expr) {
      const parts = expr.concat.map((part) => this.evalStr(part, path, line, depth + 1));
      return { value: parts.map((part) => part.value).join(""), complete: parts.every((part) => part.complete) };
    }
    let out = "";
    let complete = true;
    let next = 0;
    const fmt = expr.fmt;
    for (let i = 0; i < fmt.length; i++) {
      const c = fmt[i];
      if (c === "{" && fmt[i + 1] === "{") {
        out += "{";
        i++;
      } else if (c === "}" && fmt[i + 1] === "}") {
        out += "}";
        i++;
      } else if (c === "{") {
        const close = fmt.indexOf("}", i);
        if (close < 0) break;
        const spec = (fmt.slice(i + 1, close).split(":")[0] ?? "").trim();
        let arg: StrExpr | undefined;
        if (spec === "") arg = expr.args[next++];
        else if (/^\d+$/.test(spec)) arg = expr.args[Number(spec)];
        else arg = expr.named?.[spec] ?? { ref: [spec] };
        const value = arg ? this.evalStr(arg, path, line, depth + 1) : { value: DYNAMIC_SEGMENT, complete: false };
        out += value.value;
        complete &&= value.complete;
        i = close;
      } else {
        out += c;
      }
    }
    return { value: out, complete };
  }

  /**
   * Calls made by a handler (its own calls, then those of the workspace functions it calls, up to
   * two levels), in source order, for the flow tracer.
   */
  trace(path: string, calls: readonly CallRef[], impl?: string, scope?: string[]): TraceCall[] {
    const out: TraceCall[] = [];
    const seen = new Set<string>();
    const emitted = new Set<string>();
    const visit = (file: FileInfo, fnScope: string[], fnImpl: string | undefined, list: readonly CallRef[], depth: number) => {
      for (const [name, line, kind] of list) {
        if (out.length >= MAX_TRACE) return;
        const source: SourceRef = { path: file.path, line };
        if (kind === 2) {
          const key = `${file.path}:${line}:${depth}`;
          if (!emitted.has(key)) {
            emitted.add(key);
            out.push({ source, name, depth });
          }
          continue;
        }
        const fn = kind === 1 ? this.resolveMethod(file, name, fnImpl) : this.resolveFn(file, fnScope, name.split("::"), fnImpl);
        if (!fn) {
          const key = `${file.path}:${line}:${depth}`;
          if (!emitted.has(key)) {
            emitted.add(key);
            out.push({ source, name, depth });
          }
          continue;
        }
        out.push({ source, target: { path: fn.file.path, line: fn.line, symbol: fn.name }, name: fn.impl ? `${fn.impl}::${fn.name}` : fn.name, depth });
        const key = `${fn.file.path}:${fn.line}`;
        if (depth < MAX_TRACE_DEPTH && !seen.has(key)) {
          seen.add(key);
          visit(fn.file, fn.mod, fn.impl, fn.calls, depth + 1);
        }
      }
    };
    const file = this.files.get(path);
    if (file) visit(file, scope ?? file.mod, impl, calls, 0);
    return out;
  }

  private arms?: Map<string, HandlerArm[]>;

  /**
   * Match arms that dispatch an enum variant, by `Enum::Variant`.
   * Arms inside the enum's own `impl` (helpers such as `fn name(&self)`) and pure data-mapping
   * matches where no arm in the enclosing function calls anything are left out; control-flow or
   * assignment arms (e.g. `Command::Shutdown => break`, `Command::SetFlag(v) => flag = v`) inside
   * a dispatching function are kept.
   */
  handlerArms(): Map<string, HandlerArm[]> {
    if (this.arms) return this.arms;
    const out = new Map<string, HandlerArm[]>();
    for (const file of [...this.files.values()].sort((a, b) => (a.path < b.path ? -1 : 1))) {
      const fns = this.fnsOf(file.path);
      const dispatching = new Set<string>();
      for (const arm of file.data.arms) {
        if (arm.c.length === 0) continue;
        const fn = arm.f !== undefined ? fns[arm.f] : undefined;
        if (fn?.impl === arm.e) continue;
        dispatching.add(`${arm.f ?? ""}\0${arm.e}`);
      }
      for (const arm of file.data.arms) {
        const fn = arm.f !== undefined ? fns[arm.f] : undefined;
        if (fn?.impl === arm.e) continue;
        if (arm.c.length === 0 && !dispatching.has(`${arm.f ?? ""}\0${arm.e}`)) continue;
        push(out, `${arm.e}::${arm.v}`, {
          crate: file.crate,
          source: { path: file.path, line: arm.l, ...(fn ? { symbol: fn.name } : {}) },
          calls: () => this.trace(file.path, arm.c, fn?.impl, fn?.mod ?? file.mod),
        });
      }
    }
    this.arms = out;
    return out;
  }

  /** Expression usages of `Enum::Variant` (constructions, i.e. callers), by `Enum::Variant`. */
  variantUsages(): Map<string, Array<{ crate: CrateInfo; source: SourceRef; fn: FnEntry }>> {
    if (this.usages) return this.usages;
    const out = new Map<string, Array<{ crate: CrateInfo; source: SourceRef; fn: FnEntry }>>();
    for (const file of [...this.files.values()].sort((a, b) => (a.path < b.path ? -1 : 1))) {
      for (const fn of this.fnsOf(file.path)) {
        for (const [name, line, kind] of fn.calls) {
          if (kind !== 2 || fn.impl === name.split("::")[0]) continue;
          push(out, name, { crate: file.crate, source: { path: file.path, line, symbol: fn.name }, fn });
        }
      }
    }
    this.usages = out;
    return out;
  }

  private usages?: Map<string, Array<{ crate: CrateInfo; source: SourceRef; fn: FnEntry }>>;

  /** Trace of a function's body. */
  traceFn(fn: FnEntry): TraceCall[] {
    return this.trace(fn.file.path, fn.calls, fn.impl, fn.mod);
  }

  // -------------------------------------------------------------------------
  // Imports
  // -------------------------------------------------------------------------

  /** Module file of an absolute module path in a crate (longest existing prefix; the crate root at worst). */
  moduleFile(crate: CrateInfo, mod: readonly string[]): string | undefined {
    const mods = this.modFiles.get(crate.id);
    if (!mods) return undefined;
    for (let n = mod.length; n >= 0; n--) {
      const file = mods.get(mod.slice(0, n).join("::"));
      if (file) return file;
    }
    return crate.libFile;
  }

  /** File-level imports from `use` paths and crate references (`other_crate::x`). */
  importEdges(): FileImportInput[] {
    const edges = new Map<string, FileImportInput>();
    const add = (from: string, to: string | undefined, line: number) => {
      if (!to || to === from) return;
      const key = `${from}\0${to}`;
      if (!edges.has(key)) edges.set(key, { from, to, line });
    };
    for (const file of [...this.files.values()].sort((a, b) => (a.path < b.path ? -1 : 1))) {
      for (const use of file.data.uses) {
        const scope = [...file.mod, ...use.m];
        const first = use.p[0];
        if (!first) continue;
        let crate: CrateInfo | undefined;
        let mod: string[] | undefined;
        if (first === "crate" || first === "self" || first === "super") {
          const target = this.expand(file, scope, [...use.p, "_"]);
          crate = target.crate;
          mod = [...target.base, ...target.rest.slice(0, -1)];
        } else if (this.crateByLib.has(first)) {
          crate = this.crateByLib.get(first);
          mod = use.p.slice(1);
        } else if (this.modFiles.get(file.crate.id)?.has([...scope, first].join("::"))) {
          crate = file.crate;
          mod = [...scope, ...use.p];
        }
        if (crate && mod) add(file.path, this.moduleFile(crate, use.g ? mod : mod), use.l);
      }
      for (const [root, line] of file.data.roots) {
        const crate = this.crateByLib.get(root);
        if (crate && crate !== file.crate) add(file.path, crate.libFile ?? this.moduleFile(crate, []), line);
      }
    }
    return [...edges.values()];
  }
}

function push<T>(map: Map<string, T[]>, key: string, value: T): void {
  let list = map.get(key);
  if (!list) map.set(key, (list = []));
  list.push(value);
}

function same(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((part, i) => part === b[i]);
}

/** Number of trailing segments of `qualifiers` matching the end of `mod`. */
function trailing(mod: readonly string[], qualifiers: readonly string[]): number {
  let n = 0;
  while (n < qualifiers.length && n < mod.length && mod[mod.length - 1 - n] === qualifiers[qualifiers.length - 1 - n]) n++;
  return n;
}

/** Module path of a file inside its crate. */
export function moduleOf(crate: CrateInfo, path: string): string[] {
  if (crate.libFile === path || crate.bins.has(path)) return [];
  const rel = crate.dir === "." ? path : path.slice(crate.dir.length + 1);
  const parts = rel.split("/");
  if (parts[0] === "src") parts.shift();
  if (parts[0] === "bin") {
    parts.shift();
    if (parts.length <= 1) return [];
    parts.shift();
  }
  const last = (parts.pop() ?? "").replace(/\.rs$/, "");
  if (last !== "mod" && last !== "lib" && last !== "main" && last !== "build") parts.push(last);
  return parts;
}

const cache = new WeakMap<ReadonlyFactStore, Promise<RustIndex>>();

/** The workspace's {@link RustIndex}, built once per extraction (shared by every Rust extractor). */
export function rustIndex(ctx: Pick<LinkCtx, "facts" | "workspaces" | "files" | "readFile">): Promise<RustIndex> {
  let index = cache.get(ctx.facts);
  if (!index) {
    index = buildIndex(ctx);
    cache.set(ctx.facts, index);
  }
  return index;
}

async function buildIndex(ctx: Pick<LinkCtx, "facts" | "workspaces" | "files" | "readFile">): Promise<RustIndex> {
  const files = new Set(ctx.files);
  const crates: CrateInfo[] = [];
  for (const workspace of ctx.workspaces) {
    if (!workspace.manifest.path.endsWith("Cargo.toml")) continue;
    let manifest: CargoManifest | undefined;
    try {
      manifest = parseCargoManifest(await ctx.readFile(workspace.manifest.path));
    } catch {
      manifest = undefined;
    }
    const dir = workspace.path;
    const base = dir === "." ? "" : `${dir}/`;
    const lib = manifest ? libName(manifest) : workspace.name.replace(/-/g, "_");
    const libFile = manifest?.lib?.path ? `${base}${manifest.lib.path.replace(/^\.\//, "")}` : `${base}src/lib.rs`;
    const bins = new Map<string, string>();
    if (manifest) for (const bin of defaultBins(manifest, dir, files)) bins.set(bin.path, bin.name);
    else if (files.has(`${base}src/main.rs`)) bins.set(`${base}src/main.rs`, workspace.name);
    const crate: CrateInfo = { id: workspace.id, name: workspace.name, lib, dir, workspace, bins, deps: new Set(workspace.dependencies) };
    if (manifest) crate.manifest = manifest;
    if (files.has(libFile)) crate.libFile = libFile;
    crates.push(crate);
  }
  return new RustIndex(crates, ctx.facts.query({ type: "rust.file" }));
}
