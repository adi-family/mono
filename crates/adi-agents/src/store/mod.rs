//! The session store: everything durable about a session that is *not* the process running it.
//!
//! A runner is a process manager, so it keeps nothing. The record, the queue, the hidden flag, the
//! log, and the runner's own opaque state slot all live here.
//!
//! # A database, and one file per session
//!
//! ```text
//! <sessions_dir>/sessions.db              every session, every turn, every queued message
//! <sessions_dir>/<agent>/<id>.log         the raw output a runner spools into
//! <sessions_dir>/<agent>/<id>.<whatever>  sidecars a runner invents
//! ```
//!
//! The log stays a file because it has to: a spawned child needs a real file descriptor to redirect
//! stdout and stderr into, and that is not a thing a row can be. Everything else — the record, the
//! transcript, the queue — is a row, because everything else is *listed*, and listing them as files
//! meant a `read_dir` per agent plus an open and a `stat` per session on every poll. See
//! [`db`](self::db) for the profile that settled it.
//!
//! A session still owns the whole `<id>.*` namespace of its agent directory, which is why deleting
//! sweeps by prefix: the store cannot know what a runner parked beside the log.
//!
//! # Backend-agnostic, which is a property of the *key*
//!
//! A session is found by the two things that never change — who it belongs to, and what it is
//! called — and its backend is a column. It used to be a directory level
//! (`<sessions>/<process|harness>/<agent>/…`), so a stored field decided where history was read
//! from: change an agent's `backend` and every run it had ever done vanished, unlistable and
//! undeletable, because the listing looked under the new executor's directory while the files sat
//! under the old one's. As a column it is a label on a row that stays exactly where it was filed.

mod attachments;
mod db;
pub(crate) mod dispatch;
mod goals;
mod prompts;
mod questions;
mod queue;
mod record;
mod rename;
mod session;
mod transcript;

use std::path::{Path, PathBuf};

use crate::Backend;
use crate::error::{Error, Result};
use crate::lease;
use crate::progress::TurnContent;

pub use attachments::{
    Attachment, MAX_BYTES as MAX_ATTACHMENT_BYTES, MAX_FILE_BYTES as MAX_ATTACHED_FILE_BYTES,
    MEDIA_TYPES, image_media_type, is_image, max_bytes as max_attachment_bytes,
};
pub use db::now_ms;
pub(crate) use dispatch::DispatchRow;
pub use goals::{Closed as GoalClosed, Goal, GoalState, SetBy};
pub use prompts::RecentPrompt;
pub use questions::{
    Answer, AnsweredBy, Ask, Choice, MAX_QUESTIONS, Question, Request as AskRequest,
};
pub use queue::{QueueMode, QueuedMessage};
pub use record::{RunOutcome, SessionRecord};
pub(crate) use record::{head, started_at};
pub(crate) use session::LaunchSession;
pub use session::SessionRef;
pub use transcript::{
    MAX_REACTION_EMOJI_BYTES, MAX_REACTIONS_PER_MESSAGE, TranscriptPage, Turn, TurnReaction,
    agent_reactor_id, assistant_turn, user_turn, user_turn_with, valid_reaction_emoji,
};

pub(crate) use transcript::ROLE_ASSISTANT;
/// The role a question carries — what the agent layer reads to tell an unanswered turn from a
/// settled one before it commits an answer behind it.
pub(crate) use transcript::ROLE_USER;
pub(crate) use transcript::splice_events;

/// How many sessions to keep per agent before [`prune_old`](SessionStore::prune_old) sweeps the
/// oldest finished ones.
pub const MAX_SESSIONS: usize = 50;

/// What the turn that is about to start is asked — see [`SessionStore::begin_turn`].
#[derive(Debug, Clone, Copy)]
pub(crate) enum Opening<'a> {
    /// Everything that waits in the queue, as far as one turn takes it.
    Queue,
    /// A message that never waited.
    Own(&'a QueuedMessage),
}

const DB_FILE: &str = "sessions.db";

/// The name under which `sessions.db`'s own outbox rows are relayed — see [`adi_events::outbox`].
/// Part of the idempotency key [`adi_events::outbox::relay`] mints, so it must never change once
/// anything has shipped.
const EVENT_SOURCE: &str = "agents";

/// The columns of a record, in the order [`record::from_row`] reads them.
const RECORD_COLUMNS: &str = "agent, id, backend, cwd, message, started_at, last_activity, \
                              hidden, runner_state, outcome, runner, starred, launched_by, \
                              overrides, title, chain, chain_at, lease, launching, agent_title";

/// What [`SessionStore::list_for_runs`] asks for: [`RECORD_COLUMNS`], position for position, with
/// constants for the chain, its position and the lease.
///
/// Each session is reached twice. `i` is answered from the `sessions_listing` index alone, and `s`
/// gives only columns that every store, migrated or fresh, keeps ahead of `tool_help`, so none of
/// the pages that one fills are read. A column the listing comes to need has to be one or the
/// other.
///
/// `+?1` rather than `?1` because the planner marks a bare parameter it has weighed, and a
/// statement holding a marked one is compiled again each time it is bound, however long it has
/// been kept prepared. The plus changes neither the comparison nor the index that answers it.
const RUNS_LISTING: &str = "\
    SELECT s.agent, s.id, s.backend, s.cwd, s.message, s.started_at, s.last_activity, s.hidden, \
           s.runner_state, s.outcome, i.runner, i.starred, i.launched_by, i.overrides, i.title, \
           NULL, 0, NULL, i.launching, i.agent_title \
    FROM sessions AS i JOIN sessions AS s ON s.rowid = i.rowid \
    WHERE i.agent = +?1 ORDER BY i.started_at DESC, i.id DESC";

/// Projection shared by `sessions_recent_activity` and `sessions_starred` index-driven run
/// queries — matches [`RECORD_COLUMNS`] position for position while keeping `tool_help`, `chain`,
/// and `lease` unread.
const RECENT_RUNS_SELECT: &str = "\
    SELECT s.agent, s.id, s.backend, s.cwd, s.message, s.started_at, s.last_activity, s.hidden, \
           s.runner_state, s.outcome, i.runner, i.starred, i.launched_by, i.overrides, i.title, \
           NULL, 0, NULL, i.launching, i.agent_title";

/// SQL-pushed launcher filter matching [`crate::launcher::is_human`],
/// [`crate::launcher::matches_human_caller`], and [`crate::launcher::matches_any_human_caller`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LauncherSqlFilter<'a> {
    /// Any human launch (`human`, `human:<user>`, `human@<machine>`, `human:<user>@<machine>`).
    Human,
    /// Launches owned by one human caller (username + optional originating machine/petname).
    HumanCaller(crate::launcher::HumanCaller<'a>),
    /// Launches owned by any caller in a confirmed sibling group (`me + sibling devices`).
    HumanCallers(&'a [crate::launcher::HumanCaller<'a>]),
}

/// Filter predicates pushed directly into SQL for cross-agent recent/active thread queries.
#[derive(Debug, Clone, Default)]
pub struct RecentRunsFilter<'a> {
    /// Allowed agent names (`None` = any agent; `Some(&[])` = match nothing).
    pub agents: Option<&'a [String]>,
    /// `Some(false)` -> `hidden = 0`, `Some(true)` -> `hidden = 1`, `None` -> both.
    pub hidden: Option<bool>,
    /// `Some(true)` -> `starred = 1`, `Some(false)` -> `starred = 0`, `None` -> both.
    pub starred: Option<bool>,
    /// Optional launcher narrowing (`mine` / `me`).
    pub launcher: Option<LauncherSqlFilter<'a>>,
}

fn human_caller_sql_clause(
    caller: crate::launcher::HumanCaller<'_>,
    params: &mut Vec<rusqlite::types::Value>,
) -> Option<String> {
    let user = caller.user.map(str::trim).filter(|s| !s.is_empty());
    let machine = caller.machine.map(str::trim).filter(|s| !s.is_empty());
    if !caller.is_remote {
        if let Some(m) = machine {
            params.push(rusqlite::types::Value::Text(format!("human@{m}")));
            let m_idx = params.len();
            params.push(rusqlite::types::Value::Text(format!("human:@{m}")));
            let cm_idx = params.len();
            Some(format!(
                "i.launched_by IN ('human', 'human:', ?{m_idx}, ?{cm_idx})"
            ))
        } else {
            Some(
                "(i.launched_by IN ('human', 'human:') \
                 OR substr(i.launched_by, 1, 6) = 'human@' \
                 OR substr(i.launched_by, 1, 7) = 'human:@')"
                    .to_string(),
            )
        }
    } else if let Some(u) = user {
        if let Some(m) = machine {
            params.push(rusqlite::types::Value::Text(format!("human:{u}")));
            let legacy_idx = params.len();
            params.push(rusqlite::types::Value::Text(format!("human:{u}@{m}")));
            let exact_idx = params.len();
            Some(format!("i.launched_by IN (?{legacy_idx}, ?{exact_idx})"))
        } else {
            let exact = format!("human:{u}");
            let prefix = format!("human:{u}@");
            let prefix_len = i64::try_from(prefix.chars().count()).unwrap_or(i64::MAX);
            params.push(rusqlite::types::Value::Text(exact));
            let exact_idx = params.len();
            params.push(rusqlite::types::Value::Integer(prefix_len));
            let len_idx = params.len();
            params.push(rusqlite::types::Value::Text(prefix));
            let prefix_idx = params.len();
            Some(format!(
                "(i.launched_by = ?{exact_idx} OR substr(i.launched_by, 1, ?{len_idx}) = ?{prefix_idx})"
            ))
        }
    } else if let Some(m) = machine {
        params.push(rusqlite::types::Value::Text(format!("human@{m}")));
        let m_idx = params.len();
        params.push(rusqlite::types::Value::Text(format!("human:@{m}")));
        let cm_idx = params.len();
        Some(format!("i.launched_by IN (?{m_idx}, ?{cm_idx})"))
    } else {
        None
    }
}

fn append_recent_runs_filter(
    sql: &mut String,
    params: &mut Vec<rusqlite::types::Value>,
    filter: &RecentRunsFilter<'_>,
) -> bool {
    if let Some(agents) = filter.agents {
        if agents.is_empty() {
            return false;
        }
        sql.push_str(" AND i.agent IN (");
        for (idx, agent) in agents.iter().enumerate() {
            if idx > 0 {
                sql.push_str(", ");
            }
            params.push(rusqlite::types::Value::Text(agent.clone()));
            sql.push('?');
            sql.push_str(&params.len().to_string());
        }
        sql.push(')');
    }
    if let Some(hidden) = filter.hidden {
        params.push(rusqlite::types::Value::Integer(i64::from(hidden)));
        sql.push_str(&format!(" AND i.hidden = ?{}", params.len()));
    }
    if let Some(starred) = filter.starred {
        params.push(rusqlite::types::Value::Integer(i64::from(starred)));
        sql.push_str(&format!(" AND i.starred = ?{}", params.len()));
    }
    if let Some(launcher) = filter.launcher {
        match launcher {
            LauncherSqlFilter::Human => {
                sql.push_str(
                    " AND (i.launched_by = 'human' \
                     OR substr(i.launched_by, 1, 6) = 'human:' \
                     OR substr(i.launched_by, 1, 6) = 'human@')",
                );
            }
            LauncherSqlFilter::HumanCaller(caller) => {
                if let Some(clause) = human_caller_sql_clause(caller, params) {
                    sql.push_str(" AND ");
                    sql.push_str(&clause);
                } else {
                    return false;
                }
            }
            LauncherSqlFilter::HumanCallers(callers) => {
                let mut clauses = Vec::new();
                for caller in callers {
                    if let Some(clause) = human_caller_sql_clause(*caller, params) {
                        clauses.push(clause);
                    }
                }
                if clauses.is_empty() {
                    return false;
                }
                sql.push_str(" AND (");
                sql.push_str(&clauses.join(" OR "));
                sql.push(')');
            }
        }
    }
    true
}

/// The sessions under one root.
///
/// Cheap to clone and safe to hold: it owns a path and no cached state, so two of them over the
/// same root are the same store and cannot disagree. That is not tidiness — the CLI, the app, and
/// every trigger's child open this independently, so anything cached here would be a second truth
/// one of the others has already invalidated.
#[derive(Debug, Clone)]
pub struct SessionStore {
    dir: PathBuf,
}

impl SessionStore {
    #[must_use]
    pub fn new(sessions_dir: impl Into<PathBuf>) -> Self {
        Self {
            dir: sessions_dir.into(),
        }
    }

    /// The root every agent's sessions live under.
    #[must_use]
    pub fn dir(&self) -> &Path {
        &self.dir
    }

    /// Where one agent's files are — the log, and whatever a runner leaves beside it.
    #[must_use]
    pub fn agent_dir(&self, agent: &str) -> PathBuf {
        self.dir.join(agent)
    }

    /// Move an idle agent's history and manifest together, rolling back ordinary I/O failures.
    pub(crate) fn rename_agent(
        &self,
        from: &str,
        to: &str,
        manifest_from: &Path,
        manifest_to: &Path,
    ) -> Result<()> {
        rename::agent(self, from, to, manifest_from, manifest_to)
    }

    /// Where the database lives.
    #[must_use]
    pub fn db_path(&self) -> PathBuf {
        self.dir.join(DB_FILE)
    }

    /// This thread's connection, opened on first use.
    fn conn(&self) -> Result<std::rc::Rc<rusqlite::Connection>> {
        db::conn(&self.db_path())
    }

    /// Read something out of the store, answering with `T::default()` when the database won't
    /// open.
    ///
    /// Every list a reader asks for comes through here, and none of them can do anything with the
    /// failure: the run listing, the chat rail and the sweep each render a page whether or not the
    /// database opened, and an `Err` they would only unwrap into this same empty answer. Writes
    /// deliberately do *not* take this path — losing a turn quietly is a different thing from
    /// showing an empty list — so those keep their `Result`.
    fn read<T: Default>(&self, f: impl FnOnce(&rusqlite::Connection) -> T) -> T {
        self.conn().ok().map(|conn| f(&conn)).unwrap_or_default()
    }

    /// Run `f`, then write whatever [`EventRecord`](adi_events::EventRecord) it returns into this
    /// database's own `event_outbox` table in the SAME transaction as whatever write `f` itself
    /// performed, and commit. Mirrors `adi_tasks::Tasks::with_doc` — see that crate's module docs
    /// for why a producer's own outbox, not cross-database atomicity, is what "same transaction"
    /// has to mean once every store here is WAL — and is this crate's answer to the gap flagged on
    /// the old `Agents::emit_event` (ADI-MONO-149).
    ///
    /// `f` makes its write by calling straight back into this store's own mutating methods that
    /// write with a plain `execute` and no transaction of their own (`record_outcome`,
    /// `note_idle`, `create_goal`, `delete`, …): they fetch the connection through
    /// [`conn`](Self::conn), which is cached per path per thread (see [`db::conn`]), so a method
    /// called from inside `f` reaches the exact connection this call already opened a transaction
    /// on, and its `execute` lands inside that transaction rather than starting a second one.
    ///
    /// **Not every mutating method is safe to call from inside `f`.** [`ask`](Self::ask),
    /// [`resolve_question`](Self::resolve_question), and [`close_goal`](Self::close_goal) open
    /// their own transaction internally (a read-then-conditionally-write has to be atomic on its
    /// own), so calling one of them — or calling this method again — from inside `f` tries to
    /// `BEGIN` twice and fails outright ("cannot start a transaction within a transaction").
    /// [`ask_with_outbox`](Self::ask_with_outbox),
    /// [`resolve_question_with_outbox`](Self::resolve_question_with_outbox), and
    /// [`close_goal_with_outbox`](Self::close_goal_with_outbox) are those three's own equivalent
    /// of this method, threading the event through their existing transaction instead of opening
    /// a second one — use those instead of wrapping them in this.
    ///
    /// An event with no sessions.db write behind it at all (an agent definition save is a TOML
    /// file; a run being told to stop is a fact about a process, not a row) still goes through
    /// this with `f` doing nothing but building the record: the call becomes one lone `INSERT`
    /// in its own tiny transaction, which is still strictly more durable than the direct publish
    /// to the shared log this replaced — the event is a committed local row before this returns,
    /// so a process that crashes right after can only delay it reaching the shared log, never lose
    /// it. The commit is synced as well, so losing power does not undo what `f` wrote. Nor
    /// does it cost the event, because the shared log has synced that by the time the relay deletes
    /// its row here.
    ///
    /// # Errors
    /// Whatever `f` returns, plus any transaction or store I/O failure.
    pub(crate) fn with_outbox<T>(
        &self,
        f: impl FnOnce() -> Result<(T, Option<adi_events::EventRecord>)>,
    ) -> Result<T> {
        let conn = self.conn()?;
        let tx = conn
            .unchecked_transaction()
            .map_err(|e| db::sql_err("begin a transaction in", e))?;
        let (result, record) = f()?;
        if let Some(record) = &record {
            adi_events::outbox::write(&tx, &record.name, &record.payload).map_err(|e| {
                Error::Session(format!(
                    "couldn't queue an event in the session database: {e}"
                ))
            })?;
        }
        tx.commit()
            .map_err(|e| db::sql_err("commit a transaction in", e))?;
        Ok(result)
    }

    /// Forward whatever is sitting in this store's local outbox table into the shared event log
    /// (see [`adi_events::outbox::relay`]). [`with_outbox`](Self::with_outbox) does not call this
    /// itself — unlike `adi_tasks::Tasks`, this store holds no [`Config`](adi_config::Config) of
    /// its own to find the shared log with, so [`Agents`](crate::Agents) (which has one) calls
    /// this right after every [`with_outbox`](Self::with_outbox), and the app's periodic sweep
    /// calls it on a schedule to catch up a backlog a crash left behind.
    ///
    /// # Errors
    /// [`Error::Session`] if either database can't be reached.
    pub(crate) fn relay_pending_events(&self, config: &adi_config::Config) -> Result<usize> {
        let conn = self.conn()?;
        let log = adi_events::Events::with_config(config.clone());
        // The relay deletes a row once it has appended the event to the log, which is another file.
        // Were the delete on disk before the event, a power cut would leave the event in neither.
        // A delete that is lost only brings the row back, and a row relayed twice is appended once.
        db::unsynced(&conn, || {
            adi_events::outbox::relay(&conn, &log, EVENT_SOURCE, 200)
        })?
        .map_err(|e| {
            Error::Session(format!(
                "couldn't relay events from the session database: {e}"
            ))
        })
    }

    /// Where a session's raw output goes.
    ///
    /// A real path rather than a sink, because a spawned child needs a file descriptor to redirect
    /// stdout and stderr into. Answered for any id, existing or not: this is the address a runner is
    /// about to create, not a claim that it is there.
    #[must_use]
    pub fn log_path(&self, agent: &str, id: &str) -> PathBuf {
        record::log_path(&self.agent_dir(agent), id)
    }

    /// Every existing raw log file for a session (`<id>.log`, archived `<id>.<ts>.log`, and any
    /// background job logs `<id>.job-*.log`), sorted by path.
    #[must_use]
    pub fn raw_logs(&self, agent: &str, id: &str) -> Vec<PathBuf> {
        let dir = self.agent_dir(agent);
        let prefix = format!("{id}.");
        let Ok(entries) = std::fs::read_dir(&dir) else {
            return Vec::new();
        };
        let mut logs: Vec<PathBuf> = entries
            .flatten()
            .filter_map(|entry| {
                let name = entry.file_name().into_string().ok()?;
                if name.starts_with(&prefix) && name.ends_with(".log") {
                    Some(entry.path())
                } else {
                    None
                }
            })
            .collect();
        logs.sort();
        logs
    }

    /// A borrowed [`Session`](crate::runner::Session) view of one session, for handing to a runner.
    ///
    /// Every question it answers is a fresh read — which is what a runner about to *write* needs,
    /// and why this is the default. For the read-only sweep a listing performs, see
    /// [`session_as_listed`](Self::session_as_listed).
    #[must_use]
    pub fn session(&self, agent: &str, id: &str) -> SessionRef<'_> {
        SessionRef::new(self, agent, id)
    }

    /// The same view, answering [`Session::state`](crate::runner::Session::state) from the record it
    /// was listed with instead of asking again.
    ///
    /// A listing reads every session's row and then asks its runner whether it is alive, which reads
    /// the runner's state slot — a column the row already carried. Re-querying it made the sweep two
    /// reads per session for one instant's answer, and a listing *is* one instant: the fresher value
    /// would only be a different snapshot of the same race.
    ///
    /// **For reads only.** A runner that goes on to write must take [`session`](Self::session), or
    /// it will decide what to write from a copy another process has already moved past.
    #[must_use]
    pub fn session_as_listed<'a>(&'a self, record: &SessionRecord) -> SessionRef<'a> {
        SessionRef::as_listed(self, &record.agent, &record.id, record.runner_state.clone())
    }

    /// The view to start an engine through, for a session that is marked as
    /// [`launching`](SessionRecord::launching). See [`LaunchSession`].
    #[must_use]
    pub(crate) fn session_for_launch(&self, agent: &str, id: &str) -> LaunchSession<'_> {
        LaunchSession::new(self, agent, id)
    }

    /// Open a session for `agent` and return its record.
    ///
    /// `cwd` is pinned here and re-used for every later turn — an engine's session store is keyed by
    /// the directory it ran in, so a session that moves is a session that cannot be resumed.
    ///
    /// No log is written: the log appearing is what says a turn has started
    /// ([`Session::has_started`](crate::runner::Session::has_started)), and creating an empty one
    /// here would make a session nothing had ever run in read as one whose turn had ended.
    ///
    /// Nothing is pruned either. Only the caller knows what is still alive, so
    /// [`prune_old`](Self::prune_old) is its own call rather than a side effect of this one.
    ///
    /// # Errors
    /// Returns directory-creation and database errors.
    pub fn create(
        &self,
        agent: &str,
        backend: Backend,
        cwd: impl Into<PathBuf>,
        message: &str,
    ) -> Result<SessionRecord> {
        self.create_as(agent, backend, None, cwd, message, "")
    }

    /// [`create`](Self::create), naming the runner that is going to drive it.
    ///
    /// The backend says which engine the agent is pointed at; the runner says who is actually
    /// driving, and the two are not the same question. A simulated run has the agent's own backend
    /// — that is the point of it — and a person in the model's seat, so nothing but this
    /// distinguishes it, and a later read that resolved it by backend would hand it the engine's
    /// runner and be told the run is dead.
    ///
    /// `None` records nothing and reads back as "whatever runs its backend", which is what every
    /// session opened before this existed was.
    ///
    /// `launched_by` is who asked for the run ([`crate::launcher`]); `""` records nothing, which is
    /// what a caller that cannot tell should say rather than guessing.
    ///
    /// # Errors
    /// Returns directory-creation and database errors.
    pub fn create_as(
        &self,
        agent: &str,
        backend: Backend,
        runner: Option<crate::runner::RunnerKind>,
        cwd: impl Into<PathBuf>,
        message: &str,
        launched_by: &str,
    ) -> Result<SessionRecord> {
        // The agent's directory is made here rather than at first spawn: a runner is handed
        // `log_path` and expects to be able to open it.
        std::fs::create_dir_all(self.agent_dir(agent))?;
        let session = SessionRecord {
            // These three come with whichever id is found free.
            id: String::new(),
            started_at: 0,
            last_activity: 0,
            agent: agent.to_string(),
            backend,
            runner,
            cwd: cwd.into(),
            message: message.to_string(),
            hidden: false,
            starred: false,
            title: None,
            agent_title: None,
            launched_by: launched_by.to_string(),
            // The four a launch sets, in the commit that holds this insert
            // (`Agents::file_launch`). What is opened by anything else has nothing racing to
            // finish it, runs its agent as defined, on the backend named above and on the server's
            // own values.
            overrides: None,
            chain: None,
            lease: None,
            launching: false,
            runner_state: None,
            outcome: None,
        };
        self.insert_under_free_id(session, record::new_id)
    }

    /// Write `session` down under the first id out of `mint` that no session has, whichever agent
    /// it belongs to.
    ///
    /// Every process numbers its sessions from zero, so two that open one in the same millisecond
    /// mint the same id. Under one agent the second launch would fail; under two, whatever knows
    /// a session by its id alone — [`agent_of`](Self::agent_of), an await on somebody's `run_id` —
    /// would take one for the other.
    ///
    /// # Errors
    /// Returns database errors, and [`Error::Session`] when every id minted is taken.
    fn insert_under_free_id(
        &self,
        mut session: SessionRecord,
        mut mint: impl FnMut() -> String,
    ) -> Result<SessionRecord> {
        /// More programs than ever launch in one millisecond, so all that this bounds is a mint
        /// that repeats itself.
        const TRIES: usize = 100;
        let conn = self.conn()?;
        for _ in 0..TRIES {
            session.id = mint();
            session.started_at = record::started_at(&session.id);
            session.last_activity = session.started_at;
            let filed = conn
                .execute(
                    "INSERT INTO sessions
                       (agent, id, backend, cwd, message, started_at, last_activity, hidden,
                        runner, launched_by)
                     SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, 0, ?8, ?9
                     WHERE NOT EXISTS (SELECT 1 FROM sessions WHERE id = ?2)",
                    rusqlite::params![
                        session.agent,
                        session.id,
                        session.backend.to_string(),
                        session.cwd.to_string_lossy(),
                        session.message,
                        session.started_at,
                        session.last_activity,
                        session.runner.as_ref().map(|k| k.as_str().to_string()),
                        session.launched_by,
                    ],
                )
                .map_err(|e| db::sql_err("open a session in", e))?;
            if filed > 0 {
                return Ok(session);
            }
        }
        Err(Error::Session(format!(
            "couldn't open a session: {} is taken, and so is every other id tried",
            session.id
        )))
    }

    /// One session's record, or `None` when there is nothing filed under that id.
    #[must_use]
    pub fn get(&self, agent: &str, id: &str) -> Option<SessionRecord> {
        let conn = self.conn().ok()?;
        conn.query_row(
            &format!("SELECT {RECORD_COLUMNS} FROM sessions WHERE agent = ?1 AND id = ?2"),
            [agent, id],
            record::from_row,
        )
        .ok()
    }

    /// Whether there is anything filed under that id, for a caller that would act on there being
    /// nothing: [`get`](Self::get) says the same of a store it could not read.
    ///
    /// # Errors
    /// Returns database errors.
    pub(crate) fn exists(&self, agent: &str, id: &str) -> Result<bool> {
        self.conn()?
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM sessions WHERE agent = ?1 AND id = ?2)",
                [agent, id],
                |row| row.get(0),
            )
            .map_err(|e| db::sql_err("look for a session in", e))
    }

    /// Look up the owning agent of a session by `id` alone (e.g. for `/chats/<runId>` routes).
    /// When multiple agents share an id, prefers the most recently started session.
    #[must_use]
    pub fn agent_of(&self, id: &str) -> Option<String> {
        let conn = self.conn().ok()?;
        conn.query_row(
            "SELECT agent FROM sessions WHERE id = ?1 ORDER BY started_at DESC, agent ASC LIMIT 1",
            [id],
            |row| row.get(0),
        )
        .ok()
    }

    /// Every session of `agent`, newest first.
    ///
    /// By start, not by activity: the rail's own ordering is a view's business, and a listing that
    /// reshuffled itself as answers landed would be a different thing to page through. The id is the
    /// tiebreak that keeps a same-millisecond pair stable, and the pair is an index, so this is a
    /// range scan rather than a sort.
    #[must_use]
    pub fn list(&self, agent: &str) -> Vec<SessionRecord> {
        let Ok(conn) = self.conn() else {
            return Vec::new();
        };
        let Ok(mut stmt) = conn.prepare_cached(&format!(
            "SELECT {RECORD_COLUMNS} FROM sessions
             WHERE agent = ?1 ORDER BY started_at DESC, id DESC"
        )) else {
            return Vec::new();
        };
        stmt.query_map([agent], record::from_row)
            .map(|rows| rows.flatten().collect())
            .unwrap_or_default()
    }

    /// [`Self::list`] for the run listing, which is asked for every agent on every poll: the same
    /// sessions in the same order, but with `chain` and `lease` left `None` whatever the session
    /// holds. The listing shows neither, and chains are most of the JSON a whole record carries.
    ///
    /// Not for a caller that goes on to act on a session: [`Self::get`] has the whole record.
    pub(crate) fn list_for_runs(&self, agent: &str) -> Vec<SessionRecord> {
        self.read(|conn| {
            conn.prepare_cached(RUNS_LISTING)
                .and_then(|mut stmt| {
                    stmt.query_map([agent], record::from_row)
                        .map(|rows| rows.flatten().collect())
                })
                .unwrap_or_default()
        })
    }

    /// Every session whose `launched_by` equals `launched_by`, oldest first.
    ///
    /// Used by the execution trace builder to discover child runs spawned by an agent even when
    /// they predate explicit `agent.started` turn events.
    #[must_use]
    pub fn list_launched_by(&self, launched_by: &str) -> Vec<SessionRecord> {
        let Ok(conn) = self.conn() else {
            return Vec::new();
        };
        let Ok(mut stmt) = conn.prepare_cached(&format!(
            "SELECT {RECORD_COLUMNS} FROM sessions
             WHERE launched_by = ?1 ORDER BY started_at ASC, id ASC"
        )) else {
            return Vec::new();
        };
        stmt.query_map([launched_by], record::from_row)
            .map(|rows| rows.flatten().collect())
            .unwrap_or_default()
    }

    /// Who launched what since `since` (a `started_at`, unix milliseconds): `(agent, launched_by,
    /// started_at)` for every session in that window that records a launcher at all.
    ///
    /// Three columns rather than whole records. [`Self::list`] decodes each record's state,
    /// outcome, chain, overrides and lease from JSON on the way out, and the one caller of this —
    /// [`crate::Agents::spawn_refusals_among`], behind every agents listing the panel draws —
    /// reads none of them: it used to pay for that decoding on every session of every agent.
    #[must_use]
    pub fn launches_since(&self, since: u64) -> Vec<(String, String, u64)> {
        let Ok(conn) = self.conn() else {
            return Vec::new();
        };
        let Ok(mut stmt) = conn.prepare_cached(
            "SELECT agent, launched_by, started_at FROM sessions
             WHERE started_at >= ?1 AND launched_by <> ''",
        ) else {
            return Vec::new();
        };
        stmt.query_map([since], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))
            .map(|rows| rows.flatten().collect())
            .unwrap_or_default()
    }

    /// Every agent that has a session filed here.
    ///
    /// What bounds the machine is the sessions that exist, not the manifests that explain them, so
    /// this deliberately includes agents whose definition has since been deleted.
    #[must_use]
    pub fn agents(&self) -> Vec<String> {
        let Ok(conn) = self.conn() else {
            return Vec::new();
        };
        let Ok(mut stmt) = conn.prepare_cached("SELECT DISTINCT agent FROM sessions") else {
            return Vec::new();
        };
        stmt.query_map([], |row| row.get::<_, String>(0))
            .map(|rows| rows.flatten().collect())
            .unwrap_or_default()
    }

    /// Sessions that could possibly be alive right now, loaded in a single query with their
    /// `runner_state` already populated.
    ///
    /// Detached runs whose reaper already cleared `pid` (and that are no longer `launching`) are
    /// skipped in SQL, avoiding per-agent `list` loops and per-session `runner_state` lookups.
    #[must_use]
    pub fn list_potentially_live(&self) -> Vec<SessionRecord> {
        let Ok(conn) = self.conn() else {
            return Vec::new();
        };
        let Ok(mut stmt) = conn.prepare_cached(&format!(
            "SELECT {RECORD_COLUMNS} FROM sessions
             WHERE launching = 1
                OR backend LIKE 'pty%'
                OR (runner IS NOT NULL AND runner != 'detached')
                OR json_extract(runner_state, '$.pid') IS NOT NULL"
        )) else {
            return Vec::new();
        };
        stmt.query_map([], record::from_row)
            .map(|rows| rows.flatten().collect())
            .unwrap_or_default()
    }

    /// Headless sessions whose [`SessionRecord::outcome`] has not been written yet, loaded with
    /// the run-listing projection (skipping `chain`, `lease`, and `tool_help`) via the partial
    /// `sessions_unfinished` index.
    ///
    /// Used by the background run-reconciliation sweep so stopped runs still get their outcome
    /// recorded, `adi.agents.run.finished` / `adi.agents.run.idle` published, and queued messages
    /// advanced — even after `pid` has already been cleared from `runner_state` and regardless of
    /// whether any UI tab is polling or which sidebar filter it uses.
    #[must_use]
    pub fn list_unfinished_for_runs(&self) -> Vec<SessionRecord> {
        self.read(|conn| {
            let Ok(mut stmt) = conn.prepare_cached(&format!(
                "SELECT {RECORD_COLUMNS_LIGHT} FROM sessions
                 WHERE outcome IS NULL
                   AND backend NOT LIKE 'pty%'",
                RECORD_COLUMNS_LIGHT = "agent, id, backend, cwd, message, started_at, last_activity, \
                                        hidden, runner_state, outcome, runner, starred, launched_by, \
                                        overrides, title, NULL, 0, NULL, launching, agent_title"
            )) else {
                return Vec::new();
            };
            stmt.query_map([], record::from_row)
                .map(|rows| rows.flatten().collect())
                .unwrap_or_default()
        })
    }

    /// Fetch specific `(agent, id)` sessions with the run-listing projection (skipping `chain`,
    /// `lease`, and `tool_help`). Used to hydrate a small set of pending-question / awaiting
    /// sessions without scanning whole agent histories.
    #[must_use]
    pub fn list_for_runs_by_keys(&self, keys: &[(String, String)]) -> Vec<SessionRecord> {
        if keys.is_empty() {
            return Vec::new();
        }
        self.read(|conn| {
            let Ok(mut stmt) = conn.prepare_cached(&format!(
                "SELECT {RECORD_COLUMNS_LIGHT} FROM sessions WHERE agent = ?1 AND id = ?2",
                RECORD_COLUMNS_LIGHT = "agent, id, backend, cwd, message, started_at, last_activity, \
                                        hidden, runner_state, outcome, runner, starred, launched_by, \
                                        overrides, title, NULL, 0, NULL, launching, agent_title"
            )) else {
                return Vec::new();
            };
            let mut out = Vec::with_capacity(keys.len());
            for (agent, id) in keys {
                if let Ok(record) = stmt.query_row(rusqlite::params![agent, id], record::from_row) {
                    out.push(record);
                }
            }
            out
        })
    }

    /// Fetch starred sessions across `agents` (or all agents if `None`) using the partial
    /// `sessions_starred` index, ordered by `(last_activity DESC, id DESC)`.
    #[must_use]
    pub fn list_starred_for_runs(&self, agents: Option<&[String]>) -> Vec<SessionRecord> {
        let filter = RecentRunsFilter {
            agents,
            ..Default::default()
        };
        let mut sql = format!(
            "{RECENT_RUNS_SELECT} \
             FROM sessions AS i INDEXED BY sessions_starred \
             JOIN sessions AS s ON s.rowid = i.rowid \
             WHERE i.starred = 1"
        );
        let mut params: Vec<rusqlite::types::Value> = Vec::new();
        if !append_recent_runs_filter(&mut sql, &mut params, &filter) {
            return Vec::new();
        }
        sql.push_str(" ORDER BY i.last_activity DESC, i.id DESC");
        self.read(|conn| {
            conn.prepare(&sql)
                .and_then(|mut stmt| {
                    stmt.query_map(rusqlite::params_from_iter(params.iter()), record::from_row)
                        .map(|rows| rows.flatten().collect())
                })
                .unwrap_or_default()
        })
    }

    /// Fetch recent sessions (`last_activity >= cutoff_ms`) ordered by `(last_activity DESC, id DESC)`
    /// using the covering `sessions_recent_activity` index.
    #[must_use]
    pub fn list_recent_for_runs(
        &self,
        cutoff_ms: u64,
        filter: &RecentRunsFilter<'_>,
        limit: Option<usize>,
    ) -> Vec<SessionRecord> {
        let mut sql = format!(
            "{RECENT_RUNS_SELECT} \
             FROM sessions AS i INDEXED BY sessions_recent_activity \
             JOIN sessions AS s ON s.rowid = i.rowid \
             WHERE i.last_activity >= ?1"
        );
        let mut params = vec![rusqlite::types::Value::Integer(
            i64::try_from(cutoff_ms).unwrap_or(i64::MAX),
        )];
        if !append_recent_runs_filter(&mut sql, &mut params, filter) {
            return Vec::new();
        }
        sql.push_str(" ORDER BY i.last_activity DESC, i.id DESC");
        if let Some(max) = limit {
            if max == 0 {
                return Vec::new();
            }
            params.push(rusqlite::types::Value::Integer(
                i64::try_from(max).unwrap_or(i64::MAX),
            ));
            sql.push_str(&format!(" LIMIT ?{}", params.len()));
        }
        self.read(|conn| {
            conn.prepare(&sql)
                .and_then(|mut stmt| {
                    stmt.query_map(rusqlite::params_from_iter(params.iter()), record::from_row)
                        .map(|rows| rows.flatten().collect())
                })
                .unwrap_or_default()
        })
    }

    /// Fetch a keyset-paginated slice of older sessions strictly before `(before_last_activity,
    /// before_id)` (or `last_activity < before_last_activity` when `before_id` is empty/`None`),
    /// ordered by `(last_activity DESC, id DESC)` using `sessions_recent_activity` with SQL `LIMIT`.
    #[must_use]
    pub fn list_older_for_runs(
        &self,
        before_last_activity: u64,
        before_id: Option<&str>,
        filter: &RecentRunsFilter<'_>,
        limit: usize,
    ) -> Vec<SessionRecord> {
        if limit == 0 {
            return Vec::new();
        }
        let before_ts = i64::try_from(before_last_activity).unwrap_or(i64::MAX);
        let mut sql = format!(
            "{RECENT_RUNS_SELECT} \
             FROM sessions AS i INDEXED BY sessions_recent_activity \
             JOIN sessions AS s ON s.rowid = i.rowid \
             WHERE "
        );
        let mut params: Vec<rusqlite::types::Value> = Vec::new();
        if let Some(id) = before_id.filter(|s| !s.is_empty()) {
            params.push(rusqlite::types::Value::Integer(before_ts));
            params.push(rusqlite::types::Value::Text(id.to_string()));
            sql.push_str("(i.last_activity, i.id) < (?1, ?2)");
        } else {
            params.push(rusqlite::types::Value::Integer(before_ts));
            sql.push_str("i.last_activity < ?1");
        }
        if !append_recent_runs_filter(&mut sql, &mut params, filter) {
            return Vec::new();
        }
        params.push(rusqlite::types::Value::Integer(
            i64::try_from(limit).unwrap_or(i64::MAX),
        ));
        sql.push_str(&format!(
            " ORDER BY i.last_activity DESC, i.id DESC LIMIT ?{}",
            params.len()
        ));
        self.read(|conn| {
            conn.prepare(&sql)
                .and_then(|mut stmt| {
                    stmt.query_map(rusqlite::params_from_iter(params.iter()), record::from_row)
                        .map(|rows| rows.flatten().collect())
                })
                .unwrap_or_default()
        })
    }

    /// Hide (or unhide) a session: a flag on its row, so the choice outlives the tab that made it.
    /// Nothing else changes — it keeps running, keeps its log, and is still listed by everything
    /// that asks for the full history.
    ///
    /// Returns whether there was a session there to flag; an unknown id is `false`, so a stale click
    /// is idempotent rather than an error. Hiding is deliberately *not* activity — a session brought
    /// back must not have jumped to the top of the rail in the meantime.
    ///
    /// # Errors
    /// Returns database errors.
    pub fn set_hidden(&self, agent: &str, id: &str, hidden: bool) -> Result<bool> {
        let changed = self
            .conn()?
            .execute(
                "UPDATE sessions SET hidden = ?3 WHERE agent = ?1 AND id = ?2",
                rusqlite::params![agent, id, i64::from(hidden)],
            )
            .map_err(|e| db::sql_err("hide a session in", e))?;
        Ok(changed > 0)
    }

    /// Star (or unstar) a session: the reader's mark that this conversation is one to keep.
    ///
    /// Returns whether there was a session there to flag, so a stale click is idempotent rather than
    /// an error — the same contract as [`set_hidden`](Self::set_hidden), and starring is likewise
    /// **not** activity: a mark is not the conversation speaking, and a rail sorted by
    /// `last_activity` must not shuffle because one was made.
    ///
    /// It differs from hiding in the one way that matters here: [`prune_old`](Self::prune_old) skips
    /// a starred session, so this is the only flag on the record that changes what survives rather
    /// than only what a view draws.
    ///
    /// # Errors
    /// Returns database errors.
    pub fn set_starred(&self, agent: &str, id: &str, starred: bool) -> Result<bool> {
        let changed = self
            .conn()?
            .execute(
                "UPDATE sessions SET starred = ?3 WHERE agent = ?1 AND id = ?2",
                rusqlite::params![agent, id, i64::from(starred)],
            )
            .map_err(|e| db::sql_err("star a session in", e))?;
        Ok(changed > 0)
    }

    /// Give a session a name of its own, or (`title: None`) clear it back to the title `message`
    /// derives. Returns whether there was a session there to rename; renaming one that is already
    /// gone is not an error, the same contract as [`set_hidden`](Self::set_hidden).
    ///
    /// A blank string is treated the same as `None` — typing nothing and confirming a rename reads
    /// as "never mind", not as naming the chat the empty string.
    ///
    /// # Errors
    /// Returns database errors.
    pub fn set_title(&self, agent: &str, id: &str, title: Option<&str>) -> Result<bool> {
        let title = title.map(str::trim).filter(|t| !t.is_empty());
        let changed = self
            .conn()?
            .execute(
                "UPDATE sessions SET title = ?3 WHERE agent = ?1 AND id = ?2",
                rusqlite::params![agent, id, title],
            )
            .map_err(|e| db::sql_err("rename a session in", e))?;
        Ok(changed > 0)
    }

    /// Set (or with `None`/blank, clear) the agent's own name for a session without touching any
    /// user-set [`SessionRecord::title`].
    ///
    /// Returns whether there was a session there to update; targeting a missing session is `false`,
    /// matching [`set_title`](Self::set_title).
    ///
    /// # Errors
    /// Returns database errors.
    pub fn set_agent_title(&self, agent: &str, id: &str, title: Option<&str>) -> Result<bool> {
        let title = title.map(str::trim).filter(|t| !t.is_empty());
        let changed = self
            .conn()?
            .execute(
                "UPDATE sessions SET agent_title = ?3 WHERE agent = ?1 AND id = ?2",
                rusqlite::params![agent, id, title],
            )
            .map_err(|e| db::sql_err("set an agent title in", e))?;
        Ok(changed > 0)
    }

    /// Record what this session replaces in its agent's definition, so every later turn of it runs
    /// the way its first one did (see [`SessionRecord::overrides`]).
    ///
    /// Written once, right after the session is opened, and never revised: an override is part of
    /// what the conversation *is*, and one that could be edited mid-thread would leave a transcript
    /// whose earlier answers came from settings nothing records any more.
    ///
    /// # Errors
    /// Returns serialization and database errors.
    pub fn set_overrides(
        &self,
        agent: &str,
        id: &str,
        overrides: &crate::RunOverrides,
    ) -> Result<bool> {
        let json = serde_json::to_string(overrides).map_err(|e| Error::Arguments(e.to_string()))?;
        let changed = self
            .conn()?
            .execute(
                "UPDATE sessions SET overrides = ?3 WHERE agent = ?1 AND id = ?2",
                rusqlite::params![agent, id, json],
            )
            .map_err(|e| db::sql_err("record a session's overrides in", e))?;
        Ok(changed > 0)
    }

    /// Record whose lease a session's turns look for, and which names
    /// ([`SessionRecord::lease`]).
    ///
    /// Written once, right after the session is opened — the same contract
    /// [`set_overrides`](Self::set_overrides) keeps, and for the same reason: which user's
    /// values a conversation looks for is decided at launch, from the mesh identity that opened
    /// it, and a later edit would let today's server policy or identity reach back into a
    /// transcript already running under yesterday's.
    ///
    /// # Errors
    /// Returns serialization and database errors.
    pub fn set_lease(&self, agent: &str, id: &str, lease: &crate::LeaseRef) -> Result<bool> {
        let json = serde_json::to_string(lease).map_err(|e| Error::Arguments(e.to_string()))?;
        let changed = self
            .conn()?
            .execute(
                "UPDATE sessions SET lease = ?3 WHERE agent = ?1 AND id = ?2",
                rusqlite::params![agent, id, json],
            )
            .map_err(|e| db::sql_err("record a session's lease in", e))?;
        Ok(changed > 0)
    }

    /// Record that this run's lease-wait state (ADI-MONO-181 P2.8's
    /// `adi.agents.run.waiting_on_unlock`) has been announced as of `turn`. Returns whether this
    /// call is the one that changed it — the same turn-gated shape [`note_idle`] uses, and for the
    /// same reason: a session parked on the same turn for an hour must announce it once, not every
    /// poll, while a session that resumes and parks again on a later turn is worth a fresh event.
    /// A separate column from `idle_notified_turn` on purpose: both events can be published for the
    /// same row on the same poll, and sharing one gate would let whichever ran first silently
    /// suppress the other.
    ///
    /// # Errors
    /// Returns database errors.
    pub fn note_lease_wait(&self, agent: &str, id: &str, turn: usize) -> Result<bool> {
        let turn = i64::try_from(turn).unwrap_or(i64::MAX);
        let changed = self
            .conn()?
            .execute(
                "UPDATE sessions SET lease_wait_notified_turn = ?3
                 WHERE agent = ?1 AND id = ?2
                   AND (lease_wait_notified_turn IS NULL OR lease_wait_notified_turn != ?3)",
                rusqlite::params![agent, id, turn],
            )
            .map_err(|e| db::sql_err("record a session's lease-wait notice in", e))?;
        Ok(changed > 0)
    }

    /// This session's `ADI_LEASE` capability
    /// (ADI-MONO-182 P3.1) — minted the first time this is called for a leased session, and the
    /// same plaintext handed back on every call after, including one in a fresh process after an
    /// `adi-app` restart: it is read straight off the row, never regenerated, which is what keeps
    /// [`crate::runner::detached::hash_child_environment`]'s fingerprint — and so a Codex thread —
    /// stable across every turn of the conversation. `None` for a session with no lease at all;
    /// there is nothing here for a capability to vouch for.
    ///
    /// A revoke (`void_lease_cap_for_user`) clears both `lease_cap` and `lease_cap_secret`
    /// together, so the next call here, on the next live turn, mints a genuinely fresh pair —
    /// different bytes, a different hash — which is what gives Codex a new environment to decide
    /// is a new thread (§15 Q5).
    ///
    /// First-writer-wins against a concurrent mint, the same contract [`pin_chain`](Self::pin_chain)
    /// keeps: the `UPDATE` only lands while `lease_cap_secret` is still NULL, and a caller that loses
    /// that race reads back whichever mint actually won rather than overwriting it.
    ///
    /// # Errors
    /// Returns database errors.
    pub fn lease_capability(&self, agent: &str, id: &str) -> Result<Option<String>> {
        let conn = self.conn()?;
        let Some((has_lease, secret)) = Self::lease_capability_row(&conn, agent, id)? else {
            return Ok(None);
        };
        if !has_lease {
            return Ok(None);
        }
        if let Some(secret) = secret {
            return Ok(Some(secret));
        }
        let minted = lease::new_capability();
        let hash = lease::capability_hash(&minted);
        let changed = conn
            .execute(
                "UPDATE sessions SET lease_cap = ?3, lease_cap_secret = ?4
                 WHERE agent = ?1 AND id = ?2 AND lease_cap_secret IS NULL",
                rusqlite::params![agent, id, hash, minted],
            )
            .map_err(|e| db::sql_err("mint a session's lease capability in", e))?;
        if changed > 0 {
            return Ok(Some(minted));
        }
        // Lost the race to another mint: read back what it wrote.
        Ok(Self::lease_capability_row(&conn, agent, id)?.and_then(|(_, secret)| secret))
    }

    /// `(has a lease at all, the plaintext capability if one has been minted)` for one row —
    /// the read [`lease_capability`](Self::lease_capability) does twice, once before minting and
    /// once after losing the race to mint.
    fn lease_capability_row(
        conn: &rusqlite::Connection,
        agent: &str,
        id: &str,
    ) -> Result<Option<(bool, Option<String>)>> {
        conn.query_row(
            "SELECT lease, lease_cap_secret FROM sessions WHERE agent = ?1 AND id = ?2",
            [agent, id],
            |row| {
                let lease: Option<String> = row.get(0)?;
                let secret: Option<String> = row.get(1)?;
                Ok((lease.is_some(), secret))
            },
        )
        .map(Some)
        .or_else(|e| {
            if matches!(e, rusqlite::Error::QueryReturnedNoRows) {
                Ok(None)
            } else {
                Err(e)
            }
        })
        .map_err(|e| db::sql_err("read a session's lease capability in", e))
    }

    /// The session a presented `ADI_LEASE` capability names, by its hash alone
    /// (ADI-MONO-182 P3.2: "hashes the capability and looks up the
    /// session it names"). `None` for a hash no row currently carries — an unknown capability, or
    /// one a revoke has since voided, since `void_lease_cap_for_user` clears exactly this column.
    #[must_use]
    pub fn find_by_lease_cap(&self, hash: &str) -> Option<(String, String)> {
        let conn = self.conn().ok()?;
        conn.query_row(
            "SELECT agent, id FROM sessions WHERE lease_cap = ?1",
            [hash],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .ok()
    }

    /// Every session whose lease belongs to `user` — a revoke's own query
    /// (ADI-MONO-181 P2.6), across every agent in one walk.
    /// The same shape as [`agents`](Self::agents): it includes sessions of an agent whose
    /// definition has since been deleted, and children are in it by construction, since each
    /// child is its own session with `lease.user = <u>` (§11) — there is no tree to walk.
    #[must_use]
    pub fn with_lease_user(&self, user: &str) -> Vec<(String, String)> {
        let Ok(conn) = self.conn() else {
            return Vec::new();
        };
        let Ok(mut stmt) = conn.prepare_cached(
            "SELECT agent, id FROM sessions WHERE json_extract(lease, '$.user') = ?1",
        ) else {
            return Vec::new();
        };
        stmt.query_map([user], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
        })
        .map(|rows| rows.flatten().collect())
        .unwrap_or_default()
    }

    /// Void every `lease_cap` belonging to `user`'s sessions (§10.1 step 2) — so a launch already
    /// forwarded on the old capability, landing in the next few milliseconds, is refused rather
    /// than spawned from a revoked lease. Clears `lease_cap_secret` in the same statement
    /// (ADI-MONO-182 P3.1): the two columns are always NULL together or minted together, and
    /// leaving the plaintext behind would let [`lease_capability`](Self::lease_capability) hand
    /// the *old* bytes back out on the very next call, defeating the point of voiding anything.
    ///
    /// # Errors
    /// Returns database errors.
    pub fn void_lease_cap_for_user(&self, user: &str) -> Result<usize> {
        self.conn()?
            .execute(
                "UPDATE sessions SET lease_cap = NULL, lease_cap_secret = NULL
                 WHERE json_extract(lease, '$.user') = ?1",
                rusqlite::params![user],
            )
            .map_err(|e| db::sql_err("void a user's lease capabilities in", e))
    }

    /// Fasten a resolved backend chain to a session — **once**, on its first turn.
    ///
    /// Returns whether this call was the one that pinned it, on the same first-writer-wins contract
    /// as [`record_outcome`](Self::record_outcome) and for a stronger reason. The pin is the whole
    /// mechanism that stops an agent, or a backend it names, edited mid-conversation from changing
    /// what a live chat is talking to; a second write would be precisely the re-resolution it exists
    /// to prevent. So the guard is in the statement rather than in a read beforehand, and a caller
    /// that loses the race is told so instead of quietly replacing the winner's chain.
    ///
    /// The position is untouched: a session that has never switched sits on row 1 of the list it was
    /// given, which is where a new conversation starts.
    ///
    /// # Errors
    /// Returns serialization and database errors.
    pub fn pin_chain(
        &self,
        agent: &str,
        id: &str,
        chain: &crate::llm::PinnedChain,
    ) -> Result<bool> {
        let json = serde_json::to_string(chain).map_err(|e| Error::Arguments(e.to_string()))?;
        let changed = self
            .conn()?
            .execute(
                "UPDATE sessions SET chain = ?3
                 WHERE agent = ?1 AND id = ?2 AND chain IS NULL",
                rusqlite::params![agent, id, json],
            )
            .map_err(|e| db::sql_err("pin a session's backend chain in", e))?;
        Ok(changed > 0)
    }

    /// Move a session onto another row of the chain it was pinned to.
    ///
    /// Only the position moves. The list is never rewritten, so what a conversation can still fall
    /// through to remains what it was handed on its first turn — including the rows it has already
    /// passed, which requirement 5 lets it re-pick when the row it is on runs out too.
    ///
    /// Refused, with `false`, unless the session actually has a pin: a position pointing into a chain
    /// that is not there would read back as row 0 of nothing.
    ///
    /// # Errors
    /// Returns database errors.
    pub fn move_chain_to(&self, agent: &str, id: &str, at: usize) -> Result<bool> {
        let changed = self
            .conn()?
            .execute(
                "UPDATE sessions SET chain_at = ?3
                 WHERE agent = ?1 AND id = ?2 AND chain IS NOT NULL",
                rusqlite::params![agent, id, i64::try_from(at).unwrap_or(i64::MAX)],
            )
            .map_err(|e| db::sql_err("move a session along its backend chain in", e))?;
        Ok(changed > 0)
    }

    /// Re-point a session at another runtime, because the chain row answering it has changed.
    ///
    /// The record's backend is what [`runner_of`](crate::runner::runner_of) reads, so a failover
    /// that moved to a row on a different engine and left this alone would start the *old* engine
    /// on the new row's settings — a run configured two ways, which is the thing the whole chain
    /// design exists to avoid.
    ///
    /// This is the one write that revises a session's backend, and it is safe only between turns:
    /// the committed transcript is engine-agnostic and lives in this database, but the live log is
    /// the current engine's own format, so a caller must settle the last turn before calling this
    /// and let the new engine start the log afresh. Nothing else may use it — an agent re-pointed at
    /// another backend must still leave its existing runs readable, which is why the record carries
    /// a backend of its own in the first place.
    ///
    /// # Errors
    /// Returns database errors.
    pub fn set_backend(&self, agent: &str, id: &str, backend: &crate::Backend) -> Result<bool> {
        let changed = self
            .conn()?
            .execute(
                "UPDATE sessions SET backend = ?3 WHERE agent = ?1 AND id = ?2",
                rusqlite::params![agent, id, backend.to_string()],
            )
            .map_err(|e| db::sql_err("re-point a session's backend in", e))?;
        Ok(changed > 0)
    }

    /// Write down how a run ended, **once**. Returns whether this call was the one that recorded it.
    ///
    /// The `outcome IS NULL` in the statement is the whole design. A run's ending is noticed by
    /// whoever happens to look first — the app's poll, a CLI listing, a trigger's child — and each
    /// of them is a separate process racing the others. Gating on the write rather than on a read
    /// beforehand makes the first one the winner and every later one a no-op, atomically, so the
    /// caller can hang "and announce it" off a `true` and know the announcement happens exactly
    /// once. A read-then-write would announce it once per watcher.
    ///
    /// # Errors
    /// Returns database errors.
    pub fn record_outcome(&self, agent: &str, id: &str, outcome: &RunOutcome) -> Result<bool> {
        let json = serde_json::to_string(outcome).unwrap_or_else(|_| "{}".into());
        let changed = self
            .conn()?
            .execute(
                "UPDATE sessions SET outcome = ?3
                 WHERE agent = ?1 AND id = ?2 AND outcome IS NULL",
                rusqlite::params![agent, id, json],
            )
            .map_err(|e| db::sql_err("record a run's outcome in", e))?;
        Ok(changed > 0)
    }

    /// Record that this run's idle state (ADI-MONO-129's `adi.agents.run.idle`) has been announced
    /// as of `turn`, the number of turns recorded when it was noticed. Returns whether this call is
    /// the one that changed it.
    ///
    /// Gated on `turn` rather than on a plain "already told" flag, which is what
    /// [`record_outcome`](Self::record_outcome) can get away with and this cannot: a run that
    /// wakes, works, and ends its next turn still
    /// waiting is idle *again*, and worth a fresh event, not silence because some earlier turn's
    /// idle was already announced. Keyed on the same race `record_outcome` settles — the app's poll
    /// and a CLI listing can both be looking at the same idle run at once.
    ///
    /// # Errors
    /// Returns database errors.
    pub fn note_idle(&self, agent: &str, id: &str, turn: usize) -> Result<bool> {
        let turn = i64::try_from(turn).unwrap_or(i64::MAX);
        let changed = self
            .conn()?
            .execute(
                "UPDATE sessions SET idle_notified_turn = ?3
                 WHERE agent = ?1 AND id = ?2
                   AND (idle_notified_turn IS NULL OR idle_notified_turn != ?3)",
                rusqlite::params![agent, id, turn],
            )
            .map_err(|e| db::sql_err("record a run's idle notice in", e))?;
        Ok(changed > 0)
    }

    /// The tool section this conversation was opened with, if one was ever frozen for it.
    #[must_use]
    pub fn tool_help(&self, agent: &str, id: &str) -> Option<String> {
        self.conn()
            .ok()?
            .query_row(
                "SELECT tool_help FROM sessions WHERE agent = ?1 AND id = ?2",
                [agent, id],
                |row| row.get::<_, Option<String>>(0),
            )
            .ok()
            .flatten()
    }

    /// Keep the tool section this conversation opened with, so every later turn re-uses it rather
    /// than rendering a new one. Written once — a second call is a no-op, on the same `IS NULL`
    /// gate and for the same reason as [`record_outcome`](Self::record_outcome): whichever turn
    /// gets there first decides what this conversation's prompt says.
    ///
    /// # Errors
    /// Returns database errors.
    pub fn freeze_tool_help(&self, agent: &str, id: &str, block: &str) -> Result<()> {
        self.conn()?
            .execute(
                "UPDATE sessions SET tool_help = ?3
                 WHERE agent = ?1 AND id = ?2 AND tool_help IS NULL",
                rusqlite::params![agent, id, block],
            )
            .map_err(|e| db::sql_err("freeze the tool section of", e))?;
        Ok(())
    }

    /// The extra system-prompt instructions this conversation opened with, if a fleet node ever
    /// froze any for it. See [`freeze_owner_instructions`](Self::freeze_owner_instructions).
    #[must_use]
    pub fn owner_instructions(&self, agent: &str, id: &str) -> Option<String> {
        self.conn()
            .ok()?
            .query_row(
                "SELECT owner_instructions FROM sessions WHERE agent = ?1 AND id = ?2",
                [agent, id],
                |row| row.get::<_, Option<String>>(0),
            )
            .ok()
            .flatten()
    }

    /// Record the fleet node's extra system-prompt instructions this conversation was opened
    /// under, so every later turn re-uses them rather than asking `fleet.toml` again. Written
    /// once — a second call is a no-op, on the same `IS NULL` gate as
    /// [`freeze_tool_help`](Self::freeze_tool_help) — because in practice there is only ever one
    /// caller, right after the session is opened.
    ///
    /// # Errors
    /// Returns database errors.
    pub fn freeze_owner_instructions(
        &self,
        agent: &str,
        id: &str,
        instructions: &str,
    ) -> Result<()> {
        self.conn()?
            .execute(
                "UPDATE sessions SET owner_instructions = ?3
                 WHERE agent = ?1 AND id = ?2 AND owner_instructions IS NULL",
                rusqlite::params![agent, id, instructions],
            )
            .map_err(|e| db::sql_err("freeze the owner instructions of", e))?;
        Ok(())
    }

    /// Mark a session as launching: an engine is about to be started for it, and nothing has
    /// reached far enough into a runner's `send` to write anything into its
    /// [`runner_state`](SessionRecord::runner_state) (ADI-MONO-218). Until the mark is taken away,
    /// or its launch has been silent for too long ([`renew_launching`](Self::renew_launching)), a
    /// listing reads this session as running even though its runner would otherwise say it is not
    /// — which is the whole point: a child that has not been spawned yet, or a pid not yet
    /// written, must not be mistaken for a run that already finished.
    ///
    /// Called in the commit that files a launch, and in the one that records the question of every
    /// later turn ([`begin_turn`](Self::begin_turn)). A session opened directly through
    /// [`create`](Self::create)/[`create_as`](Self::create_as) by anything else is never marked,
    /// and reads exactly as it always has.
    ///
    /// # Errors
    /// Returns database errors.
    pub(crate) fn mark_launching(&self, agent: &str, id: &str) -> Result<()> {
        self.conn()?
            .execute(
                "UPDATE sessions SET launching = 1 WHERE agent = ?1 AND id = ?2",
                rusqlite::params![agent, id],
            )
            .map_err(|e| db::sql_err("mark the launch of", e))?;
        Ok(())
    }

    /// Say that a marked launch is still under way, and return whether there is one: `false` when
    /// the mark is gone, or the session is.
    ///
    /// For a step of a launch that may take a while. A look gives a launch up once it has been
    /// silent for too long, and measures that from [`last_activity`](SessionRecord::last_activity),
    /// so that is what this moves.
    ///
    /// # Errors
    /// Returns database errors.
    pub(crate) fn renew_launching(&self, agent: &str, id: &str) -> Result<bool> {
        let renewed = self
            .conn()?
            .execute(
                "UPDATE sessions SET last_activity = MAX(last_activity, ?3)
                 WHERE agent = ?1 AND id = ?2 AND launching = 1",
                rusqlite::params![agent, id, db::now_ms()],
            )
            .map_err(|e| db::sql_err("renew the launch mark of", e))?;
        Ok(renewed > 0)
    }

    /// Take away the mark of a start that writes no state: a message typed into a terminal that
    /// was open already, one parked in the queue, one whose engine never came up. Every other
    /// start loses it [with its first state](Self::set_launched_state).
    ///
    /// From here a listing goes back to judging this session by its runner alone, so whatever else
    /// says what becomes of it — the queue row, the outcome — has to be there first, or arrive in
    /// the same commit.
    ///
    /// # Errors
    /// Returns database errors.
    pub(crate) fn clear_launching(&self, agent: &str, id: &str) -> Result<()> {
        self.conn()?
            .execute(
                "UPDATE sessions SET launching = 0 WHERE agent = ?1 AND id = ?2",
                rusqlite::params![agent, id],
            )
            .map_err(|e| db::sql_err("clear the launch mark of", e))?;
        Ok(())
    }

    /// The runner's scratch space for this session, as it is on disk right now.
    #[must_use]
    pub fn runner_state(&self, agent: &str, id: &str) -> Option<serde_json::Value> {
        let conn = self.conn().ok()?;
        let text: Option<String> = conn
            .query_row(
                "SELECT runner_state FROM sessions WHERE agent = ?1 AND id = ?2",
                [agent, id],
                |row| row.get(0),
            )
            .ok()?;
        text.and_then(|t| serde_json::from_str(&t).ok())
    }

    /// Replace the runner's scratch space. Opaque here: this never looks inside it, and never
    /// merges — a runner rewrites its whole slot, which is the only way it can be sure what is in it.
    ///
    /// # Errors
    /// Returns [`Error::NotFound`] when the session is gone (a runner writing into a deleted session
    /// should hear about it rather than resurrect a record with nothing in it), and database errors.
    pub fn set_runner_state(&self, agent: &str, id: &str, value: serde_json::Value) -> Result<()> {
        let changed = self
            .conn()?
            .execute(
                "UPDATE sessions SET runner_state = ?3 WHERE agent = ?1 AND id = ?2",
                rusqlite::params![agent, id, value.to_string()],
            )
            .map_err(|e| db::sql_err("write runner state to", e))?;
        if changed == 0 {
            return Err(Error::NotFound(format!("{agent}: no session {id}")));
        }
        Ok(())
    }

    /// [`set_runner_state`](Self::set_runner_state) for an engine that has just been started: the
    /// same statement ends its launch.
    ///
    /// # Errors
    /// Those of [`set_runner_state`](Self::set_runner_state).
    fn set_launched_state(&self, agent: &str, id: &str, value: &serde_json::Value) -> Result<()> {
        let changed = self
            .conn()?
            .execute(
                "UPDATE sessions SET runner_state = ?3, launching = 0
                 WHERE agent = ?1 AND id = ?2",
                rusqlite::params![agent, id, value.to_string()],
            )
            .map_err(|e| db::sql_err("write the state of a started engine to", e))?;
        if changed == 0 {
            return Err(Error::NotFound(format!("{agent}: no session {id}")));
        }
        Ok(())
    }

    /// Replace the runner's scratch space only while it still equals `expected`.
    ///
    /// The comparison belongs in the same SQL statement as the write. A read/check/write sequence
    /// lets an older child reaper erase the pid a newer turn recorded between its check and write.
    ///
    /// What is compared is the text, so a slot that was written anywhere else may never match,
    /// however equal its value: the rows imported from the files this database replaced are spaced
    /// differently.
    ///
    /// # Errors
    /// Returns database errors. A missing session is reported as a failed comparison, just like a
    /// session whose state changed concurrently: in either case there is no longer anything for
    /// this conditional writer to update.
    pub(crate) fn compare_and_set_runner_state(
        &self,
        agent: &str,
        id: &str,
        expected: &serde_json::Value,
        value: serde_json::Value,
    ) -> Result<bool> {
        let changed = self
            .conn()?
            .execute(
                "UPDATE sessions SET runner_state = ?3
                 WHERE agent = ?1 AND id = ?2 AND runner_state = ?4",
                rusqlite::params![agent, id, value.to_string(), expected.to_string()],
            )
            .map_err(|e| db::sql_err("conditionally write runner state to", e))?;
        Ok(changed > 0)
    }

    /// Strike a dead child from the runner's scratch space, leaving the rest of it: what the next
    /// turn resumes is kept in there too. Returns whether the slot still named that child.
    ///
    /// `pid` and `started` are what the caller judged dead, and the statement asks for both again.
    /// The next turn may have written a child of its own since, and that one is alive.
    ///
    /// # Errors
    /// Returns database errors.
    pub(crate) fn clear_runner_pid(
        &self,
        agent: &str,
        id: &str,
        pid: u32,
        started: Option<u64>,
    ) -> Result<bool> {
        let changed = self
            .conn()?
            .execute(
                "UPDATE sessions SET runner_state = json_remove(runner_state, '$.pid', '$.started')
                 WHERE agent = ?1 AND id = ?2
                   AND json_extract(runner_state, '$.pid') = ?3
                   AND json_extract(runner_state, '$.started') IS ?4",
                rusqlite::params![agent, id, pid, started],
            )
            .map_err(|e| db::sql_err("clear a dead child from", e))?;
        Ok(changed > 0)
    }

    /// Delete a session outright: its row, its messages, and every file it owns.
    ///
    /// Returns whether there was a session there to delete, so a double-click on Delete is
    /// idempotent rather than an error.
    ///
    /// **Stop it first.** The store cannot signal anything — that is the runner's half — so a child
    /// still running here will happily keep writing into a slot nothing is reading. Ordering is the
    /// caller's to get right.
    ///
    /// # Errors
    /// Returns database errors. The file sweep is best-effort per file.
    pub fn delete(&self, agent: &str, id: &str) -> Result<bool> {
        let conn = self.conn()?;
        // Its images first, while the rows that name them are still readable. They do *not* cascade:
        // an attachment has no foreign key to a session, because it is stored before the session it
        // ends up in exists (see [`attachments`]).
        attachments::delete_for_session(&conn, &self.dir, agent, id);
        // The turns and the queue go with it: they cascade off this row.
        let gone = conn
            .execute(
                "DELETE FROM sessions WHERE agent = ?1 AND id = ?2",
                [agent, id],
            )
            .map_err(|e| db::sql_err("delete a session from", e))?;
        remove_session_files(&self.agent_dir(agent), id);
        Ok(gone > 0)
    }

    /// Store an image or a file and hand back the reference a message carries it by.
    ///
    /// Unclaimed until a turn records it: what is uploaded from a composer may never be sent, so the
    /// same call sweeps whatever was abandoned a day ago. That is the only thing that ever creates
    /// an orphan, so it is the cheapest place to notice one.
    ///
    /// # Errors
    /// Returns [`Error::Arguments`] for an empty or oversized body, plus I/O and database errors.
    pub fn put_attachment(&self, name: &str, media_type: &str, bytes: &[u8]) -> Result<Attachment> {
        let conn = self.conn()?;
        attachments::sweep_unclaimed(&conn, &self.dir, db::now_ms());
        attachments::put(&conn, &self.dir, name, media_type, bytes)
    }

    /// One attachment's record, or `None` when there is no such id.
    #[must_use]
    pub fn attachment(&self, id: &str) -> Option<Attachment> {
        self.read(|conn| attachments::get(conn, id))
    }

    /// One attachment's bytes, straight off disk.
    ///
    /// # Errors
    /// Returns the I/O error — including a file that is no longer there, which is what a swept or
    /// half-deleted attachment looks like.
    pub fn attachment_bytes(&self, attachment: &Attachment) -> Result<Vec<u8>> {
        Ok(std::fs::read(attachments::path(&self.dir, attachment))?)
    }

    /// Where one attachment's file is, as an absolute path.
    ///
    /// For the engines that cannot be handed a picture in a request body and are told where to find
    /// it instead. The file is real and stays put for as long as the conversation does, which is
    /// what makes naming it in a prompt honest rather than a race.
    #[must_use]
    pub fn attachment_path(&self, attachment: &Attachment) -> PathBuf {
        attachments::path(&self.dir, attachment)
    }

    /// The records for these ids, in the order asked, dropping any that are gone — how a request
    /// carrying attachment ids is turned into the attachments a turn records.
    #[must_use]
    pub fn resolve_attachments(&self, ids: &[String]) -> Vec<Attachment> {
        self.read(|conn| attachments::resolve(conn, ids))
    }

    /// Claim unclaimed attachments for an owner `(agent, session)` (for example a custom chat room
    /// using `("__custom_chat__", room_id)`) so the unclaimed sweep keeps them until deleted.
    pub fn claim_attachments(&self, agent: &str, session: &str, ids: &[String]) {
        if ids.is_empty() {
            return;
        }
        if let Ok(conn) = self.conn() {
            attachments::claim(&conn, agent, session, ids);
        }
    }

    /// Remove all attachments owned by `(agent, session)`. Returns how many were removed.
    pub fn delete_attachments_for(&self, agent: &str, session: &str) -> usize {
        self.conn()
            .map(|conn| attachments::delete_for_session(&conn, &self.dir, agent, session))
            .unwrap_or(0)
    }

    /// Keep only the newest [`MAX_SESSIONS`] sessions of `agent`, deleting older ones.
    /// Returns how many were removed.
    ///
    /// `is_live` is the caller's liveness verdict, taken as an argument rather than asked: whether
    /// something is still running is the runner's question, and a store that could answer it would
    /// be back to knowing about pids. A session it vouches for is never pruned however old it is,
    /// so the count kept can exceed the cap while a long run is in flight.
    ///
    /// A **starred** session is likewise never pruned, and for the plainer reason: somebody said to
    /// keep it. That is the whole difference between starring and hiding — hiding changes what a
    /// rail draws, starring changes what survives — and a cap that swept a starred conversation
    /// anyway would undo the one thing the mark is for, silently, days after it was made.
    ///
    /// Nor is a session with an **unanswered question**, until somebody answers it. Deleting a
    /// conversation deletes what it asked, and something can be held up on the answer for as long
    /// as it takes: a [stuck task](crate::dispatch) is asked about nowhere else.
    pub fn prune_old(&self, agent: &str, is_live: impl Fn(&SessionRecord) -> bool) -> usize {
        let sessions = self.list(agent);
        if sessions.len() <= MAX_SESSIONS {
            return 0;
        }
        // The next launch sweeps again, so not knowing is a reason to leave everything.
        let Ok(asked) = self
            .conn()
            .and_then(|conn| questions::unanswered(&conn, agent))
        else {
            return 0;
        };
        let mut removed = 0;
        // `list` is newest first, so everything past the cap is what ages out.
        for session in sessions.into_iter().skip(MAX_SESSIONS) {
            if session.starred || asked.contains(&session.id) || is_live(&session) {
                continue;
            }
            if self.delete(agent, &session.id).unwrap_or(false) {
                removed += 1;
            }
        }
        removed
    }

    /// Put a message at the back of this session's queue, returning its 1-based place in line.
    ///
    /// `mode` is when it wants to be heard — see [`QueueMode`]. The place returned is still its
    /// place among *every* queued message, asap or not: this is what a sender is told, not what a
    /// running turn will do with it.
    ///
    /// # Errors
    /// Returns database errors — a message that was not written down was not queued.
    pub fn enqueue(
        &self,
        agent: &str,
        id: &str,
        message: &str,
        images: &[Attachment],
        markers: &[crate::marker::Marker],
        mode: QueueMode,
    ) -> Result<usize> {
        let message = QueuedMessage {
            text: message.to_string(),
            images: images.to_vec(),
            markers: markers.to_vec(),
            mode,
        };
        self.enqueue_row(agent, id, &message)
            .map(|(_, place)| place)
    }

    /// [`enqueue`](Self::enqueue), for a caller that may have to take the message back: returns the
    /// `seq` to give [`drop_queue_row`](Self::drop_queue_row) as well as the place in line.
    ///
    /// # Errors
    /// As [`enqueue`](Self::enqueue).
    pub(crate) fn enqueue_row(
        &self,
        agent: &str,
        id: &str,
        message: &QueuedMessage,
    ) -> Result<(i64, usize)> {
        let conn = self.conn()?;
        queue::enqueue(&conn, agent, id, message)
    }

    /// Take back the message that [`enqueue_row`](Self::enqueue_row) has put at `seq`, `text`. Nothing
    /// happens when it has left the queue since.
    ///
    /// # Errors
    /// Returns database errors, with the message still queued.
    pub(crate) fn drop_queue_row(&self, agent: &str, id: &str, seq: i64, text: &str) -> Result<()> {
        let conn = self.conn()?;
        queue::take_back(&conn, agent, id, seq, text)
    }

    /// [`enqueue`](Self::enqueue) inside a transaction that is open already, for a closure given to
    /// [`with_outbox`](Self::with_outbox) or one of its siblings. It has none of its own.
    ///
    /// # Errors
    /// Returns database errors. The closure has to pass them on, or whatever the message stands in
    /// for is committed without it.
    pub(crate) fn queue_row(
        &self,
        agent: &str,
        id: &str,
        message: &QueuedMessage,
    ) -> Result<usize> {
        let conn = self.conn()?;
        queue::insert(&conn, agent, id, message).map(|(_, place)| place)
    }

    /// Take the head of the queue, or `None` when nothing is waiting. The removal is committed
    /// before the message is handed back, so the caller holds the only copy there is. A turn is
    /// started with `begin_turn` instead, which never leaves the message to a caller's memory.
    ///
    /// The plain head regardless of [`QueueMode`], asap or not.
    ///
    /// # Errors
    /// Returns database errors, with the queue left as it was.
    pub fn dequeue(&self, agent: &str, id: &str) -> Result<Option<QueuedMessage>> {
        let conn = self.conn()?;
        queue::dequeue(&conn, agent, id)
    }

    /// Take everything waiting, oldest first. Empty when nothing is waiting. As with
    /// [`dequeue`](Self::dequeue), the caller then holds the only copies there are.
    ///
    /// Bounded by [`queue::BATCH_BYTES`]: what does not fit stays queued, in order, and is the
    /// batch after this one. The head is taken whatever it weighs, so this is empty only for an
    /// empty queue.
    ///
    /// # Errors
    /// Returns database errors, with the queue left as it was.
    pub fn dequeue_batch(&self, agent: &str, id: &str) -> Result<Vec<QueuedMessage>> {
        let conn = self.conn()?;
        queue::dequeue_batch(&conn, agent, id, queue::BATCH_BYTES)
    }

    /// Take the oldest **asap** message and record it as a question, or `None` when the queue holds
    /// no asap message — how a turn that is still running hears something said to it since it
    /// began. A regular message is left exactly where it is: it means "when the chat ends", and the
    /// turn after this one is what eventually gets to it.
    ///
    /// Taken and recorded in one commit, as at the start of a turn (`begin_turn`), but without the
    /// mark of a launch: the engine that will read it is already there.
    ///
    /// # Errors
    /// Returns database errors and [`Error::NotFound`] for a session deleted mid-turn. The message
    /// stays queued in either case.
    pub fn take_queued_as_turn(&self, agent: &str, id: &str) -> Result<Option<QueuedMessage>> {
        let conn = self.conn()?;
        queue::take_as_turn(&conn, agent, id)
    }

    /// Take what the next turn is asked, record it as that turn's questions and
    /// [mark the session as launching](Self::mark_launching), in one commit. Returns the questions,
    /// or nothing when the opening is a queue that holds nothing, and then nothing is written.
    ///
    /// **Every start of a conversation that exists goes through here**, with the turn gate held and
    /// no turn seen in flight since. The engine takes seconds to come up and its launcher can die
    /// at any moment of them. Before this commit the messages still wait, and the next look starts
    /// them; after it they are questions in the transcript of a session that says it is starting.
    ///
    /// # Errors
    /// Returns [`Error::NotFound`] when the session is gone, and database errors. Everything is
    /// left as it was in either case.
    pub(crate) fn begin_turn(
        &self,
        agent: &str,
        id: &str,
        opening: Opening<'_>,
    ) -> Result<Vec<QueuedMessage>> {
        let conn = self.conn()?;
        let tx = conn
            .unchecked_transaction()
            .map_err(|e| db::sql_err("begin a turn in", e))?;
        let messages = match opening {
            Opening::Queue => queue::take_batch(&tx, agent, id, queue::BATCH_BYTES)?,
            Opening::Own(message) => vec![message.clone()],
        };
        if messages.is_empty() {
            return Ok(messages);
        }
        self.mark_launching(agent, id)?;
        for message in &messages {
            queue::record_as_turn(&tx, agent, id, message)?;
        }
        tx.commit().map_err(|e| db::sql_err("begin a turn in", e))?;
        Ok(messages)
    }

    /// How many messages are waiting.
    #[must_use]
    pub fn queue_len(&self, agent: &str, id: &str) -> usize {
        self.read(|conn| queue::len(conn, agent, id))
    }

    /// Which of `agent`'s sessions have anything waiting at all.
    ///
    /// One query for the whole agent, because the caller is a listing: advancing a queue is decided
    /// per session, but *whether there is one to advance* was being asked per session too, and
    /// nothing is waiting in nearly every case. That made the common answer — "no queues anywhere" —
    /// cost a round trip per session on every poll.
    ///
    /// A pre-filter and nothing more. Whoever acts on it re-checks under the turn gate, so a set
    /// that went stale between the two is not a correctness problem.
    #[must_use]
    pub fn sessions_with_queue(&self, agent: &str) -> std::collections::HashSet<String> {
        let Ok(conn) = self.conn() else {
            return std::collections::HashSet::new();
        };
        // `+?1` for the reason `RUNS_LISTING` has it: this is asked beside it, just as often.
        let Ok(mut stmt) =
            conn.prepare_cached("SELECT DISTINCT session FROM queue WHERE agent = +?1")
        else {
            return std::collections::HashSet::new();
        };
        stmt.query_map([agent], |row| row.get::<_, String>(0))
            .map(|rows| rows.flatten().collect())
            .unwrap_or_default()
    }

    /// Every `(agent, session)` that currently has at least one queued message — one query for
    /// cross-agent run hydration instead of one `sessions_with_queue` query per agent.
    #[must_use]
    pub fn all_sessions_with_queue(&self) -> std::collections::HashSet<(String, String)> {
        let Ok(conn) = self.conn() else {
            return std::collections::HashSet::new();
        };
        let Ok(mut stmt) = conn.prepare_cached("SELECT DISTINCT agent, session FROM queue") else {
            return std::collections::HashSet::new();
        };
        stmt.query_map([], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
        })
        .map(|rows| rows.flatten().collect())
        .unwrap_or_default()
    }

    /// Every agent that currently has at least one queued message — one query for the whole fleet
    /// listing (`GET /api/agents`) instead of one `sessions_with_queue` query per agent.
    #[must_use]
    pub fn agents_with_queue(&self) -> std::collections::HashSet<String> {
        let Ok(conn) = self.conn() else {
            return std::collections::HashSet::new();
        };
        let Ok(mut stmt) = conn.prepare_cached("SELECT DISTINCT agent FROM queue") else {
            return std::collections::HashSet::new();
        };
        stmt.query_map([], |row| row.get::<_, String>(0))
            .map(|rows| rows.flatten().collect())
            .unwrap_or_default()
    }

    /// The messages waiting, oldest first — the order they will be asked in.
    #[must_use]
    pub fn queued(&self, agent: &str, id: &str) -> Vec<QueuedMessage> {
        self.read(|conn| queue::load(conn, agent, id))
    }

    /// Drop the queued message at `index`. Returns whether there was one there to drop.
    ///
    /// # Errors
    /// Returns database errors.
    pub fn unqueue(&self, agent: &str, id: &str, index: usize) -> Result<bool> {
        let conn = self.conn()?;
        queue::unqueue(&conn, agent, id, index)
    }

    /// Forget everything waiting behind this session — what stopping its current answer does.
    ///
    /// # Errors
    /// Returns database errors.
    pub fn clear_queue(&self, agent: &str, id: &str) -> Result<()> {
        let conn = self.conn()?;
        queue::clear(&conn, agent, id)
    }

    /// Write down what this conversation is blocked on, returning the stored ask.
    ///
    /// # Errors
    /// Returns [`Error::Arguments`] for a malformed request or one made while another ask is still
    /// pending, and database errors. See [`questions`](self::questions) for the whole contract.
    pub fn ask(&self, agent: &str, id: &str, req: &AskRequest) -> Result<Ask> {
        let conn = self.conn()?;
        questions::register(&conn, agent, id, req)
    }

    /// [`ask`](Self::ask), with `on_write` called with the stored ask just before the write
    /// commits, so its [`EventRecord`](adi_events::EventRecord) lands in the local outbox table in
    /// the SAME transaction (ADI-MONO-149). `register` already opens its own transaction (see
    /// [`questions::register_with`]'s doc comment), so this does not go through
    /// [`with_outbox`](Self::with_outbox) — there would be two transactions wanting to open on the
    /// same connection.
    ///
    /// # Errors
    /// As [`ask`](Self::ask), plus whatever `on_write` returns.
    pub(crate) fn ask_with_outbox(
        &self,
        agent: &str,
        id: &str,
        req: &AskRequest,
        on_write: impl FnOnce(&Ask) -> Result<Option<adi_events::EventRecord>>,
    ) -> Result<Ask> {
        let conn = self.conn()?;
        questions::register_with(&conn, agent, id, req, on_write)
    }

    /// Settle an ask — `ask_id` naming one, or `None` taking whatever this conversation has pending
    /// (what an ordinary typed reply means). `None` back means someone else settled it first.
    ///
    /// # Errors
    /// Returns database and encoding errors.
    pub fn resolve_question(
        &self,
        agent: &str,
        id: &str,
        ask_id: Option<&str>,
        answer: &Answer,
    ) -> Result<Option<Ask>> {
        let conn = self.conn()?;
        questions::resolve(&conn, agent, id, ask_id, answer)
    }

    /// [`resolve_question`](Self::resolve_question), with `on_write` called with the settled ask
    /// (when there was one) just before the write commits — see
    /// [`ask_with_outbox`](Self::ask_with_outbox)'s doc comment for why this bypasses
    /// [`with_outbox`](Self::with_outbox) (ADI-MONO-149).
    ///
    /// # Errors
    /// As [`resolve_question`](Self::resolve_question), plus whatever `on_write` returns.
    pub(crate) fn resolve_question_with_outbox(
        &self,
        agent: &str,
        id: &str,
        ask_id: Option<&str>,
        answer: &Answer,
        on_write: impl FnOnce(Option<&Ask>) -> Result<Option<adi_events::EventRecord>>,
    ) -> Result<Option<Ask>> {
        let conn = self.conn()?;
        questions::resolve_with(&conn, agent, id, ask_id, answer, on_write)
    }

    /// What this conversation is waiting on, if it is waiting on anything.
    #[must_use]
    pub fn pending_question(&self, agent: &str, id: &str) -> Option<Ask> {
        let conn = self.conn().ok()?;
        questions::pending(&conn, agent, id)
    }

    /// One ask of this conversation, settled or not, for a caller that would act on its being gone:
    /// [`question_history`](Self::question_history) is as empty when the store cannot be read.
    ///
    /// # Errors
    /// Returns database errors.
    pub(crate) fn question(&self, agent: &str, id: &str, ask_id: &str) -> Result<Option<Ask>> {
        let conn = self.conn()?;
        questions::load_one(&conn, agent, id, ask_id)
    }

    /// Every ask this conversation has made, oldest first.
    #[must_use]
    pub fn question_history(&self, agent: &str, id: &str) -> Vec<Ask> {
        self.read(|conn| questions::history(conn, agent, id))
    }

    /// Every unanswered ask in the whole store, oldest first — the inbox's one query.
    #[must_use]
    pub fn all_pending_questions(&self) -> Vec<Ask> {
        self.read(questions::all_pending)
    }

    /// Drop every unanswered ask of an agent, returning how many went — what deleting the agent
    /// takes with it. Settled ones stay with the transcript that explains them.
    pub fn forget_questions(&self, agent: &str) -> usize {
        self.read(|conn| questions::forget_agent(conn, agent))
    }

    /// Every pending ask past its deadline, paired with the default it should be settled with.
    #[must_use]
    pub fn overdue_questions(&self, now_ms: u64) -> Vec<(Ask, Answer)> {
        self.read(|conn| questions::overdue(conn, now_ms))
    }

    /// Write down what this conversation is for, returning the stored goal.
    ///
    /// # Errors
    /// [`Error::Arguments`] for empty or oversized text; database errors otherwise. See
    /// [`goals`](self::goals) for why nothing else here can fail.
    pub fn create_goal(&self, agent: &str, id: &str, text: &str, set_by: SetBy) -> Result<Goal> {
        let conn = self.conn()?;
        goals::create(&conn, agent, id, text, set_by)
    }

    /// Reword an open goal, returning it as it now reads. `None` when no goal has that id.
    ///
    /// # Errors
    /// [`Error::Arguments`] for empty or oversized text; database errors otherwise.
    pub fn edit_goal(&self, goal_id: &str, text: &str) -> Result<Option<Goal>> {
        let conn = self.conn()?;
        goals::edit(&conn, goal_id, text)
    }

    /// Close a goal as met or given up. Never refused: a goal already closed answers
    /// [`GoalClosed::Already`], an id nobody minted answers [`GoalClosed::Unknown`].
    ///
    /// # Errors
    /// Returns database errors only.
    pub fn close_goal(&self, goal_id: &str, state: GoalState, note: &str) -> Result<GoalClosed> {
        let conn = self.conn()?;
        goals::close(&conn, goal_id, state, note)
    }

    /// [`close_goal`](Self::close_goal), with `on_write` called with the closed goal — only when
    /// this call is the one that closed it — just before the write commits. See
    /// [`ask_with_outbox`](Self::ask_with_outbox)'s doc comment for why this bypasses
    /// [`with_outbox`](Self::with_outbox) (ADI-MONO-149).
    ///
    /// # Errors
    /// As [`close_goal`](Self::close_goal), plus whatever `on_write` returns.
    pub(crate) fn close_goal_with_outbox(
        &self,
        goal_id: &str,
        state: GoalState,
        note: &str,
        on_write: impl FnOnce(&Goal) -> Result<Option<adi_events::EventRecord>>,
    ) -> Result<GoalClosed> {
        let conn = self.conn()?;
        goals::close_with(&conn, goal_id, state, note, on_write)
    }

    /// Stamp every open goal of a conversation as just put to it, and count the nudge.
    ///
    /// # Errors
    /// Returns database errors.
    pub fn mark_goals_nudged(&self, agent: &str, id: &str, at: u64) -> Result<()> {
        let conn = self.conn()?;
        goals::mark_nudged(&conn, agent, id, at)
    }

    /// Record whether a goal-check delivery into this conversation landed, returning its resulting
    /// streak of consecutive failures (0 the instant one succeeds). See
    /// [`crate::goals::DELIVERY_FAILURE_CAP`] for the one reader that caps anything on it.
    ///
    /// # Errors
    /// Returns database errors.
    pub(crate) fn record_goal_delivery(
        &self,
        agent: &str,
        conv: &str,
        failed: bool,
    ) -> Result<u64> {
        let conn = self.conn()?;
        goals::record_delivery(&conn, agent, conv, failed)
    }

    /// One goal by id, wherever it lives.
    ///
    /// # Errors
    /// Returns database errors.
    pub fn goal(&self, goal_id: &str) -> Result<Option<Goal>> {
        let conn = self.conn()?;
        goals::by_id(&conn, goal_id)
    }

    /// Every goal of one conversation, oldest first — open and closed alike.
    #[must_use]
    pub fn goals(&self, agent: &str, id: &str) -> Vec<Goal> {
        self.read(|conn| goals::for_conversation(conn, agent, id))
    }

    /// The goals of one conversation still being worked toward, oldest first.
    #[must_use]
    pub fn open_goals(&self, agent: &str, id: &str) -> Vec<Goal> {
        let mut open = self.goals(agent, id);
        open.retain(Goal::open);
        open
    }

    /// Every open goal in the whole store, oldest first — the sweep's one query.
    #[must_use]
    pub fn all_open_goals(&self) -> Vec<Goal> {
        self.read(goals::all_open)
    }

    /// Drop every open goal of an agent, returning how many went. Closed ones stay with the
    /// transcript that explains them.
    pub fn forget_goals(&self, agent: &str) -> usize {
        self.read(|conn| goals::forget_agent(conn, agent))
    }

    /// The dispatch tick's own bookkeeping for one task — see [`DispatchRow`].
    ///
    /// # Errors
    /// Returns database errors.
    pub(crate) fn dispatch_row(&self, task_id: &str) -> Result<Option<DispatchRow>> {
        let conn = self.conn()?;
        dispatch::get(&conn, task_id)
    }

    /// Every `(task_id, agent, run_id)` recorded by the dispatcher where a run was launched.
    pub(crate) fn all_dispatch_links(&self) -> Vec<(String, String, String)> {
        let Ok(conn) = self.conn() else {
            return Vec::new();
        };
        let Ok(mut stmt) = conn
            .prepare_cached("SELECT task_id, agent, run_id FROM task_dispatch WHERE run_id != ''")
        else {
            return Vec::new();
        };
        stmt.query_map([], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))
            .map(|rows| rows.flatten().collect())
            .unwrap_or_default()
    }

    /// Lightweight `(agent, id, title, agent_title, message, started_at, last_activity)` header
    /// for every stored session, newest activity first, for cross-referencing tasks to
    /// conversations.
    pub(crate) fn all_session_headers(
        &self,
    ) -> Vec<(
        String,
        String,
        Option<String>,
        Option<String>,
        String,
        u64,
        u64,
    )> {
        let Ok(conn) = self.conn() else {
            return Vec::new();
        };
        let Ok(mut stmt) = conn.prepare_cached(
            "SELECT agent, id, title, agent_title, message, started_at, last_activity \
             FROM sessions ORDER BY last_activity DESC, started_at DESC",
        ) else {
            return Vec::new();
        };
        stmt.query_map([], |row| {
            Ok((
                row.get(0)?,
                row.get(1)?,
                row.get(2)?,
                row.get(3)?,
                row.get(4)?,
                row.get(5)?,
                row.get(6)?,
            ))
        })
        .map(|rows| rows.flatten().collect())
        .unwrap_or_default()
    }

    /// Write a task's dispatch row back whole.
    ///
    /// # Errors
    /// Returns database errors.
    pub(crate) fn save_dispatch_row(&self, row: &DispatchRow) -> Result<()> {
        let conn = self.conn()?;
        dispatch::save(&conn, row)
    }

    /// Record a turn, where it stays.
    ///
    /// This is also what moves a session's `last_activity`, which is the point of keeping it here
    /// rather than deriving it: a listing sorted by when a conversation last *spoke* must not move
    /// because the conversation was read, spooled into, or had a finished answer committed by the
    /// act of opening it. Only a message counts, and only a message passes here. The one other
    /// thing that moves it is a launch that is still under way (`renew_launching`), whose own
    /// message has either just been recorded or is about to be.
    ///
    /// The two view-only flags ([`pending`](Turn::pending), [`queued`](Turn::queued)) are cleared on
    /// the way in and the moment is filled in if unset — see [`transcript::append`] for why. Build
    /// the turn with [`user_turn`] / [`assistant_turn`] rather than by hand.
    ///
    /// # Errors
    /// Returns [`Error::NotFound`] when the session is gone — a runner that finished answering a
    /// conversation somebody deleted mid-turn should hear about it, not leave orphaned turns behind
    /// for a session nothing lists — and database errors.
    pub fn append_turn(&self, agent: &str, id: &str, turn: Turn) -> Result<()> {
        let conn = self.conn()?;
        transcript::append(&conn, agent, id, turn)
    }

    /// [`append_turn`](Self::append_turn) inside [`with_outbox`](Self::with_outbox), whose
    /// transaction records the turn together with everything else its closure writes.
    ///
    /// # Errors
    /// Those of [`append_turn`](Self::append_turn). Nothing the closure wrote is kept then.
    pub(crate) fn add_turn(&self, agent: &str, id: &str, turn: Turn) -> Result<()> {
        let conn = self.conn()?;
        transcript::insert(&conn, agent, id, turn)
    }

    /// Drop the turn numbered `from` and everything after it. See [`transcript::truncate`].
    ///
    /// # Errors
    /// Returns database errors.
    pub fn truncate_turns(&self, agent: &str, id: &str, from: usize) -> Result<usize> {
        let conn = self.conn()?;
        transcript::truncate(&conn, agent, id, from)
    }

    /// The recorded turns, oldest first — what was actually said, with nothing synthesized.
    ///
    /// This is what an engine that reconstructs its own history replays, and it is deliberately the
    /// plain read: called from inside a running turn, the fuller [`transcript`](Self::transcript)
    /// would splice in that very turn's own empty answer.
    #[must_use]
    pub fn turns(&self, agent: &str, id: &str) -> Vec<Turn> {
        self.read(|conn| transcript::load(conn, agent, id))
    }

    /// The whole conversation as a reader sees it: the recorded turns, the answer being written
    /// right now, and the questions still waiting behind it.
    ///
    /// `live` is the in-flight answer, **already parsed** by the runner whose engine produced it —
    /// the store never reads a wire format. It is spliced in only behind an unanswered question, so
    /// a poller that keeps handing in the same parse after the answer was committed sees it once
    /// rather than twice; `running` then decides whether it reads as still streaming.
    #[must_use]
    pub fn transcript(
        &self,
        agent: &str,
        id: &str,
        live: Option<TurnContent>,
        running: bool,
    ) -> Vec<Turn> {
        transcript::view(self.turns(agent, id), live, running, self.queued(agent, id))
    }

    /// How many turns are recorded, counted in SQL — the number a page is a window onto.
    #[must_use]
    pub fn turn_count(&self, agent: &str, id: &str) -> usize {
        self.read(|conn| transcript::count(conn, agent, id))
    }

    /// Recorded assistant turns for non-hidden, non-machine-launched sessions strictly after
    /// `after_ms` (or all when `after_ms == 0`), as `(agent, session, seq, at, launched_by)`.
    #[must_use]
    pub fn assistant_turns_after(
        &self,
        after_ms: u64,
    ) -> Vec<(String, String, usize, u64, String)> {
        self.read(|conn| transcript::assistant_turns_after(conn, after_ms))
    }

    /// Highest recorded `seq` of a `"user"` turn in `(agent, id)`, if any.
    #[must_use]
    pub fn last_user_seq(&self, agent: &str, id: &str) -> Option<usize> {
        self.read(|conn| transcript::last_user_seq(conn, agent, id))
    }

    /// `(seq, at)` of the newest recorded turn in `(agent, id)`, without loading its JSON payload.
    #[must_use]
    pub fn latest_turn_cursor(&self, agent: &str, id: &str) -> Option<(usize, u64)> {
        self.read(|conn| transcript::latest_turn_cursor(conn, agent, id))
    }

    /// The newest recorded turn, or `None` for a conversation with nothing in it — one row, without
    /// reading the ones before it. See [`transcript::last`].
    #[must_use]
    pub fn last_turn(&self, agent: &str, id: &str) -> Option<Turn> {
        self.read(|conn| transcript::last(conn, agent, id))
    }

    /// The newest `limit` distinct prompts a person sent `agent` — start prompts and replies alike,
    /// newest first. See [`prompts`] for what counts as a person's.
    #[must_use]
    pub fn recent_prompts(&self, agent: &str, limit: usize) -> Vec<RecentPrompt> {
        self.read(|conn| prompts::recent(conn, agent, limit))
    }

    /// One recorded turn by its place in the conversation, or `None` if there is no such row.
    ///
    /// By `seq`, which is the number a reader was given for it — not an offset into anything, so a
    /// caller holding a turn's number from a page it read an hour ago still names the same turn.
    #[must_use]
    pub fn turn(&self, agent: &str, id: &str, seq: usize) -> Option<Turn> {
        self.read(|conn| transcript::one(conn, agent, id, seq))
    }

    /// Record a platform event step onto a conversation: held for the answer still being written,
    /// or appended to the newest turn when nothing is in flight. See [`transcript::record_event`].
    ///
    /// # Errors
    /// Returns [`Error::NotFound`] when the session is gone or has no turns, and database errors.
    pub fn record_event(
        &self,
        agent: &str,
        id: &str,
        after_step: usize,
        step: crate::progress::Step,
    ) -> Result<()> {
        let conn = self.conn()?;
        transcript::record_event(&conn, agent, id, after_step, step)
    }

    /// Idempotently add or remove an emoji reaction on a turn in `(agent, id)`.
    /// See [`transcript::set_reaction`].
    ///
    /// # Errors
    /// Returns [`Error::NotFound`] when the session or turn does not exist, [`Error::Session`] on
    /// invalid emoji or reaction limit exceeded, and database errors.
    pub fn set_turn_reaction(
        &self,
        agent: &str,
        id: &str,
        target_seq: Option<usize>,
        reactor_id: &str,
        emoji: &str,
        remove: bool,
    ) -> Result<usize> {
        let conn = self.conn()?;
        transcript::set_reaction(&conn, agent, id, target_seq, reactor_id, emoji, remove)
    }

    /// Toggle an emoji reaction on turn `seq` in `(agent, id)`.
    /// See [`transcript::toggle_reaction`].
    ///
    /// # Errors
    /// Returns [`Error::NotFound`] when the session or turn does not exist, [`Error::Session`] on
    /// invalid emoji or reaction limit exceeded, and database errors.
    pub fn toggle_turn_reaction(
        &self,
        agent: &str,
        id: &str,
        seq: usize,
        reactor_id: &str,
        reactor_ids: &[String],
        emoji: &str,
    ) -> Result<Vec<TurnReaction>> {
        let conn = self.conn()?;
        transcript::toggle_reaction(&conn, agent, id, seq, reactor_id, reactor_ids, emoji)
    }

    /// The platform events waiting for the answer still being written, ordered by
    /// `(after_step, seq)`.
    #[must_use]
    pub fn live_events(&self, agent: &str, id: &str) -> Vec<(usize, crate::progress::Step)> {
        self.read(|conn| transcript::live_events(conn, agent, id))
    }

    /// Record `turn` as the answer to the open question, atomically with checking that there is
    /// one. `false` when the last turn was already an answer. See [`transcript::answer`].
    ///
    /// # Errors
    /// Returns [`Error::NotFound`] when the session is gone, and database errors.
    pub fn answer(&self, agent: &str, id: &str, turn: Turn) -> Result<bool> {
        let conn = self.conn()?;
        transcript::answer(&conn, agent, id, turn)
    }

    /// One page of that same view: the newest `limit` turns, or the `limit` turns before `before`.
    ///
    /// The reason this exists rather than a caller cutting [`transcript`](Self::transcript) down: a
    /// conversation is read once a second while it runs, and the cut has to happen *in SQL*. The
    /// longest conversation on the machine this was written on holds 3.4 MB of turn JSON across 46
    /// turns, nine tenths of it tool calls — loading and decoding all of it to render twenty is the
    /// cost the page exists to not pay.
    ///
    /// The synthesized turns ride on the newest page only; see [`transcript::page_view`].
    #[must_use]
    pub fn transcript_page(
        &self,
        agent: &str,
        id: &str,
        before: Option<usize>,
        limit: usize,
        live: Option<TurnContent>,
        running: bool,
    ) -> TranscriptPage {
        let (turns, recorded) = self.read(|conn| {
            (
                transcript::load_page(conn, agent, id, before, limit),
                transcript::count(conn, agent, id),
            )
        });
        let tail = before.is_none();
        let queued = if tail {
            self.queued(agent, id)
        } else {
            Vec::new()
        };
        transcript::page_view(turns, recorded, tail, live, running, queued)
    }
}

/// Remove every file a session owns.
///
/// By prefix rather than a list of extensions: a runner is free to keep its own sidecars beside the
/// log, and a delete that swept a fixed list would leave the newest of them behind every time
/// somebody invented one.
fn remove_session_files(dir: &Path, id: &str) {
    let prefix = format!("{id}.");
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let Ok(name) = entry.file_name().into_string() else {
            continue;
        };
        if name.starts_with(&prefix) {
            let _ = std::fs::remove_file(entry.path());
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::runner::Session;

    fn texts(queued: Vec<QueuedMessage>) -> Vec<String> {
        queued.into_iter().map(|m| m.text).collect()
    }

    fn scratch(tag: &str) -> SessionStore {
        let dir = std::env::temp_dir().join(format!(
            "adi-store-{tag}-{}-{:?}",
            std::process::id(),
            std::thread::current().id(),
        ));
        // A previous case on this thread may have left a connection open on a database at this very
        // path, which has since been deleted; reusing it would read the ghost.
        db::forget_connections();
        let _ = std::fs::remove_dir_all(&dir);
        SessionStore::new(dir)
    }

    fn now_ms() -> u64 {
        u64::try_from(
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .expect("after the epoch")
                .as_millis(),
        )
        .expect("fits")
    }

    /// Lay down a session at a chosen id, so a test can control when it "started" without waiting.
    fn seed(store: &SessionStore, agent: &str, id: &str, message: &str) {
        std::fs::create_dir_all(store.agent_dir(agent)).unwrap();
        let started = record::started_at(id);
        db::conn(&store.db_path())
            .unwrap()
            .execute(
                "INSERT INTO sessions
                   (agent, id, backend, cwd, message, started_at, last_activity, hidden)
                 VALUES (?1, ?2, 'harness:adi', '/tmp', ?3, ?4, ?4, 0)",
                rusqlite::params![agent, id, message, started],
            )
            .unwrap();
    }

    /// Two programs that launch in the same millisecond mint the same id, each of them numbering its
    /// own launches from zero.
    #[test]
    fn a_session_never_gets_an_id_that_another_one_has() {
        const TAKEN: &str = "0000000001000-0000";
        let store = scratch("taken-ids");
        seed(&store, "first", TAKEN, "the one that has it");
        let session = |agent: &str| SessionRecord {
            agent: agent.to_string(),
            message: "the one that comes second".to_string(),
            ..SessionRecord::default()
        };

        for (agent, free) in [
            ("second", "0000000002000-0001"),
            ("first", "0000000003000-0001"),
        ] {
            let mut mint = [TAKEN, TAKEN, free].into_iter().map(str::to_string);
            let filed = store
                .insert_under_free_id(session(agent), || mint.next().expect("one of the three"))
                .expect("the free one");
            assert_eq!(filed.id, free);
            assert_eq!(filed.started_at, record::started_at(free));
            assert_eq!(store.get(agent, free), Some(filed));
        }
        assert_eq!(store.agent_of(TAKEN).as_deref(), Some("first"));
        let holder = store.get("first", TAKEN).expect("untouched");
        assert_eq!(holder.message, "the one that has it");

        let stuck = store.insert_under_free_id(session("third"), || TAKEN.to_string());
        assert!(matches!(stuck, Err(Error::Session(_))), "{stuck:?}");
        assert!(store.list("third").is_empty());

        let _ = std::fs::remove_dir_all(store.dir());
    }

    /// The window is inclusive at `since`, and a session nobody is on record as having launched
    /// is not a launch made on anybody's behalf: only the attributed sessions inside the window
    /// come back, whichever agent they belong to.
    #[test]
    fn launches_since_returns_only_attributed_sessions_inside_the_window() {
        let store = scratch("launches-since");
        seed(&store, "b", "0000000001000-0000", "before the window");
        seed(&store, "b", "0000000002000-0000", "exactly at its edge");
        seed(
            &store,
            "c",
            "0000000003000-0000",
            "inside it, launched by a person",
        );
        seed(
            &store,
            "c",
            "0000000004000-0000",
            "inside it, launched by nobody on record",
        );
        let conn = db::conn(&store.db_path()).unwrap();
        for (id, launched_by) in [
            ("0000000001000-0000", "agent:a"),
            ("0000000002000-0000", "agent:a"),
            ("0000000003000-0000", "human"),
        ] {
            conn.execute(
                "UPDATE sessions SET launched_by = ?2 WHERE id = ?1",
                rusqlite::params![id, launched_by],
            )
            .unwrap();
        }

        let mut launches = store.launches_since(2000);
        launches.sort();
        assert_eq!(
            launches,
            [
                ("b".to_string(), "agent:a".to_string(), 2000),
                ("c".to_string(), "human".to_string(), 3000),
            ]
        );
    }

    /// The ending is recorded by whoever notices it first, and by nobody after that. Several
    /// processes watch the same run — the app's poll, a CLI listing, a trigger's child — and the
    /// announcement hangs off this returning `true`, so a second writer must be told `false`
    /// rather than allowed to overwrite and re-announce.
    #[test]
    fn an_outcome_is_written_once_and_the_first_writer_is_told_so() {
        let store = scratch("outcome");
        let run = store
            .create("solver", Backend::ProcessClaude, "/tmp/work", "go")
            .expect("create");
        assert!(
            store.get("solver", &run.id).expect("get").outcome.is_none(),
            "a running session has no outcome yet"
        );

        let finished = RunOutcome {
            terminal_reason: Some("completed".into()),
            result_head: "Filed three tasks.".into(),
            duration_ms: Some(23_169),
            ..RunOutcome::default()
        };
        assert!(
            store
                .record_outcome("solver", &run.id, &finished)
                .expect("record"),
            "the first writer records it"
        );

        let later = RunOutcome {
            terminal_reason: Some("api_error".into()),
            is_error: true,
            ..RunOutcome::default()
        };
        assert!(
            !store
                .record_outcome("solver", &run.id, &later)
                .expect("record again"),
            "the second writer is refused"
        );

        let stored = store.get("solver", &run.id).expect("get").outcome;
        assert_eq!(stored, Some(finished), "the first outcome is the one kept");

        let listed = store.list("solver");
        assert_eq!(
            listed[0]
                .outcome
                .as_ref()
                .and_then(|o| o.terminal_reason.as_deref()),
            Some("completed"),
        );
    }

    fn pinned(ids: &[&str]) -> crate::llm::PinnedChain {
        crate::llm::PinnedChain {
            entries: ids
                .iter()
                .enumerate()
                .map(|(index, id)| crate::llm::ResolvedBackend {
                    backend: (*id).to_string(),
                    row: index + 1,
                    label: (*id).to_string(),
                    runtime: Backend::HarnessAdi,
                    credential: format!("{id}-login"),
                    model: format!("{id}-model"),
                    context_tokens: 200_000,
                    arguments: Default::default(),
                    limit_rules: Vec::new(),
                    probe: None,
                    replayable: true,
                })
                .collect(),
            missing: Vec::new(),
            at: 0,
        }
    }

    /// The chain is resolved on the first turn and fastened there. Everything downstream of that —
    /// an agent edited mid-conversation, a backend deleted out from under a live chat — depends on
    /// the second write being refused rather than quietly replacing the first.
    #[test]
    fn a_chain_is_pinned_once_and_a_later_resolution_cannot_replace_it() {
        let store = scratch("pin-chain");
        let run = store
            .create("solver", Backend::HarnessAdi, "/tmp/work", "go")
            .expect("create");
        assert!(
            store.get("solver", &run.id).expect("get").chain.is_none(),
            "a session opened without a chain answers on its own backend",
        );

        let first = pinned(&["anthropic", "codex", "glm"]);
        assert!(
            store.pin_chain("solver", &run.id, &first).expect("pin"),
            "the first turn pins it",
        );
        assert!(
            !store
                .pin_chain("solver", &run.id, &pinned(&["glm"]))
                .expect("pin again"),
            "a second resolution is refused, not applied",
        );

        let stored = store
            .get("solver", &run.id)
            .expect("get")
            .chain
            .expect("pinned");
        assert_eq!(
            stored.entries.len(),
            3,
            "the chain the conversation started with is the one it keeps",
        );
        assert_eq!(
            stored.at, 0,
            "a session that has never switched is on row 1"
        );
        assert_eq!(
            stored.current().map(|row| row.backend.as_str()),
            Some("anthropic")
        );
    }

    /// ADI-MONO-177 P1.6: a fresh session has no lease, `set_lease` records one, and the ALTER
    /// TABLE columns survive a round trip through the store the way every other session column
    /// does.
    #[test]
    fn a_fresh_session_has_no_lease_and_set_lease_records_one() {
        let store = scratch("lease");
        let run = store
            .create("solver", Backend::HarnessAdi, "/tmp/work", "go")
            .expect("create");
        assert!(
            store.get("solver", &run.id).expect("get").lease.is_none(),
            "no lease until something sets one — NULL reads as server values only",
        );

        let lease = crate::LeaseRef {
            user: "u-aaa".to_string(),
            names: vec!["CLAUDE_CODE_OAUTH_TOKEN".to_string()],
        };
        assert!(
            store.set_lease("solver", &run.id, &lease).expect("set"),
            "the write touched the row",
        );

        let stored = store
            .get("solver", &run.id)
            .expect("get")
            .lease
            .expect("set");
        assert_eq!(stored, lease);

        // Listing reads it back the same way `get` does.
        let listed = store
            .list("solver")
            .into_iter()
            .find(|r| r.id == run.id)
            .expect("in the listing")
            .lease
            .expect("set");
        assert_eq!(listed, lease);
    }

    /// ADI-MONO-181 P2.6: `with_lease_user` finds every session on a user's lease, across agents,
    /// including one whose agent has since been deleted from the store's own view (it never reads
    /// agent definitions at all, so there is nothing here to simulate that with — the point is
    /// just that the query is `agent, id` across the whole table, not scoped to one).
    #[test]
    fn with_lease_user_finds_every_session_across_agents_and_void_clears_their_cap() {
        let store = scratch("with-lease-user");
        let mine = store
            .create("solver", Backend::HarnessAdi, "/tmp/work", "go")
            .expect("create");
        let also_mine = store
            .create("writer", Backend::HarnessAdi, "/tmp/work", "go")
            .expect("create");
        let someone_elses = store
            .create("solver", Backend::HarnessAdi, "/tmp/work", "go")
            .expect("create");

        let lease = crate::LeaseRef {
            user: "u-aaa".to_string(),
            names: vec!["K".to_string()],
        };
        store.set_lease("solver", &mine.id, &lease).expect("set");
        store
            .set_lease("writer", &also_mine.id, &lease)
            .expect("set");
        store
            .set_lease(
                "solver",
                &someone_elses.id,
                &crate::LeaseRef {
                    user: "u-bbb".to_string(),
                    names: vec!["K".to_string()],
                },
            )
            .expect("set");

        let mut found = store.with_lease_user("u-aaa");
        found.sort();
        let mut expected = vec![
            ("solver".to_string(), mine.id.clone()),
            ("writer".to_string(), also_mine.id.clone()),
        ];
        expected.sort();
        assert_eq!(found, expected);
        assert!(store.with_lease_user("u-nobody").is_empty());

        store
            .conn()
            .unwrap()
            .execute(
                "UPDATE sessions SET lease_cap = 'deadbeef' WHERE agent = 'solver' AND id = ?1",
                rusqlite::params![&mine.id],
            )
            .expect("seed a capability to void");
        let voided = store.void_lease_cap_for_user("u-aaa").expect("void");
        assert_eq!(
            voided, 2,
            "every session on u-aaa's lease, whether or not it had a capability yet"
        );
        assert_eq!(
            store.get("solver", &mine.id).unwrap().lease,
            Some(lease),
            "the lease itself is untouched"
        );
    }

    /// ADI-MONO-182 P3.1: a session with no lease at all never gets a capability — there is
    /// nothing for one to vouch for.
    #[test]
    fn lease_capability_is_none_without_a_lease() {
        let store = scratch("lease-capability-no-lease");
        let run = store
            .create("solver", Backend::HarnessAdi, "/tmp", "go")
            .expect("create");
        assert_eq!(
            store.lease_capability("solver", &run.id).expect("read"),
            None
        );
    }

    /// P3.1's headline: minted once, and the same plaintext handed back on every later call —
    /// across a brand-new `SessionStore` value standing in for a fresh process after an `adi-app`
    /// restart, since nothing here is cached anywhere but the row itself.
    #[test]
    fn lease_capability_mints_once_and_is_stable_across_turns_and_restarts() {
        let store = scratch("lease-capability-stable");
        let run = store
            .create("solver", Backend::HarnessAdi, "/tmp", "go")
            .expect("create");
        let lease = crate::LeaseRef {
            user: "u-aaa".to_string(),
            names: vec!["K".to_string()],
        };
        store.set_lease("solver", &run.id, &lease).expect("set");

        let first = store
            .lease_capability("solver", &run.id)
            .expect("mint")
            .expect("a lease is set");
        let again = store
            .lease_capability("solver", &run.id)
            .expect("read back")
            .expect("still set");
        assert_eq!(
            first, again,
            "the same session, the same capability, every time"
        );

        // A fresh `SessionStore` value against the same files — the same thing a new process
        // opening `sessions.db` after a restart would see.
        let reopened = SessionStore::new(store.dir().to_path_buf());
        assert_eq!(
            reopened
                .lease_capability("solver", &run.id)
                .expect("read after reopening"),
            Some(first),
            "stable across a fresh process, not just a fresh call",
        );
    }

    /// `find_by_lease_cap` is the reverse lookup `Agents::lease_capability_session` uses
    /// (P3.2): given the hash of a presented capability, the
    /// session that minted it — and nothing for a hash no row carries.
    #[test]
    fn find_by_lease_cap_resolves_the_hash_back_to_its_session() {
        let store = scratch("find-by-lease-cap");
        let run = store
            .create("solver", Backend::HarnessAdi, "/tmp", "go")
            .expect("create");
        let lease = crate::LeaseRef {
            user: "u-aaa".to_string(),
            names: vec!["K".to_string()],
        };
        store.set_lease("solver", &run.id, &lease).expect("set");
        let capability = store
            .lease_capability("solver", &run.id)
            .expect("mint")
            .expect("set");

        let hash = lease::capability_hash(&capability);
        assert_eq!(
            store.find_by_lease_cap(&hash),
            Some(("solver".to_string(), run.id.clone()))
        );
        assert_eq!(
            store.find_by_lease_cap(&lease::capability_hash("something-else")),
            None,
            "an unrelated capability resolves nothing"
        );
    }

    /// A revoke (`void_lease_cap_for_user`) clears the plaintext along with the hash, so the next
    /// mint is genuinely fresh — different bytes, a different hash — rather than handing the same,
    /// supposedly-voided capability back out.
    #[test]
    fn lease_capability_is_reminted_with_a_different_value_after_a_revoke() {
        let store = scratch("lease-capability-remint");
        let run = store
            .create("solver", Backend::HarnessAdi, "/tmp", "go")
            .expect("create");
        let lease = crate::LeaseRef {
            user: "u-aaa".to_string(),
            names: vec!["K".to_string()],
        };
        store.set_lease("solver", &run.id, &lease).expect("set");
        let before = store
            .lease_capability("solver", &run.id)
            .expect("mint")
            .expect("set");
        let hash_before = lease::capability_hash(&before);

        store.void_lease_cap_for_user("u-aaa").expect("void");
        assert_eq!(
            store.find_by_lease_cap(&hash_before),
            None,
            "the old capability stops resolving"
        );

        let after = store
            .lease_capability("solver", &run.id)
            .expect("remint")
            .expect("still leased");
        assert_ne!(
            before, after,
            "a genuinely fresh capability, not the same bytes recovered"
        );
        assert_eq!(
            store.find_by_lease_cap(&lease::capability_hash(&after)),
            Some(("solver".to_string(), run.id.clone()))
        );
    }

    /// ADI-MONO-181 P2.8: `note_lease_wait` gates on turn count exactly like `note_idle`, and the
    /// two columns never interfere with each other.
    #[test]
    fn note_lease_wait_announces_once_per_turn_and_is_independent_of_note_idle() {
        let store = scratch("note-lease-wait");
        let run = store
            .create("solver", Backend::HarnessAdi, "/tmp/work", "go")
            .expect("create");

        assert!(store.note_lease_wait("solver", &run.id, 0).expect("first"));
        assert!(
            !store.note_lease_wait("solver", &run.id, 0).expect("repeat"),
            "same turn, no re-announce"
        );
        assert!(
            store
                .note_lease_wait("solver", &run.id, 1)
                .expect("next turn"),
            "a later turn is fresh"
        );

        // `note_idle` on the very same row and turn is unaffected either way.
        assert!(
            store
                .note_idle("solver", &run.id, 1)
                .expect("idle still announces")
        );
    }

    #[test]
    fn moving_along_a_chain_changes_the_row_and_not_the_list() {
        let store = scratch("move-chain");
        let run = store
            .create("solver", Backend::HarnessAdi, "/tmp/work", "go")
            .expect("create");
        assert!(
            !store.move_chain_to("solver", &run.id, 1).expect("move"),
            "a session with no chain has no row to move to",
        );

        store
            .pin_chain("solver", &run.id, &pinned(&["anthropic", "codex", "glm"]))
            .expect("pin");
        assert!(store.move_chain_to("solver", &run.id, 1).expect("move"));

        let stored = store
            .get("solver", &run.id)
            .expect("get")
            .chain
            .expect("pinned");
        assert_eq!(stored.at, 1);
        assert_eq!(
            stored.current().map(|row| row.backend.as_str()),
            Some("codex")
        );
        assert_eq!(
            stored.entries.len(),
            3,
            "the rows above and below it are all still there",
        );

        let listed = store.list("solver");
        assert_eq!(
            listed[0]
                .chain
                .as_ref()
                .and_then(|c| c.current())
                .map(|r| r.backend.as_str()),
            Some("codex"),
            "a listing reads the position too, not just the list",
        );
    }

    #[test]
    fn a_created_session_round_trips_and_lists_newest_first() {
        let store = scratch("crud");
        assert!(store.list("solver").is_empty(), "an unknown agent is empty");
        assert!(store.get("solver", "nope").is_none());

        let first = store
            .create("solver", Backend::HarnessAdi, "/tmp/work", "first task")
            .expect("create");
        let second = store
            .create(
                "solver",
                Backend::ProcessClaude,
                "/tmp/other",
                "second task",
            )
            .expect("create");
        assert_ne!(first.id, second.id, "each session gets its own id");

        let got = store.get("solver", &first.id).expect("get");
        assert_eq!(got.agent, "solver");
        assert_eq!(got.backend, Backend::HarnessAdi);
        assert_eq!(got.cwd, PathBuf::from("/tmp/work"));
        assert_eq!(got.message, "first task");
        assert!(got.started_at > 0);
        assert!(got.last_activity >= got.started_at);
        assert!(!got.hidden);
        assert!(got.runner_state.is_none());

        let listed = store.list("solver");
        assert_eq!(listed.len(), 2);
        assert_eq!(listed[0].id, second.id, "newest first");
        assert_eq!(listed[1].id, first.id);
        assert_eq!(listed[0].message, "second task");

        assert!(store.list("other").is_empty());
        assert!(store.get("other", &first.id).is_none());
        assert_eq!(store.agents(), ["solver"]);

        let _ = std::fs::remove_dir_all(store.dir());
    }

    /// The bug the backend-as-a-column exists to fix: two sessions of one agent run by *different*
    /// engines sit side by side, and nothing about the backend decides where they are found.
    /// Re-pointing the agent at another engine cannot make either disappear.
    #[test]
    fn changing_the_backend_cannot_lose_a_session() {
        let store = scratch("backends");
        let harness = store
            .create("solver", Backend::HarnessClaudeSdk, "/tmp", "under harness")
            .expect("create");
        let process = store
            .create("solver", Backend::ProcessCodex, "/tmp", "under process")
            .expect("create");

        let listed = store.list("solver");
        assert_eq!(listed.len(), 2, "both engines' sessions are one history");
        assert_eq!(
            store.get("solver", &harness.id).map(|s| s.backend),
            Some(Backend::HarnessClaudeSdk),
        );
        assert_eq!(
            store.get("solver", &process.id).map(|s| s.backend),
            Some(Backend::ProcessCodex),
        );

        assert!(store.db_path().is_file());
        assert!(!store.dir().join("harness").exists());
        assert!(!store.dir().join("process").exists());
        assert_eq!(
            store.log_path("solver", &harness.id),
            store
                .dir()
                .join("solver")
                .join(format!("{}.log", harness.id)),
        );

        let _ = std::fs::remove_dir_all(store.dir());
    }

    #[test]
    fn hiding_a_session_only_flags_it() {
        let store = scratch("hidden");
        let now = now_ms();
        let id = format!("{:013}-0001", now - 3_600_000);
        seed(&store, "talker", &id, "some task");
        let spoke = now - 1_800_000;
        store
            .append_turn(
                "talker",
                &id,
                Turn {
                    at: spoke,
                    ..user_turn("said then")
                },
            )
            .expect("append");

        let before = store.get("talker", &id).expect("listed");
        assert!(!before.hidden, "a session nobody hid is not hidden");
        assert_eq!(before.last_activity, spoke);

        assert!(
            store.set_hidden("talker", &id, true).expect("hide"),
            "an existing session is there to flag",
        );
        let hidden = store.get("talker", &id).expect("still listed");
        assert!(hidden.hidden, "the flag round-trips");
        assert_eq!(hidden.message, before.message, "the task is not lost");
        assert_eq!(hidden.started_at, before.started_at);
        assert_eq!(
            hidden.last_activity, before.last_activity,
            "hiding is not activity",
        );
        assert_eq!(store.list("talker").len(), 1, "and it is still listed");

        assert!(store.set_hidden("talker", &id, false).expect("unhide"));
        assert!(!store.get("talker", &id).expect("listed").hidden);
        assert!(
            !store
                .set_hidden("talker", "0000000000001-0000", true)
                .expect("absent"),
            "a session that isn't there is nothing to flag",
        );

        let _ = std::fs::remove_dir_all(store.dir());
    }

    /// Starring is the same kind of flag as hiding — it round-trips, it loses nothing, and it is not
    /// activity — and it is independent of hiding, which is the pair a view has to be able to read
    /// apart.
    #[test]
    fn starring_a_session_only_flags_it() {
        let store = scratch("starred");
        let now = now_ms();
        let id = format!("{:013}-0001", now - 3_600_000);
        seed(&store, "talker", &id, "some task");
        let spoke = now - 1_800_000;
        store
            .append_turn(
                "talker",
                &id,
                Turn {
                    at: spoke,
                    ..user_turn("said then")
                },
            )
            .expect("append");

        let before = store.get("talker", &id).expect("listed");
        assert!(!before.starred, "a session nobody starred is not starred");

        assert!(
            store.set_starred("talker", &id, true).expect("star"),
            "an existing session is there to flag",
        );
        let starred = store.get("talker", &id).expect("still listed");
        assert!(starred.starred, "the flag round-trips");
        assert_eq!(starred.message, before.message, "the task is not lost");
        assert_eq!(
            starred.last_activity, before.last_activity,
            "starring is not activity",
        );
        assert!(!starred.hidden, "and it says nothing about hiding");

        // The two flags are orthogonal: a conversation can be put away *and* kept.
        store.set_hidden("talker", &id, true).expect("hide");
        let both = store.get("talker", &id).expect("listed");
        assert!(both.hidden && both.starred, "neither flag clears the other");

        assert!(store.set_starred("talker", &id, false).expect("unstar"));
        let unstarred = store.get("talker", &id).expect("listed");
        assert!(!unstarred.starred);
        assert!(unstarred.hidden, "unstarring left the other flag alone");
        assert!(
            !store
                .set_starred("talker", "0000000000001-0000", true)
                .expect("absent"),
            "a session that isn't there is nothing to flag",
        );

        let _ = std::fs::remove_dir_all(store.dir());
    }

    /// A store written before `starred` existed reads back with it, and can be starred.
    ///
    /// This is the case [`SCHEMA`](db) cannot reach and [`MIGRATIONS`](db) exists for. Every machine
    /// already has this table, so `CREATE TABLE IF NOT EXISTS` is a no-op there — a column added only
    /// to the schema would arrive on new stores and nowhere else, and the first `SELECT` naming it
    /// would then fail *every listing at once* on exactly the machines that have history to lose.
    #[test]
    fn a_store_written_before_the_column_reads_back_with_it() {
        let store = scratch("pre-star");
        std::fs::create_dir_all(store.dir()).expect("root");
        // The `sessions` table exactly as it stood before this change, written straight to the file
        // so nothing in the current schema can help it.
        rusqlite::Connection::open(store.db_path())
            .expect("open")
            .execute_batch(
                "CREATE TABLE sessions (
                     agent TEXT NOT NULL, id TEXT NOT NULL, backend TEXT NOT NULL DEFAULT '',
                     cwd TEXT NOT NULL DEFAULT '', message TEXT NOT NULL DEFAULT '',
                     started_at INTEGER NOT NULL DEFAULT 0,
                     last_activity INTEGER NOT NULL DEFAULT 0,
                     hidden INTEGER NOT NULL DEFAULT 0,
                     runner_state TEXT, outcome TEXT, tool_help TEXT, runner TEXT,
                     PRIMARY KEY (agent, id));
                 INSERT INTO sessions (agent, id, message, started_at, last_activity)
                   VALUES ('solver', '1750000000000-0001', 'an old chat', 1, 1);",
            )
            .expect("the old schema");

        let listed = store.list("solver");
        assert_eq!(listed.len(), 1, "the old row is still listed");
        assert_eq!(listed[0].message, "an old chat");
        assert!(!listed[0].starred, "a row nobody could have starred is not");

        assert!(
            store
                .set_starred("solver", &listed[0].id, true)
                .expect("star")
        );
        assert!(store.get("solver", &listed[0].id).expect("get").starred);

        db::forget_connections();
        let _ = std::fs::remove_dir_all(store.dir());
    }

    /// The cap sweeps by age, and a star is the one thing that exempts a *finished* session from it.
    /// Without this, starring a conversation would be undone days later by an unrelated launch —
    /// which is exactly the loss the mark exists to prevent.
    #[test]
    fn pruning_keeps_a_starred_session_however_old() {
        let store = scratch("prune-starred");
        // Two past the cap, so the two oldest are what ages out. Ids carry their own start time, so
        // seeding them in order is what makes one of them the oldest.
        for i in 0..MAX_SESSIONS + 2 {
            seed(
                &store,
                "solver",
                &format!("{:013}-0001", 1_000_000 + i),
                "task",
            );
        }
        let oldest = format!("{:013}-0001", 1_000_000);
        let next_oldest = format!("{:013}-0001", 1_000_001);
        store.set_starred("solver", &oldest, true).expect("star");

        let removed = store.prune_old("solver", |_| false);
        assert_eq!(removed, 1, "only the unstarred one aged out");
        assert!(
            store.get("solver", &oldest).is_some(),
            "the starred one stayed"
        );
        assert!(
            store.get("solver", &next_oldest).is_none(),
            "the other did not"
        );

        store.set_starred("solver", &oldest, false).expect("unstar");
        assert_eq!(store.prune_old("solver", |_| false), 1);
        assert!(store.get("solver", &oldest).is_none());

        let _ = std::fs::remove_dir_all(store.dir());
    }

    /// Deleting a conversation deletes what it asked, so one that still waits for an answer has to
    /// stay. Once it has its answer, it ages out like any other.
    #[test]
    fn pruning_keeps_a_session_until_its_question_is_answered() {
        let store = scratch("prune-asked");
        for i in 0..MAX_SESSIONS + 2 {
            seed(
                &store,
                "solver",
                &format!("{:013}-0001", 1_000_000 + i),
                "task",
            );
        }
        let oldest = format!("{:013}-0001", 1_000_000);
        let ask = store
            .ask(
                "solver",
                &oldest,
                &AskRequest {
                    questions: vec![Question {
                        header: String::new(),
                        question: "which one?".into(),
                        options: Vec::new(),
                        multi_select: false,
                    }],
                    ..AskRequest::default()
                },
            )
            .expect("ask");

        assert_eq!(store.prune_old("solver", |_| false), 1, "only the other");
        assert_eq!(
            store.pending_question("solver", &oldest).map(|a| a.id),
            Some(ask.id)
        );

        let answer = Answer {
            at: now_ms(),
            by: AnsweredBy::Human,
            replies: vec!["that one".into()],
        };
        store
            .resolve_question("solver", &oldest, None, &answer)
            .expect("answer")
            .expect("it was waiting");
        assert_eq!(store.prune_old("solver", |_| false), 1);
        assert!(store.get("solver", &oldest).is_none());

        let _ = std::fs::remove_dir_all(store.dir());
    }

    /// Activity is the last thing *said*, not the clock the session started on — that is what makes
    /// a long, quiet conversation sort below one answered a minute ago — and it never precedes the
    /// start.
    #[test]
    fn activity_is_the_last_turn_but_never_precedes_the_start() {
        let store = scratch("activity");
        let now = now_ms();

        // Started an hour ago, spoke a minute ago: it must read as active a minute ago.
        let quiet = format!("{:013}-0001", now - 3_600_000);
        seed(&store, "talker", &quiet, "old but busy");
        let spoke = now - 60_000;
        store
            .append_turn(
                "talker",
                &quiet,
                Turn {
                    at: spoke,
                    ..user_turn("still here")
                },
            )
            .expect("append");

        // An id claiming to start in an hour: what it said is already older than that.
        let future = format!("{:013}-0002", now + 3_600_000);
        seed(&store, "talker", &future, "from the future");
        store
            .append_turn(
                "talker",
                &future,
                Turn {
                    at: now,
                    ..user_turn("said now")
                },
            )
            .expect("append");

        let busy = store.get("talker", &quiet).expect("listed");
        assert_eq!(busy.started_at, now - 3_600_000, "start comes from the id");
        assert_eq!(
            busy.last_activity, spoke,
            "activity is the turn's own moment"
        );

        let odd = store.get("talker", &future).expect("listed");
        assert_eq!(
            odd.last_activity, odd.started_at,
            "a turn older than the start never drags activity backwards",
        );

        let _ = std::fs::remove_dir_all(store.dir());
    }

    /// Only a launch has silence to break. For anything else a renewal would send a conversation
    /// that said nothing to the top of the rail.
    #[test]
    fn a_renewal_moves_only_a_launch_and_never_backwards() {
        let store = scratch("renewal");
        let now = now_ms();
        let id = format!("{:013}-0001", now - 3_600_000);
        seed(&store, "talker", &id, "go");
        let activity = || store.get("talker", &id).expect("record").last_activity;

        assert!(!store.renew_launching("talker", &id).expect("not marked"));
        assert_eq!(activity(), now - 3_600_000);

        store.mark_launching("talker", &id).expect("mark");
        assert!(store.renew_launching("talker", &id).expect("marked"));
        assert!(activity() >= now);

        let ahead = Turn {
            at: now + 3_600_000,
            ..user_turn("from a clock that was set back since")
        };
        store.append_turn("talker", &id, ahead).expect("append");
        assert!(store.renew_launching("talker", &id).expect("marked"));
        assert_eq!(activity(), now + 3_600_000);

        store.delete("talker", &id).expect("delete");
        assert!(!store.renew_launching("talker", &id).expect("gone"));

        let _ = std::fs::remove_dir_all(store.dir());
    }

    /// The regression this column exists for: everything a session *writes* while it works — its
    /// log, its queue, whatever sidecar a runner spools — leaves the rail's ordering alone. Only a
    /// turn moves it, so a chat cannot jump to the top for having been read, spooled into, or hidden.
    #[test]
    fn only_a_turn_counts_as_activity() {
        let store = scratch("only-turns");
        let now = now_ms();
        let dir = store.agent_dir("talker");
        let id = format!("{:013}-0001", now - 3_600_000);
        seed(&store, "talker", &id, "answered a while back");
        let answered = now - 1_800_000;
        store
            .append_turn(
                "talker",
                &id,
                Turn {
                    at: answered,
                    ..user_turn("what is it")
                },
            )
            .expect("append");

        std::fs::write(record::log_path(&dir, &id), "the engine spooling").unwrap();
        std::fs::write(dir.join(format!("{id}.invented-later")), "a runner's own").unwrap();
        store
            .enqueue("talker", &id, "waiting", &[], &[], QueueMode::Regular)
            .expect("enqueue");
        store.set_hidden("talker", &id, true).expect("hide");
        store
            .set_runner_state("talker", &id, serde_json::json!({ "pid": 4711 }))
            .expect("park state");

        assert_eq!(
            store.get("talker", &id).expect("listed").last_activity,
            answered,
            "none of that is the conversation saying anything",
        );

        store
            .append_turn(
                "talker",
                &id,
                Turn {
                    at: now,
                    ..user_turn("still there?")
                },
            )
            .expect("append");
        assert_eq!(store.get("talker", &id).expect("listed").last_activity, now);

        let _ = std::fs::remove_dir_all(store.dir());
    }

    /// Deleting takes *everything* a session owns — its row, its messages, and its files, including
    /// a sidecar this module has never heard of, which is the whole reason the file sweep goes by
    /// prefix — and nothing of its neighbour's.
    #[test]
    fn deleting_a_session_leaves_none_of_its_files_and_all_of_its_neighbours() {
        let store = scratch("delete");
        let doomed = store
            .create("chat", Backend::HarnessAdi, "/tmp", "goes")
            .expect("create");
        let keeper = store
            .create("chat", Backend::HarnessAdi, "/tmp", "stays")
            .expect("create");
        let dir = store.agent_dir("chat");
        for id in [&doomed.id, &keeper.id] {
            std::fs::write(record::log_path(&dir, id), "output").unwrap();
            // A sidecar invented by some runner: swept by prefix, unknown to this module.
            std::fs::write(dir.join(format!("{id}.invented-later")), "{}\n").unwrap();
            store
                .append_turn("chat", id, user_turn("said"))
                .expect("append");
        }
        store
            .enqueue("chat", &doomed.id, "waiting", &[], &[], QueueMode::Regular)
            .expect("enqueue");

        assert!(store.delete("chat", &doomed.id).expect("delete"));
        for path in [
            record::log_path(&dir, &doomed.id),
            dir.join(format!("{}.invented-later", doomed.id)),
        ] {
            assert!(!path.exists(), "{} survived the delete", path.display());
        }
        assert!(store.get("chat", &doomed.id).is_none());
        assert!(
            store.turns("chat", &doomed.id).is_empty()
                && store.queued("chat", &doomed.id).is_empty(),
            "its messages cascade off the row",
        );

        let left = store.list("chat");
        assert_eq!(left.len(), 1);
        assert_eq!(left[0].id, keeper.id);
        assert!(dir.join(format!("{}.invented-later", keeper.id)).exists());
        assert_eq!(store.turns("chat", &keeper.id).len(), 1);

        assert!(!store.delete("chat", &doomed.id).expect("delete again"));

        let _ = std::fs::remove_dir_all(store.dir());
    }

    /// Pruning keeps the newest, sweeps the rest — and never touches one the caller says is still
    /// running, however old it is.
    #[test]
    fn pruning_keeps_the_newest_and_spares_whatever_is_still_live() {
        let store = scratch("prune");
        let dir = store.agent_dir("busy");
        let base = now_ms() - 10_000_000;
        let ids: Vec<String> = (0..MAX_SESSIONS + 5)
            .map(|n| {
                let id = format!("{:013}-{n:04}", base + n as u64);
                seed(&store, "busy", &id, "task");
                std::fs::write(record::log_path(&dir, &id), "output").unwrap();
                id
            })
            .collect();
        assert_eq!(store.list("busy").len(), MAX_SESSIONS + 5);

        let store_small = scratch("prune-small");
        seed(&store_small, "busy", "0000000000001-0000", "task");
        assert_eq!(store_small.prune_old("busy", |_| false), 0);
        let _ = std::fs::remove_dir_all(store_small.dir());

        let oldest = ids[0].clone();
        let removed = store.prune_old("busy", |s| s.id == oldest);
        assert_eq!(removed, 4, "five over the cap, one of them alive");
        let left = store.list("busy");
        assert_eq!(left.len(), MAX_SESSIONS + 1);
        assert!(
            left.iter().any(|s| s.id == oldest),
            "a live session is never pruned",
        );
        assert!(
            left.iter().any(|s| s.id == ids[MAX_SESSIONS + 4]),
            "the newest is kept",
        );
        for id in &ids[1..5] {
            assert!(store.get("busy", id).is_none(), "{id} should be gone");
            assert!(!record::log_path(&dir, id).exists());
        }

        assert_eq!(store.prune_old("busy", |_| false), 1);
        assert_eq!(store.list("busy").len(), MAX_SESSIONS);

        let _ = std::fs::remove_dir_all(store.dir());
    }

    /// What a power cut costs comes down to which commits are synced. A test cannot cut the power,
    /// so triggers note the level in force at each write, which SQLite does not let change before
    /// that write is committed. A change has to be synced by the time its event is relayed, or the
    /// outbox id it used can be given out again, and a message by the time its sender is told it is
    /// queued. The relay's own delete must not be, because the shared log may not have the event on
    /// disk yet.
    #[test]
    fn a_change_is_synced_and_the_relay_after_it_is_not() {
        let store = scratch("synced");
        let config = adi_config::Config::with_root(store.dir());
        let id = store
            .create("solver", Backend::HarnessAdi, "/tmp", "go")
            .expect("create")
            .id;
        let conn = store.conn().expect("open");
        conn.execute_batch(
            "CREATE TEMP TABLE noted (verb TEXT NOT NULL, level INTEGER NOT NULL);
             CREATE TEMP TRIGGER announced AFTER INSERT ON main.event_outbox BEGIN
                 INSERT INTO noted SELECT 'announced', synchronous FROM pragma_synchronous;
             END;
             CREATE TEMP TRIGGER queued AFTER INSERT ON main.queue BEGIN
                 INSERT INTO noted SELECT 'queued', synchronous FROM pragma_synchronous;
             END;
             CREATE TEMP TRIGGER relayed AFTER DELETE ON main.event_outbox BEGIN
                 INSERT INTO noted SELECT 'relayed', synchronous FROM pragma_synchronous;
             END;",
        )
        .expect("note the levels");
        let event = || {
            Ok(Some(adi_events::EventRecord {
                name: "adi.test.noted".into(),
                payload: "{}".into(),
                emitted_at: 0,
            }))
        };

        // The first relay fails, and has to leave the connection as a finished one does.
        let log = adi_events::Events::with_config(config.clone()).dir();
        std::fs::write(&log, "not a directory").expect("block the shared log");
        store
            .with_outbox(|| Ok((store.note_idle("solver", &id, 1)?, event()?)))
            .expect("change a row");
        store
            .relay_pending_events(&config)
            .expect_err("the shared log is blocked");
        std::fs::remove_file(&log).expect("unblock the shared log");

        let ask = AskRequest {
            questions: vec![Question {
                header: String::new(),
                question: "which one?".into(),
                options: Vec::new(),
                multi_select: false,
            }],
            ..AskRequest::default()
        };
        store
            .ask_with_outbox("solver", &id, &ask, |_| event())
            .expect("ask");
        store.relay_pending_events(&config).expect("relay");
        let answer = Answer {
            at: now_ms(),
            by: AnsweredBy::Human,
            replies: vec!["that one".into()],
        };
        store
            .resolve_question_with_outbox("solver", &id, None, &answer, |_| event())
            .expect("answer")
            .expect("it was waiting");
        let goal = store
            .create_goal("solver", &id, "ship it", SetBy::Human)
            .expect("set a goal");
        store
            .close_goal_with_outbox(&goal.id, GoalState::Met, "", |_| event())
            .expect("close it");
        store.relay_pending_events(&config).expect("relay");
        store
            .enqueue("solver", &id, "and then", &[], &[], QueueMode::Regular)
            .expect("queue a message");

        let levels = conn
            .prepare("SELECT verb, level, COUNT(*) FROM noted GROUP BY verb, level")
            .and_then(|mut stmt| {
                stmt.query_map([], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))?
                    .collect::<rusqlite::Result<Vec<(String, u8, u8)>>>()
            })
            .expect("read the levels");
        // As `pragma synchronous` answers: 1 is NORMAL, 2 is FULL.
        assert_eq!(
            levels,
            [
                ("announced".into(), 2, 4),
                ("queued".into(), 2, 1),
                ("relayed".into(), 1, 4),
            ]
        );

        drop(conn);
        db::forget_connections();
        let _ = std::fs::remove_dir_all(store.dir());
    }

    /// The numbers start over with an empty queue. So what somebody types after a Stop can have the
    /// number of a message that is about to be taken back.
    #[test]
    fn only_the_message_that_was_queued_is_taken_back() {
        let store = scratch("take-back");
        let conv = store
            .create("chat", Backend::HarnessAdi, "/tmp", "a chat")
            .expect("create")
            .id;
        let queue = |text: &str| {
            store
                .enqueue_row("chat", &conv, &QueuedMessage::text(text))
                .expect("enqueue")
        };
        let (seq, _) = queue("time is up");
        store.clear_queue("chat", &conv).expect("clear");
        assert_eq!(queue("never mind"), (seq, 1));

        let take_back = |text| store.drop_queue_row("chat", &conv, seq, text);
        take_back("time is up").expect("take back");
        assert_eq!(texts(store.queued("chat", &conv)), ["never mind"]);
        take_back("never mind").expect("take back");
        assert_eq!(store.queue_len("chat", &conv), 0);
        let _ = std::fs::remove_dir_all(store.dir());
    }

    #[test]
    fn the_queue_is_per_session_and_answered_in_order() {
        let store = scratch("queue");
        let a = store
            .create("chat", Backend::HarnessAdi, "/tmp", "first chat")
            .expect("create");
        let b = store
            .create("chat", Backend::HarnessAdi, "/tmp", "second chat")
            .expect("create");

        assert_eq!(store.queue_len("chat", &a.id), 0);
        assert!(store.dequeue("chat", &a.id).expect("dequeue").is_none());

        assert_eq!(
            store
                .enqueue("chat", &a.id, "one", &[], &[], QueueMode::Regular)
                .expect("enqueue"),
            1
        );
        assert_eq!(
            store
                .enqueue("chat", &a.id, "two", &[], &[], QueueMode::Regular)
                .expect("enqueue"),
            2
        );
        assert_eq!(
            store
                .enqueue("chat", &b.id, "elsewhere", &[], &[], QueueMode::Regular)
                .expect("enqueue"),
            1
        );
        assert_eq!(store.queue_len("chat", &a.id), 2);
        assert_eq!(texts(store.queued("chat", &a.id)), ["one", "two"]);
        assert_eq!(
            texts(store.queued("chat", &b.id)),
            ["elsewhere"],
            "one session's queue is not another's",
        );

        assert_eq!(
            store
                .dequeue("chat", &a.id)
                .expect("dequeue")
                .map(|m| m.text)
                .as_deref(),
            Some("one"),
        );
        assert_eq!(texts(store.queued("chat", &a.id)), ["two"]);

        assert_eq!(
            store
                .enqueue("chat", &a.id, "three", &[], &[], QueueMode::Regular)
                .expect("enqueue"),
            2
        );
        assert!(store.unqueue("chat", &a.id, 0).expect("unqueue"));
        assert_eq!(texts(store.queued("chat", &a.id)), ["three"]);
        assert!(!store.unqueue("chat", &a.id, 9).expect("past the end"));

        store.clear_queue("chat", &a.id).expect("clear");
        assert_eq!(store.queue_len("chat", &a.id), 0);
        assert_eq!(
            texts(store.queued("chat", &b.id)),
            ["elsewhere"],
            "clearing one queue leaves the other",
        );

        let _ = std::fs::remove_dir_all(store.dir());
    }

    /// A turn that has just ended is asked everything that waited behind it at once, in the order
    /// it was typed — asap or regular, because by then both are simply due — and one session's
    /// batch never reaches into another's queue.
    #[test]
    fn a_finished_turn_takes_the_whole_line_in_order() {
        let store = scratch("dequeue-batch");
        let a = store
            .create("chat", Backend::HarnessAdi, "/tmp", "first chat")
            .expect("create");
        let b = store
            .create("chat", Backend::HarnessAdi, "/tmp", "second chat")
            .expect("create");
        assert!(
            store
                .dequeue_batch("chat", &a.id)
                .expect("batch")
                .is_empty(),
            "nothing waiting is an empty batch, not an error"
        );

        for (text, mode) in [
            ("one", QueueMode::Regular),
            ("two", QueueMode::Asap),
            ("three", QueueMode::Regular),
        ] {
            store
                .enqueue("chat", &a.id, text, &[], &[], mode)
                .expect("enqueue");
        }
        store
            .enqueue("chat", &b.id, "elsewhere", &[], &[], QueueMode::Regular)
            .expect("enqueue");

        let batch = store.dequeue_batch("chat", &a.id).expect("batch");
        assert_eq!(texts(batch.clone()), ["one", "two", "three"]);
        assert_eq!(
            batch[1].mode,
            QueueMode::Asap,
            "each keeps what it was queued as"
        );
        assert_eq!(
            store.queue_len("chat", &a.id),
            0,
            "and all of them have left"
        );
        assert_eq!(
            texts(store.queued("chat", &b.id)),
            ["elsewhere"],
            "one session's batch is not another's",
        );

        let _ = std::fs::remove_dir_all(store.dir());
    }

    /// The budget is where a batch stops, never a reason to refuse or reorder: the head goes
    /// whatever it weighs, and what does not fit behind it keeps its place for the next turn.
    #[test]
    fn a_batch_stops_at_its_budget_and_leaves_the_rest_queued_in_order() {
        let store = scratch("dequeue-batch-budget");
        let session = store
            .create("chat", Backend::HarnessAdi, "/tmp", "start")
            .expect("create");
        let id = &session.id;
        let big = "x".repeat(queue::BATCH_BYTES);
        for text in [big.as_str(), "small", big.as_str(), "after", "last"] {
            store
                .enqueue("chat", id, text, &[], &[], QueueMode::Regular)
                .expect("enqueue");
        }

        let first = store.dequeue_batch("chat", id).expect("batch");
        assert_eq!(
            first.len(),
            1,
            "a message over the budget still goes, alone"
        );
        assert_eq!(first[0].text.len(), queue::BATCH_BYTES);

        let second = store.dequeue_batch("chat", id).expect("batch");
        assert_eq!(
            texts(second),
            ["small"],
            "the batch ends at the message that would not fit, rather than skipping past it"
        );

        let third = store.dequeue_batch("chat", id).expect("batch");
        assert_eq!(third.len(), 1, "which then heads its own batch");
        assert_eq!(
            texts(store.dequeue_batch("chat", id).expect("batch")),
            ["after", "last"]
        );
        assert_eq!(store.queue_len("chat", id), 0);

        let _ = std::fs::remove_dir_all(store.dir());
    }

    /// Half of it would be a message that is nowhere, or a question which nobody is about to answer.
    #[test]
    fn a_turn_begins_with_everything_that_waited_or_not_at_all() {
        let store = scratch("begin-turn");
        let session = store
            .create("chat", Backend::HarnessAdi, "/tmp", "start")
            .expect("create");
        let id = &session.id;
        let begin = |opening: Opening<'_>| store.begin_turn("chat", id, opening);
        let marked = || store.get("chat", id).expect("there").launching;
        assert!(begin(Opening::Queue).expect("nothing waits").is_empty());
        assert!(!marked());

        let stamp = [crate::marker::Marker::GoalCheck { open: 1 }];
        store
            .enqueue("chat", id, "one", &[], &stamp, QueueMode::Regular)
            .expect("enqueue");
        store
            .enqueue("chat", id, "two", &[], &[], QueueMode::Asap)
            .expect("enqueue");
        let sql = rusqlite::Connection::open(store.db_path()).expect("open");
        // Room for the first of the two, so that there is something to take back.
        sql.execute_batch(
            "CREATE TRIGGER full BEFORE INSERT ON turns WHEN NEW.seq = 1 BEGIN
                 SELECT RAISE(ABORT, 'no room for it');
             END;",
        )
        .expect("fill the disk");
        let refused = begin(Opening::Queue).expect_err("not recorded");
        assert!(refused.to_string().contains("no room for it"), "{refused}");
        assert_eq!(texts(store.queued("chat", id)), ["one", "two"]);
        assert_eq!(store.turn_count("chat", id), 0);
        assert!(!marked());

        sql.execute_batch("DROP TRIGGER full;").expect("room again");
        let asked = begin(Opening::Queue).expect("begin");
        assert_eq!(texts(asked), ["one", "two"]);
        assert_eq!(store.queue_len("chat", id), 0);
        assert!(marked());
        let turns = store.turns("chat", id);
        let recorded: Vec<_> = turns
            .iter()
            .map(|turn| (turn.role.as_str(), turn.text.as_str(), &turn.markers[..]))
            .collect();
        assert_eq!(
            recorded,
            [(ROLE_USER, "one", &stamp[..]), (ROLE_USER, "two", &[])]
        );

        let own = QueuedMessage::text("three");
        assert!(matches!(
            store.begin_turn("chat", "nobody", Opening::Own(&own)),
            Err(Error::NotFound(_))
        ));

        let _ = std::fs::remove_dir_all(store.dir());
    }

    /// A turn that hears something mid-answer has no launch to write the message down for it, so
    /// taking it *is* asking it: the message leaves the queue and enters the transcript together, or
    /// neither happens and it is offered again. Only an **asap** message is there to be taken — the
    /// test below this one is the flip side of the same door.
    #[test]
    fn a_message_taken_by_a_running_turn_is_asked_in_the_same_breath() {
        let store = scratch("take-queued");
        let session = store
            .create("chat", Backend::HarnessAdi, "/tmp", "start on the parser")
            .expect("create");
        let id = &session.id;
        store
            .append_turn("chat", id, user_turn("start on the parser"))
            .expect("the opening question");

        assert!(
            store
                .take_queued_as_turn("chat", id)
                .expect("empty")
                .is_none(),
            "nothing waiting is not an error",
        );

        store
            .enqueue("chat", id, "also handle CRLF", &[], &[], QueueMode::Asap)
            .expect("enqueue");
        store
            .enqueue("chat", id, "and add a test", &[], &[], QueueMode::Asap)
            .expect("enqueue");
        assert_eq!(
            store
                .take_queued_as_turn("chat", id)
                .expect("take")
                .map(|m| m.text)
                .as_deref(),
            Some("also handle CRLF"),
        );

        let turns = store.turns("chat", id);
        assert_eq!(
            turns.iter().map(|t| t.text.as_str()).collect::<Vec<_>>(),
            ["start on the parser", "also handle CRLF"],
            "the message it heard is a question it was asked",
        );
        assert!(turns.iter().all(|t| t.role == "user" && !t.queued));
        assert_eq!(
            texts(store.queued("chat", id)),
            ["and add a test"],
            "only the head was taken; the rest is still waiting",
        );

        // A session deleted out from under a running turn takes the message with it rather than
        // recording a turn nothing lists — and says so, instead of losing it silently.
        store.delete("chat", id).expect("delete");
        assert!(matches!(
            store.take_queued_as_turn("chat", id),
            Err(Error::NotFound(_)) | Ok(None)
        ));

        let _ = std::fs::remove_dir_all(store.dir());
    }

    /// The flip side of the test above: a regular message means "when the chat ends", so the
    /// mid-turn door must not touch it. A queue holding nothing but regular messages answers `None`
    /// from that door — not the oldest one anyway — and every message is still exactly where it was.
    #[test]
    fn a_mid_turn_take_leaves_every_regular_message_alone() {
        let store = scratch("take-queued-regular");
        let session = store
            .create("chat", Backend::HarnessAdi, "/tmp", "start on the parser")
            .expect("create");
        let id = &session.id;
        store
            .append_turn("chat", id, user_turn("start on the parser"))
            .expect("the opening question");

        store
            .enqueue("chat", id, "also handle CRLF", &[], &[], QueueMode::Regular)
            .expect("enqueue");
        store
            .enqueue("chat", id, "and add a test", &[], &[], QueueMode::Regular)
            .expect("enqueue");

        assert!(
            store
                .take_queued_as_turn("chat", id)
                .expect("take")
                .is_none(),
            "a queue of nothing but regular messages has no asap message to take",
        );
        assert_eq!(
            texts(store.queued("chat", id)),
            ["also handle CRLF", "and add a test"],
            "neither message moved",
        );
        assert_eq!(store.turns("chat", id).len(), 1, "and neither was asked",);

        let _ = std::fs::remove_dir_all(store.dir());
    }

    /// The whole point of asap: it overtakes whatever regular messages are already waiting, however
    /// long they have been there, and the regular ones keep their own relative order behind it.
    #[test]
    fn an_asap_message_overtakes_the_regular_ones_ahead_of_it() {
        let store = scratch("take-queued-overtake");
        let session = store
            .create("chat", Backend::HarnessAdi, "/tmp", "start on the parser")
            .expect("create");
        let id = &session.id;
        store
            .append_turn("chat", id, user_turn("start on the parser"))
            .expect("the opening question");

        store
            .enqueue("chat", id, "first, regular", &[], &[], QueueMode::Regular)
            .expect("enqueue");
        store
            .enqueue("chat", id, "second, regular", &[], &[], QueueMode::Regular)
            .expect("enqueue");
        store
            .enqueue(
                "chat",
                id,
                "urgent — stop and look",
                &[],
                &[],
                QueueMode::Asap,
            )
            .expect("enqueue");

        assert_eq!(
            store
                .take_queued_as_turn("chat", id)
                .expect("take")
                .map(|m| m.text)
                .as_deref(),
            Some("urgent — stop and look"),
            "asap overtakes both regulars, whatever order they were typed in",
        );
        assert_eq!(
            texts(store.queued("chat", id)),
            ["first, regular", "second, regular"],
            "the regulars are undisturbed, and still in their own order",
        );
        assert!(
            store
                .take_queued_as_turn("chat", id)
                .expect("take again")
                .is_none(),
            "nothing left asap to take",
        );

        let _ = std::fs::remove_dir_all(store.dir());
    }

    /// A row filed before `mode` existed reads back as `Regular` — the same forgiving rule the
    /// images and marker columns keep, and for the same reason: an old queued message meant "when
    /// the chat ends" long before there was a second thing it could mean.
    #[test]
    fn a_queued_row_with_no_mode_column_reads_as_regular() {
        let store = scratch("queue-pre-mode");
        let session = store
            .create("chat", Backend::HarnessAdi, "/tmp", "go")
            .expect("create");
        let id = &session.id;
        // Written the way a pre-`mode` build wrote it: no `mode` column in the statement at all.
        db::conn(&store.db_path())
            .expect("conn")
            .execute(
                "INSERT INTO queue (agent, session, seq, message) VALUES ('chat', ?1, 0, 'old one')",
                [id],
            )
            .expect("insert");

        assert_eq!(
            store.queued("chat", id),
            vec![QueuedMessage {
                text: "old one".to_string(),
                mode: QueueMode::Regular,
                ..QueuedMessage::default()
            }],
            "an old row with nothing in `mode` is a regular message",
        );
        assert!(
            store
                .take_queued_as_turn("chat", id)
                .expect("take")
                .is_none(),
            "and the mid-turn door still will not touch it",
        );

        let _ = std::fs::remove_dir_all(store.dir());
    }

    /// The store owns a session's turns, so a reader asks it — not a runner — for the conversation:
    /// what was recorded, what is being said now, and what is still waiting. Only the first of those
    /// is durable.
    #[test]
    fn the_transcript_is_what_was_recorded_plus_what_is_still_happening() {
        let store = scratch("transcript");
        let session = store
            .create("chat", Backend::HarnessAdi, "/tmp", "set the port")
            .expect("create");
        let id = &session.id;
        assert!(store.turns("chat", id).is_empty(), "nothing said yet");

        store
            .append_turn("chat", id, user_turn("set the port"))
            .expect("append");
        let live = TurnContent {
            text: "looking".into(),
            steps: vec![crate::progress::Step::Message {
                text: "one moment".into(),
            }],
            metrics: None,
        };
        store
            .enqueue("chat", id, "and restart it", &[], &[], QueueMode::Regular)
            .expect("enqueue");
        store
            .enqueue("chat", id, "then tell me", &[], &[], QueueMode::Regular)
            .expect("enqueue");

        let view = store.transcript("chat", id, Some(live.clone()), true);
        assert_eq!(view.len(), 4);
        assert!(view[1].pending, "the answer is still being written");
        assert_eq!(view[1].text, "looking");
        assert_eq!(
            view[2..]
                .iter()
                .map(|t| t.text.as_str())
                .collect::<Vec<_>>(),
            ["and restart it", "then tell me"],
        );
        assert!(view[2..].iter().all(|t| t.queued));
        assert_eq!(store.turns("chat", id).len(), 1, "none of that is recorded");

        store
            .append_turn("chat", id, assistant_turn(&live))
            .expect("append");
        let settled = store.transcript("chat", id, Some(live), false);
        assert_eq!(settled.len(), 4, "the answer, once, then the queue");
        assert!(!settled[1].pending);
        let turns = store.turns("chat", id);
        assert_eq!(turns.len(), 2);
        assert_eq!(turns[0].role, ROLE_USER, "oldest first");
        assert_eq!(turns[1].steps.len(), 1, "the timeline round-trips");

        let other = store
            .create("chat", Backend::HarnessAdi, "/tmp", "elsewhere")
            .expect("create");
        assert!(store.turns("chat", &other.id).is_empty());
        assert!(store.delete("chat", id).expect("delete"));
        assert!(
            store
                .append_turn("chat", id, user_turn("too late"))
                .is_err(),
            "a deleted session is not resurrected by a late turn",
        );
        assert!(store.turns("chat", id).is_empty());

        let _ = std::fs::remove_dir_all(store.dir());
    }

    /// The listing's two shortcuts, and the line they must not cross.
    ///
    /// `sessions_with_queue` answers for a whole agent at once, because the per-session version of
    /// the question was being asked a few hundred times per poll to hear "nothing" every time. And a
    /// view built from a listed record answers `state()` from the copy that record carried, which is
    /// what a listing wants and what a *writer* must never take.
    #[test]
    fn a_listing_asks_once_for_the_queues_and_reuses_the_state_it_read() {
        let store = scratch("listing");
        let quiet = store
            .create("chat", Backend::HarnessAdi, "/tmp", "nothing waiting")
            .expect("create");
        let busy = store
            .create("chat", Backend::HarnessAdi, "/tmp", "two waiting")
            .expect("create");

        assert!(
            store.sessions_with_queue("chat").is_empty(),
            "no queues anywhere is the common answer, and it costs one query",
        );
        store
            .enqueue("chat", &busy.id, "one", &[], &[], QueueMode::Regular)
            .expect("enqueue");
        store
            .enqueue("chat", &busy.id, "two", &[], &[], QueueMode::Regular)
            .expect("enqueue");
        assert_eq!(
            store.sessions_with_queue("chat"),
            std::collections::HashSet::from([busy.id.clone()]),
            "only the session that has something waiting, once however much is in it",
        );
        assert!(store.sessions_with_queue("elsewhere").is_empty());

        store.clear_queue("chat", &busy.id).expect("clear");
        assert!(store.sessions_with_queue("chat").is_empty());

        store
            .set_runner_state("chat", &quiet.id, serde_json::json!({ "pid": 4711 }))
            .expect("park state");
        let record = store.get("chat", &quiet.id).expect("listed");
        let listed = store.session_as_listed(&record);
        let fresh = store.session("chat", &quiet.id);
        assert_eq!(listed.state(), Some(serde_json::json!({ "pid": 4711 })));

        // ...and goes on answering that after another writer has moved on, which is exactly why it
        // is for reads. The plain view is the one that sees the change.
        store
            .set_runner_state("chat", &quiet.id, serde_json::json!({ "pid": 9999 }))
            .expect("another writer");
        assert_eq!(
            listed.state(),
            Some(serde_json::json!({ "pid": 4711 })),
            "a snapshot is a snapshot",
        );
        assert_eq!(
            fresh.state(),
            Some(serde_json::json!({ "pid": 9999 })),
            "and the default view re-reads",
        );

        let _ = std::fs::remove_dir_all(store.dir());
    }

    /// What the run listing gives up, and nothing else. Both listings decode by position through
    /// the one [`record::from_row`], each from a column list of its own, so a column added to one
    /// of them or moved in it shows up here as two listings that disagree.
    #[test]
    fn the_run_listing_is_the_whole_listing_bar_the_chain_and_the_lease() {
        const ELDER: &str = "1750000000000-0001";
        const YOUNGER: &str = "1750000000000-0002";
        let store = scratch("list-for-runs");
        // One flag to a session, so that no two of them can trade places unnoticed.
        seed(&store, "solver", ELDER, "the elder of the pair");
        store.set_hidden("solver", ELDER, true).expect("hide");
        seed(&store, "solver", YOUNGER, "the younger of the pair");
        store.mark_launching("solver", YOUNGER).expect("mark");
        seed(&store, "writer", "1750000000000-0003", "another agent's");
        let full = store
            .create_as(
                "solver",
                Backend::ProcessClaude,
                Some(crate::runner::RunnerKind::new("human")),
                "/tmp/work",
                "the one with everything",
                "human:someone",
            )
            .expect("create")
            .id;
        store.set_starred("solver", &full, true).expect("star");
        store
            .set_title("solver", &full, Some("the reader's name"))
            .expect("rename");
        store
            .set_agent_title("solver", &full, Some("the agent's name"))
            .expect("self-name");
        let overrides = crate::RunOverrides {
            unattended: Some(true),
            ..crate::RunOverrides::default()
        };
        store
            .set_overrides("solver", &full, &overrides)
            .expect("overrides");
        store
            .set_runner_state("solver", &full, serde_json::json!({ "pid": 4711 }))
            .expect("state");
        let outcome = RunOutcome {
            result_head: "DONE".to_string(),
            ..RunOutcome::default()
        };
        store
            .record_outcome("solver", &full, &outcome)
            .expect("outcome");
        store
            .pin_chain("solver", &full, &pinned(&["anthropic", "codex"]))
            .expect("pin");
        let lease = crate::LeaseRef {
            user: "u-aaa".to_string(),
            names: vec!["K".to_string()],
        };
        store.set_lease("solver", &full, &lease).expect("lease");

        let mut whole = store.list("solver");
        let ids: Vec<&str> = whole.iter().map(|record| record.id.as_str()).collect();
        assert_eq!(ids, [full.as_str(), YOUNGER, ELDER], "newest first");
        let (chain, lease) = (whole[0].chain.take(), whole[0].lease.take());
        assert!(
            chain.is_some() && lease.is_some(),
            "there is something for the run listing to leave out",
        );
        assert_eq!(store.list_for_runs("solver"), whole);

        // Building the index is best-effort, like every migration, and this connection already has
        // the statement prepared against it.
        store
            .conn()
            .expect("conn")
            .execute("DROP INDEX sessions_listing", [])
            .expect("drop");
        assert_eq!(
            store.list_for_runs("solver"),
            whole,
            "the index makes the listing cheaper, never different",
        );

        let _ = std::fs::remove_dir_all(store.dir());
    }

    /// Pages `conn` has had to fetch from the file because its cache did not hold them.
    #[allow(unsafe_code)]
    fn pages_read(conn: &rusqlite::Connection) -> i32 {
        let (mut read, mut peak) = (0, 0);
        // SAFETY: the handle is `conn`'s own, which outlives the call, and both out-pointers are
        // to live locals.
        let status = unsafe {
            rusqlite::ffi::sqlite3_db_status(
                conn.handle(),
                rusqlite::ffi::SQLITE_DBSTATUS_CACHE_MISS,
                &raw mut read,
                &raw mut peak,
                0,
            )
        };
        assert_eq!(status, rusqlite::ffi::SQLITE_OK);
        read
    }

    /// A session's `tool_help` fills pages of its own in the middle of the row, and SQLite reaches
    /// a column stored behind it by reading every one of them. A migrated store is tried as well as
    /// a fresh one because some columns a fresh one keeps ahead of it are behind it there: a column
    /// added later went on the end of the table.
    #[test]
    fn the_run_listing_does_not_read_a_sessions_tool_help() {
        const SESSIONS: usize = 20;
        for migrated in [false, true] {
            let store = scratch("list-for-runs-pages");
            if migrated {
                std::fs::create_dir_all(store.dir()).expect("root");
                rusqlite::Connection::open(store.db_path())
                    .expect("open")
                    .execute_batch(
                        "CREATE TABLE sessions (
                             agent TEXT NOT NULL, id TEXT NOT NULL,
                             backend TEXT NOT NULL DEFAULT '', cwd TEXT NOT NULL DEFAULT '',
                             message TEXT NOT NULL DEFAULT '',
                             started_at INTEGER NOT NULL DEFAULT 0,
                             last_activity INTEGER NOT NULL DEFAULT 0,
                             hidden INTEGER NOT NULL DEFAULT 0, runner_state TEXT,
                             PRIMARY KEY (agent, id))",
                    )
                    .expect("the first schema");
            }
            for n in 0..SESSIONS {
                let id = format!("1750000000000-{n:04}");
                seed(&store, "solver", &id, "task");
                store
                    .freeze_tool_help("solver", &id, &"x".repeat(64 * 1024))
                    .expect("freeze");
            }
            // Something in each, because a NULL is answered from the head of the row and would
            // cost nothing wherever its column is stored.
            store
                .conn()
                .expect("conn")
                .execute(
                    "UPDATE sessions SET runner = 'human', launched_by = 'human',
                         overrides = '{}', title = 'theirs', agent_title = 'its own'",
                    [],
                )
                .expect("fill the columns behind it");

            // On a connection that has read nothing yet: a page it already holds is not fetched.
            db::forget_connections();
            let conn = store.conn().expect("reopen");
            let before = pages_read(&conn);
            assert_eq!(store.list_for_runs("solver").len(), SESSIONS);
            let read = pages_read(&conn) - before;
            assert!(
                read < 40,
                "{read} pages for {SESSIONS} sessions of 16 pages of tool help each \
                 (migrated: {migrated})",
            );

            let _ = std::fs::remove_dir_all(store.dir());
        }
    }

    /// Keeping a statement prepared saves nothing when binding its parameter marks it for compiling
    /// again, and nothing about the answer says that happened.
    #[test]
    fn a_polled_listing_compiles_its_statements_once() {
        let store = scratch("list-for-runs-prepared");
        seed(&store, "solver", "1750000000000-0001", "task");
        for _ in 0..3 {
            assert_eq!(store.list_for_runs("solver").len(), 1);
            assert!(store.sessions_with_queue("solver").is_empty());
        }

        let conn = store.conn().expect("conn");
        for sql in [
            RUNS_LISTING,
            "SELECT DISTINCT session FROM queue WHERE agent = +?1",
        ] {
            let stmt = conn.prepare_cached(sql).expect("prepare");
            assert_eq!(
                stmt.get_status(rusqlite::StatementStatus::Run),
                3,
                "not the statement the listing ran: {sql}",
            );
            assert_eq!(
                stmt.get_status(rusqlite::StatementStatus::RePrepare),
                0,
                "compiled again on reuse: {sql}",
            );
        }

        let _ = std::fs::remove_dir_all(store.dir());
    }

    /// The row is what says a session exists — a stray log is not one.
    ///
    /// The file store answered otherwise, and had to: it wrote the sidecar and the log separately, so
    /// a crash between them left output that nothing could list. Here the row is committed before a
    /// runner is ever handed the log path, so a log without a row is not a lost session, it is
    /// somebody else's file in the directory. It is swept if its session is later deleted, and
    /// otherwise left alone.
    #[test]
    fn a_stray_log_is_not_a_session() {
        let store = scratch("orphan");
        let dir = store.agent_dir("solver");
        std::fs::create_dir_all(&dir).unwrap();
        let id = "0000000054321-0000";
        std::fs::write(record::log_path(&dir, id), "output nobody recorded").unwrap();

        assert!(store.list("solver").is_empty());
        assert!(store.get("solver", id).is_none());
        assert!(!store.set_hidden("solver", id, true).expect("hide"));
        assert!(!store.delete("solver", id).expect("delete"));
        assert!(
            store
                .set_runner_state("solver", id, serde_json::json!({}))
                .is_err(),
            "and a runner writing into it is told, not quietly given a row",
        );

        let _ = std::fs::remove_dir_all(store.dir());
    }

    #[test]
    fn agent_title_and_user_title_are_independent_and_user_title_wins() {
        let store = scratch("agent-title");
        let created = store
            .create("solver", Backend::HarnessAdi, "/tmp", "fix login bug")
            .expect("create");
        assert_eq!(created.title, None);
        assert_eq!(created.agent_title, None);
        assert_eq!(created.effective_title(), None);

        // Agent names its own session.
        assert!(
            store
                .set_agent_title("solver", &created.id, Some("  Safari login fix  "))
                .expect("set agent title")
        );
        let row = store.get("solver", &created.id).expect("row");
        assert_eq!(row.title, None);
        assert_eq!(row.agent_title.as_deref(), Some("Safari login fix"));
        assert_eq!(row.effective_title(), Some("Safari login fix"));

        // User sets a custom name — user's custom name wins while agent_title stays intact.
        assert!(
            store
                .set_title("solver", &created.id, Some("Priority P0"))
                .expect("set user title")
        );
        let row = store.get("solver", &created.id).expect("row");
        assert_eq!(row.title.as_deref(), Some("Priority P0"));
        assert_eq!(row.agent_title.as_deref(), Some("Safari login fix"));
        assert_eq!(row.effective_title(), Some("Priority P0"));

        // Agent renames itself again — updates agent_title without touching user's custom title.
        assert!(
            store
                .set_agent_title("solver", &created.id, Some("Safari login fix + tests"))
                .expect("update agent title")
        );
        let row = store.get("solver", &created.id).expect("row");
        assert_eq!(row.title.as_deref(), Some("Priority P0"));
        assert_eq!(row.agent_title.as_deref(), Some("Safari login fix + tests"));
        assert_eq!(row.effective_title(), Some("Priority P0"));

        // User clears their custom name — effective_title falls back to the agent's latest name.
        assert!(
            store
                .set_title("solver", &created.id, Some("   "))
                .expect("clear user title")
        );
        let row = store.get("solver", &created.id).expect("row");
        assert_eq!(row.title, None);
        assert_eq!(row.agent_title.as_deref(), Some("Safari login fix + tests"));
        assert_eq!(row.effective_title(), Some("Safari login fix + tests"));

        // Clearing agent_title leaves both empty.
        assert!(
            store
                .set_agent_title("solver", &created.id, None)
                .expect("clear agent title")
        );
        let row = store.get("solver", &created.id).expect("row");
        assert_eq!(row.effective_title(), None);

        // Missing session returns false rather than error.
        assert!(
            !store
                .set_agent_title("solver", "missing-id", Some("x"))
                .expect("missing")
        );

        let _ = std::fs::remove_dir_all(store.dir());
    }

    #[test]
    fn recent_and_older_runs_queries_use_index_and_keyset_pagination() {
        let store = scratch("recent-older-keyset");
        let conn = store.conn().expect("conn");
        for (agent, id, ts, hidden, starred, launcher) in [
            ("alpha", "r-5", 5000_i64, 0_i64, 0_i64, "human:alice@mac"),
            ("alpha", "r-4b", 4000, 0, 0, "human:alice"),
            ("alpha", "r-4a", 4000, 0, 0, "human"),
            ("beta", "r-3", 3000, 0, 1, "human:bob"),
            ("alpha", "r-2", 2000, 1, 0, "human:alice"),
            ("alpha", "r-1", 1000, 0, 0, "automation"),
        ] {
            conn.execute(
                "INSERT INTO sessions (agent, id, backend, cwd, message, started_at, last_activity, \
                 hidden, starred, launched_by) VALUES (?1, ?2, 'harness:adi', '/tmp', 'msg', ?3, ?3, ?4, ?5, ?6)",
                rusqlite::params![agent, id, ts, hidden, starred, launcher],
            )
            .expect("insert session");
        }

        // Starred query uses partial index and returns only beta/r-3.
        let starred = store.list_starred_for_runs(None);
        assert_eq!(
            starred.iter().map(|r| r.id.as_str()).collect::<Vec<_>>(),
            vec!["r-3"]
        );

        // Recent query (>= 4000) returns r-5, r-4b, r-4a in exact (last_activity DESC, id DESC) order.
        let recent = store.list_recent_for_runs(
            4000,
            &RecentRunsFilter {
                hidden: Some(false),
                ..Default::default()
            },
            None,
        );
        assert_eq!(
            recent.iter().map(|r| r.id.as_str()).collect::<Vec<_>>(),
            vec!["r-5", "r-4b", "r-4a"]
        );

        // Keyset pagination across equal timestamps: page 1 (limit 2) before 5001 -> r-5, r-4b.
        let base_filter = RecentRunsFilter {
            hidden: Some(false),
            starred: Some(false),
            ..Default::default()
        };
        let p1 = store.list_older_for_runs(5001, None, &base_filter, 2);
        assert_eq!(
            p1.iter().map(|r| r.id.as_str()).collect::<Vec<_>>(),
            vec!["r-5", "r-4b"]
        );

        // Page 2 using cursor from last item of p1 (4000, "r-4b") -> r-4a, r-1 (skips starred r-3 & hidden r-2).
        let last = p1.last().expect("last");
        let p2 = store.list_older_for_runs(last.last_activity, Some(&last.id), &base_filter, 2);
        assert_eq!(
            p2.iter().map(|r| r.id.as_str()).collect::<Vec<_>>(),
            vec!["r-4a", "r-1"]
        );

        // Page 3 using cursor from last item of p2 -> empty.
        let last2 = p2.last().expect("last2");
        let p3 = store.list_older_for_runs(last2.last_activity, Some(&last2.id), &base_filter, 2);
        assert!(p3.is_empty());

        // Launcher filters match Rust semantics exactly (case-sensitive, named vs unnamed).
        let mine = store.list_older_for_runs(
            9999,
            None,
            &RecentRunsFilter {
                launcher: Some(LauncherSqlFilter::Human),
                ..Default::default()
            },
            10,
        );
        assert_eq!(
            mine.iter().map(|r| r.id.as_str()).collect::<Vec<_>>(),
            vec!["r-5", "r-4b", "r-4a", "r-3", "r-2"]
        );

        let alice = store.list_older_for_runs(
            9999,
            None,
            &RecentRunsFilter {
                launcher: Some(LauncherSqlFilter::HumanCaller(
                    crate::launcher::HumanCaller {
                        is_remote: true,
                        user: Some("alice"),
                        machine: None,
                    },
                )),
                ..Default::default()
            },
            10,
        );
        assert_eq!(
            alice.iter().map(|r| r.id.as_str()).collect::<Vec<_>>(),
            vec!["r-5", "r-4b", "r-2"]
        );

        let alice_mac = store.list_older_for_runs(
            9999,
            None,
            &RecentRunsFilter {
                launcher: Some(LauncherSqlFilter::HumanCaller(
                    crate::launcher::HumanCaller {
                        is_remote: true,
                        user: Some("alice"),
                        machine: Some("mac"),
                    },
                )),
                ..Default::default()
            },
            10,
        );
        assert_eq!(
            alice_mac.iter().map(|r| r.id.as_str()).collect::<Vec<_>>(),
            vec!["r-5", "r-4b", "r-2"]
        );

        let alice_other_machine = store.list_older_for_runs(
            9999,
            None,
            &RecentRunsFilter {
                launcher: Some(LauncherSqlFilter::HumanCaller(
                    crate::launcher::HumanCaller {
                        is_remote: true,
                        user: Some("alice"),
                        machine: Some("other-box"),
                    },
                )),
                ..Default::default()
            },
            10,
        );
        assert_eq!(
            alice_other_machine
                .iter()
                .map(|r| r.id.as_str())
                .collect::<Vec<_>>(),
            vec!["r-4b", "r-2"],
            "another machine sharing user `alice` sees legacy `human:alice` runs but not `human:alice@mac`"
        );

        let unnamed = store.list_older_for_runs(
            9999,
            None,
            &RecentRunsFilter {
                launcher: Some(LauncherSqlFilter::HumanCaller(
                    crate::launcher::HumanCaller {
                        is_remote: false,
                        user: None,
                        machine: None,
                    },
                )),
                ..Default::default()
            },
            10,
        );
        assert_eq!(
            unnamed.iter().map(|r| r.id.as_str()).collect::<Vec<_>>(),
            vec!["r-4a"]
        );

        let siblings = [
            crate::launcher::HumanCaller {
                is_remote: false,
                user: None,
                machine: None,
            },
            crate::launcher::HumanCaller {
                is_remote: true,
                user: Some("alice"),
                machine: Some("mac"),
            },
        ];
        let sibling_runs = store.list_older_for_runs(
            9999,
            None,
            &RecentRunsFilter {
                launcher: Some(LauncherSqlFilter::HumanCallers(&siblings)),
                ..Default::default()
            },
            10,
        );
        assert_eq!(
            sibling_runs
                .iter()
                .map(|r| r.id.as_str())
                .collect::<Vec<_>>(),
            vec!["r-5", "r-4b", "r-4a", "r-2"]
        );

        // Verify EXPLAIN QUERY PLAN uses `sessions_recent_activity` without a temp B-tree sort.
        let mut plan_stmt = conn
            .prepare(&format!(
                "EXPLAIN QUERY PLAN {RECENT_RUNS_SELECT} \
                 FROM sessions AS i INDEXED BY sessions_recent_activity \
                 JOIN sessions AS s ON s.rowid = i.rowid \
                 WHERE (i.last_activity, i.id) < (?1, ?2) AND i.starred = 0 \
                 ORDER BY i.last_activity DESC, i.id DESC LIMIT ?3"
            ))
            .expect("explain");
        let details: Vec<String> = plan_stmt
            .query_map(rusqlite::params![4000_i64, "r-4b", 20_i64], |row| {
                row.get::<_, String>(3)
            })
            .expect("query plan")
            .flatten()
            .collect();
        let joined = details.join(" | ");
        assert!(
            joined.contains("sessions_recent_activity"),
            "expected sessions_recent_activity index in plan: {joined}"
        );
        assert!(
            !joined.contains("TEMP B-TREE"),
            "unexpected temp B-tree sort in plan: {joined}"
        );

        let _ = std::fs::remove_dir_all(store.dir());
    }

    #[test]
    fn raw_logs_lists_only_this_sessions_log_files() {
        let root = std::env::temp_dir().join(format!("adi-store-raw-logs-{}", record::new_id()));
        let store = SessionStore::new(&root);
        let dir = store.agent_dir("solver");
        std::fs::create_dir_all(&dir).expect("agent dir");

        let keep_main = dir.join("run-1.log");
        let keep_arch = dir.join("run-1.1000.log");
        let keep_job = dir.join("run-1.job-1.log");
        for path in [
            &keep_main,
            &keep_arch,
            &keep_job,
            &dir.join("run-1.review.md"),
            &dir.join("run-1.shell-cwd"),
            &dir.join("run-2.log"),
        ] {
            std::fs::write(path, "x").expect("write sidecar");
        }

        let found = store.raw_logs("solver", "run-1");
        assert_eq!(found, vec![keep_arch, keep_job, keep_main]);

        let _ = std::fs::remove_dir_all(&root);
    }
}
