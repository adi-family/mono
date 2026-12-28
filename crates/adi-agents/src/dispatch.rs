//! Dispatch tick — the sweep that turns a ready, assigned task into a run.
//!
//! Beside [`goals::tick`](crate::goals) and [`awaits::tick`](crate::awaits): this crate holds the
//! store and the decision, and the app owns the clock (`adi-app/src/awaits.rs`'s once-a-second
//! worker). Nothing here polls, listens, or spawns on its own.
//!
//! # What gets dispatched
//!
//! A task is a candidate when [`adi_tasks::EffectiveStatus::Ready`] (open, no open child),
//! `assignee` names an agent — not a person; a name this build does not know as an agent is read
//! as a person's, and the dispatcher never guesses — and that agent has opted in
//! ([`AgentManifest::dispatch`](crate::AgentManifest::dispatch)). A task assigned to a person is
//! never touched here, at any point in its life.
//!
//! # Liveness, never trusting `adi.agents.run.finished`
//!
//! "Is this task currently being worked" (rule 7b) is derived fresh every tick from
//! [`Agents::runs`] — the same pass the panel's own listing takes, including the noticing that
//! writes an ending's outcome down the first time anybody looks — never from an event. A task is
//! **working**, and never redispatched, while its last dispatched run is `Running`/`Waiting`, or
//! its conversation still has an open goal: either one means something is going to move on its
//! own, and redispatching over the top of it would double-run the task.
//!
//! The goal is retired the moment the run itself is evaluated below (whatever that evaluation
//! decides), rather than left open until the nudge cap reaches it minutes later — its only job was
//! giving a run the chance to self-report while its conversation was still quiet, and a run with
//! no process left to answer never will. That is what lets a first *uncounted* ending retry
//! immediately. A run that is still genuinely `Waiting` (a pending await, queue, or question) is
//! never evaluated at all, which is what leaves the nudge cap, below, as its own separate path —
//! for exactly the case the goal cannot resolve the ordinary way: a run that keeps ending turns
//! without ever meeting or giving up on it.
//!
//! # The counter the spec asks for is not a count of runs
//!
//! Runs get pruned past [`MAX_SESSIONS`](crate::store::MAX_SESSIONS); the attempt budget cannot
//! be. [`DispatchRow`] is the counter row the dispatcher owns: `attempts` (toward a budget
//! of [`ATTEMPT_BUDGET`]) and `launch_failures` (a tighter [`LAUNCH_FAILURE_BUDGET`], since a
//! launch that cannot even start rarely fixes itself on a bare retry). A platform kill/restart —
//! nothing reported at all, because nothing survived to report it — and a bare `api_error` do
//! **not** count; see [`fold_outcome`]. They are not free, either: an engine that is logged out or
//! a provider that is down ends every run that way, so `uncounted_streak` holds how many came in a
//! row, with an [`UNCOUNTED_BUDGET`] of its own. Backoff is derived from these, never stored
//! ([`retry_gap_secs`]).
//!
//! All of it is counted against one agent. A task assigned to another starts on a fresh row, and
//! what the last one left open is wound up ([`hand_over`]).
//!
//! # Stuck
//!
//! A task is stuck when it gave up, hit any budget above, or — independently of all of that —
//! its conversation's goal has been nudged [`NUDGE_CAP`] times with nothing to show for it (a live
//! loop that is not going anywhere is still stuck, even though it is still "working" and must not
//! be redispatched out from under it). Stuck raises exactly one [`Ask`](crate::store::Ask) — retry
//! once, reassign, or archive — read back and acted on, never repeated while one is already
//! pending. The task waits for that answer however long it takes, so the conversation holding the
//! ask is not pruned until it comes, and an ask that is lost all the same is raised again. A
//! `Running` task whose log has gone silent for an hour gets its own, separate ask
//! ([`SILENCE_ALARM_SECS`]) and is never auto-relaunched.

use std::collections::{BTreeMap, HashMap};

use adi_config::now_unix;

use crate::launcher;
use crate::progress::capabilities;
use crate::store::{Answer, AnsweredBy, AskRequest, Choice, DispatchRow, Question, SetBy, now_ms};
use crate::{Agents, Error, Launch, LaunchOptions, RunInfo, RunLifecycle, StoredAgent};

/// Counted attempts a task may be launched before it is stuck.
const ATTEMPT_BUDGET: u32 = 3;

/// A tighter budget for `launch_failed` endings specifically — a launch the platform could not
/// even start (a missing binary, a bad spec) rarely starts working on the third try the way a
/// run that merely crashed sometimes does.
const LAUNCH_FAILURE_BUDGET: u32 = 2;

/// Uncounted endings in a row before the task is stuck after all. None of them is the task's
/// fault, but this many together mean the cause is not passing by itself, and relaunching into it
/// tells nobody. Wider than [`ATTEMPT_BUDGET`] because most such causes do pass: at the gaps
/// [`retry_gap_secs`] leaves, five of them take over twenty minutes.
const UNCOUNTED_BUDGET: u32 = 5;

/// Nudges with no change to the task before its own goal is read as stuck, independent of whether
/// the conversation is still technically "working".
const NUDGE_CAP: u64 = 12;

/// The shortest gap between two dispatches of the same task, counted attempt or not.
const DISPATCH_FLOOR_SECS: u64 = 30;

/// Backoff after the first counted failure.
const BACKOFF_FIRST_SECS: u64 = 2 * 60;

/// Backoff after the second (and every later) counted failure.
const BACKOFF_SECOND_SECS: u64 = 10 * 60;

/// How long a `Running` task's log may sit untouched before the silence alarm fires.
const SILENCE_ALARM_SECS: u64 = 60 * 60;

/// One task a tick actually launched — what the app logs, mirroring
/// [`goals::Nudged`](crate::goals::Nudged) and [`awaits::Woken`](crate::awaits::Woken). Everything
/// a tick decided *not* to do (waiting on backoff, waiting on the cap, already working) is not an
/// event; only a launch is.
#[derive(Debug, Clone)]
pub struct Dispatched {
    pub task_id: String,
    pub agent: String,
    pub run_id: String,
}

/// Sweep every ready task, dispatching the ones that are eligible and are not already being
/// worked. Called by the app on its own clock; a pass over a store with nothing ready costs one
/// task listing and no agent reads at all.
#[must_use]
pub fn tick(agents: &Agents) -> Vec<Dispatched> {
    let tasks = adi_tasks::Tasks::with_config(agents.config().clone());
    let now = now_unix();
    // One `Agents::runs` per agent per tick, however many of its tasks are being considered — the
    // same listing the panel already pays for, shared rather than repeated.
    let mut runs_cache: HashMap<String, Vec<RunInfo>> = HashMap::new();
    // The same sharing for the definition itself, and for the backend registry behind it. Read
    // per task instead, a store with a few hundred ready tasks spread over a handful of agents
    // re-parsed each agent's manifest — and every backend's, to hydrate its runtime — once per
    // task, every second: measured at 225 ms of CPU a tick on a live control panel.
    let mut assignees: HashMap<String, Option<StoredAgent>> = HashMap::new();
    let mut catalog = None;
    ready_tasks(&tasks)
        .into_iter()
        .filter_map(|task| {
            let assignee = task.assignee.as_deref()?;
            if !assignees.contains_key(assignee) {
                let agent = opted_in_agent(agents, assignee, &mut catalog);
                assignees.insert(assignee.to_string(), agent);
            }
            let agent = assignees.get(assignee)?.as_ref()?;
            process_one(agents, &tasks, &task, agent, &mut runs_cache, now)
        })
        .collect()
}

/// Every task whose effective status is `ready`, whatever project or workflow it belongs to.
fn ready_tasks(tasks: &adi_tasks::Tasks) -> Vec<adi_tasks::Task> {
    tasks
        .list(None, None, None, Some(adi_tasks::EffectiveStatus::Ready))
        .unwrap_or_default()
        .into_iter()
        .map(|view| view.task)
        .collect()
}

/// The agent a task's `assignee` names, if it is one this build may dispatch to at all: a known
/// agent (not a person), opted in, and on a backend that can be sent a task (never an interactive
/// pty — there is no run to track a message into). `catalog` is the tick's shared read of the
/// backend registry (see [`tick`]).
fn opted_in_agent(
    agents: &Agents,
    assignee: &str,
    catalog: &mut Option<BTreeMap<String, crate::llm::LlmBackendManifest>>,
) -> Option<StoredAgent> {
    let agent = agents
        .get_sharing_catalog(assignee, catalog)
        .ok()
        .flatten()?;
    if !agent.manifest.dispatch || !capabilities(agent.manifest.runtime()).answerable {
        return None;
    }
    Some(agent)
}

/// The whole per-task decision: evaluate what the last attempt did, decide whether this is stuck,
/// and either dispatch a fresh attempt or leave it exactly as it is. `None` whenever nothing was
/// launched — waiting is not an event.
fn process_one(
    agents: &Agents,
    tasks: &adi_tasks::Tasks,
    task: &adi_tasks::Task,
    agent: &StoredAgent,
    runs_cache: &mut HashMap<String, Vec<RunInfo>>,
    now: u64,
) -> Option<Dispatched> {
    let store = agents.sessions();
    let mut row = DispatchRow {
        task_id: task.id.clone(),
        agent: agent.name.clone(),
        ..DispatchRow::default()
    };
    let mut gave_up = task.give_up_reason.is_some();
    match store.dispatch_row(&task.id) {
        Ok(None) => {}
        Ok(Some(stored)) if stored.agent == agent.name => row = stored,
        Ok(Some(last)) => {
            if let Err(e) = hand_over(agents, tasks, &last, &row) {
                tracing::warn!(
                    task = %task.id, agent = %agent.name, error = %e,
                    "could not take the task over from the agent that had it"
                );
                return None;
            }
            // `task` was listed before the handover, which has taken this back.
            gave_up = false;
        }
        // Not a task nobody has tried: launching on that guess would skip every budget the row
        // holds, once a tick, for as long as the read keeps failing.
        Err(e) => {
            tracing::warn!(task = %task.id, error = %e, "could not read the task's dispatch row");
            return None;
        }
    }

    // The last attempt's own lifecycle, read once — `None` for a task never yet attempted, or one
    // whose run has aged out of the listing (pruned past `MAX_SESSIONS`) before this got to read
    // it; rare, and nothing is left to evaluate either way.
    let info = (!row.run_id.is_empty())
        .then(|| {
            runs_cache
                .entry(agent.name.clone())
                .or_insert_with(|| agents.runs(agent))
                .iter()
                .find(|r| r.run_id == row.run_id)
                .cloned()
        })
        .flatten();

    let goals = if row.run_id.is_empty() {
        Vec::new()
    } else {
        crate::goals::of_conversation(agents, &row.agent, &row.run_id)
    };
    let mut open_goal = goals.iter().any(crate::store::Goal::open);
    let nudge_capped = goals.iter().any(|g| g.open() && g.nudges >= NUDGE_CAP);

    // Evaluated as soon as the run itself is no longer live — independent of its goal. A goal left
    // open by a run that is otherwise genuinely finished is retired right here, rather than left
    // for the nudge cap to reach minutes later: its only job was giving the run a chance to
    // self-report while its conversation was still quiet, and a run with no process left to answer
    // it never will. Retiring it immediately is what lets a first *uncounted* ending (a platform
    // kill, an `api_error`) retry at once instead of waiting out several minutes of nudges into a
    // conversation nothing will ever answer; a genuinely still-cycling run (`Waiting`) never
    // reaches this at all, which is exactly what leaves the nudge cap as its own, separate path.
    if let Some(info) = &info
        && !matches!(info.state, RunLifecycle::Running | RunLifecycle::Waiting)
        && row.counted_run_id != row.run_id
    {
        fold_outcome(&mut row, info);
        row.counted_run_id.clone_from(&row.run_id);
        let _ = store.save_dispatch_row(&row);
        for goal in goals.iter().filter(|g| g.open()) {
            let _ = crate::goals::give_up(
                agents,
                &goal.id,
                "the run ended before meeting or giving up on it",
            );
        }
        open_goal = false;
    }

    // Gave up, nudged past the cap with nothing to show for it, or burned through its budget:
    // stuck, independent of whether the conversation still reads as "working" below — a live loop
    // going nowhere, or a budget already spent, is worth Igor's attention regardless.
    if gave_up
        || nudge_capped
        || row.attempts >= ATTEMPT_BUDGET
        || row.launch_failures >= LAUNCH_FAILURE_BUDGET
        || row.uncounted_streak >= UNCOUNTED_BUDGET
    {
        let reason = if gave_up {
            "the agent gave up"
        } else if nudge_capped {
            "its goal has been asked about more than a dozen times with nothing to show for it"
        } else if row.uncounted_streak >= UNCOUNTED_BUDGET {
            "its runs keep dying before they can finish — check that the agent's engine is logged \
             in, starts, and can reach its provider"
        } else {
            "it has failed as many times as it is allowed to"
        };
        handle_stuck(agents, tasks, task, &store, &mut row, reason);
        let _ = store.save_dispatch_row(&row);
        return None;
    }

    // Not stuck. A run still `Running`/`Waiting`, or one whose goal is still open (the nudge loop
    // may yet bring it back), is still being worked — redispatching over the top of it would run
    // the task twice.
    if let Some(info) = &info {
        let working =
            matches!(info.state, RunLifecycle::Running | RunLifecycle::Waiting) || open_goal;
        if working {
            if info.state == RunLifecycle::Running {
                silence_alarm(&store, &mut row, now);
                let _ = store.save_dispatch_row(&row);
            }
            return None;
        }
    }

    if now.saturating_sub(row.last_attempt_at) < retry_gap_secs(&row) {
        return None;
    }
    if agents.at_capacity_for(agent) {
        // At the cap: this task waits, and nothing about it — attempts, backoff, the last attempt
        // time — changes. The next tick tries again, exactly as if this one had never happened.
        return None;
    }

    dispatch(agents, &store, task, agent, &mut row, now)
}

/// Start a task on `fresh`, the row of the agent it is assigned to now, and wind up what the one
/// before it, by its row `last`, left open.
///
/// An assignee can be changed at any moment, on a stuck task above all. Nothing the last agent used
/// up, gave up on or was asked about is a reason to hold the next one back, and that agent may well
/// be deleted, with nobody left to answer for it. A run of its that is still going is not stopped.
///
/// # Errors
/// Whichever step failed. Every one of them can be taken again, and is, on the next tick.
fn hand_over(
    agents: &Agents,
    tasks: &adi_tasks::Tasks,
    last: &DispatchRow,
    fresh: &DispatchRow,
) -> std::result::Result<(), Box<dyn std::error::Error>> {
    let store = agents.sessions();
    retire_goals(agents, last, "the task went to another agent")?;
    if !last.stuck_ask_id.is_empty() {
        // In the store alone. `Agents::answer` would start the old agent on a turn about it.
        let answer = Answer {
            at: now_ms(),
            by: AnsweredBy::Human,
            replies: vec!["reassign".into()],
        };
        store.resolve_question(&last.agent, &last.run_id, Some(&last.stuck_ask_id), &answer)?;
    }
    take_back_give_up(tasks, &last.task_id)?;
    // Last, because it is the old row that brings a handover that failed back here.
    store.save_dispatch_row(fresh)?;
    Ok(())
}

/// Close the goal the row's run was launched with, and any other of its conversation that is past
/// the nudge cap, once somebody has decided how the task goes on.
///
/// The goal sweep has no limit of its own. The cap is the dispatch tick's, which looks only at the
/// run a ready task is on. Left open, a goal of a run that is not that one any more would be nudged
/// for good, and a goal of one that still is would have the task stuck again at once.
fn retire_goals(agents: &Agents, row: &DispatchRow, why: &str) -> crate::error::Result<()> {
    for goal in crate::goals::of_conversation(agents, &row.agent, &row.run_id) {
        if goal.open() && (goal.set_by == SetBy::Automation || goal.nudges >= NUDGE_CAP) {
            crate::goals::give_up(agents, &goal.id, why)?;
        }
    }
    Ok(())
}

/// Clear a give-up, when somebody has decided that the task is to be worked again.
fn take_back_give_up(tasks: &adi_tasks::Tasks, task_id: &str) -> adi_tasks::Result<()> {
    // Read again, because this tick's listing can be seconds old, and `reopen` would also bring
    // back a task that has been finished since.
    let task = tasks.get(task_id)?.task;
    if task.status == adi_tasks::TaskStatus::Open && task.give_up_reason.is_some() {
        tasks.reopen(task_id)?;
    }
    Ok(())
}

/// Give a task its whole budget back, and let go of the ask that was raised about it.
fn start_over(row: &mut DispatchRow) {
    row.attempts = 0;
    row.launch_failures = 0;
    row.uncounted_streak = 0;
    row.stuck_ask_id.clear();
}

/// Backoff after `attempts` counted failures: none yet is the floor alone, one is two minutes, two
/// or more is ten. Derived, never stored — see the module docs.
fn backoff_secs(attempts: u32) -> u64 {
    match attempts {
        0 => DISPATCH_FLOOR_SECS,
        1 => BACKOFF_FIRST_SECS,
        _ => BACKOFF_SECOND_SECS,
    }
}

/// How long after its last attempt this task may be tried again.
///
/// The first uncounted ending in a row costs nothing past the floor: a kill or a restart is over
/// by the time anybody notices it. A second one is a cause that is still there, and from then on
/// each widens the gap exactly as a counted failure would.
fn retry_gap_secs(row: &DispatchRow) -> u64 {
    backoff_secs(row.attempts.max(row.uncounted_streak.saturating_sub(1)))
}

/// Fold one finished run's outcome into the counters, by what its engine reported (or that it
/// reported nothing).
///
/// Nothing reported — [`RunInfo::outcome`] absent, holding nothing an engine said, or marked
/// `exited_without_result` (ADI-46) — is read as the platform having lost the run out from under it
/// (a kill, a restart, a crash) rather than the task's own doing. `api_error` is the provider's
/// load, not the task's fault, either. Both leave the budget alone and lengthen the uncounted
/// streak. Everything else, `launch_failed` and `launch_lost` (ADI-MONO-218) above all, counts, and
/// ends that streak.
///
/// A missing `terminal_reason` on its own is *not* a lost run: `harness:adi` and
/// `process:antigravity` finish an ordinary one without naming any, which is why this asks
/// [`is_reported`](crate::store::RunOutcome::is_reported) first.
fn fold_outcome(row: &mut DispatchRow, info: &RunInfo) {
    let reported = info.outcome.as_ref().filter(|o| o.is_reported());
    match reported.map(|o| o.terminal_reason.as_deref()) {
        None | Some(Some("api_error" | crate::EXITED_WITHOUT_RESULT)) => {
            row.uncounted_streak += 1;
            return;
        }
        // Neither reached an engine: `launch_failed` is the launcher saying why, `launch_lost`
        // a launcher that died before it could. Both are the platform failing to start the task,
        // or a later turn of it, rather than the task itself failing, so both are weighed against
        // the tighter budget.
        Some(Some(crate::LAUNCH_FAILED | crate::LAUNCH_LOST)) => row.launch_failures += 1,
        Some(_) => {}
    }
    row.attempts += 1;
    row.uncounted_streak = 0;
}

/// Point the row at the run of a new attempt. Both asks were about the one before it: a task can
/// stop being stuck with its ask still out, when a give-up is taken back on the task itself.
fn track(row: &mut DispatchRow, run_id: String, now: u64) {
    row.run_id = run_id;
    row.last_attempt_at = now;
    row.stuck_ask_id.clear();
    row.silence_ask_id.clear();
}

/// Launch a fresh attempt: `adi-mono tasks show <id>` as the pre-run, the task's own `cwd`, stamped
/// as automation, with a goal of finishing it.
fn dispatch(
    agents: &Agents,
    store: &crate::store::SessionStore,
    task: &adi_tasks::Task,
    agent: &StoredAgent,
    row: &mut DispatchRow,
    now: u64,
) -> Option<Dispatched> {
    let pre_run = [format!("adi-mono tasks show {}", task.id)];
    let message = format!("Work task {}: {}", task.id, task.title);
    let before = now_ms();
    let result = agents.launch(
        &agent.name,
        &message,
        &LaunchOptions {
            working_dir: task.cwd.as_deref(),
            pre_run: &pre_run,
            launched_by: Some(launcher::AUTOMATION),
            ..LaunchOptions::default()
        },
    );
    match result {
        Ok(Launch::Process { run_id, .. }) => {
            track(row, run_id.clone(), now);
            let _ = store.save_dispatch_row(row);
            let _ = crate::goals::create(
                agents,
                &agent.name,
                &run_id,
                &crate::goals::task_done_text(&task.id),
                SetBy::Automation,
            );
            Some(Dispatched {
                task_id: task.id.clone(),
                agent: agent.name.clone(),
                run_id,
            })
        }
        Ok(Launch::Pty { .. }) => {
            // `assigned_opted_in_agent` already filters on `capabilities(..).answerable`, which a
            // pty backend never is — reachable only if an agent is repointed mid-tick. Nothing to
            // track a task into; leave the row untouched and try again once it is fixed.
            tracing::warn!(
                task = %task.id, agent = %agent.name,
                "dispatch resolved to an interactive backend, which has no task to send — give \
                 this agent a headless backend or take it out of dispatch"
            );
            None
        }
        // The cap filled between this tick's own check and the launch itself — two dispatches (or
        // a human) racing the same boundary. The task waits for the next tick, exactly as if this
        // one had not been tried at all.
        Err(Error::TooManyRunning { .. }) => None,
        Err(e) => {
            tracing::warn!(task = %task.id, agent = %agent.name, error = %e, "dispatch could not launch");
            // The error does not say so, but by the time an engine fails to start, its run exists
            // and has recorded why. That run is the only one a task stuck on this can be asked
            // about in, and the next tick counts how it ended like any other ending.
            let left_behind = store
                .list(&agent.name)
                .into_iter()
                .find(|run| run.started_at >= before && run.message == message);
            if let Some(run) = left_behind {
                track(row, run.id, now);
            } else {
                // Nothing was created to carry this outcome through the ordinary evaluation path
                // above — there is no run at all — so it is counted here, synchronously, the same
                // way a `launch_failed` ending folds in once a session exists to report one.
                row.attempts += 1;
                row.launch_failures += 1;
                row.uncounted_streak = 0;
                row.last_attempt_at = now;
            }
            let _ = store.save_dispatch_row(row);
            None
        }
    }
}

/// One option in the stuck ask — a `Choice` whose label `act_on_stuck_answer` matches back.
fn choice(label: &str, description: &str) -> Choice {
    Choice {
        label: label.to_string(),
        description: description.to_string(),
    }
}

/// Raise the stuck ask if none is out yet, or read back and act on the one that is.
///
/// Idempotent by construction: a pending ask (this one or, for the `run_id` is empty case, none at
/// all) is left exactly as it is, an answered one is acted on and cleared, and nothing here is
/// asked twice for the same reason. An ask that is gone was never answered, so it is raised again.
/// If its conversation is gone too, the task starts over, and its next run can be asked through.
fn handle_stuck(
    agents: &Agents,
    tasks: &adi_tasks::Tasks,
    task: &adi_tasks::Task,
    store: &crate::store::SessionStore,
    row: &mut DispatchRow,
    reason: &str,
) {
    if row.run_id.is_empty() {
        // Every real attempt opens a conversation, even one that fails before the engine starts
        // (`send_or_note_failure` still appends to the session it just created) — there is none at
        // all when every launch was refused before a session ever existed (an unrunnable agent's
        // config), or when the one a give-up came from was deleted. Rare, and there is nowhere to
        // ask: say so in the log and leave the task to a human reading it, rather than inventing a
        // conversation from nothing.
        tracing::warn!(task = %task.id, %reason, "task is stuck with no run to ask through");
        return;
    }
    let found = store
        .question(&row.agent, &row.run_id, &row.stuck_ask_id)
        .and_then(|ask| Ok((ask, store.exists(&row.agent, &row.run_id)?)));
    match found {
        Ok((Some(ask), _)) => {
            if let Some(answer) = &ask.answer
                && let Err(e) = act_on_stuck_answer(agents, tasks, task, row, answer)
            {
                // The ask is still on the row, so the next tick reads the same answer.
                tracing::warn!(
                    task = %task.id, error = %e,
                    "could not act on the answer to the stuck ask"
                );
            }
            return;
        }
        Ok((None, true)) => row.stuck_ask_id.clear(),
        Ok((None, false)) => {
            tracing::info!(
                task = %task.id, run = %row.run_id,
                "a stuck task's run was deleted, and the ask about it with it — its budget starts over"
            );
            start_over(row);
            row.run_id.clear();
            return;
        }
        // Not a lost ask: forgetting one that is still out would lose the answer to it.
        Err(e) => {
            tracing::warn!(task = %task.id, error = %e, "could not look for the stuck ask");
            return;
        }
    }
    // A different ask is already pending on this conversation — the silence alarm, most likely.
    // Wait for it rather than erroring on a second `ask`.
    if store.pending_question(&row.agent, &row.run_id).is_some() {
        return;
    }
    let req = AskRequest {
        note: format!(
            "task {} is stuck: {reason}. Pick one — the dispatcher acts on whichever you choose.",
            task.id
        ),
        questions: vec![Question {
            header: "Stuck task".into(),
            question: format!("{} ({}) is stuck. What now?", task.id, task.title),
            options: vec![
                choice("retry once", "Clear the attempt count and try again."),
                choice(
                    "reassign",
                    "Take it off this agent so somebody else can pick it up.",
                ),
                choice("archive", "Drop the task; nobody will work it."),
            ],
            multi_select: false,
        }],
        ..AskRequest::default()
    };
    match store.ask(&row.agent, &row.run_id, &req) {
        Ok(ask) => row.stuck_ask_id = ask.id,
        Err(e) => tracing::warn!(task = %task.id, error = %e, "could not raise the stuck ask"),
    }
}

/// Act on Igor's answer to a stuck ask, by its label — anything else (free text typed instead of a
/// tap) is left stuck and logged rather than guessed at.
///
/// An answer that keeps the task alive has to lift everything the task can be stuck on, whichever
/// of it the ask was raised over. What is left standing has the next tick raise the same ask again.
///
/// # Errors
/// Whatever kept the answer from being carried out, with the row left as it was: a budget given
/// back all the same would launch the task again for the agent it was to be taken off.
fn act_on_stuck_answer(
    agents: &Agents,
    tasks: &adi_tasks::Tasks,
    task: &adi_tasks::Task,
    row: &mut DispatchRow,
    answer: &Answer,
) -> std::result::Result<(), Box<dyn std::error::Error>> {
    let reply = answer
        .replies
        .first()
        .map(|r| r.trim().to_ascii_lowercase())
        .unwrap_or_default();
    match reply.as_str() {
        "retry once" => {
            retire_goals(agents, row, "the task is being tried again")?;
            take_back_give_up(tasks, &task.id)?;
            start_over(row);
        }
        "reassign" => {
            retire_goals(agents, row, "the task was taken off this agent")?;
            tasks.update(
                &task.id,
                adi_tasks::TaskPatch {
                    assignee: Some(String::new()),
                    ..adi_tasks::TaskPatch::default()
                },
            )?;
            // Nobody's row, so that whoever is named next has the task handed over to them, this
            // same agent included. A give-up stays on the task until then: why it was given up is
            // worth reading for whoever does the naming.
            *row = DispatchRow {
                task_id: task.id.clone(),
                ..DispatchRow::default()
            };
        }
        "archive" => {
            retire_goals(agents, row, "the task was archived")?;
            tasks.archive(&task.id, false)?;
            row.stuck_ask_id.clear();
        }
        _ => tracing::warn!(
            task = %task.id, reply = %reply,
            "stuck ask answered with something other than its own options — left stuck until it \
             is answered with one of them"
        ),
    }
    Ok(())
}

/// One ask, ever, for a `Running` task whose log has gone silent — never a relaunch, and never a
/// second ask for the same run once the first is out (answered or not).
fn silence_alarm(store: &crate::store::SessionStore, row: &mut DispatchRow, now: u64) {
    if !row.silence_ask_id.is_empty() || store.pending_question(&row.agent, &row.run_id).is_some() {
        return;
    }
    // Until a follow-up's engine is up, the log on disk is still the previous turn's.
    if store
        .get(&row.agent, &row.run_id)
        .is_none_or(|record| record.launching || !Agents::session_is_alive(store, &record))
    {
        return;
    }
    let log = store.log_path(&row.agent, &row.run_id);
    let Some(last_write_ms) = crate::finished_at(&log) else {
        return;
    };
    if now.saturating_sub(last_write_ms / 1_000) < SILENCE_ALARM_SECS {
        return;
    }
    let req = AskRequest {
        note: "this run is still live, but nothing has reached its log in over an hour — it may \
               be hung. Never relaunched automatically; say what to do."
            .to_string(),
        questions: vec![Question {
            header: "Silent run".into(),
            question: "no output in over an hour, and it is still running. What now?".into(),
            options: vec![
                choice(
                    "let it keep going",
                    "Nothing changes; ask again if it is still silent later.",
                ),
                choice(
                    "stop it",
                    "End the run yourself from its conversation; the task stays ready either way.",
                ),
            ],
            multi_select: false,
        }],
        ..AskRequest::default()
    };
    if let Ok(ask) = store.ask(&row.agent, &row.run_id, &req) {
        row.silence_ask_id = ask.id;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::SetBy as StoreSetBy;
    use crate::{AgentManifest, Backend, SimBlock};
    use adi_config::Config;

    fn scratch(tag: &str) -> (Agents, adi_tasks::Tasks) {
        let root = std::env::temp_dir().join(format!(
            "adi-dispatch-tick-{tag}-{}-{:?}",
            std::process::id(),
            std::thread::current().id(),
        ));
        let _ = std::fs::remove_dir_all(&root);
        let config = Config::with_root(root);
        (
            Agents::with_config(config.clone()),
            adi_tasks::Tasks::with_config(config),
        )
    }

    /// `HarnessClaudeSdk` with no arguments is the one backend whose own `check()` passes with
    /// nothing configured at all (see `backends::detached`'s own test of exactly that) — so a
    /// launch gets as far as really spawning the engine, which is what the "did this attempt even
    /// open a session" tests below need. What it spawns is the stand-in `launch::run_path` puts
    /// ahead of any real one.
    fn worker(agents: &Agents, name: &str, dispatch: bool) {
        agents
            .save(
                name,
                AgentManifest::<serde_json::Value> {
                    backend: Some(Backend::HarnessClaudeSdk),
                    arguments: serde_json::json!({}),
                    dispatch,
                    ..AgentManifest::default()
                },
            )
            .expect("save");
    }

    fn cleanup(agents: &Agents) {
        let _ = std::fs::remove_dir_all(agents.config().root());
    }

    /// A task already assigned to `solver`, by id.
    fn assigned(tasks: &adi_tasks::Tasks) -> String {
        let task = tasks
            .create("ship it".into(), None, None, None, None, None)
            .expect("create")
            .task;
        assign(tasks, &task.id, "solver");
        task.id
    }

    fn assign(tasks: &adi_tasks::Tasks, task_id: &str, assignee: &str) {
        tasks
            .update(
                task_id,
                adi_tasks::TaskPatch {
                    assignee: Some(assignee.into()),
                    ..adi_tasks::TaskPatch::default()
                },
            )
            .expect("assign");
    }

    fn row_of(agents: &Agents, task_id: &str) -> DispatchRow {
        agents
            .sessions()
            .dispatch_row(task_id)
            .expect("read")
            .expect("row")
    }

    /// Move the last attempt far enough back that no gap is left to wait out.
    fn past_the_gap(agents: &Agents, task_id: &str) {
        let row = DispatchRow {
            last_attempt_at: now_unix() - 2 * BACKOFF_SECOND_SECS,
            ..row_of(agents, task_id)
        };
        agents.sessions().save_dispatch_row(&row).expect("backdate");
    }

    /// Make a run that has already ended the task's last attempt, launched `ago` seconds back, with
    /// `log` as everything its engine wrote. No process is behind it, so what the next tick judges
    /// is exactly this log.
    fn attempt_ended(store: &crate::store::SessionStore, task_id: &str, log: &[u8], ago: u64) {
        let run_id = store
            .create("solver", Backend::HarnessAdi, "/tmp", "work")
            .expect("create session")
            .id;
        std::fs::write(store.log_path("solver", &run_id), log).expect("write the log");
        let row = store.dispatch_row(task_id).expect("read");
        store
            .save_dispatch_row(&DispatchRow {
                task_id: task_id.to_string(),
                agent: "solver".into(),
                run_id,
                last_attempt_at: now_unix() - ago,
                ..row.unwrap_or_default()
            })
            .expect("save row");
    }

    /// The log of a turn whose engine got to report: an answer, a round count, and `reason` for how
    /// it ended. `None` is what the `harness:adi` loop really writes after an ordinary turn.
    fn reported_log(reason: Option<&str>) -> Vec<u8> {
        let mut log = Vec::new();
        crate::backends::adi_events::answer(&mut log, "got some of the way");
        crate::backends::adi_events::metrics(
            &mut log,
            &crate::TurnMetrics {
                num_turns: Some(4),
                terminal_reason: reason.map(str::to_string),
                ..crate::TurnMetrics::default()
            },
        );
        log
    }

    /// Every way for a task to end up stuck.
    const WAYS_TO_STICK: [&str; 5] = [
        "attempts",
        "launch-failures",
        "uncounted",
        "nudges",
        "give-up",
    ];

    /// A task `solver` has left stuck in one of [`WAYS_TO_STICK`], with the ask about it out.
    fn stuck(tag: &str, way: &str) -> (Agents, adi_tasks::Tasks, String) {
        let (agents, tasks) = scratch(&format!("{tag}-{way}"));
        worker(&agents, "solver", true);
        let task_id = assigned(&tasks);
        let store = agents.sessions();
        let ended = |log: &[u8], times: u32| {
            for _ in 0..times {
                attempt_ended(&store, &task_id, log, 0);
                assert!(tick(&agents).is_empty(), "{way}: still inside the floor");
            }
        };
        match way {
            "attempts" => ended(&reported_log(None), ATTEMPT_BUDGET),
            "launch-failures" => ended(
                &reported_log(Some(crate::LAUNCH_FAILED)),
                LAUNCH_FAILURE_BUDGET,
            ),
            "uncounted" => ended(&[], UNCOUNTED_BUDGET),
            // The other two happen to a run that is still going, with its goal still open.
            _ => {
                let Launch::Process { run_id, .. } =
                    agents.simulate("solver", "work").expect("simulate")
                else {
                    panic!("a simulated run is not a pane");
                };
                let text = format!("task {task_id} is done");
                crate::goals::create(&agents, "solver", &run_id, &text, StoreSetBy::Automation)
                    .expect("goal");
                store
                    .save_dispatch_row(&DispatchRow {
                        task_id: task_id.clone(),
                        agent: "solver".into(),
                        run_id: run_id.clone(),
                        last_attempt_at: now_unix(),
                        ..DispatchRow::default()
                    })
                    .expect("save row");
                if way == "nudges" {
                    // A nudge is about every open goal of the conversation, a person's included.
                    crate::goals::create(
                        &agents,
                        "solver",
                        &run_id,
                        "and say so",
                        StoreSetBy::Human,
                    )
                    .expect("goal");
                    for n in 1..=NUDGE_CAP {
                        store
                            .mark_goals_nudged("solver", &run_id, n)
                            .expect("nudge");
                    }
                } else {
                    tasks.give_up(&task_id, "no route").expect("give up");
                }
                assert!(tick(&agents).is_empty(), "{way}: it is still running");
            }
        }
        let row = row_of(&agents, &task_id);
        let ask = store.pending_question("solver", &row.run_id);
        assert_eq!(ask.expect("the stuck ask").id, row.stuck_ask_id, "{way}");
        (agents, tasks, task_id)
    }

    /// Settle the stuck ask with one of its labels.
    fn answer(agents: &Agents, task_id: &str, reply: &str) {
        let row = row_of(agents, task_id);
        agents
            .sessions()
            .resolve_question(
                &row.agent,
                &row.run_id,
                Some(&row.stuck_ask_id),
                &Answer {
                    at: crate::store::now_ms(),
                    by: crate::store::AnsweredBy::Human,
                    replies: vec![reply.into()],
                },
            )
            .expect("answer")
            .expect("the ask was still open");
    }

    #[test]
    fn a_ready_task_assigned_to_an_opted_in_agent_is_dispatched() {
        let (agents, tasks) = scratch("dispatched");
        worker(&agents, "solver", true);
        let task = tasks
            .create(
                "ship it".into(),
                None,
                None,
                None,
                None,
                Some("/tmp".into()),
            )
            .expect("create")
            .task;
        tasks
            .update(
                &task.id,
                adi_tasks::TaskPatch {
                    assignee: Some("solver".into()),
                    ..adi_tasks::TaskPatch::default()
                },
            )
            .expect("assign");

        let dispatched = tick(&agents);

        assert_eq!(dispatched.len(), 1);
        assert_eq!(dispatched[0].task_id, task.id);
        assert_eq!(dispatched[0].agent, "solver");
        let goals = crate::goals::of_conversation(&agents, "solver", &dispatched[0].run_id);
        assert_eq!(goals.len(), 1);
        assert_eq!(goals[0].text, format!("task {} is done", task.id));
        assert_eq!(goals[0].set_by, StoreSetBy::Automation);

        cleanup(&agents);
    }

    /// A definition is read once per assignee per tick rather than once per task, so what the
    /// first task learned about its assignee is what every later one is told. That must not
    /// change any decision: each task of an opted-in agent is still considered, a person's task
    /// between them is still left alone, and an agent that has not opted in is turned away for
    /// every one of its tasks, not just the first.
    #[test]
    fn every_ready_task_of_one_assignee_is_decided_the_same_way_in_one_tick() {
        let (agents, tasks) = scratch("shared-assignee");
        worker(&agents, "solver", true);
        worker(&agents, "bystander", false);
        let assign = |title: &str, assignee: &str| {
            let task = tasks
                .create(title.into(), None, None, None, None, Some("/tmp".into()))
                .expect("create")
                .task;
            tasks
                .update(
                    &task.id,
                    adi_tasks::TaskPatch {
                        assignee: Some(assignee.into()),
                        ..adi_tasks::TaskPatch::default()
                    },
                )
                .expect("assign");
            task.id
        };
        let first = assign("ship it", "solver");
        assign("file the report", "igor");
        assign("not theirs to take", "bystander");
        assign("nor is this one", "bystander");
        let second = assign("ship the other one", "solver");

        let mut dispatched: Vec<String> = tick(&agents)
            .into_iter()
            .map(|d| {
                assert_eq!(d.agent, "solver");
                d.task_id
            })
            .collect();
        dispatched.sort();
        let mut expected = vec![first, second];
        expected.sort();
        assert_eq!(dispatched, expected);

        cleanup(&agents);
    }

    #[test]
    fn a_task_assigned_to_a_person_is_never_dispatched() {
        let (agents, tasks) = scratch("person");
        let task = tasks
            .create("file the report".into(), None, None, None, None, None)
            .expect("create")
            .task;
        tasks
            .update(
                &task.id,
                adi_tasks::TaskPatch {
                    assignee: Some("igor".into()),
                    ..adi_tasks::TaskPatch::default()
                },
            )
            .expect("assign");

        assert!(tick(&agents).is_empty());
        cleanup(&agents);
    }

    #[test]
    fn a_task_assigned_to_an_agent_that_has_not_opted_in_waits() {
        let (agents, tasks) = scratch("not-opted-in");
        worker(&agents, "solver", false);
        let task = tasks
            .create("ship it".into(), None, None, None, None, None)
            .expect("create")
            .task;
        tasks
            .update(
                &task.id,
                adi_tasks::TaskPatch {
                    assignee: Some("solver".into()),
                    ..adi_tasks::TaskPatch::default()
                },
            )
            .expect("assign");

        assert!(tick(&agents).is_empty());
        cleanup(&agents);
    }

    /// At the cap, a task waits and nothing about it is spent — no attempt counted, no backoff
    /// started — so the very next free slot can still dispatch it immediately.
    #[test]
    fn a_task_waits_at_the_cap_and_nothing_about_it_is_spent() {
        let (agents, tasks) = scratch("cap-full");
        agents
            .set_limits(crate::RunLimits {
                max_concurrent_runs: 1,
                ..crate::RunLimits::default()
            })
            .expect("limits");
        worker(&agents, "busy", true);
        worker(&agents, "solver", true);
        // Fill the one slot the cap allows with an unrelated running conversation.
        let Launch::Process { .. } = agents
            .force_run_in("busy", "stay busy", None)
            .expect("force")
        else {
            panic!("expected a headless run");
        };

        let task = tasks
            .create("ship it".into(), None, None, None, None, None)
            .expect("create")
            .task;
        tasks
            .update(
                &task.id,
                adi_tasks::TaskPatch {
                    assignee: Some("solver".into()),
                    ..adi_tasks::TaskPatch::default()
                },
            )
            .expect("assign");

        assert!(tick(&agents).is_empty(), "the cap is full");
        // Refused before anything was ever written down: no row exists at all, which is itself
        // "nothing about it is spent" — there is nothing to roll back if there was never a row.
        assert_eq!(
            agents.sessions().dispatch_row(&task.id).expect("read"),
            None
        );

        cleanup(&agents);
    }

    /// A run that simply vanished — no outcome, no `adi.agents.run.finished`, exactly what an app
    /// restart mid-run leaves behind — is not counted against the budget, and the task is tried
    /// again once the floor passes.
    #[test]
    fn a_run_that_vanished_without_an_outcome_is_not_counted_and_is_retried() {
        let (agents, tasks) = scratch("restart-mid-run");
        worker(&agents, "solver", true);
        let task = tasks
            .create("ship it".into(), None, None, None, None, None)
            .expect("create")
            .task;
        tasks
            .update(
                &task.id,
                adi_tasks::TaskPatch {
                    assignee: Some("solver".into()),
                    ..adi_tasks::TaskPatch::default()
                },
            )
            .expect("assign");

        // Stopped directly, not ended with `simulate_turn`: that writes its own terminal metrics
        // line (`terminal_reason: "simulated"`) even with no blocks, which is a *reported* ending
        // and not the scenario this test is for. `stop_run` empties the seat with nothing written
        // to the log at all — the same shape `note_finished` finds for a real run a platform
        // restart killed before it could report anything of its own.
        let store = agents.sessions();
        let Launch::Process { run_id, .. } = agents.simulate("solver", "work").expect("simulate")
        else {
            panic!("a simulated run is not a pane");
        };
        agents.stop_run("solver", &run_id).expect("stop");
        assert!(
            store
                .get("solver", &run_id)
                .expect("session")
                .outcome
                .is_none(),
            "nothing has recorded an ending yet — the scenario this test is for"
        );
        store
            .save_dispatch_row(&DispatchRow {
                task_id: task.id.clone(),
                agent: "solver".into(),
                run_id: run_id.clone(),
                // The floor and not a second more: one lost run widens nothing.
                last_attempt_at: now_unix() - DISPATCH_FLOOR_SECS,
                ..DispatchRow::default()
            })
            .expect("save row");

        let dispatched = tick(&agents);
        assert_eq!(
            dispatched.len(),
            1,
            "retried after noticing the vanished run, not stuck"
        );
        assert_ne!(
            dispatched[0].run_id, run_id,
            "a fresh attempt, not the vanished one"
        );
        let row = store.dispatch_row(&task.id).expect("read").expect("row");
        assert_eq!(row.attempts, 0, "the vanished run was never counted");

        cleanup(&agents);
    }

    /// An engine that finished and reported it has had its attempt, whether or not it has a word
    /// for how it ended. Read as a lost run instead, a `harness:adi` task would be relaunched back
    /// to back for as long as it stayed open.
    #[test]
    fn a_run_that_finished_without_naming_a_reason_spends_the_budget() {
        let (agents, tasks) = scratch("reported-no-reason");
        worker(&agents, "solver", true);
        let task_id = assigned(&tasks);
        let store = agents.sessions();

        for n in 1..=ATTEMPT_BUDGET {
            attempt_ended(&store, &task_id, &reported_log(None), 0);
            assert!(tick(&agents).is_empty(), "still inside the floor");
            let row = store.dispatch_row(&task_id).expect("read").expect("row");
            assert_eq!(row.attempts, n);
            assert_eq!(
                !row.stuck_ask_id.is_empty(),
                n == ATTEMPT_BUDGET,
                "after ending {n}"
            );
        }

        cleanup(&agents);
    }

    /// An engine that is logged out, or a provider that is down, ends every run without spending
    /// the task's budget. It is not relaunched at the floor for ever either: the second such
    /// ending in a row already waits longer, the last one raises the stuck ask, and both answers
    /// that keep the task alive let it start over.
    #[test]
    fn runs_that_keep_dying_back_off_and_then_raise_the_stuck_ask() {
        for (tag, reply) in [("streak-retry", "retry once"), ("streak-pass", "reassign")] {
            let (agents, tasks) = scratch(tag);
            worker(&agents, "solver", true);
            let task_id = assigned(&tasks);
            let store = agents.sessions();
            let row = || store.dispatch_row(&task_id).expect("read").expect("row");

            for n in 1..=UNCOUNTED_BUDGET {
                let log = if n % 2 == 0 {
                    reported_log(Some("api_error"))
                } else {
                    Vec::new()
                };
                // The first is judged inside the floor and every later one past it, where only a
                // wider gap keeps the same tick from launching again.
                let ago = if n == 1 { 0 } else { DISPATCH_FLOOR_SECS };
                attempt_ended(&store, &task_id, &log, ago);
                assert!(
                    tick(&agents).is_empty(),
                    "ending {n} must not relaunch at the floor"
                );
                assert_eq!(row().attempts, 0, "none of this is the task's failure");
                assert_eq!(
                    !row().stuck_ask_id.is_empty(),
                    n == UNCOUNTED_BUDGET,
                    "after ending {n}"
                );
            }

            let stuck = row();
            store
                .resolve_question(
                    "solver",
                    &stuck.run_id,
                    Some(&stuck.stuck_ask_id),
                    &Answer {
                        at: crate::store::now_ms(),
                        by: crate::store::AnsweredBy::Human,
                        replies: vec![reply.into()],
                    },
                )
                .expect("answer");
            assert!(
                tick(&agents).is_empty(),
                "this tick only acts on the answer"
            );
            assert_eq!(row().uncounted_streak, 0, "{reply} starts over");
            assert!(row().stuck_ask_id.is_empty());

            cleanup(&agents);
        }
    }

    /// Only an unbroken run of lost endings says the engine is down, so one that counts starts the
    /// streak over.
    #[test]
    fn a_counted_ending_ends_the_uncounted_streak() {
        let (agents, tasks) = scratch("streak-broken");
        worker(&agents, "solver", true);
        let task_id = assigned(&tasks);
        let store = agents.sessions();

        let mut seen = Vec::new();
        for log in [Vec::new(), Vec::new(), reported_log(None), Vec::new()] {
            attempt_ended(&store, &task_id, &log, 0);
            assert!(tick(&agents).is_empty(), "still inside the floor");
            let row = store.dispatch_row(&task_id).expect("read").expect("row");
            seen.push((row.attempts, row.uncounted_streak));
        }
        assert_eq!(seen, [(0, 1), (0, 2), (1, 0), (1, 1)]);

        cleanup(&agents);
    }

    /// What this thread warns about while `f` runs: each message and its fields.
    fn warnings(f: impl FnOnce()) -> Vec<String> {
        use std::fmt::Write as _;
        use std::sync::{Arc, Mutex};

        struct Line(String);
        impl tracing::field::Visit for Line {
            fn record_debug(&mut self, field: &tracing::field::Field, value: &dyn std::fmt::Debug) {
                let _ = write!(self.0, " {}={value:?}", field.name());
            }
        }

        struct Warnings(Arc<Mutex<Vec<String>>>);
        impl tracing::Subscriber for Warnings {
            fn enabled(&self, metadata: &tracing::Metadata<'_>) -> bool {
                metadata.is_event() && *metadata.level() == tracing::Level::WARN
            }
            fn new_span(&self, _: &tracing::span::Attributes<'_>) -> tracing::span::Id {
                tracing::span::Id::from_u64(1)
            }
            fn record(&self, _: &tracing::span::Id, _: &tracing::span::Record<'_>) {}
            fn record_follows_from(&self, _: &tracing::span::Id, _: &tracing::span::Id) {}
            fn event(&self, event: &tracing::Event<'_>) {
                let mut line = Line(String::new());
                event.record(&mut line);
                self.0.lock().expect("lines").push(line.0);
            }
            fn enter(&self, _: &tracing::span::Id) {}
            fn exit(&self, _: &tracing::span::Id) {}
        }

        // A second dispatcher, which hears nothing. With only one registered, `tracing` settles
        // whether a line is wanted by asking the thread that reaches it first, so a test on
        // another thread, with no subscriber, could switch the line off for this one too.
        let _second = tracing::Dispatch::new(tracing::subscriber::NoSubscriber::new());
        let lines = Arc::new(Mutex::new(Vec::new()));
        tracing::subscriber::with_default(Warnings(Arc::clone(&lines)), f);
        lines.lock().expect("lines").clone()
    }

    /// A row that cannot be read is not a task nobody has tried. Launching on that guess would
    /// repeat every tick, outside every budget the row holds. The log is the only place to find out
    /// why the task is not being worked, so it names the task and the error.
    #[test]
    fn a_task_whose_row_cannot_be_read_waits() {
        let (agents, tasks) = scratch("unreadable-row");
        worker(&agents, "solver", true);
        let task_id = assigned(&tasks);
        let store = agents.sessions();
        assert_eq!(store.dispatch_row(&task_id).expect("read"), None);
        rusqlite::Connection::open(store.dir().join("sessions.db"))
            .expect("open")
            .execute_batch("ALTER TABLE task_dispatch DROP COLUMN uncounted_streak")
            .expect("a store the migration never reached");
        let error = store.dispatch_row(&task_id).expect_err("unreadable");

        let warned = warnings(|| assert!(tick(&agents).is_empty()));

        assert_eq!(warned.len(), 1, "{warned:?}");
        assert!(warned[0].contains(&task_id), "{warned:?}");
        assert!(warned[0].contains(&error.to_string()), "{warned:?}");
        cleanup(&agents);
    }

    /// A refused launch leaves no run behind, so the row is all there is to say whose budget it
    /// came out of. A row that named nobody would read as one the task had just been taken from,
    /// and the count would start again on every tick.
    #[test]
    fn a_refused_launch_is_counted_against_the_agent_it_was_for() {
        let (agents, tasks) = scratch("refused");
        agents
            .save(
                "solver",
                AgentManifest::<serde_json::Value> {
                    // With no provider named, there is nothing to launch.
                    backend: Some(Backend::HarnessAdi),
                    arguments: serde_json::json!({}),
                    dispatch: true,
                    ..AgentManifest::default()
                },
            )
            .expect("save");
        let task_id = assigned(&tasks);

        for n in 1..=LAUNCH_FAILURE_BUDGET {
            assert!(tick(&agents).is_empty(), "refused");
            let row = row_of(&agents, &task_id);
            assert_eq!(
                (row.agent.as_str(), row.run_id.as_str()),
                ("solver", ""),
                "no session was ever opened"
            );
            assert_eq!(row.launch_failures, n);
            past_the_gap(&agents, &task_id);
        }
        let spent = row_of(&agents, &task_id);
        assert!(tick(&agents).is_empty());
        let now = row_of(&agents, &task_id);
        assert_eq!(now, spent, "not launched a third time");

        cleanup(&agents);
    }

    /// An engine that cannot be started fails the launch, but by then there is a run, and what it
    /// says went wrong is what somebody has to read to answer for the task.
    #[test]
    fn a_task_whose_engine_cannot_start_is_asked_about_in_the_run_that_failed() {
        let (agents, tasks) = scratch("cannot-start");
        worker(&agents, "solver", true);
        let nowhere = agents.config().root().join("no-such-directory");
        let task_id = tasks
            .create(
                "ship it".into(),
                None,
                None,
                None,
                None,
                Some(nowhere.to_string_lossy().into_owned()),
            )
            .expect("create")
            .task
            .id;
        assign(&tasks, &task_id, "solver");

        for _ in 0..LAUNCH_FAILURE_BUDGET {
            assert!(tick(&agents).is_empty(), "no engine was started");
            past_the_gap(&agents, &task_id);
        }
        assert!(tick(&agents).is_empty(), "stuck");

        let row = row_of(&agents, &task_id);
        assert_eq!(row.launch_failures, LAUNCH_FAILURE_BUDGET);
        let store = agents.sessions();
        assert_eq!(store.list("solver").len(), LAUNCH_FAILURE_BUDGET as usize);
        let ask = store.pending_question("solver", &row.run_id);
        assert_eq!(ask.expect("the stuck ask").id, row.stuck_ask_id);
        cleanup(&agents);
    }

    /// What one agent used up, was asked about, or gave up on says nothing about the next one. The
    /// ask it left goes with it, because nothing reads an answer to it any more, and so does the
    /// goal it was launched with: with the ask settled, the goal sweep would go on putting a task
    /// that is somebody else's by now to the old conversation.
    #[test]
    fn a_task_given_to_another_agent_starts_over_with_it() {
        for way in WAYS_TO_STICK {
            let (agents, tasks, task_id) = stuck("handed-over", way);
            worker(&agents, "second", true);
            let store = agents.sessions();
            let old_run = row_of(&agents, &task_id).run_id;
            let own = crate::goals::create(
                &agents,
                "solver",
                &old_run,
                "keep the notes tidy",
                StoreSetBy::Human,
            )
            .expect("a goal that is not about the task");

            assign(&tasks, &task_id, "second");
            let launched = tick(&agents);

            assert_eq!(launched.len(), 1, "{way}");
            assert_eq!(launched[0].agent, "second", "{way}");
            let row = row_of(&agents, &task_id);
            assert_eq!(
                row,
                DispatchRow {
                    task_id: task_id.clone(),
                    agent: "second".into(),
                    run_id: launched[0].run_id.clone(),
                    last_attempt_at: row.last_attempt_at,
                    ..DispatchRow::default()
                },
                "{way}"
            );
            assert!(store.all_pending_questions().is_empty(), "{way}");
            let open: Vec<String> = crate::goals::of_conversation(&agents, "solver", &old_run)
                .into_iter()
                .filter(crate::store::Goal::open)
                .map(|goal| goal.id)
                .collect();
            assert_eq!(open, [own.id], "{way}");
            let given_up = tasks.get(&task_id).expect("read").task.give_up_reason;
            assert_eq!(given_up, None, "{way}");
            assert!(tick(&agents).is_empty(), "{way}: it is being worked on");
            assert!(!agents.task_is_stuck(&task_id), "{way}");

            cleanup(&agents);
        }
    }

    /// Nor does the new agent wait out a gap somebody else earned.
    #[test]
    fn a_task_given_to_another_agent_does_not_wait_out_the_last_ones_backoff() {
        let (agents, tasks) = scratch("handed-over-backoff");
        worker(&agents, "solver", true);
        worker(&agents, "second", true);
        let task_id = assigned(&tasks);
        attempt_ended(&agents.sessions(), &task_id, &reported_log(None), 0);
        assert!(tick(&agents).is_empty(), "backing off");

        assign(&tasks, &task_id, "second");

        assert_eq!(tick(&agents).len(), 1);
        cleanup(&agents);
    }

    /// Deleting an agent drops its open asks, so there is nothing left to answer about a task it
    /// was stuck on.
    #[test]
    fn a_task_left_stuck_by_a_deleted_agent_can_be_given_to_another() {
        let (agents, tasks, task_id) = stuck("deleted-agent", "attempts");
        assert!(agents.delete("solver").expect("delete"));
        assert!(tick(&agents).is_empty(), "nobody has it now");
        worker(&agents, "second", true);

        assign(&tasks, &task_id, "second");
        let launched = tick(&agents);

        assert_eq!(launched.len(), 1);
        assert_eq!(launched[0].agent, "second");
        cleanup(&agents);
    }

    /// The row is also what tells a waiting workflow run that its task is stuck, so it changes
    /// hands with the task and not with the first launch, which can be a long time coming.
    #[test]
    fn a_task_handed_over_at_the_cap_is_no_longer_stuck() {
        let (agents, tasks, task_id) = stuck("handed-over-at-cap", "attempts");
        worker(&agents, "second", true);
        agents
            .set_limits(crate::RunLimits {
                max_concurrent_runs: 1,
                ..crate::RunLimits::default()
            })
            .expect("limits");
        agents
            .force_run_in("second", "stay busy", None)
            .expect("force");
        assert!(agents.task_is_stuck(&task_id));

        assign(&tasks, &task_id, "second");

        assert!(tick(&agents).is_empty(), "the cap is full");
        assert!(!agents.task_is_stuck(&task_id));
        agents
            .set_limits(crate::RunLimits::default())
            .expect("limits");
        assert_eq!(tick(&agents).len(), 1);
        cleanup(&agents);
    }

    /// "Reassign" leaves nothing for the next one to be stuck on, and the next one can be the agent
    /// it was taken from. Until then there is no run the task waits for, so nothing is nudged about
    /// it, and an agent's reason for giving up can still be read on the task.
    #[test]
    fn a_reassigned_task_is_launched_for_whoever_gets_it_next() {
        for way in WAYS_TO_STICK {
            for next in ["second", "solver"] {
                let (agents, tasks, task_id) = stuck(&format!("reassign-{next}"), way);
                worker(&agents, "second", true);
                answer(&agents, &task_id, "reassign");
                assert!(tick(&agents).is_empty(), "this tick only acts on it");
                let task = tasks.get(&task_id).expect("read").task;
                assert_eq!(task.assignee, None, "{way}");
                assert_eq!(task.give_up_reason.is_some(), way == "give-up");
                assert!(crate::goals::all_open(&agents).is_empty(), "{way}");

                assign(&tasks, &task_id, next);
                let launched = tick(&agents);

                assert_eq!(launched.len(), 1, "{way}, then {next}");
                assert_eq!(launched[0].agent, next, "{way}");
                assert!(tick(&agents).is_empty(), "{way}: it is being worked on");
                assert!(agents.sessions().all_pending_questions().is_empty());
                cleanup(&agents);
            }
        }
    }

    /// Whatever the ask was raised over is still there when the answer comes. Only half lifted, it
    /// would have the next tick raise the same ask again.
    #[test]
    fn retry_once_lifts_whatever_had_the_task_stuck() {
        for way in WAYS_TO_STICK {
            let (agents, tasks, task_id) = stuck("retry", way);
            let run_id = row_of(&agents, &task_id).run_id;
            answer(&agents, &task_id, "retry once");

            assert!(tick(&agents).is_empty(), "this tick only acts on it");
            assert!(tick(&agents).is_empty(), "{way}: not launched at once");
            assert!(agents.sessions().all_pending_questions().is_empty());
            let task = tasks.get(&task_id).expect("read").task;
            assert_eq!(task.assignee.as_deref(), Some("solver"), "{way}");

            let _ = agents.stop_run("solver", &run_id);
            past_the_gap(&agents, &task_id);
            assert_eq!(tick(&agents).len(), 1, "{way}");
            cleanup(&agents);
        }
    }

    /// A give-up can also be taken back on the task itself, with the ask about it still out. The
    /// run that follows has nothing to do with that ask, and one of its own has to be raised when
    /// the task is stuck again.
    #[test]
    fn a_new_run_does_not_inherit_the_ask_of_the_last_one() {
        let (agents, tasks, task_id) = stuck("overtaken", "give-up");
        let old = row_of(&agents, &task_id);
        tasks.reopen(&task_id).expect("reopen");
        answer(&agents, &task_id, "no need, go on");
        agents.stop_run("solver", &old.run_id).expect("stop");
        past_the_gap(&agents, &task_id);

        assert_eq!(tick(&agents).len(), 1);
        assert!(!agents.task_is_stuck(&task_id));

        let store = agents.sessions();
        for _ in 0..ATTEMPT_BUDGET {
            attempt_ended(&store, &task_id, &reported_log(None), 0);
            assert!(tick(&agents).is_empty(), "still inside the floor");
        }
        let row = row_of(&agents, &task_id);
        let ask = store.pending_question("solver", &row.run_id);
        assert_eq!(ask.expect("a new ask").id, row.stuck_ask_id);
        cleanup(&agents);
    }

    /// The budget goes back only with the answer carried out. Without that, an agent the task was
    /// to be taken off would be launched on it again.
    #[test]
    fn an_answer_that_cannot_be_carried_out_is_read_again() {
        for reply in ["retry once", "reassign", "archive"] {
            let (agents, tasks, task_id) = stuck("answer-kept", "attempts");
            let task = tasks.get(&task_id).expect("read").task;
            answer(&agents, &task_id, reply);
            let answered = row_of(&agents, &task_id);
            let elsewhere = adi_tasks::Tasks::with_config(Config::with_root(
                agents.config().root().join("no-such-task-here"),
            ));

            let mut row = answered.clone();
            let store = agents.sessions();
            handle_stuck(&agents, &elsewhere, &task, &store, &mut row, "it failed");
            assert_eq!(row, answered, "{reply}");

            assert!(tick(&agents).is_empty(), "this tick only acts on it");
            assert_eq!(row_of(&agents, &task_id).stuck_ask_id, "", "{reply}");
            cleanup(&agents);
        }
    }

    /// A tick works from one listing, and a launch in it can take seconds. Reopening brings a
    /// finished task back as readily as one that was given up on, so whatever became of the task
    /// since has to be looked at first.
    #[test]
    fn taking_a_give_up_back_leaves_a_task_finished_meanwhile_alone() {
        let (agents, tasks, task_id) = stuck("finished-since", "give-up");
        tasks.complete(&task_id, None).expect("complete");

        take_back_give_up(&tasks, &task_id).expect("take back");

        assert_eq!(
            tasks.get(&task_id).expect("read").task.status,
            adi_tasks::TaskStatus::Done
        );
        cleanup(&agents);
    }

    /// A stuck task moves again only when its ask is answered, so the conversation holding it has
    /// to last until then, however many runs the agent has had since.
    #[test]
    fn a_stuck_ask_outlives_every_newer_run_and_can_still_be_answered() {
        let (agents, _tasks, task_id) = stuck("ask-outlives", "attempts");
        let store = agents.sessions();
        let asked = row_of(&agents, &task_id);
        for _ in 0..crate::store::MAX_SESSIONS {
            store
                .create("solver", Backend::HarnessAdi, "/tmp", "something else")
                .expect("create session");
        }
        agents
            .simulate("solver", "the launch that prunes")
            .expect("simulate");

        assert!(tick(&agents).is_empty(), "still waiting for an answer");
        assert_eq!(row_of(&agents, &task_id), asked);
        answer(&agents, &task_id, "retry once");
        assert!(tick(&agents).is_empty(), "this tick only acts on it");
        past_the_gap(&agents, &task_id);
        assert_eq!(tick(&agents).len(), 1);
        cleanup(&agents);
    }

    /// Somebody can still delete the conversation, and its ask with it. There is nowhere to raise
    /// another, so the task goes round again, and the run that starts can be asked through.
    #[test]
    fn a_stuck_task_whose_run_was_deleted_starts_over() {
        let (agents, _tasks, task_id) = stuck("run-deleted", "attempts");
        let run_id = row_of(&agents, &task_id).run_id;
        assert!(agents.delete_run("solver", &run_id).expect("delete"));

        assert!(tick(&agents).is_empty(), "still inside the floor");
        assert!(!agents.task_is_stuck(&task_id));
        past_the_gap(&agents, &task_id);
        let launched = tick(&agents);

        assert_eq!(launched.len(), 1);
        let row = row_of(&agents, &task_id);
        assert_eq!((row.attempts, &row.run_id), (0, &launched[0].run_id));
        cleanup(&agents);
    }

    /// A deleted conversation decides nothing about a give-up: that stands, on the task, until
    /// somebody takes it back.
    #[test]
    fn a_give_up_outlasts_the_run_it_came_from() {
        let (agents, tasks, task_id) = stuck("run-deleted", "give-up");
        let run_id = row_of(&agents, &task_id).run_id;
        assert!(agents.delete_run("solver", &run_id).expect("delete"));

        for _ in 0..2 {
            assert!(tick(&agents).is_empty());
            past_the_gap(&agents, &task_id);
        }
        assert!(
            tasks
                .get(&task_id)
                .expect("read")
                .task
                .give_up_reason
                .is_some()
        );
        assert!(!agents.task_is_stuck(&task_id), "no ask is out");

        tasks.reopen(&task_id).expect("reopen");
        assert_eq!(tick(&agents).len(), 1);
        cleanup(&agents);
    }

    /// An agent deleted and made again under its old name has its conversations back, but not what
    /// they were asking.
    #[test]
    fn a_stuck_ask_that_was_dropped_is_raised_again() {
        let (agents, _tasks, task_id) = stuck("ask-dropped", "attempts");
        let dropped = row_of(&agents, &task_id);
        assert!(agents.delete("solver").expect("delete"));
        worker(&agents, "solver", true);
        let store = agents.sessions();
        assert!(store.all_pending_questions().is_empty());

        assert!(tick(&agents).is_empty());

        let row = row_of(&agents, &task_id);
        assert_eq!(row.run_id, dropped.run_id);
        assert_ne!(row.stuck_ask_id, dropped.stuck_ask_id);
        let ask = store.pending_question("solver", &row.run_id);
        assert_eq!(ask.expect("asked again").id, row.stuck_ask_id);
        cleanup(&agents);
    }

    /// Not finding the ask and not being able to look are two things. Taken for a lost one, the
    /// ask that is still out would be forgotten here, and so would the answer to it.
    #[test]
    fn a_stuck_ask_that_cannot_be_read_is_not_taken_for_a_lost_one() {
        let (agents, _tasks, task_id) = stuck("ask-unreadable", "attempts");
        let asked = row_of(&agents, &task_id);
        let db = rusqlite::Connection::open(agents.sessions().dir().join("sessions.db"))
            .expect("open the store");
        db.execute_batch("ALTER TABLE questions RENAME TO out_of_reach")
            .expect("hide the asks");

        assert!(tick(&agents).is_empty());
        assert_eq!(row_of(&agents, &task_id), asked);

        db.execute_batch("ALTER TABLE out_of_reach RENAME TO questions")
            .expect("and bring them back");
        answer(&agents, &task_id, "retry once");
        assert!(tick(&agents).is_empty(), "this tick only acts on it");
        assert_eq!(row_of(&agents, &task_id).attempts, 0);
        cleanup(&agents);
    }

    /// Two `launch_failed` endings reach the tighter budget before the general one, raise exactly
    /// one ask, and answering it with each of the three options does what it says.
    #[test]
    fn two_launch_failures_raise_a_stuck_ask_and_each_answer_acts_on_it() {
        let (agents, tasks) = scratch("stuck-launch-failed");
        worker(&agents, "solver", true);
        let task = tasks
            .create("ship it".into(), None, None, None, None, None)
            .expect("create")
            .task;
        tasks
            .update(
                &task.id,
                adi_tasks::TaskPatch {
                    assignee: Some("solver".into()),
                    ..adi_tasks::TaskPatch::default()
                },
            )
            .expect("assign");

        let store = agents.sessions();
        for _ in 0..2 {
            let launched = tick(&agents);
            assert_eq!(launched.len(), 1);
            let run_id = launched[0].run_id.clone();
            // Really ends the real engine this dispatched (`HarnessClaudeSdk` is runnable here),
            // so the next tick reads it as finished rather than racing its own exit.
            let _ = agents.stop_run("solver", &run_id);
            let outcome = crate::store::RunOutcome {
                terminal_reason: Some("launch_failed".into()),
                is_error: true,
                ..crate::store::RunOutcome::default()
            };
            store
                .record_outcome("solver", &run_id, &outcome)
                .expect("record");
            // Past the floor/backoff either way, so the very next tick evaluates this attempt.
            let mut row = store.dispatch_row(&task.id).expect("read").expect("row");
            row.last_attempt_at = 0;
            store.save_dispatch_row(&row).expect("backdate");
        }

        assert!(tick(&agents).is_empty(), "stuck, not relaunched");
        let row = store.dispatch_row(&task.id).expect("read").expect("row");
        assert_eq!(row.launch_failures, 2);
        assert!(!row.stuck_ask_id.is_empty(), "the stuck ask was raised");

        let ask = store
            .question_history("solver", &row.run_id)
            .into_iter()
            .find(|a| a.id == row.stuck_ask_id)
            .expect("the ask exists");
        store
            .resolve_question(
                "solver",
                &row.run_id,
                Some(&ask.id),
                &Answer {
                    at: crate::store::now_ms(),
                    by: crate::store::AnsweredBy::Human,
                    replies: vec!["retry once".into()],
                },
            )
            .expect("answer");

        assert!(
            tick(&agents).is_empty(),
            "retry once only clears the budget — it still waits out the 30s floor"
        );
        let row = store.dispatch_row(&task.id).expect("read").expect("row");
        assert_eq!(row.attempts, 0, "retry once cleared the budget");
        assert_eq!(row.launch_failures, 0);
        assert!(row.stuck_ask_id.is_empty());

        cleanup(&agents);
    }

    /// A task that gives up before any run was ever attempted has nowhere to ask through — no
    /// session exists yet — so it is left stuck and logged rather than asked.
    #[test]
    fn giving_up_with_no_run_at_all_is_stuck_with_nothing_to_ask_through() {
        let (agents, tasks) = scratch("give-up-no-run");
        let task = tasks
            .create("ship it".into(), None, None, None, None, None)
            .expect("create")
            .task;
        tasks
            .give_up(&task.id, "no route to the target host")
            .expect("give up");

        assert!(
            tick(&agents).is_empty(),
            "nothing is assigned yet; nothing to dispatch at all"
        );
        cleanup(&agents);
    }

    /// Giving up after a real attempt is stuck immediately — no need to exhaust the attempt
    /// budget — and answering "reassign" clears the assignee rather than touching the task's
    /// status, so it simply stops being a candidate until somebody else is named.
    #[test]
    fn giving_up_is_stuck_at_once_and_reassign_clears_the_assignee() {
        let (agents, tasks) = scratch("give-up-reassign");
        worker(&agents, "solver", true);
        let task = tasks
            .create("ship it".into(), None, None, None, None, None)
            .expect("create")
            .task;
        tasks
            .update(
                &task.id,
                adi_tasks::TaskPatch {
                    assignee: Some("solver".into()),
                    ..adi_tasks::TaskPatch::default()
                },
            )
            .expect("assign");
        let launched = tick(&agents);
        assert_eq!(
            launched.len(),
            1,
            "one attempt happens before it ever gives up"
        );

        tasks
            .give_up(&task.id, "no route to the target host")
            .expect("give up");
        assert!(
            tick(&agents).is_empty(),
            "stuck at once — attempts never reached the budget"
        );

        let store = agents.sessions();
        let row = store.dispatch_row(&task.id).expect("read").expect("row");
        assert_eq!(
            row.attempts, 0,
            "give-up is its own path, not a counted failure"
        );
        let ask = store
            .question_history(&row.agent, &row.run_id)
            .into_iter()
            .find(|a| a.id == row.stuck_ask_id)
            .expect("the ask exists");
        store
            .resolve_question(
                &row.agent,
                &row.run_id,
                Some(&ask.id),
                &Answer {
                    at: crate::store::now_ms(),
                    by: crate::store::AnsweredBy::Human,
                    replies: vec!["reassign".into()],
                },
            )
            .expect("answer");

        assert!(tick(&agents).is_empty(), "no assignee left to dispatch to");
        assert_eq!(
            tasks.get(&task.id).expect("read").task.assignee,
            None,
            "reassign clears the assignee rather than archiving or reopening"
        );

        cleanup(&agents);
    }

    /// Answering a stuck ask with "archive" drops the task out of the ready list for good, and the
    /// run that had it is not asked about it any more either.
    #[test]
    fn archive_on_a_stuck_ask_takes_the_task_out_of_the_ready_list() {
        let (agents, tasks) = scratch("stuck-archive");
        worker(&agents, "solver", true);
        let task = tasks
            .create("ship it".into(), None, None, None, None, None)
            .expect("create")
            .task;
        tasks
            .update(
                &task.id,
                adi_tasks::TaskPatch {
                    assignee: Some("solver".into()),
                    ..adi_tasks::TaskPatch::default()
                },
            )
            .expect("assign");
        let _ = tick(&agents);
        tasks.give_up(&task.id, "no route").expect("give up");
        let _ = tick(&agents);

        let store = agents.sessions();
        let row = store.dispatch_row(&task.id).expect("read").expect("row");
        let ask = store
            .question_history(&row.agent, &row.run_id)
            .into_iter()
            .find(|a| a.id == row.stuck_ask_id)
            .expect("the ask exists");
        store
            .resolve_question(
                &row.agent,
                &row.run_id,
                Some(&ask.id),
                &Answer {
                    at: crate::store::now_ms(),
                    by: crate::store::AnsweredBy::Human,
                    replies: vec!["archive".into()],
                },
            )
            .expect("answer");

        assert_eq!(crate::goals::all_open(&agents).len(), 1);
        assert!(tick(&agents).is_empty());
        assert_eq!(
            tasks.get(&task.id).expect("read").task.status,
            adi_tasks::TaskStatus::Archived
        );
        assert!(crate::goals::all_open(&agents).is_empty());

        cleanup(&agents);
    }

    /// A task that reaches the general attempt budget by ordinary (non-`launch_failed`) endings is
    /// stuck too, on the wider budget.
    #[test]
    fn three_ordinary_failures_reach_the_general_budget_and_stick() {
        let (agents, tasks) = scratch("stuck-general");
        worker(&agents, "solver", true);
        let task = tasks
            .create("ship it".into(), None, None, None, None, None)
            .expect("create")
            .task;
        tasks
            .update(
                &task.id,
                adi_tasks::TaskPatch {
                    assignee: Some("solver".into()),
                    ..adi_tasks::TaskPatch::default()
                },
            )
            .expect("assign");

        let store = agents.sessions();
        for _ in 0..3 {
            let launched = tick(&agents);
            assert_eq!(launched.len(), 1);
            let run_id = launched[0].run_id.clone();
            let _ = agents.stop_run("solver", &run_id);
            let outcome = crate::store::RunOutcome {
                terminal_reason: Some("completed".into()),
                ..crate::store::RunOutcome::default()
            };
            store
                .record_outcome("solver", &run_id, &outcome)
                .expect("record");
            let mut row = store.dispatch_row(&task.id).expect("read").expect("row");
            row.last_attempt_at = 0;
            store.save_dispatch_row(&row).expect("backdate");
        }

        assert!(tick(&agents).is_empty());
        let row = store.dispatch_row(&task.id).expect("read").expect("row");
        assert_eq!(row.attempts, 3);
        assert!(!row.stuck_ask_id.is_empty());

        cleanup(&agents);
    }

    /// A goal nudged past the cap with the task still open is stuck — even though the conversation
    /// still reads as "working" and so is never redispatched out from under it.
    #[test]
    fn a_goal_nudged_past_the_cap_is_stuck_without_being_redispatched() {
        let (agents, tasks) = scratch("nudge-cap");
        worker(&agents, "solver", true);
        let task = tasks
            .create("ship it".into(), None, None, None, None, None)
            .expect("create")
            .task;
        tasks
            .update(
                &task.id,
                adi_tasks::TaskPatch {
                    assignee: Some("solver".into()),
                    ..adi_tasks::TaskPatch::default()
                },
            )
            .expect("assign");

        let store = agents.sessions();
        let record = store
            .create("solver", Backend::HarnessAdi, "/tmp", "work")
            .expect("create session");
        crate::goals::create(
            &agents,
            "solver",
            &record.id,
            &format!("task {} is done", task.id),
            StoreSetBy::Automation,
        )
        .expect("goal");
        for n in 0..NUDGE_CAP {
            store
                .mark_goals_nudged("solver", &record.id, n + 1)
                .expect("nudge");
        }
        store
            .save_dispatch_row(&DispatchRow {
                task_id: task.id.clone(),
                agent: "solver".into(),
                run_id: record.id.clone(),
                ..DispatchRow::default()
            })
            .expect("save row");

        assert!(
            tick(&agents).is_empty(),
            "stuck, and never relaunched over a live goal"
        );
        let row = store.dispatch_row(&task.id).expect("read").expect("row");
        assert!(!row.stuck_ask_id.is_empty());

        cleanup(&agents);
    }

    /// A `Running` task whose log has not moved in over an hour gets exactly one ask, never a
    /// second while it stays silent, and is never relaunched on its own account.
    #[test]
    fn a_silent_running_task_gets_exactly_one_ask_and_no_relaunch() {
        let (agents, tasks) = scratch("silence-alarm");
        worker(&agents, "solver", true);
        let task = tasks
            .create("ship it".into(), None, None, None, None, None)
            .expect("create")
            .task;
        tasks
            .update(
                &task.id,
                adi_tasks::TaskPatch {
                    assignee: Some("solver".into()),
                    ..adi_tasks::TaskPatch::default()
                },
            )
            .expect("assign");

        let Launch::Process { run_id, .. } = agents.simulate("solver", "work").expect("simulate")
        else {
            panic!("a simulated run is not a pane");
        };
        let store = agents.sessions();
        let old = std::time::SystemTime::now()
            .checked_sub(std::time::Duration::from_secs(SILENCE_ALARM_SECS + 60))
            .expect("a time an hour and a minute ago");
        std::fs::OpenOptions::new()
            .write(true)
            .open(store.log_path("solver", &run_id))
            .expect("the simulated send already created the log")
            .set_modified(old)
            .expect("backdate the log");
        store
            .save_dispatch_row(&DispatchRow {
                task_id: task.id.clone(),
                agent: "solver".into(),
                run_id: run_id.clone(),
                last_attempt_at: now_unix(),
                ..DispatchRow::default()
            })
            .expect("save row");

        assert!(
            tick(&agents).is_empty(),
            "never relaunched while still running"
        );
        let row = store.dispatch_row(&task.id).expect("read").expect("row");
        assert!(!row.silence_ask_id.is_empty());
        assert!(store.pending_question("solver", &run_id).is_some());

        assert!(
            tick(&agents).is_empty(),
            "still silent, still never relaunched"
        );
        assert_eq!(
            store.question_history("solver", &run_id).len(),
            1,
            "exactly one ask however many ticks pass while it stays silent"
        );

        cleanup(&agents);
    }

    /// Until a follow-up's engine is up, the log on disk is the turn before it, however long ago
    /// that was written. Nor is there anything to ask about a run that ended since it was listed.
    #[test]
    fn only_a_run_whose_engine_is_up_can_be_silent() {
        let (agents, tasks) = scratch("silence-starting");
        worker(&agents, "solver", true);
        let task_id = assigned(&tasks);
        let Launch::Process { run_id, .. } = agents.simulate("solver", "work").expect("simulate")
        else {
            panic!("a simulated run is not a pane");
        };
        agents
            .simulate_turn("solver", &run_id, &[SimBlock::Text("so far".into())])
            .expect("end the turn");
        let store = agents.sessions();
        let old = std::time::SystemTime::now()
            .checked_sub(std::time::Duration::from_secs(2 * SILENCE_ALARM_SECS))
            .expect("a time two hours ago");
        std::fs::OpenOptions::new()
            .write(true)
            .open(store.log_path("solver", &run_id))
            .expect("the log of the turn that ended")
            .set_modified(old)
            .expect("backdate the log");
        store.mark_launching("solver", &run_id).expect("mark");
        store
            .append_turn("solver", &run_id, crate::store::user_turn("go on"))
            .expect("the follow-up");
        let mut row = DispatchRow {
            task_id: task_id.clone(),
            agent: "solver".into(),
            run_id: run_id.clone(),
            last_attempt_at: now_unix(),
            ..DispatchRow::default()
        };
        store.save_dispatch_row(&row).expect("save row");

        assert!(tick(&agents).is_empty(), "it is running");
        assert!(store.question_history("solver", &run_id).is_empty());

        store.clear_launching("solver", &run_id).expect("clear");
        silence_alarm(&store, &mut row, now_unix());
        assert!(store.question_history("solver", &run_id).is_empty());
        assert!(row.silence_ask_id.is_empty());

        cleanup(&agents);
    }

    #[test]
    fn backoff_widens_after_each_counted_failure() {
        assert_eq!(backoff_secs(0), DISPATCH_FLOOR_SECS);
        assert_eq!(backoff_secs(1), BACKOFF_FIRST_SECS);
        assert_eq!(backoff_secs(2), BACKOFF_SECOND_SECS);
        assert_eq!(backoff_secs(10), BACKOFF_SECOND_SECS);
    }

    #[test]
    fn the_first_uncounted_ending_waits_only_the_floor_and_later_ones_widen_the_gap() {
        let gap = |attempts, uncounted_streak| {
            retry_gap_secs(&DispatchRow {
                attempts,
                uncounted_streak,
                ..DispatchRow::default()
            })
        };
        assert_eq!(gap(0, 1), DISPATCH_FLOOR_SECS);
        assert_eq!(gap(0, 2), BACKOFF_FIRST_SECS);
        assert_eq!(gap(0, 3), BACKOFF_SECOND_SECS);
        assert_eq!(gap(0, 4), BACKOFF_SECOND_SECS);
        assert_eq!(
            gap(2, 1),
            BACKOFF_SECOND_SECS,
            "a lost run never shortens the wait counted failures already earned"
        );
    }
}
