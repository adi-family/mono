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
import { setKnowledgeSource, setKnowledgeSources } from "../lib/knowledge-source";
import { Knowledge } from "./Knowledge";

type Listener = (event: object) => void;

/** As much of a DOM node as React draws the page with and a test reads back. */
class FakeNode {
  namespaceURI = "http://www.w3.org/1999/xhtml";
  style = {};
  dataset = {};
  value = "";
  /** React gives an input its name as a property, not as an attribute. */
  name?: string;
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
const restore = { ...deploy, id: "restore", title: "Restore" };
/** What every machine holds, by the GraphQL field that reads it, with so many notes embedded. */
const stored = (embedded: number): Record<string, object> => {
  const notes = [deploy, restore].map((note, index) => ({ ...note, embedded: index < embedded }));
  return {
    knowledge: {
      bases: [{ ...team, embedded, stale: notes.length - embedded }],
      providers: [],
      model: null,
    },
    knowledgeNotes: { base: team.id, notes },
    searchKnowledge: {
      query: "deploy",
      semantic: true,
      bases: [team.id],
      hits: notes.map((note) => ({ ...note, score: 0.5, chunk: 0 })),
    },
  };
};
/** The same fields by their REST routes, for a machine from before GraphQL. */
const restRoutes: Record<string, string> = {
  "/knowledge": "knowledge",
  "/knowledge/notes": "knowledgeNotes",
  "/knowledge/reembed": "reembedKnowledge",
};

/** Opens the page on machines of one version, which end a change when a test tells them to. */
async function openKnowledge(context: TestContext, address: string, version = "1.59.0") {
  let running: { overGraphql: boolean; answer: (response: Response) => void } | undefined;
  let busyButton = "";
  let embedded = 0;
  let reachable = true;

  async function fetch(url: string, init?: RequestInit) {
    const node = /\/node\/([^/]+)\/api\//.exec(url)?.[1];
    const path = url.slice(appApiBase(node).length);
    if (path === "/health") return Response.json({ version });
    const overGraphql = path === "/graphql";
    const operation = /(?:query|mutation) (\w)(\w+)/.exec(String(init?.body));
    const field = operation ? operation[1].toLowerCase() + operation[2] : restRoutes[path];
    if (field === "reembedKnowledge" || field === "editKnowledgeNote")
      return new Promise<Response>((answer) => {
        running = { overGraphql, answer };
      });
    const value = stored(embedded)[field];
    if (!value || !reachable)
      return Response.json({ ok: false, error: "not in this test" }, { status: 500 });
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
  /** Starts a change, which has the button `label` turned off for as long as it runs. */
  async function start(label: string, press: () => Promise<void>) {
    running = undefined;
    busyButton = label;
    await press();
    await until(() => running !== undefined);
  }
  // The button is gone once there is nothing left to embed, or once a save has ended.
  const isBusy = () => "disabled" in (button(busyButton)?.attributes ?? {});
  /** Waits until nothing is read any more, twice, as what was read can have the page read more. */
  async function settle() {
    for (let turn = 0; turn < 2; turn += 1) await until(() => cache.isFetching() === 0);
  }
  /** Ends the change that is running, and waits until the page has read again what it changed. */
  async function answer(reply: object, status = 200) {
    assert.ok(isBusy(), "a change cannot be started again while it runs");
    running!.answer(Response.json(reply, { status }));
    await until(() => !isBusy() && cache.isFetching() === 0);
    await settle();
  }
  const dialog = () => page.findAll((node) => node.tagName === "dialog")[0];
  const form = () => dialog().findAll((node) => node.tagName === "form")[0];
  const field = (name: string) => form().findAll((node) => node.name === name)[0];
  const submit = () => act(async () => form().fire("submit"));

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
    /** What the open dialog says, and nothing while none is open. */
    dialog: () => dialog()?.textContent ?? "",
    typed: (name: string) => field(name).value,
    /** A form also takes what a field holds when it is left, which React hears without a real DOM. */
    async type(name: string, value: string) {
      field(name).value = value;
      await act(async () => field(name).fire("focusout"));
    },
    save: () => start("Saving…", submit),
    /** Presses save, which need not send anything. */
    async trySave() {
      await submit();
      await settle();
    },
    reembed: (label = "Re-embed") => start(label, () => click(label)),
    finish(report: Partial<KnowledgeReembedResponse>) {
      const { failed = [], ...counts } = report;
      const done = { base: team.id, scanned: 2, embedded: 0, unchanged: 0, chunks: 0, ...counts };
      embedded = done.embedded + done.unchanged;
      if (running!.overGraphql) return answer({ data: { reembedKnowledge: { ...done, failed } } });
      // As `KnowledgeReembed` in `adi-webapp-api` is written, without a list that is empty.
      return answer(failed.length > 0 ? { ...done, failed } : done);
    },
    refuse: (status: number, error: string) => answer({ ok: false, error }, status),
    /** Changes how many of the notes are embedded. The page is not told. */
    setEmbedded(count: number) {
      embedded = count;
    },
    /** Reads the counts of the base again, as the page does by itself from time to time. */
    async poll() {
      await act(() => cache.refetchQueries({ queryKey: ["knowledge"] }));
      await settle();
    },
    /** Has every read fail from now on. */
    disconnect() {
      reachable = false;
    },
    /** The listed notes that are said not to be embedded. */
    notEmbedded: () =>
      page
        .findAll((node) => node.attributes["data-slot"] === "knowledge-note-row")
        .filter((row) => row.textContent.includes("not embedded"))
        .map((row) => row.attributes["data-note-id"]),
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

  // As after a change of the model.
  page.setEmbedded(0);
  await page.poll();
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

test("notes that a re-embed embedded before it failed are shown as embedded", async (context) => {
  const page = await openKnowledge(context, "/knowledge?q=deploy");
  await page.reembed("Embed base");
  page.setEmbedded(1);
  await page.refuse(500, "disk full");
  assert.deepEqual(page.notEmbedded(), ["restore"]);
});

test("notes that a paired machine embeds after it was out of time are shown as embedded", async (context) => {
  setKnowledgeSource("studio");
  const page = await openKnowledge(context, "/knowledge?q=deploy&node=studio");
  await page.reembed("Embed base");
  await page.refuse(504, "studio did not answer in time");
  await page.click("Dismiss error");
  assert.deepEqual(page.notEmbedded(), ["deploy", "restore"]);

  page.setEmbedded(1);
  await page.poll();
  assert.deepEqual(page.notEmbedded(), ["restore"]);
  page.setEmbedded(2);
  await page.poll();
  assert.deepEqual(page.notEmbedded(), []);
});

test("a re-embed on a machine that cannot be reached leaves the notes on the page", async (context) => {
  const page = await openKnowledge(context, `/knowledge?base=${team.id}&node=studio`);
  await page.reembed();
  page.disconnect();
  await page.refuse(502, "the mesh gateway could not reach studio");
  assert.deepEqual(page.notEmbedded(), ["deploy", "restore"]);
});

test("a dialog does not take the error of a re-embed for its own", async (context) => {
  const page = await openKnowledge(context, `/knowledge?base=${team.id}`);
  await page.reembed();
  await page.click("New note");
  await page.refuse(500, "embedding failed: no model on disk");
  assert.doesNotMatch(page.dialog(), /no model on disk/);
  assert.match(page.messages().join(), /no model on disk/);
});

test("a dialog opened during a re-embed does not wait for it", async (context) => {
  const page = await openKnowledge(context, `/knowledge?base=${team.id}`);
  await page.reembed();
  for (const clicks of [
    ["New note"],
    ["New knowledge base"],
    ["More actions", "Delete note"],
    ["Base actions", "Delete base"],
  ]) {
    for (const label of clicks) await page.click(label);
    assert.doesNotMatch(page.dialog(), /Saving|Creating|Working/, clicks.join(" > "));
    await page.click("Cancel");
    assert.equal(page.dialog(), "", clicks.join(" > "));
  }
});

test("a note is not changed while its base is re-embedded, but can be once that has ended", async (context) => {
  const refusal = /This knowledge base is being re-embedded/;
  const page = await openKnowledge(context, `/knowledge?base=${team.id}`);
  await page.reembed();
  await page.click("More actions");
  await page.click("Delete note");
  await page.click("Delete note");
  assert.match(page.dialog(), refusal);
  await page.click("Cancel");

  await page.click("Edit note");
  await page.type("title", "Deploy on Fridays");
  await page.trySave();
  assert.match(page.dialog(), refusal);
  await page.refuse(500, "embedding failed: no model on disk");
  assert.doesNotMatch(page.dialog(), refusal);
  assert.equal(page.typed("title"), "Deploy on Fridays");
  await page.save();
});

test("a note that is being saved cannot be left, and a failed save keeps what was typed", async (context) => {
  const page = await openKnowledge(context, `/knowledge?base=${team.id}`);
  await page.click("Edit note");
  await page.type("title", "Deploy on Fridays");
  await page.save();
  await page.click("Open");
  assert.match(page.dialog(), /Saving…/, "a similar note cannot be opened yet");
  await page.refuse(500, "disk full");
  assert.match(page.dialog(), /disk full/);
  assert.equal(page.typed("title"), "Deploy on Fridays");

  await page.click("Open");
  assert.equal(page.dialog(), "", "a similar note can be opened again");
});

test("multi-machine knowledge merges bases and global search results across selected machines", async (context) => {
  setKnowledgeSources({ local: true, nodes: ["studio"] });
  const page = await openKnowledge(context, "/knowledge?q=deploy");
  await page.poll();

  // Search merges results from both This machine and studio (2 notes per machine = 4 hits).
  assert.deepEqual(page.notEmbedded(), ["deploy", "deploy", "restore", "restore"]);
  assert.match(page.text(), /This machine/);
  assert.match(page.text(), /studio/);
});
