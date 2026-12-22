/**
 * Suite 16 — Knowledge Deep UX (3 journeys).
 *
 * Tests:
 *   13. Global Knowledge search speed & hit rendering
 *   14. Semantic vs Keyword search mode toggle latency
 *   15. New Knowledge Base & New Note dialog field-load audits
 */

import assert from "node:assert/strict";

export const id = "knowledge-deep";
export const title = "Knowledge Deep — Search Speed, Mode Toggle & Creation Dialogs";

export async function run(session) {
  const kbHome = '[data-region="knowledge-home"], [data-slot="knowledge-base-item"]';

  // Journey 13: Global knowledge search responsiveness
  await session.journey(
    "Knowledge Deep: Global search typing & instant results",
    { maxLoadMs: 1400, maxInteractionMs: 220, enforce: false },
    async (j) => {
      await j.goto("/knowledge", kbHome);
      if (await j.evaluate(`!!document.querySelector('[data-slot="knowledge-home-search"]')`)) {
        await j.fill('[data-slot="knowledge-home-search"]', "Speed", "Knowledge global search");
        if (!session.live) {
          await j.until(
            () =>
              j.evaluate(
                `document.querySelector('main[aria-label="Knowledge"]')?.innerText.includes('Speed is a feature') ?? false`,
              ),
            "global search surfaces matching note after debounce",
            4000,
          );
        } else {
          await j.pause(400);
        }
        if (await j.evaluate(`!!document.querySelector('main[aria-label="Knowledge"] input[type="search"]')`)) {
          await j.fill('main[aria-label="Knowledge"] input[type="search"]', "", "Clear search");
        }
      }
      await j.inspectPageQuality("Knowledge global search");
    },
  );

  // Journey 14: Semantic <-> Keyword mode toggle speed
  await session.journey(
    "Knowledge Deep: Semantic vs Keyword search mode toggle speed",
    { maxLoadMs: 1400, maxInteractionMs: 200, maxClicks: 2, enforce: false },
    async (j) => {
      await j.goto("/knowledge", kbHome);
      const toggleBtns = '[data-slot="knowledge-search-mode"] button';
      const count = await j.evaluate(`document.querySelectorAll(${JSON.stringify(toggleBtns)}).length`);
      if (count >= 2) {
        await j.click(`${toggleBtns}:nth-child(2)`, "Switch to Keyword mode");
        await j.click(`${toggleBtns}:nth-child(1)`, "Switch back to Semantic mode");
      }
      await j.inspectPageQuality("Knowledge search mode");
    },
  );

  // Journey 15: New Base & New Note dialog cognitive-load audits
  if (!session.live) {
    await session.journey(
      "Knowledge Deep: New Knowledge Base & New Note dialog field-load",
      { maxLoadMs: 1400, maxInteractionMs: 220, maxFields: 6, enforce: false },
      async (j) => {
        await j.goto("/knowledge", kbHome);
        if (await j.evaluate(`!!document.querySelector('[data-slot="knowledge-new-base-sidebar"]')`)) {
          await j.click('[data-slot="knowledge-new-base-sidebar"]', "Open New Base dialog", {
            waitFor: '[data-slot="knowledge-base-dialog"]',
          });
          await j.inspectForm('[data-slot="knowledge-base-dialog"]', {
            maxFields: 6,
            label: "New Knowledge Base dialog",
          });
          await j.press("Escape", { code: "Escape", keyCode: 27 });
          await j.pause(80);
        }

        if (await j.evaluate(`!!document.querySelector('[data-slot="knowledge-base-item"]')`)) {
          await j.click('[data-slot="knowledge-base-item"]', "Open base", {
            waitFor: '[data-slot="knowledge-new-note"], [data-slot="knowledge-note-row"]',
          });
          if (await j.evaluate(`!!document.querySelector('[data-slot="knowledge-new-note"]')`)) {
            await j.click('[data-slot="knowledge-new-note"]', "Open New Note dialog", {
              waitFor: '[data-slot="knowledge-note-dialog"]',
            });
            await j.inspectForm('[data-slot="knowledge-note-dialog"]', {
              maxFields: 5,
              label: "New Note dialog",
            });
            await j.press("Escape", { code: "Escape", keyCode: 27 });
          }
        }
        await j.inspectPageQuality("Knowledge creation dialogs");
      },
    );
  }
}
