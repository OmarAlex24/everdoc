import { posix } from "node:path";
import { makeEntityId, type SourceRef, type Workspace } from "@groundtruth/ir";
import { defineExtractor, type DiscoverCtx } from "@groundtruth/sdk";
import picomatch from "picomatch";
import { parse as parseYaml } from "yaml";

interface Manifest {
  name?: string;
  version?: string;
  private?: boolean;
  description?: string;
  workspaces?: string[] | { packages?: string[] };
  bin?: string | Record<string, string>;
  main?: string;
  module?: string;
  types?: string;
  source?: string;
  exports?: unknown;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
}

async function readJson(ctx: DiscoverCtx, path: string): Promise<Manifest | undefined> {
  try {
    return JSON.parse(await ctx.readFile(path)) as Manifest;
  } catch {
    return undefined;
  }
}

/** Workspace globs from `pnpm-workspace.yaml` or `package.json#workspaces` (npm/yarn/bun). */
async function workspaceGlobs(ctx: DiscoverCtx, root: Manifest | undefined): Promise<string[]> {
  if (ctx.files.includes("pnpm-workspace.yaml")) {
    try {
      const yaml = parseYaml(await ctx.readFile("pnpm-workspace.yaml")) as { packages?: string[] } | null;
      if (yaml?.packages && yaml.packages.length > 0) return yaml.packages;
    } catch (error) {
      ctx.report({ code: "workspaces/invalid-yaml", severity: "warning", message: (error as Error).message, source: { path: "pnpm-workspace.yaml" } });
    }
  }
  const field = root?.workspaces;
  if (Array.isArray(field)) return field;
  if (field && Array.isArray(field.packages)) return field.packages;
  return [];
}

/** Maps a manifest entry (e.g. `./dist/index.js`) to an analyzed source file when possible. */
function entrySource(dir: string, target: string, files: ReadonlySet<string>): SourceRef | undefined {
  const base = dir === "." ? "" : `${dir}/`;
  const clean = posix.normalize(base + target.replace(/^\.\//, ""));
  if (clean.startsWith("..")) return undefined;
  const candidates = [clean];
  const stem = clean.replace(/\.[cm]?jsx?$/, "").replace(/\.d\.[cm]?ts$/, "");
  const srcStem = stem.replace(new RegExp(`^(${base.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")})(dist|build|lib|out)/`), "$1src/");
  for (const candidateStem of [stem, srcStem]) for (const ext of [".ts", ".tsx", ".mts", ".js", ".mjs", ".cjs"]) candidates.push(candidateStem + ext);
  const found = candidates.find((candidate) => files.has(candidate));
  return found ? { path: found } : undefined;
}

function exportEntries(field: unknown): string[] {
  if (typeof field === "string") return [field];
  if (Array.isArray(field)) return field.flatMap(exportEntries);
  if (field && typeof field === "object") {
    const record = field as Record<string, unknown>;
    if (record["."] !== undefined) return exportEntries(record["."]);
    for (const condition of ["source", "import", "default", "types", "require", "node"]) {
      if (record[condition] !== undefined) return exportEntries(record[condition]);
    }
  }
  return [];
}

/**
 * Discovers workspaces from `pnpm-workspace.yaml` or `package.json#workspaces`
 * (falling back to the root package), with internal dependencies, external
 * dependencies, and entrypoints from `bin`, `exports`, and `main`.
 */
export const workspacesExtractor = defineExtractor({
  name: "workspaces",
  version: "1",
  description: "Workspaces from pnpm-workspace.yaml / package.json#workspaces with internal deps and entrypoints",
  async discover(ctx) {
    const root = ctx.files.includes("package.json") ? await readJson(ctx, "package.json") : undefined;
    const globs = await workspaceGlobs(ctx, root);
    const manifestPaths = ctx.files.filter((file) => file === "package.json" || file.endsWith("/package.json"));
    let dirs: string[];
    if (globs.length > 0) {
      const include = picomatch(globs.filter((glob) => !glob.startsWith("!")).map((glob) => glob.replace(/\/+$/, "")));
      const excludeGlobs = globs.filter((glob) => glob.startsWith("!")).map((glob) => glob.slice(1).replace(/\/+$/, ""));
      const exclude = excludeGlobs.length > 0 ? picomatch(excludeGlobs) : () => false;
      dirs = manifestPaths.map((path) => posix.dirname(path)).filter((dir) => dir !== "." && include(dir) && !exclude(dir));
    } else {
      dirs = root ? ["."] : [];
    }
    const fileSet = new Set(ctx.files);
    const manifests = new Map<string, Manifest>();
    for (const dir of dirs.sort()) {
      const manifest = await readJson(ctx, dir === "." ? "package.json" : `${dir}/package.json`);
      if (manifest) manifests.set(dir, manifest);
    }
    const nameOf = (dir: string, manifest: Manifest) => manifest.name ?? (dir === "." ? "root" : dir);
    const byName = new Map<string, string>();
    for (const [dir, manifest] of manifests) byName.set(nameOf(dir, manifest), dir);

    const workspaces: Workspace[] = [];
    for (const [dir, manifest] of manifests) {
      const name = nameOf(dir, manifest);
      const internal = new Set<string>();
      const external = new Set<string>();
      for (const field of ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"] as const) {
        for (const [dep] of Object.entries(manifest[field] ?? {})) {
          if (byName.has(dep) && dep !== name) internal.add(dep);
          else if (field !== "devDependencies" && !byName.has(dep)) external.add(dep);
        }
      }
      const entrypoints: SourceRef[] = [];
      const seen = new Set<string>();
      const addEntry = (target: string, symbol?: string) => {
        const ref = entrySource(dir, target, fileSet);
        if (!ref || seen.has(ref.path)) return;
        seen.add(ref.path);
        entrypoints.push(symbol ? { ...ref, symbol } : ref);
      };
      if (typeof manifest.bin === "string") addEntry(manifest.bin, name.replace(/^@[^/]+\//, ""));
      else for (const [command, target] of Object.entries(manifest.bin ?? {}).sort()) addEntry(target, command);
      for (const target of exportEntries(manifest.exports)) addEntry(target);
      for (const field of ["source", "module", "main"] as const) if (typeof manifest[field] === "string") addEntry(manifest[field] as string);

      const workspace: Workspace = {
        id: makeEntityId("workspace", name),
        name,
        path: dir,
        role: "unknown",
        runtimes: [],
        dependencies: [...internal].sort().map((dep) => makeEntityId("workspace", dep)),
        entrypoints,
        manifest: { path: dir === "." ? "package.json" : `${dir}/package.json` },
      };
      if (manifest.version) workspace.version = manifest.version;
      if (manifest.private !== undefined) workspace.private = manifest.private;
      if (manifest.description) workspace.description = manifest.description;
      if (external.size > 0) workspace.externalDependencies = [...external].sort();
      workspaces.push(workspace);
    }
    return workspaces.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  },
});
