import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { ENGINE_VERSION, findConfig, loadConfig, repoSource, resolveChannels, runExtract, writeRefsLock } from "@groundtruth/engine";
import { jsExtractors } from "@groundtruth/extractors-js";
import { doctorFile } from "./doctor.js";

export { doctor, doctorFile, type DoctorReport } from "./doctor.js";

const HELP = `grt ${ENGINE_VERSION} — Groundtruth: architecture docs compiled from code

Usage:
  grt resolve [--config <file>] [--local-repo <dir>] [--out <refs.lock.json>] [--print-key]
  grt extract [--config <file>] [--local-repo <dir>] [--channel <name>]... [--out <dir>] [--work-dir <dir>] [--no-cache]
  grt doctor <snapshot.json>...

Options:
  --config      groundtruth.config.ts (default: ./groundtruth.config.ts)
  --local-repo  read refs and trees from a local clone (never modified)
  --channel     extract only this channel (repeatable; default: all)
  --out         output: refs.lock.json path (resolve) or directory (extract, default .gt/out)
  --work-dir    materialized trees and fact cache (default: ./.gt)
  --no-cache    ignore the per-file fact cache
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
          },
        });
        const started = performance.now();
        const result = await runExtract({
          configPath: configPath(values.config),
          ...(values["local-repo"] ? { localRepo: values["local-repo"] } : {}),
          ...(values.channel ? { channels: values.channel } : {}),
          out: values.out ?? ".gt/out",
          ...(values["work-dir"] ? { workDir: values["work-dir"] } : {}),
          cache: !values["no-cache"],
          extractors: jsExtractors,
          ...(values.quiet ? {} : { log: (message: string) => io.err(message) }),
        });
        for (const channel of result.channels) {
          const { stats } = channel;
          io.out(
            `${channel.channel}: ${channel.snapshotPath} — ${channel.snapshot.workspaces.length} workspaces, ${channel.snapshot.entities.length} entities, ${channel.snapshot.flows.length} flows, ${stats.files.modules} modules (${stats.files.cached} cached) in ${channel.durationMs} ms`,
          );
        }
        io.out(`done in ${Math.round(performance.now() - started)} ms (key ${result.lock.key})`);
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

