import { makeEntityId, type EnvVarEntity, type Id, type SourceRef, type TypeShape } from "@everdoc/ir";
import { defineExtractor, looksSecret, staticString, unwrapPipe, type StaticValue } from "@everdoc/sdk";
import { callAt, EFFECT_MODULES, namespaceCall, sinkData, text } from "./util.js";

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const DEFINE = /\b(__[A-Z][A-Z0-9_]*__)\b/g;

interface EnvInfo {
  name: string;
  sources: Set<string>;
  definition?: SourceRef;
  definitionRank: number;
  reads: SourceRef[];
  workspace?: Id;
  type?: TypeShape;
  default?: string;
  required?: boolean;
  secret?: boolean;
  description?: string;
  readWorkspaces: Set<Id>;
  defaultsByWorkspace: Map<Id, string>;
}

const CONFIG_TYPES: Record<string, TypeShape> = {
  string: { kind: "primitive", name: "string" },
  number: { kind: "primitive", name: "number" },
  boolean: { kind: "primitive", name: "boolean" },
  date: { kind: "primitive", name: "date" },
};

function configType(fn: string): TypeShape | undefined {
  const lower = fn.toLowerCase();
  if (/bool/.test(lower)) return CONFIG_TYPES["boolean"];
  if (/int|number|port|float|duration/.test(lower)) return CONFIG_TYPES["number"];
  if (/date/.test(lower)) return CONFIG_TYPES["date"];
  if (/string|url|redacted|secret|literal|loglevel|path/.test(lower)) return CONFIG_TYPES["string"];
  return undefined;
}

const CONFIG_CONSTRUCTOR = /^(string|String|nonEmptyString|NonEmptyString|boolean|Boolean|number|Number|integer|Integer|Int|int|port|Port|redacted|Redacted|secret|Secret|url|Url|URL|date|Date|duration|Duration|logLevel|LogLevel|literal|Literal|literals|Literals|schema|Schema)$/;

/**
 * Environment variables: `process.env.X` (also destructuring and `["X"]`),
 * `import.meta.env.X`, `Bun.env.X`, `Deno.env.get("X")`, Effect `Config.*("X")`
 * with defaults, `.env.example` files, and build-time `__DEFINE__` constants.
 */
export const envExtractor = defineExtractor({
  name: "env",
  version: "1",
  description: "Environment variables and build-time defines",
  files: ["**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}", "**/.env.example", "**/.env.sample", "**/.env.template", "**/.env.defaults"],
  sinks: [
    { id: "process-env", callee: "process.env", match: "member", fact: "env.read" },
    { id: "import-meta-env", callee: "import.meta.env", match: "member", fact: "env.read" },
    { id: "bun-env", callee: "Bun.env", match: "member", fact: "env.read" },
    { id: "deno-env", callee: "Deno.env.get", fact: "env.read", args: [{ index: 0, role: "name" }], follow: false },
    { id: "node-process-env", module: ["node:process", "process"], callee: "env", match: "member", fact: "env.read" },
    { id: "effect-config", module: [...EFFECT_MODULES], callee: "Config.*", fact: "env.config", args: [{ index: 0, role: "name" }, { index: 1, role: "path" }], key: "name", follow: false, matchByName: false },
    { id: "effect-config-pipe", module: [...EFFECT_MODULES], callee: "Config.*.pipe", fact: "env.config-pipe", follow: false, matchByName: false },
  ],
  file(ctx) {
    if (/(^|\/)\.env(\.[\w.-]+)$/.test(ctx.path)) {
      let description: string[] = [];
      ctx.text.split(/\r?\n/).forEach((raw, index) => {
        const line = raw.trim();
        if (line === "") {
          description = [];
          return;
        }
        if (line.startsWith("#")) {
          const comment = line.replace(/^#+\s?/, "").trim();
          const assignment = /^([A-Za-z_][A-Za-z0-9_]*)=/.exec(comment);
          if (assignment) {
            ctx.emit({ type: "env.example", key: assignment[1] as string, source: { path: ctx.path, line: index + 1 }, data: { commented: true, ...(description.length ? { description: description.join(" ") } : {}) } });
          } else if (comment) {
            description.push(comment);
          }
          return;
        }
        const match = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
        if (match) {
          ctx.emit({ type: "env.example", key: match[1] as string, source: { path: ctx.path, line: index + 1 }, data: description.length ? { description: description.join(" ") } : {} });
        }
        description = [];
      });
      return;
    }
    const lines = ctx.text.split("\n");
    // Generic secret-in-log evidence: record env-looking operands of console.* and Effect.log*
    // calls. The IR gate keeps only operands that are actually extracted as secret env vars.
    for (const call of ctx.text.matchAll(/\b(console\.(?:log|info|warn|error|debug|trace)|Effect\.log(?:Info|Warning|Error|Debug|Trace|Fatal)?)\s*\(([^()]|\([^()]*\)){0,1200}\)/gs)) {
      const text = call[0] ?? "";
      const names = new Set<string>();
      for (const match of text.matchAll(/\b(?:process|import\.meta|Bun)\.env\s*(?:\.\s*|\[\s*["'`])([A-Za-z_][A-Za-z0-9_]*)/g)) names.add(match[1] as string);
      for (const match of text.matchAll(/\b([A-Z][A-Z0-9_]{2,})\b/g)) names.add(match[1] as string);
      if (names.size === 0) continue;
      const line = ctx.text.slice(0, call.index).split("\n").length;
      const callee = (call[1] as string).startsWith("Effect.log") ? "Effect.log" : call[1] as string;
      for (const name of [...names].sort()) {
        ctx.emit({
          type: "env.secret-log",
          key: name,
          source: { path: ctx.path, line },
          workspace: ctx.workspace.id,
          data: { callee },
        });
      }
    }
    if (!ctx.text.includes("__")) return;
    lines.forEach((line, index) => {
      for (const match of line.matchAll(DEFINE)) {
        const name = match[1] as string;
        if (/^__(dirname|filename|proto)__$/i.test(name)) continue;
        ctx.emit({ type: "env.define", key: name, source: { path: ctx.path, line: index + 1 }, data: {} });
      }
    });
  },
  link(ctx) {
    const env = new Map<string, EnvInfo>();
    const get = (name: string): EnvInfo => {
      let info = env.get(name);
      if (!info) env.set(name, (info = { name, sources: new Set(), reads: [], definitionRank: 99, readWorkspaces: new Set(), defaultsByWorkspace: new Map() }));
      return info;
    };
    const define = (info: EnvInfo, source: SourceRef, rank: number, workspace?: Id) => {
      if (rank < info.definitionRank || (rank === info.definitionRank && info.definition && compare(source, info.definition) < 0)) {
        info.definition = source;
        info.definitionRank = rank;
        if (workspace) info.workspace = workspace;
      }
    };

    for (const fact of ctx.facts.query({ type: "env.read" })) {
      if (!ENV_NAME.test(fact.key)) continue;
      const info = get(fact.key);
      const callee = String(fact.data["callee"] ?? "");
      info.sources.add(callee.includes("import.meta") ? "import.meta.env" : callee.includes("Bun.env") ? "Bun.env" : callee.includes("Deno") ? "Deno.env" : "process.env");
      info.reads.push(fact.source);
      if (fact.workspace) info.readWorkspaces.add(fact.workspace);
      define(info, fact.source, 3, fact.workspace);
      const fallback = staticString(fact.data["default"] as StaticValue | undefined);
      if (fallback !== undefined && info.default === undefined) info.default = fallback;
      if (fallback !== undefined && fact.workspace && !info.defaultsByWorkspace.has(fact.workspace)) info.defaultsByWorkspace.set(fact.workspace, fallback);
    }

    // Effect Config: constructors, then `.pipe(Config.withDefault(...))` chains.
    const program = ctx.program;
    for (const fact of ctx.facts.query({ type: "env.config" })) {
      const data = sinkData(fact);
      const fn = namespaceCall(data.callee, EFFECT_MODULES, "Config")?.[0];
      if (!fn || !CONFIG_CONSTRUCTOR.test(fn)) continue;
      const name = /^(schema|Schema)$/.test(fn) ? staticString(data.args.path) : fact.key;
      if (!name || !ENV_NAME.test(name)) continue;
      const info = get(name);
      info.sources.add("effect-config");
      info.reads.push(fact.source);
      if (fact.workspace) info.readWorkspaces.add(fact.workspace);
      define(info, fact.source, 1, fact.workspace);
      info.type ??= configType(fn);
      if (/redacted|secret/i.test(fn)) info.secret = true;
      if (info.required === undefined) info.required = true;
    }
    if (program) {
      for (const fact of ctx.facts.query({ type: "env.config-pipe" })) {
        const site = callAt(program, fact.source);
        if (!site) continue;
        const { head, operators } = unwrapPipe({ kind: "call", callee: site.callee, args: site.args }, (callee) => program.calleeName(callee));
        if (head.kind !== "call") continue;
        const fn = namespaceCall(program.calleeName(head.callee), EFFECT_MODULES, "Config")?.[0];
        if (!fn || !CONFIG_CONSTRUCTOR.test(fn)) continue;
        const name = staticString(/^(schema|Schema)$/.test(fn) ? head.args[1] : head.args[0]);
        if (!name || !env.has(name)) continue;
        const info = env.get(name) as EnvInfo;
        for (const operator of operators) {
          const op = namespaceCall(program.calleeName(operator.callee), EFFECT_MODULES, "Config")?.[0];
          if (op === "withDefault") {
            info.required = false;
            const value = operator.args[0];
            const literal = staticString(value);
            if (literal !== undefined) info.default ??= literal;
            if (literal !== undefined && fact.workspace && !info.defaultsByWorkspace.has(fact.workspace)) info.defaultsByWorkspace.set(fact.workspace, literal);
          } else if (op === "option" || op === "optional") {
            info.required = false;
          }
        }
      }
    }

    for (const fact of ctx.facts.query({ type: "env.example" })) {
      if (!ENV_NAME.test(fact.key)) continue;
      const info = get(fact.key);
      info.sources.add(".env.example");
      define(info, fact.source, 2, fact.workspace);
      const description = text(fact.data["description"] as StaticValue | undefined) ?? (typeof fact.data["description"] === "string" ? (fact.data["description"] as string) : undefined);
      if (description && !info.description) info.description = description;
      ctx.addLink({ entity: makeEntityId("env-var", fact.key), role: "define", source: fact.source });
    }
    for (const fact of ctx.facts.query({ type: "env.define" })) {
      const info = get(fact.key);
      info.sources.add("define");
      info.reads.push(fact.source);
      define(info, fact.source, 4, fact.workspace);
    }

    for (const info of [...env.values()].sort((a, b) => (a.name < b.name ? -1 : 1))) {
      if (!info.definition) continue;
      const id = makeEntityId("env-var", info.name);
      const reads = [...new Map(info.reads.map((ref) => [`${ref.path}:${ref.line}`, ref])).values()].sort(compare);
      const entity: EnvVarEntity = {
        id,
        kind: "env-var",
        name: info.name,
        source: info.definition,
        attributes: {
          via: [...info.sources].sort().join(","),
          reads: reads.length,
          ...(info.readWorkspaces.size > 0 ? { readWorkspaces: JSON.stringify([...info.readWorkspaces].sort()) } : {}),
          ...(info.defaultsByWorkspace.size > 0 ? { defaultsByWorkspace: JSON.stringify(Object.fromEntries([...info.defaultsByWorkspace.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))) } : {}),
        },
      };
      if (info.workspace) entity.workspace = info.workspace;
      if (info.type) entity.type = info.type;
      if (info.default !== undefined) entity.default = info.default;
      if (info.required !== undefined) entity.required = info.required;
      if (info.secret || looksSecret(info.name)) entity.secret = true;
      if (info.description) entity.description = info.description;
      if (info.sources.has("define") && info.sources.size === 1) entity.tags = ["build-time"];
      ctx.addEntity(entity);
      for (const read of reads) ctx.addLink({ entity: id, role: "read", source: read });
    }
  },
});

function compare(a: SourceRef, b: SourceRef): number {
  return a.path < b.path ? -1 : a.path > b.path ? 1 : (a.line ?? 0) - (b.line ?? 0);
}
