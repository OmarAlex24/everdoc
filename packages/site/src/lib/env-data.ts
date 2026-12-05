/**
 * Environment reference data shared by the build (which writes `/<channel>/data/env.json`) and the
 * Env Explorer island (which fetches it): the row model, its compact wire format, and the grouping
 * both the server-rendered outline and the island use. Client-safe: no snapshot imports.
 */
import { OTHER_GROUP, prefixGroups } from "./grouping.js";
import type { DiffMark } from "./protocol.js";

export interface EnvRow {
  name: string;
  anchor: string;
  phase: "runtime" | "build" | "both";
  via: string;
  required: boolean;
  default?: string;
  secret: boolean;
  workspace?: string;
  workspaceHref?: string;
  /** Owning package family (e.g. `provider-*`) or workspace, for grouping. */
  owner?: string;
  description?: string;
  /** First readers (`path:line`), each with its permalink. */
  readers: Array<{ label: string; href?: string }>;
  readerTotal: number;
  mark?: DiffMark;
}

/** `env.json`: rows with workspaces and permalink prefixes factored out (readers keep only `path:line` and the URL tail). */
export interface EnvData {
  v: 1;
  /** Shared prefix of every reader permalink. */
  linkBase: string;
  workspaces: Array<{ name: string; href?: string; owner?: string }>;
  rows: Array<{
    name: string;
    anchor: string;
    phase: EnvRow["phase"];
    via: string;
    required?: 1;
    default?: string;
    secret?: 1;
    /** Index into `workspaces`. */
    w?: number;
    /** Owner when it differs from the workspace's (a package family). */
    owner?: string;
    description?: string;
    /** `[path:line, permalink tail after linkBase]`. */
    readers: Array<[string, string?]>;
    readerTotal: number;
    mark?: DiffMark;
  }>;
}

/** Longest shared prefix of the URLs that ends with `/`. */
function commonPrefix(values: readonly string[]): string {
  if (values.length === 0) return "";
  let prefix = (values[0] as string).slice(0, (values[0] as string).lastIndexOf("/") + 1);
  for (const value of values) while (!value.startsWith(prefix)) prefix = prefix.slice(0, prefix.lastIndexOf("/", prefix.length - 2) + 1);
  return prefix;
}

export function packEnvRows(rows: readonly EnvRow[]): EnvData {
  const hrefs = rows.flatMap((row) => row.readers.map((reader) => reader.href).filter((href): href is string => !!href));
  const linkBase = commonPrefix(hrefs);
  const workspaces: EnvData["workspaces"] = [];
  const index = new Map<string, number>();
  return {
    v: 1,
    linkBase,
    workspaces,
    rows: rows.map((row) => {
      let w: number | undefined;
      if (row.workspace !== undefined) {
        const key = `${row.workspace}\u0000${row.workspaceHref ?? ""}`;
        w = index.get(key);
        if (w === undefined) {
          w = workspaces.length;
          index.set(key, w);
          workspaces.push({ name: row.workspace, ...(row.workspaceHref ? { href: row.workspaceHref } : {}), ...(row.owner ? { owner: row.owner } : {}) });
        }
      }
      const owner = w !== undefined ? workspaces[w]?.owner : undefined;
      return {
        name: row.name,
        anchor: row.anchor,
        phase: row.phase,
        via: row.via,
        ...(row.required ? { required: 1 as const } : {}),
        ...(row.default !== undefined ? { default: row.default } : {}),
        ...(row.secret ? { secret: 1 as const } : {}),
        ...(w !== undefined ? { w } : {}),
        ...(row.owner && row.owner !== owner ? { owner: row.owner } : {}),
        ...(row.description ? { description: row.description } : {}),
        readers: row.readers.map((reader): [string, string?] => (reader.href ? [reader.label, reader.href.startsWith(linkBase) && linkBase ? reader.href.slice(linkBase.length) : reader.href] : [reader.label])),
        readerTotal: row.readerTotal,
        ...(row.mark ? { mark: row.mark } : {}),
      };
    }),
  };
}

export function unpackEnvData(data: EnvData): EnvRow[] {
  return data.rows.map((row) => {
    const workspace = row.w !== undefined ? data.workspaces[row.w] : undefined;
    const owner = row.owner ?? workspace?.owner;
    return {
      name: row.name,
      anchor: row.anchor,
      phase: row.phase,
      via: row.via,
      required: row.required === 1,
      ...(row.default !== undefined ? { default: row.default } : {}),
      secret: row.secret === 1,
      ...(workspace ? { workspace: workspace.name } : {}),
      ...(owner ? { owner } : {}),
      ...(workspace?.href ? { workspaceHref: workspace.href } : {}),
      ...(row.description ? { description: row.description } : {}),
      readers: row.readers.map(([label, tail]) => ({ label, ...(tail !== undefined ? { href: /^[a-z][a-z0-9+.-]*:/i.test(tail) ? tail : `${data.linkBase}${tail}` } : {}) })),
      readerTotal: row.readerTotal,
      ...(row.mark ? { mark: row.mark } : {}),
    };
  });
}

export type EnvGroupMode = "prefix" | "owner";
export const NO_OWNER = "Repository";

/** Group title of every variable for `mode`, and the group order (largest first, the catch-all last). */
export function envGrouping(rows: readonly Pick<EnvRow, "name" | "owner">[], mode: EnvGroupMode): { groupOf: (row: Pick<EnvRow, "name" | "owner">) => string; order: string[] } {
  const prefixOf = new Map<string, string>();
  if (mode === "prefix") for (const group of prefixGroups(rows.map((row) => row.name))) for (const name of group.names) prefixOf.set(name, group.title);
  const groupOf = (row: Pick<EnvRow, "name" | "owner">) => (mode === "prefix" ? (prefixOf.get(row.name) ?? OTHER_GROUP) : (row.owner ?? NO_OWNER));
  const sizes = new Map<string, number>();
  for (const row of rows) sizes.set(groupOf(row), (sizes.get(groupOf(row)) ?? 0) + 1);
  const last = mode === "prefix" ? OTHER_GROUP : NO_OWNER;
  const order = [...sizes].sort((a, b) => Number(a[0] === last) - Number(b[0] === last) || b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).map(([title]) => title);
  return { groupOf, order };
}
