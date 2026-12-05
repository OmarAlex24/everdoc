import { readdirSync, readFileSync } from "node:fs";
import { extname, join, relative, sep } from "node:path";
import { unpackSearchIndex } from "@everdoc/site";
import { resolveStaticFile } from "../src/serve.js";

export interface LinkProblem {
  /** Site-relative file the link was found in. */
  file: string;
  link: string;
  reason: string;
}

export interface LinkReport {
  checked: number;
  problems: LinkProblem[];
}

const ENTITIES: Record<string, string> = { amp: "&", quot: '"', apos: "'", lt: "<", gt: ">", "#39": "'", "#x27": "'", "#34": '"' };
const decode = (text: string) => text.replace(/&(amp|quot|apos|lt|gt|#39|#x27|#34);/g, (_, name: string) => ENTITIES[name] ?? "");

/** Endpoints served by `everdoc serve` and the Cloudflare worker, not by static files. */
const DYNAMIC = /^\/(?:[a-z][a-z0-9-]*\/)?mcp$/;

function walk(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) walk(path, out);
    else if (entry.isFile()) out.push(path);
  }
  return out;
}

/** URL path a file is served at (`stable/architecture.html` → `<base>stable/architecture`). */
function servedPath(base: string, file: string): string {
  return `${base}${file.replace(/\.html$/, "").replace(/(^|\/)index$/, "$1")}`;
}

function jsonLinks(value: unknown, prefix: string, out: string[]): void {
  if (Array.isArray(value)) for (const item of value) jsonLinks(item, prefix, out);
  else if (value && typeof value === "object") {
    for (const [key, item] of Object.entries(value)) {
      if ((key === "h" || key === "href") && typeof item === "string") out.push(/^(?:[a-z]+:|\/|#)/.test(item) ? item : `${prefix}${item}`);
      else jsonLinks(item, prefix, out);
    }
  }
}

/** Keys of island props that hold links: `href`, `exploreHref`, `dataUrl`, `links: { id: href }`, ... */
const LINK_KEY = /(?:href|url|links)$/i;

/** Link-valued strings in Astro island props (serialized as `[type, value]` tuples). */
function propLinks(value: unknown, linky: boolean, out: string[]): void {
  if (typeof value === "string") {
    if (linky) out.push(value);
  } else if (Array.isArray(value)) {
    for (const item of value) propLinks(item, linky, out);
  } else if (value && typeof value === "object") {
    for (const [key, item] of Object.entries(value)) propLinks(item, linky || LINK_KEY.test(key), out);
  }
}

/**
 * Checks every link a built site can follow, straight from disk: HTML attributes and island
 * props, JSON `h`/`href` values (search index, flows, changes), Markdown and llms.txt links,
 * and CSS `url()`s (not text that merely looks like a path, such as code samples). Each local link must stay under `base`, resolve to a file the way
 * `everdoc serve` (and GitHub Pages) resolves clean URLs, and point at an existing `#fragment`.
 * Links to `siteUrl` are treated as local.
 */
export function checkSiteLinks(root: string, base: string, options: { siteUrl?: string } = {}): LinkReport {
  const siteUrl = options.siteUrl?.replace(/\/+$/, "");
  const problems: LinkProblem[] = [];
  const ids = new Map<string, Set<string>>();
  const idsOf = (file: string) => {
    let set = ids.get(file);
    if (!set) {
      set = new Set([...decode(readFileSync(file, "utf8")).matchAll(/\sid="([^"]+)"/g)].map((match) => match[1] as string));
      ids.set(file, set);
    }
    return set;
  };
  // A flows page opens `#<slug>` from its `data/flows.json` on load (only the top-ranked flows are prerendered).
  const slugs = new Map<string, Set<string>>();
  const flowSlugs = (page: string) => {
    let set = slugs.get(page);
    if (!set) {
      const flows = JSON.parse(readFileSync(page.replace(/flows\.html$/, join("data", "flows.json")), "utf8")) as Array<{ slug: string }>;
      set = new Set(flows.map((flow) => flow.slug));
      slugs.set(page, set);
    }
    return set;
  };
  const seen = new Set<string>();
  let checked = 0;
  for (const path of walk(root)) {
    const file = relative(root, path).split(sep).join("/");
    if (file.startsWith("_astro/") && extname(file) !== ".css") continue;
    // A guide's `.md` sibling is the repository file verbatim, with repository-relative links
    // (the HTML guide page rewrites them to guide pages and permalinks).
    if (/^[a-z][a-z0-9-]*\/guides\/.+\.md$/.test(file)) continue;
    const ext = extname(file);
    const text = ext === ".html" || ext === ".md" || ext === ".txt" || ext === ".css" || ext === ".json" ? readFileSync(path, "utf8") : "";
    const links: string[] = [];
    if (ext === ".html") {
      for (const match of text.matchAll(/\s(?:href|src|component-url|renderer-url|action)="([^"]*)"/g)) links.push(decode(match[1] as string));
      for (const match of text.matchAll(/\sprops="([^"]*)"/g)) propLinks(JSON.parse(decode(match[1] as string)), false, links);
    } else if (ext === ".md" || ext === ".txt") {
      for (const match of text.matchAll(/\]\(([^)\s]+)\)/g)) links.push(match[1] as string);
    } else if (ext === ".css") {
      for (const match of text.matchAll(/url\(\s*["']?([^"')]+)["']?\s*\)/g)) links.push(match[1] as string);
    } else if (ext === ".json" && !/(^|\/)(snapshot|diff|everdoc)\.json$/.test(file)) {
      const parsed = JSON.parse(text) as { base?: unknown; v?: unknown };
      // The search index ships packed; check the links it expands to.
      const data = /(^|\/)search-index\.json$/.test(file) && parsed.v === 2 ? unpackSearchIndex(parsed as Parameters<typeof unpackSearchIndex>[0]) : parsed;
      jsonLinks(data, typeof data.base === "string" ? data.base : "", links);
    }
    const from = new URL(servedPath(base, file), "http://site.invalid");
    for (const raw of links) {
      let link = raw;
      if (siteUrl && (link === siteUrl || link.startsWith(`${siteUrl}/`))) link = `${base}${link.slice(siteUrl.length + 1)}`;
      if (/^(?:[a-z][a-z0-9+.-]*:|\/\/|#|data:)/i.test(link) || link === "") continue;
      const key = `${file}\0${link}`;
      if (seen.has(key)) continue;
      seen.add(key);
      checked++;
      const url = new URL(link, from);
      if (!url.pathname.startsWith(base)) {
        problems.push({ file, link: raw, reason: `outside the base path ${base}` });
        continue;
      }
      const sitePath = url.pathname.slice(base.length - 1);
      if (DYNAMIC.test(sitePath)) continue;
      const target = resolveStaticFile(root, sitePath);
      if (!target) {
        problems.push({ file, link: raw, reason: "no such file" });
        continue;
      }
      const fragment = decodeURIComponent(url.hash.slice(1));
      if (fragment && target.endsWith(".html") && !idsOf(target).has(fragment) && !(target.endsWith(`${sep}flows.html`) && flowSlugs(target).has(fragment))) problems.push({ file, link: raw, reason: `no element with id "${fragment}"` });
    }
  }
  return { checked, problems };
}
