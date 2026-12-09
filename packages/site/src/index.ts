/**
 * @everdoc/site — the static documentation site for Everdoc snapshots (Astro + React
 * islands): architecture maps, step-through flows, references, guides, and channel diffs.
 * Every page is generated from `everdoc.json`, `<channel>/snapshot.json`, and
 * `compare/<a>...<b>/diff.json`; nothing is specific to one repository.
 */
import { spawn } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, renameSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ANALYTICS_ENV, type SiteAnalytics } from "./lib/analytics.js";
import { brandAsset, isUrl, POWERED_BY_ENV } from "./lib/brand.js";
import { normalizeBase } from "./lib/context.js";
import { loadSiteData } from "./lib/data.js";
import { countFiles } from "./node/finalize.js";
import { writeOgCard } from "./node/og.js";

export { loadSiteData, readSourceFile, type SiteData, type SiteChannel } from "./lib/data.js";
export { channelContext, docSlug, normalizeBase, comparePair, type ChannelContext } from "./lib/context.js";
export { planSite, channelRoutes, fileBudget, visualAssetPath, REFERENCE_SECTIONS, type SitePlan, type SiteRoute, type RouteKind, type FileBudget } from "./lib/routes.js";
export { buildSearchIndex, packSearchIndex } from "./lib/search.js";
export { searchItems, groupSearchResults, parseQuery, unpackSearchIndex, defaultSearchAnchor, SEARCH_PREFIXES } from "./lib/search-query.js";
export { channelData, channelDataFiles, channelDataPath, envRows, edgeDetails, mapViewData, FLOWS_IN_HTML, GRAPH_VIEWS } from "./lib/channel-data.js";
export { packEnvRows, unpackEnvData, envGrouping, type EnvRow, type EnvData } from "./lib/env-data.js";
export { packFlowRows, unpackFlowRows, type FlowRow } from "./lib/flow-rows.js";
export { buildMapView, findView } from "./lib/graph.js";
export { prefixGroups, groupBy, OTHER_GROUP, type NameGroup, type EntityGroup } from "./lib/grouping.js";
export { layoutDiagram, visibleSelection, classifyBands, longestPathLayers, placeInOrder, dominantScope, displayLabel, BAND_LABELS, GEOMETRY, type Band, type DiagramLayout, type DiagramBox, type DiagramBundle, type DiagramLane, type DiagramOptions } from "./lib/diagram.js";
export { buildSequence, flowList, entitySignature } from "./lib/flows.js";
export { compactChanges, changeMark, topChanges } from "./lib/diff.js";
export { unionDiscriminant, shapeRefs } from "./lib/shape.js";
export { finalizeSite, countFiles, type FinalizeOptions, type FinalizeResult } from "./node/finalize.js";
export { PROTOCOLS, PROTOCOL_COLORS, edgeProtocol, entityProtocol, type Protocol } from "./lib/protocol.js";
export { EVERDOC_MARK, EVERDOC_HOME, EVERDOC_REPO, markSvg, faviconSvg, brandAsset, brandHref, readPoweredBy, type BrandAsset } from "./lib/brand.js";
export { renderOgSvg, writeOgCard, OG_WIDTH, OG_HEIGHT, type OgCardOptions } from "./node/og.js";
export { prefersMarkdown, markdownCandidates, isPagePath, llmsLinkHeader, MARKDOWN_TYPE } from "./lib/negotiate.js";
export { analyticsHead, readAnalytics, ANALYTICS_ENV, type SiteAnalytics } from "./lib/analytics.js";
export { classifyClient, telemetrySurface, telemetryChannel, type TelemetryEvent, type ClientFamily, type TelemetrySurface } from "./lib/telemetry.js";

/** Root of the Astro project (this package). */
export const SITE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

export interface BuildSiteOptions {
  /** Directory with `everdoc.json`, `<channel>/snapshot.json`, `compare/...`, `llms.txt`. */
  dataDir: string;
  outDir: string;
  /** Base path the site is served from, e.g. `/` or `/atlas/`. */
  base?: string;
  /** Public URL, for canonical links. */
  siteUrl?: string;
  /** `<sourceRoot>/<channel>/` holds each channel's materialized tree (docs and READMEs). */
  sourceRoot?: string;
  /** `<visualsRoot>/<channel>/<flow>/<file>` holds walkthrough screenshots (`<work-dir>/visuals`, written by `everdoc extract`). */
  visualsRoot?: string;
  /** Header logo and favicon (`site.logo`): absolute file path or http(s) URL. Defaults to the Everdoc mark. */
  logo?: string;
  /** Social image (`site.ogImage`): absolute file path or http(s) URL. Defaults to a generated 1200×630 card. */
  ogImage?: string;
  /** Page analytics providers (`site.analytics`): deferred script tags in every page's `<head>`. */
  analytics?: SiteAnalytics;
  /** "Built with Everdoc" links in the sidebar and page footer (`site.poweredBy`, default `true`). */
  poweredBy?: boolean;
  logLevel?: "debug" | "info" | "warn" | "error" | "silent";
}

export interface BuildSiteResult {
  outDir: string;
  files: number;
  durationMs: number;
  /** Social image: the site-relative file (`og.png`, or `og.svg` without `sharp`) or the configured URL. */
  ogImage: string;
}

/**
 * Builds the static site into `outDir` by running Astro's CLI on this package in a child
 * process (isolated from the caller's module loader, cwd, and environment). Astro renders
 * into a staging directory inside this package, since its prerender bundle must resolve this
 * package's dependencies; the result is then moved to `outDir`. Each build stages in its own
 * directory, so concurrent builds (parallel CI jobs, test workers) never delete each other's output.
 */
export async function buildSite(options: BuildSiteOptions): Promise<BuildSiteResult> {
  const started = performance.now();
  for (const [setting, value] of [["site.logo", options.logo], ["site.ogImage", options.ogImage]] as const) {
    if (value && !isUrl(value) && !existsSync(value)) throw new Error(`${setting} file not found: ${value}`);
  }
  const outDir = resolve(options.outDir);
  const base = normalizeBase(options.base);
  mkdirSync(join(SITE_ROOT, ".astro"), { recursive: true });
  const staging = mkdtempSync(join(SITE_ROOT, ".astro", "out-"));
  const astro = join(dirname(createRequire(join(SITE_ROOT, "package.json")).resolve("astro/package.json")), "bin", "astro.mjs");
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    EVERDOC_DATA_DIR: resolve(options.dataDir),
    EVERDOC_BASE: base,
    EVERDOC_OUT_DIR: staging,
    ASTRO_TELEMETRY_DISABLED: "1",
  };
  delete env["NODE_OPTIONS"];
  // Astro fills `import.meta.env.*` from same-named process variables, so an inherited
  // `BASE_URL` (set by Vitest, or by a CI job) would override `--base` in every page link.
  for (const name of ["BASE_URL", "SITE", "ASSETS_PREFIX", "MODE", "DEV", "PROD", "SSR"]) delete env[name];
  if (options.sourceRoot) env["EVERDOC_SOURCE_ROOT"] = resolve(options.sourceRoot);
  else delete env["EVERDOC_SOURCE_ROOT"];
  if (options.visualsRoot) env["EVERDOC_VISUALS_ROOT"] = resolve(options.visualsRoot);
  else delete env["EVERDOC_VISUALS_ROOT"];
  if (options.siteUrl) env["EVERDOC_SITE_URL"] = options.siteUrl;
  else delete env["EVERDOC_SITE_URL"];
  if (options.logo) env["EVERDOC_LOGO"] = options.logo;
  else delete env["EVERDOC_LOGO"];
  if (options.analytics && Object.keys(options.analytics).length > 0) env[ANALYTICS_ENV] = JSON.stringify(options.analytics);
  else delete env[ANALYTICS_ENV];
  if (options.poweredBy === false) env[POWERED_BY_ENV] = "0";
  else delete env[POWERED_BY_ENV];
  const args = [astro, "build", "--root", SITE_ROOT, "--outDir", staging];
  if (options.logLevel === "silent" || options.logLevel === "error") args.push("--silent");
  // Without a configured social image, render the card from the data (removed after the build).
  const cardDir = options.ogImage ? undefined : mkdtempSync(join(tmpdir(), "everdoc-og-"));
  let ogImage = options.ogImage ?? "";
  try {
    if (cardDir) ogImage = (await writeOgCard(loadSiteData(options.dataDir), cardDir, options.logo ? { logo: options.logo } : {})).file;
    env["EVERDOC_OG_IMAGE"] = ogImage;
    env["EVERDOC_OG_GENERATED"] = cardDir ? "1" : "0";
    await runAstro(args, env, options.logLevel);
    rmSync(join(staging, ".prerender"), { recursive: true, force: true });
    rmSync(outDir, { recursive: true, force: true });
    mkdirSync(dirname(outDir), { recursive: true });
    try {
      renameSync(staging, outDir);
    } catch {
      cpSync(staging, outDir, { recursive: true });
    }
  } finally {
    if (cardDir) rmSync(cardDir, { recursive: true, force: true });
    rmSync(staging, { recursive: true, force: true });
  }
  const og = brandAsset("og", ogImage);
  return { outDir, files: countFiles(outDir), durationMs: Math.round(performance.now() - started), ogImage: og?.file ?? ogImage };
}

function runAstro(args: string[], env: NodeJS.ProcessEnv, logLevel: BuildSiteOptions["logLevel"]): Promise<void> {
  return new Promise<void>((resolvePromise, reject) => {
    const child = spawn(process.execPath, args, { cwd: SITE_ROOT, env, stdio: ["ignore", logLevel === "info" || logLevel === "debug" ? "inherit" : "pipe", "pipe"] });
    let output = "";
    child.stdout?.on("data", (chunk: Buffer) => (output += chunk.toString()));
    child.stderr?.on("data", (chunk: Buffer) => {
      output += chunk.toString();
      if (logLevel !== "silent") process.stderr.write(chunk);
    });
    child.on("error", reject);
    child.on("close", (code) => (code === 0 ? resolvePromise() : reject(new Error(`astro build exited with ${code}\n${output.slice(-4000)}`))));
  });
}
