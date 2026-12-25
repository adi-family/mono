/// <reference types="node" />
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

// @ts-expect-error This program has the types of a browser and of Node, not those of Bun.
import { Database } from "bun:sqlite";

import {
  cellInput,
  cellSql,
  cellText,
  findRow,
  isCut,
  pageSql,
  readCell,
  rowKey,
  shownCell,
  updateSql,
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
    run: (sql: string, params: unknown[] = []): number => db.run(sql, params).changes,
    page(): SqlitePage {
      const { columnNames } = db.query("SELECT * FROM notes LIMIT 0");
      const read = db.query(pageSql("notes", columnNames, { isView: false, hasRowid, keyColumns }));
      const rows = read.values(100, 0).map((row: unknown[]) => row.map(readCell));
      return { rows, columns: read.columnNames, hasRowid, keyColumns };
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
  assert.deepEqual(
    [rowid, size, ratio, gone, bytes, hi].map(({ type, text }) => `${type} ${text}`),
    ["integer 1", "integer 42", "real 1.5", "null NULL", "blob 5000", "text hello"],
  );
  // A failed comparison of the cells themselves would print megabytes.
  const lengths = [id, body, twice].map(({ text }) => text.length);
  assert.deepEqual(lengths, [1001, 1001, 1001]);
});

test("a long key is read whole only where no rowid finds its row", (context) => {
  for (const [type, key, hasRowid, length] of [
    ["TEXT", "k".repeat(5000), true, 1001],
    ["TEXT", "k".repeat(5000), false, 5000],
    // Two digits for each byte, in `X'…'`.
    ["BLOB", new Uint8Array(5000), true, 2005],
    ["BLOB", new Uint8Array(5000), false, 10_003],
  ] as const) {
    const notes = openNotes(context, `id ${type} PRIMARY KEY`, { keyColumns: ["id"], hasRowid });
    notes.insert(key);
    const [id] = notes.page().rows[0].slice(-1);
    assert.equal(id.text.length, length, `${type}, ${hasRowid ? "with" : "without"} a rowid`);
    assert.match(shownCell(id), type === "TEXT" ? /^k{1000}…$/ : /^X'0{998}…$/);
  }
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
    if (!isCut(cell)) assert.equal(cellText(cell), texts[index], what);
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
    const cells = notes.read(cellSql("notes", "body", key), key.params);
    assert.deepEqual(
      cells.map(([cell]) => readCell(cell)),
      [row[1]],
    );
    assert.equal(findRow(page, key), index);
  }
});

test("a cell is shown as what it is, and a number with every digit", (context) => {
  const notes = openNotes(context, "anything", { keyColumns: [] });
  const cells = {
    NULL: ["null", "NULL"],
    "'NULL'": ["text", "NULL"],
    "''": ["text", ""],
    "'integer:5'": ["text", "integer:5"],
    "'007'": ["text", "007"],
    "x'303037'": ["blob", "BLOB · 3 B"],
    "zeroblob(5000)": ["blob", "BLOB · 4.9 KB"],
    "9007199254740993": ["integer", "9007199254740993"],
    "-9223372036854775808": ["integer", "-9223372036854775808"],
    "0.1": ["real", "0.1"],
    "0.1 + 0.2": ["real", "0.30000000000000004"],
    "2.0": ["real", "2"],
    "1e21": ["real", "1e+21"],
    "-9e999": ["real", "-Infinity"],
  };
  for (const literal of Object.keys(cells)) notes.run(`INSERT INTO notes VALUES (${literal})`);

  const shown = notes.page().rows.map(([, cell]) => [cell.type, shownCell(cell)]);
  assert.deepEqual(shown, Object.values(cells));
});

test("a row is found by its key alone, whatever type the key has", (context) => {
  const notes = openNotes(context, "id PRIMARY KEY, body TEXT", {
    keyColumns: ["id"],
    hasRowid: false,
  });
  // Each of them is taken for another one, or for none, by a comparison that is a little less exact.
  const ids = [
    ...["5", "'5'", "x'35'", "'5.0'", "9007199254740992", "9007199254740993", "-9007199254740993"],
    ...["9223372036854775807", "-9223372036854775808", "0.3", "0.1 + 0.2", "9e999"],
    ...["'a'", "'A'", "'a' || char(0) || 'b'", "'it''s'", "'NULL'", "''", "x''"],
  ];
  for (const [n, id] of ids.entries()) notes.run(`INSERT INTO notes VALUES (${id}, 'row ${n}')`);
  const page = notes.page();

  assert.equal(page.rows.length, ids.length);
  for (const [index, row] of page.rows.entries()) {
    const { where, params } = rowKey(page, row)!;
    const found = notes.read(`SELECT body FROM notes WHERE ${where}`, params);
    assert.deepEqual(found, [[cellText(row[1])]], where);
    assert.equal(findRow(page, { where, params }), index);
  }
});

test("a field saves what was typed as the type that the cell has", (context) => {
  for (const [type, stored, typed, saved] of [
    ["INTEGER", "9007199254740993", "9007199254740995", "9007199254740995"],
    ["INTEGER", "5", "-9223372036854775808", "-9223372036854775808"],
    ["INTEGER", "9007199254740993", null, "NULL"],
    ["INTEGER", "NULL", "9007199254740993", "9007199254740993"],
    ["NUMERIC", "1.5", "9007199254740993", "9007199254740993"],
    ["REAL", "1.5", "2", "2.0"],
    ["TEXT", "'007'", "008", "'008'"],
    ["TEXT", "'9007199254740993'", "9007199254740995", "'9007199254740995'"],
    // A column without a type keeps whatever it is given.
    ["", "9007199254740993", "9007199254740995", "9007199254740995"],
    ["", "5", " -6 ", "-6"],
    ["", "1.5", "2.5e-1", "0.25"],
    ["", "5", "0x10", "'0x10'"],
    ["", "'5'", "6", "'6'"],
    ["", "'5'", "", "''"],
    ["", "'5'", null, "NULL"],
  ] as const) {
    const notes = openNotes(context, `id INTEGER PRIMARY KEY, body ${type}`, {
      keyColumns: ["id"],
    });
    notes.run(
      `INSERT INTO notes VALUES (9007199254740992, 'other'), (9007199254740993, ${stored})`,
    );
    const page = notes.page();
    const [, row] = page.rows;
    const field = { key: rowKey(page, row)!, colName: "body", cell: row[2] };
    const { sql, params } = updateSql("notes", field, typed, type)!;
    // The parameters travel as JSON.
    assert.equal(notes.run(sql, JSON.parse(JSON.stringify(params))), 1);
    assert.deepEqual(
      notes.read("SELECT quote(body) FROM notes", []),
      [["'other'"], [saved]],
      `${typed} over ${stored} in a column of the type "${type}"`,
    );
  }
});

test("a field that was not changed has nothing to save", (context) => {
  const notes = openNotes(context, "anything", { keyColumns: [] });
  const stored = ["NULL", "''", "'007'", "5", "9007199254740993", "0.1", "9e999"];
  for (const literal of stored) notes.run(`INSERT INTO notes VALUES (${literal})`);
  const page = notes.page();

  for (const [index, row] of page.rows.entries()) {
    const field = { key: rowKey(page, row)!, colName: "anything", cell: row[1] };
    const { value, isNull } = cellInput(row[1]);
    assert.equal(updateSql("notes", field, isNull ? null : value, ""), null, stored[index]);
  }
});
