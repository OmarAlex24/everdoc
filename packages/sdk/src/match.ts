/**
 * Callee/module pattern matching shared by the summarizer (to decide which
 * call sites are worth recording) and the program-level sink matcher.
 */

export interface CompiledSinkPattern {
  /** Module globs (`null` for globals such as `process.env`). */
  modules: readonly string[] | null;
  /** Callee segments, e.g. `["ipcMain", "handle"]` or `["**", "get"]`. */
  callee: readonly string[];
  byName: boolean;
}

/** Splits a dotted callee pattern. `import.meta.env` keeps `import.meta` as one segment. */
export function splitCallee(pattern: string): string[] {
  return pattern.replace(/^import\.meta/, "import\u0000meta").split(".").map((part) => part.replace("\u0000", "."));
}

export function compileSinkPattern(sink: {
  module?: string | readonly string[];
  callee: string;
  matchByName?: boolean;
}): CompiledSinkPattern {
  const callee = splitCallee(sink.callee);
  const exact = callee.every((segment) => segment !== "*" && segment !== "**");
  return {
    modules: sink.module === undefined ? null : typeof sink.module === "string" ? [sink.module] : [...sink.module],
    callee,
    byName: sink.matchByName !== false && exact && callee.length >= 2,
  };
}

const globCache = new Map<string, RegExp>();

/** True when an import specifier matches a module pattern (exact, package subpath, or glob). */
export function moduleMatches(pattern: string, module: string): boolean {
  if (pattern === module) return true;
  if (!pattern.includes("*")) return false;
  let regex = globCache.get(pattern);
  if (!regex) {
    const source = pattern
      .split("**")
      .map((part) => part.split("*").map(escapeRegExp).join("[^/]*"))
      .join(".*");
    regex = new RegExp(`^${source}$`);
    globCache.set(pattern, regex);
  }
  return regex.test(module);
}

function escapeRegExp(text: string): string {
  return text.replace(/[.+?^${}()|[\]\\]/g, "\\$&");
}

/** Segment glob match: `*` matches one segment, `**` zero or more. */
export function calleeMatches(pattern: readonly string[], path: readonly string[], pi = 0, si = 0): boolean {
  while (pi < pattern.length) {
    const segment = pattern[pi] as string;
    if (segment === "**") {
      if (pi === pattern.length - 1) return true;
      for (let k = si; k <= path.length; k++) if (calleeMatches(pattern, path, pi + 1, k)) return true;
      return false;
    }
    if (si >= path.length) return false;
    if (segment !== "*" && segment !== path[si]) return false;
    pi++;
    si++;
  }
  return si === path.length;
}

/**
 * Equivalent `(module, path)` spellings of an imported symbol: a namespace or
 * named import of a subpath is folded into its parent module, so
 * `effect/rpc/Rpc` + `make` also reads as `effect/rpc` + `Rpc.make` and
 * `effect` + `rpc.Rpc.make`.
 */
export function foldCandidates(module: string, path: readonly string[]): Array<[string, string[]]> {
  const out: Array<[string, string[]]> = [[module, [...path]]];
  if (module.startsWith(".") || module.startsWith("/")) return out;
  const parts = module.split("/");
  const minimum = module.startsWith("@") ? 2 : 1;
  for (let cut = parts.length - 1; cut >= minimum; cut--) {
    out.push([parts.slice(0, cut).join("/"), [...parts.slice(cut), ...path]]);
  }
  return out;
}

/** Bare package name of an import specifier (`@scope/pkg/sub` → `@scope/pkg`). */
export function packageNameOf(specifier: string): string | undefined {
  if (specifier.startsWith(".") || specifier.startsWith("/") || specifier.startsWith("#") || specifier.includes(":")) {
    return specifier.startsWith("node:") ? specifier : undefined;
  }
  const parts = specifier.split("/");
  return specifier.startsWith("@") ? parts.slice(0, 2).join("/") : parts[0];
}

/** True when an external `(module, path)` matches a compiled sink. */
export function externalMatches(sink: CompiledSinkPattern, module: string, path: readonly string[]): boolean {
  if (sink.modules === null) return false;
  for (const [candidateModule, candidatePath] of foldCandidates(module, path)) {
    for (const pattern of sink.modules) {
      if ((moduleMatches(pattern, candidateModule) || isSubpathOf(pattern, candidateModule)) && calleeMatches(sink.callee, candidatePath)) {
        return true;
      }
    }
  }
  return false;
}

/** A package pattern also matches its subpath imports when the path matches (`@modelcontextprotocol/sdk` vs `.../server/mcp.js`). */
function isSubpathOf(pattern: string, module: string): boolean {
  return !pattern.includes("*") && module.startsWith(`${pattern}/`);
}

/** True when a global access path (e.g. `process.env`) matches a compiled global sink. */
export function globalMatches(sink: CompiledSinkPattern, path: readonly string[]): boolean {
  return sink.modules === null && calleeMatches(sink.callee, path);
}

/** Name-based fallback: an unresolved receiver chain ending with the sink callee. */
export function nameMatches(sink: CompiledSinkPattern, path: readonly string[]): boolean {
  if (!sink.byName || path.length < sink.callee.length) return false;
  const offset = path.length - sink.callee.length;
  for (let i = 0; i < sink.callee.length; i++) if (sink.callee[i] !== path[offset + i]) return false;
  return true;
}

/**
 * True when a canonical callee name (`module#path`, see `calleeName`) matches
 * a sink-style pattern. `modules` `null` matches globals (`global#...`).
 */
export function matchCallee(name: string, modules: string | readonly string[] | null, callee: string): boolean {
  const index = name.lastIndexOf("#");
  if (index < 0) return false;
  const module = name.slice(0, index);
  const path = name.slice(index + 1).split(".").filter((part) => part !== "");
  const pattern = compileSinkPattern({ ...(modules === null ? {} : { module: modules }), callee });
  if (module === "global") return globalMatches(pattern, path);
  if (module === "?") return nameMatches(pattern, path);
  return externalMatches(pattern, module, path);
}
