import { computeShapeHash, findingSeverity, hashValue, type FindingCandidate, type Flow, type Id, type RefEntity, type RuleEvidence, type Runtime, type SourceRef, type TypeShape, type Workspace } from "@everdoc/ir";
import { defineExtractor, findFunctionValue, getEntry, splitCalleeName, unwrapPipe, type CallSite, type EntityLink, type ProgramView, type StaticValue } from "@everdoc/sdk";

/** Effect major lines whose API names are recognized by this pack. */
export type EffectMajorVersion = 3 | 4;

export type ReliabilitySeverity = "risk" | "defect";
export type ReliabilityBasis = "proven" | "convention";

export interface ReliabilityEvidence {
  label: string;
  location?: SourceRef;
  value?: string | number | boolean | null;
}

export interface ReliabilityPeers {
  total: number;
  conforming: number;
  failing: number;
  /** `conforming / total`. */
  ratio: number;
}

/**
 * Structural Tier 2 finding. This intentionally stays local to the pack until
 * the snapshot-level finding model lands; the field names and semantics are the
 * public contract (`basis` is the confidence basis, `severity` the impact).
 */
export interface ReliabilityFinding {
  id: string;
  check: string;
  tier: 2;
  basis: ReliabilityBasis;
  severity: ReliabilitySeverity;
  title: string;
  why: string;
  fix: string;
  docs: string;
  location: SourceRef;
  workspace?: Id;
  entity?: Id;
  evidence: ReliabilityEvidence[];
  peers?: ReliabilityPeers;
}

/** Package-manifest dependency fields needed for Effect major-version detection. */
export interface ReliabilityManifest {
  path?: string;
  workspace?: Id;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
}

export interface ReliabilityReachabilityEntry {
  module?: string;
  fn?: number;
  request?: boolean;
  startup?: boolean;
  startupOnly?: boolean;
}

export type ReliabilityLink = EntityLink & {
  kind?: RefEntity["kind"];
  transport?: string;
  framework?: string;
};

export interface ReliabilityContext {
  program: ProgramView;
  links?: readonly ReliabilityLink[];
  entities?: readonly RefEntity[];
  workspaces?: readonly Workspace[];
  /** Parsed package.json manifests. Array entries may use `path` or `workspace`; records are keyed by manifest path. */
  manifests?: readonly ReliabilityManifest[] | Readonly<Record<string, ReliabilityManifest>>;
  /** Optional override used by tests or by a runner that already resolved dependency versions. */
  effectMajor?: EffectMajorVersion | ReadonlyMap<Id, EffectMajorVersion>;
  /** Engine-computed handler reachability. When absent the pack computes the same function-local approximation through `ProgramView`. */
  reachability?: ReadonlyMap<string, ReliabilityReachabilityEntry> | readonly ReliabilityReachabilityEntry[];
  /** More precise per-file runtime override. */
  runtimeOf?: (path: string) => Runtime | undefined;
  /** Flows are optional; schema-drift evidence primarily comes from contract entities. */
  flows?: readonly Flow[];
}

interface FnTarget {
  module: string;
  fn: number;
}

interface Reachability {
  handler: ReadonlySet<string>;
  startup: ReadonlySet<string>;
}

interface FunctionContext {
  id: string;
  module: string;
  source: SourceRef;
  functions: Set<string>;
}

const NON_BROWSER_RUNTIMES: ReadonlySet<Runtime> = new Set(["node", "bun", "deno", "worker", "edge"]);
const CHILD_PROCESS_MODULES = new Set(["child_process", "node:child_process"]);
const FS_MODULES = new Set(["fs", "node:fs"]);
const ASYNC_SPAWNS = new Set(["spawn", "exec", "execFile"]);
const ALL_SPAWNS = new Set(["spawn", "spawnSync", "exec", "execSync", "execFile", "execFileSync", "fork"]);

/** Parses the major version from common static dependency specs; ranges spanning majors are unsupported. */
export function effectMajorFromVersionSpec(spec: string | undefined): EffectMajorVersion | undefined {
  if (!spec) return undefined;
  let text = spec.trim().toLowerCase();
  if (text.startsWith("npm:effect@")) text = text.slice("npm:effect@".length);
  if (/^(?:workspace|link|file|portal|patch|catalog):/.test(text) || text === "*" || text === "latest" || text.includes("||")) return undefined;
  const simple = /^[v=~^ ]*([34])(?:\.(?:\d+|\*|x))?(?:\.(?:\d+|\*|x))?(?:[-+][0-9a-z.+-]*)?$/.exec(text);
  if (simple) return Number(simple[1]) as EffectMajorVersion;
  const range = /^>=?\s*([34])(?:\.\d+){0,2}\s+<\s*([45])(?:\.\d+){0,2}$/.exec(text);
  if (range && Number(range[2]) === Number(range[1]) + 1) return Number(range[1]) as EffectMajorVersion;
  return undefined;
}

function manifestList(manifests: ReliabilityContext["manifests"]): ReliabilityManifest[] {
  if (!manifests) return [];
  if (Array.isArray(manifests)) return [...manifests];
  return Object.entries(manifests)
    .map(([path, manifest]) => ({ ...manifest, path: manifest.path ?? path }))
    .sort((a, b) => compareText(a.path ?? "", b.path ?? ""));
}

function effectSpecs(manifest: ReliabilityManifest | undefined): string[] {
  if (!manifest) return [];
  const out: string[] = [];
  for (const field of ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"] as const) {
    const spec = manifest[field]?.["effect"];
    if (spec) out.push(spec);
  }
  return out.sort(compareText);
}

/** Resolves each workspace's supported Effect major version from parsed package manifests. */
export function detectEffectMajorVersions(workspaces: readonly Workspace[], manifests: ReliabilityContext["manifests"]): ReadonlyMap<Id, EffectMajorVersion> {
  const list = manifestList(manifests);
  const byPath = new Map<string, ReliabilityManifest>();
  const byWorkspace = new Map<Id, ReliabilityManifest>();
  for (const manifest of list) {
    if (manifest.path) byPath.set(manifest.path, manifest);
    if (manifest.workspace) byWorkspace.set(manifest.workspace, manifest);
  }
  const root = byPath.get("package.json");
  const out = new Map<Id, EffectMajorVersion>();
  for (const workspace of [...workspaces].sort((a, b) => compareText(a.id, b.id))) {
    const candidates = [byWorkspace.get(workspace.id), workspace.manifest.path ? byPath.get(workspace.manifest.path) : undefined, root];
    for (const manifest of candidates) {
      const specs = effectSpecs(manifest);
      if (specs.length === 0) continue;
      const versions = specs.map(effectMajorFromVersionSpec).filter((major): major is EffectMajorVersion => major !== undefined);
      const unique = [...new Set(versions)];
      if (unique.length === 1) out.set(workspace.id, unique[0] as EffectMajorVersion);
      break;
    }
  }
  return out;
}

/** Call patterns this pack needs retained by the summarizer. They emit no entities and no user-facing facts. */
export const reliabilityExtractor = defineExtractor({
  name: "reliability",
  version: "1",
  description: "Call retention patterns for deterministic timeout and Effect reliability checks",
  sinks: [
    ...["tryPromise", "promise", "runPromise", "runPromiseWith", "runPromiseExit", "runSync", "runFork", "forkDaemon", "forkDetach", "forkScoped", "catch", "catchAll", "catchAllCause", "ignore", "gen", "fn", "fnUntraced", "addFinalizer", "acquireRelease", "orDie"].flatMap((name) => [
      { id: `effect-${name.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`)}`, module: "effect", callee: `**.${name}`, fact: "reliability.effect", follow: false, matchByName: false },
    ]),
    ...["effect", "scoped"].map((name) => ({ id: `layer-${name}`, module: "effect", callee: `**.Layer.${name}`, fact: "reliability.layer", follow: false, matchByName: false })),
    ...["readFileSync", "writeFileSync", "watch"].map((name) => ({ id: `fs-${name.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`)}`, module: ["fs", "node:fs"], callee: `**.${name}`, fact: "reliability.fs", follow: false, matchByName: false })),
    ...["spawn", "spawnSync", "exec", "execSync", "execFile", "execFileSync", "fork"].map((name) => ({ id: `child-process-${name.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`)}`, module: ["child_process", "node:child_process"], callee: `**.${name}`, fact: "reliability.process", follow: false, matchByName: false })),
    { id: "react-use-effect", module: "react", callee: "**.useEffect", fact: "reliability.react", follow: false, matchByName: false },
    { id: "listener-on", callee: "**.on", fact: "reliability.listener", follow: false },
    { id: "listener-add-event-listener", callee: "**.addEventListener", fact: "reliability.listener", follow: false },
    { id: "global-set-interval", callee: "setInterval", fact: "reliability.resource", follow: false },
    { id: "global-web-socket", callee: "WebSocket", fact: "reliability.resource", follow: false },
    { id: "node-create-server", module: ["http", "node:http", "https", "node:https", "net", "node:net"], callee: "**.createServer", fact: "reliability.resource", follow: false, matchByName: false },
  ],
  async link(ctx) {
    if (!ctx.program || !ctx.addFinding) return;
    const manifests: ReliabilityManifest[] = [];
    for (const workspace of ctx.workspaces) {
      if (!workspace.manifest.path.endsWith("package.json")) continue;
      try {
        const parsed = JSON.parse(await ctx.readFile(workspace.manifest.path)) as ReliabilityManifest;
        manifests.push({ ...parsed, path: workspace.manifest.path, workspace: workspace.id });
      } catch {
        // Ignore unreadable or non-JSON manifests.
      }
    }
    const findings = auditReliability({
      program: ctx.program,
      workspaces: ctx.workspaces,
      manifests,
      ...(ctx.entities ? { entities: ctx.entities } : {}),
      ...(ctx.links ? { links: ctx.links } : {}),
    });
    for (const item of findings) {
      const workspace = item.workspace ?? ctx.workspaceOf(item.location.path);
      const evidence: RuleEvidence[] = item.evidence.map((entry) => ({
        text: entry.value !== undefined ? `${entry.label}: ${String(entry.value)}` : entry.label,
        ...(entry.location ? { path: entry.location.path, ...(entry.location.line !== undefined ? { line: entry.location.line } : {}) } : {}),
      }));
      const candidate: FindingCandidate = {
        id: item.id,
        check: item.check,
        tier: item.severity,
        basis: item.basis,
        severity: findingSeverity(item.severity),
        title: item.title,
        why: item.why,
        fix: item.fix,
        ...(item.docs ? { docs: item.docs } : {}),
        location: item.location,
        ...(workspace ? { workspace } : {}),
        ...(item.entity ? { entity: item.entity } : {}),
        evidence,
        ...(item.peers ? { peers: { comply: item.peers.conforming, total: item.peers.total, samples: [] } } : {}),
      };
      ctx.addFinding(candidate);
    }
  },
});

/**
 * Runs the deterministic Tier 2 Timeouts & Effect Reliability pack.
 * The result is sorted in code-point order and depends only on the input context.
 */
export function auditReliability(context: ReliabilityContext): ReliabilityFinding[] {
  const program = context.program;
  const calls = [...program.calls()].sort(compareCalls);
  const functions = program.functions();
  const effectMajor = effectMajorResolver(context);
  const reachability = normalizeReachability(context, calls);
  const findings: ReliabilityFinding[] = [];
  const emit = (input: Omit<ReliabilityFinding, "id" | "tier">): void => {
    findings.push({ id: findingId(input.check, input.location, input.entity), tier: 2, ...input });
  };

  const effectContexts = collectFunctionContexts(program, calls, functions, (name) => isEffectCallee(name, ["gen", "fn", "fnUntraced"]));
  const effectFunctions = new Set<string>();
  for (const effectContext of effectContexts) for (const key of effectContext.functions) effectFunctions.add(key);
  propagateFunctionContext(program, effectFunctions);

  // effect/uninterruptible-promise
  for (const site of calls) {
    if (!isEffectCallee(site.calleeName, ["tryPromise", "promise"])) continue;
    if (!effectMajor(site.module)) continue;
    const thunks = functionValues(program, site.args[0]);
    for (const thunk of thunks) {
      if (thunk.params.length !== 0) continue;
      const inner = transitiveFunctionCalls(program, thunk.module, thunk.fn);
      const offending = inner.find((call) => isFetchCall(call.calleeName) || spawnMethod(call.calleeName, ALL_SPAWNS) !== undefined);
      if (!offending) continue;
      emit({
        check: "effect/uninterruptible-promise",
        basis: "proven",
        severity: "risk",
        title: "Effect promise wrapper cannot be interrupted",
        why: "The thunk does not accept Effect's AbortSignal, but starts a fetch or child process that can outlive interruption of the Effect.",
        fix: "Accept the signal parameter and pass it to fetch or the child-process options (or use an Effect-native resource).",
        docs: "https://effect.website/docs/",
        location: site.source,
        ...(workspaceOf(program, site.module) ? { workspace: workspaceOf(program, site.module) } : {}),
        evidence: [
          { label: "effect-call", location: site.source, value: tail(site.calleeName) },
          { label: "uninterruptible-work", location: offending.source, value: tail(offending.calleeName) },
        ],
      });
      break;
    }
  }

  // runtime/blocking-sync-in-handler
  for (const site of calls) {
    if (!isBlockingSync(site.calleeName)) continue;
    if (site.fn === undefined || !reachability.handler.has(fnKey(site.module, site.fn))) continue;
    emit({
      check: "runtime/blocking-sync-in-handler",
      basis: "proven",
      severity: "risk",
      title: "Synchronous blocking API is reachable from a request handler",
      why: "The call graph reaches this synchronous filesystem or child-process API from an HTTP, RPC, or IPC handler, so one request can stall the runtime event loop.",
      fix: "Use the asynchronous API and containment of errors in the handler, or move the work outside the request path.",
      docs: "https://nodejs.org/api/child_process.html",
      location: site.source,
      ...(workspaceOf(program, site.module) ? { workspace: workspaceOf(program, site.module) } : {}),
      evidence: [{ label: "blocking-call", location: site.source, value: tail(site.calleeName) }],
    });
  }

  // effect/runtime-escape
  for (const site of calls) {
    if (!isEffectCallee(site.calleeName, ["runPromise", "runSync", "runFork"])) continue;
    if (!effectMajor(site.module)) continue;
    if (site.fn === undefined) continue;
    const key = fnKey(site.module, site.fn);
    if (!effectFunctions.has(key)) continue;
    emit({
      check: "effect/runtime-escape",
      basis: "proven",
      severity: "defect",
      title: "Effect runtime is escaped inside Effect code",
      why: "Running an Effect with runPromise, runSync, or runFork inside Effect construction/handler code detaches it from interruption, supervision, and scoped resource lifetime.",
      fix: "Compose the inner Effect with yield*/flatMap instead of running it, or move the runtime entry point to the application boundary.",
      docs: "https://effect.website/docs/",
      location: site.source,
      ...(workspaceOf(program, site.module) ? { workspace: workspaceOf(program, site.module) } : {}),
      evidence: [{ label: "runtime-escape", location: site.source, value: tail(site.calleeName) }],
    });
  }

  auditSwallowedContractErrors(context, effectMajor, emit);
  auditUnboundedSpawns(context, calls, emit);
  auditUnboundedFetches(context, calls, emit);
  auditLayerResources(program, calls, functions, effectMajor, emit);
  auditReactListeners(program, calls, functions, emit);
  auditSchemaDrift(context, emit);

  return findings.sort((a, b) => compareText(a.check, b.check) || compareText(a.location.path, b.location.path) || (a.location.line ?? 0) - (b.location.line ?? 0) || (a.location.column ?? 0) - (b.location.column ?? 0) || compareText(a.id, b.id));
}

function auditSwallowedContractErrors(
  context: ReliabilityContext,
  effectMajor: (module: string) => EffectMajorVersion | undefined,
  emit: (input: Omit<ReliabilityFinding, "id" | "tier">) => void,
): void {
  const program = context.program;
  const entities = new Map((context.entities ?? []).map((entity) => [entity.id, entity]));
  for (const link of [...(context.links ?? [])].sort(compareLinks)) {
    if (!link.handler || (link.role !== "handle" && link.role !== "define")) continue;
    const entity = entities.get(link.entity);
    if (!entity || entity.kind !== "rpc" || !entity.error) continue;
    const major = effectMajor(link.source.path);
    if (!major) continue;
    for (const result of handlerResults(program, link.handler)) {
      const { operators } = unwrapPipe(result, (value) => program.calleeName(value));
      const terminal = operators[operators.length - 1];
      if (!terminal) continue;
      const name = program.calleeName(terminal.callee);
      const catchNames = major === 3 ? ["catchAll", "catchAllCause"] : ["catch", "catchAllCause"];
      if (!isEffectCallee(name, catchNames)) continue;
      const callbacks = functionValues(program, terminal.args[0]);
      for (const callback of callbacks) {
        const returned = returnValues(program, callback);
        if (!returned.some((value) => isEffectVoidOrOrDie(program, value))) continue;
        const location = terminal.source ?? link.source;
        emit({
          check: "effect/swallowed-contract-error",
          basis: "proven",
          severity: "defect",
          title: "RPC handler swallows its declared contract error",
          why: "The RPC contract declares a typed error, but the terminal catch operator replaces every failure with Effect.void or Effect.orDie, so callers cannot observe the contract error.",
          fix: "Map the failure into the declared error schema or let it propagate through the RPC error channel; do not discard it in the terminal catch.",
          docs: "https://effect.website/docs/",
          location,
          ...(entity.workspace ? { workspace: entity.workspace } : {}),
          entity: entity.id,
          evidence: [
            { label: "terminal-catch", location, value: tail(name) },
            { label: "contract-error", location: entity.source, value: entity.name },
          ],
        });
        break;
      }
    }
  }
}

function auditUnboundedSpawns(context: ReliabilityContext, calls: readonly CallSite[], emit: (input: Omit<ReliabilityFinding, "id" | "tier">) => void): void {
  const program = context.program;
  const groups = new Map<string, Array<{ site: CallSite; bounded: boolean; workspace?: Id }>>();
  for (const site of calls) {
    const method = spawnMethod(site.calleeName, ASYNC_SPAWNS);
    if (!method || !nonBrowser(context, site.module)) continue;
    const bounded = objectHasAnyKey(program, childProcessOptions(program, site, method), ["timeout", "signal"]);
    const workspace = workspaceOf(program, site.module);
    const key = workspace ?? "";
    let list = groups.get(key);
    if (!list) groups.set(key, (list = []));
    list.push({ site, bounded, ...(workspace ? { workspace } : {}) });
  }
  for (const group of [...groups.values()].sort((a, b) => compareText(a[0]?.workspace ?? "", b[0]?.workspace ?? ""))) {
    const conforming = group.filter((item) => item.bounded).length;
    if (group.length < 5 || conforming * 5 < group.length * 4) continue;
    const peers = { total: group.length, conforming, failing: group.length - conforming, ratio: conforming / group.length };
    for (const item of group.filter((entry) => !entry.bounded)) {
      emit({
        check: "timeout/unbounded-spawn",
        basis: "convention",
        severity: "risk",
        title: "Child process has no timeout or abort signal",
        why: "Most child-process spawns in this workspace set a timeout or signal; this outlier can wait forever when the child hangs.",
        fix: "Pass a timeout or an AbortSignal in the child-process options.",
        docs: "https://nodejs.org/api/child_process.html",
        location: item.site.source,
        ...(item.workspace ? { workspace: item.workspace } : {}),
        evidence: [{ label: "spawn", location: item.site.source, value: tail(item.site.calleeName) }],
        peers,
      });
    }
  }
}

function auditUnboundedFetches(context: ReliabilityContext, calls: readonly CallSite[], emit: (input: Omit<ReliabilityFinding, "id" | "tier">) => void): void {
  const program = context.program;
  const groups = new Map<string, Array<{ site: CallSite; bounded: boolean; workspace?: Id }>>();
  for (const site of calls) {
    if (!isFetchCall(site.calleeName) || !nonBrowser(context, site.module)) continue;
    const bounded = objectHasAnyKey(program, site.args[1], ["signal"]);
    const workspace = workspaceOf(program, site.module);
    const key = workspace ?? "";
    let list = groups.get(key);
    if (!list) groups.set(key, (list = []));
    list.push({ site, bounded, ...(workspace ? { workspace } : {}) });
  }
  for (const group of [...groups.values()].sort((a, b) => compareText(a[0]?.workspace ?? "", b[0]?.workspace ?? ""))) {
    const conforming = group.filter((item) => item.bounded).length;
    if (group.length < 5 || conforming * 5 < group.length * 4) continue;
    const peers = { total: group.length, conforming, failing: group.length - conforming, ratio: conforming / group.length };
    for (const item of group.filter((entry) => !entry.bounded)) {
      emit({
        check: "timeout/unbounded-fetch",
        basis: "convention",
        severity: "risk",
        title: "Server-side fetch has no abort signal",
        why: "Most fetch calls in this workspace pass an AbortSignal; this outlier can remain open indefinitely when the remote peer stalls.",
        fix: "Pass an AbortSignal (for example from AbortSignal.timeout or the request cancellation scope) in the fetch options.",
        docs: "https://developer.mozilla.org/en-US/docs/Web/API/fetch",
        location: item.site.source,
        ...(item.workspace ? { workspace: item.workspace } : {}),
        evidence: [{ label: "fetch", location: item.site.source }],
        peers,
      });
    }
  }
}

function auditLayerResources(
  program: ProgramView,
  calls: readonly CallSite[],
  functions: readonly ReturnType<ProgramView["functions"]>[number][],
  effectMajor: (module: string) => EffectMajorVersion | undefined,
  emit: (input: Omit<ReliabilityFinding, "id" | "tier">) => void,
): void {
  const layers = collectFunctionContexts(program, calls, functions, (name) => isEffectCallee(name, ["Layer.effect", "Layer.scoped"]), undefined, true);
  if (layers.length === 0) return;
  const layerCalls = layers.map((layer) => ({ layer, calls: calls.filter((site) => site.fn !== undefined && layer.functions.has(fnKey(site.module, site.fn))) }));
  const managedByLayer = new Map<string, boolean>();
  for (const item of layerCalls) {
    managedByLayer.set(
      item.layer.id,
      item.calls.some((site) => isEffectCallee(site.calleeName, ["addFinalizer", "acquireRelease"])),
    );
  }

  // effect/unmanaged-fiber-in-layer, gated by the workspace norm of scoped forks.
  interface FiberItem {
    site: CallSite;
    layer: FunctionContext;
    managed: boolean;
    workspace?: Id;
  }
  const fibers: FiberItem[] = [];
  for (const item of layerCalls) {
    for (const site of item.calls) {
      const major = effectMajor(site.module);
      if (!major) continue;
      const unmanagedName = major === 3 ? "forkDaemon" : "forkDetach";
      const workspace = workspaceOf(program, site.module);
      if (isEffectCallee(site.calleeName, ["forkScoped"])) fibers.push({ site, layer: item.layer, managed: true, ...(workspace ? { workspace } : {}) });
      else if (!managedByLayer.get(item.layer.id) && isEffectCallee(site.calleeName, [unmanagedName]) && site.discarded === true) fibers.push({ site, layer: item.layer, managed: false, ...(workspace ? { workspace } : {}) });
    }
  }
  const fiberGroups = groupByWorkspace(fibers);
  for (const group of fiberGroups.values()) {
    const conforming = group.filter((item) => item.managed).length;
    if (group.length < 5 || conforming * 5 < group.length * 4) continue;
    const peers = { total: group.length, conforming, failing: group.length - conforming, ratio: conforming / group.length };
    for (const item of group.filter((entry) => !entry.managed)) {
      emit({
        check: "effect/unmanaged-fiber-in-layer",
        basis: "convention",
        severity: "risk",
        title: "Detached fiber in a layer is unmanaged",
        why: "The fiber result is discarded inside a Layer without a finalizer, while this workspace's layer fibers are normally scoped; the fiber can outlive the layer it was created for.",
        fix: "Use a scoped fork or keep the fiber and interrupt it with Effect.addFinalizer when the layer closes.",
        docs: "https://effect.website/docs/",
        location: item.site.source,
        ...(item.workspace ? { workspace: item.workspace } : {}),
        evidence: [
          { label: "detached-fork", location: item.site.source, value: tail(item.site.calleeName) },
          { label: "layer", location: item.layer.source },
        ],
        peers,
      });
    }
  }

  // effect/unreleased-resource-in-layer
  for (const item of layerCalls) {
    if (managedByLayer.get(item.layer.id)) continue;
    for (const site of item.calls) {
      if (!effectMajor(site.module)) continue;
      if (!isLayerResource(site.calleeName)) continue;
      const workspace = workspaceOf(program, site.module);
      emit({
        check: "effect/unreleased-resource-in-layer",
        basis: "convention",
        severity: "risk",
        title: "Resource created in a layer has no release hook",
        why: "The resource is created inside Layer.effect/Layer.scoped, but the layer neither uses Effect.acquireRelease nor registers Effect.addFinalizer, so shutdown can leak it.",
        fix: "Create it with Effect.acquireRelease or register a finalizer that closes, stops, or kills the resource.",
        docs: "https://effect.website/docs/",
        location: site.source,
        ...(workspace ? { workspace } : {}),
        evidence: [
          { label: "resource", location: site.source, value: tail(site.calleeName) },
          { label: "layer", location: item.layer.source },
        ],
      });
    }
  }
}

function auditReactListeners(
  program: ProgramView,
  calls: readonly CallSite[],
  functions: readonly ReturnType<ProgramView["functions"]>[number][],
  emit: (input: Omit<ReliabilityFinding, "id" | "tier">) => void,
): void {
  const contexts = collectFunctionContexts(program, calls, functions, (name) => isReactCallee(name, "useEffect"), 0);
  for (const effectContext of contexts) {
    for (const callback of contextRootFunctions(functions, effectContext)) {
      const returned = program.returns({ kind: "function", module: callback.module, fn: callback.fn, params: callback.params });
      const noReturn = returned.kind === "unknown" && returned.name === undefined;
      if (!noReturn) continue;
      for (const site of program.functionCalls(callback.module, callback.fn, true)) {
        if (!isListenerCall(site.calleeName)) continue;
        const workspace = workspaceOf(program, site.module);
        emit({
          check: "react/uncleaned-effect-listener",
          basis: "proven",
          severity: "risk",
          title: "React effect registers a listener without cleanup",
          why: "The useEffect callback registers .on/addEventListener and returns no cleanup function, so every remount can add another listener.",
          fix: "Return a cleanup function from useEffect that removes exactly the listener it registered.",
          docs: "https://react.dev/reference/react/useEffect",
          location: site.source,
          ...(workspace ? { workspace } : {}),
          evidence: [{ label: "listener", location: site.source, value: tail(site.calleeName) }],
        });
      }
    }
  }
}

function auditSchemaDrift(context: ReliabilityContext, emit: (input: Omit<ReliabilityFinding, "id" | "tier">) => void): void {
  const entities = context.entities ?? [];
  const schemas = entities.filter((entity): entity is Extract<RefEntity, { kind: "schema" }> => entity.kind === "schema" && entity.workspace !== undefined);
  if (schemas.length < 2) return;
  const schemaIds = new Set(schemas.map((entity) => entity.id));
  const references = new Map<Id, Set<Id>>();
  for (const entity of entities) {
    if (!isContractKind(entity.kind)) continue;
    for (const shape of entityShapes(entity)) {
      for (const target of shapeTargets(shape)) {
        if (!schemaIds.has(target)) continue;
        let set = references.get(target);
        if (!set) references.set(target, (set = new Set()));
        set.add(entity.id);
      }
    }
  }
  for (const flow of context.flows ?? []) {
    for (const step of flow.steps) {
      if (!step.payload) continue;
      for (const target of shapeTargets(step.payload)) {
        if (!schemaIds.has(target)) continue;
        let set = references.get(target);
        if (!set) references.set(target, (set = new Set()));
        set.add(flow.id);
      }
    }
  }
  const byName = new Map<string, typeof schemas>();
  for (const schema of schemas) {
    let list = byName.get(schema.name);
    if (!list) byName.set(schema.name, (list = []));
    list.push(schema);
  }
  for (const name of [...byName.keys()].sort(compareText)) {
    const group = [...(byName.get(name) ?? [])].sort((a, b) => compareText(a.id, b.id));
    for (let leftIndex = 0; leftIndex < group.length; leftIndex++) {
      for (let rightIndex = leftIndex + 1; rightIndex < group.length; rightIndex++) {
        const left = group[leftIndex] as (typeof group)[number];
        const right = group[rightIndex] as (typeof group)[number];
        if (!left.workspace || !right.workspace || left.workspace === right.workspace) continue;
        const leftHash = left.shapeHash ?? computeShapeHash(left.shape);
        const rightHash = right.shapeHash ?? computeShapeHash(right.shape);
        if (leftHash === rightHash) continue;
        const shared = [...(references.get(left.id) ?? [])].filter((id) => references.get(right.id)?.has(id)).sort(compareText);
        if (shared.length === 0) continue;
        const contract = shared[0] as Id;
        emit({
          check: "schema/cross-workspace-drift",
          basis: "proven",
          severity: "risk",
          title: "Same-named schemas differ across workspaces",
          why: `Schema "${name}" has different shapes in two workspaces while contract ${contract} references both, making serialization depend on which workspace produced the value.`,
          fix: "Share one schema package or version the contract so producers and consumers agree on a single shape.",
          docs: "https://effect.website/docs/",
          location: left.source,
          workspace: left.workspace,
          entity: left.id,
          evidence: [
            { label: "left-schema", location: left.source, value: left.id },
            { label: "right-schema", location: right.source, value: right.id },
            { label: "shared-contract", value: contract },
          ],
        });
      }
    }
  }
}

// -----------------------------------------------------------------------------
// Call classification
// -----------------------------------------------------------------------------

function effectMajorResolver(context: ReliabilityContext): (module: string) => EffectMajorVersion | undefined {
  let map: ReadonlyMap<Id, EffectMajorVersion>;
  let fallback: EffectMajorVersion | undefined;
  if (typeof context.effectMajor === "number") {
    fallback = context.effectMajor;
    map = new Map();
  } else if (context.effectMajor instanceof Map) {
    map = context.effectMajor;
  } else {
    map = detectEffectMajorVersions(context.workspaces ?? [], context.manifests);
    const versions = [...map.values()];
    const manifests = manifestList(context.manifests);
    if (versions.length === 0 && manifests.length > 0) {
      const all = manifests.flatMap(effectSpecs).map(effectMajorFromVersionSpec).filter((major): major is EffectMajorVersion => major !== undefined);
      const unique = [...new Set(all)];
      if (unique.length === 1) fallback = unique[0];
    } else if (new Set(versions).size === 1) {
      fallback = versions[0];
    }
  }
  return (module) => {
    const workspace = workspaceOf(context.program, module);
    if (workspace && map.has(workspace)) return map.get(workspace);
    return fallback;
  };
}

function normalizeReachability(context: ReliabilityContext, calls: readonly CallSite[]): Reachability {
  if (context.reachability) {
    const handler = new Set<string>();
    const startup = new Set<string>();
    const entries = Array.isArray(context.reachability) ? context.reachability : [...context.reachability.values()];
    for (const entry of entries) {
      if (entry.module === undefined || entry.fn === undefined) continue;
      const key = fnKey(entry.module, entry.fn);
      if (entry.request) handler.add(key);
      if (entry.startup || entry.startupOnly) startup.add(key);
    }
    return { handler, startup };
  }
  return computeReachability(context.program, context.links ?? [], calls);
}

function computeReachability(program: ProgramView, links: readonly ReliabilityLink[], calls: readonly CallSite[]): Reachability {
  const handler = new Set<string>();
  const startup = new Set<string>();
  const visit = (module: string, fn: number, out: Set<string>): void => {
    const key = fnKey(module, fn);
    if (out.has(key)) return;
    out.add(key);
    for (const call of program.functionCalls(module, fn, true)) {
      for (const target of callTargets(program, call)) visit(target.module, target.fn, out);
    }
  };
  for (const link of [...links].sort(compareLinks)) {
    if (!link.handler || (link.role !== "handle" && link.role !== "define")) continue;
    const target = findFunctionValue(program, link.handler);
    if (target) visit(target.module, target.fn, handler);
  }
  for (const site of calls) {
    if (site.fn !== undefined) continue;
    for (const target of callTargets(program, site)) visit(target.module, target.fn, startup);
  }
  return { handler, startup };
}

function callTargets(program: ProgramView, call: CallSite): FnTarget[] {
  const value = program.deref(call.callee);
  return value.kind === "function" ? [{ module: value.module, fn: value.fn }] : [];
}


/** Direct and lexically nested calls of a function plus calls in local functions it invokes. */
function transitiveFunctionCalls(program: ProgramView, module: string, fn: number): CallSite[] {
  const out: CallSite[] = [];
  const seen = new Set<string>();
  const queue: FnTarget[] = [{ module, fn }];
  while (queue.length > 0) {
    const current = queue.shift() as FnTarget;
    const key = fnKey(current.module, current.fn);
    if (!seen.add(key)) continue;
    for (const call of program.functionCalls(current.module, current.fn, true)) {
      out.push(call);
      for (const target of callTargets(program, call)) {
        if (!seen.has(fnKey(target.module, target.fn))) queue.push(target);
      }
    }
  }
  return out.sort(compareCalls);
}

function collectFunctionContexts(
  program: ProgramView,
  calls: readonly CallSite[],
  functions: readonly ReturnType<ProgramView["functions"]>[number][],
  owner: (calleeName: string) => boolean,
  argumentIndex?: number,
  propagate = false,
): FunctionContext[] {
  const contexts: FunctionContext[] = [];
  for (const site of [...calls].sort(compareCalls)) {
    if (!owner(site.calleeName)) continue;
    const roots: FnTarget[] = [];
    const args = argumentIndex === undefined ? site.args : [site.args[argumentIndex]];
    for (const arg of args) for (const fn of functionValues(program, arg)) roots.push({ module: fn.module, fn: fn.fn });
    if (roots.length === 0) continue;
    const id = `${site.source.path}:${site.source.line ?? 0}:${site.source.column ?? 0}`;
    const context: FunctionContext = { id, module: site.module, source: site.source, functions: new Set() };
    for (const root of roots.sort(compareTargets)) {
      context.functions.add(fnKey(root.module, root.fn));
      for (const descendant of lexicalDescendants(functions, root)) context.functions.add(fnKey(descendant.module, descendant.fn));
    }
    if (propagate) propagateFunctionContext(program, context.functions);
    contexts.push(context);
  }
  return contexts;
}

function lexicalDescendants(functions: readonly ReturnType<ProgramView["functions"]>[number][], root: FnTarget): FnTarget[] {
  const byParent = new Map<string, Array<ReturnType<ProgramView["functions"]>[number]>>();
  for (const info of functions) {
    if (info.module !== root.module || info.parent === undefined) continue;
    const key = String(info.parent);
    let list = byParent.get(key);
    if (!list) byParent.set(key, (list = []));
    list.push(info);
  }
  const out: FnTarget[] = [];
  const queue: FnTarget[] = [root];
  const seen = new Set<string>([fnKey(root.module, root.fn)]);
  while (queue.length > 0) {
    const current = queue.shift() as FnTarget;
    if (current.module !== root.module) continue;
    for (const child of byParent.get(String(current.fn)) ?? []) {
      const key = fnKey(child.module, child.fn);
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ module: child.module, fn: child.fn });
      queue.push({ module: child.module, fn: child.fn });
    }
  }
  return out.sort(compareTargets);
}

function propagateFunctionContext(program: ProgramView, keys: Set<string>): void {
  const queue = [...keys].map(parseFnKey).filter((target): target is FnTarget => target !== undefined).sort(compareTargets);
  while (queue.length > 0) {
    const current = queue.shift() as FnTarget;
    for (const call of program.functionCalls(current.module, current.fn, true)) {
      for (const target of callTargets(program, call)) {
        const key = fnKey(target.module, target.fn);
        if (keys.has(key)) continue;
        keys.add(key);
        queue.push(target);
      }
    }
  }
}

function contextRootFunctions(
  functions: readonly ReturnType<ProgramView["functions"]>[number][],
  context: FunctionContext,
): Array<{ module: string; fn: number; params: string[] }> {
  const infos = functions.filter((info) => context.functions.has(fnKey(info.module, info.fn)) && info.parent === undefined);
  const nested = functions.filter((info) => context.functions.has(fnKey(info.module, info.fn)));
  const chosen = (infos.length > 0 ? infos : nested).sort((a, b) => compareText(a.module, b.module) || a.fn - b.fn);
  return chosen.map((info) => ({ module: info.module, fn: info.fn, params: [...info.params] }));
}

function functionValues(program: ProgramView, value: StaticValue | undefined, depth = 0): Array<{ module: string; fn: number; params: string[] }> {
  if (!value || depth > 8) return [];
  const resolved = program.deref(value);
  switch (resolved.kind) {
    case "function":
      return [{ module: resolved.module, fn: resolved.fn, params: [...resolved.params] }];
    case "call":
      return [resolved.callee, ...resolved.args].flatMap((inner) => functionValues(program, inner, depth + 1));
    case "member":
      return functionValues(program, resolved.object, depth + 1);
    case "object":
      return resolved.entries.flatMap((entry) => functionValues(program, entry.value, depth + 1));
    case "array":
      return resolved.items.flatMap((item) => functionValues(program, item, depth + 1));
    case "alt":
      return resolved.options.flatMap((option) => functionValues(program, option, depth + 1));
    default:
      return [];
  }
}

function handlerResults(program: ProgramView, handler: StaticValue): StaticValue[] {
  const resolved = program.deref(handler);
  if (resolved.kind === "function") return returnValues(program, resolved);
  if (resolved.kind === "alt") return resolved.options.flatMap((option) => handlerResults(program, option));
  // A handler map entry can itself be the root pipe (`Effect.gen(...).pipe(...)`).
  if (unwrapPipe(resolved, (value) => program.calleeName(value)).operators.length > 0) return [resolved];
  // Wrapped implementations (`Effect.fn(...)(function* ...)`) keep their root function nested.
  const nested = functionValues(program, resolved);
  if (nested.length > 0) return nested.flatMap((fn) => returnValues(program, fn));
  return [resolved];
}

function returnValues(program: ProgramView, fn: { module: string; fn: number; params: string[] }): StaticValue[] {
  const returned = program.returns({ kind: "function", module: fn.module, fn: fn.fn, params: [...fn.params] });
  const resolved = program.deref(returned);
  return resolved.kind === "alt" ? resolved.options : [resolved];
}

function isEffectVoidOrOrDie(program: ProgramView, value: StaticValue): boolean {
  const resolved = program.deref(value);
  if (resolved.kind === "alt") return resolved.options.some((option) => isEffectVoidOrOrDie(program, option));
  if (/(?:^|[.#])(?:Effect\.)?void$/.test(program.calleeName(resolved))) return true;
  if (resolved.kind === "call" && isEffectCallee(program.calleeName(resolved.callee), ["orDie"])) return true;
  return false;
}

function isEffectCallee(name: string, names: readonly string[]): boolean {
  const [module, path] = splitCalleeName(name);
  if (!(module === "effect" || module.startsWith("effect/") || module.startsWith("@effect/"))) return false;
  const dotted = path.split(".");
  const last = dotted[dotted.length - 1] ?? "";
  if (names.includes(last)) return true;
  const compact = dotted.slice(-2).join(".");
  return names.includes(compact);
}

function isReactCallee(name: string, method: string): boolean {
  const [module, path] = splitCalleeName(name);
  return module === "react" && (path === method || path.endsWith(`.${method}`));
}

function isFetchCall(name: string): boolean {
  const [module, path] = splitCalleeName(name);
  return module === "global" && path === "fetch";
}

function spawnMethod(name: string, methods: ReadonlySet<string>): string | undefined {
  const [module, path] = splitCalleeName(name);
  if (!CHILD_PROCESS_MODULES.has(module)) return undefined;
  const last = path.split(".").pop() ?? "";
  return methods.has(last) ? last : undefined;
}

function isBlockingSync(name: string): boolean {
  const [module, path] = splitCalleeName(name);
  const last = path.split(".").pop() ?? "";
  if (CHILD_PROCESS_MODULES.has(module) && (last === "execSync" || last === "spawnSync")) return true;
  return FS_MODULES.has(module) && (last === "readFileSync" || last === "writeFileSync");
}

function isListenerCall(name: string): boolean {
  const [, path] = splitCalleeName(name);
  const last = path.split(".").pop() ?? "";
  return last === "on" || last === "addEventListener";
}

function isLayerResource(name: string): boolean {
  const [module, path] = splitCalleeName(name);
  const last = path.split(".").pop() ?? "";
  if (module === "global" && (last === "setInterval" || last === "WebSocket")) return true;
  if (module === "ws" && last === "WebSocket") return true;
  if (CHILD_PROCESS_MODULES.has(module) && last === "spawn") return true;
  if (FS_MODULES.has(module) && last === "watch") return true;
  return (module === "http" || module === "node:http" || module === "https" || module === "node:https" || module === "net" || module === "node:net") && last === "createServer";
}

/** Options argument for Node child_process calls, accounting for their overloads. */
function childProcessOptions(program: ProgramView, site: CallSite, method: string): StaticValue | undefined {
  if (method === "exec" || method === "execSync") return site.args[1];
  const second = site.args[1] ? program.deref(site.args[1] as StaticValue) : undefined;
  if (second?.kind === "object") return second;
  if (second?.kind === "array") return site.args[2];
  return site.args[2] ?? site.args[1];
}

function nonBrowser(context: ReliabilityContext, module: string): boolean {
  const explicit = context.runtimeOf?.(module);
  if (explicit) return NON_BROWSER_RUNTIMES.has(explicit);
  const workspaceId = workspaceOf(context.program, module);
  const workspace = (context.workspaces ?? []).find((entry) => entry.id === workspaceId);
  if (!workspace || workspace.runtimes.length === 0) return true;
  if (workspace.runtimes.every((runtime) => runtime === "browser" || runtime === "electron-renderer")) return false;
  return workspace.runtimes.some((runtime) => NON_BROWSER_RUNTIMES.has(runtime)) || workspace.runtimes.every((runtime) => runtime === "unknown");
}

function objectHasAnyKey(program: ProgramView, value: StaticValue | undefined, keys: readonly string[]): boolean {
  const resolved = value ? program.deref(value) : undefined;
  if (!resolved) return false;
  if (resolved.kind === "alt") return resolved.options.some((option) => objectHasAnyKey(program, option, keys));
  if (resolved.kind !== "object") return false;
  return keys.some((key) => getEntry(resolved, key) !== undefined);
}

function isContractKind(kind: RefEntity["kind"]): boolean {
  return kind === "rpc" || kind === "http-route" || kind === "ipc-channel" || kind === "mcp-tool" || kind === "mcp-resource" || kind === "mcp-prompt";
}

function entityShapes(entity: RefEntity): TypeShape[] {
  const record = entity as unknown as Record<string, unknown>;
  return ["input", "output", "error", "body", "query", "response", "payload", "shape"].filter((key): key is string => isTypeShape(record[key])).map((key) => record[key] as TypeShape);
}

function isTypeShape(value: unknown): value is TypeShape {
  return typeof value === "object" && value !== null && typeof (value as { kind?: unknown }).kind === "string";
}

function shapeTargets(shape: TypeShape): Id[] {
  const out = new Set<Id>();
  const visit = (value: TypeShape): void => {
    switch (value.kind) {
      case "ref":
        if (value.target) out.add(value.target);
        return;
      case "object":
        value.fields.forEach((field) => visit(field.type));
        if (value.additional) visit(value.additional);
        return;
      case "array":
        visit(value.element);
        return;
      case "tuple":
        value.elements.forEach(visit);
        return;
      case "union":
      case "intersection":
        value.members.forEach(visit);
        return;
      case "record":
        visit(value.key);
        visit(value.value);
        return;
      default:
        return;
    }
  };
  visit(shape);
  return [...out].sort(compareText);
}

function groupByWorkspace<T extends { workspace?: Id }>(items: readonly T[]): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const key = item.workspace ?? "";
    let list = groups.get(key);
    if (!list) groups.set(key, (list = []));
    list.push(item);
  }
  return new Map([...groups.entries()].sort(([a], [b]) => compareText(a, b)));
}

function workspaceOf(program: ProgramView, module: string): Id | undefined {
  return program.workspaceOf(module);
}

function tail(name: string): string {
  return splitCalleeName(name)[1].split(".").pop() ?? name;
}

function fnKey(module: string, fn: number): string {
  return `${module}\0${fn}`;
}

function parseFnKey(key: string): FnTarget | undefined {
  const index = key.lastIndexOf("\0");
  if (index < 0) return undefined;
  const fn = Number(key.slice(index + 1));
  return Number.isInteger(fn) ? { module: key.slice(0, index), fn } : undefined;
}

function findingId(check: string, location: SourceRef, entity?: Id): string {
  return `${check}:${hashValue([check, location.path, location.line ?? 0, location.column ?? 0, entity ?? ""])}`;
}

function compareCalls(a: CallSite, b: CallSite): number {
  return compareText(a.source.path, b.source.path) || (a.source.line ?? 0) - (b.source.line ?? 0) || (a.source.column ?? 0) - (b.source.column ?? 0) || compareText(a.calleeName, b.calleeName);
}

function compareLinks(a: EntityLink, b: EntityLink): number {
  return compareText(a.entity, b.entity) || compareText(a.source.path, b.source.path) || (a.source.line ?? 0) - (b.source.line ?? 0) || (a.source.column ?? 0) - (b.source.column ?? 0);
}

function compareTargets(a: FnTarget, b: FnTarget): number {
  return compareText(a.module, b.module) || a.fn - b.fn;
}

/** Code-point ascending comparison (not locale-dependent, not UTF-16 surrogate order). */
function compareText(a: string, b: string): number {
  const aa = [...a];
  const bb = [...b];
  const length = Math.min(aa.length, bb.length);
  for (let index = 0; index < length; index++) {
    const ac = aa[index]?.codePointAt(0) ?? 0;
    const bc = bb[index]?.codePointAt(0) ?? 0;
    if (ac !== bc) return ac - bc;
  }
  return aa.length - bb.length;
}
