import { comparePair } from "../../../lib/context.js";
import { compactChanges } from "../../../lib/diff.js";
import { base, data, routes } from "../../../lib/page.js";

export function getStaticPaths() {
  return routes("compare").map((route) => ({ params: { pair: route.param as string } }));
}

export function GET({ params }: { params: { pair: string } }): Response {
  const site = data();
  const diff = site.diffs.find((candidate) => comparePair(candidate) === params.pair);
  if (!diff) return new Response("[]", { status: 404 });
  return new Response(JSON.stringify(compactChanges(site, diff, base())), { headers: { "content-type": "application/json" } });
}
