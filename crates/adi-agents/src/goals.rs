//! Goals — what a conversation is for, and the sweep that keeps asking about it.
//!
//! A turn ends when the model stops calling tools. That is a statement about the turn, not about
//! the work: the run may have finished, or merely paused at the end of a thought. A **goal** is a
//! sentence saying what done means, kept beside the conversation and re-put to it every time it
//! falls quiet — until somebody closes it.
//!
//! ```text
//!   create ──▶ OPEN ──idle──▶ nudge ──▶ turn ──▶ idle ──▶ nudge ──▶ …
//!                │
//!                ├── goals met <id>               ──▶ MET
//!                └── goals knowingly-give-up <id> ──▶ GIVEN_UP
//! ```
//!
//! # Nothing here decides a goal is over — except a conversation that never existed to begin with
//!
//! There is no attempt cap and no sweep that gives up on a *live* run's behalf. The two verbs are
//! the only exits for one of those, and both are somebody's judgement, written down — a run that
//! cannot get there says so with `knowingly-give-up` and a reason, which is a sentence worth reading
//! afterward in a way that "exceeded 10 attempts" never is. The consequence is deliberate and worth
//! stating plainly: a run that neither finishes nor gives up is asked again for as long as its
//! conversation exists.
//!
//! "As long as its conversation exists" is the load-bearing clause.
//! [`crate::store::RunOutcome::terminal_reason`] of [`LAUNCH_FAILED`](crate::LAUNCH_FAILED), on a
//! run no engine has ever left a [state](crate::store::SessionRecord::runner_state) in, means
//! the engine never started at all — there is no
//! conversation to re-ask, and never was one, and retrying `send` is not patience, it is asking a
//! phone that was never plugged in to pick up. [`tick`] gives up such a goal itself, the moment it
//! sees it (ADI-TIKTOK-168) — not a cap on attempts at a goal that might still be met, but the
//! recognition that this one has nothing left behind it to meet it. Every *other* delivery failure
//! (an engine that started fine once and is merely refusing this particular attempt) is still
//! retried without limit, exactly as before — [`DELIVERY_FAILURE_CAP`] catches only a run that fails
//! identically, over and over, which is itself evidence of the same thing a `launch_failed` outcome
//! says outright.
//!
//! The one thing that *is* enforced on an otherwise-live goal is [`NUDGE_FLOOR_MS`], and it is not a
//! limit on the run — it is a limit on this sweep, so an engine that dies on startup cannot be
//! respawned as fast as `send` returns.
//!
//! There is one platform-owned goal that *does* close itself: when [`crate::dispatch`] launches a
//! task, it plants a [`SetBy::Automation`] goal worded `"task <id> is done"`. Once the turn has
//! ended and that task is [`adi_tasks::TaskStatus::Done`], [`tick`] closes that automation goal as
//! [`GoalState::Met`] without waking the conversation for an extra turn. Goals set by a person or
//! an agent — and automation goals whose task was given up, reopened, archived, or whose wording
//! was edited — are never auto-closed.
//!
//! # A run can set its own goal
//!
//! `goals create` with no `--agent`/`--session` reads `ADI_AGENT` and `ADI_RUN_ID` out of the
//! environment every turn is given, so a run can write down what it is doing and then be held to
//! it. That closes a loop the platform cannot: an agent that sets itself a goal mid-turn is nudged
//! the moment that turn ends, and keeps itself going without anybody watching. It is also the one
//! way a run can put itself in a cycle that only its own give-up breaks, which is the price of the
//! rule above and not a bug in it.
//!
//! # Where the clock comes from
//!
//! Like [`awaits`](crate::awaits) and [`questions`](crate::questions), this crate holds the store
//! and the decision, and the app owns the tick — [`tick`] rides the same once-a-second worker
//! (`adi-app/src/awaits.rs`). Nothing here polls, listens, or spawns.

use std::collections::BTreeMap;
use std::fmt::Write as _;

use crate::awaits::Awaits;
use crate::error::Result;
use crate::events::{
    AgentGoalClosed, AgentGoalGivenUp, AgentGoalMet, AgentGoalNudged, AgentGoalSet,
};
use crate::marker::Marker;
use crate::runner::runner_of;
use crate::store::{Goal, GoalClosed, GoalState, SessionRecord, SetBy, now_ms};
use crate::{Agents, answerable};

/// The shortest gap between two nudges into the same conversation.
///
/// Not a leash on the run — see the module note. A nudge ends up as a turn, and a turn that fails
/// to start (a misconfigured engine, a binary that is not there) leaves the conversation idle again
/// within milliseconds; without a floor the sweep would re-ask at its own tick rate for as long as
/// that lasted. Thirty seconds is short enough to be invisible behind real work and long enough
/// that a crash loop is a trickle rather than a flood.
pub const NUDGE_FLOOR_MS: u64 = 30_000;

/// Consecutive goal-check *delivery* failures — never successes, and never counted against
/// [`Goal::nudges`] — before the goal gives up on its own (ADI-TIKTOK-168).
///
/// Scoped to failures specifically because a goal nudged a hundred times with no answer is exactly
/// what the module doc says is fine; a goal that cannot even be *delivered* a hundred times in a row
/// is not "not met yet", it is a conversation nothing will ever reach. Five is generous: a run
/// whose engine never came up at all is caught ahead of the first attempt by
/// [`dead_beyond_resume`] and never gets here — this cap is the net under every other failure.
pub(crate) const DELIVERY_FAILURE_CAP: u64 = 5;

/// One conversation that was asked about its goals.
#[derive(Debug, Clone)]
pub struct Nudged {
    pub agent: String,
    pub conv: String,
    /// The goal ids put to it — every open goal of the conversation travels in one message.
    pub goals: Vec<String>,
    /// Set when the nudge was stamped but could not be delivered. The stamp stands either way, so
    /// a conversation whose engine is broken is re-asked on the floor rather than every tick.
    pub error: Option<String>,
}

/// Ask every conversation that has fallen quiet with a goal still open whether it is met.
///
/// Called by the app on its own clock. A pass over a store with nothing open is one indexed query.
#[must_use]
pub fn tick(agents: &Agents) -> Vec<Nudged> {
    let store = agents.sessions();
    let awaits = Awaits::with_config(agents.config().clone());
    let now = now_ms();

    // Grouped before anything is asked: all of a conversation's open goals go in one message, so
    // the idle check — which costs a liveness probe and three queries — is paid once per
    // conversation rather than once per goal.
    let mut by_conversation: BTreeMap<(String, String), Vec<Goal>> = BTreeMap::new();
    for goal in store.all_open_goals() {
        by_conversation
            .entry((goal.agent.clone(), goal.conv.clone()))
            .or_default()
            .push(goal);
    }

    let mut tasks: Option<adi_tasks::Tasks> = None;
    let mut nudged = Vec::new();
    for ((agent, conv), goals) in by_conversation {
        // No conversation to re-ask at all (deleted out from under the goal) — nothing to nudge,
        // nothing to give up on by name either, so just wait for whatever would otherwise clean
        // this up (there is nothing this sweep itself can do to a goal it cannot even read the
        // session for).
        let Some(record) = store.get(&agent, &conv) else {
            continue;
        };
        // Wait until the turn is no longer live before auto-closing a completed task's automation
        // goal: while it is still running it may record its own `goals met --evidence …` or reopen
        // the task before stopping, and an alive conversation is never nudged anyway.
        let goals = if goals.iter().any(|g| dispatched_task_id(g).is_some()) {
            if Agents::session_is_alive(&store, &record) {
                continue;
            }
            close_completed_task_goals(agents, &mut tasks, goals)
        } else {
            goals
        };
        if goals.is_empty() {
            continue;
        }
        // ADI-TIKTOK-168: a run that never started cannot be nudged back to life, and retrying it
        // is not patience — see the module doc. Give the goal up right here, instead of stamping a
        // nudge that would only fail the exact same way every floor from now on.
        if let Some(reason) = dead_beyond_resume(&record) {
            give_up_all(agents, &goals, &reason);
            continue;
        }
        if !quiet(agents, &awaits, &agent, &conv, &record, &goals, now) {
            continue;
        }
        // Stamped before the message goes out, for the reason the `error` field exists: a delivery
        // that fails must still push the next attempt out by the floor, or a conversation nothing
        // can be delivered into is retried at the tick rate for ever. The stamp and the event it
        // announces are made atomic here (ADI-MONO-149), inside the one `with_event` transaction.
        let stamped = agents.with_event(|| {
            let stamped = store.mark_goals_nudged(&agent, &conv, now).is_ok();
            let event = stamped.then(|| AgentGoalNudged {
                agent: agent.clone(),
                conv: conv.clone(),
                goals: goals.iter().map(|g| g.id.clone()).collect(),
                // +1 for the stamp just written: these copies were read before it.
                nudges: goals.first().map_or(0, |g| g.nudges + 1),
            });
            Ok((stamped, event))
        });
        if !stamped.unwrap_or(false) {
            continue;
        }
        let error = agents
            .deliver(
                &agent,
                &conv,
                &[Marker::GoalCheck { open: goals.len() }],
                &nudge_message(&goals),
            )
            .err()
            .map(|e| e.to_string());
        // Counted separately from `nudges` (see `DELIVERY_FAILURE_CAP`'s own doc): a success resets
        // it, so only a run failing *identically, every single time* ever reaches the cap.
        let failures = store
            .record_goal_delivery(&agent, &conv, error.is_some())
            .unwrap_or(0);
        if let Some(error) = &error
            && failures >= DELIVERY_FAILURE_CAP
        {
            give_up_all(
                agents,
                &goals,
                &format!(
                    "goal-check delivery has failed {failures} times in a row, every one the same \
                     way ({error}) — giving up automatically rather than retrying forever"
                ),
            );
        }
        nudged.push(Nudged {
            agent,
            conv,
            goals: goals.into_iter().map(|g| g.id).collect(),
            error,
        });
    }
    nudged
}

/// The goal text [`crate::dispatch`] attaches to a dispatched task's conversation. Kept beside
/// [`dispatched_task_id`] so the producer and matcher cannot drift apart.
pub(crate) fn task_done_text(task_id: &str) -> String {
    format!("task {task_id} is done")
}

/// The task id an automation goal stands for, or `None` for any goal set by a person or agent, or
/// any automation goal whose wording has been edited away from [`task_done_text`].
fn dispatched_task_id(goal: &Goal) -> Option<&str> {
    if goal.set_by != SetBy::Automation {
        return None;
    }
    let id = goal.text.strip_prefix("task ")?.strip_suffix(" is done")?;
    (!id.is_empty() && !id.chars().any(char::is_whitespace)).then_some(id)
}

/// Close every open automation goal whose task is now [`adi_tasks::TaskStatus::Done`], returning
/// the goals that remain open for the rest of [`tick`].
///
/// Only `TaskStatus::Done` counts — a task that is open, given up (still open with a
/// `give_up_reason`), reopened, archived, or missing leaves its goal open.
fn close_completed_task_goals(
    agents: &Agents,
    tasks: &mut Option<adi_tasks::Tasks>,
    goals: Vec<Goal>,
) -> Vec<Goal> {
    let mut remaining = Vec::with_capacity(goals.len());
    for goal in goals {
        let Some(task_id) = dispatched_task_id(&goal) else {
            remaining.push(goal);
            continue;
        };
        let tasks_store =
            tasks.get_or_insert_with(|| adi_tasks::Tasks::with_config(agents.config().clone()));
        let is_done = matches!(
            tasks_store.status_of(task_id),
            Ok(Some(adi_tasks::TaskStatus::Done))
        );
        if is_done && met(agents, &goal.id, &format!("task {task_id} was completed")).is_ok() {
            continue;
        }
        remaining.push(goal);
    }
    remaining
}

/// Why this conversation's own run can never be nudged back to life, or `None` if it still can be
/// — the one case [`tick`] gives up on outright rather than ever attempting delivery.
///
/// [`LAUNCH_FAILED`](crate::LAUNCH_FAILED) is written once, the first time an engine could not be
/// started for a run (`Agents::note_launch_failure`), and never revised. Which turn that was is not
/// in it, so the runner's state is asked as well: an engine that has come up here once leaves one,
/// and a conversation that has already been answered can be again. Nothing else sets the reason,
/// including a retry of the same *task* on a fresh run: that is a different conversation, with its
/// own record.
fn dead_beyond_resume(record: &SessionRecord) -> Option<String> {
    if record.runner_state.is_some() {
        return None;
    }
    let outcome = record.outcome.as_ref()?;
    (outcome.terminal_reason.as_deref() == Some(crate::LAUNCH_FAILED)).then(|| {
        let said = outcome.result_head.trim();
        if said.is_empty() {
            "the run's engine never started and this conversation cannot be resumed".to_string()
        } else {
            format!("the run's engine never started and cannot be resumed: {said}")
        }
    })
}

/// Give up on every still-open goal of one conversation, the same verb `adi-mono goals
/// knowingly-give-up` uses — so a goal this sweep closes reads in `decisions`/events exactly like
/// one a person or a run closed by hand, just with its own reason in place of theirs.
fn give_up_all(agents: &Agents, goals: &[Goal], why: &str) {
    for goal in goals.iter().filter(|g| g.open()) {
        let _ = give_up(agents, &goal.id, why);
    }
}

/// Whether this conversation has actually fallen quiet — the whole of the condition for a nudge.
///
/// Every clause is a different way of *not* being finished, and each one exists because asking
/// through it would be wrong rather than merely noisy:
///
/// * a turn is in flight or starting — the run is answering; the goal is what it is answering
///   about;
/// * something is queued — somebody is already mid-sentence with this conversation, and a nudge
///   would jump the line;
/// * a question is pending — the run stopped to ask a *person* something, and the answer to "is
///   your goal met" is "I am waiting on you", which it has already said;
/// * an await is registered — the run has said in its own words what it is waiting for and asked to
///   be woken then. Nudging over the top of that is asking a run that already has a plan to
///   re-explain itself.
fn quiet(
    agents: &Agents,
    awaits: &Awaits,
    agent: &str,
    conv: &str,
    record: &SessionRecord,
    goals: &[Goal],
    now: u64,
) -> bool {
    // The floor first: it is two subtractions, and it is false most of the time a conversation is
    // being worked on, which saves every query below it.
    if goals
        .iter()
        .any(|g| now.saturating_sub(g.last_nudge_at) < NUDGE_FLOOR_MS)
    {
        return false;
    }
    let store = agents.sessions();
    // Asked of the runner that started *this* conversation, not of the agent's current backend —
    // the two disagree for a simulated run, and a goal set on one is still a goal.
    let Some(runner) = runner_of(record) else {
        return false;
    };
    // A conversation nothing can be said into cannot be nudged. The goal stays open: it is a
    // record of what the run was for, and re-pointing the agent at an answerable backend makes it
    // live again.
    if !answerable(runner.as_ref()) {
        return false;
    }
    if Agents::session_is_alive(&store, record) {
        return false;
    }
    if store.queue_len(agent, conv) > 0 {
        return false;
    }
    if store.pending_question(agent, conv).is_some() {
        return false;
    }
    awaits.for_conversation(agent, conv).is_empty()
}

/// The user turn a nudge delivers, behind its `<goal-check/>` tag.
///
/// Written to be read by a model replaying a long transcript, so it repeats the goal in full rather
/// than referring to it: the turn that set it may be hundreds of messages back, or may have been a
/// person typing into a box the model never saw.
///
/// When there is one goal its id is substituted straight into both commands, because a command that
/// can be run as printed is the difference between a run that closes its goal and a run that writes
/// a paragraph about having closed it. With several there is no single id to substitute, so the
/// placeholder stands and the ids are listed directly above it.
fn nudge_message(goals: &[Goal]) -> String {
    let mut text = String::new();
    let plural = if goals.len() == 1 { "" } else { "s" };
    let _ = writeln!(
        text,
        "This conversation has fallen quiet with {} open goal{plural}, and nothing is queued or \
         waiting on anybody. Is it met?\n",
        goals.len()
    );
    for goal in goals {
        let _ = writeln!(text, "  {}", goal.id);
        for line in goal.text.lines() {
            let _ = writeln!(text, "    {line}");
        }
        text.push('\n');
    }
    let id = match goals {
        [only] => only.id.as_str(),
        _ => "<id>",
    };
    let _ = write!(
        text,
        "If it is met, say so with the evidence:\n  \
         adi-mono goals met {id} --evidence \"what shows it\"\n\n\
         If it cannot be met and you are stopping work on it, say why:\n  \
         adi-mono goals knowingly-give-up {id} --why \"what stopped you\"\n\n\
         Otherwise carry on working toward it — you will be asked again when you next fall quiet. \
         Nothing closes a goal except those two commands, so a goal you neither meet nor give up \
         on is one you will be asked about for ever."
    );
    text
}

/// Write a goal onto a conversation.
///
/// `set_by` is what tells a goal a person set apart from one the run wrote for itself; both are
/// ordinary goals and are nudged identically.
///
/// # Errors
/// [`Error::Arguments`](crate::error::Error::Arguments) for empty or oversized text, and database
/// errors. Notably *not* an error: a conversation that already has goals — see
/// [`store::goals`](crate::store).
pub fn create(agents: &Agents, agent: &str, conv: &str, text: &str, set_by: SetBy) -> Result<Goal> {
    // The write and the event it announces are made atomic here (ADI-MONO-149).
    agents.with_event(|| {
        let goal = agents.sessions().create_goal(agent, conv, text, set_by)?;
        let event = AgentGoalSet {
            agent: goal.agent.clone(),
            conv: goal.conv.clone(),
            goal: goal.id.clone(),
            text: goal.text.clone(),
            set_by: goal.set_by.as_str().to_string(),
        };
        Ok((goal, Some(event)))
    })
}

/// Reword an open goal. `None` when no goal has that id.
///
/// # Errors
/// [`Error::Arguments`](crate::error::Error::Arguments) for empty or oversized text; database
/// errors otherwise.
pub fn edit(agents: &Agents, goal_id: &str, text: &str) -> Result<Option<Goal>> {
    agents.sessions().edit_goal(goal_id, text)
}

/// Close a goal as met, with whatever evidence was offered.
///
/// # Errors
/// Returns database errors only. A goal already closed, or an id nobody minted, is reported through
/// [`GoalClosed`] rather than refused — this path never blocks a caller.
pub fn met(agents: &Agents, goal_id: &str, evidence: &str) -> Result<GoalClosed> {
    close(agents, goal_id, GoalState::Met, evidence)
}

/// Close a goal as given up on, with the reason it could not be met.
///
/// # Errors
/// Returns database errors only — see [`met`].
pub fn give_up(agents: &Agents, goal_id: &str, why: &str) -> Result<GoalClosed> {
    close(agents, goal_id, GoalState::GivenUp, why)
}

/// Every goal of one conversation, oldest first — open and closed alike.
#[must_use]
pub fn of_conversation(agents: &Agents, agent: &str, conv: &str) -> Vec<Goal> {
    agents.sessions().goals(agent, conv)
}

/// One goal by id, wherever it lives.
///
/// # Errors
/// Returns database errors.
pub fn by_id(agents: &Agents, goal_id: &str) -> Result<Option<Goal>> {
    agents.sessions().goal(goal_id)
}

/// Every open goal in the store, oldest first — what is still being worked toward, anywhere.
#[must_use]
pub fn all_open(agents: &Agents) -> Vec<Goal> {
    agents.sessions().all_open_goals()
}

/// The shared half of [`met`] and [`give_up`]: close it, and announce it only if this call is what
/// closed it.
fn close(agents: &Agents, goal_id: &str, state: GoalState, note: &str) -> Result<GoalClosed> {
    use adi_events::Event;
    // The close and the event it announces are made atomic here (ADI-MONO-149): `close_goal`
    // already opens its own transaction (the read-then-conditional-update has to be atomic on
    // its own), so this goes through `close_goal_with_outbox` rather than `with_event_record` —
    // see `SessionStore::ask_with_outbox`'s doc comment for why. Met and given-up are different
    // payload types, which is why this was already using the `_record`-shaped primitive rather
    // than `with_event`'s own `E: Event` one.
    let closed = agents
        .sessions()
        .close_goal_with_outbox(goal_id, state, note, |goal| {
            let payload = AgentGoalClosed {
                agent: goal.agent.clone(),
                conv: goal.conv.clone(),
                goal: goal.id.clone(),
                text: goal.text.clone(),
                note: goal.note.clone(),
                nudges: goal.nudges,
            };
            let record = match state {
                GoalState::Met => AgentGoalMet(payload).to_record(),
                _ => AgentGoalGivenUp(payload).to_record(),
            };
            record
                .map(Some)
                .map_err(|e| crate::Error::Session(format!("couldn't build an event record: {e}")))
        })?;
    let _ = agents.sessions().relay_pending_events(agents.config());
    Ok(closed)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::{AskRequest, Goal, GoalState, Question, QueueMode, RunOutcome, SetBy};
    use crate::{AgentManifest, Backend, Launch, SimBlock};
    use adi_config::Config;

    fn scratch(tag: &str) -> Agents {
        let root = std::env::temp_dir().join(format!(
            "adi-goals-tick-{tag}-{}-{:?}",
            std::process::id(),
            std::thread::current().id(),
        ));
        let _ = std::fs::remove_dir_all(&root);
        Agents::with_config(Config::with_root(root))
    }

    /// A conversation that has ended its turn and is waiting on nothing.
    ///
    /// Simulated rather than spawned: a simulated run is answerable and its liveness is real (the
    /// seat is occupied until the turn ends), so it exercises the actual idle predicate without an
    /// engine — and the nudge it receives is delivered through the ordinary path.
    fn quiet_conversation(agents: &Agents, name: &str) -> String {
        agents
            .save(
                name,
                AgentManifest::<serde_json::Value> {
                    backend: Some("harness:adi".into()),
                    arguments: serde_json::json!({}),
                    ..AgentManifest::default()
                },
            )
            .expect("save");
        let Launch::Process { run_id, .. } =
            agents.simulate(name, "get started").expect("simulate")
        else {
            panic!("a simulated run is not a pane");
        };
        // A turn with no calls in it ends the turn and empties the seat — which is what "the chat
        // ended" means to the predicate below.
        agents
            .simulate_turn(name, &run_id, &[SimBlock::Text("on it".into())])
            .expect("end the turn");
        run_id
    }

    fn said_to(agents: &Agents, name: &str, conv: &str) -> Vec<String> {
        agents
            .sessions()
            .turns(name, conv)
            .iter()
            .map(|turn| turn.text.clone())
            .collect()
    }

    #[test]
    fn a_quiet_conversation_with_an_open_goal_is_asked_about_it() {
        let agents = scratch("asked");
        let conv = quiet_conversation(&agents, "worker");
        let goal =
            create(&agents, "worker", &conv, "the suite is green", SetBy::Human).expect("create");

        let nudged = tick(&agents);

        assert_eq!(nudged.len(), 1, "the one quiet conversation was asked");
        assert_eq!(nudged[0].goals, [goal.id.clone()]);
        assert!(nudged[0].error.is_none(), "{:?}", nudged[0].error);
        let said = said_to(&agents, "worker", &conv);
        let last = said.last().expect("something was said");
        assert!(last.contains("the suite is green"), "{last}");
        assert!(last.contains(&goal.id), "{last}");

        let after = by_id(&agents, &goal.id).expect("read").expect("there");
        assert_eq!(after.nudges, 1);
        assert!(after.last_nudge_at > 0);

        let _ = std::fs::remove_dir_all(agents.config().root());
    }

    /// The floor. A nudge ends up as a turn, and a turn that fails to start leaves the conversation
    /// idle again within milliseconds — without this the sweep would re-ask at its own tick rate.
    #[test]
    fn a_conversation_is_not_asked_twice_inside_the_floor() {
        let agents = scratch("floor");
        let conv = quiet_conversation(&agents, "worker");
        create(&agents, "worker", &conv, "keep going", SetBy::Human).expect("create");

        assert_eq!(tick(&agents).len(), 1);
        assert!(
            tick(&agents).is_empty(),
            "the second sweep in the same instant asks nothing"
        );

        let _ = std::fs::remove_dir_all(agents.config().root());
    }

    /// Each clause of the predicate is a different way of not being finished. A run mid-answer, a
    /// message already waiting, a question put to a person, and a wake the run arranged itself —
    /// none of them is a conversation that has fallen quiet.
    #[test]
    fn nothing_is_nudged_while_the_conversation_is_still_busy() {
        let agents = scratch("busy");
        let store = agents.sessions();

        // Mid-turn: the seat is still occupied, because nothing ended it.
        agents
            .save(
                "midturn",
                AgentManifest::<serde_json::Value> {
                    backend: Some("harness:adi".into()),
                    arguments: serde_json::json!({}),
                    ..AgentManifest::default()
                },
            )
            .expect("save");
        let Launch::Process { run_id: busy, .. } =
            agents.simulate("midturn", "working").expect("simulate")
        else {
            panic!("expected a headless run");
        };
        create(&agents, "midturn", &busy, "finish", SetBy::Agent).expect("create");

        let queued = quiet_conversation(&agents, "queued");
        create(&agents, "queued", &queued, "finish", SetBy::Human).expect("create");
        store
            .enqueue(
                "queued",
                &queued,
                "one more thing",
                &[],
                &[],
                QueueMode::Regular,
            )
            .expect("enqueue");

        let asking = quiet_conversation(&agents, "asking");
        create(&agents, "asking", &asking, "finish", SetBy::Human).expect("create");
        store
            .ask(
                "asking",
                &asking,
                &AskRequest {
                    questions: vec![Question {
                        header: String::new(),
                        question: "which region?".into(),
                        options: Vec::new(),
                        multi_select: false,
                    }],
                    ..AskRequest::default()
                },
            )
            .expect("ask");

        let waiting = quiet_conversation(&agents, "waiting");
        create(&agents, "waiting", &waiting, "finish", SetBy::Agent).expect("create");
        crate::awaits::register(
            &Awaits::with_config(agents.config().clone()),
            "waiting",
            &waiting,
            &crate::awaits::Request {
                note: "wake me when the build lands".into(),
                events: vec!["adi.tasks.**".into()],
                ..crate::awaits::Request::default()
            },
        )
        .expect("register");

        assert!(
            tick(&agents).is_empty(),
            "none of these four has fallen quiet"
        );

        let _ = std::fs::remove_dir_all(agents.config().root());
    }

    /// An engine that is still coming up is not there for its runner to find, so only the launch
    /// mark says that the conversation is busy.
    #[test]
    fn a_conversation_whose_turn_is_still_starting_is_not_asked() {
        let agents = scratch("starting");
        let store = agents.sessions();
        let conv = quiet_conversation(&agents, "worker");
        create(&agents, "worker", &conv, "finish", SetBy::Human).expect("create");
        store.mark_launching("worker", &conv).expect("mark");
        store
            .append_turn("worker", &conv, crate::store::user_turn("one more thing"))
            .expect("the question");

        assert!(tick(&agents).is_empty());
        assert_eq!(store.queue_len("worker", &conv), 0, "nor asked later");

        store.clear_launching("worker", &conv).expect("clear");
        assert_eq!(tick(&agents).len(), 1, "it has fallen quiet now");

        let _ = std::fs::remove_dir_all(agents.config().root());
    }

    #[test]
    fn a_closed_goal_stops_the_nudges() {
        let agents = scratch("closed");
        let conv = quiet_conversation(&agents, "worker");
        let goal = create(&agents, "worker", &conv, "ship it", SetBy::Agent).expect("create");

        met(&agents, &goal.id, "deployed at 14:02").expect("met");

        assert!(tick(&agents).is_empty());
        assert!(
            all_open(&agents).is_empty(),
            "and it is gone from the sweep's list"
        );

        let _ = std::fs::remove_dir_all(agents.config().root());
    }

    /// A run that gave up is a run that has said so, and it stops being asked on exactly the same
    /// terms as one that finished. That symmetry is the whole reason the give-up verb exists.
    #[test]
    fn giving_up_stops_the_nudges_exactly_as_meeting_it_does() {
        let agents = scratch("gave-up");
        let conv = quiet_conversation(&agents, "worker");
        let goal = create(&agents, "worker", &conv, "reach staging", SetBy::Agent).expect("create");

        give_up(&agents, &goal.id, "no route to the staging host from here").expect("give up");

        assert!(tick(&agents).is_empty());
        let closed = by_id(&agents, &goal.id).expect("read").expect("there");
        assert_eq!(closed.state, GoalState::GivenUp);
        assert_eq!(closed.note, "no route to the staging host from here");

        let _ = std::fs::remove_dir_all(agents.config().root());
    }

    fn goal(id: &str, text: &str) -> Goal {
        Goal {
            id: id.to_string(),
            agent: "watcher".to_string(),
            conv: "conv-1".to_string(),
            text: text.to_string(),
            state: GoalState::Open,
            set_by: SetBy::Human,
            created_at: 0,
            last_nudge_at: 0,
            nudges: 0,
            closed_at: None,
            note: String::new(),
            delivery_failures: 0,
        }
    }

    /// The message is all the run gets: the turn that set the goal may be hundreds of messages back
    /// in a transcript the model replays from the top, or may have been a person typing into a box
    /// it never saw. So the goal travels in full, with the id already in the commands.
    #[test]
    fn a_nudge_carries_the_goal_and_both_ways_out_of_it() {
        let text = nudge_message(&[goal("g-1", "the flaky tests are fixed")]);

        assert!(text.contains("the flaky tests are fixed"), "{text}");
        assert!(text.contains("adi-mono goals met g-1"), "{text}");
        assert!(
            text.contains("adi-mono goals knowingly-give-up g-1"),
            "the way out is offered as plainly as the way through: {text}"
        );
        assert!(
            text.contains("1 open goal,"),
            "one goal reads as one goal: {text}"
        );
    }

    /// Every open goal of a conversation travels together, because a run asked about them one at a
    /// time would answer each without the others in front of it.
    #[test]
    fn several_goals_travel_in_one_message() {
        let text = nudge_message(&[goal("g-1", "tests green"), goal("g-2", "docs updated")]);

        assert!(text.contains("2 open goals"), "{text}");
        assert!(text.contains("g-1") && text.contains("g-2"), "{text}");
        assert!(
            text.contains("tests green") && text.contains("docs updated"),
            "{text}"
        );
        assert!(
            text.contains("goals met <id>"),
            "with several there is no one id to substitute, and the list is right above: {text}"
        );
    }

    /// ADI-TIKTOK-168's actual bug: a task retried onto a fresh run leaves its *first* run's own
    /// goal behind, open, on a conversation whose engine recorded `launch_failed` — there is no
    /// process left and never will be. The sweep must give that goal up itself, the moment it sees
    /// it, rather than stamping (and failing) a nudge every floor forever.
    #[test]
    fn a_goal_on_a_run_that_never_started_is_given_up_without_ever_being_nudged() {
        let agents = scratch("launch-failed");
        let store = agents.sessions();
        let record = store
            .create("worker", Backend::ProcessCodex, "/tmp", "go")
            .expect("create session");
        let outcome = RunOutcome {
            terminal_reason: Some("launch_failed".to_string()),
            is_error: true,
            result_head: "cannot safely resume the Codex conversation: start a new conversation"
                .to_string(),
            ..RunOutcome::default()
        };
        store
            .record_outcome("worker", &record.id, &outcome)
            .expect("record outcome");
        let goal = create(
            &agents,
            "worker",
            &record.id,
            "task ADI-TIKTOK-144 is done",
            SetBy::Automation,
        )
        .expect("create goal");

        let nudged = tick(&agents);

        assert!(
            nudged.is_empty(),
            "gave up outright — never even attempted a delivery: {nudged:?}"
        );
        let closed = by_id(&agents, &goal.id).expect("read").expect("there");
        assert_eq!(closed.state, GoalState::GivenUp);
        assert!(closed.note.contains("cannot be resumed"), "{}", closed.note);
        assert_eq!(
            closed.nudges, 0,
            "never stamped a nudge it was never going to deliver"
        );

        let _ = std::fs::remove_dir_all(agents.config().root());
    }

    /// A later turn that could not start is recorded as the same ending, but an engine has answered
    /// here before, and the next message can bring it back.
    #[test]
    fn a_goal_outlives_a_failed_start_of_a_conversation_that_has_already_run() {
        let agents = scratch("failed-follow-up");
        let conv = quiet_conversation(&agents, "worker");
        let goal = create(&agents, "worker", &conv, "ship it", SetBy::Human).expect("create");
        let outcome = RunOutcome {
            terminal_reason: Some(crate::LAUNCH_FAILED.to_string()),
            is_error: true,
            ..RunOutcome::default()
        };
        let recorded = agents.sessions().record_outcome("worker", &conv, &outcome);
        assert!(recorded.expect("record"), "the first ending");

        assert_eq!(tick(&agents).len(), 1, "it is asked like any other");
        assert!(
            by_id(&agents, &goal.id)
                .expect("read")
                .expect("there")
                .open()
        );

        let _ = std::fs::remove_dir_all(agents.config().root());
    }

    /// The nudge floor is a *rate* limit, not a *count* one, on purpose (see the module doc) — a
    /// goal nudged a hundred times with no answer is fine. [`DELIVERY_FAILURE_CAP`] is the one
    /// exception, and only for a conversation whose delivery fails for a reason `launch_failed`
    /// doesn't already name (its `Runner::check` rejects the agent's own arguments, so every
    /// attempt fails before `send` is ever reached, and no outcome is ever recorded) — proving a
    /// goal stuck that way still stops being retried forever.
    #[test]
    fn a_goal_whose_delivery_keeps_failing_a_different_way_gives_up_at_the_cap() {
        let agents = scratch("delivery-cap");
        agents
            .save(
                "worker",
                AgentManifest::<serde_json::Value> {
                    backend: Some(Backend::HarnessAdi),
                    // Valid arguments — `provider` is optional and decodes fine unset — but
                    // `Runner::check` refuses to run an agent that hasn't picked one
                    // (`harness::adi_loop::validate`), on every single attempt, before `send` —
                    // and so before anything could ever record a `launch_failed` outcome — is
                    // reached at all.
                    arguments: serde_json::json!({}),
                    ..AgentManifest::default()
                },
            )
            .expect("save");
        let store = agents.sessions();
        let record = store
            .create("worker", Backend::HarnessAdi, "/tmp", "go")
            .expect("create session");
        let goal = create(
            &agents,
            "worker",
            &record.id,
            "task is done",
            SetBy::Automation,
        )
        .expect("create goal");
        for _ in 0..DELIVERY_FAILURE_CAP - 1 {
            store
                .record_goal_delivery("worker", &record.id, true)
                .expect("seed a prior failure");
        }

        let nudged = tick(&agents);

        assert_eq!(nudged.len(), 1, "{nudged:?}");
        assert!(nudged[0].error.is_some(), "{nudged:?}");
        let closed = by_id(&agents, &goal.id).expect("read").expect("there");
        assert_eq!(
            closed.state,
            GoalState::GivenUp,
            "the cap-th consecutive failure gives up automatically"
        );
        assert!(closed.note.contains("failed"), "{}", closed.note);

        let _ = std::fs::remove_dir_all(agents.config().root());
    }

    #[test]
    fn a_completed_task_closes_its_automation_goal_without_nudging() {
        let agents = scratch("task-done");
        let tasks = adi_tasks::Tasks::with_config(agents.config().clone());
        let task = tasks
            .create("ship fix".into(), None, None, None, None, None)
            .expect("create task")
            .task;
        tasks.complete(&task.id, None).expect("complete task");

        let conv = quiet_conversation(&agents, "worker");
        let before_turns = said_to(&agents, "worker", &conv).len();
        let goal = create(
            &agents,
            "worker",
            &conv,
            &task_done_text(&task.id),
            SetBy::Automation,
        )
        .expect("create goal");

        let nudged = tick(&agents);

        assert!(
            nudged.is_empty(),
            "must not wake the conversation: {nudged:?}"
        );
        assert_eq!(said_to(&agents, "worker", &conv).len(), before_turns);
        let closed = by_id(&agents, &goal.id).expect("read").expect("there");
        assert_eq!(closed.state, GoalState::Met);
        assert_eq!(closed.nudges, 0);
        assert!(closed.note.contains(&task.id), "{}", closed.note);
        assert!(all_open(&agents).is_empty());

        let _ = std::fs::remove_dir_all(agents.config().root());
    }

    #[test]
    fn a_completed_task_does_not_close_goals_set_by_a_person_or_agent() {
        let agents = scratch("task-done-human");
        let tasks = adi_tasks::Tasks::with_config(agents.config().clone());
        let task = tasks
            .create("ship fix".into(), None, None, None, None, None)
            .expect("create task")
            .task;
        tasks.complete(&task.id, None).expect("complete task");

        let conv = quiet_conversation(&agents, "worker");
        let human = create(
            &agents,
            "worker",
            &conv,
            &task_done_text(&task.id),
            SetBy::Human,
        )
        .expect("human goal");
        let agent = create(
            &agents,
            "worker",
            &conv,
            &task_done_text(&task.id),
            SetBy::Agent,
        )
        .expect("agent goal");

        let nudged = tick(&agents);

        assert_eq!(nudged.len(), 1);
        assert_eq!(nudged[0].goals, [human.id.clone(), agent.id.clone()]);
        assert!(
            by_id(&agents, &human.id)
                .expect("read")
                .expect("there")
                .open()
        );
        assert!(
            by_id(&agents, &agent.id)
                .expect("read")
                .expect("there")
                .open()
        );

        let _ = std::fs::remove_dir_all(agents.config().root());
    }

    #[test]
    fn a_given_up_reopened_or_archived_task_does_not_close_its_automation_goal() {
        let agents = scratch("task-not-done");
        let tasks = adi_tasks::Tasks::with_config(agents.config().clone());

        let given_up = tasks
            .create("blocked".into(), None, None, None, None, None)
            .expect("create")
            .task;
        tasks
            .give_up(&given_up.id, "missing creds")
            .expect("give up");

        let reopened = tasks
            .create("reopened".into(), None, None, None, None, None)
            .expect("create")
            .task;
        tasks.complete(&reopened.id, None).expect("complete");
        tasks.reopen(&reopened.id).expect("reopen");

        let archived = tasks
            .create("dropped".into(), None, None, None, None, None)
            .expect("create")
            .task;
        tasks.archive(&archived.id, false).expect("archive");

        let conv = quiet_conversation(&agents, "worker");
        let g_given_up = create(
            &agents,
            "worker",
            &conv,
            &task_done_text(&given_up.id),
            SetBy::Automation,
        )
        .expect("goal");
        let g_reopened = create(
            &agents,
            "worker",
            &conv,
            &task_done_text(&reopened.id),
            SetBy::Automation,
        )
        .expect("goal");
        let g_archived = create(
            &agents,
            "worker",
            &conv,
            &task_done_text(&archived.id),
            SetBy::Automation,
        )
        .expect("goal");

        let nudged = tick(&agents);

        assert_eq!(nudged.len(), 1);
        assert_eq!(
            nudged[0].goals,
            [
                g_given_up.id.clone(),
                g_reopened.id.clone(),
                g_archived.id.clone()
            ]
        );
        for id in [&g_given_up.id, &g_reopened.id, &g_archived.id] {
            assert!(by_id(&agents, id).expect("read").expect("there").open());
        }

        let _ = std::fs::remove_dir_all(agents.config().root());
    }

    #[test]
    fn a_completed_task_closes_only_its_automation_goal_and_still_nudges_a_human_goal() {
        let agents = scratch("task-done-mixed");
        let tasks = adi_tasks::Tasks::with_config(agents.config().clone());
        let task = tasks
            .create("ship fix".into(), None, None, None, None, None)
            .expect("create task")
            .task;
        tasks.complete(&task.id, None).expect("complete task");

        let conv = quiet_conversation(&agents, "worker");
        let auto = create(
            &agents,
            "worker",
            &conv,
            &task_done_text(&task.id),
            SetBy::Automation,
        )
        .expect("auto goal");
        let human = create(
            &agents,
            "worker",
            &conv,
            "also post a summary in the thread",
            SetBy::Human,
        )
        .expect("human goal");

        let nudged = tick(&agents);

        assert_eq!(nudged.len(), 1);
        assert_eq!(nudged[0].goals, std::slice::from_ref(&human.id));
        assert_eq!(
            by_id(&agents, &auto.id)
                .expect("read")
                .expect("there")
                .state,
            GoalState::Met
        );
        assert!(
            by_id(&agents, &human.id)
                .expect("read")
                .expect("there")
                .open()
        );

        let _ = std::fs::remove_dir_all(agents.config().root());
    }

    #[test]
    fn a_completed_task_waits_for_the_turn_to_end_before_auto_closing() {
        let agents = scratch("task-done-midturn");
        let tasks = adi_tasks::Tasks::with_config(agents.config().clone());
        let task = tasks
            .create("ship fix".into(), None, None, None, None, None)
            .expect("create task")
            .task;
        agents
            .save(
                "worker",
                AgentManifest::<serde_json::Value> {
                    backend: Some("harness:adi".into()),
                    arguments: serde_json::json!({}),
                    ..AgentManifest::default()
                },
            )
            .expect("save");
        let Launch::Process { run_id: conv, .. } =
            agents.simulate("worker", "work").expect("simulate")
        else {
            panic!("expected a headless run");
        };
        let goal = create(
            &agents,
            "worker",
            &conv,
            &task_done_text(&task.id),
            SetBy::Automation,
        )
        .expect("goal");

        tasks.complete(&task.id, None).expect("complete task");
        assert!(tick(&agents).is_empty());
        assert!(
            by_id(&agents, &goal.id)
                .expect("read")
                .expect("there")
                .open(),
            "still open while the turn is running"
        );

        agents
            .simulate_turn("worker", &conv, &[SimBlock::Text("done".into())])
            .expect("end turn");
        assert!(tick(&agents).is_empty(), "closed without nudging");
        assert_eq!(
            by_id(&agents, &goal.id)
                .expect("read")
                .expect("there")
                .state,
            GoalState::Met
        );

        let _ = std::fs::remove_dir_all(agents.config().root());
    }

    #[test]
    fn a_completed_task_closes_its_automation_goal_even_inside_the_nudge_floor() {
        let agents = scratch("task-done-floor");
        let tasks = adi_tasks::Tasks::with_config(agents.config().clone());
        let task = tasks
            .create("ship fix".into(), None, None, None, None, None)
            .expect("create task")
            .task;
        let conv = quiet_conversation(&agents, "worker");
        let goal = create(
            &agents,
            "worker",
            &conv,
            &task_done_text(&task.id),
            SetBy::Automation,
        )
        .expect("goal");

        // First tick nudges while the task is still open, stamping `last_nudge_at` to now and
        // starting a new turn on the simulated conversation.
        assert_eq!(tick(&agents).len(), 1);
        tasks.complete(&task.id, None).expect("complete task");
        agents
            .simulate_turn("worker", &conv, &[SimBlock::Text("done".into())])
            .expect("end turn");

        // Immediately inside `NUDGE_FLOOR_MS`, the next tick still closes the goal as met.
        assert!(tick(&agents).is_empty());
        assert_eq!(
            by_id(&agents, &goal.id)
                .expect("read")
                .expect("there")
                .state,
            GoalState::Met
        );

        let _ = std::fs::remove_dir_all(agents.config().root());
    }

    #[test]
    fn an_edited_automation_goal_is_not_auto_closed_by_task_completion() {
        let agents = scratch("task-done-edited");
        let tasks = adi_tasks::Tasks::with_config(agents.config().clone());
        let task = tasks
            .create("ship fix".into(), None, None, None, None, None)
            .expect("create task")
            .task;
        let conv = quiet_conversation(&agents, "worker");
        let goal = create(
            &agents,
            "worker",
            &conv,
            &task_done_text(&task.id),
            SetBy::Automation,
        )
        .expect("goal");
        edit(
            &agents,
            &goal.id,
            &format!("task {} is done and verified on staging", task.id),
        )
        .expect("edit");
        tasks.complete(&task.id, None).expect("complete task");

        let nudged = tick(&agents);

        assert_eq!(nudged.len(), 1);
        assert!(
            by_id(&agents, &goal.id)
                .expect("read")
                .expect("there")
                .open()
        );

        let _ = std::fs::remove_dir_all(agents.config().root());
    }
}
