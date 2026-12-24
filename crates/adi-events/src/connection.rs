//! The one connection a process keeps to a store's `log.db`.
//!
//! Every [`Events`](crate::Events) on a store shares it. The first call that needs it opens it,
//! and it closes with the last of those handles. A service holds one for life, in its
//! [`DiagnosticLayer`](crate::diagnostics::DiagnosticLayer), so its connection stays open; a
//! command, or a test process that goes through hundreds of stores, leaves none behind.
//!
//! # Why it is kept
//!
//! The log is polled, by some of its readers every second. While nobody else has it open, opening
//! it creates `log.db-wal` and `log.db-shm` and closing it deletes them again. With a connection
//! per call, a poll that finds nothing would still need free descriptors and room on the disk, and
//! a full disk stops every subscriber with `unable to open database file`. A connection that is
//! already open goes on reading.
//!
//! It is one per process, and not one per thread as `tasks.db` and `sessions.db` have, because
//! diagnostics are written by whichever thread logs. One each would cost two descriptors for every
//! such thread, and launchd starts a service with 256 in all.
//!
//! # What holding it forbids
//!
//! **Nothing may log through `tracing` while it holds the connection.** A warning runs
//! `DiagnosticLayer` on the thread that logged it, and the layer would wait there for a connection
//! its own caller has, then give up and drop the record.
//! [`complain`](crate::diagnostics::complain) is the way to say something. Nor may a method that
//! holds the connection call one that takes it: it would wait in [`Shared::lock`] for good, and so
//! would every call after it.
//!
//! Callers queue for it, readers included. One that is waiting out its busy timeout on another
//! process's write lock keeps every other thread's call waiting too. The layer alone leaves that
//! queue after a moment, with [`Shared::lock_within`], because the thread it would keep there is
//! whichever one had something to log.

use std::collections::BTreeMap;
use std::ops::Deref;
use std::path::PathBuf;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError, TryLockError, Weak};
use std::time::{Duration, Instant};

use adi_config::Module;
use rusqlite::{Connection, ErrorCode, ffi};

use crate::{DB_FILE, Error, PRAGMAS, Result, SCHEMA, diagnostics};

/// How long a statement waits for whoever has the log locked, unless its caller came through
/// [`Shared::lock_within`].
const BUSY_TIMEOUT: Duration = Duration::from_secs(5);

/// How often [`Shared::lock_within`] looks whether the connection has come free. Most calls are
/// done with it sooner than this.
const POLL_EVERY: Duration = Duration::from_millis(1);

/// A store's connection, and where to open it.
#[derive(Debug)]
pub(crate) struct Shared {
    module: Module,
    /// `None` until a call needs it, and again after an open that failed.
    conn: Mutex<Option<Connection>>,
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
            conn: Mutex::new(None),
        }
    }

    /// The connection, for this caller alone until the guard is dropped. It is opened here when
    /// nothing has opened it yet, and again when the file it has open is no longer the log.
    ///
    /// # Errors
    /// Whatever kept it from being opened. The next call tries again.
    pub(crate) fn lock(&self) -> Result<Guard<'_>> {
        let conn = self.conn.lock().unwrap_or_else(PoisonError::into_inner);
        self.ready(conn, BUSY_TIMEOUT)
    }

    /// [`lock`](Self::lock) for a caller that would rather go without than wait longer than
    /// `limit`: for the calls ahead of it in this process, and then for whoever has the log locked.
    /// SQLite allows what is left for the second wait to each statement anew, so a caller with more
    /// than one starts with `BEGIN IMMEDIATE`, after which none of them has to wait.
    ///
    /// # Errors
    /// Those of [`lock`](Self::lock), and one that [`is_busy`] recognizes when the connection did
    /// not come free in time.
    pub(crate) fn lock_within(&self, limit: Duration) -> Result<Guard<'_>> {
        let deadline = Instant::now() + limit;
        let conn = loop {
            match self.conn.try_lock() {
                Ok(conn) => break conn,
                Err(TryLockError::Poisoned(poisoned)) => break poisoned.into_inner(),
                // Polled because `std` has no way to wait for a mutex with a time limit. SQLite
                // waits for a locked file no differently.
                Err(TryLockError::WouldBlock) if Instant::now() < deadline => {
                    std::thread::sleep(POLL_EVERY);
                }
                Err(TryLockError::WouldBlock) => return Err(in_use()),
            }
        };
        self.ready(conn, deadline.saturating_duration_since(Instant::now()))
    }

    /// Makes what `conn` guards an open connection to the log, whose statements wait no longer
    /// than `busy_timeout`. That is set for each caller, since the one before may have had less.
    fn ready<'a>(
        &self,
        mut conn: MutexGuard<'a, Option<Connection>>,
        busy_timeout: Duration,
    ) -> Result<Guard<'a>> {
        if conn.as_ref().is_some_and(has_moved) {
            // Closed before the next one is opened, not replaced by it. When only `log.db` went,
            // both have the same `-shm` open, and closing a file releases every POSIX lock the
            // process has on it: this one would take the locks of the next one with it.
            *conn = None;
        }
        if let Some(open) = conn.as_ref() {
            open.busy_timeout(busy_timeout)?;
        } else {
            *conn = Some(self.open(busy_timeout)?);
        }
        Ok(Guard(conn))
    }

    fn open(&self, busy_timeout: Duration) -> Result<Connection> {
        self.module.ensure_dir()?;
        let conn = Connection::open(self.module.raw_path(DB_FILE))?;
        conn.busy_timeout(busy_timeout)?;
        conn.execute_batch(PRAGMAS)?;
        conn.execute_batch(SCHEMA)?;
        conn.execute_batch(diagnostics::SCHEMA)?;
        Ok(conn)
    }
}

/// The connection while a caller holds it. The module's header says what must not happen then.
pub(crate) struct Guard<'a>(MutexGuard<'a, Option<Connection>>);

impl Deref for Guard<'_> {
    type Target = Connection;

    fn deref(&self) -> &Connection {
        self.0
            .as_ref()
            .expect("`Shared::ready` opens it before it returns a guard")
    }
}

/// What [`Shared::lock_within`] fails with when a call in this process kept the connection. It has
/// the code of SQLite's own `database is locked`: to the caller the two are one thing.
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

/// Whether the log at `conn`'s path is no longer the file `conn` has open: it was deleted, renamed,
/// or replaced by another. SQLite does not look before a write in WAL mode. It goes on committing
/// to a file nobody else will ever open, and reports success.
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

/// Never: SQLite opens its files on Windows without `FILE_SHARE_DELETE`, so nobody can delete or
/// rename one while it is open.
#[cfg(not(unix))]
fn has_moved(_: &Connection) -> bool {
    false
}

#[cfg(test)]
impl crate::Events {
    /// A handle on the same store with a connection of its own, as one in another process has.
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
    use std::time::{Duration, Instant};

    use adi_config::Config;
    use tracing_subscriber::prelude::*;

    use crate::diagnostics::{Diagnostic, DiagnosticLayer, Level, Query};
    use crate::{DB_FILE, Events};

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

    #[cfg(unix)]
    fn wal_inode(bus: &Events) -> Option<u64> {
        use std::os::unix::fs::MetadataExt as _;
        std::fs::metadata(wal(bus)).ok().map(|meta| meta.ino())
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

    #[cfg(unix)]
    #[test]
    fn polling_does_not_reopen_the_log() {
        let bus = scratch("polling");
        bus.emit("adi.test.created", "{}").expect("emit");
        let opened = wal_inode(&bus).expect("the log stays open after the call that opened it");
        for _ in 0..1000 {
            let poll = Events::with_config(bus.config().clone());
            assert_eq!(poll.catch_up("sub", 10).expect("catch up").len(), 1);
        }
        assert_eq!(wal_inode(&bus), Some(opened));
        clean_up(bus);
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
    fn the_connection_closes_with_the_last_handle_on_its_store() {
        let first = scratch("last-handle");
        let second = Events::with_config(first.config().clone());
        first.emit("adi.test.created", "{}").expect("emit");
        let (wal, root) = (wal(&first), first.config().root().to_path_buf());

        drop(first);
        assert!(wal.exists(), "another handle still has the log open");
        drop(second);
        assert!(!wal.exists(), "SQLite removes it when the log is closed");
        let _ = std::fs::remove_dir_all(root);
    }

    #[cfg(unix)]
    #[test]
    fn a_log_deleted_while_open_is_created_again() {
        for only_the_database in [false, true] {
            let bus = scratch("deleted");
            bus.emit("adi.test.before", "{}").expect("emit");
            if only_the_database {
                std::fs::remove_file(bus.dir().join(DB_FILE)).expect("delete the database");
            } else {
                std::fs::remove_dir_all(bus.dir()).expect("delete the directory");
            }

            bus.emit("adi.test.after", "{}").expect("emit after");
            let log = bus.in_another_process().after(0, 10).expect("read it");
            let names: Vec<_> = log.iter().map(|e| e.record.name.as_str()).collect();
            assert_eq!(names, ["adi.test.after"]);
            clean_up(bus);
        }
    }

    #[test]
    fn threads_sharing_the_connection_lose_nothing() {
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

    /// The wait that a shorter busy timeout would leave in place: a call on another thread has the
    /// connection, and keeps it while it waits out its own 5 seconds for the log.
    #[test]
    fn a_warning_does_not_queue_behind_a_call_that_waits_for_the_log() {
        let bus = scratch("queue");
        let elsewhere = bus.in_another_process();
        let writer = elsewhere.lock().expect("open");
        writer
            .execute_batch("BEGIN IMMEDIATE")
            .expect("lock the log");
        let logging =
            tracing_subscriber::registry().with(DiagnosticLayer::new(bus.clone(), "layer"));

        let (parked, emitted) = std::thread::scope(|scope| {
            let emit = scope.spawn(|| bus.emit("adi.test.created", "{}"));
            while bus.log.conn.try_lock().is_ok() {
                std::thread::yield_now();
            }
            let logged = Instant::now();
            tracing::subscriber::with_default(logging, || tracing::warn!("meanwhile"));
            let parked = logged.elapsed();
            writer.execute_batch("COMMIT").expect("unlock the log");
            (parked, emit.join().expect("join"))
        });
        drop(writer);
        clean_up(bus);

        assert!(parked < Duration::from_secs(1), "parked for {parked:?}");
        emitted.expect("only the layer has less than 5 seconds");
    }

    #[test]
    fn a_time_limit_is_not_left_behind_for_the_next_caller() {
        let bus = scratch("time-limit");
        let limit = Duration::from_millis(250);
        let busy_timeout = |conn: crate::Result<super::Guard<'_>>| -> Duration {
            let millis = conn
                .expect("open")
                .query_row("pragma busy_timeout", [], |row| row.get(0))
                .expect("read the busy timeout");
            Duration::from_millis(millis)
        };
        let opened_with = busy_timeout(bus.log.lock_within(limit));
        assert!(opened_with <= limit, "{opened_with:?}");
        assert_eq!(busy_timeout(bus.lock()), super::BUSY_TIMEOUT);
        let used_with = busy_timeout(bus.log.lock_within(limit));
        assert!(used_with <= limit, "{used_with:?}");
        assert_eq!(busy_timeout(bus.lock()), super::BUSY_TIMEOUT);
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
        let conn = bus.lock().expect("open");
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
