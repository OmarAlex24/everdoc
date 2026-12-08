import { describe, expect, it } from "vitest";
import {
  ConfigError,
  DEFAULT_EXCLUDE,
  defineConfig,
  defineExtractor,
  resolveConfig,
  type EverdocConfig,
} from "../src/index.js";

const minimal: EverdocConfig = { repo: { url: "https://github.com/pingdotgg/t3code.git/" } };

function issuesOf(config: EverdocConfig): string[] {
  try {
    resolveConfig(config);
  } catch (error) {
    expect(error).toBeInstanceOf(ConfigError);
    return (error as ConfigError).issues.map((issue) => `${issue.path}: ${issue.message}`);
  }
  return [];
}

describe("defineConfig", () => {
  it("returns the config unchanged", () => {
    const config = defineConfig({ repo: { url: "https://github.com/a/b" }, llm: { mode: "off" } });
    expect(config).toEqual({ repo: { url: "https://github.com/a/b" }, llm: { mode: "off" } });
  });
});

describe("resolveConfig", () => {
  it("applies defaults to a minimal config", () => {
    expect(resolveConfig(minimal)).toEqual({
      repo: { url: "https://github.com/pingdotgg/t3code", name: "pingdotgg/t3code" },
      site: { title: "pingdotgg/t3code", outDir: "dist" },
      channels: [],
      compare: [],
      include: ["**/*"],
      exclude: [...DEFAULT_EXCLUDE],
      docs: { include: ["**/*.md", "**/*.mdx"], exclude: [], drift: true },
      groups: [],
      subsystems: { from: "workspace", alias: {} },
      flows: { pin: [], maxKeyFlows: 12 },
      features: { exclude: [], alias: {} },
      extractors: { enable: [], disable: [], custom: [] },
      llm: { mode: "off" },
      findings: { ignore: [] },
      visualFlows: [],
    });
  });

  it("resolves a full config deterministically", () => {
    const custom = defineExtractor({ name: "my-ext", link() {} });
    const resolved = resolveConfig({
      repo: { url: "https://github.com/pingdotgg/t3code", name: "T3 Code" },
      site: { title: "Atlas", baseUrl: "https://example.com/atlas/", outDir: "site" },
      channels: {
        stable: { tag: /^v\d+\.\d+\.\d+$/, label: "Stable" },
        nightly: { branch: "main" },
        pinned: { ref: "abc123", description: "Pinned commit" },
        beta: { tag: "^v.*-beta" },
      },
      compare: [{ base: "stable", head: "nightly" }],
      exclude: ["**/*.test.ts", "**/node_modules/**"],
      groups: { clients: ["apps/web", "apps/desktop"], core: { label: "Core", match: ["apps/server"] } },
      subsystems: { from: "commit-scope", alias: { srv: "server" } },
      flows: { pin: ["rpc:thread.create"], maxKeyFlows: 5 },
      features: { exclude: ["internal-tools"], alias: { workflow: "workflows" } },
      extractors: { enable: ["effect-rpc"], disable: ["jsx-routes"], custom: [custom] },
      llm: { mode: "surgical", provider: "anthropic", model: "claude-haiku-5-5", budget: { maxTokensPerRun: 50_000 } },
    });
    expect(resolved.channels.map((c) => [c.name, c.kind, c.label])).toEqual([
      ["beta", "tag", "beta"],
      ["nightly", "branch", "nightly"],
      ["pinned", "ref", "pinned"],
      ["stable", "tag", "Stable"],
    ]);
    const beta = resolved.channels[0];
    expect(beta?.kind === "tag" && beta.pattern.test("v1.0.0-beta")).toBe(true);
    expect(resolved.compare).toEqual([{ base: "stable", head: "nightly", title: "stable → nightly" }]);
    expect(resolved.site).toEqual({ title: "Atlas", baseUrl: "https://example.com/atlas", outDir: "site" });
    expect(resolved.exclude.filter((g) => g === "**/node_modules/**")).toHaveLength(1);
    expect(resolved.exclude).toContain("**/*.test.ts");
    expect(resolved.groups).toEqual([
      { name: "clients", label: "clients", match: ["apps/web", "apps/desktop"] },
      { name: "core", label: "Core", match: ["apps/server"] },
    ]);
    expect(resolved.features).toEqual({ exclude: ["internal-tools"], alias: { workflow: "workflows" } });
    expect(resolved.extractors.custom).toEqual([custom]);
    expect(resolved.llm.mode).toBe("surgical");
  });

  it("collects every problem in one ConfigError", () => {
    const issues = issuesOf({
      repo: { url: "not a url" },
      channels: {
        Stable: { branch: "main" },
        both: { tag: "^v", branch: "main" } as never,
        broken: { tag: "([" },
        sticky: { tag: /v/g },
      },
      compare: [
        { base: "stable", head: "nightly" },
        { base: "both", head: "both" },
      ],
      groups: { empty: [] },
      flows: { maxKeyFlows: -1 },
      features: { exclude: [""], alias: { workflow: "" } },
      extractors: {
        enable: ["x"],
        disable: ["x"],
        custom: [{ name: "Bad Name" } as never, { name: "dup", link() {} }, { name: "dup", link() {} }],
      },
      llm: { mode: "always" as never, provider: "acme" as never, baseUrl: "ftp://x", budget: { maxTokensPerRun: -5 } },
    });
    expect(issues).toEqual([
      'repo.url: must be a valid URL, received "not a url"',
      "channels.Stable: channel names must be lowercase kebab-case",
      "channels.both: must set exactly one of `tag`, `branch`, or `ref`",
      expect.stringMatching(/^channels\.broken\.tag: invalid regular expression/),
      "channels.sticky.tag: must not use the `g` or `y` flags",
      'compare[0].base: unknown channel "stable"',
      'compare[0].head: unknown channel "nightly"',
      "compare[1]: `base` and `head` must differ",
      "groups.empty: must match at least one glob",
      "flows.maxKeyFlows: must be a non-negative integer",
      "features.exclude[0]: must be a non-empty feature stem or slug",
      "features.alias.workflow: must map to a non-empty canonical feature stem",
      'extractors: "x" is both enabled and disabled',
      "extractors.custom[0]: name must be kebab-case (e.g. `electron-ipc`)",
      "extractors.custom[0]: must define at least one of `discover`, `workspace`, `file`, `link`, or `sinks`",
      'extractors.custom[2]: duplicate extractor name "dup"',
      'llm.mode: must be "off" or "surgical"',
      'llm.provider: must be one of "anthropic", "openai", "gemini"',
      "llm.baseUrl: must be an http(s) URL",
      "llm.budget.maxTokensPerRun: must be a non-negative number",
    ]);
  });

  it("accepts a capture.dir relative to the config and rejects absolute or empty ones", () => {
    const flow = (dir: string) => ({ id: "tour", title: "Tour", capture: { readyUrl: "http://127.0.0.1:3000", dir, steps: [{ id: "home", title: "Home" }] } });
    expect(resolveConfig({ ...minimal, visualFlows: [flow("visuals/tour")] }).visualFlows[0]?.capture?.dir).toBe("visuals/tour");
    for (const dir of ["/srv/shots", "C:\\shots", " "]) expect(issuesOf({ ...minimal, visualFlows: [flow(dir)] })).toEqual(["visualFlows[0].capture.dir: must be a directory relative to the config file"]);
  });

  it("accepts a discover flow and reports every invalid discover option", () => {
    const discover = { from: "routes" as const, readyUrl: "http://127.0.0.1:3000/", dir: "visuals/routes", exclude: ["/pair"], stripPrefixes: ["/_chat"], groupBy: "prefix" as const, routeParams: { projectKey: "demo" }, minTextLength: 20, skipIfUrlMatches: ["^/login"], setup: { url: "http://127.0.0.1:3001/", actions: [{ type: "wait" as const, selector: "main" }] }, settleMs: 500, themes: ["dark" as const, "light" as const] };
    const resolved = resolveConfig({ ...minimal, visualFlows: [{ id: "screens", title: "Screens", discover }] });
    expect(resolved.visualFlows[0]?.discover).toEqual(discover);
    expect(issuesOf({ ...minimal, visualFlows: [{ id: "screens", title: "Screens", discover, capture: { readyUrl: "http://127.0.0.1:3000", steps: [{ id: "a", title: "A" }] } }] })).toEqual(["visualFlows[0]: must set exactly one of `capture`, `steps`, or `discover`"]);
    expect(
      issuesOf({
        ...minimal,
        visualFlows: [
          {
            id: "screens",
            title: "Screens",
            discover: {
              from: "files" as "routes",
              readyUrl: "localhost:3000",
              dir: "/abs",
              exclude: ["", 3 as unknown as string],
              stripPrefixes: ["_chat"],
              groupBy: "tree" as "prefix",
              routeParams: { id: "a/b", slug: "" },
              minTextLength: -1,
              settleMs: 1.5,
              skipIfUrlMatches: ["(unclosed"],
              setup: { url: "ftp://x", actions: [{ type: "hover" as "wait" }] },
              themes: ["sepia" as "dark"],
            },
          },
        ],
      }),
    ).toEqual([
      'visualFlows[0].discover.from: must be "routes"',
      "visualFlows[0].discover.readyUrl: must be an http(s) URL",
      'visualFlows[0].discover.themes: unknown theme "sepia" (use "dark" or "light")',
      "visualFlows[0].discover.dir: must be a directory relative to the config file",
      "visualFlows[0].discover.exclude: must be an array of non-empty strings",
      'visualFlows[0].discover.stripPrefixes: "_chat" must start with "/"',
      expect.stringMatching(/^visualFlows\[0\]\.discover\.skipIfUrlMatches: invalid regular expression "\(unclosed": /),
      'visualFlows[0].discover.groupBy: must be "prefix" or "single"',
      "visualFlows[0].discover.routeParams.id: must be a non-empty path segment",
      "visualFlows[0].discover.routeParams.slug: must be a non-empty path segment",
      "visualFlows[0].discover.minTextLength: must be a non-negative integer",
      "visualFlows[0].discover.settleMs: must be a non-negative integer",
      "visualFlows[0].discover.setup.url: must be an http(s) URL",
      'visualFlows[0].discover.setup.actions[0].type: must be "click", "fill", "press", or "wait"',
    ]);
  });

  it("keeps configured analytics providers and rejects unsafe or incomplete ones", () => {
    const analytics = { cloudflare: { token: "cf-token" }, plausible: { domain: "docs.example.com", src: "https://plausible.example.com/js/script.js" }, umami: { websiteId: "94db1cb1-74f4-4a40-ad6c-962362670409", src: "https://cloud.umami.is/script.js" }, posthog: { key: "phc_abc123", host: "https://eu.i.posthog.com" } };
    expect(resolveConfig({ ...minimal, site: { analytics } }).site.analytics).toEqual(analytics);
    expect(resolveConfig({ ...minimal, site: { analytics: {} } }).site).not.toHaveProperty("analytics");
    expect(resolveConfig(minimal).site).not.toHaveProperty("analytics");
    expect(
      issuesOf({ ...minimal, site: { analytics: { cloudflare: { token: "" }, plausible: { domain: 'x" onload="alert(1)' }, umami: { websiteId: "id", src: "javascript:alert(1)" }, posthog: { key: "phc", host: "http:/nope" }, matomo: {} } as never } }),
    ).toEqual([
      'site.analytics.matomo: unknown provider (use "cloudflare", "plausible", "umami", or "posthog")',
      "site.analytics.cloudflare.token: must be a non-empty string without spaces, quotes, or angle brackets",
      "site.analytics.plausible.domain: must be a non-empty string without spaces, quotes, or angle brackets",
      "site.analytics.umami.src: must be an http(s) URL",
      "site.analytics.posthog.host: must be an http(s) URL",
    ]);
  });

  it("accepts a custom site logo and social image (files or URLs) and rejects other formats", () => {
    const site = resolveConfig({ ...minimal, site: { logo: " brand/logo.svg ", ogImage: "https://cdn.example.com/card.png" } }).site;
    expect(site).toMatchObject({ logo: "brand/logo.svg", ogImage: "https://cdn.example.com/card.png" });
    expect(resolveConfig(minimal).site).not.toHaveProperty("logo");
    expect(issuesOf({ ...minimal, site: { logo: "logo.gif", ogImage: "card.svg", baseUrl: "example.com/docs" } })).toEqual([
      "site.baseUrl: must be an http(s) URL",
      'site.logo: "logo.gif" must be a .svg, .png, .webp, or .jpg file or an http(s) URL',
      'site.ogImage: "card.svg" must be a .png, .webp, or .jpg file or an http(s) URL',
    ]);
  });

  it("keeps the Built with Everdoc links on by default and records only an explicit opt-out", () => {
    expect(resolveConfig(minimal).site).not.toHaveProperty("poweredBy");
    expect(resolveConfig({ ...minimal, site: { poweredBy: true } }).site).not.toHaveProperty("poweredBy");
    expect(resolveConfig({ ...minimal, site: { poweredBy: false } }).site.poweredBy).toBe(false);
    expect(issuesOf({ ...minimal, site: { poweredBy: "no" as never } })).toEqual(["site.poweredBy: must be true or false"]);
  });

  it("rejects non-http repo URLs and URLs without a path", () => {
    expect(issuesOf({ repo: { url: "ftp://example.com/a/b" } })).toEqual(["repo.url: must be an http(s) URL"]);
    expect(issuesOf({ repo: { url: "https://github.com" } })).toEqual(["repo.url: must include the repository path"]);
  });

  it("validates findings.ignore and resolves deterministic defaults", () => {
    expect(resolveConfig(minimal).findings).toEqual({ ignore: [] });
    const resolved = resolveConfig({
      ...minimal,
      findings: {
        ignore: [
          { check: "security/secret-in-log", reason: "development fixture" },
          { check: "ipc/invoke-without-handler", path: "apps/desktop/**", reason: "legacy bridge migration" },
        ],
      },
    });
    expect(resolved.findings.ignore).toEqual([
      { check: "ipc/invoke-without-handler", path: "apps/desktop/**", reason: "legacy bridge migration" },
      { check: "security/secret-in-log", reason: "development fixture" },
    ]);
    expect(
      issuesOf({
        ...minimal,
        findings: { ignore: [{ check: "", reason: "" }, { check: "x", path: "", reason: "ok" }] },
      }),
    ).toEqual([
      "findings.ignore[0].check: must be a non-empty finding check id",
      "findings.ignore[0].reason: must explain why the finding is suppressed",
      "findings.ignore[1].path: must be a non-empty repository-relative path or glob",
    ]);
  });
});

describe("features config validation", () => {
  it("rejects a non-array features.exclude with a precise issue", () => {
    const issues = issuesOf({ repo: { url: "https://github.com/a/b" }, features: { exclude: "workflow" as never } });
    expect(issues.some((line) => line.startsWith("features.exclude:") && line.includes("array"))).toBe(true);
  });

  it("normalizes exclude entries to lowercase singular stems without mangling -es/-ies plurals", () => {
    const resolved = resolveConfig({
      repo: { url: "https://github.com/a/b" },
      features: { exclude: ["Report", "reports", "Workflow-VCS", "branches", "addresses", "processes", "statuses", "cookies", "caches"] },
    });
    expect(resolved.features.exclude).toEqual(expect.arrayContaining(["report", "workflow-vcs", "branch", "address", "process", "status", "cookie", "cache"]));
    expect(resolved.features.exclude).not.toContain("Report");
    expect(resolved.features.exclude).not.toContain("reports");
  });
});
