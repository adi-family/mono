//! The webhook relay binary (ADI-MONO-222): read `relay.toml`, open the store, run the two
//! background sweeps, and accept connections — one request per connection, `Connection: close`,
//! same as `adi-webapp-api`'s own HTTP layer.

use std::net::SocketAddr;
use std::sync::Arc;
use std::time::Duration;

use adi_relay_server::{AppState, Response, config::Config, err, http, routes, sweep};
use tokio::net::{TcpListener, TcpStream};
use tracing::{debug, info, warn};

/// How long the accept loop waits after a failed `accept`. The usual cause is a process out of
/// descriptors, and what a loop that went straight back would do then depends on the system. Linux
/// leaves the connection queued, so it would fail on the same one at full speed until some other
/// connection closed. macOS throws the connection away, so it would lose every client in the queue
/// within a moment.
const ACCEPT_ERROR_BACKOFF: Duration = Duration::from_millis(100);

/// Pass each connection `accept` yields to `hand_off`, until `shutdown` resolves.
///
/// `shutdown` is one future for the life of the loop rather than something to call on each pass.
/// Tokio drops a signal that arrives while nothing is subscribed to it, so a subscription renewed
/// every pass loses a SIGTERM that lands between two of them, or in the pause, and the relay runs
/// on until it is killed.
///
/// `accept` is a parameter because a test has no other way to make it fail.
async fn accept_until<T>(
    shutdown: impl Future<Output = ()>,
    accept: impl AsyncFn() -> std::io::Result<T>,
    hand_off: impl Fn(T),
) {
    tokio::pin!(shutdown);
    loop {
        tokio::select! {
            // The shutdown first: while every `accept` fails at once, a random pick could leave it
            // unread for several pauses in a row.
            biased;
            () = &mut shutdown => return,
            accepted = accept() => match accepted {
                Ok(connection) => hand_off(connection),
                Err(e) => {
                    warn!(error = %e, "accept failed");
                    tokio::time::sleep(ACCEPT_ERROR_BACKOFF).await;
                }
            },
        }
    }
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    // Every node waiting on a long-poll holds a connection, and a Linux service usually starts
    // with 1024 descriptors.
    let fd_limit = adi_osext::raise_fd_limit();

    let filter = tracing_subscriber::EnvFilter::try_from_default_env()
        .unwrap_or_else(|_| tracing_subscriber::EnvFilter::new("info"));
    tracing_subscriber::fmt()
        .with_env_filter(filter)
        .with_target(false)
        .init();
    // Only needed in enterprise mode (the licence beam), but installing it unconditionally is
    // harmless and one line simpler than threading the mode through to decide.
    rustls::crypto::ring::default_provider()
        .install_default()
        .ok();

    let config_path = std::env::args()
        .nth(1)
        .unwrap_or_else(|| "relay.toml".to_string());
    let config = Config::load(std::path::Path::new(&config_path))?;
    info!(
        mode = %config.mode,
        bind = %config.bind,
        hostname = %config.hostname,
        fd_limit,
        "starting adi-relay-server"
    );

    let bind = config.bind;
    let state = Arc::new(AppState::open(config)?);
    let listener = TcpListener::bind(bind).await?;

    tokio::spawn(sweep::run_purge_loop(Arc::clone(&state)));
    tokio::spawn(sweep::run_licence_recheck_loop(Arc::clone(&state)));

    accept_until(
        adi_osext::shutdown_signal(),
        || listener.accept(),
        |(stream, peer)| {
            let state = Arc::clone(&state);
            tokio::spawn(async move {
                if let Err(e) = handle(stream, peer, &state).await {
                    debug!(%peer, error = %e, "connection error");
                }
            });
        },
    )
    .await;
    info!("shutdown signal received; stopping");
    Ok(())
}

async fn handle(mut stream: TcpStream, peer: SocketAddr, state: &AppState) -> anyhow::Result<()> {
    let Some(req) = http::read_request(&mut stream, state.config.limits.max_body_bytes).await?
    else {
        return Ok(());
    };
    debug!(method = %req.method, path = %req.path, "request");

    if req.method == "GET" && req.route_path() == "/healthz" {
        http::write_text(&mut stream, 200, routes::health()).await?;
        return Ok(());
    }

    // The one HTML route in this binary: a callback ingress hit is a browser navigation, not
    // an API call, and gets a page back, not a JSON `Response` — see `routes::callback_ingress`'s
    // own doc comment, and `dispatch`'s own match arm for exactly which paths this covers.
    if let Some((status, html)) =
        callback_ingress_path(req.method.as_str(), req.route_path()).map(|id| {
            routes::callback_ingress(state, id, req.path.split_once('?').map_or("", |(_, q)| q))
        })
    {
        http::write_html(&mut stream, status, &html).await?;
        return Ok(());
    }

    let remote_ip = peer.ip().to_string();
    let resp = if is_long_poll(req.method.as_str(), req.route_path()) {
        // A pull deletes what it hands out, so one whose client is gone must not run: the next
        // record would be answered to a socket nobody reads. Dropping it mid-wait loses nothing —
        // it only ever waits between two store pulls. The client's end is polled first because a
        // record can arrive in the same instant as the hang-up, or already be queued when the
        // relay gets to a request whose client has left; handler first, it would go to nobody.
        tokio::select! {
            biased;
            () = peer_closed(&mut stream) => {
                debug!(%peer, path = %req.path, "client hung up during a long-poll");
                return Ok(());
            }
            resp = dispatch(state, &req, remote_ip) => resp,
        }
    } else {
        dispatch(state, &req, remote_ip).await
    };
    http::write_json(&mut stream, resp.status, &resp.body).await?;
    Ok(())
}

/// The two routes that park instead of answering at once, and so the only two [`handle`] stops
/// early when the client goes away. Every other route runs to completion whatever the socket
/// does: a webhook sender, or a proxy in front of one, may half-close after writing its request,
/// which is indistinguishable from a hang-up here and must not cost it the delivery.
fn is_long_poll(method: &str, path: &str) -> bool {
    method == "GET" && matches!(path, "/v1/pull" | "/v1/callback-pull")
}

/// How much a client may send behind its request before a long-poll gives up on it. A node sends
/// nothing there, and neither does a proxy in front of the relay. Nothing else bounds it:
/// `max_body_bytes` covers only the request's own body, and since every read spends the tokio
/// budget that the poll's own timer needs, an endless stream would hold the poll past its deadline.
const MAX_STRAY_BYTES: usize = 4 * 1024;

/// Resolves once the peer has closed its end of `stream`, the socket has failed, or more than
/// [`MAX_STRAY_BYTES`] have come in. The one request a connection carries is already parsed by
/// the time this runs, so up to that limit anything else the peer sends is read and dropped:
/// stray bytes are not a hang-up.
async fn peer_closed(stream: &mut (impl tokio::io::AsyncRead + Unpin)) {
    let mut scratch = [0u8; 256];
    let mut stray = 0;
    while stray <= MAX_STRAY_BYTES {
        match tokio::io::AsyncReadExt::read(stream, &mut scratch).await {
            Ok(0) | Err(_) => return,
            Ok(n) => stray += n,
        }
    }
    debug!("a client kept sending behind its request; treating that as a hang-up");
}

/// `GET /<id>` at the hostname's own root is the callback relay's browser-facing ingress
/// (`callback.withadi.dev/<id>`, exactly as the task names it). Matched by the `"cb_"` id
/// prefix a callback registration mints, not "any path that isn't one of the other routes" —
/// a webhook-only deployment's genuinely unknown `GET` paths must keep answering the
/// ordinary JSON `404 not_found` they always have, not an HTML page that happens to also say
/// "not found" because a stranger's typo looked enough like a bare path segment.
fn callback_ingress_path<'a>(method: &str, path: &'a str) -> Option<&'a str> {
    if method != "GET" {
        return None;
    }
    let id = path.strip_prefix('/')?;
    (id.starts_with("cb_") && !id.contains('/')).then_some(id)
}

async fn dispatch(state: &AppState, req: &http::Request, remote_ip: String) -> Response {
    let path = req.route_path();
    let path_and_query = req.path.as_str();
    match (req.method.as_str(), path) {
        ("POST", "/v1/endpoints") => {
            routes::register(state, &req.headers, path_and_query, &req.body, &remote_ip).await
        }
        ("GET", "/v1/endpoints") => routes::list(state, &req.headers, path_and_query, &remote_ip),
        ("GET", "/v1/pull") => {
            routes::pull(
                state,
                &req.headers,
                path_and_query,
                req.query_param("batch"),
                &remote_ip,
            )
            .await
        }
        ("DELETE", p) if p.starts_with("/v1/endpoints/") => {
            let id = &p["/v1/endpoints/".len()..];
            routes::delete(state, &req.headers, path_and_query, id, &remote_ip)
        }
        ("POST", "/v1/callbacks") => {
            routes::callback_register(state, &req.headers, path_and_query, &req.body, &remote_ip)
                .await
        }
        ("GET", "/v1/callbacks") => {
            routes::callback_list(state, &req.headers, path_and_query, &remote_ip)
        }
        ("GET", "/v1/callback-pull") => {
            routes::callback_pull(state, &req.headers, path_and_query, &remote_ip).await
        }
        ("DELETE", p) if p.starts_with("/v1/callbacks/") => {
            let id = &p["/v1/callbacks/".len()..];
            routes::callback_delete(state, &req.headers, path_and_query, id, &remote_ip)
        }
        // Any method is captured, including a provider's GET ping.
        (m, p)
            if p.starts_with("/h/") && matches!(m, "POST" | "GET" | "PUT" | "PATCH" | "DELETE") =>
        {
            let id = &p["/h/".len()..];
            let query = req.path.split_once('?').map_or("", |(_, q)| q);
            routes::ingress(state, id, &req.method, query, &req.headers, &req.body)
        }
        _ => err(404, "not_found", "no such route"),
    }
}

#[cfg(test)]
mod tests {
    use std::cell::Cell;
    use std::sync::Mutex;
    use std::time::Instant;

    use super::*;
    use adi_relay_server::config::Config;
    use base64::Engine as _;
    use ed25519_dalek::SigningKey;
    use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _};
    use tokio::sync::Notify;
    use tracing_subscriber::fmt::MakeWriter as _;

    /// Start a real relay (public mode, in-memory-equivalent scratch db) on an ephemeral port
    /// and hand back the address every test in this module speaks raw HTTP to.
    async fn start_server() -> SocketAddr {
        let db = tempfile::NamedTempFile::new().expect("scratch db");
        // `pull_long_poll_secs = 0` on both families: every test against this server either
        // already has a record queued (returns instantly regardless) or is deliberately
        // checking an empty pull, which would otherwise block the test for the real 25s
        // default.
        let config = Config::parse(&format!(
            "mode=\"public\"\nbind=\"127.0.0.1:0\"\ndb_path=\"{}\"\nhostname=\"relay.example\"\n\
             [limits]\npull_long_poll_secs = 0\n[callback_limits]\npull_long_poll_secs = 0\n",
            db.path().display()
        ))
        .expect("parses");
        let state = Arc::new(AppState::open(config).expect("open"));
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let addr = listener.local_addr().expect("addr");
        tokio::spawn(async move {
            loop {
                let Ok((stream, peer)) = listener.accept().await else {
                    return;
                };
                let state = Arc::clone(&state);
                tokio::spawn(async move {
                    let _ = handle(stream, peer, &state).await;
                });
            }
        });
        // Leak the temp file's lifetime into this task's own leak — fine for a short-lived test.
        std::mem::forget(db);
        addr
    }

    async fn raw_request(addr: SocketAddr, head: &str, body: &[u8]) -> (u16, String) {
        let mut stream = TcpStream::connect(addr).await.expect("connect");
        let full = format!(
            "{head}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
            body.len()
        );
        stream.write_all(full.as_bytes()).await.unwrap();
        stream.write_all(body).await.unwrap();
        read_response(&mut stream).await
    }

    async fn read_response(stream: &mut TcpStream) -> (u16, String) {
        let mut response = Vec::new();
        stream.read_to_end(&mut response).await.unwrap();
        let text = String::from_utf8_lossy(&response);
        // What `reason_phrase` makes of a status that it was not told about.
        let status_line = text.lines().next().unwrap_or_default();
        assert!(!status_line.ends_with(" Unknown"), "{status_line}");
        let status = text
            .split_whitespace()
            .nth(1)
            .and_then(|s| s.parse::<u16>().ok())
            .unwrap_or(0);
        let body = text.split("\r\n\r\n").nth(1).unwrap_or("").to_string();
        (status, body)
    }

    #[tokio::test]
    async fn healthz_answers_plain_text_ok() {
        let addr = start_server().await;
        let (status, body) = raw_request(addr, "GET /healthz HTTP/1.1\r\nHost: x", b"").await;
        assert_eq!(status, 200);
        assert_eq!(body, "ok");
    }

    /// Polls, health checks and browsers have no body to send, and a proxy on the way may put that
    /// into words of its own.
    #[tokio::test]
    async fn a_request_without_a_body_is_answered_however_it_says_so() {
        let addr = start_server().await;
        for rest in [
            "\r\n",
            "Content-Length: 0\r\n\r\n",
            "Transfer-Encoding: chunked\r\n\r\n0\r\n\r\n",
        ] {
            let mut stream = TcpStream::connect(addr).await.expect("connect");
            let request = format!("GET /healthz HTTP/1.1\r\nHost: x\r\n{rest}");
            stream.write_all(request.as_bytes()).await.unwrap();
            let answer = read_response(&mut stream).await;
            assert_eq!(answer, (200, "ok".to_string()), "{rest:?}");
        }
    }

    #[tokio::test]
    async fn an_unknown_route_is_a_404() {
        let addr = start_server().await;
        let (status, body) = raw_request(addr, "GET /nope HTTP/1.1\r\nHost: x", b"").await;
        assert_eq!(status, 404);
        assert!(body.contains("not_found"));
    }

    #[tokio::test]
    async fn end_to_end_register_ingress_pull_over_real_sockets() {
        let addr = start_server().await;
        let signing = SigningKey::from_bytes(&[42u8; 32]);
        let sealing_secret = x25519_dalek::StaticSecret::from([7u8; 32]);
        let sealing_public = *x25519_dalek::PublicKey::from(&sealing_secret).as_bytes();

        // 1. register, signed.
        let reg_body = serde_json::to_vec(&serde_json::json!({
            "sealing_key": base64::engine::general_purpose::STANDARD.encode(sealing_public),
        }))
        .unwrap();
        let now = adi_relay_server::now_secs();
        let signed = adi_relay::sign::sign(
            &signing,
            "POST",
            "/v1/endpoints",
            now,
            &adi_relay::sign::generate_nonce(),
            &reg_body,
        );
        let head = format!(
            "POST /v1/endpoints HTTP/1.1\r\nHost: relay\r\n{}: {}\r\n{}: {}\r\n{}: {}\r\n{}: {}",
            adi_relay::sign::HEADER_KEY,
            signed.key_line,
            adi_relay::sign::HEADER_TIMESTAMP,
            signed.timestamp,
            adi_relay::sign::HEADER_NONCE,
            signed.nonce,
            adi_relay::sign::HEADER_SIGNATURE,
            signed.signature,
        );
        let (status, body) = raw_request(addr, &head, &reg_body).await;
        assert_eq!(status, 201, "{body}");
        let v: serde_json::Value = serde_json::from_str(&body).unwrap();
        let endpoint_id = v["endpoint_id"].as_str().unwrap().to_string();

        // 2. a sender posts to /h/<id>, unauthenticated.
        let sender_body = br#"{"event":"push"}"#;
        let (status, body) = raw_request(
            addr,
            &format!(
                "POST /h/{endpoint_id} HTTP/1.1\r\nHost: relay\r\nX-Hub-Signature-256: sha256=abc"
            ),
            sender_body,
        )
        .await;
        assert_eq!(status, 202, "{body}");

        // 3. the node pulls, signed, and opens the sealed record.
        let pull_nonce = adi_relay::sign::generate_nonce();
        let pull_now = adi_relay_server::now_secs();
        let pull_signed =
            adi_relay::sign::sign(&signing, "GET", "/v1/pull", pull_now, &pull_nonce, b"");
        let head = format!(
            "GET /v1/pull HTTP/1.1\r\nHost: relay\r\n{}: {}\r\n{}: {}\r\n{}: {}\r\n{}: {}",
            adi_relay::sign::HEADER_KEY,
            pull_signed.key_line,
            adi_relay::sign::HEADER_TIMESTAMP,
            pull_signed.timestamp,
            adi_relay::sign::HEADER_NONCE,
            pull_signed.nonce,
            adi_relay::sign::HEADER_SIGNATURE,
            pull_signed.signature,
        );
        let (status, body) = raw_request(addr, &head, b"").await;
        assert_eq!(status, 200, "{body}");
        let v: serde_json::Value = serde_json::from_str(&body).unwrap();
        let records = v["records"].as_array().unwrap();
        assert_eq!(records.len(), 1);
        assert_eq!(records[0]["endpoint_id"], endpoint_id);

        let sealed = adi_relay::seal::Sealed::from_b64(
            records[0]["sealed"]["ephemeral_pubkey"].as_str().unwrap(),
            records[0]["sealed"]["nonce"].as_str().unwrap(),
            records[0]["sealed"]["ciphertext"].as_str().unwrap(),
        )
        .expect("decodes");
        let record_id = records[0]["id"]
            .as_i64()
            .expect("id rides the wire so the opener can rebuild the AAD");
        let opened = adi_relay::seal::open(&sealing_secret, &endpoint_id, record_id, &sealed)
            .expect("opens");
        let record: serde_json::Value = serde_json::from_slice(&opened).unwrap();
        assert_eq!(record["method"], "POST");
        assert_eq!(record["headers"]["x-hub-signature-256"], "sha256=abc");
        let sender_bytes = base64::engine::general_purpose::STANDARD
            .decode(record["body_b64"].as_str().unwrap())
            .unwrap();
        assert_eq!(sender_bytes, sender_body);
    }

    /// A signed `GET`/`DELETE`/`POST` head for `method`/`path_and_query`, body `body` — the
    /// same four `X-Relay-*` headers the webhook test above builds inline, factored out because
    /// the callback round trip below needs it three times (register, pull, a second register).
    fn signed_head(
        signing: &SigningKey,
        method: &str,
        path_and_query: &str,
        body: &[u8],
    ) -> String {
        let now = adi_relay_server::now_secs();
        let signed = adi_relay::sign::sign(
            signing,
            method,
            path_and_query,
            now,
            &adi_relay::sign::generate_nonce(),
            body,
        );
        // Built with plain LF and converted to CRLF at the end: a literal carriage return inside
        // this source file has a way of not surviving a copy/paste or a tool's own text
        // transport unscathed, where `.replace('\n', ...)` at runtime can't be mangled by
        // anything upstream of `rustc` itself.
        format!(
            "{method} {path_and_query} HTTP/1.1
Host: relay
{}: {}
{}: {}
{}: {}
{}: {}",
            adi_relay::sign::HEADER_KEY,
            signed.key_line,
            adi_relay::sign::HEADER_TIMESTAMP,
            signed.timestamp,
            adi_relay::sign::HEADER_NONCE,
            signed.nonce,
            adi_relay::sign::HEADER_SIGNATURE,
            signed.signature,
        )
        .replace('\n', "\r\n")
    }

    /// The OAuth callback relay's own round trip (ADI-MONO-248), the same depth as the webhook
    /// test above: register (idempotent — registering the same name twice must answer with the
    /// same id/url), a browser's unauthenticated `GET /<id>?code=…&state=…`, and the node's
    /// signed pull opening the sealed query string back out.
    #[tokio::test]
    async fn end_to_end_callback_register_browser_hit_and_pull_over_real_sockets() {
        let addr = start_server().await;
        let signing = SigningKey::from_bytes(&[43u8; 32]);
        let sealing_secret = x25519_dalek::StaticSecret::from([11u8; 32]);
        let sealing_public = *x25519_dalek::PublicKey::from(&sealing_secret).as_bytes();

        // 1. register, signed.
        let reg_body = serde_json::to_vec(&serde_json::json!({
            "name": "global/X_TOKEN",
            "sealing_key": base64::engine::general_purpose::STANDARD.encode(sealing_public),
        }))
        .unwrap();
        let head = signed_head(&signing, "POST", "/v1/callbacks", &reg_body);
        let (status, body) = raw_request(addr, &head, &reg_body).await;
        assert_eq!(status, 201, "{body}");
        let v: serde_json::Value = serde_json::from_str(&body).unwrap();
        let callback_id = v["id"].as_str().unwrap().to_string();
        assert!(callback_id.starts_with("cb_"));
        assert!(v["url"].as_str().unwrap().ends_with(&callback_id));

        // 1b. registering the same name again (a second login, or a node restart) must answer
        // with the exact same id — the whole point of registering by name.
        let head2 = signed_head(&signing, "POST", "/v1/callbacks", &reg_body);
        let (status2, body2) = raw_request(addr, &head2, &reg_body).await;
        assert_eq!(status2, 201, "{body2}");
        let v2: serde_json::Value = serde_json::from_str(&body2).unwrap();
        assert_eq!(
            v2["id"], callback_id,
            "the same (node, name) must always get the same callback id"
        );

        // 2. a browser lands on the callback URL, unauthenticated, exactly as a provider would
        // redirect it — no `X-Relay-*` headers at all.
        let (status, body) = raw_request(
            addr,
            &format!(
                "GET /{callback_id}?code=auth-code-xyz&state=s-123 HTTP/1.1
Host: relay"
            ),
            b"",
        )
        .await;
        assert_eq!(status, 200, "{body}");
        assert!(body.contains("You're signed in"), "{body}");

        // A second browser hit before the node pulls must be refused (single pending record).
        let (status, _) = raw_request(
            addr,
            &format!(
                "GET /{callback_id}?code=another&state=s-123 HTTP/1.1
Host: relay"
            ),
            b"",
        )
        .await;
        assert_eq!(status, 409);

        // 3. the node pulls, signed, and opens the sealed query string.
        let head = signed_head(&signing, "GET", "/v1/callback-pull", b"");
        let (status, body) = raw_request(addr, &head, b"").await;
        assert_eq!(status, 200, "{body}");
        let v: serde_json::Value = serde_json::from_str(&body).unwrap();
        let records = v["records"].as_array().unwrap();
        assert_eq!(records.len(), 1);
        assert_eq!(records[0]["callback_id"], callback_id);

        let sealed = adi_relay::seal::Sealed::from_b64(
            records[0]["sealed"]["ephemeral_pubkey"].as_str().unwrap(),
            records[0]["sealed"]["nonce"].as_str().unwrap(),
            records[0]["sealed"]["ciphertext"].as_str().unwrap(),
        )
        .expect("decodes");
        let record_id = records[0]["id"].as_i64().unwrap();
        let opened = adi_relay::seal::open(&sealing_secret, &callback_id, record_id, &sealed)
            .expect("opens");
        assert_eq!(&*opened, b"code=auth-code-xyz&state=s-123");

        // Delete-at-handout: a second pull sees nothing.
        let head = signed_head(&signing, "GET", "/v1/callback-pull", b"");
        let (status, body) = raw_request(addr, &head, b"").await;
        assert_eq!(status, 200);
        let v: serde_json::Value = serde_json::from_str(&body).unwrap();
        assert!(v["records"].as_array().unwrap().is_empty());

        // 4. delete, signed — and a browser hit afterward is a plain 404 page, not a crash.
        let path = format!("/v1/callbacks/{callback_id}");
        let head = signed_head(&signing, "DELETE", &path, b"");
        let (status, _) = raw_request(addr, &head, b"").await;
        assert_eq!(status, 204);
        let (status, _) = raw_request(
            addr,
            &format!(
                "GET /{callback_id}?code=x&state=y HTTP/1.1
Host: relay"
            ),
            b"",
        )
        .await;
        assert_eq!(status, 404);
    }

    /// Far longer than any test below runs, so a parked poll can only end by being answered or
    /// by being abandoned — never by reaching its own deadline.
    const WINDOW_SECS: u64 = 600;

    /// A generous bound on what must happen without waiting out [`WINDOW_SECS`].
    const PROMPTLY: std::time::Duration = std::time::Duration::from_secs(10);

    /// A relay whose connections the test accepts itself and hands to [`handle`] one at a time,
    /// so it holds each handler's task and can wait for it to end instead of guessing when it
    /// has.
    struct Relay {
        state: Arc<AppState>,
        listener: TcpListener,
        _db: tempfile::TempDir,
    }

    impl Relay {
        async fn start() -> Self {
            let db = tempfile::tempdir().expect("scratch dir");
            let config = Config::parse(&format!(
                "mode=\"public\"\nbind=\"127.0.0.1:0\"\ndb_path='{}'\nhostname=\"relay.example\"\n\
                 [limits]\npull_long_poll_secs = {WINDOW_SECS}\n\
                 [callback_limits]\npull_long_poll_secs = {WINDOW_SECS}\n",
                db.path().join("relay.db").display()
            ))
            .expect("parses");
            Self {
                state: Arc::new(AppState::open(config).expect("open")),
                listener: TcpListener::bind("127.0.0.1:0").await.expect("bind"),
                _db: db,
            }
        }

        /// A fresh connection: the client's end, and what the accept loop would hand to [`handle`].
        async fn open(&self) -> (TcpStream, (TcpStream, SocketAddr)) {
            let addr = self.listener.local_addr().expect("addr");
            let client = TcpStream::connect(addr).await.expect("connect");
            (client, self.listener.accept().await.expect("accept"))
        }

        /// [`Self::open`], with one bodyless request sent but not yet handled.
        async fn connect(&self, head: &str) -> (TcpStream, (TcpStream, SocketAddr)) {
            let (mut client, accepted) = self.open().await;
            client
                .write_all(
                    format!("{head}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n").as_bytes(),
                )
                .await
                .expect("write");
            (client, accepted)
        }

        /// [`Self::connect`], its server side run through [`handle`] exactly as the accept loop
        /// runs it.
        async fn request(
            &self,
            head: &str,
        ) -> (TcpStream, tokio::task::JoinHandle<anyhow::Result<()>>) {
            let (client, (stream, peer)) = self.connect(head).await;
            let state = Arc::clone(&self.state);
            let handler = tokio::spawn(async move { handle(stream, peer, &state).await });
            (client, handler)
        }

        /// Wait until a long-poll is parked on the relay's `Notify`. That type has no waiter
        /// count, but `notify_one` banks a permit only when nobody is waiting — so a probe that
        /// finds no permit to take has just woken a parked poll. The closing yield gives that
        /// poll its turn to find the queue still empty and park again (on the single-threaded
        /// test runtime every woken task runs before a yield returns), so whatever the caller
        /// does next meets a poll that is waiting rather than one already going round its loop.
        async fn parked(&self) {
            let probe = async {
                loop {
                    self.state.notify.notify_one();
                    let permit = self.state.notify.notified();
                    tokio::pin!(permit);
                    if !permit.as_mut().enable() {
                        return;
                    }
                    tokio::task::yield_now().await;
                }
            };
            tokio::time::timeout(PROMPTLY, probe)
                .await
                .expect("the poll never parked");
            tokio::task::yield_now().await;
        }

        /// Open a signed poll of `path`, hang up once it has parked, and wait for its handler to
        /// end — which, inside [`PROMPTLY`], only noticing the hang-up can bring about.
        async fn hang_up_mid_poll(&self, signing: &SigningKey, path: &str) {
            let (client, abandoned) = self.request(&signed_head(signing, "GET", path, b"")).await;
            self.parked().await;
            drop(client);
            tokio::time::timeout(PROMPTLY, abandoned)
                .await
                .expect("a poll whose client hung up must end, not stay armed for its window")
                .expect("the handler task joins")
                .expect("a hang-up is not a connection error");
        }

        /// A signed poll of `path` that the relay only gets to once its client has hung up. The
        /// wait in between is for tokio, which knows of a hang-up from the moment its I/O driver
        /// reports it, not from the moment it happens.
        async fn poll_after_hanging_up(&self, signing: &SigningKey, path: &str) {
            let (client, (stream, peer)) =
                self.connect(&signed_head(signing, "GET", path, b"")).await;
            drop(client);
            let reported = async {
                let readable = tokio::io::Interest::READABLE;
                while !stream.ready(readable).await.unwrap().is_read_closed() {
                    tokio::task::yield_now().await;
                }
            };
            tokio::time::timeout(PROMPTLY, reported)
                .await
                .expect("the hang-up was never reported");
            tokio::time::timeout(PROMPTLY, handle(stream, peer, &self.state))
                .await
                .expect("a poll whose client is gone must end at once")
                .expect("a hang-up is not a connection error");
        }

        /// Give `signing`'s node the endpoint `id`, sealed to [`sealing_secret`].
        fn endpoint(&self, signing: &SigningKey, id: &str) {
            let owner = fingerprint(signing);
            self.state
                .store
                .insert_endpoint(id, owner.as_str(), "k", &sealing_key_b64(), 300, 1000)
                .unwrap();
        }

        /// A webhook for `id`, with `rest` following its request line, from a sender that is done
        /// once all of it is sent. What the sender is answered, and how [`handle`] ended.
        async fn webhook(&self, id: &str, rest: &str) -> (String, anyhow::Result<()>) {
            let (mut sender, (stream, peer)) = self.open().await;
            let sending = async {
                let request = format!("POST /h/{id} HTTP/1.1\r\n{rest}");
                sender.write_all(request.as_bytes()).await.expect("send");
                sender.shutdown().await.expect("finish sending");
                let mut answer = String::new();
                sender
                    .read_to_string(&mut answer)
                    .await
                    .expect("read the answer");
                answer
            };
            tokio::join!(sending, handle(stream, peer, &self.state))
        }

        /// A signed poll of `path` by a client that stays for the answer: the records it got.
        async fn poll(&self, signing: &SigningKey, path: &str) -> Vec<serde_json::Value> {
            let (mut client, _handler) =
                self.request(&signed_head(signing, "GET", path, b"")).await;
            let (status, body) = tokio::time::timeout(PROMPTLY, read_response(&mut client))
                .await
                .expect("a poll with something queued answers at once");
            assert_eq!(status, 200, "{body}");
            let v: serde_json::Value = serde_json::from_str(&body).expect("json");
            v["records"].as_array().expect("records").clone()
        }
    }

    fn fingerprint(signing: &SigningKey) -> adi_relay::openssh::Fingerprint {
        adi_relay::openssh::Fingerprint::of_key(&signing.verifying_key())
    }

    fn sealing_secret() -> x25519_dalek::StaticSecret {
        x25519_dalek::StaticSecret::from([13u8; 32])
    }

    fn sealing_public() -> [u8; 32] {
        *x25519_dalek::PublicKey::from(&sealing_secret()).as_bytes()
    }

    fn sealing_key_b64() -> String {
        base64::engine::general_purpose::STANDARD.encode(sealing_public())
    }

    /// A node's HTTP timeout (or its restart, or a proxy giving up) closes the connection while
    /// the relay still holds the poll. Left armed for the rest of its window, that poll is the
    /// first thing the next webhook wakes — and a pull deletes what it hands out, so the webhook
    /// is answered to a socket nobody reads and is gone.
    #[tokio::test]
    async fn a_webhook_poll_whose_client_hung_up_ends_and_leaves_the_next_webhook_queued() {
        let relay = Relay::start().await;
        let signing = SigningKey::from_bytes(&[44u8; 32]);
        relay
            .state
            .store
            .insert_endpoint(
                "wh_a",
                fingerprint(&signing).as_str(),
                "k",
                &sealing_key_b64(),
                300,
                1000,
            )
            .unwrap();

        relay.hang_up_mid_poll(&signing, "/v1/pull").await;

        let queued = routes::ingress(
            &relay.state,
            "wh_a",
            "POST",
            "",
            &std::collections::HashMap::new(),
            b"{}",
        );
        assert_eq!(queued.status, 202, "{}", queued.body);
        let records = relay.poll(&signing, "/v1/pull").await;
        assert_eq!(
            records.len(),
            1,
            "the webhook that arrived after the hang-up belongs to the node's next poll"
        );
    }

    /// The OAuth flow's twin of the test above: an abandoned callback poll must not be the one
    /// that takes the authorization code the browser delivers a moment later.
    #[tokio::test]
    async fn a_callback_poll_whose_client_hung_up_ends_and_leaves_the_next_code_queued() {
        let relay = Relay::start().await;
        let signing = SigningKey::from_bytes(&[45u8; 32]);
        relay
            .state
            .store
            .find_or_create_callback(
                "cb_a",
                fingerprint(&signing).as_str(),
                "k",
                "global/X_TOKEN",
                &sealing_key_b64(),
                None,
                120,
                1000,
            )
            .unwrap();

        relay.hang_up_mid_poll(&signing, "/v1/callback-pull").await;

        let (status, page) = routes::callback_ingress(&relay.state, "cb_a", "code=abc&state=s1");
        assert_eq!(status, 200, "{page}");
        let records = relay.poll(&signing, "/v1/callback-pull").await;
        assert_eq!(
            records.len(),
            1,
            "the code that arrived after the hang-up belongs to the node's next poll"
        );
    }

    /// A relay catching up on a backlog reaches polls whose clients gave up while they waited.
    /// Their records are already queued, so the handler has an answer the first time it is polled
    /// — and must not get to give it.
    #[tokio::test]
    async fn a_poll_the_relay_reaches_after_its_client_left_takes_nothing_from_the_queue() {
        let relay = Relay::start().await;
        let signing = SigningKey::from_bytes(&[47u8; 32]);
        relay
            .state
            .store
            .insert_endpoint(
                "wh_c",
                fingerprint(&signing).as_str(),
                "k",
                &sealing_key_b64(),
                300,
                1000,
            )
            .unwrap();
        let queued = routes::ingress(
            &relay.state,
            "wh_c",
            "POST",
            "",
            &std::collections::HashMap::new(),
            b"{}",
        );
        assert_eq!(queued.status, 202, "{}", queued.body);

        relay.poll_after_hanging_up(&signing, "/v1/pull").await;

        assert_eq!(
            relay.state.store.pending_count("wh_c").unwrap(),
            1,
            "a webhook must not be handed to a client that has already gone"
        );
    }

    /// Any key at all may poll a public relay, and no body limit covers what follows a request's
    /// declared body. A client that streams on behind its poll must be cut off, not drained for
    /// as long as the window lasts.
    #[tokio::test]
    async fn a_client_that_keeps_sending_behind_its_poll_is_cut_off() {
        let relay = Relay::start().await;
        let signing = SigningKey::from_bytes(&[48u8; 32]);
        let (mut client, handler) = relay
            .request(&signed_head(&signing, "GET", "/v1/pull", b""))
            .await;

        let flood = async { while client.write_all(&[0u8; 4096]).await.is_ok() {} };
        tokio::time::timeout(PROMPTLY, flood)
            .await
            .expect("the relay must hang up on a client that never stops sending");
        handler
            .await
            .expect("the handler task joins")
            .expect("cutting a client off is not a connection error");
    }

    /// Any key at all may poll a public relay, and need not read what it is answered. The relay holds
    /// that answer in memory, so it must not wait for as long as the client likes.
    #[tokio::test]
    async fn a_client_that_does_not_read_its_answer_is_cut_off() {
        let relay = Relay::start().await;
        let signing = SigningKey::from_bytes(&[53u8; 32]);
        relay.endpoint(&signing, "wh_h");
        // More than the sockets of both ends hold.
        let record = vec![b'r'; 8 << 20];
        relay
            .state
            .store
            .insert_sealed_record("wh_h", &sealing_public(), 0, 0, 0, &record)
            .unwrap();
        let (client, handler) = relay
            .request(&signed_head(&signing, "GET", "/v1/pull", b""))
            .await;
        client.peek(&mut [0]).await.expect("the answer begins");

        tokio::time::pause();
        let began = tokio::time::Instant::now();
        let cut_off = tokio::time::timeout(Duration::from_secs(3600), handler)
            .await
            .expect("an answer that nobody reads must not be held for ever")
            .expect("the handler task joins")
            .expect_err("nobody read the answer");
        let held = began.elapsed();
        assert_eq!(cut_off.to_string(), "the answer was not read in time");
        assert!(
            held > adi_relay::register::LONG_POLL_TIMEOUT,
            "a node still wants its answer after {held:?}"
        );
        assert!(held < Duration::from_secs(61), "held for {held:?}");
    }

    /// A pull that its node cannot read within the 40 seconds of a poll is lost whole. So a backlog
    /// of the largest webhooks must not come as one, and what does come has to arrive.
    #[tokio::test]
    async fn a_backlog_of_the_largest_webhooks_comes_in_several_answers() {
        let relay = Relay::start().await;
        let signing = SigningKey::from_bytes(&[54u8; 32]);
        relay.endpoint(&signing, "wh_i");
        let limit = usize::try_from(relay.state.config.limits.max_body_bytes).unwrap();
        let body = vec![b'b'; limit];
        for _ in 0..13 {
            let headers = std::collections::HashMap::new();
            let queued = routes::ingress(&relay.state, "wh_i", "POST", "", &headers, &body);
            assert_eq!(queued.status, 202, "{}", queued.body);
        }
        let mut ids = Vec::new();
        for expected in [12, 1] {
            let records = relay.poll(&signing, "/v1/pull").await;
            assert_eq!(records.len(), expected);
            ids.extend(records.iter().map(|record| record["id"].as_i64().unwrap()));
        }
        assert!(ids.is_sorted_by(|a, b| a < b), "{ids:?}");
    }

    /// A sender that crashed, or whose connection dropped, sends its webhook again. The part that
    /// came first must not fire the trigger as if it were the whole.
    #[tokio::test]
    async fn a_webhook_cut_off_in_its_body_is_not_queued() {
        let relay = Relay::start().await;
        relay.endpoint(&SigningKey::from_bytes(&[49u8; 32]), "wh_d");
        for rest in [
            "Content-Length: 32\r\n\r\n",
            "Content-Length: 32\r\n\r\n{\"event\":\"push\"",
            "Transfer-Encoding: chunked\r\n\r\n",
            "Transfer-Encoding: chunked\r\n\r\n2",
            "Transfer-Encoding: chunked\r\n\r\n20\r\n{\"event\":\"push\"",
            "Transfer-Encoding: chunked\r\n\r\nf\r\n{\"event\":\"push\"\r\n",
            "Transfer-Encoding: chunked\r\n\r\nf\r\n{\"event\":\"push\"\r\n0\r\n",
        ] {
            let (answer, handled) = relay.webhook("wh_d", rest).await;
            assert_eq!(answer, "", "{rest:?}");
            let error = handled.expect_err("only part of the webhook arrived");
            assert_eq!(error.to_string(), "connection closed mid-body", "{rest:?}");
        }
        assert_eq!(relay.state.store.pending_count("wh_d").unwrap(), 0);
    }

    /// The limit is for the body alone. The record made of it is far longer: a third for the base64,
    /// and here a head about as long as heads may be, which JSON doubles.
    #[tokio::test]
    async fn a_body_of_exactly_the_limit_is_queued_and_pulled_again_unchanged() {
        let relay = Relay::start().await;
        let signing = SigningKey::from_bytes(&[51u8; 32]);
        relay.endpoint(&signing, "wh_f");
        let limit = usize::try_from(relay.state.config.limits.max_body_bytes).unwrap();
        let note = "\"".repeat(16_000);
        let text: String = (' '..='~').cycle().take(limit + 1).collect();
        for (body, status) in [(&text[..limit], 202), (&text[..], 413)] {
            let length = body.len();
            let request = format!("X-Note: {note}\r\nContent-Length: {length}\r\n\r\n{body}");
            let (answer, handled) = relay.webhook("wh_f", &request).await;
            assert!(
                answer.starts_with(&format!("HTTP/1.1 {status} ")),
                "{length} bytes: {answer}"
            );
            handled.expect("answered");
        }

        let records = relay.poll(&signing, "/v1/pull").await;
        assert_eq!(records.len(), 1);
        let sealed = adi_relay::seal::Sealed::from_b64(
            records[0]["sealed"]["ephemeral_pubkey"].as_str().unwrap(),
            records[0]["sealed"]["nonce"].as_str().unwrap(),
            records[0]["sealed"]["ciphertext"].as_str().unwrap(),
        )
        .expect("decodes");
        let id = records[0]["id"].as_i64().unwrap();
        let opened = adi_relay::seal::open(&sealing_secret(), "wh_f", id, &sealed).expect("opens");
        let record: serde_json::Value = serde_json::from_slice(&opened).unwrap();
        assert!(record["headers"]["x-note"] == note, "another head");
        let body = base64::engine::general_purpose::STANDARD
            .decode(record["body_b64"].as_str().unwrap())
            .unwrap();
        assert!(body == text.as_bytes()[..limit], "another body");
    }

    /// GitHub, Stripe and the rest sign a body before it is put into chunks, so their signature is
    /// good only for the very bytes that went in.
    #[tokio::test]
    async fn a_chunked_webhook_is_queued_as_the_body_its_sender_signed() {
        let relay = Relay::start().await;
        let signing = SigningKey::from_bytes(&[50u8; 32]);
        relay.endpoint(&signing, "wh_e");
        let (answer, handled) = relay
            .webhook(
                "wh_e",
                "Host: relay\r\nX-Hub-Signature-256: sha256=abc\r\nTrailer: X-Sum\r\n\
                 Transfer-Encoding: Chunked\r\n\r\n\
                 9\r\n{\"event\":\r\n0A;part=\"2;\"\r\n\"push\",\r\n\"\r\n5 \r\na\":1}\r\n\
                 0\r\nX-Sum: 1\r\n\r\n",
            )
            .await;
        assert!(answer.starts_with("HTTP/1.1 202 "), "{answer}");
        handled.expect("answered");

        let queued = relay
            .state
            .store
            .pull(fingerprint(&signing).as_str(), 10)
            .unwrap();
        assert_eq!(queued.len(), 1);
        let opened =
            adi_relay::seal::open(&sealing_secret(), "wh_e", queued[0].id, &queued[0].sealed)
                .expect("opens");
        let record: serde_json::Value = serde_json::from_slice(&opened).unwrap();
        let body = base64::engine::general_purpose::STANDARD
            .decode(record["body_b64"].as_str().unwrap())
            .unwrap();
        assert_eq!(
            String::from_utf8_lossy(&body),
            "{\"event\":\"push\",\r\n\"a\":1}"
        );
        assert_eq!(
            record["headers"],
            serde_json::json!({
                "host": "relay",
                "x-hub-signature-256": "sha256=abc",
                "content-length": "24",
            }),
            "nothing may say that the body is still in chunks"
        );
    }

    /// The log repeats what the sender is told: it is all that an operator has to go by when a
    /// webhook stops coming in.
    #[tokio::test]
    async fn a_webhook_whose_length_cannot_be_told_is_refused_and_logged_and_not_queued() {
        static LOG: Mutex<Vec<u8>> = Mutex::new(Vec::new());
        // `init`, because `set_default` is for this thread only. Tracing asks the first thread that
        // reaches a line whether it is wanted and keeps the answer, and that could be another test's.
        tracing_subscriber::fmt()
            .with_max_level(tracing::Level::DEBUG)
            .with_target(false)
            .with_ansi(false)
            .with_writer(|| LOG.make_writer())
            .init();

        let relay = Relay::start().await;
        relay.endpoint(&SigningKey::from_bytes(&[51u8; 32]), "wh_f");
        for (framing, status) in [
            ("Content-Length: abc", 400),
            ("Content-Length:", 400),
            ("Content-Length: +5", 400),
            ("Content-Length: 5\r\nContent-Length: 7", 400),
            ("Content-Length: 7\r\ncontent-length: 5", 400),
            ("Content-Length: 5, 7", 400),
            ("Content-Length: 5\r\nTransfer-Encoding: chunked", 400),
            ("Transfer-Encoding: chunked\r\nContent-Length: 5", 400),
            ("Transfer-Encoding: gzip, chunked", 501),
            ("Transfer-Encoding: gzip\r\nTransfer-Encoding: chunked", 501),
        ] {
            let rest = format!("{framing}\r\n\r\n5\r\nhello\r\n0\r\n\r\n");
            let (answer, handled) = relay.webhook("wh_f?token=t", &rest).await;
            assert!(
                answer.starts_with(&format!("HTTP/1.1 {status} ")),
                "{framing:?}: {answer}"
            );
            handled.expect("answered");

            let (_, told) = answer.split_once("\r\n\r\n").expect("a head and a body");
            let line = format!(
                "DEBUG refused a request method=POST path=/h/wh_f status={status} answer={told}\n"
            );
            let logged = std::mem::take(&mut *LOG.lock().expect("log"));
            let logged = String::from_utf8(logged).expect("text");
            assert!(logged.contains(&line), "{framing:?}: {logged}");
        }
        assert_eq!(relay.state.store.pending_count("wh_f").unwrap(), 0);
    }

    /// A chunked body has no length to run out, so when its sender goes silent only the clock is
    /// left to end it.
    #[tokio::test]
    async fn a_sender_that_goes_silent_in_a_chunked_body_is_given_up_on() {
        let relay = Relay::start().await;
        relay.endpoint(&SigningKey::from_bytes(&[52u8; 32]), "wh_g");
        let (mut sender, (stream, peer)) = relay.open().await;
        let request = b"POST /h/wh_g HTTP/1.1\r\nTransfer-Encoding: chunked\r\n\r\n5\r\nhel";
        sender.write_all(request).await.expect("send");
        let mut arrived = [0; 128];
        while stream.peek(&mut arrived).await.expect("peek") < request.len() {
            tokio::task::yield_now().await;
        }

        // Nothing is left on its way, so a paused clock goes straight to the next timeout: the one
        // for a single read, well before the minute that the whole body has.
        tokio::time::pause();
        let given_up = std::time::Duration::from_secs(20);
        tokio::time::timeout(given_up, handle(stream, peer, &relay.state))
            .await
            .expect("a silent sender must not hold its connection")
            .expect_err("the webhook never arrived whole");
        assert_eq!(relay.state.store.pending_count("wh_g").unwrap(), 0);
    }

    #[test]
    fn only_the_two_pull_routes_are_stopped_by_a_hang_up() {
        assert!(is_long_poll("GET", "/v1/pull"));
        assert!(is_long_poll("GET", "/v1/callback-pull"));
        // A sender that half-closes after its request must still have the webhook captured.
        assert!(!is_long_poll("POST", "/h/wh_abc"));
        assert!(!is_long_poll("GET", "/h/wh_abc"));
        assert!(!is_long_poll("GET", "/cb_abc"));
        assert!(!is_long_poll("POST", "/v1/endpoints"));
        assert!(!is_long_poll("GET", "/v1/callbacks"));
        assert!(!is_long_poll("POST", "/v1/pull"));
    }

    #[tokio::test]
    async fn peer_closed_reads_past_stray_bytes_and_resolves_on_the_hang_up() {
        // An in-memory pipe, not a socket: what one end wrote is readable at the other the
        // moment the write returns, so the single poll below is known to meet the stray bytes.
        // A socket's `readable()` cannot promise that — it may resolve with nothing to read,
        // and for a freshly accepted socket on macOS it usually does.
        let (mut client, mut stream) = tokio::io::duplex(64);
        client.write_all(b"\r\n").await.expect("write");
        tokio::select! {
            biased;
            () = peer_closed(&mut stream) => {
                panic!("bytes from a client that is still connected are not a hang-up")
            }
            () = std::future::ready(()) => {}
        }

        drop(client);
        tokio::time::timeout(PROMPTLY, peer_closed(&mut stream))
            .await
            .expect("a closed connection is noticed");
    }

    /// The other half of watching the socket: a connection that is merely quiet — every node's,
    /// for the whole window — is not a hang-up, and its poll is still woken and answered. Nor does
    /// it run into the limits on how long a request may take to arrive: this one has arrived.
    #[tokio::test]
    async fn a_parked_poll_whose_client_is_still_waiting_is_woken_and_answered() {
        let relay = Relay::start().await;
        let signing = SigningKey::from_bytes(&[46u8; 32]);
        relay
            .state
            .store
            .insert_endpoint(
                "wh_b",
                fingerprint(&signing).as_str(),
                "k",
                &sealing_key_b64(),
                300,
                1000,
            )
            .unwrap();

        let (mut client, _handler) = relay
            .request(&signed_head(&signing, "GET", "/v1/pull", b""))
            .await;
        relay.parked().await;
        tokio::time::pause();
        tokio::time::advance(Duration::from_secs(WINDOW_SECS / 2)).await;
        tokio::time::resume();
        // Once more round with nothing in the queue. A limit that has run out would end the poll
        // here, and could lose to the record that is queued next.
        relay.parked().await;
        let queued = routes::ingress(
            &relay.state,
            "wh_b",
            "POST",
            "",
            &std::collections::HashMap::new(),
            b"{}",
        );
        assert_eq!(queued.status, 202, "{}", queued.body);

        let (status, body) = tokio::time::timeout(PROMPTLY, read_response(&mut client))
            .await
            .expect("a node still waiting on its poll is answered as soon as a record arrives");
        assert_eq!(status, 200, "{body}");
        let v: serde_json::Value = serde_json::from_str(&body).unwrap();
        assert_eq!(v["records"].as_array().unwrap().len(), 1, "{body}");
    }

    fn out_of_descriptors() -> std::io::Error {
        std::io::Error::other("too many open files")
    }

    #[tokio::test]
    async fn a_failed_accept_costs_a_pause_and_the_next_connection_is_served() {
        let (calls, served) = (Cell::new(0), Cell::new(0));
        let stop = Notify::new();
        let began = Instant::now();

        let serving = accept_until(
            stop.notified(),
            async || {
                calls.set(calls.get() + 1);
                match calls.get() {
                    1 | 2 => Err(out_of_descriptors()),
                    3 => Ok(()),
                    _ => std::future::pending().await,
                }
            },
            |()| {
                served.set(served.get() + 1);
                stop.notify_one();
            },
        );
        tokio::time::timeout(PROMPTLY, serving)
            .await
            .expect("the loop never stopped");

        assert_eq!(
            served.get(),
            1,
            "two failures must not cost the next client"
        );
        assert!(
            began.elapsed() >= 2 * ACCEPT_ERROR_BACKOFF,
            "each failure is followed by a pause"
        );
    }

    /// `notify_waiters` plays the signal: like tokio's, it reaches whoever is subscribed at that
    /// moment and nobody who subscribes afterwards.
    #[tokio::test]
    async fn a_sigterm_that_lands_in_the_pause_still_stops_the_loop() {
        let calls = Cell::new(0);
        let sigterm = Notify::new();

        let serving = accept_until(
            sigterm.notified(),
            async || {
                calls.set(calls.get() + 1);
                match calls.get() {
                    1 => Err(out_of_descriptors()),
                    // Not another failure: `timeout` cannot end a loop that never waits, so with
                    // the pause gone this test would hang instead of failing.
                    _ => std::future::pending().await,
                }
            },
            |()| {},
        );
        // Polled second, so it runs once the loop has first come to a wait.
        let signal = async {
            assert_eq!(calls.get(), 1, "the loop is in the pause after a failure");
            sigterm.notify_waiters();
        };
        tokio::time::timeout(PROMPTLY, async { tokio::join!(biased; serving, signal) })
            .await
            .expect("the SIGTERM was lost");

        assert_eq!(calls.get(), 1, "the loop stops when that pause is over");
    }
}
