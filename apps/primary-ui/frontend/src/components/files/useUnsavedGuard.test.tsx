/// <reference types="node" />
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { test, type TestContext } from "node:test";

import { onlineManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, StrictMode } from "react";
import { createRoot } from "react-dom/client";
import {
  BrowserRouter,
  Link,
  Navigate,
  Route,
  Routes,
  useLocation,
  useNavigate,
  type NavigateFunction,
} from "react-router-dom";

import { ChatSelectionProvider } from "../../lib/app-chat-selection";
import { setFilesSource } from "../../lib/files-source";
import { serializeXlsxBase64 } from "../../lib/tabular";
import { Files } from "../../pages/Files";
import { FilesSidebar } from "../FilesSidebar";
import { NodeSelector } from "../NodeSelector";
import { listenBeforeRouter } from "./popstate-guard";

type Listener = (event: object) => void;

/** As much of a DOM node as React draws the page with and a test clicks and types in. */
class FakeNode {
  namespaceURI = "http://www.w3.org/1999/xhtml";
  style = {};
  value = "";
  attributes: Record<string, string> = {};
  parentNode?: FakeNode;
  childNodes: FakeNode[] = [];
  listeners: [type: string, listener: Listener][] = [];
  constructor(
    readonly ownerDocument: object,
    readonly nodeName: string,
    readonly nodeType = 1,
    public nodeValue = "",
  ) {}
  get tagName() {
    return this.nodeName;
  }
  /** How React gives a new text area its text. */
  set defaultValue(text: string) {
    this.value = text;
  }
  addEventListener(type: string, listener: Listener) {
    this.listeners.push([type, listener]);
  }
  setAttribute(name: string, value: unknown) {
    this.attributes[name] = String(value);
  }
  removeAttribute(name: string) {
    delete this.attributes[name];
  }
  /** Outside a browser, React watches the field that has the focus as it did in Internet Explorer. */
  attachEvent() {}
  detachEvent() {}
  focus() {}
  showModal() {}
  close() {}
  querySelector() {
    return null;
  }
  getBoundingClientRect() {
    return { left: 0, bottom: 0, height: 0 };
  }
  /** Those of a select, in which React marks the chosen one. */
  get options(): FakeNode[] {
    return this.childNodes.flatMap((child) =>
      child.nodeName === "option" ? child : child.options,
    );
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
  fire(type: string) {
    for (let node: FakeNode | undefined = this; node; node = node.parentNode)
      for (const [each, listener] of node.listeners)
        if (each === type) listener({ type, target: this, button: 0, preventDefault() {} });
  }
}

/** A browser tab with the entries of its history, of which one is open. */
function openTab(address: string) {
  const entries: { state: unknown; url: URL }[] = [
    { state: null, url: new URL(address, "http://app.adi") },
  ];
  let at = 0;
  const unloadListeners = new Set<unknown>();
  const tab = {
    /** How many moves through the history have not arrived yet. */
    moving: 0,
    entries: () => entries.map(({ url }) => url.pathname + url.search + url.hash),
    address: () => tab.entries()[at],
    /** Whether anything listens for the tab to be closed or loaded again. */
    guarded: () => unloadListeners.size > 0,
    /** Whether the browser asks before it closes the tab. */
    asksToClose: () => !window.dispatchEvent(new Event("beforeunload", { cancelable: true })),
    /** Follows a link to a part of the page, which the router has no hand in. */
    jump(hash: string) {
      entries.splice((at += 1), Infinity, { state: null, url: new URL(hash, entries[at - 1].url) });
      window.dispatchEvent(new Event("popstate"));
    },
    /** Makes the browser an older one, which cannot go to an entry of the history by its key. */
    age: () => Reflect.deleteProperty(window, "navigation"),
  };
  class Window extends EventTarget {
    innerWidth = 1280;
    innerHeight = 800;
    HTMLIFrameElement = class {};
    setTimeout = setTimeout;
    clearTimeout = clearTimeout;
    matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
    get location() {
      return entries[at].url;
    }
    navigation = {
      get currentEntry() {
        const key = entries[at];
        return {
          key,
          get index() {
            return entries.indexOf(key);
          },
        };
      },
      traverseTo: (key: (typeof entries)[number]) => window.history.go(entries.indexOf(key) - at),
    };
    history = {
      get state() {
        return entries[at].state;
      },
      pushState(state: unknown, _title: string, url: string) {
        entries.splice((at += 1), Infinity, { state, url: new URL(url, entries[at - 1].url) });
      },
      replaceState(state: unknown, _title: string, url = "") {
        const entry = entries[at];
        Object.assign(entry, { state, url: url ? new URL(url, entry.url) : entry.url });
      },
      go(steps: number) {
        assert.ok(steps, "a history that goes nowhere loads the page again");
        tab.moving += 1;
        setTimeout(() => {
          tab.moving -= 1;
          if (!entries[at + steps]) return;
          at += steps;
          window.dispatchEvent(new Event("popstate"));
        });
      },
    };
    // Without the options, as Chromium calls the listeners of a window in the order in which they
    // were added. Bun would call those with `capture` first, as Safari and Firefox do.
    addEventListener(type: string, listener: EventListener) {
      if (type === "beforeunload") unloadListeners.add(listener);
      super.addEventListener(type, listener);
    }
    removeEventListener(type: string, listener: EventListener) {
      if (type === "beforeunload") unloadListeners.delete(listener);
      super.removeEventListener(type, listener);
    }
  }
  const window = new Window();
  // As the app does when it is loaded.
  listenBeforeRouter(window);
  return { tab, window };
}

/**
 * Goes from the chats to these addresses, with the page, the file tree and the topbar's picker as
 * the app draws them. Every machine has the files `a.txt` and `b.txt`. They hold their name, and on
 * another machine than this one its name too. So does any other file that is asked for, a workbook
 * in its first cell.
 */
async function openApp(context: TestContext, ...addresses: string[]) {
  const { tab, window } = openTab("/chats");
  const files = new Map<string, string>();
  const refusals = new Map<string, { status: number; error: string }>();
  const requests: string[] = [];
  const gates: { write?: Promise<void> } = {};
  const document = {
    nodeType: 9,
    title: "",
    body: undefined as FakeNode | undefined,
    addEventListener() {},
    removeEventListener() {},
    createElement: (tag: string) => new FakeNode(document, tag),
    createElementNS: (_namespace: string, tag: string) => new FakeNode(document, tag),
    createTextNode: (text: string) => new FakeNode(document, "#text", 3, text),
  };
  const body = (document.body = new FakeNode(document, "body"));
  const container = new FakeNode(document, "div");
  body.appendChild(container);
  const globals: Record<string, unknown> = {
    IS_REACT_ACT_ENVIRONMENT: true,
    document,
    window,
    HTMLElement: FakeNode,
    fetch(url: string, init?: RequestInit) {
      // The fleet never answers. The picker then offers this machine and the one the page is on.
      const [, machine = "here", request] = /(?:\/node\/([^/]+)\/api)?\/fs\/(.+)$/.exec(url) ?? [];
      if (!request) return new Promise(() => {});
      const body = JSON.parse(String(init?.body)) as Record<string, string>;
      const { path, content, git_ref, base_version } = body;
      const file = `${machine}:${path}`;
      const original = machine === "here" ? path : `${path} on ${machine}`;
      const text = () => files.get(file) ?? original;
      const version = () => `version of ${text()}`;
      const relayed = machine === "here" ? "" : `${machine} answered 409: `;
      const workbook = () => ({ sheets: [{ name: "Sheet1", rows: [[text()]] }] });
      const answer = {
        list: () => ({ entries: ["a.txt", "b.txt"].map((name) => ({ name, is_dir: false })) }),
        read: () => ({ path, content: text(), size: 1, version: version() }),
        "read-binary": () => ({
          path,
          base64: serializeXlsxBase64(workbook()),
          size: 1,
          version: version(),
        }),
        // Only what is asked for by its revision is in git.
        "git-base": () => ({ path, in_git: Boolean(git_ref), content: `${path} at ${git_ref}` }),
        "git-log": () => ({
          path,
          in_git: true,
          commits: [{ sha: "v2", short_sha: "v2", subject: "an older version" }],
        }),
        write() {
          if (base_version && base_version !== version())
            return { status: 409, error: `${relayed}${path} changed on disk since it was opened` };
          files.set(file, content);
          return { path, content, size: 1, version: version() };
        },
      }[request]!;
      requests.push(`${request} ${file}`);
      const refusal = request.startsWith("read") && refusals.get(file);
      if (refusal) return Promise.resolve(Response.json(refusal, { status: refusal.status }));
      return (gates[request as "write"] ?? Promise.resolve()).then(() => {
        const answered = answer();
        return Response.json(answered, { status: "status" in answered ? answered.status : 200 });
      });
    },
  };
  const originals = Object.keys(globals).map(
    (name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const,
  );
  Object.assign(globalThis, globals);

  const cache = new QueryClient();
  let navigate!: NavigateFunction;
  function App() {
    navigate = useNavigate();
    const { pathname } = useLocation();
    return (
      <ChatSelectionProvider>
        <Link to="/chats?path=a.txt">Chats</Link>
        <NodeSelector pathname={pathname} />
        <Routes>
          <Route path="/chats" element={<main>No file here</main>} />
          <Route path="/messages" element={<Navigate to="/chats" replace />} />
          <Route
            path="/files/*"
            element={
              <>
                <FilesSidebar />
                <Files />
              </>
            }
          />
        </Routes>
      </ChatSelectionProvider>
    );
  }
  const root = createRoot(container as unknown as Element);
  context.after(async () => {
    await act(async () => root.unmount());
    cache.clear();
    // The modules that hold a tab's machine and its network are shared by every test file of a run.
    setFilesSource();
    onlineManager.setOnline(true);
    for (const [name, original] of originals) {
      if (original) Object.defineProperty(globalThis, name, original);
      else Reflect.deleteProperty(globalThis, name);
    }
  });

  const fetching = () => cache.isFetching({ queryKey: ["files"] }) > 0;
  let queryEvents = 0;
  cache.getQueryCache().subscribe(() => (queryEvents += 1));
  /** Does something and waits until the page has nothing more to load and to draw. */
  async function step(action: () => unknown) {
    await act(async () => void action());
    for (let turn = 0, busy = true; busy; turn += 1) {
      assert.ok(turn < 1_000, "the page never settled");
      const before = queryEvents;
      await act(() => new Promise<void>((resolve) => setTimeout(resolve, 0)));
      // An answer is drawn a turn after it came, and the page may only then ask for more.
      busy = queryEvents > before || fetching() || tab.moving > 0;
    }
  }
  const at = (what: string, matches: (node: FakeNode) => boolean) => {
    const node = body.find(matches);
    assert.ok(node, `the page has ${what}`);
    return node;
  };
  const slot = (name: string) => (node: FakeNode) => node.attributes["data-slot"] === name;
  /** The text area of a text file, or the field that a workbook has for the selected cell. */
  const isEditor = (node: FakeNode) =>
    slot("code-editor-input")(node) || slot("spreadsheet-formula-bar")(node);
  const type = (field: FakeNode, text: string) => {
    field.fire("focusin");
    field.value = text;
    field.fire("keyup");
  };
  const app = {
    step,
    tab,
    files,
    /** The files that cannot be read, and what they answer instead. */
    refusals,
    /** What has been asked for of which file. */
    requests,
    /** The text in the editor, if there is a file on the page. */
    editor: () => body.find(isEditor)?.value,
    /** What the page says went wrong. */
    alert: () => body.find((node) => node.attributes.role === "alert")?.textContent,
    /** What the page says and offers when the file is not what the edits started from any more. */
    conflict: () => body.find(slot("files-conflict"))?.textContent,
    readError: () => body.find(slot("files-read-error"))?.textContent,
    /** The changed lines, if the page shows a diff. */
    diff: () => body.find(slot("file-diff-viewport"))?.textContent,
    /** Picks one of the versions that the diff offers for this side of it. */
    compare: (side: "from" | "to", version: string) =>
      step(() => {
        const select = at("a choice of versions", slot(`file-diff-${side}`));
        const offered = select.options.map((option) => option.attributes.value);
        assert.ok(offered.includes(version), `the diff only offers ${offered.join()}`);
        select.value = version;
        select.fire("change");
      }),
    canUndo: () => at("an Undo", slot("files-undo")).attributes.disabled === undefined,
    canSave: () => at("a Save", slot("files-save")).attributes.disabled === undefined,
    /** The machine that the picker names. */
    machine: () => at("a picker", slot("node-selector")).textContent,
    question: () => body.find(slot("confirm-dialog"))?.textContent,
    edit: (text: string) => step(() => type(at("an editor", isEditor), text)),
    click: (label: string) =>
      step(() =>
        at(
          `something to click called ${label}`,
          (node) => /^(a|button)$/.test(node.nodeName) && node.textContent === label,
        ).fire("click"),
      ),
    async openPath(path: string) {
      await step(() => type(at("a path box", slot("files-path-input")), path));
      await step(() => at("a form", (node) => node.nodeName === "form").fire("submit"));
    },
    async pick(machine: string) {
      await step(() => at("a picker", slot("node-selector")).fire("click"));
      const menu = at("a menu", slot("node-selector-menu"));
      const item = menu.find((node) => node.nodeName === "button" && node.textContent === machine);
      assert.ok(item, `the picker offers ${machine}`);
      await step(() => item.fire("click"));
    },
    navigate: (to: string) => step(() => navigate(to)),
    /** What the browser's Back and Forward do. */
    go: (steps: number) => step(() => window.history.go(steps)),
    jump: (hash: string) => step(() => tab.jump(hash)),
    press: (key: string) =>
      step(() => window.dispatchEvent(Object.assign(new Event("keydown"), { key, metaKey: true }))),
    /** The browser reports that it has lost its network, or that it has one again. */
    network: (state: "offline" | "online") => step(() => window.dispatchEvent(new Event(state))),
    /** Loses the network for a moment, on which the open file is read again. */
    async reconnect() {
      requests.length = 0;
      await app.network("offline");
      await app.network("online");
      assert.match(requests.join(), /read/);
    },
    /** Holds back the answer to a save until the returned function is called. */
    holdSave() {
      let open = () => {};
      gates.write = new Promise<void>((resolve) => (open = resolve));
      return () => step(open);
    },
  };
  await step(() =>
    root.render(
      <StrictMode>
        <QueryClientProvider client={cache}>
          <BrowserRouter window={window as unknown as globalThis.Window}>
            <App />
          </BrowserRouter>
        </QueryClientProvider>
      </StrictMode>,
    ),
  );
  for (const address of addresses) await app.navigate(address);
  return app;
}
type App = Awaited<ReturnType<typeof openApp>>;

const waysOut: {
  way: string;
  opened?: string;
  before?: (app: App) => Promise<void>;
  leave: (app: App) => Promise<void>;
  /** Where that leads, and what the editor shows there. */
  to: string;
  shows?: string;
  machine?: string;
}[] = [
  {
    way: "a file in the tree",
    leave: (app) => app.click("b.txt"),
    to: "/files?path=b.txt",
    shows: "b.txt",
  },
  {
    way: "the path box",
    leave: (app) => app.openPath("b.txt"),
    to: "/files?path=b.txt",
    shows: "b.txt",
  },
  { way: "the store's root in the header", leave: (app) => app.click("store"), to: "/files" },
  {
    way: "another page with the file's path in its address",
    leave: (app) => app.click("Chats"),
    to: "/chats?path=a.txt",
  },
  { way: "a link that leads on", leave: (app) => app.navigate("/messages"), to: "/chats" },
  { way: "Back", leave: (app) => app.go(-1), to: "/chats" },
  {
    way: "Forward",
    before: async (app) => {
      await app.click("b.txt");
      await app.go(-1);
    },
    leave: (app) => app.go(1),
    to: "/files?path=b.txt",
    shows: "b.txt",
  },
  {
    way: "another machine",
    before: (app) => app.step(() => setFilesSource("studio")),
    leave: (app) => app.pick("This machine"),
    to: "/files?path=a.txt",
    shows: "a.txt",
    machine: "This machine",
  },
  {
    way: "another machine than the link's",
    opened: "/files?path=a.txt&node=studio",
    leave: (app) => app.pick("This machine"),
    to: "/files?path=a.txt",
    shows: "a.txt",
    machine: "This machine",
  },
  {
    way: "a link to the same file on another machine",
    leave: (app) => app.navigate("/files?path=a.txt&node=studio"),
    to: "/files?path=a.txt&node=studio",
    shows: "a.txt on studio",
    machine: "studio",
  },
];

for (const { way, opened = "/files?path=a.txt", before, leave, to, shows, machine } of waysOut) {
  test(`${way}: unsaved edits are only dropped once somebody says so`, async (context) => {
    const app = await openApp(context, opened);
    await before?.(app);
    await app.edit(`${app.editor()}, edited`);
    assert.equal(app.question(), undefined);
    const looks = () => ({
      address: app.tab.address(),
      entries: app.tab.entries(),
      machine: app.machine(),
      editor: app.editor(),
    });
    const stayed = looks();

    await leave(app);
    assert.match(app.question() ?? "", /a\.txt/);
    assert.equal(app.editor(), stayed.editor);
    await app.click("Cancel");
    assert.equal(app.question(), undefined);
    assert.deepEqual(looks(), stayed);

    await leave(app);
    await app.click("Discard changes");
    assert.equal(app.question(), undefined);
    assert.equal(app.tab.address(), to);
    assert.equal(app.editor(), shows);
    assert.equal(app.machine(), machine ?? stayed.machine);

    // From here on nothing stands between the router and the tab any more.
    await app.navigate("/files?path=b.txt");
    assert.match(app.editor() ?? "", /^b\.txt/);
    await app.go(-1);
    assert.equal(app.editor(), shows);
  });

  test(`${way}: a file without unsaved edits is left without a question`, async (context) => {
    const app = await openApp(context, opened);
    await before?.(app);
    const saved = app.editor()!;
    await app.edit(`${saved}, edited`);
    await app.edit(saved);
    await leave(app);
    assert.equal(app.question(), undefined);
    assert.equal(app.tab.address(), to);
    assert.equal(app.editor(), shows);
    if (machine) assert.equal(app.machine(), machine);
  });
}

test("other addresses of the open file keep the edits and raise no question", async (context) => {
  const app = await openApp(context, "/files?path=a.txt&node=studio");
  await app.edit("edited");
  const others = ["/files?path=a.txt#L1", "/files/a.txt", "/files?path=a.txt&mode=view"];
  for (const address of others) {
    await app.navigate(address);
    assert.equal(app.question(), undefined);
    assert.equal(app.tab.address(), address);
  }
  await app.go(-others.length);
  assert.equal(app.question(), undefined);
  assert.equal(app.editor(), "edited");
});

for (const order of ["leave, then save", "save, then leave"]) {
  test(`${order}: the page goes on once the edits are saved`, async (context) => {
    const app = await openApp(context, "/files?path=a.txt");
    await app.edit("edited");
    const answer = app.holdSave();
    for (const action of order.split(", then ")) {
      await (action === "save" ? app.press("s") : app.click("b.txt"));
    }
    assert.match(app.question() ?? "", /a\.txt/);
    assert.equal(app.editor(), "edited");
    await answer();
    assert.equal(app.question(), undefined);
    assert.equal(app.files.get("here:a.txt"), "edited");
    assert.equal(app.tab.address(), "/files?path=b.txt");
    assert.equal(app.editor(), "b.txt");
    await app.edit("b.txt, edited");
    assert.equal(app.question(), undefined);
  });
}

test("Undo in the question leaves the edits alone", async (context) => {
  const app = await openApp(context, "/files?path=a.txt");
  await app.edit("edited");
  await app.click("b.txt");
  await app.press("z");
  await app.click("Cancel");
  assert.equal(app.editor(), "edited");
});

test("the app listens for Back and Forward from the moment it is loaded", () => {
  // In a process of its own, as this one has loaded the app's modules without a window.
  const load = `
    globalThis.document = { documentElement: { classList: { toggle() {} } } };
    globalThis.window = { matchMedia: () => ({}), addEventListener: (type) => console.log(type) };
    await import("./src/App");
    process.exit();
  `;
  const frontend = new URL("../../..", import.meta.url);
  const types = execFileSync(process.execPath, ["-e", load], { cwd: frontend, encoding: "utf8" });
  assert.match(types, /^popstate$/m);
});

for (const older of [false, true]) {
  test(`Cancel returns from anywhere in the history${older ? ", in an older browser" : ""}`, async (context) => {
    const app = await openApp(context, "/files", "/files?path=a.txt");
    // An older browser goes by the router's numbers, which start over after such an entry.
    if (older) app.tab.age();
    else await app.jump("#page-content");
    await app.navigate("/files?path=b.txt");
    const entries = app.tab.entries();
    const goTo = (address: string) =>
      app.go(entries.indexOf(address) - entries.indexOf(app.tab.address()));

    for (const file of entries.slice(2)) {
      await goTo(file);
      const saved = app.editor()!;
      await app.edit("edited");
      const others = entries.filter((address) => !address.includes(saved));
      // The question about a link comes up before the tab has gone anywhere.
      for (const leave of [() => app.click("Chats"), ...others.map((to) => () => goTo(to))]) {
        await leave();
        const from = app.tab.address();
        assert.match(app.question() ?? "", new RegExp(saved));
        await app.click("Cancel");
        assert.equal(app.question(), undefined, `from ${from} to ${file}`);
        assert.equal(app.tab.address(), file);
        assert.deepEqual(app.tab.entries(), entries);
        assert.equal(app.editor(), "edited");
      }
      await app.edit(saved);
    }
  });
}

test("Back twice is one question, and Cancel returns all the way", async (context) => {
  const app = await openApp(context, "/files?path=b.txt", "/files?path=a.txt");
  await app.edit("edited");
  await app.navigate("/files?path=a.txt#L1");
  await app.go(-2);
  await app.go(-1);
  assert.equal(app.tab.address(), "/chats");
  await app.click("Cancel");
  assert.equal(app.question(), undefined);
  assert.equal(app.tab.address(), "/files?path=a.txt#L1");
  assert.equal(app.editor(), "edited");
});

test("the question goes away when the tab comes back to the file by itself", async (context) => {
  const app = await openApp(context, "/files?path=a.txt");
  await app.edit("edited");
  await app.go(-1);
  assert.match(app.question() ?? "", /a\.txt/);
  await app.go(1);
  assert.equal(app.question(), undefined);
  assert.equal(app.editor(), "edited");
});

test("Cancel makes the entry again when a new one has cut it off", async (context) => {
  const app = await openApp(context, "/files", "/files?path=a.txt");
  await app.edit("edited");
  await app.go(-2);
  // The address bar can still do it while the question is open.
  await app.jump("#typed");
  await app.go(-1);
  await app.click("Cancel");
  assert.equal(app.question(), undefined);
  assert.deepEqual(app.tab.entries(), ["/chats", "/files?path=a.txt"]);
  assert.equal(app.editor(), "edited");
});

test("Cancel makes the entry again when an older browser cannot tell the way back", async (context) => {
  const app = await openApp(context, "/files?path=a.txt");
  app.tab.age();
  await app.jump("#page-content");
  await app.edit("edited");
  await app.go(-2);
  assert.match(app.question() ?? "", /a\.txt/);
  await app.click("Cancel");
  assert.equal(app.question(), undefined);
  assert.equal(app.tab.address(), "/files?path=a.txt#page-content");
  assert.equal(app.editor(), "edited");
  await app.go(-1);
  await app.click("Discard changes");
  assert.equal(app.tab.address(), "/chats");
  assert.equal(app.editor(), undefined);
});

test("the browser asks before it closes the tab only while there are unsaved edits", async (context) => {
  const app = await openApp(context, "/files?path=a.txt");
  const asks = () => {
    // A listener that lets the tab close would still keep the page out of the back/forward cache.
    assert.equal(app.tab.guarded(), app.tab.asksToClose());
    return app.tab.guarded();
  };
  assert.equal(asks(), false);
  await app.edit("edited");
  assert.equal(asks(), true);
  await app.edit("a.txt");
  assert.equal(asks(), false);
  await app.edit("edited");
  await app.press("s");
  assert.equal(asks(), false);
  await app.edit("edited again");
  await app.click("b.txt");
  await app.click("Cancel");
  assert.equal(asks(), true);
  await app.click("b.txt");
  await app.click("Discard changes");
  assert.equal(asks(), false);
});

const noAnswer = { status: 502, error: "studio did not answer in time" };
const changed =
  "This file changed on disk since it was opened, so your changes were not saved." +
  "Save anywayLoad the version on disk";
const gone =
  "This file was moved or deleted since it was opened, so your changes were not saved." +
  "Save anyway";

for (const name of ["a.txt", "a.xlsx"]) {
  const file = `here:${name}`;
  const address = `/files?path=${name}`;

  test(`${name}: a read that fails in the background leaves the editor and its edits`, async (context) => {
    const app = await openApp(context, address);
    await app.edit("edited");
    app.refusals.set(file, noAnswer);
    await app.reconnect();
    assert.equal(app.editor(), "edited");
    assert.match(app.alert() ?? "", /did not answer in time/);

    app.files.set(file, "by an agent");
    app.refusals.clear();
    await app.click("Retry");
    assert.equal(app.readError(), undefined);
    assert.equal(app.conflict(), changed);
    assert.equal(app.editor(), "edited");

    app.refusals.set(file, noAnswer);
    await app.reconnect();
    app.refusals.clear();
    await app.click("Reload");
    assert.equal(app.alert(), undefined);
    assert.equal(app.editor(), "by an agent");
  });

  test(`${name}: Retry brings the new version in when nothing is unsaved`, async (context) => {
    const app = await openApp(context, address);
    app.refusals.set(file, noAnswer);
    await app.reconnect();
    app.files.set(file, "by an agent");
    await app.click("Retry");
    assert.equal(app.editor(), name);
    assert.match(app.alert() ?? "", /did not answer in time/);

    app.refusals.clear();
    await app.click("Retry");
    assert.equal(app.alert(), undefined);
    assert.equal(app.editor(), "by an agent");
  });

  test(`${name}: a file that was never read has the error in place of the editor`, async (context) => {
    const app = await openApp(context, "/files");
    app.refusals.set(file, noAnswer);
    await app.navigate(address);
    assert.equal(app.editor(), undefined);
    assert.equal(app.alert(), noAnswer.error);
    app.refusals.clear();
    await app.click("Retry");
    assert.equal(app.alert(), undefined);
    assert.equal(app.editor(), name);
  });

  test(`${name}: a newer version only takes the place of the edits once somebody says so`, async (context) => {
    const app = await openApp(context, address);
    await app.edit("edited");
    app.files.set(file, "by an agent");
    await app.reconnect();
    assert.equal(app.conflict(), changed);
    assert.equal(app.canSave(), false);
    app.requests.length = 0;
    await app.press("s");
    assert.deepEqual(app.requests, []);

    await app.click("Load the version on disk");
    assert.match(app.question() ?? "", new RegExp(`^Reload “${name}” .*will be lost`));
    await app.press("z");
    await app.click("Cancel");
    assert.deepEqual(
      [app.question(), app.editor(), app.conflict()],
      [undefined, "edited", changed],
    );

    app.files.set(file, "by an agent again");
    await app.click("Load the version on disk");
    await app.click("Discard changes");
    assert.deepEqual(
      [app.question(), app.editor(), app.conflict()],
      [undefined, "by an agent again", undefined],
    );
  });

  test(`${name}: the question about a newer version goes away with that version`, async (context) => {
    const app = await openApp(context, address);
    await app.edit("edited");
    app.files.set(file, "by an agent");
    await app.reconnect();
    await app.click("Load the version on disk");
    app.refusals.set(file, { status: 404, error: `no such file or directory: ${name}` });
    await app.reconnect();
    assert.deepEqual([app.question(), app.conflict()], [undefined, gone]);
    assert.equal(app.readError(), undefined, "it says nothing that the line above does not");

    app.refusals.clear();
    await app.reconnect();
    assert.deepEqual([app.question(), app.conflict()], [undefined, changed]);

    await app.click("Load the version on disk");
    await app.go(-1);
    assert.match(app.question() ?? "", /^Leave /);
    await app.click("Cancel");
    assert.deepEqual([app.question(), app.editor()], [undefined, "edited"]);
  });

  test(`${name}: opens while the browser is offline, and is read again when it is not`, async (context) => {
    const app = await openApp(context, "/files");
    await app.network("offline");
    await app.navigate(address);
    assert.equal(app.editor(), name);
    app.files.set(file, "by an agent");
    await app.network("online");
    assert.equal(app.editor(), "by an agent");
  });
}

test("a save that a paired machine refuses is explained in the page's own words", async (context) => {
  const app = await openApp(context, "/files?path=a.txt&node=studio");
  await app.edit("edited");
  app.files.set("studio:a.txt", "by an agent");
  await app.click("Save");
  assert.equal(app.files.get("studio:a.txt"), "by an agent");
  assert.equal(app.conflict(), changed);
  assert.ok(changed.startsWith(app.alert()!), "it is the only thing that the page says");

  await app.click("Save anyway");
  assert.equal(app.files.get("studio:a.txt"), "edited");
  assert.deepEqual([app.editor(), app.conflict(), app.alert()], ["edited", undefined, undefined]);
  assert.equal(app.tab.guarded(), false);
});

test("the page does not go on after a save that was refused", async (context) => {
  const app = await openApp(context, "/files?path=a.txt");
  await app.edit("edited");
  app.files.set("here:a.txt", "by an agent");
  await app.click("b.txt");
  await app.press("s");
  assert.match(app.question() ?? "", /^Leave “a\.txt”/);
  await app.click("Cancel");
  assert.deepEqual([app.editor(), app.conflict()], ["edited", changed]);
  await app.click("b.txt");
  await app.click("Discard changes");
  assert.deepEqual([app.editor(), app.conflict()], ["b.txt", undefined]);
  assert.equal(app.files.get("here:a.txt"), "by an agent");
});

test("Retry reads the git state of the file again, too", async (context) => {
  const app = await openApp(context, "/files?path=a.txt");
  app.refusals.set("here:a.txt", noAnswer);
  await app.reconnect();
  app.requests.length = 0;
  await app.click("Retry");
  assert.deepEqual(app.requests.sort(), ["git-base here:a.txt", "read here:a.txt"]);
});

for (const [what, address, original] of [
  ["a comparison of two files", "/files?path=a.txt&compare=b.txt", "b.txt"],
  ["a git revision", "/files?path=a.txt&ref=v1", "a.txt at v1"],
]) {
  test(`${what} opens while the browser is offline`, async (context) => {
    const app = await openApp(context, "/files");
    await app.network("offline");
    await app.navigate(address);
    assert.ok(app.diff()?.includes(original), app.diff() ?? "no diff");
  });
}

test("other versions of a file can be compared while the browser is offline", async (context) => {
  const app = await openApp(context, "/files");
  await app.network("offline");
  await app.navigate("/files?path=a.txt&ref=v1");
  await app.compare("from", "git:v2");
  assert.match(app.diff() ?? "", /a\.txt at v2/);
  await app.compare("to", "git:HEAD");
  assert.match(app.diff() ?? "", /a\.txt at HEAD/);
});

test("Undo on a file that has not loaded leaves the file before it alone", async (context) => {
  const app = await openApp(context, "/files?path=a.txt");
  await app.edit("edited");
  await app.press("s");
  assert.equal(app.canUndo(), true);
  app.refusals.set("here:b.txt", noAnswer);
  await app.click("b.txt");
  assert.equal(app.editor(), undefined);
  assert.equal(app.canUndo(), false);
  await app.press("z");
  await app.go(-1);
  assert.equal(app.editor(), "edited");
});

test("discarded edits stay away when the file opened next cannot be read", async (context) => {
  const app = await openApp(context, "/files?path=a.txt");
  await app.edit("edited");
  app.refusals.set("here:b.txt", noAnswer);
  await app.click("b.txt");
  await app.click("Discard changes");
  assert.equal(app.alert(), noAnswer.error);
  await app.go(-1);
  assert.equal(app.editor(), "a.txt");
});

test("a folder in the place of a file is only shown once the file has no unsaved edits", async (context) => {
  const app = await openApp(context, "/files?path=notes");
  await app.edit("edited");
  app.refusals.set("here:notes", { status: 400, error: "not a file: notes" });
  await app.reconnect();
  assert.equal(app.editor(), "edited");
  assert.match(app.alert() ?? "", /not a file/);
  await app.edit("notes");
  assert.equal(app.editor(), undefined);
  assert.equal(app.alert(), undefined);
});
