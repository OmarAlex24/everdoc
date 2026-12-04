import { buildSequence } from "../../lib/flows.js";
import { channelPaths, ctxFor } from "../../lib/page.js";

export function getStaticPaths() {
  return channelPaths("home");
}

/** Sequence models of the flows that have no standalone page (opened inline by the flows explorer). */
export function GET({ params }: { params: { channel: string } }): Response {
  const ctx = ctxFor(params.channel);
  const models = ctx.snapshot.flows.filter((flow) => !ctx.plan.flowPages.has(flow.id)).map((flow) => buildSequence(ctx, flow));
  return new Response(JSON.stringify(models), { headers: { "content-type": "application/json" } });
}
