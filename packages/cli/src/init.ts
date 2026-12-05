import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** The reusable GitHub Action generated workflows call. */
export const EVERDOC_ACTION = "OmarAlex24/everdoc@main";

export const CONFIG_FILE = "everdoc.config.ts";
export const WORKFLOW_FILE = ".github/workflows/everdoc.yml";
export const PR_CHECK_WORKFLOW_FILE = ".github/workflows/everdoc-pr-check.yml";

const TEMPLATES = fileURLToPath(new URL("../templates/", import.meta.url));
const SKIP_DIRS = new Set(["node_modules", ".git", "dist", "build", "target", "coverage", ".everdoc", ".next", ".turbo", ".astro", "vendor", "Pods", "DerivedData"]);
const FIXTURE_DIRS = new Set(["fixtures", "__fixtures__", "testdata"]);

/** What `everdoc init` found in a directory. */
export interface Inspection {
  dir: string;
  git: boolean;
  /** `origin` remote, without credentials. */
  remote?: string;
  /** `owner/repo` when `origin` is on github.com. */
  github?: { owner: string; repo: string };
  /** Branch the nightly channel tracks: `origin/HEAD`, else the current branch, else `main`. */
  branch: string;
  /** Release tags: `v1.2.3` style or `1.2.3` style (whichever is more common), newest first. */
  tags: { style?: "v" | "plain"; names: string[] };
  js: { packages: number; manager?: "pnpm" | "yarn" | "bun" | "npm" };
  cargo: { crates: number; workspace: boolean };
  swift: { projects: number };
  docs: { readme: boolean; docsDir: boolean; markdown: number };
  /** Names of fixture directories that hold manifests (`fixtures`, `__fixtures__`, `testdata`), excluded from analysis. */
  fixtures: string[];
}

function git(dir: string, args: string[]): string | undefined {
  try {
    return execFileSync("git", ["-C", dir, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return undefined;
  }
}

function listFiles(dir: string, isGit: boolean): string[] {
  const tracked = isGit ? git(dir, ["ls-files", "-co", "--exclude-standard"]) : undefined;
  if (tracked !== undefined) return tracked.split("\n").filter((file) => file !== "" && !file.split("/").some((part) => SKIP_DIRS.has(part)));
  const out: string[] = [];
  const walk = (current: string, depth: number) => {
    if (depth > 6) return;
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      if (entry.name.startsWith(".") && entry.name !== ".github") continue;
      const path = join(current, entry.name);
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name)) walk(path, depth + 1);
      } else if (entry.isFile()) out.push(relative(dir, path).split("\\").join("/"));
    }
  };
  walk(dir, 0);
  return out;
}

/** `https://github.com/o/r`, `git@github.com:o/r.git`, `ssh://git@github.com/o/r` → `{ owner, repo }`. */
export function parseGithubRemote(remote: string): { owner: string; repo: string } | undefined {
  const match = /^(?:https?:\/\/(?:[^@/]+@)?github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/.exec(remote.trim());
  return match ? { owner: match[1] as string, repo: match[2] as string } : undefined;
}

function compareSemver(a: string, b: string): number {
  const parts = (tag: string) => tag.replace(/^v/, "").split(".").map(Number);
  const [x, y] = [parts(a), parts(b)];
  for (let index = 0; index < 3; index++) if ((x[index] ?? 0) !== (y[index] ?? 0)) return (x[index] ?? 0) - (y[index] ?? 0);
  return 0;
}

/** Inspects `dir`: git remote and tags, JS/TS, Cargo, and Swift workspaces, and docs. Reads only. */
export function inspectRepo(dir: string): Inspection {
  const root = resolve(dir);
  if (!existsSync(root) || !statSync(root).isDirectory()) throw new Error(`Not a directory: ${root}`);
  const isGit = git(root, ["rev-parse", "--is-inside-work-tree"]) === "true";
  const remote = isGit ? git(root, ["remote", "get-url", "origin"])?.replace(/\/\/[^@/]+@/, "//") : undefined;
  const github = remote ? parseGithubRemote(remote) : undefined;
  const originHead = isGit ? git(root, ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"]) : undefined;
  const current = isGit ? git(root, ["symbolic-ref", "--short", "HEAD"]) : undefined;
  const branch = originHead?.replace(/^origin\//, "") || current || "main";
  const allTags = isGit ? (git(root, ["tag", "--list"]) ?? "").split("\n").filter(Boolean) : [];
  const vTags = allTags.filter((tag) => /^v\d+\.\d+\.\d+$/.test(tag));
  const plainTags = allTags.filter((tag) => /^\d+\.\d+\.\d+$/.test(tag));
  const style = vTags.length === 0 && plainTags.length === 0 ? undefined : vTags.length >= plainTags.length ? "v" : "plain";
  const names = (style === "v" ? vTags : style === "plain" ? plainTags : []).sort((a, b) => compareSemver(b, a));

  const files = listFiles(root, isGit);
  const base = (file: string) => file.split("/").pop() as string;
  const inFixture = (file: string) => file.split("/").slice(0, -1).some((part) => FIXTURE_DIRS.has(part));
  const fixtures = new Set<string>();
  for (const file of files) {
    if (!inFixture(file) || !/^(?:package\.json|Cargo\.toml|Package\.swift)$/.test(base(file))) continue;
    fixtures.add(file.split("/").find((part) => FIXTURE_DIRS.has(part)) as string);
  }
  const product = files.filter((file) => !inFixture(file));
  const has = (name: string) => product.includes(name);
  const cargoRoot = has("Cargo.toml") ? readFileSync(join(root, "Cargo.toml"), "utf8") : "";
  const cargoWorkspace = /^\s*\[workspace\]/m.test(cargoRoot);
  const cargoFiles = product.filter((file) => base(file) === "Cargo.toml");
  const manager = has("pnpm-lock.yaml") || has("pnpm-workspace.yaml") ? "pnpm" : has("yarn.lock") ? "yarn" : has("bun.lock") || has("bun.lockb") ? "bun" : has("package-lock.json") ? "npm" : undefined;
  return {
    dir: root,
    git: isGit,
    ...(remote ? { remote } : {}),
    ...(github ? { github } : {}),
    branch,
    tags: { ...(style ? { style } : {}), names },
    js: { packages: product.filter((file) => base(file) === "package.json").length, ...(manager ? { manager } : {}) },
    // A virtual workspace root (`[workspace]` without `[package]`) is not a crate.
    cargo: { crates: cargoFiles.length - (cargoWorkspace && !/^\s*\[package\]/m.test(cargoRoot) ? 1 : 0), workspace: cargoWorkspace },
    swift: { projects: product.filter((file) => base(file) === "Package.swift" || base(file) === "project.yml" || /\.xcodeproj\/project\.pbxproj$/.test(file)).length },
    docs: { readme: product.some((file) => /^readme\.mdx?$/i.test(file)), docsDir: product.some((file) => file.startsWith("docs/")), markdown: product.filter((file) => /\.mdx?$/i.test(file)).length },
    fixtures: [...fixtures].sort(),
  };
}

export interface InitChoices {
  /** `"."` (this repository) or `owner/repo` / a remote URL. */
  repo: string;
  title: string;
  siteUrl?: string;
}

/** Default choices from an inspection: the local clone, its name, and its GitHub Pages URL. */
export function defaultChoices(inspection: Inspection, overrides: Partial<InitChoices> = {}): InitChoices {
  const repo = overrides.repo ?? (inspection.git ? "." : (inspection.remote ?? "."));
  const named = repo === "." ? undefined : (parseGithubRemote(repo.includes("://") || repo.startsWith("git@") ? repo : `https://github.com/${repo}`) ?? undefined);
  const github = repo === "." ? inspection.github : named;
  const owner = github?.owner.toLowerCase();
  const pages = github && owner ? (github.repo.toLowerCase() === `${owner}.github.io` ? `https://${owner}.github.io` : `https://${owner}.github.io/${github.repo}`) : undefined;
  const siteUrl = overrides.siteUrl ?? pages;
  const title = overrides.title ?? github?.repo ?? inspection.dir.split(/[\\/]/).pop() ?? "Atlas";
  return { repo, title, ...(siteUrl ? { siteUrl: siteUrl.replace(/\/+$/, "") } : {}) };
}

function plural(count: number, word: string): string {
  return `${count} ${word}${count === 1 ? "" : "s"}`;
}

/** One-line summary of what was detected (also written as a comment in the config). */
export function describeInspection(inspection: Inspection): string {
  const { js, cargo, swift, docs } = inspection;
  const parts = [
    js.packages > 0 ? `${plural(js.packages, "JS/TS package")}${js.manager ? ` (${js.manager})` : ""}` : "",
    cargo.crates > 0 ? `${plural(cargo.crates, "Cargo crate")}${cargo.workspace ? " (workspace)" : ""}` : "",
    swift.projects > 0 ? plural(swift.projects, "Swift project") : "",
    docs.markdown > 0 ? `${[docs.readme ? "README" : "", docs.docsDir ? "docs/" : ""].filter(Boolean).join(" + ") || "docs"} (${plural(docs.markdown, "Markdown file")})` : "",
  ].filter(Boolean);
  return parts.length > 0 ? parts.join(", ") : "no workspaces or docs yet";
}

/** The generated `everdoc.config.ts`: short, commented, and valid as written. */
export function renderConfig(inspection: Inspection, choices: InitChoices): string {
  const pattern = inspection.tags.style === "plain" ? "/^\\d+\\.\\d+\\.\\d+$/" : "/^v\\d+\\.\\d+\\.\\d+$/";
  const released = inspection.tags.names.length > 0;
  const origin = inspection.github ? `${inspection.github.owner}/${inspection.github.repo}` : inspection.remote;
  const repoComment = choices.repo === "." ? `"." reads this repository's git history${origin ? `; permalinks follow origin (${origin})` : ""}.` : `The repository to document: owner/repo, a git URL, or "." for this checkout.`;
  const lines = [
    `import { defineConfig } from "@everdoc/sdk";`,
    ``,
    `// Generated by \`everdoc init\`. Detected: ${describeInspection(inspection)}.`,
    `// Every option: https://github.com/OmarAlex24/everdoc#configure`,
    `export default defineConfig({`,
    `  // ${repoComment}`,
    `  repo: ${JSON.stringify(choices.repo)},`,
    `  site: {`,
    `    title: ${JSON.stringify(choices.title)},`,
    `    // Public URL for canonical links, llms.txt, and social cards; its path is the base path.`,
    choices.siteUrl ? `    baseUrl: ${JSON.stringify(choices.siteUrl)},` : `    // baseUrl: "https://docs.example.com/atlas",`,
    `    // logo: "./docs/logo.svg", // header logo and favicon (default: the Everdoc mark)`,
    `  },`,
    released ? `  // One snapshot per channel: the newest release tag (${inspection.tags.names[0]}) and the tip of ${inspection.branch}.` : `  // One snapshot per channel. After the first release tag, add: stable: { tag: ${pattern} }`,
    `  channels: {`,
    ...(released ? [`    stable: { tag: ${pattern} },`] : []),
    `    nightly: { branch: ${JSON.stringify(inspection.branch)} },`,
    `  },`,
    released ? `  compare: [{ base: "stable", head: "nightly" }],` : `  // compare: [{ base: "stable", head: "nightly" }], // structural diff between channels`,
    ...(inspection.fixtures.length > 0 ? [`  // Test fixtures look like real workspaces; keep them out of the atlas.`, `  exclude: [${inspection.fixtures.map((dir) => JSON.stringify(`**/${dir}/**`)).join(", ")}],`] : []),
    `});`,
    ``,
  ];
  return lines.join("\n");
}

function template(name: string, values: Record<string, string>): string {
  let text = readFileSync(join(TEMPLATES, name), "utf8");
  for (const [key, value] of Object.entries(values)) text = text.split(`{{${key}}}`).join(value);
  return text;
}

/** `.github/workflows/everdoc.yml`: build the atlas with the reusable action and deploy it to GitHub Pages. */
export function renderWorkflow(inspection: Inspection): string {
  return template("everdoc.yml", { BRANCH: inspection.branch, TAGS: inspection.tags.style === "plain" ? "[0-9]*" : "v*", ACTION: EVERDOC_ACTION });
}

/** `.github/workflows/everdoc-pr-check.yml`: structural PR diff with a sticky comment. */
export function renderPrCheckWorkflow(): string {
  return template("everdoc-pr-check.yml", { ACTION: EVERDOC_ACTION });
}

export interface InitOptions {
  dir: string;
  repo?: string;
  title?: string;
  siteUrl?: string;
  /** Write `.github/workflows/everdoc.yml` (default true). */
  ci?: boolean;
  /** Write `.github/workflows/everdoc-pr-check.yml` (default false). */
  prCheck?: boolean;
  /** Overwrite existing files. */
  force?: boolean;
  /** Asks for a value, showing the default; resolves to the answer (empty keeps the default). Omitted with --yes. */
  ask?: (question: string, fallback: string) => Promise<string>;
  log?: (line: string) => void;
}

export interface InitResult {
  inspection: Inspection;
  choices: InitChoices;
  written: string[];
  skipped: string[];
}

/** `everdoc init`: inspects `dir` and writes the config (and CI workflows), never overwriting a file unless `force`. */
export async function runInit(options: InitOptions): Promise<InitResult> {
  const log = options.log ?? (() => {});
  const inspection = inspectRepo(options.dir);
  let choices = defaultChoices(inspection, { ...(options.repo ? { repo: options.repo } : {}), ...(options.title ? { title: options.title } : {}), ...(options.siteUrl ? { siteUrl: options.siteUrl } : {}) });
  const released = inspection.tags.names.length > 0;
  log(`Inspected ${inspection.dir}`);
  log(`  repository  ${inspection.github ? `${inspection.github.owner}/${inspection.github.repo}` : (inspection.remote ?? (inspection.git ? "local git repository (no origin remote)" : "not a git repository"))}`);
  log(`  found       ${describeInspection(inspection)}`);
  log(`  channels    ${released ? `stable → ${inspection.tags.names[0]} (${plural(inspection.tags.names.length, "release tag")}), ` : ""}nightly → ${inspection.branch}${released ? "" : " (no semver tags yet)"}`);
  if (options.ask) {
    const repo = (await options.ask("Repository", choices.repo)).trim() || choices.repo;
    const title = (await options.ask("Site title", choices.title)).trim() || choices.title;
    const siteUrl = (await options.ask("Public URL (empty to skip)", choices.siteUrl ?? "")).trim() || choices.siteUrl;
    choices = { repo, title, ...(siteUrl ? { siteUrl } : {}) };
  }
  const files: Array<[string, string]> = [[CONFIG_FILE, renderConfig(inspection, choices)]];
  if (options.ci !== false) files.push([WORKFLOW_FILE, renderWorkflow(inspection)]);
  if (options.prCheck) files.push([PR_CHECK_WORKFLOW_FILE, renderPrCheckWorkflow()]);
  const written: string[] = [];
  const skipped: string[] = [];
  for (const [name, content] of files) {
    const path = join(inspection.dir, name);
    if (existsSync(path) && !options.force) {
      skipped.push(name);
      log(`kept    ${name} (exists; pass --force to overwrite)`);
      continue;
    }
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content);
    written.push(name);
    log(`wrote   ${name}`);
  }
  return { inspection, choices, written, skipped };
}
