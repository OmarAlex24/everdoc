import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { buildSiteManifest } from "@everdoc/llms";
import { afterAll, describe, expect, it } from "vitest";
import { buildSnapshot } from "../../ir/test/fixture.js";
import { brandAsset, brandHref, EVERDOC_MARK, faviconSvg, markSvg } from "../src/lib/brand.js";
import type { SiteData } from "../src/lib/data.js";
import { isPagePath, llmsLinkHeader, markdownCandidates, prefersMarkdown } from "../src/lib/negotiate.js";
import { OG_HEIGHT, OG_WIDTH, renderOgSvg, writeOgCard } from "../src/node/og.js";

describe("Markdown content negotiation", () => {
  it("prefers Markdown only when the Accept header asks for it over HTML", () => {
    for (const accept of ["text/markdown", "text/markdown, text/html, */*", "text/markdown, */*;q=0.1", "text/html;q=0.5, text/markdown", "text/x-markdown", "text/plain", "text/plain, */*;q=0.5"]) {
      expect(prefersMarkdown(accept), accept).toBe(true);
    }
    for (const accept of [null, "", "*/*", "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8", "text/html, text/markdown", "text/markdown;q=0.5, */*", "text/markdown;q=0", "text/plain, text/html", "application/json"]) {
      expect(prefersMarkdown(accept), String(accept)).toBe(false);
    }
  });

  it("maps page paths to their Markdown siblings, and the root to the default channel home, then llms.txt", () => {
    expect(markdownCandidates("", "stable")).toEqual(["stable/index.md", "llms.txt"]);
    expect(markdownCandidates("index.html", "stable")).toEqual(["stable/index.md", "llms.txt"]);
    expect(markdownCandidates("", undefined)).toEqual(["llms.txt"]);
    expect(markdownCandidates("stable", "stable")).toEqual(["stable.md", "stable/index.md"]);
    expect(markdownCandidates("stable/architecture/", "stable")).toEqual(["stable/architecture.md", "stable/architecture/index.md"]);
    expect(markdownCandidates("compare/stable...nightly.html", "stable")).toEqual(["compare/stable...nightly.md", "compare/stable...nightly/index.md"]);
  });

  it("negotiates pages only, never data files or assets", () => {
    for (const path of ["", "stable", "stable/", "stable/flows/create-thread", "stable/architecture.html", "compare/stable...nightly"]) expect(isPagePath(path), path).toBe(true);
    for (const path of ["llms.txt", "stable/index.md", "stable/snapshot.json", "og.png", "_astro/app.js"]) expect(isPagePath(path), path).toBe(false);
    expect(llmsLinkHeader("/atlas/")).toBe('</atlas/llms.txt>; rel="alternate"; type="text/markdown"');
  });
});

describe("brand", () => {
  it("draws the Everdoc mark in currentColor, with a favicon that follows the browser theme", () => {
    expect(EVERDOC_MARK).toContain('fill="currentColor"');
    expect(EVERDOC_MARK).not.toMatch(/#[0-9a-f]{3,6}/i);
    expect(markSvg({ size: 48, color: "#fff" })).toMatch(/^<svg [^>]*width="48"[^>]*color="#fff"/);
    expect(faviconSvg()).toContain("@media (prefers-color-scheme:dark)");
    // The README logos are this mark, not hand-edited copies.
    const assets = fileURLToPath(new URL("../../../docs/assets/", import.meta.url));
    expect(readFileSync(join(assets, "everdoc-mark-light.svg"), "utf8")).toBe(markSvg({ size: 72, color: "#0a0a0a" }));
    expect(readFileSync(join(assets, "everdoc-mark-dark.svg"), "utf8")).toBe(markSvg({ size: 72, color: "#fafafa" }));
  });

  it("describes a custom logo or social image as a copied file or a linked URL", () => {
    expect(brandAsset("logo", "/repo/brand/Logo.SVG")).toEqual({ source: "/repo/brand/Logo.SVG", file: "logo.svg", type: "image/svg+xml" });
    expect(brandAsset("og", "/repo/card.jpeg")).toEqual({ source: "/repo/card.jpeg", file: "og.jpg", type: "image/jpeg" });
    expect(brandAsset("logo", "https://cdn.example.com/a/logo.png?v=2")).toEqual({ source: "https://cdn.example.com/a/logo.png?v=2", type: "image/png" });
    expect(brandAsset("logo", undefined)).toBeUndefined();
    const og = brandAsset("og", "/tmp/og.png");
    if (!og) throw new Error("expected an asset");
    expect(brandHref(og, "/atlas/")).toBe("/atlas/og.png");
    expect(brandHref(og, "/atlas/", "https://acme.dev/atlas/")).toBe("https://acme.dev/atlas/og.png");
  });
});

describe("social card", () => {
  const stable = buildSnapshot();
  const nightly = buildSnapshot({ meta: { ...stable.meta, channel: "nightly", ref: "main", commit: "f".repeat(40) } });
  const channels = [
    { name: "stable", label: "Stable", snapshot: { ...stable, meta: { ...stable.meta, ref: "v2.4.1" } } },
    { name: "nightly", label: "Nightly", snapshot: nightly },
  ];
  const data = (title: string): SiteData => ({ manifest: buildSiteManifest({ title, siteUrl: "https://acme.github.io/atlas", channels }), channels, diffs: [] });
  const dir = mkdtempSync(join(tmpdir(), "everdoc-og-test-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it("shows the title, repository, channel versions, stats, and the Everdoc credit", () => {
    const svg = renderOgSvg(data("Acme <Atlas> & Co"));
    expect(svg).toMatch(new RegExp(`^<svg [^>]*width="${OG_WIDTH}" height="${OG_HEIGHT}"`));
    expect(svg).toContain("Acme &lt;Atlas&gt; &amp; Co");
    expect(svg).toContain(stable.meta.repo.name);
    for (const text of [">stable<", ">v2.4.1<", ">nightly<", ">main<", "Generated by Everdoc", "acme.github.io/atlas"]) expect(svg, text).toContain(text);
    expect(svg).toMatch(/>workspaces?</);
    expect(svg).toMatch(/>(?:entity|entities)</);
    expect(svg).toMatch(/>flows?</);
    expect(svg).toContain(`>${stable.workspaces.length}</text>`);
    // Channels read in display order (stable before nightly).
    expect(svg.indexOf(">stable<")).toBeLessThan(svg.indexOf(">nightly<"));
  });

  it("keeps the subtitle a complete sentence, dropping the tail when the repository name is long", () => {
    const svg = renderOgSvg(data("Everdoc"));
    expect(svg).toContain(`>Architecture, flows, and reference for ${stable.meta.repo.name}`);
    expect(svg).not.toMatch(/compiled from…/);
  });

  it("wraps long titles to two lines and ellipsizes the rest", () => {
    const svg = renderOgSvg(data("An extremely long architecture atlas title that keeps going well past two lines of the card"));
    const lines = [...svg.matchAll(/font-size="68" font-weight="650"[^>]*>([^<]+)</g)].map((match) => match[1]);
    expect(lines).toHaveLength(2);
    expect(lines[1]).toMatch(/…$/);
  });

  it("embeds a custom logo on a light tile instead of the Everdoc mark", () => {
    const logo = join(dir, "logo.svg");
    writeFileSync(logo, '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><circle cx="5" cy="5" r="5"/></svg>');
    const svg = renderOgSvg(data("Acme"), { logo });
    expect(svg).toContain('href="data:image/svg+xml;base64,');
    expect(svg).toContain('fill="#fafafa" stroke="#ffffff"');
  });

  it("renders og.png at 1200×630 with sharp", async () => {
    const card = await writeOgCard(data("Acme"), dir);
    expect(card.format).toBe("png");
    const png = readFileSync(card.file);
    expect(png.subarray(1, 4).toString("ascii")).toBe("PNG");
    expect([png.readUInt32BE(16), png.readUInt32BE(20)]).toEqual([OG_WIDTH, OG_HEIGHT]);
  });
});
