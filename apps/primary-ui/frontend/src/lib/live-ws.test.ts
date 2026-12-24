/// <reference types="node" />
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

import {
  environmentManager,
  QueryClient,
  QueryClientProvider,
  useQuery,
  type QueryKey,
} from "@tanstack/react-query";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";

import { HealthDocument, type HealthQuery } from "../graphql/generated/graphql";
import { IS_PRIMARY_APP } from "./app-api";
import { resetRemoteGraphqlCache } from "./graphql-client";
import {
  LiveSocketHub,
  liveWatchKey,
  useLiveEndpoints,
  useLiveGraphql,
  useLiveGraphqlMany,
  type LiveFrame,
  type LiveWatch,
} from "./live-ws";
import { NODE_VERSION_TTL_MS } from "./node-version";

class FakeWebSocket {
  readyState = 0;
  sent: string[] = [];
  closed = false;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;

  send(data: string): void {
    this.sent.push(data);
  }

  close(): void {
    this.closed = true;
    this.readyState = 3;
    this.onclose?.();
  }

  open(): void {
    this.readyState = 1;
    this.onopen?.();
  }

  emit(frame: LiveFrame): void {
    this.onmessage?.({ data: JSON.stringify(frame) });
  }
}

test("LiveSocketHub multiplexes watches, delivers pushed frames, and closes when idle", async () => {
  const originalWs = globalThis.WebSocket;
  globalThis.WebSocket = FakeWebSocket as unknown as typeof WebSocket;
  try {
    const sockets: FakeWebSocket[] = [];
    const hub = new LiveSocketHub(
      () => "wss://app.adi/api/ws",
      () => {
        const ws = new FakeWebSocket();
        sockets.push(ws);
        return ws as unknown as WebSocket;
      },
    );

    const watch = {
      method: "POST",
      path: "/api/graphql",
      body: JSON.stringify({ query: "{ tasks { id } }" }),
    };
    const received: LiveFrame[] = [];
    const unsub = hub.subscribe(watch, (frame) => received.push(frame));

    assert.equal(sockets.length, 1);
    assert.equal(hub.isConnected(), false);

    sockets[0]!.open();
    assert.equal(hub.isConnected(), true);
    assert.equal(sockets[0]!.sent.length, 1);
    const subMsg = JSON.parse(sockets[0]!.sent[0]!) as {
      sub: Array<{ method: string; path: string }>;
    };
    assert.equal(subMsg.sub[0]?.method, "POST");
    assert.equal(subMsg.sub[0]?.path, "/api/graphql");

    sockets[0]!.emit({
      key: liveWatchKey(watch),
      status: 200,
      data: { data: { tasks: [{ id: "T-1" }] } },
    });
    assert.equal(received.length, 1);
    assert.deepEqual(received[0]?.data, { data: { tasks: [{ id: "T-1" }] } });

    unsub();
    assert.equal(hub.isConnected(), false);
    assert.equal(sockets[0]!.closed, true);
  } finally {
    globalThis.WebSocket = originalWs;
  }
});

const health = (uptimeSecs: number) => ({
  data: { health: { ok: true, service: "adi-app", version: "0.1.0", uptimeSecs } },
});
const uptimeOf = (data: HealthQuery) => data.health.uptimeSecs;

/** Each hook that fills a query from `/api/ws`, watching the uptime of the paired node `studio`. */
const liveHooks = {
  useLiveGraphql: (queryKey: QueryKey) =>
    useLiveGraphql({
      source: "studio",
      document: HealthDocument,
      queryKey,
      transform: uptimeOf,
    }),
  useLiveGraphqlMany: (queryKey: QueryKey) =>
    useLiveGraphqlMany(HealthDocument, [{ source: "studio", queryKey, transform: uptimeOf }])[0]!,
  useLiveEndpoints: (queryKey: QueryKey) =>
    useLiveEndpoints([
      {
        path: "/api/node/studio/api/health",
        queryKey,
        transform: (data) => uptimeOf((data as ReturnType<typeof health>).data),
      },
    ])[0]!,
};

/**
 * Mounts one of the real live hooks for the paired node `studio`, whose `/health` and `/api/ws` are
 * fakes, on a clock that only `advance` moves. With `read` it stands next to the query that a page
 * would have on the same key, and `read` is what that query gets over HTTP. `window` and the
 * container hold the few fields React reads to run a component that renders nothing.
 */
async function openPairedNode(
  context: TestContext,
  version: string,
  {
    useLive = liveHooks.useLiveGraphql,
    read,
  }: { useLive?: (queryKey: QueryKey) => boolean; read?: () => Promise<number> } = {},
) {
  interface Interval {
    run: () => void;
    every: number;
    due: number;
  }
  const intervals = new Set<Interval>();
  const sockets: FakeWebSocket[] = [];
  const cache = new QueryClient();
  const queryKey = ["uptime", "studio"];
  let now = Date.now();

  const node = {
    /** What `/health` answers from now on. */
    version,
    healthProbes: 0,
    /** What the hook returned on its last render. */
    live: false,
    uptime: () => cache.getQueryData(queryKey),
    /** What the page's query gets over HTTP from now on, and how often it has asked. */
    read,
    reads: 0,
    /** What the page had to show on its last render. */
    page: { uptime: undefined, error: null, loading: true } as {
      uptime: number | undefined;
      error: string | null;
      loading: boolean;
    },
    /** Sends a frame for the watch the tab last asked for. */
    async push(status: number, data: unknown) {
      await act(async () => {
        const socket = sockets.at(-1)!;
        const { sub } = JSON.parse(socket.sent.at(-1)!) as { sub: LiveWatch[] };
        socket.emit({ key: liveWatchKey(sub[0]!), status, data });
      });
      await node.settle();
    },
    /** Lets a read that has its answer reach the page, which React Query tells one task later. */
    async settle() {
      for (let task = 0; task < 2; task += 1)
        await act(() => new Promise<void>((resolve) => setTimeout(resolve, 0)));
    },
    async advance(ms: number) {
      const end = now + ms;
      for (;;) {
        const [next] = [...intervals].sort((a, b) => a.due - b.due);
        if (!next || next.due > end) break;
        now = next.due;
        next.due += next.every;
        await act(async () => next.run());
      }
      now = end;
    },
  };

  const globals: Record<string, unknown> = {
    IS_REACT_ACT_ENVIRONMENT: true,
    window: { location: { protocol: "https:", host: "app.adi" }, HTMLIFrameElement: class {} },
    WebSocket: class extends FakeWebSocket {
      constructor() {
        super();
        sockets.push(this);
        queueMicrotask(() => this.open());
      }
    },
    fetch: async (url: string) => {
      assert.equal(url, "/api/node/studio/api/health");
      node.healthProbes += 1;
      return { ok: true, json: async () => ({ version: node.version }) };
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
  const originalNow = Date.now;
  const wasServer = environmentManager.isServer();
  Object.assign(globalThis, globals);
  Date.now = () => now;
  // React Query was imported before there was a `window`, and on a server it never polls.
  environmentManager.setIsServer(() => false);

  function Watcher() {
    node.live = useLive(queryKey);
    const query = useQuery({
      queryKey,
      queryFn: () => {
        node.reads += 1;
        return node.read!();
      },
      enabled: node.read !== undefined,
      retry: false,
      refetchInterval: node.live ? false : 5_000,
    });
    node.page = {
      uptime: query.data,
      error: query.error?.message ?? null,
      loading: query.isPending,
    };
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
    resetRemoteGraphqlCache();
    environmentManager.setIsServer(() => wasServer);
    Date.now = originalNow;
    for (const [name, original] of originals) {
      if (original) Object.defineProperty(globalThis, name, original);
      else Reflect.deleteProperty(globalThis, name);
    }
  });
  await act(async () =>
    root.render(createElement(QueryClientProvider, { client: cache }, createElement(Watcher))),
  );
  await node.settle();
  return node;
}

// The showcase build never opens `/api/ws`, so the hook only does something under
// `VITE_APP_API_BASE=/api`, the second of the two runs in `test:primary`.
const primaryTest = IS_PRIMARY_APP ? test : test.skip;

primaryTest("useLiveGraphql returns to live push once a node's refusal lapses", async (context) => {
  // A dev build passes the version check whether or not it has the endpoint.
  const node = await openPairedNode(context, "0.1.0");
  assert.equal(node.live, true);

  await node.push(502, {
    ok: false,
    error:
      "studio has no /api/graphql endpoint — its adi is older than this one, so update it first",
  });
  assert.equal(node.live, false);

  // The mark has lapsed, but the server may still replay the refusal to a new subscriber.
  await node.advance(NODE_VERSION_TTL_MS + 1_000);
  assert.equal(node.live, false);
  assert.equal(node.healthProbes, 1);

  await node.advance(59_000);
  assert.equal(node.live, true);
  await node.push(200, health(42));
  assert.equal(node.uptime(), 42);
  assert.equal(node.healthProbes, 2);

  // A hook that is live again has nothing left to look for.
  await node.advance(NODE_VERSION_TTL_MS + 60_000);
  assert.equal(node.live, true);
  assert.equal(node.healthProbes, 2);
});

primaryTest("useLiveGraphql notices when a node it found too old is updated", async (context) => {
  const node = await openPairedNode(context, "1.58.0");
  assert.equal(node.live, false);

  await node.advance(NODE_VERSION_TTL_MS + 60_000);
  assert.equal(node.live, false);
  assert.equal(node.healthProbes, 2);

  node.version = "1.59.0";
  await node.advance(NODE_VERSION_TTL_MS + 60_000);
  assert.equal(node.live, true);
  assert.equal(node.healthProbes, 3);
});

const unreachable = "reaching studio: error sending request for url (http://127.0.0.1:10080/api)";
const failedFrames: Record<string, [status: number, data: unknown]> = {
  "a 502": [502, { ok: false, error: unreachable }],
  "a GraphQL error": [200, { data: null, errors: [{ message: "database is locked" }] }],
};

for (const [hook, useLive] of Object.entries(liveHooks)) {
  for (const [failure, frame] of Object.entries(failedFrames)) {
    // An endpoint's answer has no `errors` of its own to look for.
    if (hook === "useLiveEndpoints" && failure === "a GraphQL error") continue;

    primaryTest(`${hook} makes the page report ${failure} until a good answer`, async (context) => {
      const node = await openPairedNode(context, "0.1.0", { useLive, read: async () => 41 });
      await node.push(200, health(42));
      assert.deepEqual(node.page, { uptime: 42, error: null, loading: false });
      assert.equal(node.reads, 1);

      node.read = () => Promise.reject(new Error(unreachable));
      await node.push(...frame);
      assert.deepEqual(node.page, { uptime: 42, error: unreachable, loading: false });
      // The hub keeps asking the node, so the page does not poll it as well.
      await node.advance(60_000);
      assert.equal(node.reads, 2);
      assert.equal(node.live, true);

      await node.push(200, health(43));
      assert.deepEqual(node.page, { uptime: 43, error: null, loading: false });
      assert.equal(node.live, true);
      assert.equal(node.reads, 2);
    });
  }

  primaryTest(`${hook} drops a read that is still out when the node is back`, async (context) => {
    const node = await openPairedNode(context, "0.1.0", { useLive, read: async () => 41 });
    let timeOut: ((error: Error) => void) | undefined;
    node.read = () => new Promise((_, reject) => (timeOut = reject));
    await node.push(502, { ok: false, error: unreachable });
    // A failure worded another way is a new frame, and one read answers for both.
    await node.push(504, { ok: false, error: "studio did not answer in time" });
    assert.equal(node.reads, 2);

    await node.push(200, health(42));
    timeOut!(new Error("studio did not answer in time"));
    await node.settle();
    assert.deepEqual(node.page, { uptime: 42, error: null, loading: false });
  });

  primaryTest(`${hook} leaves a page that could not load on its error`, async (context) => {
    const node = await openPairedNode(context, "0.1.0", {
      useLive,
      read: () => Promise.reject(new Error(unreachable)),
    });
    const failed = { uptime: undefined, error: unreachable, loading: false };
    assert.deepEqual(node.page, failed);

    node.read = () => new Promise(() => {});
    await node.push(502, { ok: false, error: unreachable });
    assert.deepEqual(node.page, failed);
    assert.equal(node.reads, 1);

    await node.push(200, health(42));
    assert.deepEqual(node.page, { uptime: 42, error: null, loading: false });
  });
}
