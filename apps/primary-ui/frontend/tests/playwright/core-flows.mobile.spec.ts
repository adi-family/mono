import { expect, test } from "./fixtures";
import { assertNoLayoutOverflow } from "./ux-audit";

test.describe("Core ADI flows — mobile viewport (390×844)", () => {
  test("fresh mobile visit redirects / to /chats and renders chat folders, tasks, knowledge, and settings with zero overflow", async ({
    page,
    startAdi,
  }) => {
    const adi = await startAdi({ installedClis: ["claude"] });
    await adi.seedClaudeLogin({ email: "mobile@example.com", organizationType: "claude_max" });

    // Seed an agent, chat folder, and task so mobile views render real content.
    await adi.api("/api/agents/save", { name: "adi-agent", backend: "harness:claude-sdk" });
    await adi.api("/api/user/me/config", {
      featured_agents: ["adi-agent"],
      seen_find_agent: true,
      chat_folders: [
        {
          id: "work",
          name: "Work",
          icon: "briefcase",
          include_types: ["agents"],
          include_sources: [],
          include_projects: [],
          include_items: [],
          exclude_items: [],
          order: [],
        },
      ],
    });
    await adi.api("/api/tasks/create", { title: "Mobile responsive verification task" });

    // 1. Fresh mobile visit to / redirects to /chats.
    await page.goto(`${adi.origin}/`);
    await expect(page).toHaveURL(/\/chats/);
    await expect(page.locator('[data-slot="app-chat-sidebar"]')).toBeVisible();
    await expect(page.locator('[data-slot="chat-folder-tabs"]')).toBeVisible();
    await assertNoLayoutOverflow(page, "Mobile /chats inbox with folder tabs");

    // 2. Tasks mobile list -> tap task row -> mobile detail pane with Back button.
    await page.goto(`${adi.origin}/tasks`);
    const taskRow = page.locator('[data-slot="task-row"]', {
      hasText: "Mobile responsive verification task",
    });
    await expect(taskRow).toBeVisible();
    await assertNoLayoutOverflow(page, "Mobile /tasks list");

    await taskRow.click();
    const detail = page.locator('[data-region="task-detail"]');
    await expect(detail).toBeVisible();
    await expect(detail.getByRole("button", { name: "Back to task list" })).toBeVisible();
    await assertNoLayoutOverflow(page, "Mobile /tasks detail");

    await detail.getByRole("button", { name: "Back to task list" }).click();
    await expect(taskRow).toBeVisible();

    // 3. Files mobile explorer shows the store tree full-screen without overflow.
    await page.goto(`${adi.origin}/files`);
    await expect(page.getByRole("complementary", { name: "Files explorer" })).toBeVisible();
    await assertNoLayoutOverflow(page, "Mobile /files explorer");

    // 4. Knowledge, Marketplace, and Settings fit cleanly on 390px viewport.
    for (const route of [
      { path: "/knowledge", label: "Mobile /knowledge" },
      { path: "/marketplace", label: "Mobile /marketplace" },
      { path: "/settings/agents", label: "Mobile /settings/agents" },
      { path: "/settings/profile", label: "Mobile /settings/profile" },
      { path: "/settings/users", label: "Mobile /settings/users" },
    ]) {
      await page.goto(`${adi.origin}${route.path}`);
      await expect(page.locator("main").first()).toBeVisible();
      await assertNoLayoutOverflow(page, route.label);
    }
  });
});
