/**
 * @everdoc/extractors-rust — generic extractor packs for Rust/Cargo repositories and the
 * polyglot glue around them: Cargo and Swift/Xcode workspace discovery, clap CLIs, axum /
 * actix-web / rocket HTTP routes, serde schemas and wire protocols, env vars, MCP tools,
 * process spawns, and wasm-bindgen / uniffi / C ABI bridges to TypeScript and Swift.
 * Everything is read with a small built-in Rust parser: no native or WebAssembly dependencies.
 */
import type { Extractor } from "@everdoc/sdk";
import { cargoWorkspacesExtractor } from "./cargo.js";
import { rustCliExtractor } from "./cli.js";
import { rustEnvExtractor } from "./env.js";
import { rustFfiExtractor } from "./ffi.js";
import { rustHttpExtractor } from "./http.js";
import { rustMcpExtractor } from "./mcp.js";
import { rustIndexExtractor } from "./program.js";
import { rustRpcExtractor } from "./rpc.js";
import { rustSchemasExtractor } from "./schemas.js";
import { rustSpawnExtractor } from "./spawn.js";
import { rustStateMachinesExtractor } from "./state-machines.js";
import { swiftWorkspacesExtractor } from "./swift.js";

export {
  cargoWorkspacesExtractor,
  rustCliExtractor,
  rustEnvExtractor,
  rustFfiExtractor,
  rustHttpExtractor,
  rustIndexExtractor,
  rustMcpExtractor,
  rustRpcExtractor,
  rustSchemasExtractor,
  rustSpawnExtractor,
  swiftWorkspacesExtractor,
};
export { parseCargoManifest, classifyCrate, libName, type CargoManifest } from "./cargo.js";
export { lex, type Token, type TokenKind } from "./lexer.js";
export { parseRust, type RustFile, type Item, type StrExpr } from "./parse.js";
export { rustIndex, RustIndex, type CrateInfo, type FnEntry } from "./resolve.js";
export { rustTypeShape } from "./shapes.js";
export {
  extractImplicitRustStateMachines,
  extractRustStateMachines,
  rustStateMachinesExtractor,
  type ImplicitStateMachine,
  type NonExhaustiveSwitch,
  type RustStateMachineSourceFile,
  type RustStateMachineSourceFiles,
  type StateMachineTransition,
} from "./state-machines.js";

/**
 * Every built-in Rust/polyglot extractor pack, in execution order. Discovery packs come first
 * (after the JS/TS `workspaces` pack when combined), and `rust-index` before the packs that read it.
 */
export const rustExtractors: readonly Extractor[] = [
  cargoWorkspacesExtractor,
  swiftWorkspacesExtractor,
  rustIndexExtractor,
  rustSchemasExtractor,
  rustCliExtractor,
  rustEnvExtractor,
  rustRpcExtractor,
  rustHttpExtractor,
  rustMcpExtractor,
  rustSpawnExtractor,
  rustFfiExtractor,
  rustStateMachinesExtractor,
];
