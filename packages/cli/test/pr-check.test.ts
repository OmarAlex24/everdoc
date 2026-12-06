import { execFileSync } from "node:child_process";
import { appendFileSync, cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { main, MAX_COMMENT_CHARS, PR_CHECK_MARKER, renderPrCheckMarkdown, runPrCheck, type PrCheckResult } from "../src/index.js";
import { FIXTURE_DIR } from "./fixture-repo.js";

const RPC_BASE = `import * as Rpc from "effect/rpc/Rpc";
import * as RpcGroup from "effect/rpc/RpcGroup";
import * as Schema from "effect/Schema";

export const AddTodo = Rpc.make("todos.add", { payload: Schema.Struct({ title: Schema.String }), success: Schema.String });
export const TodoGroup = RpcGroup.make(AddTodo);
`;

let root: string;
let repo: string;
let work: string;
let sample = "";

function git(...args: string[]): string {
  return execFileSync("git", args, {
    cwd: repo,
    stdio: "pipe",
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", HOME: root, GIT_AUTHOR_NAME: "Acme Dev", GIT_AUTHOR_EMAIL: "dev@acme.test", GIT_COMMITTER_NAME: "Acme Dev", GIT_COMMITTER_EMAIL: "dev@acme.test", GIT_AUTHOR_DATE: "2026-02-01T12:00:00Z", GIT_COMMITTER_DATE: "2026-02-01T12:00:00Z" },
  }).toString();
}

const capture = () => {
  const lines: string[] = [];
  return { lines, text: () => lines.join("\n"), io: { out: (line: string) => lines.push(line), err: (line: string) => lines.push(line) } };
};

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "everdoc-prcheck-"));
  repo = join(root, "repo");
  work = join(root, ".everdoc");
  cpSync(FIXTURE_DIR, repo, { recursive: true });
  writeFileSync(join(repo, "packages/contracts/src/rpc.ts"), RPC_BASE);
  git("init", "-q", "-b", "main");
  git("add", "-A");
  git("commit", "-q", "-m", "feat(contracts): todos RPC");
  git("checkout", "-q", "-b", "feature/todo-priority");
  // 1. Breaking RPC input change: the payload gains a required field.
  writeFileSync(join(repo, "packages/contracts/src/rpc.ts"), RPC_BASE.replace("{ title: Schema.String }", "{ title: Schema.String, priority: Schema.Number }"));
  git("commit", "-q", "-am", "feat(contracts)!: todos need a priority");
  // 2. New env var.
  appendFileSync(join(repo, "apps/api/src/users.ts"), "\nexport const featureFlag = process.env.TODO_PRIORITY_FLAG;\n");
  git("commit", "-q", "-am", "feat(api): priority feature flag");
  // 3. Upward layer violation: the contracts package (bottom layer) imports the API app (top layer).
  const manifest = JSON.parse(readFileSync(join(repo, "packages/contracts/package.json"), "utf8")) as { dependencies: Record<string, string> };
  manifest.dependencies["@acme/api"] = "workspace:*";
  writeFileSync(join(repo, "packages/contracts/package.json"), `${JSON.stringify(manifest)}\n`);
  appendFileSync(join(repo, "packages/contracts/src/index.ts"), '\nexport { backup } from "@acme/api/src/server.ts";\n');
  git("commit", "-q", "-am", "refactor(contracts): reuse the API backup");
  // 4. Broken doc link.
  appendFileSync(join(repo, "README.md"), "\nSee the [setup guide](./docs/setup.md).\n");
  git("commit", "-q", "-am", "docs: link the setup guide");
  // 5. A deterministic defect: the renderer invokes a channel nobody handles.
  appendFileSync(join(repo, "apps/desktop/src/preload.ts"), "\nexport const missing = () => ipcRenderer.invoke(\"app:missing\");\n");
  git("commit", "-q", "-am", "feat(desktop): call the missing channel");
});

afterAll(() => {
  if (root) rmSync(root, { recursive: true, force: true });
});

describe("everdoc pr-check on a feature branch", () => {
  it("exits 2 with --fail-on-breaking and writes the sticky PR comment", async () => {
    const out = join(root, "pr-check.md");
    const run = capture();
    const code = await main(["pr-check", "--local-repo", repo, "--config", join(repo, "everdoc.config.ts"), "--work-dir", work, "--fail-on-breaking", "--out", out], run.io);
    expect(code, run.text()).toBe(2);
    expect(run.text()).toContain("everdoc pr-check: --fail-on-breaking: 1 found");
    sample = readFileSync(out, "utf8");
    expect(sample.startsWith(`${PR_CHECK_MARKER}\n## ❌ Everdoc PR check: 1 policy gate failed`)).toBe(true);
    expect(sample).toContain("| Breaking | Notable | Patch | Layer Violations | Broken / Stale Docs | Graph Delta |");
    // Breaking change with its field-level diff and a permalink at the head commit.
    expect(sample).toContain("### Breaking changes (1)");
    expect(sample).toMatch(/\*\*RPC\*\* `todos\.add` · modified/);
    expect(sample).toMatch(/\| `input\.priority` \| added \| — \| `number` \| \*\*breaking\*\*/);
    expect(sample).toMatch(/\[`packages\/contracts\/src\/rpc\.ts:\d+`\]\(https:\/\/github\.com\/acme\/acme\/blob\/[0-9a-f]{40}\/packages\/contracts\/src\/rpc\.ts#L\d+\)/);
    expect(sample).toMatch(/Evidence: \[`[0-9a-f]{7}`\]\(https:\/\/github\.com\/acme\/acme\/commit\/[0-9a-f]{40}\) feat\(contracts\)!: todos need a priority/);
    // Notable: the new env var.
    expect(sample).toContain("### Notable API & surface changes");
    expect(sample).toMatch(/\| env var \| `TODO_PRIORITY_FLAG` \| added \|/);
    // Architecture: contracts → api points up the stack.
    expect(sample).toContain("### Architecture & layer violations");
    expect(sample).toContain("| `@acme/contracts` | contracts | `@acme/api` | app |");
    // Documentation drift: README went from fresh to broken.
    expect(sample).toContain("### Documentation drift (1)");
    expect(sample).toMatch(/\| `README\.md` \| fresh → \*\*broken\*\* \| .*\.\/docs\/setup\.md/);
    expect(sample).toContain("### Deterministic findings");
    expect(sample).toContain("`ipc/invoke-without-handler`");
    expect(sample).toContain("IPC invoke `app:missing` has no request handler");
    expect(sample).not.toContain("persisting finding");
    expect(sample).toContain("**Policy:** ❌ `--fail-on-breaking` (1)");
  }, 180_000);

  it("exits 0 without --fail-on-* gates (report only) and defaults the base to main", async () => {
    const run = capture();
    const code = await main(["pr-check", "--local-repo", repo, "--config", join(repo, "everdoc.config.ts"), "--work-dir", work, "--quiet"], run.io);
    expect(code).toBe(0);
    const report = run.text();
    expect(report.startsWith(PR_CHECK_MARKER)).toBe(true);
    expect(report).toContain("## ⚠️ Everdoc PR check: passed with findings");
    expect(report).toContain("`main` (");
    expect(report).toContain("**Policy:** report only");
  }, 120_000);

  it("trips the layer-violation and broken-docs gates and emits JSON", async () => {
    const out = join(root, "pr-check.json");
    const run = capture();
    const code = await main(["pr-check", "--local-repo", repo, "--config", join(repo, "everdoc.config.ts"), "--work-dir", work, "--base", "main", "--head", "HEAD", "--format", "json", "--out", out, "--fail-on-layer-violation", "--fail-on-broken-docs", "--quiet"], run.io);
    expect(code).toBe(2);
    const report = JSON.parse(readFileSync(out, "utf8")) as { status: string; gates: Array<{ name: string; tripped: boolean; count: number }>; summary: Record<string, number> };
    expect(report.status).toBe("fail");
    expect(report.gates).toEqual([
      { name: "breaking", flag: "--fail-on-breaking", enabled: false, count: 1, tripped: false },
      { name: "layer-violation", flag: "--fail-on-layer-violation", enabled: true, count: 1, tripped: true },
      { name: "broken-docs", flag: "--fail-on-broken-docs", enabled: true, count: 1, tripped: true },
    ]);
    expect(report.summary).toMatchObject({ breaking: 1, layerViolations: 1, brokenDocs: 1 });
  }, 120_000);

  it("reuses the git-blob fact cache across runs and exits 0 when nothing changed", async () => {
    const lines: string[] = [];
    const result = await runPrCheck({ localRepo: repo, configPath: join(repo, "everdoc.config.ts"), base: "HEAD", head: "HEAD", workDir: work, log: (line) => lines.push(line) });
    expect(lines.join("\n")).toMatch(/\(\d+ cached, 0 parsed\)/);
    expect(result.diff.identical).toBe(true);
    expect(renderPrCheckMarkdown(result)).toContain("## ✅ Everdoc PR check: no architectural risk found");
  }, 120_000);

  it("keeps huge reports under GitHub's comment limit with '… and N more'", async () => {
    const result = (await runPrCheck({ localRepo: repo, configPath: join(repo, "everdoc.config.ts"), base: "main", workDir: work })) as PrCheckResult;
    const notable = result.diff.entities.find((change) => !change.breaking && change.severity === "notable");
    expect(notable).toBeDefined();
    const huge: PrCheckResult = { ...result, diff: { ...result.diff, entities: [...result.diff.entities, ...Array.from({ length: 5000 }, (_, index) => ({ ...(notable as NonNullable<typeof notable>), id: `env-var:GENERATED_${index}`, name: `GENERATED_VARIABLE_WITH_A_LONG_NAME_${index}` }))] } };
    const text = renderPrCheckMarkdown(huge);
    expect(text.length).toBeLessThanOrEqual(MAX_COMMENT_CHARS);
    expect(text).toMatch(/_… and \d+ more notable changes\._/);
    expect(renderPrCheckMarkdown(huge, {}, { maxChars: 4000 }).length).toBeLessThanOrEqual(4000);
  }, 120_000);
});

describe("sample output", () => {
  it("is printed for the record", () => {
    if (process.env["GRT_PRINT_PR_CHECK"]) process.stdout.write(`\n${sample}\n`);
    expect(sample.length).toBeGreaterThan(0);
  });
});
