/**
 * Cloudflare Pages advanced-mode worker (`_worker.js`): serves the Everdoc MCP endpoint at
 * `<base>mcp` and `<base><channel>/mcp` from the deployed static files, answers page requests
 * that prefer Markdown (`Accept: text/markdown`) with the page's `.md` sibling, adds a `Link` to
 * `llms.txt` on pages, and hands everything else to the static asset server. `_routes.json`
 * keeps static assets (scripts, styles, images, data files) away from the worker (every path
 * goes through it when the site was built with `EVERDOC_PROTECT_ALL=true`).
 *
 * Optional bearer auth, configured with Pages environment variables (secrets):
 * - `EVERDOC_TOKEN`: requests to the MCP endpoint must send `Authorization: Bearer <token>`;
 * - `EVERDOC_PROTECT_ALL=true`: every request must (pair with Cloudflare Access for browsers).
 * Without `EVERDOC_TOKEN` the site and MCP endpoint stay open.
 *
 * Optional edge telemetry (off unless configured; see `lib/telemetry.ts`): a Workers Analytics
 * Engine binding `EVERDOC_ANALYTICS`, a JSON webhook `EVERDOC_TELEMETRY_URL`, and/or PostHog
 * (`POSTHOG_KEY`, `POSTHOG_HOST`). Each page, Markdown, llms.txt, and MCP request is recorded after
 * the response is ready (`ctx.waitUntil`), with no IP, user agent, query string, or token.
 */
import { createMcpFetchHandler, createRemoteDataSource, describeMcpRequest, type McpRequestLabel } from "@everdoc/mcp";
import { isPagePath, llmsLinkHeader, markdownCandidates, MARKDOWN_TYPE, prefersMarkdown } from "../lib/negotiate.js";
import { classifyClient, recordTelemetry, telemetryChannel, telemetryEnabled, telemetrySurface, type TelemetryEnv } from "../lib/telemetry.js";

interface Env extends TelemetryEnv {
  ASSETS: { fetch(request: Request): Promise<Response> };
  EVERDOC_TOKEN?: string;
  EVERDOC_PROTECT_ALL?: string;
}

interface ExecutionContext {
  waitUntil(promise: Promise<unknown>): void;
}

/** Replaced with the site's base path, default channel, channels, and noindex flag when `_worker.js` is written. */
const BASE: string = "/__EVERDOC_BASE__/";
const DEFAULT_CHANNEL: string = "__EVERDOC_DEFAULT_CHANNEL__";
const CHANNELS: string[] = "__EVERDOC_CHANNELS__".split(",");
const NOINDEX: string = "__EVERDOC_NOINDEX__";
const TEXT_TYPE = "text/plain; charset=utf-8";
const MCP_PATH = /^(?:[a-z][a-z0-9-]*\/)?mcp\/?$/;

let cached: { origin: string; handler: (request: Request) => Promise<Response> } | undefined;

async function sha256(text: string): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
}

/** Constant-time token check: compares SHA-256 digests, so neither content nor length leaks through timing. */
async function authorized(request: Request, token: string): Promise<boolean> {
  const match = /^Bearer\s+(.+)$/i.exec(request.headers.get("authorization") ?? "");
  const [given, expected] = await Promise.all([sha256(match?.[1]?.trim() ?? ""), sha256(token)]);
  let diff = match ? 0 : 1;
  for (let i = 0; i < expected.length; i++) diff |= (given[i] as number) ^ (expected[i] as number);
  return diff === 0;
}

function unauthorized(): Response {
  return new Response(JSON.stringify({ error: "unauthorized", message: "Send Authorization: Bearer <token>" }), {
    status: 401,
    headers: { "content-type": "application/json; charset=utf-8", "www-authenticate": 'Bearer realm="everdoc"', "cache-control": "no-store" },
  });
}

/** Copy of `response` with extra headers (asset responses are immutable). */
function withHeaders(response: Response, headers: Record<string, string>): Response {
  const copy = new Response(response.body, response);
  for (const [name, value] of Object.entries(headers)) copy.headers.set(name, value);
  return copy;
}

/** Headers every page and Markdown response carries (what `_headers` gives static files). */
function pageHeaders(extra: Record<string, string>): Record<string, string> {
  return { link: llmsLinkHeader(BASE), ...(NOINDEX === "1" ? { "x-robots-tag": "noindex, nofollow" } : {}), ...extra };
}

/** A page request: the Markdown sibling when the client prefers Markdown, else the HTML page with a `Link` to `llms.txt`. */
async function page(request: Request, env: Env, relative: string): Promise<Response> {
  const link = llmsLinkHeader(BASE);
  if (prefersMarkdown(request.headers.get("accept"))) {
    const origin = new URL(request.url).origin;
    for (const candidate of markdownCandidates(relative, DEFAULT_CHANNEL)) {
      const markdown = await env.ASSETS.fetch(new Request(`${origin}${BASE}${candidate}`, { method: request.method, headers: request.headers }));
      if (markdown.ok) return withHeaders(markdown, pageHeaders({ "content-type": MARKDOWN_TYPE, vary: "Accept" }));
    }
  }
  const response = await env.ASSETS.fetch(request);
  return /text\/html/i.test(response.headers.get("content-type") ?? "") ? withHeaders(response, pageHeaders({ vary: "Accept", link })) : response;
}

/** `.md` files and `llms.txt` (routed through the worker so telemetry sees them), with the headers `_headers` would give them. */
async function text(request: Request, env: Env, relative: string): Promise<Response> {
  const response = await env.ASSETS.fetch(request);
  if (!response.ok) return response;
  return withHeaders(response, pageHeaders({ "content-type": relative.endsWith(".md") ? MARKDOWN_TYPE : TEXT_TYPE }));
}

async function handle(request: Request, env: Env, relative: string | undefined, isMcp: boolean): Promise<Response> {
  const url = new URL(request.url);
  const token = env.EVERDOC_TOKEN?.trim();
  if (token && (isMcp || env.EVERDOC_PROTECT_ALL === "true") && !(await authorized(request, token))) return unauthorized();
  if (!isMcp) {
    const read = request.method === "GET" || request.method === "HEAD";
    if (read && relative !== undefined && isPagePath(relative)) return page(request, env, relative);
    if (read && relative !== undefined && /(?:\.md|(?:^|\/)llms(?:-full)?\.txt)$/.test(relative)) return text(request, env, relative);
    return env.ASSETS.fetch(request);
  }
  if (!cached || cached.origin !== url.origin) {
    const source = createRemoteDataSource(`${url.origin}${BASE}`, { fetch: (input, init) => env.ASSETS.fetch(new Request(input, init)) });
    cached = { origin: url.origin, handler: createMcpFetchHandler(source) };
  }
  return cached.handler(request);
}

export default {
  async fetch(request: Request, env: Env, ctx?: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    const relative = url.pathname.startsWith(BASE) ? url.pathname.slice(BASE.length) : `${url.pathname}/` === BASE ? "" : undefined;
    const isMcp = relative !== undefined && MCP_PATH.test(relative);
    // Zero overhead without a telemetry sink: no clone, no timing, no extra work.
    if (!telemetryEnabled(env)) return handle(request, env, relative, isMcp);
    const started = Date.now();
    const label: Promise<McpRequestLabel> = isMcp && request.method === "POST" ? request.clone().text().then((body) => describeMcpRequest(JSON.parse(body)), () => ({})).catch(() => ({})) : Promise.resolve({});
    const record = (status: number, contentType: string | null) => {
      const surface = relative !== undefined ? telemetrySurface(relative, { mcp: isMcp, page: isPagePath(relative), contentType }) : undefined;
      if (!surface) return;
      const clientFamily = classifyClient(request.headers.get("user-agent"));
      const durationMs = Date.now() - started;
      const task = label.then((mcp) => recordTelemetry({ surface, channel: telemetryChannel(relative ?? "", CHANNELS), ...(mcp.method ? { mcpMethod: mcp.method } : {}), ...(mcp.tool ? { mcpTool: mcp.tool } : {}), clientFamily, status, durationMs }, env)).catch(() => {});
      if (ctx) ctx.waitUntil(task);
    };
    let response: Response;
    try {
      response = await handle(request, env, relative, isMcp);
    } catch (error) {
      record(500, null);
      throw error;
    }
    record(response.status, response.headers.get("content-type"));
    return response;
  },
};
