# adi-secrets

Encrypted, scoped secrets for the ADI platform. Each secret is one AEAD-encrypted
`<name>.toml` under `~/.adi/mono/secrets/`, in one of two scopes:

- **global** — `secrets/global/<NAME>.toml`, available everywhere.
- **per-project** — `secrets/projects/<project-id>/<NAME>.toml`, scoped to an `adi-projects`
  id, and **overriding** a global secret of the same name when a run resolves its environment.

Scope is the platform-wide `project: Option<&str>` convention — `None` is global. A secret's
**name is an environment-variable name** (`[A-Za-z_][A-Za-z0-9_]*`); its value is delivered to
runs under that literal name.

## Encryption

Values are sealed with **XChaCha20-Poly1305**: a 256-bit master key, a fresh random 192-bit
nonce per write, and the secret's own location (`"<scope>/<name>"`) as additional authenticated
data — so a ciphertext copied into a different file, or a tampered tag, fails to decrypt rather
than returning a wrong or foreign value. Metadata (name, description, timestamps) is plaintext;
only the value is ciphertext. Files are written `0600`, their directories `0700`.

Only `reveal(scope, name)` and `resolve(project)` ever produce a plaintext value;
`list`/`get` return metadata alone, and the `Secret` view struct has no value field, so
metadata can't leak a value.

## ⚠️ Master key

The master key is a 32-byte value in a `0600` key-file at `~/.adi/mono/secrets/.master-key`
(base64), generated on first use. It is **not** in the macOS keychain: secrets are injected into
**headless** runs (the `adi-app` LaunchAgent, detached trigger/agent children), which a keychain
prompt would block.

The key sits beside the ciphertext, so this defeats plaintext-in-TOML, accidental commits, and
casual reads — **not** a full-store backup that captures the key too. If you sync or back up
`~/.adi/mono`, either exclude `.master-key`, or relocate the key outside the store with
`ADI_SECRETS_KEY_FILE=/path/to/key`. Losing/rotating the key strands every existing ciphertext,
so a present-but-invalid key file is an error, never silently regenerated.

## OAuth secrets

A secret's value can be a plain string **or** a token obtained through an OAuth flow. For the
latter, `set_oauth(scope, name, OAuthToken, description)` stores:

- the **access token** as the secret's own encrypted value — so it injects into runs and reveals
  exactly like any other secret (a `GITHUB_TOKEN` secret still injects as `$GITHUB_TOKEN`);
- the **refresh token** encrypted separately (distinct AAD), never surfaced to clients — only
  `reveal_refresh` reads it, server-side, to mint a new access token;
- plaintext **metadata**: provider, `obtained_at`, `expires_at`, `scope`, `via_relay`, and
  whether a refresh token is held.

The `Secret` view carries an `OAuthInfo` (provider / lifetime / `has_refresh` / `via_relay`) but
never a token. A plain `set` on an OAuth secret drops its provenance (it becomes a text secret
again).

**Two sources mint an OAuth secret, and `via_relay` is the one thing on disk that says which —
provider id alone can't, since both can mint e.g. a `google` secret:**

- **`oauth-router`** (`via_relay: false`) — the browser runs the provider flow against the
  shared [`oauth-router`](../../apps/oauth-router) worker, the token returns in the redirect
  fragment, and the app posts it to `set_oauth`. Renewal here is **manual**: a person (or the
  web UI's "Refresh" button, `POST /api/secrets/refresh`) decrypts the refresh token, exchanges
  it at the router's `/refresh/<provider>` (which holds the client secret), and re-stores the
  fresh token. Reading this kind of secret (`reveal`, `resolve`, the CLI) never refreshes it —
  it is handed back exactly as stored, stale or not.
- **The callback relay** (`via_relay: true`, `adi-oauth`, ADI-MONO-248) — this node registers
  its own callback URL on `callback.withadi.dev`, runs the whole PKCE exchange itself (client
  secret never leaves this node), and writes the result through `adi_oauth::token::store_token`.
  **Reading this kind of secret refreshes it automatically** whenever the stored access token is
  at or past expiry and a refresh token is held: `adi_oauth::token::read_access_token` does the
  check-and-maybe-refresh, and every value-returning read of a secret goes through it via
  [`adi_oauth::token::reveal_or_refresh`] — `POST /api/secrets/reveal`, `adi-mono secrets read`,
  `secrets get --reveal`, and the env injection into an agent or trigger run just before launch
  (best-effort; a long-running process can still outlive the token it launched with). A
  cross-process advisory lock (`Secrets::lock`, an OS `flock` beside the secret's manifest)
  serializes the refresh itself, so two concurrent readers of the same expired secret — in this
  process or another (`adi-app` and `adi-mono` are separate processes) — spend its rotating
  refresh token exactly once; the second just re-reads what the first stored. A project rename
  takes the same lock for each secret that holds a refresh token, so it waits for such a refresh
  and moves the token it stored. The manual renewal of an `oauth-router` secret takes no lock, and
  a rename does not wait for it: the renamed project can be left with a refresh token the provider
  has just retired, and the new one under the old id.

This module itself never talks to a provider's token endpoint — `adi-oauth` is the only crate
that does, reading/writing through `adi_secrets::Secrets` like any other caller.

## Injection into runs

A run inherits `resolve(project)` — every global secret plus the run's project's (project
overrides global) — as env vars under their literal names, a namespace distinct from the
`ADI_<KEY>` trigger-settings convention. Reserved platform vars (`PATH`, `ADI_TRIGGER*`) always
win, so a secret can't shadow them. Wired into `adi-triggers` (fire + supervised background) and
`adi-agents` (the detached process/harness backends and the tmux session) — both refresh any due
callback-relay OAuth secret in scope first (see above), through `adi-oauth`'s own sync-bridged
`refresh_relay_secrets_sync`/`relay_secrets_in_scope`, so `resolve` itself stays a plain,
never-refreshing read.

Resolving an empty store touches no key, so a system that never uses secrets never materializes
one just by firing triggers or launching agents.

## Surfaces

- **Library**: `Secrets::{open, set, get, reveal, list, list_all, remove, resolve, lock}`.
- **CLI**: `adi-mono secrets {set,get,list,rm,read}` with `--global` / `--project <id>` and
  `--reveal` on `get`. `set` reads the value from an argument or stdin. `get --reveal`/`read`
  are refresh-aware (see "OAuth secrets" above); every other verb is metadata-only or plain.
- **HTTP API** (`adi-app`): `GET /api/secrets`, `POST /api/secrets/{set,remove,reveal,refresh}`.
  `reveal` is refresh-aware; `refresh` is the oauth-router-only manual renewal (its own README
  section above).
- **Web UI**: a Secrets page and a per-project panel (values masked; reveal is deliberate).
