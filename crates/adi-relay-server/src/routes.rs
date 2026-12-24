//! The six routes: sender ingress, register/list/delete, pull, and health. Each handler is a
//! plain function from state + an already-parsed request to a
//! [`Response`] — `main.rs`'s accept loop owns the socket and the method/path dispatch; nothing
//! here touches a `TcpStream`, which is what makes every case below testable without one.

use std::collections::HashMap;

use adi_relay::openssh::Fingerprint;
use base64::Engine as _;
use ed25519_dalek::VerifyingKey;
use serde::{Deserialize, Serialize};

use crate::auth::{self, AuthOutcome};
use crate::config::Mode;
use crate::store::{CallbackSummary, DeleteOutcome, PulledCallbackRecord, PulledRecord};
use crate::{AppState, Response, err, now_secs, ok, today};

const BASE32_ALPHABET: &[u8; 32] = b"abcdefghijklmnopqrstuvwxyz234567";

/// `"wh_" + 22 random lowercase-base32 characters` (~110 bits — unguessable is the entire
/// protection a sender gets). `% 32` of a uniform byte is itself uniform (256 is an
/// exact multiple of 32), so this needs no rejection sampling.
fn mint_endpoint_id() -> String {
    use rand::TryRng as _;
    let mut bytes = [0u8; 22];
    rand::rngs::SysRng
        .try_fill_bytes(&mut bytes)
        .expect("the OS random source is unavailable");
    let mut id = String::with_capacity(25);
    id.push_str("wh_");
    for b in bytes {
        id.push(BASE32_ALPHABET[usize::from(b % 32)] as char);
    }
    id
}

/// Same scheme as [`mint_endpoint_id`], `"cb_"` instead of `"wh_"` — the two id namespaces never
/// collide, which is what lets the root path dispatch (`main.rs::dispatch`) tell a callback
/// ingress hit apart from every other route without a prefix segment of its own.
fn mint_callback_id() -> String {
    use rand::TryRng as _;
    let mut bytes = [0u8; 22];
    rand::rngs::SysRng
        .try_fill_bytes(&mut bytes)
        .expect("the OS random source is unavailable");
    let mut id = String::with_capacity(25);
    id.push_str("cb_");
    for b in bytes {
        id.push(BASE32_ALPHABET[usize::from(b % 32)] as char);
    }
    id
}

fn decode_sealing_key(b64: &str) -> Result<[u8; 32], ()> {
    base64::engine::general_purpose::STANDARD
        .decode(b64)
        .map_err(|_| ())?
        .try_into()
        .map_err(|_| ())
}

/// The shared first step of every route except ingress (which has none at all) and `/healthz`:
/// verify the signature, then — self-host only — check `authorized_keys`, the optional shared
/// secret, and the optional IP allowlist. A key not in the file is `403 unknown_key` everywhere,
/// not just at registration, since nothing gets this far without first registering; the same
/// code covers all three self-host gates alike, since they are the same kind of refusal — this
/// caller may not be here.
fn authenticate(
    state: &AppState,
    headers: &HashMap<String, String>,
    method: &str,
    path_and_query: &str,
    body: &[u8],
    remote_ip: &str,
) -> Result<VerifyingKey, Response> {
    let outcome = auth::authenticate(
        &state.store,
        headers,
        method,
        path_and_query,
        body,
        now_secs(),
    )
    .map_err(|e| err(500, "internal_error", e.to_string()))?;
    let key = match outcome {
        AuthOutcome::Ok(key) => key,
        other => return Err(err(401, other.error_code(), "signature check failed")),
    };
    if let Some(self_host) = state.config.self_host.as_ref() {
        let authorized = state
            .authorized_keys
            .as_ref()
            .is_some_and(|keys| keys.is_authorized(&key));
        if !authorized {
            return Err(err(
                403,
                "unknown_key",
                "this key is not in authorized_keys",
            ));
        }
        if let Some(refusal) = auth::check_shared_secret(self_host, headers) {
            return Err(refusal);
        }
        if let Some(refusal) = auth::check_ip_allowlist(self_host, remote_ip) {
            return Err(refusal);
        }
    }
    Ok(key)
}

// ---- 5.6 GET /healthz --------------------------------------------------------------------

#[must_use]
pub fn health() -> &'static str {
    "ok"
}

// ---- 5.1 sender ingress -------------------------------------------------------------------

#[derive(Debug, Serialize)]
struct IngressAck {
    ok: bool,
}

/// `POST|GET|PUT|PATCH|DELETE /h/<endpoint-id>` — capture the request verbatim, sealed, queued
/// for the owning node's next `pull`. Unauthenticated by design: a sender cannot sign with the
/// node's key, so the id itself is the only gate.
pub fn ingress(
    state: &AppState,
    endpoint_id: &str,
    method: &str,
    query: &str,
    headers: &HashMap<String, String>,
    body: &[u8],
) -> Response {
    let endpoint = match state.store.get_endpoint(endpoint_id) {
        Ok(Some(e)) => e,
        Ok(None) => return err(404, "not_found", format!("no such endpoint: {endpoint_id}")),
        Err(e) => return err(500, "internal_error", e.to_string()),
    };

    let now = i64::try_from(now_secs()).unwrap_or(0);
    let recent = state
        .store
        .records_since(endpoint_id, now - 60)
        .unwrap_or(i64::MAX);
    if recent >= i64::from(state.config.limits.max_requests_per_minute_per_endpoint) {
        return err(429, "rate_limited", "too many requests to this endpoint");
    }
    let pending = state.store.pending_count(endpoint_id).unwrap_or(i64::MAX);
    let cap = i64::try_from(state.config.limits.max_pending_per_endpoint).unwrap_or(i64::MAX);
    if pending >= cap {
        return err(
            429,
            "rate_limited",
            "too many undelivered records for this endpoint",
        );
    }

    // The body as it arrived, not the record below. That is longer, by a third for the base64 and by
    // the head, and needs no limit of its own: `http::read_request` holds a head to `MAX_HEAD`.
    if body.len() as u64 > state.config.limits.max_body_bytes {
        return err(
            413,
            "payload_too_large",
            "request is over this relay's body limit",
        );
    }

    let record = serde_json::json!({
        "method": method,
        "headers": headers,
        "query": query,
        "body_b64": base64::engine::general_purpose::STANDARD.encode(body),
    });
    let plaintext = match serde_json::to_vec(&record) {
        Ok(bytes) => bytes,
        Err(e) => return err(500, "internal_error", e.to_string()),
    };
    let Ok(sealing_public) = decode_sealing_key(&endpoint.sealing_key_b64) else {
        return err(
            500,
            "internal_error",
            "this endpoint's sealing key is corrupt",
        );
    };

    // A paused endpoint (enterprise licence lapsed) still answers 202 and still queues:
    // refusing intake would make the sender's own retry/alerting treat a billing hiccup as an
    // integration failure. `store::pull` is what withholds a paused endpoint's records, not
    // this function.
    let expires_at = now + i64::try_from(endpoint.retention_secs).unwrap_or(i64::MAX);
    #[allow(clippy::cast_possible_wrap)]
    let byte_len = plaintext.len() as i64;
    match state.store.insert_sealed_record(
        endpoint_id,
        &sealing_public,
        now,
        expires_at,
        byte_len,
        &plaintext,
    ) {
        Ok(()) => {
            state.notify.notify_waiters();
            ok(202, &IngressAck { ok: true })
        }
        Err(e) => err(500, "internal_error", e.to_string()),
    }
}

// ---- 5.2 POST /v1/endpoints — register -----------------------------------------------------

#[derive(Debug, Deserialize)]
struct RegisterRequest {
    sealing_key: String,
    #[serde(default)]
    retention_secs: Option<u64>,
    #[serde(default)]
    licence_code: Option<String>,
}

#[derive(Debug, Serialize)]
struct RegisterResponse {
    endpoint_id: String,
    retention_secs: u64,
    url: String,
}

/// # Panics
/// Never in practice: the retry loop below only runs out after five id collisions in a row,
/// astronomically unlikely at ~110 bits of entropy per id.
pub async fn register(
    state: &AppState,
    headers: &HashMap<String, String>,
    path_and_query: &str,
    body: &[u8],
    remote_ip: &str,
) -> Response {
    let key = match authenticate(state, headers, "POST", path_and_query, body, remote_ip) {
        Ok(key) => key,
        Err(resp) => return resp,
    };
    let fingerprint = Fingerprint::of_key(&key);
    let key_line = adi_relay::openssh::encode(&key);

    let req: RegisterRequest = match serde_json::from_slice(body) {
        Ok(req) => req,
        Err(_) => {
            return err(
                400,
                "bad_request",
                "expected { sealing_key, retention_secs?, licence_code? }",
            );
        }
    };
    if decode_sealing_key(&req.sealing_key).is_err() {
        return err(400, "bad_request", "sealing_key must be base64 of 32 bytes");
    }

    match state.config.mode {
        Mode::Public => {
            let day = today(now_secs());
            let count = state
                .store
                .registrations_today(remote_ip, &day)
                .unwrap_or(i64::MAX);
            if count >= i64::from(state.config.limits.max_registrations_per_ip_per_day) {
                return err(
                    429,
                    "too_many_endpoints",
                    "too many registrations from this address today",
                );
            }
        }
        Mode::Enterprise => {
            if let Some(resp) = check_licence(state, &req, &fingerprint).await {
                return resp;
            }
        }
        Mode::SelfHost => {}
    }

    let existing = state
        .store
        .count_endpoints(fingerprint.as_str())
        .unwrap_or(i64::MAX);
    if existing >= i64::from(state.config.limits.max_endpoints_per_key) {
        return err(
            429,
            "too_many_endpoints",
            "this key already owns the maximum number of endpoints",
        );
    }

    let retention = req
        .retention_secs
        .unwrap_or(state.config.limits.default_retention_secs)
        .min(state.config.limits.max_retention_secs);
    let now = i64::try_from(now_secs()).unwrap_or(0);

    for _ in 0..5 {
        let id = mint_endpoint_id();
        match state.store.endpoint_exists(&id) {
            Ok(true) => continue,
            Ok(false) => {}
            Err(e) => return err(500, "internal_error", e.to_string()),
        }
        return match state.store.insert_endpoint(
            &id,
            fingerprint.as_str(),
            &key_line,
            &req.sealing_key,
            retention,
            now,
        ) {
            Ok(()) => {
                if state.config.mode == Mode::Public {
                    let _ = state
                        .store
                        .record_registration(remote_ip, &today(now_secs()));
                }
                ok(
                    201,
                    &RegisterResponse {
                        endpoint_id: id.clone(),
                        retention_secs: retention,
                        url: state.config.endpoint_url(&id),
                    },
                )
            }
            Err(e) => err(500, "internal_error", e.to_string()),
        };
    }
    err(500, "internal_error", "could not mint a unique endpoint id")
}

/// Enterprise mode's register-time licence gate. `None` means proceed; `Some(resp)` is the
/// refusal to answer with. A beam that can't be trusted (transport failure, bad signature, a
/// mismatched nonce/`deployment_id`) refuses registration exactly like a decided non-serving
/// verdict — a deliberate choice to fail closed uniformly under `402 licence_lapsed`, rather
/// than inventing a separate code for "the licence service could not be reached right now".
async fn check_licence(
    state: &AppState,
    req: &RegisterRequest,
    fingerprint: &Fingerprint,
) -> Option<Response> {
    let Some(code) = req.licence_code.as_deref().filter(|c| !c.is_empty()) else {
        return Some(err(
            402,
            "licence_lapsed",
            "licence_code is required in enterprise mode",
        ));
    };
    let Some(licence) = state.licence.as_ref() else {
        return Some(err(
            500,
            "internal_error",
            "enterprise mode has no licence client configured",
        ));
    };
    match licence.verify(code, fingerprint.as_str()).await {
        Ok(outcome) if outcome.valid => {
            let _ = state.store.set_licence_status(
                fingerprint.as_str(),
                code,
                true,
                outcome.checked_at,
            );
            None
        }
        Ok(outcome) => {
            let _ = state.store.set_licence_status(
                fingerprint.as_str(),
                code,
                false,
                outcome.checked_at,
            );
            Some(err(
                402,
                "licence_lapsed",
                "licence_code did not verify as paid or trialing",
            ))
        }
        Err(e) => Some(err(
            402,
            "licence_lapsed",
            format!("licence check failed: {e}"),
        )),
    }
}

// ---- 5.3 GET /v1/endpoints — list -----------------------------------------------------------

pub fn list(
    state: &AppState,
    headers: &HashMap<String, String>,
    path_and_query: &str,
    remote_ip: &str,
) -> Response {
    let key = match authenticate(state, headers, "GET", path_and_query, b"", remote_ip) {
        Ok(key) => key,
        Err(resp) => return resp,
    };
    let fingerprint = Fingerprint::of_key(&key);
    match state.store.list_endpoints(fingerprint.as_str()) {
        Ok(rows) => {
            let endpoints: Vec<_> = rows
                .into_iter()
                .map(|r| {
                    serde_json::json!({
                        "endpoint_id": r.endpoint_id,
                        "retention_secs": r.retention_secs,
                        "paused": r.paused,
                        "created_at": r.created_at,
                        "pending": r.pending,
                    })
                })
                .collect();
            ok(200, &serde_json::json!({ "endpoints": endpoints }))
        }
        Err(e) => err(500, "internal_error", e.to_string()),
    }
}

// ---- 5.4 DELETE /v1/endpoints/<id> — delete -------------------------------------------------

pub fn delete(
    state: &AppState,
    headers: &HashMap<String, String>,
    path_and_query: &str,
    id: &str,
    remote_ip: &str,
) -> Response {
    let key = match authenticate(state, headers, "DELETE", path_and_query, b"", remote_ip) {
        Ok(key) => key,
        Err(resp) => return resp,
    };
    let fingerprint = Fingerprint::of_key(&key);
    match state.store.delete_endpoint(id, fingerprint.as_str()) {
        Ok(DeleteOutcome::Deleted) => Response {
            status: 204,
            body: String::new(),
        },
        // Not `404`: telling the legitimate owner "that's not yours" versus "doesn't exist" is
        // worth keeping honest — "forbidden" is this implementation's own choice of code.
        Ok(DeleteOutcome::Forbidden) => {
            err(403, "forbidden", "this endpoint belongs to a different key")
        }
        Ok(DeleteOutcome::NotFound) => err(404, "not_found", format!("no such endpoint: {id}")),
        Err(e) => err(500, "internal_error", e.to_string()),
    }
}

// ---- 5.5 GET /v1/pull — long-poll -----------------------------------------------------------

fn pull_response(records: Vec<PulledRecord>) -> serde_json::Value {
    let records: Vec<_> = records
        .into_iter()
        .map(|r| {
            serde_json::json!({
                "id": r.id,
                "endpoint_id": r.endpoint_id,
                "received_at": r.received_at,
                "sealed": {
                    "ephemeral_pubkey": r.sealed.ephemeral_pubkey_b64(),
                    "nonce": r.sealed.nonce_b64(),
                    "ciphertext": r.sealed.ciphertext_b64(),
                },
            })
        })
        .collect();
    serde_json::json!({ "records": records, "has_more": false })
}

/// The wait both pull routes share: `read` the store until it has records or `window` has
/// passed, parked on `notify` in between. An empty answer means the window ran out.
///
/// The wait at the bottom of the loop has to stay the one `.await` in here. The accept loop drops
/// a pull the moment its caller hangs up (`main.rs`'s `handle`), and `read` deletes what it
/// returns, so an await between `read` and the `return` would let a hang-up discard records that
/// are already gone from the store.
async fn long_poll<T, E>(
    notify: &tokio::sync::Notify,
    window: std::time::Duration,
    mut read: impl FnMut() -> Result<Vec<T>, E>,
) -> Result<Vec<T>, E> {
    let deadline = tokio::time::Instant::now() + window;
    loop {
        // Created before the read, not in the `select!`: `notify_waiters` banks no permit and
        // reaches only the `Notified` futures that already exist, so one created after the read
        // would sleep through a record queued in between.
        let notified = notify.notified();
        let records = read()?;
        let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
        if !records.is_empty() || remaining.is_zero() {
            return Ok(records);
        }
        tokio::select! {
            () = notified => {}
            () = tokio::time::sleep(remaining) => {}
        }
    }
}

/// `GET /v1/pull?batch=<n>` — waits up to `pull_long_poll_secs` for at least one record across
/// every endpoint the caller's key owns, woken early by [`AppState::notify`] whenever ingress
/// accepts something.
///
/// The accept loop drops this future the moment the caller hangs up (`main.rs`'s `handle`). That
/// is only safe while the `long_poll` call stays its one `.await`: a pull deletes what it
/// returns, so an await after that call would let a hang-up discard records that are already
/// gone from the store.
pub async fn pull(
    state: &AppState,
    headers: &HashMap<String, String>,
    path_and_query: &str,
    batch_param: Option<&str>,
    remote_ip: &str,
) -> Response {
    let key = match authenticate(state, headers, "GET", path_and_query, b"", remote_ip) {
        Ok(key) => key,
        Err(resp) => return resp,
    };
    let fingerprint = Fingerprint::of_key(&key);
    let batch = batch_param
        .and_then(|s| s.parse::<u32>().ok())
        .unwrap_or(state.config.limits.pull_batch_max)
        .clamp(1, state.config.limits.pull_batch_max);

    let window = std::time::Duration::from_secs(state.config.limits.pull_long_poll_secs);
    let pulled = long_poll(&state.notify, window, || {
        state.store.pull(fingerprint.as_str(), batch)
    })
    .await;
    match pulled {
        Ok(records) => ok(200, &pull_response(records)),
        Err(e) => err(500, "internal_error", e.to_string()),
    }
}

// ---- OAuth callback relay route family (ADI-MONO-248) ------------------------------------
//
// A sibling of the six routes above, sharing [`authenticate`], [`AppState`], and the whole
// signing/sealing scheme — see `crates/adi-relay-server/README.md`'s "Callback relay" section
// for why this lives in the same binary rather than a second one. Four node-side (signed) calls
// — register, list, delete, pull — plus one browser-facing (unauthenticated) ingress, `GET
// /<id>` at the hostname's own root rather than under a prefix like `/h/`, exactly the shape
// `callback.withadi.dev/<id>` the task names.

#[derive(Debug, Deserialize)]
struct RegisterCallbackRequest {
    name: String,
    sealing_key: String,
    #[serde(default)]
    return_url: Option<String>,
    #[serde(default)]
    retention_secs: Option<u64>,
}

#[derive(Debug, Serialize)]
struct RegisterCallbackResponse {
    id: String,
    retention_secs: u64,
    url: String,
}

/// A `return_url` the node sets at registration — never from the browser's own request, the one
/// rule the whole route family exists to enforce (see [`callback_ingress`]). `https://` or
/// `http://` only, so a sender can never be redirected to a `javascript:`/`data:` URL.
fn valid_return_url(url: &str) -> bool {
    url.starts_with("https://") || url.starts_with("http://")
}

/// `POST /v1/callbacks`: register (or re-register) this node's sealing key against `relay_url`
/// under `req.name` — **idempotent**, unlike [`register`]'s webhook endpoint. Registering the
/// same `name` twice, from the same node identity, always answers with the same `id`/`url`:
/// that stability is the entire point (a provider like X needs an exact URL registered once in
/// its own developer portal, not a fresh one every time a node re-registers).
///
/// # Panics
/// Never in practice: the id-collision retry loop only runs out after five collisions in a row,
/// astronomically unlikely at ~110 bits of entropy per id — identical to [`register`]'s own.
pub async fn callback_register(
    state: &AppState,
    headers: &HashMap<String, String>,
    path_and_query: &str,
    body: &[u8],
    remote_ip: &str,
) -> Response {
    let key = match authenticate(state, headers, "POST", path_and_query, body, remote_ip) {
        Ok(key) => key,
        Err(resp) => return resp,
    };
    let fingerprint = Fingerprint::of_key(&key);
    let key_line = adi_relay::openssh::encode(&key);

    let req: RegisterCallbackRequest = match serde_json::from_slice(body) {
        Ok(req) => req,
        Err(_) => {
            return err(
                400,
                "bad_request",
                "expected { name, sealing_key, return_url?, retention_secs? }",
            );
        }
    };
    if req.name.trim().is_empty() || req.name.len() > 200 {
        return err(400, "bad_request", "name must be 1-200 characters");
    }
    if decode_sealing_key(&req.sealing_key).is_err() {
        return err(400, "bad_request", "sealing_key must be base64 of 32 bytes");
    }
    if let Some(url) = req.return_url.as_deref()
        && !valid_return_url(url)
    {
        return err(400, "bad_request", "return_url must be an http(s) URL");
    }

    // Enterprise licence gating and public per-IP registration limits apply identically to a
    // callback registration — see this module's own `register` for why both exist; nothing
    // about a callback changes either rule, so neither is duplicated here.
    match state.config.mode {
        Mode::Public => {
            let day = today(now_secs());
            let count = state
                .store
                .registrations_today(remote_ip, &day)
                .unwrap_or(i64::MAX);
            if count >= i64::from(state.config.limits.max_registrations_per_ip_per_day) {
                return err(
                    429,
                    "too_many_endpoints",
                    "too many registrations from this address today",
                );
            }
        }
        Mode::Enterprise => {
            let licence_req = RegisterRequest {
                sealing_key: req.sealing_key.clone(),
                retention_secs: None,
                licence_code: None,
            };
            if let Some(resp) = check_licence(state, &licence_req, &fingerprint).await {
                return resp;
            }
        }
        Mode::SelfHost => {}
    }

    let existing = state
        .store
        .count_callbacks(fingerprint.as_str())
        .unwrap_or(i64::MAX);
    let limit = i64::from(state.config.callback_limits.max_callbacks_per_key);
    // A repeat registration of a name this key already owns must never be refused just because
    // the key is already at its cap — only a genuinely *new* name should ever hit this check.
    let already_registered = state
        .store
        .list_callbacks(fingerprint.as_str())
        .unwrap_or_default()
        .iter()
        .any(|c| c.name == req.name);
    if existing >= limit && !already_registered {
        return err(
            429,
            "too_many_endpoints",
            "this key already owns the maximum number of callbacks",
        );
    }

    let retention = req
        .retention_secs
        .unwrap_or(state.config.callback_limits.default_retention_secs)
        .min(state.config.callback_limits.max_retention_secs);
    let now = i64::try_from(now_secs()).unwrap_or(0);

    for _ in 0..5 {
        let candidate = mint_callback_id();
        match state.store.callback_exists(&candidate) {
            Ok(true) => continue,
            Ok(false) => {}
            Err(e) => return err(500, "internal_error", e.to_string()),
        }
        return match state.store.find_or_create_callback(
            &candidate,
            fingerprint.as_str(),
            &key_line,
            &req.name,
            &req.sealing_key,
            req.return_url.as_deref(),
            retention,
            now,
        ) {
            Ok((id, _was_new)) => ok(
                201,
                &RegisterCallbackResponse {
                    url: state.config.callback_url(&id),
                    id,
                    retention_secs: retention,
                },
            ),
            Err(e) => err(500, "internal_error", e.to_string()),
        };
    }
    err(500, "internal_error", "could not mint a unique callback id")
}

// ---- GET /v1/callbacks — list ----------------------------------------------------------------

pub fn callback_list(
    state: &AppState,
    headers: &HashMap<String, String>,
    path_and_query: &str,
    remote_ip: &str,
) -> Response {
    let key = match authenticate(state, headers, "GET", path_and_query, b"", remote_ip) {
        Ok(key) => key,
        Err(resp) => return resp,
    };
    let fingerprint = Fingerprint::of_key(&key);
    match state.store.list_callbacks(fingerprint.as_str()) {
        Ok(rows) => ok(
            200,
            &serde_json::json!({ "callbacks": rows.iter().map(callback_summary_json).collect::<Vec<_>>() }),
        ),
        Err(e) => err(500, "internal_error", e.to_string()),
    }
}

fn callback_summary_json(r: &CallbackSummary) -> serde_json::Value {
    serde_json::json!({
        "id": r.id,
        "name": r.name,
        "retention_secs": r.retention_secs,
        "created_at": r.created_at,
        "pending": r.pending,
    })
}

// ---- DELETE /v1/callbacks/<id> — delete --------------------------------------------------------

pub fn callback_delete(
    state: &AppState,
    headers: &HashMap<String, String>,
    path_and_query: &str,
    id: &str,
    remote_ip: &str,
) -> Response {
    let key = match authenticate(state, headers, "DELETE", path_and_query, b"", remote_ip) {
        Ok(key) => key,
        Err(resp) => return resp,
    };
    let fingerprint = Fingerprint::of_key(&key);
    match state.store.delete_callback(id, fingerprint.as_str()) {
        Ok(DeleteOutcome::Deleted) => Response {
            status: 204,
            body: String::new(),
        },
        Ok(DeleteOutcome::Forbidden) => {
            err(403, "forbidden", "this callback belongs to a different key")
        }
        Ok(DeleteOutcome::NotFound) => err(404, "not_found", format!("no such callback: {id}")),
        Err(e) => err(500, "internal_error", e.to_string()),
    }
}

// ---- GET /v1/callback-pull — long-poll, the node's only read path ------------------------------

fn callback_pull_response(records: Vec<PulledCallbackRecord>) -> serde_json::Value {
    let records: Vec<_> = records
        .into_iter()
        .map(|r| {
            serde_json::json!({
                "id": r.id,
                "callback_id": r.callback_id,
                "received_at": r.received_at,
                "sealed": {
                    "ephemeral_pubkey": r.sealed.ephemeral_pubkey_b64(),
                    "nonce": r.sealed.nonce_b64(),
                    "ciphertext": r.sealed.ciphertext_b64(),
                },
            })
        })
        .collect();
    serde_json::json!({ "records": records, "has_more": false })
}

/// `GET /v1/callback-pull` — the OAuth flow's own twin of [`pull`]: waits up to the callback
/// limits' own `pull_long_poll_secs` for at least one record across every callback the caller's
/// key owns, woken early by [`AppState::notify`] the same `Notify` ingress and webhook ingress
/// both use — one waiter list for the whole relay, not two. Dropped on a hang-up exactly like
/// [`pull`], under the same one-`.await` rule.
pub async fn callback_pull(
    state: &AppState,
    headers: &HashMap<String, String>,
    path_and_query: &str,
    remote_ip: &str,
) -> Response {
    let key = match authenticate(state, headers, "GET", path_and_query, b"", remote_ip) {
        Ok(key) => key,
        Err(resp) => return resp,
    };
    let fingerprint = Fingerprint::of_key(&key);
    let batch = state.config.callback_limits.pull_batch_max;

    let window = std::time::Duration::from_secs(state.config.callback_limits.pull_long_poll_secs);
    let pulled = long_poll(&state.notify, window, || {
        state.store.pull_callbacks(fingerprint.as_str(), batch)
    })
    .await;
    match pulled {
        Ok(records) => ok(200, &callback_pull_response(records)),
        Err(e) => err(500, "internal_error", e.to_string()),
    }
}

// ---- GET /<id> — browser-facing callback ingress, unauthenticated ------------------------------

/// The page a browser sees once a provider redirects it here — never more than this, by design:
/// no account state, no "continue to app" link to a URL taken from the request (only ever the
/// node's own `return_url`, set at registration, never a query param). See this crate's README,
/// "Callback relay", "Honest limits" for why there is nothing more to show.
fn signed_in_page(return_url: Option<&str>) -> String {
    let continue_html = return_url
        .filter(|u| valid_return_url(u))
        .map(|u| format!(r#"<p><a href="{u}">Continue</a></p>"#))
        .unwrap_or_default();
    format!(
        "<!doctype html><html><head><meta charset=\"utf-8\"><title>Signed in</title></head>\
         <body style=\"font-family:sans-serif;text-align:center;padding:4rem 1rem\">\
         <p>You're signed in. You can close this tab.</p>{continue_html}</body></html>"
    )
}

fn error_page(message: &str) -> String {
    format!(
        "<!doctype html><html><head><meta charset=\"utf-8\"><title>Sign-in problem</title></head>\
         <body style=\"font-family:sans-serif;text-align:center;padding:4rem 1rem\">\
         <p>{message}</p></body></html>"
    )
}

/// `GET /<id>` — the exact URL a provider redirects the browser back to. Captures the raw query
/// string only (`code`/`state`/`error` — whatever the provider sent), never a header or a body:
/// a callback hit is a browser navigation, not an API call, and nothing here needs to be
/// anything but the query the provider actually produced.
///
/// **Single-use, enforced here rather than left to the node's own pull**: at most one
/// undelivered record per callback id at a time (the pending-cap check below) — a double
/// navigation (a back-button, a provider that pings the URL twice) during the short window
/// before the node's next pull is refused with [`error_page`] rather than silently queuing a
/// second record a pull could deliver out of order, or overwriting the first one a legitimate
/// in-flight login is still waiting on.
///
/// Returns `(status, html)` rather than a JSON [`Response`] — the one route in this whole crate
/// a browser, not a machine, reads.
pub fn callback_ingress(state: &AppState, callback_id: &str, query: &str) -> (u16, String) {
    let callback = match state.store.get_callback(callback_id) {
        Ok(Some(c)) => c,
        Ok(None) => return (404, error_page("This sign-in link is no longer valid.")),
        Err(e) => return (500, error_page(&e.to_string())),
    };

    let now = i64::try_from(now_secs()).unwrap_or(0);
    let recent = state
        .store
        .callback_records_since(callback_id, now - 60)
        .unwrap_or(i64::MAX);
    if recent
        >= i64::from(
            state
                .config
                .callback_limits
                .max_requests_per_minute_per_callback,
        )
    {
        return (
            429,
            error_page("Too many attempts. Please try again in a minute."),
        );
    }
    let pending = state
        .store
        .pending_callback_count(callback_id)
        .unwrap_or(i64::MAX);
    if pending >= 1 {
        return (
            409,
            error_page(
                "A sign-in is already waiting to be picked up for this link. Try again in a moment.",
            ),
        );
    }

    let record = query.as_bytes();
    if record.len() as u64 > 8192 {
        return (413, error_page("This request is too large."));
    }
    let Ok(sealing_public) = decode_sealing_key(&callback.sealing_key_b64) else {
        return (500, error_page("This link is misconfigured."));
    };

    let expires_at = now + i64::try_from(callback.retention_secs).unwrap_or(i64::MAX);
    #[allow(clippy::cast_possible_wrap)]
    let byte_len = record.len() as i64;
    match state.store.insert_sealed_callback_record(
        callback_id,
        &sealing_public,
        now,
        expires_at,
        byte_len,
        record,
    ) {
        Ok(()) => {
            state.notify.notify_waiters();
            (200, signed_in_page(callback.return_url.as_deref()))
        }
        Err(e) => (500, error_page(&e.to_string())),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::{Config, Mode as ConfigMode};
    use crate::store::Store;
    use ed25519_dalek::SigningKey;

    fn state(mode: ConfigMode) -> AppState {
        let config = Config::parse(match mode {
            ConfigMode::Public => {
                "mode=\"public\"\nbind=\"0.0.0.0:8080\"\ndb_path=\"x\"\nhostname=\"eu.webhooks.withadi.dev\"\n"
            }
            ConfigMode::SelfHost => {
                "mode=\"self-host\"\nbind=\"0.0.0.0:8080\"\ndb_path=\"x\"\nhostname=\"h\"\n[self_host]\nauthorized_keys_path=\"/nonexistent\"\n"
            }
            ConfigMode::Enterprise => unreachable!("not exercised directly in this module's tests"),
        })
        .expect("parses");
        AppState {
            store: Store::open_in_memory().expect("store"),
            config,
            licence: None,
            authorized_keys: config_authorized_keys(mode),
            notify: tokio::sync::Notify::new(),
        }
    }

    fn config_authorized_keys(mode: ConfigMode) -> Option<auth::AuthorizedKeys> {
        matches!(mode, ConfigMode::SelfHost)
            .then(|| auth::AuthorizedKeys::new("/nonexistent".into()))
    }

    fn signed_headers(
        signing: &SigningKey,
        method: &str,
        path_and_query: &str,
        body: &[u8],
    ) -> HashMap<String, String> {
        let req = adi_relay::sign::sign(
            signing,
            method,
            path_and_query,
            now_secs(),
            &adi_relay::sign::generate_nonce(),
            body,
        );
        HashMap::from([
            (adi_relay::sign::HEADER_KEY.to_string(), req.key_line),
            (
                adi_relay::sign::HEADER_TIMESTAMP.to_string(),
                req.timestamp.to_string(),
            ),
            (adi_relay::sign::HEADER_NONCE.to_string(), req.nonce),
            (adi_relay::sign::HEADER_SIGNATURE.to_string(), req.signature),
        ])
    }

    fn node_sealing_public() -> ([u8; 32], x25519_dalek::StaticSecret) {
        let secret = x25519_dalek::StaticSecret::from([9u8; 32]);
        let public = *x25519_dalek::PublicKey::from(&secret).as_bytes();
        (public, secret)
    }

    #[tokio::test]
    async fn register_then_list_then_delete_round_trips_in_public_mode() {
        let state = state(ConfigMode::Public);
        let signing = SigningKey::from_bytes(&[1u8; 32]);
        let (sealing_public, _secret) = node_sealing_public();
        let body = serde_json::to_vec(&serde_json::json!({
            "sealing_key": base64::engine::general_purpose::STANDARD.encode(sealing_public),
        }))
        .unwrap();
        let headers = signed_headers(&signing, "POST", "/v1/endpoints", &body);
        let resp = register(&state, &headers, "/v1/endpoints", &body, "1.2.3.4").await;
        assert_eq!(resp.status, 201, "{}", resp.body);
        let v: serde_json::Value = serde_json::from_str(&resp.body).unwrap();
        let id = v["endpoint_id"].as_str().unwrap().to_string();
        assert!(id.starts_with("wh_"));
        assert_eq!(v["retention_secs"], 300);
        assert!(v["url"].as_str().unwrap().ends_with(&id));

        let list_headers = signed_headers(&signing, "GET", "/v1/endpoints", b"");
        let listed = list(&state, &list_headers, "/v1/endpoints", "203.0.113.1");
        assert_eq!(listed.status, 200, "{}", listed.body);
        let v: serde_json::Value = serde_json::from_str(&listed.body).unwrap();
        assert_eq!(v["endpoints"].as_array().unwrap().len(), 1);
        assert_eq!(v["endpoints"][0]["endpoint_id"], id);

        let other = SigningKey::from_bytes(&[2u8; 32]);
        let path = format!("/v1/endpoints/{id}");
        let forbidden_headers = signed_headers(&other, "DELETE", &path, b"");
        let forbidden = delete(&state, &forbidden_headers, &path, &id, "203.0.113.1");
        assert_eq!(forbidden.status, 403);

        let delete_headers = signed_headers(&signing, "DELETE", &path, b"");
        let deleted = delete(&state, &delete_headers, &path, &id, "203.0.113.1");
        assert_eq!(deleted.status, 204);
        let again = delete(
            &state,
            &signed_headers(&signing, "DELETE", &path, b""),
            &path,
            &id,
            "203.0.113.1",
        );
        assert_eq!(again.status, 404);
    }

    #[test]
    fn ingress_queues_a_record_and_pull_delivers_and_removes_it() {
        let state = state(ConfigMode::Public);
        let (sealing_public, sealing_secret) = node_sealing_public();
        state
            .store
            .insert_endpoint(
                "wh_test",
                "fp1",
                "ssh-ed25519 AAA",
                &base64::engine::general_purpose::STANDARD.encode(sealing_public),
                300,
                1000,
            )
            .unwrap();

        let mut headers = HashMap::new();
        headers.insert("x-hub-signature-256".to_string(), "sha256=abc".to_string());
        let resp = ingress(&state, "wh_test", "POST", "", &headers, b"{\"a\":1}");
        assert_eq!(resp.status, 202, "{}", resp.body);

        let pulled = state.store.pull("fp1", 10).expect("pull");
        assert_eq!(pulled.len(), 1);
        let opened =
            adi_relay::seal::open(&sealing_secret, "wh_test", pulled[0].id, &pulled[0].sealed)
                .expect("open");
        let record: serde_json::Value = serde_json::from_slice(&opened).unwrap();
        assert_eq!(record["method"], "POST");
        assert_eq!(record["headers"]["x-hub-signature-256"], "sha256=abc");
        let body = base64::engine::general_purpose::STANDARD
            .decode(record["body_b64"].as_str().unwrap())
            .unwrap();
        assert_eq!(body, b"{\"a\":1}");

        assert!(
            state.store.pull("fp1", 10).unwrap().is_empty(),
            "delete-at-handout"
        );
    }

    /// The reader refuses a body that is too long before any route sees it, so over a socket only the
    /// first of these two comes this far.
    #[test]
    fn ingress_takes_a_body_up_to_the_limit_and_no_longer() {
        let state = state(ConfigMode::Public);
        let (sealing_public, _secret) = node_sealing_public();
        let sealing_key = base64::engine::general_purpose::STANDARD.encode(sealing_public);
        state
            .store
            .insert_endpoint("wh_test", "fp1", "k", &sealing_key, 300, 1000)
            .unwrap();
        let limit = usize::try_from(state.config.limits.max_body_bytes).unwrap();
        let body = vec![0; limit + 1];
        for (length, status) in [(limit, 202), (limit + 1, 413)] {
            let body = &body[..length];
            let resp = ingress(&state, "wh_test", "POST", "", &HashMap::new(), body);
            assert_eq!(resp.status, status, "{length} bytes: {}", resp.body);
        }
        assert_eq!(state.store.pull("fp1", 10).unwrap().len(), 1);
    }

    #[test]
    fn ingress_404s_an_unknown_endpoint() {
        let state = state(ConfigMode::Public);
        let resp = ingress(&state, "wh_ghost", "GET", "", &HashMap::new(), b"");
        assert_eq!(resp.status, 404);
    }

    #[tokio::test]
    async fn self_host_refuses_a_key_not_in_authorized_keys() {
        let state = state(ConfigMode::SelfHost);
        let signing = SigningKey::from_bytes(&[3u8; 32]);
        let (sealing_public, _secret) = node_sealing_public();
        let body = serde_json::to_vec(&serde_json::json!({
            "sealing_key": base64::engine::general_purpose::STANDARD.encode(sealing_public),
        }))
        .unwrap();
        let headers = signed_headers(&signing, "POST", "/v1/endpoints", &body);
        let resp = register(&state, &headers, "/v1/endpoints", &body, "1.2.3.4").await;
        assert_eq!(resp.status, 403);
        let v: serde_json::Value = serde_json::from_str(&resp.body).unwrap();
        assert_eq!(v["error"], "unknown_key");
    }

    /// Self-host's two defence-in-depth layers, both only reached once `authorized_keys`
    /// already passed — an authorized key from the wrong address, or with no shared secret,
    /// must still be refused.
    #[tokio::test]
    async fn self_host_enforces_its_optional_shared_secret_and_ip_allowlist() {
        let signing = SigningKey::from_bytes(&[8u8; 32]);
        let dir = tempfile::tempdir().unwrap();
        let keys_path = dir.path().join("authorized_keys");
        std::fs::write(
            &keys_path,
            adi_relay::openssh::encode(&signing.verifying_key()),
        )
        .unwrap();

        // SAFETY: test-only, and this name is unique to this test.
        unsafe { std::env::set_var("ADI_RELAY_ROUTES_TEST_SECRET", "s3cr3t") };
        let config = crate::config::Config::parse(&format!(
            "mode=\"self-host\"\nbind=\"0.0.0.0:8080\"\ndb_path=\"x\"\nhostname=\"h\"\n\
             [self_host]\nauthorized_keys_path=\"{}\"\nshared_secret_env=\"ADI_RELAY_ROUTES_TEST_SECRET\"\nip_allowlist=[\"10.0.0.0/8\"]\n",
            keys_path.display()
        ))
        .expect("parses");
        let state = AppState {
            store: Store::open_in_memory().expect("store"),
            authorized_keys: Some(auth::AuthorizedKeys::new(keys_path)),
            licence: None,
            config,
            notify: tokio::sync::Notify::new(),
        };

        let (sealing_public, _secret) = node_sealing_public();
        let body = serde_json::to_vec(&serde_json::json!({
            "sealing_key": base64::engine::general_purpose::STANDARD.encode(sealing_public),
        }))
        .unwrap();
        // Each call signs its own request — a signature is good for exactly one nonce.

        // The right address, but no shared secret header at all.
        let headers = signed_headers(&signing, "POST", "/v1/endpoints", &body);
        let resp = register(&state, &headers, "/v1/endpoints", &body, "10.1.2.3").await;
        assert_eq!(resp.status, 403, "{}", resp.body);

        // The right secret, but an address outside the allowlist.
        let mut with_secret = signed_headers(&signing, "POST", "/v1/endpoints", &body);
        with_secret.insert(auth::HEADER_SHARED_SECRET.to_string(), "s3cr3t".to_string());
        let resp = register(&state, &with_secret, "/v1/endpoints", &body, "203.0.113.1").await;
        assert_eq!(resp.status, 403, "{}", resp.body);

        // Both satisfied: through.
        let mut both = signed_headers(&signing, "POST", "/v1/endpoints", &body);
        both.insert(auth::HEADER_SHARED_SECRET.to_string(), "s3cr3t".to_string());
        let resp = register(&state, &both, "/v1/endpoints", &body, "10.1.2.3").await;
        assert_eq!(resp.status, 201, "{}", resp.body);
    }

    #[tokio::test]
    async fn a_bad_signature_is_refused_before_anything_else() {
        let state = state(ConfigMode::Public);
        let mut headers = HashMap::new();
        headers.insert(
            adi_relay::sign::HEADER_KEY.to_string(),
            "not a key line".to_string(),
        );
        headers.insert(
            adi_relay::sign::HEADER_TIMESTAMP.to_string(),
            now_secs().to_string(),
        );
        headers.insert(adi_relay::sign::HEADER_NONCE.to_string(), "n".to_string());
        headers.insert(
            adi_relay::sign::HEADER_SIGNATURE.to_string(),
            "bad".to_string(),
        );
        let resp = register(&state, &headers, "/v1/endpoints", b"{}", "1.2.3.4").await;
        assert_eq!(resp.status, 401);
        let v: serde_json::Value = serde_json::from_str(&resp.body).unwrap();
        assert_eq!(v["error"], "bad_signature");
    }

    #[tokio::test]
    async fn pull_returns_immediately_when_something_is_already_queued() {
        let state = state(ConfigMode::Public);
        let signing = SigningKey::from_bytes(&[4u8; 32]);
        let fingerprint = Fingerprint::of_key(&signing.verifying_key());
        let (sealing_public, _secret) = node_sealing_public();
        state
            .store
            .insert_endpoint(
                "wh_a",
                fingerprint.as_str(),
                "k",
                &base64::engine::general_purpose::STANDARD.encode(sealing_public),
                300,
                1000,
            )
            .unwrap();
        state
            .store
            .insert_sealed_record("wh_a", &sealing_public, 1, 2, 1, b"x")
            .unwrap();

        let headers = signed_headers(&signing, "GET", "/v1/pull?batch=10", b"");
        let resp = tokio::time::timeout(
            std::time::Duration::from_secs(1),
            pull(
                &state,
                &headers,
                "/v1/pull?batch=10",
                Some("10"),
                "203.0.113.1",
            ),
        )
        .await
        .expect("must not block when a record is already queued");
        assert_eq!(resp.status, 200);
        let v: serde_json::Value = serde_json::from_str(&resp.body).unwrap();
        assert_eq!(v["records"].as_array().unwrap().len(), 1);
    }

    #[tokio::test]
    async fn pull_times_out_and_answers_empty_when_nothing_is_queued() {
        let mut state = state(ConfigMode::Public);
        state.config.limits.pull_long_poll_secs = 0;
        let signing = SigningKey::from_bytes(&[5u8; 32]);
        let headers = signed_headers(&signing, "GET", "/v1/pull", b"");
        let resp = tokio::time::timeout(
            std::time::Duration::from_secs(2),
            pull(&state, &headers, "/v1/pull", None, "203.0.113.1"),
        )
        .await
        .expect("must not hang");
        assert_eq!(resp.status, 200);
        let v: serde_json::Value = serde_json::from_str(&resp.body).unwrap();
        assert!(v["records"].as_array().unwrap().is_empty());
    }

    #[tokio::test]
    async fn pull_wakes_early_when_ingress_notifies() {
        let state = std::sync::Arc::new(state(ConfigMode::Public));
        let signing = SigningKey::from_bytes(&[6u8; 32]);
        let fingerprint = Fingerprint::of_key(&signing.verifying_key());
        let (sealing_public, _secret) = node_sealing_public();
        state
            .store
            .insert_endpoint(
                "wh_a",
                fingerprint.as_str(),
                "k",
                &base64::engine::general_purpose::STANDARD.encode(sealing_public),
                300,
                1000,
            )
            .unwrap();

        let headers = signed_headers(&signing, "GET", "/v1/pull", b"");
        let state2 = std::sync::Arc::clone(&state);
        let handle =
            tokio::spawn(
                async move { pull(&state2, &headers, "/v1/pull", None, "203.0.113.1").await },
            );

        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        state
            .store
            .insert_sealed_record("wh_a", &sealing_public, 1, 2, 1, b"x")
            .unwrap();
        state.notify.notify_waiters();

        let resp = tokio::time::timeout(std::time::Duration::from_secs(2), handle)
            .await
            .expect("must wake promptly")
            .unwrap();
        assert_eq!(resp.status, 200);
        let v: serde_json::Value = serde_json::from_str(&resp.body).unwrap();
        assert_eq!(v["records"].as_array().unwrap().len(), 1);
    }

    /// Ingress runs on another worker, so it can queue a record and call `notify_waiters` in
    /// the instant after a poll's store read came back empty and before that poll is parked.
    /// The closure stands in for the store and puts the two in exactly that order on every run.
    #[tokio::test]
    async fn long_poll_is_woken_by_a_record_queued_right_after_its_store_read() {
        // Far longer than the test runs, so only the wake-up can end the wait.
        let window = std::time::Duration::from_secs(600);
        let notify = tokio::sync::Notify::new();
        let mut reads = 0;
        let poll = long_poll(&notify, window, || {
            reads += 1;
            if reads == 1 {
                notify.notify_waiters();
                return Ok::<_, std::convert::Infallible>(Vec::new());
            }
            Ok(vec!["queued"])
        });
        let records = tokio::time::timeout(std::time::Duration::from_secs(10), poll)
            .await
            .expect("a record queued between the store read and the wait must wake the poll");
        assert_eq!(records, Ok(vec!["queued"]));
    }
}
