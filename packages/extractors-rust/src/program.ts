import { defineExtractor } from "@groundtruth/sdk";
import type { Token } from "./lexer.js";
import { armArrow, armBody, collectCalls, enclosingFn, inSkipped, parseRust, readPath, strExpr, type CallRef, type RustFile, type StrExpr } from "./parse.js";
import { rustIndex } from "./resolve.js";

/** Files every Rust extractor reads. */
export const RUST_FILES: readonly string[] = ["**/*.rs"];

/** Per-file structure of a Rust module (`rust.file` fact), the shared "program" of the Rust packs. */
export interface RustFileData extends Record<string, unknown> {
  uses: Array<{ p: string[]; a: string; l: number; m: string[]; g?: 1 }>;
  consts: Array<{ n: string; m: string[]; v: StrExpr; l: number }>;
  fns: Array<{ n: string; m: string[]; i?: string; t?: string; l: number; e: number; c: CallRef[]; p?: 1 }>;
  /** Match arms whose pattern names an enum variant: enum, variant, line, enclosing fn index, body calls. */
  arms: Array<{ e: string; v: string; l: number; f?: number; c: CallRef[] }>;
  /** Distinct lowercase path roots (`acme_core` in `acme_core::x::y()`), for cross-crate import edges. */
  roots: Array<[string, number]>;
  /** Transport hints found in the file (`unix-socket`, `websocket`, `tcp`, `stdio`). */
  hints: string[];
}

const ROOT_SKIP = new Set(["std", "core", "alloc", "crate", "self", "super", "Self"]);
const HINTS: Array<[RegExp, string]> = [
  [/^(UnixListener|UnixStream)$/, "unix-socket"],
  [/^(WebSocket|WebSocketStream|tungstenite|tokio_tungstenite)$/, "websocket"],
  [/^(TcpListener)$/, "tcp"],
  [/^(NamedPipeServer|NamedPipeClient)$/, "named-pipe"],
];

function isUpper(name: string | undefined): boolean {
  const c = name?.charCodeAt(0) ?? 0;
  return c >= 65 && c <= 90;
}

/** Builds the `rust.file` data of a parsed file. */
export function rustFileData(file: RustFile): RustFileData {
  const t = file.tokens;
  const data: RustFileData = { uses: [], consts: [], fns: [], arms: [], roots: [], hints: [] };
  for (const item of file.items) {
    if (item.kind === "use") {
      for (const entry of item.entries) data.uses.push({ p: entry.path, a: entry.alias, l: item.line, m: item.mod, ...(entry.glob ? { g: 1 as const } : {}) });
    } else if (item.kind === "const") {
      const value = strExpr(t, item.value[0], item.value[1]);
      if (!("dyn" in value)) data.consts.push({ n: item.name, m: item.mod, v: value, l: item.line });
    }
  }
  const fnIndex = new Map(file.fns.map((fn, index) => [fn, index]));
  for (const fn of file.fns) {
    const body = fn.body !== undefined ? t[fn.body] : undefined;
    const calls = body && fn.body !== undefined ? collectCalls(t, fn.body + 1, body.end ?? fn.body) : [];
    data.fns.push({ n: fn.name, m: fn.mod, ...(fn.impl ? { i: fn.impl } : {}), ...(fn.trait ? { t: fn.trait } : {}), l: fn.line, e: fn.endLine, c: calls, ...(fn.vis === "pub" ? { p: 1 as const } : {}) });
  }
  const roots = new Map<string, number>();
  const hints = new Set<string>();
  for (let i = 0; i < t.length; i++) {
    const tok = t[i] as Token;
    if (tok.k !== "id") continue;
    for (const [pattern, hint] of HINTS) if (pattern.test(tok.v)) hints.add(hint);
    const prev = t[i - 1];
    if (prev?.v === "::" || prev?.v === ".") continue;
    if (t[i + 1]?.v !== "::" || t[i + 2]?.k !== "id") continue;
    if (!isUpper(tok.v) && !ROOT_SKIP.has(tok.v) && !roots.has(tok.v)) roots.set(tok.v, tok.line);
    // `Enum::Variant` in a match-arm pattern.
    const path = readPath(t, i, t.length);
    if (!path || path.segments.length < 2) continue;
    const segs = path.segments;
    const variant = segs[segs.length - 1] as string;
    const enumName = segs[segs.length - 2] as string;
    if (!isUpper(variant) || !isUpper(enumName) || enumName === "Self" || inSkipped(file, i)) continue;
    const fn = enclosingFn(file, i);
    const limit = fn?.body !== undefined ? (t[fn.body]?.end ?? t.length) : t.length;
    const arrow = armArrow(t, path.next, limit);
    if (arrow < 0) continue;
    const [bs, be] = armBody(t, arrow, limit);
    const arm: RustFileData["arms"][number] = { e: enumName, v: variant, l: tok.line, c: collectCalls(t, bs, be, 40) };
    if (fn) arm.f = fnIndex.get(fn) as number;
    data.arms.push(arm);
  }
  data.roots = [...roots.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1));
  data.hints = [...hints].sort();
  return data;
}

/**
 * The shared index of Rust code: per-file uses, string constants, functions with their calls,
 * enum-variant match arms, and path roots (one `rust.file` fact per file). Its link phase turns
 * `use` paths and crate references into file-level import edges, so crates and modules are
 * connected in the architecture graph like JS/TS packages.
 */
export const rustIndexExtractor = defineExtractor({
  name: "rust-index",
  version: "1",
  description: "Rust modules: uses, constants, functions and calls, match arms, and crate import edges",
  files: RUST_FILES,
  file(ctx) {
    if (ctx.language !== "rust") return;
    ctx.emit({ type: "rust.file", key: ctx.path, source: { path: ctx.path }, data: rustFileData(parseRust(ctx.text)) });
  },
  async link(ctx) {
    const index = await rustIndex(ctx);
    for (const edge of index.importEdges()) ctx.addImport(edge);
  },
});
