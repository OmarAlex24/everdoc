import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { canonicalStringify } from "@groundtruth/ir";
import { buildSiteManifest, renderLlmsFullTxt, renderLlmsTxt, SITE_MANIFEST_FILE } from "@groundtruth/llms";
import { normalizeBase } from "../lib/context.js";
import { loadSiteData, type SiteData } from "../lib/data.js";
import { planSite } from "../lib/routes.js";

export interface FinalizeOptions {
  outDir: string;
  dataDir: string;
  base?: string;
  /** `<visualsRoot>/<channel>/<flow>/<file>`: walkthrough screenshots to copy to `assets/visuals/`. */
  visualsRoot?: string;
  /** Prebundled Cloudflare worker (defaults to this package's `dist/worker.js`). */
  workerPath?: string;
  /**
   * Route every request through `_worker.js` (its `GROUNDTRUTH_PROTECT_ALL` bearer check) instead
   * of only the MCP paths. Defaults to `GROUNDTRUTH_PROTECT_ALL=true` in the build environment.
   */
  protectAll?: boolean;
  log?: (message: string) => void;
}

export interface FinalizeResult {
  dataFiles: number;
  /** Walkthrough screenshots copied. */
  assetFiles: number;
  worker: boolean;
  /** Set when a Disallow-all `robots.txt` was written (`privacy.noindex`). */
  noindex?: true;
}

const WORKER_BASE = "/__GROUNDTRUTH_BASE__/";

function defaultWorkerPath(): string {
  return resolve(dirname(fileURLToPath(import.meta.url)), "../../dist/worker.js");
}

/**
 * Completes an Astro build: copies the data files the site and MCP clients read
 * (`groundtruth.json`, `llms.txt`, `<channel>/snapshot.json`, `<channel>/llms-full.txt`,
 * `compare/<pair>/diff.json`; JSON minified), and writes the Cloudflare Pages
 * `_worker.js` + `_routes.json` (live `/mcp`) and `_headers` (Markdown content types), and a
 * Disallow-all `robots.txt` when a snapshot was extracted with `privacy.noindex`.
 */
export function finalizeSite(options: FinalizeOptions, data: SiteData = loadSiteData(options.dataDir)): FinalizeResult {
  const out = resolve(options.outDir);
  const source = resolve(options.dataDir);
  const base = normalizeBase(options.base);
  const plan = planSite(data, base);
  const write = (path: string, text: string) => {
    mkdirSync(dirname(join(out, path)), { recursive: true });
    writeFileSync(join(out, path), text);
  };
  let dataFiles = 0;
  for (const file of plan.dataFiles) {
    const from = join(source, file);
    if (file.endsWith(".json") && existsSync(from)) {
      write(file, `${JSON.stringify(JSON.parse(readFileSync(from, "utf8")))}\n`);
    } else if (existsSync(from)) {
      mkdirSync(dirname(join(out, file)), { recursive: true });
      copyFileSync(from, join(out, file));
    } else {
      write(file, generated(data, file, base));
    }
    dataFiles++;
  }
  let assetFiles = 0;
  const missing: string[] = [];
  for (const file of plan.assetFiles) {
    const from = options.visualsRoot ? join(resolve(options.visualsRoot), file.slice("assets/visuals/".length)) : undefined;
    if (!from || !existsSync(from)) {
      missing.push(file);
      continue;
    }
    mkdirSync(dirname(join(out, file)), { recursive: true });
    copyFileSync(from, join(out, file));
    assetFiles++;
  }
  if (missing.length > 0) {
    throw new Error(`groundtruth: ${missing.length} walkthrough screenshot(s) not found${options.visualsRoot ? ` in ${options.visualsRoot}` : " (no visuals directory given)"}, e.g. ${missing[0]}; run grt extract with the same --work-dir`);
  }
  const workerPath = options.workerPath ?? defaultWorkerPath();
  let worker = false;
  if (existsSync(workerPath)) {
    write("_worker.js", readFileSync(workerPath, "utf8").split(WORKER_BASE).join(base));
    const protectAll = options.protectAll ?? process.env["GROUNDTRUTH_PROTECT_ALL"] === "true";
    write("_routes.json", `${JSON.stringify({ version: 1, include: protectAll ? [`${base}*`] : [`${base}mcp`, `${base}*/mcp`], exclude: [] }, null, 2)}\n`);
    worker = true;
  } else {
    options.log?.(`groundtruth: ${workerPath} not found (build @groundtruth/site first); skipping the Cloudflare MCP worker`);
  }
  const noindex = data.channels.some((channel) => channel.snapshot.meta.privacy?.noindex === true);
  write(
    "_headers",
    [...(noindex ? [`${base}*`, "  X-Robots-Tag: noindex, nofollow"] : []), `${base}*.md`, "  Content-Type: text/markdown; charset=utf-8", `${base}llms.txt`, "  Content-Type: text/plain; charset=utf-8", `${base}*/llms-full.txt`, "  Content-Type: text/plain; charset=utf-8", `${base}*.json`, "  Access-Control-Allow-Origin: *", ""].join("\n"),
  );
  // robots.txt is only honored at the host root; with a non-root base it is still written for proxies that serve it.
  if (noindex) write("robots.txt", "User-agent: *\nDisallow: /\n");
  return { dataFiles, assetFiles, worker, ...(noindex ? { noindex: true as const } : {}) };
}

/** Fallback content for a data file missing from the data directory (e.g. `grt extract` without `--llms`). */
function generated(data: SiteData, file: string, base: string): string {
  const channels = data.channels.map((channel) => ({ name: channel.name, label: channel.label, snapshot: channel.snapshot }));
  const ctx = { title: data.manifest.title, channels, diffs: data.diffs, basePath: base, ...(data.manifest.siteUrl ? { siteUrl: data.manifest.siteUrl } : {}) };
  if (file === SITE_MANIFEST_FILE) return `${canonicalStringify(buildSiteManifest(ctx))}\n`;
  if (file === "llms.txt") return renderLlmsTxt(ctx);
  const full = /^([a-z][a-z0-9-]*)\/llms-full\.txt$/.exec(file);
  const channel = full ? data.channels.find((candidate) => candidate.name === full[1]) : undefined;
  if (channel) return renderLlmsFullTxt(channel.snapshot, data.diffs.find((diff) => diff.head.channel === channel.name));
  throw new Error(`Missing data file ${file}`);
}

/** Number of files under `dir` (recursively). */
export function countFiles(dir: string): number {
  let total = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    total += entry.isDirectory() ? countFiles(path) : statSync(path).isFile() ? 1 : 0;
  }
  return total;
}
