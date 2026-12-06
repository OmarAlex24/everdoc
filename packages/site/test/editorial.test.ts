import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeEntityId, type CliCommandEntity, type Snapshot, type Workspace } from "@everdoc/ir";
import { buildSiteManifest } from "@everdoc/llms";
import { afterAll, describe, expect, it } from "vitest";
import { buildSnapshot } from "../../ir/test/fixture.js";
import { EVERDOC_HOME, EVERDOC_REPO, readPoweredBy } from "../src/lib/brand.js";
import { languageLabel, renderDoc } from "../src/lib/markdown.js";
import { cliQuickstart, commandLines, usageLines } from "../src/lib/quickstart.js";
import { websiteJsonLd } from "../src/lib/structured-data.js";
import { channelContext, loadSiteData } from "../src/index.js";

const base = buildSnapshot();
const cliWorkspace = makeEntityId("workspace", "@acme/cli");
const toolsWorkspace = makeEntityId("workspace", "@acme/tools");

function command(path: string[], workspace: string, extra: Partial<CliCommandEntity> = {}): CliCommandEntity {
  return { id: makeEntityId("cli-command", ...path), kind: "cli-command", name: path.join(" "), source: { path: "apps/cli/src/cli.ts", line: 1 }, workspace, command: path, flags: [], args: [], ...extra };
}

function withCli(commands: CliCommandEntity[], workspaces: Workspace[]): Snapshot {
  return buildSnapshot({ workspaces: [...base.workspaces, ...workspaces], entities: [...base.entities.filter((entity) => entity.kind !== "cli-command"), ...commands] });
}

const workspace = (id: string, name: string, entrypoints: Workspace["entrypoints"]): Workspace => ({ id, name, path: `apps/${name.split("/")[1]}`, role: "app", runtimes: ["node"], dependencies: [], entrypoints, manifest: { path: `apps/${name.split("/")[1]}/package.json` } });

describe("CLI quickstart", () => {
  const snapshot = withCli(
    [
      command(["acme"], cliWorkspace, { description: "Run `acme` in this directory", args: [{ name: "dir", type: { kind: "primitive", name: "string" } }], flags: [{ name: "port", type: { kind: "primitive", name: "number" } }, { name: "verbose", type: { kind: "primitive", name: "boolean" } }, { name: "old", type: { kind: "primitive", name: "string" }, deprecated: true }] }),
      command(["acme", "serve"], cliWorkspace, { description: "Start the API server" }),
      command(["acme", "migrate"], cliWorkspace, { description: "Apply database migrations" }),
      command(["acme", "db"], cliWorkspace, { attributes: { subcommands: 2 } }),
      command(["acme", "db", "reset"], cliWorkspace, { description: "Drop and recreate the database" }),
      command(["build-release"], toolsWorkspace, { description: "A repository script, not a published binary" }),
      command(["acme-dev"], toolsWorkspace),
    ],
    [workspace(cliWorkspace, "@acme/cli", [{ path: "apps/cli/src/cli.ts", symbol: "acme" }, { path: "apps/cli/src/lib.ts", symbol: "acme_lib" }]), workspace(toolsWorkspace, "@acme/tools", [{ path: "apps/tools/src/dev.ts", symbol: "acme-dev" }])],
  );

  it("picks the declared binary with the most extracted commands and reads its usage and top-level commands", () => {
    const quickstart = cliQuickstart(snapshot);
    expect(quickstart?.bin).toBe("acme");
    expect(quickstart?.workspace.id).toBe(cliWorkspace);
    expect(quickstart?.total).toBe(5);
    expect(quickstart?.usage).toBe("acme <dir> [options]");
    expect(quickstart?.flags).toEqual(["--port <number>", "--verbose"]);
    // Described commands first, then wider trees, then by name; nested commands stay in the reference.
    expect(quickstart?.commands.map((entity) => entity.name)).toEqual(["acme migrate", "acme serve", "acme db"]);
    expect(usageLines(quickstart as NonNullable<typeof quickstart>)).toBe("acme <dir> [options]\n  --port <number>\n  --verbose");
    expect(commandLines(quickstart?.commands ?? [])).toBe(["acme migrate  # Apply database migrations", "acme serve    # Start the API server", "acme db"].join("\n"));
  });

  it("shortens descriptions to fit a narrow column and handles a binary without a root command", () => {
    const long = command(["acme", "sync"], cliWorkspace, { description: "Synchronize every workspace with the remote registry and report the packages that drifted since the last run" });
    const lines = commandLines([long]);
    expect(lines.length).toBeLessThanOrEqual(50);
    expect(lines).toMatch(/^acme sync {2}# Synchronize .*…$/);
    expect(commandLines([long], 80).length).toBeLessThanOrEqual(80);
    const rootless = cliQuickstart(withCli([long], [workspace(cliWorkspace, "@acme/cli", [{ path: "apps/cli/src/cli.ts", symbol: "acme" }])]));
    expect(rootless?.usage).toBe("acme <command>");
    expect(rootless?.flags).toEqual([]);
  });

  it("finds no quickstart without a declared binary that starts extracted commands", () => {
    expect(cliQuickstart(withCli([command(["build-release"], toolsWorkspace)], [workspace(toolsWorkspace, "@acme/tools", [{ path: "apps/tools/src/index.ts" }])]))).toBeUndefined();
    expect(cliQuickstart(withCli([], []))).toBeUndefined();
  });
});

describe("code block language headers", () => {
  it("names fence languages for people and keeps unknown tags as written", () => {
    expect(["ts", "typescript", "sh", "zsh", "console", "json", "rust", "rs", "yml", "dotenv", "env", "ps1", "", undefined, "text", "tsx {1,3}", "Haskell"].map(languageLabel)).toEqual(["TypeScript", "TypeScript", "Bash", "Bash", "Terminal", "JSON", "Rust", "Rust", "YAML", ".env", ".env", "PowerShell", "Text", "Text", "Text", "TSX", "Haskell"]);
  });

  const root = mkdtempSync(join(tmpdir(), "everdoc-editorial-"));
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  it("renders every fenced block in guides with a language header and leaves diagram sources alone", async () => {
    const dir = join(root, "data");
    mkdirSync(join(dir, "stable"), { recursive: true });
    writeFileSync(join(dir, "everdoc.json"), JSON.stringify(buildSiteManifest({ title: "Acme Atlas", channels: [{ name: "stable", snapshot: base }] })));
    writeFileSync(join(dir, "stable", "snapshot.json"), JSON.stringify(base));
    const ctx = channelContext(loadSiteData(dir), "stable");
    const { html } = await renderDoc(ctx, "docs/guide.md", "# Guide\n\n```ts\nconst a = 1;\n```\n\n```console\n$ acme serve\n```\n\n```\nplain\n```\n\n```mermaid\ngraph TD\n```\n");
    expect([...html.matchAll(/<div class="code-bar"><span>([^<]+)<\/span><\/div>/g)].map((match) => match[1])).toEqual(["TypeScript", "Terminal", "Text"]);
    expect(html).toContain('<pre class="code-block"><code>graph TD');
  });
});

describe("attribution and structured data", () => {
  it("links Built with Everdoc to everdoc.dev and the repository, unless site.poweredBy turned it off", () => {
    expect(EVERDOC_HOME).toBe("https://everdoc.dev");
    expect(EVERDOC_REPO).toBe("https://github.com/OmarAlex24/everdoc");
    expect(readPoweredBy({})).toBe(true);
    expect(readPoweredBy({ EVERDOC_POWERED_BY: "1" })).toBe(true);
    expect(readPoweredBy({ EVERDOC_POWERED_BY: "0" })).toBe(false);
  });

  it("describes the site as a schema.org WebSite that cannot break out of its script tag", () => {
    const json = websiteJsonLd({ name: "Acme </script><script>alert(1)</script> & Co", url: "https://acme.dev/atlas", description: "Atlas", repoUrl: "https://github.com/acme/acme" });
    expect(json).not.toMatch(/[<>]/);
    expect(JSON.parse(json)).toEqual({ "@context": "https://schema.org", "@type": "WebSite", name: "Acme </script><script>alert(1)</script> & Co", url: "https://acme.dev/atlas/", description: "Atlas", inLanguage: "en", isBasedOn: "https://github.com/acme/acme" });
    expect(JSON.parse(websiteJsonLd({ name: "Acme", description: "Atlas" }))).not.toHaveProperty("url");
  });
});
