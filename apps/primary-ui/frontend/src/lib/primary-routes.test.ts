/// <reference types="node" />
import { test } from "node:test";
import assert from "node:assert/strict";

import { legacyChatDestination, legacyInterfaceDestination } from "./primary-routes";

test("local chat bookmarks redirect to /chats/<runId> with encoded run identity", () => {
  const href = legacyChatDestination("/chat/reviewer%20%26%20writer/run%2Fone%3Fx%3Dy");
  assert.equal(href, "/chats/run%2Fone%3Fx%3Dy");
  const url = new URL(href!, "http://app.adi");
  assert.equal(url.pathname, "/chats/run%2Fone%3Fx%3Dy");
  assert.equal(url.searchParams.has("agent"), false);
  assert.equal(url.searchParams.has("run"), false);
  assert.equal(url.searchParams.has("node"), false);
});

test("remote bookmarks keep their paired machine and never become local chats", () => {
  const href = legacyChatDestination("/chat/@studio/designer/run-one/");
  const url = new URL(href!, "http://app.adi");
  assert.equal(url.pathname, "/chats/run-one");
  assert.equal(url.searchParams.get("node"), "studio");
  assert.equal(url.searchParams.has("agent"), false);
  assert.equal(url.searchParams.has("run"), false);
});

test("legacy /interface URLs redirect to canonical /chats and /chats/<runId> routes", () => {
  assert.deepEqual(
    legacyInterfaceDestination("?agent=bugbounty-adi-agent&run=1797479361420-0001"),
    {
      to: "/chats/1797479361420-0001",
      state: { agent: "bugbounty-adi-agent" },
    },
  );
  assert.deepEqual(legacyInterfaceDestination("?agent=designer&run=run-one&node=studio"), {
    to: "/chats/run-one?node=studio",
    state: { agent: "designer" },
  });
  assert.deepEqual(legacyInterfaceDestination("?agent=designer"), {
    to: "/chats?agent=designer",
  });
  assert.deepEqual(legacyInterfaceDestination(""), {
    to: "/chats",
  });
});

test("agent-only bookmarks retain their agent and machine without selecting a run", () => {
  for (const [path, node] of [
    ["/chat/reviewer%20%26%20writer", null],
    ["/chat/@studio/reviewer%20%26%20writer/", "studio"],
  ] as const) {
    const params = new URL(legacyChatDestination(path)!, "http://app.adi").searchParams;
    assert.equal(params.get("agent"), "reviewer & writer");
    assert.equal(params.get("node"), node);
    assert.equal(params.has("run"), true);
    assert.equal(params.get("run"), "");
  }
});

test("unselected chat bookmarks retain their machine without auto-resuming history", () => {
  for (const [path, node] of [
    ["/chat", null],
    ["/chat/", null],
    ["/chat/@studio", "studio"],
    ["/chat/@studio/", "studio"],
  ] as const) {
    const params = new URL(legacyChatDestination(path)!, "http://app.adi").searchParams;
    assert.equal(params.has("agent"), false);
    assert.equal(params.get("node"), node);
    assert.equal(params.has("run"), true);
    assert.equal(params.get("run"), "");
  }
});

test("malformed and unrelated bookmarks cannot launch or select a different chat", () => {
  for (const path of [
    "/extended/settings",
    "/chatty",
    "/chat/a//b",
    "/chat/@",
    "/chat/@../a/b",
    "/chat/@Studio/a/b",
    "/chat/%E0%A4%A/b",
    "/chat/@studio/a/b/extra",
    "/chat/a/b/extra",
  ]) {
    assert.equal(legacyChatDestination(path), null, path);
  }
});
