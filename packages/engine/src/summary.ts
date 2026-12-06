import type { TypeShape } from "@everdoc/ir";

/**
 * Symbolic, module-local value produced by the per-file summarizer. Symbols
 * reference module-scope names (`id`) and are resolved across modules later by
 * the program evaluator, which keeps every summary a pure function of one
 * file's content (and therefore cacheable by its git blob SHA).
 */
export type Sym =
  | { t: "lit"; v: string | number | boolean | null }
  | { t: "undef" }
  /** Module-scope identifier: top-level declaration, import, or global. */
  | { t: "id"; n: string }
  /** `require("m")` / `import("m")`. */
  | { t: "imp"; m: string }
  | { t: "param"; f: number; i: number; p: string[]; n: string }
  | { t: "mem"; o: Sym; p: string }
  | { t: "cmem"; o: Sym; k: Sym }
  | { t: "call"; c: Sym; a: Sym[]; nw?: 1; l: number }
  | { t: "obj"; e: SymEntry[]; l: number }
  | { t: "arr"; e: Sym[] }
  | { t: "spread"; s: Sym }
  | { t: "tpl"; q: string[]; e: Sym[] }
  | { t: "bin"; a: Sym; b: Sym }
  | { t: "alt"; o: Sym[] }
  | { t: "fn"; f: number }
  | { t: "cls"; n?: string; s?: Sym; l: number }
  | { t: "unk"; n?: string };

export type SymEntry =
  | { k: string; v: Sym; l?: number }
  | { ck: Sym; v: Sym; l?: number }
  | { s: Sym };

export interface ImportRec {
  local: string;
  source: string;
  /** Imported name, `default`, or `*` for namespaces. */
  imported: string;
  type?: 1;
  l: number;
}

export interface DepRec {
  source: string;
  type?: 1;
  dyn?: 1;
  l: number;
}

export interface ReexportRec {
  source: string;
  /** Imported name or `*`. */
  imported: string;
  /** Exported name or `*` (for `export * from`). */
  exported: string;
}

export interface DeclRec {
  k: "const" | "let" | "var" | "function" | "class" | "enum";
  l: number;
  col: number;
  el: number;
  x?: 1;
  v?: Sym;
}

export interface FnRec {
  n?: string;
  /** Parent function index, or -1 at module level. */
  p: number;
  l: number;
  col: number;
  el: number;
  ps: string[];
  /** Return values (arrow expression body or `return` statements). */
  r?: Sym[];
}

export interface CallRec {
  c: Sym;
  a: Sym[];
  l: number;
  col: number;
  f: number;
  nw?: 1;
  /** Discarded result: the call is the bare expression of an expression statement. */
  d?: 1;
}

export type RefCtx = "computed-key" | "computed-member" | "argument" | "property" | "element" | "other";

export interface RefRec {
  s: Sym;
  x: string;
  l: number;
  col: number;
  ctx: RefCtx;
  /** Callee of the enclosing call for `argument` references. */
  cc?: Sym;
  f: number;
}

export interface ComputedRec {
  k: Sym;
  kx: string;
  v: Sym;
  l: number;
  col: number;
  /** Callee of the call the object literal is an argument of. */
  oc?: Sym;
  f: number;
}

export interface MemberReadRec {
  s: Sym;
  l: number;
  col: number;
  f: number;
  /** Default value from `const { X = "d" } = process.env`. */
  d?: Sym;
}

export interface TypeRec {
  n: string;
  x?: 1;
  l: number;
  col: number;
  s: TypeShape;
}

export interface ModuleSummary {
  /** Summary format version (bumped whenever the summarizer changes). */
  v: number;
  imports: ImportRec[];
  deps: DepRec[];
  reexports: ReexportRec[];
  /** Exported name → local name (`default` may map to a synthesized `default` decl). */
  exports: Array<[string, string]>;
  decls: Array<[string, DeclRec]>;
  fns: FnRec[];
  calls: CallRec[];
  refs: RefRec[];
  computed: ComputedRec[];
  reads: MemberReadRec[];
  types: TypeRec[];
  /** Parse errors (first few), if any. */
  errors?: string[];
  /**
   * Bare package names whose workspace-ness influenced the summary (`pq`) and the
   * subset that were workspace packages (`pk`). A cached summary stays valid for
   * another workspace set as long as every `pq` name keeps its classification,
   * which lets channels share one cache.
   */
  pq?: string[];
  pk?: string[];
}

export const SUMMARY_VERSION = 9;

/** True when a cached summary was produced with the same workspace classification of its imports. */
export function summaryValidFor(summary: ModuleSummary, packages: ReadonlySet<string>): boolean {
  const local = new Set(summary.pk ?? []);
  for (const name of summary.pq ?? []) if (packages.has(name) !== local.has(name)) return false;
  return true;
}
