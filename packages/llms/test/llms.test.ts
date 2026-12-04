import { canonicalStringify, makeEntityId, type Snapshot } from "@groundtruth/ir";
import { describe, expect, it } from "vitest";
import { buildSnapshot } from "../../ir/test/fixture.js";
import { comparePagePath, planPages, renderDiffMarkdown, renderLlmsFullTxt, renderLlmsTxt, renderMarkdownPages } from "../src/index.js";
import type { SnapshotDiff } from "@groundtruth/ir";

const stable = buildSnapshot();
const nightly: Snapshot = buildSnapshot({ meta: { ...stable.meta, channel: "nightly", ref: "main", commit: "fedcba9876543210fedcba9876543210fedcba98" } });

const diff: SnapshotDiff = {
  schemaVersion: 1,
  base: { commit: stable.meta.commit, ref: "v1.0.0", channel: "stable", contentHash: stable.contentHash },
  head: { commit: nightly.meta.commit, ref: "main", channel: "nightly", contentHash: nightly.contentHash },
  identical: false,
  headline: "+1 RPC · 1 breaking · 2 fixes",
  summary: {
    entities: { added: 1, removed: 0, modified: 1, renamed: 0, moved: 0 },
    severity: { breaking: 1, notable: 1, patch: 0 },
    byKind: { rpc: { added: 1, removed: 0, modified: 1, renamed: 0, moved: 0 } },
    graph: { nodesAdded: 0, nodesRemoved: 0, edgesAdded: 0, edgesRemoved: 0, layerViolationsIntroduced: 0 },
    flows: { added: 0, removed: 0, modified: 0 },
    docs: { becameStale: 0, fixed: 0 },
  },
  entities: [
    {
      id: makeEntityId("rpc", "thread.create"),
      kind: "rpc",
      name: "thread.create",
      op: "modified",
      severity: "breaking",
      breaking: true,
      reasons: ["input gained required field `projectId`"],
      fieldChanges: [{ path: "input.projectId", op: "added", after: "string", breaking: true, severity: "breaking", reason: "input gained required field `projectId`" }],
      subsystem: "server",
      evidence: [{ sha: "c".repeat(40), subject: "feat(server): require projects (#42)", pr: 42, match: "symbol" }],
    },
    { id: makeEntityId("rpc", "thread.archive"), kind: "rpc", name: "thread.archive", op: "added", severity: "notable", breaking: false, reasons: ["RPC added"], fieldChanges: [], evidence: [] },
  ],
  graph: { nodesAdded: [], nodesRemoved: [], edgesAdded: [], edgesRemoved: [], layerViolations: [] },
  flows: { added: [], removed: [], modified: [] },
  docs: { added: [], removed: [], becameStale: [], fixed: [] },
  commits: { source: "git", base: stable.meta.commit, head: nightly.meta.commit, total: 3, cited: 1 },
  notes: [
    {
      subsystem: "server",
      title: "Server",
      headline: "1 breaking · 2 fixes",
      counts: { breaking: 1, notable: 1, patch: 0, features: 0, fixes: 2, performance: 0, added: { rpc: 1 }, removed: {} },
      sections: [
        { kind: "breaking", title: "Breaking Changes", items: [{ text: "RPC `thread.create`: input gained required field `projectId`", entities: ["rpc:thread.create"], commits: ["c".repeat(40)], prs: [42], severity: "breaking" }] },
        { kind: "fixes", title: "Fixes", items: [{ text: "fix(server): a (#43)", entities: [], commits: ["d".repeat(40)], prs: [43] }, { text: "fix(server): b", entities: [], commits: ["e".repeat(40)], prs: [] }] },
      ],
    },
  ],
};

describe("llms.txt", () => {
  const text = renderLlmsTxt({ title: "Acme Atlas", description: "Acme, mapped.", siteUrl: "https://acme.dev/atlas/", channels: [{ name: "stable", label: "Stable", snapshot: stable }, { name: "nightly", snapshot: nightly }], diffs: [diff] });

  it("follows the llms.txt structure: H1, blockquote, H2 link sections, Optional last", () => {
    const lines = text.split("\n");
    expect(lines[0]).toBe("# Acme Atlas");
    expect(lines[2]).toBe("> Acme, mapped.");
    const sections = lines.filter((line) => line.startsWith("## "));
    expect(sections).toEqual(["## Channels", "## Architecture", "## Flows", "## Reference", "## Compare", "## MCP", "## Optional"]);
    for (const line of lines.filter((item) => item.startsWith("- "))) expect(line).toMatch(/^- \[[^\]]+\]\([^)]+\)(: .+)?$/);
  });

  it("links channels, references, the compare page, and the MCP endpoint", () => {
    expect(text).toContain("- [Stable (v1.0.0)](https://acme.dev/atlas/stable/index.md): commit 0123456789ab from 2026-11-01");
    expect(text).toContain("(https://acme.dev/atlas/stable/reference/rpc/thread.md): 1 methods");
    expect(text).toContain("- [stable → nightly](https://acme.dev/atlas/compare/stable...nightly.md): +1 RPC · 1 breaking · 2 fixes");
    expect(text).toContain("- [MCP endpoint](https://acme.dev/atlas/mcp): Streamable HTTP");
    expect(text).toContain("- [Full dump: nightly](https://acme.dev/atlas/nightly/llms-full.txt)");
  });

  it("uses root-relative links without a site URL", () => {
    expect(renderLlmsTxt({ title: "Acme", channels: [{ name: "stable", snapshot: stable }] })).toContain("](/stable/architecture.md)");
  });
});

describe("llms-full.txt", () => {
  const full = renderLlmsFullTxt(stable, diff);

  it("dumps every surface compactly with required/default markers", () => {
    expect(full.startsWith("# acme/acme (stable: v1.0.0)\n")).toBe(true);
    for (const heading of ["## Workspaces (2)", "## CLI commands (1)", "## Environment variables (1)", "## RPC methods (1)", "## HTTP routes (1)", "## IPC channels (1)", "## MCP (1 tools, 1 resources, 1 prompts)", "## UI routes (1)", "## Schemas (1)", "## Key flows (1 of 1)", "## Docs (1 indexed, 0 drifting)"]) {
      expect(full).toContain(heading);
    }
    expect(full).toContain("- `acme serve <cwd?>` --port=3773 — Start the server");
    expect(full).toContain("- `thread.create`({ title: string }) → Thread ! \"NotFound\" | 404");
  });

  it("appends breaking and notable changes when given a diff", () => {
    expect(full).toContain("## Changes stable → nightly");
    expect(full).toContain("- BREAKING rpc `thread.create` modified: input gained required field `projectId`");
  });
});

describe("markdown pages", () => {
  const pages = renderMarkdownPages(stable, [diff]);
  const keys = Object.keys(pages);

  it("mirrors the site IA with sorted, deterministic keys", () => {
    expect(keys).toEqual([...keys].sort());
    for (const key of ["index.md", "architecture.md", "architecture/acme-web.md", "architecture/acme-server.md", "flows.md", "flows/create-thread.md", "reference/cli.md", "reference/env.md", "reference/rpc/thread.md", "reference/http/api-threads.md", "reference/ipc.md", "reference/mcp.md", "reference/routes.md", "changes.md", "about/coverage.md", "compare/stable...nightly.md"]) {
      expect(keys).toContain(key);
    }
    expect(keys.some((key) => key.startsWith("reference/schemas/"))).toBe(true);
    expect(comparePagePath(diff)).toBe("compare/stable...nightly.md");
  });

  it("anchors every entity on the page the plan assigns it", () => {
    const plan = planPages(stable);
    for (const entity of stable.entities) {
      const page = plan.entities.get(entity.id);
      expect(page, entity.id).toBeDefined();
      expect(pages[page?.path as string], entity.id).toContain(`<a id="${page?.anchor}"></a>`);
    }
  });

  it("has no broken relative links between pages", () => {
    for (const [path, content] of Object.entries(pages)) {
      for (const match of content.matchAll(/\]\(((?:\.\.\/|[a-z])[^)#:]*\.md)(#[^)]*)?\)/g)) {
        const target = new URL(match[1] as string, `https://x/${path}`).pathname.slice(1);
        if (target.startsWith("compare/") || path.startsWith("compare/")) continue;
        expect(keys, `${path} → ${match[1]}`).toContain(target);
      }
    }
  });

  it("renders entity details with permalinks pinned to the commit", () => {
    expect(pages["reference/rpc/thread.md"]).toContain("- Input: `{ title: string }`");
    expect(pages["reference/rpc/thread.md"]).toContain("(https://github.com/acme/acme/blob/0123456789abcdef0123456789abcdef01234567/packages/contracts/src/rpc.ts#L20-L28)");
    expect(pages["flows/create-thread.md"]).toContain("1. **Send RPC**: web → server via rpc");
  });

  it("renders compare pages with evidence links and capped release notes", () => {
    const compare = renderDiffMarkdown(diff, { repoUrl: "https://github.com/acme/acme", maxNoteItems: 1 });
    expect(compare).toContain("> **+1 RPC · 1 breaking · 2 fixes**");
    expect(compare).toContain("- **RPC `thread.create`** · modified: input gained required field `projectId` ([#42](https://github.com/acme/acme/pull/42))");
    expect(compare).toContain("#### Fixes (2)\n\n- fix(server): a ([#43](https://github.com/acme/acme/pull/43))\n- … and 1 more");
    expect(pages["compare/stable...nightly.md"]).toBe(renderDiffMarkdown(diff, { repoUrl: stable.meta.repo.url }));
  });

  it("is deterministic across runs and JSON round-trips", () => {
    const again = renderMarkdownPages(JSON.parse(canonicalStringify(stable)) as Snapshot, [diff]);
    expect(canonicalStringify(again)).toBe(canonicalStringify(pages));
    expect(renderLlmsFullTxt(JSON.parse(JSON.stringify(stable)) as Snapshot)).toBe(renderLlmsFullTxt(stable));
  });
});
