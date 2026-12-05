import { makeEntityId, type ExternalProcessEntity, type SourceRef } from "@groundtruth/ir";
import { defineExtractor } from "@groundtruth/sdk";
import type { Token } from "./lexer.js";
import { inSkipped, parseRust, readPath, splitTopLevel, stringLiteral, strExpr, type RustFile, type StrExpr } from "./parse.js";
import { RUST_FILES } from "./program.js";
import { rustIndex } from "./resolve.js";

interface SpawnData extends Record<string, unknown> {
  command: StrExpr;
  args: string[];
}

/** True when `Command` in this file is `std::process::Command` / `tokio::process::Command` rather than clap's. */
function processCommand(text: string): boolean {
  if (/\b(std|tokio|async_std|smol|async_process)::process::(\{[^}]*\bCommand\b|Command\b)/.test(text)) return true;
  if (/use\s+clap::(\{[^}]*\bCommand\b|Command\b)/.test(text)) return false;
  return /\bprocess::Command\b/.test(text);
}

/** `Command::new(..)` spawns of one file with their literal `.arg(..)`/`.args([..])`. */
export function spawns(file: RustFile, text: string): Array<SpawnData & { line: number }> {
  const t = file.tokens;
  const out: Array<SpawnData & { line: number }> = [];
  const imported = processCommand(text);
  for (let i = 0; i < t.length; i++) {
    const tok = t[i] as Token;
    if (tok.k !== "id" || t[i - 1]?.v === "::" || t[i - 1]?.v === ".") continue;
    const path = readPath(t, i, t.length);
    if (!path) continue;
    const segs = path.segments;
    i = path.next - 1;
    if (segs[segs.length - 1] !== "new" || segs[segs.length - 2] !== "Command" || t[path.next]?.k !== "(") continue;
    const qualified = segs.length >= 3 && segs[segs.length - 3] === "process";
    if (!(qualified || imported) || inSkipped(file, i)) continue;
    const open = path.next;
    const close = t[open]?.end ?? open;
    const first = splitTopLevel(t, open + 1, close)[0];
    if (!first) continue;
    const args: string[] = [];
    // Literal arguments from the builder chain: `.arg("x")`, `.args(["a", "b"])`.
    let j = close + 1;
    while (t[j]?.v === "." && t[j + 1]?.k === "id" && t[j + 2]?.k === "(" && args.length < 8) {
      const name = t[j + 1]?.v;
      const argOpen = j + 2;
      const argClose = t[argOpen]?.end ?? argOpen;
      if (name === "arg") {
        const literal = stringLiteral(t, argOpen + 1, argClose);
        if (literal !== undefined) args.push(literal);
      } else if (name === "args") {
        for (let k = argOpen + 1; k < argClose; k++) if (t[k]?.k === "str") args.push(t[k]?.v as string);
      }
      j = argClose + 1;
    }
    out.push({ command: strExpr(t, first[0], first[1]), args: args.slice(0, 8), line: tok.line });
  }
  return out;
}

/**
 * External processes started with `std::process::Command::new(..)` or
 * `tokio::process::Command::new(..)` (program names from literals or constants), with their
 * literal arguments; clap's builder `Command` is told apart by the file's imports.
 */
export const rustSpawnExtractor = defineExtractor({
  name: "rust-spawn",
  version: "1",
  description: "External processes started with std/tokio process::Command",
  files: RUST_FILES,
  file(ctx) {
    if (ctx.language !== "rust" || !/Command::new/.test(ctx.text)) return;
    for (const { line, ...data } of spawns(parseRust(ctx.text), ctx.text)) ctx.emit({ type: "rust.spawn", key: "s" in data.command ? data.command.s : "", source: { path: ctx.path, line }, data });
  },
  async link(ctx) {
    const index = await rustIndex(ctx);
    const processes = new Map<string, { source: SourceRef; args: string[]; sites: SourceRef[]; workspace?: string }>();
    for (const fact of ctx.facts.query({ type: "rust.spawn" })) {
      const data = fact.data as SpawnData;
      const { value, complete } = index.evalStr(data.command, fact.source.path, fact.source.line ?? 0);
      if (!complete || value.trim() === "") continue;
      const command = value.includes("/") ? (value.split("/").pop() as string) : value;
      let entry = processes.get(command);
      if (!entry) processes.set(command, (entry = { source: fact.source, args: data.args, sites: [], ...(fact.workspace ? { workspace: fact.workspace } : {}) }));
      entry.sites.push(fact.source);
    }
    for (const [command, entry] of [...processes.entries()].sort(([a], [b]) => (a < b ? -1 : 1))) {
      const id = makeEntityId("external-process", command);
      // Env vars and processes are shared concepts (a JS/TS package may read or spawn the same one), so
      // they carry no language-specific attributes that would leak into a merged entity.
      const entity: ExternalProcessEntity = { id, kind: "external-process", name: command, command, source: entry.source, via: "spawn" };
      if (entry.args.length > 0) entity.args = entry.args;
      if (entry.workspace) entity.workspace = entry.workspace;
      ctx.addEntity(entity);
      for (const site of entry.sites) ctx.addLink({ entity: id, role: "spawn", source: site });
    }
  },
});
