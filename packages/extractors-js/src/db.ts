import { canonicalStringify, computeShapeHash, makeEntityId, normalizeTypeShape, type Field, type Id, type SchemaEntity, type SourceRef, type TypeShape } from "@everdoc/ir";
import { defineExtractor, staticString, type ProgramView, type StaticValue } from "@everdoc/sdk";
import { auditDatabase } from "./db-checks.js";

export type DatabaseDialect = "sql" | "sqlite" | "postgres" | "mysql";
export type DatabaseOperation = "select" | "insert" | "update" | "delete";
export type DatabaseAccess = "read" | "write";

export interface DatabaseSourceFile { path: string; text: string }
export interface DatabaseColumn {
  name: string; type: string; nullable: boolean;
  primaryKey?: boolean; unique?: boolean; default?: string; source?: SourceRef;
}
export interface DatabaseForeignKey { columns: string[]; targetTable: string; targetColumns: string[]; source: SourceRef; name?: string }
export interface DatabaseIndex {
  columns: string[]; unique: boolean; source: SourceRef; name?: string; expression?: boolean;
  /** Normalized partial-index predicate (`CREATE INDEX ... WHERE <predicate>`); absent for full indexes. */
  where?: string;
}
export interface DatabaseTable {
  name: string; qualifiedName?: string; dialect: DatabaseDialect; source: SourceRef; definitionSources: SourceRef[];
  columns: DatabaseColumn[]; primaryKey: string[]; foreignKeys: DatabaseForeignKey[]; indexes: DatabaseIndex[];
  withoutRowid?: boolean; virtual?: boolean; virtualModule?: string; temporary?: boolean;
  readers: SourceRef[]; writers: SourceRef[];
}
export interface DatabaseQueryColumn { column: string; kind: "where" | "order"; operator?: string; table?: string }
export interface DatabaseQueryTable { table: string; access: DatabaseAccess }
export interface DatabaseQuery { operation: DatabaseOperation; tables: DatabaseQueryTable[]; columns: DatabaseQueryColumn[]; ctes: string[]; source: SourceRef; sql: string }
export interface DatabaseDriverUse { module: string; source: SourceRef }
export interface DatabaseForeignKeysPragma { enabled: boolean; seen: boolean; sources: Array<{ enabled: boolean; source: SourceRef }> }
export interface DatabaseSchema {
  tables: DatabaseTable[]; queries: DatabaseQuery[]; foreignKeysPragma: DatabaseForeignKeysPragma; sqliteDrivers: DatabaseDriverUse[];
  readonlySqliteFiles?: string[];
  /** Tables that SQL migrations created and later dropped or renamed away; they no longer exist but are not unknown names either. */
  droppedTables?: string[];
}
export interface AnalyzeDatabaseInput { files: readonly DatabaseSourceFile[]; program?: ProgramView }

interface ParsedTable extends Omit<DatabaseTable, "definitionSources" | "readers" | "writers"> {}
interface ParsedAlter { table: string; column: DatabaseColumn; source: SourceRef }
interface ParsedIndex extends DatabaseIndex { table: string }
/** Ordered DDL that removes or renames schema objects: `DROP TABLE`, `DROP INDEX`, `ALTER TABLE ... RENAME TO`. */
type ParsedDdl =
  | { kind: "drop-table"; names: string[]; source: SourceRef }
  | { kind: "drop-index"; names: string[]; source: SourceRef }
  | { kind: "rename-table"; from: string; to: string; qualified: string; source: SourceRef };
interface Token { text: string; upper: string; kind: "ident" | "string" | "number" | "symbol"; quoted?: boolean; start: number; end: number }
interface Statement { text: string; start: number; end: number }
interface Embedded { text: string; start: number; end: number }
interface Lines { starts: number[] }

const INPUT_FILE = /\.(?:sql|prisma|[cm]?[jt]sx?|rs)$/i;
const JS_FILE = /\.[cm]?[jt]sx?$/i;
const KEYWORDS = new Set("ALL AND AS ASC BETWEEN BY CASE COLLATE CROSS DELETE DESC DISTINCT EXCEPT EXISTS FETCH FROM FULL GROUP HAVING IN INNER INSERT INTERSECT INTO IS JOIN LEFT LIKE LIMIT NATURAL NOT NULL OFFSET ON OR ORDER OUTER RECURSIVE RETURNING RIGHT SELECT UNION UPDATE USING VALUES WHEN WHERE WINDOW WITH".split(" "));
const CONSTRAINT = new Set("PRIMARY NOT NULL UNIQUE REFERENCES DEFAULT CHECK COLLATE GENERATED CONSTRAINT AUTOINCREMENT".split(" "));
/** Built-in catalog tables that no repository defines. Table-valued functions (`json_each(...)`, `pragma_table_info(...)`) are recognized by their call syntax instead. */
const SYSTEM_TABLES = new Set(["sqlite_master", "sqlite_schema", "sqlite_sequence", "sqlite_temp_master", "sqlite_temp_schema", "sqlite_stat1", "sqlite_stat4"]);
const SYSTEM_SCHEMAS = new Set(["information_schema", "pg_catalog"]);
const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const compareRefs = (a: SourceRef, b: SourceRef) => cmp(a.path, b.path) || (a.line ?? 0) - (b.line ?? 0) || (a.column ?? 0) - (b.column ?? 0);

function lines(text: string): Lines {
  const starts = [0];
  for (let i = 0; i < text.length; i++) if (text[i] === "\n") starts.push(i + 1);
  return { starts };
}
function pos(ls: Lines, offset: number): { line: number; column: number } {
  let lo = 0, hi = ls.starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if ((ls.starts[mid] as number) <= offset) lo = mid; else hi = mid - 1;
  }
  return { line: lo + 1, column: offset - (ls.starts[lo] as number) + 1 };
}
const refAt = (ls: Lines, path: string, offset: number): SourceRef => { const p = pos(ls, Math.max(0, offset)); return { path, line: p.line, column: p.column } };
function sliceLines(ls: Lines, text: string, line: number, endLine?: number): { text: string; offset: number } {
  const offset = ls.starts[line - 1] ?? 0;
  return { text: text.slice(offset, endLine && endLine >= line ? (ls.starts[endLine] ?? text.length) : text.length), offset };
}

function skipNoise(text: string, i: number, end: number): number {
  for (;;) {
    while (i < end && /\s/.test(text[i] as string)) i++;
    if (text.startsWith("--", i) || text[i] === "#") {
      const n = text.indexOf("\n", i + 1); i = n < 0 ? end : n + 1; continue;
    }
    if (text.startsWith("/*", i)) {
      const n = text.indexOf("*/", i + 2); i = n < 0 ? end : n + 2; continue;
    }
    return i;
  }
}

export function splitSqlStatements(text: string, baseOffset = 0): Statement[] {
  const ranges: Array<[number, number]> = [];
  let start = 0, i = 0, quote = "", line = false, block = false;
  while (i < text.length) {
    const c = text[i] as string, n = text[i + 1];
    if (line) { if (c === "\n") line = false; i++; continue }
    if (block) { if (c === "*" && n === "/") { block = false; i += 2 } else i++; continue }
    if (quote) {
      const close = quote === "[" ? "]" : quote;
      if (c === close && n === close) { i += 2; continue }
      if (c === close) quote = "";
      i++; continue;
    }
    if (c === "-" && n === "-" || c === "#") { line = true; i += c === "#" ? 1 : 2; continue }
    if (c === "/" && n === "*") { block = true; i += 2; continue }
    if (c === "'" || c === '"' || c === "`" || c === "[") { quote = c; i++; continue }
    if (c === ";") { ranges.push([start, i]); start = i + 1 }
    i++;
  }
  ranges.push([start, text.length]);
  const out: Statement[] = [];
  for (const [a, b] of ranges) {
    const first = skipNoise(text, a, b);
    let last = b;
    while (last > first && /\s/.test(text[last - 1] as string)) last--;
    if (last > first) out.push({ text: text.slice(first, last), start: baseOffset + first, end: baseOffset + last });
  }
  return out;
}

function lex(text: string): Token[] {
  const out: Token[] = [];
  let i = 0;
  const push = (kind: Token["kind"], value: string, start: number, end: number, quoted = false) => out.push({ kind, text: value, upper: value.toUpperCase(), start, end, ...(quoted ? { quoted: true } : {}) });
  while (i < text.length) {
    const c = text[i] as string;
    if (/\s/.test(c)) { i++; continue }
    if (text.startsWith("--", i) || c === "#") { const n = text.indexOf("\n", i + 1); i = n < 0 ? text.length : n + 1; continue }
    if (text.startsWith("/*", i)) { const n = text.indexOf("*/", i + 2); i = n < 0 ? text.length : n + 2; continue }
    const start = i;
    if (c === "'" || c === '"' || c === "`" || c === "[") {
      const close = c === "[" ? "]" : c;
      let value = "";
      i++;
      while (i < text.length) {
        const x = text[i] as string;
        if (x === close) {
          if (text[i + 1] === close) { value += close; i += 2; continue }
          i++; break;
        }
        value += x; i++;
      }
      push(c === "'" ? "string" : "ident", value, start, i, c !== "'");
      continue;
    }
    if (/[A-Za-z_$]/.test(c)) {
      i++; while (i < text.length && /[\w$]/.test(text[i] as string)) i++;
      push("ident", text.slice(start, i), start, i); continue;
    }
    if (/[0-9]/.test(c)) {
      i++; while (i < text.length && /[0-9.]/.test(text[i] as string)) i++;
      push("number", text.slice(start, i), start, i); continue;
    }
    const two = text.slice(i, i + 2);
    if (["<=", ">=", "<>", "!=", "||", ":=", "->"].includes(two)) { push("symbol", two, start, i + 2); i += 2; continue }
    push("symbol", c, start, i + 1); i++;
  }
  return out;
}
const is = (t: Token | undefined, x: string) => t?.upper === x;
const norm = (t: Token) => (t.quoted ? t.text : t.text.toLowerCase());

function objectName(t: Token[], start: number): { name: string; qualified: string; end: number } | undefined {
  const first = t[start];
  if (!first || first.kind !== "ident" || KEYWORDS.has(first.upper)) return undefined;
  const parts = [first];
  let i = start + 1;
  while (t[i]?.text === "." && t[i + 1]?.kind === "ident") { parts.push(t[i + 1] as Token); i += 2 }
  const ns = parts.map(norm);
  return { name: ns[ns.length - 1] as string, qualified: ns.join("."), end: i };
}
function matchParen(t: Token[], open: number): number {
  let depth = 0;
  for (let i = open; i < t.length; i++) {
    if (t[i]?.text === "(") depth++;
    else if (t[i]?.text === ")" && --depth === 0) return i;
  }
  return t.length - 1;
}
function splitTop(t: Token[], a: number, b: number): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  let depth = 0, part = a;
  for (let i = a; i < b; i++) {
    const x = t[i]?.text;
    if (x === "(") depth++;
    else if (x === ")") depth--;
    else if (x === "," && depth === 0) { out.push([part, i]); part = i + 1 }
  }
  out.push([part, b]);
  return out.filter(([x, y]) => x < y);
}
function columnList(t: Token[], open: number): { columns: string[]; close: number; simple: boolean } {
  const close = matchParen(t, open);
  const columns: string[] = [];
  let simple = true;
  for (const [a, b] of splitTop(t, open + 1, close)) {
    const first = t[a];
    if (!first || first.kind !== "ident" || t[a + 1]?.text === "(") { simple = false; continue }
    columns.push(norm(first));
    for (let i = a + 1; i < b; i++) if (!["ASC", "DESC", "COLLATE"].includes(t[i]?.upper ?? "") && t[i]?.kind !== "ident" && t[i]?.text !== ".") simple = false;
  }
  return { columns, close, simple };
}
const textOf = (t: Token[], a: number, b: number) => t.slice(a, b).map((x) => x.text).join(" ").replace(/\s+([(),])/g, "$1").replace(/([(),])\s+/g, "$1 ").trim();

function parseColumnDef(t: Token[], a: number, b: number, source: SourceRef): { column?: DatabaseColumn; foreignKey?: DatabaseForeignKey; index?: Omit<DatabaseIndex, "source"> } {
  const first = t[a];
  if (!first || first.kind !== "ident" || KEYWORDS.has(first.upper)) return {};
  const name = norm(first);
  let typeEnd = b;
  for (let i = a + 1; i < b; i++) if (CONSTRAINT.has(t[i]?.upper ?? "")) { typeEnd = i; break }
  const column: DatabaseColumn = { name, type: textOf(t, a + 1, typeEnd) || "unknown", nullable: true, source };
  let foreignKey: DatabaseForeignKey | undefined, index: Omit<DatabaseIndex, "source"> | undefined;
  for (let i = typeEnd; i < b; i++) {
    const x = t[i]?.upper;
    if (x === "PRIMARY" && is(t[i + 1], "KEY")) { column.primaryKey = true; column.nullable = false; i++ }
    else if (x === "NOT" && is(t[i + 1], "NULL")) { column.nullable = false; i++ }
    else if (x === "NULL") column.nullable = true;
    else if (x === "UNIQUE") { column.unique = true; index = { columns: [name], unique: true } }
    else if (x === "REFERENCES") {
      const target = objectName(t, i + 1);
      if (target) {
        let targetColumns: string[] = [], end = target.end;
        if (t[end]?.text === "(") { const list = columnList(t, end); targetColumns = list.columns; end = list.close + 1 }
        foreignKey = { columns: [name], targetTable: target.name, targetColumns, source };
        i = Math.max(i, end - 1);
      }
    } else if (x === "DEFAULT") column.default = textOf(t, i + 1, Math.min(b, i + 4));
  }
  return { column, ...(foreignKey ? { foreignKey } : {}), ...(index ? { index } : {}) };
}

function parseCreateTable(t: Token[], source: SourceRef, dialect: DatabaseDialect): ParsedTable | undefined {
  let i = 1, temporary = false, virtual = false;
  if (is(t[i], "OR") && is(t[i + 1], "REPLACE")) i += 2;
  if (is(t[i], "GLOBAL") || is(t[i], "LOCAL")) i++;
  if (is(t[i], "TEMP") || is(t[i], "TEMPORARY")) { temporary = true; i++ }
  else if (is(t[i], "UNLOGGED")) i++;
  if (is(t[i], "VIRTUAL")) { virtual = true; i++ }
  if (!is(t[i], "TABLE")) return undefined;
  i++;
  if (is(t[i], "IF") && is(t[i + 1], "NOT") && is(t[i + 2], "EXISTS")) i += 3;
  const name = objectName(t, i);
  if (!name) return undefined;
  i = name.end;
  const table: ParsedTable = { name: name.name, qualifiedName: name.qualified, dialect, source, columns: [], primaryKey: [], foreignKeys: [], indexes: [], ...(temporary ? { temporary: true } : {}), ...(virtual ? { virtual: true } : {}) };
  if (virtual) {
    if (is(t[i], "USING") && t[i + 1]?.kind === "ident") {
      table.virtualModule = norm(t[i + 1] as Token);
      if (/^fts/i.test(table.virtualModule)) table.dialect = "sqlite";
    }
    return table;
  }
  // CREATE [TEMP] TABLE name AS SELECT ...: the table exists, but its columns are not statically declared.
  if (is(t[i], "AS")) return table;
  if (t[i]?.text !== "(") return undefined;
  const close = matchParen(t, i), tablePk: string[] = [], uniques: Array<{ columns: string[]; name?: string }> = [];
  for (const [a0, b] of splitTop(t, i + 1, close)) {
    let a = a0, constraint: string | undefined;
    if (is(t[a], "CONSTRAINT") && t[a + 1]?.kind === "ident") { constraint = norm(t[a + 1] as Token); a += 2 }
    if (is(t[a], "PRIMARY") && is(t[a + 1], "KEY")) {
      let open = a + 2;
      while (open < b && t[open]?.text !== "(") open++;
      if (t[open]?.text === "(") tablePk.push(...columnList(t, open).columns);
      continue;
    }
    if (is(t[a], "FOREIGN") && is(t[a + 1], "KEY")) {
      let open = a + 2;
      while (open < b && t[open]?.text !== "(") open++;
      if (t[open]?.text !== "(") continue;
      const local = columnList(t, open);
      let r = local.close + 1;
      while (r < b && !is(t[r], "REFERENCES")) r++;
      const target = objectName(t, r + 1);
      if (!target) continue;
      const targetColumns = t[target.end]?.text === "(" ? columnList(t, target.end).columns : [];
      table.foreignKeys.push({ columns: local.columns, targetTable: target.name, targetColumns, source, ...(constraint ? { name: constraint } : {}) });
      continue;
    }
    if (is(t[a], "UNIQUE")) {
      let open = a + 1;
      while (open < b && t[open]?.text !== "(") open++;
      if (t[open]?.text === "(") uniques.push({ columns: columnList(t, open).columns, ...(constraint ? { name: constraint } : {}) });
      continue;
    }
    const parsed = parseColumnDef(t, a, b, source);
    if (parsed.column) table.columns.push(parsed.column);
    if (parsed.foreignKey) table.foreignKeys.push({ ...parsed.foreignKey, ...(constraint ? { name: constraint } : {}) });
    if (parsed.index) table.indexes.push({ ...parsed.index, source });
  }
  for (const u of uniques) table.indexes.push({ columns: u.columns, unique: true, source, ...(u.name ? { name: u.name } : {}) });
  table.primaryKey = tablePk.length > 0 ? tablePk : table.columns.filter((c) => c.primaryKey).map((c) => c.name);
  for (const c of table.columns) if (table.primaryKey.includes(c.name)) { c.primaryKey = true; c.nullable = false }
  if (t.slice(close + 1).map((x) => x.upper).join(" ").includes("WITHOUT ROWID")) { table.withoutRowid = true; table.dialect = "sqlite" }
  return table;
}

function parseAlter(t: Token[], source: SourceRef): ParsedAlter | ParsedDdl | undefined {
  if (!is(t[1], "TABLE")) return undefined;
  let start = 2;
  if (is(t[start], "IF") && is(t[start + 1], "EXISTS")) start += 2;
  if (is(t[start], "ONLY")) start++;
  const name = objectName(t, start);
  if (!name) return undefined;
  let i = name.end;
  if (is(t[i], "RENAME") && is(t[i + 1], "TO")) {
    const to = objectName(t, i + 2);
    return to ? { kind: "rename-table", from: name.name, to: to.name, qualified: to.qualified, source } : undefined;
  }
  if (!is(t[i], "ADD")) return undefined;
  i++;
  if (is(t[i], "COLUMN")) i++;
  if (is(t[i], "IF") && is(t[i + 1], "NOT") && is(t[i + 2], "EXISTS")) i += 3;
  const parsed = parseColumnDef(t, i, t.length, source);
  return parsed.column ? { table: name.name, column: parsed.column, source } : undefined;
}
/** `DROP TABLE|INDEX [CONCURRENTLY] [IF EXISTS] a[, b...]` (MySQL `DROP INDEX name ON table` drops by name too). */
function parseDrop(t: Token[], source: SourceRef): ParsedDdl | undefined {
  const kind = is(t[1], "TABLE") ? "drop-table" : is(t[1], "INDEX") ? "drop-index" : undefined;
  if (!kind) return undefined;
  let i = 2;
  if (is(t[i], "CONCURRENTLY")) i++;
  if (is(t[i], "IF") && is(t[i + 1], "EXISTS")) i += 2;
  const names: string[] = [];
  for (;;) {
    const name = objectName(t, i);
    if (!name) break;
    names.push(name.name);
    if (t[name.end]?.text !== ",") break;
    i = name.end + 1;
  }
  return names.length ? { kind, names, source } : undefined;
}
function parseCreateIndex(t: Token[], source: SourceRef): ParsedIndex | undefined {
  let i = 1, unique = false;
  if (is(t[i], "UNIQUE")) { unique = true; i++ }
  if (!is(t[i], "INDEX")) return undefined;
  i++;
  if (is(t[i], "IF") && is(t[i + 1], "NOT") && is(t[i + 2], "EXISTS")) i += 3;
  const indexName = objectName(t, i);
  if (!indexName) return undefined;
  i = indexName.end;
  if (!is(t[i], "ON")) return undefined;
  const table = objectName(t, i + 1);
  if (!table) return undefined;
  i = table.end;
  while (t[i] && t[i]?.text !== "(") i++;
  if (t[i]?.text !== "(") return undefined;
  const list = columnList(t, i);
  const where = is(t[list.close + 1], "WHERE") ? normalizePredicate(t.slice(list.close + 2)) : "";
  return list.columns.length ? { table: table.name, columns: list.columns, unique, source, name: indexName.name, ...(list.simple ? {} : { expression: true }), ...(where ? { where } : {}) } : undefined;
}
/** Case- and whitespace-insensitive predicate text; quoted identifiers and string literals keep their exact spelling. */
function normalizePredicate(t: Token[]): string {
  return t.map((x) => x.kind === "string" ? `'${x.text.replaceAll("'", "''")}'` : x.quoted ? `"${x.text.replaceAll('"', '""')}"` : x.text.toLowerCase()).join(" ");
}
function parsePragma(t: Token[], source: SourceRef): { enabled: boolean; source: SourceRef } | undefined {
  if (!is(t[0], "PRAGMA")) return undefined;
  let i = 1;
  if (t[i]?.text === ".") i++;
  if (!is(t[i], "FOREIGN_KEYS")) return undefined;
  i++;
  if (t[i]?.text === "=") i++;
  const v = t[i]?.upper;
  if (["ON", "1", "TRUE", "YES"].includes(v ?? "")) return { enabled: true, source };
  if (["OFF", "0", "FALSE", "NO"].includes(v ?? "")) return { enabled: false, source };
  return undefined;
}

/** CTE names declared by the `WITH` clause starting at `start`, and the index of the token after the clause. */
function parseCtes(t: Token[], start = 0): { names: string[]; end: number } {
  const names: string[] = [];
  if (!is(t[start], "WITH")) return { names, end: start };
  let i = start + 1;
  if (is(t[i], "RECURSIVE")) i++;
  for (;;) {
    const name = t[i];
    if (!name || name.kind !== "ident") break;
    names.push(norm(name)); i++;
    if (t[i]?.text === "(") i = matchParen(t, i) + 1;
    if (!is(t[i], "AS")) break;
    i++;
    while (t[i] && t[i]?.text !== "(") i++;
    if (t[i]?.text !== "(") break;
    i = matchParen(t, i) + 1;
    if (t[i]?.text === ",") { i++; continue }
    break;
  }
  return { names, end: i };
}
function columnRef(t: Token[], i: number): { column: string; qualifier?: string; end: number } | undefined {
  const first = t[i];
  if (!first || first.kind !== "ident" || KEYWORDS.has(first.upper)) return undefined;
  if (t[i + 1]?.text === "." && t[i + 2]?.kind === "ident") return { qualifier: norm(first), column: norm(t[i + 2] as Token), end: i + 3 };
  return { column: norm(first), end: i + 1 };
}
function clauseEnd(t: Token[], start: number): number {
  let depth = 0;
  for (let i = start; i < t.length; i++) {
    if (t[i]?.text === "(") depth++;
    else if (t[i]?.text === ")") depth = Math.max(0, depth - 1);
    if (depth === 0 && ["GROUP", "ORDER", "LIMIT", "OFFSET", "FETCH", "UNION", "INTERSECT", "EXCEPT", "RETURNING", "WINDOW", "HAVING"].includes(t[i]?.upper ?? "")) return i;
  }
  return t.length;
}
/** Every CTE name in a statement, including `WITH` clauses nested in subqueries or after `INSERT INTO ... (cols)`. */
function allCteNames(t: Token[]): string[] {
  const names = new Set<string>();
  for (let i = 0; i < t.length; i++) if (is(t[i], "WITH")) for (const name of parseCtes(t, i).names) names.add(name);
  return [...names];
}
function parseQuery(t: Token[], source: SourceRef, sqlText: string): DatabaseQuery | undefined {
  const ctes = { ...parseCtes(t), names: allCteNames(t) };
  let op = t[ctes.end];
  if (!op || !/^(SELECT|INSERT|UPDATE|DELETE)$/.test(op.upper)) op = t.find((x) => /^(SELECT|INSERT|UPDATE|DELETE)$/.test(x.upper));
  if (!op) return undefined;
  const refs: Array<{ table: string; alias?: string; write: boolean }> = [];
  const addRef = (i: number, write: boolean) => {
    const name = objectName(t, i);
    // Built-in catalogs and, after FROM/JOIN, table-valued function calls (`json_each(...)`, `generate_series(...)`) are not repository tables.
    if (!name || SYSTEM_TABLES.has(name.name) || SYSTEM_SCHEMAS.has(name.qualified.split(".")[0] as string) || (!write && t[name.end]?.text === "(")) return;
    const ref: { table: string; alias?: string; write: boolean } = { table: name.name, write };
    if (is(t[name.end], "AS") && t[name.end + 1]?.kind === "ident") ref.alias = norm(t[name.end + 1] as Token);
    else if (t[name.end]?.kind === "ident" && !KEYWORDS.has((t[name.end] as Token).upper)) ref.alias = norm(t[name.end] as Token);
    refs.push(ref);
  };
  for (let i = 0; i < t.length; i++) {
    const x = t[i]?.upper;
    if (x === "INSERT" && is(t[i + 1], "INTO")) { addRef(i + 2, true); i++ }
    // `ON CONFLICT ... DO UPDATE SET` and `ON DUPLICATE KEY UPDATE` modify the INSERT target, not a table named after them.
    else if (x === "UPDATE" && !is(t[i - 1], "DO") && !is(t[i - 1], "KEY")) addRef(i + 1, true);
    else if (x === "DELETE" && is(t[i + 1], "FROM")) { addRef(i + 2, true); i++ }
    else if ((x === "FROM" || x === "JOIN") && !(x === "FROM" && is(t[i - 1], "DELETE")) && t[i + 1]?.text !== "(") addRef(i + 1, false);
  }
  const cteSet = new Set(ctes.names);
  const real = refs.filter((r) => !cteSet.has(r.table));
  if (real.length === 0) return undefined;
  const aliases = new Map<string, string>(), ambiguous = new Set<string>();
  for (const r of real) for (const key of [r.alias, r.table]) {
    if (!key) continue;
    if (aliases.has(key) && aliases.get(key) !== r.table) ambiguous.add(key); else aliases.set(key, r.table);
  }
  const tableFor = (q?: string) => {
    if (q) return (!ambiguous.has(q) && aliases.get(q)) || real.find((r) => r.table === q)?.table;
    const unique = [...new Set(real.map((r) => r.table))];
    return unique.length === 1 ? unique[0] : undefined;
  };
  const columns: DatabaseQueryColumn[] = [], seen = new Set<string>();
  const addColumn = (r: { column: string; qualifier?: string }, kind: "where" | "order", operator?: string) => {
    const table = tableFor(r.qualifier), key = `${table ?? ""}\0${r.column}\0${kind}`;
    if (seen.has(key)) return;
    seen.add(key);
    columns.push({ column: r.column, kind, ...(operator ? { operator } : {}), ...(table ? { table } : {}) });
  };
  for (let i = 0; i < t.length; i++) if (is(t[i], "WHERE")) {
    const end = clauseEnd(t, i + 1);
    for (let j = i + 1; j < end; j++) {
      const r = columnRef(t, j);
      if (!r) continue;
      const n = t[r.end];
      if (n && (["=", "<", ">", "<=", ">=", "!=", "<>"].includes(n.text) || ["IS", "IN", "LIKE", "BETWEEN"].includes(n.upper))) addColumn(r, "where", n.text === "=" ? "=" : n.upper || n.text);
      j = Math.max(j, r.end - 1);
    }
  }
  for (let i = 0; i < t.length - 1; i++) if (is(t[i], "ORDER") && is(t[i + 1], "BY")) {
    const end = clauseEnd(t, i + 2);
    for (let j = i + 2; j < end; j++) {
      const r = columnRef(t, j);
      if (!r) continue;
      const n = t[r.end];
      if (!n || n.text === "," || ["ASC", "DESC", "NULLS", "COLLATE"].includes(n.upper) || r.end === end) addColumn(r, "order");
      j = Math.max(j, r.end - 1);
    }
    i = end;
  }
  const access = new Map<string, Set<DatabaseAccess>>();
  for (const r of real) {
    const set = access.get(r.table) ?? new Set<DatabaseAccess>();
    set.add(r.write ? "write" : "read"); access.set(r.table, set);
  }
  return {
    operation: op.upper.toLowerCase() as DatabaseOperation,
    tables: [...access.entries()].sort(([a], [b]) => cmp(a, b)).flatMap(([table, kinds]) => [...kinds].sort().map((accessKind) => ({ table, access: accessKind }))),
    columns: columns.sort((a, b) => cmp(a.table ?? "", b.table ?? "") || cmp(a.column, b.column) || cmp(a.kind, b.kind)),
    ctes: ctes.names.sort(), source, sql: sqlText.replace(/\s+/g, " ").trim().slice(0, 240),
  };
}

const SQL_CLAUSE_AFTER_FROM = new Set([
  ";", ",", ")", "WHERE", "JOIN", "INNER", "LEFT", "RIGHT", "FULL", "CROSS", "NATURAL",
  "ON", "USING", "GROUP", "ORDER", "LIMIT", "OFFSET", "HAVING", "UNION", "INTERSECT",
  "EXCEPT", "WINDOW", "RETURNING", "FOR", "SET",
]);

function isTitleCaseWord(text: string): boolean {
  return text.length >= 2 && text[0]! >= "A" && text[0]! <= "Z" && text[1]! >= "a" && text[1]! <= "z";
}

/** Structural SQL check so natural-language prose strings in JS/TS are never parsed as queries. */
function hasValidSqlGrammar(t: Token[], embedded: boolean): boolean {
  if (t.length < 3) return false;
  const first = t[0]?.upper ?? "";
  if (first === "CREATE") return t.some((tok, idx) => idx > 0 && idx <= 3 && /^(TABLE|INDEX|VIEW|TRIGGER)$/.test(tok.upper));
  if (first === "ALTER") return t[1]?.upper === "TABLE" && t[2]?.kind === "ident";
  if (first === "PRAGMA") return t[1]?.kind === "ident" && (t[2]?.text === "=" || t[2]?.text === "(");
  const start = first === "WITH" ? parseCtes(t).end : 0;
  if (first === "WITH" && start === 0) return false;
  const op = t[start]?.upper ?? "";
  if (op === "UPDATE") {
    let i = start + 1;
    if (is(t[i], "OR") && t[i + 1]?.kind === "ident") i += 2;
    const name = objectName(t, i);
    if (!name) return false;
    let j = name.end;
    if (is(t[j], "AS") && t[j + 1]?.kind === "ident") j += 2;
    else if (t[j]?.kind === "ident" && t[j]?.upper !== "SET") j += 1;
    return is(t[j], "SET") && t[j + 1]?.kind === "ident" && t[j + 2]?.text === "=";
  }
  if (op === "INSERT") {
    let i = start + 1;
    if (is(t[i], "OR") && t[i + 1]?.kind === "ident") i += 2;
    if (!is(t[i], "INTO")) return false;
    const name = objectName(t, i + 1);
    if (!name) return false;
    const next = t[name.end];
    return next?.text === "(" || next?.upper === "VALUES" || next?.upper === "SELECT" || next?.upper === "DEFAULT";
  }
  if (op === "DELETE") {
    if (!is(t[start + 1], "FROM")) return false;
    const name = objectName(t, start + 2);
    if (!name) return false;
    let j = name.end;
    if (is(t[j], "AS") && t[j + 1]?.kind === "ident") j += 2;
    else if (t[j]?.kind === "ident" && !SQL_CLAUSE_AFTER_FROM.has(t[j]!.upper)) j += 1;
    const next = t[j];
    if (next !== undefined && !SQL_CLAUSE_AFTER_FROM.has(next.upper) && !SQL_CLAUSE_AFTER_FROM.has(next.text)) return false;
    // Reject title-case English prose like "Delete from workspace" with no SQL clauses.
    if (embedded && next === undefined && isTitleCaseWord(t[start]!.text)) return false;
    return true;
  }
  if (op === "SELECT") {
    let depth = 0, bareRun = 0, fromIdx = -1;
    for (let i = start + 1; i < t.length; i++) {
      const tok = t[i]!;
      if (tok.text === "(") { depth++; bareRun = 0; continue; }
      if (tok.text === ")") { depth = Math.max(0, depth - 1); bareRun = 0; continue; }
      if (depth === 0 && tok.upper === "FROM") { fromIdx = i; break; }
      if (depth === 0) {
        if (tok.kind === "ident" && !tok.quoted && !KEYWORDS.has(tok.upper) && tok.upper !== "DISTINCT" && tok.upper !== "ALL") {
          bareRun++;
          if (bareRun >= 3) return false;
        } else {
          bareRun = 0;
        }
      }
    }
    if (fromIdx < 0) return false;
    const name = objectName(t, fromIdx + 1);
    if (!name) return false;
    let j = name.end;
    if (is(t[j], "AS") && t[j + 1]?.kind === "ident") j += 2;
    else if (t[j]?.kind === "ident" && !SQL_CLAUSE_AFTER_FROM.has(t[j]!.upper)) j += 1;
    const next = t[j];
    if (next !== undefined && !SQL_CLAUSE_AFTER_FROM.has(next.upper) && !SQL_CLAUSE_AFTER_FROM.has(next.text)) return false;
    if (embedded && next === undefined && isTitleCaseWord(t[start]!.text)) return false;
    return true;
  }
  return false;
}

interface ParsedSql { tables: ParsedTable[]; alters: ParsedAlter[]; indexes: ParsedIndex[]; ddl: ParsedDdl[]; pragmas: Array<{ enabled: boolean; source: SourceRef }>; queries: DatabaseQuery[] }
function parseSqlStatement(text: string, source: SourceRef, dialect: DatabaseDialect, includeQueries: boolean, embedded = false): ParsedSql {
  const out: ParsedSql = { tables: [], alters: [], indexes: [], ddl: [], pragmas: [], queries: [] };
  const t = lex(text);
  if (t.length === 0) return out;
  if (is(t[0], "CREATE")) {
    const table = parseCreateTable(t, source, dialect); if (table) out.tables.push(table);
    const index = parseCreateIndex(t, source); if (index) out.indexes.push(index);
  } else if (is(t[0], "ALTER")) {
    const alter = parseAlter(t, source);
    if (alter && "kind" in alter) { if (!embedded) out.ddl.push(alter) } else if (alter) out.alters.push(alter);
  } else if (is(t[0], "DROP")) {
    // Drops and renames only count in SQL files, where path order is migration order; embedded SQL may be test teardown.
    const drop = embedded ? undefined : parseDrop(t, source); if (drop) out.ddl.push(drop);
  } else if (is(t[0], "PRAGMA")) {
    const pragma = parsePragma(t, source); if (pragma) out.pragmas.push(pragma);
  } else if (includeQueries && /^(SELECT|INSERT|UPDATE|DELETE|WITH)$/.test(t[0]?.upper ?? "") && hasValidSqlGrammar(t, embedded)) {
    const query = parseQuery(t, source, text); if (query) out.queries.push(query);
  }
  return out;
}

function cook(raw: string): string {
  return raw.replace(/\\(n|r|t|b|f|v|0|x[0-9a-fA-F]{2}|u[0-9a-fA-F]{4}|u\{[0-9a-fA-F]+\}|.)/gs, (_all, x: string) => {
    const simple: Record<string, string> = { n: "\n", r: "\r", t: "\t", b: "\b", f: "\f", v: "\v", "0": "\0" };
    if (simple[x] !== undefined) return simple[x] as string;
    if (x.startsWith("x")) return String.fromCharCode(parseInt(x.slice(1), 16));
    if (x.startsWith("u{")) return String.fromCodePoint(parseInt(x.slice(2, -1), 16));
    if (x.startsWith("u")) return String.fromCharCode(parseInt(x.slice(1), 16));
    return x === "\n" ? "" : x;
  });
}
function sqlLike(text: string): boolean {
  return hasValidSqlGrammar(lex(text), true);
}
function scanTemplate(text: string, start: number): { end: number; raw: string; dynamic: boolean } {
  let i = start + 1, raw = "", dynamic = false, depth = 0;
  while (i < text.length) {
    const c = text[i] as string;
    if (c === "\\") { if (!depth) raw += text.slice(i, i + 2); i += 2; continue }
    if (c === "`" && depth === 0) return { end: i + 1, raw, dynamic };
    if (c === "$" && text[i + 1] === "{") { dynamic = true; depth++; i += 2; continue }
    if (depth > 0) {
      if (c === "{") depth++;
      else if (c === "}") depth--;
    } else raw += c;
    i++;
  }
  return { end: i, raw, dynamic };
}
function extractJsSql(text: string): Embedded[] {
  const out: Embedded[] = [];
  for (let i = 0; i < text.length;) {
    const c = text[i] as string;
    if (c === "/" && text[i + 1] === "/") { const n = text.indexOf("\n", i + 2); i = n < 0 ? text.length : n + 1; continue }
    if (c === "/" && text[i + 1] === "*") { const n = text.indexOf("*/", i + 2); i = n < 0 ? text.length : n + 2; continue }
    if (c === "'" || c === '"') {
      const start = i++;
      let raw = "";
      while (i < text.length && text[i] !== c) { if (text[i] === "\\") { raw += text.slice(i, i + 2); i += 2 } else raw += text[i++] as string }
      const end = i;
      i++;
      const value = cook(raw);
      if (sqlLike(value)) out.push({ text: value, start: start + 1, end });
      continue;
    }
    if (c === "`") {
      const scanned = scanTemplate(text, i);
      i = scanned.end;
      if (!scanned.dynamic) {
        const value = cook(scanned.raw);
        if (sqlLike(value)) out.push({ text: value, start: scanned.end - scanned.raw.length - 1, end: scanned.end - 1 });
      }
      continue;
    }
    i++;
  }
  return out;
}
interface RustStructureToken { text: string; start: number; end: number; ident: boolean }

function rustStructureTokens(text: string): RustStructureToken[] {
  const out: RustStructureToken[] = [];
  const identStart = (c: string | undefined) => c !== undefined && /[A-Za-z_]/.test(c);
  const identPart = (c: string | undefined) => c !== undefined && /[A-Za-z0-9_]/.test(c);
  const normalString = (start: number): number => {
    let i = start + 1;
    while (i < text.length) {
      if (text[i] === "\\") i += 2;
      else if (text[i] === '"') return i + 1;
      else i++;
    }
    return i;
  };
  const charLiteral = (start: number): number => {
    if (text[start + 1] === "\\") {
      if (text[start + 2] === "u" && text[start + 3] === "{") {
        const close = text.indexOf("}", start + 4);
        if (close > 0 && text[close + 1] === "'") return close + 2;
        return start;
      }
      const end = start + (text[start + 2] === "x" ? 6 : 4);
      return text[end - 1] === "'" ? end : start;
    }
    if (text[start + 2] === "'") return start + 3;
    const first = text.charCodeAt(start + 1), second = text.charCodeAt(start + 2);
    if (first >= 0xd800 && first <= 0xdbff && second >= 0xdc00 && second <= 0xdfff && text[start + 3] === "'") return start + 4;
    return start;
  };
  let i = 0;
  while (i < text.length) {
    const c = text[i] as string;
    if (/\s/.test(c)) { i++; continue }
    if (text.startsWith("//", i)) {
      const end = text.indexOf("\n", i + 2);
      i = end < 0 ? text.length : end + 1;
      continue;
    }
    if (text.startsWith("/*", i)) {
      let depth = 1;
      i += 2;
      while (i < text.length && depth > 0) {
        if (text.startsWith("/*", i)) { depth++; i += 2 }
        else if (text.startsWith("*/", i)) { depth--; i += 2 }
        else i++;
      }
      continue;
    }
    const raw = /^(?:br|r)(#*)"/.exec(text.slice(i, i + 12));
    if (raw && (i === 0 || !identPart(text[i - 1]))) {
      const content = i + raw[0].length;
      const marker = `"${raw[1] ?? ""}`;
      const close = text.indexOf(marker, content);
      i = close < 0 ? text.length : close + marker.length;
      continue;
    }
    if (c === '"' || (c === "b" && text[i + 1] === '"')) {
      i = normalString(c === "b" ? i + 1 : i);
      continue;
    }
    if (c === "'") {
      const end = charLiteral(i);
      if (end > i) { i = end; continue }
    }
    if (identStart(c)) {
      const start = i++;
      while (i < text.length && identPart(text[i])) i++;
      out.push({ text: text.slice(start, i), start, end: i, ident: true });
      continue;
    }
    out.push({ text: c, start: i, end: i + 1, ident: false });
    i++;
  }
  return out;
}

function matchingParenToken(tokens: readonly RustStructureToken[], open: number): number {
  let depth = 0;
  for (let i = open; i < tokens.length; i++) {
    if (tokens[i]?.text === "(") depth++;
    else if (tokens[i]?.text === ")" && --depth === 0) return i;
  }
  return tokens.length - 1;
}

function splitCfgArgs(tokens: readonly RustStructureToken[]): RustStructureToken[][] {
  const out: RustStructureToken[][] = [];
  let depth = 0, start = 0;
  for (let i = 0; i < tokens.length; i++) {
    const c = tokens[i]?.text;
    if (c === "(") depth++;
    else if (c === ")") depth--;
    else if (c === "," && depth === 0) {
      out.push(tokens.slice(start, i));
      start = i + 1;
    }
  }
  out.push(tokens.slice(start));
  return out.filter((part) => part.length > 0);
}

type CfgTestState = "positive" | "negative" | "other";
function parseCfgTestPredicate(tokens: readonly RustStructureToken[]): CfgTestState {
  const name = tokens[0];
  if (!name?.ident) return "other";
  if (name.text === "test") return "positive";
  if ((name.text === "not" || name.text === "all" || name.text === "any") && tokens[1]?.text === "(") {
    const close = matchingParenToken(tokens, 1);
    const args = splitCfgArgs(tokens.slice(2, close)).map(parseCfgTestPredicate);
    if (name.text === "not") {
      const inner = args[0] ?? "other";
      return inner === "positive" ? "negative" : inner === "negative" ? "positive" : "other";
    }
    if (name.text === "all") {
      if (args.includes("negative")) return "negative";
      return args.includes("positive") ? "positive" : "other";
    }
    return args.length > 0 && args.every((arg) => arg === "positive") ? "positive" : "other";
  }
  return "other";
}

function isTestOnlyCfgAttribute(tokens: readonly RustStructureToken[]): boolean {
  if (tokens[0]?.text !== "cfg" || tokens[1]?.text !== "(") return false;
  const close = matchingParenToken(tokens, 1);
  return parseCfgTestPredicate(tokens.slice(2, close)) === "positive";
}

function matchingBracketToken(tokens: readonly RustStructureToken[], open: number): number {
  let depth = 0;
  for (let i = open; i < tokens.length; i++) {
    if (tokens[i]?.text === "[") depth++;
    else if (tokens[i]?.text === "]" && --depth === 0) return i;
  }
  return tokens.length - 1;
}

function rustItemEndToken(tokens: readonly RustStructureToken[], start: number): number {
  let parens = 0, brackets = 0;
  for (let i = start; i < tokens.length; i++) {
    const c = tokens[i]?.text;
    if (c === "(") parens++;
    else if (c === ")") parens = Math.max(0, parens - 1);
    else if (c === "[") brackets++;
    else if (c === "]") brackets = Math.max(0, brackets - 1);
    else if (c === ";" && parens === 0 && brackets === 0) return i;
    else if (c === "{" && parens === 0 && brackets === 0) {
      let depth = 1;
      for (let j = i + 1; j < tokens.length; j++) {
        if (tokens[j]?.text === "{") depth++;
        else if (tokens[j]?.text === "}" && --depth === 0) return j;
      }
      return tokens.length - 1;
    }
  }
  return tokens.length - 1;
}

function maskRustCfgTestItems(text: string): string {
  const tokens = rustStructureTokens(text);
  if (tokens.length === 0) return text;
  const masked = text.split("");
  const blank = (start: number, end: number) => {
    for (let i = start; i < end; i++) if (masked[i] !== "\n") masked[i] = " ";
  };
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i]?.text !== "#" || tokens[i + 1]?.text !== "[") continue;
    const close = matchingBracketToken(tokens, i + 1);
    if (!isTestOnlyCfgAttribute(tokens.slice(i + 2, close))) continue;
    let item = close + 1;
    for (;;) {
      if (tokens[item]?.text !== "#" || tokens[item + 1]?.text !== "[") break;
      item = matchingBracketToken(tokens, item + 1) + 1;
    }
    const endToken = item < tokens.length ? rustItemEndToken(tokens, item) : close;
    const end = endToken >= 0 && endToken < tokens.length ? (tokens[endToken] as RustStructureToken).end : text.length;
    blank((tokens[i] as RustStructureToken).start, end);
    i = Math.max(i, endToken);
  }
  return masked.join("");
}

function extractRustSql(text: string): Embedded[] {
  const out: Embedded[] = [];
  for (let i = 0; i < text.length;) {
    if (text.startsWith("//", i)) { const n = text.indexOf("\n", i + 2); i = n < 0 ? text.length : n + 1; continue }
    if (text.startsWith("/*", i)) { const n = text.indexOf("*/", i + 2); i = n < 0 ? text.length : n + 2; continue }
    const raw = /^(?:b?r)(#*)"/.exec(text.slice(i, i + 12));
    if (raw && (i === 0 || !/\w/.test(text[i - 1] as string))) {
      const content = i + raw[0].length, close = text.indexOf(`"${raw[1] ?? ""}`, content);
      if (close >= 0) {
        const value = text.slice(content, close);
        if (sqlLike(value)) out.push({ text: value, start: content, end: close });
        i = close + 1 + (raw[1]?.length ?? 0); continue;
      }
    }
    if (text[i] === '"') {
      const start = i++;
      let value = "";
      while (i < text.length && text[i] !== '"') { if (text[i] === "\\") { value += text.slice(i, i + 2); i += 2 } else value += text[i++] as string }
      const end = i++;
      const cooked = cook(value);
      if (sqlLike(cooked)) out.push({ text: cooked, start: start + 1, end });
      continue;
    }
    i++;
  }
  return out;
}

const SQLITE_DRIVER_MODULE = /^(?:better-sqlite3|node:sqlite|bun:sqlite|@libsql\/client(?:\/.*)?|@effect\/sql-sqlite(?:-[\w-]+)?(?:\/.*)?)$/;

function sqlJsStringEnd(text: string, start: number): number {
  const quote = text[start] as string;
  let i = start + 1;
  while (i < text.length) {
    if (text[i] === "\\") i += 2;
    else if (text[i] === quote) return i + 1;
    else i++;
  }
  return i;
}

function jsCallArgumentsEnd(text: string, open: number): number | undefined {
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    const c = text[i] as string;
    if (c === '"' || c === "'" || c === "`") { i = sqlJsStringEnd(text, i) - 1; continue }
    if (c === "/" && text[i + 1] === "/") {
      const end = text.indexOf("\n", i + 2);
      i = end < 0 ? text.length : end;
      continue;
    }
    if (c === "/" && text[i + 1] === "*") {
      const end = text.indexOf("*/", i + 2);
      i = end < 0 ? text.length : end + 1;
      continue;
    }
    if (c === "(") depth++;
    else if (c === ")") {
      depth--;
      if (depth === 0) return i + 1;
    }
  }
  return undefined;
}

function sqliteDriverBindings(text: string): { direct: Set<string>; namespaces: Set<string> } {
  const direct = new Set<string>(), namespaces = new Set<string>();
  const addNamed = (body: string) => {
    for (const part of body.split(",")) {
      const item = /^\s*([A-Za-z_$][\w$]*)(?:\s+as\s+([A-Za-z_$][\w$]*))?\s*$/.exec(part);
      if (item && item[1] !== "type") direct.add(item[2] ?? (item[1] as string));
    }
  };
  for (const match of text.matchAll(/\bimport\s+([^'";]+?)\s+from\s*["']([^"']+)["']/gs)) {
    if (!SQLITE_DRIVER_MODULE.test(match[2] as string)) continue;
    let clause = (match[1] as string).trim();
    if (clause.startsWith("{")) {
      addNamed(clause.slice(1, clause.lastIndexOf("}") || undefined));
      continue;
    }
    if (clause.startsWith("*")) {
      const ns = /\*\s+as\s+([A-Za-z_$][\w$]*)/.exec(clause)?.[1];
      if (ns) namespaces.add(ns);
      continue;
    }
    const comma = clause.indexOf(",");
    const first = (comma < 0 ? clause : clause.slice(0, comma)).trim();
    if (/^[A-Za-z_$][\w$]*$/.test(first)) {
      direct.add(first);
      namespaces.add(first);
    }
    if (comma >= 0) {
      const rest = clause.slice(comma + 1).trim();
      if (rest.startsWith("{")) addNamed(rest.slice(1, rest.lastIndexOf("}") || undefined));
      else {
        const ns = /\*\s+as\s+([A-Za-z_$][\w$]*)/.exec(rest)?.[1];
        if (ns) namespaces.add(ns);
      }
    }
  }
  for (const match of text.matchAll(/\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*require\s*\(\s*["']([^"']+)["']\s*\)/g)) {
    if (!SQLITE_DRIVER_MODULE.test(match[2] as string)) continue;
    direct.add(match[1] as string);
    namespaces.add(match[1] as string);
  }
  for (const match of text.matchAll(/\b(?:const|let|var)\s*\{([^}]+)\}\s*=\s*require\s*\(\s*["']([^"']+)["']\s*\)/g)) {
    if (SQLITE_DRIVER_MODULE.test(match[2] as string)) addNamed(match[1] as string);
  }
  return { direct, namespaces };
}

function readonlySqliteOpen(file: DatabaseSourceFile): boolean {
  if (!JS_FILE.test(file.path)) return false;
  const bindings = sqliteDriverBindings(file.text);
  if (bindings.direct.size === 0 && bindings.namespaces.size === 0) return false;
  for (const match of file.text.matchAll(/\bnew\s+([A-Za-z_$][\w$]*(?:\s*\.\s*[A-Za-z_$][\w$]*)*)\s*\(/g)) {
    const parts = (match[1] as string).replace(/\s+/g, "").split(".");
    const calleeMatches = parts.length === 1 ? bindings.direct.has(parts[0] as string) : bindings.namespaces.has(parts[0] as string);
    if (!calleeMatches) continue;
    const open = (match.index ?? 0) + match[0].lastIndexOf("(");
    const end = jsCallArgumentsEnd(file.text, open);
    const args = end === undefined ? "" : file.text.slice(open + 1, end - 1);
    if (/\b(?:readonly|readOnly)\s*:\s*true\b/.test(args) || /\bOPEN_READONLY\b/.test(args) || /\bmode=ro\b/i.test(args)) return true;
  }
  return false;
}

function scanDrivers(file: DatabaseSourceFile, ls: Lines): DatabaseDriverUse[] {
  const out: DatabaseDriverUse[] = [];
  const add = (module: string, offset: number) => out.push({ module, source: refAt(ls, file.path, offset) });
  const text = /\.rs$/i.test(file.path) ? maskRustCfgTestItems(file.text) : file.text;
  if (JS_FILE.test(file.path)) {
    const re = /(?:\bimport\s+(?:[^'";]+?\s+from\s+)?|\bexport\s+[^'";]+?\s+from\s+|\brequire\s*\(\s*)(["'])([^"']+)\1/g;
    for (const m of text.matchAll(re)) {
      const mod = m[2] as string;
      if (SQLITE_DRIVER_MODULE.test(mod)) add(mod, (m.index ?? 0) + m[0].lastIndexOf(mod));
    }
  } else if (/\.rs$/i.test(file.path)) {
    for (const m of text.matchAll(/\b(rusqlite|sqlx::(?:sqlite|Sqlite)[A-Za-z0-9_:]*)\b/g)) add(m[1] as string, m.index ?? 0);
  }
  return out;
}

function shapeFor(type: string): TypeShape {
  const x = type.toLowerCase().replace(/\s+/g, " ").replace(/\(.*?\)/g, "").trim();
  if (/^(?:var)?char|text|uuid|citext|json|jsonb|xml|string/.test(x)) return { kind: "primitive", name: "string" };
  if (/^(?:bigserial|bigint|int8)\b/.test(x)) return { kind: "primitive", name: "bigint" };
  if (/^(?:tinyint|smallint|mediumint|integer|int|serial|number|numeric|decimal|real|float|double)/.test(x)) return { kind: "primitive", name: "number" };
  if (/^bool/.test(x)) return { kind: "primitive", name: "boolean" };
  if (/^(?:date|time|timestamp|datetime)/.test(x)) return { kind: "primitive", name: "date" };
  return { kind: "opaque", text: type.replace(/\s+/g, " ").trim() || "unknown" };
}

/**
 * Replays SQL `DROP TABLE`, `DROP INDEX`, and `ALTER TABLE ... RENAME TO` in source order (path, then
 * position; migration directories sort chronologically). Definitions made before a table is dropped are
 * discarded, renamed tables carry their earlier definitions to the new name, and dropped indexes disappear.
 * `ALTER`/`CREATE INDEX` statements that precede any `CREATE TABLE` of their table keep the order-tolerant
 * merge. Without any drop or rename this is the identity.
 */
function applyDdl(defs: ParsedTable[], alters: ParsedAlter[], indexes: ParsedIndex[], ddl: ParsedDdl[]): { defs: ParsedTable[]; alters: ParsedAlter[]; indexes: ParsedIndex[]; dropped: string[] } {
  if (ddl.length === 0) return { defs, alters, indexes, dropped: [] };
  interface Identity { name: string; qualified?: string; defs: ParsedTable[]; alters: ParsedAlter[]; indexes: ParsedIndex[] }
  type Event = { order: number; source: SourceRef } & ({ kind: "create"; def: ParsedTable } | { kind: "alter"; alter: ParsedAlter } | { kind: "index"; index: ParsedIndex } | { kind: "ddl"; ddl: ParsedDdl });
  const events: Event[] = [
    ...defs.map((def) => ({ order: 0, source: def.source, kind: "create" as const, def })),
    ...alters.map((alter) => ({ order: 1, source: alter.source, kind: "alter" as const, alter })),
    ...indexes.map((index) => ({ order: 2, source: index.source, kind: "index" as const, index })),
    ...ddl.map((item) => ({ order: 3, source: item.source, kind: "ddl" as const, ddl: item })),
  ].sort((a, b) => compareRefs(a.source, b.source) || a.order - b.order);
  const live = new Map<string, Identity>(), pending = new Map<string, { alters: ParsedAlter[]; indexes: ParsedIndex[] }>(), dropped = new Set<string>(), everDefined = new Set<string>();
  const pendingFor = (name: string) => { let p = pending.get(name); if (!p) pending.set(name, (p = { alters: [], indexes: [] })); return p };
  for (const event of events) {
    if (event.kind === "create") {
      let id = live.get(event.def.name);
      if (!id) live.set(event.def.name, (id = { name: event.def.name, defs: [], alters: [], indexes: [] }));
      everDefined.add(event.def.name);
      id.defs.push(event.def);
      const early = pending.get(event.def.name);
      if (early) { id.alters.push(...early.alters); id.indexes.push(...early.indexes); pending.delete(event.def.name) }
    } else if (event.kind === "alter") {
      const id = live.get(event.alter.table);
      if (id) id.alters.push(event.alter); else pendingFor(event.alter.table).alters.push(event.alter);
    } else if (event.kind === "index") {
      const id = live.get(event.index.table);
      if (id) id.indexes.push(event.index); else pendingFor(event.index.table).indexes.push(event.index);
    } else if (event.ddl.kind === "drop-table") {
      for (const name of event.ddl.names) {
        if (live.delete(name) || everDefined.has(name)) dropped.add(name);
        pending.delete(name);
      }
    } else if (event.ddl.kind === "drop-index") {
      const names = new Set(event.ddl.names);
      for (const id of live.values()) id.indexes = id.indexes.filter((ix) => !names.has(ix.name ?? ""));
      for (const p of pending.values()) p.indexes = p.indexes.filter((ix) => !names.has(ix.name ?? ""));
    } else {
      const id = live.get(event.ddl.from);
      if (!id || live.has(event.ddl.to)) continue;
      live.delete(event.ddl.from);
      dropped.add(event.ddl.from);
      dropped.delete(event.ddl.to);
      everDefined.add(event.ddl.to);
      id.name = event.ddl.to; id.qualified = event.ddl.qualified;
      live.set(event.ddl.to, id);
    }
  }
  const out = { defs: [] as ParsedTable[], alters: [] as ParsedAlter[], indexes: [] as ParsedIndex[] };
  for (const id of live.values()) {
    out.defs.push(...id.defs.map((def) => (def.name === id.name ? def : { ...def, name: id.name, qualifiedName: id.qualified ?? id.name })));
    out.alters.push(...id.alters.map((alter) => (alter.table === id.name ? alter : { ...alter, table: id.name })));
    out.indexes.push(...id.indexes.map((index) => (index.table === id.name ? index : { ...index, table: id.name })));
  }
  // Statements that never met a CREATE TABLE keep the order-tolerant merge (the table may be declared elsewhere).
  for (const p of pending.values()) { out.alters.push(...p.alters); out.indexes.push(...p.indexes) }
  for (const name of live.keys()) dropped.delete(name);
  return { ...out, dropped: [...dropped].sort(cmp) };
}

interface Builder { table: DatabaseTable; columns: Map<string, DatabaseColumn> }
function addColumn(b: Builder, c: DatabaseColumn): void {
  const old = b.columns.get(c.name);
  if (old) {
    if (old.type === "unknown" && c.type !== "unknown") old.type = c.type;
    if (!c.nullable) old.nullable = false;
    if (c.primaryKey) old.primaryKey = true;
    if (c.unique) old.unique = true;
    if (old.default === undefined && c.default !== undefined) old.default = c.default;
    return;
  }
  const copy = { ...c };
  b.columns.set(copy.name, copy); b.table.columns.push(copy);
}
function mergeParts(defs: ParsedTable[], alters: ParsedAlter[], indexes: ParsedIndex[]): DatabaseTable[] {
  const builders = new Map<string, Builder>();
  for (const def of [...defs].sort((a, b) => compareRefs(a.source, b.source) || cmp(a.name, b.name))) {
    let b = builders.get(def.name);
    if (!b) {
      const table: DatabaseTable = { ...def, definitionSources: [def.source], readers: [], writers: [], columns: [], foreignKeys: [], indexes: [] };
      b = { table, columns: new Map() };
      builders.set(def.name, b);
    } else if (!b.table.definitionSources.some((r) => compareRefs(r, def.source) === 0)) b.table.definitionSources.push(def.source);
    if (b.table.dialect === "sql" && def.dialect !== "sql") b.table.dialect = def.dialect;
    if (def.withoutRowid) b.table.withoutRowid = true;
    if (def.virtual) b.table.virtual = true;
    if (def.virtualModule) b.table.virtualModule = def.virtualModule;
    if (def.temporary) b.table.temporary = true;
    for (const c of def.columns) addColumn(b, c);
    if (b.table.primaryKey.length === 0 && def.primaryKey.length) b.table.primaryKey = [...def.primaryKey];
    b.table.foreignKeys.push(...def.foreignKeys);
    b.table.indexes.push(...def.indexes);
  }
  for (const alter of alters) {
    const b = builders.get(alter.table);
    if (!b) continue;
    addColumn(b, alter.column);
    if (!b.table.definitionSources.some((r) => compareRefs(r, alter.source) === 0)) b.table.definitionSources.push(alter.source);
  }
  for (const ix of indexes) {
    const b = builders.get(ix.table);
    if (!b) continue;
    const { table: _table, ...rest } = ix;
    b.table.indexes.push(rest);
    if (!b.table.definitionSources.some((r) => compareRefs(r, ix.source) === 0)) b.table.definitionSources.push(ix.source);
  }
  const out: DatabaseTable[] = [];
  for (const b of builders.values()) {
    const t = b.table;
    for (const c of t.columns) if (t.primaryKey.includes(c.name)) { c.primaryKey = true; c.nullable = false }
    const fkSeen = new Set<string>(), ixSeen = new Set<string>();
    t.foreignKeys = t.foreignKeys.filter((fk) => { const k = canonicalStringify([fk.columns, fk.targetTable, fk.targetColumns]); return !fkSeen.has(k) && (fkSeen.add(k), true) }).sort((x, y) => cmp(canonicalStringify([x.columns, x.targetTable, x.targetColumns]), canonicalStringify([y.columns, y.targetTable, y.targetColumns])));
    t.indexes = t.indexes.filter((ix) => { const k = canonicalStringify([ix.name ?? "", ix.columns, ix.unique, ix.expression === true, ix.where ?? ""]); return !ixSeen.has(k) && (ixSeen.add(k), true) }).sort((x, y) => cmp(x.name ?? "", y.name ?? "") || cmp(canonicalStringify(x.columns), canonicalStringify(y.columns)) || compareRefs(x.source, y.source));
    t.definitionSources.sort(compareRefs);
    out.push(t);
  }
  return out.sort((a, b) => cmp(a.name, b.name) || compareRefs(a.source, b.source));
}

function extractPrisma(file: DatabaseSourceFile, ls: Lines): ParsedTable[] {
  const provider = /\bdatasource\s+\w+\s*\{[^}]*\bprovider\s*=\s*["']([^"']+)["']/s.exec(file.text)?.[1]?.toLowerCase();
  const dialect: DatabaseDialect = provider === "sqlite" ? "sqlite" : provider === "mysql" ? "mysql" : provider?.startsWith("postgres") ? "postgres" : "sql";
  const enums = new Set([...file.text.matchAll(/\benum\s+([A-Za-z_]\w*)\s*\{/g)].map((m) => m[1] as string));
  interface F { name: string; type: string; list: boolean; optional: boolean; attrs: string; line: number }
  interface M { model: string; table: string; line: number; fields: F[]; ids: string[]; indexes: DatabaseIndex[] }
  const models: M[] = [];
  for (const m of file.text.matchAll(/\bmodel\s+([A-Za-z_]\w*)\s*\{/g)) {
    const model = m[1] as string, open = (m.index ?? 0) + m[0].length - 1;
    let close = open + 1;
    while (close < file.text.length && file.text[close] !== "}") close++;
    const body = file.text.slice(open + 1, close);
    const draft: M = { model, table: model, line: pos(ls, m.index ?? 0).line, fields: [], ids: [], indexes: [] };
    let cursor = open + 1;
    for (const raw of body.split("\n")) {
      const lineOffset = cursor;
      cursor += raw.length + 1;
      const line = raw.replace(/\/\/.*$/, "").trim();
      if (!line) continue;
      const lineNo = pos(ls, lineOffset).line, source: SourceRef = { path: file.path, line: lineNo };
      const mapped = /^@@map\s*\(\s*["']([^"']+)["']\s*\)/.exec(line);
      if (mapped) { draft.table = mapped[1] as string; continue }
      const block = /^@@(id|index|unique)\s*\(\s*\[([^\]]+)\]([^)]*)\)/.exec(line);
      if (block) {
        const cols = (block[2] as string).split(",").map((x) => /^([A-Za-z_]\w*)/.exec(x.trim())?.[1]).filter((x): x is string => x !== undefined);
        if (block[1] === "id") draft.ids = cols;
        else {
          const name = /\bname\s*:\s*["']([^"']+)["']/.exec(block[3] ?? "")?.[1];
          draft.indexes.push({ columns: cols, unique: block[1] === "unique", source, ...(name ? { name } : {}) });
        }
        continue;
      }
      const f = /^([A-Za-z_]\w*)\s+([A-Za-z_]\w*)(\[\])?(\?)?\s*(.*)$/.exec(line);
      if (f) draft.fields.push({ name: f[1] as string, type: f[2] as string, list: f[3] === "[]", optional: f[4] === "?", attrs: f[5] ?? "", line: lineNo });
    }
    models.push(draft);
  }
  const modelNames = new Set(models.map((m) => m.model)), byModel = new Map(models.map((m) => [m.model, m]));
  return models.map((m) => {
    const source: SourceRef = { path: file.path, line: m.line, symbol: m.model };
    const mapped = new Map(m.fields.map((f) => [f.name, /@map\s*\(\s*["']([^"']+)["']\s*\)/.exec(f.attrs)?.[1] ?? f.name]));
    const table: ParsedTable = { name: m.table, dialect, source, columns: [], primaryKey: [], foreignKeys: [], indexes: m.indexes.map((ix) => ({ ...ix, columns: ix.columns.map((x) => mapped.get(x) ?? x) })) };
    for (const f of m.fields) {
      const col = mapped.get(f.name) as string;
      if (modelNames.has(f.type) && (f.list || /@relation/.test(f.attrs))) {
        const rel = /@relation\s*\(([^)]*)\)/.exec(f.attrs)?.[1] ?? "";
        const list = (key: string) => new RegExp(`${key}\\s*:\\s*\\[([^\\]]+)\\]`).exec(rel)?.[1]?.split(",").map((x) => x.trim()).filter(Boolean) ?? [];
        const target = byModel.get(f.type), local = list("fields"), refs = list("references");
        if (target && local.length && refs.length) {
          const targetMap = new Map(target.fields.map((x) => [x.name, /@map\s*\(\s*["']([^"']+)["']\s*\)/.exec(x.attrs)?.[1] ?? x.name]));
          table.foreignKeys.push({ columns: local.map((x) => mapped.get(x) ?? x), targetTable: target.table, targetColumns: refs.map((x) => targetMap.get(x) ?? x), source: { path: file.path, line: f.line, symbol: f.name } });
        }
        continue;
      }
      if (modelNames.has(f.type)) continue;
      const id = /@id\b/.test(f.attrs) || m.ids.includes(f.name), unique = /@unique\b/.test(f.attrs);
      table.columns.push({ name: col, type: f.type, nullable: f.optional && !id, ...(id ? { primaryKey: true } : {}), ...(unique ? { unique: true } : {}), source: { path: file.path, line: f.line, symbol: f.name } });
      if (unique) table.indexes.push({ columns: [col], unique: true, source: { path: file.path, line: f.line, symbol: f.name } });
    }
    const inline = m.fields.filter((f) => /@id\b/.test(f.attrs)).map((f) => mapped.get(f.name) as string);
    table.primaryKey = m.ids.length ? m.ids.map((x) => mapped.get(x) ?? x) : inline;
    return table;
  });
}

function drizzleConstructor(program: ProgramView, value: StaticValue): { dialect: DatabaseDialect } | undefined {
  if (value.kind !== "call" || value.callee.kind !== "external" || !/^drizzle-orm(?:\/|$)/.test(value.callee.module)) return undefined;
  const fn = value.callee.path[value.callee.path.length - 1];
  const dialect = fn === "sqliteTable" ? "sqlite" : fn === "pgTable" ? "postgres" : fn === "mysqlTable" ? "mysql" : undefined;
  return dialect ? { dialect } : undefined;
}
function drizzleChain(value: StaticValue): { base?: StaticValue; methods: Array<{ name: string; args: StaticValue[]; source?: SourceRef }> } {
  const methods: Array<{ name: string; args: StaticValue[]; source?: SourceRef }> = [];
  let cur = value;
  for (let n = 0; n < 32 && cur.kind === "call" && cur.callee.kind === "member"; n++) {
    methods.unshift({ name: cur.callee.property, args: cur.args, ...(cur.source ? { source: cur.source } : {}) });
    cur = cur.callee.object;
  }
  return { base: cur, methods };
}
function drizzleBase(program: ProgramView, value: StaticValue | undefined): string | undefined {
  if (!value || value.kind !== "call") return undefined;
  const [mod, path] = program.calleeName(value.callee).split("#", 2);
  return mod && /^drizzle-orm(?:\/|$)/.test(mod) ? (path ?? "").split(".").pop() : undefined;
}
function parseImports(text: string): Array<{ local: string; imported: string; specifier: string }> {
  const out: Array<{ local: string; imported: string; specifier: string }> = [];
  for (const m of text.matchAll(/\bimport\s*\{([^}]+)\}\s*from\s*["']([^"']+)["']/gs)) {
    for (const part of (m[1] as string).split(",")) {
      const x = /^\s*([A-Za-z_$][\w$]*)(?:\s+as\s+([A-Za-z_$][\w$]*))?\s*$/.exec(part);
      if (x) out.push({ imported: x[1] as string, local: x[2] ?? (x[1] as string), specifier: m[2] as string });
    }
  }
  return out;
}
const dirOf = (p: string) => p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : ".";
function normPath(p: string): string {
  const out: string[] = [];
  for (const x of p.split("/")) if (x && x !== ".") x === ".." ? out.pop() : out.push(x);
  return out.join("/");
}
function resolveImport(from: string, spec: string, files: ReadonlyMap<string, unknown>): string | undefined {
  if (!spec.startsWith(".")) return undefined;
  const base = normPath(`${dirOf(from)}/${spec}`);
  const candidates = [base, ...[".ts", ".tsx", ".js", ".jsx", ".mts", ".cts"].map((e) => `${base}${e}`), ...[".ts", ".tsx", ".js", ".jsx"].map((e) => `${base}/index${e}`)];
  return candidates.find((x) => files.has(x));
}
function extractDrizzle(files: readonly DatabaseSourceFile[], program: ProgramView | undefined): ParsedTable[] {
  if (!program) return [];
  const fileMap = new Map(files.map((f) => [f.path, f])), lineMaps = new Map(files.map((f) => [f.path, lines(f.text)]));
  interface Draft { parsed: ParsedTable; module: string; declaration: string; props: Map<string, string>; refProps: string[]; text: string; offset: number }
  const drafts: Draft[] = [];
  for (const d of program.declarations()) {
    if (d.kind !== "const") continue;
    const value = program.evaluate(d.module, d.name);
    if (value.kind !== "call") continue;
    const ctor = drizzleConstructor(program, value);
    const tableName = staticString(value.args[0]), cols = value.args[1];
    if (!ctor || !tableName || cols?.kind !== "object") continue;
    const source = value.source ?? d.source;
    const parsed: ParsedTable = { name: tableName, dialect: ctor.dialect, source, columns: [], primaryKey: [], foreignKeys: [], indexes: [] };
    const props = new Map<string, string>(), refProps: string[] = [];
    for (const entry of cols.entries) {
      const chain = drizzleChain(entry.value), typeFn = drizzleBase(program, chain.base);
      if (!typeFn || chain.base?.kind !== "call") continue;
      const col = staticString(chain.base.args[0]) ?? entry.key;
      props.set(entry.key, col);
      const column: DatabaseColumn = { name: col, type: typeFn.replace(/[A-Z]/g, (x) => ` ${x.toLowerCase()}`).trim(), nullable: true, source: entry.source ?? source };
      for (const m of chain.methods) {
        if (m.name === "primaryKey") { column.primaryKey = true; column.nullable = false }
        else if (m.name === "notNull") column.nullable = false;
        else if (m.name === "unique") { column.unique = true; parsed.indexes.push({ columns: [col], unique: true, source: m.source ?? source }) }
        else if (m.name === "references") refProps.push(entry.key);
        else if (m.name === "default" && m.args[0]?.kind === "literal" && !m.args[0].undefined) column.default = JSON.stringify(m.args[0].value);
      }
      parsed.columns.push(column);
    }
    parsed.primaryKey = parsed.columns.filter((c) => c.primaryKey).map((c) => c.name);
    const file = fileMap.get(d.module), ls = lineMaps.get(d.module);
    const slice = file && ls ? sliceLines(ls, file.text, d.source.line ?? 1, d.source.endLine) : { text: "", offset: 0 };
    drafts.push({ parsed, module: d.module, declaration: d.name, props, refProps, text: slice.text, offset: slice.offset });
  }
  const byKey = new Map(drafts.map((d) => [`${d.module}#${d.declaration}`, d]));
  for (const d of drafts) {
    const file = fileMap.get(d.module), ls = lineMaps.get(d.module), imports = file ? parseImports(file.text) : [];
    const resolve = (variable: string, prop: string) => {
      let target = byKey.get(`${d.module}#${variable}`);
      if (!target && file) {
        const imp = imports.find((x) => x.local === variable);
        const resolved = imp ? resolveImport(d.module, imp.specifier, fileMap) : undefined;
        if (imp && resolved) target = byKey.get(`${resolved}#${imp.imported}`);
      }
      return target ? { table: target.parsed.name, column: target.props.get(prop) ?? prop } : undefined;
    };
    const refs = [...d.text.matchAll(/\.references\s*\(\s*\(\s*\)\s*=>\s*([A-Za-z_$][\w$]*)\s*\.\s*([A-Za-z_$][\w$]*)/gs)];
    d.refProps.forEach((prop, i) => {
      const m = refs[i], col = d.props.get(prop);
      if (!m || !col) return;
      const target = resolve(m[1] as string, m[2] as string);
      if (target) d.parsed.foreignKeys.push({ columns: [col], targetTable: target.table, targetColumns: [target.column], source: ls ? refAt(ls, d.module, d.offset + (m.index ?? 0)) : d.parsed.source });
    });
    for (const m of d.text.matchAll(/\b(uniqueIndex|index)\s*\(\s*["']([^"']+)["']\s*\)\s*\.on\s*\(([^)]*)\)(\s*\.where\s*\(([^)]*)\))?/gs)) {
      const cols = [...(m[3] as string).matchAll(/\b[A-Za-z_$][\w$]*\s*\.\s*([A-Za-z_$][\w$]*)/g)].map((x) => d.props.get(x[1] as string)).filter((x): x is string => x !== undefined);
      const where = m[5]?.replace(/\s+/g, " ").trim();
      if (cols.length) d.parsed.indexes.push({ columns: cols, unique: m[1] === "uniqueIndex", name: m[2] as string, source: ls ? refAt(ls, d.module, d.offset + (m.index ?? 0)) : d.parsed.source, ...(where ? { where } : {}) });
    }
    const composite = /\bprimaryKey\s*\(\s*\{[^}]*\bcolumns\s*:\s*\[([^\]]+)\]/s.exec(d.text);
    if (composite) {
      const cols = [...(composite[1] as string).matchAll(/\b[A-Za-z_$][\w$]*\s*\.\s*([A-Za-z_$][\w$]*)/g)].map((x) => d.props.get(x[1] as string)).filter((x): x is string => x !== undefined);
      if (cols.length) d.parsed.primaryKey = cols;
    }
  }
  return drafts.map((d) => d.parsed);
}

function attachQueries(tables: DatabaseTable[], queries: DatabaseQuery[]): void {
  const byName = new Map(tables.map((t) => [t.name, t]));
  for (const q of queries) for (const a of q.tables) {
    const table = byName.get(a.table);
    if (!table) continue;
    const list = a.access === "write" ? table.writers : table.readers;
    if (!list.some((r) => compareRefs(r, q.source) === 0)) list.push(q.source);
  }
  for (const t of tables) { t.readers.sort(compareRefs); t.writers.sort(compareRefs) }
}
const dialectFor = (file: DatabaseSourceFile, driver: boolean): DatabaseDialect => driver || /\bwithout\s+rowid\b|\bpragma\s+foreign_keys\b|\busing\s+fts5\b/i.test(file.text) ? "sqlite" : "sql";

export function analyzeDatabase(input: AnalyzeDatabaseInput): DatabaseSchema {
  const files = [...input.files].filter((f) => INPUT_FILE.test(f.path)).sort((a, b) => cmp(a.path, b.path));
  const lineMaps = new Map(files.map((f) => [f.path, lines(f.text)]));
  const drivers = files.flatMap((f) => scanDrivers(f, lineMaps.get(f.path) as Lines)).sort((a, b) => cmp(a.module, b.module) || compareRefs(a.source, b.source));
  const readonlySqliteFiles = files.filter(readonlySqliteOpen).map((file) => file.path).sort(cmp);
  const driverFiles = new Set(drivers.map((d) => d.source.path));
  const sqlDefs: ParsedTable[] = [], declarative: ParsedTable[] = [], sqlAlters: ParsedAlter[] = [], sqlIndexes: ParsedIndex[] = [], ddl: ParsedDdl[] = [], pragmas: Array<{ enabled: boolean; source: SourceRef }> = [], queries: DatabaseQuery[] = [];
  for (const file of files) {
    const ls = lineMaps.get(file.path) as Lines;
    if (/\.prisma$/i.test(file.path)) { declarative.push(...extractPrisma(file, ls)); continue }
    const isSql = /\.sql$/i.test(file.path), isJs = JS_FILE.test(file.path), isRs = /\.rs$/i.test(file.path);
    if (!isSql && !isJs && !isRs) continue;
    const scanFile = isRs ? { ...file, text: maskRustCfgTestItems(file.text) } : file;
    const embedded = isSql ? [{ text: scanFile.text, start: 0, end: scanFile.text.length }] : isJs ? extractJsSql(scanFile.text) : extractRustSql(scanFile.text);
    const dialect = dialectFor(scanFile, driverFiles.size > 0);
    for (const part of embedded) for (const statement of splitSqlStatements(part.text, part.start)) {
      const parsed = parseSqlStatement(statement.text, refAt(ls, file.path, statement.start), dialect, isSql || isJs || isRs, !isSql);
      sqlDefs.push(...parsed.tables); sqlAlters.push(...parsed.alters); sqlIndexes.push(...parsed.indexes); ddl.push(...parsed.ddl); pragmas.push(...parsed.pragmas); queries.push(...parsed.queries);
    }
  }
  declarative.push(...extractDrizzle(files, input.program));
  // Prisma and Drizzle declare the current schema, so SQL drops and renames only replay over SQL DDL.
  const replayed = applyDdl(sqlDefs, sqlAlters, sqlIndexes, ddl);
  const tables = mergeParts([...replayed.defs, ...declarative], replayed.alters, replayed.indexes);
  const dropped = replayed.dropped.filter((name) => !tables.some((table) => table.name === name));
  const byName = new Map(tables.map((t) => [t.name, t]));
  for (const t of tables) for (const fk of t.foreignKeys) if (fk.targetColumns.length === 0 && byName.get(fk.targetTable)?.primaryKey.length === 1) fk.targetColumns = [(byName.get(fk.targetTable) as DatabaseTable).primaryKey[0] as string];
  queries.sort((a, b) => compareRefs(a.source, b.source) || cmp(a.sql, b.sql));
  attachQueries(tables, queries);
  const pragmaSources = pragmas.sort((a, b) => compareRefs(a.source, b.source)).map((p) => ({ enabled: p.enabled, source: p.source }));
  return { tables, queries, foreignKeysPragma: { enabled: pragmaSources.some((p) => p.enabled), seen: pragmaSources.length > 0, sources: pragmaSources }, sqliteDrivers: drivers, ...(readonlySqliteFiles.length ? { readonlySqliteFiles } : {}), ...(dropped.length ? { droppedTables: dropped } : {}) };
}

function fieldFor(c: DatabaseColumn): Field {
  const base = shapeFor(c.type);
  return { name: c.name, type: c.nullable ? { kind: "union", members: [base, { kind: "primitive", name: "null" }] } : base };
}
export const databaseTableEntityId = (table: string): Id => makeEntityId("schema", "db-table", table);
function attributesFor(table: DatabaseTable, model: DatabaseSchema): Record<string, string | number | boolean> {
  return {
    dialect: table.dialect,
    primaryKey: canonicalStringify(table.primaryKey),
    foreignKeys: canonicalStringify(table.foreignKeys.map((x) => ({ columns: x.columns, targetTable: x.targetTable, targetColumns: x.targetColumns, ...(x.name ? { name: x.name } : {}) }))),
    indexes: canonicalStringify(table.indexes.map((x) => ({ columns: x.columns, unique: x.unique, ...(x.name ? { name: x.name } : {}), ...(x.expression ? { expression: true } : {}), ...(x.where ? { where: x.where } : {}) }))),
    readers: table.readers.length,
    writers: table.writers.length,
    foreignKeysPragma: model.foreignKeysPragma.enabled ? "on" : model.foreignKeysPragma.seen ? "off" : "missing",
    ...(table.withoutRowid ? { withoutRowid: true } : {}),
    ...(table.virtual ? { virtual: true } : {}),
    ...(table.virtualModule ? { virtualModule: table.virtualModule } : {}),
    ...(table.temporary ? { temporary: true } : {}),
  };
}
export function databaseSchemaEntity(table: DatabaseTable, model: DatabaseSchema, workspace?: Id): SchemaEntity {
  const shape = normalizeTypeShape({ kind: "object", fields: table.columns.map(fieldFor) });
  const entity: SchemaEntity = { id: databaseTableEntityId(table.name), kind: "schema", name: table.name, source: table.source, shape, shapeHash: computeShapeHash(shape), tags: ["database", "db-table"], attributes: attributesFor(table, model) };
  if (workspace) entity.workspace = workspace;
  return entity;
}

const erId = (x: string) => (/^[A-Za-z_][A-Za-z0-9_]*$/.test(x) ? x : JSON.stringify(x));
const erType = (x: string) => x.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "") || "unknown";
export function renderErMermaid(tables: readonly DatabaseTable[]): string {
  const sorted = [...tables].sort((a, b) => cmp(a.name, b.name));
  const out = ["erDiagram"];
  const rels: string[] = [];
  for (const table of sorted) for (const fk of table.foreignKeys) rels.push(`  ${erId(fk.targetTable)} ||--o{ ${erId(table.name)} : ${JSON.stringify(fk.columns.join("+") || "references")}`);
  out.push(...rels.sort());
  for (const table of sorted) {
    out.push(`  ${erId(table.name)} {`);
    for (const c of [...table.columns].sort((a, b) => cmp(a.name, b.name))) {
      const marks = [table.primaryKey.includes(c.name) ? "PK" : "", table.foreignKeys.some((fk) => fk.columns.includes(c.name)) ? "FK" : ""].filter(Boolean).join(",");
      out.push(`    ${erType(c.type)} ${erId(c.name)}${marks ? ` ${marks}` : ""}`);
    }
    out.push("  }");
  }
  return `${out.join("\n")}\n`;
}

async function readFiles(ctx: { files: readonly string[]; readFile(path: string): Promise<string> }): Promise<DatabaseSourceFile[]> {
  const out: DatabaseSourceFile[] = [];
  for (const path of ctx.files.filter((x) => INPUT_FILE.test(x)).sort()) {
    try { out.push({ path, text: await ctx.readFile(path) }) } catch { /* omitted materialized file */ }
  }
  return out;
}

/** Database tables, columns, keys, indexes, and statically resolved SQL query sites. */
export const dbExtractor = defineExtractor({
  name: "db",
  version: "1",
  description: "SQL, SQLite DDL, Drizzle, and Prisma database schema plus static query cross-links",
  async link(ctx) {
    const model = analyzeDatabase({ files: await readFiles(ctx), ...(ctx.program ? { program: ctx.program } : {}) });
    for (const table of model.tables) {
      const id = databaseTableEntityId(table.name);
      ctx.addEntity(databaseSchemaEntity(table, model, ctx.workspaceOf(table.source.path)));
      for (const source of table.definitionSources) ctx.addLink({ entity: id, role: "define", source });
      for (const source of table.readers) ctx.addLink({ entity: id, role: "read", source });
      for (const source of table.writers) ctx.addLink({ entity: id, role: "write", source });
    }
    if (ctx.addFinding) {
      const scope = { workspaceOf: (path: string) => ctx.workspaceOf(path), dependencies: new Map(ctx.workspaces.map((workspace) => [workspace.id, workspace.dependencies])) };
      for (const finding of auditDatabase(model, scope)) {
        const workspace = finding.workspace ?? ctx.workspaceOf(finding.location.path);
        ctx.addFinding({
          id: finding.id,
          check: finding.check,
          tier: finding.tier,
          basis: finding.basis,
          severity: finding.severity,
          title: finding.title,
          why: finding.why,
          fix: finding.fix,
          ...(finding.docs[0] ? { docs: finding.docs[0] } : {}),
          location: finding.location,
          ...(workspace ? { workspace } : {}),
          ...(finding.entity ? { entity: finding.entity } : {}),
          evidence: finding.evidence,
        });
      }
    }
  },
});
