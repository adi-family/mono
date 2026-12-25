/// <reference types="node" />
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  addAppToFolder,
  addItem,
  applyFreeformOrder,
  autoShortcutIconUrls,
  CANVAS_PADDING,
  canvasHeightFor,
  CELL_GAP,
  CELL_HEIGHT,
  cellToPixel,
  columnsForWidth,
  createCustomShortcut,
  createFolder,
  defaultShortcutName,
  deleteCustomShortcut,
  deleteFolder,
  folderIdFromKey,
  folderItemKey,
  gridOffsetX,
  hideAppKey,
  HOME_BG_IMAGE_KEY,
  HOME_COLUMNS_KEY,
  HOME_CUSTOM_NAMES_KEY,
  HOME_CUSTOM_SHORTCUTS_KEY,
  HOME_FOLDERS_KEY,
  HOME_HIDDEN_APPS_KEY,
  HOME_LAYOUT_KEY,
  HOME_MODE_KEY,
  HOME_ORDER_KEY,
  isFolderItemKey,
  isShortcutItemKey,
  mergeItems,
  moveAppToCell,
  normalizeShortcutUrl,
  noteSeenColumns,
  pixelToCell,
  readBackgroundImage,
  readCustomNames,
  readCustomShortcuts,
  readFreeformFolders,
  readFreeformOrder,
  readFreeformPositions,
  readHiddenApps,
  readHomeMode,
  removeAppFromFolder,
  renameFolder,
  reorderItemKeys,
  resolvePositions,
  resolveShortcutIconUrls,
  setCustomAppName,
  shiftItemsForTarget,
  shortcutIdFromKey,
  shortcutItemKey,
  unhideAppKey,
  updateCustomShortcut,
  validateBackgroundImage,
  visualItemOrder,
  writeBackgroundImage,
  writeCustomNames,
  writeCustomShortcuts,
  writeFreeformFolders,
  writeFreeformOrder,
  writeFreeformPositions,
  writeHiddenApps,
  writeHomeMode,
  type FreeformPositions,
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

/** Icons that somebody spread over a window of ten columns, the most that Home has room for. */
const spread: FreeformPositions = Object.fromEntries(
  Array.from({ length: 18 }, (_, index) => [
    `app${index}`,
    { col: (index * 3) % 10, row: Math.floor((index * 3) / 10) },
  ]),
);
const icons = Object.keys(spread);

test("moving icons in a narrow window moves nothing in a wide one", () => {
  for (let columns = 2; columns < 10; columns += 1) {
    let saved = spread;
    for (const [icon, col, row] of [
      ["app7", 1, 0],
      ["app2", 0, 4],
    ] as const) {
      const shown = resolvePositions(icons, saved, columns);
      const dropped = shiftItemsForTarget(shown, icon, col, row, columns);
      assert.notDeepEqual(dropped, shown);
      saved = moveAppToCell(shown, saved, icon, col, row, columns);
      assert.deepEqual(resolvePositions(icons, saved, columns), dropped);
      assert.deepEqual(resolvePositions(icons, saved, 10), spread);
    }
  }
});

test("a narrow window starts from the wide arrangement and then keeps its own", () => {
  const narrow = moveAppToCell(resolvePositions(icons, spread, 4), spread, "app0", 3, 9, 4);
  assert.deepEqual(resolvePositions(icons, narrow, 5), resolvePositions(icons, spread, 5));

  const both = moveAppToCell(resolvePositions(icons, narrow, 10), narrow, "app1", 4, 5, 10);
  assert.deepEqual(resolvePositions(icons, both, 10), { ...spread, app1: { col: 4, row: 5 } });
  assert.deepEqual(resolvePositions(icons, both, 4), resolvePositions(icons, narrow, 4));

  // It stays apart while none of the icons that did not fit is on the desktop.
  const near = icons.filter((icon) => spread[icon].col < 4);
  const { app0, ...rest } = resolvePositions(near, narrow, 4);
  assert.deepEqual(app0, { col: 3, row: 9 });
  const moved = moveAppToCell({ app0, ...rest }, narrow, "app0", 0, 8, 4);
  assert.deepEqual(resolvePositions(near, moved, 4), { app0: { col: 0, row: 8 }, ...rest });
  assert.deepEqual(resolvePositions(icons, moved, 10), spread);
});

test("windows with room for every icon share one arrangement", () => {
  const saved = { a: { col: 0, row: 0 }, b: { col: 3, row: 1 } };
  const moved = moveAppToCell(resolvePositions(["a", "b"], saved, 5), saved, "a", 4, 2, 5);
  assert.deepEqual(moved, { a: { col: 4, row: 2 }, b: { col: 3, row: 1 } });

  // With large text there is room for more columns than ten.
  const large = moveAppToCell(resolvePositions(icons, {}, 12), {}, "app0", 11, 4, 12);
  assert.deepEqual(Object.keys(large).sort(), [...icons].sort());

  // The widest window sets it even if another tab has moved an icon that is still shown here.
  const elsewhere = { ...spread, app1: { col: 0, row: 9 } };
  const wide = moveAppToCell(resolvePositions(icons, spread, 10), elsewhere, "app0", 1, 8, 10);
  assert.deepEqual(wide, { ...spread, app0: { col: 1, row: 8 } });
});

test("a window without an arrangement of its own follows the next wider one that has one", () => {
  const eight = moveAppToCell(resolvePositions(icons, spread, 8), spread, "app0", 3, 9, 8);
  assert.deepEqual(resolvePositions(icons, eight, 7).app0, { col: 3, row: 9 });
  assert.deepEqual(resolvePositions(icons, eight, 9), resolvePositions(icons, spread, 9));

  // Seven columns show these icons just as eight do, so what is moved there is moved in both.
  const near = ["app0", "app1", "app2"];
  const both = moveAppToCell(resolvePositions(near, eight, 7), eight, "app0", 2, 8, 7);
  assert.deepEqual(resolvePositions(near, both, 8).app0, { col: 2, row: 8 });
  assert.deepEqual(resolvePositions(icons, both, 10), spread);
});

for (const [state, wide] of [
  ["arranged", spread],
  ["in its default order", {}],
] as const) {
  // Cells for windows of four and of seven columns that are older than two of the apps.
  const four = moveAppToCell(resolvePositions(icons, wide, 4), wide, "app0", 0, 8, 4);
  const saved = moveAppToCell(resolvePositions(icons, four, 7), four, "app9", 5, 7, 7);
  const items = ["new0", ...icons, "new1"];
  const widths = [4, 7, 10];

  test(`a new item moves no icon in any arrangement, with the wide one ${state}`, () => {
    for (const columns of widths) {
      const shown = resolvePositions(items, saved, columns);
      const taken = Object.values(shown).map((cell) => cell.row * columns + cell.col);
      for (let index = 0; index < 10 * columns; index += 1) {
        if (taken.includes(index)) continue;
        const cell = { col: index % columns, row: Math.floor(index / columns) };
        const added = addItem(shown, saved, "folder:f", cell);
        for (const width of widths) {
          const all = resolvePositions(["folder:f", ...items], added, width);
          const { "folder:f": place, ...others } = all;
          assert.deepEqual(others, resolvePositions(items, saved, width));
          if (width === columns) assert.deepEqual(place, cell);
          // It stays there whatever leaves the desktop.
          assert.deepEqual(resolvePositions(["folder:f"], added, width), { "folder:f": place });
        }
      }
    }
  });

  test(`a folder made of two icons moves no other in any arrangement, with the wide one ${state}`, () => {
    const left = ["folder:f", ...items.filter((item) => item !== "app5" && item !== "app8")];
    for (const columns of widths) {
      const shown = resolvePositions(items, saved, columns);
      const merged = mergeItems(shown, saved, "folder:f", shown.app5, "app5", "app8");
      for (const width of widths) {
        const { app5, app8: _app8, ...others } = resolvePositions(items, saved, width);
        assert.deepEqual(resolvePositions(left, merged, width), { ...others, "folder:f": app5 });
      }
    }
  });
}

test("the most columns that Home was shown with are noted", () => {
  const storage = memoryStorage();
  for (const [columns, noted] of [
    [7, "7"],
    [9, "9"],
    [4, "9"],
  ] as const) {
    noteSeenColumns(columns, storage);
    assert.equal(storage.getItem(HOME_COLUMNS_KEY), noted);
  }
  storage.setItem(HOME_COLUMNS_KEY, "a lot");
  noteSeenColumns(5, storage);
  assert.equal(storage.getItem(HOME_COLUMNS_KEY), "5");
});

test("an icon that is new to a window gets a free place there and moves no other", () => {
  const withNew = [...icons, "new"];
  const saved = moveAppToCell(resolvePositions(withNew, spread, 4), spread, "new", 1, 0, 4);
  const narrow = resolvePositions(withNew, saved, 4);
  assert.deepEqual(narrow.new, { col: 1, row: 0 });
  assert.deepEqual(resolvePositions(withNew, saved, 10), { ...spread, new: { col: 1, row: 0 } });

  // Placed in the wide window, where the narrow one has another icon.
  const { web, ...others } = resolvePositions(
    ["web", ...withNew],
    { ...saved, web: { col: 1, row: 0 } },
    4,
  );
  assert.deepEqual(others, narrow);
  assert.ok(Object.values(narrow).every((cell) => cell.col !== web.col || cell.row !== web.row));
});

test("older versions still find the wide arrangement under the keys of the icons", () => {
  const storage = memoryStorage();
  storage.setItem(HOME_LAYOUT_KEY, JSON.stringify(spread));
  const old = readFreeformPositions(storage);
  assert.deepEqual(resolvePositions(icons, old, 10), spread);

  const saved = moveAppToCell(resolvePositions(icons, old, 4), old, "app7", 1, 0, 4);
  writeFreeformPositions(saved, storage);
  assert.deepEqual(readFreeformPositions(storage), saved);
  const stored = JSON.parse(storage.getItem(HOME_LAYOUT_KEY) ?? "{}");
  assert.deepEqual(Object.fromEntries(icons.map((icon) => [icon, stored[icon]])), spread);
});

test("round-trips pixel and cell coordinates with horizontal centering", () => {
  const cols = columnsForWidth(900);
  assert.ok(cols >= 4);
  const offsetX = gridOffsetX(900, cols);
  assert.ok(offsetX >= 8);
  const px = cellToPixel({ col: 2, row: 3 }, offsetX);
  assert.deepEqual(pixelToCell(px.x, px.y, cols, offsetX), { col: 2, row: 3 });

  // Exact content height: 1 row and 3 rows with no phantom trailing rows.
  assert.equal(canvasHeightFor({ a: { col: 0, row: 0 } }), CANVAS_PADDING * 2 + CELL_HEIGHT);
  assert.equal(
    canvasHeightFor({ a: { col: 0, row: 2 } }),
    CANVAS_PADDING * 2 + 3 * CELL_HEIGHT + 2 * CELL_GAP,
  );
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

test("reads, updates, resets, and persists custom app names", () => {
  const storage = memoryStorage();
  assert.deepEqual(readCustomNames(storage), {});
  storage.setItem(HOME_CUSTOM_NAMES_KEY, "{bad");
  assert.deepEqual(readCustomNames(storage), {});

  let names = setCustomAppName({}, '["","crm"]', "  Sales CRM  ", "CRM");
  assert.deepEqual(names, { '["","crm"]': "Sales CRM" });
  writeCustomNames(names, storage);
  assert.deepEqual(readCustomNames(storage), { '["","crm"]': "Sales CRM" });

  // Setting back to default or empty clears the custom name.
  names = setCustomAppName(names, '["","crm"]', "CRM", "CRM");
  assert.deepEqual(names, {});
  writeCustomNames(names, storage);
  assert.equal(storage.getItem(HOME_CUSTOM_NAMES_KEY), null);
});

test("hides, unhides, and persists hidden app keys", () => {
  const storage = memoryStorage();
  assert.deepEqual(readHiddenApps(storage), []);
  storage.setItem(HOME_HIDDEN_APPS_KEY, "not-an-array");
  assert.deepEqual(readHiddenApps(storage), []);

  let hidden = hideAppKey([], '["","app-a"]');
  hidden = hideAppKey(hidden, '["","app-a"]');
  hidden = hideAppKey(hidden, '["","app-b"]');
  assert.deepEqual(hidden, ['["","app-a"]', '["","app-b"]']);
  writeHiddenApps(hidden, storage);
  assert.deepEqual(readHiddenApps(storage), ['["","app-a"]', '["","app-b"]']);

  hidden = unhideAppKey(hidden, '["","app-a"]');
  assert.deepEqual(hidden, ['["","app-b"]']);
  hidden = unhideAppKey(hidden, '["","app-b"]');
  writeHiddenApps(hidden, storage);
  assert.equal(storage.getItem(HOME_HIDDEN_APPS_KEY), null);
});

test("validates and persists freeform background images", () => {
  const storage = memoryStorage();
  assert.equal(readBackgroundImage(storage), null);
  assert.equal(validateBackgroundImage("javascript:alert(1)"), null);
  assert.equal(validateBackgroundImage("ftp://example.com/bg.png"), null);
  assert.equal(
    validateBackgroundImage("https://example.com/wallpaper.jpg"),
    "https://example.com/wallpaper.jpg",
  );
  assert.equal(
    validateBackgroundImage("data:image/png;base64,iVBORw0KGgo="),
    "data:image/png;base64,iVBORw0KGgo=",
  );

  const rejected = writeBackgroundImage("javascript:alert(1)", storage);
  assert.equal(rejected.ok, false);
  assert.equal(storage.getItem(HOME_BG_IMAGE_KEY), null);

  const saved = writeBackgroundImage("https://example.com/bg.webp", storage);
  assert.equal(saved.ok, true);
  assert.equal(readBackgroundImage(storage), "https://example.com/bg.webp");

  const cleared = writeBackgroundImage(null, storage);
  assert.equal(cleared.ok, true);
  assert.equal(storage.getItem(HOME_BG_IMAGE_KEY), null);
});

test("persists, applies, and reorders browser-local freeform item order", () => {
  const storage = memoryStorage();
  assert.deepEqual(readFreeformOrder(storage), []);
  storage.setItem(HOME_ORDER_KEY, "not-an-array");
  assert.deepEqual(readFreeformOrder(storage), []);

  const reordered = reorderItemKeys(["a", "b", "c"], 2, 0);
  assert.deepEqual(reordered, ["c", "a", "b"]);
  writeFreeformOrder(reordered, storage);
  assert.deepEqual(readFreeformOrder(storage), ["c", "a", "b"]);

  // Newly discovered apps are appended after saved order.
  assert.deepEqual(applyFreeformOrder(["a", "b", "c", "d"], reordered), ["c", "a", "b", "d"]);

  // Visual order respects savedPositions row-major when present.
  assert.deepEqual(
    visualItemOrder(
      ["a", "b", "c"],
      [],
      { c: { col: 0, row: 0 }, b: { col: 1, row: 0 }, a: { col: 0, row: 1 } },
      4,
    ),
    ["c", "b", "a"],
  );

  writeFreeformOrder([], storage);
  assert.equal(storage.getItem(HOME_ORDER_KEY), null);
});

test("normalizes URLs, derives auto favicons, and persists custom shortcuts", () => {
  const storage = memoryStorage();
  assert.deepEqual(readCustomShortcuts(storage), []);

  assert.equal(normalizeShortcutUrl("github.com/adi-family"), "https://github.com/adi-family");
  assert.equal(normalizeShortcutUrl("my-app.adi"), "http://my-app.adi/");
  assert.equal(normalizeShortcutUrl("javascript:alert(1)"), null);
  assert.equal(defaultShortcutName("https://www.github.com/adi"), "github.com");

  const publicIcons = autoShortcutIconUrls("https://github.com/adi");
  assert.ok(publicIcons.primary?.includes("favicons"));
  assert.equal(publicIcons.fallback, "https://github.com/favicon.ico");

  const localIcons = autoShortcutIconUrls("http://my-app.adi/dashboard");
  assert.equal(localIcons.primary, "http://my-app.adi/favicon.ico");
  assert.equal(localIcons.fallback, null);

  const created = createCustomShortcut([], { url: "github.com", id: "s1" });
  assert.ok("shortcut" in created);
  assert.equal(created.shortcut.name, "github.com");
  assert.equal(created.shortcut.iconMode, "auto");
  assert.equal(isShortcutItemKey(shortcutItemKey("s1")), true);
  assert.equal(shortcutIdFromKey(shortcutItemKey("s1")), "s1");

  const saved = writeCustomShortcuts(created.shortcuts, storage);
  assert.equal(saved.ok, true);
  assert.deepEqual(readCustomShortcuts(storage), created.shortcuts);

  const updated = updateCustomShortcut(created.shortcuts, "s1", {
    url: "https://github.com/adi",
    name: "GitHub",
    iconMode: "custom",
    customIconUrl: "https://example.com/gh.png",
  });
  assert.ok("shortcuts" in updated);
  assert.deepEqual(resolveShortcutIconUrls(updated.shortcuts[0]), {
    primary: "https://example.com/gh.png",
    fallback: null,
  });

  const deleted = deleteCustomShortcut(updated.shortcuts, "s1");
  assert.deepEqual(deleted, []);
  writeCustomShortcuts(deleted, storage);
  assert.equal(storage.getItem(HOME_CUSTOM_SHORTCUTS_KEY), null);
});
