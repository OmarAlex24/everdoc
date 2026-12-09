import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { canonicalStringify, SUMMARIES_FILE, type ChannelSummaries, type Snapshot, type SnapshotDiff, type SummariesOverlay } from "@everdoc/ir";
import type { LlmConfig } from "@everdoc/sdk";
import { complete, ProviderError, type ResolvedLlm } from "./providers.js";
import { channelJobs, compareJob, INSTRUCTIONS, PROMPT_VERSION, SYSTEM_PROMPT, type SummaryJob } from "./slices.js";

export const DEFAULT_MAX_TOKENS_PER_RUN = 150_000;
const CONCURRENCY = 4;
const MAX_TEXT = 900;

interface CacheFile {
  version: 1;
  /** Summary text by job hash. */
  entries: Record<string, string>;
}

export interface SummarizeOptions {
  /** Output directory of `everdoc extract` (`<channel>/snapshot.json`, `compare/<pair>/diff.json`). */
  dataDir: string;
  /** Content-hash cache, e.g. `.everdoc/cache/summaries.json`. */
  cacheFile: string;
  llm: ResolvedLlm;
  /** `llm.budget` of the config. */
  budget?: LlmConfig["budget"];
  /** Count jobs, cache hits, and estimated tokens without calling the provider or writing files. */
  dryRun?: boolean;
  fetch?: typeof fetch;
  log?: (message: string) => void;
  /** Retry backoff base in ms (tests use 0). */
  retryDelayMs?: number;
}

export interface SummarizeResult {
  /** Path of the overlay written (`<dataDir>/summaries.json`), unless a dry run. */
  overlayPath?: string;
  jobs: number;
  /** Found in the cache (zero tokens). */
  cached: number;
  /** Identical to another job of this run (e.g. a workspace unchanged between channels). */
  shared: number;
  generated: number;
  /** Left out because the token budget would be exceeded. */
  skipped: number;
  failed: number;
  /** Input + output tokens spent (reported by the provider, else estimated). */
  tokens: number;
  /** Dry run: tokens the uncached jobs would roughly cost. */
  estimatedTokens: number;
}

/** Cache key of a job: hash of the normalized slice, prompt version, provider, and model. */
export function jobHash(job: SummaryJob, llm: Pick<ResolvedLlm, "provider" | "model">): string {
  return createHash("sha256")
    .update(canonicalStringify({ slot: job.slot, slice: job.slice }))
    .update(`\0${PROMPT_VERSION}\0${llm.provider}:${llm.model}`)
    .digest("hex")
    .slice(0, 32);
}

export function jobPrompt(job: SummaryJob): string {
  return `${INSTRUCTIONS[job.slot]}\n\n${JSON.stringify(job.slice)}`;
}

/** Rough token estimate (4 characters per token) used for budgeting before a call. */
export function estimateTokens(job: SummaryJob): number {
  return Math.ceil((SYSTEM_PROMPT.length + jobPrompt(job).length) / 4) + job.maxOutputTokens;
}

/** Plain prose: no markdown emphasis, wrapping quotes, or line breaks; capped length. */
export function cleanSummary(text: string): string {
  let out = text
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/\*\*|__|`/g, "")
    .replace(/^#+\s*/gm, "")
    .replace(/\s+/g, " ")
    .trim();
  out = out.replace(/^["“](.*)["”]$/, "$1").replace(/^(summary|tl;dr)\s*:\s*/i, "").trim();
  if (out.length > MAX_TEXT) out = `${out.slice(0, MAX_TEXT - 1).replace(/\s+\S*$/, "")}…`;
  return out;
}

function readJson<T>(path: string): T {
  return JSON.parse(readFileSync(path, "utf8")) as T;
}

/** Snapshots and diffs of an output directory. */
export function readData(dataDir: string): { snapshots: Array<{ channel: string; snapshot: Snapshot }>; diffs: SnapshotDiff[] } {
  const root = resolve(dataDir);
  const snapshots = readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && existsSync(join(root, entry.name, "snapshot.json")))
    .map((entry) => entry.name)
    .sort()
    .map((channel) => ({ channel, snapshot: readJson<Snapshot>(join(root, channel, "snapshot.json")) }));
  const compare = join(root, "compare");
  const diffs = existsSync(compare)
    ? readdirSync(compare, { withFileTypes: true })
        .filter((entry) => entry.isDirectory() && existsSync(join(compare, entry.name, "diff.json")))
        .map((entry) => entry.name)
        .sort()
        .map((pair) => readJson<SnapshotDiff>(join(compare, pair, "diff.json")))
    : [];
  return { snapshots, diffs };
}

/**
 * Writes `<dataDir>/summaries.json`: overview, workspace/family, key-flow, feature, and compare summaries.
 * Each summary is looked up by {@link jobHash} in the cache first, so unchanged slices cost zero
 * tokens; new ones are generated until `budget.maxTokensPerRun` would be exceeded. Snapshots are
 * never modified, and the cache keeps only this run's entries.
 */
export async function summarize(options: SummarizeOptions): Promise<SummarizeResult> {
  const { llm, log } = options;
  const { snapshots, diffs } = readData(options.dataDir);
  const jobs: SummaryJob[] = [...snapshots.flatMap(({ channel, snapshot }) => channelJobs(channel, snapshot)), ...diffs.map(compareJob)];
  const cache: CacheFile = existsSync(options.cacheFile) ? readJson<CacheFile>(options.cacheFile) : { version: 1, entries: {} };
  const entries = cache.version === 1 && cache.entries ? cache.entries : {};
  const texts = new Map<string, string>();
  const hashes = jobs.map((job) => jobHash(job, llm));
  const pending: number[] = [];
  const seen = new Set<string>();
  let cached = 0;
  hashes.forEach((hash, index) => {
    if (seen.has(hash)) return;
    seen.add(hash);
    const hit = entries[hash];
    if (hit !== undefined) {
      texts.set(hash, hit);
      cached++;
    } else {
      pending.push(index);
    }
  });
  const result: SummarizeResult = { jobs: jobs.length, cached, shared: jobs.length - seen.size, generated: 0, skipped: 0, failed: 0, tokens: 0, estimatedTokens: pending.reduce((sum, index) => sum + estimateTokens(jobs[index] as SummaryJob), 0) };
  if (options.dryRun) return result;

  const budget = options.budget?.maxTokensPerRun ?? DEFAULT_MAX_TOKENS_PER_RUN;
  let reserved = 0;
  let aborted: string | undefined;
  const queue = [...pending];
  const worker = async () => {
    for (;;) {
      if (aborted) return;
      const index = queue.shift();
      if (index === undefined) return;
      const job = jobs[index] as SummaryJob;
      const hash = hashes[index] as string;
      const estimate = estimateTokens(job);
      if (result.tokens + reserved + estimate > budget) {
        result.skipped++;
        continue;
      }
      reserved += estimate;
      try {
        const completion = await withRetry(() => complete(llm, { system: SYSTEM_PROMPT, prompt: jobPrompt(job), maxOutputTokens: job.maxOutputTokens }, options.fetch), options.retryDelayMs ?? 1000);
        const text = cleanSummary(completion.text);
        result.tokens += completion.inputTokens !== undefined && completion.outputTokens !== undefined ? completion.inputTokens + completion.outputTokens : estimate;
        if (text) {
          texts.set(hash, text);
          result.generated++;
        } else {
          result.failed++;
        }
      } catch (error) {
        result.failed++;
        // Credentials, quota, or a bad model ID fail every call alike: stop instead of repeating it.
        if (error instanceof ProviderError && !error.retryable) aborted = error.message;
        else log?.(`summaries: ${job.slot} ${job.id || job.scope} failed: ${(error as Error).message}`);
      } finally {
        reserved -= estimate;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, Math.max(1, pending.length)) }, worker));
  if (aborted) {
    result.skipped += queue.length;
    log?.(`summaries: stopped: ${aborted}`);
  }

  const overlay: SummariesOverlay = { version: 1, provider: llm.provider, model: llm.model, promptVersion: PROMPT_VERSION, channels: {}, compare: {} };
  const hashOf = new Map(snapshots.map(({ channel, snapshot }) => [channel, snapshot.contentHash]));
  jobs.forEach((job, index) => {
    const hash = hashes[index] as string;
    const text = texts.get(hash);
    if (text === undefined) return;
    if (job.slot === "compare") {
      const diff = diffs.find((candidate) => compareJob(candidate).scope === job.scope);
      if (diff) overlay.compare[job.scope] = { text, hash, baseHash: diff.base.contentHash, headHash: diff.head.contentHash };
      return;
    }
    const channel: ChannelSummaries = (overlay.channels[job.scope] ??= { contentHash: hashOf.get(job.scope) ?? "", workspaces: {}, flows: {} });
    if (job.slot === "overview") channel.overview = { text, hash };
    else if (job.slot === "flow") channel.flows[job.id] = { text, hash };
    else if (job.slot === "feature") (channel.features ??= {})[job.id] = { text, hash };
    else channel.workspaces[job.id] = { text, hash };
  });
  const overlayPath = join(resolve(options.dataDir), SUMMARIES_FILE);
  writeFileSync(overlayPath, `${canonicalStringify(overlay, { indent: 1 })}\n`);
  mkdirSync(dirname(resolve(options.cacheFile)), { recursive: true });
  const kept = Object.fromEntries([...texts].sort(([a], [b]) => (a < b ? -1 : 1)));
  writeFileSync(options.cacheFile, `${JSON.stringify({ version: 1, entries: kept } satisfies CacheFile, null, 1)}\n`);
  return { ...result, overlayPath };
}

async function withRetry<T>(run: () => Promise<T>, delayMs: number): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await run();
    } catch (error) {
      if (!(error instanceof ProviderError) || !error.retryable || attempt >= 2) throw error;
      await new Promise((resolveDelay) => setTimeout(resolveDelay, delayMs * 3 ** attempt));
    }
  }
}
