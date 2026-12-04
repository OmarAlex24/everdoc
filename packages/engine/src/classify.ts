import type { Role, Runtime, Workspace } from "@groundtruth/ir";

/** Evidence gathered per workspace for role/runtime classification. */
export interface WorkspaceEvidence {
  workspace: Workspace;
  manifest: Record<string, unknown>;
  /** Repository-relative files of the workspace (all tracked, not only analyzed). */
  files: readonly string[];
  /** External packages imported from analyzed modules (bare names, `node:` builtins included). */
  importedPackages: ReadonlySet<string>;
  /** Named imports from `electron` (e.g. `BrowserWindow`, `contextBridge`). */
  electronImports: ReadonlySet<string>;
  /** Entity counts defined in this workspace by kind. */
  definedKinds: ReadonlyMap<string, number>;
  /** Number of handler links in this workspace. */
  handlers: number;
  /** Number of caller links (RPC/HTTP/IPC calls) in this workspace. */
  callers: number;
  family?: string;
  familyCore?: boolean;
}

const NODE_BUILTINS = new Set([
  "fs",
  "path",
  "os",
  "child_process",
  "http",
  "https",
  "net",
  "crypto",
  "stream",
  "url",
  "util",
  "events",
  "worker_threads",
  "readline",
  "zlib",
  "process",
  "dns",
  "tls",
  "cluster",
]);

const BROWSER_DEPS = ["react-dom", "vite", "next", "@tanstack/react-router", "@tanstack/router-plugin", "vue", "svelte", "solid-js", "@remix-run/react", "astro", "preact", "@vitejs/plugin-react"];
const RN_DEPS = ["react-native", "expo", "expo-router"];
const EDGE_DEPS = ["@cloudflare/workers-types", "wrangler", "@cloudflare/vite-plugin", "@vercel/edge", "@netlify/edge-functions"];
const NODE_DEPS = ["@effect/platform-node", "@effect/platform-node-shared", "express", "fastify", "koa", "@hono/node-server", "commander", "yargs", "citty", "@effect/cli", "ws", "node-pty"];
const DOCS_DEPS = ["vitepress", "@docusaurus/core", "nextra", "fumadocs-core", "blume", "@astrojs/starlight", "mintlify"];

function deps(manifest: Record<string, unknown>): Set<string> {
  const out = new Set<string>();
  for (const field of ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"]) {
    const value = manifest[field];
    if (value && typeof value === "object") for (const name of Object.keys(value)) out.add(name);
  }
  return out;
}

/** Infers where a workspace runs from manifest, files, and imports. */
export function classifyRuntimes(evidence: WorkspaceEvidence): Runtime[] {
  const runtimes = new Set<Runtime>();
  const declared = deps(evidence.manifest);
  const has = (name: string) => declared.has(name) || evidence.importedPackages.has(name);
  const fileNames = evidence.files.map((file) => file.slice(file.lastIndexOf("/") + 1));

  if (has("electron")) {
    const mainApis = ["app", "BrowserWindow", "ipcMain", "Menu", "Tray", "dialog", "protocol", "session", "nativeTheme"];
    if (mainApis.some((api) => evidence.electronImports.has(api)) || typeof evidence.manifest["main"] === "string") runtimes.add("electron-main");
    if (evidence.electronImports.has("contextBridge") || evidence.electronImports.has("ipcRenderer") || fileNames.some((name) => /preload/i.test(name))) {
      runtimes.add("electron-preload");
    }
  }
  if (RN_DEPS.some(has) || fileNames.includes("app.json") && RN_DEPS.some((dep) => declared.has(dep))) runtimes.add("react-native");
  if (!runtimes.has("react-native") && (BROWSER_DEPS.some(has) || fileNames.includes("index.html"))) runtimes.add("browser");
  if (EDGE_DEPS.some(has) || fileNames.some((name) => /^wrangler\.(toml|json|jsonc)$/.test(name))) runtimes.add("edge");
  if (has("bun-types") || has("@types/bun") || has("@effect/platform-bun")) runtimes.add("bun");
  if (fileNames.some((name) => /\.worker\.[cm]?[jt]sx?$/.test(name))) runtimes.add("worker");
  const usesNodeBuiltins = [...evidence.importedPackages].some((name) => name.startsWith("node:") || NODE_BUILTINS.has(name));
  const isServerish = typeof evidence.manifest["bin"] === "string" || (typeof evidence.manifest["bin"] === "object" && evidence.manifest["bin"] !== null) || NODE_DEPS.some(has);
  if (!runtimes.has("electron-main") && !runtimes.has("react-native") && !runtimes.has("edge") && (isServerish || (usesNodeBuiltins && !runtimes.has("browser")))) {
    runtimes.add("node");
  }
  return [...runtimes].sort();
}

const CONTRACT_NAME = /(^|[-/@])(contracts?|protocols?|schemas?|api-types|types|interfaces?|definitions?|spec)$/;
const TOOLING_NAME = /(^|[-/@])(eslint|oxlint|prettier|biome|tsconfig|config|configs|scripts|tooling|tools|codemods?|evals?|lint|plugin-[a-z]+lint|[a-z]+lint-plugin)([-/]|$)/;
const TEST_NAME = /(^|[-/])(testing|test-utils|test-helpers|fixtures|e2e)$/;
const DOCS_NAME = /(^|[-/])(docs|documentation|website)$/;
const LIBRARY_NAME = /(^|[-/])(shared|common|utils?|lib|core|kit|sdk|runtime|client)([-/]|$)/;

/** Infers the architectural role of a workspace. */
export function classifyRole(evidence: WorkspaceEvidence, runtimes: readonly Runtime[]): Role {
  const { workspace, manifest } = evidence;
  const base = workspace.name.replace(/^@[^/]+\//, "");
  const declared = deps(manifest);
  const firstSegment = workspace.path.split("/")[0] ?? "";

  if (DOCS_NAME.test(base) || DOCS_DEPS.some((dep) => declared.has(dep))) return "docs";
  if (TEST_NAME.test(base)) return "test";
  if (TOOLING_NAME.test(base) || ["scripts", "tools", "tooling", "evals"].includes(firstSegment)) return "tooling";

  if (CONTRACT_NAME.test(base) && evidence.handlers === 0) return "contracts";
  if (evidence.family && !evidence.familyCore) return "adapter";
  // Protocol packages: define RPC methods or HTTP endpoints but neither implement nor call them.
  const protocolDefinitions = (evidence.definedKinds.get("rpc") ?? 0) + (evidence.definedKinds.get("http-route") ?? 0);
  if (protocolDefinitions >= 5 && evidence.handlers === 0 && evidence.callers === 0 && !LIBRARY_NAME.test(base)) return "contracts";

  const appRuntime = runtimes.some((runtime) => runtime === "electron-main" || runtime === "react-native" || runtime === "browser" || runtime === "edge");
  const hasBin = manifest["bin"] !== undefined;
  if (firstSegment === "apps" || (workspace.private && appRuntime && evidence.files.some((file) => /(^|\/)(index\.html|app\.json|app\.config\.[jt]s|wrangler\.(toml|jsonc?))$/.test(file)))) {
    return "app";
  }
  if (hasBin) return "cli";
  if (firstSegment === "infra" && appRuntime) return "app";
  return "library";
}
