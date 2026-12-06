import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  applyFindingGates,
  computeFindingId,
  computeSnapshotContentHash,
  makeEntityId,
  synthesizeFindings,
  validateSnapshot,
  type Finding,
  type FindingCandidate,
  type RefEntity,
  type Snapshot,
  type Workspace,
} from "../src/index.js";
import { buildSnapshot } from "./fixture.js";

const wsId = (name: string) => makeEntityId("workspace", name);
const workspace = (name: string, path: string, role: Workspace["role"], runtimes: Workspace["runtimes"] = ["node"]): Workspace => ({
  id: wsId(name),
  name,
  path,
  role,
  runtimes,
  dependencies: [],
  entrypoints: [],
  manifest: { path: `${path}/package.json` },
});

const candidate = (overrides: Partial<FindingCandidate> = {}): FindingCandidate => ({
  id: "test/check",
  check: "test/check",
  tier: "defect",
  basis: "proven",
  severity: "error",
  title: "Title",
  why: "Why",
  fix: "Fix",
  location: { path: "apps/app/src/index.ts", line: 2 },
  evidence: [],
  ...overrides,
});

describe("computeFindingId", () => {
  it("is a 12-hex sha256 prefix over path + symbol + key and ignores line numbers", () => {
    const key = "desktop:open";
    const expected = `ipc/invoke-without-handler/${createHash("sha256").update(`apps/desktop/src/preload.tsopen${key}`, "utf8").digest("hex").slice(0, 12)}`;
    expect(computeFindingId("ipc/invoke-without-handler", "apps/desktop/src/preload.ts", "open", key)).toBe(expected);
    expect(computeFindingId("ipc/invoke-without-handler", "apps/desktop/src/preload.ts", "open", key)).toBe(computeFindingId("ipc/invoke-without-handler", "apps/desktop/src/preload.ts", "open", key));
  });
});

describe("applyFindingGates", () => {
  const app = workspace("@acme/app", "apps/app", "app");
  const tooling = workspace("@acme/tooling", "tools", "tooling");
  const test = workspace("@acme/test", "packages/test", "test");
  const docs = workspace("@acme/docs", "docs-site", "docs");

  it("rejects unresolved keys and receivers and findings in non-production workspaces", () => {
    const gated = applyFindingGates(
      [
        candidate({ id: "a", key: "ok" }),
        candidate({ id: "b", key: "unknown" }),
        candidate({ id: "c", receiver: "unresolved" }),
        candidate({ id: "d", unresolved: true }),
        candidate({ id: "e", workspace: tooling.id }),
        candidate({ id: "f", workspace: test.id }),
        candidate({ id: "g", workspace: docs.id }),
        candidate({ id: "h", workspace: app.id, key: "ok" }),
      ],
      { workspaces: [app, tooling, test, docs] },
    );
    expect(gated.map((finding) => finding.id)).toEqual(["a", "h"]);
    expect(gated[0]).not.toHaveProperty("key");
  });

  it("requires strong peer evidence for convention findings", () => {
    const peers = (comply: number, total: number) => ({ comply, total, samples: [{ path: "apps/app/src/a.ts" }] });
    const gated = applyFindingGates(
      [
        candidate({ id: "strong", basis: "convention", peers: peers(4, 5) }),
        candidate({ id: "weak", basis: "convention", peers: peers(3, 5) }),
        candidate({ id: "small", basis: "convention", peers: peers(4, 4) }),
        candidate({ id: "proven" }),
      ],
      {},
    );
    expect(gated.map((finding) => finding.id)).toEqual(["proven", "strong"]);
  });

  it("suppresses noisy checks once they fire on more than 20% of at least five candidate sites", () => {
    const candidates = [candidate({ id: "one" }), candidate({ id: "two", location: { path: "apps/app/src/two.ts" } })];
    expect(applyFindingGates(candidates, { candidateTotals: { "test/check": 9 } })).toEqual([]);
    expect(applyFindingGates(candidates, { candidateTotals: { "test/check": 11 } }).map((finding) => finding.id)).toEqual(["one", "two"]);
    expect(applyFindingGates(candidates, { candidateTotals: { "test/check": 4 } })).toHaveLength(2);
  });

  it("applies exact and glob path suppressions", () => {
    const findings = applyFindingGates([candidate({ key: "ok" })], { ignore: [{ check: "test/check", path: "apps/app/**", reason: "accepted" }] });
    expect(findings).toEqual([]);
    expect(applyFindingGates([candidate({ key: "ok" })], { ignore: [{ check: "other/check", path: "apps/app/**", reason: "wrong check" }] })).toHaveLength(1);
  });
});

function synthesisSnapshot(): Snapshot {
  const base = buildSnapshot();
  const app = workspace("@acme/app", "apps/app", "app");
  const web = workspace("@acme/web", "apps/web", "web", ["browser"]);
  const tooling = workspace("@acme/tooling", "tools", "tooling");
  const ipc = (channel: string, attrs: Record<string, string | number | boolean>, path = "apps/desktop/src/ipc.ts"): RefEntity =>
    ({ id: makeEntityId("ipc-channel", channel), kind: "ipc-channel", name: channel, channel, direction: "renderer-to-main", source: { path, line: 1 }, workspace: app.id, attributes: attrs }) as RefEntity;
  const rpc = (method: string, handlers: number, callers: number, input?: RefEntity extends never ? never : import("../src/index.js").TypeShape): RefEntity =>
    ({ id: makeEntityId("rpc", method), kind: "rpc", name: method, method, source: { path: "packages/contracts/src/rpc.ts", line: 1 }, workspace: wsId("@acme/server"), attributes: { handlers, callers }, ...(input ? { input } : {}) }) as RefEntity;
  return {
    ...base,
    workspaces: [...base.workspaces, app, web, tooling].sort((a, b) => (a.id < b.id ? -1 : 1)),
    entities: [
      ...base.entities,
      ipc("app:missing", { invoke: true, send: false, handle: false, listenMain: false, roles: "invoke" }),
      ipc("app:wrong", { invoke: false, send: true, handle: true, listenMain: false, roles: "handle,send" }),
      ipc("app:test-only", { invoke: true, send: false, handle: false, listenMain: false, roles: "invoke" }, "tools/ipc.ts"),
      rpc("threads.broken", 0, 2),
      rpc("threads.dead", 1, 0),
      rpc("threads.untyped", 1, 1, { kind: "primitive", name: "any" }),
    ].sort((a, b) => (a.id < b.id ? -1 : 1)),
  };
}

describe("synthesizeFindings", () => {
  it("synthesizes proven IPC and contract findings deterministically", () => {
    const snapshot = synthesisSnapshot();
    const findings = synthesizeFindings(snapshot);
    const byCheck = new Map<string, Finding[]>();
    for (const finding of findings) byCheck.set(finding.check, [...(byCheck.get(finding.check) ?? []), finding]);
    expect(byCheck.get("ipc/invoke-without-handler")?.map((finding) => finding.entity)).toEqual([makeEntityId("ipc-channel", "app:missing")]);
    expect(byCheck.get("ipc/send-handle-mismatch")?.map((finding) => finding.entity)).toEqual([makeEntityId("ipc-channel", "app:wrong")]);
    expect(byCheck.get("contract/called-without-handler")?.some((finding) => finding.entity === makeEntityId("rpc", "threads.broken"))).toBe(true);
    expect(byCheck.get("contract/uncalled-handler")?.some((finding) => finding.entity === makeEntityId("rpc", "threads.dead"))).toBe(true);
    expect(byCheck.get("contract/untyped-boundary")?.some((finding) => finding.entity === makeEntityId("rpc", "threads.untyped"))).toBe(true);
    for (const finding of findings) {
      expect(finding.id).toMatch(new RegExp(`^${finding.check}/[0-9a-f]{12}$`));
      expect(finding.severity).toBe({ defect: "error", risk: "warning", hygiene: "info" }[finding.tier]);
    }
    expect(synthesizeFindings(snapshot)).toEqual(findings);
  });

  it("does not report IPC findings located in tooling workspaces", () => {
    const findings = synthesizeFindings(synthesisSnapshot());
    expect(findings.some((finding) => finding.entity === makeEntityId("ipc-channel", "app:test-only"))).toBe(false);
  });

  it("synthesizes insecure BrowserWindow and secret-in-log findings from retained facts without secret values", () => {
    const snapshot = synthesisSnapshot();
    const secret: RefEntity = { id: makeEntityId("env-var", "ACME_SECRET"), kind: "env-var", name: "ACME_SECRET", source: { path: "apps/server/src/env.ts", line: 1 }, workspace: wsId("@acme/server"), secret: true };
    snapshot.entities = [...snapshot.entities, secret].sort((a, b) => (a.id < b.id ? -1 : 1));
    const findings = synthesizeFindings(snapshot, {
      facts: [
        {
          type: "electron.browser-window",
          key: "",
          source: { path: "apps/desktop/src/main.ts", line: 3 },
          workspace: wsId("@acme/app"),
          data: { args: { options: { kind: "object", entries: [{ key: "webPreferences", value: { kind: "object", entries: [{ key: "nodeIntegration", value: { kind: "literal", value: true } }] } }] } } },
        },
        { type: "env.secret-log", key: "ACME_SECRET", source: { path: "apps/server/src/log.ts", line: 8 }, workspace: wsId("@acme/server"), data: { callee: "console.log" } },
      ],
    });
    expect(findings.some((finding) => finding.check === "security/insecure-browser-window")).toBe(true);
    expect(findings.some((finding) => finding.check === "security/secret-in-log" && finding.entity === secret.id)).toBe(true);
    expect(JSON.stringify(findings)).not.toContain("super-secret-value");
  });

  it("reports secrets read only in client-only runtimes, never in server, edge, or mixed workspaces", () => {
    const base = synthesisSnapshot();
    const extra = [
      workspace("@acme/worker", "apps/worker", "app", ["edge"]),
      workspace("@acme/site", "apps/site", "app", ["browser", "edge"]),
      workspace("@acme/ssr", "apps/ssr", "app", ["browser", "node"]),
      workspace("@acme/bun-api", "apps/bun-api", "app", ["bun"]),
      workspace("@acme/deno-api", "apps/deno-api", "app", ["deno"]),
      workspace("@acme/desktop", "apps/desktop", "app", ["electron-main", "electron-preload"]),
      workspace("@acme/mobile", "apps/mobile", "app", ["react-native"]),
    ];
    const env = (name: string, readers: string[]): RefEntity =>
      ({ id: makeEntityId("env-var", name), kind: "env-var", name, source: { path: "apps/env.ts", line: 1 }, secret: true, attributes: { readWorkspaces: JSON.stringify(readers.map(wsId).sort()) } }) as RefEntity;
    const snapshot: Snapshot = {
      ...base,
      workspaces: [...base.workspaces, ...extra].sort((a, b) => (a.id < b.id ? -1 : 1)),
      entities: [
        ...base.entities,
        env("ACME_WORKER_SECRET", ["@acme/worker", "@acme/bun-api", "@acme/deno-api", "@acme/desktop"]),
        env("ACME_SITE_TOKEN", ["@acme/site", "@acme/ssr"]),
        env("ACME_WEB_TOKEN", ["@acme/web"]),
        env("ACME_MOBILE_API_KEY", ["@acme/mobile", "@acme/worker"]),
        // Ordinary settings keep the check under its per-check noise budget.
        ...["ACME_HOST", "ACME_LOG_LEVEL", "ACME_REGION", "ACME_TIMEOUT", "ACME_FEATURE_FLAGS"].map((name) => ({ ...env(name, ["@acme/web"]), secret: false }) as RefEntity),
      ].sort((a, b) => (a.id < b.id ? -1 : 1)),
    };
    const flagged = synthesizeFindings(snapshot).filter((finding) => finding.check === "security/secret-in-client-runtime");
    expect(flagged.map((finding) => finding.title).sort()).toEqual(["Secret `ACME_MOBILE_API_KEY` reaches a client runtime", "Secret `ACME_WEB_TOKEN` reaches a client runtime"]);
    expect(flagged.find((finding) => finding.title.includes("ACME_MOBILE_API_KEY"))?.evidence.map((item) => item.text)).toEqual(["read in client workspace @acme/mobile"]);
  });

  it("reports duplicate HTTP routes only when one source file registers the same method and path twice", () => {
    const base = synthesisSnapshot();
    const route = (path: string, file: string, line: number, definitions: Array<[string, number]> = []): RefEntity =>
      ({
        id: makeEntityId("http-route", "GET", path),
        kind: "http-route",
        name: `GET ${path}`,
        method: "GET",
        path,
        source: { path: file, line },
        workspace: wsId("@acme/contracts"),
        attributes: definitions.length > 1 ? { framework: "effect-httpapi", routeDefinitions: definitions.length, definitionSources: JSON.stringify(definitions.map(([p, l]) => ({ path: p, line: l }))) } : { framework: "effect-httpapi" },
      }) as RefEntity;
    const snapshot: Snapshot = {
      ...base,
      entities: [
        ...base.entities,
        // Two server contracts in separate files share a well-known path: not a duplicate.
        route("/.well-known/oauth-protected-resource", "packages/contracts/src/apiA.ts", 4, [["packages/contracts/src/apiA.ts", 4], ["packages/contracts/src/apiB.ts", 9]]),
        // The same router file registers one path twice: a real duplicate.
        route("/health", "apps/server/src/routes.ts", 3, [["apps/server/src/routes.ts", 3], ["apps/server/src/routes.ts", 12]]),
        // Distinct entities whose paths normalize to the same route in one file are duplicates; across files they are not.
        route("/users", "apps/server/src/users.ts", 5),
        route("/users/", "apps/server/src/users.ts", 8),
        route("/teams", "apps/server/src/teams.ts", 5),
        route("/teams/", "apps/admin/src/teams.ts", 5),
        ...["/a", "/b", "/c", "/d", "/e", "/f", "/g", "/h", "/i", "/j", "/k", "/l"].map((path) => route(path, "apps/server/src/routes.ts", 20)),
      ].sort((a, b) => (a.id < b.id ? -1 : 1)),
    };
    const duplicates = synthesizeFindings(snapshot).filter((finding) => finding.check === "http/duplicate-route");
    expect(duplicates.map((finding) => finding.title).sort()).toEqual([
      "HTTP route `GET /health` is defined more than once",
      // Both spellings share one normalized key and location, so they collapse into one finding.
      "HTTP route `GET /users` is defined more than once",
    ]);
    expect(duplicates.find((finding) => finding.title.includes("/health"))?.why).toContain("2 times in apps/server/src/routes.ts");
  });

  it("demotes framework-public client tokens to hygiene but keeps real secrets and unprefixed tokens as defects", () => {
    const base = synthesisSnapshot();
    const env = (name: string, readers: string[] = []): RefEntity =>
      ({ id: makeEntityId("env-var", name), kind: "env-var", name, source: { path: "apps/web/src/env.ts", line: 1 }, secret: true, attributes: { readWorkspaces: JSON.stringify(readers.map(wsId).sort()) } }) as RefEntity;
    const tokens = ["VITE_ANALYTICS_TOKEN", "NEXT_PUBLIC_MAPBOX_TOKEN", "EXPO_PUBLIC_INGEST_TOKEN", "PUBLIC_POSTHOG_TOKEN", "REACT_APP_SENTRY_TOKEN"];
    const secrets = ["VITE_API_SECRET", "NEXT_PUBLIC_PRIVATE_KEY", "NEXT_PUBLIC_API_KEY", "VITE_SERVICE_ACCOUNT_TOKEN", "PUBLIC_SIGNING_KEY_TOKEN"];
    const snapshot: Snapshot = {
      ...base,
      entities: [
        ...base.entities,
        ...tokens.map((name) => env(name)),
        ...secrets.map((name) => env(name)),
        env("ACME_WEB_TOKEN", ["@acme/web"]),
        ...Array.from({ length: 50 }, (_, i) => ({ ...env(`ACME_SETTING_${String(i).padStart(2, "0")}`), secret: false }) as RefEntity),
      ].sort((a, b) => (a.id < b.id ? -1 : 1)),
    };
    const flagged = synthesizeFindings(snapshot).filter((finding) => finding.check === "security/secret-in-client-runtime");
    const tierOf = (name: string) => flagged.find((finding) => finding.title.includes(`\`${name}\``))?.tier;
    for (const name of tokens) expect([name, tierOf(name)]).toEqual([name, "hygiene"]);
    for (const name of [...secrets, "ACME_WEB_TOKEN"]) expect([name, tierOf(name)]).toEqual([name, "defect"]);
    expect(flagged.find((finding) => finding.tier === "hygiene")?.severity).toBe("info");
  });

  it("suppresses configured findings and enriches hotspot history", () => {
    const snapshot = synthesisSnapshot();
    snapshot.insights = {
      window: { commits: 1, fixes: 1, reverts: 0 },
      hotspots: { files: [{ id: "apps/desktop/src/ipc.ts", totalCommits: 3, fixCount: 2, revertCount: 0, followUpFixes: 0, fixDensity: 0.667, samples: [] }], workspaces: [], entities: [] },
      coChanges: [],
      orphans: [],
      layerViolations: [],
      readingOrder: [],
    };
    const finding = synthesizeFindings(snapshot).find((item) => item.check === "ipc/invoke-without-handler");
    expect(finding?.history).toEqual({ hotspot: true, fixes: 2 });
    expect(synthesizeFindings(snapshot, { ignore: [{ check: "ipc/invoke-without-handler", path: "apps/desktop/**", reason: "migration" }] }).some((item) => item.check === "ipc/invoke-without-handler")).toBe(false);
  });
});

describe("snapshot validation of findings", () => {
  it("accepts valid findings and keeps snapshots without findings valid", () => {
    const snapshot = buildSnapshot();
    expect(validateSnapshot(snapshot).ok).toBe(true);
    const findings = synthesizeFindings(snapshot);
    snapshot.findings = findings;
    snapshot.contentHash = computeSnapshotContentHash(snapshot);
    const result = validateSnapshot(snapshot);
    expect(result.errors ?? []).toEqual([]);
  });

  it("rejects malformed findings, unknown keys, dangling references, and tier/severity mismatches", () => {
    const snapshot = buildSnapshot();
    const finding = synthesizeFindings(buildSnapshot())[0] ?? {
      id: "test/check/0123456789ab",
      check: "test/check",
      tier: "defect" as const,
      basis: "proven" as const,
      severity: "error" as const,
      title: "Title",
      why: "Why",
      fix: "Fix",
      location: { path: "apps/server/src/http.ts", line: 1 },
      evidence: [],
    };
    snapshot.findings = [{ ...finding, severity: "info" }];
    const result = validateSnapshot(snapshot, { verifyHash: false });
    const paths = result.ok ? [] : result.errors.map((error) => `${error.code} ${error.path}`);
    expect(paths).toContain("invalid-value $.findings[0].severity");

    snapshot.findings = [{ ...(finding as Finding), workspace: "workspace:missing" }];
    const dangling = validateSnapshot(snapshot, { verifyHash: false });
    expect(dangling.ok ? [] : dangling.errors.map((error) => `${error.code} ${error.path}`)).toContain("dangling-reference $.findings[0].workspace");

    snapshot.findings = [{ ...(finding as Finding), extra: true } as never];
    const unknown = validateSnapshot(snapshot, { verifyHash: false });
    expect(unknown.ok ? [] : unknown.errors.map((error) => `${error.code} ${error.path}`)).toContain("unknown-key $.findings[0].extra");
  });

  it("deduplicates candidates with identical finding IDs in applyFindingGates", () => {
    const dup: FindingCandidate = {
      id: "db/query-unknown-table/same",
      check: "db/query-unknown-table",
      tier: "defect",
      basis: "proven",
      severity: "error",
      title: "Query references unknown table",
      why: "Table is missing from migrations.",
      fix: "Add a migration or fix the table name.",
      location: { path: "apps/server/src/db.ts", line: 12 },
      evidence: [],
    };
    const gated = applyFindingGates([dup, { ...dup }], {});
    expect(gated).toHaveLength(1);
    expect(gated[0]?.id).toBe(dup.id);
  });
});
