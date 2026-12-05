import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { ANY_CHANNEL, CAPTURE_EXTENSIONS, CAPTURE_MANIFEST, readCaptureManifest } from "@groundtruth/engine";
import type { ResolvedConfig, VisualCaptureConfig, VisualCaptureStep, VisualThemeName } from "@groundtruth/sdk";

/** The slice of Playwright's API `grt capture` uses (kept local so Playwright stays an optional peer). */
interface PwLocator {
  screenshot(options: { path: string; animations?: "disabled" }): Promise<unknown>;
}
interface PwPage {
  goto(url: string, options?: { waitUntil?: "load" | "networkidle" }): Promise<unknown>;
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

export const PLAYWRIGHT_MISSING = "grt capture needs Playwright, an optional dependency: install it next to Groundtruth (`npm i -D playwright` or `pnpm add -D playwright`), then `npx playwright install chromium`";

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
  /** Capture only these visual flow IDs (default: every flow with a `capture` block). */
  flows?: readonly string[];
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
}

const DEFAULT_VIEWPORT = { width: 1280, height: 800 };
const DEFAULT_READY_TIMEOUT = 60_000;
const SETTLE_MS = 250;

/**
 * `grt capture`: for every visual flow with a `capture` block, boots `startCommand` (terminated on
 * success, failure, or Ctrl-C), waits for `readyUrl`, replays each step's actions in every
 * configured theme (`prefers-color-scheme`), and writes 2x PNGs under `<workDir>/captures/` plus a
 * manifest that `grt extract` and `grt build` ingest automatically. A flow with `capture.dir`
 * writes `<dir>[/<channel>]/<step>.<theme>.png` next to the config instead, for committing.
 */
export async function runCapture(options: CaptureOptions): Promise<CaptureResult> {
  const log = options.log ?? (() => {});
  const flows = options.config.visualFlows.filter((flow) => flow.capture && (!options.flows || options.flows.includes(flow.id)));
  if (options.flows) for (const id of options.flows) if (!flows.some((flow) => flow.id === id)) throw new Error(`No visual flow "${id}" with a capture block in the config`);
  if (flows.length === 0) throw new Error("No visual flow in the config has a `capture` block");
  const playwright = await (options.playwright ?? loadPlaywright)();
  const channelKey = options.channel ?? ANY_CHANNEL;
  const outRoot = join(options.workDir, "captures", options.channel ?? "_all");
  const manifest = readCaptureManifest(options.workDir);
  const screenshots: string[] = [];
  const destinations = new Set<string>();
  const cwd = options.config.configDir ?? process.cwd();

  for (const flow of flows) {
    const capture = flow.capture as VisualCaptureConfig;
    const app = capture.startCommand ? startApp(capture.startCommand, cwd, log) : undefined;
    const stop = () => app?.stop();
    process.once("exit", stop);
    try {
      await waitForUrl(capture.readyUrl, capture.readyTimeoutMs ?? DEFAULT_READY_TIMEOUT, app);
      log(`capture: ${flow.id} — ${capture.readyUrl} is ready`);
      const browser = await launch(playwright);
      try {
        const steps: Record<string, Partial<Record<VisualThemeName, string>>> = {};
        // A committed directory next to the config, or the work directory (recorded in the manifest).
        const flowDir = capture.dir !== undefined ? join(resolve(cwd, capture.dir), options.channel ?? "") : join(outRoot, flow.id);
        for (const theme of capture.themes && capture.themes.length > 0 ? [...new Set(capture.themes)] : (["light"] as const)) {
          const context = await browser.newContext({ viewport: capture.viewport ?? DEFAULT_VIEWPORT, colorScheme: theme, deviceScaleFactor: 2, reducedMotion: "reduce" });
          try {
            const page = await context.newPage();
            let first = true;
            for (const step of capture.steps) {
              const file = join(flowDir, `${step.id}.${theme}.png`);
              mkdirSync(flowDir, { recursive: true });
              // A recompressed copy from an earlier capture would shadow the new screenshot.
              if (capture.dir !== undefined) for (const ext of CAPTURE_EXTENSIONS) if (ext !== ".png") rmSync(join(flowDir, `${step.id}.${theme}${ext}`), { force: true });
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
  return { flows: flows.map((flow) => flow.id), screenshots, manifestPath, destinations: [...destinations] };
}

/** A route with parameters (`/users/:id`, `/posts/$slug`, `/docs/[slug]`, `/files/*`) names a screen but is not a URL. */
export function isRoutePattern(route: string): boolean {
  return /(?:^|\/)(?::|\$|\*|\[)/.test(route);
}

async function runStep(page: PwPage, capture: VisualCaptureConfig, step: VisualCaptureStep, first: boolean, file: string): Promise<void> {
  const route = step.route !== undefined && !isRoutePattern(step.route) ? step.route : undefined;
  const target = step.url ?? (route ? new URL(route, capture.readyUrl).href : first ? capture.readyUrl : undefined);
  if (target) await page.goto(target, { waitUntil: "load" });
  for (const action of step.actions ?? []) {
    if (action.type === "click") await page.click(action.selector);
    else if (action.type === "fill") await page.fill(action.selector, action.value);
    else if (action.type === "press") await page.keyboard.press(action.key);
    else if (action.selector) await page.waitForSelector(action.selector);
    else await page.waitForTimeout(action.ms ?? 500);
  }
  await page.waitForTimeout(SETTLE_MS);
  if (step.selector) await page.locator(step.selector).screenshot({ path: file, animations: "disabled" });
  else await page.screenshot({ path: file, fullPage: step.fullPage ?? false, animations: "disabled" });
}

/** Chromium from Playwright's download, else the system Chrome, else `GROUNDTRUTH_CHROMIUM` (an executable path). */
async function launch(playwright: PlaywrightModule): Promise<PwBrowser> {
  const executablePath = process.env["GROUNDTRUTH_CHROMIUM"];
  const attempts: Array<{ headless: boolean; channel?: string; executablePath?: string }> = executablePath ? [{ headless: true, executablePath }] : [{ headless: true }, { headless: true, channel: "chrome" }];
  let last: unknown;
  for (const attempt of attempts) {
    try {
      return await playwright.chromium.launch(attempt);
    } catch (error) {
      last = error;
    }
  }
  throw new Error(`Playwright could not start Chromium (run \`npx playwright install chromium\`, or set GROUNDTRUTH_CHROMIUM to a Chrome executable): ${(last as Error).message.split("\n")[0]}`);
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
