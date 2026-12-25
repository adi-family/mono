//! Driving one run through one attempt: spawn `bun run run.ts` once (not detached — this waits
//! on it), relay its `ctx` checkpoints to the stores that answer them, and finalize the run's
//! root task once the attempt ends. Every real decision — whether a step is cached, whether a
//! task is done, whether a timeout has elapsed, whether to pour a child run — is made here, in
//! Rust; the `bun` process only interprets the workflow author's own control flow and relays each
//! `await` as one line of JSON. See [`crate::rpc`] for the wire shapes and `@adi/workflows`'
//! `createCtx` for the TS side of the same contract.
//!
//! [`Engine::run_tick`](crate::Engine::run_tick) is the only caller: "attempt every unfinished
//! run, every tick" — the same level-triggered sweep `adi_schedules::tick` already is. A run that
//! suspends is simply tried again next tick; nothing here decides *when* to re-attempt a run,
//! only *what happens* during one attempt.

use std::io::{BufRead, BufReader, Write as _};
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex, mpsc};
use std::thread::JoinHandle;
use std::time::Duration;

use serde_json::{Value, json};

use adi_config::Config;
use adi_events::Events;
use adi_tasks::{NewTask, TaskStatus, Tasks};

use crate::pour::WorkflowRunPourer;
use crate::rpc::{HarnessLines, Request};
use crate::store::{
    MAX_STEP_VALUE_BYTES, RunRow, StepKind, StepOutcome, StepRecord, WorkflowStore,
};

/// How long one attempt (one `bun` process, start to its terminal message) may run before this
/// crate kills it — generous, since a `ctx.step`'s own `fn()` may do real work (an API call), but
/// bounded, so one hung or infinite-looping workflow body can never wedge a tick forever. A
/// workflow that genuinely needs longer than this for one checkpoint belongs in a background
/// trigger or a real task an agent works on in its own time, not a `ctx.step` closure — the same
/// steer `adi-triggers`' own supervised-vs-fired split gives.
const ATTEMPT_TIMEOUT: Duration = Duration::from_secs(300);

/// Escalating backoff before retrying a transient `bun` crash — Igor's own numbers (ADI-MONO-151).
/// Indexed by `streak - 1`; a crash only ever reads `[0]`/`[1]`, since a run that reaches
/// [`MAX_CRASH_STREAK`] fails outright rather than waiting out the third tier for an attempt it
/// would also deny. [`Readiness::hold`](crate::readiness::Readiness::hold) reads all of it: it
/// spaces the attempts of a run whose store fails, and those have no limit.
pub(crate) const CRASH_BACKOFF: [Duration; 3] = [
    Duration::from_secs(30),
    Duration::from_secs(120),
    Duration::from_secs(600),
];

/// How many consecutive transient `bun` crashes one run tolerates before the run itself fails —
/// "a bun crash is transient, not permanent," up to a point (ADI-MONO-151).
const MAX_CRASH_STREAK: u32 = 3;

/// Upper bound on one WHOLE attempt — host-side [`Attempt::dispatch`] included, not just the
/// `bun` child [`ATTEMPT_TIMEOUT`] already watches. Without this, a `dispatch` call that itself
/// never returns (a wedged store call, a lock that never clears) blocks [`attempt_once_bounded`]
/// forever, which blocks [`crate::Engine::run_tick_bounded`]'s own `thread::scope` (or, at
/// `max_concurrency == 1`, the calling thread directly) forever — not just the one stuck run,
/// every workflow on the machine, since nothing else ever gets a worker slot again once every one
/// is permanently wedged (ADI-TIKTOK-170: a `ctx.task` dispatch that silently never returned froze
/// every workflow tick machine-wide for hours, while `dispatch`/`goals`/`awaits` on their own
/// separate loop kept running undisturbed — proof the hang was specific to this call chain, not
/// the shared scheduler). A margin over `ATTEMPT_TIMEOUT` so a `bun`-side kill always has a chance
/// to unblock the read loop on its own first; this is the backstop for everything that watchdog
/// can't reach.
const HOST_ATTEMPT_DEADLINE: Duration = Duration::from_secs(330);

/// How many events a `ctx.waitFor` reads at a time. Everything else in the process that wants the
/// event log waits while it does, so a long stretch of it is read in parts.
const WAIT_BATCH: usize = 1000;

/// How much is kept of the reason a run failed for, which goes on its root task and into the event
/// log. What a reason quotes has no limit of its own: an error's message is up to the body, a shape
/// that does not match lists every wrong item, and a crash is explained by what the body printed.
const MAX_REASON_BYTES: usize = 4 * 1024;

/// How this attempt ended.
#[derive(Debug, Clone, PartialEq)]
pub enum Outcome {
    /// The workflow body returned, and its output (if it declared one) validated.
    Completed(Value),
    /// An uncaught error — a bad `input`, a reused step key, a plain exception, a `ctx.task`
    /// output that failed its own zod check, a step value or a result too large to keep, …
    Failed(String),
    /// A `ctx.task`/`ctx.run`/`ctx.ask` step's `TaskGaveUp` reached the top of the workflow body
    /// uncaught.
    GaveUp(String),
    /// A checkpoint has nothing resolved yet — nothing wrong; try again next tick.
    /// [`Engine::run_tick`](crate::Engine::run_tick) also answers this, after logging why, for an
    /// attempt that a store failed under: the run is just as open.
    Suspended,
    /// The `bun` process ended without ever sending a terminal message — an OOM, a segfault, a
    /// bare `kill -9` of `bun` alone while `adi-app` stays up, or this crate's own
    /// [`ATTEMPT_TIMEOUT`] watchdog — never something the workflow body itself threw
    /// (ADI-MONO-151). The payload is the end of whatever was left in the process's `stderr`, if
    /// anything. [`Attempt::finalize`] retries this with backoff rather than failing the run
    /// outright, up to [`MAX_CRASH_STREAK`] consecutive times.
    Crashed(String),
}

/// A store could not be read or written under an attempt, and why: another process kept it
/// locked, the disk was full, no file descriptor was left. That is the machine's trouble and it
/// can pass, so it ends the attempt and never the run.
#[derive(Debug)]
pub struct StoreFailure(pub String);

/// Why [`Attempt::dispatch`] has no reply to a checkpoint.
#[derive(Debug)]
enum NoReply {
    /// Because of what was asked. Every later attempt would ask it again and hear the same.
    Refused(String),
    Store(StoreFailure),
}

/// Drives one run's attempts: spawns the harness, answers its checkpoints, finalizes the root
/// task. Cheap to build fresh per call — see [`crate::Engine`]'s own `pourer()` for the same
/// pattern this mirrors.
pub struct Attempt {
    config: Config,
    store: WorkflowStore,
    tasks: Tasks,
    events: Events,
}

impl Attempt {
    #[must_use]
    pub fn new(config: Config, store: WorkflowStore, tasks: Tasks, events: Events) -> Self {
        Self {
            config,
            store,
            tasks,
            events,
        }
    }

    fn pourer(&self) -> WorkflowRunPourer {
        WorkflowRunPourer::new(
            self.config.clone(),
            self.store.clone(),
            self.tasks.clone(),
            self.events.clone(),
        )
    }

    /// Run one attempt of `run` to its conclusion and finalize the root task accordingly:
    /// complete it on [`Outcome::Completed`], give it up on [`Outcome::Failed`]/
    /// [`Outcome::GaveUp`] (and emit `adi.workflows.run.completed`/`failed` either way), or leave
    /// everything exactly as it was on [`Outcome::Suspended`] — there is nothing to finalize, and
    /// no event to emit, for "nothing happened this attempt".
    ///
    /// # Errors
    /// [`StoreFailure`] when a store failed under the attempt. Everything is left exactly as it
    /// was then too, and it is not counted as a crash. When to try again is the caller's to
    /// remember, since a store that fails may not be able to.
    pub fn run(&self, run: &RunRow) -> Result<Outcome, StoreFailure> {
        // Count journal rows before and after: real forward progress resets any crash streak
        // this run was carrying — checked here, ahead of `finalize`, so a crash streak bump for
        // *this same* attempt (one that made progress and *then* crashed before its terminal
        // message) still starts counting fresh at 1, not on top of whatever came before.
        let steps_before = self
            .store
            .list_steps(&run.run_key)
            .map(|s| s.len())
            .unwrap_or(0);
        let outcome = self.attempt_once_bounded(run, HOST_ATTEMPT_DEADLINE);
        let steps_after = self
            .store
            .list_steps(&run.run_key)
            .map(|s| s.len())
            .unwrap_or(0);
        if steps_after > steps_before {
            let _ = self.store.clear_crash_streak(&run.run_key);
        }
        let outcome = outcome?;
        self.finalize(run, &outcome);
        Ok(outcome)
    }

    /// [`attempt_once`](Self::attempt_once), but never blocks its caller longer than `deadline` —
    /// see [`HOST_ATTEMPT_DEADLINE`] for why this exists at all. Runs the real attempt on its own
    /// thread with a fresh clone of every handle it needs (all cheap, connection-pool-backed
    /// handles — see [`crate::Engine::attempt`]'s own doc for the same pattern); if that thread
    /// hasn't reported back by `deadline`, this returns [`Outcome::Crashed`] and simply stops
    /// waiting. The orphaned thread is NOT killed — Rust has no safe way to preempt a blocked
    /// native thread — so it keeps running in the background and may still finish, late, with
    /// nobody listening; its result is then just discarded. Whatever it did manage to do (a `bun`
    /// child it spawned, a task it created) is safe to leave in place: every `ctx` checkpoint is
    /// idempotent by its own `stepId`, so a retried attempt that reaches the same checkpoint later
    /// finds it already resolved rather than redoing it.
    fn attempt_once_bounded(
        &self,
        run: &RunRow,
        deadline: Duration,
    ) -> Result<Outcome, StoreFailure> {
        let config = self.config.clone();
        let store = self.store.clone();
        let tasks = self.tasks.clone();
        let events = self.events.clone();
        let run = run.clone();
        run_bounded(deadline, move || {
            Attempt::new(config, store, tasks, events).attempt_once(&run, ATTEMPT_TIMEOUT)
        })
        .unwrap_or_else(|| {
            Ok(Outcome::Crashed(format!(
                "the attempt didn't return within its host-side deadline ({}) — a dispatch call \
                 may be stuck; treated as a transient crash and retried with backoff",
                format_duration_ms(u64::try_from(deadline.as_millis()).unwrap_or(u64::MAX))
            )))
        })
    }

    /// The pure mechanics of one attempt — spawn, relay, read the terminal message — with no
    /// side effect on the run's root task (that's [`finalize`](Self::finalize)'s job, so a test
    /// can inspect the raw [`Outcome`] without needing a real task tree underneath it). `timeout` is
    /// for the `bun` process, see [`ATTEMPT_TIMEOUT`].
    fn attempt_once(&self, run: &RunRow, timeout: Duration) -> Result<Outcome, StoreFailure> {
        let pinned = match crate::pin::require_pinned(&self.config, &run.file_hash) {
            Ok(path) => path,
            Err(e) => {
                return Ok(Outcome::Failed(format!(
                    "couldn't find the pinned workflow source: {e}"
                )));
            }
        };
        let run_dir = match self.ensure_run_dir(&run.run_key) {
            Ok(dir) => dir,
            Err(e) => {
                return Ok(Outcome::Failed(format!(
                    "couldn't create the run's own directory: {e}"
                )));
            }
        };
        let slot = run
            .cause
            .get("kind")
            .and_then(Value::as_str)
            .filter(|k| *k == "schedule")
            .and_then(|_| run.cause.get("slot"))
            .and_then(Value::as_str)
            .unwrap_or("");

        let script = crate::describe::run_script_path(&self.config);
        let mut child = match Command::new("bun")
            .arg("run")
            .arg(&script)
            .arg(&pinned)
            .arg(run.input.to_string())
            .env("PATH", adi_config::augmented_path())
            .env("ADI_RUN_ID", &run.run_key)
            .env("ADI_RUN_DIR", run_dir.display().to_string())
            .env("ADI_SLOT", slot)
            .env("ADI_MARK_REQUESTS", "1")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
        {
            Ok(child) => child,
            Err(e) => {
                return Ok(Outcome::Failed(format!(
                    "couldn't spawn the run harness: {e}"
                )));
            }
        };

        let mut stdin = child.stdin.take().expect("piped stdin");
        let mut stdout = BufReader::new(child.stdout.take().expect("piped stdout"));
        let mut stderr = child.stderr.take().expect("piped stderr");

        let child = Arc::new(Mutex::new(child));
        let (_under_way, _) = watch(&child, timeout);

        let mut lines = HarnessLines::default();
        let mut ended = loop {
            // Bytes, not a `String`: a program that the body starts can put anything on this pipe,
            // and what it puts there need not be UTF-8.
            let mut line = Vec::new();
            match stdout.read_until(b'\n', &mut line) {
                Ok(0) => break Ok(Outcome::Crashed(String::new())),
                Ok(_) => {}
                Err(e) => {
                    tracing::debug!(
                        run_key = %run.run_key, error = %e,
                        "couldn't read the run harness — treating as a transient crash"
                    );
                    break Ok(Outcome::Crashed(String::new()));
                }
            }
            let line = String::from_utf8_lossy(&line);
            let Some(request) = lines.request_on(&line) else {
                continue;
            };
            let request: Request = match serde_json::from_str(request) {
                Ok(request) => request,
                // Not one to pass over, since the harness waits for the reply.
                Err(e) => {
                    break Ok(Outcome::Failed(format!(
                        "couldn't parse a line from the run harness: {e} (line: {})",
                        shortened(request.trim())
                    )));
                }
            };
            if request.is_terminal() {
                break Ok(match request {
                    Request::Result { value } => completed(value),
                    Request::Error { message } => Outcome::Failed(shortened(&message)),
                    Request::GaveUp { reason } => Outcome::GaveUp(shortened(&reason)),
                    Request::Suspend {} => Outcome::Suspended,
                    _ => unreachable!("is_terminal() only admits these four variants"),
                });
            }
            let reply = match self.dispatch(run, &request) {
                Ok(reply) => reply,
                Err(NoReply::Refused(reason)) => break Ok(Outcome::Failed(reason)),
                Err(NoReply::Store(failure)) => break Err(failure),
            };
            if let Err(e) = writeln!(stdin, "{reply}") {
                tracing::debug!(
                    run_key = %run.run_key, error = %e,
                    "couldn't write a reply to the run harness — treating as a transient crash"
                );
                break Ok(Outcome::Crashed(String::new()));
            }
            if stdin.flush().is_err() {
                break Ok(Outcome::Crashed(String::new()));
            }
        };

        // The outcome is settled and nothing more is asked of the harness, so it is killed
        // rather than waited out. A `dispatch` error or an unparsable line ends the loop with no
        // reply, and the harness then blocks at a checkpoint for good: `Child::wait` cannot
        // release it by closing stdin, which was taken out of the `Child` above, and waiting on
        // it would hold this lock — the one the watchdog needs to kill it — just as long.
        //
        // Stdin closes after the kill, not before: a live harness reads end-of-input as a failed
        // reply, which `ctx.step`'s retry loop answers by running the step's `fn()` again. It
        // still closes ahead of the wait, so that a kill that failed leaves the harness an
        // end-of-input to exit on.
        {
            let mut child = child
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            let _ = child.kill();
            drop(stdin);
            let _ = child.wait();
        }
        // Not before the kill: this reads to the end of the pipe, and a harness that is still
        // alive holds that open.
        if let Ok(Outcome::Crashed(tail)) = &mut ended {
            *tail = stderr_tail(&mut stderr);
        }
        ended
    }

    /// Compute the host's reply to one checkpoint request — the whole dispatch table.
    fn dispatch(&self, run: &RunRow, request: &Request) -> Result<Value, NoReply> {
        match request {
            Request::Step { key } => self.on_step(run, key),
            Request::StepSave { key, value } => self.on_step_save(run, key, value),
            Request::Task {
                key,
                title,
                agent,
                person,
                instructions,
                input,
                output_schema,
                timeout_ms,
                project,
                cwd,
            } => self.on_task_like(
                run,
                key,
                StepKind::Task,
                NewTask {
                    title: title.clone(),
                    details: instructions.clone(),
                    project: project.clone(),
                    cwd: cwd.clone(),
                    assignee: agent.clone().or_else(|| person.clone()),
                    input: input.clone(),
                    output_schema: output_schema.clone(),
                    workflow_run: Some(run.run_key.clone()),
                    step_key: Some(key.clone()),
                    ..NewTask::default()
                },
                *timeout_ms,
            ),
            Request::Ask { key, person, text } => self.on_task_like(
                run,
                key,
                StepKind::Ask,
                NewTask {
                    title: text.chars().take(80).collect(),
                    details: Some(text.clone()),
                    assignee: Some(person.clone()),
                    workflow_run: Some(run.run_key.clone()),
                    step_key: Some(key.clone()),
                    ..NewTask::default()
                },
                None,
            ),
            Request::Run {
                key,
                workflow,
                input,
            } => self.on_run(run, key, workflow, input.clone()),
            Request::WaitFor {
                key,
                event,
                where_clause,
                timeout_ms,
            } => self.on_wait_for(run, key, event, where_clause.as_ref(), *timeout_ms),
            Request::Sleep { key, until } => self.on_sleep(run, key, *until),
            Request::Result { .. }
            | Request::Error { .. }
            | Request::GaveUp { .. }
            | Request::Suspend {} => {
                unreachable!("terminal requests never reach dispatch")
            }
        }
    }

    fn on_step(&self, run: &RunRow, key: &str) -> Result<Value, NoReply> {
        match self
            .store
            .get_step(&run.run_key, key)
            .map_err(|e| store_err(&e))?
        {
            Some(record) => match record.outcome {
                StepOutcome::Ok(value) => Ok(json!({"cached": true, "value": value})),
                StepOutcome::GaveUp(_) | StepOutcome::TimedOut => Err(NoReply::Refused(format!(
                    "step {key:?} was journaled with no plain value"
                ))),
            },
            None => Ok(json!({"cached": false})),
        }
    }

    fn on_step_save(&self, run: &RunRow, key: &str, value: &Value) -> Result<Value, NoReply> {
        let record = StepRecord::new(key, StepKind::Step, StepOutcome::Ok(value.clone()));
        self.store
            .put_step(&run.run_key, &record)
            .map_err(|e| store_err(&e))?;
        Ok(json!({"ok": true}))
    }

    /// `ctx.task`/`ctx.ask` share this: look up (or create) the underlying task by stepId, and
    /// answer `ok`/`pending`/`gave_up`/`timed_out` from its current state — exactly the shape
    /// [`crate::rpc`] documents.
    fn on_task_like(
        &self,
        run: &RunRow,
        key: &str,
        kind: StepKind,
        new_task: NewTask,
        timeout_ms: Option<u64>,
    ) -> Result<Value, NoReply> {
        if let Some(record) = self
            .store
            .get_step(&run.run_key, key)
            .map_err(|e| store_err(&e))?
        {
            return Ok(outcome_to_reply(&record.outcome));
        }
        let existing = self
            .tasks
            .find_step(&run.run_key, key)
            .map_err(|e| tasks_err("couldn't look up a step's task", &e))?;
        let task = if let Some(task) = existing {
            task
        } else {
            let created = self
                .tasks
                .create_full(new_task)
                .map_err(|e| tasks_err("couldn't create a step's task", &e))?;
            // `Task::created_at` is second-granularity — too coarse for a millisecond
            // `timeout` on anything shorter than a couple of seconds. Stamp the real
            // creation moment at millisecond precision in the same pending-marker table
            // `ctx.waitFor` already uses for its own "when did I start" memory;
            // `resolve_task_step` prefers this over `created_at` whenever it's there.
            // `timeout_ms` rides along too (even when `None`) — `crate::readiness` reads it back
            // to know this step's own deadline without re-spawning `bun` to re-ask for it.
            self.store
                .put_pending(
                    &run.run_key,
                    key,
                    &json!({"started_at_ms": crate::now_ms(), "timeout_ms": timeout_ms}),
                )
                .map_err(|e| store_err(&e))?;
            created
        };
        self.resolve_task_step(run, key, kind, &task, timeout_ms)
    }

    fn on_run(
        &self,
        run: &RunRow,
        key: &str,
        workflow: &str,
        input: Option<Value>,
    ) -> Result<Value, NoReply> {
        if let Some(record) = self
            .store
            .get_step(&run.run_key, key)
            .map_err(|e| store_err(&e))?
        {
            return Ok(outcome_to_reply(&record.outcome));
        }
        let child_run_key = format!("{workflow}@{}/{key}", run.run_key);
        let child = if let Some(row) = self
            .store
            .get_run(&child_run_key)
            .map_err(|e| store_err(&e))?
        {
            row
        } else {
            self.pourer().pour_for_workflow(
                &child_run_key,
                workflow,
                &input.unwrap_or_else(|| Value::Object(serde_json::Map::new())),
                &json!({"kind": "child", "parent": run.run_key, "key": key}),
                Some(&run.run_key),
            );
            self.store
                .get_run(&child_run_key)
                .map_err(|e| store_err(&e))?
                .ok_or_else(|| self.not_poured(workflow))?
        };
        let Some(task_id) = child.root_task.clone() else {
            return Ok(json!({"state": "pending"}));
        };
        let task = self
            .tasks
            .get(&task_id)
            .map_err(|e| tasks_err("couldn't read a child run's root task", &e))?;
        let reply = self.resolve_task_step(run, key, StepKind::Run, &task, None)?;
        if let Value::Object(_) = &reply
            && reply.get("state").and_then(Value::as_str) != Some("pending")
        {
            // Record the child run key too, so `crate::rewind` can delete it alongside the task
            // if this step is later discarded. `resolve_task_step` already journaled the step
            // with `task_id` set; re-journal here with `ref_key` added — cheap (one row, same
            // key, `put_step` always upserts-by-insert-once) and simpler than threading `ref_key`
            // all the way through a function `on_task_like` also calls.
            if let Some(record) = self
                .store
                .get_step(&run.run_key, key)
                .map_err(|e| store_err(&e))?
            {
                let mut record = record;
                record.ref_key = Some(child_run_key.clone());
                self.restamp_step(&run.run_key, &record)?;
            }
        }
        Ok(reply)
    }

    /// Why pouring a child run of `workflow` left no row. A pour says so only in the log, but the
    /// author's part in it is the name: with a file of that name there, what failed is the host.
    fn not_poured(&self, workflow: &str) -> NoReply {
        let reason = format!("couldn't start child workflow {workflow:?}");
        if crate::discover::workflow_files(&self.config)
            .iter()
            .any(|file| file.id == workflow)
        {
            NoReply::Store(StoreFailure(reason))
        } else {
            NoReply::Refused(format!("{reason} — does it exist?"))
        }
    }

    /// Shared tail of `on_task_like`/`on_run`: given a task already in hand, answer from its
    /// current state, journaling a terminal resolution the moment there is one.
    fn resolve_task_step(
        &self,
        run: &RunRow,
        key: &str,
        kind: StepKind,
        task: &adi_tasks::TaskView,
        timeout_ms: Option<u64>,
    ) -> Result<Value, NoReply> {
        // By the timeout below, in an earlier attempt that could then not journal it: the store
        // failed, or the process died, between the two writes. That is a timeout to the workflow
        // all the same, not a task somebody gave up on.
        let closed_by_timeout = timeout_ms.is_some_and(|ms| {
            task.task.give_up_reason.as_deref() == Some(&timeout_reason(&run.run_key, ms))
        });
        if let Some(reason) = &task.task.give_up_reason
            && !closed_by_timeout
        {
            let record = StepRecord::new(key, kind, StepOutcome::GaveUp(reason.clone()))
                .with_task(task.task.id.clone());
            self.store
                .put_step(&run.run_key, &record)
                .map_err(|e| store_err(&e))?;
            return Ok(json!({"state": "gave_up", "reason": reason}));
        }
        if task.task.status == TaskStatus::Done {
            let value = task.task.result.clone().unwrap_or(Value::Null);
            let record = StepRecord::new(key, kind, StepOutcome::Ok(value.clone()))
                .with_task(task.task.id.clone());
            self.store
                .put_step(&run.run_key, &record)
                .map_err(|e| store_err(&e))?;
            return Ok(json!({"state": "ok", "value": value}));
        }
        if let Some(timeout_ms) = timeout_ms {
            let started_at_ms = self
                .store
                .get_pending(&run.run_key, key)
                .map_err(|e| store_err(&e))?
                .and_then(|state| state.get("started_at_ms").and_then(Value::as_u64))
                .unwrap_or_else(|| task.task.created_at.saturating_mul(1000));
            let age_ms = crate::now_ms().saturating_sub(started_at_ms);
            if age_ms >= timeout_ms {
                // ADI-MONO-151: a timed-out `ctx.task`/`ctx.ask` must not leave its underlying
                // task sitting in "Needs your input" forever — close it as a fact, the same way
                // a person giving up on it by hand would. Any error other than "it's not open
                // any more" (a race: a person resolved it in the instant between the read above
                // and this write) is surfaced, since silently losing this would leave the task
                // behind exactly as before this fix.
                if !closed_by_timeout
                    && let Err(e) = self
                        .tasks
                        .give_up(&task.task.id, &timeout_reason(&run.run_key, timeout_ms))
                    && !matches!(e, adi_tasks::Error::NotOpen(_))
                {
                    return Err(tasks_err("couldn't close a timed-out step's task", &e));
                }
                let record = StepRecord::new(key, kind, StepOutcome::TimedOut)
                    .with_task(task.task.id.clone());
                self.store
                    .put_step(&run.run_key, &record)
                    .map_err(|e| store_err(&e))?;
                return Ok(json!({"state": "timed_out"}));
            }
        }
        Ok(json!({"state": "pending"}))
    }

    /// Looks for the first match from where the pending marker says to the end of the log, and
    /// then moves the marker there. An event that did not match never will, since the body is
    /// pinned and asks for the same one on every attempt.
    fn on_wait_for(
        &self,
        run: &RunRow,
        key: &str,
        event: &str,
        where_clause: Option<&serde_json::Map<String, Value>>,
        timeout_ms: Option<u64>,
    ) -> Result<Value, NoReply> {
        if let Some(record) = self
            .store
            .get_step(&run.run_key, key)
            .map_err(|e| store_err(&e))?
        {
            return Ok(outcome_to_reply(&record.outcome));
        }
        let now = crate::now_ms();
        let mut marker = if let Some(state) = self
            .store
            .get_pending(&run.run_key, key)
            .map_err(|e| store_err(&e))?
        {
            state
        } else {
            let head = self.events.head().map_err(|e| events_err(&e))?;
            // `timeout_ms` rides along here too, same reason as `on_task_like`'s own pending
            // write — `crate::readiness` reads it back without spawning `bun`.
            let state = json!({"since_seq": head, "started_at_ms": now, "timeout_ms": timeout_ms});
            self.store
                .put_pending(&run.run_key, key, &state)
                .map_err(|e| store_err(&e))?;
            state
        };
        let stored = |field: &str| marker.get(field).and_then(Value::as_u64);
        let since_seq = stored("since_seq").unwrap_or(0);
        let started_at_ms = stored("started_at_ms").unwrap_or(now);
        let mut read_to = since_seq;
        let matched = loop {
            let batch = self
                .events
                .after(read_to, WAIT_BATCH)
                .map_err(|e| events_err(&e))?;
            let is_last = batch.len() < WAIT_BATCH;
            read_to = batch.last().map_or(read_to, |logged| logged.seq);
            let matched = batch.into_iter().find(|logged| {
                adi_events::matches(event, &logged.record.name) && {
                    let payload: Value =
                        serde_json::from_str(&logged.record.payload).unwrap_or(Value::Null);
                    crate::where_matches(where_clause, &payload)
                }
            });
            if matched.is_some() || is_last {
                break matched;
            }
        };
        if let Some(logged) = matched {
            let payload: Value =
                serde_json::from_str(&logged.record.payload).unwrap_or(Value::Null);
            let record = StepRecord::new(key, StepKind::Wait, StepOutcome::Ok(payload.clone()));
            self.store
                .put_step(&run.run_key, &record)
                .map_err(|e| store_err(&e))?;
            return Ok(json!({"state": "ok", "value": payload}));
        }
        if let Some(timeout_ms) = timeout_ms {
            let age_ms = now.saturating_sub(started_at_ms);
            if age_ms >= timeout_ms {
                let record = StepRecord::new(key, StepKind::Wait, StepOutcome::TimedOut);
                self.store
                    .put_step(&run.run_key, &record)
                    .map_err(|e| store_err(&e))?;
                return Ok(json!({"state": "timed_out"}));
            }
        }
        if read_to > since_seq
            && let Some(state) = marker.as_object_mut()
        {
            state.insert("since_seq".to_string(), json!(read_to));
            // Unlike the first marker, this one only saves the next attempt from reading the same
            // events again. Losing it is no reason to end the attempt and hold the run back.
            if let Err(e) = self.store.put_pending(&run.run_key, key, &marker) {
                tracing::debug!(
                    run_key = %run.run_key, step_key = %key, error = %e,
                    "couldn't save how far a wait has read the event log"
                );
            }
        }
        Ok(json!({"state": "pending"}))
    }

    fn on_sleep(&self, run: &RunRow, key: &str, until_ms: i64) -> Result<Value, NoReply> {
        if self
            .store
            .get_step(&run.run_key, key)
            .map_err(|e| store_err(&e))?
            .is_some()
        {
            return Ok(json!({"state": "ok"}));
        }
        let now = i64::try_from(crate::now_ms()).unwrap_or(i64::MAX);
        if now >= until_ms {
            let record = StepRecord::new(key, StepKind::Sleep, StepOutcome::Ok(Value::Null));
            self.store
                .put_step(&run.run_key, &record)
                .map_err(|e| store_err(&e))?;
            return Ok(json!({"state": "ok"}));
        }
        // Persisted host-side so `crate::readiness` can tell when this deadline passes without
        // spawning `bun` again just to re-ask the workflow body what `until` was.
        self.store
            .put_pending(&run.run_key, key, &json!({"until_ms": until_ms}))
            .map_err(|e| store_err(&e))?;
        Ok(json!({"state": "pending"}))
    }

    /// Replace an already-journaled record in place (same `run_key`/`step_key`) — the one case
    /// that legitimately rewrites a journal row rather than inserting a fresh one: adding
    /// `ref_key` to a `ctx.run` step just after [`resolve_task_step`](Self::resolve_task_step)
    /// journaled it without one.
    fn restamp_step(&self, run_key: &str, record: &StepRecord) -> Result<(), NoReply> {
        self.store
            .restamp_step(run_key, record)
            .map_err(|e| store_err(&e))
    }

    /// `<workflows-runs>/attempts/<sha256 of run_key>` — a run key can carry `@`, `:`, `/`, none
    /// of them safe as a bare path component, so the directory name is content-addressed on the
    /// key instead of derived from it textually.
    fn ensure_run_dir(&self, run_key: &str) -> std::io::Result<std::path::PathBuf> {
        use sha2::{Digest, Sha256};
        let dir = self
            .store
            .dir()
            .join("attempts")
            .join(hex::encode(Sha256::digest(run_key.as_bytes())));
        std::fs::create_dir_all(&dir)?;
        Ok(dir)
    }

    /// Complete or give up the run's root task and emit `adi.workflows.run.completed`/`failed` —
    /// everything [`Outcome::Suspended`] deliberately skips, since nothing happened this attempt.
    /// [`Outcome::Crashed`] is the one case that may *not* end the run at all — see
    /// [`handle_crash`](Self::handle_crash).
    fn finalize(&self, run: &RunRow, outcome: &Outcome) {
        let Some(root_task) = run.root_task.clone() else {
            return;
        };
        match outcome {
            Outcome::Suspended => {}
            Outcome::Completed(value) => {
                if let Err(e) = self.tasks.complete(&root_task, Some(value.clone())) {
                    tracing::warn!(run_key = %run.run_key, error = %e, "a workflow returned, but its root task refused the result; failing the run instead");
                    self.fail(
                        run,
                        &root_task,
                        &shortened(&format!(
                            "the workflow's result didn't fit its own output shape: {e}"
                        )),
                    );
                    return;
                }
                let _ = self.store.mark_finished(&run.run_key);
                let _ = self.events.emit_event(&crate::event::WorkflowRunCompleted {
                    run_key: run.run_key.clone(),
                    workflow: run.workflow.clone(),
                    root_task,
                    result: value.clone(),
                    caused_by_run: run.run_key.clone(),
                });
                self.close_leftover_tasks(&run.run_key);
            }
            Outcome::Failed(reason) => self.fail(run, &root_task, reason),
            Outcome::GaveUp(reason) => {
                self.fail(run, &root_task, &format!("task given up on: {reason}"));
            }
            Outcome::Crashed(reason) => self.handle_crash(run, &root_task, reason),
        }
    }

    fn fail(&self, run: &RunRow, root_task: &str, reason: &str) {
        let _ = self.tasks.give_up(root_task, reason);
        let _ = self.store.mark_finished(&run.run_key);
        let _ = self.events.emit_event(&crate::event::WorkflowRunFailed {
            run_key: run.run_key.clone(),
            workflow: run.workflow.clone(),
            root_task: root_task.to_string(),
            reason: reason.to_string(),
            caused_by_run: run.run_key.clone(),
        });
        self.close_leftover_tasks(&run.run_key);
    }

    /// A transient `bun` crash: bump the run's own streak and either schedule a backoff retry, or
    /// — once [`MAX_CRASH_STREAK`] consecutive crashes have happened — fail the run for real, the
    /// same way an uncaught error would. Idempotent across replays the same way everything else
    /// here is: there is nothing to replay *from*, since each call only ever increments by one,
    /// exactly once per real crashed attempt.
    fn handle_crash(&self, run: &RunRow, root_task: &str, reason: &str) {
        let streak = self.store.bump_crash_streak(&run.run_key).unwrap_or(1);
        if streak >= MAX_CRASH_STREAK {
            let tail = if reason.is_empty() {
                "no stderr output".to_string()
            } else {
                reason.to_string()
            };
            self.fail(
                run,
                root_task,
                &format!("bun attempt crashed {streak} times: {tail}"),
            );
            return;
        }
        let backoff = CRASH_BACKOFF[usize::try_from(streak - 1).unwrap_or(0)];
        let next_attempt_at =
            crate::now_ms().saturating_add(u64::try_from(backoff.as_millis()).unwrap_or(u64::MAX));
        if let Err(e) = self
            .store
            .set_next_attempt_at(&run.run_key, next_attempt_at)
        {
            tracing::warn!(run_key = %run.run_key, error = %e, "couldn't schedule a crashed run's next retry");
        }
    }

    /// Close every task of `run_key` that's still genuinely unresolved (open, no give-up reason
    /// of its own yet) — called once the run itself reaches any terminal state, so a `ctx.task`/
    /// `ctx.ask` the workflow never got back to resolving never lingers in "Needs your input"
    /// after the run waiting on it is already gone (ADI-MONO-151). Idempotent: a task this
    /// already closed — by an earlier call here, or by `resolve_task_step`'s own timeout handling
    /// — is skipped, never re-stamped over its real reason.
    fn close_leftover_tasks(&self, run_key: &str) {
        let open = match self.tasks.list(None, None, Some(TaskStatus::Open), None) {
            Ok(views) => views,
            Err(e) => {
                tracing::warn!(run_key = %run_key, error = %e, "couldn't list open tasks to close at run end");
                return;
            }
        };
        let reason = format!("run {run_key} finished");
        for view in open {
            if view.task.workflow_run.as_deref() == Some(run_key)
                && view.task.give_up_reason.is_none()
            {
                let _ = self.tasks.give_up(&view.task.id, &reason);
            }
        }
    }
}

/// [`Outcome::Completed`], unless `value` is larger than a step may be. The root task and the event
/// log each keep a copy of it, and a run that waits for this one journals it as a step's value.
fn completed(value: Value) -> Outcome {
    let length = value.to_string().len();
    if length <= MAX_STEP_VALUE_BYTES {
        return Outcome::Completed(value);
    }
    Outcome::Failed(format!(
        "the workflow returned {} KB, and a run keeps {} KB at most: write it to a file in \
         `ctx.dir`, and return the file's path instead",
        length.div_ceil(1024),
        MAX_STEP_VALUE_BYTES / 1024
    ))
}

/// The start of `reason`, as much of it as [`MAX_REASON_BYTES`] allows.
fn shortened(reason: &str) -> String {
    if reason.len() <= MAX_REASON_BYTES {
        return reason.to_string();
    }
    let kept = &reason[..reason.floor_char_boundary(MAX_REASON_BYTES)];
    format!("{kept}… ({} KB in all)", reason.len().div_ceil(1024))
}

/// The end of `output`, as much of it as [`MAX_REASON_BYTES`] allows. What a process printed last
/// is what explains its crash.
fn shortened_to_its_end(output: &str) -> String {
    if output.len() <= MAX_REASON_BYTES {
        return output.to_string();
    }
    let kept = &output[output.ceil_char_boundary(output.len() - MAX_REASON_BYTES)..];
    format!("({} KB in all) …{kept}", output.len().div_ceil(1024))
}

/// The journaled resolution of a `ctx.task`/`ctx.run`/`ctx.ask`/`ctx.waitFor` step, replayed as
/// the exact reply shape [`crate::rpc`] documents — a cache hit never needs to touch the task or
/// event stores at all.
fn outcome_to_reply(outcome: &StepOutcome) -> Value {
    match outcome {
        StepOutcome::Ok(value) => json!({"state": "ok", "value": value}),
        StepOutcome::GaveUp(reason) => json!({"state": "gave_up", "reason": reason}),
        StepOutcome::TimedOut => json!({"state": "timed_out"}),
    }
}

fn store_err(e: &crate::error::Error) -> NoReply {
    let reason = format!("couldn't read or write the step journal: {e}");
    match e {
        crate::error::Error::Store(_) => NoReply::Store(StoreFailure(reason)),
        _ => NoReply::Refused(reason),
    }
}

fn tasks_err(what: &str, e: &adi_tasks::Error) -> NoReply {
    let reason = format!("{what}: {e}");
    match e {
        adi_tasks::Error::Store(_) => NoReply::Store(StoreFailure(reason)),
        _ => NoReply::Refused(reason),
    }
}

/// For the two reads an attempt makes of the log, which refuse nothing: any error is the store's.
fn events_err(e: &adi_events::Error) -> NoReply {
    NoReply::Store(StoreFailure(format!("couldn't read the event log: {e}")))
}

/// Run `f` to completion on its own thread, but never wait longer than `deadline` for it —
/// [`Attempt::attempt_once_bounded`]'s own backstop. `None` means `f` hadn't reported back in
/// time; the spawned thread is left running regardless (nothing here can safely stop it), and
/// whatever it eventually sends has no receiver left to reach, so it's silently dropped.
fn run_bounded<T: Send + 'static>(
    deadline: Duration,
    f: impl FnOnce() -> T + Send + 'static,
) -> Option<T> {
    let (tx, rx) = mpsc::channel();
    std::thread::spawn(move || {
        let _ = tx.send(f());
    });
    rx.recv_timeout(deadline).ok()
}

/// The watchdog of one attempt: kills `child` once `timeout` has passed, or as soon as the sender
/// is dropped, which the attempt does by ending. If the timeout were all that it waits for, the
/// thread would stay for minutes after an attempt that took a moment, and there can be several of
/// those a second.
///
/// An attempt that got to its end has waited for its child, and there the `kill` does nothing. One
/// that panicked has not, and its child would be left running.
fn watch(child: &Arc<Mutex<Child>>, timeout: Duration) -> (mpsc::Sender<()>, JoinHandle<()>) {
    let child = Arc::clone(child);
    let (under_way, over) = mpsc::channel();
    let watchdog = std::thread::spawn(move || {
        let _ = over.recv_timeout(timeout);
        let _ = child
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .kill();
    });
    (under_way, watchdog)
}

/// Drain whatever's left in `stderr`, and return the end of it, trimmed — the only diagnostic a
/// crashed `bun` process (killed by the OS, or by [`ATTEMPT_TIMEOUT`]'s own watchdog) leaves
/// behind, since it never got the chance to write a terminal message of its own. Does not return
/// while anything has the other end open.
fn stderr_tail(stderr: &mut std::process::ChildStderr) -> String {
    use std::io::Read as _;
    // Bytes, because `read_to_string` gives nothing at all of an output that ends in the middle of
    // a character, and that is how it can end where the pipe was full.
    let mut output = Vec::new();
    let _ = stderr.read_to_end(&mut output);
    shortened_to_its_end(String::from_utf8_lossy(&output).trim())
}

/// The give-up reason a task is closed with when its step's `timeout` elapses.
fn timeout_reason(run_key: &str, timeout_ms: u64) -> String {
    format!(
        "timed out after {} (workflow run {run_key})",
        format_duration_ms(timeout_ms)
    )
}

/// A short, human label for a millisecond duration — `"30s"`, `"2m"`, `"48h"` — for the give-up
/// reason a timed-out `ctx.task`/`ctx.ask` is closed with. Never fractional: picks the coarsest
/// unit that divides evenly, falling back to milliseconds for anything that doesn't.
fn format_duration_ms(ms: u64) -> String {
    if ms == 0 || !ms.is_multiple_of(1000) {
        return format!("{ms}ms");
    }
    let secs = ms / 1000;
    if !secs.is_multiple_of(60) {
        return format!("{secs}s");
    }
    let mins = secs / 60;
    if !mins.is_multiple_of(60) {
        return format!("{mins}m");
    }
    format!("{}h", mins / 60)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::Engine;
    use crate::readiness::Readiness;
    use adi_config::Config;
    use serde_json::json;

    fn scratch(tag: &str) -> Config {
        let root = std::env::temp_dir().join(format!(
            "adi-workflows-attempt-{tag}-{}-{:?}",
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

    /// Complete, with a trivial result, every still-open task under `run_key` whose title is in
    /// `titles` — the test's stand-in for "a person/agent finishes the step", called after every
    /// tick so a `ctx.task`/`ctx.ask` step gets to resolve on whichever later tick reaches it.
    fn complete_person_steps(tasks: &adi_tasks::Tasks, run_key: &str, titles: &[&str]) {
        let Ok(all) = tasks.list(None, None, Some(TaskStatus::Open), None) else {
            return;
        };
        for view in all {
            if view.task.workflow_run.as_deref() == Some(run_key)
                && titles.contains(&view.task.title.as_str())
            {
                let _ = tasks.complete(&view.task.id, Some(json!({"ok": true})));
            }
        }
    }

    /// Drive every unfinished run (ticking the whole engine, not just `run_key` — a child run
    /// needs its own tick same as the parent) up to `max_ticks` times, completing any `review`/
    /// `ask1` person step as soon as it appears and re-emitting `event_name` on the log every
    /// tick (harmless to repeat — `ctx.waitFor` only needs *a* matching row after it started
    /// looking, and re-emitting is simpler than timing one emission to land in the single tick
    /// between "just started waiting" and "next attempt") — stopping early the moment `run_key`'s
    /// root task is no longer open.
    fn drive_to_done(
        engine: &Engine,
        tasks: &adi_tasks::Tasks,
        events: &Events,
        run_key: &str,
        event_name: &str,
        max_ticks: usize,
    ) {
        for _ in 0..max_ticks {
            // A real pause between simulated ticks: with the run-readiness cache (ADI-MONO-150),
            // a tick that finds nothing changed and no deadline due costs a few cheap reads, not
            // a `bun` spawn — so, unlike before this fix, nothing here reliably burns the real
            // wall-clock time this workflow's `ctx.sleep` needs to pass on its own. 40 * 20ms
            // comfortably clears the 300ms `sleepUntil` the "tour" workflow below sleeps until.
            std::thread::sleep(Duration::from_millis(20));
            let _ = engine.run_tick();
            complete_person_steps(tasks, run_key, &["review", "ask1"]);
            let _ = events.emit(event_name, "{}");
            if let Ok(Some(run)) = engine.runs().get_run(run_key)
                && let Some(root) = &run.root_task
                && let Ok(view) = tasks.get(root)
                && view.task.status != TaskStatus::Open
            {
                return;
            }
        }
    }

    #[test]
    fn a_plain_step_workflow_completes_in_one_tick() {
        let config = scratch("plain-step");
        let engine = Engine::with_config(config.clone());
        engine.bootstrap().expect("bootstrap");
        write_workflow(
            &config,
            "plain.ts",
            "import { manual, workflow } from \"@adi/workflows\";\n\
             export const on = manual();\n\
             export default workflow(async (ctx, input) => {\n\
             \x20 const a = await ctx.step({ key: \"a\", fn: () => 1 });\n\
             \x20 const b = await ctx.step({ key: \"b\", fn: () => 2 });\n\
             \x20 return { sum: a + b };\n\
             });\n",
        );

        let started = engine
            .start_manual("plain", &json!({}), "req-1")
            .expect("start");
        let tasks = Tasks::with_config(config.clone());
        let ran = engine.run_tick();
        assert_eq!(ran.len(), 1);
        assert_eq!(ran[0].run_key, started.run_key);
        assert_eq!(ran[0].outcome, Outcome::Completed(json!({"sum": 3})));

        let root = engine
            .runs()
            .get_run(&started.run_key)
            .expect("read")
            .expect("exists")
            .root_task
            .expect("root task");
        let view = tasks.get(&root).expect("task");
        assert_eq!(view.task.status, TaskStatus::Done);
        assert_eq!(view.task.result, Some(json!({"sum": 3})));
    }

    /// The whole tour: every block type (`step`/`task`/`waitFor`/`sleep`/`ask`/`run`), each
    /// suspending at least once and resumed by a *fresh* attempt (every `run_tick` spawns a brand
    /// new `bun` process — there is no other kind of "kill and replay" to simulate here, since
    /// that fresh-process-per-attempt *is* the architecture). Asserts the one thing that matters
    /// about replay: `ctx.step`'s `fn()` — a real side effect, a file write — runs exactly once,
    /// no matter how many attempts it takes the rest of the workflow to finish.
    #[test]
    fn every_block_type_resumes_correctly_across_several_fresh_attempts() {
        let config = scratch("tour");
        let engine = Engine::with_config(config.clone());
        engine.bootstrap().expect("bootstrap");
        write_workflow(
            &config,
            "child-tour.ts",
            "import { workflow } from \"@adi/workflows\";\n\
             export const on = [];\n\
             export default workflow(async (ctx, input) => {\n\
             \x20 return { child: true, x: input.x };\n\
             });\n",
        );
        write_workflow(
            &config,
            "tour.ts",
            "import { workflow } from \"@adi/workflows\";\n\
             import { appendFileSync } from \"node:fs\";\n\
             export const on = [];\n\
             export default workflow(async (ctx, input) => {\n\
             \x20 await ctx.step({ key: \"mark\", fn: () => { appendFileSync(`${ctx.dir}/marks`, \"x\"); return \"marked\"; } });\n\
             \x20 const taskResult = await ctx.task({ key: \"review\", title: \"review\", person: \"igor\" });\n\
             \x20 const waited = await ctx.waitFor({ key: \"wait\", event: \"tour.go\" });\n\
             \x20 await ctx.sleep({ key: \"nap\", until: input.sleepUntil });\n\
             \x20 const asked = await ctx.ask({ key: \"ask1\", person: \"igor\", text: \"ask1\" });\n\
             \x20 const child = await ctx.run({ key: \"child1\", workflow: \"child-tour\", input: { x: 1 } });\n\
             \x20 return { taskResult, waited, asked, child };\n\
             });\n",
        );

        let sleep_until = (std::time::SystemTime::now() + Duration::from_millis(300))
            .duration_since(std::time::SystemTime::UNIX_EPOCH)
            .unwrap()
            .as_millis();
        let started = engine
            .start_manual("tour", &json!({"sleepUntil": sleep_until}), "req-1")
            .expect("start");

        let tasks = Tasks::with_config(config.clone());
        let events = Events::with_config(config.clone());
        drive_to_done(&engine, &tasks, &events, &started.run_key, "tour.go", 40);

        let run = engine
            .runs()
            .get_run(&started.run_key)
            .expect("read")
            .expect("exists");
        let root = run.root_task.clone().expect("root task");
        let view = tasks.get(&root).expect("task");
        assert_eq!(
            view.task.status,
            TaskStatus::Done,
            "the tour must finish within the tick budget; task tree: {:#?}",
            tasks.list(None, None, None, None)
        );
        assert_eq!(
            view.task.result,
            Some(json!({
                "taskResult": {"ok": true},
                "waited": {},
                "asked": {"ok": true},
                "child": {"child": true, "x": 1},
            }))
        );

        // The step's side effect ran exactly once, no matter how many attempts resumed it.
        let marks = std::fs::read_to_string(
            ensure_run_dir_for_test(&config, &started.run_key).join("marks"),
        )
        .expect("marks file");
        assert_eq!(marks, "x");
    }

    /// A step that only acts has nothing to save, and one that returns a function has nothing that
    /// can be saved. The body writes down what it is handed on each attempt: an answer that is
    /// different on a replay can send it down another branch than the one it has already taken.
    #[test]
    fn a_step_that_returns_nothing_runs_once_and_answers_the_same_on_a_replay() {
        let config = scratch("step-nothing");
        let engine = Engine::with_config(config.clone());
        engine.bootstrap().expect("bootstrap");
        write_workflow(
            &config,
            "mailer.ts",
            "import { manual, workflow } from \"@adi/workflows\";\n\
             import { appendFileSync } from \"node:fs\";\n\
             export const on = manual();\n\
             export default workflow(async (ctx, input) => {\n\
             \x20 const note = (file, text) => appendFileSync(`${ctx.dir}/${file}`, text);\n\
             \x20 const sent = await ctx.step({ key: \"send\", fn: async () => { note(\"sent\", \"x\"); } });\n\
             \x20 const made = await ctx.step({ key: \"make\", fn: () => () => 1 });\n\
             \x20 note(\"handed\", `${sent} ${made}\\n`);\n\
             \x20 await ctx.task({ key: \"gate\", title: \"review\", person: \"igor\" });\n\
             \x20 return { after: await ctx.step({ key: \"after\", fn: () => 2 }) };\n\
             });\n",
        );
        let started = engine
            .start_manual("mailer", &json!({}), "req-1")
            .expect("start");
        let tasks = Tasks::with_config(config.clone());

        assert_eq!(engine.run_tick()[0].outcome, Outcome::Suspended);
        complete_person_steps(&tasks, &started.run_key, &["review"]);
        assert_eq!(
            engine.run_tick()[0].outcome,
            Outcome::Completed(json!({"after": 2}))
        );

        let run_dir = ensure_run_dir_for_test(&config, &started.run_key);
        let written = |file: &str| std::fs::read_to_string(run_dir.join(file)).expect(file);
        assert_eq!(written("sent"), "x");
        assert_eq!(written("handed"), "null null\nnull null\n");
        std::fs::remove_dir_all(config.root()).ok();
    }

    /// A key reused within one execution pass fails the whole attempt, with a message the TS
    /// `ctx` library's own `claim()` wrote — never silently papered over by a cache hit, since a
    /// genuine replay never reaches the second use of the same key on the very same pass that
    /// also used it the first time.
    #[test]
    fn a_duplicate_step_key_within_one_attempt_fails_the_run() {
        let config = scratch("dup-key");
        let engine = Engine::with_config(config.clone());
        engine.bootstrap().expect("bootstrap");
        write_workflow(
            &config,
            "dup.ts",
            "import { manual, workflow } from \"@adi/workflows\";\n\
             export const on = manual();\n\
             export default workflow(async (ctx, input) => {\n\
             \x20 await ctx.step({ key: \"x\", fn: () => 1 });\n\
             \x20 await ctx.step({ key: \"x\", fn: () => 2 });\n\
             \x20 return {};\n\
             });\n",
        );

        let started = engine
            .start_manual("dup", &json!({}), "req-1")
            .expect("start");
        let ran = engine.run_tick();
        assert_eq!(ran.len(), 1);
        match &ran[0].outcome {
            Outcome::Failed(message) => assert!(
                message.contains("duplicate step key"),
                "unexpected message: {message}"
            ),
            other => panic!("expected Failed, got {other:?}"),
        }

        let tasks = Tasks::with_config(config);
        let root = engine
            .runs()
            .get_run(&started.run_key)
            .unwrap()
            .unwrap()
            .root_task
            .unwrap();
        let view = tasks.get(&root).expect("task");
        assert_eq!(
            view.task.status,
            TaskStatus::Open,
            "give-up never changes stored status"
        );
        assert!(
            view.task
                .give_up_reason
                .unwrap()
                .contains("duplicate step key")
        );
    }

    /// A run stays pinned to the exact content it started with — editing the live file mid-run
    /// (between the attempt that suspends on a `ctx.task` and the one that resumes after it)
    /// must never change what a later attempt of the *same* run executes.
    #[test]
    fn a_run_stays_pinned_to_its_version_through_a_replay() {
        let config = scratch("pin-replay");
        let engine = Engine::with_config(config.clone());
        engine.bootstrap().expect("bootstrap");
        write_workflow(
            &config,
            "versioned.ts",
            "import { manual, workflow } from \"@adi/workflows\";\n\
             export const on = manual();\n\
             export default workflow(async (ctx, input) => {\n\
             \x20 await ctx.task({ key: \"gate\", title: \"review\", person: \"igor\" });\n\
             \x20 const v = await ctx.step({ key: \"v\", fn: () => \"v1\" });\n\
             \x20 return { v };\n\
             });\n",
        );

        let started = engine
            .start_manual("versioned", &json!({}), "req-1")
            .expect("start");
        let tasks = Tasks::with_config(config.clone());
        // First attempt: creates the "review" task and suspends before ever reaching `v`.
        let first = engine.run_tick();
        assert_eq!(first[0].outcome, Outcome::Suspended);

        // Edit the live file after the run has started — a later attempt must still read "v1".
        write_workflow(
            &config,
            "versioned.ts",
            "import { manual, workflow } from \"@adi/workflows\";\n\
             export const on = manual();\n\
             export default workflow(async (ctx, input) => {\n\
             \x20 await ctx.task({ key: \"gate\", title: \"review\", person: \"igor\" });\n\
             \x20 const v = await ctx.step({ key: \"v\", fn: () => \"v2 -- edited after the run started\" });\n\
             \x20 return { v };\n\
             });\n",
        );

        complete_person_steps(&tasks, &started.run_key, &["review"]);
        let second = engine.run_tick();
        assert_eq!(second[0].outcome, Outcome::Completed(json!({"v": "v1"})));
    }

    /// `ctx.task`'s `timeout` resolves to `{ timed_out: true }` once it elapses, without ever
    /// validating that sentinel against the step's own `output` shape — and (ADI-MONO-151) the
    /// task it was waiting on is closed as a fact right then, so it never lingers in "Needs your
    /// input" after the workflow has already moved on.
    #[test]
    fn a_task_timeout_resolves_to_timed_out_and_closes_the_underlying_task() {
        let config = scratch("timeout");
        let engine = Engine::with_config(config.clone());
        engine.bootstrap().expect("bootstrap");
        write_workflow(
            &config,
            "slow.ts",
            "import { manual, workflow } from \"@adi/workflows\";\n\
             export const on = manual();\n\
             export default workflow(async (ctx, input) => {\n\
             \x20 const r = await ctx.task({ key: \"gate\", title: \"review\", person: \"igor\", timeout: 3000 });\n\
             \x20 return { r };\n\
             });\n",
        );

        // A generous timeout, well past anything a `bun` spawn plus `describe()`'s own (pour
        // already ran one to fetch the output shape) could plausibly cost even under load —
        // the point under test is the *timing logic*, not how fast this machine is right now.
        let started = engine
            .start_manual("slow", &json!({}), "req-1")
            .expect("start");
        let tasks = Tasks::with_config(config.clone());
        let first = engine.run_tick();
        assert_eq!(
            first[0].outcome,
            Outcome::Suspended,
            "too soon for the 3s timeout"
        );

        let gate = tasks
            .list(None, None, Some(TaskStatus::Open), None)
            .unwrap()
            .into_iter()
            .find(|t| t.task.title == "review")
            .expect("the review task exists while the run waits on it");

        std::thread::sleep(Duration::from_millis(3200));
        let second = engine.run_tick();
        assert_eq!(second[0].run_key, started.run_key);
        assert_eq!(
            second[0].outcome,
            Outcome::Completed(json!({"r": {"timed_out": true}}))
        );

        let view = tasks.get(&gate.task.id).expect("task");
        assert_eq!(
            view.task.status,
            TaskStatus::Open,
            "give-up never changes stored status"
        );
        let reason = view
            .task
            .give_up_reason
            .expect("closed as a fact once timed out");
        assert!(
            reason.contains("timed out after 3s"),
            "unexpected reason: {reason}"
        );
        assert!(
            reason.contains(&started.run_key),
            "unexpected reason: {reason}"
        );

        // Replaying the same resolution again (another attempt reaching the already-journaled
        // step) must not re-stamp it or error — the journal's own cache hit short-circuits before
        // `resolve_task_step` ever runs a second time.
        let third = engine.run_tick();
        assert!(
            third.is_empty(),
            "the run is already finished — nothing left to attempt"
        );
        assert_eq!(
            tasks.get(&gate.task.id).unwrap().task.give_up_reason,
            Some(reason)
        );
    }

    /// ADI-MONO-151: when a run ends for any reason, every task of its own that's still
    /// genuinely open (no give-up reason yet) is closed too — not just the root task `finalize`
    /// already handles. Exercised directly against `Attempt::finalize`, since the realistic
    /// trigger (the run failing while a non-root step's task is still open, e.g. after
    /// [`MAX_CRASH_STREAK`] crashes) is easiest to prove at this level rather than by actually
    /// crashing a real `bun` process.
    #[test]
    fn a_run_ending_closes_its_own_still_open_tasks_without_touching_the_real_root_reason() {
        let config = scratch("leftover-tasks");
        let store = WorkflowStore::with_config(config.clone());
        let tasks = Tasks::with_config(config.clone());
        let events = Events::with_config(config.clone());
        let attempt = Attempt::new(config.clone(), store.clone(), tasks.clone(), events.clone());

        store
            .create_run("r@1", "r", "/r.ts", "h", &json!({}), &json!({}), None)
            .expect("create run");
        let root = tasks
            .create_full(adi_tasks::NewTask {
                title: "root".into(),
                workflow_run: Some("r@1".into()),
                step_key: Some(crate::ROOT_STEP_KEY.into()),
                ..adi_tasks::NewTask::default()
            })
            .expect("root task");
        store.set_root_task("r@1", &root.task.id).expect("set root");
        let gate = tasks
            .create_full(adi_tasks::NewTask {
                title: "gate".into(),
                workflow_run: Some("r@1".into()),
                step_key: Some("gate".into()),
                assignee: Some("igor".into()),
                ..adi_tasks::NewTask::default()
            })
            .expect("gate task");
        // A task on a *different* run must never be touched.
        let stranger = tasks
            .create("stranger".into(), None, None, None, None, None)
            .expect("stranger");

        let run = store.get_run("r@1").unwrap().unwrap();
        attempt.finalize(&run, &Outcome::Failed("boom".into()));

        let root_view = tasks.get(&root.task.id).expect("root");
        assert_eq!(
            root_view.task.give_up_reason.as_deref(),
            Some("boom"),
            "the real failure reason is preserved"
        );

        let gate_view = tasks.get(&gate.task.id).expect("gate");
        assert_eq!(
            gate_view.task.give_up_reason.as_deref(),
            Some("run r@1 finished")
        );

        let stranger_view = tasks.get(&stranger.task.id).expect("stranger");
        assert_eq!(
            stranger_view.task.give_up_reason, None,
            "a different run's task is untouched"
        );

        // Calling finalize again (a replay) must not re-stamp the already-closed task.
        attempt.finalize(&run, &Outcome::Failed("boom".into()));
        assert_eq!(
            tasks
                .get(&gate.task.id)
                .unwrap()
                .task
                .give_up_reason
                .as_deref(),
            Some("run r@1 finished")
        );
    }

    /// An uncaught `TaskGaveUp` fails the whole run: the root task is given up on (never
    /// completed — there is no result that would fit its own shape), and `adi.workflows.run.
    /// failed` is emitted.
    #[test]
    fn an_uncaught_give_up_fails_the_run_and_emits_run_failed() {
        let config = scratch("give-up");
        let engine = Engine::with_config(config.clone());
        engine.bootstrap().expect("bootstrap");
        write_workflow(
            &config,
            "gives-up.ts",
            "import { manual, workflow } from \"@adi/workflows\";\n\
             export const on = manual();\n\
             export default workflow(async (ctx, input) => {\n\
             \x20 await ctx.task({ key: \"gate\", title: \"review\", person: \"igor\" });\n\
             \x20 return {};\n\
             });\n",
        );

        let started = engine
            .start_manual("gives-up", &json!({}), "req-1")
            .expect("start");
        let tasks = Tasks::with_config(config.clone());
        let events = Events::with_config(config);
        assert_eq!(engine.run_tick()[0].outcome, Outcome::Suspended);

        let review = tasks
            .list(None, None, Some(TaskStatus::Open), None)
            .unwrap()
            .into_iter()
            .find(|t| t.task.title == "review")
            .expect("review task exists");
        tasks
            .give_up(&review.task.id, "no API key")
            .expect("give up");

        let second = engine.run_tick();
        match &second[0].outcome {
            Outcome::GaveUp(reason) => assert_eq!(reason, "no API key"),
            other => panic!("expected GaveUp, got {other:?}"),
        }

        let root = engine
            .runs()
            .get_run(&started.run_key)
            .unwrap()
            .unwrap()
            .root_task
            .unwrap();
        let view = tasks.get(&root).expect("task");
        assert_eq!(view.task.status, TaskStatus::Open);
        assert!(view.task.give_up_reason.unwrap().contains("no API key"));

        let caught = events.catch_up("test-giveup", 50).expect("catch up");
        assert!(
            caught
                .iter()
                .any(|e| e.record.name == "adi.workflows.run.failed"),
            "{caught:?}"
        );
    }

    /// "Rewind to step N, discards journal entries from N onward" — and, since those steps are
    /// what created the task this redo's `ctx.task` would otherwise just find already resolved,
    /// the rewound run genuinely redoes the work rather than replaying the same old answer.
    #[test]
    fn rewind_causes_a_genuine_redo_not_a_replay_of_the_stale_answer() {
        let config = scratch("rewind");
        let engine = Engine::with_config(config.clone());
        engine.bootstrap().expect("bootstrap");
        write_workflow(
            &config,
            "redo.ts",
            "import { manual, workflow } from \"@adi/workflows\";\n\
             export const on = manual();\n\
             export default workflow(async (ctx, input) => {\n\
             \x20 const r = await ctx.task({ key: \"gate\", title: \"review\", person: \"igor\" });\n\
             \x20 return { r };\n\
             });\n",
        );

        let started = engine
            .start_manual("redo", &json!({}), "req-1")
            .expect("start");
        let tasks = Tasks::with_config(config.clone());
        assert_eq!(engine.run_tick()[0].outcome, Outcome::Suspended);

        let first_review = tasks
            .list(None, None, Some(TaskStatus::Open), None)
            .unwrap()
            .into_iter()
            .find(|t| t.task.title == "review")
            .expect("review task");
        tasks
            .complete(&first_review.task.id, Some(json!({"answer": "first"})))
            .expect("complete first");
        assert_eq!(
            engine.run_tick()[0].outcome,
            Outcome::Completed(json!({"r": {"answer": "first"}}))
        );

        // Rewind past the "gate" step entirely (keep 0) and run again.
        engine.rewind(&started.run_key, 0).expect("rewind");
        assert!(
            tasks.get(&first_review.task.id).is_err(),
            "the first review task must be gone so its stepId is free"
        );

        let resumed = engine.run_tick();
        assert_eq!(
            resumed[0].outcome,
            Outcome::Suspended,
            "the redo creates a brand-new task"
        );
        let second_review = tasks
            .list(None, None, Some(TaskStatus::Open), None)
            .unwrap()
            .into_iter()
            .find(|t| t.task.title == "review")
            .expect("a fresh review task");
        assert_ne!(second_review.task.id, first_review.task.id);
        tasks
            .complete(&second_review.task.id, Some(json!({"answer": "second"})))
            .expect("complete second");
        assert_eq!(
            engine.run_tick()[0].outcome,
            Outcome::Completed(json!({"r": {"answer": "second"}})),
            "the redo answers with the NEW completion, not the stale first one"
        );
    }

    /// ADI-MONO-151: a transient crash is retried with backoff, not failed outright — driven
    /// directly against `Attempt::finalize` (simulating what a real `bun` kill would produce),
    /// since actually OOM-killing a subprocess deterministically isn't practical in a unit test.
    #[test]
    fn a_transient_crash_is_retried_with_backoff_not_failed_outright() {
        let config = scratch("crash-retry");
        let store = WorkflowStore::with_config(config.clone());
        let tasks = Tasks::with_config(config.clone());
        let events = Events::with_config(config.clone());
        let attempt = Attempt::new(config.clone(), store.clone(), tasks.clone(), events.clone());

        store
            .create_run("r@1", "r", "/r.ts", "h", &json!({}), &json!({}), None)
            .expect("create run");
        let root = tasks
            .create_full(adi_tasks::NewTask {
                title: "root".into(),
                workflow_run: Some("r@1".into()),
                step_key: Some(crate::ROOT_STEP_KEY.into()),
                ..adi_tasks::NewTask::default()
            })
            .expect("root task");
        store.set_root_task("r@1", &root.task.id).expect("set root");
        let run = store.get_run("r@1").unwrap().unwrap();

        let before = crate::now_ms();
        attempt.finalize(&run, &Outcome::Crashed("segfault".into()));

        let after = store.get_run("r@1").unwrap().unwrap();
        assert!(
            after.finished_at.is_none(),
            "one crash must not fail the run"
        );
        assert_eq!(after.crash_streak, 1);
        let next = after
            .next_attempt_at
            .expect("a backoff deadline must be set");
        assert!(
            (before + 29_000..=before + 35_000).contains(&next),
            "expected roughly the 30s tier, got {next} (now was {before})"
        );
        assert_eq!(
            tasks.get(&root.task.id).unwrap().task.give_up_reason,
            None,
            "a retryable crash must not touch the root task at all"
        );
    }

    /// ADI-MONO-151: three consecutive transient crashes exhaust the retry budget and fail the
    /// run for real, with the documented reason — and leave any other still-open task of the run
    /// closed too, via the same path a thrown error already uses.
    #[test]
    fn three_consecutive_crashes_fail_the_run_with_the_documented_reason() {
        let config = scratch("crash-exhaust");
        let store = WorkflowStore::with_config(config.clone());
        let tasks = Tasks::with_config(config.clone());
        let events = Events::with_config(config.clone());
        let attempt = Attempt::new(config.clone(), store.clone(), tasks.clone(), events.clone());

        store
            .create_run("r@1", "r", "/r.ts", "h", &json!({}), &json!({}), None)
            .expect("create run");
        let root = tasks
            .create_full(adi_tasks::NewTask {
                title: "root".into(),
                workflow_run: Some("r@1".into()),
                step_key: Some(crate::ROOT_STEP_KEY.into()),
                ..adi_tasks::NewTask::default()
            })
            .expect("root task");
        store.set_root_task("r@1", &root.task.id).expect("set root");

        let run = store.get_run("r@1").unwrap().unwrap();
        attempt.finalize(&run, &Outcome::Crashed("boom1".into()));
        assert!(store.get_run("r@1").unwrap().unwrap().finished_at.is_none());
        attempt.finalize(&run, &Outcome::Crashed("boom2".into()));
        assert!(store.get_run("r@1").unwrap().unwrap().finished_at.is_none());
        attempt.finalize(&run, &Outcome::Crashed("boom3".into()));

        let after = store.get_run("r@1").unwrap().unwrap();
        assert!(
            after.finished_at.is_some(),
            "the third consecutive crash must fail the run"
        );
        let view = tasks.get(&root.task.id).expect("root");
        let reason = view.task.give_up_reason.expect("given up");
        assert_eq!(reason, "bun attempt crashed 3 times: boom3");

        let caught = events.catch_up("test-crash-exhaust", 50).expect("catch up");
        assert!(
            caught
                .iter()
                .any(|e| e.record.name == "adi.workflows.run.failed"),
            "{caught:?}"
        );
    }

    /// ADI-MONO-151: real forward progress (a new journal entry) resets the crash streak, so a
    /// run that crashed twice and then genuinely succeeds completes normally, with no scar tissue
    /// left on the run row.
    #[test]
    fn real_progress_resets_the_crash_streak() {
        let config = scratch("crash-progress");
        let engine = Engine::with_config(config.clone());
        engine.bootstrap().expect("bootstrap");
        write_workflow(
            &config,
            "plain.ts",
            "import { manual, workflow } from \"@adi/workflows\";\n\
             export const on = manual();\n\
             export default workflow(async (ctx, input) => {\n\
             \x20 const a = await ctx.step({ key: \"a\", fn: () => 1 });\n\
             \x20 return { a };\n\
             });\n",
        );
        let started = engine
            .start_manual("plain", &json!({}), "req-1")
            .expect("start");
        let store = WorkflowStore::with_config(config.clone());
        let tasks = Tasks::with_config(config.clone());
        let events = Events::with_config(config.clone());
        let attempt = Attempt::new(config.clone(), store.clone(), tasks, events);
        let run = store.get_run(&started.run_key).unwrap().unwrap();

        // Two simulated crashes, same as the dedicated backoff test above.
        attempt.finalize(&run, &Outcome::Crashed("boom1".into()));
        attempt.finalize(&run, &Outcome::Crashed("boom2".into()));
        assert_eq!(
            store
                .get_run(&started.run_key)
                .unwrap()
                .unwrap()
                .crash_streak,
            2
        );

        // A real attempt now succeeds outright — `Attempt::run` (not `finalize` alone) is what
        // detects the journal's own growth and resets the streak ahead of `finalize`.
        let outcome = attempt
            .run(&store.get_run(&started.run_key).unwrap().unwrap())
            .expect("no store failed");
        assert_eq!(outcome, Outcome::Completed(json!({"a": 1})));

        let after = store.get_run(&started.run_key).unwrap().unwrap();
        assert_eq!(after.crash_streak, 0, "real progress must reset the streak");
        assert_eq!(after.next_attempt_at, None);
        assert!(after.finished_at.is_some());
    }

    /// ADI-MONO-151: an uncaught error is still a permanent, immediate failure — it never goes
    /// through the crash-retry machinery, and never touches the crash streak.
    #[test]
    fn a_thrown_error_still_fails_the_run_at_once() {
        let config = scratch("thrown-error-immediate");
        let store = WorkflowStore::with_config(config.clone());
        let tasks = Tasks::with_config(config.clone());
        let events = Events::with_config(config.clone());
        let attempt = Attempt::new(config.clone(), store.clone(), tasks.clone(), events.clone());

        store
            .create_run("r@1", "r", "/r.ts", "h", &json!({}), &json!({}), None)
            .expect("create run");
        let root = tasks
            .create_full(adi_tasks::NewTask {
                title: "root".into(),
                workflow_run: Some("r@1".into()),
                step_key: Some(crate::ROOT_STEP_KEY.into()),
                ..adi_tasks::NewTask::default()
            })
            .expect("root task");
        store.set_root_task("r@1", &root.task.id).expect("set root");
        let run = store.get_run("r@1").unwrap().unwrap();

        attempt.finalize(&run, &Outcome::Failed("bad input".into()));

        let after = store.get_run("r@1").unwrap().unwrap();
        assert!(
            after.finished_at.is_some(),
            "a thrown error fails the run on the spot"
        );
        assert_eq!(
            after.crash_streak, 0,
            "never bumped — this was never a crash"
        );
        assert_eq!(
            tasks
                .get(&root.task.id)
                .unwrap()
                .task
                .give_up_reason
                .as_deref(),
            Some("bad input")
        );
    }

    /// ADI-MONO-150: a run waiting on a person task must not spawn `bun` on every tick — only the
    /// first (nothing cached yet) and the one the person's completion actually wakes.
    #[test]
    fn a_waiting_run_spawns_bun_only_on_a_real_change() {
        let config = scratch("readiness-person-task");
        let engine = Engine::with_config(config.clone());
        engine.bootstrap().expect("bootstrap");
        write_workflow(
            &config,
            "gate.ts",
            "import { manual, workflow } from \"@adi/workflows\";\n\
             export const on = manual();\n\
             export default workflow(async (ctx, input) => {\n\
             \x20 const r = await ctx.task({ key: \"gate\", title: \"review\", person: \"igor\" });\n\
             \x20 return { r };\n\
             });\n",
        );
        let started = engine
            .start_manual("gate", &json!({}), "req-1")
            .expect("start");
        let tasks = Tasks::with_config(config.clone());

        let first = engine.run_tick();
        assert_eq!(
            first.len(),
            1,
            "never attempted before — the first tick always tries"
        );
        assert_eq!(first[0].outcome, Outcome::Suspended);

        let mut extra_spawns = 0;
        for _ in 0..30 {
            extra_spawns += engine.run_tick().len();
        }
        assert_eq!(
            extra_spawns, 0,
            "nothing changed across 30 simulated ticks — no bun spawn should have happened"
        );

        let review = tasks
            .list(None, None, Some(TaskStatus::Open), None)
            .unwrap()
            .into_iter()
            .find(|t| t.task.title == "review")
            .expect("review task");
        tasks
            .complete(&review.task.id, Some(json!({"ok": true})))
            .expect("complete");

        let woke = engine.run_tick();
        assert_eq!(
            woke.len(),
            1,
            "the task's own completion must wake the run within one tick"
        );
        assert_eq!(
            woke[0].outcome,
            Outcome::Completed(json!({"r": {"ok": true}}))
        );
        let _ = started;
    }

    /// ADI-MONO-150: even with nothing changed, a run is re-attempted once the safety interval
    /// has passed — the fallback for a signal the readiness cache doesn't model.
    #[test]
    fn the_safety_interval_forces_a_reattempt_even_with_nothing_changed() {
        let config = scratch("readiness-safety");
        let safety_interval = Duration::from_millis(120);
        let engine = Engine::with_config_and_safety_interval(config.clone(), safety_interval);
        engine.bootstrap().expect("bootstrap");
        write_workflow(
            &config,
            "stuck.ts",
            "import { manual, workflow } from \"@adi/workflows\";\n\
             export const on = manual();\n\
             export default workflow(async (ctx, input) => {\n\
             \x20 const r = await ctx.task({ key: \"gate\", title: \"review\", person: \"igor\" });\n\
             \x20 return { r };\n\
             });\n",
        );
        let started = engine
            .start_manual("stuck", &json!({}), "req-1")
            .expect("start");

        let first = engine.run_tick();
        assert_eq!(first.len(), 1);
        assert_eq!(first[0].outcome, Outcome::Suspended);

        assert!(
            engine.run_tick().is_empty(),
            "immediately again, nothing changed, well inside the safety interval"
        );

        std::thread::sleep(safety_interval + Duration::from_millis(80));
        let safety_tick = engine.run_tick();
        assert_eq!(
            safety_tick.len(),
            1,
            "the safety interval must force a re-attempt even though nothing visible changed"
        );
        assert_eq!(
            safety_tick[0].outcome,
            Outcome::Suspended,
            "still nothing real to resolve — just re-tried"
        );
        let _ = started;
    }

    /// ADI-MONO-150: a `ctx.sleep` deadline wakes its run on its own, without any earlier spawn,
    /// and on time.
    #[test]
    fn a_sleep_deadline_wakes_the_run_without_an_earlier_spawn() {
        let config = scratch("readiness-sleep");
        let engine = Engine::with_config(config.clone());
        engine.bootstrap().expect("bootstrap");
        // The body picks the deadline, because `bun` can take longer to start than any short nap.
        write_workflow(
            &config,
            "napper.ts",
            "import { manual, workflow } from \"@adi/workflows\";\n\
             export const on = manual();\n\
             export default workflow(async (ctx, input) => {\n\
             \x20 const until = await ctx.step({ key: \"until\", fn: () => Date.now() + 2000 });\n\
             \x20 await ctx.sleep({ key: \"nap\", until });\n\
             \x20 return { done: true };\n\
             });\n",
        );
        engine
            .start_manual("napper", &json!({}), "req-1")
            .expect("start");

        let first = engine.run_tick();
        assert_eq!(first.len(), 1);
        assert_eq!(first[0].outcome, Outcome::Suspended);

        // Well ahead of the safety interval, which would wake the run too.
        let too_late = std::time::Instant::now() + Duration::from_secs(60);
        let woke = loop {
            let ran = engine.run_tick();
            if !ran.is_empty() {
                break ran;
            }
            assert!(
                std::time::Instant::now() < too_late,
                "the deadline passing must wake the run on its own"
            );
            std::thread::sleep(Duration::from_millis(10));
        };
        assert_eq!(
            woke[0].outcome,
            Outcome::Completed(json!({"done": true})),
            "a spawn ahead of the deadline only finds the run still asleep"
        );
        std::fs::remove_dir_all(config.root()).ok();
    }

    /// ADI-TIKTOK-170: [`run_bounded`] is the whole fix in miniature — a closure that never
    /// returns must still let its caller return, on time, with nothing left dangling but an
    /// orphaned thread nobody is listening to any more.
    #[test]
    fn run_bounded_returns_promptly_when_the_closure_never_does() {
        let start = std::time::Instant::now();
        let result = run_bounded(Duration::from_millis(50), || {
            std::thread::sleep(Duration::from_secs(5));
            "too late"
        });
        assert_eq!(
            result, None,
            "the closure hadn't finished — must not be waited for"
        );
        assert!(
            start.elapsed() < Duration::from_millis(500),
            "must return close to the deadline, not anywhere near the closure's own 5s: {:?}",
            start.elapsed()
        );
    }

    /// The ordinary case: a closure that finishes well inside the deadline is simply returned.
    #[test]
    fn run_bounded_returns_the_value_when_the_closure_finishes_in_time() {
        let result = run_bounded(Duration::from_secs(5), || 1 + 1);
        assert_eq!(result, Some(2));
    }

    /// ADI-TIKTOK-170: the real bug — a host-side stall (here, a `ctx.step`'s own `fn()` blocking
    /// far longer than any reasonable attempt should) must not block `attempt_once_bounded`'s
    /// caller forever. Driven through a real `bun` process (not a mocked closure) so this also
    /// proves the wiring, not just [`run_bounded`] in isolation: the attempt is bounded even when
    /// the slow thing is genuinely inside the spawned attempt, not simulated.
    #[test]
    fn a_slow_attempt_is_bounded_rather_than_awaited_forever() {
        let config = scratch("host-deadline");
        let engine = Engine::with_config(config.clone());
        engine.bootstrap().expect("bootstrap");
        write_workflow(
            &config,
            "slow.ts",
            "import { manual, workflow } from \"@adi/workflows\";\n\
             export const on = manual();\n\
             export default workflow(async (ctx, input) => {\n\
             \x20 await ctx.step({ key: \"slow\", fn: () => { Bun.sleepSync(1500); return 1; } });\n\
             \x20 return { done: true };\n\
             });\n",
        );
        let store = WorkflowStore::with_config(config.clone());
        let tasks = Tasks::with_config(config.clone());
        let events = Events::with_config(config.clone());
        let started = engine
            .start_manual("slow", &json!({}), "req-1")
            .expect("start");
        let run = store.get_run(&started.run_key).unwrap().unwrap();
        let attempt = Attempt::new(config, store, tasks, events);

        let start = std::time::Instant::now();
        let outcome = attempt.attempt_once_bounded(&run, Duration::from_millis(200));
        let elapsed = start.elapsed();

        assert!(
            matches!(outcome, Ok(Outcome::Crashed(ref reason)) if reason.contains("host-side deadline")),
            "expected a bounded-timeout Crashed outcome, got {outcome:?}"
        );
        assert!(
            elapsed < Duration::from_millis(1300),
            "must return long before the workflow's own 1.5s sleep finishes: {elapsed:?}"
        );
    }

    /// One real attempt of a freshly started manual run of `body`. The bound is far beyond any
    /// healthy attempt and far below [`HOST_ATTEMPT_DEADLINE`], so an attempt left waiting on its
    /// own child comes back as the deadline's `Crashed` rather than hanging the suite.
    fn outcome_of_one_attempt(tag: &str, body: &str) -> Outcome {
        outcome_of_one_attempt_with(tag, body, &json!({}))
    }

    fn outcome_of_one_attempt_with(tag: &str, body: &str, input: &Value) -> Outcome {
        let config = scratch(tag);
        let (attempt, run) = started(&config, body, input);
        let outcome = attempt
            .attempt_once_bounded(&run, Duration::from_secs(30))
            .expect("no store failed");
        std::fs::remove_dir_all(config.root()).ok();
        outcome
    }

    fn started(config: &Config, body: &str, input: &Value) -> (Attempt, RunRow) {
        let engine = Engine::with_config(config.clone());
        engine.bootstrap().expect("bootstrap");
        write_workflow(config, "wf.ts", body);
        let started = engine.start_manual("wf", input, "req-1").expect("start");
        let store = WorkflowStore::with_config(config.clone());
        let run = store.get_run(&started.run_key).unwrap().unwrap();
        let tasks = Tasks::with_config(config.clone());
        let events = Events::with_config(config.clone());
        (Attempt::new(config.clone(), store, tasks, events), run)
    }

    /// Left alone, the body would return, and the attempt would end as completed.
    #[test]
    fn an_attempt_that_hangs_is_killed_when_its_time_is_over() {
        let config = scratch("hangs");
        let body = "import { manual, workflow } from \"@adi/workflows\";\n\
                    export const on = manual();\n\
                    export default workflow(async () => { await Bun.sleep(60_000); });\n";
        let (attempt, run) = started(&config, body, &json!({}));
        let outcome = attempt.attempt_once(&run, Duration::from_millis(500));
        assert!(matches!(outcome, Ok(Outcome::Crashed(_))), "{outcome:?}");
        std::fs::remove_dir_all(config.root()).ok();
    }

    #[test]
    fn a_watchdog_goes_with_its_attempt_and_takes_the_child_along() {
        let child = Command::new("bun")
            .args(["-e", "await Bun.stdin.text()"])
            .env("PATH", adi_config::augmented_path())
            .stdin(Stdio::piped())
            .spawn()
            .expect("bun");
        let child = Arc::new(Mutex::new(child));
        let timeout = Duration::from_secs(20);
        let start = std::time::Instant::now();

        let (under_way, watchdog) = watch(&child, timeout);
        drop(under_way);
        watchdog.join().expect("the watchdog");
        assert!(start.elapsed() < timeout, "it stayed for its whole time");

        // The wait closes the child's input, and a child that is still there then exits with 0.
        let status = child.lock().expect("the child").wait().expect("wait");
        assert!(!status.success(), "nothing has killed the child");
    }

    /// A value the journal refuses is a host-side `dispatch` error: the relay loop ends with the
    /// harness still awaiting the reply to its `step_save`, and the attempt must end with it —
    /// reporting the real reason, not waiting on a child that is itself waiting on the host.
    #[test]
    fn a_step_value_the_journal_refuses_fails_the_attempt_instead_of_hanging_it() {
        let outcome = outcome_of_one_attempt(
            "oversized-step",
            &format!(
                "import {{ manual, workflow }} from \"@adi/workflows\";\n\
                 export const on = manual();\n\
                 export default workflow(async (ctx, input) => {{\n\
                 \x20 await ctx.step({{ key: \"big\", fn: () => \"x\".repeat({}) }});\n\
                 \x20 return {{}};\n\
                 }});\n",
                crate::store::MAX_STEP_VALUE_BYTES
            ),
        );
        match outcome {
            Outcome::Failed(reason) => assert!(
                reason.contains("\"big\"") && reason.contains("too large for the journal"),
                "unexpected reason: {reason}"
            ),
            other => panic!("expected Failed naming the journal limit, got {other:?}"),
        }
    }

    /// The harness has to send it. A line without a value ends no run, since other programs print
    /// lines of the type `result` too.
    #[test]
    fn a_workflow_that_returns_what_json_cannot_hold_has_a_null_for_a_result() {
        let body = "import { manual, workflow } from \"@adi/workflows\";\n\
                    export const on = manual();\n\
                    export default workflow(async () => () => 1);\n";
        assert_eq!(
            outcome_of_one_attempt("returns-a-function", body),
            Outcome::Completed(Value::Null)
        );
    }

    /// A result longer than the 64 KB a pipe takes at once, and then one longer than a run keeps.
    #[test]
    fn a_large_result_arrives_whole_unless_it_is_too_large_to_keep() {
        let returning = |length: usize| {
            outcome_of_one_attempt(
                "large-result",
                &format!(
                    "import {{ manual, workflow }} from \"@adi/workflows\";\n\
                     export const on = manual();\n\
                     export default workflow(async () => \"y\".repeat({length}));\n"
                ),
            )
        };
        assert!(
            returning(100_000) == Outcome::Completed(json!("y".repeat(100_000))),
            "all of it, and nothing else"
        );
        match returning(300_000) {
            Outcome::Failed(reason) => assert!(
                reason.contains("293 KB") && reason.contains("ctx.dir"),
                "unexpected reason: {reason}"
            ),
            _ => panic!("300 KB must be refused"),
        }
    }

    /// The message about 1,500 wrong items is longer than a pipe takes at once, so it is still on
    /// its way out when the harness goes on. The body must not begin in that time.
    #[test]
    fn a_refused_input_is_reported_at_a_readable_length_and_the_body_does_not_run() {
        let seen = tempfile::tempdir().expect("a directory");
        let marker = seen.path().join("the-body-ran");
        let outcome = outcome_of_one_attempt_with(
            "refused-input",
            &format!(
                "import {{ writeFileSync }} from \"node:fs\";\n\
                 import {{ z }} from \"zod\";\n\
                 import {{ manual, workflow }} from \"@adi/workflows\";\n\
                 export const on = manual();\n\
                 export const input = z.object({{ items: z.array(z.string()) }});\n\
                 export default workflow(async () => writeFileSync({marker:?}, \"\"));\n"
            ),
            &json!({"items": vec![0; 1500]}),
        );
        match outcome {
            Outcome::Failed(reason) => {
                assert!(
                    reason.starts_with("input did not match the workflow's declared shape"),
                    "unexpected reason: {}",
                    &reason[..reason.floor_char_boundary(200)]
                );
                assert!(reason.len() < 5_000, "it is {} bytes long", reason.len());
            }
            other => panic!("expected Failed, got {other:?}"),
        }
        assert!(
            !marker.exists(),
            "the body ran on an input that was refused"
        );
    }

    /// A result that the root task refuses is quoted whole by the message that says so.
    #[test]
    fn a_long_reason_is_cut_between_two_characters_wherever_it_comes_from() {
        assert_eq!(shortened("no token"), "no token");
        let cut = shortened(&"€".repeat(MAX_REASON_BYTES));
        assert!(
            cut.starts_with("€€€") && cut.ends_with("€… (12 KB in all)"),
            "{cut}"
        );

        let config = scratch("long-mismatch");
        let engine = Engine::with_config(config.clone());
        engine.bootstrap().expect("bootstrap");
        write_workflow(
            &config,
            "wf.ts",
            "import { z } from \"zod\";\n\
             import { manual, workflow } from \"@adi/workflows\";\n\
             export const on = manual();\n\
             export const output = z.number();\n\
             export default workflow(async () => 1);\n",
        );
        let started = engine
            .start_manual("wf", &json!({}), "req-1")
            .expect("start");
        let store = WorkflowStore::with_config(config.clone());
        let run = store.get_run(&started.run_key).unwrap().unwrap();
        let tasks = Tasks::with_config(config.clone());
        let events = Events::with_config(config.clone());
        Attempt::new(config.clone(), store, tasks.clone(), events)
            .finalize(&run, &Outcome::Completed(json!("y".repeat(200_000))));
        let root = tasks.get(run.root_task.as_deref().unwrap()).unwrap();
        let reason = root.task.give_up_reason.expect("given up");
        assert!(
            reason.starts_with("the workflow's result didn't fit its own output shape")
                && reason.len() < 5_000,
            "{} bytes: {}",
            reason.len(),
            &reason[..reason.floor_char_boundary(200)]
        );
        std::fs::remove_dir_all(config.root()).ok();
    }

    /// Its stderr has all that the body printed, and the cause of a crash is at the end of that.
    /// The second body prints more than the pipe takes, which is full in the middle of a character.
    #[test]
    fn a_crash_is_explained_by_the_last_that_the_attempt_printed() {
        let printing = |tag: &str, prints: &str| {
            let config = scratch(tag);
            let body = format!(
                "import {{ manual, workflow }} from \"@adi/workflows\";\n\
                 export const on = manual();\n\
                 export default workflow(async () => {{\n\
                 \x20 console.log({prints});\n\
                 \x20 console.log(\"the real cause\");\n\
                 \x20 process.kill(process.pid, \"SIGKILL\");\n\
                 }});\n"
            );
            let (attempt, run) = started(&config, &body, &json!({}));
            for _ in 0..MAX_CRASH_STREAK {
                attempt.run(&run).expect("no store failed");
            }
            let root = attempt.tasks.get(run.root_task.as_deref().unwrap());
            std::fs::remove_dir_all(config.root()).ok();
            root.unwrap().task.give_up_reason.expect("given up")
        };

        let reason = printing("long-crash", "\"x\".repeat(10_000)");
        assert!(
            reason.starts_with("bun attempt crashed 3 times: (10 KB in all) …xxx")
                && reason.ends_with("xxx\nthe real cause")
                && reason.len() < 5_000,
            "{} bytes: {}…",
            reason.len(),
            &reason[..reason.floor_char_boundary(200)]
        );
        let reason = printing("cut-crash", "\"€\".repeat(30_000)");
        assert!(
            reason.contains(" KB in all) …€€€"),
            "{}…",
            &reason[..reason.floor_char_boundary(200)]
        );
    }

    /// The other way the relay loop ends without a reply: a request the host cannot read, here
    /// because a time that is none goes out as `null`. The harness waits for an answer the host,
    /// having already failed the attempt, will never send. This body also swallows a failed reply
    /// and idles past the bound, so closing its stdin would not end it in time either — only
    /// killing it does.
    #[test]
    fn a_request_that_does_not_parse_fails_the_attempt_instead_of_hanging_it() {
        let outcome = outcome_of_one_attempt(
            "unreadable-request",
            "import { manual, workflow } from \"@adi/workflows\";\n\
             export const on = manual();\n\
             export default workflow(async (ctx, input) => {\n\
             \x20 await ctx.sleep({ key: \"nap\", until: \"soon\" }).catch(() => {});\n\
             \x20 await Bun.sleep(60_000);\n\
             \x20 return {};\n\
             });\n",
        );
        match outcome {
            Outcome::Failed(reason) => assert!(
                reason.contains("couldn't parse a line from the run harness")
                    && reason.contains("(line: {\"type\":\"sleep\",\"key\":\"nap\""),
                "unexpected reason: {reason}"
            ),
            other => panic!("expected Failed quoting the request, got {other:?}"),
        }
    }

    /// A body that prints in every way it has of its own, as it loads and around its steps, and
    /// then goes on with `end`. One line looks just like the message that ends an attempt, and one
    /// is left open when the next request is due.
    fn chatty(end: &str) -> String {
        format!(
            "import {{ manual, workflow }} from \"@adi/workflows\";\n\
             import {{ stdout }} from \"node:process\";\n\
             console.log(\"loading\");\n\
             export const on = manual();\n\
             export default workflow(async (ctx, input) => {{\n\
             \x20 console.info(\"in the body\");\n\
             \x20 const a = await ctx.step({{ key: \"a\", fn: () => {{ console.debug(\"in a step\"); return 1; }} }});\n\
             \x20 console.log(JSON.stringify({{ type: \"result\", value: \"printed\" }}));\n\
             \x20 console.write(\"console.write\\n\");\n\
             \x20 await Bun.write(Bun.stdout, \"Bun.stdout\\n\");\n\
             \x20 stdout.write(\"node:process\\n\");\n\
             \x20 process.stdout.write(\"left open\");\n\
             \x20 const b = await ctx.step({{ key: \"b\", fn: () => 2 }});\n\
             \x20 {end}\n\
             }});\n"
        )
    }

    #[test]
    fn a_workflow_may_print_what_it_likes() {
        // More than a pipe holds, and nobody reads it while the attempt runs.
        let end = "console.log(\"x\".repeat(100_000)); return { a, b };";
        assert_eq!(
            outcome_of_one_attempt("prints", &chatty(end)),
            Outcome::Completed(json!({"a": 1, "b": 2}))
        );
        // An attempt without a last message is a crash, and that is reported with its stderr.
        assert_eq!(
            outcome_of_one_attempt("prints-and-dies", &chatty("process.exit(1);")),
            Outcome::Crashed(
                "loading\n\
                 in the body\n\
                 in a step\n\
                 {\"type\":\"result\",\"value\":\"printed\"}\n\
                 console.write\n\
                 Bun.stdout\n\
                 node:process\n\
                 left open"
                    .to_string()
            )
        );
    }

    /// The harness has no say over a program that inherits its stdout, which is what Bun's shell
    /// gives one by default, nor over a write to the descriptor itself.
    #[test]
    fn output_the_harness_cannot_keep_off_its_stdout_is_not_taken_for_a_request() {
        let outcome = outcome_of_one_attempt(
            "inherited-stdout",
            "import { $ } from \"bun\";\n\
             import { manual, workflow } from \"@adi/workflows\";\n\
             import { writeSync } from \"node:fs\";\n\
             export const on = manual();\n\
             export default workflow(async (ctx, input) => {\n\
             \x20 const a = await ctx.step({ key: \"a\", fn: async () => { await $`echo pushed`; return 1; } });\n\
             \x20 // Latin-1: no text to a reader that expects UTF-8.\n\
             \x20 writeSync(1, new Uint8Array([0xe9, 0x74, 0xe9, 0x0a]));\n\
             \x20 writeSync(1, \"a line left open\");\n\
             \x20 const b = await ctx.step({ key: \"b\", fn: () => 2 });\n\
             \x20 return { a, b };\n\
             });\n",
        );
        assert_eq!(outcome, Outcome::Completed(json!({"a": 1, "b": 2})));
    }

    /// `claude --output-format stream-json` ends with a line like the first, the third is how the
    /// API behind it says that it is overloaded, and the last three are what a harness sends.
    #[test]
    fn json_that_a_program_prints_is_not_taken_for_a_request() {
        let lines = json!([
            r#"{"type":"result","subtype":"success","is_error":false,"result":"the report"}"#,
            r#"{"type":"text","text":"hi"}"#,
            r#"{"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}"#,
            r#"{"type":"step_save","key":"a","value":"printed"}"#,
            r#"{"type":"result","value":"printed"}"#,
            r#"{"type":"suspend"}"#,
        ]);
        let outcome = outcome_of_one_attempt(
            "printed-json",
            &format!(
                "import {{ $ }} from \"bun\";\n\
                 import {{ manual, workflow }} from \"@adi/workflows\";\n\
                 const print = async () => {{ await $`printf '%s\\n' ${{{lines}}}`; }};\n\
                 // Not while the file is described, since all of stdout is the answer then.\n\
                 if (Bun.main.endsWith(\"run.ts\")) await print();\n\
                 export const on = manual();\n\
                 export default workflow(async (ctx, input) => {{\n\
                 \x20 await print();\n\
                 \x20 const report = await ctx.step({{ key: \"a\", fn: async () => {{ await print(); return \"the report\"; }} }});\n\
                 \x20 return {{ report }};\n\
                 }});\n"
            ),
        );
        assert_eq!(outcome, Outcome::Completed(json!({"report": "the report"})));
    }

    /// A body that takes whatever `checkpoint` throws for a failure, and has something to do then
    /// and something to do in any case.
    fn guarded(checkpoint: &str, marker: &std::path::Path) -> String {
        format!(
            "import {{ writeFileSync }} from \"node:fs\";\n\
             import {{ manual, workflow }} from \"@adi/workflows\";\n\
             export const on = manual();\n\
             export default workflow(async (ctx, input) => {{\n\
             \x20 try {{\n\
             \x20   return {{ answer: await {checkpoint} }};\n\
             \x20 }} catch (err) {{\n\
             \x20   return {{ instead: await ctx.step({{ key: \"instead\", fn: () => String(err) }}) }};\n\
             \x20 }} finally {{\n\
             \x20   writeFileSync({marker:?}, \"\");\n\
             \x20 }}\n\
             }});\n"
        )
    }

    #[test]
    fn a_checkpoint_that_has_to_wait_is_nothing_a_workflow_can_catch() {
        for (tag, checkpoint) in [
            (
                "caught-task",
                "ctx.task({ key: \"wait\", title: \"review\", person: \"igor\" })",
            ),
            (
                "caught-event",
                "ctx.waitFor({ key: \"wait\", event: \"never.sent\" })",
            ),
            (
                "caught-sleep",
                "ctx.sleep({ key: \"wait\", until: \"2999-01-01\" })",
            ),
        ] {
            let config = scratch(tag);
            let engine = Engine::with_config(config.clone());
            engine.bootstrap().expect("bootstrap");
            let marker = config.root().join("finally-ran");
            write_workflow(&config, "wf.ts", &guarded(checkpoint, &marker));
            let started = engine
                .start_manual("wf", &json!({}), "req-1")
                .expect("start");

            assert_eq!(engine.run_tick()[0].outcome, Outcome::Suspended, "{tag}");
            assert_eq!(
                engine.runs().list_steps(&started.run_key).unwrap(),
                [],
                "{tag}"
            );
            assert!(!marker.exists(), "{tag}: `finally` ran");
            std::fs::remove_dir_all(config.root()).ok();
        }
    }

    /// What a workflow does catch: somebody gave up on the task.
    #[test]
    fn a_workflow_takes_its_other_branch_once_a_task_is_given_up_on() {
        let config = scratch("caught-give-up");
        let engine = Engine::with_config(config.clone());
        engine.bootstrap().expect("bootstrap");
        let marker = config.root().join("finally-ran");
        write_workflow(
            &config,
            "wf.ts",
            &guarded(
                "ctx.task({ key: \"wait\", title: \"review\", person: \"igor\" })",
                &marker,
            ),
        );
        let started = engine
            .start_manual("wf", &json!({}), "req-1")
            .expect("start");
        assert_eq!(engine.run_tick()[0].outcome, Outcome::Suspended);
        let tasks = Tasks::with_config(config.clone());
        let task = tasks.find_step(&started.run_key, "wait").unwrap().unwrap();
        assert_eq!(task.task.status, TaskStatus::Open);
        assert_eq!(task.task.give_up_reason, None, "nobody has answered yet");

        tasks.give_up(&task.task.id, "no time").expect("give up");
        assert_eq!(
            engine.run_tick()[0].outcome,
            Outcome::Completed(json!({"instead": "TaskGaveUp: task given up on: no time"}))
        );
        assert!(marker.exists(), "`finally` runs when the body ends");
        std::fs::remove_dir_all(config.root()).ok();
    }

    /// The client and the harness are two files, and an older build that starts on the same store
    /// puts its own back one after the other. This makes `file` what such a build puts there.
    fn put_back_older(config: &Config, file: &str, newer: &str, older: &str) {
        let path = config.root().join(file);
        let seeded = std::fs::read_to_string(&path).expect("a seeded file");
        assert!(seeded.contains(newer), "{file} has no {newer:?}");
        std::fs::write(&path, seeded.replace(newer, older)).expect("an older file");
    }

    /// An older client cannot claim stdout, or puts no mark on what it writes there, and an older
    /// harness does not ask it to. The host then has to tell a request by its looks.
    #[test]
    fn a_run_completes_whichever_of_client_and_harness_is_older() {
        for (tag, file, newer, older) in [
            (
                "client-without-claim",
                "node_modules/@adi/workflows/index.ts",
                "export function claimStdout",
                "function claimStdout",
            ),
            (
                "client-without-marks",
                "node_modules/@adi/workflows/index.ts",
                "claimStdout(marked = false)",
                "claimStdout(_: unknown, marked = false)",
            ),
            (
                "harness-without-marks",
                "workflows-engine/run.ts",
                "process.env.ADI_MARK_REQUESTS === \"1\"",
                "",
            ),
        ] {
            let config = scratch(tag);
            let engine = Engine::with_config(config.clone());
            engine.bootstrap().expect("bootstrap");
            put_back_older(&config, file, newer, older);
            write_workflow(
                &config,
                "wf.ts",
                "import { $ } from \"bun\";\n\
                 import { manual, workflow } from \"@adi/workflows\";\n\
                 export const on = manual();\n\
                 export default workflow(async (ctx, input) => {\n\
                 \x20 const a = await ctx.step({ key: \"a\", fn: async () => { await $`echo pushed`; return 1; } });\n\
                 \x20 return { a };\n\
                 });\n",
            );
            engine
                .start_manual("wf", &json!({}), "req-1")
                .expect("start");
            assert_eq!(
                engine.run_tick()[0].outcome,
                Outcome::Completed(json!({"a": 1})),
                "{tag}"
            );
            std::fs::remove_dir_all(config.root()).ok();
        }
    }

    /// An older build may still be running when a newer one seeds the harness. It does not ask for
    /// marks, and it may fail a run for any line that is not a request and nothing else.
    #[test]
    fn a_host_that_does_not_ask_for_marks_gets_none() {
        let config = scratch("older-host");
        crate::describe::bootstrap(&config).expect("bootstrap");
        write_workflow(
            &config,
            "wf.ts",
            "import { manual, workflow } from \"@adi/workflows\";\n\
             export const on = manual();\n\
             export default workflow(async () => 1);\n",
        );
        let output = Command::new("bun")
            .arg("run")
            .arg(crate::describe::run_script_path(&config))
            .arg(config.module("workflows").dir().join("wf.ts"))
            .env("PATH", adi_config::augmented_path())
            .env("ADI_RUN_ID", "wf@1")
            .env_remove("ADI_MARK_REQUESTS")
            .output()
            .expect("bun");
        assert_eq!(
            String::from_utf8_lossy(&output.stdout),
            "{\"type\":\"result\",\"value\":1}\n"
        );
        std::fs::remove_dir_all(config.root()).ok();
    }

    /// With an older build on either side, a wait is thrown through the workflow for the harness to
    /// catch. It has to end the attempt there as well, and not the run.
    #[test]
    fn a_checkpoint_waits_whichever_of_client_and_harness_is_older() {
        for (tag, file, newer) in [
            (
                "waiting-older-harness",
                "workflows-engine/run.ts",
                ", suspend: () => done({ type: \"suspend\" })",
            ),
            (
                "waiting-older-client",
                "node_modules/@adi/workflows/index.ts",
                "opts.suspend ?? ",
            ),
        ] {
            let config = scratch(tag);
            let engine = Engine::with_config(config.clone());
            engine.bootstrap().expect("bootstrap");
            put_back_older(&config, file, newer, "");
            write_workflow(
                &config,
                "wf.ts",
                "import { manual, workflow } from \"@adi/workflows\";\n\
                 export const on = manual();\n\
                 export default workflow((ctx) =>\n\
                 \x20 ctx.task({ key: \"wait\", title: \"review\", person: \"igor\" }));\n",
            );
            engine
                .start_manual("wf", &json!({}), "req-1")
                .expect("start");
            assert_eq!(engine.run_tick()[0].outcome, Outcome::Suspended, "{tag}");
            std::fs::remove_dir_all(config.root()).ok();
        }
    }

    /// The describe harness gives its answer on stdout as well.
    #[test]
    fn a_file_that_prints_as_it_loads_can_be_described() {
        let config = scratch("describe-prints");
        crate::describe::bootstrap(&config).expect("bootstrap");
        write_workflow(
            &config,
            "loud.ts",
            "import { manual } from \"@adi/workflows\";\n\
             console.log(\"loading\");\n\
             export const on = manual();\n",
        );
        let file = config.module("workflows").dir().join("loud.ts");
        let shape = crate::describe::describe(&config, &file).expect("describe");
        assert_eq!(shape.on, [crate::describe::TriggerDef::Manual]);
        std::fs::remove_dir_all(config.root()).ok();
    }

    /// The reply cannot be written once the harness has closed its stdin, yet the harness lives on
    /// and holds stderr open: reading that to its end has to wait for the kill. Bun closes the
    /// descriptor itself in no other way than through `close(2)`.
    #[test]
    fn a_harness_that_stops_listening_ends_the_attempt_at_once_with_its_stderr() {
        let outcome = outcome_of_one_attempt(
            "deaf-harness",
            "import { manual, workflow } from \"@adi/workflows\";\n\
             import { dlopen } from \"bun:ffi\";\n\
             export const on = manual();\n\
             export default workflow(async (ctx, input) => {\n\
             \x20 const libc = process.platform === \"darwin\" ? \"libSystem.B.dylib\" : \"libc.so.6\";\n\
             \x20 console.error(\"last words\");\n\
             \x20 dlopen(libc, { close: { args: [\"i32\"], returns: \"i32\" } }).symbols.close(0);\n\
             \x20 await ctx.step({ key: \"a\", fn: () => 1 });\n\
             \x20 return {};\n\
             });\n",
        );
        assert_eq!(outcome, Outcome::Crashed("last words".to_string()));
    }

    /// The store is gone when the step's value has to be saved, and back for the next attempt: what
    /// a lock held too long or a full disk looks like from here. The body breaks it itself, since
    /// only that is sure to fall between the two requests of one step.
    #[test]
    fn a_store_error_under_a_step_leaves_the_run_open_to_finish_later() {
        let config = scratch("store-outage");
        let engine = Engine::with_config(config.clone());
        engine.bootstrap().expect("bootstrap");
        write_workflow(
            &config,
            "outage.ts",
            "import { manual, workflow } from \"@adi/workflows\";\n\
             import { existsSync, renameSync, writeFileSync } from \"node:fs\";\n\
             import { resolve } from \"node:path\";\n\
             export const on = manual();\n\
             export default workflow(async (ctx, input) => {\n\
             \x20 const store = resolve(ctx.dir, \"../..\");\n\
             \x20 const a = await ctx.step({ key: \"a\", fn: () => {\n\
             \x20   if (!existsSync(`${store}.broken-once`)) {\n\
             \x20     writeFileSync(`${store}.broken-once`, \"\");\n\
             \x20     renameSync(store, `${store}.aside`);\n\
             \x20     writeFileSync(store, \"\");\n\
             \x20   }\n\
             \x20   return 1;\n\
             \x20 } });\n\
             \x20 return { a };\n\
             });\n",
        );
        let started = engine
            .start_manual("outage", &json!({}), "req-1")
            .expect("start");
        let root = engine
            .runs()
            .get_run(&started.run_key)
            .expect("read")
            .expect("exists")
            .root_task
            .expect("root task");
        let tasks = Tasks::with_config(config.clone());
        // What an earlier crash leaves behind. By itself it has the run due on every sweep.
        engine
            .runs()
            .set_next_attempt_at(&started.run_key, 1)
            .expect("an elapsed backoff");

        let first = engine.run_tick();
        assert_eq!(first.len(), 1);
        assert_eq!(
            tasks.get(&root).expect("root").task.give_up_reason,
            None,
            "a store error is nothing the workflow did; the attempt was {:?}",
            first[0].outcome
        );
        assert_eq!(first[0].outcome, Outcome::Suspended);

        let store_dir = engine.runs().dir();
        std::fs::remove_file(&store_dir).expect("the file in the store's place");
        std::fs::rename(store_dir.with_extension("aside"), &store_dir).expect("the store itself");
        assert!(
            engine.run_tick().is_empty(),
            "the run is held for a while, not attempted on every sweep"
        );

        // What a restart finds, and what this engine would find once the hold is over.
        let second = Engine::with_config(config.clone()).run_tick();
        assert_eq!(second.len(), 1);
        assert_eq!(second[0].outcome, Outcome::Completed(json!({"a": 1})));
        std::fs::remove_dir_all(config.root()).ok();
    }

    /// A `ctx.run` whose child was never poured is the workflow's mistake only when nothing goes by
    /// that name. The body takes the place where versions are pinned, so that a pour of the file
    /// that does exist cannot finish.
    #[test]
    fn a_child_run_that_could_not_be_poured_ends_the_run_only_if_there_is_no_such_workflow() {
        for (tag, child, ends_the_run) in [
            ("child-unpoured", "kid", false),
            ("child-missing", "ghost", true),
        ] {
            let config = scratch(tag);
            let engine = Engine::with_config(config.clone());
            engine.bootstrap().expect("bootstrap");
            write_workflow(&config, "kid.ts", "export const on = [];\n");
            write_workflow(
                &config,
                "parent.ts",
                &format!(
                    "import {{ manual, workflow }} from \"@adi/workflows\";\n\
                     import {{ renameSync, writeFileSync }} from \"node:fs\";\n\
                     import {{ resolve }} from \"node:path\";\n\
                     export const on = manual();\n\
                     export default workflow(async (ctx, input) => {{\n\
                     \x20 const versions = resolve(ctx.dir, \"../../../workflows-versions\");\n\
                     \x20 renameSync(versions, `${{versions}}.aside`);\n\
                     \x20 writeFileSync(versions, \"\");\n\
                     \x20 return await ctx.run({{ key: \"child\", workflow: \"{child}\" }});\n\
                     }});\n"
                ),
            );
            let started = engine
                .start_manual("parent", &json!({}), "req-1")
                .expect("start");

            let ran = engine.run_tick();
            assert_eq!(ran.len(), 1, "{tag}");
            let run = engine.runs().get_run(&started.run_key).unwrap().unwrap();
            assert_eq!(
                run.finished_at.is_some(),
                ends_the_run,
                "{tag}: {:?}",
                ran[0].outcome
            );
            match &ran[0].outcome {
                Outcome::Suspended if !ends_the_run => {}
                Outcome::Failed(reason) if ends_the_run => assert!(
                    reason.contains("\"ghost\" — does it exist?"),
                    "{tag}: unexpected reason: {reason}"
                ),
                other => panic!("{tag}: unexpected outcome {other:?}"),
            }
            std::fs::remove_dir_all(config.root()).ok();
        }
    }

    /// A run and what answers its checkpoints, for a test that asks them itself.
    fn attempt_with_no_harness(config: &Config) -> (Attempt, RunRow) {
        let store = WorkflowStore::with_config(config.clone());
        let run = store
            .create_run("r@1", "r", "/r.ts", "h", &json!({}), &json!({}), None)
            .expect("create run");
        let tasks = Tasks::with_config(config.clone());
        let events = Events::with_config(config.clone());
        (Attempt::new(config.clone(), store, tasks, events), run)
    }

    /// The task store and the event log can fail under an attempt just as the journal can. What
    /// must still end the run is a request that they turn down.
    #[test]
    fn a_checkpoint_is_refused_only_for_what_it_asks() {
        let task = json!({"type": "task", "key": "k", "title": "review", "person": "igor"});
        let mut unusable_schema = task.clone();
        unusable_schema["outputSchema"] = json!({"type": 5});
        let wait = json!({"type": "waitFor", "key": "k", "event": "a.b"});
        for (tag, broken_store, request) in [
            ("no-tasks", Some("tasks"), task),
            ("no-events", Some("events"), wait),
            ("bad-schema", None, unusable_schema),
        ] {
            let config = scratch(tag);
            let (attempt, run) = attempt_with_no_harness(&config);
            if let Some(module) = broken_store {
                std::fs::write(config.module(module).dir(), "").expect("a file in its place");
            }
            let request = serde_json::from_value(request).expect("a request");
            match attempt.dispatch(&run, &request) {
                Err(NoReply::Store(_)) if broken_store.is_some() => {}
                Err(NoReply::Refused(_)) if broken_store.is_none() => {}
                other => panic!("{tag}: unexpected answer {other:?}"),
            }
            std::fs::remove_dir_all(config.root()).ok();
        }
    }

    /// Closing a timed-out task and journaling the timeout are writes to two stores, so the second
    /// can fail alone. The checkpoint is then asked again with the task already given up on, by the
    /// engine itself, and the workflow must still hear that it timed out.
    #[test]
    fn a_timeout_whose_journal_entry_was_lost_is_still_a_timeout_when_asked_again() {
        let config = scratch("timeout-again");
        let (attempt, run) = attempt_with_no_harness(&config);
        let ask = || {
            let request = serde_json::from_value(json!({
                "type": "task", "key": "gate", "title": "review", "person": "igor", "timeoutMs": 0,
            }))
            .expect("a task request");
            attempt.dispatch(&run, &request).expect("a reply")
        };

        assert_eq!(ask(), json!({"state": "timed_out"}));
        attempt
            .store
            .truncate_steps(&run.run_key, 0)
            .expect("lose the entry");
        assert_eq!(ask(), json!({"state": "timed_out"}));
        std::fs::remove_dir_all(config.root()).ok();
    }

    /// A run that has begun to wait, for up to an hour, until "mine" is done.
    fn run_waiting_for_mine(config: &Config) -> (Engine, String) {
        let engine = Engine::with_config(config.clone());
        engine.bootstrap().expect("bootstrap");
        write_workflow(
            config,
            "waiter.ts",
            "import { manual, workflow } from \"@adi/workflows\";\n\
             export const on = manual();\n\
             export default workflow(async (ctx, input) => {\n\
             \x20 return await ctx.waitFor({ key: \"w\", event: \"test.done\", where: { id: \"mine\" }, timeout: 3_600_000 });\n\
             });\n",
        );
        let started = engine
            .start_manual("waiter", &json!({}), "req-1")
            .expect("start");
        assert_eq!(engine.run_tick()[0].outcome, Outcome::Suspended);
        (engine, started.run_key)
    }

    /// One event more than a wait reads at a time, and none of them the one it is waiting for.
    fn finish_others(events: &Events) {
        for _ in 0..=WAIT_BATCH {
            events.emit("test.done", r#"{"id":"other"}"#).expect("emit");
        }
    }

    fn finish_mine(events: &Events) {
        events.emit("test.done", r#"{"id":"mine"}"#).expect("emit");
    }

    #[test]
    fn a_wait_finds_its_event_behind_a_thousand_others() {
        let config = scratch("wait-behind");
        let (engine, _) = run_waiting_for_mine(&config);
        let events = Events::with_config(config.clone());

        finish_others(&events);
        finish_mine(&events);
        assert_eq!(
            engine.run_tick()[0].outcome,
            Outcome::Completed(json!({"id": "mine"}))
        );
        std::fs::remove_dir_all(config.root()).ok();
    }

    /// What it has looked at is not read again. The time it may take still counts from when it
    /// began, and a marker that the attempt itself moved must not have the run attempted again.
    #[test]
    fn a_wait_that_found_nothing_goes_on_from_where_it_stopped() {
        let config = scratch("wait-goes-on");
        let (engine, run_key) = run_waiting_for_mine(&config);
        let events = Events::with_config(config.clone());
        let marker = || {
            let state = engine.runs().get_pending(&run_key, "w").expect("read");
            state.expect("a marker")
        };
        let mut expected = marker();

        finish_others(&events);
        assert_eq!(engine.run_tick()[0].outcome, Outcome::Suspended);
        expected["since_seq"] = json!(events.head().expect("head"));
        assert_eq!(marker(), expected);
        assert!(engine.run_tick().is_empty(), "nothing has happened since");

        finish_mine(&events);
        assert_eq!(
            engine.run_tick()[0].outcome,
            Outcome::Completed(json!({"id": "mine"}))
        );
        std::fs::remove_dir_all(config.root()).ok();
    }

    /// The same wait, asked for by the test itself.
    fn wait_for_mine(attempt: &Attempt, run: &RunRow) -> Value {
        let request = serde_json::from_value(json!({
            "type": "waitFor", "key": "w", "event": "test.done", "where": {"id": "mine"}, "timeoutMs": 3_600_000,
        }))
        .expect("a request");
        attempt.dispatch(run, &request).expect("a reply")
    }

    /// What an attempt finds that comes only after the deadline, say because the app was down.
    #[test]
    fn a_wait_whose_time_is_up_has_not_timed_out_if_its_event_is_there() {
        let config = scratch("wait-late");
        let (attempt, run) = attempt_with_no_harness(&config);
        let marker = json!({"since_seq": 0, "started_at_ms": 0, "timeout_ms": 3_600_000});
        attempt
            .store
            .put_pending(&run.run_key, "w", &marker)
            .expect("a wait that began long ago");

        finish_others(&attempt.events);
        finish_mine(&attempt.events);
        assert_eq!(
            wait_for_mine(&attempt, &run),
            json!({"state": "ok", "value": {"id": "mine"}})
        );
        std::fs::remove_dir_all(config.root()).ok();
    }

    fn keep_markers_where_they_are(store: &WorkflowStore) {
        rusqlite::Connection::open(store.dir().join("workflows.db"))
            .and_then(|db| {
                db.execute_batch(
                    "CREATE TRIGGER stuck BEFORE UPDATE ON step_pending \
                     BEGIN SELECT RAISE(FAIL, 'stuck'); END;",
                )
            })
            .expect("a marker that cannot be moved");
    }

    /// The first marker has to be saved, and any later one is a saving. An attempt that ended over
    /// one of those would keep the run from being looked at for up to ten minutes.
    #[test]
    fn a_wait_whose_marker_cannot_be_moved_still_finds_its_event() {
        let config = scratch("wait-stays");
        let (attempt, run) = attempt_with_no_harness(&config);
        assert_eq!(wait_for_mine(&attempt, &run), json!({"state": "pending"}));
        keep_markers_where_they_are(&attempt.store);

        finish_others(&attempt.events);
        assert_eq!(wait_for_mine(&attempt, &run), json!({"state": "pending"}));
        finish_mine(&attempt.events);
        assert_eq!(
            wait_for_mine(&attempt, &run),
            json!({"state": "ok", "value": {"id": "mine"}})
        );
        std::fs::remove_dir_all(config.root()).ok();
    }

    /// The sweeps over one run, with the test in the place of its harness.
    struct Sweeps {
        readiness: Readiness,
        attempt: Attempt,
        run: RunRow,
    }

    impl Sweeps {
        fn over_a_new_run(config: &Config) -> Self {
            let (attempt, run) = attempt_with_no_harness(config);
            Self {
                readiness: Readiness::new(),
                attempt,
                run,
            }
        }

        fn is_due(&self) -> bool {
            let Self {
                readiness,
                attempt,
                run,
            } = self;
            let runs = std::slice::from_ref(run);
            let due = readiness.due(&attempt.tasks, &attempt.store, &attempt.events, runs);
            !due.is_empty()
        }

        /// An attempt that gets as far as `checkpoint`, and the state that is the answer to it.
        /// `meanwhile` happens between that answer and the end of the attempt.
        fn attempt(&self, checkpoint: &Value, meanwhile: impl FnOnce(&Attempt)) -> Value {
            let Self {
                readiness,
                attempt,
                run,
            } = self;
            let request = serde_json::from_value(checkpoint.clone()).expect("a request");
            let reply = attempt.dispatch(run, &request).expect("a reply");
            meanwhile(attempt);
            readiness.record_attempt(&attempt.tasks, &attempt.store, &attempt.events, run, false);
            reply["state"].clone()
        }
    }

    /// Nobody waits for an attempt to be over before they finish the task that it has looked at.
    #[test]
    fn what_comes_after_an_attempt_has_looked_has_the_run_attempted_again() {
        let finish_task = |attempt: &Attempt| {
            let task = attempt.tasks.find_step("r@1", "k").expect("read");
            let id = task.expect("the step's task").task.id;
            attempt.tasks.complete(&id, None).expect("complete");
        };
        let finish_child = |attempt: &Attempt| {
            let child = attempt.store.get_run("kid@r@1/k").expect("read");
            attempt.finalize(&child.expect("a child run"), &Outcome::Completed(json!(1)));
        };
        let emit = |attempt: &Attempt| finish_mine(&attempt.events);
        for (tag, checkpoint, happens) in [
            (
                "late-task",
                json!({"type": "task", "key": "k", "title": "review", "person": "igor"}),
                &finish_task as &dyn Fn(&Attempt),
            ),
            (
                "late-child",
                json!({"type": "run", "key": "k", "workflow": "kid"}),
                &finish_child,
            ),
            (
                "late-event",
                json!({"type": "waitFor", "key": "k", "event": "test.done"}),
                &emit,
            ),
        ] {
            let config = scratch(tag);
            write_workflow(&config, "kid.ts", "export const on = [];\n");
            let sweeps = Sweeps::over_a_new_run(&config);

            assert!(sweeps.is_due(), "{tag}");
            assert_eq!(sweeps.attempt(&checkpoint, happens), "pending", "{tag}");
            assert!(sweeps.is_due(), "{tag}: no attempt has seen it");
            assert_eq!(sweeps.attempt(&checkpoint, |_| {}), "ok", "{tag}");
            assert!(!sweeps.is_due(), "{tag}: nothing has happened since");
            std::fs::remove_dir_all(config.root()).ok();
        }
    }

    /// Others may write to the log every second, and then one attempt too many is one a second.
    #[test]
    fn a_wait_is_not_attempted_again_for_events_it_has_passed_over() {
        let config = scratch("wait-passed-over");
        let sweeps = Sweeps::over_a_new_run(&config);
        let events = &sweeps.attempt.events;
        let wait = json!({"type": "waitFor", "key": "k", "event": "test.done"});
        let look = || assert_eq!(sweeps.attempt(&wait, |_| {}), "pending");
        let emit = || events.emit("test.other", "{}").expect("emit");
        assert!(sweeps.is_due());
        look();
        assert!(!sweeps.is_due(), "it has only just begun to wait");

        emit();
        assert!(sweeps.is_due());
        emit();
        look();
        assert!(!sweeps.is_due(), "it has seen the second one as well");

        keep_markers_where_they_are(&sweeps.attempt.store);
        emit();
        assert!(sweeps.is_due());
        look();
        assert!(!sweeps.is_due(), "it has, though its marker is behind");

        let head = events.head().expect("head");
        events.ack("reader", head).expect("ack");
        events.retain(Duration::ZERO).expect("drop what is read");
        assert_eq!(events.head().expect("head"), 0);
        assert!(!sweeps.is_due(), "there is nothing left to see");
        std::fs::remove_dir_all(config.root()).ok();
    }

    /// Giving up on the task looks the same whoever does it, so the run is due once more for that.
    #[test]
    fn a_timeout_has_the_run_attempted_once_more_and_not_on_every_sweep() {
        let config = scratch("timeout-settles");
        let sweeps = Sweeps::over_a_new_run(&config);
        let task = json!({"type": "task", "key": "k", "title": "review", "timeoutMs": 0});
        for due in [true, true, false] {
            assert_eq!(sweeps.is_due(), due);
            assert_eq!(sweeps.attempt(&task, |_| {}), "timed_out");
        }
        std::fs::remove_dir_all(config.root()).ok();
    }

    /// `attempt_once`'s own `ensure_run_dir` is private; the test needs the exact same path to
    /// check the side effect it wrote, so it's recomputed here rather than threading a new public
    /// accessor through the crate for one test.
    fn ensure_run_dir_for_test(config: &Config, run_key: &str) -> std::path::PathBuf {
        use sha2::{Digest, Sha256};
        WorkflowStore::with_config(config.clone())
            .dir()
            .join("attempts")
            .join(hex::encode(Sha256::digest(run_key.as_bytes())))
    }
}
