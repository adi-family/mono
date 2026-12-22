/**
 * Suite 02 — Home Desktop, Global Rail & Command Palette (⌘K) Speed E2E.
 *
 * Measures the core feeling of speed across the platform shell:
 *   - Home first paint & warm-reload instant SWR paint (zero spinner/empty flash)
 *   - Floating dock 1-click jump to New Chat
 *   - Workspace expand/restore responsiveness
 *   - Command Palette (⌘K) open + filter + jump latency
 *   - Global rail route-switch responsiveness across top-level sections
 */

import assert from "node:assert/strict";

export const id = "home";
export const title = "Home, Global Navigation & ⌘K Speed";

export async function run(session, { strict = false } = {}) {
  const grid = 'main[aria-label="Home"] ul[aria-label="Applications"]';

  await session.journey(
    "Home: Instant SWR warm reload & floating dock responsiveness",
    { maxLoadMs: 1200, maxInteractionMs: 220, maxClicks: 3, enforce: strict },
    async (j) => {
      await j.goto("/", grid, { clearState: !session.live });
      await j.until(
        () => j.evaluate(`document.querySelector(${JSON.stringify(grid)})?.getAttribute('aria-busy') === 'false'`),
        "Home catalog settles",
      );

      // Warm reload: Home must paint from localStorage on frame 0 with zero loading flash.
      await j.checkWarmReload(grid, { expectInstant: true });

      // Workspace expand & restore should feel instant (< 100ms).
      await j.click('[aria-label="Expand workspace"]', "Expand workspace");
      const hidden = await j.evaluate(
        `getComputedStyle(document.querySelector('[data-slot="app-topbar"]')).display === 'none'`,
      );
      assert.equal(hidden, true, "Expand workspace hides topbar");
      await j.click('[aria-label="Restore navigation"]', "Restore workspace");

      // Floating dock: 1 click to New Chat.
      assert.equal(
        await j.evaluate(`!!document.querySelector('[data-slot="home-floating-dock"]')`),
        true,
        "Floating dock is visible on Home",
      );
      await j.click('[data-slot="home-new-chat"]', "Dock -> New chat", {
        waitFor: '[data-slot="app-chat"]',
      });

      await j.inspectPageQuality("Home -> New chat");
    },
  );

  await session.journey(
    "Command Palette (⌘K) & Global Rail switching speed",
    { maxLoadMs: 1000, maxInteractionMs: 250, enforce: false },
    async (j) => {
      await j.goto("/", grid);

      // Open Command Palette via topbar trigger (same event path as ⌘K).
      await j.click('[data-slot="topbar-command-palette"]', "Open ⌘K palette", {
        waitFor: '[data-slot="command-palette"]',
      });
      await j.fill('[data-slot="command-palette"] input', "Setup", "Search ⌘K");
      const hasSetupItem = await j.evaluate(
        `document.querySelector('[data-slot="command-palette"]')?.innerText.includes('Setup') ?? false`,
      );
      assert.equal(hasSetupItem, true, "⌘K finds Setup wizard");
      await j.press("Escape", { code: "Escape", keyCode: 27 });
      await j.until(
        () => j.evaluate(`!document.querySelector('[data-slot="command-palette"]')`),
        "⌘K closes on Escape",
      );

      // Measure rail switching latency across primary destinations.
      const stops = [
        { label: "Chats", selector: '[data-slot="app-chat"]' },
        { label: "Tasks", selector: 'main[aria-label="Tasks"]' },
        { label: "Knowledge", selector: 'main[aria-label="Knowledge"]' },
        { label: "Files", selector: '[data-slot="files-page"]' },
        { label: "Marketplace", selector: 'main[aria-label="Marketplace"]' },
        { label: "Settings", selector: 'main[aria-label="Settings"]' },
      ];
      for (const stop of stops) {
        await j.click(
          `[data-slot="global-navigation"] a[aria-label="${stop.label}"]`,
          `Rail -> ${stop.label}`,
          { waitFor: stop.selector },
        );
      }

      await j.inspectPageQuality("Global navigation tour");
    },
  );
}
