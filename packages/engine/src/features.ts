import {
  entityShapes,
  makeEntityId,
  type DocPage,
  type Feature,
  type FeatureFlag,
  type FeatureSeed,
  type FeatureSeedKind,
  type FeatureTier,
  type FeatureVisualRef,
  type Flow,
  type Id,
  type RefEntity,
  type StateMachine,
  type VisualFlow,
  type Workspace,
} from "@everdoc/ir";
import type { ResolvedConfig } from "@everdoc/sdk";
import type { BuiltGraph, FileImport, ResolvedLink } from "./graph.js";

const NOISE = new Set([
  "src", "lib", "contracts", "contract", "schemas", "schema", "utils", "util", "common", "shared", "types", "components", "hooks", "pages", "routes", "api", "core", "internal", "index", "helpers", "helper", "test", "tests", "fixtures", "fixture", "styles", "assets", "ui", "client", "server", "web", "app", "apps", "packages", "package", "state", "store", "features", "feature", "health", "well-known", "desktop", "rpc", "ipc", "method", "operation", "persistence", "migrations", "migration", "config", "settings", "scripts", "tools", "bin", "dist", "build", "v1", "v2", "public", "private", "node_modules", "main", "renderer", "preload", "services", "service", "modules", "module", "src-tauri", "crates", "crate", "docs", "doc", "documentation",
]);

/** Generic action/CRUD verbs: never a domain stem, even when they lead a tool or channel name. */
const VERBS = new Set([
  "get", "list", "create", "update", "delete", "remove", "set", "add", "find", "search", "read", "write", "check", "run", "start", "stop", "open", "close", "fetch", "load", "save", "send", "handle", "on", "is", "has", "can", "should", "use", "to", "from", "with", "by", "for",
  "subscribe", "unsubscribe", "authenticate", "login", "logout", "sign", "verify", "validate", "parse", "format", "render", "emit", "dispatch", "publish", "pull", "push", "sync", "reset", "restore", "clear", "init", "setup", "configure", "register", "resolve", "connect", "disconnect", "ping", "health",
  "ensure", "toggle", "enable", "disable", "apply", "build", "make", "compute", "normalize", "serialize", "deserialize",
]);

/**
 * Boolean/action predicates that describe helpers, not product domains. A compound beginning
 * with one of these words never seeds a standalone feature (`is-custom-theme` is a helper
 * predicate, while `frontend` may still be seeded by independent domain evidence).
 */
const LEADING_PREDICATES = new Set(["is", "has", "can", "should", "get", "set", "restore", "ensure"]);

/** Stems that name implementation plumbing rather than a user-facing product surface. */
const INTERNAL_PLUMBING_STEMS = new Set([
  "infra", "internal", "runtime", "projection", "toolkit", "middleware", "transport", "telemetry", "metrics", "health", "migration", "bootstrap", "lifecycle", "common", "shared", "util", "utils", "helper", "helpers", "core", "base", "kernel", "rpc", "http", "ipc", "ws", "socket", "store", "storage", "cache", "queue", "worker", "logger", "logging", "error", "errors", "schema", "schemas", "types", "protocol", "codec", "bridge", "adapter", "proxy", "policy", "relay", "driver", "registry", "loader", "parser", "renderer", "compiler", "bundler", "fixture", "mock",
]);

const PROTOCOL = new Set<RefEntity["kind"]>(["rpc", "http-route", "ipc-channel", "mcp-tool", "mcp-resource", "mcp-prompt", "route"]);
const VERSIONED = /^v\d+(?:\.\d+)?$/;
const MAX_CLUSTER_PATHS = 250;
export const SHARED_IMPLEMENTATION_FILE = /(?:^|\/)(?:components\/ui|ui\/components|i18n|locales?|translations?|lockfiles?)(?:\/|$)|(?:pnpm-lock\.yaml|package-lock\.json|yarn\.lock|Cargo\.lock)$/i;
const TEST_FILE = /(?:\.test|\.spec)\.[jt]sx?$|(?:^|\/)tests?\//;
const FIXTURE_DIR = /^(?:fixtures?|__fixtures__|testfixtures|testdata|tests?|__tests__)$/i;
const MIGRATION_FILE = /(?:^|\/)migrations?(?:\/|$)/i;
const USAGE_HUB_THRESHOLD = 6;
const IMPORT_HUB_DEGREE = 8;
const SEED_AFFINITY_PATH_CAP = 60;
const SEED_PATH_CAP = 100;
const DIRECT_WEIGHT = 10;
const DIRECTORY_WEIGHT = 12;
const LEXICAL_WEIGHT = 8;
const TABLE_RATIO_STRONG = 0.5;
const TABLE_RATIO_WEAK = 0.25;

export interface FeatureBuildInput {
  config: ResolvedConfig;
  workspaces: readonly Workspace[];
  entities: readonly RefEntity[];
  links: readonly ResolvedLink[];
  imports: readonly FileImport[];
  graph: BuiltGraph;
  flows: readonly Flow[];
  stateMachines: readonly StateMachine[];
  featureFlags?: readonly FeatureFlag[];
  docs: readonly DocPage[];
  files?: readonly string[];
  workspaceOf(path: string): Workspace | undefined;
}

export interface FeatureBuildResult {
  features: Feature[];
  /** Repository path → feature attribution weights used by changelog attribution. */
  files: Map<string, Map<Id, number>>;
}

interface Seed extends FeatureSeed {
  stem: string;
  entity?: Id;
  /** Backing flag for `feature-flag` seeds (internal evidence; never serialized as part of the seed). */
  flag?: FeatureFlag;
  workspace?: Id;
  paths: Set<string>;
  weight: number;
}

function cmp(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function sorted(values: Iterable<string>): string[] {
  return [...new Set(values)].sort(cmp);
}

export function featureSlug(text: string): string {
  const out = text
    .replace(/([a-z0-9])([A-Z])/g, "$1-$2")
    .normalize("NFKD")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return out || "feature";
}

import { singularizeDomainStem } from "@everdoc/sdk";

export { singularizeDomainStem };

function isLeadingPredicate(raw: string, alias: Record<string, string>): boolean {
  let stem = featureSlug(raw).replace(/^-+|-+$/g, "");
  if (stem.length < 3 || NOISE.has(stem) || VERSIONED.test(stem) || VERBS.has(stem)) return false;
  stem = alias[stem] ?? stem;
  stem = singularizeDomainStem(stem);
  stem = alias[stem] ?? stem;
  const leading = stem.split("-", 1)[0] ?? "";
  return LEADING_PREDICATES.has(leading);
}

function stemOf(raw: string, alias: Record<string, string>): string | undefined {
  let stem = featureSlug(raw).replace(/^-+|-+$/g, "");
  if (stem.length < 3 || NOISE.has(stem) || VERSIONED.test(stem) || VERBS.has(stem)) return undefined;
  stem = alias[stem] ?? stem;
  stem = singularizeDomainStem(stem);
  stem = alias[stem] ?? stem;
  const leading = stem.split("-", 1)[0] ?? "";
  return stem.length >= 3 && !NOISE.has(stem) && !VERBS.has(stem) && !LEADING_PREDICATES.has(leading) ? stem : undefined;
}

function titleOf(stem: string): string {
  return stem
    .split(/[-_]+/)
    .filter(Boolean)
    .map((part) => part[0]!.toUpperCase() + part.slice(1))
    .join(" ");
}

function httpStem(path: string): string | undefined {
  for (const part of path.split("/").filter(Boolean)) {
    const clean = featureSlug(part.replace(/^[:$[]+|[\]]+$/g, ""));
    if (!clean || NOISE.has(clean) || VERSIONED.test(clean) || part.startsWith(":") || part.startsWith("$") || part.startsWith("[")) continue;
    return clean;
  }
  return undefined;
}

function routeStem(path: string): string | undefined {
  for (const raw of path.split("/").filter(Boolean)) {
    if (raw.startsWith("(") || raw.startsWith("_") || raw.startsWith(":") || raw.startsWith("$") || raw.startsWith("[")) continue;
    const clean = featureSlug(raw);
    if (clean && !NOISE.has(clean) && !VERBS.has(clean)) return clean;
  }
  return undefined;
}

/**
 * Product stem of a feature-flag key: camel/snake case is normalized, activation decorations
 * (`Enabled`, `Flag`, `Mode`, `Setting`) fall away, and ordinary plural/gerund endings are
 * canonicalized (`boardGroupsEnabled` → `board-group`).
 */
export function normalizeFeatureFlagStem(key: string, alias: Record<string, string> = {}): string | undefined {
  const decorations = new Set(["enable", "enabled", "flag", "mode", "setting", "settings", "beta", "experimental"]);
  const parts = featureSlug(key).split("-").filter(Boolean);
  while (parts.length > 1 && decorations.has(parts[0] as string)) parts.shift();
  while (parts.length > 1 && decorations.has(parts[parts.length - 1] as string)) parts.pop();
  return parts.length > 0 ? stemOf(parts.join("-"), alias) : undefined;
}

/** A maturity-tagged flag is explicit pre-release product evidence worth seeding. */
function productFacingFlag(flag: FeatureFlag): boolean {
  return flag.maturity !== undefined;
}

/**
 * Files that declare or gate at least three distinct flag families are shared control surfaces,
 * not single-feature evidence. Flags whose normalized stem extends another stem in the same
 * file (`feature-flash` under `feature`) belong to one family.
 */
function flagHubPaths(flags: readonly FeatureFlag[] | undefined, alias: Record<string, string>): ReadonlySet<string> {
  const uses = new Map<string, Set<string>>();
  for (const flag of flags ?? []) {
    const family = normalizeFeatureFlagStem(flag.key, alias) ?? featureSlug(flag.key);
    for (const path of [flag.source.path, ...(flag.gates ?? []).map((gate) => gate.path)]) {
      let set = uses.get(path);
      if (!set) uses.set(path, (set = new Set()));
      set.add(family);
    }
  }
  const hubs = new Set<string>();
  for (const [path, stems] of uses) {
    const ordered = [...stems].sort((a, b) => a.length - b.length || cmp(a, b));
    const roots: string[] = [];
    for (const stem of ordered) {
      if (roots.some((root) => stem === root || stem.startsWith(`${root}-`))) continue;
      roots.push(stem);
    }
    if (roots.length >= 3) hubs.add(path);
  }
  return hubs;
}

/** Tokens of a channel/tool/method name in original case: snake, kebab, dot, colon, slash, and camel boundaries. */
function nameTokens(name: string): string[] {
  return name
    .replace(/([a-z0-9])([A-Z])/g, "$1\0$2")
    .split(/[:./_\-\s\x00]+/)
    .filter(Boolean);
}

/**
 * Domain prefix of an IPC channel or MCP tool name. Verb decorations are stripped from both
 * ends (`pull_request_list` → `pull_request`), leading verbs fall away (`get_feature` →
 * `feature`), and the remaining leading non-verb run forms the domain — preserving compound
 * domains like `pull-request` instead of fragmenting into a lone `"Pull"` verb feature.
 * Never a verb itself.
 */
function prefixStem(name: string): string | undefined {
  const tokens = nameTokens(name).map((token) => token.toLowerCase());
  // Noun-first naming (`pull_request_list`) carries the action at the end: once a trailing
  // verb falls away, the leading tokens are a compound domain and stay intact. When nothing
  // trailing was stripped the name is verb-first (`get_feature`), so leading verbs go instead.
  let hadTrailingVerb = false;
  while (tokens.length > 1 && VERBS.has(tokens[tokens.length - 1]!)) {
    tokens.pop();
    hadTrailingVerb = true;
  }
  if (!hadTrailingVerb) while (tokens.length > 0 && VERBS.has(tokens[0]!)) tokens.shift();
  if (tokens.length === 0) return undefined;
  const domain: string[] = [];
  for (const token of tokens) {
    if (VERBS.has(token)) break;
    domain.push(token);
  }
  if (domain.length === 0) return undefined;
  return domain.join("-");
}

/** Domain prefix of an IPC channel: `git:status` / `ipc:git:status` / `git/status` → `git`. */
function ipcStem(channel: string): string | undefined {
  const parts = channel.split(/[:/]+/).filter(Boolean);
  if (parts.length >= 2) {
    for (const part of parts) {
      const clean = featureSlug(part);
      if (!clean || NOISE.has(clean) || VERBS.has(clean) || clean === "ipc") continue;
      return clean;
    }
  }
  return prefixStem(channel);
}

/** Tokens of a tool/channel name with trailing action verbs stripped (`pull_request_list` → `[pull, request]`). */
function coreTokens(name: string): string[] {
  const tokens = nameTokens(name).map((token) => token.toLowerCase());
  while (tokens.length > 1 && VERBS.has(tokens[tokens.length - 1]!)) tokens.pop();
  return tokens;
}

/**
 * Domain stems for a family of sibling tools. When at least two tools share a multi-token
 * leading prefix, that compound is the domain (`pull_request_list`/`pull_request_get` →
 * `pull-request`); anything else falls back to per-name verb-aware extraction.
 */
function siblingStems(names: readonly string[]): Map<string, string> {
  const out = new Map<string, string>();
  const cores = new Map(names.map((name) => [name, coreTokens(name)]));
  const groups = new Map<string, string[]>();
  for (const name of names) {
    const first = cores.get(name)?.[0];
    if (!first) continue;
    const list = groups.get(first) ?? [];
    list.push(name);
    groups.set(first, list);
  }
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    const tokenLists = group.map((name) => cores.get(name)!).sort((a, b) => cmp(a.join("\0"), b.join("\0")));
    const lcp: string[] = [];
    const first = tokenLists[0]!;
    for (let index = 0; index < first.length; index++) {
      if (tokenLists.every((tokens) => tokens[index] === first[index])) lcp.push(first[index]!);
      else break;
    }
    if (lcp.length < 2) continue;
    const stem = lcp.join("-");
    for (const name of group) out.set(name, stem);
  }
  return out;
}

function tableStem(name: string): string | undefined {
  const index = name.indexOf("_");
  return index > 0 ? name.slice(0, index) : undefined;
}

function isTable(entity: RefEntity): boolean {
  return entity.kind === "schema" && (entity.tags?.includes("db-table") ?? false);
}

function isEnvOrConfig(entity: RefEntity): boolean {
  return entity.kind === "env-var" || entity.kind === "config-file";
}

class DSU {
  private parent = new Map<string, string>();
  find(x: string): string {
    const p = this.parent.get(x) ?? x;
    if (p === x) return x;
    const root = this.find(p);
    this.parent.set(x, root);
    return root;
  }
  union(a: string, b: string): void {
    const ra = this.find(a);
    const rb = this.find(b);
    if (ra !== rb) this.parent.set(rb, ra);
  }
}

interface GraphIndex {
  linksByEntity: Map<Id, ResolvedLink[]>;
  importHubPenalty(path: string): number;
  structuralHub(path: string): boolean;
  adjacency: Map<string, Set<string>>;
  rawAdjacency: Map<string, Set<string>>;
  referencedBy: Map<Id, Set<Id>>;
  typeTargetsByEntity: Map<Id, Set<Id>>;
}

/** Link/import/shape indexes plus structural-hub detection shared by seeding and expansion. */
function buildGraphIndex(input: FeatureBuildInput, entitiesById: Map<Id, RefEntity>, alias: Record<string, string>): GraphIndex {
  const linksByEntity = new Map<Id, ResolvedLink[]>();
  for (const link of input.links) {
    const list = linksByEntity.get(link.entity) ?? [];
    list.push(link);
    linksByEntity.set(link.entity, list);
  }

  const importSources = new Map<string, Set<string>>();
  for (const edge of input.imports) {
    let sources = importSources.get(edge.to);
    if (!sources) importSources.set(edge.to, (sources = new Set()));
    sources.add(edge.from);
  }
  const importInDegree = new Map<string, number>();
  for (const [path, sources] of importSources) importInDegree.set(path, sources.size);
  const importHubPenalty = (path: string): number => {
    const degree = importInDegree.get(path) ?? 0;
    return degree > IMPORT_HUB_DEGREE ? 1 / (1 + Math.log(degree / IMPORT_HUB_DEGREE)) : 1;
  };

  /** Domain stem an entity belongs to, used for fan-out diversity measurement. */
  const entityDomainStem = (entity: RefEntity): string | undefined => {
    const raw = entity.kind === "rpc"
      ? entity.namespace ?? prefixStem(entity.method)
      : entity.kind === "http-route"
        ? httpStem(entity.path)
        : entity.kind === "ipc-channel"
          ? ipcStem(entity.channel)
          : entity.kind === "mcp-tool"
            ? prefixStem(entity.name)
          : entity.kind === "route"
            ? routeStem(entity.path)
            : isTable(entity)
              ? tableStem(entity.name)
              : nameTokens(entity.name)[0];
    return raw ? stemOf(raw, alias) : undefined;
  };
  const fileStems = new Map<string, Set<string>>();
  const addFileStem = (path: string, stem: string | undefined) => {
    if (!stem) return;
    let stems = fileStems.get(path);
    if (!stems) fileStems.set(path, (stems = new Set()));
    stems.add(stem);
  };
  for (const link of input.links) {
    const entity = entitiesById.get(link.entity);
    if (!entity) continue;
    addFileStem(link.source.path, entityDomainStem(entity));
  }
  for (const entity of input.entities) addFileStem(entity.source.path, entityDomainStem(entity));
  // Hub suppression is cross-domain fan-out, never a raw definition count: a toolkit file
  // defining many operations of ONE domain is vertical evidence, while a barrel/registry
  // file touching many unrelated domain stems is shared infrastructure. Entity definitions
  // and usages count toward the same diversity budget.
  const structuralHub = (path: string): boolean => (fileStems.get(path)?.size ?? 0) > USAGE_HUB_THRESHOLD;

  const adjacency = new Map<string, Set<string>>();
  const rawAdjacency = new Map<string, Set<string>>();
  const addRaw = (a: string, b: string) => {
    let set = rawAdjacency.get(a);
    if (!set) rawAdjacency.set(a, (set = new Set()));
    set.add(b);
  };
  const connect = (a: string | undefined, b: string | undefined) => {
    if (!a || !b || a === b) return;
    if (SHARED_IMPLEMENTATION_FILE.test(a) || SHARED_IMPLEMENTATION_FILE.test(b)) return;
    addRaw(a, b);
    addRaw(b, a);
    if (structuralHub(a) || structuralHub(b)) return;
    let set = adjacency.get(a);
    if (!set) adjacency.set(a, (set = new Set()));
    set.add(b);
    set = adjacency.get(b);
    if (!set) adjacency.set(b, (set = new Set()));
    set.add(a);
  };
  for (const edge of input.imports) connect(edge.from, edge.to);

  const schemaById = new Map(input.entities.filter((entity) => entity.kind === "schema").map((entity) => [entity.id, entity]));
  const shapeTargets = (shape: import("@everdoc/ir").TypeShape | undefined, out = new Set<Id>()): Set<Id> => {
    if (!shape) return out;
    if (shape.kind === "ref" && shape.target) out.add(shape.target);
    else if (shape.kind === "array") shapeTargets(shape.element, out);
    else if (shape.kind === "tuple") shape.elements.forEach((item) => shapeTargets(item, out));
    else if (shape.kind === "record") {
      shapeTargets(shape.key, out);
      shapeTargets(shape.value, out);
    } else if (shape.kind === "object") {
      shape.fields.forEach((field) => shapeTargets(field.type, out));
      shapeTargets(shape.additional, out);
    } else if (shape.kind === "union" || shape.kind === "intersection") shape.members.forEach((item) => shapeTargets(item, out));
    return out;
  };
  for (const entity of input.entities) {
    // Tables are high-fan-out storage primitives: their reader/writer star is evidence for
    // ownership concentration, but must not become a connectivity bridge between domains.
    if (!isTable(entity)) for (const link of linksByEntity.get(entity.id) ?? []) connect(entity.source.path, link.source.path);
    for (const shape of entityShapes(entity)) {
      for (const target of shapeTargets(shape)) {
        const schema = schemaById.get(target);
        if (schema && schema.id !== entity.id) connect(entity.source.path, schema.source.path);
      }
    }
  }
  const referencedBy = new Map<Id, Set<Id>>();
  const typeTargetsByEntity = new Map<Id, Set<Id>>();
  for (const entity of input.entities) {
    for (const shape of entityShapes(entity)) {
      for (const target of shapeTargets(shape)) {
        let refs = referencedBy.get(target);
        if (!refs) referencedBy.set(target, (refs = new Set()));
        refs.add(entity.id);
        let targets = typeTargetsByEntity.get(entity.id);
        if (!targets) typeTargetsByEntity.set(entity.id, (targets = new Set()));
        targets.add(target);
      }
    }
  }
  return { linksByEntity, importHubPenalty, structuralHub, adjacency, rawAdjacency, referencedBy, typeTargetsByEntity };
}

/** Collects high-signal seeds: protocol namespaces, route prefixes, DB prefixes, and domain directories. */
function collectSeeds(
  input: FeatureBuildInput,
  index: GraphIndex,
  alias: Record<string, string>,
  workspaceById: Map<Id, Workspace>,
  workspaceSlug: (workspace: Workspace | undefined) => string | undefined,
  flagHubs: ReadonlySet<string>,
): { seeds: Seed[]; predicateRejectedEntityIds: Set<Id> } {
  const seeds: Seed[] = [];
  const predicateRejectedEntityIds = new Set<Id>();
  const addSeed = (kind: FeatureSeedKind, raw: string | undefined, source: RefEntity["source"] | undefined, entity?: RefEntity, extraPaths: readonly string[] = [], weight = 2): Seed | undefined => {
    if (!raw) return undefined;
    const stem = stemOf(raw, alias);
    if (!stem) {
      if (entity && isLeadingPredicate(raw, alias)) predicateRejectedEntityIds.add(entity.id);
      return undefined;
    }
    const paths = new Set(extraPaths);
    if (entity) {
      if (!index.structuralHub(entity.source.path)) paths.add(entity.source.path);
      for (const link of index.linksByEntity.get(entity.id) ?? []) if (!index.structuralHub(link.source.path)) paths.add(link.source.path);
    } else if (kind !== "feature-flag" && source && !index.structuralHub(source.path)) paths.add(source.path);
    if (paths.size === 0 && !entity && kind !== "feature-flag") return undefined;
    if (paths.size > SEED_PATH_CAP) {
      const keep = new Set([...paths].sort(cmp).slice(0, SEED_PATH_CAP));
      paths.clear();
      for (const path of keep) paths.add(path);
    }
    const workspace = entity?.workspace ?? (source ? input.workspaceOf(source.path)?.id : undefined);
    const seed: Seed = { kind, value: raw, stem, ...(source ? { source } : {}), ...(entity ? { entity: entity.id } : {}), ...(workspace ? { workspace } : {}), paths, weight };
    seeds.push(seed);
    return seed;
  };

  // Product-facing flags are first-class seeds before clustering: a maturity-tagged or
  // labeled runtime switch is user-facing evidence even when its implementation is buried in
  // a large shared subsystem. Gate paths carry ownership evidence; the declaration path is a
  // last-resort anchor for declared-but-ungated flags.
  for (const flag of [...(input.featureFlags ?? [])].sort((a, b) => cmp(a.id, b.id))) {
    if (!productFacingFlag(flag)) continue;
    const stem = normalizeFeatureFlagStem(flag.key, alias);
    if (!stem) continue;
    const gatePaths = sorted((flag.gates ?? []).map((gate) => gate.path).filter((path) => !index.structuralHub(path) && !flagHubs.has(path)));
    const declarationFallback = (gatePaths.length === 0 || !index.structuralHub(flag.source.path)) && !flagHubs.has(flag.source.path) ? [flag.source.path] : [];
    const seed = addSeed("feature-flag", stem, flag.source, undefined, sorted([...gatePaths, ...declarationFallback]), 4);
    if (!seed) continue;
    seed.value = flag.key;
    seed.flag = flag;
    seed.workspace ??= flag.workspace;
  }

  const mcpPrefixes = new Map<string, RefEntity[]>();
  const mcpTools: RefEntity[] = [];
  for (const entity of input.entities) {
    if (entity.kind === "rpc") addSeed("rpc-namespace", entity.namespace ?? prefixStem(entity.method), entity.source, entity, [], 5);
    else if (entity.kind === "http-route") addSeed("http-prefix", httpStem(entity.path), entity.source, entity, [], 4);
    else if (entity.kind === "ipc-channel") addSeed("ipc-prefix", ipcStem(entity.channel), entity.source, entity, [], 4);
    else if (entity.kind === "route") addSeed("route-prefix", routeStem(entity.path), entity.source, entity, [], 3);
    else if (entity.kind === "mcp-tool") {
      mcpTools.push(entity);
    } else if (entity.kind === "config-file") {
      const base = entity.path.split("/").pop()?.replace(/\.[^.]+$/, "");
      addSeed("config", base, entity.source, entity, [], 1);
    }
  }
  const grouped = siblingStems(mcpTools.map((entity) => entity.name).sort(cmp));
  for (const entity of mcpTools) {
    const prefix = grouped.get(entity.name) ?? prefixStem(entity.name);
    if (!prefix) continue;
    const list = mcpPrefixes.get(prefix) ?? [];
    list.push(entity);
    mcpPrefixes.set(prefix, list);
  }
  for (const [prefix, list] of [...mcpPrefixes].sort(([a], [b]) => cmp(a, b))) {
    if (list.length < 2) continue;
    for (const entity of list) addSeed("mcp-prefix", prefix, entity.source, entity, [], 4);
  }

  // DB table prefix clusters: at least two tables sharing `<stem>_*`.
  const tablePrefixes = new Map<string, RefEntity[]>();
  for (const entity of input.entities.filter(isTable)) {
    const prefix = tableStem(entity.name);
    if (!prefix) continue;
    const list = tablePrefixes.get(prefix) ?? [];
    list.push(entity);
    tablePrefixes.set(prefix, list);
  }
  const commonTableStem = (names: readonly string[]): string | undefined => {
    const tokenized = names.map((name) => name.split("_").filter(Boolean));
    const first = tokenized[0] ?? [];
    let length = first.length;
    for (const tokens of tokenized.slice(1)) {
      let index = 0;
      while (index < length && tokens[index] === first[index]) index++;
      length = index;
    }
    if (length === 0) return undefined;
    while (length > 1 && /^(table|tables|data|store|storage)$/.test(first[length - 1] ?? "")) length--;
    return first.slice(0, length).join("-");
  };
  for (const [prefix, list] of [...tablePrefixes].sort(([a], [b]) => cmp(a, b))) {
    if (list.length < 2) continue;
    const stem = commonTableStem(list.map((entity) => entity.name).sort(cmp)) ?? prefix;
    for (const entity of list) addSeed("db-prefix", stem, entity.source, entity, [], 4);
  }

  // Domain directory evidence. One seed per workspace so disconnected homonyms stay separable.
  interface DirEvidence { paths: Set<string>; workspaces: Set<Id>; protocol: boolean; structural: boolean }
  const dirs = new Map<string, Map<Id, DirEvidence>>();
  const addDirPath = (path: string, workspace: Id | undefined, protocol: boolean, structural: boolean) => {
    if (!workspace) return;
    // Fixture/test trees never seed features: their folder names (issue numbers, snapshot
    // scenarios) are test data, not product domains.
    if (path.split("/").some((part) => FIXTURE_DIR.test(part))) return;
    const parts = path.split("/").slice(0, -1).filter((part) => part && !part.includes(".") && !part.startsWith("(") && !part.startsWith("_"));
    for (const part of parts) {
      const stem = stemOf(part, alias);
      if (!stem || stem === workspaceSlug(workspaceById.get(workspace))) continue;
      let byWorkspace = dirs.get(stem);
      if (!byWorkspace) dirs.set(stem, (byWorkspace = new Map()));
      let evidence = byWorkspace.get(workspace);
      if (!evidence) byWorkspace.set(workspace, (evidence = { paths: new Set(), workspaces: new Set(), protocol: false, structural: false }));
      if (!index.structuralHub(path)) evidence.paths.add(path);
      evidence.workspaces.add(workspace);
      evidence.protocol ||= protocol;
      evidence.structural ||= structural;
    }
  };
  for (const entity of input.entities) {
    const protocol = PROTOCOL.has(entity.kind) || isTable(entity);
    addDirPath(entity.source.path, entity.workspace ?? input.workspaceOf(entity.source.path)?.id, protocol, isTable(entity));
    for (const link of index.linksByEntity.get(entity.id) ?? []) addDirPath(link.source.path, link.workspace ?? input.workspaceOf(link.source.path)?.id, protocol, link.role === "read" || link.role === "write");
  }
  for (const machine of input.stateMachines) addDirPath(machine.source.path, machine.workspace ?? input.workspaceOf(machine.source.path)?.id, false, true);
  for (const [stem, byWorkspace] of [...dirs].sort(([a], [b]) => cmp(a, b))) {
    const all = [...byWorkspace.values()];
    const workspaceCount = new Set(all.flatMap((evidence) => [...evidence.workspaces])).size;
    const strong = all.some((evidence) => evidence.protocol || evidence.structural);
    if (workspaceCount < 2 && !strong) continue;
    for (const [workspace, evidence] of [...byWorkspace].sort(([a], [b]) => cmp(a, b))) {
      const first = [...evidence.paths].sort(cmp)[0];
      if (first) seeds.push({ kind: "directory", value: stem, stem, workspace, paths: evidence.paths, weight: workspaceCount >= 2 ? 3 : 2, source: { path: first } });
    }
  }

  seeds.sort((a, b) =>
    cmp(a.stem, b.stem) ||
    cmp(a.kind, b.kind) ||
    cmp(a.value, b.value) ||
    cmp(a.source?.path ?? "", b.source?.path ?? "") ||
    cmp([...a.paths].sort(cmp).join("\0"), [...b.paths].sort(cmp).join("\0")),
  );
  return { seeds, predicateRejectedEntityIds };
}

/** Union-find clustering of seeds by stem equality, graph affinity, and guarded prefix aliases. */
function clusterSeeds(
  seeds: Seed[],
  index: GraphIndex,
  workspaceRelated: (a: Id | undefined, b: Id | undefined) => boolean,
  flagHubs: ReadonlySet<string>,
): number[][] {
  const moduleNeutralAffinityKeys = (seed: Seed, cache: WeakMap<Seed, Set<string>>): Set<string> => {
    let keys = cache.get(seed);
    if (keys) return keys;
    keys = new Set<string>();
    for (const path of [...seed.paths].sort(cmp).slice(0, SEED_AFFINITY_PATH_CAP)) {
      keys.add(`p:${path}`);
      for (const neighbor of index.adjacency.get(path) ?? []) keys.add(`p:${neighbor}`);
    }
    if (seed.entity) for (const target of index.typeTargetsByEntity.get(seed.entity) ?? []) keys.add(`t:${target}`);
    cache.set(seed, keys);
    return keys;
  };
  const affinityCache = new WeakMap<Seed, Set<string>>();
  const affinityKeys = (seed: Seed) => moduleNeutralAffinityKeys(seed, affinityCache);
  const seedAffinity = (a: Seed, b: Seed): boolean => {
    const aa = affinityKeys(a);
    const bb = affinityKeys(b);
    const [small, large] = aa.size <= bb.size ? [aa, bb] : [bb, aa];
    for (const key of small) if (large.has(key)) return true;
    return false;
  };

  const dsu = new DSU();
  const byStem = new Map<string, number[]>();
  seeds.forEach((seed, index_) => {
    const list = byStem.get(seed.stem) ?? [];
    list.push(index_);
    byStem.set(seed.stem, list);
  });

  // A flag whose runtime gates are concentrated in an existing vertical surface belongs to
  // that surface even when its key uses a different product name. Ownership evidence is
  // deliberately strict: exact gate/seed path overlaps dominate, adjacency is only supporting
  // evidence, and an ambiguous tie leaves the flag seed isolated rather than leaking it onto
  // an unrelated feature.
  interface FlagOwnership { exact: number; near: number; ratio: number }
  const ownershipEvidence = (flagSeed: Seed, target: Seed): FlagOwnership | undefined => {
    const flag = flagSeed.flag;
    if (!flag || target.kind === "feature-flag" || target.kind === "directory" || target.kind === "config") return undefined;
    const gates = sorted((flag.gates ?? []).map((gate) => gate.path).filter((path) => !index.structuralHub(path) && !flagHubs.has(path)));
    if (gates.length === 0) return undefined;
    let exact = 0;
    let adjacent = 0;
    for (const gate of gates) {
      if (target.paths.has(gate)) {
        exact++;
        continue;
      }
      if ([...(index.adjacency.get(gate) ?? [])].some((neighbor) => target.paths.has(neighbor))) adjacent++;
    }
    const near = exact + adjacent;
    const ratio = near / gates.length;
    if (exact > 0 && ratio >= 0.6) return { exact, near, ratio };
    return undefined;
  };
  const ownershipRank = (a: FlagOwnership, b: FlagOwnership): number => b.exact - a.exact || b.near - a.near || b.ratio - a.ratio;
  for (const [flagIndex, flagSeed] of seeds.entries()) {
    if (flagSeed.kind !== "feature-flag") continue;
    const candidates = new Map<string, FlagOwnership>();
    seeds.forEach((target, targetIndex) => {
      if (targetIndex === flagIndex || target.stem === flagSeed.stem) return;
      const evidence = ownershipEvidence(flagSeed, target);
      if (!evidence) return;
      const existing = candidates.get(target.stem);
      if (!existing || ownershipRank(evidence, existing) < 0) candidates.set(target.stem, evidence);
    });
    const ranked = [...candidates.entries()].sort((a, b) => ownershipRank(a[1], b[1]) || cmp(a[0], b[0]));
    const best = ranked[0];
    const second = ranked[1]?.[1];
    if (!best) continue;
    const clear = second === undefined || best[1].exact > second.exact || best[1].near >= Math.max(2, second.near * 2);
    if (!clear) continue;
    for (const targetIndex of byStem.get(best[0]) ?? []) dsu.union(String(flagIndex), String(targetIndex));
  }

  for (const list of byStem.values()) {
    for (let i = 0; i < list.length; i++) {
      for (let j = i + 1; j < list.length; j++) {
        const a = seeds[list[i]!]!;
        const b = seeds[list[j]!]!;
        const sameWsNonDirectory = a.kind !== "directory" && b.kind !== "directory" && a.workspace !== undefined && a.workspace === b.workspace;
        if (sameWsNonDirectory || workspaceRelated(a.workspace, b.workspace) || seedAffinity(a, b)) dsu.union(String(list[i]), String(list[j]));
      }
    }
  }
  // A same-stem protocol seed and a nearby directory seed name the same vertical slice.
  for (const list of byStem.values()) {
    for (let i = 0; i < list.length; i++) {
      for (let j = i + 1; j < list.length; j++) {
        const a = seeds[list[i]!]!;
        const b = seeds[list[j]!]!;
        if ((a.kind === "directory" || b.kind === "directory") && (workspaceRelated(a.workspace, b.workspace) || seedAffinity(a, b))) dsu.union(String(list[i]), String(list[j]));
      }
    }
  }

  // Exact flag/product stem ownership is strong evidence, but only when it is unambiguous.
  // If disconnected same-stem homonyms remain in separate components, attaching the global flag
  // to all of them would leak it onto unrelated features; in that case the seed stays isolated.
  const strongSeed = new Set<FeatureSeedKind>(["rpc-namespace", "http-prefix", "ipc-prefix", "mcp-prefix", "db-prefix", "feature-flag"]);
  for (const list of byStem.values()) {
    const flagIndexes = list.filter((seedIndex) => seeds[seedIndex]!.kind === "feature-flag");
    if (flagIndexes.length === 0) continue;
    const groups = new Map<string, number[]>();
    for (const seedIndex of list) {
      if (seeds[seedIndex]!.kind === "feature-flag") continue;
      const root = dsu.find(String(seedIndex));
      const group = groups.get(root) ?? [];
      group.push(seedIndex);
      groups.set(root, group);
    }
    if (groups.size === 0) continue;
    const strongGroups = [...groups.values()].filter((group) => group.some((seedIndex) => strongSeed.has(seeds[seedIndex]!.kind)));
    const owner = strongGroups.length === 1 ? strongGroups[0] : groups.size === 1 ? [...groups.values()][0] : undefined;
    if (!owner) continue;
    for (const flagIndex of flagIndexes) dsu.union(String(flagIndex), String(owner[0]));
  }

  const initialComponents = new Map<string, number[]>();
  seeds.forEach((_, seedIndex) => {
    const root = dsu.find(String(seedIndex));
    const list = initialComponents.get(root) ?? [];
    list.push(seedIndex);
    initialComponents.set(root, list);
  });
  const componentStrong = new Map([...initialComponents].map(([root, list]) => [root, list.some((seedIndex) => strongSeed.has(seeds[seedIndex]!.kind))]));
  const componentWorkspaces = new Map([...initialComponents].map(([root, list]) => [root, new Set(list.map((seedIndex) => seeds[seedIndex]!.workspace).filter((id): id is Id => id !== undefined))]));
  const componentsWorkspaceRelated = (left: string, right: string): boolean => {
    for (const a of componentWorkspaces.get(left) ?? []) for (const b of componentWorkspaces.get(right) ?? []) if (workspaceRelated(a, b)) return true;
    return false;
  };
  const hubAffinityCount = (left: readonly number[], right: readonly number[]): number => {
    const hubsFor = (list: readonly number[]): Set<string> => {
      const hubs = new Set<string>();
      for (const seedIndex of list) for (const path of seeds[seedIndex]!.paths) for (const neighbor of index.rawAdjacency.get(path) ?? []) if (index.structuralHub(neighbor)) hubs.add(neighbor);
      return hubs;
    };
    const leftHubs = hubsFor(left);
    const rightHubs = hubsFor(right);
    let count = 0;
    for (const hub of leftHubs) if (rightHubs.has(hub)) count++;
    return count;
  };
  const affinityCount = (left: readonly number[], right: readonly number[]): number => {
    let count = 0;
    for (const a of left) for (const b of right) if (seedAffinity(seeds[a]!, seeds[b]!)) count++;
    return count;
  };
  // Conservative cross-stem aliasing. A weak directory/route-only component is attached
  // only when one protocol-bearing component is the clear graph neighbor; related strong
  // stems additionally need a hyphenated prefix relation and independent graph evidence.
  for (const [root, list] of [...initialComponents.entries()].sort(([a], [b]) => cmp(a, b))) {
    if ((componentStrong.get(root) ?? false) || !list.every((seedIndex) => seeds[seedIndex]!.kind === "directory" || seeds[seedIndex]!.kind === "route-prefix" || seeds[seedIndex]!.kind === "config")) continue;
    const weakStem = seeds[list[0]!]!.stem;
    const prefixTargets = new Map<string, number>();
    for (const [targetRoot, target] of initialComponents) {
      if (targetRoot === root || !(componentStrong.get(targetRoot) ?? false)) continue;
      const targetStem = seeds[target[0]!]!.stem;
      const short = weakStem.length <= targetStem.length ? weakStem : targetStem;
      const long = short === weakStem ? targetStem : weakStem;
      if (short.length < 4 || !long.startsWith(`${short}-`)) continue;
      const graphEvidence = affinityCount(list, target) + hubAffinityCount(list, target);
      if (graphEvidence > 0) prefixTargets.set(targetRoot, graphEvidence * 2 + (componentsWorkspaceRelated(root, targetRoot) ? 1 : 0));
    }
    const unambiguousPrefix = [...prefixTargets.entries()].sort((a, b) => b[1] - a[1] || cmp(a[0], b[0]));
    if (unambiguousPrefix.length === 1 || ((unambiguousPrefix[0]?.[1] ?? 0) > (unambiguousPrefix[1]?.[1] ?? 0) * 2)) {
      const target = initialComponents.get(unambiguousPrefix[0]![0])?.[0];
      if (target !== undefined) {
        dsu.union(String(list[0]), String(target));
        continue;
      }
    }
    const scores = new Map<string, number>();
    for (const [targetRoot, target] of initialComponents) {
      if (targetRoot === root || !(componentStrong.get(targetRoot) ?? false)) continue;
      const count = affinityCount(list, target);
      if (count > 0) scores.set(targetRoot, count);
    }
    const ranked = [...scores.entries()].sort((a, b) => b[1] - a[1] || cmp(a[0], b[0]));
    const best = ranked[0];
    const second = ranked[1]?.[1] ?? 0;
    if (best && best[1] >= 2 && best[1] > second * 2) {
      const target = initialComponents.get(best[0])?.[0];
      if (target !== undefined) dsu.union(String(list[0]), String(target));
    }
  }
  const strongRoots = [...initialComponents.entries()].filter(([root]) => componentStrong.get(root) ?? false).sort(([a], [b]) => cmp(a, b));
  for (let i = 0; i < strongRoots.length; i++) {
    for (let j = i + 1; j < strongRoots.length; j++) {
      const [, left] = strongRoots[i]!;
      const [, right] = strongRoots[j]!;
      const leftStem = seeds[left[0]!]!.stem;
      const rightStem = seeds[right[0]!]!.stem;
      const short = leftStem.length <= rightStem.length ? leftStem : rightStem;
      const long = short === leftStem ? rightStem : leftStem;
      if (short.length < 4 || !long.startsWith(`${short}-`)) continue;
      if (affinityCount(left, right) >= 1 || hubAffinityCount(left, right) >= 1) dsu.union(String(left[0]), String(right[0]));
    }
  }

  const components = new Map<string, number[]>();
  seeds.forEach((_, seedIndex) => {
    const root = dsu.find(String(seedIndex));
    const list = components.get(root) ?? [];
    list.push(seedIndex);
    components.set(root, list);
  });
  return [...components.values()];
}

interface ClusterAssembly {
  seedIndexes: number[];
  stem: string;
  seedKey: string;
  entityIds: Set<Id>;
  flowIds: Set<Id>;
  machineIds: Set<Id>;
  machinePaths: Set<string>;
  workspaces: Set<Id>;
  modules: Set<Id>;
  docs: Id[];
  tableIds: Id[];
  protocolCount: number;
  entityCount: number;
  score: number;
  expandedPaths: Set<string>;
  clusterPaths: Set<string>;
  domainDirectories: Set<string>;
  clusterStems: Set<string>;
  passes: boolean;
}

/** Everything computed for one seed component before slug assignment and attribution. */
function assembleCluster(component: number[], seeds: Seed[], alias: Record<string, string>): ClusterAssembly {
  const clusterSeeds = component.map((seedIndex) => seeds[seedIndex]!).sort((a, b) => cmp(a.kind, b.kind) || cmp(a.value, b.value));
  const maxSeedWeight = Math.max(...clusterSeeds.map((seed) => seed.weight));
  const stemWeights = new Map<string, number>();
  for (const seed of clusterSeeds.filter((seed) => seed.weight === maxSeedWeight)) stemWeights.set(seed.stem, (stemWeights.get(seed.stem) ?? 0) + seed.weight);
  const stem = [...stemWeights.entries()].sort((a, b) => b[1] - a[1] || cmp(a[0], b[0]))[0]![0];
  const clusterPaths = new Set<string>();
  for (const seed of clusterSeeds) for (const path of seed.paths) if (clusterPaths.size < MAX_CLUSTER_PATHS) clusterPaths.add(path);
  const clusterStems = new Set(clusterSeeds.map((seed) => seed.stem));
  const domainDirectories = new Set<string>();
  for (const path of clusterPaths) {
    const parts = path.split("/");
    for (let partIndex = 0; partIndex < parts.length - 1; partIndex++) {
      const partStem = stemOf(parts[partIndex] ?? "", alias);
      if (partStem && clusterStems.has(partStem)) domainDirectories.add(`${parts.slice(0, partIndex + 1).join("/")}/`);
    }
  }

  const entityIds = new Set<Id>();
  for (const seed of clusterSeeds) if (seed.entity) entityIds.add(seed.entity);

  return {
    seedIndexes: component,
    stem,
    seedKey: clusterSeeds.map((seed) => `${seed.kind}:${seed.value}:${seed.source?.path ?? ""}`).sort(cmp).join("\0"),
    entityIds,
    flowIds: new Set(),
    machineIds: new Set(),
    machinePaths: new Set(),
    workspaces: new Set(),
    modules: new Set(),
    docs: [],
    tableIds: [],
    protocolCount: 0,
    entityCount: 0,
    score: 0,
    expandedPaths: new Set(clusterPaths),
    clusterPaths,
    domainDirectories,
    clusterStems,
    passes: false,
  };
}

interface ExpansionIndex {
  exactPathClusters: Map<string, Set<number>>;
  neighborPathClusters: Map<string, Set<number>>;
}

/** Access concentration for tables/env/config: ownership must be near the feature, not global. */
function concentratedAccess(entity: RefEntity, links: readonly ResolvedLink[], clusterPaths: Set<string>, domainDirectories: ReadonlySet<string>): boolean {
  const accessLinks = links.filter((link) => (link.role === "define" || link.role === "read" || link.role === "write") && !TEST_FILE.test(link.source.path) && !(isTable(entity) && MIGRATION_FILE.test(link.source.path)));
  const accessPaths = new Set(accessLinks.map((link) => link.source.path));
  const nearAccessPaths = new Set([...accessPaths].filter((path) => clusterPaths.has(path) || [...domainDirectories].some((directory) => path.startsWith(directory))));
  const ratio = accessPaths.size === 0 ? 0 : nearAccessPaths.size / accessPaths.size;
  return nearAccessPaths.size > 0 && (ratio >= TABLE_RATIO_STRONG || (nearAccessPaths.size >= 2 && ratio >= TABLE_RATIO_WEAK));
}

/**
 * Expands seed components into full entity membership: path/index-driven attachment,
 * fixed-point type-reference expansion, and ubiquitous-schema exclusion. Mutates the
 * per-cluster entity id sets in place and returns the entity → clusters index.
 */
function expandClusterEntities(
  input: FeatureBuildInput,
  index: GraphIndex,
  assemblies: readonly ClusterAssembly[],
  seeds: readonly Seed[],
  entitiesById: Map<Id, RefEntity>,
  seededEntityIds: ReadonlySet<Id>,
  predicateRejectedEntityIds: ReadonlySet<Id>,
  expansion: ExpansionIndex,
): Array<Set<Id>> {
  const clusterPathsOf = assemblies.map((assembly) => assembly.clusterPaths);
  const entityClusters = new Map<Id, Set<number>>();
  const attach = (entity: RefEntity, cluster: number) => {
    entityIdsOf[cluster]!.add(entity.id);
    let set = entityClusters.get(entity.id);
    if (!set) entityClusters.set(entity.id, (set = new Set()));
    set.add(cluster);
  };
  const entityIdsOf = assemblies.map((assembly) => new Set<Id>(assembly.entityIds));
  assemblies.forEach((_, cluster) => {
    for (const id of entityIdsOf[cluster]!) {
      let set = entityClusters.get(id);
      if (!set) entityClusters.set(id, (set = new Set()));
      set.add(cluster);
    }
  });

  for (const entity of input.entities) {
    const links = index.linksByEntity.get(entity.id) ?? [];
    const paths = [entity.source.path, ...links.map((link) => link.source.path)].filter((path) => !index.structuralHub(path));
    const candidates = new Set<number>();
    for (const path of paths) {
      for (const cluster of expansion.exactPathClusters.get(path) ?? []) candidates.add(cluster);
      for (const cluster of expansion.neighborPathClusters.get(path) ?? []) candidates.add(cluster);
    }
    for (const cluster of [...candidates].sort((a, b) => a - b)) {
      if (entityIdsOf[cluster]!.has(entity.id)) continue;
      const independentlySeeded = seededEntityIds.has(entity.id);
      const clusteredSeed = assemblies[cluster]!.seedIndexes.some((seedIndex) => seeds[seedIndex]!.entity === entity.id);
      // A foreign protocol/route surface needs co-location with feature evidence (for
      // example a route file calling the feature RPC). Import-only proximity is too weak:
      // implementation services often import across domain boundaries. Entities whose own
      // seed was dropped by the leading-predicate filter keep the same strict co-location
      // guard so helper channels (e.g. `get-client-settings`) never bleed into neighbors.
      const foreignSeed = (independentlySeeded || predicateRejectedEntityIds.has(entity.id)) && !clusteredSeed;
      let attached = foreignSeed ? paths.some((path) => clusterPathsOf[cluster]!.has(path)) : paths.some((path) => clusterPathsOf[cluster]!.has(path) || expansion.neighborPathClusters.get(path)?.has(cluster));
      if (isTable(entity) || isEnvOrConfig(entity)) attached = concentratedAccess(entity, links, clusterPathsOf[cluster]!, assemblies[cluster]!.domainDirectories);
      if (attached) attach(entity, cluster);
    }
  }
  // Type-shape references: schemas referenced by an attached entity join the same feature.
  // Each round stages additions from the previous round's frozen membership (level-synchronous
  // BFS), so expansion is strictly independent of entity name/enumeration order at every depth.
  const TYPE_EXPANSION_DEPTH = 3;
  for (let round = 0; round < TYPE_EXPANSION_DEPTH; round++) {
    const additions: Array<[RefEntity, number]> = [];
    for (const entity of input.entities) {
      const referrers = index.referencedBy.get(entity.id);
      if (!referrers) continue;
      const targetClusters = new Set<number>();
      for (const referrer of referrers) {
        for (const cluster of entityClusters.get(referrer) ?? []) targetClusters.add(cluster);
      }
      for (const cluster of [...targetClusters].sort((a, b) => a - b)) {
        if (entityIdsOf[cluster]!.has(entity.id)) continue;
        if (isTable(entity) || isEnvOrConfig(entity)) {
          if (concentratedAccess(entity, index.linksByEntity.get(entity.id) ?? [], clusterPathsOf[cluster]!, assemblies[cluster]!.domainDirectories)) {
            additions.push([entity, cluster]);
          }
        } else {
          additions.push([entity, cluster]);
        }
      }
    }
    if (additions.length === 0) break;
    for (const [entity, cluster] of additions) attach(entity, cluster);
  }
  // Ubiquitous utility schemas (shared primitive wrappers referenced across >= 5 features)
  // are infrastructure, not vertical surface: exclude them with a fixed floor independent of
  // unrelated cluster counts.
  const UBIQUITOUS_MIN_CLUSTERS = 5;
  const schemaClusterCount = new Map<Id, number>();
  for (const [id, clusters] of entityClusters) {
    const entity = entitiesById.get(id);
    if (!entity || entity.kind !== "schema" || isTable(entity)) continue;
    schemaClusterCount.set(id, clusters.size);
  }
  for (const [id, count] of schemaClusterCount) {
    if (count < UBIQUITOUS_MIN_CLUSTERS) continue;
    for (const cluster of entityClusters.get(id) ?? []) entityIdsOf[cluster]!.delete(id);
    entityClusters.delete(id);
  }
  return entityIdsOf;
}

/** True when normalized tokens contain the stem as a contiguous phrase. */
export function containsTokenPhrase(tokens: readonly string[], stem: string): boolean {
  const wanted = stem.split("-").filter(Boolean);
  if (wanted.length === 0) return false;
  for (let start = 0; start + wanted.length <= tokens.length; start++) {
    if (wanted.every((token, index) => singularizeDomainStem(tokens[start + index] ?? "") === token)) return true;
  }
  return false;
}

/** True when `text` contains the flag stem as a contiguous normalized token phrase. */
function containsStemPhrase(text: string, stem: string): boolean {
  const tokens = nameTokens(text).map((token) => featureSlug(token)).filter(Boolean);
  return containsTokenPhrase(tokens, stem) || singularizeDomainStem(featureSlug(text)) === stem;
}

/**
 * Attaches lexically exact multi-token flag matches to flag-seeded clusters. Unlike generic
 * path expansion this can recover a first-class product feature whose schema and tools live in
 * a large shared subsystem: the lexical phrase must match exactly, and the entity must be
 * connected to the flag's runtime gates (directly or within two import/reference hops) or to
 * one of their workspaces. The lexical requirement is what keeps this rescue narrow.
 */
function attachFlagSeedEntities(
  input: FeatureBuildInput,
  index: GraphIndex,
  assemblies: readonly ClusterAssembly[],
  seeds: readonly Seed[],
  entityIdsOf: Array<Set<Id>>,
  flagHubs: ReadonlySet<string>,
): void {
  const rescued = new Map<number, Map<Id, string>>();
  assemblies.forEach((assembly, cluster) => {
    const flagSeeds = assembly.seedIndexes.map((seedIndex) => seeds[seedIndex]!).filter((seed) => seed.kind === "feature-flag" && seed.flag !== undefined);
    for (const seed of flagSeeds) {
      const flag = seed.flag as FeatureFlag;
      const stemParts = seed.stem.split("-").filter(Boolean);
      if (stemParts.length < 2) continue;
      const anchors = new Set([flag.source.path, ...(flag.gates ?? []).map((gate) => gate.path)].filter((path) => !flagHubs.has(path)));
      const connectedPaths = new Set(anchors);
      let frontier = [...anchors];
      for (let depth = 0; depth < 2 && frontier.length > 0; depth++) {
        const next = new Set<string>();
        for (const path of frontier) {
          for (const neighbor of [...(index.adjacency.get(path) ?? []), ...(index.rawAdjacency.get(path) ?? [])]) {
            if (connectedPaths.has(neighbor)) continue;
            connectedPaths.add(neighbor);
            next.add(neighbor);
          }
        }
        frontier = [...next];
      }
      const flagWorkspaces = new Set<Id>();
      if (flag.workspace) flagWorkspaces.add(flag.workspace);
      for (const path of [flag.source.path, ...(flag.gates ?? []).map((gate) => gate.path)]) {
        const workspace = input.workspaceOf(path)?.id;
        if (workspace) flagWorkspaces.add(workspace);
      }
      for (const entity of input.entities) {
        const surfaces = [entity.name];
        if (entity.kind === "rpc") surfaces.push(entity.method);
        else if (entity.kind === "http-route" || entity.kind === "route") surfaces.push(entity.path);
        else if (entity.kind === "ipc-channel") surfaces.push(entity.channel);
        if (!surfaces.some((surface) => containsStemPhrase(surface, seed.stem))) continue;
        const paths = [entity.source.path, ...(index.linksByEntity.get(entity.id) ?? []).map((link) => link.source.path)];
        const connected = paths.some((path) => connectedPaths.has(path));
        const sameWorkspace = (entity.workspace !== undefined && flagWorkspaces.has(entity.workspace)) || paths.some((path) => {
          const workspace = input.workspaceOf(path)?.id;
          return workspace !== undefined && flagWorkspaces.has(workspace);
        });
        if (connected || sameWorkspace) {
          entityIdsOf[cluster]!.add(entity.id);
          let matches = rescued.get(cluster);
          if (!matches) rescued.set(cluster, (matches = new Map()));
          matches.set(entity.id, seed.stem);
        }
      }
    }
  });
  // A precisely rescued multi-token entity is stronger evidence than the coarse directory or
  // subsystem expansion that may have swallowed it. Keep shared-type overlap elsewhere intact,
  // but remove these exact lexical matches from clusters with no matching flag seed.
  for (const [owner, matches] of rescued) {
    entityIdsOf.forEach((entityIds, cluster) => {
      if (cluster === owner) return;
      const flagStems = new Set(assemblies[cluster]!.seedIndexes.map((seedIndex) => seeds[seedIndex]!).filter((seed) => seed.kind === "feature-flag").map((seed) => seed.stem));
      for (const [id, stem] of matches) {
        if (!flagStems.has(stem)) entityIds.delete(id);
      }
    });
  }
}

function pluralPhrase(count: number, singular: string, plural?: string): string {
  const pluralized = plural ?? (/[^aeiou]y$/.test(singular) ? `${singular.slice(0, -1)}ies` : `${singular}s`);
  return `${count} ${count === 1 ? singular : pluralized}`;
}

function sentenceList(items: readonly string[]): string {
  if (items.length <= 1) return items.join("");
  if (items.length === 2) return `${items[0]} and ${items[1]}`;
  return `${items.slice(0, -1).join(", ")}, and ${items[items.length - 1]}`;
}

/** Normalizes a literal source description into one clean sentence without changing its facts. */
function cleanLiteralSentence(text: string | undefined): string | undefined {
  if (!text) return undefined;
  let out = text.replace(/\s+/g, " ").replace(/\s@[a-zA-Z][^\n]*/g, "").trim();
  if (out === "") return undefined;
  out = out.replace(/:([.!?])$/, "$1");
  if (/^[a-z]+$/.test(out.split(" ", 1)[0] ?? "")) out = out.charAt(0).toUpperCase() + out.slice(1);
  if (!/[.!?]$/.test(out)) out += ".";
  return out;
}

/** Human label usable as a concise product title, preserved in source casing. */
function labelTitle(label: string | undefined): string | undefined {
  if (!label) return undefined;
  const cleaned = label.replace(/\s+/g, " ").trim();
  if (cleaned === "" || cleaned.length > 48 || cleaned.split(" ").length > 6 || /[.!?]/.test(cleaned)) return undefined;
  return cleaned.charAt(0).toUpperCase() + cleaned.slice(1);
}

function compareFlags(a: FeatureFlag, b: FeatureFlag): number {
  return cmp(a.key, b.key) || cmp(a.id, b.id);
}

/** Deterministic primary flag: exact stem ownership first, then key order. */
function primaryFlag(flags: readonly FeatureFlag[], stem: string, slug: string): FeatureFlag | undefined {
  const ordered = [...flags].sort(compareFlags);
  return ordered.find((flag) => {
    const flagStem = normalizeFeatureFlagStem(flag.key);
    return flagStem === stem || flagStem === slug;
  }) ?? ordered[0];
}

interface FeatureSummaryFacts {
  workspaceCount: number;
  moduleCount: number;
  entityCount: number;
  entities: readonly RefEntity[];
  flags: readonly FeatureFlag[];
  tableCount: number;
  stateMachines: readonly StateMachine[];
  flowCount: number;
  visuals?: readonly FeatureVisualRef[];
}

/** Factual human-first feature summary, preferring literal source descriptions over structure. */
function humanFeatureSummary(facts: FeatureSummaryFacts): string {
  for (const flag of [...facts.flags].sort(compareFlags)) {
    const sentence = cleanLiteralSentence(flag.description);
    if (sentence) return sentence;
  }
  const countKind = (kind: RefEntity["kind"]) => facts.entities.filter((entity) => entity.kind === kind).length;
  const facets: string[] = [];
  const add = (count: number, singular: string, plural?: string) => {
    if (count > 0) facets.push(pluralPhrase(count, singular, plural));
  };
  add(countKind("rpc"), "RPC action");
  add(countKind("http-route"), "HTTP route");
  add(countKind("ipc-channel"), "IPC channel");
  add(countKind("mcp-tool"), "MCP tool");
  add(countKind("mcp-resource"), "MCP resource");
  add(countKind("mcp-prompt"), "MCP prompt");
  add(countKind("cli-command"), "CLI command");
  add(countKind("route"), "UI route");
  add(facts.tableCount, "database table");
  if (facts.stateMachines.length === 1) {
    const stateCount = facts.stateMachines[0]!.states.length;
    facets.push(`a ${pluralPhrase(stateCount, "state")} lifecycle`.replace(/^a 1 state/, "a 1-state").replace(/^a (\d+) states/, "a $1-state"));
  } else {
    add(facts.stateMachines.length, "state machine");
  }
  add(facts.flowCount, "traced flow");

  const spans = facts.workspaceCount > 0 ? `Spans ${pluralPhrase(facts.workspaceCount, "workspace")}` : "Spans implementation structure";
  if (facets.length > 0) return `${spans} with ${sentenceList(facets)}.`;
  if (facts.moduleCount > 0) return `${spans} across ${pluralPhrase(facts.moduleCount, "module")}.`;
  return `${spans} with ${pluralPhrase(facts.entityCount, "entity")}.`;
}

/** True when a stem consists solely of implementation-plumbing vocabulary. */
function plumbingStem(stem: string): boolean {
  const parts = stem.split("-").filter(Boolean);
  return INTERNAL_PLUMBING_STEMS.has(stem) || (parts.length > 0 && parts.every((part) => INTERNAL_PLUMBING_STEMS.has(part)));
}

interface FeatureTierFacts {
  stem: string;
  slug: string;
  entities: readonly RefEntity[];
  flags: readonly FeatureFlag[];
  directVisual: boolean;
}

/** Deterministic user-facing/internal classification from statically evidenced surface only. */
function classifyFeatureTier(facts: FeatureTierFacts): FeatureTier {
  const generic = plumbingStem(facts.stem) || plumbingStem(facts.slug);
  const maturitySeeded = facts.flags.some((flag) => flag.maturity !== undefined);
  const realRoute = facts.entities.some((entity) => entity.kind === "route" && entity.layout !== true);
  if (generic && !maturitySeeded && !realRoute) return "internal";
  if (facts.flags.some((flag) => flag.maturity !== undefined || flag.label !== undefined || flag.kind === "setting" || flag.kind === "sdk")) return "product";
  if (realRoute) return "product";
  if (facts.directVisual) return "product";
  if (!generic && facts.entities.some((entity) => entity.kind === "cli-command")) return "product";
  const nonIpcProtocol = facts.entities.filter((entity) => entity.kind === "rpc" || entity.kind === "http-route" || entity.kind === "mcp-tool" || entity.kind === "mcp-resource" || entity.kind === "mcp-prompt").length;
  const ipcOperations = facts.entities.filter((entity) => entity.kind === "ipc-channel").length;
  const leadingToken = facts.stem.split("-", 1)[0] ?? "";
  if (!generic && nonIpcProtocol >= 2) return "product";
  if (!generic && nonIpcProtocol + ipcOperations >= 2 && !(nonIpcProtocol === 0 && VERBS.has(leadingToken))) return "product";
  return "internal";
}

/** Builds deterministic vertical feature clusters from graph-anchored high-signal seeds. */
export function buildFeatures(input: FeatureBuildInput): FeatureBuildResult {
  const alias = input.config.features.alias;
  const entitiesById = new Map(input.entities.map((entity) => [entity.id, entity]));
  const workspaceById = new Map(input.workspaces.map((workspace) => [workspace.id, workspace]));
  const workspaceSlug = (workspace: Workspace | undefined): string | undefined => {
    if (!workspace) return undefined;
    const leaf = workspace.path === "." ? workspace.name.replace(/^@[^/]+\//, "") : workspace.path.split("/").pop();
    return leaf ? featureSlug(leaf) : undefined;
  };
  const workspaceRelated = (a: Id | undefined, b: Id | undefined): boolean => {
    if (!a || !b) return false;
    if (a === b) return true;
    const aa = workspaceById.get(a);
    const bb = workspaceById.get(b);
    return (aa?.dependencies.includes(b) ?? false) || (bb?.dependencies.includes(a) ?? false);
  };
  const index = buildGraphIndex(input, entitiesById, alias);
  const flagHubs = flagHubPaths(input.featureFlags, alias);
  const { seeds, predicateRejectedEntityIds } = collectSeeds(input, index, alias, workspaceById, workspaceSlug, flagHubs);
  const components = clusterSeeds(seeds, index, workspaceRelated, flagHubs);
  const seededEntityIds = new Set(seeds.map((seed) => seed.entity).filter((id): id is Id => id !== undefined));
  const moduleOf = (path: string) => input.graph.moduleNodeOf(path);

  const nearAssemblyPath = (assembly: ClusterAssembly, path: string): boolean => {
    if (SHARED_IMPLEMENTATION_FILE.test(path)) return false;
    if (assembly.clusterPaths.has(path)) return true;
    for (const directory of assembly.domainDirectories) if (path.startsWith(directory)) return true;
    return false;
  };
  const concentratedFlagGates = (flag: FeatureFlag, assembly: ClusterAssembly): boolean => {
    const paths = new Set((flag.gates ?? []).map((gate) => gate.path).filter((path) => !flagHubs.has(path)));
    if (paths.size === 0) return false;
    let near = 0;
    for (const path of paths) if (nearAssemblyPath(assembly, path) && !index.structuralHub(path)) near++;
    const ratio = near / paths.size;
    return near > 0 && ratio >= 0.6;
  };
  const flagPathConnection = (flag: FeatureFlag, assembly: ClusterAssembly): boolean => {
    const paths = [flag.source.path, ...(flag.gates ?? []).map((gate) => gate.path)].filter((path) => !flagHubs.has(path));
    for (const path of paths) {
      if (nearAssemblyPath(assembly, path)) return true;
      for (const neighbor of index.adjacency.get(path) ?? []) {
        if (assembly.clusterPaths.has(neighbor)) return true;
      }
    }
    return false;
  };
  const normalizedFlagStem = (key: string): string | undefined => normalizeFeatureFlagStem(key, alias);
  const flagsFor = (assembly: ClusterAssembly, slug: string): Id[] => {
    const stem = assembly.stem;
    const seededKeys = new Set(assembly.seedIndexes.map((seedIndex) => seeds[seedIndex]!).filter((seed) => seed.kind === "feature-flag").map((seed) => seed.value));
    return sorted((input.featureFlags ?? []).filter((flag) => {
      if (seededKeys.has(flag.key)) return true;
      const flagStem = normalizedFlagStem(flag.key);
      if (flagStem !== undefined && flagStem !== stem && byStem.has(flagStem)) return false;
      if (concentratedFlagGates(flag, assembly)) return true;
      return flagStem !== undefined && (flagStem === stem || flagStem === slug) && flagPathConnection(flag, assembly);
    }).map((flag) => flag.id));
  };

  // --- Pass 1: assemble clusters and invert cluster paths for indexed expansion (no O(C×E) scan).
  const assemblies: ClusterAssembly[] = [];
  for (const component of components) {
    assemblies.push(assembleCluster(component, seeds, alias));
  }
  const clusterPathsOf = assemblies.map((assembly) => assembly.clusterPaths);
  const exactPathClusters = new Map<string, Set<number>>();
  const neighborPathClusters = new Map<string, Set<number>>();
  const addIndex = (map: Map<string, Set<number>>, path: string, cluster: number) => {
    let set = map.get(path);
    if (!set) map.set(path, (set = new Set()));
    set.add(cluster);
  };
  assemblies.forEach((_, cluster) => {
    for (const path of clusterPathsOf[cluster]!) {
      addIndex(exactPathClusters, path, cluster);
      for (const neighbor of index.adjacency.get(path) ?? []) addIndex(neighborPathClusters, neighbor, cluster);
    }
  });

  // --- Pass 2: per-entity expansion driven by the inverted indexes, then the narrow lexical
  // rescue for product-facing flags whose implementation hides inside a shared subsystem.
  const entityIdsOf = expandClusterEntities(input, index, assemblies, seeds, entitiesById, seededEntityIds, predicateRejectedEntityIds, { exactPathClusters, neighborPathClusters });
  attachFlagSeedEntities(input, index, assemblies, seeds, entityIdsOf, flagHubs);
  // --- Pass 3: per-cluster rollup of flows, machines, workspaces, score.
  const results: ClusterAssembly[] = [];
  assemblies.forEach((assembly, cluster) => {
    const entityIds = entityIdsOf[cluster]!;
    assembly.entityIds = entityIds;
    for (const flow of input.flows) {
      if ((flow.trigger.entity && entityIds.has(flow.trigger.entity)) || flow.steps.some((step) => step.entity !== undefined && entityIds.has(step.entity))) assembly.flowIds.add(flow.id);
    }
    const clusterSeeds = assembly.seedIndexes.map((seedIndex) => seeds[seedIndex]!);
    const seedWorkspaces = new Set(clusterSeeds.map((seed) => seed.workspace).filter((id): id is Id => id !== undefined));
    const stem = assembly.stem;
    const nearClusterPath = (path: string): boolean => clusterPathsOf[cluster]!.has(path) || (neighborPathClusters.get(path)?.has(cluster) ?? false);
    for (const machine of input.stateMachines) {
      const fileStem = stemOf(machine.source.path.split("/").pop()?.replace(/\.[^.]+$/, "") ?? "", alias);
      const nameStem = featureSlug(machine.name.replace(/(?:StateMachine|State|Status|Phase|Mode)$/u, ""));
      const lexical = (fileStem === stem || nameStem === stem || nameStem.startsWith(`${stem}-`)) && (machine.workspace === undefined || seedWorkspaces.size === 0 || seedWorkspaces.has(machine.workspace) || [...seedWorkspaces].some((id) => workspaceRelated(id, machine.workspace)));
      if (nearClusterPath(machine.source.path) || lexical) {
        assembly.machineIds.add(machine.id);
        assembly.machinePaths.add(machine.source.path);
      }
    }
    const expandedPaths = new Set(clusterPathsOf[cluster]);
    for (const id of entityIds) {
      const entity = entitiesById.get(id);
      if (!entity) continue;
      expandedPaths.add(entity.source.path);
      for (const link of index.linksByEntity.get(id) ?? []) expandedPaths.add(link.source.path);
    }
    for (const path of assembly.machinePaths) expandedPaths.add(path);
    assembly.expandedPaths = expandedPaths;

    for (const path of expandedPaths) {
      const moduleId = moduleOf(path);
      if (moduleId) assembly.modules.add(moduleId);
      const workspace = input.workspaceOf(path)?.id;
      if (workspace) assembly.workspaces.add(workspace);
    }
    for (const id of entityIds) {
      const workspace = entitiesById.get(id)?.workspace;
      if (workspace) assembly.workspaces.add(workspace);
    }
    for (const id of assembly.machineIds) {
      const machine = input.stateMachines.find((candidate) => candidate.id === id);
      if (machine?.workspace) assembly.workspaces.add(machine.workspace);
    }
    for (const ws of seedWorkspaces) assembly.workspaces.add(ws);

    const kinds = new Set([...entityIds].map((id) => entitiesById.get(id)?.kind).filter((kind): kind is RefEntity["kind"] => kind !== undefined));
    assembly.protocolCount = [...entityIds].filter((id) => {
      const entity = entitiesById.get(id);
      return entity && PROTOCOL.has(entity.kind);
    }).length;
    assembly.tableIds = sorted([...entityIds].filter((id) => {
      const entity = entitiesById.get(id);
      return entity && isTable(entity);
    }));
    assembly.entityCount = entityIds.size;
    const flagSeeded = clusterSeeds.some((seed) => seed.kind === "feature-flag");
    assembly.passes = flagSeeded || (assembly.entityCount >= 2 && kinds.size >= 2) || (assembly.protocolCount >= 1 && (assembly.tableIds.length + assembly.machineIds.size + assembly.flowIds.size > 0 || [...entityIds].some((id) => (index.linksByEntity.get(id) ?? []).some((link) => link.role === "handle" || link.role === "read" || link.role === "write")))) || (assembly.workspaces.size >= 2 && assembly.entityCount >= 2);
    if (!assembly.passes) return;
    assembly.docs = sorted(input.docs.filter((page) => page.mentions.some((mention) => entityIds.has(mention.entity))).map((page) => page.id));
    const workspaceFactor = Math.min(8, assembly.workspaces.size * 2);
    assembly.score = Math.round((assembly.protocolCount * 5 + assembly.tableIds.length * 3 + assembly.machineIds.size * 4 + assembly.flowIds.size * 2 + workspaceFactor + Math.min(10, assembly.entityCount)) * 100) / 100;
    results.push(assembly);
  });

  // --- Pass 4: content-ranked deterministic slug assignment. Competing homonym clusters are
  // ranked by structural content (never array indexes), so unrelated additions never flip IDs.
  const byStem = new Map<string, ClusterAssembly[]>();
  for (const assembly of results) {
    const list = byStem.get(assembly.stem) ?? [];
    list.push(assembly);
    byStem.set(assembly.stem, list);
  }
  const workspaceLeaf = (id: Id): string => input.workspaces.find((workspace) => workspace.id === id)?.path.split("/").pop() ?? id.replace(/^workspace:/, "");
  const rankCompare = (a: ClusterAssembly, b: ClusterAssembly): number =>
    b.score - a.score ||
    b.protocolCount - a.protocolCount ||
    b.workspaces.size - a.workspaces.size ||
    cmp(a.seedKey, b.seedKey) ||
    cmp(sorted(a.workspaces).map(workspaceLeaf).join(","), sorted(b.workspaces).map(workspaceLeaf).join(","));
  const usedSlugs = new Set<string>();
  const slugOf = new Map<ClusterAssembly, string>();
  for (const stem of [...byStem.keys()].sort(cmp)) {
    const group = byStem.get(stem)!.sort(rankCompare);
    group.forEach((assembly, rank) => {
      let slug = featureSlug(stem);
      if (rank > 0 || usedSlugs.has(slug)) {
        const disambiguators = sorted([...assembly.workspaces].map(workspaceLeaf));
        slug = featureSlug(`${stem}-${disambiguators[0] ?? "cluster"}`);
        let n = 2;
        while (usedSlugs.has(slug)) slug = featureSlug(`${stem}-${disambiguators[0] ?? "cluster"}-${n++}`);
      }
      usedSlugs.add(slug);
      slugOf.set(assembly, slug);
    });
  }

  // --- Pass 5: emit features and indexed file attribution.
  const exclude = input.config.features.exclude;
  const features: Feature[] = [];
  const emitted: Array<{ assembly: ClusterAssembly; feature: Feature }> = [];
  for (const assembly of [...results].sort((a, b) => cmp(a.stem, b.stem) || cmp(a.seedKey, b.seedKey))) {
    const slug = slugOf.get(assembly)!;
    if (exclude.includes(assembly.stem) || exclude.includes(slug)) continue;
    const clusterSeeds = assembly.seedIndexes.map((seedIndex) => seeds[seedIndex]!).sort((a, b) => cmp(a.kind, b.kind) || cmp(a.value, b.value));
    const titleBase = titleOf(assembly.stem);
    const stemSlug = featureSlug(assembly.stem);
    const structuralTitle = slug.startsWith(`${stemSlug}-`) && slug !== stemSlug ? `${titleBase} (${titleOf(slug.slice(stemSlug.length + 1))})` : titleBase;
    const seedOutMap = new Map<string, FeatureSeed>();
    for (const seed of clusterSeeds) {
      const out: FeatureSeed = { kind: seed.kind, value: seed.value, ...(seed.source ? { source: seed.source } : {}) };
      const key = `${seed.kind}\0${seed.value}\0${seed.source?.path ?? ""}`;
      if (!seedOutMap.has(key)) seedOutMap.set(key, out);
    }
    const seedsOut = [...seedOutMap.values()].sort((a, b) => cmp(a.kind, b.kind) || cmp(a.value, b.value) || cmp(a.source?.path ?? "", b.source?.path ?? ""));
    const entityList = sorted(assembly.entityIds);
    const attachedFlags = flagsFor(assembly, slug);
    const flagById = new Map((input.featureFlags ?? []).map((flag) => [flag.id, flag]));
    const machineById = new Map(input.stateMachines.map((machine) => [machine.id, machine]));
    const featureEntities = entityList.map((id) => entitiesById.get(id)).filter((entity): entity is RefEntity => entity !== undefined);
    const featureFlags = attachedFlags.map((id) => flagById.get(id)).filter((flag): flag is FeatureFlag => flag !== undefined);
    const featureMachines = sorted(assembly.machineIds).map((id) => machineById.get(id)).filter((machine): machine is StateMachine => machine !== undefined);
    const seededFlagKeys = new Set(clusterSeeds.filter((seed) => seed.kind === "feature-flag").map((seed) => seed.value));
    const owningFlags = featureFlags.filter((flag) => seededFlagKeys.has(flag.key) || normalizeFeatureFlagStem(flag.key, alias) === assembly.stem || normalizeFeatureFlagStem(flag.key, alias) === slug);
    const primary = primaryFlag(owningFlags, assembly.stem, slug);
    const title = labelTitle(primary?.label) ?? structuralTitle;
    const summary = humanFeatureSummary({
      workspaceCount: assembly.workspaces.size,
      moduleCount: assembly.modules.size,
      entityCount: assembly.entityCount,
      entities: featureEntities,
      flags: owningFlags,
      tableCount: assembly.tableIds.length,
      stateMachines: featureMachines,
      flowCount: assembly.flowIds.size,
    });
    const tier = classifyFeatureTier({ stem: assembly.stem, slug, entities: featureEntities, flags: featureFlags, directVisual: false });
    const feature: Feature = {
      id: makeEntityId("feature", slug),
      slug,
      title,
      summary,
      seeds: seedsOut,
      workspaces: sorted(assembly.workspaces),
      modules: sorted(assembly.modules),
      entities: entityList,
      flows: sorted(assembly.flowIds),
      ...(attachedFlags.length > 0 ? { flags: attachedFlags } : {}),
      tier,
      ...(assembly.tableIds.length > 0 ? { tables: assembly.tableIds } : {}),
      ...(assembly.machineIds.size > 0 ? { stateMachines: sorted(assembly.machineIds) } : {}),
      ...(assembly.docs.length > 0 ? { docs: assembly.docs } : {}),
      score: assembly.score,
    };
    features.push(feature);
    emitted.push({ assembly, feature });
  }

  const files = new Map<string, Map<Id, number>>();
  const attributeFile = (path: string, featureId: Id, value: number) => {
    if (SHARED_IMPLEMENTATION_FILE.test(path)) return;
    let attribution = files.get(path);
    if (!attribution) files.set(path, (attribution = new Map()));
    attribution.set(featureId, Math.max(attribution.get(featureId) ?? 0, value));
  };
  for (const { assembly, feature } of emitted) {
    for (const path of assembly.expandedPaths) {
      const hubPenalty = index.structuralHub(path) ? 0.2 : 1;
      attributeFile(path, feature.id, DIRECT_WEIGHT * hubPenalty * index.importHubPenalty(path));
    }
  }
  // Indexed directory/lexical attribution: one pass over tracked files, walking each file's
  // own ancestor prefixes and stem chain instead of scanning every cluster — O(files × depth).
  const directoryIndex = new Map<string, number[]>();
  const stemIndex = new Map<string, number[]>();
  emitted.forEach(({ assembly }, cluster) => {
    for (const directory of assembly.domainDirectories) {
      const list = directoryIndex.get(directory) ?? [];
      if (!list.includes(cluster)) list.push(cluster);
      directoryIndex.set(directory, list);
    }
    for (const stem of assembly.clusterStems) {
      const list = stemIndex.get(stem) ?? [];
      if (!list.includes(cluster)) list.push(cluster);
      stemIndex.set(stem, list);
    }
  });
  for (const path of input.files ?? []) {
    const parts = path.split("/");
    const directoryHits = new Set<number>();
    for (let depth = 1; depth < parts.length; depth++) {
      for (const cluster of directoryIndex.get(`${parts.slice(0, depth).join("/")}/`) ?? []) directoryHits.add(cluster);
    }
    const baseStem = stemOf(path.split("/").pop()?.replace(/\.[^.]+$/, "") ?? "", alias);
    const lexicalHits = new Set<number>();
    if (baseStem !== undefined) {
      const segments = baseStem.split("-");
      for (let length = 1; length <= segments.length; length++) {
        for (const cluster of stemIndex.get(segments.slice(0, length).join("-")) ?? []) lexicalHits.add(cluster);
      }
      for (const cluster of stemIndex.get(baseStem) ?? []) lexicalHits.add(cluster);
    }
    const hubPenalty = index.structuralHub(path) ? 0.2 : 1;
    const penalty = hubPenalty * index.importHubPenalty(path);
    for (const cluster of directoryHits) {
      const { feature } = emitted[cluster]!;
      attributeFile(path, feature.id, DIRECTORY_WEIGHT * penalty);
    }
    for (const cluster of lexicalHits) {
      if (directoryHits.has(cluster)) continue;
      const { assembly, feature } = emitted[cluster]!;
      const workspace = input.workspaceOf(path)?.id;
      const workspaceMatch = workspace === undefined || assembly.workspaces.size === 0 || assembly.workspaces.has(workspace) || [...assembly.workspaces].some((id) => workspaceRelated(id, workspace));
      if (workspaceMatch) attributeFile(path, feature.id, LEXICAL_WEIGHT * penalty);
    }
  }

  features.sort((a, b) => (b.score ?? 0) - (a.score ?? 0) || cmp(a.slug, b.slug));
  return { features, files };
}

function normalizeVisualRoute(route: string): string {
  const withoutQuery = route.split(/[?#]/, 1)[0] ?? route;
  const parts = withoutQuery
    .split("/")
    .filter(Boolean)
    .map((part) => (part.startsWith(":") || part.startsWith("$") || (part.startsWith("[") && part.endsWith("]")) ? "*" : part));
  return `/${parts.join("/")}`.replace(/\/+$/, "") || "/";
}

function visualStem(text: string): string {
  return singularizeDomainStem(featureSlug(text));
}

export interface LinkFeatureVisualsInput {
  features: readonly Feature[];
  visualFlows: readonly VisualFlow[];
  entities: readonly RefEntity[];
  featureFlags?: readonly FeatureFlag[];
  stateMachines?: readonly StateMachine[];
}

/**
 * Deterministically links walkthrough screens to features. Direct UI-route matches outrank
 * exact slug/label-stem matches; a labs/beta screen is only a fallback for maturity-flagged
 * features and never by itself proves a product tier.
 */
export function linkFeatureVisuals(input: LinkFeatureVisualsInput): Feature[] {
  const entitiesById = new Map(input.entities.map((entity) => [entity.id, entity]));
  const flagsById = new Map((input.featureFlags ?? []).map((flag) => [flag.id, flag]));
  const machinesById = new Map((input.stateMachines ?? []).map((machine) => [machine.id, machine]));
  return input.features.map((feature) => {
    const featureEntities = feature.entities.map((id) => entitiesById.get(id)).filter((entity): entity is RefEntity => entity !== undefined);
    const featureFlags = (feature.flags ?? []).map((id) => flagsById.get(id)).filter((flag): flag is FeatureFlag => flag !== undefined);
    const routePaths = featureEntities.filter((entity): entity is Extract<RefEntity, { kind: "route" }> => entity.kind === "route" && entity.layout !== true).map((entity) => entity.path);
    const seededFlagKeys = new Set(feature.seeds.filter((seed) => seed.kind === "feature-flag").map((seed) => seed.value));
    const owningFlags = featureFlags.filter((flag) => seededFlagKeys.has(flag.key) || normalizeFeatureFlagStem(flag.key) === feature.slug);
    const labelStems = new Set(owningFlags.flatMap((flag) => flag.label ? [visualStem(flag.label)] : []));
    interface Match { strength: number; flowId: string; stepId: string; title: string; description?: string; route?: string }
    const matches: Match[] = [];
    for (const flow of input.visualFlows) {
      for (const step of flow.steps) {
        if (step.route !== undefined && normalizeVisualRoute(step.route) === "/") continue;
        let strength = 0;
        if (step.route) {
          const visualRoute = normalizeVisualRoute(step.route);
          for (const route of routePaths) {
            const featureRoute = normalizeVisualRoute(route);
            if (featureRoute === "/") continue;
            if (visualRoute === featureRoute) strength = Math.max(strength, 3);
          }
        }
        const stepStems = new Set([visualStem(step.id), visualStem(step.title)]);
        if ([...stepStems].some((stem) => stem === feature.slug || labelStems.has(stem))) strength = Math.max(strength, 2);
        if (strength > 0) {
          matches.push({
            strength,
            flowId: flow.id,
            stepId: step.id,
            title: step.title,
            ...(step.caption ? { description: step.caption } : {}),
            ...(step.route ? { route: step.route } : {}),
          });
        }
      }
    }
    if (matches.length === 0 && featureFlags.some((flag) => flag.maturity !== undefined)) {
      const fallback = input.visualFlows.flatMap((flow) => flow.steps.flatMap((step) => {
        if (!step.route) return [];
        const route = normalizeVisualRoute(step.route);
        return ["labs", "beta", "experimental"].includes(route.split("/").filter(Boolean).at(-1) ?? "") || ["labs", "beta", "experimental"].includes(step.id) ? [{ strength: 1, flowId: flow.id, stepId: step.id, title: step.title, ...(step.caption ? { description: step.caption } : {}), route: step.route }] : [];
      }));
      matches.push(...fallback);
    }
    matches.sort((a, b) => b.strength - a.strength || cmp(a.flowId, b.flowId) || cmp(a.stepId, b.stepId));
    const seen = new Set<string>();
    const visuals: FeatureVisualRef[] = [];
    for (const match of matches) {
      const key = `${match.flowId}\0${match.stepId}`;
      if (seen.has(key) || visuals.length >= 4) continue;
      seen.add(key);
      visuals.push({ flowId: match.flowId, stepId: match.stepId, title: match.title, ...(match.description ? { description: match.description } : {}), ...(match.route ? { route: match.route } : {}) });
    }
    const directVisual = matches.some((match) => match.strength >= 2);
    const next: Feature = { ...feature };
    if (directVisual && feature.tier !== "product" && !plumbingStem(feature.slug)) next.tier = "product";
    if (visuals.length > 0) next.visuals = visuals;
    else delete next.visuals;
    return next;
  });
}
