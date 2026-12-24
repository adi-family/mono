import { expect, test } from "./fixtures";
import { assertNoLayoutOverflow } from "./ux-audit";

test.describe("Navigation, legacy redirects & secondary surfaces — isolated adi-app instance", () => {
  test("redirects legacy /extended/* routes and trailing slashes to canonical routes", async ({
    page,
    freshAdi,
  }) => {
    const redirects: Array<{ from: string; expected: RegExp }> = [
      { from: "/extended/tasks", expected: /\/tasks$/ },
      { from: "/extended/knowledge", expected: /\/knowledge$/ },
      { from: "/extended/agents", expected: /\/settings\/agents$/ },
      { from: "/extended/agents/new", expected: /\/settings\/agents\?new=1$/ },
      { from: "/extended/secrets", expected: /\/settings\/secrets$/ },
      { from: "/extended/analytics", expected: /\/analytics$/ },
      { from: "/extended/marketplace", expected: /\/marketplace$/ },
      { from: "/extended/settings/fleet", expected: /\/settings\/users$/ },
      { from: "/extended/meta", expected: /\/setup$/ },
      { from: "/tasks/", expected: /\/tasks$/ },
    ];

    for (const { from, expected } of redirects) {
      await page.goto(`${freshAdi.origin}${from}`);
      await expect(page).toHaveURL(expected);
      await expect(page.locator("main").first()).toBeVisible();
    }
  });

  test("renders 404 NotFound page for unknown routes and invalid settings sections with recovery links", async ({
    page,
    freshAdi,
  }) => {
    await page.goto(`${freshAdi.origin}/does-not-exist/abc`);
    const notFound = page.locator('[data-slot="not-found-page"]');
    await expect(notFound).toBeVisible();
    await expect(notFound).toContainText("Page not found");
    await expect(notFound).toContainText("/does-not-exist/abc");
    await assertNoLayoutOverflow(page, "404 Not Found page");

    // Clicking Home recovery link navigates cleanly to /.
    await notFound.getByRole("link", { name: "Home" }).click();
    await expect(page).toHaveURL(/\/$/);
    await expect(page.locator("main").first()).toBeVisible();

    // Unknown settings section shows an alert with recovery link.
    await page.goto(`${freshAdi.origin}/settings/nonexistent-section`);
    await expect(page.getByRole("alert")).toContainText("No such settings section");
    await assertNoLayoutOverflow(page, "Unknown settings section");
  });

  test("visits secondary surfaces (Analytics, Events, Live Graph, Marketplace, Settings sections) cleanly", async ({
    page,
    freshAdi,
  }) => {
    const routes = [
      { path: "/analytics", label: "Analytics" },
      { path: "/events", label: "Events" },
      { path: "/live-graph", label: "Live Graph" },
      { path: "/marketplace", label: "Marketplace" },
      { path: "/settings/triggers", label: "Settings / Triggers" },
      { path: "/settings/workflows", label: "Settings / Workflows" },
      { path: "/settings/tools", label: "Settings / Tools" },
      { path: "/settings/database", label: "Settings / Database" },
      { path: "/settings/embedding-backends", label: "Settings / Embedding backends" },
      { path: "/settings/hive", label: "Settings / Hive" },
      { path: "/settings/ports", label: "Settings / Ports" },
      { path: "/settings/mesh", label: "Settings / Mesh" },
      { path: "/settings/mcp-access", label: "Settings / MCP Access" },
      { path: "/settings/home", label: "Settings / Home desktop" },
      { path: "/settings/usage-events", label: "Settings / Usage events" },
      { path: "/settings/control-panel", label: "Settings / Control panel" },
    ];

    for (const route of routes) {
      await page.goto(`${freshAdi.origin}${route.path}`);
      await expect(page.locator("main").first()).toBeVisible();
      await assertNoLayoutOverflow(page, route.label);
    }
  });

  test("keeps the typed message in the embedded messenger when it cannot be sent", async ({
    page,
    freshAdi,
  }) => {
    // The address names an agent, which enables the composer, and there is no such agent to start.
    await page.goto(`${freshAdi.origin}/embed/messenger?agent=nobody`);
    const composer = page.locator('[data-slot="chat-composer-input"]');
    await composer.click();
    await page.keyboard.type("Please check the release notes.");
    await page.keyboard.press("Enter");

    await expect(page.getByRole("alert")).toHaveText("no such agent: nobody");
    await expect(composer).toHaveText("Please check the release notes.");
  });

  test("renders the animated ADI hex PageLoader while a lazy route chunk is loading", async ({
    page,
    freshAdi,
  }) => {
    let releaseChunk!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseChunk = resolve;
    });

    // Delay the lazy Tasks route bundle so ShowcaseLayout's Suspense PageLoader is displayed.
    await page.route("**/assets/Tasks-*.js", async (route) => {
      await gate;
      await route.continue();
    });

    await page.goto(`${freshAdi.origin}/tasks`, { waitUntil: "domcontentloaded" });
    const loader = page.locator('[data-slot="page-loader"]');
    await expect(loader).toBeVisible();
    await expect(loader).toContainText("Loading…");
    await expect(loader.locator("svg .adi-hex-top").first()).toBeAttached();
    await expect(loader.locator("svg .adi-hex-right").first()).toBeAttached();
    await expect(loader.locator("svg .adi-hex-left").first()).toBeAttached();
    await assertNoLayoutOverflow(page, "Route Suspense animated PageLoader");

    releaseChunk();
    await expect(loader).toHaveCount(0);
    await expect(page.locator('[data-slot="task-new"]')).toBeVisible();
  });
});
