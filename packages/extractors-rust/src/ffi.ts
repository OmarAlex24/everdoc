import { makeEntityId, type Id, type RpcEntity, type SourceRef, type Workspace } from "@groundtruth/ir";
import { defineExtractor, splitCalleeName } from "@groundtruth/sdk";
import type { Token } from "./lexer.js";
import { attrArgs, parseRust, renameCase, type Attr, type RustFile } from "./parse.js";
import { RUST_FILES } from "./program.js";
import { rustIndex, type CrateInfo } from "./resolve.js";
import { summary } from "./shapes.js";

type Bridge = "wasm-bindgen" | "uniffi" | "c-abi";

interface ExportData extends Record<string, unknown> {
  /** Rust function name. */
  name: string;
  /** Name seen from the other language. */
  foreign: string;
  /** Exported type for methods (`impl Engine`), else empty. */
  owner: string;
  bridge: Bridge;
  docs?: string;
}

function hasAttr(attrs: readonly Attr[] | undefined, test: (path: string) => boolean): Attr | undefined {
  return attrs?.find((attr) => test(attr.path));
}

const isWasm = (path: string) => path === "wasm_bindgen" || path.endsWith("::wasm_bindgen");
const isUniffi = (path: string) => path === "uniffi::export" || path === "export" || path.endsWith("uniffi::export");

/** Functions a file exports to other languages (wasm-bindgen, uniffi, `extern "C"` with `no_mangle`). */
export function ffiExports(file: RustFile): Array<ExportData & { line: number }> {
  const t: Token[] = file.tokens;
  const out: Array<ExportData & { line: number }> = [];
  for (const fn of file.fns) {
    if (fn.trait && !fn.impl) continue;
    const wasm = hasAttr(fn.attrs, isWasm) ?? hasAttr(fn.implAttrs, isWasm);
    const uniffi = hasAttr(fn.attrs, (path) => path === "uniffi::export") ?? hasAttr(fn.implAttrs, isUniffi);
    let bridge: Bridge | undefined;
    let foreign = fn.name;
    if (wasm && (fn.vis === "pub" || !fn.impl)) {
      bridge = "wasm-bindgen";
      const own = hasAttr(fn.attrs, isWasm);
      if (own) {
        const args = attrArgs(t, own);
        const range = args.kv.get("js_name");
        if (range) foreign = t[range[0]]?.v ?? foreign;
        if (args.flags.has("start") || args.flags.has("constructor")) foreign = args.flags.has("constructor") ? "new" : foreign;
      }
    } else if (uniffi && (fn.vis === "pub" || fn.trait || !fn.impl)) {
      bridge = "uniffi";
      foreign = renameCase(fn.name, "camelCase");
    } else if (fn.extern === "C" && hasAttr(fn.attrs, (path) => path === "no_mangle" || path === "unsafe")) {
      bridge = "c-abi";
    }
    if (!bridge) continue;
    const data: ExportData & { line: number } = { name: fn.name, foreign, owner: fn.impl ?? "", bridge, line: fn.line };
    if (fn.docs) data.docs = fn.docs;
    out.push(data);
  }
  return out;
}

/** Lowercase alphanumerics of a name (`AcmeFFI` / `acme_ffi` / `acme-ffi` → `acmeffi`). */
function compact(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]/g, "");
}

/** Compact names of file-like words in a text (`../target/AcmeFFI.xcframework` → `acmeffi`). */
function mentions(text: string): Set<string> {
  const out = new Set<string>();
  for (const word of text.match(/[A-Za-z0-9_.-]{3,}/g) ?? []) {
    const base = word.split(".")[0] ?? word;
    out.add(compact(base));
    out.add(compact(word));
  }
  return out;
}

/**
 * Cross-language bridges: functions a crate exports to JavaScript (`#[wasm_bindgen]`), to
 * Swift/Kotlin (`#[uniffi::export]`), or over the C ABI (`extern "C"` + `#[no_mangle]`) become
 * `rpc` entities (transport = the bridge). JS/TS packages that import the wasm module and Swift
 * apps that embed the FFI library (their project or imports name the crate) are their callers,
 * so the system map draws TypeScript → WASM and Swift → Rust edges.
 */
export const rustFfiExtractor = defineExtractor({
  name: "rust-ffi",
  version: "1",
  description: "wasm-bindgen, uniffi, and C ABI exports with their JS/TS and Swift callers",
  files: RUST_FILES,
  file(ctx) {
    if (ctx.language !== "rust" || !/wasm_bindgen|uniffi|no_mangle/.test(ctx.text)) return;
    for (const { line, ...data } of ffiExports(parseRust(ctx.text))) ctx.emit({ type: "rust.ffi.export", key: data.foreign, source: { path: ctx.path, line, symbol: data.name }, data });
  },
  async link(ctx) {
    const index = await rustIndex(ctx);
    const facts = ctx.facts.query({ type: "rust.ffi.export" });
    if (facts.length === 0) return;
    // Exports by crate and bridge kind (JS for wasm-bindgen, native for uniffi and the C ABI), by foreign name.
    const byCrate = new Map<CrateInfo, { js: Map<string, Id[]>; native: Map<string, Id[]> }>();
    for (const fact of facts) {
      const data = fact.data as ExportData;
      const crate = index.crateOfPath(fact.source.path);
      if (!crate) continue;
      const namespace = data.owner || crate.lib;
      const name = `${namespace}.${data.foreign}`;
      const id = makeEntityId("rpc", name);
      const entity: RpcEntity = { id, kind: "rpc", name, method: data.foreign, namespace, transport: data.bridge, source: fact.source, attributes: { framework: data.bridge, language: "rust", symbol: data.name } };
      if (fact.workspace) entity.workspace = fact.workspace;
      const description = summary(data.docs);
      if (description) entity.description = description;
      ctx.addEntity(entity);
      ctx.addLink({ entity: id, role: "define", source: fact.source });
      const fn = index.fnAt(fact.source.path, fact.source.line ?? 0);
      ctx.addLink({ entity: id, role: "handle", source: fact.source, ...(fn && fn.line === fact.source.line ? { calls: index.traceFn(fn) } : {}) });
      let bridges = byCrate.get(crate);
      if (!bridges) byCrate.set(crate, (bridges = { js: new Map(), native: new Map() }));
      const names = data.bridge === "wasm-bindgen" ? bridges.js : bridges.native;
      let ids = names.get(data.foreign);
      if (!ids) names.set(data.foreign, (ids = []));
      if (!ids.includes(id)) ids.push(id);
    }

    const keys = (crate: CrateInfo) => new Set([compact(crate.name), compact(crate.lib)]);
    const references = async (workspace: Workspace, crate: CrateInfo, imports: readonly string[]): Promise<boolean> => {
      const wanted = keys(crate);
      for (const specifier of imports) if (wanted.has(compact((specifier.split("/").pop() ?? "").replace(/\.[cm]?[jt]sx?$/, "").replace(/_bg$/, "")))) return true;
      let text = "";
      try {
        text = await ctx.readFile(workspace.manifest.path);
      } catch {
        return false;
      }
      for (const word of mentions(text)) if (wanted.has(word)) return true;
      return false;
    };
    const link = (ids: readonly Id[] | undefined, source: SourceRef, fn?: number) => {
      for (const id of (ids ?? []).slice(0, 3)) ctx.addLink({ entity: id, role: "call", source, ...(fn !== undefined ? { fn } : {}) });
    };

    // Swift callers of uniffi / C exports.
    const swiftFiles = ctx.facts.query({ type: "swift.file" });
    for (const workspace of ctx.workspaces) {
      const files = swiftFiles.filter((fact) => ctx.workspaceOf(fact.source.path) === workspace.id);
      if (files.length === 0) continue;
      const imports = [...new Set(files.flatMap((fact) => (fact.data["imports"] as string[] | undefined) ?? []))];
      for (const [crate, bridges] of byCrate) {
        if (bridges.native.size === 0 || !(await references(workspace, crate, imports))) continue;
        for (const fact of files) {
          for (const [name, line] of (fact.data["calls"] as Array<[string, number]> | undefined) ?? []) link(bridges.native.get(name), { path: fact.source.path, line });
        }
      }
    }

    // JS/TS callers of wasm-bindgen exports.
    const program = ctx.program;
    if (program) {
      const importsByWorkspace = new Map<Id, string[]>();
      for (const imp of program.imports()) {
        const ws = program.workspaceOf(imp.module);
        if (!ws) continue;
        let list = importsByWorkspace.get(ws);
        if (!list) importsByWorkspace.set(ws, (list = []));
        list.push(imp.specifier);
      }
      const callers = new Map<Id, Array<Map<string, Id[]>>>();
      for (const workspace of ctx.workspaces) {
        if (!importsByWorkspace.has(workspace.id)) continue;
        for (const [crate, bridges] of byCrate) {
          if (bridges.js.size === 0 || !(await references(workspace, crate, importsByWorkspace.get(workspace.id) ?? []))) continue;
          let list = callers.get(workspace.id);
          if (!list) callers.set(workspace.id, (list = []));
          list.push(bridges.js);
        }
      }
      if (callers.size > 0) {
        for (const call of program.calls()) {
          const ws = call.workspace ?? program.workspaceOf(call.module);
          const crates = ws ? callers.get(ws) : undefined;
          if (!crates) continue;
          const name = splitCalleeName(call.calleeName)[1].split(".").pop() ?? "";
          if (name.length < 4) continue;
          for (const names of crates) link(names.get(name), call.source, call.fn);
        }
      }
    }
  },
});
