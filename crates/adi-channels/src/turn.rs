//! The reply to one dispatched message: watch the turn [`crate::dispatch`] just started or
//! continued, and post what the agent said once that turn ends.
//!
//! **Why not `adi.agents.run.finished`.** That event cannot carry this, for two reasons found live
//! in ADI-MONO-124. It is published *once per run, ever* — `SessionStore::record_outcome` writes
//! only where `outcome IS NULL` — so every message after a thread's first, which is a `reply_as`
//! turn on the same run, would never be answered. And it is published lazily, by whichever
//! process next *lists* the agent's runs; on a node where nothing happens to be looking (no panel
//! open), even the first answer sat unposted until somebody did. This watcher is that somebody,
//! for exactly the run it cares about: its own listing is also what records the run's ending, so
//! every other `run.finished` consumer still hears about it.
//!
//! **A watch outlives its process.** Hive restarts this service on every deploy, and the agent runs
//! go on through that: they are processes of their own. So a watch is on record, in a file of its
//! own, from before its thread starts until nothing is owed any more, and [`recover`] takes up
//! whatever the last process left there. The record goes after the post, so a crash between the two
//! repeats an answer: the same boundary [`crate::finished`] describes for questions.
//!
//! **A chat gets its answers in the order they were given.** Each watch has a thread of its own, and
//! may find its answer while the watch of an earlier message is still asleep, or is waiting to post
//! once more. The watches of a process know of each other, and it lets that one go first.

use std::collections::HashSet;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use adi_agents::store::{Turn, now_ms};
use adi_agents::{Agents, RunLifecycle};
use adi_config::{Config, ConfigFile, Module};
use adi_secrets::Secrets;
use serde::{Deserialize, Serialize};
use tracing::warn;

use crate::connection::{Connections, new_id};
use crate::error::{Error, Result};
use crate::router_api::{RouterApi, SendFailure};
use crate::token;

/// First poll interval; doubles up to [`MAX_POLL`]. A short agent answer is back in a couple of
/// seconds, which is when a person in a chat is still looking at the "typing…" indicator.
const FIRST_POLL: Duration = Duration::from_millis(500);
const MAX_POLL: Duration = Duration::from_secs(5);
/// A turn that ran this long is still answered if it ever ends inside the window; past it the
/// watcher gives up rather than holding a thread forever on a run that wedged. A restart does not
/// take up a watch for a message older than this.
const GIVE_UP_AFTER: Duration = Duration::from_secs(6 * 60 * 60);
/// How long a run may sit stopped with the message neither queued nor answered before that is taken
/// as the answer (somebody stopped it, which empties its queue) rather than a turn that hasn't
/// started yet — a process on an older build takes a message from the queue a moment before it
/// records its turn, and the run reads exactly like this in between.
const NO_ANSWER_GRACE: Duration = Duration::from_secs(60);
/// The waits between attempts to post one answer: enough to outlast a router deploy or a network
/// that is just coming back.
///
/// No more than these when the chat may have the answer all the same. The router cannot tell a
/// repeat from a new message, so when an attempt failed half-way through a long answer, or only its
/// confirmation was lost, the chat gets the same text again. While the router can't be reached at
/// all there is nothing to repeat, and the last wait goes on for up to [`GIVE_UP_AFTER`]: a laptop
/// can be offline for hours, and nothing else would post the answer before the next start.
const RETRY_AFTER: [Duration; 3] = [
    Duration::from_secs(5),
    Duration::from_secs(30),
    Duration::from_secs(120),
];

/// Everything one watch needs, owned, so it can move onto its own thread.
///
/// Serialized, it is the watch's record, all but the way to the router: whichever process takes the
/// record up has its own. That is usually a newer version of this service than the one that wrote
/// it, so a field added here needs a `serde(default)`.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Watch {
    pub agent: String,
    pub run_id: String,
    pub connection: String,
    pub thread: String,
    #[serde(skip)]
    pub router_url: String,
    /// Never recorded: the secrets store is the one place on disk for it.
    #[serde(skip)]
    pub node_token: String,
    /// The message's own text, to find the user turn it became among others recorded since.
    pub text: String,
    /// Unix milliseconds the message was dispatched — no turn recorded before this is its own.
    pub since_ms: u64,
}

impl Watch {
    /// What two messages have in common when their answers go to the same place, from the same run.
    fn chat(&self) -> (&str, &str, &str) {
        (&self.run_id, &self.connection, &self.thread)
    }
}

/// Assistant turns already posted, as `(run, asked-at)`. Two messages a queue merged into one
/// turn both find that turn's answer; the first watcher to get here posts it, the other stays
/// quiet — one turn, one reply.
static POSTED: Mutex<Option<HashSet<(String, u64)>>> = Mutex::new(None);

/// Claim an answer for posting; `false` if another watcher already did.
fn claim(run_id: &str, asked_at: u64) -> bool {
    POSTED
        .lock()
        .unwrap_or_else(PoisonError::into_inner)
        .get_or_insert_with(HashSet::new)
        .insert((run_id.to_string(), asked_at))
}

/// When the last question before the answer at `answer` was recorded. [`claim`] tells answers apart
/// by it: every message merged into the turn comes to the same one. The answer's own moment is no
/// use, because an answer can be read before it is recorded and has none until then.
fn asked_at(turns: &[Turn], answer: usize) -> u64 {
    turns[..answer]
        .iter()
        .rfind(|t| t.role == "user")
        .map_or(0, |t| t.at)
}

/// A watch this process is running, and its record.
struct Watched {
    watch: Watch,
    record: ConfigFile<Watch>,
}

/// Every watch this process is running, from before its thread starts until that ends.
static WATCHED: Mutex<Vec<Arc<Watched>>> = Mutex::new(Vec::new());

fn watched() -> MutexGuard<'static, Vec<Arc<Watched>>> {
    WATCHED.lock().unwrap_or_else(PoisonError::into_inner)
}

/// One watch's entry in [`WATCHED`]. It goes when this is dropped, so a thread that panics doesn't
/// leave a later answer waiting for it.
struct Entry(Arc<Watched>);

impl Drop for Entry {
    fn drop(&mut self) {
        watched().retain(|other| !Arc::ptr_eq(other, &self.0));
    }
}

/// The answer one look found, and what it means to the other watches of the same chat.
struct Answer {
    text: String,
    asked_at: u64,
    /// Those of earlier messages that have an answer of their own to post before this one.
    before: Vec<Arc<Watched>>,
    /// Those whose message the same turn has answered.
    merged: Vec<Arc<Watched>>,
}

impl Entry {
    fn new(watch: Watch, record: ConfigFile<Watch>) -> Self {
        let entry = Arc::new(Watched { watch, record });
        watched().push(Arc::clone(&entry));
        Self(entry)
    }

    /// The answer this watch found at `place`, and what the same look finds for the others.
    fn answer(&self, state: Option<RunLifecycle>, turns: &[Turn], place: usize) -> Answer {
        let watch = &self.0.watch;
        let mut answer = Answer {
            text: turns[place].text.clone(),
            asked_at: asked_at(turns, place),
            before: Vec::new(),
            merged: Vec::new(),
        };
        for other in watched().iter() {
            if Arc::ptr_eq(other, &self.0) || other.watch.chat() != watch.chat() {
                continue;
            }
            let Step::Done(theirs) = step(state, turns, other.watch.since_ms, &other.watch.text)
            else {
                continue;
            };
            if theirs == place {
                answer.merged.push(Arc::clone(other));
            } else if theirs < place && other.watch.since_ms < watch.since_ms {
                // Asked earlier as well as answered earlier: no two can wait for each other then.
                answer.before.push(Arc::clone(other));
            }
        }
        answer
    }
}

/// What one look at the run decided.
#[derive(Debug, PartialEq, Eq)]
enum Step {
    /// The run wasn't there to look at. It may have been deleted, but it is the same when the store
    /// can't be read: that lists no runs, and gives a run no turns. So this decides nothing.
    Unseen,
    Wait,
    /// The message has not been asked yet: it is in the run's queue, behind the answer being
    /// written or held there by a full run cap. However long that lasts it is not a failure, and
    /// nobody else would post its answer — or even start its turn, where nothing else reads the
    /// run: a queue moves only when somebody does.
    Queued,
    /// The turn is over; its answer is at this place among the turns.
    Done(usize),
}

/// One look. `state` is `None` when the run is not listed.
///
/// The answer is anchored on the message's *own* user turn — the first one recorded since dispatch
/// carrying its text, or failing that the first one recorded since dispatch at all (a queue that
/// merged messages) — and is the first settled assistant turn after it. Never "the newest
/// assistant turn": two quick messages are two turns, and by the time a backed-off watcher looks
/// again the second may have finished too (ADI-MONO-124, live: both replies carried the second
/// answer). The run's state only matters while there's no answer yet — once there is, the run may
/// well be `Running` again on the *next* message.
///
/// While the message is still in the queue it has no turn, and the second of those anchors is not
/// tried: one turn takes only so much of a long queue, so another message can be asked and answered
/// while this one waits.
fn step(state: Option<RunLifecycle>, turns: &[Turn], since_ms: u64, text: &str) -> Step {
    if state.is_none() || turns.is_empty() {
        return Step::Unseen;
    }
    let mine = |t: &&Turn| t.role == "user" && !t.pending && t.at >= since_ms;
    let said = |t: &Turn| t.text.trim() == text.trim();
    let own = turns.iter().position(|t| mine(&t) && said(t));
    if own.is_none() && turns.iter().any(|t| t.queued && said(t)) {
        return Step::Queued;
    }
    let own = own.or_else(|| turns.iter().position(|t| mine(&t)));
    let answer = own.and_then(|own| {
        (own + 1..turns.len()).find(|&i| turns[i].role == "assistant" && !turns[i].pending)
    });
    answer.map_or(Step::Wait, Step::Done)
}

/// Whether the watch ends at this look with nothing to post: the run has sat stopped for all of
/// [`NO_ANSWER_GRACE`] with the message neither queued nor answered. `stopped_since` is when that
/// began, carried from one look to the next and cleared by any look that finds the answer still on
/// its way, or can't tell.
fn gives_up(
    step: &Step,
    state: Option<RunLifecycle>,
    stopped_since: &mut Option<Instant>,
    now: Instant,
) -> bool {
    if *step != Step::Wait || state == Some(RunLifecycle::Running) {
        *stopped_since = None;
        return false;
    }
    now.duration_since(*stopped_since.get_or_insert(now)) > NO_ANSWER_GRACE
}

/// Where the watches are on record, one file each, so that no two watchers ever write the same one.
/// Nested below the manifests, like the checkpoint of [`crate::finished`]: [`Connections::list`]
/// only reads top-level files.
fn records(config: &Config) -> Module {
    config.module("channels/state/watches")
}

fn put_on_record(config: &Config, watch: &Watch) -> ConfigFile<Watch> {
    let record = records(config).manifest_file(&new_id());
    if let Err(e) = record.save(watch) {
        warn!(run = %watch.run_id, error = %e, "couldn't record a channel turn's watch; a restart would lose its answer");
    }
    record
}

fn drop_record(record: &ConfigFile<Watch>) {
    if let Err(e) = adi_config::optional(std::fs::remove_file(record.path())) {
        warn!(record = %record.path().display(), error = %e, "couldn't remove the record of a finished channel watch; the next start will take it up again");
    }
}

/// Watch on a thread of its own and return at once — [`crate::dispatch::handle`] runs on the
/// socket's blocking pool, and the next inbound message must not queue behind a long turn.
///
/// The watch is on record by then. One that couldn't be recorded is watched all the same.
pub fn spawn(config: &Config, agents: Agents, watch: Watch) {
    let record = put_on_record(config, &watch);
    start(agents, Entry::new(watch, record));
}

/// Take up the watches the last process left on record, each on a thread of its own.
///
/// Call it once, before the first message can be dispatched. After that a record may have its
/// watcher already, and a second one would find the answer claimed and drop the record from under
/// the first, which may still be trying to post it.
///
/// A record that can't be read, or whose connection or token can't be, is skipped and stays where
/// it is. One for a chat that has been disconnected since, or for a message from too long ago, is
/// dropped.
///
/// # Errors
/// [`Error::Config`] if the records can't be listed.
pub fn recover(
    connections: &Connections,
    agents: &Agents,
    secrets: &Secrets,
    router_url: &str,
) -> Result<Vec<JoinHandle<()>>> {
    let records = records(connections.config());
    let mut taken_up = Vec::new();
    for path in records.raw_paths_with_ext(adi_config::MANIFEST_EXT)? {
        let Some(id) = path.file_stem().and_then(std::ffi::OsStr::to_str) else {
            continue;
        };
        let record = records.manifest_file(id);
        match resume(&record, connections, secrets, router_url) {
            Ok(Some(watch)) => taken_up.push(Entry::new(watch, record)),
            Ok(None) => drop_record(&record),
            Err(e) => {
                warn!(record = %path.display(), error = %e, "couldn't take up a channel turn's watch; skipping it");
            }
        }
    }
    // Not one by one above: the records come in any order, and a watch that found its answer before
    // an earlier one was even read would not know to wait for it.
    Ok(taken_up
        .into_iter()
        .map(|entry| start(agents.clone(), entry))
        .collect())
}

/// The watch in `record`, with the way to the router filled in again, or `None` if it is not to be
/// taken up any more.
fn resume(
    record: &ConfigFile<Watch>,
    connections: &Connections,
    secrets: &Secrets,
    router_url: &str,
) -> Result<Option<Watch>> {
    let mut watch = record.load()?;
    // Asked first, so that a record with something else wrong with it is not skipped for ever.
    if Duration::from_millis(now_ms().saturating_sub(watch.since_ms)) > GIVE_UP_AFTER {
        warn!(run = %watch.run_id, "a channel turn's answer was never posted, and it is too late now");
        return Ok(None);
    }
    let Some(connection) = connections.get(&watch.connection)? else {
        return Ok(None);
    };
    let provider = connection.manifest.provider;
    let Some(node_token) = token::load(secrets, &provider)? else {
        return Err(Error::Router(format!(
            "no node token on file for provider {provider}"
        )));
    };
    watch.node_token = node_token;
    watch.router_url = router_url.to_string();
    Ok(Some(watch))
}

fn start(agents: Agents, entry: Entry) -> JoinHandle<()> {
    std::thread::spawn(move || run(&agents, entry, std::thread::sleep))
}

/// One watch, from its first look to the end of its record. `sleep` is [`std::thread::sleep`], a
/// parameter only so that a test need not wait.
fn run(agents: &Agents, entry: Entry, sleep: impl Fn(Duration)) {
    let Watched { watch, record } = &*entry.0;
    let started = Instant::now();
    let mut poll = FIRST_POLL;
    let mut stopped_since: Option<Instant> = None;
    let mut unseen = false;
    let found = loop {
        sleep(poll);
        poll = (poll * 2).min(MAX_POLL);
        if started.elapsed() > GIVE_UP_AFTER {
            warn!(run = %watch.run_id, "channel turn never ended inside the watch window; not posting");
            break None;
        }
        let agent = match agents.get(&watch.agent) {
            Ok(Some(agent)) => agent,
            Ok(None) => break None,
            Err(e) => {
                warn!(agent = %watch.agent, error = %e, "couldn't read the agent a channel turn runs on");
                continue;
            }
        };
        let state = agents
            .runs(&agent)
            .into_iter()
            .find(|r| r.run_id == watch.run_id)
            .map(|r| r.state);
        let turns = if state.is_some() {
            agents.transcript(&agent, &watch.run_id)
        } else {
            Vec::new()
        };
        let look = step(state, &turns, watch.since_ms, &watch.text);
        if let Step::Done(place) = look {
            break Some(entry.answer(state, &turns, place));
        }
        if look == Step::Unseen && !unseen {
            unseen = true;
            warn!(run = %watch.run_id, "a channel turn's run was deleted, or the session store can't be read; looking again until it is too late to answer");
        }
        if gives_up(&look, state, &mut stopped_since, Instant::now()) {
            break None;
        }
    };
    if let Some(answer) = &found {
        let still_watched = |other: &Arc<_>| watched().iter().any(|w| Arc::ptr_eq(w, other));
        while answer.before.iter().any(still_watched) {
            sleep(FIRST_POLL);
        }
    }
    let answer = found.filter(|answer| claim(&watch.run_id, answer.asked_at));
    if post(watch, answer.as_ref().map(|a| a.text.as_str()), sleep) {
        drop_record(record);
        // Their own watches can be asleep for seconds yet. After a restart in that time nobody
        // would remember that this answer was theirs too.
        for other in answer.iter().flat_map(|a| &a.merged) {
            drop_record(&other.record);
        }
    }
    // Whoever has a later answer for this chat may go ahead now.
    drop(entry);
}

/// Clear "thinking…" and post the answer. The clear goes first and unconditionally: the turn is
/// over whether or not it left anything worth saying.
///
/// `false` if the router would not take the answer, which is then still owed.
fn post(watch: &Watch, answer: Option<&str>, sleep: impl Fn(Duration)) -> bool {
    let router = RouterApi::new(&watch.router_url);
    if let Err(e) = router.set_thinking(&watch.node_token, &watch.connection, &watch.thread, "") {
        warn!(connection = %watch.connection, error = %e, "couldn't clear the \"thinking…\" indicator");
    }
    let Some(text) = answer.filter(|t| !t.trim().is_empty()) else {
        return true;
    };
    let send = || {
        router.try_send(
            &watch.node_token,
            &watch.connection,
            Some(&watch.thread),
            text,
        )
    };
    deliver(&watch.connection, send, sleep)
}

/// Call `send` until it succeeds, as often as [`RETRY_AFTER`] allows; `false` if it never did.
fn deliver(
    connection: &str,
    send: impl Fn() -> std::result::Result<(), SendFailure>,
    sleep: impl Fn(Duration),
) -> bool {
    let mut failures = 0;
    let mut maybe_posted = 0;
    let mut waited = Duration::ZERO;
    loop {
        let Err(failure) = send() else {
            return true;
        };
        let wait = RETRY_AFTER[failures.min(RETRY_AFTER.len() - 1)];
        failures += 1;
        maybe_posted += usize::from(failure.maybe_posted);
        if maybe_posted > RETRY_AFTER.len() || waited >= GIVE_UP_AFTER {
            warn!(%connection, error = %failure.error, "couldn't post a channel turn's answer back; leaving it to the next start");
            return false;
        }
        // Being offline is news while the waits still grow, not every two minutes for hours.
        if failure.maybe_posted || failures <= RETRY_AFTER.len() {
            warn!(%connection, error = %failure.error, retry_in = ?wait, "couldn't post a channel turn's answer back");
        }
        sleep(wait);
        waited += wait;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::connection::Target;
    use crate::finished::tests::router;
    use adi_agents::store::QueueMode;
    use adi_agents::{AgentManifest, Backend, Launch, RunLimits, Sent, SimBlock};
    use serde_json::{Value, json};
    use std::cell::{Cell, RefCell};
    use std::sync::mpsc::{Receiver, channel};

    fn turn(role: &str, text: &str, at: u64) -> Turn {
        serde_json::from_value(serde_json::json!({ "role": role, "text": text, "at": at })).unwrap()
    }

    /// A message as the transcript lists it while it waits: flagged, and with no recorded moment.
    fn queued(text: &str) -> Turn {
        Turn {
            queued: true,
            ..turn("user", text, 0)
        }
    }

    /// What a look that ended the watch would post.
    fn found(look: &Step, turns: &[Turn]) -> Option<String> {
        match look {
            Step::Done(place) => Some(turns[*place].text.clone()),
            _ => None,
        }
    }

    #[test]
    fn a_turn_with_no_answer_yet_is_waited_on() {
        let turns = [turn("user", "hi", 10)];
        assert_eq!(
            step(Some(RunLifecycle::Running), &turns, 5, "hi"),
            Step::Wait
        );
        // Stopped but nothing said yet still waits — the grace period in `run` decides when to quit.
        assert_eq!(
            step(Some(RunLifecycle::Finished), &turns, 5, "hi"),
            Step::Wait
        );
    }

    /// The bug the first live test of this watcher hit: "afafa" then "afa" a second apart, two
    /// turns, and both replies carried "afa" because the first watcher took the newest answer.
    #[test]
    fn two_quick_messages_in_one_thread_each_get_their_own_answer() {
        let turns = [
            turn("user", "aaa", 1),
            turn("assistant", "you said aaa", 2),
            turn("user", "afafa", 28_968),
            turn("assistant", "you said afafa", 30_154),
            turn("user", "afa", 31_113),
            turn("assistant", "you said afa", 32_651),
        ];
        // The first message's watcher, dispatched at 28_900, looking only after both turns ended —
        // and while a third turn may already be running.
        let first = step(Some(RunLifecycle::Running), &turns, 28_900, "afafa");
        assert_eq!(found(&first, &turns).as_deref(), Some("you said afafa"));
        let second = step(Some(RunLifecycle::Finished), &turns, 31_050, "afa");
        assert_eq!(found(&second, &turns).as_deref(), Some("you said afa"));
    }

    /// Dispatched while the first turn is still running: the second message's user turn is only
    /// recorded when its own turn starts, so until then it has no answer — even though an
    /// assistant turn newer than its dispatch (the first message's answer) already exists.
    #[test]
    fn a_queued_message_does_not_take_the_answer_of_the_turn_ahead_of_it() {
        let turns = [
            turn("user", "one", 100),
            turn("assistant", "you said one", 300),
        ];
        assert_eq!(
            step(Some(RunLifecycle::Waiting), &turns, 200, "two"),
            Step::Wait
        );
    }

    /// `Waiting` covers both a run holding this message in its queue and one stopped on something
    /// else after somebody dropped the message. Only the first will ever answer it.
    #[test]
    fn a_message_still_in_the_queue_is_told_apart_from_one_that_left_it() {
        let turns = [
            turn("user", "one", 100),
            turn("assistant", "you said one", 300),
            queued("two"),
        ];
        assert_eq!(
            step(Some(RunLifecycle::Waiting), &turns, 200, "two"),
            Step::Queued
        );
        assert_eq!(
            step(Some(RunLifecycle::Waiting), &turns, 200, "dropped"),
            Step::Wait
        );
    }

    /// One turn takes only so much of a long queue, so the turn ahead of a message can be recorded
    /// after its dispatch, and answered, while the message is still waiting for its own.
    #[test]
    fn a_turn_that_ran_while_a_message_was_queued_is_not_its_answer() {
        let mut turns = vec![
            turn("user", "one", 300),
            turn("assistant", "you said one", 400),
            queued("two"),
        ];
        assert_eq!(
            step(Some(RunLifecycle::Waiting), &turns, 200, "two"),
            Step::Queued
        );
        turns.pop();
        turns.extend([
            turn("user", "two", 500),
            turn("assistant", "you said two", 600),
        ]);
        let look = step(Some(RunLifecycle::Finished), &turns, 200, "two");
        assert_eq!(found(&look, &turns).as_deref(), Some("you said two"));
    }

    #[test]
    fn only_a_run_stopped_without_the_message_runs_out_the_grace() {
        let gave_up = |step: Step, state: RunLifecycle| {
            let start = Instant::now();
            let mut stopped_since = None;
            assert!(!gives_up(&step, Some(state), &mut stopped_since, start));
            gives_up(
                &step,
                Some(state),
                &mut stopped_since,
                start + NO_ANSWER_GRACE * 2,
            )
        };
        assert!(gave_up(Step::Wait, RunLifecycle::Finished));
        assert!(
            gave_up(Step::Wait, RunLifecycle::Waiting),
            "stopped on a question or an await, with the message gone"
        );
        assert!(!gave_up(Step::Wait, RunLifecycle::Running));
        assert!(!gave_up(Step::Queued, RunLifecycle::Waiting));
        assert!(!gave_up(Step::Unseen, RunLifecycle::Finished));
    }

    /// Time spent stopped before the message was seen in the queue is no evidence against the turn
    /// it is waiting for.
    #[test]
    fn a_look_that_finds_the_message_queued_starts_the_grace_over() {
        let start = Instant::now();
        let mut stopped_since = None;
        let mut gives_up_after = |waited: Duration, step: Step| {
            gives_up(
                &step,
                Some(RunLifecycle::Waiting),
                &mut stopped_since,
                start + waited,
            )
        };
        assert!(!gives_up_after(Duration::ZERO, Step::Wait));
        assert!(!gives_up_after(NO_ANSWER_GRACE / 2, Step::Queued));
        assert!(!gives_up_after(NO_ANSWER_GRACE * 2, Step::Wait));
        assert!(gives_up_after(NO_ANSWER_GRACE * 4, Step::Wait));
    }

    #[test]
    fn an_answer_from_before_dispatch_is_not_this_messages_answer() {
        let turns = [
            turn("user", "first", 1),
            turn("assistant", "first answer", 2),
        ];
        assert_eq!(
            step(Some(RunLifecycle::Finished), &turns, 20, "second"),
            Step::Wait
        );
    }

    #[test]
    fn a_still_streaming_turn_is_not_an_answer() {
        let mut streaming = turn("assistant", "half a sent", 30);
        streaming.pending = true;
        let turns = [turn("user", "hi", 25), streaming];
        assert_eq!(
            step(Some(RunLifecycle::Running), &turns, 20, "hi"),
            Step::Wait
        );
    }

    /// A queue that merged two messages into one turn: neither text matches the merged user turn
    /// exactly, both watchers anchor on it, both find the one answer — and only the first to claim
    /// it posts, so the chat gets one reply for one turn rather than two copies.
    #[test]
    fn a_merged_turn_is_answered_once() {
        let turns = [
            turn("user", "one\n\ntwo", 500),
            turn("assistant", "you said both", 600),
        ];
        let first = step(Some(RunLifecycle::Finished), &turns, 400, "one");
        let second = step(Some(RunLifecycle::Finished), &turns, 450, "two");
        assert_eq!(found(&first, &turns).as_deref(), Some("you said both"));
        assert_eq!(second, first);
        let run = format!("merged-{}", std::process::id());
        assert!(claim(&run, asked_at(&turns, 1)), "first watcher posts");
        assert!(
            !claim(&run, asked_at(&turns, 1)),
            "second watcher stays quiet"
        );
    }

    #[test]
    fn an_answer_waits_for_earlier_ones_and_counts_for_every_message_of_its_turn() {
        let turns = [
            turn("user", "one", 100),
            turn("assistant", "you said one", 200),
            turn("user", "two", 300),
            turn("user", "three", 301),
            turn("assistant", "you said two and three", 400),
            queued("four"),
        ];
        let config = Config::with_root(std::env::temp_dir());
        let entry = |thread: &str, text: &str, since_ms: u64| {
            let watch = Watch {
                agent: "solver".into(),
                run_id: format!("waits-{}", std::process::id()),
                connection: "conn-1".into(),
                thread: thread.into(),
                router_url: String::new(),
                node_token: String::new(),
                text: text.into(),
                since_ms,
            };
            Entry::new(watch, records(&config).manifest_file("never-saved"))
        };
        let _others = [
            entry("chat-1", "one", 90),
            entry("chat-1", "two", 290),
            entry("chat-1", "four", 350),
            entry("chat-2", "one", 90),
            entry("chat-2", "two", 290),
        ];
        let three = entry("chat-1", "three", 291);

        let place = 4;
        let answer = three.answer(Some(RunLifecycle::Running), &turns, place);
        let texts = |watches: &[Arc<Watched>]| -> Vec<_> {
            watches.iter().map(|w| w.watch.text.clone()).collect()
        };
        assert_eq!(answer.text, "you said two and three");
        assert_eq!(texts(&answer.before), ["one"]);
        assert_eq!(texts(&answer.merged), ["two"]);
    }

    /// An answer can be read before it is on record, and is listed without a moment until then.
    #[test]
    fn an_answer_is_the_same_one_once_it_is_recorded() {
        let mut turns = vec![
            turn("user", "one", 500),
            turn("user", "two", 501),
            turn("assistant", "you said one and two", 0),
        ];
        let unrecorded = asked_at(&turns, 2);
        turns[2].at = 600;
        assert_eq!(asked_at(&turns, 2), unrecorded);

        turns.extend([
            turn("user", "three", 700),
            turn("assistant", "you said three", 0),
        ]);
        assert_ne!(asked_at(&turns, 4), unrecorded);
    }

    /// Both are what a store that can't be read answers. The first is also what a deleted run looks
    /// like, but nothing here can tell, and only one of the two is over.
    #[test]
    fn a_run_that_is_not_there_to_see_decides_nothing() {
        assert_eq!(step(None, &[], 20, "hi"), Step::Unseen);
        assert_eq!(
            step(Some(RunLifecycle::Finished), &[], 20, "hi"),
            Step::Unseen
        );
    }

    /// Agents in a store of this test's own, removed with it.
    struct Store {
        agents: Agents,
        root: std::path::PathBuf,
    }

    impl Drop for Store {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.root);
        }
    }

    impl Store {
        fn new(tag: &str) -> Self {
            let root = std::env::temp_dir().join(format!(
                "adi-channels-turn-{tag}-{}-{:?}",
                std::process::id(),
                std::thread::current().id(),
            ));
            let _ = std::fs::remove_dir_all(&root);
            Self {
                agents: Agents::with_config(adi_config::Config::with_root(root.clone())),
                root,
            }
        }

        /// Open a run of `agent` with a person in the model's seat: a real conversation that starts
        /// no engine, and counts against the run cap until [`Self::answer`] ends its turn.
        fn open(&self, agent: &str, message: &str) -> String {
            self.agents
                .save(
                    agent,
                    AgentManifest::<serde_json::Value> {
                        backend: Some(Backend::HarnessAdi),
                        arguments: serde_json::json!({}),
                        ..AgentManifest::default()
                    },
                )
                .unwrap();
            let Launch::Process { run_id, .. } = self.agents.simulate(agent, message).unwrap()
            else {
                panic!("a simulated run is not a terminal");
            };
            run_id
        }

        fn answer(&self, agent: &str, run_id: &str, text: &str) {
            self.agents
                .simulate_turn(agent, run_id, &[SimBlock::Text(text.into())])
                .unwrap();
        }

        fn config(&self) -> Config {
            Config::with_root(&self.root)
        }

        /// A message from a chat of its own that `solver` has just been asked, and the watch
        /// dispatch makes for it.
        fn ask(&self, text: &str) -> Watch {
            let secrets = Secrets::with_config(self.config());
            token::save(&secrets, "telegram", TOKEN).unwrap();
            let agent = "solver".to_string();
            let connection = Connections::with_config(self.config())
                .create("telegram", Target::Agent { agent })
                .unwrap();
            let since_ms = now_ms();
            Watch {
                agent: "solver".into(),
                run_id: self.open("solver", text),
                connection: connection.id,
                thread: "chat-1".into(),
                router_url: String::new(),
                node_token: TOKEN.into(),
                text: text.into(),
                since_ms,
            }
        }

        /// The next message in the chat of `last`, and the watch dispatch makes for it.
        fn follow_up(&self, last: &Watch, text: &str) -> Watch {
            // `since_ms` is all that says which came first, and two real messages are never as close
            // together as these could be.
            std::thread::sleep(Duration::from_millis(2));
            let since_ms = now_ms();
            self.agents
                .reply_as("solver", &last.run_id, text, &[], &[], QueueMode::Asap)
                .unwrap();
            Watch {
                text: text.into(),
                since_ms,
                ..last.clone()
            }
        }

        /// Two follow-ups to `opening` that waited out its answer, and were then asked together and
        /// got one answer between them.
        fn merged_turn(&self, opening: &Watch) -> [Watch; 2] {
            let two = self.follow_up(opening, "two");
            let three = self.follow_up(&two, "three");
            self.answer("solver", &opening.run_id, "you said one");
            // A queue moves only when somebody reads the run.
            let agent = self.agents.get("solver").unwrap().unwrap();
            let _ = self.agents.transcript(&agent, &opening.run_id);
            self.answer("solver", &opening.run_id, "you said two and three");
            [two, three]
        }

        /// `watch` on record and known to the others, as it is before its thread starts.
        fn entry(&self, watch: &Watch) -> Entry {
            Entry::new(watch.clone(), put_on_record(&self.config(), watch))
        }

        /// What the next start of the service does, up to the last of the watches it takes up.
        /// Returns how many there were.
        fn restart(&self, router_url: &str) -> usize {
            let watchers = recover(
                &Connections::with_config(self.config()),
                &self.agents,
                &Secrets::with_config(self.config()),
                router_url,
            )
            .unwrap();
            let count = watchers.len();
            for watcher in watchers {
                watcher.join().unwrap();
            }
            count
        }

        fn on_record(&self) -> Vec<String> {
            records(&self.config())
                .raw_paths_with_ext(adi_config::MANIFEST_EXT)
                .unwrap()
                .iter()
                .map(|path| path.file_name().unwrap().display().to_string())
                .collect()
        }
    }

    const TOKEN: &str = "test-node-token";

    /// The answers a router has been sent so far, without the calls that clear "thinking…".
    fn posted(received: &Receiver<Value>) -> Vec<String> {
        received
            .try_iter()
            .filter_map(|body| Some(body.get("text")?.as_str()?.to_string()))
            .collect()
    }

    /// The run cap stays full for longer than the grace while a follow-up waits its turn. The watch
    /// has to outlast that: nothing else posts the answer once the turn has finally run.
    #[test]
    fn a_follow_up_held_in_the_queue_by_a_full_cap_is_still_answered() {
        let store = Store::new("full-cap");
        store
            .agents
            .set_limits(RunLimits {
                max_concurrent_runs: 1,
                ..RunLimits::default()
            })
            .unwrap();
        let run_id = store.open("solver", "one");
        store.answer("solver", &run_id, "you said one");
        let busy = store.open("busy", "hold the only slot");

        let since_ms = now_ms();
        let sent = store
            .agents
            .reply_as("solver", &run_id, "two", &[], &[], QueueMode::Asap)
            .unwrap();
        assert_eq!(sent, Sent::Queued { place: 1 });

        // The two reads `run` makes each time round, and what they come to.
        let look = || {
            let agent = store.agents.get("solver").unwrap().unwrap();
            let runs = store.agents.runs(&agent);
            let state = runs.iter().find(|r| r.run_id == run_id).map(|r| r.state);
            let turns = store.agents.transcript(&agent, &run_id);
            let look = step(state, &turns, since_ms, "two");
            let answer = found(&look, &turns);
            (state, look, answer)
        };
        let start = Instant::now();
        let mut stopped_since = None;
        for waited in [Duration::ZERO, NO_ANSWER_GRACE * 2] {
            let (state, look, _) = look();
            assert_eq!(state, Some(RunLifecycle::Waiting));
            assert!(
                !gives_up(&look, state, &mut stopped_since, start + waited),
                "gave up on a message still in the queue after {waited:?}"
            );
        }

        // The slot frees, and the watcher's own look is what starts the queued turn.
        store.answer("busy", &busy, "done");
        assert_eq!(look(), (Some(RunLifecycle::Running), Step::Wait, None));

        store.answer("solver", &run_id, "you said two");
        let (_, _, answer) = look();
        assert_eq!(answer.as_deref(), Some("you said two"));
    }

    /// Stopping the service stops its watchers. The runs are processes of their own and go on, so
    /// the answer is written after the last watcher is gone.
    #[test]
    fn an_answer_still_owed_at_a_restart_is_posted_by_the_next_start() {
        let store = Store::new("restart");
        let watch = store.ask("hi");
        put_on_record(&store.config(), &watch);
        store.answer("solver", &watch.run_id, "hello");

        let (url, received) = router(vec![200; 8]);
        assert_eq!(store.restart(&url), 1);
        let (connection, thread) = (&watch.connection, &watch.thread);
        assert_eq!(
            received.try_iter().collect::<Vec<_>>(),
            [
                json!({ "connection": connection, "thread": thread, "status": "" }),
                json!({ "connection": connection, "thread": thread, "text": "hello" }),
            ]
        );
        assert!(store.on_record().is_empty(), "{:?}", store.on_record());
    }

    /// Each of the two watches finds the one answer.
    #[test]
    fn an_answer_owed_to_two_messages_is_posted_once_after_a_restart() {
        let store = Store::new("restart-merged");
        for watch in store.merged_turn(&store.ask("one")) {
            put_on_record(&store.config(), &watch);
        }

        let (url, received) = router(vec![200; 8]);
        assert_eq!(store.restart(&url), 2);
        assert_eq!(posted(&received), ["you said two and three"]);
        assert!(store.on_record().is_empty(), "{:?}", store.on_record());
    }

    /// The service can stop while the watch of the other message is asleep. The next one would find
    /// its record, and no trace of the answer having been posted.
    #[test]
    fn an_answer_takes_every_message_it_was_for_off_the_record() {
        let store = Store::new("merged-record");
        let (url, received) = router(vec![200; 2]);
        let mut one = store.ask("one");
        one.router_url = url;
        let [two, three] = store.merged_turn(&one);
        let four = store.follow_up(&three, "four");
        let [two, three, four] = [two, three, four].map(|watch| store.entry(&watch));

        run(&store.agents, two, |_| {});
        assert_eq!(posted(&received), ["you said two and three"]);
        assert!(!three.0.record.exists());
        assert!(four.0.record.exists(), "it has no answer yet");
    }

    /// The records are read in no particular order, and every watch looks at the same moment.
    #[test]
    fn answers_owed_to_one_chat_are_posted_in_order_after_a_restart() {
        let store = Store::new("restart-order");
        let mut watch = store.ask("1");
        for next in ["2", "3", "4", "5"] {
            store.answer("solver", &watch.run_id, &format!("answer {}", watch.text));
            put_on_record(&store.config(), &watch);
            watch = store.follow_up(&watch, next);
        }

        let (url, received) = router(vec![200; 8]);
        assert_eq!(store.restart(&url), 4);
        assert_eq!(
            posted(&received),
            ["answer 1", "answer 2", "answer 3", "answer 4"]
        );
    }

    #[test]
    fn an_answer_waiting_to_be_posted_again_is_not_overtaken_by_the_next() {
        let store = Store::new("overtaken");
        let (url, received) = router(vec![200, 503, 200, 200, 200]);
        let mut one = store.ask("one");
        one.router_url = url;
        store.answer("solver", &one.run_id, "you said one");
        let two = store.follow_up(&one, "two");
        store.answer("solver", &two.run_id, "you said two");
        let [one, two] = [one, two].map(|watch| store.entry(&watch));

        let (refused, start_two) = channel();
        let (two_waits, wait_for_two) = channel();
        let patience = Duration::from_secs(10);
        std::thread::scope(|scope| {
            let agents = &store.agents;
            scope.spawn(move || {
                let looked = Cell::new(false);
                run(agents, two, |_| {
                    if looked.replace(true) {
                        two_waits.send(()).unwrap();
                        std::thread::sleep(Duration::from_millis(1));
                    } else {
                        start_two.recv_timeout(patience).unwrap();
                    }
                });
            });
            run(agents, one, |wait| {
                if wait == RETRY_AFTER[0] {
                    refused.send(()).unwrap();
                    // An error if it didn't wait but went ahead, which the order below then shows.
                    let _ = wait_for_two.recv_timeout(patience);
                }
            });
        });
        assert_eq!(
            posted(&received),
            ["you said one", "you said one", "you said two"]
        );
    }

    /// Every watch opens the store for itself, at its first look. One that can't be opened lists no
    /// runs, just like one from which the run was deleted.
    #[test]
    fn an_answer_survives_a_store_that_cannot_be_read_for_a_while() {
        let store = Store::new("unreadable");
        let (url, received) = router(vec![200; 2]);
        let mut watch = store.ask("hi");
        watch.router_url = url;
        store.answer("solver", &watch.run_id, "hello");
        let entry = store.entry(&watch);

        let sessions = store.root.join("sessions");
        let aside = store.root.join("sessions-aside");
        std::fs::rename(&sessions, &aside).unwrap();
        std::fs::write(&sessions, "in the way").unwrap();
        std::thread::scope(|scope| {
            // On a thread of its own because this one has the store open already.
            scope.spawn(|| {
                let looks = Cell::new(0);
                run(&store.agents, entry, |_| {
                    assert!(looks.get() < 10, "still looking");
                    if looks.replace(looks.get() + 1) == 2 {
                        assert_eq!(store.on_record().len(), 1);
                        std::fs::remove_file(&sessions).unwrap();
                        std::fs::rename(&aside, &sessions).unwrap();
                    }
                });
            });
        });
        assert_eq!(posted(&received), ["hello"]);
        assert!(store.on_record().is_empty(), "{:?}", store.on_record());
    }

    #[test]
    fn records_that_are_of_no_use_do_not_hold_up_the_others() {
        let store = Store::new("restart-odd");
        let config = store.config();
        records(&config)
            .write_raw("cut-short.toml", b"agent = \"solver\"\nrun_id = ")
            .unwrap();
        let mut too_old = store.ask("still there?");
        store.answer("solver", &too_old.run_id, "sorry, yes");
        too_old.since_ms -= u64::try_from(GIVE_UP_AFTER.as_millis()).unwrap() + 1;
        put_on_record(&config, &too_old);
        let hung_up = store.ask("bye");
        store.answer("solver", &hung_up.run_id, "bye");
        put_on_record(&config, &hung_up);
        Connections::with_config(config.clone())
            .remove(&hung_up.connection)
            .unwrap();
        let owed = store.ask("hi");
        store.answer("solver", &owed.run_id, "hello");
        put_on_record(&config, &owed);
        let agent = "solver".to_string();
        let no_token = Connections::with_config(config.clone())
            .create("slack", Target::Agent { agent })
            .unwrap();
        let connection = no_token.id;
        let no_token = put_on_record(&config, &Watch { connection, ..owed });

        let (url, received) = router(vec![200; 8]);
        assert_eq!(store.restart(&url), 1);
        assert_eq!(posted(&received), ["hello"]);
        // Dropped is what nobody waits for any more. These two may still be posted once put right.
        let mut kept = store.on_record();
        kept.sort();
        let no_token = no_token.path().file_name().unwrap().to_str().unwrap();
        assert_eq!(kept, [no_token, "cut-short.toml"]);
    }

    /// One bad moment at the router, or on the way there, is no reason to lose the answer.
    #[test]
    fn an_answer_the_router_refuses_is_posted_again() {
        let store = Store::new("retry");
        let mut watch = store.ask("hi");
        store.answer("solver", &watch.run_id, "hello");
        let (url, received) = router(vec![200, 503, 200]);
        watch.router_url = url;

        let waits = RefCell::new(Vec::new());
        run(&store.agents, store.entry(&watch), |wait| {
            waits.borrow_mut().push(wait);
        });
        assert_eq!(posted(&received), ["hello", "hello"]);
        assert_eq!(waits.into_inner(), [FIRST_POLL, RETRY_AFTER[0]]);
        assert!(store.on_record().is_empty(), "{:?}", store.on_record());
    }

    #[test]
    fn an_answer_the_router_will_not_take_is_kept_for_the_next_start() {
        let store = Store::new("retry-in-vain");
        let mut watch = store.ask("hi");
        store.answer("solver", &watch.run_id, "hello");
        let (url, received) = router(vec![200, 503, 503, 503, 503]);
        watch.router_url = url;

        run(&store.agents, store.entry(&watch), |_| {});
        assert_eq!(posted(&received), ["hello"; RETRY_AFTER.len() + 1]);
        assert_eq!(store.on_record().len(), 1);

        // The next start is a new process, where nobody has claimed the answer yet.
        let mut claimed = POSTED.lock().unwrap();
        claimed
            .as_mut()
            .unwrap()
            .retain(|(run, _)| *run != watch.run_id);
        drop(claimed);
        let (url, received) = router(vec![200; 8]);
        assert_eq!(store.restart(&url), 1);
        assert_eq!(posted(&received), ["hello"]);
        assert!(store.on_record().is_empty(), "{:?}", store.on_record());
    }

    /// `deliver` with a router that fails with each of `failures` in turn, by whether the chat may
    /// have got the answer, and takes it after that. Returns whether it did, and the waits.
    fn deliver_after(failures: &[bool]) -> (bool, Vec<Duration>) {
        let failures = RefCell::new(failures.iter());
        let waits = RefCell::new(Vec::new());
        let send = || match failures.borrow_mut().next() {
            Some(&maybe_posted) => Err(SendFailure {
                error: Box::new(Error::Http("no luck".into())),
                maybe_posted,
            }),
            None => Ok(()),
        };
        let delivered = deliver("chat", send, |wait| waits.borrow_mut().push(wait));
        (delivered, waits.into_inner())
    }

    /// Nothing can get into the chat twice while nothing gets as far as the router.
    #[test]
    fn a_router_that_cannot_be_reached_is_tried_again_for_hours() {
        let (delivered, waits) = deliver_after(&[false; 100]);
        assert!(delivered);
        assert_eq!(waits.len(), 100);
        assert_eq!(waits[..3], RETRY_AFTER);
        assert!(waits[3..].iter().all(|wait| *wait == RETRY_AFTER[2]));

        let (delivered, waits) = deliver_after(&[false; 1000]);
        assert!(!delivered);
        let waited: Duration = waits.iter().sum();
        assert!(waited >= GIVE_UP_AFTER && waited < GIVE_UP_AFTER + RETRY_AFTER[2]);
    }

    #[test]
    fn only_attempts_that_may_have_got_through_are_counted() {
        let offline_first = [vec![false; 20], vec![true; RETRY_AFTER.len()]].concat();
        assert!(deliver_after(&offline_first).0);
        let once_too_often = [offline_first, vec![true]].concat();
        assert!(!deliver_after(&once_too_often).0);
    }

    #[test]
    fn a_watch_is_on_record_without_its_token_until_the_answer_is_posted() {
        let store = Store::new("record");
        let mut watch = store.ask("two\r\nlines, a \"quote\" and a bell: \u{7}");
        let (url, received) = router(vec![200; 8]);
        watch.router_url = url;

        spawn(&store.config(), store.agents.clone(), watch.clone());
        let names = store.on_record();
        assert_eq!(
            names.len(),
            1,
            "a restart from here on would lose the answer"
        );
        let record: ConfigFile<Watch> = records(&store.config()).file(&names[0]);
        let raw = std::fs::read_to_string(record.path()).unwrap();
        assert!(!raw.contains(TOKEN), "{raw}");
        // The message is found among the run's turns by its text.
        assert_eq!(record.load().unwrap().text, watch.text);

        store.answer("solver", &watch.run_id, "hello");
        let deadline = Instant::now() + Duration::from_secs(10);
        while !store.on_record().is_empty() {
            assert!(Instant::now() < deadline, "the watch is still on record");
            std::thread::sleep(Duration::from_millis(5));
        }
        assert_eq!(posted(&received), ["hello"]);
    }
}
