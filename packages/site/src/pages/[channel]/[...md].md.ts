import { readSourceFile } from "../../lib/data.js";
import { renderFindingsMarkdown } from "../../lib/findings.js";
import { base, ctxFor, data } from "../../lib/page.js";
import { planSite } from "../../lib/routes.js";

/** Every channel route with a Markdown sibling: the llms mirror page, a guide's own source, the guides index, or the findings. */
export function getStaticPaths() {
  const out: Array<{ params: { channel: string; md: string } }> = [];
  for (const route of planSite(data(), base()).routes) {
    const channel = route.channel;
    if (route.kind === "root" || !channel || !route.md?.startsWith(`${channel}/`)) continue;
    out.push({ params: { channel, md: route.md.slice(channel.length + 1, -3) } });
    // The rules as an Agent Skill, linked from the rules page and llms.txt.
    if (route.kind === "rules") out.push({ params: { channel, md: "skill" } });
  }
  return out;
}

export function GET({ params }: { params: { channel: string; md: string } }): Response {
  const ctx = ctxFor(params.channel);
  const headers = { "content-type": "text/markdown; charset=utf-8" };
  if (params.md === "findings") return new Response(renderFindingsMarkdown(ctx.snapshot, ctx.permalink), { headers });
  if (params.md === "guides") {
    const { meta } = ctx.snapshot;
    const docs = [...ctx.snapshot.docs].sort((a, b) => a.path.localeCompare(b.path));
    const lines = [`# Guides`, "", `> ${meta.repo.name} · channel \`${ctx.channel}\` · ${meta.ref ?? meta.commit.slice(0, 12)} · documentation indexed from the repository by Everdoc.`, "", `${docs.length} document${docs.length === 1 ? "" : "s"}.`, ""];
    for (const doc of docs) lines.push(`- [${doc.title}](guides/${ctx.docSlugs.get(doc.id)}.md) (\`${doc.path}\`)${doc.status && doc.status !== "fresh" ? ` · ${doc.status}` : ""}`);
    return new Response(`${lines.join("\n")}\n`, { headers });
  }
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
