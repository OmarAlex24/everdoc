import type { Id, Severity, SourceRef } from "@everdoc/ir";
import { databaseTableEntityId, type DatabaseIndex, type DatabaseSchema, type DatabaseTable } from "./db.js";

export type DatabaseCheckId =
  | "db/fk-missing-index"
  | "db/sqlite-foreign-keys-pragma-missing"
  | "db/missing-primary-key"
  | "db/redundant-index"
  | "db/unindexed-query-filter"
  | "db/query-unknown-table";

/** Workspace layout used to scope query checks in multi-workspace repositories. */
export interface DatabaseAuditScope {
  workspaceOf(path: string): Id | undefined;
  /** Workspace dependency IDs, so a query can see tables defined by the workspaces it depends on. */
  dependencies?: ReadonlyMap<Id, readonly Id[]>;
}

export interface DatabaseFindingEvidence {
  text: string;
  path?: string;
  line?: number;
  entity?: Id;
  workspace?: Id;
}

/** Audit result shape used by database checks. It mirrors Everdoc's finding vocabulary without depending on engine internals. */
export interface DatabaseFinding {
  id: string;
  check: DatabaseCheckId;
  tier: "defect" | "risk" | "hygiene";
  basis: "proven";
  severity: Severity;
  title: string;
  why: string;
  fix: string;
  docs: string[];
  location: SourceRef;
  workspace?: Id;
  entity?: Id;
  evidence: DatabaseFindingEvidence[];
}

const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const key = (xs: readonly string[]) => xs.join("\u0000");
const entity = (table: DatabaseTable): Id => databaseTableEntityId(table.name);
const evidence = (text: string, source?: SourceRef, table?: DatabaseTable): DatabaseFindingEvidence => ({
  text,
  ...(source ? { path: source.path, ...(source.line !== undefined ? { line: source.line } : {}) } : {}),
  ...(table ? { entity: entity(table) } : {}),
});

function finding(
  check: DatabaseCheckId,
  tier: DatabaseFinding["tier"],
  severity: Severity,
  idParts: readonly string[],
  title: string,
  why: string,
  fix: string,
  location: SourceRef,
  table: DatabaseTable | undefined,
  items: DatabaseFindingEvidence[],
): DatabaseFinding {
  return {
    id: `${check}/${idParts.map((x) => x.replaceAll("/", "⁄")).join("/")}`,
    check,
    tier,
    basis: "proven",
    severity,
    title,
    why,
    fix,
    docs: [],
    location,
    ...(table ? { entity: entity(table) } : {}),
    evidence: items,
  };
}

function prefixCovered(columns: readonly string[], covered: readonly string[]): boolean {
  return columns.length > 0 && covered.length >= columns.length && columns.every((column, i) => covered[i] === column);
}

const predicate = (index: DatabaseIndex) => index.where ?? "";

/** Bookkeeping tables that migration frameworks create at runtime; repositories never declare them. */
const MIGRATION_TABLES = new Set(["_prisma_migrations", "schema_migrations", "flyway_schema_history", "alembic_version", "knex_migrations", "knex_migrations_lock"]);
const isMigrationTable = (table: string) => MIGRATION_TABLES.has(table) || /_migrations$/.test(table);
/** One-time migrations and maintenance/dev scripts run rarely or once, so per-query index coverage does not apply. */
const ONE_TIME_SQL_PATH = /(^|\/)(?:migrations?|migrate|seeds?|scripts)\//i;

function simpleIndexes(table: DatabaseTable): DatabaseIndex[] {
  return table.indexes.filter((index) => index.expression !== true && index.columns.length > 0);
}

function fkCovered(table: DatabaseTable, columns: readonly string[]): boolean {
  return prefixCovered(columns, table.primaryKey) || simpleIndexes(table).some((index) => prefixCovered(columns, index.columns));
}

function isJoinTable(table: DatabaseTable): boolean {
  const fkColumns = new Set(table.foreignKeys.flatMap((fk) => fk.columns));
  return table.foreignKeys.length >= 2 && table.columns.length > 0 && table.columns.every((column) => fkColumns.has(column.name));
}

function auditFkIndexes(model: DatabaseSchema): DatabaseFinding[] {
  const out: DatabaseFinding[] = [];
  for (const table of model.tables) {
    for (const fk of table.foreignKeys) {
      if (fk.columns.length === 0 || fkCovered(table, fk.columns)) continue;
      const cols = fk.columns.join(", ");
      out.push(finding(
        "db/fk-missing-index",
        "risk",
        "warning",
        [table.name, ...fk.columns],
        `Foreign key ${table.name}(${cols}) has no covering index`,
        `The foreign key columns (${cols}) are not a left-prefix of the primary key or any declared index on ${table.name}. Cascading deletes, joins, and reference validation must scan the table or use a less selective access path.`,
        `Add an index on ${table.name} whose leading columns are (${cols}), in foreign-key order.`,
        fk.source,
        table,
        [evidence(`FOREIGN KEY (${cols}) REFERENCES ${fk.targetTable}(${fk.targetColumns.join(", ")})`, fk.source, table)],
      ));
    }
  }
  return out;
}

function auditPragma(model: DatabaseSchema): DatabaseFinding[] {
  const fks = model.tables.filter((table) => table.dialect === "sqlite" && table.foreignKeys.length > 0);
  if (fks.length === 0 || model.sqliteDrivers.length === 0 || model.foreignKeysPragma.enabled) return [];
  const firstFk = [...fks.flatMap((table) => table.foreignKeys)].sort((a, b) => (a.source.path < b.source.path ? -1 : a.source.path > b.source.path ? 1 : 0) || (a.source.line ?? 0) - (b.source.line ?? 0))[0];
  const firstTable = fks[0] as DatabaseTable;
  if (!firstFk) return [];
  const items = [
    evidence(`SQLite schema declares FOREIGN KEY (${firstFk.columns.join(", ")})`, firstFk.source, firstTable),
    ...model.sqliteDrivers.slice(0, 4).map((driver) => evidence(`SQLite opened through ${driver.module}`, driver.source)),
    ...model.foreignKeysPragma.sources.filter((pragma) => !pragma.enabled).slice(0, 2).map((pragma) => evidence("PRAGMA foreign_keys is explicitly disabled", pragma.source)),
  ];
  return [finding(
    "db/sqlite-foreign-keys-pragma-missing",
    "defect",
    "error",
    ["sqlite"],
    "SQLite foreign key enforcement is never enabled",
    "SQLite opens connections with foreign-key enforcement disabled by default. The schema declares foreign keys and the repository opens SQLite, but no statically visible PRAGMA foreign_keys = ON, 1, or true exists; inserts can therefore violate declared references silently.",
    "Enable PRAGMA foreign_keys (ON, 1, or true) for every SQLite connection before relying on declared foreign keys.",
    firstFk.source,
    firstTable,
    items,
  )];
}

function auditMissingPrimaryKeys(model: DatabaseSchema): DatabaseFinding[] {
  const out: DatabaseFinding[] = [];
  for (const table of model.tables) {
    // Without statically declared columns (CREATE TABLE ... AS SELECT) the table's keys are unknown, not missing.
    if (table.primaryKey.length > 0 || table.columns.length === 0 || table.virtual === true || table.temporary === true || isJoinTable(table)) continue;
    out.push(finding(
      "db/missing-primary-key",
      "risk",
      "warning",
      [table.name],
      `Table ${table.name} has no primary key`,
      `No inline or table-level primary key is statically declared for ${table.name}. Rows have no declared stable identity, so duplicates and ambiguous updates or deletes are possible.`,
      `Declare a primary key for ${table.name}, or document and enforce a different stable uniqueness constraint.`,
      table.source,
      table,
      [evidence(`CREATE TABLE ${table.name}`, table.source, table)],
    ));
  }
  return out;
}

function auditRedundantIndexes(model: DatabaseSchema): DatabaseFinding[] {
  const out: DatabaseFinding[] = [];
  for (const table of model.tables) {
    const indexes = simpleIndexes(table).filter((index) => !index.unique);
    for (const index of indexes) {
      // A partial index only covers rows matching its predicate, so only indexes with the same predicate are comparable.
      const covering = simpleIndexes(table).find((other) => other !== index && predicate(other) === predicate(index) && (
        (other.columns.length > index.columns.length && prefixCovered(index.columns, other.columns)) ||
        (other.columns.length === index.columns.length && key(other.columns) === key(index.columns) && (other.name ?? "") !== (index.name ?? ""))
      ));
      if (!covering) continue;
      const cols = index.columns.join(", ");
      out.push(finding(
        "db/redundant-index",
        "hygiene",
        "info",
        [table.name, index.name ?? cols],
        `Index ${index.name ?? `(${cols})`} on ${table.name} is redundant`,
        `The non-unique index (${cols}) is duplicate of, or a strict left-prefix of, another declared index (${covering.columns.join(", ")}). Every write pays for both indexes while lookups can use the covering one.`,
        `Drop the redundant non-unique index after verifying no external tooling references it by name.`,
        index.source,
        table,
        [evidence(`redundant index (${cols})`, index.source, table), evidence(`covering index (${covering.columns.join(", ")})`, covering.source, table)],
      ));
    }
  }
  return out;
}

function auditQueryFilters(model: DatabaseSchema): DatabaseFinding[] {
  const out: DatabaseFinding[] = [];
  const byName = new Map(model.tables.map((table) => [table.name, table]));
  for (const query of model.queries) {
    if (ONE_TIME_SQL_PATH.test(query.source.path)) continue;
    for (const column of query.columns) {
      if (!column.table || (column.kind === "where" && column.operator !== "=")) continue;
      const table = byName.get(column.table);
      if (!table || table.virtual === true || !table.columns.some((item) => item.name === column.column)) continue;
      const leading = new Set<string>();
      if (table.primaryKey[0]) leading.add(table.primaryKey[0]);
      for (const index of simpleIndexes(table)) if (index.columns[0]) leading.add(index.columns[0]);
      if (leading.has(column.column)) continue;
      const kind = column.kind === "where" ? "WHERE equality filter" : "ORDER BY sort";
      out.push(finding(
        "db/unindexed-query-filter",
        "risk",
        "warning",
        [table.name, column.column, query.source.path, String(query.source.line ?? 0), column.kind],
        `Query uses unindexed ${kind} on ${table.name}.${column.column}`,
        `A statically resolved ${kind} references ${table.name}.${column.column}, but that column is not the leading column of the primary key or any declared index. The database must scan or sort rows without a directly usable access path.`,
        `Add an index whose first column is ${column.column}, or change the query/schema if this access pattern is not intentional.`,
        query.source,
        table,
        [evidence(query.sql, query.source, table)],
      ));
    }
  }
  return out;
}

/**
 * Number of tables a workspace can see: those defined in it plus those defined in its transitive
 * workspace dependencies. A workspace that sees no schema (for example one reading an external
 * database file) has nothing to check its queries against.
 */
function visibleTableCounter(model: DatabaseSchema, scope: DatabaseAuditScope): (path: string) => number {
  const own = new Map<string, number>();
  for (const table of model.tables) {
    for (const workspace of new Set(table.definitionSources.map((source) => scope.workspaceOf(source.path) ?? ""))) own.set(workspace, (own.get(workspace) ?? 0) + 1);
  }
  const memo = new Map<string, number>();
  return (path) => {
    const start = scope.workspaceOf(path) ?? "";
    const cached = memo.get(start);
    if (cached !== undefined) return cached;
    const seen = new Set([start]), queue = [start];
    let count = 0;
    for (let workspace = queue.shift(); workspace !== undefined; workspace = queue.shift()) {
      count += own.get(workspace) ?? 0;
      for (const dep of scope.dependencies?.get(workspace) ?? []) if (!seen.has(dep)) { seen.add(dep); queue.push(dep) }
    }
    memo.set(start, count);
    return count;
  };
}

function auditUnknownTables(model: DatabaseSchema, scope: DatabaseAuditScope | undefined): DatabaseFinding[] {
  if (model.tables.length < 3) return [];
  // Tables a migration dropped or renamed away were real schema objects: a query on them is stale, not a typo we can prove.
  const known = new Set([...model.tables.map((table) => table.name), ...(model.droppedTables ?? [])]);
  const visible = scope ? visibleTableCounter(model, scope) : undefined;
  const readonlyFiles = new Set(model.readonlySqliteFiles ?? []);
  const overlapsKnown = new Map<string, boolean>();
  for (const query of model.queries) {
    if (overlapsKnown.get(query.source.path) === true) continue;
    if (query.tables.some((item) => known.has(item.table))) overlapsKnown.set(query.source.path, true);
  }
  const out: DatabaseFinding[] = [];
  for (const query of model.queries) {
    if (ONE_TIME_SQL_PATH.test(query.source.path)) continue;
    if (readonlyFiles.has(query.source.path) && overlapsKnown.get(query.source.path) !== true) continue;
    if (visible && visible(query.source.path) < 3) continue;
    const ctes = new Set(query.ctes);
    const unknown = [...new Set(query.tables.map((item) => item.table))]
      .filter((table) => !known.has(table) && !ctes.has(table) && !isMigrationTable(table))
      .sort(cmp);
    for (const table of unknown) {
      out.push(finding(
        "db/query-unknown-table",
        "defect",
        "error",
        [table, query.source.path, String(query.source.line ?? 0)],
        `Static SQL references unknown table ${table}`,
        `The repository statically defines ${model.tables.length} tables, but this query references ${table}, which is not one of them, a built-in catalog table, or a common-table-expression name.`,
        `Correct the table name, add the missing schema definition, or remove the stale query.`,
        query.source,
        undefined,
        [evidence(query.sql, query.source)],
      ));
    }
  }
  return out;
}

/**
 * Run deterministic high-signal database schema and query audits. With a `scope`, queries are checked
 * for unknown tables only in workspaces that define, or depend on workspaces that define, at least
 * three tables; without one the whole repository is treated as a single workspace.
 */
export function auditDatabase(model: DatabaseSchema, scope?: DatabaseAuditScope): DatabaseFinding[] {
  return [
    ...auditFkIndexes(model),
    ...auditPragma(model),
    ...auditMissingPrimaryKeys(model),
    ...auditRedundantIndexes(model),
    ...auditQueryFilters(model),
    ...auditUnknownTables(model, scope),
  ].sort((a, b) => cmp(a.id, b.id));
}
