/// <reference types="node" />
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";

import { appApiBase } from "../../lib/app-api";
import { ProjectsSettings } from "./ProjectsSettings";

/** As much of a DOM node as React draws the page with and a test reads, clicks and types in. */
class FakeNode {
  nodeType = 1;
  namespaceURI = "http://www.w3.org/1999/xhtml";
  style = {};
  options = [];
  value = "";
  attributes: Record<string, string> = {};
  parentNode?: FakeNode;
  childNodes: FakeNode[] = [];
  constructor(
    readonly ownerDocument: object,
    readonly tagName: string,
    public nodeValue = "",
  ) {}
  /** How React gives a new text area its text. */
  set defaultValue(text: string) {
    this.value = text;
  }
  addEventListener() {}
  setAttribute(name: string, value: unknown) {
    this.attributes[name] = String(value);
  }
  removeAttribute(name: string) {
    delete this.attributes[name];
  }
  showModal() {}
  close() {}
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
  find(matches: (node: FakeNode) => boolean): FakeNode | undefined {
    for (const child of this.childNodes) {
      const found = matches(child) ? child : child.find(matches);
      if (found) return found;
    }
  }
  slot(name: string) {
    return this.find((node) => node.attributes["data-slot"] === name);
  }
  /** React hears of events only from a real DOM, so this calls what it drew the node with. */
  send(handler: "onChange" | "onClick", event: object) {
    const [, props] = Object.entries(this).find(([key]) => key.startsWith("__reactProps$"))!;
    assert.ok(!props.disabled, `${this.textContent} is not disabled`);
    props[handler]({ preventDefault() {}, ...event });
  }
  click(label: string) {
    const target = this.find(
      ({ tagName, textContent }) => /^(a|button)$/.test(tagName) && textContent === label,
    );
    assert.ok(target, `there is something to click called ${label}`);
    target.send("onClick", { button: 0 });
  }
}

/** The page's two editors: one for the files of a project, one for the scripts of its hooks. */
const editors = {
  file: {
    tab: "files",
    tabLabel: "Files",
    panel: "project-file-editor",
    path: (name: string) => `${name}.txt`,
    link: (name: string) => `${name}.txt`,
    saved: (name: string) => `Saved “${name}.txt”.`,
  },
  hook: {
    tab: "workspaces",
    tabLabel: "Workspaces & Hooks",
    panel: "hook-editor-panel",
    path: (name: string) => `.adi/hooks/${name}`,
    link: () => "Edit",
    saved: (name: string) => `Saved hook “.adi/hooks/${name}”.`,
  },
};

let projects = 0;

/**
 * Opens a project on the tab that has the editor. The project has the files, or the hooks, `one`
 * and `two`, and each holds its name.
 */
async function openProject(context: TestContext, kind: keyof typeof editors) {
  const { tab, panel, path, link } = editors[kind];
  // A project of its own, so that a save this test leaves unanswered holds up no other test.
  const id = `p${(projects += 1)}`;
  const names = ["one", "two"];
  const disk = new Map(names.map((name) => [path(name), name]));
  const held = new Map<string, Promise<string | undefined>>();
  /** What a save sends, and what it names as the version it started from. */
  type Sent = { path: string; content: string; base_version?: string };
  const saves: Sent[] = [];
  /** An older machine neither answers versions nor compares them. */
  let versions = true;
  const versionOf = (content: string) => (versions ? `version of ${content}` : undefined);
  function read(path: string): [number, object] {
    const content = disk.get(path);
    if (content === undefined) return [404, { error: `no such file or directory: ${path}` }];
    return [200, { path, content, version: versionOf(content) }];
  }
  function write(sent: Sent): [number, object] {
    const found = disk.get(sent.path);
    const refused = (what: string): [number, object] => [
      409,
      { error: `${sent.path} ${what} since it was opened, so it was not saved` },
    ];
    if (versions && sent.base_version !== undefined) {
      if (found === undefined) return refused("was moved or deleted");
      if (found !== sent.content && versionOf(found) !== sent.base_version)
        return refused("changed on disk");
    }
    disk.set(sent.path, sent.content);
    return read(sent.path);
  }
  const answers: Record<string, () => object> = {
    "/projects": () => ({ projects: [] }),
    [`/projects/${id}`]: () => ({ id, name: "P", created_at: 1, services: [], subprojects: [] }),
    "/projects/files": () => ({
      path: "",
      parent: null,
      entries: names.map((name) => ({ name: `${name}.txt`, is_dir: false, size: 3 })),
    }),
    "/projects/workspaces": () => ({
      workspaces: [],
      hooks: names.map((name) => ({ name, size: 3, status: "never" })),
      next_hook: "init",
    }),
  };

  const document = {
    nodeType: 9,
    body: undefined as FakeNode | undefined,
    addEventListener() {},
    removeEventListener() {},
    createElement: (tag: string) => new FakeNode(document, tag),
    createElementNS: (_namespace: string, tag: string) => new FakeNode(document, tag),
    createTextNode: (text: string) => new FakeNode(document, "", text),
  };
  const body = (document.body = new FakeNode(document, "body"));
  /** How many requests the page still waits for, apart from those that are held back. */
  let unanswered = 0;
  /** The page's messages hide themselves by a clock that moves only with `pass`. */
  const timers = new Map<number, { run: () => void; due: number }>();
  let now = 0;
  let lastTimer = 0;
  const globals: Record<string, unknown> = {
    IS_REACT_ACT_ENVIRONMENT: true,
    document,
    window: {
      HTMLIFrameElement: class {},
      setTimeout(run: () => void, ms: number) {
        timers.set((lastTimer += 1), { run, due: now + ms });
        return lastTimer;
      },
      clearTimeout: (timer: number) => timers.delete(timer),
    },
    HTMLElement: FakeNode,
    async fetch(url: string, init?: RequestInit) {
      const request = url.slice(appApiBase().length);
      const sent = JSON.parse(String(init?.body ?? "{}")) as Sent;
      const known = answers[request]?.();
      let [status, answer] = known ? [200, known] : read(sent.path);
      const gate = held.get(`${request} ${sent.path}`);
      held.delete(`${request} ${sent.path}`);
      if (!gate) unanswered += 1;
      if (request.endsWith("/write")) saves.push(sent);
      const error = await gate;
      if (error) [status, answer] = [500, { error }];
      else if (request.endsWith("/write")) [status, answer] = write(sent);
      function body() {
        if (!gate) unanswered -= 1;
        return answer;
      }
      return {
        ok: status === 200,
        status,
        json: async () => body(),
        text: async () => JSON.stringify(body()),
      };
    },
  };
  const originals = Object.keys(globals).map(
    (name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const,
  );
  Object.assign(globalThis, globals);
  const container = new FakeNode(document, "div");
  body.appendChild(container);
  const root = createRoot(container as unknown as Element);
  const cache = new QueryClient();
  context.after(async () => {
    await act(async () => root.unmount());
    cache.clear();
    for (const [name, original] of originals) {
      if (original) Object.defineProperty(globalThis, name, original);
      else Reflect.deleteProperty(globalThis, name);
    }
  });

  /** Does something and waits until the page has drawn every answer that is not held back. */
  async function step(action: () => unknown) {
    await act(async () => void action());
    // An answer can lead to another request, and React Query passes it on a turn later.
    for (let quiet = 0; quiet < 3; quiet = unanswered ? 0 : quiet + 1) {
      await act(() => new Promise<void>((resolve) => setTimeout(resolve, 0)));
    }
  }
  const page = {
    /** Clicks on a file in the list, or on Edit beside a hook. */
    open: (name: string) =>
      step(() => {
        const row = body.find(
          (node) => node.tagName === "tr" && RegExp(name).test(node.textContent),
        );
        row!.click(link(name));
      }),
    /** The same, and agrees to lose what the open editor holds if the page asks. */
    async openInstead(name: string) {
      await page.open(name);
      if (page.question()) await page.confirm();
    },
    type: (text: string) =>
      step(() => body.slot("code-editor-input")!.send("onChange", { target: { value: text } })),
    /** Clicks on a button of the open editor. */
    click: (label: string) => step(() => body.slot(panel)!.click(label)),
    /** Goes to another tab of the project. */
    goTo: (label: string) => step(() => body.slot("project-tabs")!.click(label)),
    question: () => body.slot("confirm-dialog")?.textContent,
    confirm: () =>
      step(() => {
        const dialog = body.slot("confirm-dialog")!;
        dialog.click(dialog.slot("confirm-dialog-confirm")!.textContent);
      }),
    cancel: () => step(() => body.slot("confirm-dialog")!.click("Cancel")),
    /** Whose text the open editor holds, the text itself once it has been read, and its badge. */
    shows() {
      const editor = body.slot(panel);
      return (
        editor && [
          editor.find((node) => node.tagName === "code")!.textContent,
          editor.slot("code-editor-input")?.value,
          editor.slot("badge")!.textContent,
        ]
      );
    },
    /** What the open editor says of a save that was refused, and then what it offers to do. */
    refusal: () =>
      body
        .slot(panel)
        ?.slot("project-file-refused")
        ?.childNodes.map((node) => node.textContent),
    canSave() {
      const isSave = (node: FakeNode) => node.tagName === "button" && node.textContent === "Save";
      return !("disabled" in body.slot(panel)!.find(isSave)!.attributes);
    },
    notice: () => body.slot("project-detail-notice")?.textContent,
    error: () => body.slot("project-detail-error")?.textContent,
    dismissError: () =>
      step(() =>
        body.find((node) => node.attributes["aria-label"] === "Dismiss error")!.send("onClick", {}),
      ),
    pass: (ms: number) =>
      step(() => {
        now += ms;
        for (const [timer, { run, due }] of timers) if (due <= now && timers.delete(timer)) run();
      }),
  };
  const machine = {
    disk: (name: string) => disk.get(path(name)),
    /** Does what an agent does behind the page's back: writes a file, or deletes it. */
    change(name: string, content?: string) {
      if (content === undefined) disk.delete(path(name));
      else disk.set(path(name), content);
    },
    /** The versions that the saves so far have named. */
    named: () => saves.map((sent) => sent.base_version),
    becomeOlder: () => (versions = false),
    /**
     * Holds back the answer to the next read or write of a file until the returned function is
     * called, which makes it fail if it is given an error. A read finds what is there when it is
     * asked for, and a write changes that when it is answered.
     */
    hold(request: "read" | "write", name: string) {
      let answer!: (error?: string) => void;
      held.set(
        `/projects/file/${request} ${path(name)}`,
        new Promise((resolve) => (answer = resolve)),
      );
      return (error?: string) => step(() => answer(error));
    },
  };
  /** Edits the first file and saves it on a machine that answers only once it is told to. */
  async function startSaving(text = "one, edited") {
    await page.open("one");
    await page.type(text);
    const answer = machine.hold("write", "one");
    await page.click("Save");
    return answer;
  }
  /** Saves an edit of the first file, to which an agent has done something since it was opened. */
  async function saveOver(change?: string) {
    await page.open("one");
    await page.type("one, edited");
    machine.change("one", change);
    await page.click("Save");
  }

  await step(() =>
    root.render(
      <StrictMode>
        <QueryClientProvider client={cache}>
          <MemoryRouter initialEntries={[`/settings/projects?project=${id}&tab=${tab}`]}>
            <ProjectsSettings />
          </MemoryRouter>
        </QueryClientProvider>
      </StrictMode>,
    ),
  );
  return { page, machine, startSaving, saveOver };
}

type Page = Awaited<ReturnType<typeof openProject>>["page"];

/** What would drop the text of the first file, where it leads, and how the page asks before. */
const waysOut: { way: string; leave: (page: Page) => Promise<void>; to?: string; asks: RegExp }[] =
  [
    { way: "another one", leave: (page) => page.open("two"), to: "two", asks: /^Leave “one/ },
    { way: "the same one", leave: (page) => page.open("one"), to: "one", asks: /^Reload “one/ },
    { way: "Reload", leave: (page) => page.click("Reload"), to: "one", asks: /^Reload “one/ },
    { way: "Close", leave: (page) => page.click("Close"), asks: /^Leave “one/ },
  ];
const notSaved = /without saving\?Your changes to this file will be lost\./;
const notSavedYet =
  /before it is saved\?If the save fails, your changes to this file will be lost\./;
const diskFull = "No space left on device";
/** What an editor says and offers when the file is no longer what was opened. */
const changed = [
  "This file changed on disk since it was opened, so your changes were not saved.",
  "Save anyway",
  "Load the version on disk",
];
const deleted = [
  "This file was moved or deleted since it was opened, so your changes were not saved.",
  "Save anyway",
];

for (const kind of ["file", "hook"] as const) {
  const { path, saved, tabLabel } = editors[kind];

  for (const error of [undefined, diskFull])
    test(`a save that ${error ? "fails" : "is answered"} late leaves the ${kind} opened since alone, and names its own`, async (context) => {
      const { page, machine, startSaving } = await openProject(context, kind);
      const answer = await startSaving();
      await page.openInstead("two");
      await page.type("two, edited");
      await answer(error);
      assert.deepEqual(page.shows(), [path("two"), "two, edited", "Unsaved changes"]);
      assert.equal(page.notice(), error ? undefined : saved("one"));
      assert.equal(page.error(), error && `Failed to save “${path("one")}”: ${error}`);

      await page.type("two");
      assert.deepEqual(page.shows(), [path("two"), "two", "Saved"], "it is compared with its own");
      await page.type("two, edited");
      await page.click("Save");
      assert.deepEqual(page.shows(), [path("two"), "two, edited", "Saved"]);
      assert.equal(machine.disk("one"), error ? "one" : "one, edited");
      assert.equal(machine.disk("two"), "two, edited");
    });

  for (const error of [undefined, "the machine is restarting"])
    test(`a read that ${error ? "fails" : "is answered"} late leaves the ${kind} opened since alone`, async (context) => {
      const { page, machine } = await openProject(context, kind);
      const answer = machine.hold("read", "one");
      await page.open("one");
      await page.open("two");
      await page.type("two, edited");
      await answer(error);
      assert.deepEqual(page.shows(), [path("two"), "two, edited", "Unsaved changes"]);
      assert.equal(page.error(), undefined);
    });

  test(`a ${kind} that was closed before it was read stays closed`, async (context) => {
    const { page, machine } = await openProject(context, kind);
    const answer = machine.hold("read", "one");
    await page.open("one");
    await page.click("Close");
    await answer();
    assert.equal(page.shows(), undefined);
  });

  test(`a ${kind} that cannot be read is closed, and the error names it`, async (context) => {
    const { page, machine } = await openProject(context, kind);
    const answer = machine.hold("read", "one");
    await page.open("one");
    await answer("not a text file");
    assert.equal(page.shows(), undefined);
    assert.equal(page.error(), `Failed to read “${path("one")}”: not a text file`);
  });

  for (const typed of ["one, edited twice", "one"])
    test(`${typed === "one" ? "undoing" : "typing on"} while a ${kind} is being saved is kept as unsaved`, async (context) => {
      const { page, machine, startSaving } = await openProject(context, kind);
      const answer = await startSaving();
      await page.type(typed);
      await answer();
      assert.deepEqual(page.shows(), [path("one"), typed, "Unsaved changes"]);
      assert.equal(machine.disk("one"), "one, edited");

      await page.click("Save");
      assert.deepEqual(page.shows(), [path("one"), typed, "Saved"]);
      assert.equal(machine.disk("one"), typed);
    });

  test(`a ${kind} that fails to save keeps its text and can be saved again`, async (context) => {
    const { page, machine, startSaving } = await openProject(context, kind);
    const answer = await startSaving();
    await answer(diskFull);
    assert.equal(page.error(), `Failed to save “${path("one")}”: ${diskFull}`);
    assert.deepEqual(page.shows(), [path("one"), "one, edited", "Unsaved changes"]);

    await page.click("Save");
    assert.deepEqual(page.shows(), [path("one"), "one, edited", "Saved"]);
    assert.equal(machine.disk("one"), "one, edited");
  });

  for (const { way, leave, to, asks } of waysOut) {
    const opened = to && [path(to), to, "Saved"];

    test(`${way}: the unsaved text of a ${kind} is only dropped once somebody says so`, async (context) => {
      const { page, machine } = await openProject(context, kind);
      await page.open("one");
      await page.type("one, edited");
      assert.equal(page.question(), undefined);

      await leave(page);
      assert.match(page.question() ?? "", asks);
      assert.match(page.question() ?? "", notSaved);
      await page.cancel();
      assert.equal(page.question(), undefined);
      assert.deepEqual(page.shows(), [path("one"), "one, edited", "Unsaved changes"]);

      await leave(page);
      await page.confirm();
      assert.equal(page.question(), undefined);
      assert.deepEqual(page.shows(), opened);
      assert.equal(machine.disk("one"), "one");
    });

    test(`${way}: a ${kind} without unsaved text is left without a question`, async (context) => {
      const { page } = await openProject(context, kind);
      await page.open("one");
      await page.type("one, edited");
      await page.type("one");
      await leave(page);
      assert.equal(page.question(), undefined);
      assert.deepEqual(page.shows(), opened);
    });
  }

  for (const { sent, typed = sent, error, goesOn } of [
    { sent: "one, edited", goesOn: true },
    { sent: "one, edited", error: diskFull, goesOn: false },
    { sent: "one, edited", typed: "one, edited twice", goesOn: false },
    { sent: "one, edited", typed: "one", goesOn: false },
    { sent: "one, edited", typed: "one", error: diskFull, goesOn: true },
    { sent: "", typed: "one", goesOn: false },
  ])
    test(`leaving a ${kind} with “${typed}” while “${sent}” is being saved ${goesOn ? "goes on" : "still waits"} once that ${error ? "has failed" : "is done"}`, async (context) => {
      const { page, startSaving } = await openProject(context, kind);
      const answer = await startSaving(sent);
      if (typed !== sent) await page.type(typed);
      const kept = [path("one"), typed, "Unsaved changes"];
      await page.open("two");
      assert.match(page.question() ?? "", typed === sent ? notSavedYet : notSaved);
      assert.deepEqual(page.shows(), kept);

      await answer(error);
      if (goesOn) {
        assert.equal(page.question(), undefined);
        assert.deepEqual(page.shows(), [path("two"), "two", "Saved"]);
      } else {
        assert.match(page.question() ?? "", notSaved);
        await page.cancel();
        assert.deepEqual(page.shows(), kept);
      }
    });

  for (const left of ["closed", "left with its tab"])
    for (const error of [undefined, diskFull])
      test(`a ${kind} ${left} during a save is read again only once that ${error ? "has failed" : "is done"}`, async (context) => {
        const { page, startSaving } = await openProject(context, kind);
        const answer = await startSaving();
        if (left === "closed") {
          await page.click("Close");
          await page.confirm();
        } else {
          await page.goTo("Overview");
          await page.goTo(tabLabel);
        }
        await page.open("one");
        assert.deepEqual(page.shows(), [path("one"), undefined, "Saved"], "it is still loading");
        await answer(error);
        assert.deepEqual(page.shows(), [path("one"), error ? "one" : "one, edited", "Saved"]);
        assert.equal(page.error(), error && `Failed to save “${path("one")}”: ${error}`);
      });

  test(`a ${kind} that an agent wrote to since it was opened is not saved over`, async (context) => {
    const { page, machine, saveOver } = await openProject(context, kind);
    await saveOver("one, by an agent");
    assert.equal(machine.disk("one"), "one, by an agent");
    assert.deepEqual(page.shows(), [path("one"), "one, edited", "Unsaved changes"]);
    assert.deepEqual(page.refusal(), changed);
    assert.equal(page.canSave(), false, "Save would not say which version it replaces");
    assert.equal(page.error(), undefined);
    assert.equal(page.notice(), undefined);

    await page.type("one");
    assert.deepEqual(page.shows(), [path("one"), "one", "Unsaved changes"], "it is an old version");
    assert.deepEqual(page.refusal(), changed);
    await page.type("one, by an agent");
    assert.deepEqual(page.shows(), [path("one"), "one, by an agent", "Saved"]);
    assert.equal(page.refusal(), undefined);

    await page.type("one, by both");
    assert.deepEqual(page.shows(), [path("one"), "one, by both", "Unsaved changes"]);
    assert.equal(page.refusal(), undefined, "it is an edit of what is on disk now");
    await page.click("Save");
    assert.equal(machine.disk("one"), "one, by both");
    assert.deepEqual(machine.named(), ["version of one", "version of one, by an agent"]);
  });

  test(`a ${kind} whose text is what is on disk before its save is refused can be edited on`, async (context) => {
    const { page, machine, startSaving } = await openProject(context, kind);
    const answer = await startSaving();
    machine.change("one", "one, by an agent");
    await page.type("one, by an agent");
    await answer();
    assert.deepEqual(page.shows(), [path("one"), "one, by an agent", "Saved"]);
    assert.equal(page.refusal(), undefined);

    await page.type("one, by both");
    assert.equal(page.refusal(), undefined, "it is an edit of what is on disk now");
    await page.click("Save");
    assert.equal(machine.disk("one"), "one, by both");
  });

  test(`Save anyway replaces the version of a ${kind} that was found then, and no later one`, async (context) => {
    const { page, machine, saveOver } = await openProject(context, kind);
    await saveOver("one, by an agent");
    machine.change("one", "one, by an agent again");
    await page.click("Save anyway");
    assert.equal(machine.disk("one"), "one, by an agent again");
    assert.deepEqual(page.shows(), [path("one"), "one, edited", "Unsaved changes"]);
    assert.deepEqual(page.refusal(), changed);

    await page.click("Save anyway");
    assert.equal(machine.disk("one"), "one, edited");
    assert.deepEqual(page.shows(), [path("one"), "one, edited", "Saved"]);
    assert.equal(page.refusal(), undefined);
    assert.equal(page.notice(), saved("one"));

    await page.type("one, edited twice");
    assert.equal(page.refusal(), undefined, "that was settled");
    await page.click("Save");
    assert.equal(machine.disk("one"), "one, edited twice");
  });

  test(`the version of a ${kind} on disk is only loaded once somebody agrees to lose the text`, async (context) => {
    const { page, machine, saveOver } = await openProject(context, kind);
    await saveOver("one, by an agent");
    await page.click("Load the version on disk");
    assert.match(page.question() ?? "", /^Reload “one/);
    assert.match(page.question() ?? "", notSaved);
    await page.cancel();
    assert.deepEqual(page.shows(), [path("one"), "one, edited", "Unsaved changes"]);
    assert.deepEqual(page.refusal(), changed);

    await page.click("Load the version on disk");
    await page.confirm();
    assert.deepEqual(page.shows(), [path("one"), "one, by an agent", "Saved"]);
    assert.equal(page.refusal(), undefined);
    await page.type("one, by both");
    await page.click("Save");
    assert.equal(machine.disk("one"), "one, by both");
  });

  test(`a ${kind} that was deleted since it was opened only comes back if somebody says so`, async (context) => {
    const { page, machine, saveOver } = await openProject(context, kind);
    await saveOver();
    assert.equal(machine.disk("one"), undefined);
    assert.deepEqual(page.refusal(), deleted);
    assert.equal(page.canSave(), false);
    await page.type("one");
    assert.deepEqual(page.shows(), [path("one"), "one", "Unsaved changes"], "it is nowhere else");
    await page.click("Close");
    assert.match(page.question() ?? "", notSaved);
    await page.cancel();

    await page.click("Save anyway");
    assert.equal(machine.disk("one"), "one");
    assert.deepEqual(page.shows(), [path("one"), "one", "Saved"]);
    assert.equal(page.refusal(), undefined);
  });

  test(`a ${kind} that was deleted and has been written again is not saved over either`, async (context) => {
    const { page, machine, saveOver } = await openProject(context, kind);
    await saveOver();
    assert.deepEqual(page.refusal(), deleted);
    machine.change("one", "one, by an agent");
    await page.click("Save anyway");
    assert.equal(machine.disk("one"), "one, by an agent");
    assert.deepEqual(page.shows(), [path("one"), "one, edited", "Unsaved changes"]);
    assert.deepEqual(page.refusal(), changed);

    await page.click("Save anyway");
    assert.equal(machine.disk("one"), "one, edited");
    assert.deepEqual(page.shows(), [path("one"), "one, edited", "Saved"]);
  });

  test(`a save of a ${kind} names the version that was read or saved last`, async (context) => {
    const { page, machine } = await openProject(context, kind);
    await page.open("one");
    for (const text of ["one, edited", "one, edited twice"]) {
      await page.type(text);
      await page.click("Save");
      assert.deepEqual(page.shows(), [path("one"), text, "Saved"]);
    }
    assert.deepEqual(machine.named(), ["version of one", "version of one, edited"]);
  });

  test(`a ${kind} on a machine that knows no versions is saved as it always was`, async (context) => {
    const { page, machine, saveOver } = await openProject(context, kind);
    machine.becomeOlder();
    await saveOver("one, by an agent");
    assert.equal(machine.disk("one"), "one, edited");
    assert.deepEqual(page.shows(), [path("one"), "one, edited", "Saved"]);
    assert.equal(page.refusal(), undefined);
    assert.equal(page.notice(), saved("one"));
    assert.deepEqual(machine.named(), [undefined]);
  });

  test(`what is typed while a save of a ${kind} is being refused is what Save anyway saves`, async (context) => {
    const { page, machine, startSaving } = await openProject(context, kind);
    const answer = await startSaving();
    machine.change("one", "one, by an agent");
    await page.type("one, edited twice");
    const answerRead = machine.hold("read", "one");
    await answer();
    assert.equal(page.refusal(), undefined, "it is not known yet what Save anyway would replace");
    await page.type("one, edited three times");
    await answerRead();
    assert.deepEqual(page.shows(), [path("one"), "one, edited three times", "Unsaved changes"]);
    assert.deepEqual(page.refusal(), changed);
    await page.click("Save anyway");
    assert.equal(machine.disk("one"), "one, edited three times");
    assert.deepEqual(page.shows(), [path("one"), "one, edited three times", "Saved"]);
  });

  test(`leaving a ${kind} during a save that is then refused still waits for an answer`, async (context) => {
    const { page, machine, startSaving } = await openProject(context, kind);
    const answer = await startSaving();
    machine.change("one", "one, by an agent");
    await page.open("two");
    assert.match(page.question() ?? "", notSavedYet);
    await answer();
    assert.match(page.question() ?? "", notSaved);
    await page.cancel();
    assert.deepEqual(page.shows(), [path("one"), "one, edited", "Unsaved changes"]);
    assert.deepEqual(page.refusal(), changed);

    await page.open("two");
    await page.confirm();
    assert.deepEqual(page.shows(), [path("two"), "two", "Saved"]);
    assert.equal(page.refusal(), undefined);
    assert.equal(machine.disk("one"), "one, by an agent");
  });

  const refusedLate = `Failed to save “${path("one")}”: ${path("one")} changed on disk since it was opened, so it was not saved`;

  for (const left of ["another one was opened", "it was left with its tab"])
    for (const refusedFirst of [false, true])
      test(`a save of a ${kind} that is refused after ${left}${refusedFirst ? ", before what is there was read," : ""} is reported`, async (context) => {
        const { page, machine, startSaving } = await openProject(context, kind);
        const answer = await startSaving();
        machine.change("one", "one, by an agent");
        const answerRead = refusedFirst ? machine.hold("read", "one") : undefined;
        if (refusedFirst) await answer();
        if (left === "another one was opened") {
          await page.openInstead("two");
          await page.type("two, edited");
        } else {
          await page.goTo("Overview");
          await page.goTo(tabLabel);
        }
        assert.equal(page.error(), undefined);
        await (answerRead ?? answer)();
        assert.equal(page.error(), refusedLate);
        assert.equal(page.refusal(), undefined);
        assert.deepEqual(
          page.shows(),
          left === "another one was opened"
            ? [path("two"), "two, edited", "Unsaved changes"]
            : undefined,
        );
      });

  test(`a ${kind} is read again only once its save is answered, also if an earlier one ended meanwhile`, async (context) => {
    const { page, machine, startSaving } = await openProject(context, kind);
    const answer = await startSaving();
    machine.change("one", "one, by an agent");
    const answerRead = machine.hold("read", "one");
    await answer();
    await page.openInstead("one");
    await page.type("one, by both");
    const answerSecond = machine.hold("write", "one");
    await page.click("Save");
    await answerRead();
    await page.openInstead("one");
    assert.deepEqual(page.shows(), [path("one"), undefined, "Saved"], "it is still loading");
    await answerSecond();
    assert.deepEqual(page.shows(), [path("one"), "one, by both", "Saved"]);
  });

  test(`a ${kind} that cannot be read after a refused save keeps its text and can be saved again`, async (context) => {
    const { page, machine, startSaving } = await openProject(context, kind);
    const answer = await startSaving();
    machine.change("one", "one, by an agent");
    const answerRead = machine.hold("read", "one");
    await answer();
    await answerRead("the machine is restarting");
    assert.equal(page.error(), refusedLate);
    assert.equal(page.refusal(), undefined, "nothing is offered that could replace it unseen");
    assert.deepEqual(page.shows(), [path("one"), "one, edited", "Unsaved changes"]);

    await page.click("Save");
    assert.equal(machine.disk("one"), "one, by an agent");
    assert.deepEqual(page.refusal(), changed);
  });
}

test("an error that was dismissed is shown again when the same thing fails again", async (context) => {
  const { page, machine, startSaving } = await openProject(context, "file");
  const message = `Failed to save “one.txt”: ${diskFull}`;
  const answer = await startSaving();
  await answer(diskFull);
  assert.equal(page.error(), message);
  await page.dismissError();
  assert.equal(page.error(), undefined);

  const answerAgain = machine.hold("write", "one");
  await page.click("Save");
  await answerAgain(diskFull);
  assert.equal(page.error(), message);
});

test("a file that is saved again is announced again", async (context) => {
  const { page } = await openProject(context, "file");
  await page.open("one");
  for (const text of ["one, edited", "one, edited twice"]) {
    await page.type(text);
    await page.click("Save");
    assert.equal(page.notice(), "Saved “one.txt”.");
    await page.pass(5000);
    assert.equal(page.notice(), undefined);
  }
});

test("a notice that hides itself leaves the error beside it", async (context) => {
  const { page, startSaving } = await openProject(context, "file");
  const answer = await startSaving();
  await page.openInstead("two");
  await answer(diskFull);
  await page.type("two, edited");
  await page.click("Save");
  assert.equal(page.notice(), "Saved “two.txt”.");
  await page.pass(5000);
  assert.equal(page.notice(), undefined);
  assert.equal(page.error(), `Failed to save “one.txt”: ${diskFull}`);
});
