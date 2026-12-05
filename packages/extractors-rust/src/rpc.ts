import { makeEntityId, type RpcEntity, type TypeShape } from "@groundtruth/ir";
import { defineExtractor, type Fact } from "@groundtruth/sdk";
import { derives, parseRust } from "./parse.js";
import { RUST_FILES } from "./program.js";
import { rustIndex, type CrateInfo, type RustIndex } from "./resolve.js";
import { rustSchemaIds, schemaTarget } from "./schemas.js";
import { linkRefs, serdeOptions, summary, variantPayload, variantWireName } from "./shapes.js";

interface ProtocolData extends Record<string, unknown> {
  name: string;
  mod: string[];
  docs?: string;
  tag?: string;
  variants: Array<{ name: string; wire: string; line: number; docs?: string; input?: TypeShape }>;
}

/** Enum names that read as a set of requests/commands rather than data. */
const PROTOCOL_NAME = /(Request|Command|Cmd|Op|Operation|Call|Rpc|Method|Action|Message|Msg)s?$/;
/** Files and crates that hold protocol definitions. */
const PROTOCOL_PATH = /(^|[/_-])(proto|protos|protocol|protocols|rpc|ipc|wire|messages?)([/_.-]|$)/;

/**
 * Wire protocols from serde enums: a `Request`/`Command`/`Op`/`Message` enum that is internally
 * tagged (`#[serde(tag = "op")]`) or lives in a protocol module or crate becomes one `rpc` entity
 * per variant (method = its wire name). `match` arms on the variant are its handlers (with their
 * call traces) and constructions of the variant elsewhere are its callers, across crates.
 */
export const rustRpcExtractor = defineExtractor({
  name: "rust-rpc",
  version: "1",
  description: "Tagged serde request/command enums as RPC methods with handler arms and callers",
  files: RUST_FILES,
  file(ctx) {
    if (ctx.language !== "rust" || !/Serialize|Deserialize/.test(ctx.text)) return;
    const file = parseRust(ctx.text);
    const t = file.tokens;
    for (const item of file.items) {
      if (item.kind !== "enum" || item.variants.length < 2 || !PROTOCOL_NAME.test(item.name)) continue;
      const derived = derives(t, item.attrs);
      if (!derived.has("Serialize") && !derived.has("Deserialize")) continue;
      if (derived.has("Subcommand") || derived.has("ValueEnum") || derived.has("Parser")) continue;
      const options = serdeOptions(t, item.attrs);
      if (!(options.tag || options.untagged || PROTOCOL_PATH.test(ctx.path))) continue;
      const data: ProtocolData = {
        name: item.name,
        mod: item.mod,
        variants: item.variants.map((variant) => {
          const out: ProtocolData["variants"][number] = { name: variant.name, wire: variantWireName(t, variant, options.renameAll), line: variant.line };
          if (variant.docs) out.docs = variant.docs;
          const input = variantPayload(t, variant);
          if (input) out.input = input;
          return out;
        }),
      };
      if (item.docs) data.docs = item.docs;
      if (options.tag) data.tag = options.tag;
      ctx.emit({ type: "rust.protocol", key: item.name, source: { path: ctx.path, line: item.line, symbol: item.name }, data });
    }
  },
  async link(ctx) {
    const index = await rustIndex(ctx);
    const facts = ctx.facts.query({ type: "rust.protocol" }) as ReadonlyArray<Fact<string, ProtocolData>>;
    if (facts.length === 0) return;
    const schemas = rustSchemaIds(ctx.facts);
    const counts = new Map<string, number>();
    for (const fact of facts) counts.set(fact.key, (counts.get(fact.key) ?? 0) + 1);
    // Which protocol enum a usage in `crate` means: its own crate's, else a dependency's.
    const byName = new Map<string, Array<{ fact: Fact<string, ProtocolData>; crate: CrateInfo | undefined }>>();
    for (const fact of facts) {
      let list = byName.get(fact.key);
      if (!list) byName.set(fact.key, (list = []));
      list.push({ fact, crate: index.crateOfPath(fact.source.path) });
    }
    const owner = (name: string, crate: CrateInfo): Fact<string, ProtocolData> | undefined => {
      const list = byName.get(name) ?? [];
      const own = list.filter((entry) => entry.crate === crate);
      if (own.length > 0) return own.length === 1 ? own[0]?.fact : undefined;
      const deps = list.filter((entry) => entry.crate && crate.deps.has(entry.crate.id));
      return deps.length === 1 ? deps[0]?.fact : undefined;
    };
    for (const fact of facts) {
      const data = fact.data;
      const crate = index.crateOfPath(fact.source.path);
      const file = index.files.get(fact.source.path);
      const lastMod = [...(file?.mod ?? []), ...data.mod].pop();
      const namespace = (counts.get(fact.key) ?? 0) > 1 ? `${lastMod ?? crate?.lib ?? "crate"}::${data.name}` : data.name;
      const transport = transportOf(index, crate);
      const variants = new Set(data.variants.map((variant) => variant.name));
      // Dispatcher crates: a client may also match a few variants it sends (to prompt for a
      // password, say); the crate(s) handling most variants are the servers.
      const handled = new Map<CrateInfo, number>();
      const calling = new Set<CrateInfo>();
      for (const variant of data.variants) {
        const key = `${data.name}::${variant.name}`;
        for (const arm of new Set((index.handlerArms().get(key) ?? []).filter((arm) => owner(data.name, arm.crate) === fact).map((arm) => arm.crate))) handled.set(arm, (handled.get(arm) ?? 0) + 1);
        for (const usage of index.variantUsages().get(key) ?? []) if (owner(data.name, usage.crate) === fact) calling.add(usage.crate);
      }
      const most = Math.max(0, ...handled.values());
      const dispatchers = new Set([...handled.entries()].filter(([handler, count]) => count * 2 >= most || !calling.has(handler)).map(([handler]) => handler));
      for (const variant of data.variants) {
        const name = `${namespace}.${variant.wire}`;
        const id = makeEntityId("rpc", name);
        const source = { path: fact.source.path, line: variant.line, symbol: `${data.name}::${variant.name}` };
        const entity: RpcEntity = { id, kind: "rpc", name, method: variant.wire, namespace, transport, source, attributes: { framework: "serde", language: "rust", enum: data.name, ...(data.tag ? { tag: data.tag } : {}) } };
        if (fact.workspace) entity.workspace = fact.workspace;
        if (variant.input) entity.input = linkRefs(variant.input, (type) => schemaTarget(schemas, type, fact.source.path));
        const description = summary(variant.docs);
        if (description) entity.description = description;
        ctx.addEntity(entity);
        ctx.addLink({ entity: id, role: "define", source });
        if (!variants.has(variant.name)) continue;
        const key = `${data.name}::${variant.name}`;
        for (const arm of index.handlerArms().get(key) ?? []) {
          if (owner(data.name, arm.crate) !== fact || !dispatchers.has(arm.crate)) continue;
          ctx.addLink({ entity: id, role: "handle", source: arm.source, calls: arm.calls() });
        }
        for (const usage of index.variantUsages().get(key) ?? []) {
          if (owner(data.name, usage.crate) !== fact) continue;
          ctx.addLink({ entity: id, role: "call", source: usage.source });
        }
      }
    }
  },
});

/** Transport of a crate's protocol from what its files use (Unix sockets, WebSockets, TCP), else `json`. */
function transportOf(index: RustIndex, crate: CrateInfo | undefined): string {
  if (!crate) return "json";
  const hints = new Set<string>();
  for (const file of index.files.values()) if (file.crate === crate) for (const hint of file.data.hints) hints.add(hint);
  for (const hint of ["unix-socket", "named-pipe", "websocket", "tcp"]) if (hints.has(hint)) return hint;
  return "json";
}
