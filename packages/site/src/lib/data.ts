import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import { SUMMARIES_FILE, type Snapshot, type SnapshotDiff, type SummariesOverlay } from "@groundtruth/ir";
import { SITE_MANIFEST_FILE, type SiteManifest } from "@groundtruth/llms";

const CHANNEL = /^[a-z][a-z0-9-]*$/;

export interface SiteChannel {
  name: string;
  label: string;
  snapshot: Snapshot;
}

/** Everything the site is generated from: the manifest, one snapshot per channel, and the diffs. */
export interface SiteData {
  manifest: SiteManifest;
  /** In manifest order; the first channel is the default. */
  channels: SiteChannel[];
  diffs: SnapshotDiff[];
  /** `<sourceRoot>/<channel>/<path>` holds each channel's materialized tree (for docs and READMEs). */
  sourceRoot?: string;
  /** Optional AI summaries overlay, reduced to entries that still match their snapshots/diffs. */
  summaries?: SummariesOverlay;
}

export interface LoadSiteDataOptions {
  sourceRoot?: string;
}

/**
 * Reads a Groundtruth output directory (`grt extract --llms` or `grt build`):
 * `groundtruth.json`, `<channel>/snapshot.json`, and `compare/<base>...<head>/diff.json`.
 * Without a manifest, channels are discovered (`stable` first, then by name).
 */
export function loadSiteData(dataDir: string, options: LoadSiteDataOptions = {}): SiteData {
  const root = resolve(dataDir);
  if (!existsSync(root)) throw new Error(`Groundtruth data directory not found: ${root}`);
  const readJson = <T>(path: string): T => JSON.parse(readFileSync(path, "utf8")) as T;
  const discovered = readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && CHANNEL.test(entry.name) && existsSync(join(root, entry.name, "snapshot.json")))
    .map((entry) => entry.name)
    .sort((a, b) => (a === "stable" ? -1 : b === "stable" ? 1 : a < b ? -1 : 1));
  const manifestPath = join(root, SITE_MANIFEST_FILE);
  const fromManifest = existsSync(manifestPath) ? readJson<SiteManifest>(manifestPath) : undefined;
  const order = fromManifest ? fromManifest.channels.map((channel) => channel.name).filter((name) => discovered.includes(name)) : discovered;
  if (order.length === 0) throw new Error(`No <channel>/snapshot.json found in ${root}`);
  const channels: SiteChannel[] = order.map((name) => {
    const snapshot = readJson<Snapshot>(join(root, name, "snapshot.json"));
    const label = fromManifest?.channels.find((channel) => channel.name === name)?.label ?? capitalize(name);
    return { name, label, snapshot };
  });
  const diffs: SnapshotDiff[] = [];
  const compareDir = join(root, "compare");
  if (existsSync(compareDir)) {
    for (const entry of readdirSync(compareDir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const path = join(compareDir, entry.name, "diff.json");
      if (!entry.isDirectory() || !existsSync(path)) continue;
      const diff = readJson<SnapshotDiff>(path);
      if (diff.base.channel && diff.head.channel && order.includes(diff.base.channel) && order.includes(diff.head.channel)) diffs.push(diff);
    }
  }
  const first = channels[0]?.snapshot.meta.repo;
  const manifest: SiteManifest = fromManifest ?? {
    generator: "groundtruth",
    version: 1,
    title: first?.name ?? "Groundtruth",
    channels: channels.map(({ name, snapshot }) => ({ name, commit: snapshot.meta.commit, contentHash: snapshot.contentHash, ...(snapshot.meta.ref ? { ref: snapshot.meta.ref } : {}), ...(snapshot.meta.committedAt ? { committedAt: snapshot.meta.committedAt } : {}) })),
    compare: diffs.map((diff) => ({ base: diff.base.channel as string, head: diff.head.channel as string, headline: diff.headline })),
    ...(first ? { repo: { url: first.url, name: first.name } } : {}),
  };
  const summaries = readSummaries(join(root, SUMMARIES_FILE), channels, diffs);
  return { manifest, channels, diffs, ...(options.sourceRoot ? { sourceRoot: resolve(options.sourceRoot) } : {}), ...(summaries ? { summaries } : {}) };
}

/**
 * `summaries.json`, keeping only channels whose snapshot `contentHash` and compare pairs whose
 * base/head hashes still match: a stale overlay never describes newer code.
 */
function readSummaries(path: string, channels: readonly SiteChannel[], diffs: readonly SnapshotDiff[]): SummariesOverlay | undefined {
  if (!existsSync(path)) return undefined;
  let overlay: SummariesOverlay;
  try {
    overlay = JSON.parse(readFileSync(path, "utf8")) as SummariesOverlay;
  } catch {
    return undefined;
  }
  if (overlay?.version !== 1 || typeof overlay.channels !== "object" || typeof overlay.compare !== "object") return undefined;
  const fresh: SummariesOverlay = { ...overlay, channels: {}, compare: {} };
  for (const { name, snapshot } of channels) {
    const entry = overlay.channels[name];
    if (entry && entry.contentHash === snapshot.contentHash) fresh.channels[name] = entry;
  }
  for (const diff of diffs) {
    const pair = `${diff.base.channel}...${diff.head.channel}`;
    const entry = overlay.compare[pair];
    if (entry && entry.baseHash === diff.base.contentHash && entry.headHash === diff.head.contentHash) fresh.compare[pair] = entry;
  }
  return Object.keys(fresh.channels).length > 0 || Object.keys(fresh.compare).length > 0 ? fresh : undefined;
}

let cached: { key: string; data: SiteData } | undefined;

/** Site data for the current build, from `GROUNDTRUTH_DATA_DIR` (and `GROUNDTRUTH_SOURCE_ROOT`). Memoized. */
export function siteData(): SiteData {
  const dataDir = process.env["GROUNDTRUTH_DATA_DIR"];
  if (!dataDir) throw new Error("GROUNDTRUTH_DATA_DIR is not set: point it at a `grt extract --llms` output directory");
  const sourceRoot = process.env["GROUNDTRUTH_SOURCE_ROOT"];
  const key = `${dataDir}\0${sourceRoot ?? ""}`;
  if (cached?.key !== key) cached = { key, data: loadSiteData(dataDir, sourceRoot ? { sourceRoot } : {}) };
  return cached.data;
}

/** Reads a repository file of a channel from the materialized tree, if available. */
export function readSourceFile(data: SiteData, channel: string, path: string): string | undefined {
  if (!data.sourceRoot) return undefined;
  const root = resolve(data.sourceRoot, channel);
  const file = resolve(root, path);
  if (!file.startsWith(root + sep) || !existsSync(file)) return undefined;
  try {
    return readFileSync(file, "utf8");
  } catch {
    return undefined;
  }
}

export function capitalize(text: string): string {
  return text.length > 0 ? (text[0] as string).toUpperCase() + text.slice(1) : text;
}
