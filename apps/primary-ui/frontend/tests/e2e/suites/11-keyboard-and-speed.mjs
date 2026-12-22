/**
 * Suite 11 — Keyboard-First Power-User Speed & Slow-Network (300ms) SWR Resilience.
 *
 * Tests two huge contributors to "the feeling of speed":
 *   1. Can a power user jump anywhere via ⌘K + typing + Enter with ZERO mouse clicks in < 200ms?
 *   2. Under a slow 300ms network, do core screens (Home, Onboarding) still paint INSTANTLY
 *      from local SWR cache on warm reload, vs highlighting screens that stall behind spinners?
 */

import assert from "node:assert/strict";
import { createPlatformFixture } from "../fixtures.mjs";

export const id = "keyboard-and-speed";
export const title = "Keyboard-First (⌘K) Speed & Slow-Network (300ms) SWR Stress";

export async function run(session, { strict = false } = {}) {
  await session.journey(
    "Keyboard Speed: Zero-mouse ⌘K navigation (Home -> Setup -> Tasks -> Home)",
    { maxLoadMs: 1200, maxInteractionMs: 220, maxClicks: 0, enforce: strict },
    async (j) => {
      await j.goto("/", 'main[aria-label="Home"]');

      // Dispatch genuine Meta+K keyboard event — 0 clicks!
      const openMs = await j.evaluate(`(async () => {
        const t0 = performance.now();
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', code: 'KeyK', metaKey: true, bubbles: true }));
        await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
        return performance.now() - t0;
      })()`);
      await j.until(
        () => j.evaluate(`!!document.querySelector('[data-slot="command-palette"] input')`),
        "⌘K opens via keyboard shortcut",
      );
      if (openMs > 200) {
        j.flag("SLOW_INTERACTION", "medium", `⌘K open took ${Math.round(openMs)}ms`, `${Math.round(openMs)}ms`);
      }

      // Type "Tasks" and press Enter — zero mouse clicks!
      await j.fill('[data-slot="command-palette"] input', "Tasks", "⌘K search Tasks");
      await j.press("Enter", { code: "Enter", keyCode: 13 });
      await j.until(
        () => j.evaluate(`location.pathname === '/tasks'`),
        "Enter in ⌘K navigates to /tasks",
      );

      // Jump straight to Setup via ⌘K from Tasks.
      await j.evaluate(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', code: 'KeyK', metaKey: true, bubbles: true }))`);
      await j.until(
        () => j.evaluate(`!!document.querySelector('[data-slot="command-palette"] input')`),
        "⌘K re-opens on /tasks",
      );
      await j.fill('[data-slot="command-palette"] input', "Setup", "⌘K search Setup");
      await j.press("Enter", { code: "Enter", keyCode: 13 });
      await j.until(
        () => j.evaluate(`location.pathname === '/setup'`),
        "Enter in ⌘K navigates to /setup",
      );

      assert.equal(j.state.metrics.clicks, 0, "entire ⌘K multi-page jump used zero mouse clicks");
    },
  );

  if (!session.live) {
    const slowFixture = createPlatformFixture({ persona: "configuredMachine", latencyMs: 300 });
    session.setFixtureHandler(slowFixture.handler);

    await session.journey(
      "Slow Network (300ms): Home & Onboarding still paint INSTANTLY on warm reload",
      { maxLoadMs: 2000, enforce: strict },
      async (j) => {
        // Warm up Home cache under 300ms latency, then verify reload is instant (0 spinner frames).
        const grid = 'main[aria-label="Home"] ul[aria-label="Applications"]';
        await j.goto("/", grid, { clearState: true });
        await j.until(
          () => j.evaluate(`document.querySelector(${JSON.stringify(grid)})?.getAttribute('aria-busy') === 'false'`),
          "Home settles under 300ms network",
        );
        const homeReload = await j.checkWarmReload(grid, { expectInstant: true });
        assert.equal(homeReload.flashedSpinner, false, "Home never flashes spinner under 300ms latency");

        // Warm up Onboarding cache under 300ms latency, then verify reload is instant!
        await j.goto("/setup", '[data-slot="onboarding-wizard"]');
        await j.pause(400);
        const onbReload = await j.checkWarmReload('[data-slot="onboarding-wizard"]', { expectInstant: true });
        assert.equal(onbReload.flashedSpinner, false, "Onboarding never flashes spinner under 300ms latency");
      },
    );
  }
}
