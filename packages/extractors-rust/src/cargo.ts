import { posix } from "node:path";
import { makeEntityId, type Role, type Runtime, type SourceRef, type Workspace } from "@everdoc/ir";
import { defineExtractor, type DiscoverCtx } from "@everdoc/sdk";
import picomatch from "picomatch";
import { parse as parseToml } from "smol-toml";

/** The parts of a `Cargo.toml` Everdoc reads. */
export interface CargoManifest {
  package?: {
    name: string;
    version?: string;
    description?: string;
    publish: boolean;
    /** Build script path, when one exists. */
    build?: string;
  };
  workspace?: {
    members: string[];
    exclude: string[];
    /** `[workspace.dependencies]` entries with a local `path`. */
    pathDependencies: Map<string, string>;
    version?: string;
    description?: string;
    publish?: boolean;
  };
  lib?: { name?: string; path?: string; crateTypes: string[]; procMacro: boolean };
  bins: Array<{ name?: string; path?: string; requiredFeatures: string[] }>;
  /** Dependencies by crate name (renamed dependencies use their `package`). */
  dependencies: Map<string, { path?: string; workspace?: boolean; optional?: boolean }>;
  defaultFeatures: string[];
  /** True when the manifest inherits `version`/`description`/`publish` from the workspace. */
  inherits: { version: boolean; description: boolean; publish: boolean };
}

type Table = Record<string, unknown>;

function table(value: unknown): Table | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Table) : undefined;
}

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

function inherited(value: unknown): boolean {
  return table(value)?.["workspace"] === true;
}

/** Parses a `Cargo.toml`. Throws on invalid TOML. */
export function parseCargoManifest(text: string): CargoManifest {
  const doc = parseToml(text) as Table;
  const out: CargoManifest = { bins: [], dependencies: new Map(), defaultFeatures: [], inherits: { version: false, description: false, publish: false } };
  const pkg = table(doc["package"]);
  if (pkg && typeof pkg["name"] === "string") {
    out.package = { name: pkg["name"], publish: pkg["publish"] !== false };
    if (typeof pkg["version"] === "string") out.package.version = pkg["version"];
    if (typeof pkg["description"] === "string") out.package.description = pkg["description"];
    if (typeof pkg["build"] === "string") out.package.build = pkg["build"];
    out.inherits = { version: inherited(pkg["version"]), description: inherited(pkg["description"]), publish: inherited(pkg["publish"]) };
    if (Array.isArray(pkg["publish"])) out.package.publish = (pkg["publish"] as unknown[]).length > 0;
  }
  const ws = table(doc["workspace"]);
  if (ws) {
    const pathDependencies = new Map<string, string>();
    for (const [name, spec] of Object.entries(table(ws["dependencies"]) ?? {})) {
      const path = table(spec)?.["path"];
      if (typeof path === "string") pathDependencies.set(String(table(spec)?.["package"] ?? name), path);
    }
    out.workspace = { members: strings(ws["members"]), exclude: strings(ws["exclude"]), pathDependencies };
    const wsPkg = table(ws["package"]);
    if (typeof wsPkg?.["version"] === "string") out.workspace.version = wsPkg["version"];
    if (typeof wsPkg?.["description"] === "string") out.workspace.description = wsPkg["description"];
    if (wsPkg?.["publish"] !== undefined) out.workspace.publish = wsPkg["publish"] !== false && !(Array.isArray(wsPkg["publish"]) && wsPkg["publish"].length === 0);
  }
  const lib = table(doc["lib"]);
  if (lib) {
    out.lib = { crateTypes: strings(lib["crate-type"] ?? lib["crate_type"]), procMacro: lib["proc-macro"] === true || lib["proc_macro"] === true };
    if (typeof lib["name"] === "string") out.lib.name = lib["name"];
    if (typeof lib["path"] === "string") out.lib.path = lib["path"];
  }
  for (const bin of Array.isArray(doc["bin"]) ? (doc["bin"] as unknown[]) : []) {
    const entry = table(bin);
    if (!entry) continue;
    const target: CargoManifest["bins"][number] = { requiredFeatures: strings(entry["required-features"]) };
    if (typeof entry["name"] === "string") target.name = entry["name"];
    if (typeof entry["path"] === "string") target.path = entry["path"];
    out.bins.push(target);
  }
  const addDeps = (value: unknown) => {
    for (const [key, spec] of Object.entries(table(value) ?? {})) {
      const entry = table(spec);
      const name = typeof entry?.["package"] === "string" ? (entry["package"] as string) : key;
      const dep: { path?: string; workspace?: boolean; optional?: boolean } = {};
      if (typeof entry?.["path"] === "string") dep.path = entry["path"] as string;
      if (entry?.["workspace"] === true) dep.workspace = true;
      if (entry?.["optional"] === true) dep.optional = true;
      out.dependencies.set(name, dep);
    }
  };
  addDeps(doc["dependencies"]);
  addDeps(doc["build-dependencies"]);
  for (const target of Object.values(table(doc["target"]) ?? {})) {
    addDeps(table(target)?.["dependencies"]);
    addDeps(table(target)?.["build-dependencies"]);
  }
  out.defaultFeatures = strings(table(doc["features"])?.["default"]);
  return out;
}

/** Library crate name used in Rust paths: `[lib] name` or the package name with `-` → `_`. */
export function libName(manifest: CargoManifest): string {
  return manifest.lib?.name ?? (manifest.package?.name ?? "").replace(/-/g, "_");
}

/** Binary targets that build by default (`required-features` all among the default features). */
export function defaultBins(manifest: CargoManifest, dir: string, files: ReadonlySet<string>): Array<{ name: string; path: string }> {
  const base = dir === "." ? "" : `${dir}/`;
  const pkg = manifest.package?.name ?? "";
  const out = new Map<string, { name: string; path: string }>();
  const defaults = new Set(manifest.defaultFeatures);
  const enabled = (features: readonly string[]) => features.every((feature) => defaults.has(feature));
  for (const bin of manifest.bins) {
    if (!enabled(bin.requiredFeatures)) continue;
    const name = bin.name ?? pkg;
    const path = bin.path ? posix.normalize(base + bin.path) : files.has(`${base}src/bin/${name}.rs`) ? `${base}src/bin/${name}.rs` : `${base}src/main.rs`;
    out.set(path, { name, path });
  }
  // Auto-discovered targets: `src/main.rs` (named after the package) and `src/bin/*.rs`.
  if (files.has(`${base}src/main.rs`) && ![...out.values()].some((bin) => bin.path === `${base}src/main.rs`) && !manifest.bins.some((bin) => (bin.path ? posix.normalize(base + bin.path) : "") === `${base}src/main.rs`)) {
    out.set(`${base}src/main.rs`, { name: pkg, path: `${base}src/main.rs` });
  }
  for (const file of files) {
    const match = file.startsWith(`${base}src/bin/`) ? /^src\/bin\/([^/]+?)(?:\.rs|\/main\.rs)$/.exec(file.slice(base.length)) : null;
    if (!match || out.has(file)) continue;
    const declared = manifest.bins.find((bin) => (bin.name ?? "") === match[1]);
    if (declared) continue;
    out.set(file, { name: match[1] as string, path: file });
  }
  return [...out.values()].sort((a, b) => (a.path < b.path ? -1 : 1));
}

const CLI_DEPS = ["clap", "structopt", "argh", "pico-args", "lexopt", "gumdrop", "bpaf"];
const SERVER_DEPS = ["axum", "actix-web", "rocket", "warp", "poem", "salvo", "tide", "tonic", "hyper", "jsonrpsee", "tarpc", "tower-lsp", "rmcp"];
const CONTRACT_NAME = /(^|[-_])(proto|protos|protocol|protocols|types|api-types|contracts?|schemas?|wire|messages?|interfaces?|model|models|spec)$/;
const TOOLING_NAME = /(^|[-_])(xtask|tasks|build-tools?|codegen|bench(es)?|fuzz|tools?|scripts?)$/;
const TEST_NAME = /(^|[-_])(test-?utils|testkit|test-support|fixtures|tests?|e2e)$/;
const SERVER_NAME = /(^|[-_])(server|daemon|service|proxy|gateway|worker|backend|api|relay|broker)$/;

/** Role and runtimes of a crate from its manifest alone (no code is read). */
export function classifyCrate(manifest: CargoManifest, bins: readonly unknown[]): { role: Role; runtimes: Runtime[] } {
  const name = manifest.package?.name ?? "";
  const deps = new Set(manifest.dependencies.keys());
  const crateTypes = new Set(manifest.lib?.crateTypes ?? []);
  const ffi = crateTypes.has("cdylib") || crateTypes.has("staticlib");
  const wasm = deps.has("wasm-bindgen") || deps.has("wasm-bindgen-futures") || deps.has("js-sys") || deps.has("web-sys") || /(^|[-_])wasm($|[-_])/.test(name);
  const runtimes: Runtime[] = ffi ? [wasm ? "wasm" : "native"] : wasm && crateTypes.size === 0 && deps.has("wasm-bindgen") ? ["wasm"] : ["rust"];
  if (TEST_NAME.test(name)) return { role: "test", runtimes };
  if (TOOLING_NAME.test(name) || manifest.lib?.procMacro) return { role: "tooling", runtimes };
  if (ffi || (runtimes[0] === "wasm" && deps.has("wasm-bindgen"))) return { role: "adapter", runtimes };
  if (bins.length > 0) {
    const server = SERVER_DEPS.some((dep) => deps.has(dep)) || SERVER_NAME.test(name);
    if (!server && CLI_DEPS.some((dep) => deps.has(dep))) return { role: "cli", runtimes };
    return { role: "app", runtimes };
  }
  if (CONTRACT_NAME.test(name)) return { role: "contracts", runtimes };
  return { role: "library", runtimes };
}

async function readManifest(ctx: DiscoverCtx, path: string): Promise<CargoManifest | undefined> {
  try {
    return parseCargoManifest(await ctx.readFile(path));
  } catch (error) {
    ctx.report({ code: "cargo/invalid-manifest", severity: "warning", message: (error as Error).message.split("\n")[0] as string, source: { path } });
    return undefined;
  }
}

/**
 * Discovers Cargo crates: members of every `[workspace]` (globs such as `crates/*`, minus
 * `exclude`) and standalone packages (e.g. a Tauri `src-tauri/`), with internal dependencies
 * (`path = ...` and `workspace = true` entries), entrypoints (`[lib]`, `[[bin]]`, `src/main.rs`,
 * `src/bin/*.rs`), and a role and runtime classified from the manifest (`cdylib` → `wasm`/`native`).
 */
export const cargoWorkspacesExtractor = defineExtractor({
  name: "cargo-workspaces",
  version: "1",
  description: "Cargo workspaces and crates with internal dependencies, targets, roles, and runtimes",
  async discover(ctx) {
    const manifestPaths = ctx.files.filter((file) => file === "Cargo.toml" || file.endsWith("/Cargo.toml"));
    if (manifestPaths.length === 0) return [];
    const fileSet = new Set(ctx.files);
    const manifests = new Map<string, CargoManifest>();
    for (const path of manifestPaths.sort()) {
      const manifest = await readManifest(ctx, path);
      if (manifest) manifests.set(posix.dirname(path), manifest);
    }
    // Workspace roots and the crates they own.
    const owner = new Map<string, string>();
    for (const [root, manifest] of manifests) {
      if (!manifest.workspace) continue;
      const base = root === "." ? "" : `${root}/`;
      const include = manifest.workspace.members.length > 0 ? picomatch(manifest.workspace.members.map((glob) => posix.normalize(base + glob.replace(/\/+$/, "")))) : () => false;
      const exclude = manifest.workspace.exclude.length > 0 ? picomatch(manifest.workspace.exclude.map((glob) => posix.normalize(base + glob.replace(/\/+$/, "")))) : () => false;
      for (const [dir, member] of manifests) {
        if (!member.package) continue;
        if (dir === root || (include(dir) && !exclude(dir))) owner.set(dir, root);
      }
    }
    // Standalone packages: not a member of any workspace and not nested in another crate.
    const crates = [...manifests.entries()].filter(([dir, manifest]) => manifest.package && (owner.has(dir) || ![...manifests.keys()].some((other) => other !== dir && other !== "." && dir.startsWith(`${other}/`) && manifests.get(other)?.package)));
    const byName = new Map<string, string>();
    for (const [dir, manifest] of crates) byName.set(manifest.package?.name as string, dir);
    const dirToName = new Map(crates.map(([dir, manifest]) => [dir, manifest.package?.name as string]));

    const workspaces: Workspace[] = [];
    for (const [dir, manifest] of crates) {
      const pkg = manifest.package as NonNullable<CargoManifest["package"]>;
      const root = owner.get(dir);
      const rootManifest = root !== undefined ? manifests.get(root) : undefined;
      const internal = new Set<string>();
      const external = new Set<string>();
      for (const [dep, spec] of manifest.dependencies) {
        let target: string | undefined;
        if (spec.path) target = posix.normalize(`${dir === "." ? "" : `${dir}/`}${spec.path}`);
        else if (spec.workspace && rootManifest?.workspace?.pathDependencies.has(dep)) target = posix.normalize(`${root === "." ? "" : `${root}/`}${rootManifest.workspace.pathDependencies.get(dep)}`);
        const name = target !== undefined ? dirToName.get(target) : byName.has(dep) && (spec.workspace || spec.path) ? dep : undefined;
        if (name && name !== pkg.name) internal.add(name);
        else if (!name) external.add(dep);
      }
      const bins = defaultBins(manifest, dir, fileSet);
      const base = dir === "." ? "" : `${dir}/`;
      const entrypoints: SourceRef[] = [];
      const libPath = manifest.lib?.path ? posix.normalize(base + manifest.lib.path) : `${base}src/lib.rs`;
      const libraryEntrypoint: SourceRef | undefined = fileSet.has(libPath) ? { path: libPath, symbol: libName(manifest) } : undefined;
      if (libraryEntrypoint) entrypoints.push(libraryEntrypoint);
      for (const bin of bins) if (fileSet.has(bin.path)) entrypoints.push({ path: bin.path, symbol: bin.name });
      const { role, runtimes } = classifyCrate(manifest, bins);
      const workspace: Workspace = {
        id: makeEntityId("workspace", pkg.name),
        name: pkg.name,
        path: dir,
        role,
        runtimes,
        dependencies: [...internal].sort().map((name) => makeEntityId("workspace", name)),
        entrypoints,
        ...(libraryEntrypoint ? { libraryEntrypoint } : {}),
        manifest: { path: `${base}Cargo.toml` },
      };
      const version = manifest.inherits.version ? rootManifest?.workspace?.version : pkg.version;
      const description = manifest.inherits.description ? rootManifest?.workspace?.description : pkg.description;
      const publish = manifest.inherits.publish ? rootManifest?.workspace?.publish : pkg.publish;
      if (version) workspace.version = version;
      if (description) workspace.description = description;
      if (publish === false) workspace.private = true;
      if (external.size > 0) workspace.externalDependencies = [...external].sort();
      workspaces.push(workspace);
    }
    return workspaces.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  },
});
