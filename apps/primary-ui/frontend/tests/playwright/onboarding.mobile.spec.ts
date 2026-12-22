import { expect, test } from "./fixtures";
import { assertNoLayoutOverflow, assertOnboardingClarity } from "./ux-audit";

test.describe("Onboarding (/setup) — mobile viewport (390×844)", () => {
  test("hero card, long-label provider switcher, and API-only view fit cleanly with zero overflow", async ({
    page,
    usePersona,
  }) => {
    const mock = await usePersona("configuredMachine");
    await page.goto(`${mock.origin}/setup?reconfigure=code-reviewer`);
    await expect(page.locator('[data-slot="onboarding-wizard"]')).toBeVisible();
    await assertNoLayoutOverflow(page, "mobile reconfigure hero");

    await page.locator('[data-slot="onboarding-switch-provider"]').click();
    await expect(page.locator('[data-slot="onboarding-provider-switcher"]')).toBeVisible();
    await assertNoLayoutOverflow(page, "mobile provider switcher with long label");

    const apiMock = await usePersona("freshApiOnly");
    await page.evaluate(() => window.localStorage.clear());
    await page.goto(`${apiMock.origin}/setup`);
    await expect(page.locator('[data-slot="onboarding-wizard"]')).toBeVisible();
    await assertOnboardingClarity(page, { maxChoices: 3, expectFocusedChrome: true });
    await assertNoLayoutOverflow(page, "mobile API-only view");

    // Optional Step 2 prestep on mobile viewport.
    await page.locator('main input[type="password"]').fill("sk-ant-mobile-test");
    await page.locator('[data-slot="onboarding-open-step2"]').click();
    await expect(page.locator('[data-slot="onboarding-step2"]')).toBeVisible();
    await assertNoLayoutOverflow(page, "mobile Step 2 prestep");
  });
});
