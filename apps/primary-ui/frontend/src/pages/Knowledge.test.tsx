/// <reference types="node" />
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";

import { appApiBase } from "../lib/app-api";
import { resetRemoteGraphqlCache } from "../lib/graphql-client";
import type { KnowledgeReembedResponse } from "../lib/knowledge";
import { setKnowledgeSource } from "../lib/knowledge-source";
import { Knowledge } from "./Knowledge";

type Listener = (event: object) => void;

/** As much of a DOM node as React draws the page with and a test reads back. */
class FakeNode {
  namespaceURI = "http://www.w3.org/1999/xhtml";
  style = {};
  dataset = {};
  value = "";
  attributes: Record<string, string> = {};
  parentNode?: FakeNode;
  childNodes: FakeNode[] = [];
  listeners: [type: string, listener: Listener][] = [];
  constructor(
    readonly ownerDocument: object,
    readonly tagName: string,
    readonly nodeType = 1,
    public nodeValue = "",
  ) {}
  addEventListener(type: string, listener: Listener) {
    this.listeners.push([type, listener]);
  }
  setAttribute(name: string, value: string | boolean) {
    this.attributes[name] = String(value);
  }
  removeAttribute(name: string) {
    delete this.attributes[name];
  }
  focus() {}
  showModal() {}
  close() {}
  replaceChildren() {}
  appendChild(child: FakeNode) {
    this.insertBefore(child);
  }
  insertBefore(child: FakeNode, next?: FakeNode) {
    child.parentNode?.removeChild(child);
    child.parentNode = this;
    this.childNodes.splice(next ? this.childNodes.indexOf(next) : this.childNodes.length, 0, child);
  }
  removeChild(child: FakeNode) {
    this.childNodes.splice(this.childNodes.indexOf(child), 1);
    child.parentNode = undefined;
  }
  get textContent(): string {
    return this.nodeValue + this.childNodes.map((child) => child.textContent).join("");
  }
  set textContent(text: string) {
    this.childNodes = [];
    this.nodeValue = text;
  }
  findAll(matches: (node: FakeNode) => boolean): FakeNode[] {
    return this.childNodes.flatMap((child) => [
      ...(matches(child) ? [child] : []),
      ...child.findAll(matches),
    ]);
  }
  fire(type: string) {
    for (let node: FakeNode | undefined = this; node; node = node.parentNode)
      for (const [each, listener] of node.listeners)
        if (each === type) listener({ type, target: this, button: 0, preventDefault() {} });
  }
}

const times = { createdAt: 1_700_000_000, updatedAt: 1_700_000_000 };
const team = {
  id: "global/team",
  level: "global",
  name: "team",
  provider: "sqlite",
  memory: false,
  notes: 2,
  embedded: 0,
  stale: 2,
  ...times,
};
const deploy = {
  id: "deploy",
  base: team.id,
  title: "Deploy",
  body: "Run the smoke checks first.",
  tags: [],
  embedded: false,
  chunks: 0,
  ...times,
};
/** What every machine holds, by the GraphQL field that reads it. */
const stored = (embedded: boolean): Record<string, object> => ({
  knowledge: { bases: [team], providers: [], model: null },
  knowledgeNotes: { base: team.id, notes: [{ ...deploy, embedded }] },
  searchKnowledge: {
    query: "deploy",
    semantic: true,
    bases: [team.id],
    hits: [{ ...deploy, embedded, score: 0.5, chunk: 0 }],
  },
});
/** The same fields by their REST routes, for a machine from before GraphQL. */
const restRoutes: Record<string, string> = {
  "/knowledge": "knowledge",
  "/knowledge/notes": "knowledgeNotes",
  "/knowledge/reembed": "reembedKnowledge",
};

/** Opens the page on machines of one version, which end a re-embed when a test tells them to. */
async function openKnowledge(context: TestContext, address: string, version = "1.59.0") {
  let running: { overGraphql: boolean; answer: (response: Response) => void } | undefined;
  let pressed = "";
  let embedded = false;

  async function fetch(url: string, init?: RequestInit) {
    const node = /\/node\/([^/]+)\/api\//.exec(url)?.[1];
    const path = url.slice(appApiBase(node).length);
    if (path === "/health") return Response.json({ version });
    const overGraphql = path === "/graphql";
    const operation = /(?:query|mutation) (\w)(\w+)/.exec(String(init?.body));
    const field = operation ? operation[1].toLowerCase() + operation[2] : restRoutes[path];
    if (field === "reembedKnowledge")
      return new Promise<Response>((answer) => {
        running = { overGraphql, answer };
      });
    const value = stored(embedded)[field];
    if (!value) return Response.json({ ok: false, error: "not in this test" }, { status: 500 });
    return Response.json(overGraphql ? { data: { [field]: value } } : value);
  }

  const document = {
    nodeType: 9,
    body: undefined as FakeNode | undefined,
    addEventListener() {},
    removeEventListener() {},
    createElement: (tag: string) => new FakeNode(document, tag),
    createElementNS: (_namespace: string, tag: string) => new FakeNode(document, tag),
    createTextNode: (text: string) => new FakeNode(document, "", 3, text),
    createDocumentFragment: () => new FakeNode(document, "", 11),
  };
  const body = (document.body = new FakeNode(document, "body"));
  const globals: Record<string, unknown> = {
    IS_REACT_ACT_ENVIRONMENT: true,
    document,
    window: {
      HTMLIFrameElement: class {},
      addEventListener() {},
      removeEventListener() {},
      // A notice hides itself after a while, which no test here waits for.
      setTimeout: () => 0,
      clearTimeout() {},
    },
    HTMLElement: class {},
    fetch,
  };
  const originals = Object.keys(globals).map(
    (name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const,
  );
  Object.assign(globalThis, globals);

  const cache = new QueryClient();
  const page = new FakeNode(document, "div");
  const root = createRoot(page as unknown as Element);
  context.after(async () => {
    await act(async () => root.unmount());
    cache.clear();
    // Both belong to a tab, which every test of a run shares.
    setKnowledgeSource();
    resetRemoteGraphqlCache();
    for (const [name, original] of originals) {
      if (original) Object.defineProperty(globalThis, name, original);
      else Reflect.deleteProperty(globalThis, name);
    }
  });

  /** Waits until `done`, and for one task more, in which the page draws all that came with it. */
  async function until(done: () => boolean) {
    let waiting: boolean;
    do {
      waiting = !done();
      await act(() => new Promise<void>((resolve) => setTimeout(resolve, 0)));
    } while (waiting);
  }
  const button = (label: string) =>
    [page, body]
      .flatMap((part) => part.findAll((node) => node.tagName === "button"))
      .find((node) => node.attributes["aria-label"] === label || node.textContent === label);
  async function click(label: string) {
    await until(() => button(label) !== undefined);
    await act(async () => button(label)!.fire("click"));
  }
  // A note that is embedded has no button for it any more.
  const isBusy = () => "disabled" in (button(pressed)?.attributes ?? {});
  /** Ends the re-embed that is running, and waits until the page has read again what it changed. */
  async function answer(reply: object, status = 200) {
    assert.ok(isBusy(), "a second re-embed cannot be started while one runs");
    running!.answer(Response.json(reply, { status }));
    await until(() => !isBusy() && cache.isFetching() === 0);
  }

  await act(async () =>
    root.render(
      <QueryClientProvider client={cache}>
        <MemoryRouter initialEntries={[address]}>
          <Knowledge />
        </MemoryRouter>
      </QueryClientProvider>,
    ),
  );
  return {
    click,
    text: () => page.textContent,
    /** What the page says in its corner, each after the role it says it with. */
    messages: () =>
      body
        .findAll((node) => ["alert", "status"].includes(node.attributes.role))
        .map((node) => `${node.attributes.role}: ${node.textContent}`),
    dialog: () => page.findAll((node) => node.tagName === "dialog")[0].textContent,
    async reembed(label = "Re-embed") {
      running = undefined;
      pressed = label;
      await click(label);
      await until(() => running !== undefined);
    },
    finish(report: Partial<KnowledgeReembedResponse>) {
      const { failed = [], ...counts } = report;
      embedded = Boolean(report.embedded);
      const done = { base: team.id, scanned: 2, embedded: 0, unchanged: 0, chunks: 0, ...counts };
      if (running!.overGraphql) return answer({ data: { reembedKnowledge: { ...done, failed } } });
      // As `KnowledgeReembed` in `adi-webapp-api` is written, without a list that is empty.
      return answer(failed.length > 0 ? { ...done, failed } : done);
    },
    refuse: (status: number, error: string) => answer({ ok: false, error }, status),
  };
}

test("a re-embed that is refused says why until the next one starts", async (context) => {
  const page = await openKnowledge(context, `/knowledge?base=${team.id}`);
  const refusal = "alert: Couldn’t re-embed the notes in team: embedding failed: no model on disk";
  await page.reembed();
  await page.refuse(500, "embedding failed: no model on disk");
  assert.deepEqual(page.messages(), [refusal]);

  await page.reembed();
  assert.deepEqual(page.messages(), [], "the refusal is gone while the next one runs");
  await page.finish({ embedded: 2, chunks: 3 });
  assert.deepEqual(page.messages(), ["status: Embedded 2 notes (3 chunks)."]);

  await page.reembed();
  assert.deepEqual(page.messages(), [], "and so is a notice");
  await page.refuse(500, "embedding failed: no model on disk");
  assert.deepEqual(page.messages(), [refusal], "the same refusal shows again");
  await page.click("Dismiss error");
  assert.deepEqual(page.messages(), []);
});

for (const [protocol, version] of [
  ["GraphQL", "1.59.0"],
  ["REST", "1.58.0"],
]) {
  test(`a paired machine that is out of time may still be re-embedding (${protocol})`, async (context) => {
    const page = await openKnowledge(context, `/knowledge?base=${team.id}&node=studio`, version);
    await page.reembed();
    await page.refuse(504, "studio did not answer in time");
    assert.deepEqual(page.messages(), [
      "alert: studio did not answer in time. It may still be re-embedding the notes in team.",
    ]);
  });

  test(`a re-embed on a paired machine says that it is done (${protocol})`, async (context) => {
    const page = await openKnowledge(context, `/knowledge?base=${team.id}&node=studio`, version);
    await page.reembed();
    await page.finish({ unchanged: 2 });
    assert.deepEqual(page.messages(), ["status: All 2 notes in team are already up to date."]);
  });
}

test("notes that a re-embed left out are an error with a reason, in a search too", async (context) => {
  const page = await openKnowledge(context, "/knowledge?q=deploy");
  await page.reembed("Embed base");
  const failed = ["deploy: embedding failed: no answer", "restore: embedding failed: no answer"];
  await page.finish({ failed });
  assert.deepEqual(page.messages(), [
    "alert: Embedded 0 of 2 notes in team (2 failed). First failure: deploy: embedding failed: no answer",
  ]);

  await page.reembed("Embed base");
  assert.deepEqual(page.messages(), [], "nothing is said while the next one runs");
});

test("a found note is shown as embedded once its base is, without another search", async (context) => {
  const page = await openKnowledge(context, "/knowledge?q=deploy");
  await page.reembed("Embed base");
  assert.match(page.text(), /not embedded/i);
  await page.finish({ embedded: 2, chunks: 3 });
  assert.doesNotMatch(page.text(), /not embedded/i);
});

test("a dialog does not take the error of a re-embed for its own", async (context) => {
  const page = await openKnowledge(context, `/knowledge?base=${team.id}`);
  await page.reembed();
  await page.click("New note");
  await page.refuse(500, "embedding failed: no model on disk");
  assert.doesNotMatch(page.dialog(), /no model on disk/);
  assert.match(page.messages().join(), /no model on disk/);
});
