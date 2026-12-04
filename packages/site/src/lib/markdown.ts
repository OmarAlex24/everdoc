import { posix } from "node:path";
import { Marked, type Tokens } from "marked";
import { createHighlighter, type BundledLanguage, type Highlighter } from "shiki";
import type { ChannelContext } from "./context.js";
import { repoBase } from "./diff.js";

const LANGUAGES: BundledLanguage[] = ["ts", "tsx", "js", "jsx", "json", "jsonc", "bash", "shell", "yaml", "toml", "md", "diff", "html", "css", "sql", "rust", "go", "python", "swift", "kotlin", "dockerfile", "ini", "xml", "graphql"];
const ALIASES: Record<string, string> = { sh: "bash", zsh: "bash", console: "bash", shellscript: "bash", typescript: "ts", javascript: "js", yml: "yaml", mdx: "md", markdown: "md", text: "plaintext", txt: "plaintext", env: "ini" };

let highlighter: Promise<Highlighter> | undefined;
function getHighlighter(): Promise<Highlighter> {
  highlighter ??= createHighlighter({ themes: ["github-dark-default", "github-light-default"], langs: LANGUAGES });
  return highlighter;
}

/** GitHub-style heading slug (same algorithm as the engine's doc indexer). */
export function headingSlug(text: string): string {
  return text
    .trim()
    .toLowerCase()
    .replace(/<[^>]+>/g, "")
    .replace(/[`*_~]/g, "")
    .replace(/[^\p{L}\p{N}\s-]/gu, "")
    .replace(/\s/g, "-");
}

function escapeHtml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

export interface RenderedDoc {
  html: string;
  /** Links rewritten to guide pages (by doc path). */
  internalLinks: number;
}

/** Strips YAML front matter and MDX `import`/`export` lines so plain Markdown remains. */
export function stripFrontMatter(source: string): string {
  let out = source.replace(/^﻿/, "");
  out = out.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, "");
  return out.replace(/^(import|export)\s.+$/gm, "");
}

/**
 * Renders a repository Markdown document for a guide page: GFM, Shiki-highlighted code
 * (dual light/dark themes), heading anchors, links to other indexed docs rewritten to their
 * guide pages, and every other relative link or image (Markdown or raw HTML) pinned to the
 * snapshot commit.
 */
export async function renderDoc(ctx: ChannelContext, docPath: string, source: string): Promise<RenderedDoc> {
  const shiki = await getHighlighter();
  const loaded = new Set(shiki.getLoadedLanguages());
  const repo = repoBase(ctx.snapshot.meta.repo.url);
  const commit = ctx.snapshot.meta.commit;
  const docsByPath = new Map(ctx.snapshot.docs.map((page) => [page.path, page]));
  const dir = posix.dirname(docPath);
  const slugCounts = new Map<string, number>();
  let internalLinks = 0;

  const resolve = (href: string, image: boolean): string => {
    if (/^(?:[a-z][a-z0-9+.-]*:|\/\/|#)/i.test(href)) return href;
    const [pathPart = "", hash] = href.split("#", 2);
    const target = pathPart.startsWith("/") ? pathPart.slice(1) : posix.normalize(posix.join(dir, decodeURIComponent(pathPart)));
    const doc = docsByPath.get(target);
    if (doc && !image) {
      const page = ctx.docHref(doc.id);
      if (page) {
        internalLinks++;
        return `${page}${hash ? `#${hash}` : ""}`;
      }
    }
    if (!commit || target.startsWith("..")) return href;
    return `${repo}/${image ? "raw" : "blob"}/${commit}/${target.split("/").map(encodeURIComponent).join("/")}${hash ? `#${hash}` : ""}`;
  };

  const marked = new Marked({ gfm: true });
  marked.use({
    renderer: {
      heading(this: { parser: { parseInline(tokens: Tokens.Generic[]): string } }, token: Tokens.Heading) {
        const inner = this.parser.parseInline(token.tokens);
        const base = headingSlug(token.text);
        const count = slugCounts.get(base) ?? 0;
        slugCounts.set(base, count + 1);
        const id = count === 0 ? base : `${base}-${count}`;
        return `<h${token.depth} id="${escapeHtml(id)}"><a class="anchor" href="#${escapeHtml(id)}" aria-hidden="true" tabindex="-1">#</a>${inner}</h${token.depth}>\n`;
      },
      link(this: { parser: { parseInline(tokens: Tokens.Generic[]): string } }, token: Tokens.Link) {
        const href = resolve(token.href, false);
        const external = /^https?:/i.test(href) && !href.startsWith(ctx.base);
        return `<a href="${escapeHtml(href)}"${token.title ? ` title="${escapeHtml(token.title)}"` : ""}${external ? ' rel="noopener"' : ""}>${this.parser.parseInline(token.tokens)}</a>`;
      },
      html(token: Tokens.HTML | Tokens.Tag) {
        return token.text.replace(/(\s(src|href)\s*=\s*)(["'])([^"']*)\3/gi, (match, prefix: string, attr: string, quote: string, url: string) => {
          const resolved = resolve(url, attr.toLowerCase() === "src");
          return resolved === url ? match : `${prefix}${quote}${escapeHtml(resolved)}${quote}`;
        });
      },
      image(token: Tokens.Image) {
        return `<img src="${escapeHtml(resolve(token.href, true))}" alt="${escapeHtml(token.text)}" loading="lazy" decoding="async">`;
      },
      code(token: Tokens.Code) {
        const raw = (token.lang ?? "").trim().split(/\s+/)[0]?.toLowerCase() ?? "";
        const lang = ALIASES[raw] ?? raw;
        if (lang === "mermaid") return `<pre class="code-block"><code>${escapeHtml(token.text)}</code></pre>\n`;
        const usable = lang !== "" && lang !== "plaintext" && loaded.has(lang);
        const html = usable
          ? shiki.codeToHtml(token.text, { lang, themes: { dark: "github-dark-default", light: "github-light-default" }, defaultColor: false })
          : `<pre class="shiki"><code>${escapeHtml(token.text)}</code></pre>`;
        return `<div class="code-block" data-lang="${escapeHtml(raw || "text")}">${html}</div>\n`;
      },
    },
  });
  const html = await marked.parse(stripFrontMatter(source));
  return { html, internalLinks };
}
