/// <reference types="node" />
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
// @ts-expect-error This program has the types of a browser and of Node, not those of Bun.
import { Database } from "bun:sqlite";
import { act, type ComponentProps } from "react";
import { createRoot } from "react-dom/client";

import { appApiBase } from "../../../lib/app-api";
import { SqliteViewer } from "../SqliteViewer";

/** As much of a DOM node as React draws the viewer with and a test clicks and types in. */
class FakeNode {
  namespaceURI = "http://www.w3.org/1999/xhtml";
  style = {};
  attributes: Record<string, string> = {};
  parentNode?: FakeNode;
  childNodes: FakeNode[] = [];
  private typed = "";
  constructor(
    readonly ownerDocument: { activeElement?: FakeNode },
    readonly tagName: string,
    readonly nodeType = 1,
    public nodeValue = "",
  ) {}
  addEventListener() {}
  get value() {
    return this.typed;
  }
  /** A browser takes the line breaks out of an input, and makes all those of a textarea alike. */
  set value(text: string) {
    this.typed = text.replace(/\r\n?|\n/g, this.tagName === "textarea" ? "\n" : "");
  }
  /** What React puts into a new textarea. */
  set defaultValue(text: string) {
    if (this.tagName === "textarea") this.textContent = text;
  }
  setAttribute(name: string, value: unknown) {
    this.attributes[name] = String(value);
  }
  removeAttribute(name: string) {
    delete this.attributes[name];
  }
  focus() {
    this.ownerDocument.activeElement = this;
  }
  appendChild(child: FakeNode) {
    this.insertBefore(child);
  }
  insertBefore(child: FakeNode, next?: FakeNode) {
    child.parentNode?.removeChild(child);
    child.parentNode = this;
    this.childNodes.splice(next ? this.childNodes.indexOf(next) : this.childNodes.length, 0, child);
  }
  removeChild(child: FakeNode) {
    this.childNodes.splice(this.childNodes.indexOf(child), 1);
    child.parentNode = undefined;
  }
  get textContent(): string {
    return this.nodeValue + this.childNodes.map((child) => child.textContent).join("");
  }
  set textContent(text: string) {
    this.childNodes = [];
    this.nodeValue = text;
  }
  findAll(matches: (node: FakeNode) => boolean): FakeNode[] {
    return this.childNodes.flatMap((child) => [
      ...(matches(child) ? [child] : []),
      ...child.findAll(matches),
    ]);
  }
  /** The props React drew the node with. It hears of clicks and typing only from a real DOM. */
  get props(): Record<string, (event: object) => void> {
    return Object.entries(this).find(([key]) => key.startsWith("__reactProps$"))![1];
  }
}

/** The endpoints that read and write a SQLite file, over a database in memory. */
class FakeStore {
  readonly db = new Database(":memory:");
  readonly asked: { url: string; sql?: string; params?: unknown[]; signal?: AbortSignal }[] = [];
  /** The length of the longest answer. */
  longest = 0;
  /** What reading a single cell is refused with. */
  refusal?: string;
  /** The most rows of an answer. Without it the machine is an older one, which never cuts. */
  mostRows?: number;
  /** How many rows the list of tables says that each has, if that is not true any more. */
  listedRows?: number;
  private held?: { reads: RegExp; until: Promise<void> };

  constructor(...statements: string[]) {
    for (const statement of statements) this.db.run(statement);
  }

  /** Keeps the answers for single cells, or for `reads`, back until the returned function is called. */
  hold(reads = /\bWHERE\b/) {
    let release!: () => void;
    this.held = { reads, until: new Promise((resolve) => (release = resolve)) };
    return () => {
      this.held = undefined;
      release();
    };
  }

  cellReads() {
    return this.asked.filter(({ url, sql }) => url.endsWith("/query") && /\bWHERE\b/.test(sql!));
  }

  writes() {
    return this.asked.filter(({ url }) => url.endsWith("/exec"));
  }

  /** The rows of a table, each value as SQLite's literal for it: in full, and with its type. */
  literals(table: string): string[][] {
    const { columnNames } = this.db.query(`SELECT * FROM ${table} LIMIT 0`);
    const literals = columnNames.map((name: string) => `quote("${name}")`);
    return this.db.query(`SELECT ${literals.join(", ")} FROM ${table}`).values();
  }

  /** The steps in which SQLite reads a page with this statement. */
  plan(sql: string): string[] {
    const steps = this.db.query(`EXPLAIN QUERY PLAN ${sql}`).values(100, 0);
    // A subquery is numbered by where it stands in the statement.
    return steps.map(([, , , step]: unknown[]) => String(step).replace(/ \d+$/, ""));
  }

  private tables() {
    const tables = this.db
      .query("SELECT name, type FROM sqlite_master WHERE type IN ('table', 'view') ORDER BY name")
      .values();
    return tables.map(([name, kind]: string[]) => ({
      name,
      kind,
      rows: this.listedRows ?? this.db.query(`SELECT count(*) FROM "${name}"`).values()[0][0],
      columns: this.db
        .query(`SELECT name, type, "notnull", pk FROM pragma_table_info(?1)`)
        .values(name)
        .map(([column, decl_type, notnull, pk]: unknown[]) => ({
          name: column,
          decl_type,
          notnull: Boolean(notnull),
          pk: Boolean(pk),
        })),
    }));
  }

  readonly fetch = async (url: string, init: RequestInit) => {
    const { sql, params = [] } = JSON.parse(String(init.body));
    this.asked.push({ url, sql, params, signal: init.signal ?? undefined });
    const readsCell = url.endsWith("/query") && /\bWHERE\b/.test(sql);
    if (url.endsWith("/query") && this.held?.reads.test(sql)) await this.held.until;
    let answer: object;
    try {
      if (readsCell && this.refusal) throw new Error(this.refusal);
      if (url.endsWith("/tables")) {
        answer = { path: "notes.db", size: 0, tables: this.tables() };
      } else if (url.endsWith("/query")) {
        const statement = this.db.query(sql);
        const rows = statement.values(...params);
        answer = {
          columns: statement.columnNames,
          rows: rows.slice(0, this.mostRows),
          truncated: this.mostRows === undefined ? undefined : rows.length > this.mostRows,
        };
      } else {
        const { changes, lastInsertRowid } = this.db.run(sql, params);
        answer = { changes, last_insert_rowid: lastInsertRowid };
      }
    } catch (error) {
      return Response.json({ ok: false, error: (error as Error).message }, { status: 400 });
    }
    // The server has no other form for a blob than base64, which looks like any text.
    const body = JSON.stringify(answer, (_key, value) =>
      value instanceof Uint8Array ? Buffer.from(value).toString("base64") : value,
    );
    this.longest = Math.max(this.longest, body.length);
    return new Response(body);
  };
}

/** Opens the viewer on a file of this machine. `show` changes what it is given. */
async function openViewer(context: TestContext, store: FakeStore) {
  const document = {
    nodeType: 9,
    activeElement: undefined as FakeNode | undefined,
    addEventListener() {},
    removeEventListener() {},
    createElement: (tag: string) => new FakeNode(document, tag),
    createElementNS: (_namespace: string, tag: string) => new FakeNode(document, tag),
    createTextNode: (text: string) => new FakeNode(document, "", 3, text),
  };
  const globals: Record<string, unknown> = {
    IS_REACT_ACT_ENVIRONMENT: true,
    document,
    window: { HTMLIFrameElement: class {}, setTimeout, clearTimeout },
    fetch: store.fetch,
  };
  const originals = Object.keys(globals).map(
    (name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const,
  );
  Object.assign(globalThis, globals);
  const cache = new QueryClient();
  const page = new FakeNode(document, "div");
  const root = createRoot(page as unknown as Element);
  context.after(async () => {
    await act(async () => root.unmount());
    cache.clear();
    store.db.close();
    for (const [name, original] of originals) {
      if (original) Object.defineProperty(globalThis, name, original);
      else Reflect.deleteProperty(globalThis, name);
    }
  });

  /** Lets go of the event loop until the page has nothing more to ask or to draw. */
  async function settle() {
    for (let quiet = 0, asked = store.asked.length; quiet < 4; quiet += 1) {
      await act(async () => new Promise((resolve) => setTimeout(resolve)));
      if (asked !== store.asked.length) quiet = 0;
      asked = store.asked.length;
    }
  }
  async function step(action: () => unknown) {
    await act(async () => void action());
    await settle();
  }
  const byTag = (tag: string, within = page) => within.findAll((node) => node.tagName === tag);
  const fields = (within: FakeNode) =>
    within.findAll(({ tagName }) => tagName === "input" || tagName === "textarea");
  const cell = (row: number, column: string) => {
    const [head, body] = [byTag("thead")[0], byTag("tbody")[0]];
    const at = byTag("th", head).findIndex(({ textContent }) => textContent.startsWith(column));
    return byTag("td", byTag("tr", body)[row])[at];
  };
  const viewer = {
    step,
    show: (props: Partial<ComponentProps<typeof SqliteViewer>> = {}) =>
      step(() =>
        root.render(
          <QueryClientProvider client={cache}>
            <SqliteViewer source={undefined} path="notes.db" mode="interactive" {...props} />
          </QueryClientProvider>,
        ),
      ),
    text: () => page.textContent,
    cell,
    click: (row: number, column: string) => step(() => cell(row, column).props.onClick({})),
    /** The ids of the rows on the page. */
    ids: () => byTag("tr", byTag("tbody")[0]).map((_, row) => Number(cell(row, "id").textContent)),
    /** Clicks the button of this name, on the page or in one of the rows. */
    press: (label: string, row?: number) => {
      const within = row === undefined ? page : byTag("tr", byTag("tbody")[0])[row];
      const button = byTag("button", within).find(
        ({ attributes, textContent }) => (attributes["aria-label"] ?? textContent) === label,
      );
      assert.ok(button, `there is a button ${label}`);
      // A browser sends no click to a disabled one.
      if (button.attributes.disabled !== undefined) return;
      return step(() => button.props.onClick({ stopPropagation() {} }));
    },
    /** What stands between the buttons that turn the page. */
    pager: () => {
      const texts = byTag("span").map(({ textContent }) => textContent);
      return texts.find((text) => /^[^/]*\d+ \/ \d+$/.test(text));
    },
    status: () => page.findAll(({ attributes }) => attributes.role === "status")[0]?.textContent,
    /** The row and the text of the open field, if there is one. */
    field: () => {
      const rows = byTag("tr", byTag("tbody")[0]);
      for (const [row, node] of rows.entries())
        for (const { value } of fields(node)) return { row, value };
    },
    /** Types a new text into the open field. */
    type: (value: string) =>
      step(() => {
        const [field] = fields(byTag("tbody")[0]);
        field.value = value;
        field.props.onChange({ target: field });
      }),
    /** Presses Enter in the open field, together with other keys if there are any. */
    enter: (keys: { metaKey?: boolean; ctrlKey?: boolean } = {}) =>
      step(() => {
        const [field] = fields(byTag("tbody")[0]);
        field.props.onKeyDown({ key: "Enter", ...keys, preventDefault() {} });
      }),
    /** Saves the open field, after its text is changed if there is a new one. */
    async save(value?: string) {
      if (value !== undefined) await viewer.type(value);
      await viewer.enter();
    },
    document,
  };
  await viewer.show();
  return viewer;
}

/** A text that is too long for the table, and differs from the others only behind what it shows. */
const long = (name: string) => `${"x".repeat(3000)}${name}`;
const shown = `${"x".repeat(1000)}…`;

/** A table with a long text in each of its rows, which have the ids 1, 2 and 3. */
const notes = () =>
  new FakeStore(
    `CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT, size INTEGER,
                         double INTEGER GENERATED ALWAYS AS (size * 2))`,
    `INSERT INTO notes VALUES (1, '${long("one")}', 1), (2, '${long("two")}', 2), (3, '${long("three")}', 3)`,
  );
const bodies = (store: FakeStore) => store.db.query("SELECT body FROM notes").values().flat();

test("the table reads and draws only the start of a long cell", async (context) => {
  const store = notes();
  const viewer = await openViewer(context, store);

  for (const row of [0, 1, 2]) {
    const [span] = viewer.cell(row, "body").findAll((node) => node.tagName === "span");
    assert.equal(span.textContent, shown);
    assert.equal(span.attributes.title, shown);
  }
  assert.equal(viewer.cell(2, "size").textContent, "3");
  assert.equal(viewer.cell(2, "double").textContent, "6", "generated columns are shown too");
  assert.ok(store.longest < 5_000, `the longest answer has ${store.longest} characters`);
});

test("a click on a cut cell reads all of it before its field opens", async (context) => {
  const store = notes();
  const viewer = await openViewer(context, store);
  const answer = store.hold();
  await viewer.click(1, "body");

  assert.deepEqual(
    store.cellReads().map(({ sql }) => sql!.split(" WHERE ")[1]),
    ["rowid = 2"],
    "the cell is read by its rowid",
  );
  assert.equal(viewer.field(), undefined, "there is no field yet");
  assert.equal(viewer.cell(1, "body").attributes["aria-busy"], "true");

  await viewer.step(answer);
  assert.deepEqual(viewer.field(), { row: 1, value: long("two") });
  await viewer.save(`${long("two")}!`);
  assert.deepEqual(bodies(store), [long("one"), `${long("two")}!`, long("three")]);
  assert.equal(viewer.field(), undefined);
});

test("a cell that the table shows whole opens at once", async (context) => {
  const store = notes();
  const viewer = await openViewer(context, store);
  await viewer.click(0, "size");

  assert.deepEqual(viewer.field(), { row: 0, value: "1" });
  assert.deepEqual(store.cellReads(), []);
});

test("a cut cell that cannot be read stays closed and says why", async (context) => {
  const store = notes();
  const viewer = await openViewer(context, store);
  store.refusal = "database is locked";
  await viewer.click(0, "body");

  assert.equal(viewer.field(), undefined);
  assert.match(viewer.text(), /database is locked/);
  assert.deepEqual(bodies(store), [long("one"), long("two"), long("three")]);

  store.refusal = undefined;
  await viewer.click(0, "body");
  assert.deepEqual(viewer.field(), { row: 0, value: long("one") });
  assert.doesNotMatch(viewer.text(), /database is locked/);

  store.db.run("DELETE FROM notes WHERE id = 3");
  await viewer.click(2, "body");
  assert.equal(viewer.field(), undefined);
  assert.match(viewer.text(), /row was not found/);
});

test("without a rowid, a cut cell is read and saved by its whole key", async (context) => {
  const key = (name: string) => `${"k".repeat(1500)}${name}`;
  const store = new FakeStore(
    "CREATE TABLE notes (id TEXT PRIMARY KEY, body TEXT) WITHOUT ROWID",
    `INSERT INTO notes VALUES ('${key("a")}', '${long("one")}'), ('${key("b")}', '${long("two")}')`,
  );
  const viewer = await openViewer(context, store);
  await viewer.click(1, "body");
  assert.deepEqual(viewer.field(), { row: 1, value: long("two") });

  await viewer.save("short");
  assert.deepEqual(bodies(store), [long("one"), "short"]);
  await viewer.press("Delete row", 0);
  assert.deepEqual(bodies(store), ["short"]);
});

test("the field opens in the row that was clicked, wherever that is by then", async (context) => {
  const store = notes();
  const viewer = await openViewer(context, store);
  const answer = store.hold();
  await viewer.click(2, "body");
  await viewer.press("Delete row", 0);
  await viewer.step(answer);

  assert.deepEqual(viewer.field(), { row: 1, value: long("three") });
  await viewer.save("new");
  assert.deepEqual(bodies(store), [long("two"), "new"]);
});

test("the field of a deleted row does not open in a new one that gets its rowid", async (context) => {
  const store = notes();
  store.db.run("CREATE TRIGGER keep BEFORE DELETE ON notes BEGIN SELECT RAISE(ABORT, 'kept'); END");
  const viewer = await openViewer(context, store);
  await viewer.click(2, "size");
  await viewer.type("33");
  await viewer.press("Delete row", 2);
  assert.match(viewer.text(), /kept/);
  assert.deepEqual(viewer.field(), { row: 2, value: "33" }, "the row is still there");

  store.db.run("DROP TRIGGER keep");
  await viewer.press("Delete row", 2);
  store.db.run("INSERT INTO notes (body, size) VALUES ('new', 4)");
  await viewer.press("Refresh tables");
  assert.deepEqual(viewer.ids(), [1, 2, 3]);
  assert.equal(viewer.field(), undefined);
});

for (const [what, query, values] of [
  [
    "is sorted",
    "SELECT id, value FROM runs ORDER BY created DESC",
    ["9007199254740993", "BLOB · 2 B", "2", "NULL"],
  ],
  [
    "computes a column",
    "SELECT id, (SELECT count(*) FROM runs AS r WHERE r.created < runs.created) AS value FROM runs",
    ["3", "1", "2", "0"],
  ],
] as const) {
  test(`a page of a view that ${what} takes no more work than the view itself`, async (context) => {
    const store = new FakeStore(
      "CREATE TABLE runs (id INTEGER PRIMARY KEY, created INTEGER, value)",
      "INSERT INTO runs VALUES (1, 30, 9007199254740993), (2, 10, 2.0), (3, 20, x'0102'), (4, 5, NULL)",
      `CREATE VIEW recent AS ${query}`,
    );
    const viewer = await openViewer(context, store);
    assert.deepEqual(
      values.map((_, row) => viewer.cell(row, "value").textContent),
      values,
    );

    const page = store.asked.find(({ sql }) => /\bOFFSET\b/.test(sql ?? ""));
    // A step at `t` only takes a row over from the view.
    const steps = store.plan(page!.sql!).filter((step) => !step.endsWith(" t"));
    assert.deepEqual(steps, store.plan("SELECT * FROM recent LIMIT ?1 OFFSET ?2"));
  });
}

/** A table with a long text in each of its rows, which have the ids 1 to 150. */
const manyNotes = () =>
  new FakeStore(
    "CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT)",
    `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 150)
     INSERT INTO notes SELECT i, '${long("")}' || i FROM n`,
  );

test("a cut cell opens no field on another page", async (context) => {
  const store = manyNotes();
  const viewer = await openViewer(context, store);
  const answer = store.hold();
  await viewer.click(4, "body");
  await viewer.press("Next page");
  await viewer.step(answer);
  assert.equal(viewer.cell(4, "id").textContent, "105");
  assert.equal(viewer.field(), undefined);

  await viewer.press("Previous page");
  assert.deepEqual(viewer.field(), { row: 4, value: long("5") });
});

test("a click on another cell gives up the read of a cut one", async (context) => {
  const store = notes();
  const viewer = await openViewer(context, store);
  const answer = store.hold();
  await viewer.click(0, "body");
  await viewer.click(1, "size");
  assert.deepEqual(viewer.field(), { row: 1, value: "2" });
  assert.equal(store.cellReads()[0].signal?.aborted, true);

  await viewer.step(answer);
  assert.deepEqual(viewer.field(), { row: 1, value: "2" });
});

test("a late answer opens no field on another machine or in a view that only reads", async (context) => {
  const store = notes();
  const viewer = await openViewer(context, store);
  // The page has the tables and the rows of both machines, and shows those of a machine at once.
  await viewer.show({ source: "studio" });
  assert.ok(store.asked.some(({ url }) => url.startsWith(appApiBase("studio"))));
  await viewer.show();

  let answer = store.hold();
  await viewer.click(0, "body");
  await viewer.show({ source: "studio" });
  await viewer.step(answer);
  assert.equal(viewer.field(), undefined);

  answer = store.hold();
  await viewer.click(0, "body");
  await viewer.show({ source: "studio", mode: "view" });
  await viewer.step(answer);
  assert.equal(viewer.field(), undefined);
});

test("the field of a cut cell takes the focus from no other field", async (context) => {
  const store = notes();
  const viewer = await openViewer(context, store);
  await viewer.click(0, "body");
  assert.equal(viewer.document.activeElement?.value, long("one"), "it takes it from nothing");

  const filter = new FakeNode(viewer.document, "input");
  const answer = store.hold();
  await viewer.click(1, "body");
  filter.focus();
  await viewer.step(answer);
  assert.deepEqual(viewer.field(), { row: 1, value: long("two") });
  assert.ok(viewer.document.activeElement === filter, "the focus stays where it went");
});

test("a blob is shown with its size, and a click on it opens no field", async (context) => {
  const store = new FakeStore(
    "CREATE TABLE files (id INTEGER PRIMARY KEY, bytes BLOB)",
    "INSERT INTO files VALUES (1, zeroblob(5000))",
  );
  const viewer = await openViewer(context, store);
  assert.equal(viewer.cell(0, "bytes").textContent, "BLOB · 4.9 KB");

  await viewer.click(0, "bytes");
  assert.equal(viewer.field(), undefined);
});

test("a cut text that has become a blob by the click opens no field and says why", async (context) => {
  const store = notes();
  const viewer = await openViewer(context, store);
  store.db.run("UPDATE notes SET body = x'0102' WHERE id = 1");
  await viewer.click(0, "body");

  assert.equal(viewer.field(), undefined);
  assert.match(viewer.text(), /binary data, which cannot be edited/);
});

test("a field that is saved as it opened writes nothing", async (context) => {
  const store = new FakeStore(
    `CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT, size INTEGER, ratio REAL, gone INTEGER,
                         anything, digits)`,
    `INSERT INTO notes VALUES (-9007199254740993, '${long("one")}', 9007199254740993, 0.1, NULL, 5, '007')`,
  );
  const before = store.literals("notes");
  const viewer = await openViewer(context, store);

  for (const [column, value] of Object.entries({
    id: "-9007199254740993",
    body: long("one"),
    size: "9007199254740993",
    ratio: "0.1",
    gone: "",
    anything: "5",
    digits: "007",
  })) {
    await viewer.click(0, column);
    assert.deepEqual(viewer.field(), { row: 0, value }, column);
    await viewer.save();
    assert.equal(viewer.field(), undefined, `the field of ${column} closes`);
  }
  assert.deepEqual(store.writes(), []);
  assert.deepEqual(store.literals("notes"), before);
});

for (const [found, options] of Object.entries({ rowid: "", key: "WITHOUT ROWID" })) {
  test(`a row whose ${found} is beyond 2^53 is the one that is saved and deleted`, async (context) => {
    // JSON.parse turns the third into the second.
    const ids = [
      "-9007199254740993",
      "9007199254740992",
      "9007199254740993",
      "9223372036854775807",
    ];
    const store = new FakeStore(
      `CREATE TABLE notes (id INTEGER PRIMARY KEY, size INTEGER) ${options}`,
      `INSERT INTO notes VALUES ${ids.map((id) => `(${id}, ${id})`).join(", ")}`,
    );
    const viewer = await openViewer(context, store);
    assert.equal(viewer.cell(2, "id").textContent, ids[2]);

    await viewer.click(2, "size");
    await viewer.save("9007199254740995");
    const saved = ids.map((id, row) => [id, row === 2 ? "9007199254740995" : id]);
    assert.deepEqual(store.literals("notes"), saved);

    await viewer.press("Delete row", 2);
    await viewer.press("Delete row", 0);
    assert.deepEqual(store.literals("notes"), [saved[1], saved[3]]);
  });
}

test("the page after a cut one starts with the first row that was left out", async (context) => {
  const store = manyNotes();
  store.mostRows = 40;
  const viewer = await openViewer(context, store);

  const pages = [
    { from: 1, to: 40, pager: "first 40 rows of page 1 / 3" },
    { from: 41, to: 80, pager: "first 40 rows of page 2 / 3" },
    { from: 81, to: 120, pager: "first 40 rows of page 3 / 4" },
    { from: 121, to: 150, pager: "4 / 4" },
  ];
  const shows = ({ from, to, pager }: (typeof pages)[number]) => {
    const ids = Array.from({ length: to - from + 1 }, (_, row) => from + row);
    assert.deepEqual(viewer.ids(), ids, pager);
    assert.equal(viewer.pager(), pager);
  };
  shows(pages[0]);
  for (const page of pages.slice(1)) {
    const answer = store.hold(/\bOFFSET\b/);
    await viewer.press("Next page");
    // Nobody knows yet that this page is cut, too.
    await viewer.press("Next page");
    await viewer.step(answer);
    shows(page);
  }
  for (const page of pages.slice(0, -1).reverse()) {
    await viewer.press("Previous page");
    shows(page);
  }
});

test("a cut page has a next one, however few rows the table is said to have", async (context) => {
  const store = manyNotes();
  store.mostRows = 40;
  store.listedRows = 12;
  const viewer = await openViewer(context, store);
  assert.equal(viewer.pager(), "first 40 rows of page 1 / 2");

  await viewer.press("Next page");
  assert.equal(viewer.ids()[0], 41);
});

test("the pages after one that cannot be read are still reached", async (context) => {
  const store = new FakeStore(
    `CREATE VIEW numbers AS
     WITH RECURSIVE n(id) AS (SELECT 1 UNION ALL SELECT id + 1 FROM n WHERE id < 250)
     SELECT id, json(iif(id = 150, '{', '1')) AS value FROM n`,
  );
  const viewer = await openViewer(context, store);
  await viewer.press("Next page");
  assert.match(viewer.text(), /malformed JSON/);

  await viewer.press("Next page");
  assert.equal(viewer.ids()[0], 201);
});

test("the SQL tab says how many rows it got, and when there were more", async (context) => {
  const store = notes();
  const viewer = await openViewer(context, store);
  await viewer.press("SQL");

  for (const [mostRows, count] of [
    [undefined, "3 rows"],
    [3, "3 rows"],
    [2, "first 2 rows"],
  ] as const) {
    store.mostRows = mostRows;
    await viewer.press("Run Query (Read-only)");
    assert.equal(viewer.status(), count);
  }
});

test("a text keeps its line breaks when somebody types in its field", async (context) => {
  const store = notes();
  const viewer = await openViewer(context, store);
  for (const [stored, typed, saved] of [
    ["one\ntwo\n\nthree", "one\ntwo!\n\nthree", "one\ntwo!\n\nthree"],
    ["one\r\ntwo\r\n", "one\ntwo\nthree\n", "one\r\ntwo\r\nthree\r\n"],
    // The table has only the start of this one, and no line break in it.
    [`${long("one")}\r\ntwo`, `${long("one")}\ntwo!`, `${long("one")}\r\ntwo!`],
    ["one\r\ntwo\nthree\r", "1\ntwo\n3\n", "1\r\ntwo\n3\r"],
  ]) {
    store.db.run("UPDATE notes SET body = ? WHERE id = 1", [stored]);
    await viewer.press("Refresh tables");
    await viewer.click(0, "body");
    await viewer.type(typed);
    await viewer.press("Save cell");
    assert.equal(bodies(store)[0], saved);
  }

  const writes = store.writes().length;
  await viewer.click(0, "body");
  await viewer.type("1\ntwo\n3\n");
  await viewer.press("Save cell");
  assert.equal(viewer.field(), undefined);
  assert.equal(store.writes().length, writes, "a text that is the same again is not written");
});

test("Enter breaks the line of a text that has several, and Cmd or Ctrl+Enter saves it", async (context) => {
  const store = notes();
  store.db.run("UPDATE notes SET body = ? WHERE id = 1", ["one\ntwo"]);
  const viewer = await openViewer(context, store);
  for (const [keys, text] of [
    [{ metaKey: true }, "one\ntwo\nthree"],
    [{ ctrlKey: true }, "one\ntwo\nthree\nfour"],
  ] as const) {
    await viewer.click(0, "body");
    await viewer.type(text);
    await viewer.enter();
    assert.deepEqual(viewer.field(), { row: 0, value: text });
    await viewer.enter(keys);
    assert.equal(viewer.field(), undefined);
    assert.equal(bodies(store)[0], text);
  }
});
