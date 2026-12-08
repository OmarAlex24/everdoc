/**
 * The docs sidebar of a channel page: Explore (with Features only when the snapshot has vertical
 * features), Reference (sections with entities), and Project. Built once per page by the layout.
 */
import type { NavGroup } from "../components/nav.js";
import type { ChannelContext } from "./context.js";
import { hasFeatures } from "./features.js";
import { hasFindings, snapshotFindings } from "./findings.js";
import { REFERENCE_SECTIONS, sectionCounts } from "./routes.js";

export interface SidebarOptions {
  /** Path below the channel root of the current page (`""` for the channel home). */
  sub: string;
  /** Compare pair of the current page, on compare pages. */
  pair?: string | undefined;
  /** Every compare pair of the site, with its label. */
  compares: ReadonlyArray<{ pair: string; label: string }>;
}

export function sidebarGroups(ctx: ChannelContext, { sub, pair, compares }: SidebarOptions): NavGroup[] {
  const counts = sectionCounts(ctx);
  const isCurrent = (path: string) => (path === "" ? sub === "" && !pair : sub === path || sub.startsWith(`${path}/`));
  const active = (path: string) => (isCurrent(path) ? { active: true } : {});
  return [
    {
      title: "Explore",
      items: [
        { href: ctx.url(), label: "Overview", ...active("") },
        { href: ctx.url("architecture"), label: "Architecture", count: ctx.snapshot.workspaces.length, ...active("architecture") },
        ...(hasFeatures(ctx.snapshot) ? [{ href: ctx.url("features"), label: "Features", count: ctx.snapshot.features?.length ?? 0, ...active("features") }] : []),
        { href: ctx.url("flows"), label: "Flows", count: ctx.snapshot.flows.length, ...active("flows") },
        ...((ctx.snapshot.visualFlows?.length ?? 0) > 0 ? [{ href: ctx.url("walkthroughs"), label: "Walkthroughs", count: ctx.snapshot.visualFlows?.length ?? 0, ...active("walkthroughs") }] : []),
        { href: ctx.url("findings"), label: "Findings", ...(hasFindings(ctx.snapshot) ? { count: snapshotFindings(ctx.snapshot).length } : {}), ...active("findings") },
        { href: ctx.url("insights"), label: "Insights", ...active("insights") },
        { href: ctx.url("rules"), label: "Suggested rules", ...(ctx.snapshot.rules ? { count: ctx.snapshot.rules.length } : {}), ...active("rules") },
      ],
    },
    {
      title: "Reference",
      href: ctx.url("reference"),
      items: REFERENCE_SECTIONS.filter((section) => (counts.get(section.kind) ?? 0) > 0).map((section) => ({ href: ctx.url(section.sub), label: section.label, count: counts.get(section.kind) ?? 0, ...active(section.sub) })),
    },
    {
      title: "Project",
      items: [
        { href: ctx.url("guides"), label: "Guides", count: ctx.snapshot.docs.length, ...active("guides") },
        { href: ctx.url("changes"), label: "Changes", ...(ctx.snapshot.history ? { count: ctx.snapshot.history.releases.length } : {}), ...active("changes") },
        { href: ctx.url("about/coverage"), label: "Coverage", ...active("about/coverage") },
        ...compares.map((compare) => ({ href: ctx.siteUrl(`compare/${compare.pair}`), label: "Compare", detail: compare.pair, ...(pair === compare.pair ? { active: true } : {}) })),
      ],
    },
  ];
}
