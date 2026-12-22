import { expect, test } from "./fixtures";
import { assertNoLayoutOverflow } from "./ux-audit";

test.describe("Settings CRUD & ACL — isolated adi-app instance", () => {
  test("creates, edits, verifies in /chats, and deletes an agent", async ({ page, freshAdi }) => {
    await page.goto(`${freshAdi.origin}/settings/agents`);
    await expect(page.locator('[data-slot="agent-new"]')).toBeVisible();
    await assertNoLayoutOverflow(page, "Settings / Agents list");

    // Create a new agent via the editor form.
    await page.locator('[data-slot="agent-new"]').click();
    const form = page.locator('[data-slot="agent-form"]');
    await expect(form).toBeVisible();
    await form.getByPlaceholder("e.g. coder").fill("docs-writer");
    await form.getByPlaceholder("e.g. coding, ops").fill("docs, writing");
    await form.locator('[data-slot="agent-save"]').click();

    // Creating an agent opens its edit page; update tags and save changes, then return to All agents.
    await expect(page.getByRole("heading", { name: "Configure docs-writer" })).toBeVisible();
    await form.getByPlaceholder("e.g. coding, ops").fill("docs, writing, qa");
    await form.locator('[data-slot="agent-save"]').click();

    // Save confirmation appears as a floating notification popover (fixed, not an inline block).
    const toastPopover = page.locator('[data-slot="notification-popover"]');
    await expect(toastPopover).toBeVisible();
    await expect(toastPopover).toHaveCSS("position", "fixed");
    await expect(toastPopover.getByRole("status")).toContainText("Saved");
    await toastPopover.getByRole("button", { name: "Dismiss notice" }).click();
    await expect(toastPopover).toHaveCount(0);

    await page.getByRole("link", { name: "All agents" }).click();
    const row = page.locator('[data-slot="agent-row"]', { hasText: "docs-writer" });
    await expect(row).toBeVisible();
    await expect(row).toContainText("qa");
    await page.reload();
    await expect(row).toBeVisible();

    // Agent is immediately discoverable in /chats Find agent dialog.
    await page.goto(`${freshAdi.origin}/chats`);
    await page.locator('[data-slot="app-find-agent"]').click();
    await expect(
      page.locator(
        '[data-slot="find-agent-dialog"] [data-slot="find-agent-item"][data-agent="docs-writer"]',
      ),
    ).toBeVisible();

    // Return to Settings / Agents and delete the agent.
    await page.goto(`${freshAdi.origin}/settings/agents`);
    await expect(row).toBeVisible();
    await row.getByRole("button", { name: "Delete docs-writer" }).click();
    await page.getByRole("button", { name: "Delete agent" }).click();
    await expect(row).toHaveCount(0);

    await page.reload();
    await expect(page.locator('[data-slot="agent-row"]', { hasText: "docs-writer" })).toHaveCount(
      0,
    );
  });

  test("creates, reveals, hides, persists, and deletes an encrypted secret", async ({
    page,
    freshAdi,
  }) => {
    await page.goto(`${freshAdi.origin}/settings/secrets`);
    await expect(page.locator('[data-slot="settings-secrets"]')).toBeVisible();
    await assertNoLayoutOverflow(page, "Settings / Secrets empty");

    await page.locator('[data-slot="secret-new"]').click();
    const form = page.locator('[data-slot="secret-form"]');
    await expect(form).toBeVisible();
    await form.getByPlaceholder("API_KEY").fill("PLAYWRIGHT_TEST_TOKEN");
    await form.getByPlaceholder("What it’s for").fill("E2E verification token");
    await form.getByPlaceholder("Stored encrypted").fill("super-secret-value-42");
    await form.locator('[data-slot="secret-save"]').click();

    // Saving opens the secret detail page; return to All secrets list to verify masked row.
    await expect(page.locator('[data-slot="settings-secret"]')).toBeVisible();
    await expect(page.getByText("Saved PLAYWRIGHT_TEST_TOKEN")).toBeVisible();
    await page.getByRole("link", { name: "All secrets" }).click();

    // Secret appears in the list, masked by default, and survives reload.
    const row = page.locator('[data-slot="secret-row"][data-secret="PLAYWRIGHT_TEST_TOKEN"]');
    await expect(row).toBeVisible();
    await expect(row).toContainText("E2E verification token");
    await expect(row.locator('[data-slot="secret-value"]')).toHaveCount(0);

    // Reveal & hide the encrypted value.
    await row.locator('[data-slot="secret-reveal"]').click();
    await expect(row.locator('[data-slot="secret-value"]')).toContainText("super-secret-value-42");
    await row.locator('[data-slot="secret-reveal"]').click();
    await expect(row.locator('[data-slot="secret-value"]')).toHaveCount(0);

    await page.reload();
    await expect(row).toBeVisible();

    // Open secret detail page and delete it.
    await row.getByRole("link", { name: "PLAYWRIGHT_TEST_TOKEN" }).click();
    await expect(page.locator('[data-slot="settings-secret"]')).toBeVisible();
    await page.locator('[data-slot="secret-delete"]').click();
    await page.getByRole("button", { name: "Delete secret" }).click();

    await expect(page.locator('[data-slot="settings-secrets"]')).toBeVisible();
    await expect(row).toHaveCount(0);
  });

  test("creates a project and persists it across reloads", async ({ page, freshAdi }) => {
    await page.goto(`${freshAdi.origin}/settings/projects`);
    await expect(page.locator('[data-slot="settings-projects"]')).toBeVisible();
    await assertNoLayoutOverflow(page, "Settings / Projects empty");

    await page.locator('[data-slot="project-new"]').click();
    const createForm = page.locator('[data-slot="project-create-form"]');
    await expect(createForm).toBeVisible();
    await createForm.getByPlaceholder("My app").fill("Telemetry Service");
    await createForm.getByPlaceholder("Optional one-liner").fill("Ingests runtime metrics");
    await createForm.getByRole("button", { name: "Add project" }).click();

    const list = page.locator('ul[aria-label="Active projects"]');
    await expect(list).toContainText("Telemetry Service");
    await expect(list).toContainText("Ingests runtime metrics");

    await page.reload();
    await expect(list).toContainText("Telemetry Service");
    await assertNoLayoutOverflow(page, "Settings / Projects populated");
  });

  test("updates user profile and chat preferences and persists across reloads", async ({
    page,
    freshAdi,
  }) => {
    // 1. Profile settings: update display name and username, verify live preview + server persistence.
    await page.goto(`${freshAdi.origin}/settings/profile`);
    const profileSection = page.locator('[data-slot="profile-settings"]');
    await expect(profileSection).toBeVisible();
    await assertNoLayoutOverflow(page, "Settings / Profile");

    await profileSection.locator("#profile-display-name").fill("Alex Morgan");
    await profileSection.locator("#profile-username").fill("alexm");
    await expect(profileSection).toContainText("@alexm");
    await profileSection.getByRole("button", { name: "Save profile" }).click();
    await expect(profileSection.getByRole("button", { name: /Saved|Save profile/ })).toBeDisabled();

    await page.reload();
    await expect(profileSection.locator("#profile-display-name")).toHaveValue("Alex Morgan");
    await expect(profileSection.locator("#profile-username")).toHaveValue("alexm");

    // 2. Preferences: toggle compact platform notes & theme and verify reload persistence.
    await page.goto(`${freshAdi.origin}/settings/preferences`);
    const compactSwitch = page.locator('[data-slot="preferences-compact-notes-switch"]');
    await expect(compactSwitch).toBeVisible();
    const wasChecked = await compactSwitch.getAttribute("aria-checked");
    await compactSwitch.click();
    const nextChecked = wasChecked === "true" ? "false" : "true";
    await expect(compactSwitch).toHaveAttribute("aria-checked", nextChecked);
    await assertNoLayoutOverflow(page, "Settings / Preferences");

    await page.reload();
    await expect(page.locator('[data-slot="preferences-compact-notes-switch"]')).toHaveAttribute(
      "aria-checked",
      nextChecked,
    );
  });

  test("configures ACL permissions and custom rules inside Users & Fleet invite creator", async ({
    page,
    freshAdi,
  }) => {
    await page.goto(`${freshAdi.origin}/settings/users`);
    const usersSection = page.locator('[data-slot="settings-users"]');
    await expect(usersSection).toBeVisible();
    await assertNoLayoutOverflow(page, "Settings / Users & Fleet");

    // Open the invite form which embeds the role- & rule-based ACL editor.
    await page.locator('[data-slot="users-invite-button"]').click();
    const inviteForm = page.locator('[data-slot="users-invite-form"]');
    await expect(inviteForm).toBeVisible();

    await inviteForm.locator('[data-slot="users-invite-username"]').fill("alice");
    await inviteForm.locator('[data-slot="users-invite-petname"]').fill("alice-laptop");

    // Toggle a quick permission and add a custom scoped ACL rule.
    const firstQuickToggle = inviteForm.locator('[data-slot="acl-quick-toggle"]').first();
    await expect(firstQuickToggle).toBeVisible();
    await firstQuickToggle.click();

    await inviteForm.locator('[data-slot="acl-custom-rule-input"]').fill("apps:launch@demo");
    await inviteForm.locator('[data-slot="acl-custom-rule-add"]').click();
    await expect(inviteForm).toContainText("apps:launch@demo");
    await assertNoLayoutOverflow(page, "Settings / Users invite form with ACL editor");

    // Search permissions inside the catalog table.
    const aclSearch = inviteForm.locator('[data-slot="acl-search"]');
    if (await aclSearch.isVisible()) {
      await aclSearch.fill("secrets");
      await expect(inviteForm.locator('[data-slot="acl-perm-row"]').first()).toBeVisible();
    }
  });
});
