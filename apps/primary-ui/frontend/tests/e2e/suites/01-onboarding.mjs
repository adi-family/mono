/**
 * Suite 01 — Onboarding UX, Speed, Easiness & Business Clarity E2E (6 journeys).
 *
 * Primary UX criteria:
 *   1. ZERO useless splash gate ("Quick setup vs Full configuration") before showing choices.
 *   2. Business-first clarity: focused distraction-free canvas (no 10-icon sidebar clutter),
 *      ZERO developer jargon (`CLI`, `agy`, `Runtime default`, raw model IDs, raw backticks),
 *      ZERO repetitive copy, and ZERO choice overload (1 ready hero card when detected,
 *      <= 3 mainstream choices when connecting with a key).
 *   3. Auto-detects already-connected accounts & existing LLM backends -> 1 click, 0 typing.
 *   4. API-key path exposes ONLY 1 field (the key itself), with sensible defaults prefilled.
 *   5. Never dumps 20+ low-level fields/jargon on fresh setup, reconfigure, or Customize drawer.
 *   6. Warm reload paints immediately from local cache with zero loading spinner flash.
 */

import assert from "node:assert/strict";
import { createPlatformFixture } from "../fixtures.mjs";

export const id = "onboarding";
export const title = "Onboarding (/setup) — 1-Click Business Clarity, Zero Jargon & Instant Paint";

export async function run(session, { strict = false } = {}) {
  const enforce = strict;

  if (!session.live) {
    // ---- Journey 1: Fresh install with detected account -> 1 click, 0 fields, 1 calm choice, 0 dev jargon ----
    const fixture = createPlatformFixture({ persona: "freshWithClis", latencyMs: 30 });
    session.setFixtureHandler(fixture.handler);

    await session.journey(
      "Onboarding: Fresh install with detected account (1 click, 0 typing, business-clear)",
      { maxLoadMs: 1200, maxClicks: 1, maxFields: 0, maxTypedFields: 0, enforce },
      async (j) => {
        await j.goto("/setup", '[data-slot="onboarding-wizard"]', { clearState: true });
        await j.until(
          () => j.evaluate(`!document.querySelector('main [role="status"] .animate-spin')`),
          "onboarding finishes initial load",
        );

        await j.inspectForm("main", {
          maxFields: 0,
          label: "Fresh onboarding default view",
        });

        // Business-user UX checks: 1 focused choice, no dev jargon, no backticks, no app sidebar clutter.
        await j.inspectBusinessClarity("Fresh onboarding", {
          maxChoices: 1,
          expectFocusedChrome: true,
          checkDevJargon: true,
        });

        // Verify detected account identity, honest data flow, progress indicator, and aligned header.
        const trustChecks = await j.evaluate(`(() => {
          const identity = (document.querySelector('[data-slot="onboarding-account-identity"]')?.textContent || '').trim();
          const dataFlow = (document.querySelector('[data-slot="onboarding-data-flow"]')?.textContent || '').trim();
          const deferNote = (document.querySelector('[data-slot="onboarding-defer-note"]')?.textContent || '').trim();
          const progress = (document.querySelector('[data-slot="onboarding-progress"]')?.textContent || '').trim();
          const bodyText = (document.querySelector('main')?.innerText || '').trim();
          const headerRect = document.querySelector('header')?.getBoundingClientRect();
          const mainRect = document.querySelector('main')?.getBoundingClientRect();
          return {
            detectedCount: document.querySelectorAll('[data-slot="onboarding-option"][data-detected="true"]').length,
            identity,
            dataFlow,
            deferNote,
            progress,
            hasOverclaim: /everything stays private|no extra fees|private & local/i.test(bodyText),
            headerAligned: Boolean(headerRect && mainRect && Math.abs(headerRect.width - mainRect.width) <= 1),
            hasProviderIcon: Boolean(document.querySelector('[data-slot="provider-mark"] img')),
          };
        })()`);
        assert(trustChecks.detectedCount >= 1, "at least one detected local account is surfaced");
        assert(trustChecks.identity.includes("ihor@example.com"), `account email surfaced: ${trustChecks.identity}`);
        assert(trustChecks.identity.includes("Max plan"), `account plan surfaced: ${trustChecks.identity}`);
        assert(trustChecks.dataFlow.includes("sent to Anthropic"), `honest data flow stated: ${trustChecks.dataFlow}`);
        assert(trustChecks.deferNote.length > 0, "consequence of setting up later is stated");
        assert(trustChecks.progress.includes("Step 1 of 1"), `progress indicator shown: ${trustChecks.progress}`);
        assert.equal(trustChecks.hasOverclaim, false, "no privacy/fee overclaims on setup screen");
        assert.equal(trustChecks.headerAligned, true, "header width matches setup card column");
        assert.equal(trustChecks.hasProviderIcon, true, "real provider mark replaces generic sparkle");

        await j.inspectPageQuality("Fresh onboarding");
        await j.screenshot("onboarding-fresh-ready");

        // 1-click completion -> straight to chat!
        await j.click('main button[type="submit"]', "Continue with detected account", {
          waitFor: () => j.evaluate(`location.pathname.startsWith('/chats')`),
        });

        assert.equal(
          fixture.state.savedCalls.filter((c) => c.path === "/api/agents/save").length,
          1,
          "saving onboarding persists adi-agent",
        );
      },
    );

    // ---- Journey 2: Fresh install with API key only -> <= 3 mainstream choices upfront, 1 field only ----
    const apiFixture = createPlatformFixture({ persona: "freshApiOnly", latencyMs: 30 });
    session.setFixtureHandler(apiFixture.handler);

    await session.journey(
      "Onboarding: API key provider (<= 3 upfront choices, 1 field only, business-clear)",
      { maxLoadMs: 1200, maxClicks: 3, maxFields: 1, maxTypedFields: 1, enforce },
      async (j) => {
        await j.goto("/setup", '[data-slot="onboarding-wizard"]', { clearState: true });
        await j.until(
          () => j.evaluate(`!document.querySelector('main [role="status"] .animate-spin')`),
          "onboarding loads (API-only persona)",
        );

        // Upfront screen shows <= 3 mainstream choices (Claude, ChatGPT, Google Gemini) with zero dev jargon!
        await j.inspectBusinessClarity("API-only onboarding default view", {
          maxChoices: 3,
          expectFocusedChrome: true,
          checkDevJargon: true,
        });

        await j.inspectForm("main", {
          maxFields: 1,
          label: "API key default form",
        });

        // Expand "More providers" and pick Kimi -> still ONLY 1 field!
        await j.click('[data-slot="onboarding-more-providers"]', "Expand More providers", {
          waitFor: '[data-slot="onboarding-option"][data-option-id="kimi"]',
        });
        await j.click('[data-slot="onboarding-option"][data-option-id="kimi"]', "Select Kimi");

        await j.inspectForm("main", {
          maxFields: 1,
          label: "Kimi API key form",
        });

        await j.fill('main input[type="password"]', "sk-demo-kimi-12345", "API key");
        await j.screenshot("onboarding-api-key");

        await j.click('main button[type="submit"]', "Continue with Kimi", {
          waitFor: () => j.evaluate(`location.pathname.startsWith('/chats')`),
        });

        assert.equal(
          apiFixture.state.savedCalls.filter((c) => c.path === "/api/secrets/set").length,
          1,
          "API key saved to encrypted secrets store",
        );
        assert.equal(
          apiFixture.state.savedCalls.filter((c) => c.path === "/api/agents/save").length,
          1,
          "adi-agent saved",
        );
      },
    );

    // ---- Journey 3: Existing LLM backends ready -> 1 click, 0 typing, clean label ----
    const backendFixture = createPlatformFixture({ persona: "freshWithBackends", latencyMs: 30 });
    session.setFixtureHandler(backendFixture.handler);

    await session.journey(
      "Onboarding: Existing account reuse (1 click, 0 typing)",
      { maxLoadMs: 1200, maxClicks: 1, maxFields: 0, maxTypedFields: 0, enforce },
      async (j) => {
        await j.goto("/setup", '[data-slot="onboarding-wizard"]', { clearState: true });
        await j.until(
          () => j.evaluate(`!document.querySelector('main [role="status"] .animate-spin')`),
          "onboarding loads with existing LLM backends",
        );

        const hasBackendOption = await j.evaluate(
          `!!document.querySelector('[data-slot="onboarding-option"][data-kind="llm-backend"]')`,
        );
        assert.equal(hasBackendOption, true, "existing configured account is auto-selected");

        await j.inspectForm("main", { maxFields: 0, label: "Existing account onboarding" });
        await j.inspectBusinessClarity("Existing account onboarding", {
          maxChoices: 1,
          expectFocusedChrome: true,
          checkDevJargon: true,
        });

        await j.click('main button[type="submit"]', "Continue with existing account", {
          waitFor: () => j.evaluate(`location.pathname.startsWith('/chats')`),
        });

        const saveCall = backendFixture.state.savedCalls.find((c) => c.path === "/api/agents/save");
        assert(saveCall, "saved agent using existing LLM backend");
        assert.equal(saveCall.body.backends?.[0]?.backend, "anthropic-main");
      },
    );

    // ---- Journey 4: Reconfigure existing agent (0 fields default!) + Switcher + SWR warm reload ----
    const configuredFixture = createPlatformFixture({ persona: "configuredMachine", latencyMs: 140 });
    session.setFixtureHandler(configuredFixture.handler);

    await session.journey(
      "Onboarding: Reconfigure existing agent + SWR warm reload speed",
      { maxLoadMs: 1200, maxFields: 1, maxClicks: 3, enforce },
      async (j) => {
        await j.goto("/setup?reconfigure=code-reviewer", '[data-slot="onboarding-wizard"]', {
          clearState: true,
        });
        await j.until(
          () => j.evaluate(`!document.querySelector('main [role="status"] .animate-spin')`),
          "reconfigure screen settles",
        );

        await j.inspectForm("main", { maxFields: 0, label: "Reconfigure agent default view" });
        await j.inspectBusinessClarity("Reconfigure agent view", {
          maxChoices: 1,
          expectFocusedChrome: true,
          checkDevJargon: true,
        });

        // Open provider switcher and verify long backend labels stay strictly inside the card!
        await j.click('[data-slot="onboarding-switch-provider"]', "Expand provider switcher", {
          waitFor: '[data-slot="onboarding-provider-switcher"]',
        });
        await j.inspectPageQuality("Reconfigure provider switcher (long labels)");
        await j.screenshot("onboarding-reconfigure-switcher");

        // Warm reload under 140ms latency: must paint instantly with 0 spinner frames!
        await j.checkWarmReload('main button[type="submit"]', { expectInstant: true });
        await j.inspectPageQuality("Reconfigure onboarding");
        await j.screenshot("onboarding-reconfigure");
      },
    );

    // ---- Journey 5: Advanced options drawer model chip selection + zero low-level jargon ----
    const customFixture = createPlatformFixture({ persona: "freshWithClis", latencyMs: 25 });
    session.setFixtureHandler(customFixture.handler);

    await session.journey(
      "Onboarding: Advanced options (inside provider switcher) model chip & zero sampling jargon",
      { maxLoadMs: 1200, maxClicks: 4, maxFields: 4, maxTypedFields: 0, enforce },
      async (j) => {
        await j.goto("/setup", '[data-slot="onboarding-wizard"]', { clearState: true });
        await j.click('[data-slot="onboarding-switch-provider"]', "Open provider switcher", {
          waitFor: '[data-slot="onboarding-customize-toggle"]',
        });
        await j.click('[data-slot="onboarding-customize-toggle"]', "Open Advanced options", {
          waitFor: '[data-slot="onboarding-model-chip"]',
        });
        await j.inspectPageQuality("Onboarding provider switcher + Advanced drawer");
        await j.screenshot("onboarding-provider-switcher");

        await j.inspectForm("main", {
          maxFields: 4,
          label: "Onboarding Advanced drawer",
        });

        const picked = await j.evaluate(`(() => {
          const chips = [...document.querySelectorAll('[data-slot="onboarding-model-chip"]')];
          const opus = chips.find((c) => /opus/i.test(c.textContent || '')) || chips[1];
          if (!opus) return null;
          opus.click();
          return (opus.textContent || '').trim();
        })()`);
        assert(picked && picked !== "Automatic", "clicked a concrete model chip");
        j.state.metrics.clicks += 1;

        await j.click('main button[type="submit"]', "Continue with chosen model", {
          waitFor: () => j.evaluate(`location.pathname.startsWith('/chats')`),
        });

        const saveCall = customFixture.state.savedCalls.find((c) => c.path === "/api/agents/save");
        assert(saveCall, "saved customized agent");
        assert.equal(saveCall.body.arguments.model, picked, "chosen model chip persisted");
      },
    );

    // ---- Journey 6: Instant key validation + saved-secret 0-typing API flow ----
    const savedKeyFixture = createPlatformFixture({ persona: "freshApiOnly", latencyMs: 25 });
    savedKeyFixture.state.secrets.push({
      name: "OPENAI_API_KEY",
      project: null,
      description: "Saved earlier",
      created_at: 1000,
      updated_at: 1000,
      oauth: null,
    });
    session.setFixtureHandler(savedKeyFixture.handler);

    await session.journey(
      "Onboarding: Instant key validation + saved-secret 0-typing API flow",
      { maxLoadMs: 1200, maxClicks: 4, maxFields: 1, maxTypedFields: 0, allowErrorAlerts: true, enforce },
      async (j) => {
        await j.goto("/setup", '[data-slot="onboarding-wizard"]', { clearState: true });

        // Pick Claude (no saved key) and hit submit without pasting -> instant client validation.
        await j.click('[data-slot="onboarding-option"][data-option-id="anthropic-api"]', "Select Claude (key)");
        await j.click('main button[type="submit"]', "Submit empty key", {
          waitFor: 'main [role="alert"]',
        });
        assert.equal(
          savedKeyFixture.state.savedCalls.length,
          0,
          "empty key fails locally without wasting a network write",
        );

        // Switch to ChatGPT which ALREADY has OPENAI_API_KEY saved -> 0 visible inputs, 1 click!
        await j.click('[data-slot="onboarding-option"][data-option-id="openai-api"]', "Select ChatGPT (saved key)");
        const formAudit = await j.inspectForm("main", {
          maxFields: 0,
          label: "Provider with already-saved key",
        });
        assert.equal(formAudit.count, 0, "saved key requires zero input fields");

        await j.click('main button[type="submit"]', "Continue with saved key", {
          waitFor: () => j.evaluate(`location.pathname.startsWith('/chats')`),
        });
        assert.equal(
          savedKeyFixture.state.savedCalls.filter((c) => c.path === "/api/agents/save").length,
          1,
          "saved agent using existing stored key",
        );
      },
    );
  } else if (session.freshInstance) {
    // ---- Real isolated fresh adi-app instance journeys (full read + write against Rust backend) ----
    const inst = session.freshInstance;

    await session.journey(
      "Onboarding (fresh instance): Detected local accounts, long-label containment & real save",
      { maxLoadMs: 1500, maxClicks: 3, maxFields: 1, enforce },
      async (j) => {
        await inst.seedClaudeLogin({ email: "ihor@example.com", organizationType: "claude_max" });
        await inst.seedCodexLogin({ email: "ihor@withadi.dev", plan: "plus" });

        // Verify real Rust /api/meta returns detected_accounts metadata (and zero secrets).
        const metaBefore = await inst.api("/api/meta");
        assert.equal(metaBefore.status, 200, "GET /api/meta returns 200 on fresh instance");
        assert.equal(metaBefore.data.agent, null, "fresh instance starts with no adi-agent");
        assert(
          Array.isArray(metaBefore.data.detected_accounts) &&
            metaBefore.data.detected_accounts.some(
              (a) => a.category === "claude-code" && a.email === "ihor@example.com" && a.plan === "Max plan",
            ),
          `real /api/meta detects local Claude login: ${JSON.stringify(metaBefore.data.detected_accounts)}`,
        );

        // Seed a realistic long-label LLM backend via the real API to prove zero card overflow.
        const longLabel =
          "Claude Code — ADI Corp login (~/.claude-adi-corp); needs CLAUDE_CONFIG_DIR set on the agent";
        const savedBackend = await inst.api("/api/llm/backends/save", {
          id: "adi-corp-long",
          label: longLabel,
          kind: "single",
          runtime: "harness:claude-sdk",
          model: "claude-sonnet-4-6",
        });
        assert.equal(savedBackend.status, 200, `seeded long-label backend: ${savedBackend.text}`);

        await j.goto("/setup", '[data-slot="onboarding-wizard"]', { clearState: true });
        await j.until(
          () => j.evaluate(`!document.querySelector('main [role="status"] .animate-spin')`),
          "fresh instance /setup settles",
        );

        await j.inspectForm("main", { maxFields: 0, label: "Fresh instance default view" });

        // Expand provider switcher and verify long backend labels + detected accounts never overflow the card!
        await j.click('[data-slot="onboarding-switch-provider"]', "Open provider switcher", {
          waitFor: '[data-slot="onboarding-provider-switcher"]',
        });
        await j.inspectPageQuality("Fresh instance provider switcher (real long backend label)");
        await j.screenshot("onboarding-fresh-instance-switcher");

        // Select detected Claude account (carrying real email + Max plan from /api/meta) and verify trust copy.
        await j.click('[data-slot="onboarding-option"][data-option-id="claude-sdk"]', "Select detected Claude account");
        const trustChecks = await j.evaluate(`(() => {
          const identity = (document.querySelector('[data-slot="onboarding-account-identity"]')?.textContent || '').trim();
          const dataFlow = (document.querySelector('[data-slot="onboarding-data-flow"]')?.textContent || '').trim();
          const deferNote = (document.querySelector('[data-slot="onboarding-defer-note"]')?.textContent || '').trim();
          const progress = (document.querySelector('[data-slot="onboarding-progress"]')?.textContent || '').trim();
          const bodyText = (document.querySelector('main')?.innerText || '').trim();
          return {
            identity,
            dataFlow,
            deferNote,
            progress,
            hasOverclaim: /everything stays private|no extra fees|private & local/i.test(bodyText),
          };
        })()`);
        assert(trustChecks.identity.includes("ihor@example.com"), `real email surfaced: ${trustChecks.identity}`);
        assert(trustChecks.identity.includes("Max plan"), `real plan surfaced: ${trustChecks.identity}`);
        assert(trustChecks.dataFlow.includes("sent to Anthropic"), `honest data flow: ${trustChecks.dataFlow}`);
        assert(trustChecks.deferNote.length > 0, "defer consequence shown");
        assert(trustChecks.progress.includes("Step 1 of 1"), `progress shown: ${trustChecks.progress}`);
        assert.equal(trustChecks.hasOverclaim, false, "zero privacy/fee overclaims");
        await j.screenshot("onboarding-fresh-instance-ready");

        // Save setup to the real Rust backend -> navigates to /chats and persists adi-agent on disk!
        await j.click('main button[type="submit"]', "Continue with Claude", {
          waitFor: () => j.evaluate(`location.pathname.startsWith('/chats')`),
        });

        const metaAfter = await inst.api("/api/meta");
        assert.equal(metaAfter.status, 200);
        assert.equal(metaAfter.data.agent?.name, "adi-agent", "real adi-agent persisted on disk");
        assert.equal(metaAfter.data.agent?.backend, "harness:claude-sdk");
      },
    );

    await session.journey(
      "Onboarding (fresh instance): Reconfigure saved adi-agent & warm reload",
      { maxLoadMs: 1500, maxClicks: 2, maxFields: 1, enforce },
      async (j) => {
        await j.goto("/setup", '[data-slot="onboarding-wizard"]');
        await j.until(
          () => j.evaluate(`!document.querySelector('main [role="status"] .animate-spin')`),
          "reconfigure /setup settles",
        );
        const h1 = await j.evaluate(`(document.querySelector('main h1')?.textContent || '').trim()`);
        assert(h1.includes("adi-agent"), `reconfigure heading names adi-agent: ${h1}`);
        await j.checkWarmReload('main button[type="submit"]', { expectInstant: true });
        await j.inspectPageQuality("Fresh instance reconfigure");
      },
    );
  } else {
    // Live read-only audit against real app.adi/setup
    await session.journey(
      "Onboarding (live): Load speed, business clarity & warm reload",
      { maxLoadMs: 1500, maxFields: 1, enforce },
      async (j) => {
        await j.goto("/setup", '[data-slot="onboarding-wizard"]');
        await j.until(
          () => j.evaluate(`!document.querySelector('main [role="status"] .animate-spin')`),
          "live /setup settles",
        );
        await j.inspectForm("main", { maxFields: 1, label: "Live /setup view" });
        await j.inspectBusinessClarity("Live /setup", { maxChoices: 3, expectFocusedChrome: true });
        await j.checkWarmReload("main h1", { expectInstant: true });
        await j.inspectPageQuality("Live /setup");
      },
    );
  }
}
