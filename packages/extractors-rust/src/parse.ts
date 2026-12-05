import { lex, type Token } from "./lexer.js";

/**
 * Structural Rust parser over the token stream: items (structs, enums, functions, impls, modules,
 * consts, uses) with their attributes and doc comments, plus expression helpers (paths, call
 * arguments, string expressions, calls). It is deliberately shallow: enough to read declarations
 * and call sites deterministically, without a full grammar.
 */

export type Visibility = "pub" | "restricted" | "private";

export interface Attr {
  /** Attribute path, e.g. `derive`, `serde`, `arg`, `uniffi::export`. */
  path: string;
  /** Index of the `(` group after the path, if any. */
  group?: number;
  /** Token range `[start, end)` of `= value`, if any. */
  value?: [number, number];
  line: number;
  inner: boolean;
}

interface ItemBase {
  name: string;
  line: number;
  endLine: number;
  vis: Visibility;
  attrs: Attr[];
  docs?: string;
  /** Inline module path inside the file (`mod a { mod b { .. } }` → `["a", "b"]`). */
  mod: string[];
}

export interface FieldDecl {
  name: string;
  /** Token range of the type. */
  type: [number, number];
  attrs: Attr[];
  docs?: string;
  line: number;
  vis: Visibility;
}

export interface VariantDecl {
  name: string;
  attrs: Attr[];
  docs?: string;
  line: number;
  fields?: FieldDecl[];
  tuple?: Array<[number, number]>;
}

export interface StructItem extends ItemBase {
  kind: "struct";
  fields?: FieldDecl[];
  tuple?: Array<[number, number]>;
}

export interface EnumItem extends ItemBase {
  kind: "enum";
  variants: VariantDecl[];
}

export interface FnItem extends ItemBase {
  kind: "fn";
  /** Self type of the enclosing `impl` (last path segment), if any. */
  impl?: string;
  /** Trait of the enclosing `impl Trait for X` or `trait X`, if any. */
  trait?: string;
  /** Attributes of the enclosing `impl` block (e.g. `#[uniffi::export]`). */
  implAttrs?: Attr[];
  params: [number, number];
  /** Token index of the body `{` (absent for declarations without a body). */
  body?: number;
  extern?: string;
}

export interface ConstItem extends ItemBase {
  kind: "const";
  type: [number, number];
  value: [number, number];
}

export interface UseItem extends ItemBase {
  kind: "use";
  /** Expanded use paths: `use a::{b, c as d}` → `[{path: [a, b], alias: b}, {path: [a, c], alias: d}]`. */
  entries: Array<{ path: string[]; alias: string; glob?: boolean }>;
}

export interface ModItem extends ItemBase {
  kind: "mod";
  inline: boolean;
}

export type Item = StructItem | EnumItem | FnItem | ConstItem | UseItem | ModItem;

export interface RustFile {
  tokens: Token[];
  items: Item[];
  fns: FnItem[];
  /** Token ranges of items skipped as test-only (`#[cfg(test)]`, `#[test]`). */
  skipped: Array<[number, number]>;
}

export const KEYWORDS = new Set([
  "as", "async", "await", "break", "const", "continue", "crate", "dyn", "else", "enum", "extern", "false", "fn", "for", "if", "impl", "in",
  "let", "loop", "match", "mod", "move", "mut", "pub", "ref", "return", "self", "Self", "static", "struct", "super", "trait", "true", "type",
  "union", "unsafe", "use", "where", "while", "yield", "default",
]);

// ---------------------------------------------------------------------------
// Parsing (memoized: every extractor's file hook reads the same parse)
// ---------------------------------------------------------------------------

let last: { text: string; file: RustFile } | undefined;

/** Parses a Rust source file (the last result is memoized by text). */
export function parseRust(text: string): RustFile {
  if (last && last.text === text) return last.file;
  const tokens = lex(text);
  const file: RustFile = { tokens, items: [], fns: [], skipped: [] };
  parseItems(file, 0, tokens.length, [], undefined);
  last = { text, file };
  return file;
}

interface ImplCtx {
  impl?: string;
  trait?: string;
  attrs?: Attr[];
}

function parseItems(file: RustFile, start: number, end: number, mod: string[], ctx: ImplCtx | undefined): void {
  const t = file.tokens;
  let i = start;
  while (i < end) {
    const itemStart = i;
    const attrs: Attr[] = [];
    const docs: string[] = [];
    // Attributes and docs.
    for (;;) {
      const tok = t[i];
      if (!tok || i >= end) break;
      if (tok.doc) docs.push(tok.doc);
      if (tok.v === "#" && tok.k === "p") {
        let j = i + 1;
        let inner = false;
        if (t[j]?.v === "!") {
          inner = true;
          j++;
        }
        const open = t[j];
        if (open?.k === "[" && open.end !== undefined) {
          const attr = parseAttr(t, j, inner);
          if (attr) {
            attrs.push(attr);
            if (attr.path === "doc" && attr.value) {
              const text = stringLiteral(t, attr.value[0], attr.value[1]);
              if (text !== undefined) docs.push(text.replace(/^ /, ""));
            }
          }
          i = open.end + 1;
          continue;
        }
      }
      break;
    }
    if (i >= end) break;
    const testOnly = attrs.some((attr) => !attr.inner && (isCfgTest(t, attr) || attr.path === "test" || attr.path.endsWith("::test")));
    // Visibility and qualifiers.
    let vis: Visibility = "private";
    if (t[i]?.v === "pub" && t[i]?.k === "id") {
      vis = "pub";
      i++;
      if (t[i]?.k === "(") {
        vis = "restricted";
        i = (t[i]?.end ?? i) + 1;
      }
    }
    let externAbi: string | undefined;
    for (;;) {
      const v = t[i]?.v;
      if (t[i]?.k !== "id") break;
      if (v === "async" || v === "unsafe" || v === "default" || (v === "const" && (t[i + 1]?.v === "fn" || t[i + 1]?.v === "unsafe" || t[i + 1]?.v === "async"))) {
        i++;
        continue;
      }
      if (v === "extern" && t[i + 1]?.k === "str") {
        externAbi = t[i + 1]?.v;
        i += 2;
        continue;
      }
      if (v === "extern" && t[i + 1]?.v === "fn") {
        externAbi = "C";
        i++;
        continue;
      }
      break;
    }
    const tok = t[i];
    if (!tok) break;
    const kw = tok.k === "id" ? tok.v : "";
    const base = (name: string): ItemBase => {
      const out: ItemBase = { name, line: t[itemStart]?.line ?? tok.line, endLine: tok.line, vis, attrs, mod };
      if (docs.length > 0) out.docs = docs.join("\n").trim();
      return out;
    };
    if (kw === "fn") {
      const name = t[i + 1]?.v ?? "";
      let j = i + 2;
      if (t[j]?.v === "<") j = skipAngles(t, j, end);
      let params: [number, number] = [j, j];
      if (t[j]?.k === "(") {
        params = [j + 1, t[j]?.end ?? j];
        j = (t[j]?.end ?? j) + 1;
      }
      // Body: the first `{` group at this level (before any `;`).
      let body: number | undefined;
      while (j < end) {
        const cur = t[j] as Token;
        if (cur.k === "{") {
          body = j;
          break;
        }
        if (cur.v === ";") break;
        j = cur.end !== undefined && (cur.k === "(" || cur.k === "[") ? cur.end + 1 : j + 1;
      }
      const stop = body !== undefined ? (t[body]?.end ?? j) : j;
      if (!testOnly) {
        const item: FnItem = { ...base(name), kind: "fn", params, endLine: t[stop]?.line ?? tok.line };
        if (body !== undefined) item.body = body;
        if (ctx?.impl) item.impl = ctx.impl;
        if (ctx?.trait) item.trait = ctx.trait;
        if (ctx?.attrs && ctx.attrs.length > 0) item.implAttrs = ctx.attrs;
        if (externAbi !== undefined) item.extern = externAbi;
        file.items.push(item);
        file.fns.push(item);
      } else {
        file.skipped.push([itemStart, stop + 1]);
      }
      i = stop + 1;
      continue;
    }
    if (kw === "struct" || kw === "union") {
      const name = t[i + 1]?.v ?? "";
      let j = i + 2;
      if (t[j]?.v === "<") j = skipAngles(t, j, end);
      let stop = j;
      const item: StructItem = { ...base(name), kind: "struct" };
      // Optional `where` clause before the body.
      while (j < end && t[j]?.k !== "{" && t[j]?.k !== "(" && t[j]?.v !== ";") j++;
      const open = t[j];
      if (open?.k === "{" && open.end !== undefined) {
        item.fields = parseFields(t, j + 1, open.end);
        stop = open.end;
      } else if (open?.k === "(" && open.end !== undefined) {
        item.tuple = splitTopLevel(t, j + 1, open.end, true).map(([s, e]) => typeRange(t, s, e));
        stop = open.end;
        while (stop + 1 < end && t[stop]?.v !== ";") stop++;
      } else {
        stop = j;
      }
      item.endLine = t[stop]?.line ?? tok.line;
      if (!testOnly) file.items.push(item);
      i = stop + 1;
      continue;
    }
    if (kw === "enum") {
      const name = t[i + 1]?.v ?? "";
      let j = i + 2;
      while (j < end && t[j]?.k !== "{" && t[j]?.v !== ";") j = t[j]?.v === "<" ? skipAngles(t, j, end) : j + 1;
      const open = t[j];
      const item: EnumItem = { ...base(name), kind: "enum", variants: [] };
      let stop = j;
      if (open?.k === "{" && open.end !== undefined) {
        item.variants = parseVariants(t, j + 1, open.end);
        stop = open.end;
      }
      item.endLine = t[stop]?.line ?? tok.line;
      if (!testOnly) file.items.push(item);
      i = stop + 1;
      continue;
    }
    if (kw === "impl" || kw === "trait") {
      let j = i + 1;
      if (t[j]?.v === "<") j = skipAngles(t, j, end);
      const headerStart = j;
      while (j < end && t[j]?.k !== "{" && t[j]?.v !== ";") j = t[j]?.v === "<" ? skipAngles(t, j, end) : t[j]?.k === "(" || t[j]?.k === "[" ? (t[j]?.end ?? j) + 1 : j + 1;
      const open = t[j];
      let stop = j;
      if (open?.k === "{" && open.end !== undefined) {
        stop = open.end;
        if (!testOnly) {
          const header = headerSegments(t, headerStart, j);
          const inner: ImplCtx = kw === "trait" ? { trait: t[i + 1]?.v ?? "" } : header;
          if (attrs.length > 0) inner.attrs = attrs;
          parseItems(file, j + 1, open.end, mod, inner);
        } else {
          file.skipped.push([itemStart, stop + 1]);
        }
      }
      i = stop + 1;
      continue;
    }
    if (kw === "mod") {
      const name = t[i + 1]?.v ?? "";
      const open = t[i + 2];
      if (open?.k === "{" && open.end !== undefined) {
        if (!testOnly) {
          file.items.push({ ...base(name), kind: "mod", inline: true, endLine: t[open.end]?.line ?? tok.line });
          parseItems(file, i + 3, open.end, [...mod, name], undefined);
        } else {
          file.skipped.push([itemStart, open.end + 1]);
        }
        i = open.end + 1;
      } else {
        if (!testOnly) file.items.push({ ...base(name), kind: "mod", inline: false });
        i += 3;
      }
      continue;
    }
    if (kw === "const" || kw === "static") {
      let j = i + 1;
      if (t[j]?.v === "mut") j++;
      const name = t[j]?.v ?? "";
      j++;
      let typeStart = j;
      let typeEnd = j;
      if (t[j]?.v === ":") {
        typeStart = j + 1;
        j = typeStart;
        while (j < end && t[j]?.v !== "=" && t[j]?.v !== ";") j = t[j]?.end !== undefined && isOpen(t[j]) ? (t[j]?.end as number) + 1 : j + 1;
        typeEnd = j;
      }
      let valueStart = j;
      if (t[j]?.v === "=") valueStart = j + 1;
      j = valueStart;
      while (j < end && t[j]?.v !== ";") j = t[j]?.end !== undefined && isOpen(t[j]) ? (t[j]?.end as number) + 1 : j + 1;
      if (!testOnly && name !== "_") file.items.push({ ...base(name), kind: "const", type: [typeStart, typeEnd], value: [valueStart, j], endLine: t[j]?.line ?? tok.line });
      i = j + 1;
      continue;
    }
    if (kw === "use") {
      let j = i + 1;
      while (j < end && t[j]?.v !== ";") j = t[j]?.end !== undefined && isOpen(t[j]) ? (t[j]?.end as number) + 1 : j + 1;
      if (!testOnly) file.items.push({ ...base("use"), kind: "use", entries: parseUseTree(t, i + 1, j, []) });
      i = j + 1;
      continue;
    }
    if (kw === "type" || (kw === "extern" && t[i + 1]?.v === "crate")) {
      let j = i + 1;
      while (j < end && t[j]?.v !== ";") j = t[j]?.end !== undefined && isOpen(t[j]) ? (t[j]?.end as number) + 1 : j + 1;
      i = j + 1;
      continue;
    }
    if (kw === "extern" && t[i + 1]?.k === "{") {
      i = (t[i + 1]?.end ?? i) + 1;
      continue;
    }
    // Item macros (`macro_rules! x { .. }`, `foo! { .. }`, `foo!(..);`).
    if (tok.k === "id" && t[i + 1]?.v === "!") {
      let j = i + 2;
      if (t[j]?.k === "id") j++;
      const open = t[j];
      if (open && isOpen(open) && open.end !== undefined) {
        i = open.end + 1;
        if (t[i]?.v === ";") i++;
        continue;
      }
    }
    // Anything else (stray tokens, statements in odd places): skip one token or group.
    i = isOpen(tok) && tok.end !== undefined ? tok.end + 1 : i + 1;
  }
}

function isOpen(token: Token | undefined): boolean {
  return token !== undefined && (token.k === "(" || token.k === "[" || token.k === "{");
}

/** `impl<T> Trait for path::Type<T>` → `{ trait: "Trait", impl: "Type" }`; `impl Type` → `{ impl: "Type" }`. */
function headerSegments(t: Token[], start: number, end: number): ImplCtx {
  let forAt = -1;
  for (let j = start; j < end; j++) if (t[j]?.v === "for" && t[j]?.k === "id") forAt = j;
  const lastIdent = (s: number, e: number): string | undefined => {
    let name: string | undefined;
    let depth = 0;
    for (let j = s; j < e; j++) {
      const tok = t[j] as Token;
      if (tok.v === "<") depth++;
      else if (tok.v === ">") depth--;
      else if (depth === 0 && tok.k === "id" && !KEYWORDS.has(tok.v)) name = tok.v;
    }
    return name;
  };
  if (forAt >= 0) {
    const out: ImplCtx = {};
    const trait = lastIdent(start, forAt);
    const impl = lastIdent(forAt + 1, end);
    if (trait) out.trait = trait;
    if (impl) out.impl = impl;
    return out;
  }
  const impl = lastIdent(start, end);
  return impl ? { impl } : {};
}

/** Index after a balanced `<...>` starting at `start` (which must be `<`). */
export function skipAngles(t: Token[], start: number, end: number): number {
  let depth = 0;
  let j = start;
  while (j < end) {
    const tok = t[j] as Token;
    if (tok.v === "<") depth++;
    else if (tok.v === ">") {
      depth--;
      if (depth === 0) return j + 1;
    } else if (isOpen(tok) && tok.end !== undefined) {
      j = tok.end + 1;
      continue;
    } else if (tok.v === ";" || tok.k === "{") {
      return j;
    }
    j++;
  }
  return j;
}

function isCfgTest(t: Token[], attr: Attr): boolean {
  if (attr.path !== "cfg" || attr.group === undefined) return false;
  const group = t[attr.group] as Token;
  // `cfg(test)` or `cfg(all(test, ..))`; `cfg(not(test))` is not test-only.
  const inner = t.slice(attr.group + 1, group.end).map((tok) => tok.v).join(" ");
  return /^(all \( )?test\b/.test(inner);
}

function parseAttr(t: Token[], open: number, inner: boolean): Attr | undefined {
  const close = t[open]?.end ?? open;
  let j = open + 1;
  const parts: string[] = [];
  while (j < close && (t[j]?.k === "id" || t[j]?.v === "::")) {
    if (t[j]?.k === "id") parts.push(t[j]?.v as string);
    j++;
  }
  if (parts.length === 0) return undefined;
  const attr: Attr = { path: parts.join("::"), line: t[open]?.line ?? 0, inner };
  if (t[j]?.k === "(") attr.group = j;
  else if (t[j]?.v === "=") attr.value = [j + 1, close];
  return attr;
}

/** Splits `[start, end)` at top-level commas (optionally tracking `<...>` depth for type lists). */
export function splitTopLevel(t: Token[], start: number, end: number, angles = false): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  let s = start;
  let depth = 0;
  let j = start;
  while (j < end) {
    const tok = t[j] as Token;
    if (isOpen(tok) && tok.end !== undefined) {
      j = tok.end + 1;
      continue;
    }
    if (angles) {
      if (tok.v === "<") depth++;
      else if (tok.v === ">" && depth > 0) depth--;
    }
    if (tok.v === "," && depth === 0) {
      if (j > s) out.push([s, j]);
      s = j + 1;
    }
    j++;
  }
  if (end > s) out.push([s, end]);
  return out;
}

/** Leading attributes and docs of a list element (field or variant), and the index after them. */
function leading(t: Token[], start: number, end: number): { attrs: Attr[]; docs: string[]; next: number } {
  const attrs: Attr[] = [];
  const docs: string[] = [];
  let j = start;
  while (j < end) {
    const tok = t[j] as Token;
    if (tok.doc) docs.push(tok.doc);
    if (tok.v === "#" && t[j + 1]?.k === "[") {
      const attr = parseAttr(t, j + 1, false);
      if (attr) {
        attrs.push(attr);
        if (attr.path === "doc" && attr.value) {
          const text = stringLiteral(t, attr.value[0], attr.value[1]);
          if (text !== undefined) docs.push(text.replace(/^ /, ""));
        }
      }
      j = (t[j + 1]?.end ?? j) + 1;
      continue;
    }
    break;
  }
  return { attrs, docs, next: j };
}

function parseFields(t: Token[], start: number, end: number): FieldDecl[] {
  const fields: FieldDecl[] = [];
  for (const [s, e] of splitTopLevel(t, start, end, true)) {
    const { attrs, docs, next } = leading(t, s, e);
    if (attrs.some((attr) => isCfgTest(t, attr))) continue;
    let j = next;
    let vis: Visibility = "private";
    if (t[j]?.v === "pub") {
      vis = "pub";
      j++;
      if (t[j]?.k === "(") {
        vis = "restricted";
        j = (t[j]?.end ?? j) + 1;
      }
    }
    const name = t[j];
    if (name?.k !== "id" || t[j + 1]?.v !== ":") continue;
    const field: FieldDecl = { name: name.v, type: typeRange(t, j + 2, e), attrs, line: name.line, vis };
    if (docs.length > 0) field.docs = docs.join("\n").trim();
    fields.push(field);
  }
  return fields;
}

function typeRange(t: Token[], start: number, end: number): [number, number] {
  let s = start;
  // Tuple fields may carry attributes and visibility: `pub(crate) String`, `#[serde(default)] u32`.
  while (s < end && t[s]?.v === "#" && t[s + 1]?.k === "[") s = (t[s + 1]?.end ?? s) + 1;
  if (t[s]?.v === "pub") {
    s++;
    if (t[s]?.k === "(") s = (t[s]?.end ?? s) + 1;
  }
  return [s, end];
}

function parseVariants(t: Token[], start: number, end: number): VariantDecl[] {
  const variants: VariantDecl[] = [];
  for (const [s, e] of splitTopLevel(t, start, end)) {
    const { attrs, docs, next } = leading(t, s, e);
    if (attrs.some((attr) => isCfgTest(t, attr))) continue;
    const name = t[next];
    if (name?.k !== "id") continue;
    const variant: VariantDecl = { name: name.v, attrs, line: name.line };
    if (docs.length > 0) variant.docs = docs.join("\n").trim();
    const open = t[next + 1];
    if (open?.k === "{" && open.end !== undefined) variant.fields = parseFields(t, next + 2, open.end);
    else if (open?.k === "(" && open.end !== undefined) variant.tuple = splitTopLevel(t, next + 2, open.end, true).map(([a, b]) => typeRange(t, a, b));
    variants.push(variant);
  }
  return variants;
}

function parseUseTree(t: Token[], start: number, end: number, prefix: string[]): UseItem["entries"] {
  const out: UseItem["entries"] = [];
  const path = [...prefix];
  let j = start;
  if (t[j]?.v === "::") j++;
  while (j < end) {
    const tok = t[j] as Token;
    if (tok.k === "id" && tok.v !== "as") {
      path.push(tok.v);
      j++;
      if (t[j]?.v === "::") {
        j++;
        continue;
      }
      if (t[j]?.v === "as" && t[j + 1]?.k === "id") {
        out.push({ path, alias: t[j + 1]?.v as string });
        return out;
      }
      const last = path[path.length - 1] as string;
      out.push({ path: last === "self" ? path.slice(0, -1) : path, alias: last === "self" ? (path[path.length - 2] ?? "self") : last });
      return out;
    }
    if (tok.v === "*") {
      out.push({ path, alias: "*", glob: true });
      return out;
    }
    if (tok.k === "{" && tok.end !== undefined) {
      for (const [s, e] of splitTopLevel(t, j + 1, tok.end)) out.push(...parseUseTree(t, s, e, path));
      return out;
    }
    j++;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Rendering and literal helpers
// ---------------------------------------------------------------------------

/** Source-like text of a token range (`Option<Vec<String>>`, `&'static str`). */
export function tokensText(t: Token[], start: number, end: number): string {
  let out = "";
  let prev: Token | undefined;
  for (let j = start; j < end; j++) {
    const tok = t[j] as Token;
    const text = tok.k === "str" ? JSON.stringify(tok.v) : tok.k === "char" ? `'${tok.v}'` : tok.k === "lt" ? `'${tok.v}` : tok.v;
    if (prev) {
      const wordPrev = prev.k === "id" || prev.k === "num" || prev.k === "lt" || prev.k === "str";
      const wordCur = tok.k === "id" || tok.k === "num" || tok.k === "str" || tok.k === "lt";
      if ((wordPrev && wordCur) || prev.v === "," || prev.v === "=>" || tok.v === "=>" || prev.v === "->" || tok.v === "->" || (prev.v === "=" && prev.k === "p") || (tok.v === "=" && tok.k === "p")) out += " ";
    }
    out += text;
    prev = tok;
  }
  return out;
}

/** The value of a range that is exactly one string literal (optionally `&"x"`). */
export function stringLiteral(t: Token[], start: number, end: number): string | undefined {
  let s = start;
  if (t[s]?.v === "&") s++;
  return end - s === 1 && t[s]?.k === "str" ? t[s]?.v : undefined;
}

// ---------------------------------------------------------------------------
// Attribute arguments
// ---------------------------------------------------------------------------

export interface AttrArgs {
  /** `key = value` pairs, values as token ranges. */
  kv: Map<string, [number, number]>;
  /** Bare flags such as `long`, `subcommand`, `flatten`. */
  flags: Set<string>;
  /** Positional literal or expression arguments (e.g. `#[get("/x")]`, `derive(A, B)`). */
  positional: Array<[number, number]>;
  /** Nested lists such as `rename(serialize = "x")`. */
  nested: Map<string, number>;
}

export function attrArgs(t: Token[], attr: Attr): AttrArgs {
  const out: AttrArgs = { kv: new Map(), flags: new Set(), positional: [], nested: new Map() };
  if (attr.group === undefined) return out;
  const group = t[attr.group] as Token;
  for (const [s, e] of splitTopLevel(t, attr.group + 1, group.end ?? attr.group)) {
    const first = t[s] as Token;
    if (first.k === "id" && t[s + 1]?.v === "=" && t[s + 1]?.k === "p") out.kv.set(first.v, [s + 2, e]);
    else if (first.k === "id" && e - s === 1) {
      out.flags.add(first.v);
      out.positional.push([s, e]);
    } else if (first.k === "id" && t[s + 1]?.k === "(" && t[s + 1]?.end === e - 1) out.nested.set(first.v, s + 1);
    else out.positional.push([s, e]);
  }
  return out;
}

/** Derive names of an item (`#[derive(Debug, clap::Parser)]` → `["Debug", "Parser"]`). */
export function derives(t: Token[], attrs: readonly Attr[]): Set<string> {
  const out = new Set<string>();
  for (const attr of attrs) {
    if (attr.path !== "derive" || attr.group === undefined) continue;
    for (const [s, e] of splitTopLevel(t, attr.group + 1, (t[attr.group] as Token).end ?? attr.group)) {
      for (let j = e - 1; j >= s; j--) {
        if (t[j]?.k === "id") {
          out.add(t[j]?.v as string);
          break;
        }
      }
    }
  }
  return out;
}

/** Merged arguments of every attribute with one of `paths` (e.g. `arg`, `clap`, `structopt`). */
export function mergedAttrArgs(t: Token[], attrs: readonly Attr[], paths: readonly string[]): AttrArgs | undefined {
  let merged: AttrArgs | undefined;
  for (const attr of attrs) {
    if (!paths.includes(attr.path)) continue;
    const args = attrArgs(t, attr);
    if (!merged) {
      merged = args;
      continue;
    }
    for (const [key, value] of args.kv) merged.kv.set(key, value);
    for (const flag of args.flags) merged.flags.add(flag);
    merged.positional.push(...args.positional);
    for (const [key, value] of args.nested) merged.nested.set(key, value);
  }
  return merged;
}

// ---------------------------------------------------------------------------
// Paths and string expressions
// ---------------------------------------------------------------------------

/** Reads a path (`a::b::C`, `::a`, `crate::x`, with `::<T>` turbofish skipped) at `start`. */
export function readPath(t: Token[], start: number, end: number): { segments: string[]; next: number } | undefined {
  let j = start;
  const segments: string[] = [];
  if (t[j]?.v === "::") j++;
  while (j < end) {
    const tok = t[j] as Token;
    if (tok.k !== "id") break;
    segments.push(tok.v);
    j++;
    if (t[j]?.v === "::" && t[j + 1]?.v === "<") {
      j = skipAngles(t, j + 1, end);
    }
    if (t[j]?.v === "::" && t[j + 1]?.k === "id") {
      j++;
      continue;
    }
    break;
  }
  return segments.length > 0 ? { segments, next: j } : undefined;
}

/**
 * A string expression, resolved at link time against constants of the workspace:
 * `{ s }` a literal, `{ ref }` a path to a constant, `{ fmt, args, named }` a `format!` call,
 * `{ concat }` a `concat!` call, `{ dyn }` anything else (source text).
 */
export type StrExpr =
  | { s: string }
  | { ref: string[] }
  | { fmt: string; args: StrExpr[]; named?: Record<string, StrExpr> }
  | { concat: StrExpr[] }
  | { dyn: string };

const TRANSPARENT_METHODS = new Set(["to_string", "to_owned", "into", "as_str", "as_ref", "clone", "borrow", "deref", "as_bytes"]);

/** Reads a string expression from a token range (literal, constant path, `format!`, `concat!`, `String::from`). */
export function strExpr(t: Token[], start: number, end: number): StrExpr {
  let s = start;
  let e = end;
  while (s < e && (t[s]?.v === "&" || t[s]?.v === "*" || (t[s]?.v === "mut" && t[s]?.k === "id"))) s++;
  // Strip trailing `.to_string()`, `.into()`, ...
  for (;;) {
    if (e - s >= 4 && t[e - 1]?.k === ")" && t[e - 2]?.k === "(" && t[e - 3]?.k === "id" && TRANSPARENT_METHODS.has(t[e - 3]?.v as string) && t[e - 4]?.v === ".") {
      e -= 4;
      continue;
    }
    break;
  }
  if (e - s === 1 && t[s]?.k === "str") return { s: t[s]?.v as string };
  // Numeric and boolean constants fold to their text (`8484u16` → `8484`).
  if (e - s === 1 && t[s]?.k === "num") return { s: (t[s]?.v as string).replace(/_/g, "").replace(/(?<=\d)(u|i)(8|16|32|64|128|size)$|(?<=\d)f(32|64)$/, "") };
  if (e - s === 1 && (t[s]?.v === "true" || t[s]?.v === "false") && t[s]?.k === "id") return { s: t[s]?.v as string };
  if (t[s]?.k === "(" && t[s]?.end === e - 1) return strExpr(t, s + 1, e - 1);
  const path = readPath(t, s, e);
  if (path) {
    const name = path.segments.join("::");
    // Macros: `format!(...)`, `concat!(...)`, `formatcp!(...)`, `const_format::concatcp!(...)`.
    if (t[path.next]?.v === "!" && isOpen(t[path.next + 1]) && (t[path.next + 1]?.end ?? 0) === e - 1) {
      const macro = path.segments[path.segments.length - 1] as string;
      const open = path.next + 1;
      const args = splitTopLevel(t, open + 1, e - 1);
      if (/^(format|formatcp|format_args)$/.test(macro) && args.length > 0) {
        const [fs, fe] = args[0] as [number, number];
        const fmt = stringLiteral(t, fs, fe);
        if (fmt !== undefined) {
          const positional: StrExpr[] = [];
          const named: Record<string, StrExpr> = {};
          for (const [as, ae] of args.slice(1)) {
            if (t[as]?.k === "id" && t[as + 1]?.v === "=" && t[as + 1]?.k === "p") named[t[as]?.v as string] = strExpr(t, as + 2, ae);
            else positional.push(strExpr(t, as, ae));
          }
          return Object.keys(named).length > 0 ? { fmt, args: positional, named } : { fmt, args: positional };
        }
      }
      if (/^(concat|concatcp)$/.test(macro)) return { concat: args.map(([as, ae]) => strExpr(t, as, ae)) };
      return { dyn: tokensText(t, s, e) };
    }
    // `String::from("x")`, `str::to_owned("x")`.
    if (path.next < e && t[path.next]?.k === "(" && t[path.next]?.end === e - 1 && /^(String::from|String::new|str::to_owned|Cow::Borrowed|Cow::from)$/.test(name)) {
      return strExpr(t, path.next + 1, e - 1);
    }
    if (path.next === e && !KEYWORDS.has(path.segments[0] as string) || (path.next === e && /^(crate|self|super|Self)$/.test(path.segments[0] as string))) {
      return { ref: path.segments };
    }
  }
  return { dyn: tokensText(t, s, e) };
}

// ---------------------------------------------------------------------------
// Calls and enum-variant usages inside a token range
// ---------------------------------------------------------------------------

/** A call or variant usage: `[name, line, kind]` with kind 0 = path call, 1 = method call, 2 = variant marker. */
export type CallRef = [name: string, line: number, kind: 0 | 1 | 2];

const NOT_CALLS = new Set([...KEYWORDS, "Some", "Ok", "Err", "None", "Box", "Vec", "String", "Arc", "Rc", "Cow"]);

function isUpperCamel(name: string): boolean {
  const c = name.charCodeAt(0);
  return c >= 65 && c <= 90;
}

/** Calls (`f(..)`, `a::b(..)`, `.m(..)`) and `Enum::Variant` usages in `[start, end)`, in source order. */
export function collectCalls(t: Token[], start: number, end: number, limit = 120): CallRef[] {
  const out: CallRef[] = [];
  let j = start;
  while (j < end && out.length < limit) {
    const tok = t[j] as Token;
    if (tok.k === "p" && tok.v === "." && t[j + 1]?.k === "id") {
      const name = t[j + 1] as Token;
      let k = j + 2;
      if (t[k]?.v === "::" && t[k + 1]?.v === "<") k = skipAngles(t, k + 1, end);
      if (t[k]?.k === "(" && !KEYWORDS.has(name.v)) out.push([name.v, name.line, 1]);
      j += 2;
      continue;
    }
    if (tok.k === "id") {
      const prev = t[j - 1];
      if (prev && (prev.v === "::" || prev.v === "." || prev.v === "fn" || prev.v === "'")) {
        j++;
        continue;
      }
      const path = readPath(t, j, end);
      if (!path) {
        j++;
        continue;
      }
      const segs = path.segments;
      const lastSeg = segs[segs.length - 1] as string;
      const next = t[path.next];
      if (next?.v === "!") {
        j = path.next + 1;
        continue;
      }
      if (segs.length >= 2 && isUpperCamel(lastSeg) && isUpperCamel(segs[segs.length - 2] as string)) {
        // Variant usages in expressions only (patterns are handlers, see `armArrow`).
        if (prev?.v !== "let" && armArrow(t, path.next, end) < 0) out.push([`${segs[segs.length - 2]}::${lastSeg}`, tok.line, 2]);
      } else if (next?.k === "(" && !NOT_CALLS.has(segs[0] as string) && !(segs.length === 1 && isUpperCamel(lastSeg)) && !NOT_CALLS.has(lastSeg)) {
        out.push([segs.join("::"), tok.line, 0]);
      }
      j = path.next;
      continue;
    }
    j++;
  }
  return out;
}

/** Index of `=>` ending a match-arm pattern that contains `start`, or -1 when `start` is not in an arm pattern. */
export function armArrow(t: Token[], start: number, end: number): number {
  let j = start;
  while (j < end) {
    const tok = t[j] as Token;
    if (isOpen(tok) && tok.end !== undefined) {
      j = tok.end + 1;
      continue;
    }
    if (tok.k === ")" || tok.k === "]") {
      // Leaving a group (`Some(Enum::A)`, `x @ (A | B)`): keep scanning after it.
      j++;
      continue;
    }
    if (tok.k === "}") return -1;
    if (tok.k === "p") {
      if (tok.v === "=>") return j;
      if (tok.v === "," || tok.v === ";" || tok.v === "=") return -1;
    }
    if (tok.k === "id" && (tok.v === "match" || tok.v === "fn" || tok.v === "return")) return -1;
    j++;
  }
  return -1;
}

/** Token range `[start, end)` of a match-arm body after `=>` at `arrow`. */
export function armBody(t: Token[], arrow: number, end: number): [number, number] {
  const first = t[arrow + 1];
  if (first?.k === "{" && first.end !== undefined) return [arrow + 2, first.end];
  let j = arrow + 1;
  while (j < end) {
    const tok = t[j] as Token;
    if (isOpen(tok) && tok.end !== undefined) {
      j = tok.end + 1;
      continue;
    }
    if (tok.v === "," || tok.k === "}" || tok.k === ")" || tok.k === "]") break;
    j++;
  }
  return [arrow + 1, j];
}

/** The innermost function containing token `index` (functions sorted by body start). */
export function enclosingFn(file: RustFile, index: number): FnItem | undefined {
  let found: FnItem | undefined;
  for (const fn of file.fns) {
    if (fn.body === undefined) continue;
    const close = file.tokens[fn.body]?.end ?? fn.body;
    if (fn.body <= index && index <= close && (!found || (found.body as number) < fn.body)) found = fn;
  }
  return found;
}

/** True when token `index` lies inside an item skipped as test-only. */
export function inSkipped(file: RustFile, index: number): boolean {
  return file.skipped.some(([s, e]) => index >= s && index < e);
}

/** Identifier → snake/kebab/camel conversions used by clap and serde. */
export function words(name: string): string[] {
  return name
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .split(/[\s_-]+/)
    .filter(Boolean)
    .map((word) => word.toLowerCase());
}

export function renameCase(name: string, rule: string | undefined): string {
  const parts = words(name);
  switch (rule) {
    case "lowercase":
      return name.toLowerCase();
    case "UPPERCASE":
      return name.toUpperCase();
    case "snake_case":
      return parts.join("_");
    case "SCREAMING_SNAKE_CASE":
      return parts.join("_").toUpperCase();
    case "kebab-case":
      return parts.join("-");
    case "SCREAMING-KEBAB-CASE":
      return parts.join("-").toUpperCase();
    case "camelCase":
      return parts.map((part, index) => (index === 0 ? part : part.charAt(0).toUpperCase() + part.slice(1))).join("");
    case "PascalCase":
      return parts.map((part) => part.charAt(0).toUpperCase() + part.slice(1)).join("");
    default:
      return name;
  }
}
