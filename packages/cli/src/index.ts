import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { parseArgs } from "node:util";
import { ENGINE_VERSION, findConfig, loadConfig, repoSource, resolveChannels, writeRefsLock } from "@everdoc/engine";
import { refEntityKindLabel, type Snapshot, type SnapshotDiff } from "@everdoc/ir";
import { diffLinkOptions, renderDiffMarkdown } from "@everdoc/llms";
import { createDirectoryDataSource, createRemoteDataSource, startStdioMcpServer } from "@everdoc/mcp";
import type { LlmConfig } from "@everdoc/sdk";
import { buildSite, fileBudget, loadSiteData, normalizeBase, planSite } from "@everdoc/site";
import { DEFAULT_MODELS, resolveLlm, summarize, type ResolvedLlm } from "@everdoc/summarize";
import { runCapture } from "./capture.js";
import { doctorFile } from "./doctor.js";
import { runInit } from "./init.js";
import { computeDiff, copyMarkdownMirror, readSnapshot, writeJson, writeLlmsOutputs } from "./outputs.js";
import { extractAll } from "./pipeline.js";
import { evaluateGates, prCheckJson, prFindings, renderPrCheckMarkdown, runPrCheck } from "./pr-check.js";
import { serveSite } from "./serve.js";

export { doctor, doctorFile, type DoctorReport } from "./doctor.js";
export { runCapture, loadPlaywright, defaultChannel, PLAYWRIGHT_MISSING, type CaptureOptions, type CaptureResult, type PlaywrightModule } from "./capture.js";
export { computeDiff, readOutputDir, writeLlmsOutputs } from "./outputs.js";
export { extractAll, type ExtractAllOptions } from "./pipeline.js";
export { builtInExtractors } from "./extractors.js";
export { serveSite, resolveStaticFile, type ServeOptions } from "./serve.js";
export { runPrCheck, renderPrCheckMarkdown, prCheckJson, prFindings, evaluateGates, PR_CHECK_MARKER, MAX_COMMENT_CHARS, type PrCheckOptions, type PrCheckResult, type PrCheckGates, type GateResult } from "./pr-check.js";
export { createTokenAuth, safeEqual, SESSION_COOKIE } from "./auth.js";
export { runInit, inspectRepo, defaultChoices, renderConfig, renderWorkflow, renderPrCheckWorkflow, describeInspection, parseGithubRemote, EVERDOC_ACTION, type Inspection, type InitChoices, type InitOptions, type InitResult } from "./init.js";

const HELP = `everdoc ${ENGINE_VERSION} — Everdoc: architecture docs compiled from code

Usage:
  everdoc init [--repo <owner/repo|.>] [--dir <dir>] [--yes] [--site-title <text>] [--site-url <url>] [--with-ci | --no-ci] [--with-pr-check] [--force]
  everdoc resolve [--config <file>] [--local-repo <dir>] [--out <refs.lock.json>] [--print-key]
  everdoc extract [--config <file>] [--local-repo <dir>] [--channel <name>]... [--out <dir>] [--work-dir <dir>] [--no-cache] [--skip-diff] [--llms] [--site-url <url>]
  everdoc diff <base/snapshot.json> <head/snapshot.json> [--out diff.json] [--markdown diff.md] [--repo <dir>] [--config <file>] [--fetch-missing]
  everdoc llms --dir <outDir> [--site-url <url>] [--config <file>] [--title <text>]
  everdoc mcp [--dir <outDir> | --remote <url> [--token-env <VAR>]] [--channel <name>]
  everdoc build [--config <file>] [--local-repo <dir>] [--out <dir>] [--work-dir <dir>] [--data-dir <dir>] [--skip-extract] [--no-cache] [--base <path>] [--site-url <url>]
  everdoc summarize [--config <file>] [--data-dir <dir>] [--work-dir <dir>] [--dry-run]
  everdoc capture [--config <file>] [--work-dir <dir>] [--data-dir <dir>] [--channel <name>] [--flow <id>]... [--skip-extract]
  everdoc serve [--dir <siteDir>] [--port <n>] [--host <addr>] [--base <path>] [--require-auth] [--token-env <VAR>]
  everdoc pr-check [--base <ref>] [--head <ref>] [--config <file>] [--local-repo <dir>] [--work-dir <dir>] [--format markdown|json] [--out <file>]
               [--fail-on-breaking] [--fail-on-layer-violation] [--fail-on-broken-docs] [--no-cache]
  everdoc doctor <snapshot.json>...

Options:
  init             inspect a repository and write everdoc.config.ts plus .github/workflows/everdoc.yml (GitHub Pages);
                   --with-pr-check also writes everdoc-pr-check.yml; existing files are kept unless --force; --yes skips questions
  --config         everdoc.config.ts (default: ./everdoc.config.ts)
  --local-repo     read refs and trees from a local clone (never modified)
  --channel        extract only this channel (repeatable; default: all); default channel for mcp; capture: record for this channel only
  --out            refs.lock.json (resolve), output directory (extract, default .everdoc/out), or diff.json (diff)
  --work-dir       materialized trees and fact cache (default: ./.everdoc)
  --no-cache       ignore the per-file fact cache
  --skip-diff      do not write compare/<base>...<head>/diff.json for the config's compare pairs
  --llms           also write llms.txt, <channel>/llms-full.txt, and the Markdown tree
  --site-url       public site URL used for links in llms.txt (default: config site.baseUrl)
  --repo           git repository with both commits: adds base..head commit/PR evidence to diffs
  --fetch-missing  in a partial clone, fetch the blobs needed for symbol-level evidence
  --markdown       also write the diff as Markdown
  --dir            output directory written by everdoc extract (default .everdoc/out); built site for serve (default dist)
  --remote         base URL of a deployed Everdoc site
  --data-dir       build/summarize/capture: snapshots/diffs to render, summarize, or discover routes from (default <work-dir>/out)
  --skip-extract   build: render an existing --data-dir without extracting
  --base           build/serve: base path the site is served from (build default: the path of site.baseUrl, else /; serve default /)
  --port, --host   serve: listen address (default 127.0.0.1:4321)
  --require-auth   serve: require the token in $EVERDOC_TOKEN (Bearer header or browser sign-in); /healthz stays open
  --token-env      serve: variable holding the access token (implies --require-auth); mcp --remote: token sent as Bearer
  --base, --head   pr-check: refs to compare (default origin/main, else main; and HEAD)
  --format         pr-check: markdown (PR comment, default) or json
  --fail-on-*      pr-check: exit 2 when the PR adds breaking changes, layer violations, or broken doc links
  --dry-run        summarize: count slots, cache hits, and estimated tokens; no calls, no files
  --flow           capture: only this visual flow (repeatable; default: every flow with a capture or discover block)
  --skip-extract   capture: discover routes from the existing <data-dir>/<channel>/snapshot.json instead of extracting it

Visual walkthroughs: everdoc capture boots each visual flow's startCommand, replays its steps with
Playwright (optional: npm i -D playwright), and saves light/dark screenshots that everdoc extract and
everdoc build turn into storyboard pages. A flow with discover: { from: "routes" } needs no steps: it
extracts the channel, visits every static UI route, skips blank, 404, error, and redirected screens,
and writes discovered.json next to the screenshots.

Summaries (optional): with llm: { mode: "surgical" } and ANTHROPIC_API_KEY, OPENAI_API_KEY, or
GEMINI_API_KEY set, everdoc build writes <data-dir>/summaries.json (cached by content hash in
<work-dir>/cache/summaries.json). everdoc summarize runs the same step on its own.
`;

interface Io {
  out: (text: string) => void;
  err: (text: string) => void;
}

const defaultIo: Io = { out: (text) => process.stdout.write(text + "\n"), err: (text) => process.stderr.write(text + "\n") };

/** Reads an access token from an environment variable; errors name the variable, never a value. */
function readTokenEnv(name: string): string {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) throw new Error(`--token-env expects an environment variable name, received "${name}"`);
  const token = (process.env[name] ?? "").trim();
  if (token === "") throw new Error(`$${name} is not set; export it with the access token (generate one with: openssl rand -hex 32)`);
  return token;
}

function configPath(value: string | undefined): string {
  const path = value ? resolve(value) : findConfig(process.cwd());
  if (!path) throw new Error("No everdoc.config.ts found; pass --config <file>");
  return path;
}

/** CLI entry point. Returns the process exit code. */
export async function main(argv: readonly string[], io: Io = defaultIo): Promise<number> {
  const [command, ...rest] = argv;
  if (!command || command === "help" || command === "--help" || command === "-h") {
    io.out(HELP);
    return 0;
  }
  if (command === "--version" || command === "-v") {
    io.out(ENGINE_VERSION);
    return 0;
  }
  try {
    switch (command) {
      case "init": {
        const { values } = parseArgs({
          args: [...rest],
          options: {
            repo: { type: "string" },
            dir: { type: "string" },
            yes: { type: "boolean", short: "y" },
            "site-title": { type: "string" },
            "site-url": { type: "string" },
            "with-ci": { type: "boolean" },
            "no-ci": { type: "boolean" },
            "with-pr-check": { type: "boolean" },
            force: { type: "boolean" },
          },
        });
        if (values["with-ci"] && values["no-ci"]) throw new Error("pass either --with-ci or --no-ci, not both");
        const dir = resolve(values.dir ?? ".");
        const interactive = !values.yes && process.stdin.isTTY === true && process.stdout.isTTY === true;
        const prompt = interactive ? createInterface({ input: process.stdin, output: process.stdout }) : undefined;
        try {
          const result = await runInit({
            dir,
            ...(values.repo ? { repo: values.repo } : {}),
            ...(values["site-title"] ? { title: values["site-title"] } : {}),
            ...(values["site-url"] ? { siteUrl: values["site-url"] } : {}),
            ci: values["no-ci"] !== true,
            prCheck: values["with-pr-check"] === true,
            force: values.force === true,
            ...(prompt ? { ask: (question: string, fallback: string) => prompt.question(`? ${question}${fallback ? ` (${fallback})` : ""}: `) } : {}),
            log: (line) => io.out(line),
          });
          const at = relative(process.cwd(), dir) || ".";
          const cd = at === "." ? "" : `cd ${at} && `;
          io.out("");
          io.out(result.written.length > 0 ? "Next:" : "Nothing written. Next:");
          io.out(`  ${cd}npx everdoc build && npx everdoc serve     # build the atlas and open http://127.0.0.1:4321`);
          if (result.written.includes(".github/workflows/everdoc.yml")) io.out("  commit and push, then set Settings → Pages → Source to GitHub Actions");
        } finally {
          prompt?.close();
        }
        return 0;
      }
      case "resolve": {
        const { values } = parseArgs({
          args: [...rest],
          options: { config: { type: "string" }, "local-repo": { type: "string" }, out: { type: "string" }, "print-key": { type: "boolean" }, channel: { type: "string", multiple: true } },
        });
        const { config } = await loadConfig(configPath(values.config));
        const lock = resolveChannels(config, { source: repoSource(config.repo, values["local-repo"]), ...(values.channel ? { channels: values.channel } : {}), log: (message: string) => io.err(message) });
        if (values["print-key"]) {
          io.out(lock.key);
        } else {
          const out = resolve(values.out ?? "refs.lock.json");
          writeRefsLock(out, lock);
          for (const channel of Object.values(lock.channels)) io.out(`${channel.name.padEnd(10)} ${channel.ref.padEnd(36)} ${channel.commit}`);
          io.out(`key ${lock.key} → ${out}`);
        }
        return 0;
      }
      case "extract": {
        const { values } = parseArgs({
          args: [...rest],
          options: {
            config: { type: "string" },
            "local-repo": { type: "string" },
            channel: { type: "string", multiple: true },
            out: { type: "string" },
            "work-dir": { type: "string" },
            "no-cache": { type: "boolean" },
            quiet: { type: "boolean" },
            "skip-diff": { type: "boolean" },
            llms: { type: "boolean" },
            "site-url": { type: "string" },
          },
        });
        const log = values.quiet ? undefined : (message: string) => io.err(message);
        const started = performance.now();
        const out = resolve(values.out ?? ".everdoc/out");
        const { config, lockKey } = await extractAll({
          configPath: configPath(values.config),
          ...(values["local-repo"] ? { localRepo: values["local-repo"] } : {}),
          ...(values.channel ? { channels: values.channel } : {}),
          out,
          ...(values["work-dir"] ? { workDir: values["work-dir"] } : {}),
          cache: !values["no-cache"],
          skipDiff: values["skip-diff"] === true,
          ...(log ? { log } : {}),
          print: (line) => io.out(line),
        });
        if (values.llms) {
          const written = writeLlmsOutputs(out, { config, ...(values["site-url"] ? { siteUrl: values["site-url"] } : {}), ...(log ? { log } : {}) });
          io.out(`llms: ${written.files} files → ${out}`);
        }
        io.out(`done in ${Math.round(performance.now() - started)} ms (key ${lockKey})`);
        return 0;
      }
      case "diff": {
        const { values, positionals } = parseArgs({
          args: [...rest],
          allowPositionals: true,
          options: { out: { type: "string" }, markdown: { type: "string" }, repo: { type: "string" }, config: { type: "string" }, "fetch-missing": { type: "boolean" }, quiet: { type: "boolean" } },
        });
        if (positionals.length !== 2) throw new Error("everdoc diff <base/snapshot.json> <head/snapshot.json>");
        const base = readSnapshot(resolve(positionals[0] as string));
        const head = readSnapshot(resolve(positionals[1] as string));
        const configFile = values.config ? resolve(values.config) : findConfig(process.cwd());
        const config = configFile ? (await loadConfig(configFile)).config : undefined;
        const diff = computeDiff(base, head, { ...(values.repo ? { repo: resolve(values.repo) } : {}), ...(config ? { config } : {}), fetchMissing: values["fetch-missing"] === true, ...(values.quiet ? {} : { log: (message: string) => io.err(message) }) });
        if (values.out) writeJson(resolve(values.out), diff);
        if (values.markdown) writeFileSync(resolve(values.markdown), renderDiffMarkdown(diff, diffLinkOptions(head)) + "\n");
        for (const line of describeDiff(diff)) io.out(line);
        return 0;
      }
      case "llms": {
        const { values } = parseArgs({ args: [...rest], options: { dir: { type: "string" }, "site-url": { type: "string" }, config: { type: "string" }, title: { type: "string" } } });
        const configFile = values.config ? resolve(values.config) : findConfig(process.cwd());
        const config = configFile ? (await loadConfig(configFile)).config : undefined;
        const dir = resolve(values.dir ?? ".everdoc/out");
        const written = writeLlmsOutputs(dir, { ...(config ? { config } : {}), ...(values["site-url"] ? { siteUrl: values["site-url"] } : {}), ...(values.title ? { title: values.title } : {}) });
        io.out(`llms.txt (${written.bytes.llmsTxt} B), ${Object.entries(written.bytes.full).map(([name, size]) => `${name}/llms-full.txt (${size} B)`).join(", ")}, ${written.files} files → ${dir}`);
        return 0;
      }
      case "mcp": {
        const { values } = parseArgs({ args: [...rest], options: { dir: { type: "string" }, remote: { type: "string" }, channel: { type: "string" }, "token-env": { type: "string" } } });
        if (values.dir && values.remote) throw new Error("pass either --dir or --remote, not both");
        if (values["token-env"] && !values.remote) throw new Error("--token-env applies to --remote");
        const token = values["token-env"] ? readTokenEnv(values["token-env"]) : undefined;
        const source = values.remote ? createRemoteDataSource(values.remote, token ? { token } : {}) : createDirectoryDataSource(resolve(values.dir ?? ".everdoc/out"));
        const channels = await source.channels();
        if (channels.length === 0) throw new Error(`No snapshots found in ${source.origin}`);
        await startStdioMcpServer(source, values.channel ? { defaultChannel: values.channel } : {});
        io.err(`everdoc mcp: serving ${channels.join(", ")} from ${source.origin} over stdio`);
        return 0;
      }
      case "build": {
        const { values } = parseArgs({
          args: [...rest],
          options: {
            config: { type: "string" },
            "local-repo": { type: "string" },
            channel: { type: "string", multiple: true },
            out: { type: "string" },
            "work-dir": { type: "string" },
            "data-dir": { type: "string" },
            "skip-extract": { type: "boolean" },
            "no-cache": { type: "boolean" },
            base: { type: "string" },
            "site-url": { type: "string" },
            title: { type: "string" },
            quiet: { type: "boolean" },
          },
        });
        const started = performance.now();
        const log = values.quiet ? undefined : (message: string) => io.err(message);
        const configFile = values.config ? resolve(values.config) : findConfig(process.cwd());
        const workDir = resolve(values["work-dir"] ?? ".everdoc");
        const dataDir = resolve(values["data-dir"] ?? join(workDir, "out"));
        let config = configFile ? (await loadConfig(configFile)).config : undefined;
        if (!values["skip-extract"]) {
          if (!configFile) throw new Error("No everdoc.config.ts found; pass --config <file> (or --skip-extract --data-dir <dir>)");
          const timer = performance.now();
          config = (
            await extractAll({
              configPath: configFile,
              ...(values["local-repo"] ? { localRepo: values["local-repo"] } : {}),
              ...(values.channel ? { channels: values.channel } : {}),
              out: dataDir,
              workDir,
              cache: !values["no-cache"],
              ...(log ? { log } : {}),
              print: (line) => io.out(line),
            })
          ).config;
          io.out(`extract + diff: ${Math.round(performance.now() - timer)} ms`);
        } else if (!existsSync(dataDir)) {
          throw new Error(`--skip-extract: data directory not found: ${dataDir}`);
        }
        const siteUrl = values["site-url"] ?? config?.site.baseUrl;
        // The public URL's path is the base path unless --base says otherwise (GitHub Pages project sites).
        const basePath = values.base ?? (siteUrl ? new URL(siteUrl).pathname : undefined);
        const llms = writeLlmsOutputs(dataDir, { ...(config ? { config } : {}), ...(siteUrl ? { siteUrl } : {}), ...(basePath ? { base: basePath } : {}), ...(values.title ? { title: values.title } : {}), ...(log ? { log } : {}) });
        io.out(`llms: llms.txt + ${Object.keys(llms.bytes.full).length} llms-full.txt → ${dataDir}`);
        await runSummaries({ llm: config?.llm, dataDir, workDir, io, explicit: false, ...(log ? { log } : {}) });
        const out = resolve(values.out ?? (configFile && config ? join(dirname(configFile), config.site.outDir) : "dist"));
        const sourceRoot = join(workDir, "src");
        const budget = fileBudget(planSite(loadSiteData(dataDir), normalizeBase(basePath)));
        const visualsRoot = join(workDir, "visuals");
        const brand = { ...(config?.site.logo ? { logo: config.site.logo } : {}), ...(config?.site.ogImage ? { ogImage: config.site.ogImage } : {}), ...(config?.site.analytics ? { analytics: config.site.analytics } : {}), ...(config?.site.poweredBy === false ? { poweredBy: false } : {}) };
        const site = await buildSite({ dataDir, outDir: out, ...(basePath ? { base: basePath } : {}), ...(siteUrl ? { siteUrl } : {}), ...(existsSync(sourceRoot) ? { sourceRoot } : {}), ...(existsSync(visualsRoot) ? { visualsRoot } : {}), ...brand, logLevel: values.quiet ? "error" : "warn" });
        const markdownMirror = copyMarkdownMirror(dataDir, out);
        io.out(`site: ${budget.html} pages, ${budget.markdown + markdownMirror} .md, ${budget.json + budget.data} data files${budget.assets > 0 ? `, ${budget.assets} screenshots` : ""}, social card ${site.ogImage}; ${site.files + markdownMirror} files total in ${site.durationMs} ms → ${site.outDir}`);
        io.out(`done in ${Math.round(performance.now() - started)} ms`);
        return 0;
      }
      case "summarize": {
        const { values } = parseArgs({ args: [...rest], options: { config: { type: "string" }, "data-dir": { type: "string" }, "work-dir": { type: "string" }, "dry-run": { type: "boolean" }, quiet: { type: "boolean" } } });
        const configFile = values.config ? resolve(values.config) : findConfig(process.cwd());
        const config = configFile ? (await loadConfig(configFile)).config : undefined;
        const workDir = resolve(values["work-dir"] ?? ".everdoc");
        const dataDir = resolve(values["data-dir"] ?? join(workDir, "out"));
        if (!existsSync(dataDir)) throw new Error(`data directory not found: ${dataDir} (run everdoc extract first)`);
        const ok = await runSummaries({ llm: config?.llm, dataDir, workDir, io, explicit: true, dryRun: !!values["dry-run"], ...(values.quiet ? {} : { log: (message: string) => io.err(message) }) });
        return ok ? 0 : 1;
      }
      case "serve": {
        const { values } = parseArgs({
          args: [...rest],
          options: { dir: { type: "string" }, port: { type: "string" }, host: { type: "string" }, base: { type: "string" }, quiet: { type: "boolean" }, "require-auth": { type: "boolean" }, "token-env": { type: "string" } },
        });
        const dir = resolve(values.dir ?? "dist");
        const port = Number(values.port ?? 4321);
        if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error(`Invalid --port ${values.port}`);
        const tokenEnv = values["token-env"] ?? (values["require-auth"] ? "EVERDOC_TOKEN" : undefined);
        const token = tokenEnv ? readTokenEnv(tokenEnv) : undefined;
        if (token && token.length < 16) io.err(`everdoc serve: warning: $${tokenEnv} is short (${token.length} characters); use a random token, e.g. openssl rand -hex 32`);
        const server = await serveSite({ dir, port, ...(values.host ? { host: values.host } : {}), ...(values.base ? { base: values.base } : {}), ...(token ? { token } : {}), ...(values.quiet ? {} : { log: (line: string) => io.err(line) }) });
        const address = server.address();
        const where = typeof address === "object" && address ? `http://${address.address}:${address.port}` : String(address);
        const base = normalizeBase(values.base);
        io.out(`everdoc serve: ${dir} at ${where}${base} (MCP at ${where}${base}mcp)${token ? `; auth: Bearer token from $${tokenEnv}, browser sign-in at ${where}${base}_auth/login` : ""}`);
        const stop = () => {
          server.close();
          server.closeAllConnections();
          process.exit(0);
        };
        process.once("SIGINT", stop);
        process.once("SIGTERM", stop);
        return 0;
      }
      case "pr-check": {
        const { values } = parseArgs({
          args: [...rest],
          options: {
            base: { type: "string" },
            head: { type: "string" },
            config: { type: "string" },
            "local-repo": { type: "string" },
            "work-dir": { type: "string" },
            format: { type: "string" },
            out: { type: "string" },
            "fail-on-breaking": { type: "boolean" },
            "fail-on-layer-violation": { type: "boolean" },
            "fail-on-broken-docs": { type: "boolean" },
            "no-cache": { type: "boolean" },
            quiet: { type: "boolean" },
          },
        });
        const format = values.format ?? "markdown";
        if (format !== "markdown" && format !== "json") throw new Error(`--format must be markdown or json, received "${format}"`);
        const result = await runPrCheck({
          ...(values.config ? { configPath: values.config } : {}),
          localRepo: values["local-repo"] ?? ".",
          ...(values.base ? { base: values.base } : {}),
          ...(values.head ? { head: values.head } : {}),
          ...(values["work-dir"] ? { workDir: values["work-dir"] } : {}),
          cache: !values["no-cache"],
          ...(values.quiet ? {} : { log: (message: string) => io.err(message) }),
        });
        const gates = { breaking: values["fail-on-breaking"] === true, layerViolation: values["fail-on-layer-violation"] === true, brokenDocs: values["fail-on-broken-docs"] === true };
        const report = format === "json" ? `${JSON.stringify(prCheckJson(result, gates), null, 2)}\n` : renderPrCheckMarkdown(result, gates);
        if (values.out) {
          const file = resolve(values.out);
          mkdirSync(dirname(file), { recursive: true });
          writeFileSync(file, report);
          io.err(`everdoc pr-check: report → ${file}`);
        } else {
          io.out(report.trimEnd());
        }
        const tripped = evaluateGates(prFindings(result), gates).filter((gate) => gate.tripped);
        for (const gate of tripped) io.err(`everdoc pr-check: ${gate.flag}: ${gate.count} found`);
        return tripped.length > 0 ? 2 : 0;
      }
      case "capture": {
        const { values } = parseArgs({ args: [...rest], options: { config: { type: "string" }, "work-dir": { type: "string" }, "data-dir": { type: "string" }, "local-repo": { type: "string" }, channel: { type: "string" }, flow: { type: "string", multiple: true }, "skip-extract": { type: "boolean" }, "no-cache": { type: "boolean" }, quiet: { type: "boolean" } } });
        const file = configPath(values.config);
        const { config } = await loadConfig(file);
        if (values.channel && !config.channels.some((channel) => channel.name === values.channel)) throw new Error(`Unknown channel "${values.channel}"`);
        const workDir = resolve(values["work-dir"] ?? ".everdoc");
        const dataDir = resolve(values["data-dir"] ?? join(workDir, "out"));
        const log = values.quiet ? undefined : (message: string) => io.err(message);
        // `discover` flows read the channel's route table: extract it first (incremental with the fact cache).
        const loadSnapshot = async (channel: string): Promise<Snapshot> => {
          const snapshotFile = join(dataDir, channel, "snapshot.json");
          if (!values["skip-extract"]) {
            await extractAll({ configPath: file, ...(values["local-repo"] ? { localRepo: values["local-repo"] } : {}), channels: [channel], out: dataDir, workDir, cache: !values["no-cache"], skipDiff: true, ...(log ? { log } : {}), print: (line) => io.err(`capture: ${line}`) });
          } else if (!existsSync(snapshotFile)) {
            throw new Error(`--skip-extract: ${snapshotFile} not found (run everdoc extract --channel ${channel} first)`);
          }
          return JSON.parse(readFileSync(snapshotFile, "utf8")) as Snapshot;
        };
        const result = await runCapture({
          config,
          workDir,
          ...(values.channel ? { channel: values.channel } : {}),
          ...(values.flow ? { flows: values.flow } : {}),
          loadSnapshot,
          ...(log ? { log } : {}),
        });
        for (const item of result.discovered) io.out(`capture: ${item.flow} discovered ${item.screens} screen${item.screens === 1 ? "" : "s"} in ${item.walkthroughs} walkthrough${item.walkthroughs === 1 ? "" : "s"} (${item.skipped} route${item.skipped === 1 ? "" : "s"} skipped) → ${item.manifestPath}`);
        io.out(`capture: ${result.screenshots.length} screenshots of ${result.flows.length} visual flow${result.flows.length === 1 ? "" : "s"} → ${result.destinations.join(", ")} (run everdoc extract or everdoc build to publish them)`);
        return 0;
      }
      case "doctor": {
        const files = rest.filter((arg) => !arg.startsWith("-"));
        if (files.length === 0) throw new Error("everdoc doctor <snapshot.json>...");
        let ok = true;
        for (const file of files) {
          const report = doctorFile(resolve(file));
          io.out(`== ${file}`);
          io.out(report.text);
          if (!report.ok) ok = false;
        }
        return ok ? 0 : 1;
      }
      default:
        io.err(`Unknown command "${command}".\n`);
        io.out(HELP);
        return 2;
    }
  } catch (error) {
    io.err(`everdoc ${command}: ${(error as Error).message}`);
    return 1;
  }
}


/**
 * The optional summaries step. In `everdoc build` it runs only with `llm.mode: "surgical"` and an API
 * key, and otherwise says why it skipped (the build stays deterministic and never fails for it);
 * `everdoc summarize` runs it on request and fails without a key (except for a dry run).
 */
async function runSummaries(input: { llm: LlmConfig | undefined; dataDir: string; workDir: string; io: Io; explicit: boolean; dryRun?: boolean; log?: (message: string) => void }): Promise<boolean> {
  const { io } = input;
  if (!input.explicit && input.llm?.mode !== "surgical") {
    io.err(`summaries: skipped (llm.mode is "${input.llm?.mode ?? "off"}"; set llm: { mode: "surgical" } and an API key to add cached AI summaries)`);
    return true;
  }
  const resolution = resolveLlm(input.llm, process.env);
  let llm: ResolvedLlm;
  if (resolution.ok) {
    llm = resolution.llm;
  } else if (input.dryRun) {
    const provider = input.llm?.provider ?? "anthropic";
    llm = { provider, model: input.llm?.model ?? DEFAULT_MODELS[provider], apiKey: "", apiKeyEnv: "" };
  } else {
    io.err(`summaries: skipped (${resolution.reason}); the site renders without them`);
    return !input.explicit;
  }
  const result = await summarize({ dataDir: input.dataDir, cacheFile: join(input.workDir, "cache", "summaries.json"), llm, ...(input.llm?.budget ? { budget: input.llm.budget } : {}), ...(input.dryRun ? { dryRun: true } : {}), ...(input.log ? { log: input.log } : {}) });
  const unique = result.jobs - result.shared;
  if (input.dryRun) {
    io.out(`summaries (dry run, ${llm.provider} ${llm.model}): ${result.jobs} slots, ${unique} unique, ${result.cached} cached, ${unique - result.cached} to generate (~${result.estimatedTokens.toLocaleString("en-US")} tokens)`);
    return true;
  }
  const extra = [result.skipped ? `${result.skipped} over budget` : "", result.failed ? `${result.failed} failed` : ""].filter(Boolean).join(", ");
  io.out(`summaries (${llm.provider} ${llm.model}): ${unique} unique of ${result.jobs} slots: ${result.cached} cached, ${result.generated} generated${extra ? `, ${extra}` : ""}; ${result.tokens.toLocaleString("en-US")} tokens → ${result.overlayPath}`);
  return result.failed === 0 || !input.explicit;
}

/** Console summary of a diff: headline, counts, and the first breaking changes. */
function describeDiff(diff: SnapshotDiff): string[] {
  const { entities, severity } = diff.summary;
  const lines = [
    `${diff.base.channel ?? diff.base.commit.slice(0, 12)} → ${diff.head.channel ?? diff.head.commit.slice(0, 12)}: ${diff.headline}`,
    `entities: +${entities.added} -${entities.removed} ~${entities.modified} renamed ${entities.renamed} moved ${entities.moved} · ${severity.breaking} breaking, ${severity.notable} notable, ${severity.patch} patch`,
    `commits: ${diff.commits.total} (${diff.commits.source}), ${diff.commits.cited} cited as evidence`,
  ];
  for (const change of diff.entities.filter((item) => item.breaking).slice(0, 10)) {
    const evidence = change.evidence[0];
    lines.push(`  BREAKING ${refEntityKindLabel(change.kind)} ${change.name} (${change.op}): ${change.reasons.slice(0, 2).join("; ")}${evidence ? ` [${evidence.pr !== undefined ? `#${evidence.pr}` : evidence.sha.slice(0, 7)}]` : ""}`);
  }
  return lines;
}
