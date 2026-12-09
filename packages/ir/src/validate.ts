import { EDGE_KINDS, ROLES, RUNTIMES, SCHEMA_VERSION, SEVERITIES } from "./core.js";
import type { Diagnostic, SourceRef } from "./core.js";
import { DOC_DRIFT_KINDS, DOC_STATUSES } from "./docs.js";
import type { DocDrift, DocHeading, DocLink, DocMention, DocPage } from "./docs.js";
import { CONFIG_FORMATS, HTTP_METHODS, IPC_DIRECTIONS, REF_ENTITY_KINDS, SPAWN_METHODS } from "./entities.js";
import type {
  CliCommandEntity,
  ConfigFileEntity,
  EnvVarEntity,
  EventEntity,
  ExternalProcessEntity,
  HttpRouteEntity,
  IpcChannelEntity,
  McpPromptEntity,
  McpResourceEntity,
  McpToolEntity,
  RefEntity,
  RefEntityBase,
  RefEntityKind,
  RouteEntity,
  RpcEntity,
  SchemaEntity,
} from "./entities.js";
import { FLOW_COMPLETENESS, GRAPH_NODE_KINDS } from "./graph.js";
import type {
  ArchGraph,
  Flow,
  FlowStep,
  FlowTrigger,
  GraphEdge,
  GraphNode,
  GraphView,
  GraphViewHidden,
  LayoutBox,
  Workspace,
} from "./graph.js";
import { computeSnapshotContentHash } from "./hash.js";
import type { CommitInfo, History, ReleaseInfo } from "./history.js";
import { FEATURE_TIERS } from "./features.js";
import type { ChangelogBucket, ChangelogFeatureGroup, ChangelogItem, Feature, FeatureFlag, FeatureSeed, FeatureVisualRef, StateMachine, StateMachineTransition } from "./features.js";
import { makeEntityId } from "./ids.js";
import { CO_CHANGE_SCOPES, ORPHAN_REASONS, READING_STEP_KINDS } from "./insights.js";
import type { CoChange, CommitRef, Hotspot, Insights, InsightsWindow, LayerEdgeViolation, OrphanContract, ReadingStep } from "./insights.js";
import { FINDING_BASES, FINDING_TIERS, findingSeverity } from "./findings.js";
import type { Finding } from "./findings.js";
import { RULE_CATEGORIES } from "./rules.js";
import type { EngineeringRule, RuleEvidence } from "./rules.js";
import { VISUAL_FLOW_SOURCES } from "./visual.js";
import type { VisualFlow, VisualFlowStep, VisualImage } from "./visual.js";
import { PRIMITIVE_NAMES } from "./shape.js";
import type {
  ArrayShape,
  CliFlag,
  Field,
  IntersectionShape,
  LiteralShape,
  ObjectShape,
  OpaqueShape,
  PrimitiveShape,
  RecordShape,
  RefShape,
  TupleShape,
  TypeShape,
  UnionShape,
} from "./shape.js";
import type { Snapshot, SnapshotMeta } from "./snapshot.js";

export const VALIDATION_ERROR_CODES = [
  "invalid-type",
  "invalid-value",
  "required",
  "unknown-key",
  "duplicate-id",
  "dangling-reference",
  "hash-mismatch",
] as const;
export type ValidationErrorCode = (typeof VALIDATION_ERROR_CODES)[number];

export interface ValidationError {
  /** Location of the problem, e.g. `$.graph.edges[3].to`. */
  path: string;
  code: ValidationErrorCode;
  message: string;
}

export type ValidationResult<T> =
  | { ok: true; value: T; errors: [] }
  | { ok: false; errors: ValidationError[] };

export interface ValidateSnapshotOptions {
  /** Also check that `contentHash` matches `computeSnapshotContentHash`. Default `true`. */
  verifyHash?: boolean;
}

/** Thrown by {@link assertValidSnapshot}. */
export class SnapshotValidationError extends Error {
  readonly errors: ValidationError[];

  constructor(errors: ValidationError[]) {
    const preview = errors
      .slice(0, 5)
      .map((error) => `  ${error.path}: ${error.message}`)
      .join("\n");
    const more = errors.length > 5 ? `\n  ...and ${errors.length - 5} more` : "";
    super(`Invalid snapshot (${errors.length} error${errors.length === 1 ? "" : "s"}):\n${preview}${more}`);
    this.name = "SnapshotValidationError";
    this.errors = errors;
  }
}

/**
 * Validates untrusted data (e.g. parsed JSON) against the canonical IR.
 *
 * Runs in two passes: a strict structural pass (types, enums, required and
 * unknown keys), then — only if that succeeds — a semantic pass (unique IDs,
 * referential integrity, and optionally the content hash).
 */
export function validateSnapshot(
  data: unknown,
  options: ValidateSnapshotOptions = {},
): ValidationResult<Snapshot> {
  const ctx = new Ctx();
  snapshotV.check(data, "$", ctx);
  if (ctx.errors.length === 0) {
    const snapshot = data as Snapshot;
    checkSemantics(snapshot, ctx);
    if (options.verifyHash !== false) {
      const expected = computeSnapshotContentHash(snapshot);
      if (snapshot.contentHash !== expected) {
        ctx.fail("$.contentHash", "hash-mismatch", `expected ${expected}, received ${snapshot.contentHash}`);
      }
    }
  }
  return ctx.errors.length === 0
    ? { ok: true, value: data as Snapshot, errors: [] }
    : { ok: false, errors: ctx.errors };
}

/** Like {@link validateSnapshot} but throws a {@link SnapshotValidationError}. */
export function assertValidSnapshot(
  data: unknown,
  options?: ValidateSnapshotOptions,
): asserts data is Snapshot {
  const result = validateSnapshot(data, options);
  if (!result.ok) throw new SnapshotValidationError(result.errors);
}

// ---------------------------------------------------------------------------
// Minimal validator kit. `object<T>()` requires a validator for every key of T
// (and marks optional keys with `opt`), so the validator cannot silently drift
// from the TypeScript types.
// ---------------------------------------------------------------------------

class Ctx {
  readonly errors: ValidationError[] = [];

  fail(path: string, code: ValidationErrorCode, message: string): void {
    this.errors.push({ path, code, message });
  }
}

type Check = (value: unknown, path: string, ctx: Ctx) => void;

interface Validator {
  readonly optional: false;
  readonly check: Check;
}

interface OptionalValidator {
  readonly optional: true;
  readonly check: Check;
}

type Shape<T> = {
  [K in keyof T]-?: {} extends Pick<T, K> ? OptionalValidator : Validator;
};

const make = (check: Check): Validator => ({ optional: false, check });
const opt = (inner: Validator): OptionalValidator => ({ optional: true, check: inner.check });

function describe(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  return typeof value;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value) as unknown;
  return proto === Object.prototype || proto === null;
}

const typeCheck = (expected: string, test: (value: unknown) => boolean): Validator =>
  make((value, path, ctx) => {
    if (!test(value)) ctx.fail(path, "invalid-type", `expected ${expected}, received ${describe(value)}`);
  });

const str = typeCheck("string", (value) => typeof value === "string");
const bool = typeCheck("boolean", (value) => typeof value === "boolean");
const num = typeCheck("finite number", (value) => typeof value === "number" && Number.isFinite(value));
const stringBooleanNumber = typeCheck(
  "string, boolean, or finite number",
  (value) => typeof value === "string" || typeof value === "boolean" || (typeof value === "number" && Number.isFinite(value)),
);

const ratio = make((value, path, ctx) => {
  if (typeof value !== "number" || !Number.isFinite(value)) ctx.fail(path, "invalid-type", `expected finite number, received ${describe(value)}`);
  else if (value < 0 || value > 1) ctx.fail(path, "invalid-value", `expected a ratio between 0 and 1, received ${value}`);
});

const nonEmpty = make((value, path, ctx) => {
  if (typeof value !== "string") str.check(value, path, ctx);
  else if (value.trim() === "") ctx.fail(path, "invalid-value", "expected a non-empty string");
});

const int = (min: number): Validator =>
  make((value, path, ctx) => {
    if (typeof value !== "number" || !Number.isInteger(value)) {
      ctx.fail(path, "invalid-type", `expected integer, received ${describe(value)}`);
    } else if (value < min) {
      ctx.fail(path, "invalid-value", `expected integer >= ${min}, received ${value}`);
    }
  });

const isoDate = make((value, path, ctx) => {
  if (typeof value !== "string") str.check(value, path, ctx);
  else if (!/^\d{4}-\d{2}-\d{2}(T[\d:.]+(Z|[+-]\d{2}:?\d{2})?)?$/.test(value) || Number.isNaN(Date.parse(value))) {
    ctx.fail(path, "invalid-value", `expected ISO-8601 date, received "${value}"`);
  }
});

const hashV = make((value, path, ctx) => {
  if (typeof value !== "string") str.check(value, path, ctx);
  else if (!/^[0-9a-f]{8,64}$/.test(value)) ctx.fail(path, "invalid-value", "expected lowercase hex hash");
});

const literal = <L extends string | number | boolean>(expected: L): Validator =>
  make((value, path, ctx) => {
    if (value !== expected) {
      ctx.fail(path, "invalid-value", `expected ${JSON.stringify(expected)}, received ${JSON.stringify(value) ?? describe(value)}`);
    }
  });

const oneOf = (values: readonly string[]): Validator =>
  make((value, path, ctx) => {
    if (typeof value !== "string") str.check(value, path, ctx);
    else if (!values.includes(value)) {
      ctx.fail(path, "invalid-value", `expected one of ${values.join(", ")}, received "${value}"`);
    }
  });

const array = (inner: Validator): Validator =>
  make((value, path, ctx) => {
    if (!Array.isArray(value)) {
      ctx.fail(path, "invalid-type", `expected array, received ${describe(value)}`);
      return;
    }
    value.forEach((item, index) => inner.check(item, `${path}[${index}]`, ctx));
  });

const scalarRecord = make((value, path, ctx) => {
  if (!isPlainObject(value)) {
    ctx.fail(path, "invalid-type", `expected object, received ${describe(value)}`);
    return;
  }
  for (const [key, item] of Object.entries(value)) {
    const type = typeof item;
    if (type !== "string" && type !== "boolean" && !(type === "number" && Number.isFinite(item))) {
      ctx.fail(`${path}.${key}`, "invalid-type", `expected string, number, or boolean, received ${describe(item)}`);
    }
  }
});

const lazy = (get: () => Validator): Validator => make((value, path, ctx) => get().check(value, path, ctx));

function object<T>(shape: Shape<T>): Validator {
  const entries = Object.entries(shape) as Array<[string, Validator | OptionalValidator]>;
  return make((value, path, ctx) => {
    if (!isPlainObject(value)) {
      ctx.fail(path, "invalid-type", `expected object, received ${describe(value)}`);
      return;
    }
    for (const [key, validator] of entries) {
      const item = value[key];
      if (item === undefined) {
        if (!validator.optional) ctx.fail(`${path}.${key}`, "required", `missing required key "${key}"`);
      } else {
        validator.check(item, `${path}.${key}`, ctx);
      }
    }
    for (const key of Object.keys(value)) {
      if (!(key in shape)) ctx.fail(`${path}.${key}`, "unknown-key", `unknown key "${key}"`);
    }
  });
}

function discriminated<K extends string>(key: string, variants: Record<K, Validator>): Validator {
  const names = Object.keys(variants);
  return make((value, path, ctx) => {
    if (!isPlainObject(value)) {
      ctx.fail(path, "invalid-type", `expected object, received ${describe(value)}`);
      return;
    }
    const tag = value[key];
    if (typeof tag !== "string" || !names.includes(tag)) {
      ctx.fail(`${path}.${key}`, "invalid-value", `expected one of ${names.join(", ")}, received ${JSON.stringify(tag) ?? "undefined"}`);
      return;
    }
    variants[tag as K].check(value, path, ctx);
  });
}

// ---------------------------------------------------------------------------
// IR schema
// ---------------------------------------------------------------------------

const relativePath = make((value, path, ctx) => {
  if (typeof value !== "string") str.check(value, path, ctx);
  else if (value === "" || value.startsWith("/") || /^[a-zA-Z]:/.test(value) || value.includes("\\")) {
    ctx.fail(path, "invalid-value", `expected a repository-relative POSIX path, received "${value}"`);
  }
});

const sourceRefShapeV = object<SourceRef>({
  path: relativePath,
  line: opt(int(1)),
  endLine: opt(int(1)),
  column: opt(int(1)),
  symbol: opt(str),
});

const sourceRefV = make((value, path, ctx) => {
  const before = ctx.errors.length;
  sourceRefShapeV.check(value, path, ctx);
  if (ctx.errors.length > before) return;
  const ref = value as SourceRef;
  if (ref.endLine !== undefined && (ref.line === undefined || ref.endLine < ref.line)) {
    ctx.fail(`${path}.endLine`, "invalid-value", "endLine requires line and must be >= line");
  }
});

const typeShapeV: Validator = lazy(() => typeShapeUnion);

const fieldV = object<Field>({
  name: nonEmpty,
  type: typeShapeV,
  optional: opt(bool),
  default: opt(str),
  description: opt(str),
  deprecated: opt(bool),
});

const typeShapeUnion = discriminated<TypeShape["kind"]>("kind", {
  primitive: object<PrimitiveShape>({ kind: literal("primitive"), name: oneOf(PRIMITIVE_NAMES) }),
  literal: object<LiteralShape>({
    kind: literal("literal"),
    value: typeCheck(
      "string, number, boolean, or null",
      (value) =>
        value === null ||
        typeof value === "string" ||
        typeof value === "boolean" ||
        (typeof value === "number" && Number.isFinite(value)),
    ),
  }),
  object: object<ObjectShape>({ kind: literal("object"), fields: array(fieldV), additional: opt(typeShapeV) }),
  array: object<ArrayShape>({ kind: literal("array"), element: typeShapeV }),
  tuple: object<TupleShape>({ kind: literal("tuple"), elements: array(typeShapeV) }),
  union: object<UnionShape>({ kind: literal("union"), members: array(typeShapeV) }),
  intersection: object<IntersectionShape>({ kind: literal("intersection"), members: array(typeShapeV) }),
  record: object<RecordShape>({ kind: literal("record"), key: typeShapeV, value: typeShapeV }),
  ref: object<RefShape>({ kind: literal("ref"), name: nonEmpty, target: opt(nonEmpty) }),
  opaque: object<OpaqueShape>({ kind: literal("opaque"), text: str }),
});

const cliFlagV = object<CliFlag>({
  name: nonEmpty,
  short: opt(nonEmpty),
  aliases: opt(array(nonEmpty)),
  type: typeShapeV,
  required: opt(bool),
  repeatable: opt(bool),
  default: opt(str),
  description: opt(str),
  deprecated: opt(bool),
});

const diagnosticV = object<Diagnostic>({
  code: nonEmpty,
  severity: oneOf(SEVERITIES),
  message: str,
  source: opt(sourceRefV),
  extractor: opt(nonEmpty),
});

const workspaceV = object<Workspace>({
  id: nonEmpty,
  name: nonEmpty,
  path: nonEmpty,
  version: opt(str),
  private: opt(bool),
  role: oneOf(ROLES),
  runtimes: array(oneOf(RUNTIMES)),
  description: opt(str),
  dependencies: array(nonEmpty),
  externalDependencies: opt(array(nonEmpty)),
  entrypoints: array(sourceRefV),
  libraryEntrypoint: opt(sourceRefV),
  manifest: sourceRefV,
});

const graphNodeV = object<GraphNode>({
  id: nonEmpty,
  kind: oneOf(GRAPH_NODE_KINDS),
  label: str,
  workspace: opt(nonEmpty),
  group: opt(nonEmpty),
  runtime: opt(oneOf(RUNTIMES)),
  role: opt(oneOf(ROLES)),
  entity: opt(nonEmpty),
  source: opt(sourceRefV),
  weight: opt(num),
  parent: opt(nonEmpty),
});

const graphEdgeV = object<GraphEdge>({
  id: nonEmpty,
  from: nonEmpty,
  to: nonEmpty,
  kind: oneOf(EDGE_KINDS),
  label: opt(str),
  via: opt(nonEmpty),
  entities: opt(array(nonEmpty)),
  weight: opt(num),
  sources: opt(array(sourceRefV)),
});

const layoutBoxV = object<LayoutBox>({
  node: nonEmpty,
  x: num,
  y: num,
  width: num,
  height: num,
  parent: opt(nonEmpty),
});

const graphViewV = object<GraphView>({
  id: nonEmpty,
  title: str,
  description: opt(str),
  nodes: array(nonEmpty),
  edges: array(nonEmpty),
  layout: opt(array(layoutBoxV)),
  hidden: opt(object<GraphViewHidden>({ ubiquitous: opt(array(nonEmpty)), reduced: opt(array(nonEmpty)) })),
});

const archGraphV = object<ArchGraph>({
  nodes: array(graphNodeV),
  edges: array(graphEdgeV),
  views: array(graphViewV),
});

const flowStepV = object<FlowStep>({
  id: nonEmpty,
  title: str,
  description: opt(str),
  from: nonEmpty,
  to: nonEmpty,
  via: opt(oneOf(EDGE_KINDS)),
  entity: opt(nonEmpty),
  payload: opt(typeShapeV),
  async: opt(bool),
  source: opt(sourceRefV),
  collapsed: opt(array(sourceRefV)),
  unresolved: opt(bool),
});

const flowV = object<Flow>({
  id: nonEmpty,
  title: str,
  summary: opt(str),
  trigger: object<FlowTrigger>({ kind: nonEmpty, label: str, entity: opt(nonEmpty) }),
  steps: array(flowStepV),
  pinned: bool,
  score: opt(num),
  tags: opt(array(nonEmpty)),
  completeness: opt(oneOf(FLOW_COMPLETENESS)),
});

const entityBase = <K extends RefEntityKind>(kind: K): Shape<RefEntityBase<K>> => ({
  id: nonEmpty,
  kind: literal(kind),
  name: nonEmpty,
  source: sourceRefV,
  usages: opt(array(sourceRefV)),
  workspace: opt(nonEmpty),
  description: opt(str),
  deprecated: opt(bool),
  tags: opt(array(nonEmpty)),
  attributes: opt(scalarRecord),
});

const refEntityV = discriminated<RefEntity["kind"]>("kind", {
  "cli-command": object<CliCommandEntity>({
    ...entityBase("cli-command"),
    command: array(nonEmpty),
    flags: array(cliFlagV),
    args: array(fieldV),
  }),
  "env-var": object<EnvVarEntity>({
    ...entityBase("env-var"),
    required: opt(bool),
    default: opt(str),
    type: opt(typeShapeV),
    secret: opt(bool),
  }),
  rpc: object<RpcEntity>({
    ...entityBase("rpc"),
    method: nonEmpty,
    namespace: opt(nonEmpty),
    transport: opt(nonEmpty),
    stream: opt(bool),
    input: opt(typeShapeV),
    output: opt(typeShapeV),
    error: opt(typeShapeV),
  }),
  "http-route": object<HttpRouteEntity>({
    ...entityBase("http-route"),
    method: oneOf(HTTP_METHODS),
    path: nonEmpty,
    params: opt(array(fieldV)),
    query: opt(typeShapeV),
    body: opt(typeShapeV),
    response: opt(typeShapeV),
  }),
  "ipc-channel": object<IpcChannelEntity>({
    ...entityBase("ipc-channel"),
    channel: nonEmpty,
    direction: oneOf(IPC_DIRECTIONS),
    payload: opt(typeShapeV),
    response: opt(typeShapeV),
  }),
  "mcp-tool": object<McpToolEntity>({
    ...entityBase("mcp-tool"),
    input: opt(typeShapeV),
    output: opt(typeShapeV),
  }),
  "mcp-resource": object<McpResourceEntity>({
    ...entityBase("mcp-resource"),
    uri: nonEmpty,
    mimeType: opt(nonEmpty),
  }),
  "mcp-prompt": object<McpPromptEntity>({
    ...entityBase("mcp-prompt"),
    args: array(fieldV),
  }),
  event: object<EventEntity>({
    ...entityBase("event"),
    channel: opt(nonEmpty),
    payload: opt(typeShapeV),
    emitters: opt(array(sourceRefV)),
    subscribers: opt(array(sourceRefV)),
  }),
  schema: object<SchemaEntity>({
    ...entityBase("schema"),
    shape: typeShapeV,
    shapeHash: opt(hashV),
  }),
  "config-file": object<ConfigFileEntity>({
    ...entityBase("config-file"),
    path: relativePath,
    format: oneOf(CONFIG_FORMATS),
    shape: opt(typeShapeV),
  }),
  route: object<RouteEntity>({
    ...entityBase("route"),
    path: nonEmpty,
    framework: opt(nonEmpty),
    params: opt(array(fieldV)),
    layout: opt(bool),
  }),
  "external-process": object<ExternalProcessEntity>({
    ...entityBase("external-process"),
    command: nonEmpty,
    args: opt(array(str)),
    via: opt(oneOf(SPAWN_METHODS)),
  }),
});

const docPageV = object<DocPage>({
  id: nonEmpty,
  path: relativePath,
  title: str,
  headings: array(object<DocHeading>({ depth: int(1), text: str, slug: str })),
  links: array(
    object<DocLink>({
      target: str,
      text: opt(str),
      line: opt(int(1)),
      resolved: opt(nonEmpty),
      broken: opt(bool),
    }),
  ),
  mentions: array(object<DocMention>({ entity: nonEmpty, text: str, line: int(1) })),
  drift: array(
    object<DocDrift>({
      kind: oneOf(DOC_DRIFT_KINDS),
      severity: oneOf(SEVERITIES),
      message: str,
      entity: opt(nonEmpty),
      line: opt(int(1)),
    }),
  ),
  hash: hashV,
  status: opt(oneOf(DOC_STATUSES)),
  updatedAt: opt(isoDate),
});

const stateMachineTransitionV = object<StateMachineTransition>({
  from: nonEmpty,
  to: nonEmpty,
  event: opt(nonEmpty),
  source: sourceRefV,
});

const stateMachineV = object<StateMachine>({
  id: nonEmpty,
  name: nonEmpty,
  source: sourceRefV,
  workspace: opt(nonEmpty),
  states: array(nonEmpty),
  initialStates: array(nonEmpty),
  transitions: array(stateMachineTransitionV),
  unreachableStates: opt(array(nonEmpty)),
});

const featureSeedV = object<FeatureSeed>({
  kind: oneOf(["rpc-namespace", "http-prefix", "ipc-prefix", "mcp-prefix", "route-prefix", "directory", "db-prefix", "feature-flag", "config"]),
  value: nonEmpty,
  source: opt(sourceRefV),
});

const featureVisualRefV = object<FeatureVisualRef>({
  flowId: nonEmpty,
  stepId: nonEmpty,
  title: nonEmpty,
  description: opt(str),
  route: opt(nonEmpty),
});

const commitInfoV = object<CommitInfo>({
  sha: nonEmpty,
  subject: str,
  date: isoDate,
  author: opt(str),
  type: opt(nonEmpty),
  scope: opt(nonEmpty),
  breaking: opt(bool),
  pr: opt(int(1)),
  subsystem: opt(nonEmpty),
  entities: opt(array(nonEmpty)),
  features: opt(array(nonEmpty)),
});

const featureFlagV = object<FeatureFlag>({
  id: nonEmpty,
  key: nonEmpty,
  label: opt(nonEmpty),
  description: opt(nonEmpty),
  defaultValue: opt(stringBooleanNumber),
  maturity: opt(oneOf(["alpha", "beta", "experimental"])),
  kind: oneOf(["setting", "env", "sdk", "capability"]),
  source: sourceRefV,
  workspace: opt(nonEmpty),
  gates: opt(array(sourceRefV)),
});

const featureV = object<Feature>({
  id: nonEmpty,
  slug: nonEmpty,
  title: nonEmpty,
  summary: opt(str),
  seeds: array(featureSeedV),
  workspaces: array(nonEmpty),
  modules: array(nonEmpty),
  entities: array(nonEmpty),
  flows: array(nonEmpty),
  flags: opt(array(nonEmpty)),
  tier: opt(oneOf(FEATURE_TIERS)),
  visuals: opt(array(featureVisualRefV)),
  tables: opt(array(nonEmpty)),
  stateMachines: opt(array(nonEmpty)),
  docs: opt(array(nonEmpty)),
  recentCommits: opt(array(commitInfoV)),
  lastChangedAt: opt(isoDate),
  score: opt(num),
});

const changelogItemV = object<ChangelogItem>({
  sha: nonEmpty,
  subject: str,
  date: isoDate,
  pr: opt(int(1)),
  type: opt(nonEmpty),
  breaking: opt(bool),
  entities: opt(array(nonEmpty)),
});

const changelogGroupV = object<ChangelogFeatureGroup>({
  featureId: opt(nonEmpty),
  slug: nonEmpty,
  title: nonEmpty,
  summary: opt(str),
  tier: opt(oneOf(FEATURE_TIERS)),
  breaking: array(changelogItemV),
  features: array(changelogItemV),
  fixes: array(changelogItemV),
  other: array(changelogItemV),
});

const changelogBucketV = object<ChangelogBucket>({
  id: nonEmpty,
  kind: oneOf(["release", "window"]),
  label: nonEmpty,
  date: isoDate,
  from: opt(isoDate),
  to: opt(isoDate),
  tag: opt(nonEmpty),
  previousTag: opt(nonEmpty),
  url: opt(nonEmpty),
  groups: array(changelogGroupV),
  platform: opt(array(changelogItemV)),
  counts: object<ChangelogBucket["counts"]>({ commits: int(0), breaking: int(0), features: int(0), fixes: int(0) }),
});

const historyV = object<History>({
  releases: array(
    object<ReleaseInfo>({
      tag: nonEmpty,
      channel: nonEmpty,
      commit: nonEmpty,
      date: isoDate,
      previousTag: opt(nonEmpty),
      prerelease: opt(bool),
      url: opt(nonEmpty),
    }),
  ),
  commits: array(commitInfoV),
  changelog: opt(array(changelogBucketV)),
});

const commitRefV = object<CommitRef>({ sha: nonEmpty, subject: str, date: isoDate, pr: opt(int(1)) });

const hotspotV = object<Hotspot>({
  id: nonEmpty,
  workspace: opt(nonEmpty),
  totalCommits: int(1),
  fixCount: int(0),
  revertCount: int(0),
  followUpFixes: int(0),
  fixDensity: ratio,
  samples: array(commitRefV),
});

const insightsV = object<Insights>({
  window: object<InsightsWindow>({ commits: int(0), fixes: int(0), reverts: int(0), from: opt(isoDate), to: opt(isoDate) }),
  hotspots: object<Insights["hotspots"]>({ files: array(hotspotV), workspaces: array(hotspotV), entities: array(hotspotV) }),
  coChanges: array(
    object<CoChange>({
      scope: oneOf(CO_CHANGE_SCOPES),
      a: nonEmpty,
      b: nonEmpty,
      coChangeCount: int(1),
      commitsA: int(1),
      commitsB: int(1),
      confidence: ratio,
      hiddenCoupling: bool,
      samples: array(commitRefV),
    }),
  ),
  orphans: array(
    object<OrphanContract>({ entity: nonEmpty, kind: oneOf(REF_ENTITY_KINDS), reason: oneOf(ORPHAN_REASONS), handlers: int(0), callers: int(0), workspace: opt(nonEmpty) }),
  ),
  layerViolations: array(object<LayerEdgeViolation>({ edge: nonEmpty, from: nonEmpty, to: nonEmpty, fromRole: oneOf(ROLES), toRole: oneOf(ROLES) })),
  readingOrder: array(object<ReadingStep>({ order: int(1), kind: oneOf(READING_STEP_KINDS), title: str, summary: str, workspaces: array(nonEmpty), flows: array(nonEmpty) })),
});

const ruleV = object<EngineeringRule>({
  id: nonEmpty,
  category: oneOf(RULE_CATEGORIES),
  severity: oneOf(SEVERITIES),
  title: nonEmpty,
  statement: nonEmpty,
  rationale: str,
  confidence: ratio,
  evidenceCount: int(0),
  evidence: array(object<RuleEvidence>({ text: str, path: opt(relativePath), line: opt(int(1)), entity: opt(nonEmpty), workspace: opt(nonEmpty), commit: opt(commitRefV) })),
  appliesTo: opt(array(nonEmpty)),
});

const findingV = object<Finding>({
  id: nonEmpty,
  check: nonEmpty,
  tier: oneOf(FINDING_TIERS),
  basis: oneOf(FINDING_BASES),
  severity: oneOf(SEVERITIES),
  title: nonEmpty,
  why: nonEmpty,
  fix: nonEmpty,
  docs: opt(nonEmpty),
  location: sourceRefV,
  workspace: opt(nonEmpty),
  entity: opt(nonEmpty),
  evidence: array(object<RuleEvidence>({ text: str, path: opt(relativePath), line: opt(int(1)), entity: opt(nonEmpty), workspace: opt(nonEmpty), commit: opt(commitRefV) })),
  peers: opt(object<NonNullable<Finding["peers"]>>({ comply: int(0), total: int(0), samples: array(sourceRefV) })),
  history: opt(object<NonNullable<Finding["history"]>>({ hotspot: bool, fixes: int(0) })),
});

const visualImageV = object<VisualImage>({ path: relativePath, hash: hashV, width: opt(int(1)), height: opt(int(1)) });

const visualFlowV = object<VisualFlow>({
  id: nonEmpty,
  title: str,
  description: opt(str),
  source: oneOf(VISUAL_FLOW_SOURCES),
  steps: array(
    object<VisualFlowStep>({
      id: nonEmpty,
      title: str,
      caption: opt(str),
      route: opt(nonEmpty),
      linkedEntity: opt(nonEmpty),
      images: object<VisualFlowStep["images"]>({ light: opt(visualImageV), dark: opt(visualImageV) }),
    }),
  ),
});

const metaV = object<SnapshotMeta>({
  repo: object<SnapshotMeta["repo"]>({ url: nonEmpty, name: nonEmpty }),
  privacy: opt(object<NonNullable<SnapshotMeta["privacy"]>>({ stripSourceLinks: opt(bool), noindex: opt(bool), redactedEnvDefaults: opt(int(0)) })),
  commit: nonEmpty,
  ref: opt(nonEmpty),
  channel: opt(nonEmpty),
  committedAt: opt(isoDate),
  generatedAt: isoDate,
  generator: object<SnapshotMeta["generator"]>({ name: nonEmpty, version: nonEmpty }),
  durationMs: opt(int(0)),
});

const snapshotV = object<Snapshot>({
  schemaVersion: literal(SCHEMA_VERSION),
  contentHash: hashV,
  meta: metaV,
  workspaces: array(workspaceV),
  graph: archGraphV,
  flows: array(flowV),
  entities: array(refEntityV),
  stateMachines: opt(array(stateMachineV)),
  features: opt(array(featureV)),
  featureFlags: opt(array(featureFlagV)),
  docs: array(docPageV),
  history: opt(historyV),
  insights: opt(insightsV),
  rules: opt(array(ruleV)),
  findings: opt(array(findingV)),
  visualFlows: opt(array(visualFlowV)),
  diagnostics: array(diagnosticV),
});

// ---------------------------------------------------------------------------
// Semantic checks: unique IDs and referential integrity.
// ---------------------------------------------------------------------------

function checkSemantics(snapshot: Snapshot, ctx: Ctx): void {
  const ids = <T extends { id: string }>(items: T[], path: string): Set<string> => {
    const seen = new Set<string>();
    items.forEach((item, index) => {
      if (seen.has(item.id)) ctx.fail(`${path}[${index}].id`, "duplicate-id", `duplicate id "${item.id}"`);
      seen.add(item.id);
    });
    return seen;
  };
  const ref = (set: Set<string>, what: string, id: string | undefined, path: string): void => {
    if (id !== undefined && !set.has(id)) ctx.fail(path, "dangling-reference", `unknown ${what} "${id}"`);
  };

  const workspaces = ids(snapshot.workspaces, "$.workspaces");
  const nodes = ids(snapshot.graph.nodes, "$.graph.nodes");
  const edges = ids(snapshot.graph.edges, "$.graph.edges");
  ids(snapshot.graph.views, "$.graph.views");
  const flows = ids(snapshot.flows, "$.flows");
  const entities = ids(snapshot.entities, "$.entities");
  const stateMachines = ids(snapshot.stateMachines ?? [], "$.stateMachines");
  const features = ids(snapshot.features ?? [], "$.features");
  const featureFlags = ids(snapshot.featureFlags ?? [], "$.featureFlags");
  ids(snapshot.docs, "$.docs");

  snapshot.featureFlags?.forEach((flag, i) => {
    let malformed = true;
    try {
      malformed = flag.id !== makeEntityId("feature-flag", flag.key);
    } catch {
      malformed = true;
    }
    if (malformed) ctx.fail(`$.featureFlags[${i}].id`, "invalid-value", `feature flag id must be canonical for its key (feature-flag:<key>), received "${flag.id}"`);
    ref(workspaces, "workspace", flag.workspace, `$.featureFlags[${i}].workspace`);
  });

  snapshot.workspaces.forEach((workspace, i) =>
    workspace.dependencies.forEach((dep, j) =>
      ref(workspaces, "workspace", dep, `$.workspaces[${i}].dependencies[${j}]`),
    ),
  );

  snapshot.graph.nodes.forEach((node, i) => {
    ref(workspaces, "workspace", node.workspace, `$.graph.nodes[${i}].workspace`);
    ref(entities, "entity", node.entity, `$.graph.nodes[${i}].entity`);
    ref(nodes, "node", node.parent, `$.graph.nodes[${i}].parent`);
  });

  snapshot.graph.edges.forEach((edge, i) => {
    ref(nodes, "node", edge.from, `$.graph.edges[${i}].from`);
    ref(nodes, "node", edge.to, `$.graph.edges[${i}].to`);
    ref(entities, "entity", edge.via, `$.graph.edges[${i}].via`);
    edge.entities?.forEach((id, j) => ref(entities, "entity", id, `$.graph.edges[${i}].entities[${j}]`));
  });

  snapshot.graph.views.forEach((view, i) => {
    view.nodes.forEach((id, j) => ref(nodes, "node", id, `$.graph.views[${i}].nodes[${j}]`));
    view.edges.forEach((id, j) => ref(edges, "edge", id, `$.graph.views[${i}].edges[${j}]`));
    view.hidden?.ubiquitous?.forEach((id, j) => ref(nodes, "node", id, `$.graph.views[${i}].hidden.ubiquitous[${j}]`));
    view.hidden?.reduced?.forEach((id, j) => ref(edges, "edge", id, `$.graph.views[${i}].hidden.reduced[${j}]`));
    view.layout?.forEach((box, j) => {
      ref(nodes, "node", box.node, `$.graph.views[${i}].layout[${j}].node`);
      ref(nodes, "node", box.parent, `$.graph.views[${i}].layout[${j}].parent`);
    });
  });

  const stepIds = new Set<string>();
  snapshot.flows.forEach((flow, i) => {
    ref(entities, "entity", flow.trigger.entity, `$.flows[${i}].trigger.entity`);
    flow.steps.forEach((step, j) => {
      const path = `$.flows[${i}].steps[${j}]`;
      if (stepIds.has(step.id)) ctx.fail(`${path}.id`, "duplicate-id", `duplicate id "${step.id}"`);
      stepIds.add(step.id);
      ref(nodes, "node", step.from, `${path}.from`);
      ref(nodes, "node", step.to, `${path}.to`);
      ref(entities, "entity", step.entity, `${path}.entity`);
    });
  });

  snapshot.entities.forEach((entity, i) =>
    ref(workspaces, "workspace", entity.workspace, `$.entities[${i}].workspace`),
  );

  snapshot.stateMachines?.forEach((machine, i) => {
    ref(workspaces, "workspace", machine.workspace, `$.stateMachines[${i}].workspace`);
    const declared = new Set(machine.states);
    machine.transitions.forEach((transition, j) => {
      if (!declared.has(transition.from)) ctx.fail(`$.stateMachines[${i}].transitions[${j}].from`, "dangling-reference", `undeclared state "${transition.from}"`);
      if (!declared.has(transition.to)) ctx.fail(`$.stateMachines[${i}].transitions[${j}].to`, "dangling-reference", `undeclared state "${transition.to}"`);
    });
    machine.initialStates.forEach((state, j) => {
      if (!declared.has(state)) ctx.fail(`$.stateMachines[${i}].initialStates[${j}]`, "dangling-reference", `undeclared initial state "${state}"`);
    });
  });

  const docIds = new Set(snapshot.docs.map((doc) => doc.id));
  const entityById = new Map(snapshot.entities.map((entity) => [entity.id, entity]));
  const commitShas = new Set((snapshot.history?.commits ?? []).map((commit) => commit.sha));
  const visualSteps = new Map<string, Set<string>>();
  for (const flow of snapshot.visualFlows ?? []) visualSteps.set(flow.id, new Set(flow.steps.map((step) => step.id)));
  const featureSlugs = new Set<string>();
  snapshot.features?.forEach((feature, i) => {
    if (featureSlugs.has(feature.slug)) ctx.fail(`$.features[${i}].slug`, "duplicate-id", `duplicate feature slug "${feature.slug}"`);
    featureSlugs.add(feature.slug);
    if (feature.id !== `feature:${feature.slug}`) ctx.fail(`$.features[${i}].id`, "invalid-value", `feature id must be feature:${feature.slug}`);
    feature.workspaces.forEach((id, j) => ref(workspaces, "workspace", id, `$.features[${i}].workspaces[${j}]`));
    feature.modules.forEach((id, j) => ref(nodes, "node", id, `$.features[${i}].modules[${j}]`));
    feature.entities.forEach((id, j) => ref(entities, "entity", id, `$.features[${i}].entities[${j}]`));
    feature.flows.forEach((id, j) => ref(flows, "flow", id, `$.features[${i}].flows[${j}]`));
    feature.flags?.forEach((id, j) => ref(featureFlags, "feature flag", id, `$.features[${i}].flags[${j}]`));
    if ((feature.visuals?.length ?? 0) > 4) ctx.fail(`$.features[${i}].visuals`, "invalid-value", "features link at most 4 visual steps");
    if (!snapshot.visualFlows && (feature.visuals?.length ?? 0) > 0) ctx.fail(`$.features[${i}].visuals`, "dangling-reference", "visual references require snapshot.visualFlows");
    const seenVisuals = new Set<string>();
    feature.visuals?.forEach((visual, j) => {
      const key = `${visual.flowId}\0${visual.stepId}`;
      if (seenVisuals.has(key)) ctx.fail(`$.features[${i}].visuals[${j}]`, "duplicate-id", `duplicate visual reference "${visual.flowId}/${visual.stepId}"`);
      seenVisuals.add(key);
      const steps = visualSteps.get(visual.flowId);
      if (!steps) {
        ctx.fail(`$.features[${i}].visuals[${j}].flowId`, "dangling-reference", `unknown visual flow "${visual.flowId}"`);
        return;
      }
      if (!steps.has(visual.stepId)) {
        ctx.fail(`$.features[${i}].visuals[${j}].stepId`, "dangling-reference", `unknown step "${visual.stepId}" in visual flow "${visual.flowId}"`);
        return;
      }
      const step = snapshot.visualFlows?.find((flow) => flow.id === visual.flowId)?.steps.find((candidate) => candidate.id === visual.stepId);
      if (step && visual.title !== step.title) ctx.fail(`$.features[${i}].visuals[${j}].title`, "invalid-value", `visual title "${visual.title}" does not match referenced step title "${step.title}"`);
      if (step && visual.description !== undefined && visual.description !== step.caption) ctx.fail(`$.features[${i}].visuals[${j}].description`, "invalid-value", `visual description does not match referenced step caption`);
      if (step && visual.route !== undefined && visual.route !== step.route) ctx.fail(`$.features[${i}].visuals[${j}].route`, "invalid-value", `visual route "${visual.route}" does not match referenced step route`);
    });
    feature.tables?.forEach((id, j) => {
      ref(entities, "entity", id, `$.features[${i}].tables[${j}]`);
      const table = entityById.get(id);
      if (table && (table.kind !== "schema" || !(table.tags?.includes("db-table") ?? false))) ctx.fail(`$.features[${i}].tables[${j}]`, "invalid-value", `table "${id}" is not a database-table schema entity`);
    });
    feature.stateMachines?.forEach((id, j) => ref(stateMachines, "state machine", id, `$.features[${i}].stateMachines[${j}]`));
    feature.docs?.forEach((id, j) => ref(docIds, "doc", id, `$.features[${i}].docs[${j}]`));
    feature.recentCommits?.forEach((commit, j) => {
      commit.entities?.forEach((id, k) => ref(entities, "entity", id, `$.features[${i}].recentCommits[${j}].entities[${k}]`));
      commit.features?.forEach((id, k) => ref(features, "feature", id, `$.features[${i}].recentCommits[${j}].features[${k}]`));
      if (commitShas.size > 0 && !commitShas.has(commit.sha)) ctx.fail(`$.features[${i}].recentCommits[${j}].sha`, "dangling-reference", `commit "${commit.sha.slice(0, 12)}" is not in history`);
    });
  });

  snapshot.history?.commits.forEach((commit, i) => {
    commit.entities?.forEach((id, j) => ref(entities, "entity", id, `$.history.commits[${i}].entities[${j}]`));
    commit.features?.forEach((id, j) => ref(features, "feature", id, `$.history.commits[${i}].features[${j}]`));
  });
  const featureBySlug = new Map((snapshot.features ?? []).map((feature) => [feature.id, feature]));
  const checkItemSha = (sha: string, path: string) => {
    if (commitShas.size > 0 && !commitShas.has(sha)) ctx.fail(path, "dangling-reference", `changelog item commit "${sha.slice(0, 12)}" is not in history.commits`);
  };
  snapshot.history?.changelog?.forEach((bucket, i) => {
    bucket.groups.forEach((group, j) => {
      ref(features, "feature", group.featureId, `$.history.changelog[${i}].groups[${j}].featureId`);
      const owner = group.featureId ? featureBySlug.get(group.featureId) : undefined;
      if (owner && group.slug !== owner.slug) ctx.fail(`$.history.changelog[${i}].groups[${j}].slug`, "invalid-value", `group slug "${group.slug}" does not match feature slug "${owner.slug}"`);
      for (const [section, items] of [["breaking", group.breaking], ["features", group.features], ["fixes", group.fixes], ["other", group.other]] as const) {
        items.forEach((item, k) => {
          checkItemSha(item.sha, `$.history.changelog[${i}].groups[${j}].${section}[${k}].sha`);
          item.entities?.forEach((id, l) => ref(entities, "entity", id, `$.history.changelog[${i}].groups[${j}].${section}[${k}].entities[${l}]`));
        });
      }
    });
    bucket.platform?.forEach((item, j) => {
      checkItemSha(item.sha, `$.history.changelog[${i}].platform[${j}].sha`);
      item.entities?.forEach((id, k) => ref(entities, "entity", id, `$.history.changelog[${i}].platform[${j}].entities[${k}]`));
    });
    const all = [...bucket.groups.flatMap((group) => [...group.breaking, ...group.features, ...group.fixes, ...group.other]), ...(bucket.platform ?? [])];
    const seen = new Set<string>();
    const unique = all.filter((entry) => !seen.has(entry.sha) && (seen.add(entry.sha), true));
    const expect = {
      commits: unique.length,
      breaking: unique.filter((entry) => entry.breaking).length,
      features: unique.filter((entry) => entry.type === "feat").length,
      fixes: unique.filter((entry) => entry.type === "fix").length,
    };
    for (const key of ["commits", "breaking", "features", "fixes"] as const) {
      if (bucket.counts[key] !== expect[key]) ctx.fail(`$.history.changelog[${i}].counts.${key}`, "invalid-value", `counts.${key} is ${bucket.counts[key]} but bucket items yield ${expect[key]}`);
    }
  });

  const insights = snapshot.insights;
  if (insights) {
    const hotspotRefs = (list: Hotspot[], path: string, set?: Set<string>, what?: string) =>
      list.forEach((spot, i) => {
        if (set && what) ref(set, what, spot.id, `${path}[${i}].id`);
        ref(workspaces, "workspace", spot.workspace, `${path}[${i}].workspace`);
      });
    hotspotRefs(insights.hotspots.files, "$.insights.hotspots.files");
    hotspotRefs(insights.hotspots.workspaces, "$.insights.hotspots.workspaces", workspaces, "workspace");
    hotspotRefs(insights.hotspots.entities, "$.insights.hotspots.entities", entities, "entity");
    insights.coChanges.forEach((pair, i) => {
      if (pair.scope !== "workspace") return;
      ref(workspaces, "workspace", pair.a, `$.insights.coChanges[${i}].a`);
      ref(workspaces, "workspace", pair.b, `$.insights.coChanges[${i}].b`);
    });
    insights.orphans.forEach((orphan, i) => {
      ref(entities, "entity", orphan.entity, `$.insights.orphans[${i}].entity`);
      ref(workspaces, "workspace", orphan.workspace, `$.insights.orphans[${i}].workspace`);
    });
    insights.layerViolations.forEach((violation, i) => {
      ref(edges, "edge", violation.edge, `$.insights.layerViolations[${i}].edge`);
      ref(nodes, "node", violation.from, `$.insights.layerViolations[${i}].from`);
      ref(nodes, "node", violation.to, `$.insights.layerViolations[${i}].to`);
    });
    insights.readingOrder.forEach((step, i) => {
      step.workspaces.forEach((id, j) => ref(workspaces, "workspace", id, `$.insights.readingOrder[${i}].workspaces[${j}]`));
      step.flows.forEach((id, j) => ref(flows, "flow", id, `$.insights.readingOrder[${i}].flows[${j}]`));
    });
  }

  if (snapshot.rules) {
    ids(snapshot.rules, "$.rules");
    snapshot.rules.forEach((rule, i) =>
      rule.evidence.forEach((item, j) => {
        ref(entities, "entity", item.entity, `$.rules[${i}].evidence[${j}].entity`);
        ref(workspaces, "workspace", item.workspace, `$.rules[${i}].evidence[${j}].workspace`);
      }),
    );
  }

  if (snapshot.findings) {
    ids(snapshot.findings, "$.findings");
    snapshot.findings.forEach((finding, i) => {
      ref(workspaces, "workspace", finding.workspace, `$.findings[${i}].workspace`);
      ref(entities, "entity", finding.entity, `$.findings[${i}].entity`);
      if (finding.severity !== findingSeverity(finding.tier)) ctx.fail(`$.findings[${i}].severity`, "invalid-value", `severity must match tier "${finding.tier}"`);
      const peers = finding.peers;
      if (peers && peers.comply > peers.total) ctx.fail(`$.findings[${i}].peers.comply`, "invalid-value", "comply cannot exceed total");
      finding.evidence.forEach((item, j) => {
        ref(entities, "entity", item.entity, `$.findings[${i}].evidence[${j}].entity`);
        ref(workspaces, "workspace", item.workspace, `$.findings[${i}].evidence[${j}].workspace`);
      });
    });
  }

  if (snapshot.visualFlows) {
    ids(snapshot.visualFlows, "$.visualFlows");
    snapshot.visualFlows.forEach((flow, i) => {
      ids(flow.steps, `$.visualFlows[${i}].steps`);
      flow.steps.forEach((step, j) => ref(entities, "entity", step.linkedEntity, `$.visualFlows[${i}].steps[${j}].linkedEntity`));
    });
  }

  snapshot.docs.forEach((page, i) =>
    page.mentions.forEach((mention, j) =>
      ref(entities, "entity", mention.entity, `$.docs[${i}].mentions[${j}].entity`),
    ),
  );
}
