import { ModuleResolver, Program, matchSinks, registerMemberSinks, registerSinks, summarizeModule, type ModuleSummary } from "@everdoc/engine";
import { makeEntityId, synthesizeFindings, type RefEntity, type Snapshot, type Workspace } from "@everdoc/ir";
import { compileSinkPattern, createMemoryFactStore, resolveConfig, type EntityLink, type Extractor } from "@everdoc/sdk";
import { describe, expect, it } from "vitest";
import { cliExtractor, envExtractor, eventsExtractor, httpExtractor, ipcExtractor, mcpExtractor, rpcExtractor, schemasExtractor } from "../src/index.js";

/** Runs sinks + link phases of extractor packs over in-memory modules. */
async function run(files: Record<string, string>, extractors: Extractor[], workspaces: Workspace[] = []) {
  const sinks = registerSinks(extractors);
  const members = registerMemberSinks(extractors);
  const interest = {
    sinks: [...sinks.map((sink) => sink.pattern), ...members.map((member) => compileSinkPattern({ ...(member.modules ? { module: member.modules } : {}), callee: member.sink.callee }))],
    packages: [],
  };
  const summaries = new Map<string, ModuleSummary>();
  for (const [path, text] of Object.entries(files)) summaries.set(path, summarizeModule(path, text, interest));
  const packages = workspaces.map((workspace) => ({ id: workspace.id, name: workspace.name, path: workspace.path, manifest: {} }));
  const program = new Program(summaries, new ModuleResolver(new Set(Object.keys(files)), packages, "/nonexistent"));
  const facts = createMemoryFactStore(matchSinks(program, sinks, members).facts);
  const entities = new Map<string, RefEntity>();
  const links: EntityLink[] = [];
  for (const extractor of extractors) {
    await extractor.link?.({
      config: resolveConfig({ repo: { url: "https://github.com/acme/todo" } }),
      facts,
      workspaces,
      program,
      files: Object.keys(files),
      workspaceOf: (path) => [...workspaces].sort((a, b) => b.path.length - a.path.length).find((workspace) => workspace.path === "." || path.startsWith(`${workspace.path}/`))?.id,
      readFile: async () => "",
      addEntity: (entity) => entities.set(entity.id, entity),
      addLink: (link) => links.push(link),
      addNode: () => {},
      addEdge: () => {},
      addFlow: () => {},
      addImport: () => {},
      report: () => {},
    });
  }
  const linkCount = (entity: string, role: EntityLink["role"]) => links.filter((link) => link.entity === entity && link.role === role).length;
  return { entities, links, linkCount, facts };
}

const contracts = `
import * as Rpc from "effect/rpc/Rpc";
import * as RpcGroup from "effect/rpc/RpcGroup";
import * as Schema from "effect/Schema";
export const METHODS = { list: "todos.list", add: "todos.add", remove: "todos.remove" } as const;
export const Todo = Schema.Struct({ id: Schema.String, done: Schema.optionalKey(Schema.Boolean), kind: Schema.Literals(["a", "b"]) });
export class TodoError extends Schema.TaggedError<TodoError>()("TodoError", { reason: Schema.String }) {}
const List = Rpc.make(METHODS.list, { payload: Schema.Struct({}), success: Schema.Array(Todo), error: TodoError });
const Add = Rpc.make(METHODS.add, { payload: Todo, success: Todo });
const Remove = Rpc.make(METHODS.remove, { payload: Schema.Struct({ id: Schema.String }) });
export const TodoGroup = RpcGroup.make(List, Add, Remove);
`;

describe("Effect packs", () => {
  it("pairs Effect RPC contracts, computed-key handler maps, and client calls", async () => {
    const { entities, linkCount } = await run(
      {
        "contracts/rpc.ts": contracts,
        "server/handlers.ts": `
          import { METHODS, TodoGroup } from "../contracts/rpc.ts";
          export const handlers = TodoGroup.of({ [METHODS.list]: () => [], [METHODS.add]: (todo) => todo, "todos.remove": () => undefined });
        `,
        "client/client.ts": `
          import { METHODS } from "../contracts/rpc.ts";
          export const list = (client) => client[METHODS.list]({});
          export const add = (client, todo) => client.request({ tag: METHODS.add, payload: todo });
        `,
      },
      [schemasExtractor, rpcExtractor],
    );
    const list = entities.get("rpc:todos.list");
    expect(list).toMatchObject({ namespace: "todos", transport: "effect-rpc", output: { kind: "array", element: { kind: "ref", name: "Todo", target: "schema:Todo" } }, error: { kind: "ref", name: "TodoError", target: "schema:TodoError" } });
    expect(entities.get("schema:Todo")).toMatchObject({
      shape: {
        kind: "object",
        fields: [
          { name: "id", type: { kind: "primitive", name: "string" } },
          { name: "done", type: { kind: "primitive", name: "boolean" }, optional: true },
          { name: "kind", type: { kind: "union", members: [{ kind: "literal", value: "a" }, { kind: "literal", value: "b" }] } },
        ],
      },
    });
    expect(entities.get("schema:TodoError")).toMatchObject({ shape: { kind: "object", fields: [{ name: "_tag", type: { kind: "literal", value: "TodoError" } }, { name: "reason" }] } });
    for (const method of ["todos.list", "todos.add", "todos.remove"]) expect(linkCount(`rpc:${method}`, "handle")).toBeGreaterThanOrEqual(1);
    expect(linkCount("rpc:todos.list", "call")).toBe(1);
    expect(linkCount("rpc:todos.add", "call")).toBe(1);
    expect(linkCount("rpc:todos.remove", "call")).toBe(0);
  });

  it("builds Effect CLI trees with flags, aliases, defaults, and subcommands", async () => {
    const { entities } = await run(
      {
        "cli.ts": `
          import { Argument, Command, Flag } from "effect/cli";
          const port = Flag.integer("port").pipe(Flag.withAlias("p"), Flag.withDefault(3000), Flag.withDescription("Port"));
          const serve = Command.make("serve", { port, host: Flag.string("host").pipe(Flag.optional) }).pipe(Command.withDescription("Serve it"));
          const add = Command.make("add", { name: Argument.string("name") });
          export const makeCli = () => Command.make("todo").pipe(Command.withSubcommands([serve, add]));
        `,
      },
      [cliExtractor],
    );
    expect([...entities.keys()].sort()).toEqual(["cli-command:todo", "cli-command:todo:add", "cli-command:todo:serve"]);
    expect(entities.get("cli-command:todo:serve")).toMatchObject({
      description: "Serve it",
      flags: [
        { name: "host", type: { kind: "primitive", name: "string" } },
        { name: "port", short: "p", type: { kind: "primitive", name: "number" }, default: "3000", description: "Port" },
      ],
    });
    expect(entities.get("cli-command:todo:add")).toMatchObject({ args: [{ name: "name", type: { kind: "primitive", name: "string" } }] });
  });

  it("reads Effect Config with defaults, secrets, and types", async () => {
    const { entities } = await run(
      {
        "config.ts": `
          import * as Config from "effect/Config";
          export const url = Config.string("API_URL").pipe(Config.withDefault("http://localhost"));
          export const token = Config.redacted("API_TOKEN");
          export const debug = Config.boolean("DEBUG");
        `,
      },
      [envExtractor],
    );
    expect(entities.get("env-var:API_URL")).toMatchObject({ default: "http://localhost", required: false, type: { kind: "primitive", name: "string" } });
    expect(entities.get("env-var:API_TOKEN")).toMatchObject({ secret: true, required: true });
    expect(entities.get("env-var:DEBUG")).toMatchObject({ type: { kind: "primitive", name: "boolean" } });
  });

  it("extracts Effect HttpApi endpoints, HttpRouter routes, and handler pairing", async () => {
    const { entities, linkCount } = await run(
      {
        "contracts/rpc.ts": contracts,
        "api.ts": `
          import * as HttpApiEndpoint from "effect/http-api/HttpApiEndpoint";
          import * as HttpRouter from "effect/http/HttpRouter";
          import { Todo } from "./contracts/rpc.ts";
          const PREFIX = "/api";
          export const getTodo = HttpApiEndpoint.get("getTodo", \`\${PREFIX}/todos/:id\`, { success: Todo });
          export const health = HttpRouter.add("GET", "/health", () => "ok");
          export const impl = (handlers) => handlers.handle("getTodo", () => null);
        `,
      },
      [schemasExtractor, httpExtractor],
    );
    expect(entities.get("http-route:GET:/api/todos/%3Aid")).toMatchObject({ params: [{ name: "id" }], response: { kind: "ref", target: "schema:Todo" } });
    expect(linkCount("http-route:GET:/api/todos/%3Aid", "handle")).toBe(1);
    expect(entities.get("http-route:GET:/health")).toBeDefined();
  });

  it("pairs long HttpApiBuilder .handle chains and applies HttpApiGroup prefixes to the endpoints added before them", async () => {
    const many = Array.from({ length: 24 }, (_, i) => `ep${String(i).padStart(2, "0")}`);
    const { entities, linkCount } = await run(
      {
        "contracts/voice.ts": `
          import { HttpApi, HttpApiEndpoint, HttpApiGroup } from "@effect/platform";
          const speak = HttpApiEndpoint.post("speak", "/speak");
          export class VoiceGroup extends HttpApiGroup.make("voice")
            .add(HttpApiEndpoint.get("models", "/models"))
            .add(speak)
            .prefix("/api/voice")
            .add(HttpApiEndpoint.get("status", "/status"))
            .prefix("/v1") {}
          export class BulkGroup extends HttpApiGroup.make("bulk")
            ${many.map((name) => `.add(HttpApiEndpoint.get("${name}", "/bulk/${name}"))`).join("\n            ")} {}
          export class Api extends HttpApi.make("api").add(VoiceGroup).add(BulkGroup) {}
        `,
        "server/voice.ts": `
          import { HttpApiBuilder } from "@effect/platform";
          import { Effect } from "effect";
          import { Api } from "../contracts/voice.ts";
          export const VoiceLive = HttpApiBuilder.group(Api, "voice", (handlers) =>
            handlers
              .handle("models", () => Effect.succeed([]))
              .handle("speak", ({ payload }) => Effect.succeed(payload))
              .handle("status", () => Effect.succeed("ok")));
          export const BulkLive = HttpApiBuilder.group(Api, "bulk", (handlers) =>
            handlers
              ${many.map((name) => `.handle("${name}", () => Effect.void)`).join("\n              ")});
        `,
        "web/client.ts": `
          export const models = () => fetch("/v1/api/voice/models");
        `,
      },
      [schemasExtractor, httpExtractor],
    );
    const id = (method: string, path: string) => makeEntityId("http-route", method, path);
    expect(entities.get(id("GET", "/v1/api/voice/models"))).toMatchObject({ attributes: { endpoint: "models" } });
    expect(entities.get(id("GET", "/models"))).toBeUndefined();
    expect(linkCount(id("GET", "/v1/api/voice/models"), "handle")).toBe(1);
    expect(linkCount(id("GET", "/v1/api/voice/models"), "call")).toBe(1);
    expect(linkCount(id("POST", "/v1/api/voice/speak"), "handle")).toBe(1);
    expect(linkCount(id("GET", "/v1/status"), "handle")).toBe(1);
    for (const name of many) expect([name, linkCount(id("GET", `/bulk/${name}`), "handle")]).toEqual([name, 1]);
  });

  it("extracts Effect AI tools with spread options, PubSub events, and processes", async () => {
    const { entities, linkCount } = await run(
      {
        "tools.ts": `
          import { Tool, Toolkit } from "effect/ai";
          import * as Schema from "effect/Schema";
          const shared = { description: "Read a todo" };
          const Read = Tool.make("read_todo", { ...shared, parameters: Schema.Struct({ id: Schema.String }) });
          export const Kit = Toolkit.make(Read);
        `,
        "events.ts": `
          import * as PubSub from "effect/PubSub";
          import { ChildProcess } from "effect/process";
          export const changes = PubSub.unbounded();
          export const publish = (todo) => PubSub.publish(changes, todo);
          export const listen = () => PubSub.subscribe(changes);
          export const status = ChildProcess.make("git", ["status", "--short"]);
        `,
      },
      [schemasExtractor, mcpExtractor, eventsExtractor],
    );
    expect(entities.get("mcp-tool:read_todo")).toMatchObject({ description: "Read a todo", input: { kind: "object", fields: [{ name: "id" }] } });
    expect(entities.get("event:changes")).toMatchObject({ channel: "pubsub" });
    expect(linkCount("event:changes", "subscribe")).toBe(1);
    expect(entities.get("external-process:git")).toMatchObject({ args: ["status", "--short"] });
  });

  it("preserves optionality and descriptions on Zod raw-shape MCP tool inputSchema fields", async () => {
    const { entities } = await run(
      {
        "mcp.ts": `
          import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
          import { z } from "zod";
          const server = new McpServer({ name: "acme", version: "1.0.0" });
          const TIERS = ["product", "internal"] as const;
          server.registerTool(
            "list_items",
            {
              description: "List items",
              inputSchema: {
                id: z.string().min(1),
                tier: z.enum(TIERS).optional().describe("Only one tier."),
              },
            },
            async () => ({ content: [] }),
          );
        `,
      },
      [schemasExtractor, mcpExtractor],
    );
    const tool = entities.get("mcp-tool:list_items");
    expect(tool).toMatchObject({
      description: "List items",
      input: {
        kind: "object",
        fields: [
          { name: "id" },
          { name: "tier", optional: true, description: "Only one tier." },
        ],
      },
    });
    expect((tool as { input?: { kind: string; fields?: Array<{ name: string; optional?: boolean }> } })?.input?.fields?.[0]?.optional).toBeUndefined();
  });

  it("pairs Electron webContents.ipc handlers with ipcRenderer callers", async () => {
    const { entities, linkCount } = await run(
      {
        "main.ts": `
          import { BrowserWindow } from "electron";
          export function wire(win: BrowserWindow) {
            win.webContents.ipc.on("preview:input", (_e, payload) => payload);
            win.webContents.ipc.handle("preview:pick", () => ({ ok: true }));
          }
        `,
        "preload.ts": `
          import { ipcRenderer } from "electron";
          export const send = (p: unknown) => ipcRenderer.send("preview:input", p);
          export const pick = () => ipcRenderer.invoke("preview:pick");
        `,
      },
      [ipcExtractor],
    );
    expect(entities.get("ipc-channel:preview%3Ainput")).toMatchObject({ direction: "renderer-to-main" });
    expect(linkCount("ipc-channel:preview%3Ainput", "handle")).toBe(1);
    expect(linkCount("ipc-channel:preview%3Ainput", "call")).toBe(1);
    expect(linkCount("ipc-channel:preview%3Apick", "handle")).toBe(1);
    expect(linkCount("ipc-channel:preview%3Apick", "call")).toBe(1);
  });
});

describe("Electron per-WebContents IPC receivers", () => {
  it("pairs <receiver>.ipc handlers on bound, parameter, and imported WebContents receivers", async () => {
    const { entities, linkCount } = await run(
      {
        "main.ts": `
          import { BrowserWindow, type WebContents } from "electron";
          export function wire(win: BrowserWindow) {
            const wc = win.webContents;
            wc.ipc.on("panel:event", (_e, payload) => payload);
          }
          export function register(target: WebContents) {
            target.ipc.handle("panel:pick", () => ({ ok: true }));
            target.ipc.handleOnce("panel:first", () => 1);
          }
          const view = new BrowserWindow({});
          view.webContents.ipc.once("panel:ready", () => undefined);
        `,
        "preload.ts": `
          import { ipcRenderer } from "electron";
          export const event = (p: unknown) => ipcRenderer.send("panel:event", p);
          export const pick = () => ipcRenderer.invoke("panel:pick");
          export const first = () => ipcRenderer.invoke("panel:first");
          export const ready = () => ipcRenderer.send("panel:ready");
        `,
      },
      [ipcExtractor],
    );
    for (const channel of ["panel:event", "panel:ready"]) {
      expect(entities.get(makeEntityId("ipc-channel", channel))?.attributes).toMatchObject({ listenMain: true, send: true });
      expect(linkCount(makeEntityId("ipc-channel", channel), "handle")).toBe(1);
    }
    for (const channel of ["panel:pick", "panel:first"]) {
      expect(entities.get(makeEntityId("ipc-channel", channel))?.attributes).toMatchObject({ handle: true, invoke: true });
      expect(linkCount(makeEntityId("ipc-channel", channel), "handle")).toBe(1);
    }
  });

  it("pairs scoped IPC receivers in helper modules of an Electron workspace", async () => {
    const desktop: Workspace = {
      id: makeEntityId("workspace", "@acme/desktop"),
      name: "@acme/desktop",
      path: "apps/desktop",
      role: "desktop",
      runtimes: ["electron-main"],
      dependencies: [],
      entrypoints: [],
      manifest: { path: "apps/desktop/package.json" },
    };
    const { entities, linkCount } = await run(
      {
        "apps/desktop/main.ts": `
          import { BrowserWindow } from "electron";
          import { wire } from "./helper";
          export function attach(win: BrowserWindow) {
            wire(win.webContents);
          }
        `,
        "apps/desktop/helper.ts": `
          export function wire(wc: { ipc: { on(channel: string, cb: () => void): void } }) {
            wc.ipc.on("acme:pick", () => undefined);
          }
        `,
        "apps/desktop/preload.ts": `
          import { ipcRenderer } from "electron";
          export const pick = (payload: unknown) => ipcRenderer.send("acme:pick", payload);
        `,
      },
      [ipcExtractor],
      [desktop],
    );
    const channelId = makeEntityId("ipc-channel", "acme:pick");
    const entity = entities.get(channelId);
    expect(entity).toBeDefined();
    if (!entity) throw new Error("missing acme:pick IPC entity");
    expect(entity.attributes).toMatchObject({ listenMain: true, send: true });
    const handlers = linkCount(channelId, "handle");
    const callers = linkCount(channelId, "call");
    expect(handlers).toBeGreaterThanOrEqual(1);
    expect(callers).toBeGreaterThanOrEqual(1);

    const pairedEntity = { ...entity, attributes: { ...entity.attributes, handlers, callers } } as RefEntity;
    const snapshot: Snapshot = {
      schemaVersion: 1,
      contentHash: "",
      meta: { repo: { url: "https://github.com/acme/atlas", name: "acme/atlas" }, commit: "0123456789abcdef0123456789abcdef01234567", generatedAt: "2026-11-02T08:30:00.000Z", generator: { name: "everdoc", version: "0.1.0" } },
      workspaces: [desktop],
      graph: { nodes: [], edges: [], views: [] },
      flows: [],
      entities: [pairedEntity],
      docs: [],
      diagnostics: [],
    };
    expect(synthesizeFindings(snapshot).filter((finding) => finding.check === "contract/called-without-handler" && finding.entity === channelId)).toEqual([]);
  });

  it("ignores .ipc receivers in modules that do not import electron", async () => {
    const { entities } = await run(
      {
        "bus.ts": `
          export function attach(node: { ipc: { on(name: string, fn: () => void): void; handle(name: string, fn: () => void): void } }) {
            node.ipc.on("cluster:join", () => undefined);
            node.ipc.handle("cluster:status", () => undefined);
          }
        `,
      },
      [ipcExtractor],
    );
    expect([...entities.keys()].filter((id) => id.startsWith("ipc-channel:"))).toEqual([]);
  });
});

describe("findings evidence capture", () => {
  it("captures BrowserWindow webPreferences and explicit IPC roles", async () => {
    const { entities, facts } = await run(
      {
        "main.ts": `
          import { BrowserWindow, ipcMain } from "electron";
          export const win = new BrowserWindow({ webPreferences: { nodeIntegration: true, contextIsolation: false, sandbox: false } });
          ipcMain.handle("app:pick", () => ({ ok: true }));
          ipcMain.on("app:push", () => undefined);
        `,
        "preload.ts": `
          import { ipcRenderer } from "electron";
          export const pick = () => ipcRenderer.invoke("app:pick");
          export const push = (value) => ipcRenderer.send("app:push", value);
        `,
      },
      [ipcExtractor],
    );
    const windowFact = facts.query({ type: "electron.browser-window" })[0];
    expect(windowFact).toBeDefined();
    expect(windowFact?.data["args"]).toMatchObject({ options: { kind: "object" } });
    expect(JSON.stringify(windowFact?.data)).toContain("nodeIntegration");
    expect(entities.get("ipc-channel:app%3Apick")?.attributes).toMatchObject({ invoke: true, send: false, handle: true, listenMain: false });
    expect(entities.get("ipc-channel:app%3Apush")?.attributes).toMatchObject({ invoke: false, send: true, handle: false, listenMain: true });
  });

  it("captures secret-in-log operands without capturing values", () => {
    const emitted: Array<{ type: string; key: string; data: Record<string, unknown> }> = [];
    envExtractor.file?.({
      config: resolveConfig({ repo: { url: "https://github.com/acme/todo" } }),
      repoRoot: "/repo",
      workspace: { id: "workspace:@acme/server", name: "@acme/server", path: "apps/server", role: "server", runtimes: ["node"], dependencies: [], entrypoints: [], manifest: { path: "apps/server/package.json" } },
      path: "apps/server/src/log.ts",
      language: "ts",
      text: 'const token = process.env.ACME_TOKEN;\nconsole.log("token", process.env.ACME_TOKEN);\nconsole.log("safe", process.env.ACME_MODE);',
      emit: (fact) => emitted.push(fact as never),
      report: () => {},
    });
    expect(emitted.filter((fact) => fact.type === "env.secret-log").map((fact) => fact.key)).toEqual(["ACME_TOKEN", "ACME_MODE"]);
    expect(JSON.stringify(emitted)).not.toContain("super-secret");
  });
});
