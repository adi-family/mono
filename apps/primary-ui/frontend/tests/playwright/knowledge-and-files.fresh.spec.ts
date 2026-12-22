import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { expect, test } from "./fixtures";
import { assertNoLayoutOverflow } from "./ux-audit";

test.describe("Knowledge & Files — isolated adi-app instance", () => {
  test("creates a knowledge base, adds/edits/searches/deletes notes, and persists URL state across reloads", async ({
    page,
    freshAdi,
  }) => {
    // Configure the built-in zero-network `hash` embedding backend so note creation and
    // similarity/semantic search run instantaneously in the isolated store.
    const saveEmbed = await freshAdi.api("/api/embeddings/backends/save", {
      id: "hash",
      runtime: "hash",
      model: "hash-bow-256",
      dimensions: 256,
    });
    expect(saveEmbed.status).toBe(200);
    const assignEmbed = await freshAdi.api("/api/embeddings/settings", {
      assignments: { indexer: "hash", knowledge: "hash", facts: "hash" },
    });
    expect(assignEmbed.status).toBe(200);

    await page.goto(`${freshAdi.origin}/knowledge`);
    await expect(page.locator('[data-region="knowledge-bases"]')).toBeVisible();
    await assertNoLayoutOverflow(page, "Knowledge empty home");

    // 1. Create a new global knowledge base via the sidebar button.
    await page.locator('[data-slot="knowledge-new-base-sidebar"]').click();
    const baseDialog = page.locator('[data-slot="knowledge-base-dialog"]');
    await expect(baseDialog).toBeVisible();
    await baseDialog.getByPlaceholder("runbooks").fill("runbooks");
    await baseDialog
      .getByPlaceholder("What belongs in this base (optional)")
      .fill("Operational procedures and incident checklists");
    await baseDialog.locator('[data-slot="knowledge-base-submit"]').click();
    await expect(baseDialog).toHaveCount(0);

    // Base appears in sidebar and URL updates with ?base=...
    const baseItem = page.locator('[data-slot="knowledge-base-item"]', { hasText: "runbooks" });
    await expect(baseItem).toBeVisible();
    await baseItem.click();
    await expect(page).toHaveURL(/\/knowledge\?base=/);

    // 2. Create a note inside the new base.
    await page.locator('[data-slot="knowledge-new-note"]').click();
    const noteDialog = page.locator('[data-slot="knowledge-note-dialog"]');
    await expect(noteDialog).toBeVisible();
    await noteDialog.getByPlaceholder("Short, descriptive title").fill("Zero-downtime deploy");
    await noteDialog
      .getByPlaceholder(/Write the note in Markdown/i)
      .fill("## Steps\n\n1. Run smoke checks\n2. Cut over traffic cleanly.");
    await noteDialog.getByPlaceholder("ops, billing, runbook").fill("ops, deploy");
    await noteDialog.locator('[data-slot="knowledge-note-submit"]').click();
    await expect(noteDialog).toHaveCount(0);

    // Note appears in notes list and detail pane renders its markdown & tags.
    const noteRow = page.locator('[data-slot="knowledge-note-row"]', {
      hasText: "Zero-downtime deploy",
    });
    await expect(noteRow).toBeVisible();
    await noteRow.click();

    const detailPane = page
      .locator('section[aria-label="Note"], article[aria-label="Note"], [aria-label="Note"]')
      .first();
    await expect(detailPane).toContainText("Zero-downtime deploy");
    await expect(detailPane).toContainText("Run smoke checks");
    await expect(page).toHaveURL(/note=/);
    await assertNoLayoutOverflow(page, "Knowledge note detail");

    // 3. Edit the note and verify persistence across reload.
    await page.locator('[data-slot="knowledge-edit-note"]').click();
    await expect(noteDialog).toBeVisible();
    await noteDialog.getByPlaceholder("Short, descriptive title").fill("Zero-downtime deploy v2");
    await noteDialog.locator('[data-slot="knowledge-note-submit"]').click();
    await expect(noteDialog).toHaveCount(0);
    await expect(detailPane).toContainText("Zero-downtime deploy v2");

    await page.reload();
    await expect(detailPane).toContainText("Zero-downtime deploy v2");

    // 4. Filter within the base search box.
    const baseSearch = page.getByLabel("Search in this knowledge base");
    await baseSearch.fill("unmatched-query-xyz");
    await expect(page.locator('[data-slot="knowledge-note-row"]')).toHaveCount(0);
    await page.getByRole("button", { name: "Clear base search" }).click();
    await expect(page.locator('[data-slot="knowledge-note-row"]')).toHaveCount(1);

    // 5. Delete the note via More actions menu + confirm dialog.
    await detailPane.getByRole("button", { name: "More actions" }).click();
    await page.getByRole("menuitem", { name: /Delete/i }).click();
    await page.getByRole("button", { name: "Delete note" }).click();
    await expect(page.locator('[data-slot="knowledge-note-row"]')).toHaveCount(0);
  });

  test("browses directories, edits and saves a text file with diff/undo, and rejects invalid store paths", async ({
    page,
    freshAdi,
  }) => {
    // Seed a directory and files inside the isolated ADI store.
    const docsDir = join(freshAdi.storeDir, "docs");
    await mkdir(docsDir, { recursive: true });
    const filePath = join(docsDir, "guide.txt");
    await writeFile(filePath, "Line one\nLine two\n", "utf8");
    await writeFile(join(docsDir, "config.json"), '{"env":"test"}\n', "utf8");

    // 1. Open /files empty state and reject a path traversal attempt.
    await page.goto(`${freshAdi.origin}/files`);
    const filesPage = page.locator('[data-slot="files-page"]');
    await expect(filesPage).toBeVisible();
    const pathInput = filesPage.locator('[data-slot="files-empty-path-input"]');
    await pathInput.fill("../outside.txt");
    await filesPage.getByRole("button", { name: "Open", exact: true }).click();
    await expect(filesPage.getByRole("alert")).toContainText("Path must stay inside the ADI store");

    // 2. Open the seeded text file directly via the quick path form.
    await pathInput.fill("docs/guide.txt");
    await filesPage.getByRole("button", { name: "Open", exact: true }).click();
    await expect(page).toHaveURL(/\/files\?path=docs%2Fguide\.txt|\/files\/docs\/guide\.txt/);
    await expect(page.locator('[data-slot="files-breadcrumbs"]')).toContainText("guide.txt");

    // 3. Edit text, inspect Unsaved & Diff, Undo/Redo, then Save to disk.
    const editor = page.locator('[data-slot="code-editor-input"]');
    await expect(editor).toBeVisible();
    await expect(editor).toHaveValue("Line one\nLine two\n");

    await editor.fill("Line one\nLine two\nLine three saved\n");
    await expect(page.locator('[data-slot="files-status"]')).toContainText("Unsaved");
    await expect(page.locator('[data-slot="files-save"]')).toBeEnabled();

    // Undo reverts the edit; Redo restores it.
    await page.locator('[data-slot="files-undo"]').click();
    await expect(editor).toHaveValue("Line one\nLine two\n");
    await page.locator('[data-slot="files-redo"]').click();
    await expect(editor).toHaveValue("Line one\nLine two\nLine three saved\n");

    // Switch to Diff view via the mode switcher to confirm diff renders cleanly.
    await page.locator('[data-slot="files-mode-switcher"] [data-mode="diff"]').click();
    await expect(page.locator('[data-slot="file-diff-range-bar"]')).toBeVisible();
    await assertNoLayoutOverflow(page, "Files diff view");

    // Return to Raw editor and Save to disk.
    await page.locator('[data-slot="files-mode-switcher"] [data-mode="raw"]').click();
    await page.locator('[data-slot="files-save"]').click();
    await expect(page.locator('[data-slot="files-save"]')).toBeDisabled();

    // Verify exact content persisted to disk and survives page reload.
    await expect
      .poll(() => readFile(filePath, "utf8"))
      .toBe("Line one\nLine two\nLine three saved\n");
    await page.reload();
    await expect(page.locator('[data-slot="code-editor-input"]')).toHaveValue(
      "Line one\nLine two\nLine three saved\n",
    );
    await assertNoLayoutOverflow(page, "Files editor after reload");

    // 4. Open the JSON file via direct URL and verify it renders cleanly.
    await page.goto(`${freshAdi.origin}/files/docs/config.json`);
    await expect(page.locator('[data-slot="files-breadcrumbs"]')).toContainText("config.json");
    await assertNoLayoutOverflow(page, "Files JSON view");
  });
});
