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
      extractors: { enable: [], disable: [], custom: [] },
      llm: { mode: "off" },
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

  it("rejects non-http repo URLs and URLs without a path", () => {
    expect(issuesOf({ repo: { url: "ftp://example.com/a/b" } })).toEqual(["repo.url: must be an http(s) URL"]);
    expect(issuesOf({ repo: { url: "https://github.com" } })).toEqual(["repo.url: must include the repository path"]);
  });
});
