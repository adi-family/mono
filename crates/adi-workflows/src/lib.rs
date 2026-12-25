//! adi-workflows — the WORKFLOWS engine, spec section E of ADI-MONO-141 (ADI-MONO-146, "WF-5").
//!
//! # What this crate builds
//!
//! A workflow is a TypeScript file (`workflows/*.ts`, or `projects/<id>/workflows/*.ts`) that
//! exports `on` — one or several triggers built from `@adi/workflows`' `schedule(cron, tz)` /
//! `event(pattern, where?)` / `manual()` — and a `default workflow(async (ctx, input) => …)`
//! body. This crate:
//!
//! * **discovers** every such file ([`discover::workflow_files`]);
//! * **describes** one, by actually running it under `bun` and reading its `on`/`input`/`output`
//!   exports back as JSON ([`describe::describe`]) — never by parsing the TypeScript text, since
//!   `on` is arbitrary JS;
//! * **starts a run** when a trigger fires: [`WorkflowScheduleSource`] feeds `adi-schedules`'
//!   sweep ([`Engine::schedule_tick`]) for the cron half, [`starters::tick`]
//!   ([`Engine::event_tick`]) is this crate's own cursor-driven consumer of the shared event log
//!   for the event half, and [`Engine::start_manual`] is the one-call starter for an explicit
//!   `wf@manual:<requestId>` run (the CLI/panel command that calls it is WF-6's job, not this
//!   crate's);
//! * **pours** that run — [`pour::WorkflowRunPourer`] creates the run row, its root task, and
//!   emits `adi.workflows.run.started`, exactly once per run key, whichever starter asked. A pour
//!   that got no further than the row is finished by [`Engine::run_tick`];
//! * **drives** it: [`Engine::run_tick`] attempts every unfinished run that's actually *due*
//!   ([`readiness::Readiness`] — a run with nothing new to look at since its last attempt costs a
//!   few cheap reads, never a `bun` spawn), spawning a fresh `bun` process ([`attempt::Attempt`])
//!   that replays the workflow body from the top, relaying each `ctx` checkpoint —
//!   `step`/`task`/`run`/`waitFor`/`sleep`/`ask` — to this crate over a line-delimited JSON pipe
//!   ([`rpc::Request`]; `@adi/workflows`' `createCtx` is the TS side of the same contract) and
//!   journaling every resolution ([`store::WorkflowStore`]'s `step_journal`), so a saved step
//!   replays instantly and a checkpoint that hasn't resolved yet just suspends the attempt
//!   cleanly, tried again once it's due;
//! * **rewinds** a run to an earlier step ([`Engine::rewind`]), discarding its journal past that
//!   point and deleting whatever task or child run each discarded step had created, so the redo
//!   is genuine rather than a replay of the stale answer (see [`rewind`]'s own doc for the one
//!   documented limit on that).
//!
//! Igor's decisions, both load-bearing on how this reads:
//!
//! * the cron dialect — a workflow file writes standard 5-field unix cron (the spec's own
//!   examples, e.g. `"0 5 * * MON"`), normalized here into `adi-schedules`' 6-field dialect
//!   ([`normalize_five_field`]) — anything that isn't exactly 5 fields is refused with a clear
//!   error, naming the field count, rather than silently reinterpreted;
//! * the self-retrigger fix — every `adi.workflows.run.*` event carries `caused_by_run`, and every
//!   task event already carries the same fact as `workflow_run`; [`causation::would_cycle`] walks
//!   that chain, up to 8 hops, so an event starter refuses to start workflow `W` from an event
//!   whose own causation already includes a run of `W`, directly or through a few other
//!   workflows in between.

mod attempt;
mod causation;
mod cron5;
mod describe;
mod discover;
mod error;
mod event;
mod pin;
mod pour;
mod readiness;
mod rewind;
mod rpc;
mod source;
mod starters;
mod status;
mod store;

pub use attempt::Outcome as AttemptOutcome;
pub use cron5::normalize_five_field;
pub use describe::{TriggerDef, WorkflowShape, describe, run_script_path};
pub use discover::{WorkflowFile, workflow_files};
pub use error::{Error, Result};
pub use event::{WorkflowRunCompleted, WorkflowRunFailed, WorkflowRunStarted, event_types};
pub use pour::{ROOT_STEP_KEY, WorkflowRunPourer};
pub use source::WorkflowScheduleSource;
pub use starters::{SUBSCRIBER as EVENT_STARTER_SUBSCRIBER, Started};
pub use status::WaitingOn;
pub use store::{RunRow, StepKind, StepOutcome, StepRecord, WorkflowStore};

use std::collections::BTreeSet;
use std::sync::Arc;
use std::time::Duration;

use adi_config::Config;
use adi_events::Events;
use adi_schedules::{Due, ScheduleStore};
use adi_tasks::Tasks;

/// Up to what age a run that has no root task is still given one. The first build that looks for
/// such runs would otherwise start every one there has ever been, weeks after its time.
const HALF_POURED_MAX_AGE: Duration = Duration::from_secs(24 * 60 * 60);

/// Now, as epoch milliseconds — shared by [`attempt`] (a `ctx.task`/`ctx.waitFor`'s own pending
/// marker needs sub-second precision; [`adi_config::now_unix`] is too coarse) and [`readiness`]
/// (comparing a cached deadline against the wall clock needs the same clock both were stamped
/// with).
pub(crate) fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::SystemTime::UNIX_EPOCH)
        .map(|d| u64::try_from(d.as_millis()).unwrap_or(u64::MAX))
        .unwrap_or(0)
}

/// One run a tick started, whichever starter poured it — [`Engine::schedule_tick`] and
/// [`Engine::event_tick`] both answer in this shape, so a caller logging "what fired" doesn't need
/// to know or care which starter it came from (the same reporting shape `adi-agents`' own
/// dispatch/goals ticks use for their own "what happened").
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
pub struct StartedRun {
    pub run_key: String,
    pub workflow: String,
}

impl From<Due> for StartedRun {
    fn from(due: Due) -> Self {
        Self {
            run_key: due.run_key,
            workflow: due.workflow,
        }
    }
}

impl From<Started> for StartedRun {
    fn from(started: Started) -> Self {
        Self {
            run_key: started.run_key,
            workflow: started.workflow,
        }
    }
}

/// `path`, relative to `config`'s store root and forward-slash-joined regardless of platform —
/// the same shape `/api/fs/*` expects. Empty if `path` isn't under the root at all.
fn store_relative_path(config: &Config, path: &std::path::Path) -> String {
    path.strip_prefix(config.root())
        .map(|rel| {
            rel.components()
                .filter_map(|c| match c {
                    std::path::Component::Normal(s) => Some(s.to_string_lossy().into_owned()),
                    _ => None,
                })
                .collect::<Vec<_>>()
                .join("/")
        })
        .unwrap_or_default()
}

/// Whether every key in `where_clause` equals the same field in `payload` — `None` (no `where`
/// given) always matches. Shared by the event starter ([`starters::tick`], matching a workflow's
/// `on: event(pattern, where?)`) and a running attempt ([`attempt::Attempt`]'s `ctx.waitFor`),
/// since both are the same question against the same shape of clause.
pub(crate) fn where_matches(
    where_clause: Option<&serde_json::Map<String, serde_json::Value>>,
    payload: &serde_json::Value,
) -> bool {
    let Some(clause) = where_clause else {
        return true;
    };
    clause
        .iter()
        .all(|(key, want)| payload.get(key) == Some(want))
}

/// Whether a sweep finds a schedule in `shape`. It passes over one whose cron is refused.
fn has_schedule(shape: &WorkflowShape) -> bool {
    shape.on.iter().any(|trigger| {
        matches!(trigger, TriggerDef::Schedule { cron, .. } if normalize_five_field(cron).is_ok())
    })
}

/// Bundles every store this crate's starters need, and the two ticks that drive them — the one
/// thing a host process (`adi-app`) holds and calls once a second, beside its dispatch/goals/
/// awaits ticks.
#[derive(Debug, Clone)]
pub struct Engine {
    config: Config,
    runs: WorkflowStore,
    schedules: ScheduleStore,
    tasks: Tasks,
    events: Events,
    /// Shared (not per-clone) so every clone of this engine — in particular the dedicated
    /// workflow-attempt worker a host process runs [`run_tick_bounded`](Self::run_tick_bounded)
    /// on, off its own thread — agrees on what's already been tried. See [`readiness`] for why
    /// this is a cache, never load-bearing for correctness.
    readiness: Arc<readiness::Readiness>,
    /// The workflows that had no schedule at the last sweep and have no cursor left, so that
    /// `schedules.db` is not opened for them every second. Shared like `readiness`.
    unscheduled: Arc<std::sync::Mutex<BTreeSet<String>>>,
}

impl Default for Engine {
    fn default() -> Self {
        Self::open()
    }
}

impl Engine {
    /// Open the engine backed by the standard store (`~/.adi/mono`, honoring `$ADI_DIR`).
    #[must_use]
    pub fn open() -> Self {
        Self::with_config(Config::open())
    }

    /// Open the engine backed by a caller-supplied [`Config`] — for tests or alternate installs.
    #[must_use]
    pub fn with_config(config: Config) -> Self {
        Self {
            runs: WorkflowStore::with_config(config.clone()),
            schedules: ScheduleStore::with_config(config.clone()),
            tasks: Tasks::with_config(config.clone()),
            events: Events::with_config(config.clone()),
            readiness: Arc::new(readiness::Readiness::new()),
            unscheduled: Arc::default(),
            config,
        }
    }

    /// Same as [`with_config`](Self::with_config), but with the run-readiness cache's safety
    /// interval overridden — for a test that wants to prove the safety interval actually fires
    /// without sitting through a real 5 minutes.
    #[must_use]
    #[cfg(test)]
    pub(crate) fn with_config_and_safety_interval(
        config: Config,
        safety_interval: std::time::Duration,
    ) -> Self {
        Self {
            runs: WorkflowStore::with_config(config.clone()),
            schedules: ScheduleStore::with_config(config.clone()),
            tasks: Tasks::with_config(config.clone()),
            events: Events::with_config(config.clone()),
            readiness: Arc::new(readiness::Readiness::with_safety_interval(safety_interval)),
            unscheduled: Arc::default(),
            config,
        }
    }

    /// Seed the `@adi/workflows` Bun client and the describe harness. Call once at startup,
    /// alongside `adi_db::Db::bootstrap` — every later `describe` call assumes this already ran.
    ///
    /// # Errors
    /// [`Error::Store`] if either can't be written.
    pub fn bootstrap(&self) -> Result<()> {
        describe::bootstrap(&self.config)
    }

    fn pourer(&self) -> WorkflowRunPourer {
        WorkflowRunPourer::new(
            self.config.clone(),
            self.runs.clone(),
            self.tasks.clone(),
            self.events.clone(),
        )
    }

    /// Sweep every workflow's `on: schedule(...)` against `now`, pouring whatever's newly due.
    /// Drop-in for the same once-a-second loop `adi-agents`' dispatch/goals/awaits ticks run on.
    #[must_use]
    pub fn schedule_tick(&self, now: jiff::Timestamp) -> Vec<StartedRun> {
        self.forget_removed_schedules();
        let source = WorkflowScheduleSource::new(self.config.clone());
        let pourer = self.pourer();
        adi_schedules::tick(&self.schedules, &source, &pourer, now)
            .into_iter()
            .map(StartedRun::from)
            .collect()
    }

    /// Drop the cursors of every workflow whose last schedule was taken out of its file, so that
    /// one that is put back starts from now, as an edited one does. The sweep itself keeps them: a
    /// workflow without rules is to it the same as one whose file it could not read, which is still
    /// owed what it misses.
    ///
    /// One that is off is not looked at. To describe a file is to run it, and
    /// [`set_enabled`](Self::set_enabled) drops the cursors when it comes on again.
    fn forget_removed_schedules(&self) {
        let has_none = |file: &WorkflowFile| {
            self.runs.is_enabled(&file.id).unwrap_or(false)
                && describe::describe(&self.config, &file.path)
                    .is_ok_and(|shape| !has_schedule(&shape))
        };
        let found: BTreeSet<String> = discover::workflow_files(&self.config)
            .into_iter()
            .filter(has_none)
            .map(|file| file.id)
            .collect();
        let mut unscheduled = self
            .unscheduled
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        unscheduled.retain(|workflow| found.contains(workflow));
        for workflow in found {
            if unscheduled.contains(&workflow) {
                continue;
            }
            if let Err(e) = self.schedules.forget(&workflow) {
                tracing::warn!(
                    %workflow, error = %e,
                    "couldn't drop the cursors of a workflow that has no schedule any more"
                );
                continue;
            }
            unscheduled.insert(workflow);
        }
    }

    /// Catch up the shared event log and pour a run for every workflow whose `on: event(...)`
    /// matches something new since the last call.
    #[must_use]
    pub fn event_tick(&self) -> Vec<StartedRun> {
        let pourer = self.pourer();
        starters::tick(&self.events, &self.config, &self.runs, &pourer)
            .into_iter()
            .map(StartedRun::from)
            .collect()
    }

    /// The run store — read access for a caller that wants to show what's started (the panel,
    /// `adi-mono workflows runs`; both WF-6's job).
    #[must_use]
    pub fn runs(&self) -> &WorkflowStore {
        &self.runs
    }

    /// Every workflow file this engine currently discovers, each with its declared shape and
    /// whether it is enabled — `adi-mono workflows list` and the panel's workflows list (WF-6).
    /// A file that fails to describe (bad syntax, a broken import) is still listed, with its error
    /// in [`WorkflowListing::describe_error`] rather than silently dropped — a broken file is
    /// exactly the thing a list needs to surface.
    #[must_use]
    pub fn list_workflows(&self) -> Vec<WorkflowListing> {
        discover::workflow_files(&self.config)
            .into_iter()
            .map(|file| self.listing_of(file))
            .collect()
    }

    /// One workflow's file and declared shape, by id — `adi-mono workflows show` (WF-6).
    ///
    /// # Errors
    /// [`Error::UnknownWorkflow`] if no discovered file has this id.
    pub fn describe_workflow(&self, id: &str) -> Result<WorkflowListing> {
        Ok(self.listing_of(self.file_of(id)?))
    }

    fn file_of(&self, id: &str) -> Result<WorkflowFile> {
        let files = discover::workflow_files(&self.config);
        files
            .into_iter()
            .find(|f| f.id == id)
            .ok_or_else(|| Error::UnknownWorkflow(id.to_string()))
    }

    fn listing_of(&self, file: WorkflowFile) -> WorkflowListing {
        let enabled = self.runs.is_enabled(&file.id).unwrap_or(false);
        let rel_path = store_relative_path(&self.config, &file.path);
        match describe::describe(&self.config, &file.path) {
            Ok(shape) => WorkflowListing {
                id: file.id,
                project: file.project,
                path: file.path,
                rel_path,
                enabled,
                shape: Some(shape),
                describe_error: None,
            },
            Err(e) => WorkflowListing {
                id: file.id,
                project: file.project,
                path: file.path,
                rel_path,
                enabled,
                shape: None,
                describe_error: Some(e.to_string()),
            },
        }
    }

    /// Whether `workflow`'s `schedule`/`event` triggers may fire it — see
    /// [`WorkflowStore::is_enabled`].
    ///
    /// # Errors
    /// [`Error::Store`] on a read failure.
    pub fn is_enabled(&self, workflow: &str) -> Result<bool> {
        self.runs.is_enabled(workflow)
    }

    /// Set whether `workflow`'s `schedule`/`event` triggers may fire it — `adi-mono workflows
    /// enable`/`disable` (WF-6). Never gates [`start_manual`](Self::start_manual).
    ///
    /// A workflow that comes on starts from now: the schedule slots that passed while it was off
    /// are not owed. For one that was on already nothing changes, and what it missed in a downtime
    /// still is.
    ///
    /// # Errors
    /// [`Error::Store`] on a write failure.
    pub fn set_enabled(&self, workflow: &str, enabled: bool) -> Result<()> {
        // In this order: a sweep between the two must not find it on with its old cursors.
        if enabled && !self.runs.is_enabled(workflow)? {
            self.schedules
                .forget(workflow)
                .map_err(|e| Error::Store(e.into()))?;
        }
        self.runs.set_enabled(workflow, enabled)
    }

    /// What `run_key` is blocked on right now, or `None` between attempts — see
    /// [`status::waiting_on`] for exactly how each is told apart.
    ///
    /// # Errors
    /// [`Error::Store`] on a read failure.
    pub fn waiting_on(&self, run_key: &str) -> Result<Option<WaitingOn>> {
        status::waiting_on(&self.runs, &self.tasks, run_key)
    }

    fn attempt(&self) -> attempt::Attempt {
        attempt::Attempt::new(
            self.config.clone(),
            self.runs.clone(),
            self.tasks.clone(),
            self.events.clone(),
        )
    }

    /// Attempt every unfinished run that is actually *due* — a `bun` attempt only for a run
    /// [`readiness::Readiness::due`] says has something new to look at since its last one (or has
    /// never been attempted, or has hit its own deadline, or is overdue for the safety interval).
    /// One at a time, in [`list_unfinished`](store::WorkflowStore::list_unfinished)'s own oldest-
    /// first order; [`run_tick_bounded`](Self::run_tick_bounded) is the same sweep with several
    /// attempts in flight at once, for a caller (a dedicated worker thread, never the shared
    /// 1-second tick loop dispatch/goals/awaits also run on) that wants that.
    ///
    /// A run whose pour got no further than its row has nothing to attempt yet. If it is less than
    /// a day old, that pour is finished first.
    #[must_use]
    pub fn run_tick(&self) -> Vec<RanAttempt> {
        self.run_tick_bounded(1)
    }

    /// The same sweep as [`run_tick`](Self::run_tick), attempting up to `max_concurrency` due runs
    /// at once — what lets one run waiting on a slow person task or a many-hour sleep never cost
    /// every *other* waiting run its own chance at an attempt this sweep. `max_concurrency` of `1`
    /// (what [`run_tick`](Self::run_tick) uses) never spawns a worker thread at all, so the common
    /// case — a handful of runs, most of them not due — pays no threading cost over the old
    /// always-attempt sweep for whichever runs genuinely are due.
    #[must_use]
    pub fn run_tick_bounded(&self, max_concurrency: usize) -> Vec<RanAttempt> {
        self.resume_half_poured();
        let unfinished = match self.runs.list_unfinished() {
            Ok(runs) => runs,
            Err(e) => {
                tracing::warn!(error = %e, "couldn't list unfinished workflow runs");
                return Vec::new();
            }
        };
        let due = self
            .readiness
            .due(&self.tasks, &self.runs, &self.events, &unfinished);
        if due.is_empty() {
            return Vec::new();
        }
        let max_concurrency = max_concurrency.clamp(1, due.len());
        if max_concurrency == 1 {
            return due.iter().map(|run| self.attempt_and_record(run)).collect();
        }

        let queue = std::sync::Mutex::new(due.into_iter());
        let results = std::sync::Mutex::new(Vec::new());
        std::thread::scope(|scope| {
            for _ in 0..max_concurrency {
                scope.spawn(|| {
                    loop {
                        let next = queue
                            .lock()
                            .unwrap_or_else(std::sync::PoisonError::into_inner)
                            .next();
                        let Some(run) = next else { break };
                        let ran = self.attempt_and_record(&run);
                        results
                            .lock()
                            .unwrap_or_else(std::sync::PoisonError::into_inner)
                            .push(ran);
                    }
                });
            }
        });
        results
            .into_inner()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    /// Finish the pours that a crash, or a store that failed, has stopped between the run row and
    /// its root task. Nobody else can: the run key is taken, so a second pour is refused, and an
    /// attempt needs the root task. A pour that is still under way looks the same, and finishing it
    /// from here does it no harm.
    fn resume_half_poured(&self) {
        let since = adi_config::now_unix().saturating_sub(HALF_POURED_MAX_AGE.as_secs());
        let half_poured = match self.runs.list_half_poured(since) {
            Ok(runs) => runs,
            Err(e) => {
                tracing::warn!(error = %e, "couldn't list half-poured workflow runs");
                return;
            }
        };
        let due = self
            .readiness
            .due(&self.tasks, &self.runs, &self.events, &half_poured);
        for run in due {
            if let Err(e) = self.pourer().resume_pour(&run) {
                let wait = self.readiness.hold(&run.run_key);
                tracing::warn!(
                    run_key = %run.run_key, workflow = %run.workflow, error = %e,
                    retry_in_secs = wait.as_secs(),
                    "couldn't give a run the root task it lacks"
                );
            } else {
                tracing::info!(
                    run_key = %run.run_key, workflow = %run.workflow,
                    "a run that had no root task has one now and can start"
                );
            }
        }
    }

    /// One attempt, with its readiness cache entry refreshed (or cleared, once the run is
    /// terminal) immediately after — see [`readiness::Readiness::record_attempt`]. An attempt that
    /// a store failed under has the run held back instead.
    fn attempt_and_record(&self, run: &RunRow) -> RanAttempt {
        let outcome = match self.attempt().run(run) {
            Ok(outcome) => {
                let finished = !matches!(outcome, AttemptOutcome::Suspended);
                self.readiness
                    .record_attempt(&self.tasks, &self.runs, &self.events, run, finished);
                outcome
            }
            Err(attempt::StoreFailure(reason)) => {
                let wait = self.readiness.hold(&run.run_key);
                tracing::warn!(
                    run_key = %run.run_key, workflow = %run.workflow, %reason,
                    retry_in_secs = wait.as_secs(),
                    "a store failed under a workflow attempt; the run stays open and is attempted again"
                );
                AttemptOutcome::Suspended
            }
        };
        RanAttempt {
            run_key: run.run_key.clone(),
            workflow: run.workflow.clone(),
            outcome,
        }
    }

    /// Start workflow `workflow` manually, keyed `wf@manual:<requestId>` — spec section E's run-
    /// key union, and the engine API `adi-mono workflows run` (WF-6) is the one caller of. The
    /// same request id always answers with the same run (claiming it is this call's only job;
    /// [`run_tick`](Self::run_tick) does the actual driving next tick), so retrying an uncertain
    /// `run` command is always safe.
    ///
    /// # Errors
    /// [`Error::UnknownWorkflow`] if `workflow` names no file this engine currently discovers,
    /// [`Error::Describe`] with what `bun` says if the file can't be built with those it imports,
    /// and [`Error::Store`] if a store can't be read or written. There is no run then.
    pub fn start_manual(
        &self,
        workflow: &str,
        input: &serde_json::Value,
        request_id: &str,
    ) -> Result<StartedRun> {
        let run_key = format!("{workflow}@manual:{request_id}");
        if let Some(existing) = self.runs.get_run(&run_key)? {
            return Ok(StartedRun {
                run_key: existing.run_key,
                workflow: existing.workflow,
            });
        }
        let file = self.file_of(workflow)?;
        let version = pin::Version::of(&file.path)?;
        let cause = serde_json::json!({"kind": "manual", "request_id": request_id});
        let poured = self
            .pourer()
            .pour_version(&run_key, &file, &version, input, &cause, None);
        match poured {
            // Another call with the same request id was quicker.
            Ok(()) | Err(Error::DuplicateRunKey(_)) => Ok(StartedRun {
                run_key,
                workflow: file.id,
            }),
            Err(e) => Err(e),
        }
    }

    /// Discard `run_key`'s journal entries after the first `keep`, deleting whatever task or
    /// child run each discarded step created — a redo on the next [`run_tick`](Self::run_tick)
    /// genuinely redoes the work, rather than silently replaying a task that already finished
    /// under the same stepId. See [`rewind`] for exactly what is (and isn't) cleaned up.
    ///
    /// # Errors
    /// [`Error::Store`] on a read or write failure.
    pub fn rewind(&self, run_key: &str, keep: usize) -> Result<()> {
        rewind::rewind(&self.runs, &self.tasks, run_key, keep)
    }
}

/// One run [`Engine::run_tick`] attempted, and what became of it.
#[derive(Debug, Clone, PartialEq)]
pub struct RanAttempt {
    pub run_key: String,
    pub workflow: String,
    pub outcome: AttemptOutcome,
}

/// One discovered workflow file, with its declared shape and whether it is enabled —
/// [`Engine::list_workflows`]/[`Engine::describe_workflow`].
#[derive(Debug, Clone, PartialEq, serde::Serialize)]
pub struct WorkflowListing {
    pub id: String,
    pub project: Option<String>,
    pub path: std::path::PathBuf,
    /// [`path`](Self::path), relative to the ADI store root and forward-slash-joined — what the
    /// panel feeds the existing `/api/fs/read` store-browser endpoint to show the file's own
    /// source, and what it opens in the store-file editor. Empty when the file somehow isn't
    /// under the store root at all (never happens in practice: [`discover::workflow_files`] only
    /// ever walks directories under [`Config::root`]).
    pub rel_path: String,
    pub enabled: bool,
    /// `None` when [`describe_error`](Self::describe_error) is set instead.
    pub shape: Option<WorkflowShape>,
    /// Set instead of [`shape`](Self::shape) when the file failed to describe (bad syntax, a
    /// broken import) — surfaced rather than silently dropped from a listing.
    pub describe_error: Option<String>,
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scratch(tag: &str) -> Config {
        let root = std::env::temp_dir().join(format!(
            "adi-workflows-engine-{tag}-{}-{:?}",
            std::process::id(),
            std::thread::current().id(),
        ));
        let _ = std::fs::remove_dir_all(&root);
        Config::with_root(root)
    }

    fn write_workflow(config: &Config, name: &str, body: &str) {
        let dir = config.module("workflows").dir().to_path_buf();
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join(name), body).unwrap();
    }

    /// End-to-end: bootstrap, write a schedule-triggered workflow, tick it twice (the first tick
    /// only ever establishes the cursor — same as `adi_schedules::tick`'s own documented
    /// behaviour) and see a real run land with a real root task, through an actual `bun` process.
    #[test]
    fn a_schedule_tick_starts_a_real_run_end_to_end() {
        let config = scratch("schedule-e2e");
        let engine = Engine::with_config(config.clone());
        engine.bootstrap().expect("bootstrap");
        write_workflow(
            &config,
            "weekly.ts",
            "import { schedule } from \"@adi/workflows\";\n\
             export const on = schedule(\"* * * * *\", \"UTC\");\n",
        );
        engine.runs().set_enabled("weekly", true).expect("enable");

        let first = "2026-01-01T12:00:00Z".parse::<jiff::Timestamp>().unwrap();
        assert!(engine.schedule_tick(first).is_empty());

        let second = first + jiff::SignedDuration::from_secs(60);
        let started = engine.schedule_tick(second);
        assert_eq!(started.len(), 1);
        assert_eq!(started[0].workflow, "weekly");

        let run = engine
            .runs()
            .get_run(&started[0].run_key)
            .expect("read")
            .expect("exists");
        assert!(run.root_task.is_some());
    }

    /// The run keys that one sweep of the schedules starts.
    fn sweep(engine: &Engine, now: &str) -> Vec<String> {
        let started = engine.schedule_tick(now.parse().expect("an instant"));
        started.into_iter().map(|run| run.run_key).collect()
    }

    #[test]
    fn enabling_a_workflow_again_does_not_start_what_passed_while_it_was_off() {
        let config = scratch("re-enabled");
        let engine = Engine::with_config(config.clone());
        engine.bootstrap().expect("bootstrap");
        write_workflow(
            &config,
            "daily.ts",
            "import { schedule } from \"@adi/workflows\";\n\
             export const on = schedule(\"0 9 * * *\", \"UTC\");\n",
        );
        let sweep = |now| sweep(&engine, now);
        let switch = |enabled| engine.set_enabled("daily", enabled).expect("switch");

        switch(true);
        sweep("2026-01-01T08:00:00Z");
        assert_eq!(
            sweep("2026-01-01T09:00:00Z"),
            ["daily@2026-01-01T09:00:00Z"]
        );

        switch(false);
        assert!(sweep("2026-01-04T08:00:00Z").is_empty());
        switch(true);
        assert!(sweep("2026-01-04T14:00:00Z").is_empty());
        assert_eq!(
            sweep("2026-01-05T09:00:00Z"),
            ["daily@2026-01-05T09:00:00Z"]
        );

        // Downtime with the workflow on, and somebody who makes sure that it is.
        switch(true);
        assert_eq!(
            sweep("2026-01-08T14:00:00Z"),
            ["daily@2026-01-08T09:00:00Z"]
        );
        std::fs::remove_dir_all(config.root()).ok();
    }

    const DAILY: &str = "import { schedule } from \"@adi/workflows\";\n\
                         export const on = schedule(\"0 9 * * *\", \"UTC\");\n";
    const MANUAL: &str = "import { manual } from \"@adi/workflows\";\n\
                          export const on = manual();\n";

    /// An engine whose one workflow, `daily`, has run on the first of January.
    fn ran_daily(tag: &str) -> Engine {
        let config = scratch(tag);
        let engine = Engine::with_config(config.clone());
        engine.bootstrap().expect("bootstrap");
        write_workflow(&config, "daily.ts", DAILY);
        engine.set_enabled("daily", true).expect("enable");
        sweep(&engine, "2026-01-01T08:00:00Z");
        assert_eq!(
            sweep(&engine, "2026-01-01T09:00:00Z"),
            ["daily@2026-01-01T09:00:00Z"]
        );
        engine
    }

    /// A sweep lists neither a workflow without a schedule nor one whose file it cannot describe.
    /// Only the second is still owed what it misses.
    #[test]
    fn a_schedule_that_is_put_back_starts_from_now_unless_its_file_was_broken_meanwhile() {
        let bad_cron = DAILY.replace("0 9 * * *", "daily");
        let broken = DAILY.replace("\"0 9", "(\"0 9");
        let missed: &[&str] = &["daily@2026-01-04T09:00:00Z"];
        for (meanwhile, owed) in [(MANUAL, &[][..]), (&bad_cron, &[]), (&broken, missed)] {
            let engine = ran_daily("put-back");
            write_workflow(&engine.config, "daily.ts", meanwhile);
            assert!(sweep(&engine, "2026-01-02T14:00:00Z").is_empty());
            write_workflow(&engine.config, "daily.ts", DAILY);
            let started = sweep(&engine, "2026-01-04T14:00:00Z");
            assert_eq!(started, owed, "{meanwhile}");
            assert_eq!(
                sweep(&engine, "2026-01-05T09:00:00Z"),
                ["daily@2026-01-05T09:00:00Z"]
            );
            std::fs::remove_dir_all(engine.config.root()).ok();
        }
    }

    #[test]
    fn a_removed_schedule_is_forgotten_once_and_again_only_if_that_failed() {
        let engine = ran_daily("forgotten-once");
        let dir = engine.schedules.dir();
        let db = rusqlite::Connection::open(dir.join("schedules.db")).expect("open");
        db.execute_batch(
            "CREATE TRIGGER refuse BEFORE DELETE ON schedule_rule_cursor
             BEGIN SELECT RAISE(ABORT, 'refused'); END",
        )
        .expect("refuse");
        write_workflow(&engine.config, "daily.ts", MANUAL);
        sweep(&engine, "2026-01-02T14:00:00Z");
        db.execute_batch("DROP TRIGGER refuse").expect("allow");
        drop(db);

        let cursors = || -> usize {
            let db = rusqlite::Connection::open(dir.join("schedules.db")).expect("open");
            db.query_row("SELECT count(*) FROM schedule_rule_cursor", [], |row| {
                row.get(0)
            })
            .expect("count")
        };
        assert_eq!(cursors(), 1);
        sweep(&engine, "2026-01-02T14:00:01Z");
        assert_eq!(cursors(), 0);

        // The two files that come and go with a connection are entries of it.
        let changed = || std::fs::metadata(&dir).and_then(|dir| dir.modified());
        let before = changed().expect("stat");
        sweep(&engine, "2026-01-02T14:00:02Z");
        assert_eq!(changed().expect("stat"), before);
        std::fs::remove_dir_all(engine.config.root()).ok();
    }

    #[test]
    fn a_sweep_makes_no_database_without_schedules_and_runs_no_file_that_is_off() {
        let config = scratch("no-schedules");
        let engine = Engine::with_config(config.clone());
        engine.bootstrap().expect("bootstrap");
        let leaves_a_mark = "await Bun.write(`${import.meta.dir}/ran`, \"\");\n";
        write_workflow(&config, "off.ts", &format!("{MANUAL}{leaves_a_mark}"));
        write_workflow(&config, "on.ts", MANUAL);
        engine.set_enabled("on", true).expect("enable");

        assert!(sweep(&engine, "2026-01-01T08:00:00Z").is_empty());
        assert!(!engine.schedules.dir().exists());
        let mark = config.module("workflows").dir().join("ran");
        assert!(!mark.exists());
        engine.describe_workflow("off").expect("listed");
        assert!(mark.exists(), "the file does leave a mark when it is run");
        std::fs::remove_dir_all(config.root()).ok();
    }

    /// The same end-to-end shape for the event starter.
    #[test]
    fn an_event_tick_starts_a_real_run_end_to_end() {
        let config = scratch("event-e2e");
        let engine = Engine::with_config(config.clone());
        engine.bootstrap().expect("bootstrap");
        write_workflow(
            &config,
            "on-task.ts",
            "import { event } from \"@adi/workflows\";\n\
             export const on = event(\"adi.tasks.created\");\n",
        );
        engine.runs().set_enabled("on-task", true).expect("enable");

        Events::with_config(config)
            .emit("adi.tasks.created", "{}")
            .expect("emit");
        let started = engine.event_tick();
        assert_eq!(started.len(), 1);
        assert_eq!(started[0].workflow, "on-task");
    }

    /// Its version is the file together with what that imports, both as they were when it started.
    #[test]
    fn a_run_keeps_the_helper_that_its_workflow_imported_when_it_started() {
        let config = scratch("helper");
        let engine = Engine::with_config(config.clone());
        engine.bootstrap().expect("bootstrap");
        write_workflow(
            &config,
            "report.ts",
            "import { manual, workflow } from \"@adi/workflows\";\n\
             import { word } from \"./lib\";\n\
             export const on = manual();\n\
             export default workflow(async (ctx) => {\n\
             \x20 await ctx.task({ key: \"gate\", title: \"review\", person: \"igor\" });\n\
             \x20 return { word };\n\
             });\n",
        );
        let start_with = |word: &str| {
            let helper = format!("export const word: string = \"{word}\";\n");
            write_workflow(&config, "lib.ts", &helper);
            let started = engine
                .start_manual("report", &serde_json::json!({}), word)
                .expect("start");
            let ran = engine.run_tick();
            assert_eq!(ran.len(), 1);
            assert_eq!(ran[0].outcome, AttemptOutcome::Suspended);
            started.run_key
        };
        let runs = [("old", start_with("old")), ("new", start_with("new"))];
        for (_, run_key) in &runs {
            let gate = engine.tasks.find_step(run_key, "gate").expect("read");
            let gate = gate.expect("the task that the run waits for").task.id;
            engine.tasks.complete(&gate, None).expect("complete");
        }

        assert_eq!(engine.run_tick().len(), 2);
        for (word, run_key) in &runs {
            let result = root_task_of(&engine, run_key).result;
            assert_eq!(result, Some(serde_json::json!({ "word": word })));
        }
        std::fs::remove_dir_all(config.root()).ok();
    }

    #[test]
    fn a_workflow_whose_helper_is_broken_is_listed_with_the_reason_and_does_not_start() {
        let config = scratch("broken-helper");
        let engine = Engine::with_config(config.clone());
        write_workflow(&config, "lib.ts", BROKEN_LIB);
        write_workflow(&config, "report.ts", IMPORTS_LIB);

        let listing = engine.describe_workflow("report").expect("listed");
        let error = listing.describe_error.expect("an error");
        assert!(error.contains("Unexpected ;"), "{error}");
        let started = engine.start_manual("report", &serde_json::json!({}), "r1");
        let error = started.expect_err("nothing to run").to_string();
        assert!(error.contains("Unexpected ;"), "{error}");
        let run = engine.runs.get_run("report@manual:r1").expect("read");
        assert_eq!(run, None);
        std::fs::remove_dir_all(config.root()).ok();
    }

    const BROKEN_LIB: &str = "export const when = (;\n";
    const IMPORTS_LIB: &str = "import { event, schedule } from \"@adi/workflows\";\n\
                               import { when } from \"./lib\";\n\
                               export const on = [schedule(when, \"UTC\"), event(\"a.b\")];\n";

    /// Why the run failed, as its root task has it.
    fn failure_of(engine: &Engine, run_key: &str) -> String {
        let root = root_task_of(engine, run_key);
        root.give_up_reason.expect("the run has failed")
    }

    /// Unlike when it is started by hand, there is nobody to be told that it cannot be built.
    #[test]
    fn a_run_whose_parent_waits_for_it_fails_if_its_helper_is_broken_and_the_parent_learns_why() {
        let config = scratch("broken-child");
        let engine = Engine::with_config(config.clone());
        engine.bootstrap().expect("bootstrap");
        write_workflow(&config, "lib.ts", BROKEN_LIB);
        write_workflow(&config, "child.ts", IMPORTS_LIB);
        write_workflow(
            &config,
            "parent.ts",
            "import { manual, workflow } from \"@adi/workflows\";\n\
             export const on = manual();\n\
             export default workflow(async (ctx) =>\n\
             \x20 ctx.run({ key: \"step\", workflow: \"child\" }));\n",
        );
        let parent = engine
            .start_manual("parent", &serde_json::json!({}), "r1")
            .expect("start")
            .run_key;

        for _ in 0..3 {
            let _ = engine.run_tick();
        }
        for run_key in [&format!("child@{parent}/step"), &parent] {
            let why = failure_of(&engine, run_key);
            assert!(why.contains("Unexpected ;"), "{run_key}: {why}");
        }
        std::fs::remove_dir_all(config.root()).ok();
    }

    /// Its triggers are still those that it had with the helper intact, for a minute.
    #[test]
    fn a_run_that_is_due_right_after_a_helper_broke_fails_with_the_reason() {
        let config = scratch("just-broken");
        let engine = Engine::with_config(config.clone());
        engine.bootstrap().expect("bootstrap");
        write_workflow(&config, "lib.ts", "export const when = \"0 9 * * *\";\n");
        write_workflow(&config, "report.ts", IMPORTS_LIB);
        engine.set_enabled("report", true).expect("enable");
        assert!(sweep(&engine, "2026-01-01T08:00:00Z").is_empty());

        write_workflow(&config, "lib.ts", BROKEN_LIB);
        engine.events.emit("a.b", "{}").expect("emit");
        let mut runs = sweep(&engine, "2026-01-01T09:00:00Z");
        runs.extend(engine.event_tick().into_iter().map(|run| run.run_key));
        assert_eq!(runs.len(), 2, "{runs:?}");
        let _ = engine.run_tick();
        for run_key in &runs {
            let why = failure_of(&engine, run_key);
            assert!(why.contains("Unexpected ;"), "{run_key}: {why}");
        }
        std::fs::remove_dir_all(config.root()).ok();
    }

    #[test]
    fn a_manual_start_says_what_kept_it_from_starting_and_can_be_repeated() {
        let config = scratch("manual-start");
        let engine = Engine::with_config(config.clone());
        engine.bootstrap().expect("bootstrap");
        write_workflow(&config, "small.ts", SMALL);
        let start = || engine.start_manual("small", &serde_json::json!({}), "r1");

        let versions = config.root().join("workflows-versions");
        std::fs::write(&versions, "").expect("a file where the versions go");
        let error = start().expect_err("nowhere to pin it").to_string();
        assert!(error.contains("couldn't pin"), "{error}");

        // The same request, from somebody who does not know whether it got through.
        std::fs::remove_file(&versions).expect("the file");
        let together = std::sync::Barrier::new(4);
        std::thread::scope(|scope| {
            let started: Vec<_> = (0..4)
                .map(|_| {
                    scope.spawn(|| {
                        together.wait();
                        start().expect("start").run_key
                    })
                })
                .collect();
            for started in started {
                let run_key = started.join().expect("no panic");
                assert_eq!(run_key, "small@manual:r1");
            }
        });
        assert_eq!(engine.runs.list_runs(10).expect("list").len(), 1);
        std::fs::remove_dir_all(config.root()).ok();
    }

    const SMALL: &str = "import { manual, workflow } from \"@adi/workflows\";\n\
                         import { z } from \"zod\";\n\
                         export const on = manual();\n\
                         export const output = z.object({ ok: z.boolean() });\n\
                         export default workflow(async () => ({ ok: true }));\n";

    /// A run as a crash leaves it that comes right after its row is written: the version it runs
    /// is pinned, and it has no root task.
    fn half_poured(
        engine: &Engine,
        run_key: &str,
        workflow: &str,
        caused_by_run: Option<&str>,
    ) -> RunRow {
        use sha2::{Digest, Sha256};
        let hash = hex::encode(Sha256::digest(SMALL));
        pin::ensure_pinned(&engine.config, &hash, SMALL.as_bytes()).expect("pin");
        let empty = serde_json::json!({});
        engine
            .runs
            .create_run(
                run_key,
                workflow,
                "/gone.ts",
                &hash,
                &empty,
                &empty,
                caused_by_run,
            )
            .expect("a run row")
    }

    fn root_task_of(engine: &Engine, run_key: &str) -> adi_tasks::Task {
        let run = engine.runs.get_run(run_key).expect("read").expect("a run");
        let root = run.root_task.expect("a root task");
        engine.tasks.get(&root).expect("the task").task
    }

    /// How often the log says that `run_key` has started.
    fn announced(engine: &Engine, run_key: &str) -> usize {
        let log = engine.events.catch_up("test", 100).expect("read the log");
        log.iter()
            .filter(|event| event.record.name == "adi.workflows.run.started")
            .filter_map(|event| serde_json::from_str(&event.record.payload).ok())
            .filter(|payload: &serde_json::Value| payload["run_key"] == run_key)
            .count()
    }

    #[test]
    fn a_run_that_stopped_before_its_root_task_starts_and_its_parent_goes_on() {
        let config = scratch("half-poured");
        let engine = Engine::with_config(config.clone());
        engine.bootstrap().expect("bootstrap");
        write_workflow(
            &config,
            "parent.ts",
            "import { manual, workflow } from \"@adi/workflows\";\n\
             export const on = manual();\n\
             export default workflow(async (ctx) =>\n\
             \x20 ctx.run({ key: \"step\", workflow: \"acme/child\" }));\n",
        );
        let parent = engine
            .start_manual("parent", &serde_json::json!({}), "r1")
            .expect("start")
            .run_key;
        let child = format!("acme/child@{parent}/step");
        half_poured(&engine, &child, "acme/child", Some(&parent));

        for _ in 0..3 {
            let _ = engine.run_tick();
        }
        let root = root_task_of(&engine, &child);
        assert_eq!(root.result, Some(serde_json::json!({ "ok": true })));
        assert_eq!(root.project.as_deref(), Some("acme"));
        assert!(root.output_schema.is_some());
        assert_eq!(announced(&engine, &child), 1);
        assert_eq!(root_task_of(&engine, &parent).result, root.result);
        std::fs::remove_dir_all(config.root()).ok();
    }

    /// The crash came one write later: the task is there, and the row does not say so.
    #[test]
    fn a_root_task_that_its_run_does_not_name_is_adopted() {
        let config = scratch("adopted");
        let engine = Engine::with_config(config.clone());
        engine.bootstrap().expect("bootstrap");
        half_poured(&engine, "small@1", "small", None);
        let root = engine
            .tasks
            .create_full(adi_tasks::NewTask {
                title: "workflow run: small".into(),
                workflow_run: Some("small@1".into()),
                step_key: Some(ROOT_STEP_KEY.into()),
                ..adi_tasks::NewTask::default()
            })
            .expect("a root task")
            .task
            .id;

        for _ in 0..3 {
            let _ = engine.run_tick();
        }
        let adopted = root_task_of(&engine, "small@1");
        assert_eq!(adopted.id, root);
        assert_eq!(adopted.result, Some(serde_json::json!({ "ok": true })));
        let tasks = engine.tasks.list(None, None, None, None).expect("list");
        assert_eq!(tasks.len(), 1);
        assert_eq!(announced(&engine, "small@1"), 1);
        std::fs::remove_dir_all(config.root()).ok();
    }

    #[test]
    fn a_run_that_has_had_no_root_task_for_two_days_is_left_alone() {
        let config = scratch("two-days");
        let engine = Engine::with_config(config.clone());
        half_poured(&engine, "small@1", "small", None);
        rusqlite::Connection::open(engine.runs.dir().join("workflows.db"))
            .and_then(|db| db.execute("UPDATE runs SET created_at = created_at - 2 * 86400", []))
            .expect("two days pass");

        assert!(engine.run_tick().is_empty());
        let run = engine.runs.get_run("small@1").expect("read");
        assert_eq!(run.expect("a run").root_task, None);
        assert_eq!(announced(&engine, "small@1"), 0);
        std::fs::remove_dir_all(config.root()).ok();
    }

    /// Every try may wait out somebody else's lock, on the thread that attempts all the other runs.
    #[test]
    fn a_root_task_that_cannot_be_created_is_not_tried_again_on_every_sweep() {
        let config = scratch("no-task-store");
        let engine = Engine::with_config(config.clone());
        let run = half_poured(&engine, "small@1", "small", None);
        std::fs::create_dir_all(engine.tasks.dir().join("tasks.db")).expect("not a database");

        assert!(engine.run_tick().is_empty());
        let due = engine
            .readiness
            .due(&engine.tasks, &engine.runs, &engine.events, &[run]);
        assert!(due.is_empty(), "{due:?}");
        std::fs::remove_dir_all(config.root()).ok();
    }
}
