import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeEntityId, type Diagnostic, type RefEntity } from "@everdoc/ir";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { analyzeChanges, classifyCommit, CODE_FILE, imageSize, ingestVisualFlows, readChangeLog, visualsDir, type ChangeRecord } from "../src/index.js";
import { makePng } from "./png.js";

const sha = (n: number) => n.toString(16).padStart(40, "0");
const at = (hours: number) => new Date(Date.UTC(2026, 10, 1) + hours * 3600_000).toISOString();

/** Records newest first, like `git log`. */
function records(list: Array<[subject: string, files: string[], hours: number]>): ChangeRecord[] {
  return list.map(([subject, files, hours], index) => ({ sha: sha(index + 1), subject, body: "", date: at(hours), files })).reverse();
}

const workspaceOf = (path: string) => (path.startsWith("apps/server/") ? "workspace:server" : path.startsWith("packages/contracts/") ? "workspace:contracts" : path.startsWith("apps/web/") ? "workspace:web" : undefined);

describe("commit classification", () => {
  it("recognizes conventional fixes, hotfixes, and both revert styles", () => {
    expect(classifyCommit("fix(server): retry the socket (#12)")).toBe("fix");
    expect(classifyCommit("hotfix: release blocker")).toBe("fix");
    expect(classifyCommit("Fixed a crash on start")).toBe("fix");
    expect(classifyCommit("chore: apply hotfix to the build")).toBe("fix");
    expect(classifyCommit('Revert "feat: new menu"')).toBe("revert");
    expect(classifyCommit("revert(web): undo the menu")).toBe("revert");
    expect(classifyCommit("feat: prefix fixtures")).toBe("other");
    expect(classifyCommit("refactor: fixup names")).toBe("other");
  });
});

describe("hotspots and co-change", () => {
  const log = records([
    ["feat(server): websocket transport", ["apps/server/src/ws.ts", "packages/contracts/src/rpc.ts"], 0],
    ["fix(server): reconnect (#1)", ["apps/server/src/ws.ts", "packages/contracts/src/rpc.ts"], 10],
    ["fix(server): reconnect again (#2)", ["apps/server/src/ws.ts", "packages/contracts/src/rpc.ts", "apps/server/src/handlers.ts"], 20],
    ['Revert "fix(server): reconnect again (#2)"', ["apps/server/src/ws.ts", "packages/contracts/src/rpc.ts"], 30],
    ["fix(server): reconnect for real", ["apps/server/src/ws.ts"], 200],
    ["feat(web): menu", ["apps/web/src/menu.ts", "apps/server/src/handlers.ts"], 300],
    ["docs: readme", ["README.md", "apps/server/src/ws.ts"], 301],
    ["chore: format everything", Array.from({ length: 50 }, (_, i) => `apps/web/src/f${i}.ts`), 302],
  ]);
  const imports = [{ from: "apps/server/src/handlers.ts", to: "packages/contracts/src/rpc.ts" }];
  const result = analyzeChanges({
    records: log,
    isFile: (path) => CODE_FILE.test(path),
    workspaceOf,
    entitiesByFile: new Map([["packages/contracts/src/rpc.ts", [makeEntityId("rpc", "a"), makeEntityId("rpc", "b"), makeEntityId("rpc", "c"), makeEntityId("rpc", "d")]]]),
    fileImports: imports,
    workspaceDeps: new Map([["workspace:server", new Set(["workspace:contracts"])]]),
  });

  it("ranks files by fixes, counts reverts and fix-of-fix follow-ups within 48 hours, and cites samples", () => {
    expect(result.window).toEqual({ commits: 8, fixes: 3, reverts: 1, from: at(0), to: at(302) });
    const [top, second] = result.hotspots.files;
    expect(top).toMatchObject({ id: "apps/server/src/ws.ts", workspace: "workspace:server", totalCommits: 6, fixCount: 3, revertCount: 1, followUpFixes: 1, fixDensity: 0.5 });
    // Newest first; the fix 170 hours after the revert is not a follow-up.
    expect(top?.samples.map((sample) => sample.subject)).toEqual(["fix(server): reconnect for real", 'Revert "fix(server): reconnect again (#2)"', "fix(server): reconnect again (#2)", "fix(server): reconnect (#1)"]);
    expect(top?.samples[3]).toMatchObject({ pr: 1 });
    expect(second).toMatchObject({ id: "packages/contracts/src/rpc.ts", fixCount: 2, revertCount: 1, followUpFixes: 1 });
    // README.md is not code; the formatting commit counts toward totals but adds no fixes.
    expect(result.hotspots.files.map((spot) => spot.id)).not.toContain("README.md");
    expect(result.hotspots.workspaces[0]).toMatchObject({ id: "workspace:server", fixCount: 3, revertCount: 1 });
    // At most three entities per defining file.
    expect(result.hotspots.entities.map((spot) => spot.id)).toEqual([makeEntityId("rpc", "a"), makeEntityId("rpc", "b"), makeEntityId("rpc", "c")]);
  });

  it("pairs files that change together (≥3 commits, ≥50%) and flags hidden coupling", () => {
    const pair = result.coChanges.find((item) => item.scope === "file");
    expect(pair).toMatchObject({ a: "apps/server/src/ws.ts", b: "packages/contracts/src/rpc.ts", coChangeCount: 4, commitsA: 6, commitsB: 4, confidence: 1, hiddenCoupling: true });
    expect(pair?.samples).toHaveLength(4);
    // handlers.ts + rpc.ts changed together once: below the threshold. Large commits are ignored.
    expect(result.coChanges.filter((item) => item.scope === "file")).toHaveLength(1);
    const workspaces = result.coChanges.find((item) => item.scope === "workspace");
    expect(workspaces).toMatchObject({ a: "workspace:contracts", b: "workspace:server", coChangeCount: 4, hiddenCoupling: false });
  });

  it("is deterministic", () => {
    const again = analyzeChanges({ records: log, isFile: (path) => CODE_FILE.test(path), workspaceOf, entitiesByFile: new Map(), fileImports: imports, workspaceDeps: new Map() });
    expect(again.hotspots.files).toEqual(result.hotspots.files);
    expect(again.coChanges.find((item) => item.scope === "file")).toEqual(result.coChanges.find((item) => item.scope === "file"));
  });
});

describe("image sizes", () => {
  it("reads PNG, JPEG, and WebP headers", () => {
    expect(imageSize(makePng(64, 40))).toEqual({ width: 64, height: 40 });
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x04, 0x00, 0x00, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x01, 0x90, 0x02, 0x80, 0x03, 0x00, 0x00]);
    expect(imageSize(jpeg)).toEqual({ width: 640, height: 400 });
    const webp = Buffer.alloc(30);
    webp.write("RIFF", 0, "ascii");
    webp.write("WEBP", 8, "ascii");
    webp.write("VP8X", 12, "ascii");
    webp.writeUIntLE(1279, 24, 3);
    webp.writeUIntLE(799, 27, 3);
    expect(imageSize(webp)).toEqual({ width: 1280, height: 800 });
    expect(imageSize(Buffer.from("not an image"))).toBeUndefined();
  });
});

describe("git change log and visual flow ingestion", () => {
  let root: string;
  let repo: string;
  let head: string;
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: repo, encoding: "utf8", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t", GIT_AUTHOR_DATE: "2026-01-01T00:00:00Z", GIT_COMMITTER_DATE: "2026-01-01T00:00:00Z", GIT_CONFIG_NOSYSTEM: "1", HOME: root } }).trim();

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), "everdoc-visuals-"));
    repo = join(root, "repo");
    mkdirSync(join(repo, "docs/screens"), { recursive: true });
    writeFileSync(join(repo, "a.ts"), "export const a = 1;\n");
    writeFileSync(join(repo, "docs/screens/home-light.png"), makePng(80, 50, [250, 250, 250]));
    writeFileSync(join(repo, "docs/screens/home-dark.png"), makePng(80, 50, [20, 20, 30]));
    git("init", "-q", "-b", "main");
    git("add", "-A");
    git("commit", "-q", "-m", "feat: start");
    writeFileSync(join(repo, "a.ts"), "export const a = 2;\n");
    git("commit", "-qam", "fix: a (#3)");
    head = git("rev-parse", "HEAD");
    // Outside the repository, next to the config.
    writeFileSync(join(root, "settings.png"), makePng(40, 30));
  });

  afterAll(() => rmSync(root, { recursive: true, force: true }));

  it("reads non-merge commits with their files, newest first", () => {
    const log = readChangeLog(repo, head, 10);
    expect(log.map((record) => [record.subject, record.files])).toEqual([
      ["fix: a (#3)", ["a.ts"]],
      ["feat: start", ["a.ts", "docs/screens/home-dark.png", "docs/screens/home-light.png"]],
    ]);
  });

  it("copies repository and config-relative screenshots under content-hashed names", async () => {
    const workDir = join(root, ".everdoc");
    const diagnostics: Diagnostic[] = [];
    const route: RefEntity = { id: makeEntityId("route", "/settings"), kind: "route", name: "/settings", path: "/settings", source: { path: "a.ts" } };
    const flows = await ingestVisualFlows({
      flows: [
        {
          id: "tour",
          title: "Tour",
          steps: [
            { id: "home", title: "Home", caption: "Start", route: "/", image: { light: "docs/screens/home-light.png", dark: "docs/screens/home-dark.png" } },
            { id: "settings", title: "Settings", linkedEntity: "/settings", image: "settings.png" },
            { id: "gone", title: "Gone", image: "missing.png" },
            { id: "odd", title: "Odd", linkedEntity: "rpc:nope", image: "settings.png" },
          ],
        },
        { id: "live", title: "Live", capture: { readyUrl: "http://127.0.0.1:1", steps: [{ id: "x", title: "X" }] } },
      ],
      channel: "stable",
      commit: head,
      repoDir: repo,
      configDir: root,
      workDir,
      entities: [route],
      report: (diagnostic) => diagnostics.push(diagnostic),
    });
    expect(flows).toHaveLength(1);
    const [flow] = flows;
    expect(flow?.source).toBe("static");
    expect(flow?.steps.map((step) => step.id)).toEqual(["home", "settings", "odd"]);
    const home = flow?.steps[0];
    expect(home?.images.light).toMatchObject({ width: 80, height: 50 });
    expect(home?.images.light?.path).toMatch(/^tour\/home\.light\.[0-9a-f]{12}\.png$/);
    expect(home?.images.dark?.hash).not.toBe(home?.images.light?.hash);
    expect(flow?.steps[1]).toMatchObject({ linkedEntity: route.id, images: { light: { width: 40, height: 30 } } });
    expect(flow?.steps[2]?.linkedEntity).toBeUndefined();
    const files = readdirSync(join(visualsDir(workDir, "stable"), "tour")).sort();
    expect(files).toHaveLength(4);
    expect(readFileSync(join(visualsDir(workDir, "stable"), home?.images.light?.path as string)).equals(readFileSync(join(repo, "docs/screens/home-light.png")))).toBe(true);
    expect(diagnostics.map((diagnostic) => diagnostic.code).sort()).toEqual(["visual/missing-image", "visual/not-captured", "visual/unknown-entity"]);

    // everdoc capture's manifest feeds capture flows; stale assets are replaced.
    mkdirSync(join(workDir, "captures", "_all", "live"), { recursive: true });
    writeFileSync(join(workDir, "captures", "_all", "live", "x.dark.png"), makePng(32, 20));
    writeFileSync(join(workDir, "captures", "manifest.json"), JSON.stringify({ version: 1, flows: { live: { "*": { x: { dark: "captures/_all/live/x.dark.png" } } } } }));
    const captured = await ingestVisualFlows({ flows: [{ id: "live", title: "Live", capture: { readyUrl: "http://127.0.0.1:1", steps: [{ id: "x", title: "X", caption: "Captured" }] } }], channel: "stable", commit: head, repoDir: repo, configDir: root, workDir, entities: [], report: () => {} });
    expect(captured[0]).toMatchObject({ id: "live", source: "capture", steps: [{ id: "x", caption: "Captured", images: { dark: { width: 32, height: 20 } } }] });
    expect(existsSync(join(visualsDir(workDir, "stable"), "tour"))).toBe(false);
  });

  it("reads committed captures from capture.dir: recompressed copies first, a channel's own folder over the shared one", async () => {
    const workDir = join(root, ".everdoc-dir");
    const dir = join(root, "visuals", "live");
    mkdirSync(join(dir, "nightly"), { recursive: true });
    const webp = Buffer.alloc(30);
    webp.write("RIFF", 0, "ascii");
    webp.write("WEBP", 8, "ascii");
    webp.write("VP8X", 12, "ascii");
    webp.writeUIntLE(1279, 24, 3);
    webp.writeUIntLE(799, 27, 3);
    writeFileSync(join(dir, "home.dark.png"), makePng(40, 25));
    writeFileSync(join(dir, "home.dark.webp"), webp);
    writeFileSync(join(dir, "home.light.png"), makePng(40, 25, [250, 250, 250]));
    writeFileSync(join(dir, "nightly", "home.light.png"), makePng(48, 30));
    const flows = [{ id: "live", title: "Live", capture: { readyUrl: "http://127.0.0.1:1", dir: "visuals/live", steps: [{ id: "home", title: "Home" }, { id: "later", title: "Not captured yet" }] } }];
    const ingest = (channel: string, diagnostics: Diagnostic[] = []) => ingestVisualFlows({ flows, channel, commit: head, repoDir: repo, configDir: root, workDir, entities: [], report: (diagnostic) => diagnostics.push(diagnostic) });

    const [stable] = await ingest("stable");
    expect(stable).toMatchObject({ id: "live", source: "capture", steps: [{ id: "home", images: { dark: { width: 1280, height: 800 }, light: { width: 40, height: 25 } } }] });
    expect(stable?.steps).toHaveLength(1);
    expect(stable?.steps[0]?.images.dark?.path).toMatch(/^live\/home\.dark\.[0-9a-f]{12}\.webp$/);
    const [nightly] = await ingest("nightly");
    expect(nightly?.steps[0]?.images).toMatchObject({ dark: { width: 1280 }, light: { width: 48, height: 30 } });

    // Nothing captured yet: the flow is skipped with a hint, not an error.
    const diagnostics: Diagnostic[] = [];
    const empty = await ingestVisualFlows({ flows: [{ ...flows[0]!, capture: { ...flows[0]!.capture, dir: "visuals/none" } }], channel: "stable", commit: head, repoDir: repo, configDir: root, workDir, entities: [], report: (diagnostic) => diagnostics.push(diagnostic) });
    expect(empty).toEqual([]);
    expect(diagnostics.map((diagnostic) => diagnostic.code)).toEqual(["visual/not-captured"]);
  });
});
