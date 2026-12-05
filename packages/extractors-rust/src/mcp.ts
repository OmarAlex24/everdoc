import { makeEntityId, type Field, type McpToolEntity, type SourceRef, type TypeShape } from "@groundtruth/ir";
import { defineExtractor } from "@groundtruth/sdk";
import type { Token } from "./lexer.js";
import { attrArgs, armArrow, armBody, collectCalls, enclosingFn, inSkipped, parseRust, splitTopLevel, strExpr, type CallRef, type RustFile, type StrExpr } from "./parse.js";
import { RUST_FILES } from "./program.js";
import { rustIndex } from "./resolve.js";
import { summary } from "./shapes.js";

/** A JSON-like value read from `json!` tokens (non-literal parts are `{ expr }`). */
type JsonLike = string | number | boolean | null | JsonLike[] | { [key: string]: JsonLike } | { expr: StrExpr };

interface ToolData extends Record<string, unknown> {
  name: StrExpr;
  description?: StrExpr;
  input?: TypeShape;
  framework: string;
}

interface DispatchData extends Record<string, unknown> {
  name: StrExpr;
  fn?: number;
  calls: CallRef[];
}

function isExpr(value: JsonLike | undefined): value is { expr: StrExpr } {
  return typeof value === "object" && value !== null && !Array.isArray(value) && "expr" in value && Object.keys(value).length === 1;
}

/** Reads a `json!` value from a token range. */
function jsonValue(t: Token[], start: number, end: number): JsonLike {
  const first = t[start];
  if (!first) return null;
  if (first.k === "{" && first.end === end - 1) {
    const out: { [key: string]: JsonLike } = {};
    for (const [s, e] of splitTopLevel(t, start + 1, end - 1)) {
      const key = t[s];
      if (!key || (key.k !== "str" && key.k !== "id") || t[s + 1]?.v !== ":") continue;
      out[key.v] = jsonValue(t, s + 2, e);
    }
    return out;
  }
  if (first.k === "[" && first.end === end - 1) return splitTopLevel(t, start + 1, end - 1).map(([s, e]) => jsonValue(t, s, e));
  if (end - start === 1) {
    if (first.k === "str") return first.v;
    if (first.k === "num") return Number(first.v.replace(/_/g, "").replace(/[a-z]+$/i, "")) || 0;
    if (first.v === "true" || first.v === "false") return first.v === "true";
    if (first.v === "null") return null;
  }
  return { expr: strExpr(t, start, end) };
}

/** JSON Schema (as written in `json!`) → type shape. */
export function jsonSchemaShape(schema: JsonLike | undefined): TypeShape {
  if (!schema || typeof schema !== "object" || Array.isArray(schema) || isExpr(schema)) return { kind: "primitive", name: "unknown" };
  const record = schema as { [key: string]: JsonLike };
  const union = (record["anyOf"] ?? record["oneOf"]) as JsonLike;
  if (Array.isArray(union)) return { kind: "union", members: union.map(jsonSchemaShape) };
  if (Array.isArray(record["enum"])) return { kind: "union", members: (record["enum"] as JsonLike[]).filter((value): value is string | number | boolean | null => value === null || typeof value !== "object").map((value) => ({ kind: "literal", value })) };
  const type = record["type"];
  if (Array.isArray(type)) return { kind: "union", members: type.map((member) => jsonSchemaShape({ ...record, type: member })) };
  switch (type) {
    case "string":
      return { kind: "primitive", name: "string" };
    case "number":
    case "integer":
      return { kind: "primitive", name: "number" };
    case "boolean":
      return { kind: "primitive", name: "boolean" };
    case "null":
      return { kind: "primitive", name: "null" };
    case "array":
      return { kind: "array", element: jsonSchemaShape(record["items"]) };
    default: {
      const properties = record["properties"];
      if (type !== "object" && (!properties || typeof properties !== "object")) return { kind: "primitive", name: "unknown" };
      const required = new Set(Array.isArray(record["required"]) ? (record["required"] as JsonLike[]).filter((value): value is string => typeof value === "string") : []);
      const fields: Field[] = [];
      for (const [name, value] of Object.entries(properties && typeof properties === "object" && !Array.isArray(properties) && !isExpr(properties) ? (properties as { [key: string]: JsonLike }) : {})) {
        const field: Field = { name, type: jsonSchemaShape(value) };
        if (!required.has(name)) field.optional = true;
        const description = value && typeof value === "object" && !Array.isArray(value) ? (value as { [key: string]: JsonLike })["description"] : undefined;
        if (typeof description === "string") field.description = summary(description) ?? description;
        fields.push(field);
      }
      const out: TypeShape = { kind: "object", fields };
      const additional = record["additionalProperties"];
      if (additional && typeof additional === "object") out.additional = jsonSchemaShape(additional);
      return out;
    }
  }
}

/** Key → value token range of a `{ "key": value, .. }` object literal at `start` (its `{`). */
function objectEntries(t: Token[], start: number): Map<string, [number, number]> {
  const out = new Map<string, [number, number]>();
  const close = t[start]?.end ?? start;
  for (const [s, e] of splitTopLevel(t, start + 1, close)) {
    const key = t[s];
    if (key && (key.k === "str" || key.k === "id") && t[s + 1]?.v === ":") out.set(key.v, [s + 2, e]);
  }
  return out;
}

/**
 * Input shape of an `inputSchema` value: a JSON Schema object, or a helper call that wraps a
 * properties object and a required list (`schema(json!({ "q": {..} }), &["q"])`).
 */
function inputShape(t: Token[], start: number, end: number): TypeShape {
  const value = jsonValue(t, start, end);
  if (!isExpr(value)) return jsonSchemaShape(value);
  let properties: JsonLike | undefined;
  const required: JsonLike[] = [];
  const open = t[start + 1]?.k === "(" ? start + 1 : -1;
  if (t[start]?.k === "id" && open > 0 && t[open]?.end === end - 1) {
    const args = splitTopLevel(t, open + 1, end - 1);
    for (const [index, [s, e]] of args.entries()) {
      let k = s;
      while (k < e && t[k]?.k !== "{") k++;
      if (index === 0 && k < e) properties = jsonValue(t, k, (t[k]?.end ?? k) + 1);
      else if (index > 0) for (let j = s; j < e; j++) if (t[j]?.k === "str") required.push(t[j]?.v as string);
    }
  }
  if (!properties || typeof properties !== "object" || Array.isArray(properties) || isExpr(properties)) return { kind: "primitive", name: "unknown" };
  const record = properties as { [key: string]: JsonLike };
  // A complete schema has a string `type` or a `properties` object; anything else is the properties map
  // (whose own keys may well include `type`).
  const isSchema = typeof record["type"] === "string" || (typeof record["properties"] === "object" && record["properties"] !== null && !isExpr(record["properties"]));
  return jsonSchemaShape(isSchema ? record : { type: "object", properties: record, required });
}

/** MCP tool declarations and `tools/call` dispatch arms of one file. */
export function mcpFacts(file: RustFile, text: string): { tools: Array<ToolData & { line: number }>; dispatch: Array<DispatchData & { line: number }> } {
  const t = file.tokens;
  const tools: Array<ToolData & { line: number }> = [];
  const dispatch: Array<DispatchData & { line: number }> = [];
  const fnIndex = new Map(file.fns.map((fn, index) => [fn, index]));
  for (let i = 0; i < t.length; i++) {
    const tok = t[i] as Token;
    // `json!({ "name": .., "description": .., "inputSchema": {..} })` objects.
    if (tok.k === "{" && tok.end !== undefined && t[i + 1]?.k === "str" && t[i + 2]?.v === ":") {
      const entries = objectEntries(t, i);
      const schema = entries.get("inputSchema") ?? entries.get("input_schema");
      const name = entries.get("name");
      if (schema && name && !inSkipped(file, i)) {
        const data: ToolData = { name: strExpr(t, name[0], name[1]), input: inputShape(t, schema[0], schema[1]), framework: "json-rpc" };
        const description = entries.get("description");
        if (description) data.description = strExpr(t, description[0], description[1]);
        tools.push({ ...data, line: tok.line });
      }
      continue;
    }
    // `Tool { name: "x".into(), description: .., input_schema: .. }` and `Tool::new("x", "desc", ..)`.
    if (tok.k === "id" && tok.v === "Tool" && t[i - 1]?.v !== "::" && !inSkipped(file, i)) {
      const next = t[i + 1];
      if (next?.k === "{" && next.end !== undefined) {
        let name: StrExpr | undefined;
        let description: StrExpr | undefined;
        for (const [s, e] of splitTopLevel(t, i + 2, next.end)) {
          if (t[s + 1]?.v !== ":") continue;
          if (t[s]?.v === "name") name = strExpr(t, s + 2, e);
          if (t[s]?.v === "description") description = strExpr(t, s + 2, e);
        }
        if (name && !("dyn" in name)) tools.push({ name, ...(description ? { description } : {}), framework: "mcp-rust", line: tok.line });
      } else if (next?.v === "::" && t[i + 2]?.v === "new" && t[i + 3]?.k === "(") {
        const args = splitTopLevel(t, i + 4, t[i + 3]?.end ?? i + 3);
        const name = args[0] ? strExpr(t, args[0][0], args[0][1]) : undefined;
        const description = args[1] ? strExpr(t, args[1][0], args[1][1]) : undefined;
        if (name && !("dyn" in name)) tools.push({ name, ...(description && !("dyn" in description) ? { description } : {}), framework: "mcp-rust", line: tok.line });
      }
    }
  }
  // `#[tool(name = "x", description = "..")] fn x()` (rmcp and similar macros).
  for (const fn of file.fns) {
    const attr = fn.attrs.find((candidate) => candidate.path === "tool" || candidate.path.endsWith("::tool"));
    if (!attr) continue;
    const args = attrArgs(t, attr);
    const nameRange = args.kv.get("name");
    const descriptionRange = args.kv.get("description");
    const data: ToolData = { name: (nameRange ? strExpr(t, nameRange[0], nameRange[1]) : undefined) ?? { s: fn.name }, framework: "rmcp" };
    if (descriptionRange) data.description = strExpr(t, descriptionRange[0], descriptionRange[1]);
    else if (fn.docs) data.description = { s: fn.docs };
    tools.push({ ...data, line: fn.line });
    const body = fn.body !== undefined ? t[fn.body] : undefined;
    if (body && fn.body !== undefined) dispatch.push({ name: data.name, fn: fnIndex.get(fn) as number, calls: collectCalls(t, fn.body + 1, body.end ?? fn.body, 40), line: fn.line });
  }
  // Arms of a `tools/call` dispatcher: `"search" => ...` or `SEARCH_TOOL => ...` (a constant).
  if (text.includes("tools/call")) {
    for (let i = 0; i < t.length; i++) {
      const tok = t[i] as Token;
      const literal = tok.k === "str" && /^[A-Za-z_][\w.-]*$/.test(tok.v);
      const constant = tok.k === "id" && /^[A-Z][A-Z0-9_]+$/.test(tok.v) && t[i - 1]?.v !== "::";
      if ((!literal && !constant) || inSkipped(file, i)) continue;
      const prev = t[i - 1];
      if (prev && prev.v !== "{" && prev.v !== "," && prev.v !== "|" && prev.k !== "{" && prev.k !== "}") continue;
      const fn = enclosingFn(file, i);
      const limit = fn?.body !== undefined ? (t[fn.body]?.end ?? t.length) : t.length;
      const arrow = armArrow(t, i + 1, limit);
      if (arrow < 0) continue;
      const [bs, be] = armBody(t, arrow, limit);
      dispatch.push({ name: literal ? { s: tok.v } : { ref: [tok.v] }, ...(fn ? { fn: fnIndex.get(fn) as number } : {}), calls: collectCalls(t, bs, be, 40), line: tok.line });
    }
  }
  return { tools, dispatch };
}

/**
 * MCP tools declared by Rust servers: `json!` tool objects with `name` + `inputSchema` (the
 * `tools/list` payload, input shapes from the JSON Schema), `#[tool(..)]` functions, and
 * `Tool { name, .. }` / `Tool::new(..)` values; names may be constants. String arms of the
 * `tools/call` dispatcher (or the `#[tool]` function itself) are the handlers.
 */
export const rustMcpExtractor = defineExtractor({
  name: "rust-mcp",
  version: "1",
  description: "MCP tools from json! tool lists, #[tool] functions, and Tool values, with dispatch arms",
  files: RUST_FILES,
  file(ctx) {
    if (ctx.language !== "rust" || !/inputSchema|input_schema|#\[tool|\bTool\s*(\{|::new)|tools\/call/.test(ctx.text)) return;
    const { tools, dispatch } = mcpFacts(parseRust(ctx.text), ctx.text);
    for (const { line, ...data } of tools) ctx.emit({ type: "rust.mcp.tool", key: "s" in data.name ? data.name.s : "", source: { path: ctx.path, line }, data });
    for (const { line, ...data } of dispatch) ctx.emit({ type: "rust.mcp.dispatch", key: "s" in data.name ? data.name.s : "", source: { path: ctx.path, line }, data });
  },
  async link(ctx) {
    const index = await rustIndex(ctx);
    // A tool name may be served by several crates (two MCP servers sharing a tool): its first
    // declaration defines it, and every serving crate's dispatcher handles it.
    const tools = new Map<string, { source: SourceRef; data: ToolData; workspace?: string; crates: Set<unknown> }>();
    for (const fact of ctx.facts.query({ type: "rust.mcp.tool" })) {
      const data = fact.data as ToolData;
      const { value, complete } = index.evalStr(data.name, fact.source.path, fact.source.line ?? 0);
      if (!complete || !/^[A-Za-z_][\w.-]*$/.test(value)) continue;
      const crate = index.crateOfPath(fact.source.path);
      const existing = tools.get(value);
      if (existing) existing.crates.add(crate);
      else tools.set(value, { source: fact.source, data, ...(fact.workspace ? { workspace: fact.workspace } : {}), crates: new Set([crate]) });
    }
    const dispatch = ctx.facts.query({ type: "rust.mcp.dispatch" }).map((fact) => ({ fact, name: index.evalStr((fact.data as DispatchData).name, fact.source.path, fact.source.line ?? 0) }));
    for (const [name, tool] of [...tools.entries()].sort(([a], [b]) => (a < b ? -1 : 1))) {
      const id = makeEntityId("mcp-tool", name);
      const entity: McpToolEntity = { id, kind: "mcp-tool", name, source: tool.source, attributes: { framework: tool.data.framework, language: "rust" } };
      if (tool.workspace) entity.workspace = tool.workspace;
      if (tool.data.description) {
        const description = index.evalStr(tool.data.description, tool.source.path, tool.source.line ?? 0);
        if (description.complete) entity.description = summary(description.value) ?? description.value;
      }
      if (tool.data.input) entity.input = tool.data.input;
      ctx.addEntity(entity);
      ctx.addLink({ entity: id, role: "define", source: tool.source });
      for (const { fact, name: handled } of dispatch) {
        if (!handled.complete || handled.value !== name || !tool.crates.has(index.crateOfPath(fact.source.path))) continue;
        const data = fact.data as DispatchData;
        const fn = data.fn !== undefined ? index.fnsOf(fact.source.path)[data.fn] : undefined;
        ctx.addLink({ entity: id, role: "handle", source: { ...fact.source, ...(fn ? { symbol: fn.name } : {}) }, calls: index.trace(fact.source.path, data.calls, fn?.impl, fn?.mod) });
      }
    }
  },
});
