/**
 * Page analytics (`site.analytics` in everdoc.config.ts): the `<head>` tags of each configured
 * provider. Every external script is `defer` (PostHog's official loader injects its script `async`),
 * so analytics never blocks rendering; with nothing configured, nothing is emitted.
 */

/** Same shape as `AnalyticsConfig` in `@everdoc/sdk` (validated there). */
export interface SiteAnalytics {
  cloudflare?: { token: string };
  plausible?: { domain: string; src?: string };
  umami?: { websiteId: string; src: string };
  posthog?: { key: string; host?: string };
}

/** Environment variable the build passes the analytics config to Astro through (JSON). */
export const ANALYTICS_ENV = "EVERDOC_ANALYTICS";

export const PLAUSIBLE_SRC = "https://plausible.io/js/script.js";
export const CLOUDFLARE_BEACON = "https://static.cloudflareinsights.com/beacon.min.js";
export const POSTHOG_HOST = "https://us.i.posthog.com";

function attr(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/** JSON safe inside an inline `<script>` (no `</script>` or `<!--` can be formed). */
function scriptJson(value: unknown): string {
  return JSON.stringify(value).replace(/</g, "\\u003c").replace(/>/g, "\\u003e").replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029");
}

/** The analytics config the build passed in `EVERDOC_ANALYTICS`, if any. */
export function readAnalytics(env: Record<string, string | undefined> = process.env): SiteAnalytics | undefined {
  const raw = env[ANALYTICS_ENV];
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw) as SiteAnalytics;
    return parsed && typeof parsed === "object" ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** `<head>` markup for the configured providers, one tag per line (empty string when none is configured). */
export function analyticsHead(analytics: SiteAnalytics | undefined): string {
  if (!analytics) return "";
  const tags: string[] = [];
  if (analytics.cloudflare?.token) tags.push(`<script defer src="${CLOUDFLARE_BEACON}" data-cf-beacon="${attr(JSON.stringify({ token: analytics.cloudflare.token }))}"></script>`);
  if (analytics.plausible?.domain) tags.push(`<script defer data-domain="${attr(analytics.plausible.domain)}" src="${attr(analytics.plausible.src ?? PLAUSIBLE_SRC)}"></script>`);
  if (analytics.umami?.websiteId && analytics.umami.src) tags.push(`<script defer src="${attr(analytics.umami.src)}" data-website-id="${attr(analytics.umami.websiteId)}"></script>`);
  if (analytics.posthog?.key) {
    const host = (analytics.posthog.host ?? POSTHOG_HOST).replace(/\/+$/, "");
    // PostHog's loader: queues calls on a stub and injects array.js asynchronously (from the assets host on PostHog Cloud).
    tags.push(
      `<script>!function(t,e){var o,n,p,r;e.__SV||(window.posthog=e,e._i=[],e.init=function(i,s,a){function g(t,e){var o=e.split(".");2==o.length&&(t=t[o[0]],e=o[1]),t[e]=function(){t.push([e].concat(Array.prototype.slice.call(arguments,0)))}}(p=t.createElement("script")).type="text/javascript",p.crossOrigin="anonymous",p.async=!0,p.src=s.api_host.replace(".i.posthog.com","-assets.i.posthog.com")+"/static/array.js",(r=t.getElementsByTagName("script")[0]).parentNode.insertBefore(p,r);var u=e;for(void 0!==a?u=e[a]=[]:a="posthog",u.people=u.people||[],o="init capture register register_once unregister identify alias reset opt_in_capturing opt_out_capturing has_opted_out_capturing get_distinct_id".split(" "),n=0;n<o.length;n++)g(u,o[n]);e._i.push([i,s,a])},e.__SV=1)}(document,window.posthog||[]);posthog.init(${scriptJson(analytics.posthog.key)},${scriptJson({ api_host: host, person_profiles: "identified_only" })});</script>`,
    );
  }
  return tags.join("\n");
}
