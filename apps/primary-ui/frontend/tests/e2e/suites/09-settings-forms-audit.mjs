/**
 * Suite 09 — Comprehensive Settings Forms & All-Sections UX Bullshit Audit.
 *
 * Audits every creation form in Settings for cognitive overload & exposed jargon:
 *   - New Trigger (/settings/triggers?new=1)
 *   - New Secret (/settings/secrets?new=1)
 *   - New Project (/settings/projects?new=1)
 *   - New Tool (/settings/tools?new=1)
 * Plus walks EVERY remaining settings section to catch crashes, slow renders, or layout overflow.
 */

export const id = "settings-forms";
export const title = "Settings Forms & All Sections — Deep Form-Load Audit";

export async function run(session) {
  const creationForms = [
    { name: "New Trigger form", path: "/settings/triggers?new=1", root: '[data-slot="trigger-form"], main[aria-label="Settings"]', maxFields: 8 },
    { name: "New Secret form", path: "/settings/secrets?new=1", root: '[data-slot="secret-form"], main[aria-label="Settings"]', maxFields: 5 },
    { name: "New Project form", path: "/settings/projects?new=1", root: 'main[aria-label="Settings"]', maxFields: 5 },
    { name: "New Tool form", path: "/settings/tools?new=1", root: 'main[aria-label="Settings"]', maxFields: 6 },
  ];

  for (const form of creationForms) {
    await session.journey(
      `Settings Form Audit: ${form.name}`,
      { maxLoadMs: 1400, maxFields: form.maxFields, enforce: false },
      async (j) => {
        await j.goto(form.path, 'main[aria-label="Settings"]');
        await j.pause(200);
        await j.inspectForm(form.root, {
          maxFields: form.maxFields,
          label: `${form.name} (${form.path})`,
        });
        await j.inspectPageQuality(form.name);
      },
    );
  }

  await session.journey(
    "Settings All-Sections Walk: Workflows, DB, Embeddings, Hive, Ports, Mesh, Users, Profile, MCP, Prefs",
    { maxLoadMs: 1400, maxInteractionMs: 250, enforce: false },
    async (j) => {
      await j.goto("/settings/workflows", 'main[aria-label="Settings"]');
      const sections = [
        "database",
        "embedding-backends",
        "hive",
        "ports",
        "mesh",
        "users",
        "profile",
        "mcp-access",
        "preferences",
        "home",
        "usage-events",
      ];
      for (const sec of sections) {
        const selector = `main[aria-label="Settings"] a[href="/settings/${sec}"]`;
        const exists = await j.evaluate(`!!document.querySelector(${JSON.stringify(selector)})`);
        if (exists) {
          await j.click(selector, `Settings -> ${sec}`);
          await j.pause(80);
          await j.inspectPageQuality(`Settings / ${sec}`);
        }
      }
    },
  );
}
