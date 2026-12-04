import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { canonicalStringify, type Snapshot } from "@groundtruth/ir";
import type { Extractor } from "@groundtruth/sdk";
import { loadConfig } from "./config-loader.js";
import { extractChannel, selectExtractors, type ExtractStats } from "./extract.js";
import { resolveChannels, writeRefsLock, type RefsLock, type RepoSource } from "./resolve.js";

export interface RunExtractOptions {
  configPath: string;
  /** Read refs and trees from this local repository instead of `repo.url`. */
  localRepo?: string;
  /** Channels to extract (default: every configured channel). */
  channels?: readonly string[];
  /** Output directory; each channel writes `<out>/<channel>/snapshot.json`. */
  out: string;
  /** Working directory for trees and caches. Defaults to `<cwd>/.gt`. */
  workDir?: string;
  cache?: boolean;
  /** Built-in extractors (custom extractors from the config are appended). */
  extractors: readonly Extractor[];
  log?: (message: string) => void;
}

export interface RunExtractResult {
  lock: RefsLock;
  /** Repository git queries ran against: the local clone or Groundtruth's own mirror. */
  source: RepoSource;
  /** Git directory of `source` (the mirror for remote sources), once a channel was extracted. */
  repoDir?: string;
  channels: Array<{ channel: string; snapshotPath: string; snapshot: Snapshot; stats: ExtractStats; durationMs: number }>;
}

export function repoSource(configRepoUrl: string, localRepo: string | undefined): RepoSource {
  return localRepo ? { kind: "local", path: resolve(localRepo) } : { kind: "remote", url: configRepoUrl };
}

/** Loads the config, resolves channels, and extracts one snapshot per channel. */
export async function runExtract(options: RunExtractOptions): Promise<RunExtractResult> {
  const { config } = await loadConfig(options.configPath);
  const source = repoSource(config.repo.url, options.localRepo);
  const workDir = resolve(options.workDir ?? ".gt");
  mkdirSync(workDir, { recursive: true });
  const lock = resolveChannels(config, { source, ...(options.channels ? { channels: options.channels } : {}), cwd: workDir });
  const out = resolve(options.out);
  mkdirSync(out, { recursive: true });
  writeRefsLock(join(out, "refs.lock.json"), lock);
  const extractors = selectExtractors(config, options.extractors);
  const results: RunExtractResult["channels"] = [];
  let repoDir: string | undefined;
  for (const channel of Object.values(lock.channels).sort((a, b) => (a.name < b.name ? -1 : 1))) {
    const started = performance.now();
    const extracted = await extractChannel({
      config,
      extractors,
      source,
      lock: channel,
      workDir,
      cache: options.cache !== false,
      ...(options.log ? { log: options.log } : {}),
    });
    const { snapshot, stats } = extracted;
    repoDir = extracted.repoDir;
    const durationMs = Math.round(performance.now() - started);
    const dir = join(out, channel.name);
    mkdirSync(dir, { recursive: true });
    const snapshotPath = join(dir, "snapshot.json");
    writeFileSync(snapshotPath, canonicalStringify(snapshot, { indent: 2 }) + "\n");
    writeFileSync(join(dir, "stats.json"), JSON.stringify({ ...stats, durationMs }, null, 2) + "\n");
    results.push({ channel: channel.name, snapshotPath, snapshot, stats, durationMs });
  }
  return { lock, source, ...(repoDir ? { repoDir } : {}), channels: results };
}
