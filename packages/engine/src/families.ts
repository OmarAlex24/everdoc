import type { Id, Workspace } from "@groundtruth/ir";

export interface Family {
  /** Shared name stem, e.g. `provider` for `provider-*`. */
  stem: string;
  members: Id[];
  /** Members named `<stem>-core`, `-shared`, `-definitions`, `-base`, `-common`, `-registry`, `-testing`. */
  core: Id[];
}

const CORE_SUFFIX = /^(core|shared|common|base|definitions|types|utils|registry|testing|test-utils|kit|sdk)$/;
const MIN_MEMBERS = 3;

/**
 * Name without its scope: the npm scope (`@acme/`), or for Cargo crates the dash prefix every
 * crate of the repository shares (`acme-` in `acme-core`, `acme-cli`), which Rust projects use the
 * way npm projects use a scope.
 */
function scopeStripper(workspaces: readonly Workspace[]): (workspace: Workspace) => string {
  const crates = workspaces.filter((workspace) => workspace.manifest.path.endsWith("Cargo.toml"));
  let prefix: string[] | undefined;
  if (crates.length >= 2) {
    for (const crate of crates) {
      const parts = crate.name.split("-").slice(0, -1);
      if (prefix === undefined) {
        prefix = parts;
        continue;
      }
      let shared = 0;
      while (shared < prefix.length && shared < parts.length && prefix[shared] === parts[shared]) shared++;
      prefix = prefix.slice(0, shared);
    }
  }
  const cargoScope = prefix && prefix.length > 0 ? `${prefix.join("-")}-` : undefined;
  return (workspace) => {
    if (cargoScope && workspace.manifest.path.endsWith("Cargo.toml") && workspace.name.startsWith(cargoScope)) return workspace.name.slice(cargoScope.length);
    return workspace.name.replace(/^@[^/]+\//, "");
  };
}

function jaccard(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  if (a.size === 0 && b.size === 0) return 1;
  let shared = 0;
  for (const item of a) if (b.has(item)) shared++;
  return shared / (a.size + b.size - shared);
}

/**
 * Detects repetitive package families: workspaces whose names share a
 * dash-separated stem (`provider-acp`, `provider-cursor`, ...) with at least
 * three members and similar dependencies. Among overlapping candidates the
 * largest family wins; ties prefer the longer (more specific) stem.
 */
export function detectFamilies(workspaces: readonly Workspace[]): Family[] {
  const baseName = scopeStripper(workspaces);
  const byStem = new Map<string, Workspace[]>();
  for (const workspace of workspaces) {
    const parts = baseName(workspace).split("-");
    for (let cut = 1; cut < parts.length; cut++) {
      const stem = parts.slice(0, cut).join("-");
      let list = byStem.get(stem);
      if (!list) byStem.set(stem, (list = []));
      list.push(workspace);
    }
  }
  const candidates = [...byStem.entries()]
    .filter(([, members]) => members.length >= MIN_MEMBERS)
    .map(([stem, members]) => ({ stem, members }))
    .filter(({ members }) => similarDependencies(members))
    .sort((a, b) => b.members.length - a.members.length || b.stem.length - a.stem.length || (a.stem < b.stem ? -1 : 1));

  const assigned = new Set<Id>();
  const families: Family[] = [];
  for (const candidate of candidates) {
    // A longer stem with exactly the same members is more specific (`secret-provider` over `secret`).
    const sameMembers = candidates.find(
      (other) => other.stem.length > candidate.stem.length && other.members.length === candidate.members.length && other.stem.startsWith(`${candidate.stem}-`),
    );
    if (sameMembers) continue;
    const free = candidate.members.filter((member) => !assigned.has(member.id));
    if (free.length < MIN_MEMBERS || free.length !== candidate.members.length) continue;
    for (const member of free) assigned.add(member.id);
    const core = free.filter((member) => CORE_SUFFIX.test(baseName(member).slice(candidate.stem.length + 1))).map((member) => member.id);
    families.push({ stem: candidate.stem, members: free.map((member) => member.id).sort(), core: core.sort() });
  }
  return families.sort((a, b) => (a.stem < b.stem ? -1 : 1));
}

function similarDependencies(members: readonly Workspace[]): boolean {
  if (members.length < MIN_MEMBERS) return false;
  const sets = members.map((member) => new Set([...member.dependencies, ...(member.externalDependencies ?? [])]));
  let total = 0;
  let pairs = 0;
  for (let i = 0; i < sets.length; i++) {
    for (let j = i + 1; j < sets.length; j++) {
      total += jaccard(sets[i] as Set<string>, sets[j] as Set<string>);
      pairs++;
    }
  }
  const sameParentDir = new Set(members.map((member) => member.path.split("/").slice(0, -1).join("/"))).size === 1;
  return pairs === 0 ? false : total / pairs >= 0.15 || sameParentDir;
}
