import type { Diagnostic, FeatureFlag, FindingCandidate, Flow, GraphEdge, GraphNode, Id, RefEntity, RefEntityKind, SourceRef, StateMachine, Workspace } from "@everdoc/ir";
import type { ResolvedConfig } from "./config.js";
import type { FactInput, ReadonlyFactStore } from "./facts.js";
import type { ProgramView, StaticValue } from "./program.js";

/** Glob patterns used for `file()` hooks and sinks when an extractor sets no `files`. */
export const DEFAULT_SOURCE_FILES: readonly string[] = ["**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}"];

export type FileLanguage = "ts" | "tsx" | "js" | "jsx" | "json" | "markdown" | "yaml" | "toml" | "rust" | "swift" | "other";

/** What a call-site argument means to a {@link Sink}. */
export type SinkArgRole =
  | "name"
  | "path"
  | "method"
  | "command"
  | "args"
  | "payload"
  | "response"
  | "input"
  | "output"
  | "schema"
  | "handler"
  | "options"
  | "description"
  | "ignore";

export interface SinkArg {
  /** Zero-based argument position. */
  index: number;
  role: SinkArgRole;
  /** For object-literal arguments: read this property instead of the whole argument. */
  property?: string;
}

/**
 * Declarative call-site pattern. The engine's generic matcher finds every
 * occurrence and emits a fact of type `fact` whose `data` maps each arg role to
 * its statically resolved value, so most extractors need no AST code at all.
 *
 * @example
 * { id: "ipc-handle", module: "electron", callee: "ipcMain.handle", fact: "ipc.handle",
 *   entity: "ipc-channel", args: [{ index: 0, role: "name" }, { index: 1, role: "handler" }] }
 */
export interface Sink {
  /** Unique within the extractor. */
  id: string;
  /**
   * Module(s) the callee is imported from (e.g. `electron`, `node:child_process`).
   * `*` globs are allowed (`effect/**`), a package name also matches its subpaths,
   * and namespace imports of subpaths are folded (`import * as Rpc from "effect/rpc/Rpc"`
   * matches module `effect/rpc` with callee `Rpc.make`). Omit for globals.
   */
  module?: string | readonly string[];
  /**
   * Dotted access path from the import or global, e.g. `ipcMain.handle`, `process.env`.
   * Intermediate calls are transparent (`express().get` is `default.get`), `*`
   * matches one segment and `**` any number (`**.get`). Exact paths with two or
   * more segments also match unresolved receivers by name (a parameter named
   * `ipcMain`), unless `matchByName` is `false`.
   */
  callee: string;
  /** `call` (default): `f(...)`; `new`: `new F(...)`; `member`: `obj.KEY` / `obj["KEY"]` reads. */
  match?: "call" | "new" | "member";
  args?: SinkArg[];
  /** Fact type emitted for each match. */
  fact: string;
  /** Entity kind the default linker should create from matches. */
  entity?: RefEntityKind;
  /** Arg role whose folded string becomes the fact `key`. Defaults to `name`, then `path`, `method`, `command`. */
  key?: SinkArgRole;
  /**
   * Follow wrappers (up to two hops): a function that forwards one of its
   * parameters into this sink's key slot becomes a derived sink. Defaults to `true`.
   */
  follow?: boolean;
  /** See {@link Sink.callee}. Defaults to `true`. */
  matchByName?: boolean;
}

/**
 * `data` of facts emitted by sinks. The fact `key` is the folded key argument
 * (empty when it could not be resolved statically).
 */
export interface SinkFactData extends Record<string, unknown> {
  /** `<extractor>/<sink id>`. */
  sink: string;
  /** Canonical callee of the matched call (the wrapper, for derived matches). */
  callee: string;
  /** Evaluated arguments by role. */
  args: Partial<Record<SinkArgRole, StaticValue>>;
  /** Remaining properties of an options-object argument of a derived (wrapper) call. */
  extra?: Record<string, StaticValue>;
  /** Wrapper functions followed to reach the sink, outermost first. */
  via?: string[];
  /** True when the key argument is dynamic. */
  unresolved?: boolean;
  /** Enclosing function index within the module. */
  fn?: number;
  /** True when the receiver was matched by name rather than by import. */
  byName?: boolean;
}

/**
 * How code takes part in a reference entity. The engine pairs links by entity
 * (contract ↔ handler ↔ caller), builds protocol edges, and traces flows from them.
 */
export interface EntityLink {
  entity: Id;
  role: "define" | "handle" | "call" | "emit" | "subscribe" | "read" | "write" | "spawn";
  source: SourceRef;
  /** Defaults to the workspace that owns `source.path`. */
  workspace?: Id;
  /** Handler implementation, when known (used by the flow tracer). */
  handler?: StaticValue;
  /** Enclosing function index of the call site, when known. */
  fn?: number;
  /**
   * Calls made by the handler, in source order, for languages the engine does not evaluate itself
   * (the flow tracer follows them instead of the JS/TS program). An empty list means the handler
   * was found and makes no traceable calls.
   */
  calls?: TraceCall[];
}

/** One call made inside a handler (see {@link EntityLink.calls}). */
export interface TraceCall {
  /** Call site. */
  source: SourceRef;
  /** Definition of the called function, when it was resolved. */
  target?: SourceRef;
  /** Called function, for step titles. */
  name?: string;
  /** Nesting below the handler: 0 for calls in the handler body, 1 for calls inside those callees, ... */
  depth?: number;
}

/** A file-level import between two analyzed files (see {@link LinkCtx.addImport}). */
export interface FileImportInput {
  /** Repository-relative path of the importing file. */
  from: string;
  /** Repository-relative path of the imported file. */
  to: string;
  line?: number;
}

interface PhaseCtx {
  readonly config: ResolvedConfig;
  /** Absolute path of the analyzed checkout. */
  readonly repoRoot: string;
  emit(fact: FactInput): void;
  report(diagnostic: Omit<Diagnostic, "extractor">): void;
}

/** Context for the per-workspace phase. */
export interface WorkspaceCtx extends PhaseCtx {
  readonly workspace: Workspace;
  /** Reads a file by repository-relative path. */
  readFile(path: string): Promise<string>;
  /** Lists repository-relative files of this workspace matching `patterns` (sorted). */
  listFiles(patterns: readonly string[]): Promise<string[]>;
}

/** Context for the per-file phase. */
export interface FileCtx extends PhaseCtx {
  readonly workspace: Workspace;
  /** Repository-relative POSIX path. */
  readonly path: string;
  readonly language: FileLanguage;
  readonly text: string;
}

/** Context for workspace discovery, run once before every other phase. */
export interface DiscoverCtx {
  readonly config: ResolvedConfig;
  readonly repoRoot: string;
  /** Repository-relative paths of every tracked file (before exclusions), sorted. */
  readonly files: readonly string[];
  readFile(path: string): Promise<string>;
  report(diagnostic: Omit<Diagnostic, "extractor">): void;
}

/** Context for the link phase, run once after every fact has been collected. */
export interface LinkCtx {
  readonly config: ResolvedConfig;
  readonly facts: ReadonlyFactStore;
  readonly workspaces: readonly Workspace[];
  /** Cross-module view of analyzed JS/TS modules (absent when none were analyzed). */
  readonly program?: ProgramView;
  /** Repository-relative paths of analyzed files, sorted. */
  readonly files: readonly string[];
  /** Entities emitted by extractors that ran earlier in the link phase. */
  readonly entities?: readonly RefEntity[];
  /** Entity links emitted by extractors that ran earlier in the link phase. */
  readonly links?: readonly EntityLink[];
  /** Workspace owning a repository-relative path. */
  workspaceOf(path: string): Id | undefined;
  readFile(path: string): Promise<string>;
  addEntity(entity: RefEntity): void;
  addLink(link: EntityLink): void;
  addNode(node: GraphNode): void;
  addEdge(edge: GraphEdge): void;
  addFlow(flow: Flow): void;
  /** Records a deterministic finding candidate to be filtered through the snapshot's hard gates. */
  addFinding?(finding: FindingCandidate): void;
  /** Records a statically evidenced state machine for the snapshot IR. */
  addStateMachine?(machine: StateMachine): void;
  /** Records a statically evidenced feature flag or settings toggle for the snapshot IR. */
  addFeatureFlag?(flag: FeatureFlag): void;
  /**
   * Records an import between two analyzed files, for languages the engine does not parse itself
   * (e.g. Rust `use` paths). Imports become workspace and module edges exactly like JS/TS imports.
   */
  addImport(edge: FileImportInput): void;
  report(diagnostic: Omit<Diagnostic, "extractor">): void;
}

/**
 * An Everdoc extractor plugin. Phases run in order — `workspace` for each
 * workspace, `file` (and `sinks`) for each matching file, then `link` once —
 * and every phase is optional.
 */
export interface Extractor {
  /** Unique kebab-case name, e.g. `electron-ipc`. */
  name: string;
  version?: string;
  description?: string;
  /** Whether the extractor runs unless disabled in config. Defaults to `true`. */
  enabledByDefault?: boolean;
  /** Globs (relative to each workspace) selecting files for `file` and `sinks`. */
  files?: readonly string[];
  sinks?: readonly Sink[];
  /**
   * Discovers workspaces (packages) before any other phase. Results of every extractor are
   * merged in extractor order, so polyglot repositories get their JS/TS packages, Cargo crates,
   * and Swift apps side by side; when two extractors report the same directory the first wins.
   * When none reports anything, the repository root is one workspace.
   */
  discover?(ctx: DiscoverCtx): Workspace[] | Promise<Workspace[]>;
  workspace?(ctx: WorkspaceCtx): void | Promise<void>;
  file?(ctx: FileCtx): void | Promise<void>;
  link?(ctx: LinkCtx): void | Promise<void>;
}

const NAME_PATTERN = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;

/** Error thrown for malformed extractor definitions. */
export class ExtractorDefinitionError extends Error {
  constructor(name: string, problems: string[]) {
    super(`Invalid extractor "${name}": ${problems.join("; ")}`);
    this.name = "ExtractorDefinitionError";
  }
}

/** Returns the problems with an extractor definition (empty when valid). */
export function checkExtractor(extractor: Extractor): string[] {
  const problems: string[] = [];
  if (typeof extractor.name !== "string" || !NAME_PATTERN.test(extractor.name)) {
    problems.push("name must be kebab-case (e.g. `electron-ipc`)");
  }
  const hasWork =
    typeof extractor.discover === "function" ||
    typeof extractor.workspace === "function" ||
    typeof extractor.file === "function" ||
    typeof extractor.link === "function" ||
    (extractor.sinks?.length ?? 0) > 0;
  if (!hasWork) problems.push("must define at least one of `discover`, `workspace`, `file`, `link`, or `sinks`");
  if (extractor.files !== undefined && extractor.files.length === 0) {
    problems.push("`files` must not be empty when set");
  }
  const sinkIds = new Set<string>();
  for (const sink of extractor.sinks ?? []) {
    if (!sink.id) problems.push("every sink needs an `id`");
    else if (sinkIds.has(sink.id)) problems.push(`duplicate sink id "${sink.id}"`);
    sinkIds.add(sink.id);
    if (!sink.callee) problems.push(`sink "${sink.id}" needs a \`callee\``);
    if (!sink.fact) problems.push(`sink "${sink.id}" needs a \`fact\` type`);
    const indices = new Set<number>();
    for (const arg of sink.args ?? []) {
      if (!Number.isInteger(arg.index) || arg.index < 0) {
        problems.push(`sink "${sink.id}" has an invalid arg index ${String(arg.index)}`);
      } else if (indices.has(arg.index) && arg.property === undefined) {
        problems.push(`sink "${sink.id}" maps arg ${arg.index} more than once`);
      }
      indices.add(arg.index);
    }
    if (sink.match === "member" && (sink.args?.length ?? 0) > 0) {
      problems.push(`sink "${sink.id}" uses match "member", which takes no args`);
    }
  }
  return problems;
}

/**
 * Type-checks and validates an extractor definition. Fills `files` with
 * {@link DEFAULT_SOURCE_FILES} when the extractor has a `file` hook or sinks but
 * no explicit `files`. Throws {@link ExtractorDefinitionError} when invalid.
 */
export function defineExtractor<E extends Extractor>(extractor: E): E & Pick<Extractor, "files"> {
  const problems = checkExtractor(extractor);
  if (problems.length > 0) throw new ExtractorDefinitionError(String(extractor.name), problems);
  const needsFiles = typeof extractor.file === "function" || (extractor.sinks?.length ?? 0) > 0;
  if (needsFiles && extractor.files === undefined) {
    return { ...extractor, files: DEFAULT_SOURCE_FILES };
  }
  return extractor;
}
