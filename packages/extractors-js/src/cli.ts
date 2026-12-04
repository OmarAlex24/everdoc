import { makeEntityId, type CliCommandEntity, type CliFlag, type Field, type Id, type SourceRef, type TypeShape } from "@groundtruth/ir";
import {
  alternatives,
  defineExtractor,
  getEntry,
  unwrapPipe,
  type CallValue,
  type LinkCtx,
  type ProgramView,
  type StaticValue,
} from "@groundtruth/sdk";
import { callAt, namespaceCall, sinkData, str, text } from "./util.js";

const EFFECT_CLI = ["@effect/cli", "effect/cli", "effect/unstable/cli", "effect"];

interface CommandNode {
  key: string;
  name: string;
  description?: string;
  flags: CliFlag[];
  args: Field[];
  source: SourceRef;
  workspace?: Id;
  handler?: StaticValue;
  children: CommandNode[];
  framework: string;
  deprecated?: boolean;
  hidden?: boolean;
}

const string: TypeShape = { kind: "primitive", name: "string" };
const number: TypeShape = { kind: "primitive", name: "number" };
const boolean: TypeShape = { kind: "primitive", name: "boolean" };

function typeFromName(fn: string): TypeShape {
  const lower = fn.toLowerCase();
  if (/bool/.test(lower)) return boolean;
  if (/int|float|number|integer/.test(lower)) return number;
  if (/date/.test(lower)) return { kind: "primitive", name: "date" };
  if (/keyvalue|record/.test(lower)) return { kind: "record", key: string, value: string };
  return string;
}

// ---------------------------------------------------------------------------
// Effect CLI (`Command.make`, `Flag.*`/`Options.*`, `Argument.*`/`Args.*`)
// ---------------------------------------------------------------------------

function effectFn(program: ProgramView, value: StaticValue, namespaces: readonly string[]): [string, string[]] | undefined {
  if (value.kind !== "call" && value.kind !== "external" && value.kind !== "member") return undefined;
  const name = program.calleeName(value.kind === "call" ? value.callee : value);
  for (const namespace of namespaces) {
    const path = namespaceCall(name, EFFECT_CLI, namespace);
    if (path) return [namespace, path];
  }
  return undefined;
}

interface ParsedOption {
  kind: "flag" | "arg";
  name?: string;
  type: TypeShape;
  description?: string;
  optional?: boolean;
  default?: string;
  short?: string;
  aliases?: string[];
  repeatable?: boolean;
}

function parseEffectOption(program: ProgramView, value: StaticValue, depth = 0): ParsedOption | undefined {
  if (depth > 6) return undefined;
  const resolved = value.kind === "ref" || value.kind === "member" ? program.deref(value) : value;
  const { head, operators } = unwrapPipe(resolved, (callee) => program.calleeName(callee));
  const headResolved = head.kind === "ref" ? program.deref(head) : head;
  let base: ParsedOption | undefined;
  const fn = effectFn(program, headResolved, ["Flag", "Options", "Argument", "Args"]);
  if (fn && headResolved.kind === "call") {
    const [namespace, path] = fn;
    const kind = namespace === "Flag" || namespace === "Options" ? "flag" : "arg";
    const ctor = path[0] as string;
    if (/^(with|optional|repeated|atLeast|atMost|between|map|filter|orElse|mapEffect|variadic)/.test(ctor)) {
      // Data-first combinator: `Flag.optional(Flag.string("x"))`.
      base = headResolved.args[0] ? parseEffectOption(program, headResolved.args[0], depth + 1) : undefined;
      if (base) applyEffectOperator(base, ctor, headResolved.args.slice(1));
    } else {
      const first = headResolved.args[0];
      const name = str(first) ?? str(getEntry(first, "name"));
      base = { kind, type: typeFromName(ctor) };
      if (name) base.name = name;
      if (/^choice/i.test(ctor)) {
        const choices = headResolved.args[1];
        const items = choices?.kind === "array" ? choices.items : choices?.kind === "object" ? choices.entries.map((item) => ({ kind: "literal", value: item.key }) as StaticValue) : [];
        const literals = items.map(str).filter((item): item is string => item !== undefined);
        if (literals.length > 0) base.type = { kind: "union", members: literals.map((item) => ({ kind: "literal", value: item })) };
      }
    }
  } else if (head.kind === "ref" || head.kind === "member") {
    base = parseEffectOption(program, program.deref(head), depth + 1);
  }
  if (!base) return undefined;
  for (const operator of operators) {
    const opFn = effectFn(program, operator, ["Flag", "Options", "Argument", "Args"]);
    if (opFn) applyEffectOperator(base, opFn[1][0] as string, operator.args);
  }
  return base;
}

function applyEffectOperator(option: ParsedOption, op: string, args: StaticValue[]): void {
  switch (op) {
    case "withDescription":
      option.description = text(args[0]) ?? option.description;
      break;
    case "withAlias": {
      const alias = str(args[0]);
      if (alias && alias.replace(/^-+/, "").length === 1) option.short = alias.replace(/^-+/, "");
      else if (alias) (option.aliases ??= []).push(alias.replace(/^-+/, ""));
      break;
    }
    case "optional":
      option.optional = true;
      break;
    case "withDefault": {
      option.optional = true;
      const value = args[0];
      if (value?.kind === "literal" && !value.undefined) option.default = String(value.value);
      break;
    }
    case "repeated":
    case "atLeast":
    case "atMost":
    case "between":
    case "variadic":
      option.repeatable = true;
      option.type = { kind: "array", element: option.type };
      break;
  }
}

function parseEffectConfig(program: ProgramView, value: StaticValue | undefined, node: CommandNode, prefix = ""): void {
  if (!value) return;
  const resolved = program.deref(value);
  if (resolved.kind !== "object") {
    const single = parseEffectOption(program, resolved);
    if (single) addOption(node, single, prefix || "arg");
    return;
  }
  for (const item of resolved.entries) {
    if (item.key.startsWith("[")) continue;
    const option = parseEffectOption(program, item.value);
    if (option) addOption(node, option, item.key);
    else if (program.deref(item.value).kind === "object") parseEffectConfig(program, item.value, node, item.key);
  }
}

function addOption(node: CommandNode, option: ParsedOption, key: string): void {
  if (option.kind === "flag") {
    const flag: CliFlag = { name: option.name ?? key, type: option.type };
    if (option.short) flag.short = option.short;
    if (option.aliases?.length) flag.aliases = option.aliases;
    if (!option.optional) flag.required = option.type.kind === "primitive" && option.type.name === "boolean" ? false : true;
    if (option.repeatable) flag.repeatable = true;
    if (option.default !== undefined) flag.default = option.default;
    if (option.description) flag.description = option.description;
    if (!node.flags.some((existing) => existing.name === flag.name)) node.flags.push(flag);
  } else {
    const field: Field = { name: option.name ?? key, type: option.type };
    if (option.optional) field.optional = true;
    if (option.default !== undefined) field.default = option.default;
    if (option.description) field.description = option.description;
    if (!node.args.some((existing) => existing.name === field.name)) node.args.push(field);
  }
}

function effectCommands(ctx: LinkCtx, program: ProgramView): CommandNode[] {
  const memo = new Map<string, CommandNode | null>();
  const keyOf = (call: CallValue) => `${call.source?.path}:${call.source?.line}`;

  const parse = (value: StaticValue, depth: number): CommandNode | undefined => {
    if (depth > 12) return undefined;
    const resolved = value.kind === "ref" || value.kind === "member" ? program.deref(value) : value;
    const { head, operators } = unwrapPipe(resolved, (callee) => program.calleeName(callee));
    const headResolved = head.kind === "ref" || head.kind === "member" ? program.deref(head) : head;
    let node: CommandNode | undefined;
    if (headResolved.kind === "call") {
      const fn = effectFn(program, headResolved, ["Command"]);
      if (!fn) return undefined;
      const op = fn[1][0];
      if (op === "make") {
        const key = keyOf(headResolved);
        if (memo.has(key)) node = memo.get(key) ?? undefined;
        else {
          const name = str(headResolved.args[0]);
          if (!name || !headResolved.source) {
            memo.set(key, null);
            return undefined;
          }
          node = { key, name, flags: [], args: [], source: headResolved.source, children: [], framework: "effect-cli" };
          const ws = ctx.workspaceOf(headResolved.source.path);
          if (ws) node.workspace = ws;
          memo.set(key, node);
          parseEffectConfig(program, headResolved.args[1], node);
          if (headResolved.args[2]) node.handler = headResolved.args[2];
        }
      } else if (headResolved.args[0]) {
        // Data-first combinator: `Command.withSubcommands(cmd, [...])`.
        node = parse(headResolved.args[0], depth + 1);
        if (node) applyCommandOperator(node, op as string, headResolved.args.slice(1), depth);
      }
    }
    if (!node) return undefined;
    for (const operator of operators) {
      const fn = effectFn(program, operator, ["Command"]);
      if (fn) applyCommandOperator(node, fn[1][0] as string, operator.args, depth);
    }
    return node;
  };

  const applyCommandOperator = (node: CommandNode, op: string, args: StaticValue[], depth: number) => {
    switch (op) {
      case "withDescription":
        node.description = text(args[0]) ?? node.description;
        break;
      case "withHandler":
        if (args[0]) node.handler = args[0];
        break;
      case "unlisted":
      case "withHidden":
        node.hidden = true;
        break;
      case "withSubcommands": {
        const list = args[0] ? program.deref(args[0]) : undefined;
        const items = list?.kind === "array" ? list.items : [];
        for (const item of items) {
          for (const option of alternatives(item)) {
            const child = parse(option, depth + 1);
            if (child && child !== node && !node.children.includes(child)) node.children.push(child);
          }
        }
        break;
      }
    }
  };

  // Every `Command.make` call site is a command; module-level declarations and
  // factory return values give the pipe chains that attach descriptions and subcommands.
  const all: CommandNode[] = [];
  for (const decl of program.declarations()) {
    if (decl.kind !== "const" && decl.kind !== "let" && decl.kind !== "var" && decl.kind !== "function") continue;
    let value = program.evaluate(decl.module, decl.name);
    if (value.kind === "function") value = program.returns(value);
    for (const option of alternatives(value)) {
      const node = parse(option, 0);
      if (node && !all.includes(node)) all.push(node);
    }
  }
  for (const fact of ctx.facts.query({ type: "cli.effect.command" })) {
    const data = sinkData(fact);
    const key = `${fact.source.path}:${fact.source.line}`;
    if (memo.has(key)) continue;
    const name = str(data.args.name);
    if (!name) continue;
    const node: CommandNode = { key, name, flags: [], args: [], source: { path: fact.source.path, ...(fact.source.line ? { line: fact.source.line } : {}) }, children: [], framework: "effect-cli" };
    if (fact.workspace) node.workspace = fact.workspace;
    parseEffectConfig(program, data.args.options, node);
    if (data.args.handler) node.handler = data.args.handler;
    memo.set(key, node);
    all.push(node);
  }
  return all;
}

// ---------------------------------------------------------------------------
// commander / yargs (method chains)
// ---------------------------------------------------------------------------

/** Flattens a method chain `a.b(x).c(y)` into calls, innermost first. */
function chainCalls(program: ProgramView, value: StaticValue): Array<{ method: string; args: StaticValue[]; source?: SourceRef }> {
  const out: Array<{ method: string; args: StaticValue[]; source?: SourceRef }> = [];
  let current = value;
  for (let guard = 0; guard < 64; guard++) {
    if (current.kind === "ref") {
      const next = program.deref(current);
      if (next === current || next.kind === "unknown") break;
      current = next;
    } else if (current.kind === "call" && current.callee.kind === "member") {
      out.unshift({ method: current.callee.property, args: current.args, ...(current.source ? { source: current.source } : {}) });
      current = current.callee.object;
    } else if (current.kind === "call") {
      out.unshift({ method: "(call)", args: current.args, ...(current.source ? { source: current.source } : {}) });
      current = current.callee;
    } else {
      break;
    }
  }
  return out;
}

function parseOptionFlags(spec: string): { name: string; short?: string; type: TypeShape; required: boolean; negated: boolean } | undefined {
  const parts = spec.split(/[ ,|]+/).filter(Boolean);
  const long = parts.find((part) => part.startsWith("--"));
  const short = parts.find((part) => /^-[^-]$/.test(part));
  if (!long && !short) return undefined;
  const valuePart = parts.find((part) => /^[<[]/.test(part));
  const negated = long?.startsWith("--no-") ?? false;
  const name = (long ?? short ?? "").replace(/^-+/, "").replace(/^no-/, "");
  const out: { name: string; short?: string; type: TypeShape; required: boolean; negated: boolean } = {
    name,
    type: valuePart ? (valuePart.includes("...") ? { kind: "array", element: string } : string) : boolean,
    required: valuePart?.startsWith("<") ?? false,
    negated,
  };
  if (short) out.short = short.slice(1);
  return out;
}

function parseUsageArgs(usage: string): Field[] {
  const fields: Field[] = [];
  for (const match of usage.matchAll(/([<[])([^>\]]+)[>\]]/g)) {
    const raw = (match[2] as string).replace(/\.\.\.$/, "");
    const field: Field = { name: raw.split("|")[0] as string, type: (match[2] as string).endsWith("...") ? { kind: "array", element: string } : string };
    if (match[1] === "[") field.optional = true;
    fields.push(field);
  }
  return fields;
}

function chainCommands(ctx: LinkCtx, program: ProgramView, factType: string, framework: string, rootName: (path: string) => string): CommandNode[] {
  const nodes = new Map<string, CommandNode>();
  const roots = new Map<string, CommandNode>();
  for (const fact of ctx.facts.query({ type: factType })) {
    const site = callAt(program, fact.source);
    if (!site) continue;
    const full: StaticValue = { kind: "call", callee: site.callee, args: site.args, source: site.source };
    const calls = chainCalls(program, full);
    const rootKey = `${fact.source.path}#root`;
    let root = roots.get(rootKey);
    if (!root) {
      root = { key: rootKey, name: rootName(fact.source.path), flags: [], args: [], source: { path: fact.source.path, ...(fact.source.line ? { line: fact.source.line } : {}) }, children: [], framework };
      if (fact.workspace) root.workspace = fact.workspace;
      roots.set(rootKey, root);
    }
    let current = root;
    for (const call of calls) {
      const first = call.args[0];
      switch (call.method) {
        case "(call)":
          if (current === root && str(first) && framework === "commander") root.name = str(first) as string;
          break;
        case "name":
        case "scriptName":
          if (current === root && str(first)) root.name = str(first) as string;
          break;
        case "command": {
          const spec = str(first) ?? str(getEntry(first, "command"));
          if (!spec) break;
          const name = spec.split(/\s+/)[0] as string;
          if (name === "$0" || name === "*") break;
          const key = `${root.key}/${name}`;
          let child = nodes.get(key);
          if (!child) {
            child = { key, name, flags: [], args: parseUsageArgs(spec.slice(name.length)), source: call.source ?? root.source, children: [], framework };
            if (root.workspace) child.workspace = root.workspace;
            const describe = framework === "yargs" ? (text(call.args[1]) ?? text(getEntry(first, "describe")) ?? text(getEntry(first, "description"))) : text(call.args[1]);
            if (describe) child.description = describe;
            const handler = framework === "yargs" ? (call.args[3] ?? getEntry(first, "handler")) : undefined;
            if (handler) child.handler = handler;
            nodes.set(key, child);
            root.children.push(child);
          }
          current = child;
          break;
        }
        case "description":
        case "describe":
        case "summary":
          if (str(first) && framework === "commander") current.description = text(first);
          break;
        case "argument":
        case "arguments": {
          const spec = str(first);
          if (spec) for (const field of parseUsageArgs(spec)) {
            if (text(call.args[1])) field.description = text(call.args[1]) as string;
            if (!current.args.some((existing) => existing.name === field.name)) current.args.push(field);
          }
          break;
        }
        case "option":
        case "requiredOption":
        case "options": {
          if (framework === "commander") {
            const parsed = str(first) ? parseOptionFlags(str(first) as string) : undefined;
            if (!parsed) break;
            const flag: CliFlag = { name: parsed.name, type: parsed.type };
            if (parsed.short) flag.short = parsed.short;
            // `<value>` only makes the value mandatory once the flag is given; `requiredOption` makes the flag mandatory.
            if (call.method === "requiredOption") flag.required = true;
            if (text(call.args[1])) flag.description = text(call.args[1]) as string;
            const defaultValue = call.args[2];
            if (defaultValue?.kind === "literal" && !defaultValue.undefined) flag.default = String(defaultValue.value);
            if (!current.flags.some((existing) => existing.name === flag.name)) current.flags.push(flag);
          } else {
            const entries = call.method === "options" && first?.kind === "object" ? first.entries.map((item) => [item.key, item.value] as const) : str(first) ? [[str(first) as string, call.args[1]] as const] : [];
            for (const [name, spec] of entries) {
              const flag: CliFlag = { name, type: typeFromName(str(getEntry(spec, "type")) ?? "string") };
              const alias = str(getEntry(spec, "alias"));
              if (alias?.length === 1) flag.short = alias;
              const describe = text(getEntry(spec, "describe")) ?? text(getEntry(spec, "description"));
              if (describe) flag.description = describe;
              const defaultValue = getEntry(spec, "default");
              if (defaultValue?.kind === "literal" && !defaultValue.undefined) flag.default = String(defaultValue.value);
              if (getEntry(spec, "demandOption")?.kind === "literal") flag.required = true;
              if (!current.flags.some((existing) => existing.name === flag.name)) current.flags.push(flag);
            }
          }
          break;
        }
        case "action":
          if (first) current.handler = first;
          break;
      }
    }
  }
  return [...roots.values()];
}

// ---------------------------------------------------------------------------
// citty (`defineCommand({ meta, args, subCommands, run })`)
// ---------------------------------------------------------------------------

function cittyCommand(ctx: LinkCtx, program: ProgramView, value: StaticValue, source: SourceRef, fallbackName: string, depth = 0): CommandNode | undefined {
  if (depth > 8) return undefined;
  const resolved = program.deref(value);
  const definition = resolved.kind === "call" ? program.deref(resolved.args[0] ?? { kind: "unknown" }) : resolved;
  if (definition.kind !== "object") return undefined;
  const meta = program.deref(getEntry(definition, "meta") ?? { kind: "unknown" });
  const node: CommandNode = {
    key: `${source.path}:${source.line}:${fallbackName}`,
    name: str(getEntry(meta, "name")) ?? fallbackName,
    flags: [],
    args: [],
    source: resolved.kind === "call" && resolved.source ? resolved.source : source,
    children: [],
    framework: "citty",
  };
  const ws = ctx.workspaceOf(node.source.path);
  if (ws) node.workspace = ws;
  const description = text(getEntry(meta, "description"));
  if (description) node.description = description;
  const args = program.deref(getEntry(definition, "args") ?? { kind: "unknown" });
  if (args.kind === "object") {
    for (const item of args.entries) {
      const spec = program.deref(item.value);
      const type = str(getEntry(spec, "type")) ?? "string";
      const describe = text(getEntry(spec, "description"));
      if (type === "positional") {
        const field: Field = { name: item.key, type: string };
        if (getEntry(spec, "required")?.kind === "literal" && str(getEntry(spec, "required")) === "false") field.optional = true;
        if (describe) field.description = describe;
        node.args.push(field);
      } else {
        const flag: CliFlag = { name: item.key, type: typeFromName(type) };
        const alias = str(getEntry(spec, "alias"));
        if (alias?.length === 1) flag.short = alias;
        if (describe) flag.description = describe;
        const defaultValue = getEntry(spec, "default");
        if (defaultValue?.kind === "literal" && !defaultValue.undefined) flag.default = String(defaultValue.value);
        if (str(getEntry(spec, "required")) === "true") flag.required = true;
        node.flags.push(flag);
      }
    }
  }
  const run = getEntry(definition, "run");
  if (run) node.handler = run;
  const subCommands = program.deref(getEntry(definition, "subCommands") ?? { kind: "unknown" });
  if (subCommands.kind === "object") {
    for (const item of subCommands.entries) {
      let child: StaticValue = item.value;
      if (child.kind === "function") child = program.returns(child);
      const parsed = cittyCommand(ctx, program, child, node.source, item.key, depth + 1);
      if (parsed) {
        parsed.name = item.key;
        node.children.push(parsed);
      }
    }
  }
  return node;
}

// ---------------------------------------------------------------------------

function binName(ctx: LinkCtx, path: string): string {
  const ws = ctx.workspaces.find((workspace) => workspace.id === ctx.workspaceOf(path));
  const bin = ws?.entrypoints.find((entry) => entry.symbol)?.symbol;
  return bin ?? ws?.name.replace(/^@[^/]+\//, "") ?? "cli";
}

function emit(ctx: LinkCtx, roots: CommandNode[]): void {
  const childKeys = new Set<string>();
  const collect = (node: CommandNode, seen: Set<CommandNode>) => {
    for (const child of node.children) {
      if (seen.has(child)) continue;
      seen.add(child);
      childKeys.add(child.key);
      collect(child, seen);
    }
  };
  for (const root of roots) collect(root, new Set([root]));
  const visit = (node: CommandNode, path: string[], seen: Set<CommandNode>) => {
    if (seen.has(node) || path.length > 8) return;
    seen.add(node);
    const command = [...path, node.name];
    const id = makeEntityId("cli-command", ...command);
    const entity: CliCommandEntity = {
      id,
      kind: "cli-command",
      name: command.join(" "),
      source: node.source,
      command,
      flags: [...node.flags].sort((a, b) => (a.name < b.name ? -1 : 1)),
      args: node.args,
      attributes: { framework: node.framework, subcommands: node.children.length },
    };
    if (node.workspace) entity.workspace = node.workspace;
    if (node.description) entity.description = node.description;
    if (node.hidden) entity.tags = ["hidden"];
    ctx.addEntity(entity);
    ctx.addLink({ entity: id, role: "define", source: node.source });
    if (node.handler) ctx.addLink({ entity: id, role: "handle", source: node.source, handler: node.handler });
    for (const child of node.children) visit(child, command, new Set(seen));
  };
  for (const root of roots) if (!childKeys.has(root.key)) visit(root, [], new Set());
}

/**
 * CLI commands from `@effect/cli`/`effect/cli` (`Command.make`, `Flag.*`,
 * `Argument.*`, `withSubcommands`, `withDescription`), `commander`, `yargs`, and `citty`.
 */
export const cliExtractor = defineExtractor({
  name: "cli",
  version: "1",
  description: "CLI command trees with flags and arguments",
  sinks: [
    { id: "effect-command", module: EFFECT_CLI, callee: "Command.make", fact: "cli.effect.command", entity: "cli-command", args: [{ index: 0, role: "name" }, { index: 1, role: "options" }, { index: 2, role: "handler" }], follow: false },
    { id: "commander", module: "commander", callee: "**.command", fact: "cli.commander.chain", follow: false, matchByName: false },
    { id: "commander-root", module: "commander", callee: "**.action", fact: "cli.commander.chain", follow: false, matchByName: false },
    { id: "commander-parse", module: "commander", callee: "**.parse", fact: "cli.commander.chain", follow: false, matchByName: false },
    { id: "commander-parse-async", module: "commander", callee: "**.parseAsync", fact: "cli.commander.chain", follow: false, matchByName: false },
    { id: "yargs", module: "yargs", callee: "**.parse", fact: "cli.yargs.chain", follow: false, matchByName: false },
    { id: "yargs-argv", module: "yargs", callee: "**.argv", fact: "cli.yargs.chain", follow: false, matchByName: false },
    { id: "yargs-command", module: "yargs", callee: "**.command", fact: "cli.yargs.chain", follow: false, matchByName: false },
    { id: "citty-run", module: "citty", callee: "runMain", fact: "cli.citty.main", args: [{ index: 0, role: "handler" }], follow: false },
  ],
  link(ctx) {
    const program = ctx.program;
    if (!program) return;
    const roots: CommandNode[] = [];
    if (ctx.facts.has("cli.effect.command")) roots.push(...effectCommands(ctx, program));
    if (ctx.facts.has("cli.commander.chain")) roots.push(...chainCommands(ctx, program, "cli.commander.chain", "commander", (path) => binName(ctx, path)));
    if (ctx.facts.has("cli.yargs.chain")) roots.push(...chainCommands(ctx, program, "cli.yargs.chain", "yargs", (path) => binName(ctx, path)));
    for (const fact of ctx.facts.query({ type: "cli.citty.main" })) {
      const data = sinkData(fact);
      const node = data.args.handler ? cittyCommand(ctx, program, data.args.handler, fact.source, binName(ctx, fact.source.path)) : undefined;
      if (node) roots.push(node);
    }
    emit(ctx, roots);
  },
});
