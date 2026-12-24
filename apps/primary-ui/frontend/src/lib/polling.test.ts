/// <reference types="node" />
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

import { inRequestOrder, startPolling } from "./polling";

/**
 * Polls every second a node that takes `latency` to answer, in a visible tab and on a clock that
 * only `advance` moves.
 */
function pollNode(context: TestContext, latency: number, options?: { immediate: boolean }) {
  const timers = new Map<number, { run: () => void; due: number }>();
  let now = 0;
  let lastTimer = 0;
  const startTimer = (run: () => void, ms: number) => {
    timers.set(++lastTimer, { run, due: now + ms });
    return lastTimer;
  };
  const tab = { visibilityState: "visible" };
  const globals: Record<string, unknown> = {
    document: tab,
    setTimeout: startTimer,
    clearTimeout: (timer: number) => timers.delete(timer),
  };
  const originals = Object.keys(globals).map(
    (name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const,
  );
  Object.assign(globalThis, globals);
  context.after(() => {
    for (const [name, original] of originals) {
      if (original) Object.defineProperty(globalThis, name, original);
      else Reflect.deleteProperty(globalThis, name);
    }
  });

  const node = {
    failing: false,
    /** When each request was made. */
    asked: [] as number[],
    signal: undefined as AbortSignal | undefined,
  };
  const stop = startPolling(
    async (signal) => {
      node.asked.push(now);
      node.signal = signal;
      await new Promise<void>((resolve) => startTimer(resolve, latency));
      if (node.failing) throw new Error("the node is restarting");
    },
    1_000,
    options,
  );
  async function advance(ms: number) {
    const end = now + ms;
    for (;;) {
      const [next] = [...timers].sort(([, a], [, b]) => a.due - b.due);
      if (!next || next[1].due > end) break;
      timers.delete(next[0]);
      now = next[1].due;
      next[1].run();
      // Whatever the timer set off has run by the next task.
      await new Promise((resolve) => setImmediate(resolve));
    }
    now = end;
  }
  return { node, tab, stop, advance };
}

test("a slow node is asked again only once it has answered", async (context) => {
  const { node, advance } = pollNode(context, 2_500);
  await advance(9_000);
  assert.deepEqual(node.asked, [1_000, 4_500, 8_000]);
});

test("an immediate poll asks at once and then at the same pace, until it is stopped", async (context) => {
  const { node, stop, advance } = pollNode(context, 10, { immediate: true });
  await advance(1_500);
  assert.deepEqual(node.asked, [0, 1_010]);
  stop();
  await advance(10_000);
  assert.deepEqual(node.asked, [0, 1_010]);
});

test("stopping aborts the request in flight and makes no other", async (context) => {
  const { node, stop, advance } = pollNode(context, 2_500);
  await advance(1_500);
  assert.equal(node.signal?.aborted, false);
  stop();
  assert.equal(node.signal?.aborted, true);
  await advance(10_000);
  assert.deepEqual(node.asked, [1_000]);
});

test("a request that fails does not end the polling", async (context) => {
  const { node, advance } = pollNode(context, 500);
  node.failing = true;
  await advance(4_000);
  assert.deepEqual(node.asked, [1_000, 2_500, 4_000]);
});

test("a hidden tab asks for nothing until it is shown again", async (context) => {
  const { node, tab, advance } = pollNode(context, 0);
  tab.visibilityState = "hidden";
  await advance(60_000);
  assert.deepEqual(node.asked, []);
  tab.visibilityState = "visible";
  await advance(1_000);
  assert.deepEqual(node.asked, [61_000]);
});

/** A view, and requests for it that the test answers in any order it likes. */
function openView() {
  const shown: (string | null)[] = [];
  const view = inRequestOrder((value: string | null) => void shown.push(value));
  function ask(show: "setFrom" | "overrideFrom" = "setFrom") {
    let answer!: (value: string) => void;
    const done = view[show](new Promise<string>((resolve) => (answer = resolve)));
    return (value: string) => {
      answer(value);
      return done;
    };
  }
  return { shown, view, ask };
}

test("an answer never replaces the answer to a later request", async () => {
  const { shown, ask } = openView();
  const [peek, send, nextPeek] = [ask(), ask(), ask()];
  await send("the key");
  await peek("before the key");
  await nextPeek("its output");
  assert.deepEqual(shown, ["the key", "its output"]);
});

test("setting a value drops the answers that are still due", async () => {
  const { shown, view, ask } = openView();
  const peek = ask();
  view.set(null);
  const open = ask();
  await peek("the last session");
  await open("the new session");
  assert.deepEqual(shown, [null, "the new session"]);
});

test("the reply to opening a session replaces the peeks that got to the node before it", async () => {
  const { shown, ask } = openView();
  const open = ask("overrideFrom");
  const [peek, latePeek] = [ask(), ask()];
  await peek("no session yet");
  await open("the new session");
  await latePeek("no session yet");
  await ask()("its output");
  assert.deepEqual(shown, ["no session yet", "the new session", "its output"]);
});

test("a late reply to killing one session does not replace the next one", async () => {
  const { shown, view, ask } = openView();
  const kill = ask("overrideFrom");
  view.set(null);
  const open = ask("overrideFrom");
  await open("the next session");
  await kill("killed");
  assert.deepEqual(shown, [null, "the next session"]);
});

test("a late failure to open one session does not close the next one", async () => {
  const { view } = openView();
  const closed: string[] = [];
  function open(session: string) {
    const isCurrent = view.set(null);
    let fail!: (cause: Error) => void;
    const done = view
      .overrideFrom(new Promise<string>((_, reject) => (fail = reject)))
      .catch(() => {
        if (isCurrent()) closed.push(session);
      });
    return () => {
      fail(new Error("the node is restarting"));
      return done;
    };
  }
  const failFirst = open("the first");
  const failNext = open("the next");
  await failFirst();
  assert.deepEqual(closed, []);
  await failNext();
  assert.deepEqual(closed, ["the next"]);
});

test("a request that fails is reported and shows nothing", async () => {
  const { shown, view, ask } = openView();
  const peek = ask();
  await assert.rejects(view.setFrom(Promise.reject(new Error("no live session"))), /no live/);
  await peek("still running");
  assert.deepEqual(shown, ["still running"]);
});
