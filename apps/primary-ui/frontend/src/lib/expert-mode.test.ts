import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  EXPERT_MODE_STORAGE_KEY,
  isExpertMode,
  parseExpertMode,
  setExpertMode,
  subscribeExpertMode,
  toggleExpertMode,
  type ExpertModeStorage,
} from "./expert-mode";

function makeMemoryStorage(): ExpertModeStorage {
  const map = new Map<string, string>();
  return {
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => {
      map.set(key, value);
    },
    removeItem: (key) => {
      map.delete(key);
    },
  };
}

describe("expert-mode store", () => {
  it("parses stored values strictly and defaults to false", () => {
    assert.equal(parseExpertMode(null), false);
    assert.equal(parseExpertMode(undefined), false);
    assert.equal(parseExpertMode(""), false);
    assert.equal(parseExpertMode("0"), false);
    assert.equal(parseExpertMode("false"), false);
    assert.equal(parseExpertMode("yes"), false);
    assert.equal(parseExpertMode("1"), true);
    assert.equal(parseExpertMode("true"), true);
    assert.equal(parseExpertMode(" TRUE "), true);
  });

  it("persists enabled state under adi.expert-mode.v1 and removes key when disabled", () => {
    const store = makeMemoryStorage();
    assert.equal(isExpertMode(store), false);

    setExpertMode(true, store);
    assert.equal(store.getItem(EXPERT_MODE_STORAGE_KEY), "1");
    assert.equal(isExpertMode(store), true);

    setExpertMode(false, store);
    assert.equal(store.getItem(EXPERT_MODE_STORAGE_KEY), null);
    assert.equal(isExpertMode(store), false);
  });

  it("toggles between off and on and returns the new value", () => {
    const store = makeMemoryStorage();
    assert.equal(toggleExpertMode(store), true);
    assert.equal(isExpertMode(store), true);
    assert.equal(toggleExpertMode(store), false);
    assert.equal(isExpertMode(store), false);
  });

  it("fails closed when storage throws", () => {
    const broken: ExpertModeStorage = {
      getItem: () => {
        throw new Error("storage blocked");
      },
      setItem: () => {
        throw new Error("quota exceeded");
      },
      removeItem: () => {
        throw new Error("storage blocked");
      },
    };
    assert.equal(isExpertMode(broken), false);
    assert.doesNotThrow(() => setExpertMode(true, broken));
    assert.doesNotThrow(() => setExpertMode(false, broken));
  });

  it("notifies active subscribers on change and stops after unsubscribe", () => {
    const store = makeMemoryStorage();
    let notifications = 0;
    const unsubscribe = subscribeExpertMode(() => {
      notifications += 1;
    });

    setExpertMode(true, store);
    toggleExpertMode(store);
    assert.equal(notifications, 2);

    unsubscribe();
    setExpertMode(true, store);
    assert.equal(notifications, 2);
  });

  it("reacts to cross-tab storage events for the expert mode key or clear()", () => {
    const prevWindow = (globalThis as { window?: unknown }).window;
    const windowListeners = new Map<string, Set<(event: StorageEvent) => void>>();

    (globalThis as { window?: unknown }).window = {
      addEventListener(type: string, fn: (event: StorageEvent) => void) {
        let set = windowListeners.get(type);
        if (!set) {
          set = new Set();
          windowListeners.set(type, set);
        }
        set.add(fn);
      },
      removeEventListener(type: string, fn: (event: StorageEvent) => void) {
        windowListeners.get(type)?.delete(fn);
      },
    };

    try {
      let notifications = 0;
      const unsubscribe = subscribeExpertMode(() => {
        notifications += 1;
      });
      const storageHandlers = windowListeners.get("storage");
      assert.equal(storageHandlers?.size, 1);

      const dispatch = (key: string | null) => {
        for (const handler of storageHandlers ?? []) {
          handler({ key } as StorageEvent);
        }
      };

      dispatch("unrelated.key");
      assert.equal(notifications, 0);

      dispatch(EXPERT_MODE_STORAGE_KEY);
      assert.equal(notifications, 1);

      dispatch(null);
      assert.equal(notifications, 2);

      unsubscribe();
      assert.equal(windowListeners.get("storage")?.size, 0);
    } finally {
      if (prevWindow === undefined) {
        Reflect.deleteProperty(globalThis, "window");
      } else {
        (globalThis as { window?: unknown }).window = prevWindow;
      }
    }
  });
});
