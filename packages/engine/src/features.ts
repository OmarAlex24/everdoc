import {
  entityShapes,
  makeEntityId,
  type DocPage,
  type Feature,
  type FeatureSeed,
  type FeatureSeedKind,
  type Flow,
  type Id,
  type RefEntity,
  type StateMachine,
  type Workspace,
} from "@everdoc/ir";
import type { ResolvedConfig } from "@everdoc/sdk";
import type { BuiltGraph, FileImport, ResolvedLink } from "./graph.js";

const NOISE = new Set([
  "src", "lib", "contracts", "contract", "schemas", "schema", "utils", "util", "common", "shared", "types", "components", "hooks", "pages", "routes", "api", "core", "internal", "index", "helpers", "helper", "test", "tests", "fixtures", "fixture", "styles", "assets", "ui", "client", "server", "web", "app", "apps", "packages", "package", "state", "store", "features", "feature", "health", "well-known", "desktop", "rpc", "ipc", "method", "operation", "persistence", "migrations", "migration", "config", "settings", "scripts", "tools", "bin", "dist", "build", "v1", "v2", "public", "private", "node_modules", "main", "renderer", "preload", "services", "service", "modules", "module", "src-tauri", "crates", "crate", "docs", "doc", "documentation",
]);
const PROTOCOL = new Set<RefEntity["kind"]>(["rpc", "http-route", "ipc-channel", "mcp-tool", "mcp-resource", "mcp-prompt", "route"]);
const VERSIONED = /^v\d+(?:\.\d+)?$/;
const MAX_CLUSTER_PATHS = 250;
const SHARED_IMPLEMENTATION_FILE = /(?:^|\/)(?:components\/ui|ui\/components|i18n|locales?|translations?|lockfiles?)(?:\/|$)|(?:pnpm-lock\.yaml|package-lock\.json|yarn\.lock|Cargo\.lock)$/i;

export interface FeatureBuildInput {
  config: ResolvedConfig;
  workspaces: readonly Workspace[];
  entities: readonly RefEntity[];
  links: readonly ResolvedLink[];
  imports: readonly FileImport[];
  graph: BuiltGraph;
  flows: readonly Flow[];
  stateMachines: readonly StateMachine[];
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

function stemOf(raw: string, alias: Record<string, string>): string | undefined {
  let stem = featureSlug(raw).replace(/^-+|-+$/g, "");
  if (stem.length < 3 || NOISE.has(stem) || VERSIONED.test(stem)) return undefined;
  stem = alias[stem] ?? stem;
  if (stem.endsWith("ies") && stem.length > 4) stem = `${stem.slice(0, -3)}y`;
  else if (stem.endsWith("s") && !stem.endsWith("ss") && stem.length > 3) stem = stem.slice(0, -1);
  stem = alias[stem] ?? stem;
  return stem.length >= 3 && !NOISE.has(stem) ? stem : undefined;
}

function titleOf(stem: string): string {
  return stem
    .split(/[-_]+/)
    .filter(Boolean)
    .map((part) => part[0]!.toUpperCase() + part.slice(1))
    .join(" ");
}

function cleanSegments(path: string): string[] {
  return path.split("/").filter((part) => part && !part.includes(".") && !part.startsWith("(") && !part.startsWith("_"));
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
    if (clean && !NOISE.has(clean)) return clean;
  }
  return undefined;
}

function prefixStem(name: string): string | undefined {
  const match = /^([A-Za-z][A-Za-z0-9_-]*)[:./_-]/.exec(name);
  return match?.[1];
}

function tableStem(name: string): string | undefined {
  const index = name.indexOf("_");
  return index > 0 ? name.slice(0, index) : undefined;
}

function isTable(entity: RefEntity): boolean {
  return entity.kind === "schema" && (entity.tags?.includes("db-table") ?? false);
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
  const linksByEntity = new Map<Id, ResolvedLink[]>();
  for (const link of input.links) {
    const list = linksByEntity.get(link.entity) ?? [];
    list.push(link);
    linksByEntity.set(link.entity, list);
  }

  const importInDegree = new Map<string, number>();
  const importSources = new Map<string, Set<string>>();
  for (const edge of input.imports) {
    let sources = importSources.get(edge.to);
    if (!sources) importSources.set(edge.to, (sources = new Set()));
    sources.add(edge.from);
  }
  for (const [path, sources] of importSources) importInDegree.set(path, sources.size);
  const importHubPenalty = (path: string): number => {
    const degree = importInDegree.get(path) ?? 0;
    return degree > 8 ? 1 / (1 + Math.log(degree / 8)) : 1;
  };

  // Direct strong path adjacency: file imports plus star edges between an entity definition
  // and its handler/caller/reader/writer sites. Type references connect contracts and schemas.
  const definitionCounts = new Map<string, number>();
  for (const entity of input.entities) definitionCounts.set(entity.source.path, (definitionCounts.get(entity.source.path) ?? 0) + 1);
  const usageStems = new Map<string, Set<string>>();
  for (const link of input.links) {
    const entity = entitiesById.get(link.entity);
    if (!entity) continue;
    const raw = entity.kind === "rpc"
      ? entity.namespace ?? prefixStem(entity.method)
      : entity.kind === "http-route"
        ? httpStem(entity.path)
        : entity.kind === "ipc-channel" || entity.kind === "mcp-tool"
          ? prefixStem(entity.kind === "ipc-channel" ? entity.channel : entity.name)
          : entity.kind === "route"
            ? routeStem(entity.path)
            : isTable(entity)
              ? tableStem(entity.name)
              : undefined;
    const stem = raw ? stemOf(raw, alias) : undefined;
    if (!stem) continue;
    let stems = usageStems.get(link.source.path);
    if (!stems) usageStems.set(link.source.path, (stems = new Set()));
    stems.add(stem);
  }
  // Files defining many reference entities, or linking many unrelated domain stems, are
  // contract barrels/transport registries rather than vertical implementation evidence.
  const definitionHub = (path: string): boolean => (definitionCounts.get(path) ?? 0) > 8;
  const usageHub = (path: string): boolean => (usageStems.get(path)?.size ?? 0) > 6;
  const structuralHub = (path: string): boolean => definitionHub(path) || usageHub(path);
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
  const moduleOf = (path: string) => input.graph.moduleNodeOf(path);
  const near = (a: string, b: string): boolean => a === b || (adjacency.get(a)?.has(b) ?? false);
  const affinityCache = new WeakMap<Seed, Set<string>>();
  const affinityKeys = (seed: Seed): Set<string> => {
    let keys = affinityCache.get(seed);
    if (keys) return keys;
    keys = new Set<string>();
    for (const path of [...seed.paths].sort(cmp).slice(0, 60)) {
      keys.add(`p:${path}`);
      for (const neighbor of adjacency.get(path) ?? []) keys.add(`p:${neighbor}`);
    }
    if (seed.entity) for (const target of typeTargetsByEntity.get(seed.entity) ?? []) keys.add(`t:${target}`);
    affinityCache.set(seed, keys);
    return keys;
  };
  const seedAffinity = (a: Seed, b: Seed): boolean => {
    const aa = affinityKeys(a);
    const bb = affinityKeys(b);
    const [small, large] = aa.size <= bb.size ? [aa, bb] : [bb, aa];
    for (const key of small) if (large.has(key)) return true;
    return false;
  };

  const seeds: Seed[] = [];
  const addSeed = (kind: FeatureSeedKind, raw: string | undefined, source: RefEntity["source"] | undefined, entity?: RefEntity, extraPaths: readonly string[] = [], weight = 2) => {
    if (!raw) return;
    const stem = stemOf(raw, alias);
    if (!stem) return;
    const paths = new Set(extraPaths);
    if (entity) {
      if (!structuralHub(entity.source.path)) paths.add(entity.source.path);
      for (const link of linksByEntity.get(entity.id) ?? []) if (!structuralHub(link.source.path)) paths.add(link.source.path);
    } else if (source && !structuralHub(source.path)) paths.add(source.path);
    if (paths.size === 0 && !entity) return;
    if (paths.size > 100) {
      const keep = new Set([...paths].sort(cmp).slice(0, 100));
      paths.clear();
      for (const path of keep) paths.add(path);
    }
    seeds.push({ kind, value: raw, stem, ...(source ? { source } : {}), ...(entity ? { entity: entity.id } : {}), ...(entity?.workspace ?? (source ? input.workspaceOf(source.path)?.id : undefined) ? { workspace: (entity?.workspace ?? input.workspaceOf((source as NonNullable<typeof source>).path)?.id) as Id } : {}), paths, weight });
  };

  // Protocol seeds.
  const mcpPrefixes = new Map<string, RefEntity[]>();
  for (const entity of input.entities) {
    if (entity.kind === "rpc") addSeed("rpc-namespace", entity.namespace ?? prefixStem(entity.method), entity.source, entity, [], 5);
    else if (entity.kind === "http-route") addSeed("http-prefix", httpStem(entity.path), entity.source, entity, [], 4);
    else if (entity.kind === "ipc-channel") addSeed("ipc-prefix", prefixStem(entity.channel), entity.source, entity, [], 4);
    else if (entity.kind === "route") addSeed("route-prefix", routeStem(entity.path), entity.source, entity, [], 3);
    else if (entity.kind === "mcp-tool") {
      const prefix = prefixStem(entity.name);
      if (prefix) {
        const list = mcpPrefixes.get(prefix) ?? [];
        list.push(entity);
        mcpPrefixes.set(prefix, list);
      }
    } else if (entity.kind === "config-file") {
      const base = entity.path.split("/").pop()?.replace(/\.[^.]+$/, "");
      addSeed("config", base, entity.source, entity, [], 1);
    }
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
    const parts = path.split("/").slice(0, -1).filter((part) => part && !part.includes(".") && !part.startsWith("(") && !part.startsWith("_"));
    for (const part of parts) {
      const stem = stemOf(part, alias);
      if (!stem || stem === workspaceSlug(workspaceById.get(workspace))) continue;
      let byWorkspace = dirs.get(stem);
      if (!byWorkspace) dirs.set(stem, (byWorkspace = new Map()));
      let evidence = byWorkspace.get(workspace);
      if (!evidence) byWorkspace.set(workspace, (evidence = { paths: new Set(), workspaces: new Set(), protocol: false, structural: false }));
      if (!structuralHub(path)) evidence.paths.add(path);
      evidence.workspaces.add(workspace);
      evidence.protocol ||= protocol;
      evidence.structural ||= structural;
    }
  };
  for (const entity of input.entities) {
    const protocol = PROTOCOL.has(entity.kind) || isTable(entity);
    addDirPath(entity.source.path, entity.workspace ?? input.workspaceOf(entity.source.path)?.id, protocol, isTable(entity));
    for (const link of linksByEntity.get(entity.id) ?? []) addDirPath(link.source.path, link.workspace ?? input.workspaceOf(link.source.path)?.id, protocol, link.role === "read" || link.role === "write");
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

  // Union compatible same-stem seeds. Same non-directory seed in one workspace is one concept;
  // cross-workspace or directory merges require direct graph affinity, so disconnected homonyms split.
  const dsu = new DSU();
  const byStem = new Map<string, number[]>();
  seeds.forEach((seed, index) => {
    const key = seed.stem;
    const list = byStem.get(key) ?? [];
    list.push(index);
    byStem.set(key, list);
  });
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
  for (let i = 0; i < seeds.length; i++) {
    for (let j = i + 1; j < seeds.length; j++) {
      const a = seeds[i]!;
      const b = seeds[j]!;
      if (a.stem === b.stem && (a.kind === "directory" || b.kind === "directory") && (workspaceRelated(a.workspace, b.workspace) || seedAffinity(a, b))) dsu.union(String(i), String(j));
    }
  }

  // Conservative cross-stem aliasing. A weak directory/route-only component is attached
  // only when one protocol-bearing component is the clear graph neighbor; related strong
  // stems additionally need a hyphenated prefix relation and at least two independent
  // graph connections. This captures domain aliases without collapsing unrelated fan-out.
  const seedIndexes = seeds.map((_, index) => index).sort((a, b) => cmp(seeds[a]!.stem, seeds[b]!.stem) || cmp(seeds[a]!.kind, seeds[b]!.kind) || cmp(seeds[a]!.value, seeds[b]!.value));
  const strongSeed = new Set<FeatureSeedKind>(["rpc-namespace", "http-prefix", "ipc-prefix", "mcp-prefix", "db-prefix"]);
  const initialComponents = new Map<string, number[]>();
  for (const index of seedIndexes) {
    const root = dsu.find(String(index));
    const list = initialComponents.get(root) ?? [];
    list.push(index);
    initialComponents.set(root, list);
  }
  const componentOfSeed = new Map<number, string>();
  for (const [root, list] of initialComponents) for (const index of list) componentOfSeed.set(index, root);
  const componentStrong = new Map([...initialComponents].map(([root, list]) => [root, list.some((index) => strongSeed.has(seeds[index]!.kind))]));
  const componentWorkspaces = new Map([...initialComponents].map(([root, list]) => [root, new Set(list.map((index) => seeds[index]!.workspace).filter((id): id is Id => id !== undefined))]));
  const componentsWorkspaceRelated = (left: string, right: string): boolean => {
    for (const a of componentWorkspaces.get(left) ?? []) for (const b of componentWorkspaces.get(right) ?? []) if (workspaceRelated(a, b)) return true;
    return false;
  };
  const hubAffinityCount = (left: readonly number[], right: readonly number[]): number => {
    const hubsFor = (list: readonly number[]): Set<string> => {
      const hubs = new Set<string>();
      for (const index of list) for (const path of seeds[index]!.paths) for (const neighbor of rawAdjacency.get(path) ?? []) if (structuralHub(neighbor)) hubs.add(neighbor);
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
  for (const [root, list] of [...initialComponents.entries()].sort(([a], [b]) => cmp(a, b))) {
    if ((componentStrong.get(root) ?? false) || !list.every((index) => seeds[index]!.kind === "directory" || seeds[index]!.kind === "route-prefix" || seeds[index]!.kind === "config")) continue;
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
  for (const [leftRoot, left] of [...initialComponents.entries()].sort(([a], [b]) => cmp(a, b))) {
    if (!(componentStrong.get(leftRoot) ?? false)) continue;
    for (const [rightRoot, right] of [...initialComponents.entries()].sort(([a], [b]) => cmp(a, b))) {
      if (leftRoot >= rightRoot || !(componentStrong.get(rightRoot) ?? false)) continue;
      const leftStem = seeds[left[0]!]!.stem;
      const rightStem = seeds[right[0]!]!.stem;
      const short = leftStem.length <= rightStem.length ? leftStem : rightStem;
      const long = short === leftStem ? rightStem : leftStem;
      if (short.length < 4 || !long.startsWith(`${short}-`)) continue;
      if (affinityCount(left, right) >= 1 || hubAffinityCount(left, right) >= 1) dsu.union(String(left[0]), String(right[0]));
    }
  }

  const components = new Map<string, number[]>();
  seeds.forEach((_, index) => {
    const root = dsu.find(String(index));
    const list = components.get(root) ?? [];
    list.push(index);
    components.set(root, list);
  });

  const allPaths = sorted([
    ...input.entities.flatMap((entity) => [entity.source.path, ...(entity.usages ?? []).map((ref) => ref.path), ...(linksByEntity.get(entity.id) ?? []).map((link) => link.source.path)]),
    ...input.stateMachines.map((machine) => machine.source.path),
    ...input.imports.flatMap((edge) => [edge.from, edge.to]),
  ]);
  const seededEntityIds = new Set(seeds.map((seed) => seed.entity).filter((id): id is Id => id !== undefined));
  const results: Feature[] = [];
  const files = new Map<string, Map<Id, number>>();
  const usedSlugs = new Set<string>();

  for (const component of [...components.values()].sort((a, b) => cmp(seeds[a[0]!]!.stem, seeds[b[0]!]!.stem) || cmp(String(a[0]), String(b[0])))) {
    const clusterSeeds = component.map((index) => seeds[index]!).sort((a, b) => cmp(a.kind, b.kind) || cmp(a.value, b.value));
    const maxSeedWeight = Math.max(...clusterSeeds.map((seed) => seed.weight));
    const stemWeights = new Map<string, number>();
    for (const seed of clusterSeeds.filter((seed) => seed.weight === maxSeedWeight)) stemWeights.set(seed.stem, (stemWeights.get(seed.stem) ?? 0) + seed.weight);
    const stem = [...stemWeights.entries()].sort((a, b) => b[1] - a[1] || cmp(a[0], b[0]))[0]![0];
    if (input.config.features.exclude.includes(stem)) continue;
    const clusterPaths = new Set<string>();
    for (const seed of clusterSeeds) for (const path of seed.paths) if (clusterPaths.size < MAX_CLUSTER_PATHS) clusterPaths.add(path);
    const clusterStems = new Set(clusterSeeds.map((seed) => seed.stem));
    const domainDirectories = new Set<string>();
    for (const path of clusterPaths) {
      const parts = path.split("/");
      for (let index = 0; index < parts.length - 1; index++) {
        const partStem = stemOf(parts[index] ?? "", alias);
        if (partStem && clusterStems.has(partStem)) domainDirectories.add(`${parts.slice(0, index + 1).join("/")}/`);
      }
    }
    const nearCluster = (path: string): boolean => {
      if (clusterPaths.has(path)) return true;
      for (const neighbor of adjacency.get(path) ?? []) if (clusterPaths.has(neighbor)) return true;
      return false;
    };

    const entityIds = new Set<Id>();
    for (const seed of clusterSeeds) if (seed.entity) entityIds.add(seed.entity);
    // One-hop structural expansion.
    for (const entity of input.entities) {
      if (entityIds.has(entity.id)) continue;
      const links = linksByEntity.get(entity.id) ?? [];
      const paths = [entity.source.path, ...links.map((link) => link.source.path)].filter((path) => !structuralHub(path));
      const referencedByFeature = [...(referencedBy.get(entity.id) ?? [])].some((id) => entityIds.has(id));
      const independentlySeeded = seededEntityIds.has(entity.id);
      const clusteredSeed = clusterSeeds.some((seed) => seed.entity === entity.id);
      const foreignSeed = independentlySeeded && !clusteredSeed;
      let attached = (foreignSeed ? paths.some((path) => clusterPaths.has(path)) : paths.some(nearCluster)) || referencedByFeature;
      if (isTable(entity)) {
        const accessLinks = links.filter((link) => (link.role === "define" || link.role === "read" || link.role === "write") && !/(?:\.test|\.spec|\.testkit)\.[jt]sx?$|(?:^|\/)tests?\//.test(link.source.path) && !/(?:^|\/)migrations?(?:\/|$)/i.test(link.source.path));
        const accessPaths = new Set(accessLinks.map((link) => link.source.path));
        const nearAccessPaths = new Set([...accessPaths].filter((path) => clusterPaths.has(path) || [...domainDirectories].some((directory) => path.startsWith(directory))));
        const ratio = accessPaths.size === 0 ? 0 : nearAccessPaths.size / accessPaths.size;
        attached = nearAccessPaths.size > 0 && (ratio >= 0.5 || (nearAccessPaths.size >= 2 && ratio >= 0.25));
      }
      if (attached) entityIds.add(entity.id);
    }

    const flowIds = new Set<Id>();
    for (const flow of input.flows) {
      if ((flow.trigger.entity && entityIds.has(flow.trigger.entity)) || flow.steps.some((step) => step.entity !== undefined && entityIds.has(step.entity))) flowIds.add(flow.id);
    }
    const machineIds = new Set<Id>();
    const machinePaths = new Set<string>();
    const seedWorkspaces = new Set(clusterSeeds.map((seed) => seed.workspace).filter((id): id is Id => id !== undefined));
    for (const machine of input.stateMachines) {
      const fileStem = stemOf(machine.source.path.split("/").pop()?.replace(/\.[^.]+$/, "") ?? "", alias);
      const nameStem = featureSlug(machine.name.replace(/(?:StateMachine|LifecycleStatus|State|Status|Phase|Mode)$/u, ""));
      const lexical = (fileStem === stem || nameStem === stem || nameStem.startsWith(`${stem}-`)) && (machine.workspace === undefined || seedWorkspaces.size === 0 || seedWorkspaces.has(machine.workspace) || [...seedWorkspaces].some((id) => workspaceRelated(id, machine.workspace)));
      if (nearCluster(machine.source.path) || lexical) {
        machineIds.add(machine.id);
        machinePaths.add(machine.source.path);
      }
    }
    const expandedPaths = new Set(clusterPaths);
    for (const id of entityIds) {
      const entity = entitiesById.get(id);
      if (!entity) continue;
      expandedPaths.add(entity.source.path);
      for (const link of linksByEntity.get(id) ?? []) expandedPaths.add(link.source.path);
    }
    for (const path of machinePaths) expandedPaths.add(path);

    const modules = new Set<Id>();
    const workspaces = new Set<Id>();
    for (const path of expandedPaths) {
      const module = moduleOf(path);
      if (module) modules.add(module);
      const workspace = input.workspaceOf(path)?.id;
      if (workspace) workspaces.add(workspace);
    }
    for (const id of entityIds) {
      const workspace = entitiesById.get(id)?.workspace;
      if (workspace) workspaces.add(workspace);
    }
    for (const id of machineIds) {
      const machine = input.stateMachines.find((candidate) => candidate.id === id);
      if (machine?.workspace) workspaces.add(machine.workspace);
    }

    const kinds = new Set([...entityIds].map((id) => entitiesById.get(id)?.kind).filter((kind): kind is RefEntity["kind"] => kind !== undefined));
    const protocolCount = [...entityIds].filter((id) => {
      const entity = entitiesById.get(id);
      return entity && PROTOCOL.has(entity.kind);
    }).length;
    const tableIds = sorted([...entityIds].filter((id) => {
      const entity = entitiesById.get(id);
      return entity && isTable(entity);
    }));
    const entityCount = entityIds.size;
    const passes = (entityCount >= 2 && kinds.size >= 2) || (protocolCount >= 1 && (tableIds.length + machineIds.size + flowIds.size > 0 || [...entityIds].some((id) => (linksByEntity.get(id) ?? []).some((link) => link.role === "handle" || link.role === "read" || link.role === "write")))) || (workspaces.size >= 2 && entityCount >= 2);
    if (!passes) continue;

    const docs = sorted(input.docs.filter((page) => page.mentions.some((mention) => entityIds.has(mention.entity))).map((page) => page.id));
    const workspaceFactor = Math.min(8, workspaces.size * 2);
    const score = Math.round((protocolCount * 5 + tableIds.length * 3 + machineIds.size * 4 + flowIds.size * 2 + workspaceFactor + Math.min(10, entityCount)) * 100) / 100;
    let slug = featureSlug(stem);
    if (usedSlugs.has(slug)) {
      const disambiguators = sorted([...workspaces].map((id) => input.workspaces.find((workspace) => workspace.id === id)?.path.split("/").pop() ?? id.replace(/^workspace:/, "")));
      slug = featureSlug(`${stem}-${disambiguators[0] ?? clusterSeeds[0]!.kind}`);
      let n = 2;
      while (usedSlugs.has(slug)) slug = featureSlug(`${stem}-${disambiguators[0] ?? clusterSeeds[0]!.kind}-${n++}`);
    }
    usedSlugs.add(slug);
    const titleBase = titleOf(stem);
    const title = slug.startsWith(`${featureSlug(stem)}-`) && slug !== featureSlug(stem) ? `${titleBase} (${titleOf(slug.slice(featureSlug(stem).length + 1))})` : titleBase;
    const seedOutMap = new Map<string, FeatureSeed>();
    for (const seed of clusterSeeds) {
      const out: FeatureSeed = { kind: seed.kind, value: seed.value, ...(seed.source ? { source: seed.source } : {}) };
      const key = `${seed.kind}\0${seed.value}\0${seed.source?.path ?? ""}`;
      if (!seedOutMap.has(key)) seedOutMap.set(key, out);
    }
    const seedsOut = [...seedOutMap.values()].sort((a, b) => cmp(a.kind, b.kind) || cmp(a.value, b.value) || cmp(a.source?.path ?? "", b.source?.path ?? ""));
    const entityList = sorted(entityIds);
    const summaryParts = [
      `${workspaces.size} workspace${workspaces.size === 1 ? "" : "s"}`,
      `${entityCount} entit${entityCount === 1 ? "y" : "ies"}`,
      ...(protocolCount > 0 ? [`${protocolCount} protocol entr${protocolCount === 1 ? "y" : "ies"}`] : []),
      ...(tableIds.length > 0 ? [`${tableIds.length} table${tableIds.length === 1 ? "" : "s"}`] : []),
      ...(machineIds.size > 0 ? [`${machineIds.size} state machine${machineIds.size === 1 ? "" : "s"}`] : []),
      ...(flowIds.size > 0 ? [`${flowIds.size} flow${flowIds.size === 1 ? "" : "s"}`] : []),
    ];
    const feature: Feature = {
      id: makeEntityId("feature", slug),
      slug,
      title,
      summary: summaryParts.join(" · "),
      seeds: seedsOut,
      workspaces: sorted(workspaces),
      modules: sorted(modules),
      entities: entityList,
      flows: sorted(flowIds),
      ...(tableIds.length > 0 ? { tables: tableIds } : {}),
      ...(machineIds.size > 0 ? { stateMachines: sorted(machineIds) } : {}),
      ...(docs.length > 0 ? { docs } : {}),
      score,
    };
    results.push(feature);
    const weight = 10;
    const directoryWeight = 12;
    const lexicalWeight = 8;
    const attributeFile = (path: string, value: number) => {
      if (SHARED_IMPLEMENTATION_FILE.test(path)) return;
      let attribution = files.get(path);
      if (!attribution) files.set(path, (attribution = new Map()));
      attribution.set(feature.id, Math.max(attribution.get(feature.id) ?? 0, value));
    };
    for (const path of expandedPaths) {
      const hubPenalty = structuralHub(path) ? 0.2 : 1;
      attributeFile(path, weight * hubPenalty * importHubPenalty(path));
    }
    if (domainDirectories.size > 0 || clusterStems.size > 0) {
      for (const path of input.files ?? []) {
        let directoryMatch = false;
        for (const directory of domainDirectories) {
          if (path.startsWith(directory)) {
            directoryMatch = true;
            break;
          }
        }
        const baseStem = stemOf(path.split("/").pop()?.replace(/\.[^.]+$/, "") ?? "", alias);
        const lexicalMatch = baseStem !== undefined && [...clusterStems].some((featureStem) => baseStem === featureStem || baseStem.startsWith(`${featureStem}-`));
        const workspace = input.workspaceOf(path)?.id;
        const workspaceMatch = workspace === undefined || workspaces.size === 0 || workspaces.has(workspace) || [...workspaces].some((id) => workspaceRelated(id, workspace));
        if (directoryMatch) attributeFile(path, directoryWeight * (structuralHub(path) ? 0.2 : 1) * importHubPenalty(path));
        else if (lexicalMatch && workspaceMatch) attributeFile(path, lexicalWeight * (structuralHub(path) ? 0.2 : 1) * importHubPenalty(path));
      }
    }
  }

  results.sort((a, b) => (b.score ?? 0) - (a.score ?? 0) || cmp(a.slug, b.slug));
  return { features: results, files };
}
