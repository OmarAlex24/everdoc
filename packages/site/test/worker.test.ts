import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { buildSiteManifest } from "@everdoc/llms";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildSnapshot } from "../../ir/test/fixture.js";

const bundle = fileURLToPath(new URL("../dist/worker.js", import.meta.url));

interface Worker {
  fetch(request: Request, env: { ASSETS: { fetch(request: Request): Promise<Response> } } & Record<string, unknown>, ctx?: { waitUntil(promise: Promise<unknown>): void }): Promise<Response>;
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
    put("stable/llms-full.txt", "# Acme (stable)\n");
    const file = join(root, "_worker.mjs");
    writeFileSync(file, readFileSync(bundle, "utf8").split("/__EVERDOC_BASE__/").join("/atlas/").split("__EVERDOC_DEFAULT_CHANNEL__").join("stable").split("__EVERDOC_CHANNELS__").join("stable,nightly").split("__EVERDOC_NOINDEX__").join(""));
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

  describe("edge telemetry", () => {
    type Point = { blobs?: string[]; doubles?: number[]; indexes?: string[] };
    const pending: Array<Promise<unknown>> = [];
    const ctx = { waitUntil: (promise: Promise<unknown>) => void pending.push(promise) };
    const settle = async () => {
      await Promise.all(pending.splice(0));
    };
    const ua = (agent: string) => ({ "user-agent": agent, "cf-connecting-ip": "203.0.113.7", authorization: "Bearer s3cret-token" });

    it("is off without a binding or URL: nothing is cloned, timed, or scheduled", async () => {
      const waitUntil = { calls: 0, waitUntil: () => void waitUntil.calls++ };
      const response = await worker.fetch(new Request("https://atlas.example/atlas/stable/architecture.html", { headers: { accept: "text/html" } }), env, waitUntil);
      expect(response.status).toBe(200);
      expect(waitUntil.calls).toBe(0);
      expect((await rpc("/atlas/mcp", { jsonrpc: "2.0", id: 1, method: "tools/list" })).status).toBe(200);
    });

    it("writes one privacy-safe Analytics Engine data point per page, Markdown, llms.txt, and MCP request", async () => {
      const points: Point[] = [];
      const telemetry = { ...env, EVERDOC_ANALYTICS: { writeDataPoint: (point: Point) => points.push(point) } };
      const get = (path: string, headers: Record<string, string>) => worker.fetch(new Request(`https://atlas.example${path}`, { headers }), telemetry, ctx);
      expect((await get("/atlas/stable/architecture.html", { accept: "text/html", ...ua("Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36") })).status).toBe(200);
      const negotiated = await get("/atlas/stable/architecture", { accept: "text/markdown", ...ua("Claude-User (claude-code/2.1.0)") });
      expect(negotiated.headers.get("content-type")).toBe("text/markdown; charset=utf-8");
      const file = await get("/atlas/stable/architecture.md", ua("curl/8.7.1"));
      // Routed through the worker for telemetry, served with the headers _headers would give it.
      expect(file.headers.get("content-type")).toBe("text/markdown; charset=utf-8");
      expect(file.headers.get("link")).toBe('</atlas/llms.txt>; rel="alternate"; type="text/markdown"');
      expect(file.headers.get("x-robots-tag")).toBeNull();
      expect(await file.text()).toContain("# Architecture");
      const llms = await get("/atlas/stable/llms-full.txt", ua("Cursor/1.4.2"));
      expect(llms.headers.get("content-type")).toBe("text/plain; charset=utf-8");
      expect((await get("/atlas/llms.txt", ua("GPTBot/1.2"))).status).toBe(200);
      // Data files and assets are not counted.
      await get("/atlas/stable/snapshot.json", ua("curl/8.7.1"));
      const call = await worker.fetch(
        new Request("https://atlas.example/atlas/nightly/mcp?token=abc", {
          method: "POST",
          headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...ua("claude-code/2.1.0") },
          body: JSON.stringify({ jsonrpc: "2.0", id: 9, method: "tools/call", params: { name: "search", arguments: { query: "thread.create private plans" } } }),
        }),
        telemetry,
        ctx,
      );
      // The MCP handler still reads the (cloned) body.
      expect(((await call.json()) as { result: { content: Array<{ text: string }> } }).result.content[0]?.text).toContain("thread.create");
      await settle();
      expect(points.map((point) => point.blobs)).toEqual([
        ["html", "stable", "browser", "", ""],
        ["markdown-negotiated", "stable", "claude", "", ""],
        ["md-file", "stable", "curl", "", ""],
        ["llms-txt", "stable", "cursor", "", ""],
        ["llms-txt", "root", "openai", "", ""],
        ["mcp", "nightly", "claude", "tools/call:search", "search"],
      ]);
      for (const point of points) {
        expect(point.indexes).toEqual([point.blobs?.[0]]);
        expect(point.doubles?.[0]).toBe(200);
        expect(point.doubles?.[1]).toBeGreaterThanOrEqual(0);
      }
      const recorded = JSON.stringify(points);
      for (const secret of ["203.0.113.7", "s3cret-token", "Chrome/131", "claude-code/2.1.0", "private plans", "token=abc"]) expect(recorded).not.toContain(secret);
    });

    it("posts to EVERDOC_TELEMETRY_URL and PostHog in the background, and never fails or delays the response", async () => {
      const posts: Array<{ url: string; body: Record<string, unknown> }> = [];
      const realFetch = globalThis.fetch;
      let release: () => void = () => {};
      const gate = new Promise<void>((resolve) => (release = resolve));
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        posts.push({ url: String(input), body: JSON.parse(String(init?.body)) as Record<string, unknown> });
        await gate;
        throw new Error("collector down");
      }) as typeof fetch;
      try {
        const telemetry = { ...env, EVERDOC_TELEMETRY_URL: "https://collector.example/ingest", POSTHOG_KEY: "phc_test", POSTHOG_HOST: "https://eu.i.posthog.com/", EVERDOC_ANALYTICS: { writeDataPoint: () => { throw new Error("binding broken"); } } };
        const response = await worker.fetch(new Request("https://atlas.example/atlas/stable/architecture.html", { headers: { accept: "text/html", ...ua("curl/8.7.1") } }), telemetry, ctx);
        // The response is ready while the sinks are still pending (and about to fail).
        expect(response.status).toBe(200);
        expect(await response.text()).toContain("<title>architecture</title>");
        expect(pending).toHaveLength(1);
        release();
        await settle();
        expect(posts.map((post) => post.url)).toEqual(["https://collector.example/ingest", "https://eu.i.posthog.com/i/v0/e/"]);
        expect(posts[0]?.body).toEqual({ event: "everdoc_request", surface: "html", channel: "stable", clientFamily: "curl", status: 200, durationMs: expect.any(Number) });
        expect(posts[1]?.body).toMatchObject({ api_key: "phc_test", event: "everdoc_request", distinct_id: "everdoc-edge", properties: { surface: "html", channel: "stable", clientFamily: "curl", status: 200, $process_person_profile: false } });
      } finally {
        globalThis.fetch = realFetch;
      }
    });

    it("records a 404 and an unauthorized MCP call with their status", async () => {
      const points: Point[] = [];
      const telemetry = { ...env, EVERDOC_TOKEN: "t0ken-for-the-test-1234", EVERDOC_ANALYTICS: { writeDataPoint: (point: Point) => points.push(point) } };
      expect((await worker.fetch(new Request("https://atlas.example/atlas/stable/missing.md"), telemetry, ctx)).status).toBe(404);
      const denied = await worker.fetch(new Request("https://atlas.example/atlas/mcp", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) }), telemetry, ctx);
      expect(denied.status).toBe(401);
      await settle();
      expect(points.map((point) => [point.blobs?.[0], point.blobs?.[3], point.doubles?.[0]])).toEqual([
        ["md-file", "", 404],
        ["mcp", "tools/list", 401],
      ]);
    });
  });
});
