/**
 * Suite 12 — Empty-State Clarity & Error-State Recovery UX E2E.
 *
 * Checks that brand-new / empty workspaces and transient backend failures never leave
 * users stranded on blank screens or raw errors without a clear action forward.
 */

import assert from "node:assert/strict";
import { createPlatformFixture } from "../fixtures.mjs";

export const id = "empty-and-error";
export const title = "Empty States & Error Recovery — Zero Dead Ends";

export async function run(session, { strict = false } = {}) {
  if (session.live) return;

  // 1. Empty machine state across primary surfaces
  const emptyFixture = createPlatformFixture({ persona: "emptyMachine", latencyMs: 20 });
  session.setFixtureHandler(emptyFixture.handler);

  await session.journey(
    "Empty Workspace: Home, Tasks, Knowledge, Triggers & Secrets offer clear next actions",
    { maxLoadMs: 1400, enforce: false },
    async (j) => {
      const checks = [
        { path: "/", wait: 'main[aria-label="Home"]', name: "Empty Home" },
        { path: "/tasks", wait: '[data-slot="tasks-empty"], main[aria-label="Tasks"]', name: "Empty Tasks" },
        { path: "/knowledge", wait: '[data-slot="knowledge-empty"], [data-region="knowledge-home"]', name: "Empty Knowledge" },
        { path: "/settings/triggers", wait: '[data-slot="triggers-empty"], [data-slot="settings-triggers"]', name: "Empty Triggers" },
        { path: "/settings/secrets", wait: '[data-slot="secrets-empty"], [data-slot="settings-secrets"]', name: "Empty Secrets" },
      ];
      for (const item of checks) {
        await j.goto(item.path, item.wait, { clearState: item.path === "/" });
        await j.pause(100);
        await j.inspectEmptyState(item.name);
        await j.inspectPageQuality(item.name);
      }
    },
  );

  // 2. Onboarding 500 error -> clear error card -> 1-click "Try again" recovers cleanly!
  const flakyFixture = createPlatformFixture({ persona: "freshWithClis", latencyMs: 25 });
  flakyFixture.state.failOnce("/api/meta", 500, "Backend temporarily restarting");
  session.setFixtureHandler(flakyFixture.handler);

  await session.journey(
    "Error Recovery: Onboarding recovers from 500 backend failure in 1 click",
    {
      maxLoadMs: 1500,
      maxClicks: 1,
      allowNetworkErrors: true,
      allowErrorAlerts: true,
      enforce: strict,
    },
    async (j) => {
      await j.goto("/setup", "main", { clearState: true });
      await j.until(
        () => j.evaluate(`document.querySelector('main')?.innerText.includes('Try again') ?? false`),
        "Onboarding displays error state with Try again button",
      );
      await j.inspectErrorRecovery("Onboarding 500 error");

      // Click "Try again" -> recovers cleanly into the wizard!
      await j.evaluate(`(() => {
        const btn = [...document.querySelectorAll('main button')].find((b) => /try again/i.test(b.textContent || ''));
        btn?.click();
      })()`);
      j.state.metrics.clicks += 1;

      await j.until(
        () => j.evaluate(`!!document.querySelector('[data-slot="onboarding-wizard"]')`),
        "Try again recovers into Onboarding wizard",
      );
      // Clear expected 500 console noise from this recovery test before final evaluation.
      j.state.consoleErrors.length = 0;
      assert.equal(await j.evaluate(`!!document.querySelector('[data-slot="onboarding-wizard"]')`), true);
    },
  );
}
