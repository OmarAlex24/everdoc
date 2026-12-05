/**
 * @groundtruth/site — the static documentation site for Groundtruth snapshots (Astro + React
 * islands): architecture maps, step-through flows, references, guides, and channel diffs.
 * Every page is generated from `groundtruth.json`, `<channel>/snapshot.json`, and
 * `compare/<a>...<b>/diff.json`; nothing is specific to one repository.
 */
import { spawn } from "node:child_process";
import { cpSync, mkdirSync, renameSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { normalizeBase } from "./lib/context.js";
import { countFiles } from "./node/finalize.js";

export { loadSiteData, readSourceFile, type SiteData, type SiteChannel } from "./lib/data.js";
export { channelContext, docSlug, normalizeBase, comparePair, type ChannelContext } from "./lib/context.js";
export { planSite, channelRoutes, fileBudget, visualAssetPath, REFERENCE_SECTIONS, type SitePlan, type SiteRoute, type RouteKind, type FileBudget } from "./lib/routes.js";
export { buildSearchIndex } from "./lib/search.js";
export { searchItems, parseQuery, SEARCH_PREFIXES } from "./lib/search-query.js";
export { buildMapView, findView } from "./lib/graph.js";
export { prefixGroups, groupBy, OTHER_GROUP, type NameGroup, type EntityGroup } from "./lib/grouping.js";
export { layoutDiagram, visibleSelection, classifyBands, longestPathLayers, placeInOrder, dominantScope, displayLabel, BAND_LABELS, GEOMETRY, type Band, type DiagramLayout, type DiagramBox, type DiagramBundle, type DiagramLane, type DiagramOptions } from "./lib/diagram.js";
export { buildSequence, flowList, entitySignature } from "./lib/flows.js";
export { compactChanges, changeMark, topChanges } from "./lib/diff.js";
export { unionDiscriminant, shapeRefs } from "./lib/shape.js";
export { finalizeSite, countFiles, type FinalizeOptions, type FinalizeResult } from "./node/finalize.js";
export { PROTOCOLS, PROTOCOL_COLORS, edgeProtocol, entityProtocol, type Protocol } from "./lib/protocol.js";

/** Root of the Astro project (this package). */
export const SITE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

export interface BuildSiteOptions {
  /** Directory with `groundtruth.json`, `<channel>/snapshot.json`, `compare/...`, `llms.txt`. */
  dataDir: string;
  outDir: string;
  /** Base path the site is served from, e.g. `/` or `/atlas/`. */
  base?: string;
  /** Public URL, for canonical links. */
  siteUrl?: string;
  /** `<sourceRoot>/<channel>/` holds each channel's materialized tree (docs and READMEs). */
  sourceRoot?: string;
  /** `<visualsRoot>/<channel>/<flow>/<file>` holds walkthrough screenshots (`<work-dir>/visuals`, written by `grt extract`). */
  visualsRoot?: string;
  logLevel?: "debug" | "info" | "warn" | "error" | "silent";
}

export interface BuildSiteResult {
  outDir: string;
  files: number;
  durationMs: number;
}

/**
 * Builds the static site into `outDir` by running Astro's CLI on this package in a child
 * process (isolated from the caller's module loader, cwd, and environment). Astro renders
 * into a staging directory inside this package, since its prerender bundle must resolve this
 * package's dependencies; the result is then moved to `outDir`.
 */
export async function buildSite(options: BuildSiteOptions): Promise<BuildSiteResult> {
  const started = performance.now();
  const outDir = resolve(options.outDir);
  const base = normalizeBase(options.base);
  const staging = join(SITE_ROOT, ".astro", "out");
  rmSync(staging, { recursive: true, force: true });
  const astro = join(dirname(createRequire(join(SITE_ROOT, "package.json")).resolve("astro/package.json")), "bin", "astro.mjs");
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    GROUNDTRUTH_DATA_DIR: resolve(options.dataDir),
    GROUNDTRUTH_BASE: base,
    GROUNDTRUTH_OUT_DIR: staging,
    ASTRO_TELEMETRY_DISABLED: "1",
  };
  delete env["NODE_OPTIONS"];
  // Astro fills `import.meta.env.*` from same-named process variables, so an inherited
  // `BASE_URL` (set by Vitest, or by a CI job) would override `--base` in every page link.
  for (const name of ["BASE_URL", "SITE", "ASSETS_PREFIX", "MODE", "DEV", "PROD", "SSR"]) delete env[name];
  if (options.sourceRoot) env["GROUNDTRUTH_SOURCE_ROOT"] = resolve(options.sourceRoot);
  else delete env["GROUNDTRUTH_SOURCE_ROOT"];
  if (options.visualsRoot) env["GROUNDTRUTH_VISUALS_ROOT"] = resolve(options.visualsRoot);
  else delete env["GROUNDTRUTH_VISUALS_ROOT"];
  if (options.siteUrl) env["GROUNDTRUTH_SITE_URL"] = options.siteUrl;
  else delete env["GROUNDTRUTH_SITE_URL"];
  const args = [astro, "build", "--root", SITE_ROOT, "--outDir", staging];
  if (options.logLevel === "silent" || options.logLevel === "error") args.push("--silent");
  await new Promise<void>((resolvePromise, reject) => {
    const child = spawn(process.execPath, args, { cwd: SITE_ROOT, env, stdio: ["ignore", options.logLevel === "info" || options.logLevel === "debug" ? "inherit" : "pipe", "pipe"] });
    let output = "";
    child.stdout?.on("data", (chunk: Buffer) => (output += chunk.toString()));
    child.stderr?.on("data", (chunk: Buffer) => {
      output += chunk.toString();
      if (options.logLevel !== "silent") process.stderr.write(chunk);
    });
    child.on("error", reject);
    child.on("close", (code) => (code === 0 ? resolvePromise() : reject(new Error(`astro build exited with ${code}\n${output.slice(-4000)}`))));
  });
  rmSync(join(staging, ".prerender"), { recursive: true, force: true });
  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(dirname(outDir), { recursive: true });
  try {
    renameSync(staging, outDir);
  } catch {
    cpSync(staging, outDir, { recursive: true });
    rmSync(staging, { recursive: true, force: true });
  }
  return { outDir, files: countFiles(outDir), durationMs: Math.round(performance.now() - started) };
}
