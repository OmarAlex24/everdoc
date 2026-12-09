import { describe, expect, it } from "vitest";
import {
  REF_ENTITY_KINDS,
  SnapshotValidationError,
  assertValidSnapshot,
  computeSnapshotContentHash,
  formatFlagDefault,
  resolveFeatureFlags,
  validateSnapshot,
  type Snapshot,
} from "../src/index.js";
import { buildSnapshot, entities } from "./fixture.js";

/** Mutates a clone of the fixture, re-hashes it, and validates. */
// Tests write intentionally invalid data, hence `any`.
function validateMutated(mutate: (s: any) => void, rehash = true) {
  const snapshot: Snapshot = structuredClone(buildSnapshot());
  mutate(snapshot);
  if (rehash) snapshot.contentHash = computeSnapshotContentHash(snapshot);
  return validateSnapshot(snapshot);
}

function errorsOf(result: ReturnType<typeof validateSnapshot>) {
  return result.ok ? [] : result.errors.map(({ path, code }) => `${code} ${path}`);
}

describe("validateSnapshot", () => {
  it("accepts a fully populated snapshot covering every entity kind", () => {
    expect(new Set(entities.map((entity) => entity.kind))).toEqual(new Set(REF_ENTITY_KINDS));
    const result = validateSnapshot(buildSnapshot());
    expect(errorsOf(result)).toEqual([]);
    expect(result.ok).toBe(true);
  });

  it("survives a JSON round trip", () => {
    const parsed: unknown = JSON.parse(JSON.stringify(buildSnapshot()));
    expect(validateSnapshot(parsed).ok).toBe(true);
  });

  it("accepts a minimal snapshot without optional fields", () => {
    const result = validateMutated((s) => {
      delete s.history;
      s.workspaces = [];
      s.graph = { nodes: [], edges: [], views: [] };
      s.flows = [];
      s.entities = [];
      s.docs = [];
      s.diagnostics = [];
    });
    expect(errorsOf(result)).toEqual([]);
  });

  it.each<[string, unknown]>([
    ["null", null],
    ["array", []],
    ["string", "snapshot"],
  ])("rejects a non-object root (%s)", (_name, data) => {
    const result = validateSnapshot(data);
    expect(errorsOf(result)).toEqual(["invalid-type $"]);
  });

  it("reports structural errors with precise paths", () => {
    const result = validateMutated((s) => {
      s.schemaVersion = 2;
      delete s.meta.commit;
      s.meta.generatedAt = "yesterday";
      s.workspaces[0].role = "wizard";
      s.workspaces[0].extra = true;
      s.entities[2].input = { kind: "object", fields: [{ name: "", type: { kind: "primitive", name: "str" } }] };
      s.entities[0].source = { path: "/abs/path.ts", line: 0 };
      s.entities[0].attributes = { nested: { no: true } };
      s.graph.edges[0].weight = Number.NaN;
    }, false);
    expect(errorsOf(result)).toEqual(
      expect.arrayContaining([
        "invalid-value $.schemaVersion",
        "required $.meta.commit",
        "invalid-value $.meta.generatedAt",
        "invalid-value $.workspaces[0].role",
        "unknown-key $.workspaces[0].extra",
        "invalid-value $.entities[2].input.fields[0].name",
        "invalid-value $.entities[2].input.fields[0].type.name",
        "invalid-value $.entities[0].source.path",
        "invalid-value $.entities[0].source.line",
        "invalid-type $.entities[0].attributes.nested",
        "invalid-type $.graph.edges[0].weight",
      ]),
    );
  });

  it("rejects unknown entity kinds and kind-specific key mismatches", () => {
    const result = validateMutated((s) => {
      s.entities[0].kind = "widget";
      s.entities[1].channel = "not-an-env-var-key";
    });
    expect(errorsOf(result)).toEqual(["invalid-value $.entities[0].kind", "unknown-key $.entities[1].channel"]);
  });

  it("checks source ranges", () => {
    const result = validateMutated((s) => {
      s.entities[0].source = { path: "a.ts", line: 10, endLine: 5 };
      s.entities[1].source = { path: "a.ts", endLine: 5 };
    });
    expect(errorsOf(result)).toEqual(["invalid-value $.entities[0].source.endLine", "invalid-value $.entities[1].source.endLine"]);
  });


  it("accepts feature flags and feature references", () => {
    const result = validateMutated((s) => {
      s.featureFlags = [{
        id: "feature-flag:workflowsEnabled",
        key: "workflowsEnabled",
        kind: "setting",
        maturity: "beta",
        defaultValue: false,
        source: { path: "packages/contracts/src/settings.ts", line: 3 },
        workspace: s.workspaces[0].id,
        gates: [{ path: "apps/server/src/workflows/handler.ts", line: 9 }],
      }];
      s.features = [{
        id: "feature:workflow",
        slug: "workflow",
        title: "Workflow",
        seeds: [],
        workspaces: [],
        modules: [],
        entities: [],
        flows: [],
        flags: ["feature-flag:workflowsEnabled"],
      }];
    });
    expect(errorsOf(result)).toEqual([]);
  });



  it("accepts feature tiers, feature-flag seeds, and resolved visual references", () => {
    const result = validateMutated((s) => {
      s.visualFlows = [{
        id: "product-tour",
        title: "Product tour",
        source: "capture",
        steps: [{ id: "workflows", title: "Workflows", route: "/workflows", images: {} }],
      }];
      s.features = [{
        id: "feature:workflow",
        slug: "workflow",
        title: "Workflows",
        seeds: [{ kind: "feature-flag", value: "workflowsEnabled" }],
        workspaces: [],
        modules: [],
        entities: [],
        flows: [],
        tier: "product",
        visuals: [{ flowId: "product-tour", stepId: "workflows", title: "Workflows", route: "/workflows" }],
      }];
    });
    expect(errorsOf(result)).toEqual([]);
  });

  it("rejects invalid tiers and dangling visual references", () => {
    const result = validateMutated((s) => {
      s.visualFlows = [{
        id: "product-tour",
        title: "Product tour",
        source: "capture",
        steps: [{ id: "workflows", title: "Workflows", route: "/workflows", images: {} }],
      }];
      s.features = [{
        id: "feature:workflow",
        slug: "workflow",
        title: "Workflows",
        seeds: [],
        workspaces: [],
        modules: [],
        entities: [],
        flows: [],
        tier: "product",
        visuals: [
          { flowId: "missing", stepId: "workflows", title: "Workflows" },
          { flowId: "product-tour", stepId: "missing", title: "Missing" },
        ],
      }];
    });
    expect(errorsOf(result)).toEqual(expect.arrayContaining([
      "dangling-reference $.features[0].visuals[0].flowId",
      "dangling-reference $.features[0].visuals[1].stepId",
    ]));
  });



  it("rejects duplicate, unmatched, orphaned, and excessive visual references", () => {
    const result = validateMutated((s) => {
      s.visualFlows = [{ id: "tour", title: "Tour", source: "capture", steps: [{ id: "one", title: "One", route: "/one", images: {} }] }];
      const visual = { flowId: "tour", stepId: "one", title: "Wrong", route: "/wrong" };
      s.features = [{ id: "feature:workflow", slug: "workflow", title: "Workflows", seeds: [], workspaces: [], modules: [], entities: [], flows: [], visuals: [visual, visual, { ...visual, stepId: "two", title: "Two" }, { flowId: "tour", stepId: "one", title: "One" }, { flowId: "tour", stepId: "one", title: "One" }] }];
    });
    expect(errorsOf(result)).toEqual(expect.arrayContaining([
      "invalid-value $.features[0].visuals",
      "duplicate-id $.features[0].visuals[1]",
      "invalid-value $.features[0].visuals[0].title",
      "invalid-value $.features[0].visuals[0].route",
      "dangling-reference $.features[0].visuals[2].stepId",
    ]));
    const absent = validateMutated((s) => {
      delete s.visualFlows;
      s.features = [{ id: "feature:workflow", slug: "workflow", title: "Workflows", seeds: [], workspaces: [], modules: [], entities: [], flows: [], visuals: [{ flowId: "tour", stepId: "one", title: "One" }] }];
    });
    expect(errorsOf(absent)).toContain("dangling-reference $.features[0].visuals");
  });

  it("rejects invalid feature tiers", () => {
    const result = validateMutated((s) => {
      s.features = [{ id: "feature:workflow", slug: "workflow", title: "Workflows", seeds: [], workspaces: [], modules: [], entities: [], flows: [], tier: "customer" }];
    });
    expect(errorsOf(result)).toEqual(["invalid-value $.features[0].tier"]);
  });

  it("resolves feature flags deterministically and formats literal defaults centrally", () => {
    const base = buildSnapshot();
    const beta = { id: "feature-flag:zeta", key: "zeta", kind: "setting" as const, defaultValue: "dark", source: { path: "src/settings.ts", line: 2 } };
    const alpha = { id: "feature-flag:alpha", key: "alpha", kind: "env" as const, defaultValue: false, source: { path: "src/config.ts", line: 3 } };
    base.featureFlags = [beta, alpha];
    const feature = { id: "feature:workflow", slug: "workflow", title: "Workflow", seeds: [], workspaces: [], modules: [], entities: [], flows: [], flags: [beta.id, alpha.id, beta.id] };
    expect(resolveFeatureFlags(base, feature).map((flag) => flag.id)).toEqual([alpha.id, beta.id]);
    expect(formatFlagDefault("dark")).toBe("\"dark\"");
    expect(formatFlagDefault(false)).toBe("false");
    expect(formatFlagDefault(42)).toBe("42");
  });

  it("rejects malformed feature flags and dangling feature flag references", () => {
    const result = validateMutated((s) => {
      s.featureFlags = [{
        id: "feature-flag:otherKey",
        key: "workflowsEnabled",
        kind: "setting",
        source: { path: "src/settings.ts", line: 3 },
        workspace: "workspace:missing",
      }];
      s.features = [{
        id: "feature:workflow",
        slug: "workflow",
        title: "Workflow",
        seeds: [],
        workspaces: [],
        modules: [],
        entities: [],
        flows: [],
        flags: ["feature-flag:missing"],
      }];
    });
    expect(errorsOf(result)).toEqual(expect.arrayContaining([
      "invalid-value $.featureFlags[0].id",
      "dangling-reference $.featureFlags[0].workspace",
      "dangling-reference $.features[0].flags[0]",
    ]));
  });

  it("detects duplicate IDs", () => {
    const result = validateMutated((s) => {
      s.entities.push(structuredClone(s.entities[0]));
      s.flows[0].steps.push(structuredClone(s.flows[0].steps[0]));
    });
    expect(errorsOf(result)).toEqual([`duplicate-id $.entities[${entities.length}].id`, "duplicate-id $.flows[0].steps[1].id"]);
  });

  it("detects dangling references", () => {
    const result = validateMutated((s) => {
      s.workspaces[0].dependencies.push("workspace:ghost");
      s.graph.edges[0].to = "module:ghost";
      s.graph.edges[0].via = "rpc:ghost";
      s.graph.edges[0].entities = [s.entities[0].id, "rpc:ghost"];
      s.graph.views[0].edges.push("edge:ghost");
      s.graph.views[0].layout[0].parent = "module:ghost";
      s.flows[0].steps[0].from = "module:ghost";
      s.entities[0].workspace = "workspace:ghost";
      s.docs[0].mentions[0].entity = "env-var:GHOST";
    });
    expect(errorsOf(result)).toEqual([
      "dangling-reference $.workspaces[0].dependencies[1]",
      "dangling-reference $.graph.edges[0].to",
      "dangling-reference $.graph.edges[0].via",
      "dangling-reference $.graph.edges[0].entities[1]",
      "dangling-reference $.graph.views[0].edges[1]",
      "dangling-reference $.graph.views[0].layout[0].parent",
      "dangling-reference $.flows[0].steps[0].from",
      "dangling-reference $.entities[0].workspace",
      "dangling-reference $.docs[0].mentions[0].entity",
    ]);
  });


  it("accepts and validates state machines, features, commit attribution, and changelog", () => {
    const result = validateMutated((s) => {
      const machine = {
        id: "state-machine:thread:packages%2Fcontracts%2Fsrc%2Fmachine.ts",
        name: "thread",
        source: { path: "packages/contracts/src/machine.ts", line: 2 },
        workspace: s.workspaces[1].id,
        states: ["draft", "open"],
        initialStates: ["draft"],
        transitions: [{ from: "draft", to: "open", event: "publish", source: { path: "packages/contracts/src/machine.ts", line: 4 } }],
        unreachableStates: [],
      };
      const feature = {
        id: "feature:threads",
        slug: "threads",
        title: "Threads",
        summary: "2 workspaces · 3 entities",
        seeds: [{ kind: "rpc-namespace", value: "thread", source: { path: "packages/contracts/src/rpc.ts", line: 20 } }],
        workspaces: [s.workspaces[0].id, s.workspaces[1].id],
        modules: [s.graph.nodes[0].id, s.graph.nodes[1].id],
        entities: [s.entities[2].id, s.entities[3].id],
        flows: [s.flows[0].id],
        tables: ["schema:threads_table"],
        stateMachines: [machine.id],
        docs: [s.docs[0].id],
        recentCommits: [s.history.commits[0]],
        lastChangedAt: "2026-11-01T12:00:00Z",
        score: 42,
      };
      const item = { sha: "0123456", subject: "feat(server): add threads", date: "2026-11-01T12:00:00Z", pr: 42, type: "feat", entities: [s.entities[2].id] };
      s.entities.push({ id: "schema:threads_table" as never, kind: "schema", name: "threads_table", source: { path: "apps/server/src/db.ts", line: 1 }, shape: { kind: "object", fields: [] }, shapeHash: "0".repeat(32), tags: ["db-table"] } as never);
      s.stateMachines = [machine];
      s.features = [feature];
      s.history.commits[0].features = [feature.id];
      s.history.changelog = [{
        id: "release:v1.0.0",
        kind: "release",
        label: "v1.0.0",
        date: "2026-11-01",
        tag: "v1.0.0",
        previousTag: "v0.9.0",
        url: "https://github.com/acme/acme/releases/tag/v1.0.0",
        groups: [{ featureId: feature.id, slug: feature.slug, title: feature.title, breaking: [], features: [item], fixes: [], other: [] }],
        platform: [],
        counts: { commits: 1, breaking: 0, features: 1, fixes: 0 },
      }];
    });
    expect(errorsOf(result)).toEqual([]);
  });

  it("detects dangling feature, state-machine, and changelog references", () => {
    const result = validateMutated((s) => {
      s.stateMachines = [{ id: "state-machine:x", name: "x", source: { path: "a.ts" }, workspace: "workspace:ghost", states: ["a"], initialStates: ["a"], transitions: [] }];
      s.features = [{ id: "feature:x", slug: "x", title: "X", seeds: [], workspaces: ["workspace:ghost"], modules: ["module:ghost"], entities: ["rpc:ghost"], flows: ["flow:ghost"], stateMachines: ["state-machine:ghost"], docs: ["doc:ghost"] }];
      s.history.commits[0].features = ["feature:ghost"];
      s.history.changelog = [{ id: "window:x", kind: "window", label: "x", date: "2026-11-01", groups: [{ featureId: "feature:ghost", slug: "x", title: "X", breaking: [], features: [], fixes: [], other: [] }], counts: { commits: 0, breaking: 0, features: 0, fixes: 0 } }];
    });
    expect(errorsOf(result)).toEqual(expect.arrayContaining([
      "dangling-reference $.stateMachines[0].workspace",
      "dangling-reference $.features[0].workspaces[0]",
      "dangling-reference $.features[0].modules[0]",
      "dangling-reference $.features[0].entities[0]",
      "dangling-reference $.features[0].flows[0]",
      "dangling-reference $.features[0].stateMachines[0]",
      "dangling-reference $.features[0].docs[0]",
      "dangling-reference $.history.commits[0].features[0]",
      "dangling-reference $.history.changelog[0].groups[0].featureId",
    ]));
  });

  it("verifies the content hash unless disabled", () => {
    const snapshot = buildSnapshot();
    snapshot.workspaces[0]!.description = "edited after hashing";
    expect(errorsOf(validateSnapshot(snapshot))).toEqual(["hash-mismatch $.contentHash"]);
    expect(validateSnapshot(snapshot, { verifyHash: false }).ok).toBe(true);
  });

  it("assertValidSnapshot throws a typed error", () => {
    expect(() => assertValidSnapshot(buildSnapshot())).not.toThrow();
    try {
      assertValidSnapshot({ schemaVersion: 1 });
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(SnapshotValidationError);
      expect((error as SnapshotValidationError).errors.length).toBeGreaterThan(0);
      expect((error as Error).message).toMatch(/^Invalid snapshot \(\d+ errors\)/);
    }
  });
});

describe("feature, state-machine, and changelog validation", () => {
  const clone = () => {
    const snapshot = buildSnapshot();
    return snapshot;
  };
  const errorsOf = (snapshot: Snapshot): string[] => validateSnapshot(snapshot).errors.map((error) => `${error.path}: ${error.message}`);

  const validFeature = () => ({
    id: "feature:workflow",
    slug: "workflow",
    title: "Workflow",
    seeds: [],
    workspaces: [],
    modules: [],
    entities: [],
    flows: [],
  });

  it("rejects duplicate feature slugs and mismatched feature ids", () => {
    const snapshot = clone();
    snapshot.features = [validFeature(), { ...validFeature(), id: "feature:other" }];
    snapshot.contentHash = computeSnapshotContentHash(snapshot);
    const errors = errorsOf(snapshot);
    expect(errors.some((line) => line.includes("duplicate feature slug"))).toBe(true);
    expect(errors.some((line) => line.includes("feature id must be feature:workflow"))).toBe(true);
  });

  it("rejects non-table entities in feature.tables and dangling table refs", () => {
    const snapshot = clone();
    const rpcEntity = snapshot.entities.find((entity) => entity.kind === "rpc");
    const feature = { ...validFeature(), tables: [rpcEntity!.id, "schema:missing-table"] };
    snapshot.features = [feature as Snapshot["features"] extends readonly (infer T)[] | undefined ? T : never];
    snapshot.contentHash = computeSnapshotContentHash(snapshot);
    const errors = errorsOf(snapshot);
    expect(errors.some((line) => line.includes("not a database-table schema entity"))).toBe(true);
    expect(errors.some((line) => line.includes("tables[1]"))).toBe(true);
  });

  it("rejects dangling refs in recentCommits entities and features", () => {
    const snapshot = clone();
    const feature = { ...validFeature(), recentCommits: [{ sha: "z".repeat(40), subject: "x", date: "2026-01-01T00:00:00Z", entities: ["schema:nope"], features: ["feature:nope"] }] };
    snapshot.features = [feature as never];
    snapshot.contentHash = computeSnapshotContentHash(snapshot);
    const errors = errorsOf(snapshot);
    expect(errors.some((line) => line.includes("recentCommits[0].entities[0]"))).toBe(true);
    expect(errors.some((line) => line.includes("recentCommits[0].features[0]"))).toBe(true);
  });

  it("rejects state-machine transitions referencing undeclared states", () => {
    const snapshot = clone();
    snapshot.stateMachines = [{
      id: "sm:1",
      name: "Machine",
      states: ["idle", "running"],
      initialStates: ["idle", "ghost"],
      transitions: [{ from: "idle", to: "missing", event: "go", source: { path: "a.ts", line: 1 } }],
      source: { path: "a.ts", line: 1 },
    } as never];
    snapshot.contentHash = computeSnapshotContentHash(snapshot);
    const errors = errorsOf(snapshot);
    expect(errors.some((line) => line.includes('undeclared state "missing"'))).toBe(true);
    expect(errors.some((line) => line.includes('undeclared initial state "ghost"'))).toBe(true);
  });

  it("rejects changelog bucket counts that disagree with bucket items", () => {
    const snapshot = clone();
    const feature = validFeature();
    snapshot.features = [feature as never];
    snapshot.history = {
      commits: [],
      releases: [],
      changelog: [{
        id: "window:2026-W01",
        kind: "window",
        label: "2026-W01",
        date: "2026-01-05T00:00:00Z",
        groups: [{ featureId: feature.id, slug: "workflow", title: "Workflow", breaking: [], features: [{ sha: "a".repeat(40), subject: "feat", date: "2026-01-05T00:00:00Z", type: "feat" }], fixes: [], other: [] }],
        counts: { commits: 5, breaking: 0, features: 1, fixes: 0 },
      }],
    } as never;
    snapshot.contentHash = computeSnapshotContentHash(snapshot);
    const errors = errorsOf(snapshot);
    expect(errors.some((line) => line.includes("counts.commits"))).toBe(true);
  });

  it("rejects changelog item shas missing from history.commits and slug mismatches", () => {
    const snapshot = clone();
    const feature = validFeature();
    snapshot.features = [feature as never];
    snapshot.history = {
      commits: [{ sha: "a".repeat(40), subject: "real", date: "2026-01-05T00:00:00Z" }],
      releases: [],
      changelog: [{
        id: "window:2026-W01",
        kind: "window",
        label: "2026-W01",
        date: "2026-01-05T00:00:00Z",
        groups: [{ featureId: feature.id, slug: "wrong-slug", title: "Workflow", breaking: [], features: [{ sha: "f".repeat(40), subject: "ghost", date: "2026-01-05T00:00:00Z", type: "feat" }], fixes: [], other: [] }],
        counts: { commits: 1, breaking: 0, features: 1, fixes: 0 },
      }],
    } as never;
    snapshot.contentHash = computeSnapshotContentHash(snapshot);
    const errors = errorsOf(snapshot);
    expect(errors.some((line) => line.includes("not in history.commits"))).toBe(true);
    expect(errors.some((line) => line.includes("does not match feature slug"))).toBe(true);
  });

  it("accepts a consistent feature/changelog/state-machine snapshot", () => {
    const snapshot = clone();
    snapshot.entities.push({ id: "schema:valid_table" as never, kind: "schema", name: "valid_table", source: { path: "apps/server/src/db.ts", line: 1 }, shape: { kind: "object", fields: [] }, shapeHash: "0".repeat(32), tags: ["db-table"] } as never);
    const feature = { ...validFeature(), tables: ["schema:valid_table"] };
    snapshot.features = [feature as never];
    snapshot.contentHash = computeSnapshotContentHash(snapshot);
    expect(errorsOf(snapshot)).toEqual([]);
  });
});
