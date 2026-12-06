import { makeEntityId, type Id, type IpcChannelEntity, type IpcDirection, type SourceRef, type TypeShape } from "@everdoc/ir";
import { defineExtractor, splitCalleeName, staticString, type EntityLink, type SinkFactData, type StaticValue } from "@everdoc/sdk";
import { shapeContext } from "./schemas.js";
import { sinkData, str, toShape } from "./util.js";

type Role = "handle" | "listen-main" | "invoke" | "send" | "listen-renderer" | "push";

const ROLE_LINK: Record<Role, EntityLink["role"]> = {
  handle: "handle",
  "listen-main": "handle",
  invoke: "call",
  send: "call",
  "listen-renderer": "subscribe",
  push: "emit",
};

/** Per-WebContents / per-frame IPC (`<receiver>.ipc.handle|handleOnce|on|once`) and its role. */
const SCOPED_IPC: ReadonlyArray<{ verb: string; role: "handle" | "listen-main" }> = [
  { verb: "handle", role: "handle" },
  { verb: "handleOnce", role: "handle" },
  { verb: "on", role: "listen-main" },
  { verb: "once", role: "listen-main" },
];
const scopedIpcSink = (verb: string, role: "handle" | "listen-main", id: string, callee: string, matchByName = true) =>
  ({ id, module: "electron", callee, fact: `ipc.${role}`, entity: "ipc-channel" as const, args: [{ index: 0, role: "name" as const }, { index: 1, role: "handler" as const }], ...(matchByName ? {} : { matchByName: false }) });

/**
 * Electron IPC channels: `ipcMain.handle/on`, `ipcRenderer.invoke/send/on`,
 * `webContents.send`, per-WebContents `<receiver>.ipc.handle/on` (any receiver
 * in a module that imports `electron`), and `contextBridge.exposeInMainWorld`. Channel constants
 * are folded across modules and wrappers such as
 * `defineChannel({ channel, payload, result })` are followed automatically.
 */
export const ipcExtractor = defineExtractor({
  name: "ipc",
  version: "1",
  description: "Electron IPC channels with direction, payload and response shapes",
  sinks: [
    { id: "main-handle", module: "electron", callee: "ipcMain.handle", fact: "ipc.handle", entity: "ipc-channel", args: [{ index: 0, role: "name" }, { index: 1, role: "handler" }] },
    { id: "main-handle-once", module: "electron", callee: "ipcMain.handleOnce", fact: "ipc.handle", entity: "ipc-channel", args: [{ index: 0, role: "name" }, { index: 1, role: "handler" }] },
    { id: "main-on", module: "electron", callee: "ipcMain.on", fact: "ipc.listen-main", entity: "ipc-channel", args: [{ index: 0, role: "name" }, { index: 1, role: "handler" }] },
    { id: "main-once", module: "electron", callee: "ipcMain.once", fact: "ipc.listen-main", entity: "ipc-channel", args: [{ index: 0, role: "name" }, { index: 1, role: "handler" }] },
    // `webContents.ipc.on(...)`, also by receiver name (`win.webContents.ipc.on`).
    ...SCOPED_IPC.map(({ verb, role }) => scopedIpcSink(verb, role, `web-contents-ipc-${verb === "handleOnce" ? "handle-once" : verb}`, `webContents.ipc.${verb}`)),
    // Imported chains such as `new BrowserWindow().webContents.ipc.on(...)` or `webContents.fromId(id).ipc.handle(...)`.
    ...SCOPED_IPC.map(({ verb, role }) => scopedIpcSink(verb, role, `scoped-ipc-${verb === "handleOnce" ? "handle-once" : verb}`, `*.*.**.ipc.${verb}`, false)),
    { id: "renderer-invoke", module: "electron", callee: "ipcRenderer.invoke", fact: "ipc.invoke", entity: "ipc-channel", args: [{ index: 0, role: "name" }, { index: 1, role: "payload" }] },
    { id: "renderer-send", module: "electron", callee: "ipcRenderer.send", fact: "ipc.send", entity: "ipc-channel", args: [{ index: 0, role: "name" }, { index: 1, role: "payload" }] },
    { id: "renderer-send-sync", module: "electron", callee: "ipcRenderer.sendSync", fact: "ipc.send", entity: "ipc-channel", args: [{ index: 0, role: "name" }, { index: 1, role: "payload" }] },
    { id: "renderer-on", module: "electron", callee: "ipcRenderer.on", fact: "ipc.listen-renderer", entity: "ipc-channel", args: [{ index: 0, role: "name" }, { index: 1, role: "handler" }] },
    { id: "renderer-once", module: "electron", callee: "ipcRenderer.once", fact: "ipc.listen-renderer", entity: "ipc-channel", args: [{ index: 0, role: "name" }, { index: 1, role: "handler" }] },
    { id: "renderer-add-listener", module: "electron", callee: "ipcRenderer.addListener", fact: "ipc.listen-renderer", entity: "ipc-channel", args: [{ index: 0, role: "name" }, { index: 1, role: "handler" }] },
    { id: "web-contents-send", module: "electron", callee: "webContents.send", fact: "ipc.push", entity: "ipc-channel", args: [{ index: 0, role: "name" }, { index: 1, role: "payload" }] },
    { id: "expose", module: "electron", callee: "contextBridge.exposeInMainWorld", fact: "ipc.expose", args: [{ index: 0, role: "name" }, { index: 1, role: "options" }], follow: false },
    { id: "browser-window", module: "electron", callee: "BrowserWindow", match: "new", fact: "electron.browser-window", args: [{ index: 0, role: "options" }], follow: false },
  ],
  link(ctx) {
    const program = ctx.program;
    const shapes = program ? shapeContext(program) : undefined;
    interface ChannelInfo {
      roles: Set<Role>;
      source?: SourceRef;
      rank: number;
      workspace?: Id;
      payload?: TypeShape;
      response?: TypeShape;
      bridge?: string;
      wrappers: Set<string>;
    }
    const channels = new Map<string, ChannelInfo>();

    // Functions exposed to the renderer: `exposeInMainWorld("api", { method: () => ipcRenderer.invoke(CH) })`.
    const bridgeNames = new Map<string, string>();
    for (const fact of ctx.facts.query({ type: "ipc.expose" })) {
      const data = sinkData(fact);
      const api = str(data.args.name) ?? "api";
      const options = program?.deref(data.args.options ?? { kind: "unknown" });
      if (options?.kind !== "object") continue;
      for (const item of options.entries) {
        const value = program?.deref(item.value);
        if (value?.kind === "function") bridgeNames.set(`${value.module}\0${value.fn}`, `${api}.${item.key}`);
      }
    }

    interface Registration { role: Role; key: string; source: SourceRef; workspace?: Id; data: SinkFactData }
    const registrations: Registration[] = [];
    for (const role of Object.keys(ROLE_LINK) as Role[]) {
      for (const fact of ctx.facts.query({ type: `ipc.${role}` })) {
        if (fact.key) registrations.push({ role, key: fact.key, source: fact.source, ...(fact.workspace ? { workspace: fact.workspace } : {}), data: sinkData(fact) });
      }
    }
    // `wc.ipc.on(...)` / `target.ipc.handle(...)` on parameters and locals that cannot be resolved to an import.
    // Modules importing `electron` (types included) and modules in Electron workspaces qualify, so unrelated `.ipc` objects never match;
    // receivers literally named `webContents` are already matched by the sinks above.
    if (program) {
      const electronModules = new Set(program.imports().filter((item) => item.specifier === "electron").map((item) => item.module));
      const electronWorkspaces = new Set<Id>();
      for (const item of program.imports()) {
        if (item.specifier !== "electron") continue;
        const workspace = program.workspaceOf(item.module);
        if (workspace) electronWorkspaces.add(workspace);
      }
      for (const workspace of ctx.workspaces) if (workspace.runtimes.includes("electron-main") || workspace.role === "desktop") electronWorkspaces.add(workspace.id);
      for (const call of program.calls()) {
        const workspace = call.workspace ?? program.workspaceOf(call.module);
        if (!electronModules.has(call.module) && (workspace === undefined || !electronWorkspaces.has(workspace))) continue;
        const [module, path] = splitCalleeName(call.calleeName);
        const parts = path.split(".");
        const scoped = SCOPED_IPC.find((item) => item.verb === parts[parts.length - 1]);
        if (module !== "?" || !scoped || parts.length < 3 || parts[parts.length - 2] !== "ipc" || parts[parts.length - 3] === "webContents") continue;
        const key = staticString(call.args[0]);
        if (!key) continue;
        const args: SinkFactData["args"] = { name: call.args[0] as StaticValue, ...(call.args[1] ? { handler: call.args[1] } : {}) };
        registrations.push({
          role: scoped.role,
          key,
          source: call.source,
          ...(call.workspace ? { workspace: call.workspace } : {}),
          data: { sink: "ipc/scoped-ipc-receiver", callee: call.calleeName, args, byName: true, ...(call.fn !== undefined ? { fn: call.fn } : {}) },
        });
      }
    }

    const rank: Record<Role, number> = { handle: 0, "listen-main": 1, push: 2, invoke: 3, send: 4, "listen-renderer": 5 };
    for (const fact of registrations) {
      const role = fact.role;
      const data = fact.data;
      let info = channels.get(fact.key);
      if (!info) channels.set(fact.key, (info = { roles: new Set(), rank: 99, wrappers: new Set() }));
      info.roles.add(role);
      if (rank[role] < info.rank || (rank[role] === info.rank && info.source && (fact.source.path < info.source.path || (fact.source.path === info.source.path && (fact.source.line ?? 0) < (info.source.line ?? 0))))) {
        info.rank = rank[role];
        info.source = fact.source;
        if (fact.workspace) info.workspace = fact.workspace;
      }
      for (const wrapper of data.via ?? []) info.wrappers.add(wrapper.split("#").pop() as string);
      if (shapes) {
        const payload = data.extra?.["payload"] ?? data.extra?.["input"] ?? data.extra?.["request"];
        const response = data.extra?.["result"] ?? data.extra?.["response"] ?? data.extra?.["output"] ?? data.extra?.["success"];
        if (payload && !info.payload) info.payload = toShape(shapes, payload);
        if (response && !info.response) info.response = toShape(shapes, response);
      }
      if (data.fn !== undefined) {
        const bridge = bridgeNames.get(`${fact.source.path}\0${data.fn}`);
        if (bridge && !info.bridge) info.bridge = bridge;
      }
      const handler: StaticValue | undefined = data.args.handler ?? data.extra?.["handler"];
      ctx.addLink({
        entity: makeEntityId("ipc-channel", fact.key),
        role: ROLE_LINK[role],
        source: fact.source,
        ...(handler && (role === "handle" || role === "listen-main") ? { handler } : {}),
        ...(data.fn !== undefined ? { fn: data.fn } : {}),
      });
    }

    for (const [channel, info] of [...channels.entries()].sort(([a], [b]) => (a < b ? -1 : 1))) {
      if (!info.source) continue;
      const toMain = info.roles.has("handle") || info.roles.has("listen-main") || info.roles.has("invoke") || info.roles.has("send");
      const toRenderer = info.roles.has("push") || info.roles.has("listen-renderer");
      const direction: IpcDirection = toMain && toRenderer ? "bidirectional" : toRenderer ? "main-to-renderer" : "renderer-to-main";
      const entity: IpcChannelEntity = {
        id: makeEntityId("ipc-channel", channel),
        kind: "ipc-channel",
        name: channel,
        channel,
        direction,
        source: info.source,
        attributes: {
          invoke: info.roles.has("invoke"),
          send: info.roles.has("send"),
          handle: info.roles.has("handle"),
          listenMain: info.roles.has("listen-main"),
          roles: [...info.roles].sort().join(","),
        },
      };
      if (info.workspace) entity.workspace = info.workspace;
      if (info.payload) entity.payload = info.payload;
      if (info.response) entity.response = info.response;
      if (info.bridge) entity.attributes = { ...entity.attributes, bridge: info.bridge };
      if (info.wrappers.size > 0) entity.attributes = { ...entity.attributes, via: [...info.wrappers].sort().join(",") };
      ctx.addEntity(entity);
    }
  },
});
