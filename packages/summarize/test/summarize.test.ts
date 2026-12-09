import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Snapshot, SnapshotDiff, SummariesOverlay } from "@everdoc/ir";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildSnapshot } from "../../ir/test/fixture.js";
import { channelJobs, cleanSummary, compareJob, INSTRUCTIONS, resolveLlm, summarize, type ResolvedLlm } from "../src/index.js";

const stable = buildSnapshot();
const nightly: Snapshot = buildSnapshot({ meta: { ...stable.meta, channel: "nightly", ref: "main", commit: "f".repeat(40) } });
const diff: SnapshotDiff = {
  schemaVersion: 1,
  base: { commit: stable.meta.commit, ref: "v1.0.0", channel: "stable", contentHash: stable.contentHash },
  head: { commit: nightly.meta.commit, ref: "main", channel: "nightly", contentHash: nightly.contentHash },
  identical: false,
  headline: "+1 RPC · 1 breaking",
  summary: {
    entities: { added: 1, removed: 0, modified: 1, renamed: 0, moved: 0 },
    severity: { breaking: 1, notable: 1, patch: 0 },
    byKind: {},
    graph: { nodesAdded: 0, nodesRemoved: 0, edgesAdded: 0, edgesRemoved: 0, layerViolationsIntroduced: 0 },
    flows: { added: 0, removed: 0, modified: 0 },
    docs: { becameStale: 0, fixed: 0 },
  },
  entities: [{ id: "rpc:thread.create", kind: "rpc", name: "thread.create", op: "modified", severity: "breaking", breaking: true, reasons: ["input gained required field `projectId`"], fieldChanges: [], evidence: [] }],
  graph: { nodesAdded: [], nodesRemoved: [], edgesAdded: [], edgesRemoved: [], layerViolations: [] },
  flows: { added: [], removed: [], modified: [] },
  docs: { becameStale: [], fixed: [] },
  commits: { source: "git", base: stable.meta.commit, head: nightly.meta.commit, total: 3, cited: 1 },
  notes: [],
} as unknown as SnapshotDiff;

type Call = { url: string; headers: Record<string, string>; body: Record<string, unknown> };

/** A fake provider: records calls and answers in the provider's wire format. */
function fakeFetch(provider: ResolvedLlm["provider"], options: { status?: number[]; usage?: [number, number] } = {}) {
  const calls: Call[] = [];
  const statuses = [...(options.status ?? [])];
  const impl = (async (input: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    calls.push({ url: String(input), headers: init?.headers as Record<string, string>, body });
    const status = statuses.shift() ?? 200;
    if (status !== 200) return new Response(`{"error":"status ${status}"}`, { status });
    const n = calls.length;
    const [input_, output] = options.usage ?? [100, 20];
    const text = `**Summary ${n}.**  It does\nthings.`;
    const payload =
      provider === "anthropic"
        ? { content: [{ type: "text", text }], usage: { input_tokens: input_, output_tokens: output } }
        : provider === "openai"
          ? { choices: [{ message: { content: text } }], usage: { prompt_tokens: input_, completion_tokens: output } }
          : { candidates: [{ content: { parts: [{ text }] } }], usageMetadata: { promptTokenCount: input_, candidatesTokenCount: output } };
    return new Response(JSON.stringify(payload), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  return { calls, impl };
}

let root: string;
let dataDir: string;
let cacheFile: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "everdoc-summarize-"));
  dataDir = join(root, "out");
  cacheFile = join(root, ".everdoc", "cache", "summaries.json");
  for (const [channel, snapshot] of [
    ["stable", stable],
    ["nightly", nightly],
  ] as const) {
    mkdirSync(join(dataDir, channel), { recursive: true });
    writeFileSync(join(dataDir, channel, "snapshot.json"), JSON.stringify(snapshot));
  }
  mkdirSync(join(dataDir, "compare", "stable...nightly"), { recursive: true });
  writeFileSync(join(dataDir, "compare", "stable...nightly", "diff.json"), JSON.stringify(diff));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const anthropic: ResolvedLlm = { provider: "anthropic", model: "claude-haiku-5-5", apiKey: "sk-test", apiKeyEnv: "ANTHROPIC_API_KEY" };

describe("resolveLlm", () => {
  it("detects the first provider with a key, honors config, and treats empty secrets as unset", () => {
    expect(resolveLlm({ mode: "surgical" }, { OPENAI_API_KEY: "o", GEMINI_API_KEY: "g" })).toEqual({ ok: true, llm: { provider: "openai", model: "gpt-5-mini", apiKey: "o", apiKeyEnv: "OPENAI_API_KEY" } });
    expect(resolveLlm({ mode: "surgical" }, { ANTHROPIC_API_KEY: "", GEMINI_API_KEY: " g " })).toMatchObject({ ok: true, llm: { provider: "gemini", apiKey: "g" } });
    expect(resolveLlm({ mode: "surgical", provider: "anthropic" }, { OPENAI_API_KEY: "o" })).toEqual({ ok: false, reason: "no API key: set ANTHROPIC_API_KEY" });
    expect(resolveLlm({ mode: "surgical" }, {})).toEqual({ ok: false, reason: "no API key: set ANTHROPIC_API_KEY, OPENAI_API_KEY, GEMINI_API_KEY" });
    expect(resolveLlm({ mode: "surgical", provider: "openai", model: "local-model", apiKeyEnv: "LOCAL_KEY", baseUrl: "http://localhost:11434/v1/" }, { LOCAL_KEY: "k" })).toEqual({
      ok: true,
      llm: { provider: "openai", model: "local-model", apiKey: "k", apiKeyEnv: "LOCAL_KEY", baseUrl: "http://localhost:11434/v1" },
    });
  });
});

describe("summarize", () => {
  it("writes a summaries.json overlay keyed by content hash, without touching snapshots", async () => {
    const before = readFileSync(join(dataDir, "stable", "snapshot.json"), "utf8");
    const fake = fakeFetch("anthropic");
    const result = await summarize({ dataDir, cacheFile, llm: anthropic, fetch: fake.impl });
    // Per channel: overview + 2 workspaces + 1 key flow, plus the compare TL;DR. The two fixture
    // channels have the same content, so their four channel slices are shared (generated once).
    expect(channelJobs("stable", stable).map((job) => job.slot)).toEqual(["overview", "workspace", "workspace", "flow"]);
    expect(result).toMatchObject({ jobs: 9, cached: 0, shared: 4, generated: 5, skipped: 0, failed: 0, tokens: 600 });
    expect(fake.calls).toHaveLength(5);
    const call = fake.calls[0] as Call;
    expect(call.url).toBe("https://api.anthropic.com/v1/messages");
    expect(call.headers).toMatchObject({ "x-api-key": "sk-test", "anthropic-version": "2023-06-01", "content-type": "application/json" });
    expect(call.body).toMatchObject({ model: "claude-haiku-5-5", max_tokens: expect.any(Number), system: expect.stringContaining("Use only the facts") });
    expect(JSON.stringify(call.body)).not.toContain("export const");

    const overlay = JSON.parse(readFileSync(join(dataDir, "summaries.json"), "utf8")) as SummariesOverlay;
    expect(overlay).toMatchObject({ version: 1, provider: "anthropic", model: "claude-haiku-5-5", promptVersion: 3 });
    expect(overlay.channels["stable"]?.contentHash).toBe(stable.contentHash);
    expect(overlay.channels["nightly"]?.contentHash).toBe(nightly.contentHash);
    expect(overlay.channels["stable"]?.overview?.text).toMatch(/^Summary \d+\. It does things\.$/);
    expect(Object.keys(overlay.channels["stable"]?.workspaces ?? {})).toHaveLength(2);
    expect(Object.keys(overlay.channels["stable"]?.flows ?? {})).toEqual(["flow:create-thread"]);
    expect(overlay.compare["stable...nightly"]).toMatchObject({ baseHash: stable.contentHash, headHash: nightly.contentHash, text: expect.any(String) });
    expect(readFileSync(join(dataDir, "stable", "snapshot.json"), "utf8")).toBe(before);
  });


  it("generates deterministic feature slices, feature overlay entries, and compare feature enrichment", async () => {
    const withFeature = (base: Snapshot): Snapshot => {
      const snapshot = structuredClone(base);
      snapshot.featureFlags = [{
        id: "feature-flag:workflowsEnabled",
        key: "workflowsEnabled",
        kind: "setting",
        maturity: "beta",
        defaultValue: false,
        label: "Workflows",
        description: "Enables workflow automation",
        source: { path: "packages/contracts/src/settings.ts", line: 3 },
      }] as any;
      snapshot.features = [{
        id: "feature:workflow",
        slug: "workflow",
        title: "Workflows",
        seeds: [],
        workspaces: snapshot.workspaces.map((workspace) => workspace.id),
        modules: [],
        entities: [snapshot.entities[0]!.id],
        flows: [snapshot.flows[0]!.id],
        flags: ["feature-flag:workflowsEnabled"],
      }] as any;
      return snapshot;
    };
    const featuredStable = withFeature(stable);
    const featuredNightly = withFeature(nightly);
    writeFileSync(join(dataDir, "stable", "snapshot.json"), JSON.stringify(featuredStable));
    writeFileSync(join(dataDir, "nightly", "snapshot.json"), JSON.stringify(featuredNightly));

    const firstJobs = channelJobs("stable", featuredStable);
    const secondJobs = channelJobs("stable", withFeature(stable));
    expect(secondJobs).toEqual(firstJobs);
    const featureJob = firstJobs.find((job) => job.slot === "feature");
    expect(featureJob).toBeDefined();
    expect(featureJob?.slice).toMatchObject({
      title: "Workflows",
      flags: [{ key: "workflowsEnabled", kind: "setting", maturity: "beta", label: "Workflows", description: "Enables workflow automation", defaultValue: false }],
      tier: "product",
      visuals: [],
      stateMachines: [],
      flows: [featuredStable.flows[0]!.title],
    });

    const featureDiff = { ...structuredClone(diff), features: [
      { id: "feature:workflow", slug: "workflow", status: "added", title: "Workflows", headline: "Workflows added" },
      { id: "feature:billing", slug: "billing", status: "expanded", title: "Billing", headline: "Billing expanded" },
    ] } as SnapshotDiff;
    expect((compareJob(featureDiff).slice as any).features).toEqual([
      { status: "added", title: "Workflows", tier: "product", headline: "Workflows added" },
      { status: "expanded", title: "Billing", tier: "product", headline: "Billing expanded" },
    ]);

    const fake = fakeFetch("anthropic");
    const result = await summarize({ dataDir, cacheFile, llm: anthropic, fetch: fake.impl });
    expect(result.generated).toBe(6);
    const overlay = JSON.parse(readFileSync(join(dataDir, "summaries.json"), "utf8")) as SummariesOverlay;
    expect(overlay.channels["stable"]?.features?.["feature:workflow"]?.text).toMatch(/^Summary \d+\./);
    expect(overlay.channels["nightly"]?.features?.["feature:workflow"]?.text).toBe(overlay.channels["stable"]?.features?.["feature:workflow"]?.text);
  });


  it("prioritizes product-tier features before higher-scored internal subsystems", () => {
    const snapshot = structuredClone(stable);
    const feature = (slug: string, score: number, tier: "product" | "internal") => ({
      id: `feature:${slug}`,
      slug,
      title: slug,
      seeds: [],
      workspaces: [],
      modules: [],
      entities: [],
      flows: [],
      score,
      tier,
    }) as any;
    snapshot.features = [
      ...Array.from({ length: 24 }, (_, index) => feature(`internal-${String(index).padStart(2, "0")}`, 1000 - index, "internal")),
      feature("small-product", 1, "product"),
    ];
    const slots = channelJobs("stable", snapshot).filter((job) => job.slot === "feature");
    expect(slots).toHaveLength(24);
    expect(slots[0]?.slice).toMatchObject({ title: "small-product", tier: "product" });
    expect(slots.some((job) => (job.slice as any).title === "small-product")).toBe(true);
  });

  it("uses the human-first product feature instruction", () => {
    expect(INSTRUCTIONS.feature).toBe("In 2-3 clear sentences for a human reader, explain what this feature lets users do, how they enable or interact with it, and how it works behind the scenes.");
  });

  it("spends zero tokens on a second run over unchanged slices", async () => {
    await summarize({ dataDir, cacheFile, llm: anthropic, fetch: fakeFetch("anthropic").impl });
    const first = readFileSync(join(dataDir, "summaries.json"), "utf8");
    const again = fakeFetch("anthropic");
    const result = await summarize({ dataDir, cacheFile, llm: anthropic, fetch: again.impl });
    expect(again.calls).toHaveLength(0);
    expect(result).toMatchObject({ cached: 5, shared: 4, generated: 0, tokens: 0 });
    expect(readFileSync(join(dataDir, "summaries.json"), "utf8")).toBe(first);
    // A different model is a different cache key.
    const other = fakeFetch("anthropic");
    await summarize({ dataDir, cacheFile, llm: { ...anthropic, model: "claude-sonnet-5-5" }, fetch: other.impl });
    expect(other.calls).toHaveLength(5);
  });

  it("estimates a dry run without calling the provider or writing files", async () => {
    const fake = fakeFetch("anthropic");
    const result = await summarize({ dataDir, cacheFile, llm: anthropic, fetch: fake.impl, dryRun: true });
    expect(fake.calls).toHaveLength(0);
    expect(result.overlayPath).toBeUndefined();
    expect(result.estimatedTokens).toBeGreaterThan(0);
  });

  it("speaks the OpenAI-compatible and Gemini wire formats", async () => {
    const openai = fakeFetch("openai");
    await summarize({ dataDir, cacheFile, llm: { provider: "openai", model: "m", apiKey: "k", apiKeyEnv: "K", baseUrl: "http://localhost:8080/v1" }, fetch: openai.impl });
    expect(openai.calls[0]?.url).toBe("http://localhost:8080/v1/chat/completions");
    expect(openai.calls[0]?.headers).toMatchObject({ authorization: "Bearer k" });
    expect(openai.calls[0]?.body).toMatchObject({ model: "m", max_tokens: expect.any(Number), messages: [{ role: "system" }, { role: "user" }] });
    const official = fakeFetch("openai");
    await summarize({ dataDir, cacheFile: join(root, "c2.json"), llm: { provider: "openai", model: "m", apiKey: "k", apiKeyEnv: "K" }, fetch: official.impl });
    expect(official.calls[0]?.url).toBe("https://api.openai.com/v1/chat/completions");
    expect(official.calls[0]?.body).toHaveProperty("max_completion_tokens");

    const gemini = fakeFetch("gemini");
    const result = await summarize({ dataDir, cacheFile: join(root, "c3.json"), llm: { provider: "gemini", model: "gemini-2.5-flash", apiKey: "g", apiKeyEnv: "G" }, fetch: gemini.impl });
    expect(gemini.calls[0]?.url).toBe("https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent");
    expect(gemini.calls[0]?.headers).toMatchObject({ "x-goog-api-key": "g" });
    expect(gemini.calls[0]?.body).toMatchObject({ systemInstruction: { parts: [{ text: expect.any(String) }] }, generationConfig: { maxOutputTokens: expect.any(Number) } });
    expect(result.generated).toBe(5);
  });

  it("stops at the token budget and keeps what fits", async () => {
    const fake = fakeFetch("anthropic", { usage: [1000, 100] });
    const result = await summarize({ dataDir, cacheFile, llm: anthropic, fetch: fake.impl, budget: { maxTokensPerRun: 1 } });
    expect(fake.calls).toHaveLength(0);
    expect(result).toMatchObject({ generated: 0, skipped: 5, tokens: 0 });
    const overlay = JSON.parse(readFileSync(join(dataDir, "summaries.json"), "utf8")) as SummariesOverlay;
    expect(overlay.channels).toEqual({});
  });

  it("retries rate limits and stops on credential errors", async () => {
    const limited = fakeFetch("anthropic", { status: [429] });
    const ok = await summarize({ dataDir, cacheFile, llm: anthropic, fetch: limited.impl, retryDelayMs: 0 });
    expect(ok.generated).toBe(5);
    expect(limited.calls).toHaveLength(6);

    const denied = fakeFetch("anthropic", { status: [401, 401, 401, 401, 401, 401] });
    const messages: string[] = [];
    const failed = await summarize({ dataDir, cacheFile: join(root, "c4.json"), llm: anthropic, fetch: denied.impl, retryDelayMs: 0, log: (message) => messages.push(message) });
    expect(failed.generated).toBe(0);
    expect(denied.calls.length).toBeLessThanOrEqual(4);
    expect(failed.failed + failed.skipped).toBe(5);
    expect(messages.some((message) => message.includes("stopped: anthropic 401"))).toBe(true);
  });

  it("cleans model output into plain prose", () => {
    expect(cleanSummary('  "**Summary:** The `server` hosts\n\nRPCs."  ')).toBe("The server hosts RPCs.");
    expect(cleanSummary("TL;DR: x")).toBe("x");
    expect(cleanSummary("word ".repeat(400)).length).toBeLessThanOrEqual(900);
  });
});
