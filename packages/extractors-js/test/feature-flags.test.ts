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
          return <SettingsRow settingKeys={["workflowsEnabled"]} description={gt\`Choose whether workflow automation runs\`} control={<Switch checked={settings.workflowsEnabled} onCheckedChange={(value) => update(value)} aria-label={gt\`Workflows\`} />} />;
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
    expect(byKey(flags, "syncEnabled")).toMatchObject({ kind: "env", defaultValue: false });
    expect(byKey(flags, "FEATURE_AUDIT")).toMatchObject({ kind: "env" });
    expect(byKey(flags, "betaSearch")).toMatchObject({ kind: "setting", defaultValue: false, description: "Use beta search" });
    expect(byKey(flags, "betaSearch").maturity).toBeUndefined();
    expect(byKey(flags, "remote-workflows")).toMatchObject({ kind: "sdk" });
    expect(byKey(flags, "remote-workflows").description).toBeUndefined();
    expect(byKey(flags, "workflow-v2")).toMatchObject({ kind: "sdk", defaultValue: false });
    expect(byKey(flags, "workflow-v3")).toMatchObject({ kind: "sdk", defaultValue: false, description: "Workflow v3" });
  });

  it("recognizes LaunchDarkly useFlags keys, reactive gates, and hasFeatureFlag helper gates", () => {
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
    expect(byKey(flags, "workflowEditor").gates?.length).toBe(2);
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
