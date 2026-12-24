# adi-channel-router

The channel router: one ADI agent, reachable from Telegram, Slack, and whatever comes after
them. Deployed as a Cloudflare **Worker** (not Pages -- a Durable Object
has to hold each node's socket; see below) on **`hooks.withadi.dev`**. It holds the bot credentials, verifies each
service's webhook signature, maps the service's routing key (chat id, team id, ...) to a
subscribed node, and forwards the event over that node's own outbound WebSocket -- queuing it
if the node is offline.

```
Telegram / Slack ──webhook──▶  channel-router (this)
                                  │  verifies the service's signature
                                  │  routing key (chat id, team id, …) → node
                                  ▼
                                Durable Object "NodeConnection"
                                  │  outbound WebSocket, held open by the node
                                  │  queues while the node is offline
                                  ▼
                                node (adi-channels crate, ADI-MONO-121)
```

This app builds the routes and storage, the WebSocket protocol and the adapter interface
(Telegram only -- Slack is a registry stub, see below).

Same conventions as its sibling [`apps/oauth-router`](../oauth-router): a provider registry of
public facts, credentials from env keyed on the provider id, signed expiring tokens, small
modules, vitest. It differs from oauth-router in one load-bearing way: it needs a **Durable
Object** per node to hold that node's outbound socket and offline queue, which Pages Functions
cannot hold -- so this one is a Worker, with its own D1 database for the one lookup that has to
happen before a node is even known.

## Routes

| Route | Method | Who calls it | What it does |
| --- | --- | --- | --- |
| `GET /` · `GET /health` | GET | anyone | JSON: service name, enabled providers. |
| `POST /webhook/<provider>` | POST | the service | Verify the service's signature, resolve the routing key to a node via the `routing_keys` D1 table, forward the event to that node's `NodeConnection` Durable Object. A `/start <code>` (Telegram) is a link attempt, not an ordinary message -- consumed here, never reaches `normalize`. Nor does the news that a chat has a new id, which moves its link there. Always `200`s once the signature checks out: delivery to the node isn't on this request's critical path. |
| `GET /link/<provider>` | GET | the service's own install flow | A real redirect-based link hop. Telegram links through its webhook instead, so this 404s for it; Slack's "Add to Slack" OAuth callback is the one real user -- it verifies the signed `state`, exchanges `code` for that workspace's bot token, and binds the routing key. The link is spent once Slack has granted a workspace: if Slack refuses or cannot be reached, the page says so, and the same link can be opened again. Rate-limited per IP, since every such try is a call to Slack. |
| `POST /subscribe` | POST | a node | Upgrade to WebSocket. `Authorization: Bearer <node-token>` (or `?token=`) identifies the `(node, provider)` Durable Object this socket belongs to. |
| `POST /send` | POST | a node | `{ connection, thread, text }` or `{ connection, thread, status }`. Resolves the connection's chat/team id from its Durable Object and posts through the provider's own adapter with this deployment's credential (Telegram: a Worker secret; Slack: the connection's own encrypted bot token) -- the only path a reply takes; a bot token never reaches a node. `thread` is the one the message being answered came with: the Slack channel or thread, or the Telegram topic, to answer in. Slack needs it; without it a Telegram answer goes to the chat itself. `status` instead of `text` is an ephemeral provider-side indicator (Slack's `assistant.threads.setStatus`, "thinking…") rather than a message; a no-op for a provider with no such concept. |
| `POST /register` | POST | any node | Mint a node token (first call for a `(node, provider)` pair only -- later calls reuse it, renewed as `/token/refresh` would) plus a fresh pending connection, a signed link code, and the install/link URL(s). Open to any node (ADI-MONO-125), rate-limited per IP and capped per node on pending connections: at most 20 that nobody has linked, each counted for a day, though kept on file until the node disconnects it. `ROUTER_ADMIN_SECRET` is an optional bearer that skips both. |
| `POST /token/refresh` | POST | a node | `Authorization: Bearer <node-token>`, no body. Answers `{ token }`, the one to hold from now on: the same token for its first 200 days, after that a new one good for another 400. Optional -- the old token isn't revoked, and works until its own 400 days are up. `401` once the token has expired or been revoked; `/register` is the way back. |
| `POST /disconnect` | POST | a node | `{ connection }`. Drops the connection from its Durable Object and the D1 routing row, and revokes the node token too once nothing else on this `(node, provider)` still needs it (ADI-MONO-122, closing the gap flagged below). Takes an expired token as well, though not a revoked one, so a node can always let go of a chat. |

## Providers

The registry is [`src/providers.ts`](src/providers.ts); adapters are one file per service under
[`src/adapters/`](src/adapters/).

- **`telegram`** -- `TELEGRAM_BOT_TOKEN` + `TELEGRAM_SECRET_TOKEN` enable it;
  `TELEGRAM_BOT_USERNAME` (public) builds `t.me/<bot>?start=<code>` install links. One bot token,
  a Worker secret, shared by every workspace -- sorry, every chat. `setThinking` is
  `sendChatAction` with `action: "typing"` -- there's no cancel call, so clearing (`status: ""`)
  is a no-op. In a group with topics a reply goes to the topic the question was asked in, and the
  router's own answer to a link code to the one the code was sent in, or to the group itself if
  Telegram refuses that, as it does once the topic is closed or deleted. Telegram refuses a message
  over 4096 characters, so a longer reply goes out as several, each ending at a
  blank line, a newline or a space where there is one; ten at most, and a reply that needs more ends
  with a note that the rest was cut. Only text is forwarded (the only address Telegram has for a
  file contains the bot's token): for a photo, a document, a voice message, a sticker, a location
  and so on the agent gets the caption, if there is one, and a note of what was attached. A message
  from Telegram's rich text editor arrives as plain text, with such a note for each photo or file in
  it. A service message (somebody joined, a message was pinned) is not forwarded at all, nor is an
  edit: a node cannot change a message it already has, and its agent would answer the edit as one
  more question. Only a link code is read from an edit, so that a mistyped one can be corrected.
  A group that becomes a supergroup (a topic, a public name or many members make it one) gets a new
  id, and its link moves there: when Telegram's service message about it comes, from the old chat or
  from the new one, or when Telegram refuses an answer under the old id, which then goes to the new
  one. The agent starts a new conversation there, because a node keeps one per chat
  id, and the node goes on listing the old id. A group that was upgraded before the router did this
  moves with the next answer sent to it. If there is none, it has to be linked again.
- **`slack`** -- `SLACK_CLIENT_ID` + `SLACK_CLIENT_SECRET` + `SLACK_SIGNING_SECRET` enable it
  (ADI-MONO-123, [`src/adapters/slack.ts`](src/adapters/slack.ts)). Unlike Telegram, the bot
  token itself isn't one of these: Slack hands back a different token per workspace at "Add to
  Slack" time, so it's stored encrypted inside that one connection's own Durable Object instead of
  as a Worker secret (`state.ts`'s `encryptCredential`/`decryptCredential`). `slack-manifest.yaml`
  is the app manifest -- paste it at `api.slack.com/apps` to create the real app in one step
  (ADI-MONO-124, Igor's call). `resolveSenderName` (a follow-up to ADI-MONO-123) calls
  `users.info` to turn a sender id into a display name, cached in-memory for ten minutes, a thousand
  names at most -- `users:read` is the scope it needs, now in both the bot scope list and the
  manifest. Files sent with a message are named at the end of its text, with a note that they are
  not passed on: a node hands its agent nothing but the text, and has no token to open the address
  Slack gives for a file. An edit is not forwarded, for the same reason as with Telegram. Slack
  sends a mention again when its message is edited, and does not say whether the bot was mentioned
  before the edit. So adding the mention to a message that is already posted does not reach the
  agent either: that takes a new message.

## Configuration

| Name | Kind | Purpose |
| --- | --- | --- |
| `ROUTER_SECRET` | secret | HMAC key signing node tokens and link codes. `openssl rand -hex 32`. |
| `ROUTER_ADMIN_SECRET` | secret | Optional bearer for `POST /register` (ADI-MONO-125) that skips its per-IP rate limit and per-node pending-connection cap. Not required for an ordinary node to register. |
| `TELEGRAM_BOT_TOKEN` | secret | The one Telegram bot ADI runs. |
| `TELEGRAM_SECRET_TOKEN` | secret | `secret_token` set at `setWebhook` time; echoed back on every delivery. |
| `TELEGRAM_BOT_USERNAME` | var | Public -- builds the `t.me/<bot>?start=<code>` install link. |
| `SLACK_CLIENT_ID` | secret | The Slack app's OAuth client id (public-ish, but kept a secret alongside its pair below for one `wrangler secret put` story). |
| `SLACK_CLIENT_SECRET` | secret | Exchanges an OAuth `code` for a workspace's bot token. |
| `SLACK_SIGNING_SECRET` | secret | Verifies `X-Slack-Signature` on every webhook delivery. |
| `NODE_CONNECTION` | Durable Object binding | One `NodeConnection` object per `(node, provider)` pair. |
| `REGISTER_LIMITER` | Durable Object binding | One object per client IP and use -- the rate limits of open `POST /register` (ADI-MONO-125) and of Slack's `GET /link/slack`, ten a minute each. |
| `ROUTING_KEYS` | D1 binding | `provider, routing_key -> node_id`. The only lookup that runs before a node is known. |

Vars live in [`wrangler.toml`](wrangler.toml); secrets are set with `wrangler secret put <NAME>`
and never committed.

## Develop

```bash
cd apps/channel-router
bun install

cp .dev.vars.example .dev.vars   # fill in local secrets (git-ignored)
bun run dev                      # wrangler dev

bun run typecheck                # tsc --noEmit
bun run test                     # vitest, inside the real Workers runtime (miniflare)
```

The suite runs through `@cloudflare/vitest-pool-workers`, not plain Node -- unlike
oauth-router's logic, this router's correctness is inseparable from two Workers-only
primitives (Durable Objects, D1), so the tests need the real runtime underneath them, reading
its bindings straight from `wrangler.toml` (see [`vitest.config.ts`](vitest.config.ts)). D1
migrations ([`migrations/`](migrations/)) are applied once per test file via `beforeAll` (see
[`test/migrate.ts`](test/migrate.ts)); per-test storage isolation is turned off
(`isolatedStorage: false`) because a Durable Object that holds a WebSocket open past the
request that created it -- exactly `do.ts`'s subscribe/queue path -- hits a known
incompatibility with that isolation in this pool version. Every test already uses a freshly
randomised node id per connection, so sharing storage across tests within a file costs nothing.

## Deployed: `https://hooks.withadi.dev` (ADI-MONO-124)

Live on the withadi.dev Cloudflare account since 2026-10-02, Telegram (`@withadi_bot`) and Slack
both enabled and tested end to end against a real node. What is there:

- Worker `adi-channel-router`, `hooks.withadi.dev` as a **custom domain** (`routes` in
  `wrangler.toml`). A zone pattern route would not create the DNS record and would deploy green
  into NXDOMAIN.
- D1 `adi-channel-router-routing-keys` (`952242e4-…`), migrations 0001 and 0002 applied `--remote`.
- `NodeConnection` as a **SQLite-backed** Durable Object (`new_sqlite_classes`): it is the only
  kind a free-plan account can create, and a class can't switch backend once it's deployed.
- Secrets set on the Worker, never in the repo: `ROUTER_SECRET`, `ROUTER_ADMIN_SECRET`,
  `TELEGRAM_SECRET_TOKEN` (generated with `openssl rand -hex 32`, also kept on hetzner-adi as
  `CHANNEL_ROUTER_<NAME>` in `adi-mono secrets`), `TELEGRAM_BOT_TOKEN`, and the three `SLACK_*`.
- Telegram `setWebhook` → `https://hooks.withadi.dev/webhook/telegram` with `secret_token`.

Redeploy (node ≥ 22; the Cloudflare token needs Workers *and* D1 edit):

```bash
bun x wrangler d1 migrations apply adi-channel-router-routing-keys --remote && bun x wrangler deploy
```

A node points at it with `ADI_CHANNEL_ROUTER_URL=https://hooks.withadi.dev`.
`ADI_CHANNEL_ROUTER_ADMIN_SECRET` is optional (ADI-MONO-125) -- an ordinary node registers
without it, rate-limited and capped instead of gated; only an operator's own node that wants to
skip those limits needs to set it.

What the first live test found, none of it reachable by the local suite:

- **Telegram drops a long `start` parameter.** The limit is 64 chars of `[A-Za-z0-9_-]`, and the
  signed link code (~200 chars, with a dot) never arrived. `/register` now hands out a 22-char
  random handle and parks the signed code in D1 (`link_codes`, migration 0002). The webhook and
  the Slack OAuth callback consume it once.
- **Ten minutes was too short.** The operator wasn't at the screen in time, twice, and an expired
  `/start` was acked in silence. TTL is now an hour, and a dead code is answered in the chat.
- Node-side fixes from the same test live in `crates/adi-channels`, under ADI-MONO-124.

## Security notes

- **Signed, expiring tokens, no session store** -- same posture as oauth-router's `state`: a
  node token and a link code are both HMAC-signed over `ROUTER_SECRET` and carry their own
  issued-at, verified fresh on every use (see `src/state.ts`) -- except on `/disconnect`, which
  only gives access up.
- **Token scopes.** A node token is scoped to exactly `(node id, provider)` -- it cannot read or
  send on a different node's connections, and a Telegram token cannot open a Slack socket. The
  `thread` a node sends does not lead out of its connection either. One Telegram bot is in
  everybody's chats, so a `status` for a thread in any other chat is refused, and a `text` goes to
  the connection's own chat whatever the thread says, which only picks a topic in it. A Slack
  connection's bot token opens its own workspace alone.
- **`POST /register` is open, not admin-gated** (ADI-MONO-125) -- rate-limited per IP and capped
  per node on pending connections instead, since registering grants nothing by itself; the actual
  access-control boundary is linking, which still needs Start/Allow from the chat/workspace
  itself. `ROUTER_ADMIN_SECRET` is an optional bearer that skips both limits; `/subscribe` and
  `/send` run on the node token alone either way.
- **First install wins** (ADI-MONO-125) -- a link for a chat/team id another node already owns is
  refused, with an explanation, before the owning Durable Object is ever touched. The same node
  relinking a routing key one of its own earlier connections already held still works.
- **A link moves to another chat id on Telegram's word alone** -- the fields of its own service
  message, or of its answer to `sendMessage`. The same fields in anything a message quotes or holds
  are not read. A link never moves to a chat that has one already, and an answer from the old one is
  not sent there if that belongs to another node.
- **Signature checks run before anything else touches a webhook body.** An unverified Telegram
  webhook is refused with a generic `400`, never reaching the Durable Object.
- **Bot credentials never leave the router.** `POST /send` is the only path a reply takes; a
  node never calls Telegram or Slack directly. Anybody can register a node, so no message or
  answer sent to one may hold a credential, and that includes the text of an error: the Bot API
  has the token in every address, and an exception from `fetch` can quote the address. A redirect
  from Telegram or Slack is not followed, and is an error like any other status: neither redirects
  its API, and the runtime would take a Slack credential along to whatever host the answer names.
  The "credentials stay in the router" tests in [`test/do.test.ts`](test/do.test.ts) hold every
  provider to this, and the Worker's log with it. A provider with no updates listed there fails.
- **Slack's per-workspace bot token is encrypted at rest.** Unlike Telegram's single Worker
  secret, Slack hands back a different token per workspace at OAuth time, stored inside that
  connection's own Durable Object -- `state.ts`'s `encryptCredential` (AES-GCM, a key derived
  from `ROUTER_SECRET`, never the raw secret itself) runs before every `ctx.storage.put`, and
  `decryptCredential` runs only in `router.ts`, at the moment `/send` actually needs the
  plaintext. Never written to D1, never returned to a node.
- **The allowlist is enforced on the node, not here** -- this router
  forwards every webhook for a linked routing key regardless of sender; a bug here can leak a
  message, never grant a reply from an agent a sender isn't allowed to talk to.
- **Zero-copy, explicitly for Slack too** (and the
  `slack-agentexchange-listing-2026` research report §4): message content lives only in the DO's
  redelivery queue until acked, the same as every other provider -- nothing about Slack's
  listing requirements needs this router to hold anything longer.

## ADI-MONO-122: `/disconnect` and the epoch counter

ADI-MONO-120 shipped without a disconnect route on purpose (see below); ADI-MONO-122 closes
that gap with `POST /disconnect` (auth and shape above) plus one fix it required: `register`'s
epoch was hardcoded to `1` for every freshly minted token, which `state.ts`'s own doc already
promised wasn't the plan ("minting or revoking bumps the epoch the owning Durable Object has on
file") but nothing before this task ever revoked anything to notice. A revoked-but-still-
correctly-signed token would otherwise pass `/internal/token/check` against a connection
registered *after* the revoke, since that check only compares epoch numbers. Fixed with a
durable `epoch_counter` in the Durable Object's own storage that survives a token being deleted
(unlike the token record itself) and always hands out one past the highest epoch this object has
ever minted.

## ADI-MONO-123: the Slack adapter

`src/adapters/slack.ts`, plus what it needed from the rest of the router:

- **`verify` gained a third `now` parameter.** Slack's signature scheme needs a freshness check
  (reject a webhook whose `X-Slack-Request-Timestamp` is more than five minutes off) that
  Telegram's secret-path-segment check never needed; `router.ts`'s `handleWebhook` already had
  `now` (from `handle`'s own test-pinnable clock), so this is the same param, threaded one level
  further. Telegram's own `verify` is unchanged -- a TS interface method may be implemented with
  fewer parameters than it declares, same as `extractLinkCode`'s optionality.
- **`challengeResponse` is new on `ChannelAdapter`**, the same "uniform optional hook" shape
  `extractLinkCode` already set: Slack's one-time `url_verification` handshake has to be echoed
  back verbatim (`{ challenge }`) rather than routed anywhere, and the webhook handler needs a
  provider-neutral way to ask "is this that handshake?" without hard-coding Slack's envelope
  shape into `router.ts` itself.
- **`setThinking` is new on `ChannelAdapter`**, optional, absent for Telegram -- Slack's
  `assistant.threads.setStatus` ("thinking…", the Agents & AI Apps surface). `POST /send`'s body
  now accepts `{ connection, thread, status }` as an alternative to `{ connection, text }`; a
  provider with no such concept just no-ops.
- **`Connection` gained an optional `credential` field** -- Slack's per-workspace bot token,
  AES-GCM ciphertext under `ROUTER_SECRET` (`state.ts`'s new `encryptCredential`/
  `decryptCredential`), set by `do.ts`'s `link()` and read back only by `router.ts`'s
  `resolveCredential`. Telegram's credential is still a plain Worker secret and never touches
  this field.
- **`resolveCredential` became `async` and takes the connection, not just `env`.** Telegram's
  credential was always resolvable from `env` alone; Slack's lives inside the connection the
  router already fetched for `/send`, so the function's shape had to widen to reach it -- every
  call site (`handleLinkAttempt`, `handleSend`) now `await`s it.
- **`GET /link/<provider>` is real now, for Slack.** ADI-MONO-120 left it 404ing for every
  provider on purpose ("not built in this task"); this task is that task. The signed link code
  rides as OAuth's own `state` param -- the same code `/register` already mints, reused directly
  rather than wrapped in a second signature, since it already carries `(node, provider,
  connection)` and an expiry.

## ADI-MONO-123 follow-up: `resolveSenderName`

Closes the one gap ADI-MONO-123's own notes above flagged rather than fixed:

- **`ChannelAdapter.resolveSenderName` is new**, the same uniform-optional-hook shape as
  `setThinking`/`challengeResponse`. `router.ts`'s webhook handler calls it right after
  `normalize` for every message `normalize` produced, once it has fetched the connection and
  resolved its credential anyway (the same lookup `/send` already does) -- so `normalize` itself
  never had to widen its own signature to reach a credential, the option ADI-MONO-123 had
  declined.
- **Slack's implementation is `users.info`**, cached in-memory keyed by `<bot token>:<sender
  id>` for ten minutes (zero-copy: nothing but an id and a resolved name is ever held, and the
  keying means two workspaces never collide on the same short user id). `users:read` is the new
  scope this needs -- added to both `SLACK_BOT_SCOPES` and `slack-manifest.yaml`. Telegram has no
  implementation; its `sender.name` already comes for free off the update itself.
- A lookup failure (no credential yet, a Slack API error) just leaves `normalize`'s own raw-id
  guess standing on `sender.name` -- it never fails the webhook delivery over a display name.

The node side's own follow-up (actually calling `setThinking` when dispatching, and clearing it
when a run finishes) lives in `crates/adi-channels` (the ADI-MONO-123 follow-up), not here -- this router's own half of that (the `/send` `status`
field, Slack's `setThinking`) was already built in ADI-MONO-123 itself.

## Corrections made to the original design while building this

- **The Durable Object key is `(node, provider)`, not `node` alone.** §1 originally said "one
  Durable Object per node, keyed by node id"; §2 already required two sockets through two
  different Durable Objects for a node on both Telegram and Slack, which only both hold if the
  key is the pair. Taken as the pair (also exactly the granularity §8 scopes a node token to).
- **A Telegram photo is not resolved to an address.** §4's worked-through Telegram section has
  `normalize` call `getFile` before forwarding one, but the address that gives,
  `https://api.telegram.org/file/bot<token>/…`, would hand the bot's token to the node. The text
  says that there was a photo instead, and `normalize` takes no `env`, so an adapter has no
  credential at hand while it builds a message.
- **`ChannelAdapter.extractLinkCode` is new**, not in the original §4 signature. Telegram's
  `/start <code>` arrives as an ordinary webhook (§4 already says so), so the webhook handler
  needs a uniform, optional way to ask "is this a link attempt?" without hard-coding Telegram's
  command syntax into `router.ts`.
- **§1's route table has no `/disconnect`**, even though §7's CLI table calls for one and
  describes what it should do to the router. Left unbuilt here on purpose: ADI-MONO-120's own
  build list (§9) names exactly `/subscribe`/`/send`/`/webhook`/`/link`/`/register` and nothing
  else, so this is flagged for whichever task adds `adi-mono channels disconnect`, not fixed in
  this one.

## ADI-MONO-125: hardening before the merge to main

Three fixes made before Channels left its feature branch, all in `router.ts`/`do.ts` unless noted:

- **Open self-registration.** `POST /register` no longer requires `ROUTER_ADMIN_SECRET` -- a
  friend's own install has no way to hold our operator credential, so gating minting on it meant
  nobody but our own node could ever connect a chat. Throttled instead: a per-IP sliding-window
  rate limit and a per-node cap on never-linked connections, both new Durable Objects
  (`rate_limiter.ts`'s `RegisterLimiter`, and a count inside `NodeConnection`'s own `register()`)
  rather than Workers' native Rate Limiting binding, which can't be handed the test-pinned clock
  every other time-sensitive check here already takes. `ROUTER_ADMIN_SECRET` remains, now as an
  optional bearer that skips both -- present-but-wrong still 401s, it never silently downgrades to
  the throttled path. The node (`adi_channels::connect`, `router_api::RouterApi::register`) and
  the CLI/panel no longer need it either.
- **First install wins.** A link for a chat/team id another node already owns is refused --
  checked against the D1 `routing_keys` row *before* the owning Durable Object is touched, so a
  refusal leaves nothing to unwind. The person is told why, in the chat (Telegram's `sendMessage`)
  or on the OAuth callback page (Slack's `SLACK_ALREADY_CONNECTED_HTML`). The same node relinking
  a routing key one of its own earlier connections already held still works with no `/disconnect`
  first -- `NodeConnection::link()` releases that earlier connection cleanly instead of refusing.
- **Telegram "Add to a group".** `/register`'s response grew `install_url_group` --
  `t.me/<bot>?startgroup=<code>`, Telegram's own "add this bot to a group" deep link, which
  resolves to the exact `/start <code>` message the webhook already handles (including the
  `/start@<bot> <code>` form a group sends it in -- the existing regex already accepted that).
