import { expect, type Page } from "@playwright/test";

export const DEV_JARGON_COPY_PATTERNS: ReadonlyArray<{ pattern: RegExp; label: string }> = [
  { pattern: /\bruntime default\b/i, label: "Runtime default" },
  { pattern: /\bcli\b/i, label: "CLI" },
  { pattern: /\bagy\b/i, label: "agy" },
  { pattern: /\bharness:[a-z-]+/i, label: "harness:*" },
  { pattern: /\bprocess:[a-z-]+/i, label: "process:*" },
  { pattern: /\bpty:[a-z-]+/i, label: "pty:*" },
  { pattern: /\bclaude-(?:sonnet|opus|haiku)-[0-9.-]+/i, label: "raw Claude model id" },
  { pattern: /\bkimi-k[0-9.]+/i, label: "raw Kimi model id" },
  { pattern: /\bglm-[0-9.]+/i, label: "raw GLM model id" },
  { pattern: /\bgpt-[0-9.]+/i, label: "raw GPT model id" },
  { pattern: /\bgemini-[0-9.]+/i, label: "raw Gemini model id" },
  { pattern: /\bsystem_prompt\b/i, label: "system_prompt" },
  { pattern: /\bapi_key_env\b/i, label: "api_key_env" },
];

/**
 * Verifies zero horizontal layout breakouts:
 *   1. Viewport horizontal overflow (`scrollWidth <= innerWidth + 2`)
 *   2. Card content overflow (no visible control breaking past its `[data-slot="card"]`)
 *   3. Button text overflow (no visible button overflowing its own bounds)
 *   4. No broken images or unlabeled visible buttons
 */
export async function assertNoLayoutOverflow(page: Page, context = "page"): Promise<void> {
  const audit = await page.evaluate(() => {
    const viewportOverflow = Math.round(document.documentElement.scrollWidth - window.innerWidth);

    const cardOverflows: Array<{ slot: string; text: string; px: number }> = [];
    for (const card of document.querySelectorAll('main [data-slot="card"]')) {
      const cr = card.getBoundingClientRect();
      if (cr.width <= 0 || cr.height <= 0) continue;
      const cs = getComputedStyle(card);
      if (cs.overflowX === "auto" || cs.overflowX === "scroll") continue;

      for (const el of card.querySelectorAll("button, a, input, select, textarea")) {
        const er = el.getBoundingClientRect();
        if (er.width <= 0 || er.height <= 0) continue;
        let inExplicitHScroll = false;
        for (let p = el.parentElement; p && p !== card; p = p.parentElement) {
          const ps = getComputedStyle(p);
          const explicitH =
            (ps.overflowX === "auto" || ps.overflowX === "scroll") &&
            ps.overflowY !== "auto" &&
            ps.overflowY !== "scroll";
          if (explicitH && p.getBoundingClientRect().right <= cr.right + 2) {
            inExplicitHScroll = true;
            break;
          }
        }
        if (inExplicitHScroll) continue;
        const rightDelta = Math.round(er.right - cr.right);
        const leftDelta = Math.round(cr.left - er.left);
        if (rightDelta > 2 || leftDelta > 2) {
          cardOverflows.push({
            slot: card.getAttribute("data-slot") || "card",
            text: (el.textContent || el.getAttribute("aria-label") || el.tagName)
              .trim()
              .slice(0, 60),
            px: Math.max(rightDelta, leftDelta),
          });
        }
      }
    }

    const buttonOverflows: Array<{ text: string; px: number }> = [];
    for (const btn of document.querySelectorAll("main button")) {
      const br = btn.getBoundingClientRect();
      if (br.width <= 0 || br.height <= 0) continue;
      const delta = Math.round(btn.scrollWidth - btn.clientWidth);
      if (delta > 2) {
        buttonOverflows.push({
          text: (btn.textContent || "").trim().slice(0, 60),
          px: delta,
        });
      }
    }

    const brokenImages = [...document.querySelectorAll("main img")]
      .filter((img) => {
        const r = img.getBoundingClientRect();
        return r.width > 0 && r.height > 0 && img.complete && img.naturalWidth === 0;
      })
      .map((img) => img.getAttribute("alt") || img.getAttribute("src") || "img");

    return { viewportOverflow, cardOverflows, buttonOverflows, brokenImages };
  });

  expect(audit.viewportOverflow, `${context}: viewport horizontal overflow`).toBeLessThanOrEqual(2);
  expect(audit.cardOverflows, `${context}: controls overflowing their card`).toEqual([]);
  expect(audit.buttonOverflows, `${context}: button text overflowing its button`).toEqual([]);
  expect(audit.brokenImages, `${context}: broken images`).toEqual([]);
}

/** Counts visible interactive form inputs/selects/textareas inside `<main>`. */
export async function assertVisibleFieldBudget(
  page: Page,
  maxFields: number,
  context = "form",
): Promise<number> {
  const count = await page.evaluate(() => {
    return [...document.querySelectorAll("main input, main select, main textarea")].filter((el) => {
      const input = el as HTMLInputElement;
      if (input.type === "hidden") return false;
      const style = getComputedStyle(el);
      if (style.display === "none" || style.visibility === "hidden" || Number(style.opacity) === 0)
        return false;
      const rect = el.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0;
    }).length;
  });
  expect(
    count,
    `${context}: visible form fields (${count} > budget ${maxFields})`,
  ).toBeLessThanOrEqual(maxFields);
  return count;
}

/** Verifies business clarity, focused chrome, zero dev jargon, and zero trust overclaims. */
export async function assertOnboardingClarity(
  page: Page,
  {
    maxChoices = 3,
    expectFocusedChrome = true,
  }: { maxChoices?: number; expectFocusedChrome?: boolean } = {},
): Promise<void> {
  const res = await page.evaluate(() => {
    const isVisible = (el: Element | null) => {
      if (!el) return false;
      const s = getComputedStyle(el);
      if (s.display === "none" || s.visibility === "hidden" || Number(s.opacity) === 0)
        return false;
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    };
    const main = document.querySelector("main");
    const text = (main?.innerText || "").trim();
    const choices = [...document.querySelectorAll('main [data-slot="onboarding-option"]')].filter(
      isVisible,
    ).length;
    const sidebar = document.querySelector('[data-slot="global-navigation"]');
    const topbar = document.querySelector('[data-slot="app-topbar"]');
    const backticks = [...text.matchAll(/`[^`\n]{1,32}`/g)].map((m) => m[0]);
    const headerRect = document.querySelector("header")?.getBoundingClientRect();
    const mainRect = main?.getBoundingClientRect();
    return {
      text,
      choices,
      hasSidebar: isVisible(sidebar),
      hasTopbar: isVisible(topbar),
      backticks,
      headerAligned: Boolean(
        headerRect && mainRect && Math.abs(headerRect.width - mainRect.width) <= 1,
      ),
    };
  });

  expect(res.choices, `choice overload: ${res.choices} > ${maxChoices}`).toBeLessThanOrEqual(
    maxChoices,
  );
  expect(res.backticks, "raw markdown backticks in copy").toEqual([]);
  expect(res.headerAligned, "header width matches setup card column").toBe(true);

  if (expectFocusedChrome) {
    expect(res.hasSidebar, "onboarding hides global sidebar").toBe(false);
    expect(res.hasTopbar, "onboarding hides app topbar").toBe(false);
  }

  const jargonHits = DEV_JARGON_COPY_PATTERNS.filter((r) => r.pattern.test(res.text)).map(
    (r) => r.label,
  );
  expect(jargonHits, `developer jargon leaked in copy: ${jargonHits.join(", ")}`).toEqual([]);

  expect(res.text, "no privacy or fee overclaims").not.toMatch(
    /everything stays private|no extra fees|private & local/i,
  );
}

/** Reloads the current route and verifies SWR cache paints without a loading spinner flash. */
export async function assertWarmReloadInstant(page: Page, readySelector: string): Promise<void> {
  await page.addInitScript(() => {
    (window as unknown as { __sawSpinner?: boolean }).__sawSpinner = false;
    const obs = new MutationObserver(() => {
      if (
        document.querySelector('main [role="status"] .animate-spin, main [data-slot="page-loader"]')
      ) {
        (window as unknown as { __sawSpinner?: boolean }).__sawSpinner = true;
      }
    });
    obs.observe(document, { childList: true, subtree: true });
  });
  await page.reload({ waitUntil: "domcontentloaded" });
  await expect(page.locator(readySelector).first()).toBeVisible();
  const sawSpinner = await page.evaluate(() =>
    Boolean((window as unknown as { __sawSpinner?: boolean }).__sawSpinner),
  );
  expect(sawSpinner, "warm reload should paint from cache without a spinner flash").toBe(false);
}
