import {
  computeShapeHash,
  computeSnapshotContentHash,
  makeEdgeId,
  makeEntityId,
  synthesizeRules,
  type RefEntity,
  type Snapshot,
  type TypeShape,
} from "../src/index.js";

const ws = {
  web: makeEntityId("workspace", "@acme/web"),
  server: makeEntityId("workspace", "@acme/server"),
};

const idStr: TypeShape = { kind: "primitive", name: "string" };
const threadShape: TypeShape = {
  kind: "object",
  fields: [
    { name: "title", type: idStr, description: "Display title" },
    { name: "id", type: idStr },
  ],
};

const e = {
  cli: makeEntityId("cli-command", "acme", "serve"),
  env: makeEntityId("env-var", "ACME_PORT"),
  rpc: makeEntityId("rpc", "thread.create"),
  http: makeEntityId("http-route", "GET", "/api/threads/:id"),
  ipc: makeEntityId("ipc-channel", "desktop:open-file"),
  tool: makeEntityId("mcp-tool", "search"),
  resource: makeEntityId("mcp-resource", "acme://threads"),
  prompt: makeEntityId("mcp-prompt", "summarize"),
  event: makeEntityId("event", "thread.created"),
  schema: makeEntityId("schema", "Thread"),
  config: makeEntityId("config-file", "acme.json"),
  route: makeEntityId("route", "/threads/$id"),
  proc: makeEntityId("external-process", "git"),
};

const src = (path: string, line = 1) => ({ path, line });

/** Every entity kind, exercising every optional field at least once. */
export const entities: RefEntity[] = [
  {
    id: e.cli,
    kind: "cli-command",
    name: "acme serve",
    source: src("apps/server/src/cli.ts", 10),
    usages: [src("docs/cli.md", 3)],
    workspace: ws.server,
    description: "Start the server",
    deprecated: false,
    tags: ["cli"],
    attributes: { framework: "effect-cli", stable: true, order: 1 },
    command: ["acme", "serve"],
    flags: [
      {
        name: "port",
        short: "p",
        aliases: ["listen"],
        type: { kind: "primitive", name: "number" },
        required: false,
        repeatable: false,
        default: "3773",
        description: "Port to listen on",
        deprecated: false,
      },
    ],
    args: [{ name: "cwd", type: idStr, optional: true, default: ".", description: "Root", deprecated: false }],
  },
  {
    id: e.env,
    kind: "env-var",
    name: "ACME_PORT",
    source: src("apps/server/src/env.ts", 4),
    required: false,
    default: "3773",
    type: { kind: "primitive", name: "number" },
    secret: false,
  },
  {
    id: e.rpc,
    kind: "rpc",
    name: "thread.create",
    source: { path: "packages/contracts/src/rpc.ts", line: 20, endLine: 28, column: 3, symbol: "createThread" },
    method: "thread.create",
    namespace: "thread",
    transport: "websocket",
    stream: false,
    input: { kind: "object", fields: [{ name: "title", type: idStr }] },
    output: { kind: "ref", name: "Thread", target: e.schema },
    error: { kind: "union", members: [{ kind: "literal", value: "NotFound" }, { kind: "literal", value: 404 }] },
  },
  {
    id: e.http,
    kind: "http-route",
    name: "GET /api/threads/:id",
    source: src("apps/server/src/http.ts", 40),
    method: "GET",
    path: "/api/threads/:id",
    params: [{ name: "id", type: idStr }],
    query: { kind: "record", key: idStr, value: idStr },
    body: { kind: "primitive", name: "undefined" },
    response: { kind: "array", element: { kind: "ref", name: "Thread" } },
  },
  {
    id: e.ipc,
    kind: "ipc-channel",
    name: "desktop:open-file",
    source: src("apps/desktop/src/main.ts", 7),
    channel: "desktop:open-file",
    direction: "renderer-to-main",
    payload: { kind: "tuple", elements: [idStr, { kind: "literal", value: true }] },
    response: { kind: "intersection", members: [threadShape, { kind: "object", fields: [], additional: idStr }] },
  },
  {
    id: e.tool,
    kind: "mcp-tool",
    name: "search",
    source: src("apps/server/src/mcp.ts", 1),
    input: { kind: "object", fields: [{ name: "query", type: idStr }] },
    output: { kind: "opaque", text: "CallToolResult" },
  },
  {
    id: e.resource,
    kind: "mcp-resource",
    name: "threads",
    source: src("apps/server/src/mcp.ts", 30),
    uri: "acme://threads",
    mimeType: "application/json",
  },
  {
    id: e.prompt,
    kind: "mcp-prompt",
    name: "summarize",
    source: src("apps/server/src/mcp.ts", 50),
    args: [{ name: "threadId", type: idStr }],
  },
  {
    id: e.event,
    kind: "event",
    name: "thread.created",
    source: src("apps/server/src/events.ts", 2),
    channel: "domain",
    payload: { kind: "literal", value: null },
    emitters: [src("apps/server/src/thread.ts", 12)],
    subscribers: [src("apps/web/src/store.ts", 33)],
  },
  {
    id: e.schema,
    kind: "schema",
    name: "Thread",
    source: src("packages/contracts/src/thread.ts", 1),
    shape: threadShape,
    shapeHash: computeShapeHash(threadShape),
  },
  {
    id: e.config,
    kind: "config-file",
    name: "acme.json",
    source: src("acme.json"),
    path: "acme.json",
    format: "json",
    shape: { kind: "object", fields: [] },
  },
  {
    id: e.route,
    kind: "route",
    name: "/threads/$id",
    source: src("apps/web/src/routes/threads.$id.tsx", 1),
    workspace: ws.web,
    path: "/threads/$id",
    framework: "tanstack-router",
    params: [{ name: "id", type: idStr }],
    layout: false,
  },
  {
    id: e.proc,
    kind: "external-process",
    name: "git",
    source: src("apps/server/src/git.ts", 9),
    command: "git",
    args: ["status", "--porcelain"],
    via: "spawn",
  },
];

const n = {
  web: makeEntityId("module", "@acme/web"),
  server: makeEntityId("module", "@acme/server"),
};
const edgeId = makeEdgeId(n.web, "rpc", n.server);

/** A fully populated, valid snapshot with a correct content hash. */
export function buildSnapshot(overrides: Partial<Snapshot> = {}): Snapshot {
  const snapshot: Snapshot = {
    schemaVersion: 1,
    contentHash: "",
    meta: {
      repo: { url: "https://github.com/acme/acme", name: "acme/acme" },
      commit: "0123456789abcdef0123456789abcdef01234567",
      ref: "v1.0.0",
      channel: "stable",
      committedAt: "2026-11-01T12:00:00Z",
      generatedAt: "2026-11-02T08:30:00.000Z",
      generator: { name: "groundtruth", version: "0.1.0" },
      durationMs: 1234,
    },
    workspaces: [
      {
        id: ws.web,
        name: "@acme/web",
        path: "apps/web",
        version: "1.0.0",
        private: true,
        role: "web",
        runtimes: ["browser"],
        description: "Web client",
        dependencies: [ws.server],
        externalDependencies: ["react"],
        entrypoints: [src("apps/web/src/main.tsx")],
        manifest: src("apps/web/package.json"),
      },
      {
        id: ws.server,
        name: "@acme/server",
        path: "apps/server",
        role: "server",
        runtimes: ["node"],
        dependencies: [],
        entrypoints: [],
        manifest: src("apps/server/package.json"),
      },
    ],
    graph: {
      nodes: [
        { id: n.web, kind: "module", label: "web", workspace: ws.web, group: "clients", runtime: "browser", role: "web", weight: 2 },
        { id: n.server, kind: "module", label: "server", workspace: ws.server, entity: e.cli, source: src("apps/server/src/index.ts") },
      ],
      edges: [
        { id: edgeId, from: n.web, to: n.server, kind: "rpc", label: "WebSocket RPC", via: e.rpc, weight: 3, sources: [src("apps/web/src/rpc.ts", 5)] },
      ],
      views: [
        {
          id: makeEntityId("view", "overview"),
          title: "Overview",
          description: "Top-level runtime view",
          nodes: [n.web, n.server],
          edges: [edgeId],
          layout: [
            { node: n.web, x: 0, y: 0, width: 120, height: 40 },
            { node: n.server, x: 200, y: 0, width: 120, height: 40, parent: n.web },
          ],
        },
      ],
    },
    flows: [
      {
        id: makeEntityId("flow", "create-thread"),
        title: "Create a thread",
        summary: "From click to persisted thread",
        trigger: { kind: "route", label: "New thread", entity: e.route },
        steps: [
          {
            id: makeEntityId("step", "create-thread", 1),
            title: "Send RPC",
            description: "The client calls thread.create",
            from: n.web,
            to: n.server,
            via: "rpc",
            entity: e.rpc,
            payload: { kind: "ref", name: "Thread" },
            async: true,
            source: src("apps/web/src/rpc.ts", 5),
          },
        ],
        pinned: true,
        score: 0.9,
        tags: ["core"],
      },
    ],
    entities,
    docs: [
      {
        id: makeEntityId("doc", "README.md"),
        path: "README.md",
        title: "Acme",
        headings: [{ depth: 1, text: "Acme", slug: "acme" }],
        links: [{ target: "./docs/cli.md", text: "CLI", line: 4, resolved: e.cli, broken: false }],
        mentions: [{ entity: e.env, text: "ACME_PORT", line: 8 }],
        drift: [{ kind: "stale-signature", severity: "warning", message: "Default changed", entity: e.env, line: 8 }],
        hash: "0123456789abcdef0123456789abcdef",
      },
    ],
    history: {
      releases: [
        { tag: "v1.0.0", channel: "stable", commit: "0123456", date: "2026-11-01", previousTag: "v0.9.0", prerelease: false, url: "https://github.com/acme/acme/releases/tag/v1.0.0" },
      ],
      commits: [
        { sha: "0123456", subject: "feat(server): add threads", date: "2026-11-01T12:00:00Z", author: "dev", type: "feat", scope: "server", breaking: false, pr: 42 },
      ],
    },
    diagnostics: [
      { code: "extractor/unresolved-import", severity: "info", message: "Could not resolve ./x", source: src("apps/web/src/a.ts", 3), extractor: "ts-imports" },
    ],
    ...overrides,
  };
  snapshot.contentHash = computeSnapshotContentHash(snapshot);
  return snapshot;
}

/**
 * {@link buildSnapshot} with insights (a file hotspot, a hidden co-change pair, an orphan RPC, the
 * reading order) and the rules synthesized from them, as the engine would extract them.
 */
export function buildInsightfulSnapshot(overrides: Partial<Snapshot> = {}): Snapshot {
  const base = buildSnapshot(overrides);
  const commit = { sha: "f".repeat(40), subject: "fix(server): handle missing threads (#51)", date: "2026-10-30T09:00:00Z", pr: 51 };
  const snapshot: Snapshot = {
    ...base,
    insights: {
      window: { commits: 120, fixes: 30, reverts: 2, from: "2026-09-01T00:00:00Z", to: "2026-11-01T12:00:00Z" },
      hotspots: {
        files: [{ id: "apps/server/src/http.ts", workspace: ws.server, totalCommits: 12, fixCount: 8, revertCount: 1, followUpFixes: 3, fixDensity: 0.667, samples: [commit] }],
        workspaces: [{ id: ws.server, totalCommits: 40, fixCount: 15, revertCount: 1, followUpFixes: 5, fixDensity: 0.375, samples: [commit] }],
        entities: [{ id: e.http, workspace: ws.server, totalCommits: 12, fixCount: 8, revertCount: 1, followUpFixes: 3, fixDensity: 0.667, samples: [commit] }],
      },
      coChanges: [{ scope: "file", a: "apps/server/src/http.ts", b: "apps/web/src/rpc.ts", coChangeCount: 6, commitsA: 12, commitsB: 7, confidence: 0.857, hiddenCoupling: true, samples: [commit] }],
      orphans: [{ entity: e.rpc, kind: "rpc", reason: "no-callers", handlers: 1, callers: 0 }],
      layerViolations: [],
      readingOrder: [
        { order: 1, kind: "core", title: "Read the core", summary: "The servers: @acme/server.", workspaces: [ws.server], flows: [] },
        { order: 2, kind: "apps", title: "Follow the apps and entrypoints", summary: "Apps: @acme/web.", workspaces: [ws.web], flows: [makeEntityId("flow", "create-thread")] },
      ],
    },
  };
  snapshot.rules = synthesizeRules(snapshot);
  snapshot.contentHash = computeSnapshotContentHash(snapshot);
  return snapshot;
}
