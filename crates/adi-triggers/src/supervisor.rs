//! Keeps background triggers alive.
//!
//! A [background](crate::KIND_BACKGROUND) trigger is a long-lived independent process, and
//! `enabled` is its power switch: while it is on, the supervisor keeps the code block running,
//! relaunching it with exponential backoff whenever it exits; turning it off stops the process.
//! Editing a running trigger's code restarts it, and nothing else — the untouched ones keep
//! running.
//!
//! The desired state is simply *what the store says*: the supervisor re-reads it every
//! [`TICK`] (and immediately whenever [`Supervisor::poke`] is called after a save), so any
//! writer — the API, the CLI, a hand-edited TOML — steers it without an IPC path. Each live
//! process publishes its [`RunState`](crate::RunState) so other processes can report status.
//!
//! A manifest that does not load says nothing either way, and is often one that somebody is in the
//! middle of editing. Its trigger is left as it is, running or not, until the file is fixed or
//! deleted, and the others are supervised as ever.
//!
//! A store has **one** supervisor, however many apps are open on it. The first to start locks the
//! store for as long as it runs; any other stands by, and takes over within a [`TICK`] of the lock
//! coming free. Two at work would each launch a copy of every trigger, publish theirs over the
//! other's, and take the other's for orphans.

use std::collections::{BTreeMap, BTreeSet};
use std::fs::File;
use std::io::Write as _;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use tokio::process::{Child, Command};
use tokio::sync::{Notify, watch};
use tokio::task::JoinHandle;
use tracing::{debug, info, warn};

use adi_config::now_unix;

use crate::fire;
use crate::listing::newly_broken;
use crate::run::RunState;
use crate::trigger::Trigger;
use crate::{BrokenTrigger, Triggers};

/// How often the desired state is re-read from the store, and how often a live process
/// refreshes its heartbeat. Well under the run state's staleness window, so a healthy trigger
/// never blinks to "stopped". Also how often a supervisor standing by looks whether the store
/// has come free.
const TICK: Duration = Duration::from_secs(3);

/// First delay before relaunching a code block that exited; doubles on each successive exit.
const INITIAL_BACKOFF: Duration = Duration::from_millis(500);

/// Ceiling for the relaunch backoff — a permanently broken code block retries this often.
const MAX_BACKOFF: Duration = Duration::from_secs(30);

/// A process that ran at least this long before exiting is treated as healthy, so its backoff
/// (and restart count) resets — a daily job that runs for an hour isn't a crash loop.
const STABLE_RUNTIME: Duration = Duration::from_secs(30);

/// How long to wait after `SIGTERM` before escalating to `SIGKILL` when stopping.
const TERM_GRACE: Duration = Duration::from_secs(5);

/// What the supervisor watches for change. A trigger whose spec is byte-identical across a
/// reconcile is left strictly alone; any difference restarts it, which is exactly the behavior
/// a human editing a running bot's code expects.
#[derive(Debug, Clone, PartialEq, Eq)]
struct Spec {
    name: String,
    runtime: String,
    code: String,
    extra: BTreeMap<String, String>,
    /// Bumped by [`Supervisor::request_restart`] to force an otherwise-unchanged trigger to
    /// restart.
    epoch: u64,
}

impl Spec {
    /// The spec for a trigger the supervisor should be running, at the given restart epoch.
    fn of(trigger: &Trigger, epoch: u64) -> Self {
        Self {
            name: trigger.name.clone(),
            runtime: trigger.manifest.runtime.clone(),
            code: trigger.manifest.code.clone(),
            extra: trigger.manifest.extra.clone(),
            epoch,
        }
    }
}

/// One supervised trigger: the spec it was started from, its private stop signal, and the task
/// driving it. Each gets its **own** stop signal rather than sharing one — that is what lets a
/// reconcile stop a single trigger while the others keep running untouched.
#[derive(Debug)]
struct Running {
    spec: Spec,
    shutdown: watch::Sender<bool>,
    task: JoinHandle<()>,
}

/// Supervises the store's enabled background triggers. Cheap to clone behind an `Arc`; hold one
/// for as long as the triggers should stay up, and [`Supervisor::shutdown`] it to stop them all.
#[derive(Debug)]
pub struct Supervisor {
    store: Triggers,
    /// Wakes the reconcile loop early, so a save takes effect now rather than at the next tick.
    wake: Notify,
    /// Per-trigger restart epochs, bumped to force a restart.
    epochs: std::sync::Mutex<BTreeMap<String, u64>>,
    /// Set while the store is another supervisor's and this one only waits for it.
    standing_by: AtomicBool,
    /// Stops the reconcile loop itself.
    shutdown: watch::Sender<bool>,
    /// Flipped once the loop has torn every supervised process down, so [`Supervisor::stop`]
    /// can wait for that rather than racing the host's exit.
    done: watch::Sender<bool>,
}

impl Supervisor {
    /// Start supervising `store`'s background triggers: spawns the reconcile loop and returns
    /// immediately. Triggers come up over the next moment, not synchronously.
    ///
    /// While another supervisor has the store, this one stands by instead: it launches nothing,
    /// kills nothing, and takes over once the other is gone.
    ///
    /// # Panics
    /// If called outside a tokio runtime.
    #[must_use]
    pub fn start(store: Triggers) -> Arc<Self> {
        let (supervisor, rx) = Self::new(store);
        let lock = supervisor.claim();
        // One-off fires are another matter — they are left to finish — but the files staged for
        // them are only ever removed by the host that fired them, and that host is gone.
        fire::sweep_orphaned_event_files(&supervisor.store.dir());
        tokio::spawn(Arc::clone(&supervisor).run(lock, rx));
        supervisor
    }

    /// A supervisor that supervises nothing: every [`poke`](Self::poke) and
    /// [`request_restart`](Self::request_restart) is accepted and quietly goes nowhere, because
    /// no reconcile loop is listening. For hosts that only need to satisfy the interface —
    /// tests, and any tool that mutates trigger definitions without owning their processes.
    #[must_use]
    pub fn inert(store: Triggers) -> Arc<Self> {
        Self::new(store).0
    }

    /// The shared state, plus the shutdown receiver the reconcile loop would watch. Creating it
    /// touches no runtime, which is what makes [`inert`](Self::inert) possible.
    fn new(store: Triggers) -> (Arc<Self>, watch::Receiver<bool>) {
        let (shutdown, rx) = watch::channel(false);
        let (done, _) = watch::channel(false);
        (
            Arc::new(Self {
                store,
                wake: Notify::new(),
                epochs: std::sync::Mutex::new(BTreeMap::new()),
                standing_by: AtomicBool::new(false),
                shutdown,
                done,
            }),
            rx,
        )
    }

    /// Re-read the store now instead of waiting for the next tick. Call it after any write that
    /// changes what should be running — a save, an enable, a delete.
    pub fn poke(&self) {
        self.wake.notify_one();
    }

    /// Restart a trigger even though its definition didn't change (the Restart action): bump its
    /// epoch so the next reconcile sees a different spec, and wake that reconcile.
    ///
    /// Epochs live in memory, so while this supervisor is standing by, the one that runs the
    /// trigger never sees the bump. It does relaunch whatever exits, so then the process itself is
    /// told to.
    pub fn request_restart(&self, name: &str) {
        if let Ok(mut epochs) = self.epochs.lock() {
            *epochs.entry(name.to_string()).or_default() += 1;
        }
        self.poke();
        if self.standing_by.load(Ordering::Relaxed)
            && let Some(state) = self.store.status(name)
            && is_recorded_process(&state)
        {
            signal_group(state.pid, "TERM");
        }
    }

    /// Signal the reconcile loop to stop, without waiting. Prefer [`Supervisor::stop`] at
    /// shutdown — returning before the children are down is what leaks them.
    pub fn shutdown(&self) {
        let _ = self.shutdown.send(true);
    }

    /// Stop every supervised trigger and wait for them to actually exit.
    ///
    /// A supervised process runs in its own process group so the supervisor can signal its whole
    /// tree — which also means it does *not* die with its host. Exiting without waiting here
    /// orphans one process per background trigger, so a host that wants a clean shutdown must
    /// await this. Gives up after `grace` so a wedged code block can't block the host's exit.
    pub async fn stop(&self, grace: Duration) {
        let mut done = self.done.subscribe();
        if self.shutdown.send(true).is_err() {
            return;
        }
        let _ = tokio::time::timeout(grace, done.changed()).await;
    }

    /// Become the store's supervisor, if it has none: lock it, and kill what the last one left
    /// running. `None` while it is another's.
    fn claim(&self) -> Option<File> {
        let lock = match self.store.lock_supervision() {
            Ok(Some(lock)) => lock,
            Ok(None) => {
                // Only on the way in: the other app can go on for days, and this is asked every
                // tick.
                if !self.standing_by.swap(true, Ordering::Relaxed) {
                    warn!("another app is running this store's background triggers; standing by");
                }
                return None;
            }
            Err(e) => {
                warn!(error = %e, "couldn't lock the trigger store; will retry");
                return None;
            }
        };
        if self.standing_by.swap(false, Ordering::Relaxed) {
            info!("taking over this store's background triggers");
        }
        // Anything still running from a previous supervisor is an orphan: its processes live in
        // their own process groups, so a hard-killed host leaves them behind. Clear them before
        // starting, or every restart of the host leaks another copy of every background trigger.
        self.reap_orphans();
        Some(lock)
    }

    /// Kill anything a previous supervisor left running. Only for the holder of the store's lock.
    ///
    /// Every state published at this moment belongs to a *previous* run — this supervisor has
    /// published nothing yet, and the lock says there is no other. Freshness is deliberately not
    /// consulted: the host is restarted in seconds, so a hard-killed supervisor leaves a heartbeat
    /// that still looks alive, and skipping those is exactly how a leak survives a restart. Safety
    /// comes from identity instead — a pid is only signalled while it is *still the process the
    /// state recorded* ([`is_recorded_process`]) — so a recycled pid is never hit.
    fn reap_orphans(&self) {
        for (name, state) in self.store.published_run_states() {
            if is_recorded_process(&state) {
                info!(trigger = %name, pid = state.pid, "killing orphaned trigger process");
                signal_group(state.pid, "KILL");
            }
            self.store.clear_run_state(&name);
        }
    }

    /// What [`start`](Self::start) spawns: stand by until the store is this supervisor's, then
    /// supervise it, until told to stop.
    async fn run(self: Arc<Self>, mut lock: Option<File>, mut rx: watch::Receiver<bool>) {
        while lock.is_none() && self.next_tick(&mut rx).await {
            let supervisor = Arc::clone(&self);
            lock = tokio::task::spawn_blocking(move || supervisor.claim())
                .await
                .unwrap_or_default();
        }
        if lock.is_some() {
            self.reconcile_loop(&mut rx).await;
        }
        // Only now that every process is down: whoever has the store next kills what it finds
        // still running.
        if let Some(lock) = lock {
            let _ = lock.unlock();
        }
        let _ = self.done.send(true);
    }

    /// Wait for the next tick, or for a poke before it. `false` once told to stop.
    async fn next_tick(&self, rx: &mut watch::Receiver<bool>) -> bool {
        tokio::select! {
            () = tokio::time::sleep(TICK) => {}
            () = self.wake.notified() => debug!("triggers supervisor poked"),
            _ = rx.changed() => return false,
        }
        !*rx.borrow_and_update()
    }

    /// The reconcile loop: bring the running set in line with the store, then wait for the next
    /// tick, a poke, or shutdown.
    async fn reconcile_loop(self: &Arc<Self>, rx: &mut watch::Receiver<bool>) {
        let mut running: BTreeMap<String, Running> = BTreeMap::new();
        let mut stopping: BTreeMap<String, JoinHandle<()>> = BTreeMap::new();
        let mut told = BTreeSet::new();
        loop {
            // Reading the store is the only disk work a tick does, so it is the only part that
            // goes to the blocking pool. Everything the reconcile does with the answer is
            // in-memory, and keeping it here is what lets `running` stay a plain local.
            let supervisor = Arc::clone(self);
            match tokio::task::spawn_blocking(move || supervisor.wanted()).await {
                Ok(Ok((wanted, broken))) => {
                    for b in newly_broken(&broken, &mut told) {
                        warn!(trigger = %b.name, error = %b.error.reason(), "this trigger's manifest does not load; leaving it as it is, running or not, until the file is fixed or deleted");
                    }
                    self.reconcile(wanted, &broken, &mut running, &mut stopping);
                }
                Ok(Err(e)) => {
                    warn!(error = %e, "couldn't read triggers; leaving the running set alone")
                }
                Err(e) => {
                    warn!(error = %e, "reading triggers failed; leaving the running set alone")
                }
            }

            if !self.next_tick(rx).await {
                break;
            }
        }

        info!(count = running.len(), "stopping supervised triggers");
        for r in running.values() {
            let _ = r.shutdown.send(true);
        }
        let tasks = running.into_values().map(|r| r.task);
        for task in tasks.chain(stopping.into_values()) {
            let _ = task.await;
        }
    }

    /// Start what should be running and isn't, stop what shouldn't, and restart anything whose
    /// spec changed. A trigger whose spec is byte-identical is never bounced.
    ///
    /// `wanted` is read by the caller ([`Self::reconcile_loop`]) rather than here, so the disk
    /// read can happen off the async runtime while this stays pure bookkeeping.
    ///
    /// A `broken` trigger is missing from `wanted` whatever its manifest was meant to say, so being
    /// missing is no reason to stop it.
    ///
    /// `stopping` keeps the task of a trigger that was told to stop until it has. That can take
    /// longer than it takes for the trigger to be wanted again, and then the new task has to
    /// [wait for it](supervise).
    fn reconcile(
        &self,
        mut wanted: BTreeMap<String, Spec>,
        broken: &[BrokenTrigger],
        running: &mut BTreeMap<String, Running>,
        stopping: &mut BTreeMap<String, JoinHandle<()>>,
    ) {
        stopping.retain(|_, task| !task.is_finished());

        // Drop anything no longer wanted, or wanted differently. A changed one is restarted by
        // being stopped here and re-started below, since it stays in `wanted`.
        let stale: Vec<String> = running
            .iter()
            .filter(|(name, r)| wanted.get(*name) != Some(&r.spec))
            .filter(|(name, _)| !broken.iter().any(|b| b.name == **name))
            .map(|(name, _)| name.clone())
            .collect();
        for name in stale {
            if let Some(r) = running.remove(&name) {
                info!(trigger = %name, "stopping (disabled, deleted, or changed)");
                // Signal and move on: awaiting here would block reconciles for the whole
                // SIGTERM grace period.
                let _ = r.shutdown.send(true);
                stopping.insert(name, r.task);
            }
        }

        // Whatever isn't already running is new (or was just stopped for a respec).
        wanted.retain(|name, _| !running.contains_key(name));
        for (name, spec) in wanted {
            info!(trigger = %name, runtime = %spec.runtime, "starting background trigger");
            let (shutdown, rx) = watch::channel(false);
            let last = stopping.remove(&name);
            let task = tokio::spawn(supervise(self.store.clone(), spec.clone(), last, rx));
            running.insert(
                name,
                Running {
                    spec,
                    shutdown,
                    task,
                },
            );
        }
    }

    /// The triggers that should be running right now: every enabled background trigger with a
    /// code block, at its current restart epoch. And the ones there is no telling about, because
    /// their manifests do not load.
    fn wanted(&self) -> crate::Result<(BTreeMap<String, Spec>, Vec<BrokenTrigger>)> {
        let epochs = self.epochs.lock().ok();
        let listing = self.store.list_tolerant()?;
        let wanted = listing
            .triggers
            .into_iter()
            .filter(|t| {
                t.manifest.enabled
                    && t.manifest.is_background()
                    && !t.manifest.code.trim().is_empty()
            })
            .map(|t| {
                let epoch = epochs
                    .as_ref()
                    .and_then(|e| e.get(&t.name).copied())
                    .unwrap_or_default();
                (t.name.clone(), Spec::of(&t, epoch))
            })
            .collect();
        Ok((wanted, listing.broken))
    }
}

/// Supervise one trigger: launch, watch, relaunch with backoff — until the stop signal arrives.
///
/// `last` is the task that ran this trigger before, if it may still be stopping, and nothing is
/// launched until it has. Two processes would otherwise overlap for as long as the old one takes to
/// exit. And its task ends by clearing the trigger's run state, which by then would be the new
/// process's: a host killed before the next heartbeat would leave that process running with
/// nothing on record to reap it by.
async fn supervise(
    store: Triggers,
    spec: Spec,
    last: Option<JoinHandle<()>>,
    mut rx: watch::Receiver<bool>,
) {
    if let Some(last) = last {
        let _ = last.await;
    }

    let mut backoff = INITIAL_BACKOFF;
    let mut restarts = 0u32;
    // Why it cannot be launched, as the log has been told: a manifest can stay broken for days.
    let mut told = None;

    loop {
        if *rx.borrow_and_update() {
            break;
        }

        let started = Instant::now();
        let (mut child, command) = match spawn(&store, &spec).await {
            Ok(launched) => launched,
            Err(e) => {
                let reason = e.reason();
                if told.as_ref() != Some(&reason) {
                    warn!(trigger = %spec.name, error = %reason, "couldn't launch; will retry");
                    told = Some(reason);
                }
                if sleep_or_stop(backoff, &mut rx).await {
                    break;
                }
                backoff = next_backoff(backoff);
                restarts = restarts.saturating_add(1);
                continue;
            }
        };

        told = None;
        let pid = child.id().unwrap_or_default();
        info!(trigger = %spec.name, pid, "background trigger up");
        let mut state = launched_state(pid, restarts, command);
        store.publish_run_state(&spec.name, &state);

        // Watch the child, refreshing the published heartbeat, until it exits or we're stopped.
        let stopped = loop {
            tokio::select! {
                status = child.wait() => {
                    match status {
                        Ok(status) => info!(trigger = %spec.name, code = ?status.code(), "background trigger exited"),
                        Err(e) => warn!(trigger = %spec.name, error = %e, "waiting on the process failed"),
                    }
                    break false;
                }
                () = tokio::time::sleep(TICK) => {
                    state.heartbeat_at = now_unix();
                    store.publish_run_state(&spec.name, &state);
                }
                _ = rx.changed() => {
                    stop_child(&mut child, pid).await;
                    break true;
                }
            }
        };

        if stopped {
            break;
        }

        // A process that stayed up is healthy however it ended, so it starts over with a fresh
        // backoff and restart count — only a *tight* loop should look like one.
        if started.elapsed() >= STABLE_RUNTIME {
            backoff = INITIAL_BACKOFF;
            restarts = 0;
        } else {
            restarts = restarts.saturating_add(1);
        }

        // Published through the backoff rather than cleared: a code block that dies faster than
        // anything polls would otherwise read as "not running" between relaunches instead of
        // crash-looping — the one thing this count exists to surface in the UI.
        state.restarts = restarts;
        state.heartbeat_at = now_unix();
        store.publish_run_state(&spec.name, &state);

        warn!(trigger = %spec.name, delay = ?backoff, restarts, "relaunching");
        if sleep_or_stop(backoff, &mut rx).await {
            break;
        }
        backoff = next_backoff(backoff);
    }

    store.clear_run_state(&spec.name);
    info!(trigger = %spec.name, "supervision ended");
}

/// Build and spawn the trigger's code block in its own process group, appending to its log — a
/// supervised trigger's log is a history across relaunches, not just the last run.
async fn spawn(store: &Triggers, spec: &Spec) -> crate::Result<(Child, String)> {
    let trigger = store
        .get(&spec.name)?
        .ok_or_else(|| crate::Error::NotFound(spec.name.clone()))?;
    let dir = store.dir();
    let run_env = store.run_env(trigger.manifest.project.as_deref());
    let launch = fire::launch(&dir, &trigger, None, None, None, &run_env)?;

    let mut log = fire::open_log(&dir, &spec.name, true)?;
    let _ = writeln!(log, "\n── {} started at {} ──", spec.name, humanish_now());
    let errlog = log.try_clone()?;

    let mut cmd = Command::new(launch.program);
    cmd.args(&launch.args)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::from(log))
        .stderr(std::process::Stdio::from(errlog))
        // Kill the direct child if this task is dropped; the stop path's group-kill covers
        // grandchildren.
        .kill_on_drop(true);
    // Detach the supervised child so the whole tree can be signalled and it survives a
    // supervisor restart. Unix: new process group; Windows: CREATE_NEW_PROCESS_GROUP.
    // `tokio::process::Command` exposes these as inherent per-OS methods.
    #[cfg(unix)]
    cmd.process_group(0);
    #[cfg(windows)]
    cmd.creation_flags(0x0000_0200);
    for (key, value) in &launch.env {
        cmd.env(key, value);
    }
    if let Ok(home) = std::env::var("HOME") {
        cmd.current_dir(home);
    }

    let command = command_line(launch.program, &launch.args);
    let child = cmd
        .spawn()
        .map_err(|e| crate::Error::Launch(format!("couldn't spawn {}: {e}", launch.program)))?;
    Ok((child, command))
}

/// The run state to publish for a process that has just been launched.
///
/// Call it before the child is waited on: until then its pid cannot be handed to anything else,
/// so the start time read here is certainly the child's own.
fn launched_state(pid: u32, restarts: u32, command: String) -> RunState {
    let now = now_unix();
    RunState {
        pid,
        started_at: now,
        started_millis: adi_osext::process_start_millis(pid).unwrap_or(0),
        restarts,
        heartbeat_at: now,
        command,
    }
}

/// Whether the process `state` recorded is still running — that very process, not merely
/// whatever holds its pid now.
///
/// Decided by the start time, which the kernel fixes when the process is created. The command
/// line cannot stand in for it, because `ps` does not print back the argv that was launched:
/// macOS writes a newline inside an argument as `\012`, and a shell runs a one-command block
/// by `exec`ing it over itself, so comparing the two misses every multi-line block and every
/// one-command block. It is the fallback only for a state that carries no start time, where
/// there is nothing else to match on.
fn is_recorded_process(state: &RunState) -> bool {
    if state.started_millis != 0 {
        return adi_osext::pid_alive_as(state.pid, state.started_millis);
    }
    state.pid > 0 && running_command(state.pid).as_deref() == Some(state.command.as_str())
}

/// The launched command line: the program and its arguments, joined by spaces. What a state
/// with no start time is matched on, see [`is_recorded_process`].
fn command_line(program: &str, args: &[String]) -> String {
    std::iter::once(program.to_string())
        .chain(args.iter().cloned())
        .collect::<Vec<_>>()
        .join(" ")
}

/// What `pid` is currently running, or `None` if no such process exists. Shelling out keeps this
/// crate free of a libc dependency, matching how the rest of the platform signals processes; it
/// runs once per state without a start time at startup, never on a hot path. Unix:
/// `ps -o command=`. Windows: the process's `CommandLine` via CIM (`Win32_Process`).
#[cfg(unix)]
fn running_command(pid: u32) -> Option<String> {
    let out = std::process::Command::new("ps")
        .args(["-o", "command=", "-p", &pid.to_string()])
        .output()
        .ok()?;
    let text = String::from_utf8_lossy(&out.stdout).trim().to_string();
    (!text.is_empty()).then_some(text)
}

#[cfg(not(unix))]
fn running_command(pid: u32) -> Option<String> {
    let script = format!("(Get-CimInstance Win32_Process -Filter 'ProcessId={pid}').CommandLine");
    let out = std::process::Command::new("powershell")
        .args(["-NoProfile", "-NonInteractive", "-Command", &script])
        .output()
        .ok()?;
    let text = String::from_utf8_lossy(&out.stdout).trim().to_string();
    (!text.is_empty()).then_some(text)
}

/// Stop a supervised process: `SIGTERM` its group, wait a grace period, then `SIGKILL`.
async fn stop_child(child: &mut Child, pid: u32) {
    if pid > 0 {
        signal_group(pid, "TERM");
        if tokio::time::timeout(TERM_GRACE, child.wait())
            .await
            .is_err()
        {
            warn!(pid, "trigger did not exit on SIGTERM; sending SIGKILL");
            signal_group(pid, "KILL");
            let _ = child.wait().await;
        }
        return;
    }
    let _ = child.start_kill();
    let _ = child.wait().await;
}

/// Signal a code block and everything it spawned. The block is launched as its own process-group
/// leader, so a negative pid reaches the whole tree — but that only holds while it *is* the
/// leader (a shell can move itself), so the process itself is signalled too when the group form
/// finds nothing. Missing either one is how a `sleep` inside a killed loop keeps running.
///
/// The `--` before the negative pid is load-bearing: without it procps-ng `kill` keeps only the
/// pid's *first digit*, so a seven-figure Linux pid starting with `1` turns the group kill into
/// `kill(-1, ...)` — every process the user owns, the `systemd --user` manager included. It
/// reports success while doing so, so the fallback below never fires to reveal it.
#[cfg(unix)]
fn signal_group(pid: u32, signal: &str) {
    let group = std::process::Command::new("/bin/kill")
        .args([format!("-{signal}"), "--".into(), format!("-{pid}")])
        .status();
    if !matches!(group, Ok(status) if status.success()) {
        let _ = std::process::Command::new("/bin/kill")
            .args([format!("-{signal}"), "--".into(), pid.to_string()])
            .status();
    }
}

/// Windows: `taskkill /T` terminates the whole tree the block spawned. `/F` forces it (there is
/// no graceful-signal analog for a headless child), so the TERM/KILL distinction collapses.
#[cfg(not(unix))]
fn signal_group(pid: u32, _signal: &str) {
    let _ = std::process::Command::new("taskkill")
        .args(["/T", "/F", "/PID", &pid.to_string()])
        .status();
}

fn next_backoff(current: Duration) -> Duration {
    (current * 2).min(MAX_BACKOFF)
}

/// Sleep for `dur`, returning `true` if a stop arrived first.
async fn sleep_or_stop(dur: Duration, rx: &mut watch::Receiver<bool>) -> bool {
    tokio::select! {
        () = tokio::time::sleep(dur) => false,
        _ = rx.changed() => true,
    }
}

/// The current time as epoch seconds, for the log banner — the log is read by humans in the UI,
/// which renders timestamps itself, so this stays dependency-free.
fn humanish_now() -> u64 {
    now_unix()
}

#[cfg(test)]
mod tests {
    use super::*;

    use crate::TriggerManifest;
    use crate::testlog::Captured;
    use crate::trigger::{KIND_BACKGROUND, KIND_WEBHOOK, RUNTIME_SH};

    /// A store of the test's own, removed when the test is through with it.
    struct Scratch(Triggers);

    impl std::ops::Deref for Scratch {
        type Target = Triggers;

        fn deref(&self) -> &Triggers {
            &self.0
        }
    }

    impl Drop for Scratch {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(self.config().root());
        }
    }

    fn scratch(tag: &str) -> Scratch {
        let root = std::env::temp_dir().join(format!(
            "adi-triggers-sup-{tag}-{}-{:?}",
            std::process::id(),
            std::thread::current().id(),
        ));
        let _ = std::fs::remove_dir_all(&root);
        Scratch(Triggers::with_config(adi_config::Config::with_root(root)))
    }

    fn save(store: &Triggers, name: &str, kind: &str, code: &str, enabled: bool) {
        store
            .save(
                name,
                TriggerManifest {
                    kind: kind.into(),
                    runtime: RUNTIME_SH.into(),
                    code: code.into(),
                    enabled,
                    ..TriggerManifest::default()
                },
            )
            .expect("save");
    }

    /// Poll until `pred` holds, so a test never races the supervisor's tick. The budget is
    /// generous because these tests spawn real processes: on a machine running the whole
    /// workspace's suites at once, a launch that normally takes milliseconds can be starved for
    /// seconds, and a tight budget turns that into a flake rather than a finding.
    async fn wait_until(mut pred: impl FnMut() -> bool) -> bool {
        for _ in 0..600 {
            if pred() {
                return true;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        false
    }

    /// The core contract: an enabled background trigger comes up and stays up, and disabling it
    /// takes it down.
    #[tokio::test]
    async fn an_enabled_background_trigger_runs_until_disabled() {
        let store = scratch("lifecycle");
        save(&store, "bot", KIND_BACKGROUND, "sleep 300", true);

        let sup = Supervisor::start(store.clone());
        assert!(
            wait_until(|| store.status("bot").is_some()).await,
            "the trigger should have come up"
        );

        save(&store, "bot", KIND_BACKGROUND, "sleep 300", false);
        sup.poke();
        assert!(
            wait_until(|| store.status("bot").is_none()).await,
            "disabling should stop it"
        );

        sup.shutdown();
    }

    /// A webhook trigger is launched by its endpoint, never held open — the supervisor must
    /// ignore it entirely, however its code block reads.
    #[tokio::test]
    async fn webhook_triggers_are_never_supervised() {
        let store = scratch("webhook");
        save(&store, "hook", KIND_WEBHOOK, "sleep 300", true);

        let sup = Supervisor::start(store.clone());
        tokio::time::sleep(Duration::from_millis(400)).await;
        assert!(
            store.status("hook").is_none(),
            "a webhook must not be held open"
        );

        sup.shutdown();
    }

    /// A code block that exits immediately is relaunched, and the restart count it publishes is
    /// what surfaces a crash loop in the UI.
    #[tokio::test]
    async fn a_dying_code_block_is_relaunched_and_counted() {
        let store = scratch("crashloop");
        save(&store, "flaky", KIND_BACKGROUND, "exit 1", true);

        let sup = Supervisor::start(store.clone());
        assert!(
            wait_until(|| store.status("flaky").is_some_and(|s| s.restarts >= 1)).await,
            "a crash loop should show restarts"
        );

        sup.shutdown();
    }

    /// Editing a running trigger's code restarts it; leaving it alone does not.
    #[tokio::test]
    async fn a_changed_spec_restarts_and_an_unchanged_one_does_not() {
        let store = scratch("respec");
        save(&store, "svc", KIND_BACKGROUND, "sleep 300", true);

        let sup = Supervisor::start(store.clone());
        assert!(
            wait_until(|| store.status("svc").is_some()).await,
            "should come up"
        );
        let first_pid = store.status("svc").expect("running").pid;

        // A reconcile with no change must leave the process strictly alone.
        sup.poke();
        tokio::time::sleep(Duration::from_millis(300)).await;
        assert_eq!(
            store.status("svc").map(|s| s.pid),
            Some(first_pid),
            "an unchanged trigger must not be bounced"
        );

        save(&store, "svc", KIND_BACKGROUND, "sleep 301", true);
        sup.poke();
        assert!(
            wait_until(|| store.status("svc").is_some_and(|s| s.pid != first_pid)).await,
            "an edited code block should restart the process"
        );

        sup.shutdown();
    }

    /// The explicit Restart action: same definition, new process.
    #[tokio::test]
    async fn request_restart_replaces_the_process() {
        let store = scratch("restart");
        save(&store, "svc", KIND_BACKGROUND, "sleep 300", true);

        let sup = Supervisor::start(store.clone());
        assert!(
            wait_until(|| store.status("svc").is_some()).await,
            "should come up"
        );
        let first_pid = store.status("svc").expect("running").pid;

        sup.request_restart("svc");
        assert!(
            wait_until(|| store.status("svc").is_some_and(|s| s.pid != first_pid)).await,
            "restart should produce a new process"
        );

        sup.shutdown();
    }

    /// A code block that takes half a second to stop, and says in its log what becomes of it: `up`,
    /// then `stopping` once it is told to, then `down` if it is left to finish. One that is killed
    /// outright says neither of the last two, and one that is signalled again while it is stopping
    /// does not say `down`, because that ends its `sleep`.
    const SLOW_TO_STOP: &str = "trap 'echo stopping; sleep 0.5 && echo down; exit 0' TERM\n\
                                echo up\n\
                                while :; do sleep 0.05; done";

    /// What every copy of `svc` launched so far has said, in order. They all append to the one
    /// log, which is what makes two that overlap visible.
    fn history(store: &Triggers) -> Vec<String> {
        store
            .read_log("svc")
            .unwrap_or_default()
            .lines()
            .filter(|line| matches!(*line, "up" | "stopping" | "down"))
            .map(str::to_string)
            .collect()
    }

    /// Start supervising a store whose one trigger is [`SLOW_TO_STOP`], and wait for it to be up.
    async fn supervise_slow_to_stop(store: &Triggers) -> Arc<Supervisor> {
        save(store, "svc", KIND_BACKGROUND, SLOW_TO_STOP, true);
        let sup = Supervisor::start(store.clone());
        assert!(
            wait_until(|| store.status("svc").is_some() && history(store) == ["up"]).await,
            "should come up"
        );
        sup
    }

    /// A restart is one process after another, never two at once. What is launched beside a process
    /// that is still stopping is not only a second copy: the task stopping the old one clears the
    /// trigger's run state when it is done, and then the new process is recorded nowhere, so a
    /// host killed at that moment orphans it for good.
    #[tokio::test]
    async fn a_restart_waits_for_the_old_process_to_be_gone() {
        let store = scratch("restart-slow");
        let sup = supervise_slow_to_stop(&store).await;
        let old = store.status("svc").expect("running").pid;

        sup.request_restart("svc");
        assert!(
            wait_until(|| history(&store).len() == 4).await,
            "restart should produce a new process; got {:?}",
            history(&store)
        );
        assert_eq!(history(&store), ["up", "stopping", "down", "up"]);

        let new = || store.status("svc").map(|s| s.pid).filter(|pid| *pid != old);
        assert!(wait_until(|| new().is_some()).await, "and publish it");
        for _ in 0..10 {
            assert!(
                new().is_some(),
                "nothing may withdraw the new process's state"
            );
            tokio::time::sleep(Duration::from_millis(50)).await;
        }

        sup.stop(Duration::from_secs(10)).await;
    }

    /// Switching a trigger off and on again is a restart in two steps, and the second can come
    /// while the first is still being carried out.
    #[tokio::test]
    async fn a_trigger_switched_back_on_waits_for_its_old_process_too() {
        let store = scratch("off-and-on");
        let sup = supervise_slow_to_stop(&store).await;

        save(&store, "svc", KIND_BACKGROUND, SLOW_TO_STOP, false);
        sup.poke();
        assert!(
            wait_until(|| history(&store) == ["up", "stopping"]).await,
            "disabling should stop it"
        );
        save(&store, "svc", KIND_BACKGROUND, SLOW_TO_STOP, true);
        sup.poke();
        assert!(
            wait_until(|| history(&store).len() == 4).await,
            "enabling should start it again; got {:?}",
            history(&store)
        );
        assert_eq!(history(&store), ["up", "stopping", "down", "up"]);

        sup.stop(Duration::from_secs(10)).await;
    }

    /// The host exits as soon as [`Supervisor::stop`] returns, so a process that was already being
    /// stopped by then has to be waited for like the rest.
    #[tokio::test]
    async fn stopping_waits_for_a_trigger_that_was_just_switched_off() {
        let store = scratch("stop-while-stopping");
        let sup = supervise_slow_to_stop(&store).await;

        save(&store, "svc", KIND_BACKGROUND, SLOW_TO_STOP, false);
        sup.poke();
        assert!(
            wait_until(|| history(&store) == ["up", "stopping"]).await,
            "disabling should stop it"
        );
        sup.stop(Duration::from_secs(10)).await;
        assert_eq!(history(&store), ["up", "stopping", "down"]);
        assert!(
            store.published_run_states().is_empty(),
            "a process that is gone should not be recorded as running"
        );
    }

    /// A manifest that does not load says nothing about whether its trigger should be running, so
    /// a typo saved into the file of one that is must not stop it. Nor is it any business of the
    /// other triggers'. That one of those comes up is how this knows the store was read again.
    #[tokio::test]
    async fn a_manifest_that_stops_loading_leaves_its_process_alone_and_the_rest_supervised() {
        let store = scratch("broken-manifest");
        let sup = supervise_slow_to_stop(&store).await;
        let published = || {
            store
                .published_run_states()
                .into_iter()
                .map(|(name, state)| (name, state.pid))
                .collect::<BTreeMap<_, _>>()
        };
        let pid = published()["svc"];
        let manifest = store.dir().join("svc.toml");
        let intact = std::fs::read(&manifest).expect("read the manifest");

        std::fs::write(&manifest, "kind = \"").expect("break the manifest");
        save(&store, "second", KIND_BACKGROUND, "sleep 300", true);
        sup.poke();
        assert!(
            wait_until(|| published().contains_key("second")).await,
            "a trigger whose own manifest is fine should start"
        );

        std::fs::write(&manifest, intact).expect("mend the manifest");
        save(&store, "third", KIND_BACKGROUND, "sleep 300", true);
        sup.poke();
        assert!(
            wait_until(|| published().contains_key("third")).await,
            "should come up"
        );
        assert_eq!(history(&store), ["up"], "nobody should have touched it");
        assert_eq!(published()["svc"], pid);

        sup.stop(Duration::from_secs(10)).await;
    }

    /// The process of a trigger can also end while its manifest is broken, and then every attempt to
    /// start it again fails until the file is fixed. That takes one line of the log, and none of
    /// what stands in the file.
    #[tokio::test]
    async fn a_trigger_that_its_manifest_keeps_down_is_logged_once_and_the_file_never_quoted() {
        let store = scratch("broken-relaunch");
        save(&store, "svc", KIND_BACKGROUND, "sleep 300", true);
        let spec = Spec::of(&store.get("svc").expect("get").expect("saved"), 0);
        let manifest = store.dir().join("svc.toml");
        let intact = std::fs::read(&manifest).expect("read the manifest");
        let broken = "kind = \"background\"\n[extra]\ntoken = \"hunter2\n";
        std::fs::write(&manifest, broken).expect("break the manifest");

        let log = Captured::start();
        let (stop, rx) = watch::channel(false);
        let task = tokio::spawn(supervise(store.clone(), spec, None, rx));
        tokio::time::sleep(INITIAL_BACKOFF * 4).await;
        std::fs::write(&manifest, intact).expect("mend the manifest");
        assert!(
            wait_until(|| store.status("svc").is_some()).await,
            "a mended manifest should bring it up"
        );
        let failed = store.status("svc").expect("running").restarts;
        assert!(failed > 1, "only {failed} attempts failed before that");
        stop.send(true).expect("still supervised");
        task.await.expect("supervise");

        let lines = log.lines();
        let told: Vec<_> = lines
            .iter()
            .filter(|line| line.contains("couldn't launch"))
            .collect();
        assert_eq!(told.len(), 1, "{lines:#?}");
        assert!(told[0].contains("svc.toml"), "{lines:#?}");
        assert!(
            lines.iter().all(|line| !line.contains("hunter2")),
            "{lines:#?}"
        );
    }

    /// Two apps open on one store: a build under development beside the installed panel, each on a
    /// port of its own. What the second one's supervisor finds published is no orphan, because
    /// somebody is running it.
    #[tokio::test]
    async fn a_second_supervisor_leaves_the_first_ones_trigger_alone() {
        let store = scratch("second");
        let first = supervise_slow_to_stop(&store).await;
        let state = store.status("svc").expect("running");

        let second = Supervisor::start(store.clone());
        // Longer than a supervisor that means to launch a copy of its own takes to do it.
        tokio::time::sleep(Duration::from_millis(500)).await;
        second.stop(Duration::from_secs(10)).await;
        assert_eq!(history(&store), ["up"], "one copy, and nobody touched it");
        assert_eq!(
            store.status("svc").map(|s| (s.pid, s.started_millis)),
            Some((state.pid, state.started_millis)),
            "and it is still the one on record"
        );

        first.stop(Duration::from_secs(10)).await;
    }

    /// Standing by is not giving up. The app that has the store is restarted too, and if the other
    /// did not take over, nothing would run the triggers from then on.
    #[tokio::test]
    async fn a_supervisor_standing_by_takes_over_from_one_that_stops() {
        let store = scratch("takeover");
        let first = supervise_slow_to_stop(&store).await;
        let second = Supervisor::start(store.clone());

        first.shutdown();
        // Poked all the while, so that it is looking the moment the store comes free. If that were
        // before the first one's process is gone, it would kill it for an orphan.
        let relaunched = wait_until(|| {
            second.poke();
            history(&store).len() == 4
        });
        assert!(
            relaunched.await,
            "the second should run the trigger once the first has stopped; got {:?}",
            history(&store)
        );
        assert_eq!(history(&store), ["up", "stopping", "down", "up"]);

        second.stop(Duration::from_secs(10)).await;
    }

    /// An app is forever spawning something, and a child that has yet to exec has a copy of every
    /// file its parent has open. The one of the lock must not keep the next supervisor waiting.
    #[tokio::test]
    async fn a_supervisor_that_stops_frees_the_store_even_with_the_lock_file_still_open() {
        let store = scratch("unlock");
        let (sup, rx) = Supervisor::new(store.clone());
        let lock = sup.claim().expect("nobody has the store");
        let _childs_copy = lock.try_clone().expect("clone");
        tokio::spawn(Arc::clone(&sup).run(Some(lock), rx));

        sup.stop(Duration::from_secs(5)).await;
        assert!(
            store.lock_supervision().expect("lock").is_some(),
            "a store whose supervisor has stopped should be free"
        );
    }

    /// The app a trigger is restarted from need not be the one running it.
    #[tokio::test]
    async fn a_restart_asked_of_a_supervisor_standing_by_reaches_the_trigger() {
        let store = scratch("restart-elsewhere");
        let first = supervise_slow_to_stop(&store).await;
        let second = Supervisor::start(store.clone());

        second.request_restart("svc");
        assert!(
            wait_until(|| history(&store).len() == 4).await,
            "restart should produce a new process; got {:?}",
            history(&store)
        );
        assert_eq!(history(&store), ["up", "stopping", "down", "up"]);

        second.stop(Duration::from_secs(10)).await;
        first.stop(Duration::from_secs(10)).await;
    }

    /// What a hard-killed host leaves behind: `name`'s code block launched, and its run state
    /// published, by the code [`supervise`] itself runs — and then nobody watching it. A state
    /// assembled by the test instead can agree with the reaper where a real one does not.
    ///
    /// Not through a first supervisor: one "killed" inside this process would go on ticking and
    /// refreshing the heartbeat, which is exactly what a real SIGKILL stops happening.
    ///
    /// The block has to print `settled` once it has forked all it ever will, and this waits for
    /// the line: a group kill landing in the middle of a fork misses the child being made, which
    /// would then outlive the test.
    async fn launch_orphan(store: &Triggers, name: &str) -> (Child, RunState) {
        let (host, orphan, state) = launch_under_a_host(store, name).await;
        host.unlock().expect("unlock");
        (orphan, state)
    }

    /// [`launch_orphan`], but with the host still alive as far as a supervisor can tell: the store
    /// is locked, and has been since before the launch. Unlocking it is the host's death.
    async fn launch_under_a_host(store: &Triggers, name: &str) -> (File, Child, RunState) {
        let host = store.lock_supervision().expect("lock").expect("not held");
        let trigger = store.get(name).expect("get").expect("saved");
        let (child, command) = spawn(store, &Spec::of(&trigger, 0)).await.expect("launch");
        let state = launched_state(child.id().expect("pid"), 0, command);
        store.publish_run_state(name, &state);
        let log = || store.read_log(name).unwrap_or_default();
        assert!(
            wait_until(|| log().contains("settled")).await,
            "the code block should have reached its sleep"
        );
        (host, child, state)
    }

    /// A block whose shell replaces itself with `sleep`, so the process shows `sleep 300` rather
    /// than the `sh -c …` that was launched. A shell does the same, unasked, with a block that
    /// is a single command.
    const EXECS_SLEEP: &str = "echo settled; exec sleep 300";

    /// Whether the reaper killed `orphan`. Its exit status, not its absence from `ps`: a killed
    /// child this test parented stays a zombie until waited on. (A real orphan is parented by
    /// launchd, which reaps it.)
    async fn reaped(orphan: &mut Child) -> bool {
        let pid = orphan.id().expect("not waited on yet");
        let gone = wait_until(|| orphan.try_wait().ok().flatten().is_some()).await;
        if !gone {
            // Not reaped, so the pid is certainly still this test's own child. Dropping the
            // handle kills only that one process; the group is what takes its `sleep` with it.
            signal_group(pid, "KILL");
        }
        gone
    }

    /// The leak this exists to prevent: a supervised process lives in its own process group, so
    /// killing its host leaves it running. A fresh supervisor over the same store must find it
    /// through the run state the dead one published, and kill it.
    #[tokio::test]
    async fn a_new_supervisor_reaps_processes_the_last_one_orphaned() {
        let store = scratch("orphan");
        // Disabled, so the reaping is what the test observes rather than a fresh launch.
        save(&store, "leaky", KIND_BACKGROUND, EXECS_SLEEP, false);
        let (mut orphan, state) = launch_orphan(&store, "leaky").await;
        store.publish_run_state(
            "leaky",
            &RunState {
                started_at: now_unix() - 600,
                // Quiet: whoever published this is gone.
                heartbeat_at: now_unix() - 600,
                ..state
            },
        );

        let sup = Supervisor::start(store.clone());
        assert!(
            reaped(&mut orphan).await,
            "the orphaned process should have been killed"
        );
        assert!(
            store.published_run_states().is_empty(),
            "its stale state should be cleared"
        );

        sup.stop(Duration::from_secs(5)).await;
    }

    /// The restart is fast — launchd brings the host back in seconds — so the dead supervisor's
    /// last heartbeat is still *fresh* when the new one starts. Treating a fresh heartbeat as
    /// "someone else is watching this" is what let a leaked process survive every restart.
    #[tokio::test]
    async fn an_orphan_is_reaped_even_when_its_heartbeat_still_looks_alive() {
        let store = scratch("fast-restart");
        save(&store, "leaky", KIND_BACKGROUND, EXECS_SLEEP, false);
        // Beating a moment ago — the supervisor that wrote this died right after.
        let (mut orphan, _) = launch_orphan(&store, "leaky").await;

        let sup = Supervisor::start(store.clone());
        assert!(
            reaped(&mut orphan).await,
            "a fresh heartbeat must not shield an orphan from the reaper"
        );

        sup.stop(Duration::from_secs(5)).await;
    }

    /// Until its host is gone, a published process is no orphan, whoever starts up beside it. Once
    /// the host is, a supervisor that has been standing by finds the process like a new one would.
    #[tokio::test]
    async fn a_supervisor_standing_by_reaps_only_once_the_host_is_gone() {
        let store = scratch("standby-reap");
        save(&store, "leaky", KIND_BACKGROUND, EXECS_SLEEP, false);
        let (host, mut child, state) = launch_under_a_host(&store, "leaky").await;

        let sup = Supervisor::start(store.clone());
        // Poked, so that it has also looked again by the time this looks.
        sup.poke();
        tokio::time::sleep(Duration::from_millis(200)).await;
        assert_eq!(store.published_run_states(), [("leaky".into(), state)]);
        assert!(
            child.try_wait().expect("wait").is_none(),
            "a process whose host is alive must be left running"
        );

        host.unlock().expect("unlock");
        assert!(
            reaped(&mut child).await,
            "the orphan should be killed once its host is gone"
        );

        sup.stop(Duration::from_secs(5)).await;
    }

    /// A block of several lines is the usual shape of a trigger, and the one whose process `ps`
    /// describes least like the launch: macOS prints the newline inside the `sh -c` argument as
    /// the four characters `\012`. Matching an orphan on that text finds none, and then every
    /// hard kill of the host leaves one more copy of the trigger running beside the new one.
    #[tokio::test]
    async fn an_orphan_running_a_multi_line_code_block_is_reaped() {
        let store = scratch("orphan-multiline");
        // The shell stays to wait on its child, so its process still shows the launch itself.
        let code = "sleep 300 &\necho settled\nwait";
        save(&store, "leaky", KIND_BACKGROUND, code, false);
        let (mut orphan, _) = launch_orphan(&store, "leaky").await;

        let sup = Supervisor::start(store.clone());
        assert!(
            reaped(&mut orphan).await,
            "an orphan must be found however `ps` spells its command line"
        );
        assert!(
            store.published_run_states().is_empty(),
            "its stale state should be cleared"
        );

        sup.stop(Duration::from_secs(5)).await;
    }

    /// A state with no start time — from a build that recorded none, or a platform that reports
    /// none — leaves the command line as all an orphan can be matched on. That still finds the
    /// launches `ps` prints back the way they were made.
    #[tokio::test]
    async fn an_orphan_published_without_a_start_time_is_matched_on_its_command() {
        let store = scratch("orphan-no-start");
        // One line, and a shell that stays: no newline for `ps` to respell, no `exec` either.
        let code = "sleep 300 & echo settled; wait";
        save(&store, "leaky", KIND_BACKGROUND, code, false);
        let (mut orphan, state) = launch_orphan(&store, "leaky").await;
        store.publish_run_state(
            "leaky",
            &RunState {
                started_millis: 0,
                ..state
            },
        );

        let sup = Supervisor::start(store.clone());
        assert!(
            reaped(&mut orphan).await,
            "a matching command line should identify an orphan that has no start time"
        );

        sup.stop(Duration::from_secs(5)).await;
    }

    /// A one-off fire is detached, so a host killed while one runs never gets to remove the
    /// files it staged for it, and no later fire will reuse their names. Starting up is the one
    /// moment anything goes looking for them.
    #[tokio::test]
    async fn a_new_supervisor_clears_the_event_files_a_dead_host_left() {
        let store = scratch("orphan-files");
        let logs = store.dir().join("logs");
        std::fs::create_dir_all(&logs).expect("logs dir");
        // Staged a week ago by a pid no process can have.
        let orphan = logs.join(format!("hook.{}-0.payload", i32::MAX));
        std::fs::File::create(&orphan)
            .expect("plant")
            .set_modified(std::time::SystemTime::now() - Duration::from_secs(7 * 24 * 60 * 60))
            .expect("backdate");

        let sup = Supervisor::start(store.clone());
        assert!(
            !orphan.exists(),
            "what a dead host staged should be gone once a new one has started"
        );

        sup.stop(Duration::from_secs(5)).await;
    }

    /// A process the reaper has no business with: whatever the kernel handed a dead trigger's
    /// pid to. It leads its own group, the case where a wrong kill takes the most with it.
    fn bystander() -> Child {
        Command::new("sleep")
            .arg("30")
            .process_group(0)
            .kill_on_drop(true)
            .spawn()
            .expect("spawn bystander")
    }

    /// Whether a reaper that has already run left `bystander` alone. Ends it with this test's
    /// own SIGTERM and reports what it died of: a SIGKILL posted before that would have won, so
    /// nothing has to be waited out to learn whether one was sent.
    async fn spared(bystander: &mut Child) -> bool {
        use std::os::unix::process::ExitStatusExt as _;
        const SIGTERM: i32 = 15;

        signal_group(bystander.id().expect("not waited on yet"), "TERM");
        bystander.wait().await.expect("wait").signal() == Some(SIGTERM)
    }

    /// The safety rail on reaping: a pid the OS has since handed to something else must never be
    /// signalled. Its start time is what gives it away — the command line matches here on
    /// purpose, as that of a second copy of the same program would.
    #[tokio::test]
    async fn a_recycled_pid_is_never_killed() {
        let store = scratch("recycled");
        save(&store, "ghost", KIND_BACKGROUND, "sleep 300", false);

        let mut bystander = bystander();
        let pid = bystander.id().expect("pid");
        let started = adi_osext::process_start_millis(pid).expect("this platform can say");
        store.publish_run_state(
            "ghost",
            &RunState {
                pid,
                started_at: now_unix() - 3600,
                // The trigger that held this pid started an hour before the bystander did.
                started_millis: started - 3_600_000,
                restarts: 0,
                heartbeat_at: now_unix() - 600,
                command: running_command(pid).expect("the bystander is running"),
            },
        );

        let sup = Supervisor::start(store.clone());
        // Cleared, so the reaper has been and gone: whatever it meant for the bystander is done.
        assert!(
            store.published_run_states().is_empty(),
            "the stale state is still cleared"
        );
        assert!(
            spared(&mut bystander).await,
            "a recycled pid must survive the reaper"
        );

        sup.stop(Duration::from_secs(5)).await;
    }

    /// The same rail for a state with no start time: the command line is all there is to go on,
    /// and a pid now running something else must be left alone on that evidence too.
    #[tokio::test]
    async fn a_state_without_a_start_time_never_kills_a_recycled_pid() {
        let store = scratch("recycled-no-start");
        save(&store, "ghost", KIND_BACKGROUND, "sleep 300", false);

        let mut bystander = bystander();
        store.publish_run_state(
            "ghost",
            &RunState {
                pid: bystander.id().expect("pid"),
                started_at: now_unix() - 600,
                started_millis: 0,
                restarts: 0,
                heartbeat_at: now_unix() - 600,
                command: "bun run /some/other/thing.ts".into(),
            },
        );

        let sup = Supervisor::start(store.clone());
        assert!(
            store.published_run_states().is_empty(),
            "the stale state is still cleared"
        );
        assert!(
            spared(&mut bystander).await,
            "a recycled pid must survive the reaper"
        );

        sup.stop(Duration::from_secs(5)).await;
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
