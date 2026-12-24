/// <reference types="node" />
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

import { act } from "react";
import { createRoot } from "react-dom/client";
import { ChatThread } from "@design-system/ui";

import { useLinkedMessageScroll } from "./linked-message-scroll";

const messageHeight = 100;

/** As much of a DOM node as React draws a thread with, and the scrolling that the thread reads. */
class FakeNode {
  nodeType = 1;
  namespaceURI = "http://www.w3.org/1999/xhtml";
  style = {};
  attributes: Record<string, string> = {};
  parentNode?: FakeNode;
  children: FakeNode[] = [];
  listeners: { type: string; listener: (event: object) => void }[] = [];
  clientHeight = 5 * messageHeight;
  scrollTop = 0;
  /** Where the smooth scroll that is on its way ends. As in a browser, any other one stops it. */
  ride?: number;
  constructor(
    readonly ownerDocument: object,
    readonly tagName: string,
  ) {}
  /** That of the scroll area, whose only child holds the messages. */
  get scrollHeight() {
    return this.children[0].children.length * messageHeight;
  }
  scrollTo({ top }: { top: number }) {
    this.ride = undefined;
    this.scrollTop = Math.max(0, Math.min(top, this.scrollHeight - this.clientHeight));
  }
  addEventListener(type: string, listener: (event: object) => void) {
    this.listeners.push({ type, listener });
  }
  setAttribute(name: string, value: string) {
    this.attributes[name] = value;
  }
  removeAttribute(name: string) {
    delete this.attributes[name];
  }
  appendChild(child: FakeNode) {
    this.insertBefore(child);
  }
  insertBefore(child: FakeNode, next?: FakeNode) {
    child.parentNode?.removeChild(child);
    child.parentNode = this;
    this.children.splice(next ? this.children.indexOf(next) : this.children.length, 0, child);
  }
  removeChild(child: FakeNode) {
    this.children.splice(this.children.indexOf(child), 1);
    child.parentNode = undefined;
  }
  find(slot: string): FakeNode | undefined {
    for (const child of this.children) {
      const found = child.attributes["data-slot"] === slot ? child : child.find(slot);
      if (found) return found;
    }
  }
}

/** What the page draws: a room, and the message in it that the address names. */
interface View {
  room: string;
  messages: number;
  linked?: number;
  /** Whether this is what the server answered, and not the copy saved in the browser. */
  settled: boolean;
}

/** Opens a room in the thread that the page shows it in, five messages of which fit on the screen. */
async function openRoom(context: TestContext, first: Partial<View> = {}) {
  const document = {
    nodeType: 9,
    addEventListener() {},
    createElement: (tag: string) => new FakeNode(document, tag),
    createElementNS: (_namespace: string, tag: string) => new FakeNode(document, tag),
    createTextNode: (text: string) => new FakeNode(document, text),
  };
  const globals: Record<string, unknown> = {
    IS_REACT_ACT_ENVIRONMENT: true,
    window: { HTMLIFrameElement: class {} },
  };
  const originals = Object.keys(globals).map(
    (name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const,
  );
  Object.assign(globalThis, globals);

  let view: View = { room: "a", messages: 40, settled: true, ...first };
  let scrolls = 0;
  const page = new FakeNode(document, "div");
  const area = () => page.find("chat-thread-viewport")!;
  const centred = (message: number) => (message + 0.5) * messageHeight - area().clientHeight / 2;

  function Page({ room, messages, linked, settled }: View) {
    const followsLatest = useLinkedMessageScroll({
      link: linked === undefined ? "" : `${room}#${linked}`,
      settled,
      scroll: () => {
        scrolls++;
        area().ride = centred(linked!);
      },
    });
    return (
      <ChatThread key={room} autoScroll={followsLatest}>
        {Array.from({ length: messages }, (_, message) => (
          <p key={message} />
        ))}
      </ChatThread>
    );
  }
  const root = createRoot(page as unknown as Element);
  context.after(async () => {
    await act(async () => root.unmount());
    for (const [name, original] of originals) {
      if (original) Object.defineProperty(globalThis, name, original);
      else Reflect.deleteProperty(globalThis, name);
    }
  });

  const room = {
    get scrolls() {
      return scrolls;
    },
    /** The first and the last message on the screen. */
    get shown() {
      const top = area().scrollTop / messageHeight;
      return [Math.ceil(top), Math.floor(top) + 4];
    },
    shows: (message: number) => room.shown[0] <= message && message <= room.shown[1],
    draw: (change: Partial<View> = {}) =>
      act(async () => {
        view = { ...view, ...change };
        root.render(<Page {...view} />);
      }),
    /** The next frames go by: a smooth scroll ends, and the thread hears where it is now. */
    async frames() {
      const node = area();
      if (node.ride !== undefined) node.scrollTo({ top: node.ride });
      await act(async () => {
        for (const { type, listener } of node.listeners)
          if (type === "scroll") listener({ type, target: node });
      });
    },
    /** The reader goes to a message. */
    async read(message: number) {
      area().scrollTo({ top: centred(message) });
      await room.frames();
    },
  };
  await room.draw();
  return room;
}

test("new messages leave the reader of a linked message alone", async (context) => {
  const room = await openRoom(context, { linked: 3 });
  await room.frames();
  assert.deepEqual(room.shown, [1, 5]);
  for (const messages of [41, 42]) {
    await room.draw({ messages });
    await room.frames();
    assert.deepEqual(room.shown, [1, 5]);
  }

  await room.read(20);
  await room.draw({ messages: 43 });
  await room.frames();
  assert.deepEqual(room.shown, [18, 22], "whoever has read on is not brought back");

  await room.read(42);
  await room.draw({ messages: 44 });
  await room.frames();
  assert.deepEqual(room.shown, [39, 43], "whoever is at the end sees the new message");
  assert.equal(room.scrolls, 1);
});

test("a link works although the page is drawn again before the scroll has begun", async (context) => {
  const room = await openRoom(context, { linked: 3 });
  await room.draw();
  await room.frames();
  assert.deepEqual(room.shown, [1, 5]);
});

test("a linked message that the saved copy lacks is shown once it arrives", async (context) => {
  const room = await openRoom(context, { settled: false });
  await room.frames();
  assert.deepEqual(room.shown, [35, 39], "the room opens at its end meanwhile");
  await room.draw({ settled: true, messages: 60, linked: 45 });
  await room.draw();
  await room.frames();
  assert.ok(room.shows(45));
  assert.equal(room.scrolls, 1);
});

test("messages that the saved copy lacks do not push the linked one away", async (context) => {
  const room = await openRoom(context, { settled: false, linked: 39 });
  await room.frames();
  assert.ok(room.shows(39));
  await room.draw({ settled: true, messages: 60 });
  await room.draw();
  await room.frames();
  assert.ok(room.shows(39));
});

test("a server that answers late does not bring the reader back", async (context) => {
  const room = await openRoom(context, { settled: false, linked: 3 });
  await room.frames();
  await room.read(20);
  await room.draw({ settled: true, messages: 41 });
  await room.frames();
  assert.deepEqual(room.shown, [18, 22]);
});

test("a link works each time it is opened, and a room without one opens at its end", async (context) => {
  const room = await openRoom(context);
  for (const [change, shown, scrolls] of [
    [{}, [35, 39], 0],
    [{ linked: 3 }, [1, 5], 1],
    [{ linked: 30 }, [28, 32], 2],
    [{ linked: undefined }, [28, 32], 2],
    [{ linked: 30 }, [28, 32], 3],
    [{ room: "b", linked: undefined }, [35, 39], 3],
    [{ room: "a", linked: 30 }, [28, 32], 4],
  ] as const) {
    await room.draw(change);
    await room.frames();
    assert.deepEqual([room.shown, room.scrolls], [shown, scrolls], JSON.stringify(change));
  }
});
