import { expect, test } from "./fixtures";
import { assertNoLayoutOverflow } from "./ux-audit";

test.describe("Tasks full lifecycle — isolated adi-app instance", () => {
  test("creates root task and subtask via UI, edits details, switches List/Board, filters, completes, reopens, and deletes", async ({
    page,
    freshAdi,
  }) => {
    await page.goto(`${freshAdi.origin}/tasks`);
    await expect(page.locator("main").first()).toBeVisible();
    await assertNoLayoutOverflow(page, "Tasks empty state");

    // 1. Create a root task through the New task modal.
    await page.locator('[data-slot="task-new"]').click();
    const formDialog = page.locator('[data-slot="task-form-dialog"]');
    await expect(formDialog).toBeVisible();
    await formDialog.getByPlaceholder("What needs doing?").fill("Ship E2E test coverage");
    await formDialog.locator('[data-slot="task-assignee-input"]').fill("qa-agent");
    await formDialog.getByPlaceholder("Optional tag").fill("quality");
    await formDialog
      .getByPlaceholder(/Instructions, context/i)
      .fill("Cover tasks, knowledge, files, and settings flows.");
    await formDialog.locator('[data-slot="task-form-submit"]').click();
    await expect(formDialog).toHaveCount(0);

    // Task appears in list and detail pane opens with metadata & markdown details.
    const detail = page.locator('[data-region="task-detail"]');
    await expect(detail.getByRole("heading", { name: "Ship E2E test coverage" })).toBeVisible();
    await expect(detail).toContainText("qa-agent");
    await expect(detail).toContainText("quality");
    await expect(detail).toContainText("Cover tasks, knowledge, files, and settings flows.");
    const rootTaskId = await detail.getAttribute("data-task-id");
    expect(rootTaskId).toBeTruthy();

    // 2. Add a subtask directly from the detail pane -> newly created subtask is selected.
    await detail.locator('[data-slot="task-add-subtask"]').click();
    await expect(formDialog).toBeVisible();
    await formDialog.getByPlaceholder("What needs doing?").fill("Write Playwright tasks spec");
    await formDialog.locator('[data-slot="task-form-submit"]').click();
    await expect(formDialog).toHaveCount(0);

    // Detail switches to the new subtask with a "Part of <rootTaskId>" link back to the parent.
    await expect(
      detail.getByRole("heading", { name: "Write Playwright tasks spec" }),
    ).toBeVisible();
    await detail.getByRole("button", { name: new RegExp(`Part of ${rootTaskId}`) }).click();

    // Back on the parent task: Subtasks region shows the subtask and Focus button appears.
    await expect(detail.getByRole("heading", { name: "Ship E2E test coverage" })).toBeVisible();
    await expect(detail.locator('[data-region="task-subtasks"]')).toContainText(
      "Write Playwright tasks spec",
    );
    await expect(detail.locator('[data-slot="task-focus-button"]')).toBeVisible();

    // 3. Edit the root task title via More actions -> Edit task.
    await detail.locator('[data-slot="task-more-actions"]').click();
    await page.getByRole("menuitem", { name: /Edit task/i }).click();
    await expect(formDialog).toBeVisible();
    await formDialog.getByPlaceholder("What needs doing?").fill("Ship full E2E suite");
    await formDialog.locator('[data-slot="task-form-submit"]').click();
    await expect(formDialog).toHaveCount(0);
    await expect(detail.getByRole("heading", { name: "Ship full E2E suite" })).toBeVisible();

    // 4. Focus into parent task -> breadcrumb appears, then exit focus.
    await detail.locator('[data-slot="task-focus-button"]').click();
    const breadcrumb = page.locator('[aria-label="Focus path"]');
    await expect(breadcrumb).toBeVisible();
    await expect(breadcrumb).toContainText("Ship full E2E suite");
    await expect(
      detail.getByRole("heading", { name: "Write Playwright tasks spec" }),
    ).toBeVisible();
    await breadcrumb.getByRole("button", { name: "Exit focus" }).click();
    await expect(breadcrumb).toHaveCount(0);

    // 5. Switch between List and Board views cleanly with zero layout overflow.
    const viewSwitch = page.locator('[data-slot="tasks-view-switch"]');
    await viewSwitch.locator('[data-view="board"]').click();
    await expect(page.locator('[data-region="task-board"]')).toBeVisible();
    await assertNoLayoutOverflow(page, "Tasks board view");

    await viewSwitch.locator('[data-view="list"]').click();
    await expect(page.locator('[aria-label="Task list"]')).toBeVisible();
    await assertNoLayoutOverflow(page, "Tasks list view");

    // 6. Search tasks narrows the list and Clear search restores it.
    const searchInput = page.getByRole("textbox", { name: "Search tasks" });
    await searchInput.fill("nonexistent-xyz-task");
    await expect(page.locator('[data-slot="task-row"]')).toHaveCount(0);
    await page.getByRole("button", { name: "Clear search" }).click();
    await expect(page.locator('[data-slot="task-row"]').first()).toBeVisible();

    // 7. Deep-link directly to /tasks/:taskId and verify reload persistence.
    await page.goto(`${freshAdi.origin}/tasks/${rootTaskId}`);
    await expect(detail.getByRole("heading", { name: "Ship full E2E suite" })).toBeVisible();

    // 8. Complete -> status switches to Done, then Reopen -> Open again.
    await detail.locator('[data-slot="task-more-actions"]').click();
    await page.getByRole("menuitem", { name: "Mark done" }).click();
    await expect(detail.locator('[data-slot="task-detail-status"]')).toHaveAttribute(
      "data-status",
      "done",
    );

    await detail.locator('[data-slot="task-more-actions"]').click();
    await page.getByRole("menuitem", { name: "Reopen" }).click();
    // Still has an open subtask, so reopening returns the parent to "blocked".
    await expect(detail.locator('[data-slot="task-detail-status"]')).toHaveAttribute(
      "data-status",
      "blocked",
    );

    // 9. Delete the root task via More actions -> confirm dialog.
    await detail.locator('[data-slot="task-more-actions"]').click();
    await page.getByRole("menuitem", { name: /Delete/i }).click();
    await page.getByRole("button", { name: "Delete task" }).click();
    await expect(page.locator('[data-slot="task-row"]')).not.toContainText("Ship full E2E suite");

    // Reload confirms deletion persisted on the server.
    await page.reload();
    await expect(page.locator("main")).not.toContainText("Ship full E2E suite");
  });

  test("Jira-style task dialog supports Markdown toolbar/preview, multi-select assignees (agents, users, custom), and Create another batch flow", async ({
    page,
    freshAdi,
  }) => {
    // Seed two agents and a user profile so Agents & Users both populate the Assignee picker.
    await freshAdi.api("/api/agents/save", { name: "adi-agent", backend: "harness:claude-sdk" });
    await freshAdi.api("/api/agents/save", { name: "release-bot", backend: "harness:claude-sdk" });
    const profileRes = await freshAdi.api("/api/user/profile", {
      display_name: "Maya Lin",
      username: "mayalin",
    });
    expect(profileRes.status).toBe(200);

    await page.goto(`${freshAdi.origin}/tasks`);
    await page.locator('[data-slot="task-new"]').click();

    const formDialog = page.locator('[data-slot="task-form-dialog"]');
    await expect(formDialog).toBeVisible();

    // Use the Markdown toolbar to insert checklist text and switch to Preview tab.
    await formDialog.getByPlaceholder("What needs doing?").fill("Batch task one");
    await formDialog.getByRole("button", { name: "Checklist" }).click();
    await formDialog.getByRole("tab", { name: "Preview" }).click();
    await expect(formDialog.locator('[data-slot="task-description-preview"]')).toContainText(
      "Checklist item",
    );
    await formDialog.getByRole("tab", { name: "Write" }).click();

    // Multi-select an Agent, a User, AND a custom assignee string.
    const assigneeInput = formDialog.locator('[data-slot="task-assignee-input"]');
    await assigneeInput.click();
    const menu = formDialog.locator('[data-slot="task-assignee-menu"]');
    await expect(menu).toBeVisible();
    await menu.locator('[data-slot="task-assignee-option"][data-value="release-bot"]').click();
    await menu.locator('[data-slot="task-assignee-option"][data-value="mayalin"]').click();
    await assigneeInput.fill("external-reviewer");
    await assigneeInput.press("Enter");
    await assigneeInput.press("Escape");

    await expect(formDialog.locator('[data-slot="task-assignee-chip"]')).toHaveCount(3);
    await expect(
      formDialog.locator('[data-slot="task-assignee-chip"][data-value="release-bot"]'),
    ).toHaveAttribute("data-kind", "agent");
    await expect(
      formDialog.locator('[data-slot="task-assignee-chip"][data-value="mayalin"]'),
    ).toHaveAttribute("data-kind", "user");
    await expect(
      formDialog.locator('[data-slot="task-assignee-chip"][data-value="external-reviewer"]'),
    ).toHaveAttribute("data-kind", "custom");

    // Enable "Create another" -> modal stays open after submit, resets Summary, and keeps selected Assignees.
    await formDialog.locator('[data-slot="task-create-another"]').check();
    await formDialog.locator('[data-slot="task-form-submit"]').click();

    await expect(formDialog).toBeVisible();
    await expect(formDialog.locator('[data-slot="task-created-another-badge"]')).toContainText(
      "Task created",
    );
    await expect(formDialog.getByPlaceholder("What needs doing?")).toHaveValue("");
    await expect(formDialog.locator('[data-slot="task-assignee-chip"]')).toHaveCount(3);

    // Uncheck "Create another" and create second task -> modal closes and both tasks show all 3 assignees.
    await formDialog.locator('[data-slot="task-create-another"]').uncheck();
    await formDialog.getByPlaceholder("What needs doing?").fill("Batch task two");
    await formDialog.locator('[data-slot="task-form-submit"]').click();
    await expect(formDialog).toHaveCount(0);

    await expect(
      page.locator('[data-slot="task-row"]', { hasText: "Batch task one" }),
    ).toBeVisible();
    await expect(
      page.locator('[data-slot="task-row"]', { hasText: "Batch task two" }),
    ).toBeVisible();
    const detail = page.locator('[data-region="task-detail"]');
    await expect(detail).toContainText("release-bot");
    await expect(detail).toContainText("mayalin");
    await expect(detail).toContainText("external-reviewer");
    await assertNoLayoutOverflow(page, "Tasks after Jira-style multi-assignee batch create");
  });

  test("Edit task saves only what was changed in it, and reports a task deleted meanwhile instead of creating it again", async ({
    page,
    freshAdi,
  }) => {
    const created = await freshAdi.api<{ tasks: { id: string }[] }>("/api/tasks/create", {
      title: "Fix teh typo",
      details: "First notes",
    });
    const id = created.data!.tasks[0].id;
    await page.goto(`${freshAdi.origin}/tasks/${id}`);

    const detail = page.locator('[data-region="task-detail"]');
    const formDialog = page.locator('[data-slot="task-form-dialog"]');
    const summary = formDialog.getByPlaceholder("What needs doing?");
    const submit = formDialog.locator('[data-slot="task-form-submit"]');
    const openEdit = async () => {
      await detail.locator('[data-slot="task-more-actions"]').click();
      await page.getByRole("menuitem", { name: /Edit task/i }).click();
      await expect(formDialog).toBeVisible();
    };

    // An agent rewrites the details while the dialog is open; the page behind it shows them.
    await openEdit();
    await freshAdi.api("/api/tasks/update", { id, details: "The agent's notes" });
    await expect(detail).toContainText("The agent's notes");
    await summary.fill("Fix the typo");
    await submit.click();
    await expect(formDialog).toHaveCount(0);
    await expect(detail.getByRole("heading", { name: "Fix the typo" })).toBeVisible();
    expect((await freshAdi.api("/api/tasks")).data).toMatchObject({
      tasks: [{ id, title: "Fix the typo", details: "The agent's notes" }],
    });

    // The task is deleted while the dialog is open; the page behind it has dropped it.
    await openEdit();
    await freshAdi.api("/api/tasks/delete", { id });
    await expect(page.locator('[data-slot="task-row"]')).toHaveCount(0);
    await summary.fill("Fix the typo again");
    await submit.click();
    await expect(formDialog.getByRole("alert")).toContainText(id);
    await expect(summary).toHaveValue("Fix the typo again");
    expect((await freshAdi.api("/api/tasks")).data).toEqual({ tasks: [] });
  });
});
