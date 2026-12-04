/**
 * Cloudflare Pages advanced-mode worker (`_worker.js`): serves the Groundtruth MCP endpoint at
 * `<base>mcp` and `<base><channel>/mcp` from the deployed static files, and hands every other
 * request to the static asset server. `_routes.json` limits invocations to the MCP paths.
 */
import { createMcpFetchHandler, createRemoteDataSource } from "@groundtruth/mcp";

interface Env {
  ASSETS: { fetch(request: Request): Promise<Response> };
}

/** Replaced with the site's base path when `_worker.js` is written. */
const BASE: string = "/__GROUNDTRUTH_BASE__/";
const MCP_PATH = /^(?:[a-z][a-z0-9-]*\/)?mcp\/?$/;

let cached: { origin: string; handler: (request: Request) => Promise<Response> } | undefined;

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const relative = url.pathname.startsWith(BASE) ? url.pathname.slice(BASE.length) : undefined;
    if (relative === undefined || !MCP_PATH.test(relative)) return env.ASSETS.fetch(request);
    if (!cached || cached.origin !== url.origin) {
      const source = createRemoteDataSource(`${url.origin}${BASE}`, { fetch: (input, init) => env.ASSETS.fetch(new Request(input, init)) });
      cached = { origin: url.origin, handler: createMcpFetchHandler(source) };
    }
    return cached.handler(request);
  },
};
