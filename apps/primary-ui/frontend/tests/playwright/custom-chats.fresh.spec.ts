import { expect, test } from "./fixtures";
import { assertNoLayoutOverflow } from "./ux-audit";

test.describe("Custom chats (messenger UI) — isolated adi-app instance", () => {
  test("creates a multi-agent custom chat, sends messages with replies, renames, manages members, and deletes", async ({
    page,
    startAdi,
  }) => {
    const adi = await startAdi({ installedClis: ["claude"] });
    await adi.seedClaudeLogin({ email: "rooms@example.com", organizationType: "claude_max" });

    for (const name of ["adi-agent", "qa-bot", "ops-bot"]) {
      const res = await adi.api("/api/agents/save", {
        name,
        backend: "harness:claude-sdk",
      });
      expect(res.status).toBe(200);
    }
    await adi.api("/api/user/me/config", {
      featured_agents: ["adi-agent"],
      seen_find_agent: true,
    });

    await page.goto(`${adi.origin}/chats`);
    const sidebar = page.locator('[data-slot="app-chat-sidebar"]');
    await expect(sidebar).toBeVisible();

    // Open New custom chat dialog from sidebar.
    await sidebar.getByRole("button", { name: "New custom chat" }).click();
    const dialog = page.locator('[data-slot="find-agent-dialog"]');
    await expect(dialog).toBeVisible();

    await dialog.getByRole("textbox", { name: "Custom chat name" }).fill("Release War Room");
    // Select two agents (plain messages without @mention do not auto-trigger LLM runs).
    await dialog.locator('[data-slot="find-agent-item"][data-agent="adi-agent"]').click();
    await dialog.locator('[data-slot="find-agent-item"][data-agent="qa-bot"]').click();
    await expect(dialog).toContainText("2 selected");

    await dialog.getByRole("button", { name: "Create chat" }).click();
    await expect(page).toHaveURL(/\/chats\/custom\//);

    const chatMain = page.locator('[data-slot="custom-chat"]');
    await expect(chatMain).toBeVisible();
    await expect(chatMain.getByRole("heading", { name: "Release War Room" })).toBeVisible();
    await assertNoLayoutOverflow(page, "Custom chat empty room");

    // Send an initial message in the custom chat room.
    const composer = chatMain.locator('[data-slot="chat-composer-input"]');
    await composer.click();
    await page.keyboard.type("Deployment checklist is ready for review.");
    await chatMain.getByRole("button", { name: "Send message" }).click();

    const firstMsg = chatMain
      .locator('[data-slot="messenger-message"]')
      .filter({ hasText: "Deployment checklist is ready for review." });
    await expect(firstMsg).toBeVisible();

    // Reply to the first message -> reply bar appears, and sent reply renders a quote.
    await firstMsg.hover();
    await firstMsg.getByRole("button", { name: "Reply to message" }).click();
    await expect(chatMain.locator('[data-slot="messenger-reply-bar"]')).toBeVisible();
    await expect(chatMain.locator('[data-slot="messenger-reply-bar"]')).toContainText(
      "Deployment checklist is ready for review.",
    );

    await composer.click();
    await page.keyboard.type("Confirmed — smoke checks passed.");
    await chatMain.getByRole("button", { name: "Send message" }).click();

    const secondMsg = chatMain
      .locator('[data-slot="messenger-message"]')
      .filter({ hasText: "Confirmed — smoke checks passed." });
    await expect(secondMsg).toBeVisible();
    await expect(secondMsg.locator('[data-slot="messenger-reply-quote"]')).toContainText(
      "Deployment checklist is ready for review.",
    );

    // Edit the first message -> edit bar appears, updated text + edited badge + reply quote update.
    await firstMsg.hover();
    await firstMsg.getByRole("button", { name: "Edit message" }).click();
    await expect(chatMain.locator('[data-slot="messenger-edit-bar"]')).toBeVisible();
    await expect(chatMain.locator('[data-slot="messenger-edit-bar"]')).toContainText(
      "Deployment checklist is ready for review.",
    );

    await composer.click();
    await page.keyboard.press(process.platform === "darwin" ? "Meta+A" : "Control+A");
    await page.keyboard.type("Deployment checklist is approved and ready.");
    await chatMain.getByRole("button", { name: "Save edit" }).click();

    const editedFirstMsg = chatMain
      .locator('[data-slot="messenger-message"]')
      .filter({ hasText: "Deployment checklist is approved and ready." });
    await expect(editedFirstMsg).toBeVisible();
    await expect(editedFirstMsg.locator('[data-slot="messenger-message-edited"]')).toBeVisible();
    await expect(secondMsg.locator('[data-slot="messenger-reply-quote"]')).toContainText(
      "Deployment checklist is approved and ready.",
    );
    await assertNoLayoutOverflow(page, "Custom chat with messages, edit, and reply quote");

    // Manage members: add ops-bot into the room.
    await chatMain.getByRole("button", { name: "Members" }).click();
    await chatMain.getByRole("button", { name: /ops-bot/i }).click();
    await chatMain.getByRole("button", { name: "Done" }).click();
    await expect(chatMain.locator("header")).toContainText("ops-bot");

    // Rename the chat via the Chat options menu.
    await chatMain.getByRole("button", { name: "Chat options" }).click();
    await page.getByRole("menuitem", { name: "Rename chat" }).click();
    const renameInput = chatMain.locator("header input[type='text']");
    await renameInput.fill("v2.0 Launch Room");
    await renameInput.press("Enter");
    await expect(chatMain.getByRole("heading", { name: "v2.0 Launch Room" })).toBeVisible();

    // Reload -> room title, members, edited message, and updated reply quote all persist.
    await page.reload();
    await expect(chatMain.getByRole("heading", { name: "v2.0 Launch Room" })).toBeVisible();
    await expect(chatMain.locator("header")).toContainText("ops-bot");
    await expect(chatMain.locator('[data-slot="messenger-message"]')).toHaveCount(2);
    await expect(
      chatMain
        .locator('[data-slot="messenger-message"]')
        .filter({ hasText: "Deployment checklist is approved and ready." })
        .locator('[data-slot="messenger-message-edited"]'),
    ).toBeVisible();
    await expect(chatMain.locator('[data-slot="messenger-reply-quote"]')).toContainText(
      "Deployment checklist is approved and ready.",
    );

    // Delete the room via Chat options -> redirects back to /chats and removes room from sidebar.
    await chatMain.getByRole("button", { name: "Chat options" }).click();
    await page.getByRole("menuitem", { name: "Delete chat" }).click();
    await chatMain.getByRole("button", { name: "Delete", exact: true }).click();

    await expect(page).toHaveURL(/\/chats$/);
    await expect(sidebar.locator("nav")).not.toContainText("v2.0 Launch Room");
  });
});
