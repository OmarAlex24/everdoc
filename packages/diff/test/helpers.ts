import { computeSnapshotContentHash, makeEdgeId, makeEntityId, type DocPage, type GraphEdge, type GraphNode, type RefEntity, type Role, type Snapshot, type TypeShape, type Workspace } from "@groundtruth/ir";

export const str: TypeShape = { kind: "primitive", name: "string" };
export const num: TypeShape = { kind: "primitive", name: "number" };
export const lit = (value: string): TypeShape => ({ kind: "literal", value });
export const obj = (fields: Array<[string, TypeShape, boolean?]>): TypeShape => ({ kind: "object", fields: fields.map(([name, type, optional]) => (optional ? { name, type, optional } : { name, type })) });
export const ref = (name: string): TypeShape => ({ kind: "ref", name, target: makeEntityId("schema", name) });

export function workspace(name: string, path: string, role: Role, dependencies: string[] = []): Workspace {
  return { id: makeEntityId("workspace", name), name, path, role, runtimes: ["node"], dependencies: dependencies.map((dep) => makeEntityId("workspace", dep)), entrypoints: [], manifest: { path: `${path}/package.json` } };
}

export const WORKSPACES = [workspace("@acme/server", "apps/server", "app", ["@acme/contracts", "@acme/core"]), workspace("@acme/contracts", "packages/contracts", "contracts"), workspace("@acme/core", "packages/core", "library", ["@acme/contracts"])];

export const ws = (name: string) => makeEntityId("workspace", name);

export function doc(path: string, status: DocPage["status"]): DocPage {
  return { id: makeEntityId("doc", path), path, title: path, headings: [], links: [], mentions: [], drift: status === "fresh" ? [] : [{ kind: "stale-mention", severity: "info", message: `${path} is stale` }], hash: "0".repeat(32), status };
}

export interface SnapshotInput {
  commit?: string;
  channel?: string;
  entities?: RefEntity[];
  workspaces?: Workspace[];
  /** Workspaces-view import edges `[from, to]` by workspace name. */
  imports?: Array<[string, string]>;
  docs?: DocPage[];
}

export function makeSnapshot(input: SnapshotInput = {}): Snapshot {
  const workspaces = input.workspaces ?? WORKSPACES;
  const nodes: GraphNode[] = workspaces.map((item) => ({ id: item.id, kind: "workspace", label: item.name, role: item.role, workspace: item.id }));
  const edges: GraphEdge[] = (input.imports ?? []).map(([from, to]) => ({ id: makeEdgeId(ws(from), "imports", ws(to)), from: ws(from), to: ws(to), kind: "imports" }));
  const snapshot: Snapshot = {
    schemaVersion: 1,
    contentHash: "",
    meta: {
      repo: { url: "https://github.com/acme/acme", name: "acme" },
      commit: input.commit ?? "a".repeat(40),
      ref: input.channel === "nightly" ? "main" : "v1.0.0",
      channel: input.channel ?? "stable",
      generatedAt: "2026-01-01T00:00:00Z",
      generator: { name: "test", version: "0" },
    },
    workspaces,
    graph: { nodes, edges, views: [{ id: makeEntityId("view", "workspaces"), title: "Workspaces", nodes: nodes.map((node) => node.id), edges: edges.map((edge) => edge.id) }] },
    flows: [],
    entities: [...(input.entities ?? [])].sort((a, b) => (a.id < b.id ? -1 : 1)),
    docs: input.docs ?? [],
    diagnostics: [],
  };
  snapshot.contentHash = computeSnapshotContentHash(snapshot);
  return snapshot;
}

export function rpc(method: string, input?: TypeShape, output?: TypeShape, workspaceName = "@acme/contracts"): RefEntity {
  return { id: makeEntityId("rpc", method), kind: "rpc", name: method, method, source: { path: "packages/contracts/src/rpc.ts", line: 1 }, workspace: ws(workspaceName), ...(input ? { input } : {}), ...(output ? { output } : {}) };
}

export function schema(name: string, shape: TypeShape, workspaceName = "@acme/contracts", path = "packages/contracts/src/schemas.ts"): RefEntity {
  return { id: makeEntityId("schema", name), kind: "schema", name, shape, source: { path, line: 1 }, workspace: ws(workspaceName) };
}

export function env(name: string, required?: boolean): RefEntity {
  return { id: makeEntityId("env-var", name), kind: "env-var", name, source: { path: "apps/server/src/env.ts", line: 1 }, workspace: ws("@acme/server"), ...(required ? { required } : {}) };
}

export function cli(command: string[], flags: Array<{ name: string; required?: boolean }> = []): RefEntity {
  return {
    id: makeEntityId("cli-command", ...command),
    kind: "cli-command",
    name: command.join(" "),
    command,
    flags: flags.map((flag) => ({ name: flag.name, type: str, ...(flag.required ? { required: true } : {}) })),
    args: [],
    source: { path: "apps/server/src/cli.ts", line: 1 },
    workspace: ws("@acme/server"),
  };
}
