/**
 * Suite 10 — Mobile UX (390×844) Audit Across Core Platform Flows.
 *
 * Tests iPhone-sized viewport across:
 *   - Onboarding (/setup): zero horizontal overflow, primary CTA not clipped, 1-click ready
 *   - Mobile entry (/ -> redirects to /chats on fresh mobile visit)
 *   - Tasks (/tasks)
 *   - Knowledge (/knowledge)
 *   - Marketplace (/marketplace)
 *   - Settings (/settings/agents)
 */

import assert from "node:assert/strict";
import { createPlatformFixture } from "../fixtures.mjs";

export const id = "mobile";
export const title = "Mobile UX (390×844) — Overflow, Touch Targets & Reachable CTAs";

export async function run(session, { strict = false } = {}) {
  const MOBILE = { width: 390, height: 844, mobile: true };

  // 1. Mobile Onboarding UX (enforced when --strict)
  if (!session.live) {
    const freshFixture = createPlatformFixture({ persona: "freshWithClis", latencyMs: 25 });
    session.setFixtureHandler(freshFixture.handler);
  }

  await session.journey(
    "Mobile (390px): Onboarding layout, touch targets & 1-click completion",
    { maxLoadMs: 1400, maxClicks: 2, maxFields: 1, enforce: strict },
    async (j) => {
      await j.setViewport(MOBILE.width, MOBILE.height, MOBILE.mobile);
      await j.goto("/setup", '[data-slot="onboarding-wizard"]', { clearState: !session.live });
      await j.inspectMobileUsability("Mobile Onboarding");
      await j.inspectForm("main", { maxFields: 1, label: "Mobile Onboarding" });

      if (!session.live) {
        await j.click('main button[type="submit"]', "Mobile Start using ADI", {
          waitFor: () => j.evaluate(`location.pathname.startsWith('/chats')`),
        });
      }
    },
  );

  // Restore configured machine for remaining mobile views.
  if (!session.live) {
    const configured = createPlatformFixture({ persona: "configuredMachine", latencyMs: 25 });
    session.setFixtureHandler(configured.handler);
  }

  await session.journey(
    "Mobile (390px): Bottom nav, Chats, Tasks, Knowledge, Marketplace & Settings",
    { maxLoadMs: 1500, maxInteractionMs: 250, enforce: false },
    async (j) => {
      await j.setViewport(MOBILE.width, MOBILE.height, MOBILE.mobile);

      const routes = [
        { path: "/chats", wait: '[data-slot="app-chat-sidebar"]', name: "Mobile Chats Inbox", expectNav: true },
        { path: "/chats?agent=adi-agent", wait: '[data-slot="app-chat"]', name: "Mobile Active Chat", expectNav: false },
        { path: "/tasks", wait: 'main[aria-label="Tasks"]', name: "Mobile Tasks", expectNav: true },
        { path: "/knowledge", wait: 'main[aria-label="Knowledge"]', name: "Mobile Knowledge", expectNav: true },
        { path: "/marketplace", wait: 'main[aria-label="Marketplace"]', name: "Mobile Marketplace", expectNav: true },
        { path: "/settings/triggers", wait: 'main[aria-label="Settings"]', name: "Mobile Settings", expectNav: true },
      ];

      for (const route of routes) {
        await j.goto(route.path, route.wait);
        await j.pause(100);
        if (route.expectNav) {
          // Bottom global navigation must remain visible on mobile top-level tabs.
          const navVisible = await j.evaluate(`(() => {
            const nav = document.querySelector('[data-slot="global-navigation"]');
            if (!nav) return false;
            const r = nav.getBoundingClientRect();
            return r.width > 0 && r.height > 0;
          })()`);
          assert.equal(navVisible, true, `${route.name}: global nav visible`);
        }
        await j.inspectMobileUsability(route.name);
      }
    },
  );
}
