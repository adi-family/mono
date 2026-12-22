/**
 * Suite 15 — Tasks Deep Interactions (4 journeys).
 *
 * Tests:
 *   9. Open task detail pane & Escape/Close responsiveness
 *   10. Column sorting clicks (Task / Updated ascending & descending)
 *   11. Add optional filter (Updated) -> apply -> remove compaction
 *   12. Project hierarchy filter popover & nested subproject depth
 */

import assert from "node:assert/strict";

export const id = "tasks-deep";
export const title = "Tasks Deep — Detail Pane, Sorting, Optional Filters & Project Tree";

export async function run(session) {
  const settled = '[data-slot="task-row"], [data-slot="tasks-empty"]';

  // Journey 9: Open task detail pane & close
  await session.journey(
    "Tasks Deep: Open task detail pane & close responsiveness",
    { maxLoadMs: 1400, maxInteractionMs: 220, maxClicks: 3, enforce: false },
    async (j) => {
      await j.goto("/tasks", settled);
      // Ensure list view
      if (await j.evaluate(`!document.querySelector('[data-region="task-list"]')`)) {
        await j.click('[data-slot="tasks-view-switch"] [data-view="list"]', "Switch to List view", {
          waitFor: '[data-region="task-list"]',
        });
      }
      const hasRow = await j.evaluate(`!!document.querySelector('[data-slot="task-row"]')`);
      if (hasRow) {
        await j.click('[data-slot="task-row"]', "Open first task detail", {
          waitFor: '[data-slot="task-detail-status"], [data-slot="task-detail-close"]',
        });
        if (await j.evaluate(`!!document.querySelector('[data-slot="task-detail-close"]')`)) {
          await j.click('[data-slot="task-detail-close"]', "Close task detail pane");
        }
      }
      await j.inspectPageQuality("Tasks detail pane");
    },
  );

  // Journey 10: Column sorting responsiveness
  await session.journey(
    "Tasks Deep: Column sort header switching speed (Task & Updated)",
    { maxLoadMs: 1400, maxInteractionMs: 200, maxClicks: 4, enforce: false },
    async (j) => {
      await j.goto("/tasks", settled);
      if (await j.evaluate(`!!document.querySelector('[data-slot="tasks-sort-column"][data-column="task"]')`)) {
        await j.click('[data-slot="tasks-sort-column"][data-column="task"]', "Sort by Task asc");
        const taskSort = await j.evaluate(
          `document.querySelector('[data-slot="tasks-sort-column"][data-column="task"]')?.getAttribute('aria-sort')`,
        );
        assert.equal(taskSort, "ascending");
        await j.click('[data-slot="tasks-sort-column"][data-column="updated"]', "Sort by Updated desc");
        const updSort = await j.evaluate(
          `document.querySelector('[data-slot="tasks-sort-column"][data-column="updated"]')?.getAttribute('aria-sort')`,
        );
        assert.equal(updSort, "descending");
      }
      await j.inspectPageQuality("Tasks sorting");
    },
  );

  // Journey 11: Add optional filter & compact back cleanly
  await session.journey(
    "Tasks Deep: Add optional Updated filter & compact back cleanly",
    { maxLoadMs: 1400, maxInteractionMs: 220, maxClicks: 5, enforce: false },
    async (j) => {
      await j.goto("/tasks", settled);
      if (await j.evaluate(`!!document.querySelector('[data-slot="add-filter"] > button')`)) {
        await j.click('[data-slot="add-filter"] > button', "Open Add filter", {
          waitFor: '[data-slot="add-filter"] [data-add-filter="updated"]',
        });
        await j.click('[data-slot="add-filter"] [data-add-filter="updated"]', "Add Updated filter", {
          waitFor: '[data-slot="filter-updated"] [role="menu"]',
        });
        await j.click('[data-slot="filter-updated"] [role="menuitemradio"]:nth-child(2)', "Select Updated range");
        assert.equal(await j.evaluate(`!!document.querySelector('[data-slot="filter-updated"]')`), true);
        await j.click('[data-slot="filter-updated"] [data-slot="filter-remove"]', "Remove Updated filter");
        assert.equal(await j.evaluate(`!document.querySelector('[data-slot="filter-updated"]')`), true);
      }
      await j.inspectPageQuality("Tasks optional filters");
    },
  );

  // Journey 12: Project hierarchy filter tree
  await session.journey(
    "Tasks Deep: Project hierarchy popover & nested subproject clarity",
    { maxLoadMs: 1400, maxInteractionMs: 220, maxClicks: 2, enforce: false },
    async (j) => {
      await j.goto("/tasks", settled);
      if (await j.evaluate(`!!document.querySelector('[data-slot="filter-project"] > button')`)) {
        await j.click('[data-slot="filter-project"] > button', "Open Project filter", {
          waitFor: '[data-slot="filter-project"] [role="menu"]',
        });
        if (!session.live) {
          const nestedCount = await j.evaluate(
            `document.querySelectorAll('[data-slot="filter-project"] [data-depth="1"]').length`,
          );
          assert(nestedCount >= 1, "subprojects render nested under parent");
        }
        await j.press("Escape", { code: "Escape", keyCode: 27 });
      }
      await j.inspectPageQuality("Tasks project hierarchy");
    },
  );
}
