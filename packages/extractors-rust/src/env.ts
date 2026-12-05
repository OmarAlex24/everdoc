import { makeEntityId, type EnvVarEntity, type SourceRef } from "@groundtruth/ir";
import { defineExtractor, looksSecret } from "@groundtruth/sdk";
import type { Token } from "./lexer.js";
import { inSkipped, mergedAttrArgs, parseRust, readPath, splitTopLevel, stringLiteral, strExpr, tokensText, type RustFile, type StrExpr } from "./parse.js";
import { RUST_FILES } from "./program.js";
import { rustIndex } from "./resolve.js";
import { summary } from "./shapes.js";

interface EnvRead extends Record<string, unknown> {
  name: StrExpr;
  phase: "runtime" | "build";
  via: string;
  required?: boolean;
  optional?: boolean;
  default?: string;
  /** Constant default, resolved at link time. */
  defaultExpr?: StrExpr;
  description?: string;
}

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
/** Variables Cargo sets for build scripts and `env!` (not configuration). */
const CARGO_SET = /^(CARGO(_[A-Z0-9_]+)?|OUT_DIR|TARGET|HOST|NUM_JOBS|OPT_LEVEL|DEBUG|PROFILE|RUSTC(_[A-Z_]+)?|RUSTDOC)$/;

/** How the value of a call ending at `close` is consumed: `.unwrap()`/`?` (required), `.unwrap_or("x")` (default), `.ok()` (optional). */
function consumption(t: Token[], close: number): { required?: boolean; optional?: boolean; default?: string } {
  const next = t[close + 1];
  if (next?.v === "?") return { required: true };
  if (next?.v !== "." || t[close + 2]?.k !== "id") return {};
  const method = t[close + 2]?.v as string;
  if (method === "unwrap" || method === "expect") return { required: true };
  if (method === "unwrap_or" && t[close + 3]?.k === "(") {
    const open = close + 3;
    const value = stringLiteral(t, open + 1, t[open]?.end ?? open);
    const out: { optional: boolean; default?: string } = { optional: true };
    if (value !== undefined) out.default = value;
    else {
      // `unwrap_or_else(|_| "x".into())` and `.unwrap_or("x".to_string())`.
      for (let j = open + 1; j < (t[open]?.end ?? open); j++) if (t[j]?.k === "str") {
        out.default = t[j]?.v as string;
        break;
      }
    }
    return out;
  }
  if (/^(unwrap_or_else|unwrap_or_default|ok|is_ok|is_err|map|map_or|map_or_else|and_then|or|or_else|is_some|is_none|unwrap_or_else)$/.test(method)) return { optional: true };
  return {};
}

/** Env reads of one file. */
export function envReads(file: RustFile): Array<EnvRead & { line: number }> {
  const t = file.tokens;
  const out: Array<EnvRead & { line: number }> = [];
  for (let i = 0; i < t.length; i++) {
    const tok = t[i] as Token;
    if (tok.k !== "id" || t[i - 1]?.v === "::" || t[i - 1]?.v === ".") continue;
    // `env!("X")`, `option_env!("X")`.
    if ((tok.v === "env" || tok.v === "option_env") && t[i + 1]?.v === "!" && t[i + 2]?.k === "(") {
      if (inSkipped(file, i)) continue;
      const open = i + 2;
      const first = splitTopLevel(t, open + 1, t[open]?.end ?? open)[0];
      if (!first) continue;
      out.push({ name: strExpr(t, first[0], first[1]), phase: "build", via: `${tok.v}!`, ...(tok.v === "env" ? { required: true } : { optional: true }), line: tok.line });
      i = t[open]?.end ?? i;
      continue;
    }
    const path = readPath(t, i, t.length);
    if (!path || t[path.next]?.k !== "(") continue;
    const segs = path.segments;
    const last = segs[segs.length - 1];
    const owner = segs[segs.length - 2];
    const runtime = (owner === "env" && (last === "var" || last === "var_os")) || ((owner === "dotenvy" || owner === "dotenv") && last === "var");
    if (!runtime || inSkipped(file, i)) continue;
    const open = path.next;
    const close = t[open]?.end ?? open;
    const first = splitTopLevel(t, open + 1, close)[0];
    if (!first) continue;
    out.push({ name: strExpr(t, first[0], first[1]), phase: "runtime", via: owner === "env" ? "std::env" : (owner as string), ...consumption(t, close), line: tok.line });
    i = close;
  }
  // clap: `#[arg(env = "X")]` (and `#[clap(env)]`, named after the field).
  for (const item of file.items) {
    const fields = item.kind === "struct" ? (item.fields ?? []) : item.kind === "enum" ? item.variants.flatMap((variant) => variant.fields ?? []) : [];
    for (const field of fields) {
      const args = mergedAttrArgs(t, field.attrs, ["arg", "clap", "structopt"]);
      if (!args || !(args.kv.has("env") || args.flags.has("env"))) continue;
      const range = args.kv.get("env");
      const name: StrExpr = range ? strExpr(t, range[0], range[1]) : { s: field.name.toUpperCase() };
      const read: EnvRead & { line: number } = { name, phase: "runtime", via: "clap", optional: true, line: field.line };
      const fallback = args.kv.get("default_value") ?? args.kv.get("default_value_t");
      if (fallback) {
        const value = strExpr(t, fallback[0], fallback[1]);
        read.default = "s" in value ? value.s : tokensText(t, fallback[0], fallback[1]);
        if ("ref" in value || "fmt" in value || "concat" in value) read.defaultExpr = value;
      }
      const description = summary(field.docs);
      if (description) read.description = description;
      out.push(read);
    }
  }
  return out;
}

/**
 * Environment variables read by Rust code: `std::env::var`/`var_os` and `dotenvy::var` (runtime;
 * required when unwrapped, defaults from `unwrap_or`), `env!`/`option_env!` (build-time), and
 * clap `#[arg(env = "X")]` flags (with their defaults and docs). Names may be constants.
 * Variables Cargo itself sets (`CARGO_*`, `OUT_DIR`, ...) are not configuration and are skipped.
 */
export const rustEnvExtractor = defineExtractor({
  name: "rust-env",
  version: "1",
  description: "Env vars from std::env, env!/option_env!, dotenvy, and clap env flags",
  files: RUST_FILES,
  file(ctx) {
    if (ctx.language !== "rust" || !/\benv\b|dotenv/.test(ctx.text)) return;
    for (const { line, ...data } of envReads(parseRust(ctx.text))) ctx.emit({ type: "rust.env", key: "s" in data.name ? data.name.s : "", source: { path: ctx.path, line }, data });
  },
  async link(ctx) {
    const index = await rustIndex(ctx);
    const vars = new Map<string, { reads: Array<{ source: SourceRef; read: EnvRead; workspace?: string }> }>();
    for (const fact of ctx.facts.query({ type: "rust.env" })) {
      const read = { ...(fact.data as EnvRead) };
      const { value, complete } = index.evalStr(read.name, fact.source.path, fact.source.line ?? 0);
      if (!complete || !ENV_NAME.test(value)) continue;
      const buildScript = /(^|\/)build\.rs$/.test(fact.source.path);
      if (/^CARGO/.test(value) || (CARGO_SET.test(value) && (read.phase === "build" || buildScript))) continue;
      if (read.defaultExpr) {
        const resolved = index.evalStr(read.defaultExpr, fact.source.path, fact.source.line ?? 0);
        if (resolved.complete) read.default = resolved.value;
      }
      let entry = vars.get(value);
      if (!entry) vars.set(value, (entry = { reads: [] }));
      entry.reads.push({ source: fact.source, read, ...(fact.workspace ? { workspace: fact.workspace } : {}) });
    }
    for (const [name, { reads }] of [...vars.entries()].sort(([a], [b]) => (a < b ? -1 : 1))) {
      // Definition: a documented flag first, then the first read.
      const ranked = [...reads].sort((a, b) => Number(b.read.via === "clap") - Number(a.read.via === "clap") || (a.source.path < b.source.path ? -1 : a.source.path > b.source.path ? 1 : (a.source.line ?? 0) - (b.source.line ?? 0)));
      const definition = ranked[0] as (typeof ranked)[number];
      const id = makeEntityId("env-var", name);
      const via = [...new Set(reads.map((entry) => entry.read.via))].sort();
      const entity: EnvVarEntity = { id, kind: "env-var", name, source: definition.source, attributes: { via: via.join(","), reads: reads.length } };
      if (definition.workspace) entity.workspace = definition.workspace;
      const fallback = reads.find((entry) => entry.read.default !== undefined)?.read.default;
      if (fallback !== undefined) entity.default = fallback;
      const required = reads.some((entry) => entry.read.required) && !reads.some((entry) => entry.read.optional || entry.read.default !== undefined);
      const optional = reads.some((entry) => entry.read.optional || entry.read.default !== undefined);
      if (required) entity.required = true;
      else if (optional) entity.required = false;
      if (looksSecret(name)) entity.secret = true;
      const description = reads.map((entry) => entry.read.description).find(Boolean);
      if (description) entity.description = description;
      if (reads.every((entry) => entry.read.phase === "build")) entity.tags = ["build-time"];
      ctx.addEntity(entity);
      for (const entry of reads) ctx.addLink({ entity: id, role: "read", source: entry.source });
    }
  },
});
