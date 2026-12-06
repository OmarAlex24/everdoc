/**
 * schema.org structured data for search engines: one `WebSite` JSON-LD block in every page's
 * `<head>`, built from the manifest (no per-page data, so it adds a fixed, small cost per page).
 */

export interface WebsiteJsonLdInput {
  /** Site title (`site.title`). */
  name: string;
  /** Public site URL (`site.baseUrl`); omitted when unknown. */
  url?: string;
  description: string;
  /** Browsable repository the atlas is compiled from (`isBasedOn`). */
  repoUrl?: string;
}

/** The `WebSite` JSON-LD, safe to inline in `<script type="application/ld+json">` (no `<`, so no `</script>`). */
export function websiteJsonLd(input: WebsiteJsonLdInput): string {
  const data = {
    "@context": "https://schema.org",
    "@type": "WebSite",
    name: input.name,
    ...(input.url ? { url: `${input.url.replace(/\/+$/, "")}/` } : {}),
    description: input.description,
    inLanguage: "en",
    ...(input.repoUrl ? { isBasedOn: input.repoUrl } : {}),
  };
  return JSON.stringify(data).replace(/</g, "\\u003c").replace(/>/g, "\\u003e").replace(/&/g, "\\u0026");
}
