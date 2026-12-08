import { describe, expect, it } from "vitest";
import {
  REF_ENTITY_KINDS,
  SnapshotValidationError,
  assertValidSnapshot,
  computeSnapshotContentHash,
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
        tables: [s.entities[9].id],
        stateMachines: [machine.id],
        docs: [s.docs[0].id],
        recentCommits: [s.history.commits[0]],
        lastChangedAt: "2026-11-01T12:00:00Z",
        score: 42,
      };
      const item = { sha: "0123456", subject: "feat(server): add threads", date: "2026-11-01T12:00:00Z", pr: 42, type: "feat", entities: [s.entities[2].id] };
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
