import { posix } from "node:path";
import { Marked, type Tokens } from "marked";
import { createHighlighter, type BundledLanguage, type Highlighter } from "shiki";
import type { ChannelContext } from "./context.js";

const LANGUAGES: BundledLanguage[] = ["ts", "tsx", "js", "jsx", "json", "jsonc", "bash", "shell", "yaml", "toml", "md", "diff", "html", "css", "sql", "rust", "go", "python", "swift", "kotlin", "dockerfile", "ini", "xml", "graphql"];
const ALIASES: Record<string, string> = { sh: "bash", zsh: "bash", console: "bash", shellscript: "bash", typescript: "ts", javascript: "js", yml: "yaml", mdx: "md", markdown: "md", text: "plaintext", txt: "plaintext", env: "ini" };

/** Display names of fence languages for the code block header (by alias-resolved language). */
const LANGUAGE_LABELS: Record<string, string> = {
  ts: "TypeScript", tsx: "TSX", js: "JavaScript", jsx: "JSX", json: "JSON", jsonc: "JSONC", bash: "Bash", shell: "Shell",
  yaml: "YAML", toml: "TOML", md: "Markdown", diff: "Diff", html: "HTML", css: "CSS", sql: "SQL", rust: "Rust", rs: "Rust",
  go: "Go", python: "Python", py: "Python", swift: "Swift", kotlin: "Kotlin", dockerfile: "Dockerfile", ini: "INI", xml: "XML",
  graphql: "GraphQL", mermaid: "Mermaid", plaintext: "Text", powershell: "PowerShell", ps1: "PowerShell", pwsh: "PowerShell",
  dotenv: ".env", ruby: "Ruby", rb: "Ruby", php: "PHP", java: "Java", c: "C", cpp: "C++", csharp: "C#", cs: "C#", scala: "Scala",
  lua: "Lua", nix: "Nix", makefile: "Makefile", proto: "Protobuf", hcl: "HCL", terraform: "Terraform", vue: "Vue", svelte: "Svelte",
  astro: "Astro", apl: "APL", http: "HTTP", nginx: "Nginx", zig: "Zig", elixir: "Elixir", dart: "Dart", fish: "Fish",
};

/** Header label of a fenced code block: a known display name, else the fence tag as written, else "Text". */
export function languageLabel(fence: string | undefined): string {
  const raw = (fence ?? "").trim().split(/\s+/)[0] ?? "";
  if (!raw) return "Text";
  const lower = raw.toLowerCase();
  if (lower === "console" || lower === "sh" || lower === "zsh" || lower === "shellscript") return lower === "console" ? "Terminal" : "Bash";
  if (lower === "env") return ".env";
  return LANGUAGE_LABELS[ALIASES[lower] ?? lower] ?? raw;
}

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
  const repo = ctx.repoUrl;
  const commit = ctx.snapshot.meta.commit;
  const docsByPath = new Map(ctx.snapshot.docs.map((page) => [page.path, page]));
  const dir = posix.dirname(docPath);
  const slugCounts = new Map<string, number>();
  let internalLinks = 0;

  /** Resolved URL, or `undefined` for a repository file when there is no browsable repository URL. */
  const resolve = (href: string, image: boolean): string | undefined => {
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
    if (!repo) return undefined;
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
        if (href === undefined) return `<span title="${escapeHtml(token.href)}">${this.parser.parseInline(token.tokens)}</span>`;
        const external = /^https?:/i.test(href) && !href.startsWith(ctx.base);
        return `<a href="${escapeHtml(href)}"${token.title ? ` title="${escapeHtml(token.title)}"` : ""}${external ? ' rel="noopener"' : ""}>${this.parser.parseInline(token.tokens)}</a>`;
      },
      html(token: Tokens.HTML | Tokens.Tag) {
        return token.text.replace(/(\s(src|href)\s*=\s*)(["'])([^"']*)\3/gi, (match, prefix: string, attr: string, quote: string, url: string) => {
          const resolved = resolve(url, attr.toLowerCase() === "src");
          return resolved === undefined || resolved === url ? match : `${prefix}${quote}${escapeHtml(resolved)}${quote}`;
        });
      },
      image(token: Tokens.Image) {
        const src = resolve(token.href, true);
        if (src === undefined) return `<span>${escapeHtml(token.text)}</span>`;
        return `<img src="${escapeHtml(src)}" alt="${escapeHtml(token.text)}" loading="lazy" decoding="async">`;
      },
      code(token: Tokens.Code) {
        const raw = (token.lang ?? "").trim().split(/\s+/)[0]?.toLowerCase() ?? "";
        const lang = ALIASES[raw] ?? raw;
        if (lang === "mermaid") return `<pre class="code-block"><code>${escapeHtml(token.text)}</code></pre>\n`;
        const usable = lang !== "" && lang !== "plaintext" && loaded.has(lang);
        const html = usable
          ? shiki.codeToHtml(token.text, { lang, themes: { dark: "github-dark-default", light: "github-light-default" }, defaultColor: false })
          : `<pre class="shiki"><code>${escapeHtml(token.text)}</code></pre>`;
        return `<div class="code-block" data-lang="${escapeHtml(raw || "text")}"><div class="code-bar"><span>${escapeHtml(languageLabel(raw))}</span></div>${html}</div>\n`;
      },
    },
  });
  const html = await marked.parse(stripFrontMatter(source));
  return { html, internalLinks };
}
