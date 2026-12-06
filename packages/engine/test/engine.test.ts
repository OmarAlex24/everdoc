import { makeEntityId, type GraphEdge, type Workspace } from "@everdoc/ir";
import { compileSinkPattern, defineExtractor, foldCandidates, matchCallee, resolveConfig, staticString, type StaticValue } from "@everdoc/sdk";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import {
  ModuleResolver,
  Program,
  analyzeDocs,
  compareVersions,
  channelTags,
  collectHistory,
  defaultExclusion,
  detectFamilies,
  isGitRepo,
  listTree,
  localTags,
  matchSinks,
  materialize,
  missingObjects,
  parseConventional,
  parseMarkdown,
  registerMemberSinks,
  registerSinks,
  slugify,
  summarizeModule,
  transitiveReduction,
  type Interest,
  type ModuleSummary,
} from "../src/index.js";

function program(files: Record<string, string>, interest?: Interest): Program {
  const summaries = new Map<string, ModuleSummary>();
  for (const [path, text] of Object.entries(files)) summaries.set(path, summarizeModule(path, text, interest));
  const resolver = new ModuleResolver(new Set(Object.keys(files)), [], "/nonexistent");
  return new Program(summaries, resolver);
}

describe("constant evaluator", () => {
  it("folds as-const maps, templates, spreads, and enums across modules", () => {
    const p = program({
      "src/consts.ts": `
        const PREFIX = "api";
        export const BASE = \`/\${PREFIX}/v1\`;
        export const METHODS = { list: "users.list", get: "users" + ".get" } as const;
        const shared = { verbose: true, retries: 3 };
        export const OPTIONS = { ...shared, retries: 5 };
        export enum Level { Low, High = 10, Next }
      `,
      "src/use.ts": `
        import { BASE, METHODS as M, OPTIONS, Level } from "./consts.ts";
        import * as C from "./consts.ts";
        export const route = \`\${BASE}/users\`;
        export const method = M.list;
        export const viaNamespace = C.METHODS.get;
        export const retries = OPTIONS.retries;
        export const verbose = OPTIONS.verbose;
        export const next = Level.Next;
      `,
    });
    const value = (name: string) => staticString(p.evaluate("src/use.ts", name));
    expect(value("route")).toBe("/api/v1/users");
    expect(value("method")).toBe("users.list");
    expect(value("viaNamespace")).toBe("users.get");
    expect(value("retries")).toBe("5");
    expect(value("verbose")).toBe("true");
    expect(value("next")).toBe("11");
  });

  it("keeps unresolved parts symbolic and canonicalizes imported callees", () => {
    const interest: Interest = { sinks: [compileSinkPattern({ module: "electron", callee: "ipcMain.handle" })], packages: [] };
    const p = program({
      "src/a.ts": `
        import * as Schema from "effect/Schema";
        import { ipcMain } from "electron";
        export const User = Schema.Struct({ id: Schema.String });
        export function register(channel) { ipcMain.handle(channel, () => 1); }
      `,
    }, interest);
    const user = p.evaluate("src/a.ts", "User");
    expect(user.kind).toBe("call");
    expect(p.calleeName((user as Extract<StaticValue, { kind: "call" }>).callee)).toBe("effect/Schema#Struct");
    const call = p.calls().find((site) => site.calleeName === "electron#ipcMain.handle");
    expect(call?.args[0]).toMatchObject({ kind: "param", index: 0, name: "channel" });
  });
});

describe("sink matching and wrapper following", () => {
  const ipc = defineExtractor({
    name: "ipc-test",
    sinks: [{ id: "handle", module: "electron", callee: "ipcMain.handle", fact: "ipc.handle", args: [{ index: 0, role: "name" }] }],
  });
  const env = defineExtractor({ name: "env-test", sinks: [{ id: "env", callee: "process.env", match: "member", fact: "env.read" }] });
  const sinks = registerSinks([ipc]);
  const interest: Interest = { sinks: sinks.map((sink) => sink.pattern), packages: [] };

  it("promotes direct wrappers and builder wrappers into derived sinks", () => {
    const p = program(
      {
        "src/channels.ts": `export const CHANNELS = { open: "app:open", save: "app:save", quit: "app:quit" } as const;`,
        "src/ipc.ts": `
          import { ipcMain } from "electron";
          export function on(channel, fn) { ipcMain.handle(channel, fn); }
          // Builder pattern: the registration object is produced elsewhere and destructured here.
          export const makeMethod = (method) => ({ channel: method.channel, handler: method.handler });
          export const Service = { handle: ({ channel, handler }) => ipcMain.handle(channel, handler) };
        `,
        "src/main.ts": `
          import { CHANNELS } from "./channels.ts";
          import * as Ipc from "./ipc.ts";
          Ipc.on(CHANNELS.open, () => 1);
          export const save = Ipc.makeMethod({ channel: CHANNELS.save, payload: "SavePayload", handler: () => 2 });
          import { ipcMain } from "electron";
          ipcMain.handle(CHANNELS.quit, () => 3);
        `,
      },
      interest,
    );
    const result = matchSinks(p, sinks, []);
    expect(result.facts.map((fact) => fact.key).sort()).toEqual(["app:open", "app:quit", "app:save"]);
    expect(result.derived.map((item) => item.target)).toEqual(["src/ipc.ts#makeMethod", "src/ipc.ts#on"]);
    const save = result.facts.find((fact) => fact.key === "app:save");
    expect(save?.data).toMatchObject({ via: ["src/ipc.ts#makeMethod"], extra: { payload: { kind: "literal", value: "SavePayload" } } });
  });

  it("matches member sinks including destructuring defaults", () => {
    const p = program({ "src/env.ts": `const { PORT = "3000" } = process.env; export const url = process.env.DATABASE_URL; export const x = process.env["API_KEY"];` });
    const facts = matchSinks(p, [], registerMemberSinks([env])).facts;
    expect(facts.map((fact) => fact.key).sort()).toEqual(["API_KEY", "DATABASE_URL", "PORT"]);
    expect(facts.find((fact) => fact.key === "PORT")?.data["default"]).toEqual({ kind: "literal", value: "3000" });
  });
});

describe("pattern matching", () => {
  it("folds subpath namespace imports", () => {
    expect(foldCandidates("effect/rpc/Rpc", ["make"])).toEqual([
      ["effect/rpc/Rpc", ["make"]],
      ["effect/rpc", ["Rpc", "make"]],
      ["effect", ["rpc", "Rpc", "make"]],
    ]);
    expect(matchCallee("effect/rpc/Rpc#make", ["@effect/rpc", "effect/rpc"], "Rpc.make")).toBe(true);
    expect(matchCallee("express#default.Router.get", "express", "**.get")).toBe(true);
    expect(matchCallee("@modelcontextprotocol/sdk/server/mcp.js#McpServer.tool", "@modelcontextprotocol/sdk", "**.tool")).toBe(true);
    expect(matchCallee("?#window.webContents.send", "electron", "webContents.send")).toBe(true);
    expect(compileSinkPattern({ callee: "**.get" }).byName).toBe(false);
  });

  it("applies default exclusions", () => {
    expect(defaultExclusion(".repos/x/a.ts")).toBe("dot-directory");
    expect(defaultExclusion("packages/a/node_modules/x.js")).toBe("node_modules/");
    expect(defaultExclusion("src/a.test.ts")).toBe("test");
    expect(defaultExclusion("src/a.fixture.mjs")).toBe("test");
    expect(defaultExclusion("src/a.mock.ts")).toBe("test");
    expect(defaultExclusion("src/__mocks__/client.ts")).toBe("__mocks__/");
    expect(defaultExclusion("src/__fixtures__/sample.ts")).toBe("__fixtures__/");
    expect(defaultExclusion("src/routeTree.gen.ts")).toBe("generated");
    expect(defaultExclusion("src/types.d.ts")).toBe("generated");
    expect(defaultExclusion("pnpm-lock.yaml")).toBe("lockfile");
    expect(defaultExclusion("src/big.ts", 2_000_000)).toBe("too-large");
    expect(defaultExclusion("apps/api/.env.example")).toBeUndefined();
  });
});

describe("channels and history", () => {
  it("orders version tags numerically", () => {
    const tags = ["v1.9.0", "v1.10.0", "v0.1.14-nightly.20261203.5677", "v0.1.14-nightly.20261204.5719"].map((name) => ({ name, commit: name }));
    expect(channelTags(tags, /^v\d+\.\d+\.\d+$/).map((tag) => tag.name)).toEqual(["v1.10.0", "v1.9.0"]);
    expect(channelTags(tags, /nightly/)[0]?.name).toBe("v0.1.14-nightly.20261204.5719");
    expect(compareVersions("v2.0.0", "v10.0.0")).toBe(-1);
  });

  it("treats a missing directory as not a git repository (fresh remote mirror)", () => {
    expect(isGitRepo("/nonexistent/everdoc/git/mirror.git")).toBe(false);
  });

  it("materializes a remote source through a fresh blobless mirror, fetching only selected blobs", async () => {
    const root = mkdtempSync(join(tmpdir(), "everdoc-remote-"));
    try {
      const upstream = join(root, "upstream");
      const run = (...args: string[]) => execFileSync("git", args, { cwd: upstream, encoding: "utf8", env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", HOME: root } });
      mkdirSync(join(upstream, "src"), { recursive: true });
      writeFileSync(join(upstream, "src/a.ts"), "export const a = 1;\n");
      writeFileSync(join(upstream, "src/big.ts"), `export const big = "${"x".repeat(4096)}";\n`);
      writeFileSync(join(upstream, "logo.svg"), "<svg/>\n");
      run("init", "-q", "-b", "main");
      run("config", "uploadpack.allowFilter", "true");
      run("config", "uploadpack.allowAnySHA1InWant", "true");
      run("add", "-A");
      run("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "init");
      const commit = run("rev-parse", "HEAD").trim();
      const blob = (path: string) => run("rev-parse", `HEAD:${path}`).trim();

      const tree = await materialize({
        source: { kind: "remote", url: pathToFileURL(upstream).href },
        workDir: join(root, ".everdoc"),
        channel: "main",
        commit,
        select: (entry) => entry.path.endsWith(".ts") && entry.size <= 1024,
      });
      expect(readFileSync(join(tree.treeDir, "src/a.ts"), "utf8")).toBe("export const a = 1;\n");
      expect(existsSync(join(tree.treeDir, "src/big.ts"))).toBe(false);
      expect(tree.entries.find((entry) => entry.path === "src/a.ts")?.size).toBe(20);
      // Unselected and oversized-but-candidate blobs: only the candidates were fetched, in one batch.
      const missing = missingObjects(tree.repoDir, commit);
      expect(missing.has(blob("logo.svg"))).toBe(true);
      expect(missing.has(blob("src/a.ts"))).toBe(false);
      expect(listTree(tree.repoDir, commit, { sizes: false }).map((entry) => entry.path)).toEqual(["logo.svg", "src/a.ts", "src/big.ts"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("reads release history from a fresh blobless mirror whose tagged commits are reachable from a branch", async () => {
    const root = mkdtempSync(join(tmpdir(), "everdoc-tags-"));
    try {
      const upstream = join(root, "upstream");
      let tick = 0;
      const run = (...args: string[]) => {
        const date = `2026-01-0${1 + tick}T12:00:00Z`;
        return execFileSync("git", args, {
          cwd: upstream,
          encoding: "utf8",
          env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", HOME: root, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" },
        });
      };
      mkdirSync(upstream, { recursive: true });
      run("init", "-q", "-b", "main");
      run("config", "uploadpack.allowFilter", "true");
      run("config", "uploadpack.allowAnySHA1InWant", "true");
      for (const version of ["v1.0.0", "v1.1.0", "v1.2.0"]) {
        writeFileSync(join(upstream, "index.ts"), `export const version = "${version}";\n`);
        run("add", "-A");
        run("commit", "-q", "-m", `feat: release ${version}`);
        // One lightweight and two annotated tags: both kinds must survive the mirror.
        if (version === "v1.0.0") run("tag", version);
        else run("tag", "-a", version, "-m", version);
        tick++;
      }
      const head = run("rev-parse", "HEAD").trim();
      const previous = run("rev-parse", "v1.1.0^{commit}").trim();

      // The channel commit is on `main`, so cloning alone makes it present: tags must still arrive.
      const tree = await materialize({ source: { kind: "remote", url: pathToFileURL(upstream).href }, workDir: join(root, ".everdoc"), channel: "stable", commit: head, select: () => true });
      expect(localTags(tree.repoDir).map((tag) => tag.name).sort()).toEqual(["v1.0.0", "v1.1.0", "v1.2.0"]);
      // Tags travel without blobs: the mirror is still a partial clone.
      expect(missingObjects(tree.repoDir, previous).size).toBeGreaterThan(0);

      const config = resolveConfig({ repo: { url: "https://github.com/acme/app" }, channels: { stable: { tag: /^v\d+\.\d+\.\d+$/ } } });
      const history = collectHistory({
        repoDir: tree.repoDir,
        config,
        lock: { name: "stable", kind: "tag", spec: "^v\\d+\\.\\d+\\.\\d+$", ref: "v1.2.0", commit: head, previous: { ref: "v1.1.0", commit: previous } },
        committedAt: "2026-01-03T12:00:00Z",
        entities: [],
        workspaceOf: () => undefined,
      });
      expect(history.releases.length).toBeGreaterThan(0);
      expect(history.releases.map((release) => [release.tag, release.previousTag])).toEqual([
        ["v1.2.0", "v1.1.0"],
        ["v1.1.0", "v1.0.0"],
        ["v1.0.0", undefined],
      ]);
      expect(history.commits.map((commit) => commit.subject)).toEqual(["feat: release v1.2.0"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("parses conventional commits", () => {
    expect(parseConventional("feat(server)!: add thing (#42)")).toEqual({ type: "feat", scope: "server", breaking: true, pr: 42 });
    expect(parseConventional("fix: x", "BREAKING CHANGE: y")).toEqual({ type: "fix", breaking: true });
    expect(parseConventional("Update readme")).toEqual({});
  });
});

describe("docs", () => {
  it("parses headings, links, and code spans outside fences", () => {
    const doc = parseMarkdown("docs/a.md", "# Title\n\n## Setup & Run\n\n[x](./b.md#intro) `PORT`\n\n```sh\n[ignored](nope.md) `NOPE`\n```\n");
    expect(doc.title).toBe("Title");
    expect(doc.headings.map((heading) => heading.slug)).toEqual(["title", "setup--run"]);
    expect(doc.links).toEqual([{ text: "x", target: "./b.md#intro", line: 5 }]);
    expect(doc.codeSpans.map((span) => span.text)).toEqual(["PORT"]);
    expect(slugify("Hello, World!")).toBe("hello-world");
  });

  it("flags broken links, missing anchors, and stale mentions", () => {
    const pages = analyzeDocs({
      pages: new Map([
        ["docs/a.md", "# A\n[ok](./b.md#intro) [anchor](./b.md#missing) [gone](./c.md) `PORT`"],
        ["docs/b.md", "# B\n## Intro"],
      ]),
      trackedFiles: new Set(["docs/a.md", "docs/b.md", "src/env.ts"]),
      entities: [{ id: makeEntityId("env-var", "PORT"), kind: "env-var", name: "PORT", source: { path: "src/env.ts", line: 1 } }],
      lastModified: new Map([
        ["docs/a.md", "2026-01-01T00:00:00Z"],
        ["src/env.ts", "2026-02-01T00:00:00Z"],
      ]),
      drift: true,
    });
    const a = pages.find((page) => page.path === "docs/a.md");
    expect(a?.links.map((link) => [link.target, link.broken ?? false])).toEqual([
      ["./b.md#intro", false],
      ["./b.md#missing", true],
      ["./c.md", true],
    ]);
    expect(a?.drift.map((drift) => drift.kind)).toEqual(["broken-link", "broken-link", "stale-mention"]);
    expect(a?.status).toBe("broken");
    expect(pages.find((page) => page.path === "docs/b.md")?.status).toBe("fresh");
  });

  it("ignores external binaries, standard host env vars, and single-word CLI subcommands in doc drift", () => {
    const pages = analyzeDocs({
      pages: new Map([
        ["docs/guide.md", "# Guide\nMake sure `make` is on your `PATH`, set `XDG_STATE_HOME` or `ACME_GONE`, call `start`, and run `service restart`."],
      ]),
      trackedFiles: new Set(["docs/guide.md", "scripts/build.ts", "src/boot.ts", "src/cli.ts"]),
      entities: [
        { id: makeEntityId("external-process", "make"), kind: "external-process", name: "make", command: "make", via: "spawn", source: { path: "scripts/build.ts", line: 1 } },
        { id: makeEntityId("env-var", "PATH"), kind: "env-var", name: "PATH", source: { path: "src/boot.ts", line: 2 } },
        { id: makeEntityId("env-var", "XDG_CONFIG_HOME"), kind: "env-var", name: "XDG_CONFIG_HOME", source: { path: "src/boot.ts", line: 3 } },
        { id: makeEntityId("env-var", "XDG_DATA_HOME"), kind: "env-var", name: "XDG_DATA_HOME", source: { path: "src/boot.ts", line: 4 } },
        { id: makeEntityId("env-var", "XDG_CACHE_HOME"), kind: "env-var", name: "XDG_CACHE_HOME", source: { path: "src/boot.ts", line: 5 } },
        { id: makeEntityId("env-var", "ACME_ONE"), kind: "env-var", name: "ACME_ONE", source: { path: "src/boot.ts", line: 6 } },
        { id: makeEntityId("env-var", "ACME_TWO"), kind: "env-var", name: "ACME_TWO", source: { path: "src/boot.ts", line: 7 } },
        { id: makeEntityId("env-var", "ACME_THREE"), kind: "env-var", name: "ACME_THREE", source: { path: "src/boot.ts", line: 8 } },
        { id: makeEntityId("cli-command", "acme", "start"), kind: "cli-command", name: "acme start", command: ["acme", "start"], flags: [], args: [], source: { path: "src/cli.ts", line: 1 } },
        { id: makeEntityId("cli-command", "acme", "service", "restart"), kind: "cli-command", name: "acme service restart", command: ["acme", "service", "restart"], flags: [], args: [], source: { path: "src/cli.ts", line: 10 } },
      ],
      lastModified: new Map([
        ["docs/guide.md", "2026-01-01T00:00:00Z"],
        ["scripts/build.ts", "2026-02-01T00:00:00Z"],
        ["src/boot.ts", "2026-02-01T00:00:00Z"],
        ["src/cli.ts", "2026-02-01T00:00:00Z"],
      ]),
      drift: true,
    });
    const guide = pages[0];
    // Only the multi-word subcommand `service restart` matches; `make`, `PATH`, and `start` do not.
    expect(guide?.mentions.map((mention) => mention.entity)).toEqual([makeEntityId("cli-command", "acme", "service", "restart")]);
    // `ACME_GONE` is flagged as unknown-entity, while standard `XDG_STATE_HOME` is not.
    expect(guide?.drift.map((drift) => [drift.kind, drift.message])).toEqual([
      ["unknown-entity", "`ACME_GONE` looks like an environment variable but none is read in code"],
      ["stale-mention", "`service restart` is defined in src/cli.ts, changed 2026-02-01 after this page (2026-01-01)"],
    ]);
  });
});

describe("graph hygiene", () => {
  const ws = (name: string, deps: string[] = []): Workspace => ({
    id: makeEntityId("workspace", name),
    name,
    path: `packages/${name}`,
    role: "library",
    runtimes: [],
    dependencies: deps.map((dep) => makeEntityId("workspace", dep)),
    entrypoints: [],
    manifest: { path: `packages/${name}/package.json` },
  });

  it("detects package families by stem and dependency similarity", () => {
    const families = detectFamilies([
      ws("storage-core"),
      ws("storage-s3", ["storage-core"]),
      ws("storage-gcs", ["storage-core"]),
      ws("secret-provider-core"),
      ws("secret-provider-a", ["secret-provider-core"]),
      ws("secret-provider-b", ["secret-provider-core"]),
      ws("web"),
    ]);
    expect(families.map((family) => [family.stem, family.members.length, family.core.length])).toEqual([
      ["secret-provider", 3, 1],
      ["storage", 3, 1],
    ]);
  });

  it("computes transitive reductions and keeps cycles", () => {
    const edge = (from: string, to: string): GraphEdge => ({ id: `${from}>${to}`, from, to, kind: "imports" });
    expect([...transitiveReduction([edge("a", "b"), edge("b", "c"), edge("a", "c")])]).toEqual(["a>c"]);
    expect([...transitiveReduction([edge("a", "b"), edge("b", "a")])]).toEqual([]);
  });
});
