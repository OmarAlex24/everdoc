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
