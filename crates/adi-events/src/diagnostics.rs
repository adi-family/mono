//! Local, durable diagnostics shared by processes. Separate from the event bus: reading an error
//! never acknowledges a workflow event. Records expire after 30 days, and only the newest 100,000
//! are kept. That limit is applied once in every 256 ids rather than on each write, so up to 255
//! records more than that can be in the table.
use std::collections::HashMap;
use std::fmt::Display;
use std::hash::{DefaultHasher, Hash as _, Hasher as _};
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError, SyncSender};
use std::sync::{Arc, Mutex, PoisonError};
use std::thread::JoinHandle;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use rusqlite::{Connection, Transaction, TransactionBehavior, params};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tracing_subscriber::{Layer, layer::Context};

use crate::connection::is_busy;
use crate::supervise::panic_message;
use crate::{Events, Result};

pub(crate) const SCHEMA: &str = "CREATE TABLE IF NOT EXISTS diagnostics (
 id INTEGER PRIMARY KEY AUTOINCREMENT, recorded_at INTEGER NOT NULL,
 level TEXT NOT NULL, source TEXT NOT NULL, area TEXT NOT NULL, message TEXT NOT NULL,
 context TEXT NOT NULL, event_key TEXT UNIQUE);
 CREATE INDEX IF NOT EXISTS diagnostics_source ON diagnostics(source, id);
 CREATE INDEX IF NOT EXISTS diagnostics_time ON diagnostics(recorded_at);";

/// How many ids apart the count limit is applied, and so one more than how far the table can run
/// over it. The limit's cutoff is found by walking every row the table keeps, under the write lock
/// of a database every process shares: applied on each write, that walk is about 4 ms of the 5 it
/// takes to store a diagnostic once the table is full.
const TRIM_EVERY: i64 = 256;

#[derive(Debug, Clone, Copy, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Level {
    Info,
    Warning,
    #[default]
    Error,
}

impl Level {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Info => "info",
            Self::Warning => "warning",
            Self::Error => "error",
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Diagnostic {
    #[serde(default)]
    pub level: Level,
    /// Process or producer name, e.g. adi-app, browser, backup-job.
    pub source: String,
    pub area: String,
    pub message: String,
    #[serde(default)]
    pub context: Value,
    /// Stable identity for replayed events. A repeated write is a no-op, including across processes.
    #[serde(default)]
    pub event_key: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Record {
    pub id: u64,
    pub recorded_at: u64,
    #[serde(flatten)]
    pub diagnostic: Diagnostic,
}

#[derive(Debug, Default, Deserialize)]
pub struct Query {
    pub before: Option<u64>,
    pub limit: Option<usize>,
    pub source: Option<String>,
    pub level: Option<Level>,
    pub search: Option<String>,
}

impl Events {
    /// Append a diagnostic. The same event key can safely be submitted more than once.
    pub fn report(&self, diagnostic: &Diagnostic) -> Result<()> {
        Self::check(diagnostic)?;
        let conn = self.log.reporter()?;
        Self::insert(&conn, diagnostic, unix_millis())
    }

    fn check(diagnostic: &Diagnostic) -> Result<()> {
        if diagnostic.source.trim().is_empty()
            || diagnostic.area.trim().is_empty()
            || diagnostic.message.trim().is_empty()
        {
            return Err(crate::Error::InvalidDiagnostic(
                "source, area and message must not be empty".into(),
            ));
        }
        if serde_json::to_vec(diagnostic)
            .map_err(crate::Error::Encode)?
            .len()
            > 64 * 1024
        {
            return Err(crate::Error::InvalidDiagnostic(
                "records must be at most 64 KiB".into(),
            ));
        }
        Ok(())
    }

    fn insert(conn: &Connection, diagnostic: &Diagnostic, recorded_at: u64) -> Result<()> {
        let context = serde_json::to_string(&diagnostic.context).map_err(crate::Error::Encode)?;
        let stored = conn.execute("INSERT OR IGNORE INTO diagnostics
            (recorded_at, level, source, area, message, context, event_key) VALUES (?1,?2,?3,?4,?5,?6,?7)",
            params![recorded_at, diagnostic.level.as_str(), diagnostic.source, diagnostic.area,
                diagnostic.message, context, diagnostic.event_key])?;
        // Nothing else prunes this table, so retention runs on writes: a store that only
        // standalone producers write to stays bounded as well.
        conn.execute(
            "DELETE FROM diagnostics WHERE recorded_at < ?1",
            [recorded_at.saturating_sub(30 * 24 * 60 * 60 * 1000)],
        )?;
        if stored == 1 && opens_block(conn, conn.last_insert_rowid())? {
            // The cutoff counts rows. The newest id less 100,000 would need no walk, but an
            // ignored replay still uses up an id, so ids run ahead of the row count: a key
            // replayed 100,000 times would have the next write drop every record there is.
            conn.execute(
                "DELETE FROM diagnostics WHERE id <=
                (SELECT id FROM diagnostics ORDER BY id DESC LIMIT 1 OFFSET 100000)",
                [],
            )?;
        }
        Ok(())
    }

    /// Newest first, with a stable id cursor. Search is literal, never SQL or a wildcard expression.
    pub fn diagnostics(&self, query: &Query) -> Result<Vec<Record>> {
        let conn = self.log.searcher()?;
        let mut stmt = conn.prepare("SELECT id,recorded_at,level,source,area,message,context,event_key
            FROM diagnostics WHERE (?1 IS NULL OR id < ?1)
            AND (?2 IS NULL OR source = ?2) AND (?3 IS NULL OR level = ?3)
            AND (?4 IS NULL OR instr(lower(source || ' ' || message || ' ' || area || ' ' || context), lower(?4)) > 0)
            ORDER BY id DESC LIMIT ?5")?;
        let rows = stmt.query_map(
            params![
                query.before,
                query.source,
                query.level.map(Level::as_str),
                query.search,
                query.limit.unwrap_or(100).clamp(1, 500)
            ],
            |row| {
                let level: String = row.get(2)?;
                let context: String = row.get(6)?;
                Ok(Record {
                    id: row.get(0)?,
                    recorded_at: row.get(1)?,
                    diagnostic: Diagnostic {
                        level: match level.as_str() {
                            "info" => Level::Info,
                            "warning" => Level::Warning,
                            _ => Level::Error,
                        },
                        source: row.get(3)?,
                        area: row.get(4)?,
                        message: row.get(5)?,
                        context: serde_json::from_str(&context).unwrap_or(Value::Null),
                        event_key: row.get(7)?,
                    },
                })
            },
        )?;
        rows.collect::<std::result::Result<Vec<_>, _>>()
            .map_err(Into::into)
    }
}

fn unix_millis() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis()
        .min(i64::MAX as u128) as u64
}

/// Whether the record just stored under `id` is the first in its block of [`TRIM_EVERY`] ids,
/// which makes its write the one that applies the count limit. `id % TRIM_EVERY == 0` would be
/// the same test if every id became a record, but a replayed `event_key` is ignored only after it
/// has used up an id: the id a block starts on may belong to no record, and the limit would then
/// pass that block by.
fn opens_block(conn: &Connection, id: i64) -> Result<bool> {
    let earlier_in_block = conn
        .prepare("SELECT 1 FROM diagnostics WHERE id >= ?1 AND id < ?2")?
        .exists([id - id % TRIM_EVERY, id])?;
    Ok(!earlier_in_block)
}

/// Say something on stderr without ever panicking over it.
///
/// `eprintln!` panics when stderr cannot be written, and a service's stderr is its log file — so
/// on a full disk the line reporting a failed write was itself a failed write, and it took the
/// calling thread with it. That is how one `eprintln!` in [`DiagnosticLayer`] ended the await
/// worker, the workflow worker, the event dispatcher and the usage reporter in the same second on
/// 2026-11-24: each logged a warning about the disk, each warning panicked, and the panic message
/// had nowhere to go either. Anything a long-lived process says about a failure goes through this.
pub fn complain(line: &str) {
    use std::io::Write as _;
    let _ = writeln!(std::io::stderr().lock(), "{line}");
}

/// How many records of one message [`DiagnosticLayer`] stores per [`REPEAT_WINDOW`]. A warning on
/// a hot path otherwise costs one SQLite write per occurrence and takes the table for itself: a
/// vendored `socket closed`, 311,940 times in under six hours on 2026-12-20, left 96% of the
/// 100,000 rows saying that and no record older than its own first.
const REPEAT_BURST: u32 = 5;
const REPEAT_WINDOW: Duration = Duration::from_secs(60);
/// Messages the limiter remembers at once, which is what bounds it when every message is new.
const REPEATS_TRACKED: usize = 1024;

/// One message's stored and dropped occurrences over a [`REPEAT_WINDOW`].
#[derive(Debug)]
struct Window {
    started: Instant,
    stored: u32,
    /// Occurrences dropped since the last one that was stored. Outlives the window, so the count
    /// reaches the store whenever the message next does.
    suppressed: u64,
}

impl Window {
    fn is_open(&self, now: Instant) -> bool {
        now.saturating_duration_since(self.started) < REPEAT_WINDOW
    }
}

/// Decides which occurrences of a message are stored. Keyed by [`repeat_key`] rather than by the
/// message, so a message of 16,000 characters costs it no more to remember than a short one.
#[derive(Debug, Default)]
struct RepeatLimiter {
    windows: HashMap<u64, Window>,
}

impl RepeatLimiter {
    /// `Some(n)` when this occurrence is to be stored, `n` being how many before it were dropped
    /// and are not yet accounted for in the store; `None` when it is dropped and counted.
    fn admit(&mut self, key: u64, now: Instant) -> Option<u64> {
        let Some(window) = self.windows.get_mut(&key) else {
            if self.windows.len() >= REPEATS_TRACKED {
                self.forget(now);
            }
            self.windows.insert(
                key,
                Window {
                    started: now,
                    stored: 1,
                    suppressed: 0,
                },
            );
            return Some(0);
        };
        if !window.is_open(now) {
            let suppressed = window.suppressed;
            *window = Window {
                started: now,
                stored: 1,
                suppressed: 0,
            };
            return Some(suppressed);
        }
        if window.stored < REPEAT_BURST {
            window.stored += 1;
            return Some(0);
        }
        window.suppressed = window.suppressed.saturating_add(1);
        None
    }

    /// Make room for one more message. Windows that closed with nothing dropped go first, all of
    /// them, since forgetting one changes nothing. If that frees no room the oldest window goes,
    /// except that a message being dropped right now goes last: forgetting it would hand a live
    /// flood a fresh burst and lose its count.
    fn forget(&mut self, now: Instant) {
        self.windows
            .retain(|_, window| window.suppressed > 0 || window.is_open(now));
        if self.windows.len() < REPEATS_TRACKED {
            return;
        }
        let oldest = self
            .windows
            .iter()
            .min_by_key(|(_, window)| {
                (window.suppressed > 0 && window.is_open(now), window.started)
            })
            .map(|(key, _)| *key);
        if let Some(key) = oldest {
            self.windows.remove(&key);
        }
    }
}

/// What makes an event a repeat: the same callsite saying the same message. Fields are left out
/// because a retry loop that logs `attempts = 3` and then `attempts = 4` is the flood this is for.
/// The message is kept in because one callsite can speak for many: every record bridged from the
/// `log` crate arrives through a single callsite per level.
fn repeat_key(metadata: &tracing::Metadata<'_>, message: &str) -> u64 {
    let mut hasher = DefaultHasher::new();
    metadata.callsite().hash(&mut hasher);
    message.hash(&mut hasher);
    hasher.finish()
}

/// How long storing a record may hold up the thread that logged it, usually one of the dozen
/// workers an async runtime has. It holds it up at all because the record can be the last thing the
/// process says, and one that is still in the queue when the process ends is lost. As a rule it is
/// stored in a tenth of a millisecond, so what this gives up on is a stall.
fn longest_wait(level: Level) -> Duration {
    Duration::from_millis(match level {
        Level::Error => 250,
        Level::Warning | Level::Info => 25,
    })
}

/// How many records may wait to be stored before the next one is dropped. While storing keeps up
/// there is one at most for each thread that logs, so this is for the seconds in which others have
/// the log locked. Repeats aside, a service had eight records in the busiest second of four days.
const QUEUE: usize = 256;

/// Add to a tracing registry to persist warnings and errors from a service and its libraries.
/// Formatting still goes to the normal process log. Store failures go to stderr, never back
/// through tracing (which would recurse) and never through `eprintln!` (see [`complain`]). No
/// tracing output is ever written to MCP stdout.
///
/// A thread of the layer's own does the storing, because that can take seconds: others may have the
/// log locked, or the disk may be slow. It starts with the first record there is. Whoever logs an
/// error waits until it is stored, a quarter of a second at most. For a warning it is 25
/// milliseconds, and nothing at all when somebody has given up waiting before and the thread has
/// not caught up since. Dropping the layer waits for all that is in the queue.
///
/// A message that one callsite keeps repeating is stored a few times a minute and only counted
/// after that. The next record stored for it carries the count as `suppressed_repeats` in its
/// context. The process log is not limited.
///
/// A record is dropped when the queue is full, or when the store does not take it: because others
/// have it locked for seconds, or because the disk is full. The next record stored, whatever its
/// message, carries the number dropped by then as `dropped_diagnostics` in its context. That
/// includes the repeats a dropped record was to account for. Stderr is told of each failure, but of
/// a store that does not keep up only once, and then when storing works again.
#[derive(Debug)]
pub struct DiagnosticLayer {
    source: String,
    /// [`longest_wait`], except in the tests that need another.
    pub(crate) wait: fn(Level) -> Duration,
    repeats: Mutex<RepeatLimiter>,
    storing: Storing,
    /// `None` until there is something to store.
    writer: Mutex<Option<Writer>>,
}

/// The thread that stores records, which ends when there is nobody left to send it any.
#[derive(Debug)]
struct Writer {
    queue: SyncSender<Entry>,
    thread: JoinHandle<()>,
}

/// A record on its way to the store.
#[derive(Debug)]
struct Entry {
    diagnostic: Diagnostic,
    logged_at: u64,
    /// The repeats this record is to account for. Nothing else does if it is lost.
    suppressed: u64,
    /// Nothing is ever sent on it. That it is dropped is what the caller who logged the record
    /// waits for, and it is, whatever became of the record.
    done: mpsc::Sender<()>,
}

impl DiagnosticLayer {
    pub fn new(store: Events, source: impl Into<String>) -> Self {
        Self {
            source: source.into(),
            wait: longest_wait,
            repeats: Mutex::default(),
            storing: Storing {
                store,
                dropped: Arc::default(),
                stalled: Arc::default(),
                behind: Arc::default(),
                complain,
            },
            writer: Mutex::default(),
        }
    }

    /// `now` is a function so that the events this layer ignores, which is nearly all of them,
    /// never pay for a clock read, and so that a test can cross a window without sleeping.
    fn persist(&self, event: &tracing::Event<'_>, now: impl FnOnce() -> Instant) {
        let metadata = event.metadata();
        let level = match *metadata.level() {
            tracing::Level::ERROR => Level::Error,
            tracing::Level::WARN => Level::Warning,
            _ => return,
        };
        let mut fields = Fields::default();
        event.record(&mut fields);
        let message: String = if fields.message.is_empty() {
            metadata.name().into()
        } else {
            fields.message.chars().take(16000).collect()
        };
        let Some(suppressed) = self.admit(repeat_key(metadata, &message), now) else {
            return;
        };
        let (done, stored) = mpsc::channel();
        self.enqueue(Entry {
            diagnostic: Diagnostic {
                level,
                source: self.source.clone(),
                area: metadata.target().into(),
                message,
                context: fields.into_context(metadata, suppressed),
                event_key: None,
            },
            logged_at: unix_millis(),
            suppressed,
            done,
        });
        // One warning that gives up is enough. In a burst, the next would wait as long in vain.
        if level != Level::Error && self.storing.stalled.load(Ordering::Relaxed) {
            return;
        }
        if stored.recv_timeout((self.wait)(level)) == Err(RecvTimeoutError::Timeout) {
            self.storing.stalled.store(true, Ordering::Relaxed);
        }
    }

    /// Returns with the limiter unlocked, for the other threads that log a warning meanwhile.
    fn admit(&self, key: u64, now: impl FnOnce() -> Instant) -> Option<u64> {
        let mut repeats = self.repeats.lock().unwrap_or_else(PoisonError::into_inner);
        repeats.admit(key, now())
    }

    /// Hands `entry` to the thread, or counts what is lost with it. Waits for neither.
    fn enqueue(&self, entry: Entry) {
        let records = 1 + entry.suppressed;
        // Here and not when it is stored, because this also bounds what the queue can take up.
        if let Err(error) = Events::check(&entry.diagnostic) {
            return self.storing.failed(records, &error);
        }
        match self.queue() {
            Ok(queue) => {
                if queue.try_send(entry).is_err() {
                    let full = format_args!("{QUEUE} records are waiting already");
                    self.storing.fell_behind(records, &full);
                }
            }
            Err(error) => self.storing.failed(records, &error),
        }
    }

    /// The way to the thread, which is started if there is none.
    fn queue(&self) -> std::io::Result<SyncSender<Entry>> {
        let mut writer = self.writer.lock().unwrap_or_else(PoisonError::into_inner);
        if let Some(writer) = writer.as_ref() {
            return Ok(writer.queue.clone());
        }
        let started = self.storing.clone().start()?;
        Ok(writer.insert(started).queue.clone())
    }

    /// Returns when everything in the queue is stored or dropped, and the thread has ended. The
    /// next record starts another.
    fn finish(&self) {
        let writer = {
            let mut writer = self.writer.lock().unwrap_or_else(PoisonError::into_inner);
            writer.take()
        };
        if let Some(Writer { queue, thread }) = writer {
            drop(queue);
            let _ = thread.join();
        }
    }
}

impl Drop for DiagnosticLayer {
    fn drop(&mut self) {
        self.finish();
    }
}

impl<S: tracing::Subscriber> Layer<S> for DiagnosticLayer {
    fn on_event(&self, event: &tracing::Event<'_>, _: Context<'_, S>) {
        self.persist(event, Instant::now);
    }
}

/// What a [`DiagnosticLayer`] and its thread have in common.
#[derive(Debug, Clone)]
struct Storing {
    store: Events,
    /// Occurrences no stored record accounts for yet: records that were not stored, for whatever
    /// reason, and the repeats those were to account for.
    dropped: Arc<AtomicU64>,
    /// Whether somebody has given up waiting for the thread, which has not had its queue empty
    /// since.
    stalled: Arc<AtomicBool>,
    /// Whether stderr was told that the store does not keep up, and not yet that it does again.
    behind: Arc<AtomicBool>,
    /// [`complain`], except in the tests that listen.
    complain: fn(&str),
}

impl Storing {
    fn start(self) -> std::io::Result<Writer> {
        let (queue, entries) = mpsc::sync_channel(QUEUE);
        let thread = std::thread::Builder::new()
            .name("adi-diagnostics".into())
            .spawn(move || self.store_all(&entries))?;
        Ok(Writer { queue, thread })
    }

    /// Returns when nobody is left to send any more.
    fn store_all(&self, entries: &Receiver<Entry>) {
        let mut accounted_for = 0;
        for entry in entries {
            accounted_for += self.store(entry);
            // It is over when the queue is empty and no sooner. In a flood, each record that is
            // stored accounts for some that were dropped since the one before.
            accounted_for += entries
                .try_iter()
                .map(|entry| self.store(entry))
                .sum::<u64>();
            self.stalled.store(false, Ordering::Relaxed);
            if accounted_for > 0 && self.dropped.load(Ordering::Relaxed) == 0 {
                self.behind.store(false, Ordering::Relaxed);
                (self.complain)(&format!(
                    "diagnostic storage works again; diagnostics dropped meanwhile: {accounted_for}"
                ));
                accounted_for = 0;
            }
        }
    }

    /// Stores `entry`, or counts what is lost with it. Returns how many that were dropped before it
    /// are now accounted for.
    fn store(&self, entry: Entry) -> u64 {
        let Entry {
            diagnostic,
            logged_at,
            suppressed,
            done,
        } = entry;
        let records = 1 + suppressed;
        // A panic would end the thread, and with it all that this process would ever have stored.
        let stored = catch_unwind(AssertUnwindSafe(|| self.append(diagnostic, logged_at)));
        // One that is lost keeps its place in the message's burst. Given back, it would have a
        // flood that meets a locked store queue every occurrence, not five a minute.
        let accounted_for = match stored {
            Ok(Ok(dropped)) => dropped,
            Ok(Err(error)) if is_busy(&error) => {
                self.fell_behind(records, &error);
                0
            }
            Ok(Err(error)) => {
                self.failed(records, &error);
                0
            }
            Err(panic) => {
                self.failed(records, &panic_message(&*panic));
                0
            }
        };
        drop(done);
        accounted_for
    }

    /// Stores `diagnostic` and, with it, how many were dropped before it. Returns that number.
    fn append(&self, mut diagnostic: Diagnostic, logged_at: u64) -> Result<u64> {
        let conn = self.store.log.reporter()?;
        // In one transaction, because each statement by itself would wait for the lock again, and
        // one that got no lock after the insert would have a stored record counted as dropped.
        let tx = Transaction::new_unchecked(&conn, TransactionBehavior::Immediate)?;
        // Nobody else has the connection until this returns, so no other record can be stored with
        // the same count. More may be dropped meanwhile, which is why it is not set to zero.
        let dropped = self.dropped.load(Ordering::Relaxed);
        if dropped > 0 {
            diagnostic.context["dropped_diagnostics"] = json!(dropped);
        }
        Events::insert(&tx, &diagnostic, logged_at)?;
        tx.commit()?;
        self.dropped.fetch_sub(dropped, Ordering::Relaxed);
        Ok(dropped)
    }

    /// `records` are lost to a failure that is news each time.
    fn failed(&self, records: u64, why: &dyn Display) {
        self.dropped.fetch_add(records, Ordering::Relaxed);
        (self.complain)(&format!("diagnostic storage failed: {why}"));
    }

    /// `records` are lost because the store does not keep up, as all others will be until it does.
    fn fell_behind(&self, records: u64, why: &dyn Display) {
        self.dropped.fetch_add(records, Ordering::Relaxed);
        if !self.behind.swap(true, Ordering::Relaxed) {
            (self.complain)(&format!(
                "diagnostic storage failed: {why}; dropping diagnostics until it works again"
            ));
        }
    }
}

/// How much of one field's text a diagnostic keeps.
const FIELD_LIMIT: usize = 16000;

#[derive(Default)]
struct Fields {
    message: String,
    /// Every other field the event carried, by name. A record that keeps only `error` reads as
    /// "failed, with an empty error" for an event whose reason sits in a field called anything
    /// else — `relaunching runner` named its service and its delay and showed neither.
    rest: serde_json::Map<String, Value>,
}

impl Fields {
    fn into_context(mut self, metadata: &tracing::Metadata<'_>, suppressed: u64) -> Value {
        self.rest.insert("pid".into(), json!(std::process::id()));
        self.rest.insert("file".into(), json!(metadata.file()));
        self.rest.insert("line".into(), json!(metadata.line()));
        if suppressed > 0 {
            self.rest
                .insert("suppressed_repeats".into(), json!(suppressed));
        }
        Value::Object(self.rest)
    }
}

impl Fields {
    fn keep(&mut self, field: &tracing::field::Field, text: &str) {
        let text: String = text.chars().take(FIELD_LIMIT).collect();
        if field.name() == "message" {
            self.message = text;
        } else {
            self.rest.insert(field.name().into(), Value::String(text));
        }
    }
}

impl tracing::field::Visit for Fields {
    fn record_debug(&mut self, field: &tracing::field::Field, value: &dyn std::fmt::Debug) {
        self.keep(field, &format!("{value:?}"));
    }

    // Without this a string field arrives through `record_debug` and is stored in its quotes.
    fn record_str(&mut self, field: &tracing::field::Field, value: &str) {
        self.keep(field, value);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn independent_writers_replay_filter_and_page() {
        let dir = std::env::temp_dir().join(format!("adi-diagnostics-{}", std::process::id()));
        let a = Events::with_config(adi_config::Config::with_root(&dir));
        let b = a.in_another_process();
        let mut error = Diagnostic {
            level: Level::Error,
            source: "worker".into(),
            area: "MCP".into(),
            message: "adi failed to connect".into(),
            context: json!({"session":"s1"}),
            event_key: Some("once".into()),
        };
        a.report(&error).unwrap();
        b.report(&error).unwrap();
        error.source = "browser".into();
        error.event_key = Some("twice".into());
        b.report(&error).unwrap();
        let first = a
            .diagnostics(&Query {
                limit: Some(1),
                ..Query::default()
            })
            .unwrap();
        assert_eq!(first[0].diagnostic.source, "browser");
        let rest = b
            .diagnostics(&Query {
                before: Some(first[0].id),
                ..Query::default()
            })
            .unwrap();
        assert_eq!(rest.len(), 1);
        assert_eq!(rest[0].diagnostic.source, "worker");
        assert_eq!(
            a.diagnostics(&Query {
                source: Some("worker".into()),
                search: Some("s1".into()),
                ..Query::default()
            })
            .unwrap()
            .len(),
            1
        );
        assert!(
            a.diagnostics(&Query {
                search: Some("%".into()),
                ..Query::default()
            })
            .unwrap()
            .is_empty()
        );
        let _ = std::fs::remove_dir_all(dir);
    }

    /// A layer that a test can reach while a subscriber has it. The time is the one that the test
    /// chooses, so the test crosses a window without sleeping through it and a slow run cannot
    /// cross one by accident.
    #[derive(Clone)]
    struct Logger {
        layer: Arc<DiagnosticLayer>,
        clock: Arc<Mutex<Instant>>,
    }

    impl<S: tracing::Subscriber> Layer<S> for Logger {
        fn on_event(&self, event: &tracing::Event<'_>, _: Context<'_, S>) {
            self.layer.persist(event, || *self.clock.lock().unwrap());
        }
    }

    impl Logger {
        fn new(layer: DiagnosticLayer) -> Self {
            Self {
                layer: Arc::new(layer),
                clock: Arc::new(Mutex::new(Instant::now())),
            }
        }

        fn dispatch(&self) -> tracing::Dispatch {
            use tracing_subscriber::prelude::*;
            tracing::Dispatch::new(tracing_subscriber::registry().with(self.clone()))
        }

        /// Returns when all that `log` logs is stored or dropped. That the subscriber is gone would
        /// not say so: `tracing` borrows every one there is while another test's thread meets a
        /// callsite for the first time, and the last to let go of this one may be that thread.
        fn run(&self, log: impl FnOnce()) {
            tracing::dispatcher::with_default(&self.dispatch(), log);
            self.layer.finish();
        }

        fn a_window_later(&self) {
            *self.clock.lock().unwrap() += REPEAT_WINDOW;
        }
    }

    /// A layer on `store` whose records are stored or dropped when the call that logged them
    /// returns, however long that takes.
    fn patient(store: &Events) -> DiagnosticLayer {
        let mut layer = DiagnosticLayer::new(store.clone(), "test-service");
        layer.wait = |_| Duration::from_secs(60);
        layer
    }

    #[test]
    fn warnings_are_persisted_by_tracing_and_info_is_not() {
        let dir =
            std::env::temp_dir().join(format!("adi-diagnostics-tracing-{}", std::process::id()));
        let store = Events::with_config(adi_config::Config::with_root(&dir));
        let logger = Logger::new(DiagnosticLayer::new(store.clone(), "test-service"));
        logger.run(|| {
            tracing::info!("ordinary progress");
            let writer = logger.layer.writer.lock().unwrap();
            assert!(writer.is_none(), "a thread, and nothing to store");
            drop(writer);
            tracing::warn!(error = "connection refused", "upstream unavailable");
        });
        let rows = store.diagnostics(&Query::default()).unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].diagnostic.level, Level::Warning);
        assert!(rows[0].diagnostic.message.contains("upstream unavailable"));
        assert_eq!(
            rows[0].diagnostic.context["error"].as_str(),
            Some("connection refused")
        );
        let _ = std::fs::remove_dir_all(dir);
    }

    /// The hive's `relaunching runner` carried its reason in fields this layer dropped, so 2,717
    /// records of it read as a failure with an empty error.
    #[test]
    fn every_field_of_a_warning_is_kept_not_only_error() {
        let dir =
            std::env::temp_dir().join(format!("adi-diagnostics-fields-{}", std::process::id()));
        let store = Events::with_config(adi_config::Config::with_root(&dir));
        let logger = Logger::new(DiagnosticLayer::new(store.clone(), "test-service"));
        logger.run(|| tracing::warn!(service = %"frontend", attempts = 3, "relaunching runner"));
        let rows = store.diagnostics(&Query::default()).unwrap();
        let context = &rows[0].diagnostic.context;
        assert_eq!(context["service"].as_str(), Some("frontend"));
        assert_eq!(context["attempts"].as_str(), Some("3"));
        assert!(
            context.get("error").is_none(),
            "no error field was logged: {context}"
        );
        assert!(context["line"].is_number());
        let _ = std::fs::remove_dir_all(dir);
    }

    /// Each stored record's message and `suppressed_repeats`, oldest first.
    fn stored(store: &Events) -> Vec<(String, Option<u64>)> {
        stored_with(store, "suppressed_repeats")
    }

    /// Each stored record's message and the count its context has under `key`, oldest first.
    fn stored_with(store: &Events, key: &str) -> Vec<(String, Option<u64>)> {
        let query = Query {
            limit: Some(500),
            ..Query::default()
        };
        let mut rows = store.diagnostics(&query).unwrap();
        rows.reverse();
        rows.into_iter()
            .map(|row| {
                let count = row.diagnostic.context[key].as_u64();
                (row.diagnostic.message, count)
            })
            .collect()
    }

    /// One vendored `warn!("socket closed")` fired 311,940 times in under six hours on 2026-12-20.
    /// Every one of them was stored, and 96% of the 100,000-row table became that line.
    #[test]
    fn a_repeated_warning_is_stored_a_few_times_and_the_rest_are_counted() {
        let dir =
            std::env::temp_dir().join(format!("adi-diagnostics-repeats-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let store = Events::with_config(adi_config::Config::with_root(&dir));
        let logger = Logger::new(DiagnosticLayer::new(store.clone(), "test-service"));
        let socket_closed = || tracing::warn!("socket closed");
        logger.run(|| {
            (0..1000).for_each(|_| socket_closed());
            tracing::warn!("upstream unavailable");
            logger.a_window_later();
            (0..1000).for_each(|_| socket_closed());
            logger.a_window_later();
            socket_closed();
        });

        let burst = usize::try_from(REPEAT_BURST).unwrap();
        let dropped = Some(1000 - u64::from(REPEAT_BURST));
        let repeat = |suppressed| ("socket closed".to_string(), suppressed);
        let mut expected = vec![repeat(None); burst];
        expected.push(("upstream unavailable".to_string(), None));
        expected.push(repeat(dropped));
        expected.extend(vec![repeat(None); burst - 1]);
        expected.push(repeat(dropped));
        assert_eq!(stored(&store), expected);
        let _ = std::fs::remove_dir_all(dir);
    }

    /// The message is what makes a repeat. A retry loop that counts its attempts in a field is
    /// still one warning; one callsite that formats twenty messages has said twenty things.
    #[test]
    fn fields_do_not_make_a_repeat_new_and_a_different_message_does() {
        let dir =
            std::env::temp_dir().join(format!("adi-diagnostics-repeat-key-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let store = Events::with_config(adi_config::Config::with_root(&dir));
        let logger = Logger::new(DiagnosticLayer::new(store.clone(), "test-service"));
        logger.run(|| {
            for attempt in 0..20 {
                tracing::error!(attempt, "relaunching runner");
            }
            for peer in 0..20 {
                tracing::warn!("peer {peer} did not answer");
            }
        });

        let rows = stored(&store);
        let starting = |prefix: &str| {
            rows.iter()
                .filter(|(message, _)| message.starts_with(prefix))
                .count()
        };
        assert_eq!(
            starting("relaunching runner"),
            usize::try_from(REPEAT_BURST).unwrap()
        );
        assert_eq!(starting("peer "), 20);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn the_limiter_stays_bounded_and_a_live_flood_outlasts_the_churn() {
        let mut limiter = RepeatLimiter::default();
        let start = Instant::now();
        let flood = u64::MAX;
        for _ in 0..REPEAT_BURST + 10 {
            limiter.admit(flood, start);
        }
        let churn = start + Duration::from_secs(1);
        for seen_once in (0..).take(3 * REPEATS_TRACKED) {
            assert_eq!(limiter.admit(seen_once, churn), Some(0));
            assert!(limiter.windows.len() <= REPEATS_TRACKED);
        }
        let closing = start + REPEAT_WINDOW;
        let just_before = closing.checked_sub(Duration::from_nanos(1)).unwrap();
        assert_eq!(
            limiter.admit(flood, just_before),
            None,
            "the oldest window is the flood's, and it outlasted three times what is tracked"
        );
        assert_eq!(limiter.admit(flood, closing), Some(11));

        assert_eq!(limiter.windows.len(), REPEATS_TRACKED);
        limiter.admit(flood - 1, churn + REPEAT_WINDOW);
        assert_eq!(
            limiter.windows.len(),
            2,
            "every window that closed with nothing dropped is forgotten once room is needed"
        );
    }

    /// A count nobody has come back for must not outrank a message that is arriving now. If it
    /// did, a limiter full of them would track one new message at a time, and two alternating
    /// floods would evict each other on every event and never be limited.
    #[test]
    fn a_full_limiter_gives_up_stale_counts_before_live_windows() {
        let mut limiter = RepeatLimiter::default();
        let start = Instant::now();
        for flooded_once in (0..).take(REPEATS_TRACKED) {
            for _ in 0..=REPEAT_BURST {
                limiter.admit(flooded_once, start);
            }
        }
        let later = start + REPEAT_WINDOW;
        let (first, second) = (u64::MAX, u64::MAX - 1);
        for _ in 0..REPEAT_BURST {
            assert_eq!(limiter.admit(first, later), Some(0));
            assert_eq!(limiter.admit(second, later), Some(0));
        }
        assert_eq!(limiter.admit(first, later), None);
        assert_eq!(limiter.admit(second, later), None);
        assert_eq!(limiter.windows.len(), REPEATS_TRACKED);
    }

    /// On 2026-12-17 seven gateway warnings met a locked log. Each parked the worker that logged it
    /// for the 5 seconds a statement waits, and its record was lost all the same.
    #[test]
    fn a_burst_of_warnings_does_not_wait_out_a_locked_log() {
        const BURST: u32 = 200;
        let dir =
            std::env::temp_dir().join(format!("adi-diagnostics-locked-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let store = Events::with_config(adi_config::Config::with_root(&dir));
        let writer = store.log.writer().unwrap();
        writer.execute_batch("BEGIN IMMEDIATE").unwrap();
        let patience = store.with_limit(Duration::from_secs(60));
        let logger = Logger::new(DiagnosticLayer::new(patience, "test-service"));
        let message = |node| format!("node {node} did not answer the frame");
        let stalled = || logger.layer.storing.stalled.load(Ordering::Relaxed);
        let (mut held_up, mut all_logged_at, mut one_gave_up) = (Duration::ZERO, 0, false);
        logger.run(|| {
            let began = Instant::now();
            for node in 0..BURST {
                tracing::warn!("{}", message(node));
            }
            (held_up, all_logged_at) = (began.elapsed(), unix_millis());
            one_gave_up = stalled();
            // Else the time a record was stored could pass for the one it was logged.
            std::thread::sleep(Duration::from_millis(20));
            writer.execute_batch("COMMIT").unwrap();
        });
        drop(writer);

        let all_in_vain = longest_wait(Level::Warning) * BURST;
        assert!(held_up < all_in_vain / 2, "held up for {held_up:?}");
        assert!(one_gave_up, "without a wait there is no telling a stall");
        assert!(!stalled(), "or no warning would ever be waited for again");
        let query = Query {
            limit: Some(500),
            ..Query::default()
        };
        let mut rows = store.diagnostics(&query).unwrap();
        rows.reverse();
        assert!(rows.iter().all(|row| row.recorded_at <= all_logged_at));
        let messages: Vec<_> = rows.into_iter().map(|r| r.diagnostic.message).collect();
        assert_eq!(messages, (0..BURST).map(message).collect::<Vec<_>>());
        let _ = std::fs::remove_dir_all(dir);
    }

    /// Either can be the last thing a process says, and what is in the queue then is lost.
    #[test]
    fn a_warning_and_an_error_are_stored_when_the_call_that_logged_them_returns() {
        let dir =
            std::env::temp_dir().join(format!("adi-diagnostics-last-words-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let store = Events::with_config(adi_config::Config::with_root(&dir));
        let logger = Logger::new(patient(&store));
        logger.run(|| {
            tracing::warn!("timed out stopping runners");
            assert_eq!(stored(&store).len(), 1);
            tracing::error!("giving up");
            assert_eq!(stored(&store).len(), 2);
        });
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn an_error_waits_longer_for_a_locked_log_than_a_warning_but_does_not_wait_it_out() {
        let dir = std::env::temp_dir().join(format!(
            "adi-diagnostics-locked-error-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        let store = Events::with_config(adi_config::Config::with_root(&dir));
        let writer = store.log.writer().unwrap();
        writer.execute_batch("BEGIN IMMEDIATE").unwrap();
        let patience = store.with_limit(Duration::from_secs(60));
        let logger = Logger::new(DiagnosticLayer::new(patience, "test-service"));
        let mut held_up = Duration::ZERO;
        logger.run(|| {
            tracing::warn!("the one that gives up first");
            let began = Instant::now();
            tracing::error!("giving up");
            held_up = began.elapsed();
            writer.execute_batch("COMMIT").unwrap();
        });
        drop(writer);

        let limit = longest_wait(Level::Error);
        assert!(held_up >= limit, "gave up after {held_up:?}");
        assert!(held_up < Duration::from_secs(30), "held up for {held_up:?}");
        assert_eq!(stored(&store).len(), 2);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn warnings_that_find_the_queue_full_are_counted_with_their_repeats() {
        const TOO_MANY: usize = 20;
        static SAID: Mutex<Vec<String>> = Mutex::new(Vec::new());
        let dir = std::env::temp_dir().join(format!("adi-diagnostics-full-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let store = Events::with_config(adi_config::Config::with_root(&dir));
        let writer = store.log.writer().unwrap();
        writer.execute_batch("BEGIN IMMEDIATE").unwrap();
        let patience = store.with_limit(Duration::from_secs(60));
        let mut layer = DiagnosticLayer::new(patience.clone(), "test-service");
        layer.storing.complain = |line| SAID.lock().unwrap().push(line.into());
        let logger = Logger::new(layer);
        let burst = usize::try_from(REPEAT_BURST).unwrap();
        let socket_closed = || tracing::warn!("socket closed");
        logger.run(|| {
            tracing::warn!("no longer in the queue");
            patience.until_one_is_being_stored();
            (0..1000).for_each(|_| socket_closed());
            for n in burst..QUEUE + TOO_MANY {
                tracing::warn!("number {n}");
            }
            logger.a_window_later();
            socket_closed();
            writer.execute_batch("COMMIT").unwrap();
        });
        drop(writer);

        let dropped = TOO_MANY + 1 + (1000 - burst);
        let first = "no longer in the queue".to_string();
        let mut expected = vec![(first, Some(dropped as u64))];
        expected.extend(vec![("socket closed".to_string(), None); burst]);
        expected.extend((burst..QUEUE).map(|n| (format!("number {n}"), None)));
        assert_eq!(stored_with(&store, "dropped_diagnostics"), expected);
        let said = SAID.lock().unwrap();
        assert_eq!(said.len(), 2, "{said:?}");
        assert!(said[1].ends_with(&format!(": {dropped}")), "{said:?}");
        let _ = std::fs::remove_dir_all(dir);
    }

    /// The limit on the size of a record is also what bounds the size of the queue.
    #[test]
    fn a_record_too_large_to_store_is_counted_and_not_queued() {
        let dir =
            std::env::temp_dir().join(format!("adi-diagnostics-large-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let store = Events::with_config(adi_config::Config::with_root(&dir));
        let logger = Logger::new(DiagnosticLayer::new(store.clone(), "test-service"));
        logger.run(|| {
            let text = "x".repeat(FIELD_LIMIT);
            let text = text.as_str();
            tracing::warn!(
                a = text,
                b = text,
                c = text,
                d = text,
                e = text,
                "much to say"
            );
            let queue = logger.layer.writer.lock().unwrap();
            assert!(queue.is_none(), "there is one from the first record in it");
            drop(queue);
            tracing::warn!("upstream unavailable");
        });

        assert_eq!(
            stored_with(&store, "dropped_diagnostics"),
            [("upstream unavailable".to_string(), Some(1))]
        );
        let _ = std::fs::remove_dir_all(dir);
    }

    /// Which records get stored is up to the scheduler. Not so that each is either stored or in
    /// exactly one stored record's count, and that stderr hears of the end of every stall it was
    /// told of.
    #[test]
    fn every_warning_of_a_crowd_is_stored_or_counted_once() {
        const THREADS: usize = 4;
        const EACH: usize = 2 * QUEUE;
        static SAID: [Mutex<Vec<String>>; 2] = [const { Mutex::new(Vec::new()) }; 2];
        let listeners: [fn(&str); 2] = [
            |line| SAID[0].lock().unwrap().push(line.into()),
            |line| SAID[1].lock().unwrap().push(line.into()),
        ];
        let dir =
            std::env::temp_dir().join(format!("adi-diagnostics-crowd-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let store = Events::with_config(adi_config::Config::with_root(&dir));
        assert!(store.diagnostics(&Query::default()).unwrap().is_empty());
        let processes = listeners.map(|listener| {
            // Records are dropped by both: those who log, when they find the queue full, and the
            // thread, when the other process happens to be storing one.
            let impatient = store.with_limit(Duration::ZERO);
            let mut layer = DiagnosticLayer::new(impatient, "test-service");
            layer.wait = |_| Duration::ZERO;
            layer.storing.complain = listener;
            Logger::new(layer)
        });
        std::thread::scope(|scope| {
            for logger in &processes {
                for thread in 0..THREADS {
                    let logging = logger.dispatch();
                    scope.spawn(move || {
                        let _logging = tracing::dispatcher::set_default(&logging);
                        for n in 0..EACH {
                            tracing::warn!("{thread}-{n}");
                        }
                    });
                }
            }
        });
        for logger in &processes {
            logger.layer.finish();
        }
        for logger in &processes {
            logger.run(|| tracing::warn!("nobody else around"));
        }

        let conn = store.log.searcher().unwrap();
        let (stored, dropped): (usize, usize) = conn
            .query_row(
                "SELECT count(*), coalesce(sum(context ->> 'dropped_diagnostics'), 0)
                FROM diagnostics",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .unwrap();
        drop(conn);
        assert_eq!(
            stored + dropped,
            processes.len() * (THREADS * EACH + 1),
            "{stored} stored, {dropped} counted"
        );
        for said in &SAID {
            let said = said.lock().unwrap();
            let (works, fails): (Vec<_>, Vec<_>) =
                said.iter().partition(|line| line.contains("works again;"));
            assert_eq!(works.len(), fails.len(), "{said:#?}");
        }
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn a_locked_log_is_complained_about_once_not_for_every_warning() {
        static SAID: Mutex<Vec<String>> = Mutex::new(Vec::new());
        let dir =
            std::env::temp_dir().join(format!("adi-diagnostics-complaints-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let store = Events::with_config(adi_config::Config::with_root(&dir));
        let writer = store.log.writer().unwrap();
        let mut layer = patient(&store.with_limit(Duration::ZERO));
        layer.storing.complain = |line| SAID.lock().unwrap().push(line.into());
        Logger::new(layer).run(|| {
            for time in ["first", "second"] {
                writer.execute_batch("BEGIN IMMEDIATE").unwrap();
                for peer in 0..20 {
                    tracing::warn!("peer {peer} did not answer the {time} time");
                }
                writer.execute_batch("COMMIT").unwrap();
                for peer in 0..20 {
                    tracing::warn!("peer {peer} went away the {time} time");
                }
            }
        });
        drop(writer);

        let said = SAID.lock().unwrap();
        assert_eq!(said.len(), 4, "{said:?}");
        for stall in said.chunks(2) {
            assert!(stall[0].contains("database is locked"), "{said:?}");
            assert!(stall[1].ends_with(": 20"), "{said:?}");
        }
        let _ = std::fs::remove_dir_all(dir);
    }

    /// The first record after a suppressed stretch is the only one that says how long the stretch
    /// was, and it can be dropped like any other.
    #[test]
    fn repeats_a_dropped_record_was_to_account_for_are_counted_with_it() {
        let dir = std::env::temp_dir().join(format!(
            "adi-diagnostics-dropped-repeats-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        let store = Events::with_config(adi_config::Config::with_root(&dir));
        let writer = store.log.writer().unwrap();
        let logger = Logger::new(patient(&store.with_limit(Duration::ZERO)));
        let socket_closed = || tracing::warn!("socket closed");
        logger.run(|| {
            (0..1000).for_each(|_| socket_closed());
            logger.a_window_later();
            writer.execute_batch("BEGIN IMMEDIATE").unwrap();
            socket_closed();
            writer.execute_batch("COMMIT").unwrap();
            tracing::warn!("upstream unavailable");
        });
        drop(writer);

        let suppressed = 1000 - u64::from(REPEAT_BURST);
        assert_eq!(
            stored_with(&store, "dropped_diagnostics").pop(),
            Some(("upstream unavailable".to_string(), Some(1 + suppressed)))
        );
        let _ = std::fs::remove_dir_all(dir);
    }

    /// A store that is broken, not merely in use, loses records just the same. Once it takes them
    /// again, the record that says how many are missing is the only trace of a flood it never saw.
    #[test]
    fn records_a_broken_store_loses_are_counted_with_their_repeats() {
        let dir =
            std::env::temp_dir().join(format!("adi-diagnostics-broken-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let store = Events::with_config(adi_config::Config::with_root(&dir));
        let in_its_place = store.dir();
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(&in_its_place, "a file where the store's directory belongs").unwrap();
        let logger = Logger::new(patient(&store));
        let socket_closed = || tracing::warn!("socket closed");
        logger.run(|| {
            (0..1000).for_each(|_| socket_closed());
            logger.a_window_later();
            socket_closed();
            std::fs::remove_file(&in_its_place).unwrap();
            tracing::warn!("upstream unavailable");
        });

        assert_eq!(
            stored_with(&store, "dropped_diagnostics"),
            [("upstream unavailable".to_string(), Some(1001))]
        );
        let _ = std::fs::remove_dir_all(dir);
    }

    fn entry(message: &str, context: Value, logged_at: u64) -> Entry {
        Entry {
            diagnostic: Diagnostic {
                context,
                ..failure(message, None)
            },
            logged_at,
            suppressed: 0,
            done: mpsc::channel().0,
        }
    }

    /// In a flood each record that is stored accounts for some dropped since the one before. Were
    /// each of them news, stderr would get a flood of its own.
    #[test]
    fn storing_is_not_said_to_work_again_while_records_are_waiting() {
        static SAID: Mutex<Vec<String>> = Mutex::new(Vec::new());
        let dir =
            std::env::temp_dir().join(format!("adi-diagnostics-waiting-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let store = Events::with_config(adi_config::Config::with_root(&dir));
        let mut layer = DiagnosticLayer::new(store.clone(), "test-service");
        layer.storing.complain = |line| SAID.lock().unwrap().push(line.into());
        layer.storing.dropped.store(1, Ordering::Relaxed);
        let (queue, entries) = mpsc::sync_channel(QUEUE);
        // The second is lost: SQLite cannot keep a time that far ahead.
        for (message, logged_at) in [("first", 1), ("second", u64::MAX), ("third", 1)] {
            queue.send(entry(message, json!({}), logged_at)).unwrap();
        }
        drop(queue);
        layer.storing.store_all(&entries);

        let one = |message: &str| (message.to_string(), Some(1));
        assert_eq!(
            stored_with(&store, "dropped_diagnostics"),
            [one("first"), one("third")]
        );
        let said = SAID.lock().unwrap();
        assert_eq!(said.len(), 2, "{said:?}");
        assert!(said[1].ends_with("works again; diagnostics dropped meanwhile: 2"));
        let _ = std::fs::remove_dir_all(dir);
    }

    /// There is one thread to store what a process logs, and nobody would notice that it is gone.
    #[test]
    fn a_panic_over_one_record_does_not_end_the_storing_of_others() {
        let dir =
            std::env::temp_dir().join(format!("adi-diagnostics-panic-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let store = Events::with_config(adi_config::Config::with_root(&dir));
        let layer = DiagnosticLayer::new(store.clone(), "test-service");
        layer.storing.dropped.store(1, Ordering::Relaxed);
        // The count of the dropped goes into the context, and an array has no place for it.
        layer.enqueue(entry("not stored", json!([]), unix_millis()));
        layer.enqueue(entry("stored", json!({}), unix_millis()));
        drop(layer);

        assert_eq!(
            stored_with(&store, "dropped_diagnostics"),
            [("stored".to_string(), Some(2))]
        );
        let _ = std::fs::remove_dir_all(dir);
    }

    /// `complain` is what a failed store write is reported with; it must return whatever stderr
    /// does with the line.
    #[test]
    fn complaining_never_panics() {
        complain("diagnostic storage failed: disk I/O error");
    }

    /// A scratch store that already holds `rows` records, written now under ids `1..=rows`. One
    /// statement puts them there: through `report` 100,000 of them would be 100,000 commits.
    fn seeded(tag: &str, rows: i64) -> (Events, std::path::PathBuf) {
        let dir =
            std::env::temp_dir().join(format!("adi-diagnostics-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let store = Events::with_config(adi_config::Config::with_root(&dir));
        store
            .log
            .writer()
            .unwrap()
            .execute(
                "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?1)
                INSERT INTO diagnostics (recorded_at, level, source, area, message, context)
                SELECT strftime('%s', 'now') * 1000, 'info', 'seed', 'test', 'seeded', 'null' FROM n",
                [rows],
            )
            .unwrap();
        (store, dir)
    }

    /// How many records the store holds, then the oldest and the newest id among them.
    fn extent(store: &Events) -> (i64, i64, i64) {
        store
            .log
            .writer()
            .unwrap()
            .query_row(
                "SELECT count(*), min(id), max(id) FROM diagnostics",
                [],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )
            .unwrap()
    }

    fn failure(message: &str, event_key: Option<&str>) -> Diagnostic {
        Diagnostic {
            level: Level::Error,
            source: "test".into(),
            area: "test".into(),
            message: message.into(),
            context: Value::Null,
            event_key: event_key.map(Into::into),
        }
    }

    /// Finding the count limit's cutoff walks every row the table keeps, and every write did it.
    #[test]
    fn the_count_limit_is_applied_once_per_block_of_ids_not_on_every_write() {
        let (store, dir) = seeded("count-limit", 100_010);
        let report = |message: &str| store.report(&failure(message, None)).unwrap();

        let opener = 100_010 - 100_010 % TRIM_EVERY + TRIM_EVERY;
        for _ in 100_011..opener {
            report("inside the block the seed ended in");
        }
        assert_eq!(
            extent(&store),
            (opener - 1, 1, opener - 1),
            "a write inside a block drops nothing"
        );

        report("first of the next block");
        assert_eq!(extent(&store), (100_000, opener - 99_999, opener));
        let _ = std::fs::remove_dir_all(dir);
    }

    /// An ignored replay still uses up an id, so the id a block starts on may belong to no record
    /// at all. A limit that waited for that id would skip the block, and would never come for a
    /// producer that reports every key twice and so stores only odd ids.
    #[test]
    fn replays_that_use_up_ids_do_not_postpone_the_count_limit() {
        let (store, dir) = seeded("count-limit-replays", 100_010);
        let replayed = failure("reported over and over", Some("once"));
        for _ in 0..=TRIM_EVERY {
            store.report(&replayed).unwrap();
        }
        assert_eq!(extent(&store), (100_011, 1, 100_011));

        store.report(&failure("first of its block", None)).unwrap();
        let newest = 100_012 + TRIM_EVERY;
        assert_ne!(newest % TRIM_EVERY, 0, "a replay took the block's first id");
        assert_eq!(extent(&store), (100_000, 13, newest));
        let _ = std::fs::remove_dir_all(dir);
    }

    /// Why the cutoff counts rows and is not the newest id less 100,000, which needs no walk: ids
    /// run ahead of the row count by one for every ignored replay. A client that had replayed one
    /// key 100,000 times would make the next write drop every record in the store.
    #[test]
    fn ids_used_up_by_replays_do_not_count_towards_the_limit() {
        let (store, dir) = seeded("replayed-ids", 10);
        store
            .report(&failure("reported over and over", Some("once")))
            .unwrap();
        store
            .log
            .writer()
            .unwrap()
            .execute(
                "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 100300)
                INSERT OR IGNORE INTO diagnostics
                (recorded_at, level, source, area, message, context, event_key)
                SELECT 0, 'error', 'test', 'test', 'reported over and over', 'null', 'once' FROM n",
                [],
            )
            .unwrap();

        store.report(&failure("after the replays", None)).unwrap();
        assert_eq!(extent(&store), (12, 1, 100_312));
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn concurrent_producers_and_retention() {
        let dir =
            std::env::temp_dir().join(format!("adi-diagnostics-concurrent-{}", std::process::id()));
        let store = Events::with_config(adi_config::Config::with_root(&dir));
        // Made before the producers arrive. When several connections create one log at the same
        // moment, SQLite can refuse some of them with `database is locked`, `busy_timeout` or not.
        assert!(store.diagnostics(&Query::default()).unwrap().is_empty());
        let workers: Vec<_> = (0..4)
            .map(|i| {
                let store = store.in_another_process();
                std::thread::spawn(move || {
                    for n in 0..10 {
                        store
                            .report(&Diagnostic {
                                level: Level::Error,
                                source: format!("worker-{i}"),
                                area: "test".into(),
                                message: format!("failure {n}"),
                                context: Value::Null,
                                event_key: None,
                            })
                            .unwrap();
                    }
                })
            })
            .collect();
        for worker in workers {
            worker.join().unwrap();
        }
        assert_eq!(store.diagnostics(&Query::default()).unwrap().len(), 40);
        store
            .log
            .writer()
            .unwrap()
            .execute("UPDATE diagnostics SET recorded_at = 1", [])
            .unwrap();
        store
            .report(&Diagnostic {
                level: Level::Info,
                source: "test".into(),
                area: "test".into(),
                message: "new".into(),
                context: Value::Null,
                event_key: None,
            })
            .unwrap();
        assert_eq!(store.diagnostics(&Query::default()).unwrap().len(), 1);
        let _ = std::fs::remove_dir_all(dir);
    }
}
