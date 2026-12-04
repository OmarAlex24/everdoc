import { canonicalStringify, formatTypeShape, normalizeTypeShape, type DiffSeverity, type Field, type FieldChange, type ObjectShape, type TypeShape } from "@groundtruth/ir";

/**
 * Direction data flows through a shape:
 * - `input`: written by callers, read by the project (RPC/HTTP/IPC/MCP inputs, CLI flags,
 *   env vars). Contravariant: narrowing or new requirements break callers.
 * - `output`: produced by the project, read by consumers (responses, events). Covariant:
 *   losing or widening data breaks consumers.
 * - `neutral`: direction unknown (standalone schemas); changes are at most notable.
 */
export type Variance = "input" | "output" | "neutral";

export const SEVERITY_RANK: Record<DiffSeverity, number> = { breaking: 0, notable: 1, patch: 2 };

export function maxSeverity(...severities: DiffSeverity[]): DiffSeverity {
  return severities.reduce<DiffSeverity>((best, next) => (SEVERITY_RANK[next] < SEVERITY_RANK[best] ? next : best), "patch");
}

export function capSeverity(severity: DiffSeverity, cap: DiffSeverity): DiffSeverity {
  return SEVERITY_RANK[severity] < SEVERITY_RANK[cap] ? cap : severity;
}

export interface ShapeResolver {
  /** Shape of a `ref` target (a schema entity ID) in the base snapshot. */
  base(target: string): TypeShape | undefined;
  /** Shape of a `ref` target in the head snapshot. */
  head(target: string): TypeShape | undefined;
}

const MAX_DEPTH = 12;

/**
 * Compares shapes field by field, resolving `ref`s against each snapshot's schemas so a
 * changed schema surfaces on every RPC/tool/route that uses it. Results are memoized per
 * ref target and variance; one instance is shared by a whole snapshot diff.
 */
export class ShapeComparer {
  private readonly cache = new Map<string, FieldChange[]>();
  private readonly touched = new Map<string, Set<string>>();

  constructor(private readonly resolve: ShapeResolver) {}

  /** Field changes between two (possibly absent) shapes at `path`. */
  compare(before: TypeShape | undefined, after: TypeShape | undefined, path: string, variance: Variance): { changes: FieldChange[]; refs: string[] } {
    const out: FieldChange[] = [];
    const refs = new Set<string>();
    if (before === undefined && after === undefined) return { changes: out, refs: [] };
    if (before === undefined) {
      const shape = after as TypeShape;
      const required = variance === "input" && hasRequiredFields(shape);
      out.push(change(path, "added", required ? "breaking" : "notable", `${label(variance)} added${required ? " with required fields" : ""}`, undefined, formatTypeShape(shape)));
    } else if (after === undefined) {
      out.push(change(path, "removed", variance === "output" ? "breaking" : "notable", `${label(variance)} removed`, formatTypeShape(before), undefined));
    } else {
      this.walk(normalize(before), normalize(after), path, variance, 0, new Set(), out, refs);
    }
    return { changes: out, refs: [...refs].sort() };
  }

  private walk(a: TypeShape, b: TypeShape, path: string, v: Variance, depth: number, stack: Set<string>, out: FieldChange[], refs: Set<string>): void {
    if (depth > MAX_DEPTH) return;
    if (a.kind === "ref" && b.kind === "ref" && sameRef(a, b)) {
      const target = a.target;
      if (!target || stack.has(target)) return;
      const key = `${target}|${v}`;
      let relative = this.cache.get(key);
      if (!relative) {
        const ra = this.resolve.base(target);
        const rb = this.resolve.head(target);
        relative = [];
        const nested = new Set<string>();
        if (ra && rb) this.walk(normalize(ra), normalize(rb), "", v, depth + 1, new Set([...stack, target]), relative, nested);
        if (relative.length > 0) nested.add(target);
        this.cache.set(key, relative);
        this.touched.set(key, nested);
      }
      for (const item of relative) out.push({ ...item, path: joinPath(path, item.path) });
      for (const ref of this.touched.get(key) ?? []) refs.add(ref);
      return;
    }
    if (a.kind === "ref" || b.kind === "ref") {
      const ra = a.kind === "ref" && a.target && !stack.has(a.target) ? this.resolve.base(a.target) : undefined;
      const rb = b.kind === "ref" && b.target && !stack.has(b.target) ? this.resolve.head(b.target) : undefined;
      const left = a.kind === "ref" ? ra : a;
      const right = b.kind === "ref" ? rb : b;
      if (left && right) {
        const nextStack = new Set(stack);
        if (a.kind === "ref" && a.target) nextStack.add(a.target);
        if (b.kind === "ref" && b.target) nextStack.add(b.target);
        const before = out.length;
        this.walk(normalize(left), normalize(right), path, v, depth + 1, nextStack, out, refs);
        if (out.length === before && a.kind === "ref" && b.kind === "ref") {
          out.push(change(path, "changed", "patch", "type reference renamed", a.name, b.name));
        }
        if (a.kind === "ref" && a.target) refs.add(a.target);
        if (b.kind === "ref" && b.target) refs.add(b.target);
        return;
      }
      this.typeChange(a, b, path, v, out);
      return;
    }
    if (canonicalStringify(a) === canonicalStringify(b) && !containsRef(a)) return;

    if (a.kind === "object" && b.kind === "object") {
      this.objects(a, b, path, v, depth, stack, out, refs);
      return;
    }
    if (a.kind === "array" && b.kind === "array") {
      this.walk(a.element, b.element, `${path}[]`, v, depth + 1, stack, out, refs);
      return;
    }
    if (a.kind === "record" && b.kind === "record") {
      this.walk(a.key, b.key, `${path}{key}`, v, depth + 1, stack, out, refs);
      this.walk(a.value, b.value, `${path}{}`, v, depth + 1, stack, out, refs);
      return;
    }
    if (a.kind === "tuple" && b.kind === "tuple" && a.elements.length === b.elements.length) {
      a.elements.forEach((element, index) => this.walk(element, b.elements[index] as TypeShape, `${path}[${index}]`, v, depth + 1, stack, out, refs));
      return;
    }
    if (a.kind === "union" || b.kind === "union") {
      if (this.unions(a, b, path, v, depth, stack, out, refs)) return;
    }
    if (canonicalStringify(a) === canonicalStringify(b)) return;
    this.typeChange(a, b, path, v, out);
  }

  private objects(a: ObjectShape, b: ObjectShape, path: string, v: Variance, depth: number, stack: Set<string>, out: FieldChange[], refs: Set<string>): void {
    const before = new Map(a.fields.map((field) => [field.name, field]));
    const after = new Map(b.fields.map((field) => [field.name, field]));
    for (const name of [...new Set([...before.keys(), ...after.keys()])].sort()) {
      const fieldPath = joinPath(path, name);
      const x = before.get(name);
      const y = after.get(name);
      if (!x && y) {
        const required = !y.optional;
        const severity: DiffSeverity = v === "input" && required ? "breaking" : "notable";
        out.push(change(fieldPath, "added", severity, `${label(v)} gained ${required ? "required" : "optional"} field \`${name}\``, undefined, fieldText(y)));
      } else if (x && !y) {
        const severity = v === "output" && !x.optional ? "breaking" : "notable";
        out.push(change(fieldPath, "removed", severity, `${label(v)} lost ${x.optional ? "optional" : "required"} field \`${name}\``, fieldText(x), undefined));
      } else if (x && y) {
        compareFieldMeta(x, y, fieldPath, v, out);
        this.walk(x.type, y.type, fieldPath, v, depth + 1, stack, out, refs);
      }
    }
    if (a.additional || b.additional) {
      if (a.additional && b.additional) this.walk(a.additional, b.additional, `${path}{}`, v, depth + 1, stack, out, refs);
      else {
        const gained = b.additional !== undefined;
        const severity: DiffSeverity = v === "input" ? (gained ? "notable" : "breaking") : v === "output" ? (gained ? "breaking" : "notable") : "notable";
        out.push(change(`${path}{}`, gained ? "added" : "removed", severity, `${label(v)} ${gained ? "now allows" : "no longer allows"} extra keys`));
      }
    }
  }

  /** Union member matching (by discriminant, ref target, or literal). Returns false when not comparable member-wise. */
  private unions(a: TypeShape, b: TypeShape, path: string, v: Variance, depth: number, stack: Set<string>, out: FieldChange[], refs: Set<string>): boolean {
    const left = a.kind === "union" ? a.members : [a];
    const right = b.kind === "union" ? b.members : [b];
    const discriminant = this.discriminant(left, right);
    const keyed = (members: TypeShape[], side: "base" | "head") => {
      const map = new Map<string, TypeShape>();
      for (const member of members) map.set(this.memberKey(member, side, discriminant), member);
      return map;
    };
    const x = keyed(left, "base");
    const y = keyed(right, "head");
    const shared = [...x.keys()].filter((key) => y.has(key));
    // A scalar replaced by an unrelated scalar is a type change, not a union edit.
    if ((a.kind !== "union" || b.kind !== "union") && shared.length === 0) return false;
    for (const key of [...x.keys()].sort()) {
      if (y.has(key)) continue;
      const member = x.get(key) as TypeShape;
      // Losing an unmodeled member usually means the extractor can now model it.
      const severity: DiffSeverity = v === "input" && member.kind !== "opaque" ? "breaking" : "notable";
      const suffix = member.kind === "opaque" ? " (not statically modeled)" : "";
      out.push(change(`${path}<${key}>`, "removed", severity, `${label(v)} union lost member ${key}${suffix}`, formatTypeShape(member), undefined));
    }
    for (const key of [...y.keys()].sort()) {
      if (x.has(key)) continue;
      out.push(change(`${path}<${key}>`, "added", "notable", `${label(v)} union gained member ${key}`, undefined, formatTypeShape(y.get(key) as TypeShape)));
    }
    for (const key of shared.sort()) {
      const memberPath = left.length > 1 || right.length > 1 ? `${path}<${key}>` : path;
      this.walk(x.get(key) as TypeShape, y.get(key) as TypeShape, memberPath, v, depth + 1, stack, out, refs);
    }
    return true;
  }

  /** A field holding a distinct literal in every object member on both sides (`_tag`, `type`, ...). */
  private discriminant(left: TypeShape[], right: TypeShape[]): string | undefined {
    const objects = [...left.map((m) => this.deref(m, "base")), ...right.map((m) => this.deref(m, "head"))];
    if (objects.length < 2 || objects.some((member) => member?.kind !== "object")) return undefined;
    const candidates = ["_tag", "type", "kind", "tag", "event", "method", "op"];
    const names = new Set<string>();
    for (const member of objects as ObjectShape[]) for (const field of member.fields) if (field.type.kind === "literal") names.add(field.name);
    const ordered = [...candidates.filter((name) => names.has(name)), ...[...names].filter((name) => !candidates.includes(name)).sort()];
    for (const name of ordered) {
      const ok = (members: TypeShape[], side: "base" | "head") => {
        const values = members.map((member) => (this.deref(member, side) as ObjectShape).fields.find((field) => field.name === name)?.type);
        if (values.some((value) => value?.kind !== "literal")) return false;
        return new Set(values.map((value) => JSON.stringify((value as { value: unknown }).value))).size === values.length;
      };
      if (ok(left, "base") && ok(right, "head")) return name;
    }
    return undefined;
  }

  private deref(shape: TypeShape, side: "base" | "head"): TypeShape | undefined {
    if (shape.kind !== "ref") return shape;
    const resolved = shape.target ? this.resolve[side](shape.target) : undefined;
    return resolved ? normalize(resolved) : undefined;
  }

  private memberKey(member: TypeShape, side: "base" | "head", discriminant: string | undefined): string {
    if (discriminant) {
      const resolved = this.deref(member, side) as ObjectShape;
      const value = resolved.fields.find((field) => field.name === discriminant)?.type as { value: unknown };
      return `${discriminant}=${String(value.value)}`;
    }
    switch (member.kind) {
      case "ref":
        return member.name;
      case "literal":
        return JSON.stringify(member.value);
      case "primitive":
        return member.name;
      case "array":
        return "array";
      case "record":
        return "record";
      case "tuple":
        return "tuple";
      case "opaque":
        return "unmodeled";
      case "object":
        return `{${member.fields.map((field) => field.name).join(",")}}`;
      default:
        return formatTypeShape(member, { maxLength: 60 });
    }
  }

  private typeChange(a: TypeShape, b: TypeShape, path: string, v: Variance, out: FieldChange[]): void {
    const before = formatTypeShape(a, { maxLength: 100 });
    const after = formatTypeShape(b, { maxLength: 100 });
    if (a.kind === "opaque" || b.kind === "opaque") {
      out.push(change(path, "changed", "notable", `${label(v)} type changed (not statically modeled)`, before, after));
      return;
    }
    const widened = this.assignable(a, b, 0);
    const narrowed = this.assignable(b, a, 0);
    let severity: DiffSeverity;
    let how: string;
    if (widened && narrowed) {
      severity = "patch";
      how = "type rewritten (equivalent)";
    } else if (narrowed) {
      severity = v === "input" ? "breaking" : "notable";
      how = "type narrowed";
    } else if (widened) {
      severity = v === "output" ? "breaking" : "notable";
      how = "type widened";
    } else {
      severity = v === "neutral" ? "notable" : "breaking";
      how = "type changed";
    }
    if (v === "neutral" && severity === "breaking") severity = "notable";
    out.push(change(path, "changed", severity, `${label(v)} ${how}`, before, after));
  }

  /** Approximate structural subtyping: every value of `a` is a value of `b`. */
  assignable(a: TypeShape, b: TypeShape, depth: number): boolean {
    if (depth > 8) return false;
    const next = depth + 1;
    if (b.kind === "primitive" && (b.name === "unknown" || b.name === "any")) return true;
    if (a.kind === "primitive" && a.name === "never") return true;
    if (a.kind === "ref" && b.kind === "ref" && sameRef(a, b)) return true;
    if (a.kind === "ref") {
      const resolved = this.deref(a, "base");
      return resolved ? this.assignable(resolved, b, next) : false;
    }
    if (b.kind === "ref") {
      const resolved = this.deref(b, "head");
      return resolved ? this.assignable(a, resolved, next) : false;
    }
    if (a.kind === "union") return a.members.every((member) => this.assignable(member, b, next));
    if (b.kind === "union") return b.members.some((member) => this.assignable(a, member, next));
    if (a.kind === "intersection") return a.members.some((member) => this.assignable(member, b, next));
    if (b.kind === "intersection") return b.members.every((member) => this.assignable(a, member, next));
    switch (a.kind) {
      case "primitive":
        return b.kind === "primitive" && (a.name === b.name || (a.name === "undefined" && b.name === "void"));
      case "literal":
        if (b.kind === "literal") return a.value === b.value;
        if (b.kind !== "primitive") return false;
        return a.value === null ? b.name === "null" : b.name === typeof a.value;
      case "object":
        if (b.kind === "record") return a.fields.every((field) => this.assignable(field.type, b.value, next));
        if (b.kind !== "object") return false;
        return b.fields.every((field) => {
          const own = a.fields.find((candidate) => candidate.name === field.name);
          if (!own) return field.optional === true;
          if (own.optional && !field.optional) return false;
          return this.assignable(own.type, field.type, next);
        });
      case "array":
        return b.kind === "array" && this.assignable(a.element, b.element, next);
      case "tuple":
        if (b.kind === "array") return a.elements.every((element) => this.assignable(element, b.element, next));
        return b.kind === "tuple" && a.elements.length === b.elements.length && a.elements.every((element, index) => this.assignable(element, b.elements[index] as TypeShape, next));
      case "record":
        return b.kind === "record" && this.assignable(a.key, b.key, next) && this.assignable(a.value, b.value, next);
      case "opaque":
        return b.kind === "opaque" && a.text === b.text;
    }
  }
}

/** Optional/default/deprecated changes of a field present on both sides. */
function compareFieldMeta(x: Field, y: Field, path: string, v: Variance, out: FieldChange[]): void {
  if (!!x.optional !== !!y.optional) {
    const nowRequired = !y.optional;
    let severity: DiffSeverity = "notable";
    if (v === "input" && nowRequired) severity = "breaking";
    if (v === "output" && !nowRequired) severity = "breaking";
    out.push(change(path, "changed", severity, `${label(v)} field \`${x.name}\` became ${nowRequired ? "required" : "optional"}`, x.optional ? "optional" : "required", y.optional ? "optional" : "required"));
  }
  if (x.default !== y.default) {
    out.push(change(`${path}.default`, x.default === undefined ? "added" : y.default === undefined ? "removed" : "changed", "notable", `default of \`${x.name}\` changed`, x.default, y.default));
  }
  if (!!x.deprecated !== !!y.deprecated) {
    out.push(change(`${path}.deprecated`, "changed", "notable", `field \`${x.name}\` ${y.deprecated ? "deprecated" : "undeprecated"}`, !!x.deprecated, !!y.deprecated));
  }
}

export function change(path: string, op: FieldChange["op"], severity: DiffSeverity, reason: string, before?: unknown, after?: unknown): FieldChange {
  const item: FieldChange = { path, op, breaking: severity === "breaking", severity, reason };
  if (before !== undefined) item.before = before;
  if (after !== undefined) item.after = after;
  return item;
}

export function fieldsToObject(fields: readonly Field[] | undefined): ObjectShape | undefined {
  return fields === undefined ? undefined : { kind: "object", fields: [...fields] };
}

function normalize(shape: TypeShape): TypeShape {
  return normalizeTypeShape(shape, { structural: true });
}

function sameRef(a: Extract<TypeShape, { kind: "ref" }>, b: Extract<TypeShape, { kind: "ref" }>): boolean {
  return a.target !== undefined || b.target !== undefined ? a.target === b.target : a.name === b.name;
}

function containsRef(shape: TypeShape): boolean {
  switch (shape.kind) {
    case "ref":
      return shape.target !== undefined;
    case "array":
      return containsRef(shape.element);
    case "tuple":
      return shape.elements.some(containsRef);
    case "record":
      return containsRef(shape.key) || containsRef(shape.value);
    case "object":
      return shape.fields.some((field) => containsRef(field.type)) || (shape.additional !== undefined && containsRef(shape.additional));
    case "union":
    case "intersection":
      return shape.members.some(containsRef);
    default:
      return false;
  }
}

function hasRequiredFields(shape: TypeShape): boolean {
  return shape.kind === "object" ? shape.fields.some((field) => !field.optional) : shape.kind !== "primitive" || (shape.name !== "void" && shape.name !== "undefined");
}

function fieldText(field: Field): string {
  return `${field.optional ? "?: " : ": "}${formatTypeShape(field.type, { maxLength: 100 })}`.replace(/^\?: /, "optional ").replace(/^: /, "");
}

function label(v: Variance): string {
  return v === "neutral" ? "shape" : v;
}

/** Joins a relative path produced inside a ref onto the outer path. */
export function joinPath(path: string, relative: string): string {
  if (relative === "") return path;
  if (path === "") return relative.replace(/^\./, "");
  return /^[[<{.]/.test(relative) ? `${path}${relative}` : `${path}.${relative}`;
}
