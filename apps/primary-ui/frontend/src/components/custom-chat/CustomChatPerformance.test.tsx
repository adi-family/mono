/// <reference types="node" />
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, Profiler, useCallback, useMemo, useRef } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";

import {
  CustomChatComposerProvider,
  useCustomChatComposerActions,
  useCustomChatComposerSelector,
  visiblePendingMessages,
} from "../../lib/custom-chat-composer";
import type {
  CustomChatMessage,
  CustomChatParticipant,
  CustomChatRoomView,
} from "../../lib/custom-chats";
import { CustomChatComposerDock } from "./CustomChatComposerDock";
import { CustomChatMessageRow } from "./CustomChatMessageRow";
import { useCustomChatMentionAutocomplete } from "./useCustomChatMentions";

type Listener = (event: Record<string, unknown>) => void;

class FakeNode {
  namespaceURI = "http://www.w3.org/1999/xhtml";
  style: Record<string, string> = {};
  dataset: Record<string, string> = {};
  value = "";
  contentEditable = "inherit";
  attributes: Record<string, string> = {};
  parentNode?: FakeNode;
  childNodes: FakeNode[] = [];
  listeners: [type: string, listener: Listener][] = [];
  constructor(
    readonly ownerDocument: FakeDocument,
    readonly tagName: string,
    readonly nodeType = 1,
    public nodeValue = "",
  ) {}
  get firstChild() {
    return this.childNodes[0] ?? null;
  }
  get lastChild() {
    return this.childNodes[this.childNodes.length - 1] ?? null;
  }
  get nextSibling(): FakeNode | null {
    if (!this.parentNode) return null;
    const idx = this.parentNode.childNodes.indexOf(this);
    return idx >= 0 ? (this.parentNode.childNodes[idx + 1] ?? null) : null;
  }
  get previousSibling(): FakeNode | null {
    if (!this.parentNode) return null;
    const idx = this.parentNode.childNodes.indexOf(this);
    return idx > 0 ? (this.parentNode.childNodes[idx - 1] ?? null) : null;
  }
  addEventListener(type: string, listener: Listener) {
    this.listeners.push([type, listener]);
  }
  removeEventListener(type: string, listener: Listener) {
    this.listeners = this.listeners.filter(([t, l]) => t !== type || l !== listener);
  }
  focus() {
    this.ownerDocument.activeElement = this;
  }
  contains(node: unknown): boolean {
    if (node === this) return true;
    return this.childNodes.some((child) => child.contains(node));
  }
  setAttribute(name: string, value: string | boolean) {
    this.attributes[name] = String(value);
    if (name.startsWith("data-")) {
      const camel = name.slice(5).replace(/-([a-z])/g, (_, c: string) => c.toUpperCase());
      this.dataset[camel] = String(value);
    }
  }
  removeAttribute(name: string) {
    delete this.attributes[name];
    if (name.startsWith("data-")) {
      const camel = name.slice(5).replace(/-([a-z])/g, (_, c: string) => c.toUpperCase());
      delete this.dataset[camel];
    }
  }
  getAttribute(name: string): string | null {
    return name in this.attributes ? this.attributes[name]! : null;
  }
  querySelector(selector: string): FakeNode | null {
    const attrMatch = selector.match(/^\[([a-zA-Z0-9_-]+)=["']?([^"'\]]+)["']?\]$/);
    if (attrMatch) {
      const [, attr, val] = attrMatch;
      return this.find((n) => n.attributes[attr] === val) ?? null;
    }
    return null;
  }
  querySelectorAll() {
    return [];
  }
  scrollTo() {}
  requestSubmit() {
    const form = this.tagName === "FORM" ? this : null;
    if (!form) return;
    form.fire("submit");
  }
  append(...nodes: FakeNode[]) {
    for (const node of nodes) this.appendChild(node);
  }
  appendChild(child: FakeNode) {
    this.insertBefore(child);
  }
  insertBefore(child: FakeNode, next?: FakeNode) {
    child.parentNode?.removeChild(child);
    child.parentNode = this;
    this.childNodes.splice(next ? this.childNodes.indexOf(next) : this.childNodes.length, 0, child);
  }
  removeChild(child: FakeNode) {
    const idx = this.childNodes.indexOf(child);
    if (idx >= 0) this.childNodes.splice(idx, 1);
    child.parentNode = undefined;
  }
  remove() {
    this.parentNode?.removeChild(this);
  }
  replaceChildren(...nodes: FakeNode[]) {
    this.childNodes = [];
    for (const node of nodes) {
      for (const child of node.nodeType === 11 ? [...node.childNodes] : [node]) {
        this.appendChild(child);
      }
    }
  }
  get textContent(): string {
    return this.nodeValue + this.childNodes.map((child) => child.textContent).join("");
  }
  set textContent(text: string) {
    this.childNodes = [];
    this.nodeValue = text;
  }
  find(matches: (node: FakeNode) => boolean): FakeNode | undefined {
    for (const child of this.childNodes) {
      if (matches(child)) return child;
      const found = child.find(matches);
      if (found) return found;
    }
  }
  findAll(matches: (node: FakeNode) => boolean, out: FakeNode[] = []): FakeNode[] {
    for (const child of this.childNodes) {
      if (matches(child)) out.push(child);
      child.findAll(matches, out);
    }
    return out;
  }
  fire(type: string, extra: Record<string, unknown> = {}) {
    let defaultPrevented = false;
    const event: Record<string, unknown> = {
      type,
      target: this,
      currentTarget: this,
      bubbles: true,
      cancelable: true,
      preventDefault() {
        defaultPrevented = true;
      },
      stopPropagation() {},
      get defaultPrevented() {
        return defaultPrevented;
      },
      ...extra,
    };
    const path: FakeNode[] = [];
    for (let node: FakeNode | undefined = this; node; node = node.parentNode) {
      path.push(node);
    }
    for (const node of path) {
      event.currentTarget = node;
      for (const [each, listener] of [...node.listeners]) {
        if (each === type) listener(event);
      }
    }
    for (const [each, listener] of [...this.ownerDocument.listeners]) {
      if (each === type) listener(event);
    }
  }
}

class FakeDocument {
  nodeType = 9;
  activeElement: FakeNode | null = null;
  listeners: [type: string, listener: Listener][] = [];
  addListenerCounts: Record<string, number> = {};
  createRangeCount = 0;
  body: FakeNode;
  documentElement: FakeNode;

  constructor() {
    this.body = new FakeNode(this, "BODY");
    this.documentElement = new FakeNode(this, "HTML");
    this.documentElement.appendChild(this.body);
  }
  createElement(tag: string) {
    return new FakeNode(this, tag.toUpperCase());
  }
  createElementNS(_ns: string, tag: string) {
    return new FakeNode(this, tag.toUpperCase());
  }
  createTextNode(text: string) {
    return new FakeNode(this, "#text", 3, text);
  }
  createDocumentFragment() {
    return new FakeNode(this, "#fragment", 11);
  }
  createRange() {
    this.createRangeCount += 1;
    return {
      startContainer: this.body as FakeNode,
      endContainer: this.body as FakeNode,
      startOffset: 0,
      endOffset: 0,
      selectNodeContents() {},
      setStart() {},
      setEnd() {},
      collapse() {},
      cloneContents: () => this.createDocumentFragment(),
      getBoundingClientRect: () => ({ left: 0, top: 0, bottom: 0, width: 0, height: 0 }),
    };
  }
  addEventListener(type: string, listener: Listener) {
    this.addListenerCounts[type] = (this.addListenerCounts[type] ?? 0) + 1;
    this.listeners.push([type, listener]);
  }
  removeEventListener(type: string, listener: Listener) {
    this.listeners = this.listeners.filter(([t, l]) => t !== type || l !== listener);
  }
  dispatch(type: string) {
    for (const [each, listener] of [...this.listeners]) {
      if (each === type) listener({ type, target: this });
    }
  }
}

function installFakeDom(t: TestContext) {
  const doc = new FakeDocument();
  const container = doc.createElement("div");
  doc.body.appendChild(container);
  let selectionRange: { endContainer: FakeNode; endOffset: number } | null = null;

  const globals: Record<string, unknown> = {
    IS_REACT_ACT_ENVIRONMENT: true,
    document: doc,
    HTMLElement: FakeNode,
    Element: FakeNode,
    Node: FakeNode,
    window: {
      document: doc,
      HTMLIFrameElement: class {},
      location: { origin: "https://app.adi", protocol: "https:", host: "app.adi" },
      addEventListener() {},
      removeEventListener() {},
      requestAnimationFrame: (cb: FrameRequestCallback) => {
        cb(0);
        return 1;
      },
      cancelAnimationFrame() {},
      setTimeout: globalThis.setTimeout.bind(globalThis),
      clearTimeout: globalThis.clearTimeout.bind(globalThis),
      matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
      getSelection: () => ({
        rangeCount: selectionRange ? 1 : 0,
        isCollapsed: true,
        anchorNode: selectionRange?.endContainer ?? null,
        getRangeAt: () =>
          selectionRange
            ? {
                startContainer: selectionRange.endContainer,
                startOffset: selectionRange.endOffset,
                endContainer: selectionRange.endContainer,
                endOffset: selectionRange.endOffset,
                getBoundingClientRect: () => ({ left: 0, top: 0, bottom: 0, width: 0, height: 0 }),
              }
            : null,
        removeAllRanges() {},
        addRange() {},
      }),
    },
    localStorage: {
      getItem: () => null,
      setItem() {},
      removeItem() {},
    },
  };

  const originals = Object.keys(globals).map(
    (name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const,
  );
  Object.assign(globalThis, globals);

  t.after(() => {
    for (const [name, original] of originals) {
      if (original) Object.defineProperty(globalThis, name, original);
      else Reflect.deleteProperty(globalThis, name);
    }
  });

  return {
    doc,
    container,
    setSelection(node: FakeNode | null, offset = 0) {
      selectionRange = node ? { endContainer: node, endOffset: offset } : null;
    },
  };
}

const participants: CustomChatParticipant[] = [
  { kind: "agent", id: "designer", label: "Designer" },
  { kind: "agent", id: "writer", label: "Writer" },
];

const baseMessages: CustomChatMessage[] = [
  {
    id: "m1",
    sender_kind: "agent",
    sender_id: "designer",
    sender_label: "Designer",
    text: "Welcome to the room",
    at: 1000,
  },
  {
    id: "m2",
    sender_kind: "user",
    sender_id: "local",
    sender_label: "You",
    text: "Thanks!",
    at: 2000,
  },
];

const emptyMap = new Map();
const emptyMentions: never[] = [];
const emptyHandles: never[] = [];

test("typing in CustomChatComposerDock never re-renders unchanged CustomChatMessageRow items and rapid consecutive sends queue without disabling composer", async (t) => {
  const { doc, container } = installFakeDom(t);

  const requests: Array<{
    body: Record<string, unknown>;
    settle: (res: Response) => void;
  }> = [];

  const origFetch = globalThis.fetch;
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    if (!String(url).endsWith("/custom-chats/message")) {
      return Response.json({});
    }
    return new Promise<Response>((resolve) => {
      requests.push({
        body: JSON.parse(String(init?.body ?? "{}")),
        settle: resolve,
      });
    });
  }) as typeof fetch;
  t.after(() => {
    globalThis.fetch = origFetch;
  });

  let rowCommits = 0;
  let composerActionsRef: ReturnType<typeof useCustomChatComposerActions> | null = null;

  function Harness() {
    const actions = useCustomChatComposerActions("room-1", undefined);
    composerActionsRef = actions;
    const editingId = useCustomChatComposerSelector(
      "room-1",
      undefined,
      (s) => s.editingMessage?.id,
    );
    const pendingMessages = useCustomChatComposerSelector(
      "room-1",
      undefined,
      (s) => s.pendingMessages,
    );
    const composerRef = useRef<HTMLDivElement>(null);
    const messagesRef = useRef<readonly CustomChatMessage[]>(baseMessages);
    const noop = useCallback(() => {}, []);
    const noopSetReact = useCallback((_u: (cur: string | null) => string | null) => {}, []);

    const visiblePending = useMemo(
      () => visiblePendingMessages(baseMessages, pendingMessages, { viewerId: "local" }),
      [pendingMessages],
    );

    return (
      <div>
        <Profiler
          id="existing-rows"
          onRender={() => {
            rowCommits += 1;
          }}
        >
          {baseMessages.map((msg, idx) => (
            <CustomChatMessageRow
              key={msg.id}
              msg={msg}
              prevMsg={idx > 0 ? baseMessages[idx - 1] : undefined}
              index={idx}
              participants={participants}
              roomUrl="https://app.adi/chats/custom/room-1"
              roomDisplayTitle="Team Room"
              isDirectUserChat={false}
              effectiveViewerId="local"
              askingUser={null}
              agentsByKey={emptyMap}
              profilesById={emptyMap}
              markdownMentions={emptyMentions}
              highlightedMentionHandles={emptyHandles}
              isEditing={editingId === msg.id}
              isHighlighted={false}
              isReacting={false}
              copiedAction={null}
              autoEmbedGifUrls={false}
              onSetReactingMessageId={noopSetReact}
              onToggleReaction={noop}
              onStartReplyTo={noop}
              onStartEditMessage={noop}
              onScrollToMessage={noop}
              onInsertMentionHandle={noop}
              onFlashCopied={noop}
              onSnippetSend={noop}
              onUpdateModelContext={noop}
            />
          ))}
        </Profiler>

        {visiblePending.map((pending, idx) => (
          <CustomChatMessageRow
            key={pending.clientId}
            msg={{
              id: pending.clientId,
              sender_kind: "user",
              sender_id: "local",
              sender_label: "You",
              text: pending.text,
              at: pending.at,
              ...(pending.replyTo ? { reply_to: pending.replyTo } : {}),
            }}
            prevMsg={baseMessages[baseMessages.length - 1]}
            index={baseMessages.length + idx}
            participants={participants}
            roomUrl="https://app.adi/chats/custom/room-1"
            roomDisplayTitle="Team Room"
            isDirectUserChat={false}
            effectiveViewerId="local"
            askingUser={null}
            agentsByKey={emptyMap}
            profilesById={emptyMap}
            markdownMentions={emptyMentions}
            highlightedMentionHandles={emptyHandles}
            isEditing={false}
            isHighlighted={false}
            isReacting={false}
            copiedAction={null}
            autoEmbedGifUrls={false}
            deliveryStatus={pending.status}
            deliveryError={pending.error}
            onRetryPending={actions.retryPendingMessage}
            onDismissPending={actions.dismissPendingMessage}
            onSetReactingMessageId={noopSetReact}
            onToggleReaction={noop}
            onStartReplyTo={noop}
            onStartEditMessage={noop}
            onScrollToMessage={noop}
            onInsertMentionHandle={noop}
            onFlashCopied={noop}
            onSnippetSend={noop}
            onUpdateModelContext={noop}
          />
        ))}

        <CustomChatComposerDock
          roomId="room-1"
          participants={participants}
          profilesById={emptyMap}
          roomDisplayTitle="Team Room"
          roomMessagesRef={messagesRef}
          composerRef={composerRef}
          voiceBusy={false}
          onVoiceBusyChange={noop}
          gifsEnabled={false}
          onFocusComposer={noop}
          onStartEditMessage={noop}
          onSnippetSend={noop}
          effectiveViewerId="local"
          askingUser={null}
        />
      </div>
    );
  }

  const cache = new QueryClient();
  const root = createRoot(container as unknown as Element);
  t.after(async () => {
    await act(async () => root.unmount());
    cache.clear();
  });

  await act(async () => {
    root.render(
      <QueryClientProvider client={cache}>
        <MemoryRouter>
          <CustomChatComposerProvider>
            <Harness />
          </CustomChatComposerProvider>
        </MemoryRouter>
      </QueryClientProvider>,
    );
  });

  assert.ok(composerActionsRef, "actions mounted");
  const initialRowCommits = rowCommits;
  const selectionRegistrationsBeforeTyping = doc.addListenerCounts.selectionchange ?? 0;

  // Simulate typing 5 characters into the composer (no `@` mentions).
  for (const text of ["H", "He", "Hel", "Hell", "Hello"]) {
    await act(async () => {
      composerActionsRef!.setDraft(text);
    });
  }

  assert.equal(
    rowCommits,
    initialRowCommits,
    "typing in the composer must not re-render existing CustomChatMessageRow items",
  );
  assert.equal(
    doc.addListenerCounts.selectionchange ?? 0,
    selectionRegistrationsBeforeTyping,
    "selectionchange listener must not be re-registered on draft.length changes",
  );

  // Submit 2 consecutive messages rapidly via the ChatComposer form.
  const form = container.find((n) => n.attributes["data-slot"] === "chat-composer");
  const input = container.find((n) => n.attributes["data-slot"] === "chat-composer-input");
  assert.ok(form && input, "composer form and input rendered");

  await act(async () => {
    form.fire("submit");
  });

  // Immediately after first submit: composer is NOT disabled, and optimistic row #1 is sending.
  assert.equal(
    input.attributes["aria-disabled"],
    undefined,
    "composer stays enabled while sending",
  );
  assert.equal(requests.length, 1);
  assert.equal(requests[0]!.body.text, "Hello");

  // Type and send a second message immediately while #1 is still in flight.
  await act(async () => {
    composerActionsRef!.setDraft("Second consecutive");
  });
  await act(async () => {
    form.fire("submit");
  });

  assert.equal(
    input.attributes["aria-disabled"],
    undefined,
    "composer remains enabled after 2nd send",
  );
  assert.equal(requests.length, 1, "2nd message waits in FIFO queue until 1st settles");

  const pendingArticles = container.findAll((n) => "data-delivery-status" in n.attributes);
  assert.equal(pendingArticles.length, 2);
  assert.equal(pendingArticles[0]!.attributes["data-delivery-status"], "sending");
  assert.equal(pendingArticles[1]!.attributes["data-delivery-status"], "queued");

  // User starts typing a 3rd draft while #1 fails.
  await act(async () => {
    composerActionsRef!.setDraft("Draft in progress");
  });

  // Fail request #1 -> row #1 shows failed status with Retry & Dismiss, draft is NOT clobbered.
  await act(async () => {
    requests[0]!.settle(Response.json({ ok: false, error: "hub timeout" }, { status: 502 }));
    await new Promise((r) => setTimeout(r, 0));
  });

  const failedBtn = container.find((n) => n.attributes["data-slot"] === "messenger-retry-pending");
  const dismissBtn = container.find(
    (n) => n.attributes["data-slot"] === "messenger-dismiss-pending",
  );
  assert.ok(failedBtn, "Retry button shown on failed optimistic message");
  assert.ok(dismissBtn, "Dismiss button shown on failed optimistic message");
  assert.equal(input.textContent, "Draft in progress", "failed send must not clobber active draft");

  // Request #2 automatically advanced to sending!
  assert.equal(requests.length, 2);
  assert.equal(requests[1]!.body.text, "Second consecutive");

  // Settle request #2 cleanly -> only the failed #1 remains.
  const roomAfter2: CustomChatRoomView = {
    room: {
      id: "room-1",
      title: "Team Room",
      participants,
      messages: [
        ...baseMessages,
        {
          id: "m3",
          sender_kind: "user",
          sender_id: "local",
          sender_label: "You",
          text: "Second consecutive",
          at: 3000,
        },
      ],
      created_at: 1,
      updated_at: 3000,
    },
    running_agents: [],
  };
  await act(async () => {
    requests[1]!.settle(Response.json(roomAfter2));
    await new Promise((r) => setTimeout(r, 0));
  });

  const remainingPending = container.findAll((n) => "data-delivery-status" in n.attributes);
  assert.equal(remainingPending.length, 1);
  assert.equal(remainingPending[0]!.attributes["data-delivery-status"], "failed");
});

test("useCustomChatMentionAutocomplete skips DOM cloning on selectionchange when draft has no @", async (t) => {
  const { doc, container, setSelection } = installFakeDom(t);
  let setDraftExternal: (next: string) => void = () => {};

  function MentionHarness() {
    const composerRef = useRef<HTMLDivElement>(null);
    const [draft, setDraft] = [
      (MentionHarness as unknown as { draft: string }).draft,
      (next: string | ((prev: string) => string)) => {
        const cur = (MentionHarness as unknown as { draft: string }).draft;
        (MentionHarness as unknown as { draft: string }).draft =
          typeof next === "function" ? next(cur) : next;
      },
    ];
    setDraftExternal = setDraft;
    useCustomChatMentionAutocomplete({
      roomId: "r1",
      participants,
      draft,
      setDraft,
      composerRef,
      focusComposer: () => {},
      profilesById: emptyMap,
    });
    return (
      <div ref={composerRef}>
        <div data-slot="chat-composer-input">{draft}</div>
      </div>
    );
  }
  (MentionHarness as unknown as { draft: string }).draft = "plain text without mentions";

  const root = createRoot(container as unknown as Element);
  t.after(async () => {
    await act(async () => root.unmount());
  });

  await act(async () => {
    root.render(<MentionHarness />);
  });

  const editable = container.find((n) => n.attributes["data-slot"] === "chat-composer-input")!;
  doc.activeElement = editable;
  setSelection(editable.firstChild, 5);
  const rangesBefore = doc.createRangeCount;

  // Dispatch multiple selectionchange events when there is no `@` in draft.
  await act(async () => {
    doc.dispatch("selectionchange");
    doc.dispatch("selectionchange");
    doc.dispatch("selectionchange");
  });

  assert.equal(
    doc.createRangeCount,
    rangesBefore,
    "selectionchange must not create DOM ranges when no @ is present in draft",
  );
  void setDraftExternal;
});
