import type { RefEntity } from "@groundtruth/ir";

export interface EntityGroup {
  title: string;
  note?: string;
  entities: RefEntity[];
}

/** Groups entities by a key, keeping groups and members sorted by name. */
export function groupBy(entities: readonly RefEntity[], key: (entity: RefEntity) => string, note?: (title: string, list: RefEntity[]) => string | undefined): EntityGroup[] {
  const map = new Map<string, RefEntity[]>();
  for (const entity of entities) {
    const name = key(entity);
    const list = map.get(name) ?? [];
    list.push(entity);
    map.set(name, list);
  }
  return [...map]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([title, list]) => {
      const sorted = list.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0) || (a.id < b.id ? -1 : 1));
      const text = note?.(title, sorted);
      return { title, entities: sorted, ...(text ? { note: text } : {}) };
    });
}

export const OTHER_GROUP = "Other";

export interface NameGroup {
  /** `A_B_*`, `A_*`, or {@link OTHER_GROUP}. */
  title: string;
  names: string[];
}

/**
 * Groups names (e.g. environment variables) by their longest meaningful shared prefix:
 * `A_B_*` when at least three names start with `A_B_`, else `A_*` when at least two of the
 * remaining names start with `A_`, else {@link OTHER_GROUP}. Largest groups first, `Other` last.
 */
export function prefixGroups(names: readonly string[], separator = "_"): NameGroup[] {
  const unique = [...new Set(names)].sort();
  const segments = (name: string) => (name.startsWith(separator) ? [] : name.split(separator));
  const prefix = (name: string, depth: number) => {
    const parts = segments(name);
    // A prefix must leave at least one segment after it (`A_B` alone is not in `A_B_*`).
    return parts.length > depth && parts.slice(0, depth).every(Boolean) ? `${parts.slice(0, depth).join(separator)}${separator}*` : undefined;
  };
  const count = (list: readonly string[], depth: number) => {
    const counts = new Map<string, number>();
    for (const name of list) {
      const key = prefix(name, depth);
      if (key) counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    return counts;
  };
  const groups = new Map<string, string[]>();
  const add = (title: string, name: string) => groups.set(title, [...(groups.get(title) ?? []), name]);
  const two = count(unique, 2);
  const rest = unique.filter((name) => {
    const key = prefix(name, 2);
    if (key && (two.get(key) ?? 0) >= 3) {
      add(key, name);
      return false;
    }
    return true;
  });
  const one = count(rest, 1);
  for (const name of rest) {
    const key = prefix(name, 1);
    add(key && (one.get(key) ?? 0) >= 2 ? key : OTHER_GROUP, name);
  }
  return [...groups]
    .map(([title, list]) => ({ title, names: list }))
    .sort((a, b) => Number(a.title === OTHER_GROUP) - Number(b.title === OTHER_GROUP) || b.names.length - a.names.length || (a.title < b.title ? -1 : 1));
}

/** Namespace of a channel-like name: the part before the first `:`, `/`, or `.` (else `general`). */
export function channelNamespace(name: string): string {
  const match = /^([^:/.]+)[:/.]/.exec(name);
  return match ? (match[1] as string) : "general";
}

/** Name of the directory that holds an entity's definition, e.g. `pullRequests` for `.../pullRequests/tools.ts`. */
export function sourceDirName(entity: RefEntity): string {
  const parts = entity.source.path.split("/");
  return parts.length > 1 ? (parts[parts.length - 2] as string) : "root";
}
