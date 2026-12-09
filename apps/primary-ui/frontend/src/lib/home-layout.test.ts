/// <reference types="node" />
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  addAppToFolder,
  cellToPixel,
  columnsForWidth,
  createFolder,
  deleteFolder,
  folderIdFromKey,
  folderItemKey,
  HOME_FOLDERS_KEY,
  HOME_LAYOUT_KEY,
  HOME_MODE_KEY,
  isFolderItemKey,
  moveAppToCell,
  pixelToCell,
  readFreeformFolders,
  readFreeformPositions,
  readHomeMode,
  removeAppFromFolder,
  renameFolder,
  resolvePositions,
  shiftItemsForTarget,
  writeFreeformFolders,
  writeFreeformPositions,
  writeHomeMode,
} from "./home-layout";

function memoryStorage(): Storage {
  const data = new Map<string, string>();
  return {
    get length() {
      return data.size;
    },
    clear() {
      data.clear();
    },
    getItem(key) {
      return data.get(key) ?? null;
    },
    key(index) {
      return [...data.keys()][index] ?? null;
    },
    removeItem(key) {
      data.delete(key);
    },
    setItem(key, value) {
      data.set(key, String(value));
    },
  };
}

test("defaults to freeform mode and persists mode changes", () => {
  const storage = memoryStorage();
  assert.equal(readHomeMode(storage), "freeform");
  writeHomeMode("strict", storage);
  assert.equal(storage.getItem(HOME_MODE_KEY), "strict");
  assert.equal(readHomeMode(storage), "strict");
  writeHomeMode("freeform", storage);
  assert.equal(readHomeMode(storage), "freeform");
});

test("reads and writes freeform positions safely", () => {
  const storage = memoryStorage();
  assert.deepEqual(readFreeformPositions(storage), {});
  storage.setItem(HOME_LAYOUT_KEY, "{bad json");
  assert.deepEqual(readFreeformPositions(storage), {});

  writeFreeformPositions({ a: { col: 3, row: 1 } }, storage);
  assert.deepEqual(readFreeformPositions(storage), { a: { col: 3, row: 1 } });

  writeFreeformPositions({}, storage);
  assert.equal(storage.getItem(HOME_LAYOUT_KEY), null);
});

test("places unplaced apps sequentially and preserves custom cells", () => {
  const resolved = resolvePositions(["a", "b", "c"], { b: { col: 4, row: 2 } }, 6);
  assert.deepEqual(resolved, {
    b: { col: 4, row: 2 },
    a: { col: 0, row: 0 },
    c: { col: 1, row: 0 },
  });
});

test("clamps saved columns when viewport narrows without overlapping", () => {
  const resolved = resolvePositions(
    ["a", "b"],
    { a: { col: 7, row: 0 }, b: { col: 8, row: 0 } },
    3,
  );
  assert.deepEqual(resolved.a, { col: 2, row: 0 });
  assert.notDeepEqual(resolved.b, resolved.a);
  assert.ok(resolved.b.col < 3);
});

test("moves an app to an empty cell or swaps with an occupied cell", () => {
  const resolved = resolvePositions(["a", "b", "c"], {}, 4);
  const movedEmpty = moveAppToCell(resolved, {}, "a", 3, 2, 4);
  assert.deepEqual(movedEmpty.a, { col: 3, row: 2 });
  assert.deepEqual(movedEmpty.b, { col: 1, row: 0 });

  const swapped = moveAppToCell(resolved, {}, "a", 1, 0, 4);
  assert.deepEqual(swapped.a, { col: 1, row: 0 });
  assert.deepEqual(swapped.b, { col: 0, row: 0 });

  // iOS-style cascading shift: dragging a (0) to c (2) shifts b->0 and c->1.
  const cascaded = shiftItemsForTarget(resolved, "a", 2, 0, 4);
  assert.deepEqual(cascaded, {
    a: { col: 2, row: 0 },
    b: { col: 0, row: 0 },
    c: { col: 1, row: 0 },
  });

  // Dragging backward: dragging c (2) to a (0) shifts a->1 and b->2.
  const backward = shiftItemsForTarget(resolved, "c", 0, 0, 4);
  assert.deepEqual(backward, {
    c: { col: 0, row: 0 },
    a: { col: 1, row: 0 },
    b: { col: 2, row: 0 },
  });
});

test("round-trips pixel and cell coordinates", () => {
  const cols = columnsForWidth(900);
  assert.ok(cols >= 4);
  const px = cellToPixel({ col: 2, row: 3 });
  assert.deepEqual(pixelToCell(px.x, px.y, cols), { col: 2, row: 3 });
});

test("creates, renames, populates, removes from, and deletes folders with persistence", () => {
  const storage = memoryStorage();
  assert.deepEqual(readFreeformFolders(storage), []);

  const created = createFolder([], "Work", "f1");
  assert.equal(created.folder.id, "f1");
  assert.equal(created.folder.name, "Work");
  assert.equal(isFolderItemKey(folderItemKey("f1")), true);
  assert.equal(folderIdFromKey(folderItemKey("f1")), "f1");

  let folders = addAppToFolder(created.folders, "f1", '["","app-1"]');
  folders = addAppToFolder(folders, "f1", '["","app-2"]');
  folders = renameFolder(folders, "f1", "Dev Tools");
  assert.deepEqual(folders, [
    { id: "f1", name: "Dev Tools", appKeys: ['["","app-1"]', '["","app-2"]'] },
  ]);

  writeFreeformFolders(folders, storage);
  assert.deepEqual(readFreeformFolders(storage), folders);

  folders = removeAppFromFolder(folders, "f1", '["","app-1"]');
  assert.deepEqual(folders[0].appKeys, ['["","app-2"]']);

  folders = deleteFolder(folders, "f1");
  assert.deepEqual(folders, []);
  writeFreeformFolders(folders, storage);
  assert.equal(storage.getItem(HOME_FOLDERS_KEY), null);
});
