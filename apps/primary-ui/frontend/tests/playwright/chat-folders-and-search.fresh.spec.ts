import { expect, test } from "./fixtures";
import { assertNoLayoutOverflow } from "./ux-audit";

test.describe("Chat folders & full agent search — isolated adi-app instance", () => {
  test("creates, filters, edits, reorders, and deletes Telegram-style chat folders with server persistence", async ({
    page,
    startAdi,
  }) => {
    const adi = await startAdi({ installedClis: ["claude"] });
    await adi.seedClaudeLogin({ email: "folders@example.com", organizationType: "claude_max" });

    // Seed three agents and star them so they appear in the sidebar.
    for (const name of ["adi-agent", "ops-bot", "design-reviewer"]) {
      const res = await adi.api("/api/agents/save", {
        name,
        backend: "harness:claude-sdk",
      });
      expect(res.status).toBe(200);
    }
    const cfgRes = await adi.api("/api/user/me/config", {
      featured_agents: ["adi-agent", "ops-bot", "design-reviewer"],
      seen_find_agent: true,
    });
    expect(cfgRes.status).toBe(200);

    await page.goto(`${adi.origin}/chats`);
    const sidebar = page.locator('[data-slot="app-chat-sidebar"]');
    await expect(sidebar).toBeVisible();
    await expect(sidebar.getByText("adi-agent")).toBeVisible();
    await expect(sidebar.getByText("ops-bot")).toBeVisible();
    await expect(sidebar.getByText("design-reviewer")).toBeVisible();
    await assertNoLayoutOverflow(page, "Chats sidebar before folders");

    // Open Chat folders dialog and create a manually curated "Ops" folder containing only ops-bot.
    await sidebar.getByRole("button", { name: "Chat folders" }).click();
    const dialog = page.locator('[data-slot="chat-folders-dialog"]');
    await expect(dialog).toBeVisible();

    await dialog.getByRole("button", { name: "Create new folder" }).click();
    await dialog.locator("#chat-folder-name").fill("Ops");
    await dialog.getByRole("button", { name: "Icon server" }).click();
    await dialog.getByRole("button", { name: /ops-bot/i }).click();
    await expect(dialog).toContainText("1 match");
    await dialog.getByRole("button", { name: "Create folder" }).click();

    // Create a second folder "Design" containing only design-reviewer.
    await dialog.getByRole("button", { name: "Create new folder" }).click();
    await dialog.locator("#chat-folder-name").fill("Design");
    await dialog.getByRole("button", { name: /design-reviewer/i }).click();
    await dialog.getByRole("button", { name: "Create folder" }).click();

    // Reorder: move Design above Ops inside the dialog.
    await dialog.getByRole("button", { name: "Move Design up" }).click();
    await dialog.getByRole("button", { name: "Done" }).click();
    await expect(dialog).toHaveCount(0);

    // Folder tab bar appears with All, Design, Ops in the reordered sequence.
    const tabs = sidebar.locator('[data-slot="chat-folder-tabs"]');
    await expect(tabs).toBeVisible();
    const tabLabels = tabs.getByRole("tab");
    await expect(tabLabels).toHaveText(["All", "Design", "Ops"]);
    await assertNoLayoutOverflow(page, "Chats sidebar with folder tabs");

    // Selecting "Ops" filters the sidebar down to ops-bot only.
    await tabs.getByRole("tab", { name: "Ops" }).click();
    await expect(sidebar.locator("nav")).toContainText("ops-bot");
    await expect(sidebar.locator("nav")).not.toContainText("design-reviewer");
    await expect(sidebar.locator("nav")).not.toContainText("adi-agent");

    // Selecting "Design" shows only design-reviewer.
    await tabs.getByRole("tab", { name: "Design" }).click();
    await expect(sidebar.locator("nav")).toContainText("design-reviewer");
    await expect(sidebar.locator("nav")).not.toContainText("ops-bot");

    // Verify server persisted both folders in order.
    await expect
      .poll(async () => {
        const cfg = await adi.api<{ chat_folders?: Array<{ name: string }> }>(
          "/api/user/me/config",
        );
        return cfg.data?.chat_folders?.map((f) => f.name);
      })
      .toEqual(["Design", "Ops"]);

    // Reload -> folders and active folder filtering survive reload.
    await page.reload();
    await expect(sidebar.locator('[data-slot="chat-folder-tabs"]').getByRole("tab")).toHaveText([
      "All",
      "Design",
      "Ops",
    ]);

    // Rename "Ops" -> "Infra" and delete "Design" via the manage dialog.
    await tabs.getByRole("button", { name: "Manage chat folders" }).click();
    await expect(dialog).toBeVisible();
    await dialog.getByRole("button", { name: "Edit Ops" }).click();
    await dialog.locator("#chat-folder-name").fill("Infra");
    await dialog.getByRole("button", { name: "Save" }).click();

    await dialog.getByRole("button", { name: "Delete Design" }).click();
    await dialog.getByRole("button", { name: "Done" }).click();

    await expect(tabs.getByRole("tab")).toHaveText(["All", "Infra"]);
    await expect
      .poll(async () => {
        const cfg = await adi.api<{ chat_folders?: Array<{ name: string }> }>(
          "/api/user/me/config",
        );
        return cfg.data?.chat_folders?.map((f) => f.name);
      })
      .toEqual(["Infra"]);

    // Switching back to "All" restores all three starred agents.
    await tabs.getByRole("tab", { name: "All" }).click();
    await expect(sidebar.locator("nav")).toContainText("adi-agent");
    await expect(sidebar.locator("nav")).toContainText("ops-bot");
    await expect(sidebar.locator("nav")).toContainText("design-reviewer");
  });

  test("sidebar search finds both starred and unstarred agents and opens chats directly", async ({
    page,
    startAdi,
  }) => {
    const adi = await startAdi({ installedClis: ["claude"] });
    await adi.seedClaudeLogin({ email: "search@example.com", organizationType: "claude_max" });

    for (const name of ["adi-agent", "security-auditor", "release-manager"]) {
      const res = await adi.api("/api/agents/save", {
        name,
        backend: "harness:claude-sdk",
      });
      expect(res.status).toBe(200);
    }
    // Star only adi-agent; leave security-auditor and release-manager unstarred.
    await adi.api("/api/user/me/config", {
      featured_agents: ["adi-agent"],
      seen_find_agent: true,
    });

    await page.goto(`${adi.origin}/chats`);
    const sidebar = page.locator('[data-slot="app-chat-sidebar"]');
    await expect(sidebar.locator("nav")).toContainText("adi-agent");
    await expect(sidebar.locator("nav")).not.toContainText("security-auditor");

    // Searching in the sidebar surfaces unstarred agents immediately.
    const searchInput = sidebar.getByRole("searchbox", { name: "Search conversations" });
    await searchInput.fill("security");
    await expect(sidebar.locator("nav")).toContainText("security-auditor");
    await expect(sidebar.locator("nav")).not.toContainText("release-manager");

    // Clicking the unstarred search result opens a new chat with that agent.
    await sidebar.locator("nav").getByText("security-auditor").first().click();
    await expect(page.locator("main")).toContainText("security-auditor");

    // Clearing sidebar search restores the starred-only sidebar list.
    await searchInput.fill("");
    await expect(sidebar.locator("nav")).toContainText("adi-agent");
    await expect(sidebar.locator("nav")).not.toContainText("release-manager");

    // Find agent dialog filters, stars release-manager, and persists across reload.
    await sidebar.locator('[data-slot="app-find-agent"]').click();
    const findDialog = page.locator('[data-slot="find-agent-dialog"]');
    await expect(findDialog).toBeVisible();
    await findDialog.getByRole("searchbox", { name: "Search agents and users" }).fill("release");
    await expect(findDialog.locator('[data-slot="find-agent-item"]')).toHaveCount(1);
    await findDialog.getByRole("button", { name: "Star release-manager" }).click();
    await page.keyboard.press("Escape");
    await expect(findDialog).toHaveCount(0);

    await expect(sidebar.locator("nav")).toContainText("release-manager");
    await page.reload();
    await expect(sidebar.locator("nav")).toContainText("release-manager");
  });
});
