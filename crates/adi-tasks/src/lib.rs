//! adi-tasks — the adi task tree: a pure library (no CLI, no daemon) over the shared
//! [`adi_config`] store. State lives in one SQLite database (`tasks.db`) under the `tasks` module
//! dir of `~/.adi/mono`, replacing the old `tasks.json` — see the private `db` module for the
//! schema and `Tasks::migrate` for the one-time import of a pre-SQLite file.
//!
//! Tasks form a tree via each task's optional `parent`. Only three states are *stored*
//! (`open` / `done` / `archived`); a task's richer **effective** status (`ready` / `blocked` /
//! `done` / `archived`) is *computed* from that stored state plus its direct children, never
//! persisted — an open task is `blocked` while any direct child is still open, else `ready`.
//!
//! # Why one transaction around a whole-table load and a save of the changes
//!
//! `tasks.json` used to be read whole, edited in memory, and written back whole with no lock at
//! all — two processes racing a mutation could each save over the other's edit. Every mutation
//! here instead opens one SQLite transaction (`BEGIN IMMEDIATE`, set as the connection's default),
//! loads the very same whole-table working set the JSON document used to be (`TasksDoc`), mutates
//! a copy of it with the exact same pure helpers in the private `task` module, and saves what
//! changed before committing. SQLite's own writer lock makes that atomic across processes — a
//! second writer blocks until the first commits, rather than clobbering it.
//!
//! The save compares the mutated copy with what was loaded and writes only the rows that differ,
//! which for most mutations is one. Nothing prunes finished tasks, so a save that rewrote the
//! table whole would put the store's entire history through the write-ahead log on every edit,
//! with every other writer waiting for it.
//!
//! A read stays out of that queue. `list`, `get`, `find_step` and `list_comments` load what they
//! need inside a deferred transaction instead, which under WAL is a snapshot of the last commit
//! and waits for no writer. The dispatcher lists the ready tasks once a second: queued for the
//! writer lock, that read would wait out every save ahead of it, and fail once `busy_timeout` ran
//! out.
//!
//! That listing also has to stay cheap while finished tasks pile up, so `list` loads the open ones
//! alone when no others can match its filter. And rows are sorted here rather than in SQL, where a
//! sort goes through a temporary file once the rows outgrow SQLite's cache.
//!
//! ```
//! # let tmp = std::env::temp_dir().join(format!("adi-tasks-doctest-{}", std::process::id()));
//! # let _ = std::fs::remove_dir_all(&tmp);
//! use adi_tasks::Tasks;
//!
//! # let store = Tasks::with_config(adi_config::Config::with_root(&tmp));
//! // In real code: let store = Tasks::open();
//! let root = store.create("ship it".into(), None, None, None, None, None)?;
//! assert_eq!(root.task.id, "t1");
//!
//! let child = store.create("subtask".into(), None, None, None, Some("t1".into()), None)?;
//! // The parent is now blocked by its still-open child.
//! assert_eq!(store.get("t1")?.children_open, 1);
//!
//! store.complete(&child.task.id, None)?;
//! # std::fs::remove_dir_all(&tmp).ok();
//! # Ok::<(), adi_tasks::Error>(())
//! ```

mod db;
mod error;
mod events;
mod task;

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::rc::Rc;

use adi_config::{Config, Module, now_unix};
use rusqlite::Connection;

pub use error::{Error, Result};
pub use events::{
    TaskArchived, TaskCommented, TaskCompleted, TaskCreated, TaskGaveUp, TaskReopened, TaskUpdated,
    event_types,
};
pub use task::{
    EffectiveStatus, NewTask, Task, TaskComment, TaskCommentDeleted, TaskDeleted, TaskPatch,
    TaskStatus, TaskView, moved_dir,
};

use task::{
    ParentChange, TasksDoc, blocks_by_blocker, children_by_parent, clean, count_open_blockers,
    descendants, effective_status, max_num_for_key, normalize_blockers, project_key,
    validate_schedule, waits_on_reaches,
};

/// The config module (`~/.adi/mono/tasks`) the tracker persists under.
const MODULE: &str = "tasks";
/// Legacy module name used by the old task store location. Migrated once and copied forward so
/// existing task trees keep working.
const LEGACY_MODULE: &str = "mcp";
/// The tracker's pre-SQLite document — read once, as a migration source, then renamed to
/// [`BACKUP_FILE`] so it is never read (and never re-imported) again.
const TASKS_FILE: &str = "tasks.json";
/// Where a migrated `tasks.json` is renamed to, in the same module dir it was read from — the
/// backup the migration keeps, so it is reversible: delete `tasks.db`, rename this back, and the
/// store reads the pre-migration data again.
const BACKUP_FILE: &str = "tasks.json.bak";
/// The store's SQLite database.
const DB_FILE: &str = "tasks.db";

/// One row of [`Tasks::workflow_run_signature`]: a task's `id`, `status`, `result`, and
/// `give_up_reason`.
pub type TaskSignatureRow = (
    String,
    TaskStatus,
    Option<serde_json::Value>,
    Option<String>,
);

/// The task tree store: reads and writes `tasks.db` under the `tasks` module dir. Cheap to clone;
/// all state is on disk.
#[derive(Debug, Clone)]
pub struct Tasks {
    config: Config,
}

impl Default for Tasks {
    fn default() -> Self {
        Self::open()
    }
}

impl Tasks {
    /// Open the store backed by the standard config store (`~/.adi/mono`, honoring `$ADI_DIR`).
    #[must_use]
    pub fn open() -> Self {
        Self {
            config: Config::open(),
        }
    }

    /// Open the store backed by a caller-supplied [`Config`] — for tests or alternate installs.
    #[must_use]
    pub fn with_config(config: Config) -> Self {
        Self { config }
    }

    /// The store this tracker reads from.
    #[must_use]
    pub fn config(&self) -> &Config {
        &self.config
    }

    /// The `tasks` module directory: `~/.adi/mono/tasks` (where `tasks.db` lives).
    #[must_use]
    pub fn dir(&self) -> PathBuf {
        self.module().dir().to_path_buf()
    }

    /// The `tasks` config module handle.
    fn module(&self) -> Module {
        self.config.module(MODULE)
    }

    /// The pre-removal storage location (`~/.adi/mono/mcp`), read only as a migration source when
    /// the current module has no `tasks.json` of its own waiting to be imported.
    fn legacy_module(&self) -> Module {
        self.config.module(LEGACY_MODULE)
    }

    fn db_path(&self) -> PathBuf {
        self.module().raw_path(DB_FILE)
    }

    /// This thread's connection, opening (and preparing) it on first use.
    fn conn(&self) -> Result<Rc<Connection>> {
        self.module()
            .ensure_dir()
            .map_err(|e| Error::Store(e.into()))?;
        db::conn(&self.db_path())
    }

    /// Run `f` over the whole-table working set inside one write transaction: load the current
    /// state, let `f` mutate it, save what it changed, and commit — all atomically, so no other
    /// writer's transaction can interleave. See the module docs for why this is one transaction
    /// rather than three. A waiting `tasks.json` is dealt with first, in
    /// [`migrate`](Self::migrate)'s own transaction.
    ///
    /// `f` also returns the [`EventRecord`](adi_events::EventRecord) describing the mutation, and
    /// that record is written into this store's local outbox table **inside the same
    /// transaction**, before it commits — the spec's "producer writes the event in the same
    /// transaction as the state change". A process that crashes after this method returns can
    /// therefore never lose the event; at worst it delays
    /// [`relay_pending_events`](Self::relay_pending_events) reaching the shared log, which the next
    /// successful write (here or from another process) retries. The commit is synced as well, so
    /// losing power does not undo the change. Nor does it cost the event, because the shared log
    /// has synced that by the time the relay deletes its row here.
    ///
    /// # Errors
    /// Whatever `f` returns, plus any transaction or store I/O failure.
    fn with_doc<T>(
        &self,
        f: impl FnOnce(&mut TasksDoc) -> Result<(T, adi_events::EventRecord)>,
    ) -> Result<T> {
        let conn = self.conn()?;
        self.migrate(&conn)?;
        let tx = conn
            .unchecked_transaction()
            .map_err(|e| db::sql_err("begin a transaction in", e))?;
        let before = db::load(&tx)?;
        let mut doc = before.clone();
        let (result, record) = f(&mut doc)?;
        db::save_changes(&tx, &before, &doc)?;
        adi_events::outbox::write(&tx, &record.name, &record.payload)
            .map_err(|e| Error::Store(e.into()))?;
        tx.commit()
            .map_err(|e| db::sql_err("commit a transaction in", e))?;
        // Best-effort: the event is already durable in the outbox row just committed above, so a
        // relay failure here only delays it reaching the shared log, never loses it.
        let _ = self.relay_pending_events();
        Ok(result)
    }

    /// Run a read-only `f` in one read snapshot ([`db::begin_read`]), so that everything it reads
    /// is of the same commit. Like [`with_doc`](Self::with_doc) it deals with a waiting
    /// `tasks.json` first, so a store nobody has written to since the old `tasks.json` days still
    /// shows its tasks on its very first `list`/`get`. Unlike it, it does not take the writer lock
    /// — the import has committed by the time the snapshot is taken, so there is nothing left for
    /// a read to serialize against.
    ///
    /// # Errors
    /// Whatever `f` returns, plus any transaction or store I/O failure.
    fn with_snapshot<T>(
        &self,
        f: impl FnOnce(&rusqlite::Transaction<'_>) -> Result<T>,
    ) -> Result<T> {
        let conn = self.conn()?;
        self.migrate(&conn)?;
        let tx = db::begin_read(&conn)?;
        let read = f(&tx)?;
        tx.commit()
            .map_err(|e| db::sql_err("commit a transaction in", e))?;
        Ok(read)
    }

    /// Run a read-only `f` over the current working set, saving nothing back. It is loaded in a
    /// snapshot of its own ([`with_snapshot`](Self::with_snapshot)), and `f` runs on the loaded
    /// copy once that snapshot is released.
    ///
    /// # Errors
    /// Whatever `f` returns, plus any transaction or store I/O failure.
    fn with_doc_readonly<T>(&self, f: impl FnOnce(&TasksDoc) -> Result<T>) -> Result<T> {
        f(&self.with_snapshot(|tx| db::load(tx))?)
    }

    /// Deal with a legacy `tasks.json` (the current module's own, or else the pre-removal `mcp`
    /// module's) for as long as one exists. Into a store that has never held anything it is
    /// imported, then renamed to [`BACKUP_FILE`]. Beside a store already in use it is never
    /// imported — `db::save` replaces the whole table with what it is given — but moved aside to
    /// `tasks.json.conflict-<unix time>`, with one warning naming that file.
    ///
    /// Runs in a transaction of its own, so call it before the caller's `BEGIN`, never inside it:
    /// a command that then fails (an unknown id is enough) would roll the import back with the
    /// file already renamed away, and nothing would import it again. The rename follows the commit
    /// for the same reason. A crash, or a second process arriving, between the two is safe: the
    /// file is by then one beside a store already in use, and is moved aside rather than imported
    /// twice.
    ///
    /// # Errors
    /// Any I/O or parse failure other than the source file being absent.
    fn migrate(&self, conn: &Connection) -> Result<()> {
        let module = self.module();
        let legacy = self.legacy_module();
        let (source, backup, bytes) = if let Some(bytes) = module
            .read_raw(TASKS_FILE)
            .map_err(|e| Error::Store(e.into()))?
        {
            (
                module.raw_path(TASKS_FILE),
                module.raw_path(BACKUP_FILE),
                bytes,
            )
        } else if let Some(bytes) = legacy
            .read_raw(TASKS_FILE)
            .map_err(|e| Error::Store(e.into()))?
        {
            (
                legacy.raw_path(TASKS_FILE),
                legacy.raw_path(BACKUP_FILE),
                bytes,
            )
        } else {
            return Ok(());
        };
        let tx = conn
            .unchecked_transaction()
            .map_err(|e| db::sql_err("begin a transaction in", e))?;
        if db::is_empty(&tx)? {
            let doc: TasksDoc =
                serde_json::from_slice(&bytes).map_err(|e| Error::Store(e.into()))?;
            db::save(&tx, &doc)?;
            tx.commit()
                .map_err(|e| db::sql_err("commit a transaction in", e))?;
            move_legacy_file(&source, &backup)?;
            return Ok(());
        }
        // Still under the write lock, which is what makes picking an unused name and renaming to
        // it one step among the processes that may be refusing this same file. Released before
        // the warning, which writes to another database.
        let conflict = unused_conflict_path(&source);
        let moved = move_legacy_file(&source, &conflict)?;
        drop(tx);
        if moved {
            self.warn_refused(&source, &conflict);
        }
        Ok(())
    }

    /// Say that the legacy file `source` was not imported and where it went: on stderr for whoever
    /// ran the command, and in the diagnostics store because a service's stderr is a log file
    /// nobody is reading.
    fn warn_refused(&self, source: &Path, conflict: &Path) {
        use adi_events::diagnostics::{Diagnostic, Level, complain};

        let message = format!(
            "{} was found beside a task store that is already in use; importing it would replace \
             every task, so it was moved to {} instead",
            source.display(),
            conflict.display()
        );
        complain(&format!("adi-tasks: {message}"));
        // Best-effort: stderr has it already, and a warning must not fail the call it is about.
        let _ = adi_events::Events::with_config(self.config.clone()).report(&Diagnostic {
            level: Level::Warning,
            source: "adi-tasks".into(),
            area: "legacy import".into(),
            message,
            context: serde_json::Value::Null,
            event_key: None,
        });
    }

    /// The name [`with_doc`](Self::with_doc)'s outbox rows are relayed under — part of the
    /// idempotency key [`adi_events::outbox::relay`] mints, so it must never change once anything
    /// has shipped.
    const EVENT_SOURCE: &str = "tasks";

    /// Forward whatever is sitting in this store's local outbox table into the shared event log
    /// (see [`adi_events::outbox::relay`]). [`with_doc`](Self::with_doc) already calls this itself
    /// right after every commit; it is also public so the app can run it on a schedule, which is
    /// what catches up a backlog a crash left unrelayed — nothing here depends on this store ever
    /// being written to again.
    ///
    /// # Errors
    /// [`Error::Store`] if either database can't be reached.
    pub fn relay_pending_events(&self) -> Result<usize> {
        let conn = self.conn()?;
        let log = adi_events::Events::with_config(self.config.clone());
        // The relay deletes a row once the event is in the log, which has synced it by then. The
        // delete needs no sync of its own: one that is lost only brings the row back, and a row
        // relayed twice is appended once.
        db::unsynced(&conn, || {
            adi_events::outbox::relay(&conn, &log, Self::EVENT_SOURCE, 200)
        })?
        .map_err(|e| Error::Store(e.into()))
    }

    /// Build the [`EventRecord`](adi_events::EventRecord) [`with_doc`](Self::with_doc) writes into
    /// the outbox for `event`, translating the (practically never hit, for these static-named,
    /// always-serializable types) encode failure into this store's own error type.
    fn record_of(event: &impl adi_events::Event) -> Result<adi_events::EventRecord> {
        event.to_record().map_err(|e| Error::Store(e.into()))
    }

    /// Create a new `open` task. If `parent` is given (and non-blank) it must already exist. A
    /// six-field front door onto [`create_full`](Self::create_full) for the common case.
    ///
    /// The new task's id follows its project: a project-scoped task gets a Jira-style `<KEY>-<n>`
    /// id (`KEY` is the uppercased project id, `n` a per-key counter); a project-less task keeps
    /// the legacy global `t<n>` id. When no project is given but a parent is, the task inherits
    /// the parent's project so a subtask shares the parent's key — and its `cwd` with it, so
    /// decomposing a task keeps every piece pointed at the same directory.
    ///
    /// # Errors
    /// [`Error::ParentMissing`] for an unknown parent id, or [`Error::Store`] on an I/O failure.
    pub fn create(
        &self,
        title: String,
        details: Option<String>,
        project: Option<String>,
        tag: Option<String>,
        parent: Option<String>,
        cwd: Option<String>,
    ) -> Result<TaskView> {
        self.create_full(NewTask {
            title,
            details,
            project,
            tag,
            parent,
            cwd,
            ..NewTask::default()
        })
    }

    /// Create a new `open` task from the full [`NewTask`] shape — the door a workflow run's
    /// `ctx.task` creates a step through, with `input`/`output_schema`/`workflow_run`/`step_key`
    /// alongside everything [`create`](Self::create) takes.
    ///
    /// # Errors
    /// [`Error::ParentMissing`] for an unknown parent id, [`Error::InvalidOutputSchema`] if
    /// `output_schema` is not valid JSON Schema, [`Error::DuplicateStepId`] if `workflow_run` and
    /// `step_key` repeat a stepId already in use, or [`Error::Store`] on an I/O failure.
    pub fn create_full(&self, new: NewTask) -> Result<TaskView> {
        if let Some(schema) = &new.output_schema {
            validate_schema(schema)?;
        }
        let NewTask {
            title,
            details,
            project,
            tag,
            parent,
            blocked_by,
            cwd,
            assignee,
            start_at,
            due_at,
            input,
            output_schema,
            workflow_run,
            step_key,
        } = new;
        validate_schedule(start_at, due_at)?;
        let view = self.with_doc(move |doc| {
            let parent = clean(parent);
            if let Some(pid) = parent.as_deref()
                && !doc.tasks.iter().any(|t| t.id == pid)
            {
                return Err(Error::ParentMissing(pid.to_string()));
            }
            let blocked_by = normalize_blockers(blocked_by);
            for bid in &blocked_by {
                if !doc.tasks.iter().any(|t| t.id == *bid) {
                    return Err(Error::BlockerMissing(bid.clone()));
                }
            }
            // An explicit value wins; otherwise a subtask inherits from its parent — the project
            // so it lands under the same Jira key, and the working directory because decomposing
            // a task does not move the work: a subtask of "migrate <repo>" is still about that
            // repo, and re-typing the path on every subtask is how one of them ends up pointed
            // somewhere else.
            let inherited = parent
                .as_deref()
                .and_then(|pid| doc.tasks.iter().find(|t| t.id == pid));
            let mut project = clean(project);
            if project.is_none() {
                project = inherited.and_then(|t| t.project.clone());
            }
            let mut cwd = clean(cwd);
            if cwd.is_none() {
                cwd = inherited.and_then(|t| t.cwd.clone());
            }
            if let (Some(run), Some(key)) = (&workflow_run, &step_key)
                && doc.tasks.iter().any(|t| {
                    t.workflow_run.as_deref() == Some(run) && t.step_key.as_deref() == Some(key)
                })
            {
                return Err(Error::DuplicateStepId(format!("{run}/{key}")));
            }
            let id = match project.as_deref() {
                Some(p) => {
                    let key = project_key(p);
                    // Seed the counter from any existing ids so it never collides, then take the
                    // next.
                    let seed = max_num_for_key(&doc.tasks, &key);
                    let n = doc.seq.entry(key.clone()).or_insert(seed);
                    *n += 1;
                    format!("{key}-{n}")
                }
                None => {
                    doc.next_id += 1;
                    format!("t{}", doc.next_id)
                }
            };
            let now = now_unix();
            let task = Task {
                id: id.clone(),
                title,
                details: clean(details),
                status: TaskStatus::Open,
                project,
                cwd,
                parent,
                blocked_by: blocked_by.clone(),
                tag: clean(tag),
                assignee: clean(assignee),
                created_at: now,
                updated_at: now,
                start_at,
                due_at,
                input,
                output_schema,
                result: None,
                workflow_run,
                step_key,
                give_up_reason: None,
            };
            doc.tasks.push(task);
            // Check after pushing so parent -> new_task edges are visible: a new task blocked by
            // its own parent (or any ancestor, directly or transitively) would deadlock.
            for bid in &blocked_by {
                if waits_on_reaches(&doc.tasks, bid, &id) {
                    return Err(Error::BlockerCycle);
                }
            }
            let view = view_of(doc, &id)?;
            let record = Self::record_of(&TaskCreated::new(&view))?;
            Ok((view, record))
        })?;
        Ok(view)
    }

    /// List task views, filtered by any provided stored/computed field.
    ///
    /// # Errors
    /// [`Error::Store`] on an I/O or deserialization failure.
    pub fn list(
        &self,
        project: Option<String>,
        tag: Option<String>,
        status: Option<TaskStatus>,
        effective: Option<EffectiveStatus>,
    ) -> Result<Vec<TaskView>> {
        let project = clean(project);
        let tag = clean(tag);
        let only_open = status == Some(TaskStatus::Open)
            || matches!(
                effective,
                Some(EffectiveStatus::Ready | EffectiveStatus::Blocked)
            );
        let (tasks, child_totals, block_edges) = self.with_snapshot(|tx| {
            if only_open {
                db::load_open(tx)
            } else {
                Ok((db::load(tx)?.tasks, Vec::new(), Vec::new()))
            }
        })?;
        let mut by_parent = children_by_parent(&tasks);
        // A count over the open tasks alone has missed the finished children.
        for (parent, total) in &child_totals {
            by_parent.entry(parent).or_default().total = *total;
        }
        let open_ids: HashSet<&str> = tasks
            .iter()
            .filter(|t| t.status == TaskStatus::Open)
            .map(|t| t.id.as_str())
            .collect();
        let blocks_map: HashMap<&str, Vec<String>> = if only_open {
            let mut out: HashMap<&str, Vec<String>> = HashMap::new();
            for (task_id, blocker_id) in &block_edges {
                out.entry(blocker_id.as_str())
                    .or_default()
                    .push(task_id.clone());
            }
            for list in out.values_mut() {
                list.sort();
                list.dedup();
            }
            out
        } else {
            blocks_by_blocker(&tasks)
        };
        let views = tasks
            .iter()
            .filter(|t| {
                status.is_none_or(|s| t.status == s)
                    && project
                        .as_deref()
                        .is_none_or(|p| t.project.as_deref() == Some(p))
                    && tag.as_deref().is_none_or(|g| t.tag.as_deref() == Some(g))
            })
            .filter_map(|t| {
                let children = by_parent.get(t.id.as_str()).copied().unwrap_or_default();
                let blocked_by_open = count_open_blockers(t, &open_ids);
                // Decided from the counts, before the clone: the dispatcher asks for `ready`
                // once a second and keeps a fraction of a table that is mostly finished work.
                effective
                    .is_none_or(|e| effective_status(t.status, children, blocked_by_open) == e)
                    .then(|| {
                        let blocks = blocks_map.get(t.id.as_str()).cloned().unwrap_or_default();
                        TaskView::with_rollups(t.clone(), children, blocked_by_open, blocks)
                    })
            })
            .collect();
        Ok(views)
    }

    /// Get one task view by id.
    ///
    /// # Errors
    /// [`Error::NotFound`] if there is no such task, or [`Error::Store`] on an I/O failure.
    pub fn get(&self, id: &str) -> Result<TaskView> {
        self.with_doc_readonly(|doc| view_of(doc, id))
    }

    /// The stored status of one task by id, or `None` when no task has that id.
    ///
    /// One primary-key lookup rather than loading the whole table the way [`get`](Self::get) does,
    /// for callers on a once-a-second sweep (`adi-agents::goals::tick`) that only need to know
    /// whether a task is done.
    ///
    /// # Errors
    /// [`Error::Store`] on a read failure.
    pub fn status_of(&self, id: &str) -> Result<Option<TaskStatus>> {
        use rusqlite::OptionalExtension;
        let conn = self.conn()?;
        self.migrate(&conn)?;
        let status: Option<String> = conn
            .prepare_cached("SELECT status FROM tasks WHERE id = ?1")
            .map_err(|e| db::sql_err("read a task's status in", e))?
            .query_row([id], |row| row.get(0))
            .optional()
            .map_err(|e| db::sql_err("read a task's status in", e))?;
        Ok(status.as_deref().map(TaskStatus::parse))
    }

    /// The task whose `workflow_run`/`step_key` together form this stepId, if one has been
    /// created yet — what a workflow engine's `ctx.task`/`ctx.run`/`ctx.ask` checkpoint asks
    /// before deciding whether to create one: a cache miss in its own journal does not by itself
    /// mean "never attempted", since an earlier attempt of the same run may have created the task
    /// and then crashed before journaling its resolution.
    ///
    /// # Errors
    /// [`Error::Store`] on an I/O failure.
    pub fn find_step(&self, workflow_run: &str, step_key: &str) -> Result<Option<TaskView>> {
        self.with_doc_readonly(|doc| {
            Ok(doc
                .tasks
                .iter()
                .find(|t| {
                    t.workflow_run.as_deref() == Some(workflow_run)
                        && t.step_key.as_deref() == Some(step_key)
                })
                .map(|t| TaskView::of(t.clone(), &doc.tasks)))
        })
    }

    /// A cheap read of just enough about `workflow_run`'s tasks to tell whether anything has
    /// changed — each one's `id`/`status`/`result`/`give_up_reason`, in a stable order — without
    /// loading the whole task table the way [`list`](Self::list)/[`find_step`](Self::find_step)
    /// do, since it's scoped to one run's own tasks (typically a handful) rather than every task
    /// in the store. Built for `adi-workflows`' own run-readiness cache
    /// (`crates/adi-workflows/src/readiness.rs`), which polls this once per unfinished run every
    /// sweep; nothing here returns enough to answer anything but "did this change since I last
    /// looked".
    ///
    /// Deliberately **not** `updated_at` alone: it's second-granularity
    /// ([`now_unix`]), so a task created and completed inside the same wall-clock second — not a
    /// contrived case, just a fast workflow attempt — would otherwise look unchanged despite a
    /// real status flip. Comparing the stored fields themselves has no such blind spot.
    ///
    /// # Errors
    /// [`Error::Store`] on a read failure.
    pub fn workflow_run_signature(&self, workflow_run: &str) -> Result<Vec<TaskSignatureRow>> {
        let conn = self.conn()?;
        let mut stmt = conn
            .prepare("SELECT id, status, result, give_up_reason FROM tasks WHERE workflow_run = ?1")
            .map_err(|e| db::sql_err("read a workflow run's task signature in", e))?;
        let rows = stmt
            .query_map([workflow_run], |row| {
                let status: String = row.get(1)?;
                let result: Option<String> = row.get(2)?;
                Ok((
                    row.get::<_, String>(0)?,
                    TaskStatus::parse(&status),
                    result.and_then(|r| serde_json::from_str(&r).ok()),
                    row.get::<_, Option<String>>(3)?,
                ))
            })
            .map_err(|e| db::sql_err("read a workflow run's task signature in", e))?;
        let mut rows = rows
            .collect::<rusqlite::Result<Vec<TaskSignatureRow>>>()
            .map_err(|e| db::sql_err("read a workflow run's task signature in", e))?;
        // Not by the statement, which would sort the results along with the ids: see `read_tasks`
        // in `db`.
        rows.sort_unstable_by(|a, b| a.0.cmp(&b.0));
        Ok(rows)
    }

    /// Edit a task's fields (never its status). Reparenting and `blocked_by` changes are validated
    /// against the combined dependency graph to prevent cycles.
    ///
    /// # Errors
    /// [`Error::NotFound`] / [`Error::ParentMissing`] / [`Error::Cycle`] /
    /// [`Error::BlockerMissing`] / [`Error::BlockerCycle`] for a bad edit, or [`Error::Store`] on
    /// an I/O failure.
    pub fn update(&self, id: &str, patch: TaskPatch) -> Result<TaskView> {
        let view = self.with_doc(|doc| {
            let Some(idx) = doc.tasks.iter().position(|t| t.id == id) else {
                return Err(Error::NotFound(id.to_string()));
            };
            let parent_change = match patch.parent {
                None => ParentChange::Keep,
                Some(raw) => match clean(Some(raw)) {
                    None => ParentChange::Clear,
                    Some(pid) => {
                        if !doc.tasks.iter().any(|t| t.id == pid) {
                            return Err(Error::ParentMissing(pid));
                        }
                        ParentChange::Set(pid)
                    }
                },
            };
            let new_blockers = match patch.blocked_by {
                None => None,
                Some(raw) => {
                    let normalized = normalize_blockers(raw);
                    for bid in &normalized {
                        if !doc.tasks.iter().any(|t| t.id == *bid) {
                            return Err(Error::BlockerMissing(bid.clone()));
                        }
                    }
                    Some(normalized)
                }
            };

            let task = &mut doc.tasks[idx];
            if let Some(title) = patch.title {
                task.title = title;
            }
            if let Some(details) = patch.details {
                task.details = clean(Some(details));
            }
            if let Some(tag) = patch.tag {
                task.tag = clean(Some(tag));
            }
            if let Some(assignee) = patch.assignee {
                task.assignee = clean(Some(assignee));
            }
            if let Some(cwd) = patch.cwd {
                task.cwd = clean(Some(cwd));
            }
            let set_parent = match parent_change {
                ParentChange::Keep => None,
                ParentChange::Clear => {
                    task.parent = None;
                    None
                }
                ParentChange::Set(pid) => {
                    task.parent = Some(pid.clone());
                    Some(pid)
                }
            };
            let check_blockers = if let Some(blockers) = new_blockers {
                task.blocked_by.clone_from(&blockers);
                Some(blockers)
            } else {
                None
            };
            if let Some(start_at) = patch.start_at {
                task.start_at = start_at;
            }
            if let Some(due_at) = patch.due_at {
                task.due_at = due_at;
            }
            validate_schedule(task.start_at, task.due_at)?;
            task.updated_at = now_unix();

            // Validate the resulting combined waits-on graph (returning Err discards `doc`).
            if let Some(pid) = set_parent
                && waits_on_reaches(&doc.tasks, id, &pid)
            {
                return Err(Error::Cycle);
            }
            if let Some(blockers) = check_blockers {
                for bid in &blockers {
                    if bid == id || waits_on_reaches(&doc.tasks, bid, id) {
                        return Err(Error::BlockerCycle);
                    }
                }
            }

            let view = view_of(doc, id)?;
            let record = Self::record_of(&TaskUpdated::new(&view))?;
            Ok((view, record))
        })?;
        Ok(view)
    }

    /// Add `blocker_id` to `id`'s `blocked_by` list (idempotent if already present).
    ///
    /// # Errors
    /// [`Error::NotFound`] if `id` does not exist, [`Error::BlockerMissing`] if `blocker_id` does
    /// not exist, [`Error::BlockerCycle`] if adding the dependency would form a cycle (including
    /// self-blocking or conflicting with parent-child links), or [`Error::Store`] on an I/O
    /// failure.
    pub fn add_blocker(&self, id: &str, blocker_id: &str) -> Result<TaskView> {
        let blocker_id = blocker_id.trim().to_string();
        if blocker_id.is_empty() {
            return Err(Error::BlockerMissing(blocker_id));
        }
        let view = self.with_doc(|doc| {
            let Some(idx) = doc.tasks.iter().position(|t| t.id == id) else {
                return Err(Error::NotFound(id.to_string()));
            };
            if !doc.tasks.iter().any(|t| t.id == blocker_id) {
                return Err(Error::BlockerMissing(blocker_id));
            }
            if blocker_id == id || waits_on_reaches(&doc.tasks, &blocker_id, id) {
                return Err(Error::BlockerCycle);
            }
            let task = &mut doc.tasks[idx];
            if !task.blocked_by.contains(&blocker_id) {
                task.blocked_by.push(blocker_id);
                task.blocked_by.sort();
                task.updated_at = now_unix();
            }
            let view = view_of(doc, id)?;
            let record = Self::record_of(&TaskUpdated::new(&view))?;
            Ok((view, record))
        })?;
        Ok(view)
    }

    /// Remove `blocker_id` from `id`'s `blocked_by` list (idempotent if not present).
    ///
    /// # Errors
    /// [`Error::NotFound`] if `id` does not exist, or [`Error::Store`] on an I/O failure.
    pub fn remove_blocker(&self, id: &str, blocker_id: &str) -> Result<TaskView> {
        let blocker_id = blocker_id.trim().to_string();
        let view = self.with_doc(|doc| {
            let Some(idx) = doc.tasks.iter().position(|t| t.id == id) else {
                return Err(Error::NotFound(id.to_string()));
            };
            let task = &mut doc.tasks[idx];
            let before_len = task.blocked_by.len();
            task.blocked_by.retain(|b| b != &blocker_id);
            if task.blocked_by.len() != before_len {
                task.updated_at = now_unix();
            }
            let view = view_of(doc, id)?;
            let record = Self::record_of(&TaskUpdated::new(&view))?;
            Ok((view, record))
        })?;
        Ok(view)
    }

    /// Mark a task `done` (idempotent). An archived task must be reopened first. Open direct
    /// children do not block completion — callers surface [`TaskView::children_open`] as a
    /// warning.
    ///
    /// If the task has an [`output_schema`](Task::output_schema), `result` is required and
    /// validated against it before anything is stored — a result that fails validation refuses
    /// the whole call with the exact JSON pointer the mismatch is at
    /// ([`Error::ResultInvalid`]). A task with no `output_schema` accepts any `result` (or none)
    /// unchecked. Giving no `result` leaves whatever was already stored from an earlier attempt.
    ///
    /// # Errors
    /// [`Error::NotFound`] if there is no such task, [`Error::ReopenFirst`] if it is archived,
    /// [`Error::ResultRequired`] / [`Error::ResultInvalid`] when `output_schema` rejects the call,
    /// or [`Error::Store`] on an I/O failure.
    pub fn complete(&self, id: &str, result: Option<serde_json::Value>) -> Result<TaskView> {
        let view = self.with_doc(|doc| {
            let Some(task) = doc.tasks.iter_mut().find(|t| t.id == id) else {
                return Err(Error::NotFound(id.to_string()));
            };
            if task.status == TaskStatus::Archived {
                return Err(Error::ReopenFirst);
            }
            if let Some(schema) = task.output_schema.clone() {
                let validator = jsonschema::validator_for(&schema)
                    .map_err(|e| Error::InvalidOutputSchema(e.to_string()))?;
                let Some(value) = result.as_ref() else {
                    return Err(Error::ResultRequired);
                };
                if let Err(e) = validator.validate(value) {
                    return Err(Error::ResultInvalid {
                        path: e.instance_path().to_string(),
                        message: e.to_string(),
                    });
                }
            }
            if let Some(r) = result {
                task.result = Some(r);
            }
            task.status = TaskStatus::Done;
            task.give_up_reason = None;
            task.updated_at = now_unix();
            let view = view_of(doc, id)?;
            let record = Self::record_of(&TaskCompleted::new(&view))?;
            Ok((view, record))
        })?;
        Ok(view)
    }

    /// Record that an agent gave up on this task, with its own reason. A stored *fact*
    /// ([`Task::give_up_reason`]), not a status change — `status` is left exactly as it was (open,
    /// almost always), so a dispatcher computes "stuck" from this rather than it doubling as one
    /// more stored lifecycle state. Cleared by [`complete`](Self::complete) and
    /// [`reopen`](Self::reopen).
    ///
    /// # Errors
    /// [`Error::NotFound`] if there is no such task, [`Error::NotOpen`] if it is already `done` or
    /// `archived`, or [`Error::Store`] on an I/O failure.
    pub fn give_up(&self, id: &str, reason: &str) -> Result<TaskView> {
        let reason = reason.trim().to_string();
        let view = self.with_doc(|doc| {
            let Some(task) = doc.tasks.iter_mut().find(|t| t.id == id) else {
                return Err(Error::NotFound(id.to_string()));
            };
            if task.status != TaskStatus::Open {
                return Err(Error::NotOpen(task.status.as_str().to_string()));
            }
            task.give_up_reason = Some(reason);
            task.updated_at = now_unix();
            let view = view_of(doc, id)?;
            let record = Self::record_of(&TaskGaveUp::new(&view))?;
            Ok((view, record))
        })?;
        Ok(view)
    }

    /// Archive a task. With `cascade`, also archive every still-open descendant (recursively);
    /// `done`/already-archived descendants are left untouched.
    ///
    /// # Errors
    /// [`Error::NotFound`] if there is no such task, or [`Error::Store`] on an I/O failure.
    pub fn archive(&self, id: &str, cascade: bool) -> Result<TaskView> {
        let view = self.with_doc(|doc| {
            if !doc.tasks.iter().any(|t| t.id == id) {
                return Err(Error::NotFound(id.to_string()));
            }
            let now = now_unix();
            let open_descendants = if cascade {
                descendants(&doc.tasks, id)
            } else {
                Vec::new()
            };
            for t in &mut doc.tasks {
                if t.id == id {
                    if t.status != TaskStatus::Archived {
                        t.status = TaskStatus::Archived;
                        t.updated_at = now;
                    }
                } else if t.status == TaskStatus::Open && open_descendants.contains(&t.id) {
                    t.status = TaskStatus::Archived;
                    t.updated_at = now;
                }
            }
            let view = view_of(doc, id)?;
            let record = Self::record_of(&TaskArchived::new(&view))?;
            Ok((view, record))
        })?;
        Ok(view)
    }

    /// Reopen a `done` or `archived` task back to `open` (idempotent on an already-open task),
    /// clearing any [`give_up_reason`](Task::give_up_reason) — reopening is the decision that
    /// retires it.
    ///
    /// # Errors
    /// [`Error::NotFound`] if there is no such task, or [`Error::Store`] on an I/O failure.
    pub fn reopen(&self, id: &str) -> Result<TaskView> {
        let view = self.with_doc(|doc| {
            let Some(task) = doc.tasks.iter_mut().find(|t| t.id == id) else {
                return Err(Error::NotFound(id.to_string()));
            };
            let changed = task.status != TaskStatus::Open || task.give_up_reason.is_some();
            task.status = TaskStatus::Open;
            task.give_up_reason = None;
            if changed {
                task.updated_at = now_unix();
            }
            let view = view_of(doc, id)?;
            let record = Self::record_of(&TaskReopened::new(&view))?;
            Ok((view, record))
        })?;
        Ok(view)
    }

    /// Hard-delete a task, reparenting its direct children to the deleted task's parent so no
    /// dangling parent references remain, and removing any comments attached to it.
    ///
    /// # Errors
    /// [`Error::NotFound`] if there is no such task, or [`Error::Store`] on an I/O failure.
    pub fn delete(&self, id: &str) -> Result<()> {
        let conn = self.conn()?;
        self.migrate(&conn)?;
        let tx = conn
            .unchecked_transaction()
            .map_err(|e| db::sql_err("begin a transaction in", e))?;
        let before = db::load(&tx)?;
        let mut doc = before.clone();
        let Some(idx) = doc.tasks.iter().position(|t| t.id == id) else {
            return Err(Error::NotFound(id.to_string()));
        };
        let orphan_parent = doc.tasks[idx].parent.clone();
        for t in &mut doc.tasks {
            if t.parent.as_deref() == Some(id) {
                t.parent.clone_from(&orphan_parent);
            }
            t.blocked_by.retain(|b| b != id);
        }
        doc.tasks.remove(idx);
        db::save_changes(&tx, &before, &doc)?;
        db::delete_comments_for_task(&tx, id)?;
        let record = Self::record_of(&TaskDeleted::new(id))?;
        adi_events::outbox::write(&tx, &record.name, &record.payload)
            .map_err(|e| Error::Store(e.into()))?;
        tx.commit()
            .map_err(|e| db::sql_err("commit a transaction in", e))?;
        let _ = self.relay_pending_events();
        Ok(())
    }

    /// Follow a project rename into this store: every task filed under `from`, finished ones too, is
    /// re-filed under `to`, and every [`cwd`](Task::cwd) in the project's directory names the new
    /// one, whichever project its task is filed under. Returns how many tasks changed.
    ///
    /// The `cwd` matters because the directory has moved with the id by now: a run that is to start
    /// in the old one does not start at all.
    ///
    /// Their ids stay as they are. `<KEY>-<n>` is a name people have written down, in commits and in
    /// other tasks, so `OLD-7` goes on being `OLD-7`; only a task created from now on takes its key
    /// from `to`.
    ///
    /// `updated_at` does not move and no `adi.tasks.updated` is emitted: following a rename is not
    /// work anybody did on the task.
    ///
    /// # Errors
    /// [`Error::Store`] on an I/O failure, and then no task has changed.
    pub fn rename_project(&self, from: &str, to: &str) -> Result<usize> {
        if from == to {
            return Ok(0);
        }
        let projects = self.config.projects_dir();
        let (old_dir, new_dir) = (projects.join(from), projects.join(to));
        let conn = self.conn()?;
        self.migrate(&conn)?;
        let tx = conn
            .unchecked_transaction()
            .map_err(|e| db::sql_err("begin a transaction in", e))?;
        let before = db::load(&tx)?;
        let mut doc = before.clone();
        let mut changed = 0;
        for task in &mut doc.tasks {
            let filed = task.project.as_deref() == Some(from);
            if filed {
                task.project = Some(to.to_string());
            }
            let cwd = task
                .cwd
                .as_deref()
                .and_then(|cwd| moved_dir(cwd, &old_dir, &new_dir));
            changed += usize::from(filed || cwd.is_some());
            if cwd.is_some() {
                task.cwd = cwd;
            }
        }
        db::save_changes(&tx, &before, &doc)?;
        tx.commit()
            .map_err(|e| db::sql_err("commit a transaction in", e))?;
        Ok(changed)
    }

    /// Append a comment to a task and emit `adi.tasks.commented`.
    ///
    /// # Errors
    /// [`Error::EmptyComment`] if `body` is blank, [`Error::NotFound`] if the task does not exist,
    /// or [`Error::Store`] on an I/O failure.
    pub fn add_comment(
        &self,
        task_id: &str,
        body: String,
        author: Option<String>,
    ) -> Result<TaskComment> {
        let body = body.trim().to_string();
        if body.is_empty() {
            return Err(Error::EmptyComment);
        }
        let author = clean(author);
        let conn = self.conn()?;
        self.migrate(&conn)?;
        let tx = conn
            .unchecked_transaction()
            .map_err(|e| db::sql_err("begin a transaction in", e))?;
        if !db::task_exists(&tx, task_id)? {
            return Err(Error::NotFound(task_id.to_string()));
        }
        let comment = db::insert_comment(&tx, task_id, author, body, now_unix())?;
        let record = Self::record_of(&TaskCommented::new(&comment))?;
        adi_events::outbox::write(&tx, &record.name, &record.payload)
            .map_err(|e| Error::Store(e.into()))?;
        tx.commit()
            .map_err(|e| db::sql_err("commit a transaction in", e))?;
        let _ = self.relay_pending_events();
        Ok(comment)
    }

    /// List all comments on a task in chronological order (`created_at ASC, id ASC`).
    ///
    /// # Errors
    /// [`Error::NotFound`] if the task does not exist, or [`Error::Store`] on an I/O failure.
    pub fn list_comments(&self, task_id: &str) -> Result<Vec<TaskComment>> {
        let conn = self.conn()?;
        self.migrate(&conn)?;
        let tx = db::begin_read(&conn)?;
        if !db::task_exists(&tx, task_id)? {
            return Err(Error::NotFound(task_id.to_string()));
        }
        let comments = db::list_comments(&tx, task_id)?;
        tx.commit()
            .map_err(|e| db::sql_err("commit a transaction in", e))?;
        Ok(comments)
    }

    /// Delete one comment from a task and emit `adi.tasks.comment_deleted`.
    ///
    /// # Errors
    /// [`Error::NotFound`] if the task does not exist, [`Error::CommentNotFound`] if the comment
    /// does not exist on that task, or [`Error::Store`] on an I/O failure.
    pub fn delete_comment(&self, task_id: &str, comment_id: &str) -> Result<()> {
        let conn = self.conn()?;
        self.migrate(&conn)?;
        let tx = conn
            .unchecked_transaction()
            .map_err(|e| db::sql_err("begin a transaction in", e))?;
        if !db::task_exists(&tx, task_id)? {
            return Err(Error::NotFound(task_id.to_string()));
        }
        if !db::delete_comment(&tx, task_id, comment_id)? {
            return Err(Error::CommentNotFound(comment_id.to_string()));
        }
        let record = Self::record_of(&TaskCommentDeleted::new(comment_id, task_id))?;
        adi_events::outbox::write(&tx, &record.name, &record.payload)
            .map_err(|e| Error::Store(e.into()))?;
        tx.commit()
            .map_err(|e| db::sql_err("commit a transaction in", e))?;
        let _ = self.relay_pending_events();
        Ok(())
    }
}

/// Rename a legacy task file, reporting whether it was still there to rename — another process
/// dealing with the same file may have moved it first.
fn move_legacy_file(from: &Path, to: &Path) -> Result<bool> {
    match std::fs::rename(from, to) {
        Ok(()) => Ok(true),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(e) => Err(Error::Store(e.into())),
    }
}

/// A `tasks.json.conflict-<unix time>` path beside `source` that no file has yet. Two files
/// refused within one second would otherwise share a name, and `rename` replaces its destination
/// silently — so the second takes the next second's.
fn unused_conflict_path(source: &Path) -> PathBuf {
    let mut stamp = now_unix();
    loop {
        let candidate = source.with_file_name(format!("{TASKS_FILE}.conflict-{stamp}"));
        if !candidate.exists() {
            return candidate;
        }
        stamp += 1;
    }
}

/// Build the [`TaskView`] of `id` from `doc`, or [`Error::NotFound`] if it is gone.
fn view_of(doc: &TasksDoc, id: &str) -> Result<TaskView> {
    match doc.tasks.iter().find(|t| t.id == id) {
        Some(task) => Ok(TaskView::of(task.clone(), &doc.tasks)),
        None => Err(Error::NotFound(id.to_string())),
    }
}

/// Check that `schema` is itself valid JSON Schema, without validating anything against it.
fn validate_schema(schema: &serde_json::Value) -> Result<()> {
    jsonschema::validator_for(schema)
        .map(|_| ())
        .map_err(|e| Error::InvalidOutputSchema(e.to_string()))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scratch(tag: &str) -> Tasks {
        db::forget_connections();
        let root = std::env::temp_dir().join(format!(
            "adi-tasks-{tag}-{}-{:?}",
            std::process::id(),
            std::thread::current().id(),
        ));
        let _ = std::fs::remove_dir_all(&root);
        Tasks::with_config(Config::with_root(root))
    }

    fn mk(store: &Tasks, title: &str, parent: Option<&str>) -> TaskView {
        store
            .create(title.into(), None, None, None, parent.map(Into::into), None)
            .expect("create")
    }

    #[test]
    fn mutations_publish_events_onto_the_bus() {
        let store = scratch("events");
        let bus = adi_events::Events::with_config(store.config().clone());

        let created = mk(&store, "ship \"it\"\nnext", None);
        let updated = store
            .update(
                "t1",
                TaskPatch {
                    details: Some("ready to ship".into()),
                    ..TaskPatch::default()
                },
            )
            .expect("update");
        let completed = store.complete("t1", None).expect("complete");
        let archived = store.archive("t1", false).expect("archive");
        let reopened = store.reopen("t1").expect("reopen");
        store.delete("t1").expect("delete");

        let expected = [
            (
                "adi.tasks.created",
                serde_json::to_value(created).expect("created"),
            ),
            (
                "adi.tasks.updated",
                serde_json::to_value(updated).expect("updated"),
            ),
            (
                "adi.tasks.completed",
                serde_json::to_value(completed).expect("completed"),
            ),
            (
                "adi.tasks.archived",
                serde_json::to_value(archived).expect("archived"),
            ),
            (
                "adi.tasks.reopened",
                serde_json::to_value(reopened).expect("reopened"),
            ),
            (
                "adi.tasks.deleted",
                serde_json::to_value(TaskDeleted::new("t1")).expect("deleted"),
            ),
        ];
        let events = bus.catch_up("sub", 100).expect("catch up");
        assert_eq!(
            events.len(),
            expected.len(),
            "each mutation emits one event"
        );
        for (event, (name, payload)) in events.into_iter().zip(expected) {
            assert_eq!(event.record.name, name);
            assert!(event.record.emitted_at > 0);
            assert_eq!(
                serde_json::from_str::<serde_json::Value>(&event.record.payload).expect("payload"),
                payload,
                "{name} must retain its original flat payload"
            );
        }
    }

    #[test]
    fn task_mutations_succeed_when_the_shared_log_cannot_be_reached() {
        let store = scratch("events-unwritable");
        let bus = adi_events::Events::with_config(store.config().clone());
        std::fs::create_dir_all(store.config().root()).expect("create root");
        // A regular file in the log directory's place makes relaying to it fail on every OS. The
        // event is still safely in this store's own outbox table (same db, same transaction) —
        // only forwarding it onward is affected, and that is best-effort.
        std::fs::write(bus.dir(), "not a directory").expect("block the shared log");

        mk(&store, "ship it", None);
        store
            .complete("t1", None)
            .expect("complete even though the shared log is unreachable");
        assert_eq!(
            store.get("t1").expect("persisted task").task.status,
            TaskStatus::Done
        );
        // Called directly (rather than through `with_doc`'s own best-effort swallow), the failure
        // to reach the shared log is reported rather than hidden — a periodic sweep wants to know.
        assert!(store.relay_pending_events().is_err());

        // The events are not lost: they are still rows in this store's own outbox table. Once the
        // shared log is reachable again (the "app came back up" half of "catch-up after
        // downtime"), the very same call relays everything that piled up while it wasn't.
        std::fs::remove_file(bus.dir()).expect("unblock the shared log");
        assert_eq!(
            store
                .relay_pending_events()
                .expect("relay now that the log is back"),
            2,
            "both the create and the complete were still pending"
        );
        let caught_up = bus.catch_up("sub", 10).expect("catch up");
        assert_eq!(
            caught_up
                .iter()
                .map(|e| e.record.name.as_str())
                .collect::<Vec<_>>(),
            vec!["adi.tasks.created", "adi.tasks.completed"],
            "delivered in the order they actually happened, not the order they were relayed"
        );
    }

    #[test]
    fn create_assigns_incrementing_ids_and_defaults_to_open() {
        let store = scratch("ids");
        let a = mk(&store, "first", None);
        let b = mk(&store, "second", None);
        assert_eq!(a.task.id, "t1");
        assert_eq!(b.task.id, "t2");
        assert_eq!(a.task.status, TaskStatus::Open);
        assert_eq!(a.effective, EffectiveStatus::Ready);
    }

    #[test]
    fn create_with_parent_links_and_rejects_missing_parent() {
        let store = scratch("parent");
        mk(&store, "root", None);
        let child = mk(&store, "child", Some("t1"));
        assert_eq!(child.task.parent.as_deref(), Some("t1"));
        assert!(matches!(
            store.create("orphan".into(), None, None, None, Some("t99".into()), None),
            Err(Error::ParentMissing(_))
        ));
    }

    #[test]
    fn project_tasks_get_jira_ids_with_per_key_counters() {
        let store = scratch("jira");
        let a = store
            .create("a".into(), None, Some("demo".into()), None, None, None)
            .expect("create");
        let b = store
            .create("b".into(), None, Some("demo".into()), None, None, None)
            .expect("create");
        assert_eq!(a.task.id, "DEMO-1");
        assert_eq!(b.task.id, "DEMO-2");
        let c = store
            .create("c".into(), None, Some("my-app".into()), None, None, None)
            .expect("create");
        assert_eq!(c.task.id, "MY-APP-1");
        let d = store
            .create("d".into(), None, None, None, None, None)
            .expect("create");
        assert_eq!(d.task.id, "t1");
    }

    #[test]
    fn subtask_inherits_parent_project_and_key() {
        let store = scratch("inherit");
        let root = store
            .create("root".into(), None, Some("demo".into()), None, None, None)
            .expect("create");
        assert_eq!(root.task.id, "DEMO-1");
        let child = store
            .create(
                "child".into(),
                None,
                None,
                None,
                Some("DEMO-1".into()),
                None,
            )
            .expect("create");
        assert_eq!(child.task.id, "DEMO-2");
        assert_eq!(child.task.project.as_deref(), Some("demo"));
    }

    /// A task states where its work happens, and decomposing it keeps every piece pointed there —
    /// unless a subtask says otherwise, which is a deliberate move, not an omission.
    #[test]
    fn a_subtask_inherits_the_working_directory_unless_it_states_its_own() {
        let store = scratch("cwd-inherit");
        let root = store
            .create(
                "migrate".into(),
                None,
                None,
                None,
                None,
                Some("~/repos/thing".into()),
            )
            .expect("create");
        assert_eq!(root.task.cwd.as_deref(), Some("~/repos/thing"));

        let child = store
            .create(
                "step one".into(),
                None,
                None,
                None,
                Some(root.task.id.clone()),
                None,
            )
            .expect("create");
        assert_eq!(child.task.cwd.as_deref(), Some("~/repos/thing"));

        let elsewhere = store
            .create(
                "step two".into(),
                None,
                None,
                None,
                Some(root.task.id.clone()),
                Some("/tmp/scratch".into()),
            )
            .expect("create");
        assert_eq!(elsewhere.task.cwd.as_deref(), Some("/tmp/scratch"));
    }

    /// Editing it follows the same rule every optional field does: a value sets, a blank clears.
    #[test]
    fn editing_the_working_directory_sets_and_clears_it() {
        let store = scratch("cwd-edit");
        let task = store
            .create("fix".into(), None, None, None, None, None)
            .expect("create");
        assert_eq!(task.task.cwd, None);

        let patched = store
            .update(
                &task.task.id,
                TaskPatch {
                    cwd: Some("  /srv/app  ".into()),
                    ..TaskPatch::default()
                },
            )
            .expect("update");
        assert_eq!(patched.task.cwd.as_deref(), Some("/srv/app"));

        let cleared = store
            .update(
                &task.task.id,
                TaskPatch {
                    cwd: Some(String::new()),
                    ..TaskPatch::default()
                },
            )
            .expect("update");
        assert_eq!(cleared.task.cwd, None);
    }

    #[test]
    fn deleting_the_top_task_does_not_reuse_its_number() {
        let store = scratch("noreuse");
        store
            .create("a".into(), None, Some("demo".into()), None, None, None)
            .expect("create");
        store
            .create("b".into(), None, Some("demo".into()), None, None, None)
            .expect("create");
        store.delete("DEMO-2").expect("delete");
        let c = store
            .create("c".into(), None, Some("demo".into()), None, None, None)
            .expect("create");
        assert_eq!(c.task.id, "DEMO-3");
    }

    #[test]
    fn legacy_task_file_is_imported_and_the_file_is_kept_as_a_backup() {
        let store = scratch("legacy");
        store
            .config()
            .module("mcp")
            .write_raw(
                "tasks.json",
                br#"{
                  "next_id": 1,
                  "tasks": [{
                    "id": "t1",
                    "title": "legacy task",
                    "status": "open",
                    "created_at": 1,
                    "updated_at": 1
                  }]
                }"#,
            )
            .expect("write legacy task file");

        let tasks = store
            .list(None, None, None, None)
            .expect("load from legacy task file");
        assert_eq!(tasks.len(), 1);
        assert_eq!(tasks[0].task.title, "legacy task");
        assert!(
            store
                .config()
                .module("mcp")
                .read_raw("tasks.json")
                .expect("read original legacy file")
                .is_none(),
            "the original is renamed away so it is never re-imported"
        );
        assert!(
            store
                .config()
                .module("mcp")
                .read_raw("tasks.json.bak")
                .expect("read backup")
                .is_some(),
            "the migration must keep the old file, just renamed"
        );

        // A second access, with the source file already gone, must not re-run the import (which
        // would otherwise fail on the now-duplicate id).
        assert_eq!(
            store
                .list(None, None, None, None)
                .expect("list again")
                .len(),
            1
        );
    }

    /// A pre-SQLite `tasks.json` holding one open task, `t<next_id>`, titled `title`.
    fn legacy_doc(title: &str, next_id: u64) -> Vec<u8> {
        serde_json::to_vec(&serde_json::json!({
            "next_id": next_id,
            "tasks": [{
                "id": format!("t{next_id}"),
                "title": title,
                "status": "open",
                "created_at": 1,
                "updated_at": 1
            }]
        }))
        .expect("encode a legacy task file")
    }

    fn titles(store: &Tasks) -> Vec<String> {
        store
            .list(None, None, None, None)
            .expect("list")
            .into_iter()
            .map(|view| view.task.title)
            .collect()
    }

    /// The files a refused `tasks.json` was moved aside to in `module`.
    fn conflict_files(store: &Tasks, module: &str) -> Vec<PathBuf> {
        std::fs::read_dir(store.config().module(module).dir())
            .expect("read the module dir")
            .flatten()
            .map(|entry| entry.path())
            .filter(|path| {
                path.file_name()
                    .and_then(std::ffi::OsStr::to_str)
                    .is_some_and(|name| name.starts_with("tasks.json.conflict-"))
            })
            .collect()
    }

    /// Every store call deals with a waiting `tasks.json` first, and each can then fail on its own
    /// account. The import has to be committed by then: the file is renamed away, so an import
    /// rolled back along with the failed command is never retried.
    #[test]
    fn an_import_survives_the_first_command_after_it_failing() {
        type Failing = fn(&Tasks) -> bool;
        let commands: [(&str, Failing); 6] = [
            ("get", |s| {
                matches!(s.get("ADI-99"), Err(Error::NotFound(_)))
            }),
            ("create", |s| {
                let orphan = s.create("x".into(), None, None, None, Some("ADI-99".into()), None);
                matches!(orphan, Err(Error::ParentMissing(_)))
            }),
            ("delete", |s| {
                matches!(s.delete("ADI-99"), Err(Error::NotFound(_)))
            }),
            ("add-comment", |s| {
                matches!(
                    s.add_comment("ADI-99", "hi".into(), None),
                    Err(Error::NotFound(_))
                )
            }),
            ("list-comments", |s| {
                matches!(s.list_comments("ADI-99"), Err(Error::NotFound(_)))
            }),
            ("delete-comment", |s| {
                matches!(s.delete_comment("ADI-99", "c1"), Err(Error::NotFound(_)))
            }),
        ];
        let mut lost = Vec::new();
        for (name, fails) in commands {
            let store = scratch(&format!("legacy-first-{name}"));
            store
                .config()
                .module("mcp")
                .write_raw("tasks.json", &legacy_doc("legacy task", 1))
                .expect("write legacy task file");
            assert!(fails(&store), "{name} of an unknown task must fail");
            if titles(&store) != ["legacy task"] {
                lost.push(name);
            }
        }
        assert!(
            lost.is_empty(),
            "the import did not outlive a failed {lost:?}"
        );
    }

    /// The import replaces the whole table, so a `tasks.json` that turns up beside a store already
    /// in use (a restored backup, a pre-SQLite binary run once more) must never be imported.
    #[test]
    fn a_task_file_beside_a_store_already_in_use_is_moved_aside_not_imported() {
        use adi_events::diagnostics::{Level, Query};

        let store = scratch("legacy-conflict");
        mk(&store, "kept", None);
        let module = store.config().module("tasks");
        module
            .write_raw("tasks.json.bak", b"an earlier import's backup")
            .expect("write backup");
        let stray = legacy_doc("stray", 7);
        module
            .write_raw("tasks.json", &stray)
            .expect("write stray task file");

        assert_eq!(titles(&store), ["kept"]);
        assert_eq!(
            mk(&store, "next", None).task.id,
            "t2",
            "the id counter must stay the store's own, not become the file's"
        );

        assert!(
            module.read_raw("tasks.json").expect("read").is_none(),
            "left in place it would be refused again on every call"
        );
        assert_eq!(
            module.read_raw("tasks.json.bak").expect("read backup"),
            Some(b"an earlier import's backup".to_vec()),
            "a refused file must not take the place of a real import's backup"
        );
        let conflicts = conflict_files(&store, "tasks");
        assert_eq!(conflicts.len(), 1);
        assert_eq!(std::fs::read(&conflicts[0]).expect("read conflict"), stray);

        let warnings = adi_events::Events::with_config(store.config().clone())
            .diagnostics(&Query::default())
            .expect("diagnostics");
        assert_eq!(warnings.len(), 1, "one refusal is one warning");
        assert_eq!(warnings[0].diagnostic.level, Level::Warning);
        assert!(
            warnings[0]
                .diagnostic
                .message
                .contains(&conflicts[0].display().to_string()),
            "the warning must say where the file went: {}",
            warnings[0].diagnostic.message
        );
    }

    /// With a file in both places the `mcp` one is still waiting once the current module's has been
    /// imported — and is by then a file beside a store already in use, like any other.
    #[test]
    fn the_legacy_modules_file_does_not_replace_what_the_current_modules_imported() {
        let store = scratch("legacy-both");
        let current = store.config().module("tasks");
        let legacy = store.config().module("mcp");
        current
            .write_raw("tasks.json", &legacy_doc("current", 1))
            .expect("write the current module's task file");
        legacy
            .write_raw("tasks.json", &legacy_doc("older", 1))
            .expect("write the legacy module's task file");

        assert_eq!(titles(&store), ["current"]);
        // The call after the import is the one that meets the `mcp` file.
        assert_eq!(titles(&store), ["current"]);

        assert!(
            current
                .read_raw("tasks.json.bak")
                .expect("read backup")
                .is_some()
        );
        assert!(legacy.read_raw("tasks.json").expect("read").is_none());
        assert!(legacy.read_raw("tasks.json.bak").expect("read").is_none());
        assert_eq!(conflict_files(&store, "mcp").len(), 1);
    }

    /// The state a crash between the import's commit and its rename leaves behind, reached here
    /// without one: the tasks are in and the file is still waiting. The next call has to find the
    /// tasks there, and move the file aside rather than try the same import again.
    #[test]
    fn an_import_whose_file_could_not_be_renamed_is_kept_and_the_file_moved_aside() {
        let store = scratch("legacy-unrenamed");
        let legacy = store.config().module("mcp");
        // A directory where the backup goes makes the rename fail on every OS.
        std::fs::create_dir_all(legacy.raw_path("tasks.json.bak")).expect("occupy the backup");
        legacy
            .write_raw("tasks.json", &legacy_doc("legacy task", 1))
            .expect("write legacy task file");

        assert!(matches!(
            store.list(None, None, None, None),
            Err(Error::Store(_))
        ));

        assert_eq!(titles(&store), ["legacy task"]);
        assert!(legacy.read_raw("tasks.json").expect("read").is_none());
        assert_eq!(conflict_files(&store, "mcp").len(), 1);
    }

    /// Files refused inside one second would be given the same name, and `rename` replaces its
    /// destination without a word. Three, so that at least two of them do share a second. None is
    /// parsed, so none has to be a task file at all.
    #[test]
    fn task_files_refused_within_one_second_are_each_kept() {
        let store = scratch("legacy-conflict-repeated");
        mk(&store, "kept", None);
        let module = store.config().module("tasks");
        let bodies = [&b"a"[..], b"b", b"c"];
        for body in bodies {
            module
                .write_raw("tasks.json", body)
                .expect("write stray task file");
            assert_eq!(titles(&store), ["kept"]);
        }
        let mut kept: Vec<Vec<u8>> = conflict_files(&store, "tasks")
            .iter()
            .map(|path| std::fs::read(path).expect("read conflict"))
            .collect();
        kept.sort();
        assert_eq!(kept, bodies);
    }

    /// Deleting every task does not make a store new again: the ids it handed out are spent, and an
    /// import would wind both counters back to the file's.
    #[test]
    fn a_store_whose_tasks_were_all_deleted_still_refuses_a_task_file() {
        for project in [None, Some("demo")] {
            let store = scratch(&format!("legacy-spent-{}", project.unwrap_or("none")));
            let create = |title: &str| {
                store
                    .create(
                        title.into(),
                        None,
                        project.map(Into::into),
                        None,
                        None,
                        None,
                    )
                    .expect("create")
                    .task
                    .id
            };
            let spent = create("gone");
            store.delete(&spent).expect("delete");
            store
                .config()
                .module("tasks")
                .write_raw("tasks.json", &legacy_doc("stray", 0))
                .expect("write stray task file");

            assert!(titles(&store).is_empty());
            assert_ne!(create("next"), spent, "a spent id was handed out again");
        }
    }

    /// Racing callers all find the same waiting file. Whoever takes the write lock after the first
    /// must neither import it again nor fail over a file that has since been renamed away.
    #[test]
    fn racing_first_calls_import_a_waiting_file_once() {
        let store = scratch("legacy-race");
        // Create the database first, so the threads race for the import and not for the schema.
        assert!(titles(&store).is_empty());
        let legacy = legacy_doc("legacy task", 1);
        let module = store.config().module("tasks");
        module
            .write_raw("tasks.json", &legacy)
            .expect("write legacy task file");

        let racers = 8;
        let start = std::sync::Barrier::new(racers);
        let seen: Vec<Result<Vec<String>>> = std::thread::scope(|scope| {
            let handles: Vec<_> = (0..racers)
                .map(|_| {
                    scope.spawn(|| {
                        start.wait();
                        let views = store.list(None, None, None, None)?;
                        Ok(views.into_iter().map(|view| view.task.title).collect())
                    })
                })
                .collect();
            handles
                .into_iter()
                .map(|handle| handle.join().expect("join a racer"))
                .collect()
        });
        for listed in seen {
            assert_eq!(listed.expect("list"), ["legacy task"]);
        }

        assert!(module.read_raw("tasks.json").expect("read").is_none());
        // Renamed by whoever imported it, or moved aside by a racer that arrived between that
        // import's commit and its rename — once either way.
        let mut renamed = conflict_files(&store, "tasks");
        renamed.extend(
            module
                .raw_path("tasks.json.bak")
                .exists()
                .then(|| module.raw_path("tasks.json.bak")),
        );
        assert_eq!(renamed.len(), 1, "{renamed:?}");
        assert_eq!(std::fs::read(&renamed[0]).expect("read"), legacy);
    }

    /// A second connection that has reserved the writer and never commits: to this store's own
    /// connections, another process stopped halfway through a save. Whatever needs the writer
    /// while it is held cannot get it by waiting, so it fails once `busy_timeout` runs out.
    fn hold_writer(store: &Tasks) -> Connection {
        let writer = Connection::open(store.db_path()).expect("open a second connection");
        writer
            .execute_batch("BEGIN IMMEDIATE; UPDATE tasks SET title = 'uncommitted';")
            .expect("reserve the writer");
        writer
    }

    /// Every read is of the last commit, which under WAL is there to be read whatever a writer is
    /// doing. The dispatcher lists once a second; queued behind the writer, that tick and every
    /// `tasks show` beside it wait out a save they have no part in.
    #[test]
    fn reads_do_not_wait_for_a_writer() {
        let store = scratch("read-beside-writer");
        mk(&store, "root", None);
        mk(&store, "child", Some("t1"));
        store
            .create_full(NewTask {
                title: "step".into(),
                workflow_run: Some("run1".into()),
                step_key: Some("research".into()),
                ..NewTask::default()
            })
            .expect("create step");
        let comment = store
            .add_comment("t1", "noted".into(), None)
            .expect("comment");

        let _writer = hold_writer(&store);

        assert_eq!(titles(&store), ["root", "child", "step"]);
        let ready = store
            .list(None, None, None, Some(EffectiveStatus::Ready))
            .expect("list ready");
        assert_eq!(
            ready.iter().map(|v| v.task.id.as_str()).collect::<Vec<_>>(),
            ["t2", "t3"]
        );
        let root = store.get("t1").expect("get");
        assert_eq!((root.task.title.as_str(), root.children_open), ("root", 1));
        assert_eq!(
            store
                .find_step("run1", "research")
                .expect("find step")
                .map(|v| v.task.id),
            Some("t3".to_string())
        );
        assert_eq!(store.list_comments("t1").expect("comments"), [comment]);
    }

    /// Opening the store is the first thing every CLI start does, so it must need the writer no
    /// more than the read that follows it.
    #[test]
    fn opening_the_store_does_not_wait_for_a_writer() {
        let store = scratch("open-beside-writer");
        mk(&store, "kept", None);
        // A new process has no connection yet; this thread has the one `mk` opened.
        db::forget_connections();
        let writer = hold_writer(&store);

        store.conn().expect("open beside a writer");
        assert_eq!(titles(&store), ["kept"]);

        drop(writer);
        assert_eq!(
            mk(&store, "next", None).task.id,
            "t2",
            "a counter already in use must not be seeded again"
        );
    }

    /// How large the store's write-ahead log is on disk.
    fn wal_len(store: &Tasks) -> u64 {
        std::fs::metadata(store.dir().join(format!("{DB_FILE}-wal")))
            .expect("stat the WAL file")
            .len()
    }

    /// Left alone, SQLite only ever overwrites a checkpointed WAL file from its start, so the file
    /// keeps the size of the largest backlog it has held: one run of saves that a reader kept from
    /// being checkpointed costs that much disk until every process has closed the store.
    #[test]
    fn the_wal_file_shrinks_back_after_a_backlog() {
        let store = scratch("wal-limit");
        let conn = store.conn().expect("open");
        // SQLite reports "no limit" as -1, which does not read as a `u64`.
        let limit: u64 = conn
            .query_row("pragma journal_size_limit", [], |row| row.get(0))
            .expect("a limit on the size of the WAL file");

        // One transaction, so the log has to hold all of it. Its commit leaves the log past the
        // auto-checkpoint threshold, and SQLite checkpoints it before `execute` returns.
        conn.execute_batch("CREATE TABLE backlog (body BLOB NOT NULL)")
            .expect("create a table to fill");
        conn.execute(
            "INSERT INTO backlog (body) VALUES (zeroblob(?1))",
            [limit + 1024 * 1024],
        )
        .expect("write more than the limit");
        let grown = wal_len(&store);

        // A checkpoint leaves the file's length alone: the first save to start the log over is
        // what truncates it.
        mk(&store, "next", None);
        let settled = wal_len(&store);

        // Ahead of the assertions, so that a failing run leaves no files this size behind.
        drop(conn);
        db::forget_connections();
        let _ = std::fs::remove_dir_all(store.dir());

        assert!(
            grown > limit,
            "the backlog never outgrew the limit: {grown} bytes"
        );
        assert!(
            settled <= limit,
            "a WAL file limited to {limit} bytes is still {settled}"
        );
    }

    /// What a power cut costs comes down to which commits are synced. A test cannot cut the power,
    /// so triggers note the level in force at each write to the outbox, which SQLite does not let
    /// change before that write is committed. A change has to be synced by the time its event is
    /// relayed, or the outbox id it used can be given out again; the relay's own delete must not
    /// be, because the shared log may not have the event on disk yet.
    #[test]
    fn a_change_is_synced_and_the_relay_after_it_is_not() {
        let store = scratch("synced");
        let conn = store.conn().expect("open");
        conn.execute_batch(
            "CREATE TEMP TABLE noted (verb TEXT NOT NULL, level INTEGER NOT NULL);
             CREATE TEMP TRIGGER queued AFTER INSERT ON main.event_outbox BEGIN
                 INSERT INTO noted SELECT 'insert', synchronous FROM pragma_synchronous;
             END;
             CREATE TEMP TRIGGER relayed AFTER DELETE ON main.event_outbox BEGIN
                 INSERT INTO noted SELECT 'delete', synchronous FROM pragma_synchronous;
             END;",
        )
        .expect("note the levels");

        // The first relay fails, and has to leave the connection as a finished one does.
        let log = adi_events::Events::with_config(store.config().clone()).dir();
        std::fs::write(&log, "not a directory").expect("block the shared log");
        mk(&store, "task", None);
        std::fs::remove_file(&log).expect("unblock the shared log");
        store.complete("t1", None).expect("complete");
        let comment = store.add_comment("t1", "hi".into(), None).expect("comment");
        store
            .delete_comment("t1", &comment.id)
            .expect("delete the comment");
        store.delete("t1").expect("delete");

        let levels = conn
            .prepare("SELECT verb, level, COUNT(*) FROM noted GROUP BY verb, level")
            .and_then(|mut stmt| {
                stmt.query_map([], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))?
                    .collect::<rusqlite::Result<Vec<(String, u8, u8)>>>()
            })
            .expect("read the levels");
        drop(conn);
        discard(&[&store]);

        // As `pragma synchronous` answers: 1 is NORMAL, 2 is FULL.
        assert_eq!(levels, [("delete".into(), 1, 5), ("insert".into(), 2, 5)]);
    }

    /// Remove what a finished test's stores left on disk.
    fn discard(stores: &[&Tasks]) {
        db::forget_connections();
        for store in stores {
            let _ = std::fs::remove_dir_all(store.config().root());
        }
    }

    /// Have this thread's connection to `store` note each row it writes in the tables a save
    /// covers, for [`rows_written`] to report. Triggers rather than `total_changes()`, which counts
    /// the outbox's rows as well and cannot name the task a write went to.
    fn note_writes(store: &Tasks) {
        let conn = store.conn().expect("open");
        conn.execute_batch("CREATE TEMP TABLE written (what TEXT NOT NULL)")
            .expect("create the note table");
        for (table, key) in [("tasks", "id"), ("task_next_id", "id"), ("task_seq", "key")] {
            for (verb, row) in [("insert", "new"), ("update", "new"), ("delete", "old")] {
                conn.execute_batch(&format!(
                    "CREATE TEMP TRIGGER {verb}_{table} AFTER {verb} ON main.{table} BEGIN \
                         INSERT INTO written VALUES ('{verb} {table} ' || {row}.{key}); \
                     END"
                ))
                .expect("create a trigger");
            }
        }
    }

    /// The rows written since the last call, sorted, each as `<verb> <table> <key>`.
    fn rows_written(store: &Tasks) -> Vec<String> {
        let conn = store.conn().expect("open");
        let mut written = conn
            .prepare("DELETE FROM written RETURNING what")
            .and_then(|mut stmt| {
                stmt.query_map([], |row| row.get(0))?
                    .collect::<rusqlite::Result<Vec<String>>>()
            })
            .expect("read the notes");
        written.sort();
        written
    }

    /// Nothing prunes finished tasks, so a mutation that wrote every row would cost the store's
    /// whole history, and hold up every other writer for as long as that took.
    #[test]
    fn a_mutation_writes_only_the_rows_it_changes() {
        let store = scratch("rows-written");
        for n in 1..=50 {
            mk(&store, &format!("task {n}"), None);
        }
        note_writes(&store);
        let wrote = |call: &str, expected: &[&str]| {
            assert_eq!(rows_written(&store), expected, "rows written by {call}");
        };
        let create_in_demo = |parent: &str| {
            let project = Some("demo".into());
            store
                .create("x".into(), None, project, None, Some(parent.into()), None)
                .expect("create in a project");
        };
        let update = |id: &str, patch: TaskPatch| {
            store.update(id, patch).expect("update");
        };

        mk(&store, "another", None);
        wrote("create", &["insert tasks t51", "update task_next_id 1"]);
        create_in_demo("t1");
        wrote(
            "the first create in a project",
            &["insert task_seq DEMO", "insert tasks DEMO-1"],
        );
        create_in_demo("DEMO-1");
        wrote(
            "the second create in a project",
            &["insert tasks DEMO-2", "update task_seq DEMO"],
        );
        update(
            "t7",
            TaskPatch {
                title: Some("renamed".into()),
                ..TaskPatch::default()
            },
        );
        wrote("an edit", &["update tasks t7"]);
        update(
            "t8",
            TaskPatch {
                parent: Some("DEMO-1".into()),
                ..TaskPatch::default()
            },
        );
        wrote("a reparent", &["update tasks t8"]);
        store.complete("t7", None).expect("complete");
        wrote("complete", &["update tasks t7"]);
        store.reopen("t7").expect("reopen");
        wrote("reopen", &["update tasks t7"]);
        store.give_up("t9", "stuck").expect("give up");
        wrote("give_up", &["update tasks t9"]);
        store.archive("t1", true).expect("archive");
        wrote(
            "a cascading archive",
            &[
                "update tasks DEMO-1",
                "update tasks DEMO-2",
                "update tasks t1",
                "update tasks t8",
            ],
        );
        store.rename_project("demo", "shop").expect("rename");
        wrote(
            "a project rename",
            &["update tasks DEMO-1", "update tasks DEMO-2"],
        );
        store.delete("DEMO-1").expect("delete");
        wrote(
            "a delete with two children",
            &[
                "delete tasks DEMO-1",
                "update tasks DEMO-2",
                "update tasks t8",
            ],
        );

        discard(&[&store]);
    }

    /// Every cell of the tables a save covers, as SQLite holds it.
    fn stored_cells(store: &Tasks) -> Vec<Vec<rusqlite::types::Value>> {
        let conn = store.conn().expect("open");
        let mut rows = Vec::new();
        for sql in [
            "SELECT * FROM tasks ORDER BY id",
            "SELECT * FROM task_next_id",
            "SELECT * FROM task_seq ORDER BY key",
        ] {
            let mut stmt = conn.prepare(sql).expect("prepare");
            let columns = stmt.column_count();
            let table = stmt
                .query_map([], |row| (0..columns).map(|i| row.get(i)).collect())
                .expect("read a table");
            rows.extend(table.map(|row| row.expect("read a row")));
        }
        rows
    }

    /// Make `doc` the whole of what `store` holds, the way the legacy import does.
    fn save_in_full(store: &Tasks, doc: &TasksDoc) -> Result<()> {
        let conn = store.conn()?;
        let tx = conn.unchecked_transaction().expect("begin");
        db::save(&tx, doc)?;
        tx.commit().expect("commit");
        Ok(())
    }

    /// A save writes only part of the document, and has to leave the tables as writing all of it
    /// would. `doc` is what each call should have stored, kept from the views the calls return:
    /// those are built before anything is saved, so they cannot repeat a mistake of the save's.
    #[test]
    fn every_mutation_leaves_the_tables_a_full_save_would() {
        fn put(doc: &mut TasksDoc, view: TaskView) {
            doc.tasks.retain(|t| t.id != view.task.id);
            doc.tasks.push(view.task);
        }
        let whole = scratch("saved-in-full");
        let store = scratch("saved-by-change");
        let mut doc = TasksDoc::default();
        let check = |call: &str, doc: &TasksDoc| {
            save_in_full(&whole, doc).expect("save in full");
            assert_eq!(stored_cells(&store), stored_cells(&whole), "after {call}");
        };
        let step = |key: &str| NewTask {
            title: format!("step {key}"),
            project: Some("demo".into()),
            parent: Some("t1".into()),
            input: Some(serde_json::json!({"topic": key})),
            output_schema: Some(serde_json::json!({"type": "object"})),
            workflow_run: Some("run1".into()),
            step_key: Some(key.into()),
            ..NewTask::default()
        };

        put(&mut doc, mk(&store, "root", None));
        doc.next_id = 1;
        check("create", &doc);
        for (n, key) in (1..).zip(["plan", "build", "ship"]) {
            put(&mut doc, store.create_full(step(key)).expect("create step"));
            doc.seq.insert("DEMO".into(), n);
            check("create_full", &doc);
        }

        let edited = TaskPatch {
            title: Some("root, renamed".into()),
            details: Some("at length".into()),
            tag: Some("chore".into()),
            assignee: Some("agent-1".into()),
            cwd: Some("~/repos/thing".into()),
            parent: None,
            blocked_by: None,
            start_at: Some(Some(1_700_000_000)),
            due_at: Some(Some(1_700_086_400)),
        };
        put(&mut doc, store.update("t1", edited).expect("update"));
        check("update", &doc);

        let result = Some(serde_json::json!({"ok": true}));
        put(
            &mut doc,
            store.complete("DEMO-2", result).expect("complete"),
        );
        check("complete", &doc);

        let reparented = TaskPatch {
            parent: Some("DEMO-1".into()),
            ..TaskPatch::default()
        };
        put(
            &mut doc,
            store.update("DEMO-2", reparented).expect("update"),
        );
        check("a reparent", &doc);

        put(&mut doc, store.give_up("DEMO-3", "stuck").expect("give up"));
        check("give_up", &doc);

        assert!(matches!(
            store.create_full(step("plan")),
            Err(Error::DuplicateStepId(_))
        ));
        check("a refused step id", &doc);

        store.delete("DEMO-1").expect("delete");
        doc.tasks.retain(|t| t.id != "DEMO-1");
        let orphan = doc.tasks.iter_mut().find(|t| t.id == "DEMO-2");
        orphan.expect("the child").parent = Some("t1".into());
        check("delete", &doc);

        put(&mut doc, store.create_full(step("plan")).expect("recreate"));
        doc.seq.insert("DEMO".into(), 4);
        check("a step id freed by a delete and taken again", &doc);

        let archived = store.archive("t1", true).expect("archive");
        for task in &mut doc.tasks {
            if task.status == TaskStatus::Open {
                task.status = TaskStatus::Archived;
                task.updated_at = archived.task.updated_at;
            }
        }
        check("a cascading archive", &doc);

        put(&mut doc, store.reopen("DEMO-3").expect("reopen"));
        check("reopen", &doc);

        store.rename_project("demo", "shop").expect("rename");
        for task in &mut doc.tasks {
            task.project = task.project.take().map(|_| "shop".into());
        }
        check("rename_project", &doc);

        discard(&[&store, &whole]);
    }

    /// A save is handed two documents, not the call that turned one into the other, so it is held
    /// to a full save over edits no call makes as well: several rows at once, a step id passing
    /// between tasks inside one save, and the two repeats the table itself has to refuse.
    #[test]
    fn a_save_agrees_with_a_full_save_on_edits_no_call_makes() {
        fn step(id: &str, key: &str) -> Task {
            Task {
                id: id.into(),
                workflow_run: Some("run1".into()),
                step_key: Some(key.into()),
                ..TaskView::example().task
            }
        }
        type Edit = fn(&mut TasksDoc);
        // Where a save has to refuse the edit, the last field is the step id its error names.
        let edits: [(&str, Edit, Option<&str>); 6] = [
            (
                "removed, edited, left alone and added at once",
                |doc| {
                    doc.tasks.remove(0);
                    doc.tasks[0].title = "edited".into();
                    doc.tasks.push(step("t4", "d"));
                    doc.next_id = 4;
                    doc.seq.insert("NEW".into(), 1);
                },
                None,
            ),
            (
                "a removed task's step id taken by a new one",
                |doc| {
                    doc.tasks.remove(0);
                    doc.tasks.push(step("t4", "a"));
                },
                None,
            ),
            (
                "a removed task's step id taken by an edited one",
                |doc| {
                    doc.tasks.remove(0);
                    doc.tasks[0].step_key = Some("a".into());
                },
                None,
            ),
            (
                "an edited task's step id taken by a new one",
                |doc| {
                    doc.tasks[0].step_key = Some("d".into());
                    doc.tasks.push(step("t4", "a"));
                },
                None,
            ),
            (
                "a repeated step id",
                |doc| doc.tasks.push(step("t4", "a")),
                Some("run1/a"),
            ),
            (
                "a repeated id",
                |doc| doc.tasks.push(step("t1", "d")),
                Some("run1/d"),
            ),
        ];

        // Stored last first, so that a listing is only in order if it was put in order.
        let steps = TasksDoc {
            next_id: 3,
            seq: [("DEMO".to_string(), 7)].into(),
            tasks: vec![step("t3", "c"), step("t2", "b"), step("t1", "a")],
        };
        let whole = scratch("edited-in-full");
        let store = scratch("edited-by-change");
        for (edit_name, edit, refused) in edits {
            for side in [&store, &whole] {
                save_in_full(side, &steps).expect("save the three steps");
            }

            let by_change = store.with_doc(|doc| {
                edit(doc);
                Ok(((), Tasks::record_of(&TaskDeleted::new("t1"))?))
            });
            let mut doc = db::load(&whole.conn().expect("open")).expect("load");
            edit(&mut doc);
            let in_full = save_in_full(&whole, &doc);

            for outcome in [by_change, in_full] {
                let step_id = match outcome {
                    Ok(()) => None,
                    Err(Error::DuplicateStepId(step_id)) => Some(step_id),
                    Err(other) => panic!("{edit_name}: {other}"),
                };
                assert_eq!(step_id.as_deref(), refused, "{edit_name}");
            }
            assert_eq!(stored_cells(&store), stored_cells(&whole), "{edit_name}");
            let listed = store.list(None, None, None, None).expect("list");
            assert!(
                listed.is_sorted_by(|a, b| a.order(b).is_lt()),
                "{edit_name}: listed out of order"
            );
        }

        discard(&[&store, &whole]);
    }

    /// How many bytes this thread's connection to `store` writes to temporary files while `f` runs.
    #[allow(unsafe_code)]
    fn spilled(store: &Tasks, f: impl FnOnce()) -> i32 {
        let conn = store.conn().expect("open");
        let so_far = || {
            let (mut bytes, mut peak) = (0, 0);
            // SAFETY: the handle is `conn`'s own, which outlives the call, and both out-pointers
            // are to live locals.
            let status = unsafe {
                rusqlite::ffi::sqlite3_db_status(
                    conn.handle(),
                    rusqlite::ffi::SQLITE_DBSTATUS_TEMPBUF_SPILL,
                    &raw mut bytes,
                    &raw mut peak,
                    0,
                )
            };
            assert_eq!(status, rusqlite::ffi::SQLITE_OK);
            bytes
        };
        let before = so_far();
        f();
        so_far() - before
    }

    /// SQLite sorts whole rows, and through a temporary file once they outgrow its cache. The
    /// dispatcher lists once a second, and the workflow engine reads the signature of every
    /// unfinished run as often: a sort like that in either is megabytes written every second for
    /// as long as the app is up.
    #[test]
    fn no_call_writes_a_temporary_file() {
        type Call = fn(&Tasks) -> Result<()>;
        let calls: [(&str, Call); 7] = [
            ("list ready", |s| {
                s.list(None, None, None, Some(EffectiveStatus::Ready))
                    .map(drop)
            }),
            ("list", |s| s.list(None, None, None, None).map(drop)),
            ("get", |s| s.get("t1").map(drop)),
            ("find_step", |s| s.find_step("run1", "1").map(drop)),
            ("workflow_run_signature", |s| {
                s.workflow_run_signature("run1").map(drop)
            }),
            ("list_comments", |s| s.list_comments("t1").map(drop)),
            ("complete", |s| s.complete("t1", None).map(drop)),
        ];

        // 3 MB of results, and as much again in comments, where SQLite sorts 2 MB in memory.
        let result = serde_json::Value::from("x".repeat(64 * 1024));
        let step = |n: u64| Task {
            id: format!("t{n}"),
            result: Some(result.clone()),
            workflow_run: Some("run1".into()),
            step_key: Some(n.to_string()),
            ..TaskView::example().task
        };
        let doc = TasksDoc {
            tasks: (1..=48).map(step).collect(),
            ..TasksDoc::default()
        };
        let store = scratch("temp-file");
        save_in_full(&store, &doc).expect("write the fixture");
        let conn = store.conn().expect("open");
        conn.execute_batch(
            "INSERT INTO task_comments (id, task_id, body) SELECT id, 't1', result FROM tasks",
        )
        .expect("comment on t1");

        // No index has this order, so SQLite cannot get out of sorting for these two.
        let sorts = ["tasks", "task_comments"].map(|table| {
            let sql = format!("SELECT * FROM {table} ORDER BY created_at DESC, id DESC");
            spilled(&store, || conn.execute_batch(&sql).expect("sort"))
        });
        let by_call = calls.map(|(name, call)| {
            let bytes = spilled(&store, || call(&store).expect(name));
            (name, bytes)
        });
        drop(conn);
        discard(&[&store]);

        assert!(
            sorts.iter().all(|bytes| *bytes > 0),
            "the fixture is small enough to sort in memory, so no call could fail: {sorts:?}"
        );
        assert_eq!(
            by_call,
            calls.map(|(name, _)| (name, 0)),
            "bytes written to temporary files by each call"
        );
    }

    /// Nothing prunes finished tasks, so a listing none of them can match must not pay for them.
    /// The finished one here has a title that is not text, which fails any call that reads it.
    #[test]
    fn a_listing_of_open_tasks_does_not_read_the_finished_ones() {
        let store = scratch("finished-unread");
        mk(&store, "root", None);
        mk(&store, "child", Some("t1"));
        let conn = store.conn().expect("open");
        conn.execute("UPDATE tasks SET title = x'00' WHERE id = 't2'", [])
            .expect("spoil the child");
        assert!(store.list(None, None, None, None).is_err());

        // Not a loop over `TaskStatus::NOT_OPEN`: a label dropped from there would go unchecked.
        for label in ["done", "archived", "cancelled"] {
            conn.execute("UPDATE tasks SET status = ?1 WHERE id = 't2'", [label])
                .expect("finish the child");
            for (status, effective, expected) in [
                (Some(TaskStatus::Open), None, 1),
                (None, Some(EffectiveStatus::Ready), 1),
                (None, Some(EffectiveStatus::Blocked), 0),
            ] {
                let listed = store.list(None, None, status, effective).expect(label);
                assert_eq!(listed.len(), expected, "{label}, {status:?}, {effective:?}");
            }
        }

        drop(conn);
        discard(&[&store]);
    }

    /// Rows are put in order here and not by SQLite, which is only the same order if both compare
    /// ids alike. These would come out differently compared by number, by case or by locale.
    #[test]
    fn rows_come_back_in_the_order_sqlite_would_sort_them() {
        let store = scratch("row-order");
        let ids = [
            "t10", "T2", "t9", "ADI-9", "é1", "adi-1", "t1", "ADI-10", "z1", "ADI-1",
        ];
        let tasks = ids.iter().zip(0..).map(|(id, n)| Task {
            id: (*id).into(),
            created_at: 1_700_000_000 + n % 2,
            workflow_run: Some("run1".into()),
            step_key: Some((*id).into()),
            ..TaskView::example().task
        });
        let doc = TasksDoc {
            tasks: tasks.collect(),
            ..TasksDoc::default()
        };
        save_in_full(&store, &doc).expect("write the fixture");

        let sorted_by = |columns: &str| {
            let conn = store.conn().expect("open");
            conn.prepare(&format!("SELECT id FROM tasks ORDER BY {columns}"))
                .and_then(|mut stmt| {
                    stmt.query_map([], |row| row.get(0))?
                        .collect::<rusqlite::Result<Vec<String>>>()
                })
                .expect("sort")
        };
        for status in [None, Some(TaskStatus::Open)] {
            let listed = store.list(None, None, status, None).expect("list");
            let listed: Vec<String> = listed.into_iter().map(|v| v.task.id).collect();
            assert_eq!(listed, sorted_by("created_at, id"), "status {status:?}");
        }
        let signature = store.workflow_run_signature("run1").expect("signature");
        let signature: Vec<String> = signature.into_iter().map(|(id, ..)| id).collect();
        assert_eq!(signature, sorted_by("id"));

        discard(&[&store]);
    }

    #[test]
    fn effective_status_derives_from_direct_children() {
        let store = scratch("effective");
        mk(&store, "root", None);
        mk(&store, "child", Some("t1"));
        assert_eq!(
            store.get("t1").expect("get").effective,
            EffectiveStatus::Blocked
        );
        store.complete("t2", None).expect("complete child");
        assert_eq!(
            store.get("t1").expect("get").effective,
            EffectiveStatus::Ready
        );
    }

    #[test]
    fn complete_is_idempotent_and_reopen_restores_open() {
        let store = scratch("complete");
        mk(&store, "task", None);
        assert_eq!(
            store.complete("t1", None).expect("done").task.status,
            TaskStatus::Done
        );
        assert_eq!(
            store.complete("t1", None).expect("done again").task.status,
            TaskStatus::Done
        );
        assert_eq!(
            store.reopen("t1").expect("reopen").task.status,
            TaskStatus::Open
        );
    }

    #[test]
    fn archived_task_must_be_reopened_before_completing() {
        let store = scratch("archived");
        mk(&store, "task", None);
        store.archive("t1", true).expect("archive");
        assert!(matches!(
            store.complete("t1", None),
            Err(Error::ReopenFirst)
        ));
        store.reopen("t1").expect("reopen");
        store.complete("t1", None).expect("complete after reopen");
    }

    #[test]
    fn archive_cascade_only_archives_open_descendants() {
        let store = scratch("cascade");
        mk(&store, "root", None);
        mk(&store, "open-child", Some("t1"));
        let done_child = mk(&store, "done-child", Some("t1"));
        store.complete(&done_child.task.id, None).expect("complete");
        store.archive("t1", true).expect("archive cascade");
        assert_eq!(
            store.get("t2").expect("get").task.status,
            TaskStatus::Archived
        );
        assert_eq!(store.get("t3").expect("get").task.status, TaskStatus::Done);
    }

    #[test]
    fn reparenting_into_a_cycle_is_rejected() {
        let store = scratch("cycle");
        mk(&store, "root", None);
        mk(&store, "child", Some("t1"));
        let patch = TaskPatch {
            parent: Some("t2".into()),
            ..TaskPatch::default()
        };
        assert!(matches!(store.update("t1", patch), Err(Error::Cycle)));
    }

    #[test]
    fn delete_reparents_children_to_the_removed_tasks_parent() {
        let store = scratch("delete");
        mk(&store, "root", None);
        mk(&store, "mid", Some("t1"));
        mk(&store, "leaf", Some("t2"));
        store.delete("t2").expect("delete mid");
        assert_eq!(
            store.get("t3").expect("get").task.parent.as_deref(),
            Some("t1")
        );
        assert!(matches!(store.get("t2"), Err(Error::NotFound(_))));
    }

    /// Everything but the project has to come through as it was. The fixture's `updated_at` lies in
    /// the past, so that moving it would show.
    #[test]
    fn rename_project_refiles_that_projects_tasks_and_nobody_elses() {
        let task = |id: &str, project: Option<&str>| Task {
            id: id.into(),
            project: project.map(Into::into),
            ..TaskView::example().task
        };
        let doc = TasksDoc {
            next_id: 1,
            seq: [("OLD".to_string(), 3), ("OTHER".to_string(), 1)].into(),
            tasks: vec![
                task("OLD-1", Some("old")),
                Task {
                    parent: Some("OLD-1".into()),
                    ..task("OLD-2", Some("old"))
                },
                Task {
                    status: TaskStatus::Done,
                    ..task("OLD-3", Some("old"))
                },
                task("OTHER-1", Some("other")),
                task("t1", None),
            ],
        };
        let store = scratch("rename-project");
        save_in_full(&store, &doc).expect("write the fixture");

        assert_eq!(store.rename_project("old", "old").expect("same id"), 0);
        assert_eq!(store.rename_project("old", "new").expect("rename"), 3);

        let mut refiled = doc.tasks;
        for task in &mut refiled[..3] {
            task.project = Some("new".into());
        }
        let stored: Vec<Task> = store
            .list(None, None, None, None)
            .expect("list")
            .into_iter()
            .map(|view| view.task)
            .collect();
        assert_eq!(stored, refiled);
        let events = adi_events::Events::with_config(store.config().clone())
            .catch_up("sub", 10)
            .expect("catch up");
        assert!(events.is_empty(), "a rename edits no task: {events:?}");

        let subtask = mk(&store, "next", Some("OLD-1")).task;
        assert_eq!(subtask.id, "NEW-1", "a new task takes the new key");
        assert_eq!(subtask.project.as_deref(), Some("new"));

        assert_eq!(store.rename_project("old", "new").expect("again"), 0);
        discard(&[&store]);
    }

    /// The rename has moved the project's directory, and a run cannot start in one that is gone.
    /// Whose task it is does not matter: anybody's may work in there.
    #[test]
    fn rename_project_repoints_every_cwd_in_the_projects_directory() {
        let store = scratch("rename-project-cwd");
        let projects = store.config().projects_dir();
        let dir = |path: &str| projects.join(path).display().to_string();
        let task = |id: &str, project: &str, cwd: String| Task {
            id: id.into(),
            project: Some(project.into()),
            cwd: Some(cwd),
            ..TaskView::example().task
        };
        let doc = TasksDoc {
            tasks: vec![
                task("OLD-1", "old", dir("old/app")),
                task("OLD-2", "old", "/srv/app".into()),
                task("OTHER-1", "other", dir("old")),
                task("OTHER-2", "other", dir("older/app")),
            ],
            ..TasksDoc::default()
        };
        save_in_full(&store, &doc).expect("write the fixture");

        assert_eq!(store.rename_project("old", "new").expect("rename"), 3);

        let mut followed = doc.tasks;
        followed[0].project = Some("new".into());
        followed[0].cwd = Some(dir("new/app"));
        followed[1].project = Some("new".into());
        followed[2].cwd = Some(dir("new"));
        let stored: Vec<Task> = store
            .list(None, None, None, None)
            .expect("list")
            .into_iter()
            .map(|view| view.task)
            .collect();
        assert_eq!(stored, followed);
        assert_eq!(store.rename_project("old", "new").expect("again"), 0);
        discard(&[&store]);
    }

    #[test]
    fn moved_dir_finds_a_directory_however_a_run_may_have_it_spelled() {
        let home = Path::new("/home/me");
        let (from, to) = (
            Path::new("/home/me/.adi/mono/projects/old"),
            Path::new("/home/me/.adi/mono/projects/new"),
        );
        let moved = |dir: &str| task::moved_dir_at(home, dir, from, to);

        for start in ["/home/me", "~", "$HOME", "${HOME}"] {
            for rest in ["", "/app", "/app/web"] {
                let at = |id: &str| format!("{start}/.adi/mono/projects/{id}{rest}");
                // As paths, since a joined one has the separators of the platform.
                assert_eq!(
                    moved(&at("old")).map(PathBuf::from),
                    Some(PathBuf::from(at("new"))),
                );
                assert_eq!(moved(&at("older")), None);
            }
        }
        assert_eq!(
            moved(" ~/.adi/mono/projects/old/ ").map(PathBuf::from),
            Some(PathBuf::from("~/.adi/mono/projects/new"))
        );
        for elsewhere in [
            "",
            "~",
            "/home/me/.adi/mono/projects",
            "~somebody/.adi/mono/projects/old",
            "projects/old",
            "/srv/.adi/mono/projects/old",
        ] {
            assert_eq!(moved(elsewhere), None, "{elsewhere:?}");
        }
    }

    /// A store does not have to be in the home directory, and then it has one spelling only.
    #[test]
    fn moved_dir_works_for_a_store_outside_the_home_directory() {
        let (from, to) = (
            Path::new("/srv/projects/old"),
            Path::new("/srv/projects/new"),
        );
        let moved = |dir: &str| task::moved_dir_at(Path::new("/home/me"), dir, from, to);
        assert_eq!(
            moved("/srv/projects/old/app").map(PathBuf::from),
            Some(PathBuf::from("/srv/projects/new/app"))
        );
        assert_eq!(moved("~/projects/old/app"), None);
    }

    /// Left waiting, a pre-SQLite task file would be imported after the rename, old id and all.
    #[test]
    fn rename_project_covers_a_task_file_that_is_still_to_be_imported() {
        let store = scratch("rename-project-legacy");
        let legacy = br#"{"next_id":0,"seq":{"OLD":1},"tasks":[{"id":"OLD-1","title":"legacy task",
            "status":"open","project":"old","created_at":1,"updated_at":1}]}"#;
        store
            .config()
            .module("tasks")
            .write_raw("tasks.json", legacy)
            .expect("write legacy task file");

        assert_eq!(store.rename_project("old", "new").expect("rename"), 1);
        let task = store.get("OLD-1").expect("get").task;
        assert_eq!(task.project.as_deref(), Some("new"));
        discard(&[&store]);
    }

    #[test]
    fn list_filters_by_stored_and_effective_status() {
        let store = scratch("list");
        mk(&store, "a", None);
        mk(&store, "b", None);
        store.complete("t2", None).expect("complete");
        let open = store
            .list(None, None, Some(TaskStatus::Open), None)
            .expect("list open");
        assert_eq!(open.len(), 1);
        assert_eq!(open[0].task.id, "t1");
        let done = store
            .list(None, None, None, Some(EffectiveStatus::Done))
            .expect("list done");
        assert_eq!(done.len(), 1);
        assert_eq!(done[0].task.id, "t2");
    }

    /// A table holding a parent in each status over every mix of child statuses, spread across
    /// three projects and three tags.
    fn tree_of_every_shape() -> Vec<Task> {
        let statuses = [TaskStatus::Open, TaskStatus::Done, TaskStatus::Archived];
        let mut tasks: Vec<Task> = Vec::new();
        let mut add = |parent: Option<String>, status: TaskStatus| {
            let n = tasks.len();
            // Zero-padded, so that the store's `created_at, id` order is the order added.
            let id = format!("t{n:03}");
            tasks.push(Task {
                id: id.clone(),
                status,
                parent,
                project: [None, Some("alpha"), Some("beta")][n % 3].map(Into::into),
                tag: [None, Some("bug"), Some("chore")][n / 3 % 3].map(Into::into),
                ..TaskView::example().task
            });
            id
        };
        for parent_status in statuses {
            for mix in 0..8 {
                let parent = add(None, parent_status);
                for (bit, child_status) in statuses.into_iter().enumerate() {
                    if mix & (1 << bit) != 0 {
                        add(Some(parent.clone()), child_status);
                    }
                }
            }
        }
        // Only direct children count: an open grandchild leaves the root ready.
        let root = add(None, TaskStatus::Open);
        let mid = add(Some(root), TaskStatus::Done);
        add(Some(mid), TaskStatus::Open);
        // Two shapes the store refuses to create, which a hand edit or an old import can still
        // leave in the table: a parent that is not there, and a task that is its own.
        add(Some("gone".into()), TaskStatus::Open);
        let own = add(None, TaskStatus::Open);
        tasks.last_mut().expect("just added").parent = Some(own);
        tasks
    }

    /// No filter, then each of `values` as the filter.
    fn unfiltered_then_each<T: Copy>(values: &[T]) -> Vec<Option<T>> {
        std::iter::once(None)
            .chain(values.iter().copied().map(Some))
            .collect()
    }

    /// A view is defined one task at a time: its children are the tasks naming it as their parent,
    /// and an open task is blocked while one of them is open. `list` counts every task's children
    /// in a single pass over the table instead, so it is held here to the definition applied the
    /// slow way, under every combination of filters.
    #[test]
    fn list_agrees_with_the_per_task_derivation_under_every_filter() {
        let store = scratch("list-derivation");
        let doc = TasksDoc {
            tasks: tree_of_every_shape(),
            ..TasksDoc::default()
        };
        let conn = store.conn().expect("open");
        db::save(&conn, &doc).expect("write the fixture");
        for label in TaskStatus::NOT_OPEN {
            assert_ne!(TaskStatus::parse(label), TaskStatus::Open, "{label}");
        }
        // Half the rows under a label this build reads and never writes: the older name of
        // `archived`, and one it does not know, which reads as `open`.
        conn.execute_batch(
            "UPDATE tasks SET status = 'cancelled' WHERE status = 'archived' AND rowid % 2;
             UPDATE tasks SET status = 'paused' WHERE status = 'open' AND rowid % 2;",
        )
        .expect("relabel");

        let by_definition = |task: &Task| {
            let children: Vec<&Task> = doc
                .tasks
                .iter()
                .filter(|child| child.parent.as_deref() == Some(task.id.as_str()))
                .collect();
            let open = children
                .iter()
                .filter(|child| child.status == TaskStatus::Open)
                .count();
            let effective = match task.status {
                TaskStatus::Archived => EffectiveStatus::Archived,
                TaskStatus::Done => EffectiveStatus::Done,
                TaskStatus::Open if open > 0 => EffectiveStatus::Blocked,
                TaskStatus::Open => EffectiveStatus::Ready,
            };
            (task.id.clone(), effective, children.len(), open)
        };
        let statuses = [TaskStatus::Open, TaskStatus::Done, TaskStatus::Archived];
        let effectives = [
            EffectiveStatus::Ready,
            EffectiveStatus::Blocked,
            EffectiveStatus::Done,
            EffectiveStatus::Archived,
        ];
        for project in unfiltered_then_each(&["alpha", "beta"]) {
            for tag in unfiltered_then_each(&["bug", "chore"]) {
                for status in unfiltered_then_each(&statuses) {
                    for effective in unfiltered_then_each(&effectives) {
                        let expected: Vec<_> = doc
                            .tasks
                            .iter()
                            .filter(|t| {
                                project.is_none_or(|p| t.project.as_deref() == Some(p))
                                    && tag.is_none_or(|g| t.tag.as_deref() == Some(g))
                                    && status.is_none_or(|s| t.status == s)
                            })
                            .map(&by_definition)
                            .filter(|(_, computed, ..)| effective.is_none_or(|e| *computed == e))
                            .collect();
                        let listed: Vec<_> = store
                            .list(
                                project.map(Into::into),
                                tag.map(Into::into),
                                status,
                                effective,
                            )
                            .expect("list")
                            .into_iter()
                            .map(|v| (v.task.id, v.effective, v.children_total, v.children_open))
                            .collect();
                        assert_eq!(
                            listed, expected,
                            "project {project:?}, tag {tag:?}, status {status:?}, \
                             effective {effective:?}"
                        );
                    }
                }
            }
        }
    }

    #[test]
    fn create_full_sets_the_workflow_step_fields_and_enforces_unique_step_ids() {
        let store = scratch("steps");
        let step = store
            .create_full(NewTask {
                title: "research".into(),
                workflow_run: Some("run1".into()),
                step_key: Some("research".into()),
                input: Some(serde_json::json!({"topic": "adi"})),
                output_schema: Some(serde_json::json!({"type": "object"})),
                ..NewTask::default()
            })
            .expect("create step");
        assert_eq!(step.task.step_id(), Some("run1/research".to_string()));
        assert_eq!(step.task.input, Some(serde_json::json!({"topic": "adi"})));

        let duplicate = store.create_full(NewTask {
            title: "research again".into(),
            workflow_run: Some("run1".into()),
            step_key: Some("research".into()),
            ..NewTask::default()
        });
        assert!(matches!(duplicate, Err(Error::DuplicateStepId(ref s)) if s == "run1/research"));

        // A different run, or a different key, is a different stepId and is not rejected.
        assert!(
            store
                .create_full(NewTask {
                    title: "research, run 2".into(),
                    workflow_run: Some("run2".into()),
                    step_key: Some("research".into()),
                    ..NewTask::default()
                })
                .is_ok()
        );
    }

    #[test]
    fn find_step_locates_a_task_by_its_run_and_key_or_reports_none() {
        let store = scratch("find-step");
        store
            .create_full(NewTask {
                title: "research".into(),
                workflow_run: Some("run1".into()),
                step_key: Some("research".into()),
                ..NewTask::default()
            })
            .expect("create step");

        let found = store.find_step("run1", "research").expect("find");
        assert_eq!(found.map(|v| v.task.title), Some("research".to_string()));
        assert!(store.find_step("run1", "other").expect("find").is_none());
        assert!(store.find_step("run2", "research").expect("find").is_none());
    }

    #[test]
    fn create_full_rejects_an_invalid_output_schema() {
        let store = scratch("bad-schema");
        let err = store
            .create_full(NewTask {
                title: "step".into(),
                // `type` must be a string or array of strings, not a number — invalid JSON Schema.
                output_schema: Some(serde_json::json!({"type": 5})),
                ..NewTask::default()
            })
            .expect_err("invalid schema must be rejected at creation");
        assert!(matches!(err, Error::InvalidOutputSchema(_)));
    }

    #[test]
    fn complete_requires_and_validates_a_result_against_the_output_schema() {
        let store = scratch("result-validation");
        let step = store
            .create_full(NewTask {
                title: "step".into(),
                output_schema: Some(serde_json::json!({
                    "type": "object",
                    "properties": {"ok": {"type": "boolean"}},
                    "required": ["ok"]
                })),
                ..NewTask::default()
            })
            .expect("create step");
        let id = step.task.id.clone();

        assert!(matches!(
            store.complete(&id, None),
            Err(Error::ResultRequired)
        ));

        let bad = store.complete(&id, Some(serde_json::json!({"ok": "not a bool"})));
        match bad {
            Err(Error::ResultInvalid { path, .. }) => assert_eq!(path, "/ok"),
            other => panic!("expected ResultInvalid, got {other:?}"),
        }

        let done = store
            .complete(&id, Some(serde_json::json!({"ok": true})))
            .expect("complete with a valid result");
        assert_eq!(done.task.status, TaskStatus::Done);
        assert_eq!(done.task.result, Some(serde_json::json!({"ok": true})));
    }

    #[test]
    fn complete_without_a_new_result_keeps_the_previous_one() {
        let store = scratch("keep-result");
        mk(&store, "task", None);
        store
            .complete("t1", Some(serde_json::json!({"a": 1})))
            .expect("complete with result");
        store.reopen("t1").expect("reopen");
        let done_again = store
            .complete("t1", None)
            .expect("complete again without a result");
        assert_eq!(done_again.task.result, Some(serde_json::json!({"a": 1})));
    }

    #[test]
    fn give_up_records_a_reason_without_changing_status_and_reopen_clears_it() {
        let store = scratch("give-up");
        mk(&store, "task", None);
        let gave_up = store
            .give_up("t1", "the API key is missing")
            .expect("give up");
        assert_eq!(gave_up.task.status, TaskStatus::Open);
        assert_eq!(
            gave_up.task.give_up_reason.as_deref(),
            Some("the API key is missing")
        );

        let reopened = store.reopen("t1").expect("reopen");
        assert_eq!(reopened.task.give_up_reason, None);
    }

    #[test]
    fn give_up_is_rejected_once_the_task_is_done_or_archived() {
        let store = scratch("give-up-finished");
        mk(&store, "task", None);
        store.complete("t1", None).expect("complete");
        assert!(matches!(
            store.give_up("t1", "too late"),
            Err(Error::NotOpen(_))
        ));

        mk(&store, "task2", None);
        store.archive("t2", false).expect("archive");
        assert!(matches!(
            store.give_up("t2", "too late"),
            Err(Error::NotOpen(_))
        ));
    }

    #[test]
    fn comments_round_trip_survive_task_updates_and_clean_up_on_task_delete() {
        let store = scratch("comments");
        let task = mk(&store, "investigate bug", None);
        let id = &task.task.id;

        assert!(matches!(
            store.add_comment(id, "   ".into(), None),
            Err(Error::EmptyComment)
        ));
        assert!(matches!(
            store.add_comment("missing", "hi".into(), None),
            Err(Error::NotFound(_))
        ));

        let c1 = store
            .add_comment(id, "Root cause found".into(), Some("agent-1".into()))
            .expect("c1");
        let c2 = store
            .add_comment(id, "Fix verified".into(), None)
            .expect("c2");
        assert_eq!(c1.id, "c1");
        assert_eq!(c2.id, "c2");
        assert_eq!(c1.author.as_deref(), Some("agent-1"));
        assert_eq!(c2.author, None);

        // Editing the task writes its row again; comments, in a table of their own, must survive.
        store
            .update(
                id,
                TaskPatch {
                    title: Some("investigate bug (updated)".into()),
                    ..TaskPatch::default()
                },
            )
            .expect("update");
        let listed = store.list_comments(id).expect("list");
        assert_eq!(listed, vec![c1.clone(), c2.clone()]);

        // Deleting one comment removes only that comment.
        store.delete_comment(id, &c1.id).expect("delete c1");
        assert!(matches!(
            store.delete_comment(id, &c1.id),
            Err(Error::CommentNotFound(_))
        ));
        assert_eq!(store.list_comments(id).expect("list after rm"), vec![c2]);

        // Deleting the task removes its remaining comments too.
        store.delete(id).expect("delete task");
        assert!(matches!(store.list_comments(id), Err(Error::NotFound(_))));
    }

    #[test]
    fn status_of_tracks_each_lifecycle_state_and_returns_none_for_missing_tasks() {
        let store = scratch("status-of");
        assert_eq!(store.status_of("t999").expect("missing"), None);

        let task = mk(&store, "ship it", None);
        let id = &task.task.id;
        assert_eq!(store.status_of(id).expect("open"), Some(TaskStatus::Open));

        store.give_up(id, "blocked").expect("give up");
        assert_eq!(
            store.status_of(id).expect("given up"),
            Some(TaskStatus::Open)
        );

        store.complete(id, None).expect("complete");
        assert_eq!(store.status_of(id).expect("done"), Some(TaskStatus::Done));

        store.reopen(id).expect("reopen");
        assert_eq!(
            store.status_of(id).expect("reopened"),
            Some(TaskStatus::Open)
        );

        store.archive(id, false).expect("archive");
        assert_eq!(
            store.status_of(id).expect("archived"),
            Some(TaskStatus::Archived)
        );
    }

    #[test]
    fn blocked_by_affects_effective_status_and_unblocks_on_complete_archive_or_remove() {
        let store = scratch("blocked-by-status");
        let a = mk(&store, "prereq A", None);
        let b = mk(&store, "prereq B", None);
        let c = store
            .create_full(NewTask {
                title: "dependent C".into(),
                blocked_by: vec![b.task.id.clone(), a.task.id.clone(), a.task.id.clone()],
                ..NewTask::default()
            })
            .expect("create C");

        assert_eq!(c.task.blocked_by, vec!["t1", "t2"]);
        assert_eq!(c.blocked_by_open, 2);
        assert_eq!(c.effective, EffectiveStatus::Blocked);
        assert_eq!(store.get("t1").expect("t1").blocks, vec!["t3"]);
        assert_eq!(store.get("t2").expect("t2").blocks, vec!["t3"]);

        // Fast-path `list` (only_open) must agree on effective status and rollups.
        let ready: Vec<String> = store
            .list(None, None, None, Some(EffectiveStatus::Ready))
            .expect("ready")
            .into_iter()
            .map(|v| v.task.id)
            .collect();
        assert_eq!(ready, vec!["t1", "t2"]);
        let blocked: Vec<TaskView> = store
            .list(None, None, None, Some(EffectiveStatus::Blocked))
            .expect("blocked");
        assert_eq!(blocked.len(), 1);
        assert_eq!(blocked[0].task.id, "t3");
        assert_eq!(blocked[0].blocked_by_open, 2);
        assert_eq!(blocked[0].task.blocked_by, vec!["t1", "t2"]);

        // Complete t1: still blocked by t2.
        store.complete("t1", None).expect("complete t1");
        let c = store.get("t3").expect("t3");
        assert_eq!(c.effective, EffectiveStatus::Blocked);
        assert_eq!(c.blocked_by_open, 1);
        assert_eq!(c.task.blocked_by, vec!["t1", "t2"]);

        // Archive t2: now ready, relation preserved.
        store.archive("t2", false).expect("archive t2");
        let c = store.get("t3").expect("t3");
        assert_eq!(c.effective, EffectiveStatus::Ready);
        assert_eq!(c.blocked_by_open, 0);
        assert_eq!(c.task.blocked_by, vec!["t1", "t2"]);
        let ready: Vec<String> = store
            .list(None, None, None, Some(EffectiveStatus::Ready))
            .expect("ready after archive")
            .into_iter()
            .map(|v| v.task.id)
            .collect();
        assert_eq!(ready, vec!["t3"]);

        // Reopen t1: C becomes blocked again.
        store.reopen("t1").expect("reopen t1");
        assert_eq!(
            store.get("t3").expect("t3").effective,
            EffectiveStatus::Blocked
        );

        // Removing t1 as blocker makes C ready again (idempotent on repeat).
        let c = store.remove_blocker("t3", "t1").expect("remove t1");
        assert_eq!(c.effective, EffectiveStatus::Ready);
        assert_eq!(c.task.blocked_by, vec!["t2"]);
        let c_again = store.remove_blocker("t3", "t1").expect("idempotent remove");
        assert_eq!(c_again.task.blocked_by, vec!["t2"]);
    }

    #[test]
    fn blocked_by_rejects_missing_tasks_and_direct_transitive_or_parent_cycles() {
        let store = scratch("blocked-by-cycles");
        let a = mk(&store, "A", None);
        let b = mk(&store, "B", None);
        let c = mk(&store, "C", None);

        // Missing blocker
        assert!(matches!(
            store.add_blocker(&a.task.id, "t999"),
            Err(Error::BlockerMissing(_))
        ));
        // Self-block
        assert!(matches!(
            store.add_blocker(&a.task.id, &a.task.id),
            Err(Error::BlockerCycle)
        ));

        // A blocked by B, B blocked by C -> C blocked by A is a transitive cycle.
        store.add_blocker(&a.task.id, &b.task.id).expect("A <- B");
        store.add_blocker(&b.task.id, &c.task.id).expect("B <- C");
        assert!(matches!(
            store.add_blocker(&b.task.id, &a.task.id),
            Err(Error::BlockerCycle)
        ));
        assert!(matches!(
            store.add_blocker(&c.task.id, &a.task.id),
            Err(Error::BlockerCycle)
        ));

        // Mixed parent + blocker deadlock: P has child CH, so P waits on CH.
        // Blocking CH by P (or creating a child blocked by its parent) would deadlock.
        let parent = mk(&store, "Parent", None);
        let child = mk(&store, "Child", Some(&parent.task.id));
        let grand = mk(&store, "Grandchild", Some(&child.task.id));
        assert!(matches!(
            store.add_blocker(&child.task.id, &parent.task.id),
            Err(Error::BlockerCycle)
        ));
        assert!(matches!(
            store.add_blocker(&grand.task.id, &parent.task.id),
            Err(Error::BlockerCycle)
        ));
        assert!(matches!(
            store.create_full(NewTask {
                title: "deadlock child".into(),
                parent: Some(parent.task.id.clone()),
                blocked_by: vec![parent.task.id.clone()],
                ..NewTask::default()
            }),
            Err(Error::BlockerCycle)
        ));

        // Sibling blocking is valid (common case: step 2 blocked by step 1 under the same parent).
        let sibling = mk(&store, "Sibling", Some(&parent.task.id));
        let sibling = store
            .add_blocker(&sibling.task.id, &child.task.id)
            .expect("sibling blocked by sibling");
        assert_eq!(sibling.effective, EffectiveStatus::Blocked);

        // Reparenting A under B when A is already blocked by B would deadlock (B -> A -> B).
        assert!(matches!(
            store.update(
                &a.task.id,
                TaskPatch {
                    parent: Some(b.task.id.clone()),
                    ..TaskPatch::default()
                }
            ),
            Err(Error::Cycle)
        ));
        // Clearing blocked_by and setting parent in the same update succeeds.
        let swapped = store
            .update(
                &a.task.id,
                TaskPatch {
                    parent: Some(b.task.id.clone()),
                    blocked_by: Some(Vec::new()),
                    ..TaskPatch::default()
                },
            )
            .expect("atomic swap");
        assert_eq!(swapped.task.parent.as_deref(), Some(b.task.id.as_str()));
        assert!(swapped.task.blocked_by.is_empty());
    }

    #[test]
    fn deleting_a_blocker_cleans_up_references_and_unblocks_dependents() {
        let store = scratch("blocked-by-delete");
        let blocker = mk(&store, "Blocker", None);
        let dep = store
            .create_full(NewTask {
                title: "Dependent".into(),
                blocked_by: vec![blocker.task.id.clone()],
                ..NewTask::default()
            })
            .expect("dep");
        assert_eq!(dep.effective, EffectiveStatus::Blocked);

        store.delete(&blocker.task.id).expect("delete blocker");
        let dep = store.get(&dep.task.id).expect("dep still exists");
        assert!(dep.task.blocked_by.is_empty());
        assert_eq!(dep.blocked_by_open, 0);
        assert_eq!(dep.effective, EffectiveStatus::Ready);
    }

    #[test]
    fn schedule_create_update_clear_and_validation() {
        let store = scratch("schedule-validation");

        assert!(matches!(
            store.create_full(NewTask {
                title: "Backwards".into(),
                start_at: Some(2000),
                due_at: Some(1000),
                ..NewTask::default()
            }),
            Err(Error::InvalidSchedule)
        ));

        let created = store
            .create_full(NewTask {
                title: "Planned".into(),
                start_at: Some(1_700_000_000),
                due_at: Some(1_700_086_400),
                ..NewTask::default()
            })
            .expect("create scheduled task");
        assert_eq!(created.task.start_at, Some(1_700_000_000));
        assert_eq!(created.task.due_at, Some(1_700_086_400));

        // Omitting schedule fields in update leaves them intact.
        let renamed = store
            .update(
                &created.task.id,
                TaskPatch {
                    title: Some("Planned v2".into()),
                    ..TaskPatch::default()
                },
            )
            .expect("rename keeps schedule");
        assert_eq!(renamed.task.start_at, Some(1_700_000_000));
        assert_eq!(renamed.task.due_at, Some(1_700_086_400));

        // Moving start_at after existing due_at is rejected.
        assert!(matches!(
            store.update(
                &created.task.id,
                TaskPatch {
                    start_at: Some(Some(1_700_200_000)),
                    ..TaskPatch::default()
                }
            ),
            Err(Error::InvalidSchedule)
        ));

        // Clearing start_at while keeping due_at succeeds, then clearing due_at too.
        let cleared_start = store
            .update(
                &created.task.id,
                TaskPatch {
                    start_at: Some(None),
                    ..TaskPatch::default()
                },
            )
            .expect("clear start_at");
        assert_eq!(cleared_start.task.start_at, None);
        assert_eq!(cleared_start.task.due_at, Some(1_700_086_400));

        let cleared_both = store
            .update(
                &created.task.id,
                TaskPatch {
                    due_at: Some(None),
                    ..TaskPatch::default()
                },
            )
            .expect("clear due_at");
        assert_eq!(cleared_both.task.start_at, None);
        assert_eq!(cleared_both.task.due_at, None);
    }

    #[test]
    fn migrates_pre_schedule_sqlite_table_without_losing_rows() {
        let dir = std::env::temp_dir().join(format!(
            "adi-tasks-migrate-schedule-{}-{}",
            std::process::id(),
            now_unix()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        let db_dir = dir.join("tasks");
        std::fs::create_dir_all(&db_dir).expect("mkdir");
        let db_path = db_dir.join("tasks.db");
        {
            let conn = Connection::open(&db_path).expect("open raw db");
            conn.execute_batch(
                "CREATE TABLE tasks (
                    id TEXT NOT NULL PRIMARY KEY,
                    title TEXT NOT NULL,
                    details TEXT,
                    status TEXT NOT NULL DEFAULT 'open',
                    project TEXT,
                    cwd TEXT,
                    parent TEXT,
                    tag TEXT,
                    assignee TEXT,
                    created_at INTEGER NOT NULL DEFAULT 0,
                    updated_at INTEGER NOT NULL DEFAULT 0,
                    input TEXT,
                    output_schema TEXT,
                    result TEXT,
                    workflow_run TEXT,
                    step_key TEXT,
                    give_up_reason TEXT
                );
                INSERT INTO tasks (id, title, status, created_at, updated_at)
                VALUES ('t1', 'Legacy task', 'open', 1700000000, 1700000000);",
            )
            .expect("seed old schema");
        }
        db::forget_connections();
        let store = Tasks::with_config(Config::with_root(dir.clone()));
        let legacy = store.get("t1").expect("read migrated task");
        assert_eq!(legacy.task.title, "Legacy task");
        assert_eq!(legacy.task.start_at, None);
        assert_eq!(legacy.task.due_at, None);

        let scheduled = store
            .update(
                "t1",
                TaskPatch {
                    start_at: Some(Some(1_700_000_000)),
                    due_at: Some(Some(1_700_086_400)),
                    ..TaskPatch::default()
                },
            )
            .expect("schedule migrated task");
        assert_eq!(scheduled.task.start_at, Some(1_700_000_000));
        assert_eq!(scheduled.task.due_at, Some(1_700_086_400));
        db::forget_connections();
        let _ = std::fs::remove_dir_all(&dir);
    }
}
