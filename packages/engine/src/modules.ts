import { existsSync } from "node:fs";
import { join, posix, relative } from "node:path";
import type { Id } from "@groundtruth/ir";
import { ResolverFactory } from "oxc-resolver";
import { packageNameOf } from "@groundtruth/sdk";

export interface WorkspacePackage {
  id: Id;
  name: string;
  /** Repository-relative directory (`.` for the root). */
  path: string;
  manifest: Record<string, unknown>;
}

const EXTENSIONS = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"];
const JS_TO_TS: Record<string, string[]> = {
  ".js": [".ts", ".tsx", ".js", ".jsx"],
  ".jsx": [".tsx", ".jsx"],
  ".mjs": [".mts", ".mjs"],
  ".cjs": [".cts", ".cjs"],
};
const CONDITIONS = ["source", "@groundtruth/source", "development", "import", "module", "browser", "node", "types", "default", "require"];

/**
 * Resolves import specifiers to analyzed modules: relative paths against the
 * analyzed file set (with TS extension aliasing), workspace packages through
 * their `package.json` `exports`/`main` (mapping `dist` back to `src`), and
 * tsconfig `paths` aliases with oxc-resolver. Everything else is external.
 */
export class ModuleResolver {
  private readonly byName = new Map<string, WorkspacePackage>();
  private readonly cache = new Map<string, string | null>();
  private readonly resolvers = new Map<string, ResolverFactory | null>();
  private readonly sortedWorkspaces: WorkspacePackage[];

  constructor(
    private readonly files: ReadonlySet<string>,
    workspaces: readonly WorkspacePackage[],
    private readonly treeDir: string,
  ) {
    for (const workspace of workspaces) this.byName.set(workspace.name, workspace);
    this.sortedWorkspaces = [...workspaces].sort((a, b) => b.path.length - a.path.length);
  }

  /** Package names of every workspace. */
  get packageNames(): string[] {
    return [...this.byName.keys()].sort();
  }

  workspaceOf(path: string): WorkspacePackage | undefined {
    for (const workspace of this.sortedWorkspaces) {
      if (workspace.path === "." || path === workspace.path || path.startsWith(`${workspace.path}/`)) return workspace;
    }
    return undefined;
  }

  isWorkspacePackage(specifier: string): boolean {
    const name = packageNameOf(specifier);
    return name !== undefined && this.byName.has(name);
  }

  resolve(from: string, specifier: string): string | undefined {
    const key = `${from}\0${specifier}`;
    const cached = this.cache.get(key);
    if (cached !== undefined) return cached ?? undefined;
    const result = this.resolveUncached(from, specifier);
    this.cache.set(key, result ?? null);
    return result;
  }

  private resolveUncached(from: string, specifier: string): string | undefined {
    const clean = specifier.split("?")[0] as string;
    if (clean.startsWith(".")) return this.resolvePath(posix.join(posix.dirname(from), clean));
    if (clean.startsWith("/")) return undefined;
    const name = packageNameOf(clean);
    if (name !== undefined) {
      const workspace = this.byName.get(name);
      if (workspace) return this.resolveWorkspace(workspace, clean.slice(name.length));
    }
    if (clean.startsWith("node:")) return undefined;
    return this.resolveAlias(from, clean);
  }

  /** Resolves a repository-relative path with extension and index fallbacks. */
  resolvePath(path: string): string | undefined {
    const normalized = posix.normalize(path).replace(/^\.\//, "");
    if (this.files.has(normalized)) return normalized;
    const ext = posix.extname(normalized);
    const aliases = JS_TO_TS[ext];
    if (aliases) {
      const stem = normalized.slice(0, -ext.length);
      for (const alias of aliases) if (this.files.has(stem + alias)) return stem + alias;
    }
    for (const extension of EXTENSIONS) if (this.files.has(normalized + extension)) return normalized + extension;
    for (const extension of EXTENSIONS) {
      const index = `${normalized}/index${extension}`;
      if (this.files.has(index)) return index;
    }
    return undefined;
  }

  private resolveWorkspace(workspace: WorkspacePackage, subpath: string): string | undefined {
    const base = workspace.path === "." ? "" : `${workspace.path}/`;
    const exportsField = workspace.manifest["exports"];
    const entry = subpath === "" ? "." : `.${subpath}`;
    const targets: string[] = [];
    if (exportsField !== undefined) targets.push(...exportTargets(exportsField, entry));
    if (subpath === "") {
      for (const field of ["source", "module", "main", "types", "typings"]) {
        const value = workspace.manifest[field];
        if (typeof value === "string") targets.push(value);
      }
      targets.push("./src/index", "./index", "./src/main", "./lib/index");
    } else {
      targets.push(`.${subpath}`, `./src${subpath}`);
    }
    for (const target of targets) {
      const resolved = this.resolvePath(base + target.replace(/^\.\//, ""));
      if (resolved) return resolved;
      const fromDist = target.replace(/^\.?\/?(dist|build|lib|out)\//, "./src/").replace(/\.d\.(m|c)?ts$/, ".$1ts").replace(/\.d\.ts$/, ".ts");
      if (fromDist !== target) {
        const mapped = this.resolvePath(base + fromDist.replace(/^\.\//, ""));
        if (mapped) return mapped;
      }
    }
    return undefined;
  }

  private resolveAlias(from: string, specifier: string): string | undefined {
    const workspace = this.workspaceOf(from);
    const tsconfigDir = workspace ? workspace.path : ".";
    let resolver = this.resolvers.get(tsconfigDir);
    if (resolver === undefined) {
      const configFile = join(this.treeDir, tsconfigDir, "tsconfig.json");
      resolver = existsSync(configFile)
        ? new ResolverFactory({
            tsconfig: { configFile, references: "auto" },
            extensions: EXTENSIONS,
            extensionAlias: { ".js": [".ts", ".tsx", ".js"], ".mjs": [".mts", ".mjs"] },
            conditionNames: CONDITIONS,
            mainFields: ["module", "main"],
          })
        : null;
      this.resolvers.set(tsconfigDir, resolver);
    }
    if (!resolver) return undefined;
    try {
      const result = resolver.sync(join(this.treeDir, posix.dirname(from)), specifier);
      if (!result.path) return undefined;
      const rel = relative(this.treeDir, result.path).split("\\").join("/");
      if (rel.startsWith("..")) return undefined;
      return this.files.has(rel) ? rel : this.resolvePath(rel);
    } catch {
      return undefined;
    }
  }
}

/** Candidate targets of a `package.json#exports` entry, in condition order. */
function exportTargets(field: unknown, entry: string): string[] {
  if (typeof field === "string") return entry === "." ? [field] : [];
  if (Array.isArray(field)) return field.flatMap((item) => exportTargets(item, entry));
  if (typeof field !== "object" || field === null) return [];
  const record = field as Record<string, unknown>;
  const keys = Object.keys(record);
  const isSubpathMap = keys.some((key) => key.startsWith("."));
  if (!isSubpathMap) return entry === "." ? conditionTargets(record) : [];
  if (record[entry] !== undefined) return conditionTargets(record[entry]);
  for (const key of keys.filter((k) => k.includes("*")).sort((a, b) => b.length - a.length)) {
    const [prefix, suffix] = key.split("*") as [string, string];
    if (entry.startsWith(prefix) && entry.endsWith(suffix)) {
      const star = entry.slice(prefix.length, entry.length - suffix.length);
      return conditionTargets(record[key]).map((target) => target.split("*").join(star));
    }
  }
  return [];
}

function conditionTargets(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) return value.flatMap(conditionTargets);
  if (typeof value !== "object" || value === null) return [];
  const record = value as Record<string, unknown>;
  const out: string[] = [];
  for (const condition of CONDITIONS) if (record[condition] !== undefined) out.push(...conditionTargets(record[condition]));
  return out;
}
