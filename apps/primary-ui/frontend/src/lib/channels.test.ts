/// <reference types="node" />
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  CHANNEL_PROVIDERS,
  allowlistLabel,
  buildAllowlist,
  channelAgentsKey,
  channelStatusKey,
  channelsKey,
  connectionStatus,
  connectionsForProvider,
  disconnectConfirmMessage,
  parseSenderIds,
  targetLabel,
  type ChannelConnectionDto,
} from "./channels";

const sampleConnection: ChannelConnectionDto = {
  id: "conn-1",
  provider: "telegram",
  routing_key: "tg:12345",
  target: { kind: "agent", agent: "adi-agent" },
  allowlist: { kind: "owner_only" },
  paused: false,
  linked: true,
  created_at: 1,
  updated_at: 2,
};

test("channel query keys are stable and every provider has a non-empty id and label", () => {
  assert.deepEqual(channelsKey(), ["settings-channels"]);
  assert.deepEqual(channelStatusKey(), ["settings-channels-status"]);
  assert.deepEqual(channelAgentsKey(), ["settings-channels-agents"]);
  assert.ok(CHANNEL_PROVIDERS.length >= 2);
  for (const provider of CHANNEL_PROVIDERS) {
    assert.ok(provider.id.length > 0);
    assert.ok(provider.label.length > 0);
  }
});

test("targetLabel formats agent, trigger, and app_route targets", () => {
  assert.equal(targetLabel({ kind: "agent", agent: "adi-agent" }), "adi-agent");
  assert.equal(targetLabel({ kind: "trigger", trigger: "t1" }), "trigger:t1");
  assert.equal(
    targetLabel({ kind: "app_route", app: "crm", route: "/webhook" }),
    "app:crm//webhook",
  );
});

test("allowlistLabel and buildAllowlist handle owner_only, open, and sender lists", () => {
  assert.equal(allowlistLabel({ kind: "owner_only" }), "only me");
  assert.equal(allowlistLabel({ kind: "open" }), "anyone in this chat");
  assert.equal(allowlistLabel({ kind: "list", sender_ids: ["alice", "bob"] }), "list: alice, bob");

  assert.deepEqual(parseSenderIds(" alice, , bob ,  carol "), ["alice", "bob", "carol"]);
  assert.deepEqual(buildAllowlist("owner_only", "ignored"), { kind: "owner_only" });
  assert.deepEqual(buildAllowlist("open", "ignored"), { kind: "open" });
  assert.deepEqual(buildAllowlist("list", "u1, u2 "), {
    kind: "list",
    sender_ids: ["u1", "u2"],
  });
});

test("connectionStatus distinguishes pending link, paused, and live connections", () => {
  assert.deepEqual(connectionStatus({ linked: false, paused: false }), {
    tone: "pending",
    label: "Pending link",
  });
  assert.deepEqual(connectionStatus({ linked: false, paused: true }), {
    tone: "pending",
    label: "Pending link",
  });
  assert.deepEqual(connectionStatus({ linked: true, paused: true }), {
    tone: "paused",
    label: "Paused",
  });
  assert.deepEqual(connectionStatus({ linked: true, paused: false }), {
    tone: "live",
    label: "Live",
  });
});

test("connectionsForProvider filters by provider and disconnectConfirmMessage names routing_key when set", () => {
  const list: ChannelConnectionDto[] = [
    sampleConnection,
    { ...sampleConnection, id: "conn-2", provider: "slack", routing_key: "" },
  ];
  assert.deepEqual(
    connectionsForProvider(list, "telegram").map((c) => c.id),
    ["conn-1"],
  );
  assert.deepEqual(
    connectionsForProvider(list, "slack").map((c) => c.id),
    ["conn-2"],
  );
  assert.match(disconnectConfirmMessage(list[0]), /Disconnect tg:12345\?/);
  assert.match(disconnectConfirmMessage(list[1]), /Disconnect this connection\?/);
});
