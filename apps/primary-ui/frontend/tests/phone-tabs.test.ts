/**
 * The tab bar of a phone, in Chrome, on a build of this app. The test's own server answers every API
 * request with an error, and the browser can reach nothing else.
 * Run: bun test tests/phone-tabs.test.ts
 * Optional: PLAYWRIGHT_CHANNEL, for another browser than the installed Google Chrome.
 */
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { chromium, type Browser, type Page } from "@playwright/test";

const frontend = resolve(import.meta.dir, "..");
const BAR = '[data-slot="global-navigation"]';
const HEIGHT = 700;

let dist: string;
let server: ReturnType<typeof Bun.serve>;
let browser: Browser;

// Bun ends the browser together with a test that runs out of time, and every later test fails with it.
setDefaultTimeout(60_000);

beforeAll(async () => {
  dist = await mkdtemp(join(tmpdir(), "adi-phone-tabs-"));
  const vite = join(frontend, "node_modules/.bin/vite");
  const build = Bun.spawn([vite, "build", "--outDir", dist, "--logLevel", "error"], {
    cwd: frontend,
    env: { ...process.env, NODE_ENV: "production", VITE_APP_API_BASE: "/api", DO_NOT_TRACK: "1" },
    stdout: "ignore",
    stderr: "pipe",
  });
  const problems = await new Response(build.stderr).text();
  if ((await build.exited) !== 0) throw new Error(`vite build failed: ${problems}`);

  server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const { pathname } = new URL(request.url);
      if (pathname.startsWith("/api/")) {
        return Response.json({ error: "No machine is behind this page." }, { status: 503 });
      }
      const file = Bun.file(join(dist, pathname));
      return new Response((await file.exists()) ? file : Bun.file(join(dist, "index.html")));
    },
  });
  browser = await chromium.launch({
    channel: process.env.PLAYWRIGHT_CHANNEL || "chrome",
    args: ["--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1"],
  });
}, 120_000);

afterEach(async () => {
  for (const context of browser.contexts()) await context.close();
});

afterAll(async () => {
  await browser?.close();
  await server?.stop(true);
  await rm(dist, { recursive: true, force: true });
});

/** Waits until what has changed is on the screen. Only then has a ResizeObserver heard of it. */
async function drawn(page: Page) {
  await page.evaluate(
    () => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))),
  );
}

/** Loads a page of the app on a touch screen of this width. */
async function load(width: number, path: string): Promise<Page> {
  const page = await browser.newPage({
    viewport: { width, height: HEIGHT },
    hasTouch: true,
    serviceWorkers: "block",
  });
  await page.goto(new URL(path, server.url).href);
  await page.locator(BAR).waitFor();
  await page.evaluate(() => document.fonts.ready);
  await drawn(page);
  return page;
}

/** Gives the page a screen of another size, as turning the phone does. */
async function resize(page: Page, width: number, height: number) {
  await page.setViewportSize({ width, height });
  await page.waitForFunction((to) => innerWidth === to, width);
}

/** Changes the page as a link in the app does, without a load. */
async function follow(page: Page, path: string) {
  await page.evaluate((to) => {
    history.pushState(null, "", to);
    dispatchEvent(new PopStateEvent("popstate"));
  }, path);
}

/** Moves a finger over the screen by so many pixels. */
async function swipe(page: Page, from: { x: number; y: number }, by: { x: number; y: number }) {
  const devtools = await page.context().newCDPSession(page);
  await devtools.send("Input.synthesizeScrollGesture", {
    ...from,
    xDistance: by.x,
    yDistance: by.y,
    speed: 3000,
    preventFling: true,
    gestureSourceType: "touch",
  });
  await devtools.detach();
}

/** What is on the screen: the bar, its tabs from left to right, the page. */
async function look(page: Page) {
  await drawn(page);
  return page.evaluate((selector) => {
    const bar = document.querySelector(selector)!;
    const { left, right } = bar.getBoundingClientRect();
    const tabs = [...bar.querySelectorAll("a, button")].map((tab) => {
      const edges = tab.getBoundingClientRect();
      const text = document.createRange();
      text.selectNodeContents(tab.lastElementChild!);
      const label = text.getBoundingClientRect();
      return {
        name: text.toString(),
        width: edges.width,
        left: edges.left,
        right: edges.right,
        cut: Math.max(0, left - edges.left, edges.right - right),
        label: { left: label.left, right: label.right },
      };
    });
    return {
      bar: { left, right, hidden: bar.scrollWidth - bar.clientWidth },
      scrollbar: getComputedStyle(bar).scrollbarWidth,
      tabs,
      page: { path: location.pathname, x: scrollX, y: scrollY },
    };
  }, BAR);
}

/** Waits until the page of this tab is the open one, and tells how many pixels of the tab are out of view. */
async function cutOf(page: Page, name: string) {
  const open = page.locator(`${BAR} [aria-current="page"]`, { hasText: name });
  await open.waitFor({ state: "attached" });
  return (await look(page)).tabs.find((tab) => tab.name === name)!.cut;
}

for (const width of [320, 375, 430, 767]) {
  describe(`at ${width}px`, () => {
    test("every tab has room for its label", async () => {
      const { tabs, scrollbar } = await look(await load(width, "/chats"));
      expect(tabs.length).toBeGreaterThan(5);
      expect(tabs.filter((tab) => tab.width < 64)).toEqual([]);
      const crossing = tabs.filter(
        (tab, at) => at > 0 && tab.label.left < tabs[at - 1].label.right,
      );
      expect(crossing).toEqual([]);
      expect(scrollbar).toBe("none");
    });

    test("the open page's tab is in view after a load and after a change of page", async () => {
      const page = await load(width, "/settings");
      expect(await cutOf(page, "Settings")).toBe(0);
      await follow(page, "/apps");
      expect(await cutOf(page, "Apps")).toBe(0);
      await follow(page, "/marketplace");
      expect(await cutOf(page, "Marketplace")).toBe(0);
    });

    test("a finger on the bar brings every tab into view and leaves the page where it is", async () => {
      const page = await load(width, "/analytics");
      const larger = '[data-slot="app-content"] { min-width: 200vw; min-height: 300vh }';
      await page.addStyleTag({ content: larger });
      const start = { path: "/analytics", x: 0, y: 0 };
      const onBar = { x: width / 2, y: HEIGHT - 28 };

      for (const { by, tab } of [
        { by: -3 * width, tab: -1 },
        { by: 3 * width, tab: 0 },
      ]) {
        await swipe(page, onBar, { x: by, y: 0 });
        expect((await look(page)).tabs.at(tab)!.cut).toBe(0);
        // Only a swipe that begins at the end of the bar can be handed on to the page.
        await swipe(page, onBar, { x: by, y: 0 });
        expect((await look(page)).page).toEqual(start);
      }
      await swipe(page, onBar, { x: 0, y: -200 });
      expect((await look(page)).page).toEqual(start);

      await swipe(page, { x: width / 2, y: HEIGHT / 2 }, { x: 0, y: -200 });
      expect((await look(page)).page.y).toBeGreaterThan(100);
    });
  });
}

test("a turned phone and the way back from a conversation keep the open page's tab in view", async () => {
  const page = await load(375, "/settings");
  await resize(page, 667, 375);
  expect(await cutOf(page, "Settings")).toBe(0);
  await resize(page, 375, 667);
  expect(await cutOf(page, "Settings")).toBe(0);

  await follow(page, "/chats");
  expect(await cutOf(page, "Chats")).toBe(0);
  await page.evaluate((bar) => document.querySelector(bar)!.scrollTo(9999, 0), BAR);
  expect(await cutOf(page, "Chats")).toBeGreaterThan(0);
  await follow(page, "/chats?agent=somebody");
  await page.locator(BAR).waitFor({ state: "hidden" });
  await drawn(page);
  await follow(page, "/chats");
  await page.locator(BAR).waitFor();
  expect(await cutOf(page, "Chats")).toBe(0);
});

test("a phone's screen ends in the middle of a tab, which shows that more follow", async () => {
  const page = await load(360, "/chats");
  for (const width of [360, 375, 390, 393, 402, 412, 430]) {
    await resize(page, width, HEIGHT);
    const cut = (await look(page)).tabs.map((tab) => tab.cut / tab.width);
    expect(cut.find((share) => share > 0) ?? 0).toBeCloseTo(0.5, 1);
  }
});

test("a bar with room for all tabs shares it out evenly and does not scroll", async () => {
  const { bar, tabs } = await look(await load(767, "/chats"));
  expect(bar.hidden).toBe(0);
  const share = (bar.right - bar.left - 16) / tabs.length;
  for (const tab of tabs) expect(tab.width).toBeCloseTo(share, 1);
});

test("from 768px on it is the rail beside the page", async () => {
  const { bar, tabs } = await look(await load(768, "/chats"));
  expect(bar).toEqual({ left: 0, right: 48, hidden: 0 });
  expect(tabs.filter((tab) => tab.left !== 6 || tab.width !== 36)).toEqual([]);
});
