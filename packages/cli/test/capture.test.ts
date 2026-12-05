import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { imageSize, visualsDir } from "@everdoc/engine";
import type { Snapshot } from "@everdoc/ir";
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
  if (req.url === "/about") return res.end(page("<h1>About</h1><p>Everdoc capture fixture.</p>"));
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
  root = mkdtempSync(join(tmpdir(), "everdoc-capture-"));
  repo = join(root, "repo");
  workDir = join(root, ".everdoc");
  port = await freePort();
  mkdirSync(join(repo, "src"), { recursive: true });
  writeFileSync(join(repo, "package.json"), JSON.stringify({ name: "capture-app", version: "1.0.0" }));
  writeFileSync(join(repo, "src/index.ts"), "export const app = 1;\n");
  writeFileSync(join(repo, "server.mjs"), SERVER);
  writeFileSync(
    join(repo, "everdoc.config.ts"),
    `import { defineConfig } from "@everdoc/sdk";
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

describe("everdoc capture (Playwright)", () => {
  it("loads Playwright on demand, with an install hint when it is missing", async () => {
    expect(typeof (await loadPlaywright()).chromium.launch).toBe("function");
    expect(PLAYWRIGHT_MISSING).toMatch(/npm i -D playwright/);
    const { config } = await (await import("@everdoc/engine")).loadConfig(join(repo, "everdoc.config.ts"));
    await expect(runCapture({ config, workDir: join(root, "unused"), playwright: async () => Promise.reject(new Error(PLAYWRIGHT_MISSING)) })).rejects.toThrow(/optional dependency/);
  });

  it("boots startCommand, replays steps in light and dark, writes 2x PNGs and a manifest, and stops the app", async () => {
    // A recompressed copy left by an earlier capture.
    mkdirSync(join(repo, "screens/committed"), { recursive: true });
    writeFileSync(join(repo, "screens/committed/home.light.webp"), "stale");
    const lines: string[] = [];
    const code = await main(["capture", "--config", join(repo, "everdoc.config.ts"), "--work-dir", workDir], { out: (text) => lines.push(text), err: (text) => lines.push(text) });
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

  it("feeds everdoc extract: the snapshot gets the captured storyboard with hashed assets", async () => {
    const out = join(root, "out");
    const lines: string[] = [];
    const code = await main(["extract", "--config", join(repo, "everdoc.config.ts"), "--local-repo", repo, "--out", out, "--work-dir", workDir, "--quiet"], { out: (text) => lines.push(text), err: (text) => lines.push(text) });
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

/** An app whose route table Everdoc extracts (TanStack file routes), served with every way a screen can fail to render. */
const DISCOVER_SERVER = `
import { createServer } from "node:http";
const page = (body, script = "") => \`<!doctype html><html><head><meta charset="utf-8"><title>Acme</title><style>
  body { margin: 0; font: 16px system-ui; background: #ffffff; color: #111111; }
  @media (prefers-color-scheme: dark) { body { background: #101014; color: #f4f4f5; } }
  main { padding: 32px; }
</style></head><body>\${body}\${script}</body></html>\`;
const screen = (title) => page(\`<main><h1>\${title}</h1><p>The \${title} screen of the Acme fixture app, with enough text to count as rendered.</p></main>\`);
createServer((req, res) => {
  const url = new URL(req.url, "http://localhost");
  const signedIn = (req.headers.cookie ?? "").includes("session=1");
  const send = (status, html, headers = {}) => { res.writeHead(status, { "content-type": "text/html; charset=utf-8", ...headers }); res.end(html); };
  switch (url.pathname) {
    case "/": return send(200, screen("Home"));
    case "/login": return send(200, screen("Signed in"), url.searchParams.has("ok") ? { "set-cookie": "session=1; Path=/" } : {});
    case "/about": return send(200, screen("About"));
    case "/users/ada": return send(200, screen("Ada Lovelace"));
    case "/settings": return send(302, "", { location: "/settings/general" });
    case "/settings/general": return send(200, screen("General settings"));
    case "/settings/profile": return signedIn ? send(200, screen("Profile")) : send(302, "", { location: "/login" });
    case "/settings/beta": return send(200, page('<div id="root"></div>'));
    case "/settings/crash": return send(200, page('<div id="root"></div>', '<script>document.getElementById("root").innerHTML = "<h1>Something went wrong</h1>"; throw new Error("boom");</script>'));
    default: return send(404, screen("Not found"));
  }
}).listen(Number(process.argv[2]), "127.0.0.1");
`;

describe("everdoc capture: discover from routes (Playwright)", () => {
  let app: string;
  let appWork: string;
  let appPort: number;
  const config = (exclude: string[]) => `import { defineConfig } from "@everdoc/sdk";
export default defineConfig({
  repo: ".",
  channels: { main: { branch: "main" } },
  visualFlows: [
    {
      id: "screens",
      title: "Screens",
      discover: {
        from: "routes",
        exclude: ${JSON.stringify(exclude)},
        routeParams: { userId: "ada" },
        setup: { url: "http://127.0.0.1:${appPort}/login?ok=1", actions: [{ type: "wait", selector: "h1" }] },
        settleMs: 100,
        startCommand: "node server.mjs ${appPort}",
        readyUrl: "http://127.0.0.1:${appPort}/",
        readyTimeoutMs: 20000,
        viewport: { width: 640, height: 400 },
        themes: ["light", "dark"],
        dir: "visuals/routes",
      },
    },
  ],
});
`;

  beforeAll(async () => {
    app = join(root, "discover-app");
    appWork = join(root, ".everdoc-discover");
    appPort = await freePort();
    mkdirSync(join(app, "src/routes"), { recursive: true });
    writeFileSync(join(app, "package.json"), JSON.stringify({ name: "acme-web", version: "1.0.0", dependencies: { "@tanstack/react-router": "^1.0.0" } }));
    for (const file of ["__root", "index", "about", "login", "settings", "settings.general", "settings.profile", "settings.billing", "settings.beta", "settings.crash", "users.$userId", "docs.$"]) {
      writeFileSync(join(app, "src/routes", `${file}.tsx`), `export const Route = createFileRoute("${file}")({ component: () => null });\n`);
    }
    writeFileSync(join(app, "server.mjs"), DISCOVER_SERVER);
    writeFileSync(join(app, "everdoc.config.ts"), config(["/login"]));
    const env = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t", GIT_CONFIG_NOSYSTEM: "1", HOME: root };
    for (const args of [["init", "-q", "-b", "main"], ["add", "-A"], ["commit", "-q", "-m", "feat: app"]]) execFileSync("git", args, { cwd: app, env, stdio: "pipe" });
  });

  const capture = async () => {
    const lines: string[] = [];
    const code = await main(["capture", "--config", join(app, "everdoc.config.ts"), "--work-dir", appWork, "--local-repo", app], { out: (text) => lines.push(text), err: (text) => lines.push(text) });
    return { code, log: lines.join("\n") };
  };
  const shot = (flow: string, step: string, theme: string) => join(app, "visuals/routes", flow, `${step}.${theme}.png`);

  it("extracts the route table, visits every static route, skips the screens that don't render, and writes discovered.json", async () => {
    // A screenshot left by an earlier capture of a route that is now skipped.
    mkdirSync(join(app, "visuals/routes/settings"), { recursive: true });
    writeFileSync(join(app, "visuals/routes/settings/beta.light.webp"), "stale");
    const { code, log } = await capture();
    expect(code, log).toBe(0);
    expect(log).toContain("capture: screens — 9 static routes in 2 walkthroughs from main");
    expect(log).toContain("Settings (6), Screens (3)");
    expect(log).toContain("capture: screens skips /docs/*: parameterized (no routeParams value for *)");
    expect(log).toContain("capture: screens skipped /settings (light): redirected to /settings/general");
    expect(log).toContain("capture: screens skipped /settings/billing (light): HTTP 404");
    expect(log).toMatch(/capture: screens skipped \/settings\/beta \(light\): blank screen \(0 characters of visible text, minimum 40\)/);
    expect(log).toContain('capture: screens skipped /settings/crash (light): error screen ("Something went wrong"); uncaught error: boom');
    expect(log).toMatch(/capture: screens discovered 5 screens in 2 walkthroughs \(6 routes skipped\) → .*visuals\/routes\/discovered\.json/);
    expect(log).toMatch(/capture: 10 screenshots of 1 visual flow/);

    const manifest = JSON.parse(readFileSync(join(app, "visuals/routes/discovered.json"), "utf8"));
    expect(manifest.flow).toBe("screens");
    expect(manifest.source).toMatchObject({ channel: "main" });
    expect(manifest.flows.map((flow: { id: string; title: string; steps: Array<{ id: string; route: string; themes: string[] }> }) => [flow.id, flow.title, flow.steps.map((step) => `${step.id}=${step.route}:${step.themes.join("+")}`)])).toEqual([
      ["settings", "Settings", ["general=/settings/general:dark+light", "profile=/settings/profile:dark+light"]],
      ["screens", "Screens", ["home=/:dark+light", "about=/about:dark+light", "users-ada=/users/ada:dark+light"]],
    ]);
    expect(manifest.flows[0].steps[1]).toMatchObject({ title: "Profile", linkedEntity: expect.stringMatching(/^route:.*\/settings\/profile$/), caption: expect.stringContaining("src/routes/settings.profile.tsx") });
    expect(manifest.skipped).toEqual([
      { route: "/docs/*", reason: "parameterized", detail: "no routeParams value for *" },
      { route: "/login", reason: "excluded", detail: "/login" },
      { route: "/settings", reason: "redirect", detail: "/settings/general" },
      { route: "/settings/beta", reason: "blank" },
      { route: "/settings/billing", reason: "http-error", detail: "404" },
      { route: "/settings/crash", reason: "error-screen" },
    ]);
    for (const [flow, step] of [["settings", "general"], ["settings", "profile"], ["screens", "home"], ["screens", "about"], ["screens", "users-ada"]] as const) for (const theme of ["light", "dark"]) expect(existsSync(shot(flow, step, theme)), `${flow}/${step}.${theme}`).toBe(true);
    expect(imageSize(readFileSync(shot("settings", "profile", "dark")))).toEqual({ width: 1280, height: 800 });
    expect(digest(shot("settings", "profile", "light"))).not.toBe(digest(shot("settings", "general", "light")));
    expect(digest(shot("screens", "about", "light"))).not.toBe(digest(shot("screens", "about", "dark")));
    expect(existsSync(join(app, "visuals/routes/settings/beta.light.webp"))).toBe(false);
    // Deterministic: an unchanged app writes the same manifest byte for byte.
    const first = readFileSync(join(app, "visuals/routes/discovered.json"), "utf8");
    expect((await capture()).code).toBe(0);
    expect(readFileSync(join(app, "visuals/routes/discovered.json"), "utf8")).toBe(first);
    await expect(fetch(`http://127.0.0.1:${appPort}/`, { signal: AbortSignal.timeout(2000) })).rejects.toThrow();
  }, 180_000);

  it("removes screenshots of routes that are no longer captured, and feeds everdoc extract", async () => {
    writeFileSync(join(app, "everdoc.config.ts"), config(["/login", "/about"]));
    const { code, log } = await capture();
    expect(code, log).toBe(0);
    expect(existsSync(shot("screens", "about", "light"))).toBe(false);
    expect(existsSync(shot("screens", "home", "light"))).toBe(true);

    const out = join(root, "discover-out");
    const lines: string[] = [];
    const extracted = await main(["extract", "--config", join(app, "everdoc.config.ts"), "--local-repo", app, "--out", out, "--work-dir", appWork, "--quiet"], { out: (text) => lines.push(text), err: (text) => lines.push(text) });
    expect(extracted, lines.join("\n")).toBe(0);
    const snapshot = JSON.parse(readFileSync(join(out, "main", "snapshot.json"), "utf8")) as Snapshot;
    const routes = new Map(snapshot.entities.filter((entity) => entity.kind === "route").map((entity) => [entity.path, entity.id]));
    expect(snapshot.visualFlows?.map((flow) => [flow.id, flow.source, flow.steps.map((step) => step.id)])).toEqual([
      ["settings", "discover", ["general", "profile"]],
      ["screens", "discover", ["home", "users-ada"]],
    ]);
    const profile = snapshot.visualFlows?.[0]?.steps[1];
    expect(profile).toMatchObject({ title: "Profile", route: "/settings/profile", linkedEntity: routes.get("/settings/profile"), images: { light: { width: 1280, height: 800 }, dark: { width: 1280, height: 800 } } });
    expect(snapshot.visualFlows?.[1]?.steps[1]?.linkedEntity).toBe(routes.get("/users/:userId"));
    expect(existsSync(join(visualsDir(appWork, "main"), profile?.images.light?.path as string))).toBe(true);
    expect(snapshot.diagnostics.filter((diagnostic) => diagnostic.code.startsWith("visual/"))).toEqual([]);
  }, 180_000);

  it("--skip-extract needs an existing snapshot, and --flow names a capture or discover flow", async () => {
    const lines: string[] = [];
    const missing = await main(["capture", "--config", join(app, "everdoc.config.ts"), "--work-dir", join(root, "nowhere"), "--skip-extract"], { out: (text) => lines.push(text), err: (text) => lines.push(text) });
    expect(missing).toBe(1);
    expect(lines.join("\n")).toMatch(/--skip-extract: .*main\/snapshot\.json not found \(run everdoc extract --channel main first\)/);
    lines.length = 0;
    expect(await main(["capture", "--config", join(app, "everdoc.config.ts"), "--flow", "nope"], { out: (text) => lines.push(text), err: (text) => lines.push(text) })).toBe(1);
    expect(lines.join("\n")).toContain('No visual flow "nope" with a capture or discover block in the config');
  });
});
