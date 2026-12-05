/**
 * The flows page ships its top-ranked rows to the Flows explorer as one tab-separated string
 * instead of an array of objects (Astro wraps and HTML-escapes every value of an island prop, which
 * tripled the payload). Client-safe: shared by the page and the island.
 */
import type { DiffMark, Protocol } from "./protocol.js";
import type { FlowListItem } from "./types.js";

/** A flow as the page ships it (the ranking score and ID are not needed to render it). */
export type FlowRow = Omit<FlowListItem, "id" | "score">;

const clean = (text: string) => text.replace(/[\t\n\r]+/g, " ");

/**
 * One line per flow: slug, title, trigger kind, trigger label (empty when it equals the title),
 * hops, completeness, flags (`k` key flow, `p` standalone page at `<pageBase>/<slug>`), protocol
 * (empty when it equals the trigger kind), diff mark, and any other page URL.
 */
export function packFlowRows(rows: readonly FlowRow[], pageBase: string): string {
  return rows
    .map((row) => {
      const derived = row.href === `${pageBase}/${row.slug}`;
      const fields = [row.slug, row.title, row.triggerKind, row.triggerLabel === row.title ? "" : row.triggerLabel, String(row.steps), row.completeness ?? "", `${row.key ? "k" : ""}${derived ? "p" : ""}`, row.protocol === row.triggerKind ? "" : row.protocol, row.diff ?? "", row.href && !derived ? row.href : ""];
      return fields.map(clean).join("\t").replace(/\t+$/, "");
    })
    .join("\n");
}

export function unpackFlowRows(text: string, pageBase: string): FlowRow[] {
  if (text === "") return [];
  return text.split("\n").map((line) => {
    const [slug = "", title = "", triggerKind = "", label = "", steps = "0", completeness = "", flags = "", protocol = "", diff = "", href = ""] = line.split("\t");
    return {
      slug,
      title,
      triggerKind,
      triggerLabel: label || title,
      steps: Number(steps),
      ...(completeness ? { completeness } : {}),
      key: flags.includes("k"),
      ...(flags.includes("p") ? { href: `${pageBase}/${slug}` } : href ? { href } : {}),
      protocol: (protocol || triggerKind) as Protocol,
      ...(diff ? { diff: diff as DiffMark } : {}),
    };
  });
}
