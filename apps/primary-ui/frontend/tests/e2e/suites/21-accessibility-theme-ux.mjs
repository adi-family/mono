/**
 * Suite 21 — Theme Speed, Accessibility Landmarks & Viewport Matrix (3 journeys).
 *
 * Tests:
 *   28. Light <-> Dark theme toggle speed via ⌘K (instant DOM token swap, zero flicker)
 *   29. Accessibility landmarks: skip-to-content link, <main>, and <h1> across core routes
 *   30. Viewport Matrix: Tablet (768×1024) & Wide Desktop (1680×1050) overflow & layout sanity
 */

import assert from "node:assert/strict";

export const id = "a11y-theme-viewports";
export const title = "Theme Speed, Accessibility Landmarks & Tablet/Wide Viewport Matrix";

export async function run(session, { strict = false } = {}) {
  // Journey 28: Light <-> Dark theme toggle speed
  await session.journey(
    "Theme: Light <-> Dark toggle via ⌘K applies instantly across shell",
    { maxLoadMs: 1200, maxInteractionMs: 220, enforce: strict },
    async (j) => {
      await j.goto("/", 'main[aria-label="Home"]');
      const beforeDark = await j.evaluate(`document.documentElement.classList.contains('dark')`);

      // Trigger theme switch via ⌘K command palette.
      await j.evaluate(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', code: 'KeyK', metaKey: true, bubbles: true }))`);
      await j.until(
        () => j.evaluate(`!!document.querySelector('[data-slot="command-palette"] input')`),
        "⌘K opens for theme switch",
      );
      await j.fill(
        '[data-slot="command-palette"] input',
        beforeDark ? "Light theme" : "Dark theme",
        "Search theme command",
      );
      const t0 = performance.now();
      await j.press("Enter", { code: "Enter", keyCode: 13 });
      await j.until(
        () => j.evaluate(`document.documentElement.classList.contains('dark') !== ${beforeDark}`),
        "theme class flips immediately",
      );
      const elapsed = performance.now() - t0;
      if (elapsed > j.state.metrics.maxInteractionMs) j.state.metrics.maxInteractionMs = elapsed;
      if (elapsed > 250) {
        j.flag("SLOW_INTERACTION", "medium", `Theme toggle took ${Math.round(elapsed)}ms`, `${Math.round(elapsed)}ms`);
      }

      // Navigate to Onboarding and confirm theme persists cleanly.
      await j.goto("/setup", '[data-slot="onboarding-wizard"]');
      const persisted = await j.evaluate(`document.documentElement.classList.contains('dark') !== ${beforeDark}`);
      assert.equal(persisted, true, "chosen theme persists across routes");
      await j.inspectPageQuality("Theme toggle");
    },
  );

  // Journey 29: Accessibility landmarks & heading structure across core pages
  await session.journey(
    "Accessibility: Skip link, <main> landmark & <h1> heading across core pages",
    { maxLoadMs: 1400, enforce: strict },
    async (j) => {
      const routes = [
        { path: "/", wait: 'main[aria-label="Home"]' },
        { path: "/setup", wait: '[data-slot="onboarding-wizard"]' },
        { path: "/tasks", wait: 'main[aria-label="Tasks"]' },
        { path: "/knowledge", wait: 'main[aria-label="Knowledge"]' },
        { path: "/marketplace", wait: 'main[aria-label="Marketplace"]' },
        { path: "/settings/triggers", wait: 'main[aria-label="Settings"]' },
      ];
      for (const r of routes) {
        await j.goto(r.path, r.wait);
        const a11y = await j.evaluate(`({
          hasSkip: !!document.querySelector('a[href="#page-content"]'),
          mainCount: document.querySelectorAll('main').length,
          h1Count: document.querySelectorAll('h1').length,
          hasTitle: document.title.trim().length > 0,
        })`);
        assert.equal(a11y.hasSkip, true, `${r.path}: has Skip to content link`);
        assert.equal(a11y.mainCount, 1, `${r.path}: has exactly one <main> landmark`);
        assert(a11y.h1Count >= 1, `${r.path}: has visible <h1> heading`);
        assert.equal(a11y.hasTitle, true, `${r.path}: sets document.title`);
      }
      await j.inspectPageQuality("Accessibility landmarks");
    },
  );

  // Journey 30: Tablet (768×1024) & Wide Desktop (1680×1050) viewport matrix
  await session.journey(
    "Viewport Matrix: Tablet (768px) & Wide Desktop (1680px) zero-overflow check",
    { maxLoadMs: 1400, enforce: false },
    async (j) => {
      const viewports = [
        { label: "Tablet 768x1024", width: 768, height: 1024 },
        { label: "Wide 1680x1050", width: 1680, height: 1050 },
      ];
      const pages = [
        { path: "/setup", wait: '[data-slot="onboarding-wizard"]' },
        { path: "/", wait: 'main[aria-label="Home"]' },
        { path: "/tasks", wait: 'main[aria-label="Tasks"]' },
        { path: "/settings/agents", wait: 'main[aria-label="Settings"]' },
      ];
      for (const vp of viewports) {
        await j.setViewport(vp.width, vp.height, false);
        for (const p of pages) {
          await j.goto(p.path, p.wait);
          await j.inspectPageQuality(`${vp.label} ${p.path}`);
        }
      }
    },
  );
}
