import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { renderToStaticMarkup } from "react-dom/server";

import { EXPERT_MODE_STORAGE_KEY, setExpertMode } from "../lib/expert-mode";
import { ExpertModeToggle } from "./ExpertModeToggle";

function withMockStorage(run: (storage: Map<string, string>) => void) {
  const prevWindow = (globalThis as { window?: unknown }).window;
  const map = new Map<string, string>();
  const storage = {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => {
      map.set(key, value);
    },
    removeItem: (key: string) => {
      map.delete(key);
    },
  };
  (globalThis as { window?: unknown }).window = { localStorage: storage };
  try {
    run(map);
  } finally {
    if (prevWindow === undefined) {
      Reflect.deleteProperty(globalThis, "window");
    } else {
      (globalThis as { window?: unknown }).window = prevWindow;
    }
  }
}

describe("ExpertModeToggle", () => {
  it("renders as an unchecked switch by default", () => {
    withMockStorage(() => {
      const html = renderToStaticMarkup(<ExpertModeToggle />);
      assert.ok(html.includes('data-slot="expert-mode-toggle"'));
      assert.ok(html.includes('role="switch"'));
      assert.ok(html.includes('aria-checked="false"'));
      assert.ok(html.includes('aria-label="Expert mode"'));
      assert.ok(html.includes('data-state="off"'));
      assert.ok(html.includes("Expert"));
    });
  });

  it("renders as a checked switch when expert mode is enabled", () => {
    withMockStorage((map) => {
      setExpertMode(true);
      assert.equal(map.get(EXPERT_MODE_STORAGE_KEY), "1");

      const html = renderToStaticMarkup(<ExpertModeToggle />);
      assert.ok(html.includes('data-slot="expert-mode-toggle"'));
      assert.ok(html.includes('aria-checked="true"'));
      assert.ok(html.includes('data-state="on"'));
    });
  });
});
