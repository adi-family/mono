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

use std::collections::HashSet;
use std::sync::{Mutex, PoisonError};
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
use crate::router_api::RouterApi;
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
/// as the answer (a launch that failed without writing anything) rather than a turn that hasn't
/// started yet — a message leaves the queue a moment before its turn is recorded, and reads exactly
/// like this in between.
const NO_ANSWER_GRACE: Duration = Duration::from_secs(60);
/// The waits between attempts to post one answer: enough to outlast a router deploy or a network
/// that is just coming back. Only a few, because the router cannot tell a repeat from a new message.
/// When an attempt failed half-way through a long answer, or only its confirmation was lost, the
/// chat gets the same text again.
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

/// Assistant turns already posted, as `(run, recorded-at)`. Two messages a queue merged into one
/// turn both find that turn's answer; the first watcher to get here posts it, the other stays
/// quiet — one turn, one reply.
static POSTED: Mutex<Option<HashSet<(String, u64)>>> = Mutex::new(None);

/// Claim an answer for posting; `false` if another watcher already did.
fn claim(run_id: &str, at: u64) -> bool {
    POSTED
        .lock()
        .unwrap_or_else(PoisonError::into_inner)
        .get_or_insert_with(HashSet::new)
        .insert((run_id.to_string(), at))
}

/// What one look at the run decided.
#[derive(Debug, PartialEq, Eq)]
enum Step {
    Wait,
    /// The message has not been asked yet: it is in the run's queue, behind the answer being
    /// written or held there by a full run cap. However long that lasts it is not a failure, and
    /// nobody else would post its answer — or even start its turn, where nothing else reads the
    /// run: a queue moves only when somebody does.
    Queued,
    /// The turn is over; post this answer (text, and when it was recorded) if any, and stop.
    Done(Option<(String, u64)>),
}

/// One look. `state` is `None` when the run is no longer listed at all (deleted under us).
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
    let mine = |t: &&Turn| t.role == "user" && !t.pending && t.at >= since_ms;
    let said = |t: &Turn| t.text.trim() == text.trim();
    let own = turns.iter().position(|t| mine(&t) && said(t));
    if own.is_none() && turns.iter().any(|t| t.queued && said(t)) {
        return Step::Queued;
    }
    let own = own.or_else(|| turns.iter().position(|t| mine(&t)));
    let answer = own.and_then(|i| {
        turns[i + 1..]
            .iter()
            .find(|t| t.role == "assistant" && !t.pending)
            .map(|t| (t.text.clone(), t.at))
    });
    match (answer, state) {
        (Some(answer), _) => Step::Done(Some(answer)),
        (None, None) => Step::Done(None),
        (None, Some(_)) => Step::Wait,
    }
}

/// Whether the watch ends at this look with nothing to post: the run has sat stopped for all of
/// [`NO_ANSWER_GRACE`] with the message neither queued nor answered. `stopped_since` is when that
/// began, carried from one look to the next and cleared by any look that finds the answer still on
/// its way.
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
    start(agents, watch, record);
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
    let mut watchers = Vec::new();
    for path in records.raw_paths_with_ext(adi_config::MANIFEST_EXT)? {
        let Some(id) = path.file_stem().and_then(std::ffi::OsStr::to_str) else {
            continue;
        };
        let record = records.manifest_file(id);
        match resume(&record, connections, secrets, router_url) {
            Ok(Some(watch)) => watchers.push(start(agents.clone(), watch, record)),
            Ok(None) => drop_record(&record),
            Err(e) => {
                warn!(record = %path.display(), error = %e, "couldn't take up a channel turn's watch; skipping it");
            }
        }
    }
    Ok(watchers)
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

fn start(agents: Agents, watch: Watch, record: ConfigFile<Watch>) -> JoinHandle<()> {
    std::thread::spawn(move || run(&agents, &watch, &record, std::thread::sleep))
}

/// One watch, from its first look to the end of its record. `sleep` is [`std::thread::sleep`], a
/// parameter only so that a test need not wait.
fn run(agents: &Agents, watch: &Watch, record: &ConfigFile<Watch>, sleep: impl Fn(Duration)) {
    let started = Instant::now();
    let mut poll = FIRST_POLL;
    let mut stopped_since: Option<Instant> = None;
    let answer = loop {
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
        if let Step::Done(answer) = look {
            break answer;
        }
        if gives_up(&look, state, &mut stopped_since, Instant::now()) {
            break None;
        }
    };
    let answer = answer.and_then(|(text, at)| claim(&watch.run_id, at).then_some(text));
    if post(watch, answer.as_deref(), sleep) {
        drop_record(record);
    }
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
    let mut waits = RETRY_AFTER.into_iter();
    loop {
        let Err(e) = router.send(
            &watch.node_token,
            &watch.connection,
            Some(&watch.thread),
            text,
        ) else {
            return true;
        };
        let Some(wait) = waits.next() else {
            warn!(connection = %watch.connection, error = %e, "couldn't post a channel turn's answer back; the next start will try again");
            return false;
        };
        warn!(connection = %watch.connection, error = %e, retry_in = ?wait, "couldn't post a channel turn's answer back");
        sleep(wait);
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
    use std::cell::RefCell;
    use std::sync::mpsc::Receiver;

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

    fn done(text: &str, at: u64) -> Step {
        Step::Done(Some((text.to_string(), at)))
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
        assert_eq!(
            step(Some(RunLifecycle::Running), &turns, 28_900, "afafa"),
            done("you said afafa", 30_154)
        );
        assert_eq!(
            step(Some(RunLifecycle::Finished), &turns, 31_050, "afa"),
            done("you said afa", 32_651)
        );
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
    /// else after the message was dropped, by a person or by a launch that failed. Only the first
    /// will ever answer it.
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
        assert_eq!(
            step(Some(RunLifecycle::Finished), &turns, 200, "two"),
            done("you said two", 600)
        );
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
        assert_eq!(first, done("you said both", 600));
        assert_eq!(second, first);
        let run = format!("merged-{}", std::process::id());
        assert!(claim(&run, 600), "first watcher posts");
        assert!(!claim(&run, 600), "second watcher stays quiet");
    }

    #[test]
    fn a_run_that_vanished_ends_the_watch_with_nothing_to_say() {
        assert_eq!(step(None, &[], 20, "hi"), Step::Done(None));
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
            (state, step(state, &turns, since_ms, "two"))
        };
        let start = Instant::now();
        let mut stopped_since = None;
        for waited in [Duration::ZERO, NO_ANSWER_GRACE * 2] {
            let (state, found) = look();
            assert_eq!(state, Some(RunLifecycle::Waiting));
            assert!(
                !gives_up(&found, state, &mut stopped_since, start + waited),
                "gave up on a message still in the queue after {waited:?}"
            );
        }

        // The slot frees, and the watcher's own look is what starts the queued turn.
        store.answer("busy", &busy, "done");
        assert_eq!(look(), (Some(RunLifecycle::Running), Step::Wait));

        store.answer("solver", &run_id, "you said two");
        let (_, found) = look();
        assert!(
            matches!(&found, Step::Done(Some((text, _))) if text == "you said two"),
            "got: {found:?}"
        );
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

    /// Follow-ups that waited out the same answer are asked together and get one answer between
    /// them, which each of their watches finds.
    #[test]
    fn an_answer_owed_to_two_messages_is_posted_once_after_a_restart() {
        let store = Store::new("restart-merged");
        let opening = store.ask("one");
        let run_id = &opening.run_id;
        for text in ["two", "three"] {
            let since_ms = now_ms();
            store
                .agents
                .reply_as("solver", run_id, text, &[], &[], QueueMode::Asap)
                .unwrap();
            let text = text.to_string();
            put_on_record(
                &store.config(),
                &Watch {
                    text,
                    since_ms,
                    ..opening.clone()
                },
            );
        }
        store.answer("solver", run_id, "you said one");
        // A queue moves only when somebody reads the run.
        let agent = store.agents.get("solver").unwrap().unwrap();
        let _ = store.agents.transcript(&agent, run_id);
        store.answer("solver", run_id, "you said two and three");

        let (url, received) = router(vec![200; 8]);
        assert_eq!(store.restart(&url), 2);
        assert_eq!(posted(&received), ["you said two and three"]);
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
        let record = put_on_record(&store.config(), &watch);

        let waits = RefCell::new(Vec::new());
        run(&store.agents, &watch, &record, |wait| {
            waits.borrow_mut().push(wait);
        });
        assert_eq!(posted(&received), ["hello", "hello"]);
        assert_eq!(waits.into_inner(), [FIRST_POLL, RETRY_AFTER[0]]);
        assert!(!record.exists());
    }

    #[test]
    fn an_answer_the_router_will_not_take_is_kept_for_the_next_start() {
        let store = Store::new("retry-in-vain");
        let mut watch = store.ask("hi");
        store.answer("solver", &watch.run_id, "hello");
        let (url, received) = router(vec![200, 503, 503, 503, 503]);
        watch.router_url = url;
        let record = put_on_record(&store.config(), &watch);

        run(&store.agents, &watch, &record, |_| {});
        assert_eq!(posted(&received), ["hello"; RETRY_AFTER.len() + 1]);
        assert!(record.exists());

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
        assert!(!record.exists());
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
