import { makeEntityId, type FeatureFlag } from "@everdoc/ir";
import { createMemoryFactStore, resolveConfig } from "@everdoc/sdk";
import { describe, expect, it } from "vitest";
import { extractFeatureFlags, featureFlagsExtractor } from "../src/index.js";

function byKey(flags: readonly FeatureFlag[], key: string): FeatureFlag {
  const flag = flags.find((candidate) => candidate.key === key);
  expect(flag, `expected flag ${key}`).toBeDefined();
  return flag as FeatureFlag;
}

describe("generic feature-flag extraction", () => {
  it("extracts an Effect settings schema, literal maturity/description/default, JSX enrichment, and runtime gates", () => {
    const flags = extractFeatureFlags({
      "packages/contracts/src/settings.ts": `
        import * as Effect from "effect/Effect";
        import * as Schema from "effect/Schema";
        export const AppSettings = Schema.Struct({
          /** Beta: Enables workflow automation. */
          workflowsEnabled: Schema.Boolean.pipe(
            Schema.withDecodingDefault(Effect.succeed(false)),
          ).annotations({ title: "Workflows", description: "Run workflow automation" }),
          billingEnabled: Schema.Boolean,
        });
      `,
      "apps/web/src/settings/Workflows.tsx": `
        export function WorkflowToggle({ settings, update, gt }: any) {
          return <SettingsRow description={gt\`Choose whether workflow automation runs\`} control={<Switch checked={settings.workflowsEnabled} onCheckedChange={(value) => update(value)} aria-label={gt\`Workflows\`} description={gt\`Choose whether workflow automation runs\`} />} />;
        }
      `,
      "apps/server/src/workflows/handler.ts": `
        export function run(settings: any, jobs: any[]) {
          if (settings.workflowsEnabled) return startWorkflow();
          return jobs.filter((job) => settings.workflowsEnabled && job.ready);
        }
      `,
      "apps/web/src/workflows/client.ts": `
        export const visible = (settings: any) => settings.workflowsEnabled ? workflowClient() : null;
      `,
      "apps/server/src/workflows/handler.test.ts": `
        if (settings.workflowsEnabled) testOnly();
      `,
    });
    const flag = byKey(flags, "workflowsEnabled");
    expect(flag).toMatchObject({
      id: makeEntityId("feature-flag", "workflowsEnabled"),
      kind: "setting",
      maturity: "beta",
      defaultValue: false,
      label: "Workflows",
      description: "Enables workflow automation.",
    });
    expect(flag.gates?.map((gate) => gate.path)).toEqual(["apps/server/src/workflows/handler.ts", "apps/server/src/workflows/handler.ts", "apps/web/src/workflows/client.ts"]);
    expect(byKey(flags, "billingEnabled").description).toBeUndefined();
  });

  it("extracts Effect Config, Zod settings, env conditional flags, and standard SDK calls without inventing metadata", () => {
    const flags = extractFeatureFlags({
      "apps/server/src/config.ts": `
        import * as Config from "effect/Config";
        export const flags = Config.all({
          syncEnabled: Config.Boolean("ACME_SYNC_ENABLED").pipe(Config.withDefault(false)),
        });
        if (process.env.FEATURE_AUDIT === "true") audit();
      `,
      "packages/contracts/src/preferences.ts": `
        import { z } from "zod";
        export const UserPreferences = z.object({
          betaSearch: z.boolean().default(false).describe("Use beta search"),
        });
      `,
      "apps/web/src/sdk.ts": `
        import posthog from "posthog-js";
        import { flag } from "flags";
        export const remote = posthog.isFeatureEnabled("remote-workflows");
        export const ld = ldClient.variation("workflow-v2", false);
        export const vercel = flag({ key: "workflow-v3", defaultValue: false, description: "Workflow v3" });
      `,
    });
    expect(byKey(flags, "ACME_SYNC_ENABLED")).toMatchObject({ kind: "env", defaultValue: false });
    expect(byKey(flags, "FEATURE_AUDIT")).toMatchObject({ kind: "env" });
    expect(byKey(flags, "betaSearch")).toMatchObject({ kind: "setting", defaultValue: false, description: "Use beta search" });
    expect(byKey(flags, "betaSearch").maturity).toBeUndefined();
    expect(byKey(flags, "remote-workflows")).toMatchObject({ kind: "sdk" });
    expect(byKey(flags, "remote-workflows").description).toBeUndefined();
    expect(byKey(flags, "workflow-v2")).toMatchObject({ kind: "sdk", defaultValue: false });
    expect(byKey(flags, "workflow-v3")).toMatchObject({ kind: "sdk", defaultValue: false, description: "Workflow v3" });
  });

  it("recognizes LaunchDarkly useFlags keys and reactive gates without repo-specific helpers", () => {
    const flags = extractFeatureFlags({
      "apps/web/src/flags.ts": `
        import { useFlags } from "launchdarkly-react-client-sdk";
        export function read() {
          const { workflowEditor } = useFlags();
          const flags = useFlags();
          return flags.workflowEditorV2;
        }
      `,
      "apps/web/src/workflows/view.ts": `
        export function view(flags: any) {
          const items = rows.filter(() => flags.workflowEditor);
          return Effect.map(stream, () => flags.workflowEditorV2);
        }
        export const helper = hasFeatureFlag(context, "workflowEditor");
      `,
    });
    expect(byKey(flags, "workflowEditor").gates?.length).toBe(1);
    expect(byKey(flags, "workflowEditorV2").gates).toHaveLength(1);
  });


  it("extracts small literal-union capability switches with literal defaults and maturity", () => {
    const flags = extractFeatureFlags({
      "packages/contracts/src/capabilities.ts": `
        import * as Effect from "effect/Effect";
        import * as Schema from "effect/Schema";
        import { z } from "zod";
        export const Capabilities = Schema.Struct({
          /** Alpha: Selects the assistant mode. */
          assistantMode: Schema.Literals(["off", "assist"]).pipe(Schema.withDecodingDefault(Effect.succeed("off"))),
        });
        export const FeatureFlags = z.object({
          ingestMode: z.union([z.literal("off"), z.literal("live")]).default("off"),
        });
      `,
    });
    expect(byKey(flags, "assistantMode")).toMatchObject({ kind: "capability", maturity: "alpha", defaultValue: "off", description: "Selects the assistant mode." });
    expect(byKey(flags, "ingestMode")).toMatchObject({ kind: "setting", defaultValue: "off" });
  });


  it("never emits config containers, Effect Schema booleans, Effect programs, or sibling secret defaults", () => {
    const flags = extractFeatureFlags({
      "apps/server/src/config.ts": `
        import { Config, Effect, Schema } from "effect";
        export const ServerConfig = Config.all({
          apiKey: Config.string("ACME_API_KEY").pipe(Config.withDefault("phc_test_secret")),
          secretProviders: Config.boolean("secret_providers").pipe(Config.withDefault(false)),
        });
        export const TelemetryEnvConfig = Config.all({ telemetryKey: Config.string("TELEMETRY_KEY") });
        export const PreviewOpenInput = Schema.Struct({ open: Schema.Boolean });
        export const program = Effect.gen(function* () { return yield* ServerConfig; });
        export const standalone = Config.boolean("standalone_flag").pipe(Config.withDefault(true));
      `,
    });
    expect(flags.map((flag) => flag.key).sort()).toEqual(["secret_providers", "standalone_flag"]);
    expect(flags.map((flag) => flag.key)).not.toContain("ServerConfig");
    expect(flags.map((flag) => flag.key)).not.toContain("TelemetryEnvConfig");
    expect(flags.map((flag) => flag.key)).not.toContain("program");
    expect(flags.map((flag) => flag.key)).not.toContain("PreviewOpenInput");
    expect(JSON.stringify(flags)).not.toContain("phc_test_secret");
  });

  it("does not merge generic property names or treat unevidenced receivers as gates", () => {
    const flags = extractFeatureFlags({
      "packages/contracts/src/settings-a.ts": `
        import { z } from "zod";
        export const SettingsA = z.object({ enabled: z.boolean().default(false) });
      `,
      "packages/contracts/src/settings-b.ts": `
        import { z } from "zod";
        export const SettingsB = z.object({ enabled: z.boolean().default(true) });
      `,
      "apps/server/src/config.ts": `
        import * as Config from "effect/Config";
        export const explicit = Config.boolean("test").pipe(Config.withDefault(false));
        export const explicitEnabled = Config.boolean("enabled").pipe(Config.withDefault(false));
      `,
      "apps/web/src/view.ts": `
        export function view(regex: RegExp, path: string, options: any, query: any, settings: any) {
          if (regex.test(path)) return 1;
          if (options.enabled) return 2;
          if (query.enabled) return 3;
          return settings.enabled && settings.test;
        }
      `,
    });
    expect(flags.filter((flag) => flag.key === "enabled")).toHaveLength(1);
    expect(byKey(flags, "enabled").gates?.map((gate) => gate.path)).toEqual(["apps/web/src/view.ts"]);
    expect(byKey(flags, "test").gates?.map((gate) => gate.path)).toEqual(["apps/web/src/view.ts"]);
    expect(flags.filter((flag) => flag.source.path.includes("settings-a") || flag.source.path.includes("settings-b"))).toEqual([]);
  });

  it("trims labels, descriptions, and keys and omits whitespace-only metadata", () => {
    const flags = extractFeatureFlags({
      "packages/contracts/src/settings.ts": `
        import { z } from "zod";
        export const Settings = z.object({
          betaSearch: z.boolean().default(false).describe("   "),
          betaLabel: z.boolean().default(false).describe("  Uses\\n   beta labels  "),
        });
      `,
    });
    expect(byKey(flags, "betaSearch").description).toBeUndefined();
    expect(byKey(flags, "betaLabel").description).toBe("Uses beta labels");
  });

  it("uses only direct literal defaults and ignores nested schemas and ordinary enum preferences", () => {
    const flags = extractFeatureFlags({
      "packages/contracts/src/preferences.ts": `
        import { z } from "zod";
        export const UserPreferences = z.object({
          betaSearch: z.boolean().default(readDefault("ACME_SEARCH_DEFAULT")),
          betaDirect: z.boolean().default(() => true),
          notifications: z.object({ email: z.boolean().default(true) }),
          theme: z.enum(["light", "dark"]).default("dark"),
          logLevel: z.union([z.literal("info"), z.literal("debug")]).default("info"),
        });
      `,
    });
    expect(byKey(flags, "betaSearch").defaultValue).toBeUndefined();
    expect(byKey(flags, "betaDirect").defaultValue).toBe(true);
    expect(flags.some((flag) => flag.key === "notifications")).toBe(false);
    expect(flags.some((flag) => flag.key === "theme")).toBe(false);
    expect(flags.some((flag) => flag.key === "logLevel")).toBe(false);
  });

  it("ignores declarations and gates in test, spec, fixture, and testdata files", () => {
    const flags = extractFeatureFlags({
      "packages/contracts/src/settings.test.ts": `
        import { z } from "zod";
        import posthog from "posthog-js";
        export const Settings = z.object({ betaSearch: z.boolean().default(false) });
        posthog.isFeatureEnabled("remote-test");
      `,
      "packages/contracts/src/__tests__/flags.test.ts": `
        import { z } from "zod";
        export const Settings = z.object({ betaOther: z.boolean().default(false) });
      `,
      "packages/contracts/src/testdata/settings.ts": `
        import { z } from "zod";
        export const Settings = z.object({ betaData: z.boolean().default(false) });
      `,
    });
    expect(flags).toEqual([]);
  });

  it("anchors settings/container names and parses JSDoc maturity tags without tag noise", () => {
    const flags = extractFeatureFlags({
      "packages/contracts/src/models.ts": `
        import { z } from "zod";
        export const resetting = z.object({ workflowsEnabled: z.boolean().default(false) });
        export const OffsettingEntry = z.object({ betaSearch: z.boolean().default(false) });
        export const ConflagrationReport = z.object({ betaBilling: z.boolean().default(false) });
        export const Settings = z.object({
          /**
           * Enables workflow automation.
           * @beta
           * @deprecated use workflowsV2 instead
           * @param value ignored
           * @returns nothing
           */
          workflowsV2Enabled: z.boolean().default(false),
        });
      `,
    });
    expect(flags.map((flag) => flag.key)).toEqual(["workflowsV2Enabled"]);
    expect(flags[0]).toMatchObject({ maturity: "beta", description: "Enables workflow automation." });
  });

  it("does not bind LaunchDarkly useFlags member reads to an unrelated shadowed flags parameter", () => {
    const flags = extractFeatureFlags({
      "apps/web/src/flags.ts": `
        import { useFlags } from "launchdarkly-react-client-sdk";
        function outer() {
          const flags = useFlags();
          const direct = flags.workflowEditor;
          return view((flags: any) => direct && flags.workflowEditorV2);
        }
      `,
    });
    expect(flags.some((flag) => flag.key === "workflowEditor")).toBe(true);
    expect(flags.some((flag) => flag.key === "workflowEditorV2")).toBe(false);
  });

  it("never leaks sibling Config.string secrets inside Layer.effect / Effect.gen containers (C2)", () => {
    const flags = extractFeatureFlags({
      "apps/server/src/config.ts": `
        import { Config, Effect, Layer } from "effect";
        export const ServerConfigLive = Layer.effect(ServerConfig, Effect.gen(function* () {
          const apiKey = yield* Config.string("ACME_API_KEY").pipe(Config.withDefault("sk-live-SECRET-123"));
          const tracing = yield* Config.boolean("ACME_TRACING");
          const beta = yield* Config.boolean("ACME_BETA").pipe(Config.withDefault(true));
          return { apiKey, tracing, beta };
        }));
      `,
    });
    expect(flags.map((flag) => [flag.key, flag.defaultValue])).toEqual([
      ["ACME_BETA", true],
      ["ACME_TRACING", undefined],
    ]);
    expect(JSON.stringify(flags)).not.toContain("sk-live-SECRET-123");
  });

  it("skips root-level test/tests/fixtures/testdata/mocks directories (C6)", () => {
    const flags = extractFeatureFlags({
      "test/helpers.ts": `
        import posthog from "posthog-js";
        export const ok = posthog.isFeatureEnabled("test-only-flag");
      `,
      "fixtures/app/settings.ts": `
        import { z } from "zod";
        export const Settings = z.object({ fixtureOnlyEnabled: z.boolean().default(true) });
      `,
      "testdata/flags.ts": `
        import { z } from "zod";
        export const Flags = z.object({ testDataEnabled: z.boolean().default(false) });
      `,
      "apps/server/src/settings.ts": `
        import { z } from "zod";
        export const Settings = z.object({ realEnabled: z.boolean().default(false) });
      `,
      "tests/gate.ts": `
        export function run(settings: any) { if (settings.realEnabled) return 1; }
      `,
    });
    expect(flags.map((flag) => flag.key)).toEqual(["realEnabled"]);
    expect(flags[0]?.gates).toBeUndefined();
  });

  it("enforces word-bounded gate receivers, direct useFlags access with block shadowing, nested default-export schemas, and JSDoc tag continuations", () => {
    const flags = extractFeatureFlags({
      "packages/contracts/src/settings.ts": `
        import { z } from "zod";
        export default z.object({
          /**
           * Enables auto-save.
           * @deprecated use editorV3
           * because v2 is going away.
           */
          autoSaveEnabled: z.boolean().default(false),
          editor: z.object({
            nestedEnabled: z.boolean().default(true),
          }),
        });
      `,
      "apps/web/src/usage.ts": `
        import { useFlags } from "launchdarkly-react-client-sdk";
        export function run(resetting: any, prefix: any, webpackConfig: any, settings: any, item: any) {
          if (resetting.autoSaveEnabled || prefix.autoSaveEnabled || webpackConfig.autoSaveEnabled) return 0;
          if (settings.autoSaveEnabled) return 1;
          const flags = useFlags();
          const a = flags.pricingConfig.limits.max;
          const b = flags.hasOwnProperty("x");
          {
            const flags = item.flags;
            if (flags.archived) return 2;
          }
          return a && b ? 3 : 4;
        }
      `,
    });
    expect(flags.map((flag) => flag.key)).toEqual(["autoSaveEnabled", "pricingConfig"]);
    expect(flags[0]?.description).toBe("Enables auto-save.");
    expect(flags[0]?.gates?.map((g) => g.line)).toEqual([5]);
  });

  it("extractor link phase records flags through LinkCtx", async () => {
    const files = {
      "src/settings.ts": `
        import * as Schema from "effect/Schema";
        export const Settings = Schema.Struct({ workflowsEnabled: Schema.Boolean.pipe(Schema.withDecodingDefault(() => false)) });
      `,
    };
    const flags: FeatureFlag[] = [];
    await featureFlagsExtractor.link?.({
      config: resolveConfig({ repo: { url: "https://github.com/acme/app" } }),
      facts: createMemoryFactStore([]),
      workspaces: [],
      files: Object.keys(files),
      workspaceOf: () => undefined,
      readFile: async (path) => files[path as keyof typeof files],
      addEntity: () => {},
      addLink: () => {},
      addNode: () => {},
      addEdge: () => {},
      addFlow: () => {},
      addFeatureFlag: (flag) => flags.push(flag),
      addImport: () => {},
      report: () => {},
    });
    expect(flags.map((flag) => flag.key)).toEqual(["workflowsEnabled"]);
  });
});
