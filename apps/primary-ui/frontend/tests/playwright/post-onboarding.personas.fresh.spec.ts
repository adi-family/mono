import { expect, test } from "./fixtures";
import { assertNoLayoutOverflow } from "./ux-audit";

async function readComposerText(page: import("@playwright/test").Page): Promise<string> {
  return page.locator('[data-slot="chat-composer-input"]').evaluate((el) => {
    if ("value" in el && typeof (el as HTMLTextAreaElement).value === "string") {
      return (el as HTMLTextAreaElement).value;
    }
    return el.textContent ?? "";
  });
}

test.describe("Post-onboarding user personas — primary agent, quick actions & Find agent hint", () => {
  test("Persona: Developer migrating from existing Claude Code & Codex sees Migrate quick actions, auto-starred adi-agent, and dismissible Find agent arrow", async ({
    page,
    startAdi,
  }) => {
    const adi = await startAdi({ installedClis: ["claude", "codex"] });
    await adi.seedClaudeLogin({ email: "dev@example.com", organizationType: "claude_max" });
    await adi.seedCodexLogin({ email: "dev@example.com", plan: "plus" });
    await adi.seedClaudeSessions({ count: 3 });
    await adi.seedCodexSessions({ count: 2 });

    // Confirm /api/meta detects prior Claude Code & Codex sessions.
    const metaBefore = await adi.api<{
      detected_migration_sources?: Array<{ tool: string; session_count: number }>;
    }>("/api/meta");
    expect(metaBefore.status).toBe(200);
    expect(metaBefore.data?.detected_migration_sources?.map((s) => s.tool)).toEqual([
      "claude-code",
      "codex",
    ]);

    // Complete 1-click onboarding -> lands on /chats with adi-agent auto-starred.
    await page.goto(`${adi.origin}/setup`);
    await page.locator('[data-slot="onboarding-continue"]').click();
    await expect(page).toHaveURL(/\/chats/);

    // Verify server persisted auto-favorite for adi-agent and seen_find_agent: false.
    const userCfg = await adi.api<{ featured_agents: string[]; seen_find_agent: boolean }>(
      "/api/user/me/config",
    );
    expect(userCfg.status).toBe(200);
    expect(userCfg.data?.featured_agents).toEqual(["adi-agent"]);
    expect(userCfg.data?.seen_find_agent).toBe(false);

    // Lands directly in adi-agent chat (NOT the empty NoStarredAgentsGuide blocker!).
    await expect(page.locator('[data-empty="no-starred-agents"]')).toHaveCount(0);
    await expect(page.locator('[data-slot="primary-agent-badge"]')).toContainText("Primary agent");

    // Both migration quick actions + all core quick actions appear.
    const panel = page.locator('[data-slot="primary-agent-quick-actions"]');
    await expect(panel).toBeVisible();
    await expect(panel.locator('[data-action-id="migrate-claude-code"]')).toBeVisible();
    await expect(panel.locator('[data-action-id="migrate-codex"]')).toBeVisible();
    await expect(panel.locator('[data-action-id="import-project"]')).toBeVisible();
    await expect(panel.locator('[data-action-id="create-project"]')).toBeVisible();
    await expect(panel.locator('[data-action-id="create-app"]')).toBeVisible();
    await expect(panel.locator('[data-action-id="browse-marketplace"]')).toBeVisible();

    // Find agent hint arrow is visible until the user clicks "Find agent or user".
    await expect(page.locator('[data-slot="app-find-agent-arrow"]')).toBeVisible();
    await assertNoLayoutOverflow(page, "Post-onboarding migrating developer on /chats");

    // Clicking "Migrate from Claude Code" pastes the prompt into the chat composer and focuses it.
    await panel.locator('[data-action-id="migrate-claude-code"]').click();
    await expect.poll(() => readComposerText(page)).toMatch(/migrate my setup from Claude Code/i);
    await expect(page.locator('[data-slot="chat-composer-input"]')).toBeFocused();

    // Clicking "Migrate from Codex" updates the composer with the Codex migration prompt.
    await panel.locator('[data-action-id="migrate-codex"]').click();
    await expect.poll(() => readComposerText(page)).toMatch(/migrate my setup from Codex/i);

    // Clicking "Find agent or user" opens the dialog, hides the arrow, and persists seen_find_agent.
    await page.locator('[data-slot="app-find-agent"]').click();
    await expect(page.locator('[data-slot="find-agent-dialog"]')).toBeVisible();
    await expect(page.locator('[data-slot="app-find-agent-arrow"]')).toHaveCount(0);

    await expect
      .poll(async () => {
        const cfg = await adi.api<{ seen_find_agent: boolean }>("/api/user/me/config");
        return cfg.data?.seen_find_agent;
      })
      .toBe(true);

    // Reload -> Find agent arrow stays gone and adi-agent stays starred.
    await page.reload();
    await expect(page.locator('[data-slot="primary-agent-badge"]')).toBeVisible();
    await expect(page.locator('[data-slot="app-find-agent-arrow"]')).toHaveCount(0);
    await assertNoLayoutOverflow(page, "Post-onboarding /chats after dismissing Find agent arrow");
  });

  test("Persona: Fresh server user who installs Claude Code during /setup does NOT see Migrate actions and can use Create/Import + Marketplace", async ({
    page,
    startAdi,
  }) => {
    const adi = await startAdi({ installedClis: [] });

    // Inline /setup: install Claude Code freshly on an empty server + pair OAuth.
    await page.goto(`${adi.origin}/setup`);
    await page.locator('[data-slot="onboarding-mode-subscription"]').click();
    await page.locator('[data-slot="onboarding-install-cli"]').click();
    await expect(page.locator('[data-slot="onboarding-auth-link"]')).toBeVisible();
    await page.locator('[data-slot="onboarding-auth-code-input"]').fill("fresh-server-code-123");
    await page.locator('[data-slot="onboarding-auth-code-submit"]').click();
    await expect(page.locator('[data-slot="onboarding-oauth-connected"]')).toBeVisible();
    await page.locator('[data-slot="onboarding-continue"]').click();
    await expect(page).toHaveURL(/\/chats/);

    // No prior Claude/Codex sessions exist on disk -> NO migration actions proposed.
    const panel = page.locator('[data-slot="primary-agent-quick-actions"]');
    await expect(panel).toBeVisible();
    await expect(panel.locator('[data-action-id="migrate-claude-code"]')).toHaveCount(0);
    await expect(panel.locator('[data-action-id="migrate-codex"]')).toHaveCount(0);

    // Core quick actions work: Import project & Create app paste prompts into adi-agent composer.
    await panel.locator('[data-action-id="import-project"]').click();
    await expect.poll(() => readComposerText(page)).toMatch(/import an existing project/i);

    await panel.locator('[data-action-id="create-app"]').click();
    await expect.poll(() => readComposerText(page)).toMatch(/create a new ADI app/i);
    await assertNoLayoutOverflow(page, "Fresh server user on /chats");

    // Browse Marketplace opens the Marketplace page directly with styles already loaded (zero FOUC).
    await panel.locator('[data-action-id="browse-marketplace"]').click();
    await expect(page).toHaveURL(/\/marketplace/);
    await expect(page.locator("main.adi-store")).toBeVisible();
    await expect(page.locator("main.adi-store .st-controls")).toHaveCSS("display", "flex");
    await assertNoLayoutOverflow(page, "Fresh server user navigated to Marketplace");
  });

  test("Persona: First-time user on empty Home uses quick actions to launch adi-agent chat or open Marketplace", async ({
    page,
    startAdi,
  }) => {
    const adi = await startAdi({ installedClis: ["claude"] });
    await adi.seedClaudeLogin({ email: "builder@example.com", organizationType: "claude_pro" });

    // Finish onboarding first, then open Home (0 apps installed).
    await page.goto(`${adi.origin}/setup`);
    await page.locator('[data-slot="onboarding-continue"]').click();
    await expect(page).toHaveURL(/\/chats/);

    await page.goto(`${adi.origin}/`);
    const homePanel = page.locator(
      '[data-slot="primary-agent-quick-actions"][data-variant="home"]',
    );
    await expect(homePanel).toBeVisible();
    await expect(homePanel).toContainText("adi-agent");
    await expect(homePanel.locator('[data-action-id="migrate-claude-code"]')).toHaveCount(0);
    await assertNoLayoutOverflow(page, "Empty Home quick actions");

    // Clicking "Create a project" from Home opens /chats?agent=adi-agent with the draft pasted & focused.
    await homePanel.locator('[data-action-id="create-project"]').click();
    await expect(page).toHaveURL(/\/chats/);
    await expect.poll(() => readComposerText(page)).toMatch(/create a new project/i);
    await expect(page.locator('[data-slot="chat-composer-input"]')).toBeFocused();

    // Returning to Home and clicking "Browse Marketplace" opens /marketplace directly.
    await page.goto(`${adi.origin}/`);
    await expect(homePanel).toBeVisible();
    await homePanel.locator('[data-action-id="browse-marketplace"]').click();
    await expect(page).toHaveURL(/\/marketplace/);
    await expect(page.locator("main.adi-store")).toBeVisible();
    await expect(page.locator("main.adi-store .st-controls")).toHaveCSS("display", "flex");
    await assertNoLayoutOverflow(page, "Home -> Marketplace");
  });

  test("Persona: New user on an existing multi-agent machine is NOT auto-starred and sees NoStarredAgentsGuide + Find agent arrow", async ({
    page,
    startAdi,
  }) => {
    const adi = await startAdi({ installedClis: ["claude"] });
    await adi.seedClaudeLogin({ email: "team@example.com", organizationType: "claude_team" });

    // Seed two agents before the user ever visits /chats (not a fresh single-agent install).
    const savePrimary = await adi.api("/api/agents/save", {
      name: "adi-agent",
      backend: "harness:claude-sdk",
    });
    expect(savePrimary.status).toBe(200);
    const saveSecond = await adi.api("/api/agents/save", {
      name: "code-reviewer",
      backend: "harness:claude-sdk",
    });
    expect(saveSecond.status).toBe(200);

    await page.goto(`${adi.origin}/chats`);

    // Must NOT auto-favorite adi-agent when other agents already exist.
    const userCfg = await adi.api<{ featured_agents: string[]; seen_find_agent: boolean }>(
      "/api/user/me/config",
    );
    expect(userCfg.data?.featured_agents).toEqual([]);
    expect(userCfg.data?.seen_find_agent).toBe(false);

    // Full NoStarredAgentsGuide + arrow pointing to Find agent are shown.
    await expect(page.locator('[data-empty="no-starred-agents"]')).toBeVisible();
    await expect(page.locator('[data-slot="app-empty-find-agent-arrow"]')).toBeVisible();
    await assertNoLayoutOverflow(page, "Multi-agent machine NoStarredAgentsGuide");

    // User clicks Find agent -> stars code-reviewer -> guide & arrows disappear and stay gone on reload.
    await page.locator('[data-slot="app-find-agent"]').click();
    const dialog = page.locator('[data-slot="find-agent-dialog"]');
    await expect(dialog).toBeVisible();
    await dialog.getByRole("button", { name: "Star code-reviewer" }).click();
    await page.keyboard.press("Escape");

    await expect(page.locator('[data-empty="no-starred-agents"]')).toHaveCount(0);
    await expect(page.locator('[data-slot="app-find-agent-arrow"]')).toHaveCount(0);

    await page.reload();
    await expect(page.locator('[data-empty="no-starred-agents"]')).toHaveCount(0);
    await expect(page.locator('[data-slot="app-find-agent-arrow"]')).toHaveCount(0);
  });

  test("Persona: Fresh user who explicitly unstars adi-agent keeps it unstarred across reloads", async ({
    page,
    startAdi,
  }) => {
    const adi = await startAdi({ installedClis: ["claude"] });
    await adi.seedClaudeLogin({ email: "solo@example.com", organizationType: "claude_pro" });

    // Finish onboarding -> adi-agent auto-starred.
    await page.goto(`${adi.origin}/setup`);
    await page.locator('[data-slot="onboarding-continue"]').click();
    await expect(page).toHaveURL(/\/chats/);
    await expect(page.locator('[data-slot="primary-agent-badge"]')).toBeVisible();

    // Open Find agent and unstar adi-agent.
    await page.locator('[data-slot="app-find-agent"]').click();
    const dialog = page.locator('[data-slot="find-agent-dialog"]');
    await expect(dialog).toBeVisible();
    await dialog.getByRole("button", { name: "Unstar adi-agent" }).click();
    await page.keyboard.press("Escape");

    await expect(page.locator('[data-empty="no-starred-agents"]')).toBeVisible();

    // Reload -> adi-agent must stay unstarred (user's choice persisted).
    await page.reload();
    await expect(page.locator('[data-empty="no-starred-agents"]')).toBeVisible();
    const userCfg = await adi.api<{ featured_agents: string[]; seen_find_agent: boolean }>(
      "/api/user/me/config",
    );
    expect(userCfg.data?.featured_agents).toEqual([]);
    expect(userCfg.data?.seen_find_agent).toBe(true);
  });
});
