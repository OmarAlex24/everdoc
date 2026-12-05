import { formatPermalink, refEntityKindLabel, repoWebUrl, type Flow, type Id, type RefEntity, type RefEntityKind, type Snapshot, type SourceRef, type Workspace } from "@groundtruth/ir";

/** URL-safe slug: lowercase ASCII letters, digits, `_`, and `-`. */
export function slug(text: string): string {
  const out = text
    .normalize("NFKD")
    .toLowerCase()
    .replace(/%3a/g, "-")
    .replace(/[^a-z0-9_]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return out === "" ? "index" : out;
}

/** Location of an entity in the Markdown tree. */
export interface EntityPage {
  /** Path relative to the channel root, e.g. `reference/rpc/thread.md`. */
  path: string;
  /** HTML anchor ID on that page. */
  anchor: string;
}

/**
 * Deterministic page layout of one snapshot: which page documents which workspace,
 * flow, and entity. Shared by the Markdown exporter, `llms-full.txt`, and the MCP server.
 */
export interface PagePlan {
  workspaces: Map<Id, string>;
  /** Slug of every flow (its anchor on `flows.md`, and its page name when it has one). */
  flows: Map<Id, string>;
  /** Flows that get a standalone `flows/<slug>.md` page: key flows first, then by score (see {@link MAX_FLOW_PAGES}). */
  flowPages: Set<Id>;
  entities: Map<Id, EntityPage>;
  rpcNamespaces: Map<string, RefEntity[]>;
  httpGroups: Map<string, RefEntity[]>;
  /** Schema page key → schemas, grouped by owning workspace (split by directory past {@link MAX_SCHEMAS_PER_PAGE}). */
  schemaModules: Map<string, RefEntity[]>;
  /** Schema page key → display label, e.g. `contracts` or `server/orchestration`. */
  schemaLabels: Map<string, string>;
}

/** Flows with a standalone page; the rest are listed compactly on `flows.md`. */
export const MAX_FLOW_PAGES = 60;

/** A schema group larger than this is split by directory, then by file. */
export const MAX_SCHEMAS_PER_PAGE = 250;

const SINGLE_PAGE: Partial<Record<RefEntityKind, string>> = {
  "cli-command": "reference/cli.md",
  "env-var": "reference/env.md",
  "ipc-channel": "reference/ipc.md",
  "mcp-tool": "reference/mcp.md",
  "mcp-resource": "reference/mcp.md",
  "mcp-prompt": "reference/mcp.md",
  route: "reference/routes.md",
  event: "reference/events.md",
  "external-process": "reference/processes.md",
  "config-file": "reference/config.md",
};

const plans = new WeakMap<Snapshot, PagePlan>();

export function planPages(snapshot: Snapshot): PagePlan {
  const cached = plans.get(snapshot);
  if (cached) return cached;
  const workspaces = uniqueSlugs(
    [...snapshot.workspaces].sort((a, b) => cmp(a.id, b.id)),
    (workspace) => workspace.id,
    (workspace) => slug(workspace.name.replace(/^@/, "")),
  );
  const flows = uniqueSlugs(
    [...snapshot.flows].sort((a, b) => cmp(a.id, b.id)),
    (flow) => flow.id,
    (flow) => slug(safeDecode(flow.id.replace(/^flow:/, ""))),
  );
  const byId = new Map(snapshot.workspaces.map((workspace) => [workspace.id, workspace]));
  const entities = new Map<Id, EntityPage>();
  const group = (map: Map<string, RefEntity[]>, key: string, entity: RefEntity) => {
    const list = map.get(key);
    if (list) list.push(entity);
    else map.set(key, [entity]);
  };
  const rpcRaw = new Map<string, RefEntity[]>();
  const httpRaw = new Map<string, RefEntity[]>();
  for (const entity of snapshot.entities) {
    if (entity.kind === "rpc") group(rpcRaw, slug(rpcNamespace(entity)), entity);
    else if (entity.kind === "http-route") group(httpRaw, slug(httpGroup(entity.path)), entity);
  }
  const sortGroups = (map: Map<string, RefEntity[]>) => new Map([...map].sort(([a], [b]) => cmp(a, b)).map(([key, list]) => [key, list.sort((a, b) => cmp(a.name, b.name) || cmp(a.id, b.id))]));
  const rpcNamespaces = sortGroups(rpcRaw);
  const httpGroups = sortGroups(httpRaw);
  const schemaLabels = new Map<string, string>();
  const schemaRaw = new Map<string, RefEntity[]>();
  const usedSchemaKeys = new Set<string>();
  for (const [label, list] of schemaGroups(snapshot.entities.filter((entity) => entity.kind === "schema"), byId)) {
    let key = slug(label);
    for (let n = 2; usedSchemaKeys.has(key); n++) key = `${slug(label)}-${n}`;
    usedSchemaKeys.add(key);
    schemaLabels.set(key, label);
    schemaRaw.set(key, list);
  }
  const schemaModules = sortGroups(schemaRaw);
  for (const [key, list] of rpcNamespaces) for (const entity of list) entities.set(entity.id, { path: `reference/rpc/${key}.md`, anchor: slug(entity.id) });
  for (const [key, list] of httpGroups) for (const entity of list) entities.set(entity.id, { path: `reference/http/${key}.md`, anchor: slug(entity.id) });
  for (const [key, list] of schemaModules) for (const entity of list) entities.set(entity.id, { path: `reference/schemas/${key}.md`, anchor: slug(entity.id) });
  for (const entity of snapshot.entities) {
    const path = SINGLE_PAGE[entity.kind];
    if (path) entities.set(entity.id, { path, anchor: slug(entity.id) });
  }
  const flowPages = new Set(rankFlows(snapshot.flows).slice(0, MAX_FLOW_PAGES).map((flow) => flow.id));
  const plan: PagePlan = { workspaces, flows, flowPages, entities, rpcNamespaces, httpGroups, schemaModules, schemaLabels };
  plans.set(snapshot, plan);
  return plan;
}

export function rpcNamespace(entity: Extract<RefEntity, { kind: "rpc" }>): string {
  if (entity.namespace) return entity.namespace;
  const cut = Math.max(entity.method.lastIndexOf("."), entity.method.lastIndexOf("/"));
  return cut > 0 ? entity.method.slice(0, cut) : "default";
}

/** First static path segment (two for `/api/...`), e.g. `api-users` for `/api/users/:id`. */
export function httpGroup(path: string): string {
  const segments = path.split("/").filter((segment) => segment && !/^[:*{$[]/.test(segment));
  if (segments.length === 0) return "root";
  return (segments[0] === "api" || /^v\d+$/.test(segments[0] as string)) && segments[1] ? `${segments[0]}-${segments[1]}` : (segments[0] as string);
}

/** True for flows pinned in the config or tagged `key` by the engine. */
export function isKeyFlow(flow: Flow): boolean {
  return flow.pinned || (flow.tags?.includes("key") ?? false);
}

/** Flows in display order: key flows first, then by score, step count, and ID. */
export function rankFlows(flows: readonly Flow[]): Flow[] {
  return [...flows].sort((a, b) => Number(isKeyFlow(b)) - Number(isKeyFlow(a)) || (b.score ?? 0) - (a.score ?? 0) || b.steps.length - a.steps.length || cmp(a.id, b.id));
}

/** Markdown location of a flow: its own page, or its anchor on `flows.md`. */
export function flowDocPath(plan: PagePlan, flowId: Id): string {
  const name = plan.flows.get(flowId) ?? slug(flowId);
  return plan.flowPages.has(flowId) ? `flows/${name}.md` : `flows.md#${name}`;
}

/**
 * Groups schemas into pages by owning workspace (short name). A group with more than
 * {@link MAX_SCHEMAS_PER_PAGE} schemas is split by the next directory level under the
 * workspace (`src/` and `lib/` are skipped), down to single files. Returns label → schemas,
 * e.g. `contracts` or `server/orchestration`.
 */
export function schemaGroups(schemas: readonly RefEntity[], workspaces: ReadonlyMap<Id, Workspace>): Map<string, RefEntity[]> {
  const buckets = new Map<string, Array<{ entity: RefEntity; parts: string[] }>>();
  for (const entity of schemas) {
    const workspace = entity.workspace ? workspaces.get(entity.workspace) : undefined;
    const path = entity.source.path.replace(/\.[cm]?[jt]sx?$/, "");
    const inner = !workspace || workspace.path === "." ? path : path.slice(workspace.path.length + 1);
    const parts = inner.replace(/^(src|lib)\//, "").split("/");
    const owner = workspace ? shortName(workspace.name) : (path.includes("/") ? (path.split("/")[0] as string) : "root");
    let bucket = buckets.get(owner);
    if (!bucket) buckets.set(owner, (bucket = []));
    bucket.push({ entity, parts: workspace ? parts : parts.slice(1) });
  }
  const out = new Map<string, RefEntity[]>();
  const split = (label: string, items: Array<{ entity: RefEntity; parts: string[] }>, depth: number): void => {
    if (items.length <= MAX_SCHEMAS_PER_PAGE || items.every((item) => item.parts.length <= depth)) {
      out.set(label, items.map((item) => item.entity));
      return;
    }
    const children = new Map<string, Array<{ entity: RefEntity; parts: string[] }>>();
    for (const item of items) {
      const key = item.parts.length > depth ? (item.parts[depth] as string) : "(root)";
      let child = children.get(key);
      if (!child) children.set(key, (child = []));
      child.push(item);
    }
    for (const [key, child] of [...children].sort(([a], [b]) => cmp(a, b))) split(`${label}/${key}`, child, depth + 1);
  };
  for (const [owner, items] of [...buckets].sort(([a], [b]) => cmp(a, b))) split(owner, items, 0);
  return out;
}

function uniqueSlugs<T>(items: readonly T[], id: (item: T) => Id, make: (item: T) => string): Map<Id, string> {
  const out = new Map<Id, string>();
  const used = new Set<string>();
  for (const item of items) {
    const base = make(item);
    let candidate = base;
    for (let n = 2; used.has(candidate); n++) candidate = `${base}-${n}`;
    used.add(candidate);
    out.set(id(item), candidate);
  }
  return out;
}

function safeDecode(text: string): string {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

/** Relative link from one page to another (both relative to the same root). */
export function relLink(from: string, to: string): string {
  const fromParts = from.split("/").slice(0, -1);
  const toParts = to.split("/");
  let common = 0;
  while (common < fromParts.length && common < toParts.length - 1 && fromParts[common] === toParts[common]) common++;
  return [...Array<string>(fromParts.length - common).fill(".."), ...toParts.slice(common)].join("/");
}

/**
 * Permalink to a source location at the snapshot's commit; undefined without a commit, without a
 * browsable repository URL, or when `privacy.stripSourceLinks` is set.
 */
export function permalink(snapshot: Snapshot, source: SourceRef | undefined): string | undefined {
  const repo = repoWebUrl(snapshot.meta);
  if (!source || !snapshot.meta.commit || !repo) return undefined;
  try {
    return formatPermalink(repo, snapshot.meta.commit, source);
  } catch {
    return undefined;
  }
}

export function sourceLabel(source: SourceRef): string {
  return `${source.path}${source.line !== undefined ? `:${source.line}` : ""}`;
}

/** `[path:line](permalink)`, or plain code when no permalink can be built. */
export function sourceLink(snapshot: Snapshot, source: SourceRef | undefined): string {
  if (!source) return "";
  const url = permalink(snapshot, source);
  return url ? `[${sourceLabel(source)}](${url})` : code(sourceLabel(source));
}

/** Escapes a value for a Markdown table cell. */
export function cell(value: unknown): string {
  if (value === undefined || value === null || value === "") return "";
  return String(value).replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
}

export function table(headers: string[], rows: unknown[][]): string {
  if (rows.length === 0) return "_None._\n";
  return [`| ${headers.join(" | ")} |`, `| ${headers.map(() => "---").join(" | ")} |`, ...rows.map((row) => `| ${row.map(cell).join(" | ")} |`)].join("\n") + "\n";
}

export function code(text: string): string {
  const ticks = text.includes("`") ? "``" : "`";
  return `${ticks}${text}${ticks}`;
}

export function shortSha(sha: string): string {
  return sha.slice(0, 12);
}

export function cmp(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** First line of free text, trimmed to `max` characters. */
export function oneLine(text: string | undefined, max = 160): string {
  if (!text) return "";
  const line = text.trim().split(/\r?\n/)[0]?.trim() ?? "";
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

export function attr(entity: RefEntity, key: string): number {
  const value = entity.attributes?.[key];
  return typeof value === "number" ? value : 0;
}

export function shortName(name: string): string {
  return name.replace(/^@[^/]+\//, "");
}

/** Counts entities per kind. */
export function kindCounts(snapshot: Snapshot): Map<RefEntityKind, number> {
  const counts = new Map<RefEntityKind, number>();
  for (const entity of snapshot.entities) counts.set(entity.kind, (counts.get(entity.kind) ?? 0) + 1);
  return counts;
}

export function kindTitle(kind: RefEntityKind, count = 2): string {
  return refEntityKindLabel(kind, count);
}

export function capitalize(text: string): string {
  return text.length > 0 ? (text[0] as string).toUpperCase() + text.slice(1) : text;
}
