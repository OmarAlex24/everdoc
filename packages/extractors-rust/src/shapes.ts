import type { Field, TypeShape } from "@groundtruth/ir";
import type { Token } from "./lexer.js";
import { attrArgs, renameCase, splitTopLevel, stringLiteral, tokensText, type Attr, type FieldDecl, type VariantDecl } from "./parse.js";

const STRING = new Set(["String", "str", "char", "PathBuf", "Path", "OsString", "OsStr", "Url", "Uuid", "IpAddr", "SocketAddr", "Ipv4Addr", "Ipv6Addr", "SecretString", "Cow"]);
const NUMBER = new Set(["i8", "i16", "i32", "i64", "i128", "isize", "u8", "u16", "u32", "u64", "u128", "usize", "f32", "f64", "NonZeroU32", "NonZeroU64", "NonZeroUsize", "Duration"]);
const DATE = new Set(["SystemTime", "DateTime", "NaiveDateTime", "NaiveDate", "OffsetDateTime", "PrimitiveDateTime", "Timestamp", "Instant"]);
const ARRAY = new Set(["Vec", "VecDeque", "HashSet", "BTreeSet", "IndexSet", "SmallVec", "LinkedList", "BinaryHeap"]);
const RECORD = new Set(["HashMap", "BTreeMap", "IndexMap"]);
const WRAPPER = new Set(["Box", "Arc", "Rc", "RefCell", "Cell", "Mutex", "RwLock", "Secret", "SecretBox", "Zeroizing", "Json", "Sensitive"]);
const UNKNOWN = new Set(["Value", "JsonValue", "RawValue", "Any"]);

const string: TypeShape = { kind: "primitive", name: "string" };

/** Converts a Rust type (token range) to a language-agnostic shape; named types become `ref`s. */
export function rustTypeShape(t: Token[], start: number, end: number): TypeShape {
  let s = start;
  while (s < end && (t[s]?.v === "&" || t[s]?.k === "lt" || t[s]?.v === "mut" || t[s]?.v === "dyn" || t[s]?.v === "impl" || t[s]?.v === "*" || t[s]?.v === "const")) s++;
  if (s >= end) return { kind: "primitive", name: "unknown" };
  const first = t[s] as Token;
  if (first.k === "(") {
    const close = first.end ?? s;
    const parts = splitTopLevel(t, s + 1, close, true);
    if (parts.length === 0) return { kind: "primitive", name: "void" };
    if (parts.length === 1 && t[close - 1]?.v !== ",") return rustTypeShape(t, (parts[0] as [number, number])[0], (parts[0] as [number, number])[1]);
    return { kind: "tuple", elements: parts.map(([a, b]) => rustTypeShape(t, a, b)) };
  }
  if (first.k === "[") {
    const close = first.end ?? s;
    let elementEnd = close;
    for (let j = s + 1; j < close; j++) if (t[j]?.v === ";") elementEnd = j;
    return { kind: "array", element: rustTypeShape(t, s + 1, elementEnd) };
  }
  // Path with generics: `std::collections::HashMap<String, Vec<u8>>`.
  let j = s;
  let name = "";
  while (j < end && (t[j]?.k === "id" || t[j]?.v === "::")) {
    if (t[j]?.k === "id") name = t[j]?.v as string;
    j++;
  }
  if (!name) return { kind: "opaque", text: tokensText(t, start, end) };
  let args: Array<[number, number]> = [];
  if (t[j]?.v === "<") {
    let depth = 0;
    let k = j;
    for (; k < end; k++) {
      if (t[k]?.v === "<") depth++;
      else if (t[k]?.v === ">") {
        depth--;
        if (depth === 0) break;
      }
    }
    args = splitTopLevel(t, j + 1, k, true).filter(([a]) => t[a]?.k !== "lt");
  }
  const arg = (index: number): TypeShape => (args[index] ? rustTypeShape(t, (args[index] as [number, number])[0], (args[index] as [number, number])[1]) : { kind: "primitive", name: "unknown" });
  if (STRING.has(name)) return string;
  if (NUMBER.has(name)) return { kind: "primitive", name: "number" };
  if (name === "bool") return { kind: "primitive", name: "boolean" };
  if (DATE.has(name)) return { kind: "primitive", name: "date" };
  if (UNKNOWN.has(name)) return { kind: "primitive", name: "unknown" };
  if (name === "Option") return { kind: "union", members: [arg(0), { kind: "primitive", name: "null" }] };
  if (ARRAY.has(name)) return { kind: "array", element: arg(0) };
  if (RECORD.has(name)) return { kind: "record", key: arg(0), value: arg(1) };
  if (WRAPPER.has(name) && args.length > 0) return arg(0);
  if (name === "Result") return arg(0);
  return { kind: "ref", name };
}

/** True for `Option<...>` types. */
export function isOption(t: Token[], start: number, end: number): boolean {
  let s = start;
  while (s < end && (t[s]?.v === "&" || t[s]?.k === "lt")) s++;
  let name = "";
  let j = s;
  while (j < end && (t[j]?.k === "id" || t[j]?.v === "::")) {
    if (t[j]?.k === "id") name = t[j]?.v as string;
    j++;
  }
  return name === "Option" && t[j]?.v === "<";
}

/** Inner shape of an `Option<T>` field (`T`), or the shape itself. */
export function unwrapOption(shape: TypeShape): TypeShape {
  if (shape.kind !== "union") return shape;
  const members = shape.members.filter((member) => !(member.kind === "primitive" && member.name === "null"));
  return members.length === 1 ? (members[0] as TypeShape) : shape;
}

/** First paragraph of a doc comment, on one line. */
export function summary(docs: string | undefined): string | undefined {
  if (!docs) return undefined;
  const paragraph = docs.split(/\n\s*\n/)[0]?.replace(/\s*\n\s*/g, " ").trim();
  return paragraph ? paragraph : undefined;
}

// ---------------------------------------------------------------------------
// serde
// ---------------------------------------------------------------------------

export interface SerdeOptions {
  renameAll?: string;
  tag?: string;
  content?: string;
  untagged?: boolean;
  transparent?: boolean;
}

/** `#[serde(...)]` container options. */
export function serdeOptions(t: Token[], attrs: readonly Attr[]): SerdeOptions {
  const out: SerdeOptions = {};
  for (const attr of attrs) {
    if (attr.path !== "serde") continue;
    const args = attrArgs(t, attr);
    const value = (key: string) => {
      const range = args.kv.get(key);
      return range ? stringLiteral(t, range[0], range[1]) : undefined;
    };
    const renameAll = value("rename_all") ?? (args.nested.has("rename_all") ? nestedValue(t, args.nested.get("rename_all") as number, "deserialize") : undefined);
    if (renameAll) out.renameAll = renameAll;
    const tag = value("tag");
    if (tag) out.tag = tag;
    const content = value("content");
    if (content) out.content = content;
    if (args.flags.has("untagged")) out.untagged = true;
    if (args.flags.has("transparent")) out.transparent = true;
  }
  return out;
}

function nestedValue(t: Token[], group: number, key: string): string | undefined {
  for (const [s, e] of splitTopLevel(t, group + 1, t[group]?.end ?? group)) {
    if (t[s]?.v === key && t[s + 1]?.v === "=") return stringLiteral(t, s + 2, e);
  }
  return undefined;
}

interface SerdeField {
  name?: string;
  skip: boolean;
  default: boolean;
  flatten: boolean;
}

function serdeField(t: Token[], attrs: readonly Attr[]): SerdeField {
  const out: SerdeField = { skip: false, default: false, flatten: false };
  for (const attr of attrs) {
    if (attr.path !== "serde") continue;
    const args = attrArgs(t, attr);
    const rename = args.kv.get("rename");
    if (rename) out.name = stringLiteral(t, rename[0], rename[1]);
    else if (args.nested.has("rename")) {
      const value = nestedValue(t, args.nested.get("rename") as number, "deserialize") ?? nestedValue(t, args.nested.get("rename") as number, "serialize");
      if (value) out.name = value;
    }
    if (args.flags.has("skip") || (args.flags.has("skip_serializing") && args.flags.has("skip_deserializing"))) out.skip = true;
    if (args.flags.has("default") || args.kv.has("default") || args.kv.has("skip_serializing_if")) out.default = true;
    if (args.flags.has("flatten")) out.flatten = true;
  }
  return out;
}

/** Object shape of named fields, honoring serde renames, `default`, `skip`, and `flatten`. */
export function fieldsShape(t: Token[], fields: readonly FieldDecl[], renameAll?: string): TypeShape {
  const out: Field[] = [];
  const flattened: TypeShape[] = [];
  for (const field of fields) {
    const serde = serdeField(t, field.attrs);
    if (serde.skip) continue;
    const type = rustTypeShape(t, field.type[0], field.type[1]);
    if (serde.flatten) {
      flattened.push(unwrapOption(type));
      continue;
    }
    const optional = serde.default || isOption(t, field.type[0], field.type[1]);
    const entry: Field = { name: serde.name ?? renameCase(field.name.replace(/^r#/, ""), renameAll), type: optional ? unwrapOption(type) : type };
    if (optional) entry.optional = true;
    const description = summary(field.docs);
    if (description) entry.description = description;
    out.push(entry);
  }
  const object: TypeShape = { kind: "object", fields: out };
  return flattened.length > 0 ? { kind: "intersection", members: [object, ...flattened] } : object;
}

/** Wire name of an enum variant. */
export function variantWireName(t: Token[], variant: VariantDecl, renameAll?: string): string {
  return serdeField(t, variant.attrs).name ?? renameCase(variant.name, renameAll);
}

/** Payload shape of a variant (named fields, a single tuple type, or a tuple). */
export function variantPayload(t: Token[], variant: VariantDecl): TypeShape | undefined {
  if (variant.fields) return fieldsShape(t, variant.fields, undefined);
  if (variant.tuple && variant.tuple.length === 1) return rustTypeShape(t, (variant.tuple[0] as [number, number])[0], (variant.tuple[0] as [number, number])[1]);
  if (variant.tuple && variant.tuple.length > 1) return { kind: "tuple", elements: variant.tuple.map(([a, b]) => rustTypeShape(t, a, b)) };
  return undefined;
}

/** Shape of a serde enum (externally, internally, or adjacently tagged, or untagged). */
export function enumShape(t: Token[], variants: readonly VariantDecl[], options: SerdeOptions): TypeShape {
  const members: TypeShape[] = [];
  for (const variant of variants) {
    if (serdeField(t, variant.attrs).skip) continue;
    const wire = variantWireName(t, variant, options.renameAll);
    const payload = variantPayload(t, variant);
    if (options.untagged) {
      members.push(payload ?? { kind: "primitive", name: "null" });
    } else if (options.tag && options.content) {
      const fields: Field[] = [{ name: options.tag, type: { kind: "literal", value: wire } }];
      if (payload) fields.push({ name: options.content, type: payload });
      members.push({ kind: "object", fields });
    } else if (options.tag) {
      const tagField: Field = { name: options.tag, type: { kind: "literal", value: wire } };
      if (payload?.kind === "object") members.push({ kind: "object", fields: [tagField, ...payload.fields] });
      else if (payload) members.push({ kind: "intersection", members: [{ kind: "object", fields: [tagField] }, payload] });
      else members.push({ kind: "object", fields: [tagField] });
    } else if (!payload) {
      members.push({ kind: "literal", value: wire });
    } else {
      members.push({ kind: "object", fields: [{ name: wire, type: payload }] });
    }
  }
  return members.length === 1 ? (members[0] as TypeShape) : { kind: "union", members };
}

/** Sets `target` on refs whose name is a known schema. */
export function linkRefs(shape: TypeShape, target: (name: string) => string | undefined): TypeShape {
  switch (shape.kind) {
    case "ref": {
      const id = target(shape.name);
      return id ? { kind: "ref", name: shape.name, target: id } : shape;
    }
    case "array":
      return { kind: "array", element: linkRefs(shape.element, target) };
    case "tuple":
      return { kind: "tuple", elements: shape.elements.map((element) => linkRefs(element, target)) };
    case "union":
    case "intersection":
      return { kind: shape.kind, members: shape.members.map((member) => linkRefs(member, target)) };
    case "record":
      return { kind: "record", key: linkRefs(shape.key, target), value: linkRefs(shape.value, target) };
    case "object": {
      const out: TypeShape = { kind: "object", fields: shape.fields.map((field) => ({ ...field, type: linkRefs(field.type, target) })) };
      if (shape.additional) out.additional = linkRefs(shape.additional, target);
      return out;
    }
    default:
      return shape;
  }
}
