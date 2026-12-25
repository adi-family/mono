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

use std::collections::{BTreeMap, HashMap};
use std::sync::Arc;
use std::time::Duration;

use adi_relay::keys::RelayIdentity;
use adi_relay::register::{http_client, long_poll_request, relay_error_message};
use adi_relay::seal::Sealed;
use adi_triggers::{Listing, Supervisor, Trigger, Triggers};
use adi_webapp_api::handlers::{self, Response};
use base64::Engine as _;
use reqwest::header::{HeaderMap, HeaderName, HeaderValue};
use tracing::{debug, warn};

/// This node's relay keypair, generated on first use and shared by every relay-backed
/// trigger on the node.
///
/// # Errors
/// Whatever [`adi_relay::keys::load_or_create`] can fail with.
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

/// Headers that describe one hop (RFC 9110 §7.6.1), and those a request's own client sets for
/// itself from the URL/body/connection it's actually making — forwarding the sender's original
/// copy of these would either be rejected outright or lie about the loopback call that's really
/// happening.
const HOP_BY_HOP: [&str; 10] = [
    "connection",
    "proxy-connection",
    "keep-alive",
    "transfer-encoding",
    "te",
    "trailer",
    "upgrade",
    "host",
    "content-length",
    "expect",
];

/// Whether the panel takes a header, named in lowercase, as saying who is calling it. On a replay
/// that is this node, whatever the sender wrote.
///
/// `Origin` and Fetch Metadata name the page a browser sent the webhook from. The relay takes one
/// from any page, but [`adi_webapp_api::origin::check`] refuses a call from another site's page to
/// an API that has no login. `X-Adi-Fleet-*` is the mesh gateway's word on which peer is calling,
/// and no gateway vouched for the sender's.
fn names_the_caller(header: &str) -> bool {
    header == "origin" || header.starts_with("sec-fetch-") || header.starts_with("x-adi-fleet-")
}

/// The headers of a replay: the ones the relay `captured`, byte for byte, without those that would
/// make a false claim about the replay itself. The trigger's code is handed the headers of the
/// replay, so it does not see those either.
///
/// A name or a value that HTTP cannot carry is left out too. The relay keeps whatever stood on
/// either side of a line's first colon, and the request builder would refuse the whole request for
/// it: the webhook would be lost, since the relay has already deleted its own copy.
fn replayed_headers(trigger: &str, captured: &HashMap<String, String>) -> HeaderMap {
    let mut headers = HeaderMap::new();
    for (name, value) in captured {
        let (Ok(name), Ok(value)) = (
            HeaderName::from_bytes(name.as_bytes()),
            HeaderValue::from_bytes(value.as_bytes()),
        ) else {
            debug!(%trigger, header = ?name, "replaying a webhook without a header that HTTP cannot carry");
            continue;
        };
        if !HOP_BY_HOP.contains(&name.as_str()) && !names_the_caller(name.as_str()) {
            headers.append(name, value);
        }
    }
    headers
}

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
    let req = http_client()
        .request(method, &url)
        .headers(replayed_headers(&trigger.name, &sender.headers))
        .body(body);
    match req.send().await {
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
/// cheap (one `triggers.list_tolerant()`) and also the worst-case delay before a freshly registered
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
        .list_tolerant()
        .unwrap_or_default()
        .triggers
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

/// Read the triggers that `held` webhooks, just pulled, are for.
///
/// The relay deleted those as it handed them over, so this node has the only copy. While the store
/// cannot be read they are kept and the read is tried again, for however long it takes: going on
/// without it would drop them, and pulling more would only put those at risk as well.
async fn read_triggers(triggers: &Triggers, held: usize) -> Listing {
    let mut backoff = INITIAL_BACKOFF;
    let mut told = false;
    loop {
        match triggers.list_tolerant() {
            Ok(listing) => return listing,
            Err(error) if !told => {
                warn!(%error, webhooks = held, "couldn't read the triggers that webhooks just pulled are for; holding on to these until that works");
                told = true;
            }
            Err(_) => {}
        }
        tokio::time::sleep(backoff).await;
        backoff = (backoff * 2).min(MAX_BACKOFF);
    }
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
                let listing = read_triggers(&triggers, records.len()).await;
                for record in &records {
                    let Some(trigger) = listing.triggers.iter().find(|t| {
                        t.manifest.extra.get("relay_endpoint").map(String::as_str)
                            == Some(record.endpoint_id.as_str())
                    }) else {
                        if listing.broken.is_empty() {
                            debug!(endpoint_id = %record.endpoint_id, "pulled a record for an endpoint no local trigger names any more — dropped");
                        } else {
                            let broken: Vec<_> = listing.broken.iter().map(|b| &b.name).collect();
                            warn!(endpoint_id = %record.endpoint_id, ?broken, "pulled a record for an endpoint no readable trigger names — dropped; it may belong to one of the broken triggers, whose manifests do not load");
                        }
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
/// decision and the registration itself are [`adi_relay::register::register_on_save`]'s — shared
/// with `adi-mono triggers save`'s own save (ADI-MONO-227) — this is only the HTTP half: loading
/// this node's keypair, turning a registration failure into a 502, and giving up the endpoint that
/// no stored definition names once the save is over: the trigger's old one if it was stored, the
/// new one if it was not.
pub async fn save_trigger(triggers: &Triggers, supervisor: &Supervisor, body: &[u8]) -> Response {
    save_as(identity, triggers, supervisor, body).await
}

/// [`save_trigger`] by the node whose keypair `identity` loads, which is done only for a save that
/// has something to tell a relay.
async fn save_as(
    identity: impl FnOnce() -> anyhow::Result<RelayIdentity>,
    triggers: &Triggers,
    supervisor: &Supervisor,
    body: &[u8],
) -> Response {
    let parsed = handlers::parse_save_trigger(body);
    let (name, mut manifest, clear_hook_secret, expected) = match parsed {
        Ok(parsed) => parsed,
        Err(resp) => return resp,
    };
    // Before a relay is asked for an endpoint, of which it gives a node only so many.
    let previous = match handlers::check_trigger_version(triggers, &name, expected) {
        Ok(previous) => previous,
        Err(refused) => return refused,
    };
    let previous_extra = previous.as_ref().map(|t| &t.manifest.extra);

    // ADI-MONO-242: the panel never receives the real inline hook secret to round-trip, so a
    // save that didn't touch the secret section keeps whatever the trigger already had.
    adi_triggers::reconcile_hook_secret(previous_extra, clear_hook_secret, &mut manifest.extra);

    let mut endpoints = None;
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
        // As for a new trigger. Told of the endpoint that this one has now, `register_on_save` would
        // give it up at once, while the stored definition still names it.
        manifest.extra.remove("relay_endpoint");
        if let Err(error) = adi_relay::register::register_on_save(
            &id,
            None,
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
        let old = previous_extra.and_then(endpoint_of);
        endpoints = Some((id, old, endpoint_of(&manifest.extra)));
    }

    let saved = handlers::commit_trigger(triggers, supervisor, &name, manifest, expected);
    if let Some((id, old, new)) = endpoints
        && let Some((url, endpoint)) = if saved.is_ok() { old } else { new }
    {
        adi_relay::register::spawn_delete_best_effort(url, id, endpoint);
    }
    let (Ok(resp) | Err(resp)) = saved;
    resp
}

/// Where a trigger with the settings `extra` is registered: the URL of its relay, and the id of its
/// endpoint there.
fn endpoint_of(extra: &BTreeMap<String, String>) -> Option<(String, String)> {
    let setting = |key| extra.get(key).filter(|value: &&String| !value.is_empty());
    let url = adi_relay::register::resolve_url(setting("relay")?)?;
    Some((url, setting("relay_endpoint")?.clone()))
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
    if let Ok(Some(trigger)) = triggers.get(&name)
        && let Some((url, endpoint)) = endpoint_of(&trigger.manifest.extra)
        && let Ok(id) = identity()
    {
        adi_relay::register::spawn_delete_best_effort(url, Arc::new(id), endpoint);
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
    use std::sync::Mutex;

    use adi_webapp_api::{http, origin};
    use tokio::net::TcpListener;

    use super::*;
    use crate::node::fake::Store;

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

    /// Everything logged on the test's own thread, which is all a `#[tokio::test]` runs on.
    #[derive(Clone, Default)]
    struct Log(Arc<Mutex<Vec<u8>>>);

    impl Log {
        /// Logging goes here until the guard is dropped.
        fn capture() -> (Self, tracing::subscriber::DefaultGuard) {
            let log = Self::default();
            let writer = log.clone();
            let subscriber = tracing_subscriber::fmt()
                .with_max_level(tracing::Level::DEBUG)
                .with_ansi(false)
                .with_writer(move || writer.clone())
                .finish();
            (log, tracing::subscriber::set_default(subscriber))
        }

        fn warnings(&self) -> Vec<String> {
            String::from_utf8_lossy(&self.0.lock().expect("log"))
                .lines()
                .filter(|line| line.contains(" WARN "))
                .map(ToString::to_string)
                .collect()
        }
    }

    impl std::io::Write for Log {
        fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
            self.0.lock().expect("log").write(bytes)
        }

        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }

    /// Fail instead of hanging. None of what these tests wait for takes more than a second or two.
    async fn in_time<T>(event: impl Future<Output = T>) -> T {
        tokio::time::timeout(Duration::from_secs(60), event)
            .await
            .expect("this should have happened by now")
    }

    /// Answer the next request made of `server`, and hand it over.
    async fn answer(server: &TcpListener, body: &str) -> http::Request {
        answer_after(|| (), server, body).await
    }

    /// The same, and have `event` happen while whoever made the request waits for the answer.
    async fn answer_after(event: impl FnOnce(), server: &TcpListener, body: &str) -> http::Request {
        let (mut stream, _) = in_time(server.accept()).await.expect("accept");
        let request = http::read_request(&mut stream)
            .await
            .expect("read")
            .expect("a request");
        event();
        http::write_json(&mut stream, 200, body)
            .await
            .expect("answer");
        request
    }

    fn request_line(request: &http::Request) -> String {
        format!("{} {}", request.method, request.path)
    }

    /// What the panel is sent when a webhook the relay captured with `headers` is replayed to it.
    async fn replayed_with(method: &str, headers: &[(&str, &str)]) -> http::Request {
        let identity = scratch_identity("replay-headers");
        let trigger = Trigger {
            name: "hook".to_string(),
            manifest: manifest_with(&[]),
        };
        let captured = serde_json::json!({
            "method": method,
            "headers": headers.iter().copied().collect::<HashMap<_, _>>(),
            "query": "",
            "body_b64": "",
        })
        .to_string();
        let to = identity.sealing_public();
        let record = PulledRecord {
            id: 1,
            endpoint_id: "wh_test".to_string(),
            sealed: adi_relay::seal::seal(&to, "wh_test", 1, captured.as_bytes()),
        };
        let panel = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let base = format!("http://{}", panel.local_addr().expect("addr"));
        let replaying = replay(&base, &identity, &trigger, None, &record);
        let ((), request) = tokio::join!(replaying, answer(&panel, "{}"));
        request
    }

    /// The relay takes a webhook from any page, and it is this node, not that page, that sends the
    /// replay. The panel's own check is what these are held against.
    #[tokio::test]
    async fn a_webhook_sent_from_a_browser_passes_the_panels_origin_check() {
        let sent = [
            // A browser extension's fetch.
            (
                "POST",
                vec![
                    ("content-type", "application/json"),
                    ("host", "eu.webhooks.withadi.dev"),
                    (
                        "origin",
                        "chrome-extension://aapbdbdomjkkjkaonfhkkikfgjllcleb",
                    ),
                    ("sec-fetch-dest", "empty"),
                    ("sec-fetch-mode", "cors"),
                    ("sec-fetch-site", "none"),
                ],
            ),
            // A form on a page of another site.
            (
                "POST",
                vec![
                    ("content-type", "application/x-www-form-urlencoded"),
                    ("host", "eu.webhooks.withadi.dev"),
                    ("origin", "https://shop.example"),
                    ("sec-fetch-dest", "document"),
                    ("sec-fetch-mode", "navigate"),
                    ("sec-fetch-site", "cross-site"),
                ],
            ),
            // An image on a page of another site.
            (
                "GET",
                vec![
                    ("host", "eu.webhooks.withadi.dev"),
                    ("referer", "https://shop.example/"),
                    ("sec-fetch-dest", "image"),
                    ("sec-fetch-mode", "no-cors"),
                    ("sec-fetch-site", "cross-site"),
                ],
            ),
        ];
        for (method, headers) in sent {
            let request = replayed_with(method, &headers).await;
            assert_eq!(origin::check(&request), Ok(()), "{headers:?}");
        }
    }

    fn captured<const N: usize>(headers: [(&str, &str); N]) -> HashMap<String, String> {
        headers
            .map(|(name, value)| (name.to_string(), value.to_string()))
            .into()
    }

    #[test]
    fn a_replay_repeats_nothing_about_the_senders_connection_or_who_is_calling() {
        use adi_mesh::auth::{FLEET_NODE_HEADER, FLEET_PETNAME_HEADER, FLEET_USER_HEADER};
        let sent = [
            "connection",
            "Proxy-Connection",
            "keep-alive",
            "Transfer-Encoding",
            "TE",
            "trailer",
            "Upgrade",
            "host",
            "Content-Length",
            "expect",
            "origin",
            "Origin",
            "sec-fetch-site",
            "Sec-Fetch-Mode",
            "SEC-FETCH-DEST",
            "sec-fetch-user",
            "x-adi-fleet-petname",
            "X-ADI-FLEET-PETNAME",
            "x-adi-fleet-peer",
            FLEET_NODE_HEADER,
            FLEET_PETNAME_HEADER,
            FLEET_USER_HEADER,
        ];
        let replayed = replayed_headers("hook", &captured(sent.map(|name| (name, "1"))));
        assert!(replayed.is_empty(), "{replayed:?}");
    }

    #[test]
    fn a_replay_repeats_every_other_header_byte_for_byte() {
        let sent = [
            ("content-type", "application/json; charset=utf-8"),
            ("x-hub-signature-256", "sha256=757107ea0eb2509fc211221c"),
            ("x-adi-hook-secret", "s3cr3t"),
            (
                "sec-ch-ua",
                "\"Chromium\";v=\"159\", \"Not/A)Brand\";v=\"8\"",
            ),
            ("x-customer", "Олена\t– 10 € \u{fffd}"),
        ];
        let replayed = replayed_headers("hook", &captured(sent));
        assert_eq!(replayed.len(), sent.len(), "{replayed:?}");
        for (name, value) in sent {
            assert_eq!(replayed[name].as_bytes(), value.as_bytes(), "{name}");
        }
    }

    /// The relay keeps whatever a header line holds, and its copy is the only one left.
    #[tokio::test]
    async fn a_header_that_http_cannot_carry_does_not_cost_the_webhook() {
        for unsendable in [("x note", "a"), ("", "a"), ("x-note", "a\u{7}b")] {
            let headers = [("x-customer", "Олена"), unsendable];
            let request = replayed_with("POST", &headers).await;
            assert_eq!(request.header("x-customer"), Some("Олена"), "{headers:?}");
            assert_eq!(request.header(unsendable.0), None, "{headers:?}");
        }
    }

    /// A [`poll_loop`] over a store of its own, between a relay and a control panel that do only
    /// what the test has them do.
    struct Poller {
        triggers: Triggers,
        identity: Arc<RelayIdentity>,
        relay: TcpListener,
        panel: TcpListener,
        _store: Store,
    }

    impl Poller {
        async fn start(tag: &str) -> Self {
            let store = Store::new(tag);
            let poller = Self {
                triggers: Triggers::with_config(store.0.clone()),
                identity: Arc::new(scratch_identity(tag)),
                relay: TcpListener::bind("127.0.0.1:0").await.expect("bind"),
                panel: TcpListener::bind("127.0.0.1:0").await.expect("bind"),
                _store: store,
            };
            let base = |server: &TcpListener| format!("http://{}", server.local_addr().unwrap());
            tokio::spawn(poll_loop(
                base(&poller.relay),
                poller.triggers.clone(),
                base(&poller.panel),
                Arc::clone(&poller.identity),
            ));
            poller
        }

        /// Answer the loop's next pull with one webhook for each of `endpoints`.
        async fn hand_over(&self, endpoints: &[&str]) {
            let request = serde_json::json!({
                "method": "POST", "headers": {}, "query": "", "body_b64": "",
            })
            .to_string();
            let records: Vec<_> = (1..)
                .zip(endpoints)
                .map(|(id, endpoint)| {
                    let to = self.identity.sealing_public();
                    let sealed = adi_relay::seal::seal(&to, endpoint, id, request.as_bytes());
                    serde_json::json!({
                        "id": id,
                        "endpoint_id": endpoint,
                        "sealed": {
                            "ephemeral_pubkey": sealed.ephemeral_pubkey_b64(),
                            "nonce": sealed.nonce_b64(),
                            "ciphertext": sealed.ciphertext_b64(),
                        },
                    })
                })
                .collect();
            let body = serde_json::json!({ "records": records }).to_string();
            let pull = answer(&self.relay, &body).await;
            assert_eq!(request_line(&pull), "GET /v1/pull");
        }

        /// Wait for `event`, which has to come before the loop asks the relay for more: by then it
        /// is through with what it was handed.
        async fn before_the_next_pull<T>(&self, event: impl Future<Output = T>) -> T {
            tokio::select! {
                biased;
                done = in_time(event) => done,
                _ = self.relay.accept() => panic!("went back to the relay before that"),
            }
        }

        /// The webhook the loop replays next, before it asks the relay for more.
        async fn replayed(&self) -> String {
            request_line(&self.before_the_next_pull(answer(&self.panel, "{}")).await)
        }
    }

    /// A manifest that cannot be parsed.
    fn save_broken(triggers: &Triggers, name: &str) {
        std::fs::write(triggers.dir().join(format!("{name}.toml")), "kind = \"").expect("write");
    }

    /// Put a file where the directory of `triggers` belongs. That is one nobody can list, root
    /// included.
    fn block_dir(triggers: &Triggers) {
        std::fs::create_dir_all(triggers.config().root()).expect("mkdir");
        std::fs::write(triggers.dir(), "").expect("write");
    }

    fn unblock_dir(triggers: &Triggers) {
        std::fs::remove_file(triggers.dir()).expect("remove");
    }

    #[test]
    fn a_manifest_that_does_not_load_hides_no_other_triggers_relay() {
        let store = Store::new("relay-in-use");
        let triggers = Triggers::with_config(store.0.clone());
        let relay = ("relay", "custom:https://relay.example.com");
        let manifest = manifest_with(&[relay, ("relay_endpoint", "wh_good")]);
        triggers.save("good", manifest).expect("save");
        save_broken(&triggers, "bad");

        assert_eq!(
            relays_in_use(&triggers).into_iter().collect::<Vec<_>>(),
            ["https://relay.example.com"]
        );
    }

    /// The relay has deleted what it handed over, so nobody will send these webhooks again. Only
    /// the ones for the broken trigger itself are lost, and then not without a word.
    #[tokio::test]
    async fn a_manifest_that_does_not_load_costs_no_other_trigger_its_webhooks() {
        let (log, _logging) = Log::capture();
        let poller = Poller::start("relay-broken").await;
        let manifest = manifest_with(&[("relay_endpoint", "wh_good")]);
        poller.triggers.save("good", manifest).expect("save");

        poller.hand_over(&["wh_other", "wh_good"]).await;
        assert_eq!(poller.replayed().await, "POST /api/hooks/good");
        let warnings = log.warnings();
        assert!(warnings.is_empty(), "nothing is broken yet: {warnings:?}");

        save_broken(&poller.triggers, "bad");
        poller.hand_over(&["wh_other", "wh_good"]).await;
        assert_eq!(poller.replayed().await, "POST /api/hooks/good");
        let warnings = log.warnings();
        assert_eq!(warnings.len(), 1, "{warnings:?}");
        assert!(warnings[0].contains("endpoint_id=wh_other"), "{warnings:?}");
        assert!(warnings[0].contains(r#"broken=["bad"]"#), "{warnings:?}");
    }

    #[tokio::test]
    async fn webhooks_pulled_while_the_store_cannot_be_read_are_held_until_it_can() {
        let (log, _logging) = Log::capture();
        let poller = Poller::start("relay-unreadable").await;
        block_dir(&poller.triggers);

        poller.hand_over(&["wh_good"]).await;
        let reported = async {
            while log.warnings().is_empty() {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        };
        poller.before_the_next_pull(reported).await;

        unblock_dir(&poller.triggers);
        let manifest = manifest_with(&[("relay_endpoint", "wh_good")]);
        poller.triggers.save("good", manifest).expect("save");
        assert_eq!(poller.replayed().await, "POST /api/hooks/good");
    }

    #[tokio::test(start_paused = true)]
    async fn a_store_that_cannot_be_read_is_tried_ever_less_often_and_reported_once() {
        let (log, _logging) = Log::capture();
        let store = Store::new("relay-backoff");
        let triggers = Triggers::with_config(store.0.clone());
        block_dir(&triggers);

        let started = tokio::time::Instant::now();
        let unblocked = async {
            tokio::time::sleep(Duration::from_secs(10)).await;
            unblock_dir(&triggers);
        };
        tokio::join!(read_triggers(&triggers, 1), unblocked);

        // Tried at 0, 1, 3 and 7 seconds, and then not before 15.
        assert_eq!(started.elapsed().as_secs(), 15);
        let warnings = log.warnings();
        assert_eq!(warnings.len(), 1, "{warnings:?}");
    }

    /// When `hook` was last saved: so long ago that a save made by a test moves its stamp.
    const STAMP: u64 = 1_700_000_000;

    /// A store in which the trigger `hook` has the settings `extra`, and what a save needs.
    struct Saved {
        triggers: Triggers,
        supervisor: Arc<Supervisor>,
        _store: Store,
    }

    impl Saved {
        fn with(tag: &str, extra: &[(&str, &str)]) -> Self {
            let store = Store::new(tag);
            let manifest = adi_triggers::TriggerManifest {
                updated_at: STAMP,
                ..manifest_with(extra)
            };
            // Not through `Triggers::save`, which would stamp it with the time of the test.
            let module = store.0.module("triggers");
            module.manifest_file("hook").save(&manifest).expect("save");
            let triggers = Triggers::with_config(store.0.clone());
            Self {
                supervisor: Supervisor::inert(triggers.clone()),
                triggers,
                _store: store,
            }
        }

        /// Save `hook` from a form that was opened on the version `expected`, and names `relay`.
        async fn save(
            &self,
            expected: Option<u64>,
            relay: &str,
            identity: impl FnOnce() -> anyhow::Result<RelayIdentity>,
        ) -> Response {
            // The panel sends the endpoint back with the other settings, whatever became of the relay.
            let mut extra = self.stored().map(|hook| hook.extra).unwrap_or_default();
            extra.insert("relay".to_string(), relay.to_string());
            let body = serde_json::json!({
                "name": "hook", "kind": "webhook", "code": "ours",
                "extra": extra, "expected_updated_at": expected,
            })
            .to_string();
            save_as(identity, &self.triggers, &self.supervisor, body.as_bytes()).await
        }

        /// Save `hook` as somebody else does, who keeps the settings it has.
        fn save_theirs(&self) {
            let mut manifest = self.stored().expect("hook");
            manifest.code = "theirs".to_string();
            self.triggers.save("hook", manifest).expect("save");
        }

        fn stored(&self) -> Option<adi_triggers::TriggerManifest> {
            let hook = self.triggers.get("hook").expect("get");
            hook.map(|trigger| trigger.manifest)
        }
    }

    /// Two relays on one `server`, to see in which order they are told what.
    fn relays_on(server: &TcpListener) -> [String; 2] {
        let address = server.local_addr().expect("addr");
        ["old", "new"].map(|relay| format!("custom:http://{address}/{relay}"))
    }

    #[tokio::test]
    async fn a_save_lands_on_the_version_it_started_from() {
        let hook = Saved::with("save-current", &[]);
        let save = async |expected| {
            let no_relay = hook.save(expected, "", || panic!("there is no relay to tell"));
            let Response { status, body } = no_relay.await;
            assert_eq!(status, 200, "{expected:?}: {body}");
            assert_eq!(hook.stored().expect("hook").code, "ours");
        };
        save(Some(STAMP)).await;
        hook.save_theirs();
        save(None).await;
        hook.triggers.delete("hook").expect("delete");
        save(Some(0)).await;
    }

    /// The page never gets a webhook's secret, so a save without the stored one leaves it open.
    #[tokio::test]
    async fn a_save_leaves_a_definition_that_does_not_load() {
        let hook = Saved::with("save-broken", &[]);
        save_broken(&hook.triggers, "hook");
        let body = r#"{"name":"hook","kind":"webhook","code":"ours"}"#;
        let no_relay = || panic!("there is no relay to tell");
        let saving = save_as(no_relay, &hook.triggers, &hook.supervisor, body.as_bytes());
        let Response { status, body } = saving.await;
        assert_eq!(status, 500, "{body}");
        assert!(hook.triggers.get("hook").is_err(), "it has been replaced");
    }

    /// A relay gives a node only so many endpoints, and nobody would hear of the one it took.
    #[tokio::test]
    async fn a_save_that_is_refused_has_not_asked_a_relay_for_an_endpoint() {
        let hook = Saved::with("save-stale", &[]);
        let refused = async |expected| {
            let before = hook.stored();
            let relay = "custom:https://relay.example.com";
            let saving = hook.save(Some(expected), relay, || panic!("about to ask the relay"));
            let Response { status, body } = saving.await;
            assert_eq!(status, 409, "{expected}: {body}");
            assert_eq!(hook.stored(), before, "{expected}");
        };
        refused(STAMP - 1).await;
        refused(0).await;
        hook.triggers.delete("hook").expect("delete");
        refused(STAMP).await;
    }

    /// The answer can take a relay seconds. A webhook that was to move must not be left with an
    /// address where nobody answers any more.
    #[tokio::test]
    async fn what_somebody_saves_while_a_relay_answers_is_not_replaced() {
        let server = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let [old, new] = relays_on(&server);
        let registered: &[_] = &[("relay", &*old), ("relay_endpoint", "wh_old")];
        for before in [&[], registered] {
            let hook = Saved::with("save-late", before);
            let saving = hook.save(Some(STAMP), &new, || Ok(scratch_identity("save-late")));
            let theirs = || hook.save_theirs();
            let answering = answer_after(theirs, &server, r#"{"endpoint_id":"wh_new"}"#);
            let (Response { status, body }, asked) = tokio::join!(saving, answering);

            assert_eq!(request_line(&asked), "POST /new/v1/endpoints");
            assert_eq!(status, 409, "{body}");
            let stored = hook.stored().expect("hook");
            assert_eq!(stored.code, "theirs");
            assert_eq!(stored.extra, manifest_with(before).extra);
            let given_up = answer(&server, "{}").await;
            assert_eq!(
                request_line(&given_up),
                "DELETE /new/v1/endpoints/wh_new",
                "{before:?}"
            );
        }
    }

    #[tokio::test]
    async fn a_webhook_gives_up_its_endpoint_when_it_is_saved_without_it() {
        let server = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let [old, new] = relays_on(&server);
        let registered = [("relay", &*old), ("relay_endpoint", "wh_old")];
        let hook = Saved::with("save-moved", &registered);
        let key = || Ok(scratch_identity("save-moved"));

        let registering = answer(&server, r#"{"endpoint_id":"wh_new"}"#);
        let (moved, _) = tokio::join!(hook.save(Some(STAMP), &new, key), registering);
        assert_eq!(moved.status, 200, "{}", moved.body);
        let extra = hook.stored().expect("hook").extra;
        assert_eq!(extra["relay"], new);
        assert_eq!(extra["relay_endpoint"], "wh_new");
        let given_up = answer(&server, "{}").await;
        assert_eq!(request_line(&given_up), "DELETE /old/v1/endpoints/wh_old");

        let cleared = hook.save(None, "", key).await;
        assert_eq!(cleared.status, 200, "{}", cleared.body);
        assert_eq!(hook.stored().expect("hook").extra, BTreeMap::new());
        let given_up = answer(&server, "{}").await;
        assert_eq!(request_line(&given_up), "DELETE /new/v1/endpoints/wh_new");
    }
}
