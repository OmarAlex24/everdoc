import { canonicalStringify, computeShapeHash, hashValue, normalizeTypeShape, type CliFlag, type DiffSeverity, type Field, type FieldChange, type Hash, type RefEntity, type RefEntityKind, type Role, type Snapshot, type TypeShape } from "@groundtruth/ir";
import { change, fieldsToObject, type ShapeComparer, type Variance } from "./shape.js";

/** Who can observe an entity, which bounds the severity of its changes. */
export type Tier = "public" | "semi" | "internal";

const SEMI_PUBLIC: ReadonlySet<RefEntityKind> = new Set(["schema", "event"]);
const INTERNAL_KINDS: ReadonlySet<RefEntityKind> = new Set(["external-process"]);
const INTERNAL_ROLES: ReadonlySet<Role> = new Set(["tooling", "test", "docs"]);
const TEST_PATH = /(^|\/)(test|tests|__tests__|__mocks__|fixtures|__fixtures__|e2e|testing)(\/|$)|\.(test|spec|stories)\.[cm]?[jt]sx?$/;

export function entityTier(entity: RefEntity, roleOf: (workspace: string | undefined) => Role | undefined): Tier {
  if (INTERNAL_KINDS.has(entity.kind) || TEST_PATH.test(entity.source.path)) return "internal";
  const role = roleOf(entity.workspace);
  if (role && INTERNAL_ROLES.has(role)) return "internal";
  return SEMI_PUBLIC.has(entity.kind) ? "semi" : "public";
}

export function roleLookup(snapshot: Snapshot): (workspace: string | undefined) => Role | undefined {
  const roles = new Map(snapshot.workspaces.map((workspace) => [workspace.id, workspace.role]));
  return (workspace) => (workspace ? roles.get(workspace) : undefined);
}

export interface EntityComparison {
  changes: FieldChange[];
  /** Schema IDs whose changes surfaced through `ref`s. */
  refs: string[];
}

/** Field-level comparison of two versions of the same logical entity. */
export function compareEntities(a: RefEntity, b: RefEntity, shapes: ShapeComparer): EntityComparison {
  const out: FieldChange[] = [];
  const refs = new Set<string>();
  const shape = (before: TypeShape | undefined, after: TypeShape | undefined, path: string, variance: Variance) => {
    const result = shapes.compare(before, after, path, variance);
    out.push(...result.changes);
    for (const ref of result.refs) refs.add(ref);
  };
  const scalar = (path: string, before: unknown, after: unknown, severity: DiffSeverity, reason: string) => {
    if (canonicalStringify(before ?? null) === canonicalStringify(after ?? null)) return;
    out.push(change(path, before === undefined ? "added" : after === undefined ? "removed" : "changed", severity, reason, before, after));
  };

  scalar("description", a.description, b.description, "patch", "description changed");
  if (!!a.deprecated !== !!b.deprecated) out.push(change("deprecated", "changed", "notable", b.deprecated ? "deprecated" : "no longer deprecated", !!a.deprecated, !!b.deprecated));

  switch (a.kind) {
    case "cli-command": {
      const y = b as typeof a;
      compareFlags(a.flags, y.flags, shapes, out, refs);
      compareArgs(a.args, y.args, shapes, out, refs);
      break;
    }
    case "env-var": {
      const y = b as typeof a;
      if (!!a.required !== !!y.required) {
        out.push(change("required", "changed", y.required ? "breaking" : "notable", y.required ? "env var became required" : "env var became optional", !!a.required, !!y.required));
      }
      scalar("default", a.default, y.default, "notable", "default changed");
      shape(a.type, y.type, "type", "input");
      scalar("secret", a.secret, y.secret, "patch", "secret flag changed");
      break;
    }
    case "rpc": {
      const y = b as typeof a;
      shape(a.input, y.input, "input", "input");
      shape(a.output, y.output, "output", "output");
      shape(a.error, y.error, "error", "output");
      if (!!a.stream !== !!y.stream) out.push(change("stream", "changed", "breaking", y.stream ? "now streams results" : "no longer streams results", !!a.stream, !!y.stream));
      scalar("transport", a.transport, y.transport, "notable", "transport changed");
      break;
    }
    case "http-route": {
      const y = b as typeof a;
      shape(fieldsToObject(a.params), fieldsToObject(y.params), "params", "input");
      shape(a.query, y.query, "query", "input");
      shape(a.body, y.body, "body", "input");
      shape(a.response, y.response, "response", "output");
      break;
    }
    case "ipc-channel": {
      const y = b as typeof a;
      if (a.direction !== y.direction) out.push(change("direction", "changed", "breaking", "direction changed", a.direction, y.direction));
      shape(a.payload, y.payload, "payload", "input");
      shape(a.response, y.response, "response", "output");
      break;
    }
    case "mcp-tool": {
      const y = b as typeof a;
      shape(a.input, y.input, "input", "input");
      shape(a.output, y.output, "output", "output");
      break;
    }
    case "mcp-resource": {
      const y = b as typeof a;
      scalar("mimeType", a.mimeType, y.mimeType, "notable", "MIME type changed");
      break;
    }
    case "mcp-prompt": {
      const y = b as typeof a;
      shape(fieldsToObject(a.args), fieldsToObject(y.args), "args", "input");
      break;
    }
    case "event": {
      const y = b as typeof a;
      scalar("channel", a.channel, y.channel, "notable", "event channel changed");
      shape(a.payload, y.payload, "payload", "output");
      break;
    }
    case "schema": {
      const y = b as typeof a;
      shape(a.shape, y.shape, "shape", "neutral");
      break;
    }
    case "config-file": {
      const y = b as typeof a;
      if (a.format !== y.format) out.push(change("format", "changed", "breaking", "config format changed", a.format, y.format));
      shape(a.shape, y.shape, "shape", "input");
      break;
    }
    case "route": {
      const y = b as typeof a;
      shape(fieldsToObject(a.params), fieldsToObject(y.params), "params", "neutral");
      scalar("layout", a.layout, y.layout, "patch", "layout flag changed");
      break;
    }
    case "external-process": {
      const y = b as typeof a;
      scalar("args", a.args, y.args, "patch", "arguments changed");
      scalar("via", a.via, y.via, "patch", "spawn method changed");
      break;
    }
  }
  return { changes: out, refs: [...refs].sort() };
}

function compareFlags(before: readonly CliFlag[], after: readonly CliFlag[], shapes: ShapeComparer, out: FieldChange[], refs: Set<string>): void {
  const x = new Map(before.map((flag) => [flag.name, flag]));
  const y = new Map(after.map((flag) => [flag.name, flag]));
  for (const name of [...new Set([...x.keys(), ...y.keys()])].sort()) {
    const path = `flags.${name}`;
    const a = x.get(name);
    const b = y.get(name);
    if (a && !b) {
      out.push(change(path, "removed", "breaking", `flag \`--${name}\` removed`, flagText(a), undefined));
    } else if (!a && b) {
      out.push(change(path, "added", b.required ? "breaking" : "notable", `${b.required ? "required" : "optional"} flag \`--${name}\` added`, undefined, flagText(b)));
    } else if (a && b) {
      if (!!a.required !== !!b.required) {
        out.push(change(`${path}.required`, "changed", b.required ? "breaking" : "notable", `flag \`--${name}\` became ${b.required ? "required" : "optional"}`, !!a.required, !!b.required));
      }
      if (a.short !== b.short) {
        out.push(change(`${path}.short`, a.short === undefined ? "added" : b.short === undefined ? "removed" : "changed", a.short === undefined ? "notable" : "breaking", `short flag of \`--${name}\` changed`, a.short, b.short));
      }
      const lostAliases = (a.aliases ?? []).filter((alias) => !(b.aliases ?? []).includes(alias));
      const newAliases = (b.aliases ?? []).filter((alias) => !(a.aliases ?? []).includes(alias));
      if (lostAliases.length > 0) out.push(change(`${path}.aliases`, "removed", "breaking", `aliases of \`--${name}\` removed`, lostAliases, undefined));
      if (newAliases.length > 0) out.push(change(`${path}.aliases`, "added", "notable", `aliases of \`--${name}\` added`, undefined, newAliases));
      if (a.default !== b.default) out.push(change(`${path}.default`, a.default === undefined ? "added" : b.default === undefined ? "removed" : "changed", "notable", `default of \`--${name}\` changed`, a.default, b.default));
      if (!!a.repeatable !== !!b.repeatable) out.push(change(`${path}.repeatable`, "changed", b.repeatable ? "notable" : "breaking", `flag \`--${name}\` ${b.repeatable ? "became" : "is no longer"} repeatable`, !!a.repeatable, !!b.repeatable));
      if (!!a.deprecated !== !!b.deprecated) out.push(change(`${path}.deprecated`, "changed", "notable", `flag \`--${name}\` ${b.deprecated ? "deprecated" : "undeprecated"}`, !!a.deprecated, !!b.deprecated));
      if (a.description !== b.description) out.push(change(`${path}.description`, "changed", "patch", `description of \`--${name}\` changed`, a.description, b.description));
      const result = shapes.compare(a.type, b.type, path, "input");
      out.push(...result.changes);
      for (const ref of result.refs) refs.add(ref);
    }
  }
}

function compareArgs(before: readonly Field[], after: readonly Field[], shapes: ShapeComparer, out: FieldChange[], refs: Set<string>): void {
  const x = new Map(before.map((arg, index) => [arg.name, { arg, index }]));
  const y = new Map(after.map((arg, index) => [arg.name, { arg, index }]));
  for (const name of [...new Set([...x.keys(), ...y.keys()])].sort()) {
    const path = `args.${name}`;
    const a = x.get(name);
    const b = y.get(name);
    if (a && !b) out.push(change(path, "removed", "breaking", `positional argument \`${name}\` removed`, a.arg.name, undefined));
    else if (!a && b) out.push(change(path, "added", b.arg.optional ? "notable" : "breaking", `${b.arg.optional ? "optional" : "required"} positional argument \`${name}\` added`, undefined, b.arg.name));
    else if (a && b) {
      if (a.index !== b.index) out.push(change(`${path}.position`, "changed", "breaking", `positional argument \`${name}\` moved`, a.index, b.index));
      if (!!a.arg.optional !== !!b.arg.optional) {
        out.push(change(`${path}.optional`, "changed", b.arg.optional ? "notable" : "breaking", `positional argument \`${name}\` became ${b.arg.optional ? "optional" : "required"}`, !!a.arg.optional, !!b.arg.optional));
      }
      if (a.arg.default !== b.arg.default) out.push(change(`${path}.default`, "changed", "notable", `default of \`${name}\` changed`, a.arg.default, b.arg.default));
      const result = shapes.compare(a.arg.type, b.arg.type, path, "input");
      out.push(...result.changes);
      for (const ref of result.refs) refs.add(ref);
    }
  }
}

function flagText(flag: CliFlag): string {
  return `--${flag.name}${flag.short ? ` (-${flag.short})` : ""}${flag.required ? " (required)" : ""}`;
}

/**
 * Structural signature of an entity: everything that defines its contract except its
 * name, ID, location, and docs. Two entities with equal signatures are rename candidates.
 */
export function signatureHash(entity: RefEntity): { hash: Hash; trivial: boolean } {
  const n = (shape: TypeShape | undefined) => (shape ? normalizeTypeShape(shape, { structural: true }) : null);
  const fields = (list: readonly Field[] | undefined) => (list ? list.map((field) => ({ name: field.name, optional: !!field.optional, type: n(field.type) })) : null);
  let signature: unknown;
  switch (entity.kind) {
    case "cli-command":
      signature = { flags: entity.flags.map((flag) => ({ name: flag.name, short: flag.short ?? null, required: !!flag.required, type: n(flag.type) })).sort((a, b) => (a.name < b.name ? -1 : 1)), args: fields(entity.args) };
      break;
    case "env-var":
      signature = { required: !!entity.required, default: entity.default ?? null, type: n(entity.type) };
      break;
    case "rpc":
      signature = { input: n(entity.input), output: n(entity.output), error: n(entity.error), stream: !!entity.stream };
      break;
    case "http-route":
      signature = { params: fields(entity.params), query: n(entity.query), body: n(entity.body), response: n(entity.response) };
      break;
    case "ipc-channel":
      signature = { direction: entity.direction, payload: n(entity.payload), response: n(entity.response) };
      break;
    case "mcp-tool":
      signature = { input: n(entity.input), output: n(entity.output) };
      break;
    case "mcp-resource":
      signature = { mimeType: entity.mimeType ?? null };
      break;
    case "mcp-prompt":
      signature = { args: fields(entity.args) };
      break;
    case "event":
      signature = { payload: n(entity.payload) };
      break;
    case "schema":
      signature = { shape: entity.shapeHash ?? computeShapeHash(entity.shape), nonTrivial: isStructured(canonicalStringify(n(entity.shape))) };
      break;
    case "config-file":
      signature = { format: entity.format, shape: n(entity.shape) };
      break;
    case "route":
      signature = { params: fields(entity.params), layout: !!entity.layout };
      break;
    case "external-process":
      signature = { args: entity.args ?? null };
      break;
  }
  const text = canonicalStringify(signature);
  const trivial = entity.kind === "schema" ? !(signature as { nonTrivial: boolean }).nonTrivial : !isStructured(text);
  return { hash: hashValue({ kind: entity.kind, signature }), trivial };
}

/** True when a signature carries real structure (fields, members, flags, or args). */
function isStructured(text: string): boolean {
  return /"(fields|members|elements|flags|args)":\[\{/.test(text) || /"members":\[/.test(text);
}
