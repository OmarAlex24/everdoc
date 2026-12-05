import { jsExtractors } from "@everdoc/extractors-js";
import { rustExtractors } from "@everdoc/extractors-rust";
import type { Extractor } from "@everdoc/sdk";

/**
 * Built-in extractor packs of the CLI: JS/TS first (its `workspaces` discovery claims npm/pnpm
 * packages), then Rust/Cargo and Swift, so polyglot repositories work with no extra config.
 */
export const builtInExtractors: readonly Extractor[] = [...jsExtractors, ...rustExtractors];
