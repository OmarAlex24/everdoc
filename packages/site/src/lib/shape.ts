import type { TypeShape } from "@groundtruth/ir";
import type { ChannelContext } from "./context.js";

/** Field name shared by every object member of a union whose type is a literal in each (e.g. `_tag`, `type`). */
export function unionDiscriminant(members: readonly TypeShape[]): string | undefined {
  if (members.length < 2 || !members.every((member) => member.kind === "object")) return undefined;
  const objects = members as Array<Extract<TypeShape, { kind: "object" }>>;
  const first = objects[0];
  if (!first) return undefined;
  for (const field of first.fields) {
    if (field.type.kind !== "literal") continue;
    const values = new Set<unknown>();
    const ok = objects.every((member) => {
      const match = member.fields.find((candidate) => candidate.name === field.name);
      if (!match || match.type.kind !== "literal") return false;
      values.add(match.type.value);
      return true;
    });
    if (ok && values.size === objects.length) return field.name;
  }
  return undefined;
}

/** Every `ref` target inside a shape. */
export function refTargets(shape: TypeShape | undefined, out = new Set<string>()): Set<string> {
  if (!shape) return out;
  switch (shape.kind) {
    case "ref":
      if (shape.target) out.add(shape.target);
      break;
    case "array":
      refTargets(shape.element, out);
      break;
    case "tuple":
      shape.elements.forEach((element) => refTargets(element, out));
      break;
    case "record":
      refTargets(shape.key, out);
      refTargets(shape.value, out);
      break;
    case "object":
      shape.fields.forEach((field) => refTargets(field.type, out));
      refTargets(shape.additional, out);
      break;
    case "union":
    case "intersection":
      shape.members.forEach((member) => refTargets(member, out));
      break;
    default:
      break;
  }
  return out;
}

export interface ShapeRefs {
  /** Ref target → schema page URL. */
  links: Record<string, string>;
  /** Ref target → resolved shape, for refs that may be expanded inline. */
  defs: Record<string, TypeShape>;
}

/**
 * Links for every ref in `shapes`, plus the definitions of their top-level refs so the
 * tree can expand one level inline (`depth` levels of nested refs are resolved too).
 */
export function shapeRefs(ctx: ChannelContext, shapes: ReadonlyArray<TypeShape | undefined>, depth = 1, maxDefs = 24): ShapeRefs {
  const links: Record<string, string> = {};
  const defs: Record<string, TypeShape> = {};
  let frontier = new Set<string>();
  for (const shape of shapes) refTargets(shape, frontier);
  for (let level = 0; level <= depth && frontier.size > 0; level++) {
    const next = new Set<string>();
    for (const target of frontier) {
      const href = ctx.entityHref(target);
      if (href) links[target] = href;
      if (level === depth || Object.keys(defs).length >= maxDefs) continue;
      const entity = ctx.entities.get(target);
      if (entity?.kind === "schema" && !defs[target]) {
        defs[target] = entity.shape;
        refTargets(entity.shape, next);
      }
    }
    frontier = next;
  }
  for (const target of frontier) {
    const href = ctx.entityHref(target);
    if (href) links[target] = href;
  }
  return { links, defs };
}
