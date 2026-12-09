/**
 * @everdoc/engine — the deterministic, zero-LLM extraction pipeline:
 * channel resolution, safe materialization, cached per-file summaries (oxc),
 * cross-module constant evaluation, sink matching with wrapper following,
 * contract pairing, architecture graph and views, flows, docs drift, and history.
 */
export * from "./config-loader.js";
export * from "./resolve.js";
export * from "./tree.js";
export * from "./git.js";
export * from "./summary.js";
export { summarizeModule, NO_INTEREST, type Interest } from "./summarize.js";
export * from "./modules.js";
export * from "./program.js";
export * from "./sinks.js";
export * from "./classify.js";
export * from "./families.js";
export * from "./graph.js";
export * from "./flows.js";
export * from "./reachability.js";
export * from "./docs.js";
export * from "./history.js";
export * from "./features.js";
export { buildFeatureChangelog, isSemverTag } from "./changelog.js";
export * from "./insights.js";
export * from "./visuals.js";
export * from "./discover.js";
export * from "./extract.js";
export * from "./run.js";
export * from "./repo.js";
export * from "./version.js";
