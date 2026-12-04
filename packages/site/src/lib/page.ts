/**
 * Astro-side helpers: the build's site data, channel contexts at the configured base,
 * and `getStaticPaths` params derived from the single route plan.
 */
import { channelContext, type ChannelContext } from "./context.js";
import { siteData, type SiteData } from "./data.js";
import { planSite, type RouteKind, type SiteRoute } from "./routes.js";

export function base(): string {
  return import.meta.env.BASE_URL.endsWith("/") ? import.meta.env.BASE_URL : `${import.meta.env.BASE_URL}/`;
}

export function data(): SiteData {
  return siteData();
}

export function ctxFor(channel: string): ChannelContext {
  return channelContext(siteData(), channel, base());
}

export function routes(kind: RouteKind): SiteRoute[] {
  return planSite(siteData(), base()).routes.filter((route) => route.kind === kind);
}

export function routeFor(path: string): SiteRoute | undefined {
  return planSite(siteData(), base()).routes.find((route) => route.path === path);
}

/** `getStaticPaths` entries `{ channel }` for per-channel singleton pages. */
export function channelPaths(kind: RouteKind) {
  return routes(kind).map((route) => ({ params: { channel: route.channel as string } }));
}

/** `getStaticPaths` entries `{ channel, [name]: param }` for parameterized pages. */
export function paramPaths<K extends string>(kind: RouteKind, name: K) {
  return routes(kind).map((route) => ({ params: { channel: route.channel as string, [name]: route.param as string } as { channel: string } & Record<K, string> }));
}

export function formatDate(iso: string | undefined): string {
  if (!iso) return "";
  return iso.slice(0, 10);
}
