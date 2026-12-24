/// <reference types="node" />
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";

import { HealthDocument } from "../graphql/generated/graphql";
import { IS_PRIMARY_APP } from "./app-api";
import { resetRemoteGraphqlCache } from "./graphql-client";
import {
  LiveSocketHub,
  liveWatchKey,
  useLiveGraphql,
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

/**
 * Mounts the real `useLiveGraphql` for the paired node `studio`, whose `/health` and `/api/ws` are
 * fakes, on a clock that only `advance` moves. `window` and the container hold the few fields React
 * reads to run a component that renders nothing.
 */
async function openPairedNode(context: TestContext, version: string) {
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
    /** Sends a frame for the watch the tab last asked for. */
    push: (status: number, data: unknown) =>
      act(async () => {
        const socket = sockets.at(-1)!;
        const { sub } = JSON.parse(socket.sent.at(-1)!) as { sub: LiveWatch[] };
        socket.emit({ key: liveWatchKey(sub[0]!), status, data });
      }),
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
  Object.assign(globalThis, globals);
  Date.now = () => now;

  function Watcher() {
    node.live = useLiveGraphql({
      source: "studio",
      document: HealthDocument,
      queryKey,
      transform: (data) => data.health.uptimeSecs,
    });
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
    Date.now = originalNow;
    for (const [name, original] of originals) {
      if (original) Object.defineProperty(globalThis, name, original);
      else Reflect.deleteProperty(globalThis, name);
    }
  });
  await act(async () =>
    root.render(createElement(QueryClientProvider, { client: cache }, createElement(Watcher))),
  );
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
  await node.push(200, {
    data: { health: { ok: true, service: "adi-app", version: "0.1.0", uptimeSecs: 42 } },
  });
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
