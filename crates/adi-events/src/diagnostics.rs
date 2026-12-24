//! Local, durable diagnostics shared by processes. Separate from the event bus: reading an error
//! never acknowledges a workflow event. Records expire after 30 days; at most 100,000 are kept.
use std::collections::HashMap;
use std::hash::{DefaultHasher, Hash as _, Hasher as _};
use std::sync::{Mutex, PoisonError};
use std::time::{Duration, Instant};

use rusqlite::params;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tracing_subscriber::{Layer, layer::Context};

use crate::{Events, Result};

const SCHEMA: &str = "CREATE TABLE IF NOT EXISTS diagnostics (
 id INTEGER PRIMARY KEY AUTOINCREMENT, recorded_at INTEGER NOT NULL,
 level TEXT NOT NULL, source TEXT NOT NULL, area TEXT NOT NULL, message TEXT NOT NULL,
 context TEXT NOT NULL, event_key TEXT UNIQUE);
 CREATE INDEX IF NOT EXISTS diagnostics_source ON diagnostics(source, id);
 CREATE INDEX IF NOT EXISTS diagnostics_time ON diagnostics(recorded_at);";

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
        let conn = self.connect()?;
        conn.execute_batch(SCHEMA)?;
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis()
            .min(i64::MAX as u128) as u64;
        let context = serde_json::to_string(&diagnostic.context).map_err(crate::Error::Encode)?;
        conn.execute("INSERT OR IGNORE INTO diagnostics
            (recorded_at, level, source, area, message, context, event_key) VALUES (?1,?2,?3,?4,?5,?6,?7)",
            params![now, diagnostic.level.as_str(), diagnostic.source, diagnostic.area,
                diagnostic.message, context, diagnostic.event_key])?;
        // Retention runs on writes as well as on daemon sweeps, so standalone producers stay bounded.
        conn.execute(
            "DELETE FROM diagnostics WHERE recorded_at < ?1 OR id <=
            (SELECT id FROM diagnostics ORDER BY id DESC LIMIT 1 OFFSET 100000)",
            [now.saturating_sub(30 * 24 * 60 * 60 * 1000)],
        )?;
        Ok(())
    }

    /// Newest first, with a stable id cursor. Search is literal, never SQL or a wildcard expression.
    pub fn diagnostics(&self, query: &Query) -> Result<Vec<Record>> {
        let conn = self.connect()?;
        conn.execute_batch(SCHEMA)?;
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

/// Add to a tracing registry to persist warnings and errors from a service and its libraries.
/// Formatting still goes to the normal process log. Store failures go to stderr, never back
/// through tracing (which would recurse) and never through `eprintln!` (see [`complain`]). No
/// tracing output is ever written to MCP stdout.
///
/// A message that one callsite keeps repeating is stored a few times a minute and only counted
/// after that. The next record stored for it carries the count as `suppressed_repeats` in its
/// context. The process log is not limited.
#[derive(Debug)]
pub struct DiagnosticLayer {
    store: Events,
    source: String,
    repeats: Mutex<RepeatLimiter>,
}

impl DiagnosticLayer {
    pub fn new(store: Events, source: impl Into<String>) -> Self {
        Self {
            store,
            source: source.into(),
            repeats: Mutex::default(),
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
        let diagnostic = Diagnostic {
            level,
            source: self.source.clone(),
            area: metadata.target().into(),
            message,
            context: fields.into_context(metadata, suppressed),
            event_key: None,
        };
        if let Err(error) = self.store.report(&diagnostic) {
            complain(&format!("diagnostic storage failed: {error}"));
        }
    }

    /// Returns with the limiter unlocked. The store write that follows can wait seconds on another
    /// process, and every thread that logs a warning in the meantime needs this lock.
    fn admit(&self, key: u64, now: impl FnOnce() -> Instant) -> Option<u64> {
        let mut repeats = self.repeats.lock().unwrap_or_else(PoisonError::into_inner);
        repeats.admit(key, now())
    }
}

impl<S: tracing::Subscriber> Layer<S> for DiagnosticLayer {
    fn on_event(&self, event: &tracing::Event<'_>, _: Context<'_, S>) {
        self.persist(event, Instant::now);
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
        let config = adi_config::Config::with_root(&dir);
        let a = Events::with_config(config.clone());
        let b = Events::with_config(config);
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

    #[test]
    fn warnings_are_persisted_by_tracing_and_info_is_not() {
        use tracing_subscriber::prelude::*;
        let dir =
            std::env::temp_dir().join(format!("adi-diagnostics-tracing-{}", std::process::id()));
        let store = Events::with_config(adi_config::Config::with_root(&dir));
        let subscriber = tracing_subscriber::registry()
            .with(DiagnosticLayer::new(store.clone(), "test-service"));
        tracing::subscriber::with_default(subscriber, || {
            tracing::info!("ordinary progress");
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
        use tracing_subscriber::prelude::*;
        let dir =
            std::env::temp_dir().join(format!("adi-diagnostics-fields-{}", std::process::id()));
        let store = Events::with_config(adi_config::Config::with_root(&dir));
        let subscriber = tracing_subscriber::registry()
            .with(DiagnosticLayer::new(store.clone(), "test-service"));
        tracing::subscriber::with_default(subscriber, || {
            tracing::warn!(service = %"frontend", attempts = 3, "relaunching runner");
        });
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

    /// Hands the layer the time a test chooses, so the test crosses a window without sleeping
    /// through it and a slow run cannot cross one by accident.
    struct At(DiagnosticLayer, std::sync::Arc<Mutex<Instant>>);

    impl<S: tracing::Subscriber> Layer<S> for At {
        fn on_event(&self, event: &tracing::Event<'_>, _: Context<'_, S>) {
            self.0.persist(event, || *self.1.lock().unwrap());
        }
    }

    /// Each stored record's message and `suppressed_repeats`, oldest first.
    fn stored(store: &Events) -> Vec<(String, Option<u64>)> {
        let query = Query {
            limit: Some(500),
            ..Query::default()
        };
        let mut rows = store.diagnostics(&query).unwrap();
        rows.reverse();
        rows.into_iter()
            .map(|row| {
                let suppressed = row.diagnostic.context["suppressed_repeats"].as_u64();
                (row.diagnostic.message, suppressed)
            })
            .collect()
    }

    /// One vendored `warn!("socket closed")` fired 311,940 times in under six hours on 2026-12-20.
    /// Every one of them was stored, and 96% of the 100,000-row table became that line.
    #[test]
    fn a_repeated_warning_is_stored_a_few_times_and_the_rest_are_counted() {
        use tracing_subscriber::prelude::*;
        let dir =
            std::env::temp_dir().join(format!("adi-diagnostics-repeats-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let store = Events::with_config(adi_config::Config::with_root(&dir));
        let clock = std::sync::Arc::new(Mutex::new(Instant::now()));
        let subscriber = tracing_subscriber::registry().with(At(
            DiagnosticLayer::new(store.clone(), "test-service"),
            clock.clone(),
        ));
        let socket_closed = || tracing::warn!("socket closed");
        tracing::subscriber::with_default(subscriber, || {
            (0..1000).for_each(|_| socket_closed());
            tracing::warn!("upstream unavailable");
            *clock.lock().unwrap() += REPEAT_WINDOW;
            (0..1000).for_each(|_| socket_closed());
            *clock.lock().unwrap() += REPEAT_WINDOW;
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
        use tracing_subscriber::prelude::*;
        let dir =
            std::env::temp_dir().join(format!("adi-diagnostics-repeat-key-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let store = Events::with_config(adi_config::Config::with_root(&dir));
        let subscriber = tracing_subscriber::registry().with(At(
            DiagnosticLayer::new(store.clone(), "test-service"),
            std::sync::Arc::new(Mutex::new(Instant::now())),
        ));
        tracing::subscriber::with_default(subscriber, || {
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

    /// `complain` is what a failed store write is reported with; it must return whatever stderr
    /// does with the line.
    #[test]
    fn complaining_never_panics() {
        complain("diagnostic storage failed: disk I/O error");
    }

    #[test]
    fn concurrent_producers_and_retention() {
        let dir =
            std::env::temp_dir().join(format!("adi-diagnostics-concurrent-{}", std::process::id()));
        let store = Events::with_config(adi_config::Config::with_root(&dir));
        let workers: Vec<_> = (0..4)
            .map(|i| {
                let store = store.clone();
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
            .connect()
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
