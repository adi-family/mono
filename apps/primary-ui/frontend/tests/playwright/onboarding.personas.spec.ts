import { expect, test } from "./fixtures";
import {
  assertNoLayoutOverflow,
  assertOnboardingClarity,
  assertVisibleFieldBudget,
  assertWarmReloadInstant,
} from "./ux-audit";

test.describe("Onboarding (/setup) — persona matrix", () => {
  test("fresh install with detected account: 1 click, 0 fields, real identity and provider mark", async ({
    page,
    usePersona,
  }) => {
    const mock = await usePersona("freshWithClis");
    await page.goto(`${mock.origin}/setup`);
    await expect(page.locator('[data-slot="onboarding-wizard"]')).toBeVisible();

    await assertVisibleFieldBudget(page, 0, "fresh detected account");
    await assertOnboardingClarity(page, { maxChoices: 1, expectFocusedChrome: true });
    await assertNoLayoutOverflow(page, "fresh detected account");

    await expect(page.locator('[data-slot="provider-mark"] img')).toBeVisible();
    await expect(page.locator('[data-slot="onboarding-account-identity"]')).toContainText(
      "ihor@example.com",
    );
    await expect(page.locator('[data-slot="onboarding-account-identity"]')).toContainText(
      "Max plan",
    );
    await expect(page.locator('[data-slot="onboarding-data-flow"]')).toContainText(
      "sent to Anthropic",
    );

    await page.locator('[data-slot="onboarding-continue"]').click();
    await expect(page).toHaveURL(/\/chats/);
    expect(mock.state.savedCalls.filter((c) => c.path === "/api/agents/save")).toHaveLength(1);
  });

  test("API-key-only persona: 3 upfront choices, More providers -> Kimi, 1 field only", async ({
    page,
    usePersona,
  }) => {
    const mock = await usePersona("freshApiOnly");
    await page.goto(`${mock.origin}/setup`);
    await expect(page.locator('[data-slot="onboarding-wizard"]')).toBeVisible();

    await assertOnboardingClarity(page, { maxChoices: 3, expectFocusedChrome: true });
    await assertVisibleFieldBudget(page, 1, "API-only default view");

    await page.locator('[data-slot="onboarding-more-providers"]').click();
    await page.locator('[data-slot="onboarding-option"][data-option-id="kimi"]').click();
    await assertVisibleFieldBudget(page, 1, "Kimi API key form");
    await assertNoLayoutOverflow(page, "Kimi API key form");

    await expect(page.locator('[data-slot="onboarding-data-flow"]')).toContainText(
      "sent to Moonshot",
    );

    await page.locator('main input[type="password"]').fill("sk-demo-kimi-12345");
    await page.locator('[data-slot="onboarding-continue"]').click();
    await expect(page).toHaveURL(/\/chats/);

    expect(mock.state.savedCalls.filter((c) => c.path === "/api/secrets/set")).toHaveLength(1);
    expect(mock.state.savedCalls.filter((c) => c.path === "/api/agents/save")).toHaveLength(1);
  });

  test("existing LLM backend reuse: 1 click, 0 typing, no duplicate plan label", async ({
    page,
    usePersona,
  }) => {
    const mock = await usePersona("freshWithBackends");
    await page.goto(`${mock.origin}/setup`);
    await expect(
      page.locator('[data-slot="onboarding-option"][data-kind="llm-backend"]'),
    ).toBeVisible();

    await assertVisibleFieldBudget(page, 0, "existing backend");
    await assertOnboardingClarity(page, { maxChoices: 1, expectFocusedChrome: true });
    await expect(page.locator('[data-slot="onboarding-account-identity"]')).not.toContainText(
      "Max · Max plan",
    );

    await page.locator('[data-slot="onboarding-continue"]').click();
    await expect(page).toHaveURL(/\/chats/);
    const saveCall = mock.state.savedCalls.find((c) => c.path === "/api/agents/save");
    expect((saveCall?.body.backends as Array<{ backend: string }>)?.[0]?.backend).toBe(
      "anthropic-main",
    );
  });

  test("reconfigure existing agent: long backend label stays inside card and warm reload is instant", async ({
    page,
    usePersona,
  }) => {
    const mock = await usePersona("configuredMachine", { latencyMs: 120 });
    await page.goto(`${mock.origin}/setup?reconfigure=code-reviewer`);
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(
      "Choose a provider for code-reviewer",
    );
    await expect(page.locator('[data-slot="onboarding-defer"]')).toHaveText("Back");

    await assertVisibleFieldBudget(page, 0, "reconfigure default view");
    await assertOnboardingClarity(page, { maxChoices: 1, expectFocusedChrome: true });

    await page.locator('[data-slot="onboarding-switch-provider"]').click();
    await expect(page.locator('[data-slot="onboarding-provider-switcher"]')).toBeVisible();
    await assertNoLayoutOverflow(page, "reconfigure provider switcher with long backend label");

    await assertWarmReloadInstant(page, 'main button[type="submit"]');
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(
      "Choose a provider for code-reviewer",
    );
  });

  test("Step 2 prestep configures model, permissions, and Amazon Bedrock API server cleanly", async ({
    page,
    usePersona,
  }) => {
    const mock = await usePersona("freshWithClis");
    await page.goto(`${mock.origin}/setup`);

    // Step 1 stays uncluttered — Step 2 link lives inside "Use a different provider".
    await expect(page.locator('[data-slot="onboarding-open-step2"]')).toHaveCount(0);
    await expect(page.locator('[data-slot="onboarding-api-server"]')).toHaveCount(0);

    // Open optional Step 2 prestep.
    await page.locator('[data-slot="onboarding-switch-provider"]').click();
    await page.locator('[data-slot="onboarding-open-step2"]').click();
    await expect(page.locator('[data-slot="onboarding-step2"]')).toBeVisible();
    await expect(page.locator('[data-slot="onboarding-model-chip"]').first()).toBeVisible();
    await expect(page.locator('[data-slot="onboarding-api-server"]')).toBeVisible();
    await assertNoLayoutOverflow(page, "Step 2 prestep default");

    // Pick Opus model chip.
    const opusChip = page
      .locator('[data-slot="onboarding-model-chip"]')
      .filter({ hasText: /opus/i })
      .first();
    const chosenModel = (await opusChip.textContent())?.trim();
    await opusChip.click();

    // Select Amazon Bedrock as API server and enter AWS region.
    await page.getByLabel("API server").selectOption("bedrock");
    await page.locator("#onb-aws-region").fill("us-west-2");
    await expect(page.locator('[data-slot="onboarding-data-flow"]')).toContainText(
      "sent to Amazon Bedrock",
    );
    await assertNoLayoutOverflow(page, "Step 2 prestep with Bedrock selected");

    // Verify Back button returns to Step 1 and preserves choices when returning to Step 2.
    await page.locator('[data-slot="onboarding-step-back"]').click();
    await expect(page.locator('[data-slot="onboarding-step2"]')).toHaveCount(0);
    await page.locator('[data-slot="onboarding-open-step2"]').click();
    await expect(page.locator("#onb-aws-region")).toHaveValue("us-west-2");

    await page.locator('[data-slot="onboarding-finish"]').click();
    await expect(page).toHaveURL(/\/chats/);

    const saveCall = mock.state.savedCalls.find((c) => c.path === "/api/agents/save");
    expect((saveCall?.body.arguments as Record<string, unknown>)?.model).toBe(chosenModel);
    expect((saveCall?.body.env as Record<string, string>)?.CLAUDE_CODE_USE_BEDROCK).toBe("1");
    expect((saveCall?.body.env as Record<string, string>)?.AWS_REGION).toBe("us-west-2");
  });

  test("empty API key validates locally; saved secret requires 0 typing", async ({
    page,
    usePersona,
  }) => {
    const mock = await usePersona("freshApiOnly", {
      mutate(state) {
        state.secrets.push({
          name: "OPENAI_API_KEY",
          project: null,
          description: "Saved earlier",
          created_at: 1000,
          updated_at: 1000,
          oauth: null,
        });
      },
    });

    await page.goto(`${mock.origin}/setup`);
    await page.locator('[data-slot="onboarding-option"][data-option-id="anthropic-api"]').click();
    await page.locator('[data-slot="onboarding-continue"]').click();
    await expect(page.locator('main [role="alert"]')).toBeVisible();
    expect(mock.state.savedCalls).toHaveLength(0);

    await page.locator('[data-slot="onboarding-option"][data-option-id="openai-api"]').click();
    await assertVisibleFieldBudget(page, 0, "provider with saved key");
    await page.locator('[data-slot="onboarding-continue"]').click();
    await expect(page).toHaveURL(/\/chats/);
    expect(mock.state.savedCalls.filter((c) => c.path === "/api/agents/save")).toHaveLength(1);
  });
});
