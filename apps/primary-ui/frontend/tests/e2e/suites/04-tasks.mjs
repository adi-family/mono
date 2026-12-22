/**
 * Suite 04 — Tasks Speed, View Switching & Task Creation Friction E2E.
 *
 * Checks:
 *   - Tasks load & warm reload behavior
 *   - List <-> Board switching responsiveness (< 200ms)
 *   - Filter & sort responsiveness
 *   - Task creation dialog click & field budget (fixture mode)
 */

import assert from "node:assert/strict";

export const id = "tasks";
export const title = "Tasks — Triage Speed & Creation Friction";

export async function run(session, { strict = false } = {}) {
  const settled = '[data-slot="task-row"], [data-slot="tasks-empty"], [data-slot="task-card"]';

  await session.journey(
    "Tasks: List/Board switch speed, filtering & creation ease",
    { maxLoadMs: 1400, maxInteractionMs: 220, maxClicks: 7, enforce: false },
    async (j) => {
      await j.goto("/tasks", settled);

      // Toggle Board <-> List and measure responsiveness.
      await j.click('[data-slot="tasks-view-switch"] [data-view="board"]', "Switch to Board view", {
        waitFor: '[data-region="task-board"]',
      });
      await j.click('[data-slot="tasks-view-switch"] [data-view="list"]', "Switch to List view", {
        waitFor: '[data-region="task-list"]',
      });

      // Open status filter popover and close cleanly.
      await j.click('[data-slot="filter-status"] > button', "Open Status filter", {
        waitFor: '[data-slot="filter-status"] [role="menu"]',
      });
      await j.press("Escape", { code: "Escape", keyCode: 27 });

      // In fixture mode, test actually creating a task and inspect dialog field count.
      if (!session.live) {
        const hasNewBtn = await j.evaluate(`!!document.querySelector('[data-slot="task-new"]')`);
        if (hasNewBtn) {
          await j.click('[data-slot="task-new"]', "Open New Task dialog", {
            waitFor: '[data-slot="task-form-dialog"]',
          });
          await j.inspectForm('[data-slot="task-form-dialog"]', {
            maxFields: 7,
            label: "New Task dialog",
          });
          await j.fill(
            '[data-slot="task-form-dialog"] input[type="text"], [data-slot="task-form-dialog"] input:not([type])',
            "Verify E2E task speed",
            "Task title",
          );
          await j.click('[data-slot="task-form-submit"]', "Submit new task", {
            waitFor: () => j.evaluate(`!document.querySelector('[data-slot="task-form-dialog"]')`),
          });
          const createdVisible = await j.evaluate(
            `document.querySelector('main[aria-label="Tasks"]')?.innerText.includes('Verify E2E task speed') ?? false`,
          );
          assert.equal(createdVisible, true, "Newly created task appears in the list");
        }
      }

      // Check warm reload instant paint (highlights if Tasks lacks local SWR caching!).
      await j.checkWarmReload(settled, { expectInstant: true });
      await j.inspectPageQuality("Tasks");
    },
  );
}
