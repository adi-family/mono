/**
 * Suite 06 — Marketplace Discovery & Install Friction E2E.
 */

export const id = "marketplace";
export const title = "Marketplace — Catalog Speed & Install Friction";

export async function run(session) {
  await session.journey(
    "Marketplace: Catalog paint, package open & install dialog friction",
    { maxLoadMs: 1500, maxInteractionMs: 250, maxClicks: 4, maxFields: 4, enforce: false },
    async (j) => {
      await j.goto("/marketplace", '[data-slot="marketplace-package-link"], [data-slot="marketplace-count"]');
      const hasLink = await j.evaluate(`!!document.querySelector('[data-slot="marketplace-package-link"]')`);
      if (hasLink) {
        await j.click('[data-slot="marketplace-package-link"]', "Open package detail", {
          waitFor: '[data-slot="marketplace-package"]',
        });
        const hasInstall = await j.evaluate(`!!document.querySelector('[data-slot="marketplace-install"]')`);
        if (hasInstall) {
          await j.click('[data-slot="marketplace-install"]', "Open Install dialog", {
            waitFor: '[data-slot="marketplace-install-form"]',
          });
          await j.inspectForm('[data-slot="marketplace-install-form"]', {
            maxFields: 4,
            label: "Marketplace install dialog",
          });
          await j.click('[data-slot="marketplace-install-form"] button[type="button"]', "Close Install dialog");
        }
      }
      await j.inspectPageQuality("Marketplace");
    },
  );
}
