//! `workflows.db`, under its own `workflows-runs` module dir — the same one-file-per-domain
//! pattern `adi-schedules`' `schedules.db` and `adi-tasks`' `tasks.db` already follow.
//!
//! Three tables: `runs` (one row per started run — its `run_key`, which workflow and file
//! version it is, its input, why it started, and its root task once that exists), `step_journal`
//! (a resolved checkpoint's result, keyed `(run_key, step_key)` — what makes replay instant and
//! "rewind to step N" a truncation), and `step_pending` (the one piece of state a checkpoint that
//! has *not yet* resolved needs to remember across attempts — `ctx.waitFor`'s "the log position
//! when it starts", concretely; nothing else needs one, since a created task or child run row is
//! itself that memory for `ctx.task`/`ctx.run`/`ctx.ask`).

use std::collections::BTreeMap;
use std::ops::Deref;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError, Weak};

use rusqlite::{Connection, OptionalExtension, Row, params};

use adi_config::Config;

use crate::error::{Error, Result};

/// A module name distinct from `adi-schedules`' own `schedules` module: a schedule's due-slot
/// bookkeeping and a workflow's run bookkeeping are different domains that happen to both be
/// consulted when a schedule fires, not one store wearing two hats.
const MODULE: &str = "workflows-runs";
const DB_FILE: &str = "workflows.db";

/// The step journal's own cap on one resolved step's value — spec section E: "the step journal
/// (stepId → result, ≤256 KB, bigger data goes as a path in ctx.dir)". Measured on the JSON
/// text, which is what is actually stored.
pub const MAX_STEP_VALUE_BYTES: usize = 256 * 1024;

/// `synchronous = FULL` syncs the write-ahead log at every commit. `NORMAL`, the usual companion of
/// WAL, leaves that to the next checkpoint, which a connection that stays open may not reach for
/// days: a machine that loses power comes back without the latest changes. A step that had acted
/// then acts again, and a slot that `schedules.db` has as fired has no run.
///
/// `journal_size_limit` is what brings `workflows.db-wal` back down after a backlog. SQLite deletes
/// that file with the last connection and never shortens it before then. A checkpoint is due every
/// 4 MB, so 16 MiB cuts back a backlog and nothing else.
const PRAGMAS: &str = "\
    pragma busy_timeout = 5000;\n\
    pragma journal_mode = WAL;\n\
    pragma synchronous = FULL;\n\
    pragma journal_size_limit = 16777216;\n";

const SCHEMA: &str = "\
CREATE TABLE IF NOT EXISTS runs (
    id             INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    run_key        TEXT    NOT NULL UNIQUE,
    workflow       TEXT    NOT NULL,
    file_path      TEXT    NOT NULL,
    file_hash      TEXT    NOT NULL,
    input          TEXT    NOT NULL,
    cause          TEXT    NOT NULL,
    caused_by_run  TEXT,
    root_task      TEXT,
    finished_at    INTEGER,
    created_at     INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS runs_workflow ON runs (workflow);
CREATE INDEX IF NOT EXISTS runs_unfinished ON runs (finished_at);
-- What crate::readiness's \"a child run finished\" signal filters on — a run key's children are
-- exactly the rows naming it as their caused_by_run (see pour::WorkflowRunPourer::pour_for_workflow
-- 's own caller in attempt.rs's on_run).
CREATE INDEX IF NOT EXISTS runs_caused_by ON runs (caused_by_run);

CREATE TABLE IF NOT EXISTS step_journal (
    id         INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    run_key    TEXT    NOT NULL,
    step_key   TEXT    NOT NULL,
    kind       TEXT    NOT NULL,
    outcome    TEXT    NOT NULL,
    value      TEXT,
    task_id    TEXT,
    ref_key    TEXT,
    created_at INTEGER NOT NULL,
    UNIQUE(run_key, step_key)
);
CREATE INDEX IF NOT EXISTS step_journal_run ON step_journal (run_key, id);

CREATE TABLE IF NOT EXISTS step_pending (
    run_key  TEXT NOT NULL,
    step_key TEXT NOT NULL,
    state    TEXT NOT NULL,
    PRIMARY KEY (run_key, step_key)
);

-- A fact, not a status machine (spec section E): whether a workflow's `schedule`/`event`
-- triggers may fire it. Absent is disabled — see `WorkflowStore::is_enabled`'s own doc for why
-- that default, rather than present-and-true, is what a brand-new workflow file gets.
CREATE TABLE IF NOT EXISTS workflow_enabled (
    workflow   TEXT NOT NULL PRIMARY KEY,
    enabled    INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);
";

/// `runs.caused_by_run` was added after `runs` first shipped — a dev store created before this
/// still has the table without the column, and `CREATE TABLE IF NOT EXISTS` above never alters an
/// existing table. Ignoring "duplicate column" is this crate's own small additive-migration idiom:
/// safe to run on every connect, since the two outcomes (the column already exists, or it gets
/// added) are both fine.
fn migrate(conn: &Connection) -> Result<()> {
    add_column_if_missing(conn, "ALTER TABLE runs ADD COLUMN caused_by_run TEXT")?;
    add_column_if_missing(conn, "ALTER TABLE runs ADD COLUMN finished_at INTEGER")?;
    // ADI-MONO-151: a consecutive-transient-bun-crash streak, and the backoff deadline it
    // implies — a fact on the run row so it survives an `adi-app` restart, same reasoning as
    // `caused_by_run`/`finished_at` above.
    add_column_if_missing(
        conn,
        "ALTER TABLE runs ADD COLUMN crash_streak INTEGER NOT NULL DEFAULT 0",
    )?;
    add_column_if_missing(conn, "ALTER TABLE runs ADD COLUMN next_attempt_at INTEGER")
}

/// Run an `ALTER TABLE ... ADD COLUMN` that is safe to repeat on every connect: the one failure
/// mode it's expected to hit (the column is already there, from an earlier connection or an
/// earlier version of this store) is swallowed; anything else is a real error.
fn add_column_if_missing(conn: &Connection, sql: &str) -> Result<()> {
    match conn.execute(sql, []) {
        Ok(_) => Ok(()),
        Err(e) if e.to_string().contains("duplicate column") => Ok(()),
        Err(e) => Err(Error::Store(anyhow::anyhow!("couldn't migrate runs: {e}"))),
    }
}

/// The one connection a process keeps to a `workflows.db`. Every [`WorkflowStore`] on that file
/// shares it: the first call that needs it opens it, and it closes with the last of those handles.
/// A service holds one for life, in its [`Engine`](crate::Engine); a command leaves none behind.
///
/// It is kept because this store is polled, every second and again for every unfinished run. While
/// nobody else has the database open, opening it creates `workflows.db-wal` and `workflows.db-shm`
/// and closing it deletes them, so with a connection per call a poll that finds nothing would still
/// need three free descriptors and room on the disk. One that is already open goes on reading.
///
/// Callers queue for it, readers included: while one waits out its busy timeout on another
/// process's write lock, every other thread's call waits too.
///
/// Somebody may delete the database while a service has it open, or put another in its place. SQLite
/// does not look before a write in WAL mode. It goes on committing to files nobody else will ever
/// open, and reports success. So every call first looks whether the connection still has the
/// database open, all three of its [`Files`]. `workflows.db` alone would not do. A call in the
/// middle of an `rm workflows.db*` creates a new database, and loses the new `workflows.db-wal` to
/// the rest of that `rm`.
#[derive(Debug)]
struct Shared {
    path: PathBuf,
    /// `None` until a call needs it, and again after an open that failed.
    open: Mutex<Option<Open>>,
}

#[derive(Debug)]
struct Open {
    conn: Connection,
    files: Files,
}

impl Shared {
    /// What this process's other handles on the database at `path` already share, or something new
    /// to share when there are none.
    fn of(path: PathBuf) -> Arc<Self> {
        // Weak, so that it is the handles that keep a connection open and never this map.
        static SHARED: Mutex<BTreeMap<PathBuf, Weak<Shared>>> = Mutex::new(BTreeMap::new());

        let mut shared = SHARED.lock().unwrap_or_else(PoisonError::into_inner);
        if let Some(existing) = shared.get(&path).and_then(Weak::upgrade) {
            return existing;
        }
        shared.retain(|_, other| other.strong_count() > 0);
        let new = Arc::new(Self {
            path: path.clone(),
            open: Mutex::new(None),
        });
        shared.insert(path, Arc::downgrade(&new));
        new
    }

    /// The connection, for this caller alone until the guard is dropped. It is opened here when
    /// nothing has opened it yet, and again when what it has open is no longer the database.
    ///
    /// Every other call in the process waits for whoever holds it, so it is for running statements
    /// and nothing else. A [`WorkflowStore`] method called while holding it would wait here for
    /// good.
    ///
    /// # Errors
    /// [`Error::Store`] with whatever kept it from being opened. The next call tries again.
    fn lock(&self) -> Result<Guard<'_>> {
        let mut open = self.open.lock().unwrap_or_else(PoisonError::into_inner);
        if (open.as_ref()).is_some_and(|open| !open.files.are_the_database()) {
            // Closed before the next one is opened, not replaced by it. When only `workflows.db`
            // went, both have the same `-shm` open, and closing a file releases every POSIX lock
            // the process has on it: this one would take the locks of the next one with it.
            *open = None;
        }
        if open.is_none() {
            *open = Some(self.connect()?);
        }
        Ok(Guard(open))
    }

    fn connect(&self) -> Result<Open> {
        if let Some(dir) = self.path.parent() {
            std::fs::create_dir_all(dir).map_err(|e| {
                Error::Store(anyhow::anyhow!("couldn't create {}: {e}", dir.display()))
            })?;
        }
        let conn = Connection::open(&self.path)
            .map_err(|e| Error::Store(anyhow::anyhow!("couldn't open workflows.db: {e}")))?;
        conn.execute_batch(PRAGMAS)
            .map_err(|e| Error::Store(anyhow::anyhow!("couldn't configure workflows.db: {e}")))?;
        // SQLite opens the other two files for the first read. The schema would be one, but on a new
        // database it takes the longest, and what is deleted meanwhile is noticed only afterwards.
        conn.execute_batch("SELECT count(*) FROM sqlite_schema")
            .map_err(|e| Error::Store(anyhow::anyhow!("couldn't read workflows.db: {e}")))?;
        let files = Files::of(&conn, &self.path);
        conn.execute_batch(SCHEMA).map_err(|e| {
            Error::Store(anyhow::anyhow!("couldn't create the workflows schema: {e}"))
        })?;
        migrate(&conn)?;
        Ok(Open { conn, files })
    }
}

/// The files a connection has open: `workflows.db`, `workflows.db-wal` and `workflows.db-shm`.
#[derive(Debug)]
struct Files {
    paths: [PathBuf; 3],
    ids: [Option<FileId>; 3],
}

/// Device and inode, which tell a file from another one that has taken its path.
type FileId = (u64, u64);

impl Files {
    /// Those of `conn`, which was opened at `path` and has read the database since.
    fn of(conn: &Connection, path: &Path) -> Self {
        // Where a link at `path` leads, SQLite has the other two beside that file.
        let database = conn.path().map_or(path, Path::new);
        let paths = ["", "-wal", "-shm"].map(|suffix| {
            let mut path = database.as_os_str().to_owned();
            path.push(suffix);
            PathBuf::from(path)
        });
        let mut ids = paths.each_ref().map(|path| id_of(path));
        // Without the other two on a filesystem that cannot share memory.
        let mode = conn.pragma_query_value(None, "journal_mode", |row| row.get::<_, String>(0));
        let one_is_gone = ids.contains(&None) && mode.is_ok_and(|mode| mode == "wal");
        if one_is_gone || has_moved(conn) {
            // Deleted since it was opened. What is there now is not what `conn` has.
            ids = [None; 3];
        }
        Self { paths, ids }
    }

    /// Whether they are still what anybody else would open.
    fn are_the_database(&self) -> bool {
        self.ids[0].is_some() && self.ids == self.paths.each_ref().map(|path| id_of(path))
    }
}

/// Never by opening the file: to close it again would release every lock SQLite has on it.
#[cfg(unix)]
fn id_of(path: &Path) -> Option<FileId> {
    use std::os::unix::fs::MetadataExt as _;
    let file = std::fs::metadata(path).ok()?;
    Some((file.dev(), file.ino()))
}

/// The same for all: SQLite opens its files on Windows without `FILE_SHARE_DELETE`, so nobody can
/// delete or rename one while it is open.
#[cfg(not(unix))]
fn id_of(_: &Path) -> Option<FileId> {
    Some((0, 0))
}

/// The connection while a caller holds it. [`Shared::lock`] says what must not happen then.
struct Guard<'a>(MutexGuard<'a, Option<Open>>);

impl Deref for Guard<'_> {
    type Target = Connection;

    fn deref(&self) -> &Connection {
        let open = self.0.as_ref();
        &open
            .expect("`Shared::lock` opens it before it returns a guard")
            .conn
    }
}

/// Whether the file at `conn`'s path is another one than `conn` has open, or none.
#[cfg(unix)]
fn has_moved(conn: &Connection) -> bool {
    let mut moved = 0;
    conn.file_control(
        Some(rusqlite::MAIN_DB),
        rusqlite::FileControl::HasMoved(&mut moved),
    )
    .is_ok()
        && moved != 0
}

#[cfg(not(unix))]
fn has_moved(_: &Connection) -> bool {
    false
}

/// One started workflow run.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
pub struct RunRow {
    pub run_key: String,
    pub workflow: String,
    pub file_path: String,
    /// The hash of the version this run is pinned to — spec section E: "A run stays pinned to the
    /// file version it started with." That of the workflow file's own content, or, if it imports
    /// others by a relative path, of the one module that is made of them all. Nothing re-reads the
    /// live file for an existing run.
    pub file_hash: String,
    pub input: serde_json::Value,
    pub cause: serde_json::Value,
    /// The run whose own execution caused this one — the parent, for a `ctx.run` child; the
    /// event's own causer, propagated, for a run an event started that was itself an echo of
    /// some run's activity; `None` for a schedule, a manual start, or an event with no causer of
    /// its own. [`crate::causation`] walks this chain to refuse a workflow re-triggering itself,
    /// directly or through a few hops of other workflows.
    pub caused_by_run: Option<String>,
    pub root_task: Option<String>,
    /// When this run reached a terminal state (completed or failed), or `None` while still
    /// in flight — what [`WorkflowStore::list_unfinished`] filters on, so a tick's "attempt every
    /// unfinished run" never re-scans a run that is done.
    pub finished_at: Option<u64>,
    pub created_at: u64,
    /// How many consecutive `bun` attempts have ended with no terminal message — a transient
    /// crash (ADI-MONO-151), never a status: [`crate::attempt::Attempt`] resets it to 0 the
    /// moment any attempt makes real progress (a new journal entry), and fails the run outright
    /// once it would reach the crate's own cap rather than letting it grow further.
    pub crash_streak: u32,
    /// When this run may next be attempted, set only while backing off from a transient crash —
    /// [`crate::readiness::Readiness::due`]'s own backoff gate, read straight off this row so the
    /// deadline survives a restart without the in-memory readiness cache remembering anything.
    /// `None` the rest of the time (including for an ordinary suspended run — this is not the
    /// same thing as "waiting on a sleep/task/event").
    pub next_attempt_at: Option<u64>,
}

/// The workflow-run store: `workflows.db` under its own module dir.
///
/// Cheap to clone, and to make again for the same store: a process's handles on one store share
/// one connection to it, opened by the first call that needs it and closed with the last handle.
#[derive(Debug, Clone)]
pub struct WorkflowStore {
    config: Config,
    db: Arc<Shared>,
}

impl Default for WorkflowStore {
    fn default() -> Self {
        Self::open()
    }
}

impl WorkflowStore {
    /// Open the store backed by the standard config (`~/.adi/mono`, honoring `$ADI_DIR`).
    #[must_use]
    pub fn open() -> Self {
        Self::with_config(Config::open())
    }

    /// Open the store backed by a caller-supplied [`Config`] — for tests or alternate installs.
    #[must_use]
    pub fn with_config(config: Config) -> Self {
        let db = Shared::of(config.module(MODULE).raw_path(DB_FILE));
        Self { config, db }
    }

    /// The `workflows-runs` module directory (where `workflows.db` lives).
    #[must_use]
    pub fn dir(&self) -> PathBuf {
        self.config.module(MODULE).dir().to_path_buf()
    }

    /// Claim `run_key` for a brand-new run — the one write every starter (schedule, event,
    /// manual, and a `ctx.run` child) funnels through, so "this run key exists" can never happen
    /// twice.
    ///
    /// # Errors
    /// [`Error::DuplicateRunKey`] if `run_key` is already in use, or [`Error::Store`] on a write
    /// failure.
    // One more positional field (`caused_by_run`) than WF-5's own run-starting half left this
    // at; a `NewRun` struct (mirroring `adi_tasks::NewTask`) would be the fix if another grows
    // onto it, but isn't worth the call-site churn for one field today.
    #[allow(clippy::too_many_arguments)]
    pub fn create_run(
        &self,
        run_key: &str,
        workflow: &str,
        file_path: &str,
        file_hash: &str,
        input: &serde_json::Value,
        cause: &serde_json::Value,
        caused_by_run: Option<&str>,
    ) -> Result<RunRow> {
        let conn = self.db.lock()?;
        let now = adi_config::now_unix();
        let outcome = conn.execute(
            "INSERT INTO runs (run_key, workflow, file_path, file_hash, input, cause, caused_by_run, root_task, finished_at, created_at) \
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, NULL, NULL, ?8)",
            params![
                run_key,
                workflow,
                file_path,
                file_hash,
                input.to_string(),
                cause.to_string(),
                caused_by_run,
                i64::try_from(now).unwrap_or(i64::MAX),
            ],
        );
        match outcome {
            Ok(_) => Ok(RunRow {
                run_key: run_key.to_string(),
                workflow: workflow.to_string(),
                file_path: file_path.to_string(),
                file_hash: file_hash.to_string(),
                input: input.clone(),
                cause: cause.clone(),
                caused_by_run: caused_by_run.map(String::from),
                root_task: None,
                finished_at: None,
                created_at: now,
                crash_streak: 0,
                next_attempt_at: None,
            }),
            Err(e) if is_unique_violation(&e) => Err(Error::DuplicateRunKey(run_key.to_string())),
            Err(e) => Err(Error::Store(anyhow::anyhow!(
                "couldn't claim a run key: {e}"
            ))),
        }
    }

    /// Record the root task a run's `pour` created — a second write because the task itself must
    /// name the run (`workflow_run = run_key`) before it can exist, so the two can't be one
    /// insert. Answers whether this call recorded it: a run keeps the first one it is given, and
    /// of several callers finishing one pour, only one hears `true`.
    ///
    /// # Errors
    /// [`Error::Store`] on a write failure.
    pub fn set_root_task(&self, run_key: &str, task_id: &str) -> Result<bool> {
        let conn = self.db.lock()?;
        let recorded = conn
            .execute(
                "UPDATE runs SET root_task = ?1 WHERE run_key = ?2 AND root_task IS NULL",
                params![task_id, run_key],
            )
            .map_err(|e| Error::Store(anyhow::anyhow!("couldn't record the root task: {e}")))?;
        Ok(recorded == 1)
    }

    /// Mark `run_key` terminal (completed or failed) — what removes it from
    /// [`list_unfinished`](Self::list_unfinished), so a run the engine has already resolved is
    /// never re-attempted.
    ///
    /// # Errors
    /// [`Error::Store`] on a write failure.
    pub fn mark_finished(&self, run_key: &str) -> Result<()> {
        let conn = self.db.lock()?;
        conn.execute(
            "UPDATE runs SET finished_at = ?1 WHERE run_key = ?2",
            params![seq_i64(adi_config::now_unix()), run_key],
        )
        .map_err(|e| Error::Store(anyhow::anyhow!("couldn't mark a run finished: {e}")))?;
        Ok(())
    }

    /// Clear a run's terminal mark — [`crate::rewind`]'s own use: a rewound run needs
    /// [`Engine::run_tick`](crate::Engine::run_tick) to pick it back up and genuinely redo the
    /// discarded work, which a still-set `finished_at` would otherwise hide it from forever.
    ///
    /// # Errors
    /// [`Error::Store`] on a write failure.
    pub fn unfinish(&self, run_key: &str) -> Result<()> {
        let conn = self.db.lock()?;
        conn.execute(
            "UPDATE runs SET finished_at = NULL WHERE run_key = ?1",
            [run_key],
        )
        .map_err(|e| Error::Store(anyhow::anyhow!("couldn't unfinish a run: {e}")))?;
        Ok(())
    }

    /// Every run with a root task that hasn't [`mark_finished`](Self::mark_finished) yet, oldest
    /// first — what a tick drives: "attempt every unfinished run every tick", the same
    /// level-triggered sweep `adi_schedules::tick` and the dispatch tick already are.
    ///
    /// # Errors
    /// [`Error::Store`] on a read failure.
    pub fn list_unfinished(&self) -> Result<Vec<RunRow>> {
        let conn = self.db.lock()?;
        let mut stmt = conn
            .prepare(&format!(
                "SELECT {RUN_COLUMNS} FROM runs \
                 WHERE finished_at IS NULL AND root_task IS NOT NULL ORDER BY id"
            ))
            .map_err(|e| Error::Store(anyhow::anyhow!("couldn't read unfinished runs: {e}")))?;
        let rows = stmt
            .query_map([], row_to_run)
            .map_err(|e| Error::Store(anyhow::anyhow!("couldn't read unfinished runs: {e}")))?;
        rows.collect::<rusqlite::Result<Vec<_>>>()
            .map_err(|e| Error::Store(anyhow::anyhow!("couldn't read a run row: {e}")))
    }

    /// Every run created at `since` (Unix seconds) or later that is still without its root task,
    /// oldest first — what a pour leaves that stopped between its writes, and for a moment every
    /// pour that is under way.
    ///
    /// # Errors
    /// [`Error::Store`] on a read failure.
    pub fn list_half_poured(&self, since: u64) -> Result<Vec<RunRow>> {
        let conn = self.db.lock()?;
        let mut stmt = conn
            .prepare(&format!(
                "SELECT {RUN_COLUMNS} FROM runs \
                 WHERE finished_at IS NULL AND root_task IS NULL AND created_at >= ?1 ORDER BY id"
            ))
            .map_err(|e| Error::Store(anyhow::anyhow!("couldn't read half-poured runs: {e}")))?;
        let rows = stmt
            .query_map([seq_i64(since)], row_to_run)
            .map_err(|e| Error::Store(anyhow::anyhow!("couldn't read half-poured runs: {e}")))?;
        rows.collect::<rusqlite::Result<Vec<_>>>()
            .map_err(|e| Error::Store(anyhow::anyhow!("couldn't read a run row: {e}")))
    }

    /// Hard-delete `run_key` and every journal/pending row of its own — used only by
    /// [`crate::rewind`], to free a child run's key for re-creation when the `ctx.run` step that
    /// made it is discarded. Does not touch anything the deleted run itself created (its root
    /// task, any grandchildren) — see the rewind module's own doc for why that's an accepted,
    /// documented limit rather than a recursive cascade.
    ///
    /// # Errors
    /// [`Error::Store`] on a write failure.
    pub fn delete_run(&self, run_key: &str) -> Result<()> {
        let conn = self.db.lock()?;
        conn.execute("DELETE FROM runs WHERE run_key = ?1", [run_key])
            .map_err(|e| Error::Store(anyhow::anyhow!("couldn't delete a run: {e}")))?;
        conn.execute("DELETE FROM step_journal WHERE run_key = ?1", [run_key])
            .map_err(|e| Error::Store(anyhow::anyhow!("couldn't delete a run's journal: {e}")))?;
        conn.execute("DELETE FROM step_pending WHERE run_key = ?1", [run_key])
            .map_err(|e| {
                Error::Store(anyhow::anyhow!(
                    "couldn't delete a run's pending state: {e}"
                ))
            })?;
        Ok(())
    }

    /// The run `run_key` names, or `None` if nothing has started it.
    ///
    /// # Errors
    /// [`Error::Store`] on a read failure.
    pub fn get_run(&self, run_key: &str) -> Result<Option<RunRow>> {
        let conn = self.db.lock()?;
        conn.query_row(
            &format!("SELECT {RUN_COLUMNS} FROM runs WHERE run_key = ?1"),
            [run_key],
            row_to_run,
        )
        .optional()
        .map_err(|e| Error::Store(anyhow::anyhow!("couldn't read a run: {e}")))
    }

    /// Every run started for `workflow`, oldest first — the audit trail a test asserts "started
    /// exactly once" against, same role as `adi_schedules::ScheduleStore::poured`.
    ///
    /// # Errors
    /// [`Error::Store`] on a read failure.
    pub fn runs_for(&self, workflow: &str) -> Result<Vec<RunRow>> {
        let conn = self.db.lock()?;
        let mut stmt = conn
            .prepare(&format!(
                "SELECT {RUN_COLUMNS} FROM runs WHERE workflow = ?1 ORDER BY created_at, run_key"
            ))
            .map_err(|e| Error::Store(anyhow::anyhow!("couldn't read runs: {e}")))?;
        let rows = stmt
            .query_map([workflow], row_to_run)
            .map_err(|e| Error::Store(anyhow::anyhow!("couldn't read runs: {e}")))?;
        rows.collect::<rusqlite::Result<Vec<_>>>()
            .map_err(|e| Error::Store(anyhow::anyhow!("couldn't read a run row: {e}")))
    }

    /// Whether `workflow`'s `schedule`/`event` triggers may fire it — spec section E: "A workflow
    /// drafted by an agent in chat is saved DISABLED until Igor confirms." Nothing distinguishes an
    /// agent's draft from a human's new file, so every workflow this store has never been told
    /// about reads as disabled — the one default that satisfies that rule regardless of who wrote
    /// the file, without this crate (or anything upstream of it) needing to know who did.
    /// [`Engine::start_manual`](crate::Engine::start_manual) is never gated on this: a disabled
    /// workflow can still be run by hand, which is how a draft gets tried before it is trusted with
    /// its own triggers.
    ///
    /// # Errors
    /// [`Error::Store`] on a read failure.
    pub fn is_enabled(&self, workflow: &str) -> Result<bool> {
        let conn = self.db.lock()?;
        let enabled: Option<i64> = conn
            .query_row(
                "SELECT enabled FROM workflow_enabled WHERE workflow = ?1",
                [workflow],
                |row| row.get(0),
            )
            .optional()
            .map_err(|e| {
                Error::Store(anyhow::anyhow!(
                    "couldn't read a workflow's enabled flag: {e}"
                ))
            })?;
        Ok(enabled == Some(1))
    }

    /// Set whether `workflow`'s `schedule`/`event` triggers may fire it — `adi-mono workflows
    /// enable`/`disable` (WF-6), and the one write an agent's own draft never makes for itself
    /// (see [`is_enabled`](Self::is_enabled)).
    ///
    /// # Errors
    /// [`Error::Store`] on a write failure.
    pub fn set_enabled(&self, workflow: &str, enabled: bool) -> Result<()> {
        let conn = self.db.lock()?;
        conn.execute(
            "INSERT INTO workflow_enabled (workflow, enabled, updated_at) VALUES (?1, ?2, ?3) \
             ON CONFLICT(workflow) DO UPDATE SET enabled = excluded.enabled, updated_at = excluded.updated_at",
            params![workflow, i64::from(enabled), seq_i64(adi_config::now_unix())],
        )
        .map_err(|e| Error::Store(anyhow::anyhow!("couldn't set a workflow's enabled flag: {e}")))?;
        Ok(())
    }

    /// Every run, newest first, capped at `limit` — `adi-mono workflows runs` with no `--workflow`
    /// filter (WF-6); [`runs_for`](Self::runs_for) is the per-workflow, oldest-first audit trail
    /// this is not a replacement for.
    ///
    /// # Errors
    /// [`Error::Store`] on a read failure.
    pub fn list_runs(&self, limit: usize) -> Result<Vec<RunRow>> {
        let conn = self.db.lock()?;
        let mut stmt = conn
            .prepare(&format!(
                "SELECT {RUN_COLUMNS} FROM runs ORDER BY id DESC LIMIT ?1"
            ))
            .map_err(|e| Error::Store(anyhow::anyhow!("couldn't read runs: {e}")))?;
        let rows = stmt
            .query_map([i64::try_from(limit).unwrap_or(i64::MAX)], row_to_run)
            .map_err(|e| Error::Store(anyhow::anyhow!("couldn't read runs: {e}")))?;
        rows.collect::<rusqlite::Result<Vec<_>>>()
            .map_err(|e| Error::Store(anyhow::anyhow!("couldn't read a run row: {e}")))
    }

    /// Whether `run_key` has at least one `ctx.run` child still in flight — the "waiting on child"
    /// signal [`crate::status::waiting_on`] reads when a run has nothing pending of its own (a
    /// `ctx.run` step records no `step_pending` row; the child *run* existing-and-unfinished is the
    /// only memory of it between attempts).
    ///
    /// # Errors
    /// [`Error::Store`] on a read failure.
    pub fn has_unfinished_child(&self, run_key: &str) -> Result<bool> {
        let conn = self.db.lock()?;
        let count: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM runs WHERE caused_by_run = ?1 AND finished_at IS NULL",
                [run_key],
                |row| row.get(0),
            )
            .map_err(|e| {
                Error::Store(anyhow::anyhow!(
                    "couldn't check for an unfinished child run: {e}"
                ))
            })?;
        Ok(count > 0)
    }

    // ---- step journal ---------------------------------------------------------------------

    /// Save a resolved checkpoint. Refuses a repeat of a key already journaled *within this
    /// run* — the `UNIQUE(run_key, step_key)` is what makes a genuine duplicate-key-in-one-
    /// attempt bug (one the TS `ctx` library's own in-process `Set` is the first line of
    /// defence against, since it can refuse before ever reaching the host) impossible to paper
    /// over by racing two attempts of the same run, which [`Engine::run_tick`](crate::Engine) by
    /// design never does concurrently.
    ///
    /// # Errors
    /// [`Error::JournalEntryTooLarge`] if the value's JSON text exceeds
    /// [`MAX_STEP_VALUE_BYTES`], [`Error::DuplicateStepKey`] if `step_key` is already journaled
    /// for this run, or [`Error::Store`] on a write failure.
    pub fn put_step(&self, run_key: &str, record: &StepRecord) -> Result<()> {
        let value = record.outcome.stored_value();
        if let Some(v) = &value
            && v.len() > MAX_STEP_VALUE_BYTES
        {
            return Err(Error::JournalEntryTooLarge(record.step_key.clone()));
        }
        let conn = self.db.lock()?;
        let outcome = conn.execute(
            "INSERT INTO step_journal (run_key, step_key, kind, outcome, value, task_id, ref_key, created_at) \
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
            params![
                run_key,
                record.step_key,
                record.kind.as_str(),
                record.outcome.as_str(),
                value,
                record.task_id,
                record.ref_key,
                seq_i64(adi_config::now_unix()),
            ],
        );
        match outcome {
            Ok(_) => {
                conn.execute(
                    "DELETE FROM step_pending WHERE run_key = ?1 AND step_key = ?2",
                    params![run_key, record.step_key],
                )
                .map_err(|e| Error::Store(anyhow::anyhow!("couldn't clear pending state: {e}")))?;
                Ok(())
            }
            Err(e) if is_unique_violation(&e) => {
                Err(Error::DuplicateStepKey(record.step_key.clone()))
            }
            Err(e) => Err(Error::Store(anyhow::anyhow!("couldn't save a step: {e}"))),
        }
    }

    /// The journaled resolution of `step_key` within `run_key`, if replay has already reached
    /// and resolved it.
    ///
    /// # Errors
    /// [`Error::Store`] on a read failure.
    pub fn get_step(&self, run_key: &str, step_key: &str) -> Result<Option<StepRecord>> {
        let conn = self.db.lock()?;
        conn.query_row(
            "SELECT step_key, kind, outcome, value, task_id, ref_key \
             FROM step_journal WHERE run_key = ?1 AND step_key = ?2",
            params![run_key, step_key],
            row_to_step,
        )
        .optional()
        .map_err(|e| Error::Store(anyhow::anyhow!("couldn't read a step: {e}")))
    }

    /// Every journaled step of `run_key`, in the order they were first resolved — "step N" in
    /// "rewind to step N" means the Nth entry here.
    ///
    /// # Errors
    /// [`Error::Store`] on a read failure.
    pub fn list_steps(&self, run_key: &str) -> Result<Vec<StepRecord>> {
        let conn = self.db.lock()?;
        let mut stmt = conn
            .prepare(
                "SELECT step_key, kind, outcome, value, task_id, ref_key \
                 FROM step_journal WHERE run_key = ?1 ORDER BY id",
            )
            .map_err(|e| Error::Store(anyhow::anyhow!("couldn't read a run's steps: {e}")))?;
        let rows = stmt
            .query_map([run_key], row_to_step)
            .map_err(|e| Error::Store(anyhow::anyhow!("couldn't read a run's steps: {e}")))?;
        rows.collect::<rusqlite::Result<Vec<_>>>()
            .map_err(|e| Error::Store(anyhow::anyhow!("couldn't read a step row: {e}")))
    }

    /// Discard every journal entry after the first `keep` (by resolution order), and every
    /// pending marker of the run — see [`crate::rewind`] for the whole operation, including what
    /// happens to a discarded step's own task or child run. Returns exactly the discarded
    /// records, oldest first, so the caller can act on each.
    ///
    /// # Errors
    /// [`Error::Store`] on a read or write failure.
    pub fn truncate_steps(&self, run_key: &str, keep: usize) -> Result<Vec<StepRecord>> {
        let all = self.list_steps(run_key)?;
        if keep >= all.len() {
            return Ok(Vec::new());
        }
        let discarded = all[keep..].to_vec();
        let conn = self.db.lock()?;
        conn.execute(
            "DELETE FROM step_journal WHERE run_key = ?1 AND id NOT IN \
             (SELECT id FROM step_journal WHERE run_key = ?1 ORDER BY id LIMIT ?2)",
            params![run_key, i64::try_from(keep).unwrap_or(i64::MAX)],
        )
        .map_err(|e| Error::Store(anyhow::anyhow!("couldn't truncate a run's steps: {e}")))?;
        conn.execute("DELETE FROM step_pending WHERE run_key = ?1", [run_key])
            .map_err(|e| {
                Error::Store(anyhow::anyhow!("couldn't clear a run's pending state: {e}"))
            })?;
        Ok(discarded)
    }

    /// A cheap signature of the runs `run_key` has caused ([`RunRow::caused_by_run`]) that have
    /// finished — a count and the latest `finished_at` — the "a child run finished" signal
    /// [`crate::readiness`] polls for every sweep, without loading any child run's full row.
    ///
    /// # Errors
    /// [`Error::Store`] on a read failure.
    pub fn children_signature(&self, run_key: &str) -> Result<(i64, i64)> {
        let conn = self.db.lock()?;
        conn.query_row(
            "SELECT COUNT(*), COALESCE(MAX(finished_at), 0) FROM runs \
             WHERE caused_by_run = ?1 AND finished_at IS NOT NULL",
            [run_key],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .map_err(|e| {
            Error::Store(anyhow::anyhow!(
                "couldn't read a run's children signature: {e}"
            ))
        })
    }

    // ---- pending state (checkpoints not yet resolved) --------------------------------------

    /// Every not-yet-resolved checkpoint's pending marker for `run_key` — in practice at most one,
    /// since a run only ever blocks on the first checkpoint its replay hasn't resolved yet, but
    /// [`crate::readiness`] reads whatever is actually there rather than assuming that invariant.
    ///
    /// # Errors
    /// [`Error::Store`] on a read failure.
    pub fn list_pending(&self, run_key: &str) -> Result<Vec<(String, serde_json::Value)>> {
        let conn = self.db.lock()?;
        let mut stmt = conn
            .prepare("SELECT step_key, state FROM step_pending WHERE run_key = ?1")
            .map_err(|e| Error::Store(anyhow::anyhow!("couldn't read pending state: {e}")))?;
        let rows = stmt
            .query_map([run_key], |row| {
                let step_key: String = row.get(0)?;
                let state: String = row.get(1)?;
                Ok((step_key, state))
            })
            .map_err(|e| Error::Store(anyhow::anyhow!("couldn't read pending state: {e}")))?;
        rows.collect::<rusqlite::Result<Vec<_>>>()
            .map_err(|e| Error::Store(anyhow::anyhow!("couldn't read a pending row: {e}")))
            .map(|rows| {
                rows.into_iter()
                    .map(|(k, s)| {
                        (
                            k,
                            serde_json::from_str(&s).unwrap_or(serde_json::Value::Null),
                        )
                    })
                    .collect()
            })
    }

    /// The pending marker `ctx.waitFor` saved the first time it reached this step, if any.
    ///
    /// # Errors
    /// [`Error::Store`] on a read failure.
    pub fn get_pending(&self, run_key: &str, step_key: &str) -> Result<Option<serde_json::Value>> {
        let conn = self.db.lock()?;
        let found: Option<String> = conn
            .query_row(
                "SELECT state FROM step_pending WHERE run_key = ?1 AND step_key = ?2",
                params![run_key, step_key],
                |row| row.get(0),
            )
            .optional()
            .map_err(|e| Error::Store(anyhow::anyhow!("couldn't read pending state: {e}")))?;
        Ok(found.map(|s| serde_json::from_str(&s).unwrap_or(serde_json::Value::Null)))
    }

    /// Overwrite an already-journaled record's `task_id`/`ref_key` in place — the one case that
    /// legitimately rewrites a journal row rather than inserting a fresh one: a `ctx.run` step
    /// adding its child run key just after resolving, without `put_step` needing to carry that
    /// field through every other caller.
    ///
    /// # Errors
    /// [`Error::Store`] on a write failure.
    pub fn restamp_step(&self, run_key: &str, record: &StepRecord) -> Result<()> {
        let conn = self.db.lock()?;
        conn.execute(
            "UPDATE step_journal SET task_id = ?1, ref_key = ?2 WHERE run_key = ?3 AND step_key = ?4",
            params![record.task_id, record.ref_key, run_key, record.step_key],
        )
        .map_err(|e| Error::Store(anyhow::anyhow!("couldn't restamp a step: {e}")))?;
        Ok(())
    }

    /// Save (or replace) the pending marker for a not-yet-resolved checkpoint.
    ///
    /// # Errors
    /// [`Error::Store`] on a write failure.
    pub fn put_pending(
        &self,
        run_key: &str,
        step_key: &str,
        state: &serde_json::Value,
    ) -> Result<()> {
        let conn = self.db.lock()?;
        conn.execute(
            "INSERT INTO step_pending (run_key, step_key, state) VALUES (?1, ?2, ?3) \
             ON CONFLICT(run_key, step_key) DO UPDATE SET state = excluded.state",
            params![run_key, step_key, state.to_string()],
        )
        .map_err(|e| Error::Store(anyhow::anyhow!("couldn't save pending state: {e}")))?;
        Ok(())
    }

    // ---- transient bun-crash tracking (ADI-MONO-151) ---------------------------------------

    /// Increment `run_key`'s consecutive-transient-crash streak and return the new value —
    /// called once per `bun` attempt that ended with no terminal message.
    /// [`crate::attempt::Attempt`] decides what the new count means (retry after a backoff, or
    /// give up on the run for real); this just persists the count.
    ///
    /// # Errors
    /// [`Error::Store`] on a read or write failure.
    pub fn bump_crash_streak(&self, run_key: &str) -> Result<u32> {
        let conn = self.db.lock()?;
        conn.execute(
            "UPDATE runs SET crash_streak = crash_streak + 1 WHERE run_key = ?1",
            [run_key],
        )
        .map_err(|e| Error::Store(anyhow::anyhow!("couldn't bump a run's crash streak: {e}")))?;
        let streak: i64 = conn
            .query_row(
                "SELECT crash_streak FROM runs WHERE run_key = ?1",
                [run_key],
                |row| row.get(0),
            )
            .map_err(|e| {
                Error::Store(anyhow::anyhow!("couldn't read a run's crash streak: {e}"))
            })?;
        Ok(u32::try_from(streak).unwrap_or(u32::MAX))
    }

    /// Clear `run_key`'s crash streak and any pending backoff deadline — real progress (a new
    /// journal entry) and a terminal outcome both mean whatever run of bad luck was happening is
    /// over.
    ///
    /// # Errors
    /// [`Error::Store`] on a write failure.
    pub fn clear_crash_streak(&self, run_key: &str) -> Result<()> {
        let conn = self.db.lock()?;
        conn.execute(
            "UPDATE runs SET crash_streak = 0, next_attempt_at = NULL WHERE run_key = ?1",
            [run_key],
        )
        .map_err(|e| Error::Store(anyhow::anyhow!("couldn't clear a run's crash streak: {e}")))?;
        Ok(())
    }

    /// Set when `run_key` may next be attempted after a transient crash —
    /// [`crate::readiness::Readiness::due`]'s own backoff gate.
    ///
    /// # Errors
    /// [`Error::Store`] on a write failure.
    pub fn set_next_attempt_at(&self, run_key: &str, at_ms: u64) -> Result<()> {
        let conn = self.db.lock()?;
        conn.execute(
            "UPDATE runs SET next_attempt_at = ?1 WHERE run_key = ?2",
            params![seq_i64(at_ms), run_key],
        )
        .map_err(|e| {
            Error::Store(anyhow::anyhow!(
                "couldn't set a run's next attempt time: {e}"
            ))
        })?;
        Ok(())
    }
}

/// The column list every `runs` read shares, in the order [`row_to_run`] expects.
const RUN_COLUMNS: &str = "run_key, workflow, file_path, file_hash, input, cause, caused_by_run, \
                            root_task, finished_at, created_at, crash_streak, next_attempt_at";

fn row_to_run(row: &Row<'_>) -> rusqlite::Result<RunRow> {
    let input: String = row.get(4)?;
    let cause: String = row.get(5)?;
    let finished_at: Option<i64> = row.get(8)?;
    let created_at: i64 = row.get(9)?;
    let crash_streak: i64 = row.get(10)?;
    let next_attempt_at: Option<i64> = row.get(11)?;
    Ok(RunRow {
        run_key: row.get(0)?,
        workflow: row.get(1)?,
        file_path: row.get(2)?,
        file_hash: row.get(3)?,
        input: serde_json::from_str(&input).unwrap_or(serde_json::Value::Null),
        cause: serde_json::from_str(&cause).unwrap_or(serde_json::Value::Null),
        caused_by_run: row.get(6)?,
        root_task: row.get(7)?,
        finished_at: finished_at.map(|v| u64::try_from(v).unwrap_or(0)),
        created_at: u64::try_from(created_at).unwrap_or(0),
        crash_streak: u32::try_from(crash_streak).unwrap_or(0),
        next_attempt_at: next_attempt_at.map(|v| u64::try_from(v).unwrap_or(0)),
    })
}

fn row_to_step(row: &Row<'_>) -> rusqlite::Result<StepRecord> {
    let kind: String = row.get(1)?;
    let outcome: String = row.get(2)?;
    let value: Option<String> = row.get(3)?;
    let value = value.map(|v| serde_json::from_str(&v).unwrap_or(serde_json::Value::Null));
    Ok(StepRecord {
        step_key: row.get(0)?,
        kind: StepKind::parse(&kind),
        outcome: StepOutcome::from_parts(&outcome, value),
        task_id: row.get(4)?,
        ref_key: row.get(5)?,
    })
}

fn is_unique_violation(e: &rusqlite::Error) -> bool {
    e.sqlite_error_code() == Some(rusqlite::ErrorCode::ConstraintViolation)
}

/// Bind a `u64` timestamp as SQLite's signed `INTEGER` — same narrowing [`crate::store`] applies
/// everywhere a counter crosses the FFI boundary.
fn seq_i64(value: u64) -> i64 {
    i64::try_from(value).unwrap_or(i64::MAX)
}

/// Which `ctx` building block produced a [`StepRecord`] — kept mostly for [`crate::rewind`] to
/// know whether a discarded entry has a task (`Task`/`Ask`) or a child run (`Run`) to clean up.
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "snake_case")]
pub enum StepKind {
    Step,
    Task,
    Run,
    Wait,
    Sleep,
    Ask,
}

impl StepKind {
    #[must_use]
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Step => "step",
            Self::Task => "task",
            Self::Run => "run",
            Self::Wait => "wait",
            Self::Sleep => "sleep",
            Self::Ask => "ask",
        }
    }

    /// Parse a stored kind, defaulting to [`Step`](Self::Step) for anything unrecognized (a
    /// forward-compat row written by a newer build) — matches [`adi_tasks::TaskStatus::parse`]'s
    /// own leniency convention for a column that isn't typed SQL.
    #[must_use]
    pub fn parse(s: &str) -> Self {
        match s {
            "task" => Self::Task,
            "run" => Self::Run,
            "wait" => Self::Wait,
            "sleep" => Self::Sleep,
            "ask" => Self::Ask,
            _ => Self::Step,
        }
    }
}

/// How a checkpoint resolved.
#[derive(Debug, Clone, PartialEq, serde::Serialize)]
#[serde(tag = "outcome", content = "value", rename_all = "snake_case")]
pub enum StepOutcome {
    /// A real value the workflow body receives — `ctx.step`'s return, a completed task's
    /// result, a matched event's payload, or `null` for `ctx.sleep`/a plain `ctx.ask` ack.
    Ok(serde_json::Value),
    /// `ctx.task`/`ctx.run`/`ctx.ask`'s underlying task was given up on — thrown into the
    /// workflow body as `TaskGaveUp`, never just returned.
    GaveUp(String),
    /// A `timeout` elapsed before the checkpoint resolved — returned to the workflow body as
    /// `{timed_out: true}`, never validated against whatever `output` shape the call declared
    /// (it isn't that shape; it's the documented escape hatch).
    TimedOut,
}

impl StepOutcome {
    fn as_str(&self) -> &'static str {
        match self {
            Self::Ok(_) => "ok",
            Self::GaveUp(_) => "gave_up",
            Self::TimedOut => "timed_out",
        }
    }

    /// The JSON text actually stored in `step_journal.value` — `Ok`'s value, or `GaveUp`'s
    /// reason re-encoded as a plain JSON string (so one `value` column covers both); `TimedOut`
    /// stores nothing, since there is nothing but the tag to remember.
    fn stored_value(&self) -> Option<String> {
        match self {
            Self::Ok(v) => Some(serde_json::to_string(v).unwrap_or_else(|_| "null".to_string())),
            Self::GaveUp(reason) => {
                Some(serde_json::to_string(reason).unwrap_or_else(|_| "null".to_string()))
            }
            Self::TimedOut => None,
        }
    }

    fn from_parts(outcome: &str, value: Option<serde_json::Value>) -> Self {
        match outcome {
            "gave_up" => Self::GaveUp(
                value
                    .and_then(|v| v.as_str().map(String::from))
                    .unwrap_or_default(),
            ),
            "timed_out" => Self::TimedOut,
            _ => Self::Ok(value.unwrap_or(serde_json::Value::Null)),
        }
    }
}

/// One resolved checkpoint, as the journal stores it.
#[derive(Debug, Clone, PartialEq, serde::Serialize)]
pub struct StepRecord {
    pub step_key: String,
    pub kind: StepKind,
    pub outcome: StepOutcome,
    /// The task `ctx.task`/`ctx.ask` created, or a child run's root task for `ctx.run` — `None`
    /// for `ctx.step`/`ctx.waitFor`/`ctx.sleep`, which never create one.
    pub task_id: Option<String>,
    /// The child run key, for a `ctx.run` step only — what lets [`crate::rewind`] find the row
    /// to delete alongside its root task.
    pub ref_key: Option<String>,
}

impl StepRecord {
    #[must_use]
    pub fn new(step_key: impl Into<String>, kind: StepKind, outcome: StepOutcome) -> Self {
        Self {
            step_key: step_key.into(),
            kind,
            outcome,
            task_id: None,
            ref_key: None,
        }
    }

    #[must_use]
    pub fn with_task(mut self, task_id: impl Into<String>) -> Self {
        self.task_id = Some(task_id.into());
        self
    }

    #[must_use]
    pub fn with_ref(mut self, ref_key: impl Into<String>) -> Self {
        self.ref_key = Some(ref_key.into());
        self
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn scratch(tag: &str) -> WorkflowStore {
        let root = std::env::temp_dir().join(format!(
            "adi-workflows-store-{tag}-{}-{:?}",
            std::process::id(),
            std::thread::current().id(),
        ));
        let _ = std::fs::remove_dir_all(&root);
        WorkflowStore::with_config(Config::with_root(root))
    }

    /// Give the test's handle up and remove what it left on disk.
    fn discard(store: WorkflowStore) {
        let root = store.config.root().to_path_buf();
        drop(store);
        let _ = std::fs::remove_dir_all(root);
    }

    fn create(store: &WorkflowStore, run_key: &str) {
        store
            .create_run(run_key, "wf", "/wf.ts", "h", &json!({}), &json!({}), None)
            .expect("create a run");
    }

    /// A handle on the same store with a connection of its own, as one in another process has.
    #[cfg(unix)]
    fn in_another_process(store: &WorkflowStore) -> WorkflowStore {
        WorkflowStore {
            config: store.config.clone(),
            db: Arc::new(Shared {
                path: store.db.path.clone(),
                open: Mutex::new(None),
            }),
        }
    }

    fn wal(store: &WorkflowStore) -> PathBuf {
        store.dir().join(format!("{DB_FILE}-wal"))
    }

    #[test]
    fn a_run_round_trips_and_is_found_by_key() {
        let store = scratch("roundtrip");
        assert_eq!(store.get_run("wf@2026-01-01T00:00:00Z").unwrap(), None);

        let run = store
            .create_run(
                "wf@2026-01-01T00:00:00Z",
                "wf",
                "/store/workflows/wf.ts",
                "deadbeef",
                &json!({}),
                &json!({"kind": "schedule"}),
                None,
            )
            .expect("create");
        assert_eq!(run.root_task, None);
        assert!(run.created_at > 0);

        let found = store.get_run("wf@2026-01-01T00:00:00Z").unwrap().unwrap();
        assert_eq!(found, run);
    }

    #[test]
    fn the_same_run_key_can_never_be_claimed_twice() {
        let store = scratch("claim-once");
        store
            .create_run(
                "wf@slot",
                "wf",
                "/f.ts",
                "hash",
                &json!({}),
                &json!({}),
                None,
            )
            .expect("first");
        let second = store.create_run(
            "wf@slot",
            "wf",
            "/f.ts",
            "hash",
            &json!({}),
            &json!({}),
            None,
        );
        assert!(matches!(second, Err(Error::DuplicateRunKey(ref k)) if k == "wf@slot"));
    }

    #[test]
    fn set_root_task_is_a_separate_write_that_shows_up_on_a_later_read() {
        let store = scratch("root-task");
        store
            .create_run(
                "wf@slot",
                "wf",
                "/f.ts",
                "hash",
                &json!({}),
                &json!({}),
                None,
            )
            .expect("create");
        assert!(store.set_root_task("wf@slot", "t1").expect("set root"));
        assert!(!store.set_root_task("wf@slot", "t2").expect("too late"));
        let found = store.get_run("wf@slot").unwrap().unwrap();
        assert_eq!(found.root_task, Some("t1".to_string()));
    }

    #[test]
    fn runs_for_a_workflow_are_ordered_and_scoped_to_it() {
        let store = scratch("runs-for");
        store
            .create_run("a@1", "a", "/a.ts", "h", &json!({}), &json!({}), None)
            .expect("a1");
        store
            .create_run("b@1", "b", "/b.ts", "h", &json!({}), &json!({}), None)
            .expect("b1");
        store
            .create_run("a@2", "a", "/a.ts", "h", &json!({}), &json!({}), None)
            .expect("a2");

        let runs: Vec<String> = store
            .runs_for("a")
            .expect("runs_for")
            .into_iter()
            .map(|r| r.run_key)
            .collect();
        assert_eq!(runs, vec!["a@1".to_string(), "a@2".to_string()]);
    }

    #[test]
    fn a_workflow_never_told_about_is_disabled() {
        let store = scratch("enabled-default");
        assert!(!store.is_enabled("fresh-draft").unwrap());
    }

    #[test]
    fn set_enabled_round_trips_and_is_idempotent() {
        let store = scratch("enabled-roundtrip");
        store.set_enabled("wf", true).expect("enable");
        assert!(store.is_enabled("wf").unwrap());
        store.set_enabled("wf", true).expect("enable again");
        assert!(store.is_enabled("wf").unwrap());
        store.set_enabled("wf", false).expect("disable");
        assert!(!store.is_enabled("wf").unwrap());
        // A different, never-touched workflow is unaffected.
        assert!(!store.is_enabled("other").unwrap());
    }

    #[test]
    fn list_runs_is_newest_first_and_respects_the_limit() {
        let store = scratch("list-runs");
        store
            .create_run("a@1", "a", "/a.ts", "h", &json!({}), &json!({}), None)
            .unwrap();
        store
            .create_run("b@1", "b", "/b.ts", "h", &json!({}), &json!({}), None)
            .unwrap();
        store
            .create_run("a@2", "a", "/a.ts", "h", &json!({}), &json!({}), None)
            .unwrap();

        let all: Vec<String> = store
            .list_runs(10)
            .unwrap()
            .into_iter()
            .map(|r| r.run_key)
            .collect();
        assert_eq!(
            all,
            vec!["a@2".to_string(), "b@1".to_string(), "a@1".to_string()]
        );

        let capped: Vec<String> = store
            .list_runs(2)
            .unwrap()
            .into_iter()
            .map(|r| r.run_key)
            .collect();
        assert_eq!(capped, vec!["a@2".to_string(), "b@1".to_string()]);
    }

    #[test]
    fn has_unfinished_child_tracks_a_child_runs_own_lifecycle() {
        let store = scratch("unfinished-child");
        store
            .create_run(
                "parent@1",
                "parent",
                "/p.ts",
                "h",
                &json!({}),
                &json!({}),
                None,
            )
            .unwrap();
        assert!(!store.has_unfinished_child("parent@1").unwrap());

        store
            .create_run(
                "child@parent@1/step",
                "child",
                "/c.ts",
                "h",
                &json!({}),
                &json!({}),
                Some("parent@1"),
            )
            .unwrap();
        assert!(store.has_unfinished_child("parent@1").unwrap());

        store.mark_finished("child@parent@1/step").unwrap();
        assert!(!store.has_unfinished_child("parent@1").unwrap());
    }

    #[test]
    fn crash_streak_and_backoff_round_trip_and_clear() {
        let store = scratch("crash-streak");
        store
            .create_run("r@1", "r", "/r.ts", "h", &json!({}), &json!({}), None)
            .expect("create");
        assert_eq!(store.get_run("r@1").unwrap().unwrap().crash_streak, 0);

        assert_eq!(store.bump_crash_streak("r@1").unwrap(), 1);
        store
            .set_next_attempt_at("r@1", 123_456_789)
            .expect("set backoff");
        let run = store.get_run("r@1").unwrap().unwrap();
        assert_eq!(run.crash_streak, 1);
        assert_eq!(run.next_attempt_at, Some(123_456_789));

        assert_eq!(store.bump_crash_streak("r@1").unwrap(), 2);

        store.clear_crash_streak("r@1").expect("clear");
        let run = store.get_run("r@1").unwrap().unwrap();
        assert_eq!(run.crash_streak, 0);
        assert_eq!(run.next_attempt_at, None);
    }

    #[test]
    fn input_and_cause_round_trip_as_real_json_not_strings() {
        let store = scratch("json");
        let input = json!({"topic": "quarterly review"});
        let cause = json!({"kind": "event", "seq": 42, "name": "adi.tasks.created"});
        store
            .create_run("wf@evt:42", "wf", "/f.ts", "h", &input, &cause, None)
            .expect("create");
        let found = store.get_run("wf@evt:42").unwrap().unwrap();
        assert_eq!(found.input, input);
        assert_eq!(found.cause, cause);
    }

    /// With a handle made for the one call, which is what the schedule sweep has.
    #[cfg(unix)]
    #[test]
    fn polling_does_not_reopen_the_database() {
        use std::os::unix::fs::MetadataExt as _;

        let store = scratch("polling");
        create(&store, "wf@1");
        let inode = || std::fs::metadata(wal(&store)).ok().map(|meta| meta.ino());
        let opened = inode().expect("the database stays open after the call that opened it");
        for _ in 0..100 {
            let poll = WorkflowStore::with_config(store.config.clone());
            assert!(!poll.is_enabled("wf").expect("is it enabled"));
            assert!(poll.list_unfinished().expect("list unfinished").is_empty());
        }
        assert_eq!(inode(), Some(opened));
        discard(store);
    }

    /// Which is what a full disk, or a process out of descriptors, is like.
    #[cfg(unix)]
    #[test]
    fn an_open_database_works_where_no_file_can_be_created() {
        use std::os::unix::fs::PermissionsExt as _;

        let store = scratch("no-new-files");
        create(&store, "wf@1");
        let dir = store.dir();
        let chmod = |mode| {
            std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(mode)).expect("chmod");
        };
        chmod(0o500);
        let written = store.set_root_task("wf@1", "t1");
        let read = store.list_unfinished();
        chmod(0o700);
        discard(store);

        written.expect("write");
        assert_eq!(read.expect("read").len(), 1);
    }

    #[test]
    fn the_connection_closes_with_the_last_handle_on_its_store() {
        let first = scratch("last-handle");
        let second = WorkflowStore::with_config(first.config.clone());
        create(&first, "wf@1");
        let (wal, root) = (wal(&first), first.config.root().to_path_buf());

        drop(first);
        assert!(wal.exists(), "another handle still has the database open");
        drop(second);
        assert!(!wal.exists(), "SQLite removes it as the database closes");
        let _ = std::fs::remove_dir_all(root);
    }

    /// An `rm workflows.db*` deletes one file after the other, and a service polls every second. A
    /// call that comes in between creates a database, which then loses its other files to the rest
    /// of that `rm`.
    #[cfg(unix)]
    #[test]
    fn a_database_deleted_while_open_is_created_again() {
        let deletions: [&[&str]; 6] = [
            &["", "-wal", "-shm"],
            &["-shm", "-wal", ""],
            &["-wal", "", "-shm"],
            &[""],
            &["-wal"],
            &["-shm"],
        ];
        for deleted in deletions {
            for polled in [false, true] {
                let store = scratch("deleted");
                create(&store, "wf@before");
                for file in deleted {
                    let path = store.dir().join(format!("{DB_FILE}{file}"));
                    std::fs::remove_file(path).expect("delete");
                    if polled {
                        assert!(!store.is_enabled("wf").expect("is it enabled"));
                    }
                }

                create(&store, "wf@after");
                let command = in_another_process(&store);
                let found = command.list_runs(10).expect("list the runs").len();
                let expected = if deleted.contains(&"") { 1 } else { 2 };
                assert_eq!(found, expected, "{deleted:?}, polled: {polled}");
                command.set_enabled("wf", true).expect("enable");
                assert!(store.is_enabled("wf").expect("is it enabled"));
                drop(command);
                discard(store);
            }
        }
    }

    #[cfg(unix)]
    #[test]
    fn a_database_deleted_with_its_directory_is_created_again() {
        let store = scratch("deleted-directory");
        create(&store, "wf@before");
        std::fs::remove_dir_all(store.dir()).expect("delete the directory");
        create(&store, "wf@after");
        let runs = in_another_process(&store).list_runs(10);
        assert_eq!(runs.expect("list the runs").len(), 1);
        discard(store);
    }

    /// The same `rm`, quicker than the call that creates the database can look at what it has opened,
    /// and a process that is quicker still to put another `workflows.db` in its place.
    #[cfg(unix)]
    #[test]
    fn a_file_deleted_before_it_was_looked_at_is_noticed_all_the_same() {
        for (file, replaced) in [("", false), ("", true), ("-wal", false), ("-shm", false)] {
            let store = scratch("missed");
            create(&store, "wf@1");
            let conn = store.db.lock().expect("the connection");
            let path = store.dir().join(DB_FILE);
            assert!(Files::of(&conn, &path).are_the_database());
            std::fs::remove_file(format!("{}{file}", path.display())).expect("delete");
            if replaced {
                std::fs::write(&path, "").expect("put another in its place");
            }
            let files = Files::of(&conn, &path);
            assert!(!files.are_the_database(), "workflows.db{file}, {replaced}");
            drop(conn);
            discard(store);
        }
    }

    /// A service and the commands run beside it, each of which opens and closes the database. This
    /// takes a second process: SQLite keeps the connections of one process apart by its own
    /// bookkeeping, and only those of different processes by file locks.
    #[test]
    fn two_processes_on_one_store_lose_nothing() {
        const ROOT: &str = "ADI_WORKFLOWS_TEST_ROOT";
        const EACH: usize = 50;
        if let Some(root) = std::env::var_os(ROOT) {
            for n in 0..EACH {
                let command = WorkflowStore::with_config(Config::with_root(&root));
                create(&command, &format!("command@{n}"));
            }
            return;
        }

        let store = scratch("two-processes");
        create(&store, "service@first");
        let mut commands = std::process::Command::new(std::env::current_exe().expect("this test"))
            .args([
                "--exact",
                "store::tests::two_processes_on_one_store_lose_nothing",
            ])
            .env(ROOT, store.config.root())
            .stdout(std::process::Stdio::piped())
            .spawn()
            .expect("start the second process");
        // Not before the commands are under way, so that the two write at the same time.
        while store.get_run("command@0").expect("read").is_none()
            && commands.try_wait().expect("look at it").is_none()
        {
            std::thread::sleep(std::time::Duration::from_millis(1));
        }
        for n in 0..EACH {
            create(&store, &format!("service@{n}"));
        }
        let ended = commands.wait_with_output().expect("wait for it");
        let said = String::from_utf8_lossy(&ended.stdout);
        assert!(ended.status.success(), "{said}");

        let config = store.config.clone();
        drop(store);
        let store = WorkflowStore::with_config(config);
        assert_eq!(store.list_runs(1000).expect("list").len(), 2 * EACH + 1);
        discard(store);
    }

    /// As the attempts of two runs do, beside the requests that show them.
    #[test]
    fn threads_sharing_the_connection_lose_nothing() {
        const THREADS: usize = 8;
        const EACH: usize = 25;
        let store = scratch("threads");
        std::thread::scope(|scope| {
            for thread in 0..THREADS {
                let store = store.clone();
                scope.spawn(move || {
                    let run_key = format!("wf@{thread}");
                    create(&store, &run_key);
                    for n in 0..EACH {
                        let outcome = StepOutcome::Ok(json!(thread));
                        let step = StepRecord::new(n.to_string(), StepKind::Step, outcome);
                        store.put_step(&run_key, &step).expect("journal a step");
                    }
                });
            }
        });
        for thread in 0..THREADS {
            let steps = store.list_steps(&format!("wf@{thread}")).expect("list");
            assert_eq!(steps.len(), EACH);
            let own = StepOutcome::Ok(json!(thread));
            assert!(steps.iter().all(|step| step.outcome == own));
        }
        discard(store);
    }

    /// With `NORMAL` every other test here would pass, and none can cut the power. So this reads
    /// what the connection is set to: as the pragma answers, 2 is `FULL`, and -1 would be no limit.
    #[test]
    fn the_kept_connection_syncs_every_commit_and_limits_its_log() {
        let store = scratch("pragmas");
        let conn = store.db.lock().expect("open");
        let pragma = |name: &str| -> i64 {
            conn.query_row(&format!("pragma {name}"), [], |row| row.get(0))
                .expect("read a pragma")
        };
        assert_eq!(pragma("synchronous"), 2);
        assert_eq!(pragma("journal_size_limit"), 16 * 1024 * 1024);
        drop(conn);
        discard(store);
    }
}
