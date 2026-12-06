import type { Snapshot, SnapshotDiff } from "@everdoc/ir";
import { comparePagePath, diffLinkOptions, renderDiffMarkdown } from "./diff-md.js";

/** Options of the Markdown mirror. */
export interface MarkdownPageOptions {
  /** Public site URL (including its base path): each page's frontmatter names the canonical URL of its HTML page. */
  siteUrl?: string;
}

export interface FrontmatterFields {
  /** Canonical URL of the page's HTML twin. */
  canonical?: string;
  channel?: string;
  /** Replaces the description taken from the page's first paragraph. */
  description?: string;
  /** Project the page belongs to, for the description of a page without a prose paragraph. */
  repoName?: string;
}

const MAX_DESCRIPTION = 200;

/** Inline Markdown as plain text: link text, no code ticks, emphasis, or tags. */
function plain(text: string): string {
  return text
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/<[^>]+>/g, "")
    .replace(/[`*_]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function clip(text: string): string {
  if (text.length <= MAX_DESCRIPTION) return text;
  const cut = text.slice(0, MAX_DESCRIPTION - 1);
  return `${cut.slice(0, Math.max(cut.lastIndexOf(" "), MAX_DESCRIPTION / 2)).replace(/[\s,;:·–—-]+$/, "")}…`;
}

/** First prose paragraph below the title and the provenance quote (not a heading, table, list, quote, HTML, or fence). */
function firstParagraph(lines: readonly string[]): string | undefined {
  let fenced = false;
  for (const line of lines) {
    if (line.startsWith("```")) fenced = !fenced;
    if (fenced || line.trim() === "") continue;
    if (/^(?:#|>|\||<|```|[*+-]\s|\d+\.\s)/.test(line.trimStart())) continue;
    const text = plain(line);
    if (text) return text;
  }
  return undefined;
}

/**
 * Prepends YAML frontmatter (`title`, `description`, `canonical`, `channel`) to a Markdown page whose
 * first line is its `# ` title. Values are JSON strings, which YAML reads as double-quoted scalars.
 * A page without a `# ` title, or one that already starts with frontmatter, is returned unchanged.
 */
export function withFrontmatter(markdown: string, fields: FrontmatterFields = {}): string {
  if (markdown.startsWith("---\n")) return markdown;
  const lines = markdown.split("\n");
  const heading = /^# (.+)$/.exec(lines[0] ?? "")?.[1];
  if (!heading) return markdown;
  const title = plain(heading);
  const description = clip(fields.description ?? firstParagraph(lines.slice(1)) ?? `${title}${fields.repoName ? ` for ${fields.repoName}` : ""}, compiled from source by Everdoc.`);
  const yaml = [`title: ${JSON.stringify(title)}`, `description: ${JSON.stringify(description)}`];
  if (fields.canonical) yaml.push(`canonical: ${JSON.stringify(fields.canonical)}`);
  if (fields.channel) yaml.push(`channel: ${JSON.stringify(fields.channel)}`);
  return `---\n${yaml.join("\n")}\n---\n\n${markdown}`;
}

/** URL of the HTML page a Markdown path stands for (`index.md` → the directory, `a/b.md` → `a/b`), or `undefined` without a site URL. */
export function canonicalUrl(siteUrl: string | undefined, path: string): string | undefined {
  if (!siteUrl) return undefined;
  const page = path.replace(/\.md$/, "").replace(/(?:^|\/)index$/, "");
  return `${siteUrl.replace(/\/+$/, "")}/${page}`.replace(/\/$/, "");
}

/** `compare/<base>...<head>.md` with its frontmatter, as the site and `everdoc llms` publish it. */
export function renderComparePage(diff: SnapshotDiff, snapshot: Pick<Snapshot, "meta"> | undefined, options: MarkdownPageOptions = {}): string {
  const canonical = canonicalUrl(options.siteUrl, comparePagePath(diff));
  return withFrontmatter(renderDiffMarkdown(diff, diffLinkOptions(snapshot)), { ...(canonical ? { canonical } : {}), description: `${diff.base.channel ?? diff.base.commit.slice(0, 12)} → ${diff.head.channel ?? diff.head.commit.slice(0, 12)}: ${diff.headline}` });
}
