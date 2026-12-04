import type { CommitEvidence, CommitInfo, GitRangeCommit, Id, RefEntity } from "@groundtruth/ir";

export type EvidenceCommit = CommitInfo & Partial<Pick<GitRangeCommit, "files" | "changes">>;

/** What a change needs to be linked to commits. */
export interface EvidenceTarget {
  ids: Id[];
  base?: RefEntity;
  head?: RefEntity;
  /** Field change paths (their leaf names become search tokens). */
  paths: string[];
  /** Additional files where the change surfaced (schemas reached through refs). */
  files: string[];
}

const GENERIC = new Set([
  "input",
  "output",
  "error",
  "flags",
  "args",
  "params",
  "query",
  "body",
  "response",
  "payload",
  "shape",
  "type",
  "default",
  "required",
  "optional",
  "description",
  "deprecated",
  "position",
  "short",
  "aliases",
  "key",
  "repeatable",
  "stream",
  "transport",
  "direction",
  "format",
  "layout",
  "array",
  "string",
  "number",
  "boolean",
  "null",
  "undefined",
  "_tag",
]);

export class EvidenceIndex {
  private readonly byFile = new Map<string, number[]>();
  private readonly byEntity = new Map<Id, number[]>();
  private readonly patterns = new Map<string, RegExp>();
  readonly hasFiles: boolean;

  constructor(readonly commits: readonly EvidenceCommit[]) {
    commits.forEach((commit, index) => {
      for (const file of commit.files ?? []) push(this.byFile, file, index);
      for (const id of commit.entities ?? []) push(this.byEntity, id, index);
    });
    this.hasFiles = commits.some((commit) => commit.files !== undefined);
  }

  /** Commits backing a change, newest first: symbol-level matches, else a few file-level ones, else history links. */
  find(target: EvidenceTarget, max: number): CommitEvidence[] {
    const files = [...new Set([target.base?.source.path, target.head?.source.path, ...target.files].filter((path): path is string => !!path))].sort();
    const tokens = [...new Set([...identityTokens(target.base), ...identityTokens(target.head), ...target.paths.map(leafToken).filter((token): token is string => !!token)])];
    const symbol = new Set<number>();
    const file = new Set<number>();
    for (const path of files) {
      for (const index of this.byFile.get(path) ?? []) {
        const commit = this.commits[index] as EvidenceCommit;
        const text = commit.changes?.[path];
        if (text === undefined) file.add(index);
        else if (tokens.some((token) => this.pattern(token).test(text))) symbol.add(index);
        else file.add(index);
      }
    }
    for (const index of symbol) file.delete(index);
    let chosen: Array<{ index: number; match: CommitEvidence["match"] }>;
    if (symbol.size > 0) chosen = [...symbol].map((index) => ({ index, match: "symbol" as const }));
    else if (file.size > 0 && file.size <= 3) chosen = [...file].map((index) => ({ index, match: "file" as const }));
    else if (!this.hasFiles) {
      // Snapshot history only records entities per touched file; with real file lists the
      // file-level rule above already decided.
      const history = new Set<number>();
      for (const id of target.ids) for (const index of this.byEntity.get(id) ?? []) history.add(index);
      chosen = history.size <= 5 ? [...history].map((index) => ({ index, match: "history" as const })) : [];
    } else chosen = [];
    return chosen
      .map(({ index, match }) => ({ commit: this.commits[index] as EvidenceCommit, match }))
      .sort((a, b) => newestFirst(a.commit, b.commit))
      .slice(0, max)
      .map(({ commit, match }) => {
        const evidence: CommitEvidence = { sha: commit.sha, subject: commit.subject, match };
        if (commit.pr !== undefined) evidence.pr = commit.pr;
        return evidence;
      });
  }

  private pattern(token: string): RegExp {
    let pattern = this.patterns.get(token);
    if (!pattern) {
      pattern = new RegExp(`(^|[^A-Za-z0-9_$])${token.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")}($|[^A-Za-z0-9_$])`, "m");
      this.patterns.set(token, pattern);
    }
    return pattern;
  }
}

export function newestFirst(a: CommitInfo, b: CommitInfo): number {
  const delta = Date.parse(b.date) - Date.parse(a.date);
  if (delta !== 0 && Number.isFinite(delta)) return delta;
  return a.sha < b.sha ? -1 : a.sha > b.sha ? 1 : 0;
}

/** Strings that identify an entity in source code. */
function identityTokens(entity: RefEntity | undefined): string[] {
  if (!entity) return [];
  const tokens: string[] = [];
  switch (entity.kind) {
    case "rpc":
      tokens.push(entity.method);
      break;
    case "cli-command":
      tokens.push(entity.command[entity.command.length - 1] ?? entity.name);
      break;
    case "http-route":
    case "route":
      tokens.push(entity.path);
      break;
    case "ipc-channel":
      tokens.push(entity.channel);
      break;
    case "mcp-resource":
      tokens.push(entity.uri);
      break;
    case "external-process":
      tokens.push(entity.command);
      break;
    case "config-file":
      tokens.push(entity.path.slice(entity.path.lastIndexOf("/") + 1));
      break;
    default:
      tokens.push(entity.name);
  }
  if (entity.source.symbol) tokens.push(entity.source.symbol);
  return tokens.filter((token) => token.length >= 2);
}

/** The most specific identifier of a field-change path, e.g. `projectId` for `input.projectId`. */
function leafToken(path: string): string | undefined {
  const segments = path.split(/[.[\]<>{}=]+/).filter(Boolean).reverse();
  return segments.find((segment) => /^[A-Za-z_$][\w$-]{2,}$/.test(segment) && !GENERIC.has(segment));
}

function push<K>(map: Map<K, number[]>, key: K, value: number): void {
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
}
