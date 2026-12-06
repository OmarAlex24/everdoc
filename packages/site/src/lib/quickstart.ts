/**
 * "Quickstart" for the home page, derived only from the snapshot: the repository's top-level CLI
 * binary (a workspace entrypoint declared as a bin, e.g. `package.json#bin` or a Cargo `[[bin]]`,
 * whose name starts extracted `cli-command` paths), its usage line, and its top-level subcommands.
 */
import type { CliCommandEntity, CliFlag, RefEntity, Snapshot, Workspace } from "@everdoc/ir";

export interface CliQuickstart {
  /** Binary name, e.g. `acme`. */
  bin: string;
  workspace: Workspace;
  /** The command whose path is just the binary, when extracted. */
  root?: CliCommandEntity;
  /** Usage synopsis of the binary itself: `acme <dir> [options]`, or `acme <command>` without a root command. */
  usage: string;
  /** Up to four flags of the root command, as `--name <type>`. */
  flags: string[];
  /** Top-level subcommands (`acme serve`), described ones and wider command trees first. */
  commands: CliCommandEntity[];
  /** Every extracted command of the binary, including nested ones. */
  total: number;
}

const isCli = (entity: RefEntity): entity is CliCommandEntity => entity.kind === "cli-command";

function flagLabel(flag: CliFlag): string {
  const type = flag.type?.kind === "primitive" && flag.type.name !== "boolean" ? ` <${flag.type.name}>` : "";
  return `--${flag.name}${type}`;
}

function oneLine(text: string | undefined, max: number): string {
  const line = (text ?? "").replace(/\s+/g, " ").trim();
  if (line.length <= max) return line;
  const cut = line.slice(0, max - 1);
  return `${cut.slice(0, Math.max(cut.lastIndexOf(" "), max / 2))}…`;
}

/**
 * The binary with the most extracted commands, or `undefined` when no declared binary has any (a
 * library, or a CLI framework the extractors do not read). Ties go to the alphabetically first name.
 */
export function cliQuickstart(snapshot: Snapshot, limit = 6): CliQuickstart | undefined {
  const commands = snapshot.entities.filter(isCli);
  if (commands.length === 0) return undefined;
  let best: { bin: string; workspace: Workspace; own: CliCommandEntity[] } | undefined;
  for (const workspace of snapshot.workspaces) {
    for (const entry of workspace.entrypoints) {
      const bin = entry.symbol;
      if (!bin) continue;
      const own = commands.filter((command) => command.command[0] === bin && (command.workspace === undefined || command.workspace === workspace.id));
      if (own.length === 0) continue;
      if (!best || own.length > best.own.length || (own.length === best.own.length && bin < best.bin)) best = { bin, workspace, own };
    }
  }
  if (!best) return undefined;
  const { bin, workspace, own } = best;
  const root = own.find((command) => command.command.length === 1);
  const subcommands = (command: CliCommandEntity) => Number(command.attributes?.["subcommands"] ?? 0);
  const top = own
    .filter((command) => command.command.length === 2)
    .sort((a, b) => Number(Boolean(b.description)) - Number(Boolean(a.description)) || subcommands(b) - subcommands(a) || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    .slice(0, limit);
  const args = (root?.args ?? []).map((arg) => ` <${arg.name}>`).join("");
  const usage = root ? `${bin}${args}${root.flags.length > 0 ? " [options]" : ""}` : `${bin} <command>`;
  const flags = (root?.flags ?? [])
    .filter((flag) => !flag.deprecated)
    .slice(0, 4)
    .map(flagLabel);
  return { bin, workspace, ...(root ? { root } : {}), usage, flags, commands: top, total: own.length };
}

/**
 * Lines `<command>  # <description>` with the comments aligned, for a copyable code block; each line
 * fits in `columns` characters, the width of a half-column code block next to the right rail
 * (descriptions are shortened, never below 24 characters).
 */
export function commandLines(commands: readonly CliCommandEntity[], columns = 50): string {
  const width = Math.max(0, ...commands.map((command) => command.command.join(" ").length));
  const max = Math.max(24, columns - width - 4);
  return commands
    .map((command) => {
      const name = command.command.join(" ");
      const description = oneLine(command.description, max);
      return description ? `${name.padEnd(width)}  # ${description}` : name;
    })
    .join("\n");
}

/** The usage block: the synopsis, then one line per root flag (names and value types; details live in the CLI reference). */
export function usageLines(quickstart: Pick<CliQuickstart, "usage" | "flags">): string {
  return [quickstart.usage, ...quickstart.flags.map((flag) => `  ${flag}`)].join("\n");
}
