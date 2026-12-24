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

/** As much of a DOM node as React draws the page with and a test reads back and fills in. */
class FakeNode {
  nodeType = 1;
  namespaceURI = "http://www.w3.org/1999/xhtml";
  style = {};
  options = [];
  slot?: string;
  name?: string;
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
    if (name === "name") this.name = value;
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
  private find(what: string, matches: (node: FakeNode) => boolean): FakeNode {
    const all = (node: FakeNode): FakeNode[] => [node, ...node.children.flatMap(all)];
    const found = all(this).find(matches);
    assert.ok(found, `the page has ${what}`);
    return found;
  }
  /** React hears of these events only from a real DOM, so this calls what it drew the node with. */
  private send(handler: "onChange" | "onClick" | "onSubmit", event: object) {
    const [, props] = Object.entries(this).find(([key]) => key.startsWith("__reactProps$"))!;
    return props[handler]({ preventDefault() {}, ...event });
  }
  fill(name: string, value: string) {
    const field = { name, value };
    this.find(`a field ${name}`, (node) => node.name === name).send("onChange", {
      target: field,
      currentTarget: field,
    });
  }
  save() {
    return this.find("a form", ({ slot }) => slot === "secret-form").send("onSubmit", {});
  }
  follow(label: string) {
    this.find(
      `a link ${label}`,
      ({ tagName, textContent }) => tagName === "a" && textContent === label,
    ).send("onClick", { button: 0 });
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
    step,
    /** What the machines were asked to change, in order. */
    writes: [] as { machine: string; path: string; name: string }[],
    /** The sign-in that a machine was sent last. */
    sent: undefined as SetOAuthSecret | undefined,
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
        body: undefined as FakeNode | undefined,
        addEventListener() {},
        removeEventListener() {},
        createElement: (tag: string) => new FakeNode(document, tag),
        createElementNS: (_namespace: string, tag: string) => new FakeNode(document, tag),
        createTextNode: (text: string) => new FakeNode(document, "", text),
      };
      // The page's messages go to the body, the rest to the root. Here both are the tab.
      const tab = (document.body = new FakeNode(document, "DIV"));
      Object.assign(globalThis, { document });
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

  const stored: Record<string, Map<string, Secret>> = {};
  const globals: Record<string, unknown> = {
    IS_REACT_ACT_ENVIRONMENT: true,
    document: undefined,
    window,
    localStorage,
    fetch: async (url: string, init?: RequestInit) => {
      asked += 1;
      const node = /\/node\/([^/]+)\/api\//.exec(url)?.[1];
      const machine = node ?? here;
      const path = url.slice(appApiBase(node).length);
      const secrets = (stored[machine] ??= new Map());
      let error: string | undefined;
      if (init?.body) {
        const body = JSON.parse(String(init.body)) as SetOAuthSecret;
        const { name, project, description } = body;
        browser.writes.push({ machine, path, name });
        error = browser.refusal;
        if (!error && path === "/secrets/set-oauth") {
          browser.sent = body;
          secrets.set(name, { name, project, description, created_at: 1, updated_at: 2 });
        }
      }
      return {
        ok: !error,
        json: async () => {
          answered += 1;
          return error ? { error } : { secrets: [...secrets.values()], projects: [] };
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

test("a sign-in another one replaced in the old single slot is not stored under the other one's name", async (context) => {
  const browser = startBrowser(context);
  // What a page loaded before every sign-in had a record of its own leaves for two of them.
  localStorage.setItem("adi.oauth.pending", JSON.stringify(github));
  localStorage.setItem("adi.oauth.pending", JSON.stringify(gmail));

  let tab = await browser.open(`/settings/secrets#${grantedByGithub}`);
  assert.deepEqual(browser.writes, []);
  assert.deepEqual(tab.texts("secret-notice"), []);
  assert.match(tab.textContent, /Which secret is this GitHub sign-in for\?/);

  tab = await browser.open(`/settings/secrets#${granted}`);
  assert.deepEqual(tab.texts("secret-notice"), ["Stored GMAIL_TOKEN from Google."]);
});

test("a sign-in given up in the old single slot names no secret an hour after Secrets was opened", async (context) => {
  const browser = startBrowser(context);
  localStorage.setItem("adi.oauth.pending", JSON.stringify(gmail));
  await browser.open("/settings/secrets");

  const { now } = Date;
  context.after(() => void (Date.now = now));
  Date.now = () => now() + 60 * 60_000;
  const tab = await browser.open(`/settings/secrets#${granted}`);
  assert.deepEqual(browser.writes, []);
  assert.match(tab.textContent, /Which secret is this Google sign-in for\?/);
});

/** Where a sign-in returns to that was started in another browser, such as the Mac app's window. */
const startedElsewhere = `/settings/secrets?signin=${"0a".repeat(16)}#${granted}`;

for (const machine of [undefined, "studio"])
  test(`a sign-in started elsewhere is stored on ${machine ?? here} once the person has named it`, async (context) => {
    const browser = startBrowser(context, machine);
    const tab = await browser.open(startedElsewhere, { Mode: StrictMode });
    assert.deepEqual(browser.writes, []);
    assert.equal(browser.address(), "/settings/secrets");
    assert.match(tab.textContent, /Which secret is this Google sign-in for\?/);
    assert.match(tab.textContent, /If you did not start this sign-in, cancel/);
    assert.match(tab.textContent, /Access grantedemail/);

    await browser.step(() => tab.save());
    assert.deepEqual(tab.texts("secret-form-error"), ["A secret name is required."]);
    assert.deepEqual(browser.writes, []);

    await browser.step(() => {
      tab.fill("name", "GMAIL_TOKEN");
      tab.fill("description", "Inbox");
    });
    await browser.step(() => tab.save());
    assert.deepEqual(browser.writes, [
      { machine: machine ?? here, path: "/secrets/set-oauth", name: "GMAIL_TOKEN" },
    ]);
    assert.deepEqual(browser.sent, {
      name: "GMAIL_TOKEN",
      project: null,
      description: "Inbox",
      provider: "google",
      access_token: "at-1",
      refresh_token: "rt-1",
      expires_in: 3599,
      scope: "email",
    });
    assert.deepEqual(tab.texts("secret-notice"), [
      `Stored GMAIL_TOKEN from Google on ${machine ?? here}.`,
    ]);
    assert.match(tab.texts("secret-row").join(), /^GMAIL_TOKEN/);

    await browser.pick("server");
    assert.deepEqual(tab.texts("secret-form"), [], "the token is gone from the page");
    assert.equal(browser.writes.length, 1);
  });

test("a link that somebody made up names no secret, and nothing is left of it after Cancel", async (context) => {
  const browser = startBrowser(context);
  const tab = await browser.open(
    "/settings/secrets?new=1&secret=GMAIL_TOKEN&name=GMAIL_TOKEN#access_token=theirs&provider=google&name=GMAIL_TOKEN",
  );
  await browser.step(() => tab.save());
  assert.deepEqual(tab.texts("secret-form-error"), ["A secret name is required."]);

  await browser.step(() => tab.follow("Cancel"));
  assert.deepEqual(tab.texts("secret-form"), []);
  assert.equal(tab.texts("settings-secrets").length, 1, "the list is back");
  await browser.pick("studio");
  assert.deepEqual(tab.texts("secret-form"), []);
  assert.deepEqual(browser.writes, []);
});

for (const from of ["", "&provider=elsewhere"])
  test(`a token from ${from ? "a provider ADI does not sign in to" : "no provider"} is refused`, async (context) => {
    const browser = startBrowser(context);
    const tab = await browser.open(`/settings/secrets#access_token=at-3${from}`);
    assert.match(tab.texts("secret-error").join(), /no record of which secret it was for/);
    assert.deepEqual(tab.texts("secret-form"), []);
    assert.deepEqual(browser.writes, []);
  });

test("a sign-in started elsewhere waits while another machine is picked, and after a refusal", async (context) => {
  const browser = startBrowser(context);
  const tab = await browser.open(startedElsewhere);
  await browser.pick("studio");
  await browser.step(() => tab.fill("name", "GMAIL_TOKEN"));
  browser.refusal = "encryption failed: key unavailable";
  await browser.step(() => tab.save());
  assert.deepEqual(tab.texts("secret-form-error"), [browser.refusal]);

  browser.refusal = undefined;
  await browser.step(() => tab.save());
  assert.deepEqual(tab.texts("secret-notice"), ["Stored GMAIL_TOKEN from Google on studio."]);
  assert.deepEqual(
    browser.writes.map(({ machine }) => machine),
    ["studio", "studio"],
  );
});

test("a sign-in started elsewhere can renew a secret, which keeps its description", async (context) => {
  const browser = startBrowser(context);
  await browser.open(`${parkOAuth({ ...gmail, description: "Inbox" })}#${granted}`);
  const tab = await browser.open(startedElsewhere);
  await browser.step(() => tab.fill("name", "GMAIL_TOKEN"));
  assert.match(
    tab.texts("secret-exists").join(),
    /GMAIL_TOKEN already exists in the global scope\. Saving replaces its value\./,
  );
  await browser.step(() => tab.save());
  assert.equal(browser.writes.length, 2);
  assert.equal(browser.sent?.description, "Inbox");
});

test("a token expires no later for having waited until its secret was named", async (context) => {
  const browser = startBrowser(context);
  const { now } = Date;
  const opened = now();
  context.after(() => void (Date.now = now));
  for (const [minutes, left] of [
    [10, 2999],
    [90, 0],
  ]) {
    Date.now = () => opened;
    const tab = await browser.open(startedElsewhere);
    await browser.step(() => tab.fill("name", "GMAIL_TOKEN"));
    Date.now = () => opened + minutes * 60_000;
    await browser.step(() => tab.save());
    assert.equal(browser.sent?.expires_in, left);
  }
});

test("Secrets opens in a browser that keeps nothing, and a sign-in started elsewhere can return there", async (context) => {
  const browser = startBrowser(context);
  for (const owner of [globalThis, window])
    Object.defineProperty(owner, "localStorage", {
      configurable: true,
      get() {
        throw new Error("The operation is insecure.");
      },
    });
  let tab = await browser.open("/settings/secrets");
  assert.equal(tab.texts("settings-secrets").length, 1);
  tab = await browser.open(startedElsewhere);
  assert.match(tab.textContent, /Which secret is this Google sign-in for\?/);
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
