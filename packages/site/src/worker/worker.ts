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
 */
import { createMcpFetchHandler, createRemoteDataSource } from "@everdoc/mcp";
import { isPagePath, llmsLinkHeader, markdownCandidates, MARKDOWN_TYPE, prefersMarkdown } from "../lib/negotiate.js";

interface Env {
  ASSETS: { fetch(request: Request): Promise<Response> };
  EVERDOC_TOKEN?: string;
  EVERDOC_PROTECT_ALL?: string;
}

/** Replaced with the site's base path and default channel when `_worker.js` is written. */
const BASE: string = "/__EVERDOC_BASE__/";
const DEFAULT_CHANNEL: string = "__EVERDOC_DEFAULT_CHANNEL__";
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

/** A page request: the Markdown sibling when the client prefers Markdown, else the HTML page with a `Link` to `llms.txt`. */
async function page(request: Request, env: Env, relative: string): Promise<Response> {
  const link = llmsLinkHeader(BASE);
  if (prefersMarkdown(request.headers.get("accept"))) {
    const origin = new URL(request.url).origin;
    for (const candidate of markdownCandidates(relative, DEFAULT_CHANNEL)) {
      const markdown = await env.ASSETS.fetch(new Request(`${origin}${BASE}${candidate}`, { method: request.method, headers: request.headers }));
      if (markdown.ok) return withHeaders(markdown, { "content-type": MARKDOWN_TYPE, vary: "Accept", link });
    }
  }
  const response = await env.ASSETS.fetch(request);
  return /text\/html/i.test(response.headers.get("content-type") ?? "") ? withHeaders(response, { vary: "Accept", link }) : response;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const relative = url.pathname.startsWith(BASE) ? url.pathname.slice(BASE.length) : `${url.pathname}/` === BASE ? "" : undefined;
    const isMcp = relative !== undefined && MCP_PATH.test(relative);
    const token = env.EVERDOC_TOKEN?.trim();
    if (token && (isMcp || env.EVERDOC_PROTECT_ALL === "true") && !(await authorized(request, token))) return unauthorized();
    if (!isMcp) {
      const read = request.method === "GET" || request.method === "HEAD";
      return read && relative !== undefined && isPagePath(relative) ? page(request, env, relative) : env.ASSETS.fetch(request);
    }
    if (!cached || cached.origin !== url.origin) {
      const source = createRemoteDataSource(`${url.origin}${BASE}`, { fetch: (input, init) => env.ASSETS.fetch(new Request(input, init)) });
      cached = { origin: url.origin, handler: createMcpFetchHandler(source) };
    }
    return cached.handler(request);
  },
};
