//! The database the session store keeps everything in.
//!
//! # Why a database, and why this one
//!
//! Listing sessions used to be a directory walk: one `read_dir` per agent, then a read of every
//! session's sidecar and a `stat` of every transcript to find when it last spoke. A profile of the
//! live control panel under load put 5255 samples in `stat` and 1644 in `open` against 112 in JSON
//! parsing — the listing was not computing anything, it was asking the filesystem for metadata,
//! several thousand times a second. That is a shape that gets worse with every session and is
//! catastrophic on a spinning disk.
//!
//! This is a **private** database, `<sessions_dir>/sessions.db`, and deliberately not the shared
//! `db/global.db` that `adi-db` hands to tools and shows on the Database page: those tables belong
//! to whoever is using the platform, and platform bookkeeping has no business sitting where a
//! `DROP TABLE` from a user's own SQL is a normal thing to type.
//!
//! # What is *not* in here
//!
//! A session's **log** is still a file, and has to be: a spawned child needs a real file descriptor
//! to redirect stdout and stderr into, which is not something a row can be. So a session is a row
//! plus `<id>.log`, and everything a runner spools beside that log stays where the runner put it.
//!
//! # Cross-process, which is the whole reason the store owns no state
//!
//! The CLI, the app, and every trigger's child open this independently. WAL is what makes that
//! safe — readers never block the writer and the writer never blocks readers — and `busy_timeout`
//! turns the remaining writer-vs-writer contention into a short wait instead of an error. The
//! pragma order matters: `busy_timeout` must be set first, because switching journal mode takes a
//! lock of its own and would otherwise fail outright against a store another process is mid-write
//! on. (`adi-db` documents the same rule for the shared store; it is the same trap.)

use std::cell::RefCell;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::rc::Rc;

use rusqlite::Connection;

use crate::error::{Error, Result};

/// Applied to every connection, in this order. See the module docs for why `busy_timeout` leads.
///
/// `synchronous = FULL` syncs the write-ahead log at every commit. `NORMAL`, the usual companion of
/// WAL, leaves that to the next checkpoint. A machine that loses power before then comes back
/// without the latest writes: a message somebody was told is queued, or the end of a run. It also
/// gives out the outbox ids of those writes again, and the shared event log, a file of its own, may
/// have kept the events it has under them. A new event with one of those ids is then taken for a
/// repeat and dropped, without an error. [`unsynced`] makes the one exception. On macOS a sync
/// stops at the drive's own cache, which a power cut can still lose; `fullfsync` would flush that
/// too, but takes 5 ms a commit where this takes 0.1.
const PRAGMAS: &str = "\
    pragma busy_timeout = 5000;\n\
    pragma journal_mode = WAL;\n\
    pragma synchronous = FULL;\n\
    pragma foreign_keys = ON;\n";

/// The schema. `IF NOT EXISTS` throughout, so any process may be the one that creates it.
///
/// `turns`, `queue`, `questions` and `goals` all cascade off `sessions`: deleting a session takes
/// its messages, anything it was waiting to be told, and what it was for, in one statement rather
/// than five that could half-fail. The index on `sessions` is the listing's own order — newest
/// first, id as tiebreak — so the query that replaced the directory walk reads it straight off the
/// index without a sort, and `questions_open` / `goals_open` are partial for the same reason in
/// reverse: the inbox, the deadline sweep and the goal sweep ask only about the handful of rows
/// still outstanding among every one ever written.
///
/// `goals_by_id` is what lets a goal be found by its id alone rather than by the full key — the id
/// is quoted back to a run in every nudge, and typed by a shell that may not know which
/// conversation it is standing in. Unique because that lookup has to be unambiguous.
///
/// `attachments` is the one table that cascades off nothing, and cannot: an image is uploaded
/// before the message that carries it exists, so a newly stored row has no session to point at. It
/// is cleaned up by [`attachments`](super::attachments) instead — claimed when a turn records it,
/// swept when nobody ever did.
pub(super) const SCHEMA: &str = "\
CREATE TABLE IF NOT EXISTS sessions (
    agent         TEXT    NOT NULL,
    id            TEXT    NOT NULL,
    backend       TEXT    NOT NULL DEFAULT '',
    cwd           TEXT    NOT NULL DEFAULT '',
    message       TEXT    NOT NULL DEFAULT '',
    started_at    INTEGER NOT NULL DEFAULT 0,
    last_activity INTEGER NOT NULL DEFAULT 0,
    hidden        INTEGER NOT NULL DEFAULT 0,
    starred       INTEGER NOT NULL DEFAULT 0,
    launched_by   TEXT    NOT NULL DEFAULT '',
    overrides     TEXT,
    runner_state  TEXT,
    outcome       TEXT,
    tool_help     TEXT,
    runner        TEXT,
    owner_instructions TEXT,
    title         TEXT,
    agent_title   TEXT,
    chain         TEXT,
    chain_at      INTEGER NOT NULL DEFAULT 0,
    idle_notified_turn INTEGER,
    lease         TEXT,
    lease_cap     TEXT,
    lease_cap_secret TEXT,
    lease_wait_notified_turn INTEGER,
    launching     INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (agent, id)
);
CREATE INDEX IF NOT EXISTS sessions_newest
    ON sessions (agent, started_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS sessions_by_id
    ON sessions (id);
CREATE TABLE IF NOT EXISTS turns (
    agent   TEXT    NOT NULL,
    session TEXT    NOT NULL,
    seq     INTEGER NOT NULL,
    at      INTEGER NOT NULL DEFAULT 0,
    role    TEXT    NOT NULL DEFAULT '',
    json    TEXT    NOT NULL,
    PRIMARY KEY (agent, session, seq),
    FOREIGN KEY (agent, session) REFERENCES sessions (agent, id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS turn_events (
    agent      TEXT    NOT NULL,
    session    TEXT    NOT NULL,
    turn_seq   INTEGER NOT NULL,
    seq        INTEGER NOT NULL,
    after_step INTEGER NOT NULL DEFAULT 0,
    json       TEXT    NOT NULL,
    PRIMARY KEY (agent, session, turn_seq, seq),
    FOREIGN KEY (agent, session) REFERENCES sessions (agent, id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS queue (
    agent   TEXT    NOT NULL,
    session TEXT    NOT NULL,
    seq     INTEGER NOT NULL,
    message TEXT    NOT NULL,
    images  TEXT,
    marker  TEXT,
    mode    TEXT,
    PRIMARY KEY (agent, session, seq),
    FOREIGN KEY (agent, session) REFERENCES sessions (agent, id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS questions (
    agent    TEXT    NOT NULL,
    session  TEXT    NOT NULL,
    id       TEXT    NOT NULL,
    asked_at INTEGER NOT NULL DEFAULT 0,
    deadline INTEGER,
    json     TEXT    NOT NULL,
    answer   TEXT,
    PRIMARY KEY (agent, session, id),
    FOREIGN KEY (agent, session) REFERENCES sessions (agent, id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS questions_open
    ON questions (asked_at, id) WHERE answer IS NULL;
CREATE TABLE IF NOT EXISTS goals (
    agent         TEXT    NOT NULL,
    session       TEXT    NOT NULL,
    id            TEXT    NOT NULL,
    text          TEXT    NOT NULL DEFAULT '',
    state         TEXT    NOT NULL DEFAULT 'open',
    set_by        TEXT    NOT NULL DEFAULT 'human',
    created_at    INTEGER NOT NULL DEFAULT 0,
    last_nudge_at INTEGER NOT NULL DEFAULT 0,
    nudges        INTEGER NOT NULL DEFAULT 0,
    closed_at     INTEGER,
    note          TEXT    NOT NULL DEFAULT '',
    delivery_failures INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (agent, session, id),
    FOREIGN KEY (agent, session) REFERENCES sessions (agent, id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS goals_by_id ON goals (id);
CREATE INDEX IF NOT EXISTS goals_open ON goals (created_at, id) WHERE state = 'open';
CREATE TABLE IF NOT EXISTS task_dispatch (
    task_id         TEXT    NOT NULL PRIMARY KEY,
    agent           TEXT    NOT NULL DEFAULT '',
    run_id          TEXT    NOT NULL DEFAULT '',
    counted_run_id  TEXT    NOT NULL DEFAULT '',
    attempts        INTEGER NOT NULL DEFAULT 0,
    launch_failures INTEGER NOT NULL DEFAULT 0,
    last_attempt_at INTEGER NOT NULL DEFAULT 0,
    stuck_ask_id    TEXT    NOT NULL DEFAULT '',
    silence_ask_id  TEXT    NOT NULL DEFAULT '',
    uncounted_streak INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS attachments (
    id         TEXT    NOT NULL PRIMARY KEY,
    agent      TEXT    NOT NULL DEFAULT '',
    session    TEXT    NOT NULL DEFAULT '',
    name       TEXT    NOT NULL DEFAULT '',
    media_type TEXT    NOT NULL DEFAULT '',
    size       INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS attachments_of_session ON attachments (agent, session);
";

/// The local outbox table — see [`adi_events::outbox`]. Concatenated onto [`SCHEMA`] rather than
/// applied separately so there is exactly one `execute_batch` to get the ordering right against.
/// `adi_tasks`'s `tasks.db` carries the identical table for the identical reason.
const OUTBOX_SCHEMA: &str = adi_events::outbox::SCHEMA;

/// Columns added to a table that already exists, and the index that needs them there first, applied
/// after [`SCHEMA`].
///
/// SQLite has no `ADD COLUMN IF NOT EXISTS`, and `CREATE TABLE IF NOT EXISTS` is a no-op against a
/// store built before the column existed — so a plain schema bump reaches new machines and silently
/// skips every old one. Each statement here is run on its own and its error swallowed: the only one
/// it can raise on a healthy store is *duplicate column name*, which is this having already been
/// applied. A real failure surfaces at the first query that needs the column, which is where it can
/// be read, rather than as an open error every process has to survive.
const MIGRATIONS: &[&str] = &[
    "ALTER TABLE sessions ADD COLUMN outcome TEXT",
    "ALTER TABLE sessions ADD COLUMN tool_help TEXT",
    "ALTER TABLE sessions ADD COLUMN runner TEXT",
    // Kept deliberately, by a person. `NOT NULL DEFAULT 0` and not nullable: every conversation
    // written before this existed was one nobody had starred, which is exactly what 0 says.
    "ALTER TABLE sessions ADD COLUMN starred INTEGER NOT NULL DEFAULT 0",
    // A queued message can carry images now. JSON rather than a join table: the queue is read whole
    // or not at all, and a message waiting in line is not something anything queries *by* image.
    "ALTER TABLE queue ADD COLUMN images TEXT",
    // Who asked for the run. Empty on every session opened before this existed, and that is the
    // honest answer for them — nobody wrote down who started them, and guessing after the fact
    // would put a person's name on runs an agent spawned. See `SessionRecord::launched_by`.
    "ALTER TABLE sessions ADD COLUMN launched_by TEXT NOT NULL DEFAULT ''",
    // What the run replaced in its agent's definition. Nullable, and NULL is the answer for every
    // session ever opened: a run overrides nothing unless somebody said so at the launch. JSON for
    // the reason `outcome` is — the set of settings an engine takes is the engine's business, and a
    // column per dial would be a table mostly full of nulls. See `SessionRecord::overrides`.
    "ALTER TABLE sessions ADD COLUMN overrides TEXT",
    // The fleet node that opened this conversation's own extra system-prompt instructions, frozen
    // the moment it was created. NULL for every session opened before this existed, and for the
    // overwhelming majority ever after: a launch not driven by another node over the mesh sets
    // nothing here. See `SessionStore::freeze_owner_instructions`.
    "ALTER TABLE sessions ADD COLUMN owner_instructions TEXT",
    // A reader's own name for a session, replacing the title `message` would otherwise derive. NULL
    // for every session ever opened until somebody renames it. See `SessionRecord::title`.
    "ALTER TABLE sessions ADD COLUMN title TEXT",
    // What the platform stamped on a queued message — who sent it, most often. JSON, and NULL for
    // every message ever queued before this existed. A turn needs no such column: it is stored as
    // one JSON blob, so its `marker` field simply reads back absent. See `crate::marker`.
    "ALTER TABLE queue ADD COLUMN marker TEXT",
    // The ordered list of LLM backends this conversation may answer on, resolved once on its first
    // turn, and the row of it answering now. NULL for every session opened before this existed and
    // for any opened by a caller with no chain in hand — both of which read as "whatever its agent's
    // own backend field says", which is what those sessions ran on.
    //
    // Two columns rather than one blob because the halves have different lifetimes: the list is
    // written once and never revised, which is what stops an agent edited mid-conversation from
    // changing a live chat, while the position moves on every failover. `NOT NULL DEFAULT 0` on the
    // position for the same reason `starred` has one — a session that has never switched is on its
    // first row, and that is exactly what 0 says. See `SessionRecord::chain`.
    "ALTER TABLE sessions ADD COLUMN chain TEXT",
    "ALTER TABLE sessions ADD COLUMN chain_at INTEGER NOT NULL DEFAULT 0",
    // When a queued message wants to be heard: `regular` (wait for the turn in flight to end,
    // exactly what every message before this column existed already did) or `asap` (overtake it).
    // NULL for every message ever queued before this existed, and read back the same as `regular`
    // — see `QueueMode`.
    "ALTER TABLE queue ADD COLUMN mode TEXT",
    // How many turns were recorded the last time this run's idle state (ADI-MONO-129) was
    // announced on the bus, so a listing that keeps finding it still waiting does not keep
    // publishing `adi.agents.run.idle` for it tick after tick. NULL for every session ever opened
    // before this existed and for one that has never yet ended a turn still waiting — both read as
    // "not announced", which is the truth for them.
    "ALTER TABLE sessions ADD COLUMN idle_notified_turn INTEGER",
    // How many goal-check deliveries into this conversation have failed in a row (ADI-TIKTOK-168)
    // — reset to 0 the moment one lands. `NOT NULL DEFAULT 0` for the same reason `starred` has
    // one: every goal ever nudged before this existed had, at that moment, failed zero deliveries
    // in a row, which is exactly what 0 says. See `adi_agents::goals::DELIVERY_FAILURE_CAP`.
    "ALTER TABLE goals ADD COLUMN delivery_failures INTEGER NOT NULL DEFAULT 0",
    // Whose lease a session's turns look for, and which names — JSON, NULL on every session ever
    // opened before this existed and on any launch with no user scope to give it (every
    // automation, every local launch). NULL reads as "server values only"
    // See `SessionRecord::lease`.
    "ALTER TABLE sessions ADD COLUMN lease TEXT",
    // SHA-256 of the session's `ADI_LEASE` capability (ADI-MONO-177 P1.6; minted and read from
    // phase 3 on). NULL whenever `lease` is NULL, and also NULL for a leased session until its
    // first turn mints one.
    "ALTER TABLE sessions ADD COLUMN lease_cap TEXT",
    // The plaintext half of the capability `lease_cap` hashes (ADI-MONO-182 P3.1) — kept so the
    // *same* `ADI_LEASE` can be handed to every later turn's child, which is what keeps
    // `hash_child_environment`'s fingerprint (and so a Codex thread) stable across them. `lease_cap`
    // alone cannot answer that: SHA-256 has no inverse, and a reverse lookup from an incoming
    // `X-Adi-Lease` header to the session it names needs exactly that one-way column indexed and
    // exact-matched, which is the only reason it exists separately from this one. Both are NULL
    // together, and `Agents::stop_runs_for_lease_user`'s revoke clears both together too, so the
    // next mint after a revoke is genuinely fresh rather than the same bytes recovered. See
    // `SessionStore::lease_capability`.
    "ALTER TABLE sessions ADD COLUMN lease_cap_secret TEXT",
    // How many turns were recorded the last time this session's lease was announced as parked
    // waiting on unlock (`adi.agents.run.waiting_on_unlock`, ADI-MONO-181 P2.8) — the same
    // turn-gated dedup `idle_notified_turn` uses for `adi.agents.run.idle`, kept as its own column
    // because the two events are published independently and must not suppress each other. NULL
    // for every session ever opened before this existed and for one never parked on a lease.
    "ALTER TABLE sessions ADD COLUMN lease_wait_notified_turn INTEGER",
    // Whether this session's record exists but nothing has yet written into its runner state —
    // the window between `create_as` and the runner's first pid write that `note_finished` must
    // read as "running", not "stopped" (ADI-MONO-218). `NOT NULL DEFAULT 0` for the same reason
    // `starred` has one: every session ever opened before this existed had, by the time this
    // migration could run against it, long since finished launching one way or another.
    "ALTER TABLE sessions ADD COLUMN launching INTEGER NOT NULL DEFAULT 0",
    // The agent's own self-chosen (or auto-guessed) name for a session, kept separate from the
    // user's custom `title` so a human rename always wins in the UI without losing what the agent
    // named the conversation (and clearing the custom name reveals it). NULL until named.
    "ALTER TABLE sessions ADD COLUMN agent_title TEXT",
    // How many of a task's runs have ended in a row without counting toward its budget. `NOT NULL
    // DEFAULT 0`: nobody was keeping this before the column existed, so a task already in such a
    // run of endings starts its count here rather than being called stuck on the first look.
    "ALTER TABLE task_dispatch ADD COLUMN uncounted_streak INTEGER NOT NULL DEFAULT 0",
    // Everything the run listing asks of a session that is stored behind its `tool_help`, in the
    // listing's own order. SQLite reaches a column by reading every page of what is stored ahead of
    // it, and `tool_help` alone is some 16 KB: without this, each poll reads all of that for every
    // session to get to a title and a launcher. Not in `SCHEMA`, because a store from before any of
    // these columns cannot be indexed on them until the statements above have run. `IF NOT EXISTS`
    // keeps whatever already goes by this name, so a different set of columns needs a new one.
    "CREATE INDEX IF NOT EXISTS sessions_listing
         ON sessions (agent, started_at DESC, id DESC, runner, starred, launched_by, overrides,
                      title, agent_title, launching)",
    // Covering index for cross-agent recent/active thread pagination (`ORDER BY last_activity DESC,
    // id DESC` with SQL-pushed agent/hidden/starred/launcher filters and keyset cursor seeking,
    // avoiding `tool_help` page reads).
    "CREATE INDEX IF NOT EXISTS sessions_recent_activity
         ON sessions (last_activity DESC, id DESC, agent, hidden, starred, launched_by, runner,
                      overrides, title, agent_title, launching)",
    // Partial covering index so fetching starred sessions never scans unstarred history.
    "CREATE INDEX IF NOT EXISTS sessions_starred
         ON sessions (last_activity DESC, id DESC, agent, hidden, launched_by, runner,
                      overrides, title, agent_title, launching)
         WHERE starred = 1",
    // Partial index for the background run-reconciliation sweep: finds the handful of sessions
    // whose outcome has not been recorded yet without scanning finished history.
    "CREATE INDEX IF NOT EXISTS sessions_unfinished
         ON sessions (agent, id)
         WHERE outcome IS NULL",
    // Covering indexes for fast per-conversation unread counting without reading `turns.json`.
    "CREATE INDEX IF NOT EXISTS turns_role_at
         ON turns (role, at, agent, session, seq)",
    "CREATE INDEX IF NOT EXISTS turns_session_role_seq
         ON turns (agent, session, role, seq DESC)",
];

// One connection per thread per database.
//
// Not an optimization: `Agents::sessions` builds a store once per agent *and* again per idle run,
// so a single listing constructs it several hundred times. Opening a connection each time would
// cost more than the directory walk this replaces. A thread-local is also all the pooling that is
// needed — the app answers requests on tokio's blocking pool, so each worker opens once and
// reuses it, and WAL lets those readers run concurrently.
//
// What it costs is descriptors: two per connection (the database and its WAL), held until the
// thread idles out, on a pool tokio lets grow to 512 threads. That is four times the 256 launchd
// starts a service with, which is why `adi-app` raises its own limit before anything else
// (`adi_osext::raise_fd_limit`).
thread_local! {
    static CONNS: RefCell<HashMap<PathBuf, Rc<Connection>>> = RefCell::new(HashMap::new());
}

/// The connection for `path` on this thread, opening (and preparing) it on first use.
///
/// # Errors
/// Returns open, pragma, and schema errors.
pub(super) fn conn(path: &Path) -> Result<Rc<Connection>> {
    CONNS.with(|cache| {
        if let Some(existing) = cache.borrow().get(path) {
            return Ok(Rc::clone(existing));
        }
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent)?;
        }
        let mut connection = Connection::open(path).map_err(|e| sql_err("open", e))?;
        connection
            .execute_batch(PRAGMAS)
            .map_err(|e| sql_err("configure", e))?;
        connection
            .execute_batch(SCHEMA)
            .map_err(|e| sql_err("create the schema in", e))?;
        connection
            .execute_batch(OUTBOX_SCHEMA)
            .map_err(|e| sql_err("create the outbox table in", e))?;
        for statement in MIGRATIONS {
            let _ = connection.execute(statement, []);
        }
        // Every explicit transaction in the store reads before it writes. Reserve the writer
        // before taking that read snapshot: a deferred transaction cannot upgrade a stale WAL
        // snapshot, and SQLite returns BUSY immediately instead of honoring busy_timeout.
        // Ordinary read queries remain concurrent; only these write transactions wait here.
        connection.set_transaction_behavior(rusqlite::TransactionBehavior::Immediate);
        let connection = Rc::new(connection);
        cache
            .borrow_mut()
            .insert(path.to_path_buf(), Rc::clone(&connection));
        Ok(connection)
    })
}

/// Run `f` with what it commits through `conn` left for a later commit to sync. Only for a write
/// that is made again if it is lost.
///
/// # Errors
/// Returns the error of changing the level, which SQLite refuses inside a transaction.
pub(super) fn unsynced<T>(conn: &Connection, f: impl FnOnce() -> T) -> Result<T> {
    let synchronous = |level: &str| {
        conn.pragma_update(None, "synchronous", level)
            .map_err(|e| sql_err("configure", e))
    };
    synchronous("NORMAL")?;
    let out = f();
    synchronous("FULL")?;
    Ok(out)
}

/// Drop this thread's cached connections. For tests, which build a store per case and would
/// otherwise keep a handle on a database they have just deleted.
#[cfg(test)]
pub(super) fn forget_connections() {
    CONNS.with(|cache| cache.borrow_mut().clear());
}

/// Configure a test's cached connection before handing out any shared handles.
#[cfg(test)]
pub(super) fn configure_connection(
    path: &Path,
    configure: impl FnOnce(&mut Connection) -> rusqlite::Result<()>,
) -> Result<()> {
    drop(conn(path)?);
    CONNS.with(|cache| {
        let mut cache = cache.borrow_mut();
        let connection = cache.get_mut(path).expect("connection was just opened");
        let connection = Rc::get_mut(connection).expect("test still holds a shared connection");
        configure(connection).map_err(|e| sql_err("configure the test connection in", e))
    })
}

pub(super) fn sql_err(doing: &str, e: rusqlite::Error) -> Error {
    Error::Session(format!("couldn't {doing} the session database: {e}"))
}

/// The moment, in unix milliseconds — the unit every timestamp in this store is in.
///
/// Shared rather than written per module: three tables stamp rows with it, and three copies of the
/// same five lines is exactly the shape `adi-mono indexer clones` exists to find.
pub fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| u64::try_from(d.as_millis()).unwrap_or(u64::MAX))
        .unwrap_or(0)
}
