import { createReadStream, existsSync, statSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { extname, join, resolve, sep } from "node:path";
import { createDirectoryDataSource, createMcpFetchHandler } from "@groundtruth/mcp";

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".md": "text/markdown; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".xml": "application/xml",
  ".webmanifest": "application/manifest+json",
};

/** Files never served (Cloudflare Pages control files). */
const HIDDEN = new Set(["_worker.js", "_routes.json", "_headers", "_redirects"]);

export interface ServeOptions {
  dir: string;
  port: number;
  host?: string;
  /** Base path the site was built with (default `/`). */
  base?: string;
  log?: (line: string) => void;
}

/** Resolves a URL path to a file in `root`: exact file, `<path>.html`, or `<path>/index.html`. */
export function resolveStaticFile(root: string, pathname: string): string | undefined {
  let decoded: string;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return undefined;
  }
  const clean = decoded.replace(/\/+$/, "");
  const candidates = [clean, `${clean}.html`, join(clean, "index.html")];
  for (const candidate of candidates) {
    const file = resolve(root, `.${candidate.startsWith("/") ? candidate : `/${candidate}`}`);
    if (file !== root && !file.startsWith(root + sep)) return undefined;
    if (HIDDEN.has(file.slice(root.length + 1))) return undefined;
    if (existsSync(file) && statSync(file).isFile()) return file;
  }
  return undefined;
}

async function toRequest(req: IncomingMessage, origin: string): Promise<Request> {
  const headers = new Headers();
  for (const [key, value] of Object.entries(req.headers)) {
    if (Array.isArray(value)) for (const item of value) headers.append(key, item);
    else if (value !== undefined) headers.set(key, value);
  }
  const method = req.method ?? "GET";
  let body: Buffer | undefined;
  if (method !== "GET" && method !== "HEAD") {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    body = Buffer.concat(chunks);
  }
  return new Request(new URL(req.url ?? "/", origin), { method, headers, ...(body ? { body } : {}) });
}

async function sendResponse(res: ServerResponse, response: Response): Promise<void> {
  res.statusCode = response.status;
  response.headers.forEach((value, key) => res.setHeader(key, value));
  res.end(Buffer.from(await response.arrayBuffer()));
}

/**
 * Serves a built Groundtruth site: static files with clean URLs and proper Markdown/JSON
 * content types, plus the MCP Streamable HTTP endpoint at `<base>mcp` and `<base><channel>/mcp`.
 */
export function serveSite(options: ServeOptions): Promise<Server> {
  const root = resolve(options.dir);
  if (!existsSync(root)) throw new Error(`Site directory not found: ${root}`);
  const base = `/${(options.base ?? "/").replace(/^\/+|\/+$/g, "")}/`.replace(/\/+/g, "/");
  const mcp = createMcpFetchHandler(createDirectoryDataSource(root));
  const host = options.host ?? "127.0.0.1";
  const server = createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url ?? "/", `http://${req.headers.host ?? `${host}:${options.port}`}`);
      try {
        if (!url.pathname.startsWith(base) && `${url.pathname}/` !== base) {
          res.writeHead(302, { location: base }).end();
          return;
        }
        const relative = url.pathname.slice(base.length - 1);
        if (/^\/(?:[a-z][a-z0-9-]*\/)?mcp\/?$/.test(relative)) {
          await sendResponse(res, await mcp(await toRequest(req, url.origin)));
          options.log?.(`${req.method} ${url.pathname} (mcp)`);
          return;
        }
        if (req.method !== "GET" && req.method !== "HEAD") {
          res.writeHead(405, { allow: "GET, HEAD" }).end();
          return;
        }
        const file = resolveStaticFile(root, relative);
        if (!file) {
          const notFound = resolveStaticFile(root, "/404");
          res.writeHead(404, { "content-type": "text/html; charset=utf-8" });
          if (notFound && req.method === "GET") createReadStream(notFound).pipe(res);
          else res.end(req.method === "GET" ? `Not found: ${url.pathname}` : undefined);
          return;
        }
        const stat = statSync(file);
        res.writeHead(200, {
          "content-type": TYPES[extname(file).toLowerCase()] ?? "application/octet-stream",
          "content-length": stat.size,
          "cache-control": file.includes(`${sep}_astro${sep}`) ? "public, max-age=31536000, immutable" : "no-cache",
          ...(file.endsWith(".json") ? { "access-control-allow-origin": "*" } : {}),
        });
        if (req.method === "HEAD") res.end();
        else createReadStream(file).pipe(res);
      } catch (error) {
        if (!res.headersSent) res.writeHead(500, { "content-type": "text/plain; charset=utf-8" });
        res.end(`Internal error: ${(error as Error).message}`);
      }
    })();
  });
  return new Promise((resolvePromise, reject) => {
    server.once("error", reject);
    server.listen(options.port, host, () => resolvePromise(server));
  });
}
