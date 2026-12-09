import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join, posix } from "node:path";
import {
  SCHEMA_VERSION,
  canonicalStringify,
  computeSnapshotContentHash,
  hashValue,
  makeEntityId,
  synthesizeFindings,
  synthesizeRules,
  validateSnapshot,
  workspaceDependencies,
  type Diagnostic,
  type FeatureFlag,
  type FindingCandidate,
  type Flow,
  type GraphEdge,
  type GraphNode,
  type Id,
  type RefEntity,
  type Runtime,
  type Snapshot,
  type StateMachine,
  type Workspace,
} from "@everdoc/ir";
import {
  createMemoryFactStore,
  type EntityLink,
  type Extractor,
  type Fact,
  type FactInput,
  type FileLanguage,
  type ResolvedConfig,
  resolvedRepoWebUrl,
  shouldRedactEnvDefault,
} from "@everdoc/sdk";
import picomatch from "picomatch";
import { classifyRole, classifyRuntimes, type WorkspaceEvidence } from "./classify.js";
import { analyzeDocs } from "./docs.js";
import { detectFamilies } from "./families.js";
import { traceFlows, type FlowLink } from "./flows.js";
import { commitDate } from "./git.js";
import { buildFeatureChangelog } from "./changelog.js";
import { buildFeatures, linkFeatureVisuals } from "./features.js";
import { buildGraph, type FileImport, type ResolvedLink } from "./graph.js";
import { collectHistory, collectReleaseMembership, lastModified, readChangeLog } from "./history.js";
import { analyzeChanges, CODE_FILE, computeInsights, INSIGHTS_WINDOW_COMMITS } from "./insights.js";
import { ingestVisualFlows } from "./visuals.js";
import { compileSinkPattern } from "@everdoc/sdk";
import { ModuleResolver, type WorkspacePackage } from "./modules.js";
import { Program } from "./program.js";
import type { ChannelLock, RepoSource } from "./resolve.js";
import { matchSinks, registerMemberSinks, registerSinks } from "./sinks.js";
import { summarizeModule, type Interest } from "./summarize.js";
import { SUMMARY_VERSION, summaryValidFor, type ModuleSummary } from "./summary.js";
import { defaultExclusion, excludedDirectory, makeFileFilter, materialize, MAX_FILE_BYTES } from "./tree.js";
import type { TreeEntry } from "./git.js";
import { ENGINE_VERSION, GENERATOR_NAME } from "./version.js";

/** Replacement for redacted values (`privacy.redactEnvDefaults`). */
export const REDACTED = "[redacted]";

const JS_FILE = /\.(?:[cm]?[jt]sx?)$/;
/** Source files of languages analyzed by extractor `file` hooks (they become module nodes like JS/TS modules). */
const POLYGLOT_SOURCE = /\.(?:rs|swift)$/;
const TEXT_FILE = /\.(?:[cm]?[jt]sx?|rs|swift|json|jsonc|ya?ml|toml|md|mdx|html|txt|graphql|gql|prisma|sql|pbxproj)$|(^|\/)\.env(\.[\w.-]+)?$|(^|\/)(Dockerfile|Procfile)$/;
const MANIFEST =
  /(^|\/)(package\.json|pnpm-workspace\.yaml|tsconfig(\.[\w-]+)?\.json|jsconfig\.json|lerna\.json|turbo\.json|nx\.json|Cargo\.toml|Package\.swift|project\.yml|project\.pbxproj)$/;

export interface ExtractOptions {
  config: ResolvedConfig;
  extractors: readonly Extractor[];
  source: RepoSource;
  lock: ChannelLock;
  /** Working directory for materialized trees and caches (e.g. `.everdoc`). */
  workDir: string;
  /** Use the per-file fact cache. Default `true`. */
  cache?: boolean;
  log?: (message: string) => void;
}

export interface ExtractStats {
  channel: string;
  commit: string;
  files: { tracked: number; analyzed: number; modules: number; cached: number; parsed: number };
  facts: number;
  entities: number;
  derivedSinks: Array<{ target: string; sink: string; hops: number }>;
  timings: Record<string, number>;
  packHash: string;
}

export interface ExtractResult {
  snapshot: Snapshot;
  stats: ExtractStats;
  /** Git directory the channel was read from (local clone or Everdoc's mirror). */
  repoDir: string;
}

/** Language of a path for extractor `file` hooks. */
export function languageOfPath(path: string): FileLanguage {
  if (/\.tsx$/.test(path)) return "tsx";
  if (/\.[cm]?ts$/.test(path)) return "ts";
  if (/\.jsx$/.test(path)) return "jsx";
  if (/\.[cm]?js$/.test(path)) return "js";
  if (/\.jsonc?$/.test(path)) return "json";
  if (/\.mdx?$/.test(path)) return "markdown";
  if (/\.ya?ml$/.test(path)) return "yaml";
  if (/\.toml$/.test(path)) return "toml";
  if (/\.rs$/.test(path)) return "rust";
  if (/\.swift$/.test(path)) return "swift";
  return "other";
}

/** Extractors enabled for a config (`enabledByDefault`, `extractors.enable/disable`). */
export function selectExtractors(config: ResolvedConfig, builtIn: readonly Extractor[]): Extractor[] {
  const selected = builtIn.filter((extractor) => {
    if (config.extractors.disable.includes(extractor.name)) return false;
    return extractor.enabledByDefault !== false || config.extractors.enable.includes(extractor.name);
  });
  return [...selected, ...config.extractors.custom];
}

interface CachedFile {
  summary?: ModuleSummary;
  facts: FactInput[];
}

/**
 * Runs the complete, deterministic extraction pipeline for one channel and
 * returns a validated snapshot. Same commit + config + extractors in, byte-
 * identical snapshot out.
 */
export async function extractChannel(options: ExtractOptions): Promise<ExtractResult> {
  const { config, extractors, lock } = options;
  const log = options.log ?? (() => {});
  const timings: Record<string, number> = {};
  let mark = performance.now();
  const time = (label: string) => {
    const now = performance.now();
    timings[label] = Math.round(now - mark);
    mark = now;
  };
  const diagnostics: Diagnostic[] = [];
  const report = (extractor: string | undefined) => (diagnostic: Omit<Diagnostic, "extractor">) => {
    diagnostics.push(extractor ? { ...diagnostic, extractor } : diagnostic);
  };

  // 1. Materialize the channel tree.
  const filter = makeFileFilter(config);
  const docsInclude = picomatch(config.docs.include, { dot: true });
  const docsExclude = config.docs.exclude.length > 0 ? picomatch(config.docs.exclude, { dot: true }) : () => false;
  const isDoc = (path: string) => /\.mdx?$/i.test(path) && docsInclude(path) && !docsExclude(path) && !excludedDirectory(path);
  const hookGlobs = extractors.filter((extractor) => extractor.file).map((extractor) => ({ extractor, match: picomatch([...(extractor.files ?? [])], { dot: true }) }));
  const select = (entry: TreeEntry) =>
    entry.size <= MAX_FILE_BYTES &&
    TEXT_FILE.test(entry.path) &&
    ((MANIFEST.test(entry.path) && !excludedDirectory(entry.path)) || isDoc(entry.path) || filter(entry.path, entry.size));
  const tree = await materialize({ source: options.source, workDir: options.workDir, channel: lock.name, commit: lock.commit, select });
  const committedAt = commitDate(tree.repoDir, lock.commit);
  time("materialize");
  log(`[${lock.name}] ${lock.ref} @ ${lock.commit.slice(0, 12)}: ${tree.entries.length} tracked files`);

  const trackedPaths = tree.entries.map((entry) => entry.path);
  const readTree = (path: string) => readFile(join(tree.treeDir, path), "utf8");
  const readTreeSync = (path: string) => readFileSync(join(tree.treeDir, path), "utf8");

  // 2. Workspace discovery: every discoverer contributes (JS/TS packages, Cargo crates, Swift apps).
  let workspaces: Workspace[] = [];
  const discoverable = trackedPaths.filter((path) => !excludedDirectory(path) && existsSync(join(tree.treeDir, path)));
  for (const extractor of extractors) {
    if (!extractor.discover) continue;
    const found = await extractor.discover({ config, repoRoot: tree.treeDir, files: discoverable, readFile: readTree, report: report(extractor.name) });
    workspaces = mergeWorkspaces(workspaces, found);
  }
  // Workspaces whose manifest is excluded by the config are not analyzed at all.
  if (config.exclude.length > 0) {
    const excluded = picomatch(config.exclude, { dot: true });
    workspaces = workspaces.filter((workspace) => workspace.path === "." || !excluded(workspace.manifest.path));
    const remaining = new Set(workspaces.map((workspace) => workspace.id));
    for (const workspace of workspaces) workspace.dependencies = workspace.dependencies.filter((id) => remaining.has(id));
  }
  if (workspaces.length === 0) {
    workspaces = [
      { id: makeEntityId("workspace", config.repo.name || "root"), name: config.repo.name || "root", path: ".", role: "unknown", runtimes: [], dependencies: [], entrypoints: [], manifest: { path: "package.json" } },
    ];
  }
  const manifests = new Map<Id, Record<string, unknown>>();
  for (const workspace of workspaces) {
    try {
      manifests.set(workspace.id, JSON.parse(readTreeSync(workspace.manifest.path)) as Record<string, unknown>);
    } catch {
      manifests.set(workspace.id, {});
    }
  }
  const packages: WorkspacePackage[] = workspaces.map((workspace) => ({ id: workspace.id, name: workspace.name, path: workspace.path, manifest: manifests.get(workspace.id) ?? {} }));
  time("discover");

  // 3. Per-file phase (cached by git blob SHA).
  const analyzed = tree.entries.filter((entry) => filter(entry.path, entry.size) && TEXT_FILE.test(entry.path));
  const jsEntries = analyzed.filter((entry) => JS_FILE.test(entry.path));
  const files = new Set(jsEntries.map((entry) => entry.path));
  // Files drawn as module nodes: JS/TS modules plus sources of other languages in a workspace.
  const codeFiles = new Set(analyzed.filter((entry) => JS_FILE.test(entry.path) || POLYGLOT_SOURCE.test(entry.path)).map((entry) => entry.path));
  const resolver = new ModuleResolver(files, packages, tree.treeDir);
  const workspaceOfPath = (path: string): Workspace | undefined => {
    const pkg = resolver.workspaceOf(path);
    return pkg ? workspaces.find((workspace) => workspace.id === pkg.id) : undefined;
  };
  const workspaceById = new Map(workspaces.map((workspace) => [workspace.id, workspace]));
  const workspaceIdOf = (path: string): Id | undefined => resolver.workspaceOf(path)?.id;

  const sinks = registerSinks(extractors);
  const memberSinks = registerMemberSinks(extractors);
  const interest: Interest = {
    sinks: sinks.map((sink) => sink.pattern).concat(memberSinks.map((sink) => compileSinkPattern({ ...(sink.modules ? { module: sink.modules } : {}), callee: sink.sink.callee }))),
    packages: resolver.packageNames,
  };
  const packHash = hashValue({
    engine: ENGINE_VERSION,
    summary: SUMMARY_VERSION,
    interest: interest.sinks.map((sink) => canonicalStringify(sink)).sort(),
    extractors: extractors.map((extractor) => ({ name: extractor.name, version: extractor.version ?? "0", files: extractor.files ?? [], hook: Boolean(extractor.file) })),
  });
  const packageSet = new Set(interest.packages);
  const cacheDir = join(options.workDir, "cache", "facts", packHash);
  const useCache = options.cache !== false;
  if (useCache) mkdirSync(cacheDir, { recursive: true });

  const summaries = new Map<string, ModuleSummary>();
  const fileFacts: Fact[] = [];
  let cached = 0;
  let parsed = 0;
  for (const entry of analyzed) {
    const workspace = workspaceOfPath(entry.path);
    const isJs = JS_FILE.test(entry.path);
    const hooks = workspace
      ? hookGlobs.filter((hook) => hook.match(workspace.path === "." ? entry.path : entry.path.slice(workspace.path.length + 1)) || hook.match(entry.path))
      : [];
    if (!isJs && hooks.length === 0) continue;
    const cachePath = join(cacheDir, `${entry.sha}.json`);
    let record: CachedFile | undefined;
    if (useCache && existsSync(cachePath)) {
      try {
        record = JSON.parse(readFileSync(cachePath, "utf8")) as CachedFile;
        if (record.summary && !summaryValidFor(record.summary, packageSet)) record = undefined;
        else cached++;
      } catch {
        record = undefined;
      }
    }
    if (!record) {
      parsed++;
      const text = readTreeSync(entry.path);
      record = { facts: [] };
      if (isJs) record.summary = summarizeModule(entry.path, text, interest);
      for (const hook of hooks) {
        const extractor = hook.extractor;
        const emitted: FactInput[] = [];
        try {
          await extractor.file?.({
            config,
            repoRoot: tree.treeDir,
            workspace: workspace as Workspace,
            path: entry.path,
            language: languageOfPath(entry.path),
            text,
            emit: (fact) => emitted.push(fact),
            report: report(extractor.name),
          });
        } catch (error) {
          report(extractor.name)({ code: "extractor/file-failed", severity: "warning", message: (error as Error).message, source: { path: entry.path } });
        }
        for (const fact of emitted) record.facts.push({ ...fact, data: { ...fact.data, __extractor: extractor.name } });
      }
      if (useCache) writeFileSync(cachePath, JSON.stringify(record));
    }
    if (record.summary) {
      summaries.set(entry.path, record.summary);
      if (record.summary.errors?.length) {
        diagnostics.push({ code: "parser/syntax-error", severity: "warning", message: record.summary.errors[0] as string, source: { path: entry.path } });
      }
    }
    for (const fact of record.facts) {
      const { __extractor, ...data } = fact.data as Record<string, unknown> & { __extractor: string };
      const ws = fact.workspace ?? workspace?.id;
      fileFacts.push({ ...fact, data, extractor: __extractor, ...(ws ? { workspace: ws } : {}) });
    }
  }
  time("files");
  log(`[${lock.name}] ${summaries.size} modules (${cached} cached, ${parsed} parsed)`);

  // 4. Program + sinks (constant evaluation and wrapper following).
  const program = new Program(summaries, resolver);
  const sinkResult = matchSinks(program, sinks, memberSinks);
  diagnostics.push(...sinkResult.diagnostics);
  time("sinks");

  // 5. Workspace phase.
  const workspaceFacts: Fact[] = [];
  const analyzedByWorkspace = new Map<Id, string[]>();
  for (const entry of analyzed) {
    const id = workspaceIdOf(entry.path);
    if (!id) continue;
    let list = analyzedByWorkspace.get(id);
    if (!list) analyzedByWorkspace.set(id, (list = []));
    list.push(entry.path);
  }
  for (const extractor of extractors) {
    if (!extractor.workspace) continue;
    for (const workspace of workspaces) {
      const wsFiles = analyzedByWorkspace.get(workspace.id) ?? [];
      await extractor.workspace({
        config,
        repoRoot: tree.treeDir,
        workspace,
        emit: (fact) => workspaceFacts.push({ ...fact, extractor: extractor.name, ...(fact.workspace ? {} : { workspace: workspace.id }) }),
        report: report(extractor.name),
        readFile: readTree,
        listFiles: async (patterns) => {
          const match = picomatch([...patterns], { dot: true });
          return wsFiles.filter((path) => match(workspace.path === "." ? path : path.slice(workspace.path.length + 1)));
        },
      });
    }
  }
  const facts = createMemoryFactStore([...fileFacts, ...sinkResult.facts, ...workspaceFacts]);
  time("workspace");

  // 6. Link phase.
  const entities = new Map<Id, RefEntity>();
  const links: Array<EntityLink & { extractor: string }> = [];
  const extraNodes: GraphNode[] = [];
  const extraEdges: GraphEdge[] = [];
  const extraFlows: Flow[] = [];
  const extraStateMachines: StateMachine[] = [];
  const extraFeatureFlags: FeatureFlag[] = [];
  const extraImports: FileImport[] = [];
  const extraFindings: FindingCandidate[] = [];
  const analyzedFiles = analyzed.map((entry) => entry.path);
  for (const extractor of extractors) {
    if (!extractor.link) continue;
    try {
      await extractor.link({
        config,
        facts,
        workspaces,
        program,
        files: analyzedFiles,
        entities: [...entities.values()],
        links,
        workspaceOf: workspaceIdOf,
        readFile: readTree,
        addEntity: (entity) => mergeEntity(entities, entity),
        addLink: (link) => links.push({ ...link, extractor: extractor.name }),
        addNode: (node) => extraNodes.push(node),
        addEdge: (edge) => extraEdges.push(edge),
        addFlow: (flow) => extraFlows.push(flow),
        addStateMachine: (machine) => extraStateMachines.push(machine),
        addFeatureFlag: (flag) => extraFeatureFlags.push(flag),
        addFinding: (finding) => extraFindings.push(finding),
        addImport: (edge) => {
          if (edge.from !== edge.to && codeFiles.has(edge.from) && codeFiles.has(edge.to)) extraImports.push({ from: edge.from, to: edge.to, line: edge.line ?? 0 });
        },
        report: report(extractor.name),
      });
    } catch (error) {
      report(extractor.name)({ code: "extractor/link-failed", severity: "error", message: (error as Error).stack ?? String(error) });
    }
  }
  time("link");

  // 7. Pairing: link roles become usages and counts on entities.
  const validLinks = links.filter((link) => entities.has(link.entity));
  const linkStats = new Map<Id, { define: number; handle: number; call: number; other: number; usages: Map<string, SourceRef> }>();
  for (const link of validLinks) {
    let stats = linkStats.get(link.entity);
    if (!stats) linkStats.set(link.entity, (stats = { define: 0, handle: 0, call: 0, other: 0, usages: new Map() }));
    if (link.role === "define") stats.define++;
    else if (link.role === "handle") stats.handle++;
    else if (link.role === "call") stats.call++;
    else stats.other++;
    stats.usages.set(`${link.source.path}:${link.source.line ?? 0}`, link.source);
  }
  for (const [id, entity] of entities) {
    const stats = linkStats.get(id);
    if (!stats) continue;
    const usages = new Map<string, SourceRef>();
    for (const ref of entity.usages ?? []) usages.set(`${ref.path}:${ref.line ?? 0}`, ref);
    for (const [key, ref] of stats.usages) usages.set(key, ref);
    usages.delete(`${entity.source.path}:${entity.source.line ?? 0}`);
    const sorted = [...usages.values()].sort(compareRefs).slice(0, 100);
    if (sorted.length > 0) entity.usages = sorted.map(cleanRef);
    else delete entity.usages;
    entity.attributes = {
      ...entity.attributes,
      definitions: stats.define,
      handlers: stats.handle,
      callers: stats.call,
    };
  }

  // 8. Classification.
  const importedPackages = new Map<Id, Set<string>>();
  const electronImports = new Map<Id, Set<string>>();
  const fileImports: FileImport[] = [...extraImports].sort((a, b) => (a.from < b.from ? -1 : a.from > b.from ? 1 : a.line - b.line || (a.to < b.to ? -1 : a.to > b.to ? 1 : 0)));
  for (const imp of program.imports()) {
    const ws = workspaceIdOf(imp.module);
    if (imp.resolved) {
      if (!imp.typeOnly) fileImports.push({ from: imp.module, to: imp.resolved, line: imp.source.line ?? 0 });
    } else if (imp.packageName && ws) {
      let set = importedPackages.get(ws);
      if (!set) importedPackages.set(ws, (set = new Set()));
      set.add(imp.packageName);
    }
  }
  const fileRuntimes = new Map<string, Runtime>();
  for (const module of program.modules) {
    const summary = program.summary(module) as ModuleSummary;
    const ws = workspaceIdOf(module);
    for (const rec of summary.imports) {
      if (rec.source !== "electron" || !ws) continue;
      let set = electronImports.get(ws);
      if (!set) electronImports.set(ws, (set = new Set()));
      set.add(rec.imported);
      if (rec.imported === "contextBridge" || rec.imported === "ipcRenderer") fileRuntimes.set(module, "electron-preload");
    }
    if (/preload/i.test(posix.basename(module))) fileRuntimes.set(module, "electron-preload");
  }
  const definedKinds = new Map<Id, Map<string, number>>();
  for (const entity of entities.values()) {
    if (!entity.workspace) continue;
    let map = definedKinds.get(entity.workspace);
    if (!map) definedKinds.set(entity.workspace, (map = new Map()));
    map.set(entity.kind, (map.get(entity.kind) ?? 0) + 1);
  }
  const handlersByWorkspace = new Map<Id, number>();
  const callersByWorkspace = new Map<Id, number>();
  for (const link of validLinks) {
    if (link.role !== "handle" && link.role !== "call") continue;
    const ws = link.workspace ?? workspaceIdOf(link.source.path);
    if (!ws) continue;
    const map = link.role === "handle" ? handlersByWorkspace : callersByWorkspace;
    map.set(ws, (map.get(ws) ?? 0) + 1);
  }
  const trackedByWorkspace = new Map<Id, string[]>();
  for (const path of trackedPaths) {
    if (excludedDirectory(path)) continue;
    const id = workspaceIdOf(path);
    if (!id) continue;
    let list = trackedByWorkspace.get(id);
    if (!list) trackedByWorkspace.set(id, (list = []));
    list.push(path);
  }
  const families = detectFamilies(workspaces);
  const familyOf = new Map<Id, { stem: string; core: boolean }>();
  for (const family of families) for (const member of family.members) familyOf.set(member, { stem: family.stem, core: family.core.includes(member) });
  for (const workspace of workspaces) {
    const evidence: WorkspaceEvidence = {
      workspace,
      manifest: manifests.get(workspace.id) ?? {},
      files: trackedByWorkspace.get(workspace.id) ?? [],
      importedPackages: importedPackages.get(workspace.id) ?? new Set(),
      electronImports: electronImports.get(workspace.id) ?? new Set(),
      definedKinds: definedKinds.get(workspace.id) ?? new Map(),
      handlers: handlersByWorkspace.get(workspace.id) ?? 0,
      callers: callersByWorkspace.get(workspace.id) ?? 0,
      ...(familyOf.has(workspace.id) ? { family: familyOf.get(workspace.id)?.stem as string, familyCore: familyOf.get(workspace.id)?.core as boolean } : {}),
    };
    const runtimes = workspace.runtimes.length > 0 ? workspace.runtimes : classifyRuntimes(evidence);
    workspace.runtimes = runtimes;
    if (workspace.role === "unknown") workspace.role = classifyRole(evidence, runtimes);
    const externals = new Set([...(workspace.externalDependencies ?? []), ...[...(importedPackages.get(workspace.id) ?? [])].filter((name) => !name.startsWith("node:"))]);
    const internal = new Set(resolver.packageNames);
    const filtered = [...externals].filter((name) => !internal.has(name)).sort();
    if (filtered.length > 0) workspace.externalDependencies = filtered;
  }
  for (const [module, runtime] of fileRuntimes) {
    const ws = workspaceById.get(workspaceIdOf(module) ?? "");
    if (ws && !ws.runtimes.includes(runtime)) fileRuntimes.delete(module);
  }
  time("classify");

  // 9. Graph + layout.
  const resolvedLinks: Array<ResolvedLink & FlowLink> = validLinks.map((link) => {
    const entity = entities.get(link.entity) as RefEntity;
    const out: ResolvedLink & FlowLink = { entity: link.entity, kind: entity.kind, role: link.role, source: cleanRef(link.source) };
    const ws = link.workspace ?? workspaceIdOf(link.source.path);
    if (ws) out.workspace = ws;
    if (link.role === "spawn" && entity.kind === "external-process") out.target = entity.command;
    if (entity.kind === "rpc" && entity.transport) out.transport = entity.transport;
    if (entity.kind === "http-route" && typeof entity.attributes?.["framework"] === "string") out.framework = entity.attributes["framework"];
    if (link.handler) out.handler = link.handler;
    if (link.calls) out.calls = link.calls.map((call) => ({ ...call, source: cleanRef(call.source), ...(call.target ? { target: cleanRef(call.target) } : {}) }));
    return out;
  });
  resolvedLinks.sort((a, b) => (a.entity < b.entity ? -1 : a.entity > b.entity ? 1 : 0) || a.role.localeCompare(b.role) || compareRefs(a.source, b.source));
  const sortedEntities = [...entities.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const graph = buildGraph({
    config,
    workspaces,
    families,
    workspaceOf: workspaceOfPath,
    fileRuntime: (path) => {
      const runtime = fileRuntimes.get(path);
      if (runtime) return runtime;
      const ws = workspaceOfPath(path);
      return ws?.runtimes.includes("electron-main") ? "electron-main" : undefined;
    },
    filesByWorkspace: new Map([...analyzedByWorkspace].map(([id, list]) => [id, list.filter((path) => codeFiles.has(path))])),
    imports: fileImports,
    links: resolvedLinks,
    entities,
  });
  time("graph");

  const machineMap = new Map<Id, StateMachine>();
  for (const machine of extraStateMachines) if (!machineMap.has(machine.id)) machineMap.set(machine.id, machine);
  const stateMachines = [...machineMap.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const flagMap = new Map<Id, FeatureFlag>();
  for (const flag of extraFeatureFlags) {
    const existing = flagMap.get(flag.id);
    if (!existing) {
      flagMap.set(flag.id, structuredClone(flag));
      continue;
    }
    existing.label ??= flag.label;
    existing.description ??= flag.description;
    existing.defaultValue ??= flag.defaultValue;
    existing.maturity ??= flag.maturity;
    existing.gates = [...(existing.gates ?? []), ...(flag.gates ?? [])];
  }
  const featureFlags = [...flagMap.values()]
    .map((flag) => {
      const gates = [...new Map((flag.gates ?? []).map((gate) => [`${gate.path}:${gate.line ?? 0}:${gate.column ?? 0}`, gate])).values()].sort(compareRefs).map(cleanRef);
      return { ...flag, source: cleanRef(flag.source), ...(gates.length > 0 ? { gates } : {}) };
    })
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

  // 10. Flows.
  const nodeRuntime = (id: Id): Runtime | undefined => {
    const node = graph.nodes_.get(id);
    if (!node) return undefined;
    if (node.runtime) return node.runtime;
    const ws = node.workspace ? workspaceById.get(node.workspace) : undefined;
    return ws?.runtimes[0];
  };
  const flows = traceFlows({ config, entities: sortedEntities, links: resolvedLinks, graph, program, workspaceOf: workspaceOfPath, nodeRuntime });
  time("flows");

  // Every node and edge, external ones included (views are laid out by renderers, not here).
  const nodesById = new Map(graph.nodes.map((node) => [node.id, node]));
  for (const node of extraNodes) if (!nodesById.has(node.id)) nodesById.set(node.id, node);
  const edgesById = new Map(graph.edges.map((edge) => [edge.id, edge]));
  for (const edge of extraEdges) if (!edgesById.has(edge.id) && nodesById.has(edge.from) && nodesById.has(edge.to)) edgesById.set(edge.id, edge);

  // 11. Docs.
  const docPages = new Map<string, string>();
  for (const path of trackedPaths) {
    if (!isDoc(path)) continue;
    try {
      docPages.set(path, readTreeSync(path));
    } catch {
      // Not materialized (e.g. too large).
    }
  }
  const mentionedSources = new Set<string>();
  for (const entity of sortedEntities) mentionedSources.add(entity.source.path);
  const docDates = config.docs.drift ? await lastModified(tree.repoDir, lock.commit, [...docPages.keys()]) : new Map<string, string>();
  const preliminary = analyzeDocs({ pages: docPages, trackedFiles: new Set(trackedPaths), entities: sortedEntities, lastModified: docDates, drift: false });
  const mentionedFiles = new Set<string>();
  for (const page of preliminary) for (const mention of page.mentions) mentionedFiles.add(entities.get(mention.entity)?.source.path ?? "");
  mentionedFiles.delete("");
  // Only changes newer than the oldest doc matter for staleness, which bounds the history walk.
  const oldestDoc = [...docDates.values()].sort()[0];
  const sourceDates = config.docs.drift && oldestDoc ? await lastModified(tree.repoDir, lock.commit, [...mentionedFiles], oldestDoc) : new Map<string, string>();
  const docs = analyzeDocs({
    pages: docPages,
    trackedFiles: new Set(trackedPaths),
    entities: sortedEntities,
    lastModified: new Map([...docDates, ...sourceDates]),
    drift: config.docs.drift,
  });
  time("docs");

  // 12. History.
  let history: Snapshot["history"];
  try {
    history = collectHistory({ repoDir: tree.repoDir, config, lock, committedAt, entities: sortedEntities, workspaceOf: workspaceOfPath });
  } catch (error) {
    diagnostics.push({ code: "history/failed", severity: "warning", message: (error as Error).message });
  }
  time("history");

  // 12b. Change history for hotspots and co-change pairs (the commit window ending at this commit).
  let changeLog: ReturnType<typeof readChangeLog> | undefined;
  try {
    changeLog = readChangeLog(tree.repoDir, lock.commit, INSIGHTS_WINDOW_COMMITS);
  } catch (error) {
    diagnostics.push({ code: "insights/history-failed", severity: "warning", message: (error as Error).message });
  }
  time("insights-history");

  const allFlows = [...flows, ...extraFlows];

  // 12c. Visual walkthroughs (static images and `everdoc capture` screenshots). They are
  // loaded before feature history assembly so direct screen matches participate in tiers.
  const visualFlows = await ingestVisualFlows({
    flows: config.visualFlows,
    channel: lock.name,
    commit: lock.commit,
    repoDir: tree.repoDir,
    configDir: config.configDir ?? process.cwd(),
    workDir: options.workDir,
    entities: sortedEntities,
    report: (diagnostic) => diagnostics.push(diagnostic),
  });
  time("visuals");

  const featureBuild = buildFeatures({
    config,
    workspaces,
    entities: sortedEntities,
    links: resolvedLinks,
    imports: fileImports,
    graph,
    flows: allFlows,
    stateMachines,
    featureFlags,
    docs,
    files: trackedPaths,
    workspaceOf: workspaceOfPath,
  });
  let featureList = linkFeatureVisuals({ features: featureBuild.features, visualFlows, entities: sortedEntities, featureFlags, stateMachines });
  if (history) {
    const releaseMembership = collectReleaseMembership(tree.repoDir, history.releases ?? []);
    const assembled = buildFeatureChangelog({ history, features: featureList, files: featureBuild.files, changeLog, releaseMembership });
    featureList = assembled.features;
    history = { ...history, commits: assembled.commits, changelog: assembled.changelog };
  }
  time("features");

  // 13. Diagnostics for unresolved sink keys (aggregated per sink).
  const unresolved = new Map<string, { count: number; first: SourceRef; fact: string }>();
  for (const fact of sinkResult.facts) {
    if (!(fact.data as { unresolved?: boolean }).unresolved) continue;
    const sink = String((fact.data as { sink?: string }).sink ?? fact.type);
    const entry = unresolved.get(sink);
    if (entry) entry.count++;
    else unresolved.set(sink, { count: 1, first: fact.source, fact: fact.type });
  }
  for (const [sink, entry] of unresolved) {
    diagnostics.push({
      code: "sink/unresolved-key",
      severity: "info",
      message: `${entry.count} call(s) to ${sink} have a dynamic key that could not be resolved statically`,
      source: cleanRef(entry.first),
      extractor: sink.split("/")[0] as string,
    });
  }

  // 14. Privacy: redact env defaults before anything is written or rendered.
  let redactedEnvDefaults = 0;
  for (const entity of sortedEntities) {
    if (entity.kind !== "env-var" || entity.default === undefined || entity.default === REDACTED) continue;
    if (!shouldRedactEnvDefault(config.privacy, entity.name, entity.secret === true)) continue;
    entity.default = REDACTED;
    if (typeof entity.attributes?.["defaultsByWorkspace"] === "string") {
      try {
        const parsed = JSON.parse(entity.attributes["defaultsByWorkspace"] as string) as Record<string, string>;
        entity.attributes["defaultsByWorkspace"] = JSON.stringify(Object.fromEntries(Object.keys(parsed).sort().map((workspace) => [workspace, REDACTED])));
      } catch {
        delete entity.attributes["defaultsByWorkspace"];
      }
    }
    redactedEnvDefaults++;
  }
  const stripSourceLinks = config.privacy?.stripSourceLinks === true;
  const privacy: NonNullable<Snapshot["meta"]["privacy"]> = {
    ...(stripSourceLinks ? { stripSourceLinks: true } : {}),
    ...(config.privacy?.noindex ? { noindex: true } : {}),
    ...(redactedEnvDefaults > 0 ? { redactedEnvDefaults } : {}),
  };
  // A private repository's URL is not published when links are stripped; a repository without a
  // browsable remote is identified by name.
  const repoUrl = (stripSourceLinks ? undefined : resolvedRepoWebUrl(config.repo)) ?? (config.repo.name || "repository");

  // 15. Assemble the snapshot.
  const allNodes = [...nodesById.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const allEdges = [...edgesById.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const snapshot: Snapshot = {
    schemaVersion: SCHEMA_VERSION,
    contentHash: "",
    meta: {
      repo: { url: repoUrl, name: config.repo.name || "repository" },
      ...(Object.keys(privacy).length > 0 ? { privacy } : {}),
      commit: lock.commit,
      ref: lock.ref,
      channel: lock.name,
      committedAt,
      generatedAt: committedAt,
      generator: { name: GENERATOR_NAME, version: ENGINE_VERSION },
    },
    workspaces: [...workspaces].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)),
    graph: { nodes: allNodes, edges: allEdges, views: graph.views },
    flows: allFlows,
    entities: sortedEntities,
    ...(stateMachines.length > 0 ? { stateMachines } : {}),
    ...(featureList.length > 0 ? { features: featureList } : {}),
    ...(featureFlags.length > 0 ? { featureFlags } : {}),
    docs,
    ...(history ? { history } : {}),
    ...(visualFlows.length > 0 ? { visualFlows } : {}),
    diagnostics: dedupeDiagnostics(diagnostics),
  };
  sanitizeSnapshot(snapshot);
  // 16. Insights and rules, from the assembled IR and the change history.
  const tracked = new Set(trackedPaths);
  const entitiesByFile = new Map<string, Id[]>();
  for (const entity of sortedEntities) {
    let list = entitiesByFile.get(entity.source.path);
    if (!list) entitiesByFile.set(entity.source.path, (list = []));
    list.push(entity.id);
  }
  const changes = changeLog
    ? analyzeChanges({ records: changeLog, isFile: (path) => CODE_FILE.test(path) && tracked.has(path) && filter(path), workspaceOf: workspaceIdOf, entitiesByFile, fileImports, workspaceDeps: workspaceDependencies(snapshot) })
    : undefined;
  snapshot.insights = computeInsights(snapshot, changes);
  snapshot.rules = synthesizeRules(snapshot);
  const findingFacts = facts.query().filter((fact) => fact.type === "http.call" || fact.type === "electron.browser-window" || fact.type === "env.secret-log");
  snapshot.findings = synthesizeFindings(snapshot, { ignore: config.findings.ignore, facts: findingFacts, extra: extraFindings });
  snapshot.contentHash = computeSnapshotContentHash(snapshot);
  const validation = validateSnapshot(snapshot);
  if (!validation.ok) {
    const preview = validation.errors.slice(0, 10).map((error) => `${error.path}: ${error.message}`).join("\n");
    throw new Error(`Generated snapshot is invalid (${validation.errors.length} errors):\n${preview}`);
  }
  time("assemble");

  return {
    snapshot,
    repoDir: tree.repoDir,
    stats: {
      channel: lock.name,
      commit: lock.commit,
      files: { tracked: tree.entries.length, analyzed: analyzed.length, modules: summaries.size, cached, parsed },
      facts: facts.size,
      entities: entities.size,
      derivedSinks: sinkResult.derived,
      timings,
      packHash,
    },
  };
}

type SourceRef = import("@everdoc/ir").SourceRef;

function compareRefs(a: SourceRef, b: SourceRef): number {
  return a.path < b.path ? -1 : a.path > b.path ? 1 : (a.line ?? 0) - (b.line ?? 0) || (a.column ?? 0) - (b.column ?? 0);
}

function cleanRef(ref: SourceRef): SourceRef {
  const out: SourceRef = { path: ref.path };
  if (ref.line !== undefined && ref.line >= 1) out.line = ref.line;
  if (ref.endLine !== undefined && out.line !== undefined && ref.endLine >= out.line) out.endLine = ref.endLine;
  if (ref.column !== undefined && ref.column >= 1) out.column = ref.column;
  if (ref.symbol) out.symbol = ref.symbol;
  return out;
}

/** Merges a re-added entity: unions usages, tags, attributes; keeps the first definition. */
function mergeEntity(entities: Map<Id, RefEntity>, entity: RefEntity): void {
  const existing = entities.get(entity.id);
  if (!existing) {
    entities.set(entity.id, structuredClone(entity));
    return;
  }
  const record = existing as unknown as Record<string, unknown>;
  for (const [key, value] of Object.entries(entity)) {
    if (value === undefined) continue;
    if (record[key] === undefined) record[key] = structuredClone(value);
  }
  if (entity.usages || existing.usages) {
    const seen = new Map<string, SourceRef>();
    for (const ref of [...(existing.usages ?? []), ...(entity.usages ?? []), entity.source]) seen.set(`${ref.path}:${ref.line ?? 0}`, ref);
    seen.delete(`${existing.source.path}:${existing.source.line ?? 0}`);
    existing.usages = [...seen.values()].sort(compareRefs);
  }
  if (entity.tags) existing.tags = [...new Set([...(existing.tags ?? []), ...entity.tags])].sort();
  if (entity.attributes) existing.attributes = { ...entity.attributes, ...existing.attributes };
}

/**
 * Adds workspaces from one discoverer to those found so far. A directory already claimed keeps its
 * first workspace; an ID taken by a workspace elsewhere (a Cargo crate named like an npm package)
 * gets a path-qualified ID, and the discoverer's own dependencies follow the rename.
 */
export function mergeWorkspaces(existing: readonly Workspace[], found: readonly Workspace[]): Workspace[] {
  if (found.length === 0) return [...existing];
  const paths = new Set(existing.map((workspace) => workspace.path));
  const ids = new Set(existing.map((workspace) => workspace.id));
  const renamed = new Map<Id, Id>();
  const added: Workspace[] = [];
  for (const workspace of found) {
    if (paths.has(workspace.path)) continue;
    paths.add(workspace.path);
    const id = ids.has(workspace.id) ? makeEntityId("workspace", workspace.name, workspace.path) : workspace.id;
    if (id !== workspace.id) renamed.set(workspace.id, id);
    added.push(id === workspace.id ? workspace : { ...workspace, id });
    ids.add(id);
  }
  const kept = new Set(added.map((workspace) => workspace.id));
  for (const workspace of added) {
    workspace.dependencies = [...new Set(workspace.dependencies.map((dep) => renamed.get(dep) ?? dep))].filter((dep) => dep !== workspace.id && (kept.has(dep) || ids.has(dep))).sort();
  }
  return [...existing, ...added].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

function dedupeDiagnostics(diagnostics: Diagnostic[]): Diagnostic[] {
  const byKey = new Map<string, Diagnostic>();
  for (const diagnostic of diagnostics) {
    const clean: Diagnostic = { ...diagnostic, ...(diagnostic.source ? { source: cleanRef(diagnostic.source) } : {}) };
    byKey.set(canonicalStringify(clean), clean);
  }
  return [...byKey.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([, diagnostic]) => diagnostic);
}

/** Normalizes optional collections so the snapshot validates and serializes canonically. */
function sanitizeSnapshot(snapshot: Snapshot): void {
  for (const entity of snapshot.entities) {
    entity.source = cleanRef(entity.source);
    if (entity.usages) entity.usages = entity.usages.map(cleanRef);
    if (entity.tags) entity.tags = [...new Set(entity.tags.filter((tag) => tag.trim() !== ""))].sort();
    if (entity.description !== undefined && entity.description.trim() === "") delete entity.description;
  }
  for (const flow of snapshot.flows) for (const step of flow.steps) if (step.source) step.source = cleanRef(step.source);
  for (const edge of snapshot.graph.edges) if (edge.sources) edge.sources = edge.sources.map(cleanRef);
}
