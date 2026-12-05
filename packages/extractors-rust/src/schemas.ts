import { computeShapeHash, makeEntityId, type Id, type SchemaEntity, type TypeShape } from "@groundtruth/ir";
import { defineExtractor, type ReadonlyFactStore } from "@groundtruth/sdk";
import { derives, parseRust } from "./parse.js";
import { RUST_FILES } from "./program.js";
import { rustIndex } from "./resolve.js";
import { enumShape, fieldsShape, linkRefs, rustTypeShape, serdeOptions, summary } from "./shapes.js";

interface SchemaData extends Record<string, unknown> {
  name: string;
  mod: string[];
  shape: TypeShape;
  kind: "struct" | "enum";
  docs?: string;
  tag?: string;
}

const SERDE = new Set(["Serialize", "Deserialize"]);

/**
 * Schema IDs by type name for every public serde type: `schema:<Name>` when the name is unique
 * in the workspace, else qualified with the defining file (`schema:<Name>:<path>`), like JS/TS schemas.
 */
export function rustSchemaIds(facts: ReadonlyFactStore): Map<string, Array<{ id: Id; path: string }>> {
  let ids = cache.get(facts);
  if (ids) return ids;
  ids = new Map();
  const all = facts.query({ type: "rust.schema" });
  const counts = new Map<string, number>();
  for (const fact of all) counts.set(fact.key, (counts.get(fact.key) ?? 0) + 1);
  for (const fact of all) {
    const data = fact.data as SchemaData;
    const qualifier = data.mod.length > 0 ? `${fact.source.path}#${data.mod.join("::")}` : fact.source.path;
    const id = (counts.get(fact.key) ?? 0) > 1 ? makeEntityId("schema", data.name, qualifier) : makeEntityId("schema", data.name);
    let list = ids.get(data.name);
    if (!list) ids.set(data.name, (list = []));
    if (!list.some((entry) => entry.id === id)) list.push({ id, path: fact.source.path });
  }
  cache.set(facts, ids);
  return ids;
}

const cache = new WeakMap<ReadonlyFactStore, Map<string, Array<{ id: Id; path: string }>>>();

/** Resolves a type name to a schema ID, preferring a schema in the same crate directory. */
export function schemaTarget(ids: Map<string, Array<{ id: Id; path: string }>>, name: string, near?: string): Id | undefined {
  const list = ids.get(name);
  if (!list || list.length === 0) return undefined;
  if (list.length === 1) return list[0]?.id;
  if (near) {
    const dir = near.split("/").slice(0, 2).join("/");
    const local = list.filter((entry) => entry.path.startsWith(`${dir}/`));
    if (local.length === 1) return local[0]?.id;
  }
  return undefined;
}

/**
 * Public serde types (`#[derive(Serialize)]`/`#[derive(Deserialize)]` structs and enums) become
 * `schema` entities with their wire shape: field renames, `rename_all`, `default`/`Option`
 * optionality, `skip`, `flatten`, and enum tagging (external, `tag`, `tag` + `content`, untagged).
 */
export const rustSchemasExtractor = defineExtractor({
  name: "rust-schemas",
  version: "1",
  description: "Public serde structs and enums as schemas with their wire shapes",
  files: RUST_FILES,
  file(ctx) {
    if (ctx.language !== "rust") return;
    const file = parseRust(ctx.text);
    const t = file.tokens;
    for (const item of file.items) {
      if ((item.kind !== "struct" && item.kind !== "enum") || item.vis !== "pub") continue;
      const derived = derives(t, item.attrs);
      if (![...derived].some((name) => SERDE.has(name))) continue;
      const options = serdeOptions(t, item.attrs);
      let shape: TypeShape;
      if (item.kind === "enum") shape = enumShape(t, item.variants, options);
      else if (item.fields) shape = fieldsShape(t, item.fields, options.renameAll);
      else if (item.tuple && item.tuple.length === 1) shape = rustTypeShape(t, (item.tuple[0] as [number, number])[0], (item.tuple[0] as [number, number])[1]);
      else if (item.tuple && item.tuple.length > 1) shape = { kind: "tuple", elements: item.tuple.map(([a, b]) => rustTypeShape(t, a, b)) };
      else shape = { kind: "primitive", name: "null" };
      const data: SchemaData = { name: item.name, mod: item.mod, shape, kind: item.kind };
      if (item.docs) data.docs = item.docs;
      if (options.tag) data.tag = options.tag;
      ctx.emit({ type: "rust.schema", key: item.name, source: { path: ctx.path, line: item.line, endLine: item.endLine, symbol: item.name }, data });
    }
  },
  async link(ctx) {
    const index = await rustIndex(ctx);
    const ids = rustSchemaIds(ctx.facts);
    for (const fact of ctx.facts.query({ type: "rust.schema" })) {
      const data = fact.data as SchemaData;
      const file = index.files.get(fact.source.path);
      const fullMod = [...(file?.mod ?? []), ...data.mod];
      const id = (ids.get(data.name) ?? []).find((entry) => entry.path === fact.source.path)?.id ?? makeEntityId("schema", data.name);
      const shape = linkRefs(data.shape, (name) => schemaTarget(ids, name, fact.source.path));
      const entity: SchemaEntity = {
        id,
        kind: "schema",
        name: data.name,
        source: fact.source,
        shape,
        shapeHash: computeShapeHash(shape),
        attributes: { language: "rust", framework: "serde", type: data.kind, ...(fullMod.length > 0 ? { module: fullMod.join("::") } : {}), ...(data.tag ? { tag: data.tag } : {}) },
      };
      if (fact.workspace) entity.workspace = fact.workspace;
      const description = summary(data.docs);
      if (description) entity.description = description;
      ctx.addEntity(entity);
      ctx.addLink({ entity: id, role: "define", source: fact.source });
    }
  },
});
