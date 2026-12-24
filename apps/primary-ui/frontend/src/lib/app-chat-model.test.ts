/// <reference types="node" />
import { test } from "node:test";
import assert from "node:assert/strict";
import { QueryClient, QueryObserver, type QueryState } from "@tanstack/react-query";
import type { Agent, AgentPeek, AgentTurn, Conversation, ConversationIndex } from "./app-chat";
import { AppChatError } from "./app-chat/types";
import {
  buildSourceRows,
  chooseAgentName,
  clearOverlayField,
  confirmsReply,
  customChatFailure,
  indexRows,
  latestTurnSeq,
  machineReport,
  mergeAgentsInfo,
  newChatHref,
  patchAnswers,
  patchIndex,
  preferredAgentName,
  previewText,
  rememberRows,
  resolveActiveSource,
  selectionKeyOf,
  type MachineReport,
  type SourceRowsInput,
} from "./app-chat-model";
import { chatQueryKeys } from "./app-chat-queries";
import { conversationKey } from "./app-chat-sources";

const agent = (name: string, extra: Partial<Agent> = {}): Agent => ({
  name,
  running: false,
  ...extra,
});
const row = (runId: string, extra: Partial<Conversation> = {}): Conversation => ({
  agent: "designer",
  runId,
  title: runId,
  message: "",
  running: false,
  lastActivity: 1,
  answerable: true,
  interactive: true,
  launchedBy: "human",
  askingUser: null,
  ...extra,
});
const index = (
  conversations: Conversation[],
  extra: Partial<ConversationIndex> = {},
): ConversationIndex => ({
  conversations,
  total: conversations.length,
  askingUser: null,
  groups: [],
  ...extra,
});
const turn = (extra: Partial<AgentTurn>) =>
  ({
    role: "user",
    text: "",
    seq: 0,
    at: 0,
    pending: false,
    queued: false,
    images: [],
    ...extra,
  }) as AgentTurn;
const peek = (turns: AgentTurn[], extra: Partial<AgentPeek> = {}) =>
  ({
    turns,
    awaits: [],
    running: false,
    answerable: true,
    interactive: true,
    ...extra,
  }) as AgentPeek;
const catalogKey = chatQueryKeys.agents("studio");
/** A machine's cached catalog after its latest poll failed; `agents` is what earlier ones read. */
const failingCatalog = async (agents?: Agent[]) => {
  const client = new QueryClient();
  if (agents) client.setQueryData(catalogKey, agents);
  await client
    .fetchQuery({ queryKey: catalogKey, queryFn: () => Promise.reject(new Error("refused")) })
    .catch(() => undefined);
  assert.equal(client.getQueryState(catalogKey)?.status, "error");
  return client;
};
const rows = (extra: Partial<SourceRowsInput>) =>
  buildSourceRows({
    agents: [],
    overlays: {},
    filter: "all",
    group: "machine",
    active: null,
    remembered: new Map(),
    ...extra,
  });

test("agent preference skips agents that cannot launch, then favors starred and the fallback agent", () => {
  assert.equal(preferredAgentName([agent("zed"), agent("adi-agent"), agent("alpha")]), "adi-agent");
  assert.equal(preferredAgentName([agent("adi-agent"), agent("zed", { starred: true })]), "zed");
  assert.equal(
    preferredAgentName([
      agent("off", { runnable: false }),
      agent("mute", { caps: { answerable: false } }),
    ]),
    undefined,
  );
});

test("preference ordering leaves the caller's agent list untouched", () => {
  const agents = [agent("zed"), agent("alpha")];
  preferredAgentName(agents);
  assert.deepEqual(
    agents.map((item) => item.name),
    ["zed", "alpha"],
  );
});

test("a desired agent is honored only when it can launch", () => {
  const agents = [agent("alpha"), agent("off", { runnable: false })];
  assert.equal(chooseAgentName(agents, "off"), "alpha");
  assert.equal(chooseAgentName(agents, "alpha"), "alpha");
  assert.equal(chooseAgentName([], "alpha"), "");
});

test("the active source follows the route, then the last launch, then the first selection", () => {
  const sources = { local: true, nodes: ["studio"] };
  const resolve = (query: string, last?: { agent: string; source?: string }) =>
    resolveActiveSource(new URLSearchParams(query), sources, last);
  assert.equal(resolve("node=studio"), "studio");
  assert.equal(resolve("node="), undefined);
  assert.equal(resolve("agent=a", { agent: "a", source: "studio" }), undefined);
  assert.equal(
    resolveActiveSource(new URLSearchParams(""), sources, { agent: "a", source: "studio" }, true),
    undefined,
  );
  assert.equal(resolve("", { agent: "a", source: "studio" }), "studio");
  assert.equal(resolve("", { agent: "a", source: "gone" }), undefined);
});

test("new chat links carry the node only for a paired machine", () => {
  assert.equal(newChatHref("a b"), "/chats?agent=a+b");
  assert.equal(newChatHref("a", "studio"), "/chats?agent=a&node=studio");
  assert.equal(
    newChatHref("", "hetzner-nosh", "[[adi:task:T-1@hetzner-nosh|Fix]] "),
    "/chats?agent=&node=hetzner-nosh&draft=%5B%5Badi%3Atask%3AT-1%40hetzner-nosh%7CFix%5D%5D+",
  );
});

test("previews collapse whitespace and stop at a title's length", () => {
  assert.equal(previewText("  one\n\ttwo  "), "one two");
  assert.equal(previewText("x".repeat(200))?.length, 120);
  assert.equal(previewText(undefined), undefined);
});

test("a new chat's selection key is distinct per agent and machine", () => {
  assert.notEqual(selectionKeyOf(null, "a"), selectionKeyOf(null, "a", "studio"));
  assert.notEqual(selectionKeyOf(null, "a"), selectionKeyOf(null, "b"));
  const active = { agent: "a", runId: "r" };
  assert.equal(selectionKeyOf(active, "ignored"), conversationKey(active));
});

test("a failed send counts as delivered only for a matching newer user turn", () => {
  const images = [{ id: "file" }] as AgentTurn["images"];
  const stored = peek([turn({ seq: 4, text: " hello ", images })]);
  assert.equal(confirmsReply(stored, 3, "hello", ["file"]), true);
  assert.equal(confirmsReply(stored, 4, "hello", ["file"]), false);
  assert.equal(confirmsReply(stored, 3, "other", ["file"]), false);
  assert.equal(confirmsReply(stored, 3, "hello", []), false);
  assert.equal(
    confirmsReply(peek([turn({ role: "assistant", seq: 4, text: "hello", images })]), 3, "hello", [
      "file",
    ]),
    false,
  );
  assert.equal(latestTurnSeq(peek([])), -1);
  assert.equal(latestTurnSeq(undefined), null);
});

test("remembered rows keep identity when unchanged and evict the oldest past the limit", () => {
  const first = row("one");
  const empty = new Map<string, Conversation>();
  const once = rememberRows(empty, [first]);
  assert.notEqual(once, empty);
  assert.equal(rememberRows(once, [first]), once);
  const capped = rememberRows(rememberRows(once, [row("two")], 2), [row("three")], 2);
  assert.deepEqual(
    [...capped.values()].map((item) => item.runId),
    ["two", "three"],
  );
});

test("index rows include both flat and grouped conversations", () => {
  const grouped = row("grouped");
  const data = index([row("flat")], {
    groups: [{ label: "Design", conversations: [grouped], total: 1 }],
  });
  assert.deepEqual(
    indexRows(data).map((item) => item.runId),
    ["flat", "grouped"],
  );
  assert.deepEqual(indexRows(undefined), []);
});

test("merging agents replaces and adds, keeps the ones left out, and skips a write that changes nothing", () => {
  const client = new QueryClient();
  mergeAgentsInfo(client, catalogKey, [agent("alpha"), agent("beta")]);
  const seeded = client.getQueryState(catalogKey);
  assert.deepEqual(seeded?.data, [agent("alpha"), agent("beta")]);

  mergeAgentsInfo(client, catalogKey, [agent("beta")]);
  // The same state object: the query was not touched, so its poll was not restarted either.
  assert.equal(client.getQueryState(catalogKey), seeded);

  mergeAgentsInfo(client, catalogKey, [agent("gamma"), agent("beta", { running: true })]);
  assert.deepEqual(client.getQueryData(catalogKey), [
    agent("alpha"),
    agent("beta", { running: true }),
    agent("gamma"),
  ]);
});

test("an accepted edit changes the cached answers and nothing else about their queries", async () => {
  const client = await failingCatalog([agent("alpha"), agent("beta")]);
  const before = client.getQueryState(catalogKey);
  const unread = chatQueryKeys.agents("laptop");
  void client.prefetchQuery({ queryKey: unread, queryFn: () => new Promise(() => {}) });
  patchAnswers<Agent[]>(client, chatQueryKeys.all, (agents) => agents.slice(1));
  assert.deepEqual(client.getQueryState(catalogKey), { ...before, data: [agent("beta")] });
  assert.equal(client.getQueryData(unread), undefined);
});

test("an edit accepted during a read outlives that read being cancelled", () => {
  const client = new QueryClient();
  client.setQueryData(catalogKey, [agent("alpha"), agent("beta")]);
  const view = new QueryObserver(client, {
    queryKey: catalogKey,
    // React Query cancels a read whose signal is in use, and puts back what the query had before it.
    queryFn: ({ signal }) => new Promise(() => signal.aborted),
  });
  const close = view.subscribe(() => {});
  assert.equal(client.isFetching(), 1);
  patchAnswers<Agent[]>(client, catalogKey, (agents) => agents.slice(1));
  close();
  assert.equal(client.isFetching(), 0);
  assert.deepEqual(client.getQueryData(catalogKey), [agent("beta")]);
});

test("merging agents never makes a failing catalog look recovered", async () => {
  const known = [agent("alpha"), agent("beta")];
  for (const incoming of [known, [agent("alpha", { running: true }), agent("gamma")]]) {
    const client = await failingCatalog(known);
    mergeAgentsInfo(client, catalogKey, incoming);
    assert.equal(client.getQueryState(catalogKey)?.status, "error");
    assert.deepEqual(client.getQueryData(catalogKey), known);
  }

  // With nothing read yet the chats' answer is all there is, so it is shown, failing or not.
  for (const nothing of [undefined, []]) {
    const client = await failingCatalog(nothing);
    mergeAgentsInfo(client, catalogKey, known);
    assert.deepEqual(client.getQueryData(catalogKey), known);
    assert.equal(client.getQueryState(catalogKey)?.status, "error");
  }
});

test("a failed read of a machine's agents is news only if it left while the list was answering", () => {
  /** What the list last failed with, how often and with what the agents did, and a read still out. */
  type Look = [list: string | null, failures: number, agents: string | null, out?: "out"];
  /** The error that stands after each look at the machine. */
  const errorsAfter = (...looks: Look[]) => {
    let report: MachineReport | undefined;
    return looks.map(([list, errorUpdateCount, agents, out]) => {
      const index = { error: list && new Error(list), isPending: false, isFetchedAfterMount: true };
      const catalog = {
        status: agents ? "error" : "success",
        error: agents && new Error(agents),
        errorUpdateCount,
        fetchStatus: out ? "fetching" : "idle",
      } as QueryState;
      report = machineReport(index, catalog, report);
      return report.error;
    });
  };
  // One read is out all through an outage and fails after it. The next one fails as well.
  assert.deepEqual(
    errorsAfter(
      ["down", 0, null, "out"],
      [null, 0, null, "out"],
      [null, 1, "late"],
      [null, 2, "refused"],
    ),
    ["down", null, null, "refused"],
  );
  // That read answers after all, so the first failure is already news.
  assert.deepEqual(
    errorsAfter(
      ["down", 0, null, "out"],
      [null, 0, null, "out"],
      [null, 0, null],
      [null, 1, "refused"],
    ),
    ["down", null, null, "refused"],
  );
  // The cache can hold failures from before the machine was selected.
  assert.deepEqual(errorsAfter([null, 3, "old"], [null, 4, "refused"]), [null, "refused"]);
});

test("rows take the owning agent's details and local overlays, and hidden rows drop out", () => {
  const kept = row("kept");
  const gone = row("gone");
  const result = rows({
    index: index([kept, gone]),
    agents: [agent("designer", { displayName: "Designer", starred: true, project: "p" })],
    overlays: {
      [conversationKey(kept)]: { title: "Renamed" },
      [conversationKey(gone)]: { hidden: true },
    },
  });
  assert.deepEqual(
    result.conversations.map((item) => item.title),
    ["Renamed"],
  );
  assert.equal(result.conversations[0].agentDisplayName, "Designer");
  assert.equal(result.conversations[0].project, "p");
  assert.equal(result.loaded, 2);
});

test("with hidden chats included, a chat being hidden or brought back keeps its row and shows the edit", () => {
  const hiding = row("hiding");
  const returning = row("returning", { hidden: true });
  const overlays = {
    [conversationKey(hiding)]: { hidden: true },
    [conversationKey(returning)]: { hidden: false },
  };
  const result = rows({
    index: index([hiding, returning, row("put-away", { hidden: true })], { includesHidden: true }),
    includeHidden: true,
    overlays,
  });
  assert.deepEqual(
    result.conversations.map((item) => [item.runId, item.hidden]),
    [
      ["hiding", true],
      ["returning", false],
      ["put-away", true],
    ],
  );
  // The open conversation is no exception: hidden, it stays in a list that shows hidden chats.
  const active = { agent: "designer", runId: "open" };
  const remembered = rememberRows(new Map(), [row("open")]);
  const open = rows({
    index: index([]),
    includeHidden: true,
    active,
    remembered,
    overlays: { [conversationKey(active)]: { hidden: true } },
  }).conversations;
  assert.deepEqual(
    open.map((item) => [item.runId, item.hidden]),
    [["open", true]],
  );
});

test("the open conversation stays listed when its filter would drop it", () => {
  const active = { agent: "designer", runId: "open" };
  const prior = row("open", { title: "Known title", lastActivity: 9 });
  const remembered = rememberRows(new Map(), [prior]);
  assert.equal(
    rows({ index: index([]), active, remembered }).conversations[0].title,
    "Known title",
  );

  const snapshot = peek([turn({ text: " first\nmessage " })], { running: true });
  const fromSnapshot = rows({ index: index([]), active, snapshot }).conversations[0];
  assert.equal(fromSnapshot.title, "first message");
  assert.equal(fromSnapshot.running, true);

  assert.deepEqual(rows({ index: index([]), active }).conversations, []);
  assert.deepEqual(
    rows({ index: index([]), active, remembered, source: "other" }).conversations,
    [],
  );
  assert.deepEqual(
    rows({
      index: index([]),
      active,
      remembered,
      overlays: { [conversationKey(active)]: { hidden: true } },
    }).conversations,
    [],
  );
});

test("project grouping files the open conversation without counting it as loaded", () => {
  const active = { agent: "designer", runId: "open" };
  const remembered = rememberRows(new Map(), [
    row("open", { project: "p", projectName: "Design" }),
  ]);
  const data = index([], {
    groups: [
      { project: "p", label: "Design", conversations: [row("other", { project: "p" })], total: 1 },
    ],
  });
  const section = rows({ index: data, group: "project", active, remembered }).groups[0];
  assert.deepEqual(
    section.conversations.map((item) => item.runId),
    ["other", "open"],
  );
  assert.equal(section.loaded, 1);

  const created = rows({ index: index([]), group: "project", active, remembered }).groups[0];
  assert.deepEqual(
    { label: created.label, total: created.total, loaded: created.loaded },
    { label: "Design", total: 0, loaded: 0 },
  );
});

test("accepted edits patch or remove the row in flat and grouped lists", () => {
  const target = row("target");
  const data = index([target, row("other")], {
    groups: [{ label: "Design", conversations: [target], total: 1 }],
  });
  const key = conversationKey(target);
  const renamed = patchIndex(data, key, { title: "New" });
  assert.equal(renamed.conversations[0].title, "New");
  assert.equal(renamed.groups[0].conversations[0].title, "New");
  const hidden = patchIndex(data, key, { hidden: true });
  assert.deepEqual(
    hidden.conversations.map((item) => item.runId),
    ["other"],
  );
  assert.deepEqual(hidden.groups[0].conversations, []);
  // A list read with hidden chats included keeps the row, marked, and unmarks it when it comes back.
  const marked = patchIndex({ ...data, includesHidden: true }, key, { hidden: true });
  assert.deepEqual(
    marked.conversations.map((item) => [item.runId, item.hidden]),
    [
      ["target", true],
      ["other", undefined],
    ],
  );
  assert.equal(marked.groups[0].conversations[0].hidden, true);
  assert.equal(marked.includesHidden, true);
  assert.equal(patchIndex(marked, key, { hidden: false }).conversations[0].hidden, false);
});

test("clearing one overlay field preserves other pending edits and removes empty entries", () => {
  const overlays = { chat: { title: "New", starred: true } };
  assert.deepEqual(clearOverlayField(overlays, "chat", "title"), { chat: { starred: true } });
  assert.deepEqual(clearOverlayField({ chat: { title: "New" } }, "chat", "title"), {});
});

test("a custom chat is gone only when its machine looked for it, not on every 404", () => {
  const failure = (message: string, status = 404) =>
    customChatFailure(new AppChatError(message, status));
  assert.equal(failure("custom chat “cc-5f1c” not found"), "gone");
  assert.equal(failure("studio answered 404: custom chat “cc-5f1c” not found"), "gone");

  const tooOld =
    "studio has no /api/custom-chats/get?id=cc-5f1c endpoint — its adi is older than this one, so update it first";
  assert.equal(failure(tooOld), "unsupported");
  assert.equal(failure(tooOld, 502), "unsupported", "as panels that send no 404 for it word it");
  assert.equal(failure("no such API endpoint"), "unsupported", "this machine's own router");

  assert.equal(failure('no node named "studio" is paired with this machine'), null);
  assert.equal(failure("The app returned HTTP 404."), null);
  assert.equal(failure("studio did not answer in time", 504), null);
  assert.equal(customChatFailure(new TypeError("Load failed")), null);
  assert.equal(customChatFailure(null), null);
});
