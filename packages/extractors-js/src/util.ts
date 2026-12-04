import { makeEntityId, type Field, type Id, type SourceRef, type TypeShape } from "@groundtruth/ir";
import {
  type CallSite,
  foldCandidates,
  getEntry,
  moduleMatches,
  splitCalleeName,
  staticString,
  type Fact,
  type ProgramView,
  type SinkFactData,
  type StaticValue,
} from "@groundtruth/sdk";

export const EFFECT_MODULES = ["effect", "@effect/*", "effect/**"] as const;

/** Data of a sink fact, typed. */
export function sinkData(fact: Fact): SinkFactData {
  return fact.data as unknown as SinkFactData;
}

/** Canonical `(module, path)` spellings of a callee name, after subpath folding. */
export function calleeForms(name: string): Array<[string, string[]]> {
  const [module, path] = splitCalleeName(name);
  return foldCandidates(module, path.split(".").filter((part) => part !== ""));
}

/**
 * If `name` is `<namespace>.<fn>...` imported from one of `modules`, returns
 * `[fn, ...rest]` (e.g. `effect/Schema#Struct` → `["Struct"]` for namespace `Schema`).
 */
export function namespaceCall(name: string, modules: readonly string[], namespace: string): string[] | undefined {
  for (const [module, path] of calleeForms(name)) {
    if (path[0] !== namespace || path.length < 2) continue;
    if (modules.some((pattern) => moduleMatches(pattern, module) || module.startsWith(`${pattern}/`))) return path.slice(1);
  }
  return undefined;
}

export function sourceOf(value: StaticValue | undefined): SourceRef | undefined {
  if (!value) return undefined;
  if ((value.kind === "call" || value.kind === "function" || value.kind === "class") && value.source) return value.source;
  return undefined;
}

export function str(value: StaticValue | undefined): string | undefined {
  return staticString(value);
}

/** Pretty description from a literal or template (`undefined` when dynamic). */
export function text(value: StaticValue | undefined): string | undefined {
  const out = staticString(value);
  return out === undefined ? undefined : out.trim().replace(/\s+/g, " ");
}

export function entry(value: StaticValue | undefined, key: string): StaticValue | undefined {
  return getEntry(value, key);
}

export function sortById<T extends { id: Id }>(items: T[]): T[] {
  return items.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

/** Last segment of a dotted/colon namespace: `projects.readFile` → `projects`. */
export function namespaceOf(method: string): string | undefined {
  const index = Math.max(method.lastIndexOf("."), method.lastIndexOf("/"), method.lastIndexOf(":"));
  return index > 0 ? method.slice(0, index) : undefined;
}

const SECRET = /(SECRET|TOKEN|PASSWORD|PASSWD|PRIVATE|CREDENTIAL|API_?KEY|ACCESS_?KEY|AUTH|DSN|SIGNING|SESSION_KEY)/i;
export function looksSecret(name: string): boolean {
  return SECRET.test(name);
}

// ---------------------------------------------------------------------------
// Schema values → TypeShape (Effect Schema, zod)
// ---------------------------------------------------------------------------

export const EFFECT_SCHEMA_MODULES = ["effect", "@effect/schema", "effect/**", "@effect/schema/**"];
export const ZOD_MODULES = ["zod", "zod/**"];

const STRING_LIKE = /String|UUID|ULID|Char|Lowercase|Uppercase|Capitalize|Trim|Url|URL|Base64|Hex|Email|Redacted|Regex|NonEmpty$/;
const NUMBER_LIKE = /^(Number|Int|NonNegativeInt|PositiveInt|NonNegative|Positive|Negative|NonPositive|Finite|Port|JsonNumber|NumberFromString|IntFromString|Uint8|Int32|Uint32|Float|Double|Duration.*)$/;
const DATE_LIKE = /^(Date|DateFromString|DateFromNumber|DateTimeUtc|DateTimeUtcFromString|DateTimeUtcFromNumber|DateTimeZoned|ValidDate|DateValid|DateTimeUtcFromDate)$/;

export interface ShapeContext {
  program: ProgramView;
  /** Resolves a `module#name` declaration to a schema entity id, if it is one. */
  schemaId(module: string, name: string): Id | undefined;
}

interface FieldInfo {
  shape: TypeShape;
  optional?: boolean;
  default?: string;
  description?: string;
}

const MAX_SHAPE_DEPTH = 7;
const opaque = (text: string): TypeShape => ({ kind: "opaque", text });
const prim = (name: "string" | "number" | "boolean" | "bigint" | "null" | "undefined" | "void" | "unknown" | "any" | "never" | "date" | "symbol"): TypeShape => ({ kind: "primitive", name });

/** Converts a schema value (Effect Schema or zod) to a `TypeShape`. */
export function toShape(ctx: ShapeContext, value: StaticValue | undefined, depth = 0): TypeShape {
  return fieldInfo(ctx, value, depth).shape;
}

/** Converts a schema value and reports optionality/defaults/descriptions for struct fields. */
export function fieldInfo(ctx: ShapeContext, value: StaticValue | undefined, depth = 0): FieldInfo {
  if (!value) return { shape: prim("unknown") };
  if (depth > MAX_SHAPE_DEPTH) return { shape: opaque("…") };
  const { program } = ctx;
  const next = depth + 1;

  if (value.kind === "ref") {
    const id = ctx.schemaId(value.module, value.name);
    if (id) return { shape: { kind: "ref", name: value.name, target: id } };
    return fieldInfo(ctx, program.deref(value), next);
  }
  if (value.kind === "literal") {
    if (value.undefined) return { shape: prim("undefined") };
    return { shape: { kind: "literal", value: value.value } };
  }
  if (value.kind === "object") {
    return { shape: objectShape(ctx, value, next) };
  }
  if (value.kind === "array") return { shape: { kind: "tuple", elements: value.items.map((item) => toShape(ctx, item, next)) } };
  if (value.kind === "alt") return { shape: { kind: "union", members: value.options.map((option) => toShape(ctx, option, next)) } };
  if (value.kind === "class") {
    if (value.name) {
      const id = ctx.schemaId(value.module, value.name);
      if (id) return { shape: { kind: "ref", name: value.name, target: id } };
    }
    return value.extends ? fieldInfo(ctx, value.extends, next) : { shape: { kind: "ref", name: value.name ?? "class" } };
  }

  // Method chains on schema values: `X.pipe(...)`, `X.annotate(...)`, zod `.optional()`.
  if (value.kind === "call" && value.callee.kind === "member") {
    const method = value.callee.property;
    const receiver = value.callee.object;
    const zodMethod = ZOD_METHODS[method];
    if (method === "pipe") {
      const base = fieldInfo(ctx, receiver, next);
      for (const op of value.args) {
        const opName = schemaFnName(program, op);
        if (opName && /^optional/.test(opName[0] ?? "")) base.optional = true;
        if (opName?.[0] === "withDecodingDefault" || opName?.[0] === "withConstructorDefault" || opName?.[0] === "withDefault") base.optional = true;
      }
      return base;
    }
    if (method === "annotate" || method === "annotations" || method === "check" || method === "brand" || method === "rename") {
      const base = fieldInfo(ctx, receiver, next);
      const annotation = value.args[0];
      const description = text(entry(annotation, "description"));
      if (description) base.description = description;
      return base;
    }
    if (zodMethod && isZodValue(program, receiver)) {
      const base = fieldInfo(ctx, receiver, next);
      return zodMethod(base, value.args);
    }
  }

  const effect = schemaFnName(program, value);
  if (effect) return { ...effectShape(ctx, effect, value, next) };
  const zod = zodFnName(program, value);
  if (zod) return zodShape(ctx, zod, value, next);
  if (value.kind === "member" || value.kind === "call") {
    const resolved = program.deref(value);
    if (resolved !== value && resolved.kind !== "unknown") return fieldInfo(ctx, resolved, next);
  }
  return { shape: opaque(program.calleeName(value).replace(/^[^#]*#/, "") || value.kind) };
}

function objectShape(ctx: ShapeContext, value: Extract<StaticValue, { kind: "object" }>, depth: number): TypeShape {
  const fields: Field[] = [];
  for (const item of value.entries) {
    if (item.key.startsWith("[")) continue;
    const info = fieldInfo(ctx, item.value, depth);
    const field: Field = { name: item.key, type: info.shape };
    if (info.optional) field.optional = true;
    if (info.default !== undefined) field.default = info.default;
    if (info.description) field.description = info.description;
    fields.push(field);
  }
  return { kind: "object", fields };
}

/** `[fn, ...rest]` when `value` is (a call of) `Schema.<fn>` from Effect. */
export function schemaFnName(program: ProgramView, value: StaticValue | undefined): string[] | undefined {
  if (!value) return undefined;
  if (value.kind !== "call" && value.kind !== "external" && value.kind !== "member") return undefined;
  const name = program.calleeName(value.kind === "call" ? value.callee : value);
  return namespaceCall(name, EFFECT_SCHEMA_MODULES, "Schema");
}

function zodFnName(program: ProgramView, value: StaticValue): string[] | undefined {
  if (value.kind !== "call" && value.kind !== "external" && value.kind !== "member") return undefined;
  const name = program.calleeName(value.kind === "call" ? value.callee : value);
  for (const [module, path] of calleeForms(name)) {
    if (!ZOD_MODULES.some((pattern) => moduleMatches(pattern, module))) continue;
    const parts = path[0] === "z" || path[0] === "default" ? path.slice(1) : path;
    if (parts.length >= 1) return parts;
  }
  return undefined;
}

function isZodValue(program: ProgramView, value: StaticValue): boolean {
  let current = value;
  for (let guard = 0; guard < 24; guard++) {
    if (current.kind === "call" && current.callee.kind === "member" && ZOD_METHODS[current.callee.property]) {
      current = current.callee.object;
      continue;
    }
    break;
  }
  if (current.kind === "ref") current = program.deref(current);
  return zodFnName(program, current) !== undefined;
}

function effectShape(ctx: ShapeContext, path: string[], value: StaticValue, depth: number): FieldInfo {
  const fn = path[0] as string;
  const args = value.kind === "call" ? value.args : [];
  const arg = (index: number) => args[index];
  switch (fn) {
    case "Struct":
      return { shape: arg(0)?.kind === "object" ? objectShape(ctx, arg(0) as Extract<StaticValue, { kind: "object" }>, depth) : toShape(ctx, arg(0), depth) };
    case "TaggedStruct": {
      const fields = arg(1)?.kind === "object" ? objectShape(ctx, arg(1) as Extract<StaticValue, { kind: "object" }>, depth) : { kind: "object" as const, fields: [] };
      const tag = str(arg(0));
      if (fields.kind === "object" && tag) fields.fields.unshift({ name: "_tag", type: { kind: "literal", value: tag } });
      return { shape: fields };
    }
    case "TaggedError":
    case "TaggedErrorClass":
    case "TaggedClass":
    case "TaggedRequest":
    case "Class":
    case "ErrorClass":
    case "RequestClass": {
      // `Schema.TaggedError<X>()("Tag", { ... })` / `Schema.Class<X>("X")({ ... })`: the outermost call carries the fields.
      const fieldsArg = [...args].reverse().find((candidate) => candidate.kind === "object");
      const fields = fieldsArg ? objectShape(ctx, fieldsArg as Extract<StaticValue, { kind: "object" }>, depth) : ({ kind: "object", fields: [] } as TypeShape);
      const tag = args.map(str).find((candidate) => candidate !== undefined);
      if (fields.kind === "object" && tag && fn.startsWith("Tagged")) fields.fields.unshift({ name: "_tag", type: { kind: "literal", value: tag } });
      return { shape: fields };
    }
    case "Union":
    case "Union$": {
      const members = args.length === 1 && args[0]?.kind === "array" ? args[0].items : args;
      return { shape: { kind: "union", members: members.map((member) => toShape(ctx, member, depth)) } };
    }
    case "Literal":
    case "Literals": {
      const values = args.length === 1 && args[0]?.kind === "array" ? args[0].items : args;
      const members = values.map((item) => toShape(ctx, item, depth));
      return { shape: members.length === 1 ? (members[0] as TypeShape) : { kind: "union", members } };
    }
    case "Enums":
    case "Enum": {
      const enumValue = ctx.program.deref(arg(0) ?? { kind: "unknown" });
      if (enumValue.kind === "object") return { shape: { kind: "union", members: enumValue.entries.map((item) => toShape(ctx, item.value, depth)) } };
      return { shape: opaque("enum") };
    }
    case "Array":
    case "NonEmptyArray":
    case "ArrayEnsure":
    case "Chunk":
    case "ReadonlySet":
    case "HashSet":
      return { shape: { kind: "array", element: toShape(ctx, arg(0), depth) } };
    case "Tuple": {
      const items = args.length === 1 && args[0]?.kind === "array" ? args[0].items : args;
      return { shape: { kind: "tuple", elements: items.map((item) => toShape(ctx, item, depth)) } };
    }
    case "Record":
    case "ReadonlyMap":
    case "HashMap":
    case "Map": {
      const options = arg(0);
      if (options?.kind === "object") return { shape: { kind: "record", key: toShape(ctx, entry(options, "key"), depth), value: toShape(ctx, entry(options, "value"), depth) } };
      return { shape: { kind: "record", key: toShape(ctx, arg(0), depth), value: toShape(ctx, arg(1), depth) } };
    }
    case "NullOr":
      return { shape: { kind: "union", members: [toShape(ctx, arg(0), depth), prim("null")] } };
    case "UndefinedOr":
      return { shape: { kind: "union", members: [toShape(ctx, arg(0), depth), prim("undefined")] } };
    case "NullishOr":
      return { shape: { kind: "union", members: [toShape(ctx, arg(0), depth), prim("null"), prim("undefined")] } };
    case "optional":
    case "optionalKey":
    case "optionalWith":
    case "OptionFromOptional":
    case "OptionFromOptionalKey":
    case "OptionFromUndefinedOr":
    case "OptionFromNullOr": {
      const inner = fieldInfo(ctx, arg(0), depth);
      const defaultValue = entry(arg(1), "default");
      const out: FieldInfo = { ...inner, optional: true };
      if (defaultValue?.kind === "function") out.default = "(default)";
      return out;
    }
    case "Option":
      return { shape: { kind: "union", members: [toShape(ctx, arg(0), depth), prim("null")] } };
    case "suspend":
      return { shape: opaque("suspend") };
    case "Unknown":
    case "Any":
    case "Defect":
    case "Json":
    case "JsonValue":
      return { shape: prim("unknown") };
    case "Never":
      return { shape: prim("never") };
    case "Null":
      return { shape: prim("null") };
    case "Undefined":
      return { shape: prim("undefined") };
    case "Void":
      return { shape: prim("void") };
    case "Boolean":
    case "BooleanFromString":
    case "BooleanFromUnknown":
      return { shape: prim("boolean") };
    case "BigInt":
    case "BigIntFromNumber":
    case "BigIntFromString":
      return { shape: prim("bigint") };
    case "Object":
      return { shape: opaque("object") };
    case "Uint8Array":
    case "Uint8ArrayFromBase64":
      return { shape: opaque("Uint8Array") };
    case "TemplateLiteral":
      return { shape: prim("string") };
    case "brand":
    case "annotate":
      return { shape: opaque(fn) };
    default:
      if (DATE_LIKE.test(fn)) return { shape: prim("date") };
      if (NUMBER_LIKE.test(fn)) return { shape: prim("number") };
      if (STRING_LIKE.test(fn)) return { shape: prim("string") };
      return { shape: { kind: "ref", name: `Schema.${fn}` } };
  }
}

const ZOD_METHODS: Record<string, (base: FieldInfo, args: StaticValue[]) => FieldInfo> = {
  optional: (base) => ({ ...base, optional: true }),
  nullable: (base) => ({ ...base, shape: { kind: "union", members: [base.shape, prim("null")] } }),
  nullish: (base) => ({ ...base, optional: true, shape: { kind: "union", members: [base.shape, prim("null")] } }),
  default: (base, args) => {
    const value = args[0];
    const out: FieldInfo = { ...base, optional: true };
    if (value?.kind === "literal" && !value.undefined) out.default = JSON.stringify(value.value);
    return out;
  },
  describe: (base, args) => {
    const description = text(args[0]);
    return description ? { ...base, description } : base;
  },
  array: (base) => ({ shape: { kind: "array", element: base.shape } }),
  catch: (base) => base,
  min: (base) => base,
  max: (base) => base,
  length: (base) => base,
  email: (base) => base,
  url: (base) => base,
  uuid: (base) => base,
  regex: (base) => base,
  int: (base) => base,
  positive: (base) => base,
  nonnegative: (base) => base,
  nonempty: (base) => base,
  trim: (base) => base,
  refine: (base) => base,
  superRefine: (base) => base,
  transform: (base) => base,
  brand: (base) => base,
  readonly: (base) => base,
  strict: (base) => base,
  passthrough: (base) => base,
  strip: (base) => base,
  meta: (base) => base,
};

function zodShape(ctx: ShapeContext, path: string[], value: StaticValue, depth: number): FieldInfo {
  const fn = path[0] as string;
  const args = value.kind === "call" ? value.args : [];
  switch (fn) {
    case "string":
    case "email":
    case "url":
    case "uuid":
    case "cuid":
    case "iso":
      return { shape: prim("string") };
    case "number":
    case "int":
    case "float":
      return { shape: prim("number") };
    case "boolean":
      return { shape: prim("boolean") };
    case "bigint":
      return { shape: prim("bigint") };
    case "date":
      return { shape: prim("date") };
    case "null":
      return { shape: prim("null") };
    case "undefined":
      return { shape: prim("undefined") };
    case "void":
      return { shape: prim("void") };
    case "any":
      return { shape: prim("any") };
    case "unknown":
      return { shape: prim("unknown") };
    case "never":
      return { shape: prim("never") };
    case "literal":
      return { shape: toShape(ctx, args[0], depth) };
    case "enum": {
      const items = args[0]?.kind === "array" ? args[0].items : args;
      return { shape: { kind: "union", members: items.map((item) => toShape(ctx, item, depth)) } };
    }
    case "nativeEnum": {
      const enumValue = ctx.program.deref(args[0] ?? { kind: "unknown" });
      if (enumValue.kind === "object") return { shape: { kind: "union", members: enumValue.entries.map((item) => toShape(ctx, item.value, depth)) } };
      return { shape: opaque("enum") };
    }
    case "object":
    case "strictObject":
    case "looseObject":
      return { shape: args[0]?.kind === "object" ? objectShape(ctx, args[0], depth) : opaque("object") };
    case "array":
      return { shape: { kind: "array", element: toShape(ctx, args[0], depth) } };
    case "union":
      return { shape: { kind: "union", members: (args[0]?.kind === "array" ? args[0].items : args).map((item) => toShape(ctx, item, depth)) } };
    case "discriminatedUnion":
      return { shape: { kind: "union", members: (args[1]?.kind === "array" ? args[1].items : []).map((item) => toShape(ctx, item, depth)) } };
    case "intersection":
      return { shape: { kind: "intersection", members: args.map((item) => toShape(ctx, item, depth)) } };
    case "tuple":
      return { shape: { kind: "tuple", elements: (args[0]?.kind === "array" ? args[0].items : []).map((item) => toShape(ctx, item, depth)) } };
    case "record":
      return args.length >= 2
        ? { shape: { kind: "record", key: toShape(ctx, args[0], depth), value: toShape(ctx, args[1], depth) } }
        : { shape: { kind: "record", key: prim("string"), value: toShape(ctx, args[0], depth) } };
    case "optional":
      return { ...fieldInfo(ctx, args[0], depth), optional: true };
    case "nullable":
      return { shape: { kind: "union", members: [toShape(ctx, args[0], depth), prim("null")] } };
    case "lazy":
      return { shape: opaque("lazy") };
    default:
      return { shape: { kind: "ref", name: `z.${fn}` } };
  }
}

/** True when a value is an Effect Schema or zod schema expression. */
export function isSchemaValue(program: ProgramView, value: StaticValue): boolean {
  if (value.kind === "class") return value.extends ? isSchemaValue(program, value.extends) : false;
  if (value.kind === "call" && value.callee.kind === "member" && (value.callee.property === "pipe" || value.callee.property === "annotate" || value.callee.property === "annotations")) {
    return isSchemaValue(program, value.callee.object);
  }
  if (value.kind === "ref") return false;
  if (schemaFnName(program, value)) return true;
  return isZodValue(program, value);
}

export function schemaEntityId(name: string, qualifier?: string): Id {
  return qualifier ? makeEntityId("schema", name, qualifier) : makeEntityId("schema", name);
}

const callIndexes = new WeakMap<ProgramView, Map<string, CallSite>>();

/** The evaluated (outermost) call site starting at an exact source location (for sink facts). */
export function callAt(program: ProgramView, source: SourceRef): CallSite | undefined {
  let index = callIndexes.get(program);
  if (!index) {
    index = new Map();
    // Chained calls (`a.b().c()`) share their start position; keep the outermost call,
    // which carries the whole chain.
    for (const call of program.calls()) {
      const key = `${call.source.path}:${call.source.line}:${call.source.column}`;
      if (!index.has(key)) index.set(key, call);
    }
    callIndexes.set(program, index);
  }
  return index.get(`${source.path}:${source.line}:${source.column}`);
}

/** Non-empty `/`-separated segments of a URL path. */
export function splitPath(path: string): string[] {
  return path.split("/").filter((segment) => segment !== "");
}
