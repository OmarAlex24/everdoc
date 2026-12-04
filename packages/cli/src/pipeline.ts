import { resolve } from "node:path";
import { loadConfig, runExtract } from "@groundtruth/engine";
import { jsExtractors } from "@groundtruth/extractors-js";
import type { ResolvedConfig } from "@groundtruth/sdk";
import { computeDiff, diffPath, writeJson } from "./outputs.js";

export interface ExtractAllOptions {
  configPath: string;
  localRepo?: string;
  channels?: string[];
  out: string;
  workDir?: string;
  cache: boolean;
  skipDiff?: boolean;
  log?: (message: string) => void;
  print: (line: string) => void;
}

export interface ExtractAllResult {
  config: ResolvedConfig;
  lockKey: string;
}

/** `grt extract` core: one snapshot per channel, then `compare/<base>...<head>/diff.json` per configured pair. */
export async function extractAll(options: ExtractAllOptions): Promise<ExtractAllResult> {
  const out = resolve(options.out);
  const result = await runExtract({
    configPath: options.configPath,
    ...(options.localRepo ? { localRepo: options.localRepo } : {}),
    ...(options.channels ? { channels: options.channels } : {}),
    out,
    ...(options.workDir ? { workDir: options.workDir } : {}),
    cache: options.cache,
    extractors: jsExtractors,
    ...(options.log ? { log: options.log } : {}),
  });
  for (const channel of result.channels) {
    const { stats } = channel;
    options.print(
      `${channel.channel}: ${channel.snapshotPath} — ${channel.snapshot.workspaces.length} workspaces, ${channel.snapshot.entities.length} entities, ${channel.snapshot.flows.length} flows, ${stats.files.modules} modules (${stats.files.cached} cached) in ${channel.durationMs} ms`,
    );
  }
  const { config } = await loadConfig(options.configPath);
  if (!options.skipDiff) {
    const extracted = new Map(result.channels.map((channel) => [channel.channel, channel.snapshot]));
    for (const pair of config.compare) {
      const base = extracted.get(pair.base);
      const head = extracted.get(pair.head);
      if (!base || !head) continue;
      const diff = computeDiff(base, head, { ...(result.repoDir ? { repo: result.repoDir } : {}), config, fetchMissing: result.source.kind === "remote", ...(options.log ? { log: options.log } : {}) });
      const path = diffPath(out, diff);
      writeJson(path, diff);
      options.print(`${pair.base}...${pair.head}: ${path} — ${diff.headline}`);
    }
  }
  return { config, lockKey: result.lock.key };
}
