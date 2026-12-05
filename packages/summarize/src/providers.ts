/**
 * Provider-agnostic chat completion over native `fetch` (no SDKs): Anthropic Messages, OpenAI
 * (or any OpenAI-compatible) Chat Completions, and Gemini `generateContent`.
 */
import type { LlmConfig, LlmProvider } from "@groundtruth/sdk";

export const DEFAULT_MODELS: Record<LlmProvider, string> = {
  anthropic: "claude-haiku-5-5",
  openai: "gpt-5-mini",
  gemini: "gemini-2.5-flash",
};

export const DEFAULT_KEY_ENV: Record<LlmProvider, string> = {
  anthropic: "ANTHROPIC_API_KEY",
  openai: "OPENAI_API_KEY",
  gemini: "GEMINI_API_KEY",
};

const DETECTION_ORDER: readonly LlmProvider[] = ["anthropic", "openai", "gemini"];

export interface ResolvedLlm {
  provider: LlmProvider;
  model: string;
  apiKey: string;
  apiKeyEnv: string;
  baseUrl?: string;
}

export type LlmResolution = { ok: true; llm: ResolvedLlm } | { ok: false; reason: string };

/**
 * Provider, model, and key for summaries: the configured provider (its key variable must be set),
 * or the first provider whose default key variable is set. Empty variables count as unset (CI
 * passes missing secrets as empty strings).
 */
export function resolveLlm(config: LlmConfig | undefined, env: NodeJS.ProcessEnv): LlmResolution {
  const value = (name: string) => {
    const raw = env[name];
    return raw && raw.trim() !== "" ? raw.trim() : undefined;
  };
  const candidates = config?.provider ? [config.provider] : DETECTION_ORDER;
  for (const provider of candidates) {
    const apiKeyEnv = config?.apiKeyEnv ?? DEFAULT_KEY_ENV[provider];
    const apiKey = value(apiKeyEnv);
    if (!apiKey) continue;
    return { ok: true, llm: { provider, model: config?.model ?? DEFAULT_MODELS[provider], apiKey, apiKeyEnv, ...(config?.baseUrl ? { baseUrl: config.baseUrl.replace(/\/+$/, "") } : {}) } };
  }
  const wanted = config?.apiKeyEnv ? [config.apiKeyEnv] : candidates.map((provider) => DEFAULT_KEY_ENV[provider]);
  return { ok: false, reason: `no API key: set ${wanted.join(", ")}` };
}

export interface CompletionRequest {
  system: string;
  prompt: string;
  maxOutputTokens: number;
}

export interface Completion {
  text: string;
  inputTokens?: number;
  outputTokens?: number;
}

export class ProviderError extends Error {
  constructor(
    message: string,
    readonly status: number,
    /** 429 and 5xx: worth retrying. */
    readonly retryable: boolean,
  ) {
    super(message);
    this.name = "ProviderError";
  }
}

type Fetch = typeof fetch;

/** One completion. Throws {@link ProviderError} on HTTP errors and unreadable responses. */
export async function complete(llm: ResolvedLlm, request: CompletionRequest, fetchImpl: Fetch = fetch): Promise<Completion> {
  const call = async (url: string, headers: Record<string, string>, body: unknown): Promise<Record<string, unknown>> => {
    const response = await fetchImpl(url, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
    const text = await response.text();
    if (!response.ok) throw new ProviderError(`${llm.provider} ${response.status}: ${text.slice(0, 300)}`, response.status, response.status === 429 || response.status >= 500);
    try {
      return JSON.parse(text) as Record<string, unknown>;
    } catch {
      throw new ProviderError(`${llm.provider}: response is not JSON`, response.status, false);
    }
  };
  switch (llm.provider) {
    case "anthropic": {
      const json = await call(
        `${llm.baseUrl ?? "https://api.anthropic.com"}/v1/messages`,
        { "x-api-key": llm.apiKey, "anthropic-version": "2023-06-01" },
        { model: llm.model, max_tokens: request.maxOutputTokens, system: request.system, messages: [{ role: "user", content: request.prompt }] },
      );
      const content = (json["content"] as Array<{ type?: string; text?: string }> | undefined) ?? [];
      const usage = json["usage"] as { input_tokens?: number; output_tokens?: number } | undefined;
      return withUsage(content.filter((part) => part.type === "text").map((part) => part.text ?? "").join(""), usage?.input_tokens, usage?.output_tokens);
    }
    case "openai": {
      // Custom endpoints (OpenAI-compatible servers) commonly accept only `max_tokens`.
      const limit = llm.baseUrl ? { max_tokens: request.maxOutputTokens } : { max_completion_tokens: request.maxOutputTokens };
      const json = await call(
        `${llm.baseUrl ?? "https://api.openai.com/v1"}/chat/completions`,
        { authorization: `Bearer ${llm.apiKey}` },
        { model: llm.model, ...limit, messages: [{ role: "system", content: request.system }, { role: "user", content: request.prompt }] },
      );
      const choices = (json["choices"] as Array<{ message?: { content?: string } }> | undefined) ?? [];
      const usage = json["usage"] as { prompt_tokens?: number; completion_tokens?: number } | undefined;
      return withUsage(choices[0]?.message?.content ?? "", usage?.prompt_tokens, usage?.completion_tokens);
    }
    case "gemini": {
      const json = await call(
        `${llm.baseUrl ?? "https://generativelanguage.googleapis.com/v1beta"}/models/${encodeURIComponent(llm.model)}:generateContent`,
        { "x-goog-api-key": llm.apiKey },
        { systemInstruction: { parts: [{ text: request.system }] }, contents: [{ role: "user", parts: [{ text: request.prompt }] }], generationConfig: { maxOutputTokens: request.maxOutputTokens } },
      );
      const candidates = (json["candidates"] as Array<{ content?: { parts?: Array<{ text?: string }> } }> | undefined) ?? [];
      const usage = json["usageMetadata"] as { promptTokenCount?: number; candidatesTokenCount?: number } | undefined;
      return withUsage((candidates[0]?.content?.parts ?? []).map((part) => part.text ?? "").join(""), usage?.promptTokenCount, usage?.candidatesTokenCount);
    }
  }
}

function withUsage(text: string, inputTokens: number | undefined, outputTokens: number | undefined): Completion {
  return { text, ...(inputTokens !== undefined ? { inputTokens } : {}), ...(outputTokens !== undefined ? { outputTokens } : {}) };
}
