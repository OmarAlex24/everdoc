import { ModuleResolver, Program, summarizeModule } from "@everdoc/engine";
import { createMemoryFactStore, resolveConfig, type EntityLink } from "@everdoc/sdk";
import { makeEntityId, type FindingCandidate, type RefEntity, type Workspace } from "@everdoc/ir";
import { describe, expect, it } from "vitest";
import { analyzeDatabase, databaseTableEntityId, dbExtractor, renderErMermaid } from "../src/db.js";
import { auditDatabase } from "../src/db-checks.js";

const file = (path: string, text: string) => ({ path, text });
const byTable = (model: ReturnType<typeof analyzeDatabase>, name: string) => model.tables.find((table) => table.name === name);
const checks = (model: ReturnType<typeof analyzeDatabase>) => auditDatabase(model).map((finding) => finding.check);

function programFor(files: Record<string, string>): Program {
  const summaries = new Map(Object.entries(files).map(([path, text]) => [path, summarizeModule(path, text, { sinks: [], packages: [] })]));
  return new Program(summaries, new ModuleResolver(new Set(Object.keys(files)), [], "/acme"));
}

async function runExtractor(files: Record<string, string>, program?: Program, workspaces: Workspace[] = []) {
  const entities = new Map<string, RefEntity>();
  const links: EntityLink[] = [];
  const findings: FindingCandidate[] = [];
  await dbExtractor.link?.({
    config: resolveConfig({ repo: { url: "https://github.com/acme/atlas" } }),
    facts: createMemoryFactStore([]),
    workspaces,
    ...(program ? { program } : {}),
    files: Object.keys(files),
    workspaceOf: (path) => workspaces.find((ws) => path.startsWith(`${ws.path}/`))?.id,
    addFinding: (finding) => findings.push(finding),
    readFile: async (path) => files[path] ?? "",
    addEntity: (entity) => entities.set(entity.id, entity),
    addLink: (link) => links.push(link),
    addNode: () => {},
    addEdge: () => {},
    addFlow: () => {},
    addImport: () => {},
    report: () => {},
  });
  return { entities, links, findings };
}

describe("database atlas extraction", () => {
  it("extracts SQL migrations, alters, keys, indexes, and query accesses", () => {
    const model = analyzeDatabase({ files: [file("migrations/001.sql", `
      CREATE TABLE orgs (id integer PRIMARY KEY, name text NOT NULL);
      CREATE TABLE users (
        id integer PRIMARY KEY,
        org_id integer NOT NULL REFERENCES orgs(id),
        email text NOT NULL UNIQUE,
        status text,
        CONSTRAINT fk_users_org FOREIGN KEY (org_id) REFERENCES orgs(id)
      );
      ALTER TABLE users ADD COLUMN age integer;
      CREATE INDEX idx_users_org_status ON users (org_id, status);
      SELECT * FROM users WHERE org_id = ? ORDER BY status;
      UPDATE users SET status = ? WHERE email = ?;
    `)] });
    const users = byTable(model, "users");
    expect(users).toMatchObject({ dialect: "sql", primaryKey: ["id"] });
    expect(users?.columns.map((column) => column.name)).toEqual(["id", "org_id", "email", "status", "age"]);
    expect(users?.foreignKeys).toHaveLength(1);
    expect(users?.foreignKeys[0]).toMatchObject({ columns: ["org_id"], targetTable: "orgs", targetColumns: ["id"] });
    expect(users?.indexes.some((index) => index.columns.join(",") === "org_id,status")).toBe(true);
    expect(users?.readers).toHaveLength(1);
    expect(users?.writers).toHaveLength(1);
    expect(model.queries[0]?.columns).toEqual(expect.arrayContaining([
      expect.objectContaining({ table: "users", column: "org_id", kind: "where" }),
      expect.objectContaining({ table: "users", column: "status", kind: "order" }),
    ]));
  });

  it("extracts embedded SQLite DDL and foreign_keys pragmas from JS and Rust strings", () => {
    const model = analyzeDatabase({ files: [
      file("src/db.ts", 'import Database from "better-sqlite3"; const ddl = `PRAGMA foreign_keys = ON; CREATE TABLE items (id integer PRIMARY KEY, owner integer REFERENCES owners(id));`;'),
      file("src/extra.rs", 'const DDL: &str = r#"CREATE TABLE audit_log (id integer PRIMARY KEY, item_id integer REFERENCES items(id)) WITHOUT ROWID;"#;'),
    ] });
    expect(model.foreignKeysPragma).toMatchObject({ enabled: true, seen: true });
    expect(model.sqliteDrivers[0]?.module).toBe("better-sqlite3");
    expect(byTable(model, "items")?.dialect).toBe("sqlite");
    expect(byTable(model, "audit_log")).toMatchObject({ withoutRowid: true, dialect: "sqlite" });
  });

  it("masks Rust cfg(test) items before extracting SQL and SQLite drivers", () => {
    const rust = `
use rusqlite::Connection;

const BEFORE: &str = r#"CREATE TABLE acme_before (id integer PRIMARY KEY, note text);"#;
const SECOND: &str = "CREATE TABLE acme_second (id integer PRIMARY KEY);";
const THIRD: &str = br#"CREATE TABLE acme_third (id integer PRIMARY KEY);"#;

pub fn before_query(conn: &Connection) {
  let sql = "SELECT id FROM acme_before WHERE id = ?";
}

#[cfg(test)]
mod tests {
  use sqlx::sqlite::SqlitePool;
  const TEST_DDL: &str = r#"CREATE TABLE acme_test_only (value text);"#;

  #[test]
  fn query_test() {
    let brace = '}';
    let raw = r#"text with { braces } and "quotes""#;
    let bytes = br#"bytes with { braces }"#;
    let query = "SELECT value FROM acme_test_only";
    let missing = "SELECT value FROM acme_missing_test";
    // line comments with } do not close the module
    /* outer /* nested */ still comment */
  }
}

#[cfg(all(test, feature = "acme-db-tests"))]
mod more_tests {
  const MORE: &str = "CREATE TABLE acme_more_test (value text);";
}

#[cfg(test)]
async fn test_helper() {
  let query = "SELECT * FROM acme_missing_helper";
}

const AFTER: &str = r#"CREATE TABLE acme_after (id integer PRIMARY KEY);"#;
pub fn after_query(conn: &Connection) {
  let sql = "SELECT id FROM acme_after WHERE id = ?";
}
`;
    const lineOf = (needle: string) => rust.split("\n").findIndex((line) => line.includes(needle)) + 1;
    const model = analyzeDatabase({ files: [file("src/store.rs", rust)] });
    expect(model.tables.map((table) => table.name)).toEqual(["acme_after", "acme_before", "acme_second", "acme_third"]);
    expect(byTable(model, "acme_test_only")).toBeUndefined();
    expect(byTable(model, "acme_more_test")).toBeUndefined();
    expect(byTable(model, "acme_before")?.source.line).toBe(lineOf("CREATE TABLE acme_before"));
    expect(byTable(model, "acme_after")?.source.line).toBe(lineOf("CREATE TABLE acme_after"));
    expect(model.queries.find((query) => query.sql.startsWith("SELECT id FROM acme_before"))?.source.line).toBe(lineOf("SELECT id FROM acme_before"));
    expect(model.queries.find((query) => query.sql.startsWith("SELECT id FROM acme_after"))?.source.line).toBe(lineOf("SELECT id FROM acme_after"));
    expect(model.sqliteDrivers.map((driver) => driver.module)).toEqual(["rusqlite"]);
    const found = auditDatabase(model);
    expect(found.some((finding) => finding.check === "db/missing-primary-key" && finding.title.includes("acme_test_only"))).toBe(false);
    expect(found.some((finding) => finding.check === "db/query-unknown-table" && finding.title.includes("acme_missing_"))).toBe(false);
  });

  it("does not extract SQL-looking text inside interpolated templates", () => {
    const model = analyzeDatabase({ files: [file("src/q.ts", "const name = 'users'; const q = `SELECT * FROM ${name}`;")] });
    expect(model.queries).toEqual([]);
  });

  it("extracts Drizzle tables, references, composite keys, and indexes", () => {
    const files = {
      "src/schema.ts": `
        import { sqliteTable, text, integer, index, primaryKey } from "drizzle-orm/sqlite-core";
        export const orgs = sqliteTable("orgs", { id: text("id").primaryKey(), name: text("name").notNull() });
        export const users = sqliteTable("users", {
          id: text("id"),
          orgId: text("org_id").references(() => orgs.id),
          email: text("email").unique(),
        }, (table) => [
          primaryKey({ columns: [table.id, table.orgId] }),
          index("users_org_email_idx").on(table.orgId, table.email),
        ]);
      `,
    };
    const model = analyzeDatabase({ files: Object.entries(files).map(([path, text]) => file(path, text)), program: programFor(files) });
    const users = byTable(model, "users");
    expect(users).toMatchObject({ dialect: "sqlite", primaryKey: ["id", "org_id"] });
    expect(users?.foreignKeys[0]).toMatchObject({ columns: ["org_id"], targetTable: "orgs", targetColumns: ["id"] });
    expect(users?.indexes).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: "users_org_email_idx", columns: ["org_id", "email"] }),
      expect.objectContaining({ columns: ["email"], unique: true }),
    ]));
  });

  it("extracts Prisma models, mapped names, relations, indexes, and composite ids", () => {
    const model = analyzeDatabase({ files: [file("prisma/schema.prisma", `
      datasource db { provider = "sqlite" }
      model Org {
        id String @id
        users User[]
        @@map("orgs")
      }
      model User {
        id String
        orgId String @map("org_id")
        email String @unique
        org Org @relation(fields: [orgId], references: [id])
        @@id([id, orgId])
        @@index([orgId, email], name: "user_org_email")
        @@map("users")
      }
    `)] });
    const users = byTable(model, "users");
    expect(users).toMatchObject({ dialect: "sqlite", primaryKey: ["id", "org_id"] });
    expect(users?.foreignKeys[0]).toMatchObject({ columns: ["org_id"], targetTable: "orgs", targetColumns: ["id"] });
    expect(users?.indexes).toEqual(expect.arrayContaining([expect.objectContaining({ name: "user_org_email", columns: ["org_id", "email"] })]));
  });

  it("emits schema entities and deterministic define/read/write links through the extractor", async () => {
    const files = {
      "migrations/001.sql": "CREATE TABLE users (id integer PRIMARY KEY, email text);",
      "src/read.ts": "export const q = `SELECT * FROM users WHERE email = ?`;",
      "src/write.ts": "export const q = `INSERT INTO users (email) VALUES (?)`;",
    };
    const { entities, links } = await runExtractor(files);
    const id = databaseTableEntityId("users");
    expect(entities.get(id)).toMatchObject({ kind: "schema", name: "users", tags: ["database", "db-table"], attributes: { dialect: "sql", readers: 1, writers: 1 } });
    expect(links.filter((link) => link.entity === id && link.role === "define")).toHaveLength(1);
    expect(links.filter((link) => link.entity === id && link.role === "read")).toHaveLength(1);
    expect(links.filter((link) => link.entity === id && link.role === "write")).toHaveLength(1);
    const again = await runExtractor(files);
    expect([...again.entities.values()]).toEqual([...entities.values()]);
    expect(again.links).toEqual(links);
  });

  it("renders deterministic Mermaid ER diagrams", () => {
    const model = analyzeDatabase({ files: [file("schema.sql", `
      CREATE TABLE orgs (id integer PRIMARY KEY);
      CREATE TABLE users (id integer PRIMARY KEY, org_id integer REFERENCES orgs(id), email text);
    `)] });
    const first = renderErMermaid(model.tables);
    const second = renderErMermaid([...model.tables].reverse());
    expect(first).toBe(second);
    expect(first).toContain("erDiagram\n  orgs ||--o{ users : \"org_id\"");
    expect(first).toContain("integer id PK");
    expect(first).toContain("integer org_id FK");
  });
});

describe("database audit checks", () => {
  const baseSql = `
    CREATE TABLE orgs (id integer PRIMARY KEY);
    CREATE TABLE users (id integer PRIMARY KEY, org_id integer REFERENCES orgs(id), email text, status text);
    CREATE TABLE posts (id integer PRIMARY KEY, user_id integer REFERENCES users(id), title text);
  `;
  it("flags foreign keys without covering indexes, but accepts PK and composite left-prefix coverage", () => {
    const missing = analyzeDatabase({ files: [file("schema.sql", baseSql)] });
    expect(checks(missing)).toContain("db/fk-missing-index");
    expect(auditDatabase(missing).filter((finding) => finding.check === "db/fk-missing-index")).toHaveLength(2);

    const covered = analyzeDatabase({ files: [file("schema.sql", `${baseSql}
      CREATE INDEX idx_users_org_status ON users (org_id, status);
      CREATE INDEX idx_posts_user ON posts (user_id);
    `)] });
    expect(checks(covered)).not.toContain("db/fk-missing-index");

    const pkCovered = analyzeDatabase({ files: [file("schema.sql", `
      CREATE TABLE orgs (id integer PRIMARY KEY);
      CREATE TABLE memberships (org_id integer REFERENCES orgs(id), user_id integer, PRIMARY KEY (org_id, user_id));
    `)] });
    expect(checks(pkCovered)).not.toContain("db/fk-missing-index");
  });

  it("requires a SQLite foreign_keys pragma only when SQLite is opened and FKs exist", () => {
    const missing = analyzeDatabase({ files: [
      file("schema.sql", "CREATE TABLE orgs (id integer PRIMARY KEY); CREATE TABLE users (id integer PRIMARY KEY, org_id integer REFERENCES orgs(id));"),
      file("src/db.ts", 'import Database from "better-sqlite3"; export const db = new Database("app.db");'),
    ] });
    expect(checks(missing)).toContain("db/sqlite-foreign-keys-pragma-missing");

    const enabled = analyzeDatabase({ files: [
      file("schema.sql", "CREATE TABLE orgs (id integer PRIMARY KEY); CREATE TABLE users (id integer PRIMARY KEY, org_id integer REFERENCES orgs(id));"),
      file("src/db.ts", 'import Database from "better-sqlite3"; const x = `PRAGMA foreign_keys = 1`;'),
    ] });
    expect(checks(enabled)).not.toContain("db/sqlite-foreign-keys-pragma-missing");

    const noDriver = analyzeDatabase({ files: [file("schema.sql", "CREATE TABLE orgs (id integer PRIMARY KEY); CREATE TABLE users (id integer PRIMARY KEY, org_id integer REFERENCES orgs(id));")] });
    expect(checks(noDriver)).not.toContain("db/sqlite-foreign-keys-pragma-missing");
  });

  it("flags ordinary missing primary keys but never virtual FTS5 tables", () => {
    const model = analyzeDatabase({ files: [file("schema.sql", `
      CREATE TABLE logs (message text);
      CREATE VIRTUAL TABLE search USING fts5(message);
    `)] });
    const missing = auditDatabase(model).filter((finding) => finding.check === "db/missing-primary-key");
    expect(missing).toHaveLength(1);
    expect(missing[0]?.title).toContain("logs");
  });

  it("flags duplicate and strictly left-prefix-covered redundant indexes only", () => {
    const model = analyzeDatabase({ files: [file("schema.sql", `
      CREATE TABLE users (id integer PRIMARY KEY, email text, status text);
      CREATE INDEX idx_email ON users (email);
      CREATE INDEX idx_email_status ON users (email, status);
      CREATE INDEX idx_status ON users (status);
    `)] });
    const redundant = auditDatabase(model).filter((finding) => finding.check === "db/redundant-index");
    expect(redundant).toHaveLength(1);
    expect(redundant[0]?.title).toContain("idx_email");

    const useful = analyzeDatabase({ files: [file("schema.sql", `
      CREATE TABLE users (id integer PRIMARY KEY, email text, status text);
      CREATE INDEX idx_status_email ON users (status, email);
    `)] });
    expect(checks(useful)).not.toContain("db/redundant-index");
  });

  it("flags unindexed equality filters and sorts only for known indexed columns", () => {
    const model = analyzeDatabase({ files: [file("schema.sql", `
      CREATE TABLE users (id integer PRIMARY KEY, email text, status text);
      CREATE INDEX idx_users_status ON users (status);
    `), file("src/q.ts", "export const a = `SELECT * FROM users WHERE email = ?`; export const b = `SELECT * FROM users ORDER BY status`; export const c = `SELECT * FROM users ORDER BY email`;") ] });
    const findings = auditDatabase(model).filter((finding) => finding.check === "db/unindexed-query-filter");
    expect(findings).toHaveLength(2);
    expect(findings.every((finding) => finding.title.includes("email"))).toBe(true);
  });

  it("flags unknown tables only past the three-table threshold and ignores catalogs and CTEs", () => {
    const model = analyzeDatabase({ files: [file("schema.sql", `
      CREATE TABLE a (id integer PRIMARY KEY);
      CREATE TABLE b (id integer PRIMARY KEY);
      CREATE TABLE c (id integer PRIMARY KEY);
    `), file("src/q.ts", `
      export const x = \`WITH recent AS (SELECT * FROM a) SELECT * FROM recent\`;
      export const y = \`SELECT name FROM sqlite_master\`;
      export const z = \`SELECT * FROM missing_table\`;
    `) ] });
    const unknown = auditDatabase(model).filter((finding) => finding.check === "db/query-unknown-table");
    expect(unknown).toHaveLength(1);
    expect(unknown[0]?.title).toContain("missing_table");

    const belowThreshold = analyzeDatabase({ files: [file("schema.sql", "CREATE TABLE a (id integer PRIMARY KEY);"), file("src/q.ts", "export const z = `SELECT * FROM missing_table`;") ] });
    expect(checks(belowThreshold)).not.toContain("db/query-unknown-table");
  });

  it("returns stable finding objects with the required audit fields", () => {
    const model = analyzeDatabase({ files: [file("schema.sql", baseSql)] });
    const first = auditDatabase(model);
    const second = auditDatabase(analyzeDatabase({ files: [file("schema.sql", baseSql)] }));
    expect(second).toEqual(first);
    for (const finding of first) {
      expect(finding).toMatchObject({ check: expect.any(String), tier: expect.any(String), basis: "proven", severity: expect.any(String), title: expect.any(String), why: expect.any(String), fix: expect.any(String), docs: expect.any(Array), evidence: expect.any(Array) });
      expect(finding.location.path).toBe("schema.sql");
    }
  });

  it("ignores English UI prose strings that start with SQL verbs", () => {
    const model = analyzeDatabase({
      files: [
        file("schema.sql", "CREATE TABLE a (id integer PRIMARY KEY); CREATE TABLE b (id integer PRIMARY KEY); CREATE TABLE c (id integer PRIMARY KEY);"),
        file(
          "src/copy.ts",
          `
            export const COPY = {
              del: "Delete from a background process",
              delShort: "Delete from workspace",
              upd: "Update environment settings in app",
              sel: "Select a file from the sidebar",
              selShort: "Select item from list",
              ins: "Insert into a document",
              withText: "With this option enabled, tasks run faster.",
            };
          `,
        ),
      ],
    });
    expect(model.queries).toEqual([]);
    expect(checks(model)).not.toContain("db/query-unknown-table");
  });
});

describe("database audit calibration", () => {
  const abc = "CREATE TABLE a (id integer PRIMARY KEY, data text); CREATE TABLE b (id integer PRIMARY KEY); CREATE TABLE c (id integer PRIMARY KEY);";
  const unknownTables = (model: ReturnType<typeof analyzeDatabase>) =>
    auditDatabase(model).filter((finding) => finding.check === "db/query-unknown-table").map((finding) => finding.title.replace("Static SQL references unknown table ", ""));

  it("does not read the SET of an upsert DO UPDATE clause as a table", () => {
    const model = analyzeDatabase({ files: [file("schema.sql", abc), file("src/q.ts", `
      export const upsert = \`INSERT INTO a (id, data) VALUES (?, ?) ON CONFLICT (id) DO UPDATE SET data = excluded.data\`;
      export const mysql = \`INSERT INTO b (id) VALUES (?) ON DUPLICATE KEY UPDATE id = VALUES(id)\`;
      export const stale = \`UPDATE missing_table SET data = ? WHERE id = ?\`;
    `)] });
    expect(model.queries.find((query) => query.sql.includes("DUPLICATE KEY"))?.tables).toEqual([{ table: "b", access: "write" }]);
    const upsert = model.queries.find((query) => query.sql.includes("ON CONFLICT"));
    expect(upsert?.tables).toEqual([{ table: "a", access: "write" }]);
    expect(unknownTables(model)).toEqual(["missing_table"]);
  });

  it("ignores SQLite and Postgres catalogs and table-valued functions but still flags real unknown tables", () => {
    const model = analyzeDatabase({ files: [file("schema.sql", abc), file("src/q.ts", `
      export const q1 = \`SELECT name FROM sqlite_temp_master WHERE type = 'table'\`;
      export const q2 = \`SELECT seq FROM sqlite_sequence WHERE name = ?\`;
      export const q3 = \`SELECT a.id FROM a JOIN json_each(a.data) AS j ON j.value = ?\`;
      export const q4 = \`SELECT a.id FROM a JOIN json_tree(a.data) t ON t.key = ?\`;
      export const q5 = \`SELECT b.id FROM b JOIN pragma_table_info('b') AS p ON p.name = ?\`;
      export const q6 = \`SELECT table_name FROM information_schema.tables WHERE table_schema = 'public'\`;
      export const q7 = \`SELECT tablename FROM pg_catalog.pg_tables WHERE schemaname = 'public'\`;
      export const q8 = \`SELECT * FROM sqlite_schema\`;
      export const q9 = \`SELECT * FROM missing_table\`;
    `)] });
    expect(unknownTables(model)).toEqual(["missing_table"]);
    expect(model.queries.flatMap((query) => query.tables.map((item) => item.table))).not.toContain("tables");
  });

  it("knows temporary tables, including CREATE TEMP TABLE ... AS SELECT", () => {
    const model = analyzeDatabase({ files: [file("schema.sql", abc), file("scripts/backfill.sql", `
      CREATE TEMP TABLE staged AS SELECT id FROM a;
      CREATE TEMPORARY TABLE IF NOT EXISTS scratch (id integer);
      INSERT INTO b (id) SELECT id FROM staged;
      SELECT * FROM scratch;
      SELECT * FROM never_created;
    `)] });
    expect(byTable(model, "staged")).toMatchObject({ temporary: true, columns: [] });
    expect(byTable(model, "scratch")).toMatchObject({ temporary: true });
    expect(unknownTables(model)).toEqual([]);
    expect(checks(model)).not.toContain("db/missing-primary-key");
  });

  it("does not invent a missing primary key for CREATE TABLE ... AS SELECT whose columns are not statically known", () => {
    const model = analyzeDatabase({ files: [file("schema.sql", `${abc} CREATE TABLE a_copy AS SELECT * FROM a;`)] });
    expect(byTable(model, "a_copy")).toMatchObject({ columns: [] });
    expect(checks(model)).not.toContain("db/missing-primary-key");
  });

  it("checks unknown tables only for workspaces related to a defined schema", async () => {
    const ws = (name: string, path: string, dependencies: string[] = []): Workspace => ({
      id: makeEntityId("workspace", name), name, path, role: "library", runtimes: ["node"], dependencies: dependencies.map((dep) => makeEntityId("workspace", dep)), entrypoints: [], manifest: { path: `${path}/package.json` },
    });
    const workspaces = [ws("@acme/db", "packages/db"), ws("@acme/api", "apps/api", ["@acme/core"]), ws("@acme/core", "packages/core", ["@acme/db"]), ws("@acme/cookies", "packages/cookies")];
    const files = {
      "packages/db/migrations/001.sql": abc,
      "apps/api/src/q.ts": "export const q = `SELECT * FROM missing_table`;",
      "packages/cookies/src/read.ts": "export const q = `SELECT name, value FROM cookies WHERE host_key = ?`;",
    };
    const scoped = await runExtractor(files, undefined, workspaces);
    const unknown = scoped.findings.filter((finding) => finding.check === "db/query-unknown-table");
    expect(unknown.map((finding) => finding.location.path)).toEqual(["apps/api/src/q.ts"]);
    expect(unknown[0]?.workspace).toBe(makeEntityId("workspace", "@acme/api"));

    const model = analyzeDatabase({ files: Object.entries(files).map(([path, text]) => file(path, text)) });
    expect(unknownTables(model)).toEqual(["cookies", "missing_table"]);
    const scope = { workspaceOf: (path: string) => workspaces.find((item) => path.startsWith(`${item.path}/`))?.id, dependencies: new Map(workspaces.map((item) => [item.id, item.dependencies])) };
    expect(auditDatabase(model, scope).filter((finding) => finding.check === "db/query-unknown-table").map((finding) => finding.location.path)).toEqual(["apps/api/src/q.ts"]);
    expect(auditDatabase(model, { workspaceOf: scope.workspaceOf }).filter((finding) => finding.check === "db/query-unknown-table")).toEqual([]);
  });

  it("parses partial-index predicates and never treats differently filtered indexes as redundant", () => {
    const model = analyzeDatabase({ files: [file("schema.sql", `
      CREATE TABLE jobs (id integer PRIMARY KEY, status text, run_at integer, deleted_at integer, archived integer);
      CREATE INDEX idx_jobs_status ON jobs (status);
      CREATE INDEX idx_jobs_status_run_pending ON jobs (status, run_at) WHERE status = 'pending';
      CREATE INDEX idx_jobs_status_live ON jobs (status) WHERE deleted_at IS NULL;
      CREATE INDEX idx_jobs_status_active ON jobs (status) WHERE archived = 0;
    `)] });
    expect(byTable(model, "jobs")?.indexes.find((index) => index.name === "idx_jobs_status_live")?.where).toBe("deleted_at is null");
    expect(byTable(model, "jobs")?.indexes.find((index) => index.name === "idx_jobs_status")).not.toHaveProperty("where");
    expect(checks(model)).not.toContain("db/redundant-index");

    const samePredicate = analyzeDatabase({ files: [file("schema.sql", `
      CREATE TABLE jobs (id integer PRIMARY KEY, status text, run_at integer, deleted_at integer);
      CREATE INDEX idx_live_status ON jobs (status) WHERE deleted_at IS NULL;
      CREATE INDEX idx_live_status_run ON jobs (status, run_at) where deleted_at   is   null;
    `)] });
    const redundant = auditDatabase(samePredicate).filter((finding) => finding.check === "db/redundant-index");
    expect(redundant.map((finding) => finding.title)).toEqual(["Index idx_live_status on jobs is redundant"]);
  });

  it("records Drizzle partial-index predicates", () => {
    const files = {
      "src/schema.ts": `
        import { sql } from "drizzle-orm";
        import { index, integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
        export const jobs = sqliteTable("jobs", {
          id: integer("id").primaryKey(),
          status: text("status"),
        }, (t) => [
          index("jobs_status").on(t.status),
          index("jobs_status_live").on(t.status).where(sql\`deleted_at is null\`),
        ]);
      `,
    };
    const model = analyzeDatabase({ files: Object.entries(files).map(([path, text]) => file(path, text)), program: programFor(files) });
    expect(byTable(model, "jobs")?.indexes.find((index) => index.name === "jobs_status_live")?.where).toBe("sql`deleted_at is null`");
    expect(checks(model)).not.toContain("db/redundant-index");
  });
});

describe("database migration replay and one-time SQL", () => {
  const abc = "CREATE TABLE a (id integer PRIMARY KEY, data text); CREATE TABLE b (id integer PRIMARY KEY); CREATE TABLE c (id integer PRIMARY KEY);";
  const findingsFor = (model: ReturnType<typeof analyzeDatabase>, check: string) => auditDatabase(model).filter((finding) => finding.check === check);

  it("removes tables and indexes that a later migration drops", () => {
    const model = analyzeDatabase({ files: [
      file("db/migrations/0001_init.sql", `${abc}
        CREATE TABLE legacy_events (kind text, payload text);
        CREATE TABLE audit (id integer PRIMARY KEY, a_id integer REFERENCES a(id), kind text);
        CREATE INDEX idx_audit_kind ON audit (kind);
        CREATE INDEX idx_audit_kind_a ON audit (kind, a_id);
      `),
      file("db/migrations/0002_cleanup.sql", `
        DROP TABLE IF EXISTS legacy_events;
        DROP INDEX IF EXISTS idx_audit_kind;
      `),
      file("src/q.ts", "export const q = `SELECT payload FROM legacy_events WHERE kind = ?`;"),
    ] });
    expect(byTable(model, "legacy_events")).toBeUndefined();
    expect(model.droppedTables).toEqual(["legacy_events"]);
    expect(byTable(model, "audit")?.indexes.map((index) => index.name)).toEqual(["idx_audit_kind_a"]);
    const found = auditDatabase(model).map((finding) => `${finding.check} ${finding.title}`);
    expect(found.filter((line) => line.includes("legacy_events"))).toEqual([]);
    expect(findingsFor(model, "db/redundant-index")).toEqual([]);
  });

  it("keeps tables that are dropped and recreated, with only the definitions after the drop", () => {
    const model = analyzeDatabase({ files: [
      file("migrations/001.sql", `${abc} CREATE TABLE notes (body text, author integer REFERENCES a(id)); CREATE INDEX idx_notes_body ON notes (body);`),
      file("migrations/002.sql", "DROP TABLE notes; CREATE TABLE notes (id integer PRIMARY KEY, body text);"),
    ] });
    expect(byTable(model, "notes")).toMatchObject({ primaryKey: ["id"], foreignKeys: [], indexes: [] });
    expect(byTable(model, "notes")?.columns.map((column) => column.name)).toEqual(["id", "body"]);
    expect(checks(model)).not.toContain("db/missing-primary-key");
    expect(checks(model)).not.toContain("db/fk-missing-index");
  });

  it("follows the SQLite table-rebuild pattern through ALTER TABLE ... RENAME TO", () => {
    const model = analyzeDatabase({ files: [
      file("migrations/001.sql", `${abc} CREATE TABLE users (email text);`),
      file("migrations/002.sql", "CREATE TABLE users_new (id integer PRIMARY KEY, email text); INSERT INTO users_new (email) SELECT email FROM users; DROP TABLE users; ALTER TABLE users_new RENAME TO users;"),
      file("src/q.ts", "export const q = `SELECT id FROM users WHERE id = ?`;"),
    ] });
    expect(byTable(model, "users_new")).toBeUndefined();
    expect(byTable(model, "users")).toMatchObject({ primaryKey: ["id"] });
    expect(checks(model)).not.toContain("db/missing-primary-key");
    expect(checks(model)).not.toContain("db/query-unknown-table");
  });

  it("never drops Prisma or Drizzle tables, nor tables dropped by embedded test SQL", () => {
    const model = analyzeDatabase({ files: [
      file("db/schema.sql", abc),
      file("prisma/schema.prisma", "model Account {\n  id Int @id\n}\n"),
      file("prisma/zz_drop.sql", "DROP TABLE \"Account\";"),
      file("test/reset.ts", "export const reset = `DROP TABLE a`;"),
    ] });
    expect(byTable(model, "Account")).toBeDefined();
    expect(byTable(model, "a")).toBeDefined();
  });

  it("still reports problems on tables and indexes that remain after migrations", () => {
    const model = analyzeDatabase({ files: [
      file("migrations/001.sql", `${abc} CREATE TABLE logs (msg text); CREATE TABLE gone (msg text);`),
      file("migrations/002.sql", "DROP TABLE gone;"),
      file("src/q.ts", "export const q = `SELECT * FROM missing_table`;"),
    ] });
    expect(findingsFor(model, "db/missing-primary-key").map((finding) => finding.title)).toEqual(["Table logs has no primary key"]);
    expect(findingsFor(model, "db/query-unknown-table").map((finding) => finding.title)).toEqual(["Static SQL references unknown table missing_table"]);
  });

  it("recognizes every CTE of a multi-CTE statement, including CTEs after INSERT INTO", () => {
    const model = analyzeDatabase({ files: [file("schema.sql", abc), file("src/q.ts", `
      export const q1 = \`WITH RECURSIVE x AS (SELECT id FROM a), y AS (SELECT id FROM x), z AS (SELECT y.id FROM y JOIN x ON x.id = y.id) SELECT * FROM z\`;
      export const q2 = \`INSERT INTO b (id) WITH x AS (SELECT id FROM a), y AS (SELECT id FROM x) SELECT id FROM y\`;
      export const q3 = \`WITH x AS (SELECT id FROM a), y AS (SELECT id FROM missing_table) SELECT * FROM y\`;
    `)] });
    expect(model.queries.find((query) => query.sql.startsWith("INSERT"))?.ctes).toEqual(["x", "y"]);
    expect(findingsFor(model, "db/query-unknown-table").map((finding) => finding.title)).toEqual(["Static SQL references unknown table missing_table"]);
  });

  it("knows CREATE TEMP TABLE with declared columns and never asks temp tables for a primary key", () => {
    const model = analyzeDatabase({ files: [file("schema.sql", abc), file("src/session.ts", `
      export const t1 = \`CREATE TEMP TABLE IF NOT EXISTS pending_ids (id integer, note text)\`;
      export const t2 = \`CREATE GLOBAL TEMPORARY TABLE scratch_rows (value text)\`;
      export const q1 = \`SELECT note FROM pending_ids WHERE id = ?\`;
      export const q2 = \`SELECT value FROM scratch_rows\`;
    `)] });
    expect(byTable(model, "pending_ids")).toMatchObject({ temporary: true });
    expect(byTable(model, "scratch_rows")).toMatchObject({ temporary: true });
    expect(checks(model)).not.toContain("db/missing-primary-key");
    expect(checks(model)).not.toContain("db/query-unknown-table");
  });

  it("treats migration-framework bookkeeping tables as known", () => {
    const model = analyzeDatabase({ files: [file("schema.sql", abc), file("src/migrate.ts", `
      export const q1 = \`SELECT version FROM schema_migrations ORDER BY version\`;
      export const q2 = \`SELECT * FROM _prisma_migrations\`;
      export const q3 = \`SELECT * FROM __drizzle_migrations\`;
      export const q4 = \`SELECT version_num FROM alembic_version\`;
      export const q5 = \`SELECT * FROM flyway_schema_history\`;
      export const q6 = \`SELECT * FROM knex_migrations_lock\`;
      export const q7 = \`SELECT * FROM migrations_log\`;
    `)] });
    expect(findingsFor(model, "db/query-unknown-table").map((finding) => finding.title)).toEqual(["Static SQL references unknown table migrations_log"]);
  });

  it("skips unknown-table checks in one-time migration and script modules", () => {
    const model = analyzeDatabase({ files: [
      file("schema.sql", abc),
      file("scripts/migrate-dev.ts", "export const q = `SELECT * FROM scratch_external`;"),
    ] });
    expect(findingsFor(model, "db/query-unknown-table")).toEqual([]);
  });

  it("skips unknown-table checks for read-only external SQLite readers with no schema overlap", () => {
    const openings = [
      'import { DatabaseSync } from "node:sqlite"; const db = new DatabaseSync("acme-external.db", { readOnly: true });',
      'import Database from "better-sqlite3"; const db = new Database("acme-external.db", { readonly: true });',
      'import { DatabaseSync, OPEN_READONLY } from "node:sqlite"; const db = new DatabaseSync("acme-external.db", OPEN_READONLY);',
      'import Database from "bun:sqlite"; const db = new Database("file:acme-external.db?mode=ro");',
    ];
    for (const opening of openings) {
      const model = analyzeDatabase({ files: [
        file("schema.sql", abc),
        file("src/external.ts", `${opening}
export const q = \`SELECT * FROM external_entries\`;`),
      ] });
      expect(model.readonlySqliteFiles).toEqual(["src/external.ts"]);
      expect(findingsFor(model, "db/query-unknown-table")).toEqual([]);
    }
  });

  it("still flags misspelled tables when a read-only SQLite reader overlaps the repository schema", () => {
    const model = analyzeDatabase({ files: [
      file("schema.sql", abc),
      file("src/external.ts", `
        import { DatabaseSync } from "node:sqlite";
        const db = new DatabaseSync("acme-external.db", { readOnly: true });
        export const known = \`SELECT id FROM a WHERE id = ?\`;
        export const bad = \`SELECT * FROM misspelled_table\`;
      `),
      file("src/app.ts", "export const bad = `SELECT * FROM app_missing_table`;"),
    ] });
    expect(findingsFor(model, "db/query-unknown-table").map((finding) => finding.title)).toEqual([
      "Static SQL references unknown table app_missing_table",
      "Static SQL references unknown table misspelled_table",
    ]);
  });

  it("skips unindexed-filter checks in one-time migrations and scripts but not in application code", () => {
    const schema = "CREATE TABLE jobs (id integer PRIMARY KEY, status text);";
    const query = "export const q = `SELECT id FROM jobs WHERE status = ?`;";
    const model = analyzeDatabase({ files: [
      file("schema.sql", schema),
      file("db/migrations/0003_backfill.ts", query),
      file("packages/db/migration/backfill.ts", query),
      file("packages/db/migrate/backfill.ts", query),
      file("packages/db/seeds/dev.ts", query),
      file("scripts/reindex.ts", query),
      file("src/jobs.ts", query),
    ] });
    expect(findingsFor(model, "db/unindexed-query-filter").map((finding) => finding.location.path)).toEqual(["src/jobs.ts"]);
  });
});
