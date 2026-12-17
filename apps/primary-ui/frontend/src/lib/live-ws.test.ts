/// <reference types="node" />
import assert from "node:assert/strict";
import { test } from "node:test";

import { LiveSocketHub, liveWatchKey, type LiveFrame } from "./live-ws";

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
