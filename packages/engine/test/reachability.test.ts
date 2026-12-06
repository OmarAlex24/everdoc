import { describe, expect, it } from "vitest";
import { ModuleResolver } from "../src/modules.js";
import { Program } from "../src/program.js";
import { computeHandlerReachability, reachabilityKey } from "../src/reachability.js";
import { summarizeModule } from "../src/summarize.js";
import type { ModuleSummary } from "../src/summary.js";

function programOf(files: Record<string, string>): Program {
  const summaries = new Map<string, ModuleSummary>();
  for (const [path, text] of Object.entries(files)) summaries.set(path, summarizeModule(path, text));
  return new Program(summaries, new ModuleResolver(new Set(Object.keys(files)), [], "/nonexistent"));
}

describe("computeHandlerReachability", () => {
  it("follows local calls across modules from request handlers", () => {
    const program = programOf({
      "src/service.ts": `
        export function load() { return read(); }
        function read() { return 1; }
      `,
      "src/server.ts": `
        import { load } from "./service.ts";
        function controller() { return load(); }
        export function handler() { return controller(); }
      `,
    });
    const handler = program.evaluate("src/server.ts", "handler");
    const map = computeHandlerReachability(program, [
      { entity: "http-route:GET:/items", kind: "http-route", role: "handle", source: { path: "src/server.ts", line: 3 }, handler },
    ]);

    const handlerEntry = map.get(reachabilityKey("src/server.ts", 0));
    expect(handlerEntry).toMatchObject({ request: true, startup: false, startupOnly: false, entities: ["http-route:GET:/items"], kinds: ["http"] });
    const controllerEntry = map.get(reachabilityKey("src/server.ts", 1));
    expect(controllerEntry?.request).toBe(true);
    const serviceEntries = [...map.entries()].filter(([key]) => key.startsWith("src/service.ts\0"));
    expect(serviceEntries.length).toBeGreaterThanOrEqual(2);
    for (const [, entry] of serviceEntries) expect(entry.request).toBe(true);
  });

  it("distinguishes startup-only functions from request-reachable functions", () => {
    const program = programOf({
      "src/startup.ts": `
        function migrate() { return openDatabase(); }
        function openDatabase() { return 1; }
        migrate();
        export function handler() { return requestValue(); }
        function requestValue() { return 2; }
      `,
    });
    const handler = program.evaluate("src/startup.ts", "handler");
    const map = computeHandlerReachability(program, [
      { entity: "rpc:items.get", kind: "rpc", role: "handle", source: { path: "src/startup.ts", line: 5 }, handler },
    ]);
    const byName = new Map(program.functions().map((fn) => [fn.name, fn]));
    const migrate = byName.get("migrate");
    const requestValue = byName.get("requestValue");
    expect(migrate).toBeDefined();
    expect(requestValue).toBeDefined();
    expect(map.get(reachabilityKey("src/startup.ts", migrate?.fn ?? -1))).toMatchObject({ startup: true, request: false, startupOnly: true });
    expect(map.get(reachabilityKey("src/startup.ts", requestValue?.fn ?? -1))).toMatchObject({ startup: false, request: true, startupOnly: false });
  });

  it("merges multiple handler origins deterministically and distinguishes Effect transports", () => {
    const program = programOf({
      "src/shared.ts": `export function shared() { return 1; }`,
      "src/handlers.ts": `
        import { shared } from "./shared.ts";
        export function httpHandler() { return shared(); }
        export function rpcHandler() { return shared(); }
      `,
    });
    const links = [
      { entity: "rpc:items.get", kind: "rpc" as const, transport: "effect-rpc", role: "handle" as const, source: { path: "src/handlers.ts", line: 3 }, handler: program.evaluate("src/handlers.ts", "rpcHandler") },
      { entity: "http-route:GET:/items", kind: "http-route" as const, role: "handle" as const, source: { path: "src/handlers.ts", line: 2 }, handler: program.evaluate("src/handlers.ts", "httpHandler") },
    ];
    const first = computeHandlerReachability(program, [...links].reverse());
    const second = computeHandlerReachability(program, links);
    const shared = program.functions("src/shared.ts")[0];
    const entry = first.get(reachabilityKey("src/shared.ts", shared?.fn ?? -1));
    expect(entry?.entities).toEqual(["http-route:GET:/items", "rpc:items.get"]);
    expect(entry?.kinds).toEqual(["effect-rpc", "http"]);
    expect([...first.keys()]).toEqual([...second.keys()]);
    expect(JSON.stringify(first, (_, value) => (value instanceof Map ? [...value.entries()] : value))).toBe(JSON.stringify(second, (_, value) => (value instanceof Map ? [...value.entries()] : value)));
  });
});

describe("discarded call results", () => {
  it("marks only bare expression-statement calls as discarded", () => {
    const program = programOf({
      "src/calls.ts": `
        declare function work(): unknown;
        declare function pass(value: unknown): unknown;
        discarded();
        const assigned = work();
        pass(work());
        async function run() {
          await work();
          work();
          return work();
        }
        optional?.();
      `,
    });
    const byLine = new Map(program.calls().map((call) => [call.source.line, call]));
    expect(byLine.get(4)?.discarded).toBe(true);
    expect(byLine.get(5)?.discarded).toBeUndefined();
    expect(byLine.get(6)?.discarded).toBeUndefined();
    expect(byLine.get(8)?.discarded).toBeUndefined();
    expect(byLine.get(9)?.discarded).toBe(true);
    expect(byLine.get(10)?.discarded).toBeUndefined();
    expect(byLine.get(12)?.discarded).toBe(true);
  });
});
