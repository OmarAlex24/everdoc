import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { buildSiteManifest } from "@everdoc/llms";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildSnapshot } from "../../ir/test/fixture.js";

const bundle = fileURLToPath(new URL("../dist/worker.js", import.meta.url));

interface Worker {
  fetch(request: Request, env: { ASSETS: { fetch(request: Request): Promise<Response> } }): Promise<Response>;
}

/** The deployed `_worker.js` artifact (built by `pnpm build`), exercised against a fake ASSETS binding. */
describe.skipIf(!existsSync(bundle))("Cloudflare Pages worker bundle", () => {
  let root: string;
  let worker: Worker;
  const served: string[] = [];
  const env = {
    ASSETS: {
      async fetch(request: Request): Promise<Response> {
        const path = decodeURIComponent(new URL(request.url).pathname).replace(/^\/atlas\//, "");
        served.push(path);
        const file = join(root, "site", path);
        const type = path.endsWith(".json") ? "application/json" : path.endsWith(".html") ? "text/html; charset=utf-8" : path.endsWith(".md") ? "text/markdown" : "text/plain";
        return existsSync(file) ? new Response(readFileSync(file), { headers: { "content-type": type } }) : new Response("Not found", { status: 404 });
      },
    },
  };
  const rpc = (path: string, body: unknown) =>
    worker.fetch(new Request(`https://atlas.example${path}`, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify(body) }), env);

  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), "everdoc-worker-"));
    const stable = buildSnapshot();
    const nightly = buildSnapshot({ meta: { ...stable.meta, channel: "nightly", commit: "f".repeat(40) } });
    const put = (path: string, text: string) => {
      mkdirSync(dirname(join(root, "site", path)), { recursive: true });
      writeFileSync(join(root, "site", path), text);
    };
    put("everdoc.json", JSON.stringify(buildSiteManifest({ title: "Acme", channels: [{ name: "stable", snapshot: stable }, { name: "nightly", snapshot: nightly }] })));
    put("stable/snapshot.json", JSON.stringify(stable));
    put("nightly/snapshot.json", JSON.stringify(nightly));
    put("index.html", "<!doctype html><title>home</title>");
    put("stable/architecture.html", "<!doctype html><title>architecture</title>");
    put("stable/architecture.md", "# Architecture\n");
    put("stable/index.md", "# Acme architecture\n");
    put("compare/stable...nightly.html", "<!doctype html><title>compare</title>");
    put("compare/stable...nightly.md", "# stable → nightly\n");
    put("llms.txt", "# Acme\n");
    const file = join(root, "_worker.mjs");
    writeFileSync(file, readFileSync(bundle, "utf8").split("/__EVERDOC_BASE__/").join("/atlas/").split("__EVERDOC_DEFAULT_CHANNEL__").join("stable"));
    worker = ((await import(pathToFileURL(file).href)) as { default: Worker }).default;
  });

  afterAll(() => rmSync(root, { recursive: true, force: true }));

  it("passes non-MCP requests through to the static assets", async () => {
    const response = await worker.fetch(new Request("https://atlas.example/atlas/index.html"), env);
    expect(await response.text()).toContain("<title>home</title>");
  });

  it("serves a page's Markdown sibling to clients that prefer text/markdown, with Vary and a Link to llms.txt", async () => {
    const get = (path: string, accept: string) => worker.fetch(new Request(`https://atlas.example${path}`, { headers: { accept } }), env);
    const link = '</atlas/llms.txt>; rel="alternate"; type="text/markdown"';
    for (const [path, body] of [["/atlas/stable/architecture", "# Architecture"], ["/atlas/stable/architecture.html", "# Architecture"], ["/atlas/", "# Acme architecture"], ["/atlas", "# Acme architecture"], ["/atlas/compare/stable...nightly", "# stable → nightly"]] as const) {
      const response = await get(path, "text/markdown, text/html;q=0.9");
      expect(response.status, path).toBe(200);
      expect(response.headers.get("content-type"), path).toBe("text/markdown; charset=utf-8");
      expect(response.headers.get("vary"), path).toBe("Accept");
      expect(response.headers.get("link"), path).toBe(link);
      expect(await response.text(), path).toContain(body);
    }
    // Browsers get the HTML page, still linked to llms.txt.
    const html = await get("/atlas/stable/architecture.html", "text/html,application/xhtml+xml,*/*;q=0.8");
    expect(await html.text()).toContain("<title>architecture</title>");
    expect(html.headers.get("link")).toBe(link);
    expect(html.headers.get("vary")).toBe("Accept");
    // Data files are never negotiated or decorated.
    const json = await get("/atlas/stable/snapshot.json", "text/markdown");
    expect(json.headers.get("content-type")).toBe("application/json");
    expect(json.headers.get("link")).toBeNull();
  });

  it("answers MCP initialize and tools/list at <base>mcp and <base><channel>/mcp from the deployed JSON", async () => {
    const init = await rpc("/atlas/mcp", { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } } });
    expect(init.status).toBe(200);
    expect(((await init.json()) as { result: { serverInfo: { name: string } } }).result.serverInfo.name).toBe("everdoc");
    const tools = await rpc("/atlas/nightly/mcp", { jsonrpc: "2.0", id: 2, method: "tools/list" });
    const names = ((await tools.json()) as { result: { tools: Array<{ name: string }> } }).result.tools.map((tool) => tool.name);
    expect(names).toEqual(expect.arrayContaining(["search", "get_entity", "get_flow", "diff_channels"]));
    const search = await rpc("/atlas/mcp", { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "search", arguments: { query: "thread.create" } } });
    const text = ((await search.json()) as { result: { content: Array<{ text: string }> } }).result.content[0]?.text ?? "";
    expect(text).toContain("thread.create");
    expect(served).toEqual(expect.arrayContaining(["everdoc.json", "stable/snapshot.json"]));
  });
});
