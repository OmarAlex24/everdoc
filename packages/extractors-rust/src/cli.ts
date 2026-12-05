import { makeEntityId, type CliCommandEntity, type CliFlag, type Field, type SourceRef, type TypeShape } from "@groundtruth/ir";
import { defineExtractor, type Fact } from "@groundtruth/sdk";
import type { Token } from "./lexer.js";
import { derives, mergedAttrArgs, parseRust, renameCase, stringLiteral, strExpr, tokensText, type AttrArgs, type FieldDecl, type StrExpr } from "./parse.js";
import { RUST_FILES } from "./program.js";
import { rustIndex, type CrateInfo } from "./resolve.js";
import { isOption, rustTypeShape, summary, unwrapOption } from "./shapes.js";

interface ClapArg {
  field: string;
  line: number;
  shape: TypeShape;
  /** Last path segment of the (unwrapped) type, for value enums, flatten, and subcommands. */
  typeName: string;
  option: boolean;
  vec: boolean;
  bool: boolean;
  docs?: string;
  long?: string;
  short?: string;
  env?: string;
  default?: string;
  defaultExpr?: StrExpr;
  aliases?: string[];
  hide?: boolean;
  global?: boolean;
  required?: boolean;
  count?: boolean;
  subcommand?: boolean;
  flatten?: boolean;
}

interface ClapCommandAttrs {
  name?: string;
  about?: string;
  aliases?: string[];
  hide?: boolean;
  subcommand?: boolean;
  flatten?: boolean;
  external?: boolean;
}

interface ClapVariant {
  name: string;
  line: number;
  docs?: string;
  command: ClapCommandAttrs;
  /** Single tuple payload type name. */
  payload?: string;
  fields?: ClapArg[];
  /** Value name for `ValueEnum` variants. */
  value?: string;
}

interface ClapType extends Record<string, unknown> {
  name: string;
  kind: "parser" | "args" | "subcommand" | "value-enum";
  line: number;
  docs?: string;
  command: ClapCommandAttrs;
  fields?: ClapArg[];
  variants?: ClapVariant[];
}

const CLAP_ATTRS = ["arg", "clap", "structopt", "command"];

function str(t: Token[], args: AttrArgs | undefined, key: string): string | undefined {
  const range = args?.kv.get(key);
  if (!range) return undefined;
  const literal = stringLiteral(t, range[0], range[1]);
  if (literal !== undefined) return literal;
  if (range[1] - range[0] === 1 && t[range[0]]?.k === "char") return t[range[0]]?.v;
  return undefined;
}

function strList(t: Token[], args: AttrArgs | undefined, keys: readonly string[]): string[] {
  const out: string[] = [];
  for (const key of keys) {
    const range = args?.kv.get(key);
    if (!range) continue;
    for (let j = range[0]; j < range[1]; j++) if (t[j]?.k === "str") out.push(t[j]?.v as string);
  }
  return out;
}

function truthy(t: Token[], args: AttrArgs | undefined, key: string): boolean {
  if (!args) return false;
  if (args.flags.has(key)) return true;
  const range = args.kv.get(key);
  return range !== undefined && t[range[0]]?.v === "true";
}

function commandAttrs(t: Token[], args: AttrArgs | undefined): ClapCommandAttrs {
  const out: ClapCommandAttrs = {};
  const name = str(t, args, "name");
  if (name) out.name = name;
  const about = str(t, args, "about");
  if (about) out.about = about;
  const aliases = strList(t, args, ["alias", "aliases", "visible_alias", "visible_aliases"]);
  if (aliases.length > 0) out.aliases = aliases;
  if (truthy(t, args, "hide")) out.hide = true;
  if (args?.flags.has("subcommand")) out.subcommand = true;
  if (args?.flags.has("flatten")) out.flatten = true;
  if (args?.flags.has("external_subcommand")) out.external = true;
  return out;
}

function typeName(t: Token[], start: number, end: number): string {
  const shape = unwrapOption(rustTypeShape(t, start, end));
  const inner = shape.kind === "array" ? shape.element : shape;
  return inner.kind === "ref" ? inner.name : tokensText(t, start, end);
}

function clapArg(t: Token[], field: FieldDecl): ClapArg {
  const args = mergedAttrArgs(t, field.attrs, CLAP_ATTRS);
  const shape = rustTypeShape(t, field.type[0], field.type[1]);
  const option = isOption(t, field.type[0], field.type[1]);
  const inner = unwrapOption(shape);
  const arg: ClapArg = {
    field: field.name.replace(/^r#/, ""),
    line: field.line,
    shape: inner,
    typeName: typeName(t, field.type[0], field.type[1]),
    option,
    vec: inner.kind === "array",
    bool: inner.kind === "primitive" && inner.name === "boolean",
  };
  if (field.docs) arg.docs = field.docs;
  if (args?.flags.has("subcommand")) arg.subcommand = true;
  if (args?.flags.has("flatten")) arg.flatten = true;
  if (args) {
    if (args.flags.has("long")) arg.long = renameCase(arg.field, "kebab-case");
    else if (str(t, args, "long")) arg.long = str(t, args, "long") as string;
    if (args.flags.has("short")) arg.short = arg.field.charAt(0);
    else if (str(t, args, "short")) arg.short = str(t, args, "short") as string;
    const env = str(t, args, "env");
    if (env) arg.env = env;
    else if (args.flags.has("env")) arg.env = renameCase(arg.field, "SCREAMING_SNAKE_CASE");
    const range = args.kv.get("default_value") ?? args.kv.get("default_value_t") ?? args.kv.get("default_values_t") ?? args.kv.get("default_missing_value");
    if (range) {
      // Literals are kept as is; constants are resolved at link time (the source text is the fallback).
      const value = strExpr(t, range[0], range[1]);
      arg.default = "s" in value ? value.s : tokensText(t, range[0], range[1]);
      if ("ref" in value || "fmt" in value || "concat" in value) arg.defaultExpr = value;
    } else if (args.flags.has("default_value_t")) {
      arg.default = "Default::default()";
    }
    const aliases = strList(t, args, ["alias", "aliases", "visible_alias", "visible_aliases"]);
    if (aliases.length > 0) arg.aliases = aliases;
    if (truthy(t, args, "hide")) arg.hide = true;
    if (truthy(t, args, "global")) arg.global = true;
    if (truthy(t, args, "required")) arg.required = true;
    const action = args.kv.get("action");
    if (action && /Count/.test(tokensText(t, action[0], action[1]))) arg.count = true;
    const help = str(t, args, "help");
    if (help && !arg.docs) arg.docs = help;
  }
  return arg;
}

const KINDS: Array<[string, ClapType["kind"]]> = [
  ["Parser", "parser"],
  ["StructOpt", "parser"],
  ["Subcommand", "subcommand"],
  ["Args", "args"],
  ["ValueEnum", "value-enum"],
  ["ArgEnum", "value-enum"],
];

/** Reads clap derive types of a file. */
export function clapTypes(text: string): ClapType[] {
  const file = parseRust(text);
  const t = file.tokens;
  const out: ClapType[] = [];
  for (const item of file.items) {
    if (item.kind !== "struct" && item.kind !== "enum") continue;
    const derived = derives(t, item.attrs);
    const kind = KINDS.find(([name]) => derived.has(name))?.[1];
    if (!kind) continue;
    // `Args` on enums is clap's ArgGroup derive, and `Parser` on a struct without clap attributes is still clap's.
    const command = commandAttrs(t, mergedAttrArgs(t, item.attrs, ["command", "clap", "structopt"]));
    const type: ClapType = { name: item.name, kind, line: item.line, command };
    if (item.docs) type.docs = item.docs;
    if (item.kind === "struct" && item.fields) type.fields = item.fields.map((field) => clapArg(t, field));
    if (item.kind === "enum") {
      type.variants = item.variants.map((variant) => {
        const args = mergedAttrArgs(t, variant.attrs, ["command", "clap", "structopt"]);
        const out: ClapVariant = { name: variant.name, line: variant.line, command: commandAttrs(t, args) };
        if (variant.docs) out.docs = variant.docs;
        if (variant.fields) out.fields = variant.fields.map((field) => clapArg(t, field));
        if (variant.tuple && variant.tuple.length === 1) out.payload = typeName(t, (variant.tuple[0] as [number, number])[0], (variant.tuple[0] as [number, number])[1]);
        if (kind === "value-enum") {
          const value = mergedAttrArgs(t, variant.attrs, ["value", "clap"]);
          out.value = str(t, value, "name") ?? renameCase(variant.name, "kebab-case");
        }
        return out;
      });
    }
    out.push(type);
  }
  return out;
}

interface CommandNode {
  path: string[];
  source: SourceRef;
  description?: string;
  aliases?: string[];
  hidden?: boolean;
  flags: CliFlag[];
  args: Field[];
  env: string[];
  /** Enum and variant whose match arms handle this command. */
  variant?: { enumName: string; name: string };
  /** Binary root file whose `main` handles the root command. */
  main?: string;
}

/**
 * CLI commands from clap derives: `#[derive(Parser)]` roots, `#[derive(Subcommand)]` trees
 * (nested `#[command(subcommand)]`, flattened `Args`), and `#[arg(long, short, env, default_value...)]`
 * flags with doc comments. Each subcommand is paired with the `match` arm that dispatches it.
 */
export const rustCliExtractor = defineExtractor({
  name: "rust-cli",
  version: "1",
  description: "clap derive commands, flags, positionals, env links, and their dispatch arms",
  files: RUST_FILES,
  file(ctx) {
    if (ctx.language !== "rust" || !/\b(clap|structopt)\b|derive\([^)]*\b(Parser|Subcommand|StructOpt)\b/.test(ctx.text)) return;
    for (const type of clapTypes(ctx.text)) ctx.emit({ type: "rust.clap", key: type.name, source: { path: ctx.path, line: type.line, symbol: type.name }, data: type });
  },
  async link(ctx) {
    const index = await rustIndex(ctx);
    const facts = ctx.facts.query({ type: "rust.clap" }) as ReadonlyArray<Fact<string, ClapType>>;
    if (facts.length === 0) return;
    const byName = new Map<string, Array<Fact<string, ClapType>>>();
    for (const fact of facts) {
      let list = byName.get(fact.key);
      if (!list) byName.set(fact.key, (list = []));
      list.push(fact);
    }
    // A type name resolved near the referencing file (same crate first).
    const lookup = (name: string, near: string, kinds: ReadonlyArray<ClapType["kind"]>): Fact<string, ClapType> | undefined => {
      const list = (byName.get(name) ?? []).filter((fact) => kinds.includes(fact.data.kind));
      if (list.length <= 1) return list[0];
      const crate = index.crateOfPath(near);
      return list.find((fact) => index.crateOfPath(fact.source.path) === crate) ?? list[0];
    };
    const nodes: CommandNode[] = [];
    const valueTypes = (arg: ClapArg, near: string): TypeShape => {
      const values = lookup(arg.typeName, near, ["value-enum"]);
      const base: TypeShape = values?.data.variants ? { kind: "union", members: values.data.variants.map((variant) => ({ kind: "literal", value: variant.value ?? variant.name })) } : arg.shape.kind === "array" ? arg.shape.element : arg.shape;
      return arg.vec ? { kind: "array", element: base } : base;
    };
    const addArgs = (node: CommandNode, args: readonly ClapArg[], near: string, depth: number): Array<{ type: Fact<string, ClapType>; arg: ClapArg }> => {
      const subcommands: Array<{ type: Fact<string, ClapType>; arg: ClapArg }> = [];
      for (const arg of args) {
        if (arg.subcommand) {
          const type = lookup(arg.typeName, near, ["subcommand"]);
          if (type) subcommands.push({ type, arg });
          continue;
        }
        if (arg.flatten) {
          const type = lookup(arg.typeName, near, ["args", "parser"]);
          if (type && depth < 6) subcommands.push(...addArgs(node, type.data.fields ?? [], type.source.path, depth + 1));
          continue;
        }
        if (arg.env) node.env.push(arg.env);
        const resolved = arg.defaultExpr ? index.evalStr(arg.defaultExpr, near, arg.line) : undefined;
        const fallback = resolved?.complete ? resolved.value : arg.default;
        const description = summary(arg.docs);
        const required = arg.required === true || (!arg.option && !arg.vec && !arg.bool && !arg.count && fallback === undefined);
        if (arg.long || arg.short) {
          const flag: CliFlag = { name: arg.long ?? arg.short ?? arg.field, type: arg.count ? { kind: "primitive", name: "number" } : valueTypes(arg, near) };
          if (arg.short && arg.long) flag.short = arg.short;
          if (arg.aliases) flag.aliases = arg.aliases;
          if (required) flag.required = true;
          if (arg.vec || arg.count) flag.repeatable = true;
          if (fallback !== undefined) flag.default = fallback;
          const parts = [description, arg.env ? `[env: ${arg.env}]` : undefined, arg.global ? "(global)" : undefined, arg.hide ? "(hidden)" : undefined].filter(Boolean);
          if (parts.length > 0) flag.description = parts.join(" ");
          node.flags.push(flag);
        } else {
          const field: Field = { name: arg.field, type: valueTypes(arg, near) };
          if (!required) field.optional = true;
          if (fallback !== undefined) field.default = fallback;
          if (description) field.description = description;
          node.args.push(field);
        }
      }
      return subcommands;
    };
    const expand = (parent: CommandNode, type: Fact<string, ClapType>, depth: number) => {
      if (depth > 8) return;
      for (const variant of type.data.variants ?? []) {
        if (variant.command.external) continue;
        if (variant.command.flatten && variant.payload) {
          const inner = lookup(variant.payload, type.source.path, ["subcommand"]);
          if (inner) expand(parent, inner, depth + 1);
          continue;
        }
        const name = variant.command.name ?? renameCase(variant.name, "kebab-case");
        const node: CommandNode = { path: [...parent.path, name], source: { path: type.source.path, line: variant.line, symbol: `${type.key}::${variant.name}` }, flags: [], args: [], env: [], variant: { enumName: type.key, name: variant.name } };
        const description = summary(variant.docs) ?? variant.command.about;
        if (description) node.description = description;
        if (variant.command.aliases) node.aliases = variant.command.aliases;
        if (variant.command.hide) node.hidden = true;
        nodes.push(node);
        const nested: Array<Fact<string, ClapType>> = [];
        if (variant.fields) for (const sub of addArgs(node, variant.fields, type.source.path, 0)) nested.push(sub.type);
        if (variant.payload) {
          const sub = lookup(variant.payload, type.source.path, variant.command.subcommand ? ["subcommand"] : ["args", "parser", "subcommand"]);
          if (sub?.data.kind === "subcommand") nested.push(sub);
          else if (sub) for (const inner of addArgs(node, sub.data.fields ?? [], sub.source.path, 0)) nested.push(inner.type);
        }
        for (const sub of nested) expand(node, sub, depth + 1);
      }
    };
    for (const fact of facts) {
      if (fact.data.kind !== "parser") continue;
      const crate = index.crateOfPath(fact.source.path);
      const rootName = fact.data.command.name ?? binName(crate, fact.source.path) ?? crate?.name ?? fact.key.toLowerCase();
      const root: CommandNode = { path: [rootName], source: fact.source, flags: [], args: [], env: [] };
      const description = summary(fact.data.docs) ?? fact.data.command.about;
      if (description) root.description = description;
      const main = mainFile(crate, fact.source.path);
      if (main) root.main = main;
      nodes.push(root);
      for (const sub of addArgs(root, fact.data.fields ?? [], fact.source.path, 0)) expand(root, sub.type, 1);
    }

    const seen = new Set<string>();
    for (const node of nodes) {
      const id = makeEntityId("cli-command", ...node.path);
      if (seen.has(id)) continue;
      seen.add(id);
      const entity: CliCommandEntity = { id, kind: "cli-command", name: node.path.join(" "), command: node.path, flags: node.flags, args: node.args, source: node.source, attributes: { framework: "clap", language: "rust" } };
      const workspace = ctx.workspaceOf(node.source.path);
      if (workspace) entity.workspace = workspace;
      if (node.description) entity.description = node.description;
      if (node.aliases) entity.attributes = { ...entity.attributes, aliases: node.aliases.join(", ") };
      if (node.hidden) entity.tags = ["hidden"];
      ctx.addEntity(entity);
      ctx.addLink({ entity: id, role: "define", source: node.source });
      for (const env of node.env) ctx.addLink({ entity: makeEntityId("env-var", env), role: "read", source: node.source });
      if (node.variant) {
        const crate = index.crateOfPath(node.source.path);
        for (const arm of index.handlerArms().get(`${node.variant.enumName}::${node.variant.name}`) ?? []) {
          if (arm.crate !== crate) continue;
          ctx.addLink({ entity: id, role: "handle", source: arm.source, calls: arm.calls() });
        }
      } else if (node.main) {
        const main = index.fnsOf(node.main).find((fn) => fn.name === "main" && !fn.impl);
        if (main) ctx.addLink({ entity: id, role: "handle", source: { path: node.main, line: main.line, symbol: "main" }, calls: index.traceFn(main) });
      }
    }
  },
});

function binName(crate: CrateInfo | undefined, path: string): string | undefined {
  if (!crate) return undefined;
  if (crate.bins.has(path)) return crate.bins.get(path);
  if (crate.bins.size === 1) return [...crate.bins.values()][0];
  return [...crate.bins.values()].find((name) => name === crate.name);
}

function mainFile(crate: CrateInfo | undefined, path: string): string | undefined {
  if (!crate) return undefined;
  if (crate.bins.has(path)) return path;
  if (crate.bins.size === 1) return [...crate.bins.keys()][0];
  return [...crate.bins.entries()].find(([, name]) => name === crate.name)?.[0];
}
