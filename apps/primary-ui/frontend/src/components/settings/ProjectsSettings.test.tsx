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
      const sent = JSON.parse(String(init?.body ?? "{}")) as { path: string; content: string };
      let answer = answers[request]?.() ?? { path: sent.path, content: disk.get(sent.path) };
      const gate = held.get(`${request} ${sent.path}`);
      held.delete(`${request} ${sent.path}`);
      if (!gate) unanswered += 1;
      const error = await gate;
      if (request.endsWith("/write") && !error) {
        disk.set(sent.path, sent.content);
        answer = sent;
      }
      return {
        ok: !error,
        async json() {
          if (!gate) unanswered -= 1;
          return error ? { error } : answer;
        },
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
  return { page, machine, startSaving };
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
