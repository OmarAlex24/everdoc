import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import {
  ANY_CHANNEL,
  isRoutePattern,
  CAPTURE_EXTENSIONS,
  CAPTURE_MANIFEST,
  classifyScreen,
  DISCOVERED_MANIFEST,
  planDiscovery,
  readCaptureManifest,
  readDiscoveredManifest,
  stringifyDiscoveredManifest,
  type DiscoveredManifest,
  type DiscoverPlan,
  type DiscoverSkip,
} from "@everdoc/engine";
import type { Snapshot, VisualTheme } from "@everdoc/ir";
import type { ResolvedConfig, VisualCaptureAction, VisualCaptureConfig, VisualCaptureStep, VisualDiscoverConfig, VisualFlowConfig, VisualThemeName } from "@everdoc/sdk";

export { isRoutePattern } from "@everdoc/engine";

/** The slice of Playwright's API `everdoc capture` uses (kept local so Playwright stays an optional peer). */
interface PwLocator {
  screenshot(options: { path: string; animations?: "disabled" }): Promise<unknown>;
}
interface PwResponse {
  status(): number;
}
interface PwPage {
  goto(url: string, options?: { waitUntil?: "load" | "networkidle" }): Promise<PwResponse | null | unknown>;
  url(): string;
  evaluate<T>(expression: string): Promise<T>;
  on(event: "pageerror", listener: (error: Error) => void): unknown;
  click(selector: string): Promise<void>;
  fill(selector: string, value: string): Promise<void>;
  keyboard: { press(key: string): Promise<void> };
  waitForSelector(selector: string): Promise<unknown>;
  waitForTimeout(ms: number): Promise<void>;
  locator(selector: string): PwLocator;
  screenshot(options: { path: string; fullPage?: boolean; animations?: "disabled" }): Promise<unknown>;
}
interface PwContext {
  newPage(): Promise<PwPage>;
  close(): Promise<void>;
}
interface PwBrowser {
  newContext(options: { viewport: { width: number; height: number }; colorScheme: VisualThemeName; deviceScaleFactor: number; reducedMotion: "reduce" }): Promise<PwContext>;
  close(): Promise<void>;
}
export interface PlaywrightModule {
  chromium: { launch(options: { headless: boolean; channel?: string; executablePath?: string }): Promise<PwBrowser> };
}

export const PLAYWRIGHT_MISSING = "everdoc capture needs Playwright, an optional dependency: install it next to Everdoc (`npm i -D playwright` or `pnpm add -D playwright`), then `npx playwright install chromium`";

/** Loads `playwright` (or `playwright-core`) on demand; a clear error when neither is installed. */
export async function loadPlaywright(): Promise<PlaywrightModule> {
  for (const name of ["playwright", "playwright-core"]) {
    try {
      const mod = (await import(name)) as Partial<PlaywrightModule> & { default?: Partial<PlaywrightModule> };
      const chromium = mod.chromium ?? mod.default?.chromium;
      if (chromium) return { chromium };
    } catch (error) {
      const code = (error as { code?: string }).code;
      if (code !== "ERR_MODULE_NOT_FOUND" && code !== "MODULE_NOT_FOUND") throw error;
    }
  }
  throw new Error(PLAYWRIGHT_MISSING);
}

export interface CaptureOptions {
  config: ResolvedConfig;
  workDir: string;
  /** Record the screenshots for this channel only (default: every channel without its own). */
  channel?: string;
  /** Capture only these visual flow IDs (default: every flow with a `capture` or `discover` block). */
  flows?: readonly string[];
  /**
   * Snapshot of a channel, for `discover` flows (their routes come from its `route` entities);
   * `everdoc capture` extracts the channel first. Required when the config has a `discover` flow.
   */
  loadSnapshot?: (channel: string) => Promise<Snapshot>;
  log?: (message: string) => void;
  /** Override the Playwright loader (tests). */
  playwright?: () => Promise<PlaywrightModule>;
}

export interface CaptureResult {
  flows: string[];
  screenshots: string[];
  manifestPath: string;
  /** Where the screenshots went: each `capture.dir` used, and the manifest when any flow has none. */
  destinations: string[];
  /** Per `discover` flow: the walkthroughs and routes it found, and the routes it skipped. */
  discovered: Array<{ flow: string; manifestPath: string; walkthroughs: number; screens: number; skipped: number }>;
}

const DEFAULT_VIEWPORT = { width: 1280, height: 800 };
const DEFAULT_READY_TIMEOUT = 60_000;
const SETTLE_MS = 250;
const DISCOVER_SETTLE_MS = 800;

/**
 * `everdoc capture`: for every visual flow with a `capture` block, boots `startCommand` (terminated on
 * success, failure, or Ctrl-C), waits for `readyUrl`, replays each step's actions in every
 * configured theme (`prefers-color-scheme`), and writes 2x PNGs under `<workDir>/captures/` plus a
 * manifest that `everdoc extract` and `everdoc build` ingest automatically. A flow with `capture.dir`
 * writes `<dir>[/<channel>]/<step>.<theme>.png` next to the config instead, for committing.
 */
export async function runCapture(options: CaptureOptions): Promise<CaptureResult> {
  const log = options.log ?? (() => {});
  const flows = options.config.visualFlows.filter((flow) => (flow.capture || flow.discover) && (!options.flows || options.flows.includes(flow.id)));
  if (options.flows) for (const id of options.flows) if (!flows.some((flow) => flow.id === id)) throw new Error(`No visual flow "${id}" with a capture or discover block in the config`);
  if (flows.length === 0) throw new Error("No visual flow in the config has a `capture` or `discover` block");
  // Plan route discovery before anything starts: a missing snapshot fails fast.
  const plans = new Map<string, { plan: DiscoverPlan; snapshot: Snapshot }>();
  for (const flow of flows) {
    if (!flow.discover) continue;
    if (!options.loadSnapshot) throw new Error(`Visual flow "${flow.id}" discovers routes, which needs a snapshot (run it with everdoc capture)`);
    const channel = options.channel ?? defaultChannel(options.config);
    const snapshot = await options.loadSnapshot(channel);
    const workspaces = new Map(snapshot.workspaces.map((workspace) => [workspace.id, { name: workspace.name, path: workspace.path }]));
    const plan = planDiscovery(snapshot.entities, { flow, discover: flow.discover, reservedIds: options.config.visualFlows.filter((other) => other.id !== flow.id).map((other) => other.id), workspaces });
    const routes = plan.flows.reduce((sum, item) => sum + item.steps.length, 0);
    log(`capture: ${flow.id} — ${routes} static route${routes === 1 ? "" : "s"} in ${plan.flows.length} walkthrough${plan.flows.length === 1 ? "" : "s"} from ${channel} (${snapshot.meta.ref ?? snapshot.meta.commit.slice(0, 12)}): ${plan.flows.map((item) => `${item.title} (${item.steps.length})`).join(", ") || "none"}`);
    for (const skip of plan.skipped) log(`capture: ${flow.id} skips ${skip.route}: ${skip.reason}${skip.detail ? ` (${skip.detail})` : ""}`);
    plans.set(flow.id, { plan, snapshot });
  }
  const playwright = await (options.playwright ?? loadPlaywright)();
  const channelKey = options.channel ?? ANY_CHANNEL;
  const outRoot = join(options.workDir, "captures", options.channel ?? "_all");
  const manifest = readCaptureManifest(options.workDir);
  const screenshots: string[] = [];
  const destinations = new Set<string>();
  const discovered: CaptureResult["discovered"] = [];
  const cwd = options.config.configDir ?? process.cwd();

  for (const flow of flows) {
    const runner = (flow.capture ?? flow.discover) as VisualCaptureConfig | VisualDiscoverConfig;
    const app = runner.startCommand ? startApp(runner.startCommand, cwd, log) : undefined;
    const stop = () => app?.stop();
    process.once("exit", stop);
    try {
      await waitForUrl(runner.readyUrl, runner.readyTimeoutMs ?? DEFAULT_READY_TIMEOUT, app);
      log(`capture: ${flow.id} — ${runner.readyUrl} is ready`);
      const browser = await launch(playwright);
      try {
        const planned = plans.get(flow.id);
        if (flow.discover && planned) {
          const base = flow.discover.dir !== undefined ? join(resolve(cwd, flow.discover.dir), options.channel ?? "") : join(outRoot, flow.id);
          const result = await captureDiscovered({ browser, flow, discover: flow.discover, plan: planned.plan, snapshot: planned.snapshot, base, log });
          screenshots.push(...result.screenshots);
          destinations.add(base);
          discovered.push({ flow: flow.id, manifestPath: join(base, DISCOVERED_MANIFEST), walkthroughs: result.manifest.flows.length, screens: result.manifest.flows.reduce((sum, item) => sum + item.steps.length, 0), skipped: result.manifest.skipped.length });
          continue;
        }
        const capture = flow.capture as VisualCaptureConfig;
        const steps: Record<string, Partial<Record<VisualThemeName, string>>> = {};
        // A committed directory next to the config, or the work directory (recorded in the manifest).
        const flowDir = capture.dir !== undefined ? join(resolve(cwd, capture.dir), options.channel ?? "") : join(outRoot, flow.id);
        for (const theme of themesOf(capture)) {
          const context = await browser.newContext({ viewport: capture.viewport ?? DEFAULT_VIEWPORT, colorScheme: theme, deviceScaleFactor: 2, reducedMotion: "reduce" });
          try {
            const page = await context.newPage();
            let first = true;
            for (const step of capture.steps) {
              const file = join(flowDir, `${step.id}.${theme}.png`);
              mkdirSync(flowDir, { recursive: true });
              // A recompressed copy from an earlier capture would shadow the new screenshot.
              if (capture.dir !== undefined) removeCopies(flowDir, `${step.id}.${theme}`);
              await runStep(page, capture, step, first, file);
              first = false;
              (steps[step.id] ??= {})[theme] = relative(options.workDir, file).split("\\").join("/");
              screenshots.push(file);
              log(`capture: ${flow.id}/${step.id} (${theme}) → ${file}`);
            }
          } finally {
            await context.close();
          }
        }
        if (capture.dir === undefined) manifest.flows[flow.id] = { ...manifest.flows[flow.id], [channelKey]: steps };
        destinations.add(capture.dir === undefined ? join(options.workDir, "captures", CAPTURE_MANIFEST) : flowDir);
      } finally {
        await browser.close();
      }
    } finally {
      process.removeListener("exit", stop);
      await app?.stop();
    }
  }
  const manifestPath = join(options.workDir, "captures", CAPTURE_MANIFEST);
  mkdirSync(join(options.workDir, "captures"), { recursive: true });
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  return { flows: flows.map((flow) => flow.id), screenshots, manifestPath, destinations: [...destinations], discovered };
}

/** The channel captures and route discovery default to: the first compare base, else `stable`, else the first channel by name. */
export function defaultChannel(config: Pick<ResolvedConfig, "channels" | "compare">): string {
  const names = config.channels.map((channel) => channel.name);
  const first = [...config.compare.flatMap((pair) => [pair.base, pair.head]), ...(names.includes("stable") ? ["stable"] : []), ...names].find((name) => names.includes(name));
  if (!first) throw new Error("The config has no channels to discover routes from");
  return first;
}

function themesOf(runner: { themes?: VisualThemeName[] }): VisualThemeName[] {
  return runner.themes && runner.themes.length > 0 ? [...new Set(runner.themes)] : ["light"];
}

/** Deletes recompressed copies (`.webp`, `.jpg`) of a screenshot, which would shadow a new PNG. */
function removeCopies(dir: string, stem: string): void {
  for (const ext of CAPTURE_EXTENSIONS) if (ext !== ".png") rmSync(join(dir, `${stem}${ext}`), { force: true });
}

/** Text, title, and headings of the current page (a string, so the CLI needs no DOM types). */
const PROBE = `(() => ({
  text: document.body ? document.body.innerText : "",
  title: document.title,
  headings: Array.from(document.querySelectorAll("h1, h2, [role=heading]")).slice(0, 8).map((element) => (element.textContent || "").trim()).filter(Boolean),
}))()`;

const SCREENSHOT_FILE = /^(.+)\.(light|dark)\.(?:png|webp|jpe?g)$/;

/**
 * Captures the routes of a `discover` flow: every planned route in every theme, each checked with
 * {@link classifyScreen} before its screenshot. Writes `<base>/<walkthrough>/<step>.<theme>.png` and
 * `<base>/discovered.json`, and removes screenshots of routes that are gone or now skipped.
 */
async function captureDiscovered(input: { browser: PwBrowser; flow: VisualFlowConfig; discover: VisualDiscoverConfig; plan: DiscoverPlan; snapshot: Snapshot; base: string; log: (message: string) => void }): Promise<{ manifest: DiscoveredManifest; screenshots: string[] }> {
  const { browser, flow, discover, plan, base, log } = input;
  const previous = readDiscoveredManifest(base);
  const accepted = new Map<string, Set<VisualTheme>>();
  const failed = new Map<string, DiscoverSkip>();
  const screenshots: string[] = [];
  const settle = discover.settleMs ?? DISCOVER_SETTLE_MS;
  for (const theme of themesOf(discover)) {
    const context = await browser.newContext({ viewport: discover.viewport ?? DEFAULT_VIEWPORT, colorScheme: theme, deviceScaleFactor: 2, reducedMotion: "reduce" });
    try {
      const page = await context.newPage();
      const errors: string[] = [];
      page.on("pageerror", (error) => errors.push(error.message.split("\n")[0] ?? ""));
      if (discover.setup) {
        if (discover.setup.url) await page.goto(discover.setup.url, { waitUntil: "load" });
        await runActions(page, discover.setup.actions);
      }
      for (const walkthrough of plan.flows) {
        for (const step of walkthrough.steps) {
          const key = `${walkthrough.id}/${step.id}`;
          // A screen that did not render in one theme is not retried in the next.
          if (failed.has(key)) continue;
          const path = step.route.path;
          errors.length = 0;
          let verdict: ReturnType<typeof classifyScreen>;
          try {
            const response = (await page.goto(new URL(path, discover.readyUrl).href, { waitUntil: "load" })) as PwResponse | null;
            await page.waitForTimeout(settle);
            const probe = await page.evaluate<{ text: string; title: string; headings: string[] }>(PROBE);
            verdict = classifyScreen({ requested: path, finalUrl: page.url(), ...(response && typeof response.status === "function" ? { status: response.status() } : {}), ...probe }, discover);
          } catch (error) {
            verdict = { ok: false, reason: "capture-failed", message: (error as Error).message.split("\n")[0] ?? "navigation failed" };
          }
          if (!verdict.ok) {
            const uncaught = errors.length > 0 ? `; uncaught error: ${errors[0]}` : "";
            log(`capture: ${flow.id} skipped ${path} (${theme}): ${verdict.message}${uncaught}`);
            if (!accepted.has(key)) failed.set(key, { route: path, reason: verdict.reason, ...(verdict.detail ? { detail: verdict.detail } : {}) });
            continue;
          }
          const dir = join(base, walkthrough.id);
          const file = join(dir, `${step.id}.${theme}.png`);
          mkdirSync(dir, { recursive: true });
          removeCopies(dir, `${step.id}.${theme}`);
          await page.screenshot({ path: file, fullPage: false, animations: "disabled" });
          let themes = accepted.get(key);
          if (!themes) accepted.set(key, (themes = new Set()));
          themes.add(theme);
          screenshots.push(file);
          log(`capture: ${flow.id} → ${walkthrough.id}/${step.id} ${path} (${theme}) → ${file}`);
        }
      }
    } finally {
      await context.close();
    }
  }

  const manifest: DiscoveredManifest = {
    version: 1,
    flow: flow.id,
    source: { channel: input.snapshot.meta.channel ?? "", commit: input.snapshot.meta.commit, ...(input.snapshot.meta.ref ? { ref: input.snapshot.meta.ref } : {}) },
    flows: plan.flows
      .map((walkthrough) => ({
        id: walkthrough.id,
        title: walkthrough.title,
        ...(walkthrough.description ? { description: walkthrough.description } : {}),
        steps: walkthrough.steps.flatMap((step) => {
          const themes = accepted.get(`${walkthrough.id}/${step.id}`);
          return themes ? [{ id: step.id, title: step.title, caption: step.caption, route: step.route.path, linkedEntity: step.route.entity, themes: [...themes].sort() }] : [];
        }),
      }))
      .filter((walkthrough) => walkthrough.steps.length > 0),
    skipped: [...plan.skipped, ...failed.values()].sort((a, b) => (a.route < b.route ? -1 : a.route > b.route ? 1 : a.reason < b.reason ? -1 : a.reason > b.reason ? 1 : 0)),
  };
  // Screenshots of routes that are gone, or no longer render, would otherwise linger in the directory.
  const keep = new Set(manifest.flows.flatMap((walkthrough) => walkthrough.steps.flatMap((step) => step.themes.map((theme) => `${walkthrough.id}/${step.id}.${theme}`))));
  for (const id of new Set([...plan.flows.map((walkthrough) => walkthrough.id), ...(previous?.flows.map((walkthrough) => walkthrough.id) ?? [])])) {
    const dir = join(base, id);
    if (!existsSync(dir)) continue;
    for (const file of readdirSync(dir)) {
      const match = SCREENSHOT_FILE.exec(file);
      if (match && !keep.has(`${id}/${match[1]}.${match[2]}`)) rmSync(join(dir, file), { force: true });
    }
    if (readdirSync(dir).length === 0) rmdirSync(dir);
  }
  mkdirSync(base, { recursive: true });
  writeFileSync(join(base, DISCOVERED_MANIFEST), stringifyDiscoveredManifest(manifest));
  const screens = manifest.flows.reduce((sum, walkthrough) => sum + walkthrough.steps.length, 0);
  log(`capture: ${flow.id} — ${screens} screen${screens === 1 ? "" : "s"} in ${manifest.flows.length} walkthrough${manifest.flows.length === 1 ? "" : "s"} (${manifest.flows.map((walkthrough) => `${walkthrough.title}: ${walkthrough.steps.length}`).join(", ") || "none"}), ${manifest.skipped.length} route${manifest.skipped.length === 1 ? "" : "s"} skipped → ${join(base, DISCOVERED_MANIFEST)}`);
  return { manifest, screenshots };
}

async function runStep(page: PwPage, capture: VisualCaptureConfig, step: VisualCaptureStep, first: boolean, file: string): Promise<void> {
  const route = step.route !== undefined && !isRoutePattern(step.route) ? step.route : undefined;
  const target = step.url ?? (route ? new URL(route, capture.readyUrl).href : first ? capture.readyUrl : undefined);
  if (target) await page.goto(target, { waitUntil: "load" });
  await runActions(page, step.actions);
  await page.waitForTimeout(SETTLE_MS);
  if (step.selector) await page.locator(step.selector).screenshot({ path: file, animations: "disabled" });
  else await page.screenshot({ path: file, fullPage: step.fullPage ?? false, animations: "disabled" });
}

async function runActions(page: PwPage, actions: readonly VisualCaptureAction[] | undefined): Promise<void> {
  for (const action of actions ?? []) {
    if (action.type === "click") await page.click(action.selector);
    else if (action.type === "fill") await page.fill(action.selector, action.value);
    else if (action.type === "press") await page.keyboard.press(action.key);
    else if (action.selector) await page.waitForSelector(action.selector);
    else await page.waitForTimeout(action.ms ?? 500);
  }
}

/** Chromium from Playwright's download, else the system Chrome, else `EVERDOC_CHROMIUM` (an executable path). */
async function launch(playwright: PlaywrightModule): Promise<PwBrowser> {
  const executablePath = process.env["EVERDOC_CHROMIUM"];
  const attempts: Array<{ headless: boolean; channel?: string; executablePath?: string }> = executablePath ? [{ headless: true, executablePath }] : [{ headless: true }, { headless: true, channel: "chrome" }];
  let last: unknown;
  for (const attempt of attempts) {
    try {
      return await playwright.chromium.launch(attempt);
    } catch (error) {
      last = error;
    }
  }
  throw new Error(`Playwright could not start Chromium (run \`npx playwright install chromium\`, or set EVERDOC_CHROMIUM to a Chrome executable): ${(last as Error).message.split("\n")[0]}`);
}

interface RunningApp {
  child: ChildProcess;
  exited: Promise<number | null>;
  output(): string;
  stop(): Promise<void>;
}

/** Starts `command` in its own process group so the whole tree can be terminated. */
function startApp(command: string, cwd: string, log: (message: string) => void): RunningApp {
  log(`capture: starting \`${command}\``);
  const child = spawn(command, { cwd, shell: true, detached: process.platform !== "win32", stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, BROWSER: "none" } });
  let output = "";
  const collect = (chunk: Buffer) => {
    output = (output + chunk.toString()).slice(-4000);
  };
  child.stdout?.on("data", collect);
  child.stderr?.on("data", collect);
  const exited = new Promise<number | null>((resolve) => child.once("exit", (code) => resolve(code)));
  let stopped = false;
  const signal = (name: NodeJS.Signals) => {
    try {
      if (process.platform !== "win32" && child.pid) process.kill(-child.pid, name);
      else child.kill(name);
    } catch {
      // Already gone.
    }
  };
  return {
    child,
    exited,
    output: () => output,
    stop: async () => {
      if (stopped || child.exitCode !== null || child.signalCode !== null) return;
      stopped = true;
      signal("SIGTERM");
      const timer = setTimeout(() => signal("SIGKILL"), 5000);
      await exited;
      clearTimeout(timer);
    },
  };
}

/** Polls `url` until it answers any HTTP response (a startCommand that exits first is an error). */
async function waitForUrl(url: string, timeoutMs: number, app: RunningApp | undefined): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let exitCode: number | null | undefined;
  void app?.exited.then((code) => (exitCode = code));
  for (;;) {
    if (exitCode !== undefined) throw new Error(`startCommand exited (${exitCode}) before ${url} was ready:\n${app?.output().trim().split("\n").slice(-12).join("\n")}`);
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(2000), redirect: "manual" });
      await response.body?.cancel();
      return;
    } catch {
      // Not up yet.
    }
    if (Date.now() > deadline) throw new Error(`${url} did not answer within ${timeoutMs} ms${app ? `; startCommand output:\n${app.output().trim().split("\n").slice(-12).join("\n")}` : ""}`);
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
}
