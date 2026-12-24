/// <reference types="node" />
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

import { environmentManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, type FC, type ReactElement } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter, Route, Routes } from "react-router-dom";

import { saveFleetMachines, saveLocalApps, type HomeApp } from "../lib/home-apps";
import { AppContext, useAllCatalogApps } from "./AppContext";

/** Where Home, the command palette and the app pickers look for this machine's apps. */
const homeAppsKey = ["home-apps", "local"];

const catalog = (...ids: string[]) => ({ dashboards: ids.map((id) => ({ id })) });

/**
 * Mounts the hook the /apps pages get their apps from, on a fake server and a clock that only
 * `advance` moves. `prepare` leaves behind what earlier pages did. `window` and the container hold
 * the few fields that the saved catalogs and React read to run a component that draws nothing, as
 * `alongside` must be.
 */
async function openApps(
  context: TestContext,
  source: string | undefined,
  prepare: (cache: QueryClient, storage: Storage) => unknown,
  alongside?: ReactElement,
) {
  interface Interval {
    run: () => void;
    every: number;
    due: number;
  }
  const intervals = new Set<Interval>();
  let now = 0;
  const cache = new QueryClient();
  const items = new Map<string, string>();
  const storage = {
    getItem: (key) => items.get(key) ?? null,
    setItem: (key, value) => void items.set(key, value),
    removeItem: (key) => void items.delete(key),
  } as Storage;

  const page = {
    /** The apps this machine has from now on. */
    installed: ["editor", "pulse"],
    /** How often it was asked for them. */
    listings: 0,
    /** Whether the chat about the app `editor` goes on, and the seconds at which chats were read. */
    chatting: false,
    chatReads: [] as number[],
    /** What the page had to show, render by render. */
    frames: [] as { apps: string[]; isLoading: boolean }[],
    homeOpensWith: () => cache.getQueryData<HomeApp[]>(homeAppsKey)?.map((app) => app.id),
    /** Reads everything again, as the page does after each action on an app. */
    async refresh() {
      await act(async () => void cache.invalidateQueries());
      await settle();
    },
    async advance(ms: number) {
      const end = now + ms;
      for (;;) {
        const [next] = [...intervals].sort((a, b) => a.due - b.due);
        if (!next || next.due > end) break;
        now = next.due;
        next.due += next.every;
        await act(async () => next.run());
        await settle();
      }
      now = end;
    },
  };

  /** Waits for the requests under way, and one task more, in which the page hears of the last. */
  async function settle() {
    let waiting: boolean;
    do {
      waiting = cache.isFetching() > 0;
      await act(() => new Promise<void>((resolve) => setTimeout(resolve, 0)));
    } while (waiting);
  }

  const globals: Record<string, unknown> = {
    IS_REACT_ACT_ENVIRONMENT: true,
    document: {},
    window: { localStorage: storage, HTMLIFrameElement: class {} },
    fetch: async (url: string) => {
      if (url.includes("/agents/runs/all")) {
        page.chatReads.push(now / 1000);
        const runs = [{ run_id: "r-1", message: "[[adi:app:editor]]", running: page.chatting }];
        return Response.json({ agents: [{ name: "writer", runs }] });
      }
      if (url.endsWith("/fleet/dashboards")) return Response.json({ nodes: [] });
      if (url.includes("/node/studio/")) return Response.json(catalog("crm"));
      page.listings += 1;
      return Response.json(catalog(...page.installed));
    },
    setInterval: (run: () => void, every: number) => {
      const interval = { run, every, due: now + every };
      intervals.add(interval);
      return interval;
    },
    clearInterval: (interval: Interval) => intervals.delete(interval),
  };
  const originals = Object.keys(globals).map(
    (name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const,
  );
  Object.assign(globalThis, globals);
  // Without a `window` at import time React Query takes this for a server, where it never polls.
  const wasServer = environmentManager.isServer();
  environmentManager.setIsServer(() => false);

  function Page() {
    const { apps, isLoading } = useAllCatalogApps(source);
    page.frames.push({ apps: apps.map((app) => app.id), isLoading });
    return null;
  }
  const root = createRoot({
    nodeType: 1,
    tagName: "DIV",
    addEventListener() {},
    ownerDocument: { nodeType: 9, addEventListener() {} },
  } as unknown as Element);
  context.after(async () => {
    await act(async () => root.unmount());
    cache.clear();
    environmentManager.setIsServer(() => wasServer);
    for (const [name, original] of originals) {
      if (original) Object.defineProperty(globalThis, name, original);
      else Reflect.deleteProperty(globalThis, name);
    }
  });

  // With the other machines known, only this machine's list can keep the page loading.
  saveFleetMachines({ nodes: [] }, storage, 0);
  await prepare(cache, storage);
  await act(async () =>
    root.render(
      <QueryClientProvider client={cache}>
        <Page />
        {alongside}
      </QueryClientProvider>,
    ),
  );
  await settle();
  return page;
}

for (const [name, source] of [
  ["the App Center", undefined],
  ["the page of a paired machine's app", "studio"],
] as const)
  test(`${name} lists this machine's apps once per poll, for Home as well`, async (context) => {
    const page = await openApps(context, source, (_, storage) =>
      saveLocalApps(catalog("saved"), storage, 0),
    );
    assert.deepEqual(page.frames[0], { apps: ["saved"], isLoading: false });
    assert.deepEqual(page.frames.at(-1)?.apps, ["editor", "pulse"]);
    assert.equal(page.listings, 1);
    assert.deepEqual(page.homeOpensWith(), ["editor", "pulse"]);

    await page.advance(60_000);
    assert.equal(page.listings, 5);

    page.installed = ["pulse", "recorder"];
    await page.refresh();
    assert.equal(page.listings, 6);
    assert.deepEqual(page.frames.at(-1)?.apps, ["pulse", "recorder"]);
    assert.deepEqual(page.homeOpensWith(), ["pulse", "recorder"]);
  });

test("an /apps page is loading until its own list answers, even if Home's has failed", async (context) => {
  const page = await openApps(context, undefined, (cache) =>
    cache.prefetchQuery({
      queryKey: homeAppsKey,
      queryFn: () => Promise.reject(new Error("ADI is restarting")),
      retry: false,
    }),
  );
  assert.deepEqual(page.frames[0], { apps: [], isLoading: true });
  assert.deepEqual(page.frames.at(-1), { apps: ["editor", "pulse"], isLoading: false });
});

/** Does all that the page of an app does, except draw it. */
const AppPage = () => <Undrawn page={AppContext()} />;
function Undrawn({ page }: { page: ReactElement }) {
  (page.type as FC)(page.props as object);
  return null;
}

test("the page of an app reads the chats often only while one about it goes on", async (context) => {
  const page = await openApps(
    context,
    undefined,
    () => {},
    <MemoryRouter initialEntries={["/apps/editor"]}>
      <Routes>
        <Route path="/apps/:appId" element={<AppPage />} />
      </Routes>
    </MemoryRouter>,
  );
  await page.advance(60_000);
  page.chatting = true;
  await page.advance(50_000);
  page.chatting = false;
  await page.advance(50_000);
  assert.deepEqual(page.chatReads, [0, 30, 60, 90, 100, 110, 120, 150]);
});
