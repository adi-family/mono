import { expect, test } from "./fixtures";
import {
  assertNoLayoutOverflow,
  assertOnboardingClarity,
  assertVisibleFieldBudget,
  assertWarmReloadInstant,
} from "./ux-audit";

test.describe("Onboarding (/setup) — fresh isolated adi-app instance", () => {
  test("nothing detected on machine: API-key onboarding persists encrypted secret and adi-agent", async ({
    page,
    startAdi,
  }) => {
    const adi = await startAdi({ installedClis: [] });

    // Confirm real Rust /api/software and /api/meta report zero installed AI CLIs and zero logins.
    const sw = await adi.api<{ installs: Array<{ category: string; available: boolean }> }>(
      "/api/software",
    );
    expect(sw.status).toBe(200);
    expect(sw.data?.installs.filter((i) => i.available)).toEqual([]);

    const metaBefore = await adi.api<{ agent: unknown; detected_accounts?: unknown[] }>(
      "/api/meta",
    );
    expect(metaBefore.status).toBe(200);
    expect(metaBefore.data?.agent).toBeNull();
    expect(metaBefore.data?.detected_accounts ?? []).toEqual([]);

    await page.goto(`${adi.origin}/setup`);
    await expect(page.locator('[data-slot="onboarding-wizard"]')).toBeVisible();
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(
      "Connect an AI provider to ADI",
    );
    await expect(page.locator('[data-slot="onboarding-progress"]')).toContainText("Step 1 of 1");

    await assertOnboardingClarity(page, { maxChoices: 3, expectFocusedChrome: true });
    await assertVisibleFieldBudget(page, 1, "empty machine API key view");
    await assertNoLayoutOverflow(page, "empty machine API key view");

    await expect(page.locator('[data-slot="onboarding-data-flow"]')).toHaveText(
      "Your key stays encrypted on this computer. Prompts and the files agents use are sent to Anthropic.",
    );

    await page.locator('main input[type="password"]').fill("sk-ant-playwright-empty-machine");
    await page.locator('[data-slot="onboarding-continue"]').click();
    await expect(page).toHaveURL(/\/chats/);

    const secrets = await adi.api<{ secrets: Array<{ name: string }> }>("/api/secrets");
    expect(secrets.status).toBe(200);
    expect(secrets.data?.secrets.some((s) => s.name === "ANTHROPIC_API_KEY")).toBe(true);

    const metaAfter = await adi.api<{ agent?: { name: string; backend: string } }>("/api/meta");
    expect(metaAfter.data?.agent?.name).toBe("adi-agent");
    expect(metaAfter.data?.agent?.backend).toBe("harness:adi");
  });

  test("Claude Code CLI installed (with login metadata): 1-click setup persists harness:claude-sdk", async ({
    page,
    startAdi,
  }) => {
    const adi = await startAdi({ installedClis: ["claude"] });
    await adi.seedClaudeLogin({ email: "ihor@example.com", organizationType: "claude_max" });

    const sw = await adi.api<{ installs: Array<{ category: string; available: boolean }> }>(
      "/api/software",
    );
    expect(sw.data?.installs.map((i) => i.category)).toEqual(["claude-code"]);

    await page.goto(`${adi.origin}/setup`);
    await expect(page.locator('[data-slot="onboarding-wizard"]')).toBeVisible();

    await assertVisibleFieldBudget(page, 0, "Claude CLI detected view");
    await assertOnboardingClarity(page, { maxChoices: 1, expectFocusedChrome: true });
    await assertNoLayoutOverflow(page, "Claude CLI detected view");

    await expect(page.getByRole("heading", { level: 1 })).toHaveText(
      "Run ADI with your Claude account",
    );
    await expect(page.locator('[data-slot="onboarding-account-identity"]')).toContainText("Claude");
    await expect(page.locator('[data-slot="onboarding-account-identity"]')).toContainText(
      "ihor@example.com",
    );
    await expect(page.locator('[data-slot="onboarding-account-identity"]')).toContainText(
      "Max plan",
    );
    await expect(page.locator('[data-slot="onboarding-data-flow"]')).toHaveText(
      "Your login stays on this computer. Prompts and the files agents use are sent to Anthropic.",
    );

    await page.locator('[data-slot="onboarding-continue"]').click();
    await expect(page).toHaveURL(/\/chats/);

    const metaAfter = await adi.api<{ agent?: { name: string; backend: string } }>("/api/meta");
    expect(metaAfter.data?.agent?.name).toBe("adi-agent");
    expect(metaAfter.data?.agent?.backend).toBe("harness:claude-sdk");
  });

  test("Antigravity CLI (agy) installed: auto-detects Google Gemini and persists process:antigravity", async ({
    page,
    startAdi,
  }) => {
    const adi = await startAdi({ installedClis: ["agy"] });

    const sw = await adi.api<{ installs: Array<{ category: string; available: boolean }> }>(
      "/api/software",
    );
    expect(sw.data?.installs.map((i) => i.category)).toEqual(["antigravity"]);

    await page.goto(`${adi.origin}/setup`);
    await expect(page.locator('[data-slot="onboarding-wizard"]')).toBeVisible();

    await assertVisibleFieldBudget(page, 0, "Antigravity CLI detected view");
    await assertOnboardingClarity(page, { maxChoices: 1, expectFocusedChrome: true });
    await assertNoLayoutOverflow(page, "Antigravity CLI detected view");

    await expect(page.getByRole("heading", { level: 1 })).toHaveText(
      "Run ADI with your Google Gemini account",
    );
    await expect(page.locator('[data-slot="onboarding-account-identity"]')).toHaveText(
      "Google Gemini",
    );
    await expect(page.locator('[data-slot="provider-mark"]')).toHaveAttribute(
      "data-provider-icon",
      "antigravity",
    );
    await expect(page.locator('[data-slot="onboarding-data-flow"]')).toHaveText(
      "Your login stays on this computer. Prompts and the files agents use are sent to Google.",
    );

    await page.locator('[data-slot="onboarding-continue"]').click();
    await expect(page).toHaveURL(/\/chats/);

    const metaAfter = await adi.api<{ agent?: { name: string; backend: string } }>("/api/meta");
    expect(metaAfter.data?.agent?.name).toBe("adi-agent");
    expect(metaAfter.data?.agent?.backend).toBe("process:antigravity");
  });

  test("Codex CLI installed (with ChatGPT login): auto-detects email + plan and persists process:codex", async ({
    page,
    startAdi,
  }) => {
    const adi = await startAdi({ installedClis: ["codex"] });
    await adi.seedCodexLogin({ email: "ihor@withadi.dev", plan: "plus" });

    const sw = await adi.api<{ installs: Array<{ category: string; available: boolean }> }>(
      "/api/software",
    );
    expect(sw.data?.installs.map((i) => i.category)).toEqual(["codex"]);

    await page.goto(`${adi.origin}/setup`);
    await expect(page.locator('[data-slot="onboarding-wizard"]')).toBeVisible();

    await assertVisibleFieldBudget(page, 0, "Codex CLI detected view");
    await assertOnboardingClarity(page, { maxChoices: 1, expectFocusedChrome: true });
    await assertNoLayoutOverflow(page, "Codex CLI detected view");

    await expect(page.getByRole("heading", { level: 1 })).toHaveText(
      "Run ADI with your ChatGPT account",
    );
    await expect(page.locator('[data-slot="onboarding-account-identity"]')).toContainText(
      "ihor@withadi.dev",
    );
    await expect(page.locator('[data-slot="onboarding-account-identity"]')).toContainText(
      "Plus plan",
    );
    await expect(page.locator('[data-slot="onboarding-data-flow"]')).toHaveText(
      "Your login stays on this computer. Prompts and the files agents use are sent to OpenAI.",
    );

    await page.locator('[data-slot="onboarding-continue"]').click();
    await expect(page).toHaveURL(/\/chats/);

    const metaAfter = await adi.api<{ agent?: { name: string; backend: string } }>("/api/meta");
    expect(metaAfter.data?.agent?.name).toBe("adi-agent");
    expect(metaAfter.data?.agent?.backend).toBe("process:codex");
  });

  test("all supported CLIs + long backend label: switcher lists all detected accounts cleanly and reconfigure warm-reloads", async ({
    page,
    startAdi,
  }) => {
    const adi = await startAdi({ installedClis: ["claude", "agy", "codex"] });
    await adi.seedClaudeLogin({ email: "ihor@example.com", organizationType: "claude_max" });
    await adi.seedCodexLogin({ email: "ihor@withadi.dev", plan: "plus" });

    // Seed a realistic 88-char backend label through the real API to verify zero card/button overflow.
    const longLabel =
      "Claude Code — ADI Corp login (~/.claude-adi-corp); needs CLAUDE_CONFIG_DIR set on the agent";
    const savedBackend = await adi.api("/api/llm/backends/save", {
      id: "adi-corp-long",
      label: longLabel,
      kind: "single",
      runtime: "harness:claude-sdk",
      model: "claude-sonnet-4-6",
    });
    expect(savedBackend.status).toBe(200);

    await page.goto(`${adi.origin}/setup`);
    await expect(page.locator('[data-slot="onboarding-wizard"]')).toBeVisible();
    await assertVisibleFieldBudget(page, 0, "multi-CLI default view");
    await assertNoLayoutOverflow(page, "multi-CLI hero card with long backend label");

    // Expand switcher: all 3 detected CLIs + saved backend appear inside the card with zero overflow.
    await page.locator('[data-slot="onboarding-switch-provider"]').click();
    const switcher = page.locator('[data-slot="onboarding-provider-switcher"]');
    await expect(switcher).toBeVisible();
    await expect(switcher.locator('[data-option-id="claude-sdk"]')).toBeVisible();
    await expect(switcher.locator('[data-option-id="antigravity"]')).toBeVisible();
    await expect(switcher.locator('[data-option-id="codex"]')).toBeVisible();
    await assertNoLayoutOverflow(page, "multi-CLI provider switcher");

    // Switch to Antigravity -> data-flow line updates to Google.
    await switcher.locator('[data-option-id="antigravity"]').click();
    await expect(page.locator('[data-slot="onboarding-data-flow"]')).toContainText(
      "sent to Google",
    );

    // Switch to Claude -> data-flow line updates to Anthropic -> save adi-agent.
    await switcher.locator('[data-option-id="claude-sdk"]').click();
    await expect(page.locator('[data-slot="onboarding-data-flow"]')).toContainText(
      "sent to Anthropic",
    );
    await page.locator('[data-slot="onboarding-continue"]').click();
    await expect(page).toHaveURL(/\/chats/);

    // Revisit /setup -> reconfigure mode with instant warm reload.
    await page.goto(`${adi.origin}/setup`);
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(
      "Choose a provider for adi-agent",
    );
    await expect(page.locator('[data-slot="onboarding-defer"]')).toHaveText("Back");
    await assertWarmReloadInstant(page, 'main button[type="submit"]');
    await assertNoLayoutOverflow(page, "multi-CLI reconfigure");
  });

  test("Set up later on an empty machine navigates cleanly to Home without error", async ({
    page,
    startAdi,
  }) => {
    const adi = await startAdi({ installedClis: [] });
    await page.goto(`${adi.origin}/setup`);
    await expect(page.locator('[data-slot="onboarding-defer"]')).toHaveText("Set up later");
    await expect(page.locator('[data-slot="onboarding-defer-note"]')).toContainText(
      "agents and chat won't run until you connect a provider",
    );

    await page.locator('[data-slot="onboarding-defer"]').click();
    await expect(page).toHaveURL(new RegExp(`^${adi.origin}/?$`));
  });
});
