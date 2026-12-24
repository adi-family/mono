//! The connections a process keeps to a store's `log.db`, one for each [`Role`].
//!
//! Every [`Events`](crate::Events) on a store shares them. The first call that needs one opens it,
//! and they close with the last of those handles. A service holds one for life, in its
//! [`DiagnosticLayer`](crate::diagnostics::DiagnosticLayer), so its connections stay open; a
//! command, or a test process that goes through hundreds of stores, leaves none behind.
//!
//! # Why they are kept
//!
//! The log is polled, by some of its readers every second. While nobody else has it open, opening
//! it creates `log.db-wal` and `log.db-shm` and closing it deletes them again. With a connection
//! per call, a poll that finds nothing would still need free descriptors and room on the disk, and
//! a full disk stops every subscriber with `unable to open database file`. A connection that is
//! already open goes on reading.
//!
//! # Why one for each role
//!
//! A call has its connection to itself, so calls in one role take turns. One that is waiting out
//! its busy timeout on another process's write lock keeps the next one waiting too, which is why
//! those that write get [`BUSY_TIMEOUT`] for both waits together. Polls take turns among
//! themselves: SQLite does not make a reader wait for a writer, and neither may this. A poll does
//! not give up when its turn is late either, because consumers take a position they could not read
//! for 0 and would go back to the oldest event there is. The reads that may walk a whole table are
//! kept apart from the polls, so that a turn is short.
//!
//! It is this fixed number, and not one per thread as `tasks.db` and `sessions.db` have, because
//! any thread of a service may log a warning. A connection costs two descriptors, and launchd
//! starts a service with 256 in all.
//!
//! # When the log is deleted
//!
//! Somebody may delete it while services have it open, or put another in its place. SQLite does not
//! look: it goes on committing to files that nobody else will ever open, and reports success. So
//! every call first looks whether its connection still has the log open, all of its [`Files`].
//! `log.db` alone would not do. A call in the middle of an `rm log.db*` creates a new log, and
//! loses the new `log.db-wal` to the rest of that `rm`.
//!
//! If it has not, **all the connections are closed before one is opened again**. Two that have
//! different files open are not safe beside each other:
//!
//! - After `log.db` was deleted alone, the old one and the new one use the same `log.db-shm`.
//!   SQLite tells by a POSIX lock whether anybody has that in use, and a process neither sees its
//!   own such locks nor keeps them once it closes any descriptor of the file. The connection to the
//!   new log would empty the shared memory under the old one, and the old one, when it is closed,
//!   would take the lock of the new one with it, for another process to do the same.
//! - After `log.db-wal` was deleted alone, a connection opened next gets a new one, but shares the
//!   index of the old one with the connections of its process that have that open.
//!
//! # What holding one forbids
//!
//! **Nothing may log through `tracing` while it holds [`Role::Reporter`]**, or a transaction in any
//! role. A warning runs `DiagnosticLayer` on the thread that logged it, and the layer would wait
//! there for what its own caller has, then give up and drop the record.
//! [`complain`](crate::diagnostics::complain) is the way to say something. Nor may a method that
//! holds a connection call one that takes one: in the same role it would wait for itself, and keep
//! every call after it waiting too.

use std::collections::BTreeMap;
use std::ops::Deref;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError, TryLockError, Weak};
use std::time::{Duration, Instant};

use adi_config::Module;
use rusqlite::{Connection, ErrorCode, ffi};

use crate::{DB_FILE, Error, PRAGMAS, Result, SCHEMA, diagnostics};

/// How long a call that writes waits: for the calls of its role ahead of it, and for whoever has
/// the log locked, both together. SQLite allows its part of that to each statement anew.
pub(crate) const BUSY_TIMEOUT: Duration = Duration::from_secs(5);

/// How often a call that may not wait for good looks whether its connection has come free. Most
/// calls are done with one sooner than this.
const POLL_EVERY: Duration = Duration::from_millis(1);

/// What a connection is for.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Role {
    /// Appending events and moving cursors. The only one whose commits are synced (see
    /// [`PRAGMAS`]).
    Writer,
    /// Reading events by their position, and cursors.
    Poller,
    /// Reading by anything else, which can take a walk through a whole table.
    Searcher,
    /// Storing diagnostics.
    Reporter,
}

const ROLES: usize = 4;

/// `None` until a call needs it, and again after an open that failed.
type Slot = Mutex<Option<Open>>;

#[derive(Debug)]
struct Open {
    conn: Connection,
    files: Files,
}

/// A store's connections, and where to open them.
#[derive(Debug)]
pub(crate) struct Shared {
    module: Module,
    /// By [`Role`]. Whoever needs more than one takes them in this order.
    slots: [Slot; ROLES],
    /// What those of them that are open have open, for a call that is about to open another. Held
    /// for as long as that takes: when several connections create a log at the same moment, SQLite
    /// can refuse some of them with `database is locked`, busy timeout or not.
    files: Mutex<Option<Files>>,
    /// [`BUSY_TIMEOUT`], except in the tests that need another.
    limit: Duration,
}

impl Shared {
    /// What this process's other handles on `module`'s log already share, or something new to
    /// share when there are none.
    pub(crate) fn of(module: Module) -> Arc<Self> {
        // Weak, so that it is the handles that keep a connection open and never this map.
        static SHARED: Mutex<BTreeMap<PathBuf, Weak<Shared>>> = Mutex::new(BTreeMap::new());

        let mut shared = SHARED.lock().unwrap_or_else(PoisonError::into_inner);
        if let Some(existing) = shared.get(module.dir()).and_then(Weak::upgrade) {
            return existing;
        }
        shared.retain(|_, other| other.strong_count() > 0);
        let dir = module.dir().to_path_buf();
        let new = Arc::new(Self::new(module));
        shared.insert(dir, Arc::downgrade(&new));
        new
    }

    fn new(module: Module) -> Self {
        Self {
            module,
            slots: Default::default(),
            files: Mutex::default(),
            limit: BUSY_TIMEOUT,
        }
    }

    /// The connection to append events and move cursors on.
    ///
    /// # Errors
    /// Whatever kept it from being opened; the next call tries again. Or one that [`is_busy`]
    /// recognizes, when it did not come free within [`BUSY_TIMEOUT`].
    pub(crate) fn writer(&self) -> Result<Guard<'_>> {
        self.lock(Role::Writer, Some(self.limit))
    }

    /// The connection to read events by position on, and cursors. Waits for as long as it takes.
    ///
    /// # Errors
    /// Whatever kept it from being opened; the next call tries again.
    pub(crate) fn poller(&self) -> Result<Guard<'_>> {
        self.lock(Role::Poller, None)
    }

    /// The connection for a read that may walk a whole table. Waits for as long as it takes.
    ///
    /// # Errors
    /// Whatever kept it from being opened; the next call tries again.
    pub(crate) fn searcher(&self) -> Result<Guard<'_>> {
        self.lock(Role::Searcher, None)
    }

    /// The connection to store diagnostics on, for a caller that would rather go without than wait
    /// longer than `limit`. SQLite allows what the wait for the connection leaves of that to each
    /// statement anew, so a caller with more than one starts with `BEGIN IMMEDIATE`, after which
    /// none of them has to wait.
    ///
    /// # Errors
    /// Those of [`writer`](Self::writer).
    pub(crate) fn reporter(&self, limit: Duration) -> Result<Guard<'_>> {
        self.lock(Role::Reporter, Some(limit))
    }

    /// `role`'s connection, for this caller alone until the guard is dropped.
    fn lock(&self, role: Role, limit: Option<Duration>) -> Result<Guard<'_>> {
        let deadline = limit.map(|limit| Instant::now() + limit);
        let mut slot = wait_for(&self.slots[role as usize], deadline)?;
        let is_the_log = match slot.as_ref() {
            Some(open) => open.files.are_the_log(),
            None => self.open(role, &mut slot, deadline)?,
        };
        if !is_the_log {
            drop(slot);
            slot = self.start_over(role, deadline)?;
        }
        let conn = Guard(slot);
        conn.busy_timeout(time_left(deadline))?;
        Ok(conn)
    }

    /// Fills `slot` with `role`'s connection. `false`, and nothing opened, when others are open and
    /// what they have open is no longer the log.
    fn open(&self, role: Role, slot: &mut Option<Open>, deadline: Option<Instant>) -> Result<bool> {
        let mut files = wait_for(&self.files, deadline)?;
        if files.as_ref().is_some_and(|files| !files.are_the_log()) {
            return Ok(false);
        }
        *slot = Some(self.connect(role, &mut files, deadline)?);
        Ok(true)
    }

    /// `role`'s connection to a log that was deleted, with all of them closed before it is opened.
    /// They are left as they are when another call has been here first.
    fn start_over(
        &self,
        role: Role,
        deadline: Option<Instant>,
    ) -> Result<MutexGuard<'_, Option<Open>>> {
        let mut all = self
            .slots
            .iter()
            .map(|slot| wait_for(slot, deadline))
            .collect::<Result<Vec<_>>>()?;
        let mut files = wait_for(&self.files, deadline)?;
        let mut open = all.iter().filter_map(|slot| slot.as_ref());
        if !open.all(|open| open.files.are_the_log()) {
            for slot in &mut all {
                **slot = None;
            }
        }
        let mut slot = all.swap_remove(role as usize);
        if slot.is_none() {
            *slot = Some(self.connect(role, &mut files, deadline)?);
        }
        Ok(slot)
    }

    /// Opens the log for `role`, and records in `opened` what that has open.
    fn connect(
        &self,
        role: Role,
        opened: &mut Option<Files>,
        deadline: Option<Instant>,
    ) -> Result<Open> {
        self.module.ensure_dir()?;
        let path = self.module.raw_path(DB_FILE);
        let conn = Connection::open(&path)?;
        conn.busy_timeout(time_left(deadline))?;
        conn.execute_batch(PRAGMAS)?;
        // SQLite opens the other two files for the first read. The schema would be one, but on a
        // new log it takes the longest, and what is deleted meanwhile is noticed only afterwards.
        conn.execute_batch("SELECT count(*) FROM sqlite_schema")?;
        let files = Files::of(&conn, &path);
        if role == Role::Reporter {
            conn.execute_batch("pragma synchronous = NORMAL")?;
        }
        conn.execute_batch(SCHEMA)?;
        conn.execute_batch(diagnostics::SCHEMA)?;
        *opened = Some(files.clone());
        Ok(Open { conn, files })
    }
}

/// The files a connection has open: `log.db`, `log.db-wal` and `log.db-shm`.
#[derive(Debug, Clone)]
struct Files {
    paths: [PathBuf; 3],
    ids: [Option<FileId>; 3],
}

/// Device and inode, which tell a file from another one that has taken its path.
type FileId = (u64, u64);

impl Files {
    /// Those of `conn`, which was opened at `path` and has read the log since.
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
        let wal = conn.pragma_query_value(None, "journal_mode", |row| row.get::<_, String>(0));
        let one_is_gone = ids.contains(&None) && wal.is_ok_and(|mode| mode == "wal");
        if one_is_gone || has_moved(conn) {
            // Deleted since it was opened. What is there now is not what `conn` has.
            ids = [None; 3];
        }
        Self { paths, ids }
    }

    fn are_the_log(&self) -> bool {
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

/// A connection while a caller holds it. The module's header says what must not happen then.
pub(crate) struct Guard<'a>(MutexGuard<'a, Option<Open>>);

impl Deref for Guard<'_> {
    type Target = Connection;

    fn deref(&self) -> &Connection {
        let open = self.0.as_ref();
        &open
            .expect("`Shared::lock` opens it before it makes a guard")
            .conn
    }
}

/// Locks `mutex`, or gives up at `deadline`.
fn wait_for<T>(mutex: &Mutex<T>, deadline: Option<Instant>) -> Result<MutexGuard<'_, T>> {
    let Some(deadline) = deadline else {
        return Ok(mutex.lock().unwrap_or_else(PoisonError::into_inner));
    };
    loop {
        match mutex.try_lock() {
            Ok(guard) => return Ok(guard),
            Err(TryLockError::Poisoned(poisoned)) => return Ok(poisoned.into_inner()),
            // Polled because `std` has no way to wait for a mutex with a time limit. SQLite waits
            // for a locked file no differently.
            Err(TryLockError::WouldBlock) if Instant::now() < deadline => {
                std::thread::sleep(POLL_EVERY);
            }
            Err(TryLockError::WouldBlock) => return Err(in_use()),
        }
    }
}

/// What a statement may still wait for whoever has the log locked.
fn time_left(deadline: Option<Instant>) -> Duration {
    deadline.map_or(BUSY_TIMEOUT, |deadline| {
        deadline.saturating_duration_since(Instant::now())
    })
}

/// What a call fails with when others in this process kept its connection. It has the code of
/// SQLite's own `database is locked`: to the caller the two are one thing.
fn in_use() -> Error {
    Error::Sqlite(rusqlite::Error::SqliteFailure(
        ffi::Error::new(ffi::SQLITE_BUSY),
        Some("another call in this process is still using the log".into()),
    ))
}

/// Whether `error` means that others were using the log for as long as the caller would wait.
pub(crate) fn is_busy(error: &Error) -> bool {
    matches!(error, Error::Sqlite(e) if e.sqlite_error_code() == Some(ErrorCode::DatabaseBusy))
}

#[cfg(test)]
impl crate::Events {
    /// A handle on the same store with connections of its own, as one in another process has.
    pub(crate) fn in_another_process(&self) -> Self {
        Self {
            config: self.config.clone(),
            log: Arc::new(Shared::new(self.config.module(crate::MODULE))),
        }
    }
}

#[cfg(test)]
mod tests {
    use std::collections::BTreeSet;
    use std::path::PathBuf;
    use std::sync::Arc;
    use std::time::{Duration, Instant};

    use adi_config::Config;
    use tracing_subscriber::prelude::*;

    #[cfg(unix)]
    use super::Files;
    use super::{BUSY_TIMEOUT, Guard, Role, Shared};
    use crate::diagnostics::{Diagnostic, DiagnosticLayer, Level, Query};
    use crate::{DB_FILE, Events, MODULE};

    fn scratch(tag: &str) -> Events {
        let root = std::env::temp_dir().join(format!(
            "adi-events-connection-{tag}-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&root);
        Events::with_config(Config::with_root(root))
    }

    fn clean_up(bus: Events) {
        let root = bus.config().root().to_path_buf();
        drop(bus);
        let _ = std::fs::remove_dir_all(root);
    }

    fn wal(bus: &Events) -> PathBuf {
        bus.dir().join(format!("{DB_FILE}-wal"))
    }

    /// A handle on the same store whose calls that write give up after `limit`.
    fn with_limit(bus: &Events, limit: Duration) -> Events {
        Events {
            config: bus.config().clone(),
            log: Arc::new(Shared {
                limit,
                ..Shared::new(bus.config().module(MODULE))
            }),
        }
    }

    fn diagnostic(source: &str, message: String) -> Diagnostic {
        Diagnostic {
            level: Level::Error,
            source: source.into(),
            area: "test".into(),
            message,
            context: serde_json::Value::Null,
            event_key: None,
        }
    }

    /// Returns once a call has `role`'s connection, which it keeps while it waits for the log.
    fn until_taken(bus: &Events, role: Role) {
        while bus.log.slots[role as usize].try_lock().is_ok() {
            std::thread::yield_now();
        }
    }

    /// Not even where `log.db` is a link, to another disk say: SQLite has the other two files
    /// beside the one it leads to.
    #[cfg(unix)]
    #[test]
    fn polling_does_not_reopen_the_log() {
        use std::os::unix::fs::MetadataExt as _;

        for linked in [false, true] {
            let bus = scratch("polling");
            let mut log = bus.dir().join(DB_FILE);
            if linked {
                let elsewhere = bus.config().root().join("elsewhere.db");
                std::fs::create_dir_all(bus.dir()).expect("create the directory");
                std::os::unix::fs::symlink(&elsewhere, &log).expect("link");
                log = elsewhere;
            }
            // By somebody who closes it again: the log is to be kept open by the polls alone.
            bus.in_another_process()
                .emit("adi.test.created", "{}")
                .expect("emit");
            assert_eq!(bus.head().expect("head"), 1);
            let inode = || {
                let wal = std::fs::metadata(format!("{}-wal", log.display()));
                wal.expect("the log stays open after a call").ino()
            };
            let opened = inode();
            for _ in 0..1000 {
                let poll = Events::with_config(bus.config().clone());
                assert_eq!(poll.catch_up("sub", 10).expect("catch up").len(), 1);
            }
            assert_eq!(inode(), opened);
            clean_up(bus);
        }
    }

    #[cfg(unix)]
    #[test]
    fn an_open_log_works_where_no_file_can_be_created() {
        use std::os::unix::fs::PermissionsExt as _;

        let bus = scratch("no-new-files");
        bus.emit("adi.test.created", "{}").expect("emit");
        let dir = bus.dir();
        let chmod = |mode| {
            std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(mode)).expect("chmod");
        };
        chmod(0o500);
        let read = bus.catch_up("sub", 10);
        let acked = bus.ack("sub", 1);
        let reported = bus.report(&diagnostic("test", "disk full".into()));
        chmod(0o700);
        clean_up(bus);

        assert_eq!(read.expect("catch up").len(), 1);
        acked.expect("ack");
        reported.expect("report");
    }

    #[test]
    fn the_connections_close_with_the_last_handle_on_their_store() {
        let first = scratch("last-handle");
        let second = Events::with_config(first.config().clone());
        first.emit("adi.test.created", "{}").expect("emit");
        assert_eq!(second.head().expect("head"), 1);
        second
            .report(&diagnostic("test", "gone wrong".into()))
            .expect("report");
        let (wal, root) = (wal(&first), first.config().root().to_path_buf());

        drop(first);
        assert!(wal.exists(), "another handle still has the log open");
        drop(second);
        assert!(!wal.exists(), "SQLite removes it when the log is closed");
        let _ = std::fs::remove_dir_all(root);
    }

    /// Whichever call is the first to find out, and whether or not it had the log open itself, no
    /// connection to what was deleted may be left beside a new one. Nor is it enough to look at
    /// `log.db`: a call in the middle of an `rm log.db*` creates a log that loses its other files.
    #[cfg(unix)]
    #[test]
    fn a_log_deleted_while_open_is_opened_again() {
        type Call = fn(&Events);
        let calls: [Call; 3] = [
            |bus| bus.emit("adi.test.created", "{}").expect("emit"),
            |bus| {
                bus.head().expect("head");
            },
            |bus| {
                let gone_wrong = diagnostic("test", "gone wrong".into());
                bus.report(&gone_wrong).expect("report");
            },
        ];
        let deletions: [&[&str]; 5] = [
            &["", "-wal", "-shm"],
            &[""],
            &["-wal", "-shm"],
            &["-wal"],
            &["-shm"],
        ];
        for deleted in deletions {
            for (which, finds_out) in calls.iter().enumerate() {
                for open in [&calls[..], &calls[..1], &calls[1..2]] {
                    let bus = scratch("deleted");
                    for call in open {
                        call(&bus);
                    }
                    let mut events = bus.head().expect("head");
                    for file in deleted {
                        let path = bus.dir().join(format!("{DB_FILE}{file}"));
                        std::fs::remove_file(path).expect("delete");
                    }
                    if deleted.contains(&"") {
                        events = 0;
                    }

                    finds_out(&bus);
                    for slot in &bus.log.slots {
                        let slot = slot.lock().expect("no call panicked");
                        assert!(slot.as_ref().is_none_or(|open| open.files.are_the_log()));
                    }
                    events += u64::from(which == 0);
                    bus.emit("adi.test.after", "{}").expect("emit after");
                    let log = bus.in_another_process().after(0, 10).expect("read it");
                    assert_eq!(log.len() as u64, events + 1, "{deleted:?}");
                    assert_eq!(log.last().expect("some").record.name, "adi.test.after");
                    clean_up(bus);
                }
            }
        }
    }

    /// The same `rm`, quicker than the call that creates the log can look at what it has opened.
    #[cfg(unix)]
    #[test]
    fn a_file_deleted_before_it_was_looked_at_is_noticed_all_the_same() {
        for deleted in ["", "-wal", "-shm"] {
            let bus = scratch("missed");
            let conn = bus.log.writer().expect("open");
            let path = bus.dir().join(DB_FILE);
            assert!(Files::of(&conn, &path).are_the_log());
            std::fs::remove_file(format!("{}{deleted}", path.display())).expect("delete");
            assert!(!Files::of(&conn, &path).are_the_log(), "log.db{deleted}");
            drop(conn);
            clean_up(bus);
        }
    }

    /// SQLite can refuse one of several connections that create a log at the same moment.
    #[test]
    fn calls_of_every_kind_can_create_the_log_together() {
        for _ in 0..50 {
            let bus = scratch("together");
            let gone_wrong = diagnostic("test", "gone wrong".into());
            let start = std::sync::Barrier::new(3);
            std::thread::scope(|scope| {
                scope.spawn(|| {
                    start.wait();
                    bus.emit("adi.test.created", "{}").expect("emit");
                });
                scope.spawn(|| {
                    start.wait();
                    bus.report(&gone_wrong).expect("report");
                });
                start.wait();
                bus.head().expect("head");
            });
            clean_up(bus);
        }
    }

    #[test]
    fn threads_sharing_the_connections_lose_nothing() {
        const THREADS: usize = 8;
        const EACH: usize = 25;
        let bus = scratch("threads");
        let mut layer = DiagnosticLayer::new(bus.clone(), "layer");
        // Not a test of what the layer drops, which on a busy machine it may have to.
        layer.wait = Duration::from_secs(60);
        let logging = tracing::Dispatch::new(tracing_subscriber::registry().with(layer));
        std::thread::scope(|scope| {
            for thread in 0..THREADS {
                let (bus, logging) = (&bus, &logging);
                scope.spawn(move || {
                    let _logging = tracing::dispatcher::set_default(logging);
                    for n in 0..EACH {
                        let id = format!("{thread}-{n}");
                        bus.emit("adi.test.created", id.clone()).expect("emit");
                        tracing::warn!("{id}");
                        bus.report(&diagnostic("direct", id)).expect("report");
                    }
                });
            }
        });

        let sent: BTreeSet<String> = (0..THREADS)
            .flat_map(|thread| (0..EACH).map(move |n| format!("{thread}-{n}")))
            .collect();
        let events = bus.catch_up("sub", 1000).expect("catch up");
        assert_eq!(events.len(), sent.len());
        let payloads: BTreeSet<String> = events.into_iter().map(|e| e.record.payload).collect();
        assert_eq!(payloads, sent);
        for source in ["layer", "direct"] {
            let rows = bus
                .diagnostics(&Query {
                    source: Some(source.into()),
                    limit: Some(500),
                    ..Query::default()
                })
                .expect("diagnostics");
            assert_eq!(rows.len(), sent.len(), "{source}");
            let messages: BTreeSet<String> =
                rows.into_iter().map(|r| r.diagnostic.message).collect();
            assert_eq!(messages, sent, "{source}");
        }
        drop(logging);
        clean_up(bus);
    }

    /// With one connection for everything, all that polls the log stood still for as long as one
    /// `emit` was waiting to write to it.
    #[test]
    fn a_read_does_not_wait_for_calls_that_wait_for_the_log() {
        let bus = scratch("reads");
        let elsewhere = bus.in_another_process();
        elsewhere.emit("adi.test.created", "{}").expect("emit");
        let writer = elsewhere.log.writer().expect("open");
        writer
            .execute_batch("BEGIN IMMEDIATE")
            .expect("lock the log");

        let gone_wrong = diagnostic("test", "gone wrong".into());
        let read_in = std::thread::scope(|scope| {
            scope.spawn(|| bus.emit("adi.test.created", "{}").expect("emit in the end"));
            scope.spawn(|| bus.report(&gone_wrong).expect("report in the end"));
            until_taken(&bus, Role::Writer);
            until_taken(&bus, Role::Reporter);

            // The first reads of this process, so that opening a connection has to wait no more
            // than using it.
            let asked = Instant::now();
            assert_eq!(bus.head().expect("head"), 1);
            assert_eq!(bus.after(0, 10).expect("after").len(), 1);
            assert_eq!(bus.catch_up("sub", 10).expect("catch up").len(), 1);
            assert_eq!(bus.lag("sub").expect("lag").behind, 1);
            assert_eq!(bus.cursor("sub").expect("cursor"), 0);
            let matching = bus.recent_matching("adi", "", 10).expect("search");
            assert_eq!(matching.len(), 1);
            let diagnostics = bus.diagnostics(&Query::default()).expect("diagnostics");
            assert!(diagnostics.is_empty());
            let read_in = asked.elapsed();

            writer.execute_batch("COMMIT").expect("unlock the log");
            read_in
        });
        drop(writer);
        clean_up(bus);

        assert!(read_in < Duration::from_secs(1), "took {read_in:?}");
    }

    /// A search through 100,000 diagnostics takes the better part of a second.
    #[test]
    fn a_poll_does_not_wait_for_a_search() {
        let bus = scratch("search");
        let search = bus.log.searcher().expect("open");
        let polled = std::thread::scope(|scope| {
            let poll = scope.spawn(|| bus.head().expect("head"));
            let asked = Instant::now();
            while !poll.is_finished() && asked.elapsed() < Duration::from_secs(1) {
                std::thread::yield_now();
            }
            let polled = poll.is_finished();
            drop(search);
            polled
        });
        clean_up(bus);

        assert!(polled);
    }

    /// Consumers take a position they could not read for 0, and would get every old event again.
    #[test]
    fn a_poll_waits_for_its_turn_for_as_long_as_it_takes() {
        let bus = with_limit(&scratch("turns"), Duration::ZERO);
        bus.emit("adi.test.created", "{}").expect("emit");
        let ahead = bus.log.poller().expect("open");
        let head = std::thread::scope(|scope| {
            let poll = scope.spawn(|| bus.head());
            std::thread::sleep(Duration::from_millis(50));
            drop(ahead);
            poll.join().expect("join")
        });
        clean_up(bus);

        assert_eq!(head.expect("a poll has no limit"), 1);
    }

    /// Each used to start on its own 5 seconds only when the one before it had given up.
    #[test]
    fn calls_that_wait_for_the_log_together_give_up_together() {
        const CALLS: u32 = 4;
        const LIMIT: Duration = Duration::from_secs(1);
        let bus = scratch("give-up");
        let elsewhere = bus.in_another_process();
        let writer = elsewhere.log.writer().expect("open");
        writer
            .execute_batch("BEGIN IMMEDIATE")
            .expect("lock the log");
        let impatient = with_limit(&bus, LIMIT);
        let asked = Instant::now();
        std::thread::scope(|scope| {
            for _ in 0..CALLS {
                scope.spawn(|| impatient.emit("adi.test.created", "{}").unwrap_err());
            }
        });
        let gave_up_in = asked.elapsed();
        drop((writer, impatient));
        clean_up(bus);

        assert!(gave_up_in < LIMIT * CALLS / 2, "took {gave_up_in:?}");
    }

    /// `FULL` is 2 and `NORMAL` is 1. What the difference is worth shows only when the power goes.
    #[test]
    fn events_are_synced_to_the_disk_and_diagnostics_are_not() {
        let bus = scratch("synchronous");
        let level = |conn: crate::Result<Guard<'_>>| -> u8 {
            conn.expect("open")
                .query_row("pragma synchronous", [], |row| row.get(0))
                .expect("read the level")
        };
        assert_eq!(level(bus.log.writer()), 2);
        assert_eq!(level(bus.log.reporter(BUSY_TIMEOUT)), 1);
        clean_up(bus);
    }

    /// The wait that a shorter busy timeout would leave in place: a call on another thread has the
    /// connection, and keeps it while it waits out its own 5 seconds for the log.
    #[test]
    fn a_warning_does_not_queue_behind_a_call_that_waits_for_the_log() {
        let bus = scratch("queue");
        let elsewhere = bus.in_another_process();
        let writer = elsewhere.log.writer().expect("open");
        writer
            .execute_batch("BEGIN IMMEDIATE")
            .expect("lock the log");
        let logging =
            tracing_subscriber::registry().with(DiagnosticLayer::new(bus.clone(), "layer"));

        let gone_wrong = diagnostic("test", "gone wrong".into());
        let (parked, reported) = std::thread::scope(|scope| {
            let report = scope.spawn(|| bus.report(&gone_wrong));
            until_taken(&bus, Role::Reporter);
            let logged = Instant::now();
            tracing::subscriber::with_default(logging, || tracing::warn!("meanwhile"));
            let parked = logged.elapsed();
            writer.execute_batch("COMMIT").expect("unlock the log");
            (parked, report.join().expect("join"))
        });
        drop(writer);
        clean_up(bus);

        assert!(parked < Duration::from_secs(1), "parked for {parked:?}");
        reported.expect("only the layer has less than 5 seconds");
    }

    #[test]
    fn a_time_limit_is_not_left_behind_for_the_next_caller() {
        let bus = scratch("time-limit");
        let limit = Duration::from_millis(250);
        let busy_timeout = |conn: crate::Result<Guard<'_>>| -> Duration {
            let millis = conn
                .expect("open")
                .query_row("pragma busy_timeout", [], |row| row.get(0))
                .expect("read the busy timeout");
            Duration::from_millis(millis)
        };
        let opened_with = busy_timeout(bus.log.reporter(limit));
        assert!(opened_with <= limit, "{opened_with:?}");
        let after_it = busy_timeout(bus.log.reporter(BUSY_TIMEOUT));
        assert!(after_it > limit, "{after_it:?}");
        let used_with = busy_timeout(bus.log.reporter(limit));
        assert!(used_with <= limit, "{used_with:?}");
        clean_up(bus);
    }

    #[test]
    fn the_wal_file_shrinks_back_after_a_backlog() {
        let bus = scratch("wal-limit");
        let wal_len = || {
            std::fs::metadata(wal(&bus))
                .expect("stat the WAL file")
                .len()
        };
        let conn = bus.log.writer().expect("open");
        // SQLite reports "no limit" as -1, which does not read as a `u64`.
        let limit: u64 = conn
            .query_row("pragma journal_size_limit", [], |row| row.get(0))
            .expect("a limit on the size of the WAL file");
        conn.execute_batch("CREATE TABLE backlog (body BLOB NOT NULL)")
            .expect("create a table to fill");
        conn.execute(
            "INSERT INTO backlog (body) VALUES (zeroblob(?1))",
            [limit + 1024 * 1024],
        )
        .expect("write more than the limit");
        drop(conn);
        let grown = wal_len();

        // The checkpoint after that write left the file's length alone. It is the first write to
        // start the log over that truncates it.
        bus.emit("adi.test.created", "{}").expect("emit");
        let settled = wal_len();

        // Ahead of the assertions, so that a failing run leaves no files this size behind.
        clean_up(bus);
        assert!(grown > limit, "the backlog never outgrew {limit}: {grown}");
        assert!(settled <= limit, "limited to {limit}, still {settled}");
    }
}
