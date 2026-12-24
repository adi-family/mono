//! Node side of the webhook relay (ADI-MONO-223): this node's keypair and the built-in poller
//! that pulls queued records and replays them into this node's own `/api/hooks/<name>`. The
//! register/deregister calls a trigger save or delete makes against a relay live in
//! [`adi_relay::register`] (ADI-MONO-227) instead, shared with `adi-mono triggers save`'s own
//! save — this module is only the HTTP-layer half: deciding when to call it, and turning its
//! `Err` into a 502.
//!
//! **One keypair for the whole node**, loaded lazily by [`identity`] —
//! [`adi_relay::keys::load_or_create`] under the hood, the same `load_or_create` shape
//! `adi-mesh::identity`/`devicekey` already use. Every relay-backed trigger on the node shares
//! it; the relay tells them apart by `endpoint_id`, not by key.
//!
//! **Register-on-save needs a caller waiting on the save to answer.** A relay registration is a
//! network call with a real failure mode the caller needs to see *before* anything is
//! persisted: a failed registration is meant to be a failed save, not a trigger left
//! half-configured. The background-trigger [`adi_triggers::Supervisor`] can't be that caller —
//! it re-reads *whatever is on disk* on a timer, with nothing to answer a failure to — so both
//! callers that can (`/api/triggers/save`'s HTTP response, here, and `adi-mono triggers save`'s
//! own process exit code, `adi-cli/src/triggers.rs`) register-on-save themselves, through
//! [`adi_relay::register::register_on_save`].

use std::collections::HashMap;
use std::sync::Arc;
use std::time::Duration;

use adi_relay::keys::RelayIdentity;
use adi_relay::register::{http_client, long_poll_request, relay_error_message};
use adi_relay::seal::Sealed;
use adi_triggers::{Supervisor, Trigger, Triggers};
use adi_webapp_api::handlers::{self, Response};
use base64::Engine as _;
use tracing::{debug, warn};

/// This node's relay keypair, generated on first use and shared by every relay-backed
/// trigger on the node.
///
/// # Errors
/// Whatever [`adi_relay::keys::load_or_create`] can fail with: an existing key file that isn't
/// exactly 32 bytes, or a store I/O error.
pub fn identity() -> anyhow::Result<RelayIdentity> {
    adi_relay::keys::load_or_create()
}

/// One record off `GET /v1/pull`, decoded from the wire.
#[derive(Debug, Clone)]
struct PulledRecord {
    id: i64,
    endpoint_id: String,
    sealed: Sealed,
}

/// `GET /v1/pull`: long-polls server-side for up to the relay's own window, so this call
/// itself paces the poll loop — nothing extra to sleep between calls on success.
///
/// # Errors
/// A short, user-facing reason: a transport failure, a non-2xx relay response, or one that
/// didn't answer the shape the pull response promises.
async fn pull(relay_url: &str, identity: &RelayIdentity) -> Result<Vec<PulledRecord>, String> {
    let resp = long_poll_request(relay_url, identity, "/v1/pull")
        .send()
        .await
        .map_err(|e| format!("could not reach {relay_url}: {e}"))?;
    let status = resp.status();
    let text = resp.text().await.unwrap_or_default();
    if !status.is_success() {
        return Err(relay_error_message(status.as_u16(), &text));
    }
    let v: serde_json::Value = serde_json::from_str(&text)
        .map_err(|_| format!("{relay_url} answered a body that wasn't JSON"))?;
    v["records"]
        .as_array()
        .cloned()
        .unwrap_or_default()
        .into_iter()
        .map(|r| {
            let id = r["id"].as_i64().ok_or("a pulled record had no id")?;
            let endpoint_id = r["endpoint_id"]
                .as_str()
                .ok_or("a pulled record had no endpoint_id")?
                .to_string();
            let sealed = Sealed::from_b64(
                r["sealed"]["ephemeral_pubkey"].as_str().unwrap_or_default(),
                r["sealed"]["nonce"].as_str().unwrap_or_default(),
                r["sealed"]["ciphertext"].as_str().unwrap_or_default(),
            )
            .map_err(|e| format!("a pulled record's seal didn't decode: {e}"))?;
            Ok(PulledRecord {
                id,
                endpoint_id,
                sealed,
            })
        })
        .collect::<Result<Vec<_>, String>>()
}

/// The sealed envelope's own shape: the sender's request exactly as
/// `/h/<endpoint-id>` captured it.
#[derive(Debug, serde::Deserialize)]
struct SenderRequest {
    method: String,
    headers: HashMap<String, String>,
    query: String,
    body_b64: String,
}

/// Headers a request's own client sets for itself from the URL/body/connection it's actually
/// making — forwarding the sender's original copy of these would either be rejected outright or
/// lie about the loopback call that's really happening.
const HOP_BY_HOP: &[&str] = &["host", "content-length", "connection", "transfer-encoding"];

/// Open `record` with this node's sealing secret and replay it into the local loopback listener
/// — never an in-process call straight into `handlers::hook_trigger`, so a relay-delivered
/// hook and a directly-received one are guaranteed to pass through *exactly* the same gating
/// (`enabled`, hook secret, `trigger_on`), with no second copy of that logic to keep in step.
///
/// `hook_secret`, already resolved by the caller ([`Triggers::hook_secret`] — by reference or
/// inline, whichever the trigger has), rides as a query param on the replay — the node's own
/// answer to the local gate a direct caller would otherwise have had to supply, never sent by
/// the external sender (a sender can't sign with our key, so the sender side stays open in every
/// mode). Resolved by the caller rather than read from `trigger.manifest.extra` here because a
/// reference needs this node's own `adi-secrets` store — [`poll_loop`] already has it to hand.
async fn replay(
    loopback_base: &str,
    identity: &RelayIdentity,
    trigger: &Trigger,
    hook_secret: Option<&str>,
    record: &PulledRecord,
) {
    let Ok(opened) = adi_relay::seal::open(
        &identity.sealing,
        &record.endpoint_id,
        record.id,
        &record.sealed,
    ) else {
        warn!(trigger = %trigger.name, endpoint_id = %record.endpoint_id, "a pulled record did not open with this node's sealing key — dropped");
        return;
    };
    let sender: SenderRequest = match serde_json::from_slice(&opened) {
        Ok(s) => s,
        Err(error) => {
            warn!(trigger = %trigger.name, %error, "a pulled record's opened body wasn't the expected shape — dropped");
            return;
        }
    };
    let body = base64::engine::general_purpose::STANDARD
        .decode(&sender.body_b64)
        .unwrap_or_default();

    let mut query = sender.query.clone();
    if let Some(secret) = hook_secret {
        if !query.is_empty() {
            query.push('&');
        }
        query.push_str("secret=");
        query.push_str(secret);
    }
    let url = format!(
        "{}/api/hooks/{}{}{}",
        loopback_base.trim_end_matches('/'),
        trigger.name,
        if query.is_empty() { "" } else { "?" },
        query
    );

    let method = sender
        .method
        .parse::<reqwest::Method>()
        .unwrap_or(reqwest::Method::POST);
    let mut req = http_client().request(method, &url);
    for (k, v) in &sender.headers {
        if !HOP_BY_HOP.contains(&k.to_ascii_lowercase().as_str()) {
            req = req.header(k, v);
        }
    }
    match req.body(body).send().await {
        Ok(resp) if resp.status().is_success() => {
            debug!(trigger = %trigger.name, endpoint_id = %record.endpoint_id, "replayed a relay-delivered webhook");
        }
        Ok(resp) => {
            warn!(trigger = %trigger.name, status = %resp.status(), "the local replay of a relay-delivered webhook was refused")
        }
        Err(error) => {
            warn!(trigger = %trigger.name, %error, "could not reach this node's own loopback listener to replay a webhook")
        }
    }
}

/// How often the supervisor rescans the trigger store for the set of relays currently in use —
/// cheap (one `triggers.list()`) and also the worst-case delay before a freshly registered
/// trigger's relay starts being polled.
const RESCAN: Duration = Duration::from_secs(15);

const INITIAL_BACKOFF: Duration = Duration::from_secs(1);
const MAX_BACKOFF: Duration = Duration::from_secs(30);

/// Start the webhook relay poller: one `tokio::spawn`'d loop per distinct relay in use,
/// beside every other background loop in this crate (`prober::start`, `event_log::start`,
/// `lease_worker::start`). `loopback_base` must always be `http://127.0.0.1:<this boot's own
/// port>` — never the address a peer would dial this node at, the same reasoning `main`'s own
/// `agents.with_lease_url` gives for its loopback-only BYO-credentials lease URL.
pub fn start(triggers: Triggers, loopback_base: String) {
    tokio::spawn(supervise(triggers, loopback_base));
}

async fn supervise(triggers: Triggers, loopback_base: String) {
    let identity = match identity() {
        Ok(id) => Arc::new(id),
        Err(error) => {
            warn!(%error, "could not load this node's relay keypair; the webhook relay poller is disabled for this boot");
            return;
        }
    };
    let mut running: std::collections::HashSet<String> = std::collections::HashSet::new();
    loop {
        for url in relays_in_use(&triggers) {
            if running.insert(url.clone()) {
                tokio::spawn(poll_loop(
                    url,
                    triggers.clone(),
                    loopback_base.clone(),
                    Arc::clone(&identity),
                ));
            }
        }
        tokio::time::sleep(RESCAN).await;
    }
}

/// Every distinct relay URL an enabled, registered webhook trigger names. A trigger counts only
/// once it has a live `relay_endpoint`: disabling or deleting one deregisters it (best effort),
/// so an unregistered relay has nothing queued for this node to pull in the first place.
fn relays_in_use(triggers: &Triggers) -> std::collections::HashSet<String> {
    triggers
        .list()
        .unwrap_or_default()
        .into_iter()
        .filter(|t| t.manifest.kind == adi_triggers::KIND_WEBHOOK && t.manifest.enabled)
        .filter(|t| {
            t.manifest
                .extra
                .get("relay_endpoint")
                .is_some_and(|s| !s.is_empty())
        })
        .filter_map(|t| {
            t.manifest
                .extra
                .get("relay")
                .and_then(|r| adi_relay::register::resolve_url(r))
        })
        .collect()
}

async fn poll_loop(
    url: String,
    triggers: Triggers,
    loopback_base: String,
    identity: Arc<RelayIdentity>,
) {
    let mut backoff = INITIAL_BACKOFF;
    loop {
        match pull(&url, &identity).await {
            Ok(records) => {
                backoff = INITIAL_BACKOFF;
                if records.is_empty() {
                    continue;
                }
                let Ok(all) = triggers.list() else { continue };
                for record in &records {
                    let Some(trigger) = all.iter().find(|t| {
                        t.manifest.extra.get("relay_endpoint").map(String::as_str)
                            == Some(record.endpoint_id.as_str())
                    }) else {
                        debug!(endpoint_id = %record.endpoint_id, "pulled a record for an endpoint no local trigger names any more — dropped");
                        continue;
                    };
                    // Resolved once here (this node's own `adi-secrets` store), not inside
                    // `replay` — a reference that doesn't currently resolve must drop the
                    // delivery rather than replay with no secret at all, which the loopback
                    // `hook_trigger` would otherwise refuse anyway, just a round trip later.
                    match triggers.hook_secret(trigger) {
                        adi_triggers::HookSecret::Missing => {
                            warn!(trigger = %trigger.name, "its hook secret names a reference that doesn't resolve — dropping this relay delivery rather than replaying it unauthenticated");
                            continue;
                        }
                        adi_triggers::HookSecret::Open => {
                            replay(&loopback_base, &identity, trigger, None, record).await
                        }
                        adi_triggers::HookSecret::Value(secret) => {
                            replay(&loopback_base, &identity, trigger, Some(&secret), record).await;
                        }
                    }
                }
            }
            Err(error) => {
                debug!(%url, %error, "the webhook relay poller could not reach a relay; retrying with backoff");
                tokio::time::sleep(backoff).await;
                backoff = (backoff * 2).min(MAX_BACKOFF);
            }
        }
    }
}

// ---- register-on-save / deregister-on-delete, the API-layer half ----------------------

/// `POST /api/triggers/save`, relay-aware: decide whether this save needs to register (or
/// re-register) against a relay *before* writing anything persists, so a registration failure is
/// a failed save — never a trigger left half-configured with a `relay` nobody answered for. The
/// decision and the relay calls themselves are [`adi_relay::register::register_on_save`]'s —
/// shared with `adi-mono triggers save`'s own save (ADI-MONO-227) — this is only the HTTP half:
/// loading this node's keypair and turning a registration failure into a 502.
pub async fn save_trigger(triggers: &Triggers, supervisor: &Supervisor, body: &[u8]) -> Response {
    let (name, mut manifest, clear_hook_secret) = match handlers::parse_save_trigger(body) {
        Ok(parsed) => parsed,
        Err(resp) => return resp,
    };
    let previous = triggers.get(&name).ok().flatten();
    let previous_extra = previous.as_ref().map(|t| &t.manifest.extra);

    // ADI-MONO-242: the panel never receives the real inline hook secret to round-trip, so a
    // save that didn't touch the secret section keeps whatever the trigger already had.
    adi_triggers::reconcile_hook_secret(previous_extra, clear_hook_secret, &mut manifest.extra);

    if let adi_relay::register::Plan::Unchanged =
        adi_relay::register::plan(previous_extra, &manifest.extra)
    {
        adi_relay::register::keep_unchanged_endpoint(previous_extra, &mut manifest.extra);
    } else {
        let id = match identity() {
            Ok(id) => Arc::new(id),
            Err(error) => {
                return handlers::error(
                    500,
                    &format!("could not load this node's relay keypair: {error}"),
                );
            }
        };
        if let Err(error) = adi_relay::register::register_on_save(
            &id,
            previous_extra,
            &mut manifest.extra,
            adi_relay::register::Cleanup::Spawn,
        )
        .await
        {
            return handlers::error(
                502,
                &format!("registering against the relay failed: {error}"),
            );
        }
    }
    handlers::commit_trigger(triggers, supervisor, &name, manifest)
}

/// `POST /api/triggers/delete`, relay-aware: deregister the trigger's live endpoint (best
/// effort) before deleting its definition. Not actually async — the best-effort delete is a
/// fire-and-forget spawn, never awaited here — but called from `async_route` beside
/// [`save_trigger`], so it takes the same shape.
pub fn delete_trigger(triggers: &Triggers, supervisor: &Supervisor, body: &[u8]) -> Response {
    let name = match handlers::parse_trigger_ref(body) {
        Ok(name) => name,
        Err(resp) => return resp,
    };
    if let Ok(Some(trigger)) = triggers.get(&name) {
        let relay = trigger
            .manifest
            .extra
            .get("relay")
            .filter(|s| !s.is_empty());
        let endpoint = trigger
            .manifest
            .extra
            .get("relay_endpoint")
            .filter(|s| !s.is_empty());
        if let (Some(relay), Some(endpoint)) = (relay, endpoint)
            && let Some(url) = adi_relay::register::resolve_url(relay)
            && let Ok(id) = identity()
        {
            adi_relay::register::spawn_delete_best_effort(url, Arc::new(id), endpoint.clone());
        }
    }
    handlers::commit_delete_trigger(triggers, supervisor, &name)
}

/// `GET /api/triggers/relay-key`: this node's webhook-relay public signing key, for the
/// panel's own "copy public key" button and the CLI's `triggers relay-key`'s own HTTP twin.
#[must_use]
pub fn relay_key() -> Response {
    match identity() {
        Ok(id) => handlers::ok_json(&adi_webapp_api::types::RelayKey {
            public_key: id.public_key_line(),
        }),
        Err(error) => handlers::error(
            500,
            &format!("could not load this node's relay keypair: {error}"),
        ),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn manifest_with(extra: &[(&str, &str)]) -> adi_triggers::TriggerManifest {
        adi_triggers::TriggerManifest {
            kind: adi_triggers::KIND_WEBHOOK.to_string(),
            extra: extra
                .iter()
                .map(|(k, v)| (k.to_string(), v.to_string()))
                .collect(),
            ..adi_triggers::TriggerManifest::default()
        }
    }

    fn scratch_identity(tag: &str) -> RelayIdentity {
        let root = std::env::temp_dir().join(format!(
            "adi-app-relay-{tag}-{}-{:?}",
            std::process::id(),
            std::thread::current().id(),
        ));
        let _ = std::fs::remove_dir_all(&root);
        let identity = adi_relay::keys::load_or_create_in(&adi_config::Config::with_root(&root))
            .expect("mint a scratch identity");
        let _ = std::fs::remove_dir_all(&root);
        identity
    }

    /// `pull` against a fake relay: what it sends is the signed long-poll a relay expects, and
    /// the records array it gets back decodes into something this node's sealing key opens.
    #[tokio::test]
    async fn pull_sends_a_signed_long_poll_and_decodes_the_records_array() {
        let identity = scratch_identity("pull");
        let sealed = adi_relay::seal::seal(&identity.sealing_public(), "wh_test", 9, b"payload");
        let body = serde_json::json!({
            "records": [{
                "id": 9,
                "endpoint_id": "wh_test",
                "received_at": 1000,
                "sealed": {
                    "ephemeral_pubkey": sealed.ephemeral_pubkey_b64(),
                    "nonce": sealed.nonce_b64(),
                    "ciphertext": sealed.ciphertext_b64(),
                },
            }],
            "has_more": false,
        })
        .to_string();

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let captured = tokio::spawn(async move {
            use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _};
            let (mut stream, _) = listener.accept().await.unwrap();
            let mut request = Vec::new();
            let mut chunk = [0u8; 1024];
            while !request.windows(4).any(|w| w == b"\r\n\r\n") {
                let n = stream.read(&mut chunk).await.unwrap();
                assert!(n > 0, "the connection closed before the request head ended");
                request.extend_from_slice(&chunk[..n]);
            }
            stream
                .write_all(
                    format!(
                        "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                        body.len()
                    )
                    .as_bytes(),
                )
                .await
                .unwrap();
            String::from_utf8_lossy(&request).to_string()
        });

        let pulled = pull(&format!("http://{addr}/"), &identity)
            .await
            .expect("pulls");

        let request = captured.await.unwrap();
        assert_eq!(request.lines().next().unwrap(), "GET /v1/pull HTTP/1.1");
        let lowered = request.to_ascii_lowercase();
        for header in [
            adi_relay::sign::HEADER_KEY,
            adi_relay::sign::HEADER_TIMESTAMP,
            adi_relay::sign::HEADER_NONCE,
            adi_relay::sign::HEADER_SIGNATURE,
        ] {
            assert!(
                lowered.contains(&format!("{header}: ")),
                "a pull is signed, and this one has no {header}: {request}"
            );
        }
        assert_eq!(pulled.len(), 1);
        assert_eq!(pulled[0].id, 9);
        assert_eq!(pulled[0].endpoint_id, "wh_test");
        let opened = adi_relay::seal::open(&identity.sealing, "wh_test", 9, &pulled[0].sealed)
            .expect("opens with this node's sealing key");
        assert_eq!(&*opened, b"payload");
    }

    /// A relay answers an idle poll only when its own window ends, 25 s in by default, so a pull
    /// that gives up sooner spends every quiet spell in the poller's backoff. This relay never
    /// answers, and the paused clock jumps straight to whatever ends the wait. (Pausing it takes
    /// tokio's `test-util`, which iroh's `n0-future` already turns on for this whole binary.)
    #[tokio::test(start_paused = true)]
    async fn pull_waits_on_a_silent_relay_for_the_whole_long_poll_timeout() {
        let identity = scratch_identity("pull-silent");
        let silent = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", silent.local_addr().unwrap());

        let started = tokio::time::Instant::now();
        pull(&url, &identity).await.expect_err("nobody answered");

        let waited = started.elapsed();
        assert!(
            waited >= adi_relay::register::LONG_POLL_TIMEOUT,
            "gave up after {waited:?}"
        );
    }

    /// `replay` end to end against a real loopback socket standing in for `adi-app`'s own
    /// listener: opens a record genuinely sealed to this identity's key, and the fake listener
    /// reads back the exact HTTP request it produced — method preserved, the sender's own
    /// `host` dropped (never forwarded), the trigger's `secret` appended as a query param
    /// nobody but this node ever sees, and the body round-tripped intact.
    #[tokio::test]
    async fn replay_opens_and_forwards_a_sealed_record_preserving_method_headers_and_secret() {
        let identity = scratch_identity("replay");
        let trigger = Trigger {
            name: "deploy-hook".to_string(),
            manifest: manifest_with(&[("secret", "shh")]),
        };
        let plaintext = serde_json::to_vec(&serde_json::json!({
            "method": "GET",
            "headers": {
                "x-hub-signature-256": "sha256=abc",
                "host": "eu.webhooks.withadi.dev",
            },
            "query": "foo=bar",
            "body_b64": base64::engine::general_purpose::STANDARD.encode(b"{\"a\":1}"),
        }))
        .unwrap();
        let sealed = adi_relay::seal::seal(&identity.sealing_public(), "wh_test", 7, &plaintext);
        let record = PulledRecord {
            id: 7,
            endpoint_id: "wh_test".to_string(),
            sealed,
        };

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let captured = tokio::spawn(async move {
            use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _};
            let (mut stream, _) = listener.accept().await.unwrap();
            let mut buf = vec![0u8; 8192];
            let n = stream.read(&mut buf).await.unwrap();
            stream
                .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok")
                .await
                .unwrap();
            String::from_utf8_lossy(&buf[..n]).to_string()
        });

        replay(
            &format!("http://{addr}"),
            &identity,
            &trigger,
            Some("shh"),
            &record,
        )
        .await;

        let request = captured.await.unwrap();
        let request_line = request.lines().next().unwrap();
        assert_eq!(
            request_line,
            "GET /api/hooks/deploy-hook?foo=bar&secret=shh HTTP/1.1"
        );
        assert!(
            request
                .to_ascii_lowercase()
                .contains("x-hub-signature-256: sha256=abc")
        );
        // The sender's own captured `host` header must never ride the replay — reqwest
        // still sets its own `Host: 127.0.0.1:<port>` for the request it's actually making, so
        // the assertion is on the *value*, not the header's bare absence.
        assert!(
            !request
                .to_ascii_lowercase()
                .contains("eu.webhooks.withadi.dev"),
            "the sender's captured Host header must not ride the loopback replay: {request}"
        );
        assert!(
            request.ends_with("{\"a\":1}"),
            "the body round-trips intact: {request}"
        );
    }
}
