/// <reference types="node" />
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

import { act } from "react";
import { createRoot } from "react-dom/client";

import { saveLocalApps } from "../../lib/home-apps";
import {
  folderItemKey,
  noteSeenColumns,
  readCustomNames,
  readCustomShortcuts,
  readFreeformFolders,
  readFreeformPositions,
  readHiddenApps,
  resolvePositions,
  shortcutItemKey,
  writeBackgroundImage,
  writeCustomNames,
  writeCustomShortcuts,
  writeFreeformFolders,
  writeFreeformOrder,
  writeFreeformPositions,
  writeHiddenApps,
  type CustomShortcut,
} from "../../lib/home-layout";
import { useHomeLayoutActions } from "./useHomeLayoutActions";

type Layout = ReturnType<typeof useHomeLayoutActions>;

const work = { id: "work", name: "Work", appKeys: ["mail"] };
const games = { id: "games", name: "Games", appKeys: ["chess", "go", "tetris"] };
const docs: CustomShortcut = {
  id: "docs",
  name: "Docs",
  url: "https://docs.example/",
  iconMode: "auto",
  customIconUrl: null,
};

/** The parts of the layout that the browser saves, as the page has them. */
const savedParts = (layout: Layout) => ({
  savedPositions: layout.savedPositions,
  savedOrder: layout.savedOrder,
  folders: layout.folders,
  customShortcuts: layout.customShortcuts,
  customNames: layout.customNames,
  hiddenApps: layout.hiddenApps,
  backgroundImage: layout.backgroundImage,
});

/**
 * Mounts the hook as an open Home page does, in a browser with a second tab. `prepare` leaves
 * behind the layout that Home opens with. `window` and the container hold the few fields that the
 * hook and React read to run a component that draws nothing.
 */
async function openHome(context: TestContext, prepare?: (storage: Storage) => void) {
  const items = new Map<string, string>();
  const storage = {
    getItem: (key) => items.get(key) ?? null,
    setItem: (key, value) => void items.set(key, value),
    removeItem: (key) => void items.delete(key),
  } as Storage;
  const listeners = new Set<(event: StorageEvent) => void>();

  const home = {
    storage,
    /** What the page got from the hook in its last render. */
    layout: {} as Layout,
    renders: 0,
    /** How many `storage` listeners the page has on its window. */
    listening: () => listeners.size,
    /** Does something on this page, as a click does. */
    act: (action: (layout: Layout) => unknown) => act(async () => void action(home.layout)),
    /** Changes the storage in the other tab, then tells this page which keys that touched. */
    async inOtherTab(change: (storage: Storage) => unknown) {
      const changed: (string | null)[] = [];
      change({
        getItem: storage.getItem,
        setItem: (key, value) => {
          storage.setItem(key, value);
          changed.push(key);
        },
        removeItem: (key) => {
          storage.removeItem(key);
          changed.push(key);
        },
        clear: () => {
          items.clear();
          changed.push(null);
        },
      } as Storage);
      await act(async () => {
        for (const key of changed)
          for (const listener of listeners) listener({ key } as StorageEvent);
      });
    },
    leave: () => act(async () => root.unmount()),
  };

  const globals: Record<string, unknown> = {
    IS_REACT_ACT_ENVIRONMENT: true,
    window: {
      localStorage: storage,
      HTMLIFrameElement: class {},
      addEventListener: (type: string, listener: (event: StorageEvent) => void) =>
        type === "storage" && listeners.add(listener),
      removeEventListener: (type: string, listener: (event: StorageEvent) => void) =>
        type === "storage" && listeners.delete(listener),
    },
  };
  const originals = Object.keys(globals).map(
    (name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const,
  );
  Object.assign(globalThis, globals);

  function Page() {
    home.layout = useHomeLayoutActions();
    home.renders += 1;
    return null;
  }
  const root = createRoot({
    nodeType: 1,
    tagName: "DIV",
    addEventListener() {},
    ownerDocument: { nodeType: 9, addEventListener() {} },
  } as unknown as Element);
  context.after(async () => {
    await home.leave();
    for (const [name, original] of originals) {
      if (original) Object.defineProperty(globalThis, name, original);
      else Reflect.deleteProperty(globalThis, name);
    }
  });

  prepare?.(storage);
  await act(async () => root.render(<Page />));
  return home;
}

test("a layout action keeps what another tab has changed since Home was opened", async (context) => {
  const home = await openHome(context, (storage) => writeFreeformFolders([work], storage));
  const gamesCell = { [folderItemKey(games.id)]: { col: 3, row: 0 } };
  await home.inOtherTab((storage) => {
    writeFreeformFolders([work, games], storage);
    writeFreeformPositions(gamesCell, storage);
    writeCustomShortcuts([docs], storage);
    writeCustomNames({ mail: "Post" }, storage);
    writeHiddenApps(["clock"], storage);
  });

  await home.act((layout) => {
    layout.handleAddAppToFolder(work.id, "notes");
    layout.handleMoveItemToCell("mail", 1, 0, { mail: { col: 0, row: 0 } }, 8);
    layout.handleSetCustomName("notes", "Jots", "Notes");
    layout.handleToggleHidden("weather", true);
    layout.handleCreateShortcutAt(
      { col: 5, row: 0 },
      { url: "https://wiki.example/", name: "Wiki", iconMode: "auto", customIconUrl: null },
      {},
    );
  });

  assert.deepEqual(readFreeformFolders(home.storage), [
    { ...work, appKeys: ["mail", "notes"] },
    games,
  ]);
  assert.deepEqual(readCustomNames(home.storage), { mail: "Post", notes: "Jots" });
  assert.deepEqual(readHiddenApps(home.storage), ["clock", "weather"]);
  const shortcuts = readCustomShortcuts(home.storage);
  assert.deepEqual(
    shortcuts.map((shortcut) => shortcut.name),
    ["Docs", "Wiki"],
  );
  assert.deepEqual(readFreeformPositions(home.storage), {
    ...gamesCell,
    mail: { col: 1, row: 0 },
    [`shortcut:${shortcuts[1].id}`]: { col: 5, row: 0 },
  });
});

test("a custom icon added in a narrow window leaves the wide arrangement alone", async (context) => {
  const cells = { mail: { col: 0, row: 0 }, notes: { col: 9, row: 0 } };
  const home = await openHome(context, (storage) => {
    writeFreeformPositions(cells, storage);
    // The wide window was last open before Home noted how many columns it is shown with.
    noteSeenColumns(4, storage);
  });
  // Nobody has placed the clock yet.
  const shown = (columns: number, items = [...Object.keys(cells), "clock"]) => {
    const added = home.layout.customShortcuts.map((shortcut) => shortcutItemKey(shortcut.id));
    return resolvePositions([...added, ...items], home.layout.savedPositions, columns);
  };
  const wide = { ...cells, clock: { col: 1, row: 0 } };
  assert.deepEqual(shown(10), wide);
  await home.act((layout) => layout.handleMoveItemToCell("mail", 0, 5, shown(4), 4));
  const narrow = shown(4);
  const stored = readFreeformPositions(home.storage);

  // Free here only: "mail" is still there in the wide window.
  const at = { col: 0, row: 0 };
  const wiki = { url: "https://wiki.example/", name: "Wiki", customIconUrl: null };
  await home.act((layout) =>
    layout.handleCreateShortcutAt(at, { ...wiki, iconMode: "auto" }, shown(4)),
  );
  const [{ id }] = home.layout.customShortcuts;
  assert.deepEqual(shown(4), { ...narrow, [shortcutItemKey(id)]: at });
  const place = { [shortcutItemKey(id)]: { col: 2, row: 0 } };
  assert.deepEqual(shown(10), { ...wide, ...place });
  assert.deepEqual(shown(10, ["notes"]), { notes: cells.notes, ...place });

  await home.act((layout) => layout.handleDeleteShortcut(id));
  assert.deepEqual(readFreeformPositions(home.storage), stored);
  await home.act((layout) => layout.resetLayout());
  assert.deepEqual(readFreeformPositions(home.storage), {});
});

test("an open Home page shows the layout that another tab stores", async (context) => {
  const home = await openHome(context);
  const empty = savedParts(home.layout);
  const cells = { mail: { col: 2, row: 1 } };
  const sea = "https://images.example/sea.jpg";
  const changes: [write: (storage: Storage) => unknown, shown: Partial<typeof empty>][] = [
    [(storage) => writeFreeformPositions(cells, storage), { savedPositions: cells }],
    [(storage) => writeFreeformOrder(["mail"], storage), { savedOrder: ["mail"] }],
    [(storage) => writeFreeformFolders([games], storage), { folders: [games] }],
    [(storage) => writeCustomShortcuts([docs], storage), { customShortcuts: [docs] }],
    [(storage) => writeCustomNames({ mail: "Post" }, storage), { customNames: { mail: "Post" } }],
    [(storage) => writeHiddenApps(["mail"], storage), { hiddenApps: ["mail"] }],
    [(storage) => writeBackgroundImage(sea, storage), { backgroundImage: sea }],
  ];
  for (const [write, shown] of changes) {
    await home.inOtherTab(write);
    assert.deepEqual(savedParts(home.layout), { ...empty, ...shown });
    await home.inOtherTab((storage) => storage.clear());
    assert.deepEqual(savedParts(home.layout), empty);
  }
});

test("Home stops showing hidden apps when another tab unhides the last one", async (context) => {
  const home = await openHome(context, (storage) => writeHiddenApps(["mail", "notes"], storage));
  await home.act((layout) => layout.setShowHidden(true));

  await home.inOtherTab((storage) => writeHiddenApps(["notes"], storage));
  assert.equal(home.layout.showHidden, true);

  await home.inOtherTab((storage) => writeHiddenApps([], storage));
  assert.equal(home.layout.showHidden, false);
});

test("Home does not render again when another tab saves the list of apps", async (context) => {
  const home = await openHome(context);
  const { renders } = home;
  await home.inOtherTab((storage) => saveLocalApps({ dashboards: [] }, storage, 0));
  assert.equal(home.renders, renders);
});

test("Home follows other tabs only while it is open", async (context) => {
  const home = await openHome(context);
  assert.equal(home.listening(), 1);
  await home.leave();
  assert.equal(home.listening(), 0);
});
