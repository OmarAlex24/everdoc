import { createReadStream, existsSync, readFileSync, statSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { extname, join, resolve, sep } from "node:path";
import { createDirectoryDataSource, createMcpFetchHandler } from "@everdoc/mcp";
import { isPagePath, llmsLinkHeader, markdownCandidates, MARKDOWN_TYPE, prefersMarkdown } from "@everdoc/site";
import { createTokenAuth, isHttps, loginPage, safeEqual, safeNext, type TokenAuth } from "./auth.js";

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
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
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
  /**
   * Require this token for everything except `/healthz`: `Authorization: Bearer <token>` (pages,
   * data, and MCP), or a browser session from the sign-in page at `<base>_auth/login` (pages and data).
   */
  token?: string;
  log?: (line: string) => void;
}

const MAX_LOGIN_BODY = 8 * 1024;

function hostOf(origin: string): string | undefined {
  try {
    return new URL(origin).host;
  } catch {
    return undefined;
  }
}

async function readForm(req: IncomingMessage): Promise<URLSearchParams | undefined> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_LOGIN_BODY) return undefined;
    chunks.push(chunk as Buffer);
  }
  return new URLSearchParams(Buffer.concat(chunks).toString("utf8"));
}

/** Title and default channel from the site's `everdoc.json`. */
function siteInfo(root: string): { title: string; defaultChannel?: string } {
  try {
    const manifest = JSON.parse(readFileSync(join(root, "everdoc.json"), "utf8")) as { title?: unknown; channels?: Array<{ name?: unknown }> };
    const channel = manifest.channels?.[0]?.name;
    return { title: typeof manifest.title === "string" && manifest.title.trim() !== "" ? manifest.title : "Everdoc", ...(typeof channel === "string" ? { defaultChannel: channel } : {}) };
  } catch {
    return { title: "Everdoc" };
  }
}

/**
 * Handles the auth routes and gates every other request. Returns true when the request was
 * answered (sign-in page, redirect, or 401) and must not be served.
 */
async function gate(req: IncomingMessage, res: ServerResponse, url: URL, relative: string, base: string, auth: TokenAuth, token: string, title: string): Promise<boolean> {
  const method = req.method ?? "GET";
  const cookie = { secure: isHttps(req), path: base };
  const loginPath = `${base}_auth/login`;
  const noStore = { "cache-control": "no-store", "x-robots-tag": "noindex, nofollow" };
  if (relative === "/_auth/login" || relative === "/_auth/logout") {
    if (method === "POST") {
      // Cross-site form posts are refused (login CSRF, forced logout).
      const origin = req.headers.origin;
      if (origin && origin !== "null" && hostOf(origin) !== req.headers.host) {
        res.writeHead(403, { "content-type": "text/plain; charset=utf-8", ...noStore }).end("Cross-site request refused");
        return true;
      }
    }
    if (relative === "/_auth/logout") {
      if (method !== "POST") {
        res.writeHead(405, { allow: "POST", ...noStore }).end();
        return true;
      }
      res.writeHead(303, { location: loginPath, "set-cookie": auth.clear(cookie), ...noStore }).end();
      return true;
    }
    if (method === "GET" || method === "HEAD") {
      const next = safeNext(url.searchParams.get("next"), base, base);
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", ...noStore });
      res.end(method === "HEAD" ? undefined : loginPage({ title, action: loginPath, next }));
      return true;
    }
    if (method !== "POST") {
      res.writeHead(405, { allow: "GET, HEAD, POST", ...noStore }).end();
      return true;
    }
    const form = await readForm(req);
    const next = safeNext(form?.get("next"), base, base);
    if (form && safeEqual(form.get("token") ?? "", token)) {
      res.writeHead(303, { location: next, "set-cookie": auth.issue(cookie), ...noStore }).end();
    } else {
      res.writeHead(401, { "content-type": "text/html; charset=utf-8", ...noStore });
      res.end(loginPage({ title, action: loginPath, next, error: "That token is not valid." }));
    }
    return true;
  }
  const isMcp = /^\/(?:[a-z][a-z0-9-]*\/)?mcp\/?$/.test(relative);
  const read = method === "GET" || method === "HEAD";
  // Bearer tokens open everything; browser sessions open pages and data (reads only), never MCP.
  if (auth.bearer(req.headers.authorization) || (!isMcp && read && auth.session(req.headers.cookie))) return false;
  if (!isMcp && read && /text\/html/i.test(String(req.headers.accept ?? ""))) {
    res.writeHead(302, { location: `${loginPath}?next=${encodeURIComponent(url.pathname + url.search)}`, ...noStore }).end();
  } else {
    res.writeHead(401, { "content-type": "application/json; charset=utf-8", "www-authenticate": 'Bearer realm="everdoc"', ...noStore });
    res.end(`${JSON.stringify({ error: "unauthorized", message: "Send Authorization: Bearer <token>" })}\n`);
  }
  return true;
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
 * Serves a built Everdoc site: static files with clean URLs and proper Markdown/JSON
 * content types, Markdown for agents (pages requested with `Accept: text/markdown` get their
 * `.md` sibling; pages link `llms.txt`), plus the MCP Streamable HTTP endpoint at `<base>mcp` and `<base><channel>/mcp`.
 * `GET /healthz` always answers `{ "ok": true }`. With `token`, every other request is authenticated.
 */
export function serveSite(options: ServeOptions): Promise<Server> {
  const root = resolve(options.dir);
  if (!existsSync(root)) throw new Error(`Site directory not found: ${root}`);
  const base = `/${(options.base ?? "/").replace(/^\/+|\/+$/g, "")}/`.replace(/\/+/g, "/");
  const mcp = createMcpFetchHandler(createDirectoryDataSource(root));
  const host = options.host ?? "127.0.0.1";
  const token = options.token?.trim() || undefined;
  const auth = token ? createTokenAuth(token) : undefined;
  const { title, defaultChannel } = siteInfo(root);
  const link = llmsLinkHeader(base);
  const server = createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url ?? "/", `http://${req.headers.host ?? `${host}:${options.port}`}`);
      try {
        if (url.pathname === "/healthz" || url.pathname === `${base}healthz`) {
          res.writeHead(200, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" }).end(`${JSON.stringify({ ok: true })}\n`);
          return;
        }
        if (!url.pathname.startsWith(base) && `${url.pathname}/` !== base) {
          res.writeHead(302, { location: base }).end();
          return;
        }
        const relative = url.pathname.slice(base.length - 1);
        if (auth && token && (await gate(req, res, url, relative, base, auth, token, title))) {
          options.log?.(`${req.method} ${url.pathname} (${res.statusCode})`);
          return;
        }
        if (/^\/(?:[a-z][a-z0-9-]*\/)?mcp\/?$/.test(relative)) {
          await sendResponse(res, await mcp(await toRequest(req, url.origin)));
          options.log?.(`${req.method} ${url.pathname} (mcp)`);
          return;
        }
        if (req.method !== "GET" && req.method !== "HEAD") {
          res.writeHead(405, { allow: "GET, HEAD" }).end();
          return;
        }
        let file = resolveStaticFile(root, relative);
        // Markdown for agents: a page requested with `Accept: text/markdown` is answered with its `.md` sibling.
        const page = file !== undefined && file.endsWith(".html") && isPagePath(relative.slice(1));
        if (page && prefersMarkdown(req.headers.accept)) {
          const markdown = markdownCandidates(relative.slice(1), defaultChannel).map((candidate) => resolveStaticFile(root, `/${candidate}`)).find((candidate) => candidate !== undefined);
          if (markdown) file = markdown;
        }
        if (!file) {
          const notFound = resolveStaticFile(root, "/404");
          res.writeHead(404, { "content-type": "text/html; charset=utf-8" });
          if (notFound && req.method === "GET") createReadStream(notFound).pipe(res);
          else res.end(req.method === "GET" ? `Not found: ${url.pathname}` : undefined);
          return;
        }
        const stat = statSync(file);
        const vary = [...(page ? ["Accept"] : []), ...(auth ? ["Authorization", "Cookie"] : [])].join(", ");
        res.writeHead(200, {
          "content-type": page && file.endsWith(".txt") ? MARKDOWN_TYPE : (TYPES[extname(file).toLowerCase()] ?? "application/octet-stream"),
          "content-length": stat.size,
          "cache-control": file.includes(`${sep}_astro${sep}`) ? `${auth ? "private" : "public"}, max-age=31536000, immutable` : auth ? "private, no-cache" : "no-cache",
          ...(page ? { link } : {}),
          ...(vary ? { vary } : {}),
          ...(auth ? { "x-robots-tag": "noindex, nofollow" } : {}),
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
