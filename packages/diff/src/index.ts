/**
 * @everdoc/diff — deterministic, zero-LLM structural diffs between Everdoc
 * snapshots: entity changes with rename/move detection and contravariant/covariant
 * breaking-change rules, graph and layer changes, docs drift, commit/PR evidence, and
 * subsystem release notes.
 */
export { diffSnapshots, diffFindings, changedEntityPaths, type DiffOptions } from "./diff.js";
export { ShapeComparer, SEVERITY_RANK, maxSeverity, type ShapeResolver, type Variance } from "./shape.js";
export { compareEntities, entityTier, signatureHash, type Tier } from "./entities.js";
export { ROLE_LAYERS, layerViolations } from "@everdoc/ir";
export { diffGraph, diffDocs, diffFlows } from "./structure.js";
export { EvidenceIndex, type EvidenceCommit, type EvidenceTarget } from "./evidence.js";
export { formatHeadline, describeChange, commitCategory, subsystemTitle, buildReleaseNotes } from "./notes.js";
export * from "./features.js";
