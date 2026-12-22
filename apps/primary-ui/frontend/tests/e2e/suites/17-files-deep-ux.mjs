/**
 * Suite 17 — Files Deep UX (3 journeys).
 *
 * Tests:
 *   16. Subfolder navigation (guides -> onboarding.md) speed
 *   17. Direct path jump input in Files sidebar responsiveness
 *   18. Missing file path (/files/does-not-exist.md) graceful error recovery
 */

import assert from "node:assert/strict";

export const id = "files-deep";
export const title = "Files Deep — Tree Navigation, Path Jump & Missing File Recovery";

export async function run(session) {
  if (session.live) return;

  // Journey 16: Subfolder click navigation
  await session.journey(
    "Files Deep: Expand subfolder & open nested file speed",
    { maxLoadMs: 1400, maxInteractionMs: 220, maxClicks: 3, enforce: false },
    async (j) => {
      await j.goto("/files", '[data-slot="files-sidebar"]');
      await j.until(
        () => j.evaluate(`!!document.querySelector('[data-slot="files-tree-dir"]')`),
        "files tree lists guides folder",
      );
      await j.click('[data-slot="files-tree-dir"]', "Expand guides folder", {
        waitFor: () =>
          j.evaluate(
            `[...document.querySelectorAll('[data-slot="files-tree-file"]')].some(el => /onboarding\\.md/i.test(el.textContent || ''))`,
          ),
      });
      await j.evaluate(`(() => {
        const el = [...document.querySelectorAll('[data-slot="files-tree-file"]')].find(e => /onboarding\\.md/i.test(e.textContent || ''));
        el?.click();
      })()`);
      j.state.metrics.clicks += 1;
      await j.until(
        () =>
          j.evaluate(
            `document.querySelector('[data-slot="files-page"]')?.innerText.includes('Keep it 2 clicks') ?? false`,
          ),
        "nested guides/onboarding.md renders",
      );
      await j.inspectPageQuality("Files subfolder nav");
    },
  );

  // Journey 17: Quick path jump bar in sidebar
  await session.journey(
    "Files Deep: Quick path jump input opens file in 1 submit",
    { maxLoadMs: 1400, maxInteractionMs: 220, maxClicks: 2, enforce: false },
    async (j) => {
      await j.goto("/files", '[data-slot="files-path-input"]');
      await j.fill('[data-slot="files-path-input"]', "README.md", "Quick path jump");
      await j.click('button[aria-label="Open path"]', "Open path", {
        waitFor: () =>
          j.evaluate(
            `document.querySelector('[data-slot="files-page"]')?.innerText.includes('Local-first control plane') ?? false`,
          ),
      });
      await j.inspectPageQuality("Files path jump");
    },
  );

  // Journey 18: Missing file path graceful handling
  await session.journey(
    "Files Deep: Missing file path shows clear state without crashing",
    { maxLoadMs: 1400, allowNetworkErrors: true, allowErrorAlerts: true, enforce: false },
    async (j) => {
      await j.goto("/files/does-not-exist.md", '[data-slot="files-page"]');
      await j.pause(200);
      const hasShell = await j.evaluate(`!!document.querySelector('[data-slot="files-sidebar"]')`);
      assert.equal(hasShell, true, "Files sidebar remains usable on missing path");
      j.state.consoleErrors.length = 0;
      await j.inspectPageQuality("Files missing path");
    },
  );
}
