//! What the store knows about a session: one row of `sessions`, and the id it is filed under.

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};

use crate::Backend;

/// The suffix of a session's raw output log — the one thing about a session that is still a file.
pub(super) const LOG_SUFFIX: &str = "log";

/// Everything durable about a session that is not the process running it.
///
/// The `backend` is a column rather than a place. That is the whole point of the layout: an executor
/// used to be a directory level, so changing this one field moved where the history was looked for
/// and the old runs became unreachable. As a value it is just a label on a session that stays
/// exactly where it was filed.
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
pub struct SessionRecord {
    /// The session id — minted at creation, and the name every file it owns is prefixed with.
    pub id: String,
    pub agent: String,
    /// Which engine ran it — a label carried with the session, not a place it is kept.
    pub backend: Backend,
    /// Which runner started it, when that is not simply whatever runs [`backend`](Self::backend).
    ///
    /// The backend says what engine the agent is pointed at; this says who was actually driving. A
    /// simulated run is the same agent, in the same environment, with the same backend — and a
    /// person in the model's seat, so only this tells the two apart.
    ///
    /// `None` on every session written before the column existed, and on every one opened without a
    /// runner in hand, and it reads as "whatever runs its backend" — which is what those sessions
    /// were. See [`runner_of`](crate::runner::runner_of).
    pub runner: Option<crate::runner::RunnerKind>,
    /// The directory this session runs in, resolved once at creation and re-used for every later
    /// turn. An engine's own session store is keyed by the directory it ran in, so re-resolving
    /// mid-conversation makes the session unresumable and puts earlier turns' files out of reach.
    pub cwd: PathBuf,
    /// What the session was opened with — its title in any listing.
    pub message: String,
    /// Unix milliseconds the session began. Also encoded in the id.
    pub started_at: u64,
    /// Unix milliseconds the session last *said* something: the moment on the last turn recorded
    /// for it, never earlier than its start.
    ///
    /// Maintained by [`append_turn`](super::SessionStore::append_turn), which is the whole of its
    /// meaning — and, while an engine is being started for it, by `renew_launching`, so that a
    /// look can tell a slow start from one whose launcher is gone. It used to be derived per read
    /// from the newest mtime across the session's files, which read as "the last moment it moved"
    /// — and moving is not speaking. A run spooling into its log, a runner parking a sidecar, and
    /// above all a finished answer being committed by the act of *opening the chat* all touched a
    /// file, and each one sent a conversation whose last word was said days ago back to the top of
    /// a rail sorted by this.
    pub last_activity: u64,
    /// Whether a reader has hidden this session from the rail. A listing preference and nothing
    /// more — a hidden session still runs, still keeps its log, and is still returned here; it is
    /// the *view* that leaves it out.
    pub hidden: bool,
    /// Whether a reader has starred this session — kept deliberately, out of a rail that is
    /// otherwise ordered by recency alone.
    ///
    /// Unlike [`hidden`](Self::hidden) this is not only a listing preference: a starred session is
    /// never swept by [`prune_old`](super::SessionStore::prune_old). Starring a conversation that
    /// the cap then deleted out from under it would be the one thing the mark is *for*, undone.
    pub starred: bool,
    /// A reader's own name for this session, replacing the title [`message`](Self::message) would
    /// otherwise derive in any listing. `None` for the overwhelming majority, which are still known
    /// by what they were opened with.
    ///
    /// Deliberately not the same field as `message`: that is quoted verbatim in a review's "Opened
    /// with:" line, and a rename must not rewrite what a conversation was actually asked to do.
    pub title: Option<String>,
    /// The agent's own name for this session (set via `adi-mono sessions self rename`, or guessed
    /// by [`auto_title`](crate::auto_title)), kept independent from [`title`](Self::title).
    ///
    /// A user's custom [`title`](Self::title) always takes precedence in UI listings; updating this
    /// field never overwrites or hides a user's custom name, and clearing the user's custom name
    /// reveals this one instead of falling all the way back to [`message`](Self::message).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent_title: Option<String>,
    /// Who asked for this run — see [`launcher`](crate::launcher) for the vocabulary
    /// (`human`, `agent:<name>`, `automation`).
    ///
    /// Empty means nobody wrote it down: every session opened before the column existed, and any
    /// launcher that declines to say. It is deliberately *not* backfilled — "started by a person"
    /// is the one thing a listing filters on, and inferring it after the fact would put somebody's
    /// name on runs an agent spawned.
    pub launched_by: String,
    /// What this run replaces in its agent's definition — a model, a permission mode — or `None`
    /// when it runs the agent exactly as defined, which is nearly every session.
    ///
    /// Kept on the session because a conversation is answered by whatever *started* it: the agent is
    /// re-read on every later turn, so an override that lived only in the launch call would quietly
    /// lapse on the second message. See [`overrides`](crate::overrides).
    pub overrides: Option<crate::RunOverrides>,
    /// The ordered list of LLM backends this conversation may answer on, resolved once on its first
    /// turn, and the row of it answering now.
    ///
    /// On the record for the reason [`overrides`](Self::overrides) is, only harder: the agent and
    /// every backend it names are re-read on each turn, so a chain resolved per turn would let an
    /// edit made mid-conversation change what a live chat is talking to — and a backend deleted
    /// underneath it would change it *silently*, because a chain skips a row it cannot resolve.
    ///
    /// Composed from two columns and never handed out apart: a position without the list it indexes
    /// is not something a caller can do anything with. `None` on every session opened before this
    /// existed and on any opened without a chain in hand; those answer on whatever their own
    /// [`backend`](Self::backend) says, which is what they have always done.
    pub chain: Option<crate::llm::PinnedChain>,
    /// The runner's own scratch space — runner-written, and opaque to the store but for the child
    /// it names: the store lists sessions by its pid, and strikes a dead one out.
    ///
    /// A local-process runner keeps its pid in it, a pty runner its session name, and a runner whose
    /// engine lives behind an API keeps nothing at all. That last case is why this is an untyped
    /// slot rather than a handle the store would have to understand.
    pub runner_state: Option<serde_json::Value>,
    /// How this session ended, written once the first time anybody notices it stopped running.
    ///
    /// `None` means either still running or ended before this column existed. Kept on the record
    /// rather than re-read from the log, because "did it work?" is the question every listing is
    /// really asking and the log is a megabyte of somebody else's wire format.
    pub outcome: Option<RunOutcome>,
    /// Whose lease this session's turns look for, and which names.
    /// `None` means "server values only" — every session opened before this column existed,
    /// every automation launch, and every launch not made by a person whose mesh identity carries
    /// a user scope (§3.2). Written once, at
    /// [`create_as`](super::SessionStore::create_as), the same reason
    /// [`overrides`](Self::overrides) and [`chain`](Self::chain) are: a conversation is answered
    /// by whatever *started* it, not by whatever today's server policy or mesh identity says.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub lease: Option<crate::LeaseRef>,
    /// Whether an engine is being started for this session: from the commit that files a launch, or
    /// from just before a later question is recorded, up to the runner's first write into
    /// [`runner_state`](Self::runner_state) — set by `mark_launching` and gone with that write
    /// (`LaunchSession`), or, when none comes, by `clear_launching` (ADI-MONO-218).
    ///
    /// `false` for every session not opened by a launch — one built directly by
    /// [`create`](super::SessionStore::create), most of all in a test exercising something else, is
    /// simply never in this window.
    #[serde(default)]
    pub launching: bool,
}

impl SessionRecord {
    /// The display title for this session: the user's custom [`title`](Self::title) first, then
    /// the agent's own [`agent_title`](Self::agent_title), or `None` when neither is set.
    #[must_use]
    pub fn effective_title(&self) -> Option<&str> {
        self.title
            .as_deref()
            .map(str::trim)
            .filter(|t| !t.is_empty())
            .or_else(|| {
                self.agent_title
                    .as_deref()
                    .map(str::trim)
                    .filter(|t| !t.is_empty())
            })
    }
}

/// What became of a run: the engine's own verdict, its telemetry, and the head of what it said.
///
/// Stored as JSON in one column rather than as columns of its own. The fields are an engine's
/// self-report and differ between them — the Claude CLI's `terminal_reason` has no counterpart in
/// the adi loop — so a column apiece would be a table mostly full of nulls, migrated again every
/// time an engine learns to say something new.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct RunOutcome {
    /// The engine's own word for how it ended (`completed`, `api_error`, `aborted_tools`, …).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub terminal_reason: Option<String>,
    /// Whether the engine called it a failure.
    #[serde(default)]
    pub is_error: bool,
    /// Cost in micro-dollars (1e-6 USD), as the engine reported it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cost_micro_usd: Option<u64>,
    /// How long the run actually took, wall clock: [`noted_at`](Self::noted_at) minus when it
    /// started. Always known once an outcome exists, because both ends of it are the platform's own
    /// clock rather than anything an engine has to agree to report.
    ///
    /// ADI-MONO-131: this used to be the engine's own figure, which is what [`active_ms`](Self::active_ms)
    /// holds now. A run that spends most of its life waiting between turns — on a pending await,
    /// most often — has an `active_ms` far smaller than this, and that gap is the whole point of the
    /// split: conflating "how long it took" with "how long a model was actually thinking" understated
    /// a run's real duration by whatever multiple the wait was.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub duration_ms: Option<u64>,
    /// What the engine itself reported for its own active time — `duration_ms`'s entire meaning
    /// before ADI-MONO-131. `None` from an engine that reports no such thing, same as before.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub active_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub num_turns: Option<u64>,
    /// The opening of the run's answer — enough to tell a run that did the work from one that
    /// died saying it was not logged in, without opening anything.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub result_head: String,
    /// Unix milliseconds this was recorded — when the ending was *noticed*, which for a run
    /// nobody watched is later than when it happened.
    #[serde(default)]
    pub noted_at: u64,
}

const MAX_RESULT_HEAD: usize = 400;

impl RunOutcome {
    /// Whether the engine said anything at all about how this ended.
    ///
    /// A run whose log held no telemetry to parse still gets an outcome — that it stopped, and
    /// when it was noticed — and that record must not be read as *it went fine*. `false` here is
    /// "nobody knows", which is the one case worth opening the log for; a caller that flattens it
    /// to a word should say so rather than pick the optimistic one.
    ///
    /// Asked of [`active_ms`](Self::active_ms), not [`duration_ms`](Self::duration_ms): the latter is
    /// wall clock and the platform's own, so it is always known and would make this always `true`.
    #[must_use]
    pub fn is_reported(&self) -> bool {
        self.terminal_reason.is_some()
            || self.is_error
            || self.active_ms.is_some()
            || self.cost_micro_usd.is_some()
            || self.num_turns.is_some()
    }

    /// The outcome of a finished run, from whatever its engine reported, what it said, and the two
    /// moments — [`started_at`](super::SessionRecord::started_at) and `noted_at` — that give it a
    /// wall-clock [`duration_ms`](Self::duration_ms) whether or not the engine reported one of its
    /// own.
    #[must_use]
    pub fn of(
        metrics: Option<&crate::progress::TurnMetrics>,
        answer: &str,
        started_at: u64,
        noted_at: u64,
    ) -> Self {
        let mut outcome = Self {
            result_head: head(answer),
            duration_ms: Some(noted_at.saturating_sub(started_at)),
            noted_at,
            ..Self::default()
        };
        if let Some(m) = metrics {
            outcome.terminal_reason = m.terminal_reason.clone();
            outcome.is_error = m.is_error;
            outcome.cost_micro_usd = m.cost_micro_usd;
            outcome.active_ms = m.duration_ms;
            outcome.num_turns = m.num_turns;
        }
        outcome
    }
}

/// `text`'s first [`MAX_RESULT_HEAD`] characters, cut on a character boundary and marked when cut.
pub(crate) fn head(text: &str) -> String {
    let text = text.trim();
    let mut out: String = text.chars().take(MAX_RESULT_HEAD).collect();
    if out.chars().count() < text.chars().count() {
        out.push('…');
    }
    out
}

/// Build a record from a row of the columns named by
/// [`RECORD_COLUMNS`](super::RECORD_COLUMNS), in that order.
pub(super) fn from_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<SessionRecord> {
    let state: Option<String> = row.get(8)?;
    let outcome: Option<String> = row.get(9)?;
    let runner: Option<String> = row.get(10)?;
    let chain: Option<String> = row.get(15)?;
    let chain_at: i64 = row.get(16)?;
    let lease: Option<String> = row.get(17)?;
    let launching: i64 = row.get(18)?;
    Ok(SessionRecord {
        agent: row.get(0)?,
        id: row.get(1)?,
        backend: Backend::from(row.get::<_, String>(2)?.as_str()),
        // A blank is the same as absent: an older row has NULL here, and nothing should be able to
        // record the empty string as the name of a runner.
        runner: runner
            .filter(|kind| !kind.trim().is_empty())
            .map(crate::runner::RunnerKind::new),
        cwd: PathBuf::from(row.get::<_, String>(3)?),
        message: row.get(4)?,
        started_at: row.get(5)?,
        last_activity: row.get(6)?,
        hidden: row.get::<_, i64>(7)? != 0,
        starred: row.get::<_, i64>(11)? != 0,
        launched_by: row.get(12)?,
        title: row
            .get::<_, Option<String>>(14)?
            .filter(|t| !t.trim().is_empty()),
        agent_title: row
            .get::<_, Option<String>>(19)?
            .filter(|t| !t.trim().is_empty()),
        // As with the two slots below: overrides written by a newer build must not make an older
        // one unable to list the session. Unreadable reads as "none", i.e. the agent as defined.
        overrides: row
            .get::<_, Option<String>>(13)?
            .and_then(|t| serde_json::from_str(&t).ok()),
        // Same rule again, and the position is put back on the list here rather than read from the
        // blob: the blob does not carry one. A pin a newer build wrote that this one cannot parse
        // reads as "no chain" — the session answers on its own backend, which is a worse answer than
        // the truth but a far better one than an unlistable conversation.
        chain: chain
            .and_then(|t| serde_json::from_str::<crate::llm::PinnedChain>(&t).ok())
            .map(|mut pinned| {
                pinned.at = usize::try_from(chain_at).unwrap_or(0);
                pinned
            }),
        // A slot that will not parse reads as empty rather than failing the row: it belongs to a
        // runner, and a listing has no stake in what is in it.
        runner_state: state.and_then(|t| serde_json::from_str(&t).ok()),
        // Same rule, and it matters more here: an outcome written by a newer build must not make
        // an older one unable to list the session at all.
        outcome: outcome.and_then(|t| serde_json::from_str(&t).ok()),
        // Same rule again: a lease written by a newer build that this one cannot parse reads as
        // "no lease", which is a session running on the server's values — the strictly safer
        // misreading, never the other way round.
        lease: lease.and_then(|t| serde_json::from_str(&t).ok()),
        launching: launching != 0,
    })
}

/// Disambiguates ids minted within the same millisecond by one process.
static ID_SEQ: AtomicU64 = AtomicU64::new(0);

/// A time-sortable session id: `<unix_millis>-<seq>`.
///
/// The millis prefix is zero-padded so ids sort lexicographically by start time — which is what lets
/// the listing's index answer "newest first" without a sort — and the sequence separates two
/// sessions this process opens in the same millisecond. Another process may mint the very same id
/// in it, so the store [asks for the next one](super::SessionStore::create_as) when it is taken.
pub(super) fn new_id() -> String {
    let ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let seq = ID_SEQ.fetch_add(1, Ordering::Relaxed);
    format!("{ms:013}-{seq:04}")
}

/// The unix-millis start time encoded in a session id, or 0 if it can't be parsed.
pub(crate) fn started_at(id: &str) -> u64 {
    id.split_once('-')
        .and_then(|(ms, _)| ms.parse().ok())
        .unwrap_or(0)
}

pub(super) fn log_path(dir: &Path, id: &str) -> PathBuf {
    dir.join(format!("{id}.{LOG_SUFFIX}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_id_sorts_by_and_remembers_when_it_was_minted() {
        let first = new_id();
        let second = new_id();
        assert_ne!(first, second);
        assert!(first < second, "{first} should sort before {second}");
        assert!(
            started_at(&first) > 1_600_000_000_000,
            "an id decodes to a plausible unix-millis time: {first}",
        );
        assert_eq!(started_at("not-an-id"), 0);
        assert_eq!(started_at("nodashesatall"), 0);
    }

    /// ADI-MONO-131: a run that spent most of its life waiting between turns reports that wait as
    /// its duration — the engine's own (much smaller) figure moves to `active_ms` instead of being
    /// read as the whole of it.
    #[test]
    fn duration_is_wall_clock_and_active_ms_is_the_engines_own_figure() {
        let metrics = crate::progress::TurnMetrics {
            duration_ms: Some(65_823),
            ..crate::progress::TurnMetrics::default()
        };
        let outcome = RunOutcome::of(Some(&metrics), "done", 1_791_049_219_000, 1_791_049_408_000);
        assert_eq!(
            outcome.duration_ms,
            Some(189_000),
            "the whole 3m09s the run actually took"
        );
        assert_eq!(
            outcome.active_ms,
            Some(65_823),
            "the engine's own figure, not discarded, just no longer the headline"
        );
    }

    /// A wall clock is always known, even for a run whose engine said nothing at all about its own
    /// timing — unlike `active_ms`, which is exactly the signal `is_reported` is asked about.
    #[test]
    fn duration_is_known_even_with_no_engine_metrics_at_all() {
        let outcome = RunOutcome::of(None, "The run could not start: no such binary", 100, 140);
        assert_eq!(outcome.duration_ms, Some(40));
        assert_eq!(outcome.active_ms, None);
        assert!(
            !outcome.is_reported(),
            "duration_ms is always there and must not make this look like a reported ending"
        );
    }
}
