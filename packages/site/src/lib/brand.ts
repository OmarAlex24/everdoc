/**
 * Brand assets: the Everdoc mark (header, favicon, social card), and a project's own `site.logo`
 * and `site.ogImage`, which the build copies next to the pages as `logo.<ext>` and `og.<ext>`.
 */

/**
 * The Everdoc mark on a 32×32 grid, drawn in `currentColor`: a page with an "E" cut out of it,
 * layered over the page behind it (the atlas regenerated from every commit).
 */
export const EVERDOC_MARK =
  '<path d="M11 4.5h11.5a5 5 0 0 1 5 5V21" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round"/>' +
  '<path fill="currentColor" fill-rule="evenodd" d="M7.5 9h11a4.5 4.5 0 0 1 4.5 4.5v11a4.5 4.5 0 0 1-4.5 4.5h-11a4.5 4.5 0 0 1-4.5-4.5v-11a4.5 4.5 0 0 1 4.5-4.5ZM8.5 13h9a1.5 1.5 0 0 1 0 3h-9a1.5 1.5 0 0 1 0-3ZM8.5 17.5h5a1.5 1.5 0 0 1 0 3h-5a1.5 1.5 0 0 1 0-3ZM8.5 22h9a1.5 1.5 0 0 1 0 3h-9a1.5 1.5 0 0 1 0-3Z"/>';

/** Everdoc's home page and repository: the targets of the "Built with Everdoc" links. */
export const EVERDOC_HOME = "https://everdoc.dev";
export const EVERDOC_REPO = "https://github.com/OmarAlex24/everdoc";

/** Environment variable the build turns the "Built with Everdoc" links off with (`site.poweredBy: false` → `"0"`). */
export const POWERED_BY_ENV = "EVERDOC_POWERED_BY";

/** Whether pages show the "Built with Everdoc" links (on unless the build passed `site.poweredBy: false`). */
export function readPoweredBy(env: Record<string, string | undefined> = process.env): boolean {
  return env[POWERED_BY_ENV] !== "0";
}

/** The mark as a standalone SVG document; `color` replaces `currentColor` (e.g. for an `<img>`). */
export function markSvg(options: { size?: number; color?: string } = {}): string {
  const size = options.size ?? 32;
  const style = options.color ? ` color="${options.color}" style="color:${options.color}"` : "";
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 32 32"${style}>${EVERDOC_MARK}</svg>\n`;
}

/** `favicon.svg`: the mark in near-black, switching to near-white in dark browser chrome. */
export function faviconSvg(): string {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32" viewBox="0 0 32 32"><style>svg{color:#0a0a0a}@media (prefers-color-scheme:dark){svg{color:#fafafa}}</style>${EVERDOC_MARK}</svg>\n`;
}

export type BrandKind = "logo" | "og";

/** A brand image: a local file copied into the site, or a URL used as is. */
export interface BrandAsset {
  /** Absolute file path or http(s) URL, as configured. */
  source: string;
  /** Site-relative output file (`logo.svg`, `og.png`) when `source` is a file. */
  file?: string;
  /** MIME type from the extension. */
  type: string;
}

const TYPES: Record<string, string> = { ".svg": "image/svg+xml", ".png": "image/png", ".webp": "image/webp", ".jpg": "image/jpeg", ".jpeg": "image/jpeg" };

export function isUrl(value: string): boolean {
  return /^https?:\/\//i.test(value);
}

function extensionOf(value: string): string {
  const path = isUrl(value) ? new URL(value).pathname : value;
  return /\.[A-Za-z0-9]+$/.exec(path)?.[0].toLowerCase() ?? "";
}

/** Describes `source` as the site's `logo` or `og` image (`undefined` when unset). */
export function brandAsset(kind: BrandKind, source: string | undefined): BrandAsset | undefined {
  if (!source) return undefined;
  const ext = extensionOf(source);
  const type = TYPES[ext] ?? "image/png";
  return isUrl(source) ? { source, type } : { source, file: `${kind}${ext === ".jpeg" ? ".jpg" : ext}`, type };
}

/** Link to an asset from a page: the URL, or the copied file under `base` (absolute with `siteUrl`). */
export function brandHref(asset: BrandAsset, base: string, siteUrl?: string): string {
  if (!asset.file) return asset.source;
  return siteUrl ? `${siteUrl.replace(/\/+$/, "")}/${asset.file}` : `${base}${asset.file}`;
}

/** Brand images of the build in progress (set by `buildSite` for the Astro child process). */
export function buildBrand(env: Record<string, string | undefined> = process.env): { logo?: BrandAsset; og?: BrandAsset; generatedOg: boolean } {
  const logo = brandAsset("logo", env["EVERDOC_LOGO"]);
  const og = brandAsset("og", env["EVERDOC_OG_IMAGE"]);
  return { ...(logo ? { logo } : {}), ...(og ? { og } : {}), generatedOg: env["EVERDOC_OG_GENERATED"] === "1" };
}
