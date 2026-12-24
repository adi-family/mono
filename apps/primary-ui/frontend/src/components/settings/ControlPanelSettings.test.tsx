/// <reference types="node" />
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";

import { ControlPanelSettings, updateStatusLine, type UpdateState } from "./ControlPanelSettings";

const upToDate: UpdateState = {
  installed: "1.65.0",
  running: "1.65.0",
  latest: "1.65.0",
  update_available: false,
  platform: "macos",
  has_artifact: true,
  notes: null,
  outcome: "up-to-date",
  error: null,
  error_kind: null,
  checked_secs_ago: 60,
  installed_secs_ago: 3600,
  stale: false,
  installing: false,
};
const newer: UpdateState = {
  ...upToDate,
  latest: "1.66.0",
  update_available: true,
  notes: "Faster lists.",
  outcome: "update-available",
};
const offline = "could not fetch the release manifest: Could not resolve host: github.com";

const offer = "Version 1.66.0 is available.";
const invitation = "Check the release channel for a newer build.";
const why = "could not download the update: The requested URL returned error: 404";
const failed = `${offer} The last attempt failed: ${why}`;
const rolledBack = `${offer} The last update was rolled back`;

for (const { outcome, lines } of [
  // With a newer version: no error, an error. Without one: the same.
  { outcome: null, lines: [offer, failed, invitation, why] },
  { outcome: "update-available", lines: [offer, failed, invitation, why] },
  { outcome: "installed", lines: [offer, failed, invitation, why] },
  { outcome: "an outcome of a later release", lines: [offer, failed, invitation, why] },
  { outcome: "up-to-date", lines: [offer, failed, "Up to date.", "Up to date."] },
  { outcome: "rolled-back", lines: [`${rolledBack}.`, `${rolledBack}: ${why}`, invitation, why] },
  // The check failed, and an earlier one had found the version.
  { outcome: "error", lines: [offer, offer, invitation, why] },
])
  test(`the Updates card says what came of the last check or install: ${outcome}`, () => {
    const said = [newer, upToDate].flatMap((update) =>
      [null, why].map((error) => updateStatusLine({ ...update, outcome, error })),
    );
    assert.deepEqual(said, lines);
  });

test("the Updates card invites to a check as long as nothing is known", () => {
  assert.equal(updateStatusLine(), invitation);
});

/** A machine whose Services list can check for an update, as the button in the Updates card does. */
class Machine {
  update = upToDate;
  /** What it has on record after the next check. */
  found = upToDate;
  private asked = 0;

  private answer(path: string): [status: number, data: object] {
    const check = { id: "check", title: "Check for updates now", args: ["update", "check"] };
    const service = { id: "update", name: "Updates", enabled: true, running: true, detail: "" };
    const system = {
      any_running: true,
      services: [{ ...service, actions: [check] }],
      setup: { dns_route: true, front_door: true, front_door_answering: true },
      live_runs: 0,
    };
    switch (path) {
      case "/acl/me":
        return [200, { local: true }];
      case "/system":
        return [200, system];
      case "/system/action":
        this.update = this.found;
        return this.update.error ? [400, { error: this.update.error }] : [200, system];
      case "/update":
        return [200, this.update];
      case "/update/changelog": {
        const { latest, notes } = this.update;
        const entries = [{ version: "1.65.0", date: "2026-12-21", notes: "Quieter logs." }];
        // The notes of a release that is not installed yet come from the check that found it.
        if (latest && notes) entries.unshift({ version: latest, date: "", notes });
        return [200, { entries, offset: 0, limit: 10, total: entries.length, has_more: false }];
      }
      default:
        return [404, { error: "not found" }];
    }
  }

  readonly fetch = async (url: string) => {
    this.asked += 1;
    const [status, data] = this.answer(url.replace("/api/app", "").replace(/\?.*/, ""));
    return Response.json(data, { status });
  };

  /** Lets go of the event loop until the page has nothing more to ask or to draw. */
  async settle() {
    for (let quiet = 0, asked = this.asked; quiet < 4; quiet += 1) {
      await act(async () => new Promise((resolve) => setTimeout(resolve)));
      if (asked !== this.asked) quiet = 0;
      asked = this.asked;
    }
  }
}

/** As much of a DOM node as React draws the page with and a test reads back and clicks. */
class FakeNode {
  nodeType = 1;
  namespaceURI = "http://www.w3.org/1999/xhtml";
  style = {};
  // Attributes are kept as properties, which is where React puts some of them itself.
  "data-slot"?: string;
  parentNode?: FakeNode;
  children: FakeNode[] = [];
  listeners: { type: string; listener: (event: object) => void }[] = [];
  constructor(
    readonly ownerDocument: object,
    readonly tagName: string,
    public nodeValue = "",
  ) {}
  addEventListener(type: string, listener: (event: object) => void) {
    this.listeners.push({ type, listener });
  }
  setAttribute(name: string, value: string) {
    Object.assign(this, { [name]: value });
  }
  removeAttribute() {}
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
  get textContent(): string {
    return this.nodeValue + this.children.map((child) => child.textContent).join("");
  }
  set textContent(text: string) {
    this.children = [];
    this.nodeValue = text;
  }
  find(matches: (node: FakeNode) => boolean): FakeNode | undefined {
    for (const child of this.children) {
      const found = matches(child) ? child : child.find(matches);
      if (found) return found;
    }
    return undefined;
  }
  click() {
    const event = { type: "click", target: this, button: 0, preventDefault() {} };
    for (let node: FakeNode | undefined = this; node; node = node.parentNode)
      for (const on of node.listeners) if (on.type === "click") on.listener(event);
  }
}

const storage = () => ({ getItem: () => null, setItem() {} });

/** Opens the page of `machine`. */
async function openControlPanel(context: TestContext, machine: Machine) {
  const document = {
    nodeType: 9,
    addEventListener() {},
    removeEventListener() {},
    createElement: (tag: string) => new FakeNode(document, tag),
    createElementNS: (_namespace: string, tag: string) => new FakeNode(document, tag),
    createTextNode: (text: string) => new FakeNode(document, "", text),
  };
  const globals: Record<string, unknown> = {
    IS_REACT_ACT_ENVIRONMENT: true,
    document,
    window: {
      HTMLIFrameElement: class {},
      localStorage: storage(),
      sessionStorage: storage(),
      navigator: {},
      setTimeout: () => 0,
      clearTimeout() {},
    },
    fetch: machine.fetch,
  };
  const originals = Object.keys(globals).map(
    (name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const,
  );
  Object.assign(globalThis, globals);

  const page = new FakeNode(document, "div");
  const cache = new QueryClient();
  const root = createRoot(page as unknown as Element);
  context.after(async () => {
    await act(async () => root.unmount());
    cache.clear();
    for (const [name, original] of originals) {
      if (original) Object.defineProperty(globalThis, name, original);
      else Reflect.deleteProperty(globalThis, name);
    }
  });
  async function step(action: () => unknown) {
    await act(async () => void action());
    await machine.settle();
  }
  await step(() =>
    root.render(
      <QueryClientProvider client={cache}>
        <MemoryRouter>
          <ControlPanelSettings />
        </MemoryRouter>
      </QueryClientProvider>,
    ),
  );
  return {
    text: (slot: string) => page.find((node) => node["data-slot"] === slot)?.textContent ?? "",
    async press(label: string) {
      const button = page.find((node) => node.tagName === "button" && node.textContent === label);
      assert.ok(button, `the page has a button ${label}`);
      await step(() => button.click());
    },
  };
}

test("the Updates card shows at once what an action in the Services list has found", async (context) => {
  const machine = new Machine();
  const page = await openControlPanel(context, machine);
  assert.match(page.text("control-panel-updates"), /Up to date\./);
  assert.match(page.text("control-panel-changelog-entry"), /v1\.65\.0/);

  machine.found = newer;
  await page.press("Check for updates now");
  assert.ok(page.text("control-panel-updates").includes(offer));
  assert.match(page.text("control-panel-changelog-entry"), /v1\.66\.0.*Faster lists\./);
});

test("the Updates card shows at once why an action in the Services list has failed", async (context) => {
  const machine = new Machine();
  machine.update = { ...upToDate, outcome: null, latest: null };
  const page = await openControlPanel(context, machine);
  assert.ok(page.text("control-panel-updates").includes(invitation));

  machine.found = { ...machine.update, outcome: "error", error: offline };
  await page.press("Check for updates now");
  assert.ok(page.text("control-panel-updates").includes(offline));
});
