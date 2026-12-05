import { readSourceFile } from "../../lib/data.js";
import { ctxFor, data, routes } from "../../lib/page.js";
import type { SiteRoute } from "../../lib/routes.js";

/** Every channel route with a Markdown sibling: the llms mirror page, or a guide's own source. */
export function getStaticPaths() {
  const out: Array<{ params: { channel: string; md: string } }> = [];
  for (const channel of data().channels) {
    const own = (route: SiteRoute) => route.channel === channel.name && route.md?.startsWith(`${channel.name}/`);
    const kinds = new Set(["home", "architecture", "workspace", "flows", "flow", "cli", "env", "rpc-namespace", "http-group", "ipc", "mcp", "routes", "events", "processes", "config", "schema-group", "guide", "changes", "coverage", "insights", "rules"] as const);
    for (const kind of kinds) for (const route of routes(kind)) if (own(route)) out.push({ params: { channel: channel.name, md: (route.md as string).slice(channel.name.length + 1, -3) } });
    // The rules as an Agent Skill, linked from the rules page and llms.txt.
    if (routes("rules").some((route) => route.channel === channel.name)) out.push({ params: { channel: channel.name, md: "skill" } });
  }
  return out;
}

export function GET({ params }: { params: { channel: string; md: string } }): Response {
  const ctx = ctxFor(params.channel);
  const headers = { "content-type": "text/markdown; charset=utf-8" };
  if (params.md.startsWith("guides/")) {
    const slug = params.md.slice("guides/".length);
    const doc = ctx.snapshot.docs.find((candidate) => ctx.docSlugs.get(candidate.id) === slug);
    if (!doc) return new Response("Not found", { status: 404 });
    const source = readSourceFile(ctx.data, ctx.channel, doc.path);
    const permalink = ctx.permalink({ path: doc.path });
    const body = source ?? `# ${doc.title}\n\n${doc.headings.map((heading) => `${"#".repeat(Math.min(6, heading.depth + 1))} ${heading.text}`).join("\n\n")}\n`;
    return new Response(`<!-- ${doc.path} at ${ctx.snapshot.meta.commit}${permalink ? ` · ${permalink}` : ""} · status: ${doc.status ?? "fresh"} -->\n\n${body.trimEnd()}\n`, { headers });
  }
  const page = ctx.markdown()[`${params.md}.md`];
  if (page === undefined) return new Response("Not found", { status: 404 });
  return new Response(`${page.trimEnd()}\n`, { headers });
}
