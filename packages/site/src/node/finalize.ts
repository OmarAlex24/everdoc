import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { canonicalStringify } from "@everdoc/ir";
import { buildSiteManifest, renderLlmsFullTxt, renderLlmsTxt, SITE_MANIFEST_FILE } from "@everdoc/llms";
import { brandAsset, faviconSvg } from "../lib/brand.js";
import { normalizeBase } from "../lib/context.js";
import { llmsLinkHeader } from "../lib/negotiate.js";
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
  /** Project logo file to publish as `logo.<ext>` (URLs are linked, not copied). */
  logo?: string;
  /** Social image file to publish as `og.<ext>` (URLs are linked, not copied). */
  ogImage?: string;
  /**
   * Route every request through `_worker.js` (its `EVERDOC_PROTECT_ALL` bearer check) instead
   * of only the MCP paths. Defaults to `EVERDOC_PROTECT_ALL=true` in the build environment.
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

const WORKER_BASE = "/__EVERDOC_BASE__/";
const WORKER_DEFAULT_CHANNEL = "__EVERDOC_DEFAULT_CHANNEL__";
const WORKER_CHANNELS = "__EVERDOC_CHANNELS__";
const WORKER_NOINDEX = "__EVERDOC_NOINDEX__";
/**
 * Static files the worker never needs to see. Pages, `.md` files, `llms.txt`, and the MCP endpoint
 * go through it (content negotiation, and the optional edge telemetry of agent traffic).
 */
const STATIC_PATTERNS = ["_astro/*", "assets/*", "*.json", "*.png", "*.svg", "*.webp", "*.jpg", "robots.txt"];

function defaultWorkerPath(): string {
  return resolve(dirname(fileURLToPath(import.meta.url)), "../../dist/worker.js");
}

/**
 * Completes an Astro build: copies the data files the site and MCP clients read
 * (`everdoc.json`, `llms.txt`, `<channel>/snapshot.json`, `<channel>/llms-full.txt`,
 * `compare/<pair>/diff.json`; JSON minified) and the brand images (`favicon.svg`, `logo.<ext>`,
 * `og.<ext>`), and writes the Cloudflare Pages `_worker.js` + `_routes.json` (live `/mcp` and
 * Markdown content negotiation), `_headers` (Markdown content types, `Link` to `llms.txt`), and a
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
    throw new Error(`everdoc: ${missing.length} walkthrough screenshot(s) not found${options.visualsRoot ? ` in ${options.visualsRoot}` : " (no visuals directory given)"}, e.g. ${missing[0]}; run everdoc extract with the same --work-dir`);
  }
  write("favicon.svg", faviconSvg());
  for (const asset of [brandAsset("logo", options.logo), brandAsset("og", options.ogImage)]) if (asset?.file) copyFileSync(asset.source, join(out, asset.file));
  const workerPath = options.workerPath ?? defaultWorkerPath();
  let worker = false;
  const noindex = data.channels.some((channel) => channel.snapshot.meta.privacy?.noindex === true);
  if (existsSync(workerPath)) {
    const script = readFileSync(workerPath, "utf8").split(WORKER_BASE).join(base).split(WORKER_DEFAULT_CHANNEL).join(data.channels[0]?.name ?? "").split(WORKER_CHANNELS).join(data.channels.map((channel) => channel.name).join(",")).split(WORKER_NOINDEX).join(noindex ? "1" : "");
    write("_worker.js", script);
    const protectAll = options.protectAll ?? process.env["EVERDOC_PROTECT_ALL"] === "true";
    write("_routes.json", `${JSON.stringify({ version: 1, include: [`${base}*`], exclude: protectAll ? [] : STATIC_PATTERNS.map((pattern) => `${base}${pattern}`) }, null, 2)}\n`);
    worker = true;
  } else {
    options.log?.(`everdoc: ${workerPath} not found (build @everdoc/site first); skipping the Cloudflare MCP worker`);
  }
  write(
    "_headers",
    [`${base}*`, `  Link: ${llmsLinkHeader(base)}`, ...(noindex ? ["  X-Robots-Tag: noindex, nofollow"] : []), `${base}*.md`, "  Content-Type: text/markdown; charset=utf-8", `${base}llms.txt`, "  Content-Type: text/plain; charset=utf-8", `${base}*/llms-full.txt`, "  Content-Type: text/plain; charset=utf-8", `${base}*.json`, "  Access-Control-Allow-Origin: *", ""].join("\n"),
  );
  // robots.txt is only honored at the host root; with a non-root base it is still written for proxies that serve it.
  if (noindex) write("robots.txt", "User-agent: *\nDisallow: /\n");
  return { dataFiles, assetFiles, worker, ...(noindex ? { noindex: true as const } : {}) };
}

/** Fallback content for a data file missing from the data directory (e.g. `everdoc extract` without `--llms`). */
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
