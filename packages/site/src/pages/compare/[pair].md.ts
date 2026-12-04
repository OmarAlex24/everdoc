import { renderDiffMarkdown } from "@groundtruth/llms";
import { comparePair } from "../../lib/context.js";
import { data, routes } from "../../lib/page.js";

export function getStaticPaths() {
  return routes("compare").map((route) => ({ params: { pair: route.param as string } }));
}

export function GET({ params }: { params: { pair: string } }): Response {
  const site = data();
  const diff = site.diffs.find((candidate) => comparePair(candidate) === params.pair);
  if (!diff) return new Response("Not found", { status: 404 });
  const repoUrl = site.channels[0]?.snapshot.meta.repo.url;
  return new Response(`${renderDiffMarkdown(diff, repoUrl ? { repoUrl } : {}).trimEnd()}\n`, { headers: { "content-type": "text/markdown; charset=utf-8" } });
}
