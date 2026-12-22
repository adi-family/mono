import { expect, test } from "./fixtures";
import { assertNoLayoutOverflow } from "./ux-audit";

test.describe("Server user personas — inline 2-step subscription flow on a fresh server", () => {
  test("Persona: User with Claude Pro/Max subscription installed ADI on a fresh server (inline Step 1 -> Step 2)", async ({
    page,
    startAdi,
  }) => {
    const adi = await startAdi({ installedClis: [] });

    await page.goto(`${adi.origin}/setup`);
    await expect(page.locator('[data-slot="onboarding-wizard"]')).toBeVisible();
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(
      "Connect an AI provider to ADI",
    );

    // Step 1: Switch to Subscription -> shows ONLY Install + primary "Check for Claude Code" (no STEP 1 OF 2 banner).
    await page.locator('[data-slot="onboarding-mode-subscription"]').click();
    await expect(page.locator('[data-slot="onboarding-progress"]')).toHaveCount(0);
    const setupPanel = page.locator('[data-slot="onboarding-subscription-setup"]');
    await expect(setupPanel).toBeVisible();
    await expect(setupPanel).toContainText("Claude Code is not installed yet");
    await expect(page.locator('[data-slot="onboarding-install-cli"]')).toHaveText(
      /Install Claude Code/,
    );
    await expect(page.locator('[data-slot="onboarding-rescan"]')).toHaveText(
      /Check for Claude Code/,
    );
    await expect(page.locator("#onb-oauth-token")).toHaveCount(0);
    await expect(page.locator('main button[type="submit"]')).toHaveCount(0);
    await assertNoLayoutOverflow(page, "Claude Step 1 of 2");

    // Click 1-click "Install Claude Code" -> Step 2 opens INLINE inside the same card (no view jump!).
    await page.locator('[data-slot="onboarding-install-cli"]').click();
    await expect(page.locator('[data-slot="onboarding-progress"]')).toHaveCount(0);
    // Provider cards & Subscription/API key tabs stay visible in place.
    await expect(page.locator('[data-slot="onboarding-mode-subscription"]')).toBeVisible();
    await expect(page.locator('[data-slot="onboarding-cli-installed"]')).toContainText(
      "1. Claude Code installed",
    );
    await expect(page.locator('[data-slot="onboarding-subscription-signin"]')).toBeVisible();

    // Option 1 (automatic): runs `claude setup-token` in background and surfaces the OAuth link + code input.
    const authLink = page.locator('[data-slot="onboarding-auth-link"]');
    await expect(authLink).toBeVisible();
    await expect(authLink).toHaveAttribute("href", /^https:\/\/claude\.ai\/oauth\/authorize\?/);
    // Option 2 (manual OAuth token paste) stays collapsed as a fallback until expanded.
    await expect(page.locator("#onb-oauth-token")).toHaveCount(0);
    await expect(page.locator('[data-slot="onboarding-manual-token-toggle"]')).toBeVisible();
    await assertNoLayoutOverflow(page, "Claude inline Step 2 of 2 (auto OAuth)");

    // Submit the browser authorization code -> backend captures token from PTY and saves it encrypted.
    await page.locator('[data-slot="onboarding-auth-code-input"]').fill("pw-auth-code-999");
    await page.locator('[data-slot="onboarding-auth-code-submit"]').click();
    await expect(page.locator('[data-slot="onboarding-oauth-connected"]')).toContainText(
      "2. Claude OAuth token connected",
    );
    await assertNoLayoutOverflow(page, "Claude inline Step 2 of 2 (connected)");

    await page.locator('[data-slot="onboarding-continue"]').click();
    await expect(page).toHaveURL(/\/chats/);

    const secrets = await adi.api<{ secrets: Array<{ name: string }> }>("/api/secrets");
    expect(secrets.status).toBe(200);
    expect(secrets.data?.secrets.some((s) => s.name === "CLAUDE_CODE_OAUTH_TOKEN")).toBe(true);

    const meta = await adi.api<{
      agent?: { name: string; backend: string; secrets?: Array<{ name: string }> };
    }>("/api/meta");
    expect(meta.data?.agent?.name).toBe("adi-agent");
    expect(meta.data?.agent?.backend).toBe("harness:claude-sdk");
    expect(meta.data?.agent?.secrets?.some((s) => s.name === "CLAUDE_CODE_OAUTH_TOKEN")).toBe(true);
  });

  test("Persona: Claude server user falls back to Option 2 (manual OAuth token paste)", async ({
    page,
    startAdi,
  }) => {
    const adi = await startAdi({ installedClis: [] });

    await page.goto(`${adi.origin}/setup`);
    await page.locator('[data-slot="onboarding-mode-subscription"]').click();
    await page.locator('[data-slot="onboarding-install-cli"]').click();
    await expect(page.locator('[data-slot="onboarding-auth-link"]')).toBeVisible();

    // Open collapsed Option 2 fallback and paste token directly.
    await page.locator('[data-slot="onboarding-manual-token-toggle"]').click();
    await expect(page.locator("#onb-oauth-token")).toBeVisible();
    await assertNoLayoutOverflow(page, "Claude Step 2 fallback expanded");

    await page.locator("#onb-oauth-token").fill("sk-ant-oat01-manual-fallback-test");
    await page.locator('[data-slot="onboarding-continue"]').click();
    await expect(page).toHaveURL(/\/chats/);

    const secrets = await adi.api<{ secrets: Array<{ name: string }> }>("/api/secrets");
    expect(secrets.data?.secrets.some((s) => s.name === "CLAUDE_CODE_OAUTH_TOKEN")).toBe(true);
    const meta = await adi.api<{
      agent?: { name: string; backend: string; secrets?: Array<{ name: string }> };
    }>("/api/meta");
    expect(meta.data?.agent?.backend).toBe("harness:claude-sdk");
    expect(meta.data?.agent?.secrets?.some((s) => s.name === "CLAUDE_CODE_OAUTH_TOKEN")).toBe(true);
  });

  test("Persona: Claude Code on an Amazon Bedrock server with custom base URL (skips claude.ai OAuth)", async ({
    page,
    startAdi,
  }) => {
    const adi = await startAdi({ installedClis: [] });

    await page.goto(`${adi.origin}/setup`);
    await page.locator('[data-slot="onboarding-mode-subscription"]').click();
    await page.locator('[data-slot="onboarding-install-cli"]').click();

    // Checkmark sits on the right side of "1. Claude Code installed".
    const installedRow = page.locator('[data-slot="onboarding-cli-installed"]');
    const installedCheck = page.locator('[data-slot="onboarding-cli-installed-check"]');
    await expect(installedRow).toContainText("1. Claude Code installed");
    const [textBox, checkBox] = await Promise.all([
      installedRow.locator("span").first().boundingBox(),
      installedCheck.boundingBox(),
    ]);
    expect(textBox).not.toBeNull();
    expect(checkBox).not.toBeNull();
    expect(checkBox!.x).toBeGreaterThan(textBox!.x + textBox!.width);

    // Bedrock server user skips claude.ai OAuth directly into Step 2 with Bedrock preselected.
    await page.locator('[data-slot="onboarding-skip-oauth-server"]').click();
    await expect(page.locator('[data-slot="onboarding-step2"]')).toBeVisible();
    await expect(page.getByLabel("API server")).toHaveValue("bedrock");
    await expect(page.locator('[data-slot="onboarding-data-flow"]')).toContainText(
      "sent to Amazon Bedrock",
    );

    // Configure Bedrock region, custom base URL, Bedrock model ID, and optional bearer token.
    await page.locator("#onb-model").fill("us.anthropic.claude-sonnet-4-6-v1:0");
    await page.locator("#onb-aws-region").fill("us-east-1");
    await page.locator("#onb-api-base-url").fill("https://bedrock-gateway.corp.internal");
    await page.locator("#onb-optional-secret").fill("bedrock-gateway-bearer-test");
    await assertNoLayoutOverflow(page, "Claude Code on Bedrock server Step 2");

    await page.locator('[data-slot="onboarding-finish"]').click();
    await expect(page).toHaveURL(/\/chats/);

    // Verify real persisted agent + encrypted Bedrock bearer secret on the isolated instance.
    const secrets = await adi.api<{ secrets: Array<{ name: string }> }>("/api/secrets");
    expect(secrets.data?.secrets.some((s) => s.name === "AWS_BEARER_TOKEN_BEDROCK")).toBe(true);
    expect(secrets.data?.secrets.some((s) => s.name === "CLAUDE_CODE_OAUTH_TOKEN")).toBe(false);

    const meta = await adi.api<{
      agent?: {
        name: string;
        backend: string;
        arguments?: Record<string, unknown>;
        env?: Record<string, string>;
        secrets?: Array<{ name: string }>;
      };
    }>("/api/meta");
    expect(meta.data?.agent?.name).toBe("adi-agent");
    expect(meta.data?.agent?.backend).toBe("harness:claude-sdk");
    expect(meta.data?.agent?.arguments?.model).toBe("us.anthropic.claude-sonnet-4-6-v1:0");
    expect(meta.data?.agent?.env?.CLAUDE_CODE_USE_BEDROCK).toBe("1");
    expect(meta.data?.agent?.env?.AWS_REGION).toBe("us-east-1");
    expect(meta.data?.agent?.env?.ANTHROPIC_BEDROCK_BASE_URL).toBe(
      "https://bedrock-gateway.corp.internal",
    );
    expect(meta.data?.agent?.secrets?.some((s) => s.name === "AWS_BEARER_TOKEN_BEDROCK")).toBe(
      true,
    );

    // Revisit /setup -> open optional Step 2 prestep and verify Bedrock + region + custom base URL hydrated.
    await page.goto(`${adi.origin}/setup`);
    await page.locator('[data-slot="onboarding-switch-provider"]').click();
    await page.locator('[data-slot="onboarding-open-step2"]').click();
    await expect(page.getByLabel("API server")).toHaveValue("bedrock");
    await expect(page.locator("#onb-aws-region")).toHaveValue("us-east-1");
    await expect(page.locator("#onb-api-base-url")).toHaveValue(
      "https://bedrock-gateway.corp.internal",
    );
  });

  test("Persona: User with ChatGPT Plus/Pro subscription (Codex) installs manually and stays inline on Step 2", async ({
    page,
    startAdi,
  }) => {
    const adi = await startAdi({ installedClis: [] });

    await page.goto(`${adi.origin}/setup`);
    await expect(page.locator('[data-slot="onboarding-wizard"]')).toBeVisible();

    // Pick ChatGPT -> Subscription -> inline Step 1 with primary "Check for Codex".
    await page.locator('[data-slot="onboarding-option"][data-option-id="openai-api"]').click();
    await page.locator('[data-slot="onboarding-mode-subscription"]').click();
    await expect(page.locator('[data-slot="onboarding-progress"]')).toHaveCount(0);
    await expect(page.locator('[data-slot="onboarding-rescan"]')).toHaveText(/Check for Codex/);
    await expect(page.locator('main button[type="submit"]')).toHaveCount(0);

    // Clicking "Check for Codex" before installing reports a calm notice cleanly.
    await page.locator('[data-slot="onboarding-rescan"]').click();
    await expect(page.locator('[data-slot="onboarding-subscription-setup"]')).toContainText(
      "Codex was not found yet",
    );

    // Expand "Or install manually" to inspect the install command.
    await page.locator('[data-slot="onboarding-manual-install-toggle"]').click();
    await expect(page.locator('[data-slot="onboarding-manual-install-panel"]')).toContainText(
      "npm install -g @openai/codex",
    );
    await assertNoLayoutOverflow(page, "Codex Step 1 of 2 (manual expanded)");

    // User installs Codex manually (NOT signed in yet), then clicks primary "Check for Codex".
    await adi.installVirtualCli("codex");
    await page.locator('[data-slot="onboarding-rescan"]').click();

    // Step 2 opens inline and automatically runs `codex login --device-auth` in the background!
    await expect(page.locator('[data-slot="onboarding-progress"]')).toHaveCount(0);
    await expect(page.locator('[data-slot="onboarding-mode-subscription"]')).toBeVisible();
    await expect(page.locator('[data-slot="onboarding-cli-installed"]')).toContainText(
      "1. Codex installed",
    );
    await expect(page.locator('[data-slot="onboarding-auth-link"]')).toHaveAttribute(
      "href",
      "https://auth.openai.com/codex/device",
    );
    await expect(page.locator('[data-slot="onboarding-device-code"]')).toHaveText("WXYZ-4829");
    await expect(page.locator('[data-slot="onboarding-manual-login-toggle"]')).toBeVisible();
    await assertNoLayoutOverflow(page, "Codex inline Step 2 (device-auth pairing)");

    // Simulate user approving the device code in their browser -> background codex writes auth.json
    // and polling automatically detects the signed-in ChatGPT account with zero manual Refresh!
    await adi.approveCodexDeviceAuth({ email: "sam@company.com", plan: "plus" });
    await expect(page.locator('[data-slot="onboarding-account-identity"]')).toContainText(
      "sam@company.com",
    );
    await expect(page.locator('[data-slot="onboarding-account-identity"]')).toContainText(
      "Plus plan",
    );
    await assertNoLayoutOverflow(page, "Codex inline Step 2 (paired)");

    await page.locator('[data-slot="onboarding-continue"]').click();
    await expect(page).toHaveURL(/\/chats/);

    const meta = await adi.api<{ agent?: { name: string; backend: string } }>("/api/meta");
    expect(meta.data?.agent?.name).toBe("adi-agent");
    expect(meta.data?.agent?.backend).toBe("process:codex");
  });

  test("Persona: User with Google Antigravity subscription installed ADI on a fresh server (inline Step 1 -> Step 2)", async ({
    page,
    startAdi,
  }) => {
    const adi = await startAdi({ installedClis: [] });

    await page.goto(`${adi.origin}/setup`);
    await expect(page.locator('[data-slot="onboarding-wizard"]')).toBeVisible();

    // Pick Google Gemini -> Subscription -> inline Step 1.
    await page.locator('[data-slot="onboarding-option"][data-option-id="gemini-api"]').click();
    await page.locator('[data-slot="onboarding-mode-subscription"]').click();
    await expect(page.locator('[data-slot="onboarding-progress"]')).toHaveCount(0);
    await expect(page.locator('[data-slot="onboarding-install-cli"]')).toHaveText(
      /Install Antigravity/,
    );
    await expect(page.locator('[data-slot="onboarding-rescan"]')).toHaveText(
      /Check for Antigravity/,
    );
    await assertNoLayoutOverflow(page, "Antigravity Step 1 of 2");

    // 1-click "Install Antigravity" opens Step 2 inline and automatically runs `agy login --no-browser`!
    await page.locator('[data-slot="onboarding-install-cli"]').click();
    await expect(page.locator('[data-slot="onboarding-progress"]')).toHaveCount(0);
    await expect(page.locator('[data-slot="onboarding-mode-subscription"]')).toBeVisible();
    await expect(page.locator('[data-slot="onboarding-cli-installed"]')).toContainText(
      "1. Antigravity installed",
    );
    await expect(page.locator('[data-slot="onboarding-auth-link"]')).toHaveAttribute(
      "href",
      /^https:\/\/accounts\.google\.com\/o\/oauth2\/v2\/auth\?/,
    );
    await expect(page.locator('[data-slot="onboarding-manual-login-toggle"]')).toBeVisible();
    await assertNoLayoutOverflow(page, "Antigravity inline Step 2 (auto Google OAuth)");

    // Submit the Google authorization code -> `agy login --no-browser` completes, `agy login --status`
    // detects maya@gmail.com, and Step 2 automatically flips to "2. Signed in to Google Gemini ✓"!
    await page.locator('[data-slot="onboarding-auth-code-input"]').fill("pw-google-code-456");
    await page.locator('[data-slot="onboarding-auth-code-submit"]').click();
    await expect(page.locator('[data-slot="onboarding-account-identity"]')).toContainText(
      "maya@gmail.com",
    );
    await assertNoLayoutOverflow(page, "Antigravity inline Step 2 (paired)");

    await page.locator('[data-slot="onboarding-continue"]').click();
    await expect(page).toHaveURL(/\/chats/);

    const meta = await adi.api<{ agent?: { name: string; backend: string } }>("/api/meta");
    expect(meta.data?.agent?.name).toBe("adi-agent");
    expect(meta.data?.agent?.backend).toBe("process:antigravity");
  });
});
