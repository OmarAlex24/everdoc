import { normalizeFeatureStem } from "./stems.js";
import { remoteWebUrl } from "@everdoc/ir";
import { checkExtractor, type Extractor } from "./extractor.js";

/** Repository to analyze: a remote to fetch, a local clone to read, or both. */
export interface RepoConfig {
  /**
   * Git remote: an HTTPS URL (`https://github.com/acme/app`), an SSH remote
   * (`git@github.com:org/repo.git`, `ssh://git@host/org/repo.git`), or GitHub `owner/repo` shorthand.
   */
  url?: string;
  /**
   * Local clone to read instead of fetching (`"."` = the repository holding the config). Relative
   * paths resolve against the config file. Refs and blobs are read; the clone is never modified.
   */
  local?: string;
  /** Browsable HTTPS URL for permalinks (GitHub Enterprise, self-hosted GitLab). Derived from `url` by default. */
  webUrl?: string;
  /**
   * Environment variable holding an access token for a private HTTPS remote. Sent as an
   * `Authorization` header for that host only, never written to disk or logs. Without it,
   * `EVERDOC_GIT_TOKEN`, `GITHUB_TOKEN` (GitHub hosts), or `GITLAB_TOKEN` (GitLab hosts) is
   * used when an anonymous fetch is refused.
   */
  tokenEnv?: string;
  /** Display name. Defaults to `owner/repo` derived from the URL (or the clone's directory name). */
  name?: string;
}

/** What may be published from a private repository. Every setting is off by default. */
export interface PrivacyConfig {
  /** Omit external repo source permalinks from site, llms.txt, and snapshots. */
  stripSourceLinks?: boolean;
  /**
   * Redact env var default values. `true` redacts all; `"secrets"` redacts likely secrets
   * (KEY|SECRET|TOKEN|PASSWORD|PASS|PRIVATE|CREDENTIAL|DSN|WEBHOOK|AUTH, or vars read as secrets);
   * string[] matches custom regexes against the variable name.
   */
  redactEnvDefaults?: boolean | "secrets" | string[];
  /** Emit noindex meta tags and Disallow-all robots.txt in dist/. */
  noindex?: boolean;
}

/** Generated site settings. */
export interface SiteConfig {
  title?: string;
  description?: string;
  /** Public URL the site is served from, used for canonical links and `llms.txt`. */
  baseUrl?: string;
  /** Output directory, relative to the config file. Defaults to `dist`. */
  outDir?: string;
  /**
   * Header logo and favicon: an `.svg`, `.png`, `.webp`, or `.jpg` file (relative to the config
   * file) or an http(s) URL. Defaults to the Everdoc mark.
   */
  logo?: string;
  /**
   * Social preview image (`og:image`), 1200×630 recommended: a `.png`, `.jpg`, or `.webp` file
   * (relative to the config file) or an http(s) URL. Defaults to a card generated at build time.
   */
  ogImage?: string;
  /** Privacy-friendly page analytics: deferred, non-blocking script tags in every page's `<head>`. Off by default. */
  analytics?: AnalyticsConfig;
  /**
   * "Built with Everdoc" links in the sidebar and page footer (to everdoc.dev and the Everdoc
   * repository). Default `true`; `false` keeps only the provenance line and commit metadata.
   */
  poweredBy?: boolean;
}

/** Page analytics providers; each configured one adds its script tag (none are added by default). */
export interface AnalyticsConfig {
  /** Cloudflare Web Analytics: the site token from the dashboard. */
  cloudflare?: { token: string };
  /** Plausible: the site's domain; `src` for a self-hosted or proxied script (default `https://plausible.io/js/script.js`). */
  plausible?: { domain: string; src?: string };
  /** Umami: the website ID and the tracker script URL (cloud or self-hosted). */
  umami?: { websiteId: string; src: string };
  /** PostHog: the project API key; `host` is the ingestion host (default `https://us.i.posthog.com`). */
  posthog?: { key: string; host?: string };
}

interface ChannelCommon {
  label?: string;
  description?: string;
}

/** Track the newest tag matching a pattern (string patterns are compiled as RegExp). */
export interface TagChannel extends ChannelCommon {
  tag: RegExp | string;
  branch?: never;
  ref?: never;
}

/** Track the head of a branch. */
export interface BranchChannel extends ChannelCommon {
  branch: string;
  tag?: never;
  ref?: never;
}

/** Pin an exact ref (tag, branch, or commit SHA). */
export interface RefChannel extends ChannelCommon {
  ref: string;
  tag?: never;
  branch?: never;
}

/** A release channel: exactly one of `tag`, `branch`, or `ref`. */
export type ChannelConfig = TagChannel | BranchChannel | RefChannel;

/** Produce a structural diff (and release notes) from `base` to `head`. */
export interface CompareConfig {
  base: string;
  head: string;
  title?: string;
}

export interface DocsConfig {
  /** Globs of hand-written docs to index and check for drift. Defaults to Markdown files. */
  include?: string[];
  exclude?: string[];
  /** Report drift between docs and code. Defaults to `true`. */
  drift?: boolean;
}

/** Cluster workspaces/modules into a named group in the architecture map. */
export interface GroupConfig {
  label?: string;
  /** Globs matched against workspace names and repository-relative paths. */
  match: string[];
}

export interface SubsystemsConfig {
  /** Derive subsystems from conventional-commit scopes or from workspaces. */
  from: "commit-scope" | "workspace";
  /** Map raw scope/workspace names to canonical subsystem names. */
  alias?: Record<string, string>;
}

/** Vertical feature clustering controls. */
export interface FeaturesConfig {
  /** Feature slugs/stems to omit from the generated feature index. */
  exclude?: string[];
  /** Merge a raw stem into a canonical feature stem (`{ singular: "plural" }`). */
  alias?: Record<string, string>;
}

export interface FlowsConfig {
  /** Entity IDs or trigger names that are always rendered as key flows. */
  pin?: string[];
  /** Maximum number of discovered key flows (pinned flows are always kept). Defaults to 12. */
  maxKeyFlows?: number;
}

export interface ExtractorsConfig {
  /** Built-in extractors to run even if they are off by default. */
  enable?: string[];
  /** Built-in extractors to skip. */
  disable?: string[];
  /** Project-specific extractor plugins. */
  custom?: Extractor[];
}

export const LLM_PROVIDERS = ["anthropic", "openai", "gemini"] as const;
export type LlmProvider = (typeof LLM_PROVIDERS)[number];

export interface LlmConfig {
  /**
   * `off` (default): fully deterministic, no model calls.
   * `surgical`: optional, content-hash-cached prose summaries (overview, workspaces, key flows,
   * compare TL;DRs) in a `summaries.json` overlay; structure is never LLM-derived.
   */
  mode: "off" | "surgical";
  /** Default: the first provider whose API key variable is set (anthropic, openai, gemini). */
  provider?: LlmProvider;
  /** Model ID; defaults to a small, inexpensive model of the provider. */
  model?: string;
  /** API base URL: an OpenAI-compatible endpoint for `provider: "openai"` (e.g. a local server), or a proxy for the others. */
  baseUrl?: string;
  /** Environment variable holding the API key (default `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, or `GEMINI_API_KEY`). */
  apiKeyEnv?: string;
  budget?: {
    /** Hard cap on input + output tokens per run (default 150 000); cached summaries cost nothing. */
    maxTokensPerRun?: number;
  };
}

export type VisualThemeName = "dark" | "light";

/** A browser action run before a capture step's screenshot. */
export type VisualCaptureAction =
  | { type: "click"; selector: string }
  | { type: "fill"; selector: string; value: string }
  | { type: "press"; key: string }
  | { type: "wait"; ms?: number; selector?: string };

export interface VisualCaptureStep {
  id: string;
  title: string;
  caption?: string;
  /** Absolute URL to open; defaults to `readyUrl` + `route`, else the current page. */
  url?: string;
  /**
   * App route to open (joined to the origin of `readyUrl`) and to show on the step. A route pattern
   * (`/users/:id`, `/posts/$slug`, `/docs/[slug]`) only labels the step: reach that screen with `actions`.
   */
  route?: string;
  /** Reference entity the step exercises: an entity ID, a unique entity name (`GET /api/users/:id`), or a UI route path. */
  linkedEntity?: string;
  actions?: VisualCaptureAction[];
  /** Screenshot only this element. */
  selector?: string;
  fullPage?: boolean;
}

/** Mode A: capture live screens with Playwright (`everdoc capture`). */
export interface VisualCaptureConfig {
  /** Shell command that starts the app (terminated when the capture ends). */
  startCommand?: string;
  /** URL polled until it answers; also the default page. */
  readyUrl: string;
  /** Default 60 000. */
  readyTimeoutMs?: number;
  /** Default 1280×800. */
  viewport?: { width: number; height: number };
  /** Color schemes to capture (`prefers-color-scheme`). Default `["light"]`. */
  themes?: VisualThemeName[];
  /**
   * Directory, relative to the config file, that `everdoc capture` writes this flow's screenshots to
   * (`<step>.<theme>.png`) and builds read them from. Commit it to publish captures from CI without
   * a browser; screenshots may be recompressed in place as `.webp` or `.jpg`. Default: the work
   * directory (`.everdoc/captures`), which only builds on the capturing machine see.
   */
  dir?: string;
  steps: VisualCaptureStep[];
}

/** Mode B: a pre-captured screenshot, relative to the config file (or a path in the repository). */
export interface VisualStaticStep {
  id: string;
  title: string;
  caption?: string;
  /** App route shown in the step, e.g. `/settings`. */
  route?: string;
  /** Reference entity the step exercises: an entity ID, a unique entity name, or a UI route path. */
  linkedEntity?: string;
  image: string | { dark?: string; light?: string };
}

/**
 * Mode C: discover the screens from the app's extracted UI routes (`route` entities) and capture
 * every static one, with no step list. `everdoc capture` normalizes each route path, skips
 * parameterized routes (unless `routeParams` fills them), groups the rest, visits each in every
 * theme, skips blank, 404, error, and redirected screens (logging why), and writes the screenshots
 * plus a `discovered.json` manifest that `everdoc extract` and `everdoc build` turn into walkthroughs.
 */
export interface VisualDiscoverConfig {
  from: "routes";
  /** Keep only routes matching one of these patterns (default: every route). Same syntax as `exclude`. */
  include?: string[];
  /**
   * Skip routes matching any pattern: an exact path, a path prefix (`/pair` also skips `/pair/...`),
   * or a glob (`/settings/*`, `/admin/**`). Parameterized routes (`$id`, `:id`, `[id]`, `*`) are
   * skipped automatically unless every parameter is filled by `routeParams`.
   */
  exclude?: string[];
  /** Only routes of these workspaces (package names, or repository paths such as `apps/web`); default: every workspace. */
  workspaces?: string[];
  /** Strip these leading segments from route paths before building URLs (e.g. `["/_chat"]`). */
  stripPrefixes?: string[];
  /**
   * `prefix` (default): one walkthrough per first path segment shared by two or more routes
   * (`/settings/*` → "Settings"), the remaining routes in one walkthrough named after this flow.
   * `single`: every route in one walkthrough.
   */
  groupBy?: "prefix" | "single";
  /** Values for route parameters by name (`{ projectKey: "demo" }` fills `/projects/$projectKey`). */
  routeParams?: Record<string, string>;
  /** Minimum visible text length for a screen to count as rendered (default 40); emptier screens are skipped as blank. */
  minTextLength?: number;
  /** Regular expressions (or substrings) matched against the final URL path and query: a screen that lands on a match is skipped (auth, error, or upsell redirects). */
  skipIfUrlMatches?: string[];
  /** Run once per theme before the routes are visited, e.g. to sign in: open `url`, then run `actions`. */
  setup?: { url?: string; actions?: VisualCaptureAction[] };
  /** Milliseconds to let each screen settle after it loads, before it is checked and captured. Default 800. */
  settleMs?: number;
  /** Shell command that starts the app (terminated when the capture ends). */
  startCommand?: string;
  /** URL polled until it answers; route paths are joined to its origin. */
  readyUrl: string;
  /** Default 60 000. */
  readyTimeoutMs?: number;
  /** Default 1280×800. */
  viewport?: { width: number; height: number };
  /** Color schemes to capture (`prefers-color-scheme`). Default `["light"]`. */
  themes?: VisualThemeName[];
  /**
   * Directory, relative to the config file, for the screenshots (`<walkthrough>/<step>.<theme>.png`)
   * and `discovered.json`. Commit it to publish from CI without a browser. Default: the work directory.
   */
  dir?: string;
}

/** A screenshot walkthrough of a user-facing flow, rendered as a storyboard on the site. */
export interface VisualFlowConfig {
  id: string;
  /** Title of the walkthrough; for `discover`, of the walkthrough holding routes that share no prefix. */
  title: string;
  description?: string;
  capture?: VisualCaptureConfig;
  steps?: VisualStaticStep[];
  discover?: VisualDiscoverConfig;
}

/** Finding synthesis controls. */
export interface FindingsConfig {
  /** Suppressions requiring an audit reason. `check` is exact or `*`; `path` is an exact path or glob. */
  ignore?: Array<{ check: string; path?: string; reason: string }>;
}

/** The `everdoc.config.ts` schema. */
export interface EverdocConfig {
  /**
   * The repository: `"owner/repo"` (GitHub), a remote URL (HTTPS or SSH), a local path (`"."` for
   * the repository holding this config; relative paths start with `.` or `/`), or a {@link RepoConfig}.
   */
  repo: string | RepoConfig;
  site?: SiteConfig;
  /** Named channels, e.g. `{ stable: { tag: /^v\d+\.\d+\.\d+$/ }, nightly: { branch: "main" } }`. */
  channels?: Record<string, ChannelConfig>;
  compare?: CompareConfig[];
  /** Globs of files to analyze. Defaults to everything tracked by git. */
  include?: string[];
  exclude?: string[];
  docs?: DocsConfig;
  /** Group name → globs (shorthand) or a full {@link GroupConfig}. */
  groups?: Record<string, string[] | GroupConfig>;
  subsystems?: SubsystemsConfig;
  flows?: FlowsConfig;
  features?: FeaturesConfig;
  extractors?: ExtractorsConfig;
  llm?: LlmConfig;
  privacy?: PrivacyConfig;
  findings?: FindingsConfig;
  /** Screenshot walkthroughs (`everdoc capture` or pre-captured images). */
  visualFlows?: VisualFlowConfig[];
}

/** {@link RepoConfig} with defaults applied. */
export interface ResolvedRepoConfig {
  /**
   * Remote to fetch, without credentials. For a local clone it is the clone's `origin` remote once
   * the engine has read it (empty when there is none).
   */
  url: string;
  name: string;
  /** Browsable HTTPS URL, only when it differs from `url` (SSH remotes, overrides, local clones). */
  webUrl?: string;
  /** Local clone to read instead of fetching `url` (absolute once loaded by the engine). */
  local?: string;
  tokenEnv?: string;
}

/** {@link PrivacyConfig} with string patterns compiled. */
export interface ResolvedPrivacy {
  stripSourceLinks: boolean;
  redactEnvDefaults: false | "all" | "secrets" | RegExp[];
  noindex: boolean;
}

/** Variable names `redactEnvDefaults: "secrets"` treats as secrets. */
export const SECRET_ENV_NAME = /KEY|SECRET|TOKEN|PASSWORD|PASS|PRIVATE|CREDENTIAL|DSN|WEBHOOK|AUTH/i;

const SECRET_VALUE_NAME = /(SECRET|TOKEN|PASSWORD|PASSWD|PRIVATE|CREDENTIAL|API_?KEY|ACCESS_?KEY|AUTH|DSN|SIGNING|SESSION_KEY)/i;
/** OAuth client IDs (`OAUTH_CLIENT_ID`, `VITE_GOOGLE_CLIENT_ID`) are public identifiers, unlike client secrets. */
const PUBLIC_CLIENT_ID_NAME = /(?:^|_)CLIENT_ID$/i;

/** True when an env var name reads as a secret (extractors set `secret` on such `env-var` entities). */
export function looksSecret(name: string): boolean {
  return SECRET_VALUE_NAME.test(name) && !PUBLIC_CLIENT_ID_NAME.test(name);
}

/** True when the default value of env var `name` must be redacted under `privacy`. */
export function shouldRedactEnvDefault(privacy: ResolvedPrivacy | undefined, name: string, secret = false): boolean {
  const mode = privacy?.redactEnvDefaults ?? false;
  if (mode === false) return false;
  if (mode === "all") return true;
  if (mode === "secrets") return secret || SECRET_ENV_NAME.test(name);
  return mode.some((pattern) => pattern.test(name));
}

/** Browsable HTTPS URL of a resolved repository, or `undefined` when there is none. */
export function resolvedRepoWebUrl(repo: ResolvedRepoConfig): string | undefined {
  return repo.webUrl ?? remoteWebUrl(repo.url);
}

const GITHUB_SHORTHAND = /^[A-Za-z0-9_-][A-Za-z0-9_.-]*\/[A-Za-z0-9_.-]+$/;

/** True for a local path spec: `.`, `..`, or a path starting with `./`, `../`, `/`, `~`, or `file://`. */
function isLocalSpec(value: string): boolean {
  return /^(?:\.{1,2}(?:[\\/]|$)|[\\/~]|[A-Za-z]:[\\/]|file:\/\/)/.test(value);
}

export type ResolvedChannel =
  | { name: string; kind: "tag"; pattern: RegExp; label: string; description?: string }
  | { name: string; kind: "branch"; branch: string; label: string; description?: string }
  | { name: string; kind: "ref"; ref: string; label: string; description?: string };

/** A config with every default applied and every cross-reference checked. */
export interface ResolvedConfig {
  repo: ResolvedRepoConfig;
  /** `logo` and `ogImage` are absolute paths (or URLs) once loaded by the engine. */
  site: { title: string; description?: string; baseUrl?: string; outDir: string; logo?: string; ogImage?: string; analytics?: AnalyticsConfig; /** Present (`false`) only when the "Built with Everdoc" links are turned off. */ poweredBy?: false };
  /** Sorted by name. */
  channels: ResolvedChannel[];
  compare: Array<{ base: string; head: string; title: string }>;
  include: string[];
  exclude: string[];
  docs: { include: string[]; exclude: string[]; drift: boolean };
  /** Sorted by name. */
  groups: Array<{ name: string; label: string; match: string[] }>;
  subsystems: { from: "commit-scope" | "workspace"; alias: Record<string, string> };
  flows: { pin: string[]; maxKeyFlows: number };
  features: { exclude: string[]; alias: Record<string, string> };
  extractors: { enable: string[]; disable: string[]; custom: Extractor[] };
  llm: LlmConfig;
  /** Present only when the config has a `privacy` block. */
  privacy?: ResolvedPrivacy;
  /** Finding suppressions (empty by default), sorted deterministically. */
  findings: { ignore: Array<{ check: string; path?: string; reason: string }> };
  /** Validated visual flows, in config order (empty when none are configured). */
  visualFlows: VisualFlowConfig[];
  /** Absolute directory of the config file, set when loaded from disk; relative visual flow images resolve against it. */
  configDir?: string;
}

export const DEFAULT_EXCLUDE: readonly string[] = [
  "**/node_modules/**",
  "**/dist/**",
  "**/build/**",
  "**/.git/**",
  "**/coverage/**",
];
export const DEFAULT_DOCS_INCLUDE: readonly string[] = ["**/*.md", "**/*.mdx"];
export const DEFAULT_MAX_KEY_FLOWS = 12;

/**
 * Identity helper that gives `everdoc.config.ts` full type checking and
 * editor completion.
 */
export function defineConfig(config: EverdocConfig): EverdocConfig {
  return config;
}

export interface ConfigIssue {
  /** Dotted path in the config, e.g. `channels.stable.tag`. */
  path: string;
  message: string;
}

/** Thrown by {@link resolveConfig} with every problem found. */
export class ConfigError extends Error {
  readonly issues: ConfigIssue[];

  constructor(issues: ConfigIssue[]) {
    super(`Invalid Everdoc config:\n${issues.map((issue) => `  ${issue.path}: ${issue.message}`).join("\n")}`);
    this.name = "ConfigError";
    this.issues = issues;
  }
}

const CHANNEL_NAME = /^[a-z][a-z0-9-]*$/;
const LOGO_FILE = /\.(?:svg|png|webp|jpe?g)$/i;
const OG_IMAGE_FILE = /\.(?:png|webp|jpe?g)$/i;
const VISUAL_ID = /^[a-z0-9][a-z0-9-]*$/;
const VISUAL_IMAGE = /\.(?:png|webp|jpe?g)$/i;

/**
 * Validates a config and applies defaults. Collects every problem before
 * throwing a single {@link ConfigError}, so users fix their config in one pass.
 */
export function resolveConfig(config: EverdocConfig): ResolvedConfig {
  const issues: ConfigIssue[] = [];
  const issue = (path: string, message: string) => issues.push({ path, message });

  // repo
  const spec: RepoConfig = typeof config.repo === "string" ? (isLocalSpec(config.repo.trim()) ? { local: config.repo.trim() } : { url: config.repo }) : (config.repo ?? {});
  let repoUrl = "";
  let derivedName = "";
  let webUrl: string | undefined;
  if (spec.url !== undefined || spec.local === undefined) {
    const raw = typeof spec.url === "string" ? spec.url.trim() : "";
    if (GITHUB_SHORTHAND.test(raw)) {
      repoUrl = `https://github.com/${raw.replace(/\.git$/, "")}`;
      derivedName = raw.replace(/\.git$/, "");
    } else if (/^https?:\/\//i.test(raw) || !/^(?:[a-z][a-z0-9+.-]*:\/\/|[^@/:\s]+@[^:/\s]+:)/i.test(raw)) {
      repoUrl = raw.replace(/\/+$/, "").replace(/\.git$/, "");
      try {
        const url = new URL(repoUrl);
        if (url.protocol !== "https:" && url.protocol !== "http:") issue("repo.url", "must be an http(s) URL");
        if (url.username || url.password) {
          issue("repo.url", "must not embed credentials; set repo.tokenEnv to the name of an environment variable holding the token");
        }
        derivedName = url.pathname.replace(/^\/+/, "");
        if (derivedName === "") issue("repo.url", "must include the repository path");
      } catch {
        issue("repo.url", `must be a valid URL, received ${JSON.stringify(spec.url)}`);
      }
    } else {
      // SSH remote (`git@host:org/repo.git`, `ssh://git@host/org/repo.git`): fetched as is.
      repoUrl = raw.replace(/\/+$/, "");
      const web = remoteWebUrl(repoUrl);
      if (!web || !/^(?:ssh|git|git\+ssh|ssh\+git):\/\/|^[^@/:\s]+@[^:/\s]+:/i.test(repoUrl)) {
        issue("repo.url", "must be an http(s) URL");
      } else {
        webUrl = web;
        derivedName = new URL(web).pathname.replace(/^\/+/, "");
      }
    }
  }
  if (spec.local !== undefined && (typeof spec.local !== "string" || spec.local.trim() === "")) issue("repo.local", "must be a non-empty path");
  if (spec.webUrl !== undefined) {
    if (!/^https?:\/\/[^/]+\/.+/.test(spec.webUrl)) issue("repo.webUrl", "must be an http(s) URL with the repository path");
    else webUrl = spec.webUrl.trim().replace(/\/+$/, "").replace(/\.git$/, "");
  }
  if (spec.tokenEnv !== undefined && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(spec.tokenEnv)) issue("repo.tokenEnv", "must be an environment variable name");
  if (webUrl !== undefined && webUrl === repoUrl) webUrl = undefined;
  if (!derivedName && webUrl) derivedName = new URL(webUrl).pathname.replace(/^\/+/, "");

  // channels
  const channels: ResolvedChannel[] = [];
  for (const [name, channel] of Object.entries(config.channels ?? {}).sort(([a], [b]) => (a < b ? -1 : 1))) {
    const path = `channels.${name}`;
    if (!CHANNEL_NAME.test(name)) issue(path, "channel names must be lowercase kebab-case");
    const kinds = (["tag", "branch", "ref"] as const).filter((key) => channel[key] !== undefined);
    if (kinds.length !== 1) {
      issue(path, "must set exactly one of `tag`, `branch`, or `ref`");
      continue;
    }
    const common = { name, label: channel.label ?? name, ...(channel.description ? { description: channel.description } : {}) };
    if (channel.tag !== undefined) {
      let pattern: RegExp | undefined;
      try {
        pattern = channel.tag instanceof RegExp ? channel.tag : new RegExp(channel.tag);
      } catch (error) {
        issue(`${path}.tag`, `invalid regular expression: ${(error as Error).message}`);
      }
      if (pattern && (pattern.global || pattern.sticky)) issue(`${path}.tag`, "must not use the `g` or `y` flags");
      if (pattern) channels.push({ ...common, kind: "tag", pattern });
    } else if (channel.branch !== undefined) {
      if (channel.branch.trim() === "") issue(`${path}.branch`, "must not be empty");
      channels.push({ ...common, kind: "branch", branch: channel.branch });
    } else if (channel.ref !== undefined) {
      if (channel.ref.trim() === "") issue(`${path}.ref`, "must not be empty");
      channels.push({ ...common, kind: "ref", ref: channel.ref });
    }
  }
  const channelNames = new Set(Object.keys(config.channels ?? {}));

  // compare
  const compare = (config.compare ?? []).map((pair, index) => {
    const path = `compare[${index}]`;
    for (const side of ["base", "head"] as const) {
      if (!channelNames.has(pair[side])) issue(`${path}.${side}`, `unknown channel "${pair[side]}"`);
    }
    if (pair.base === pair.head) issue(path, "`base` and `head` must differ");
    return { base: pair.base, head: pair.head, title: pair.title ?? `${pair.base} → ${pair.head}` };
  });

  // groups
  const groups = Object.entries(config.groups ?? {})
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([name, group]) => {
      const spec: GroupConfig = Array.isArray(group) ? { match: group } : group;
      if (spec.match.length === 0) issue(`groups.${name}`, "must match at least one glob");
      return { name, label: spec.label ?? name, match: [...spec.match] };
    });

  // subsystems
  const subsystemsFrom = config.subsystems?.from ?? "workspace";
  if (subsystemsFrom !== "commit-scope" && subsystemsFrom !== "workspace") {
    issue("subsystems.from", 'must be "commit-scope" or "workspace"');
  }

  // flows
  const maxKeyFlows = config.flows?.maxKeyFlows ?? DEFAULT_MAX_KEY_FLOWS;
  if (!Number.isInteger(maxKeyFlows) || maxKeyFlows < 0) issue("flows.maxKeyFlows", "must be a non-negative integer");

  // features
  const rawExclude: unknown = config.features?.exclude;
  if (rawExclude !== undefined && !Array.isArray(rawExclude)) issue("features.exclude", "must be an array of feature stems or slugs");
  const featureExclude = [...new Set((Array.isArray(rawExclude) ? rawExclude : []).map((value) => (typeof value === "string" ? normalizeFeatureStem(value) : value)))].filter((value): value is string => typeof value === "string" && value !== "");
  for (const [index, value] of (Array.isArray(rawExclude) ? rawExclude : []).entries()) if (typeof value !== "string" || value.trim() === "") issue(`features.exclude[${index}]`, "must be a non-empty feature stem or slug");
  const featureAlias: Record<string, string> = {};
  for (const [from, to] of Object.entries(config.features?.alias ?? {}).sort(([a], [b]) => (a < b ? -1 : 1))) {
    if (from.trim() === "") issue("features.alias", "alias keys must be non-empty feature stems");
    if (typeof to !== "string" || to.trim() === "") issue(`features.alias.${from}`, "must map to a non-empty canonical feature stem");
    else featureAlias[from] = to;
  }


  // extractors
  const enable = [...(config.extractors?.enable ?? [])];
  const disable = [...(config.extractors?.disable ?? [])];
  for (const name of enable.filter((name) => disable.includes(name))) {
    issue("extractors", `"${name}" is both enabled and disabled`);
  }
  const custom = config.extractors?.custom ?? [];
  const customNames = new Set<string>();
  custom.forEach((extractor, index) => {
    for (const problem of checkExtractor(extractor)) issue(`extractors.custom[${index}]`, problem);
    if (customNames.has(extractor.name)) issue(`extractors.custom[${index}]`, `duplicate extractor name "${extractor.name}"`);
    customNames.add(extractor.name);
  });

  // llm
  const llm: LlmConfig = config.llm ?? { mode: "off" };
  if (llm.mode !== "off" && llm.mode !== "surgical") issue("llm.mode", 'must be "off" or "surgical"');
  if (llm.provider !== undefined && !LLM_PROVIDERS.includes(llm.provider)) issue("llm.provider", `must be one of ${LLM_PROVIDERS.map((name) => `"${name}"`).join(", ")}`);
  if (llm.baseUrl !== undefined && !/^https?:\/\//.test(llm.baseUrl)) issue("llm.baseUrl", "must be an http(s) URL");
  const maxTokens = llm.budget?.maxTokensPerRun;
  if (maxTokens !== undefined && (!Number.isFinite(maxTokens) || maxTokens < 0)) issue("llm.budget.maxTokensPerRun", "must be a non-negative number");

  // privacy
  let privacy: ResolvedPrivacy | undefined;
  if (config.privacy !== undefined) {
    const redact = config.privacy.redactEnvDefaults ?? false;
    let redactEnvDefaults: ResolvedPrivacy["redactEnvDefaults"] = false;
    if (redact === true) redactEnvDefaults = "all";
    else if (redact === "secrets") redactEnvDefaults = "secrets";
    else if (Array.isArray(redact)) {
      redactEnvDefaults = [];
      redact.forEach((source, index) => {
        try {
          (redactEnvDefaults as RegExp[]).push(new RegExp(source, "i"));
        } catch (error) {
          issue(`privacy.redactEnvDefaults[${index}]`, `invalid regular expression: ${(error as Error).message}`);
        }
      });
    } else if (redact !== false) issue("privacy.redactEnvDefaults", 'must be true, false, "secrets", or an array of regular expressions');
    privacy = { stripSourceLinks: config.privacy.stripSourceLinks === true, redactEnvDefaults, noindex: config.privacy.noindex === true };
  }

  // findings
  const findingIgnores = (config.findings?.ignore ?? []).map((rule, index) => {
    const path = `findings.ignore[${index}]`;
    if (typeof rule.check !== "string" || rule.check.trim() === "") issue(`${path}.check`, "must be a non-empty finding check id");
    if (typeof rule.reason !== "string" || rule.reason.trim() === "") issue(`${path}.reason`, "must explain why the finding is suppressed");
    if (rule.path !== undefined && (typeof rule.path !== "string" || rule.path.trim() === "")) issue(`${path}.path`, "must be a non-empty repository-relative path or glob");
    return { check: rule.check, ...(rule.path !== undefined ? { path: rule.path } : {}), reason: rule.reason };
  });

  // visualFlows
  const visualFlows = config.visualFlows ?? [];
  const flowIds = new Set<string>();
  visualFlows.forEach((flow, index) => {
    const path = `visualFlows[${index}]`;
    if (typeof flow.id !== "string" || !VISUAL_ID.test(flow.id)) issue(`${path}.id`, "must be lowercase kebab-case");
    else if (flowIds.has(flow.id)) issue(`${path}.id`, `duplicate visual flow "${flow.id}"`);
    flowIds.add(flow.id);
    if (typeof flow.title !== "string" || flow.title.trim() === "") issue(`${path}.title`, "must not be empty");
    if ([flow.capture, flow.steps, flow.discover].filter((mode) => mode !== undefined).length !== 1) issue(path, "must set exactly one of `capture`, `steps`, or `discover`");
    const stepIds = new Set<string>();
    const checkStep = (step: { id: string; title: string }, stepPath: string) => {
      if (typeof step.id !== "string" || !VISUAL_ID.test(step.id)) issue(`${stepPath}.id`, "must be lowercase kebab-case");
      else if (stepIds.has(step.id)) issue(`${stepPath}.id`, `duplicate step "${step.id}"`);
      stepIds.add(step.id);
      if (typeof step.title !== "string" || step.title.trim() === "") issue(`${stepPath}.title`, "must not be empty");
    };
    if (flow.capture) {
      const capture = flow.capture;
      checkRunner(capture, `${path}.capture`, issue);
      if (!Array.isArray(capture.steps) || capture.steps.length === 0) issue(`${path}.capture.steps`, "must list at least one step");
      (capture.steps ?? []).forEach((step, stepIndex) => {
        const stepPath = `${path}.capture.steps[${stepIndex}]`;
        checkStep(step, stepPath);
        if (step.url !== undefined && !/^https?:\/\//.test(step.url)) issue(`${stepPath}.url`, "must be an http(s) URL");
        checkActions(step.actions, `${stepPath}.actions`, issue);
      });
    } else if (flow.discover) {
      checkDiscover(flow.discover, `${path}.discover`, issue);
    } else if (flow.steps) {
      if (flow.steps.length === 0) issue(`${path}.steps`, "must list at least one step");
      flow.steps.forEach((step, stepIndex) => {
        const stepPath = `${path}.steps[${stepIndex}]`;
        checkStep(step, stepPath);
        const images = typeof step.image === "string" ? [step.image] : [step.image?.light, step.image?.dark].filter((image): image is string => image !== undefined);
        if (images.length === 0) issue(`${stepPath}.image`, "must be a path or { light, dark } paths");
        for (const image of images) if (!VISUAL_IMAGE.test(image)) issue(`${stepPath}.image`, `"${image}" must be a .png, .webp, .jpg, or .jpeg file`);
      });
    }
  });

  // site
  if (config.site?.baseUrl !== undefined && !/^https?:\/\/[^/]+/.test(config.site.baseUrl)) issue("site.baseUrl", "must be an http(s) URL");
  for (const [key, pattern, formats] of [["logo", LOGO_FILE, ".svg, .png, .webp, or .jpg"], ["ogImage", OG_IMAGE_FILE, ".png, .webp, or .jpg"]] as const) {
    const value = config.site?.[key];
    if (value === undefined) continue;
    if (typeof value !== "string" || value.trim() === "") issue(`site.${key}`, "must be a file path or an http(s) URL");
    else if (!/^https?:\/\//i.test(value.trim()) && !pattern.test(value.trim())) issue(`site.${key}`, `"${value}" must be a ${formats} file or an http(s) URL`);
  }

  if (config.site?.analytics !== undefined) checkAnalytics(config.site.analytics, "site.analytics", issue);
  if (config.site?.poweredBy !== undefined && typeof config.site.poweredBy !== "boolean") issue("site.poweredBy", "must be true or false");

  if (issues.length > 0) throw new ConfigError(issues);

  const name = spec.name ?? derivedName;
  return {
    repo: {
      url: repoUrl,
      name,
      ...(webUrl !== undefined ? { webUrl } : {}),
      ...(spec.local !== undefined ? { local: spec.local.trim() } : {}),
      ...(spec.tokenEnv !== undefined ? { tokenEnv: spec.tokenEnv } : {}),
    },
    site: {
      title: config.site?.title ?? name,
      ...(config.site?.description ? { description: config.site.description } : {}),
      ...(config.site?.baseUrl ? { baseUrl: config.site.baseUrl.replace(/\/+$/, "") } : {}),
      outDir: config.site?.outDir ?? "dist",
      ...(config.site?.logo ? { logo: config.site.logo.trim() } : {}),
      ...(config.site?.ogImage ? { ogImage: config.site.ogImage.trim() } : {}),
      ...(config.site?.analytics && Object.keys(config.site.analytics).length > 0 ? { analytics: config.site.analytics } : {}),
      ...(config.site?.poweredBy === false ? { poweredBy: false as const } : {}),
    },
    channels,
    compare,
    include: [...(config.include ?? ["**/*"])],
    exclude: [...new Set([...DEFAULT_EXCLUDE, ...(config.exclude ?? [])])],
    docs: {
      include: [...(config.docs?.include ?? DEFAULT_DOCS_INCLUDE)],
      exclude: [...(config.docs?.exclude ?? [])],
      drift: config.docs?.drift ?? true,
    },
    groups,
    subsystems: { from: subsystemsFrom, alias: { ...config.subsystems?.alias } },
    flows: { pin: [...(config.flows?.pin ?? [])], maxKeyFlows },
    features: { exclude: featureExclude, alias: featureAlias },
    extractors: { enable, disable, custom: [...custom] },
    llm,
    ...(privacy ? { privacy } : {}),
    findings: { ignore: findingIgnores.sort((a, b) => (a.check < b.check ? -1 : a.check > b.check ? 1 : (a.path ?? "") < (b.path ?? "") ? -1 : (a.path ?? "") > (b.path ?? "") ? 1 : a.reason < b.reason ? -1 : a.reason > b.reason ? 1 : 0)) },
    visualFlows,
  };
}

type IssueFn = (path: string, message: string) => void;
const HTTP_URL = /^https?:\/\/[^/\s]+/;

/** Fields shared by `capture` and `discover`: how the app is started, reached, and shot. */
function checkRunner(runner: Pick<VisualCaptureConfig, "readyUrl" | "readyTimeoutMs" | "viewport" | "themes" | "dir">, path: string, issue: IssueFn): void {
  if (!/^https?:\/\//.test(runner.readyUrl ?? "")) issue(`${path}.readyUrl`, "must be an http(s) URL");
  if (runner.readyTimeoutMs !== undefined && (!Number.isInteger(runner.readyTimeoutMs) || runner.readyTimeoutMs <= 0)) issue(`${path}.readyTimeoutMs`, "must be a positive integer");
  if (runner.viewport && !(Number.isInteger(runner.viewport.width) && Number.isInteger(runner.viewport.height) && runner.viewport.width > 0 && runner.viewport.height > 0)) issue(`${path}.viewport`, "width and height must be positive integers");
  for (const theme of runner.themes ?? []) if (theme !== "dark" && theme !== "light") issue(`${path}.themes`, `unknown theme "${String(theme)}" (use "dark" or "light")`);
  if (runner.dir !== undefined && (typeof runner.dir !== "string" || runner.dir.trim() === "" || /^(?:[A-Za-z]:)?[\\/]/.test(runner.dir))) issue(`${path}.dir`, "must be a directory relative to the config file");
}

function checkActions(actions: readonly VisualCaptureAction[] | undefined, path: string, issue: IssueFn): void {
  (actions ?? []).forEach((action, index) => {
    const actionPath = `${path}[${index}]`;
    if (action.type === "click" || action.type === "fill") {
      if (typeof action.selector !== "string" || action.selector === "") issue(`${actionPath}.selector`, "must not be empty");
    } else if (action.type === "press") {
      if (typeof action.key !== "string" || action.key === "") issue(`${actionPath}.key`, "must not be empty");
    } else if (action.type !== "wait") {
      issue(`${actionPath}.type`, 'must be "click", "fill", "press", or "wait"');
    }
  });
}

function checkStrings(value: unknown, path: string, issue: IssueFn): void {
  if (value === undefined) return;
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string" || item.trim() === "")) issue(path, "must be an array of non-empty strings");
}

function checkDiscover(discover: VisualDiscoverConfig, path: string, issue: IssueFn): void {
  if (discover.from !== "routes") issue(`${path}.from`, 'must be "routes"');
  checkRunner(discover, path, issue);
  for (const key of ["include", "exclude", "workspaces", "stripPrefixes", "skipIfUrlMatches"] as const) checkStrings(discover[key], `${path}.${key}`, issue);
  for (const prefix of discover.stripPrefixes ?? []) if (typeof prefix === "string" && !prefix.startsWith("/")) issue(`${path}.stripPrefixes`, `"${prefix}" must start with "/"`);
  for (const pattern of discover.skipIfUrlMatches ?? []) {
    try {
      new RegExp(pattern);
    } catch (error) {
      issue(`${path}.skipIfUrlMatches`, `invalid regular expression "${pattern}": ${(error as Error).message}`);
    }
  }
  if (discover.groupBy !== undefined && discover.groupBy !== "prefix" && discover.groupBy !== "single") issue(`${path}.groupBy`, 'must be "prefix" or "single"');
  if (discover.routeParams !== undefined) {
    if (typeof discover.routeParams !== "object" || discover.routeParams === null || Array.isArray(discover.routeParams)) issue(`${path}.routeParams`, "must map parameter names to values");
    else for (const [name, value] of Object.entries(discover.routeParams)) if (typeof value !== "string" || value === "" || value.includes("/")) issue(`${path}.routeParams.${name}`, "must be a non-empty path segment");
  }
  for (const key of ["minTextLength", "settleMs"] as const) {
    const value = discover[key];
    if (value !== undefined && (!Number.isInteger(value) || value < 0)) issue(`${path}.${key}`, "must be a non-negative integer");
  }
  if (discover.setup !== undefined) {
    if (discover.setup.url !== undefined && !/^https?:\/\//.test(discover.setup.url)) issue(`${path}.setup.url`, "must be an http(s) URL");
    checkActions(discover.setup.actions, `${path}.setup.actions`, issue);
  }
}

function checkAnalytics(analytics: AnalyticsConfig, path: string, issue: IssueFn): void {
  if (typeof analytics !== "object" || analytics === null || Array.isArray(analytics)) {
    issue(path, "must be an object");
    return;
  }
  const text = (value: unknown, at: string) => {
    if (typeof value !== "string" || value.trim() === "" || /[\s"'<>`]/.test(value)) issue(at, "must be a non-empty string without spaces, quotes, or angle brackets");
  };
  const url = (value: unknown, at: string) => {
    if (typeof value !== "string" || !HTTP_URL.test(value) || /[\s"'<>`]/.test(value)) issue(at, "must be an http(s) URL");
  };
  for (const key of Object.keys(analytics)) if (!["cloudflare", "plausible", "umami", "posthog"].includes(key)) issue(`${path}.${key}`, 'unknown provider (use "cloudflare", "plausible", "umami", or "posthog")');
  if (analytics.cloudflare !== undefined) text(analytics.cloudflare?.token, `${path}.cloudflare.token`);
  if (analytics.plausible !== undefined) {
    text(analytics.plausible?.domain, `${path}.plausible.domain`);
    if (analytics.plausible?.src !== undefined) url(analytics.plausible.src, `${path}.plausible.src`);
  }
  if (analytics.umami !== undefined) {
    text(analytics.umami?.websiteId, `${path}.umami.websiteId`);
    url(analytics.umami?.src, `${path}.umami.src`);
  }
  if (analytics.posthog !== undefined) {
    text(analytics.posthog?.key, `${path}.posthog.key`);
    if (analytics.posthog?.host !== undefined) url(analytics.posthog.host, `${path}.posthog.host`);
  }
}
