//! The reverse-proxy core: accept an HTTP/1.x connection, read its request head, pick an
//! upstream by `Host` header (and, when a service claims one, by path prefix), then splice bytes
//! both ways. Hand-rolled L7 proxy — the head is parsed only far enough to route; original bytes
//! are forwarded unchanged.
//!
//! *Unchanged* is load-bearing, not laziness. Neither the `Host` header nor the request target is
//! ever rewritten, because both may travel on to a remote node: rewriting `Host` would make that
//! node's absolute redirects point at a same-named host on the *viewer's* machine, and stripping a
//! path prefix would make a dashboard's backend answer at a different URL than the page asked for.
//! What the front door matched and what the upstream reads are the same bytes.
//!
//! The single exception is `Connection`, and only on a host that two services share by path prefix
//! (see [`force_connection_close`]). Splicing decides the upstream once per *connection*, while on
//! such a host the upstream is a property of each *request* — so those connections are made
//! single-request rather than routed on their first request's behalf. Both ends are told: the
//! upstream, so it may hang up early, and the client in the response head, because that is the
//! half that decides whether a second request goes down this socket and an upstream is free to
//! ignore what it was asked. `Connection` is hop-by-hop: it addresses this socket alone, so
//! rewriting it tells a downstream node nothing and moves no address, which is exactly why it is
//! the header that may be touched.

use std::net::SocketAddr;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use adi_events::access_log::{self, AccessEntry, HttpRecord};

use tokio::io::{AsyncRead, AsyncReadExt as _, AsyncWrite, AsyncWriteExt as _};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::watch;
use tokio_rustls::TlsAcceptor;
use tracing::{debug, info, warn};

/// What the proxy needs of a client connection: bytes both ways, and nothing else. Implemented by
/// [`TcpStream`] for the plain front door and by `TlsStream` for the HTTPS one, so both share every
/// line of routing, error-page and splicing logic below.
pub trait ClientStream: AsyncRead + AsyncWrite + Unpin + Send {}
impl<T: AsyncRead + AsyncWrite + Unpin + Send> ClientStream for T {}

use crate::config::{ResolvedRoute, host_key, is_mesh_host, path_prefix};
use crate::demand::{Demand, Wanted};

/// Caps per-connection memory against a client that never sends the blank line.
///
/// Not to be less than the control panel's (`adi-webapp-api/src/http.rs`) or the mesh gateway's
/// (`adi-mesh/src/gateway.rs`): this would then refuse, on a carved host, what they are there to take.
const MAX_HEAD: usize = 32 * 1024;

/// So a silent client can't tie up a task forever.
const READ_TIMEOUT: Duration = Duration::from_secs(10);

/// How long a request for a just-woken on-demand service waits for its upstream before the visitor
/// is given the holding page instead.
///
/// Short on purpose. Anything a person is looking at has to answer *something* quickly, and the
/// holding page refreshes itself — so this window is not "how long a service may take to start",
/// only "how long is worth waiting rather than saying so".
///
/// Public so the mesh gateway's node side waits out the same window before falling back to its
/// own holding page (`crates/adi-mesh/src/gateway.rs`) — a viewer should not learn to wait longer
/// or shorter depending on whether the service they opened is local or over the fleet.
pub const START_WINDOW: Duration = Duration::from_millis(1500);

/// How often the start window retries the upstream.
const START_RETRY: Duration = Duration::from_millis(50);

/// How often an open connection says that the on-demand service behind it is in use.
///
/// This only has to be well inside an idle window, which is minutes. An `idle_stop` under half a
/// minute can still run out on an open connection: a beat that crosses to another hive may not be
/// written until the next one (see [`crate::shared`]).
const KEEP_ALIVE_BEAT: Duration = Duration::from_secs(10);

/// One entry of the routing table, keyed by `(host, path prefix)`.
#[derive(Debug, Clone, PartialEq, Eq)]
struct Route {
    /// The service this route belongs to. Carried so a request can *name* what it landed on, which
    /// is what an on-demand service needs before it can be started (see [`crate::demand`]).
    service: String,
    host: String,
    /// `None` is the host's fallback: it answers whatever no prefix claimed.
    path: Option<String>,
    upstream: SocketAddr,
}

/// The route a request landed on, for the caller that has to *name* it: the service, and the key
/// the route goes by outside this process.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Matched<'a> {
    /// The service, keyed as the config keys it (`<project>/<service>` for an imported one).
    pub service: &'a str,
    host: &'a str,
    path: Option<&'a str>,
}

impl Matched<'_> {
    /// How the shared wake file names this route (see [`crate::config::route_key`]) — what the
    /// front door writes when the hive that supervises this service is a different process.
    #[must_use]
    pub fn route_key(&self) -> String {
        crate::config::route_key(self.host, self.path)
    }
}

/// Where a request goes once its `Host` (and target) have been matched. Separate from the act of
/// connecting so the decision is a pure function the tests — and the mesh gateway, which reuses
/// this table — can exercise without a socket.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Decision {
    /// A local service's upstream on loopback.
    Service(SocketAddr),
    /// A remote node: hand the connection to the local mesh gateway, head verbatim. The front door
    /// does not parse the node or service out of the name — that is the gateway's job, and keeping
    /// it there is what makes one rule cover the entire fleet.
    Mesh(SocketAddr),
    /// A `*.n.adi` host on a machine with no mesh gateway configured. Distinct from
    /// [`Self::NoRoute`] because the answer is different: the name is *valid*, this machine simply
    /// cannot reach it yet.
    MeshUnavailable,
    /// Nothing claims this host.
    NoRoute,
}

/// The `(host, path) → upstream` routing table. Shared through a [`watch`] channel so the config
/// reloader can hot-swap it: a service added on disk (with a `proxy.host`) starts routing without a
/// front-door restart. Each connection snapshots the current table, so an in-flight proxy keeps its
/// own.
///
/// `PartialEq` is what the reloader compares: an unchanged table is never swapped, so the common
/// tick costs nothing.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Router {
    routes: Vec<Route>,
    mesh_gateway: Option<SocketAddr>,
}

impl Router {
    /// Build the table from resolved routes plus the optional local mesh gateway (see
    /// [`crate::config::ProxyBinds::mesh_gateway`]).
    #[must_use]
    pub fn new(routes: &[ResolvedRoute], mesh_gateway: Option<SocketAddr>) -> Self {
        Self {
            // Normalise again rather than trust the caller: `Router` is public, and a route built
            // by hand (the gateway, a test) should route identically to one the loader produced.
            routes: routes
                .iter()
                .map(|r| Route {
                    service: r.service.clone(),
                    host: host_key(&r.host),
                    path: path_prefix(r.path.as_deref()),
                    upstream: r.upstream,
                })
                .collect(),
            mesh_gateway,
        }
    }

    /// How many routes the table holds — what the status file reports.
    #[must_use]
    pub fn len(&self) -> usize {
        self.routes.len()
    }

    /// Whether the table routes nothing at all.
    #[must_use]
    pub fn is_empty(&self) -> bool {
        self.routes.is_empty()
    }

    /// Decide where a request goes, from a raw `Host` header value (with an optional `:port`) and
    /// the raw request target off the request line.
    ///
    /// The mesh zone is tested *first* and never falls through to the service routes: a reserved
    /// name has one answer whether or not anything local pretends to serve it.
    ///
    /// Among the routes on a host, the longest matching prefix wins and a route with no prefix is
    /// the fallback — so a dashboard's `/api` backend takes precedence over the frontend that owns
    /// the host, and a host nobody carved up behaves exactly as it did before prefixes existed.
    #[must_use]
    pub fn route(&self, host: &str, target: &str) -> Decision {
        let host = host_key(host);
        if is_mesh_host(&host) {
            return self
                .mesh_gateway
                .map_or(Decision::MeshUnavailable, Decision::Mesh);
        }
        self.matched(&host, request_path(target))
            .map_or(Decision::NoRoute, |route| Decision::Service(route.upstream))
    }

    /// The route a request lands on — what [`Self::route`] picked, said in the config's own words.
    /// `None` for a mesh host and for a host nothing claims.
    ///
    /// It exists for on-demand services: the front door has to be able to say *which* service a
    /// request just asked for before it can wake it. Kept beside [`Decision`] rather than folded
    /// into it, so the mesh gateway — which reads this same table — is untouched by any of it.
    #[must_use]
    pub fn matched_service(&self, host: &str, target: &str) -> Option<Matched<'_>> {
        let host = host_key(host);
        if is_mesh_host(&host) {
            return None;
        }
        self.matched(&host, request_path(target))
            .map(|route| Matched {
                service: route.service.as_str(),
                host: route.host.as_str(),
                path: route.path.as_deref(),
            })
    }

    /// The route a `(host, path)` resolves to: the longest matching prefix on that host, else the
    /// host's prefix-less fallback.
    fn matched(&self, host: &str, path: &str) -> Option<&Route> {
        let mut best: Option<(&Route, usize)> = None;
        let mut fallback: Option<&Route> = None;
        for route in self.routes.iter().filter(|r| r.host == *host) {
            match &route.path {
                None => fallback = fallback.or(Some(route)),
                Some(prefix) => {
                    if prefix_matches(prefix, path)
                        && best.is_none_or(|(_, len)| prefix.len() > len)
                    {
                        best = Some((route, prefix.len()));
                    }
                }
            }
        }
        best.map(|(route, _)| route).or(fallback)
    }

    /// Whether this host is *carved up*: some route on it claims a path prefix, so which upstream
    /// answers depends on the request and not merely on the host.
    ///
    /// [`handle`] asks this before it splices. A host owned end to end by one service routes the
    /// same way for every path, so a connection may be handed over whole; a carved one may not,
    /// because the second request on a keep-alive socket can belong to the other service.
    #[must_use]
    pub fn host_is_carved(&self, host: &str) -> bool {
        let host = host_key(host);
        self.routes
            .iter()
            .any(|r| r.host == host && r.path.is_some())
    }
}

/// Whether `prefix` claims `path`, matched on **segment boundaries**: `/api` claims `/api` and
/// `/api/x` but not `/apifoo`, which is a different resource that merely starts with the same
/// letters. Compared against the raw target, deliberately — the head is forwarded verbatim, so
/// matching anything other than the exact bytes the upstream will read would let the two disagree.
fn prefix_matches(prefix: &str, path: &str) -> bool {
    path.strip_prefix(prefix)
        .is_some_and(|rest| rest.is_empty() || rest.starts_with('/'))
}

/// The path portion of a request target: the query and fragment dropped, and the `http://host`
/// stripped off the absolute-form target a client may legitimately send to a proxy. Anything else
/// (`*` on an `OPTIONS`, an authority-form `CONNECT`) is returned as-is and simply matches no
/// prefix, landing on the host's fallback route.
fn request_path(target: &str) -> &str {
    let target = target.trim();
    let path = if target.starts_with('/') {
        target
    } else if let Some((_, authority_and_path)) = target.split_once("://") {
        authority_and_path
            .find('/')
            .map_or("/", |i| &authority_and_path[i..])
    } else {
        target
    };
    path.split(['?', '#']).next().unwrap_or(path)
}

/// Accept loop for one listener; per-connection errors are logged, not returned, until the task is
/// aborted. Each accepted connection snapshots the *current* routing table from `table`, so a
/// hot-swap by the config reloader takes effect on the next connection.
pub async fn serve(
    listener: TcpListener,
    table: watch::Receiver<Arc<Router>>,
    demand: Arc<Demand>,
) {
    loop {
        match listener.accept().await {
            Ok((stream, peer)) => {
                // Cheap Arc clone of whatever router is current right now.
                let router = table.borrow().clone();
                let demand = Arc::clone(&demand);
                tokio::spawn(async move {
                    if let Err(e) = handle(stream, &router, &demand).await {
                        debug!(%peer, error = %e, "proxy connection error");
                    }
                });
            }
            Err(e) => {
                // Don't spin the loop hot on a transient accept error.
                warn!(error = %e, "accept failed");
                tokio::time::sleep(Duration::from_millis(100)).await;
            }
        }
    }
}

/// Accept loop for a plain-HTTP listener when HTTPS is also bound: redirect every request to
/// `https://` on `tls_port` with `307 Temporary Redirect` (preserving method and body).
pub async fn serve_redirect_https(listener: TcpListener, tls_port: u16) {
    loop {
        match listener.accept().await {
            Ok((stream, peer)) => {
                tokio::spawn(async move {
                    if let Err(e) = handle_redirect_https(stream, tls_port).await {
                        debug!(%peer, error = %e, "redirect connection error");
                    }
                });
            }
            Err(e) => {
                warn!(error = %e, "accept failed");
                tokio::time::sleep(Duration::from_millis(100)).await;
            }
        }
    }
}

async fn handle_redirect_https<S: ClientStream>(
    mut client: S,
    tls_port: u16,
) -> anyhow::Result<()> {
    let head = read_head(&mut client).await?;
    if head.is_empty() {
        return Ok(());
    }
    let Some(host) = extract_host(&head) else {
        if cut_off(&head) {
            return respond_head_too_large(&mut client).await;
        }
        return respond_error(&mut client, 400, "Bad Request", "Missing Host header.").await;
    };
    let bare_host = host_key(&host);
    let target = extract_target(&head);
    let path = match target.as_deref() {
        Some(t) if t.starts_with('/') && !t.starts_with("//") => t,
        _ => "/",
    };
    let location = if tls_port == 443 {
        format!("https://{bare_host}{path}")
    } else {
        format!("https://{bare_host}:{tls_port}{path}")
    };
    let response = format!(
        "HTTP/1.1 307 Temporary Redirect\r\n\
         Location: {location}\r\n\
         Content-Length: 0\r\n\
         Connection: close\r\n\
         \r\n"
    );
    client.write_all(response.as_bytes()).await?;
    let _ = client.shutdown().await;
    Ok(())
}

/// Accept loop for a TLS listener: complete the handshake, then hand the decrypted stream to the
/// same [`handle`] the plain front door uses.
///
/// A failed handshake is logged at debug and dropped. That is deliberately quiet — a browser that
/// hasn't been given the CA, a health probe speaking plain HTTP to the TLS port, or a port scanner
/// all land here, and none of them is an operational problem worth a warning per connection.
pub async fn serve_tls(
    listener: TcpListener,
    acceptor: TlsAcceptor,
    table: watch::Receiver<Arc<Router>>,
    demand: Arc<Demand>,
) {
    loop {
        match listener.accept().await {
            Ok((stream, peer)) => {
                let router = table.borrow().clone();
                let acceptor = acceptor.clone();
                let demand = Arc::clone(&demand);
                tokio::spawn(async move {
                    // Bound the handshake too: an idle client that opens a socket and says nothing
                    // would otherwise hold the task open indefinitely.
                    let accepted =
                        tokio::time::timeout(READ_TIMEOUT, acceptor.accept(stream)).await;
                    let tls = match accepted {
                        Ok(Ok(tls)) => tls,
                        Ok(Err(e)) => {
                            debug!(%peer, error = %e, "TLS handshake failed");
                            return;
                        }
                        Err(_) => {
                            debug!(%peer, "TLS handshake timed out");
                            return;
                        }
                    };
                    if let Err(e) = handle(tls, &router, &demand).await {
                        debug!(%peer, error = %e, "proxy connection error");
                    }
                });
            }
            Err(e) => {
                warn!(error = %e, "accept failed");
                tokio::time::sleep(Duration::from_millis(100)).await;
            }
        }
    }
}

async fn handle<S: ClientStream>(
    mut client: S,
    router: &Router,
    demand: &Demand,
) -> anyhow::Result<()> {
    let started = Instant::now();
    let head = read_head(&mut client).await?;
    if head.is_empty() {
        return Ok(());
    }
    let method = extract_method(&head).unwrap_or_else(|| "UNKNOWN".to_owned());
    let target = extract_target(&head);
    let target_str = target.as_deref().unwrap_or("/");

    let host = extract_host(&head);
    // A host one service owns does not need the rest of such a head: all of it goes to that service
    // whatever it says. On a carved host the rest may hold the `Connection` that has to be replaced
    // below, or the `Upgrade` that says not to.
    if cut_off(&head)
        && host
            .as_deref()
            .is_none_or(|host| router.host_is_carved(host) && !is_upgrade_request(&head))
    {
        info!(host = host.as_deref(), "request head too large");
        let host = host.as_deref();
        record_proxy_access(host, &method, target_str, None, 431, started, None);
        return respond_head_too_large(&mut client).await;
    }
    let Some(host) = host else {
        let res = respond_error(&mut client, 400, "Bad Request", "Missing Host header.").await;
        record_proxy_access(None, &method, target_str, None, 400, started, None);
        return res;
    };
    let (upstream, carved, wanted, service_label) = match router.route(&host, target_str) {
        Decision::Service(upstream) => {
            // A request for an on-demand service stamps the activity that keeps it alive, and
            // starts it when it is down — in this process when this hive supervises the service,
            // through the shared wake file when another hive does. `Wanted::No` for everything
            // else, so this line changes nothing for a config that never asked for the policy.
            let matched = router.matched_service(&host, target_str);
            let service_label = matched.map(|m| m.service.to_owned());
            let wanted = matched.map_or(Wanted::No, |m| demand.wanted(m.service, &m.route_key()));
            (
                upstream,
                router.host_is_carved(&host),
                wanted,
                service_label,
            )
        }
        // A mesh host is one upstream — the gateway — whatever the path, and its head travels on to
        // a node that does its own routing. Nothing here to carve, and nothing to rewrite.
        Decision::Mesh(upstream) => (upstream, false, Wanted::No, Some("mesh-gateway".to_owned())),
        Decision::MeshUnavailable => {
            info!(%host, "mesh host, but no local mesh gateway is configured");
            let res = respond_mesh_unavailable(&mut client, &host).await;
            record_proxy_access(Some(&host), &method, target_str, None, 503, started, None);
            return res;
        }
        Decision::NoRoute => {
            // Reached the front door but no app answers this host: 404 fallback page (distinct
            // from the 502 below, which means the app exists but its upstream is down).
            info!(%host, "no route");
            let res = respond_not_found(&mut client).await;
            record_proxy_access(Some(&host), &method, target_str, None, 404, started, None);
            return res;
        }
    };
    let upstream_label = service_label.unwrap_or_else(|| upstream.to_string());

    // A service that was just woken is not listening yet, so a single refused connection says
    // nothing. Give it the start window before deciding, so a service that comes up quickly serves
    // the page itself rather than handing the visitor a holding page it has to sit through.
    let connected = if wanted.is_on_demand() {
        connect_within(upstream, START_WINDOW).await
    } else {
        TcpStream::connect(upstream).await
    };
    let mut server = match connected {
        Ok(s) => s,
        Err(e) => {
            if wanted.is_on_demand() {
                // A refused connection outranks whatever phase the other hive last published: the
                // process it thinks it has is not answering, so ask for a start outright rather
                // than wait for the next poll to notice. Nothing to ask when we are the supervisor
                // — the touch above has already started it.
                if let Wanted::Elsewhere(route) = &wanted {
                    demand.wake_now(route);
                }
                info!(%host, %upstream, "on-demand service is still starting; holding the page");
                let res = respond_starting(&mut client, &host).await;
                record_proxy_access(
                    Some(&host),
                    &method,
                    target_str,
                    Some(&upstream_label),
                    503,
                    started,
                    None,
                );
                return res;
            }
            warn!(%host, %upstream, error = %e, "upstream connect failed");
            // A dead gateway is the same situation as an unconfigured one from the browser's side:
            // the remote node is unreachable from here. Say that, rather than the generic 502 that
            // would send the reader looking for a local service that was never involved.
            if is_mesh_host(&host) {
                let res = respond_mesh_unavailable(&mut client, &host).await;
                record_proxy_access(
                    Some(&host),
                    &method,
                    target_str,
                    Some(&upstream_label),
                    503,
                    started,
                    None,
                );
                return res;
            }
            let res =
                respond_error(&mut client, 502, "Bad Gateway", "Upstream is unavailable.").await;
            record_proxy_access(
                Some(&host),
                &method,
                target_str,
                Some(&upstream_label),
                502,
                started,
                None,
            );
            return res;
        }
    };
    debug!(%host, %upstream, "proxying");

    // The route above was decided from *this* request, but what follows is a byte splice: every
    // later request on the same socket lands on the upstream this one picked. On a host owned by a
    // single service that is free — the answer would be the same anyway. On a carved-up host it is
    // wrong, and browsers make it wrong immediately: they fetch the page, then the page's `/api`
    // calls down the very same keep-alive connection, where the front door is no longer looking at
    // paths and hands them to the frontend that served `/`.
    //
    // So a carved host gets single-request connections: this request is answered, the client is
    // told the connection ends with it, and its next one arrives on a fresh connection that is
    // routed on its own request line. An upgrade is exempt — past its handshake the connection
    // stops being a sequence of requests and belongs to one upstream by definition, which is the
    // case splicing was written for.
    let single_request = carved && !is_upgrade_request(&head);

    // Forward the head bytes we already consumed, then splice the rest both ways.
    let head = if single_request {
        force_connection_close(&head)
    } else {
        head
    };
    let head_len = head.len() as u64;
    server.write_all(&head).await?;

    // `tokio::io::split` rather than TcpStream's inherent borrow-split: the client half is generic
    // now, and this is the one form that works for any stream (TLS included).
    let (mut cread, mut cwrite) = tokio::io::split(client);
    let (mut sread, mut swrite) = server.split();
    // Only the request that opened this connection was stamped. What follows is bytes nobody looks
    // at: a WebSocket, an event stream, a long download, every later request on a kept-alive
    // socket. So the open connection has to say that its on-demand service is in use, or the idle
    // stop cuts off whoever is using it.
    //
    // Open means at both ends. A client may hold on to a socket the service has hung up on, and
    // nobody is using the service through that. A service that is stuck holds on to one its visitor
    // has left, and counting that would put off the idle stop, which is all that clears a stuck
    // service, for as long as the process lives.
    let service_open = AtomicBool::new(true);
    let client_to_server = async {
        let copied = if wanted.is_on_demand() {
            copy_keeping_alive(&mut cread, &mut swrite, || {
                if service_open.load(Ordering::Relaxed) {
                    demand.keep_alive(&upstream_label, &wanted);
                }
            })
            .await
        } else {
            tokio::io::copy(&mut cread, &mut swrite).await.unwrap_or(0)
        };
        let _ = swrite.shutdown().await;
        head_len + copied
    };
    // Asking the upstream to close is the polite half and frees the socket early, but it is only a
    // request: Bun's server — which every dashboard here runs on — reads `Connection: close` and
    // keeps the connection open regardless. The half that actually decides is the client, so the
    // response head says it too, on its way past.
    //
    // This waits for the upstream to answer, so it belongs *inside* the server→client direction and
    // not before the splice. Awaited before it, it deadlocks every request whose body did not fit in
    // the bytes [`read_head`] already consumed: the rest of that body is still sitting in the client
    // socket with nothing pumping it, the upstream is waiting out its `Content-Length`, and so the
    // response head being waited on here is one the upstream cannot send yet. Both halves must run
    // together — the head rewrite is the first thing this direction does, not the last thing before
    // the other direction starts.
    let server_to_client = async {
        let mut status: Option<u16> = None;
        let mut bytes_out: u64 = 0;
        if single_request {
            match forward_closing_response_head_status(&mut sread, &mut cwrite).await {
                Ok((st, n)) => {
                    status = st;
                    bytes_out += n;
                }
                Err(e) => {
                    debug!(%host, %upstream, error = %e, "forwarding response head failed");
                    let _ = cwrite.shutdown().await;
                    return (status, bytes_out);
                }
            }
        } else {
            let mut first = [0u8; 4096];
            if let Ok(n) = sread.read(&mut first).await
                && n > 0
            {
                status = extract_status_code(&first[..n]);
                if cwrite.write_all(&first[..n]).await.is_ok() {
                    bytes_out += n as u64;
                } else {
                    let _ = cwrite.shutdown().await;
                    return (status, bytes_out);
                }
            }
        }
        bytes_out += tokio::io::copy(&mut sread, &mut cwrite).await.unwrap_or(0);
        let _ = cwrite.shutdown().await;
        (status, bytes_out)
    };
    let server_to_client = async {
        let ended = server_to_client.await;
        service_open.store(false, Ordering::Relaxed);
        ended
    };
    let (bytes_in, (status, bytes_out)) = tokio::join!(client_to_server, server_to_client);
    record_proxy_access(
        Some(&host),
        &method,
        target_str,
        Some(&upstream_label),
        i32::from(status.unwrap_or(0)),
        started,
        Some(serde_json::json!({
            "bytes_in": bytes_in,
            "bytes_out": bytes_out,
            "upstream_addr": upstream.to_string(),
        })),
    );
    Ok(())
}

/// Copy what the client sends to the service until either of them hangs up, and return how much that
/// was. While the client is there, `keep_alive` is called every [`KEEP_ALIVE_BEAT`].
///
/// The beat is part of this copy because the only sign that a client has gone is the end of what it
/// sends. That end comes after everything sent before it, so it stays out of sight while the service
/// does not take those bytes. There is no beat then either: an upload the service has stopped
/// reading may have nobody behind it any more.
async fn copy_keeping_alive<C: AsyncRead + Unpin, S: AsyncWrite + Unpin>(
    client: &mut C,
    server: &mut S,
    mut keep_alive: impl FnMut(),
) -> u64 {
    let first = tokio::time::Instant::now() + KEEP_ALIVE_BEAT;
    let mut beat = tokio::time::interval_at(first, KEEP_ALIVE_BEAT);
    beat.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    let mut chunk = vec![0u8; 8 * 1024];
    let mut copied: u64 = 0;
    loop {
        tokio::select! {
            // The beat is asked first, so a client that always has more to send cannot delay it.
            biased;
            _ = beat.tick() => keep_alive(),
            read = client.read(&mut chunk) => {
                let n = read.unwrap_or(0);
                if n == 0 || server.write_all(&chunk[..n]).await.is_err() {
                    return copied;
                }
                copied += n as u64;
            }
        }
    }
}

fn record_proxy_access(
    host: Option<&str>,
    method: &str,
    target: &str,
    upstream: Option<&str>,
    status: i32,
    started: Instant,
    meta: Option<serde_json::Value>,
) {
    let duration_ms = u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX);
    let actor = if host.is_some_and(is_mesh_host) {
        Some("mesh")
    } else {
        Some("local")
    };
    access_log::record(&AccessEntry::http(&HttpRecord {
        kind: "http",
        source: "adi-hive",
        host,
        method,
        target,
        upstream,
        status,
        duration_ms,
        actor,
        meta,
    }));
}

/// Pass the upstream's response head to the client with `Connection: close` in it, so a keep-alive
/// client opens a fresh connection for whatever it asks next — which is the whole point on a carved
/// host, where the next request may belong to the other service. Body bytes that arrive with the
/// head go straight through, and the caller splices the rest.
///
/// An interim `1xx` head (the `100 Continue` an `Expect:` request draws out) is forwarded untouched
/// and the search continues: it precedes the real response and says nothing about the connection.
///
/// A head the upstream closes without finishing is forwarded as it came. The connection then behaves
/// as it did before this rewrite existed, which is the right failure: degraded, not broken. A long
/// head is no such case, and [`MAX_HEAD`] does not apply: passed on without the rewrite, it would
/// invite the client's next request down this socket.
///
/// Public for the same reason [`Router`] is: the mesh gateway splices a carved host too, from the
/// other side of the machine, and a second implementation of this rewrite would be a second set of
/// rules to keep in step.
///
/// # Errors
/// Any read or write error on either side.
pub async fn forward_closing_response_head<S: AsyncRead + Unpin, C: AsyncWrite + Unpin>(
    server: &mut S,
    client: &mut C,
) -> anyhow::Result<()> {
    forward_closing_response_head_status(server, client)
        .await
        .map(|_| ())
}

async fn forward_closing_response_head_status<S: AsyncRead + Unpin, C: AsyncWrite + Unpin>(
    server: &mut S,
    client: &mut C,
) -> anyhow::Result<(Option<u16>, u64)> {
    use anyhow::Context as _;
    let mut pending = Vec::with_capacity(1024);
    let mut written: u64 = 0;
    loop {
        let Some(end) = head_end(&pending) else {
            // Not with [`read_head`], which looks for the blank line only in what it reads itself:
            // the first half of this one may have come with the interim head before it.
            //
            // No limit, on purpose: `READ_TIMEOUT` is for a client that says nothing. An upstream
            // answers once it has read the body and done the work, so a limit here turns a long
            // upload or a slow service into an empty reply, while the upstream finishes the request
            // for nobody. The splice of a host one service owns sets none either.
            let read = server
                .read_buf(&mut pending)
                .await
                .context("reading response head")?;
            if read == 0 {
                // Upstream closed without a complete head; hand on what there is.
                let status = extract_status_code(&pending);
                client.write_all(&pending).await?;
                written += pending.len() as u64;
                return Ok((status, written));
            }
            continue;
        };
        if is_informational(&pending) {
            client.write_all(&pending[..end]).await?;
            written += end as u64;
            pending.drain(..end);
            continue;
        }
        let status = extract_status_code(&pending);
        let body = pending.split_off(end);
        let rewritten = force_connection_close(&pending);
        client.write_all(&rewritten).await?;
        client.write_all(&body).await?;
        written += rewritten.len() as u64 + body.len() as u64;
        return Ok((status, written));
    }
}

/// Pull the HTTP status code out of a response status line: `HTTP/1.1 200 OK`.
fn extract_status_code(head: &[u8]) -> Option<u16> {
    let text = String::from_utf8_lossy(head);
    let line = text.split("\r\n").next()?;
    let mut parts = line.split(' ').filter(|p| !p.is_empty());
    let version = parts.next()?;
    if !version.starts_with("HTTP/") {
        return None;
    }
    parts.next()?.parse::<u16>().ok()
}

/// Whether a response head carries a `1xx` status — an interim answer, with the real one behind it.
fn is_informational(head: &[u8]) -> bool {
    let text = String::from_utf8_lossy(head);
    let Some(status) = text.split("\r\n").next() else {
        return false;
    };
    status
        .split(' ')
        .nth(1)
        .is_some_and(|code| code.starts_with('1') && code.len() == 3)
}

/// Read a client's request head: until the blank line ending it, a size cap (see [`cut_off`]), or
/// the end of the stream. A client that stays silent for [`READ_TIMEOUT`] is given up on. The
/// returned buffer is forwarded verbatim (may include first body bytes).
///
/// Empty when the client closed without sending a byte. That is no request, so a caller neither
/// answers nor records it. A bare connect is how `adi-mono status` checks that a hive is up, every
/// two seconds while the menu-bar app runs, and all there is to a preconnect a browser never used.
async fn read_head<S: AsyncRead + Unpin>(stream: &mut S) -> anyhow::Result<Vec<u8>> {
    use anyhow::Context as _;
    let mut buf = Vec::new();
    let mut chunk = [0u8; 1024];
    loop {
        let n = tokio::time::timeout(READ_TIMEOUT, stream.read(&mut chunk))
            .await
            .context("timed out reading request head")?
            .context("reading request head")?;
        if n == 0 {
            break;
        }
        buf.extend_from_slice(&chunk[..n]);
        if head_complete(&buf) || buf.len() >= MAX_HEAD {
            break;
        }
    }
    Ok(buf)
}

fn head_complete(buf: &[u8]) -> bool {
    head_end(buf).is_some()
}

/// Whether [`read_head`] stopped at [`MAX_HEAD`], with the end of this head still to come.
fn cut_off(head: &[u8]) -> bool {
    head.len() >= MAX_HEAD && !head_complete(head)
}

/// Index just past the `\r\n\r\n` ending the head, or `None` while the head is still incomplete.
/// Anything after it is the start of the body, which the rewrite below must carry through untouched.
fn head_end(buf: &[u8]) -> Option<usize> {
    buf.windows(4).position(|w| w == b"\r\n\r\n").map(|i| i + 4)
}

/// The `\r\n`-separated lines of a head, without the empty one that terminates it.
fn crlf_lines(buf: &[u8]) -> impl Iterator<Item = &[u8]> {
    let mut rest = buf;
    std::iter::from_fn(move || {
        if rest.is_empty() {
            return None;
        }
        match rest.windows(2).position(|w| w == b"\r\n") {
            Some(i) => {
                let (line, tail) = rest.split_at(i);
                rest = &tail[2..];
                Some(line)
            }
            None => Some(std::mem::take(&mut rest)),
        }
    })
}

/// Hop-by-hop headers about connection reuse — the ones [`force_connection_close`] replaces.
const REUSE_HEADERS: [&[u8]; 3] = [b"connection", b"keep-alive", b"proxy-connection"];

/// Whether the client is asking to leave HTTP behind on this connection (a WebSocket handshake, or
/// any other `Upgrade`). Read from both spellings: the `Upgrade` header, and `upgrade` listed as a
/// token in `Connection`.
///
/// Public because the mesh gateway must exempt exactly the same requests it does — see
/// [`forward_closing_response_head`].
#[must_use]
pub fn is_upgrade_request(head: &[u8]) -> bool {
    let text = String::from_utf8_lossy(head);
    for line in text.split("\r\n") {
        if line.is_empty() {
            break;
        }
        let Some((name, value)) = line.split_once(':') else {
            continue;
        };
        let name = name.trim();
        if name.eq_ignore_ascii_case("upgrade") && !value.trim().is_empty() {
            return true;
        }
        if name.eq_ignore_ascii_case("connection")
            && value
                .split(',')
                .any(|token| token.trim().eq_ignore_ascii_case("upgrade"))
        {
            return true;
        }
    }
    false
}

/// The head with its connection-reuse headers replaced by a single `Connection: close`, marking this
/// connection as ending with the exchange it carries.
///
/// Serves both directions — the first line is copied through whether it is a request line or a
/// status line, and only the headers below it are touched. Every other header and any body bytes
/// that arrived early are copied byte for byte: this is a rewrite of one hop-by-hop header, not a
/// normalisation pass. A head whose end never arrived is returned untouched — it cannot be edited
/// safely. That is harmless after a peer that stopped mid-headers, which can send no second request
/// either. After one that ran past the caller's cap it is not, so a caller refuses that first.
///
/// Public for the mesh gateway — see [`forward_closing_response_head`].
#[must_use]
pub fn force_connection_close(head: &[u8]) -> Vec<u8> {
    let Some(end) = head_end(head) else {
        return head.to_vec();
    };
    let (headers, body) = head.split_at(end);
    let mut out = Vec::with_capacity(head.len() + b"Connection: close\r\n".len());
    // Everything up to the blank line's own CRLF: the request line and the headers. The terminator
    // is written below, after the `Connection` we are putting in.
    let mut dropped_previous = false;
    for (i, line) in crlf_lines(&headers[..end - 2]).enumerate() {
        if i > 0 {
            if matches!(line.first(), Some(b' ' | b'\t')) {
                // An obs-fold continuation line belongs to the header above it, so it lives or dies
                // with it. Ancient, but a continuation left behind would be a header of its own.
                if dropped_previous {
                    continue;
                }
            } else {
                let name = line.split(|b| *b == b':').next().unwrap_or_default();
                dropped_previous = REUSE_HEADERS
                    .iter()
                    .any(|h| name.trim_ascii().eq_ignore_ascii_case(h));
                if dropped_previous {
                    continue;
                }
            }
        }
        out.extend_from_slice(line);
        out.extend_from_slice(b"\r\n");
    }
    out.extend_from_slice(b"Connection: close\r\n\r\n");
    out.extend_from_slice(body);
    out
}

/// Pull the `Host` header value out of a raw request head (case-insensitive field name). Only from
/// a whole line: half a value may be the name of another host.
fn extract_host(head: &[u8]) -> Option<String> {
    let text = String::from_utf8_lossy(head);
    for line in text.split_inclusive("\r\n") {
        let line = line.strip_suffix("\r\n")?;
        if line.is_empty() {
            break;
        }
        if let Some((name, value)) = line.split_once(':')
            && name.trim().eq_ignore_ascii_case("host")
        {
            let value = value.trim();
            if !value.is_empty() {
                return Some(value.to_string());
            }
        }
    }
    None
}

/// Pull the HTTP method out of the request line: `METHOD SP target SP HTTP/1.1`.
fn extract_method(head: &[u8]) -> Option<String> {
    let text = String::from_utf8_lossy(head);
    let line = text.split("\r\n").next()?;
    let method = line.split(' ').find(|p| !p.is_empty())?;
    Some(method.to_string())
}

/// Pull the request target (the path) out of the request line: `METHOD SP target SP HTTP/1.1`.
fn extract_target(head: &[u8]) -> Option<String> {
    let text = String::from_utf8_lossy(head);
    let line = text.split("\r\n").next()?;
    let mut parts = line.split(' ').filter(|p| !p.is_empty());
    let _method = parts.next()?;
    let target = parts.next()?;
    // A request line with no version is a truncated head, not a target we should route on.
    parts.next()?;
    Some(target.to_string())
}

/// Connect to `upstream`, retrying until `window` runs out — what a service that is still binding
/// its port needs, and nothing a service that is already up ever waits for (the first attempt wins).
///
/// The error handed back is the last one, so the caller's log line says what actually refused.
///
/// Public because the mesh gateway's node side runs the identical wait before it falls back to
/// its own holding page — a second copy of this retry loop would be a second window to keep in
/// step with this one.
///
/// # Errors
/// The last connect error, once `window` has run out.
pub async fn connect_within(upstream: SocketAddr, window: Duration) -> std::io::Result<TcpStream> {
    let deadline = tokio::time::Instant::now() + window;
    loop {
        match TcpStream::connect(upstream).await {
            Ok(stream) => return Ok(stream),
            Err(e) if tokio::time::Instant::now() + START_RETRY >= deadline => return Err(e),
            Err(_) => tokio::time::sleep(START_RETRY).await,
        }
    }
}

/// Serve the holding page with a `503`: an on-demand service was started by this very request and
/// is not answering yet.
///
/// `503` and not `200`, because that is what it is — the response carries no service content, and a
/// crawler or a client that retries on its own should read it as "later", not as the page. The page
/// itself refreshes, so a human watching it sees the service the moment it comes up.
async fn respond_starting<S: ClientStream>(stream: &mut S, host: &str) -> anyhow::Result<()> {
    let body = crate::notfound::starting(host);
    let response = format!(
        "HTTP/1.1 503 Service Unavailable\r\n\
         Content-Type: text/html; charset=utf-8\r\n\
         Content-Length: {len}\r\n\
         Retry-After: {retry}\r\n\
         Cache-Control: no-store\r\n\
         Connection: close\r\n\
         \r\n\
         {body}",
        len = body.len(),
        retry = crate::notfound::STARTING_REFRESH_SECS,
    );
    stream.write_all(response.as_bytes()).await?;
    stream.flush().await?;
    let _ = stream.shutdown().await;
    Ok(())
}

/// Serve the animated `4XX` fallback page with a `404` — `Host` matched no configured route.
async fn respond_not_found<S: ClientStream>(stream: &mut S) -> anyhow::Result<()> {
    let body = crate::notfound::PAGE;
    let response = format!(
        "HTTP/1.1 404 Not Found\r\n\
         Content-Type: text/html; charset=utf-8\r\n\
         Content-Length: {len}\r\n\
         Cache-Control: no-store\r\n\
         Connection: close\r\n\
         \r\n\
         {body}",
        len = body.len(),
    );
    stream.write_all(response.as_bytes()).await?;
    stream.flush().await?;
    let _ = stream.shutdown().await;
    Ok(())
}

/// Serve the mesh page with a `502` — the host names a remote node this machine cannot reach,
/// because no local gateway is configured or the one that is would not answer.
async fn respond_mesh_unavailable<S: ClientStream>(
    stream: &mut S,
    host: &str,
) -> anyhow::Result<()> {
    let body = crate::notfound::mesh_unavailable(host, crate::config::mesh_node(host).as_deref());
    let response = format!(
        "HTTP/1.1 502 Bad Gateway\r\n\
         Content-Type: text/html; charset=utf-8\r\n\
         Content-Length: {len}\r\n\
         Cache-Control: no-store\r\n\
         Connection: close\r\n\
         \r\n\
         {body}",
        len = body.len(),
    );
    stream.write_all(response.as_bytes()).await?;
    stream.flush().await?;
    let _ = stream.shutdown().await;
    Ok(())
}

/// Write a self-contained HTML error page — the shared front-door shell — and close (used for
/// `502` upstream-down, `400` malformed or `431` too large).
async fn respond_error<S: ClientStream>(
    stream: &mut S,
    code: u16,
    reason: &str,
    message: &str,
) -> anyhow::Result<()> {
    let body = error_page(code, reason, message);
    let response = format!(
        "HTTP/1.1 {code} {reason}\r\n\
         Content-Type: text/html; charset=utf-8\r\n\
         Content-Length: {len}\r\n\
         Cache-Control: no-store\r\n\
         Connection: close\r\n\
         \r\n\
         {body}",
        len = body.len(),
    );
    stream.write_all(response.as_bytes()).await?;
    stream.flush().await?;
    let _ = stream.shutdown().await;
    Ok(())
}

/// Refuse a request whose head was [cut off](cut_off).
///
/// The client is still sending it, and maybe a body after that. So the rest is read and dropped:
/// closing a socket with bytes unread resets the connection, and the client would get that in place
/// of the answer (RFC 9112 §9.6).
async fn respond_head_too_large<S: ClientStream>(stream: &mut S) -> anyhow::Result<()> {
    let message = format!(
        "Its address and headers are longer than {} KiB. Clearing the cookies of this site usually \
         helps.",
        MAX_HEAD / 1024
    );
    respond_error(stream, 431, "Request Header Fields Too Large", &message).await?;
    let mut sink = tokio::io::sink();
    let _ = tokio::time::timeout(READ_TIMEOUT, tokio::io::copy(stream, &mut sink)).await;
    Ok(())
}

fn error_page(code: u16, reason: &str, message: &str) -> String {
    let body = format!("<p>{}</p>", crate::notfound::escape(message));
    crate::notfound::shell(
        &format!("{code} {reason}"),
        &format!("{code} \u{b7} {}", reason.to_ascii_lowercase()),
        match code {
            502 => "The service is not answering",
            400 | 431 => "That request could not be read",
            _ => "The front door could not serve this",
        },
        &body,
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::DEFAULT_IDLE_STOP;

    fn route(host: &str, path: Option<&str>, upstream: &str) -> ResolvedRoute {
        named_route(host, host, path, upstream)
    }

    /// A route whose service name is worth stating — every on-demand test, since the name is what
    /// the front door wakes.
    fn named_route(service: &str, host: &str, path: Option<&str>, upstream: &str) -> ResolvedRoute {
        ResolvedRoute {
            service: service.to_string(),
            host: host.to_string(),
            path: path.map(str::to_string),
            upstream: upstream.parse().unwrap(),
        }
    }

    fn service(addr: &str) -> Decision {
        Decision::Service(addr.parse().unwrap())
    }

    fn router() -> Router {
        Router::new(
            &[
                route("App.Test", None, "127.0.0.1:8010"),
                route("api.test", None, "127.0.0.1:8009"),
            ],
            None,
        )
    }

    #[test]
    fn resolves_host_case_insensitively_and_ignores_port() {
        let r = router();
        assert_eq!(r.route("app.test", "/"), service("127.0.0.1:8010"));
        assert_eq!(r.route("APP.TEST", "/"), service("127.0.0.1:8010"));
        assert_eq!(r.route("app.test:8080", "/"), service("127.0.0.1:8010"));
        assert_eq!(r.route("api.test", "/"), service("127.0.0.1:8009"));
        assert_eq!(r.route("unknown.test", "/"), Decision::NoRoute);
    }

    /// The shape every config had before `proxy.path`: one service owns the whole host, and the
    /// path must not change a thing about where a request lands.
    #[test]
    fn a_host_only_route_still_answers_every_path() {
        let r = router();
        for target in [
            "/",
            "/anything",
            "/api",
            "/api/deep/er?q=1",
            "*",
            "http://app.test/absolute",
        ] {
            assert_eq!(
                r.route("app.test", target),
                service("127.0.0.1:8010"),
                "target {target}"
            );
        }
    }

    #[test]
    fn the_longest_matching_path_prefix_wins_over_shorter_ones_and_the_host_fallback() {
        // One dashboard host, three claims on it: the page, its API, and a deeper slice of that API.
        let r = Router::new(
            &[
                route("nosh.adi", None, "127.0.0.1:8010"),
                route("nosh.adi", Some("/api"), "127.0.0.1:8011"),
                route("nosh.adi", Some("/api/v2"), "127.0.0.1:8012"),
            ],
            None,
        );
        assert_eq!(r.route("nosh.adi", "/"), service("127.0.0.1:8010"));
        assert_eq!(
            r.route("nosh.adi", "/assets/app.js"),
            service("127.0.0.1:8010")
        );
        assert_eq!(r.route("nosh.adi", "/api"), service("127.0.0.1:8011"));
        assert_eq!(
            r.route("nosh.adi", "/api/v1/things"),
            service("127.0.0.1:8011")
        );
        assert_eq!(r.route("nosh.adi", "/api/v2"), service("127.0.0.1:8012"));
        assert_eq!(
            r.route("nosh.adi", "/api/v2/things?x=1"),
            service("127.0.0.1:8012")
        );
    }

    #[test]
    fn a_path_prefix_matches_only_on_segment_boundaries() {
        let r = Router::new(
            &[
                route("nosh.adi", None, "127.0.0.1:8010"),
                route("nosh.adi", Some("/api"), "127.0.0.1:8011"),
            ],
            None,
        );
        // Same letters, different resource — the frontend keeps it.
        assert_eq!(r.route("nosh.adi", "/apifoo"), service("127.0.0.1:8010"));
        assert_eq!(r.route("nosh.adi", "/api-docs"), service("127.0.0.1:8010"));
        assert_eq!(r.route("nosh.adi", "/apis/x"), service("127.0.0.1:8010"));
        // Exact match and a child segment are both the backend's.
        assert_eq!(r.route("nosh.adi", "/api"), service("127.0.0.1:8011"));
        assert_eq!(r.route("nosh.adi", "/api/"), service("127.0.0.1:8011"));
        assert_eq!(r.route("nosh.adi", "/api?x=1"), service("127.0.0.1:8011"));
    }

    #[test]
    fn a_path_route_with_no_host_fallback_leaves_the_rest_of_the_host_unrouted() {
        // Only `/api` is claimed: everything else on the host has no answer, which is a 404 and
        // not a silent hand-off to the one service that happens to be there.
        let r = Router::new(&[route("nosh.adi", Some("/api"), "127.0.0.1:8011")], None);
        assert_eq!(r.route("nosh.adi", "/api/x"), service("127.0.0.1:8011"));
        assert_eq!(r.route("nosh.adi", "/"), Decision::NoRoute);
    }

    #[test]
    fn a_mesh_host_goes_to_the_gateway_verbatim_whatever_the_path() {
        let gateway: SocketAddr = "127.0.0.1:8099".parse().unwrap();
        let r = Router::new(&[route("app.adi", None, "127.0.0.1:8010")], Some(gateway));
        assert_eq!(
            r.route("nosh.laptop-b.n.adi", "/api/things"),
            Decision::Mesh(gateway)
        );
        assert_eq!(r.route("app.laptop-b.n.adi", "/"), Decision::Mesh(gateway));
        assert_eq!(
            r.route("NOSH.Tower.N.ADI:443", "/"),
            Decision::Mesh(gateway)
        );
        // Local names are untouched by the gateway rule.
        assert_eq!(r.route("app.adi", "/"), service("127.0.0.1:8010"));
    }

    #[test]
    fn a_mesh_host_without_a_gateway_gets_its_own_answer_not_a_404() {
        let r = Router::new(&[route("app.adi", None, "127.0.0.1:8010")], None);
        assert_eq!(
            r.route("nosh.laptop-b.n.adi", "/"),
            Decision::MeshUnavailable
        );
        assert_eq!(r.route("nothing.adi", "/"), Decision::NoRoute);
    }

    /// Belt and braces on the reserved namespace: the loader already refuses such a route, but the
    /// router must not honour one even if it is handed one directly.
    #[test]
    fn a_route_that_claims_a_mesh_host_never_wins_over_the_gateway_rule() {
        let gateway: SocketAddr = "127.0.0.1:8099".parse().unwrap();
        let r = Router::new(
            &[route("app.laptop-b.n.adi", None, "127.0.0.1:8010")],
            Some(gateway),
        );
        assert_eq!(r.route("app.laptop-b.n.adi", "/"), Decision::Mesh(gateway));

        let no_gateway = Router::new(&[route("app.laptop-b.n.adi", None, "127.0.0.1:8010")], None);
        assert_eq!(
            no_gateway.route("app.laptop-b.n.adi", "/"),
            Decision::MeshUnavailable,
        );
    }

    #[test]
    fn a_configured_slash_path_routes_exactly_like_no_path() {
        let with_slash = Router::new(&[route("app.adi", Some("/"), "127.0.0.1:8010")], None);
        let without = Router::new(&[route("app.adi", None, "127.0.0.1:8010")], None);
        assert_eq!(with_slash, without, "`path: /` is the host fallback");
    }

    #[test]
    fn request_path_drops_the_query_and_the_absolute_form_prefix() {
        assert_eq!(request_path("/api/x"), "/api/x");
        assert_eq!(request_path("/api/x?y=1&z=2"), "/api/x");
        assert_eq!(request_path("/api/x#frag"), "/api/x");
        assert_eq!(request_path("http://nosh.adi/api/x?y=1"), "/api/x");
        assert_eq!(request_path("https://nosh.adi"), "/");
        assert_eq!(request_path("*"), "*");
    }

    #[test]
    fn extracts_host_from_a_request_head() {
        let head = b"GET /path HTTP/1.1\r\nHost: app.adi\r\nAccept: */*\r\n\r\n";
        assert_eq!(extract_host(head).as_deref(), Some("app.adi"));
    }

    #[test]
    fn extracts_host_ignoring_field_name_case() {
        let head = b"GET / HTTP/1.1\r\nhOsT:   api.adi:8080  \r\n\r\n";
        assert_eq!(extract_host(head).as_deref(), Some("api.adi:8080"));
    }

    #[test]
    fn missing_host_yields_none() {
        let head = b"GET / HTTP/1.1\r\nAccept: */*\r\n\r\n";
        assert_eq!(extract_host(head), None);
    }

    #[test]
    fn extracts_the_request_target_from_the_request_line() {
        let head = b"GET /api/things?x=1 HTTP/1.1\r\nHost: nosh.adi\r\n\r\n";
        assert_eq!(extract_target(head).as_deref(), Some("/api/things?x=1"));
        let absolute = b"GET http://nosh.adi/api HTTP/1.1\r\nHost: nosh.adi\r\n\r\n";
        assert_eq!(
            extract_target(absolute).as_deref(),
            Some("http://nosh.adi/api")
        );
        // A truncated request line yields nothing, and the caller routes it as `/`.
        assert_eq!(extract_target(b"GET /api\r\n\r\n"), None);
        assert_eq!(extract_target(b""), None);
    }

    #[test]
    fn detects_end_of_head() {
        assert!(head_complete(b"GET / HTTP/1.1\r\nHost: a.adi\r\n\r\n"));
        assert!(!head_complete(b"GET / HTTP/1.1\r\nHost: a.adi\r\n"));
    }

    /// End to end over an in-memory client: a `*.n.adi` host with no gateway must come back as the
    /// mesh page with a `502`, not the 404 an unknown host would get.
    #[tokio::test]
    async fn a_mesh_host_with_no_gateway_is_answered_with_the_mesh_page() {
        let router = Arc::new(Router::new(&[], None));
        let (mut probe, front) = tokio::io::duplex(16 * 1024);
        let demand = Demand::default();
        let served = tokio::spawn(async move { handle(front, &router, &demand).await });

        probe
            .write_all(b"GET /api/x HTTP/1.1\r\nHost: nosh.laptop-b.n.adi\r\n\r\n")
            .await
            .unwrap();
        let mut response = String::new();
        probe.read_to_string(&mut response).await.unwrap();
        served.await.unwrap().expect("handled");

        assert!(
            response.starts_with("HTTP/1.1 502 Bad Gateway\r\n"),
            "got: {}",
            &response[..response.len().min(64)]
        );
        assert!(response.contains("laptop-b"), "the page names the node");
        assert!(response.contains("mesh gateway"), "and what is missing");
    }

    /// The other half of the mesh rule: with a gateway configured the head is handed over **byte
    /// for byte** — no rewritten `Host`, no stripped path — because the far node's absolute
    /// redirects are built from what it reads here.
    #[tokio::test]
    async fn a_mesh_host_reaches_the_gateway_with_its_head_untouched() {
        const REQUEST: &[u8] =
            b"GET /api/x?y=1 HTTP/1.1\r\nHost: nosh.laptop-b.n.adi\r\nAccept: */*\r\n\r\n";

        // Port 0: the OS picks a free one, so a test never collides with a live service.
        let gateway = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = gateway.local_addr().unwrap();
        let received = tokio::spawn(async move {
            let (mut sock, _) = gateway.accept().await.unwrap();
            let mut buf = Vec::new();
            sock.read_to_end(&mut buf).await.unwrap();
            buf
        });

        let router = Arc::new(Router::new(
            &[route("app.adi", None, "127.0.0.1:9")],
            Some(addr),
        ));
        let (mut probe, front) = tokio::io::duplex(16 * 1024);
        let demand = Demand::default();
        let served = tokio::spawn(async move { handle(front, &router, &demand).await });

        probe.write_all(REQUEST).await.unwrap();
        probe.shutdown().await.unwrap();
        served.await.unwrap().expect("handled");

        assert_eq!(
            received.await.unwrap(),
            REQUEST,
            "the gateway must see the original head, host and path included",
        );
    }

    #[test]
    fn a_host_two_services_share_is_carved_and_one_owned_end_to_end_is_not() {
        let dashboard = Router::new(
            &[
                route("nosh.adi", None, "127.0.0.1:8010"),
                route("nosh.adi", Some("/api"), "127.0.0.1:8011"),
            ],
            None,
        );
        assert!(dashboard.host_is_carved("nosh.adi"));
        assert!(dashboard.host_is_carved("NOSH.adi:8080"), "same key rules");
        assert!(
            !dashboard.host_is_carved("other.adi"),
            "not a host we route"
        );
        // The pre-prefix shape: one service, whole host, splice it whole.
        assert!(!router().host_is_carved("app.test"));
    }

    #[test]
    fn forcing_close_replaces_every_reuse_header_and_keeps_the_rest_byte_for_byte() {
        let head = b"POST /api/x HTTP/1.1\r\nHost: nosh.adi\r\nConnection: keep-alive\r\n\
                     Keep-Alive: timeout=5\r\nContent-Length: 2\r\n\r\nhi";
        assert_eq!(
            force_connection_close(head),
            b"POST /api/x HTTP/1.1\r\nHost: nosh.adi\r\nContent-Length: 2\r\n\
              Connection: close\r\n\r\nhi"
                .to_vec(),
            "the request line, the other headers and the early body all survive",
        );
    }

    #[test]
    fn forcing_close_adds_the_header_when_the_client_never_sent_one() {
        assert_eq!(
            force_connection_close(b"GET / HTTP/1.1\r\nHost: nosh.adi\r\n\r\n"),
            b"GET / HTTP/1.1\r\nHost: nosh.adi\r\nConnection: close\r\n\r\n".to_vec(),
        );
        // Field-name case and padding are the client's business, not a reason to miss the header.
        assert_eq!(
            force_connection_close(
                b"GET / HTTP/1.1\r\nHost: n.adi\r\nCONNECTION :  keep-alive\r\n\r\n"
            ),
            b"GET / HTTP/1.1\r\nHost: n.adi\r\nConnection: close\r\n\r\n".to_vec(),
        );
    }

    /// A head that never ended is not one to edit — better the old behaviour than a mangled head.
    #[test]
    fn forcing_close_leaves_an_unterminated_head_alone() {
        let partial = b"GET / HTTP/1.1\r\nHost: nosh.adi\r\n";
        assert_eq!(force_connection_close(partial), partial.to_vec());
    }

    #[test]
    fn an_upgrade_is_recognised_from_either_header() {
        assert!(is_upgrade_request(
            b"GET /api/ws HTTP/1.1\r\nHost: n.adi\r\nUpgrade: websocket\r\n\r\n"
        ));
        assert!(is_upgrade_request(
            b"GET /api/ws HTTP/1.1\r\nHost: n.adi\r\nConnection: keep-alive, Upgrade\r\n\r\n"
        ));
        assert!(!is_upgrade_request(
            b"GET /api/x HTTP/1.1\r\nHost: n.adi\r\nConnection: keep-alive\r\n\r\n"
        ));
    }

    /// Spin up a fake upstream that answers with `response`, proxy one request to it, and hand back
    /// the bytes each side saw: `(what the upstream read, what the client read)`.
    async fn proxied(
        router: Router,
        request: &[u8],
        response: &'static [u8],
    ) -> (Vec<u8>, Vec<u8>) {
        let upstream = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = upstream.local_addr().unwrap();
        let received = tokio::spawn(async move {
            let (mut sock, _) = upstream.accept().await.unwrap();
            // The whole request, not just its head: a real backend answers only once it holds the
            // body, and that ordering is precisely what the splice has to get right.
            let mut req = read_head(&mut sock).await.unwrap();
            let want = head_end(&req).unwrap_or(req.len()) + content_length(&req).unwrap_or(0);
            while req.len() < want {
                let mut chunk = [0u8; 4096];
                let n = sock.read(&mut chunk).await.unwrap();
                assert_ne!(n, 0, "upstream hit EOF at {} of {want} bytes", req.len());
                req.extend_from_slice(&chunk[..n]);
            }
            sock.write_all(response).await.unwrap();
            sock.shutdown().await.unwrap();
            req
        });

        let router = Arc::new(Router::new(
            &router
                .routes
                .iter()
                .map(|r| ResolvedRoute {
                    service: r.service.clone(),
                    host: r.host.clone(),
                    path: r.path.clone(),
                    upstream: addr,
                })
                .collect::<Vec<_>>(),
            None,
        ));
        let (mut probe, front) = tokio::io::duplex(16 * 1024);
        let demand = Demand::default();
        let served = tokio::spawn(async move { handle(front, &router, &demand).await });
        probe.write_all(request).await.unwrap();
        // One request and no more, so the splice's client half sees an end and the task can finish.
        probe.shutdown().await.unwrap();
        let mut answered = Vec::new();
        probe.read_to_end(&mut answered).await.unwrap();
        served.await.unwrap().expect("handled");
        (received.await.unwrap(), answered)
    }

    /// A plain answer, for the tests that only care what the upstream was sent.
    const OK: &[u8] = b"HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n";

    /// `Content-Length` off a head, so the fake upstream knows how much body to wait for.
    fn content_length(head: &[u8]) -> Option<usize> {
        String::from_utf8_lossy(head)
            .split("\r\n")
            .take_while(|line| !line.is_empty())
            .filter_map(|line| line.split_once(':'))
            .find(|(name, _)| name.trim().eq_ignore_ascii_case("content-length"))
            .and_then(|(_, value)| value.trim().parse().ok())
    }

    fn carved_host() -> Router {
        Router::new(
            &[
                route("nosh.adi", None, "127.0.0.1:1"),
                route("nosh.adi", Some("/api"), "127.0.0.1:2"),
            ],
            None,
        )
    }

    /// The regression this exists for: a page fetched over keep-alive used to send its `/api` calls
    /// down the same connection, where the splice handed them to the frontend that served `/` — and
    /// the dashboard reported its backend down while the backend was up and one path away.
    #[tokio::test]
    async fn on_a_carved_host_the_upstream_is_told_to_close_so_the_next_request_reroutes() {
        let (received, _) = proxied(
            carved_host(),
            b"GET / HTTP/1.1\r\nHost: nosh.adi\r\nConnection: keep-alive\r\n\r\n",
            OK,
        )
        .await;
        assert_eq!(
            received,
            b"GET / HTTP/1.1\r\nHost: nosh.adi\r\nConnection: close\r\n\r\n".to_vec(),
        );
    }

    /// The deadlock the splice ordering exists to avoid. The response-head rewrite waits on the
    /// upstream, so running it *before* the splice stranded every request whose body did not fit in
    /// the bytes [`read_head`] had already taken: the rest sat unread in the client socket, the
    /// upstream waited out its `Content-Length`, and the head being waited for could never arrive.
    /// A body under ~1 KB rode along in that first read and worked, which is why only long writes —
    /// saving a full draft — hung, and why the rest of a dashboard looked healthy.
    #[tokio::test]
    async fn a_carved_host_carries_a_body_larger_than_the_first_read() {
        let body = "x".repeat(8 * 1024);
        let request = format!(
            "POST /api/save HTTP/1.1\r\nHost: nosh.adi\r\nContent-Length: {}\r\n\r\n{body}",
            body.len()
        );
        let (received, answered) = proxied(carved_host(), request.as_bytes(), OK).await;
        assert!(
            received.ends_with(body.as_bytes()),
            "upstream got {} body bytes, not {}",
            received.len() - head_end(&received).unwrap_or(0),
            body.len(),
        );
        assert!(
            answered.starts_with(b"HTTP/1.1 200 OK"),
            "no response reached the client"
        );
    }

    /// The other side of the same rule: a host one service owns keeps its keep-alive, because every
    /// request on that connection was going to the same place regardless.
    #[tokio::test]
    async fn a_host_owned_end_to_end_still_gets_its_connection_spliced_whole() {
        const REQUEST: &[u8] =
            b"GET / HTTP/1.1\r\nHost: app.test\r\nConnection: keep-alive\r\n\r\n";
        let (received, _) = proxied(router(), REQUEST, OK).await;
        assert_eq!(received, REQUEST.to_vec());
    }

    /// The half the fix actually turns on. Telling the upstream to close is only a request — Bun,
    /// which every dashboard here runs on, keeps the connection open regardless — so the client is
    /// told in the response head, and it is the client that decides whether request two comes down
    /// this socket or a fresh one the front door gets to route.
    #[tokio::test]
    async fn the_client_is_told_the_connection_ends_even_when_the_upstream_keeps_it_alive() {
        // A Bun-shaped answer: no `Connection` header at all, and the socket left open.
        const RESPONSE: &[u8] =
            b"HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nContent-Length: 2\r\n\r\nhi";
        let (_, answered) = proxied(
            carved_host(),
            b"GET / HTTP/1.1\r\nHost: nosh.adi\r\nConnection: keep-alive\r\n\r\n",
            RESPONSE,
        )
        .await;
        assert_eq!(
            answered,
            b"HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nContent-Length: 2\r\n\
              Connection: close\r\n\r\nhi"
                .to_vec(),
            "status line, headers and body intact; only the connection header added",
        );
    }

    /// `100 Continue` comes before the response it introduces and says nothing about the connection,
    /// so it goes through untouched and the real head behind it is the one marked.
    #[tokio::test]
    async fn an_interim_response_passes_through_and_the_real_one_is_marked() {
        const RESPONSE: &[u8] = b"HTTP/1.1 100 Continue\r\n\r\n\
                                  HTTP/1.1 204 No Content\r\n\r\n";
        let (_, answered) = proxied(
            carved_host(),
            b"POST /api/x HTTP/1.1\r\nHost: nosh.adi\r\nExpect: 100-continue\r\n\r\n",
            RESPONSE,
        )
        .await;
        assert_eq!(
            answered,
            b"HTTP/1.1 100 Continue\r\n\r\n\
              HTTP/1.1 204 No Content\r\nConnection: close\r\n\r\n"
                .to_vec(),
        );
    }

    /// A model-backed `/api` call, a dev server compiling its first page, a long upload: each keeps
    /// the upstream silent for longer than a client may be. Held to [`READ_TIMEOUT`], the wait for
    /// the response head ends every one of them with an empty reply.
    ///
    /// The clock is paused and both ends are in memory, so the wait is virtual and nothing races:
    /// the runtime moves time on only once every task is parked.
    #[tokio::test(start_paused = true)]
    async fn a_response_head_slower_than_the_request_head_timeout_still_reaches_the_client() {
        const RESPONSE: &[u8] = b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok";
        let thinking = READ_TIMEOUT * 3;

        let (mut upstream, mut from_upstream) = tokio::io::duplex(1024);
        let (mut to_client, mut client) = tokio::io::duplex(1024);
        let answering = tokio::spawn(async move {
            tokio::time::sleep(thinking).await;
            upstream.write_all(RESPONSE).await.unwrap();
        });

        let asked = tokio::time::Instant::now();
        let (status, written) =
            forward_closing_response_head_status(&mut from_upstream, &mut to_client)
                .await
                .expect("a slow answer is still an answer");
        assert!(asked.elapsed() >= thinking, "the head was waited for");
        answering.await.unwrap();

        drop(to_client);
        let mut answered = Vec::new();
        client.read_to_end(&mut answered).await.unwrap();
        assert_eq!(status, Some(200));
        assert_eq!(
            answered,
            b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok".to_vec(),
        );
        assert_eq!(written, answered.len() as u64);
    }

    /// What the client is sent of an answer that arrives in two reads. `None` when it is still
    /// waited for after that: the upstream leaves its socket open, as Bun does whatever it is told.
    async fn passed_on(first: &str, second: &str) -> Option<String> {
        let (mut upstream, mut from_upstream) = tokio::io::duplex(2 * MAX_HEAD);
        let (mut to_client, mut client) = tokio::io::duplex(2 * MAX_HEAD);
        let answering = async {
            upstream.write_all(first.as_bytes()).await.unwrap();
            // The paused clock moves on once this has been read.
            tokio::time::sleep(Duration::from_millis(1)).await;
            upstream.write_all(second.as_bytes()).await.unwrap();
        };
        let forwarding = tokio::time::timeout(
            READ_TIMEOUT,
            forward_closing_response_head(&mut from_upstream, &mut to_client),
        );
        let (forwarded, ()) = tokio::join!(forwarding, answering);
        forwarded.ok()?.expect("forwarded");

        drop(to_client);
        let mut answered = String::new();
        client.read_to_string(&mut answered).await.unwrap();
        Some(answered)
    }

    /// Where one read ends and the next begins is chance. When an interim head comes first, the blank
    /// line that ends the real one can be cut in two, and a search that starts over with the second
    /// read never finds it.
    #[tokio::test(start_paused = true)]
    async fn an_answer_is_passed_on_wherever_its_head_is_split() {
        const ANSWER: &str = "HTTP/1.1 100 Continue\r\n\r\n\
                              HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok";
        const PASSED_ON: &str = "HTTP/1.1 100 Continue\r\n\r\n\
                                 HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\
                                 Connection: close\r\n\r\nok";
        for at in 1..ANSWER.len() - "ok".len() {
            let (first, second) = ANSWER.split_at(at);
            let answered = passed_on(first, second).await;
            assert_eq!(answered.as_deref(), Some(PASSED_ON), "split at {at}");
        }
    }

    /// [`MAX_HEAD`] is no limit here. A client that is not told to close sends its next request down
    /// this socket, whichever service that one is for.
    #[tokio::test(start_paused = true)]
    async fn a_response_head_longer_than_a_request_head_may_be_is_marked_too() {
        // The blank line begins under the cap and ends over it.
        let under = MAX_HEAD - 2;
        let long = format!("{:x<under$}", "HTTP/1.1 200 OK\r\nX-Long: ");
        let answered = passed_on(&format!("{long}\r\n"), "\r\n").await;
        assert!(answered == Some(format!("{long}\r\nConnection: close\r\n\r\n")));
    }

    /// What [`READ_TIMEOUT`] is for: a client that opens a socket and never sends a request head
    /// must not hold its task. The outer timeout is only there so that a front door which waits
    /// forever fails this test instead of hanging it.
    #[tokio::test(start_paused = true)]
    async fn a_client_that_never_sends_its_request_head_is_still_given_up_on() {
        let (_silent, front) = tokio::io::duplex(1024);
        let router = Router::new(&[], None);
        let demand = Demand::default();

        let gave_up = tokio::time::timeout(READ_TIMEOUT * 2, handle(front, &router, &demand))
            .await
            .expect("a silent client is dropped once the read timeout has passed");
        assert_eq!(
            gave_up.expect_err("no request ever arrived").to_string(),
            "timed out reading request head",
        );
    }

    /// What a client reads back when `request` is all it sends before it closes its half. It has to
    /// get to send all of it, whatever the answer.
    async fn answer_to<F>(
        serve: impl FnOnce(tokio::io::DuplexStream) -> F,
        request: &[u8],
    ) -> String
    where
        F: Future<Output = anyhow::Result<()>>,
    {
        let (client, front) = tokio::io::duplex(16 * 1024);
        let (mut reading, mut writing) = tokio::io::split(client);
        let asking = async {
            writing.write_all(request).await?;
            writing.shutdown().await
        };
        let mut answer = String::new();
        let (served, asked, read) =
            tokio::join!(serve(front), asking, reading.read_to_string(&mut answer));
        served.expect("handled");
        asked.expect("hung up on while it was sending");
        read.unwrap();
        answer
    }

    /// A liveness check or an unused preconnect (see [`read_head`]), not a malformed request. The
    /// access log is off in a test, so the answer stands in for the `UNKNOWN /` record that would
    /// come with it.
    #[tokio::test]
    async fn a_connection_closed_without_a_byte_is_not_answered() {
        let (router, demand) = (Router::new(&[], None), Demand::default());
        let answer = answer_to(|front| handle(front, &router, &demand), b"").await;
        assert_eq!(answer, "", "nothing was asked");
    }

    #[tokio::test]
    async fn the_https_redirect_does_not_answer_a_connection_closed_without_a_byte() {
        let answer = answer_to(|front| handle_redirect_https(front, 443), b"").await;
        assert_eq!(answer, "", "nothing was asked");
    }

    /// Whoever sent anything at all did ask, and is told what was wrong with it.
    #[tokio::test]
    async fn a_request_that_names_no_host_is_still_refused() {
        let (router, demand) = (Router::new(&[], None), Demand::default());
        for request in [&b"GET / HTTP/1.1\r\nAccept: */*\r\n\r\n"[..], b"G"] {
            for answer in [
                answer_to(|front| handle(front, &router, &demand), request).await,
                answer_to(|front| handle_redirect_https(front, 443), request).await,
            ] {
                assert!(
                    answer.starts_with("HTTP/1.1 400 Bad Request\r\n"),
                    "{:?} got: {}",
                    String::from_utf8_lossy(request),
                    &answer[..answer.len().min(64)]
                );
            }
        }
    }

    /// A service that answers a request with its own name and the head it read, and then waits for
    /// the next one, unless that head tells it to close.
    async fn keep_alive_service(name: &'static str) -> SocketAddr {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            while let Ok((mut sock, _)) = listener.accept().await {
                tokio::spawn(async move {
                    let mut pending = Vec::new();
                    loop {
                        let Some(end) = head_end(&pending) else {
                            if sock.read_buf(&mut pending).await.unwrap_or(0) == 0 {
                                return;
                            }
                            continue;
                        };
                        let head = String::from_utf8(pending.drain(..end).collect()).unwrap();
                        let said = format!("{name} read {head}");
                        let answer = format!(
                            "HTTP/1.1 200 OK\r\nContent-Length: {}\r\n\r\n{said}",
                            said.len()
                        );
                        sock.write_all(answer.as_bytes()).await.unwrap();
                        if head.contains("\r\nConnection: close\r\n") {
                            // Closed with bytes unread, the socket would be reset and could take the
                            // answer with it.
                            let _ = sock.shutdown().await;
                            let _ = tokio::io::copy(&mut sock, &mut tokio::io::sink()).await;
                            return;
                        }
                    }
                });
            }
        });
        addr
    }

    /// `nosh.adi` as a dashboard has it, with both of its services up.
    async fn dashboard() -> Router {
        let page = keep_alive_service("page").await.to_string();
        let api = keep_alive_service("api").await.to_string();
        Router::new(
            &[
                route("nosh.adi", None, &page),
                route("nosh.adi", Some("/api"), &api),
            ],
            None,
        )
    }

    /// A request to `nosh.adi` whose head is `size` bytes long, most of them a cookie.
    fn request_of(size: usize) -> String {
        const START: &str = "GET / HTTP/1.1\r\nHost: nosh.adi\r\nCookie: c=";
        const END: &str = "\r\nConnection: keep-alive\r\n\r\n";
        let cookie = "x".repeat(size - START.len() - END.len());
        format!("{START}{cookie}{END}")
    }

    /// A client may send its next request without waiting for the answer to this one. On a host two
    /// services share it must not reach the service this one was for, however long the head of this
    /// one is: the client is to find the connection closed, and ask again on another.
    #[tokio::test]
    async fn the_request_behind_a_long_head_is_not_answered_by_the_wrong_service() {
        const NEXT: &str = "GET /api/things HTTP/1.1\r\nHost: nosh.adi\r\n\r\n";
        let (router, demand) = (dashboard().await, Demand::default());
        let ask = async |request: String| {
            answer_to(|front| handle(front, &router, &demand), request.as_bytes()).await
        };
        for size in [1024, 16 * 1024 + 1, 20 * 1024, MAX_HEAD] {
            let answer = ask(request_of(size) + NEXT).await;
            assert!(answer.contains("page read GET / HTTP/1.1\r\n"), "{size}");
            assert!(!answer.contains("read GET /api"), "{size}: {answer}");
            let answer = ask(NEXT.to_string()).await;
            assert!(answer.contains("api read GET /api/things"), "{answer}");
        }
    }

    /// Past the cap there is no telling what else the head says, so on such a host the request goes
    /// no further.
    #[tokio::test]
    async fn a_head_past_the_cap_is_refused_on_a_host_two_services_share() {
        let (router, demand) = (dashboard().await, Demand::default());
        let request = request_of(4 * MAX_HEAD);
        let answer = answer_to(|front| handle(front, &router, &demand), request.as_bytes()).await;
        assert!(
            answer.starts_with("HTTP/1.1 431 Request Header Fields Too Large\r\n"),
            "got: {}",
            &answer[..answer.len().min(64)]
        );
    }

    /// An upgrade belongs to one service for good, so neither rule is for it. Taken for any other
    /// request, it would have its frames held back: after a `101`, the rewrite of the response head
    /// waits for the head of the real answer.
    #[tokio::test]
    async fn an_upgrade_goes_through_behind_a_long_cookie_and_past_the_cap() {
        const ANSWER: &[u8] = b"HTTP/1.1 101 Switching Protocols\r\n\r\nthe first frame";
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap().to_string();
        let router = Router::new(
            &[
                route("nosh.adi", None, &addr),
                route("nosh.adi", Some("/api"), &addr),
            ],
            None,
        );
        let demand = Demand::default();
        let long = "x".repeat(20 * 1024);
        let request = format!(
            "GET /api/ws HTTP/1.1\r\nHost: nosh.adi\r\nCookie: {long}\r\n\
             Connection: Upgrade\r\nUpgrade: websocket\r\nX-After: {long}\r\n\r\n"
        );
        assert!(request.len() > MAX_HEAD);

        let (mut page, front) = tokio::io::duplex(request.len());
        page.write_all(request.as_bytes()).await.unwrap();
        let talk = async {
            let (mut service, _) = listener.accept().await.unwrap();
            let mut asked = vec![0; request.len()];
            service.read_exact(&mut asked).await.unwrap();
            assert!(asked == request.as_bytes(), "the head arrives as it was");
            service.write_all(ANSWER).await.unwrap();
            let mut answered = vec![0; ANSWER.len()];
            page.read_exact(&mut answered).await.unwrap();
            assert_eq!(answered, ANSWER);
        };
        tokio::select! {
            _ = handle(front, &router, &demand) => panic!("both ends are still open"),
            talked = tokio::time::timeout(READ_TIMEOUT, talk) => talked.expect("held back"),
        }
    }

    /// Where one service owns the host nothing hangs on the rest of the head. The service may well
    /// take a longer one than the front door reads, so it is the one to say.
    #[tokio::test]
    async fn a_head_past_the_cap_is_passed_on_whole_on_a_host_one_service_owns() {
        let page = keep_alive_service("page").await.to_string();
        let router = Router::new(&[route("nosh.adi", None, &page)], None);
        let demand = Demand::default();
        let request = request_of(4 * MAX_HEAD);
        let answer = answer_to(|front| handle(front, &router, &demand), request.as_bytes()).await;
        assert!(
            answer.ends_with(&format!("\r\n\r\npage read {request}")),
            "got: {}",
            &answer[..answer.len().min(64)]
        );
    }

    /// A long address pushes `Host` past the cap, or half of it. Half a host is none, and may be the
    /// name of another service.
    #[tokio::test]
    async fn a_head_past_the_cap_is_refused_when_its_host_is_behind_it() {
        const HOST: &str = "Host: nosh.adi";
        let page = keep_alive_service("page").await.to_string();
        let router = Router::new(&[route("nosh.a", None, &page)], None);
        let demand = Demand::default();
        for read in 0..=HOST.len() {
            let address = "x".repeat(MAX_HEAD - read - "GET / HTTP/1.1\r\n".len());
            let request = format!("GET /{address} HTTP/1.1\r\n{HOST}\r\nAccept: */*\r\n\r\n");
            assert!(request[MAX_HEAD - read..].starts_with(HOST));
            for answer in [
                answer_to(|front| handle(front, &router, &demand), request.as_bytes()).await,
                answer_to(
                    |front| handle_redirect_https(front, 443),
                    request.as_bytes(),
                )
                .await,
            ] {
                assert!(
                    answer.starts_with("HTTP/1.1 431 Request Header Fields Too Large\r\n"),
                    "with {read} bytes of {HOST:?} read, got: {}",
                    &answer[..answer.len().min(64)]
                );
            }
        }
    }

    /// A host owned end to end is spliced whole in both directions — the response reaches the client
    /// exactly as the upstream wrote it, keep-alive and all.
    #[tokio::test]
    async fn a_host_owned_end_to_end_has_its_response_left_alone() {
        const RESPONSE: &[u8] = b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nhi";
        let (_, answered) = proxied(
            router(),
            b"GET / HTTP/1.1\r\nHost: app.test\r\nConnection: keep-alive\r\n\r\n",
            RESPONSE,
        )
        .await;
        assert_eq!(answered, RESPONSE.to_vec());
    }

    /// An upgrade is the one connection that legitimately belongs to a single upstream for its
    /// lifetime — closing it after the handshake would break every WebSocket a dashboard opens.
    #[tokio::test]
    async fn a_websocket_upgrade_on_a_carved_host_keeps_its_head_verbatim() {
        const REQUEST: &[u8] = b"GET /api/ws HTTP/1.1\r\nHost: nosh.adi\r\n\
                                 Connection: Upgrade\r\nUpgrade: websocket\r\n\r\n";
        const SWITCHING: &[u8] = b"HTTP/1.1 101 Switching Protocols\r\n\
                                   Upgrade: websocket\r\nConnection: Upgrade\r\n\r\n";
        let (received, answered) = proxied(carved_host(), REQUEST, SWITCHING).await;
        assert_eq!(
            received,
            REQUEST.to_vec(),
            "the handshake goes up untouched"
        );
        assert_eq!(
            answered,
            SWITCHING.to_vec(),
            "and comes back with its `Connection: Upgrade` intact",
        );
    }

    /// A closed loopback port, so a test can be certain nothing answers there.
    ///
    /// Bound and dropped rather than guessed: a hardcoded "surely free" port is exactly the guess
    /// that collides with something live on a busy machine.
    async fn nothing_listening() -> SocketAddr {
        let taken = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = taken.local_addr().unwrap();
        drop(taken);
        addr
    }

    /// The front door's half of the on-demand policy: the request wakes the service, and while it
    /// is coming up the visitor is told so — rather than being shown the `502` that would send them
    /// looking for a service that is down.
    #[tokio::test]
    async fn a_request_for_a_stopped_on_demand_service_wakes_it_and_holds_the_page() {
        let upstream = nothing_listening().await;
        let router = Arc::new(Router::new(
            &[named_route(
                "watch",
                "watch.adi",
                None,
                &upstream.to_string(),
            )],
            None,
        ));
        let demand = Arc::new(Demand::default());
        // The supervisor's end: registering is what makes the service wakeable.
        let mut supervised = demand.register("watch", Some("watch.adi".to_string()));

        let (mut probe, front) = tokio::io::duplex(16 * 1024);
        let served = {
            let demand = Arc::clone(&demand);
            tokio::spawn(async move { handle(front, &router, &demand).await })
        };
        probe
            .write_all(b"GET / HTTP/1.1\r\nHost: watch.adi\r\n\r\n")
            .await
            .unwrap();
        let mut response = String::new();
        probe.read_to_string(&mut response).await.unwrap();
        served.await.unwrap().expect("handled");

        assert!(
            response.starts_with("HTTP/1.1 503 Service Unavailable\r\n"),
            "got: {}",
            &response[..response.len().min(64)]
        );
        assert!(response.contains("Retry-After:"), "and says when to retry");
        assert!(response.contains("Starting this service"), "{response}");
        // The supervisor was told, which is what actually starts the process.
        tokio::time::timeout(Duration::from_millis(100), supervised.wait_for_activity())
            .await
            .expect("the request reached the supervisor");
    }

    /// The same thing on a **split install**, which is how every machine with a `routes_only` front
    /// door is set up: this hive supervises nothing, so it cannot start the service itself. It must
    /// still hold the page and leave the request where the hive that owns the process will find it
    /// — the alternative is the `502` that made the on-demand policy look broken.
    #[tokio::test]
    async fn a_front_door_that_supervises_nothing_asks_the_hive_that_does() {
        let dir = std::env::temp_dir().join(format!(
            "adi-hive-proxy-split-{}-{:?}",
            std::process::id(),
            std::thread::current().id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("a scratch dir");
        let (state, wake) = (dir.join("demand.json"), dir.join("wake.json"));
        // What the other hive published: it supervises `watch` on demand, and it is stopped.
        std::fs::write(&state, br#"{"watch":"idle-stopped"}"#).expect("seed the state file");

        let upstream = nothing_listening().await;
        let router = Arc::new(Router::new(
            &[named_route(
                "watch",
                "watch.adi",
                None,
                &upstream.to_string(),
            )],
            None,
        ));
        let demand = Arc::new(Demand::new(Some(state), Some(wake.clone())));
        demand.absorb();

        let (mut probe, front) = tokio::io::duplex(16 * 1024);
        let served = {
            let demand = Arc::clone(&demand);
            tokio::spawn(async move { handle(front, &router, &demand).await })
        };
        probe
            .write_all(b"GET / HTTP/1.1\r\nHost: watch.adi\r\n\r\n")
            .await
            .unwrap();
        let mut response = String::new();
        probe.read_to_string(&mut response).await.unwrap();
        served.await.unwrap().expect("handled");

        assert!(
            response.starts_with("HTTP/1.1 503 Service Unavailable\r\n"),
            "got: {}",
            &response[..response.len().min(64)]
        );
        assert!(response.contains("Starting this service"), "{response}");
        let asked = crate::shared::read(&wake);
        assert!(
            asked["watch.adi"].wake.is_some(),
            "the request has to reach the other hive: {asked:?}"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Nothing changes for a service the hive does not supervise on demand: a dead upstream is
    /// still a `502`, which is what says "this service exists and is down" rather than "wait".
    #[tokio::test]
    async fn a_dead_upstream_that_is_not_on_demand_is_still_a_bad_gateway() {
        let upstream = nothing_listening().await;
        let router = Arc::new(Router::new(
            &[named_route("web", "web.adi", None, &upstream.to_string())],
            None,
        ));
        let demand = Demand::default();
        let (mut probe, front) = tokio::io::duplex(16 * 1024);
        let served = tokio::spawn(async move { handle(front, &router, &demand).await });
        probe
            .write_all(b"GET / HTTP/1.1\r\nHost: web.adi\r\n\r\n")
            .await
            .unwrap();
        let mut response = String::new();
        probe.read_to_string(&mut response).await.unwrap();
        served.await.unwrap().expect("handled");

        assert!(
            response.starts_with("HTTP/1.1 502 Bad Gateway\r\n"),
            "got: {}",
            &response[..response.len().min(64)]
        );
    }

    /// Once it is up it is an ordinary service: proxied byte for byte, and every request restamping
    /// the activity that keeps it from being stopped under the visitor.
    #[tokio::test]
    async fn an_on_demand_service_that_is_up_is_proxied_and_stamped() {
        const RESPONSE: &[u8] = b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nhi";
        let upstream = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = upstream.local_addr().unwrap();
        tokio::spawn(async move {
            let (mut sock, _) = upstream.accept().await.unwrap();
            let _ = read_head(&mut sock).await;
            sock.write_all(RESPONSE).await.unwrap();
            sock.shutdown().await.unwrap();
        });

        let router = Arc::new(Router::new(
            &[named_route("watch", "watch.adi", None, &addr.to_string())],
            None,
        ));
        let demand = Arc::new(Demand::default());
        let mut supervised = demand.register("watch", Some("watch.adi".to_string()));
        let (mut probe, front) = tokio::io::duplex(16 * 1024);
        let served = {
            let demand = Arc::clone(&demand);
            tokio::spawn(async move { handle(front, &router, &demand).await })
        };
        probe
            .write_all(b"GET / HTTP/1.1\r\nHost: watch.adi\r\n\r\n")
            .await
            .unwrap();
        probe.shutdown().await.unwrap();
        let mut answered = Vec::new();
        probe.read_to_end(&mut answered).await.unwrap();
        served.await.unwrap().expect("handled");

        assert_eq!(answered, RESPONSE.to_vec(), "the upstream's own answer");
        tokio::time::timeout(Duration::from_millis(100), supervised.wait_for_activity())
            .await
            .expect("a proxied request stamps the activity too");
    }

    /// A connection to `watch.adi`, which this hive supervises on demand, with `service` playing the
    /// upstream: the visitor's end, the supervisor's, and the proxy between them.
    ///
    /// For tests on a paused clock, so neither side may wait on a timer while bytes are in the
    /// kernel: the runtime sees nothing to do then, and jumps straight to the timer.
    async fn visiting<F>(
        service: impl FnOnce(TcpStream) -> F + Send + 'static,
    ) -> (
        tokio::io::DuplexStream,
        crate::demand::Handle,
        tokio::task::JoinHandle<anyhow::Result<()>>,
    )
    where
        F: Future<Output = ()> + Send + 'static,
    {
        let upstream = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = upstream.local_addr().unwrap();
        tokio::spawn(async move {
            let (sock, _) = upstream.accept().await.unwrap();
            service(sock).await;
        });

        let router = Router::new(
            &[named_route("watch", "watch.adi", None, &addr.to_string())],
            None,
        );
        let demand = Arc::new(Demand::default());
        let supervised = demand.register("watch", Some("watch.adi".to_string()));
        let (visitor, front) = tokio::io::duplex(16 * 1024);
        let served = tokio::spawn(async move { handle(front, &router, &demand).await });
        (visitor, supervised, served)
    }

    /// A page with a live-reload WebSocket is one connection for as long as its tab is open. While
    /// only its handshake counted, the dev server behind it was stopped under the page an hour
    /// later, and started again when the page reconnected.
    #[tokio::test(start_paused = true)]
    async fn a_connection_held_open_keeps_its_on_demand_service_in_use() {
        const REQUEST: &[u8] = b"GET /hmr HTTP/1.1\r\nHost: watch.adi\r\n\
                                 Connection: Upgrade\r\nUpgrade: websocket\r\n\r\n";
        const SWITCHING: &[u8] = b"HTTP/1.1 101 Switching Protocols\r\n\
                                   Upgrade: websocket\r\nConnection: Upgrade\r\n\r\n";
        let (mut page, mut supervised, served) = visiting(|mut sock| async move {
            let mut request = vec![0; REQUEST.len()];
            sock.read_exact(&mut request).await.unwrap();
            sock.write_all(SWITCHING).await.unwrap();
            // Past the handshake, whatever the page says comes back to it.
            let (mut said, mut answer) = sock.split();
            let _ = tokio::io::copy(&mut said, &mut answer).await;
        })
        .await;
        page.write_all(REQUEST).await.unwrap();
        let mut switched = vec![0; SWITCHING.len()];
        page.read_exact(&mut switched).await.unwrap();
        assert_eq!(switched, SWITCHING);
        // The one request there is. Seen here, so whatever is seen later came from a beat.
        tokio::time::timeout(Duration::from_millis(1), supervised.wait_for_activity())
            .await
            .expect("the handshake is a request");

        tokio::time::sleep(DEFAULT_IDLE_STOP).await;
        assert!(
            tokio::time::timeout(Duration::from_millis(1), supervised.wait_for_activity())
                .await
                .is_err(),
            "an open connection is not another request"
        );
        let idle = supervised.idle_for();
        assert!(
            idle < KEEP_ALIVE_BEAT * 2,
            "idle for {idle:?}, with the page still open"
        );

        // And an hour of beats has not cost the connection anything, in either direction.
        page.write_all(b"still here").await.unwrap();
        let mut echoed = [0; 10];
        page.read_exact(&mut echoed).await.unwrap();
        assert_eq!(&echoed, b"still here");
        drop(page);
        served.await.unwrap().expect("handled");
    }

    /// A client may keep a socket the service has hung up on until it next looks at it, which in a
    /// connection pool can be never, and such a socket must not keep a service running that nobody is
    /// using.
    #[tokio::test(start_paused = true)]
    async fn a_socket_the_service_has_hung_up_on_does_not_keep_it_in_use() {
        const REQUEST: &[u8] = b"GET / HTTP/1.1\r\nHost: watch.adi\r\n\r\n";
        let (mut pooled, mut supervised, served) = visiting(|mut sock| async move {
            let mut request = vec![0; REQUEST.len()];
            sock.read_exact(&mut request).await.unwrap();
            sock.write_all(OK).await.unwrap();
        })
        .await;
        pooled.write_all(REQUEST).await.unwrap();
        let mut answered = Vec::new();
        pooled.read_to_end(&mut answered).await.unwrap();
        assert_eq!(answered, OK);

        tokio::time::sleep(DEFAULT_IDLE_STOP).await;
        assert!(!served.is_finished(), "the client still has its end open");
        assert!(supervised.idle_for() >= DEFAULT_IDLE_STOP);
        drop(pooled);
        served.await.unwrap().expect("handled");
    }

    /// A stuck service does not hang up on a visitor who has given up on it, so its end of the
    /// connection stays open for as long as the process lives. Counted as use, that would keep off
    /// the idle stop, and with it the fresh process the next visitor needs.
    #[tokio::test(start_paused = true)]
    async fn a_visitor_who_has_left_does_not_keep_a_stuck_service_in_use() {
        const REQUEST: &[u8] = b"GET / HTTP/1.1\r\nHost: watch.adi\r\n\r\n";
        let (taken, request_taken) = tokio::sync::oneshot::channel();
        let (mut visitor, mut supervised, served) = visiting(|mut sock| async move {
            let mut request = vec![0; REQUEST.len()];
            sock.read_exact(&mut request).await.unwrap();
            taken.send(()).unwrap();
            std::future::pending::<()>().await;
        })
        .await;
        visitor.write_all(REQUEST).await.unwrap();
        // No time may pass before this, or the clock could get ahead of the connection.
        request_taken.await.expect("the service has the request");

        tokio::time::sleep(DEFAULT_IDLE_STOP).await;
        let idle = supervised.idle_for();
        assert!(
            idle < KEEP_ALIVE_BEAT * 2,
            "idle for {idle:?}, with the visitor still waiting"
        );

        drop(visitor);
        tokio::time::sleep(DEFAULT_IDLE_STOP).await;
        assert!(!served.is_finished(), "the service still has its end open");
        let idle = supervised.idle_for();
        assert!(
            idle >= DEFAULT_IDLE_STOP,
            "idle for {idle:?}, with nobody there"
        );
    }

    /// The same visitor in the middle of an upload cannot be seen to leave, because the service has
    /// not taken what they sent before that. So an upload is use while some of it goes through,
    /// however slowly, and not after that.
    #[tokio::test(start_paused = true)]
    async fn an_upload_is_use_only_while_the_service_takes_it() {
        use tokio::time::Instant;

        let (mut to_service, mut service) = tokio::io::duplex(1024);
        let beat = std::cell::Cell::new(Instant::now());
        let mut upload = tokio::io::repeat(b'x');
        let uploading = copy_keeping_alive(&mut upload, &mut to_service, || {
            beat.set(Instant::now());
        });
        let serving = async {
            let started = Instant::now();
            while started.elapsed() < KEEP_ALIVE_BEAT * 10 {
                service.read_exact(&mut [0; 1024]).await.unwrap();
                tokio::time::sleep(Duration::from_millis(100)).await;
            }
            let quiet = beat.get().elapsed();
            assert!(quiet < KEEP_ALIVE_BEAT * 2, "no beat for {quiet:?}");

            tokio::time::sleep(DEFAULT_IDLE_STOP).await;
            let quiet = beat.get().elapsed();
            assert!(quiet >= DEFAULT_IDLE_STOP, "a beat {quiet:?} ago");
        };
        tokio::select! {
            _ = uploading => unreachable!("there is always more to upload"),
            () = serving => {}
        }
    }

    /// The name a request lands on, which is what the front door wakes. It follows the same
    /// longest-prefix rule the routing does — on a carved host the `/api` request belongs to the
    /// backend, and waking the frontend for it would start the wrong process.
    #[test]
    fn the_matched_service_is_the_one_the_route_picked() {
        let dashboard = Router::new(
            &[
                named_route("nosh/frontend", "nosh.adi", None, "127.0.0.1:8010"),
                named_route("nosh/backend", "nosh.adi", Some("/api"), "127.0.0.1:8011"),
            ],
            Some("127.0.0.1:8099".parse().unwrap()),
        );
        let matched = |host, target| dashboard.matched_service(host, target);
        assert_eq!(
            matched("nosh.adi", "/").map(|m| m.service),
            Some("nosh/frontend")
        );
        assert_eq!(
            matched("NOSH.adi:8080", "/api/things").map(|m| m.service),
            Some("nosh/backend")
        );
        // And the key those two go by outside this process keeps them apart: one host, two routes,
        // so a wake for the API is not a wake for the page around it.
        assert_eq!(
            matched("nosh.adi", "/").map(|m| m.route_key()),
            Some("nosh.adi".to_string())
        );
        assert_eq!(
            matched("NOSH.adi:8080", "/api/things").map(|m| m.route_key()),
            Some("nosh.adi/api".to_string())
        );
        assert_eq!(matched("nothing.adi", "/").map(|m| m.service), None);
        assert_eq!(
            matched("app.laptop-b.n.adi", "/").map(|m| m.service),
            None,
            "a remote node's service is not ours to start"
        );
    }

    #[test]
    fn error_page_is_self_contained() {
        let page = error_page(502, "Bad Gateway", "No upstream.");
        assert!(page.starts_with("<!doctype html>"));
        assert!(page.contains("502"));
        assert!(page.contains("Bad Gateway"));
        assert!(!page.contains("http://"), "no external refs");
    }

    #[tokio::test]
    async fn serve_tls_mints_on_demand_for_any_adi_depth_and_refuses_outside_names() {
        use rustls::pki_types::pem::PemObject as _;
        use rustls::pki_types::{CertificateDer, ServerName};
        use tokio_rustls::TlsConnector;

        let dir = std::env::temp_dir().join(format!(
            "adi-hive-tls-sni-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let _ = std::fs::remove_dir_all(&dir);

        // Start with only `app.adi` configured and no mesh nodes listed at all.
        let ready = crate::tls::prepare(&dir, &["app.adi".into()], None).expect("initial tls");
        let acceptor = TlsAcceptor::from(ready.config);
        let (_route_tx, route_rx) = watch::channel(Arc::new(Router::new(&[], None)));
        let demand = Arc::new(Demand::new(None, None));

        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(serve_tls(listener, acceptor, route_rx, demand));

        let mut roots = rustls::RootCertStore::empty();
        let ca_pem = std::fs::read(&ready.ca_path).expect("read ca");
        for cert in CertificateDer::pem_slice_iter(&ca_pem) {
            roots.add(cert.expect("parse ca")).expect("add ca");
        }
        let client_cfg = rustls::ClientConfig::builder_with_provider(Arc::new(
            rustls::crypto::ring::default_provider(),
        ))
        .with_safe_default_protocol_versions()
        .unwrap()
        .with_root_certificates(roots)
        .with_no_client_auth();
        let connector = TlsConnector::from(Arc::new(client_cfg));

        let handshake = |host: &'static str| {
            let connector = connector.clone();
            async move {
                let tcp = TcpStream::connect(addr).await.expect("connect");
                let name = ServerName::try_from(host).expect("server name");
                connector.connect(name, tcp).await
            }
        };

        for host in [
            "app.adi",
            "grafana.adi",
            "admin.nosh.adi",
            "hetzner-nosh.n.adi",
            "app.hetzner-nosh.n.adi",
            "app.nosh.hetzner-nosh.n.adi",
            "deep.sub.service.hetzner-nosh.n.adi",
            "localhost",
            "127.0.0.53",
        ] {
            assert!(
                handshake(host).await.is_ok(),
                "{host} should verify against the local CA via on-demand SNI or base fallback"
            );
        }

        // Repeat a host to exercise the in-memory cache hit path.
        assert!(handshake("app.nosh.hetzner-nosh.n.adi").await.is_ok());

        assert!(
            handshake("example.com").await.is_err(),
            "outside domain must never be minted or accepted"
        );

        server.abort();
        let _ = std::fs::remove_dir_all(&dir);
    }
}
