import type { Field, TypeShape } from "@everdoc/ir";
import { parseSync, rawTransferSupported } from "oxc-parser";
import { externalMatches, globalMatches, nameMatches, packageNameOf, type CompiledSinkPattern } from "@everdoc/sdk";
import {
  SUMMARY_VERSION,
  type CallRec,
  type ComputedRec,
  type DeclRec,
  type FnRec,
  type ModuleSummary,
  type RefCtx,
  type Sym,
  type SymEntry,
} from "./summary.js";

/* eslint-disable @typescript-eslint/no-explicit-any */
type Node = any;

const RAW_TRANSFER = (() => {
  try {
    return rawTransferSupported();
  } catch {
    return false;
  }
})();

/** Max symbolic nodes produced for a single value (larger values are truncated to `unk`). */
const SYM_BUDGET = 4000;
const SYM_DEPTH = 28;
const LOCAL_INLINE_DEPTH = 6;
/** Symbolic-node budgets: sink-candidate calls keep rich arguments, other calls stay small. */
const RICH_CALL_BUDGET = SYM_BUDGET;
const PLAIN_CALL_BUDGET = 96;
const RETURN_BUDGET = 240;
const CALLEE_BUDGET = 64;
const RICH_CALLEE_BUDGET = 800;
/** Plain (non-sink) call arguments only inline tiny locals such as constants. */
const PLAIN_INLINE_SIZE = 6;
/** Handler-map entries may reference locals such as `const list = Effect.fn("x")(function* () {})`. */
const HANDLER_INLINE_SIZE = 24;
/** Locals whose value is larger than this are not inlined at their use sites. */
const LOCAL_INLINE_SIZE = 96;

/**
 * Which call sites are worth recording. Calls into relative modules, analyzed
 * workspace packages, module-level functions, parameters, and globals are always
 * kept; calls into other packages only when they can match a sink.
 */
export interface Interest {
  sinks: readonly CompiledSinkPattern[];
  /** Package names of analyzed workspaces. */
  packages: readonly string[];
}

export const NO_INTEREST: Interest = { sinks: [], packages: [] };

const interestCaches = new WeakMap<Interest, Map<string, boolean>>();
function interestCache(interest: Interest): Map<string, boolean> {
  let cache = interestCaches.get(interest);
  if (!cache) interestCaches.set(interest, (cache = new Map()));
  return cache;
}
const EXCERPT = 120;

const SCREAMING = /^[A-Z][A-Z0-9_]*[A-Z0-9]$/;
/** Globals whose calls carry no architectural meaning. */
const NOISE_GLOBALS = new Set([
  "console",
  "Math",
  "JSON",
  "Array",
  "Number",
  "String",
  "Boolean",
  "Date",
  "Symbol",
  "Reflect",
  "Promise",
  "RegExp",
  "Error",
  "TypeError",
  "Map",
  "Set",
  "WeakMap",
  "WeakSet",
  "parseInt",
  "parseFloat",
  "isNaN",
  "BigInt",
  "encodeURIComponent",
  "decodeURIComponent",
  "structuredClone",
  "queueMicrotask",
  "setTimeout",
  "clearTimeout",
  "clearInterval",
]);

const SKIP_KEYS = new Set([
  "type",
  "start",
  "end",
  "range",
  "loc",
  "typeAnnotation",
  "typeArguments",
  "typeParameters",
  "returnType",
  "superTypeArguments",
  "implements",
  "decorators",
]);

type Binding =
  | { kind: "top" }
  | { kind: "sym"; sym: Sym }
  | { kind: "local"; init: Node; path: Array<string | number>; scopes: Scope[]; sym?: Sym; size?: number; busy?: boolean };

interface Scope {
  names: Map<string, Binding>;
}

export function languageOf(path: string): "ts" | "tsx" | "js" | "jsx" {
  if (/\.tsx$/i.test(path)) return "tsx";
  if (/\.[cm]?ts$/i.test(path)) return "ts";
  if (/\.jsx$/i.test(path)) return "jsx";
  return "js";
}

/** Parses one JS/TS module and returns its symbolic summary. Pure function of `(path, text)`. */
export function summarizeModule(path: string, text: string, interest: Interest = NO_INTEREST): ModuleSummary {
  const lang = languageOf(path);
  let program: Node;
  let errors: string[] = [];
  try {
    const result = parseSync(path, text, {
      lang,
      sourceType: "unambiguous",
      preserveParens: false,
      ...(RAW_TRANSFER ? { experimentalRawTransfer: true } : {}),
    } as Parameters<typeof parseSync>[2]);
    program = result.program;
    errors = result.errors.slice(0, 3).map((error) => error.message);
  } catch (error) {
    return emptySummary([(error as Error).message]);
  }
  const summarizer = new Summarizer(text, interest);
  summarizer.run(program);
  const out = summarizer.out;
  if (errors.length > 0) out.errors = errors;
  if (summarizer.queried.size > 0) {
    out.pq = [...summarizer.queried.keys()].sort();
    const local = [...summarizer.queried.entries()].filter(([, isLocal]) => isLocal).map(([name]) => name).sort();
    if (local.length > 0) out.pk = local;
  }
  return out;
}

function emptySummary(errors?: string[]): ModuleSummary {
  return {
    v: SUMMARY_VERSION,
    imports: [],
    deps: [],
    reexports: [],
    exports: [],
    decls: [],
    fns: [],
    calls: [],
    refs: [],
    computed: [],
    reads: [],
    types: [],
    ...(errors && errors.length > 0 ? { errors } : {}),
  };
}

class Summarizer {
  readonly out: ModuleSummary = emptySummary();
  private readonly lineStarts: number[];
  private readonly scopes: Scope[] = [];
  private readonly fnStack: number[] = [];
  private readonly fnIndex = new Map<Node, number>();
  private readonly fnNames = new Map<Node, string>();
  private readonly discardedCalls = new Set<Node>();
  private readonly decls = new Map<string, DeclRec>();
  private readonly exportsMap = new Map<string, string>();
  private budget = 0;
  /** Max size of a local value inlined at a use site (see {@link sym}). */
  private inlineCap = LOCAL_INLINE_SIZE;
  private readonly importMap = new Map<string, { source: string; imported: string }>();
  private readonly packages: ReadonlySet<string>;

  constructor(
    private readonly text: string,
    private readonly interest: Interest,
  ) {
    this.packages = new Set(interest.packages);
    const starts = [0];
    for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) starts.push(i + 1);
    this.lineStarts = starts;
  }

  // -------------------------------------------------------------------------
  // Positions
  // -------------------------------------------------------------------------

  private pos(offset: number): [number, number] {
    let lo = 0;
    let hi = this.lineStarts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if ((this.lineStarts[mid] as number) <= offset) lo = mid;
      else hi = mid - 1;
    }
    return [lo + 1, offset - (this.lineStarts[lo] as number) + 1];
  }

  private line(node: Node): number {
    return this.pos(node?.start ?? 0)[0];
  }

  private excerpt(node: Node): string {
    const raw = this.text.slice(node.start, node.end).replace(/\s+/g, " ");
    return raw.length > EXCERPT ? `${raw.slice(0, EXCERPT - 1)}…` : raw;
  }

  private get currentFn(): number {
    return this.fnStack.length > 0 ? (this.fnStack[this.fnStack.length - 1] as number) : -1;
  }

  // -------------------------------------------------------------------------
  // Entry
  // -------------------------------------------------------------------------

  run(program: Node): void {
    const top: Scope = { names: new Map() };
    this.scopes.push(top);
    const body: Node[] = program.body ?? [];
    for (const statement of body) this.declareTop(statement, top);
    for (const statement of body) this.topStatement(statement);
    for (const statement of body) this.walk(statement, program, "body");
    this.out.decls = [...this.decls.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    this.out.exports = [...this.exportsMap.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  }

  /** First pass: registers every module-scope name so lookups resolve to `id`. */
  private declareTop(statement: Node, top: Scope): void {
    const decl = statement.type === "ExportNamedDeclaration" || statement.type === "ExportDefaultDeclaration" ? statement.declaration : statement;
    if (!decl) return;
    switch (decl.type) {
      case "ImportDeclaration":
        for (const spec of decl.specifiers ?? []) top.names.set(spec.local.name, { kind: "top" });
        break;
      case "VariableDeclaration":
        for (const declarator of decl.declarations) for (const name of patternNames(declarator.id)) top.names.set(name, { kind: "top" });
        break;
      case "FunctionDeclaration":
      case "ClassDeclaration":
      case "TSEnumDeclaration":
        if (decl.id?.name) top.names.set(decl.id.name, { kind: "top" });
        if (decl.type === "FunctionDeclaration") this.reserveFn(decl, decl.id?.name);
        break;
    }
  }

  /** Second pass: imports, exports, and declaration values. */
  private topStatement(statement: Node): void {
    switch (statement.type) {
      case "ImportDeclaration": {
        const typeOnly = statement.importKind === "type";
        const source = statement.source.value as string;
        this.out.deps.push({ source, ...(typeOnly ? { type: 1 as const } : {}), l: this.line(statement) });
        for (const spec of statement.specifiers ?? []) {
          const imported =
            spec.type === "ImportDefaultSpecifier"
              ? "default"
              : spec.type === "ImportNamespaceSpecifier"
                ? "*"
                : (spec.imported?.name ?? spec.imported?.value ?? spec.local.name);
          const specType = typeOnly || spec.importKind === "type";
          this.importMap.set(spec.local.name, { source, imported });
          this.out.imports.push({ local: spec.local.name, source, imported, ...(specType ? { type: 1 as const } : {}), l: this.line(spec) });
        }
        return;
      }
      case "ExportNamedDeclaration": {
        if (statement.source) {
          const source = statement.source.value as string;
          const typeOnly = statement.exportKind === "type";
          this.out.deps.push({ source, ...(typeOnly ? { type: 1 as const } : {}), l: this.line(statement) });
          for (const spec of statement.specifiers ?? []) {
            this.out.reexports.push({ source, imported: nameOf(spec.local), exported: nameOf(spec.exported) });
          }
          return;
        }
        if (statement.declaration) {
          this.topDeclaration(statement.declaration, true);
        }
        for (const spec of statement.specifiers ?? []) this.exportsMap.set(nameOf(spec.exported), nameOf(spec.local));
        return;
      }
      case "ExportDefaultDeclaration": {
        const decl = statement.declaration;
        if ((decl.type === "FunctionDeclaration" || decl.type === "ClassDeclaration") && decl.id?.name) {
          this.topDeclaration(decl, false);
          this.exportsMap.set("default", decl.id.name);
        } else if (decl.type === "Identifier") {
          this.exportsMap.set("default", decl.name);
        } else {
          if (decl.type === "FunctionDeclaration" || decl.type === "ArrowFunctionExpression" || decl.type === "FunctionExpression") {
            this.fnNames.set(decl, "default");
          }
          this.setDecl("default", "const", decl, this.symTop(decl), false);
          this.exportsMap.set("default", "default");
        }
        return;
      }
      case "ExportAllDeclaration": {
        const source = statement.source.value as string;
        this.out.deps.push({ source, ...(statement.exportKind === "type" ? { type: 1 as const } : {}), l: this.line(statement) });
        this.out.reexports.push({ source, imported: "*", exported: statement.exported ? nameOf(statement.exported) : "*" });
        return;
      }
      case "TSExportAssignment":
        this.setDecl("default", "const", statement, this.symTop(statement.expression), false);
        this.exportsMap.set("default", "default");
        return;
      case "ExpressionStatement":
        this.commonJsExport(statement.expression);
        return;
      default:
        this.topDeclaration(statement, false);
    }
  }

  private topDeclaration(decl: Node, exported: boolean): void {
    switch (decl.type) {
      case "VariableDeclaration": {
        for (const declarator of decl.declarations) {
          const init = declarator.init;
          if (declarator.id.type === "Identifier") {
            const name = declarator.id.name as string;
            if (init && isFunctionNode(unwrap(init))) this.fnNames.set(unwrap(init), name);
            const requireSource = init ? requireOf(init) : undefined;
            if (requireSource !== undefined) {
              this.out.imports.push({ local: name, source: requireSource, imported: "*", l: this.line(declarator) });
              this.importMap.set(name, { source: requireSource, imported: "*" });
              this.out.deps.push({ source: requireSource, l: this.line(declarator) });
            }
            this.setDecl(name, decl.kind, declarator, init ? this.symTop(init) : { t: "undef" }, exported);
          } else {
            const requireSource = init ? requireOf(init) : undefined;
            if (requireSource !== undefined) this.out.deps.push({ source: requireSource, l: this.line(declarator) });
            const base = init ? this.symTop(init) : ({ t: "unk" } as Sym);
            for (const [name, path, node] of patternBindings(declarator.id)) {
              if (requireSource !== undefined && path.length === 1 && typeof path[0] === "string") {
                this.out.imports.push({ local: name, source: requireSource, imported: path[0], l: this.line(node) });
                this.importMap.set(name, { source: requireSource, imported: path[0] });
              }
              this.setDecl(name, decl.kind, node, applyPath(base, path), exported);
            }
            if (init) this.recordDestructuredReads(declarator.id, base);
          }
        }
        return;
      }
      case "FunctionDeclaration":
        if (decl.id?.name) this.setDecl(decl.id.name, "function", decl, { t: "fn", f: this.reserveFn(decl, decl.id.name) }, exported);
        return;
      case "ClassDeclaration":
        if (decl.id?.name) this.setDecl(decl.id.name, "class", decl, this.classSym(decl), exported);
        return;
      case "TSEnumDeclaration": {
        const members: Node[] = decl.body?.members ?? decl.members ?? [];
        let next = 0;
        const entries: SymEntry[] = [];
        for (const member of members) {
          const key = nameOf(member.id);
          let value: Sym;
          if (member.initializer) {
            value = this.symTop(member.initializer);
            if (value.t === "lit" && typeof value.v === "number") next = value.v + 1;
          } else {
            value = { t: "lit", v: next++ };
          }
          entries.push({ k: key, v: value });
        }
        this.setDecl(decl.id.name, "enum", decl, { t: "obj", e: entries, l: this.line(decl) }, exported);
        return;
      }
      case "TSTypeAliasDeclaration":
        this.out.types.push({
          n: decl.id.name,
          ...(exported ? { x: 1 as const } : {}),
          l: this.line(decl),
          col: this.pos(decl.start)[1],
          s: this.typeShape(decl.typeAnnotation, 0),
        });
        return;
      case "TSInterfaceDeclaration": {
        const object = this.interfaceShape(decl.body?.body ?? []);
        const bases: TypeShape[] = (decl.extends ?? []).map((heritage: Node) => ({
          kind: "ref",
          name: this.qualifiedName(heritage.expression),
        }));
        this.out.types.push({
          n: decl.id.name,
          ...(exported ? { x: 1 as const } : {}),
          l: this.line(decl),
          col: this.pos(decl.start)[1],
          s: bases.length > 0 ? { kind: "intersection", members: [...bases, object] } : object,
        });
        return;
      }
    }
  }

  private commonJsExport(expression: Node): void {
    if (expression?.type !== "AssignmentExpression" || expression.operator !== "=") return;
    const left = expression.left;
    const chain = memberChain(left);
    if (!chain) return;
    if (chain.join(".") === "module.exports") {
      this.setDecl("default", "const", expression, this.symTop(expression.right), false);
      this.exportsMap.set("default", "default");
    } else if ((chain[0] === "exports" && chain.length === 2) || (chain[0] === "module" && chain[1] === "exports" && chain.length === 3)) {
      const name = chain[chain.length - 1] as string;
      this.setDecl(name, "const", expression, this.symTop(expression.right), false);
      this.exportsMap.set(name, name);
    }
  }

  private setDecl(name: string, kind: DeclRec["k"], node: Node, value: Sym, exported: boolean): void {
    const [l, col] = this.pos(node.start);
    const rec: DeclRec = { k: kind, l, col, el: this.pos(Math.max(node.start, node.end - 1))[0], v: value };
    if (exported) {
      rec.x = 1;
      this.exportsMap.set(name, name);
    }
    this.decls.set(name, rec);
  }

  private classSym(node: Node): Sym {
    const sym: Sym = { t: "cls", l: this.line(node) };
    if (node.id?.name) sym.n = node.id.name;
    if (node.superClass) sym.s = this.symTop(node.superClass);
    return sym;
  }

  // -------------------------------------------------------------------------
  // Functions
  // -------------------------------------------------------------------------

  private reserveFn(node: Node, name?: string): number {
    let index = this.fnIndex.get(node);
    if (index === undefined) {
      index = this.out.fns.length;
      this.fnIndex.set(node, index);
      const [l, col] = this.pos(node.start);
      this.out.fns.push({ p: -1, l, col, el: this.pos(Math.max(node.start, node.end - 1))[0], ps: [] });
    }
    if (name && !this.fnNames.has(node)) this.fnNames.set(node, name);
    return index;
  }

  private walkFunction(node: Node): void {
    const index = this.reserveFn(node);
    const rec = this.out.fns[index] as FnRec;
    rec.p = this.currentFn;
    const name = this.fnNames.get(node) ?? node.id?.name;
    if (name) rec.n = name;
    const scope: Scope = { names: new Map() };
    const params: Node[] = node.params ?? [];
    rec.ps = params.map((param) => paramLabel(param));
    params.forEach((param, i) => {
      const target = param.type === "TSParameterProperty" ? param.parameter : param;
      for (const [bindingName, path] of patternBindings(target)) {
        scope.names.set(bindingName, {
          kind: "sym",
          sym: { t: "param", f: index, i, p: path.map(String), n: bindingName },
        });
      }
    });
    if (node.id?.name && node.type === "FunctionExpression") {
      scope.names.set(node.id.name, { kind: "sym", sym: { t: "fn", f: index } });
    }
    this.scopes.push(scope);
    this.fnStack.push(index);
    try {
      for (const param of params) this.walk(param, node, "params");
      const body = node.body;
      if (body?.type === "BlockStatement" || body?.type === "FunctionBody") {
        this.prescan(body.body ?? body.statements ?? [], scope);
        for (const statement of body.body ?? body.statements ?? []) this.walk(statement, body, "body");
      } else if (body) {
        rec.r = [this.sym(body, RETURN_BUDGET)];
        this.walk(body, node, "body");
      }
    } finally {
      this.fnStack.pop();
      this.scopes.pop();
    }
  }

  /** Registers block-scoped declarations before walking a block (hoisting). */
  private prescan(statements: Node[], scope: Scope): void {
    for (const statement of statements) {
      const decl = statement?.type === "ExportNamedDeclaration" ? statement.declaration : statement;
      if (!decl) continue;
      if (decl.type === "VariableDeclaration") {
        for (const declarator of decl.declarations) {
          if (declarator.init && declarator.id.type === "Identifier" && isFunctionNode(unwrap(declarator.init))) {
            this.fnNames.set(unwrap(declarator.init), declarator.id.name);
          }
          for (const [name, path] of patternBindings(declarator.id)) {
            scope.names.set(name, declarator.init
              ? { kind: "local", init: declarator.init, path, scopes: [...this.scopes] }
              : { kind: "sym", sym: { t: "unk", n: name } });
          }
        }
      } else if (decl.type === "FunctionDeclaration" && decl.id?.name) {
        scope.names.set(decl.id.name, { kind: "sym", sym: { t: "fn", f: this.reserveFn(decl, decl.id.name) } });
      } else if (decl.type === "ClassDeclaration" && decl.id?.name) {
        scope.names.set(decl.id.name, { kind: "sym", sym: { t: "cls", n: decl.id.name, l: this.line(decl) } });
      }
    }
  }

  // -------------------------------------------------------------------------
  // Traversal
  // -------------------------------------------------------------------------

  private walk(node: Node, parent: Node, key: string): void {
    if (node === null || typeof node !== "object") return;
    if (Array.isArray(node)) {
      for (const item of node) this.walk(item, parent, key);
      return;
    }
    const type: string | undefined = node.type;
    if (type === undefined) return;
    if (type.startsWith("TS") && type !== "TSAsExpression" && type !== "TSSatisfiesExpression" && type !== "TSNonNullExpression" && type !== "TSTypeAssertion" && type !== "TSInstantiationExpression" && type !== "TSParameterProperty" && type !== "TSExportAssignment" && type !== "TSModuleDeclaration" && type !== "TSModuleBlock" && type !== "TSEnumDeclaration") {
      return;
    }

    switch (type) {
      case "FunctionDeclaration":
      case "FunctionExpression":
      case "ArrowFunctionExpression":
        this.walkFunction(node);
        return;
      case "BlockStatement":
      case "StaticBlock": {
        const scope: Scope = { names: new Map() };
        this.scopes.push(scope);
        try {
          this.prescan(node.body ?? [], scope);
          for (const statement of node.body ?? []) this.walk(statement, node, "body");
        } finally {
          this.scopes.pop();
        }
        return;
      }
      case "ForStatement":
      case "ForInStatement":
      case "ForOfStatement":
      case "CatchClause":
      case "SwitchStatement": {
        const scope: Scope = { names: new Map() };
        const declared = node.init ?? node.left;
        if (declared?.type === "VariableDeclaration") {
          for (const declarator of declared.declarations) for (const name of patternNames(declarator.id)) scope.names.set(name, { kind: "sym", sym: { t: "unk", n: name } });
        }
        if (node.param) for (const name of patternNames(node.param)) scope.names.set(name, { kind: "sym", sym: { t: "unk", n: name } });
        this.scopes.push(scope);
        try {
          this.walkChildren(node);
        } finally {
          this.scopes.pop();
        }
        return;
      }
      case "ClassDeclaration":
      case "ClassExpression":
        this.walkClass(node);
        return;
      case "ReturnStatement": {
        const fn = this.currentFn;
        if (fn >= 0 && node.argument) {
          const rec = this.out.fns[fn] as FnRec;
          if ((rec.r?.length ?? 0) < 6) (rec.r ??= []).push(this.sym(node.argument, RETURN_BUDGET));
        }
        break;
      }
      case "ExpressionStatement": {
        const discarded = bareCall(node.expression);
        if (discarded) this.discardedCalls.add(discarded);
        break;
      }
      case "VariableDeclarator": {
        if (this.scopes.length > 1 && node.init && node.id?.type === "ObjectPattern") {
          this.recordDestructuredReads(node.id, this.sym(node.init));
        }
        if (node.init) this.walk(node.init, node, "init");
        this.walk(node.id, node, "id");
        return;
      }
      case "CallExpression":
      case "NewExpression":
        this.recordCall(node);
        break;
      case "ObjectExpression":
        this.recordComputed(node, parent, key);
        break;
      case "MemberExpression":
        this.recordMember(node, parent, key);
        break;
      case "Identifier":
        this.recordIdentifier(node, parent, key);
        return;
      case "Property":
        if (node.value && isFunctionNode(node.value) && !node.computed) this.fnNames.set(node.value, nameOf(node.key));
        if (node.computed) this.walk(node.key, node, "key");
        this.walk(node.value, node, "value");
        return;
      case "MethodDefinition":
      case "PropertyDefinition":
      case "AccessorProperty":
        if (node.value && isFunctionNode(node.value) && !node.computed) this.fnNames.set(node.value, nameOf(node.key));
        if (node.computed) this.walk(node.key, node, "key");
        this.walk(node.value, node, "value");
        return;
    }
    this.walkChildren(node);
  }

  private walkChildren(node: Node): void {
    for (const childKey in node) {
      if (SKIP_KEYS.has(childKey)) continue;
      const child = node[childKey];
      if (child !== null && typeof child === "object") this.walk(child, node, childKey);
    }
  }

  private walkClass(node: Node): void {
    if (node.superClass) this.walk(node.superClass, node, "superClass");
    const className = node.id?.name as string | undefined;
    for (const member of node.body?.body ?? []) {
      if ((member.type === "MethodDefinition" || member.type === "PropertyDefinition") && member.value && isFunctionNode(member.value) && !member.computed) {
        this.fnNames.set(member.value, className ? `${className}.${nameOf(member.key)}` : nameOf(member.key));
      }
      this.walk(member, node.body, "body");
    }
  }

  // -------------------------------------------------------------------------
  // Records
  // -------------------------------------------------------------------------

  private recordCall(node: Node): void {
    const callee = unwrap(node.callee);
    if (callee?.type === "Super" || callee?.type === "Import") return;
    let c = this.sym(callee, CALLEE_BUDGET);
    // A long builder chain can exhaust the small callee budget before reaching its receiver; retry with the
    // rich budget instead of dropping the call (`handlers.handle("a", f)...handle("z", g)`).
    if (symRoot(c).t === "unk" && callee?.type === "MemberExpression" && isCallNode(unwrap(callee.object))) c = this.sym(callee, RICH_CALLEE_BUDGET);
    const root = symRoot(c);
    if (root.t === "unk" || root.t === "lit" || root.t === "undef") return;
    if (root.t === "id" && NOISE_GLOBALS.has(root.n) && !this.isBound(root.n)) return;
    if (callee.type === "Identifier" && callee.name === "require" && !this.isBound("require")) return;
    const first = unwrap(node.arguments?.[0]);
    const keyed = first?.type === "Literal" ? typeof first.value === "string" : first?.type === "TemplateLiteral" || (first?.type === "MemberExpression" && SCREAMING.test(memberRootNode(first)?.name ?? ""));
    const interest = this.interesting(c, keyed);
    if (interest === false) return;
    // Sink candidates keep long builder chains (`program.command(...).option(...)`) in the callee.
    const callee2 = interest === "rich" ? this.sym(callee, RICH_CALLEE_BUDGET) : c;
    const [l, col] = this.pos(node.start);
    const budget = interest === "rich" ? RICH_CALL_BUDGET : PLAIN_CALL_BUDGET;
    let used = 0;
    const args = (node.arguments ?? []).map((arg: Node) => {
      // Handler maps (`group.of({ a: fn, b: fn })`) keep every entry even on plain calls.
      if (interest !== "rich" && isHandlerMap(arg)) return this.sym(arg, RICH_CALL_BUDGET, HANDLER_INLINE_SIZE);
      if (used >= budget) return { t: "unk" } as Sym;
      const limit = budget - used;
      const value = this.sym(arg, limit, interest === "rich" ? LOCAL_INLINE_SIZE : PLAIN_INLINE_SIZE);
      used += Math.max(1, this.budget - (SYM_BUDGET - limit));
      return value;
    });
    const rec: CallRec = { c: callee2, a: args, l, col, f: this.currentFn };
    if (node.type === "NewExpression") rec.nw = 1;
    if (this.discardedCalls.has(node)) rec.d = 1;
    this.out.calls.push(rec);
    // Dynamic `import("x")` and `require("x")` inside functions still count as dependencies.
  }

  private recordComputed(node: Node, parent: Node, key: string): void {
    let owner: Sym | undefined;
    if ((parent?.type === "CallExpression" || parent?.type === "NewExpression") && key === "arguments") {
      owner = this.sym(unwrap(parent.callee), CALLEE_BUDGET);
    }
    for (const prop of node.properties ?? []) {
      if (prop.type !== "Property" || !prop.computed) continue;
      const [l, col] = this.pos(prop.start);
      const rec: ComputedRec = { k: this.sym(prop.key), kx: this.excerpt(prop.key), v: this.sym(prop.value), l, col, f: this.currentFn };
      if (owner) rec.oc = owner;
      this.out.computed.push(rec);
    }
  }

  private recordMember(node: Node, parent: Node, key: string): void {
    if (parent?.type === "MemberExpression" && key === "object") return;
    if ((parent?.type === "CallExpression" || parent?.type === "NewExpression") && key === "callee") return;
    if (parent?.type === "AssignmentExpression" && key === "left") return;
    if (parent?.type === "ChainExpression") return;
    const rootNode = memberRootNode(node);
    if (!rootNode) return;
    if (rootNode.type === "MetaProperty" || (rootNode.type === "Identifier" && !this.isBound(rootNode.name))) {
      if (memberDepth(node) >= 2) {
        const [l, col] = this.pos(node.start);
        this.out.reads.push({ s: this.sym(node), l, col, f: this.currentFn });
      }
      return;
    }
    if (rootNode.type !== "Identifier") return;
    const binding = this.lookup(rootNode.name);
    if (binding?.kind !== "top") return;
    const ctx = refContext(parent, key);
    if (!SCREAMING.test(rootNode.name) && ctx !== "computed-key" && ctx !== "computed-member") return;
    this.pushRef(node, parent, ctx);
  }

  private recordIdentifier(node: Node, parent: Node, key: string): void {
    if (!SCREAMING.test(node.name)) return;
    const ctx = refContext(parent, key);
    if (ctx === "other") return;
    if (parent?.type === "Property" && key === "key" && !parent.computed) return;
    if (parent?.type === "MemberExpression" && key === "property" && !parent.computed) return;
    if (this.lookup(node.name)?.kind !== "top") return;
    this.pushRef(node, parent, ctx);
  }

  private pushRef(node: Node, parent: Node, ctx: RefCtx): void {
    const [l, col] = this.pos(node.start);
    const rec = { s: this.sym(node), x: this.excerpt(node), l, col, ctx, f: this.currentFn } as ModuleSummary["refs"][number];
    if (ctx === "argument") rec.cc = this.sym(unwrap(parent.callee), CALLEE_BUDGET);
    this.out.refs.push(rec);
  }

  private recordDestructuredReads(pattern: Node, base: Sym): void {
    const root = symRoot(base);
    if (root.t !== "id" || this.isBound(root.n)) return;
    if (pattern.type !== "ObjectPattern") return;
    for (const prop of pattern.properties ?? []) {
      if (prop.type !== "Property" || prop.computed) continue;
      const name = nameOf(prop.key);
      const [l, col] = this.pos(prop.start);
      const rec: ModuleSummary["reads"][number] = { s: { t: "mem", o: base, p: name }, l, col, f: this.currentFn };
      if (prop.value?.type === "AssignmentPattern") rec.d = this.sym(prop.value.right);
      this.out.reads.push(rec);
    }
  }

  /** Bare package names asked about, and whether each was a workspace package. */
  readonly queried = new Map<string, boolean>();

  private isLocalModule(source: string): boolean {
    if (source.startsWith(".") || source.startsWith("/") || source.startsWith("~") || source.startsWith("#")) return true;
    const name = packageNameOf(source);
    if (name === undefined) return false;
    const local = this.packages.has(name);
    this.queried.set(name, local);
    return local;
  }

  private externalInteresting(module: string, path: string[]): boolean {
    const cache = interestCache(this.interest);
    const key = `${module}#${path.join(".")}`;
    let hit = cache.get(key);
    if (hit === undefined) {
      hit = false;
      for (const sink of this.interest.sinks) {
        if (externalMatches(sink, module, path)) {
          hit = true;
          break;
        }
      }
      cache.set(key, hit);
    }
    return hit;
  }

  /** Name/global sink matches for unresolved receivers, cached per interest. */
  private nameInteresting(full: string[], globals: boolean): boolean {
    const cache = interestCache(this.interest);
    const key = `${globals ? "g" : "n"}\0${full.join(".")}`;
    let hit = cache.get(key);
    if (hit === undefined) {
      hit = false;
      for (const sink of this.interest.sinks) {
        if (nameMatches(sink, full) || (globals && globalMatches(sink, full))) {
          hit = true;
          break;
        }
      }
      cache.set(key, hit);
    }
    return hit;
  }

  /** Decides whether a call is recorded (see {@link Interest}); `rich` keeps large arguments. */
  private interesting(callee: Sym, keyed = false): boolean | "rich" {
    const path: string[] = [];
    let current = callee;
    // Bounded by the callee budget: a recorded callee never has more nodes than that.
    for (let guard = 0; guard < RICH_CALLEE_BUDGET; guard++) {
      if (current.t === "mem") {
        path.unshift(current.p);
        current = current.o;
      } else if (current.t === "cmem") {
        path.unshift("?");
        current = current.o;
      } else if (current.t === "call") {
        current = current.c;
      } else {
        break;
      }
    }
    switch (current.t) {
      case "param": {
        const full = [current.n, ...path];
        if (this.nameInteresting(full, false)) return "rich";
        // Keyed registrations on injected receivers (`handlers.handle("name", fn)`).
        return keyed === true;
      }
      case "imp":
        if (this.externalInteresting(current.m, path)) return "rich";
        return this.isLocalModule(current.m);
      case "id": {
        const name = current.n;
        const imported = this.importMap.get(name);
        if (imported) {
          if (this.externalInteresting(imported.source, imported.imported === "*" ? path : [imported.imported, ...path])) return "rich";
          return this.isLocalModule(imported.source);
        }
        if (this.decls.has(name) || this.scopes[0]?.names.has(name)) return true;
        if (NOISE_GLOBALS.has(name)) return false;
        if (this.nameInteresting([name, ...path], true)) return "rich";
        return true;
      }
      case "unk": {
        if (!current.n) return false;
        return this.nameInteresting([current.n, ...path], true) ? "rich" : false;
      }
      default:
        return false;
    }
  }

  // -------------------------------------------------------------------------
  // Scopes
  // -------------------------------------------------------------------------

  private lookup(name: string, scopes: Scope[] = this.scopes): Binding | undefined {
    for (let i = scopes.length - 1; i >= 0; i--) {
      const binding = (scopes[i] as Scope).names.get(name);
      if (binding) return binding;
    }
    return undefined;
  }

  private isBound(name: string): boolean {
    return this.lookup(name) !== undefined;
  }

  // -------------------------------------------------------------------------
  // Symbolic values
  // -------------------------------------------------------------------------

  /** Converts an expression using the current scope chain. */
  private sym(node: Node, limit = SYM_BUDGET, inlineCap = LOCAL_INLINE_SIZE): Sym {
    this.budget = SYM_BUDGET - limit;
    this.inlineCap = inlineCap;
    return this.toSym(node, this.scopes, 0, 0);
  }

  /** Converts a module-level expression (only module-scope names are visible). */
  private symTop(node: Node): Sym {
    this.budget = 0;
    return this.toSym(node, this.scopes.slice(0, 1), 0, 0);
  }

  private toSym(node: Node, scopes: Scope[], depth: number, inline: number): Sym {
    if (!node) return { t: "undef" };
    if (++this.budget > SYM_BUDGET || depth > SYM_DEPTH) return { t: "unk" };
    const next = depth + 1;
    switch (node.type) {
      case "Literal":
        if (node.regex || node.bigint !== undefined) return { t: "unk", n: this.excerpt(node) };
        return { t: "lit", v: node.value as string | number | boolean | null };
      case "StringLiteral":
      case "NumericLiteral":
      case "BooleanLiteral":
        return { t: "lit", v: node.value };
      case "NullLiteral":
        return { t: "lit", v: null };
      case "TemplateLiteral": {
        const q = (node.quasis ?? []).map((quasi: Node) => (quasi.value?.cooked ?? quasi.value?.raw ?? "") as string);
        const e = (node.expressions ?? []).map((expr: Node) => this.toSym(expr, scopes, next, inline));
        if (e.length === 0) return { t: "lit", v: q[0] ?? "" };
        return { t: "tpl", q, e };
      }
      case "Identifier": {
        const name = node.name as string;
        if (name === "undefined" && !this.lookup(name, scopes)) return { t: "undef" };
        const binding = this.lookup(name, scopes);
        if (!binding || binding.kind === "top") return { t: "id", n: name };
        if (binding.kind === "sym") return binding.sym;
        if (binding.sym) {
          if ((binding.size ?? 1) > this.inlineCap) return { t: "unk", n: name };
          this.budget += binding.size ?? 1;
          return this.budget > SYM_BUDGET ? { t: "unk", n: name } : binding.sym;
        }
        if (binding.busy || inline >= LOCAL_INLINE_DEPTH) return { t: "unk", n: name };
        binding.busy = true;
        try {
          const saved = this.budget;
          const savedCap = this.inlineCap;
          this.budget = 0;
          this.inlineCap = LOCAL_INLINE_SIZE;
          const base = this.toSym(binding.init, binding.scopes, 0, inline + 1);
          this.budget = saved;
          this.inlineCap = savedCap;
          const value = applyPath(base, binding.path);
          const size = symSize(value, LOCAL_INLINE_SIZE);
          binding.sym = size > LOCAL_INLINE_SIZE ? { t: "unk", n: name } : value;
          binding.size = size > LOCAL_INLINE_SIZE ? 1 : size;
          if (binding.size > this.inlineCap) return { t: "unk", n: name };
          this.budget += binding.size;
          return this.budget > SYM_BUDGET ? { t: "unk", n: name } : binding.sym;
        } finally {
          binding.busy = false;
        }
      }
      case "ThisExpression":
        return { t: "unk", n: "this" };
      case "MetaProperty":
        return { t: "id", n: `${node.meta?.name ?? "import"}.${node.property?.name ?? "meta"}` };
      case "MemberExpression": {
        // Builder chains (`a.b(...).c(...).d`) are linear, not nested: their spine does not deepen the value,
        // so long chains such as `handlers.handle("a", f).handle("b", g)...` keep their root receiver.
        const object = this.toSym(node.object, scopes, isCallNode(unwrap(node.object)) ? depth : next, inline);
        if (!node.computed) return { t: "mem", o: object, p: nameOf(node.property) };
        const key = this.toSym(node.property, scopes, next, inline);
        if (key.t === "lit" && (typeof key.v === "string" || typeof key.v === "number")) return { t: "mem", o: object, p: String(key.v) };
        return { t: "cmem", o: object, k: key };
      }
      case "ChainExpression":
      case "ParenthesizedExpression":
      case "TSAsExpression":
      case "TSSatisfiesExpression":
      case "TSNonNullExpression":
      case "TSTypeAssertion":
      case "TSInstantiationExpression":
      case "AwaitExpression":
        return this.toSym(node.expression ?? node.argument, scopes, depth, inline);
      case "YieldExpression":
        return node.argument ? this.toSym(node.argument, scopes, depth, inline) : { t: "undef" };
      case "CallExpression":
      case "NewExpression": {
        const callee = unwrap(node.callee);
        if (callee?.type === "Identifier" && callee.name === "require" && !this.lookup("require", scopes)) {
          const arg = node.arguments?.[0];
          if (arg?.type === "Literal" && typeof arg.value === "string") return { t: "imp", m: arg.value };
        }
        const sym: Sym = {
          t: "call",
          c: this.toSym(callee, scopes, callee?.type === "MemberExpression" ? depth : next, inline),
          a: (node.arguments ?? []).map((arg: Node) => this.toSym(arg, scopes, next, inline)),
          l: this.line(node),
        };
        if (node.type === "NewExpression") sym.nw = 1;
        return sym;
      }
      case "ImportExpression": {
        const source = node.source;
        if (source?.type === "Literal" && typeof source.value === "string") return { t: "imp", m: source.value };
        return { t: "unk", n: "import()" };
      }
      case "ObjectExpression": {
        const e: SymEntry[] = [];
        for (const prop of node.properties ?? []) {
          if (prop.type === "SpreadElement") {
            e.push({ s: this.toSym(prop.argument, scopes, next, inline) });
          } else if (prop.type === "Property") {
            const value = this.toSym(prop.value, scopes, next, inline);
            if (prop.computed) {
              const key = this.toSym(prop.key, scopes, next, inline);
              if (key.t === "lit" && key.v !== null) e.push({ k: String(key.v), v: value });
              else e.push({ ck: key, v: value });
            } else {
              e.push({ k: nameOf(prop.key), v: value });
            }
          }
        }
        return { t: "obj", e, l: this.line(node) };
      }
      case "ArrayExpression":
        return {
          t: "arr",
          e: (node.elements ?? []).map((element: Node) =>
            element === null
              ? ({ t: "undef" } as Sym)
              : element.type === "SpreadElement"
                ? ({ t: "spread", s: this.toSym(element.argument, scopes, next, inline) } as Sym)
                : this.toSym(element, scopes, next, inline),
          ),
        };
      case "ArrowFunctionExpression":
      case "FunctionExpression":
      case "FunctionDeclaration":
        return { t: "fn", f: this.reserveFn(node) };
      case "ClassExpression":
      case "ClassDeclaration": {
        const sym: Sym = { t: "cls", l: this.line(node) };
        if (node.id?.name) sym.n = node.id.name;
        if (node.superClass) sym.s = this.toSym(node.superClass, scopes, next, inline);
        return sym;
      }
      case "ConditionalExpression":
        return alt([this.toSym(node.consequent, scopes, next, inline), this.toSym(node.alternate, scopes, next, inline)]);
      case "LogicalExpression":
        if (node.operator === "&&") return this.toSym(node.right, scopes, next, inline);
        return alt([this.toSym(node.left, scopes, next, inline), this.toSym(node.right, scopes, next, inline)]);
      case "BinaryExpression":
        if (node.operator === "+") {
          return { t: "bin", a: this.toSym(node.left, scopes, next, inline), b: this.toSym(node.right, scopes, next, inline) };
        }
        return { t: "unk", n: this.excerpt(node) };
      case "UnaryExpression":
        if (node.operator === "-" && node.argument?.type === "Literal" && typeof node.argument.value === "number") {
          return { t: "lit", v: -node.argument.value };
        }
        if (node.operator === "void") return { t: "undef" };
        return { t: "unk", n: this.excerpt(node) };
      case "SequenceExpression":
        return this.toSym(node.expressions[node.expressions.length - 1], scopes, depth, inline);
      case "AssignmentExpression":
        return this.toSym(node.right, scopes, depth, inline);
      case "TaggedTemplateExpression":
        return { t: "call", c: this.toSym(node.tag, scopes, next, inline), a: [this.toSym(node.quasi, scopes, next, inline)], l: this.line(node) };
      default:
        return { t: "unk", n: node.type };
    }
  }

  // -------------------------------------------------------------------------
  // TypeScript types → TypeShape
  // -------------------------------------------------------------------------

  private qualifiedName(node: Node): string {
    if (!node) return "?";
    if (node.type === "Identifier") return node.name;
    if (node.type === "TSQualifiedName") return `${this.qualifiedName(node.left)}.${nameOf(node.right)}`;
    if (node.type === "MemberExpression") return `${this.qualifiedName(node.object)}.${nameOf(node.property)}`;
    return this.excerpt(node);
  }

  private interfaceShape(members: Node[]): TypeShape {
    const fields: Field[] = [];
    for (const member of members) {
      if (member.type !== "TSPropertySignature" || member.computed) continue;
      const field: Field = { name: nameOf(member.key), type: this.typeShape(member.typeAnnotation?.typeAnnotation, 1) };
      if (member.optional) field.optional = true;
      fields.push(field);
    }
    return { kind: "object", fields };
  }

  private typeShape(node: Node, depth: number): TypeShape {
    if (!node) return { kind: "primitive", name: "unknown" };
    if (depth > 8) return { kind: "opaque", text: this.excerpt(node) };
    const next = depth + 1;
    switch (node.type) {
      case "TSStringKeyword":
        return { kind: "primitive", name: "string" };
      case "TSNumberKeyword":
        return { kind: "primitive", name: "number" };
      case "TSBooleanKeyword":
        return { kind: "primitive", name: "boolean" };
      case "TSBigIntKeyword":
        return { kind: "primitive", name: "bigint" };
      case "TSSymbolKeyword":
        return { kind: "primitive", name: "symbol" };
      case "TSNullKeyword":
        return { kind: "primitive", name: "null" };
      case "TSUndefinedKeyword":
        return { kind: "primitive", name: "undefined" };
      case "TSVoidKeyword":
        return { kind: "primitive", name: "void" };
      case "TSNeverKeyword":
        return { kind: "primitive", name: "never" };
      case "TSAnyKeyword":
        return { kind: "primitive", name: "any" };
      case "TSUnknownKeyword":
        return { kind: "primitive", name: "unknown" };
      case "TSLiteralType": {
        const literal = node.literal;
        if (literal?.type === "Literal" && (typeof literal.value === "string" || typeof literal.value === "number" || typeof literal.value === "boolean")) {
          return { kind: "literal", value: literal.value };
        }
        if (literal?.type === "UnaryExpression" && literal.argument?.type === "Literal") {
          return { kind: "literal", value: -Number(literal.argument.value) };
        }
        return { kind: "opaque", text: this.excerpt(node) };
      }
      case "TSTypeLiteral":
        return this.interfaceShape(node.members ?? []);
      case "TSUnionType":
        return { kind: "union", members: (node.types ?? []).map((type: Node) => this.typeShape(type, next)) };
      case "TSIntersectionType":
        return { kind: "intersection", members: (node.types ?? []).map((type: Node) => this.typeShape(type, next)) };
      case "TSArrayType":
        return { kind: "array", element: this.typeShape(node.elementType, next) };
      case "TSTupleType":
        return { kind: "tuple", elements: (node.elementTypes ?? []).map((type: Node) => this.typeShape(type.type === "TSNamedTupleMember" ? type.elementType : type, next)) };
      case "TSParenthesizedType":
        return this.typeShape(node.typeAnnotation, depth);
      case "TSTypeOperator":
        return this.typeShape(node.typeAnnotation, depth);
      case "TSTypeReference": {
        const name = this.qualifiedName(node.typeName);
        const args: Node[] = (node.typeArguments ?? node.typeParameters)?.params ?? [];
        if ((name === "Array" || name === "ReadonlyArray") && args[0]) return { kind: "array", element: this.typeShape(args[0], next) };
        if (name === "Record" && args.length === 2) return { kind: "record", key: this.typeShape(args[0], next), value: this.typeShape(args[1], next) };
        if (name === "Date") return { kind: "primitive", name: "date" };
        return { kind: "ref", name };
      }
      default:
        return { kind: "opaque", text: this.excerpt(node) };
    }
  }
}

// ---------------------------------------------------------------------------
// AST helpers
// ---------------------------------------------------------------------------

function nameOf(node: Node): string {
  if (!node) return "?";
  if (node.type === "Identifier" || node.type === "PrivateIdentifier") return node.name;
  if (node.type === "Literal") return String(node.value);
  return node.name ?? node.value ?? "?";
}

/** An object literal with at least three entries, most of them functions. */
function isHandlerMap(node: Node): boolean {
  const target = unwrap(node);
  if (target?.type !== "ObjectExpression") return false;
  const props: Node[] = (target.properties ?? []).filter((prop: Node) => prop.type === "Property");
  if (props.length < 3) return false;
  const functions = props.filter((prop) => prop.method || isFunctionNode(unwrap(prop.value)) || (unwrap(prop.value)?.type === "CallExpression" && (unwrap(prop.value).arguments ?? []).some((arg: Node) => isFunctionNode(arg)))).length;
  return functions * 2 >= props.length;
}

function isFunctionNode(node: Node): boolean {
  return node?.type === "ArrowFunctionExpression" || node?.type === "FunctionExpression" || node?.type === "FunctionDeclaration";
}

function isCallNode(node: Node): boolean {
  return node?.type === "CallExpression" || node?.type === "NewExpression";
}

function unwrap(node: Node): Node {
  let current = node;
  while (
    current &&
    (current.type === "ParenthesizedExpression" ||
      current.type === "TSAsExpression" ||
      current.type === "TSSatisfiesExpression" ||
      current.type === "TSNonNullExpression" ||
      current.type === "TSTypeAssertion" ||
      current.type === "TSInstantiationExpression" ||
      current.type === "ChainExpression")
  ) {
    current = current.expression;
  }
  return current;
}

/** The call node when an expression is exactly a (possibly wrapped) call, otherwise undefined. */
function bareCall(node: Node): Node | undefined {
  const target = unwrap(node);
  return target?.type === "CallExpression" || target?.type === "NewExpression" ? target : undefined;
}

function requireOf(init: Node): string | undefined {
  const node = unwrap(init);
  if (node?.type === "CallExpression" && node.callee?.type === "Identifier" && node.callee.name === "require") {
    const arg = node.arguments?.[0];
    if (arg?.type === "Literal" && typeof arg.value === "string") return arg.value;
  }
  return undefined;
}

function memberChain(node: Node): string[] | undefined {
  const parts: string[] = [];
  let current = node;
  while (current?.type === "MemberExpression" && !current.computed) {
    parts.unshift(nameOf(current.property));
    current = current.object;
  }
  if (current?.type !== "Identifier") return undefined;
  parts.unshift(current.name);
  return parts;
}

function memberRootNode(node: Node): Node {
  let current = node;
  while (current && (current.type === "MemberExpression" || current.type === "TSNonNullExpression" || current.type === "ChainExpression")) {
    current = current.type === "MemberExpression" ? current.object : current.expression;
  }
  return current;
}

function memberDepth(node: Node): number {
  let depth = 0;
  let current = node;
  while (current?.type === "MemberExpression") {
    depth++;
    current = current.object;
  }
  return depth;
}

function refContext(parent: Node, key: string): RefCtx {
  if (!parent) return "other";
  if (parent.type === "Property") {
    if (key === "key" && parent.computed) return "computed-key";
    if (key === "value") return "property";
  }
  if (parent.type === "MemberExpression" && key === "property" && parent.computed) return "computed-member";
  if ((parent.type === "CallExpression" || parent.type === "NewExpression") && key === "arguments") return "argument";
  if (parent.type === "ArrayExpression") return "element";
  return "other";
}

function patternNames(pattern: Node): string[] {
  return patternBindings(pattern).map(([name]) => name);
}

/** Every binding of a pattern with its access path, e.g. `{ a: { b } }` → `[["b", ["a", "b"]]]`. */
function patternBindings(pattern: Node, path: Array<string | number> = []): Array<[string, Array<string | number>, Node]> {
  if (!pattern) return [];
  switch (pattern.type) {
    case "Identifier":
      return [[pattern.name, path, pattern]];
    case "AssignmentPattern":
      return patternBindings(pattern.left, path);
    case "RestElement":
      return patternBindings(pattern.argument, [...path, "..."]);
    case "ObjectPattern": {
      const out: Array<[string, Array<string | number>, Node]> = [];
      for (const prop of pattern.properties ?? []) {
        if (prop.type === "RestElement") out.push(...patternBindings(prop.argument, [...path, "..."]));
        else out.push(...patternBindings(prop.value, [...path, prop.computed ? "?" : nameOf(prop.key)]));
      }
      return out;
    }
    case "ArrayPattern": {
      const out: Array<[string, Array<string | number>, Node]> = [];
      (pattern.elements ?? []).forEach((element: Node, index: number) => {
        if (element) out.push(...patternBindings(element, [...path, index]));
      });
      return out;
    }
    case "TSParameterProperty":
      return patternBindings(pattern.parameter, path);
    default:
      return [];
  }
}

function paramLabel(param: Node): string {
  const target = param?.type === "TSParameterProperty" ? param.parameter : param;
  if (!target) return "?";
  if (target.type === "Identifier") return target.name;
  if (target.type === "AssignmentPattern") return paramLabel(target.left);
  if (target.type === "RestElement") return `...${paramLabel(target.argument)}`;
  if (target.type === "ObjectPattern") return `{${patternNames(target).join(", ")}}`;
  if (target.type === "ArrayPattern") return `[${patternNames(target).join(", ")}]`;
  return "?";
}

function applyPath(base: Sym, path: Array<string | number>): Sym {
  let current = base;
  for (const step of path) {
    if (step === "..." || step === "?") return { t: "unk" };
    current = { t: "mem", o: current, p: String(step) };
  }
  return current;
}

function alt(options: Sym[]): Sym {
  return { t: "alt", o: options };
}

/** Counts symbolic nodes, stopping once `limit` is exceeded. */
export function symSize(sym: Sym, limit: number): number {
  let count = 0;
  const visit = (node: Sym): void => {
    if (++count > limit) return;
    switch (node.t) {
      case "mem":
        visit(node.o);
        return;
      case "cmem":
        visit(node.o);
        visit(node.k);
        return;
      case "call":
        visit(node.c);
        node.a.forEach(visit);
        return;
      case "obj":
        for (const entry of node.e) {
          if ("s" in entry) visit(entry.s);
          else {
            if ("ck" in entry) visit(entry.ck);
            visit(entry.v);
          }
        }
        return;
      case "arr":
      case "tpl":
        node.e.forEach(visit);
        return;
      case "spread":
        visit(node.s);
        return;
      case "bin":
        visit(node.a);
        visit(node.b);
        return;
      case "alt":
        node.o.forEach(visit);
        return;
      case "cls":
        if (node.s) visit(node.s);
        return;
      default:
        return;
    }
  };
  visit(sym);
  return count;
}

export function symRoot(sym: Sym): Sym {
  let current = sym;
  for (let guard = 0; guard < 64; guard++) {
    if (current.t === "mem" || current.t === "cmem") current = current.o;
    else if (current.t === "call") current = current.c;
    else return current;
  }
  return current;
}
