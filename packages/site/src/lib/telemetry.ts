/**
 * Edge telemetry for the Cloudflare Pages worker: which surface served a request (HTML page,
 * negotiated Markdown, a `.md` file, `llms.txt`, or the MCP endpoint), on which channel, to which
 * family of client, with what status and latency. Strictly operational: no IP address, no raw
 * user agent, no query string, no token, no request body beyond the MCP method and tool name.
 * Worker-safe (no Node built-ins).
 */

export type TelemetrySurface = "html" | "markdown-negotiated" | "md-file" | "llms-txt" | "mcp";
export type ClientFamily = "claude" | "cursor" | "openai" | "curl" | "browser" | "bot" | "other";

export interface TelemetryEvent {
  surface: TelemetrySurface;
  /** A channel name, or `root` (site root, compare pages, the default-channel MCP endpoint). */
  channel: string;
  /** `initialize`, `tools/list`, `tools/call:search`, ... (MCP only). */
  mcpMethod?: string;
  /** `search`, `get_rules`, ... (MCP tool calls only). */
  mcpTool?: string;
  clientFamily: ClientFamily;
  status: number;
  durationMs: number;
}

/** Bindings and variables the worker reads; telemetry is off unless one of them is set. */
export interface TelemetryEnv {
  /** Workers Analytics Engine dataset binding. */
  EVERDOC_ANALYTICS?: { writeDataPoint(point: { blobs?: string[]; doubles?: number[]; indexes?: string[] }): void };
  /** Any endpoint that accepts the event as a JSON POST. */
  EVERDOC_TELEMETRY_URL?: string;
  /** PostHog project API key (events are sent without person profiles). */
  POSTHOG_KEY?: string;
  /** PostHog ingestion host (default `https://us.i.posthog.com`). */
  POSTHOG_HOST?: string;
}

const FAMILIES: ReadonlyArray<[ClientFamily, RegExp]> = [
  ["claude", /claude|anthropic/i],
  ["cursor", /cursor/i],
  ["openai", /openai|chatgpt|gptbot|oai-searchbot|codex/i],
  ["curl", /^(?:curl|wget|httpie|xh)\b/i],
  ["bot", /bot\b|bot\/|crawler|spider|slurp|crawl|facebookexternalhit|embedly|preview/i],
  ["browser", /^Mozilla\/5\.0 .*(?:Chrome|Safari|Firefox|Edg)\//],
];

/** Coarse client family from a User-Agent header (the header itself is never stored). */
export function classifyClient(userAgent: string | null | undefined): ClientFamily {
  const ua = (userAgent ?? "").trim();
  if (ua === "") return "other";
  for (const [family, pattern] of FAMILIES) if (pattern.test(ua)) return family;
  return "other";
}

/** The surface a request was served from, or undefined for requests telemetry ignores (assets, data files). */
export function telemetrySurface(relative: string, options: { mcp: boolean; page: boolean; contentType: string | null }): TelemetrySurface | undefined {
  if (options.mcp) return "mcp";
  const path = relative.replace(/\/+$/, "");
  if (/(?:^|\/)llms(?:-full)?\.txt$/.test(path)) return "llms-txt";
  if (path.endsWith(".md")) return "md-file";
  if (!options.page) return undefined;
  if (/^text\/markdown/i.test(options.contentType ?? "")) return "markdown-negotiated";
  if (/^text\/html/i.test(options.contentType ?? "")) return "html";
  return undefined;
}

/** First path segment when it names a channel, else `root`. */
export function telemetryChannel(relative: string, channels: readonly string[]): string {
  const first = relative.split("/")[0] ?? "";
  return channels.includes(first) ? first : "root";
}

export function telemetryEnabled(env: TelemetryEnv): boolean {
  return Boolean(env.EVERDOC_ANALYTICS || env.EVERDOC_TELEMETRY_URL?.trim() || env.POSTHOG_KEY?.trim());
}

/**
 * Sends one event to every configured sink: an Analytics Engine data point (blobs: surface,
 * channel, client family, MCP method, MCP tool; doubles: status, duration; index: surface), a JSON
 * POST to `EVERDOC_TELEMETRY_URL`, and a PostHog `everdoc_request` event. Never throws.
 */
export async function recordTelemetry(event: TelemetryEvent, env: TelemetryEnv, send: typeof fetch = fetch): Promise<void> {
  const tasks: Array<Promise<unknown>> = [];
  try {
    env.EVERDOC_ANALYTICS?.writeDataPoint({ blobs: [event.surface, event.channel, event.clientFamily, event.mcpMethod ?? "", event.mcpTool ?? ""], doubles: [event.status, event.durationMs], indexes: [event.surface] });
  } catch {
    // A failing binding must never affect the response.
  }
  const webhook = env.EVERDOC_TELEMETRY_URL?.trim();
  if (webhook) tasks.push(send(webhook, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ event: "everdoc_request", ...event }) }));
  const key = env.POSTHOG_KEY?.trim();
  if (key) {
    const host = (env.POSTHOG_HOST?.trim() || "https://us.i.posthog.com").replace(/\/+$/, "");
    tasks.push(send(`${host}/i/v0/e/`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ api_key: key, event: "everdoc_request", distinct_id: "everdoc-edge", properties: { ...event, $process_person_profile: false } }) }));
  }
  await Promise.allSettled(tasks);
}
