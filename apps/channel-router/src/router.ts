/**
 * The channel router. One deployment fronts many providers; every webhook and every node
 * socket passes through here on the way to or from a `NodeConnection` Durable Object
 * (`do.ts`).
 *
 * - `POST /webhook/<provider>` -- verify the service's signature, resolve the routing key
 *   (chat id / team id) to a node via the `routing_keys` D1 table, forward to that node's DO.
 *   A `/start <code>` is a link attempt, not an ordinary message (§4's `extractLinkCode`), and
 *   is handled before `normalize` ever sees it. So is the news that a chat has another routing key
 *   (`chatMove`), which moves its link there.
 * - `GET /link/<provider>` -- a real redirect-based install flow (Slack's "Add to Slack").
 *   Nobody needs it yet: Telegram links through its webhook instead.
 * - `POST /register` -- open to any node (ADI-MONO-125: a friend's install can't hold
 *   `ROUTER_ADMIN_SECRET`), under a per-IP rate limit and a per-node cap on pending connections;
 *   an operator's own `ROUTER_ADMIN_SECRET` bearer skips both. Mints a node token (first time
 *   only, renewed after that) and a fresh connection + link code.
 * - `POST /subscribe` -- a node's WebSocket upgrade, forwarded to its DO once the bearer node
 *   token checks out.
 * - `POST /send` -- a node's outbound reply, authenticated the same way, resolved to a chat id
 *   through the connection's DO record and posted with the provider's own credential.
 * - `POST /token/refresh` -- a node trading its token for one that lasts longer, without the
 *   pending connection a second `/register` would leave behind.
 * - `POST /disconnect` -- a node tearing a connection down: drops the DO's entry and the D1
 *   routing row, and revokes the node token too once nothing else on this `(node, provider)`
 *   still needs it (§1 step 4 -- the gap ADI-MONO-120/121 both flagged, closed by ADI-MONO-122).
 */
import { getAdapter, resolveCredential } from "./adapters/index";
import {
  slackExchangeCode,
  slackInstallUrl,
  slackRedirectUri,
  SLACK_ALREADY_CONNECTED_HTML,
  SLACK_INSTALL_SUCCESS_HTML,
} from "./adapters/slack";
import { telegramGroupInstallUrl, telegramInstallUrl } from "./adapters/telegram";
import { bearerToken, clientIp, html, json, problem, timingSafeEqual } from "./http";
import { enabledProviders } from "./providers";
import {
  encryptCredential,
  LINK_CODE_TTL_SECONDS,
  randomId,
  verifyLinkCode,
  verifyNodeToken,
} from "./state";
import type { LinkCodePayload } from "./state";
import { doId } from "./types";
import type {
  ChannelAdapter,
  ChannelMessage,
  ChatMove,
  Connection,
  Env,
  LinkAttempt,
  OutboundReply,
  Target,
} from "./types";

/**
 * Route a request. `now` (epoch ms) is injected so tests can pin the clock, matching
 * oauth-router's `handle` convention.
 */
export async function handle(
  request: Request,
  env: Env,
  now: number = Date.now(),
): Promise<Response> {
  const url = new URL(request.url);
  const segments = url.pathname.split("/").filter(Boolean);

  if (request.method === "GET" && (segments.length === 0 || segments[0] === "health")) {
    return json({ service: "adi-channel-router", providers: enabledProviders(env) });
  }

  if (request.method === "POST" && segments.length === 2 && segments[0] === "webhook") {
    return handleWebhook(segments[1], request, env, now);
  }

  if (request.method === "GET" && segments.length === 2 && segments[0] === "link") {
    return handleLink(segments[1], request, env, now);
  }

  if (request.method === "POST" && segments.length === 1 && segments[0] === "register") {
    return handleRegister(request, env, now);
  }

  if (segments.length === 1 && segments[0] === "subscribe") {
    return handleSubscribe(request, env, now);
  }

  if (request.method === "POST" && segments.length === 1 && segments[0] === "send") {
    return handleSend(request, env, now);
  }

  if (
    request.method === "POST" &&
    segments.length === 2 &&
    segments[0] === "token" &&
    segments[1] === "refresh"
  ) {
    return handleTokenRefresh(request, env, now);
  }

  if (request.method === "POST" && segments.length === 1 && segments[0] === "disconnect") {
    return handleDisconnect(request, env, now);
  }

  return problem(404, "not found");
}

interface RegisterBody {
  node?: unknown;
  provider?: unknown;
  target?: Target;
  allowlist?: unknown;
}

/** `POST /register` -- mint a node token (first call for this `(node, provider)` only; later ones
 * hand it back, renewed when it is past half its life) and a fresh pending connection + link code
 * (§1 step 1, §8). The one way back for a node whose token has expired.
 *
 * Open to any node since ADI-MONO-125: a friend's own install can't hold `ROUTER_ADMIN_SECRET`,
 * only *we* can, so requiring it here would mean nobody but our own node could ever connect a
 * chat. `ROUTER_ADMIN_SECRET` is kept as an optional operator path that skips the two limits
 * below entirely (a wrong bearer still 401s -- that path is all-or-nothing, never a silent
 * downgrade to the constrained one). Without it, a registration is still real work (it mints a
 * token and a pending connection), so it's throttled per IP and capped per node -- neither of
 * which protects anything a *link* would also protect, since linking still needs pressing
 * Start/Allow from the chat/workspace itself (§1 step 3); this is purely about not letting the
 * open door be used to spam pending connections or tokens. */
async function handleRegister(request: Request, env: Env, now: number): Promise<Response> {
  // Checked before the body is even parsed, same as the original admin-only gate did: a bearer
  // naming itself the admin path either is one or 401s outright, regardless of what the body
  // turns out to hold.
  const admin = bearerToken(request);
  const isAdmin = admin !== null && timingSafeEqual(admin, env.ROUTER_ADMIN_SECRET);
  if (admin !== null && !isAdmin) return problem(401, "invalid admin bearer");

  let body: RegisterBody;
  try {
    body = await request.json();
  } catch {
    return problem(400, "expected a JSON body");
  }
  if (typeof body.node !== "string" || !body.node) return problem(400, "missing node");
  if (typeof body.provider !== "string" || !body.provider) return problem(400, "missing provider");
  if (!getAdapter(body.provider))
    return problem(404, `unknown or unsupported provider: ${body.provider}`);
  if (!body.target) return problem(400, "missing target");

  if (!isAdmin) {
    const allowed = await checkRateLimit(env, clientIp(request), Math.floor(now / 1000));
    if (!allowed) return problem(429, "too many registration attempts -- try again shortly");
  }

  const stub = env.NODE_CONNECTION.get(doId(env.NODE_CONNECTION, body.node, body.provider));
  const res = await stub.fetch("https://do/internal/register", {
    method: "POST",
    body: JSON.stringify({
      node: body.node,
      provider: body.provider,
      target: body.target,
      allowlist: body.allowlist,
      now: Math.floor(now / 1000),
      enforce_pending_cap: !isAdmin,
    }),
  });
  if (res.status === 429) {
    await res.json(); // every DO response body must be drained, even unused -- see do.ts
    return problem(
      429,
      "too many pending connections on this node -- link or disconnect one first",
    );
  }
  const data = (await res.json()) as { token: string; connection: string; link_code: string };
  data.link_code = await shortenLinkCode(env, data.link_code, Math.floor(now / 1000));

  const installUrl =
    body.provider === "telegram"
      ? telegramInstallUrl(env, data.link_code)
      : body.provider === "slack"
        ? slackInstallUrl(request.url, env, data.link_code)
        : null;
  // Telegram's own second deep link -- "add this bot to a group" instead of "message it
  // directly" -- which Telegram resolves to the same `/start <code>` the webhook already
  // handles (ADI-MONO-125: no routing change needed, only a second URL to offer).
  const installUrlGroup =
    body.provider === "telegram" ? telegramGroupInstallUrl(env, data.link_code) : null;
  return json({
    token: data.token,
    connection: data.connection,
    link_code: data.link_code,
    install_url: installUrl,
    install_url_group: installUrlGroup,
  });
}

/** Counts a request under `name`, and says whether that name is still within the limit -- a
 * Durable Object counter, not Workers' native Rate Limiting binding, because the binding can't be
 * given the test-pinned clock every other time-sensitive check in this router already takes (see
 * `rate_limiter.ts`). */
async function checkRateLimit(env: Env, name: string, nowSeconds: number): Promise<boolean> {
  const stub = env.REGISTER_LIMITER.get(env.REGISTER_LIMITER.idFromName(name));
  const res = await stub.fetch("https://do/check", {
    method: "POST",
    body: JSON.stringify({ now: nowSeconds }),
  });
  const { allowed } = (await res.json()) as { allowed: boolean };
  return allowed;
}

/** Who (if anyone) already owns `(provider, routing_key)` in D1 -- read-only, used to decide
 * *before* touching the owning Durable Object whether a link attempt is a steal (ADI-MONO-125:
 * "first install wins"). */
async function routingKeyOwner(
  env: Env,
  provider: string,
  routingKey: string,
): Promise<string | null> {
  const row = await env.ROUTING_KEYS.prepare(
    "SELECT node_id FROM routing_keys WHERE provider = ? AND routing_key = ?",
  )
    .bind(provider, routingKey)
    .first<{ node_id: string }>();
  return row?.node_id ?? null;
}

/** Bind `(provider, routing_key)` to `node` in D1, one atomic statement: a conditional upsert
 * that only ever replaces a row it already owns, so a race against another node's own claim
 * landing between {@link routingKeyOwner}'s read and this write fails closed rather than
 * silently overwriting it (ADI-MONO-125). Returns whether `node` ended up the owner -- `true`
 * for a fresh key or one `node` already held, `false` if someone else got there first. */
async function claimRoutingKey(
  env: Env,
  provider: string,
  routingKey: string,
  node: string,
): Promise<boolean> {
  await env.ROUTING_KEYS.prepare(
    `INSERT INTO routing_keys (provider, routing_key, node_id) VALUES (?, ?, ?)
     ON CONFLICT(provider, routing_key) DO UPDATE SET node_id = excluded.node_id
     WHERE routing_keys.node_id = excluded.node_id`,
  )
    .bind(provider, routingKey, node)
    .run();
  const owner = await routingKeyOwner(env, provider, routingKey);
  return owner === node;
}

/** Take a chat's link along to the routing key the service has given it, unless that has one of its
 * own. Returns the node that is linked under the new key afterwards, whoever that is.
 *
 * It can be called any number of times for one move, and at once. Each call goes all the way, so it
 * also finishes one that failed between the two stores. D1 comes first because it alone sees every
 * node, and can say whether the new key is free. */
async function moveChat(
  env: Env,
  provider: string,
  { from, to }: ChatMove,
): Promise<string | null> {
  await env.ROUTING_KEYS.prepare(
    "UPDATE OR IGNORE routing_keys SET routing_key = ? WHERE provider = ? AND routing_key = ?",
  )
    .bind(to, provider, from)
    .run();
  const node = await routingKeyOwner(env, provider, to);
  if (!node) return null;

  const stub = env.NODE_CONNECTION.get(doId(env.NODE_CONNECTION, node, provider));
  const res = await stub.fetch("https://do/internal/connection/move", {
    method: "POST",
    body: JSON.stringify({ from, to }),
  });
  const { connection } = (await res.json()) as { connection: string | null };
  if (connection !== null) return node;

  // A `/disconnect` came in between, and will delete the row of the old key. This one would keep
  // everybody else from linking the chat, with no connection left to disconnect.
  await env.ROUTING_KEYS.prepare(
    "DELETE FROM routing_keys WHERE provider = ? AND routing_key = ? AND node_id = ?",
  )
    .bind(provider, to, node)
    .run();
  return null;
}

/** Park a signed link code in D1 under a short random handle and return the handle -- see
 * migrations/0002_link_codes.sql for why Telegram can't carry the signed code itself. Expired
 * rows are swept here rather than on a schedule: every register is a natural moment to. */
async function shortenLinkCode(env: Env, signed: string, nowSecs: number): Promise<string> {
  const handle = randomId();
  await env.ROUTING_KEYS.batch([
    env.ROUTING_KEYS.prepare("DELETE FROM link_codes WHERE expires_at < ?").bind(nowSecs),
    env.ROUTING_KEYS.prepare(
      "INSERT INTO link_codes (handle, signed, expires_at) VALUES (?, ?, ?)",
    ).bind(handle, signed, nowSecs + LINK_CODE_TTL_SECONDS),
  ]);
  return handle;
}

/** The inverse of {@link shortenLinkCode}, and single-use: the row is deleted as it is read, so a
 * link code can't be replayed inside its TTL the way a bare signed code could. The signed code is
 * still verified -- D1 holding a row is not, on its own, proof the router minted it. */
async function consumeLinkCode(
  env: Env,
  handle: string,
  nowSecs: number,
): Promise<LinkCodePayload | null> {
  const row = await env.ROUTING_KEYS.prepare(
    "DELETE FROM link_codes WHERE handle = ? RETURNING signed",
  )
    .bind(handle)
    .first<{ signed: string }>();
  if (!row) return null;
  return verifyLinkCode(row.signed, env.ROUTER_SECRET, nowSecs);
}

/** What {@link consumeLinkCode} would return, with the code left as it is. Only good for turning a
 * dead one away: somebody else can still consume it first. */
async function peekLinkCode(
  env: Env,
  handle: string,
  nowSecs: number,
): Promise<LinkCodePayload | null> {
  const row = await env.ROUTING_KEYS.prepare("SELECT signed FROM link_codes WHERE handle = ?")
    .bind(handle)
    .first<{ signed: string }>();
  if (!row) return null;
  return verifyLinkCode(row.signed, env.ROUTER_SECRET, nowSecs);
}

/** What somebody who brings a dead link code is told, in the chat or on the page. */
function deadLinkText(providerId: string): string {
  return `That link has expired or was already used. Run \`adi-mono channels connect ${providerId}\` again for a fresh one.`;
}

/** `POST /webhook/<provider>` -- §1's webhook row, §4's `verify`/`routingKey`/`normalize`. */
async function handleWebhook(
  providerId: string,
  request: Request,
  env: Env,
  now: number,
): Promise<Response> {
  const adapter = getAdapter(providerId);
  if (!adapter) return problem(404, `unknown or unsupported provider: ${providerId}`);

  const verified = await adapter.verify(request, env, Math.floor(now / 1000));
  if (!verified) return problem(400, "signature verification failed");

  let payload: unknown;
  try {
    payload = await request.json();
  } catch {
    return problem(400, "expected a JSON body");
  }

  // Slack's one-time `url_verification` handshake: echoed back verbatim, never routed anywhere
  // (its payload carries no routing key for `routingKey` to find either).
  const challenge = adapter.challengeResponse?.(payload) ?? null;
  if (challenge !== null) {
    return json({ challenge });
  }

  const move = adapter.chatMove?.(payload) ?? null;
  if (move) {
    await moveChat(env, providerId, move);
    return json({ ok: true });
  }

  const routingKey = adapter.routingKey(payload);
  if (routingKey === null) {
    // No chat/team id on this payload at all (e.g. a provider's own health-check ping) --
    // nothing to route, and nothing wrong either.
    return json({ ok: true });
  }

  const attempt = adapter.extractLinkCode?.(payload) ?? null;
  if (attempt) {
    return handleLinkAttempt(adapter, providerId, attempt, routingKey, env, now);
  }

  const row = await env.ROUTING_KEYS.prepare(
    "SELECT node_id FROM routing_keys WHERE provider = ? AND routing_key = ?",
  )
    .bind(providerId, routingKey)
    .first<{ node_id: string }>();
  if (!row) {
    // An unlinked chat -- no node to reach, so stay silent rather than telling a stranger
    // a bot exists here (same default §5/§8 draw for the allowlist).
    return json({ ok: true });
  }

  const stub = env.NODE_CONNECTION.get(doId(env.NODE_CONNECTION, row.node_id, providerId));
  const lookupRes = await stub.fetch("https://do/internal/connection/lookup", {
    method: "POST",
    body: JSON.stringify({ routing_key: routingKey }),
  });
  const { connection } = (await lookupRes.json()) as { connection: string | null };
  if (!connection) return json({ ok: true });

  const messages = await adapter.normalize(payload, connection);
  if (adapter.resolveSenderName && messages.length > 0) {
    await resolveSenderNames(adapter, stub, connection, env, providerId, messages);
  }
  for (const message of messages) {
    const deliverRes = await stub.fetch("https://do/internal/deliver", {
      method: "POST",
      body: JSON.stringify({ message }),
    });
    await deliverRes.json(); // every response body must be drained, even unused -- see do.ts
  }

  // The webhook is accepted as soon as the event is queued -- delivery to the node over its
  // socket isn't on this request's critical path (§1: a slow 200 earns more retries than a
  // fast one, not fewer).
  return json({ ok: true });
}

/** `normalize` is given no credential, so this runs right after it, once the connection and its
 * credential are in hand anyway: fetch the connection record this webhook already resolved an id
 * for, resolve its credential (a cheap no-op for Telegram, whose credential lives in `env` instead
 * -- {@link resolveCredential} already handles both), and let the adapter's own cached
 * `resolveSenderName` fill in every message's `sender.name` in place. Best-effort -- a lookup
 * failure just leaves `normalize`'s own guess (the raw sender id) standing, never fails the
 * webhook. */
async function resolveSenderNames(
  adapter: ChannelAdapter,
  stub: DurableObjectStub,
  connectionId: string,
  env: Env,
  providerId: string,
  messages: ChannelMessage[],
): Promise<void> {
  const getRes = await stub.fetch("https://do/internal/connection/get", {
    method: "POST",
    body: JSON.stringify({ connection: connectionId }),
  });
  const { connection: record } = (await getRes.json()) as { connection: Connection | null };
  if (!record) return;
  const credential = await resolveCredential(providerId, env, record);
  if (!credential) return;

  for (const message of messages) {
    try {
      const name = await adapter.resolveSenderName!(message.sender.id, credential);
      if (name) message.sender.name = name;
    } catch {
      // Leave normalize's own guess standing -- a display name is a nicety, not something worth
      // failing a webhook delivery over.
    }
  }
}

/** A `/start <code>` (or, later, a real `GET /link/<provider>` callback) consuming a signed
 * link code against the pending connection it names (§1 step 3). */
async function handleLinkAttempt(
  adapter: ChannelAdapter,
  providerId: string,
  { code, thread }: LinkAttempt,
  routingKey: string,
  env: Env,
  now: number,
): Promise<Response> {
  if (!code) return json({ ok: true }); // a bare /start with no code -- nothing to link yet

  const answer = (text: string) =>
    sendBestEffort(adapter, providerId, { routingKey, thread, text }, env);

  const payload = await consumeLinkCode(env, code, Math.floor(now / 1000));
  if (!payload || payload.provider !== providerId) {
    // Still ack the webhook so the service doesn't retry it -- but say so in the chat: silence
    // here reads as "the bot is broken", and the human's only fix is a fresh `connect`.
    await answer(deadLinkText(providerId));
    return json({ ok: true });
  }

  // First install wins (ADI-MONO-125): check who already owns this routing key *before* ever
  // touching the Durable Object, so a steal attempt leaves no DO state to clean up. A node
  // relinking a chat it already owns (no disconnect in between) still passes this -- the owner
  // check below only has teeth against a *different* node.
  const existingOwner = await routingKeyOwner(env, providerId, routingKey);
  if (existingOwner && existingOwner !== payload.node) {
    await answer(
      "This chat is already connected to another ADI. Its owner has to disconnect it first.",
    );
    return json({ ok: true });
  }

  const stub = env.NODE_CONNECTION.get(doId(env.NODE_CONNECTION, payload.node, providerId));
  const linkRes = await stub.fetch("https://do/internal/connection/link", {
    method: "POST",
    body: JSON.stringify({ connection: payload.connection, routing_key: routingKey }),
  });
  const linkOk = linkRes.ok;
  await linkRes.json(); // every response body must be drained, even unused -- see do.ts
  if (!linkOk) return json({ ok: true }); // unknown or already-linked connection -- no-op

  // Re-checked, not just re-written: the read above and this write aren't one transaction, so a
  // second node's own link could in principle land in between. `claimRoutingKey` only ever
  // replaces a row it already owns, so the rare loser here gets told the truth instead of
  // silently taking over a chat the other node's DO now also believes is linked to it.
  const claimed = await claimRoutingKey(env, providerId, routingKey, payload.node);
  await answer(
    claimed
      ? "Linked. You can talk to the agent here now."
      : "This chat is already connected to another ADI. Its owner has to disconnect it first.",
  );
  return json({ ok: true });
}

/** A link attempt's answer in the chat itself. Telegram-only path (Slack links through the OAuth
 * callback below, not a webhook /start): its credential is a plain Worker secret, so no connection
 * is needed to resolve it. Never fails the webhook -- the link's outcome doesn't depend on it. */
async function sendBestEffort(
  adapter: ChannelAdapter,
  providerId: string,
  reply: OutboundReply,
  env: Env,
): Promise<void> {
  const credential = await resolveCredential(providerId, env, null);
  if (!credential) return;
  try {
    await adapter.send(reply, credential);
  } catch {
    // Best-effort by contract, see above.
  }
}

/** `GET /link/<provider>` -- a real redirect-based install hop. Telegram links through its
 * webhook instead (`extractLinkCode`), so this 404s for it; Slack's "Add to Slack" OAuth
 * callback (§4) is the one real user of this route. */
async function handleLink(
  providerId: string,
  request: Request,
  env: Env,
  now: number,
): Promise<Response> {
  const adapter = getAdapter(providerId);
  if (!adapter) return problem(404, `unknown or unsupported provider: ${providerId}`);
  if (providerId !== "slack") return problem(404, `${providerId} has no redirect-based link flow`);
  return handleSlackOAuthCallback(request, env, now);
}

/** The callback leg of "Add to Slack": verify the signed link code riding in OAuth's own
 * `state` param (exactly `oauth-router`'s own pattern, reused rather than reinvented -- §4),
 * exchange `code` for this workspace's bot token, bind the routing key, and store the token
 * encrypted in the connection's own Durable Object. There is no chat yet to send a welcome
 * message into (Slack's routing key is a workspace, not a channel), so the browser tab itself
 * carries the confirmation instead of a `send` call the way Telegram's webhook-driven link does. */
async function handleSlackOAuthCallback(
  request: Request,
  env: Env,
  now: number,
): Promise<Response> {
  const url = new URL(request.url);
  const providerError = url.searchParams.get("error");
  if (providerError) return problem(400, `slack authorization was not granted: ${providerError}`);

  const stateToken = url.searchParams.get("state");
  if (!stateToken) return problem(400, "missing state");
  const nowSeconds = Math.floor(now / 1000);
  const pending = await peekLinkCode(env, stateToken, nowSeconds);
  if (pending?.provider !== "slack") return problem(400, deadLinkText("slack"));

  const code = url.searchParams.get("code");
  if (!code) return problem(400, "missing code");

  // An exchange that fails leaves the link good, so a link code alone would pay for any number of
  // calls to Slack.
  if (!(await checkRateLimit(env, `link:${clientIp(request)}`, nowSeconds))) {
    return problem(429, "too many attempts to link -- open the same link again in a minute");
  }

  const exchanged = await slackExchangeCode(env, code, slackRedirectUri(url.toString()));
  if (!exchanged.ok) {
    return problem(
      502,
      `slack token exchange failed: ${exchanged.error} -- open the same link again to retry`,
    );
  }

  // Not before Slack has granted a workspace: until then the link has to survive a Slack that is
  // down, and a browser that stops waiting for it, which cancels this request where it stands.
  // Several callbacks can get here with one code, and only the one that deletes it goes on.
  const payload = await consumeLinkCode(env, stateToken, nowSeconds);
  if (!payload) return problem(400, deadLinkText("slack"));

  // First install wins (ADI-MONO-125), same check as Telegram's webhook-driven link, before the
  // Durable Object (and the already-spent OAuth code) commit this workspace to a connection.
  const existingOwner = await routingKeyOwner(env, "slack", exchanged.teamId);
  if (existingOwner && existingOwner !== payload.node) {
    return html(SLACK_ALREADY_CONNECTED_HTML);
  }

  const credential = await encryptCredential({ botToken: exchanged.botToken }, env.ROUTER_SECRET);
  const stub = env.NODE_CONNECTION.get(doId(env.NODE_CONNECTION, payload.node, "slack"));
  const linkRes = await stub.fetch("https://do/internal/connection/link", {
    method: "POST",
    body: JSON.stringify({
      connection: payload.connection,
      routing_key: exchanged.teamId,
      credential,
    }),
  });
  const linkOk = linkRes.ok;
  await linkRes.json(); // every response body must be drained, even unused -- see do.ts
  if (!linkOk) return problem(409, "connection was already linked, or is unknown");

  const claimed = await claimRoutingKey(env, "slack", exchanged.teamId, payload.node);
  return html(claimed ? SLACK_INSTALL_SUCCESS_HTML : SLACK_ALREADY_CONNECTED_HTML);
}

/** `POST /subscribe` -- verify the node token, then forward the upgrade itself to the owning
 * DO so it can accept the socket (§1, §2, §8). */
async function handleSubscribe(request: Request, env: Env, now: number): Promise<Response> {
  const url = new URL(request.url);
  const token = bearerToken(request) ?? url.searchParams.get("token");
  if (!token) return problem(401, "missing node token");

  const payload = await verifyNodeToken(token, env.ROUTER_SECRET, Math.floor(now / 1000));
  if (!payload) return problem(401, "invalid or expired node token");

  const stub = env.NODE_CONNECTION.get(doId(env.NODE_CONNECTION, payload.node, payload.provider));
  const forwardUrl = new URL("https://do/internal/subscribe");
  forwardUrl.searchParams.set("epoch", String(payload.epoch));
  return stub.fetch(new Request(forwardUrl.toString(), request));
}

interface SendBody {
  connection?: unknown;
  text?: unknown;
  thread?: unknown;
  /** An ephemeral provider-side indicator ("thinking…"), not a message -- alternative to
   * `text` (§4's `setThinking`, the Agents & AI Apps surface). Exactly one of the two is given. */
  status?: unknown;
}

/** `POST /send` -- the only path a reply takes (§1): resolve the connection's chat/team id
 * from its owning DO, then call the provider with this deployment's own credential. */
async function handleSend(request: Request, env: Env, now: number): Promise<Response> {
  const token = bearerToken(request);
  if (!token) return problem(401, "missing node token");

  const payload = await verifyNodeToken(token, env.ROUTER_SECRET, Math.floor(now / 1000));
  if (!payload) return problem(401, "invalid or expired node token");

  let body: SendBody;
  try {
    body = await request.json();
  } catch {
    return problem(400, "expected a JSON body");
  }
  const text = typeof body.text === "string" ? body.text : null;
  const status = typeof body.status === "string" ? body.status : null;
  if (typeof body.connection !== "string" || (text === null && status === null)) {
    return problem(400, "expected { connection, text } or { connection, status }");
  }

  const stub = env.NODE_CONNECTION.get(doId(env.NODE_CONNECTION, payload.node, payload.provider));

  const checkRes = await stub.fetch("https://do/internal/token/check", {
    method: "POST",
    body: JSON.stringify({ epoch: payload.epoch }),
  });
  const { valid } = (await checkRes.json()) as { valid: boolean };
  if (!valid) return problem(401, "node token no longer valid");

  const getRes = await stub.fetch("https://do/internal/connection/get", {
    method: "POST",
    body: JSON.stringify({ connection: body.connection }),
  });
  const { connection } = (await getRes.json()) as { connection: Connection | null };
  if (!connection || !connection.linked || !connection.routing_key) {
    return problem(404, "unknown or unlinked connection");
  }

  const adapter = getAdapter(payload.provider);
  const credential = adapter ? await resolveCredential(payload.provider, env, connection) : null;
  if (!adapter || !credential) {
    return problem(502, `provider ${payload.provider} is not configured on this deployment`);
  }

  const thread = typeof body.thread === "string" ? body.thread : undefined;
  const routingKey = connection.routing_key;
  try {
    if (status !== null) {
      // Absent for a provider with no such concept -- a no-op, not a failure, the same tolerance
      // the rest of this design gives an unrecognized optional thing.
      if (thread) await adapter.setThinking?.({ routingKey, thread }, credential, status);
    } else {
      const { node, provider } = payload;
      await adapter.send(
        { routingKey, text: text!, thread },
        credential,
        async (to) => (await moveChat(env, provider, { from: routingKey, to })) === node,
      );
    }
  } catch (e) {
    return problem(502, `send failed: ${String(e)}`);
  }
  return json({ ok: true });
}

/** `POST /token/refresh` -- the bearer is the token a node holds, the answer the one to hold from
 * now on: the same one while it is under half its life, else its epoch signed again (`do.ts`'s
 * `renewToken`). The old one isn't revoked, so a node that never got the answer can ask again.
 *
 * Unlike `/disconnect` this extends access rather than giving it up, so it doesn't take an expired
 * token; `/register` is the way back from there. */
async function handleTokenRefresh(request: Request, env: Env, now: number): Promise<Response> {
  const token = bearerToken(request);
  if (!token) return problem(401, "missing node token");

  const nowSeconds = Math.floor(now / 1000);
  const payload = await verifyNodeToken(token, env.ROUTER_SECRET, nowSeconds);
  if (!payload) return problem(401, "invalid or expired node token");

  const { node, provider, epoch } = payload;
  const stub = env.NODE_CONNECTION.get(doId(env.NODE_CONNECTION, node, provider));
  const res = await stub.fetch("https://do/internal/token/refresh", {
    method: "POST",
    body: JSON.stringify({ node, provider, epoch, now: nowSeconds }),
  });
  const { token: current } = (await res.json()) as { token: string | null };
  if (!current) return problem(401, "node token no longer valid");
  return json({ token: current });
}

interface DisconnectBody {
  connection?: unknown;
}

/** `POST /disconnect` -- tear a connection down (§1 step 4): the DO drops its own entry, this
 * handler drops the D1 routing row the DO can't reach itself, and the node token is revoked too
 * once the DO reports nothing else on this `(node, provider)` still needs it. */
async function handleDisconnect(request: Request, env: Env, now: number): Promise<Response> {
  const token = bearerToken(request);
  if (!token) return problem(401, "missing node token");

  // At any age: the routing row keeps every other node from linking this chat, so a node whose
  // token expired has to be able to let go of it. Tearing down is all an old token is good for.
  const payload = await verifyNodeToken(token, env.ROUTER_SECRET, Math.floor(now / 1000), Infinity);
  if (!payload) return problem(401, "invalid node token");

  let body: DisconnectBody;
  try {
    body = await request.json();
  } catch {
    return problem(400, "expected a JSON body");
  }
  if (typeof body.connection !== "string" || !body.connection) {
    return problem(400, "expected { connection }");
  }

  const stub = env.NODE_CONNECTION.get(doId(env.NODE_CONNECTION, payload.node, payload.provider));

  // Same posture as /send: a token whose epoch the DO no longer recognizes (already revoked by
  // an earlier disconnect) must not be able to act on a connection registered after that, even
  // though its signature still checks out.
  const checkRes = await stub.fetch("https://do/internal/token/check", {
    method: "POST",
    body: JSON.stringify({ epoch: payload.epoch }),
  });
  const { valid } = (await checkRes.json()) as { valid: boolean };
  if (!valid) return problem(401, "node token no longer valid");

  const disconnectRes = await stub.fetch("https://do/internal/disconnect", {
    method: "POST",
    body: JSON.stringify({ connection: body.connection }),
  });
  if (!disconnectRes.ok) {
    await disconnectRes.json(); // every response body must be drained, even unused -- see do.ts
    return problem(404, "unknown connection");
  }
  const { routing_key, token_revoked } = (await disconnectRes.json()) as {
    routing_key: string | null;
    token_revoked: boolean;
  };

  if (routing_key) {
    await env.ROUTING_KEYS.prepare(
      "DELETE FROM routing_keys WHERE provider = ? AND routing_key = ?",
    )
      .bind(payload.provider, routing_key)
      .run();
  }

  return json({ ok: true, revoked: token_revoked });
}
