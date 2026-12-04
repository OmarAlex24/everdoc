import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { ENGINE_VERSION, findConfig, loadConfig, repoSource, resolveChannels, runExtract, writeRefsLock } from "@groundtruth/engine";
import { jsExtractors } from "@groundtruth/extractors-js";
import { refEntityKindLabel, type SnapshotDiff } from "@groundtruth/ir";
import { renderDiffMarkdown } from "@groundtruth/llms";
import { createDirectoryDataSource, createRemoteDataSource, startStdioMcpServer } from "@groundtruth/mcp";
import { doctorFile } from "./doctor.js";
import { computeDiff, diffPath, readSnapshot, writeJson, writeLlmsOutputs } from "./outputs.js";

export { doctor, doctorFile, type DoctorReport } from "./doctor.js";
export { computeDiff, readOutputDir, writeLlmsOutputs } from "./outputs.js";

const HELP = `grt ${ENGINE_VERSION} — Groundtruth: architecture docs compiled from code

Usage:
  grt resolve [--config <file>] [--local-repo <dir>] [--out <refs.lock.json>] [--print-key]
  grt extract [--config <file>] [--local-repo <dir>] [--channel <name>]... [--out <dir>] [--work-dir <dir>] [--no-cache] [--skip-diff] [--llms] [--site-url <url>]
  grt diff <base/snapshot.json> <head/snapshot.json> [--out diff.json] [--markdown diff.md] [--repo <dir>] [--config <file>] [--fetch-missing]
  grt llms --dir <outDir> [--site-url <url>] [--config <file>] [--title <text>]
  grt mcp [--dir <outDir> | --remote <url>] [--channel <name>]
  grt doctor <snapshot.json>...

Options:
  --config         groundtruth.config.ts (default: ./groundtruth.config.ts)
  --local-repo     read refs and trees from a local clone (never modified)
  --channel        extract only this channel (repeatable; default: all); default channel for mcp
  --out            refs.lock.json (resolve), output directory (extract, default .gt/out), or diff.json (diff)
  --work-dir       materialized trees and fact cache (default: ./.gt)
  --no-cache       ignore the per-file fact cache
  --skip-diff      do not write compare/<base>...<head>/diff.json for the config's compare pairs
  --llms           also write llms.txt, <channel>/llms-full.txt, and the Markdown tree
  --site-url       public site URL used for links in llms.txt (default: config site.baseUrl)
  --repo           git repository with both commits: adds base..head commit/PR evidence to diffs
  --fetch-missing  in a partial clone, fetch the blobs needed for symbol-level evidence
  --markdown       also write the diff as Markdown
  --dir            output directory written by grt extract (default .gt/out)
  --remote         base URL of a deployed Groundtruth site
`;

interface Io {
  out: (text: string) => void;
  err: (text: string) => void;
}

const defaultIo: Io = { out: (text) => process.stdout.write(text + "\n"), err: (text) => process.stderr.write(text + "\n") };

function configPath(value: string | undefined): string {
  const path = value ? resolve(value) : findConfig(process.cwd());
  if (!path) throw new Error("No groundtruth.config.ts found; pass --config <file>");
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
      case "resolve": {
        const { values } = parseArgs({
          args: [...rest],
          options: { config: { type: "string" }, "local-repo": { type: "string" }, out: { type: "string" }, "print-key": { type: "boolean" }, channel: { type: "string", multiple: true } },
        });
        const { config } = await loadConfig(configPath(values.config));
        const lock = resolveChannels(config, { source: repoSource(config.repo.url, values["local-repo"]), ...(values.channel ? { channels: values.channel } : {}) });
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
        const config = configPath(values.config);
        const out = resolve(values.out ?? ".gt/out");
        const result = await runExtract({
          configPath: config,
          ...(values["local-repo"] ? { localRepo: values["local-repo"] } : {}),
          ...(values.channel ? { channels: values.channel } : {}),
          out,
          ...(values["work-dir"] ? { workDir: values["work-dir"] } : {}),
          cache: !values["no-cache"],
          extractors: jsExtractors,
          ...(log ? { log } : {}),
        });
        for (const channel of result.channels) {
          const { stats } = channel;
          io.out(
            `${channel.channel}: ${channel.snapshotPath} — ${channel.snapshot.workspaces.length} workspaces, ${channel.snapshot.entities.length} entities, ${channel.snapshot.flows.length} flows, ${stats.files.modules} modules (${stats.files.cached} cached) in ${channel.durationMs} ms`,
          );
        }
        const { config: resolved } = await loadConfig(config);
        if (!values["skip-diff"]) {
          const extracted = new Map(result.channels.map((channel) => [channel.channel, channel.snapshot]));
          for (const pair of resolved.compare) {
            const base = extracted.get(pair.base);
            const head = extracted.get(pair.head);
            if (!base || !head) continue;
            const diff = computeDiff(base, head, { ...(result.repoDir ? { repo: result.repoDir } : {}), config: resolved, fetchMissing: result.source.kind === "remote", ...(log ? { log } : {}) });
            const path = diffPath(out, diff);
            writeJson(path, diff);
            io.out(`${pair.base}...${pair.head}: ${path} — ${diff.headline}`);
          }
        }
        if (values.llms) {
          const written = writeLlmsOutputs(out, { config: resolved, ...(values["site-url"] ? { siteUrl: values["site-url"] } : {}), ...(log ? { log } : {}) });
          io.out(`llms: ${written.files} files → ${out}`);
        }
        io.out(`done in ${Math.round(performance.now() - started)} ms (key ${result.lock.key})`);
        return 0;
      }
      case "diff": {
        const { values, positionals } = parseArgs({
          args: [...rest],
          allowPositionals: true,
          options: { out: { type: "string" }, markdown: { type: "string" }, repo: { type: "string" }, config: { type: "string" }, "fetch-missing": { type: "boolean" }, quiet: { type: "boolean" } },
        });
        if (positionals.length !== 2) throw new Error("grt diff <base/snapshot.json> <head/snapshot.json>");
        const base = readSnapshot(resolve(positionals[0] as string));
        const head = readSnapshot(resolve(positionals[1] as string));
        const configFile = values.config ? resolve(values.config) : findConfig(process.cwd());
        const config = configFile ? (await loadConfig(configFile)).config : undefined;
        const diff = computeDiff(base, head, { ...(values.repo ? { repo: resolve(values.repo) } : {}), ...(config ? { config } : {}), fetchMissing: values["fetch-missing"] === true, ...(values.quiet ? {} : { log: (message: string) => io.err(message) }) });
        if (values.out) writeJson(resolve(values.out), diff);
        if (values.markdown) writeFileSync(resolve(values.markdown), renderDiffMarkdown(diff, { repoUrl: head.meta.repo.url }) + "\n");
        for (const line of describeDiff(diff)) io.out(line);
        return 0;
      }
      case "llms": {
        const { values } = parseArgs({ args: [...rest], options: { dir: { type: "string" }, "site-url": { type: "string" }, config: { type: "string" }, title: { type: "string" } } });
        const configFile = values.config ? resolve(values.config) : findConfig(process.cwd());
        const config = configFile ? (await loadConfig(configFile)).config : undefined;
        const dir = resolve(values.dir ?? ".gt/out");
        const written = writeLlmsOutputs(dir, { ...(config ? { config } : {}), ...(values["site-url"] ? { siteUrl: values["site-url"] } : {}), ...(values.title ? { title: values.title } : {}) });
        io.out(`llms.txt (${written.bytes.llmsTxt} B), ${Object.entries(written.bytes.full).map(([name, size]) => `${name}/llms-full.txt (${size} B)`).join(", ")}, ${written.files} files → ${dir}`);
        return 0;
      }
      case "mcp": {
        const { values } = parseArgs({ args: [...rest], options: { dir: { type: "string" }, remote: { type: "string" }, channel: { type: "string" } } });
        if (values.dir && values.remote) throw new Error("pass either --dir or --remote, not both");
        const source = values.remote ? createRemoteDataSource(values.remote) : createDirectoryDataSource(resolve(values.dir ?? ".gt/out"));
        const channels = await source.channels();
        if (channels.length === 0) throw new Error(`No snapshots found in ${source.origin}`);
        await startStdioMcpServer(source, values.channel ? { defaultChannel: values.channel } : {});
        io.err(`grt mcp: serving ${channels.join(", ")} from ${source.origin} over stdio`);
        return 0;
      }
      case "doctor": {
        const files = rest.filter((arg) => !arg.startsWith("-"));
        if (files.length === 0) throw new Error("grt doctor <snapshot.json>...");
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
    io.err(`grt ${command}: ${(error as Error).message}`);
    return 1;
  }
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
