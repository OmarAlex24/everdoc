import { ModuleResolver, Program, matchSinks, registerMemberSinks, registerSinks, summarizeModule, type ModuleSummary } from "@everdoc/engine";
import type { RefEntity } from "@everdoc/ir";
import { compileSinkPattern, createMemoryFactStore, resolveConfig, type EntityLink, type Extractor } from "@everdoc/sdk";
import { describe, expect, it } from "vitest";
import { cliExtractor, envExtractor, eventsExtractor, httpExtractor, ipcExtractor, mcpExtractor, rpcExtractor, schemasExtractor } from "../src/index.js";

/** Runs sinks + link phases of extractor packs over in-memory modules. */
async function run(files: Record<string, string>, extractors: Extractor[]) {
  const sinks = registerSinks(extractors);
  const members = registerMemberSinks(extractors);
  const interest = {
    sinks: [...sinks.map((sink) => sink.pattern), ...members.map((member) => compileSinkPattern({ ...(member.modules ? { module: member.modules } : {}), callee: member.sink.callee }))],
    packages: [],
  };
  const summaries = new Map<string, ModuleSummary>();
  for (const [path, text] of Object.entries(files)) summaries.set(path, summarizeModule(path, text, interest));
  const program = new Program(summaries, new ModuleResolver(new Set(Object.keys(files)), [], "/nonexistent"));
  const facts = createMemoryFactStore(matchSinks(program, sinks, members).facts);
  const entities = new Map<string, RefEntity>();
  const links: EntityLink[] = [];
  for (const extractor of extractors) {
    await extractor.link?.({
      config: resolveConfig({ repo: { url: "https://github.com/acme/todo" } }),
      facts,
      workspaces: [],
      program,
      files: Object.keys(files),
      workspaceOf: () => undefined,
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
