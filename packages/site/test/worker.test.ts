import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { buildSiteManifest } from "@groundtruth/llms";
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
        return existsSync(file) ? new Response(readFileSync(file), { headers: { "content-type": path.endsWith(".json") ? "application/json" : "text/plain" } }) : new Response("Not found", { status: 404 });
      },
    },
  };
  const rpc = (path: string, body: unknown) =>
    worker.fetch(new Request(`https://atlas.example${path}`, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify(body) }), env);

  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), "gt-worker-"));
    const stable = buildSnapshot();
    const nightly = buildSnapshot({ meta: { ...stable.meta, channel: "nightly", commit: "f".repeat(40) } });
    const put = (path: string, text: string) => {
      mkdirSync(dirname(join(root, "site", path)), { recursive: true });
      writeFileSync(join(root, "site", path), text);
    };
    put("groundtruth.json", JSON.stringify(buildSiteManifest({ title: "Acme", channels: [{ name: "stable", snapshot: stable }, { name: "nightly", snapshot: nightly }] })));
    put("stable/snapshot.json", JSON.stringify(stable));
    put("nightly/snapshot.json", JSON.stringify(nightly));
    put("index.html", "<!doctype html><title>home</title>");
    const file = join(root, "_worker.mjs");
    writeFileSync(file, readFileSync(bundle, "utf8").split("/__GROUNDTRUTH_BASE__/").join("/atlas/"));
    worker = ((await import(pathToFileURL(file).href)) as { default: Worker }).default;
  });

  afterAll(() => rmSync(root, { recursive: true, force: true }));

  it("passes non-MCP requests through to the static assets", async () => {
    const response = await worker.fetch(new Request("https://atlas.example/atlas/index.html"), env);
    expect(await response.text()).toContain("<title>home</title>");
  });

  it("answers MCP initialize and tools/list at <base>mcp and <base><channel>/mcp from the deployed JSON", async () => {
    const init = await rpc("/atlas/mcp", { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } } });
    expect(init.status).toBe(200);
    expect(((await init.json()) as { result: { serverInfo: { name: string } } }).result.serverInfo.name).toBe("groundtruth");
    const tools = await rpc("/atlas/nightly/mcp", { jsonrpc: "2.0", id: 2, method: "tools/list" });
    const names = ((await tools.json()) as { result: { tools: Array<{ name: string }> } }).result.tools.map((tool) => tool.name);
    expect(names).toEqual(expect.arrayContaining(["search", "get_entity", "get_flow", "diff_channels"]));
    const search = await rpc("/atlas/mcp", { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "search", arguments: { query: "thread.create" } } });
    const text = ((await search.json()) as { result: { content: Array<{ text: string }> } }).result.content[0]?.text ?? "";
    expect(text).toContain("thread.create");
    expect(served).toEqual(expect.arrayContaining(["groundtruth.json", "stable/snapshot.json"]));
  });
});
