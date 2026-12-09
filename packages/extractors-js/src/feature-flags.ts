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

interface BindingInfo {
  module: string;
  imported: string;
}

interface FileData {
  path: string;
  text: string;
  workspace?: Id;
  lineStarts: number[];
  comments: Node[];
  program: Node;
  bindings: Map<string, BindingInfo>;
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

interface FlagMeta {
  declarationNames: Set<string>;
  declarationStems: Set<string>;
}

interface ExtractionState {
  flags: Map<string, FeatureFlag>;
  meta: Map<string, FlagMeta>;
}

const JS_TS_SOURCE = /\.[cm]?[jt]sx?$/;
const JSX_SOURCE = /\.[cm]?[jt]sx$/;
const ENV_FLAG_NAME = /^(?:ENABLE|FEATURE)_|_ENABLED$/;
const TEST_OR_FIXTURE = /\.(?:test|spec|test-d|e2e|fixture|stories)\.[cm]?[jt]sx?$|(?:^|\/)(?:__tests__|__fixtures__|tests?|fixtures?|testFixtures|testdata|e2e|cypress|mocks)\//i;
const DECLARATION_PREFILTER = /posthog|launchdarkly|statsig|growthbook|openfeature|unleash|useFlags|isFeatureEnabled|checkGate|getBooleanValue|variation\s*\(|isOn\s*\(|isEnabled\s*\(|flag\s*\(|Config\s*\.|process\.env|Schema\s*\.|\bz\s*\./;
const GATE_OBJECT_TOKENS = new Set([
  "flag", "flags", "setting", "settings", "pref", "prefs", "preference", "preferences", "capability", "capabilities", "feature", "features", "beta", "labs", "toggle", "toggles",
]);
const NON_FLAG_CONFIG_PREFIXES = new Set([
  "webpack", "vite", "eslint", "ts", "tsconfig", "jest", "vitest", "babel", "rollup", "astro", "tailwind", "postcss", "prettier", "next", "nuxt", "metro", "playwright", "oxc", "swc",
]);
const OBJECT_PROTO_KEYS = new Set([
  "hasOwnProperty", "toString", "valueOf", "constructor", "isPrototypeOf", "propertyIsEnumerable", "toLocaleString",
]);
const GENERIC_KEYS = new Set([
  "enabled", "active", "visible", "open", "disabled", "debug", "verbose", "test", "config", "options", "data", "value", "type", "kind", "name", "id", "mode", "state", "status", "make", "run", "default", "force", "out", "dir",
]);
const KIND_RANK: Record<FeatureFlagKind, number> = { setting: 0, capability: 0, env: 1, sdk: 2 };

function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function compareRefs(a: SourceRef, b: SourceRef): number {
  return compare(a.path, b.path) || (a.line ?? 0) - (b.line ?? 0) || (a.column ?? 0) - (b.column ?? 0);
}

function cleanText(text: string | undefined): string | undefined {
  const cleaned = text?.replace(/\s+/g, " ").trim();
  return cleaned ? cleaned : undefined;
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

/** Depth-first walk which can prune a subtree after visiting its root. */
function walkPruned(node: Node, prune: (node: Node) => boolean, visit: (node: Node) => void): void {
  if (!isNode(node)) return;
  visit(node);
  if (prune(node)) return;
  for (const [key, value] of Object.entries(node)) {
    if (key === "parent" || key === "loc" || key === "range" || key === "start" || key === "end") continue;
    if (Array.isArray(value)) {
      for (const item of value) if (isNode(item)) walkPruned(item, prune, visit);
    } else if (isNode(value)) {
      walkPruned(value, prune, visit);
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
  return expressionText(node)?.split(".")[0];
}

function scalarLiteral(node: Node): string | boolean | number | undefined {
  const expr = unwrapExpression(node);
  if (!expr) return undefined;
  if (expr.type === "Literal" && (typeof expr.value === "string" || typeof expr.value === "boolean" || (typeof expr.value === "number" && Number.isFinite(expr.value)))) return expr.value;
  if (expr.type === "TemplateLiteral" && (expr.expressions?.length ?? 0) === 0) return expr.quasis?.[0]?.value?.cooked;
  if (expr.type === "UnaryExpression" && expr.operator === "-") {
    const value = scalarLiteral(expr.argument);
    if (typeof value === "number") return -value;
  }
  return undefined;
}

/** A default written directly in source: a literal, a direct literal thunk, or `Effect.succeed(<literal>)`. */
function directLiteralDefault(node: Node): string | boolean | number | undefined {
  const expr = unwrapExpression(node);
  if (!expr) return undefined;
  const direct = scalarLiteral(expr);
  if (direct !== undefined) return direct;
  if ((expr.type === "ArrowFunctionExpression" || expr.type === "FunctionExpression") && (expr.params?.length ?? 0) === 0) return scalarLiteral(expr.body);
  if (expr.type === "CallExpression") {
    const callee = unwrapExpression(expr.callee);
    const method = callee?.type === "MemberExpression" ? memberProperty(callee) : undefined;
    const receiver = callee?.type === "MemberExpression" ? expressionText(callee.object) : undefined;
    if (method === "succeed" && receiver === "Effect" && (expr.arguments?.length ?? 0) === 1) return scalarLiteral(expr.arguments[0]);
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
  if (typeof direct === "string") return cleanText(direct);
  if (expr.type === "TaggedTemplateExpression" && (expr.quasi?.expressions?.length ?? 0) === 0) {
    const tag = expressionText(expr.tag)?.split(".").pop();
    if (tag === "gt" || tag === "t" || tag === "msg") return cleanText(expr.quasi.quasis?.[0]?.value?.cooked);
  }
  if (expr.type === "CallExpression") {
    const callee = expressionText(expr.callee)?.split(".").pop();
    if ((callee === "msg" || callee === "t" || callee === "gt") && expr.arguments?.length === 1) return cleanText(stringLiteral(expr.arguments[0]));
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
    const bindings = new Map<string, BindingInfo>();
    const importModules = new Set<string>();
    for (const statement of result.program.body ?? []) {
      if (statement?.type !== "ImportDeclaration" || typeof statement.source?.value !== "string") continue;
      const module = statement.source.value as string;
      importModules.add(module);
      for (const specifier of statement.specifiers ?? []) {
        const local = specifier?.local?.name;
        if (!local) continue;
        const imported = specifier.type === "ImportNamespaceSpecifier" ? "*" : specifier.type === "ImportDefaultSpecifier" ? "default" : propertyName(specifier.imported) ?? local;
        bindings.set(local, { module, imported });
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
  const module = file.bindings.get(local)?.module;
  return module !== undefined && modules.some((prefix) => module === prefix || module.startsWith(`${prefix}/`));
}

function importsAny(file: FileData, modules: readonly string[]): boolean {
  for (const module of file.importModules) if (modules.some((prefix) => module === prefix || module.startsWith(`${prefix}/`))) return true;
  return false;
}

function namespaceBinding(file: FileData, node: Node): BindingInfo | undefined {
  const name = expressionText(node);
  return name ? file.bindings.get(name) : undefined;
}

function isConfigNamespace(file: FileData, node: Node): boolean {
  const binding = namespaceBinding(file, node);
  if (!binding) return false;
  if (binding.module === "effect") return binding.imported === "Config";
  return (binding.module === "effect/Config" || binding.module.startsWith("effect/Config/")) && (binding.imported === "*" || binding.imported === "default" || binding.imported === "Config");
}

function isSchemaNamespace(file: FileData, node: Node): boolean {
  const binding = namespaceBinding(file, node);
  if (!binding) return false;
  if (binding.module === "effect") return binding.imported === "Schema";
  return (binding.module === "effect/Schema" || binding.module.startsWith("effect/Schema/")) && (binding.imported === "*" || binding.imported === "default" || binding.imported === "Schema");
}

function isZodNamespace(file: FileData, node: Node): boolean {
  const binding = namespaceBinding(file, node);
  if (!binding) return false;
  return (binding.module === "zod" || binding.module.startsWith("zod/")) && (binding.imported === "*" || binding.imported === "default" || binding.imported === "z");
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
  let maturity: FeatureFlagMaturity | undefined;
  const prose: string[] = [];
  let inTag = false;
  for (const line of raw.split(/\r?\n/)) {
    const text = line.replace(/^\s*\* ?/, "").trim();
    const maturityTag = /^@(alpha|beta|experimental)\b/i.exec(text);
    if (maturityTag) {
      maturity = maturityTag[1]!.toLowerCase() as FeatureFlagMaturity;
      inTag = true;
      continue;
    }
    if (/^@[a-zA-Z]+\b/.test(text)) {
      inTag = true;
      continue;
    }
    if (!inTag && text) prose.push(text);
  }
  let description = cleanText(prose.join(" "));
  const prefix = /^(alpha|beta|experimental)\s*:\s*(.*)$/i.exec(description ?? "");
  if (prefix) {
    maturity ??= prefix[1]!.toLowerCase() as FeatureFlagMaturity;
    description = cleanText(prefix[2]);
  }
  return { ...(maturity ? { maturity } : {}), ...(description ? { description } : {}) };
}

function nameTokens(name: string): string[] {
  return name
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

function indicatesFlags(name: string): boolean {
  const tokens = new Set(nameTokens(name));
  return ["setting", "settings", "preference", "preferences", "flag", "flags", "capability", "capabilities", "beta", "labs"].some((token) => tokens.has(token));
}

function indicatesCapability(name: string): boolean {
  const tokens = new Set(nameTokens(name));
  return tokens.has("capability") || tokens.has("capabilities");
}

function fileStem(path: string): string {
  return (path.split("/").pop() ?? path).replace(/\.[cm]?[jt]sx?$/i, "");
}

function addGate(flag: FeatureFlag, gate: SourceRef): void {
  flag.gates = [...(flag.gates ?? []), gate];
}

function metaFor(state: ExtractionState, key: string): FlagMeta {
  let meta = state.meta.get(key);
  if (!meta) state.meta.set(key, (meta = { declarationNames: new Set(), declarationStems: new Set() }));
  return meta;
}

function addCandidate(
  state: ExtractionState,
  flag: FeatureFlag,
  evidence: { explicit?: boolean; declarationNames?: readonly string[]; file: FileData },
): FeatureFlag | undefined {
  const key = cleanText(flag.key);
  if (!key) return undefined;
  const explicit = evidence.explicit === true || flag.maturity !== undefined || flag.kind === "sdk";
  if (GENERIC_KEYS.has(key.toLowerCase()) && !explicit) return undefined;
  const cleaned: FeatureFlag = {
    ...flag,
    key,
    id: makeEntityId("feature-flag", key),
    ...(cleanText(flag.label) ? { label: cleanText(flag.label) } : {}),
    ...(cleanText(flag.description) ? { description: cleanText(flag.description) } : {}),
  };
  delete (cleaned as Partial<FeatureFlag>).label;
  if (cleanText(flag.label)) cleaned.label = cleanText(flag.label);
  delete (cleaned as Partial<FeatureFlag>).description;
  if (cleanText(flag.description)) cleaned.description = cleanText(flag.description);

  const meta = metaFor(state, key);
  meta.declarationStems.add(fileStem(evidence.file.path));
  for (const name of evidence.declarationNames ?? []) if (cleanText(name)) meta.declarationNames.add(cleanText(name) as string);

  const existing = state.flags.get(key);
  if (!existing) {
    state.flags.set(key, { ...cleaned, gates: [...(cleaned.gates ?? [])] });
    return state.flags.get(key) as FeatureFlag;
  }
  if (KIND_RANK[cleaned.kind] < KIND_RANK[existing.kind]) {
    const merged: FeatureFlag = {
      ...cleaned,
      label: cleaned.label ?? existing.label,
      description: cleaned.description ?? existing.description,
      defaultValue: cleaned.defaultValue ?? existing.defaultValue,
      maturity: cleaned.maturity ?? existing.maturity,
      gates: [...(cleaned.gates ?? []), ...(existing.gates ?? [])],
    };
    state.flags.set(key, merged);
    return merged;
  }
  existing.label ??= cleaned.label;
  existing.description ??= cleaned.description;
  existing.defaultValue ??= cleaned.defaultValue;
  existing.maturity ??= cleaned.maturity;
  existing.gates = [...(existing.gates ?? []), ...(cleaned.gates ?? [])];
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
    if (importsAny(file, sdk.modules) && /(?:client|sdk|flags?)(?:\.|$)/i.test(receiver)) return sdk;
  }
  return undefined;
}

function scopeNodes(ancestors: readonly Node[]): Set<Node> {
  return new Set(ancestors.filter((ancestor) => ancestor.type === "Program" || ancestor.type === "FunctionDeclaration" || ancestor.type === "FunctionExpression" || ancestor.type === "ArrowFunctionExpression" || ancestor.type === "StaticBlock"));
}

function nearestScope(ancestors: readonly Node[]): Set<Node> {
  const scope = ancestors.find((ancestor) => ancestor.type === "Program" || ancestor.type === "FunctionDeclaration" || ancestor.type === "FunctionExpression" || ancestor.type === "ArrowFunctionExpression" || ancestor.type === "StaticBlock");
  return new Set(scope ? [scope] : []);
}


function patternDeclaresName(pattern: Node, name: string): boolean {
  if (!pattern) return false;
  if (pattern.type === "Identifier") return pattern.name === name;
  if (pattern.type === "ObjectPattern") {
    return (pattern.properties ?? []).some((property: Node) =>
      property?.type === "RestElement" ? patternDeclaresName(property.argument, name) : patternDeclaresName(property?.value ?? property?.key, name),
    );
  }
  if (pattern.type === "ArrayPattern") return (pattern.elements ?? []).some((element: Node) => patternDeclaresName(element, name));
  if (pattern.type === "AssignmentPattern") return patternDeclaresName(pattern.left, name);
  return false;
}

function bindingIsShadowed(ancestors: readonly Node[], name: string, bindingScope: Node, bindingDeclarator?: Node): boolean {
  for (const ancestor of ancestors) {
    if (ancestor === bindingScope) return false;
    if (ancestor.type === "FunctionDeclaration" || ancestor.type === "FunctionExpression" || ancestor.type === "ArrowFunctionExpression") {
      for (const param of ancestor.params ?? []) if (patternDeclaresName(param, name)) return true;
    }
    if (ancestor.type === "BlockStatement" || ancestor.type === "SwitchCase") {
      const statements = ancestor.type === "BlockStatement" ? ancestor.body ?? [] : ancestor.consequent ?? [];
      for (const stmt of statements) {
        if (stmt?.type !== "VariableDeclaration") continue;
        for (const decl of stmt.declarations ?? []) {
          if (decl === bindingDeclarator) continue;
          if (patternDeclaresName(decl?.id, name)) return true;
        }
      }
    }
  }
  return false;
}

function scanSdk(file: FileData, state: ExtractionState): void {
  const flagVars: Array<{ name: string; scopes: Set<Node>; declarator: Node }> = [];
  const useFlagsIsLaunchDarkly = (node: Node): boolean => {
    const expr = unwrapExpression(node);
    const callee = expr?.type === "CallExpression" ? unwrapExpression(expr.callee) : undefined;
    const name = expressionText(callee);
    return name === "useFlags" && (importedFrom(file, "useFlags", LAUNCHDARKLY) || importsAny(file, LAUNCHDARKLY));
  };
  walk(file.program, (node, ancestors) => {
    if (node.type !== "VariableDeclarator" || !useFlagsIsLaunchDarkly(node.init)) return;
    const scopes = nearestScope(ancestors);
    if (node.id?.type === "Identifier") flagVars.push({ name: node.id.name, scopes, declarator: node });
    if (node.id?.type === "ObjectPattern") {
      for (const property of node.id.properties ?? []) {
        const key = cleanText(propertyName(property.key));
        if (!key) continue;
        addCandidate(state, candidate(file, key, "sdk", property, {}, key), { explicit: true, file, declarationNames: [key] });
      }
    }
  });

  walk(file.program, (node, ancestors) => {
    if (node.type === "CallExpression") {
      const callee = unwrapExpression(node.callee);
      const calleeName = expressionText(callee);
      if (calleeName === "flag" && importedFrom(file, "flag", VERCEL_FLAGS)) {
        const entries = objectEntries(node.arguments?.[0]);
        const keyEntry = entries.find((entry) => entry.key === "key");
        const keyValue = cleanText(keyEntry ? stringLiteral(keyEntry.value) : undefined);
        if (keyValue) {
          const description = entries.find((entry) => entry.key === "description");
          const defaultEntry = entries.find((entry) => entry.key === "defaultValue");
          const defaultScalar = defaultEntry ? directLiteralDefault(defaultEntry.value) : undefined;
          addCandidate(state, candidate(file, keyValue, "sdk", keyEntry?.node ?? node, {
            ...(cleanText(description ? stringLiteral(description.value) : undefined) ? { description: cleanText(stringLiteral(description?.value)) } : {}),
            ...(defaultScalar !== undefined ? { defaultValue: defaultScalar } : {}),
          }, keyValue), { explicit: true, file, declarationNames: [keyValue] });
        }
      }
      const sdk = sdkMethodFor(file, node);
      if (sdk) {
        const key = cleanText(stringLiteral(node.arguments?.[0]));
        if (key) {
          const defaultValue = sdk.defaultIndex !== undefined ? directLiteralDefault(node.arguments?.[sdk.defaultIndex]) : undefined;
          const flag = addCandidate(state, candidate(file, key, "sdk", node, {
            ...(defaultValue !== undefined ? { defaultValue } : {}),
          }), { explicit: true, file, declarationNames: [key] });
          if (flag) addGate(flag, ref(file, node));
        }
      }
    }
    if (node.type === "MemberExpression") {
      const target = unwrapExpression(node.object);
      if (target?.type !== "Identifier") return;
      const parent = ancestors[0];
      if (parent?.type === "CallExpression" && unwrapExpression(parent.callee) === node) return;
      const objectRoot = target.name;
      const key = cleanText(propertyName(node.property));
      if (!key || !objectRoot || OBJECT_PROTO_KEYS.has(key)) return;
      const usageScopes = scopeNodes(ancestors);
      const bound = flagVars.find((item) => item.name === objectRoot && [...item.scopes].some((scope) => usageScopes.has(scope) && !bindingIsShadowed(ancestors, objectRoot, scope, item.declarator)));
      if (bound) addCandidate(state, candidate(file, key, "sdk", node, {}, key), { explicit: true, file, declarationNames: [bound.name, key] });
    }
  });
}

// ---------------------------------------------------------------------------
// Pattern B: Effect Config objects and env-var conditional flags.
// ---------------------------------------------------------------------------

function isConfigAll(file: FileData, node: Node): boolean {
  const expr = unwrapExpression(node);
  const callee = unwrapExpression(expr?.callee);
  return expr?.type === "CallExpression" && callee?.type === "MemberExpression" && memberProperty(callee) === "all" && isConfigNamespace(file, callee.object);
}

function unwrapConfigExpr(node: Node): Node {
  let current = unwrapExpression(node);
  while (current && (current.type === "YieldExpression" || current.type === "AwaitExpression")) {
    current = unwrapExpression(current.argument);
  }
  return current;
}

function configBooleanDefault(file: FileData, arg: Node): boolean | undefined {
  const expr = unwrapExpression(arg);
  if (expr?.type !== "CallExpression") return undefined;
  const callee = unwrapExpression(expr.callee);
  if (callee?.type !== "MemberExpression") return undefined;
  const method = memberProperty(callee);
  if ((method !== "withDefault" && method !== "withDecodingDefault") || !isConfigNamespace(file, callee.object)) return undefined;
  const scalar = directLiteralDefault(expr.arguments?.[0]);
  return typeof scalar === "boolean" ? scalar : undefined;
}

/**
 * Inspects ONLY a direct `Config.boolean(...)` call or its direct `.pipe(...)` /
 * `pipe(...)` / `Config.withDefault(...)` chain. Never descends into blocks,
 * functions, `Effect.gen`, or object containers, so sibling string defaults
 * (such as API keys) can never attach to a boolean flag.
 */
function configBooleanInfo(file: FileData, value: Node): { booleanType: boolean; configKey?: string; defaultValue?: boolean } {
  const expr = unwrapConfigExpr(value);
  if (!isNode(expr) || isConfigAll(file, expr)) return { booleanType: false };
  if (expr.type === "MemberExpression" && (memberProperty(expr) === "boolean" || memberProperty(expr) === "Boolean") && isConfigNamespace(file, expr.object)) {
    return { booleanType: true };
  }
  if (expr.type !== "CallExpression") return { booleanType: false };
  const callee = unwrapExpression(expr.callee);
  if (callee?.type === "MemberExpression") {
    const method = memberProperty(callee);
    if ((method === "boolean" || method === "Boolean") && isConfigNamespace(file, callee.object)) {
      const configKey = cleanText(stringLiteral(expr.arguments?.[0]));
      return { booleanType: true, ...(configKey ? { configKey } : {}) };
    }
    if (method === "pipe") {
      const base = configBooleanInfo(file, callee.object);
      if (!base.booleanType) return { booleanType: false };
      let defaultValue = base.defaultValue;
      for (const arg of expr.arguments ?? []) {
        if (defaultValue !== undefined) break;
        defaultValue = configBooleanDefault(file, arg);
      }
      return { ...base, ...(defaultValue !== undefined ? { defaultValue } : {}) };
    }
    if ((method === "withDefault" || method === "withDecodingDefault") && isConfigNamespace(file, callee.object) && (expr.arguments?.length ?? 0) >= 2) {
      const base = configBooleanInfo(file, expr.arguments[0]);
      if (!base.booleanType) return { booleanType: false };
      const scalar = directLiteralDefault(expr.arguments[1]);
      return { ...base, ...(typeof scalar === "boolean" ? { defaultValue: scalar } : {}) };
    }
  }
  if (callee?.type === "Identifier" && callee.name === "pipe" && (expr.arguments?.length ?? 0) >= 2) {
    const base = configBooleanInfo(file, expr.arguments[0]);
    if (!base.booleanType) return { booleanType: false };
    let defaultValue = base.defaultValue;
    for (const arg of (expr.arguments ?? []).slice(1)) {
      if (defaultValue !== undefined) break;
      defaultValue = configBooleanDefault(file, arg);
    }
    return { ...base, ...(defaultValue !== undefined ? { defaultValue } : {}) };
  }
  return { booleanType: false };
}

function scanConfig(file: FileData, state: ExtractionState): void {
  walk(file.program, (node, ancestors) => {
    if (node.type === "CallExpression" && isConfigAll(file, node)) {
      const declarator = ancestors.find((ancestor) => ancestor.type === "VariableDeclarator");
      const declarationName = declarator?.id?.type === "Identifier" ? declarator.id.name : undefined;
      for (const entry of objectEntries(node.arguments?.[0])) {
        const info = configBooleanInfo(file, entry.value);
        if (!info.booleanType) continue;
        const key = cleanText(info.configKey ?? entry.key);
        if (!key) continue;
        addCandidate(state, candidate(file, key, "env", entry.node, {
          ...(info.defaultValue !== undefined ? { defaultValue: info.defaultValue } : {}),
        }, entry.key), { explicit: true, file, declarationNames: [entry.key, ...(declarationName ? [declarationName] : [])] });
      }
    }
    if (node.type === "VariableDeclarator" && node.id?.type === "Identifier") {
      if (isConfigAll(file, node.init)) return;
      const info = configBooleanInfo(file, node.init);
      if (!info.booleanType) return;
      const key = cleanText(info.configKey ?? node.id.name);
      if (!key) return;
      addCandidate(state, candidate(file, key, "env", node, {
        ...(info.defaultValue !== undefined ? { defaultValue: info.defaultValue } : {}),
      }, node.id.name), { explicit: true, file, declarationNames: [node.id.name] });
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

function schemaContainer(file: FileData, call: Node): boolean {
  const expr = unwrapExpression(call);
  const callee = unwrapExpression(expr?.callee);
  if (expr?.type !== "CallExpression" || callee?.type !== "MemberExpression") return false;
  const method = memberProperty(callee);
  return (method === "Struct" && isSchemaNamespace(file, callee.object)) || (method === "object" && isZodNamespace(file, callee.object));
}

function literalUnionCount(file: FileData, value: Node): number {
  if (schemaContainer(file, value)) return 0;
  let count = 0;
  walkPruned(value, (node) => node !== value && schemaContainer(file, node), (node) => {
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
  if (schemaContainer(file, value)) return { booleanType: false, literalCount: 0, hasDefault: false };
  let booleanType = false;
  let hasDefault = false;
  let defaultValue: string | boolean | number | undefined;
  let label: string | undefined;
  let description: string | undefined;
  walkPruned(value, (node) => node !== value && schemaContainer(file, node), (node) => {
    if (node.type === "MemberExpression" && memberProperty(node) === "Boolean" && isSchemaNamespace(file, node.object)) booleanType = true;
    if (node.type !== "CallExpression") return;
    const callee = unwrapExpression(node.callee);
    if (callee?.type !== "MemberExpression") return;
    const method = memberProperty(callee);
    if (method === "boolean" && isZodNamespace(file, callee.object)) booleanType = true;
    if ((method === "withDefault" || method === "withDecodingDefault" || method === "default") && !hasDefault) {
      const literal = directLiteralDefault(node.arguments?.[0]);
      if (literal !== undefined) {
        hasDefault = true;
        defaultValue = literal;
      }
    }
    if (method === "describe" && description === undefined) description = cleanText(stringLiteral(node.arguments?.[0]));
    if (method === "annotations") {
      for (const entry of objectEntries(node.arguments?.[0])) {
        if (entry.key === "title") label ??= cleanText(stringLiteral(entry.value));
        if (entry.key === "description") description ??= cleanText(stringLiteral(entry.value));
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

function explicitlyFlagNamed(key: string, containerName: string): boolean {
  return /(?:beta|experimental)/i.test(key) || /Flag$/.test(key) || ["flag", "flags", "capability", "capabilities", "beta", "labs"].some((token) => nameTokens(containerName).includes(token));
}

function scanSchemas(file: FileData, state: ExtractionState): void {
  const fileName = fileStem(file.path);
  walk(file.program, (node, ancestors) => {
    if (node.type !== "CallExpression" || !schemaContainer(file, node)) return;
    const object = node.arguments?.[0];
    if (unwrapExpression(object)?.type !== "ObjectExpression") return;
    const declaratorIndex = ancestors.findIndex((ancestor) => ancestor.type === "VariableDeclarator");
    const declarator = declaratorIndex >= 0 ? ancestors[declaratorIndex] : undefined;
    // Any nested object schema (even under `export default` or a call argument) is a field type, not a top-level settings/flags declaration.
    if (ancestors.some((ancestor) => ancestor.type === "CallExpression" && schemaContainer(file, ancestor))) return;
    const declarationName = declarator?.id?.type === "Identifier" ? declarator.id.name : undefined;
    const containerName = declarationName ?? fileName;
    if (!indicatesFlags(containerName) && !indicatesFlags(fileName)) return;
    const namingSource = declarationName && indicatesFlags(declarationName) ? declarationName : fileName;
    const kind: FeatureFlagKind = indicatesCapability(namingSource) ? "capability" : "setting";
    for (const entry of objectEntries(object)) {
      const key = cleanText(entry.key);
      if (!key) continue;
      const info = schemaPropertyInfo(file, entry.value);
      if (!info.booleanType && info.literalCount === 0) continue;
      const doc = jsdocText(leadingJsdoc(file, entry.node));
      const unionExplicit = info.literalCount > 0 && (doc.maturity !== undefined || explicitlyFlagNamed(key, namingSource));
      if (info.booleanType) {
        if (!info.hasDefault && !toggleNamed(key) && !doc.description && !doc.maturity) continue;
      } else if (!unionExplicit) continue;
      addCandidate(state, candidate(file, key, kind, entry.node, {
        ...(info.label ? { label: info.label } : {}),
        ...(doc.description ?? info.description ? { description: doc.description ?? info.description } : {}),
        ...(info.defaultValue !== undefined ? { defaultValue: info.defaultValue } : {}),
        ...(doc.maturity ? { maturity: doc.maturity } : {}),
      }, key), {
        explicit: doc.maturity !== undefined,
        file,
        declarationNames: [containerName, fileName, key],
      });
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

function jsxControlKey(element: Node): { key?: string; updater: boolean } {
  const controlled = unwrapExpression(jsxExpression(jsxAttr(element, "checked")) ?? jsxExpression(jsxAttr(element, "value")));
  const key = controlled?.type === "MemberExpression" ? cleanText(propertyName(controlled.property)) : undefined;
  const updater = jsxAttr(element, "onCheckedChange") !== undefined || jsxAttr(element, "onChange") !== undefined;
  return { ...(key ? { key } : {}), updater };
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

function enrichJsxElement(file: FileData, node: Node, state: ExtractionState): void {
  if (!JSX_SOURCE.test(file.path)) return;
  const control = jsxControlKey(node);
  if (!control.updater || !control.key) return;
  const flag = state.flags.get(control.key);
  if (!flag) return;
  const text = jsxTextProps(node);
  flag.label ??= text.label;
  flag.description ??= text.description;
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

function inJsxControl(node: Node, ancestors: Node[]): boolean {
  for (let index = 0; index < Math.min(ancestors.length, 4); index++) {
    const ancestor = ancestors[index];
    if (ancestor?.type === "JSXAttribute" && (ancestor.name?.name === "checked" || ancestor.name?.name === "value")) return true;
  }
  return false;
}

function indicatesGateObject(text: string): boolean {
  for (const segment of text.split(".").filter(Boolean)) {
    const tokens = nameTokens(segment);
    if (tokens.some((token) => GATE_OBJECT_TOKENS.has(token))) return true;
    if (tokens.includes("config") && !tokens.some((token) => NON_FLAG_CONFIG_PREFIXES.has(token))) return true;
  }
  return false;
}

function receiverEvidenced(file: FileData, object: Node, key: string, state: ExtractionState): boolean {
  const text = expressionText(object) ?? "";
  if (indicatesGateObject(text)) return true;
  const root = rootIdentifier(object);
  if (!root) return false;
  const meta = state.meta.get(key);
  if (meta?.declarationNames.has(root)) return true;
  const binding = file.bindings.get(root);
  if (!binding) return false;
  if (indicatesGateObject(root) || indicatesFlags(root) || indicatesFlags(binding.imported)) return true;
  const importedStem = fileStem(binding.module.split("/").pop() ?? binding.module);
  if (meta?.declarationNames.has(binding.imported) || meta?.declarationStems.has(importedStem)) return true;
  return binding.module.split("/").some((segment) => indicatesFlags(fileStem(segment)));
}

function scanUsage(file: FileData, state: ExtractionState): void {
  walk(file.program, (node, ancestors) => {
    if (node.type === "JSXElement") {
      enrichJsxElement(file, node, state);
      return;
    }
    if (node.type !== "MemberExpression") return;
    const key = cleanText(propertyName(node.property));
    if (!key) return;
    const envName = envReadName(node);
    const envFlag = envName && ENV_FLAG_NAME.test(envName) ? state.flags.get(envName) : undefined;
    if (envFlag && inGateContext(node, ancestors)) {
      addGate(envFlag, ref(file, node));
      return;
    }
    const flag = state.flags.get(key);
    if (!flag || inJsxControl(node, ancestors) || !inGateContext(node, ancestors)) return;
    if (receiverEvidenced(file, node.object, key, state)) addGate(flag, ref(file, node));
  });
}

function scanEnvDeclarations(file: FileData, state: ExtractionState): void {
  walk(file.program, (node, ancestors) => {
    const name = envReadName(node);
    if (!name || !ENV_FLAG_NAME.test(name) || !inGateContext(node, ancestors)) return;
    const flag = addCandidate(state, candidate(file, name, "env", node), { explicit: true, file, declarationNames: [name] });
    if (flag) addGate(flag, ref(file, node));
  });
}

function scanDeclarationFile(input: FeatureFlagSourceFile, state: ExtractionState): void {
  if (TEST_OR_FIXTURE.test(input.path) || !JS_TS_SOURCE.test(input.path) || !DECLARATION_PREFILTER.test(input.text)) return;
  const file = parseFile(input);
  if (!file) return;
  scanSdk(file, state);
  scanConfig(file, state);
  scanSchemas(file, state);
  scanEnvDeclarations(file, state);
}

function scanUsageFile(input: FeatureFlagSourceFile, state: ExtractionState): void {
  if (TEST_OR_FIXTURE.test(input.path) || !JS_TS_SOURCE.test(input.path) || state.flags.size === 0) return;
  if (![...state.flags.keys()].some((key) => input.text.includes(key))) return;
  const file = parseFile(input);
  if (!file) return;
  scanUsage(file, state);
}

function finish(state: ExtractionState): FeatureFlag[] {
  return [...state.flags.values()]
    .map((flag) => {
      const gates = [...new Map((flag.gates ?? []).map((gate) => [`${gate.path}:${gate.line ?? 0}:${gate.column ?? 0}`, gate])).values()].sort(compareRefs);
      const key = cleanText(flag.key);
      const out: FeatureFlag = { ...flag, ...(key ? { key, id: makeEntityId("feature-flag", key) } : {}) };
      delete out.label;
      delete out.description;
      const label = cleanText(flag.label);
      const description = cleanText(flag.description);
      if (label) out.label = label;
      if (description) out.description = description;
      if (gates.length > 0) out.gates = gates;
      else delete out.gates;
      return out;
    })
    .filter((flag) => cleanText(flag.key) !== undefined)
    .sort((a, b) => compare(a.id, b.id));
}

/** Incremental streaming extraction state: one parsed file enters and leaves this object at a time. */
export function createFeatureFlagExtraction() {
  const state: ExtractionState = { flags: new Map(), meta: new Map() };
  return {
    scanDeclarationFile: (input: FeatureFlagSourceFile) => scanDeclarationFile(input, state),
    scanUsageFile: (input: FeatureFlagSourceFile) => scanUsageFile(input, state),
    hasKeys: () => state.flags.size > 0,
    finish: () => finish(state),
  };
}

/**
 * Extracts deterministic, high-precision feature flags from standard JS/TS activation patterns.
 * Parsing is streamed in two passes: declarations first, then only files containing a declared key;
 * no repository-wide collection of parsed ASTs is retained.
 */
export function extractFeatureFlags(input: FeatureFlagSourceFiles): FeatureFlag[] {
  const files = normalizeFiles(input);
  const extraction = createFeatureFlagExtraction();
  for (const file of files) extraction.scanDeclarationFile(file);
  if (extraction.hasKeys()) for (const file of files) extraction.scanUsageFile(file);
  return extraction.finish();
}

/** Built-in extractor recording generic feature flags and settings toggles. */
export const featureFlagsExtractor = defineExtractor({
  name: "feature-flags",
  version: "1",
  description: "Feature-flag SDKs, env-backed boolean flags, typed settings schemas, JSX toggle labels, and runtime gates",
  async link(ctx) {
    const paths = [...ctx.files].filter((path) => JS_TS_SOURCE.test(path)).sort(compare);
    const extraction = createFeatureFlagExtraction();
    const read = async (path: string): Promise<FeatureFlagSourceFile | undefined> => {
      try {
        const text = await ctx.readFile(path);
        const workspace = ctx.workspaceOf(path);
        return { path, text, ...(workspace ? { workspace } : {}) };
      } catch {
        return undefined;
      }
    };
    for (const path of paths) {
      const source = await read(path);
      if (source) extraction.scanDeclarationFile(source);
    }
    if (extraction.hasKeys()) {
      for (const path of paths) {
        const source = await read(path);
        if (source) extraction.scanUsageFile(source);
      }
    }
    for (const flag of extraction.finish()) ctx.addFeatureFlag?.(flag);
  },
});
