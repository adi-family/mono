/**
 * Suite 19 — Settings Deep CRUD & Editor Audits (3 journeys).
 *
 * Tests:
 *   22. Secrets CRUD: Create new secret end-to-end (masked input, save, listed without leaking value)
 *   23. Agents Editor: Existing agent editor (/settings/agents?agent=adi-agent) field-load & jargon audit
 *   24. Software Settings: Detected CLIs display, default badges & Add custom software form audit
 */

import assert from "node:assert/strict";

export const id = "settings-crud";
export const title = "Settings Deep CRUD — Secrets Save, Agent Editor & Installed Software";

export async function run(session) {
  // Journey 22: Create new secret end-to-end (fixture mode)
  if (!session.live) {
    await session.journey(
      "Settings CRUD: Create secret with masked input & zero value leak",
      { maxLoadMs: 1400, maxInteractionMs: 220, maxClicks: 4, maxFields: 5, enforce: false },
      async (j) => {
        await j.goto("/settings/secrets?new=1", '[data-slot="secret-form"]');
        await j.inspectForm('[data-slot="secret-form"]', {
          maxFields: 5,
          label: "New Secret form",
        });
        const masked = await j.evaluate(
          `document.querySelector('[data-slot="secret-form"] [name="value"]')?.dataset.masked`,
        );
        assert.equal(masked, "true", "secret value input is masked by default");

        await j.fill('[data-slot="secret-form"] [name="name"]', "DEMO_E2E_TOKEN", "Secret name");
        await j.fill('[data-slot="secret-form"] [name="value"]', "super-secret-value-42", "Secret value");
        await j.click('[data-slot="secret-save"]', "Save secret", {
          waitFor: () =>
            j.evaluate(
              `document.querySelector('main[aria-label="Settings"]')?.innerText.includes('DEMO_E2E_TOKEN') ?? false`,
            ),
        });
        // Ensure plaintext value is NEVER rendered in DOM after save.
        const leaked = await j.evaluate(
          `document.body.innerText.includes('super-secret-value-42')`,
        );
        assert.equal(leaked, false, "plaintext secret value is never leaked in the UI");
        await j.inspectPageQuality("Settings Secrets CRUD");
      },
    );
  }

  // Journey 23: Existing agent editor field-load & jargon audit
  await session.journey(
    "Settings CRUD: Existing agent editor (/settings/agents?agent=adi-agent) field-load audit",
    { maxLoadMs: 1400, maxFields: 10, enforce: false },
    async (j) => {
      await j.goto("/settings/agents?agent=adi-agent", 'main[aria-label="Settings"]');
      await j.pause(200);
      await j.inspectForm('[data-slot="agent-form"], main[aria-label="Settings"]', {
        maxFields: 10,
        label: "Edit existing agent form (/settings/agents?agent=adi-agent)",
      });
      await j.inspectPageQuality("Edit existing agent");
    },
  );

  // Journey 24: Installed software detection & Add custom software form
  await session.journey(
    "Settings CRUD: Installed Software detected CLIs & Add Software form audit",
    { maxLoadMs: 1400, maxFields: 8, enforce: false },
    async (j) => {
      await j.goto("/settings/software", 'main[aria-label="Settings"]');
      await j.until(
        () => j.evaluate(`!!document.querySelector('[data-slot="software-category"]')`),
        "Software categories render",
      );
      const detectedCount = await j.evaluate(
        `document.querySelectorAll('[data-slot="software-install-row"]').length`,
      );
      assert(detectedCount >= 1, "at least one installed CLI is displayed");

      await j.goto("/settings/software?new=1", 'main[aria-label="Settings"]');
      await j.pause(150);
      await j.inspectForm('main[aria-label="Settings"]', {
        maxFields: 8,
        label: "Add Software form (/settings/software?new=1)",
      });
      await j.inspectPageQuality("Settings Software");
    },
  );
}
