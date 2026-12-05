import { jsExtractors } from "@groundtruth/extractors-js";
import { rustExtractors } from "@groundtruth/extractors-rust";
import type { Extractor } from "@groundtruth/sdk";

/**
 * Built-in extractor packs of the CLI: JS/TS first (its `workspaces` discovery claims npm/pnpm
 * packages), then Rust/Cargo and Swift, so polyglot repositories work with no extra config.
 */
export const builtInExtractors: readonly Extractor[] = [...jsExtractors, ...rustExtractors];
