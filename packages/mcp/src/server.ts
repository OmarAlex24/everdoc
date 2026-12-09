import { diffSnapshots } from "@everdoc/diff";
import { DIFF_SEVERITIES, FEATURE_TIERS, REF_ENTITY_KINDS, RULE_CATEGORIES, type FindingTier, type RuleCategory, type Snapshot, type SnapshotDiff } from "@everdoc/ir";
import { renderAgentsRulesMarkdown, renderCursorRuleMdc, renderMarkdownPages, renderSkillMarkdown } from "@everdoc/llms";
import { McpServer, ResourceTemplate } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import type { DataSource } from "./data-source.js";
import { architecture, docDetails, entityDetails, findEntity, findFlow, flowDetails, FINDING_QUERY_TIERS, HOTSPOT_QUERY_SCOPES, findingsOf, hotspotsOf, impactOf, rulesOf, changelogOf, featureDetails, featuresOf, search, SEARCH_TYPES, usagesOf, type HotspotQueryScope } from "./query.js";

export const MCP_SERVER_NAME = "everdoc";
export const MCP_SERVER_VERSION = "0.1.0";

export interface EverdocMcpOptions {
  /** Channel used when a tool call omits `channel`. Defaults to `stable`, else the first channel. */
  defaultChannel?: string;
  name?: string;
  version?: string;
}

const INSTRUCTIONS = `Everdoc exposes a repository's architecture, compiled from source by static analysis (no LLM): workspaces, protocol edges, reference entities (CLI commands, env vars, RPC methods, HTTP routes, IPC channels, MCP tools, UI routes, schemas), execution flows, documentation drift, and structural diffs between release channels.
Start with \`search\` to find IDs, then \`get_entity\` / \`find_usages\` / \`get_flow\`. Use \`list_features\` / \`get_feature\` / \`get_changelog\` for vertical feature slices and feature-grouped history. Use \`get_architecture\` for the big picture and \`diff_channels\` for what changed between channels (breaking changes come with commit/PR evidence). Before editing, call \`get_impact\` for the blast radius of a workspace or entity, \`get_hotspots\` for files that keep absorbing fixes and files that change together, and \`get_rules\` for the repository's evidence-backed engineering rules. Call \`get_findings\` for deterministic defects, risks, and hygiene findings. Every tool accepts an optional \`channel\`. Rendered Markdown pages are available as \`docs://{channel}/{path}\` resources.`;

const pageCache = new WeakMap<Snapshot, Record<string, string>>();
const diffCache = new WeakMap<Snapshot, WeakMap<Snapshot, SnapshotDiff>>();

/** Creates an MCP server whose tools and resources read from `dataSource`. */
export function createEverdocMcpServer(dataSource: DataSource, options: EverdocMcpOptions = {}): McpServer {
  const server = new McpServer({ name: options.name ?? MCP_SERVER_NAME, version: options.version ?? MCP_SERVER_VERSION }, { instructions: INSTRUCTIONS });

  const resolveChannel = async (requested: string | undefined): Promise<string> => {
    const channels = await dataSource.channels();
    if (channels.length === 0) throw new Error(`No snapshots found in ${dataSource.origin}`);
    const wanted = requested ?? options.defaultChannel;
    if (wanted) {
      if (!channels.includes(wanted)) throw new Error(`Unknown channel "${wanted}". Available: ${channels.join(", ")}`);
      return wanted;
    }
    return channels.includes("stable") ? "stable" : (channels[0] as string);
  };
  const load = async (requested: string | undefined) => {
    const channel = await resolveChannel(requested);
    return { channel, snapshot: await dataSource.snapshot(channel) };
  };
  const pagesFor = async (channel: string, snapshot: Snapshot) => {
    let pages = pageCache.get(snapshot);
    if (!pages) {
      const diffs: SnapshotDiff[] = [];
      for (const pair of await dataSource.compares()) {
        if (pair.base !== channel && pair.head !== channel) continue;
        const diff = await dataSource.diff(pair.base, pair.head);
        if (diff) diffs.push(diff);
      }
      pages = renderMarkdownPages(snapshot, diffs);
      pageCache.set(snapshot, pages);
    }
    return pages;
  };
  const tool = <Args>(handler: (args: Args) => Promise<unknown>) => async (args: Args): Promise<CallToolResult> => {
    try {
      // Compact JSON: half the tokens of pretty-printed output for the same content.
      return { content: [{ type: "text", text: JSON.stringify(await handler(args)) }] };
    } catch (error) {
      return { isError: true, content: [{ type: "text", text: (error as Error).message }] };
    }
  };
  const channelArg = z.string().optional().describe("Release channel, e.g. `stable` or `nightly`. Defaults to `stable` (or the server's channel).");
  const readOnly = { readOnlyHint: true, idempotentHint: true, openWorldHint: false } as const;

  server.registerTool(
    "search",
    {
      title: "Search the architecture",
      description: "Scored search across reference entities, workspaces, flows, and ingested docs. Returns IDs to pass to the other tools, plus docs:// resources and source permalinks.",
      inputSchema: {
        query: z.string().min(1).describe("Name, ID, method, path, or keywords, e.g. `thread.create`, `DATABASE_URL`, `/api/users`."),
        channel: channelArg,
        kind: z.string().optional().describe(`Restrict to an entity kind (${REF_ENTITY_KINDS.join(", ")}), or a result type (${SEARCH_TYPES.join(", ")}).`),
        limit: z.number().int().min(1).max(100).optional().describe("Maximum results (default 10)."),
      },
      annotations: readOnly,
    },
    tool(async ({ query, channel, kind, limit }: { query: string; channel?: string; kind?: string; limit?: number }) => {
      const loaded = await load(channel);
      return { channel: loaded.channel, query, ...search(loaded.snapshot, loaded.channel, query, { ...(kind ? { kind } : {}), ...(limit ? { limit } : {}) }) };
    }),
  );

  server.registerTool(
    "get_entity",
    {
      title: "Get an entity",
      description: "Full definition of a reference entity (CLI command, env var, RPC, HTTP route, IPC channel, MCP tool, route, schema, ...): TypeShape, rendered signature, handler/caller wiring, protocol edges, usages, flows, source permalink, and docs page.",
      inputSchema: { id: z.string().min(1).describe("Entity ID (e.g. `rpc:thread.create`) or exact name."), channel: channelArg },
      annotations: readOnly,
    },
    tool(async ({ id, channel }: { id: string; channel?: string }) => {
      const loaded = await load(channel);
      const entity = findEntity(loaded.snapshot, id);
      if (!entity) throw new Error(`No entity "${id}" in channel ${loaded.channel}. Use \`search\` to find IDs.`);
      return entityDetails(loaded.snapshot, loaded.channel, entity);
    }),
  );

  server.registerTool(
    "list_entities",
    {
      title: "List entities of a kind",
      description: "Paginated list of reference entities of one kind, optionally restricted to a workspace.",
      inputSchema: {
        kind: z.enum(REF_ENTITY_KINDS).describe("Entity kind."),
        channel: channelArg,
        workspace: z.string().optional().describe("Workspace ID, package name, short name, or path."),
        limit: z.number().int().min(1).max(500).optional().describe("Page size (default 50)."),
        offset: z.number().int().min(0).optional().describe("Items to skip (default 0)."),
      },
      annotations: readOnly,
    },
    tool(async ({ kind, channel, workspace, limit, offset }: { kind: (typeof REF_ENTITY_KINDS)[number]; channel?: string; workspace?: string; limit?: number; offset?: number }) => {
      const loaded = await load(channel);
      const workspaces = new Map(loaded.snapshot.workspaces.map((item) => [item.id, item]));
      let wsId: string | undefined;
      if (workspace) {
        const match = loaded.snapshot.workspaces.find((item) => item.id === workspace || item.name === workspace || item.path === workspace || item.name.replace(/^@[^/]+\//, "") === workspace);
        if (!match) throw new Error(`Unknown workspace "${workspace}"`);
        wsId = match.id;
      }
      const all = loaded.snapshot.entities.filter((entity) => entity.kind === kind && (!wsId || entity.workspace === wsId));
      const start = offset ?? 0;
      const size = limit ?? 50;
      return {
        channel: loaded.channel,
        kind,
        total: all.length,
        offset: start,
        items: all.slice(start, start + size).map((entity) => ({ id: entity.id, name: entity.name, ...(entity.workspace ? { workspace: workspaces.get(entity.workspace)?.name ?? entity.workspace } : {}), ...(entity.description ? { description: entity.description.split("\n")[0] } : {}), source: `${entity.source.path}${entity.source.line ? `:${entity.source.line}` : ""}` })),
        ...(start + size < all.length ? { nextOffset: start + size } : {}),
      };
    }),
  );

  server.registerTool(
    "find_usages",
    {
      title: "Find usages",
      description: "Where an entity is used: call sites with permalinks, protocol edges that carry it, flow steps, entities whose shapes reference it, and documentation mentions/links.",
      inputSchema: { id: z.string().min(1).describe("Entity ID or exact name."), channel: channelArg },
      annotations: readOnly,
    },
    tool(async ({ id, channel }: { id: string; channel?: string }) => {
      const loaded = await load(channel);
      const entity = findEntity(loaded.snapshot, id);
      if (!entity) throw new Error(`No entity "${id}" in channel ${loaded.channel}`);
      return usagesOf(loaded.snapshot, loaded.channel, entity);
    }),
  );

  server.registerTool(
    "get_flow",
    {
      title: "Get an execution flow",
      description: "Step-by-step execution flow (e.g. caller → RPC → handler → downstream modules) with node labels, entities, source permalinks, and completeness (`partial` when a hop is dynamic).",
      inputSchema: { id: z.string().min(1).describe("Flow ID (e.g. `flow:rpc%3Athread.create`), title, or page slug."), channel: channelArg },
      annotations: readOnly,
    },
    tool(async ({ id, channel }: { id: string; channel?: string }) => {
      const loaded = await load(channel);
      const flow = findFlow(loaded.snapshot, id);
      if (!flow) throw new Error(`No flow "${id}" in channel ${loaded.channel}. Use \`search\` with kind \`flow\`.`);
      return flowDetails(loaded.snapshot, loaded.channel, flow);
    }),
  );

  server.registerTool(
    "list_features",
    {
      title: "List vertical features",
      description: "Ranked deterministic vertical feature clusters assembled across workspaces from protocol, graph, database, state-machine, flow, and documentation evidence.",
      inputSchema: { channel: channelArg, tier: z.enum(FEATURE_TIERS).optional().describe("Only product features or internal subsystems."), limit: z.number().int().min(1).max(200).optional(), offset: z.number().int().min(0).optional() },
      annotations: readOnly,
    },
    tool(async ({ channel, tier, limit, offset }: { channel?: string; tier?: (typeof FEATURE_TIERS)[number]; limit?: number; offset?: number }) => {
      const loaded = await load(channel);
      return featuresOf(loaded.snapshot, loaded.channel, { ...(tier ? { tier } : {}), ...(limit ? { limit } : {}), ...(offset ? { offset } : {}) });
    }),
  );

  server.registerTool(
    "get_feature",
    {
      title: "Get a vertical feature",
      description: "Vertical breakdown of one feature: factual summary, workspaces and modules, API surface entities, database tables, state machines, feature flags, flows, docs, and recent attributed commits.",
      inputSchema: { id: z.string().min(1).describe("Feature ID, slug, title, or unique partial slug."), channel: channelArg },
      annotations: readOnly,
    },
    tool(async ({ id, channel }: { id: string; channel?: string }) => {
      const loaded = await load(channel);
      return featureDetails(loaded.snapshot, loaded.channel, id);
    }),
  );

  server.registerTool(
    "get_changelog",
    {
      title: "Get feature-grouped changelog",
      description: "Release or rolling-window changelog buckets grouped by vertical feature, with platform/cross-cutting commits separated by entropy heuristics.",
      inputSchema: { channel: channelArg, bucket: z.string().optional().describe("Bucket ID, label, or tag."), feature: z.string().optional().describe("Feature ID, slug, or title."), limit: z.number().int().min(1).max(100).optional() },
      annotations: readOnly,
    },
    tool(async ({ channel, bucket, feature, limit }: { channel?: string; bucket?: string; feature?: string; limit?: number }) => {
      const loaded = await load(channel);
      return changelogOf(loaded.snapshot, loaded.channel, { ...(bucket ? { bucket } : {}), ...(feature ? { feature } : {}), ...(limit ? { limit } : {}) });
    }),
  );

  server.registerTool(
    "diff_channels",
    {
      title: "Diff two channels",
      description: "Structural diff between two channels (default: the first configured compare pair, else stable → nightly): headline, counts, entity changes with severity (breaking/notable/patch), field-level changes, commit/PR evidence, and subsystem release notes.",
      inputSchema: {
        base: z.string().optional().describe("Base channel (default `stable`)."),
        head: z.string().optional().describe("Head channel (default `nightly`)."),
        kind: z.enum(REF_ENTITY_KINDS).optional().describe("Only entity changes of this kind."),
        severity: z.enum(DIFF_SEVERITIES).optional().describe("Only changes of this severity."),
        subsystem: z.string().optional().describe("Only changes and release notes of this subsystem."),
        limit: z.number().int().min(1).max(500).optional().describe("Maximum entity changes (default 50)."),
      },
      annotations: readOnly,
    },
    tool(async ({ base, head, kind, severity, subsystem, limit }: { base?: string; head?: string; kind?: string; severity?: string; subsystem?: string; limit?: number }) => {
      const channels = await dataSource.channels();
      const pairs = await dataSource.compares();
      const fallback = pairs[0] ?? (channels.includes("stable") && channels.includes("nightly") ? { base: "stable", head: "nightly" } : { base: channels[0] ?? "", head: channels[1] ?? "" });
      const baseChannel = base ?? (head ? (pairs.find((pair) => pair.head === head)?.base ?? fallback.base) : fallback.base);
      const headChannel = head ?? pairs.find((pair) => pair.base === baseChannel)?.head ?? fallback.head;
      for (const name of [baseChannel, headChannel]) if (!channels.includes(name)) throw new Error(`Unknown channel "${name}". Available: ${channels.join(", ")}`);
      if (baseChannel === headChannel) throw new Error("`base` and `head` must differ");
      let diff = await dataSource.diff(baseChannel, headChannel);
      let computed = false;
      if (!diff) {
        const [a, b] = await Promise.all([dataSource.snapshot(baseChannel), dataSource.snapshot(headChannel)]);
        let byHead = diffCache.get(a);
        if (!byHead) diffCache.set(a, (byHead = new WeakMap()));
        diff = byHead.get(b) ?? diffSnapshots(a, b);
        byHead.set(b, diff);
        computed = true;
      }
      const changes = diff.entities.filter((change) => (!kind || change.kind === kind) && (!severity || change.severity === severity) && (!subsystem || change.subsystem === subsystem));
      const max = limit ?? 50;
      return {
        base: diff.base,
        head: diff.head,
        precomputed: !computed,
        headline: diff.headline,
        summary: diff.summary,
        commits: diff.commits,
        matched: changes.length,
        changes: changes.slice(0, max).map((change) => ({ ...change, fieldChanges: change.fieldChanges.slice(0, 10) })),
        features: (diff.features ?? []).slice(0, max),
        // Without a subsystem filter, notes are an index (headline + section sizes); pass `subsystem` for items.
        notes: subsystem
          ? diff.notes
              .filter((note) => note.subsystem === subsystem)
              .map((note) => ({ ...note, sections: note.sections.map((section) => ({ kind: section.kind, title: section.title, total: section.items.length, items: section.items.slice(0, 50).map((item) => ({ ...item, entities: item.entities.slice(0, 5) })) })) }))
          : diff.notes.map((note) => ({ subsystem: note.subsystem, headline: note.headline, sections: Object.fromEntries(note.sections.map((section) => [section.kind, section.items.length])) })),
        layerViolations: diff.graph.layerViolations.filter((violation) => violation.status !== "persisting"),
        findings: { introduced: (diff.findings?.introduced ?? []).slice(0, max), introducedTotal: diff.findings?.introduced.length ?? 0, persisting: diff.findings?.persisting.length ?? 0, resolved: diff.findings?.resolved.length ?? 0 },
        docs: { becameStale: diff.docs.becameStale.map((page) => page.path), fixed: diff.docs.fixed.map((page) => page.path) },
      };
    }),
  );

  server.registerTool(
    "get_architecture",
    {
      title: "Get the architecture graph",
      description: "Nodes, edges (imports and RPC/HTTP/IPC/MCP/spawn protocol edges), package families, and hidden-edge notes of a view (`system`, `workspaces`, `packages`), or the module view and wiring of one workspace.",
      inputSchema: {
        view: z.string().optional().describe("`system` (default), `workspaces`, `packages`, or a view ID."),
        workspace: z.string().optional().describe("Workspace ID, package name, short name, or path; returns its module view and protocol edges."),
        channel: channelArg,
      },
      annotations: readOnly,
    },
    tool(async ({ view, workspace, channel }: { view?: string; workspace?: string; channel?: string }) => {
      const loaded = await load(channel);
      return architecture(loaded.snapshot, loaded.channel, { ...(view ? { view } : {}), ...(workspace ? { workspace } : {}) });
    }),
  );

  server.registerTool(
    "get_doc",
    {
      title: "Get an ingested doc",
      description: "Metadata of a hand-written documentation page from the repository: title, headings, links (with broken flags), entity mentions, drift findings, and status (fresh/stale/broken).",
      inputSchema: { path: z.string().min(1).describe("Repository path of the page, e.g. `docs/architecture.md` (a path suffix also works)."), channel: channelArg },
      annotations: readOnly,
    },
    tool(async ({ path, channel }: { path: string; channel?: string }) => {
      const loaded = await load(channel);
      return docDetails(loaded.snapshot, loaded.channel, path);
    }),
  );

  server.registerTool(
    "get_hotspots",
    {
      title: "Get bug hotspots and coupling",
      description: "Deterministic insights from git history and the IR: files, workspaces, and entities ranked by fix and revert commits (with fix-of-fix follow-ups and sample commits/PRs), co-change pairs (temporal coupling, flagged `hiddenCoupling` when no static import connects them), and orphan contracts (RPC/HTTP/IPC/MCP with no handler or no callers).",
      inputSchema: {
        channel: channelArg,
        scope: z.enum(HOTSPOT_QUERY_SCOPES).optional().describe("One section (default: all): files, workspaces, entities, co-changes, or orphans."),
        limit: z.number().int().min(1).max(100).optional().describe("Items per section (default 10)."),
      },
      annotations: readOnly,
    },
    tool(async ({ channel, scope, limit }: { channel?: string; scope?: HotspotQueryScope; limit?: number }) => {
      const loaded = await load(channel);
      return hotspotsOf(loaded.snapshot, loaded.channel, { ...(scope ? { scope } : {}), ...(limit ? { limit } : {}) });
    }),
  );

  server.registerTool(
    "get_rules",
    {
      title: "Get engineering rules",
      description: "Evidence-backed engineering rules synthesized from the code and its history (boundaries, contract wiring, co-change, hotspots, docs hygiene), each with its ratio, confidence, and citations. `format` returns them as JSON or as a ready-to-use AGENTS.md section, SKILL.md, or Cursor .mdc rule.",
      inputSchema: {
        channel: channelArg,
        category: z.enum(RULE_CATEGORIES).optional().describe("Only rules of this category."),
        format: z.enum(["json", "agents-md", "skill-md", "cursor-mdc"]).optional().describe("Output format (default json)."),
      },
      annotations: readOnly,
    },
    async ({ channel, category, format }: { channel?: string; category?: RuleCategory; format?: "json" | "agents-md" | "skill-md" | "cursor-mdc" }): Promise<CallToolResult> => {
      try {
        const loaded = await load(channel);
        const rules = rulesOf(loaded.snapshot, category);
        if (!format || format === "json") return { content: [{ type: "text", text: JSON.stringify({ channel: loaded.channel, ...(category ? { category } : {}), total: rules.length, rules }) }] };
        const scoped: Snapshot = { ...loaded.snapshot, rules };
        const text = format === "agents-md" ? renderAgentsRulesMarkdown(scoped) : format === "skill-md" ? renderSkillMarkdown(scoped) : renderCursorRuleMdc(scoped);
        return { content: [{ type: "text", text }] };
      } catch (error) {
        return { isError: true, content: [{ type: "text", text: (error as Error).message }] };
      }
    },
  );

  server.registerTool(
    "get_findings",
    {
      title: "Get deterministic findings",
      description: "Evidence-backed defects, risks, and hygiene findings synthesized by hard anti-noise gates: broken IPC/contract wiring, layer violations, duplicate or broken HTTP calls, unsafe env exposure, Electron hardening, and untyped boundaries.",
      inputSchema: {
        channel: channelArg,
        tier: z.enum(FINDING_QUERY_TIERS).optional().describe("Only findings of this tier."),
        check: z.string().optional().describe("Exact check id, e.g. `ipc/invoke-without-handler`."),
        entity: z.string().optional().describe("Entity ID the finding belongs to."),
        path: z.string().optional().describe("Repository path (a suffix also works)."),
        limit: z.number().int().min(1).max(200).optional().describe("Maximum findings (default 50)."),
      },
      annotations: readOnly,
    },
    tool(async ({ channel, tier, check, entity, path, limit }: { channel?: string; tier?: FindingTier; check?: string; entity?: string; path?: string; limit?: number }) => {
      const loaded = await load(channel);
      return findingsOf(loaded.snapshot, loaded.channel, { ...(tier ? { tier } : {}), ...(check ? { check } : {}), ...(entity ? { entity } : {}), ...(path ? { path } : {}), ...(limit ? { limit } : {}) });
    }),
  );

  server.registerTool(
    "get_impact",
    {
      title: "Get the blast radius",
      description: "What a change to a workspace or entity can reach: direct dependents (importers, callers, handlers, protocol edges), transitive dependents, affected apps and runtimes, and the contracts (RPC/HTTP/IPC/MCP/CLI) in its surface.",
      inputSchema: { id: z.string().min(1).describe("Workspace ID, package name, short name, or path; or an entity ID or exact name."), channel: channelArg },
      annotations: readOnly,
    },
    tool(async ({ id, channel }: { id: string; channel?: string }) => {
      const loaded = await load(channel);
      return impactOf(loaded.snapshot, loaded.channel, id);
    }),
  );

  server.registerResource(
    "docs",
    new ResourceTemplate("docs://{channel}/{+path}", {
      list: async () => {
        const resources: Array<{ uri: string; name: string; mimeType: string }> = [];
        for (const channel of await dataSource.channels()) {
          const pages = await pagesFor(channel, await dataSource.snapshot(channel));
          for (const path of Object.keys(pages)) {
            if (path.startsWith("flows/") || path.startsWith("reference/schemas/") || path.startsWith("architecture/")) continue;
            resources.push({ uri: `docs://${channel}/${path}`, name: `${channel}/${path}`, mimeType: "text/markdown" });
          }
        }
        return { resources };
      },
    }),
    { title: "Rendered Markdown pages", description: "Every Everdoc page as Markdown: index, architecture, flows, references, changes, coverage, and compare pages.", mimeType: "text/markdown" },
    async (uri, variables) => {
      const channel = String(variables["channel"]);
      const path = String(Array.isArray(variables["path"]) ? variables["path"].join("/") : variables["path"]).replace(/#.*$/, "");
      const { snapshot } = await load(channel);
      const pages = await pagesFor(channel, snapshot);
      const text = pages[path];
      if (text === undefined) throw new Error(`No page "${path}" in channel ${channel}`);
      return { contents: [{ uri: uri.href, mimeType: "text/markdown", text }] };
    },
  );

  return server;
}

/** Serves `dataSource` over stdio (used by `everdoc mcp`). Resolves once connected. */
export async function startStdioMcpServer(dataSource: DataSource, options: EverdocMcpOptions = {}): Promise<McpServer> {
  const server = createEverdocMcpServer(dataSource, options);
  await server.connect(new StdioServerTransport());
  return server;
}

export interface McpFetchHandlerOptions extends EverdocMcpOptions {
  /** Add permissive CORS headers so browser-based MCP clients can connect. Default `true`. */
  cors?: boolean;
}

const CORS_HEADERS: Record<string, string> = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "POST, OPTIONS",
  "access-control-allow-headers": "content-type, accept, mcp-protocol-version, mcp-session-id, last-event-id, authorization",
  "access-control-expose-headers": "mcp-session-id, mcp-protocol-version",
};

/**
 * A stateless MCP Streamable HTTP endpoint as a Web-standard `Request → Response`
 * function (Cloudflare Workers / Pages Functions, Deno, Bun, Node 18+). Mount it at
 * `/mcp` or `/{channel}/mcp`; the channel in the path becomes the default channel.
 * Every POST gets a fresh server with JSON responses; no session state is kept.
 */
export function createMcpFetchHandler(dataSource: DataSource, options: McpFetchHandlerOptions = {}): (request: Request) => Promise<Response> {
  const cors = options.cors !== false;
  const withCors = (response: Response): Response => {
    if (!cors) return response;
    const headers = new Headers(response.headers);
    for (const [key, value] of Object.entries(CORS_HEADERS)) headers.set(key, value);
    return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
  };
  return async (request) => {
    if (request.method === "OPTIONS") return withCors(new Response(null, { status: 204 }));
    if (request.method !== "POST") {
      return withCors(new Response(JSON.stringify({ jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed: this stateless endpoint only accepts POST." }, id: null }), { status: 405, headers: { allow: "POST, OPTIONS", "content-type": "application/json" } }));
    }
    let defaultChannel = options.defaultChannel;
    const match = /\/([a-z][a-z0-9-]*)\/mcp\/?$/.exec(new URL(request.url).pathname);
    if (match && (await dataSource.channels()).includes(match[1] as string)) defaultChannel = match[1];
    const server = createEverdocMcpServer(dataSource, { ...options, ...(defaultChannel ? { defaultChannel } : {}) });
    const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    await server.connect(transport);
    try {
      return withCors(await transport.handleRequest(request));
    } finally {
      await server.close();
    }
  };
}
