import { channelData, channelDataFiles } from "../../../lib/channel-data.js";
import { channelPaths, ctxFor, data } from "../../../lib/page.js";

/** `/<channel>/data/<name>.json`: datasets the islands fetch on demand (see `lib/channel-data.ts`). */
export function getStaticPaths() {
  return channelPaths("home").flatMap(({ params }) => {
    const snapshot = data().channels.find((channel) => channel.name === params.channel)?.snapshot;
    return snapshot ? channelDataFiles(snapshot).map((name) => ({ params: { channel: params.channel, name } })) : [];
  });
}

export function GET({ params }: { params: { channel: string; name: string } }): Response {
  return new Response(JSON.stringify(channelData(ctxFor(params.channel), params.name)), { headers: { "content-type": "application/json" } });
}
