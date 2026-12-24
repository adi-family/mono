/**
 * HTTP router for `mcp.withadi.dev` — OAuth 2.1 Authorization Server (RFC 9728 + RFC 8414 +
 * RFC 7591 DCR + PKCE S256 + RFC 8707 resource indicators + RFC 9207 issuer identification) and
 * Streamable HTTP `/mcp` gateway forwarding RPC frames to sharded hibernatable Durable Objects.
 */
import { waitUntil } from "cloudflare:workers";
import {
  randomPairingCode,
  randomToken,
  sha256Base64url,
  signJwt,
  timingSafeEqual,
  verifyJwt,
  verifyPkceS256,
} from "./crypto";
import type { NotifyPairRequest } from "./shard";
import {
  canonicalResourceUrl,
  canonicalRouterUrl,
  shardNameForNode,
  type AccessTokenClaims,
  type Env,
  type NodeTokenClaims,
} from "./types";

const PAIRING_TTL_SECS = 10 * 60;
const JOIN_CODE_TTL_SECS = 15 * 60;
const AUTH_CODE_TTL_SECS = 5 * 60;
const ACCESS_TOKEN_TTL_SECS = 60 * 60;
const REFRESH_TOKEN_TTL_SECS = 60 * 24 * 60 * 60;
/**
 * How long a refresh token goes on working after its first use. When the answer to that use is
 * lost, or two refreshes start at once, it is the only token the client has to come back with.
 */
const REFRESH_GRACE_SECS = 60;
const NODE_TOKEN_TTL_SECS = 365 * 24 * 60 * 60;
/**
 * How old `nodes.updated_at` has to be before a connect renews it. Nodes reconnect often, and hardly
 * any of those connects should cost a D1 write.
 */
const NODE_SEEN_RENEW_SECS = 30 * 24 * 60 * 60;
/**
 * How many expired rows a request deletes from each table at most. More than the one it adds, so that
 * a backlog shrinks, and few enough that the requests after it do not have to wait for D1.
 */
const EXPIRED_ROWS_PER_REQUEST = 20;

const READ_ONLY_CAP_SCOPES = [
  "status:read",
  "knowledge:read",
  "tasks:read",
  "agents:read",
] as const;
const ALL_CAP_SCOPES = [
  "status:read",
  "knowledge:read",
  "knowledge:write",
  "tasks:read",
  "tasks:write",
  "agents:read",
  "agents:chat",
  "agents:stop",
] as const;

const SUPPORTED_SCOPES = ["adi:all", "adi:read", ...ALL_CAP_SCOPES, "offline_access"];

export async function handleRequest(
  request: Request,
  env: Env,
  now = Math.floor(Date.now() / 1000),
): Promise<Response> {
  const url = new URL(request.url);
  const path = url.pathname;

  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: corsHeaders() });
  }

  if (request.method === "GET" && (path === "/" || path === "/health")) {
    return withCors(
      Response.json({
        ok: true,
        service: "adi-mcp-router",
        resource: canonicalResourceUrl(env, request),
      }),
    );
  }

  // OpenAI ChatGPT Apps Directory domain-ownership challenge.
  if (request.method === "GET" && path === "/.well-known/openai-apps-challenge") {
    const token = env.OPENAI_APPS_CHALLENGE?.trim();
    if (!token) return new Response("not configured", { status: 404 });
    return new Response(token, {
      status: 200,
      headers: { "content-type": "text/plain; charset=utf-8" },
    });
  }

  // RFC 9728 — OAuth 2.0 Protected Resource Metadata (both root and /mcp suffix forms).
  if (
    request.method === "GET" &&
    (path === "/.well-known/oauth-protected-resource" ||
      path === "/.well-known/oauth-protected-resource/mcp")
  ) {
    const origin = canonicalRouterUrl(env, request);
    const resource = canonicalResourceUrl(env, request);
    return withCors(
      Response.json({
        resource,
        authorization_servers: [origin],
        bearer_methods_supported: ["header"],
        scopes_supported: SUPPORTED_SCOPES,
      }),
    );
  }

  // RFC 8414 — OAuth 2.0 Authorization Server Metadata.
  if (request.method === "GET" && path === "/.well-known/oauth-authorization-server") {
    const origin = canonicalRouterUrl(env, request);
    return withCors(
      Response.json({
        issuer: origin,
        authorization_endpoint: `${origin}/oauth/authorize`,
        token_endpoint: `${origin}/oauth/token`,
        registration_endpoint: `${origin}/oauth/register`,
        revocation_endpoint: `${origin}/oauth/revoke`,
        response_types_supported: ["code"],
        grant_types_supported: ["authorization_code", "refresh_token"],
        code_challenge_methods_supported: ["S256"],
        token_endpoint_auth_methods_supported: ["none"],
        scopes_supported: SUPPORTED_SCOPES,
        authorization_response_iss_parameter_supported: true,
        client_id_metadata_document_supported: true,
      }),
    );
  }

  if (request.method === "POST" && path === "/oauth/register") {
    return withCors(await handleDcrRegister(request, env, now));
  }
  if (path === "/oauth/authorize" && request.method === "GET") {
    return await handleAuthorizeGet(request, env, now);
  }
  if (path === "/oauth/authorize" && request.method === "POST") {
    return await handleAuthorizePost(request, env, now);
  }
  if (path === "/oauth/authorize/complete" && request.method === "GET") {
    return await handleAuthorizeComplete(request, env, now);
  }
  if (path.startsWith("/oauth/session/") && request.method === "GET") {
    const sessionId = decodeURIComponent(path.slice("/oauth/session/".length));
    return await handleSessionInfo(sessionId, env, now);
  }
  if (request.method === "POST" && path === "/oauth/token") {
    return withCors(await handleToken(request, env, now));
  }
  if (request.method === "POST" && path === "/oauth/revoke") {
    return withCors(await handleRevoke(request, env, now));
  }

  // Local & headless remote ADI node pairing, multi-node join, and WebSocket tunnel routes.
  if (request.method === "POST" && path === "/node/pair") {
    return await handleNodePair(request, env, now);
  }
  if (request.method === "POST" && path === "/grant/invite") {
    return await handleGrantInvite(request, env, now);
  }
  if (request.method === "POST" && path === "/node/join") {
    return await handleNodeJoin(request, env, now);
  }
  if (request.method === "GET" && path === "/grant/nodes") {
    return await handleGrantNodes(request, env, now);
  }
  if (request.method === "POST" && path === "/grant/nodes/detach") {
    return await handleGrantNodeDetach(request, env, now);
  }
  if (request.method === "GET" && path === "/node/connect") {
    return await handleNodeConnect(request, env, now);
  }

  // Streamable HTTP MCP endpoint.
  if (path === "/mcp") {
    return withCors(await handleMcp(request, env, now));
  }

  return withCors(Response.json({ error: "not_found" }, { status: 404 }));
}

function corsHeaders(): HeadersInit {
  return {
    "access-control-allow-origin": "*",
    "access-control-allow-methods": "GET, POST, DELETE, OPTIONS",
    "access-control-allow-headers": "Authorization, Content-Type, Accept, Mcp-Session-Id",
  };
}

function withCors(response: Response): Response {
  const headers = new Headers(response.headers);
  for (const [k, v] of Object.entries(corsHeaders())) {
    if (!headers.has(k)) headers.set(k, v);
  }
  return new Response(response.body, { status: response.status, headers });
}

function oauthError(code: string, description: string, status = 400): Response {
  return Response.json({ error: code, error_description: description }, { status });
}

/** The fields of a JSON body. `null` is valid JSON as well, and is taken to have none. */
async function jsonFields<T extends object>(request: Request): Promise<T> {
  return ((await request.json()) ?? {}) as T;
}

function isValidRedirectUri(uri: string): boolean {
  try {
    const parsed = new URL(uri);
    if (parsed.protocol === "https:") return true;
    // RFC 8252 permits loopback http redirects for native/dev clients.
    return (
      parsed.protocol === "http:" &&
      (parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost")
    );
  } catch {
    return false;
  }
}

/**
 * Delete some of the rows that have expired. The worker has no cron trigger, so this runs in the
 * background of the requests that can add rows over and over: opening the sign-in page, pairing or
 * inviting a node, refreshing a token. A sign-in's codes and first token follow from those.
 *
 * A used refresh token stays until it expires, although it is refused long before that.
 * `handleRevoke` still finds the grant by it, and a client whose token somebody else was first to use
 * has no newer one to end the connection with. After that it goes even when its grant is in use,
 * because that may go on for years and add a token every hour.
 *
 * Clients stay for good. One that registered long ago may come back to sign in, and with the rows of
 * its last sign-in deleted, nothing tells it from one that never has.
 */
async function deleteExpired(env: Env, now: number): Promise<void> {
  const expired = (table: string, condition = "") =>
    env.MCP_STATE.prepare(
      `DELETE FROM ${table} WHERE rowid IN
         (SELECT rowid FROM ${table} WHERE expires_at < ? ${condition} LIMIT ?)`,
    ).bind(now, EXPIRED_ROWS_PER_REQUEST);
  try {
    await env.MCP_STATE.batch([
      expired("authorize_sessions"),
      expired("auth_codes"),
      // For a node older than the `nodes` table, its pairing code can be all that `isNodeRegistered`
      // finds. Without it, anybody could claim the node's id.
      expired(
        "pairing_codes",
        "AND EXISTS (SELECT 1 FROM nodes WHERE nodes.node_id = pairing_codes.node_id)",
      ),
      expired("node_join_codes"),
      expired("refresh_tokens"),
    ]);
  } catch (error) {
    console.error("cannot delete expired rows:", error);
  }
}

async function handleDcrRegister(request: Request, env: Env, now: number): Promise<Response> {
  let body: { client_name?: unknown; redirect_uris?: unknown };
  try {
    body = await jsonFields<typeof body>(request);
  } catch {
    return oauthError("invalid_client_metadata", "body must be JSON");
  }
  if (!Array.isArray(body.redirect_uris) || body.redirect_uris.length === 0) {
    return oauthError("invalid_redirect_uri", "redirect_uris must be a non-empty array");
  }
  const redirectUris: string[] = [];
  for (const raw of body.redirect_uris) {
    if (typeof raw !== "string" || !isValidRedirectUri(raw)) {
      return oauthError("invalid_redirect_uri", `unsupported redirect_uri: ${String(raw)}`);
    }
    redirectUris.push(raw);
  }
  const clientName =
    typeof body.client_name === "string" && body.client_name.trim()
      ? body.client_name.trim().slice(0, 120)
      : "MCP Client";
  const clientId = `dcr_${randomToken(18)}`;
  await env.MCP_STATE.prepare(
    "INSERT INTO dcr_clients (client_id, client_name, redirect_uris, created_at) VALUES (?, ?, ?, ?)",
  )
    .bind(clientId, clientName, JSON.stringify(redirectUris), now)
    .run();

  return Response.json(
    {
      client_id: clientId,
      client_name: clientName,
      redirect_uris: redirectUris,
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
      client_id_issued_at: now,
    },
    { status: 201 },
  );
}

interface ResolvedClient {
  clientId: string;
  clientName: string;
  redirectUris: string[];
}

async function resolveClient(clientId: string, env: Env): Promise<ResolvedClient | null> {
  // 1. Dynamic Client Registration lookup in D1.
  const row = await env.MCP_STATE.prepare(
    "SELECT client_id, client_name, redirect_uris FROM dcr_clients WHERE client_id = ?",
  )
    .bind(clientId)
    .first<{ client_id: string; client_name: string; redirect_uris: string }>();
  if (row) {
    return {
      clientId: row.client_id,
      clientName: row.client_name,
      redirectUris: JSON.parse(row.redirect_uris) as string[],
    };
  }

  // 2. Client ID Metadata Document (CIMD — ChatGPT's preferred client identification).
  if (clientId.startsWith("https://")) {
    try {
      const resp = await fetch(clientId, { headers: { accept: "application/json" } });
      if (!resp.ok) return null;
      const doc = (await resp.json()) as {
        client_id?: string;
        client_name?: string;
        redirect_uris?: string[];
      };
      if (doc.client_id !== clientId || !Array.isArray(doc.redirect_uris)) return null;
      return {
        clientId,
        clientName: doc.client_name ?? new URL(clientId).hostname,
        redirectUris: doc.redirect_uris.filter(isValidRedirectUri),
      };
    } catch {
      return null;
    }
  }
  return null;
}

interface AuthorizeParams {
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  state: string;
  scope: string;
  resource: string;
}

async function validateAuthorizeParams(
  params: URLSearchParams,
  request: Request,
  env: Env,
): Promise<
  { ok: true; data: AuthorizeParams; client: ResolvedClient } | { ok: false; resp: Response }
> {
  const responseType = params.get("response_type");
  const clientId = params.get("client_id")?.trim() ?? "";
  const redirectUri = params.get("redirect_uri")?.trim() ?? "";
  const codeChallenge = params.get("code_challenge")?.trim() ?? "";
  const challengeMethod = params.get("code_challenge_method")?.trim() ?? "";
  const state = params.get("state") ?? "";
  const scope = params.get("scope")?.trim() || "adi:all";
  const expectedResource = canonicalResourceUrl(env, request);
  const resource = (params.get("resource")?.trim() || expectedResource).replace(/\/+$/, "");

  if (responseType !== "code") {
    return {
      ok: false,
      resp: oauthError("unsupported_response_type", "only response_type=code is supported"),
    };
  }
  if (!clientId || !redirectUri) {
    return {
      ok: false,
      resp: oauthError("invalid_request", "client_id and redirect_uri are required"),
    };
  }
  if (challengeMethod !== "S256" || !codeChallenge) {
    return {
      ok: false,
      resp: oauthError("invalid_request", "PKCE S256 code_challenge is required"),
    };
  }
  if (resource !== expectedResource) {
    return {
      ok: false,
      resp: oauthError("invalid_target", `resource must equal ${expectedResource}`),
    };
  }

  const client = await resolveClient(clientId, env);
  if (!client) {
    return { ok: false, resp: oauthError("unauthorized_client", "unknown client_id") };
  }
  if (!client.redirectUris.includes(redirectUri)) {
    return {
      ok: false,
      resp: oauthError("invalid_request", "redirect_uri is not registered for this client"),
    };
  }

  return {
    ok: true,
    client,
    data: { clientId, redirectUri, codeChallenge, state, scope, resource },
  };
}

const SESSION_COOKIE_NAME = "adi_oauth_sess";

function parseCookie(header: string | null, name: string): string | null {
  if (!header) return null;
  for (const part of header.split(";")) {
    const idx = part.indexOf("=");
    if (idx < 0) continue;
    const k = part.slice(0, idx).trim();
    if (k === name) return decodeURIComponent(part.slice(idx + 1).trim());
  }
  return null;
}

function sessionCookieHeader(value: string, maxAge: number): string {
  return `${SESSION_COOKIE_NAME}=${encodeURIComponent(value)}; HttpOnly; Secure; SameSite=Lax; Path=/oauth/authorize; Max-Age=${maxAge}`;
}

async function handleAuthorizeGet(request: Request, env: Env, now: number): Promise<Response> {
  const url = new URL(request.url);
  const checked = await validateAuthorizeParams(url.searchParams, request, env);
  if (!checked.ok) return checked.resp;

  const { data, client } = checked;
  const sessionId = `sess_${randomToken(24)}`;
  await env.MCP_STATE.prepare(
    `INSERT INTO authorize_sessions
      (id, client_id, client_name, redirect_uri, code_challenge, state, scope, resource, expires_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(
      sessionId,
      data.clientId,
      client.clientName,
      data.redirectUri,
      data.codeChallenge,
      data.state,
      data.scope,
      data.resource,
      now + PAIRING_TTL_SECS,
    )
    .run();
  waitUntil(deleteExpired(env, now));

  const html = renderConsentPage(client.clientName, data, {
    sessionId,
    demoEnabled: hasDemoReviewConfig(env),
    localAppUrl: env.LOCAL_APP_URL,
  });
  return new Response(html, {
    status: 200,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "set-cookie": sessionCookieHeader(sessionId, PAIRING_TTL_SECS),
    },
  });
}

async function handleSessionInfo(sessionId: string, env: Env, now: number): Promise<Response> {
  const cleanId = sessionId.trim();
  if (!cleanId) {
    return Response.json({ error: "missing session id" }, { status: 400 });
  }
  const row = await env.MCP_STATE.prepare(
    `SELECT id, client_name, redirect_uri, state, scope, approved_node_id, expires_at, consumed_at
     FROM authorize_sessions WHERE id = ?`,
  )
    .bind(cleanId)
    .first<{
      id: string;
      client_name: string;
      redirect_uri: string;
      state: string;
      scope: string;
      approved_node_id: string | null;
      expires_at: number;
      consumed_at: number | null;
    }>();

  if (!row || row.consumed_at !== null || row.expires_at < now) {
    return Response.json({ error: "authorization session not found or expired" }, { status: 404 });
  }

  let redirectHost = "";
  try {
    redirectHost = new URL(row.redirect_uri).hostname;
  } catch {
    redirectHost = "";
  }

  return Response.json(
    {
      session_id: row.id,
      client_name: row.client_name,
      redirect_host: redirectHost,
      redirect_uri: row.redirect_uri,
      state: row.state,
      scope: row.scope,
      expires_in: Math.max(0, row.expires_at - now),
      approved: row.approved_node_id !== null,
    },
    { status: 200, headers: { "cache-control": "no-store" } },
  );
}

function expandCapabilityScopes(raw: string | null | undefined): {
  caps: Set<string>;
  offlineAccess: boolean;
} {
  const caps = new Set<string>();
  let offlineAccess = false;
  for (const tok of (raw ?? "").split(/[\s,]+/)) {
    const clean = tok.trim();
    if (!clean) continue;
    if (clean === "offline_access") {
      offlineAccess = true;
    } else if (clean === "adi:all" || clean === "mcp:all") {
      for (const c of ALL_CAP_SCOPES) caps.add(c);
    } else if (clean === "adi:read" || clean === "mcp:read") {
      for (const c of READ_ONLY_CAP_SCOPES) caps.add(c);
    } else if ((ALL_CAP_SCOPES as readonly string[]).includes(clean)) {
      caps.add(clean);
    }
  }
  return { caps, offlineAccess };
}

/**
 * Compute the **intersection** of what the user's node approved (`nodeScopes`) and what the OAuth
 * client requested (`requestedScopes`), so read-only approvals can never be widened back to
 * `adi:all`. If the client sent no ADI capability scopes (e.g. only `offline_access` or unknown
 * vendor scopes), the user's approved node scopes apply.
 */
function mergeGrantedScopes(
  nodeScopes: string | null | undefined,
  requestedScopes: string | null | undefined,
): string {
  const node = expandCapabilityScopes(nodeScopes);
  const req = expandCapabilityScopes(requestedScopes);

  const effectiveCaps =
    req.caps.size === 0
      ? [...ALL_CAP_SCOPES].filter((c) => node.caps.has(c))
      : [...ALL_CAP_SCOPES].filter((c) => node.caps.has(c) && req.caps.has(c));

  const out: string[] = [];
  if (effectiveCaps.length === ALL_CAP_SCOPES.length) {
    out.push("adi:all");
  } else if (effectiveCaps.length > 0) {
    out.push(...effectiveCaps);
  } else {
    // Non-empty sentinel so downstream `with_scope_intersection` parses to an empty capability set
    // rather than treating an empty string as "unconstrained".
    out.push("none");
  }
  if (req.offlineAccess || node.offlineAccess) {
    out.push("offline_access");
  }
  return out.join(" ");
}

/**
 * Tell a node that a client has paired with it, so that it shows the grant as connected. Callers do
 * not await this: the pairing is on file by then and its one-time code used up, so a shard that is
 * down or stuck must not cost the user the sign-in.
 */
async function notifyPaired(env: Env, notice: NotifyPairRequest): Promise<void> {
  try {
    const shard = env.NODE_SHARD.get(
      env.NODE_SHARD.idFromName(shardNameForNode(notice.node_id, env.SHARD_COUNT)),
    );
    await shard.fetch("https://shard/internal/pair-notify", {
      method: "POST",
      body: JSON.stringify(notice),
    });
  } catch (error) {
    console.error("cannot tell a node that a client has paired with it:", error);
  }
}

async function handleAuthorizeComplete(request: Request, env: Env, now: number): Promise<Response> {
  const url = new URL(request.url);
  const sessionId = url.searchParams.get("session")?.trim() ?? "";
  if (!sessionId) {
    return renderErrorPage(
      "Missing session",
      "Missing authorization session ID. Please start again from your AI app.",
      400,
    );
  }
  const cookieSession = parseCookie(request.headers.get("cookie"), SESSION_COOKIE_NAME);
  if (!cookieSession || cookieSession !== sessionId) {
    return renderErrorPage(
      "Browser session mismatch",
      "For your security, approval must complete in the same browser where you clicked Connect. Please return to ChatGPT or Claude and try connecting again.",
      403,
    );
  }

  const row = await env.MCP_STATE.prepare(
    `SELECT id, client_id, client_name, redirect_uri, code_challenge, state, scope, resource,
            approved_node_id, approved_grant_id, approved_label, approved_scopes,
            expires_at, consumed_at
     FROM authorize_sessions WHERE id = ?`,
  )
    .bind(sessionId)
    .first<{
      id: string;
      client_id: string;
      client_name: string;
      redirect_uri: string;
      code_challenge: string;
      state: string;
      scope: string;
      resource: string;
      approved_node_id: string | null;
      approved_grant_id: string | null;
      approved_label: string | null;
      approved_scopes: string | null;
      expires_at: number;
      consumed_at: number | null;
    }>();

  if (!row || row.consumed_at !== null || row.expires_at < now) {
    return renderErrorPage(
      "Authorization expired",
      "This connection request expired or was already used. Please click Connect again in your AI app.",
      400,
    );
  }
  if (!row.approved_node_id || !row.approved_grant_id) {
    return renderErrorPage(
      "Not approved yet",
      "Your local ADI app has not approved this request yet. Return to ADI and click Approve.",
      400,
    );
  }

  const consumed = await env.MCP_STATE.prepare(
    "UPDATE authorize_sessions SET consumed_at = ? WHERE id = ? AND consumed_at IS NULL",
  )
    .bind(now, row.id)
    .run();
  if ((consumed.meta.changes ?? 0) === 0) {
    return renderErrorPage("Already used", "This connection request was already completed.", 400);
  }

  const authCode = randomToken(32);
  const effectiveScopes = mergeGrantedScopes(row.approved_scopes, row.scope);
  await env.MCP_STATE.prepare(
    `INSERT INTO auth_codes
      (code, client_id, redirect_uri, code_challenge, resource, node_id, grant_id, scopes, expires_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(
      authCode,
      row.client_id,
      row.redirect_uri,
      row.code_challenge,
      row.resource,
      row.approved_node_id,
      row.approved_grant_id,
      effectiveScopes,
      now + AUTH_CODE_TTL_SECS,
    )
    .run();

  waitUntil(
    notifyPaired(env, {
      node_id: row.approved_node_id,
      grant_id: row.approved_grant_id,
      client: row.client_name,
      label: row.approved_label ?? row.client_name,
      scopes: effectiveScopes,
    }),
  );

  const target = new URL(row.redirect_uri);
  target.searchParams.set("code", authCode);
  if (row.state) target.searchParams.set("state", row.state);
  target.searchParams.set("iss", canonicalRouterUrl(env, request));

  return new Response(null, {
    status: 302,
    headers: {
      location: target.toString(),
      "cache-control": "no-store",
      "referrer-policy": "no-referrer",
      "set-cookie": sessionCookieHeader("", 0),
    },
  });
}

function hasDemoReviewConfig(env: Env): boolean {
  return Boolean(
    env.DEMO_REVIEW_USER?.trim() &&
    env.DEMO_REVIEW_PASS?.trim() &&
    env.DEMO_REVIEW_NODE_ID?.trim() &&
    env.DEMO_REVIEW_GRANT_ID?.trim(),
  );
}

async function constantTimeSecretMatch(candidate: string, expected: string): Promise<boolean> {
  const [a, b] = await Promise.all([sha256Base64url(candidate), sha256Base64url(expected)]);
  return timingSafeEqual(a, b);
}

async function handleAuthorizePost(request: Request, env: Env, now: number): Promise<Response> {
  const form = new URLSearchParams(await request.text());
  const checked = await validateAuthorizeParams(form, request, env);
  if (!checked.ok) return checked.resp;

  const { data, client } = checked;
  const authMode = (form.get("auth_mode") ?? "").trim().toLowerCase();
  const demoEnabled = hasDemoReviewConfig(env);
  const preservedSessionId =
    form.get("session_id")?.trim() ||
    parseCookie(request.headers.get("cookie"), SESSION_COOKIE_NAME) ||
    undefined;

  if (authMode === "demo" || (form.get("username")?.trim() && !form.get("pairing_code")?.trim())) {
    if (!demoEnabled) {
      return new Response(
        renderConsentPage(client.clientName, data, {
          sessionId: preservedSessionId,
          errorMsg: "Demo sign-in is not configured on this server.",
          demoEnabled: false,
          localAppUrl: env.LOCAL_APP_URL,
        }),
        { status: 403, headers: { "content-type": "text/html; charset=utf-8" } },
      );
    }
    const username = (form.get("username") ?? "").trim().toLowerCase();
    const password = form.get("password") ?? "";
    const expectedUser = env.DEMO_REVIEW_USER!.trim().toLowerCase();
    const expectedPass = env.DEMO_REVIEW_PASS!;
    const userOk = await constantTimeSecretMatch(username, expectedUser);
    const passOk = await constantTimeSecretMatch(password, expectedPass);
    if (!userOk || !passOk) {
      return new Response(
        renderConsentPage(client.clientName, data, {
          sessionId: preservedSessionId,
          errorMsg: "Invalid demo username or password.",
          demoEnabled: true,
          openSection: "demo",
          localAppUrl: env.LOCAL_APP_URL,
        }),
        { status: 401, headers: { "content-type": "text/html; charset=utf-8" } },
      );
    }

    const demoNodeId = env.DEMO_REVIEW_NODE_ID!.trim();
    const demoGrantId = env.DEMO_REVIEW_GRANT_ID!.trim();
    const effectiveScopes = mergeGrantedScopes("adi:all", data.scope);

    await env.MCP_STATE.prepare(
      `INSERT INTO grant_nodes (grant_id, node_id, node_name, is_default, added_at, revoked_at)
       VALUES (?, ?, 'adi-demo', 1, ?, NULL)
       ON CONFLICT(grant_id, node_id) DO UPDATE SET node_name = 'adi-demo', revoked_at = NULL`,
    )
      .bind(demoGrantId, demoNodeId, now)
      .run();

    const authCode = randomToken(32);
    await env.MCP_STATE.prepare(
      `INSERT INTO auth_codes
        (code, client_id, redirect_uri, code_challenge, resource, node_id, grant_id, scopes, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
      .bind(
        authCode,
        data.clientId,
        data.redirectUri,
        data.codeChallenge,
        data.resource,
        demoNodeId,
        demoGrantId,
        effectiveScopes,
        now + AUTH_CODE_TTL_SECS,
      )
      .run();

    waitUntil(
      notifyPaired(env, {
        node_id: demoNodeId,
        grant_id: demoGrantId,
        client: client.clientName,
        label: "OpenAI Review Demo",
        scopes: effectiveScopes,
      }),
    );

    const target = new URL(data.redirectUri);
    target.searchParams.set("code", authCode);
    if (data.state) target.searchParams.set("state", data.state);
    target.searchParams.set("iss", canonicalRouterUrl(env, request));
    return Response.redirect(target.toString(), 302);
  }

  const rawCode = (form.get("pairing_code") ?? "").trim().toUpperCase();
  const pairing = await env.MCP_STATE.prepare(
    "SELECT code, node_id, grant_id, label, scopes, expires_at, consumed_at FROM pairing_codes WHERE code = ?",
  )
    .bind(rawCode)
    .first<{
      code: string;
      node_id: string;
      grant_id: string;
      label: string;
      scopes: string;
      expires_at: number;
      consumed_at: number | null;
    }>();

  if (!pairing || pairing.consumed_at !== null || pairing.expires_at < now) {
    return new Response(
      renderConsentPage(client.clientName, data, {
        sessionId: preservedSessionId,
        errorMsg:
          "That pairing code is invalid or expired. Generate a fresh code in your local ADI app.",
        demoEnabled,
        openSection: "pairing",
        localAppUrl: env.LOCAL_APP_URL,
      }),
      { status: 400, headers: { "content-type": "text/html; charset=utf-8" } },
    );
  }

  // Mark pairing code consumed atomically.
  const consumed = await env.MCP_STATE.prepare(
    "UPDATE pairing_codes SET consumed_at = ? WHERE code = ? AND consumed_at IS NULL",
  )
    .bind(now, pairing.code)
    .run();
  if ((consumed.meta.changes ?? 0) === 0) {
    return oauthError("invalid_grant", "pairing code was already used");
  }

  const authCode = randomToken(32);
  const effectiveScopes = mergeGrantedScopes(pairing.scopes, data.scope);
  await env.MCP_STATE.prepare(
    `INSERT INTO auth_codes
      (code, client_id, redirect_uri, code_challenge, resource, node_id, grant_id, scopes, expires_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(
      authCode,
      data.clientId,
      data.redirectUri,
      data.codeChallenge,
      data.resource,
      pairing.node_id,
      pairing.grant_id,
      effectiveScopes,
      now + AUTH_CODE_TTL_SECS,
    )
    .run();

  waitUntil(
    notifyPaired(env, {
      node_id: pairing.node_id,
      grant_id: pairing.grant_id,
      client: client.clientName,
      label: pairing.label,
      scopes: effectiveScopes,
    }),
  );

  const target = new URL(data.redirectUri);
  target.searchParams.set("code", authCode);
  if (data.state) target.searchParams.set("state", data.state);
  // RFC 9207 issuer identification prevents authorization-server mix-up attacks.
  target.searchParams.set("iss", canonicalRouterUrl(env, request));

  return Response.redirect(target.toString(), 302);
}

async function handleToken(request: Request, env: Env, now: number): Promise<Response> {
  const ct = request.headers.get("content-type") ?? "";
  const form = ct.includes("application/json")
    ? new URLSearchParams(Object.entries(await jsonFields<Record<string, string>>(request)))
    : new URLSearchParams(await request.text());

  const grantType = form.get("grant_type") ?? "";
  const origin = canonicalRouterUrl(env, request);
  const expectedResource = canonicalResourceUrl(env, request);

  if (grantType === "authorization_code") {
    const code = form.get("code")?.trim() ?? "";
    const verifier = form.get("code_verifier")?.trim() ?? "";
    const redirectUri = form.get("redirect_uri")?.trim() ?? "";
    const clientId = form.get("client_id")?.trim() ?? "";
    const resource = (form.get("resource")?.trim() || expectedResource).replace(/\/+$/, "");

    if (!code || !verifier || !redirectUri) {
      return oauthError("invalid_request", "code, code_verifier, and redirect_uri are required");
    }

    const row = await env.MCP_STATE.prepare(
      `SELECT code, client_id, redirect_uri, code_challenge, resource, node_id, grant_id, scopes, expires_at, consumed_at
       FROM auth_codes WHERE code = ?`,
    )
      .bind(code)
      .first<{
        code: string;
        client_id: string;
        redirect_uri: string;
        code_challenge: string;
        resource: string;
        node_id: string;
        grant_id: string;
        scopes: string;
        expires_at: number;
        consumed_at: number | null;
      }>();

    if (!row || row.consumed_at !== null || row.expires_at < now) {
      return oauthError("invalid_grant", "authorization code is invalid or expired");
    }
    if (clientId && row.client_id !== clientId) {
      return oauthError("invalid_grant", "client_id mismatch");
    }
    if (row.redirect_uri !== redirectUri) {
      return oauthError("invalid_grant", "redirect_uri mismatch");
    }
    if (row.resource !== resource) {
      return oauthError("invalid_target", "resource indicator mismatch");
    }
    if (!(await verifyPkceS256(verifier, row.code_challenge))) {
      return oauthError("invalid_grant", "PKCE verification failed");
    }

    const consumed = await env.MCP_STATE.prepare(
      "UPDATE auth_codes SET consumed_at = ? WHERE code = ? AND consumed_at IS NULL",
    )
      .bind(now, code)
      .run();
    if ((consumed.meta.changes ?? 0) === 0) {
      return oauthError("invalid_grant", "authorization code was already used");
    }

    const pair = await prepareTokenPair(env, origin, {
      nodeId: row.node_id,
      grantId: row.grant_id,
      clientId: row.client_id,
      resource: row.resource,
      scope: row.scopes,
      now,
    });
    await pair.insert.run();
    return pair.response;
  }

  if (grantType === "refresh_token") {
    const rawRefresh = form.get("refresh_token")?.trim() ?? "";
    if (!rawRefresh) {
      return oauthError("invalid_request", "refresh_token is required");
    }
    const hash = await sha256Base64url(rawRefresh);
    const row = await env.MCP_STATE.prepare(
      `SELECT token_hash, client_id, resource, node_id, grant_id, scopes, expires_at, revoked_at
       FROM refresh_tokens WHERE token_hash = ?`,
    )
      .bind(hash)
      .first<{
        token_hash: string;
        client_id: string;
        resource: string;
        node_id: string;
        grant_id: string;
        scopes: string;
        expires_at: number;
        revoked_at: number | null;
      }>();

    // Revoking a grant stamps `revoked_at` as well, and within the grace such a token gets past
    // this check. The lookup after it is what refuses it.
    if (
      !row ||
      row.expires_at < now ||
      (row.revoked_at !== null && now - row.revoked_at > REFRESH_GRACE_SECS)
    ) {
      return oauthError("invalid_grant", "refresh_token is invalid, expired, or revoked");
    }
    const revoked = await env.MCP_STATE.prepare(
      "SELECT grant_id FROM revoked_grants WHERE grant_id = ?",
    )
      .bind(row.grant_id)
      .first();
    if (revoked) {
      return oauthError("invalid_grant", "grant has been revoked");
    }

    const pair = await prepareTokenPair(env, origin, {
      nodeId: row.node_id,
      grantId: row.grant_id,
      clientId: row.client_id,
      resource: row.resource,
      scope: row.scopes,
      now,
    });
    // Rotate on every use. A batch is one transaction, so when the new token cannot be stored the
    // old one stays unused. A repeated use matches no row in the UPDATE, on purpose: the grace
    // counts from the first.
    await env.MCP_STATE.batch([
      env.MCP_STATE.prepare(
        "UPDATE refresh_tokens SET revoked_at = ? WHERE token_hash = ? AND revoked_at IS NULL",
      ).bind(now, hash),
      pair.insert,
    ]);
    waitUntil(deleteExpired(env, now));
    return pair.response;
  }

  return oauthError("unsupported_grant_type", `unsupported grant_type: ${grantType}`);
}

/**
 * A new token pair: the answer that carries it, and the statement that puts its refresh token on
 * file. The caller runs `insert` before it returns `response`.
 */
async function prepareTokenPair(
  env: Env,
  issuer: string,
  input: {
    nodeId: string;
    grantId: string;
    clientId: string;
    resource: string;
    scope: string;
    now: number;
  },
): Promise<{ insert: D1PreparedStatement; response: Response }> {
  const claims: AccessTokenClaims = {
    iss: issuer,
    sub: input.nodeId,
    aud: input.resource,
    grant_id: input.grantId,
    client_id: input.clientId,
    scope: input.scope,
    iat: input.now,
    exp: input.now + ACCESS_TOKEN_TTL_SECS,
  };
  const accessToken = await signJwt(claims, env.ROUTER_SECRET);
  const refreshToken = `rt_${randomToken(32)}`;
  const refreshHash = await sha256Base64url(refreshToken);

  const insert = env.MCP_STATE.prepare(
    `INSERT INTO refresh_tokens
      (token_hash, client_id, resource, node_id, grant_id, scopes, expires_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).bind(
    refreshHash,
    input.clientId,
    input.resource,
    input.nodeId,
    input.grantId,
    input.scope,
    input.now + REFRESH_TOKEN_TTL_SECS,
  );
  const response = Response.json(
    {
      access_token: accessToken,
      token_type: "Bearer",
      expires_in: ACCESS_TOKEN_TTL_SECS,
      refresh_token: refreshToken,
      scope: input.scope,
    },
    { status: 200, headers: { "cache-control": "no-store" } },
  );
  return { insert, response };
}

async function handleRevoke(request: Request, env: Env, now: number): Promise<Response> {
  const ct = request.headers.get("content-type") ?? "";
  const form = ct.includes("application/json")
    ? new URLSearchParams(Object.entries(await jsonFields<Record<string, string>>(request)))
    : new URLSearchParams(await request.text());

  const token = form.get("token")?.trim();
  const grantIdParam = form.get("grant_id")?.trim();

  if (grantIdParam) {
    const auth = await authenticateNode(request, env, now);
    if (!auth.ok) return auth.resp;

    const member = await env.MCP_STATE.prepare(
      "SELECT node_id FROM grant_nodes WHERE grant_id = ? AND node_id = ? AND revoked_at IS NULL",
    )
      .bind(grantIdParam, auth.nodeId)
      .first();
    if (!member) {
      return Response.json({ error: "node does not belong to this grant" }, { status: 403 });
    }

    await env.MCP_STATE.prepare(
      "INSERT OR REPLACE INTO revoked_grants (grant_id, node_id, revoked_at) VALUES (?, ?, ?)",
    )
      .bind(grantIdParam, auth.nodeId, now)
      .run();
    await env.MCP_STATE.prepare(
      "UPDATE refresh_tokens SET revoked_at = ? WHERE grant_id = ? AND revoked_at IS NULL",
    )
      .bind(now, grantIdParam)
      .run();
    await env.MCP_STATE.prepare(
      "UPDATE grant_nodes SET revoked_at = ? WHERE grant_id = ? AND revoked_at IS NULL",
    )
      .bind(now, grantIdParam)
      .run();
    return Response.json({ revoked: true });
  }

  if (token) {
    const hash = await sha256Base64url(token);
    const rt = await env.MCP_STATE.prepare(
      "SELECT grant_id, node_id FROM refresh_tokens WHERE token_hash = ?",
    )
      .bind(hash)
      .first<{ grant_id: string; node_id: string }>();
    if (rt) {
      await env.MCP_STATE.prepare(
        "INSERT OR REPLACE INTO revoked_grants (grant_id, node_id, revoked_at) VALUES (?, ?, ?)",
      )
        .bind(rt.grant_id, rt.node_id, now)
        .run();
      await env.MCP_STATE.prepare(
        "UPDATE refresh_tokens SET revoked_at = ? WHERE grant_id = ? AND revoked_at IS NULL",
      )
        .bind(now, rt.grant_id)
        .run();
    } else {
      const claims = await verifyJwt<AccessTokenClaims>(token, env.ROUTER_SECRET);
      if (claims?.grant_id) {
        await env.MCP_STATE.prepare(
          "INSERT OR REPLACE INTO revoked_grants (grant_id, node_id, revoked_at) VALUES (?, ?, ?)",
        )
          .bind(claims.grant_id, claims.sub, now)
          .run();
        await env.MCP_STATE.prepare(
          "UPDATE refresh_tokens SET revoked_at = ? WHERE grant_id = ? AND revoked_at IS NULL",
        )
          .bind(now, claims.grant_id)
          .run();
      }
    }
  }
  return Response.json({ revoked: true });
}

async function isNodeRegistered(env: Env, nodeId: string): Promise<boolean> {
  const existingNode = await env.MCP_STATE.prepare("SELECT node_id FROM nodes WHERE node_id = ?")
    .bind(nodeId)
    .first();
  if (existingNode) return true;
  const existingGrantNode = await env.MCP_STATE.prepare(
    "SELECT node_id FROM grant_nodes WHERE node_id = ? LIMIT 1",
  )
    .bind(nodeId)
    .first();
  if (existingGrantNode) return true;
  const existingPairing = await env.MCP_STATE.prepare(
    "SELECT node_id FROM pairing_codes WHERE node_id = ? LIMIT 1",
  )
    .bind(nodeId)
    .first();
  return Boolean(existingPairing);
}

async function handleNodePair(request: Request, env: Env, now: number): Promise<Response> {
  let body: {
    node_id?: string;
    node_name?: string;
    grant_id?: string;
    label?: string;
    scopes?: string;
    session_id?: string;
  };
  try {
    body = await jsonFields<typeof body>(request);
  } catch {
    return Response.json({ error: "invalid JSON body" }, { status: 400 });
  }
  const nodeId = body.node_id?.trim();
  if (!nodeId) {
    return Response.json({ error: "node_id is required" }, { status: 400 });
  }

  // If this node_id is already registered, require its valid bearer node_token so an attacker
  // cannot hijack an existing node_id and mint a token for it.
  if (await isNodeRegistered(env, nodeId)) {
    const auth = await authenticateNode(request, env, now);
    if (!auth.ok) return auth.resp;
    if (auth.nodeId !== nodeId) {
      return Response.json(
        { error: "node token does not match requested node_id" },
        { status: 403 },
      );
    }
  }

  const nodeName = body.node_name?.trim() || nodeId;
  const grantId = body.grant_id?.trim() || `grant_${randomToken(18)}`;
  const label = body.label?.trim() || "ChatGPT";
  const scopes = body.scopes?.trim() || "adi:all";
  const sessionId = body.session_id?.trim() || "";

  // Prevent overwriting or hijacking a grant owned by another node, or reviving a revoked grant.
  const revoked = await env.MCP_STATE.prepare(
    "SELECT grant_id FROM revoked_grants WHERE grant_id = ?",
  )
    .bind(grantId)
    .first();
  if (revoked) {
    return Response.json({ error: "grant_id has been revoked" }, { status: 403 });
  }
  const otherOwner = await env.MCP_STATE.prepare(
    "SELECT node_id FROM grant_nodes WHERE grant_id = ? AND node_id != ? LIMIT 1",
  )
    .bind(grantId, nodeId)
    .first();
  if (otherOwner) {
    return Response.json({ error: "grant_id belongs to another node" }, { status: 403 });
  }

  if (sessionId) {
    const updated = await env.MCP_STATE.prepare(
      `UPDATE authorize_sessions
       SET approved_node_id = ?, approved_grant_id = ?, approved_label = ?, approved_scopes = ?
       WHERE id = ? AND consumed_at IS NULL AND approved_node_id IS NULL AND expires_at >= ?`,
    )
      .bind(nodeId, grantId, label, scopes, sessionId, now)
      .run();
    if ((updated.meta.changes ?? 0) === 0) {
      return Response.json(
        { error: "authorization session is invalid, expired, or already used" },
        { status: 404 },
      );
    }
  }

  let pairingCode = "";
  if (!sessionId) {
    pairingCode = randomPairingCode();
    await env.MCP_STATE.prepare(
      `INSERT INTO pairing_codes (code, node_id, grant_id, label, scopes, expires_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    )
      .bind(pairingCode, nodeId, grantId, label, scopes, now + PAIRING_TTL_SECS)
      .run();
  }

  await env.MCP_STATE.prepare(
    `INSERT INTO nodes (node_id, created_at, updated_at)
     VALUES (?, ?, ?)
     ON CONFLICT(node_id) DO UPDATE SET updated_at = excluded.updated_at`,
  )
    .bind(nodeId, now, now)
    .run();

  await env.MCP_STATE.prepare(
    `INSERT INTO grant_nodes (grant_id, node_id, node_name, is_default, added_at, revoked_at)
     VALUES (?, ?, ?, 1, ?, NULL)
     ON CONFLICT(grant_id, node_id) DO UPDATE SET node_name = excluded.node_name, revoked_at = NULL`,
  )
    .bind(grantId, nodeId, nodeName, now)
    .run();
  waitUntil(deleteExpired(env, now));

  const nodeToken = await signJwt<NodeTokenClaims>(
    { typ: "node", node_id: nodeId, iat: now, exp: now + NODE_TOKEN_TTL_SECS },
    env.ROUTER_SECRET,
  );
  const origin = canonicalRouterUrl(env, request);

  return Response.json({
    pairing_code: pairingCode,
    grant_id: grantId,
    node_token: nodeToken,
    expires_in: PAIRING_TTL_SECS,
    mcp_url: canonicalResourceUrl(env, request),
    ...(sessionId
      ? {
          session_id: sessionId,
          complete_url: `${origin}/oauth/authorize/complete?session=${encodeURIComponent(sessionId)}`,
        }
      : {}),
  });
}

async function authenticateNode(
  request: Request,
  env: Env,
  now = Math.floor(Date.now() / 1000),
): Promise<{ ok: true; nodeId: string } | { ok: false; resp: Response }> {
  const url = new URL(request.url);
  const rawToken =
    extractBearer(request.headers.get("authorization")) ?? url.searchParams.get("token")?.trim();
  if (!rawToken) {
    return { ok: false, resp: Response.json({ error: "missing node token" }, { status: 401 }) };
  }
  const claims = await verifyJwt<NodeTokenClaims>(rawToken, env.ROUTER_SECRET);
  if (
    !claims ||
    claims.typ !== "node" ||
    !claims.node_id ||
    (typeof claims.exp === "number" &&
      claims.exp <= now &&
      !(await isNodeInUse(env, claims.node_id, now)))
  ) {
    return { ok: false, resp: Response.json({ error: "invalid node token" }, { status: 401 }) };
  }
  return { ok: true, nodeId: claims.node_id };
}

/**
 * Whether a node has paired or connected within the life of a token. Only pairing again gets a node
 * a new token, so the one it holds outlives its `exp` for as long as the node is in use.
 */
async function isNodeInUse(env: Env, nodeId: string, now: number): Promise<boolean> {
  const node = await env.MCP_STATE.prepare("SELECT updated_at FROM nodes WHERE node_id = ?")
    .bind(nodeId)
    .first<{ updated_at: number }>();
  return node !== null && now - node.updated_at < NODE_TOKEN_TTL_SECS;
}

/** Note the time of a connect for `isNodeInUse`. */
async function recordConnect(env: Env, nodeId: string, now: number): Promise<void> {
  try {
    await env.MCP_STATE.prepare(
      "UPDATE nodes SET updated_at = ? WHERE node_id = ? AND updated_at < ?",
    )
      .bind(now, nodeId, now - NODE_SEEN_RENEW_SECS)
      .run();
  } catch (error) {
    console.error("cannot record that a node connected:", error);
  }
}

/** Mint a short-lived join code so a headless remote ADI server can attach to an existing grant. */
async function handleGrantInvite(request: Request, env: Env, now: number): Promise<Response> {
  const auth = await authenticateNode(request, env, now);
  if (!auth.ok) return auth.resp;

  let body: { grant_id?: string };
  try {
    body = await jsonFields<typeof body>(request);
  } catch {
    return Response.json({ error: "invalid JSON body" }, { status: 400 });
  }
  const grantId = body.grant_id?.trim();
  if (!grantId) {
    return Response.json({ error: "grant_id is required" }, { status: 400 });
  }

  const member = await env.MCP_STATE.prepare(
    "SELECT node_id FROM grant_nodes WHERE grant_id = ? AND node_id = ? AND revoked_at IS NULL",
  )
    .bind(grantId, auth.nodeId)
    .first();
  if (!member) {
    return Response.json({ error: "node does not belong to this grant" }, { status: 403 });
  }

  const joinCode = randomPairingCode();
  await env.MCP_STATE.prepare(
    `INSERT INTO node_join_codes (code, grant_id, created_by_node_id, expires_at)
     VALUES (?, ?, ?, ?)`,
  )
    .bind(joinCode, grantId, auth.nodeId, now + JOIN_CODE_TTL_SECS)
    .run();
  waitUntil(deleteExpired(env, now));

  return Response.json({
    join_code: joinCode,
    grant_id: grantId,
    expires_in: JOIN_CODE_TTL_SECS,
  });
}

/** Attach a headless remote ADI node to an existing ChatGPT grant using a one-time join code. */
async function handleNodeJoin(request: Request, env: Env, now: number): Promise<Response> {
  let body: { join_code?: string; node_id?: string; node_name?: string; is_default?: boolean };
  try {
    body = await jsonFields<typeof body>(request);
  } catch {
    return Response.json({ error: "invalid JSON body" }, { status: 400 });
  }
  const rawCode = body.join_code?.trim().toUpperCase() ?? "";
  const nodeId = body.node_id?.trim() ?? "";
  if (!rawCode || !nodeId) {
    return Response.json({ error: "join_code and node_id are required" }, { status: 400 });
  }

  // Require proof of ownership when re-joining an already registered node_id.
  if (await isNodeRegistered(env, nodeId)) {
    const auth = await authenticateNode(request, env, now);
    if (!auth.ok) return auth.resp;
    if (auth.nodeId !== nodeId) {
      return Response.json(
        { error: "node token does not match requested node_id" },
        { status: 403 },
      );
    }
  }

  const nodeName = body.node_name?.trim() || nodeId;

  const row = await env.MCP_STATE.prepare(
    "SELECT code, grant_id, expires_at, consumed_at FROM node_join_codes WHERE code = ?",
  )
    .bind(rawCode)
    .first<{ code: string; grant_id: string; expires_at: number; consumed_at: number | null }>();
  if (!row || row.consumed_at !== null || row.expires_at < now) {
    return Response.json({ error: "join code is invalid or expired" }, { status: 400 });
  }

  const consumed = await env.MCP_STATE.prepare(
    "UPDATE node_join_codes SET consumed_at = ? WHERE code = ? AND consumed_at IS NULL",
  )
    .bind(now, row.code)
    .run();
  if ((consumed.meta.changes ?? 0) === 0) {
    return Response.json({ error: "join code was already used" }, { status: 400 });
  }

  if (body.is_default) {
    await env.MCP_STATE.prepare("UPDATE grant_nodes SET is_default = 0 WHERE grant_id = ?")
      .bind(row.grant_id)
      .run();
  }

  await env.MCP_STATE.prepare(
    `INSERT INTO nodes (node_id, created_at, updated_at)
     VALUES (?, ?, ?)
     ON CONFLICT(node_id) DO UPDATE SET updated_at = excluded.updated_at`,
  )
    .bind(nodeId, now, now)
    .run();

  await env.MCP_STATE.prepare(
    `INSERT INTO grant_nodes (grant_id, node_id, node_name, is_default, added_at, revoked_at)
     VALUES (?, ?, ?, ?, ?, NULL)
     ON CONFLICT(grant_id, node_id) DO UPDATE SET
       node_name = excluded.node_name,
       is_default = CASE WHEN excluded.is_default = 1 THEN 1 ELSE grant_nodes.is_default END,
       revoked_at = NULL`,
  )
    .bind(row.grant_id, nodeId, nodeName, body.is_default ? 1 : 0, now)
    .run();

  const nodeToken = await signJwt<NodeTokenClaims>(
    { typ: "node", node_id: nodeId, iat: now, exp: now + NODE_TOKEN_TTL_SECS },
    env.ROUTER_SECRET,
  );

  return Response.json({
    grant_id: row.grant_id,
    node_id: nodeId,
    node_name: nodeName,
    node_token: nodeToken,
    mcp_url: canonicalResourceUrl(env, request),
  });
}

async function handleGrantNodes(request: Request, env: Env, now: number): Promise<Response> {
  const auth = await authenticateNode(request, env, now);
  if (!auth.ok) return auth.resp;
  const grantId = new URL(request.url).searchParams.get("grant_id")?.trim();
  if (!grantId) {
    return Response.json({ error: "grant_id query parameter is required" }, { status: 400 });
  }
  const member = await env.MCP_STATE.prepare(
    "SELECT node_id FROM grant_nodes WHERE grant_id = ? AND node_id = ? AND revoked_at IS NULL",
  )
    .bind(grantId, auth.nodeId)
    .first();
  if (!member) {
    return Response.json({ error: "node does not belong to this grant" }, { status: 403 });
  }
  const nodes = await listGrantNodesWithStatus(env, grantId, auth.nodeId);
  return Response.json({ grant_id: grantId, nodes });
}

/** Detach a single ADI node from a multi-node grant by setting `grant_nodes.revoked_at`. */
async function handleGrantNodeDetach(request: Request, env: Env, now: number): Promise<Response> {
  const auth = await authenticateNode(request, env, now);
  if (!auth.ok) return auth.resp;

  let body: { grant_id?: string; node_id?: string };
  try {
    body = await jsonFields<typeof body>(request);
  } catch {
    return Response.json({ error: "invalid JSON body" }, { status: 400 });
  }
  const grantId = body.grant_id?.trim();
  const targetNodeId = body.node_id?.trim();
  if (!grantId || !targetNodeId) {
    return Response.json({ error: "grant_id and node_id are required" }, { status: 400 });
  }

  const member = await env.MCP_STATE.prepare(
    "SELECT node_id FROM grant_nodes WHERE grant_id = ? AND node_id = ? AND revoked_at IS NULL",
  )
    .bind(grantId, auth.nodeId)
    .first();
  if (!member) {
    return Response.json({ error: "node does not belong to this grant" }, { status: 403 });
  }

  const res = await env.MCP_STATE.prepare(
    `UPDATE grant_nodes
     SET revoked_at = ?, is_default = 0
     WHERE grant_id = ? AND node_id = ? AND revoked_at IS NULL`,
  )
    .bind(now, grantId, targetNodeId)
    .run();
  const detached = (res.meta.changes ?? 0) > 0;

  if (detached) {
    const existingDefault = await env.MCP_STATE.prepare(
      "SELECT node_id FROM grant_nodes WHERE grant_id = ? AND revoked_at IS NULL AND is_default = 1 LIMIT 1",
    )
      .bind(grantId)
      .first();
    if (!existingDefault) {
      const nextDefault = await env.MCP_STATE.prepare(
        "SELECT node_id FROM grant_nodes WHERE grant_id = ? AND revoked_at IS NULL ORDER BY added_at ASC LIMIT 1",
      )
        .bind(grantId)
        .first<{ node_id: string }>();
      if (nextDefault) {
        await env.MCP_STATE.prepare(
          "UPDATE grant_nodes SET is_default = 1 WHERE grant_id = ? AND node_id = ?",
        )
          .bind(grantId, nextDefault.node_id)
          .run();
      }
    }
  }

  return Response.json({ detached, grant_id: grantId, node_id: targetNodeId });
}

async function handleNodeConnect(request: Request, env: Env, now: number): Promise<Response> {
  const auth = await authenticateNode(request, env, now);
  if (!auth.ok) return auth.resp;

  // Not awaited: a node must be able to connect while D1 is stuck, and it gives a dial 20 seconds.
  waitUntil(recordConnect(env, auth.nodeId, now));

  const shard = env.NODE_SHARD.get(
    env.NODE_SHARD.idFromName(shardNameForNode(auth.nodeId, env.SHARD_COUNT)),
  );
  const connectUrl = new URL("https://shard/internal/connect");
  connectUrl.searchParams.set("node_id", auth.nodeId);
  return shard.fetch(connectUrl.toString(), {
    method: "GET",
    headers: request.headers,
  });
}

interface GrantNodeStatus {
  node_id: string;
  node_name: string;
  is_default: boolean;
  online: boolean;
}

async function listGrantNodesWithStatus(
  env: Env,
  grantId: string,
  fallbackNodeId: string,
): Promise<GrantNodeStatus[]> {
  const rows = await env.MCP_STATE.prepare(
    `SELECT node_id, node_name, is_default
     FROM grant_nodes
     WHERE grant_id = ? AND revoked_at IS NULL
     ORDER BY is_default DESC, added_at ASC`,
  )
    .bind(grantId)
    .all<{ node_id: string; node_name: string; is_default: number }>();

  let list = rows.results;
  if (list.length === 0) {
    const anyRow = await env.MCP_STATE.prepare(
      "SELECT node_id FROM grant_nodes WHERE grant_id = ? LIMIT 1",
    )
      .bind(grantId)
      .first();
    // Only fall back to the JWT subject for legacy grants that predate the `grant_nodes` table.
    if (!anyRow) {
      list = [{ node_id: fallbackNodeId, node_name: fallbackNodeId, is_default: 1 }];
    }
  }

  return Promise.all(
    list.map(async (item) => {
      const shard = env.NODE_SHARD.get(
        env.NODE_SHARD.idFromName(shardNameForNode(item.node_id, env.SHARD_COUNT)),
      );
      let online = false;
      try {
        const res = await shard.fetch("https://shard/internal/status", {
          method: "POST",
          body: JSON.stringify({ node_id: item.node_id }),
        });
        if (res.ok) {
          const data = (await res.json()) as { online?: boolean };
          online = Boolean(data.online);
        }
      } catch {
        online = false;
      }
      return {
        node_id: item.node_id,
        node_name: item.node_name,
        is_default: item.is_default === 1,
        online,
      };
    }),
  );
}

const NODES_LIST_TOOL = {
  name: "adi_nodes_list",
  title: "List Connected ADI Nodes",
  description:
    "List all ADI instances (laptops and headless remote servers) attached to this ChatGPT connection along with their live online/offline status.",
  inputSchema: {
    type: "object",
    properties: {},
    additionalProperties: false,
  },
  annotations: {
    title: "List Connected ADI Nodes",
    readOnlyHint: true,
    destructiveHint: false,
    openWorldHint: false,
    idempotentHint: true,
  },
};

function augmentToolsForMultiNode(payload: unknown, nodes: GrantNodeStatus[]): unknown {
  if (!payload || typeof payload !== "object") return payload;
  const obj = payload as { result?: { tools?: unknown[] } };
  if (!obj.result || !Array.isArray(obj.result.tools)) return payload;

  const nodeNames = nodes.map((n) => n.node_name).join(", ");
  const augmentedTools = obj.result.tools.map((raw) => {
    if (!raw || typeof raw !== "object") return raw;
    const tool = raw as { inputSchema?: { properties?: Record<string, unknown> } };
    if (nodes.length <= 1) return tool;
    const schema = tool.inputSchema ?? { type: "object", properties: {} };
    const props: Record<string, unknown> = { ...(schema.properties ?? {}) };
    props.node = {
      type: "string",
      description: `Optional target ADI node name or id (${nodeNames}). Omit to route automatically to an online node.`,
    };
    return {
      ...tool,
      inputSchema: { ...schema, properties: props },
    };
  });

  return {
    ...obj,
    result: {
      ...obj.result,
      tools: [NODES_LIST_TOOL, ...augmentedTools],
    },
  };
}

function selectTargetNode(
  nodes: GrantNodeStatus[],
  requested?: string,
): { ok: true; node: GrantNodeStatus } | { ok: false; message: string } {
  if (requested) {
    const needle = requested.trim().toLowerCase();
    const match = nodes.find(
      (n) => n.node_name.toLowerCase() === needle || n.node_id.toLowerCase() === needle,
    );
    if (!match) {
      const available = nodes
        .map((n) => `${n.node_name} (${n.online ? "online" : "offline"})`)
        .join(", ");
      return {
        ok: false,
        message: `Unknown ADI node "${requested}". Attached nodes: ${available || "none"}.`,
      };
    }
    return { ok: true, node: match };
  }
  const onlineDefault = nodes.find((n) => n.is_default && n.online);
  if (onlineDefault) return { ok: true, node: onlineDefault };
  const anyOnline = nodes.find((n) => n.online);
  if (anyOnline) return { ok: true, node: anyOnline };
  if (nodes.length === 0) {
    return { ok: false, message: "No ADI nodes are currently attached to this connection." };
  }
  return { ok: true, node: nodes[0] };
}

async function handleMcp(request: Request, env: Env, now: number): Promise<Response> {
  const origin = canonicalRouterUrl(env, request);
  const resource = canonicalResourceUrl(env, request);

  const bearer = extractBearer(request.headers.get("authorization"));
  if (!bearer) {
    return new Response(JSON.stringify({ error: "unauthorized" }), {
      status: 401,
      headers: {
        "content-type": "application/json",
        "www-authenticate": `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource"`,
      },
    });
  }

  const claims = await verifyJwt<AccessTokenClaims>(bearer, env.ROUTER_SECRET);
  if (!claims || claims.exp <= now || claims.aud !== resource || !claims.sub) {
    return new Response(JSON.stringify({ error: "invalid_token" }), {
      status: 401,
      headers: {
        "content-type": "application/json",
        "www-authenticate": `Bearer error="invalid_token", resource_metadata="${origin}/.well-known/oauth-protected-resource"`,
      },
    });
  }

  const revoked = await env.MCP_STATE.prepare(
    "SELECT grant_id FROM revoked_grants WHERE grant_id = ?",
  )
    .bind(claims.grant_id)
    .first();
  if (revoked) {
    return new Response(JSON.stringify({ error: "grant_revoked" }), {
      status: 401,
      headers: {
        "content-type": "application/json",
        "www-authenticate": `Bearer error="invalid_token", resource_metadata="${origin}/.well-known/oauth-protected-resource"`,
      },
    });
  }

  if (request.method !== "POST") {
    return Response.json(
      { error: "method_not_allowed", message: "Streamable HTTP MCP expects POST /mcp" },
      { status: 405 },
    );
  }

  let body: Record<string, unknown>;
  try {
    body = (await request.json()) as Record<string, unknown>;
  } catch {
    return Response.json(
      {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32700, message: "invalid JSON body" },
      },
      { status: 400 },
    );
  }
  // By JSON-RPC 2.0, an empty batch is an invalid request as well.
  if (typeof body !== "object" || body === null || (Array.isArray(body) && body.length === 0)) {
    return Response.json(
      {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32600, message: "invalid JSON-RPC request" },
      },
      { status: 400 },
    );
  }

  const nodes = await listGrantNodesWithStatus(env, claims.grant_id, claims.sub);
  const method = typeof body.method === "string" ? body.method : "";
  const hasId = "id" in body && body.id !== undefined;
  const rpcId = hasId ? (body.id ?? null) : null;
  const anyOnline = nodes.some((n) => n.online);

  // Handle notifications, initialize, ping, and tools/list at the edge when all nodes are offline
  // so clients can connect and call `adi_nodes_list` to inspect offline machine status.
  if (!anyOnline) {
    if (!hasId) {
      return new Response(null, { status: 202 });
    }
    if (method === "initialize") {
      const params = (body.params ?? {}) as { protocolVersion?: unknown };
      const protocol =
        typeof params.protocolVersion === "string" && params.protocolVersion.trim()
          ? params.protocolVersion.trim()
          : "2025-11-25";
      return Response.json({
        jsonrpc: "2.0",
        id: rpcId,
        result: {
          protocolVersion: protocol,
          capabilities: {
            tools: { listChanged: false },
          },
          serverInfo: {
            name: "adi-mcp-router",
            version: "1.0.0",
          },
          instructions:
            "All paired ADI nodes are currently offline. Call `adi_nodes_list` to see which machines are attached and ask the user to open ADI on one of them.",
        },
      });
    }
    if (method === "ping") {
      return Response.json({ jsonrpc: "2.0", id: rpcId, result: {} });
    }
    if (method === "tools/list") {
      return Response.json({
        jsonrpc: "2.0",
        id: rpcId,
        result: { tools: [NODES_LIST_TOOL] },
      });
    }
  }

  // Handle `adi_nodes_list` directly at the edge so it works even if all local PCs are offline.
  if (method === "tools/call") {
    const params = (body.params ?? {}) as { name?: string; arguments?: Record<string, unknown> };
    if (params.name === "adi_nodes_list") {
      const onlineCount = nodes.filter((n) => n.online).length;
      const summary =
        nodes.length === 0
          ? "No ADI nodes are attached to this connection."
          : `${onlineCount}/${nodes.length} ADI node(s) online: ` +
            nodes.map((n) => `${n.node_name} (${n.online ? "online" : "offline"})`).join(", ");
      return Response.json({
        jsonrpc: "2.0",
        id: rpcId,
        result: {
          content: [{ type: "text", text: summary }],
          structuredContent: { nodes },
        },
      });
    }

    // Extract and strip optional `node` selector before forwarding to the target node.
    const args = params.arguments ? { ...params.arguments } : {};
    const requestedNode = typeof args.node === "string" ? args.node : undefined;
    if ("node" in args) delete args.node;

    const chosen = selectTargetNode(nodes, requestedNode);
    if (!chosen.ok) {
      return Response.json({
        jsonrpc: "2.0",
        id: rpcId,
        result: {
          content: [{ type: "text", text: chosen.message }],
          isError: true,
        },
      });
    }

    const forwardedBody = { ...body, params: { ...params, arguments: args } };
    const shard = env.NODE_SHARD.get(
      env.NODE_SHARD.idFromName(shardNameForNode(chosen.node.node_id, env.SHARD_COUNT)),
    );
    return shard.fetch("https://shard/internal/rpc", {
      method: "POST",
      body: JSON.stringify({
        node_id: chosen.node.node_id,
        grant_id: claims.grant_id,
        scopes: claims.scope,
        body: forwardedBody,
      }),
    });
  }

  // Route initialize / ping / tools/list / resources/* to the first online node (failover when PC is off).
  const chosen = selectTargetNode(nodes);
  if (!chosen.ok) {
    return Response.json(
      { jsonrpc: "2.0", id: rpcId, error: { code: -32001, message: chosen.message } },
      { status: 503 },
    );
  }

  const shard = env.NODE_SHARD.get(
    env.NODE_SHARD.idFromName(shardNameForNode(chosen.node.node_id, env.SHARD_COUNT)),
  );
  const upstream = await shard.fetch("https://shard/internal/rpc", {
    method: "POST",
    body: JSON.stringify({
      node_id: chosen.node.node_id,
      grant_id: claims.grant_id,
      scopes: claims.scope,
      body,
    }),
  });

  if (method === "tools/list" && upstream.ok) {
    const json = await upstream.json();
    return Response.json(augmentToolsForMultiNode(json, nodes), { status: upstream.status });
  }
  return upstream;
}

function extractBearer(header: string | null): string | null {
  if (!header) return null;
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  return match ? match[1].trim() : null;
}

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function renderErrorPage(title: string, message: string, status: number): Response {
  const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>${escapeHtml(title)} — ADI</title>
</head>
<body style="font-family:system-ui,-apple-system,sans-serif;background:#0b0d10;color:#f3f4f6;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;padding:16px">
  <main style="max-width:420px;width:100%;background:#14181f;border:1px solid #262c36;border-radius:14px;padding:24px">
    <h1 style="margin:0 0 8px;font-size:20px">${escapeHtml(title)}</h1>
    <p style="margin:0;color:#9ca3af;font-size:14px;line-height:1.5">${escapeHtml(message)}</p>
  </main>
</body>
</html>`;
  return new Response(html, {
    status,
    headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
  });
}

function renderConsentPage(
  clientName: string,
  data: AuthorizeParams,
  opts: {
    sessionId?: string;
    errorMsg?: string;
    demoEnabled?: boolean;
    openSection?: "pairing" | "demo";
    localAppUrl?: string;
  } = {},
): string {
  const { sessionId, errorMsg, demoEnabled = false, openSection, localAppUrl } = opts;
  const errHtml = errorMsg
    ? `<p style="color:#fca5a5;background:rgba(220,38,38,.14);border:1px solid rgba(220,38,38,.35);padding:10px 12px;border-radius:8px;font-size:14px;margin:0 0 14px">${escapeHtml(errorMsg)}</p>`
    : "";
  const appBase = (localAppUrl?.trim() || "https://app.adi").replace(/\/+$/, "");
  const localHref = sessionId
    ? `${appBase}/mcp-connect?session=${encodeURIComponent(sessionId)}`
    : "";
  const httpFallbackHref =
    sessionId && appBase.startsWith("https://")
      ? `http://${appBase.slice("https://".length)}/mcp-connect?session=${encodeURIComponent(sessionId)}`
      : "";
  const localBlock = localHref
    ? `<a href="${escapeHtml(localHref)}" style="display:block;text-align:center;text-decoration:none;padding:12px 16px;border-radius:10px;background:#2563eb;color:#fff;font-weight:600;font-size:15px;margin-bottom:8px">
        Connect with ADI on this computer →
      </a>
      <p style="margin:0 0 18px;color:#9ca3af;font-size:12.5px;line-height:1.45;text-align:center">
        Opens your local ADI app to approve in one click — no code to type.${
          httpFallbackHref
            ? ` <a href="${escapeHtml(httpFallbackHref)}" style="color:#93c5fd;text-decoration:underline">HTTP fallback</a>`
            : ""
        }
      </p>`
    : "";
  const hiddenFields = `
        <input type="hidden" name="response_type" value="code" />
        <input type="hidden" name="client_id" value="${escapeHtml(data.clientId)}" />
        <input type="hidden" name="redirect_uri" value="${escapeHtml(data.redirectUri)}" />
        <input type="hidden" name="code_challenge" value="${escapeHtml(data.codeChallenge)}" />
        <input type="hidden" name="code_challenge_method" value="S256" />
        <input type="hidden" name="state" value="${escapeHtml(data.state)}" />
        <input type="hidden" name="scope" value="${escapeHtml(data.scope)}" />
        <input type="hidden" name="resource" value="${escapeHtml(data.resource)}" />${
          sessionId
            ? `\n        <input type="hidden" name="session_id" value="${escapeHtml(sessionId)}" />`
            : ""
        }`;
  const pairingOpen =
    openSection === "pairing" || (!localHref && openSection !== "demo") ? " open" : "";
  const demoOpen = openSection === "demo" ? " open" : "";
  const demoBlock = demoEnabled
    ? `
    <details${demoOpen} style="border-top:1px solid #262c36;padding-top:14px;margin-top:14px">
      <summary style="cursor:pointer;font-size:13px;color:#9ca3af;user-select:none">
        Demo / Reviewer sign-in (username &amp; password)
      </summary>
      <form method="POST" action="/oauth/authorize" style="display:flex;flex-direction:column;gap:12px;margin-top:14px">
        ${hiddenFields}
        <input type="hidden" name="auth_mode" value="demo" />
        <label style="font-size:13px;color:#d1d5db">
          Username
          <input name="username" required autocomplete="username" placeholder="reviewer@withadi.dev"
            style="margin-top:6px;width:100%;box-sizing:border-box;padding:10px 12px;border-radius:8px;border:1px solid #374151;background:#0b0d10;color:#f9fafb;font-size:14px" />
        </label>
        <label style="font-size:13px;color:#d1d5db">
          Password
          <input name="password" type="password" required autocomplete="current-password"
            style="margin-top:6px;width:100%;box-sizing:border-box;padding:10px 12px;border-radius:8px;border:1px solid #374151;background:#0b0d10;color:#f9fafb;font-size:14px" />
        </label>
        <button type="submit" style="margin-top:2px;padding:10px 14px;border-radius:8px;border:1px solid #374151;background:#1f2937;color:#f9fafb;font-weight:600;font-size:14px;cursor:pointer">
          Sign in to demo workspace
        </button>
      </form>
    </details>`
    : "";
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>Connect ${escapeHtml(clientName)} to ADI</title>
</head>
<body style="font-family:system-ui,-apple-system,sans-serif;background:#0b0d10;color:#f3f4f6;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;padding:16px">
  <main style="max-width:430px;width:100%;background:#14181f;border:1px solid #262c36;border-radius:14px;padding:24px">
    <h1 style="margin:0 0 8px;font-size:20px">Connect ${escapeHtml(clientName)} to ADI</h1>
    <p style="margin:0 0 18px;color:#9ca3af;font-size:14px;line-height:1.5">
      Your ADI data stays on your machine. Access is scoped and revocable anytime from ADI.
    </p>
    ${errHtml}
    ${localBlock}
    <details${pairingOpen} style="border-top:1px solid #262c36;padding-top:14px">
      <summary style="cursor:pointer;font-size:13px;color:#9ca3af;user-select:none">
        Connecting a remote server or another device? Enter pairing code
      </summary>
      <form method="POST" action="/oauth/authorize" style="display:flex;flex-direction:column;gap:12px;margin-top:14px">
        ${hiddenFields}
        <label style="font-size:13px;color:#d1d5db">
          Pairing code (from <strong>Settings → MCP Access</strong> or <code>adi-mono mcp expose pair</code>)
          <input name="pairing_code" required autocomplete="off" placeholder="XXXX-YYYY"
            style="margin-top:6px;width:100%;box-sizing:border-box;padding:10px 12px;border-radius:8px;border:1px solid #374151;background:#0b0d10;color:#f9fafb;font-size:16px;letter-spacing:0.12em;text-transform:uppercase" />
        </label>
        <button type="submit" style="margin-top:2px;padding:10px 14px;border-radius:8px;border:1px solid #374151;background:#1f2937;color:#f9fafb;font-weight:600;font-size:14px;cursor:pointer">
          Authorize with pairing code
        </button>
      </form>
    </details>${demoBlock}
  </main>
</body>
</html>`;
}
