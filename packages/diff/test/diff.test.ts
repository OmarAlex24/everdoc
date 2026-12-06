import { canonicalStringify, makeEntityId, type GitRangeCommit, type RefEntity, type SnapshotDiff } from "@everdoc/ir";
import { describe, expect, it } from "vitest";
import { changedEntityPaths, diffSnapshots } from "../src/index.js";
import { cli, doc, env, lit, makeSnapshot, num, obj, ref, rpc, schema, str, ws } from "./helpers.js";

const change = (diff: SnapshotDiff, id: string) => diff.entities.find((item) => item.id === id);
const diffOf = (before: RefEntity[], after: RefEntity[]) => diffSnapshots(makeSnapshot({ entities: before }), makeSnapshot({ entities: after, channel: "nightly", commit: "b".repeat(40) }));

describe("entity matching", () => {
  it("reports added, removed, and modified entities", () => {
    const diff = diffOf([env("OLD"), env("KEEP")], [env("KEEP", true), env("NEW")]);
    expect(change(diff, "env-var:OLD")).toMatchObject({ op: "removed", severity: "breaking", breaking: true });
    expect(change(diff, "env-var:NEW")).toMatchObject({ op: "added", severity: "notable" });
    expect(change(diff, "env-var:KEEP")).toMatchObject({ op: "modified", severity: "breaking", reasons: ["env var became required"] });
    expect(diff.summary.entities).toEqual({ added: 1, removed: 1, modified: 1, renamed: 0, moved: 0 });
    expect(diff.identical).toBe(false);
  });

  it("flags a newly added required env var as breaking", () => {
    const diff = diffOf([], [env("DATABASE_URL", true)]);
    expect(change(diff, "env-var:DATABASE_URL")).toMatchObject({ op: "added", severity: "breaking", reasons: ["required env var added"] });
  });

  it("detects renames: same owner, kind, and structural shape", () => {
    const shape = obj([["threadId", str], ["title", str, true]]);
    const diff = diffOf([rpc("thread.create", shape)], [rpc("thread.new", shape)]);
    expect(diff.entities).toHaveLength(1);
    expect(diff.entities[0]).toMatchObject({ id: "rpc:thread.new", op: "renamed", renamedFrom: "rpc:thread.create", previousId: "rpc:thread.create", severity: "breaking" });
  });

  it("does not pair entities with trivial signatures as renames", () => {
    const diff = diffOf([env("A_ONE")], [env("B_TWO")]);
    expect(diff.entities.map((item) => item.op).sort()).toEqual(["added", "removed"]);
  });

  it("detects moves: same name and kind in another workspace", () => {
    const before = schema("Thread", obj([["id", str]]), "@acme/core", "packages/core/src/thread.ts");
    const after = { ...schema("Thread", obj([["id", str]]), "@acme/contracts"), id: makeEntityId("schema", "Thread", "contracts") };
    const diff = diffOf([before], [after]);
    expect(diff.entities[0]).toMatchObject({ op: "moved", movedFrom: ws("@acme/core"), owner: ws("@acme/contracts"), previousId: "schema:Thread", severity: "notable" });
    expect(diff.entities[0]?.reasons[0]).toBe("moved from `@acme/core` to `@acme/contracts`");
  });
});

describe("severity rules", () => {
  it("inputs are contravariant: new required field breaks, new optional field is notable", () => {
    const diff = diffOf(
      [rpc("a.required", obj([["id", str]])), rpc("a.optional", obj([["id", str]])), rpc("a.narrow", obj([["mode", str]]))],
      [rpc("a.required", obj([["id", str], ["projectId", str]])), rpc("a.optional", obj([["id", str], ["note", str, true]])), rpc("a.narrow", obj([["mode", lit("fast")]]))],
    );
    expect(change(diff, "rpc:a.required")).toMatchObject({ severity: "breaking", fieldChanges: [{ path: "input.projectId", op: "added", breaking: true, reason: "input gained required field `projectId`" }] });
    expect(change(diff, "rpc:a.optional")).toMatchObject({ severity: "notable", fieldChanges: [{ path: "input.note", op: "added", breaking: false }] });
    expect(change(diff, "rpc:a.narrow")?.fieldChanges[0]).toMatchObject({ path: "input.mode", op: "changed", severity: "breaking", reason: "input type narrowed", before: "string", after: '"fast"' });
  });

  it("outputs are covariant: losing a field breaks, a new union member is notable", () => {
    const status = (members: string[]) => ({ kind: "union", members: members.map(lit) }) as const;
    const diff = diffOf(
      [rpc("b.lose", undefined, obj([["id", str], ["name", str]])), rpc("b.union", undefined, status(["idle", "running"])), rpc("b.gain", undefined, obj([["id", str]]))],
      [rpc("b.lose", undefined, obj([["id", str]])), rpc("b.union", undefined, status(["idle", "running", "paused"])), rpc("b.gain", undefined, obj([["id", str], ["extra", num]]))],
    );
    expect(change(diff, "rpc:b.lose")).toMatchObject({ severity: "breaking", reasons: ["output lost required field `name`"] });
    expect(change(diff, "rpc:b.union")).toMatchObject({ severity: "notable", fieldChanges: [{ path: 'output<"paused">', op: "added", reason: 'output union gained member "paused"' }] });
    expect(change(diff, "rpc:b.gain")?.severity).toBe("notable");
  });

  it("resolves refs so a schema change surfaces on every RPC using it", () => {
    const before = [schema("CreateInput", obj([["title", str]])), rpc("thread.create", ref("CreateInput"))];
    const after = [schema("CreateInput", obj([["title", str], ["projectId", str]])), rpc("thread.create", ref("CreateInput"))];
    const diff = diffOf(before, after);
    expect(change(diff, "rpc:thread.create")).toMatchObject({ op: "modified", severity: "breaking", fieldChanges: [{ path: "input.projectId", reason: "input gained required field `projectId`" }] });
    // Standalone schemas have no known direction: at most notable.
    expect(change(diff, "schema:CreateInput")?.severity).toBe("notable");
    expect(changedEntityPaths(makeSnapshot({ entities: before }), makeSnapshot({ entities: after }))).toEqual(["packages/contracts/src/rpc.ts", "packages/contracts/src/schemas.ts"]);
  });

  it("CLI: removed/renamed commands and flags break, new ones are notable", () => {
    const diff = diffOf(
      [cli(["acme", "serve"], [{ name: "port" }, { name: "verbose" }]), cli(["acme", "legacy"])],
      [cli(["acme", "serve"], [{ name: "port" }, { name: "host" }, { name: "token", required: true }]), cli(["acme", "migrate"])],
    );
    const serve = change(diff, "cli-command:acme:serve");
    expect(serve?.severity).toBe("breaking");
    expect(serve?.fieldChanges.map((field) => [field.path, field.op, field.severity])).toEqual([
      ["flags.token", "added", "breaking"],
      ["flags.verbose", "removed", "breaking"],
      ["flags.host", "added", "notable"],
    ]);
    expect(change(diff, "cli-command:acme:legacy")).toMatchObject({ op: "removed", severity: "breaking" });
    expect(change(diff, "cli-command:acme:migrate")).toMatchObject({ op: "added", severity: "notable" });
  });

  it("env defaults changing is notable; internal entities are capped at patch", () => {
    const testEnv: RefEntity = { ...env("MOCK_MODE"), source: { path: "apps/server/test/fixtures/mock.ts", line: 1 } };
    const diff = diffOf([{ ...env("PORT"), default: "3000" } as RefEntity, testEnv], [{ ...env("PORT"), default: "8080" } as RefEntity]);
    expect(change(diff, "env-var:PORT")).toMatchObject({ severity: "notable", fieldChanges: [{ path: "default", before: "3000", after: "8080" }] });
    expect(change(diff, "env-var:MOCK_MODE")).toMatchObject({ op: "removed", severity: "patch" });
  });
});

describe("graph and docs", () => {
  it("reports node/edge changes and upward layer violations on the workspaces view", () => {
    const base = makeSnapshot({ imports: [["@acme/server", "@acme/core"]] });
    const head = makeSnapshot({ imports: [["@acme/server", "@acme/core"], ["@acme/core", "@acme/server"]], channel: "nightly" });
    const diff = diffSnapshots(base, head);
    expect(diff.graph.edgesAdded).toEqual(["edge:workspace%3A@acme/core:imports:workspace%3A@acme/server"]);
    expect(diff.graph.layerViolations).toEqual([
      { edge: "edge:workspace%3A@acme/core:imports:workspace%3A@acme/server", from: ws("@acme/core"), to: ws("@acme/server"), fromRole: "library", toRole: "app", status: "introduced" },
    ]);
    expect(diff.summary.graph.layerViolationsIntroduced).toBe(1);
    const resolved = diffSnapshots(head, base);
    expect(resolved.graph.layerViolations[0]?.status).toBe("resolved");
  });

  it("reports docs that became stale and docs that were fixed", () => {
    const base = makeSnapshot({ docs: [doc("docs/a.md", "fresh"), doc("docs/b.md", "stale"), doc("docs/c.md", "fresh")] });
    const head = makeSnapshot({ docs: [doc("docs/a.md", "broken"), doc("docs/b.md", "fresh"), doc("docs/c.md", "fresh"), doc("docs/d.md", "fresh")] });
    const diff = diffSnapshots(base, head);
    expect(diff.docs.becameStale).toEqual([{ id: "doc:docs/a.md", path: "docs/a.md", title: "docs/a.md", before: "fresh", after: "broken", drift: [{ kind: "stale-mention", severity: "info", message: "docs/a.md is stale" }] }]);
    expect(diff.docs.fixed.map((item) => item.path)).toEqual(["docs/b.md"]);
    expect(diff.docs.added).toEqual(["doc:docs/d.md"]);
  });
});

describe("evidence and release notes", () => {
  const commits: GitRangeCommit[] = [
    { sha: "c3".padEnd(40, "0"), subject: "fix(server): handle empty titles (#12)", date: "2026-01-03T00:00:00Z", type: "fix", scope: "server", subsystem: "server", pr: 12, files: ["apps/server/src/handler.ts"] },
    {
      sha: "c2".padEnd(40, "0"),
      subject: "feat(contracts): require projectId when creating threads (#11)",
      date: "2026-01-02T00:00:00Z",
      type: "feat",
      scope: "contracts",
      subsystem: "contracts",
      pr: 11,
      files: ["packages/contracts/src/schemas.ts"],
      changes: { "packages/contracts/src/schemas.ts": "  projectId: Schema.String,\n" },
    },
    { sha: "c1".padEnd(40, "0"), subject: "feat(server): faster startup", date: "2026-01-01T00:00:00Z", type: "perf", scope: "server", subsystem: "server", files: ["apps/server/src/main.ts"] },
  ];
  const before = [schema("CreateInput", obj([["title", str]])), rpc("thread.create", ref("CreateInput"))];
  const after = [schema("CreateInput", obj([["title", str], ["projectId", str]])), rpc("thread.create", ref("CreateInput")), rpc("thread.archive", obj([["threadId", str]]))];

  it("attaches commits touching an entity's files as evidence and deduplicates them from notes", () => {
    const diff = diffOf(before, after);
    const withCommits = diffSnapshots(makeSnapshot({ entities: before }), makeSnapshot({ entities: after }), { commits });
    expect(diff.commits.source).toBe("none");
    const create = change(withCommits, "rpc:thread.create");
    expect(create?.evidence).toEqual([{ sha: "c2".padEnd(40, "0"), subject: "feat(contracts): require projectId when creating threads (#11)", pr: 11, match: "symbol" }]);
    expect(create?.subsystem).toBe("contracts");
    expect(withCommits.commits).toEqual({ source: "git", base: "a".repeat(40), head: "a".repeat(40), total: 3, cited: 1 });

    const contracts = withCommits.notes.find((note) => note.subsystem === "contracts");
    expect(contracts?.sections.map((section) => section.kind)).toEqual(["breaking", "api"]);
    expect(contracts?.sections[0]?.items[0]).toMatchObject({ text: "RPC `thread.create`: input gained required field `projectId`", commits: ["c2".padEnd(40, "0")], prs: [11], severity: "breaking" });
    // The feat commit is cited as evidence, so it is not repeated under Features.
    expect(withCommits.notes.flatMap((note) => note.sections).some((section) => section.kind === "features")).toBe(false);
    const server = withCommits.notes.find((note) => note.subsystem === "server");
    expect(server?.sections.map((section) => [section.title, section.items.map((item) => item.text)])).toEqual([
      ["Fixes", ["fix(server): handle empty titles (#12)"]],
      ["Performance", ["feat(server): faster startup"]],
    ]);
    expect(server?.headline).toBe("1 fix · 1 perf");
    expect(withCommits.headline).toBe("+1 RPC · 1 breaking · 1 feature · 1 fix · 1 perf");
  });

  it("is deterministic and serializes canonically", () => {
    const run = () => canonicalStringify(diffSnapshots(makeSnapshot({ entities: before }), makeSnapshot({ entities: [...after].reverse() }), { commits }), { indent: 2 });
    const first = run();
    expect(run()).toBe(first);
    expect(JSON.parse(first).schemaVersion).toBe(1);
  });

  it("identical snapshots produce an empty diff", () => {
    const snapshot = makeSnapshot({ entities: after });
    const diff = diffSnapshots(snapshot, snapshot);
    expect(diff.identical).toBe(true);
    expect(diff.entities).toEqual([]);
    expect(diff.headline).toBe("No structural changes");
  });
});

describe("findings diff", () => {
  it("diffs findings by stable id into introduced, resolved, and persisting", () => {
    const finding = (id: string) => ({
      id: `ipc/missing/${id}`,
      check: "ipc/missing",
      tier: "defect" as const,
      basis: "proven" as const,
      severity: "error" as const,
      title: id,
      why: "why",
      fix: "fix",
      location: { path: "apps/desktop/src/preload.ts", line: 1 },
      evidence: [],
    });
    const base = makeSnapshot({});
    const head = makeSnapshot({ channel: "nightly", commit: "b".repeat(40) });
    base.findings = [finding("aaaaaaaaaaaa"), finding("bbbbbbbbbbbb")];
    head.findings = [finding("bbbbbbbbbbbb"), finding("cccccccccccc")];
    const diff = diffSnapshots(base, head);
    expect(diff.findings?.introduced.map((item) => item.id)).toEqual(["ipc/missing/cccccccccccc"]);
    expect(diff.findings?.resolved.map((item) => item.id)).toEqual(["ipc/missing/aaaaaaaaaaaa"]);
    expect(diff.findings?.persisting.map((item) => item.id)).toEqual(["ipc/missing/bbbbbbbbbbbb"]);
    expect(diff.summary.findingsIntroduced).toBe(1);
  });
});
