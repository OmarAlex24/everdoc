/**
 * @everdoc/extractors-js — generic, dependency-auto-detected extractor packs
 * for JavaScript/TypeScript repositories. Every pack is driven by standard
 * library APIs and conventions; none is specific to a single project.
 */
import type { Extractor } from "@everdoc/sdk";
import { cliExtractor } from "./cli.js";
import { dbExtractor } from "./db.js";
import { envExtractor } from "./env.js";
import { eventsExtractor } from "./events.js";
import { featureFlagsExtractor } from "./feature-flags.js";
import { httpExtractor } from "./http.js";
import { ipcExtractor } from "./ipc.js";
import { mcpExtractor } from "./mcp.js";
import { reliabilityExtractor } from "./reliability.js";
import { routesExtractor } from "./routes.js";
import { rpcExtractor } from "./rpc.js";
import { schemasExtractor } from "./schemas.js";
import { stateMachinesExtractor } from "./state-machines.js";
import { workspacesExtractor } from "./workspaces.js";

export { cliExtractor, dbExtractor, envExtractor, eventsExtractor, featureFlagsExtractor, httpExtractor, ipcExtractor, mcpExtractor, reliabilityExtractor, routesExtractor, rpcExtractor, schemasExtractor, stateMachinesExtractor, workspacesExtractor };
export { schemaIndex, shapeContext, isDiscriminatedUnion } from "./schemas.js";
export * as db from "./db.js";
export * as dbChecks from "./db-checks.js";
export { extractFeatureFlags, type FeatureFlagSourceFile, type FeatureFlagSourceFiles } from "./feature-flags.js";
export { auditReliability, detectEffectMajorVersions, effectMajorFromVersionSpec, type EffectMajorVersion, type ReliabilityContext, type ReliabilityFinding, type ReliabilityManifest } from "./reliability.js";
export {
  auditStateMachines,
  extractImplicitStateMachines,
  extractJsStateMachines,
  extractStateMachines,
  type Finding,
  type FindingEvidence,
  type ImplicitStateMachine,
  type NonExhaustiveSwitch,
  type StateMachineSourceFile,
  type StateMachineSourceFiles,
  type StateMachineTransition,
} from "./state-machines.js";
export { toShape, fieldInfo, type ShapeContext } from "./util.js";

/** Every built-in JS/TS extractor pack, in execution order. */
export const jsExtractors: readonly Extractor[] = [
  workspacesExtractor,
  schemasExtractor,
  cliExtractor,
  envExtractor,
  rpcExtractor,
  httpExtractor,
  ipcExtractor,
  mcpExtractor,
  routesExtractor,
  eventsExtractor,
  dbExtractor,
  featureFlagsExtractor,
  stateMachinesExtractor,
  reliabilityExtractor,
];
