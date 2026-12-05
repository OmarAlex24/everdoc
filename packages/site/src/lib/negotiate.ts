/**
 * Markdown for agents: HTTP content negotiation shared by `everdoc serve` and the Cloudflare
 * `_worker.js`. A request for an HTML page whose `Accept` header prefers Markdown gets the page's
 * `.md` sibling instead; every page response links `llms.txt`. No Node built-ins (the worker bundles this).
 */

export const MARKDOWN_TYPE = "text/markdown; charset=utf-8";

interface MediaRange {
  type: string;
  q: number;
  index: number;
}

function parseAccept(accept: string): MediaRange[] {
  return accept
    .split(",")
    .map((part, index) => {
      const [type = "", ...params] = part.trim().toLowerCase().split(";");
      const q = params.map((param) => /^\s*q\s*=\s*([0-9.]+)\s*$/.exec(param)?.[1]).find((value) => value !== undefined);
      const quality = q === undefined ? 1 : Number(q);
      return { type: type.trim(), q: Number.isFinite(quality) ? Math.min(1, Math.max(0, quality)) : 0, index };
    })
    .filter((range) => range.type !== "");
}

/**
 * True when `accept` asks for Markdown over HTML: `text/markdown` with a higher quality than
 * `text/html` (or the same quality, listed first), or `text/plain` with no `text/html` at all.
 * Wildcards count toward HTML only, so browsers (`text/html,...,*\/*;q=0.8`) always get HTML.
 */
export function prefersMarkdown(accept: string | null | undefined): boolean {
  if (!accept) return false;
  const ranges = parseAccept(accept);
  const best = (type: string) => ranges.filter((range) => range.type === type).sort((a, b) => b.q - a.q || a.index - b.index)[0];
  const markdown = best("text/markdown") ?? best("text/x-markdown");
  const html = best("text/html");
  const wildcard = best("text/*") ?? best("*/*");
  if (markdown && markdown.q > 0) {
    const rival = html ?? wildcard;
    if (!rival) return true;
    return markdown.q > rival.q || (markdown.q === rival.q && (html === undefined || markdown.index < html.index));
  }
  const plain = best("text/plain");
  return plain !== undefined && plain.q > 0 && html === undefined;
}

/** Extensions of the data files and assets a site serves (anything else is a page, e.g. `compare/stable...nightly`). */
const ASSET_EXTENSION = /\.(?:md|txt|json|js|mjs|css|map|svg|png|jpe?g|webp|gif|ico|woff2?|xml|webmanifest)$/i;

/** True for a site path that names an HTML page: `.html`, a trailing slash, or no data/asset extension. */
export function isPagePath(relative: string): boolean {
  return relative === "" || relative.endsWith("/") || !ASSET_EXTENSION.test(relative);
}

/**
 * Markdown files that represent the page at `relative` (site path without the base, no leading
 * slash), most specific first: `<page>.md`, then `<page>/index.md` (channel homes). The site root
 * is the default channel's home, then `llms.txt`.
 */
export function markdownCandidates(relative: string, defaultChannel: string | undefined): string[] {
  let page = relative.replace(/^\/+/, "").replace(/\/+$/, "").replace(/\.html$/, "");
  if (page === "index") page = "";
  if (page.endsWith("/index")) page = page.slice(0, -"/index".length);
  if (page === "") return [...(defaultChannel ? [`${defaultChannel}/index.md`] : []), "llms.txt"];
  return [`${page}.md`, `${page}/index.md`];
}

/** `Link` header value pointing agents at the site's `llms.txt`. */
export function llmsLinkHeader(base: string): string {
  return `<${base}llms.txt>; rel="alternate"; type="text/markdown"`;
}
