/**
 * Suite 20 — Routing, Legacy Redirects, Canonical URLs & 404 UX (3 journeys).
 *
 * Tests:
 *   25. Legacy /extended/* bookmarks redirect cleanly into the React shell
 *   26. Trailing slashes canonicalize cleanly without errors
 *   27. Unknown route (/this-page-does-not-exist) shows friendly 404 with 1-click escape
 */

import assert from "node:assert/strict";

export const id = "routing";
export const title = "Routing — Legacy Redirects, Canonical URLs & 404 Escape";

export async function run(session, { strict = false } = {}) {
  // Journey 25: Legacy /extended/* redirects
  await session.journey(
    "Routing: Legacy /extended/* bookmarks redirect smoothly into React shell",
    { maxLoadMs: 1400, enforce: strict },
    async (j) => {
      const redirects = [
        { from: "/extended/meta", to: "/setup", wait: '[data-slot="onboarding-wizard"]' },
        { from: "/extended/tasks", to: "/tasks", wait: 'main[aria-label="Tasks"]' },
        { from: "/extended/knowledge", to: "/knowledge", wait: 'main[aria-label="Knowledge"]' },
        { from: "/extended/settings", to: "/settings/triggers", wait: '[data-slot="settings-triggers"]' },
      ];
      for (const r of redirects) {
        await j.goto(r.from, r.wait);
        const actual = await j.evaluate(`location.pathname`);
        assert.equal(actual, r.to, `${r.from} redirects cleanly to ${r.to}`);
      }
      await j.inspectPageQuality("Legacy redirects");
    },
  );

  // Journey 26: Trailing-slash canonicalization
  await session.journey(
    "Routing: Trailing slashes canonicalize cleanly across primary routes",
    { maxLoadMs: 1400, enforce: strict },
    async (j) => {
      const paths = [
        { from: "/setup/", to: "/setup", wait: '[data-slot="onboarding-wizard"]' },
        { from: "/tasks/", to: "/tasks", wait: 'main[aria-label="Tasks"]' },
        { from: "/marketplace/", to: "/marketplace", wait: 'main[aria-label="Marketplace"]' },
        { from: "/settings/secrets/", to: "/settings/secrets", wait: 'main[aria-label="Settings"]' },
      ];
      for (const p of paths) {
        await j.goto(p.from, p.wait);
        const actual = await j.evaluate(`location.pathname`);
        assert.equal(actual, p.to, `${p.from} canonicalizes to ${p.to}`);
      }
      await j.inspectPageQuality("Canonical trailing slashes");
    },
  );

  // Journey 27: Unknown URL friendly 404 with 1-click escape
  await session.journey(
    "Routing: Unknown route renders friendly 404 with 1-click return to Home",
    { maxLoadMs: 1200, maxClicks: 1, enforce: strict },
    async (j) => {
      await j.goto("/this-page-does-not-exist", '[data-slot="not-found-page"]');
      const homeLink = '[data-slot="not-found-page"] a[href="/"]';
      assert.equal(
        await j.evaluate(`!!document.querySelector(${JSON.stringify(homeLink)})`),
        true,
        "404 page provides a 1-click link back to Home",
      );
      await j.click(homeLink, "Escape 404 -> Home", {
        waitFor: 'main[aria-label="Home"]',
      });
      await j.inspectPageQuality("404 escape");
    },
  );
}
