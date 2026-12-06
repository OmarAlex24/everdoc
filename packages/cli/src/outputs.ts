import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { changedEntityPaths, diffSnapshots } from "@everdoc/diff";
import { collectGitRangeCommits } from "@everdoc/engine";
import { canonicalStringify, type Snapshot, type SnapshotDiff } from "@everdoc/ir";
import { buildSiteManifest, comparePagePath, renderComparePage, renderLlmsFullTxt, renderLlmsTxt, renderMarkdownPages, SITE_MANIFEST_FILE, type LlmsChannel, type LlmsTxtContext } from "@everdoc/llms";
import type { ResolvedConfig } from "@everdoc/sdk";

const CHANNEL = /^[a-z][a-z0-9-]*$/;

export function readSnapshot(path: string): Snapshot {
  return JSON.parse(readFileSync(path, "utf8")) as Snapshot;
}

export interface ComputeDiffOptions {
  /** Git repository holding both commits; enables full `base..head` commit evidence. */
  repo?: string;
  config?: Pick<ResolvedConfig, "subsystems">;
  /** Fetch missing blobs in a partial clone (only for repositories Everdoc owns). */
  fetchMissing?: boolean;
  log?: (message: string) => void;
}

/** Diffs two snapshots, with commit/PR evidence from `repo` when given. */
export function computeDiff(base: Snapshot, head: Snapshot, options: ComputeDiffOptions = {}): SnapshotDiff {
  const subsystems = options.config?.subsystems ?? { from: "workspace" as const, alias: {} };
  if (!options.repo) return diffSnapshots(base, head, { subsystems });
  try {
    const commits = collectGitRangeCommits(options.repo, base.meta.commit, head.meta.commit, { subsystems }, {
      workspaces: head.workspaces,
      entities: [...base.entities, ...head.entities],
      paths: changedEntityPaths(base, head),
      fetchMissing: options.fetchMissing === true,
    });
    options.log?.(`${base.meta.channel ?? "base"}...${head.meta.channel ?? "head"}: ${commits.length} commits in range (${commits.filter((commit) => commit.changes).length} with patches)`);
    return diffSnapshots(base, head, { commits, subsystems });
  } catch (error) {
    options.log?.(`warning: could not read commits ${base.meta.commit.slice(0, 12)}..${head.meta.commit.slice(0, 12)} (${(error as Error).message.split("\n")[0]}); using snapshot history`);
    return diffSnapshots(base, head, { subsystems });
  }
}

export function writeJson(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, canonicalStringify(value, { indent: 2 }) + "\n");
}

/** `<outDir>/compare/<base>...<head>/diff.json`. */
export function diffPath(outDir: string, diff: SnapshotDiff): string {
  return join(outDir, "compare", `${diff.base.channel ?? diff.base.commit}...${diff.head.channel ?? diff.head.commit}`, "diff.json");
}

export interface OutputDir {
  channels: Map<string, Snapshot>;
  diffs: SnapshotDiff[];
}

/** Snapshots and diffs found in an `everdoc extract` output directory. */
export function readOutputDir(outDir: string): OutputDir {
  const channels = new Map<string, Snapshot>();
  if (!existsSync(outDir)) throw new Error(`Output directory not found: ${outDir}`);
  for (const entry of readdirSync(outDir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
    const path = join(outDir, entry.name, "snapshot.json");
    if (entry.isDirectory() && CHANNEL.test(entry.name) && existsSync(path)) channels.set(entry.name, readSnapshot(path));
  }
  const diffs: SnapshotDiff[] = [];
  const compare = join(outDir, "compare");
  if (existsSync(compare)) {
    for (const entry of readdirSync(compare, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const path = join(compare, entry.name, "diff.json");
      if (entry.isDirectory() && existsSync(path)) diffs.push(JSON.parse(readFileSync(path, "utf8")) as SnapshotDiff);
    }
  }
  return { channels, diffs };
}

export interface WriteLlmsOptions {
  title?: string;
  description?: string;
  siteUrl?: string;
  /** Base path the site is served from (e.g. `/atlas/`), for llms.txt links when there is no `siteUrl`. */
  base?: string;
  config?: ResolvedConfig;
  log?: (message: string) => void;
}

export interface WriteLlmsResult {
  files: number;
  bytes: { llmsTxt: number; full: Record<string, number>; pages: Record<string, number> };
}

const GENERATED_DIRS = ["architecture", "flows", "reference", "about"];

/**
 * Writes `llms.txt`, `everdoc.json`, `<channel>/llms-full.txt`, the Markdown tree
 * `<channel>/**\/*.md`, and `compare/<a>...<b>.md` from the snapshots and diffs in `outDir`.
 * Previously generated Markdown is replaced so removed pages do not linger.
 */
export function writeLlmsOutputs(outDir: string, options: WriteLlmsOptions = {}): WriteLlmsResult {
  const { channels, diffs } = readOutputDir(outDir);
  if (channels.size === 0) throw new Error(`No <channel>/snapshot.json found in ${outDir}`);
  const config = options.config;
  const order = [...new Set([...(config?.compare ?? []).flatMap((pair) => [pair.base, pair.head]), ...(channels.has("stable") ? ["stable"] : []), ...channels.keys()])].filter((name) => channels.has(name));
  const llmsChannels: LlmsChannel[] = order.map((name) => {
    const label = config?.channels.find((channel) => channel.name === name)?.label;
    return { name, snapshot: channels.get(name) as Snapshot, ...(label && label !== name ? { label } : {}) };
  });
  const firstSnapshot = llmsChannels[0]?.snapshot;
  const first = firstSnapshot?.meta.repo;
  const siteUrl = options.siteUrl ?? config?.site.baseUrl;
  const description = options.description ?? config?.site.description;
  const ctx: LlmsTxtContext = { title: options.title ?? config?.site.title ?? first?.name ?? "Everdoc", channels: llmsChannels, diffs, ...(siteUrl ? { siteUrl } : {}), ...(options.base ? { basePath: options.base } : {}), ...(description ? { description } : {}) };

  let files = 0;
  const write = (path: string, text: string) => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text.endsWith("\n") ? text : `${text}\n`);
    files++;
    return Buffer.byteLength(text);
  };
  const result: WriteLlmsResult = { files: 0, bytes: { llmsTxt: 0, full: {}, pages: {} } };
  result.bytes.llmsTxt = write(join(outDir, "llms.txt"), renderLlmsTxt(ctx));
  writeJson(join(outDir, SITE_MANIFEST_FILE), buildSiteManifest(ctx));
  files++;
  const comparePages = new Set(diffs.map(comparePagePath));
  for (const path of existsSync(join(outDir, "compare")) ? readdirSync(join(outDir, "compare")) : []) if (path.endsWith(".md")) rmSync(join(outDir, "compare", path));
  for (const { name, snapshot } of llmsChannels) {
    const dir = join(outDir, name);
    for (const sub of GENERATED_DIRS) rmSync(join(dir, sub), { recursive: true, force: true });
    for (const file of readdirSync(dir)) if (file.endsWith(".md")) rmSync(join(dir, file));
    const involved = diffs.filter((diff) => diff.base.channel === name || diff.head.channel === name);
    result.bytes.full[name] = write(join(dir, "llms-full.txt"), renderLlmsFullTxt(snapshot, diffs.find((diff) => diff.head.channel === name)));
    let bytes = 0;
    for (const [path, text] of Object.entries(renderMarkdownPages(snapshot, involved, siteUrl ? { siteUrl } : {}))) {
      if (comparePages.has(path)) continue;
      bytes += write(join(dir, path), text);
    }
    result.bytes.pages[name] = bytes;
  }
  for (const diff of diffs) write(join(outDir, comparePagePath(diff)), renderComparePage(diff, firstSnapshot, siteUrl ? { siteUrl } : {}));
  result.files = files;
  options.log?.(`llms: ${files} files (llms.txt ${result.bytes.llmsTxt} B; ${Object.entries(result.bytes.full).map(([name, size]) => `${name}/llms-full.txt ${size} B`).join(", ")})`);
  return result;
}

/** Copy Markdown mirror pages that have no HTML counterpart into the static build output. */
export function copyMarkdownMirror(dataDir: string, outDir: string): number {
  let copied = 0;
  const walk = (dir: string) => {
    if (!existsSync(dir)) return;
    for (const entry of readdirSync(dir)) {
      const path = join(dir, entry);
      if (statSync(path).isDirectory()) {
        walk(path);
      } else if (entry.endsWith(".md")) {
        const target = join(outDir, path.slice(dataDir.length + 1));
        if (!existsSync(target)) {
          mkdirSync(dirname(target), { recursive: true });
          copyFileSync(path, target);
          copied++;
        }
      }
    }
  };
  walk(dataDir);
  return copied;
}
