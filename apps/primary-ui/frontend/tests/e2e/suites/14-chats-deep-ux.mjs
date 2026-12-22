/**
 * Suite 14 — Chats Deep UX & Custom Chat Rooms (4 journeys).
 *
 * Tests:
 *   5. Sidebar filter/group controls responsiveness
 *   6. Search conversations filtering speed & clear
 *   7. Open existing transcript (/chats/r-demo-1) & render messages cleanly
 *   8. Custom chat rooms (/chats/custom) load speed, clarity & zero overflow
 */

import assert from "node:assert/strict";

export const id = "chats-deep";
export const title = "Chats Deep — Sidebar Search, Filters, Transcripts & Custom Rooms";

export async function run(session) {
  // Journey 5: Sidebar filter menu speed
  await session.journey(
    "Chats Deep: Sidebar filter & grouping menu responsiveness",
    { maxLoadMs: 1400, maxInteractionMs: 220, maxClicks: 4, enforce: false },
    async (j) => {
      await j.goto("/chats?agent=adi-agent", '[data-slot="app-chat-sidebar"]');
      const hasFilterBtn = await j.evaluate(
        `!!document.querySelector('button[aria-label="Filter conversations"]')`,
      );
      if (hasFilterBtn) {
        await j.click('button[aria-label="Filter conversations"]', "Open conversation filters");
        await j.pause(80);
        await j.press("Escape", { code: "Escape", keyCode: 27 });
      }
      await j.inspectPageQuality("Chats sidebar filters");
    },
  );

  // Journey 6: Search conversations latency & instant reset
  await session.journey(
    "Chats Deep: Sidebar conversation search speed & instant reset",
    { maxLoadMs: 1400, maxInteractionMs: 220, enforce: false },
    async (j) => {
      await j.goto("/chats?agent=adi-agent", '[data-slot="app-chat-sidebar"]');
      const searchBtn = 'button[aria-label="Search conversations"]';
      if (await j.evaluate(`!!document.querySelector(${JSON.stringify(searchBtn)})`)) {
        await j.click(searchBtn, "Open sidebar search");
        await j.pause(80);
        const hasSearchInput = await j.evaluate(
          `!!document.querySelector('[data-slot="app-chat-sidebar"] input')`,
        );
        if (hasSearchInput) {
          await j.fill('[data-slot="app-chat-sidebar"] input', "Audit", "Search conversations");
          await j.pause(80);
          await j.fill('[data-slot="app-chat-sidebar"] input', "", "Clear conversation search");
        }
      }
      await j.inspectPageQuality("Chats search");
    },
  );

  // Journey 7: Direct transcript load & message rendering speed
  if (!session.live) {
    await session.journey(
      "Chats Deep: Open conversation transcript (/chats/r-demo-1) speed",
      { maxLoadMs: 1400, maxInteractionMs: 220, enforce: false },
      async (j) => {
        await j.goto("/chats/r-demo-1", '[data-slot="app-chat"]');
        await j.until(
          () =>
            j.evaluate(
              `document.querySelector('[data-slot="app-chat"]')?.innerText.includes('Audit onboarding speed') ?? false`,
            ),
          "transcript user message renders",
        );
        const hasReply = await j.evaluate(
          `document.querySelector('[data-slot="app-chat"]')?.innerText.includes('Found 30+ exposed fields') ?? false`,
        );
        assert.equal(hasReply, true, "assistant reply renders cleanly");
        await j.inspectPageQuality("Chats transcript");
      },
    );
  }

  // Journey 8: Custom Chat rooms UX
  await session.journey(
    "Chats Deep: Custom Chat rooms (/chats/custom) load & form clarity",
    { maxLoadMs: 1400, maxInteractionMs: 220, maxFields: 5, enforce: false },
    async (j) => {
      await j.goto("/chats/custom", '[data-slot="custom-chat"], main');
      await j.pause(150);
      await j.inspectForm("main", { maxFields: 5, label: "Custom Chat page" });
      await j.inspectPageQuality("Custom Chat");
    },
  );
}
