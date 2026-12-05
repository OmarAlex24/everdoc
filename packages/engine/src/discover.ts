/**
 * Route discovery for visual walkthroughs (`visualFlows[].discover`): turns a snapshot's UI `route`
 * entities into walkthrough plans, judges whether a visited screen really rendered, and reads and
 * writes the `discovered.json` manifest that `everdoc capture` leaves next to the screenshots.
 * Nothing here is specific to one router or app: paths come from the extracted route table.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Id, RefEntity, RouteEntity, VisualTheme } from "@everdoc/ir";
import type { VisualDiscoverConfig } from "@everdoc/sdk";

/** File name of the manifest `everdoc capture` writes for a `discover` flow. */
export const DISCOVERED_MANIFEST = "discovered.json";
export const DEFAULT_MIN_TEXT_LENGTH = 40;

/** A route path with parameters (`/users/:id`, `/posts/$slug`, `/docs/[slug]`, `/files/*`) names a screen but is not a URL. */
export function isRoutePattern(route: string): boolean {
  return /(?:^|\/)(?::|\$|\*|\[)/.test(route);
}

/** Parameter name of a path segment (`:id`, `$id`, `[id]`, `[...slug]`, `[[...slug]]`, `*`), or undefined for a static segment. */
function paramName(segment: string): string | undefined {
  if (segment === "*" || segment === "$") return "*";
  const match = /^(?::|\$)(.+?)\??$|^\[{1,2}(?:\.\.\.)?(.+?)\]{1,2}$/.exec(segment);
  return match ? (match[1] ?? match[2]) : undefined;
}

/** Turns `/settings/*` and `/admin/**` into an anchored regular expression; other patterns match exactly or as a path prefix. */
export function routeMatches(path: string, pattern: string): boolean {
  if (pattern.includes("*")) {
    const source = pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*\*/g, "\u0000").replace(/\*/g, "[^/]*").replace(/\u0000/g, ".*");
    return new RegExp(`^${source}$`).test(path);
  }
  const prefix = pattern.length > 1 ? pattern.replace(/\/+$/, "") : pattern;
  return path === prefix || (prefix !== "/" && path.startsWith(`${prefix}/`));
}

/** `open-source-licenses` → `Open source licenses`. */
export function humanizeSegment(segment: string): string {
  const words = segment.replace(/[-_.]+/g, " ").replace(/([a-z0-9])([A-Z])/g, "$1 $2").trim().toLowerCase();
  return words === "" ? "Home" : words.charAt(0).toUpperCase() + words.slice(1);
}

function idSlug(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
}

/** A route `everdoc capture` will visit. */
export interface DiscoveredRoute {
  /** URL path visited (prefixes stripped, parameters filled). */
  path: string;
  /** Route entity the screen belongs to. */
  entity: Id;
  /** The route as written in the route table (`/projects/:projectKey`). */
  pattern: string;
  /** File that defines the route. */
  file?: string;
}

/** Why a route has no screenshot (deterministic codes; details only where they are stable). */
export type DiscoverSkipReason = "parameterized" | "excluded" | "not-included" | "duplicate" | "http-error" | "redirect" | "url-match" | "blank" | "not-found" | "error-screen" | "capture-failed";

export interface DiscoverSkip {
  route: string;
  reason: DiscoverSkipReason;
  detail?: string;
}

export interface DiscoveredStepPlan {
  id: string;
  title: string;
  caption: string;
  route: DiscoveredRoute;
}

export interface DiscoveredFlowPlan {
  id: string;
  title: string;
  description?: string;
  steps: DiscoveredStepPlan[];
}

export interface DiscoverPlan {
  flows: DiscoveredFlowPlan[];
  /** Routes left out before any browser runs (parameterized, excluded, duplicates). */
  skipped: DiscoverSkip[];
}

export interface PlanDiscoveryOptions {
  /** The config flow: its ID and title name the walkthrough of routes that share no prefix. */
  flow: { id: string; title: string; description?: string };
  discover: VisualDiscoverConfig;
  /** IDs of the config's other visual flows; generated walkthroughs never reuse them. */
  reservedIds?: Iterable<string>;
  /** Workspace ID → package name and repository path, for `discover.workspaces`. */
  workspaces?: ReadonlyMap<Id, { name: string; path: string }>;
}

/**
 * Plans the walkthroughs of a `discover` flow from a snapshot's entities: every static route (after
 * `stripPrefixes`, `include`, `exclude`, and `workspaces`; parameterized routes only when
 * `routeParams` fills every parameter), one step per distinct URL path, grouped by first segment
 * (`groupBy: "prefix"`) or into one walkthrough. Deterministic for a given route table.
 */
export function planDiscovery(entities: readonly RefEntity[], options: PlanDiscoveryOptions): DiscoverPlan {
  const { discover, flow } = options;
  const skipped: DiscoverSkip[] = [];
  const byPath = new Map<string, { route: DiscoveredRoute; layout: boolean }>();
  const routes = entities.filter((entity): entity is RouteEntity => entity.kind === "route").sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  for (const entity of routes) {
    if (discover.workspaces && discover.workspaces.length > 0) {
      const workspace = entity.workspace ? options.workspaces?.get(entity.workspace) : undefined;
      const names = [workspace?.name, workspace?.path, entity.workspace].filter((value): value is string => !!value);
      if (!discover.workspaces.some((pattern) => names.some((name) => name === pattern || routeMatches(name, pattern)))) continue;
    }
    let pattern = normalizePath(entity.path);
    for (const prefix of discover.stripPrefixes ?? []) {
      const clean = prefix.replace(/\/+$/, "");
      if (pattern === clean) pattern = "/";
      else if (pattern.startsWith(`${clean}/`)) pattern = pattern.slice(clean.length);
    }
    const missing: string[] = [];
    const path = normalizePath(
      pattern
        .split("/")
        .map((segment) => {
          const name = paramName(segment);
          if (name === undefined) return segment;
          const value = discover.routeParams?.[name];
          if (value === undefined) missing.push(name);
          return value === undefined ? segment : encodeURIComponent(value);
        })
        .join("/"),
    );
    if (missing.length > 0) {
      skipped.push({ route: pattern, reason: "parameterized", detail: `no routeParams value for ${missing.join(", ")}` });
      continue;
    }
    if (discover.include && discover.include.length > 0 && !discover.include.some((item) => routeMatches(path, item))) {
      skipped.push({ route: path, reason: "not-included" });
      continue;
    }
    const excludedBy = discover.exclude?.find((item) => routeMatches(path, item));
    if (excludedBy) {
      skipped.push({ route: path, reason: "excluded", detail: excludedBy });
      continue;
    }
    const route: DiscoveredRoute = { path, entity: entity.id, pattern, ...(entity.source?.path ? { file: entity.source.path } : {}) };
    const layout = entity.layout === true;
    const existing = byPath.get(path);
    // Several route files can serve one URL (a layout and its index route): keep the page, not the layout.
    if (!existing || (existing.layout && !layout)) {
      if (existing) skipped.push({ route: path, reason: "duplicate", detail: existing.route.entity });
      byPath.set(path, { route, layout });
    } else {
      skipped.push({ route: path, reason: "duplicate", detail: entity.id });
    }
  }

  const candidates = [...byPath.values()].map((item) => item.route).sort((a, b) => comparePaths(a.path, b.path));
  const reserved = new Set(options.reservedIds ?? []);
  const flows: DiscoveredFlowPlan[] = [];
  const used = new Set<string>();
  const claim = (wanted: string) => {
    let id = idSlug(wanted) || "screens";
    if (reserved.has(id) || used.has(id)) id = idSlug(`${flow.id}-${id}`);
    for (let n = 2; reserved.has(id) || used.has(id); n++) id = `${idSlug(`${flow.id}-${wanted}`)}-${n}`;
    used.add(id);
    return id;
  };
  const rest: DiscoveredRoute[] = [];
  const groups: Array<[string, DiscoveredRoute[]]> = [];
  if ((discover.groupBy ?? "prefix") === "prefix") {
    const bySegment = new Map<string, DiscoveredRoute[]>();
    for (const route of candidates) {
      const first = route.path.split("/").filter(Boolean)[0];
      if (first === undefined) rest.push(route);
      else bySegment.set(first, [...(bySegment.get(first) ?? []), route]);
    }
    for (const [segment, members] of bySegment) {
      if (members.length < 2) rest.push(...members);
      else groups.push([segment, members]);
    }
  } else {
    rest.push(...candidates);
  }
  // The walkthrough of routes that share no prefix is named after the config flow.
  if (rest.length > 0) reserved.add(flow.id);
  for (const [segment, members] of groups) {
    const title = humanizeSegment(decodeURIComponent(segment));
    const steps = members.map((route) => {
      const index = route.path === `/${segment}`;
      return stepFor(route, index ? "index" : route.path.slice(segment.length + 2), index ? title : humanizeSegment(decodeURIComponent(route.path.split("/").at(-1) ?? "")));
    });
    flows.push({ id: claim(segment), title, description: `Every ${title} screen in the app's route table under /${segment}, discovered and captured automatically by everdoc capture.`, steps: uniqueSteps(steps) });
  }
  if (rest.length > 0) {
    rest.sort((a, b) => comparePaths(a.path, b.path));
    flows.push({
      id: flow.id,
      title: flow.title,
      description: flow.description ?? "Every static screen in the app's route table, discovered and captured automatically by everdoc capture.",
      steps: uniqueSteps(rest.map((route) => stepFor(route, route.path === "/" ? "home" : route.path, route.path.split("/").filter(Boolean).map((segment) => humanizeSegment(decodeURIComponent(segment))).join(" / ") || "Home"))),
    });
  }
  // Generated walkthroughs keep the route table's order (by path); the catch-all comes last.
  return { flows, skipped: skipped.sort((a, b) => comparePaths(a.route, b.route) || (a.reason < b.reason ? -1 : a.reason > b.reason ? 1 : 0)) };
}

function stepFor(route: DiscoveredRoute, idSource: string, title: string): DiscoveredStepPlan {
  const caption = `The ${route.path} screen${route.pattern !== route.path ? ` (route ${route.pattern})` : ""}${route.file ? `, defined in ${route.file}` : ""}. Discovered from the route table and captured automatically.`;
  return { id: idSlug(idSource) || "index", title, caption, route };
}

/** Distinct step IDs within one walkthrough (`a-b` from `/a/b` and `/a-b` get `-2`). */
function uniqueSteps(steps: DiscoveredStepPlan[]): DiscoveredStepPlan[] {
  const seen = new Set<string>();
  return steps.map((step) => {
    let id = step.id;
    for (let n = 2; seen.has(id); n++) id = `${step.id}-${n}`;
    seen.add(id);
    return id === step.id ? step : { ...step, id };
  });
}

function normalizePath(path: string): string {
  const clean = `/${path.trim()}`.replace(/\/{2,}/g, "/");
  return clean.length > 1 ? clean.replace(/\/+$/, "") : clean;
}

/** Path order: parents before children, then alphabetical by segment. */
function comparePaths(a: string, b: string): number {
  const left = a.split("/");
  const right = b.split("/");
  for (let i = 0; i < Math.min(left.length, right.length); i++) {
    if (left[i] !== right[i]) return (left[i] as string) < (right[i] as string) ? -1 : 1;
  }
  return left.length - right.length;
}

/** What a browser saw after opening a discovered route. */
export interface ScreenProbe {
  /** Path that was requested. */
  requested: string;
  /** Final URL after redirects and client-side navigation. */
  finalUrl: string;
  /** HTTP status of the document response (undefined when the navigation produced none). */
  status?: number;
  /** `document.body.innerText`. */
  text: string;
  title?: string;
  /** Text of the first headings (`h1`, `h2`, `[role=heading]`). */
  headings?: string[];
}

export type ScreenVerdict = { ok: true } | { ok: false; reason: DiscoverSkipReason; detail?: string; message: string };

const NOT_FOUND = /\b404\b|\bnot found\b|page (?:does not|doesn't) exist|no route matche/i;
const ERROR_SCREEN = /something went wrong|unexpected (?:application )?error|application error|uncaught (?:error|exception)|error boundary|has crashed|failed to load (?:the )?(?:app|page)/i;

/**
 * Decides whether a visited route rendered a real screen. Skips HTTP errors, redirects (to a URL
 * matching `skipIfUrlMatches`, or to any other path), 404 screens (title or heading), error screens
 * (title, heading, or the text of a short page), and blank screens (less visible text than
 * `minTextLength`). The verdict's `message` explains the skip for the capture log.
 */
export function classifyScreen(probe: ScreenProbe, options: Pick<VisualDiscoverConfig, "minTextLength" | "skipIfUrlMatches"> = {}): ScreenVerdict {
  if (probe.status !== undefined && probe.status >= 400) return { ok: false, reason: "http-error", detail: String(probe.status), message: `HTTP ${probe.status}` };
  let final: URL | undefined;
  try {
    final = new URL(probe.finalUrl);
  } catch {
    final = undefined;
  }
  const finalPath = final ? normalizePath(decodeURIComponent(final.pathname)) : probe.finalUrl;
  const location = final ? `${finalPath}${final.search}` : probe.finalUrl;
  const matched = (options.skipIfUrlMatches ?? []).find((pattern) => urlPatternMatches(location, pattern));
  if (matched !== undefined) return { ok: false, reason: "url-match", detail: matched, message: `landed on ${location}, which matches skipIfUrlMatches "${matched}"` };
  if (finalPath !== normalizePath(decodeURIComponent(probe.requested))) return { ok: false, reason: "redirect", detail: stablePath(finalPath), message: `redirected to ${location}` };
  // Title and headings first: an error boundary or 404 page often has little text besides its heading.
  const labels = [probe.title ?? "", ...(probe.headings ?? [])].map((label) => label.trim()).filter(Boolean);
  const notFound = labels.find((label) => NOT_FOUND.test(label));
  if (notFound) return { ok: false, reason: "not-found", message: `404 screen ("${notFound.slice(0, 80)}")` };
  const text = probe.text.replace(/\s+/g, " ").trim();
  const error = labels.find((label) => ERROR_SCREEN.test(label)) ?? (text.length < 600 && ERROR_SCREEN.test(text) ? text.slice(0, 80) : undefined);
  if (error) return { ok: false, reason: "error-screen", message: `error screen ("${error.slice(0, 80)}")` };
  const min = options.minTextLength ?? DEFAULT_MIN_TEXT_LENGTH;
  if (text.length < min) return { ok: false, reason: "blank", message: `blank screen (${text.length} characters of visible text, minimum ${min})` };
  return { ok: true };
}

/** A redirect target with generated IDs masked (`/draft/903ac6c3-…` → `/draft/:id`), so `discovered.json` stays stable across runs. */
export function stablePath(path: string): string {
  return path
    .split("/")
    .map((segment) => (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(segment) || /^(?=.*\d)[0-9a-f]{12,}$/i.test(segment) || /^\d+$/.test(segment) || (/^[A-Za-z0-9_-]{20,}$/.test(segment) && /\d/.test(segment)) ? ":id" : segment))
    .join("/");
}

function urlPatternMatches(location: string, pattern: string): boolean {
  try {
    return new RegExp(pattern).test(location);
  } catch {
    return location.includes(pattern);
  }
}

/** `discovered.json`: the walkthroughs a `discover` flow produced, read by `everdoc extract`. */
export interface DiscoveredManifest {
  version: 1;
  /** ID of the config flow that discovered these walkthroughs. */
  flow: string;
  /** Snapshot the route table came from. */
  source: { channel: string; commit: string; ref?: string };
  flows: Array<{
    id: string;
    title: string;
    description?: string;
    steps: Array<{ id: string; title: string; caption?: string; route: string; linkedEntity?: Id; themes: VisualTheme[] }>;
  }>;
  /** Routes without a screenshot, and why. */
  skipped: DiscoverSkip[];
}

/** `discovered.json` in `dir`, or undefined when there is none (or it is not a version 1 manifest). */
export function readDiscoveredManifest(dir: string): DiscoveredManifest | undefined {
  const file = join(dir, DISCOVERED_MANIFEST);
  if (!existsSync(file)) return undefined;
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as DiscoveredManifest;
    return parsed && parsed.version === 1 && Array.isArray(parsed.flows) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** Stable JSON for `discovered.json` (no timestamps, so an unchanged app leaves no diff). */
export function stringifyDiscoveredManifest(manifest: DiscoveredManifest): string {
  return `${JSON.stringify(manifest, null, 2)}\n`;
}
