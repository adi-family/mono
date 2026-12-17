/// <reference types="node" />
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";

import {
  AgentsDocument,
  ConversationDocument,
  HealthDocument,
  KnowledgeDocument,
  SendMessageDocument,
  TaskDetailDocument,
} from "../graphql/generated/graphql";
import { APP_API_BASE } from "./app-api";
import {
  GraphqlApiError,
  graphqlEndpoint,
  graphqlRequest,
  isRemoteGraphqlUnavailable,
  resetRemoteGraphqlCache,
} from "./graphql-client";

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
  resetRemoteGraphqlCache();
});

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

test("treats viewer.rs 502 missing /api/graphql as remote unavailable and avoids repeat calls", async () => {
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
      { status: 502, headers: { "Content-Type": "application/json" } },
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
