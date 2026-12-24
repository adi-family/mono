/// <reference types="node" />
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, Fragment, StrictMode, type ExoticComponent, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { BrowserRouter } from "react-router-dom";

import { appApiBase } from "../../lib/app-api";
import { parkOAuth, type PendingOAuth, type Secret, type SetOAuthSecret } from "../../lib/secrets";
import { readSettingsSource, setSettingsSource } from "../../lib/settings-source";
import { useSecretActions, type SecretActions } from "./secrets/useSecretActions";
import { SecretsSettings } from "./SecretsSettings";

const here = "this machine";
const gmail: PendingOAuth = {
  name: "GMAIL_TOKEN",
  project: null,
  description: null,
  provider: "google",
};
const github: PendingOAuth = { ...gmail, name: "GITHUB_TOKEN", provider: "github" };
const granted = "access_token=at-1&refresh_token=rt-1&expires_in=3599&scope=email&provider=google";
const grantedByGithub = "access_token=at-2&scope=repo&provider=github";

/** As much of a DOM node as React draws the page with and a test reads back. */
class FakeNode {
  nodeType = 1;
  namespaceURI = "http://www.w3.org/1999/xhtml";
  style = {};
  options = [];
  slot?: string;
  parent?: FakeNode;
  children: FakeNode[] = [];
  constructor(
    readonly ownerDocument: object,
    readonly tagName: string,
    public nodeValue = "",
  ) {}
  addEventListener() {}
  setAttribute(name: string, value: string) {
    if (name === "data-slot") this.slot = value;
  }
  removeAttribute() {}
  appendChild(child: FakeNode) {
    this.insertBefore(child);
  }
  insertBefore(child: FakeNode, next?: FakeNode) {
    child.parent?.removeChild(child);
    child.parent = this;
    this.children.splice(next ? this.children.indexOf(next) : this.children.length, 0, child);
  }
  removeChild(child: FakeNode) {
    this.children.splice(this.children.indexOf(child), 1);
    child.parent = undefined;
  }
  get textContent(): string {
    return this.nodeValue + this.children.map((child) => child.textContent).join("");
  }
  set textContent(text: string) {
    this.children = [];
    this.nodeValue = text;
  }
  /** What the page shows in each element of a `data-slot`. */
  texts(slot: string): string[] {
    return this.children.flatMap((child) =>
      child.slot === slot ? [child.textContent] : child.texts(slot),
    );
  }
}

/**
 * A browser in which `picked` was the last machine picked, so its new tabs open on that one, and
 * machines that store the sign-ins they are sent.
 */
function startBrowser(context: TestContext, picked?: string) {
  const items = new Map<string, string>();
  const localStorage = {
    get length() {
      return items.size;
    },
    key: (index) => [...items.keys()][index] ?? null,
    getItem: (key) => items.get(key) ?? null,
    setItem: (key, value) => void items.set(key, value),
    removeItem: (key) => void items.delete(key),
  } as Storage;
  const window = {
    localStorage,
    location: new URL("http://app.adi/"),
    history: {
      state: null as unknown,
      replaceState(state: unknown, _title: string, url?: string) {
        window.history.state = state;
        if (url !== undefined) window.location = new URL(url, window.location);
      },
    },
    addEventListener() {},
    removeEventListener() {},
    setTimeout: () => 0,
    clearTimeout() {},
    HTMLIFrameElement: class {},
  };
  const roots: Root[] = [];
  let asked = 0;
  let answered = 0;
  /** Does something in the open tab and waits until the page has heard of every answer. */
  async function step(action: () => unknown) {
    await act(async () => void action());
    let before: number;
    do {
      before = asked;
      await act(() => new Promise<void>((resolve) => setTimeout(resolve, 0)));
    } while (asked > before || asked > answered);
  }

  const browser = {
    /** What the machines were asked to change, in order. */
    writes: [] as { machine: string; path: string; name: string }[],
    /** What every machine answers a change with, instead of making it. */
    refusal: undefined as string | undefined,
    address: () => window.location.pathname + window.location.search + window.location.hash,
    pick: (machine?: string) => step(() => setSettingsSource(machine)),
    /** Opens a page in a new tab. */
    async open(
      address: string,
      {
        page = <SecretsSettings />,
        Mode = Fragment,
      }: { page?: ReactNode; Mode?: ExoticComponent<{ children?: ReactNode }> } = {},
    ) {
      window.location = new URL(address, window.location);
      const document = {
        nodeType: 9,
        addEventListener() {},
        createElement: (tag: string) => new FakeNode(document, tag),
        createElementNS: (_namespace: string, tag: string) => new FakeNode(document, tag),
        createTextNode: (text: string) => new FakeNode(document, "", text),
      };
      const tab = new FakeNode(document, "DIV");
      const root = createRoot(tab as unknown as Element);
      roots.push(root);
      await step(() =>
        root.render(
          <Mode>
            <QueryClientProvider client={new QueryClient()}>
              <BrowserRouter window={window as unknown as Window}>{page}</BrowserRouter>
            </QueryClientProvider>
          </Mode>,
        ),
      );
      return tab;
    },
  };

  const stored: Record<string, Secret[]> = {};
  const globals: Record<string, unknown> = {
    IS_REACT_ACT_ENVIRONMENT: true,
    window,
    localStorage,
    fetch: async (url: string, init?: RequestInit) => {
      asked += 1;
      const node = /\/node\/([^/]+)\/api\//.exec(url)?.[1];
      const machine = node ?? here;
      const path = url.slice(appApiBase(node).length);
      const secrets = (stored[machine] ??= []);
      let error: string | undefined;
      if (init?.body) {
        const { name } = JSON.parse(String(init.body)) as SetOAuthSecret;
        browser.writes.push({ machine, path, name });
        error = browser.refusal;
        if (!error && path === "/secrets/set-oauth")
          secrets.push({ name, created_at: 1, updated_at: 2 });
      }
      return {
        ok: !error,
        json: async () => {
          answered += 1;
          return error ? { error } : { secrets: [...secrets], projects: [] };
        },
      };
    },
  };
  const originals = Object.keys(globals).map(
    (name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const,
  );
  Object.assign(globalThis, globals);
  setSettingsSource(picked);
  context.after(async () => {
    await act(async () => {
      for (const root of roots) root.unmount();
    });
    // The module that holds a tab's machine is shared by every test file of a run.
    setSettingsSource();
    for (const [name, original] of originals) {
      if (original) Object.defineProperty(globalThis, name, original);
      else Reflect.deleteProperty(globalThis, name);
    }
  });
  return browser;
}

for (const { startedOn, opensOn, notice } of [
  { startedOn: undefined, opensOn: undefined, notice: "Stored GMAIL_TOKEN from Google." },
  { startedOn: "studio", opensOn: "studio", notice: "Stored GMAIL_TOKEN from Google." },
  {
    startedOn: undefined,
    opensOn: "studio",
    notice: "Stored GMAIL_TOKEN from Google on this machine.",
  },
  { startedOn: "studio", opensOn: undefined, notice: "Stored GMAIL_TOKEN from Google on studio." },
])
  test(`a sign-in started on ${startedOn ?? here} is stored there once when it returns to a tab on ${opensOn ?? here}`, async (context) => {
    const browser = startBrowser(context, opensOn);
    const returnTo = parkOAuth({ ...gmail, ...(startedOn ? { source: startedOn } : {}) });
    // As in main.tsx. In development, React then runs every effect twice.
    const tab = await browser.open(`${returnTo}#${granted}`, { Mode: StrictMode });

    assert.deepEqual(browser.writes, [
      { machine: startedOn ?? here, path: "/secrets/set-oauth", name: "GMAIL_TOKEN" },
    ]);
    assert.equal(readSettingsSource(), startedOn, "the tab shows the machine of the sign-in");
    assert.match(tab.texts("secret-row").join(), /^GMAIL_TOKEN/, "with the stored secret listed");
    assert.deepEqual(tab.texts("secret-notice"), [notice]);
    assert.equal(browser.address(), "/settings/secrets");

    await browser.pick("server");
    assert.equal(browser.writes.length, 1, "a machine picked later does not store it again");
  });

for (const { refusedBy, fragment, refusal, message } of [
  {
    refusedBy: "the provider",
    fragment: "error=access_denied&error_description=The+user+said+no&provider=google",
    message: "The sign-in did not finish: The user said no",
  },
  {
    refusedBy: "the machine it is for",
    fragment: granted,
    refusal: "encryption failed: key unavailable",
    message: "encryption failed: key unavailable",
  },
])
  test(`a sign-in refused by ${refusedBy} says so on the machine it was started on`, async (context) => {
    const browser = startBrowser(context, "studio");
    browser.refusal = refusal;
    const tab = await browser.open(`${parkOAuth(gmail)}#${fragment}`);

    assert.deepEqual(tab.texts("secret-error"), [message]);
    assert.deepEqual(tab.texts("secret-notice"), []);
    assert.equal(readSettingsSource(), undefined);
    assert.equal(browser.address(), "/settings/secrets");
  });

for (const first of ["GitHub", "Google"])
  test(`with two sign-ins open, each is stored under its own name when ${first}'s returns first`, async (context) => {
    const browser = startBrowser(context);
    const returns = [
      { address: `${parkOAuth(github)}#${grantedByGithub}`, stored: "GITHUB_TOKEN from GitHub" },
      { address: `${parkOAuth(gmail)}#${granted}`, stored: "GMAIL_TOKEN from Google" },
    ];
    if (first === "Google") returns.reverse();
    for (const { address, stored } of returns) {
      const tab = await browser.open(address);
      assert.deepEqual(tab.texts("secret-notice"), [`Stored ${stored}.`]);
      assert.deepEqual(tab.texts("secret-error"), []);
      assert.equal(browser.address(), "/settings/secrets");
    }
    assert.equal(browser.writes.length, 2);
  });

test("a sign-in another one replaced in the old single slot is refused, and the other one is stored", async (context) => {
  const browser = startBrowser(context);
  // What a page loaded before every sign-in had a record of its own leaves for two of them.
  localStorage.setItem("adi.oauth.pending", JSON.stringify(github));
  localStorage.setItem("adi.oauth.pending", JSON.stringify(gmail));

  let tab = await browser.open(`/settings/secrets#${grantedByGithub}`);
  assert.deepEqual(browser.writes, []);
  assert.deepEqual(tab.texts("secret-notice"), []);
  assert.deepEqual(tab.texts("secret-error"), [
    "A sign-in with GitHub returned here, but this browser has no record of which secret it was for. Nothing was stored. Start it again from New secret.",
  ]);

  tab = await browser.open(`/settings/secrets#${granted}`);
  assert.deepEqual(tab.texts("secret-notice"), ["Stored GMAIL_TOKEN from Google."]);
});

test("a sign-in given up in the old single slot is refused an hour after Secrets was opened", async (context) => {
  const browser = startBrowser(context);
  localStorage.setItem("adi.oauth.pending", JSON.stringify(gmail));
  await browser.open("/settings/secrets");

  const { now } = Date;
  context.after(() => void (Date.now = now));
  Date.now = () => now() + 60 * 60_000;
  const tab = await browser.open(`/settings/secrets#${granted}`);
  assert.deepEqual(browser.writes, []);
  assert.match(tab.texts("secret-error").join(), /has no record of which secret it was for/);
});

test("Secrets opens in a browser that keeps nothing", async (context) => {
  const browser = startBrowser(context);
  for (const owner of [globalThis, window])
    Object.defineProperty(owner, "localStorage", {
      configurable: true,
      get() {
        throw new Error("The operation is insecure.");
      },
    });
  const tab = await browser.open("/settings/secrets");
  assert.equal(tab.texts("settings-secrets").length, 1);
});

test("a secret is saved, refreshed and removed on the page's machine, and a sign-in on its own", async (context) => {
  const browser = startBrowser(context);
  const secret = { name: "GMAIL_TOKEN", project: null };
  for (const [source, other] of [
    [undefined, "studio"],
    ["studio", undefined],
  ]) {
    let actions!: SecretActions;
    function Page() {
      actions = useSecretActions(source);
      return null;
    }
    await browser.open("/settings/secrets", { page: <Page /> });
    browser.writes = [];
    await act(() => actions.set({ ...secret, value: "typed", description: null }));
    await act(() => actions.refresh({ ...secret, created_at: 1, updated_at: 2 }));
    await act(() => actions.remove({ ...secret, created_at: 1, updated_at: 2 }));
    await act(() => actions.setOAuth(other, secret as SetOAuthSecret));
    assert.deepEqual(
      browser.writes.map(({ machine, path }) => `${path} on ${machine}`),
      [
        `/secrets/set on ${source ?? here}`,
        `/secrets/refresh on ${source ?? here}`,
        `/secrets/remove on ${source ?? here}`,
        `/secrets/set-oauth on ${other ?? here}`,
      ],
    );
  }
});
