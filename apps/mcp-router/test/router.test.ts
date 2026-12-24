import { applyD1Migrations, env, evictDurableObject } from "cloudflare:test";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { sha256Base64url, signJwt } from "../src/crypto";
import { handleRequest } from "../src/router";
import { shardNameForNode, type Env } from "../src/types";

const testEnv = env as Env & { TEST_MIGRATIONS: Parameters<typeof applyD1Migrations>[1] };

beforeAll(async () => {
  await applyD1Migrations(testEnv.MCP_STATE, testEnv.TEST_MIGRATIONS);
});

interface TokenPair {
  access_token: string;
  refresh_token: string;
}

/** `POST` a form as it is and anything else as JSON, with the router's clock at `now`. */
function post(
  path: string,
  body: unknown,
  now: number,
  bearer?: string,
  bindings: Env = testEnv,
): Promise<Response> {
  const isForm = body instanceof URLSearchParams;
  const headers = new Headers({
    "content-type": isForm ? "application/x-www-form-urlencoded" : "application/json",
  });
  if (bearer) headers.set("authorization", `Bearer ${bearer}`);
  return handleRequest(
    new Request(`https://mcp.withadi.dev${path}`, {
      method: "POST",
      headers,
      body: isForm ? body.toString() : JSON.stringify(body),
    }),
    bindings,
    now,
  );
}

/** Take a new client through pairing and consent. Returns the first tokens it gets. */
async function connectClient(
  name: string,
  now: number,
  bindings: Env = testEnv,
): Promise<TokenPair> {
  const redirectUri = "https://chatgpt.com/callback";
  const verifier = "v".repeat(64);
  const registered = await post("/oauth/register", { redirect_uris: [redirectUri] }, now);
  const { client_id } = (await registered.json()) as { client_id: string };
  const paired = await post(
    "/node/pair",
    { node_id: `node-${name}`, grant_id: `grant-${name}` },
    now,
    undefined,
    bindings,
  );
  const { pairing_code } = (await paired.json()) as { pairing_code: string };
  const consent = await post(
    "/oauth/authorize",
    new URLSearchParams({
      response_type: "code",
      client_id,
      redirect_uri: redirectUri,
      code_challenge: await sha256Base64url(verifier),
      code_challenge_method: "S256",
      pairing_code,
    }),
    now,
    undefined,
    bindings,
  );
  const code = new URL(consent.headers.get("location")!).searchParams.get("code")!;
  const exchanged = await post(
    "/oauth/token",
    new URLSearchParams({
      grant_type: "authorization_code",
      code,
      code_verifier: verifier,
      redirect_uri: redirectUri,
    }),
    now,
    undefined,
    bindings,
  );
  expect(exchanged.status).toBe(200);
  return (await exchanged.json()) as TokenPair;
}

function refresh(refreshToken: string, now: number, bindings: Env = testEnv): Promise<Response> {
  return post(
    "/oauth/token",
    new URLSearchParams({ grant_type: "refresh_token", refresh_token: refreshToken }),
    now,
    undefined,
    bindings,
  );
}

/** Pair a node the router has not seen before. Returns the token it is to connect with. */
async function pairNode(nodeId: string, now: number): Promise<string> {
  const paired = await post("/node/pair", { node_id: nodeId }, now);
  expect(paired.status).toBe(200);
  return ((await paired.json()) as { node_token: string }).node_token;
}

/** Connect as a node does. The answer carries the node's end of the socket. */
async function connect(token: string, now: number, bindings: Env = testEnv): Promise<Response> {
  const answer = await handleRequest(
    new Request("https://mcp.withadi.dev/node/connect", {
      headers: { Upgrade: "websocket", Authorization: `Bearer ${token}` },
    }),
    bindings,
    now,
  );
  answer.webSocket?.accept();
  return answer;
}

/** Connect as a node does and hang up. Returns the status the router answered with. */
async function dial(token: string, now: number, bindings: Env = testEnv): Promise<number> {
  const answer = await connect(token, now, bindings);
  answer.webSocket?.close(1000, "test done");
  return answer.status;
}

describe("adi-mcp-router OAuth 2.1 + MCP gateway", () => {
  it("exposes RFC 9728, RFC 8414, and OpenAI domain challenge endpoints", async () => {
    const prm = await handleRequest(
      new Request("https://mcp.withadi.dev/.well-known/oauth-protected-resource"),
      testEnv,
    );
    expect(prm.status).toBe(200);
    const prmJson = (await prm.json()) as { resource: string; authorization_servers: string[] };
    expect(prmJson.resource).toBe("https://mcp.withadi.dev/mcp");
    expect(prmJson.authorization_servers).toEqual(["https://mcp.withadi.dev"]);

    const asm = await handleRequest(
      new Request("https://mcp.withadi.dev/.well-known/oauth-authorization-server"),
      testEnv,
    );
    expect(asm.status).toBe(200);
    const asmJson = (await asm.json()) as {
      code_challenge_methods_supported: string[];
      client_id_metadata_document_supported: boolean;
    };
    expect(asmJson.code_challenge_methods_supported).toEqual(["S256"]);
    expect(asmJson.client_id_metadata_document_supported).toBe(true);

    const challenge = await handleRequest(
      new Request("https://mcp.withadi.dev/.well-known/openai-apps-challenge"),
      testEnv,
    );
    expect(challenge.status).toBe(200);
    expect(await challenge.text()).toBe("challenge-token-123");
  });

  it("challenges unauthenticated /mcp calls with RFC 9728 WWW-Authenticate", async () => {
    const res = await handleRequest(
      new Request("https://mcp.withadi.dev/mcp", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }),
      }),
      testEnv,
    );
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toContain(
      'resource_metadata="https://mcp.withadi.dev/.well-known/oauth-protected-resource"',
    );
  });

  it("completes DCR + node pairing + PKCE S256 OAuth + refresh + offline MCP error + revoke", async () => {
    const now = 1_800_000_000;

    // 1. Dynamic Client Registration (RFC 7591)
    const dcrRes = await handleRequest(
      new Request("https://mcp.withadi.dev/oauth/register", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          client_name: "ChatGPT",
          redirect_uris: ["https://chatgpt.com/connector_platform_oauth_redirect"],
        }),
      }),
      testEnv,
      now,
    );
    expect(dcrRes.status).toBe(201);
    const dcr = (await dcrRes.json()) as { client_id: string };

    // 2. Local ADI node mints a pairing code
    const pairRes = await handleRequest(
      new Request("https://mcp.withadi.dev/node/pair", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          node_id: "node-test-offline",
          grant_id: "grant-test-1",
          label: "ChatGPT Test",
          scopes: "knowledge:read tasks:read",
        }),
      }),
      testEnv,
      now,
    );
    expect(pairRes.status).toBe(200);
    const pair = (await pairRes.json()) as { pairing_code: string; node_token: string };
    expect(pair.pairing_code).toMatch(/^[A-Z0-9]{4}-[A-Z0-9]{4}$/);

    // 3. PKCE S256 authorize POST
    const verifier = "v".repeat(64);
    const challenge = await sha256Base64url(verifier);
    const authForm = new URLSearchParams({
      response_type: "code",
      client_id: dcr.client_id,
      redirect_uri: "https://chatgpt.com/connector_platform_oauth_redirect",
      code_challenge: challenge,
      code_challenge_method: "S256",
      state: "csrf-xyz",
      scope: "adi:all",
      resource: "https://mcp.withadi.dev/mcp",
      pairing_code: pair.pairing_code,
    });
    const authRes = await handleRequest(
      new Request("https://mcp.withadi.dev/oauth/authorize", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: authForm.toString(),
      }),
      testEnv,
      now,
    );
    expect(authRes.status).toBe(302);
    const redirect = new URL(authRes.headers.get("location")!);
    expect(redirect.searchParams.get("state")).toBe("csrf-xyz");
    expect(redirect.searchParams.get("iss")).toBe("https://mcp.withadi.dev");
    const code = redirect.searchParams.get("code")!;
    expect(code).toBeTruthy();

    // 4. Token exchange (wrong verifier fails; right verifier succeeds)
    const badTok = await handleRequest(
      new Request("https://mcp.withadi.dev/oauth/token", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code,
          code_verifier: "x".repeat(64),
          redirect_uri: "https://chatgpt.com/connector_platform_oauth_redirect",
          client_id: dcr.client_id,
          resource: "https://mcp.withadi.dev/mcp",
        }).toString(),
      }),
      testEnv,
      now,
    );
    expect(badTok.status).toBe(400);

    const tokRes = await handleRequest(
      new Request("https://mcp.withadi.dev/oauth/token", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code,
          code_verifier: verifier,
          redirect_uri: "https://chatgpt.com/connector_platform_oauth_redirect",
          client_id: dcr.client_id,
          resource: "https://mcp.withadi.dev/mcp",
        }).toString(),
      }),
      testEnv,
      now,
    );
    expect(tokRes.status).toBe(200);
    const tokens = (await tokRes.json()) as {
      access_token: string;
      refresh_token: string;
      scope: string;
    };
    expect(tokens.scope).toBe("knowledge:read tasks:read");
    expect(tokens.scope).not.toContain("adi:all");

    // 5a. When all nodes are offline, initialize & tools/list still succeed at the edge with adi_nodes_list
    const initOffline = await handleRequest(
      new Request("https://mcp.withadi.dev/mcp", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${tokens.access_token}`,
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 6, method: "initialize" }),
      }),
      testEnv,
      now,
    );
    expect(initOffline.status).toBe(200);
    const listOffline = await handleRequest(
      new Request("https://mcp.withadi.dev/mcp", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${tokens.access_token}`,
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 7, method: "tools/list" }),
      }),
      testEnv,
      now,
    );
    expect(listOffline.status).toBe(200);
    const listOfflineJson = (await listOffline.json()) as {
      id: number;
      result: { tools: { name: string }[] };
    };
    expect(listOfflineJson.result.tools.map((t) => t.name)).toEqual(["adi_nodes_list"]);

    // 5b. Authenticated /mcp tool call against offline node returns clean 503 JSON-RPC error
    const mcpRes = await handleRequest(
      new Request("https://mcp.withadi.dev/mcp", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${tokens.access_token}`,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 77,
          method: "tools/call",
          params: { name: "adi_status", arguments: {} },
        }),
      }),
      testEnv,
      now,
    );
    expect(mcpRes.status).toBe(503);
    const mcpJson = (await mcpRes.json()) as {
      id: number;
      error: { code: number; message: string };
    };
    expect(mcpJson.id).toBe(77);
    expect(mcpJson.error.code).toBe(-32001);
    expect(mcpJson.error.message).toContain("offline");

    // 6. Refresh token rotates cleanly
    const refreshRes = await handleRequest(
      new Request("https://mcp.withadi.dev/oauth/token", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "refresh_token",
          refresh_token: tokens.refresh_token,
        }).toString(),
      }),
      testEnv,
      now + 60,
    );
    expect(refreshRes.status).toBe(200);
    const refreshed = (await refreshRes.json()) as { access_token: string; refresh_token: string };
    expect(refreshed.refresh_token).not.toBe(tokens.refresh_token);

    // 7. Revocation immediately blocks /mcp even with unexpired JWT
    const revokeRes = await handleRequest(
      new Request("https://mcp.withadi.dev/oauth/revoke", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ token: refreshed.refresh_token }).toString(),
      }),
      testEnv,
      now + 65,
    );
    expect(revokeRes.status).toBe(200);

    const afterRevoke = await handleRequest(
      new Request("https://mcp.withadi.dev/mcp", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${refreshed.access_token}`,
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 8, method: "tools/list" }),
      }),
      testEnv,
      now + 70,
    );
    expect(afterRevoke.status).toBe(401);
  });

  it("tunnels authenticated /mcp JSON-RPC over a live hibernatable NodeShard WebSocket", async () => {
    const now = 1_800_000_500;
    const nodeId = "node-test-live-ws";

    // Register client + pair + exchange OAuth token
    const dcr = (await (
      await handleRequest(
        new Request("https://mcp.withadi.dev/oauth/register", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            client_name: "ChatGPT Live",
            redirect_uris: ["https://chatgpt.com/callback"],
          }),
        }),
        testEnv,
        now,
      )
    ).json()) as { client_id: string };

    const pair = (await (
      await handleRequest(
        new Request("https://mcp.withadi.dev/node/pair", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ node_id: nodeId, grant_id: "grant-live-1", scopes: "adi:all" }),
        }),
        testEnv,
        now,
      )
    ).json()) as { pairing_code: string; node_token: string };

    const verifier = "z".repeat(64);
    const challenge = await sha256Base64url(verifier);
    const authRes = await handleRequest(
      new Request("https://mcp.withadi.dev/oauth/authorize", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          response_type: "code",
          client_id: dcr.client_id,
          redirect_uri: "https://chatgpt.com/callback",
          code_challenge: challenge,
          code_challenge_method: "S256",
          resource: "https://mcp.withadi.dev/mcp",
          pairing_code: pair.pairing_code,
        }).toString(),
      }),
      testEnv,
      now,
    );
    const code = new URL(authRes.headers.get("location")!).searchParams.get("code")!;
    const tokens = (await (
      await handleRequest(
        new Request("https://mcp.withadi.dev/oauth/token", {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({
            grant_type: "authorization_code",
            code,
            code_verifier: verifier,
            redirect_uri: "https://chatgpt.com/callback",
            client_id: dcr.client_id,
            resource: "https://mcp.withadi.dev/mcp",
          }).toString(),
        }),
        testEnv,
        now,
      )
    ).json()) as { access_token: string };

    // Connect simulated local ADI node WebSocket to NodeShard
    const wsRes = await handleRequest(
      new Request("https://mcp.withadi.dev/node/connect", {
        method: "GET",
        headers: {
          Upgrade: "websocket",
          Authorization: `Bearer ${pair.node_token}`,
        },
      }),
      testEnv,
      now,
    );
    expect(wsRes.status).toBe(101);
    const ws = wsRes.webSocket!;
    ws.accept();
    ws.addEventListener("message", (evt) => {
      const frame = JSON.parse(String(evt.data)) as {
        type: string;
        id?: string;
        grant_id?: string;
      };
      if (frame.type === "rpc_request" && frame.id) {
        ws.send(
          JSON.stringify({
            type: "rpc_response",
            id: frame.id,
            status: 200,
            body: {
              jsonrpc: "2.0",
              id: 42,
              result: { ok: true, grant_id: frame.grant_id },
            },
          }),
        );
      }
    });

    // Send authenticated /mcp call and assert round-trip response from node
    const mcpRes = await handleRequest(
      new Request("https://mcp.withadi.dev/mcp", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${tokens.access_token}`,
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 42, method: "ping" }),
      }),
      testEnv,
      now,
    );
    expect(mcpRes.status).toBe(200);
    const mcpJson = (await mcpRes.json()) as {
      id: number;
      result: { ok: boolean; grant_id: string };
    };
    expect(mcpJson.id).toBe(42);
    expect(mcpJson.result).toEqual({ ok: true, grant_id: "grant-live-1" });
    ws.close(1000, "test done");
  });

  it("routes headless remote nodes independently when the user's PC is offline", async () => {
    const now = 1_800_001_000;

    // 1. Register ChatGPT client + pair primary PC (stays OFFLINE throughout this test)
    const dcr = (await (
      await handleRequest(
        new Request("https://mcp.withadi.dev/oauth/register", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            client_name: "ChatGPT Fleet",
            redirect_uris: ["https://chatgpt.com/callback"],
          }),
        }),
        testEnv,
        now,
      )
    ).json()) as { client_id: string };

    const pcPair = (await (
      await handleRequest(
        new Request("https://mcp.withadi.dev/node/pair", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            node_id: "node-pc-offline",
            node_name: "macbook",
            grant_id: "grant-fleet-1",
            scopes: "adi:all",
          }),
        }),
        testEnv,
        now,
      )
    ).json()) as { pairing_code: string; node_token: string; grant_id: string };

    const verifier = "f".repeat(64);
    const challenge = await sha256Base64url(verifier);
    const authRes = await handleRequest(
      new Request("https://mcp.withadi.dev/oauth/authorize", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          response_type: "code",
          client_id: dcr.client_id,
          redirect_uri: "https://chatgpt.com/callback",
          code_challenge: challenge,
          code_challenge_method: "S256",
          resource: "https://mcp.withadi.dev/mcp",
          pairing_code: pcPair.pairing_code,
        }).toString(),
      }),
      testEnv,
      now,
    );
    const code = new URL(authRes.headers.get("location")!).searchParams.get("code")!;
    const tokens = (await (
      await handleRequest(
        new Request("https://mcp.withadi.dev/oauth/token", {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({
            grant_type: "authorization_code",
            code,
            code_verifier: verifier,
            redirect_uri: "https://chatgpt.com/callback",
            client_id: dcr.client_id,
            resource: "https://mcp.withadi.dev/mcp",
          }).toString(),
        }),
        testEnv,
        now,
      )
    ).json()) as { access_token: string };

    // 2. Mint a join code for a headless remote Linux server (`hetzner-adi`)
    const inviteRes = await handleRequest(
      new Request("https://mcp.withadi.dev/grant/invite", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${pcPair.node_token}`,
        },
        body: JSON.stringify({ grant_id: pcPair.grant_id }),
      }),
      testEnv,
      now,
    );
    expect(inviteRes.status).toBe(200);
    const invite = (await inviteRes.json()) as { join_code: string };

    // 3. Headless server joins the grant and opens its own independent WebSocket
    const joinRes = await handleRequest(
      new Request("https://mcp.withadi.dev/node/join", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          join_code: invite.join_code,
          node_id: "node-hetzner-1",
          node_name: "hetzner-adi",
        }),
      }),
      testEnv,
      now,
    );
    expect(joinRes.status).toBe(200);
    const joined = (await joinRes.json()) as { node_token: string; grant_id: string };
    expect(joined.grant_id).toBe(pcPair.grant_id);

    const wsRes = await handleRequest(
      new Request("https://mcp.withadi.dev/node/connect", {
        method: "GET",
        headers: {
          Upgrade: "websocket",
          Authorization: `Bearer ${joined.node_token}`,
        },
      }),
      testEnv,
      now,
    );
    expect(wsRes.status).toBe(101);
    const ws = wsRes.webSocket!;
    ws.accept();
    ws.addEventListener("message", (evt) => {
      const frame = JSON.parse(String(evt.data)) as {
        type: string;
        id?: string;
        body?: { id?: unknown; method?: string; params?: { arguments?: Record<string, unknown> } };
      };
      if (frame.type !== "rpc_request" || !frame.id || !frame.body) return;
      if (frame.body.method === "tools/list") {
        ws.send(
          JSON.stringify({
            type: "rpc_response",
            id: frame.id,
            status: 200,
            body: {
              jsonrpc: "2.0",
              id: frame.body.id,
              result: {
                tools: [
                  {
                    name: "adi_status",
                    title: "Status",
                    description: "Node status",
                    inputSchema: { type: "object", properties: {}, additionalProperties: false },
                  },
                ],
              },
            },
          }),
        );
        return;
      }
      ws.send(
        JSON.stringify({
          type: "rpc_response",
          id: frame.id,
          status: 200,
          body: {
            jsonrpc: "2.0",
            id: frame.body.id,
            result: {
              answered_by: "hetzner-adi",
              received_args: frame.body.params?.arguments ?? {},
            },
          },
        }),
      );
    });

    // 4. `adi_nodes_list` works directly at the edge showing macbook offline & hetzner-adi online
    const nodesRes = await handleRequest(
      new Request("https://mcp.withadi.dev/mcp", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${tokens.access_token}`,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 100,
          method: "tools/call",
          params: { name: "adi_nodes_list", arguments: {} },
        }),
      }),
      testEnv,
      now,
    );
    expect(nodesRes.status).toBe(200);
    const nodesBody = (await nodesRes.json()) as {
      result: { structuredContent: { nodes: { node_name: string; online: boolean }[] } };
    };
    expect(nodesBody.result.structuredContent.nodes).toEqual([
      expect.objectContaining({ node_name: "macbook", online: false }),
      expect.objectContaining({ node_name: "hetzner-adi", online: true }),
    ]);

    // 5. `tools/list` fails over from offline PC to online headless node and injects `node` arg
    const listRes = await handleRequest(
      new Request("https://mcp.withadi.dev/mcp", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${tokens.access_token}`,
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 101, method: "tools/list" }),
      }),
      testEnv,
      now,
    );
    expect(listRes.status).toBe(200);
    const listJson = (await listRes.json()) as {
      result: { tools: { name: string; inputSchema?: { properties?: Record<string, unknown> } }[] };
    };
    expect(listJson.result.tools.map((t) => t.name)).toEqual(["adi_nodes_list", "adi_status"]);
    expect(listJson.result.tools[1].inputSchema?.properties?.node).toBeDefined();

    // 6. Calling a tool targeting `node: "hetzner-adi"` strips `node` and reaches the headless box
    const targetedRes = await handleRequest(
      new Request("https://mcp.withadi.dev/mcp", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${tokens.access_token}`,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 102,
          method: "tools/call",
          params: { name: "adi_status", arguments: { node: "hetzner-adi" } },
        }),
      }),
      testEnv,
      now,
    );
    expect(targetedRes.status).toBe(200);
    const targetedJson = (await targetedRes.json()) as {
      result: { answered_by: string; received_args: Record<string, unknown> };
    };
    expect(targetedJson.result).toEqual({ answered_by: "hetzner-adi", received_args: {} });

    // 7. Explicitly targeting the offline PC returns a clean 503 offline error
    const offlinePcRes = await handleRequest(
      new Request("https://mcp.withadi.dev/mcp", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${tokens.access_token}`,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 103,
          method: "tools/call",
          params: { name: "adi_status", arguments: { node: "macbook" } },
        }),
      }),
      testEnv,
      now,
    );
    expect(offlinePcRes.status).toBe(503);

    ws.close(1000, "fleet test done");
  });

  it("completes 1-click local app handoff without exposing any pairing code to the browser", async () => {
    const now = 1_800_002_000;

    // 1. Register client
    const dcr = (await (
      await handleRequest(
        new Request("https://mcp.withadi.dev/oauth/register", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            client_name: "ChatGPT Local Handoff",
            redirect_uris: ["https://chatgpt.com/connector_platform_oauth_redirect"],
          }),
        }),
        testEnv,
        now,
      )
    ).json()) as { client_id: string };

    // 2. GET /oauth/authorize sets HttpOnly cookie and links to https://app.adi/mcp-connect?session=...
    const verifier = "h".repeat(64);
    const challenge = await sha256Base64url(verifier);
    const authUrl = new URL("https://mcp.withadi.dev/oauth/authorize");
    authUrl.searchParams.set("response_type", "code");
    authUrl.searchParams.set("client_id", dcr.client_id);
    authUrl.searchParams.set(
      "redirect_uri",
      "https://chatgpt.com/connector_platform_oauth_redirect",
    );
    authUrl.searchParams.set("code_challenge", challenge);
    authUrl.searchParams.set("code_challenge_method", "S256");
    authUrl.searchParams.set("state", "st-local-1");
    authUrl.searchParams.set("scope", "adi:all");
    authUrl.searchParams.set("resource", "https://mcp.withadi.dev/mcp");

    const authGet = await handleRequest(new Request(authUrl.toString()), testEnv, now);
    expect(authGet.status).toBe(200);
    const setCookie = authGet.headers.get("set-cookie") ?? "";
    expect(setCookie).toContain("adi_oauth_sess=sess_");
    expect(setCookie).toContain("HttpOnly");
    expect(setCookie).toContain("SameSite=Lax");
    const cookiePair = setCookie.split(";")[0];

    const html = await authGet.text();
    const match = /https:\/\/app\.adi\/mcp-connect\?session=([A-Za-z0-9_-]+)/.exec(html);
    expect(match).not.toBeNull();
    const sessionId = match![1];

    // 3. Local adi-mcpd verifies session metadata server-to-server
    const infoRes = await handleRequest(
      new Request(`https://mcp.withadi.dev/oauth/session/${sessionId}`),
      testEnv,
      now + 2,
    );
    expect(infoRes.status).toBe(200);
    const info = (await infoRes.json()) as {
      session_id: string;
      client_name: string;
      redirect_host: string;
      approved: boolean;
    };
    expect(info.session_id).toBe(sessionId);
    expect(info.client_name).toBe("ChatGPT Local Handoff");
    expect(info.redirect_host).toBe("chatgpt.com");
    expect(info.approved).toBe(false);

    // 4. Local adi-mcpd approves server-to-server via POST /node/pair { session_id }
    const approveRes = await handleRequest(
      new Request("https://mcp.withadi.dev/node/pair", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          node_id: "node-local-mac",
          node_name: "macbook",
          grant_id: "grant-local-handoff",
          label: "ChatGPT Local Handoff",
          scopes: "knowledge:read agents:chat",
          session_id: sessionId,
        }),
      }),
      testEnv,
      now + 5,
    );
    expect(approveRes.status).toBe(200);
    const approved = (await approveRes.json()) as {
      pairing_code: string;
      complete_url: string;
      node_token: string;
    };
    expect(approved.pairing_code).toBe("");
    expect(approved.complete_url).toBe(
      `https://mcp.withadi.dev/oauth/authorize/complete?session=${sessionId}`,
    );

    // 5. Completing without the browser's CSRF cookie is rejected (403)
    const noCookieRes = await handleRequest(new Request(approved.complete_url), testEnv, now + 6);
    expect(noCookieRes.status).toBe(403);

    // 6. Completing in the same browser with the cookie redirects straight to ChatGPT with code
    const completeRes = await handleRequest(
      new Request(approved.complete_url, { headers: { cookie: cookiePair } }),
      testEnv,
      now + 7,
    );
    expect(completeRes.status).toBe(302);
    const redirect = new URL(completeRes.headers.get("location")!);
    expect(redirect.origin).toBe("https://chatgpt.com");
    expect(redirect.searchParams.get("state")).toBe("st-local-1");
    expect(redirect.searchParams.get("iss")).toBe("https://mcp.withadi.dev");
    const authCode = redirect.searchParams.get("code")!;
    expect(authCode).toBeTruthy();

    // 7. Replaying /oauth/authorize/complete fails (single-use)
    const replayRes = await handleRequest(
      new Request(approved.complete_url, { headers: { cookie: cookiePair } }),
      testEnv,
      now + 8,
    );
    expect(replayRes.status).toBe(400);

    // 8. Token exchange succeeds with PKCE verifier
    const tokRes = await handleRequest(
      new Request("https://mcp.withadi.dev/oauth/token", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code: authCode,
          code_verifier: verifier,
          redirect_uri: "https://chatgpt.com/connector_platform_oauth_redirect",
          client_id: dcr.client_id,
          resource: "https://mcp.withadi.dev/mcp",
        }).toString(),
      }),
      testEnv,
      now + 9,
    );
    expect(tokRes.status).toBe(200);
    const tokJson = (await tokRes.json()) as { access_token: string; scope: string };
    expect(tokJson.access_token).toBeTruthy();
    expect(tokJson.scope).toBe("knowledge:read agents:chat");
    expect(tokJson.scope).not.toContain("adi:all");
  });

  it("authenticates OpenAI reviewers via DEMO_REVIEW_* username and password secrets", async () => {
    const now = 1_800_003_000;
    const demoEnv: Env = {
      ...testEnv,
      DEMO_REVIEW_USER: "reviewer@withadi.dev",
      DEMO_REVIEW_PASS: "demo-pass-12345",
      DEMO_REVIEW_NODE_ID: "node-aws-demo",
      DEMO_REVIEW_GRANT_ID: "grant-aws-demo",
    };

    const dcr = (await (
      await handleRequest(
        new Request("https://mcp.withadi.dev/oauth/register", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            client_name: "ChatGPT Review",
            redirect_uris: ["https://chatgpt.com/connector_platform_oauth_redirect"],
          }),
        }),
        demoEnv,
        now,
      )
    ).json()) as { client_id: string };

    const verifier = "r".repeat(64);
    const challenge = await sha256Base64url(verifier);

    // 1. GET renders demo login form only when configured
    const authUrl = new URL("https://mcp.withadi.dev/oauth/authorize");
    authUrl.searchParams.set("response_type", "code");
    authUrl.searchParams.set("client_id", dcr.client_id);
    authUrl.searchParams.set(
      "redirect_uri",
      "https://chatgpt.com/connector_platform_oauth_redirect",
    );
    authUrl.searchParams.set("code_challenge", challenge);
    authUrl.searchParams.set("code_challenge_method", "S256");
    authUrl.searchParams.set("state", "st-demo-1");
    authUrl.searchParams.set("resource", "https://mcp.withadi.dev/mcp");

    const getRes = await handleRequest(new Request(authUrl.toString()), demoEnv, now);
    expect(getRes.status).toBe(200);
    expect(await getRes.text()).toContain("Demo / Reviewer sign-in");

    // 2. Wrong password returns 401
    const badRes = await handleRequest(
      new Request("https://mcp.withadi.dev/oauth/authorize", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          response_type: "code",
          client_id: dcr.client_id,
          redirect_uri: "https://chatgpt.com/connector_platform_oauth_redirect",
          code_challenge: challenge,
          code_challenge_method: "S256",
          state: "st-demo-1",
          resource: "https://mcp.withadi.dev/mcp",
          auth_mode: "demo",
          username: "reviewer@withadi.dev",
          password: "wrong-password",
        }).toString(),
      }),
      demoEnv,
      now + 1,
    );
    expect(badRes.status).toBe(401);

    // 3. Correct credentials redirect with OAuth code and mint valid JWT
    const okRes = await handleRequest(
      new Request("https://mcp.withadi.dev/oauth/authorize", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          response_type: "code",
          client_id: dcr.client_id,
          redirect_uri: "https://chatgpt.com/connector_platform_oauth_redirect",
          code_challenge: challenge,
          code_challenge_method: "S256",
          state: "st-demo-1",
          resource: "https://mcp.withadi.dev/mcp",
          auth_mode: "demo",
          username: "REVIEWER@withadi.dev",
          password: "demo-pass-12345",
        }).toString(),
      }),
      demoEnv,
      now + 2,
    );
    expect(okRes.status).toBe(302);
    const code = new URL(okRes.headers.get("location")!).searchParams.get("code")!;
    expect(code).toBeTruthy();

    const tokRes = await handleRequest(
      new Request("https://mcp.withadi.dev/oauth/token", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code,
          code_verifier: verifier,
          redirect_uri: "https://chatgpt.com/connector_platform_oauth_redirect",
          client_id: dcr.client_id,
          resource: "https://mcp.withadi.dev/mcp",
        }).toString(),
      }),
      demoEnv,
      now + 3,
    );
    expect(tokRes.status).toBe(200);
    const tokJson = (await tokRes.json()) as { access_token: string; scope: string };
    expect(tokJson.access_token).toBeTruthy();
    expect(tokJson.scope).toBe("adi:all");
  });

  it("protects /node/pair, /oauth/revoke, /grant/nodes/detach, and preserves sessionId on consent errors", async () => {
    const now = 1_800_004_000;

    // 1. Register node A + grant A
    const pairA = await handleRequest(
      new Request("https://mcp.withadi.dev/node/pair", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          node_id: "node-sec-a",
          node_name: "mac-a",
          grant_id: "grant-sec-a",
          scopes: "status:read knowledge:read tasks:read agents:read",
        }),
      }),
      testEnv,
      now,
    );
    expect(pairA.status).toBe(200);
    const a = (await pairA.json()) as { node_token: string; pairing_code: string };

    // 2. Unauthenticated re-pair of existing node_id is rejected (401)
    const hijackNode = await handleRequest(
      new Request("https://mcp.withadi.dev/node/pair", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ node_id: "node-sec-a", grant_id: "grant-sec-hijack" }),
      }),
      testEnv,
      now + 1,
    );
    expect(hijackNode.status).toBe(401);

    // 3. Another node cannot overwrite grant-sec-a (403)
    const hijackGrant = await handleRequest(
      new Request("https://mcp.withadi.dev/node/pair", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ node_id: "node-sec-b", grant_id: "grant-sec-a" }),
      }),
      testEnv,
      now + 2,
    );
    expect(hijackGrant.status).toBe(403);

    // 4. Legitimate re-pair with node A's token succeeds and rotates token
    const pairA2 = await handleRequest(
      new Request("https://mcp.withadi.dev/node/pair", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${a.node_token}`,
        },
        body: JSON.stringify({ node_id: "node-sec-a", grant_id: "grant-sec-a2" }),
      }),
      testEnv,
      now + 3,
    );
    expect(pairA2.status).toBe(200);

    // 5. Unauthenticated /oauth/revoke by grant_id is rejected (401)
    const unauthRevoke = await handleRequest(
      new Request("https://mcp.withadi.dev/oauth/revoke", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ grant_id: "grant-sec-a" }),
      }),
      testEnv,
      now + 4,
    );
    expect(unauthRevoke.status).toBe(401);

    // 6. Invite node C into grant-sec-a, then detach node C cleanly
    const inv = (await (
      await handleRequest(
        new Request("https://mcp.withadi.dev/grant/invite", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${a.node_token}`,
          },
          body: JSON.stringify({ grant_id: "grant-sec-a" }),
        }),
        testEnv,
        now + 5,
      )
    ).json()) as { join_code: string };

    const joinC = await handleRequest(
      new Request("https://mcp.withadi.dev/node/join", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          join_code: inv.join_code,
          node_id: "node-sec-c",
          node_name: "server-c",
        }),
      }),
      testEnv,
      now + 6,
    );
    expect(joinC.status).toBe(200);

    const detachRes = await handleRequest(
      new Request("https://mcp.withadi.dev/grant/nodes/detach", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${a.node_token}`,
        },
        body: JSON.stringify({ grant_id: "grant-sec-a", node_id: "node-sec-c" }),
      }),
      testEnv,
      now + 7,
    );
    expect(detachRes.status).toBe(200);
    expect((await detachRes.json()) as { detached: boolean }).toMatchObject({ detached: true });

    const nodesAfterDetach = (await (
      await handleRequest(
        new Request("https://mcp.withadi.dev/grant/nodes?grant_id=grant-sec-a", {
          headers: { authorization: `Bearer ${a.node_token}` },
        }),
        testEnv,
        now + 8,
      )
    ).json()) as { nodes: { node_id: string }[] };
    expect(nodesAfterDetach.nodes.map((n) => n.node_id)).toEqual(["node-sec-a"]);

    // 7. Authenticated revoke by grant_id succeeds
    const authRevoke = await handleRequest(
      new Request("https://mcp.withadi.dev/oauth/revoke", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${a.node_token}`,
        },
        body: JSON.stringify({ grant_id: "grant-sec-a" }),
      }),
      testEnv,
      now + 9,
    );
    expect(authRevoke.status).toBe(200);

    // 8. Consent error preserves session_id link (and includes HTTP fallback)
    const dcr = (await (
      await handleRequest(
        new Request("https://mcp.withadi.dev/oauth/register", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            client_name: "Consent Retry Client",
            redirect_uris: ["https://chatgpt.com/callback"],
          }),
        }),
        testEnv,
        now + 10,
      )
    ).json()) as { client_id: string };

    const challenge = await sha256Base64url("k".repeat(64));
    const getConsent = await handleRequest(
      new Request(
        `https://mcp.withadi.dev/oauth/authorize?response_type=code&client_id=${encodeURIComponent(dcr.client_id)}&redirect_uri=${encodeURIComponent("https://chatgpt.com/callback")}&code_challenge=${challenge}&code_challenge_method=S256&resource=${encodeURIComponent("https://mcp.withadi.dev/mcp")}`,
      ),
      testEnv,
      now + 10,
    );
    const getHtml = await getConsent.text();
    const sidMatch = /https:\/\/app\.adi\/mcp-connect\?session=([A-Za-z0-9_-]+)/.exec(getHtml);
    expect(sidMatch).not.toBeNull();
    const sid = sidMatch![1];
    expect(getHtml).toContain(`http://app.adi/mcp-connect?session=${sid}`);

    const badPair = await handleRequest(
      new Request("https://mcp.withadi.dev/oauth/authorize", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          response_type: "code",
          client_id: dcr.client_id,
          redirect_uri: "https://chatgpt.com/callback",
          code_challenge: challenge,
          code_challenge_method: "S256",
          resource: "https://mcp.withadi.dev/mcp",
          session_id: sid,
          pairing_code: "XXXX-YYYY",
        }).toString(),
      }),
      testEnv,
      now + 11,
    );
    expect(badPair.status).toBe(400);
    const retryHtml = await badPair.text();
    expect(retryHtml).toContain(`https://app.adi/mcp-connect?session=${sid}`);
  });

  it("revokes refresh tokens when revoking by access token and handles WS ping/reconnect safely", async () => {
    const now = 1_800_005_000;
    const nodeId = "node-reconnect-test";

    const dcr = (await (
      await handleRequest(
        new Request("https://mcp.withadi.dev/oauth/register", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            client_name: "WS Test",
            redirect_uris: ["https://chatgpt.com/callback"],
          }),
        }),
        testEnv,
        now,
      )
    ).json()) as { client_id: string };

    const pair = (await (
      await handleRequest(
        new Request("https://mcp.withadi.dev/node/pair", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ node_id: nodeId, grant_id: "grant-ws-race", scopes: "adi:all" }),
        }),
        testEnv,
        now,
      )
    ).json()) as { pairing_code: string; node_token: string };

    const verifier = "w".repeat(64);
    const challenge = await sha256Base64url(verifier);
    const authRes = await handleRequest(
      new Request("https://mcp.withadi.dev/oauth/authorize", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          response_type: "code",
          client_id: dcr.client_id,
          redirect_uri: "https://chatgpt.com/callback",
          code_challenge: challenge,
          code_challenge_method: "S256",
          resource: "https://mcp.withadi.dev/mcp",
          pairing_code: pair.pairing_code,
        }).toString(),
      }),
      testEnv,
      now,
    );
    const code = new URL(authRes.headers.get("location")!).searchParams.get("code")!;
    const tokens = (await (
      await handleRequest(
        new Request("https://mcp.withadi.dev/oauth/token", {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({
            grant_type: "authorization_code",
            code,
            code_verifier: verifier,
            redirect_uri: "https://chatgpt.com/callback",
            client_id: dcr.client_id,
            resource: "https://mcp.withadi.dev/mcp",
          }).toString(),
        }),
        testEnv,
        now,
      )
    ).json()) as { access_token: string; refresh_token: string };

    // Connect socket 1, then immediately reconnect with socket 2 (triggers close on socket 1)
    const wsRes1 = await handleRequest(
      new Request("https://mcp.withadi.dev/node/connect", {
        headers: { Upgrade: "websocket", Authorization: `Bearer ${pair.node_token}` },
      }),
      testEnv,
      now,
    );
    const ws1 = wsRes1.webSocket!;
    ws1.accept();

    const wsRes2 = await handleRequest(
      new Request("https://mcp.withadi.dev/node/connect", {
        headers: { Upgrade: "websocket", Authorization: `Bearer ${pair.node_token}` },
      }),
      testEnv,
      now + 1,
    );
    const ws2 = wsRes2.webSocket!;
    ws2.accept();

    // Ping/pong auto-response works on socket 2
    const pongPromise = new Promise<string>((resolve) => {
      ws2.addEventListener("message", (evt) => {
        const raw = String(evt.data);
        const frame = JSON.parse(raw) as { type: string; id?: string };
        if (frame.type === "pong") resolve(raw);
        if (frame.type === "rpc_request" && frame.id) {
          ws2.send(
            JSON.stringify({
              type: "rpc_response",
              id: frame.id,
              status: 200,
              body: { jsonrpc: "2.0", id: 99, result: { ok: true } },
            }),
          );
        }
      });
    });
    ws2.send(JSON.stringify({ type: "ping" }));
    expect(JSON.parse(await pongPromise)).toEqual({ type: "pong" });

    // RPC on socket 2 succeeds even as socket 1 closes
    const rpcRes = await handleRequest(
      new Request("https://mcp.withadi.dev/mcp", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${tokens.access_token}`,
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 99, method: "ping" }),
      }),
      testEnv,
      now + 2,
    );
    expect(rpcRes.status).toBe(200);
    ws2.close(1000, "done");

    // Revoking by access_token also marks refresh_tokens.revoked_at
    const rev = await handleRequest(
      new Request("https://mcp.withadi.dev/oauth/revoke", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ token: tokens.access_token }).toString(),
      }),
      testEnv,
      now + 3,
    );
    expect(rev.status).toBe(200);

    const refreshAfter = await handleRequest(
      new Request("https://mcp.withadi.dev/oauth/token", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "refresh_token",
          refresh_token: tokens.refresh_token,
        }).toString(),
      }),
      testEnv,
      now + 4,
    );
    expect(refreshAfter.status).toBe(400);
  });
});

describe("refresh token rotation", () => {
  it("takes a used token for 60 seconds more, so a lost answer does not end the connection", async () => {
    const now = 1_800_010_000;
    const { refresh_token: used } = await connectClient("refresh-lost", now);
    const lost = await refresh(used, now);
    expect(lost.status).toBe(200);

    const retried = await refresh(used, now + 30);
    expect(retried.status).toBe(200);
    const pair = (await retried.json()) as TokenPair;
    const ping = { jsonrpc: "2.0", id: 1, method: "ping" };
    expect((await post("/mcp", ping, now + 30, pair.access_token)).status).toBe(200);

    // Counted from the first use: the one at 30 seconds has not bought it more time.
    expect((await refresh(used, now + 61)).status).toBe(400);
    expect((await refresh(pair.refresh_token, now + 3600)).status).toBe(200);
  });

  it("gives two refreshes at once a pair each, and both go on working", async () => {
    const now = 1_800_011_000;
    const { refresh_token: shared } = await connectClient("refresh-twice", now);
    const answers = await Promise.all([refresh(shared, now), refresh(shared, now)]);
    expect(answers.map((answer) => answer.status)).toEqual([200, 200]);
    for (const answer of answers) {
      const pair = (await answer.json()) as TokenPair;
      expect((await refresh(pair.refresh_token, now + 3600)).status).toBe(200);
    }
  });

  it("refuses the used and the current token of a revoked grant at once", async () => {
    const now = 1_800_012_000;
    const { refresh_token: used } = await connectClient("refresh-revoked", now);
    const { refresh_token: current } = (await (await refresh(used, now)).json()) as TokenPair;
    await post("/oauth/revoke", new URLSearchParams({ token: current }), now + 1);
    expect((await refresh(used, now + 1)).status).toBe(400);
    expect((await refresh(current, now + 1)).status).toBe(400);
  });

  it("leaves the token unused when its successor cannot be stored", async () => {
    const now = 1_800_013_000;
    const { refresh_token: token } = await connectClient("refresh-unstored", now);
    await testEnv.MCP_STATE.prepare(
      `CREATE TRIGGER refuse_refresh_tokens BEFORE INSERT ON refresh_tokens
       BEGIN SELECT RAISE(ABORT, 'no room for another token'); END`,
    ).run();
    try {
      await expect(refresh(token, now)).rejects.toThrow("no room for another token");
    } finally {
      await testEnv.MCP_STATE.prepare("DROP TRIGGER refuse_refresh_tokens").run();
    }
    // An hour is more than a used token has left, so only an unused one gets through.
    expect((await refresh(token, now + 3600)).status).toBe(200);
  });
});

describe("node token lifetime", () => {
  const DAY = 24 * 60 * 60;
  /** The router answers a connect first and does its D1 write after that. */
  const eventually = (check: () => unknown) => vi.waitFor(check, { timeout: 4000 });

  it("lasts for as long as the node goes on connecting, and a year after that", async () => {
    const now = 1_800_020_000;
    const token = await pairNode("node-in-use", now);
    expect(await dial(token, now + 340 * DAY)).toBe(101);

    await eventually(async () => expect(await dial(token, now + 370 * DAY)).toBe(101));
    const pairing = { node_id: "node-in-use" };
    expect((await post("/node/pair", pairing, now + 370 * DAY, token)).status).toBe(200);

    expect(await dial(token, now + (370 + 365) * DAY)).toBe(401);
  });

  it("ends after a year for a node that has not connected since", async () => {
    const now = 1_800_021_000;
    const token = await pairNode("node-away", now);
    expect(await dial(token, now + 366 * DAY)).toBe(401);
    const pairing = { node_id: "node-away" };
    expect((await post("/node/pair", pairing, now + 366 * DAY, token)).status).toBe(401);
    // Being turned away does not count as a connect.
    expect(await dial(token, now + 367 * DAY)).toBe(401);
  });

  it("does not cover a token the router has not signed, however busy the node", async () => {
    const now = 1_800_022_000;
    await pairNode("node-forged", now);
    for (const exp of [now - DAY, now + DAY]) {
      const claims = { typ: "node", node_id: "node-forged", iat: now - 2 * DAY, exp };
      expect(await dial(await signJwt(claims, testEnv.ROUTER_SECRET), now)).toBe(101);
      expect(await dial(await signJwt(claims, "some other secret"), now)).toBe(401);
    }
  });

  it("lets a node connect without waiting for D1, or failing with it", async () => {
    const now = 1_800_023_000;
    const token = await pairNode("node-d1-down", now);
    let failD1!: (reason: Error) => void;
    const answer = new Promise<never>((_, reject) => {
      failD1 = reject;
    });
    const statement = { bind: () => statement, run: () => answer };
    const silent = { prepare: () => statement } as unknown as D1Database;
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(await dial(token, now + DAY, { ...testEnv, MCP_STATE: silent })).toBe(101);
      failD1(new Error("D1 is down"));
      await eventually(() => expect(logged).toHaveBeenCalledOnce());
    } finally {
      logged.mockRestore();
    }
  });

  it("costs a D1 write every 30 days at most, however often the node connects", async () => {
    const now = 1_800_024_000;
    const token = await pairNode("node-reconnecting", now);
    // Its row is just as old, and a connect by the other node must not renew it.
    await pairNode("node-silent", now);
    // Kept, because the row cannot tell a write that changed nothing from one that has yet to land.
    const writes: Promise<D1Result>[] = [];
    const watched = {
      prepare: (sql: string) => ({
        bind: (...values: unknown[]) => ({
          run: () => {
            const write = testEnv.MCP_STATE.prepare(sql)
              .bind(...values)
              .run();
            writes.push(write);
            return write;
          },
        }),
      }),
    } as unknown as D1Database;

    for (const days of [30, 31, 32]) {
      expect(await dial(token, now + days * DAY, { ...testEnv, MCP_STATE: watched })).toBe(101);
      await Promise.all(writes);
    }
    const rowsChanged = (await Promise.all(writes)).map(({ meta }) => meta.changes);
    expect(rowsChanged).toEqual([0, 1, 0]);
  });
});

describe("a node that goes silent", () => {
  const now = 1_800_030_000;
  const realNow = Date.now;
  const sockets: WebSocket[] = [];

  /**
   * Set the shards' clock this far ahead. The runtime times the pings by the real one, so to a shard
   * a ping sent just now is that old.
   */
  const elapse = (seconds: number) =>
    vi.spyOn(Date, "now").mockImplementation(() => realNow() + seconds * 1000);

  afterEach(() => {
    vi.restoreAllMocks();
    for (const socket of sockets.splice(0)) socket.close(1000, "test done");
  });

  /** Put a node on the line that answers as a real one does, until it sleeps. Give it a client. */
  async function bringUp(name: string) {
    const grant = { node_id: `node-${name}`, grant_id: `grant-${name}` };
    const paired = await post("/node/pair", grant, now);
    const { node_token } = (await paired.json()) as { node_token: string };
    const accessToken = await signJwt(
      {
        sub: grant.node_id,
        aud: "https://mcp.withadi.dev/mcp",
        grant_id: grant.grant_id,
        scope: "adi:all",
        exp: now + 3600,
      },
      testEnv.ROUTER_SECRET,
    );
    const shard = testEnv.NODE_SHARD.get(
      testEnv.NODE_SHARD.idFromName(shardNameForNode(grant.node_id, testEnv.SHARD_COUNT)),
    );
    const askShard = (path: string, body: object) =>
      shard.fetch(`https://shard/internal/${path}`, {
        method: "POST",
        body: JSON.stringify({ ...grant, ...body }),
      });
    let asleep = false;
    const fallAsleep = () => {
      asleep = true;
    };
    const dialIn = async () => {
      asleep = false;
      const socket = (await connect(node_token, now)).webSocket!;
      sockets.push(socket);
      socket.addEventListener("message", ({ data }) => {
        if (asleep) return;
        const frame = JSON.parse(String(data)) as { type: string; id: string };
        // Every release does this, even those that never ping by themselves.
        if (frame.type === "ping") socket.send(JSON.stringify({ type: "pong" }));
        if (frame.type !== "rpc_request") return;
        const body = { jsonrpc: "2.0", id: 1, result: {} };
        socket.send(JSON.stringify({ type: "rpc_response", id: frame.id, status: 200, body }));
      });
      return socket;
    };
    /** Send a request as the client. */
    const request = async (method: string, params: object = {}) => {
      const call = { jsonrpc: "2.0", id: 1, method, params };
      const answer = await post("/mcp", call, now, accessToken);
      // Read to the end, because the shard does not hibernate before its answers are.
      return { status: answer.status, body: await answer.json() };
    };
    const callTool = (name: string) => request("tools/call", { name });
    const isOnline = async () => {
      const { result } = (await callTool("adi_nodes_list")).body as {
        result: { structuredContent: { nodes: { online: boolean }[] } };
      };
      return result.structuredContent.nodes[0].online;
    };
    const node = await dialIn();
    return { shard, askShard, node, dialIn, fallAsleep, request, callTool, isOnline };
  }

  function nextEvent(node: WebSocket, type: "message" | "close"): Promise<MessageEvent> {
    return new Promise((resolve) => {
      node.addEventListener(type, (event) => resolve(event as MessageEvent), { once: true });
    });
  }

  /** Ping as a node does every 30 seconds, and wait for the pong. */
  async function ping(node: WebSocket): Promise<void> {
    const pong = nextEvent(node, "message");
    node.send(JSON.stringify({ type: "ping" }));
    await pong;
  }

  it("is offline once three pings are missing", async () => {
    const { node, fallAsleep, isOnline } = await bringUp("asleep");
    await ping(node);
    fallAsleep();
    elapse(85);
    expect(await isOnline()).toBe(true);
    elapse(95);
    expect(await isOnline()).toBe(false);
  });

  it("is offline just as soon when it fell asleep before its first ping", async () => {
    const { fallAsleep, isOnline } = await bringUp("asleep-at-once");
    fallAsleep();
    elapse(85);
    expect(await isOnline()).toBe(true);
    elapse(95);
    expect(await isOnline()).toBe(false);
  });

  it("keeps its connection when it has just woken up, and gets every request", async () => {
    const { node, request } = await bringUp("woken-up");
    await ping(node);
    elapse(600);
    // Its time to answer never runs out, so the answer itself has to end the wait.
    vi.spyOn(globalThis, "setTimeout").mockReturnValue(0);
    // A client opens a chat with these two. For a node that is offline, the router has answers of
    // its own, and then the chat goes without the tools of the node.
    const answers = await Promise.all([request("initialize"), request("tools/list")]);
    const fromNode = { status: 200, body: { jsonrpc: "2.0", id: 1, result: {} } };
    expect(answers).toEqual([fromNode, fromNode]);
  });

  it("is online if it dials again while the router waits for its answer", async () => {
    const { node, dialIn, fallAsleep, isOnline } = await bringUp("redialling");
    fallAsleep();
    elapse(95);
    const asked = nextEvent(node, "message");
    const online = isOnline();
    await asked;
    await dialIn();
    expect(await online).toBe(true);
  });

  it("fails a call within seconds, and is back as soon as it dials again", async () => {
    const { askShard, node, dialIn, fallAsleep, callTool } = await bringUp("asleep-called");
    await ping(node);
    fallAsleep();
    elapse(95);
    const hungUp = nextEvent(node, "close");
    // Straight to the shard: `/mcp` asks it whether the node is online first, and that hangs up too.
    const answer = await askShard("rpc", { body: { id: 7, method: "ping" } });
    expect(answer.status).toBe(503);
    expect(await answer.json()).toMatchObject({ id: 7, error: { code: -32001 } });
    expect(await callTool("adi_status")).toMatchObject({ status: 503 });

    await hungUp;
    await dialIn();
    expect(await callTool("adi_status")).toMatchObject({ status: 200 });
  });

  it("stays online when it never pings, like every node before v1.63.0", async () => {
    const { callTool, isOnline } = await bringUp("never-pings");
    elapse(24 * 60 * 60);
    expect(await isOnline()).toBe(true);
    expect(await callTool("adi_status")).toMatchObject({ status: 200 });
  });

  it("is not silent while it answers calls, and its shard knows that after hibernating", async () => {
    const { node, shard, fallAsleep, callTool, isOnline } = await bringUp("answering");
    await ping(node);
    elapse(80);
    expect(await callTool("adi_status")).toMatchObject({ status: 200 });
    fallAsleep();
    await evictDurableObject(shard);
    elapse(80 + 85);
    expect(await isOnline()).toBe(true);
    elapse(80 + 95);
    expect(await isOnline()).toBe(false);
  });

  it("is still told of a new pairing, in case it wakes up", async () => {
    const { askShard, node } = await bringUp("asleep-paired");
    await ping(node);
    elapse(95);
    const heard = nextEvent(node, "message");
    await askShard("pair-notify", { grant_id: "grant-new" });
    expect(JSON.parse(String((await heard).data))).toMatchObject({ grant_id: "grant-new" });
  });
});

describe("a JSON body that is not an object", () => {
  const now = 1_800_040_000;

  it("is an invalid request to /mcp, and so is an empty batch", async () => {
    const { access_token } = await connectClient("odd-body", now);
    for (const body of [null, 7, "ping", true, []]) {
      const answer = await post("/mcp", body, now, access_token);
      expect(answer.status, JSON.stringify(body)).toBe(400);
      expect(await answer.json()).toEqual({
        jsonrpc: "2.0",
        id: null,
        error: { code: -32600, message: expect.any(String) },
      });
    }
  });

  it("gets the answer to an empty object from the other endpoints when it is null", async () => {
    const token = await pairNode("node-null-body", now);
    for (const path of [
      "/oauth/register",
      "/oauth/token",
      "/oauth/revoke",
      "/node/pair",
      "/grant/invite",
      "/node/join",
      "/grant/nodes/detach",
    ]) {
      const toEmpty = await post(path, {}, now, token);
      const toNull = await post(path, null, now, token);
      expect(toNull.status, path).toBe(toEmpty.status);
      expect(await toNull.text(), path).toBe(await toEmpty.text());
    }
  });
});

describe.each(["pairing code", "one click", "demo password"])(
  "the notice to a node after a sign-in by %s",
  (way) => {
    const now = 1_800_041_000;
    const slug = way.replace(" ", "-");
    const grant = { node_id: `node-${slug}`, grant_id: `grant-${slug}`, label: "Work laptop" };
    const demoEnv: Env = {
      ...testEnv,
      DEMO_REVIEW_USER: "reviewer",
      DEMO_REVIEW_PASS: "demo-pass",
      DEMO_REVIEW_NODE_ID: grant.node_id,
      DEMO_REVIEW_GRANT_ID: grant.grant_id,
    };
    let nodeToken: string;
    beforeAll(async () => {
      nodeToken = await pairNode(grant.node_id, now);
    });

    /** Sign a client in, up to the redirect that carries its code. */
    async function signIn(shards = testEnv.NODE_SHARD): Promise<Response> {
      const bindings = { ...demoEnv, NODE_SHARD: shards };
      const redirect_uri = "https://chatgpt.com/callback";
      const client = { client_name: "Notifier", redirect_uris: [redirect_uri] };
      const registered = await post("/oauth/register", client, now);
      const { client_id } = (await registered.json()) as { client_id: string };
      const consent = {
        response_type: "code",
        client_id,
        redirect_uri,
        code_challenge: "c".repeat(43),
        code_challenge_method: "S256",
      };
      const submit = (fields: Record<string, string>) =>
        post(
          "/oauth/authorize",
          new URLSearchParams({ ...consent, ...fields }),
          now,
          undefined,
          bindings,
        );
      const pair = async (session_id = "") => {
        const paired = await post("/node/pair", { ...grant, session_id }, now, nodeToken);
        return (await paired.json()) as { pairing_code: string; complete_url: string };
      };

      if (way === "demo password") {
        return submit({ username: "reviewer", password: "demo-pass" });
      }
      if (way === "pairing code") {
        return submit({ pairing_code: (await pair()).pairing_code });
      }
      const page = `https://mcp.withadi.dev/oauth/authorize?${new URLSearchParams(consent)}`;
      const shown = await handleRequest(new Request(page), bindings, now);
      const cookie = shown.headers.get("set-cookie")!.split(";")[0];
      const { complete_url } = await pair(cookie.split("=")[1]);
      return handleRequest(new Request(complete_url, { headers: { cookie } }), bindings, now);
    }

    it("tells it who has paired", async () => {
      const node = (await connect(nodeToken, now)).webSocket!;
      const heard = new Promise<MessageEvent>((resolve) => {
        node.addEventListener("message", resolve, { once: true });
      });
      expect((await signIn()).status).toBe(302);
      expect(JSON.parse(String((await heard).data))).toEqual({
        type: "pair_confirmed",
        grant_id: grant.grant_id,
        client: "Notifier",
        label: way === "demo password" ? "OpenAI Review Demo" : grant.label,
        scopes: "adi:all",
      });
      node.close(1000, "test done");
    });

    it("neither holds up the sign-in nor fails it", async () => {
      let failNotice!: (reason: Error) => void;
      const notice = new Promise<never>((_, reject) => {
        failNotice = reject;
      });
      const shards = { idFromName: () => "any", get: () => ({ fetch: () => notice }) };
      const logged = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        const answer = await signIn(shards as unknown as DurableObjectNamespace);
        expect(answer.status).toBe(302);
        expect(new URL(answer.headers.get("location")!).searchParams.get("code")).toBeTruthy();
        failNotice(new Error("the shard is down"));
        await vi.waitFor(() => expect(logged).toHaveBeenCalledOnce(), { timeout: 4000 });
      } finally {
        logged.mockRestore();
      }
    });
  },
);

describe("expired rows", () => {
  const DAY = 24 * 60 * 60;
  const TABLES = [
    "authorize_sessions",
    "auth_codes",
    "pairing_codes",
    "node_join_codes",
    "refresh_tokens",
  ];
  const REQUESTS = [
    "GET /oauth/authorize",
    "POST /node/pair",
    "POST /grant/invite",
    "POST /oauth/token",
  ] as const;
  const db = testEnv.MCP_STATE;

  // The router deletes after it has answered, so the tests keep the promise of every batch.
  const batches: Promise<unknown>[] = [];
  const watched: Env = {
    ...testEnv,
    MCP_STATE: {
      prepare: (sql: string) => db.prepare(sql),
      batch: (statements: D1PreparedStatement[]) => {
        const batch = db.batch(statements);
        batches.push(batch);
        return batch;
      },
    } as unknown as D1Database,
  };
  const batchesDone = () => Promise.all(batches.splice(0));

  // Each test is later than the one before it, whose last delete may still be under way.
  let now = 1_840_000_000;
  beforeEach(async () => {
    now += 100 * DAY;
    await db.batch(TABLES.map((table) => db.prepare(`DELETE FROM ${table}`)));
  });

  /** How many rows of each table have expired. */
  async function expired(): Promise<Record<string, number>> {
    const counts = await db.batch<{ n: number }>(
      TABLES.map((table) =>
        db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE expires_at < ?`).bind(now),
      ),
    );
    return Object.fromEntries(TABLES.map((table, i) => [table, counts[i].results[0].n]));
  }
  const none = Object.fromEntries(TABLES.map((table) => [table, 0]));

  /** Bring in a node and a client. Returns the requests they can add rows with, ready to send. */
  async function newcomers(at: number, bindings = watched) {
    const redirect_uri = "https://chatgpt.com/callback";
    const registered = await post("/oauth/register", { redirect_uris: [redirect_uri] }, at);
    const { client_id } = (await registered.json()) as { client_id: string };
    const consent = new URLSearchParams({
      response_type: "code",
      client_id,
      redirect_uri,
      code_challenge: "c".repeat(43),
      code_challenge_method: "S256",
    });
    const page = `https://mcp.withadi.dev/oauth/authorize?${consent}`;
    const grant = { node_id: `node-${at}`, grant_id: `grant-${at}` };
    const paired = await post("/node/pair", grant, at, undefined, watched);
    const { node_token } = (await paired.json()) as { node_token: string };
    const { refresh_token } = await connectClient(`client-${at}`, at, watched);
    await batchesDone();
    return {
      "GET /oauth/authorize": () => handleRequest(new Request(page), bindings, at),
      "POST /node/pair": () => post("/node/pair", grant, at, node_token, bindings),
      "POST /grant/invite": () => post("/grant/invite", grant, at, node_token, bindings),
      "POST /oauth/token": () => refresh(refresh_token, at, bindings),
    };
  }

  it.each(REQUESTS)("are deleted after the next %s", async (request) => {
    const today = await newcomers(now);
    const past = await newcomers(now - 61 * DAY);
    for (const send of Object.values(past)) await send();
    await batchesDone();
    expect(Object.values(await expired())).not.toContain(0);

    expect((await today[request]()).status).toBe(200);
    await batchesDone();
    expect(await expired()).toEqual(none);
  });

  it("are deleted a few at a time", async () => {
    const { "POST /node/pair": pair } = await newcomers(now);
    await db
      .prepare(
        `INSERT INTO node_join_codes (code, grant_id, created_by_node_id, expires_at)
         WITH RECURSIVE i(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM i WHERE n < 50)
         SELECT 'old-' || n, 'grant-old', 'node-old', ? FROM i`,
      )
      .bind(now - 1)
      .run();
    const left: number[] = [];
    for (let i = 0; i < 3; i++) {
      await pair();
      await batchesDone();
      left.push((await expired()).node_join_codes);
    }
    expect(left).toEqual([30, 10, 0]);
  });

  it("can neither hold up a request nor fail it", async () => {
    let failD1!: (reason: Error) => void;
    const answer = new Promise<never>((_, reject) => {
      failD1 = reject;
    });
    const stuck = {
      prepare: (sql: string) =>
        sql.startsWith("DELETE") ? { bind: () => "a delete" } : db.prepare(sql),
      batch: (statements: unknown[]) =>
        statements.includes("a delete") ? answer : db.batch(statements as D1PreparedStatement[]),
    } as unknown as D1Database;
    const requests = await newcomers(now, { ...testEnv, MCP_STATE: stuck });
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      for (const request of REQUESTS) {
        expect((await requests[request]()).status, request).toBe(200);
      }
      failD1(new Error("D1 is down"));
      const everyFailure = () => expect(logged).toHaveBeenCalledTimes(REQUESTS.length);
      await vi.waitFor(everyFailure, { timeout: 4000 });
    } finally {
      logged.mockRestore();
    }
  });

  it("do not include one in its last second, which still works", async () => {
    const page = await (await newcomers(now - 10 * 60))["GET /oauth/authorize"]();
    const session = page.headers.get("set-cookie")!.split(/[=;]/)[1];
    expect(await expired()).toMatchObject({ auth_codes: 1 });

    await newcomers(now);
    expect(await expired()).toEqual(none);
    const info = new Request(`https://mcp.withadi.dev/oauth/session/${session}`);
    expect((await handleRequest(info, testEnv, now)).status).toBe(200);
  });

  it("do not include a used refresh token with time left, because it can still end the grant", async () => {
    const issued = now - 60 * DAY;
    const { refresh_token: used } = await connectClient(`client-${now}`, issued, watched);
    const answer = await refresh(used, issued, watched);
    const { refresh_token: current } = (await answer.json()) as TokenPair;
    expect(await expired()).toMatchObject({ auth_codes: 1 });

    expect((await refresh(current, now, watched)).status).toBe(200);
    await batchesDone();
    expect(await expired()).toEqual(none);
    await post("/oauth/revoke", new URLSearchParams({ token: used }), now);
    expect((await refresh(current, now)).status).toBe(400);
  });

  it("include the used refresh tokens of a connection that is still in use", async () => {
    let token = (await connectClient(`client-${now}`, now - 90 * DAY, watched)).refresh_token;
    for (const daysAgo of [60, 30, 0]) {
      const answer = await refresh(token, now - daysAgo * DAY, watched);
      token = ((await answer.json()) as TokenPair).refresh_token;
    }
    await batchesDone();
    expect(await expired()).toEqual(none);
    expect((await refresh(token, now)).status).toBe(200);
  });

  it("do not include a pairing code that is all the router has on a node", async () => {
    const node_id = `node-old-${now}`;
    await newcomers(now - DAY);
    await db
      .prepare(
        `INSERT INTO pairing_codes (code, node_id, grant_id, label, scopes, expires_at)
         VALUES ('OLD', ?, 'grant-old', '', '', ?)`,
      )
      .bind(node_id, now - DAY)
      .run();

    await newcomers(now);
    expect(await expired()).toEqual({ ...none, pairing_codes: 1 });
    // Were it gone, this would get somebody else a token for the node.
    expect((await post("/node/pair", { node_id }, now)).status).toBe(401);
  });
});
