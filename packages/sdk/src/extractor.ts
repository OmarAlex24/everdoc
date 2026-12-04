import type { Diagnostic, Flow, GraphEdge, GraphNode, RefEntity, RefEntityKind, Workspace } from "@groundtruth/ir";
import type { ResolvedConfig } from "./config.js";
import type { FactInput, ReadonlyFactStore } from "./facts.js";

/** Glob patterns used for `file()` hooks and sinks when an extractor sets no `files`. */
export const DEFAULT_SOURCE_FILES: readonly string[] = ["**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}"];

export type FileLanguage = "ts" | "tsx" | "js" | "jsx" | "json" | "markdown" | "yaml" | "toml" | "other";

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
  /** Module the callee is imported from (e.g. `electron`, `node:child_process`). Omit for globals. */
  module?: string;
  /** Dotted access path from the import or global, e.g. `ipcMain.handle`, `process.env`. */
  callee: string;
  /** `call` (default): `f(...)`; `new`: `new F(...)`; `member`: `obj.KEY` / `obj["KEY"]` reads. */
  match?: "call" | "new" | "member";
  args?: SinkArg[];
  /** Fact type emitted for each match. */
  fact: string;
  /** Entity kind the default linker should create from matches. */
  entity?: RefEntityKind;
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

/** Context for the link phase, run once after every fact has been collected. */
export interface LinkCtx {
  readonly config: ResolvedConfig;
  readonly facts: ReadonlyFactStore;
  readonly workspaces: readonly Workspace[];
  addEntity(entity: RefEntity): void;
  addNode(node: GraphNode): void;
  addEdge(edge: GraphEdge): void;
  addFlow(flow: Flow): void;
  report(diagnostic: Omit<Diagnostic, "extractor">): void;
}

/**
 * A Groundtruth extractor plugin. Phases run in order — `workspace` for each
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
    typeof extractor.workspace === "function" ||
    typeof extractor.file === "function" ||
    typeof extractor.link === "function" ||
    (extractor.sinks?.length ?? 0) > 0;
  if (!hasWork) problems.push("must define at least one of `workspace`, `file`, `link`, or `sinks`");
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
