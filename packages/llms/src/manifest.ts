import type { LlmsTxtContext } from "./llms-txt.js";

/** File name of the site manifest written next to the channel directories. */
export const SITE_MANIFEST_FILE = "groundtruth.json";

/**
 * Index of a generated Groundtruth output directory or static site: which channels
 * and compare pairs exist. Lets readers (the MCP server, the site) discover data
 * over plain HTTP, where directories cannot be listed.
 */
export interface SiteManifest {
  generator: "groundtruth";
  version: 1;
  title: string;
  siteUrl?: string;
  repo?: { url: string; name: string };
  /** In display order; the first is the default channel. */
  channels: Array<{ name: string; label?: string; ref?: string; commit: string; committedAt?: string; contentHash: string }>;
  /** `compare/<base>...<head>/diff.json` exists for each entry. */
  compare: Array<{ base: string; head: string; headline: string }>;
}

export function buildSiteManifest(ctx: LlmsTxtContext): SiteManifest {
  const first = ctx.channels[0]?.snapshot.meta.repo;
  const manifest: SiteManifest = {
    generator: "groundtruth",
    version: 1,
    title: ctx.title,
    channels: ctx.channels.map((channel) => {
      const { meta } = channel.snapshot;
      const entry: SiteManifest["channels"][number] = { name: channel.name, commit: meta.commit, contentHash: channel.snapshot.contentHash };
      if (channel.label) entry.label = channel.label;
      if (meta.ref) entry.ref = meta.ref;
      if (meta.committedAt) entry.committedAt = meta.committedAt;
      return entry;
    }),
    compare: (ctx.diffs ?? []).map((diff) => ({ base: diff.base.channel ?? diff.base.commit, head: diff.head.channel ?? diff.head.commit, headline: diff.headline })),
  };
  if (ctx.siteUrl) manifest.siteUrl = ctx.siteUrl.replace(/\/+$/, "");
  if (first) manifest.repo = { url: first.url, name: first.name };
  return manifest;
}
