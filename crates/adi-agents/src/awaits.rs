//! Awaits — how a run asks to be woken again.
//!
//! A harness turn ends when the model stops calling tools. Everything it was waiting on ends with
//! it: a build that had not finished, a task nobody had created yet, an hour that had not passed.
//! An **await** is the run's own answer to that — a note it leaves for itself saying *wake this
//! conversation when…*, registered with the [`Await`](crate::backends::harness) tool and honored
//! long after the turn that wrote it exited.
//!
//! Three things make one up, and they compose:
//!
//! * **[`events`](Await::events)** — [platform event](adi_events) patterns. A published event whose
//!   name matches is a *candidate* to wake on.
//! * **[`at`](Await::at)** — a deadline. When it passes, that too is a candidate.
//! * **[`check`](Await::check)** — a shell command that decides whether a candidate is really the
//!   moment. Exit 0 wakes the run; anything else leaves the await registered and waiting. This is
//!   the difference between "wake me when *any* task changes" and "wake me when the task I care
//!   about is actually done" — the event says *look now*, the check says *yes, now*.
//!
//! A timer plus a check is a **poll**: a check that says "not yet" re-arms the deadline by
//! [`every`](Await::every), so `every_seconds: 60` with a check is "look every minute until it's
//! true". A candidate with no check wakes immediately.
//!
//! Waking delivers a new user turn into the same conversation, carrying the run's own
//! [`note`](Await::note), what happened, and what the check printed. The next turn replays the whole
//! transcript, so the run comes back with everything it knew — this is a continuation, not a new
//! run. If a turn happens to be in flight the message waits in that conversation's queue, exactly
//! like anything else said mid-answer.
//!
//! It is deliberately *not* [`Agents::reply`](crate::Agents::reply). A reply is a person speaking,
//! and a person speaking into a conversation that has stopped to ask them something is answering
//! it — so a wake sent that way would settle the run's own [question](crate::store::Ask) with this
//! note, and leave whoever it was actually asked of with nothing left to answer. A wake goes
//! through the delivery half alone.
//!
//! **An await fires once.** Whoever deletes its record has claimed it, so of two callers racing on
//! the same await (the event side and the timer side both live in the app) only one wakes the run. A
//! run that wants to keep watching registers again from the turn it wakes into.
//!
//! **Its message is queued before the record goes.** The record is all that says that the run will go
//! on, and from then on the message says it. The other way round there would be a moment with
//! neither, in which a look takes the run for finished and a crash loses the wake. A crash between
//! the two wakes the run twice instead.
//!
//! # An action can register one for you
//!
//! A run does not have to think of this itself. Any action that *starts* something and returns
//! before it ends — launching another agent, most obviously — can call [`follow_up`] and register
//! the wake on its caller's behalf, then say so in what it prints. The run reads "it is running,
//! and you will be told when it ends" instead of a run id it would otherwise have to remember to go
//! back and poll. [`caller`] is what makes that possible: `ADI_AGENT` and `ADI_RUN_ID` are in the
//! environment of every command a turn runs, so a command knows which conversation to wake without
//! being passed anything.
//!
//! Such a wake must be exact, which is what [`when`](Await::when) is for: `adi.agents.run.finished`
//! fires for every run on the machine, and an await matching the name alone would wake its
//! conversation on a stranger's ending. Filtering the payload down to the one `run_id` is the
//! difference between a wake and a false alarm.
//!
//! And it must be refusable — a wake the run never asked for cannot be one it is stuck with. So a
//! pending await can be dropped ([`ignore`]) or changed in place ([`update`]), both scoped to the
//! conversation that owns it. Changing beats replacing: an await rewritten in place never stops
//! watching, where dropping one and registering another leaves a gap the thing being waited on can
//! finish inside.
//!
//! Nothing here polls or listens: this crate is the store and the decision. The app owns the clock
//! and feeds it — [`on_event`] when the dispatcher drains a published event, [`tick`] once a second
//! for deadlines and expiry.

use std::collections::BTreeMap;
use std::fmt::Write as _;
use std::path::PathBuf;
use std::process::Command;

use adi_config::{Config, now_unix};
use adi_events::Events;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::Agents;
use crate::backends::harness::tools::wait_with_timeout;
use crate::backends::jobs;
use crate::error::{Error, Result};
use crate::marker::{Marker, Woke};

const MODULE: &str = "awaits";
const RECORD_EXT: &str = "json";

/// Where retired-without-delivery records live — see [`Retired`]. Not `.json`, on purpose: [`list`]
/// scans [`RECORD_EXT`] for pending awaits, and this file must never be read back as one.
const RETIRED_FILE: &str = "retired.log";

/// How many [`Retired`] records [`Awaits::retired_for_conversation`] keeps. Bounded so a
/// conversation that triggers this often cannot grow the file without limit — the newest entries
/// are the ones worth a look, and `agents awaits list --history` is a diagnostic, not an archive.
const HISTORY_LIMIT: usize = 200;

/// How many awaits one conversation may have pending. A run that registers a wake per turn without
/// ever consuming one would otherwise fill the store; hitting this is a mistake the model should
/// read about and correct, hence the message rather than a silent drop.
const MAX_PER_CONVERSATION: usize = 8;

/// How long a [`check`](Await::check) may run before it is killed and read as "not yet". Short,
/// because checks run on the app's await worker one after another: a check is a question, not the
/// work.
const CHECK_TIMEOUT_MS: u64 = 20_000;

/// How much of a check's output travels with the wake.
const MAX_CHECK_OUTPUT: usize = 4_000;

/// How long an await lives when its run named no deadline of its own. It exists so an abandoned
/// conversation's awaits don't sit in the store for ever; reaching it drops the await quietly
/// (see [`Await::expiry_wakes`]).
const DEFAULT_LIFETIME_SECS: u64 = 7 * 24 * 60 * 60;

/// How long after registration an await is still checked against the event log's recent tail —
/// see [`already_published`] (ADI-MONO-216).
///
/// An await's own patterns only ever see events published *after* it exists: [`on_event`] is fed
/// by a live dispatcher that hands each event to whatever is pending at the moment it arrives, and
/// an await registered a beat too late for that moment is invisible to it forever after. The gap is
/// real whenever the thing being waited on is acted on first and subscribed to second — launching a
/// run, starting a background job — because the action can finish before the follow-up write lands.
/// Bounded to a short window rather than checked for ever: past it, [`on_event`]'s own push delivery
/// has had every chance to see anything that actually happened since, and an await that old
/// replaying the whole tail on every tick would be paying for a race that is no longer possible.
const REPLAY_WINDOW_SECS: u64 = 60;

/// The most rows [`already_published`] reads past [`Await::baseline_seq`] in one look — cheap
/// regardless of retention (the app keeps events for up to 30 days), because this is an indexed
/// range scan bounded by row count, not a scan of however much history happens to still be on
/// disk. The baseline is already an exact floor, so this is purely a cost cap for the pathological
/// case of thousands of events landing in the gap before registration, not a second window layered
/// on top of it the way reading backward from the log's tip used to be before ADI-MONO-216's own
/// regression (an await with no baseline of its own matching whatever had happened in the last
/// [`REPLAY_LOOKBACK`] rows, however long ago).
const REPLAY_LOOKBACK: u64 = 5_000;

/// How long a poll's own deadline may sit overdue, while it is still pending, before the run
/// holding it is declared abandoned (ADI-55) rather than merely waiting on a scheduler a touch
/// behind — see [`crate::Agents::reap_abandoned_run`]'s own call site below, which also requires
/// [`Await::every`] to be set before applying this at all.
///
/// [`consider`] rearms a poll's own `at` to `now + every` on every single "not yet", so a
/// deadline still this far in the past, with the await still on file, cannot be a slow poll. It
/// can only mean nothing has looked at it in all that time: the scheduler itself stopped
/// ticking, for however long it takes an operator to notice and restart `adi-app`, not a blip
/// [`adi_events::supervise`] already recovers from within a second. Far longer than that
/// recovery window, so a brief stall and restart never reaps a run that was about to resolve on
/// its own moments later.
///
/// Gated on [`Await::every`] because a bare one-shot timer (no `every`, with or without a check —
/// [`register`] turns a checked deadline into a poll the moment it has one) has no way to sit
/// abandoned in the first place: [`consider`]'s own `Cause::Timer` branch wakes it outright the
/// very next tick, due or overdue by a second or a year alike. Without this gate, every test that
/// back-dates a one-shot await's `at` to simulate "already due" (`have_wait`'s own "wake" case,
/// among others) would read as abandoned instead.
const ABANDONED_AFTER_SECS: u64 = 30 * 60;

/// How many consecutive "not yet"s from a poll's own check are worth a warning (ADI-MONO-129).
///
/// Not an action on its own — [`tick`] still leaves the await registered — only a signal, logged
/// once per await rather than every tick, that whatever this is waiting for may never come. A check
/// that can never read "yes" — the bug this exists for inverted one — would otherwise sit unnoticed
/// until [`Await::expires_at`], which may be days off.
const STALE_CHECK_FAILURES: u32 = 50;

/// How many times in a row a check may fail to *run* before the conversation is told.
///
/// "Not yet" is an answer; exit 127 is not. A check whose command is not on the scheduler's
/// `PATH`, or whose directory is gone, was never asked anything and never will be — and until this
/// existed it polled in silence until [`Await::expires_at`], which is how one await on
/// hetzner-nosh reached 4,852 consecutive failures with nobody told. More than one, so a binary
/// being replaced mid-update does not spend a wake.
const BROKEN_CHECK_LIMIT: u32 = 3;

/// How much of a failing check's output is kept on the record for `agents awaits list`.
const LAST_CHECK_OUTPUT: usize = 400;

/// Where the scheduler leaves its heartbeat — see [`Scheduler`]. Not `.json`, for the reason
/// [`RETIRED_FILE`] is not.
const TICK_FILE: &str = "tick";

/// How long without a heartbeat before the scheduler is called stalled.
///
/// A pass over the store runs each due check in turn, each may take [`CHECK_TIMEOUT_MS`], and the
/// heartbeat is refreshed between awaits — so the longest honest silence is one check plus one
/// wake's delivery. Three times that is not a slow pass.
pub const STALLED_AFTER_SECS: u64 = 90;

/// A registered wake: who to wake, on what, and how to be sure.
///
/// Written by the `Await` tool from inside a turn, read by the app. Unknown fields are ignored so
/// the record can gain fields without stranding awaits an older build wrote.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Await {
    /// This await's id — also its `<id>.json` file stem, and what the wake message names.
    pub id: String,
    /// The agent whose conversation is woken.
    pub agent: String,
    /// The conversation id to reply into.
    pub conv: String,
    /// The run's note to its future self, handed back verbatim on waking.
    #[serde(default)]
    pub note: String,
    /// Event-name patterns that make a wake a candidate, matched by [`adi_events::matches`] —
    /// `adi.tasks.created`, `adi.tasks.*` (one segment), `adi.**` (the tail).
    #[serde(default)]
    pub events: Vec<String>,
    /// Payload fields a matching event must *all* carry for it to be a candidate — the difference
    /// between "wake me when a run finishes" and "wake me when **this** run finishes".
    ///
    /// Compared against the event's top-level JSON fields as text, so `run_id` reads a string and
    /// `is_error` reads `true`. Only events are filtered: a timer carries no payload, and a deadline
    /// comes due whatever is written here.
    #[serde(default)]
    pub when: BTreeMap<String, String>,
    /// The next deadline, as Unix epoch seconds. Passing it is a candidate, just like an event.
    #[serde(default)]
    pub at: Option<u64>,
    /// How long to wait before looking again when a [`check`](Self::check) says "not yet" — what
    /// turns a deadline into a poll. Set from the request's `every_seconds`, or from its
    /// `after_seconds` when a check is present, since a guarded deadline is a poll however it was
    /// spelled. Without a check there is nothing to re-arm for: the first deadline wakes the run.
    #[serde(default)]
    pub every: Option<u64>,
    /// The command that decides whether a candidate is really the moment: exit 0 wakes the run,
    /// anything else leaves this await registered. Runs in [`cwd`](Self::cwd) with the cause in its
    /// environment; its output travels with the wake.
    #[serde(default)]
    pub check: Option<String>,
    /// Where the check runs — the directory the registering turn was working in, so a relative path
    /// in a check means what it meant to the run that wrote it.
    #[serde(default)]
    pub cwd: String,
    /// When to give up, as Unix epoch seconds.
    #[serde(default)]
    pub expires_at: Option<u64>,
    /// Whether reaching [`expires_at`](Self::expires_at) wakes the run (it asked for a deadline and
    /// deserves to hear that it lapsed) or simply drops the await (it named none, and this is only
    /// [`DEFAULT_LIFETIME_SECS`] tidying up).
    #[serde(default)]
    pub expiry_wakes: bool,
    /// When it was registered, as Unix epoch seconds.
    #[serde(default)]
    pub created_at: u64,
    /// The event log's position at the moment this await's wait logically began — the floor
    /// [`already_published`] replays from, so nothing published before it can ever be read as the
    /// first thing that happened (ADI-MONO-216's own regression: `REPLAY_WINDOW_SECS` bounded
    /// which awaits got replayed, but the replay itself read the log's last [`REPLAY_LOOKBACK`]
    /// rows with no floor of its own, so a pattern with no `when` woke on anything that matched
    /// in that whole tail, however old).
    ///
    /// Set by [`register`] from [`Request::baseline_seq`] when the caller supplied one — an
    /// action that already acted before asking to register (see [`follow_up`]) knows the real
    /// moment the wait began better than "whenever this record happened to land" — or from the
    /// log's own current tip otherwise, which is what makes a bare `Await` call wait on the
    /// *next* match rather than replay one that happened before anyone asked.
    #[serde(default)]
    pub baseline_seq: u64,
    /// Consecutive times a timer candidate's [`check`](Self::check) has said "not yet". Reset by
    /// [`update`] and whenever the check passes (the await is gone by then, so nothing is left to
    /// reset). What lets [`tick`] flag a poll whose check may never agree, well before
    /// [`expires_at`](Self::expires_at) — see [`STALE_CHECK_FAILURES`].
    #[serde(default, skip_serializing_if = "is_zero")]
    pub fails: u32,
    /// Consecutive times the check could not be *run* at all — see [`BROKEN_CHECK_LIMIT`].
    #[serde(default, skip_serializing_if = "is_zero")]
    pub broken: u32,
    /// What the check last said when it did not agree, so a pending await shows why it is still
    /// pending instead of only that it is.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_check: Option<LastCheck>,
    /// When set, this await is waiting for the user to complete an MCP OAuth 2.1 login, and the
    /// chat UI renders a direct Sign in button for `(server, agent)`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mcp_auth: Option<AwaitMcpAuth>,
    /// When set, this await is waiting for the user to review and approve (or decline) sending a
    /// bug/feedback/feature report staged by `ReportToAdi`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub adi_report: Option<AwaitAdiReport>,
}

/// Metadata attached to an [`Await`] created by `ReportToAdi` when user confirmation is required,
/// so the chat UI renders a review card with Send / Decline actions.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AwaitAdiReport {
    pub report_id: String,
    pub kind: String,
    pub title: String,
    pub description: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub severity: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub component: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub context: Option<String>,
}

/// Metadata attached to an [`Await`] created by the `McpAuth` tool so the UI can render a
/// one-click Sign in button for the right MCP server and scope (per-agent override or global).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AwaitMcpAuth {
    pub server: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub server_name: Option<String>,
}

/// The most recent "not yet" from an await's check.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LastCheck {
    /// When it ran, as Unix epoch seconds.
    pub at: u64,
    /// Its exit code; `None` when it was killed or never started.
    #[serde(default)]
    pub exit: Option<i32>,
    /// The tail of what it printed.
    #[serde(default)]
    pub output: String,
}

#[allow(clippy::trivially_copy_pass_by_ref)]
fn is_zero(n: &u32) -> bool {
    *n == 0
}

impl Await {
    /// Whether a published event named `name` is a candidate for this await.
    #[must_use]
    pub fn wants_event(&self, name: &str) -> bool {
        self.events
            .iter()
            .any(|pattern| adi_events::matches(pattern, name))
    }

    /// Whether a published event is a candidate: its name matches a pattern *and* its payload
    /// carries every field [`when`](Self::when) names.
    ///
    /// The payload half is what lets an action register an exact wake on its caller's behalf.
    /// `adi.agents.run.finished` is published for every run on the machine, so an await matching the
    /// name alone would wake a conversation on a stranger's ending and it would read it as its own.
    #[must_use]
    pub fn wants(&self, name: &str, payload: &str) -> bool {
        self.wants_event(name) && self.payload_matches(payload)
    }

    /// Whether `payload` carries every field [`when`](Self::when) names.
    ///
    /// A payload that is not a JSON object matches *nothing* rather than everything: a filter that
    /// silently stops filtering is worse than one that never fires, because the run reads whatever
    /// arrives as the thing it asked for.
    fn payload_matches(&self, payload: &str) -> bool {
        if self.when.is_empty() {
            return true;
        }
        let Ok(Value::Object(fields)) = serde_json::from_str::<Value>(payload) else {
            return false;
        };
        self.when.iter().all(|(field, want)| {
            fields.get(field).is_some_and(|found| match found {
                Value::String(text) => text == want,
                other => other.to_string() == *want,
            })
        })
    }

    /// A one-line description of what this await is waiting for, for the tool's reply to the model
    /// and for anything that lists pending wakes.
    #[must_use]
    pub fn describe(&self) -> String {
        self.describe_with(|at| format!("in {}s", at.saturating_sub(now_unix())))
    }

    /// [`describe`](Self::describe) with the deadline as a wall clock — "at 14:05 UTC" — rather
    /// than a countdown, so the sentence only changes when the await does.
    ///
    /// For anything that re-reads it on a poll. The countdown changes every second, so a panel
    /// polling it sees a changed record on every tick and redraws whatever shows it, however
    /// still the wake itself is.
    #[must_use]
    pub fn describe_stable(&self) -> String {
        self.describe_with(|at| format!("at {}", crate::llm::holds::clock(at)))
    }

    fn describe_with(&self, deadline: impl Fn(u64) -> String) -> String {
        let mut parts = Vec::new();
        if !self.events.is_empty() {
            let mut on = format!("on {}", self.events.join(", "));
            if !self.when.is_empty() {
                let fields: Vec<String> = self
                    .when
                    .iter()
                    .map(|(field, value)| format!("{field}={value}"))
                    .collect();
                let _ = write!(on, " carrying {}", fields.join(", "));
            }
            parts.push(on);
        }
        if let Some(at) = self.at {
            parts.push(match self.every {
                Some(every) => format!("{}, then every {every}s", deadline(at)),
                None => deadline(at),
            });
        }
        if parts.is_empty() {
            parts.push("on nothing".to_string());
        }
        let mut text = parts.join(" or ");
        if self.check.is_some() {
            text.push_str(", if the check passes");
        }
        text
    }
}

/// Why an await is being considered — and, when it wakes, what the run is told happened.
#[derive(Debug, Clone, Copy)]
pub enum Cause<'a> {
    /// A published event matched one of the await's patterns.
    Event {
        /// The event's concrete dotted name.
        name: &'a str,
        /// Its JSON body, as published.
        payload: &'a str,
    },
    /// The await's deadline came due.
    Timer,
    /// The await ran out of time without ever firing.
    Expired,
    /// Its subject had already ended, so it was retired without its own check ever being asked
    /// (ADI-MONO-129 (2)) — a background job it watched, by id.
    Dead {
        /// The job's id, for the wake message.
        job_id: &'a str,
    },
    /// Its check cannot be run at all, so it was never going to agree — see
    /// [`BROKEN_CHECK_LIMIT`].
    Broken,
}

impl Cause<'_> {
    /// The word the check reads as `$ADI_CAUSE`. Unreachable for [`Cause::Dead`], whose check never
    /// runs — kept here anyway so this stays the one place every cause names itself.
    fn tag(&self) -> &'static str {
        match self {
            Self::Event { .. } => "event",
            Self::Timer => "timer",
            Self::Expired => "expired",
            Self::Dead { .. } => "dead",
            Self::Broken => "broken",
        }
    }
}

/// One await that fired, reported back so the app can log it. `error` is set when no turn comes of
/// it: because its conversation can take no message, because the turn could not start, which the chat
/// says as well, or because the message could not be queued. In the last case the await is still
/// registered, and fires again at the next [`tick`].
#[derive(Debug, Clone)]
pub struct Woken {
    pub id: String,
    pub agent: String,
    pub conv: String,
    pub cause: String,
    pub error: Option<String>,
}

/// A pending await the system retired without ever waking its conversation (ADI-MONO-165).
///
/// The one case today is a dead job's own poll: once the job it was watching has exited, running
/// its check could only ever read "not yet" at best, and at worst the await is a second wake for
/// something the job's own exit-wake already covers — see [`dead_job_subject`]. Delivering that as
/// a wake would cost the run a whole turn to be told "this was redundant", so it is not delivered
/// at all. This record is the only trace that it happened, for `agents awaits list --history`.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Retired {
    pub id: String,
    pub agent: String,
    pub conv: String,
    pub reason: String,
    pub at: u64,
}

/// The await store: one JSON record per pending wake under `~/.adi/mono/awaits`. Cheap to clone —
/// all state is on disk, like every other store here.
#[derive(Debug, Clone)]
pub struct Awaits {
    config: Config,
}

impl Default for Awaits {
    fn default() -> Self {
        Self::open()
    }
}

impl Awaits {
    /// Open the store backed by the standard config root (`~/.adi/mono`, honoring `$ADI_DIR`).
    #[must_use]
    pub fn open() -> Self {
        Self {
            config: Config::open(),
        }
    }

    /// Open the store backed by a caller-supplied [`Config`] — for tests, or to share the exact
    /// store another subsystem already holds.
    #[must_use]
    pub fn with_config(config: Config) -> Self {
        Self { config }
    }

    #[must_use]
    pub fn dir(&self) -> PathBuf {
        self.config.module(MODULE).dir().to_path_buf()
    }

    /// The root this store was opened against.
    ///
    /// Exposed for the tools that run beside an await in the same turn — they need the same root to
    /// reach the same event bus, and taking it from here is what stops a second `Config::open()`
    /// pointing a test's tool at the real one.
    #[must_use]
    pub fn config(&self) -> &Config {
        &self.config
    }

    /// The event log's current tip, read through this store's own config — what an action that is
    /// about to start something should capture *before* doing so, and pass as
    /// [`Request::baseline_seq`], so the thing it starts can publish in the gap before
    /// registration and still be caught by [`already_published`] rather than read as having
    /// happened before the wait began (ADI-MONO-216).
    #[must_use]
    pub fn event_head(&self) -> u64 {
        Events::with_config(self.config.clone()).head().unwrap_or(0)
    }

    /// Leave the scheduler's heartbeat: "whatever fires awaits ran just now, in this process".
    ///
    /// The app calls this from the loop that calls [`tick`], through [`tick`] itself. It is the
    /// only evidence that loop exists that another process can read — the store accepts and lists
    /// awaits whether or not anything will ever fire them, which is what made a dead scheduler
    /// invisible for eleven hours on 2026-11-24.
    ///
    /// The time is the file's own mtime, so a beat on a full disk still lands: it needs no data
    /// block, only the inode it already has. The pid is written once per process.
    pub fn beat(&self) {
        static OWNED: std::sync::Mutex<Option<PathBuf>> = std::sync::Mutex::new(None);
        let module = self.config.module(MODULE);
        let path = module.raw_path(TICK_FILE);
        let mut owned = OWNED
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if owned.as_deref() != Some(path.as_path()) {
            if module
                .write_raw(TICK_FILE, std::process::id().to_string().as_bytes())
                .is_ok()
            {
                *owned = Some(path);
            }
            return;
        }
        let stamped = std::fs::OpenOptions::new()
            .write(true)
            .open(&path)
            .and_then(|file| file.set_modified(std::time::SystemTime::now()));
        if stamped.is_err() {
            // Deleted from under us, or never written: start over on the next beat.
            *owned = None;
        }
    }

    /// When the scheduler last ran, read from its heartbeat.
    #[must_use]
    pub fn scheduler(&self) -> Scheduler {
        let path = self.config.module(MODULE).raw_path(TICK_FILE);
        let last_tick_at = std::fs::metadata(&path)
            .and_then(|meta| meta.modified())
            .ok()
            .and_then(|at| at.duration_since(std::time::UNIX_EPOCH).ok())
            .map(|since| since.as_secs());
        let pid = std::fs::read_to_string(&path)
            .ok()
            .and_then(|text| text.trim().parse().ok());
        Scheduler { last_tick_at, pid }
    }

    /// Every pending await, oldest first. An unreadable or unparseable record is skipped rather
    /// than failing the read: one bad file must not stop every other run from waking.
    #[must_use]
    pub fn list(&self) -> Vec<Await> {
        let mut records: Vec<Await> = self
            .config
            .module(MODULE)
            .raw_paths_with_ext(RECORD_EXT)
            .unwrap_or_default()
            .into_iter()
            .filter_map(|p| serde_json::from_slice(&std::fs::read(p).ok()?).ok())
            .collect();
        records.sort_by(|a, b| a.created_at.cmp(&b.created_at).then(a.id.cmp(&b.id)));
        records
    }

    /// Every pending await belonging to one conversation.
    #[must_use]
    pub fn for_conversation(&self, agent: &str, conv: &str) -> Vec<Await> {
        self.list()
            .into_iter()
            .filter(|a| a.agent == agent && a.conv == conv)
            .collect()
    }

    /// One pending await by id, or `None` if it is not (or no longer) pending.
    ///
    /// Found by scanning rather than by opening `<id>.json`, so an id that arrived from outside
    /// cannot name a path — the store is small and its records are already read whole.
    #[must_use]
    pub fn get(&self, id: &str) -> Option<Await> {
        self.list().into_iter().find(|a| a.id == id)
    }

    /// Write a record, creating or replacing it.
    ///
    /// # Errors
    /// [`Error::Config`] if the record can't be written.
    pub fn save(&self, record: &Await) -> Result<()> {
        let _guard = self.mutation_lock()?;
        self.write_record(record)
    }

    /// Serialize short record changes across the worker, app requests, and CLI processes. Checks
    /// run outside this lock; their results are applied only if the observed record still exists
    /// unchanged. The lock file stays in place so every opener locks the same inode.
    fn mutation_lock(&self) -> Result<std::fs::File> {
        let module = self.config.module(MODULE);
        module.ensure_dir()?;
        let mut options = std::fs::OpenOptions::new();
        options.read(true).write(true).create(true).truncate(false);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt as _;
            options.mode(0o600);
        }
        let file = options.open(module.raw_path(".lock"))?;
        file.lock()?;
        Ok(file)
    }

    /// Called only while the mutation lock is held.
    fn write_record(&self, record: &Await) -> Result<()> {
        let bytes = serde_json::to_vec(record)
            .map_err(|e| Error::Process(format!("couldn't encode an await: {e}")))?;
        self.config
            .module(MODULE)
            .write_raw(&format!("{}.{RECORD_EXT}", record.id), &bytes)?;
        Ok(())
    }

    /// Take an await out of the store, returning whether this call is the one that removed it: of
    /// several callers that reach the same await at the same moment, exactly one gets `true`.
    #[must_use]
    pub fn claim(&self, id: &str) -> bool {
        let Ok(_guard) = self.mutation_lock() else {
            return false;
        };
        self.config
            .module(MODULE)
            .remove_raw(&format!("{id}.{RECORD_EXT}"))
            .unwrap_or(false)
    }

    /// Whether `expected` is still registered, just as the caller read it.
    fn is_current(&self, expected: &Await) -> bool {
        self.get(&expected.id).as_ref() == Some(expected)
    }

    /// Replace or remove exactly the record a caller observed. Comparing and changing share the
    /// lock: checking for existence before a separate save would still resurrect a cancellation,
    /// and claiming by id alone would let an old check consume a newly edited await.
    fn replace_current(&self, expected: &Await, replacement: Option<&Await>) -> Result<bool> {
        let _guard = self.mutation_lock()?;
        if !self.is_current(expected) {
            return Ok(false);
        }
        if let Some(record) = replacement {
            self.write_record(record)?;
            Ok(true)
        } else {
            Ok(self
                .config
                .module(MODULE)
                .remove_raw(&format!("{}.{RECORD_EXT}", expected.id))?)
        }
    }

    fn claim_current(&self, expected: &Await) -> bool {
        self.replace_current(expected, None).unwrap_or(false)
    }

    /// Drop every await belonging to a conversation — what *deleting* one takes with it. Returns how
    /// many were removed.
    ///
    /// Deliberately not what *stopping* a turn does: stopping cuts the answer in flight (and the
    /// queue behind it, which was written expecting that answer), while an await was almost always
    /// registered by an earlier turn that finished. Killing it would silently drop something the run
    /// is still owed.
    #[must_use]
    pub fn forget_conversation(&self, agent: &str, conv: &str) -> usize {
        self.for_conversation(agent, conv)
            .iter()
            .filter(|a| self.claim(&a.id))
            .count()
    }

    /// Drop every await belonging to an agent — what deleting the agent takes with it. Returns how
    /// many were removed.
    #[must_use]
    pub fn forget_agent(&self, agent: &str) -> usize {
        self.list()
            .iter()
            .filter(|a| a.agent == agent)
            .filter(|a| self.claim(&a.id))
            .count()
    }

    /// Every [`Retired`] record belonging to one conversation, oldest first.
    #[must_use]
    pub fn retired_for_conversation(&self, agent: &str, conv: &str) -> Vec<Retired> {
        self.read_retired()
            .into_iter()
            .filter(|r| r.agent == agent && r.conv == conv)
            .collect()
    }

    /// Every [`Retired`] record this store still has, oldest first. An unreadable or unparseable
    /// line is skipped rather than failing the read, the same reasoning [`list`](Self::list) uses.
    fn read_retired(&self) -> Vec<Retired> {
        std::fs::read_to_string(self.config.module(MODULE).raw_path(RETIRED_FILE))
            .unwrap_or_default()
            .lines()
            .filter_map(|line| serde_json::from_str(line).ok())
            .collect()
    }

    /// Claim `a` and record why it was retired, without delivering a wake — see [`Retired`].
    /// `false` when something else claimed it first, same as [`claim_current`](Self::claim_current).
    fn retire_quietly(&self, a: &Await, reason: &str) -> bool {
        if !self.claim_current(a) {
            return false;
        }
        let _guard = self.mutation_lock();
        let mut history = self.read_retired();
        history.push(Retired {
            id: a.id.clone(),
            agent: a.agent.clone(),
            conv: a.conv.clone(),
            reason: reason.to_string(),
            at: now_unix(),
        });
        if history.len() > HISTORY_LIMIT {
            let drop = history.len() - HISTORY_LIMIT;
            history.drain(..drop);
        }
        let lines: Vec<String> = history
            .iter()
            .filter_map(|r| serde_json::to_string(r).ok())
            .collect();
        let _ = self
            .config
            .module(MODULE)
            .write_raw(RETIRED_FILE, lines.join("\n").as_bytes());
        true
    }
}

/// The liveness of whatever fires awaits on this machine — see [`Awaits::beat`].
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub struct Scheduler {
    /// When it last ran, as Unix epoch seconds. `None` when no heartbeat was ever written: the
    /// app has never run against this store, or the one running predates heartbeats.
    pub last_tick_at: Option<u64>,
    /// The process that wrote the heartbeat.
    pub pid: Option<u32>,
}

impl Scheduler {
    /// Seconds since the last heartbeat at `now`.
    #[must_use]
    pub fn age(&self, now: u64) -> Option<u64> {
        self.last_tick_at.map(|at| now.saturating_sub(at))
    }

    /// Whether the heartbeat is old enough that nothing is firing awaits. A store with no
    /// heartbeat at all is not called stalled: that is "unknown", and an app from before
    /// heartbeats would otherwise be reported dead by a newer CLI.
    #[must_use]
    pub fn stalled(&self, now: u64) -> bool {
        self.age(now).is_some_and(|age| age > STALLED_AFTER_SECS)
    }

    /// The liveness number as a sentence: "last ticked 1s ago", or what to do about it when it
    /// has stopped.
    #[must_use]
    pub fn describe(&self, now: u64) -> String {
        let Some(age) = self.age(now) else {
            return "the await scheduler has left no heartbeat — adi-app has not run here, or                     the one running predates heartbeats"
                .to_string();
        };
        let ago = duration_words(age);
        if !self.stalled(now) {
            return format!("the await scheduler last ticked {ago} ago");
        }
        let who = self
            .pid
            .map(|pid| format!(" (adi-app pid {pid})"))
            .unwrap_or_default();
        format!(
            "the await scheduler last ticked {ago} ago{who} — no pending await can fire until \
             adi-app is restarted"
        )
    }

    /// What to add to "you will be woken" when that is not true right now, or `None` when it is.
    #[must_use]
    pub fn warning(&self, now: u64) -> Option<String> {
        self.stalled(now).then(|| {
            format!(
                "\n\nWARNING: {}. This await is registered but will not wake you while that \
                 lasts — say so to whoever you are working for instead of ending the turn in \
                 silence.",
                self.describe(now)
            )
        })
    }
}

/// A span of seconds the way a person says it: `42s`, `7m`, `11h 20m`, `3d 4h`.
#[must_use]
pub fn duration_words(secs: u64) -> String {
    match secs {
        0..=119 => format!("{secs}s"),
        120..=7199 => format!("{}m", secs / 60),
        7200..=172_799 => format!("{}h {}m", secs / 3600, secs % 3600 / 60),
        _ => format!("{}d {}h", secs / 86_400, secs % 86_400 / 3600),
    }
}

/// What a run asked for, before it becomes a stored [`Await`]. The tool builds one of these from
/// the model's arguments; [`register`] is what turns it into a record.
#[derive(Debug, Clone, Default)]
pub struct Request {
    /// The note handed back on waking.
    pub note: String,
    /// Event patterns to wake on.
    pub events: Vec<String>,
    /// Payload fields a matching event must carry — see [`Await::when`].
    pub when: BTreeMap<String, String>,
    /// Wake this many seconds from now.
    pub after_seconds: Option<u64>,
    /// Look again this often while a check says "not yet".
    pub every_seconds: Option<u64>,
    /// The command that decides whether it is really time.
    pub check: Option<String>,
    /// Give up after this long, and say so on the way out.
    pub expires_in_seconds: Option<u64>,
    /// Where the check runs — the registering turn's own working directory.
    pub cwd: String,
    /// The event log position the wait actually began at, if the caller knows one —
    /// [`Await::baseline_seq`] is set from this. An action that starts something and only then
    /// registers a wake on its own behalf (see [`follow_up`]) should capture [`Events::head`]
    /// *before* acting and pass it here, so an event the started thing publishes in the gap
    /// before registration still counts as happening after the wait began, not before it
    /// (ADI-MONO-216). Left `None` for a model's own direct `Await` call, which has no earlier
    /// moment to point to than registration itself.
    pub baseline_seq: Option<u64>,
}

/// Register a wake for `agent`'s conversation `conv`, returning the stored record.
///
/// Rejects a request that names nothing to wake on, and one from a conversation already holding
/// [`MAX_PER_CONVERSATION`] pending awaits. Both come back as [`Error::Arguments`] with a message
/// written for the model that will read it as a failed tool result.
///
/// # Errors
/// [`Error::Arguments`] for a request that can never fire or a conversation over the cap, or
/// [`Error::Config`] if the record can't be written.
pub fn register(store: &Awaits, agent: &str, conv: &str, req: &Request) -> Result<Await> {
    register_inner(store, agent, conv, req, None, None)
}

/// Register an await that is waiting for the user to complete an MCP OAuth 2.1 login.
pub fn register_mcp_auth(
    store: &Awaits,
    agent: &str,
    conv: &str,
    req: &Request,
    mcp_auth: AwaitMcpAuth,
) -> Result<Await> {
    register_inner(store, agent, conv, req, Some(mcp_auth), None)
}

/// Register an await waiting for the user to confirm or decline sending a staged `ReportToAdi`
/// submission.
pub fn register_adi_report(
    store: &Awaits,
    agent: &str,
    conv: &str,
    req: &Request,
    adi_report: AwaitAdiReport,
) -> Result<Await> {
    register_inner(store, agent, conv, req, None, Some(adi_report))
}

fn register_inner(
    store: &Awaits,
    agent: &str,
    conv: &str,
    req: &Request,
    mcp_auth: Option<AwaitMcpAuth>,
    adi_report: Option<AwaitAdiReport>,
) -> Result<Await> {
    let now = now_unix();
    // A poll's first look is one interval away: `every_seconds` alone means "look every minute",
    // not "look right now and then every minute".
    let at = req
        .after_seconds
        .or(req.every_seconds)
        .map(|secs| now.saturating_add(secs.max(1)));
    if req.events.is_empty() && at.is_none() {
        return Err(Error::Arguments(
            "an await needs something to wake on — give `events`, `after_seconds`, or \
             `every_seconds` (a `check` alone is never looked at)"
                .to_string(),
        ));
    }
    for pattern in &req.events {
        check_pattern(pattern)?;
    }
    if !req.when.is_empty() && req.events.is_empty() {
        return Err(Error::Arguments(
            "`when` filters an event's payload, and this await waits on no events — give `events` \
             too, or drop it"
                .to_string(),
        ));
    }
    let pending = store.for_conversation(agent, conv).len();
    if pending >= MAX_PER_CONVERSATION {
        return Err(Error::Arguments(format!(
            "this conversation already has {pending} awaits pending, which is the limit — wait for \
             one to fire, or narrow what you are waiting on into a single await"
        )));
    }

    let check = req
        .check
        .as_deref()
        .map(str::trim)
        .filter(|c| !c.is_empty())
        .map(str::to_string);
    // A deadline guarded by a check is a poll, whether or not the run spelled it that way. Without
    // this, a check that said "not yet" would leave the deadline sitting in the past and be asked
    // again on every sweep — a one-second poll nobody requested. Looking again after the interval
    // the run itself named is the only reading of "wake me in ten minutes if the build is done"
    // that isn't either a busy loop or silence.
    let every = req
        .every_seconds
        .or_else(|| check.as_ref().and(req.after_seconds))
        .filter(|n| *n > 0);
    // No earlier moment to point to than right now: a model's own `Await` call has nothing it
    // already did that the wait could be backdated to, so its baseline is this registration.
    let baseline_seq = req.baseline_seq.unwrap_or_else(|| {
        Events::with_config(store.config().clone())
            .head()
            .unwrap_or(0)
    });

    let record = Await {
        id: new_id(now),
        agent: agent.to_string(),
        conv: conv.to_string(),
        note: req.note.trim().to_string(),
        events: req.events.iter().map(|e| e.trim().to_string()).collect(),
        when: req.when.clone(),
        at,
        every,
        check,
        cwd: req.cwd.clone(),
        expires_at: Some(
            now.saturating_add(
                req.expires_in_seconds
                    .unwrap_or(DEFAULT_LIFETIME_SECS)
                    .max(1),
            ),
        ),
        expiry_wakes: req.expires_in_seconds.is_some(),
        created_at: now,
        baseline_seq,
        fails: 0,
        broken: 0,
        last_check: None,
        mcp_auth,
        adi_report,
    };
    store.save(&record)?;
    // Best-effort: the await is registered either way, and a conversation that cannot take the row
    // (a test fixture with no session, a store mid-transaction) loses only the row.
    let _ = crate::Agents::with_config(store.config().clone()).push_event(
        agent,
        conv,
        format!("Waiting {}", record.describe_stable()),
        "await.registered",
        serde_json::json!({ "id": record.id }),
    );
    Ok(record)
}

/// Register a wake like [`register`], or update an already-pending run-lifecycle wake in place
/// when the conversation is already watching the same `run_id`.
///
/// Prevents double-wakes when a launch wrapper (like `bb-file`) already triggered [`follow_up`]
/// and the model then registers its own `Await` for `adi.agents.run.finished` on the same `run_id`
/// to attach custom wake instructions (`note`) or a deadline (`expires_in_seconds`).
///
/// Returns `(await, coalesced)` where `coalesced == true` means an existing await was updated in
/// place rather than creating a duplicate.
///
/// # Errors
/// Same as [`register`] / [`update`].
pub fn register_or_coalesce(
    store: &Awaits,
    agent: &str,
    conv: &str,
    req: &Request,
) -> Result<(Await, bool)> {
    if let Some(existing) = find_coalescible_run_watch(store, agent, conv, req) {
        let change = Change {
            note: Some(req.note.clone()),
            expires_in_seconds: req.expires_in_seconds,
            ..Change::default()
        };
        if let Ok(updated) = update(store, agent, conv, &existing.id, &change) {
            return Ok((updated, true));
        }
    }
    register(store, agent, conv, req).map(|record| (record, false))
}

fn find_coalescible_run_watch(
    store: &Awaits,
    agent: &str,
    conv: &str,
    req: &Request,
) -> Option<Await> {
    let run_id = req
        .when
        .get("run_id")
        .map(String::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())?;
    if req.events.is_empty()
        || req.after_seconds.is_some()
        || req.every_seconds.is_some()
        || req.check.as_deref().is_some_and(|c| !c.trim().is_empty())
    {
        return None;
    }
    if !req
        .events
        .iter()
        .all(|e| is_agent_run_lifecycle_event(e.trim()))
    {
        return None;
    }

    store.for_conversation(agent, conv).into_iter().find(|a| {
        a.mcp_auth.is_none()
            && a.adi_report.is_none()
            && a.check.is_none()
            && a.at.is_none()
            && a.every.is_none()
            && a.when.get("run_id").map(String::as_str) == Some(run_id)
            && req
                .when
                .iter()
                .all(|(k, v)| a.when.get(k).map(String::as_str) == Some(v.as_str()))
            && req.events.iter().all(|e| a.wants_event(e.trim()))
    })
}

fn is_agent_run_lifecycle_event(event: &str) -> bool {
    event.starts_with("adi.agents.run.") || event == "adi.agents.question.asked"
}

/// The conversation a command was invoked *from*, read out of the environment every turn gives its
/// commands.
///
/// `None` for a person at a terminal, a trigger, or the app itself — none of them has a transcript
/// to be woken into, and an action that guessed at one would leave a wake nobody ever reads.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Caller {
    /// The agent whose run this is.
    pub agent: String,
    /// The conversation the run is speaking in.
    pub conv: String,
}

/// Who is running this command, if it is a run at all. See [`Caller`].
#[must_use]
pub fn caller() -> Option<Caller> {
    let named = |key: &str| {
        std::env::var(key)
            .ok()
            .map(|v| v.trim().to_string())
            .filter(|v| !v.is_empty())
    };
    Some(Caller {
        agent: named(crate::workspace::AGENT_ENV)?,
        conv: named(crate::workspace::CONV_ENV)?,
    })
}

/// Register a wake on behalf of the run whose command this is, and hand back what that run needs to
/// read about it.
///
/// This is how an action that *starts* something long-running stops being a dead end. Launching an
/// agent, filing work, kicking off a build — each returns in milliseconds and finishes minutes
/// later, and until now the only ways to hear the ending were to block the whole turn on it or to
/// come back and poll. An action that calls this instead answers the caller with "it is running,
/// and you will be told" — the wake is already registered by the time the tool result is read.
///
/// Three properties it is worth being explicit about:
///
/// * **It only ever speaks to a run.** [`caller`] is the gate, and the action asks it before
///   reaching here — a person who typed the command is told nothing about a wake they could never
///   be woken by.
/// * **It never fails the action.** The thing was started; a wake that could not be registered is
///   reported as exactly that, in the same breath, so the run knows to check on it itself. Refusing
///   the launch over a bookkeeping record would be the worse of the two failures — the same
///   reasoning the background-job path is written under.
/// * **The run can refuse it.** The message names how to drop it and how to change it, because a
///   wake the caller did not ask for must be as easy to be rid of as it was to receive — and it
///   holds one of the few slots the conversation gets until it is.
#[must_use]
pub fn follow_up(store: &Awaits, who: &Caller, req: &Request) -> String {
    let mut req = req.clone();
    if req.cwd.trim().is_empty() {
        req.cwd = std::env::current_dir()
            .map(|dir| dir.display().to_string())
            .unwrap_or_default();
    }
    match register(store, &who.agent, &who.conv, &req) {
        Ok(registered) => {
            supersede_enclosing_job(store, who, &registered.id, enclosing_job().as_deref());
            let msg = format!(
                "Registered await {id} for you — you will be woken here {what}. Finish your turn; \
                 don't poll for it.\n  don't want it:  adi-mono agents awaits ignore {id}\n  change \
                 it:      adi-mono agents awaits update {id} --note '…'{stalled}",
                id = registered.id,
                what = registered.describe(),
                stalled = store.scheduler().warning(now_unix()).unwrap_or_default(),
            );
            crate::notices::emit(&registered.id, &msg);
            msg
        }
        // The work is already running and only the wake is missing. Say which is which, the way a
        // background job does, so the run corrects the right half.
        Err(e) => {
            let msg = format!(
                "Nothing will wake you when this ends: {e}\nIt is running either way — look in on \
                 it yourself, or register your own wake once you have room."
            );
            crate::notices::emit(&msg, &msg);
            msg
        }
    }
}

/// The job this command is itself running inside of, if [`jobs::start`] set one — see
/// [`jobs::JOB_ENV`].
#[must_use]
fn enclosing_job() -> Option<String> {
    std::env::var(jobs::JOB_ENV)
        .ok()
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty())
}

/// Drop the enclosing background job's own exit-wake, now that `keep` is registered in its place
/// (ADI-MONO-164).
///
/// A job started by [`crate::backends::harness::tools::bash`]'s `background` path registers its
/// own await watching the job's own process exit. When the command running inside that job is
/// itself something like `adi-mono agents run` — one that starts something longer-running and
/// calls [`follow_up`] to register a wake for *that* — the job's own wake has nothing left to
/// say: the launcher merely printed an id and returned, and the only reason anyone cares was
/// already registered under `keep`. Generic on purpose: nothing here names what the command was,
/// only that it ran inside a job (`job_id`) and went on to register its own await.
///
/// `job_id` is taken as a parameter rather than read here so the match it drives can be tested
/// without touching the process environment [`enclosing_job`] reads — [`follow_up`] is the one
/// real caller, and it is the one that reads it.
fn supersede_enclosing_job(store: &Awaits, who: &Caller, keep: &str, job_id: Option<&str>) {
    let Some(job_id) = job_id else {
        return;
    };
    let superseded = store
        .for_conversation(&who.agent, &who.conv)
        .into_iter()
        .find(|a| a.id != keep && a.check.as_deref().is_some_and(|c| c.contains(job_id)));
    if let Some(a) = superseded {
        let _ = store.claim_current(&a);
    }
}

/// Drop a pending await of `agent`'s conversation `conv`, returning the record that is now gone.
///
/// Scoped to the conversation on purpose. Every await in the store is one directory apart and an id
/// travels in plain text, so without the scope one run could quietly cancel another's wake and leave
/// it waiting on something that is never coming.
///
/// # Errors
/// [`Error::Arguments`] when this conversation has no such await pending — the message lists the
/// ones it does have, since a run reaching for the wrong id usually holds a stale one.
pub fn ignore(store: &Awaits, agent: &str, conv: &str, id: &str) -> Result<Await> {
    let found = mine(store, agent, conv, id)?;
    if !store.claim_current(&found) {
        return Err(Error::Arguments(format!(
            "await {id} changed or fired before this reached it — list the pending awaits again \
             before deciding what to ignore"
        )));
    }
    Ok(found)
}

/// What an [`update`] changes about a pending await. Every field is omit-to-keep: `None` leaves
/// that part of the record exactly as it was, so changing a note says nothing about a check.
#[derive(Debug, Clone, Default)]
pub struct Change {
    pub note: Option<String>,
    pub events: Option<Vec<String>>,
    pub when: Option<BTreeMap<String, String>>,
    /// Move the next deadline to this many seconds from now.
    pub after_seconds: Option<u64>,
    pub every_seconds: Option<u64>,
    /// Replace the check. An empty string removes it, which is the only way to say "stop asking and
    /// just wake me".
    pub check: Option<String>,
    /// Move the giving-up point to this many seconds from now, and wake the run when it arrives.
    pub expires_in_seconds: Option<u64>,
}

/// Change a pending await of `agent`'s conversation `conv` in place, returning the record as it now
/// stands.
///
/// The point is the one an automatically registered wake raises: an action decided what the run
/// would be told and when, and the run may know better. Widening a check, moving a deadline out, or
/// rewriting the note so the woken turn reads the *reason* rather than the mechanics — all of it
/// beats dropping the await and registering a replacement, which loses the wake in the gap.
///
/// The observed record is replaced atomically, so an await that changes or fires mid-change is
/// reported as stale rather than quietly overwritten or resurrected by the save.
///
/// # Errors
/// [`Error::Arguments`] when no such await is pending here, when the change leaves it with nothing
/// to wake on, or when it names a pattern the bus could never match; [`Error::Config`] if the
/// rewritten record can't be stored.
pub fn update(store: &Awaits, agent: &str, conv: &str, id: &str, change: &Change) -> Result<Await> {
    let before = mine(store, agent, conv, id)?;
    let mut record = before.clone();
    // Whatever this await was failing to see is being reconsidered right along with it — a changed
    // check or deadline deserves a fresh count, not one carried over from the condition it replaced.
    record.fails = 0;
    record.broken = 0;
    record.last_check = None;
    let now = now_unix();
    if let Some(note) = &change.note {
        record.note = note.trim().to_string();
    }
    if let Some(events) = &change.events {
        for pattern in events {
            check_pattern(pattern)?;
        }
        record.events = events.iter().map(|e| e.trim().to_string()).collect();
    }
    if let Some(when) = &change.when {
        record.when = when.clone();
    }
    if let Some(check) = &change.check {
        record.check = Some(check.trim().to_string()).filter(|c| !c.is_empty());
    }
    if let Some(every) = change.every_seconds {
        record.every = Some(every).filter(|n| *n > 0);
    }
    // A new interval with no deadline behind it would never be looked at: `at` is what the sweep
    // reads, and `every` only ever re-arms it. So an await turned into a poll gets its first look
    // one interval from now, exactly as `register` gives one.
    if let Some(after) = change.after_seconds {
        record.at = Some(now.saturating_add(after.max(1)));
    } else if record.at.is_none() {
        record.at = record.every.map(|every| now.saturating_add(every.max(1)));
    }
    if let Some(expires) = change.expires_in_seconds {
        record.expires_at = Some(now.saturating_add(expires.max(1)));
        record.expiry_wakes = true;
    }
    if record.events.is_empty() && record.at.is_none() {
        return Err(Error::Arguments(format!(
            "that would leave await {id} with nothing to wake on — keep its events, or give it \
             `after_seconds` or `every_seconds`"
        )));
    }
    if !record.when.is_empty() && record.events.is_empty() {
        return Err(Error::Arguments(format!(
            "await {id} would be left filtering payloads with no events to filter — clear `when` \
             too, or keep its events"
        )));
    }
    if !store.replace_current(&before, Some(&record))? {
        return Err(Error::Arguments(format!(
            "await {id} changed or fired while this was being edited — list the pending awaits \
             again before applying the change"
        )));
    }
    Ok(record)
}

/// One of this conversation's own pending awaits, by id.
///
/// The failure is written for whoever will read it as a tool result: a run holding the wrong id is
/// usually holding a spent one, and the ids it *could* have meant are the useful half of the answer.
fn mine(store: &Awaits, agent: &str, conv: &str, id: &str) -> Result<Await> {
    let pending = store.for_conversation(agent, conv);
    if let Some(found) = pending.iter().find(|a| a.id == id) {
        return Ok(found.clone());
    }
    Err(Error::Arguments(if pending.is_empty() {
        format!("no await {id} is pending in this conversation, and nor is any other")
    } else {
        let listed: Vec<String> = pending
            .iter()
            .map(|a| format!("{} ({})", a.id, a.describe()))
            .collect();
        format!(
            "no await {id} is pending in this conversation. Pending here: {}",
            listed.join("; ")
        )
    }))
}

/// Reject an event pattern the bus could never match, or one so broad it would wake the run on
/// everything the platform does.
///
/// [`adi_events::matches`] compares segment by segment, so a segment is either a whole wildcard
/// (`*`, `**`) or a literal name — `adi.*.created` is a pattern, `adi.*ed.created` only looks like
/// one and would silently never fire. And a pattern of nothing but wildcards subscribes to the
/// entire bus, including the run's own activity, which is a loop rather than a wait.
fn check_pattern(pattern: &str) -> Result<()> {
    let segments: Vec<&str> = pattern.split('.').collect();
    let well_formed = !pattern.is_empty()
        && segments
            .iter()
            .all(|seg| *seg == "*" || *seg == "**" || adi_events::validate_name(seg).is_ok());
    if !well_formed {
        return Err(Error::Arguments(format!(
            "{pattern:?} is not an event pattern — every dotted segment is either a name or a whole \
             wildcard (`*` for one segment, `**` for the tail), as in `adi.tasks.*`"
        )));
    }
    if segments.iter().all(|seg| *seg == "*" || *seg == "**") {
        return Err(Error::Arguments(format!(
            "{pattern:?} matches every event the platform publishes, including the ones your own \
             runs cause — name at least one real segment, like `adi.tasks.**`"
        )));
    }
    Ok(())
}

/// Consider every await against a published event, waking the ones whose patterns match and whose
/// check agrees. Called by the app as it catches up on the event log.
#[must_use]
pub fn on_event(agents: &Agents, name: &str, payload: &str) -> Vec<Woken> {
    let store = Awaits::with_config(agents.config().clone());
    let cause = Cause::Event { name, payload };
    let mut pulse = Pulse::start(&store);
    store
        .list()
        .iter()
        .filter(|a| a.wants(name, payload))
        .filter_map(|a| {
            pulse.keep();
            consider(agents, &store, a, cause)
        })
        .collect()
}

/// Keeps the scheduler's [heartbeat](Awaits::beat) fresh through one pass over the store: once at
/// the start, and again between awaits whenever a second has gone by — a pass that runs slow
/// checks is still a scheduler that is running.
struct Pulse<'a> {
    store: &'a Awaits,
    last: std::time::Instant,
}

impl<'a> Pulse<'a> {
    fn start(store: &'a Awaits) -> Self {
        store.beat();
        Self {
            store,
            last: std::time::Instant::now(),
        }
    }

    fn keep(&mut self) {
        if self.last.elapsed() >= std::time::Duration::from_secs(1) {
            self.store.beat();
            self.last = std::time::Instant::now();
        }
    }
}

/// Consider every await whose deadline has come due, and retire the ones that have run out of time.
/// Called by the app on its own clock — once a second is plenty, since the coarsest thing here is a
/// whole second.
///
/// Garbage collection (ADI-MONO-129 (2)) rides along here rather than waiting for `at`: a job an
/// await is watching may have already exited — see [`dead_job_subject`]. And a fresh await's own
/// patterns may already have a match sitting in the event log — see [`already_published`]
/// (ADI-MONO-216). Both are "candidates [`consider`] would otherwise never be asked to look at",
/// checked here rather than left to `at` or to [`on_event`]'s own live delivery.
#[must_use]
pub fn tick(agents: &Agents) -> Vec<Woken> {
    let store = Awaits::with_config(agents.config().clone());
    let now = now_unix();
    let mut woken = Vec::new();
    let mut pulse = Pulse::start(&store);
    for a in store.list() {
        pulse.keep();
        if let Some(job) = dead_job_subject(agents, &a) {
            if let Some(w) = consider_dead_job(agents, &store, &a, &job) {
                woken.push(w);
            }
            continue;
        }
        if a.expires_at.is_some_and(|deadline| now >= deadline) {
            if !a.expiry_wakes {
                // Dropped without a wake, as an abandoned conversation's await should be — but
                // not without a trace: a poll that failed for a week and then vanished is exactly
                // what `agents awaits list --history` is asked about afterwards.
                store.retire_quietly(&a, &lifetime_reason(&a));
                continue;
            }
            if let Some(w) = wake(agents, &store, &a, Cause::Expired, None) {
                woken.push(w);
            }
            continue;
        }
        if a.every.is_some()
            && a.at
                .is_some_and(|at| now.saturating_sub(at) >= ABANDONED_AFTER_SECS)
            && agents.reap_abandoned_run(&store, &a.agent, &a.conv) > 0
        {
            // Declared dead rather than woken: nothing is left running to deliver a wake to, and
            // the run's own ending has already been written down and announced.
            continue;
        }
        if now.saturating_sub(a.created_at) <= REPLAY_WINDOW_SECS
            && let Some((name, payload)) = already_published(agents, &a)
            && let Some(w) = consider(
                agents,
                &store,
                &a,
                Cause::Event {
                    name: &name,
                    payload: &payload,
                },
            )
        {
            woken.push(w);
            continue;
        }
        if a.at.is_some_and(|deadline| now >= deadline)
            && let Some(w) = consider(agents, &store, &a, Cause::Timer)
        {
            woken.push(w);
        }
    }
    woken
}

/// Why an await with no deadline of its own was dropped at [`DEFAULT_LIFETIME_SECS`], for the
/// record [`Awaits::retire_quietly`] keeps.
fn lifetime_reason(a: &Await) -> String {
    let mut reason = format!(
        "nothing it waited for happened within {} of its being registered",
        duration_words(DEFAULT_LIFETIME_SECS)
    );
    if a.fails > 0 {
        let _ = write!(
            reason,
            "; its check had said \"not yet\" {} times in a row",
            a.fails
        );
    }
    if let Some(last) = &a.last_check {
        let _ = write!(reason, ", the last time {}", last.verdict());
    }
    reason
}

/// The background job `a`'s own [`check`](Await::check) names, if that job has already exited.
///
/// A hand-written check watching a job by id is, at best, a second wake for something `Bash`'s own
/// `background` path already covers, and at worst — a check that can never read "yes" once the job
/// is gone, which is the bug ADI-MONO-129 exists for — a run parked until [`Await::expires_at`] on a
/// wake that was never coming. Either way [`tick`] still asks the check for real before deciding
/// which: see its own call site. Scoped to `a`'s own agent and conversation, the same as everything
/// else an await touches.
fn dead_job_subject(agents: &Agents, a: &Await) -> Option<jobs::Job> {
    let check = a.check.as_deref()?;
    let agent_dir = agents.sessions().agent_dir(&a.agent);
    let job = jobs::referenced_in(&agent_dir, &a.conv, check)?;
    jobs::has_exited(&job).then_some(job)
}

/// `a`'s one chance to wake for real now that [`dead_job_subject`] has found its job already gone:
/// run its own check once more, deliver the wake if it agrees, or retire quietly if it still does
/// not (ADI-MONO-129's "a check that can never read yes").
///
/// Deliberately not [`consider`] (ADI-MONO-216): that function's own "not yet" branch rearms a
/// polling deadline, which is right for a candidate arriving on schedule but wrong here — a check
/// asked only because its subject died gets exactly one more look, not a fresh interval to keep
/// missing in. A `background` job that finished between being started and its own wake landing in
/// the store used to be retired by this same GC sweep without ever being asked — this is that ask.
fn consider_dead_job(agents: &Agents, store: &Awaits, a: &Await, job: &jobs::Job) -> Option<Woken> {
    // `dead_job_subject` already required a check to exist before finding `job` by name in it.
    let Some(check) = a.check.as_deref() else {
        return None;
    };
    let outcome = run_check(a, check, Cause::Timer, CHECK_TIMEOUT_MS);
    if outcome.passed {
        return wake(agents, store, a, Cause::Timer, Some(&outcome.output));
    }
    // Retired, not delivered (ADI-MONO-165): a wake whose only content is "this was redundant" (or
    // "this check was never going to agree") still costs the run a whole turn to read.
    store.retire_quietly(
        a,
        &format!(
            "job {} had already exited, and this await's own check still did not agree it was \
             done — it was never going to",
            job.id
        ),
    );
    None
}

/// The oldest already-published event at or after [`Await::baseline_seq`] that `a` wants, if `a`
/// is young enough for that to mean anything (ADI-MONO-216) — see [`REPLAY_WINDOW_SECS`].
///
/// [`on_event`] only ever sees an event at the moment a live dispatcher hands it one, so an event
/// published in the gap between whatever acted (launching a run, starting a background job) and
/// this await's own registration landing on disk is otherwise invisible to it forever: by the time
/// `a` exists, that event has already been and gone. Reading the log forward from the moment the
/// wait began is this await's one chance to notice what it would have caught had it been
/// subscribed in time.
///
/// Anchored on `baseline_seq`, never on the log's own tip: a tip-relative window would read as a
/// match anything that happened to fire in its last [`REPLAY_LOOKBACK`] rows, however long before
/// this await ever existed — which is exactly the regression this fix is for. [`REPLAY_LOOKBACK`]
/// still caps how far past the baseline one look reads, purely as a cost bound.
///
/// Oldest match, not newest: if more than one of `a`'s patterns already fired, the run should be
/// told about the one that actually happened first.
fn already_published(agents: &Agents, a: &Await) -> Option<(String, String)> {
    if a.events.is_empty() {
        return None;
    }
    let log = Events::with_config(agents.config().clone());
    log.after(a.baseline_seq, (REPLAY_LOOKBACK + 1) as usize)
        .ok()?
        .into_iter()
        .find(|row| a.wants(&row.record.name, &row.record.payload))
        .map(|row| (row.record.name, row.record.payload))
}

/// Put one candidate to the await's check, and wake it if the check agrees (or there is none).
///
/// A check that says "not yet" re-arms a polling deadline and leaves everything else alone — the
/// await stays registered, waiting for the next candidate.
fn consider(agents: &Agents, store: &Awaits, a: &Await, cause: Cause<'_>) -> Option<Woken> {
    let checked = a
        .check
        .as_deref()
        .map(|check| run_check(a, check, cause, CHECK_TIMEOUT_MS));
    match checked {
        None => wake(agents, store, a, cause, None),
        Some(outcome) if outcome.passed => wake(agents, store, a, cause, Some(&outcome.output)),
        Some(outcome) => {
            let strikes = if outcome.broken.is_some() {
                a.broken.saturating_add(1)
            } else {
                0
            };
            if strikes >= BROKEN_CHECK_LIMIT {
                let why = outcome.broken.as_deref().unwrap_or_default();
                let told = format!("{why}\n{}", outcome.output);
                return wake(agents, store, a, Cause::Broken, Some(told.trim()));
            }
            let poll = match (cause, a.every) {
                (Cause::Timer, Some(every)) => Some(every),
                _ => None,
            };
            // An event's "not yet" changes nothing about the await and is not written down — only
            // a poll's is, and a check that could not run at all, which has to be counted
            // whatever asked it.
            if poll.is_none() && strikes == a.broken {
                return None;
            }
            let now = now_unix();
            let mut next = a.clone();
            next.broken = strikes;
            next.last_check = Some(LastCheck {
                at: now,
                exit: outcome.exit,
                output: tail(&outcome.output, LAST_CHECK_OUTPUT),
            });
            if let Some(every) = poll {
                next.at = Some(now.saturating_add(every.max(1)));
                next.fails = next.fails.saturating_add(1);
                // Logged once per await on the way past the threshold, not on every tick after it —
                // the point is a signal worth a human's attention, not a line repeated for as long as
                // the await stays stuck.
                if next.fails == STALE_CHECK_FAILURES {
                    tracing::warn!(
                        await_id = %next.id,
                        agent = %next.agent,
                        conv = %next.conv,
                        fails = next.fails,
                        last = %next.last_check.as_ref().map(LastCheck::verdict).unwrap_or_default(),
                        "an await's check has failed repeatedly on its own schedule — whatever it is \
                         waiting for may never come"
                    );
                }
            }
            let _ = store.replace_current(a, Some(&next));
            None
        }
    }
}

/// Deliver an await's wake into its conversation, and claim the await once the message is safe there.
/// `None` when somebody else has claimed it, or it was changed since `a` was read.
fn wake(
    agents: &Agents,
    store: &Awaits,
    a: &Await,
    cause: Cause<'_>,
    check_output: Option<&str>,
) -> Option<Woken> {
    // Not `reply`: a reply is a *person* speaking, and a person speaking into a conversation that
    // is waiting on them settles the question it is waiting on. A wake is the platform speaking.
    // Sent through `reply` it would answer the run's own question with this wake note — leaving the
    // person it was actually asked of with nothing to answer.
    let error = agents
        .deliver_claimed(
            &a.agent,
            &a.conv,
            &[wake_marker(a, cause)],
            &wake_message(a, cause, check_output),
            || store.is_current(a),
            || store.replace_current(a, None),
        )?
        .err()
        .map(|e| e.to_string());
    if error.is_some()
        && let Cause::Event { name, payload } = cause
        && let Some(owed) = owed(a, name, payload, check_output)
    {
        // Changes nothing when the await is spent all the same.
        let _ = store.replace_current(a, Some(&owed));
    }
    Some(Woken {
        id: a.id.clone(),
        agent: a.agent.clone(),
        conv: a.conv.clone(),
        cause: cause.tag().to_string(),
        error,
    })
}

/// What `a` has to become when an event has fired it and the wake could not be queued. A timer is
/// still due at the next [`tick`], but an event does not come a second time. So the await comes due by
/// itself, with what the event said in its note.
///
/// What it waited for has happened, so it neither expires nor has a button for anybody to press, and
/// its check has agreed already: asked again, it might look for an event that is not there. `None`
/// when the next tick wakes the run as it is, which is so from the second attempt on.
fn owed(a: &Await, name: &str, payload: &str, check_output: Option<&str>) -> Option<Await> {
    let now = now_unix();
    if a.check.is_none() && a.at.is_some_and(|at| at <= now) {
        return None;
    }
    let mut note = a.note.clone();
    let _ = write!(
        note,
        "\n\n{name} fired, and this wake could not be delivered then."
    );
    if !payload.trim().is_empty() {
        let _ = write!(note, "\n\nThe event's payload:\n\n{}", truncate(payload));
    }
    if let Some(output) = check_output.map(str::trim).filter(|o| !o.is_empty()) {
        let _ = write!(note, "\n\nWhat your check printed:\n\n{output}");
    }
    Some(Await {
        note: note.trim().to_string(),
        at: Some(now),
        every: None,
        check: None,
        expires_at: None,
        mcp_auth: None,
        adi_report: None,
        ..a.clone()
    })
}

/// What the wake is, as data: the tag that goes in front of the message below.
///
/// The facts the old sentence carried in prose — which await, what woke it, whether a check ran —
/// with the sentence left to say them again in words. See [`crate::marker`] for why both.
fn wake_marker(a: &Await, cause: Cause<'_>) -> Marker {
    Marker::AwaitWoken {
        id: a.id.clone(),
        cause: match cause {
            Cause::Event { .. } => Woke::Event,
            Cause::Timer => Woke::Timer,
            Cause::Expired => Woke::Expired,
            Cause::Dead { .. } => Woke::Dead,
            Cause::Broken => Woke::Broken,
        },
        event: match cause {
            Cause::Event { name, .. } => name.to_string(),
            _ => String::new(),
        },
        // An await with a check only ever wakes when the check passed, so this says there *was*
        // one — never that it failed, which is a wake that does not happen. `Dead` is the one
        // exception: the whole point of it is that the check was *not* asked, so it never passed.
        check: a.check.is_some() && !matches!(cause, Cause::Dead { .. } | Cause::Broken),
    }
}

/// The user turn a wake delivers. Written to be read by the model that asked for it: what woke it,
/// what it told itself, and everything the wake carried — because the turn it wrote this in is long
/// over and this message is all the run gets.
///
/// The tag in front of it is [`wake_marker`]'s; this is the prose behind it.
fn wake_message(a: &Await, cause: Cause<'_>, check_output: Option<&str>) -> String {
    let mut text = String::new();
    let checked = a.check.is_some();
    match cause {
        Cause::Event { name, .. } if checked => {
            let _ = writeln!(text, "{name} fired, and your check passed.");
        }
        Cause::Event { name, .. } => {
            let _ = writeln!(text, "Woken by {name}.");
        }
        Cause::Timer if checked => {
            let _ = writeln!(text, "Your check passed.");
        }
        Cause::Timer => {
            let _ = writeln!(text, "The time you asked for.");
        }
        Cause::Expired => {
            let _ = writeln!(
                text,
                "It expired without ever firing; nothing you were waiting for happened in time."
            );
        }
        Cause::Dead { job_id } => {
            let _ = writeln!(
                text,
                "Retired without asking your check: job {job_id} had already exited. Its own wake \
                 already told you (or would have) — this one was redundant, and its check may have \
                 been unable to ever say so itself."
            );
        }
        Cause::Broken => {
            let _ = writeln!(
                text,
                "Your check could not be run, {BROKEN_CHECK_LIMIT} times in a row — so it was never \
                 asked, and this await would have waited for ever without telling you. Nothing you \
                 were waiting for is known to have happened. Fix the command (a check runs with a \
                 minimal PATH, in the directory you registered it from) and register it again."
            );
        }
    }
    if !a.note.is_empty() {
        let _ = write!(text, "\nWhat you asked to be told:\n\n{}\n", a.note);
    }
    if let Cause::Event { payload, .. } = cause
        && !payload.trim().is_empty()
    {
        let _ = write!(text, "\nThe event's payload:\n\n{}\n", truncate(payload));
    }
    if let Some(output) = check_output.map(str::trim).filter(|o| !o.is_empty()) {
        let heading = if matches!(cause, Cause::Broken) {
            "What went wrong"
        } else {
            "What your check printed"
        };
        let _ = write!(text, "\n{heading}:\n\n{output}\n");
    }
    text.push_str(
        "\nThis await is spent. Register another one if you still need to be woken later.",
    );
    text
}

struct CheckOutcome {
    /// Whether it exited 0 — the whole verdict.
    passed: bool,
    /// Its combined output, capped, for the wake message.
    output: String,
    /// Its exit code; `None` when it was killed or never started.
    exit: Option<i32>,
    /// Why it counts as not having run at all, when it does — see [`BROKEN_CHECK_LIMIT`].
    broken: Option<String>,
}

impl LastCheck {
    /// One line on how the check ended: "exit 1", "exit 127: sh: adi-mono: not found".
    #[must_use]
    pub fn verdict(&self) -> String {
        let how = self.exit.map_or_else(
            || "did not finish".to_string(),
            |code| format!("exit {code}"),
        );
        let said = self
            .output
            .lines()
            .rev()
            .find(|line| !line.trim().is_empty());
        match said {
            Some(line) => format!("{how}: {}", line.trim()),
            None => how,
        }
    }
}

/// The exit codes a POSIX shell reserves for "I could not run that": found but not executable,
/// and not found. Neither is the command's own answer.
fn shell_could_not_run(code: i32) -> Option<&'static str> {
    match code {
        126 => Some("the shell found the command but could not execute it (exit 126)"),
        127 => Some("the shell could not find the command (exit 127)"),
        _ => None,
    }
}

/// Run an await's check in the directory the registering turn worked in, telling it why it is being
/// asked. A check that fails to start, or outstays `timeout_ms`, reads as "not yet": the await keeps
/// waiting rather than waking a run on a question that was never answered.
///
/// The budget is a parameter only so a test can prove the kill path in milliseconds instead of
/// [`CHECK_TIMEOUT_MS`]; every real call passes that constant.
fn run_check(a: &Await, check: &str, cause: Cause<'_>, timeout_ms: u64) -> CheckOutcome {
    let mut cmd = if cfg!(windows) {
        let mut c = Command::new("cmd");
        c.arg("/C").arg(check);
        c
    } else {
        let mut c = Command::new("sh");
        c.arg("-c").arg(check);
        c
    };
    if !a.cwd.trim().is_empty() {
        cmd.current_dir(&a.cwd);
    }
    cmd.env("ADI_AWAIT", &a.id)
        .env("ADI_CAUSE", cause.tag())
        .env("ADI_NOTE", &a.note);
    if let Cause::Event { name, payload } = cause {
        cmd.env("ADI_EVENT", name).env("ADI_PAYLOAD", payload);
    }

    match wait_with_timeout(cmd, timeout_ms) {
        Ok(output) => {
            let mut text = String::from_utf8_lossy(&output.stdout).into_owned();
            let stderr = String::from_utf8_lossy(&output.stderr);
            if !stderr.trim().is_empty() {
                if !text.is_empty() && !text.ends_with('\n') {
                    text.push('\n');
                }
                text.push_str(&stderr);
            }
            let exit = output.status.code();
            CheckOutcome {
                passed: output.status.success(),
                output: truncate(&text),
                exit,
                broken: exit
                    .filter(|_| !cfg!(windows))
                    .and_then(shell_could_not_run)
                    .map(str::to_string),
            }
        }
        // Outstaying the budget is slow, not broken: the command ran. Failing to start is the
        // other thing `wait_with_timeout` reports, and that one never ran — most often because
        // the directory the await was registered from no longer exists.
        Err(e) => CheckOutcome {
            passed: false,
            broken: (!e.contains("still running"))
                .then(|| format!("it could not be started in {:?}", a.cwd)),
            output: e,
            exit: None,
        },
    }
}

/// The last `limit` bytes of `text`, on a character boundary — a failing command's reason is at
/// the end of what it printed.
fn tail(text: &str, limit: usize) -> String {
    let text = text.trim();
    if text.len() <= limit {
        return text.to_string();
    }
    let mut cut = text.len() - limit;
    while cut < text.len() && !text.is_char_boundary(cut) {
        cut += 1;
    }
    format!("…{}", &text[cut..])
}

/// Cut over-long text down for the wake message, saying so where the model will see it.
fn truncate(text: &str) -> String {
    if text.len() <= MAX_CHECK_OUTPUT {
        return text.to_string();
    }
    let mut cut = MAX_CHECK_OUTPUT;
    while cut > 0 && !text.is_char_boundary(cut) {
        cut -= 1;
    }
    format!("{}\n[… {} more bytes]", &text[..cut], text.len() - cut)
}

/// A fresh await id: the second it was registered, this process, and a counter — sorts
/// chronologically, is unique across concurrent turns, and is safe as a filename.
fn new_id(now: u64) -> String {
    use std::sync::atomic::{AtomicU64, Ordering};
    static SEQ: AtomicU64 = AtomicU64::new(0);
    let seq = SEQ.fetch_add(1, Ordering::Relaxed);
    format!("w-{now:010}-{:06}-{seq:04}", std::process::id() % 1_000_000)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{AgentRunFinished, AgentRunStarted};
    use adi_events::Event;

    fn scratch(tag: &str) -> Awaits {
        let root = std::env::temp_dir().join(format!(
            "adi-awaits-{tag}-{}-{:?}",
            std::process::id(),
            std::thread::current().id(),
        ));
        let _ = std::fs::remove_dir_all(&root);
        Awaits::with_config(Config::with_root(root))
    }

    fn request(note: &str) -> Request {
        Request {
            note: note.into(),
            events: vec!["adi.tasks.*".into()],
            ..Request::default()
        }
    }

    /// Pause the real shell check until the test has changed its pending record. The files are
    /// only synchronization: neither timing luck nor a live agent is needed to hit the race.
    #[cfg(unix)]
    fn during_timer_check<T>(
        tag: &str,
        passes: bool,
        change: impl FnOnce(&Awaits, &Await) -> T,
    ) -> (Awaits, Await, T, Option<Woken>) {
        use std::time::{Duration, Instant};

        let store = scratch(tag);
        std::fs::create_dir_all(store.config().root()).unwrap();
        let check = format!(
            "touch started; while [ ! -f release ]; do sleep 0.01; done; exit {}",
            i32::from(!passes)
        );
        let saved = register(
            &store,
            "watcher",
            "conv-1",
            &Request {
                every_seconds: Some(60),
                check: Some(check),
                cwd: store.config().root().display().to_string(),
                ..Request::default()
            },
        )
        .unwrap();
        let worker_store = Awaits::with_config(store.config().clone());
        let observed = saved.clone();
        let worker = std::thread::spawn(move || {
            let agents = Agents::with_config(worker_store.config().clone());
            consider(&agents, &worker_store, &observed, Cause::Timer)
        });
        let deadline = Instant::now() + Duration::from_secs(5);
        while !store.config().root().join("started").exists() {
            assert!(Instant::now() < deadline, "the scratch check did not start");
            std::thread::sleep(Duration::from_millis(5));
        }
        let changed = change(&store, &saved);
        std::fs::write(store.config().root().join("release"), "").unwrap();
        let woken = worker.join().unwrap();
        (store, saved, changed, woken)
    }

    #[test]
    #[cfg(unix)]
    fn regression_a_failed_timer_check_does_not_recreate_an_ignored_await() {
        let (store, saved, ignored, _) =
            during_timer_check("ignore-running", false, |store, saved| {
                ignore(store, &saved.agent, &saved.conv, &saved.id)
            });
        ignored.expect("ignore succeeded while the check was running");
        assert!(
            store.get(&saved.id).is_none(),
            "the check must not undo ignore"
        );
        let _ = std::fs::remove_dir_all(store.config().root());
    }

    #[test]
    #[cfg(unix)]
    fn regression_a_failed_timer_check_preserves_a_concurrent_update() {
        let (store, saved, updated, _) =
            during_timer_check("update-running", false, |store, saved| {
                update(
                    store,
                    &saved.agent,
                    &saved.conv,
                    &saved.id,
                    &Change {
                        note: Some("new instructions".into()),
                        check: Some("true".into()),
                        after_seconds: Some(3600),
                        ..Change::default()
                    },
                )
            });
        let updated = updated.expect("update succeeded while the check was running");
        assert_eq!(
            store.get(&saved.id),
            Some(updated),
            "a stale check cannot rearm the old record"
        );
        let _ = std::fs::remove_dir_all(store.config().root());
    }

    #[test]
    #[cfg(unix)]
    fn regression_a_passing_timer_check_does_not_claim_an_updated_await() {
        let (store, saved, updated, woken) =
            during_timer_check("update-passing", true, |store, saved| {
                update(
                    store,
                    &saved.agent,
                    &saved.conv,
                    &saved.id,
                    &Change {
                        check: Some("false".into()),
                        after_seconds: Some(3600),
                        ..Change::default()
                    },
                )
            });
        let updated = updated.expect("update succeeded while the old check was running");
        assert!(
            woken.is_none(),
            "the passing verdict belongs to the superseded check"
        );
        assert_eq!(store.get(&saved.id), Some(updated));
        let _ = std::fs::remove_dir_all(store.config().root());
    }

    /// The rule an automatically registered wake stands on. `adi.agents.run.finished` fires for
    /// every run on the machine, so an await that matched the name alone would wake its conversation
    /// on a stranger's ending — and, worse, read it as the one it started.
    #[test]
    fn a_wake_scoped_to_one_run_ignores_every_other_runs_ending() {
        let store = scratch("scoped");
        let mut req = request("the run you started ended");
        req.events = vec![AgentRunFinished::NAME.into()];
        req.when = [("run_id".to_string(), "r-42".to_string())]
            .into_iter()
            .collect();
        let saved = register(&store, "watcher", "conv-1", &req).expect("register");

        let name = AgentRunFinished::NAME;
        let matching = AgentRunFinished::new("r-42", "solver", false)
            .to_record()
            .expect("matching record");
        let other = AgentRunFinished::new("r-43", "solver", false)
            .to_record()
            .expect("other record");
        assert!(saved.wants(&matching.name, &matching.payload));
        assert!(!saved.wants(&other.name, &other.payload));
        assert!(
            !saved.wants(name, r#"{"agent":"solver"}"#),
            "a missing field is not a match"
        );
        assert!(
            !saved.wants("adi.tasks.created", r#"{"run_id":"r-42"}"#),
            "the name still gates"
        );
        assert!(
            saved.describe().contains("run_id=r-42"),
            "the filter belongs in what the run is told: {}",
            saved.describe()
        );

        let _ = std::fs::remove_dir_all(store.dir());
    }

    /// A filter that cannot be applied must not read as no filter. A payload the bus published as
    /// something other than an object would otherwise match everything, and the run would take a
    /// stranger's ending for its own.
    #[test]
    fn an_unreadable_payload_matches_nothing() {
        let a = Await {
            id: "w-test".into(),
            agent: "watcher".into(),
            conv: "conv-1".into(),
            note: String::new(),
            events: vec![AgentRunFinished::NAME.into()],
            when: [("run_id".to_string(), "r-42".to_string())]
                .into_iter()
                .collect(),
            at: None,
            every: None,
            check: None,
            cwd: String::new(),
            expires_at: None,
            expiry_wakes: false,
            created_at: 0,
            baseline_seq: 0,
            fails: 0,
            broken: 0,
            last_check: None,
            mcp_auth: None,
            adi_report: None,
        };
        assert!(!a.wants(AgentRunFinished::NAME, "not json at all"));
        assert!(!a.wants(AgentRunFinished::NAME, "[]"));
        assert!(!a.wants(AgentRunFinished::NAME, ""));
    }

    /// A filter with no events to filter is a mistake worth naming: the run believes it is waiting
    /// on one specific thing, and a bare timer would wake it on the first tick regardless.
    #[test]
    fn a_payload_filter_without_events_is_refused() {
        let store = scratch("filter-no-events");
        let req = Request {
            note: "waiting".into(),
            when: [("run_id".to_string(), "r-42".to_string())]
                .into_iter()
                .collect(),
            after_seconds: Some(60),
            ..Request::default()
        };
        let err = register(&store, "watcher", "conv-1", &req).expect_err("refused");
        assert!(err.to_string().contains("`when`"), "{err}");

        let _ = std::fs::remove_dir_all(store.dir());
    }

    /// What an action hands back to the run that invoked it: the wake is already registered, and the
    /// two ways out of it are named. A wake nobody asked for that cannot be refused is worse than no
    /// wake at all — it holds one of the few slots the conversation gets.
    #[test]
    fn an_action_registers_a_wake_and_says_how_to_be_rid_of_it() {
        let store = scratch("follow-up");
        let who = Caller {
            agent: "watcher".into(),
            conv: "conv-1".into(),
        };
        let mut req = request("the agent you started ended");
        req.events = vec![AgentRunFinished::NAME.into()];
        let note = follow_up(&store, &who, &req);

        let pending = store.for_conversation("watcher", "conv-1");
        assert_eq!(
            pending.len(),
            1,
            "the wake is registered before the caller reads about it"
        );
        assert!(note.contains(&pending[0].id), "{note}");
        assert!(
            note.contains("awaits ignore"),
            "the way out has to be in it: {note}"
        );
        assert!(
            note.contains("awaits update"),
            "so does the way to change it: {note}"
        );
        assert!(
            !pending[0].cwd.trim().is_empty(),
            "a check added later has to run somewhere"
        );

        let _ = std::fs::remove_dir_all(store.dir());
    }

    /// ADI-MONO-164: a command running inside a backgrounded job that goes on to register its own
    /// await — `adi-mono agents run`, launched through `Bash(background: true)`, is the real case —
    /// must not leave the caller holding both that job's own exit-wake and the new one. The job's
    /// own wake is the one `jobs::done_check` writes into an await's `check`, found by its id and
    /// dropped the moment the new one is registered in its place. Exercised at the level
    /// `follow_up` actually works at — `enclosing_job` reading the environment — rather than
    /// mocking that away, since that plumbing (ADI-MONO-164's "find how the job id reaches the
    /// child process") is exactly what this test is for.
    #[test]
    fn follow_up_drops_the_enclosing_jobs_own_exit_wake() {
        let store = scratch("follow-up-supersedes-job");
        let who = Caller {
            agent: "watcher".into(),
            conv: "conv-1".into(),
        };
        let job_await = register(
            &store,
            "watcher",
            "conv-1",
            &Request {
                note: "you started this in the background".into(),
                every_seconds: Some(5),
                check: Some("test -f job-9000.exit".into()),
                ..Request::default()
            },
        )
        .expect("register the job's own wake");

        // SAFETY: this is the one test in this crate that touches `ADI_JOB`.
        let previous = std::env::var("ADI_JOB").ok();
        #[allow(unsafe_code)]
        unsafe {
            std::env::set_var(jobs::JOB_ENV, "job-9000");
        }

        let mut req = request("the agent you started ended");
        req.events = vec![AgentRunFinished::NAME.into()];
        let note = follow_up(&store, &who, &req);

        #[allow(unsafe_code)]
        unsafe {
            match previous {
                Some(v) => std::env::set_var(jobs::JOB_ENV, v),
                None => std::env::remove_var(jobs::JOB_ENV),
            }
        }

        let pending = store.for_conversation("watcher", "conv-1");
        assert_eq!(
            pending.len(),
            1,
            "exactly one wake per launch, not the job's and the run's: {pending:?}"
        );
        assert!(note.contains(&pending[0].id), "{note}");
        assert!(
            store.get(&job_await.id).is_none(),
            "the job's own exit-wake is superseded, not left pending"
        );

        let _ = std::fs::remove_dir_all(store.dir());
    }

    /// A job this command is not running inside of is none of its business — nothing is dropped
    /// when there is no enclosing job to supersede.
    #[test]
    fn follow_up_leaves_other_awaits_alone_with_no_enclosing_job() {
        let store = scratch("follow-up-no-job");
        let who = Caller {
            agent: "watcher".into(),
            conv: "conv-1".into(),
        };
        let unrelated = register(
            &store,
            "watcher",
            "conv-1",
            &Request {
                note: "something else entirely".into(),
                every_seconds: Some(60),
                check: Some("test -f job-42.exit".into()),
                ..Request::default()
            },
        )
        .expect("register");

        let mut req = request("the agent you started ended");
        req.events = vec![AgentRunFinished::NAME.into()];
        let _ = follow_up(&store, &who, &req);

        assert!(
            store.get(&unrelated.id).is_some(),
            "with no enclosing job, nothing here is superseded"
        );

        let _ = std::fs::remove_dir_all(store.dir());
    }

    /// The cap still holds against a wake the run did not ask for, and it is told so rather than
    /// being left believing something will report back.
    #[test]
    fn an_action_that_cannot_register_says_the_work_is_running_anyway() {
        let store = scratch("follow-up-full");
        let who = Caller {
            agent: "watcher".into(),
            conv: "conv-1".into(),
        };
        for i in 0..MAX_PER_CONVERSATION {
            register(&store, "watcher", "conv-1", &request(&format!("wake {i}")))
                .expect("register");
        }
        let note = follow_up(&store, &who, &request("one too many"));
        assert!(note.starts_with("Nothing will wake you"), "{note}");
        assert!(note.contains("running either way"), "{note}");
        assert_eq!(
            store.for_conversation("watcher", "conv-1").len(),
            MAX_PER_CONVERSATION
        );

        let _ = std::fs::remove_dir_all(store.dir());
    }

    /// Ignoring is scoped to the conversation that owns the wake. An id travels in plain text and
    /// every await in the store is one directory apart, so without the scope one run could cancel
    /// another's wake and leave it waiting on something that is never coming.
    #[test]
    fn a_wake_is_dropped_by_its_own_conversation_and_by_nobody_else() {
        let store = scratch("ignore");
        let saved = register(&store, "watcher", "conv-1", &request("waiting")).expect("register");

        let err = ignore(&store, "watcher", "conv-2", &saved.id).expect_err("another conversation");
        assert!(err.to_string().contains("no await"), "{err}");
        let err = ignore(&store, "stranger", "conv-1", &saved.id).expect_err("another agent");
        assert!(err.to_string().contains("no await"), "{err}");
        assert_eq!(
            store.for_conversation("watcher", "conv-1").len(),
            1,
            "still pending"
        );

        let gone = ignore(&store, "watcher", "conv-1", &saved.id).expect("its own");
        assert_eq!(gone.id, saved.id);
        assert!(store.for_conversation("watcher", "conv-1").is_empty());

        let err = ignore(&store, "watcher", "conv-1", &saved.id).expect_err("twice");
        assert!(err.to_string().contains("nor is any other"), "{err}");

        let _ = std::fs::remove_dir_all(store.dir());
    }

    /// Changing beats replacing: the id survives, so nothing that already named the wake goes stale,
    /// and it never stops watching in the gap a drop-and-re-register would leave.
    #[test]
    fn a_wake_is_changed_in_place_and_keeps_its_id() {
        let store = scratch("update");
        let mut req = request("the old note");
        req.events = vec![AgentRunFinished::NAME.into()];
        let saved = register(&store, "watcher", "conv-1", &req).expect("register");
        assert!(saved.at.is_none(), "no deadline yet");

        let changed = update(
            &store,
            "watcher",
            "conv-1",
            &saved.id,
            &Change {
                note: Some("the reason, not the mechanics".into()),
                every_seconds: Some(30),
                check: Some("test -f done".into()),
                ..Change::default()
            },
        )
        .expect("update");

        assert_eq!(
            changed.id, saved.id,
            "the id the caller was handed still names it"
        );
        assert_eq!(changed.note, "the reason, not the mechanics");
        assert_eq!(
            changed.events, saved.events,
            "what was not named was left alone"
        );
        assert_eq!(changed.every, Some(30));
        assert!(
            changed.at.is_some(),
            "a poll with no deadline behind it is never looked at"
        );
        assert_eq!(changed.check.as_deref(), Some("test -f done"));
        assert_eq!(store.for_conversation("watcher", "conv-1"), vec![changed]);

        let _ = std::fs::remove_dir_all(store.dir());
    }

    #[test]
    fn a_change_that_empties_the_wake_condition_is_refused() {
        let store = scratch("update-empty");
        let mut req = request("waiting on events alone");
        req.events = vec!["adi.tasks.created".into()];
        let saved = register(&store, "watcher", "conv-1", &req).expect("register");

        let err = update(
            &store,
            "watcher",
            "conv-1",
            &saved.id,
            &Change {
                events: Some(Vec::new()),
                ..Change::default()
            },
        )
        .expect_err("refused");
        assert!(err.to_string().contains("nothing to wake on"), "{err}");
        assert_eq!(
            store.for_conversation("watcher", "conv-1"),
            vec![saved],
            "the refusal leaves the wake exactly as it was"
        );

        let _ = std::fs::remove_dir_all(store.dir());
    }

    #[test]
    fn a_registered_await_round_trips_and_is_claimed_exactly_once() {
        let store = scratch("roundtrip");
        let saved =
            register(&store, "watcher", "conv-1", &request("check the deploy")).expect("register");
        assert!(saved.id.starts_with("w-"));

        let listed = store.for_conversation("watcher", "conv-1");
        assert_eq!(listed, vec![saved.clone()]);
        assert!(store.for_conversation("watcher", "other").is_empty());

        assert!(store.claim(&saved.id));
        assert!(!store.claim(&saved.id));
        assert!(store.list().is_empty());

        let _ = std::fs::remove_dir_all(store.dir());
    }

    #[test]
    fn an_await_that_can_never_fire_is_refused_with_a_reason() {
        let store = scratch("nothing");
        let req = Request {
            note: "waiting".into(),
            check: Some("true".into()),
            ..Request::default()
        };
        let err = register(&store, "watcher", "conv-1", &req).expect_err("must be refused");
        assert!(
            matches!(&err, Error::Arguments(m) if m.contains("something to wake on")),
            "{err}"
        );
        assert!(store.list().is_empty(), "nothing was stored");

        let _ = std::fs::remove_dir_all(store.dir());
    }

    #[test]
    fn a_conversation_cannot_hoard_awaits() {
        let store = scratch("cap");
        for i in 0..MAX_PER_CONVERSATION {
            register(&store, "watcher", "conv-1", &request(&format!("note {i}")))
                .expect("register");
        }
        let err = register(&store, "watcher", "conv-1", &request("one too many"))
            .expect_err("the cap must bite");
        assert!(
            matches!(&err, Error::Arguments(m) if m.contains("limit")),
            "{err}"
        );
        register(&store, "watcher", "conv-2", &request("elsewhere")).expect("other conversation");

        let _ = std::fs::remove_dir_all(store.dir());
    }

    /// The two patterns worth refusing: one the bus could never match, and one that matches
    /// everything — including the events a run's own wake goes on to cause.
    #[test]
    fn a_pattern_that_cannot_match_or_matches_everything_is_refused() {
        for good in [
            "adi.tasks.created",
            "adi.tasks.*",
            "adi.**",
            "*.tasks.created",
        ] {
            assert!(check_pattern(good).is_ok(), "{good} should be a pattern");
        }
        for bad in ["", "adi.*ed.created", "adi tasks.*", "adi/tasks"] {
            let err = check_pattern(bad).expect_err("{bad} should be refused");
            assert!(
                matches!(&err, Error::Arguments(m) if m.contains("whole wildcard")),
                "{bad}: {err}"
            );
        }
        for everything in ["**", "*", "*.**"] {
            let err = check_pattern(everything).expect_err("too broad");
            assert!(
                matches!(&err, Error::Arguments(m) if m.contains("every event")),
                "{everything}: {err}"
            );
        }
    }

    #[test]
    fn patterns_decide_which_events_are_candidates() {
        let store = scratch("patterns");
        let req = Request {
            note: "tasks only".into(),
            events: vec!["adi.tasks.*".into(), "adi.agents.run.**".into()],
            ..Request::default()
        };
        let saved = register(&store, "watcher", "conv-1", &req).expect("register");

        assert!(saved.wants_event("adi.tasks.created"));
        assert!(saved.wants_event(AgentRunStarted::NAME));
        assert!(!saved.wants_event("adi.tasks.sub.created"));
        assert!(!saved.wants_event("adi.projects.saved"));

        let _ = std::fs::remove_dir_all(store.dir());
    }

    #[test]
    fn a_poll_looks_one_interval_from_now_and_keeps_its_interval() {
        let store = scratch("poll");
        let req = Request {
            note: "is the build done?".into(),
            every_seconds: Some(60),
            check: Some("test -f build.done".into()),
            ..Request::default()
        };
        let saved = register(&store, "watcher", "conv-1", &req).expect("register");
        let now = now_unix();
        assert!(
            saved.at.is_some_and(|at| at > now),
            "the first look is in the future"
        );
        assert!(saved.at.is_some_and(|at| at <= now + 61));
        assert_eq!(saved.every, Some(60));
        assert!(
            saved.describe().contains("then every 60s"),
            "{}",
            saved.describe()
        );
        let stable = saved.describe_stable();
        assert!(
            stable.contains(" UTC, then every 60s") && !stable.contains("in "),
            "{stable}"
        );

        let guarded = register(
            &store,
            "watcher",
            "conv-2",
            &Request {
                note: "still building?".into(),
                after_seconds: Some(600),
                check: Some("test -f build.done".into()),
                ..Request::default()
            },
        )
        .expect("register");
        assert_eq!(guarded.every, Some(600));

        let once = register(
            &store,
            "watcher",
            "conv-3",
            &Request {
                note: "in ten minutes".into(),
                after_seconds: Some(600),
                ..Request::default()
            },
        )
        .expect("register");
        assert_eq!(once.every, None);

        let _ = std::fs::remove_dir_all(store.dir());
    }

    #[test]
    fn a_check_that_exits_zero_passes_and_carries_its_output() {
        let store = scratch("check");
        let a = register(
            &store,
            "watcher",
            "conv-1",
            &Request {
                note: "n".into(),
                events: vec!["adi.tasks.*".into()],
                check: Some("echo the-build-is-green".into()),
                ..Request::default()
            },
        )
        .expect("register");

        let outcome = run_check(
            &a,
            a.check.as_deref().expect("check"),
            Cause::Event {
                name: "adi.tasks.created",
                payload: "{}",
            },
            CHECK_TIMEOUT_MS,
        );
        assert!(outcome.passed);
        assert!(
            outcome.output.contains("the-build-is-green"),
            "{}",
            outcome.output
        );

        assert!(!run_check(&a, "exit 1", Cause::Timer, CHECK_TIMEOUT_MS).passed);

        let _ = std::fs::remove_dir_all(store.dir());
    }

    #[test]
    fn a_check_can_read_the_cause_and_the_event_that_woke_it() {
        let store = scratch("checkenv");
        let a = register(
            &store,
            "watcher",
            "conv-1",
            &Request {
                note: "n".into(),
                events: vec!["adi.tasks.*".into()],
                ..Request::default()
            },
        )
        .expect("register");

        let script = r#"printf '%s/%s/%s' "$ADI_CAUSE" "$ADI_EVENT" "$ADI_PAYLOAD""#;
        let outcome = run_check(
            &a,
            script,
            Cause::Event {
                name: "adi.tasks.created",
                payload: r#"{"id":"t1"}"#,
            },
            CHECK_TIMEOUT_MS,
        );
        assert_eq!(outcome.output, r#"event/adi.tasks.created/{"id":"t1"}"#);

        let _ = std::fs::remove_dir_all(store.dir());
    }

    /// A check that hangs must not hold the app's await worker, and must read as "not yet" rather
    /// than waking a run on a question that was never answered. A tiny budget, so the test costs the
    /// timeout rather than the sleep.
    #[test]
    fn a_hanging_check_is_killed_and_reads_as_not_yet() {
        let a = Await {
            id: "w-test".into(),
            agent: "watcher".into(),
            conv: "conv-1".into(),
            note: String::new(),
            events: Vec::new(),
            when: BTreeMap::new(),
            at: None,
            every: None,
            check: Some("sleep 30".into()),
            cwd: String::new(),
            expires_at: None,
            expiry_wakes: false,
            created_at: 0,
            baseline_seq: 0,
            fails: 0,
            broken: 0,
            last_check: None,
            mcp_auth: None,
            adi_report: None,
        };
        let outcome = run_check(&a, "sleep 30", Cause::Timer, 200);
        assert!(!outcome.passed, "a killed check must never wake a run");
        assert!(
            outcome.output.contains("still running"),
            "{}",
            outcome.output
        );
    }

    #[test]
    fn the_wake_message_carries_the_note_the_event_and_the_check() {
        let a = Await {
            id: "w-42".into(),
            agent: "watcher".into(),
            conv: "conv-1".into(),
            note: "check whether the deploy landed".into(),
            events: vec!["adi.tasks.*".into()],
            when: BTreeMap::new(),
            at: None,
            every: None,
            check: Some("true".into()),
            cwd: String::new(),
            expires_at: None,
            expiry_wakes: false,
            created_at: 0,
            baseline_seq: 0,
            fails: 0,
            broken: 0,
            last_check: None,
            mcp_auth: None,
            adi_report: None,
        };
        let text = wake_message(
            &a,
            Cause::Event {
                name: "adi.tasks.created",
                payload: r#"{"id":"t1"}"#,
            },
            Some("build green"),
        );
        assert!(
            text.contains("adi.tasks.created fired, and your check passed"),
            "{text}"
        );
        assert_eq!(
            wake_marker(
                &a,
                Cause::Event {
                    name: "adi.tasks.created",
                    payload: r#"{"id":"t1"}"#,
                },
            ),
            Marker::AwaitWoken {
                id: "w-42".into(),
                cause: Woke::Event,
                event: "adi.tasks.created".into(),
                check: true,
            },
            "and the tag says the same in fields"
        );
        assert!(text.contains("check whether the deploy landed"), "{text}");
        assert!(text.contains(r#"{"id":"t1"}"#), "{text}");
        assert!(text.contains("build green"), "{text}");
        assert!(
            text.contains("spent"),
            "the run must know it has to re-register: {text}"
        );

        let expired = wake_message(&a, Cause::Expired, None);
        assert!(expired.contains("expired"), "{expired}");

        let polled = wake_message(&a, Cause::Timer, Some("build green"));
        assert!(polled.contains("Your check passed"), "{polled}");
        assert!(!polled.contains("The time you asked for"), "{polled}");
        let bare = Await {
            check: None,
            ..a.clone()
        };
        assert!(
            wake_message(&bare, Cause::Timer, None).contains("The time you asked for"),
            "a checkless timer is the clock and nothing else"
        );
        assert_eq!(
            wake_marker(&bare, Cause::Timer),
            Marker::AwaitWoken {
                id: "w-42".into(),
                cause: Woke::Timer,
                event: String::new(),
                check: false,
            },
            "and its tag carries no check it never had"
        );

        let dead = wake_message(&a, Cause::Dead { job_id: "job-1-0" }, None);
        assert!(dead.contains("job-1-0"), "{dead}");
        assert!(dead.contains("already exited"), "{dead}");
        assert!(
            !dead.contains("your check printed"),
            "a check that was never asked has nothing to report: {dead}"
        );
        assert_eq!(
            wake_marker(&a, Cause::Dead { job_id: "job-1-0" }),
            Marker::AwaitWoken {
                id: "w-42".into(),
                cause: Woke::Dead,
                event: String::new(),
                check: false,
            },
            "retired, not passed — even though this await had a check"
        );
    }

    /// The form the tool's description now leads with: a script on a schedule, no events at all.
    /// It has to survive registration — an await with no `events` is not an award with nothing to
    /// wake on, because its timer is the candidate and its check is the verdict.
    #[test]
    fn a_check_on_a_schedule_needs_no_events() {
        let store = scratch("scriptonly");
        let saved = register(
            &store,
            "watcher",
            "conv-1",
            &Request {
                note: "wait for the build".into(),
                every_seconds: Some(30),
                check: Some("/tmp/is-the-build-ready.sh".into()),
                ..Request::default()
            },
        )
        .expect("a check on a schedule is a complete await");

        assert!(saved.events.is_empty(), "no events, and none needed");
        assert!(saved.at.is_some(), "its timer is what makes it a candidate");
        assert_eq!(
            saved.every,
            Some(30),
            "and it looks again while the check says no"
        );
        assert!(
            !saved.wants_event("adi.tasks.created"),
            "it subscribes to nothing"
        );

        let _ = std::fs::remove_dir_all(store.dir());
    }

    #[test]
    fn forgetting_a_conversation_takes_only_its_own_awaits() {
        let store = scratch("forget");
        register(&store, "watcher", "conv-1", &request("a")).expect("register");
        register(&store, "watcher", "conv-1", &request("b")).expect("register");
        register(&store, "watcher", "conv-2", &request("c")).expect("register");

        assert_eq!(store.forget_conversation("watcher", "conv-1"), 2);
        assert!(store.for_conversation("watcher", "conv-1").is_empty());
        assert_eq!(store.for_conversation("watcher", "conv-2").len(), 1);

        let _ = std::fs::remove_dir_all(store.dir());
    }

    /// ADI-MONO-129 (2): the exact shape of the bug it was filed over — a background job wakes its
    /// conversation on its own, and a hand-written await is still out there watching the same job by
    /// a check that can never agree. `tick` must not wait for that check; the job having already
    /// exited is enough on its own.
    ///
    /// ADI-MONO-165: and once it is found, the right answer is not to wake the run and say so — a
    /// wake whose only content is "this was redundant" still costs a whole turn. It is retired
    /// quietly, found a different way, through [`Awaits::retired_for_conversation`].
    #[cfg(unix)]
    #[test]
    fn tick_retires_an_await_still_watching_a_job_that_has_already_exited() {
        use crate::backends::shell::Shell;

        let store = scratch("dead-job");
        let agents = Agents::with_config(store.config().clone());
        let agent_dir = agents.sessions().agent_dir("watcher");
        let shell = Shell::new(&agent_dir, "conv-1");
        let job = jobs::start(&agent_dir, "conv-1", &shell, &agent_dir, "exit 0").expect("start");
        for _ in 0..100 {
            if job.exit.exists() {
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(20));
        }
        assert!(job.exit.exists(), "the job settles");

        // Inverted on purpose, echoing the real bug: this check can only ever say "not yet" once
        // the job is actually done.
        let saved = register(
            &store,
            "watcher",
            "conv-1",
            &Request {
                note: "watching the job by hand".into(),
                every_seconds: Some(600),
                check: Some(format!(
                    "grep -q 'exit=' {} && exit 1; exit 0",
                    job.log.display()
                )),
                cwd: agent_dir.display().to_string(),
                ..Request::default()
            },
        )
        .expect("register");

        let woken = tick(&agents);
        assert!(
            woken.is_empty(),
            "a wake that only says \"this was redundant\" must never start a turn: {woken:?}"
        );
        assert!(
            store.get(&saved.id).is_none(),
            "retired rather than left pending for its own bad check to never agree with"
        );

        let retired = store.retired_for_conversation("watcher", "conv-1");
        assert_eq!(retired.len(), 1, "{retired:?}");
        assert_eq!(retired[0].id, saved.id);
        assert!(retired[0].reason.contains(&job.id), "{}", retired[0].reason);

        let _ = std::fs::remove_dir_all(store.dir());
    }

    /// A poll's own failure count is what lets a run that will never see its check agree be noticed
    /// well before `expires_at` — see [`STALE_CHECK_FAILURES`].
    #[test]
    fn a_polls_failing_check_counts_its_own_failures() {
        let store = scratch("fails");
        let agents = Agents::with_config(store.config().clone());
        let saved = register(
            &store,
            "watcher",
            "conv-1",
            &Request {
                note: "never".into(),
                every_seconds: Some(1),
                check: Some("exit 1".into()),
                ..Request::default()
            },
        )
        .expect("register");
        assert_eq!(saved.fails, 0, "nothing has failed yet");

        for n in 1..=5 {
            let woken = consider(
                &agents,
                &store,
                &store.get(&saved.id).unwrap(),
                Cause::Timer,
            );
            assert!(woken.is_none(), "the check never agrees");
            assert_eq!(
                store.get(&saved.id).expect("still pending").fails,
                n,
                "every not-yet counts"
            );
        }

        let _ = std::fs::remove_dir_all(store.dir());
    }

    /// The record keeps what the check last said, so a poll that is still pending shows why.
    #[test]
    #[cfg(unix)]
    fn a_polls_failing_check_leaves_its_last_verdict_on_the_record() {
        let store = scratch("last-check");
        let agents = Agents::with_config(store.config().clone());
        let saved = register(
            &store,
            "watcher",
            "conv-1",
            &Request {
                every_seconds: Some(60),
                check: Some("echo build still running; exit 3".into()),
                ..Request::default()
            },
        )
        .expect("register");

        assert!(consider(&agents, &store, &saved, Cause::Timer).is_none());
        let pending = store.get(&saved.id).expect("still pending");
        let last = pending.last_check.expect("the verdict was kept");
        assert_eq!(last.exit, Some(3));
        assert_eq!(last.verdict(), "exit 3: build still running");
        assert_eq!(pending.broken, 0, "exit 3 is the command's own answer");

        let _ = std::fs::remove_dir_all(store.dir());
    }

    /// The 4,852-failure await: a check the scheduler cannot run is not saying "not yet". After
    /// [`BROKEN_CHECK_LIMIT`] such results the conversation is woken and told, instead of polling
    /// in silence until the await expires.
    #[test]
    #[cfg(unix)]
    fn a_check_that_cannot_run_wakes_its_conversation_instead_of_polling_for_ever() {
        let store = scratch("broken-check");
        let agents = Agents::with_config(store.config().clone());
        let saved = register(
            &store,
            "watcher",
            "conv-1",
            &Request {
                note: "the deploy finished".into(),
                every_seconds: Some(60),
                check: Some("adi-no-such-command-anywhere --done".into()),
                ..Request::default()
            },
        )
        .expect("register");

        for strike in 1..BROKEN_CHECK_LIMIT {
            let current = store.get(&saved.id).expect("still pending");
            assert!(consider(&agents, &store, &current, Cause::Timer).is_none());
            let pending = store
                .get(&saved.id)
                .expect("one bad result does not spend the await");
            assert_eq!(pending.broken, strike);
            assert_eq!(pending.last_check.as_ref().and_then(|l| l.exit), Some(127));
        }
        let current = store.get(&saved.id).expect("still pending");
        let woken = consider(&agents, &store, &current, Cause::Timer).expect("told at the limit");
        assert_eq!(woken.cause, "broken");
        assert!(store.get(&saved.id).is_none(), "the await is spent");

        let message = wake_message(&current, Cause::Broken, Some("exit 127: not found"));
        assert!(message.contains("could not be run"), "{message}");
        assert!(message.contains("What went wrong"), "{message}");
        assert!(message.contains("the deploy finished"), "{message}");

        let _ = std::fs::remove_dir_all(store.dir());
    }

    /// An event's check that cannot run is counted too: with no timer there is nothing else that
    /// would ever write the failure down.
    #[test]
    #[cfg(unix)]
    fn a_broken_check_on_an_event_is_counted_and_a_working_one_resets_it() {
        let store = scratch("broken-event");
        let agents = Agents::with_config(store.config().clone());
        let saved = register(
            &store,
            "watcher",
            "conv-1",
            &Request {
                events: vec!["adi.tasks.*".into()],
                check: Some("adi-no-such-command-anywhere".into()),
                ..Request::default()
            },
        )
        .expect("register");
        let event = Cause::Event {
            name: "adi.tasks.created",
            payload: "{}",
        };

        assert!(consider(&agents, &store, &saved, event).is_none());
        let struck = store.get(&saved.id).expect("still pending");
        assert_eq!(struck.broken, 1);

        // The command starts existing — an install finishing — and merely says "not yet".
        let mut fixed = struck.clone();
        fixed.check = Some("exit 1".into());
        store.save(&fixed).unwrap();
        assert!(consider(&agents, &store, &fixed, event).is_none());
        assert_eq!(store.get(&saved.id).expect("still pending").broken, 0);

        let _ = std::fs::remove_dir_all(store.dir());
    }

    /// A check that outstays its budget ran; it is slow, not broken, and keeps polling.
    #[test]
    #[cfg(unix)]
    fn a_check_that_times_out_is_not_called_broken() {
        let store = scratch("slow-not-broken");
        let saved = register(
            &store,
            "watcher",
            "conv-1",
            &Request {
                every_seconds: Some(60),
                check: Some("sleep 5".into()),
                ..Request::default()
            },
        )
        .expect("register");
        let outcome = run_check(&saved, "sleep 5", Cause::Timer, 50);
        assert!(!outcome.passed);
        assert!(outcome.broken.is_none(), "{:?}", outcome.broken);

        let gone = Await {
            cwd: "/adi/no/such/directory".into(),
            ..saved.clone()
        };
        let outcome = run_check(&gone, "true", Cause::Timer, 5_000);
        assert!(
            outcome.broken.is_some(),
            "a check with no directory never ran"
        );

        let _ = std::fs::remove_dir_all(store.dir());
    }

    /// The liveness number: a store nothing ticks says so, and one that is ticked reads fresh.
    #[test]
    fn the_scheduler_heartbeat_is_fresh_after_a_tick_and_stalled_when_it_stops() {
        let store = scratch("heartbeat");
        let agents = Agents::with_config(store.config().clone());
        let now = now_unix();

        let never = store.scheduler();
        assert_eq!(never.last_tick_at, None);
        assert!(!never.stalled(now), "no heartbeat is unknown, not stalled");
        assert!(never.warning(now).is_none());

        let _ = tick(&agents);
        let beating = store.scheduler();
        assert_eq!(beating.pid, Some(std::process::id()));
        assert!(beating.age(now_unix()).expect("a heartbeat") <= 2);
        assert!(!beating.stalled(now_unix()));
        assert!(beating.describe(now_unix()).contains("last ticked"));

        // Eleven hours and twenty minutes later, with nothing having ticked since.
        let later = now_unix() + 11 * 3600 + 20 * 60;
        assert!(beating.stalled(later));
        let said = beating.describe(later);
        assert!(said.contains("11h 20m ago"), "{said}");
        assert!(said.contains("restarted"), "{said}");
        assert!(
            beating
                .warning(later)
                .expect("a warning")
                .contains("WARNING")
        );

        let _ = std::fs::remove_dir_all(store.dir());
    }

    /// A second and third beat only move the file's time; they are what a full disk still allows.
    #[test]
    fn a_heartbeat_is_refreshed_in_place() {
        let store = scratch("heartbeat-refresh");
        store.beat();
        let path = store.config().module(MODULE).raw_path(TICK_FILE);
        let old = std::time::SystemTime::now() - std::time::Duration::from_secs(3600);
        std::fs::File::options()
            .write(true)
            .open(&path)
            .and_then(|f| f.set_modified(old))
            .unwrap();
        assert!(store.scheduler().age(now_unix()).unwrap() >= 3599);

        store.beat();
        assert!(store.scheduler().age(now_unix()).unwrap() <= 2, "refreshed");
        assert_eq!(store.scheduler().pid, Some(std::process::id()));
        assert!(
            store.list().is_empty(),
            "the heartbeat is never read as an await"
        );

        let _ = std::fs::remove_dir_all(store.dir());
    }

    /// "You will be woken" is not said without the caveat when nothing is firing awaits.
    #[test]
    fn registering_while_the_scheduler_is_stalled_says_so() {
        let store = scratch("register-stalled");
        store.beat();
        let path = store.config().module(MODULE).raw_path(TICK_FILE);
        let who = Caller {
            agent: "watcher".into(),
            conv: "conv-1".into(),
        };
        let fresh = follow_up(&store, &who, &request("first"));
        assert!(!fresh.contains("WARNING"), "{fresh}");

        let old = std::time::SystemTime::now() - std::time::Duration::from_secs(7200);
        std::fs::File::options()
            .write(true)
            .open(&path)
            .and_then(|f| f.set_modified(old))
            .unwrap();
        let stalled = follow_up(&store, &who, &request("second"));
        assert!(stalled.contains("WARNING"), "{stalled}");
        assert!(stalled.contains("2h 0m ago"), "{stalled}");

        let _ = std::fs::remove_dir_all(store.dir());
    }

    #[test]
    fn spans_of_time_are_worded_for_a_person() {
        assert_eq!(duration_words(1), "1s");
        assert_eq!(duration_words(119), "119s");
        assert_eq!(duration_words(420), "7m");
        assert_eq!(duration_words(11 * 3600 + 20 * 60), "11h 20m");
        assert_eq!(duration_words(3 * 86_400 + 4 * 3600), "3d 4h");
    }

    /// ADI-MONO-216: the race Igor reported, for a background job. `background` starts the job
    /// *first* and only then registers the wake that watches it (the order has to be that way
    /// round — see that function's own doc) — so a job fast enough to exit in the gap between the
    /// two leaves `register` writing an await whose subject is already gone before anyone has asked
    /// its check even once. Before this fix `tick` read that shape as [`dead_job_subject`]'s "already
    /// covered elsewhere" and retired it unseen; nothing elsewhere had covered it, because this
    /// *is* the job's one wake.
    #[cfg(unix)]
    #[test]
    fn tick_wakes_a_background_jobs_own_await_even_if_the_job_had_already_exited_before_it_registered()
     {
        use crate::backends::shell::Shell;

        let store = scratch("job-raced-registration");
        let agents = Agents::with_config(store.config().clone());
        let agent_dir = agents.sessions().agent_dir("watcher");
        let shell = Shell::new(&agent_dir, "conv-1");
        let job =
            jobs::start(&agent_dir, "conv-1", &shell, &agent_dir, "echo done").expect("start");
        for _ in 0..100 {
            if job.exit.exists() {
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(20));
        }
        assert!(
            job.exit.exists(),
            "the job settles before the await below exists"
        );

        // Exactly `background`'s own shape: `check` is `jobs::done_check`, registered only now.
        let saved = register(
            &store,
            "watcher",
            "conv-1",
            &Request {
                note: "you started this in the background".into(),
                every_seconds: Some(jobs::LOOK_EVERY_SECONDS),
                check: Some(jobs::done_check(&job)),
                cwd: agent_dir.display().to_string(),
                ..Request::default()
            },
        )
        .expect("register");

        let woken = tick(&agents);
        assert_eq!(
            woken.len(),
            1,
            "the job's only wake must fire, not be retired as redundant: {woken:?}"
        );
        assert_eq!(woken[0].id, saved.id);
        assert_eq!(woken[0].cause, "timer");
        assert!(
            store.get(&saved.id).is_none(),
            "claimed once it fired, same as any other wake"
        );
        assert!(
            store
                .retired_for_conversation("watcher", "conv-1")
                .is_empty(),
            "this was a real wake, not a dead one"
        );

        // Fires once: a second sweep over an empty store has nothing left to claim.
        assert!(tick(&agents).is_empty());

        let _ = std::fs::remove_dir_all(store.dir());
    }

    /// ADI-MONO-216: the race Igor reported, for an event. `follow_up` registers a run's wake
    /// *after* the run has already been launched, so a run fast enough to finish in that gap
    /// publishes `adi.agents.run.finished` before any await exists to catch it — [`on_event`] only
    /// ever hands an event to awaits pending at the moment it arrives, so a subscriber a beat late
    /// would otherwise never see it. `tick`'s own replay from [`Await::baseline_seq`] is this
    /// await's one chance to notice what it missed — exercised here exactly as the launcher
    /// captures it, with the baseline read *before* the event the launch causes.
    #[test]
    fn tick_wakes_an_await_whose_event_already_fired_before_it_registered() {
        let store = scratch("event-raced-registration");
        let agents = Agents::with_config(store.config().clone());
        let events = Events::with_config(store.config().clone());

        // The launcher captures its baseline before launching, the way `agents.rs` does.
        let baseline_seq = Some(events.head().expect("head"));

        // The event fires first — nothing is watching for it yet.
        events
            .emit_event(&AgentRunFinished::new("r-42", "worker", false))
            .expect("emit");

        // Only now does the launcher's own wake land in the store, scoped to the one run_id.
        let saved = register(
            &store,
            "watcher",
            "conv-1",
            &Request {
                note: "the run you started ended".into(),
                events: vec![AgentRunFinished::NAME.into()],
                when: [("run_id".to_string(), "r-42".to_string())]
                    .into_iter()
                    .collect(),
                baseline_seq,
                ..Request::default()
            },
        )
        .expect("register");

        let woken = tick(&agents);
        assert_eq!(
            woken.len(),
            1,
            "the already-published event must still wake it: {woken:?}"
        );
        assert_eq!(woken[0].id, saved.id);
        assert_eq!(woken[0].cause, "event");
        assert!(store.get(&saved.id).is_none(), "claimed once it fired");

        // Fires exactly once: a second sweep sees nothing left pending.
        assert!(tick(&agents).is_empty());
        let _ = std::fs::remove_dir_all(store.dir());
    }

    /// The replay in [`already_published`] must still respect `when`: a stranger's run finishing in
    /// the same gap — after the baseline, so still inside what the replay reads — is not this
    /// await's to claim, before or after it was subscribed.
    #[test]
    fn tick_replay_still_scopes_a_wake_to_the_one_run_it_named() {
        let store = scratch("event-raced-scoped");
        let agents = Agents::with_config(store.config().clone());
        let events = Events::with_config(store.config().clone());

        // Baseline captured before the launch, same as the real launcher — the stranger's ending
        // below is still in the replay's own range, so only `when` is what has to exclude it.
        let baseline_seq = Some(events.head().expect("head"));

        events
            .emit_event(&AgentRunFinished::new("r-43", "worker", false))
            .expect("emit a stranger's ending");

        let saved = register(
            &store,
            "watcher",
            "conv-1",
            &Request {
                note: "the run you started ended".into(),
                events: vec![AgentRunFinished::NAME.into()],
                when: [("run_id".to_string(), "r-42".to_string())]
                    .into_iter()
                    .collect(),
                baseline_seq,
                ..Request::default()
            },
        )
        .expect("register");

        assert!(
            tick(&agents).is_empty(),
            "a stranger's ending in the replay window is still not this run's"
        );
        assert_eq!(
            store.get(&saved.id).as_ref(),
            Some(&saved),
            "left pending for its own run"
        );

        let _ = std::fs::remove_dir_all(store.dir());
    }

    /// The regression the follow-up to ADI-MONO-216 exists for: `REPLAY_WINDOW_SECS` bounded which
    /// awaits got replayed, but not how far back the replay itself looked, so a task created long
    /// before a run ever asked to be told about one still read as "the next time this happens" —
    /// not "this already happened". A fresh await registered with no baseline of its own (a
    /// model's direct `Await` call, not an action's `follow_up`) must take the log's own current
    /// tip as where its wait begins, so an event from before registration never counts.
    #[test]
    fn tick_does_not_replay_an_event_published_before_the_awaits_own_baseline() {
        let store = scratch("replay-respects-baseline");
        let agents = Agents::with_config(store.config().clone());
        let events = Events::with_config(store.config().clone());

        // A task created well before anyone asked to be told about one.
        events
            .emit("adi.tasks.created", r#"{"id":"old-task"}"#)
            .expect("emit the old task");

        // No `baseline_seq` given — exactly a model's own `Await` call, with nothing it already
        // did to backdate the wait to. `register` must anchor it to right now, not to the log's
        // last `REPLAY_LOOKBACK` rows.
        let saved = register(
            &store,
            "watcher",
            "conv-1",
            &Request {
                note: "wake me the next time a task is created".into(),
                events: vec!["adi.tasks.created".into()],
                ..Request::default()
            },
        )
        .expect("register");
        assert!(
            saved.baseline_seq >= events.head().expect("head"),
            "a bare await's baseline is the log's tip at registration, not the beginning of time"
        );

        assert!(
            tick(&agents).is_empty(),
            "the task created before this await existed must not read as the one it is waiting for"
        );
        assert_eq!(
            store.get(&saved.id).as_ref(),
            Some(&saved),
            "left pending — nothing it is waiting for has happened yet"
        );

        // A task created after registration is exactly what this await is for.
        events
            .emit("adi.tasks.created", r#"{"id":"new-task"}"#)
            .expect("emit a task after the await existed");
        let woken = on_event(&agents, "adi.tasks.created", r#"{"id":"new-task"}"#);
        assert_eq!(woken.len(), 1, "the new task is exactly what it asked for");

        let _ = std::fs::remove_dir_all(store.dir());
    }

    #[test]
    fn register_or_coalesce_updates_existing_run_watch_instead_of_duplicating() {
        let store = scratch("coalesce-run-watch");
        let existing = register(
            &store,
            "doer",
            "conv-1",
            &Request {
                note: "You started agent bb-rce-scout (run 1798847780318-0000)".into(),
                events: vec![
                    "adi.agents.run.finished".into(),
                    "adi.agents.run.reported".into(),
                    "adi.agents.question.asked".into(),
                    "adi.agents.run.idle".into(),
                ],
                when: [
                    ("agent".into(), "bb-rce-scout".into()),
                    ("run_id".into(), "1798847780318-0000".into()),
                ]
                .into_iter()
                .collect(),
                ..Request::default()
            },
        )
        .expect("register follow_up");

        // Manual Await with only `when.run_id` and `adi.agents.run.finished` coalesces into
        // `existing`, keeping its id, full events, and `when.agent`, while updating note & expiry.
        let (updated, coalesced) = register_or_coalesce(
            &store,
            "doer",
            "conv-1",
            &Request {
                note: "Custom follow-up instructions for Shopify scout".into(),
                events: vec!["adi.agents.run.finished".into()],
                when: [("run_id".into(), "1798847780318-0000".into())]
                    .into_iter()
                    .collect(),
                expires_in_seconds: Some(3600),
                ..Request::default()
            },
        )
        .expect("coalesce");

        assert!(coalesced, "duplicate run_id await should coalesce");
        assert_eq!(updated.id, existing.id);
        assert_eq!(
            updated.note,
            "Custom follow-up instructions for Shopify scout"
        );
        assert_eq!(
            updated.when.get("agent").map(String::as_str),
            Some("bb-rce-scout")
        );
        assert_eq!(updated.events.len(), 4);
        assert!(updated.expiry_wakes);
        assert_eq!(store.for_conversation("doer", "conv-1").len(), 1);

        // A different run_id or a request with a custom `check` registers separately.
        let (other, other_coalesced) = register_or_coalesce(
            &store,
            "doer",
            "conv-1",
            &Request {
                note: "different run".into(),
                events: vec!["adi.agents.run.finished".into()],
                when: [("run_id".into(), "1798847780999-0000".into())]
                    .into_iter()
                    .collect(),
                ..Request::default()
            },
        )
        .expect("separate run");
        assert!(!other_coalesced);
        assert_ne!(other.id, existing.id);

        let (checked, checked_coalesced) = register_or_coalesce(
            &store,
            "doer",
            "conv-1",
            &Request {
                note: "checked".into(),
                events: vec!["adi.agents.run.finished".into()],
                when: [("run_id".into(), "1798847780318-0000".into())]
                    .into_iter()
                    .collect(),
                check: Some("test -f /tmp/ready".into()),
                ..Request::default()
            },
        )
        .expect("checked await");
        assert!(!checked_coalesced);
        assert_ne!(checked.id, existing.id);
        assert_eq!(store.for_conversation("doer", "conv-1").len(), 3);

        let _ = std::fs::remove_dir_all(store.dir());
    }

    #[test]
    fn register_or_coalesce_works_even_at_max_per_conversation() {
        let store = scratch("coalesce-at-cap");
        let mut first_id = String::new();
        for i in 0..MAX_PER_CONVERSATION {
            let rec = register(
                &store,
                "doer",
                "conv-cap",
                &Request {
                    note: format!("run {i}"),
                    events: vec!["adi.agents.run.finished".into()],
                    when: [
                        ("agent".into(), "solver".into()),
                        ("run_id".into(), format!("run-{i}")),
                    ]
                    .into_iter()
                    .collect(),
                    ..Request::default()
                },
            )
            .expect("register up to cap");
            if i == 0 {
                first_id = rec.id;
            }
        }
        let (updated, coalesced) = register_or_coalesce(
            &store,
            "doer",
            "conv-cap",
            &Request {
                note: "updated note at cap".into(),
                events: vec!["adi.agents.run.finished".into()],
                when: [("run_id".into(), "run-0".into())].into_iter().collect(),
                ..Request::default()
            },
        )
        .expect("coalescing should succeed at cap");
        assert!(coalesced);
        assert_eq!(updated.id, first_id);
        assert_eq!(updated.note, "updated note at cap");
        assert_eq!(
            store.for_conversation("doer", "conv-cap").len(),
            MAX_PER_CONVERSATION
        );

        let _ = std::fs::remove_dir_all(store.dir());
    }
}
