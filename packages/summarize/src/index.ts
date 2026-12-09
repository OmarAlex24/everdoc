/**
 * @everdoc/summarize — optional, surgical human summaries for Everdoc snapshots: a 2–3
 * sentence repository overview, one or two sentences per workspace and package family, a
 * narrative per key flow, and a TL;DR per channel diff. Written to a `summaries.json` overlay
 * (snapshots are never touched), cached by content hash so unchanged slices cost zero tokens,
 * over native `fetch` with Anthropic, OpenAI (or OpenAI-compatible), or Gemini. Structure is
 * never model-derived; with `llm.mode: "off"` nothing here runs.
 */
export { summarize, readData, jobHash, jobPrompt, estimateTokens, cleanSummary, DEFAULT_MAX_TOKENS_PER_RUN, type SummarizeOptions, type SummarizeResult } from "./summarize.js";
export { resolveLlm, complete, ProviderError, DEFAULT_MODELS, DEFAULT_KEY_ENV, type ResolvedLlm, type LlmResolution, type CompletionRequest, type Completion } from "./providers.js";
export { channelJobs, compareJob, comparePairKey, keyFlows, PROMPT_VERSION, SYSTEM_PROMPT, INSTRUCTIONS, MAX_FEATURE_SUMMARIES, MAX_FLOW_SUMMARIES, type SummaryJob, type SummarySlot } from "./slices.js";
