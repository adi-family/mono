/**
 * Suite 05 — Knowledge & Files Browsing Speed E2E.
 */

export const id = "knowledge-files";
export const title = "Knowledge & Files — Discovery & Reading Speed";

export async function run(session) {
  const kbSettled = '[data-region="knowledge-home"], [data-slot="knowledge-base-item"], [data-slot="knowledge-empty"]';

  await session.journey(
    "Knowledge: Base open speed, note reader & warm reload",
    { maxLoadMs: 1400, maxInteractionMs: 250, enforce: false },
    async (j) => {
      await j.goto("/knowledge", kbSettled);
      const hasBase = await j.evaluate(`!!document.querySelector('[data-slot="knowledge-base-item"]')`);
      if (hasBase) {
        await j.click('[data-slot="knowledge-base-item"]', "Open first knowledge base", {
          waitFor: '[data-slot="knowledge-note-row"], [data-slot="knowledge-notes-empty"]',
        });
      }
      await j.checkWarmReload(
        '[data-slot="knowledge-note-row"], [data-region="knowledge-home"], [data-slot="knowledge-empty"]',
        { expectInstant: true },
      );
      await j.inspectPageQuality("Knowledge");
    },
  );

  await session.journey(
    "Files: Tree load & file preview speed",
    { maxLoadMs: 1400, maxInteractionMs: 250, enforce: false },
    async (j) => {
      await j.goto("/files", '[data-slot="files-page"]');
      await j.pause(150);
      if (!session.live) {
        await j.goto("/files/README.md", '[data-slot="files-page"]');
        await j.until(
          () => j.evaluate(`document.querySelector('[data-slot="files-page"]')?.innerText.includes('ADI Store') ?? false`),
          "README.md renders",
        );
      }
      await j.inspectPageQuality("Files");
    },
  );
}
