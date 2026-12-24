//! Node side of the OAuth callback relay's own route family (ADI-MONO-248): `POST
//! /v1/callbacks` (register, idempotent by name), `GET /v1/callbacks` (list), `DELETE
//! /v1/callbacks/<id>` (best-effort), and `GET /v1/callback-pull` (the long-poll a node's OAuth
//! flow watches). Deliberately a sibling of [`crate::register`] rather than a generalization
//! over it: a callback registration is idempotent on `name` (the whole point — a provider like
//! X needs one exact URL registered once, so the same `(name)` must always mint the same id),
//! where a webhook registration always mints a fresh one; and a callback's payload is a browser
//! redirect's query string, not a captured HTTP request. Forcing both into one shape would have
//! bought nothing but an `Option` field neither caller needs.
//!
//! Shares [`crate::register::http_client`], [`crate::register::signed_headers`],
//! [`crate::register::long_poll_request`], and [`crate::register::relay_error_message`] with the
//! webhook module — those four are generic over "a signed call against a relay", not
//! webhook-specific.

use base64::Engine as _;

use crate::keys::RelayIdentity;
use crate::register::{http_client, long_poll_request, relay_error_message, signed_headers};
use crate::seal::Sealed;

/// A freshly (or previously) registered callback endpoint.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RegisteredCallback {
    pub id: String,
    pub url: String,
}

/// `POST /v1/callbacks`: register this node's sealing key against `relay_url` under `name` —
/// idempotent. Calling this again with the same `name` (from the same node identity) returns
/// the *same* `id`/`url`, never mints a second one: that stability is the entire reason a
/// callback is registered by name rather than minted fresh every call the way a webhook
/// endpoint is, since a provider like X has to have the exact URL registered in its own portal
/// once and never again.
///
/// # Errors
/// A short, user-facing reason: a transport failure, a non-2xx relay response, or one that
/// didn't answer the shape the register response promises.
pub async fn register(
    relay_url: &str,
    identity: &RelayIdentity,
    name: &str,
    return_url: Option<&str>,
    retention_secs: Option<u64>,
) -> Result<RegisteredCallback, String> {
    let mut body = serde_json::json!({
        "name": name,
        "sealing_key": base64::engine::general_purpose::STANDARD.encode(identity.sealing_public()),
    });
    if let Some(url) = return_url.filter(|u| !u.is_empty()) {
        body["return_url"] = serde_json::json!(url);
    }
    if let Some(secs) = retention_secs {
        body["retention_secs"] = serde_json::json!(secs);
    }
    let body = serde_json::to_vec(&body).map_err(|e| e.to_string())?;

    let path = "/v1/callbacks";
    let url = format!("{}{path}", relay_url.trim_end_matches('/'));
    let mut req = http_client()
        .post(&url)
        .header("content-type", "application/json");
    for (k, v) in signed_headers(identity, "POST", path, &body) {
        req = req.header(k, v);
    }
    let resp = req
        .body(body)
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
    let id = v["id"]
        .as_str()
        .ok_or_else(|| format!("{relay_url}'s register response had no id"))?
        .to_string();
    let url = v["url"]
        .as_str()
        .ok_or_else(|| format!("{relay_url}'s register response had no url"))?
        .to_string();
    Ok(RegisteredCallback { id, url })
}

/// `DELETE /v1/callbacks/<id>`, best-effort — same stance as
/// [`crate::register::spawn_delete_best_effort`]: never propagates a failure, only logs it.
pub async fn delete_best_effort(relay_url: &str, identity: &RelayIdentity, id: &str) {
    let path = format!("/v1/callbacks/{id}");
    let url = format!("{}{path}", relay_url.trim_end_matches('/'));
    let mut req = http_client().delete(&url);
    for (k, v) in signed_headers(identity, "DELETE", &path, b"") {
        req = req.header(k, v);
    }
    match req.send().await {
        Ok(resp)
            if resp.status().is_success() || resp.status() == reqwest::StatusCode::NOT_FOUND => {}
        Ok(resp) => {
            tracing::debug!(%relay_url, %id, status = %resp.status(), "best-effort callback delete answered non-2xx")
        }
        Err(error) => {
            tracing::debug!(%relay_url, %id, %error, "best-effort callback delete could not reach the relay")
        }
    }
}

/// One record off `GET /v1/callback-pull`, decoded from the wire — the sealed envelope opens to
/// the browser's raw query string (`code=…&state=…`, or `error=…`), never a method or headers:
/// a callback ingress captures nothing else.
#[derive(Debug, Clone)]
pub struct PulledCallback {
    pub id: i64,
    pub callback_id: String,
    pub received_at: i64,
    pub sealed: Sealed,
}

/// `GET /v1/callback-pull`: long-polls server-side for up to the relay's own window, exactly
/// like [`crate::register`]'s webhook pull — this call itself paces a poll loop.
///
/// # Errors
/// A short, user-facing reason: a transport failure, a non-2xx relay response, or one that
/// didn't answer the shape the pull response promises.
pub async fn pull(
    relay_url: &str,
    identity: &RelayIdentity,
) -> Result<Vec<PulledCallback>, String> {
    let resp = long_poll_request(relay_url, identity, "/v1/callback-pull")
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
            let id = r["id"]
                .as_i64()
                .ok_or("a pulled callback record had no id")?;
            let callback_id = r["callback_id"]
                .as_str()
                .ok_or("a pulled callback record had no callback_id")?
                .to_string();
            let received_at = r["received_at"].as_i64().unwrap_or(0);
            let sealed = Sealed::from_b64(
                r["sealed"]["ephemeral_pubkey"].as_str().unwrap_or_default(),
                r["sealed"]["nonce"].as_str().unwrap_or_default(),
                r["sealed"]["ciphertext"].as_str().unwrap_or_default(),
            )
            .map_err(|e| format!("a pulled callback record's seal didn't decode: {e}"))?;
            Ok(PulledCallback {
                id,
                callback_id,
                received_at,
                sealed,
            })
        })
        .collect::<Result<Vec<_>, String>>()
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A bare HTTP/1.1 response with a correct `Content-Length`, written to `stream`. Callers
    /// must drain the request off the socket themselves first (as
    /// `register_sends_the_name_and_decodes_the_id_and_url` already does, to assert on it):
    /// closing a socket that still has unread bytes sitting in its receive buffer sends an RST
    /// instead of a graceful FIN, which the client sees as a transport failure rather than a read
    /// of the response that was actually written.
    async fn respond(stream: &mut tokio::net::TcpStream, status: &str, body: &str) {
        use tokio::io::AsyncWriteExt as _;
        stream
            .write_all(
                format!(
                    "HTTP/1.1 {status}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                )
                .as_bytes(),
            )
            .await
            .unwrap();
    }

    /// Drain the request off `stream` before responding — see `respond`'s own doc comment.
    async fn drain(stream: &mut tokio::net::TcpStream) {
        use tokio::io::AsyncReadExt as _;
        let mut buf = vec![0u8; 8192];
        let _ = stream.read(&mut buf).await.unwrap();
    }

    fn scratch_identity(tag: &str) -> RelayIdentity {
        let root = std::env::temp_dir().join(format!(
            "adi-relay-callback-{tag}-{}-{:?}",
            std::process::id(),
            std::thread::current().id(),
        ));
        let _ = std::fs::remove_dir_all(&root);
        let identity = crate::keys::load_or_create_in(&adi_config::Config::with_root(&root))
            .expect("mint a scratch identity");
        let _ = std::fs::remove_dir_all(&root);
        identity
    }

    #[tokio::test]
    async fn register_sends_the_name_and_decodes_the_id_and_url() {
        let identity = scratch_identity("register-ok");
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            use tokio::io::AsyncReadExt as _;
            let (mut stream, _) = listener.accept().await.unwrap();
            let mut buf = vec![0u8; 8192];
            let n = stream.read(&mut buf).await.unwrap();
            let request = String::from_utf8_lossy(&buf[..n]).to_string();
            assert!(request.starts_with("POST /v1/callbacks"));
            assert!(request.contains("\"name\":\"global/X_TOKEN\""));
            respond(
                &mut stream,
                "201 Created",
                "{\"id\":\"cb_abc\",\"url\":\"https://callback.withadi.dev/cb_abc\"}",
            )
            .await;
        });

        let registered = register(
            &format!("http://{addr}"),
            &identity,
            "global/X_TOKEN",
            None,
            None,
        )
        .await
        .expect("registers");
        assert_eq!(registered.id, "cb_abc");
        assert_eq!(registered.url, "https://callback.withadi.dev/cb_abc");
        server.await.unwrap();
    }

    #[tokio::test]
    async fn register_propagates_a_non_2xx_as_its_message() {
        let identity = scratch_identity("register-fail");
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let (mut stream, _) = listener.accept().await.unwrap();
            drain(&mut stream).await;
            respond(
                &mut stream,
                "429 Too Many Requests",
                "{\"error\":\"too_many_endpoints\",\"message\":\"too many callbacks\"}",
            )
            .await;
        });
        let err = register(&format!("http://{addr}"), &identity, "x", None, None)
            .await
            .unwrap_err();
        assert_eq!(err, "too many callbacks");
        server.await.unwrap();
    }

    #[tokio::test]
    async fn pull_decodes_the_records_array() {
        let identity = scratch_identity("pull-ok");
        let sealing_secret = x25519_dalek::StaticSecret::from([3u8; 32]);
        let sealing_public = *x25519_dalek::PublicKey::from(&sealing_secret).as_bytes();
        let sealed = crate::seal::seal(&sealing_public, "cb_abc", 9, b"code=xyz&state=s1");

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let body = serde_json::json!({
            "records": [{
                "id": 9,
                "callback_id": "cb_abc",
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
        let server = tokio::spawn(async move {
            let (mut stream, _) = listener.accept().await.unwrap();
            drain(&mut stream).await;
            respond(&mut stream, "200 OK", &body).await;
        });

        let pulled = pull(&format!("http://{addr}"), &identity)
            .await
            .expect("pulls");
        assert_eq!(pulled.len(), 1);
        assert_eq!(pulled[0].id, 9);
        assert_eq!(pulled[0].callback_id, "cb_abc");
        let opened =
            crate::seal::open(&sealing_secret, "cb_abc", 9, &pulled[0].sealed).expect("opens");
        assert_eq!(&*opened, b"code=xyz&state=s1");
        server.await.unwrap();
    }

    /// A relay answers an idle poll only when its own window ends, 25 s in by default, so a pull
    /// that gives up sooner turns every quiet spell into an error. This relay never answers, and
    /// the paused clock jumps straight to whatever ends the wait.
    #[tokio::test(start_paused = true)]
    async fn pull_waits_on_a_silent_relay_for_the_whole_long_poll_timeout() {
        let identity = scratch_identity("pull-silent");
        let silent = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", silent.local_addr().unwrap());

        let started = tokio::time::Instant::now();
        pull(&url, &identity).await.expect_err("nobody answered");

        let waited = started.elapsed();
        assert!(
            waited >= crate::register::LONG_POLL_TIMEOUT,
            "gave up after {waited:?}"
        );
    }
}
