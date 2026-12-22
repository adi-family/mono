/**
 * Suite 18 — Marketplace Deep UX (3 journeys).
 *
 * Tests:
 *   19. Live catalog search filtering speed & empty-query recovery
 *   20. Direct reload on package detail (/marketplace/adi/daily-brief)
 *   21. Install destination dialog smart prefill & cancel without side effects
 */

import assert from "node:assert/strict";

export const id = "marketplace-deep";
export const title = "Marketplace Deep — Search Speed, Direct Reload & Safe Install Cancel";

export async function run(session) {
  // Journey 19: Catalog search & clear responsiveness
  await session.journey(
    "Marketplace Deep: Live search filtering speed & empty-match recovery",
    { maxLoadMs: 1400, maxInteractionMs: 200, maxClicks: 2, enforce: false },
    async (j) => {
      await j.goto("/marketplace", '[data-slot="marketplace-package-link"]');
      const searchSel = 'input[aria-label="Search marketplace"]';
      if (await j.evaluate(`!!document.querySelector(${JSON.stringify(searchSel)})`)) {
        const before = await j.evaluate(
          `document.querySelectorAll('[data-slot="marketplace-package-link"]').length`,
        );
        await j.fill(searchSel, "zzzz-no-match-999", "Search nonexistent package");
        await j.pause(100);
        const after = await j.evaluate(
          `document.querySelectorAll('[data-slot="marketplace-package-link"]').length`,
        );
        assert.equal(after, 0, "search filters down to 0 matches");
        if (await j.evaluate(`!!document.querySelector('button[aria-label="Clear search"]')`)) {
          await j.click('button[aria-label="Clear search"]', "Clear marketplace search");
          await j.until(
            () =>
              j.evaluate(
                `document.querySelectorAll('[data-slot="marketplace-package-link"]').length === ${before}`,
              ),
            "clearing search restores full catalog",
          );
        }
      }
      await j.inspectPageQuality("Marketplace search");
    },
  );

  // Journey 20: Direct reload on package detail preserves React shell
  if (!session.live) {
    await session.journey(
      "Marketplace Deep: Direct reload on package detail preserves shell & title",
      { maxLoadMs: 1400, enforce: false },
      async (j) => {
        await j.goto("/marketplace/adi/daily-brief", '[data-slot="marketplace-package"]');
        const hasTitle = await j.evaluate(
          `document.querySelector('[data-slot="marketplace-package"]')?.innerText.includes('Daily Brief') ?? false`,
        );
        assert.equal(hasTitle, true, "package detail renders Daily Brief");
        assert.equal(
          await j.evaluate(`!!document.querySelector('[data-slot="global-navigation"]')`),
          true,
          "keeps React app shell",
        );
        await j.inspectPageQuality("Marketplace direct reload");
      },
    );

    // Journey 21: Install dialog smart prefill & cancel without side effects
    await session.journey(
      "Marketplace Deep: Install dialog prefills project name & cancels cleanly",
      { maxLoadMs: 1400, maxInteractionMs: 220, maxClicks: 3, maxFields: 4, enforce: false },
      async (j) => {
        await j.goto("/marketplace/adi/git-sentinel", '[data-slot="marketplace-install"]');
        await j.click('[data-slot="marketplace-install"]', "Open Install dialog", {
          waitFor: '[data-slot="marketplace-install-form"]',
        });
        const prefill = await j.evaluate(
          `document.querySelector('[data-slot="marketplace-install-form"] input[aria-label="Project name"]')?.value ?? ''`,
        );
        assert.equal(prefill, "git-sentinel", "install dialog prefills project name automatically");
        await j.click('[data-slot="marketplace-install-form"] button[type="button"]', "Cancel install", {
          waitFor: () => j.evaluate(`!document.querySelector('[data-slot="marketplace-install-form"]')`),
        });
        await j.inspectPageQuality("Marketplace install cancel");
      },
    );
  }
}
