/// <reference types="node" />
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";

import { parse, visit } from "graphql";

import {
  AgentsDocument,
  ConversationDocument,
  HealthDocument,
  KnowledgeDocument,
  SendMessageDocument,
  TaskDetailDocument,
} from "../graphql/generated/graphql";
import { APP_API_BASE } from "./app-api";
import { graphqlAgentsWire } from "./graphql-chat";
import {
  GraphqlApiError,
  graphqlEndpoint,
  graphqlRequest,
  isRemoteGraphqlUnavailable,
  isRemoteGraphqlUnavailableFrame,
  resetRemoteGraphqlCache,
} from "./graphql-client";
import { loadKnowledgeAgents } from "./knowledge";
import { createTask } from "./tasks/api";

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
  resetRemoteGraphqlCache();
});

/** Every field name a GraphQL document selects, fragment bodies included. */
function selectedFields(query: string): string[] {
  const names = new Set<string>();
  visit(parse(query), {
    Field(node) {
      names.add(node.name.value);
    },
  });
  return [...names].sort();
}

// The chat polls this selection every few seconds for each selected machine, so a field added
// to it is serialised, proxied through the mesh and parsed on every poll, and one that an older
// paired node does not know fails that node's whole catalog.
const agentCatalogSelection = [
  "agents",
  "avatar",
  "avatarUrl",
  "backend",
  "caps",
  "createdBy",
  "id",
  "image",
  "name",
  "project",
  "runnable",
  "running",
  "starred",
  "state",
  "tags",
];

/** Replaces `fetch` with a node that answers every request with a catalog of `names`. */
function serveAgentCatalog(names: string[]): { queries: string[] } {
  const queries: string[] = [];
  globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
    queries.push((JSON.parse(String(init?.body ?? "{}")) as { query: string }).query);
    return new Response(
      JSON.stringify({
        data: {
          agents: names.map((name) => ({
            id: name,
            name,
            image: "/api/agents/avatar/3f2a9c.png",
            project: "adi",
            avatar: "upload:3f2a9c.png",
            avatarUrl: "/api/agents/avatar/3f2a9c.png",
            starred: true,
            backend: "harness:claude-sdk",
            runnable: true,
            running: true,
            state: "running",
            tags: ["core"],
            createdBy: "human",
            caps: { answerable: true },
          })),
        },
      }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  }) as typeof fetch;
  return { queries };
}

test("graphqlEndpoint targets local and paired node API bases", () => {
  assert.equal(graphqlEndpoint(), `${APP_API_BASE}/graphql`);
  assert.equal(graphqlEndpoint("mac-studio"), `${APP_API_BASE}/node/mac-studio/api/graphql`);
});

test("graphqlRequest posts typed query and returns data", async () => {
  let capturedUrl = "";
  let capturedInit: RequestInit | undefined;

  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    capturedUrl = String(input);
    capturedInit = init;
    return new Response(
      JSON.stringify({
        data: {
          health: { ok: true, service: "adi-app", version: "1.58.0", uptimeSecs: 42 },
        },
      }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  }) as typeof fetch;

  const data = await graphqlRequest(undefined, HealthDocument);
  assert.equal(capturedUrl, `${APP_API_BASE}/graphql`);
  assert.equal(capturedInit?.method, "POST");
  assert.equal(data.health.ok, true);
  assert.equal(data.health.service, "adi-app");
  assert.equal(data.health.uptimeSecs, 42);
});

test("graphqlRequest forwards variables and surfaces GraphQL errors", async () => {
  let sentBody = "";
  globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
    sentBody = String(init?.body ?? "");
    return new Response(
      JSON.stringify({
        data: null,
        errors: [{ message: "task not found: T-999" }],
      }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  }) as typeof fetch;

  await assert.rejects(
    () => graphqlRequest(undefined, TaskDetailDocument, { id: "T-999" }),
    (err: unknown) => {
      assert.ok(err instanceof GraphqlApiError);
      assert.equal(err.status, 200);
      assert.equal(err.message, "task not found: T-999");
      assert.equal(err.errors.length, 1);
      return true;
    },
  );

  const parsed = JSON.parse(sentBody) as { query: string; variables: { id: string } };
  assert.match(parsed.query, /query TaskDetail/);
  assert.deepEqual(parsed.variables, { id: "T-999" });
});

test("graphqlRequest surfaces HTTP error status and error message", async () => {
  globalThis.fetch = (async () =>
    new Response(JSON.stringify({ ok: false, error: "not found" }), {
      status: 404,
      headers: { "Content-Type": "application/json" },
    })) as typeof fetch;

  await assert.rejects(
    () => graphqlRequest("remote-box", HealthDocument),
    (err: unknown) => {
      assert.ok(err instanceof GraphqlApiError);
      assert.equal(err.status, 404);
      assert.equal(err.message, "not found");
      return true;
    },
  );
});

test("typed Knowledge, Agents, Conversation, and SendMessage documents execute cleanly", async () => {
  const seenQueries: string[] = [];
  globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as { query: string };
    seenQueries.push(body.query);
    if (body.query.includes("query Knowledge")) {
      return new Response(
        JSON.stringify({
          data: { knowledge: { bases: [], providers: [], model: null } },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    if (body.query.includes("query Agents")) {
      return new Response(
        JSON.stringify({
          data: { agents: [] },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    if (body.query.includes("query Conversation")) {
      return new Response(
        JSON.stringify({
          data: {
            conversation: {
              id: "r-1",
              agent: {
                id: "solver",
                name: "solver",
                image: null,
                project: null,
                avatar: null,
                avatarUrl: null,
                starred: false,
                backend: "harness:claude-sdk",
                runnable: true,
                running: false,
                state: null,
                tags: [],
                createdBy: "human",
                caps: {},
              },
              running: false,
              state: null,
              output: "",
              attach: "",
              interactive: false,
              answerable: true,
              cwd: "/tmp",
              caps: {},
              pendingQuestion: null,
              awaits: [],
              messages: [
                {
                  role: "user",
                  text: "hello",
                  seq: 0,
                  at: 1000,
                  pending: false,
                  queued: false,
                  mode: "regular",
                  images: [],
                  steps: [],
                  metrics: null,
                  markers: [],
                },
              ],
              totalMessages: 1,
              stats: null,
            },
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    return new Response(
      JSON.stringify({
        data: {
          sendMessage: {
            id: "r-1",
            agent: {
              id: "solver",
              name: "solver",
              image: null,
              project: null,
              avatar: null,
              avatarUrl: null,
              starred: false,
              backend: "harness:claude-sdk",
              runnable: true,
              running: true,
              state: "running",
              tags: [],
              createdBy: "human",
              caps: {},
            },
            running: true,
            state: "running",
            output: "",
            attach: "",
            interactive: false,
            answerable: true,
            cwd: "/tmp",
            caps: {},
            pendingQuestion: null,
            awaits: [],
            messages: [],
            totalMessages: 2,
            stats: null,
          },
        },
      }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  }) as typeof fetch;

  const knowledge = await graphqlRequest(undefined, KnowledgeDocument);
  assert.deepEqual(knowledge.knowledge.bases, []);

  const agents = await graphqlRequest(undefined, AgentsDocument);
  assert.deepEqual(agents.agents, []);

  const conv = await graphqlRequest(undefined, ConversationDocument, {
    input: { agent: "solver", runId: "r-1" },
  });
  assert.equal(conv.conversation.messages[0]?.text, "hello");

  const sent = await graphqlRequest(undefined, SendMessageDocument, {
    input: { agent: "solver", runId: "r-1", message: "follow up" },
  });
  assert.equal(sent.sendMessage.running, true);
  assert.equal(seenQueries.length, 4);
});

test("graphqlAgentsWire asks a node for the chat's agent fields, not whole definitions", async () => {
  const served = serveAgentCatalog(["solver"]);

  const wire = await graphqlAgentsWire(undefined);

  assert.equal(served.queries.length, 1);
  assert.deepEqual(selectedFields(served.queries[0]!), agentCatalogSelection);
  assert.deepEqual(wire, {
    agents: [
      {
        name: "solver",
        project: "adi",
        avatar: "upload:3f2a9c.png",
        avatar_url: "/api/agents/avatar/3f2a9c.png",
        created_by: "human",
        runnable: true,
        backend: "harness:claude-sdk",
        caps: { answerable: true },
        starred: true,
        running: true,
        state: "running",
        tags: ["core"],
      },
    ],
  });
});

test("loadKnowledgeAgents reads agent names from the same narrow catalog", async () => {
  const served = serveAgentCatalog(["solver", "  ", "reviewer"]);

  const agents = await loadKnowledgeAgents()({ signal: new AbortController().signal });

  assert.equal(served.queries.length, 1);
  assert.deepEqual(selectedFields(served.queries[0]!), agentCatalogSelection);
  assert.deepEqual(agents, [{ name: "solver" }, { name: "reviewer" }]);
});

// The node proxy relays the 404 of a node that is too old. Older panels send it as a 502.
for (const status of [404, 502]) {
  test(`treats a ${status} for a missing /api/graphql as remote unavailable and avoids repeat calls`, async () => {
    let graphqlFetches = 0;
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith("/health")) {
        return new Response(
          JSON.stringify({ ok: true, service: "adi-app", version: "0.1.0", uptime_secs: 10 }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      graphqlFetches += 1;
      return new Response(
        JSON.stringify({
          ok: false,
          error:
            "hetzner-adi has no /api/graphql endpoint — its adi is older than this one, so update it first",
        }),
        { status, headers: { "Content-Type": "application/json" } },
      );
    }) as typeof fetch;

    await assert.rejects(
      () => graphqlRequest("hetzner-adi", HealthDocument),
      (err: unknown) => {
        assert.equal(isRemoteGraphqlUnavailable("hetzner-adi", err), true);
        assert.equal(isRemoteGraphqlUnavailable(undefined, err), false);
        return true;
      },
    );

    // Second call within TTL short-circuits without hitting the network again.
    await assert.rejects(
      () => graphqlRequest("hetzner-adi", HealthDocument),
      (err: unknown) => isRemoteGraphqlUnavailable("hetzner-adi", err),
    );
    assert.equal(graphqlFetches, 1);
  });
}

// What `crates/adi-app/src/node.rs` answers when a forwarded request dies between this machine and
// the node. reqwest appends the URL it was sending to, so this text names the path just as the
// refusal for a missing endpoint does.
const failedInTransit =
  "reaching hetzner-nosh: error sending request for url (http://127.0.0.1:10080/api/graphql)";

test("a request that failed in transit does not say the node has no /api/graphql", () => {
  assert.equal(
    isRemoteGraphqlUnavailable("hetzner-nosh", new GraphqlApiError(failedInTransit, 502)),
    false,
  );
});

test("a live frame says a node has no /api/graphql for a refusal, not for a failure in transit", () => {
  // `/api/ws` frames carry the HTTP status and the error body's `error` text unchanged.
  assert.equal(isRemoteGraphqlUnavailableFrame("hetzner-nosh", 502, failedInTransit), false);
  assert.equal(isRemoteGraphqlUnavailableFrame("hetzner-nosh", 502, undefined), false);

  const refused =
    "hetzner-adi has no /api/graphql endpoint — its adi is older than this one, so update it first";
  for (const status of [404, 502]) {
    assert.equal(isRemoteGraphqlUnavailableFrame("hetzner-adi", status, refused), true);
    assert.equal(isRemoteGraphqlUnavailableFrame(undefined, status, refused), false);
  }
  assert.equal(
    isRemoteGraphqlUnavailableFrame(
      "hetzner-adi",
      404,
      'no node named "hetzner-adi" is paired with this machine',
    ),
    true,
  );
});

test("graphqlRequest asks a node again after a request to it failed in transit", async () => {
  let graphqlFetches = 0;
  globalThis.fetch = (async (input: string | URL | Request) => {
    if (String(input).endsWith("/health")) {
      return new Response(
        JSON.stringify({ ok: true, service: "adi-app", version: "2026.41.0", uptime_secs: 10 }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    graphqlFetches += 1;
    if (graphqlFetches === 1) {
      return new Response(JSON.stringify({ ok: false, error: failedInTransit }), {
        status: 502,
        headers: { "Content-Type": "application/json" },
      });
    }
    return new Response(
      JSON.stringify({
        data: { health: { ok: true, service: "adi-app", version: "2026.41.0", uptimeSecs: 11 } },
      }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  }) as typeof fetch;

  await assert.rejects(
    () => graphqlRequest("hetzner-nosh", HealthDocument),
    (err: unknown) => {
      assert.ok(err instanceof GraphqlApiError);
      assert.equal(err.status, 502);
      assert.equal(err.message, failedInTransit);
      return true;
    },
  );

  const data = await graphqlRequest("hetzner-nosh", HealthDocument);
  assert.equal(data.health.uptimeSecs, 11);
  assert.equal(graphqlFetches, 2);
});

test("a mutation that failed in transit is not sent a second time over REST", async () => {
  const requested: string[] = [];
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input);
    requested.push(url);
    if (url.endsWith("/health")) {
      return new Response(
        JSON.stringify({ ok: true, service: "adi-app", version: "2026.41.0", uptime_secs: 10 }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    return new Response(JSON.stringify({ ok: false, error: failedInTransit }), {
      status: 502,
      headers: { "Content-Type": "application/json" },
    });
  }) as typeof fetch;

  // The node may have run the mutation before the connection dropped.
  await assert.rejects(
    () => createTask("hetzner-nosh", { title: "Rotate the relay key" }),
    (err: unknown) => err instanceof GraphqlApiError && err.message === failedInTransit,
  );
  assert.deepEqual(requested, [
    `${APP_API_BASE}/node/hetzner-nosh/api/health`,
    `${APP_API_BASE}/node/hetzner-nosh/api/graphql`,
  ]);
});

test("skips POST /api/graphql entirely when remote node version is below GRAPHQL_MIN_VERSION", async () => {
  const seenUrls: string[] = [];
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input);
    seenUrls.push(url);
    if (url.endsWith("/node/hetzner-nosh/api/health")) {
      return new Response(
        JSON.stringify({ ok: true, service: "adi-app", version: "2026.39.0", uptime_secs: 40976 }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    if (url.endsWith("/node/new-box/api/health")) {
      return new Response(
        JSON.stringify({ ok: true, service: "adi-app", version: "1.59.0", uptime_secs: 12 }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    if (url.endsWith("/node/new-box/api/graphql")) {
      return new Response(
        JSON.stringify({
          data: {
            health: { ok: true, service: "adi-app", version: "1.59.0", uptimeSecs: 12 },
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    throw new Error(`unexpected fetch: ${url}`);
  }) as typeof fetch;

  // Legacy node: only /health is probed, /graphql is never called.
  await assert.rejects(
    () => graphqlRequest("hetzner-nosh", HealthDocument),
    (err: unknown) => isRemoteGraphqlUnavailable("hetzner-nosh", err),
  );
  await assert.rejects(
    () => graphqlRequest("hetzner-nosh", HealthDocument),
    (err: unknown) => isRemoteGraphqlUnavailable("hetzner-nosh", err),
  );
  assert.deepEqual(seenUrls, [`${APP_API_BASE}/node/hetzner-nosh/api/health`]);

  // Node on 1.59.0+: /health passes and /graphql proceeds normally.
  const data = await graphqlRequest("new-box", HealthDocument);
  assert.equal(data.health.version, "1.59.0");
  assert.deepEqual(seenUrls, [
    `${APP_API_BASE}/node/hetzner-nosh/api/health`,
    `${APP_API_BASE}/node/new-box/api/health`,
    `${APP_API_BASE}/node/new-box/api/graphql`,
  ]);
});
