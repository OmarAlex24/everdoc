import { buildSearchIndex, packSearchIndex } from "../../lib/search.js";
import { channelPaths, ctxFor } from "../../lib/page.js";

export function getStaticPaths() {
  return channelPaths("home");
}

export function GET({ params }: { params: { channel: string } }): Response {
  return new Response(JSON.stringify(packSearchIndex(buildSearchIndex(ctxFor(params.channel)))), { headers: { "content-type": "application/json" } });
}
