/// <reference types="node" />
import { test } from "node:test";
import assert from "node:assert/strict";

import {
  buildPreviewSql,
  DB_PREVIEW_LIMIT,
  dbListKey,
  dbScopeKey,
  dbScopeLabel,
  dbTablesKey,
  formatCellValue,
  formatColumnSummary,
  formatHumanBytes,
  formatSqlSummary,
  sortDatabases,
  type DbInfoDto,
} from "./database";

test("database query keys isolate caches by machine and scope", () => {
  assert.deepEqual(dbListKey(), ["settings-db-list", ""]);
  assert.deepEqual(dbListKey("studio"), ["settings-db-list", "studio"]);
  assert.deepEqual(dbTablesKey(undefined, null), ["settings-db-tables", "", ""]);
  assert.deepEqual(dbTablesKey("studio", "alpha"), ["settings-db-tables", "studio", "alpha"]);
});

test("scope labels and sorting put global first then projects alphabetically", () => {
  const projects = [{ id: "proj-a", name: "Alpha" }];
  assert.equal(dbScopeKey(null), "");
  assert.equal(dbScopeKey("  "), "");
  assert.equal(dbScopeKey("proj-a"), "proj-a");

  assert.equal(dbScopeLabel(null, projects), "global");
  assert.equal(dbScopeLabel("proj-a", projects), "Alpha");
  assert.equal(dbScopeLabel("unknown", projects), "unknown");

  const dbs: DbInfoDto[] = [
    { project: "zeta", path: "/z.db", bytes: 100, tables: 1 },
    { project: null, path: "/global.db", bytes: 200, tables: 3 },
    { project: "alpha", path: "/a.db", bytes: 50, tables: 2 },
  ];
  assert.deepEqual(
    sortDatabases(dbs).map((d) => d.project ?? "global"),
    ["global", "alpha", "zeta"],
  );
});

test("buildPreviewSql safely quotes SQLite identifiers", () => {
  assert.equal(DB_PREVIEW_LIMIT, 50);
  assert.equal(buildPreviewSql("users"), 'SELECT * FROM "users" LIMIT 50');
  assert.equal(
    buildPreviewSql('my "weird" table', 25),
    'SELECT * FROM "my ""weird"" table" LIMIT 25',
  );
});

test("formatColumnSummary and formatCellValue format schema and row values clearly", () => {
  assert.equal(formatColumnSummary([]), "—");
  assert.equal(
    formatColumnSummary([
      { name: "id", decl_type: "INTEGER", notnull: true, pk: true },
      { name: "body", decl_type: "TEXT", notnull: true, pk: false },
      { name: "meta", decl_type: "", notnull: false, pk: false },
    ]),
    "id INTEGER pk, body TEXT not null, meta",
  );

  assert.deepEqual(formatCellValue(null), { text: "NULL", isNull: true });
  assert.deepEqual(formatCellValue(undefined), { text: "NULL", isNull: true });
  assert.deepEqual(formatCellValue(""), { text: "", isNull: false });
  assert.deepEqual(formatCellValue("hello"), { text: "hello", isNull: false });
  assert.deepEqual(formatCellValue(42), { text: "42", isNull: false });
  assert.deepEqual(formatCellValue(true), { text: "true", isNull: false });
  assert.deepEqual(formatCellValue({ a: 1 }), { text: '{"a":1}', isNull: false });
});

test("formatHumanBytes and formatSqlSummary render readable metrics", () => {
  assert.equal(formatHumanBytes(0), "0 B");
  assert.equal(formatHumanBytes(1024), "1.0 KB");
  assert.equal(formatHumanBytes(5 * 1024 * 1024), "5.0 MB");

  assert.equal(formatSqlSummary(true, null, null), "Running…");
  assert.equal(formatSqlSummary(false, null, null), "");
  assert.equal(formatSqlSummary(false, { columns: ["id"], rows: [[1]] }, null), "1 row");
  assert.equal(formatSqlSummary(false, { columns: ["id"], rows: [[1], [2]] }, null), "2 rows");
  assert.equal(
    formatSqlSummary(false, null, { changes: 1, last_insert_rowid: 7 }),
    "1 changed, rowid 7",
  );
  assert.equal(formatSqlSummary(false, null, { changes: 0, last_insert_rowid: 0 }), "0 changed");
});

test("the count of rows says when the server left out the rest", () => {
  const thousand = {
    columns: ["id"],
    rows: Array.from({ length: 1000 }, (_, id) => [id]),
  };
  const rows = `${(1000).toLocaleString()} rows`;
  assert.equal(formatSqlSummary(false, { ...thousand, truncated: true }, null), `first ${rows}`);
  assert.equal(formatSqlSummary(false, { ...thousand, truncated: false }, null), rows);
  assert.equal(formatSqlSummary(false, thousand, null), rows, "an older machine never cuts");
});
