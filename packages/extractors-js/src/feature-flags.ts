import { makeEntityId, type FeatureFlag, type FeatureFlagKind, type FeatureFlagMaturity, type Id, type SourceRef } from "@everdoc/ir";
import { defineExtractor } from "@everdoc/sdk";
import { parseSync } from "oxc-parser";

/** A JS/TS source file analyzed for feature-flag declarations and gates. */
export interface FeatureFlagSourceFile {
  path: string;
  text: string;
  workspace?: Id;
}

export type FeatureFlagSourceFiles = readonly FeatureFlagSourceFile[] | Record<string, string>;

type Node = any;

interface FileData {
  path: string;
  text: string;
  workspace?: Id;
  lineStarts: number[];
  comments: Node[];
  program: Node;
  bindings: Map<string, string>;
  importModules: Set<string>;
}

interface SchemaInfo {
  booleanType: boolean;
  literalCount: number;
  hasDefault: boolean;
  defaultValue?: string | boolean | number;
  label?: string;
  description?: string;
}

const JS_TS_SOURCE = /\.[cm]?[jt]sx?$/;
const JSX_SOURCE = /\.[cm]?[jt]sx$/;
const ENV_FLAG_NAME = /^(?:ENABLE|FEATURE)_|_ENABLED$/;
const TEST_OR_FIXTURE = /(?:^|\/)(?:__tests__|__fixtures__|tests?|fixtures?)(?:\/|$)|\.(?:test|spec)\.[cm]?[jt]sx?$/i;

function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function compareRefs(a: SourceRef, b: SourceRef): number {
  return compare(a.path, b.path) || (a.line ?? 0) - (b.line ?? 0) || (a.column ?? 0) - (b.column ?? 0);
}

function normalizeFiles(input: FeatureFlagSourceFiles): FeatureFlagSourceFile[] {
  if (Array.isArray(input)) return [...(input as readonly FeatureFlagSourceFile[])].sort((a, b) => compare(a.path, b.path));
  return Object.keys(input as Record<string, string>).sort(compare).map((path) => ({ path, text: (input as Record<string, string>)[path] as string }));
}

function languageOf(path: string): "ts" | "tsx" | "js" | "jsx" {
  if (/\.tsx$/i.test(path)) return "tsx";
  if (/\.[cm]?ts$/i.test(path)) return "ts";
  if (/\.jsx$/i.test(path)) return "jsx";
  return "js";
}

function computeLineStarts(text: string): number[] {
  const starts = [0];
  for (let index = 0; index < text.length; index++) if (text.charCodeAt(index) === 10) starts.push(index + 1);
  return starts;
}

function position(lineStarts: readonly number[], offset: number): [number, number] {
  let lo = 0;
  let hi = lineStarts.length - 1;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi + 1) / 2);
    if ((lineStarts[mid] as number) <= offset) lo = mid;
    else hi = mid - 1;
  }
  return [lo + 1, offset - (lineStarts[lo] as number) + 1];
}

function ref(file: FileData, node: Node, symbol?: string): SourceRef {
  const start = typeof node?.start === "number" ? node.start : 0;
  const end = typeof node?.end === "number" ? Math.max(start, node.end - 1) : start;
  const [line, column] = position(file.lineStarts, start);
  const [endLine] = position(file.lineStarts, end);
  const out: SourceRef = { path: file.path, line, column };
  if (endLine > line) out.endLine = endLine;
  if (symbol) out.symbol = symbol;
  return out;
}

function isNode(value: unknown): value is Node {
  return typeof value === "object" && value !== null && typeof (value as Node).type === "string";
}

/** Depth-first AST walk. `ancestors` is parent-first. */
function walk(node: Node, visit: (node: Node, ancestors: Node[]) => void, ancestors: Node[] = []): void {
  if (!isNode(node)) return;
  visit(node, ancestors);
  const next = [node, ...ancestors];
  for (const [key, value] of Object.entries(node)) {
    if (key === "parent" || key === "loc" || key === "range" || key === "start" || key === "end") continue;
    if (Array.isArray(value)) {
      for (const item of value) if (isNode(item)) walk(item, visit, next);
    } else if (isNode(value)) {
      walk(value, visit, next);
    }
  }
}

function unwrapExpression(node: Node): Node {
  let current = node;
  for (let guard = 0; guard < 16; guard++) {
    if (!isNode(current)) return current;
    if (["TSAsExpression", "TSSatisfiesExpression", "TSNonNullExpression", "ChainExpression", "TSInstantiationExpression", "TSParenthesizedExpression"].includes(current.type)) {
      current = current.expression;
      continue;
    }
    return current;
  }
  return current;
}

function propertyName(node: Node): string | undefined {
  const expr = unwrapExpression(node);
  if (!expr) return undefined;
  if (expr.type === "Identifier") return expr.name;
  if (expr.type === "Literal" && typeof expr.value === "string") return expr.value;
  if (expr.type === "TemplateLiteral" && (expr.expressions?.length ?? 0) === 0) return expr.quasis?.[0]?.value?.cooked;
  return undefined;
}

function memberProperty(node: Node): string | undefined {
  const expr = unwrapExpression(node);
  return expr?.type === "MemberExpression" ? propertyName(expr.property) : undefined;
}

function expressionText(node: Node): string | undefined {
  const expr = unwrapExpression(node);
  if (!expr) return undefined;
  if (expr.type === "Identifier") return expr.name;
  if (expr.type === "ThisExpression") return "this";
  if (expr.type === "MemberExpression") {
    const object = expressionText(expr.object);
    const property = propertyName(expr.property);
    return object && property ? `${object}.${property}` : property;
  }
  return undefined;
}

function rootIdentifier(node: Node): string | undefined {
  const text = expressionText(node);
  return text?.split(".")[0];
}

function scalarLiteral(node: Node): string | boolean | number | undefined {
  const expr = unwrapExpression(node);
  if (!expr) return undefined;
  if (expr.type === "Literal" && (typeof expr.value === "string" || typeof expr.value === "boolean" || typeof expr.value === "number") && Number.isFinite(typeof expr.value === "number" ? expr.value : 0)) return expr.value;
  if (expr.type === "TemplateLiteral" && (expr.expressions?.length ?? 0) === 0) return expr.quasis?.[0]?.value?.cooked;
  if (expr.type === "UnaryExpression" && expr.operator === "-") {
    const value = scalarLiteral(expr.argument);
    if (typeof value === "number") return -value;
  }
  return undefined;
}

function stringLiteral(node: Node): string | undefined {
  const value = scalarLiteral(node);
  return typeof value === "string" ? value : undefined;
}

/** Literal user text: strings, static templates, `gt\`…\``/`t\`…\``, and `msg("…")`/`t("…")`. */
function staticUserText(node: Node): string | undefined {
  const expr = unwrapExpression(node);
  if (!expr) return undefined;
  const direct = scalarLiteral(expr);
  if (typeof direct === "string") return direct;
  if (expr.type === "TaggedTemplateExpression" && (expr.quasi?.expressions?.length ?? 0) === 0) {
    const tag = expressionText(expr.tag)?.split(".").pop();
    if (tag === "gt" || tag === "t" || tag === "msg") return expr.quasi.quasis?.[0]?.value?.cooked;
  }
  if (expr.type === "CallExpression") {
    const callee = expressionText(expr.callee)?.split(".").pop();
    if ((callee === "msg" || callee === "t" || callee === "gt") && expr.arguments?.length === 1) return stringLiteral(expr.arguments[0]);
  }
  return undefined;
}

function objectEntries(node: Node): Array<{ key: string; value: Node; node: Node }> {
  const expr = unwrapExpression(node);
  if (expr?.type !== "ObjectExpression") return [];
  const out: Array<{ key: string; value: Node; node: Node }> = [];
  for (const property of expr.properties ?? []) {
    if (property?.type !== "Property") continue;
    const key = propertyName(property.key);
    if (key) out.push({ key, value: property.value, node: property });
  }
  return out;
}

function parseFile(input: FeatureFlagSourceFile): FileData | undefined {
  try {
    const result = parseSync(input.path, input.text, { lang: languageOf(input.path), sourceType: "unambiguous" });
    const bindings = new Map<string, string>();
    const importModules = new Set<string>();
    for (const statement of result.program.body ?? []) {
      if (statement?.type !== "ImportDeclaration" || typeof statement.source?.value !== "string") continue;
      const module = statement.source.value as string;
      importModules.add(module);
      for (const specifier of statement.specifiers ?? []) {
        if (specifier?.local?.name) bindings.set(specifier.local.name, module);
      }
    }
    return {
      path: input.path,
      text: input.text,
      ...(input.workspace ? { workspace: input.workspace } : {}),
      lineStarts: computeLineStarts(input.text),
      comments: result.comments ?? [],
      program: result.program,
      bindings,
      importModules,
    };
  } catch {
    return undefined;
  }
}

function importedFrom(file: FileData, local: string | undefined, modules: readonly string[]): boolean {
  if (!local) return false;
  const module = file.bindings.get(local);
  return module !== undefined && modules.some((prefix) => module === prefix || module.startsWith(`${prefix}/`));
}

function importsAny(file: FileData, modules: readonly string[]): boolean {
  for (const module of file.importModules) if (modules.some((prefix) => module === prefix || module.startsWith(`${prefix}/`))) return true;
  for (const module of file.bindings.values()) if (modules.some((prefix) => module === prefix || module.startsWith(`${prefix}/`))) return true;
  return false;
}

function leadingJsdoc(file: FileData, node: Node): string | undefined {
  const start = typeof node?.start === "number" ? node.start : 0;
  const before = file.comments.filter((comment) => comment.type === "Block" && typeof comment.end === "number" && comment.end <= start).sort((a, b) => (a.end ?? 0) - (b.end ?? 0)).pop();
  if (!before || !String(before.value ?? "").startsWith("*")) return undefined;
  if (file.text.slice(before.end, start).trim() !== "") return undefined;
  return String(before.value ?? "");
}

function jsdocText(raw: string | undefined): { maturity?: FeatureFlagMaturity; description?: string } {
  if (!raw) return {};
  const text = raw
    .split(/\r?\n/)
    .map((line) => line.replace(/^\s*\* ?/, "").trimEnd())
    .join("\n")
    .trim()
    .replace(/\s+/g, " ");
  const match = /^(alpha|beta|experimental)\s*:\s*(.*)$/i.exec(text);
  if (!match) return text ? { description: text } : {};
  const maturity = (match[1] as string).toLowerCase() as FeatureFlagMaturity;
  const description = (match[2] as string).trim();
  return { maturity, ...(description ? { description } : {}) };
}

function firstScalarDeep(node: Node, depth = 0): string | boolean | number | undefined {
  if (depth > 8 || !isNode(node)) return undefined;
  const direct = scalarLiteral(node);
  if (direct !== undefined) return direct;
  const expr = unwrapExpression(node);
  if (expr?.type === "ArrowFunctionExpression" || expr?.type === "FunctionExpression") return firstScalarDeep(expr.body, depth + 1);
  if (expr?.type === "CallExpression") for (const arg of expr.arguments ?? []) {
    const value = firstScalarDeep(arg, depth + 1);
    if (value !== undefined) return value;
  }
  return undefined;
}

function addGate(flag: FeatureFlag, gate: SourceRef): void {
  flag.gates = [...(flag.gates ?? []), gate];
}

const KIND_RANK: Record<FeatureFlagKind, number> = { setting: 0, capability: 0, env: 1, sdk: 2 };

function addCandidate(flags: Map<string, FeatureFlag>, flag: FeatureFlag): FeatureFlag {
  const existing = flags.get(flag.key);
  if (!existing) {
    flags.set(flag.key, { ...flag, gates: [...(flag.gates ?? [])] });
    return flags.get(flag.key) as FeatureFlag;
  }
  if (KIND_RANK[flag.kind] < KIND_RANK[existing.kind]) {
    const merged: FeatureFlag = {
      ...flag,
      label: flag.label ?? existing.label,
      description: flag.description ?? existing.description,
      defaultValue: flag.defaultValue ?? existing.defaultValue,
      maturity: flag.maturity ?? existing.maturity,
      gates: [...(flag.gates ?? []), ...(existing.gates ?? [])],
    };
    flags.set(flag.key, merged);
    return merged;
  }
  existing.label ??= flag.label;
  existing.description ??= flag.description;
  existing.defaultValue ??= flag.defaultValue;
  existing.maturity ??= flag.maturity;
  existing.gates = [...(existing.gates ?? []), ...(flag.gates ?? [])];
  return existing;
}

function candidate(file: FileData, key: string, kind: FeatureFlagKind, node: Node, extra: Partial<FeatureFlag> = {}, symbol?: string): FeatureFlag {
  return {
    id: makeEntityId("feature-flag", key),
    key,
    kind,
    source: ref(file, node, symbol),
    ...(file.workspace ? { workspace: file.workspace } : {}),
    ...extra,
  } as FeatureFlag;
}

// ---------------------------------------------------------------------------
// Pattern A: feature-flag SDK calls and LaunchDarkly `useFlags()` reads.
// ---------------------------------------------------------------------------

const POSTHOG = ["posthog", "posthog-js", "posthog-node"];
const LAUNCHDARKLY = ["launchdarkly", "launchdarkly-js-client-sdk", "launchdarkly-node-server-sdk", "launchdarkly-react-client-sdk"];
const STATSIG = ["statsig", "statsig-js", "statsig-react", "@statsig"];
const GROWTHBOOK = ["growthbook", "@growthbook"];
const OPENFEATURE = ["@openfeature", "openfeature"];
const UNLEASH = ["unleash", "unleash-client", "@unleash"];
const VERCEL_FLAGS = ["flags", "@vercel/flags"];

interface SdkMethod {
  method: string;
  modules: readonly string[];
  receivers: RegExp;
  defaultIndex?: number;
}

const SDK_METHODS: SdkMethod[] = [
  { method: "isFeatureEnabled", modules: POSTHOG, receivers: /^posthog(?:\.|$)/i },
  { method: "variation", modules: LAUNCHDARKLY, receivers: /^(?:ldclient|launchdarkly)(?:\.|$)/i, defaultIndex: 1 },
  { method: "checkGate", modules: STATSIG, receivers: /^statsig(?:\.|$)/i },
  { method: "isOn", modules: GROWTHBOOK, receivers: /^growthbook(?:\.|$)/i },
  { method: "getBooleanValue", modules: OPENFEATURE, receivers: /^(?:openfeature|ofrep)(?:\.|$)/i, defaultIndex: 1 },
  { method: "isEnabled", modules: UNLEASH, receivers: /^unleash(?:\.|$)/i },
];

function sdkMethodFor(file: FileData, call: Node): SdkMethod | undefined {
  const callee = unwrapExpression(call.callee);
  if (!callee) return undefined;
  const directName = callee.type === "Identifier" ? callee.name : undefined;
  const method = callee.type === "MemberExpression" ? memberProperty(callee) : directName;
  if (!method) return undefined;
  for (const sdk of SDK_METHODS) {
    if (sdk.method !== method) continue;
    if (directName && importedFrom(file, directName, sdk.modules)) return sdk;
    if (callee.type !== "MemberExpression") continue;
    const receiver = expressionText(callee.object) ?? "";
    if (sdk.receivers.test(receiver)) return sdk;
    // Generic client receivers are accepted only when the file actually imports the SDK.
    if (importsAny(file, sdk.modules) && /(?:client|sdk|flags?)(?:\.|$)/i.test(receiver)) return sdk;
  }
  return undefined;
}

function scanSdk(file: FileData, flags: Map<string, FeatureFlag>): void {
  const flagVars = new Set<string>();
  const useFlagsIsLaunchDarkly = (node: Node): boolean => {
    const callee = unwrapExpression(node)?.type === "CallExpression" ? unwrapExpression(node.callee) : undefined;
    const name = expressionText(callee);
    return name === "useFlags" && (importedFrom(file, "useFlags", LAUNCHDARKLY) || importsAny(file, LAUNCHDARKLY));
  };
  walk(file.program, (node) => {
    if (node.type !== "VariableDeclarator" || !useFlagsIsLaunchDarkly(node.init)) return;
    if (node.id?.type === "Identifier") flagVars.add(node.id.name);
    if (node.id?.type === "ObjectPattern") {
      for (const property of node.id.properties ?? []) {
        const key = propertyName(property.key);
        if (!key) continue;
        addCandidate(flags, candidate(file, key, "sdk", property, {}, key));
      }
    }
  });

  walk(file.program, (node) => {
    if (node.type === "CallExpression") {
      const callee = unwrapExpression(node.callee);
      const calleeName = expressionText(callee);
      if (calleeName === "flag" && importedFrom(file, "flag", VERCEL_FLAGS)) {
        const entries = objectEntries(node.arguments?.[0]);
        const key = entries.find((entry) => entry.key === "key");
        const keyValue = key ? stringLiteral(key.value) : undefined;
        if (keyValue) {
          const description = entries.find((entry) => entry.key === "description");
          const descriptionText = description ? stringLiteral(description.value) : undefined;
          const defaultEntry = entries.find((entry) => entry.key === "defaultValue");
          const defaultScalar = defaultEntry ? scalarLiteral(defaultEntry.value) : undefined;
          addCandidate(flags, candidate(file, keyValue, "sdk", key?.node ?? node, {
            ...(descriptionText ? { description: descriptionText } : {}),
            ...(defaultScalar !== undefined ? { defaultValue: defaultScalar } : {}),
          }, keyValue));
        }
      }
      const sdk = sdkMethodFor(file, node);
      if (sdk) {
        const key = stringLiteral(node.arguments?.[0]);
        if (key) {
          const defaultValue = sdk.defaultIndex !== undefined ? scalarLiteral(node.arguments?.[sdk.defaultIndex]) : undefined;
          const flag = addCandidate(flags, candidate(file, key, "sdk", node, {
            ...(defaultValue !== undefined ? { defaultValue } : {}),
          }));
          addGate(flag, ref(file, node));
        }
      }
    }
    if (node.type === "MemberExpression") {
      const objectRoot = rootIdentifier(node.object);
      const key = propertyName(node.property);
      if (key && objectRoot && flagVars.has(objectRoot)) addCandidate(flags, candidate(file, key, "sdk", node, {}, key));
    }
  });
}

// ---------------------------------------------------------------------------
// Pattern B: Effect Config objects and env-var conditional flags.
// ---------------------------------------------------------------------------

function isConfigNamespace(file: FileData, node: Node): boolean {
  const name = expressionText(node);
  if (!name) return false;
  if (name === "Config" || name === "EffectConfig") return true;
  const module = file.bindings.get(name);
  return module === "effect" || module === "effect/Config" || module?.startsWith("effect/Config/") === true;
}

function configBooleanInfo(file: FileData, value: Node): { booleanType: boolean; defaultValue?: string | boolean | number } {
  let booleanType = false;
  let defaultValue: string | boolean | number | undefined;
  walk(value, (node) => {
    if (node.type === "MemberExpression" && (memberProperty(node) === "boolean" || memberProperty(node) === "Boolean") && isConfigNamespace(file, node.object)) booleanType = true;
    if (node.type === "CallExpression" && unwrapExpression(node.callee)?.type === "MemberExpression") {
      const method = memberProperty(node.callee);
      if ((method === "withDefault" || method === "withDecodingDefault") && defaultValue === undefined) defaultValue = firstScalarDeep(node.arguments?.[0]);
    }
  });
  return { booleanType, ...(defaultValue !== undefined ? { defaultValue } : {}) };
}

function scanConfig(file: FileData, flags: Map<string, FeatureFlag>): void {
  walk(file.program, (node) => {
    if (node.type === "CallExpression") {
      const callee = unwrapExpression(node.callee);
      if (callee?.type === "MemberExpression" && memberProperty(callee) === "all" && isConfigNamespace(file, callee.object)) {
        for (const entry of objectEntries(node.arguments?.[0])) {
          const info = configBooleanInfo(file, entry.value);
          if (info.booleanType) addCandidate(flags, candidate(file, entry.key, "env", entry.node, { ...(info.defaultValue !== undefined ? { defaultValue: info.defaultValue } : {}) }, entry.key));
        }
      }
    }
    if (node.type === "VariableDeclarator" && node.id?.type === "Identifier") {
      const info = configBooleanInfo(file, node.init);
      if (info.booleanType) addCandidate(flags, candidate(file, node.id.name, "env", node, { ...(info.defaultValue !== undefined ? { defaultValue: info.defaultValue } : {}) }, node.id.name));
    }
  });
}

function envReadName(node: Node): string | undefined {
  const expr = unwrapExpression(node);
  if (expr?.type !== "MemberExpression") return undefined;
  if (expressionText(expr.object) !== "process.env") return undefined;
  return propertyName(expr.property);
}

// ---------------------------------------------------------------------------
// Pattern C: typed settings/preferences/flags/capabilities schemas.
// ---------------------------------------------------------------------------

function indicatesFlags(name: string): boolean {
  return /(?:settings?|preferences?|feature[-_ ]?flags?|flags?|capabilit(?:y|ies))/i.test(name);
}

function indicatesCapability(name: string): boolean {
  return /capabilit(?:y|ies)/i.test(name);
}

function isSchemaNamespace(file: FileData, node: Node): boolean {
  const name = expressionText(node);
  if (!name) return false;
  if (name === "Schema") return true;
  return importedFrom(file, name, ["effect/Schema", "effect"]);
}

function isZodNamespace(file: FileData, node: Node): boolean {
  const name = expressionText(node);
  if (!name) return false;
  if (name === "z") return true;
  return importedFrom(file, name, ["zod"]);
}

function schemaContainer(file: FileData, call: Node): boolean {
  const callee = unwrapExpression(call?.callee);
  if (callee?.type !== "MemberExpression") return false;
  const method = memberProperty(callee);
  return (method === "Struct" && isSchemaNamespace(file, callee.object)) || (method === "object" && isZodNamespace(file, callee.object));
}

function literalUnionCount(file: FileData, value: Node): number {
  let count = 0;
  walk(value, (node) => {
    if (node.type !== "CallExpression") return;
    const callee = unwrapExpression(node.callee);
    if (callee?.type !== "MemberExpression") return;
    const method = memberProperty(callee);
    if (method === "Literals" && isSchemaNamespace(file, callee.object)) {
      const values = (unwrapExpression(node.arguments?.[0])?.elements ?? []).map((item: Node) => scalarLiteral(item)).filter((item: unknown) => item !== undefined);
      if (values.length >= 2 && values.length <= 4) count = Math.max(count, values.length);
    }
    if (method === "enum" && isZodNamespace(file, callee.object)) {
      const values = (unwrapExpression(node.arguments?.[0])?.elements ?? []).map((item: Node) => scalarLiteral(item)).filter((item: unknown) => item !== undefined);
      if (values.length >= 2 && values.length <= 4) count = Math.max(count, values.length);
    }
    if (method === "union" && isZodNamespace(file, callee.object)) {
      const members = unwrapExpression(node.arguments?.[0])?.elements ?? [];
      const literals = members.filter((member: Node) => {
        const inner = unwrapExpression(member);
        const innerCallee = unwrapExpression(inner?.callee);
        return inner?.type === "CallExpression" && innerCallee?.type === "MemberExpression" && memberProperty(innerCallee) === "literal" && scalarLiteral(inner.arguments?.[0]) !== undefined;
      });
      if (literals.length === members.length && members.length >= 2 && members.length <= 4) count = Math.max(count, members.length);
    }
  });
  return count;
}

function schemaPropertyInfo(file: FileData, value: Node): SchemaInfo {
  let booleanType = false;
  let hasDefault = false;
  let defaultValue: string | boolean | number | undefined;
  let label: string | undefined;
  let description: string | undefined;
  walk(value, (node) => {
    if (node.type === "MemberExpression" && memberProperty(node) === "Boolean" && isSchemaNamespace(file, node.object)) booleanType = true;
    if (node.type !== "CallExpression") return;
    const callee = unwrapExpression(node.callee);
    if (callee?.type !== "MemberExpression") return;
    const method = memberProperty(callee);
    if (method === "boolean" && isZodNamespace(file, callee.object)) booleanType = true;
    if ((method === "withDefault" || method === "withDecodingDefault" || method === "default") && !hasDefault) {
      const literal = firstScalarDeep(node.arguments?.[0]);
      if (literal !== undefined) {
        hasDefault = true;
        defaultValue = literal;
      }
    }
    if (method === "describe" && description === undefined) description = stringLiteral(node.arguments?.[0]);
    if (method === "annotations") {
      for (const entry of objectEntries(node.arguments?.[0])) {
        if (entry.key === "title") label ??= stringLiteral(entry.value);
        if (entry.key === "description") description ??= stringLiteral(entry.value);
      }
    }
  });
  return {
    booleanType,
    literalCount: literalUnionCount(file, value),
    hasDefault,
    ...(defaultValue !== undefined ? { defaultValue } : {}),
    ...(label ? { label } : {}),
    ...(description ? { description } : {}),
  };
}

function toggleNamed(key: string): boolean {
  return /(?:Enabled|Flag)$/.test(key) || /^(?:enable|experimental|beta)[A-Z_]/.test(key);
}

function scanSchemas(file: FileData, flags: Map<string, FeatureFlag>): void {
  const fileName = file.path.split("/").pop() ?? file.path;
  walk(file.program, (node, ancestors) => {
    if (node.type !== "CallExpression" || !schemaContainer(file, node)) return;
    const object = node.arguments?.[0];
    if (unwrapExpression(object)?.type !== "ObjectExpression") return;
    const declarator = ancestors.find((ancestor) => ancestor.type === "VariableDeclarator");
    const declarationName = declarator?.id?.type === "Identifier" ? declarator.id.name : undefined;
    const containerName = declarationName ?? fileName;
    if (!indicatesFlags(containerName) && !indicatesFlags(fileName)) return;
    const namingSource = declarationName && indicatesFlags(declarationName) ? declarationName : fileName;
    const kind: FeatureFlagKind = indicatesCapability(namingSource) ? "capability" : "setting";
    for (const entry of objectEntries(object)) {
      const info = schemaPropertyInfo(file, entry.value);
      if (!info.booleanType && info.literalCount === 0) continue;
      const doc = jsdocText(leadingJsdoc(file, entry.node));
      if (!info.hasDefault && !toggleNamed(entry.key) && !doc.description) continue;
      addCandidate(flags, candidate(file, entry.key, kind, entry.node, {
        ...(info.label ? { label: info.label } : {}),
        ...(doc.description ?? info.description ? { description: doc.description ?? info.description } : {}),
        ...(info.defaultValue !== undefined ? { defaultValue: info.defaultValue } : {}),
        ...(doc.maturity ? { maturity: doc.maturity } : {}),
      }, entry.key));
    }
  });
}

// ---------------------------------------------------------------------------
// Generic JSX toggle enrichment and runtime gates.
// ---------------------------------------------------------------------------

function jsxAttr(element: Node, name: string): Node | undefined {
  return (element.openingElement?.attributes ?? []).find((attribute: Node) => attribute?.type === "JSXAttribute" && attribute.name?.name === name);
}

function jsxExpression(attribute: Node | undefined): Node | undefined {
  if (!attribute) return undefined;
  if (attribute.value?.type === "JSXExpressionContainer") return attribute.value.expression;
  return attribute.value;
}

function jsxKeyReferences(element: Node): { settingKeys: string[]; checkedKey?: string; updater: boolean } {
  const settingKeys: string[] = [];
  const setting = jsxExpression(jsxAttr(element, "settingKeys"));
  if (unwrapExpression(setting)?.type === "ArrayExpression") {
    for (const item of unwrapExpression(setting).elements ?? []) {
      const key = stringLiteral(item);
      if (key) settingKeys.push(key);
    }
  }
  const checked = unwrapExpression(jsxExpression(jsxAttr(element, "checked")));
  const checkedKey = checked?.type === "MemberExpression" ? propertyName(checked.property) : undefined;
  const updater = jsxAttr(element, "onCheckedChange") !== undefined || jsxAttr(element, "onChange") !== undefined;
  return { settingKeys, ...(checkedKey ? { checkedKey } : {}), updater };
}

function jsxTextProps(element: Node): { label?: string; description?: string } {
  const texts = new Map<string, string>();
  for (const name of ["title", "label", "aria-label", "description"]) {
    const value = staticUserText(jsxExpression(jsxAttr(element, name)));
    if (value) texts.set(name, value);
  }
  return {
    ...(texts.get("title") ?? texts.get("label") ?? texts.get("aria-label") ? { label: texts.get("title") ?? texts.get("label") ?? texts.get("aria-label") } : {}),
    ...(texts.get("description") ? { description: texts.get("description") } : {}),
  };
}

function enrichFromJsx(file: FileData, flags: Map<string, FeatureFlag>): void {
  if (!JSX_SOURCE.test(file.path) || flags.size === 0) return;
  const enrich = (key: string, element: Node) => {
    const flag = flags.get(key);
    if (!flag) return;
    const text = jsxTextProps(element);
    flag.label ??= text.label;
    flag.description ??= text.description;
  };
  walk(file.program, (node) => {
    if (node.type !== "JSXElement") return;
    const own = jsxKeyReferences(node);
    if (own.checkedKey && own.updater) enrich(own.checkedKey, node);
    if (own.settingKeys.length === 0) return;
    const controls: Array<{ key: string; node: Node }> = [];
    walk(node, (descendant) => {
      if (descendant.type !== "JSXElement") return;
      const control = jsxKeyReferences(descendant);
      if (control.updater && control.checkedKey && own.settingKeys.includes(control.checkedKey)) controls.push({ key: control.checkedKey, node: descendant });
    });
    for (const key of own.settingKeys) {
      if (!controls.some((control) => control.key === key)) continue;
      enrich(key, node);
      for (const control of controls.filter((item) => item.key === key)) enrich(key, control.node);
    }
  });
}

function inside(parent: Node | undefined, node: Node): boolean {
  return typeof parent?.start === "number" && typeof parent?.end === "number" && typeof node?.start === "number" && node.start >= parent.start && node.end <= parent.end;
}

function inGateContext(node: Node, ancestors: Node[]): boolean {
  for (const ancestor of ancestors.slice(0, 10)) {
    if (ancestor.type === "IfStatement" && inside(ancestor.test, node)) return true;
    if (ancestor.type === "ConditionalExpression" && inside(ancestor.test, node)) return true;
    if (ancestor.type === "LogicalExpression" && ancestor.operator === "&&") return true;
    if (ancestor.type === "CallExpression") {
      const callee = unwrapExpression(ancestor.callee);
      if (callee?.type !== "MemberExpression") continue;
      const method = memberProperty(callee);
      const receiver = expressionText(callee.object)?.split(".").pop();
      if (method === "filter") return true;
      if (method === "map" && (receiver === "Stream" || receiver === "Effect")) return true;
    }
  }
  return false;
}

function inJsxChecked(node: Node, ancestors: Node[]): boolean {
  for (let index = 0; index < Math.min(ancestors.length, 4); index++) {
    const ancestor = ancestors[index];
    if (ancestor?.type === "JSXAttribute" && ancestor.name?.name === "checked") return true;
  }
  return false;
}

function scanGates(file: FileData, flags: Map<string, FeatureFlag>): void {
  if (flags.size === 0 || TEST_OR_FIXTURE.test(file.path)) return;
  walk(file.program, (node, ancestors) => {
    if (node.type === "MemberExpression") {
      const key = propertyName(node.property);
      const flag = key ? flags.get(key) : undefined;
      const envName = envReadName(node);
      const envFlag = envName && ENV_FLAG_NAME.test(envName) ? flags.get(envName) : undefined;
      if (envFlag && inGateContext(node, ancestors)) {
        // A conditional env read is itself the first declaration of an env-backed flag.
        addGate(envFlag, ref(file, node));
      } else if (flag && !inJsxChecked(node, ancestors) && inGateContext(node, ancestors)) {
        addGate(flag, ref(file, node));
      }
    }
    if (node.type === "CallExpression") {
      const callee = expressionText(node.callee)?.split(".").pop();
      if (callee !== "hasFeatureFlag") return;
      for (const arg of node.arguments ?? []) {
        const key = stringLiteral(arg);
        const flag = key ? flags.get(key) : undefined;
        if (flag) addGate(flag, ref(file, node));
      }
    }
  });
}

function scanEnvDeclarations(file: FileData, flags: Map<string, FeatureFlag>): void {
  if (TEST_OR_FIXTURE.test(file.path)) return;
  walk(file.program, (node, ancestors) => {
    const name = envReadName(node);
    if (!name || !ENV_FLAG_NAME.test(name) || !inGateContext(node, ancestors)) return;
    const flag = addCandidate(flags, candidate(file, name, "env", node));
    addGate(flag, ref(file, node));
  });
}

/**
 * Extracts deterministic, high-precision feature flags from the four standard JS/TS
 * activation patterns: SDKs, env/config-backed booleans, typed settings schemas (with
 * JSX toggle literals as enrichment), and conditional/reactive runtime gates.
 */
export function extractFeatureFlags(input: FeatureFlagSourceFiles): FeatureFlag[] {
  const files = normalizeFiles(input).map(parseFile).filter((file): file is FileData => file !== undefined);
  const flags = new Map<string, FeatureFlag>();
  for (const file of files) {
    scanSdk(file, flags);
    scanConfig(file, flags);
    scanSchemas(file, flags);
    scanEnvDeclarations(file, flags);
  }
  for (const file of files) enrichFromJsx(file, flags);
  for (const file of files) scanGates(file, flags);

  return [...flags.values()]
    .map((flag) => {
      const gates = [...new Map((flag.gates ?? []).map((gate) => [`${gate.path}:${gate.line ?? 0}:${gate.column ?? 0}`, gate])).values()].sort(compareRefs);
      const out: FeatureFlag = { ...flag };
      if (gates.length > 0) out.gates = gates;
      else delete out.gates;
      return out;
    })
    .sort((a, b) => compare(a.id, b.id));
}

/** Built-in extractor recording generic feature flags and settings toggles. */
export const featureFlagsExtractor = defineExtractor({
  name: "feature-flags",
  version: "1",
  description: "Feature-flag SDKs, env-backed boolean flags, typed settings schemas, JSX toggle labels, and runtime gates",
  async link(ctx) {
    const sources: FeatureFlagSourceFile[] = [];
    for (const path of [...ctx.files].sort(compare)) {
      if (!JS_TS_SOURCE.test(path)) continue;
      try {
        const text = await ctx.readFile(path);
        const workspace = ctx.workspaceOf(path);
        sources.push({ path, text, ...(workspace ? { workspace } : {}) });
      } catch {
        // Skip unreadable files.
      }
    }
    for (const flag of extractFeatureFlags(sources)) ctx.addFeatureFlag?.(flag);
  },
});
