/**
 * Suite 08 — Apps Overview, Analytics, Live Graph & Event Log UX E2E.
 *
 * Covers the secondary top-level platform surfaces for perceived speed, tab responsiveness,
 * form complexity, warm-reload SWR behavior, and zero-error rendering.
 */

import assert from "node:assert/strict";

export const id = "apps-analytics-graph";
export const title = "Apps, Analytics, Live Graph & Event Log — Speed & Clarity";

export async function run(session) {
  await session.journey(
    "Apps: Overview paint, Create App dialog friction & detail page",
    { maxLoadMs: 1400, maxInteractionMs: 250, maxFields: 5, enforce: false },
    async (j) => {
      await j.goto("/apps", '[data-slot="apps-overview"]');
      await j.inspectPageQuality("Apps overview");

      // Open Create App dialog if offered, inspect its field load, then close.
      const hasCreateBtn = await j.evaluate(`(() => {
        const btn = [...document.querySelectorAll('main button')].find((b) => /new app|create app/i.test(b.textContent || ''));
        return !!btn;
      })()`);
      if (hasCreateBtn) {
        await j.evaluate(`(() => {
          const btn = [...document.querySelectorAll('main button')].find((b) => /new app|create app/i.test(b.textContent || ''));
          btn?.click();
        })()`);
        j.state.metrics.clicks += 1;
        await j.pause(150);
        const dialogOpen = await j.evaluate(`!!document.querySelector('[data-slot="create-app-dialog"]')`);
        if (dialogOpen) {
          await j.inspectForm('[data-slot="create-app-dialog"]', {
            maxFields: 5,
            label: "Create App dialog",
          });
          await j.press("Escape", { code: "Escape", keyCode: 27 });
        }
      }

      if (!session.live) {
        await j.goto("/apps/design-system", '[data-slot="app-context-page"]');
        await j.inspectPageQuality("App context detail");
      }
    },
  );

  await session.journey(
    "Analytics: Overview paint, Timeline tab switch & warm reload",
    { maxLoadMs: 1500, maxInteractionMs: 250, enforce: false },
    async (j) => {
      await j.goto("/analytics", "main");
      await j.until(
        () => j.evaluate(`!document.querySelector('main .animate-spin')`),
        "Analytics finishes initial load",
      );

      // Switch to Timeline tab if present and measure click latency.
      const hasTimelineTab = await j.evaluate(`(() => {
        const tab = [...document.querySelectorAll('main button, main [role="tab"]')].find((el) => /timeline|week/i.test(el.textContent || ''));
        return !!tab;
      })()`);
      if (hasTimelineTab) {
        const t0 = performance.now();
        await j.evaluate(`(() => {
          const tab = [...document.querySelectorAll('main button, main [role="tab"]')].find((el) => /timeline|week/i.test(el.textContent || ''));
          tab?.click();
        })()`);
        await j.pause(80);
        const elapsed = performance.now() - t0;
        j.state.metrics.clicks += 1;
        if (elapsed > j.state.metrics.maxInteractionMs) j.state.metrics.maxInteractionMs = elapsed;
      }

      await j.checkWarmReload("main", { expectInstant: true });
      await j.inspectPageQuality("Analytics");
    },
  );

  await session.journey(
    "Live Graph: Stage render speed & interactive controls",
    { maxLoadMs: 1500, maxInteractionMs: 250, enforce: false },
    async (j) => {
      await j.goto("/live-graph", '[data-slot="live-graph-stage"], main');
      await j.until(
        () => j.evaluate(`!document.querySelector('main .animate-spin')`),
        "Live Graph settles",
      );
      await j.inspectPageQuality("Live Graph");
    },
  );

  await session.journey(
    "Event Log: Render speed, level filters & search responsiveness",
    { maxLoadMs: 1400, maxInteractionMs: 220, enforce: false },
    async (j) => {
      await j.goto("/events", '[data-slot="event-log"]');
      // Click "Errors" then "All" filter pills if visible.
      const hasErrorsPill = await j.evaluate(`(() => {
        return !![...document.querySelectorAll('[data-slot="event-log"] button')].find((b) => b.textContent?.trim() === 'Errors');
      })()`);
      if (hasErrorsPill) {
        await j.evaluate(`(() => {
          [...document.querySelectorAll('[data-slot="event-log"] button')].find((b) => b.textContent?.trim() === 'Errors')?.click();
        })()`);
        j.state.metrics.clicks += 1;
        await j.pause(60);
        await j.evaluate(`(() => {
          [...document.querySelectorAll('[data-slot="event-log"] button')].find((b) => b.textContent?.trim() === 'All')?.click();
        })()`);
        j.state.metrics.clicks += 1;
      }
      assert.equal(await j.evaluate(`!!document.querySelector('[data-slot="event-log"]')`), true);
      await j.inspectPageQuality("Event Log");
    },
  );
}
