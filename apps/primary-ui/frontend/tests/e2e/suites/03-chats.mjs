/**
 * Suite 03 — Chats UX Speed & Thread Start Friction E2E.
 *
 * Checks:
 *   - How fast `/chats` renders the sidebar + composer
 *   - Warm reload instant paint (SWR cache per primary-ui AGENTS.md)
 *   - Clicking a thread vs starting a new thread latency
 *   - Composer focus and input readiness without extra hoops
 */

import assert from "node:assert/strict";

export const id = "chats";
export const title = "Chats — Composer Readiness, Thread Switching & SWR";

export async function run(session, { strict = false } = {}) {
  const composerSelector = '[data-slot="app-chat"] [data-slot="chat-composer-input"]';

  await session.journey(
    "Chats: Load speed, warm reload & composer readiness",
    { maxLoadMs: 1400, maxInteractionMs: 250, maxFields: 4, enforce: strict },
    async (j) => {
      await j.goto("/chats?agent=adi-agent", composerSelector);
      await j.until(
        () => j.evaluate(`!!document.querySelector('[data-slot="app-chat-sidebar"]')`),
        "chat sidebar mounts",
      );

      // Check cognitive load on the new-chat view.
      await j.inspectForm('[data-slot="app-chat"]', {
        maxFields: 4,
        label: "New chat view",
      });

      // Typing in the rich composer should work immediately with zero blockers.
      await j.fill(composerSelector, "Check platform speed", "Chat composer");
      const composerVal = await j.evaluate(`(() => {
        const el = document.querySelector(${JSON.stringify(composerSelector)});
        return (el && ('value' in el ? el.value : el.textContent)) ?? '';
      })()`);
      assert.match(composerVal, /Check platform speed/);

      // Clear draft cleanly.
      await j.fill(composerSelector, "", "Clear composer");

      // Test clicking an existing thread in the sidebar if one exists.
      const hasThread = await j.evaluate(
        `!!document.querySelector('[data-slot="app-chat-sidebar"] a[href*="/chats/"], [data-slot="app-chat-sidebar"] button[data-run-id]')`,
      );
      if (hasThread) {
        await j.click(
          '[data-slot="app-chat-sidebar"] a[href*="/chats/"], [data-slot="app-chat-sidebar"] button[data-run-id]',
          "Open thread from sidebar",
        );
      }

      // Warm reload speed check (does chat sidebar paint from local model store instantly?).
      await j.checkWarmReload('[data-slot="app-chat-sidebar"]', { expectInstant: true });
      await j.inspectPageQuality("Chats");
    },
  );
}
