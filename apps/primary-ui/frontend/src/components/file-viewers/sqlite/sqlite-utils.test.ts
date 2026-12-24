/// <reference types="node" />
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

// @ts-expect-error This program has the types of a browser and of Node, not those of Bun.
import { Database } from "bun:sqlite";

import {
  cellSql,
  findRow,
  isCut,
  pageSql,
  rowKey,
  shownCell,
  type SqlitePage,
} from "./sqlite-utils";

/** A database in memory with a table `notes`, whose first rows are read as the viewer reads them. */
function openNotes(
  context: TestContext,
  columns: string,
  { keyColumns, hasRowid = true }: { keyColumns: string[]; hasRowid?: boolean },
) {
  const db = new Database(":memory:");
  context.after(() => db.close());
  db.run(`CREATE TABLE notes (${columns})${hasRowid ? "" : " WITHOUT ROWID"}`);
  return {
    insert: (...cells: unknown[]) =>
      db.run(`INSERT INTO notes VALUES (${cells.map(() => "?").join(", ")})`, cells),
    page(): SqlitePage {
      const { columnNames } = db.query("SELECT * FROM notes LIMIT 0");
      const read = db.query(pageSql("notes", columnNames, { hasRowid, keyColumns }));
      return { rows: read.values(100, 0), columns: read.columnNames, hasRowid, keyColumns };
    },
    read: (sql: string, params: unknown[]): unknown[][] => db.query(sql).values(...params),
  };
}

test("a page has the start of a long cell, and every other cell as it is", (context) => {
  const notes = openNotes(
    context,
    `id TEXT PRIMARY KEY, body TEXT, size INTEGER, ratio REAL, gone TEXT, bytes BLOB,
     "say ""hi""" TEXT, twice TEXT GENERATED ALWAYS AS (body || body) VIRTUAL`,
    { keyColumns: ["id"] },
  );
  const key = "k".repeat(1500);
  notes.insert(key, "x".repeat(5_000_000), 42, 1.5, null, new Uint8Array(5000), "hello");
  const { columns, rows } = notes.page();

  assert.deepEqual(columns, [
    ...["__adi_rowid__", "id", "body", "size", "ratio", "gone", "bytes"],
    ...['say "hi"', "twice"],
  ]);
  const [[rowid, id, body, size, ratio, gone, bytes, hi, twice]] = rows;
  assert.deepEqual([rowid, size, ratio, gone, hi], [1, 42, 1.5, null, "hello"]);
  // A failed comparison of the cells themselves would print megabytes.
  const lengths = [id, body, bytes, twice].map((cell) => (cell as string | Uint8Array).length);
  assert.deepEqual(lengths, [1500, 1001, 1001, 1001]);
});

test("a cell that the page has only in part is never taken for a whole one", (context) => {
  const notes = openNotes(context, "body TEXT", { keyColumns: [] });
  const texts = ["a", "ж", "😀", "\n"].flatMap((letter) => [
    letter.repeat(1000),
    letter.repeat(1001),
    letter.repeat(3000),
    // SQLite ends a text at a NUL character in most of its functions.
    `\0${letter.repeat(3000)}`,
    `${letter.repeat(999)}\0${letter.repeat(3000)}`,
    `${letter.repeat(1001)}\0${letter}`,
  ]);
  for (const text of texts) notes.insert(text);

  for (const [index, [, cell]] of notes.page().rows.entries()) {
    const letters = [...texts[index]];
    const what = `text ${index}, of ${letters.length} characters`;
    assert.equal(isCut(cell), letters.length > 1000, what);
    if (!isCut(cell)) assert.equal(cell, texts[index], what);
    const end = letters.length > 1000 ? "…" : "";
    assert.equal(shownCell(cell), letters.slice(0, 1000).join("") + end, what);
  }
});

test("without a rowid, a row is found by every column of its key", (context) => {
  const notes = openNotes(context, "part INTEGER, body TEXT, name TEXT, PRIMARY KEY (name, part)", {
    keyColumns: ["part", "name"],
    hasRowid: false,
  });
  notes.insert(1, "one", "a");
  notes.insert(2, "two", "a");
  notes.insert(1, "three", "b");
  const page = notes.page();

  assert.equal(page.rows.length, 3);
  for (const [index, row] of page.rows.entries()) {
    const key = rowKey(page, row)!;
    assert.deepEqual(notes.read(cellSql("notes", "body", key), key.params), [[row[1]]]);
    assert.equal(findRow(page, key), index);
  }
});
