import { computeShapeHash, makeEntityId, type Id, type SchemaEntity, type TypeShape } from "@groundtruth/ir";
import { defineExtractor, type LinkCtx, type ProgramView } from "@groundtruth/sdk";
import { isSchemaValue, toShape, type ShapeContext } from "./util.js";

interface SchemaCandidate {
  module: string;
  name: string;
  line?: number;
  endLine?: number;
  framework: "effect-schema" | "zod" | "typescript";
  tsShape?: TypeShape;
}

interface SchemaIndex {
  candidates: SchemaCandidate[];
  ids: Map<string, Id>;
  ctx: ShapeContext;
}

const indexes = new WeakMap<ProgramView, SchemaIndex>();

/** True for a union of object shapes that share a literal-typed discriminant property. */
export function isDiscriminatedUnion(shape: TypeShape): boolean {
  if (shape.kind !== "union" || shape.members.length < 2) return false;
  const objects = shape.members.filter((member) => member.kind === "object");
  if (objects.length !== shape.members.length) return false;
  const first = objects[0];
  if (first?.kind !== "object") return false;
  return first.fields.some(
    (field) =>
      field.type.kind === "literal" &&
      objects.every((member) => member.kind === "object" && member.fields.some((other) => other.name === field.name && other.type.kind === "literal")),
  );
}

/**
 * Every exported schema declaration (Effect Schema, zod, TypeScript
 * discriminated unions) with a stable entity id: `schema:<Name>` when the name
 * is unique, `schema:<Name>:<module>` otherwise. Shared by every pack that
 * renders payload shapes so references resolve to the same ids.
 */
export function schemaIndex(program: ProgramView): SchemaIndex {
  const cached = indexes.get(program);
  if (cached) return cached;
  const candidates: SchemaCandidate[] = [];
  for (const decl of program.declarations()) {
    if (!decl.exported || (decl.kind !== "const" && decl.kind !== "class")) continue;
    const value = program.evaluate(decl.module, decl.name);
    if (!isSchemaValue(program, value)) continue;
    const callee = value.kind === "class" && value.extends ? program.calleeName(value.extends) : value.kind === "call" ? program.calleeName(value.callee) : "";
    candidates.push({
      module: decl.module,
      name: decl.name,
      ...(decl.source.line ? { line: decl.source.line } : {}),
      ...(decl.source.endLine ? { endLine: decl.source.endLine } : {}),
      framework: callee.includes("zod") ? "zod" : "effect-schema",
    });
  }
  for (const type of program.types()) {
    if (!type.exported || !isDiscriminatedUnion(type.shape)) continue;
    candidates.push({ module: type.module, name: type.name, ...(type.source.line ? { line: type.source.line } : {}), framework: "typescript", tsShape: type.shape });
  }
  const counts = new Map<string, number>();
  for (const candidate of candidates) counts.set(candidate.name, (counts.get(candidate.name) ?? 0) + 1);
  const ids = new Map<string, Id>();
  for (const candidate of candidates) {
    const id = (counts.get(candidate.name) ?? 0) > 1 ? makeEntityId("schema", candidate.name, candidate.module) : makeEntityId("schema", candidate.name);
    ids.set(`${candidate.module}#${candidate.name}`, id);
  }
  const index: SchemaIndex = {
    candidates,
    ids,
    ctx: { program, schemaId: (module, name) => ids.get(`${module}#${name}`) },
  };
  indexes.set(program, index);
  return index;
}

/** Shape context for other packs (payloads reference schema entities by id). */
export function shapeContext(program: ProgramView): ShapeContext {
  return schemaIndex(program).ctx;
}

function emitSchemas(ctx: LinkCtx, program: ProgramView): void {
  const index = schemaIndex(program);
  // Within the schema's own definition, references to itself must expand once.
  for (const candidate of index.candidates) {
    const id = index.ids.get(`${candidate.module}#${candidate.name}`) as Id;
    let shape: TypeShape;
    if (candidate.tsShape) {
      shape = candidate.tsShape;
    } else {
      const value = program.evaluate(candidate.module, candidate.name);
      const selfCtx: ShapeContext = { program, schemaId: (module, name) => (module === candidate.module && name === candidate.name ? undefined : index.ctx.schemaId(module, name)) };
      shape = toShape(selfCtx, value);
    }
    const entity: SchemaEntity = {
      id,
      kind: "schema",
      name: candidate.name,
      source: { path: candidate.module, ...(candidate.line ? { line: candidate.line } : {}), ...(candidate.endLine && candidate.line && candidate.endLine > candidate.line ? { endLine: candidate.endLine } : {}), symbol: candidate.name },
      shape,
      shapeHash: computeShapeHash(shape),
      attributes: { framework: candidate.framework },
    };
    const workspace = ctx.workspaceOf(candidate.module);
    if (workspace) entity.workspace = workspace;
    ctx.addEntity(entity);
  }
}

/** Exported Effect Schema / zod schemas and TypeScript discriminated unions as `schema` entities. */
export const schemasExtractor = defineExtractor({
  name: "schemas",
  version: "1",
  description: "Effect Schema, zod, and TypeScript discriminated-union type shapes",
  link(ctx) {
    if (ctx.program) emitSchemas(ctx, ctx.program);
  },
});
