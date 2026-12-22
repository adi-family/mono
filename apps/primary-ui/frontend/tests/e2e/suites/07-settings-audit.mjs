/**
 * Suite 07 — Settings & Configuration UX Bullshit Audit.
 *
 * Intentionally audits the heaviest configuration surfaces in ADI (Agents, New Agent form,
 * LLM Backends, New LLM Backend form, Triggers, Secrets, Software, Control Panel) to surface
 * concrete UX bullshit:
 *   - Forms dumping too many fields or jargon onto users by default
 *   - Slow route switches / missing SWR caches (spinner flashes on reload)
 *   - Overwhelming navigation or layout overflow
 */

export const id = "settings-audit";
export const title = "Settings — Speed & Form Complexity Bullshit Audit";

export async function run(session) {
  await session.journey(
    "Settings Audit: Agents list & New Agent form field-load",
    { maxLoadMs: 1400, maxFields: 8, enforce: false },
    async (j) => {
      await j.goto("/settings/agents", 'main[aria-label="Settings"]');
      await j.until(
        () => j.evaluate(`!document.querySelector('main[aria-label="Settings"] .animate-spin')`),
        "Agents settings settles",
      );
      await j.checkWarmReload('main[aria-label="Settings"]', { expectInstant: true });

      // Audit the "New agent" creation form — highlight if it dumps a billion fields!
      await j.goto("/settings/agents?new=1", 'main[aria-label="Settings"]');
      await j.pause(200);
      await j.inspectForm('main[aria-label="Settings"]', {
        maxFields: 8,
        label: "New Agent form (/settings/agents?new=1)",
      });
      await j.inspectPageQuality("Settings -> New Agent");
    },
  );

  await session.journey(
    "Settings Audit: New LLM Backend form field-load",
    { maxLoadMs: 1400, maxFields: 6, enforce: false },
    async (j) => {
      await j.goto("/settings/llm-backends?new=1", 'main[aria-label="Settings"]');
      await j.pause(200);
      await j.inspectForm('main[aria-label="Settings"]', {
        maxFields: 6,
        label: "New LLM Backend form (/settings/llm-backends?new=1)",
      });
      await j.inspectPageQuality("Settings -> New LLM Backend");
    },
  );

  await session.journey(
    "Settings Audit: Triggers, Secrets, Software & Control Panel speed",
    { maxLoadMs: 1400, maxInteractionMs: 250, enforce: false },
    async (j) => {
      await j.goto("/settings/triggers", '[data-slot="settings-triggers"]');
      for (const section of ["secrets", "software", "projects", "control-panel"]) {
        await j.click(
          `main[aria-label="Settings"] a[href="/settings/${section}"]`,
          `Settings -> ${section}`,
        );
        await j.pause(120);
      }
      await j.inspectPageQuality("Settings section switching");
    },
  );
}
