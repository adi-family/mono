//! The router client: holds the outbound WebSocket for one `(node, provider)` pair, reconnecting
//! with backoff, pinging it so a path that died without a word is noticed, acking and
//! deduplicating `event` frames, and handing each decoded
//! [`ChannelMessage`](crate::message::ChannelMessage) off to the bus and to
//! [`dispatch`](crate::dispatch).
//!
//! **One socket per provider**, per the spec: a node talking to both Telegram and Slack holds two
//! [`RouterClient`]s, so losing one never touches the other.
//!
//! **Open item on the wire detail.** §1's route table spells the node's upgrade call
//! `POST /subscribe`; RFC 6455 §4.1 requires the opening handshake's method to be `GET` ("the
//! method of the request MUST be GET"), which is what every real client (and this one) sends —
//! the table's "POST" most likely means "an action this node takes," read loosely, the way the
//! other rows in it do. Reconcile with whatever `apps/channel-router` actually expects on the
//! method line before this talks to the real router; this crate's own tests (and the fake router
//! they run against) only exercise `GET`.

use std::collections::VecDeque;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, SystemTime};

use adi_agents::Agents;
use adi_events::Events;
use tokio::io::{AsyncRead, AsyncWrite};
use tokio::net::TcpStream;
use tokio::sync::watch;
use tokio::time::{Instant, MissedTickBehavior};
use tracing::{debug, info, warn};

use crate::connection::Connections;
use crate::error::{Error, Result};
use crate::protocol::{NodeFrame, RouterFrame};
use crate::tls;
use crate::ws;

/// What the socket this client reads and writes needs to be: a plain [`TcpStream`] for `ws://`
/// (`wrangler dev`, and the fake router the tests below dial), `tls::connect`'s `TlsStream`
/// wrapping one for `wss://`, or the in-memory pipe the heartbeat tests hand to `serve` — one
/// boxed trait object so `handshake` picks between them once, up front, rather than duplicating
/// the read/dispatch loop per transport (the same shape `adi-hive`'s `proxy::ClientStream` uses
/// for its own plain-vs-TLS front door).
trait Stream: AsyncRead + AsyncWrite + Unpin + Send {}
impl<T: AsyncRead + AsyncWrite + Unpin + Send> Stream for T {}

/// How many delivered event ids are remembered for dedup across a reconnect (§2: "a node that
/// disconnects mid-delivery gets the same event again on reconnect"). Comfortably past the
/// router's own offline queue cap so a redelivered burst can't push a live id out before it's
/// used.
const DEDUP_CAPACITY: usize = 512;

/// The backoff schedule: 1s, 2s, 4s, … capped at 60s (§2).
const BACKOFF_START: Duration = Duration::from_secs(1);
const BACKOFF_CAP: Duration = Duration::from_secs(60);

/// The backoff starts over after a connection that was up this long. A shorter one counts as a
/// failed dial: a router that takes the upgrade and then hangs up would otherwise be redialled
/// every second.
const HEALTHY_UPTIME: Duration = Duration::from_secs(60);

/// Getting a socket up — DNS, TCP, TLS and the WebSocket upgrade together — has this long. Nothing
/// else ends the wait for a TLS or upgrade answer that never comes, so a peer that accepts the
/// connection and then goes quiet would hold the client in that one attempt for good.
const CONNECT_TIMEOUT: Duration = Duration::from_secs(20);

/// How much of [`CONNECT_TIMEOUT`] any one of the router's addresses may use. Left to the OS, an
/// address that swallows the SYN is waited on for longer than the whole handshake has (75 s on
/// macOS), and a host whose IPv6 goes nowhere would never be tried over IPv4.
const ADDRESS_TIMEOUT: Duration = Duration::from_secs(5);

/// How often an open socket is probed with a control ping. The router sends nothing on an idle
/// socket and every other write here answers a frame, so without the probe a path that dies with
/// no FIN reaching this side (sleep/wake, NAT expiry, a router restart) raises neither a read
/// error nor a write error: the read simply never returns.
const HEARTBEAT_INTERVAL: Duration = Duration::from_secs(30);

/// How long to wait for a frame of any kind before giving the socket up. Checked on heartbeat
/// ticks, so the drop lands on the first one past it, with at least two pings gone unanswered.
const LIVENESS_TIMEOUT: Duration = Duration::from_secs(75);

/// A ping is six bytes, so one that can't be written in this long is a send buffer nothing is
/// draining.
const PING_WRITE_TIMEOUT: Duration = Duration::from_secs(10);

/// The last [`DEDUP_CAPACITY`] delivered event ids, so a redelivery (§2) is recognized rather than
/// dispatched twice. [`RouterClient::run`] keeps one across all its connections: an event whose ack
/// was lost with its socket is sent again on the next one. A type of its own so it's unit-testable
/// with no socket involved.
#[derive(Debug, Default)]
struct DedupCache {
    order: VecDeque<String>,
    seen: std::collections::HashSet<String>,
}

impl DedupCache {
    /// Record `id`, returning whether this is the first time it's been seen.
    fn mark(&mut self, id: &str) -> bool {
        if !self.seen.insert(id.to_string()) {
            return false;
        }
        self.order.push_back(id.to_string());
        if self.order.len() > DEDUP_CAPACITY
            && let Some(oldest) = self.order.pop_front()
        {
            self.seen.remove(&oldest);
        }
        true
    }
}

/// `ws://host:port` (or `http://`/`https://`, read the same way) split into what [`TcpStream`]
/// needs. A URL without a port gets its scheme's default — the deployed router is plain
/// `https://hooks.withadi.dev`, and only `wrangler dev` ever had one spelled out.
pub(crate) fn parse_ws_url(url: &str) -> Result<(String, u16)> {
    let (scheme, without_scheme) = url.split_once("://").unwrap_or(("", url));
    let host_port = without_scheme.split('/').next().unwrap_or(without_scheme);
    let Some((host, port)) = host_port.rsplit_once(':') else {
        let port = match scheme {
            "https" | "wss" => 443,
            "http" | "ws" => 80,
            _ => {
                return Err(Error::Protocol(format!(
                    "{url} has no port and no scheme to default one from"
                )));
            }
        };
        return Ok((host_port.to_string(), port));
    };
    let port = port
        .parse()
        .map_err(|_| Error::Protocol(format!("{url} has an invalid port")))?;
    Ok((host.to_string(), port))
}

/// Everything one [`RouterClient`] needs, gathered so `adi-channelsd` builds one per `(node, provider)`
/// it has a live token for.
#[derive(Debug, Clone)]
pub struct RouterClient {
    /// `ws://host:port` (or `http`/`https`, read the same) — the router's base address.
    pub router_url: String,
    pub provider: String,
    /// This node's bearer for `/subscribe`, minted by `RouterApi::register`.
    pub node_token: String,
    pub connections: Connections,
    pub agents: Agents,
    pub events: Events,
    /// Set `true` for as long as the socket is actually open, `false` the instant it drops or
    /// before the first connect — the channels daemon exposes this through its status API for
    /// the panel's router-connection pill.
    pub connected: Arc<AtomicBool>,
}

impl RouterClient {
    /// Run the connect/read/reconnect loop until `shutdown` fires. Never returns before that —
    /// call it inside `tokio::spawn`.
    pub async fn run(self, mut shutdown: watch::Receiver<bool>) {
        let mut backoff = BACKOFF_START;
        let mut dedup = DedupCache::default();
        loop {
            let mut up_since = None;
            let outcome = self
                .connect_and_serve(&mut dedup, &mut shutdown, &mut up_since)
                .await;
            // Every path out of `connect_and_serve` means the socket is no longer up, whether it
            // ever got there or not — set unconditionally rather than only on the error arms.
            self.connected.store(false, Ordering::Relaxed);
            backoff = next_backoff(backoff, up_since.map(UpSince::elapsed));
            match outcome {
                Ok(true) => break, // told to shut down
                Ok(false) => {
                    info!(provider = %self.provider, ?backoff, "router connection closed");
                }
                Err(e) => {
                    warn!(provider = %self.provider, error = %e, ?backoff, "router connection failed");
                }
            }
            tokio::select! {
                () = tokio::time::sleep(backoff) => {}
                _ = shutdown.changed() => break,
            }
            if *shutdown.borrow() {
                break;
            }
            backoff = (backoff * 2).min(BACKOFF_CAP);
        }
    }

    /// One connection's worth of life: [`Self::handshake`], then [`Self::serve`] the socket.
    /// `Ok(true)` means shutdown was the reason it ended; `Ok(false)` means the peer side ended it.
    /// `up_since` is set once the socket is up.
    async fn connect_and_serve(
        &self,
        dedup: &mut DedupCache,
        shutdown: &mut watch::Receiver<bool>,
        up_since: &mut Option<UpSince>,
    ) -> Result<bool> {
        let (host, port) = parse_ws_url(&self.router_url)?;
        let (stream, leftover) = tokio::time::timeout(CONNECT_TIMEOUT, self.handshake(&host, port))
            .await
            .map_err(|_| {
                Error::Protocol(format!(
                    "connecting to {host}:{port} timed out after {}s",
                    CONNECT_TIMEOUT.as_secs()
                ))
            })??;
        *up_since = Some(UpSince::now());
        self.connected.store(true, Ordering::Relaxed);
        info!(provider = %self.provider, %host, port, "subscribed to the router");
        self.serve(stream, leftover, dedup, shutdown).await
    }

    /// Dial the router and upgrade the socket. Returns it with whatever was read past the upgrade
    /// response, which is where the frames start.
    async fn handshake(&self, host: &str, port: u16) -> Result<(Box<dyn Stream>, Vec<u8>)> {
        let dial = async {
            let addresses = tokio::net::lookup_host((host, port)).await?;
            first_to_connect(addresses.map(TcpStream::connect)).await
        };
        let tcp = dial.await.map_err(|e: std::io::Error| {
            Error::Protocol(format!("couldn't reach {host}:{port}: {e}"))
        })?;
        let mut stream: Box<dyn Stream> = if tls::wants_tls(&self.router_url) {
            Box::new(tls::connect(tcp, host).await?)
        } else {
            Box::new(tcp)
        };
        let leftover = ws::connect(&mut stream, host, "/subscribe", &self.node_token).await?;
        Ok((stream, leftover))
    }

    /// Read frames off an open socket until the peer closes it, it errors or goes silent, or
    /// shutdown fires — the same `Ok` values as [`Self::connect_and_serve`].
    ///
    /// The router sends no heartbeat of its own, so the only proof of life on an idle socket is
    /// its runtime answering the control pings sent from here. That is why silence ends the
    /// connection only once a pong has been seen on it: a peer that never answers a ping would
    /// otherwise be dropped and redialled every [`LIVENESS_TIMEOUT`], for good. Until that first
    /// pong a dead path still ends, but only when TCP gives up on the unacknowledged pings, many
    /// minutes later.
    async fn serve(
        &self,
        mut stream: Box<dyn Stream>,
        leftover: Vec<u8>,
        dedup: &mut DedupCache,
        shutdown: &mut watch::Receiver<bool>,
    ) -> Result<bool> {
        let mut reader = ws::Reader::new(leftover);
        let mut pong_seen = false;
        // The first probe goes out now, not a period from now and not behind the backlog a router
        // flushes on subscribe: until it is answered, nothing here can tell that the path died.
        write_ping(&mut stream).await?;
        let mut heartbeat =
            tokio::time::interval_at(Instant::now() + HEARTBEAT_INTERVAL, HEARTBEAT_INTERVAL);
        heartbeat.set_missed_tick_behavior(MissedTickBehavior::Delay);

        loop {
            // Per wait rather than since the last frame: that one was handled inline, and while
            // its dispatch ran the router was not being listened to.
            let waiting_since = Instant::now();
            let next = loop {
                tokio::select! {
                    // Frames before the tick: one that is already in has to be read before the
                    // router can be ruled silent.
                    biased;
                    _ = shutdown.changed() => {
                        let _ = ws::write_close(&mut stream).await;
                        return Ok(true);
                    }
                    frame = reader.next(&mut stream) => break frame,
                    _ = heartbeat.tick() => {
                        let silence = waiting_since.elapsed();
                        if pong_seen && silence >= LIVENESS_TIMEOUT {
                            return Err(Error::Protocol(format!(
                                "the router has gone silent: no frame in {}s",
                                silence.as_secs()
                            )));
                        }
                        write_ping(&mut stream).await?;
                    }
                }
            };
            if *shutdown.borrow() {
                let _ = ws::write_close(&mut stream).await;
                return Ok(true);
            }
            let Some(frame) = next? else {
                return Ok(false); // peer closed the TCP connection
            };
            let ws::Frame::Text(text) = frame else {
                match frame {
                    ws::Frame::Close => return Ok(false),
                    // A transport-level WS ping (distinct from the §2 *application* `{"type":
                    // "ping"}` frame RouterFrame::Ping answers) — RFC 6455 §5.5.2 wants a pong
                    // back with the same payload, which is also what keeps an edge proxy's own
                    // idle timeout from closing the socket out from under the frames above it.
                    ws::Frame::Ping(payload) => {
                        if let Err(e) = ws::write_pong(&mut stream, &payload).await {
                            warn!(provider = %self.provider, error = %e, "couldn't answer a transport-level ping");
                        }
                    }
                    ws::Frame::Pong => pong_seen = true,
                    ws::Frame::Text(_) => unreachable!("matched above"),
                }
                continue;
            };
            let parsed: RouterFrame = match serde_json::from_str(&text) {
                Ok(frame) => frame,
                Err(e) => {
                    warn!(provider = %self.provider, error = %e, frame = %text, "unreadable frame from the router");
                    continue;
                }
            };
            self.handle_frame(parsed, &mut stream, dedup).await;
        }
    }

    async fn handle_frame(
        &self,
        frame: RouterFrame,
        stream: &mut Box<dyn Stream>,
        dedup: &mut DedupCache,
    ) {
        match frame {
            RouterFrame::Ping => {
                if let Err(e) = write_frame(stream, &NodeFrame::Pong).await {
                    warn!(provider = %self.provider, error = %e, "couldn't answer a ping");
                }
            }
            RouterFrame::Linked {
                connection,
                routing_key,
                ..
            } => {
                // No sender rides on this frame (see the dispatch module's note on the same gap);
                // the owner is claimed from whoever messages first.
                if let Err(e) = self.connections.mark_linked(&connection, &routing_key, "") {
                    warn!(provider = %self.provider, %connection, error = %e, "couldn't record a link");
                }
            }
            RouterFrame::Event { id, message } => {
                // Ack unconditionally — a repeat the router redelivered is exactly what dedup is
                // for, and acking it is what lets the router's queue drop it either way.
                if let Err(e) = write_frame(stream, &NodeFrame::Ack { id: id.clone() }).await {
                    warn!(provider = %self.provider, error = %e, "couldn't ack an event");
                }
                if !dedup.mark(&id) {
                    debug!(provider = %self.provider, %id, "duplicate delivery, already handled");
                    return;
                }

                if let Err(e) = self.events.emit_event(message.as_ref()) {
                    warn!(provider = %self.provider, error = %e, "couldn't publish adi.channels.message");
                }

                let connections = self.connections.clone();
                let agents = self.agents.clone();
                let provider = self.provider.clone();
                let router_url = self.router_url.clone();
                let node_token = self.node_token.clone();
                let result = tokio::task::spawn_blocking(move || {
                    crate::dispatch::handle(
                        &connections,
                        &agents,
                        &router_url,
                        &node_token,
                        &message,
                    )
                })
                .await;
                match result {
                    Ok(Ok(())) => {}
                    Ok(Err(e)) => {
                        warn!(%provider, error = %e, "dispatching a channel message failed")
                    }
                    Err(e) => warn!(%provider, error = %e, "dispatch task panicked"),
                }
            }
        }
    }
}

async fn write_frame(stream: &mut Box<dyn Stream>, frame: &NodeFrame) -> Result<()> {
    let text = serde_json::to_string(frame).unwrap_or_default();
    ws::write_text(stream, &text).await
}

async fn write_ping(stream: &mut Box<dyn Stream>) -> Result<()> {
    tokio::time::timeout(PING_WRITE_TIMEOUT, ws::write_ping(stream))
        .await
        .map_err(|_| {
            Error::Protocol(format!(
                "a ping to the router couldn't be written within {}s",
                PING_WRITE_TIMEOUT.as_secs()
            ))
        })?
}

/// How long to wait before the next dial, given how far the backoff has grown and how long the last
/// connection was up, `None` when the router was never reached. How it ended is no measure: sleep
/// and network changes break connections that were fine.
fn next_backoff(current: Duration, up_for: Option<Duration>) -> Duration {
    if up_for.is_some_and(|up_for| up_for >= HEALTHY_UPTIME) {
        BACKOFF_START
    } else {
        current
    }
}

/// When a connection came up, by two clocks. The monotonic one stands still while the machine
/// sleeps (macOS, Linux), and a laptop can sleep through nearly all of a connection's life. The
/// wall clock counts that time, but it can be set back.
#[derive(Debug, Clone, Copy)]
struct UpSince {
    monotonic: Instant,
    wall: SystemTime,
}

impl UpSince {
    fn now() -> Self {
        Self {
            monotonic: Instant::now(),
            wall: SystemTime::now(),
        }
    }

    fn elapsed(self) -> Duration {
        let wall = self.wall.elapsed().unwrap_or_default();
        self.monotonic.elapsed().max(wall)
    }
}

/// The walk [`TcpStream::connect`] makes over a name's addresses — in turn, keeping the last
/// error — with [`ADDRESS_TIMEOUT`] on each.
async fn first_to_connect<T>(
    attempts: impl Iterator<Item = impl Future<Output = std::io::Result<T>>>,
) -> std::io::Result<T> {
    let mut failure = std::io::Error::other("the name has no addresses");
    for attempt in attempts {
        match tokio::time::timeout(ADDRESS_TIMEOUT, attempt).await {
            Ok(Ok(connected)) => return Ok(connected),
            Ok(Err(e)) => failure = e,
            Err(elapsed) => failure = elapsed.into(),
        }
    }
    Err(failure)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::connection::{Connections, Target};
    use crate::message::{ChannelMessage, Sender, VERSION};
    use adi_events::Event;
    use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _, DuplexStream};
    use tokio::net::TcpListener;
    use tokio::task::JoinHandle;

    #[test]
    fn parse_ws_url_splits_host_and_port_regardless_of_scheme() {
        assert_eq!(
            parse_ws_url("ws://127.0.0.1:8787").unwrap(),
            ("127.0.0.1".to_string(), 8787)
        );
        assert_eq!(
            parse_ws_url("http://localhost:8787/subscribe").unwrap(),
            ("localhost".to_string(), 8787)
        );
    }

    #[test]
    fn parse_ws_url_defaults_the_port_from_the_scheme() {
        assert_eq!(
            parse_ws_url("https://hooks.withadi.dev").unwrap(),
            ("hooks.withadi.dev".to_string(), 443)
        );
        assert_eq!(
            parse_ws_url("wss://hooks.withadi.dev/subscribe").unwrap(),
            ("hooks.withadi.dev".to_string(), 443)
        );
        assert_eq!(
            parse_ws_url("ws://127.0.0.1").unwrap(),
            ("127.0.0.1".to_string(), 80)
        );
    }

    #[test]
    fn parse_ws_url_rejects_a_url_with_neither_port_nor_scheme() {
        assert!(parse_ws_url("127.0.0.1").is_err());
    }

    #[test]
    fn dedup_cache_recognizes_a_redelivered_id_but_not_a_fresh_one() {
        let mut dedup = DedupCache::default();
        assert!(dedup.mark("evt_1"), "first sighting");
        assert!(!dedup.mark("evt_1"), "redelivered — already handled");
        assert!(dedup.mark("evt_2"), "a different id is still fresh");
    }

    #[test]
    fn dedup_cache_evicts_the_oldest_past_capacity() {
        let mut dedup = DedupCache::default();
        for n in 0..=DEDUP_CAPACITY {
            assert!(dedup.mark(&format!("evt_{n}")));
        }
        // `evt_0` fell off the front, so it reads as fresh again.
        assert!(dedup.mark("evt_0"));
        // Whatever's still inside the window does not.
        assert!(!dedup.mark(&format!("evt_{DEDUP_CAPACITY}")));
    }

    fn scratch(tag: &str) -> adi_config::Config {
        let root = std::env::temp_dir().join(format!(
            "adi-channels-client-{tag}-{}-{:?}",
            std::process::id(),
            std::thread::current().id(),
        ));
        let _ = std::fs::remove_dir_all(&root);
        adi_config::Config::with_root(root)
    }

    /// Accept one client and read its upgrade request, handing back the key it wants answered.
    async fn accept_upgrade_request(listener: &TcpListener) -> (TcpStream, String) {
        let (mut sock, _) = listener.accept().await.unwrap();
        let mut buf = vec![0u8; 4096];
        let n = sock.read(&mut buf).await.unwrap();
        let head = String::from_utf8_lossy(&buf[..n]).to_string();
        let key = head
            .lines()
            .find_map(|l| {
                l.to_ascii_lowercase()
                    .starts_with("sec-websocket-key:")
                    .then(|| l.split_once(':').unwrap().1.trim().to_string())
            })
            .expect("client sent a key");
        (sock, key)
    }

    async fn grant_upgrade(sock: &mut TcpStream, key: &str) {
        let response = format!(
            "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: {}\r\n\r\n",
            ws::accept_key(key)
        );
        sock.write_all(response.as_bytes()).await.unwrap();
    }

    /// The whole server half of the handshake, by hand.
    async fn accept_subscription(listener: &TcpListener) -> TcpStream {
        let (mut sock, key) = accept_upgrade_request(listener).await;
        grant_upgrade(&mut sock, &key).await;
        sock
    }

    /// Send `messages` down an open subscription, then a `ping`, and return the client's answers up
    /// to the `pong`. The client is done with one frame before it reads the next, so by then it has
    /// handled every message.
    async fn deliver(sock: &mut TcpStream, messages: &[ChannelMessage]) -> Vec<NodeFrame> {
        for message in messages {
            let event = serde_json::to_string(&RouterFrame::Event {
                id: message.id.clone(),
                message: Box::new(message.clone()),
            })
            .unwrap();
            ws::write_text(sock, &event).await.unwrap();
        }
        // `ws::write_text` always masks (it's written for the client role) — a real router
        // would send these unmasked instead, which `ws::Reader` accepts just as happily (see
        // `an_unmasked_server_frame_still_reads` in ws.rs); reused here only for convenience.
        let ping = serde_json::to_string(&RouterFrame::Ping).unwrap();
        ws::write_text(sock, &ping).await.unwrap();

        let mut reader = ws::Reader::new(Vec::new());
        let mut answers = Vec::new();
        while answers.last() != Some(&NodeFrame::Pong) {
            match reader.next(sock).await.unwrap() {
                Some(ws::Frame::Text(text)) => {
                    answers.push(serde_json::from_str(&text).unwrap());
                }
                // The client's own heartbeat, which lands anywhere among the answers.
                Some(ws::Frame::Ping(_)) => {}
                other => panic!("expected an answer, got {other:?}"),
            }
        }
        answers
    }

    /// An in-process fake router (per this task's own instructions: never the real
    /// `apps/channel-router`). Accepts one subscription, sends one `event` frame and one `ping`,
    /// and hands back the client's answers to the two so the test can assert on them.
    ///
    /// Returns the URL and the still-running server task **unawaited** — its first step is
    /// `accept().await`, which only resolves once some client actually dials in, so awaiting it
    /// here (before that client exists) would deadlock the whole test.
    async fn spawn_fake_router(message: ChannelMessage) -> (String, JoinHandle<Vec<NodeFrame>>) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let mut sock = accept_subscription(&listener).await;
            deliver(&mut sock, &[message]).await
        });
        (format!("ws://{addr}"), server)
    }

    fn message_for(connection: &str) -> ChannelMessage {
        ChannelMessage {
            v: VERSION,
            id: "evt_1".into(),
            provider: "telegram".into(),
            connection: connection.to_string(),
            thread: "chat-1".into(),
            sender: Sender {
                id: "u1".into(),
                name: "Igor".into(),
            },
            text: "hello".into(),
            attachments: Vec::new(),
            reply_to: None,
            raw_kind: "message".into(),
            received_at: 1,
        }
    }

    /// The whole receive path end to end against an in-process fake router: the client completes
    /// the handshake, acks the `event` frame it's handed, answers the `ping` with a `pong`, and
    /// does not crash even though the connection's target agent doesn't exist (dispatch's own
    /// unit tests already cover what happens for a real one).
    #[tokio::test]
    async fn the_client_acks_events_and_answers_pings_from_a_fake_router() {
        let cfg = scratch("roundtrip");
        let connections = Connections::with_config(cfg.clone());
        let created = connections
            .create(
                "telegram",
                Target::Agent {
                    agent: "ghost".into(),
                },
            )
            .unwrap();

        let message = message_for(&created.id);
        let (router_url, server) = spawn_fake_router(message.clone()).await;
        let events = Events::with_config(cfg.clone());

        let connected = Arc::new(AtomicBool::new(false));
        let client = RouterClient {
            router_url,
            provider: "telegram".into(),
            node_token: "tok_1".into(),
            connections,
            agents: Agents::with_config(cfg),
            events: events.clone(),
            connected: connected.clone(),
        };
        let (shutdown_tx, shutdown_rx) = watch::channel(false);
        let handle = tokio::spawn(client.run(shutdown_rx));
        // The fake router's own task ends once it's read the ack and the pong back.
        let answers = tokio::time::timeout(Duration::from_secs(5), server)
            .await
            .expect("the fake router timed out waiting for the client's frames")
            .unwrap();
        assert!(
            connected.load(Ordering::Relaxed),
            "the flag flips true the moment the handshake completes"
        );
        let _ = shutdown_tx.send(true);
        let _ = tokio::time::timeout(Duration::from_secs(2), handle).await;
        assert!(
            !connected.load(Ordering::Relaxed),
            "and false again once the client has shut down"
        );

        let caught_up = events
            .catch_up("test", 10)
            .expect("published channel message");
        assert_eq!(caught_up.len(), 1);
        assert_eq!(caught_up[0].record.name, ChannelMessage::NAME);
        assert_eq!(
            serde_json::from_str::<ChannelMessage>(&caught_up[0].record.payload).unwrap(),
            message,
        );

        assert_eq!(
            answers,
            [NodeFrame::Ack { id: "evt_1".into() }, NodeFrame::Pong]
        );
    }

    fn client_on(cfg: &adi_config::Config, router_url: &str) -> RouterClient {
        RouterClient {
            router_url: router_url.to_string(),
            provider: "telegram".into(),
            node_token: "tok_1".into(),
            connections: Connections::with_config(cfg.clone()),
            agents: Agents::with_config(cfg.clone()),
            events: Events::with_config(cfg.clone()),
            connected: Arc::new(AtomicBool::new(false)),
        }
    }

    /// The router keeps an event until it has read the ack, and sends what it has kept on every
    /// subscribe, so an ack lost with its socket brings the event back on the next one. There it
    /// has to be acked, or it would keep coming, but not handled again. The router played here
    /// reads the answers on the first socket, to be sure the event was handled before the
    /// reconnect, and then acts as if no ack had come.
    #[tokio::test]
    async fn an_event_redelivered_after_a_reconnect_is_handled_once() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let cfg = scratch("redelivery");
        let client = client_on(&cfg, &format!("ws://{}", listener.local_addr().unwrap()));
        let events = client.events.clone();
        let (_keep_running, shutdown) = watch::channel(false);
        tokio::spawn(client.run(shutdown));

        // This node holds no such connection, so dispatch stops short of starting an agent.
        let unacked = message_for("elsewhere");
        let fresh = ChannelMessage {
            id: "evt_2".into(),
            ..unacked.clone()
        };
        let router = async {
            let mut lost = accept_subscription(&listener).await;
            deliver(&mut lost, std::slice::from_ref(&unacked)).await;
            drop(lost);
            let mut sock = accept_subscription(&listener).await;
            deliver(&mut sock, &[unacked, fresh]).await
        };
        let answers = tokio::time::timeout(Duration::from_secs(30), router)
            .await
            .expect("the client stopped answering");

        let published: Vec<String> = events
            .catch_up("test", 10)
            .unwrap()
            .iter()
            .map(|event| {
                let message: ChannelMessage = serde_json::from_str(&event.record.payload).unwrap();
                message.id
            })
            .collect();
        let _ = std::fs::remove_dir_all(cfg.root());
        assert_eq!(published, ["evt_1", "evt_2"]);
        assert_eq!(
            answers,
            [
                NodeFrame::Ack { id: "evt_1".into() },
                NodeFrame::Ack { id: "evt_2".into() },
                NodeFrame::Pong,
            ]
        );
    }

    /// Long past every deadline in this module, so a wait that reaches it is one nothing ends.
    /// Costs nothing on a paused clock.
    const FOR_GOOD: Duration = Duration::from_secs(3600);

    /// A client the tests below never hand an `event`, so its stores are never written.
    fn idle_client(router_url: &str) -> RouterClient {
        client_on(&scratch("idle"), router_url)
    }

    /// The failure the heartbeat exists for, from the outside: the path dies without a FIN, so the
    /// socket stays open and nothing arrives on it again. The client has to stop claiming to be
    /// connected and subscribe afresh, by itself.
    #[tokio::test]
    async fn a_connection_gone_silent_is_replaced() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let client = idle_client(&format!("ws://{}", listener.local_addr().unwrap()));
        let connected = client.connected.clone();
        let (_keep_running, shutdown) = watch::channel(false);
        tokio::spawn(client.run(shutdown));

        let mut sock = accept_subscription(&listener).await;
        let mut reader = ws::Reader::new(Vec::new());
        let first = tokio::time::timeout(Duration::from_secs(5), reader.next(&mut sock))
            .await
            .expect("the client never probed the router");
        assert_eq!(first.unwrap(), Some(ws::Frame::Ping(Vec::new())));
        ws::write_pong(&mut sock, &[]).await.unwrap();
        // Answered in order, so the answer to this says the pong ahead of it has been read.
        ws::write_text(&mut sock, r#"{"type":"ping"}"#)
            .await
            .unwrap();
        let answer = reader.next(&mut sock).await.unwrap();
        assert_eq!(answer, Some(ws::Frame::Text(r#"{"type":"pong"}"#.into())));
        assert!(connected.load(Ordering::Relaxed));

        // Paused only while no real I/O is awaited: a paused clock runs ahead of a real socket.
        // The step is shorter than the backoff, so the redial is still to come on resuming.
        tokio::time::pause();
        tokio::time::timeout(FOR_GOOD, async {
            while connected.load(Ordering::Relaxed) {
                tokio::time::sleep(BACKOFF_START / 10).await;
            }
        })
        .await
        .expect("still claims to be connected");
        tokio::time::resume();

        tokio::time::timeout(Duration::from_secs(5), accept_subscription(&listener))
            .await
            .expect("the client never subscribed again");
    }

    /// Do real I/O with the clock paused, giving up after `limit` of real time. A paused clock runs
    /// ahead only when every task is idle, so this one stays busy.
    async fn real_io<T>(limit: Duration, io: impl Future<Output = T>) -> Option<T> {
        let started = std::time::Instant::now();
        let busy = async {
            while started.elapsed() < limit {
                tokio::task::yield_now().await;
            }
        };
        tokio::select! {
            biased;
            done = io => Some(done),
            () = busy => None,
        }
    }

    /// How long the client waits before a dial of its reaches `listener`, and that dial's socket
    /// and key. The paused clock moves on a second at a time until it is there.
    async fn next_dial(listener: &TcpListener) -> (Duration, TcpStream, String) {
        let started = Instant::now();
        while started.elapsed() < 2 * BACKOFF_CAP {
            let dial = real_io(Duration::from_millis(50), accept_upgrade_request(listener));
            if let Some((sock, key)) = dial.await {
                return (started.elapsed(), sock, key);
            }
            tokio::time::advance(Duration::from_secs(1)).await;
        }
        panic!("the client has stopped dialling");
    }

    /// Sleep and network changes break connections that were fine, and a router can hang up on
    /// every client it has just let in, so the way a connection ended does not count.
    ///
    /// The waits are bounded, not exact: on a machine short of free ports a dial can fail before it
    /// gets to the listener, and the one that does get there comes later.
    #[tokio::test(start_paused = true)]
    async fn only_a_connection_that_lasted_starts_the_backoff_over() {
        const BRIEF: Duration = Duration::from_secs(5);
        const REFUSAL: &[u8] = b"HTTP/1.1 503 Service Unavailable\r\n\r\n";
        const CLOSE_FRAME: &[u8] = &[0x88, 0];
        /// Opcode 3 is one RFC 6455 reserves.
        const BROKEN_FRAME: &[u8] = &[0x83, 0];

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let client = idle_client(&format!("ws://{}", listener.local_addr().unwrap()));
        let (_keep_running, shutdown) = watch::channel(false);
        tokio::spawn(client.run(shutdown));

        let (_, mut sock, mut key) = next_dial(&listener).await;
        // `grown` is the wait, in seconds, that comes next unless the backoff starts over.
        for (up_for, last_bytes, grown) in [
            (None, REFUSAL, 1),
            (Some(BRIEF), BROKEN_FRAME, 2),
            (None, REFUSAL, 4),
            (Some(HEALTHY_UPTIME), BROKEN_FRAME, 8),
            (None, REFUSAL, 2),
            (Some(BRIEF), CLOSE_FRAME, 4),
            (Some(HEALTHY_UPTIME), CLOSE_FRAME, 8),
        ] {
            let ended = async {
                if let Some(up_for) = up_for {
                    grant_upgrade(&mut sock, &key).await;
                    // Waits for an answer, and the client only gives one once it is up.
                    deliver(&mut sock, &[]).await;
                    tokio::time::advance(up_for).await;
                }
                sock.write_all(last_bytes).await?;
                // The client drops the socket and starts its wait in one step, so once the stream
                // has ended the wait has begun.
                sock.read_to_end(&mut Vec::new()).await
            };
            let ended = real_io(Duration::from_secs(10), ended).await;
            ended.expect("the socket is still open").unwrap();

            let waited;
            (waited, sock, key) = next_dial(&listener).await;
            let started_over = waited < Duration::from_secs(grown);
            assert_eq!(
                started_over,
                up_for == Some(HEALTHY_UPTIME),
                "up for {up_for:?} with the backoff at {grown}s, redialled after {waited:?}"
            );
        }
    }

    #[test]
    fn a_dial_that_failed_or_did_not_last_keeps_the_backoff() {
        let grown = Duration::from_secs(16);
        assert_eq!(next_backoff(grown, None), grown);
        assert_eq!(next_backoff(grown, Some(Duration::from_secs(5))), grown);
        let hours = Duration::from_secs(2 * 60 * 60);
        assert_eq!(next_backoff(grown, Some(hours)), BACKOFF_START);
    }

    #[tokio::test(start_paused = true)]
    async fn neither_sleep_nor_a_clock_set_back_shortens_the_time_up() {
        let hour = Duration::from_secs(60 * 60);
        let now = UpSince::now();
        let slept_through = UpSince {
            wall: now.wall - hour,
            ..now
        };
        assert!(slept_through.elapsed() >= hour);

        let set_back = UpSince {
            wall: now.wall + hour,
            ..now
        };
        tokio::time::advance(hour).await;
        assert!(set_back.elapsed() >= hour);
    }

    /// Run the frame loop over an in-memory socket for at most `limit` on the paused clock: how
    /// it ended (`None` if it was still serving), and how long it ran.
    async fn serve_over(socket: DuplexStream, limit: Duration) -> (Option<Result<bool>>, Duration) {
        let client = idle_client("ws://router.invalid");
        let mut dedup = DedupCache::default();
        let (_keep_running, mut shutdown) = watch::channel(false);
        let started = Instant::now();
        let serving = client.serve(Box::new(socket), Vec::new(), &mut dedup, &mut shutdown);
        let outcome = tokio::time::timeout(limit, serving).await.ok();
        (outcome, started.elapsed())
    }

    /// The router's end of that socket: answers the first `count` pings and says nothing else.
    /// Returns how many it was sent, once the client has let go of the socket.
    async fn pong_the_first(count: u32, mut socket: DuplexStream) -> u32 {
        let mut reader = ws::Reader::new(Vec::new());
        let mut pings = 0;
        while let Ok(Some(frame)) = reader.next(&mut socket).await {
            if let ws::Frame::Ping(payload) = frame {
                pings += 1;
                if pings <= count {
                    ws::write_pong(&mut socket, &payload).await.unwrap();
                }
            }
        }
        pings
    }

    #[tokio::test(start_paused = true)]
    async fn a_router_that_stops_answering_pings_is_dropped() {
        let (socket, router) = tokio::io::duplex(64);
        tokio::spawn(pong_the_first(1, router));
        let (outcome, ran) = serve_over(socket, FOR_GOOD).await;
        assert!(
            matches!(outcome, Some(Err(Error::Protocol(_)))),
            "got: {outcome:?}"
        );
        assert!(
            ran >= LIVENESS_TIMEOUT && ran < LIVENESS_TIMEOUT + HEARTBEAT_INTERVAL,
            "dropped after {ran:?}"
        );
    }

    /// Nothing in the router protocol promises a pong, so a peer that has never sent one hasn't
    /// gone silent: dropping it would only redial the same peer, on a loop.
    #[tokio::test(start_paused = true)]
    async fn a_router_that_never_answers_a_ping_is_kept() {
        let (socket, router) = tokio::io::duplex(64);
        let router = tokio::spawn(pong_the_first(0, router));
        let (outcome, ran) = serve_over(socket, FOR_GOOD).await;
        assert!(outcome.is_none(), "got: {outcome:?}");
        let ticks = ran.as_secs() / HEARTBEAT_INTERVAL.as_secs();
        assert!(
            u64::from(router.await.unwrap()) >= ticks,
            "and it keeps being probed"
        );
    }

    #[tokio::test(start_paused = true)]
    async fn a_router_that_answers_every_ping_is_kept() {
        let (socket, router) = tokio::io::duplex(64);
        tokio::spawn(pong_the_first(u32::MAX, router));
        let (outcome, _) = serve_over(socket, FOR_GOOD).await;
        assert!(outcome.is_none(), "got: {outcome:?}");
    }

    /// A router flushes what it queued along with the upgrade response, and each of those messages
    /// is dispatched before the next frame is read. Behind them, the first ping would leave the
    /// connection unguarded for as long as that takes.
    #[tokio::test(start_paused = true)]
    async fn the_first_ping_goes_out_ahead_of_the_backlog() {
        let (socket, mut router) = tokio::io::duplex(64);
        ws::write_text(&mut router, r#"{"type":"ping"}"#)
            .await
            .unwrap();
        serve_over(socket, Duration::from_secs(1)).await;
        let first = ws::Reader::new(Vec::new()).next(&mut router).await;
        assert_eq!(first.unwrap(), Some(ws::Frame::Ping(Vec::new())));
    }

    /// The client's answer to a frame doesn't fit in this socket, so handling that frame lasts
    /// until the router reads again: here, longer than the router is allowed to be silent for. No
    /// ping was outstanding and nothing was being read, so none of it may count against the router.
    #[tokio::test(start_paused = true)]
    async fn time_spent_handling_a_frame_is_not_silence() {
        let (socket, mut router) = tokio::io::duplex(8);
        tokio::spawn(async move {
            let first = ws::Reader::new(Vec::new()).next(&mut router).await;
            assert_eq!(first.unwrap(), Some(ws::Frame::Ping(Vec::new())));
            ws::write_pong(&mut router, &[]).await.unwrap();
            ws::write_text(&mut router, r#"{"type":"ping"}"#)
                .await
                .unwrap();
            tokio::time::sleep(2 * LIVENESS_TIMEOUT).await;
            pong_the_first(u32::MAX, router).await
        });
        let (outcome, _) = serve_over(socket, FOR_GOOD).await;
        assert!(outcome.is_none(), "got: {outcome:?}");
    }

    /// A pipe one byte deep that nobody reads. Parked in that write, the loop would see neither a
    /// frame nor its next tick.
    #[tokio::test(start_paused = true)]
    async fn a_ping_the_socket_will_not_take_ends_the_connection() {
        let (socket, _never_read) = tokio::io::duplex(1);
        let (outcome, ran) = serve_over(socket, FOR_GOOD).await;
        assert!(
            matches!(outcome, Some(Err(Error::Protocol(_)))),
            "got: {outcome:?}"
        );
        assert!(ran < HEARTBEAT_INTERVAL, "gave up after {ran:?}");
    }

    /// The clock is paused only once the whole upgrade request is in, when an answer is all the
    /// client is waiting for. Paused from the start, it could run out while TCP was still
    /// connecting and say nothing about the upgrade.
    #[tokio::test]
    async fn an_upgrade_the_router_never_answers_is_abandoned() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let client = idle_client(&format!("ws://{}", listener.local_addr().unwrap()));
        let mut dedup = DedupCache::default();
        let (_keep_running, mut shutdown) = watch::channel(false);
        let attempt = tokio::spawn(async move {
            client
                .connect_and_serve(&mut dedup, &mut shutdown, &mut None)
                .await
        });
        let _silent = accept_upgrade_request(&listener).await;

        tokio::time::pause();
        let outcome = tokio::time::timeout(FOR_GOOD, attempt)
            .await
            .expect("an upgrade nobody answers holds the client for good")
            .unwrap();
        assert!(
            matches!(&outcome, Err(Error::Protocol(why)) if why.contains("timed out")),
            "got: {outcome:?}"
        );
    }

    #[tokio::test(start_paused = true)]
    async fn an_address_that_never_answers_leaves_time_for_the_next() {
        let started = Instant::now();
        let attempts = [false, true].into_iter().map(|answers| async move {
            if !answers {
                std::future::pending::<()>().await;
            }
            Ok(answers)
        });
        assert!(first_to_connect(attempts).await.unwrap());
        let ran = started.elapsed();
        assert!(ran < CONNECT_TIMEOUT / 2, "took {ran:?}");
    }
}
