import { checkExtractor, type Extractor } from "./extractor.js";

/** Repository to analyze. */
export interface RepoConfig {
  /** HTTPS URL of the repository, e.g. `https://github.com/pingdotgg/t3code`. */
  url: string;
  /** Display name. Defaults to `owner/repo` derived from `url`. */
  name?: string;
}

/** Generated site settings. */
export interface SiteConfig {
  title?: string;
  description?: string;
  /** Public URL the site is served from, used for canonical links and `llms.txt`. */
  baseUrl?: string;
  /** Output directory, relative to the config file. Defaults to `dist`. */
  outDir?: string;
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

/** The `groundtruth.config.ts` schema. */
export interface GroundtruthConfig {
  repo: RepoConfig;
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
  extractors?: ExtractorsConfig;
  llm?: LlmConfig;
}

export type ResolvedChannel =
  | { name: string; kind: "tag"; pattern: RegExp; label: string; description?: string }
  | { name: string; kind: "branch"; branch: string; label: string; description?: string }
  | { name: string; kind: "ref"; ref: string; label: string; description?: string };

/** A config with every default applied and every cross-reference checked. */
export interface ResolvedConfig {
  repo: Required<RepoConfig>;
  site: { title: string; description?: string; baseUrl?: string; outDir: string };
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
  extractors: { enable: string[]; disable: string[]; custom: Extractor[] };
  llm: LlmConfig;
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
 * Identity helper that gives `groundtruth.config.ts` full type checking and
 * editor completion.
 */
export function defineConfig(config: GroundtruthConfig): GroundtruthConfig {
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
    super(`Invalid Groundtruth config:\n${issues.map((issue) => `  ${issue.path}: ${issue.message}`).join("\n")}`);
    this.name = "ConfigError";
    this.issues = issues;
  }
}

const CHANNEL_NAME = /^[a-z][a-z0-9-]*$/;

/**
 * Validates a config and applies defaults. Collects every problem before
 * throwing a single {@link ConfigError}, so users fix their config in one pass.
 */
export function resolveConfig(config: GroundtruthConfig): ResolvedConfig {
  const issues: ConfigIssue[] = [];
  const issue = (path: string, message: string) => issues.push({ path, message });

  // repo
  const repoUrl = typeof config.repo?.url === "string" ? config.repo.url.trim().replace(/\/+$/, "").replace(/\.git$/, "") : "";
  let derivedName = "";
  try {
    const url = new URL(repoUrl);
    if (url.protocol !== "https:" && url.protocol !== "http:") issue("repo.url", "must be an http(s) URL");
    derivedName = url.pathname.replace(/^\/+/, "");
    if (derivedName === "") issue("repo.url", "must include the repository path");
  } catch {
    issue("repo.url", `must be a valid URL, received ${JSON.stringify(config.repo?.url)}`);
  }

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

  if (issues.length > 0) throw new ConfigError(issues);

  return {
    repo: { url: repoUrl, name: config.repo.name ?? derivedName },
    site: {
      title: config.site?.title ?? config.repo.name ?? derivedName,
      ...(config.site?.description ? { description: config.site.description } : {}),
      ...(config.site?.baseUrl ? { baseUrl: config.site.baseUrl.replace(/\/+$/, "") } : {}),
      outDir: config.site?.outDir ?? "dist",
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
    extractors: { enable, disable, custom: [...custom] },
    llm,
  };
}
