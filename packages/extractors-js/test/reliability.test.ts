import { ModuleResolver, Program, matchSinks, registerSinks, summarizeModule, type ModuleSummary } from "@everdoc/engine";
import { computeShapeHash, type RefEntity, type TypeShape, type Workspace } from "@everdoc/ir";
import type { EntityLink, Extractor, SinkFactData } from "@everdoc/sdk";
import { describe, expect, it } from "vitest";
import { auditReliability, detectEffectMajorVersions, effectMajorFromVersionSpec, eventsExtractor, reliabilityExtractor, type ReliabilityContext, type ReliabilityFinding } from "../src/index.js";

const WORKSPACE_ID = "workspace:@acme/server";

function makeProgram(files: Record<string, string>, extractors: Extractor[] = [reliabilityExtractor]): Program {
  const sinks = registerSinks(extractors);
  const interest = { sinks: sinks.map((sink) => sink.pattern), packages: ["@acme/server"] };
  const summaries = new Map<string, ModuleSummary>();
  for (const [path, text] of Object.entries(files)) summaries.set(path, summarizeModule(path, text, interest));
  return new Program(
    summaries,
    new ModuleResolver(new Set(Object.keys(files)), [{ id: WORKSPACE_ID, name: "@acme/server", path: ".", manifest: {} }], "/nonexistent"),
  );
}

function workspace(runtimes: Workspace["runtimes"] = ["node"]): Workspace {
  return {
    id: WORKSPACE_ID,
    name: "@acme/server",
    path: ".",
    role: "server",
    runtimes,
    dependencies: [],
    entrypoints: [],
    manifest: { path: "package.json" },
  };
}

function audit(program: Program, input: Partial<ReliabilityContext> = {}): ReliabilityFinding[] {
  return auditReliability({
    program,
    effectMajor: 3,
    runtimeOf: () => "node",
    workspaces: [workspace()],
    manifests: [{ path: "package.json", workspace: WORKSPACE_ID, dependencies: { effect: "^3.10.0" } }],
    ...input,
  });
}

function checks(findings: ReliabilityFinding[]): string[] {
  return findings.map((finding) => finding.check);
}

function rpcEntity(id: string, error = true): RefEntity {
  return {
    id,
    kind: "rpc",
    name: id.slice(4),
    method: id.slice(4),
    source: { path: "a.ts", line: 1 },
    transport: "effect-rpc",
    workspace: WORKSPACE_ID,
    ...(error ? { error: { kind: "primitive", name: "string" } as TypeShape } : {}),
  } as RefEntity;
}

describe("Effect major-version detection", () => {
  it("parses supported v3/v4 specs and rejects absent or spanning versions", () => {
    expect(effectMajorFromVersionSpec("^3.10.0")).toBe(3);
    expect(effectMajorFromVersionSpec("~4.0.0")).toBe(4);
    expect(effectMajorFromVersionSpec(">=3.0.0 <4.0.0")).toBe(3);
    expect(effectMajorFromVersionSpec("^5.0.0")).toBeUndefined();
    expect(effectMajorFromVersionSpec("^3.0.0 || ^4.0.0")).toBeUndefined();
    expect(effectMajorFromVersionSpec("catalog:effect")).toBeUndefined();
  });

  it("resolves versions from workspace manifests and skips unsupported majors", () => {
    const ws = workspace();
    const versions = detectEffectMajorVersions([ws], [{ path: "package.json", dependencies: { effect: "^4.0.0" } }]);
    expect(versions.get(WORKSPACE_ID)).toBe(4);
    expect(detectEffectMajorVersions([ws], [{ path: "package.json", dependencies: { effect: "^5.0.0" } }]).size).toBe(0);
    expect(detectEffectMajorVersions([ws], [{ path: "package.json", dependencies: {} }]).size).toBe(0);
  });
});

describe("effect/uninterruptible-promise", () => {
  it("flags zero-parameter tryPromise/promise thunks that fetch or spawn, but not signal-aware thunks", () => {
    const program = makeProgram({
      "a.ts": `import { Effect } from "effect";
import { spawn } from "node:child_process";
export const a = Effect.tryPromise(() => fetch("https://example.test"));
export const ok = Effect.promise((signal) => fetch("https://example.test", { signal }));
export const b = Effect.tryPromise(() => { spawn("worker"); });
function startFetch() { return fetch("https://example.test/indirect"); }
export const c = Effect.tryPromise(() => startFetch());
`,
    });
    const findings = audit(program).filter((finding) => finding.check === "effect/uninterruptible-promise");
    expect(findings.map((finding) => finding.location.line)).toEqual([3, 5, 7]);
    expect(findings[0]).toMatchObject({ tier: 2, basis: "proven", severity: "risk", workspace: WORKSPACE_ID });
  });

  it("skips Effect checks when Effect is absent or unsupported", () => {
    const program = makeProgram({ "a.ts": `import { Effect } from "effect";\nexport const a = Effect.tryPromise(() => fetch("https://example.test"));` });
    expect(checks(audit(program, { effectMajor: undefined, manifests: [{ path: "package.json", dependencies: {} }] }))).not.toContain("effect/uninterruptible-promise");
    expect(checks(audit(program, { effectMajor: undefined, manifests: [{ path: "package.json", dependencies: { effect: "^5.0.0" } }] }))).not.toContain("effect/uninterruptible-promise");
  });
});

describe("runtime/blocking-sync-in-handler", () => {
  it("flags sync process/filesystem calls reachable from a handler, excluding startup-only calls", () => {
    const program = makeProgram({
      "a.ts": `import { execSync } from "node:child_process";
import { readFileSync } from "node:fs";
function helper() { execSync("sync-work"); readFileSync("data.json"); }
export function handler() { helper(); }
execSync("startup-only");
`,
    });
    const links: EntityLink[] = [{ entity: "http-route:GET:/x", role: "handle", source: { path: "a.ts", line: 4 }, handler: program.evaluate("a.ts", "handler") }];
    const findings = audit(program, { links }).filter((finding) => finding.check === "runtime/blocking-sync-in-handler");
    expect(findings.map((finding) => finding.location.line)).toEqual([3, 3]);
    expect(findings.every((finding) => finding.basis === "proven")).toBe(true);
  });

  it("does not flag blocking calls that never reach a request handler", () => {
    const program = makeProgram({ "a.ts": `import { execSync } from "node:child_process";\nexecSync("startup-only");\nexport function handler() { return 1; }` });
    const links: EntityLink[] = [{ entity: "rpc:items.get", role: "handle", source: { path: "a.ts", line: 3 }, handler: program.evaluate("a.ts", "handler") }];
    expect(checks(audit(program, { links }))).not.toContain("runtime/blocking-sync-in-handler");
  });
});

describe("effect/runtime-escape", () => {
  it("flags runtime escapes inside Effect.gen but never outside Effect context or in runPromiseWith/Exit", () => {
    const program = makeProgram({
      "a.ts": `import { Effect } from "effect";
declare const work: never;
export function inside() { return Effect.gen(function*() { Effect.runPromise(work); }); }
export function outside() { Effect.runPromise(work); }
export function explicitBoundary() { Effect.runPromiseWith(work); Effect.runPromiseExit(work); }
`,
    });
    const findings = audit(program).filter((finding) => finding.check === "effect/runtime-escape");
    expect(findings.map((finding) => finding.location.line)).toEqual([3]);
    expect(findings[0]).toMatchObject({ basis: "proven", severity: "defect" });
  });
});

describe("effect/swallowed-contract-error", () => {
  const swallowSource = `import { Effect } from "effect";
export const pipeHandler = Effect.gen(function*() { yield* Effect.succeed(1); }).pipe(Effect.catchAll(() => Effect.void));
export const ignoreHandler = Effect.gen(function*() { yield* Effect.succeed(1); }).pipe(Effect.ignore);
`;

  function link(program: Program, name: string): EntityLink {
    return { entity: "rpc:items.get", role: "handle", source: { path: "a.ts", line: 2 }, handler: program.evaluate("a.ts", name) };
  }

  it("flags v3 catchAll terminal pipes returning Effect.void on RPCs with declared errors", () => {
    const program = makeProgram({ "a.ts": swallowSource });
    const findings = audit(program, { links: [link(program, "pipeHandler")], entities: [rpcEntity("rpc:items.get")] }).filter((finding) => finding.check === "effect/swallowed-contract-error");
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({ basis: "proven", severity: "defect", entity: "rpc:items.get" });
  });

  it("recognizes v4 catch but does not treat v3-only catchAll as v4 API", () => {
    const v4Source = swallowSource.replace("Effect.catchAll", "Effect.catch");
    const v4Program = makeProgram({ "a.ts": v4Source });
    expect(checks(audit(v4Program, { effectMajor: 4, links: [link(v4Program, "pipeHandler")], entities: [rpcEntity("rpc:items.get")] }))).toContain("effect/swallowed-contract-error");
    const v3Program = makeProgram({ "a.ts": swallowSource });
    expect(checks(audit(v3Program, { effectMajor: 4, links: [link(v3Program, "pipeHandler")], entities: [rpcEntity("rpc:items.get")] }))).not.toContain("effect/swallowed-contract-error");
  });

  it("never flags generic Effect.ignore or handlers whose RPC declares no error", () => {
    const program = makeProgram({ "a.ts": swallowSource });
    expect(checks(audit(program, { links: [link(program, "ignoreHandler")], entities: [rpcEntity("rpc:items.get")] }))).not.toContain("effect/swallowed-contract-error");
    expect(checks(audit(program, { links: [link(program, "pipeHandler")], entities: [rpcEntity("rpc:items.get", false)] }))).not.toContain("effect/swallowed-contract-error");
  });
});

describe("timeout peer conventions", () => {
  const spawnSource = `import { spawn, exec } from "node:child_process";
spawn("a", [], { timeout: 1 });
spawn("b", [], { signal: new AbortController().signal });
exec("c", { timeout: 1 });
spawn("d", [], { timeout: 1 });
spawn("e");
`;
  const fetchSource = `fetch("a", { signal: new AbortController().signal });
fetch("b", { signal: new AbortController().signal });
fetch("c", { signal: new AbortController().signal });
fetch("d", { signal: new AbortController().signal });
fetch("e");
`;

  it("flags only the unbounded spawn outlier when at least 80% of peers are bounded", () => {
    const program = makeProgram({ "a.ts": spawnSource });
    const findings = audit(program).filter((finding) => finding.check === "timeout/unbounded-spawn");
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({ location: { line: 6 }, basis: "convention", peers: { total: 5, conforming: 4, failing: 1 } });
  });

  it("understands child_process options overload positions", () => {
    const program = makeProgram({
      "a.ts": `import { spawn, exec, execFile } from "node:child_process";
spawn("a", { timeout: 1 });
spawn("b", [], { timeout: 1 });
exec("c", { timeout: 1 });
execFile("d", { timeout: 1 });
spawn("e");
`,
    });
    const findings = audit(program).filter((finding) => finding.check === "timeout/unbounded-spawn");
    expect(findings).toHaveLength(1);
    expect(findings[0]?.location.line).toBe(6);
  });

  it("does not flag spawn outliers below the peer threshold", () => {
    const program = makeProgram({ "a.ts": spawnSource.replace('spawn("d", [], { timeout: 1 });', 'spawn("d");') });
    expect(checks(audit(program))).not.toContain("timeout/unbounded-spawn");
  });

  it("flags unbounded fetch in non-browser runtimes but never in browser", () => {
    const program = makeProgram({ "a.ts": fetchSource });
    const nodeFindings = audit(program).filter((finding) => finding.check === "timeout/unbounded-fetch");
    expect(nodeFindings).toHaveLength(1);
    expect(nodeFindings[0]).toMatchObject({ location: { line: 5 }, peers: { total: 5, conforming: 4, failing: 1 } });
    expect(checks(audit(program, { runtimeOf: () => "browser" }))).not.toContain("timeout/unbounded-fetch");
  });

  it("requires at least five fetch calls before applying the convention", () => {
    const program = makeProgram({ "a.ts": fetchSource.split("\n").slice(0, 4).join("\n") });
    expect(checks(audit(program))).not.toContain("timeout/unbounded-fetch");
  });
});

describe("Effect layer lifetime checks", () => {
  const layerSource = `import { Effect, Layer } from "effect";
declare const T: unknown;
declare const work: never;
const a = Layer.effect(T, () => { Effect.forkScoped(work); return {}; });
const b = Layer.effect(T, () => { Effect.forkScoped(work); return {}; });
const c = Layer.effect(T, () => { Effect.forkScoped(work); return {}; });
const d = Layer.effect(T, () => { Effect.forkScoped(work); return {}; });
const e = Layer.effect(T, () => { Effect.forkDaemon(work); return {}; });
`;

  it("flags a discarded detached fiber when scoped forks are the workspace norm", () => {
    const program = makeProgram({ "a.ts": layerSource });
    const findings = audit(program).filter((finding) => finding.check === "effect/unmanaged-fiber-in-layer");
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({ location: { line: 8 }, basis: "convention", peers: { total: 5, conforming: 4, failing: 1 } });
  });

  it("does not flag a detached fiber when the layer registers a finalizer", () => {
    const program = makeProgram({
      "a.ts": layerSource.replace(
        "const e = Layer.effect(T, () => { Effect.forkDaemon(work); return {}; });",
        "const e = Layer.effect(T, () => { Effect.forkDaemon(work); Effect.addFinalizer(() => Effect.void); return {}; });",
      ),
    });
    expect(checks(audit(program))).not.toContain("effect/unmanaged-fiber-in-layer");
  });

  it("flags resources created in layers without acquireRelease or addFinalizer", () => {
    const program = makeProgram({
      "a.ts": `import { Effect, Layer } from "effect";
declare const T: unknown;
function openTimer() { setInterval(() => {}, 1000); }
const layer = Layer.effect(T, Effect.gen(function*() { openTimer(); return {}; }));
`,
    });
    const findings = audit(program).filter((finding) => finding.check === "effect/unreleased-resource-in-layer");
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({ location: { line: 3 }, basis: "convention", severity: "risk" });
  });

  it("does not flag layer resources with a release hook", () => {
    const program = makeProgram({
      "a.ts": `import { Effect, Layer } from "effect";
declare const T: unknown;
const layer = Layer.scoped(T, Effect.gen(function*() { setInterval(() => {}, 1000); Effect.addFinalizer(() => Effect.void); return {}; }));
`,
    });
    expect(checks(audit(program))).not.toContain("effect/unreleased-resource-in-layer");
  });
});

describe("react/uncleaned-effect-listener", () => {
  it("flags listeners in useEffect callbacks that return nothing", () => {
    const program = makeProgram({
      "a.tsx": `import { useEffect } from "react";
declare const off: () => void;
export function Component() { useEffect(() => { window.addEventListener("input", off); }, []); return null; }
`,
    });
    const findings = audit(program).filter((finding) => finding.check === "react/uncleaned-effect-listener");
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({ basis: "proven", severity: "risk", location: { path: "a.tsx", line: 3 } });
  });

  it("does not flag listeners registered by nested helpers when the effect itself returns a cleanup", () => {
    const program = makeProgram({
      "a.tsx": `import { useEffect } from "react";
export function Preview({ url }: { url: string }) {
  useEffect(() => {
    const controller = new AbortController();
    const worker = new Worker(new URL("./render.worker.ts", import.meta.url), { type: "module" });
    function start() {
      worker.addEventListener("message", (event) => console.log(event.data));
      worker.addEventListener("error", () => controller.abort());
    }
    start();
    return () => { controller.abort(); worker.terminate(); };
  }, [url]);
  return null;
}
`,
    });
    expect(checks(audit(program))).not.toContain("react/uncleaned-effect-listener");
  });

  it("still flags nested-helper listeners when the effect returns no cleanup", () => {
    const program = makeProgram({
      "a.tsx": `import { useEffect } from "react";
export function Preview({ url }: { url: string }) {
  useEffect(() => {
    const worker = new Worker(url);
    function start() { worker.addEventListener("message", (event) => console.log(event.data)); }
    start();
  }, [url]);
  return null;
}
`,
    });
    const findings = audit(program).filter((finding) => finding.check === "react/uncleaned-effect-listener");
    expect(findings.map((finding) => finding.location.line)).toEqual([5]);
  });

  it("does not flag effects returning a cleanup function", () => {
    const program = makeProgram({
      "a.tsx": `import { useEffect } from "react";
declare const off: () => void;
export function Component() { useEffect(() => { window.addEventListener("input", off); return () => window.removeEventListener("input", off); }, []); return null; }
`,
    });
    expect(checks(audit(program))).not.toContain("react/uncleaned-effect-listener");
  });
});

describe("schema/cross-workspace-drift", () => {
  function schema(id: string, ws: string, type: "string" | "number"): Extract<RefEntity, { kind: "schema" }> {
    const shape = { kind: "object", fields: [{ name: "id", type: { kind: "primitive", name: type } }] } as TypeShape;
    return { id, kind: "schema", name: "User", source: { path: `${ws}/schema.ts`, line: 1 }, workspace: ws, shape, shapeHash: computeShapeHash(shape) } as Extract<RefEntity, { kind: "schema" }>;
  }

  it("flags same-name schemas with different shapes referenced by one contract", () => {
    const program = makeProgram({ "a.ts": `export const empty = 1;` });
    const left = schema("schema:User:packages%2Fa", "workspace:a", "string");
    const right = schema("schema:User:packages%2Fb", "workspace:b", "number");
    const contract = {
      id: "rpc:users.get",
      kind: "rpc",
      name: "users.get",
      method: "users.get",
      source: { path: "contracts.ts", line: 1 },
      input: { kind: "ref", name: "User", target: left.id },
      output: { kind: "ref", name: "User", target: right.id },
    } as RefEntity;
    const findings = audit(program, { entities: [left, right, contract] }).filter((finding) => finding.check === "schema/cross-workspace-drift");
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({ basis: "proven", severity: "risk", entity: left.id });
  });

  it("treats a shared flow payload as a cross-workspace reference", () => {
    const program = makeProgram({ "a.ts": `export const empty = 1;` });
    const left = schema("schema:User:packages%2Fa", "workspace:a", "string");
    const right = schema("schema:User:packages%2Fb", "workspace:b", "number");
    const flow = {
      id: "flow:user-sync",
      title: "User sync",
      trigger: { kind: "route", label: "sync" },
      pinned: false,
      steps: [
        { id: "step:in", title: "in", from: "a", to: "b", payload: { kind: "ref", name: "User", target: left.id } as TypeShape },
        { id: "step:out", title: "out", from: "b", to: "a", payload: { kind: "ref", name: "User", target: right.id } as TypeShape },
      ],
    };
    expect(checks(audit(program, { entities: [left, right], flows: [flow] }))).toContain("schema/cross-workspace-drift");
  });

  it("does not flag matching shapes or schemas not shared by a contract", () => {
    const program = makeProgram({ "a.ts": `export const empty = 1;` });
    const left = schema("schema:User:packages%2Fa", "workspace:a", "string");
    const same = schema("schema:User:packages%2Fb", "workspace:b", "string");
    const contract = {
      id: "rpc:users.get",
      kind: "rpc",
      name: "users.get",
      method: "users.get",
      source: { path: "contracts.ts", line: 1 },
      input: { kind: "ref", name: "User", target: left.id },
      output: { kind: "ref", name: "User", target: same.id },
    } as RefEntity;
    expect(checks(audit(program, { entities: [left, same, contract] }))).not.toContain("schema/cross-workspace-drift");
    const right = schema("schema:User:packages%2Fc", "workspace:b", "number");
    expect(checks(audit(program, { entities: [left, right] }))).not.toContain("schema/cross-workspace-drift");
  });
});

describe("child_process options extraction", () => {
  it("captures the options argument of child_process sink calls", () => {
    const program = makeProgram(
      {
        "a.ts": `import { spawn } from "node:child_process";\nspawn("git", ["status"], { timeout: 1000 });`,
      },
      [eventsExtractor],
    );
    const result = matchSinks(program, registerSinks([eventsExtractor]), []);
    const fact = result.facts.find((entry) => entry.type === "process.spawn");
    const data = fact?.data as unknown as SinkFactData;
    expect(data.args.options).toMatchObject({ kind: "object" });
  });
});
