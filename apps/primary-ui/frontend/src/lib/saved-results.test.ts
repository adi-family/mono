/// <reference types="node" />
import { afterEach, test } from "node:test";
import assert from "node:assert/strict";
import {
  readSaved,
  readSavedIn,
  writeSaved,
  writeSavedIn,
  type SavedFamily,
} from "./saved-results";

function memoryStorage(): Storage & { writes: string[] } {
  const items = new Map<string, string>();
  const writes: string[] = [];
  return {
    writes,
    get length() {
      return items.size;
    },
    clear: () => items.clear(),
    getItem: (key) => items.get(key) ?? null,
    key: (index) => [...items.keys()][index] ?? null,
    removeItem: (key) => {
      items.delete(key);
    },
    setItem: (key, value) => {
      writes.push(key);
      items.set(key, String(value));
    },
  };
}

const words = (payload: unknown) => {
  if (!Array.isArray(payload) || !payload.every((item) => typeof item === "string"))
    throw new Error("not a list of words");
  return payload as string[];
};

const browserGlobals = ["window", "document", "setTimeout", "clearTimeout"].map(
  (name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const,
);
afterEach(() => {
  for (const [name, original] of browserGlobals)
    if (original) Object.defineProperty(globalThis, name, original);
    else Reflect.deleteProperty(globalThis, name);
});

/** An open page for one test: its timers run and its events happen only when the test says so. */
function openPage(storage: Storage) {
  type Listener = (event: { type: string }) => void;
  const timers = new Map<number, { run: () => void; delay: number }>();
  const listeners = new Map<string, Set<Listener>>();
  const document = { visibilityState: "visible" };
  let started = 0;
  Object.assign(globalThis, {
    document,
    window: {
      localStorage: storage,
      addEventListener(type: string, listener: Listener) {
        listeners.set(type, (listeners.get(type) ?? new Set()).add(listener));
      },
    },
    setTimeout(run: () => void, delay: number) {
      timers.set(++started, { run, delay });
      return started;
    },
    clearTimeout: (id: number) => timers.delete(id),
  });
  const happens = (type: string) => listeners.get(type)?.forEach((listener) => listener({ type }));
  return {
    delays: () => [...timers.values()].map(({ delay }) => delay),
    runTimers() {
      const due = [...timers.values()];
      timers.clear();
      due.forEach(({ run }) => run());
    },
    leave: () => happens("pagehide"),
    turn(visibilityState: "visible" | "hidden") {
      document.visibilityState = visibilityState;
      happens("visibilitychange");
    },
  };
}

test("a saved result comes back through its parser with the time it was saved", () => {
  const storage = memoryStorage();
  assert.equal(readSaved("words", words, storage), undefined);
  assert.equal(writeSaved("words", ["one", "two"], storage, 1000.7), true);
  assert.deepEqual(readSaved("words", words, storage), { data: ["one", "two"], savedAt: 1000 });
  assert.deepEqual(
    readSaved("words", (payload) => words(payload).length, storage),
    { data: 2, savedAt: 1000 },
  );
});

test("a read that changed nothing writes nothing, and a change is written once", () => {
  const storage = memoryStorage();
  writeSaved("words", ["one"], storage, 1000);
  assert.equal(writeSaved("words", ["one"], storage, 2000), false);
  assert.equal(readSaved("words", words, storage)?.savedAt, 1000);
  assert.equal(writeSaved("words", ["one", "two"], storage, 3000), true);
  assert.equal(writeSaved("words", ["one", "two"], storage, 4000), false);
  assert.deepEqual(readSaved("words", words, storage), { data: ["one", "two"], savedAt: 3000 });
  assert.deepEqual(storage.writes, ["words", "words"]);
  // Another store has its own history: the same value is new to it.
  assert.equal(writeSaved("words", ["one", "two"], memoryStorage(), 5000), true);
});

test("anything the parser does not accept is an empty start, not an error", () => {
  const storage = memoryStorage();
  for (const value of [
    "",
    "{",
    "null",
    "[]",
    "7",
    "{}",
    JSON.stringify({ savedAt: "now", payload: ["one"] }),
    JSON.stringify({ savedAt: 1000 }),
    JSON.stringify({ savedAt: 1000, payload: { words: ["one"] } }),
    JSON.stringify({ savedAt: 1000, catalog: ["one"] }),
  ]) {
    storage.setItem("words", value);
    assert.equal(readSaved("words", words, storage), undefined, value);
  }
});

test("a store that refuses, or is not there, costs nothing but the saved copy", () => {
  const refusing = {
    ...memoryStorage(),
    getItem: () => {
      throw new Error("denied");
    },
    setItem: () => {
      throw new Error("quota");
    },
  } as unknown as Storage;
  assert.equal(writeSaved("words", ["one"], refusing), false);
  assert.equal(readSaved("words", words, refusing), undefined);
  assert.equal(writeSavedIn({ prefix: "w:", keep: 2 }, "a", ["one"], refusing), false);
  assert.equal(writeSaved("words", ["one"], undefined), false);
  assert.equal(readSaved("words", words, undefined), undefined);
  assert.equal(readSavedIn({ prefix: "w:", keep: 2 }, "a", words, undefined), undefined);
  const circular: Record<string, unknown> = {};
  circular.self = circular;
  assert.equal(writeSaved("words", circular, memoryStorage()), false);
  assert.equal(writeSaved("words", undefined, memoryStorage()), false);
});

test("a result too large to be worth the quota is left out, along with its older copy", () => {
  const storage = memoryStorage();
  writeSaved("words", ["small"], storage, 1000);
  assert.equal(writeSaved("words", ["x".repeat(400_001)], storage, 2000), false);
  assert.equal(storage.getItem("words"), null);
  assert.equal(
    writeSaved("words", ["small"], storage, 3000),
    true,
    "the smaller value is stored again afterwards",
  );
});

test("a family keeps its most recently saved members, counting those left by earlier visits", () => {
  const family: SavedFamily = { prefix: "thread:", keep: 3 };
  const storage = memoryStorage();
  const page = openPage(storage);
  // Left behind by an earlier page: this page has never written them.
  storage.setItem("thread:old-1", `{"savedAt":100,"payload":["old one"]}`);
  storage.setItem("thread:old-2", `{"savedAt":200,"payload":["old two"]}`);
  storage.setItem("thread:unstamped", `["no stamp"]`);
  storage.setItem("other:kept", `{"savedAt":1,"payload":["another kind"]}`);
  writeSavedIn(family, "a", ["a"], storage, 1000);
  assert.deepEqual([...Array(storage.length).keys()].map((index) => storage.key(index)).sort(), [
    "other:kept",
    "thread:a",
    "thread:old-1",
    "thread:old-2",
  ]);
  writeSavedIn(family, "b", ["b"], storage, 2000);
  assert.equal(storage.getItem("thread:old-1"), null);
  writeSavedIn(family, "c", ["c"], storage, 3000);
  writeSavedIn(family, "a", ["a", "again"], storage, 4000);
  writeSavedIn(family, "d", ["d"], storage, 5000);
  assert.deepEqual(readSavedIn(family, "a", words, storage), {
    data: ["a", "again"],
    savedAt: 4000,
  });
  assert.equal(
    readSavedIn(family, "b", words, storage),
    undefined,
    "the member saved longest ago gave way",
  );
  assert.deepEqual(readSavedIn(family, "c", words, storage)?.data, ["c"]);
  assert.deepEqual(readSavedIn(family, "d", words, storage)?.data, ["d"]);
  assert.equal(storage.getItem("other:kept") !== null, true);
  // A member that was dropped is saved again when it comes back, and is then one of the newest.
  assert.equal(writeSavedIn(family, "b", ["b"], storage, 6000), false);
  assert.deepEqual(readSavedIn(family, "b", words, storage)?.data, ["b"]);
  page.runTimers();
  assert.deepEqual(readSaved("thread:b", words, storage)?.data, ["b"]);
  assert.equal(readSavedIn(family, "c", words, storage), undefined);
  // One this page dropped without ever having saved it is still new to the page.
  assert.equal(writeSavedIn(family, "old-1", ["old one", "again"], storage, 7000), true);
});

const lists: SavedFamily = { prefix: "list:", keep: 3 };

test("more live members than a family keeps are stored once each, and then only the newest per hold", () => {
  const storage = memoryStorage();
  const page = openPage(storage);
  const ids = ["a", "b", "c", "d", "e"];
  let now = 0;
  const pollAll = (word: string) => {
    for (const id of ids) writeSavedIn(lists, id, [word], storage, (now += 1000));
  };
  for (let round = 1; round <= 30; round++) pollAll(`round ${round}`);
  assert.deepEqual(storage.writes, ["list:a", "list:b", "list:c", "list:d", "list:e"]);
  assert.deepEqual(
    ids.map((id) => readSavedIn(lists, id, words, storage)?.data[0]),
    ids.map(() => "round 30"),
    "the page reads back even a member the store has no room for",
  );

  storage.writes.length = 0;
  page.runTimers();
  assert.deepEqual(storage.writes, ["list:c", "list:d", "list:e"], "the others are not written");
  assert.equal(storage.length, 3);

  pollAll("round 30");
  page.runTimers();
  assert.equal(storage.writes.length, 3, "a poll that changed nothing still writes nothing");
});

test("a member that keeps changing is stored at once, and then only as it was when the hold ends", () => {
  const storage = memoryStorage();
  const page = openPage(storage);
  for (let change = 1; change <= 100; change++)
    writeSavedIn(lists, "a", [`change ${change}`], storage, change * 1000 + 0.7);
  assert.deepEqual(storage.writes, ["list:a"]);
  assert.equal(storage.getItem("list:a"), `{"savedAt":1000,"payload":["change 1"]}`);
  // The page reads back what it saved last, whether or not that is stored yet.
  const newest = { data: ["change 100"], savedAt: 100_000 };
  assert.deepEqual(readSavedIn(lists, "a", words, storage), newest);
  assert.deepEqual(page.delays(), [300_000], "the first held result starts the only timer");

  page.runTimers();
  assert.deepEqual(storage.writes, ["list:a", "list:a"]);
  assert.equal(storage.getItem("list:a"), `{"savedAt":100000,"payload":["change 100"]}`);
  assert.deepEqual(readSavedIn(lists, "a", words, storage), newest);
  assert.deepEqual(page.delays(), []);

  assert.equal(writeSavedIn(lists, "a", ["change 101"], storage, 101_000), false);
  assert.equal(storage.writes.length, 2, "the next change is held again");
  assert.deepEqual(page.delays(), [300_000]);
});

test("one hold covers every member that changes during it, and one that changed back costs nothing", () => {
  const threads: SavedFamily = { prefix: "thread:", keep: 3 };
  const storage = memoryStorage();
  const page = openPage(storage);
  for (const [family, id] of [
    [lists, "a"],
    [lists, "b"],
    [threads, "a"],
  ] as const) {
    writeSavedIn(family, id, ["first"], storage, 1000);
    writeSavedIn(family, id, ["second"], storage, 2000);
  }
  writeSavedIn(lists, "b", ["first"], storage, 3000);
  assert.deepEqual(page.delays(), [300_000]);
  storage.writes.length = 0;
  page.runTimers();
  assert.deepEqual(storage.writes, ["list:a", "thread:a"]);
});

test("a held result is read as a stored one would be, not as the object that was saved", () => {
  const storage = memoryStorage();
  openPage(storage);
  writeSavedIn(lists, "a", ["first"], storage, 1000);
  const second = ["second"];
  writeSavedIn(lists, "a", second, storage, 2000);
  assert.notEqual(readSavedIn(lists, "a", words, storage)?.data, second);
  writeSavedIn(lists, "a", { words: "second" }, storage, 3000);
  assert.equal(readSavedIn(lists, "a", words, storage), undefined, "its parser may refuse it");
});

test("a page that is left or hidden stores what it holds at once", () => {
  const storage = memoryStorage();
  const page = openPage(storage);
  const stored = () => readSaved("list:a", words, storage)?.data[0];
  writeSavedIn(lists, "a", ["first"], storage, 1000);
  writeSavedIn(lists, "a", ["second"], storage, 2000);
  page.leave();
  assert.equal(stored(), "second");
  assert.deepEqual(page.delays(), [], "nothing is left for the timer");
  // The page came back, as it does from the browser's back and forward cache.
  writeSavedIn(lists, "a", ["third"], storage, 3000);
  page.turn("visible");
  assert.equal(stored(), "second");
  page.turn("hidden");
  assert.equal(stored(), "third");
  assert.equal(storage.writes.length, 3);
});

test("a held result gives way to a newer one that another tab stored", () => {
  const storage = memoryStorage();
  const page = openPage(storage);
  writeSavedIn(lists, "a", ["first"], storage, 1000);
  writeSavedIn(lists, "a", ["held here"], storage, 2000);
  storage.setItem("list:a", `{"savedAt":3000,"payload":["other tab"]}`);
  const other = { data: ["other tab"], savedAt: 3000 };
  assert.deepEqual(readSavedIn(lists, "a", words, storage), other);
  page.runTimers();
  assert.deepEqual(readSaved("list:a", words, storage), other);

  writeSavedIn(lists, "a", ["newer here"], storage, 4000);
  page.runTimers();
  assert.deepEqual(readSaved("list:a", words, storage), { data: ["newer here"], savedAt: 4000 });
});

test("entries stored while the clock ran fast do not pass for the newest once it is right again", () => {
  const storage = memoryStorage();
  const page = openPage(storage);
  const fast = `{"savedAt":${Date.now() + 3_600_000},"payload":["fast clock"]}`;
  writeSavedIn(lists, "a", ["first"], storage, 1000);
  writeSavedIn(lists, "a", ["right clock"], storage, 2000);
  for (const id of ["a", "b", "c"]) storage.setItem(`list:${id}`, fast);
  page.runTimers();
  assert.deepEqual(readSaved("list:a", words, storage), { data: ["right clock"], savedAt: 2000 });
  writeSavedIn(lists, "d", ["new member"], storage, 3000);
  assert.deepEqual(readSaved("list:d", words, storage)?.data, ["new member"]);
  assert.equal(storage.length, 3);
});

test("a member is as old as its held result, which goes with the member when it is dropped", () => {
  const pair: SavedFamily = { prefix: "list:", keep: 2 };
  const storage = memoryStorage();
  const page = openPage(storage);
  writeSavedIn(pair, "a", ["a"], storage, 1000);
  writeSavedIn(pair, "b", ["b"], storage, 2000);
  writeSavedIn(pair, "a", ["a", "again"], storage, 3000);
  storage.writes.length = 0;
  writeSavedIn(pair, "c", ["c"], storage, 4000);
  assert.deepEqual(storage.writes, ["list:c"], "making room stores nothing else");
  assert.equal(readSavedIn(pair, "b", words, storage), undefined);
  assert.deepEqual(readSavedIn(pair, "a", words, storage)?.data, ["a", "again"]);
  writeSavedIn(pair, "c", ["c", "again"], storage, 5000);
  writeSavedIn(pair, "d", ["d"], storage, 6000);
  assert.equal(readSavedIn(pair, "a", words, storage), undefined);
  page.runTimers();
  assert.deepEqual([...Array(storage.length).keys()].map((index) => storage.key(index)).sort(), [
    "list:c",
    "list:d",
  ]);
  assert.deepEqual(readSaved("list:c", words, storage)?.data, ["c", "again"]);
});

test("a store that is full when the hold ends keeps its older copy and still takes the rest", () => {
  const storage = memoryStorage();
  const page = openPage(storage);
  for (const id of ["a", "b"]) {
    writeSavedIn(lists, id, ["first"], storage, 1000);
    writeSavedIn(lists, id, ["second"], storage, 2000);
  }
  const { setItem } = storage;
  storage.setItem = (key, value) => {
    if (key === "list:a") throw new Error("quota");
    setItem(key, value);
  };
  page.runTimers();
  assert.deepEqual(readSavedIn(lists, "a", words, storage), { data: ["first"], savedAt: 1000 });
  assert.deepEqual(readSavedIn(lists, "b", words, storage), { data: ["second"], savedAt: 2000 });
});

test("a store that cannot be listed drops nothing and still takes what was held", () => {
  const storage = memoryStorage();
  const page = openPage(storage);
  storage.key = () => {
    throw new Error("denied");
  };
  const ids = ["a", "b", "c", "d"];
  for (const id of ids) {
    assert.equal(writeSavedIn(lists, id, ["first"], storage, 1000), true);
    writeSavedIn(lists, id, ["second"], storage, 2000);
  }
  page.runTimers();
  assert.deepEqual(
    ids.map((id) => readSaved(`list:${id}`, words, storage)?.data[0]),
    ids.map(() => "second"),
  );
});
