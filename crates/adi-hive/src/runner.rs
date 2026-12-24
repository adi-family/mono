//! Runs and supervises each service's local `runner` process so the proxy's upstreams are
//! alive. One task per [`RunnerSpec`]: run via `sh -c` in its own process group, relaunch
//! per [`RestartPolicy`] with exponential backoff; shutdown `SIGTERM`s then `SIGKILL`s the group.
//!
//! An instance is gone when its process group is, not when the group's leader is. The leader may be
//! no more than a shell (`run: a; b`) that dies on the signal at once, while the server it started is
//! still closing, or ignoring the signal, with the port in its hands. So a stop lasts until the group
//! is empty and kills what outstays the grace window, and the instance that replaces it starts only
//! after that.
//!
//! A [`StartPolicy::OnDemand`](crate::config::StartPolicy::OnDemand) service is supervised by a
//! second state machine ([`supervise_on_demand`]) over the same spawn, stop and backoff primitives:
//! it launches nothing until the front door reports a request for it, and stops it again once its
//! idle window has passed with neither a request nor an open connection. See [`crate::demand`] for
//! the state the two halves share.

use std::collections::BTreeMap;
use std::sync::Arc;
use std::time::Duration;

use tokio::process::{Child, Command};
use tokio::sync::watch;
use tokio::task::JoinHandle;
// Not std's: this is the clock a test can pause, and what is measured on it takes minutes.
use tokio::time::Instant;
use tracing::{info, warn};

use crate::config::{RestartPolicy, RunnerSpec};
use crate::demand::{Demand, Handle, Phase};

/// First delay between relaunches; doubles on each successive crash.
const INITIAL_BACKOFF: Duration = Duration::from_millis(500);

/// Ceiling for the relaunch backoff.
const MAX_BACKOFF: Duration = Duration::from_secs(30);

/// A process that ran at least this long before exiting is treated as healthy, so its backoff resets.
/// On demand only the time from its port's first answer counts: see [`supervise_on_demand`].
const STABLE_RUNTIME: Duration = Duration::from_secs(10);

/// How long to wait after `SIGTERM` before escalating to `SIGKILL` at shutdown. Unix-only: on
/// Windows shutdown force-terminates the tree with `taskkill /T /F` (no graceful grace period).
#[cfg(unix)]
const TERM_GRACE: Duration = Duration::from_secs(5);

/// How long a killed runner is given to disappear before the stop goes on without it. Anything
/// that can be killed is gone long before this. What cannot be — a process stuck in the kernel or
/// owned by another user, a zombie in a container whose init reaps nothing — must not keep its
/// service from ever starting again.
const KILL_GRACE: Duration = Duration::from_secs(5);

/// How often a group whose leader has exited is asked whether anything is left in it. Polled,
/// because the rest of the group are not this process's children and nothing reports their exit.
#[cfg(unix)]
const GROUP_POLL: Duration = Duration::from_millis(50);

/// How often a running on-demand service is asked whether it has gone quiet — and, while it is
/// still coming up, whether its port has begun to answer. Frequent enough that the holding page
/// turns into the real service on its next refresh; cheap, because a tick reads a timestamp and,
/// once the service is up, nothing else.
const DEMAND_TICK: Duration = Duration::from_millis(250);

/// One supervised runner: the spec it was started from (so a reload can tell whether it
/// changed), its private stop signal, and the task driving it.
#[derive(Debug)]
struct Running {
    spec: RunnerSpec,
    shutdown: watch::Sender<bool>,
    task: JoinHandle<()>,
}

/// Owns the supervised runner tasks, keyed by service name.
///
/// Each runner gets its **own** stop signal rather than sharing one, which is what lets
/// [`Supervisor::reconcile`] add or remove a single service while the others keep running
/// untouched — the property hot reload depends on.
#[derive(Debug, Default)]
pub struct Supervisor {
    running: BTreeMap<String, Running>,
    /// The tasks of services that were removed or changed, for as long as they are still stopping
    /// their process. A start takes over the entry under its own name and waits for it, so there
    /// is never more than one per service.
    retiring: BTreeMap<String, JoinHandle<()>>,
    /// The on-demand registry: what the front door touches, and what every on-demand task waits on.
    demand: Arc<Demand>,
}

impl Supervisor {
    /// Spawn a supervised task per spec, returning immediately; an empty `specs` makes
    /// [`Supervisor::shutdown`] a no-op.
    ///
    /// `demand` is the registry the front door shares (see [`crate::demand`]): an on-demand
    /// service registers itself there as its task starts, which is what makes a request able to
    /// wake it. Pass a fresh [`Demand`] for a hive whose proxy is elsewhere — nothing breaks, the
    /// on-demand services simply never hear about a request and stay stopped.
    #[must_use]
    pub fn start(specs: Vec<RunnerSpec>, demand: Arc<Demand>) -> Self {
        let mut supervisor = Self {
            running: BTreeMap::new(),
            retiring: BTreeMap::new(),
            demand,
        };
        supervisor.reconcile(specs);
        supervisor
    }

    /// Bring the running set in line with `specs`: start services that appeared, stop ones that
    /// vanished, and restart any whose definition changed. Services whose spec is byte-identical
    /// are left strictly alone — no restart, no dropped connections.
    ///
    /// Returns at once: a service whose previous instance is still stopping — stopped here, or by
    /// an earlier call — is started by its own task once that instance is gone.
    ///
    /// Returns `(started, stopped)` counts, for logging.
    pub fn reconcile(&mut self, specs: Vec<RunnerSpec>) -> (usize, usize) {
        self.retiring.retain(|_, task| !task.is_finished());
        let mut wanted: BTreeMap<String, RunnerSpec> =
            specs.into_iter().map(|s| (s.name.clone(), s)).collect();

        // Drop anything no longer wanted, or wanted differently — the changed ones are restarted
        // below, since they are re-added to `wanted`'s survivors by not being removed here.
        let stale: Vec<String> = self
            .running
            .iter()
            .filter(|(name, r)| wanted.get(*name) != Some(&r.spec))
            .map(|(name, _)| name.clone())
            .collect();
        let stopped = stale.len();
        for name in stale {
            if let Some(r) = self.running.remove(&name) {
                info!(service = %name, "stopping runner (removed or changed)");
                // Signal and let the task wind the child down on its own; awaiting here would
                // block the reload loop for up to the SIGTERM grace period.
                let _ = r.shutdown.send(true);
                self.retiring.insert(name.clone(), r.task);
                // A service that is going away must stop being wakeable, or the front door would
                // keep touching a name whose task is winding down. A service that only changed
                // registers again below, and — like any respec — comes back stopped: on demand,
                // the next request is what starts it.
                self.demand.forget(&name);
            }
        }

        // Whatever is not already running is new (or was just stopped for a respec).
        wanted.retain(|name, _| !self.running.contains_key(name));
        let started = wanted.len();
        for (name, spec) in wanted {
            let (shutdown, rx) = watch::channel(false);
            let previous = self.retiring.remove(&name);
            // An on-demand service is *registered*, not started: what follows is a task that waits
            // for the front door to report a request for it.
            let task = if spec.start.is_on_demand() {
                info!(service = %name, idle_stop = ?spec.idle_stop,
                      "registering on-demand runner (starts on the first request)");
                // Registered here rather than in the task, so that a request arriving while the
                // previous instance is still stopping is remembered.
                let handle = self.demand.register(&name, spec.route.clone());
                let supervision = supervise_on_demand(spec.clone(), rx, handle);
                tokio::spawn(after(previous, supervision))
            } else {
                info!(service = %name, "starting runner");
                tokio::spawn(after(previous, supervise(spec.clone(), rx)))
            };
            self.running.insert(
                name,
                Running {
                    spec,
                    shutdown,
                    task,
                },
            );
        }

        (started, stopped)
    }

    /// The number of runners currently supervised.
    #[must_use]
    pub fn len(&self) -> usize {
        self.running.len()
    }

    /// Whether nothing is being supervised — a hive that only routes.
    #[must_use]
    pub fn is_empty(&self) -> bool {
        self.running.is_empty()
    }

    /// Signal every runner to stop, then wait for them all to terminate — the ones a reload has
    /// already stopped included.
    pub async fn shutdown(self) {
        for r in self.running.values() {
            let _ = r.shutdown.send(true);
        }
        for (_, r) in self.running {
            let _ = r.task.await;
        }
        for (_, task) in self.retiring {
            let _ = task.await;
        }
        // The published phases describe processes this hive was running; it is not any more.
        self.demand.unpublish();
    }
}

/// Supervise a service once the task of its previous instance, if that is still stopping, is over.
async fn after(previous: Option<JoinHandle<()>>, supervision: impl Future<Output = ()>) {
    if let Some(previous) = previous {
        let _ = previous.await;
    }
    supervision.await;
}

/// Supervise one runner: (re)launch and relaunch per policy until the policy says stop or shutdown is requested.
async fn supervise(spec: RunnerSpec, mut rx: watch::Receiver<bool>) {
    let mut backoff = INITIAL_BACKOFF;
    loop {
        if *rx.borrow_and_update() {
            return;
        }

        let started = Instant::now();
        let mut child = match spawn(&spec) {
            Ok(child) => child,
            Err(e) => {
                warn!(service = %spec.name, error = %e, dir = %spec.working_dir.display(),
                      "failed to spawn runner; will retry");
                if sleep_or_shutdown(backoff, &mut rx).await {
                    return;
                }
                backoff = next_backoff(backoff);
                continue;
            }
        };
        let pid = child.id();
        info!(service = %spec.name, pid = ?pid, cmd = %spec.run,
              dir = %spec.working_dir.display(), "runner started");

        let (exited_cleanly, ended) = tokio::select! {
            status = child.wait() => match status {
                Ok(status) => {
                    info!(service = %spec.name, code = ?status.code(), "runner exited");
                    (status.success(), how_it_ended(status))
                }
                Err(e) => {
                    warn!(service = %spec.name, error = %e, "waiting on runner failed");
                    (false, format!("waiting on it failed: {e}"))
                }
            },
            _ = rx.changed() => {
                info!(service = %spec.name, "stopping runner");
                stop_child(&mut child, pid).await;
                return;
            }
        };

        match spec.restart {
            RestartPolicy::Never => {
                info!(service = %spec.name, "runner done (restart: no)");
                return;
            }
            RestartPolicy::OnFailure if exited_cleanly => {
                info!(service = %spec.name, "runner exited cleanly (restart: on-failure)");
                return;
            }
            _ => {}
        }

        let ran_for = started.elapsed();
        if ran_for >= STABLE_RUNTIME {
            backoff = INITIAL_BACKOFF;
        }
        // The reason travels on this line and not only on the `info!` above it: warnings are what
        // the diagnostics store keeps, and a relaunch recorded without its cause is 2,717 rows of
        // "something restarted" — which is what hetzner-nosh had for two services that each
        // exited with code 1 a second after starting.
        warn!(service = %spec.name, reason = %ended, ran_for = ?ran_for, delay = ?backoff,
              "relaunching runner");
        stop_leftovers(&spec, &mut child, pid).await;
        if sleep_or_shutdown(backoff, &mut rx).await {
            return;
        }
        backoff = next_backoff(backoff);
    }
}

/// How a runner's process ended, in words: its exit code, or the signal that killed it.
fn how_it_ended(status: std::process::ExitStatus) -> String {
    if let Some(code) = status.code() {
        return format!("exited with code {code}");
    }
    #[cfg(unix)]
    {
        use std::os::unix::process::ExitStatusExt as _;
        if let Some(signal) = status.signal() {
            return format!("was killed by signal {signal}");
        }
    }
    "ended without an exit code".to_string()
}

/// Supervise one **on-demand** runner: nothing is launched until the front door reports a request
/// for this service, and the process is stopped again once it has been [idle](Handle::idle_for) for
/// `spec.idle_stop`.
///
/// `restart:` is deliberately not read here. For an on-demand service the *request* is the restart
/// policy: a process that exits on its own — cleanly or not — leaves the service idle-stopped, and
/// the next visitor starts a fresh one (and is shown the holding page while it comes up). Relaunching
/// a crashed service nobody is looking at would be exactly the cost this policy exists to avoid.
///
/// A start that fails holds the next one back, by the same growing backoff a relaunch gets. The
/// holding page asks again every time it reloads, so one open tab would otherwise keep a service
/// that cannot run spawning for as long as it stays open. Failed means that nothing could be
/// spawned, or that what was spawned exited, cleanly or not, before it had been answering for
/// [`STABLE_RUNTIME`]. How long it took to get there earns it nothing: a build that breaks after a
/// minute would otherwise be repeated without a pause.
async fn supervise_on_demand(spec: RunnerSpec, mut rx: watch::Receiver<bool>, mut handle: Handle) {
    // Set by a stop that a request interrupted too late to rescue: the visitor is already waiting,
    // so the next process starts without waiting to be asked again.
    let mut wanted_now = false;
    // Set by a start that failed: how long the next one is held back, whoever asks for it.
    let mut hold_off: Option<Duration> = None;
    loop {
        if *rx.borrow_and_update() {
            return;
        }
        if !wanted_now {
            handle.set_phase(Phase::IdleStopped);
            // A request that arrives meanwhile is not lost: the handle still has it for the wait
            // below, so nobody has to ask twice.
            if let Some(delay) = hold_off
                && sleep_or_shutdown(delay, &mut rx).await
            {
                return;
            }
            tokio::select! {
                _ = rx.changed() => return,
                () = handle.wait_for_activity() => {}
            }
            if *rx.borrow_and_update() {
                return;
            }
        }
        wanted_now = false;

        handle.set_phase(Phase::Starting);
        // A start counts as activity: a service that takes a minute to boot must not be measured as
        // a minute of silence and stopped before it has answered anything.
        handle.touch();
        // How long the next start is held back if this one fails.
        let backoff = hold_off.map_or(INITIAL_BACKOFF, next_backoff);
        let started = Instant::now();
        let mut child = match spawn(&spec) {
            Ok(child) => child,
            Err(e) => {
                warn!(service = %spec.name, error = %e, dir = %spec.working_dir.display(),
                      delay = ?backoff, "failed to spawn on-demand runner");
                hold_off = Some(backoff);
                continue;
            }
        };
        let pid = child.id();
        info!(service = %spec.name, pid = ?pid, cmd = %spec.run,
              dir = %spec.working_dir.display(), "on-demand runner started");
        // When its port first answered. It belongs to the process, so it outlasts a rescued stop.
        let mut up_since: Option<Instant> = None;

        // Run, drain, and — when a request rescues it mid-drain — go on running the same process.
        let ended = loop {
            match run_until_idle(&spec, &mut child, &mut up_since, &mut rx, &mut handle).await {
                Awake::Shutdown => break Ended::Shutdown,
                Awake::Exited { cleanly, reason } => {
                    // Read before the leftovers are stopped, which can take as long as a stable run.
                    let ran_for = started.elapsed();
                    let up_for = up_since.map_or(Duration::ZERO, |since| since.elapsed());
                    // What is left has to be out of the way before the next request starts another
                    // instance, unless it may be the service. A command can end well because all it
                    // had to do was to put its server in the background, and that one answers, or
                    // is still coming up. Where the port did answer and has fallen silent, it is
                    // the server that ended, and what is left are its helpers.
                    if !cleanly || (up_since.is_some() && !listening(spec.http_port).await) {
                        stop_leftovers(&spec, &mut child, pid).await;
                    }
                    break Ended::Died {
                        cleanly,
                        reason,
                        ran_for,
                        up_for,
                    };
                }
                Awake::Idle => match drain(&spec, &mut child, pid, &mut rx, &mut handle).await {
                    // Rescued: round the loop again and go on watching the same process.
                    Drained::Kept => (),
                    Drained::Stopped => break Ended::Stopped,
                    Drained::Restart => break Ended::Restart,
                    Drained::Shutdown => break Ended::Shutdown,
                },
            }
        };
        hold_off = match ended {
            Ended::Shutdown => {
                info!(service = %spec.name, "stopping on-demand runner");
                stop_child(&mut child, pid).await;
                return;
            }
            Ended::Died {
                reason,
                ran_for,
                up_for,
                ..
            } if up_for < STABLE_RUNTIME => {
                warn!(service = %spec.name, reason = %reason, ran_for = ?ran_for, up_for = ?up_for,
                      delay = ?backoff,
                      "on-demand runner did not stay up; holding the next start back");
                Some(backoff)
            }
            // Nothing is held back, but a crash is a warning here as it is for `supervise`: that is
            // the level the diagnostics store keeps.
            Ended::Died {
                cleanly: false,
                reason,
                ran_for,
                ..
            } => {
                warn!(service = %spec.name, reason = %reason, ran_for = ?ran_for,
                      "on-demand runner went down; the next request starts it again");
                None
            }
            Ended::Restart => {
                wanted_now = true;
                None
            }
            Ended::Died { .. } | Ended::Stopped => None,
        };
    }
}

/// What ended a running on-demand process.
enum Awake {
    /// The hive is shutting down.
    Shutdown,
    /// The process exited on its own: whether that was a success, and how it ended in words.
    Exited { cleanly: bool, reason: String },
    /// Nobody has used it for its idle window.
    Idle,
}

/// How an idle stop finished.
enum Drained {
    /// A request arrived in time and the process is still serving — it goes on running.
    Kept,
    /// The process is gone; wait for the next request.
    Stopped,
    /// The process is gone, and somebody is already waiting for it — start it again now.
    Restart,
    /// The hive is shutting down.
    Shutdown,
}

/// Why the on-demand loop gave up its process, once the run/drain cycle is over.
enum Ended {
    Shutdown,
    /// It was stopped for being idle.
    Stopped,
    /// It exited on its own, `ran_for` after it was started and `up_for` after its port first
    /// answered — zero if it never did.
    Died {
        cleanly: bool,
        reason: String,
        ran_for: Duration,
        up_for: Duration,
    },
    Restart,
}

/// Watch a running on-demand service until it exits, the hive stops, or its idle window passes
/// without anybody using it.
///
/// The tick does double duty: while the service is still coming up it probes the port, so the phase
/// flips to [`Phase::Running`] — and the holding page turns into the real service — as soon as
/// something is listening. `up_since` is where it notes when that was.
async fn run_until_idle(
    spec: &RunnerSpec,
    child: &mut Child,
    up_since: &mut Option<Instant>,
    rx: &mut watch::Receiver<bool>,
    handle: &mut Handle,
) -> Awake {
    let mut ticker = tokio::time::interval(DEMAND_TICK);
    ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    loop {
        tokio::select! {
            status = child.wait() => {
                let (cleanly, reason) = match status {
                    Ok(status) => {
                        info!(service = %spec.name, code = ?status.code(), "on-demand runner exited");
                        (status.success(), how_it_ended(status))
                    }
                    Err(e) => {
                        warn!(service = %spec.name, error = %e, "waiting on on-demand runner failed");
                        (false, format!("waiting on it failed: {e}"))
                    }
                };
                return Awake::Exited { cleanly, reason };
            }
            _ = rx.changed() => return Awake::Shutdown,
            _ = ticker.tick() => {
                if up_since.is_none() && listening(spec.http_port).await {
                    *up_since = Some(Instant::now());
                    handle.set_phase(Phase::Running);
                }
                // Reading the idle time also marks every request so far as accounted for, which is
                // what lets the stop below tell a new request from an old one.
                if handle.idle_for() >= spec.idle_stop {
                    return Awake::Idle;
                }
            }
        }
    }
}

/// Stop an idle on-demand service: `SIGTERM` first, so the process gets to finish what it is doing,
/// and `SIGKILL` only once the grace window has passed.
///
/// The stop is **interruptible**. A request arriving in that window cancels the escalation and keeps
/// the service, provided the process is still alive and still listening; a process that has already
/// begun going away cannot serve it, so it is let go and started again ([`Drained::Restart`]) while
/// the visitor reads the holding page. There is a race left inside that check — the process may exit
/// between the two questions — and it resolves the safe way: a service that stops answering between
/// them is treated as gone and restarted, which costs a cold start and never a wrong answer.
///
/// Letting go means that the stop runs its course. The visitor waits for as long as the process
/// takes, up to the end of the same window: whatever it is saving is worth more than a quick start.
///
/// The leader exiting does not end the window: it stays open, and interruptible, for as long as
/// anything else in the group is still finishing.
async fn drain(
    spec: &RunnerSpec,
    child: &mut Child,
    pid: Option<u32>,
    rx: &mut watch::Receiver<bool>,
    handle: &mut Handle,
) -> Drained {
    info!(service = %spec.name, pid = ?pid, idle_stop = ?spec.idle_stop,
          "no request for the idle window; stopping the on-demand runner");
    handle.set_phase(Phase::Draining);
    request_stop(child, pid);
    let grace = tokio::time::sleep(spec.stop_grace);
    tokio::pin!(grace);

    // Set by a request that came too late to keep the process.
    let mut wanted = false;
    loop {
        // The select yields *which* of the four happened and nothing else, so the work each calls
        // for happens below with the child and the handle free again — the futures above hold them
        // for as long as the select expression itself lasts.
        let woke = tokio::select! {
            () = wait_until_gone(child, pid) => Woke::Gone,
            _ = rx.changed() => Woke::Shutdown,
            () = handle.wait_for_activity(), if !wanted => Woke::Request,
            () = &mut grace => Woke::GraceOver,
        };
        match woke {
            Woke::Gone => {
                info!(service = %spec.name, "on-demand runner stopped");
                break;
            }
            Woke::Shutdown => return Drained::Shutdown,
            Woke::Request => {
                if still_serving(child, spec.http_port).await {
                    info!(service = %spec.name,
                          "a request arrived while stopping; keeping the service running");
                    handle.set_phase(Phase::Running);
                    return Drained::Kept;
                }
                info!(service = %spec.name,
                      "a request arrived after the process began exiting; starting it again \
                       once it is gone");
                wanted = true;
            }
            Woke::GraceOver => {
                warn!(service = %spec.name, pid = ?pid, grace = ?spec.stop_grace,
                      "on-demand runner did not exit on SIGTERM; sending SIGKILL");
                force_stop(child, pid);
                wait_until_killed(child, pid).await;
                break;
            }
        }
    }
    if wanted {
        Drained::Restart
    } else {
        Drained::Stopped
    }
}

/// What interrupted an idle stop's grace window.
enum Woke {
    Gone,
    Shutdown,
    Request,
    GraceOver,
}

/// Whether a service that is being stopped can still answer: its process has not exited *and*
/// something is still listening on its port. A service with no declared port is judged on the
/// process alone — there is nothing else to ask.
async fn still_serving(child: &mut Child, port: Option<u16>) -> bool {
    if !matches!(child.try_wait(), Ok(None)) {
        return false;
    }
    listening(port).await
}

/// Whether something answers on this loopback port. A service that declares no port is taken to be
/// answering: the supervisor has no way to check, and refusing to believe it would leave such a
/// service reading as "starting" for its whole life.
///
/// No reply within a tick is a no. On loopback it comes at once or not at all: macOS stays silent
/// for a port that is bound but not listened on yet, Linux for a hung server whose queue is full.
/// The connection is then retried for over a minute, and all that time the supervisor would miss
/// the process exiting and a reload or a shutdown asking for it to stop.
async fn listening(port: Option<u16>) -> bool {
    let Some(port) = port else {
        return true;
    };
    let connecting = tokio::net::TcpStream::connect((std::net::Ipv4Addr::LOCALHOST, port));
    matches!(
        tokio::time::timeout(DEMAND_TICK, connecting).await,
        Ok(Ok(_))
    )
}

/// Ask a runner's process group to finish, without waiting for it — the first half of an idle stop.
///
/// Unix sends `SIGTERM`, which is the whole point of the grace window: the process is given the
/// chance to close what it has open. Windows has no graceful signal, so the drain there is the
/// termination the escalation would have reached anyway, and the grace window simply observes it.
fn request_stop(child: &mut Child, pid: Option<u32>) {
    #[cfg(unix)]
    if let Some(pid) = pid {
        signal_group(child, pid, "TERM");
        return;
    }
    #[cfg(windows)]
    if let Some(pid) = pid {
        let _ = std::process::Command::new("taskkill")
            .args(["/T", "/F", "/PID", &pid.to_string()])
            .status();
        return;
    }
    let _ = child.start_kill();
}

/// Escalate an idle stop the grace window did not finish: `SIGKILL` the group (Unix) or terminate
/// the tree (Windows).
fn force_stop(child: &mut Child, pid: Option<u32>) {
    #[cfg(unix)]
    if let Some(pid) = pid {
        signal_group(child, pid, "KILL");
        return;
    }
    #[cfg(windows)]
    if let Some(pid) = pid {
        let _ = std::process::Command::new("taskkill")
            .args(["/T", "/F", "/PID", &pid.to_string()])
            .status();
        return;
    }
    let _ = child.start_kill();
}

/// Build and spawn the child in its own process group with the runner's env and cwd.
fn spawn(spec: &RunnerSpec) -> std::io::Result<Child> {
    let mut cmd = shell_command(&spec.run);
    cmd.current_dir(&spec.working_dir);
    // Env parity with adi-app's launcher (shared in adi-config): an augmented PATH (+ HOME) so a
    // runner spawned under launchd's bare environment still finds bun/node/Homebrew/docker. Applied
    // before `spec.env`, so a service's own `environment.static` can still override PATH/HOME.
    for (key, value) in adi_config::launch_env() {
        cmd.env(key, value);
    }
    for (key, value) in &spec.env {
        cmd.env(key, value);
    }
    // Kill the direct child if this task is dropped; the shutdown group-kill covers grandchildren.
    cmd.kill_on_drop(true);
    #[cfg(unix)]
    {
        // Become a process-group leader (pgid == pid) so we can signal the whole tree.
        cmd.process_group(0);
    }
    #[cfg(windows)]
    {
        // Detach from the launcher's console group (CREATE_NEW_PROCESS_GROUP) so a Ctrl-C to
        // the parent doesn't reach the runner; shutdown kills the tree with `taskkill /T`.
        cmd.creation_flags(0x0000_0200);
    }
    cmd.spawn()
}

#[cfg(unix)]
fn shell_command(run: &str) -> Command {
    let mut cmd = Command::new("sh");
    cmd.arg("-c").arg(run);
    cmd
}

#[cfg(not(unix))]
fn shell_command(run: &str) -> Command {
    let mut cmd = Command::new("cmd");
    cmd.arg("/C").arg(run);
    cmd
}

/// Stop a running child at shutdown. Unix: `SIGTERM` its process group, wait a grace period, then
/// `SIGKILL` whatever of it is still up. Windows: `taskkill /T /F` the tree by pid. Falls back to a
/// direct kill when there is no pid.
async fn stop_child(child: &mut Child, pid: Option<u32>) {
    #[cfg(unix)]
    if let Some(pid) = pid {
        signal_group(child, pid, "TERM");
        if tokio::time::timeout(TERM_GRACE, wait_until_gone(child, Some(pid)))
            .await
            .is_err()
        {
            warn!(pid, "runner did not exit on SIGTERM; sending SIGKILL");
            signal_group(child, pid, "KILL");
            wait_until_killed(child, Some(pid)).await;
        }
        return;
    }
    #[cfg(windows)]
    if let Some(pid) = pid {
        // No graceful signal on Windows: terminate the whole tree (`/T` reaches grandchildren).
        let _ = std::process::Command::new("taskkill")
            .args(["/T", "/F", "/PID", &pid.to_string()])
            .status();
        let _ = child.wait().await;
        return;
    }
    let _ = child.start_kill();
    let _ = child.wait().await;
}

/// Stop what a runner that exited on its own left behind in its process group, so that the next
/// instance does not start beside it. Only for a runner that something will start again: what a
/// finished command leaves running may be all it was for.
async fn stop_leftovers(spec: &RunnerSpec, child: &mut Child, pid: Option<u32>) {
    #[cfg(unix)]
    if let Some(leader) = pid
        && group_alive(child, leader)
    {
        warn!(service = %spec.name, pid = leader,
              "the runner that exited left processes behind; stopping them");
        stop_child(child, pid).await;
    }
    // Windows finds a tree by its root, so there is no looking for one whose root has exited.
    #[cfg(not(unix))]
    let _ = (spec, child, pid);
}

/// Wait until nothing is left of a runner: its leader reaped and, on Unix, its process group empty.
async fn wait_until_gone(child: &mut Child, pid: Option<u32>) {
    let _ = child.wait().await;
    #[cfg(unix)]
    if let Some(pid) = pid {
        while group_alive(child, pid) {
            tokio::time::sleep(GROUP_POLL).await;
        }
    }
    #[cfg(not(unix))]
    let _ = pid;
}

/// [`wait_until_gone`] for a runner that has been killed, which gives up after [`KILL_GRACE`].
async fn wait_until_killed(child: &mut Child, pid: Option<u32>) {
    if tokio::time::timeout(KILL_GRACE, wait_until_gone(child, pid))
        .await
        .is_err()
    {
        warn!(pid = ?pid, "runner is still there after being killed; going on without it");
    }
}

/// Whether anything is left of the process group `child` was started to lead.
///
/// Asked again right before every signal, because the number does not stay the group's for ever.
/// The kernel holds a reaped leader's pid back only while its group has members. Once the group is
/// empty the pid can go to a new process, and what was meant for leftovers would hit that process's
/// group instead. So if a *process* answers to a reaped leader's pid, the group is not ours.
///
/// A syscall and not one more `/bin/kill`, because it is polled: see [`adi_osext::pid_alive`].
#[cfg(unix)]
fn group_alive(child: &Child, pid: u32) -> bool {
    let reaped = child.id().is_none();
    if reaped && adi_osext::pid_alive(pid) {
        return false;
    }
    let Ok(pid) = i32::try_from(pid) else {
        return false;
    };
    // SAFETY: signal 0 is never delivered; `kill` only looks the group up and checks permission.
    // Declared inline as `adi-osext` does, to stay free of a `libc` dependency.
    #[allow(unsafe_code)]
    let found = unsafe {
        unsafe extern "C" {
            fn kill(pid: i32, sig: i32) -> i32;
        }
        kill(-pid, 0)
    };
    // `EPERM` is a group with members, none of which may be signalled: another user's, or, on
    // macOS, zombies that are still to be reaped.
    found == 0 || std::io::Error::last_os_error().kind() == std::io::ErrorKind::PermissionDenied
}

/// Send a signal to a whole process group (the runner leads its group, so a negative pid targets
/// it), if there still is one: see [`group_alive`].
///
/// The `--` is load-bearing. procps-ng `kill` reads a bare `-1352905` as only its *first digit*, so
/// on Linux — where pids reach seven figures — every group kill of a pid beginning with `1` became
/// `kill(-1, ...)`: a broadcast to every process the user owns. Reloading one service therefore
/// SIGTERMed the whole `systemd --user` session, taking the control panel, DNS and the manager
/// itself down with it. `--` makes the pid a pid again; verified against procps-ng 4.0.4.
#[cfg(unix)]
fn signal_group(child: &Child, pid: u32, signal: &str) {
    if !group_alive(child, pid) {
        return;
    }
    let _ = std::process::Command::new("/bin/kill")
        .args([format!("-{signal}"), "--".into(), format!("-{pid}")])
        .status();
}

fn next_backoff(current: Duration) -> Duration {
    (current * 2).min(MAX_BACKOFF)
}

/// Sleep for `dur`, or return early if shutdown is requested; returns `true` if cut short by shutdown.
async fn sleep_or_shutdown(dur: Duration, rx: &mut watch::Receiver<bool>) -> bool {
    tokio::select! {
        () = tokio::time::sleep(dur) => false,
        _ = rx.changed() => true,
    }
}

#[cfg(test)]
mod tests {
    // What a test waits for is done by processes, and those know nothing of a paused clock.
    use std::time::Instant;

    use super::*;
    use crate::config::StartPolicy;

    /// The relaunch warning names why: an exit code, or the signal.
    #[cfg(unix)]
    #[test]
    fn a_runners_ending_is_put_in_words() {
        let run = |script: &str| {
            std::process::Command::new("sh")
                .arg("-c")
                .arg(script)
                .status()
                .expect("sh")
        };
        assert_eq!(how_it_ended(run("exit 1")), "exited with code 1");
        assert_eq!(how_it_ended(run("exit 0")), "exited with code 0");
        assert_eq!(how_it_ended(run("kill -9 $$")), "was killed by signal 9");
    }

    /// A spec that runs a command long enough to still be alive when the test inspects it.
    fn spec(name: &str, run: &str) -> RunnerSpec {
        RunnerSpec {
            name: name.to_string(),
            run: run.to_string(),
            working_dir: std::env::temp_dir(),
            env: Vec::new(),
            restart: RestartPolicy::Never,
            start: StartPolicy::Always,
            idle_stop: crate::config::DEFAULT_IDLE_STOP,
            stop_grace: crate::config::DEFAULT_STOP_GRACE,
            http_port: None,
            route: Some(format!("{name}.test")),
        }
    }

    /// The same, on demand, with the two windows wound down to test speed.
    fn on_demand(name: &str, run: &str, idle_stop: Duration, stop_grace: Duration) -> RunnerSpec {
        RunnerSpec {
            start: StartPolicy::OnDemand,
            idle_stop,
            stop_grace,
            ..spec(name, run)
        }
    }

    /// A supervisor over a registry the test can touch, the way the front door does.
    fn supervisor(specs: Vec<RunnerSpec>) -> (Supervisor, Arc<Demand>) {
        let demand = Arc::new(Demand::default());
        (Supervisor::start(specs, Arc::clone(&demand)), demand)
    }

    /// How long something that a real process has to do first may take. It only decides how long a
    /// broken test takes to say so.
    const PATIENCE: Duration = Duration::from_secs(10);

    /// The pause between two looks at something that a real process has to do first.
    ///
    /// A paused clock keeps to real time in here, or minutes would pass on it while a process does
    /// the work of a moment. It gets ahead only where a test sleeps.
    async fn before_looking_again() {
        let pause = Duration::from_millis(10);
        let looked = Instant::now();
        tokio::time::sleep(pause).await;
        std::thread::sleep(pause.saturating_sub(looked.elapsed()));
    }

    /// Wait for a service to reach `phase` — the tests drive real processes, so every assertion
    /// about them is an assertion about something that has to *happen*.
    ///
    /// It has to be a phase that lasts for longer than [`PATIENCE`]. A shorter one can be over
    /// before a busy machine gets to look.
    async fn wait_for_phase(demand: &Demand, name: &str, phase: Phase) {
        let deadline = Instant::now() + PATIENCE;
        while demand.phase(name) != Some(phase) {
            assert!(
                Instant::now() < deadline,
                "{name} never reached {phase:?} (it is {:?})",
                demand.phase(name)
            );
            before_looking_again().await;
        }
    }

    /// Wait for a runner's own evidence that it ran: the file its command appends to on start.
    ///
    /// `Phase::Running` is not that evidence. These specs declare no `http_port`, so there is
    /// nothing for the tick to probe and [`listening`] says yes at once — the phase flips as soon
    /// as the child is *spawned*, while the shell behind it has still to reach its first command.
    /// Reading the file the moment the phase says Running is a race, and a loaded machine loses
    /// it.
    async fn wait_for_contents(path: &std::path::Path, want: &str) {
        let deadline = Instant::now() + PATIENCE;
        loop {
            let found = std::fs::read_to_string(path).unwrap_or_default();
            if found == want {
                return;
            }
            assert!(
                Instant::now() < deadline,
                "{} never became {want:?} (it is {found:?})",
                path.display(),
            );
            before_looking_again().await;
        }
    }

    /// Wait for anything else that a real process has to do first.
    async fn wait_for<T>(what: &str, mut look: impl FnMut() -> Option<T>) -> T {
        let deadline = Instant::now() + PATIENCE;
        loop {
            if let Some(found) = look() {
                return found;
            }
            assert!(Instant::now() < deadline, "never happened: {what}");
            before_looking_again().await;
        }
    }

    /// The core hot-reload contract: an added service starts, a removed one stops, and a service
    /// whose spec is unchanged is left strictly alone (same task, never bounced).
    #[tokio::test]
    async fn reconcile_adds_and_removes_without_touching_unchanged_services() {
        let (mut sup, _) = supervisor(vec![spec("keep", "sleep 30"), spec("drop", "sleep 30")]);
        assert_eq!(sup.len(), 2);
        let keep_task = sup.running["keep"].task.id();

        // Swap `drop` out for `add`, leaving `keep` byte-identical.
        let (started, stopped) =
            sup.reconcile(vec![spec("keep", "sleep 30"), spec("add", "sleep 30")]);
        assert_eq!((started, stopped), (1, 1), "one added, one removed");
        assert_eq!(sup.len(), 2);
        assert!(sup.running.contains_key("add"), "the new service started");
        assert!(
            !sup.running.contains_key("drop"),
            "the removed service is gone"
        );
        assert_eq!(
            sup.running["keep"].task.id(),
            keep_task,
            "an unchanged service must keep its original task — no restart"
        );

        sup.shutdown().await;
    }

    /// A service whose definition changed is restarted, not left running the stale command.
    #[tokio::test]
    async fn reconcile_restarts_a_service_whose_spec_changed() {
        let (mut sup, _) = supervisor(vec![spec("api", "sleep 30")]);
        let before = sup.running["api"].task.id();

        let (started, stopped) = sup.reconcile(vec![spec("api", "sleep 31")]);
        assert_eq!(
            (started, stopped),
            (1, 1),
            "respec counts as a stop then a start"
        );
        assert_eq!(sup.len(), 1);
        assert_ne!(
            sup.running["api"].task.id(),
            before,
            "a changed spec must produce a fresh task"
        );
        assert_eq!(sup.running["api"].spec.run, "sleep 31");

        sup.shutdown().await;
    }

    /// Reconciling to nothing stops everything; reconciling an empty supervisor is a no-op.
    #[tokio::test]
    async fn reconcile_handles_the_empty_cases() {
        let mut sup = Supervisor::default();
        assert_eq!(sup.reconcile(Vec::new()), (0, 0));

        sup.reconcile(vec![spec("only", "sleep 30")]);
        assert_eq!(sup.len(), 1);

        let (started, stopped) = sup.reconcile(Vec::new());
        assert_eq!((started, stopped), (0, 1));
        assert_eq!(sup.len(), 0);

        sup.shutdown().await;
    }

    /// The whole point of the policy: an on-demand service costs nothing until somebody visits it,
    /// and a visit is what starts it.
    #[tokio::test]
    async fn an_on_demand_service_is_not_launched_until_a_request_arrives() {
        let dir = scratch("start");
        let marker = dir.join("started");
        let mut spec = on_demand(
            "web",
            "printf x >> started; sleep 30",
            Duration::from_secs(60),
            Duration::from_secs(5),
        );
        spec.working_dir = dir.clone();

        let (sup, demand) = supervisor(vec![spec]);
        // Long enough that a service which *was* going to be launched at boot would have been.
        tokio::time::sleep(Duration::from_millis(150)).await;
        assert!(
            !marker.exists(),
            "an on-demand service must not be started at boot"
        );
        assert_eq!(demand.phase("web"), Some(Phase::IdleStopped));

        assert!(demand.touch("web"), "the front door can wake it");
        wait_for_phase(&demand, "web", Phase::Running).await;
        wait_for_contents(&marker, "x").await;

        sup.shutdown().await;
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// The idle stop, and the shape of it the operator asked for: `SIGTERM` first, and the service
    /// left idle-stopped rather than gone — a later request brings it back.
    #[tokio::test(start_paused = true)]
    async fn an_idle_service_is_stopped_with_a_signal_and_starts_again_on_the_next_request() {
        let dir = scratch("idle");
        let minute = Duration::from_secs(60);
        let spec = RunnerSpec {
            working_dir: dir.clone(),
            ..on_demand("web", "printf x >> starts; sleep 30", minute, minute)
        };
        let (sup, demand) = supervisor(vec![spec]);

        demand.touch("web");
        wait_for_phase(&demand, "web", Phase::Running).await;
        // Let the first process actually reach its command before the idle window takes it: a
        // start that was signalled before it ever wrote is not the first of the two starts this
        // is counting.
        wait_for_contents(&dir.join("starts"), "x").await;
        // Nothing asks for it again, so its idle window runs out. That it is gone long before its
        // grace window is over shows that the signal was enough.
        tokio::time::sleep(minute).await;
        wait_for_phase(&demand, "web", Phase::IdleStopped).await;

        demand.touch("web");
        wait_for_phase(&demand, "web", Phase::Running).await;
        // "xx": a second visit starts a second process, rather than finding the first one.
        wait_for_contents(&dir.join("starts"), "xx").await;

        tokio::time::resume();
        sup.shutdown().await;
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// The race the interruptible stop exists for: a request landing between the `SIGTERM` and the
    /// exit keeps the service, rather than being answered by a process that is on its way out.
    ///
    /// The runner ignores `SIGTERM` (`trap ""`), which is how the test can be *sure* it is still
    /// alive inside the grace window — a real service would be finishing a request there.
    #[tokio::test(start_paused = true)]
    async fn a_request_during_the_grace_window_cancels_the_stop() {
        let dir = scratch("rescue");
        let (grace, minute) = (Duration::from_secs(30), Duration::from_secs(60));
        let spec = RunnerSpec {
            working_dir: dir.clone(),
            ..on_demand(
                "web",
                "trap '' TERM; echo $$ >> starts; while :; do : > beat; sleep 0.05; done",
                minute,
                grace,
            )
        };
        let (sup, demand) = supervisor(vec![spec]);

        demand.touch("web");
        // Once it has written its pid down, it ignores the signal as well.
        let started = || {
            let starts = std::fs::read_to_string(dir.join("starts")).ok()?;
            starts.strip_suffix('\n')?.parse::<u32>().ok()
        };
        let pid = wait_for("the start", started).await;
        tokio::time::sleep(minute).await;
        wait_for_phase(&demand, "web", Phase::Draining).await;

        // A visitor arrives while the service is draining.
        assert!(demand.touch("web"));
        wait_for_phase(&demand, "web", Phase::Running).await;

        // And it is the *same* process: the escalation was cancelled, not survived by a new one.
        // Its next sign of life is what says so: a process that was killed a moment ago still has
        // its pid, and the supervisor may not have noticed yet.
        tokio::time::sleep(grace).await;
        std::fs::remove_file(dir.join("beat")).expect("it was running");
        wait_for("a sign of life", || dir.join("beat").exists().then_some(())).await;
        assert_eq!(demand.phase("web"), Some(Phase::Running));
        assert_eq!(
            started(),
            Some(pid),
            "the rescued service must not have been restarted"
        );
        assert!(adi_osext::pid_alive(pid), "or killed");

        sup.shutdown().await;
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// An `always` service is untouched by any of this: it starts at boot, is never registered as
    /// on-demand, and is never idle-stopped.
    #[tokio::test]
    async fn an_always_service_starts_at_boot_and_is_never_idle_stopped() {
        let dir = scratch("always");
        let spec = RunnerSpec {
            working_dir: dir.clone(),
            ..spec("web", "printf x >> started; sleep 30")
        };
        let (sup, demand) = supervisor(vec![spec]);

        wait_for_contents(&dir.join("started"), "x").await;
        assert_eq!(demand.phase("web"), None, "not an on-demand service");
        assert!(
            !demand.touch("web"),
            "and the front door has nothing to wake"
        );

        sup.shutdown().await;
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A scratch directory for a test that has to watch a process do something on disk.
    fn scratch(label: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "adi-hive-demand-{label}-{}-{:?}",
            std::process::id(),
            std::thread::current().id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("a scratch dir");
        dir
    }

    /// Stops and starts as the processes themselves see them: who is still there, and in what order
    /// they came and went. Unix only, like the process group all of it is about.
    #[cfg(unix)]
    mod groups {
        use std::path::{Path, PathBuf};

        use tokio::net::{TcpListener, TcpSocket};

        use super::*;

        /// A service that takes a moment to close, and longer while there is a file named `busy`. An
        /// instance started inside that time shows up in the log between its `stopping` and its
        /// `stopped`, and so does a second signal, which would tell a real one to hurry.
        ///
        /// It waits some twenty seconds at most for either, and holds none of the test's own output
        /// open: a run that fails must not leave it behind for good.
        const SERVER: &str = r#"
exec >/dev/null 2>&1
wait_while() {
    i=0
    while "$@"; do [ $((i += 1)) -le 400 ] || exit; sleep 0.05; done
}
serving() { [ -z "$asked" ]; }
trap 'asked=1' TERM
echo "started $VERSION" >> log
wait_while serving
trap 'echo "hurried $VERSION" >> log' TERM
echo "stopping $VERSION" >> log
sleep 0.3
wait_while [ -e busy ]
echo "stopped $VERSION" >> log
"#;

        /// The two places a service can have in its group: leading it, and behind a shell that dies
        /// on the signal and leaves it to finish alone.
        const LAYOUTS: [&str; 2] = ["exec sh server.sh", "sh server.sh & wait"];

        /// A leader that dies on the signal, in front of a process that ignores it.
        const STUBBORN: &str = r#"sh -c 'trap "" TERM; echo $$ > survivor; exec sleep 30' & wait"#;

        /// A directory with [`SERVER`] in it, and the file it logs to.
        fn server(label: &str) -> (PathBuf, PathBuf) {
            let dir = scratch(label);
            std::fs::write(dir.join("server.sh"), SERVER).expect("the server script");
            let log = dir.join("log");
            (dir, log)
        }

        /// `spec` run in `dir`, told apart from its other versions by an environment variable.
        fn version(dir: &Path, version: &str, spec: RunnerSpec) -> RunnerSpec {
            RunnerSpec {
                working_dir: dir.to_path_buf(),
                env: vec![("VERSION".to_string(), version.to_string())],
                ..spec
            }
        }

        /// A command that runs until the test writes down the exit code it is to end with.
        const UNTIL_TOLD: &str =
            "printf x >> starts; until [ -s code ]; do sleep 0.02; done; exit $(cat code)";

        /// A port on which the test does the answering, by listening on it when it wants to. Bound
        /// from the start, so that nobody else is handed the same one.
        fn closed_port() -> (TcpSocket, u16) {
            let socket = TcpSocket::new_v4().expect("a socket");
            socket
                .bind((std::net::Ipv4Addr::LOCALHOST, 0).into())
                .expect("a free port");
            let port = socket.local_addr().expect("its address").port();
            (socket, port)
        }

        /// Answer on such a port. The queue has room to spare: nobody takes what gets into it, and
        /// once it is full the port is as good as closed.
        fn answer_on(socket: TcpSocket) -> TcpListener {
            socket.listen(64).expect("the port")
        }

        /// The pid a command wrote down for the process it leaves behind, once it is all there.
        fn survivor(dir: &Path) -> Option<u32> {
            let written = std::fs::read_to_string(dir.join("survivor")).ok()?;
            written.strip_suffix('\n')?.parse().ok()
        }

        fn kill(pid: u32) {
            let _ = std::process::Command::new("/bin/kill")
                .arg(pid.to_string())
                .status();
        }

        /// Two instances of one service must never overlap: the new one fails on the port the old
        /// one is still giving up, or both hold something only one may. Every reload here lands
        /// while a stop is still running.
        #[tokio::test]
        async fn a_replacement_starts_only_when_the_instance_before_it_is_gone() {
            for run in LAYOUTS {
                let (dir, log) = server("replace");
                let api = |v| version(&dir, v, spec("api", run));
                let (mut sup, _) = supervisor(vec![api("1")]);
                wait_for_contents(&log, "started 1\n").await;

                // Changed twice in a row: 2 is replaced before it ever ran, so it is through 2
                // that 3 has to wait for 1.
                sup.reconcile(vec![api("2")]);
                sup.reconcile(vec![api("3")]);
                let replaced = "started 1\nstopping 1\nstopped 1\nstarted 3\n";
                wait_for_contents(&log, replaced).await;

                // Taken out by one reload and put back by the next.
                sup.reconcile(Vec::new());
                sup.reconcile(vec![api("4")]);
                let returned = format!("{replaced}stopping 3\nstopped 3\nstarted 4\n");
                wait_for_contents(&log, &returned).await;

                sup.shutdown().await;
                let _ = std::fs::remove_dir_all(&dir);
            }
        }

        /// The same handover on demand, with a visitor arriving in the middle of it: remembered,
        /// and answered by the new instance once the old one is out of the way.
        #[tokio::test]
        async fn a_request_during_a_replacement_waits_for_the_old_instance() {
            for run in LAYOUTS {
                let (dir, log) = server("visit");
                let minute = Duration::from_secs(60);
                let web = |v| version(&dir, v, on_demand("web", run, minute, minute));
                let (mut sup, demand) = supervisor(vec![web("1")]);
                demand.touch("web");
                wait_for_contents(&log, "started 1\n").await;

                sup.reconcile(vec![web("2")]);
                assert!(
                    demand.touch("web"),
                    "the replacement can already be asked for"
                );
                wait_for_contents(&log, "started 1\nstopping 1\nstopped 1\nstarted 2\n").await;

                sup.shutdown().await;
                let _ = std::fs::remove_dir_all(&dir);
            }
        }

        /// A hive that exits right after a reload still waits for what that reload stopped.
        #[tokio::test]
        async fn shutdown_waits_for_a_service_the_last_reload_removed() {
            let (dir, log) = server("removed");
            let (mut sup, _) = supervisor(vec![version(&dir, "1", spec("api", LAYOUTS[0]))]);
            wait_for_contents(&log, "started 1\n").await;

            sup.reconcile(Vec::new());
            sup.shutdown().await;
            assert_eq!(
                std::fs::read_to_string(&log).expect("the log"),
                "started 1\nstopping 1\nstopped 1\n",
                "shutdown must not return while the old instance is still closing"
            );
            let _ = std::fs::remove_dir_all(&dir);
        }

        /// What ignores `SIGTERM` is killed even when the leader it was started by is long gone.
        #[tokio::test]
        async fn a_stop_kills_what_outlives_its_leader() {
            let dir = scratch("stubborn");
            let (sup, _) = supervisor(vec![version(&dir, "1", spec("api", STUBBORN))]);
            let survivor = wait_for("the survivor", || survivor(&dir)).await;

            sup.shutdown().await;
            assert!(
                !adi_osext::pid_alive(survivor),
                "a stopped service must not leave a process holding its port"
            );
            let _ = std::fs::remove_dir_all(&dir);
        }

        /// The idle stop answers for the whole group too, inside its own grace window.
        #[tokio::test]
        async fn an_idle_stop_kills_what_outlives_its_leader() {
            let dir = scratch("idle-stubborn");
            let web = on_demand(
                "web",
                STUBBORN,
                Duration::from_millis(150),
                Duration::from_millis(200),
            );
            let (sup, demand) = supervisor(vec![version(&dir, "1", web)]);
            // Touched until the survivor is in place, or the idle window could close on a group
            // that is still being put together.
            let survivor = wait_for("the survivor", || {
                demand.touch("web");
                survivor(&dir)
            })
            .await;

            wait_for("the idle stop", || {
                (demand.phase("web") == Some(Phase::IdleStopped)).then_some(())
            })
            .await;
            assert!(
                !adi_osext::pid_alive(survivor),
                "idle-stopped has to mean that nothing is running"
            );
            sup.shutdown().await;
            let _ = std::fs::remove_dir_all(&dir);
        }

        /// A visitor who arrives when the service is already closing gets a new instance without
        /// asking twice, but only after the old one. That one has its own grace window to finish
        /// in, visitor or not, and not the shorter one of a shutdown.
        #[tokio::test(start_paused = true)]
        async fn a_visitor_neither_meets_nor_hurries_a_service_that_is_closing() {
            for run in LAYOUTS {
                let (dir, log) = server("closing");
                let (_silent, port) = closed_port();
                let (idle, minute) = (Duration::from_millis(150), Duration::from_secs(60));
                let web = RunnerSpec {
                    http_port: Some(port),
                    ..on_demand("web", run, idle, minute)
                };
                let (sup, demand) = supervisor(vec![version(&dir, "1", web)]);
                let logged = || std::fs::read_to_string(&log).unwrap_or_default();
                wait_for("the first start", || {
                    demand.touch("web");
                    logged().starts_with("started 1\n").then_some(())
                })
                .await;
                std::fs::write(dir.join("busy"), "").expect("something to finish");
                wait_for("the idle stop", || {
                    logged().contains("stopping 1\n").then_some(())
                })
                .await;

                demand.touch("web");
                tokio::time::sleep(TERM_GRACE * 2).await;
                std::fs::remove_file(dir.join("busy")).expect("something to finish");
                wait_for("the next start", || {
                    (demand.phase("web") == Some(Phase::Starting)).then_some(())
                })
                .await;
                // Kept up from here on, so the next instance is not idle-stopped as well.
                let log = wait_for("its first word", || {
                    demand.touch("web");
                    let log = logged();
                    (log.matches("started 1\n").count() == 2).then_some(log)
                })
                .await;
                assert_eq!(log, "started 1\nstopping 1\nstopped 1\nstarted 1\n");
                tokio::time::resume();
                sup.shutdown().await;
                tokio::time::pause();
                let _ = std::fs::remove_dir_all(&dir);
            }
        }

        /// A visitor who comes too late waits for what is left of the grace window, and then the
        /// service starts without being asked for again. A hive that exits does not sit it out.
        #[tokio::test(start_paused = true)]
        async fn a_visitor_waits_for_the_grace_window_and_a_shutdown_does_not() {
            let dir = scratch("window");
            let (_silent, port) = closed_port();
            let (second, minute) = (Duration::from_secs(1), Duration::from_secs(60));
            let web = RunnerSpec {
                http_port: Some(port),
                ..on_demand("web", STUBBORN, Duration::from_millis(150), minute)
            };
            let (sup, demand) = supervisor(vec![version(&dir, "1", web)]);
            let is = |phase| (demand.phase("web") == Some(phase)).then_some(());
            let visited_too_late = async |before: Option<u32>| {
                let survivor = wait_for("the survivor", || {
                    demand.touch("web");
                    survivor(&dir).filter(|pid| Some(*pid) != before)
                })
                .await;
                wait_for("the idle stop", || is(Phase::Draining)).await;
                tokio::time::sleep(minute / 2).await;
                demand.touch("web");
                survivor
            };

            let first = visited_too_late(None).await;
            tokio::time::sleep(second * 29).await;
            assert!(adi_osext::pid_alive(first), "it had a second left");
            wait_for("the next start", || is(Phase::Starting)).await;
            assert!(!adi_osext::pid_alive(first), "its window was over");

            let next = visited_too_late(Some(first)).await;
            tokio::time::sleep(second).await;
            let asked = tokio::time::Instant::now();
            sup.shutdown().await;
            let took = asked.elapsed();
            assert!(took < minute / 3, "the shutdown took {took:?}");
            wait_for("the last kill", || {
                (!adi_osext::pid_alive(next)).then_some(())
            })
            .await;
            let _ = std::fs::remove_dir_all(&dir);
        }

        /// A service that dies and is started again does not meet what its last instance left
        /// running, whether the policy starts it again or the next visitor does.
        #[tokio::test]
        async fn a_relaunch_does_not_meet_what_the_last_run_left_behind() {
            let run = r#"
                if [ -e survivor ]; then
                    kill -0 "$(cat survivor)" 2>/dev/null && echo met >> log || echo alone >> log
                    exec sleep 30
                fi
                sleep 30 & echo $! > survivor
                exit 1"#;
            let minute = Duration::from_secs(60);
            for service in [
                RunnerSpec {
                    restart: RestartPolicy::Always,
                    ..spec("api", run)
                },
                on_demand("api", run, minute, minute),
            ] {
                let dir = scratch("relaunch");
                let (sup, demand) = supervisor(vec![version(&dir, "1", service)]);
                let found = wait_for("the second run", || {
                    demand.touch("api");
                    std::fs::read_to_string(dir.join("log"))
                        .ok()
                        .filter(|log| log.ends_with('\n'))
                })
                .await;
                assert_eq!(found, "alone\n");
                sup.shutdown().await;
                let _ = std::fs::remove_dir_all(&dir);
            }
        }

        /// A command that is finished with is another matter: nothing takes its place, so what it
        /// left running may be the whole point of it.
        #[tokio::test]
        async fn what_a_finished_command_left_running_is_left_alone() {
            for (what, restart, run) in [
                (
                    "restart: no",
                    RestartPolicy::Never,
                    "sleep 30 & echo $! > survivor; exit 1",
                ),
                (
                    "restart: on-failure, after a success",
                    RestartPolicy::OnFailure,
                    "sleep 30 & echo $! > survivor",
                ),
            ] {
                let dir = scratch("finished");
                let once = RunnerSpec {
                    restart,
                    ..spec("once", run)
                };
                let (sup, _) = supervisor(vec![version(&dir, "1", once)]);
                let survivor = wait_for("the command", || survivor(&dir)).await;
                wait_for("its end", || {
                    sup.running["once"].task.is_finished().then_some(())
                })
                .await;

                assert!(adi_osext::pid_alive(survivor), "{what}: left alone");
                kill(survivor);
                sup.shutdown().await;
                let _ = std::fs::remove_dir_all(&dir);
            }
        }

        /// On demand the next request does take the command's place. So what one that ended well
        /// left running has to go, unless it can be the service itself, put in the background: that
        /// one answers, or is still coming up.
        #[tokio::test]
        async fn what_an_on_demand_command_left_running_goes_once_its_server_has_ended() {
            let minute = Duration::from_secs(60);
            for (what, answered, answers) in [
                ("nothing has answered yet", false, false),
                ("it answers", true, true),
                ("it no longer answers", true, false),
            ] {
                let dir = scratch("helpers");
                let (socket, port) = closed_port();
                let run = format!("sleep 30 & echo $! > survivor; {UNTIL_TOLD}");
                let web = RunnerSpec {
                    http_port: Some(port),
                    ..on_demand("web", &run, minute, minute)
                };
                let mut listener = if answered {
                    Some(answer_on(socket))
                } else {
                    None
                };
                let (sup, demand) = supervisor(vec![version(&dir, "1", web)]);
                let is = |phase| (demand.phase("web") == Some(phase)).then_some(());
                demand.touch("web");
                let survivor = wait_for("the command", || survivor(&dir)).await;
                if answered {
                    wait_for("an answer", || is(Phase::Running)).await;
                }

                if !answers {
                    drop(listener.take());
                }
                std::fs::write(dir.join("code"), "0").expect("the exit code");
                wait_for("its end", || is(Phase::IdleStopped)).await;
                let left_alone = answers || !answered;
                assert_eq!(adi_osext::pid_alive(survivor), left_alone, "{what}");
                if left_alone {
                    kill(survivor);
                }
                sup.shutdown().await;
                let _ = std::fs::remove_dir_all(&dir);
            }
        }

        /// An open page asks for its service every few seconds, and its API calls ask in between.
        /// None of them may start one that dies at startup before its backoff is over.
        #[tokio::test]
        async fn requests_do_not_hurry_a_service_that_dies_at_startup() {
            let dir = scratch("dies");
            let minute = Duration::from_secs(60);
            let web = on_demand("web", "printf x >> starts; exit 1", minute, minute);
            // Timed from before the first request, so that a slow machine can only add to it.
            let asked = Instant::now();
            let (sup, demand) = supervisor(vec![version(&dir, "1", web)]);
            wait_for("the third start", || {
                demand.touch("web");
                let starts = std::fs::read_to_string(dir.join("starts")).unwrap_or_default();
                (starts.len() >= 3).then_some(())
            })
            .await;
            let took = asked.elapsed();
            assert!(
                took >= INITIAL_BACKOFF + next_backoff(INITIAL_BACKOFF),
                "started three times within {took:?}"
            );
            sup.shutdown().await;
            let _ = std::fs::remove_dir_all(&dir);
        }

        /// Have this test's warnings written to a file in `dir` for as long as the guard is kept.
        /// They are all logged on its own thread, where `#[tokio::test]` runs every task.
        fn log_warnings(dir: &Path) -> (PathBuf, impl Sized) {
            let log = dir.join("warnings");
            // A second dispatcher, which hears nothing. With only one registered, `tracing` settles
            // whether a line is wanted by asking the thread that reaches it first, so a test on
            // another thread, with no subscriber, could switch the line off for this one too.
            let second = tracing::Dispatch::new(tracing_subscriber::registry());
            let subscriber = tracing_subscriber::fmt()
                .with_max_level(tracing::Level::WARN)
                .with_ansi(false)
                .with_writer(std::fs::File::create(&log).expect("the log"))
                .finish();
            (log, (second, tracing::subscriber::set_default(subscriber)))
        }

        /// The warnings about `service` in that log.
        fn warnings(log: &Path, service: &str) -> Vec<String> {
            let service = format!(" service={service} ");
            std::fs::read_to_string(log)
                .expect("the log")
                .lines()
                .filter(|line| line.contains(&service))
                .map(String::from)
                .collect()
        }

        /// The failed starts among them, which say how long the next one has to wait.
        fn failed_starts(log: &Path, service: &str) -> Vec<String> {
            let mut warnings = warnings(log, service);
            warnings.retain(|line| line.contains(" delay="));
            warnings
        }

        /// A failed start is a warning, the level the diagnostics store keeps, and names its cause.
        /// While it holds the next one back the service reads as down, and a request is remembered.
        /// A command that ends well is no exception: whoever asked for it got no answer.
        #[tokio::test]
        async fn a_failed_start_says_why_and_holds_the_next_one_back() {
            let dir = scratch("held-back");
            let minute = Duration::from_secs(60);
            let causes = [
                ("crashes", "reason=exited with code 3 "),
                ("finishes", "reason=exited with code 0 "),
                ("nowhere", "error=No such file or directory "),
            ];
            let (log, _logging) = log_warnings(&dir);
            let (sup, demand) = supervisor(vec![
                on_demand("crashes", "exit 3", minute, minute),
                on_demand("finishes", "exit 0", minute, minute),
                RunnerSpec {
                    working_dir: dir.join("gone"),
                    ..on_demand("nowhere", "exit 0", minute, minute)
                },
            ]);
            for (nth, delay) in ["delay=500ms", "delay=1s"].into_iter().enumerate() {
                // One request each, and the second time round it finds the service held back.
                for (service, _) in causes {
                    demand.touch(service);
                }
                for (service, cause) in causes {
                    let said = wait_for("a failed start", || {
                        failed_starts(&log, service).into_iter().nth(nth)
                    })
                    .await;
                    assert!(said.contains(cause) && said.contains(delay), "{said}");
                    assert_eq!(demand.phase(service), Some(Phase::IdleStopped), "{said}");
                }
            }
            sup.shutdown().await;
            let _ = std::fs::remove_dir_all(&dir);
        }

        /// A start is a success once the service has answered for a while. That its command ran for a
        /// while is none: it may have been building. A crash is a warning in any case.
        #[tokio::test(start_paused = true)]
        async fn a_start_has_failed_unless_the_service_stayed_up() {
            let (second, minute) = (Duration::from_secs(1), Duration::from_secs(60));
            for (what, boot, up, code, warned, held_back) in [
                ("breaks while it builds", minute, None, 1, true, true),
                ("ends before it answers", minute, None, 0, true, true),
                (
                    "dies as soon as it is up",
                    minute,
                    Some(second),
                    1,
                    true,
                    true,
                ),
                ("crashes later", second, Some(minute), 1, true, false),
                ("ends well later", second, Some(minute), 0, false, false),
            ] {
                let dir = scratch("stays-up");
                let (socket, port) = closed_port();
                let hour = Duration::from_hours(1);
                let web = RunnerSpec {
                    http_port: Some(port),
                    ..on_demand("web", UNTIL_TOLD, hour, hour)
                };
                let (log, _logging) = log_warnings(&dir);
                let (sup, demand) = supervisor(vec![version(&dir, "1", web)]);
                let is = |phase| (demand.phase("web") == Some(phase)).then_some(());
                demand.touch("web");
                wait_for("the start", || dir.join("starts").exists().then_some(())).await;

                tokio::time::sleep(boot).await;
                let mut _listener = None;
                if let Some(up) = up {
                    _listener = Some(answer_on(socket));
                    wait_for("an answer", || is(Phase::Running)).await;
                    tokio::time::sleep(up).await;
                }
                std::fs::write(dir.join("code"), code.to_string()).expect("the exit code");
                wait_for("the end", || is(Phase::IdleStopped)).await;
                std::fs::remove_file(dir.join("code")).expect("the exit code");
                let said = warnings(&log, "web");
                assert_eq!(!said.is_empty(), warned, "{what}: {said:?}");
                let failed = failed_starts(&log, "web");
                assert_eq!(!failed.is_empty(), held_back, "{what}: {said:?}");

                demand.touch("web");
                tokio::time::sleep(INITIAL_BACKOFF / 2).await;
                assert_eq!(is(Phase::IdleStopped).is_some(), held_back, "{what}: held");
                tokio::time::sleep(INITIAL_BACKOFF).await;
                assert_eq!(is(Phase::IdleStopped), None, "{what}: started again");

                tokio::time::resume();
                sup.shutdown().await;
                tokio::time::pause();
                let _ = std::fs::remove_dir_all(&dir);
            }
        }

        /// Being stopped for quiet is the policy at work and not a failed start: it is no warning,
        /// and the failures from before a run that lasted until then no longer count.
        #[tokio::test]
        async fn an_idle_stop_is_not_a_failed_start() {
            let dir = scratch("recovers");
            let web = on_demand(
                "web",
                "[ -e broken ] && exit 1; : > up; exec sleep 30",
                Duration::from_millis(150),
                Duration::from_secs(60),
            );
            let broken = dir.join("broken");
            std::fs::write(&broken, "").expect("a reason to fail");
            let (log, _logging) = log_warnings(&dir);
            let (sup, demand) = supervisor(vec![version(&dir, "1", web)]);
            wait_for("a failed start", || {
                demand.touch("web");
                failed_starts(&log, "web").pop()
            })
            .await;

            std::fs::remove_file(&broken).expect("the reason to fail");
            wait_for("a start that works", || {
                demand.touch("web");
                dir.join("up").exists().then_some(())
            })
            .await;
            let failed = failed_starts(&log, "web").len();
            wait_for("the idle stop", || {
                (demand.phase("web") == Some(Phase::IdleStopped)).then_some(())
            })
            .await;

            std::fs::write(&broken, "").expect("a reason to fail");
            let said = wait_for("the next failed start", || {
                demand.touch("web");
                failed_starts(&log, "web").into_iter().nth(failed)
            })
            .await;
            assert!(
                said.contains("reason=exited with code 1 ") && said.contains("delay=500ms"),
                "the first one after the stop, and held back like a first one: {said}"
            );
            sup.shutdown().await;
            let _ = std::fs::remove_dir_all(&dir);
        }

        /// A reaped leader's pid can be handed to a stranger, and then so is the group it names.
        /// The number is borrowed here from a second runner instead of waiting for the kernel to
        /// reuse one, and that runner's own ending says which signals reached it.
        #[tokio::test]
        async fn a_group_that_took_over_the_leaders_pid_is_not_signalled() {
            let mut ours = spawn(&spec("ours", "exit 0")).expect("sh");
            let mut stranger = spawn(&spec("stranger", "exec sleep 30")).expect("sh");
            let _ = ours.wait().await;
            let reused = stranger.id().expect("it is still running");

            assert!(
                !group_alive(&ours, reused),
                "it answers, but it is not ours"
            );
            signal_group(&ours, reused, "KILL");

            assert!(group_alive(&stranger, reused), "its own supervisor sees it");
            signal_group(&stranger, reused, "TERM");
            let ending = stranger.wait().await.expect("it is reaped");
            assert_eq!(how_it_ended(ending), "was killed by signal 15");
        }
    }

    #[test]
    fn backoff_doubles_and_saturates() {
        assert_eq!(
            next_backoff(Duration::from_millis(500)),
            Duration::from_secs(1)
        );
        assert_eq!(next_backoff(Duration::from_secs(20)), MAX_BACKOFF);
        assert_eq!(next_backoff(MAX_BACKOFF), MAX_BACKOFF);
    }
}
