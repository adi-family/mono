//! The SQLite store `tasks.db` lives in — connection pooling, schema, and the row <-> [`Task`]
//! mapping. Everything here is backend plumbing; the task-tree logic itself (effective status,
//! cycle checks, id assignment) is pure and lives in [`crate::task`], over the whole-table
//! [`TasksDoc`](crate::task::TasksDoc) this module loads and saves. See `lib.rs`'s module docs for
//! why a mutation loads the whole table but saves only what it changed, in one transaction.
//!
//! One file, not the shared `db/global.db`: for the same reason `adi-agents`' `sessions.db` is its
//! own file (see that crate's `store/db.rs`) — platform bookkeeping has no business sitting where a
//! user's own `DROP TABLE` is a normal thing to type.

use std::cell::RefCell;
use std::collections::{BTreeMap, HashMap};
use std::path::{Path, PathBuf};
use std::rc::Rc;

use rusqlite::{Connection, Row};

use crate::error::Error;
use crate::task::{Task, TaskComment, TasksDoc};

/// Applied to every connection, in this order. `busy_timeout` must lead — switching journal mode
/// takes a lock of its own, and would otherwise fail outright against a store another process is
/// mid-write on. The adi-agents `sessions.db` docs work through this the same way.
///
/// `synchronous = FULL` syncs the write-ahead log at every commit. `NORMAL`, the usual companion of
/// WAL, leaves that to the next checkpoint: a machine that loses power comes back without the
/// latest changes, and gives out the outbox ids they used again. The shared event log is a file of
/// its own and may have kept the events it has under those ids. A new event given one of them is
/// then taken for a repeat and dropped, without an error. [`unsynced`] makes the one exception. On
/// macOS a sync stops at the drive's own cache, which a power cut can still lose; `fullfsync` would
/// flush that too, but takes 5 ms a commit where this takes 0.1.
///
/// `journal_size_limit` is what brings `tasks.db-wal` back down after a backlog. SQLite never
/// shortens that file by itself — once a checkpoint has emptied the log, it overwrites the file
/// from its start — and deletes it only when the last connection closes, which never happens while
/// the app is up. Without a limit the file therefore stays as large as the largest backlog it ever
/// held; with one, the first commit after the log starts over truncates the file to it. 16 MiB is
/// more than the log holds in ordinary use (a checkpoint is due every 4 MB, and a mutation adds a
/// few pages), so only a backlog is cut back and an ordinary write still overwrites the file in
/// place.
const PRAGMAS: &str = "\
    pragma busy_timeout = 5000;\n\
    pragma journal_mode = WAL;\n\
    pragma synchronous = FULL;\n\
    pragma journal_size_limit = 16777216;\n";

/// The schema. `IF NOT EXISTS` throughout, so any process may be the one that creates it.
///
/// `tasks_step_id` is a *partial* unique index — `WHERE workflow_run IS NOT NULL AND step_key IS
/// NOT NULL` — so the thousands of ordinary tasks that are neither never collide with each other
/// over two columns that are simply absent; only two rows that both *do* name a run and a key can
/// violate it, which is exactly the `stepId = ${runId}/${key}` uniqueness the spec asks for.
const SCHEMA: &str = "\
CREATE TABLE IF NOT EXISTS tasks (
    id             TEXT    NOT NULL PRIMARY KEY,
    title          TEXT    NOT NULL,
    details        TEXT,
    status         TEXT    NOT NULL DEFAULT 'open',
    project        TEXT,
    cwd            TEXT,
    parent         TEXT,
    tag            TEXT,
    assignee       TEXT,
    created_at     INTEGER NOT NULL DEFAULT 0,
    updated_at     INTEGER NOT NULL DEFAULT 0,
    input          TEXT,
    output_schema  TEXT,
    result         TEXT,
    workflow_run   TEXT,
    step_key       TEXT,
    give_up_reason TEXT,
    start_at       INTEGER,
    due_at         INTEGER
);
CREATE INDEX IF NOT EXISTS tasks_parent ON tasks (parent);
CREATE INDEX IF NOT EXISTS tasks_project ON tasks (project);
-- `workflow_run_signature`'s own index: `tasks_step_id` below covers the same leading column but
-- is partial (`WHERE workflow_run IS NOT NULL AND step_key IS NOT NULL`), so a plain
-- `WHERE workflow_run = ?` can't rely on it in general. A real index, not a workaround.
CREATE INDEX IF NOT EXISTS tasks_workflow_run ON tasks (workflow_run);
CREATE UNIQUE INDEX IF NOT EXISTS tasks_step_id
    ON tasks (workflow_run, step_key)
    WHERE workflow_run IS NOT NULL AND step_key IS NOT NULL;
CREATE TABLE IF NOT EXISTS task_next_id (
    id    INTEGER NOT NULL PRIMARY KEY CHECK (id = 1),
    value INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS task_seq (
    key   TEXT    NOT NULL PRIMARY KEY,
    value INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS task_comments (
    id         TEXT    NOT NULL PRIMARY KEY,
    task_id    TEXT    NOT NULL,
    author     TEXT,
    body       TEXT    NOT NULL,
    created_at INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS task_comments_task ON task_comments (task_id, created_at, id);
CREATE TABLE IF NOT EXISTS task_comment_next_id (
    id    INTEGER NOT NULL PRIMARY KEY CHECK (id = 1),
    value INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS task_blockers (
    task_id    TEXT NOT NULL,
    blocker_id TEXT NOT NULL,
    PRIMARY KEY (task_id, blocker_id)
);
CREATE INDEX IF NOT EXISTS task_blockers_blocker ON task_blockers (blocker_id);
";

/// Whether both id counters have their one row.
const COUNTERS_SEEDED: &str = "\
SELECT EXISTS (SELECT 1 FROM task_next_id) AND EXISTS (SELECT 1 FROM task_comment_next_id)";

/// The one row each id counter lives in. Kept apart from [`SCHEMA`] and run only where
/// [`COUNTERS_SEEDED`] finds a row missing: unlike a `CREATE … IF NOT EXISTS` over something that
/// exists, an `INSERT OR IGNORE` that changes nothing still takes the writer lock — and every
/// process opens a connection first, whether it goes on to write or only to read.
const SEED_COUNTERS: &str = "\
INSERT OR IGNORE INTO task_next_id (id, value) VALUES (1, 0);
INSERT OR IGNORE INTO task_comment_next_id (id, value) VALUES (1, 0);
";

/// The local outbox table — see [`adi_events::outbox`]. Concatenated onto [`SCHEMA`] rather than
/// applied separately so there is exactly one `execute_batch` to get the ordering right against.
const OUTBOX_SCHEMA: &str = adi_events::outbox::SCHEMA;

/// Additive columns introduced after the initial `tasks` table schema. Checked via
/// `PRAGMA table_info(tasks)` before running so opening an already-migrated database takes no
/// writer lock.
const MIGRATIONS: &[(&str, &str)] = &[
    ("start_at", "ALTER TABLE tasks ADD COLUMN start_at INTEGER"),
    ("due_at", "ALTER TABLE tasks ADD COLUMN due_at INTEGER"),
];

/// The columns of a task, in the order [`row_to_task`] reads them and [`write_task`] binds them.
const TASK_COLUMNS: &str = "id, title, details, status, project, cwd, parent, tag, assignee, \
                             created_at, updated_at, input, output_schema, result, workflow_run, \
                             step_key, give_up_reason, start_at, due_at";

/// The parameters [`write_task`] binds, one for each of [`TASK_COLUMNS`].
const TASK_PARAMS: &str = "?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16,?17,?18,?19";

// One connection per thread per database — see adi-agents' `sessions.db` for the measurement that
// justifies caching rather than opening fresh each call.
thread_local! {
    static CONNS: RefCell<HashMap<PathBuf, Rc<Connection>>> = RefCell::new(HashMap::new());
}

/// The connection for `path` on this thread, opening (and preparing) it on first use.
pub(crate) fn conn(path: &Path) -> Result<Rc<Connection>, Error> {
    CONNS.with(|cache| {
        if let Some(existing) = cache.borrow().get(path) {
            return Ok(Rc::clone(existing));
        }
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent)
                .map_err(|e| sql_err_io("create the directory for", e))?;
        }
        let mut connection = Connection::open(path).map_err(|e| sql_err("open", e))?;
        connection
            .execute_batch(PRAGMAS)
            .map_err(|e| sql_err("configure", e))?;
        connection
            .execute_batch(SCHEMA)
            .map_err(|e| sql_err("create the schema in", e))?;
        apply_migrations(&connection)?;
        let seeded: bool = connection
            .query_row(COUNTERS_SEEDED, [], |row| row.get(0))
            .map_err(|e| sql_err("check the id counters in", e))?;
        if !seeded {
            connection
                .execute_batch(SEED_COUNTERS)
                .map_err(|e| sql_err("seed the id counters in", e))?;
        }
        connection
            .execute_batch(OUTBOX_SCHEMA)
            .map_err(|e| sql_err("create the outbox table in", e))?;
        // Every transaction in the store that writes reads first. Reserve the writer before taking
        // that read snapshot: a deferred transaction cannot upgrade a stale WAL snapshot, and
        // SQLite returns BUSY immediately instead of honoring busy_timeout. A transaction that
        // only reads must not reserve it, and opts out through `begin_read`.
        connection.set_transaction_behavior(rusqlite::TransactionBehavior::Immediate);
        let connection = Rc::new(connection);
        cache
            .borrow_mut()
            .insert(path.to_path_buf(), Rc::clone(&connection));
        Ok(connection)
    })
}

/// Begin the transaction a read-only caller reads in. Deferred, so under WAL it is a snapshot of
/// the last commit: it waits for nothing a writer holds and holds nothing a writer needs, where
/// the connection's default (see [`conn`]) would queue the read for the writer lock like a save.
/// For reads alone — a write from inside it fails BUSY at once, without waiting, if another writer
/// has committed since the snapshot was taken.
pub(crate) fn begin_read(conn: &Connection) -> Result<rusqlite::Transaction<'_>, Error> {
    rusqlite::Transaction::new_unchecked(conn, rusqlite::TransactionBehavior::Deferred)
        .map_err(|e| sql_err("begin a transaction in", e))
}

/// Run `f` with what it commits through `conn` left for a later commit to sync. Only for a write
/// that is made again if it is lost.
pub(crate) fn unsynced<T>(conn: &Connection, f: impl FnOnce() -> T) -> Result<T, Error> {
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
pub(crate) fn forget_connections() {
    CONNS.with(|cache| cache.borrow_mut().clear());
}

pub(crate) fn sql_err(doing: &str, e: rusqlite::Error) -> Error {
    Error::Store(anyhow::anyhow!("couldn't {doing} the task database: {e}"))
}

fn sql_err_io(doing: &str, e: std::io::Error) -> Error {
    Error::Store(anyhow::anyhow!("couldn't {doing} the task database: {e}"))
}

/// Read every row — both counters and the whole task table — inside `tx`.
pub(crate) fn load(tx: &Connection) -> Result<TasksDoc, Error> {
    let next_id: u64 = tx
        .query_row("SELECT value FROM task_next_id WHERE id = 1", [], |row| {
            row.get(0)
        })
        .map_err(|e| sql_err("read the next-id counter in", e))?;
    let mut seq = BTreeMap::new();
    {
        let mut stmt = tx
            .prepare("SELECT key, value FROM task_seq")
            .map_err(|e| sql_err("read the per-project counters in", e))?;
        let mut rows = stmt
            .query([])
            .map_err(|e| sql_err("read the per-project counters in", e))?;
        while let Some(row) = rows
            .next()
            .map_err(|e| sql_err("read the per-project counters in", e))?
        {
            let key: String = row.get(0).map_err(|e| sql_err("read", e))?;
            let value: u64 = row.get(1).map_err(|e| sql_err("read", e))?;
            seq.insert(key, value);
        }
    }
    let mut tasks = read_tasks(tx, "", [])?;
    let edges = read_blockers(tx)?;
    attach_blockers(&mut tasks, &edges);
    Ok(TasksDoc {
        next_id,
        seq,
        tasks,
    })
}

/// The number of direct children, finished ones included, of each task that has any, by its id.
pub(crate) type ChildTotals = Vec<(String, usize)>;

/// All stored `(task_id, blocker_id)` edges.
pub(crate) type BlockerEdges = Vec<(String, String)>;

/// What a listing only open tasks can match needs: those tasks, the child totals, and all blocker
/// edges so both `blocked_by_open` and `blocks` stay exact. The totals come off the `tasks_parent`
/// index, so no finished task is read for them.
///
/// Takes a transaction, not any connection, because all reads have to be of one commit: a child or
/// blocker created in between would be counted without being among the open tasks, and pass for
/// finished.
pub(crate) fn load_open(
    tx: &rusqlite::Transaction<'_>,
) -> Result<(Vec<Task>, ChildTotals, BlockerEdges), Error> {
    let mut open = read_tasks(
        tx,
        "WHERE status NOT IN (?1, ?2, ?3)",
        crate::task::TaskStatus::NOT_OPEN,
    )?;
    let child_totals = tx
        .prepare("SELECT parent, COUNT(*) FROM tasks WHERE parent IS NOT NULL GROUP BY parent")
        .and_then(|mut stmt| {
            stmt.query_map([], |row| Ok((row.get(0)?, row.get(1)?)))?
                .collect()
        })
        .map_err(|e| sql_err("count the children in", e))?;
    let edges = read_blockers(tx)?;
    attach_blockers(&mut open, &edges);
    Ok((open, child_totals, edges))
}

fn read_blockers(tx: &Connection) -> Result<BlockerEdges, Error> {
    let mut stmt = tx
        .prepare(
            "SELECT task_id, blocker_id FROM task_blockers ORDER BY task_id ASC, blocker_id ASC",
        )
        .map_err(|e| sql_err("read the task blockers table in", e))?;
    let rows = stmt
        .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))
        .map_err(|e| sql_err("read the task blockers table in", e))?;
    rows.collect::<rusqlite::Result<Vec<_>>>()
        .map_err(|e| sql_err("read a blocker row in", e))
}

fn attach_blockers(tasks: &mut [Task], edges: &[(String, String)]) {
    if edges.is_empty() {
        return;
    }
    let mut by_task: HashMap<&str, Vec<String>> = HashMap::new();
    for (task_id, blocker_id) in edges {
        by_task
            .entry(task_id.as_str())
            .or_default()
            .push(blocker_id.clone());
    }
    for task in tasks {
        if let Some(mut blockers) = by_task.remove(task.id.as_str()) {
            blockers.sort();
            blockers.dedup();
            task.blocked_by = blockers;
        }
    }
}

/// The rows of the task table that `condition` keeps, by creation time and then id.
///
/// Put in that order here, not by the statement: no index has it, and SQLite sorts whole rows,
/// through a temporary file once they pass 2 MB. On a store of 2,000 tasks that is 11 MB written
/// per listing, and the dispatcher lists once a second.
fn read_tasks(
    tx: &Connection,
    condition: &str,
    params: impl rusqlite::Params,
) -> Result<Vec<Task>, Error> {
    let mut stmt = tx
        .prepare(&format!("SELECT {TASK_COLUMNS} FROM tasks {condition}"))
        .map_err(|e| sql_err("read the task table in", e))?;
    let mut rows = stmt
        .query(params)
        .map_err(|e| sql_err("read the task table in", e))?;
    let mut tasks = Vec::new();
    while let Some(row) = rows
        .next()
        .map_err(|e| sql_err("read the task table in", e))?
    {
        tasks.push(row_to_task(row).map_err(|e| sql_err("read a row of the task table in", e))?);
    }
    tasks.sort_unstable_by(|a, b| (a.created_at, &a.id).cmp(&(b.created_at, &b.id)));
    Ok(tasks)
}

/// Whether the store has never held anything: no task, and neither id counter ever advanced. The
/// counters count as content — a table emptied by deleting its tasks has still handed out their
/// ids, and [`save`] would wind the counters back to whatever it was given.
pub(crate) fn is_empty(tx: &Connection) -> Result<bool, Error> {
    tx.query_row(
        "SELECT NOT EXISTS (SELECT 1 FROM tasks) \
            AND NOT EXISTS (SELECT 1 FROM task_seq) \
            AND NOT EXISTS (SELECT 1 FROM task_next_id WHERE value <> 0)",
        [],
        |row| row.get(0),
    )
    .map_err(|e| sql_err("check for existing tasks in", e))
}

/// Replace the whole stored state with `doc` inside `tx`, a full delete-then-reinsert. For the
/// legacy import alone, which brings a whole document to a store holding nothing: it writes as much
/// as the table holds, so a mutation goes through [`save_changes`].
pub(crate) fn save(tx: &Connection, doc: &TasksDoc) -> Result<(), Error> {
    tx.execute("DELETE FROM task_blockers", [])
        .map_err(|e| sql_err("clear the task blockers table in", e))?;
    tx.execute("DELETE FROM tasks", [])
        .map_err(|e| sql_err("clear the task table in", e))?;
    for task in &doc.tasks {
        insert_task(tx, task)?;
        insert_task_blockers(tx, &task.id, &task.blocked_by)?;
    }
    write_next_id(tx, doc.next_id)?;
    tx.execute("DELETE FROM task_seq", [])
        .map_err(|e| sql_err("clear the per-project counters in", e))?;
    for (key, value) in &doc.seq {
        write_seq(tx, key, *value)?;
    }
    Ok(())
}

/// Take the stored state from `before` to `after`, writing only the tasks and counters that differ.
/// `before` must be what [`load`] returned in this same `tx`: the changes are worked out against it
/// alone, and the tables are not read again to check.
///
/// Rows are deleted, then updated, then inserted. The unique index on step ids is checked as each
/// row is written, not at commit, so a task that gives a step id up has to go before the one that
/// takes it. Two kept tasks trading theirs would still collide, but a step id is fixed when its
/// task is created. A project's counter is only ever added or raised, so none has to be deleted.
pub(crate) fn save_changes(
    tx: &Connection,
    before: &TasksDoc,
    after: &TasksDoc,
) -> Result<(), Error> {
    let mut stored: HashMap<&str, &Task> = before
        .tasks
        .iter()
        .map(|task| (task.id.as_str(), task))
        .collect();
    let mut changed = Vec::new();
    let mut added = Vec::new();
    for task in &after.tasks {
        // Taken out of the map, not just looked up: a second task under one id then finds nothing
        // and becomes an insert, which the primary key refuses. Looked up, it would pass for a
        // change to the first and silently overwrite it.
        match stored.remove(task.id.as_str()) {
            Some(same) if same == task => {}
            Some(prev) => changed.push((prev, task)),
            None => added.push(task),
        }
    }
    for id in stored.into_keys() {
        tx.execute(
            "DELETE FROM task_blockers WHERE task_id = ?1 OR blocker_id = ?1",
            [id],
        )
        .map_err(|e| sql_err("delete blockers for a task from", e))?;
        tx.execute("DELETE FROM tasks WHERE id = ?1", [id])
            .map_err(|e| sql_err("delete a row from", e))?;
    }
    for (prev, task) in changed {
        update_task(tx, task)?;
        if prev.blocked_by != task.blocked_by {
            sync_task_blockers(tx, &task.id, &task.blocked_by)?;
        }
    }
    for task in added {
        insert_task(tx, task)?;
        insert_task_blockers(tx, &task.id, &task.blocked_by)?;
    }
    if after.next_id != before.next_id {
        write_next_id(tx, after.next_id)?;
    }
    for (key, value) in &after.seq {
        if before.seq.get(key) != Some(value) {
            write_seq(tx, key, *value)?;
        }
    }
    Ok(())
}

fn write_next_id(tx: &Connection, value: u64) -> Result<(), Error> {
    tx.execute("UPDATE task_next_id SET value = ?1 WHERE id = 1", [value])
        .map_err(|e| sql_err("write the next-id counter in", e))?;
    Ok(())
}

fn write_seq(tx: &Connection, key: &str, value: u64) -> Result<(), Error> {
    tx.execute(
        "INSERT INTO task_seq (key, value) VALUES (?1, ?2) \
         ON CONFLICT (key) DO UPDATE SET value = excluded.value",
        rusqlite::params![key, value],
    )
    .map_err(|e| sql_err("write the per-project counters in", e))?;
    Ok(())
}

fn insert_task(tx: &Connection, task: &Task) -> Result<(), Error> {
    write_task(
        tx,
        &format!("INSERT INTO tasks ({TASK_COLUMNS}) VALUES ({TASK_PARAMS})"),
        task,
    )
}

fn insert_task_blockers(tx: &Connection, task_id: &str, blockers: &[String]) -> Result<(), Error> {
    for blocker_id in blockers {
        tx.execute(
            "INSERT OR IGNORE INTO task_blockers (task_id, blocker_id) VALUES (?1, ?2)",
            rusqlite::params![task_id, blocker_id],
        )
        .map_err(|e| sql_err("insert a task blocker into", e))?;
    }
    Ok(())
}

fn sync_task_blockers(tx: &Connection, task_id: &str, blockers: &[String]) -> Result<(), Error> {
    tx.execute("DELETE FROM task_blockers WHERE task_id = ?1", [task_id])
        .map_err(|e| sql_err("clear task blockers in", e))?;
    insert_task_blockers(tx, task_id, blockers)
}

fn update_task(tx: &Connection, task: &Task) -> Result<(), Error> {
    write_task(
        tx,
        &format!("UPDATE tasks SET ({TASK_COLUMNS}) = ({TASK_PARAMS}) WHERE id = ?1"),
        task,
    )
}

/// Run `sql`, an insert or update of one whole row, with `task` bound to its [`TASK_PARAMS`].
fn write_task(tx: &Connection, sql: &str, task: &Task) -> Result<(), Error> {
    tx.execute(
        sql,
        rusqlite::params![
            task.id,
            task.title,
            task.details,
            task.status.as_str(),
            task.project,
            task.cwd,
            task.parent,
            task.tag,
            task.assignee,
            task.created_at,
            task.updated_at,
            task.input.as_ref().map(ToString::to_string),
            task.output_schema.as_ref().map(ToString::to_string),
            task.result.as_ref().map(ToString::to_string),
            task.workflow_run,
            task.step_key,
            task.give_up_reason,
            task.start_at,
            task.due_at,
        ],
    )
    .map_err(|e| match e.sqlite_error_code() {
        Some(rusqlite::ErrorCode::ConstraintViolation) => {
            Error::DuplicateStepId(task.step_id().unwrap_or_else(|| "<unknown>".to_string()))
        }
        _ => sql_err("write a row to", e),
    })?;
    Ok(())
}

fn row_to_task(row: &Row<'_>) -> rusqlite::Result<Task> {
    let parse_json = |s: Option<String>| s.and_then(|s| serde_json::from_str(&s).ok());
    Ok(Task {
        id: row.get(0)?,
        title: row.get(1)?,
        details: row.get(2)?,
        status: crate::task::TaskStatus::parse(&row.get::<_, String>(3)?),
        project: row.get(4)?,
        cwd: row.get(5)?,
        parent: row.get(6)?,
        blocked_by: Vec::new(),
        tag: row.get(7)?,
        assignee: row.get(8)?,
        created_at: row.get(9)?,
        updated_at: row.get(10)?,
        input: parse_json(row.get(11)?),
        output_schema: parse_json(row.get(12)?),
        result: parse_json(row.get(13)?),
        workflow_run: row.get(14)?,
        step_key: row.get(15)?,
        give_up_reason: row.get(16)?,
        start_at: row.get(17)?,
        due_at: row.get(18)?,
    })
}

/// Apply any missing additive columns on an existing `tasks` table. Inspects `table_info` first so
/// steady-state opens never acquire a writer lock; tolerates a concurrent process adding the same
/// column between the check and the `ALTER TABLE`.
fn apply_migrations(conn: &Connection) -> Result<(), Error> {
    let existing: std::collections::HashSet<String> = {
        let mut stmt = conn
            .prepare("PRAGMA table_info(tasks)")
            .map_err(|e| sql_err("inspect the task table schema in", e))?;
        let rows = stmt
            .query_map([], |row| row.get::<_, String>(1))
            .map_err(|e| sql_err("inspect the task table schema in", e))?;
        rows.collect::<rusqlite::Result<_>>()
            .map_err(|e| sql_err("inspect the task table schema in", e))?
    };
    for (col, sql) in MIGRATIONS {
        if !existing.contains(*col) {
            let _ = conn.execute(sql, []);
        }
    }
    Ok(())
}

pub(crate) fn task_exists(tx: &Connection, id: &str) -> Result<bool, Error> {
    let found: Option<i64> = tx
        .query_row("SELECT 1 FROM tasks WHERE id = ?1", [id], |row| row.get(0))
        .map(Some)
        .or_else(|e| match e {
            rusqlite::Error::QueryReturnedNoRows => Ok(None),
            other => Err(other),
        })
        .map_err(|e| sql_err("check a task in", e))?;
    Ok(found.is_some())
}

pub(crate) fn insert_comment(
    tx: &Connection,
    task_id: &str,
    author: Option<String>,
    body: String,
    created_at: u64,
) -> Result<TaskComment, Error> {
    let prev: u64 = tx
        .query_row(
            "SELECT value FROM task_comment_next_id WHERE id = 1",
            [],
            |row| row.get(0),
        )
        .map_err(|e| sql_err("read the comment next-id counter in", e))?;
    let next = prev + 1;
    tx.execute(
        "UPDATE task_comment_next_id SET value = ?1 WHERE id = 1",
        [next],
    )
    .map_err(|e| sql_err("write the comment next-id counter in", e))?;
    let id = format!("c{next}");
    tx.execute(
        "INSERT INTO task_comments (id, task_id, author, body, created_at) \
         VALUES (?1, ?2, ?3, ?4, ?5)",
        rusqlite::params![id, task_id, author, body, created_at],
    )
    .map_err(|e| sql_err("insert a comment into", e))?;
    tx.execute(
        "UPDATE tasks SET updated_at = ?1 WHERE id = ?2",
        rusqlite::params![created_at, task_id],
    )
    .map_err(|e| sql_err("touch updated_at in", e))?;
    Ok(TaskComment {
        id,
        task_id: task_id.to_string(),
        author,
        body,
        created_at,
    })
}

pub(crate) fn list_comments(tx: &Connection, task_id: &str) -> Result<Vec<TaskComment>, Error> {
    let mut stmt = tx
        .prepare(
            "SELECT id, task_id, author, body, created_at FROM task_comments \
             WHERE task_id = ?1 ORDER BY created_at ASC, id ASC",
        )
        .map_err(|e| sql_err("read comments from", e))?;
    let rows = stmt
        .query_map([task_id], |row| {
            Ok(TaskComment {
                id: row.get(0)?,
                task_id: row.get(1)?,
                author: row.get(2)?,
                body: row.get(3)?,
                created_at: row.get(4)?,
            })
        })
        .map_err(|e| sql_err("read comments from", e))?;
    rows.collect::<rusqlite::Result<Vec<_>>>()
        .map_err(|e| sql_err("read a comment row from", e))
}

pub(crate) fn delete_comment(
    tx: &Connection,
    task_id: &str,
    comment_id: &str,
) -> Result<bool, Error> {
    let removed = tx
        .execute(
            "DELETE FROM task_comments WHERE id = ?1 AND task_id = ?2",
            rusqlite::params![comment_id, task_id],
        )
        .map_err(|e| sql_err("delete a comment from", e))?;
    Ok(removed > 0)
}

pub(crate) fn delete_comments_for_task(tx: &Connection, task_id: &str) -> Result<(), Error> {
    tx.execute("DELETE FROM task_comments WHERE task_id = ?1", [task_id])
        .map_err(|e| sql_err("delete comments for a task from", e))?;
    Ok(())
}
