/// <reference types="node" />
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

import { act } from "react";
import { createRoot } from "react-dom/client";
import {
  createPath,
  MemoryRouter,
  useLocation,
  useNavigate,
  type NavigateFunction,
} from "react-router-dom";

import { useDropLinkedMachine, useLinkedMachine } from "./linked-machine";
import { createMachineChoice } from "./machine-choice";

/** Follows a link from a chat to a page that draws nothing and has a machine choice of its own. */
async function openPage(context: TestContext, link: string) {
  const choice = createMachineChoice("page-source");
  const page = {} as {
    source: string | undefined;
    address: string;
    navigate: NavigateFunction;
    dropLinkedMachine: () => void;
  };
  const globals: Record<string, unknown> = {
    IS_REACT_ACT_ENVIRONMENT: true,
    window: { HTMLIFrameElement: class {} },
  };
  const originals = Object.keys(globals).map(
    (name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const,
  );
  Object.assign(globalThis, globals);

  function Page() {
    page.source = useLinkedMachine(choice.use);
    page.address = createPath(useLocation());
    page.navigate = useNavigate();
    page.dropLinkedMachine = useDropLinkedMachine();
    return null;
  }
  const root = createRoot({
    nodeType: 1,
    tagName: "DIV",
    addEventListener() {},
    ownerDocument: { nodeType: 9, addEventListener() {} },
  } as unknown as Element);
  context.after(async () => {
    await act(async () => root.unmount());
    for (const [name, original] of originals) {
      if (original) Object.defineProperty(globalThis, name, original);
      else Reflect.deleteProperty(globalThis, name);
    }
  });
  await act(async () =>
    root.render(
      <MemoryRouter initialEntries={["/chats/run-1", link]}>
        <Page />
      </MemoryRouter>,
    ),
  );
  return { choice, page };
}

test("a machine picked on a page opened from a link replaces the link's", async (context) => {
  const { choice, page } = await openPage(context, "/files?path=notes.md&node=studio#L3");
  assert.equal(page.source, "studio");
  assert.equal(choice.read(), "studio");

  // The page renders the pick before the router gives it the new address.
  await act(async () => choice.set("server"));
  assert.equal(choice.read(), "server");

  await act(async () => page.dropLinkedMachine());
  assert.equal(page.address, "/files?path=notes.md#L3");
  assert.equal(page.source, "server");

  // Going back leads to the chat, not to the link's machine again.
  await act(async () => page.navigate(-1));
  assert.equal(page.address, "/chats/run-1");
});

test("a link's machine stays the page's choice until a pick or another link", async (context) => {
  const { choice, page } = await openPage(context, "/tasks/T-1?node=studio");
  await act(async () => page.navigate("/tasks"));
  assert.equal(page.source, "studio");

  await act(async () => choice.set("server"));
  assert.equal(page.source, "server");

  await act(async () => page.navigate("/tasks/T-2?node=studio"));
  assert.equal(page.source, "studio");
  assert.equal(choice.read(), "studio");
});
