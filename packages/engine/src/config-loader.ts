import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { resolveConfig, type EverdocConfig, type ResolvedConfig } from "@everdoc/sdk";
import { createJiti } from "jiti";
import { resolveLocalRepo } from "./repo.js";

export const CONFIG_FILE_NAMES = [
  "everdoc.config.ts",
  "everdoc.config.mts",
  "everdoc.config.js",
  "everdoc.config.mjs",
] as const;

export interface LoadedConfig {
  /** Absolute path of the config file. */
  path: string;
  raw: EverdocConfig;
  config: ResolvedConfig;
}

/** Finds `everdoc.config.*` in `cwd`. */
export function findConfig(cwd: string): string | undefined {
  for (const name of CONFIG_FILE_NAMES) {
    const candidate = resolve(cwd, name);
    if (existsSync(candidate)) return candidate;
  }
  return undefined;
}

/**
 * Loads and resolves an `everdoc.config.ts`. TypeScript is transpiled with
 * jiti; `@everdoc/sdk` (and the other `@everdoc/*` packages) always
 * resolve to the copies bundled with this engine, so a config can live in a
 * repository that has no `node_modules`.
 */
export async function loadConfig(path: string): Promise<LoadedConfig> {
  const absolute = resolve(path);
  if (!existsSync(absolute)) throw new Error(`Config not found: ${absolute}`);
  const jiti = createJiti(import.meta.url, {
    alias: everdocAliases(),
    moduleCache: false,
    fsCache: false,
    interopDefault: true,
  });
  const loaded = (await jiti.import(pathToFileURL(absolute).href, { default: true })) as EverdocConfig | undefined;
  if (!loaded || typeof loaded !== "object") {
    throw new Error(`Config ${absolute} must default-export defineConfig({...})`);
  }
  const explicitName = typeof loaded.repo === "object" && loaded.repo !== null && typeof loaded.repo.name === "string";
  const resolved = resolveLocalRepo(resolveConfig(loaded), dirname(absolute), { name: explicitName, title: typeof loaded.site?.title === "string" });
  const config = { ...resolved, site: resolveSiteFiles(resolved.site, dirname(absolute)), configDir: dirname(absolute) };
  return { path: absolute, raw: loaded, config };
}

/** Resolves `site.logo` and `site.ogImage` file paths against the config directory (URLs stay as they are). */
function resolveSiteFiles(site: ResolvedConfig["site"], baseDir: string): ResolvedConfig["site"] {
  const file = (value: string) => (/^https?:\/\//i.test(value) ? value : resolve(baseDir, value));
  return { ...site, ...(site.logo ? { logo: file(site.logo) } : {}), ...(site.ogImage ? { ogImage: file(site.ogImage) } : {}) };
}

function everdocAliases(): Record<string, string> {
  const aliases: Record<string, string> = {};
  for (const name of ["@everdoc/sdk", "@everdoc/ir"]) {
    const target = resolvePackageEntry(name);
    if (target) aliases[name] = target;
  }
  return aliases;
}

function resolvePackageEntry(name: string): string | undefined {
  try {
    const resolved = import.meta.resolve(name);
    if (resolved.startsWith("file:")) return fileURLToPath(resolved);
  } catch {
    // Fall through to the monorepo layout below.
  }
  const here = dirname(fileURLToPath(import.meta.url));
  const short = name.split("/")[1] as string;
  for (const candidate of [
    resolve(here, `../../${short}/src/index.ts`),
    resolve(here, `../../${short}/dist/index.js`),
  ]) {
    if (existsSync(candidate)) return candidate;
  }
  return undefined;
}
