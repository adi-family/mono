/// <reference types="node" />
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

import { QueryClient, QueryClientProvider, useQuery } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";

import {
  emptyAgentDraft,
  loadMcpServers,
  mcpServersKey,
  type McpOAuthStarted,
  type McpOAuthStatusDto,
} from "../../../lib/agents";
import { ToolsMcpSection } from "./ToolsMcpSection";

const minute = 60_000;
/** Longer than it takes the page to ask the machine once more. */
const aMoment = 3000;
const startedAs = (state: string): McpOAuthStarted => ({
  authorize_url: `https://provider.example/authorize?state=${state}`,
  redirect_uri: "http://127.0.0.1:50123/callback",
});
const linkTo = (state: string) => ({
  text: "Open the sign-in page",
  href: startedAs(state).authorize_url,
  target: "_blank",
  rel: "noopener noreferrer",
});
const unfinished = (server: string) =>
  `${server}: The sign-in was not finished within 5 minutes. Start it again.`;

type Listener = (event: object) => void;

/** As much of a DOM node as React draws the section with and a test reads and clicks. */
class FakeNode {
  nodeType = 1;
  namespaceURI = "http://www.w3.org/1999/xhtml";
  style = {};
  attributes: Record<string, string> = {};
  parentNode?: FakeNode;
  childNodes: FakeNode[] = [];
  clickListeners: Listener[] = [];
  constructor(
    readonly ownerDocument: object,
    readonly tagName: string,
    public nodeValue = "",
  ) {}
  addEventListener(type: string, listener: Listener) {
    if (type === "click") this.clickListeners.push(listener);
  }
  setAttribute(name: string, value: unknown) {
    this.attributes[name] = String(value);
  }
  removeAttribute(name: string) {
    delete this.attributes[name];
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
  all(tagName: string): FakeNode[] {
    return this.childNodes.flatMap((child) => [
      ...(child.tagName === tagName ? [child] : []),
      ...child.all(tagName),
    ]);
  }
  /** Answers whether the page kept the browser from doing its own part about the click. */
  click(): boolean {
    let prevented = false;
    const event = {
      type: "click",
      target: this,
      preventDefault: () => void (prevented = true),
      stopPropagation() {},
    };
    for (let node: FakeNode | undefined = this; node; node = node.parentNode)
      for (const listener of node.clickListeners) listener(event);
    return prevented;
  }
}

/** Whose settings are open: a new agent has no name yet, and this machine none either. */
type Shown = { agent?: string; source?: string };

/** The section, drawn as the agent editor draws it. */
function Editor({ agent, source }: Shown) {
  const servers = useQuery({
    queryKey: mcpServersKey(source, agent),
    queryFn: loadMcpServers(source, agent),
  });
  return (
    <ToolsMcpSection
      source={source}
      savedAgentName={agent}
      draft={emptyAgentDraft()}
      activeToolsCount={0}
      toolItems={[]}
      mcpServers={servers.data?.servers ?? []}
      onRefetchMcp={() => servers.refetch()}
      onUpdate={() => {}}
      onSetArg={() => {}}
    />
  );
}

/**
 * Opens the settings of the agent `scout` on a machine with the tool servers Linear and Notion, in a
 * browser that answers `window.open` with `tab` and whose clock moves only with `pass`.
 */
async function openSettings(context: TestContext, tab: object | null = null) {
  const timers = new Map<number, { run: () => void; due: number }>();
  let now = 0;
  let lastTimer = 0;
  const stopTimer = (timer: number) => timers.delete(timer);
  const heard = () => new Promise((resolve) => setImmediate(resolve));
  const unanswered: ((body: object) => void)[] = [];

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
      clearTimeout: stopTimer,
      open(...asked: string[]) {
        settings.opened.push(asked);
        return tab;
      },
    },
    setTimeout(run: () => void, ms = 0) {
      timers.set((lastTimer += 1), { run, due: now + ms });
      return lastTimer;
    },
    clearTimeout: stopTimer,
    fetch: async (url: string, init?: RequestInit) => {
      let body: object;
      if (/\/mcp\/oauth\/(start|disconnect)$/.test(url)) {
        settings.asked.push(JSON.parse(String(init?.body)));
        body = await new Promise<object>((resolve) => unanswered.push(resolve));
      } else {
        assert.match(url, /\/mcp(\?agent=\w+)?$/);
        settings.lists.push(url);
        body = settings.failure ?? {
          servers: ["Linear", "Notion"].map((name) => ({
            id: name.toLowerCase(),
            name,
            transport: { kind: "http", url: "https://tools.example/mcp" },
            oauth: settings.signedIn[name],
          })),
        };
      }
      return { ok: !("error" in body), json: async () => body };
    },
  };
  const originals = Object.keys(globals).map(
    (name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const,
  );
  Object.assign(globalThis, globals);
  const { now: realNow } = Date;
  Date.now = () => now;

  const page = new FakeNode(document, "div");
  const root = createRoot(page as unknown as Element);
  const cache = new QueryClient();
  context.after(async () => {
    await act(async () => root.unmount());
    Date.now = realNow;
    for (const [name, original] of originals) {
      if (original) Object.defineProperty(globalThis, name, original);
      else Reflect.deleteProperty(globalThis, name);
    }
  });

  const card = (server: string) => {
    const found = page.all("label").find(({ textContent }) => textContent.startsWith(server));
    assert.ok(found, `the settings show ${server}`);
    return found;
  };
  const buttons = (server: string) =>
    card(server)
      .all("button")
      .map(({ textContent, attributes }) =>
        "disabled" in attributes ? `${textContent} (disabled)` : textContent,
      );
  const settings = {
    /** How the machine lists each server's sign-in for the agent on screen. */
    signedIn: {} as Record<string, Pick<McpOAuthStatusDto, "connected" | "source"> | undefined>,
    /** What the machine answers instead of its servers. */
    failure: undefined as { error: string } | undefined,
    /** What the machine was asked to start or to drop a sign-in for, in order. */
    asked: [] as object[],
    /** The lists of servers that machines were asked for, in order. */
    lists: [] as string[],
    /** What the page had the browser open, in order. */
    opened: [] as string[][],
    links: (server: string) =>
      card(server)
        .all("a")
        .map(({ textContent, attributes: { href, target, rel } }) => ({
          text: textContent,
          href,
          target,
          rel,
        })),
    text: () => page.textContent,
    /** What the settings say went wrong. */
    alerts: () =>
      page
        .all("p")
        .filter(({ attributes }) => attributes.role === "alert")
        .map(({ textContent }) => textContent),
    buttons,
    /** Clicks what says `label`. Answers whether the page left nothing for the browser to do. */
    async click(server: string, label: string) {
      const found = ["button", "a", "span"]
        .flatMap((tag) => card(server).all(tag))
        .find(({ textContent }) => textContent === label);
      assert.ok(found, `${server} says ${label}, not only ${card(server).textContent}`);
      let prevented = false;
      await act(async () => void (prevented = found.click()));
      return prevented;
    },
    /** Has the machine answer the oldest of those requests that waits. */
    answer: (body: McpOAuthStarted | { error: string }) =>
      act(async () => {
        unanswered.shift()!(body);
        await heard();
      }),
    /** Moves the clock on, and lets what comes due by then run its course. */
    async pass(ms: number) {
      const end = now + ms;
      for (;;) {
        const [next] = [...timers]
          .filter(([, { due }]) => due <= end)
          .sort(([, a], [, b]) => a.due - b.due);
        if (!next) break;
        const [timer, { run, due }] = next;
        timers.delete(timer);
        now = due;
        await act(async () => {
          run();
          await heard();
        });
      }
      now = end;
    },
    /** Goes to the settings of an agent, or away from them. */
    async show(shown?: Shown) {
      await act(async () => {
        root.render(
          <QueryClientProvider client={cache}>
            {shown && <Editor {...shown} />}
          </QueryClientProvider>,
        );
        await heard();
      });
      await settings.pass(0);
    },
    /** Whether the page asks about a sign-in within a minute. */
    async asks() {
      const { length } = settings.lists;
      await settings.pass(minute);
      return settings.lists.length > length;
    },
  };

  await settings.show({ agent: "scout" });
  return settings;
}

for (const { answers, tab } of [
  { answers: "null", tab: null },
  { answers: "a window", tab: {} },
])
  test(`the settings lead to a sign-in the browser answered with ${answers}`, async (context) => {
    const settings = await openSettings(context, tab);
    assert.deepEqual(settings.buttons("Linear"), ["Apps", "Sign in (agent)", "Global"]);
    await settings.click("Linear", "Sign in (agent)");
    assert.deepEqual(settings.asked, [{ id: "linear", agent: "scout" }]);

    await settings.answer(startedAs("s-1"));
    assert.deepEqual(settings.opened, [[startedAs("s-1").authorize_url, "_blank", "noopener"]]);
    assert.deepEqual(settings.links("Linear"), [linkTo("s-1")]);
    assert.match(settings.text(), /If no page opened, your browser blocked it/);
    assert.deepEqual(settings.buttons("Linear"), ["Apps", "Start again", "Cancel"]);
    assert.deepEqual(settings.links("Notion"), []);
  });

test("the settings ask about a sign-in until it is there", async (context) => {
  const settings = await openSettings(context);
  await settings.click("Linear", "Global");
  await settings.answer(startedAs("s-1"));
  assert.deepEqual(settings.asked, [{ id: "linear" }]);
  await settings.pass(4 * minute);
  assert.deepEqual(settings.links("Linear"), [linkTo("s-1")]);

  settings.signedIn.Linear = { connected: true, source: "global" };
  await settings.pass(aMoment);
  assert.match(settings.text(), /LinearConnected \(global\)/);
  assert.deepEqual(settings.links("Linear"), []);
  assert.equal(await settings.asks(), false);
});

test("an agent's own sign-in is waited for although every agent has one", async (context) => {
  const settings = await openSettings(context);
  settings.signedIn.Linear = { connected: true, source: "global" };
  await settings.click("Notion", "Global");
  await settings.answer(startedAs("s-1"));
  await settings.pass(aMoment);
  await settings.click("Linear", "Override");
  await settings.answer(startedAs("s-2"));
  await settings.pass(aMoment);
  assert.deepEqual(settings.links("Linear"), [linkTo("s-2")]);
  assert.deepEqual(settings.links("Notion"), [linkTo("s-1")], "each server has its own");

  settings.signedIn.Linear = { connected: true, source: "agent" };
  await settings.pass(aMoment);
  assert.match(settings.text(), /LinearConnected \(agent\)/);
  assert.deepEqual(settings.links("Linear"), []);
  assert.deepEqual(settings.links("Notion"), [linkTo("s-1")]);
});

test("a sign-in can be started again, and given up", async (context) => {
  const settings = await openSettings(context);
  await settings.click("Linear", "Global");
  await settings.answer(startedAs("s-1"));
  await settings.click("Linear", "Start again");
  assert.deepEqual(settings.asked, [{ id: "linear" }, { id: "linear" }]);
  assert.deepEqual(settings.links("Linear"), []);
  await settings.answer(startedAs("s-2"));
  assert.equal(settings.opened.length, 2);
  assert.deepEqual(settings.links("Linear"), [linkTo("s-2")]);

  await settings.click("Linear", "Cancel");
  assert.deepEqual(settings.links("Linear"), []);
  assert.deepEqual(settings.buttons("Linear"), ["Apps", "Sign in (agent)", "Global"]);
  assert.equal(await settings.asks(), false);
  await settings.pass(5 * minute);
  assert.doesNotMatch(settings.text(), /not finished/);
});

test("a click on a sign-in that is waited for does not attach its server", async (context) => {
  const settings = await openSettings(context);
  await settings.click("Linear", "Global");
  await settings.answer(startedAs("s-1"));
  // The card is the label of the server's checkbox, so a browser passes a click in it on to that. It
  // makes an exception for buttons, but not for one that is gone when it looks.
  const says =
    "Waiting for sign-in… If no page opened, your browser blocked it: open it from here.";
  for (const label of [says, "Start again"])
    assert.equal(await settings.click("Linear", label), true, label);
  await settings.answer(startedAs("s-2"));
  assert.equal(await settings.click("Linear", "Open the sign-in page"), false, "the link opens");
  assert.equal(await settings.click("Linear", "Cancel"), true);
});

test("the settings lead to a sign-in only as long as the machine waits for it", async (context) => {
  const settings = await openSettings(context);
  await settings.click("Linear", "Sign in (agent)");
  await settings.answer(startedAs("s-1"));
  await settings.pass(5 * minute + aMoment);
  assert.deepEqual(settings.links("Linear"), []);
  assert.deepEqual(settings.alerts(), [unfinished("Linear")]);

  await settings.click("Linear", "Sign in (agent)");
  assert.deepEqual(settings.alerts(), []);
  await settings.answer(startedAs("s-2"));
  assert.deepEqual(settings.links("Linear"), [linkTo("s-2")]);
});

test("the sign-in of an agent is waited for only with that agent", async (context) => {
  const settings = await openSettings(context);
  await settings.click("Linear", "Sign in (agent)");
  await settings.answer(startedAs("s-1"));
  await settings.click("Notion", "Sign in (agent)");
  await settings.show({ agent: "solver" });
  await settings.answer(startedAs("s-2"));
  for (const elsewhere of [{ agent: "solver" }, { agent: "scout", source: "studio" }]) {
    await settings.show(elsewhere);
    for (const server of ["Linear", "Notion"]) assert.deepEqual(settings.links(server), []);
    assert.equal(await settings.asks(), false);
  }

  await settings.show({ agent: "scout" });
  assert.deepEqual(settings.links("Linear"), [linkTo("s-1")]);
  assert.deepEqual(settings.links("Notion"), [linkTo("s-2")]);
  assert.equal(await settings.asks(), true);
  await settings.show();
  assert.equal(await settings.asks(), false, "the settings were left");
});

test("sign-ins that were not finished are reported only with their agent", async (context) => {
  const settings = await openSettings(context);
  for (const server of ["Linear", "Notion"]) {
    await settings.click(server, "Sign in (agent)");
    await settings.answer(startedAs(server));
  }
  await settings.pass(5 * minute + aMoment);
  const both = [unfinished("Linear"), unfinished("Notion")];
  assert.deepEqual(settings.alerts(), both);
  for (const elsewhere of [{ agent: "scout", source: "studio" }, { agent: "solver" }]) {
    await settings.show(elsewhere);
    assert.deepEqual(settings.alerts(), []);
  }

  await settings.click("Linear", "Sign in (agent)");
  await settings.show({ agent: "scout" });
  assert.deepEqual(settings.alerts(), both, "the other agent's sign-in settles nothing here");
  await settings.click("Linear", "Global");
  assert.deepEqual(settings.alerts(), [unfinished("Notion")]);
});

for (const { action, signedIn } of [
  { action: "Sign in (agent)", signedIn: undefined },
  { action: "Clear override", signedIn: { connected: true, source: "agent" } as const },
])
  test(`"${action}" that fails after the person has gone on is reported only with its agent`, async (context) => {
    const settings = await openSettings(context);
    settings.signedIn.Linear = signedIn;
    await settings.show({ agent: "solver" });
    await settings.click("Linear", action);

    settings.signedIn.Linear = undefined;
    await settings.show({ agent: "scout" });
    assert.deepEqual(settings.buttons("Linear"), ["Apps", "Sign in (agent)", "Global"]);
    await settings.answer({ error: "the node is restarting" });
    assert.deepEqual(settings.alerts(), []);

    settings.signedIn.Linear = signedIn;
    await settings.show({ agent: "solver" });
    assert.deepEqual(settings.asked, [{ id: "linear", agent: "solver" }]);
    assert.deepEqual(settings.alerts(), ["Linear: the node is restarting"]);
  });

test("a sign-in for every agent is waited for with each that has none of its own", async (context) => {
  const settings = await openSettings(context);
  await settings.show({});
  await settings.click("Linear", "Global");
  await settings.answer(startedAs("s-1"));
  await settings.show({ agent: "scout" });
  assert.deepEqual(settings.links("Linear"), [linkTo("s-1")], "the agent was created meanwhile");
  assert.equal(await settings.asks(), true);

  settings.signedIn.Linear = { connected: true, source: "agent" };
  await settings.show({ agent: "solver" });
  assert.deepEqual(settings.links("Linear"), []);
  assert.equal(await settings.asks(), false);

  settings.signedIn.Linear = undefined;
  await settings.show({ agent: "scout" });
  await settings.pass(5 * minute);
  assert.deepEqual(settings.alerts(), [unfinished("Linear")]);
  await settings.show({ agent: "reviewer" });
  assert.deepEqual(settings.alerts(), [unfinished("Linear")]);
  settings.signedIn.Linear = { connected: true, source: "agent" };
  await settings.show({ agent: "solver" });
  assert.deepEqual(settings.alerts(), [], "nothing to start again there");
});

test("a machine that gives no answer for a while does not end the wait", async (context) => {
  const settings = await openSettings(context);
  await settings.click("Linear", "Sign in (agent)");
  await settings.answer(startedAs("s-1"));
  settings.failure = { error: "the node is restarting" };
  await settings.pass(minute);
  assert.deepEqual(settings.links("Linear"), [linkTo("s-1")]);

  settings.failure = undefined;
  settings.signedIn.Linear = { connected: true, source: "agent" };
  await settings.pass(minute);
  assert.match(settings.text(), /LinearConnected \(agent\)/);
  assert.deepEqual(settings.links("Linear"), []);
});

test("a sign-in the machine could not start can be tried again", async (context) => {
  const settings = await openSettings(context);
  await settings.click("Linear", "Sign in (agent)");
  assert.deepEqual(settings.buttons("Linear"), [
    "Apps",
    "Starting… (disabled)",
    "Starting… (disabled)",
  ]);
  await settings.answer({ error: "could not discover the authorization server" });
  assert.deepEqual(settings.alerts(), ["Linear: could not discover the authorization server"]);
  assert.deepEqual([settings.opened, settings.links("Linear")], [[], []]);

  await settings.click("Linear", "Sign in (agent)");
  assert.deepEqual(settings.alerts(), []);
  await settings.answer(startedAs("s-1"));
  assert.deepEqual(settings.links("Linear"), [linkTo("s-1")]);
});
