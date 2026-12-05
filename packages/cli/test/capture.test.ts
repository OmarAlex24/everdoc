import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { imageSize, visualsDir } from "@groundtruth/engine";
import type { Snapshot } from "@groundtruth/ir";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { isRoutePattern } from "../src/capture.js";
import { loadPlaywright, main, PLAYWRIGHT_MISSING, runCapture } from "../src/index.js";

/** A tiny app: a home page whose button reveals a panel, an about page, and light/dark styles. */
const SERVER = `
import { createServer } from "node:http";
const page = (body) => \`<!doctype html><html><head><meta charset="utf-8"><style>
  body { margin: 0; font: 16px system-ui; background: #ffffff; color: #111111; }
  @media (prefers-color-scheme: dark) { body { background: #101014; color: #f4f4f5; } }
  main { padding: 32px; } #panel { display: none; margin-top: 16px; padding: 16px; border: 1px solid #888; }
  #panel.open { display: block; }
</style></head><body><main>\${body}</main></body></html>\`;
createServer((req, res) => {
  res.setHeader("content-type", "text/html; charset=utf-8");
  if (req.url === "/about") return res.end(page("<h1>About</h1><p>Groundtruth capture fixture.</p>"));
  if (req.url !== "/") { res.statusCode = 404; return res.end(page("<h1>Not found</h1>")); }
  res.end(page('<h1>Home</h1><button id="open" onclick="document.getElementById(\\'panel\\').classList.add(\\'open\\')">Open</button><div id="panel">Panel</div>'));
}).listen(Number(process.argv[2]), "127.0.0.1");
`;

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close(() => resolve(typeof address === "object" && address ? address.port : 0));
    });
  });
}

const digest = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");

let root: string;
let repo: string;
let workDir: string;
let port: number;

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), "grt-capture-"));
  repo = join(root, "repo");
  workDir = join(root, ".gt");
  port = await freePort();
  mkdirSync(join(repo, "src"), { recursive: true });
  writeFileSync(join(repo, "package.json"), JSON.stringify({ name: "capture-app", version: "1.0.0" }));
  writeFileSync(join(repo, "src/index.ts"), "export const app = 1;\n");
  writeFileSync(join(repo, "server.mjs"), SERVER);
  writeFileSync(
    join(repo, "groundtruth.config.ts"),
    `import { defineConfig } from "@groundtruth/sdk";
export default defineConfig({
  repo: ".",
  channels: { main: { branch: "main" } },
  visualFlows: [
    {
      id: "tour",
      title: "Tour",
      description: "Open the panel, then read about the app.",
      capture: {
        startCommand: "node server.mjs ${port}",
        readyUrl: "http://127.0.0.1:${port}/",
        readyTimeoutMs: 20000,
        viewport: { width: 640, height: 400 },
        themes: ["light", "dark"],
        steps: [
          { id: "home", title: "Home" },
          { id: "open", title: "Panel open", caption: "Click Open.", actions: [{ type: "click", selector: "#open" }, { type: "wait", selector: "#panel.open" }] },
          { id: "about", title: "About", route: "/about", selector: "main" },
        ],
      },
    },
    {
      id: "committed",
      title: "Committed",
      capture: {
        startCommand: "node server.mjs ${port}",
        readyUrl: "http://127.0.0.1:${port}/",
        readyTimeoutMs: 20000,
        viewport: { width: 640, height: 400 },
        dir: "screens/committed",
        steps: [
          { id: "home", title: "Home" },
          { id: "detail", title: "Detail", route: "/items/:id" },
        ],
      },
    },
  ],
});
`,
  );
  const env = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t", GIT_CONFIG_NOSYSTEM: "1", HOME: root };
  for (const args of [["init", "-q", "-b", "main"], ["add", "-A"], ["commit", "-q", "-m", "feat: app"]]) execFileSync("git", args, { cwd: repo, env, stdio: "pipe" });
});

afterAll(() => {
  if (root) rmSync(root, { recursive: true, force: true });
});

describe("route patterns", () => {
  it("recognizes parameter segments in common router syntaxes", () => {
    for (const route of ["/users/:id", "/$environmentId/$threadId", "/docs/[slug]", "/files/*"]) expect(isRoutePattern(route), route).toBe(true);
    for (const route of ["/", "/settings/general", "/a:b", "/price$"]) expect(isRoutePattern(route), route).toBe(false);
  });
});

describe("grt capture (Playwright)", () => {
  it("loads Playwright on demand, with an install hint when it is missing", async () => {
    expect(typeof (await loadPlaywright()).chromium.launch).toBe("function");
    expect(PLAYWRIGHT_MISSING).toMatch(/npm i -D playwright/);
    const { config } = await (await import("@groundtruth/engine")).loadConfig(join(repo, "groundtruth.config.ts"));
    await expect(runCapture({ config, workDir: join(root, "unused"), playwright: async () => Promise.reject(new Error(PLAYWRIGHT_MISSING)) })).rejects.toThrow(/optional dependency/);
  });

  it("boots startCommand, replays steps in light and dark, writes 2x PNGs and a manifest, and stops the app", async () => {
    // A recompressed copy left by an earlier capture.
    mkdirSync(join(repo, "screens/committed"), { recursive: true });
    writeFileSync(join(repo, "screens/committed/home.light.webp"), "stale");
    const lines: string[] = [];
    const code = await main(["capture", "--config", join(repo, "groundtruth.config.ts"), "--work-dir", workDir], { out: (text) => lines.push(text), err: (text) => lines.push(text) });
    expect(code, lines.join("\n")).toBe(0);
    expect(lines.join("\n")).toMatch(/capture: 8 screenshots of 2 visual flows → .*manifest\.json, .*screens\/committed/);
    const shot = (step: string, theme: string) => join(workDir, "captures", "_all", "tour", `${step}.${theme}.png`);
    for (const step of ["home", "open", "about"]) for (const theme of ["light", "dark"]) expect(existsSync(shot(step, theme)), `${step}.${theme}`).toBe(true);
    expect(imageSize(readFileSync(shot("home", "light")))).toEqual({ width: 1280, height: 800 });
    // Element screenshot of <main> only, still at 2x.
    expect(imageSize(readFileSync(shot("about", "dark")))?.width).toBe(1280);
    expect(digest(shot("home", "light"))).not.toBe(digest(shot("home", "dark")));
    expect(digest(shot("home", "light"))).not.toBe(digest(shot("open", "light")));
    const manifest = JSON.parse(readFileSync(join(workDir, "captures", "manifest.json"), "utf8"));
    expect(manifest).toEqual({
      version: 1,
      flows: {
        tour: {
          "*": {
            home: { light: "captures/_all/tour/home.light.png", dark: "captures/_all/tour/home.dark.png" },
            open: { light: "captures/_all/tour/open.light.png", dark: "captures/_all/tour/open.dark.png" },
            about: { light: "captures/_all/tour/about.light.png", dark: "captures/_all/tour/about.dark.png" },
          },
        },
      },
    });
    // capture.dir: screenshots land next to the config (not in the manifest), and stale copies go.
    const committed = (step: string) => join(repo, "screens/committed", `${step}.light.png`);
    expect(existsSync(committed("home")) && existsSync(committed("detail"))).toBe(true);
    expect(existsSync(join(repo, "screens/committed/home.light.webp"))).toBe(false);
    // A route pattern labels the step without opening the literal URL (which would render "Not found").
    expect(digest(committed("detail"))).toBe(digest(committed("home")));
    // The app started by startCommand was terminated.
    await expect(fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(2000) })).rejects.toThrow();
  }, 120_000);

  it("feeds grt extract: the snapshot gets the captured storyboard with hashed assets", async () => {
    const out = join(root, "out");
    const lines: string[] = [];
    const code = await main(["extract", "--config", join(repo, "groundtruth.config.ts"), "--local-repo", repo, "--out", out, "--work-dir", workDir, "--quiet"], { out: (text) => lines.push(text), err: (text) => lines.push(text) });
    expect(code, lines.join("\n")).toBe(0);
    const snapshot = JSON.parse(readFileSync(join(out, "main", "snapshot.json"), "utf8")) as Snapshot;
    const [flow, committed] = snapshot.visualFlows ?? [];
    expect(flow).toMatchObject({ id: "tour", title: "Tour", source: "capture" });
    expect(committed).toMatchObject({ id: "committed", source: "capture", steps: [{ id: "home", images: { light: { width: 1280, height: 800 } } }, { id: "detail", route: "/items/:id" }] });
    expect(flow?.steps.map((step) => [step.id, Object.keys(step.images).sort()])).toEqual([
      ["home", ["dark", "light"]],
      ["open", ["dark", "light"]],
      ["about", ["dark", "light"]],
    ]);
    expect(flow?.steps[1]?.caption).toBe("Click Open.");
    expect(flow?.steps[2]?.route).toBe("/about");
    const image = flow?.steps[0]?.images.light;
    expect(image).toMatchObject({ width: 1280, height: 800 });
    expect(existsSync(join(visualsDir(workDir, "main"), image?.path as string))).toBe(true);
    expect(snapshot.insights?.readingOrder).toBeDefined();
  }, 120_000);
});
