/// <reference types="node" />
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, Fragment, StrictMode, type ExoticComponent, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { BrowserRouter } from "react-router-dom";

import { appApiBase, IS_PRIMARY_APP } from "../../lib/app-api";
import {
  parkOAuth,
  providerLabel,
  secretId,
  type PendingOAuth,
  type Secret,
  type SetOAuthSecret,
} from "../../lib/secrets";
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
  click(label: string) {
    this.find(
      `a link or a button ${label}`,
      ({ tagName, textContent }) => /^(a|button)$/.test(tagName) && textContent === label,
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
      pushState: goTo,
      replaceState: goTo,
    },
    open() {},
    addEventListener() {},
    removeEventListener() {},
    setTimeout: () => 0,
    clearTimeout() {},
    HTMLIFrameElement: class {},
  };
  function goTo(state: unknown, _title: string, url?: string) {
    window.history.state = state;
    if (url !== undefined) window.location = new URL(url, window.location);
  }
  const roots: Root[] = [];
  const caches: QueryClient[] = [];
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
    /** The machines that do not list their secrets. */
    offline: new Set<string>(),
    address: () => window.location.pathname + window.location.search + window.location.hash,
    pick: (machine?: string) => step(() => setSettingsSource(machine)),
    /** Has every open tab ask its machine again, as they do every 30 seconds. */
    refetch: () =>
      step(() => {
        for (const cache of caches) void cache.refetchQueries();
      }),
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
      const cache = new QueryClient();
      caches.push(cache);
      await step(() =>
        root.render(
          <Mode>
            <QueryClientProvider client={cache}>
              <BrowserRouter window={window as unknown as Window}>{page}</BrowserRouter>
            </QueryClientProvider>
          </Mode>,
        ),
      );
      return tab;
    },
  };

  const stored: Record<string, Map<string, { secret: Secret; value: string }>> = {};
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
      let value: string | undefined;
      if (init?.body) {
        const body = JSON.parse(String(init.body)) as SetOAuthSecret;
        const { name, project, description, provider, scope } = body;
        if (path === "/secrets/reveal") value = secrets.get(secretId(body))?.value;
        else {
          browser.writes.push({ machine, path, name });
          error = browser.refusal;
        }
        if (!error && path === "/secrets/set-oauth") {
          browser.sent = body;
          secrets.set(secretId(body), {
            secret: {
              name,
              project,
              description,
              created_at: 1,
              updated_at: browser.writes.length,
              oauth: { provider, scope },
            },
            value: body.access_token,
          });
        }
      } else if (path === "/secrets" && browser.offline.has(machine)) {
        error = "No answer.";
      }
      return {
        ok: !error,
        json: async () => {
          answered += 1;
          if (error) return { error };
          return {
            value,
            secrets: Array.from(secrets.values(), ({ secret }) => secret),
            projects: [{ id: "project-one", name: "One" }],
          };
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

/** Tells the page which secret such a sign-in is for. */
function nameSecret(tab: FakeNode, project = "") {
  tab.fill("name", "GMAIL_TOKEN");
  tab.fill("project", project);
}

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
    assert.deepEqual(tab.texts("secret-form-error"), ["Choose a scope."]);
    assert.deepEqual(browser.writes, [], "no token goes to every run unasked");

    await browser.step(() => tab.fill("project", ""));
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
      `Stored GMAIL_TOKEN from Google in the global scope on ${machine ?? here}.`,
    ]);
    assert.match(tab.texts("secret-row").join(), /^GMAIL_TOKEN/);

    await browser.pick("server");
    assert.deepEqual(tab.texts("secret-form"), [], "the token is gone from the page");
    assert.equal(browser.writes.length, 1);
  });

test("a link that somebody made up names no secret, and nothing is left of it after Cancel", async (context) => {
  const browser = startBrowser(context);
  const named = "secret=GMAIL_TOKEN&name=GMAIL_TOKEN&project=project-one";
  const tab = await browser.open(
    `/settings/secrets?new=1&${named}#access_token=theirs&provider=google&${named}`,
  );
  await browser.step(() => tab.save());
  assert.deepEqual(tab.texts("secret-form-error"), ["A secret name is required."]);
  await browser.step(() => tab.fill("name", "GMAIL_TOKEN"));
  await browser.step(() => tab.save());
  assert.deepEqual(tab.texts("secret-form-error"), ["Choose a scope."]);

  await browser.step(() => tab.click("Cancel"));
  assert.deepEqual(tab.texts("secret-form"), []);
  assert.equal(tab.texts("settings-secrets").length, 1, "the list is back");
  await browser.pick("studio");
  assert.deepEqual(tab.texts("secret-form"), []);
  assert.deepEqual(browser.writes, []);
});

const googleAuth = "https://www.googleapis.com/auth/";
for (const { provider = "github", scope, shown = [], leftOut } of [
  {
    // What Google answers to a request for its email address and to read and send mail.
    provider: "google",
    scope: `openid ${googleAuth}gmail.send ${googleAuth}userinfo.email ${googleAuth}gmail.readonly`,
    shown: [
      `${googleAuth}gmail.readonly`,
      `${googleAuth}gmail.send`,
      "openid",
      `${googleAuth}userinfo.email`,
    ],
  },
  { scope: "repo,read:user, repo", shown: ["repo", "read:user"] },
  { scope: "openid repo:all REPO repo", shown: ["repo"], leftOut: "3 items" },
  { scope: "Type GITHUB_TOKEN below and press Save", leftOut: "6 items" },
  { scope: "Type_GITHUB_TOKEN_below_and_press_Save", leftOut: "1 item" },
  { scope: "1.Type 2.GITHUB_TOKEN 3.below 4.and 5.press 6.Save", leftOut: "6 items" },
  { provider: "google", scope: `${googleAuth}Type_GMAIL_TOKEN_below`, leftOut: "1 item" },
  { provider: "google", scope: "https://mail.google.com/Type_GMAIL_TOKEN", leftOut: "1 item" },
])
  test(`of the access that a ${provider} link names, only known scopes are shown: ${scope}`, async (context) => {
    const browser = startBrowser(context);
    const returned = new URLSearchParams({ access_token: "at-4", provider, scope });
    const tab = await browser.open(`/settings/secrets#${returned}`);
    assert.deepEqual(tab.texts("secret-granted"), shown);
    assert.deepEqual(
      tab.texts("secret-granted-rest"),
      leftOut ? [`${leftOut} left out: ADI knows no such ${providerLabel(provider)} scope.`] : [],
    );

    await browser.step(() => nameSecret(tab));
    await browser.step(() => tab.save());
    assert.equal(browser.sent?.scope, scope, "the secret records all of it");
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
  await browser.step(() => nameSecret(tab));
  browser.refusal = "encryption failed: key unavailable";
  await browser.step(() => tab.save());
  assert.deepEqual(tab.texts("secret-form-error"), [browser.refusal]);

  browser.refusal = undefined;
  await browser.step(() => tab.save());
  assert.deepEqual(tab.texts("secret-notice"), [
    "Stored GMAIL_TOKEN from Google in the global scope on studio.",
  ]);
  assert.deepEqual(
    browser.writes.map(({ machine }) => machine),
    ["studio", "studio"],
  );
});

test("a sign-in given up after a refusal leaves no error on the list", async (context) => {
  const browser = startBrowser(context);
  const tab = await browser.open(startedElsewhere);
  await browser.step(() => nameSecret(tab));
  browser.refusal = "encryption failed: key unavailable";
  await browser.step(() => tab.save());
  await browser.step(() => tab.click("Cancel"));
  assert.equal(tab.texts("settings-secrets").length, 1, "the list is back");
  assert.deepEqual(tab.texts("secret-error"), []);
});

for (const { project, scope } of [
  { project: null, scope: "the global scope" },
  { project: "project-one", scope: "One" },
])
  test(`a sign-in started elsewhere can renew a secret in ${scope}, which keeps its description`, async (context) => {
    const browser = startBrowser(context);
    await browser.open(`${parkOAuth({ ...gmail, project, description: "Inbox" })}#${granted}`);
    const tab = await browser.open(startedElsewhere);
    const hint = `GMAIL_TOKEN already exists in ${scope}. If the sign-in is for that secret, choose its scope.`;
    await browser.step(() => tab.fill("name", "GMAIL_TOKEN"));
    assert.deepEqual(tab.texts("secret-elsewhere"), [hint]);
    await browser.step(() => tab.fill("project", project ? "" : "project-one"));
    assert.deepEqual(tab.texts("secret-elsewhere"), [hint], "another scope would add a secret");

    await browser.step(() => tab.fill("project", project ?? ""));
    assert.deepEqual(tab.texts("secret-elsewhere"), []);
    assert.match(
      tab.texts("secret-exists").join(),
      new RegExp(`^GMAIL_TOKEN already exists in ${scope}\\. Saving replaces its value\\.`),
    );
    await browser.step(() => tab.save());
    assert.equal(browser.writes.length, 2);
    assert.equal(browser.sent?.project, project);
    assert.equal(browser.sent?.description, "Inbox");
    assert.deepEqual(tab.texts("secret-notice"), [
      `Stored GMAIL_TOKEN from Google in ${scope} on this machine.`,
    ]);
    assert.equal(tab.texts("secret-row").length, 1);
  });

test("a sign-in started elsewhere can be for a secret of an archived project", async (context) => {
  const browser = startBrowser(context);
  for (const project of [null, "archived-one"])
    await browser.open(`${parkOAuth({ ...gmail, project })}#${granted}`);
  const tab = await browser.open(startedElsewhere);
  const offered = () => tab.texts("select").join();
  assert.equal(offered(), "Choose a scopeGlobal — available to every runOne");
  await browser.step(() => tab.fill("name", "GMAIL_TOKEN"));
  assert.deepEqual(tab.texts("secret-elsewhere"), [
    "GMAIL_TOKEN already exists in the global scope and archived-one. If the sign-in is for one of them, choose its scope.",
  ]);
  assert.match(offered(), /archived-one$/);
  await browser.step(() => tab.fill("project", "archived-one"));
  await browser.step(() => tab.save());
  assert.equal(browser.sent?.project, "archived-one");
});

test("a sign-in started elsewhere waits while a machine does not list its secrets", async (context) => {
  const browser = startBrowser(context, "studio");
  browser.offline.add("studio");
  const tab = await browser.open(startedElsewhere);
  const waits = /The sign-in waits here until the secrets on studio have loaded\./;
  assert.match(tab.textContent, /Which secret is this Google sign-in for\?/);
  assert.match(tab.textContent, waits);
  assert.match(tab.textContent, /Couldn’t load the secrets on studio\.No answer\./);

  await browser.pick();
  assert.equal(tab.texts("secret-form").length, 1, "it can be for another machine");
  await browser.pick("studio");
  assert.match(tab.textContent, waits);

  browser.offline.clear();
  await browser.step(() => tab.click("Try again"));
  assert.doesNotMatch(tab.textContent, waits);
  await browser.step(() => nameSecret(tab));
  await browser.step(() => tab.save());
  assert.deepEqual(
    browser.writes.map(({ machine }) => machine),
    ["studio"],
  );
});

test("a sign-in can be given up on a machine that does not list its secrets", async (context) => {
  const browser = startBrowser(context);
  browser.offline.add(here);
  const tab = await browser.open(startedElsewhere);
  await browser.step(() => tab.click("Cancel"));
  assert.equal(tab.texts("settings-secrets").length, 1, "the list is back, with its own problem");
  await browser.pick("studio");
  assert.deepEqual(tab.texts("secret-form"), []);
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
    await browser.step(() => nameSecret(tab));
    Date.now = () => opened + minutes * 60_000;
    await browser.step(() => tab.save());
    assert.equal(browser.sent?.expires_in, left);
  }
});

// Only the ADI app itself reveals values, so this takes a run with `VITE_APP_API_BASE=/api`.
const primaryTest = IS_PRIMARY_APP ? test : test.skip;

primaryTest("a secret that a sign-in renewed no longer shows its old value", async (context) => {
  const browser = startBrowser(context);
  await browser.open(`${parkOAuth(gmail)}#${granted}`);
  const tab = await browser.open(startedElsewhere.replace("at-1", "at-9"));
  await browser.step(() => nameSecret(tab));
  await browser.step(() => tab.click("Open it"));
  await browser.step(() => tab.click("Reveal"));
  assert.deepEqual(tab.texts("secret-value"), ["at-1"]);

  await browser.step(() => tab.click("All secrets"));
  await browser.step(() => nameSecret(tab));
  await browser.step(() => tab.save());
  assert.equal(browser.sent?.access_token, "at-9");
  assert.equal(tab.texts("secret-row").length, 1);
  assert.deepEqual(tab.texts("secret-value"), []);
});

test("the form that starts a sign-in says what to enter where it returns without a record", async (context) => {
  const browser = startBrowser(context);
  const tab = await browser.open("/settings/secrets?new=1&project=project-one");
  await browser.step(() => tab.click("OAuth sign-in"));
  await browser.step(() => {
    tab.fill("provider", "github");
    tab.fill("name", "GITHUB_TOKEN");
  });
  await browser.step(() => tab.save());
  assert.match(
    tab.texts("secret-oauth-opened").join(),
    /asks which secret it is for: GITHUB_TOKEN in One\.$/,
  );
});

test("a secret signed in for again says what to enter where that returns without a record, until it is stored", async (context) => {
  const browser = startBrowser(context);
  await browser.open(`${parkOAuth({ ...gmail, project: "project-one" })}#${granted}`);
  const tab = await browser.open("/settings/secrets?secret=GMAIL_TOKEN&project=project-one");
  assert.deepEqual(tab.texts("secret-oauth-opened"), []);
  await browser.step(() => tab.click("Re-authorize"));
  await browser.refetch();
  assert.match(
    tab.texts("secret-oauth-opened").join(),
    /that tab returns here with GMAIL_TOKEN stored again\. .* asks which secret it is for: GMAIL_TOKEN in One\.$/,
  );

  const returned = await browser.open(startedElsewhere);
  await browser.step(() => nameSecret(returned, "project-one"));
  await browser.step(() => returned.save());
  await browser.refetch();
  assert.match(tab.texts("secret-facts").join(), /^Injected as\$GMAIL_TOKEN/);
  assert.deepEqual(tab.texts("secret-oauth-opened"), []);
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
