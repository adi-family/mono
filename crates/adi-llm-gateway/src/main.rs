//! adi-llm-gateway — the endpoint every model client on this machine is pointed at.
//!
//! A thin shell over [`adi_llm_gateway`]: this file owns the socket and the port it is bound to;
//! every forwarding decision is the library's. Foreground process, owned by the hive supervisor,
//! which is what publishes it as `llm.adi` and restarts it when it dies.

use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::sync::Arc;
use std::time::Duration;

use adi_llm_gateway::config::{self, Settings};
use adi_llm_gateway::journal::{Journal, Retention};
use adi_llm_gateway::proxy::Gateway;
use tokio::net::TcpListener;
use tracing::{info, warn};

/// Loopback only. The front door is what gives this a name and a route; an endpoint that forwards
/// whatever it is handed, with whatever credential it is handed, is not one to bind on a LAN
/// address by accident.
const BIND_IP: IpAddr = IpAddr::V4(Ipv4Addr::LOCALHOST);

/// How long shutdown waits for the journal to catch up. Long enough for a queue of rows, short
/// enough that a supervisor's `SIGTERM` is never the thing that has to escalate to `SIGKILL`.
const FLUSH_TIMEOUT: Duration = Duration::from_secs(2);

/// How long the accept loop waits after a failed `accept`. The usual cause is a process out of
/// descriptors, and what a loop that went straight back would do then depends on the system. Linux
/// leaves the connection queued, so it would fail on the same one over and over at full speed.
/// macOS throws the connection away, so it would lose every client in the queue within a moment.
const ACCEPT_ERROR_BACKOFF: Duration = Duration::from_millis(100);

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    // launchd starts a service with 256 descriptors, and here one streamed answer holds two of
    // them for minutes.
    let fd_limit = adi_osext::raise_fd_limit();
    init_tracing();

    let settings = Arc::new(Settings::load()?);
    // Before the listener: a gateway that cannot write its journal is just a proxy, and starting
    // one silently is how a day of traffic goes unrecorded.
    let journal = Journal::open(Retention {
        max_rows: settings.journal_max_rows,
        max_age_days: settings.journal_max_age_days,
    })?;
    let gateway = Gateway::new(Arc::clone(&settings), journal.clone())?;

    let addr = SocketAddr::new(BIND_IP, port()?);
    let listener = TcpListener::bind(addr).await?;
    // The journal's limits are said here, before the first pass deletes anything: a config file
    // written by an older build has neither key, so this line is the only place its defaults show.
    info!(
        %addr,
        providers = ?settings.prefixes(),
        journal_max_rows = settings.journal_max_rows,
        journal_max_age_days = settings.journal_max_age_days,
        fd_limit,
        "adi-llm-gateway listening"
    );
    // Loud on purpose. An operator reading this log after a model started behaving oddly should
    // find out here, on line two, that the prompts are not the ones their clients sent.
    if settings.placeholders.enabled {
        warn!(
            default_mode = %settings.placeholders.default_mode,
            "placeholder substitution is ENABLED — prompts are rewritten before they leave this \
             machine; it is experimental and loses to prompt caching (see the placeholders module)"
        );
    }

    let shutdown = adi_osext::shutdown_signal();
    tokio::pin!(shutdown);
    loop {
        tokio::select! {
            // The shutdown first: while every `accept` fails at once, a random pick could leave it
            // unread for several pauses in a row.
            biased;
            () = &mut shutdown => {
                journal.flush(FLUSH_TIMEOUT);
                info!("shutting down");
                return Ok(());
            }
            accepted = listener.accept() => match accepted {
                Ok((stream, peer)) => {
                    let gateway = gateway.clone();
                    tokio::spawn(async move {
                        if let Err(e) = gateway.handle(stream, peer).await {
                            warn!(%peer, error = %e, "connection failed");
                        }
                    });
                }
                // One failed accept is not a reason to stop serving the ones that follow.
                Err(e) => {
                    warn!(error = %e, "accept failed");
                    tokio::time::sleep(ACCEPT_ERROR_BACKOFF).await;
                }
            },
        }
    }
}

/// The port to bind: the argument, else `$PORT` as the supervisor sets it, else the lease this
/// service holds in the ports registry.
///
/// The last case is what makes a hand-started copy land on the same port as the supervised one —
/// `reserve` is idempotent per `(service, key)`, so it returns the existing lease rather than a
/// new port.
fn port() -> anyhow::Result<u16> {
    if let Some(arg) = std::env::args().nth(1) {
        return arg
            .parse()
            .map_err(|_| anyhow::anyhow!("{arg:?} is not a port number"));
    }
    if let Ok(from_env) = std::env::var("PORT")
        && let Ok(port) = from_env.parse()
    {
        return Ok(port);
    }
    Ok(adi_ports_manager::Ports::new().reserve(config::SERVICE, config::PORT_KEY)?)
}

/// Logs to stdout for the supervisor to capture, at `info` unless `RUST_LOG` says otherwise —
/// the same defaults every other supervised adi service uses.
fn init_tracing() {
    let filter = tracing_subscriber::EnvFilter::try_from_default_env()
        .unwrap_or_else(|_| tracing_subscriber::EnvFilter::new("info"));
    use tracing_subscriber::prelude::*;
    tracing_subscriber::registry()
        .with(
            tracing_subscriber::fmt::layer()
                .with_target(false)
                .with_filter(filter),
        )
        .with(adi_events::diagnostics::DiagnosticLayer::new(
            adi_events::Events::open(),
            "adi-llm-gateway",
        ))
        .init();
}
