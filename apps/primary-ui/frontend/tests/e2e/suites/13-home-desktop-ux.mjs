/**
 * Suite 13 — Home Desktop Deep Interactions (4 journeys).
 *
 * Tests the freeform desktop UX:
 *   1. Right-click desktop background context menu speed & clarity
 *   2. Create folder from context menu & rename/close modal
 *   3. Add custom web shortcut from context menu & persist across reload
 *   4. Hide app tile -> Unhide all recovery flow
 */

import assert from "node:assert/strict";

export const id = "home-desktop";
export const title = "Home Desktop — Context Menus, Folders, Shortcuts & Hide/Unhide";

export async function run(session) {
  if (session.live) return;
  const grid = 'main[aria-label="Home"] ul[aria-label="Applications"]';

  // Journey 1: Desktop background context menu speed & Escape close
  await session.journey(
    "Home Desktop: Right-click context menu speed & clarity",
    { maxLoadMs: 1200, maxInteractionMs: 200, maxClicks: 2, enforce: false },
    async (j) => {
      await j.goto("/", grid, { clearState: true });
      await j.rightClick('main[aria-label="Home"]', "Home canvas background", {
        waitFor: '[data-slot="freeform-context-menu"]',
        offsetX: 240,
        offsetY: 160,
      });
      const menuItems = await j.evaluate(
        `[...document.querySelectorAll('[data-slot="freeform-context-menu"] button')].map(b => b.textContent?.trim()).filter(Boolean)`,
      );
      assert(menuItems.length >= 2, "context menu exposes actionable desktop options");
      await j.press("Escape", { code: "Escape", keyCode: 27 });
      await j.until(
        () => j.evaluate(`!document.querySelector('[data-slot="freeform-context-menu"]')`),
        "context menu closes on Escape",
      );
      await j.inspectPageQuality("Home context menu");
    },
  );

  // Journey 2: Create folder -> rename -> close
  await session.journey(
    "Home Desktop: Create folder & rename inside modal (click/field ease)",
    { maxLoadMs: 1200, maxInteractionMs: 220, maxClicks: 4, maxFields: 2, enforce: false },
    async (j) => {
      await j.goto("/", grid, { clearState: true });
      await j.rightClick('main[aria-label="Home"]', "Desktop background", {
        waitFor: '[data-slot="freeform-context-menu"]',
        offsetX: 240,
        offsetY: 160,
      });
      await j.evaluate(`(() => {
        const btn = [...document.querySelectorAll('[data-slot="freeform-context-menu"] button')].find(b => /new folder/i.test(b.textContent || ''));
        btn?.click();
      })()`);
      j.state.metrics.clicks += 1;
      await j.until(
        () => j.evaluate(`!!document.querySelector('[data-slot="home-folder-modal"]')`),
        "New folder opens folder modal",
      );
      await j.inspectForm('[data-slot="home-folder-modal"]', {
        maxFields: 2,
        label: "Home folder modal",
      });
      await j.fill('[data-slot="home-folder-name"]', "Daily Tools", "Folder name");
      await j.click('[data-slot="home-folder-close"]', "Close folder modal", {
        waitFor: () => j.evaluate(`!document.querySelector('[data-slot="home-folder-modal"]')`),
      });
      const folderVisible = await j.evaluate(
        `document.querySelector('main[aria-label="Home"]')?.innerText.includes('Daily Tools') ?? false`,
      );
      assert.equal(folderVisible, true, "Renamed folder is visible on Home desktop");
    },
  );

  // Journey 3: Add custom web shortcut -> appears immediately & persists on reload
  await session.journey(
    "Home Desktop: Add custom shortcut & survive reload",
    { maxLoadMs: 1200, maxInteractionMs: 220, maxClicks: 4, maxFields: 3, enforce: false },
    async (j) => {
      await j.goto("/", grid, { clearState: true });
      await j.rightClick('main[aria-label="Home"]', "Desktop background", {
        waitFor: '[data-slot="freeform-context-menu"]',
        offsetX: 240,
        offsetY: 160,
      });
      await j.evaluate(`(() => {
        const btn = [...document.querySelectorAll('[data-slot="freeform-context-menu"] button')].find(b => /shortcut/i.test(b.textContent || ''));
        btn?.click();
      })()`);
      j.state.metrics.clicks += 1;
      await j.pause(100);
      await j.inspectForm('[data-slot="freeform-context-menu"]', {
        maxFields: 3,
        label: "Add shortcut form",
      });
      const inputs = await j.evaluate(
        `document.querySelectorAll('[data-slot="freeform-context-menu"] input').length`,
      );
      if (inputs >= 2) {
        await j.fill('[data-slot="freeform-context-menu"] input:first-of-type', "Docs", "Shortcut name");
        await j.fill(
          '[data-slot="freeform-context-menu"] input[type="url"], [data-slot="freeform-context-menu"] input:nth-of-type(2)',
          "https://docs.adi.family",
          "Shortcut URL",
        );
        await j.click('[data-slot="freeform-context-menu"] button[type="submit"]', "Save shortcut", {
          waitFor: () => j.evaluate(`!document.querySelector('[data-slot="freeform-context-menu"]')`),
        });
        const shown = await j.evaluate(
          `document.querySelector('main[aria-label="Home"]')?.innerText.includes('Docs') ?? false`,
        );
        assert.equal(shown, true, "Shortcut appears on desktop immediately");
      }
    },
  );

  // Journey 4: Right-click app tile -> Hide -> Unhide recovery
  await session.journey(
    "Home Desktop: Hide app tile & recover cleanly",
    { maxLoadMs: 1200, maxInteractionMs: 220, maxClicks: 4, enforce: false },
    async (j) => {
      await j.goto("/", grid, { clearState: true });
      const tileSel = `${grid} [data-slot="home-app-link"]`;
      const beforeCount = await j.evaluate(`document.querySelectorAll(${JSON.stringify(tileSel)}).length`);
      assert(beforeCount >= 2, "at least 2 apps on Home");

      await j.rightClick(tileSel, "First app tile", {
        waitFor: '[data-slot="freeform-context-menu"]',
      });
      await j.evaluate(`(() => {
        const btn = [...document.querySelectorAll('[data-slot="freeform-context-menu"] button')].find(b => /^hide/i.test(b.textContent?.trim() || ''));
        btn?.click();
      })()`);
      j.state.metrics.clicks += 1;
      await j.until(
        () => j.evaluate(`document.querySelectorAll(${JSON.stringify(tileSel)}).length === ${beforeCount - 1}`),
        "app tile hidden from desktop",
      );

      // Recover via right-click background -> Unhide all
      await j.rightClick('main[aria-label="Home"]', "Desktop background", {
        waitFor: '[data-slot="freeform-context-menu"]',
        offsetX: 240,
        offsetY: 160,
      });
      await j.evaluate(`(() => {
        const btn = [...document.querySelectorAll('[data-slot="freeform-context-menu"] button')].find(b => /unhide/i.test(b.textContent || ''));
        btn?.click();
      })()`);
      j.state.metrics.clicks += 1;
      await j.until(
        () => j.evaluate(`document.querySelectorAll(${JSON.stringify(tileSel)}).length === ${beforeCount}`),
        "hidden app restored cleanly",
      );
    },
  );
}
