import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { brandAsset, EVERDOC_MARK } from "../lib/brand.js";
import type { SiteData } from "../lib/data.js";

export const OG_WIDTH = 1200;
export const OG_HEIGHT = 630;

const SANS = "Inter, 'Helvetica Neue', Helvetica, Arial, 'Liberation Sans', 'DejaVu Sans', sans-serif";
const MONO = "'Geist Mono', 'SFMono-Regular', Menlo, Consolas, 'Liberation Mono', 'DejaVu Sans Mono', monospace";
/** Dots of the channel pills, by channel position (the first channel is the default). */
const CHANNEL_DOTS = ["#34d399", "#60a5fa", "#c084fc", "#fbbf24"];

export interface OgCardOptions {
  /** Project logo (absolute file path); embedded on a light tile instead of the Everdoc mark. URLs are not fetched. */
  logo?: string;
}

function escapeXml(text: string): string {
  return text.replace(/[<>&"']/g, (char) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;", "'": "&apos;" })[char] as string);
}

/** Rough advance width of `text` in em: enough to wrap and size text in a card without a font engine. */
function emWidth(text: string, mono = false): number {
  if (mono) return text.length * 0.6;
  let width = 0;
  for (const char of text) width += /[il.,:;'|!]/.test(char) ? 0.28 : /[mwMW@]/.test(char) ? 0.86 : /[A-Z0-9]/.test(char) ? 0.66 : /\s/.test(char) ? 0.28 : 0.55;
  return width;
}

/** Greedy word wrap to `maxLines` lines of at most `maxWidth` px, ellipsizing the last line. */
function wrap(text: string, size: number, maxWidth: number, maxLines: number): string[] {
  const lines: string[] = [];
  let line = "";
  for (const word of text.split(/\s+/).filter(Boolean)) {
    const next = line ? `${line} ${word}` : word;
    if (emWidth(next) * size <= maxWidth || !line) line = next;
    else {
      lines.push(line);
      line = word;
    }
  }
  if (line) lines.push(line);
  if (lines.length > maxLines) {
    lines.length = maxLines;
    lines[maxLines - 1] = `${lines[maxLines - 1]}…`;
  }
  return lines.map((item) => {
    let out = item;
    while (emWidth(out) * size > maxWidth && out.length > 2) out = `${out.slice(0, -2)}…`;
    return out;
  });
}

function compact(value: number): string {
  return value >= 10_000 ? `${(value / 1000).toFixed(value >= 100_000 ? 0 : 1).replace(/\.0$/, "")}k` : value.toLocaleString("en-US");
}

function logoImage(path: string | undefined): string | undefined {
  const asset = brandAsset("logo", path);
  if (!asset?.file) return undefined;
  try {
    return `data:${asset.type};base64,${readFileSync(asset.source).toString("base64")}`;
  } catch {
    return undefined;
  }
}

/**
 * The 1200×630 social preview card as SVG: site title, repository, channel versions, and the
 * default channel's size (workspaces, entities, flows), on a dark graphite card.
 */
export function renderOgSvg(data: SiteData, options: OgCardOptions = {}): string {
  const first = data.channels[0]?.snapshot;
  const repoName = data.manifest.repo?.name ?? first?.meta.repo.name ?? "";
  const title = data.manifest.title || repoName || "Architecture atlas";
  const host = data.manifest.siteUrl?.replace(/^https?:\/\//, "").replace(/\/+$/, "");
  const left = 96;
  const right = OG_WIDTH - 96;
  const parts: string[] = [];

  // Logo tile + repository badge.
  const logo = logoImage(options.logo);
  parts.push(`<rect x="${left}" y="96" width="64" height="64" rx="16" fill="${logo ? "#fafafa" : "#1c1c20"}" stroke="#ffffff" stroke-opacity="0.1"/>`);
  parts.push(logo ? `<image href="${logo}" x="${left + 12}" y="108" width="40" height="40" preserveAspectRatio="xMidYMid meet"/>` : `<svg x="${left + 14}" y="110" width="36" height="36" viewBox="0 0 32 32" color="#fafafa" style="color:#fafafa">${EVERDOC_MARK}</svg>`);
  if (repoName) {
    const label = repoName.length > 44 ? `${repoName.slice(0, 43)}…` : repoName;
    const width = Math.round(emWidth(label, true) * 18 + 64);
    parts.push(`<rect x="${left + 84}" y="108" width="${width}" height="40" rx="20" fill="#ffffff" fill-opacity="0.04" stroke="#ffffff" stroke-opacity="0.1"/>`);
    parts.push(`<path transform="translate(${left + 100} 120) scale(1)" fill="#a1a1aa" d="M8 .2a8 8 0 0 0-2.5 15.6c.4 0 .5-.2.5-.4v-1.5c-2.2.5-2.7-1-2.7-1-.4-.9-.9-1.2-.9-1.2-.7-.5.1-.5.1-.5.8.1 1.2.8 1.2.8.7 1.3 1.9.9 2.3.7.1-.5.3-.9.5-1.1-1.8-.2-3.6-.9-3.6-4 0-.9.3-1.6.8-2.1-.1-.2-.4-1 .1-2.1 0 0 .7-.2 2.2.8a7.6 7.6 0 0 1 4 0c1.5-1 2.2-.8 2.2-.8.4 1.1.2 1.9.1 2.1.5.6.8 1.3.8 2.1 0 3.1-1.9 3.7-3.6 3.9.3.3.5.8.5 1.5v2.2c0 .2.1.5.6.4A8 8 0 0 0 8 .2Z"/>`);
    parts.push(`<text x="${left + 126}" y="134" font-family="${MONO}" font-size="18" fill="#e4e4e7">${escapeXml(label)}</text>`);
  }

  // Channel pills in display order, right-aligned on the top row.
  const pills = data.channels.slice(0, 3).map((channel) => {
    const ref = channel.snapshot.meta.ref ?? channel.snapshot.meta.commit.slice(0, 7);
    const refLabel = ref.length > 18 ? `${ref.slice(0, 17)}…` : ref;
    return { name: channel.name, refLabel, width: Math.round(36 + emWidth(channel.name) * 18 + 10 + emWidth(refLabel, true) * 16 + 18) };
  });
  let x = right - pills.reduce((sum, pill) => sum + pill.width + 12, -12);
  pills.forEach((pill, index) => {
    parts.push(`<g transform="translate(${x} 108)"><rect width="${pill.width}" height="40" rx="20" fill="#ffffff" fill-opacity="0.04" stroke="#ffffff" stroke-opacity="0.1"/><circle cx="21" cy="20" r="5" fill="${CHANNEL_DOTS[index % CHANNEL_DOTS.length]}"/><text x="34" y="26" font-family="${SANS}" font-size="18" font-weight="500" fill="#e4e4e7">${escapeXml(pill.name)}<tspan dx="10" font-family="${MONO}" font-size="16" fill="#a1a1aa">${escapeXml(pill.refLabel)}</tspan></text></g>`);
    x += pill.width + 12;
  });

  // Title (one or two lines) and subtitle.
  const size = emWidth(title) * 84 <= right - left ? 84 : 68;
  const lines = wrap(title, size, right - left, 2);
  const titleTop = lines.length === 1 ? 300 : 268;
  lines.forEach((line, index) => parts.push(`<text x="${left}" y="${titleTop + index * Math.round(size * 1.08)}" font-family="${SANS}" font-size="${size}" font-weight="650" letter-spacing="${-size * 0.025}" fill="#fafafa">${escapeXml(line)}</text>`));
  // The longest complete subtitle that fits on one line (never cut mid-sentence).
  const subject = repoName && repoName !== title ? ` for ${repoName}` : "";
  const subtitles = [`Architecture, flows, and reference${subject}, compiled from source`, `Architecture, flows, and reference${subject}`, "Architecture, flows, and reference, compiled from source"];
  const subtitle = subtitles.find((text) => emWidth(text) * 26 <= right - left) ?? (wrap(subtitles[1] as string, 26, right - left, 1)[0] as string);
  parts.push(`<text x="${left}" y="${titleTop + (lines.length - 1) * Math.round(size * 1.08) + 58}" font-family="${SANS}" font-size="26" fill="#a1a1aa">${escapeXml(subtitle)}</text>`);

  // Divider, stats, and the footer mark.
  parts.push(`<rect x="${left}" y="452" width="${right - left}" height="1" fill="#ffffff" fill-opacity="0.08"/>`);
  const stats: Array<[number, string]> = first ? [[first.workspaces.length, first.workspaces.length === 1 ? "workspace" : "workspaces"], [first.entities.length, first.entities.length === 1 ? "entity" : "entities"], [first.flows.length, first.flows.length === 1 ? "flow" : "flows"]] : [];
  stats.forEach(([value, label], index) => {
    const at = left + index * 210;
    parts.push(`<text x="${at}" y="516" font-family="${SANS}" font-size="44" font-weight="650" letter-spacing="-1" fill="#fafafa">${compact(value)}</text>`);
    parts.push(`<text x="${at}" y="546" font-family="${SANS}" font-size="18" fill="#71717a">${label}</text>`);
  });
  parts.push(`<svg x="${right - 24}" y="512" width="24" height="24" viewBox="0 0 32 32" color="#a1a1aa" style="color:#a1a1aa">${EVERDOC_MARK}</svg>`);
  parts.push(`<text x="${right - 36}" y="531" text-anchor="end" font-family="${SANS}" font-size="18" fill="#a1a1aa">Generated by Everdoc</text>`);
  if (host) parts.push(`<text x="${right - 36}" y="501" text-anchor="end" font-family="${MONO}" font-size="16" fill="#52525b">${escapeXml(host.length > 48 ? `${host.slice(0, 47)}…` : host)}</text>`);

  return [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${OG_WIDTH}" height="${OG_HEIGHT}" viewBox="0 0 ${OG_WIDTH} ${OG_HEIGHT}">`,
    `<defs><radialGradient id="glow" cx="0.12" cy="0" r="0.9"><stop offset="0" stop-color="#26262c"/><stop offset="1" stop-color="#0b0b0d"/></radialGradient><pattern id="grid" width="32" height="32" patternUnits="userSpaceOnUse"><path d="M32 0H0v32" fill="none" stroke="#ffffff" stroke-opacity="0.035"/></pattern></defs>`,
    `<rect width="${OG_WIDTH}" height="${OG_HEIGHT}" fill="url(#glow)"/>`,
    `<rect width="${OG_WIDTH}" height="${OG_HEIGHT}" fill="url(#grid)"/>`,
    `<rect x="40.5" y="40.5" width="${OG_WIDTH - 81}" height="${OG_HEIGHT - 81}" rx="28" fill="#141417" fill-opacity="0.92" stroke="#ffffff" stroke-opacity="0.09"/>`,
    `<rect x="68" y="41" width="${OG_WIDTH - 136}" height="1" fill="#ffffff" fill-opacity="0.1"/>`,
    ...parts,
    "</svg>",
    "",
  ].join("\n");
}

type SharpFactory = (input: Buffer) => { png(options?: object): { toBuffer(): Promise<Buffer> } };

/** `sharp` when it is installed and loads on this platform (it is an optional dependency). */
async function loadSharp(): Promise<SharpFactory | undefined> {
  try {
    const module = (await import("sharp" as string)) as { default?: SharpFactory } & SharpFactory;
    return module.default ?? module;
  } catch {
    return undefined;
  }
}

/**
 * Writes the social card into `dir`: `og.png` rendered with `sharp`, or `og.svg` when `sharp` is
 * not available (or fails to render). Returns the absolute path of the file written.
 */
export async function writeOgCard(data: SiteData, dir: string, options: OgCardOptions = {}): Promise<{ file: string; format: "png" | "svg" }> {
  const svg = renderOgSvg(data, options);
  const sharp = await loadSharp();
  if (sharp) {
    try {
      const png = await sharp(Buffer.from(svg)).png({ compressionLevel: 9 }).toBuffer();
      const file = join(dir, "og.png");
      writeFileSync(file, png);
      return { file, format: "png" };
    } catch {
      // Fall through to the SVG card.
    }
  }
  const file = join(dir, "og.svg");
  writeFileSync(file, svg);
  return { file, format: "svg" };
}
