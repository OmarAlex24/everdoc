import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { diffSnapshots } from "@everdoc/diff";
import { canonicalStringify, computeSnapshotContentHash, makeEntityId, type Feature, type RefEntity, type Snapshot } from "@everdoc/ir";
import { buildSiteManifest, SITE_MANIFEST_FILE } from "@everdoc/llms";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { describeMcpRequest } from "../src/index.js";
import { buildInsightfulSnapshot, buildSnapshot } from "../../ir/test/fixture.js";
import { createDirectoryDataSource, createEverdocMcpServer, createMcpFetchHandler, createRemoteDataSource, type DataSource } from "../src/index.js";

let dir: string;
let source: DataSource;
let client: Client;

function nightlySnapshot(stable: Snapshot): Snapshot {
  const entities: RefEntity[] = stable.entities.map((entity) =>
    entity.id === "rpc:thread.create" && entity.kind === "rpc"
      ? { ...entity, input: { kind: "object", fields: [{ name: "title", type: { kind: "primitive", name: "string" } }, { name: "projectId", type: { kind: "primitive", name: "string" } }] } }
      : entity,
  );
  entities.push({ id: makeEntityId("rpc", "thread.archive"), kind: "rpc", name: "thread.archive", method: "thread.archive", namespace: "thread", source: { path: "packages/contracts/src/rpc.ts", line: 40 } });
  entities.sort((a, b) => (a.id < b.id ? -1 : 1));
  const features = stable.features?.map((feature) => feature.slug === "threads" ? { ...feature, entities: [...feature.entities, makeEntityId("rpc", "thread.archive")].sort() } : feature);
  const snapshot: Snapshot = { ...stable, meta: { ...stable.meta, channel: "nightly", ref: "main", commit: "fedcba9876543210fedcba9876543210fedcba98" }, entities, ...(features ? { features } : {}) };
  snapshot.contentHash = computeSnapshotContentHash(snapshot);
  return snapshot;
}

const call = async (name: string, args: Record<string, unknown>, target: Client = client) => {
  const result = await target.callTool({ name, arguments: args });
  const text = (result.content as Array<{ type: string; text: string }>)[0]?.text ?? "";
  if (result.isError) throw new Error(text);
  return JSON.parse(text) as Record<string, any>;
};

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "everdoc-mcp-"));
  const stable = buildInsightfulSnapshot();
  stable.findings = [
    {
      id: "ipc/invoke-without-handler/0123456789ab",
      check: "ipc/invoke-without-handler",
      tier: "defect",
      basis: "proven",
      severity: "error",
      title: "IPC invoke `desktop:open-file` has no request handler",
      why: "The renderer invokes the channel, but no handle registration was found.",
      fix: "Register the channel with ipcMain.handle.",
      location: { path: "apps/desktop/src/preload.ts", line: 3 },
      entity: "ipc-channel:desktop%3Aopen-file",
      evidence: [],
    },
  ];
  // The base..head range is strictly newer than the base snapshot commit: the fixture's
  // history commit shares base.meta.committedAt exactly, so move it one hour later for it
  // to represent genuine in-range work.
  stable.history!.commits = stable.history!.commits!.map((commit) => ({ ...commit, date: "2026-11-01T13:00:00Z" }));
  const threadRpc = stable.entities.find((entity) => entity.id === "rpc:thread.create")!;
  const machine = {
    id: makeEntityId("state-machine", "thread", "packages/contracts/src/machine.ts"),
    name: "thread",
    source: { path: "packages/contracts/src/machine.ts", line: 2 },
    states: ["draft", "open"],
    initialStates: ["draft"],
    transitions: [{ from: "draft", to: "open", event: "publish", source: { path: "packages/contracts/src/machine.ts", line: 4 } }],
  };
  const threads: Feature = {
    id: makeEntityId("feature", "threads"),
    slug: "threads",
    title: "Threads",
    summary: "2 workspaces · 1 entity · 1 state machine",
    seeds: [{ kind: "rpc-namespace" as const, value: "thread" }],
    workspaces: stable.workspaces.map((workspace) => workspace.id),
    modules: stable.graph.nodes.map((node) => node.id),
    entities: [threadRpc.id],
    flows: [stable.flows[0]!.id],
    stateMachines: [machine.id],
    score: 20,
  };
  const flag = {
    id: makeEntityId("feature-flag", "threadsEnabled"),
    key: "threadsEnabled",
    kind: "setting" as const,
    maturity: "beta" as const,
    defaultValue: false,
    label: "Threads",
    source: { path: "packages/contracts/src/settings.ts", line: 3 },
  };
  threads.flags = [flag.id];
  stable.featureFlags = [flag];
  stable.stateMachines = [machine];
  stable.features = [threads];
  stable.history!.changelog = [{
    id: "release:v1.0.0",
    kind: "release",
    label: "v1.0.0",
    date: "2026-11-01",
    tag: "v1.0.0",
    groups: [{ featureId: threads.id, slug: threads.slug, title: threads.title, breaking: [], features: [{ sha: "0123456", subject: "feat(server): add threads", date: "2026-11-01T12:00:00Z", type: "feat" }], fixes: [], other: [] }],
    counts: { commits: 1, breaking: 0, features: 1, fixes: 0 },
  }];
  stable.contentHash = computeSnapshotContentHash(stable);
  const nightly = nightlySnapshot(stable);
  const diff = diffSnapshots(stable, nightly);
  for (const [channel, snapshot] of [["stable", stable], ["nightly", nightly]] as const) {
    mkdirSync(join(dir, channel), { recursive: true });
    writeFileSync(join(dir, channel, "snapshot.json"), canonicalStringify(snapshot));
  }
  mkdirSync(join(dir, "compare", "stable...nightly"), { recursive: true });
  writeFileSync(join(dir, "compare", "stable...nightly", "diff.json"), canonicalStringify(diff));
  writeFileSync(join(dir, SITE_MANIFEST_FILE), canonicalStringify(buildSiteManifest({ title: "Acme", channels: [{ name: "stable", snapshot: stable }, { name: "nightly", snapshot: nightly }], diffs: [diff] })));
  source = createDirectoryDataSource(dir);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await createEverdocMcpServer(source).connect(serverTransport);
  client = new Client({ name: "test", version: "1.0.0" });
  await client.connect(clientTransport);
});

afterAll(async () => {
  await client?.close();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

describe("MCP server over in-memory transport", () => {
  it("advertises every tool and the docs:// resource template", async () => {
    const { tools } = await client.listTools();
    expect(tools.map((tool) => tool.name).sort()).toEqual(["diff_channels", "find_usages", "get_architecture", "get_changelog", "get_doc", "get_entity", "get_feature", "get_findings", "get_flow", "get_hotspots", "get_impact", "get_rules", "list_entities", "list_features", "search"]);
    expect(tools.every((tool) => tool.annotations?.readOnlyHint === true)).toBe(true);
    const { resourceTemplates } = await client.listResourceTemplates();
    expect(resourceTemplates.map((template) => template.uriTemplate)).toEqual(["docs://{channel}/{+path}"]);
    expect(client.getInstructions()).toContain("diff_channels");
  });

  it("list_features, get_feature, and get_changelog expose vertical feature data", async () => {
    const list = await call("list_features", {});
    expect(list.total).toBe(1);
    expect(list.features[0]).toMatchObject({ slug: "threads", title: "Threads", stateMachines: 1 });
    const detail = await call("get_feature", { id: "threads" });
    expect(detail).toMatchObject({ slug: "threads", entities: [{ id: "rpc:thread.create" }] });
    expect(detail.flags).toEqual([expect.objectContaining({ key: "threadsEnabled", maturity: "beta", defaultValue: false })]);
    expect(detail.stateMachines[0]).toMatchObject({ name: "thread", states: ["draft", "open"] });
    const changelog = await call("get_changelog", { feature: "threads" });
    expect(changelog.buckets[0]).toMatchObject({ id: "release:v1.0.0", counts: { commits: 1, features: 1 } });
    expect(changelog.buckets[0].groups[0]).toMatchObject({ slug: "threads" });
    const diff = await call("diff_channels", { base: "stable", head: "nightly" });
    expect(diff.features).toEqual(expect.arrayContaining([expect.objectContaining({ slug: "threads", status: "expanded" })]));
  });

  it("get_hotspots: file, workspace, and entity hotspots, co-change pairs, and orphans", async () => {
    const all = await call("get_hotspots", {});
    expect(all.window).toMatchObject({ commits: 120, fixes: 30, reverts: 2 });
    expect(all.totals).toEqual({ files: 1, workspaces: 1, entities: 1, "co-changes": 1, orphans: 1 });
    expect(all.files[0]).toMatchObject({ id: "apps/server/src/http.ts", workspace: "@acme/server", fixCount: 8, revertCount: 1, followUpFixes: 3, fixDensity: 0.667 });
    expect(all.files[0].samples[0]).toMatchObject({ pr: 51 });
    expect(all.workspaces[0]).toMatchObject({ id: "workspace:@acme/server", name: "@acme/server" });
    expect(all.entities[0]).toMatchObject({ name: "GET /api/threads/:id", kind: "http-route" });
    const pairs = await call("get_hotspots", { scope: "co-changes" });
    expect(Object.keys(pairs).sort()).toEqual(["channel", "co-changes", "totals", "window"]);
    expect(pairs["co-changes"][0]).toMatchObject({ a: "apps/server/src/http.ts", b: "apps/web/src/rpc.ts", coChangeCount: 6, confidence: 0.857, hiddenCoupling: true });
    const orphans = await call("get_hotspots", { scope: "orphans", limit: 1 });
    expect(orphans.orphans[0]).toMatchObject({ entity: "rpc:thread.create", name: "thread.create", reason: "no-callers", source: { path: "packages/contracts/src/rpc.ts", line: 20 } });
  });

  it("get_rules: JSON by category, or AGENTS.md / SKILL.md / Cursor .mdc text", async () => {
    const json = await call("get_rules", {});
    expect(json.total).toBe(2);
    expect(json.rules.map((rule: { category: string }) => rule.category)).toEqual(["co-change", "hotspot"]);
    expect((await call("get_rules", { category: "hotspot" })).rules).toHaveLength(1);
    const text = async (format: string, category?: string) => {
      const result = await client.callTool({ name: "get_rules", arguments: { format, ...(category ? { category } : {}) } });
      return (result.content as Array<{ text: string }>)[0]?.text ?? "";
    };
    expect(await text("agents-md")).toMatch(/^## Engineering rules\n/);
    expect(await text("skill-md")).toMatch(/^---\nname: acme-acme-engineering-rules\ndescription: /);
    const cursor = await text("cursor-mdc", "hotspot");
    expect(cursor).toMatch(/^---\ndescription: .*\nglobs:\nalwaysApply: true\n---\n/);
    expect(cursor).toContain("## Hotspots");
    expect(cursor).not.toContain("## Co-change");
  });

  it("get_findings: filters deterministic findings and links their locations", async () => {
    const all = await call("get_findings", {});
    expect(all.total).toBe(1);
    expect(all.counts).toEqual({ defects: 1, risks: 0, hygiene: 0 });
    expect(all.findings[0]).toMatchObject({ check: "ipc/invoke-without-handler", tier: "defect", entity: "ipc-channel:desktop%3Aopen-file" });
    expect(all.findings[0].permalink).toContain("/apps/desktop/src/preload.ts#L3");
    expect((await call("get_findings", { tier: "risk" })).total).toBe(0);
    expect((await call("get_findings", { check: "ipc/invoke-without-handler" })).total).toBe(1);
  });

  it("get_impact: direct and transitive blast radius of workspaces and entities", async () => {
    const server = await call("get_impact", { id: "server" });
    expect(server.target).toEqual({ id: "workspace:@acme/server", kind: "workspace", name: "@acme/server" });
    expect(server.summary).toBe("Blast radius: 1 direct · 0 transitive workspace · 2 apps affected");
    expect(server.direct).toEqual([{ id: "workspace:@acme/web", name: "@acme/web", role: "web" }]);
    expect(server.apps.map((app: { name: string }) => app.name)).toEqual(["@acme/server", "@acme/web"]);
    expect(server.runtimes).toEqual(["browser", "node"]);
    expect(server.contracts).toMatchObject({ cli: 1, http: 0, rpc: 0 });
    const schema = await call("get_impact", { id: "schema:Thread" });
    expect(schema.target.kind).toBe("entity");
    expect(schema.contracts.rpc).toBe(1);
    await expect(call("get_impact", { id: "nope" })).rejects.toThrow(/No workspace or entity "nope"/);
  });

  it("explains that snapshots without insights need re-extraction", async () => {
    const old = mkdtempSync(join(tmpdir(), "everdoc-mcp-old-"));
    try {
      mkdirSync(join(old, "stable"), { recursive: true });
      writeFileSync(join(old, "stable", "snapshot.json"), canonicalStringify(buildSnapshot()));
      const [a, b] = InMemoryTransport.createLinkedPair();
      await createEverdocMcpServer(createDirectoryDataSource(old)).connect(b);
      const oldClient = new Client({ name: "old", version: "1" });
      await oldClient.connect(a);
      await expect(call("get_hotspots", {}, oldClient)).rejects.toThrow(/no insights; re-extract/);
      await oldClient.close();
    } finally {
      rmSync(old, { recursive: true, force: true });
    }
  });

  it("search: scored results across entities, workspaces, flows, and docs", async () => {
    const result = await call("search", { query: "thread.create" });
    expect(result.channel).toBe("stable");
    expect(result.results[0]).toMatchObject({ type: "entity", id: "rpc:thread.create", kind: "rpc", score: 125, docs: "docs://stable/reference/rpc/thread.md#rpc-thread-create" });
    expect(result.results[0].permalink).toBe("https://github.com/acme/acme/blob/0123456789abcdef0123456789abcdef01234567/packages/contracts/src/rpc.ts#L20-L28");
    expect((await call("search", { query: "thread", kind: "flow" })).results.map((item: { id: string }) => item.id)).toEqual(["flow:create-thread"]);
    expect((await call("search", { query: "web", kind: "workspace" })).results[0]).toMatchObject({ type: "workspace", name: "@acme/web" });
    expect((await call("search", { query: "thread.archive", channel: "nightly", limit: 1 })).results).toHaveLength(1);
  });

  it("get_entity: definition, signature, wiring, flows, and docs page", async () => {
    const result = await call("get_entity", { id: "thread.create" });
    expect(result.entity.id).toBe("rpc:thread.create");
    // Top-level refs are resolved one level against the snapshot's schemas.
    expect(result.signature).toEqual({ input: "{ title: string }", output: "Thread = { title: string; id: string }", error: '"NotFound" | 404' });
    expect(result.wiring.edges).toEqual([{ id: "edge:module%3A@acme/web:rpc:module%3A@acme/server", from: "web", to: "server", kind: "rpc", label: "WebSocket RPC", weight: 3 }]);
    expect(result.flows).toEqual([{ id: "flow:create-thread", title: "Create a thread" }]);
    expect(result.docs).toBe("docs://stable/reference/rpc/thread.md#rpc-thread-create");
    expect((await call("get_entity", { id: "rpc:thread.create", channel: "nightly" })).signature.input).toBe("{ title: string; projectId: string }");
    await expect(call("get_entity", { id: "nope" })).rejects.toThrow(/No entity "nope"/);
    await expect(call("get_entity", { id: "rpc:thread.create", channel: "beta" })).rejects.toThrow(/Unknown channel "beta". Available: stable, nightly/);
  });

  it("list_entities: pagination and workspace filter", async () => {
    const page = await call("list_entities", { kind: "rpc", channel: "nightly", limit: 1 });
    expect(page).toMatchObject({ channel: "nightly", kind: "rpc", total: 2, offset: 0, nextOffset: 1 });
    expect(page.items).toEqual([{ id: "rpc:thread.archive", name: "thread.archive", source: "packages/contracts/src/rpc.ts:40" }]);
    expect((await call("list_entities", { kind: "route", workspace: "@acme/web" })).items.map((item: { name: string }) => item.name)).toEqual(["/threads/$id"]);
  });

  it("find_usages: call sites, references, flow steps, and doc mentions", async () => {
    const schema = await call("find_usages", { id: "schema:Thread" });
    expect(schema.referencedBy.map((item: { id: string }) => item.id)).toEqual(["rpc:thread.create"]);
    const env = await call("find_usages", { id: "env-var:ACME_PORT" });
    expect(env.docMentions).toEqual([{ doc: "README.md", line: 8, text: "ACME_PORT", status: "fresh" }]);
    const rpc = await call("find_usages", { id: "rpc:thread.create" });
    expect(rpc.flowSteps).toEqual([{ flow: "flow:create-thread", flowTitle: "Create a thread", step: 1, title: "Send RPC", source: { path: "apps/web/src/rpc.ts", line: 5, permalink: "https://github.com/acme/acme/blob/0123456789abcdef0123456789abcdef01234567/apps/web/src/rpc.ts#L5" } }]);
  });

  it("get_flow: steps with permalinks and completeness", async () => {
    const flow = await call("get_flow", { id: "Create a thread" });
    expect(flow).toMatchObject({ id: "flow:create-thread", completeness: "unknown", docs: "docs://stable/flows/create-thread.md" });
    expect(flow.steps[0]).toMatchObject({ step: 1, title: "Send RPC", from: "web", to: "server", via: "rpc", entity: { id: "rpc:thread.create", name: "thread.create" }, async: true });
  });

  it("diff_channels: precomputed stable → nightly diff with filters", async () => {
    const diff = await call("diff_channels", {});
    expect(diff).toMatchObject({ precomputed: true, base: { channel: "stable" }, head: { channel: "nightly" }, headline: "+1 RPC · 1 breaking · 1 feature" });
    expect(diff.changes.map((change: { id: string; severity: string }) => [change.id, change.severity])).toEqual([
      ["rpc:thread.create", "breaking"],
      ["rpc:thread.archive", "notable"],
    ]);
    const breaking = await call("diff_channels", { severity: "breaking", kind: "rpc" });
    expect(breaking.matched).toBe(1);
    expect(breaking.changes[0].fieldChanges[0]).toMatchObject({ path: "input.projectId", op: "added", breaking: true });
    const reverse = await call("diff_channels", { base: "nightly", head: "stable" });
    expect(reverse.precomputed).toBe(false);
    expect(reverse.changes.find((change: { id: string }) => change.id === "rpc:thread.archive")).toMatchObject({ op: "removed", severity: "breaking" });
  });

  it("get_architecture: views and per-workspace wiring", async () => {
    await expect(call("get_architecture", {})).rejects.toThrow(/Unknown view "undefined"|Unknown view/);
    const overview = await call("get_architecture", { view: "view:overview" });
    expect(overview.nodes.map((node: { label: string }) => node.label)).toEqual(["web", "server"]);
    expect(overview.edges).toEqual([{ from: "module:@acme/web", to: "module:@acme/server", kind: "rpc", label: "WebSocket RPC", via: "rpc:thread.create", weight: 3 }]);
    const web = await call("get_architecture", { workspace: "web" });
    expect(web.workspace).toMatchObject({ name: "@acme/web", role: "web", dependencies: ["workspace:@acme/server"], entities: { route: 1 }, docs: "docs://stable/architecture/acme-web.md" });
    expect(web.workspace.protocolEdges[0]).toMatchObject({ kind: "rpc", from: "web", to: "server" });
  });

  it("get_doc: headings, links, mentions, and drift", async () => {
    const doc = await call("get_doc", { path: "README.md" });
    expect(doc).toMatchObject({ path: "README.md", title: "Acme", status: "fresh", headings: [{ depth: 1, text: "Acme", slug: "acme" }] });
    expect(doc.mentions).toEqual([{ entity: "env-var:ACME_PORT", text: "ACME_PORT", line: 8, name: "ACME_PORT" }]);
    expect(doc.drift[0]).toMatchObject({ kind: "stale-signature" });
  });

  it("serves rendered Markdown pages as docs:// resources", async () => {
    const result = await client.readResource({ uri: "docs://nightly/reference/rpc/thread.md" });
    const content = result.contents[0] as { text: string; mimeType: string };
    expect(content.mimeType).toBe("text/markdown");
    expect(content.text).toContain("## `thread.archive`");
    const compare = await client.readResource({ uri: "docs://stable/compare/stable...nightly.md" });
    expect((compare.contents[0] as { text: string }).text).toContain("## Breaking changes (1)");
    const { resources } = await client.listResources();
    expect(resources.map((resource) => resource.uri)).toContain("docs://stable/index.md");
    await expect(client.readResource({ uri: "docs://stable/missing.md" })).rejects.toThrow(/No page "missing.md"/);
  });
});

describe("remote data source", () => {
  it("reads the manifest, snapshots, and diffs over HTTP with caching", async () => {
    const requests: string[] = [];
    const fakeFetch = (async (input: string | URL | Request) => {
      const url = String(input);
      requests.push(url);
      const path = url.replace("https://atlas.example/", "");
      try {
        return new Response(readFileSync(join(dir, path), "utf8"), { headers: { "content-type": "application/json" } });
      } catch {
        return new Response("not found", { status: 404 });
      }
    }) as typeof fetch;
    const remote = createRemoteDataSource("https://atlas.example/", { fetch: fakeFetch });
    expect(await remote.channels()).toEqual(["stable", "nightly"]);
    expect(await remote.compares()).toEqual([{ base: "stable", head: "nightly" }]);
    expect((await remote.snapshot("nightly")).meta.channel).toBe("nightly");
    expect((await remote.diff("stable", "nightly"))?.headline).toBe("+1 RPC · 1 breaking · 1 feature");
    expect(await remote.diff("nightly", "stable")).toBeUndefined();
    await remote.snapshot("nightly");
    expect(requests.filter((url) => url.endsWith("nightly/snapshot.json"))).toHaveLength(1);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await createEverdocMcpServer(remote).connect(serverTransport);
    const remoteClient = new Client({ name: "remote", version: "1.0.0" });
    await remoteClient.connect(clientTransport);
    expect((await call("get_entity", { id: "thread.archive", channel: "nightly" }, remoteClient)).entity.method).toBe("thread.archive");
    await remoteClient.close();
  });
});

describe("createMcpFetchHandler (stateless Streamable HTTP)", () => {
  const headers = { "content-type": "application/json", accept: "application/json, text/event-stream" };
  const rpc = (handler: (request: Request) => Promise<Response>, path: string, body: unknown) => handler(new Request(`https://atlas.example${path}`, { method: "POST", headers, body: JSON.stringify(body) }));

  it("answers raw JSON-RPC over Web Request/Response", async () => {
    const handler = createMcpFetchHandler(source);
    const init = await rpc(handler, "/mcp", { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "curl", version: "1" } } });
    expect(init.status).toBe(200);
    expect(init.headers.get("content-type")).toContain("application/json");
    expect(init.headers.get("access-control-allow-origin")).toBe("*");
    expect(init.headers.get("mcp-session-id")).toBeNull();
    const body = (await init.json()) as { result: { serverInfo: { name: string }; capabilities: Record<string, unknown> } };
    expect(body.result.serverInfo.name).toBe("everdoc");
    expect(Object.keys(body.result.capabilities).sort()).toEqual(expect.arrayContaining(["resources", "tools"]));

    const list = await rpc(handler, "/mcp", { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
    expect(((await list.json()) as { result: { tools: unknown[] } }).result.tools).toHaveLength(15);

    const searched = await rpc(handler, "/nightly/mcp", { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "search", arguments: { query: "thread.archive" } } });
    const payload = JSON.parse(((await searched.json()) as { result: { content: Array<{ text: string }> } }).result.content[0]?.text ?? "{}");
    expect(payload.channel).toBe("nightly");
    expect(payload.results[0].id).toBe("rpc:thread.archive");
  });

  it("rejects GET with 405 and answers CORS preflight", async () => {
    const handler = createMcpFetchHandler(source);
    const get = await handler(new Request("https://atlas.example/mcp", { method: "GET", headers: { accept: "text/event-stream" } }));
    expect(get.status).toBe(405);
    expect(get.headers.get("allow")).toBe("POST, OPTIONS");
    const preflight = await handler(new Request("https://atlas.example/mcp", { method: "OPTIONS" }));
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get("access-control-allow-headers")).toContain("mcp-protocol-version");
  });

  it("works with the SDK's Streamable HTTP client", async () => {
    const handler = createMcpFetchHandler(source);
    const transport = new StreamableHTTPClientTransport(new URL("https://atlas.example/stable/mcp"), { fetch: (input, init) => handler(new Request(input, init)) });
    const httpClient = new Client({ name: "http", version: "1.0.0" });
    await httpClient.connect(transport);
    const flow = await call("get_flow", { id: "flow:create-thread" }, httpClient);
    expect(flow.channel).toBe("stable");
    const page = await httpClient.readResource({ uri: "docs://stable/index.md" });
    expect((page.contents[0] as { text: string }).text).toContain("# acme/acme architecture");
    await httpClient.close();
  });
});

describe("MCP request labels (edge telemetry)", () => {
  it("keeps only the method and tool name, never arguments", () => {
    expect(describeMcpRequest({ jsonrpc: "2.0", id: 1, method: "initialize", params: { clientInfo: { name: "me@example.com" } } })).toEqual({ method: "initialize" });
    expect(describeMcpRequest({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "search", arguments: { query: "secret project" } } })).toEqual({ method: "tools/call:search", tool: "search" });
    expect(describeMcpRequest({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "get_rules" } })).toEqual({ method: "tools/call:get_rules", tool: "get_rules" });
    expect(describeMcpRequest([{ jsonrpc: "2.0", method: "notifications/initialized" }, { jsonrpc: "2.0", id: 4, method: "tools/list" }])).toEqual({ method: "notifications/initialized" });
    expect(describeMcpRequest({ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "drop table; <script>" } })).toEqual({ method: "tools/call:other", tool: "other" });
    expect(describeMcpRequest({ jsonrpc: "2.0", id: 6, method: "x".repeat(200) })).toEqual({ method: "other" });
    expect(describeMcpRequest({ jsonrpc: "2.0", id: 7, method: "tools/call" })).toEqual({ method: "tools/call" });
    for (const junk of [null, 42, "tools/list", [], {}, { method: 3 }]) expect(describeMcpRequest(junk)).toEqual({});
  });
});
