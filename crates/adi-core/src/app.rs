//! The adi control panel (`adi-app`) as an ADI service: an **unprivileged** per-user
//! `LaunchAgent`, so the on/off toggle can start and stop it — and the in-process mesh it
//! runs — with no password. The root front door ([`crate::dns`]) stays always-on and just
//! proxies `app.adi` to this agent's port, which both sides take from the ports manager so
//! they always agree.

use std::net::{Ipv4Addr, SocketAddr, TcpStream};
use std::path::PathBuf;
use std::time::Duration;

use adi_config::{Config, Flavor};
use adi_events::{Events, Lag};
use adi_ports_manager::Ports;

use crate::dns::sibling_binary;
use crate::paths;
use crate::service::Service;
use crate::status::DaemonStatus;

pub(crate) fn label() -> String {
    Flavor::current().label("control-panel")
}

/// The ports-manager lease the agent binds and the front door proxies to.
const PORT_SERVICE: &str = "app";
const PORT_KEY: &str = "http";

/// Fallback if the ports manager can't hand out a lease.
const DEFAULT_PORT: u16 = 8090;

/// How long the running-probe waits for a TCP connect before deciding it's down.
const PROBE_TIMEOUT: Duration = Duration::from_millis(300);

/// How long the oldest undelivered event may wait before event delivery is called late. The
/// dispatcher polls once a second and drains two hundred a tick, so two minutes is not a backlog
/// being worked through.
const DISPATCH_LATE_AFTER_SECS: u64 = 120;

/// The longest that an event waits for triggers this machine cannot start: the ten minutes of
/// `HOLD_FOR` in `adi_triggers`, the half minute between two attempts, and what the last of them
/// takes. Time in which adi-app was not running or this machine slept is not in those ten minutes,
/// so an event that is older than this can still be on hold.
const LONGEST_HOLD_SECS: u64 = 12 * 60;

/// The two loops inside the panel that everything waiting depends on, read from what they leave
/// on disk: the await scheduler's heartbeat and the event dispatcher's cursors.
///
/// A listening port says the process exists. It said so for eleven hours on 2026-11-24 while
/// neither loop did: nothing woke, no event was delivered, and this report was green.
struct Loops {
    scheduler: adi_agents::awaits::Scheduler,
    dispatch: Option<Lag>,
    /// The dispatcher's other cursor, which does not wait for triggers. Read only when the first is
    /// late: where an older adi-app has left none, its lag is a scan of the whole log.
    observer: Option<Lag>,
    now: u64,
}

/// How long the oldest event past a cursor has waited, when that is too long.
fn overdue(lag: Option<Lag>, now: u64) -> Option<u64> {
    lag?.waiting_secs(now)
        .filter(|waiting| *waiting > DISPATCH_LATE_AFTER_SECS)
}

impl Loops {
    fn read() -> Self {
        Self::of(Config::open(), adi_config::now_unix())
    }

    fn of(config: Config, now: u64) -> Self {
        let events = Events::with_config(config.clone());
        let dispatch = events.lag(adi_triggers::SUBSCRIBER).ok();
        let observer = overdue(dispatch, now).and_then(|_| events.lag(adi_triggers::OBSERVER).ok());
        Self {
            scheduler: adi_agents::awaits::Awaits::with_config(config).scheduler(),
            dispatch,
            observer,
            now,
        }
    }

    /// The liveness number for a healthy panel: "awaits ticked 1s ago".
    fn note(&self) -> Option<String> {
        let age = self.scheduler.age(self.now)?;
        (!self.scheduler.stalled(self.now)).then(|| {
            format!(
                "awaits ticked {} ago",
                adi_agents::awaits::duration_words(age)
            )
        })
    }

    fn problems(&self) -> Vec<String> {
        let mut problems = Vec::new();
        if self.scheduler.stalled(self.now) {
            problems.push(self.scheduler.describe(self.now));
        }
        problems.extend(self.delivery_problem());
        problems
    }

    /// What is wrong with event delivery, and what to do about it.
    ///
    /// While this machine cannot start a trigger, the dispatcher holds the event on purpose. A
    /// restart does not end that, and the new process no longer knows which triggers have had the
    /// event. So it is advised only when this cannot be a hold: when the observer waits too, which
    /// it never does for a trigger, or when the event has waited for too long. An adi-app from
    /// before the observer had a cursor holds nothing, and the missing cursor reads as one that
    /// waits.
    fn delivery_problem(&self) -> Option<String> {
        let waiting = overdue(self.dispatch, self.now)?;
        let backlog = format!(
            "{} undelivered, the oldest for {}",
            self.dispatch?.behind,
            adi_agents::awaits::duration_words(waiting)
        );
        let check = "Check free disk space and memory, and the limits on processes and open files";
        let observer_waits = overdue(self.observer, self.now).is_some();
        if !observer_waits && waiting <= LONGEST_HOLD_SECS {
            return Some(format!(
                "event triggers are on hold: {backlog} — this machine cannot start some of them \
                 (see `adi-mono logs list`), and after ten minutes those miss the event. {check}: \
                 triggers go on by themselves once these allow it, and a restart of adi-app would \
                 deliver the event again to those that have started already"
            ));
        }
        let idle = if observer_waits {
            "event trigger and no await on an event"
        } else {
            "event trigger"
        };
        Some(format!(
            "event delivery has stopped: {backlog} — no {idle} fires. {check}, and if they are \
             fine restart adi-app"
        ))
    }
}

/// The control panel's stable port: reserve it (idempotent) so it exists, falling back to
/// [`DEFAULT_PORT`]. Shared with the front-door route via the same `(service, key)` lease.
#[must_use]
pub fn port() -> u16 {
    Ports::new()
        .reserve(PORT_SERVICE, PORT_KEY)
        .unwrap_or(DEFAULT_PORT)
}

/// The already-reserved port without allocating one (a read; `None` if never reserved).
fn reserved_port() -> Option<u16> {
    Ports::new().get(PORT_SERVICE, PORT_KEY).ok().flatten()
}

/// The bundled `adi-app`, resolved as a sibling of the running executable (overridable via `ADI_APP_BIN`).
fn binary_path() -> String {
    sibling_binary("adi-app", "ADI_APP_BIN")
}

/// The adi control-panel service (`adi.app.*`). Zero-sized; all state is in launchd + the
/// ports registry.
#[derive(Debug, Default, Clone, Copy)]
pub struct App;

#[allow(clippy::unused_self)]
impl App {
    #[must_use]
    pub fn new() -> Self {
        Self
    }
}

impl Service for App {
    fn id(&self) -> &'static str {
        "app"
    }
    fn name(&self) -> &'static str {
        "App"
    }
    fn label(&self) -> String {
        label()
    }

    /// The control panel writes no status file — its liveness is probed by [`is_running`](Self::is_running).
    fn status_path(&self) -> PathBuf {
        adi_config::Config::open()
            .module("app")
            .raw_path("status.json")
    }

    fn log_path(&self) -> PathBuf {
        paths::logs_dir().join("adi-app.log")
    }

    /// Run `adi-app <port>` on the reserved port (its `argv[1]` sets the loopback bind).
    fn program(&self) -> Vec<String> {
        vec![binary_path(), port().to_string()]
    }

    /// Up == something is listening on the reserved control-panel port.
    fn is_running(&self) -> bool {
        let Some(p) = reserved_port() else {
            return false;
        };
        TcpStream::connect_timeout(&SocketAddr::from((Ipv4Addr::LOCALHOST, p)), PROBE_TIMEOUT)
            .is_ok()
    }

    /// Lead with the URL an operator can actually open, not the socket behind it: `app.adi`
    /// once `.adi` is routed on this machine, the loopback form as the fallback when it is not
    /// (a plain node, say, where `.adi` was never installed — `apps/linux/README.md`).
    fn detail(&self, _status: Option<&DaemonStatus>) -> String {
        let reach = match reserved_port() {
            None => "Running".to_string(),
            Some(p) if crate::dns::Dns::new().route_installed() => {
                format!("Running · http://app.adi (127.0.0.1:{p})")
            }
            Some(p) => format!("Running · http://127.0.0.1:{p} (.adi not routed)"),
        };
        match Loops::read().note() {
            Some(note) => format!("{reach} · {note}"),
            None => reach,
        }
    }

    fn problems(&self) -> Vec<String> {
        Loops::read().problems()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use adi_agents::awaits::Scheduler;

    const NOW: u64 = 1_795_580_000;

    fn loops(last_tick_ago: Option<u64>, oldest_unread_ago: Option<u64>) -> Loops {
        let lag = Some(Lag {
            cursor: 17_670,
            behind: if oldest_unread_ago.is_some() { 212 } else { 0 },
            oldest_unread_at: oldest_unread_ago.map(|ago| NOW - ago),
        });
        Loops {
            scheduler: Scheduler {
                last_tick_at: last_tick_ago.map(|ago| NOW - ago),
                pid: Some(1_108_161),
            },
            dispatch: lag,
            observer: lag,
            now: NOW,
        }
    }

    /// A panel that has told the observer of every event while its triggers wait.
    fn triggers_wait(oldest_unread_ago: u64) -> Loops {
        Loops {
            observer: loops(None, None).observer,
            ..loops(Some(1), Some(oldest_unread_ago))
        }
    }

    #[test]
    fn a_ticking_panel_reports_its_liveness_number_and_no_problem() {
        let healthy = loops(Some(1), None);
        assert_eq!(healthy.note().as_deref(), Some("awaits ticked 1s ago"));
        assert!(healthy.problems().is_empty());

        // A burst being drained is behind, not stopped.
        assert!(loops(Some(1), Some(5)).problems().is_empty());
    }

    /// hetzner-nosh on the morning of 2026-11-25, as this report would have shown it.
    #[test]
    fn a_panel_whose_loops_died_is_degraded_and_says_which_and_for_how_long() {
        let dead = loops(Some(11 * 3600 + 40 * 60), Some(11 * 3600 + 38 * 60));
        assert_eq!(dead.note(), None, "no healthy number to show");
        let problems = dead.problems();
        assert_eq!(problems.len(), 2, "{problems:?}");
        assert!(
            problems[0].contains("last ticked 11h 40m ago"),
            "{problems:?}"
        );
        assert!(problems[0].contains("pid 1108161"), "{problems:?}");
        assert!(problems[1].contains("212 undelivered"), "{problems:?}");
        assert!(problems[1].contains("11h 38m"), "{problems:?}");
    }

    /// This machine is what triggers wait for in the first ten minutes, and a restart then delivers
    /// the event twice.
    #[test]
    fn triggers_that_wait_for_this_machine_are_no_reason_to_restart_the_panel() {
        assert!(triggers_wait(120).problems().is_empty());
        for waited in [121, 5 * 60, 10 * 60, 11 * 60] {
            let problems = triggers_wait(waited).problems();
            assert_eq!(problems.len(), 1, "{problems:?}");
            assert!(problems[0].contains("212 undelivered"), "{problems:?}");
            assert!(problems[0].contains("disk space"), "{problems:?}");
            assert!(!problems[0].contains("restart adi-app"), "{problems:?}");
        }
    }

    #[test]
    fn a_restart_is_advised_once_no_hold_explains_the_wait_and_the_machine_is_fine() {
        for (stopped, awaits_too) in [
            (loops(Some(1), Some(121)), true),
            (triggers_wait(15 * 60), false),
        ] {
            let problems = stopped.problems();
            assert_eq!(problems.len(), 1, "{problems:?}");
            assert!(problems[0].contains("disk space"), "{problems:?}");
            assert!(problems[0].contains("restart adi-app"), "{problems:?}");
            assert_eq!(problems[0].contains("no await"), awaits_too, "{problems:?}");
        }
    }

    #[test]
    fn the_cursors_in_a_store_tell_a_hold_from_a_dispatcher_that_has_stopped() {
        let root = std::env::temp_dir().join(format!("adi-core-hold-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let config = Config::with_root(&root);
        let events = Events::with_config(config.clone());
        for _ in 0..2 {
            events.emit("test.items.created", "{}").expect("emit");
        }
        let problem = || {
            let in_five_minutes = adi_config::now_unix() + 5 * 60;
            Loops::of(config.clone(), in_five_minutes)
                .problems()
                .concat()
        };

        events.ack(adi_triggers::SUBSCRIBER, 1).expect("ack");
        let before_the_observer_had_a_cursor = problem();
        assert!(
            before_the_observer_had_a_cursor.contains("has stopped"),
            "{before_the_observer_had_a_cursor}"
        );
        events.ack(adi_triggers::OBSERVER, 2).expect("ack");
        assert!(problem().contains("on hold"), "{}", problem());
        events.ack(adi_triggers::SUBSCRIBER, 2).expect("ack");
        assert_eq!(problem(), "");
        let _ = std::fs::remove_dir_all(&root);
    }

    /// A store no heartbeat was ever written to is unknown, not dead: an app from before
    /// heartbeats must not be reported stalled by a newer CLI.
    #[test]
    fn no_heartbeat_at_all_is_neither_a_number_nor_a_problem() {
        let unknown = loops(None, None);
        assert_eq!(unknown.note(), None);
        assert!(unknown.problems().is_empty());
    }
}
