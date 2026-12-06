import { createHash } from "node:crypto";
import type { Id, Runtime, Severity, SourceRef } from "./core.js";
import type { EnvVarEntity, HttpRouteEntity, IpcChannelEntity, RefEntity } from "./entities.js";
import { externalRpcScopes, isExternalRpcScope, layerViolations, layeredWorkspaceEdges } from "./insights.js";
import type { RuleEvidence } from "./rules.js";
import type { TypeShape } from "./shape.js";
import type { Snapshot } from "./snapshot.js";
import type { Workspace } from "./graph.js";

/** Finding tiers: proven defects, risky structural problems, and hygiene opportunities. */
export const FINDING_TIERS = ["defect", "risk", "hygiene"] as const;
export type FindingTier = (typeof FINDING_TIERS)[number];

/** Whether a finding is proven from static facts or inferred from a repository convention. */
export const FINDING_BASES = ["proven", "convention"] as const;
export type FindingBasis = (typeof FINDING_BASES)[number];

export interface FindingPeerStats {
  comply: number;
  total: number;
  samples: SourceRef[];
}

export interface FindingHistory {
  hotspot: boolean;
  fixes: number;
}

/** A deterministic, evidence-backed problem found in a snapshot. */
export interface Finding {
  id: string;
  check: string;
  tier: FindingTier;
  basis: FindingBasis;
  severity: Severity;
  title: string;
  why: string;
  fix: string;
  docs?: string;
  location: SourceRef;
  workspace?: Id;
  entity?: Id;
  evidence: RuleEvidence[];
  peers?: FindingPeerStats;
  history?: FindingHistory;
}

/** User suppression from `findings.ignore` in the config. */
export interface FindingIgnoreRule {
  check: string;
  path?: string;
  reason: string;
}

/**
 * A finding before the hard gates. `key`, `receiver`, and `unresolved` are internal
 * provenance used by the gates and are stripped from the emitted snapshot.
 */
export interface FindingCandidate extends Finding {
  key?: string;
  receiver?: string;
  unresolved?: boolean;
}

export interface FindingGateContext {
  /** Workspaces of the snapshot, used to exclude test, tooling, and docs code. */
  workspaces?: readonly Workspace[];
  /** Total candidate sites per check, for the self-calibrating noise budget. */
  candidateTotals?: Readonly<Record<string, number>>;
  /** Configured suppressions (`findings.ignore`). */
  ignore?: readonly FindingIgnoreRule[];
}

/** Minimal shape of an extractor fact needed for proven cross-checks. */
export interface FindingFact {
  type: string;
  key: string;
  source: SourceRef;
  workspace?: Id;
  data?: Record<string, unknown>;
}

export interface SynthesizeFindingsOptions {
  ignore?: readonly FindingIgnoreRule[];
  /** Extractor facts retained by the engine for checks that are about call sites rather than entities. */
  facts?: readonly FindingFact[];
  /** Additional finding candidates emitted by extractors during the link phase (filtered through the same hard gates). */
  extra?: readonly FindingCandidate[];
  /** Config-shaped alternative to `ignore`. */
  findings?: { ignore?: readonly FindingIgnoreRule[] };
}

export const FINDING_SEVERITY: Record<FindingTier, Severity> = { defect: "error", risk: "warning", hygiene: "info" };

/** Severity assigned by tier (`defect` → error, `risk` → warning, `hygiene` → info). */
export function findingSeverity(tier: FindingTier): Severity {
  return FINDING_SEVERITY[tier];
}

const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const nonEmpty = (value: string | undefined) => value !== undefined && value.trim() !== "";

/**
 * Stable, line-number-independent finding ID:
 * `${check}/` plus the first 12 lowercase hex characters of SHA-256 over
 * `path + symbol + key` (exactly concatenated, UTF-8).
 */
export function computeFindingId(check: string, path: string, symbol: string, key: string): string {
  return `${check}/${createHash("sha256").update(path + symbol + key, "utf8").digest("hex").slice(0, 12)}`;
}

function isUnknown(value: string | undefined): boolean {
  if (value === undefined) return false;
  const normalized = value.trim().toLowerCase();
  return normalized === "" || normalized === "unknown" || normalized === "unresolved" || normalized === "<unknown>" || normalized === "<unresolved>";
}

function pathMatches(path: string, pattern: string): boolean {
  if (pattern === path) return true;
  if (!pattern.includes("*")) return false;
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*\*/g, "\u0000").replace(/\*/g, "[^/]*").replace(/\u0000/g, ".*");
  return new RegExp(`^${escaped}$`).test(path);
}

function suppressed(candidate: FindingCandidate, rules: readonly FindingIgnoreRule[]): boolean {
  return rules.some((rule) => (rule.check === "*" || rule.check === candidate.check) && (rule.path === undefined || pathMatches(candidate.location.path, rule.path)));
}

/**
 * Applies the four hard anti-noise gates, then configured suppressions:
 * unresolved keys/receivers, test/tooling/docs locations, weak convention bases,
 * and the per-check noise budget (>20% of at least 5 candidate sites).
 */
export function applyFindingGates(candidates: readonly FindingCandidate[], context: FindingGateContext = {}): Finding[] {
  const excluded = new Set<Id>();
  for (const workspace of context.workspaces ?? []) {
    if (workspace.role === "test" || workspace.role === "tooling" || workspace.role === "docs") excluded.add(workspace.id);
  }
  const fired = new Map<string, number>();
  for (const candidate of candidates) fired.set(candidate.check, (fired.get(candidate.check) ?? 0) + 1);
  const ignore = context.ignore ?? [];
  const out: Finding[] = [];
  const seenIds = new Set<string>();
  const workspaceOfPath = (path: string): Id | undefined => {
    let best: Workspace | undefined;
    for (const workspace of context.workspaces ?? []) {
      const root = workspace.path.replace(/\/+$/, "");
      if ((root === "." || path === root || path.startsWith(`${root}/`)) && (best === undefined || root.length > best.path.length)) best = workspace;
    }
    return best?.id;
  };
  for (const candidate of candidates) {
    if (candidate.unresolved === true || isUnknown(candidate.key) || isUnknown(candidate.receiver)) continue;
    const locatedWorkspace = workspaceOfPath(candidate.location.path) ?? candidate.workspace;
    if ((locatedWorkspace !== undefined && excluded.has(locatedWorkspace)) || (candidate.workspace !== undefined && excluded.has(candidate.workspace))) continue;
    if (candidate.basis === "convention") {
      const peers = candidate.peers;
      if (!peers || peers.total < 5 || peers.total === 0 || peers.comply / peers.total < 0.8) continue;
    }
    const total = context.candidateTotals?.[candidate.check] ?? 0;
    if (total >= 5 && (fired.get(candidate.check) ?? 0) / total > 0.2) continue;
    if (suppressed(candidate, ignore)) continue;
    if (seenIds.has(candidate.id)) continue;
    seenIds.add(candidate.id);
    const { key: _key, receiver: _receiver, unresolved: _unresolved, ...finding } = candidate;
    out.push(finding);
  }
  return out.sort((a, b) => cmp(a.id, b.id));
}

const CLIENT_RUNTIMES: ReadonlySet<Runtime> = new Set(["browser", "electron-renderer", "react-native"]);
const SERVER_RUNTIMES: ReadonlySet<Runtime> = new Set(["node", "bun", "deno", "edge", "electron-main"]);

/**
 * True when a workspace runs only on the client. Env reads are recorded per workspace, so a
 * workspace that also runs on a server or edge runtime (an SSR app, a Worker bundled with Vite)
 * may read the variable on the server side; that cannot be proven a client read.
 */
function isClientOnly(runtimes: readonly Runtime[]): boolean {
  return runtimes.some((runtime) => CLIENT_RUNTIMES.has(runtime)) && !runtimes.some((runtime) => SERVER_RUNTIMES.has(runtime));
}

function boolAttr(entity: RefEntity, key: string): boolean | undefined {
  const value = entity.attributes?.[key];
  return typeof value === "boolean" ? value : undefined;
}

function numAttr(entity: RefEntity, key: string): number | undefined {
  const value = entity.attributes?.[key];
  return typeof value === "number" ? value : undefined;
}

function roles(entity: IpcChannelEntity): ReadonlySet<string> {
  const raw = entity.attributes?.["roles"];
  return new Set(typeof raw === "string" ? raw.split(",").filter(Boolean) : []);
}

interface Draft {
  check: string;
  tier: FindingTier;
  title: string;
  why: string;
  fix: string;
  location: SourceRef;
  key: string;
  workspace?: Id;
  entity?: Id;
  evidence: RuleEvidence[];
  docs?: string;
  receiver?: string;
  unresolved?: boolean;
}

function materialize(draft: Draft): FindingCandidate {
  const symbol = draft.location.symbol ?? "";
  return {
    id: computeFindingId(draft.check, draft.location.path, symbol, draft.key),
    check: draft.check,
    tier: draft.tier,
    basis: "proven",
    severity: findingSeverity(draft.tier),
    title: draft.title,
    why: draft.why,
    fix: draft.fix,
    ...(draft.docs ? { docs: draft.docs } : {}),
    location: draft.location,
    ...(draft.workspace ? { workspace: draft.workspace } : {}),
    ...(draft.entity ? { entity: draft.entity } : {}),
    evidence: draft.evidence,
    key: draft.key,
    ...(draft.receiver !== undefined ? { receiver: draft.receiver } : {}),
    ...(draft.unresolved !== undefined ? { unresolved: draft.unresolved } : {}),
  };
}

function entityEvidence(entity: RefEntity, text: string): RuleEvidence {
  return { text, path: entity.source.path, ...(entity.source.line !== undefined ? { line: entity.source.line } : {}), entity: entity.id, ...(entity.workspace ? { workspace: entity.workspace } : {}) };
}

function decodeJson<T>(value: unknown): T | undefined {
  if (typeof value !== "string" || value === "") return undefined;
  try {
    return JSON.parse(value) as T;
  } catch {
    return undefined;
  }
}

function staticString(value: unknown): string | undefined {
  if (!value || typeof value !== "object") return undefined;
  const item = value as { kind?: unknown; value?: unknown; undefined?: unknown; quasis?: unknown; exprs?: unknown };
  if (item.kind === "literal" && typeof item.value === "string" && item.undefined !== true) return item.value;
  if (item.kind === "template" && Array.isArray(item.quasis) && Array.isArray(item.exprs)) {
    let out = "";
    for (let index = 0; index < item.quasis.length; index++) {
      out += String(item.quasis[index]);
      if (index < item.exprs.length) {
        const part = staticString(item.exprs[index]);
        if (part === undefined) return undefined;
        out += part;
      }
    }
    return out;
  }
  return undefined;
}

function objectEntry(value: unknown, key: string): unknown {
  if (!value || typeof value !== "object") return undefined;
  const object = value as { kind?: unknown; entries?: unknown };
  if (object.kind !== "object" || !Array.isArray(object.entries)) return undefined;
  for (const entry of object.entries) {
    if (entry && typeof entry === "object" && (entry as { key?: unknown }).key === key) return (entry as { value?: unknown }).value;
  }
  return undefined;
}

function staticBoolean(value: unknown): boolean | undefined {
  if (!value || typeof value !== "object") return undefined;
  const item = value as { kind?: unknown; value?: unknown };
  return item.kind === "literal" && typeof item.value === "boolean" ? item.value : undefined;
}

/** Env prefixes that frameworks inline into client bundles on purpose. */
const PUBLIC_ENV_PREFIX = /^(?:VITE|NEXT_PUBLIC|EXPO_PUBLIC|PUBLIC|REACT_APP)_/;
/** Name fragments that mark secret material even behind a public prefix. */
const SECRET_MATERIAL = /SECRET|PRIVATE_?KEY|PASSWORD|PASSWD|API_?KEY|ACCESS_?KEY|SERVICE_?ACCOUNT|CREDENTIAL|SIGNING_?KEY/i;

function normalizeRoutePath(path: string): string {
  return path.length > 1 ? path.replace(/\/+$/, "") : path;
}

function routePatternMatches(pattern: string, path: string): boolean {
  const a = normalizeRoutePath(pattern).split("/").filter((part) => part !== "");
  const b = normalizeRoutePath(path).split("/").filter((part) => part !== "");
  if (a.length !== b.length) return false;
  return a.every((part, index) => part === b[index] || part === "*" || part.startsWith(":") || part.startsWith("$") || (part.startsWith("[") && part.endsWith("]")));
}

function routePrefix(path: string): string {
  const segments = path.split("/").filter(Boolean);
  return segments.length === 0 ? "/" : `/${segments[0]}`;
}

function isAnyShape(shape: TypeShape | undefined): boolean {
  if (!shape) return false;
  if (shape.kind === "primitive") return shape.name === "any";
  if (shape.kind === "opaque") {
    const normalized = shape.text.replace(/\s/g, "");
    return normalized === "Schema.Any" || normalized === '{kind:"any"}' || normalized === '{kind:"any"}';
  }
  return false;
}

function cleanWorkspaceId(value: Id | undefined): Id | undefined {
  return value === "" ? undefined : value;
}

/** Deterministically synthesizes every proven Tier 1 finding of a snapshot. */
export function synthesizeFindings(snapshot: Snapshot, options: SynthesizeFindingsOptions = {}): Finding[] {
  const drafts: Draft[] = [];
  const candidateTotals: Record<string, number> = {};
  const workspaces = new Map(snapshot.workspaces.map((workspace) => [workspace.id, workspace]));
  const externalScopes = externalRpcScopes(snapshot);
  const add = (draft: Draft) => drafts.push(draft);
  const bump = (check: string, count = 1) => {
    candidateTotals[check] = (candidateTotals[check] ?? 0) + count;
  };

  // IPC wiring and Electron window hardening.
  const ipcChannels = snapshot.entities.filter((entity): entity is IpcChannelEntity => entity.kind === "ipc-channel");
  for (const entity of ipcChannels) {
    const set = roles(entity);
    const invoke = boolAttr(entity, "invoke") ?? set.has("invoke");
    const send = boolAttr(entity, "send") ?? set.has("send");
    const handle = boolAttr(entity, "handle") ?? set.has("handle");
    const listenMain = boolAttr(entity, "listenMain") ?? set.has("listen-main");
    if (invoke) bump("ipc/invoke-without-handler");
    if (invoke || send) bump("ipc/send-handle-mismatch");
    if (invoke && !handle) {
      add({
        check: "ipc/invoke-without-handler",
        tier: "defect",
        title: `IPC invoke \`${entity.channel}\` has no request handler`,
        why: `The renderer invokes \`${entity.channel}\`, but no \`ipcMain.handle\` registration was found${listenMain ? " — only a fire-and-forget \`ipcMain.on\` listener" : ""}.`,
        fix: `Register the channel with \`ipcMain.handle\`, or change the renderer to \`ipcRenderer.send\` when no response is needed.`,
        location: entity.source,
        key: entity.channel,
        entity: entity.id,
        ...(entity.workspace ? { workspace: entity.workspace } : {}),
        evidence: [entityEvidence(entity, `invoke=${invoke}, handle=${handle}, listen-main=${listenMain}`)],
      });
    }
    if ((send && handle && !listenMain) || (invoke && listenMain && !handle)) {
      add({
        check: "ipc/send-handle-mismatch",
        tier: "defect",
        title: `IPC channel \`${entity.channel}\` uses mismatched send/handle verbs`,
        why: send && handle && !listenMain
          ? `The renderer uses fire-and-forget \`send\`, but the main process registers only the request/response \`handle\` verb.`
          : `The renderer awaits \`invoke\`, but the main process registers only the fire-and-forget \`on\` listener.`,
        fix: send && handle && !listenMain ? "Use `ipcRenderer.invoke` for a response, or register `ipcMain.on` for fire-and-forget delivery." : "Use `ipcRenderer.send` for fire-and-forget delivery, or register `ipcMain.handle` for a response.",
        location: entity.source,
        key: entity.channel,
        entity: entity.id,
        ...(entity.workspace ? { workspace: entity.workspace } : {}),
        evidence: [entityEvidence(entity, `send=${send}, invoke=${invoke}, handle=${handle}, listen-main=${listenMain}`)],
      });
    }
  }

  // Contract wiring.
  const contractEntities = snapshot.entities.filter((entity) => entity.kind === "rpc" || entity.kind === "http-route" || entity.kind === "ipc-channel" || entity.kind === "mcp-tool");
  for (const entity of contractEntities) {
    const handlers = numAttr(entity, "handlers");
    const callers = numAttr(entity, "callers");
    if (handlers === undefined || callers === undefined) continue;
    const externalRpc = isExternalRpcScope(entity, externalScopes);
    const internalKind = entity.kind === "rpc" || entity.kind === "ipc-channel";
    const mainToRendererPush = entity.kind === "ipc-channel" && entity.direction === "main-to-renderer";
    if (!mainToRendererPush) bump("contract/called-without-handler");
    if (internalKind && !mainToRendererPush && !externalRpc) bump("contract/uncalled-handler");
    if (handlers === 0 && callers > 0 && (!externalRpc || entity.kind !== "rpc")) {
      add({
        check: "contract/called-without-handler",
        tier: "defect",
        title: `\`${entity.name}\` is called but has no handler`,
        why: `${callers} static caller${callers === 1 ? "" : "s"} reference this ${entity.kind}, while no handler implementation was found.`,
        fix: "Implement and register a handler, or remove the call sites if the contract no longer exists.",
        location: entity.source,
        key: entity.id,
        entity: entity.id,
        ...(entity.workspace ? { workspace: entity.workspace } : {}),
        evidence: [entityEvidence(entity, `handlers=0, callers=${callers}`)],
      });
    } else if (internalKind && !mainToRendererPush && handlers > 0 && callers === 0 && !externalRpc) {
      add({
        check: "contract/uncalled-handler",
        tier: "hygiene",
        title: `\`${entity.name}\` has a handler but no callers`,
        why: `This internal contract is implemented but nothing in the repository calls it.`,
        fix: "Wire a caller, document the external consumer, or remove the unused contract and handler.",
        location: entity.source,
        key: entity.id,
        entity: entity.id,
        ...(entity.workspace ? { workspace: entity.workspace } : {}),
        evidence: [entityEvidence(entity, `handlers=${handlers}, callers=0`)],
      });
    }
  }

  // Layer violations.
  const layered = layeredWorkspaceEdges(snapshot);
  candidateTotals["architecture/layer-violation"] = layered.length;
  const edgeById = new Map(snapshot.graph.edges.map((edge) => [edge.id, edge]));
  for (const violation of layerViolations(snapshot)) {
    const edge = edgeById.get(violation.edge);
    const source = edge?.sources?.[0] ?? workspaces.get(violation.from)?.manifest ?? { path: workspaces.get(violation.from)?.path ?? "" };
    add({
      check: "architecture/layer-violation",
      tier: "risk",
      title: `${violation.fromRole} imports upward into ${violation.toRole}`,
      why: "Dependencies must point down the workspace layer stack (apps → adapters → libraries → contracts); this edge points upward.",
      fix: "Move the shared contract downward or invert the dependency so the lower layer does not import the higher one.",
      location: source,
      key: violation.edge,
      workspace: violation.from,
      evidence: [{ text: `${violation.from} (${violation.fromRole}) imports ${violation.to} (${violation.toRole})`, workspace: violation.from, ...(source.path ? { path: source.path, ...(source.line !== undefined ? { line: source.line } : {}) } : {}) }],
    });
  }

  // Duplicate HTTP routes.
  const routes = snapshot.entities.filter((entity): entity is HttpRouteEntity => entity.kind === "http-route");
  candidateTotals["http/duplicate-route"] = routes.length;
  // Only registrations in the same source file provably share one router or server; separate files may
  // declare distinct APIs (for example two server contracts in a shared package) that happen to share a path.
  const routeFiles = new Map<string, Map<string, number>>();
  for (const route of routes) {
    const refs = decodeJson<SourceRef[]>(route.attributes?.["definitionSources"]) ?? [route.source];
    const key = `${route.method}\0${normalizeRoutePath(route.path)}`;
    const byFile = routeFiles.get(key) ?? new Map<string, number>();
    for (const ref of refs) byFile.set(ref.path, (byFile.get(ref.path) ?? 0) + 1);
    routeFiles.set(key, byFile);
  }
  for (const route of routes) {
    const byFile = routeFiles.get(`${route.method}\0${normalizeRoutePath(route.path)}`);
    const refs = decodeJson<SourceRef[]>(route.attributes?.["definitionSources"]) ?? [route.source];
    const file = [...new Set(refs.map((ref) => ref.path))].sort(cmp).find((path) => (byFile?.get(path) ?? 0) > 1);
    if (file === undefined) continue;
    const definitions = byFile?.get(file) ?? 2;
    add({
      check: "http/duplicate-route",
      tier: "defect",
      title: `HTTP route \`${route.method} ${route.path}\` is defined more than once`,
      why: `The same normalized method and path is registered ${definitions} times in ${file}; one registration can shadow the other.`,
      fix: "Keep one handler for the normalized method+path, or change one route so both endpoints are distinct.",
      location: route.source,
      key: `${route.method} ${normalizeRoutePath(route.path)}`,
      entity: route.id,
      ...(route.workspace ? { workspace: route.workspace } : {}),
      evidence: [entityEvidence(route, `definitions=${definitions}`)],
    });
  }

  // Broken internal fetches, evaluated from retained `http.call` facts.
  const facts = options.facts ?? [];
  const httpCalls = facts.filter((fact) => fact.type === "http.call");
  const routeSet = new Set(routes.map((route) => `${route.method}\0${normalizeRoutePath(route.path)}`));
  const anyRoutes = new Set(routes.filter((route) => route.method === "ANY").map((route) => normalizeRoutePath(route.path)));
  const prefixCounts = new Map<string, number>();
  for (const route of routes) {
    const prefix = routePrefix(route.path);
    prefixCounts.set(prefix, (prefixCounts.get(prefix) ?? 0) + 1);
  }
  let fetchCandidates = 0;
  const brokenFetches: Array<{ fact: FindingFact; method: string; path: string }> = [];
  for (const fact of httpCalls) {
    const args = fact.data?.["args"] as Record<string, unknown> | undefined;
    const path = staticString(args?.["path"]);
    if (!path || !path.startsWith("/") || path.startsWith("//")) continue;
    const options = args?.["options"];
    const callee = typeof fact.data?.["callee"] === "string" ? (fact.data["callee"] as string) : "";
    const verb = callee.split(".").pop() ?? "";
    const declared = staticString(objectEntry(options, "method"))?.toUpperCase();
    const method = declared ?? (/^(get|post|put|patch|delete|head|options)$/i.test(verb) ? verb.toUpperCase() : callee.endsWith("#fetch") || callee === "fetch" ? "GET" : undefined);
    if (!method) continue;
    const normalized = normalizeRoutePath(path);
    fetchCandidates++;
    if ((prefixCounts.get(routePrefix(normalized)) ?? 0) < 5) continue;
    const exact = routeSet.has(`${method}\0${normalized}`) || anyRoutes.has(normalized);
    const patterned = routes.some((route) => (route.method === method || route.method === "ANY") && routePatternMatches(route.path, normalized));
    if (!exact && !patterned) brokenFetches.push({ fact, method, path: normalized });
  }
  candidateTotals["http/broken-internal-fetch"] = fetchCandidates;
  for (const item of brokenFetches) {
    add({
      check: "http/broken-internal-fetch",
      tier: "defect",
      title: `Internal fetch \`${item.method} ${item.path}\` matches no route`,
      why: `The repository statically defines at least 5 routes under ${routePrefix(item.path)}, but none matches this static method and path.`,
      fix: "Correct the fetch URL or method, or add the missing route handler.",
      location: item.fact.source,
      key: `${item.method} ${item.path}`,
      ...(item.fact.workspace ? { workspace: item.fact.workspace } : {}),
      evidence: [{ text: `${item.method} ${item.path} has no matching extracted route`, path: item.fact.source.path, ...(item.fact.source.line !== undefined ? { line: item.fact.source.line } : {}), ...(item.fact.workspace ? { workspace: item.fact.workspace } : {}) }],
    });
  }

  // Environment defaults and secret exposure.
  const envVars = snapshot.entities.filter((entity): entity is EnvVarEntity => entity.kind === "env-var");
  candidateTotals["env/conflicting-defaults"] = envVars.length;
  candidateTotals["security/secret-in-client-runtime"] = envVars.length;
  for (const entity of envVars) {
    const defaults = decodeJson<Record<string, string>>(entity.attributes?.["defaultsByWorkspace"]);
    if (defaults) {
      const entries = Object.entries(defaults)
        .filter(([workspace]) => {
          const role = workspaces.get(workspace)?.role;
          return role !== "test" && role !== "tooling" && role !== "docs";
        })
        .sort(([a], [b]) => cmp(a, b));
      const distinct = new Map<string, string[]>();
      for (const [workspace, value] of entries) {
        const list = distinct.get(value) ?? [];
        list.push(workspace);
        distinct.set(value, list);
      }
      if (distinct.size > 1) {
        add({
          check: "env/conflicting-defaults",
          tier: "risk",
          title: `\`${entity.name}\` has conflicting defaults`,
          why: `${entries.length} workspaces use ${distinct.size} distinct defaults for the same variable; values are intentionally not repeated in findings.`,
          fix: "Use one default for the same environment variable, or give intentionally different settings distinct names.",
          location: entity.source,
          key: entity.name,
          entity: entity.id,
          ...(entity.workspace ? { workspace: entity.workspace } : {}),
          evidence: [...distinct.entries()].sort(([a], [b]) => cmp(a, b)).flatMap(([, owners]) => owners.map((workspace) => ({ text: `${workspace} uses one distinct default`, workspace }))).slice(0, 10),
        });
      }
    }
    const reads = decodeJson<string[]>(entity.attributes?.["readWorkspaces"]) ?? (entity.workspace ? [entity.workspace] : []);
    const clientReads = reads.filter((workspace) => isClientOnly(workspaces.get(workspace)?.runtimes ?? []));
    const publicPrefix = PUBLIC_ENV_PREFIX.test(entity.name);
    if (entity.secret === true && (clientReads.length > 0 || publicPrefix)) {
      // Framework-public `*_TOKEN` values are usually publishable client tokens (analytics ingest, maps, ...);
      // still worth a look, but not a proven leak unless the name also says secret, key, or password.
      const publishable = publicPrefix && /TOKEN/i.test(entity.name) && !SECRET_MATERIAL.test(entity.name);
      add({
        check: "security/secret-in-client-runtime",
        tier: publishable ? "hygiene" : "defect",
        title: publishable ? `Public token \`${entity.name}\` is bundled into client code` : `Secret \`${entity.name}\` reaches a client runtime`,
        why: publishable
          ? "A public-framework prefix deliberately bundles this token into client code; that is only safe for publishable, scope-restricted tokens."
          : publicPrefix ? "A public-framework prefix bundles this secret into client code." : `It is read in ${clientReads.map((id) => workspaces.get(id)?.name ?? id).join(", ")}.`,
        fix: publishable
          ? "Confirm the token is publishable and restricted (for example ingest-only or domain-locked); otherwise move it behind a server/API boundary."
          : "Move the secret behind a server/API boundary and expose only a non-secret public value.",
        location: entity.source,
        key: entity.name,
        entity: entity.id,
        ...(entity.workspace ? { workspace: entity.workspace } : {}),
        evidence: (clientReads.map((workspace) => ({ text: `read in client workspace ${workspaces.get(workspace)?.name ?? workspace}`, workspace })) as RuleEvidence[]).concat(publicPrefix ? [{ text: "public client environment prefix" }] : []).slice(0, 10),
      });
    }
  }

  const secretNames = new Set(envVars.filter((entity) => entity.secret === true).map((entity) => entity.name));
  const secretLogs = facts.filter((fact) => fact.type === "env.secret-log" && secretNames.has(fact.key));
  candidateTotals["security/secret-in-log"] = facts.filter((fact) => fact.type === "env.secret-log").length;
  const seenLogs = new Set<string>();
  for (const fact of secretLogs) {
    const entity = envVars.find((candidate) => candidate.name === fact.key);
    const dedupe = `${fact.key}\0${fact.source.path}\0${fact.source.symbol ?? ""}`;
    if (seenLogs.has(dedupe)) continue;
    seenLogs.add(dedupe);
    add({
      check: "security/secret-in-log",
      tier: "defect",
      title: `Secret \`${fact.key}\` is passed to a log call`,
      why: "Secret values must not be written to logs; log output is commonly copied, aggregated, or shipped to third parties.",
      fix: "Remove the secret from the log arguments or log a redacted fingerprint instead.",
      location: fact.source,
      key: fact.key,
      ...(entity ? { entity: entity.id } : {}),
      ...(fact.workspace ? { workspace: fact.workspace } : {}),
      evidence: [{ text: `${fact.key} passed to ${String(fact.data?.["callee"] ?? "a log call")}`, path: fact.source.path, ...(fact.source.line !== undefined ? { line: fact.source.line } : {}), ...(fact.workspace ? { workspace: fact.workspace } : {}) }],
    });
  }

  // Electron BrowserWindow hardening.
  const windows = facts.filter((fact) => fact.type === "electron.browser-window");
  candidateTotals["security/insecure-browser-window"] = windows.length;
  for (const fact of windows) {
    const args = fact.data?.["args"] as Record<string, unknown> | undefined;
    const options = args?.["options"];
    const preferences = objectEntry(options, "webPreferences") ?? options;
    const problems = [
      staticBoolean(objectEntry(preferences, "nodeIntegration")) === true ? "nodeIntegration: true" : "",
      staticBoolean(objectEntry(preferences, "contextIsolation")) === false ? "contextIsolation: false" : "",
      staticBoolean(objectEntry(preferences, "sandbox")) === false ? "sandbox: false" : "",
    ].filter(Boolean);
    if (problems.length === 0) continue;
    add({
      check: "security/insecure-browser-window",
      tier: "defect",
      title: "BrowserWindow disables Electron security isolation",
      why: `The static webPreferences contain ${problems.join(", ")}.`,
      fix: "Use the secure defaults: nodeIntegration false, contextIsolation true, and sandbox true; expose a narrow preload API instead.",
      location: fact.source,
      key: `browser-window:${fact.source.path}`,
      ...(fact.workspace ? { workspace: fact.workspace } : {}),
      evidence: [{ text: problems.join(", "), path: fact.source.path, ...(fact.source.line !== undefined ? { line: fact.source.line } : {}), ...(fact.workspace ? { workspace: fact.workspace } : {}) }],
    });
  }

  // Explicitly untyped public contract boundaries.
  const typedContracts = snapshot.entities.filter((entity) => entity.kind === "rpc" || entity.kind === "http-route" || entity.kind === "ipc-channel" || entity.kind === "mcp-tool");
  candidateTotals["contract/untyped-boundary"] = typedContracts.length;
  for (const entity of typedContracts) {
    const shapes: Array<[string, TypeShape | undefined]> =
      entity.kind === "rpc" || entity.kind === "mcp-tool"
        ? [["input", entity.input], ["output", entity.output]]
        : entity.kind === "http-route"
          ? [["body", entity.body], ["response", entity.response]]
          : [["payload", entity.payload], ["response", entity.response]];
    const untyped = shapes.filter(([, shape]) => isAnyShape(shape)).map(([name]) => name);
    if (untyped.length === 0) continue;
    add({
      check: "contract/untyped-boundary",
      tier: "hygiene",
      title: `\`${entity.name}\` has an untyped boundary`,
      why: `${untyped.join(" and ")} is explicitly \`any\`, so consumers lose the contract guarantees this boundary is meant to document.`,
      fix: "Replace `any` with the narrowest schema or type shape that describes the boundary.",
      location: entity.source,
      key: entity.id,
      entity: entity.id,
      ...(entity.workspace ? { workspace: entity.workspace } : {}),
      evidence: [entityEvidence(entity, `${untyped.join(", ")} explicitly any`)],
    });
  }

  const candidates = [...drafts.map(materialize), ...(options.extra ?? [])];
  const gated = applyFindingGates(candidates, { workspaces: snapshot.workspaces, candidateTotals, ignore: options.ignore ?? options.findings?.ignore ?? [] });
  const hotspots = new Map((snapshot.insights?.hotspots.files ?? []).map((spot) => [spot.id, spot]));
  return gated.map((finding) => {
    const spot = hotspots.get(finding.location.path);
    return spot ? { ...finding, history: { hotspot: true, fixes: spot.fixCount } } : finding;
  });
}
