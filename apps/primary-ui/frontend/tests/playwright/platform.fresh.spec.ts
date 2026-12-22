import { expect, test } from "./fixtures";
import { assertNoLayoutOverflow } from "./ux-audit";

test.describe("Core ADI Platform — fresh isolated adi-app instance", () => {
  test("navigates primary surfaces with zero console/5xx errors and zero layout overflow", async ({
    page,
    freshAdi,
  }) => {
    const routes = [
      { path: "/", label: "Home" },
      { path: "/tasks", label: "Tasks" },
      { path: "/knowledge", label: "Knowledge" },
      { path: "/files", label: "Files" },
      { path: "/settings/agents", label: "Settings / Agents" },
      { path: "/settings/llm-backends", label: "Settings / LLM Backends" },
      { path: "/settings/secrets", label: "Settings / Secrets" },
      { path: "/settings/software", label: "Settings / Software" },
      { path: "/settings/projects", label: "Settings / Projects" },
    ];

    for (const route of routes) {
      await page.goto(`${freshAdi.origin}${route.path}`);
      await expect(page.locator("main").first()).toBeVisible();
      await assertNoLayoutOverflow(page, route.label);
    }
  });

  test("creates and persists a real task on the isolated instance", async ({ page, freshAdi }) => {
    await page.goto(`${freshAdi.origin}/tasks`);
    await expect(page.locator("main").first()).toBeVisible();

    const addRes = await freshAdi.api("/api/tasks/create", {
      title: "Playwright isolated task persistence check",
    });
    expect(addRes.status).toBe(200);

    await page.reload();
    await expect(
      page.getByRole("heading", { name: "Playwright isolated task persistence check" }),
    ).toBeVisible();
    await assertNoLayoutOverflow(page, "Tasks with created task");
  });
});
