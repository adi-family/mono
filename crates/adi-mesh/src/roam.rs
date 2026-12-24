//! Following this machine across networks: re-publishing its ticket, getting the pool off the
//! relay and out of its backoff, and noticing a UDP socket that did not survive, when the network
//! under a long-lived daemon changes.
//!
//! The daemon binds one endpoint for the whole life of the process (the control panel's, which is
//! days), and the gateway keeps one pooled connection per peer for as long as it stays open. Both
//! were fine until the laptop changed Wi-Fi: observed 2026-10-20, a move from `192.168.0.x` to
//! `192.168.1.x` (and IPv6 appearing) left `/api/mesh` publishing the old LAN address with no IPv6,
//! and the pooled connection to a node riding the relay at ~180–360 KB/s — while a freshly bound
//! endpoint on the same network hole-punched direct, over both families, in half a second. The
//! only cure was restarting `adi-app`.
//!
//! ## What iroh already does, and why it is not enough
//!
//! iroh 1.0.3 watches the network itself: its socket actor runs `netwatch`'s interface monitor
//! (a route socket on macOS, netlink on Linux, `NotifyUnicastIpAddressChange` and
//! `NotifyRouteChange` on Windows), and on a major change it closes its UDP sockets and binds each
//! again (the vendored `netwatch` keeps trying if that fails, see `vendor/netwatch/ADI-PATCH.md`),
//! re-checks the relay, re-runs its address discovery and tells every peer's state actor to
//! re-hole-punch *inside* the existing connection. It re-tries the hole-punch every minute while a
//! connection has no fast direct path. So this module rebinds nothing and watches no OS API of its
//! own — that would be a second monitor, per platform, racing the first.
//!
//! What iroh does not do is anything outside the endpoint: the published ticket is ours, written
//! once, and in the field the in-place re-hole-punch on a days-old connection did not bring the
//! direct path back where a new connection did. Nor does it say when a socket stays closed. So
//! this module adds the four things that were missing, and nothing else:
//!
//! 1. **The ticket follows the address.** [`Endpoint::watch_addr`] is iroh's own answer to "what
//!    are my addresses now", fed by that monitor *and* by its periodic re-discovery — so it moves
//!    even on a change the interface monitor missed. Every settled change is re-published.
//! 2. **Relay-only connections from before a move are retired.** [`RECYCLE_GRACE`] after the direct
//!    addresses change, every pooled connection that is still relay-only and was dialled before the
//!    change is dropped from the pool ([`Gateway::retire_relayed`]), and the next request dials
//!    fresh. The grace is iroh's chance to fix it in place first; a connection that went direct in
//!    the meantime is left alone.
//! 3. **Dials that failed before a move stop counting.** The pool refuses a peer it could not dial,
//!    for up to half a minute at a time, and while this machine is offline that is every peer it is
//!    asked for. Observed 2026-12-14: one was still refused 24 s after the direct addresses had
//!    changed. So a move clears the backoff ([`Gateway::clear_backoff`]), and the next request
//!    dials. When the move was the network going away, the backoff merely starts over.
//! 4. **A UDP socket that stayed closed is reported.** Observed 2026-12-20: binding the IPv4 socket
//!    again hit `AddrInUse`, and the mesh ran over the relay alone for 5.5 hours, under a ticket
//!    whose direct addresses nothing answered, until the next major change happened to bind it.
//!    The vendored `netwatch` now tries again about every half second, so a socket that is still
//!    closed after minutes usually means that something keeps its port. This module warns once
//!    ([`watch_udp`]) and tells the daemon's owner, who can start a new daemon on another port
//!    ([`crate::Daemon::udp_dead`]).
//!
//! ## Why a signal plus a slow sweep, rather than either alone
//!
//! The address watch is a signal, so recovery starts within seconds of a move instead of on a
//! timer. But it only sees *this* side move: a node that changed networks, or an in-place
//! hole-punch that wedged for a reason nobody detected, changes nothing here. So every
//! [`SWEEP_INTERVAL`] the same retirement runs for connections that have been relay-only for at
//! least that long. A peer that genuinely cannot be reached directly — both ends behind symmetric
//! NATs, a browser — costs one handshake over the relay per interval, and only while it is in use.
//!
//! [`Endpoint::network_change`] is also called on a move. iroh documents it as harmless when it
//! already noticed; when the change reached us through re-discovery instead of the monitor, it is
//! what gets the monitor to look again. Looking is all it does: if the interfaces are as they were,
//! nothing follows, so it does not get a closed socket bound again.
//!
//! The browser client (`adi-mesh-client`) needs none of this: it is relay-only by construction and
//! its websocket reconnects itself. The iOS viewer (`adi-mesh-ffi`) already throws its whole pool
//! away on every foregrounding.
//!
//! ## How a dead socket is told from a quiet one
//!
//! iroh does not say that a socket is closed, but it counts what it sends: every byte given to an
//! open socket, whether or not the OS then found a route for it. So a count that stands still is a
//! closed socket, or one that was given nothing. A socket is dead when its count stood still over
//! [`DEAD_AFTER`] samples, [`LIVENESS_INTERVAL`] apart, in which the relay's moved. The relay is
//! the witness that this machine was online; when that is silent too, nothing has been learnt.
//!
//! What keeps a healthy socket from being given nothing is iroh's address discovery: it asks the
//! relays for this machine's public address over UDP, and never lets half a minute pass without a
//! datagram, peers or no peers. Only a relay whose name stops resolving, while the connection to
//! it lives on, silences that.
//!
//! Discovery runs over IPv4 wherever there is an IPv4 address, but over IPv6 only if a relay has
//! one too. So IPv4 is the socket that is judged, and IPv6 only on a machine without IPv4. The two
//! are never added up: they are bound, and lost, one by one — on 2026-12-20 only IPv4 was — and
//! the IPv6 count would hide that, for every attempt at a peer's IPv6 address moves it, even on a
//! network without IPv6. The price is that an IPv6 socket lost beside a working IPv4 one goes
//! unreported.
//!
//! A count that never left zero is not judged. iroh has had no use for that socket on this
//! machine — no relay has an address of its kind — and the next daemon's would be as quiet.

use std::net::SocketAddr;
use std::pin::pin;
use std::sync::Arc;
use std::time::Duration;

use iroh::metrics::SocketMetrics;
use iroh::{Endpoint, EndpointAddr, Watcher as _};
use tokio::sync::watch;
use tokio::time::{Instant, MissedTickBehavior};
use tracing::{debug, info, warn};

use crate::gateway::{Gateway, WakeDetector};
use crate::ticket;

/// How long the address has to stay put before it counts as the new one. Interfaces come up in
/// steps — a v4 lease, then v6 router advertisements, then iroh's own discovery reporting the
/// public mapping — and each step moves the address once.
const SETTLE: Duration = Duration::from_secs(2);

/// How long after a move iroh gets to re-hole-punch the existing connections before the
/// relay-only ones are retired. Its own retry interval is five seconds; this is a few of them.
const RECYCLE_GRACE: Duration = Duration::from_secs(15);

/// How often relay-only connections are retired with no move to prompt it, and how long one has
/// to have been pooled to qualify. See the module docs for why this exists at all.
const SWEEP_INTERVAL: Duration = Duration::from_secs(10 * 60);

/// How often to check for a wall-clock vs monotonic-clock jump indicating the machine just woke
/// from sleep (so iroh looks at the interfaces again, and the pool drops stale pre-sleep
/// connections even when the LAN IP did not change across sleep).
const WAKE_CHECK_INTERVAL: Duration = Duration::from_secs(5);

/// How often the endpoint's traffic is sampled to tell whether its UDP socket still works. Twice
/// the longest a healthy one is silent, so no sample of one comes up empty.
const LIVENESS_INTERVAL: Duration = Duration::from_secs(60);

/// How many samples of a silent UDP socket beside a busy relay make that socket dead. More than
/// one, because the owner's cure cuts every stream in flight.
const DEAD_AFTER: u32 = 3;

/// Publish this machine's ticket, and keep it — and the pool — current as the network changes,
/// until `shutdown` flips or the endpoint closes.
///
/// `first` is the address the ticket starts from: the daemon waits for a home relay before it
/// calls this, so the first ticket is reachable off the LAN. `udp_dead` is kept at whether the
/// endpoint has lost its UDP socket.
pub async fn follow(
    endpoint: Endpoint,
    first: EndpointAddr,
    gateway: Arc<Gateway>,
    udp_dead: watch::Sender<bool>,
    shutdown: watch::Receiver<bool>,
) {
    // [`crate::Daemon::stop`] clears the ticket before it waits for this task, so a ticket written
    // after the signal would advertise a daemon that is gone. Hence the check here, and `biased`.
    if *shutdown.borrow() {
        return;
    }
    let mut published = first;
    publish(&published);
    let mut addrs = endpoint.watch_addr();
    let mut next = Recycle::periodic(Instant::now());
    let wake = WakeDetector::new();
    let mut wake_tick = tokio::time::interval(WAKE_CHECK_INTERVAL);
    wake_tick.set_missed_tick_behavior(MissedTickBehavior::Delay);
    // Consume the immediate first tick so the loop starts waiting one interval from now.
    wake_tick.tick().await;
    let mut watching_udp = pin!(watch_udp(&endpoint, &udp_dead, LIVENESS_INTERVAL));
    // A second receiver for the `select!` to wait on, so the arms below can still read the first.
    let mut stopping = shutdown.clone();
    loop {
        tokio::select! {
            biased;
            // `.map`: the guard `wait_for` returns is not `Send`, and the arms below await.
            _ = async { stopping.wait_for(|stop| *stop).await.map(|_| ()) } => return,
            () = &mut watching_udp => return,
            _ = wake_tick.tick() => {
                if let Some(jump) = wake.check() {
                    let retired = gateway.retire_all();
                    info!(
                        retired,
                        jump_secs = jump.as_secs(),
                        "roam: system wake detected; retired pooled connections and refreshing network"
                    );
                    endpoint.network_change().await;
                    next = Recycle::after_move(Instant::now());
                }
            }
            changed = addrs.updated() => {
                if changed.is_err() {
                    debug!("roam: the endpoint is gone; nothing left to follow");
                    return;
                }
                // Drain the burst: keep taking updates until one `SETTLE` passes without any.
                while let Ok(Ok(_)) = tokio::time::timeout(SETTLE, addrs.updated()).await {}
                let current = addrs.get();
                if current == published || *shutdown.borrow() {
                    continue;
                }
                let now = Instant::now();
                if moved(&published, &current) {
                    info!(addrs = ?current.addrs, "roam: this machine's direct addresses changed");
                    gateway.clear_backoff();
                    endpoint.network_change().await;
                    next = Recycle::after_move(now);
                }
                publish(&current);
                published = current;
            }
            () = tokio::time::sleep_until(next.at) => {
                let retired = gateway.retire_relayed(next.dialled_before);
                if retired > 0 {
                    info!(retired, "roam: retired relay-only connections; the next request re-dials");
                }
                next = Recycle::periodic(Instant::now());
            }
        }
    }
}

/// Did the direct (IP) half of the address change? A relay-only change — a new home relay — is
/// re-published but is not a move: it says nothing about the paths to peers.
fn moved(before: &EndpointAddr, after: &EndpointAddr) -> bool {
    !before.ip_addrs().eq(after.ip_addrs())
}

/// The next retirement: when it runs, and the dial time a connection must predate to go.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct Recycle {
    at: Instant,
    dialled_before: Instant,
}

impl Recycle {
    /// The slow sweep: [`SWEEP_INTERVAL`] from `now`, for connections at least that old by then.
    fn periodic(now: Instant) -> Self {
        Self {
            at: now + SWEEP_INTERVAL,
            dialled_before: now,
        }
    }

    /// After a move at `now`: [`RECYCLE_GRACE`] from it, for every connection dialled before it.
    /// Replaces whatever was scheduled — a second move inside the grace pushes it out, and its
    /// later cut-off covers everything the first one would have.
    fn after_move(now: Instant) -> Self {
        Self {
            at: now + RECYCLE_GRACE,
            dialled_before: now,
        }
    }
}

/// Sample `endpoint` every `interval`, and keep `udp_dead` at whether its UDP socket has died.
/// Never returns.
async fn watch_udp(endpoint: &Endpoint, udp_dead: &watch::Sender<bool>, interval: Duration) {
    let mut liveness = Liveness::new(Sent::by(endpoint));
    loop {
        tokio::time::sleep(interval).await;
        report(udp_dead, liveness.observe(Sent::by(endpoint)));
    }
}

/// Set `udp_dead` to `dead`, and log it if that is news.
fn report(udp_dead: &watch::Sender<bool>, dead: bool) {
    if !udp_dead.send_if_modified(|was| std::mem::replace(was, dead) != dead) {
        return;
    }
    if dead {
        warn!(
            "roam: the mesh's UDP socket is dead: it sends nothing while the relay carries \
             traffic. Peers it reached directly are on the relay until it can bind its port again \
             or the mesh is restarted"
        );
    } else {
        info!("roam: the mesh's UDP socket sends again");
    }
}

/// How many bytes an endpoint has sent since it was bound.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct Sent {
    /// Over the UDP socket that is judged — one of the two, never their sum.
    udp: u64,
    relay: u64,
}

impl Sent {
    fn by(endpoint: &Endpoint) -> Self {
        let has_ipv4 = endpoint.addr().ip_addrs().any(SocketAddr::is_ipv4);
        Self::read(&endpoint.metrics().socket, has_ipv4)
    }

    /// iroh counts what it gave to an open socket, even if the OS then refused it.
    fn read(socket: &SocketMetrics, has_ipv4: bool) -> Self {
        let udp = if has_ipv4 {
            &socket.send_ipv4
        } else {
            &socket.send_ipv6
        };
        Self {
            udp: udp.get(),
            relay: socket.send_relay.get(),
        }
    }
}

/// Tells a dead UDP socket from a quiet one, a [`Sent`] at a time.
#[derive(Debug)]
struct Liveness {
    last: Sent,
    /// Samples since UDP last sent anything in which the relay did.
    silent: u32,
}

impl Liveness {
    fn new(first: Sent) -> Self {
        Self {
            last: first,
            silent: 0,
        }
    }

    /// Take the next sample, and say whether the socket is dead.
    fn observe(&mut self, now: Sent) -> bool {
        // `!=` and not `>`: a move can change which socket is judged, and the count starts over
        // for the other one.
        if now.udp != self.last.udp {
            self.silent = 0;
        } else if now.udp > 0 && now.relay > self.last.relay {
            self.silent += 1;
        }
        self.last = now;
        self.silent >= DEAD_AFTER
    }
}

/// Encode and publish `addr` as this machine's ticket.
fn publish(addr: &EndpointAddr) {
    match ticket::encode(addr) {
        Ok(token) => {
            if let Err(e) = ticket::publish(&token) {
                warn!(error = %e, "could not persist this machine's ticket");
            }
            info!(ticket = %token, "share this ticket with a peer to reach this machine");
        }
        Err(e) => warn!(error = %e, "could not encode this machine's ticket"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn addr(id: iroh::EndpointId, ips: &[&str]) -> EndpointAddr {
        ips.iter().fold(EndpointAddr::new(id), |addr, ip| {
            addr.with_ip_addr(ip.parse().expect("socket addr"))
        })
    }

    /// The observed move: a new LAN address, and IPv6 appearing.
    #[test]
    fn a_new_lan_address_is_a_move() {
        let id = iroh::SecretKey::generate().public();
        let before = addr(id, &["192.168.0.121:51000"]);
        let after = addr(id, &["192.168.1.221:51000", "[2a00:d180::1]:51001"]);
        assert!(moved(&before, &after));
        assert!(!moved(&after, &after.clone()), "the same set is not a move");
    }

    #[test]
    fn a_relay_change_alone_is_not_a_move() {
        let id = iroh::SecretKey::generate().public();
        let before = addr(id, &["192.168.1.221:51000"]);
        let relay: iroh::RelayUrl = "https://relay.example.com".parse().expect("url");
        let after = before.clone().with_relay_url(relay);
        assert_ne!(before, after, "it is still re-published");
        assert!(!moved(&before, &after));
    }

    /// What [`Liveness`] says to each of `samples`, given as (UDP, relay) totals, after `first`.
    fn verdicts<const N: usize>(first: (u64, u64), samples: [(u64, u64); N]) -> [bool; N] {
        let sent = |(udp, relay)| Sent { udp, relay };
        let mut liveness = Liveness::new(sent(first));
        samples.map(|sample| liveness.observe(sent(sample)))
    }

    /// The observed failure: the rebind fails, UDP never sends another byte, the relay carries on.
    #[test]
    fn udp_silent_beside_a_busy_relay_is_dead_on_the_third_sample() {
        assert_eq!(
            verdicts((9, 1), [(9, 2), (9, 3), (9, 4), (9, 5)]),
            [false, false, true, true]
        );
    }

    /// Offline, or with nothing to say: the socket has not been put to the test.
    #[test]
    fn silence_on_both_is_not_death() {
        assert_eq!(verdicts((9, 1), [(9, 1); 5]), [false; 5]);
        assert_eq!(
            verdicts((9, 1), [(9, 2), (9, 2), (9, 3), (9, 3), (9, 4)]),
            [false, false, false, false, true],
            "nor does it make up for the samples that did test it"
        );
    }

    #[test]
    fn any_udp_progress_starts_the_count_over() {
        assert_eq!(
            verdicts((8, 1), [(8, 2), (8, 3), (9, 4), (9, 5), (9, 6), (9, 7)]),
            [false, false, false, false, false, true]
        );
        assert_eq!(
            verdicts((8, 1), [(8, 2), (8, 3), (8, 4), (9, 5)]),
            [false, false, true, false],
            "a socket that a later network change rebound is alive again"
        );
    }

    /// iroh has no use for the socket: no relay with an IPv4 address, say. Calling it dead would
    /// have the owner restart the daemon again and again, each time to the same silence.
    #[test]
    fn udp_that_never_sent_anything_is_not_dead() {
        assert_eq!(
            verdicts((0, 1), [(0, 2), (0, 3), (0, 4), (0, 5)]),
            [false; 4]
        );
    }

    /// The observed failure again: only the IPv4 socket was lost, and the IPv6 one goes on being
    /// given what is meant for peers that have an IPv6 address.
    #[test]
    fn a_working_ipv6_socket_does_not_hide_a_dead_ipv4_one() {
        let socket = SocketMetrics::default();
        socket.send_ipv4.inc_by(900);
        let mut liveness = Liveness::new(Sent::read(&socket, true));
        let verdicts: [bool; 3] = std::array::from_fn(|_| {
            socket.send_ipv6.inc_by(100);
            socket.send_relay.inc_by(10);
            liveness.observe(Sent::read(&socket, true))
        });
        assert_eq!(verdicts, [false, false, true]);
    }

    /// Moving from IPv4 to an IPv6-only network leaves the IPv4 socket silent for good reason.
    #[test]
    fn without_an_ipv4_address_it_is_ipv6_that_is_judged() {
        let socket = SocketMetrics::default();
        socket.send_ipv4.inc_by(900);
        let mut liveness = Liveness::new(Sent::read(&socket, true));
        let mut sample = |ipv6: u64| {
            socket.send_ipv6.inc_by(ipv6);
            socket.send_relay.inc_by(10);
            liveness.observe(Sent::read(&socket, false))
        };
        assert_eq!([100; 4].map(&mut sample), [false; 4]);
        assert_eq!([0; 3].map(&mut sample), [false, false, true]);
    }

    /// One warning per death, not one a minute.
    #[test]
    fn a_verdict_is_reported_only_when_it_changes() {
        let (udp_dead, mut owner) = watch::channel(false);
        let mut news = |dead| {
            report(&udp_dead, dead);
            let changed = owner.has_changed().expect("the sender is alive");
            (changed, *owner.borrow_and_update())
        };
        assert_eq!(news(false), (false, false));
        assert_eq!(news(true), (true, true));
        assert_eq!(news(true), (false, true));
        assert_eq!(news(false), (true, false));
    }

    /// What the counters mean is up to iroh, so here they are a real endpoint's. A dial that nobody
    /// answers sends in bursts, a second and more apart: the silence after one raises the owner's
    /// flag, and the next one lowers it.
    #[tokio::test]
    async fn the_owner_is_told_when_an_endpoint_falls_silent_and_when_it_sends_again() {
        let endpoint = Endpoint::builder(iroh::endpoint::presets::Minimal)
            .clear_ip_transports()
            .bind_addr("127.0.0.1:0")
            .expect("a loopback address")
            .portmapper_config(iroh::endpoint::PortmapperConfig::Disabled)
            .bind()
            .await
            .expect("bind a loopback endpoint");
        let nobody = std::net::UdpSocket::bind("127.0.0.1:0").expect("bind the peer");
        let peer = EndpointAddr::new(iroh::SecretKey::generate().public())
            .with_ip_addr(nobody.local_addr().expect("the peer's address"));
        // There is no relay here, so what one would carry is counted by hand.
        let relaying = async {
            loop {
                endpoint.metrics().socket.send_relay.inc();
                tokio::time::sleep(Duration::from_millis(1)).await;
            }
        };
        let (udp_dead, mut owner) = watch::channel(false);
        let told = async {
            for dead in [true, false] {
                let news = owner.wait_for(|now| *now == dead).await;
                news.expect("the sender is alive");
            }
        };
        tokio::select! {
            () = told => {}
            () = watch_udp(&endpoint, &udp_dead, Duration::from_millis(5)) => unreachable!(),
            () = relaying => unreachable!(),
            dialled = endpoint.connect(peer, b"adi/test") => panic!("nobody answers: {dialled:?}"),
            () = tokio::time::sleep(Duration::from_secs(30)) => panic!("the owner was not told"),
        }
    }

    #[test]
    fn a_move_retires_sooner_and_covers_everything_dialled_before_it() {
        let now = Instant::now();
        let after = Recycle::after_move(now);
        assert!(after.at < Recycle::periodic(now).at);
        assert_eq!(after.dialled_before, now);
        assert_eq!(after.at - now, RECYCLE_GRACE);
    }

    /// The periodic cut-off is the sweep's own start, so by the time it runs a retired
    /// connection has been pooled for at least one whole interval.
    #[test]
    fn the_periodic_sweep_only_takes_connections_older_than_an_interval() {
        let now = Instant::now();
        let sweep = Recycle::periodic(now);
        assert_eq!(sweep.at - sweep.dialled_before, SWEEP_INTERVAL);
    }
}
