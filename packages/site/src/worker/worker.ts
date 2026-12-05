/**
 * Cloudflare Pages advanced-mode worker (`_worker.js`): serves the Groundtruth MCP endpoint at
 * `<base>mcp` and `<base><channel>/mcp` from the deployed static files, and hands every other
 * request to the static asset server. `_routes.json` limits invocations to the MCP paths (to every
 * path when the site was built with `GROUNDTRUTH_PROTECT_ALL=true`).
 *
 * Optional bearer auth, configured with Pages environment variables (secrets):
 * - `GROUNDTRUTH_TOKEN`: requests to the MCP endpoint must send `Authorization: Bearer <token>`;
 * - `GROUNDTRUTH_PROTECT_ALL=true`: every request must (pair with Cloudflare Access for browsers).
 * Without `GROUNDTRUTH_TOKEN` the site and MCP endpoint stay open.
 */
import { createMcpFetchHandler, createRemoteDataSource } from "@groundtruth/mcp";

interface Env {
  ASSETS: { fetch(request: Request): Promise<Response> };
  GROUNDTRUTH_TOKEN?: string;
  GROUNDTRUTH_PROTECT_ALL?: string;
}

/** Replaced with the site's base path when `_worker.js` is written. */
const BASE: string = "/__GROUNDTRUTH_BASE__/";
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
    headers: { "content-type": "application/json; charset=utf-8", "www-authenticate": 'Bearer realm="groundtruth"', "cache-control": "no-store" },
  });
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const relative = url.pathname.startsWith(BASE) ? url.pathname.slice(BASE.length) : undefined;
    const isMcp = relative !== undefined && MCP_PATH.test(relative);
    const token = env.GROUNDTRUTH_TOKEN?.trim();
    if (token && (isMcp || env.GROUNDTRUTH_PROTECT_ALL === "true") && !(await authorized(request, token))) return unauthorized();
    if (!isMcp) return env.ASSETS.fetch(request);
    if (!cached || cached.origin !== url.origin) {
      const source = createRemoteDataSource(`${url.origin}${BASE}`, { fetch: (input, init) => env.ASSETS.fetch(new Request(input, init)) });
      cached = { origin: url.origin, handler: createMcpFetchHandler(source) };
    }
    return cached.handler(request);
  },
};
