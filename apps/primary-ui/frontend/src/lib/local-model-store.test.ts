/// <reference types="node" />
import { test } from "node:test";
import assert from "node:assert/strict";

import { createLocalListStore, deepEqual, reconcileList } from "./local-model-store";

interface Item {
  id: string;
  title: string;
  running: boolean;
}

function memoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear() {
      map.clear();
    },
    getItem(key: string) {
      return map.get(key) ?? null;
    },
    key(index: number) {
      return [...map.keys()][index] ?? null;
    },
    removeItem(key: string) {
      map.delete(key);
    },
    setItem(key: string, value: string) {
      map.set(key, value);
    },
  };
}

const sameItem = (a: Item, b: Item) =>
  a.id === b.id && a.title === b.title && a.running === b.running;

const parseItems = (payload: unknown): Item[] =>
  Array.isArray(payload)
    ? payload.filter(
        (entry): entry is Item =>
          typeof entry === "object" &&
          entry !== null &&
          typeof (entry as Item).id === "string" &&
          typeof (entry as Item).title === "string" &&
          typeof (entry as Item).running === "boolean",
      )
    : [];

test("deepEqual compares primitives, arrays, dates, and nested plain objects", () => {
  assert.equal(deepEqual(1, 1), true);
  assert.equal(deepEqual(NaN, NaN), true);
  assert.equal(deepEqual(null, {}), false);
  assert.equal(deepEqual([1, { a: "x" }], [1, { a: "x" }]), true);
  assert.equal(deepEqual([1, { a: "x" }], [1, { a: "y" }]), false);
  assert.equal(deepEqual({ a: 1, b: 2 }, { b: 2, a: 1 }), true);
  assert.equal(deepEqual({ a: 1 }, { a: 1, b: undefined }), false);
  assert.equal(deepEqual(new Date(1000), new Date(1000)), true);
  assert.equal(deepEqual(new Date(1000), new Date(2000)), false);
});

test("reconcileList deletes removed rows, updates changed rows, and preserves exact references for unchanged rows", () => {
  const rowA: Item = { id: "a", title: "Alpha", running: false };
  const rowB: Item = { id: "b", title: "Beta", running: true };
  const rowC: Item = { id: "c", title: "Gamma", running: false };
  const initial = [rowA, rowB, rowC];

  // Identical refresh keeps the exact array reference.
  const identical = reconcileList(
    initial,
    [
      { id: "a", title: "Alpha", running: false },
      { id: "b", title: "Beta", running: true },
      { id: "c", title: "Gamma", running: false },
    ],
    (item) => item.id,
    sameItem,
  );
  assert.equal(identical, initial);

  // Refresh removes `b`, changes `c`, adds `d`, and leaves `a` untouched.
  const next = reconcileList(
    initial,
    [
      { id: "a", title: "Alpha", running: false },
      { id: "c", title: "Gamma (done)", running: false },
      { id: "d", title: "Delta", running: true },
    ],
    (item) => item.id,
    sameItem,
  );
  assert.notEqual(next, initial);
  assert.deepEqual(
    next.map((item) => item.id),
    ["a", "c", "d"],
  );
  assert.equal(next[0], rowA);
  assert.notEqual(next[1], rowC);
  assert.equal(next[1].title, "Gamma (done)");
});

test("LocalListStore persists across reloads and supports cross-source single-item patches without disturbing other rows", () => {
  const storage = memoryStorage();
  const makeStore = () =>
    createLocalListStore<Item>({
      family: { prefix: "test.model.v1:", keep: 4 },
      getKey: (item) => item.id,
      isEqual: sameItem,
      parse: parseItems,
      storage: () => storage,
    });

  // 1. Initial load from a GraphQL list endpoint.
  const store1 = makeStore();
  const initial = store1.replace("filter:starred", [
    { id: "1", title: "First", running: true },
    { id: "2", title: "Second", running: false },
  ]);
  const [firstRef, secondRef] = initial;

  // 2. Single-item update from a separate REST endpoint or local edit.
  const patched = store1.patchItem("filter:starred", "1", (item) => ({
    ...item,
    running: false,
    title: "First (updated)",
  }));
  assert.ok(patched);
  assert.equal(patched[0].title, "First (updated)");
  assert.equal(patched[0].running, false);
  // Untouched row keeps its exact reference.
  assert.equal(patched[1], secondRef);
  assert.notEqual(patched[0], firstRef);

  // 3. Simulated page reload: a fresh store reads the latest persisted state synchronously.
  const store2 = makeStore();
  const restored = store2.read("filter:starred");
  assert.ok(restored);
  assert.deepEqual(restored.data, [
    { id: "1", title: "First (updated)", running: false },
    { id: "2", title: "Second", running: false },
  ]);

  // 4. Removing an item persists and preserves remaining row references.
  const afterRemove = store2.removeItem("filter:starred", "1");
  assert.ok(afterRemove);
  assert.equal(afterRemove.length, 1);
  assert.equal(afterRemove[0], restored.data[1]);

  const store3 = makeStore();
  assert.deepEqual(store3.read("filter:starred")?.data, [
    { id: "2", title: "Second", running: false },
  ]);
});
