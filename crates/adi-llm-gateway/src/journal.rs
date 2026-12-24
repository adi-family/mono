//! What went past, written to the shared store — `llm_gateway_requests` in `db/global.db`.
//!
//! Rows are handed to a thread that owns the connection, so a request is never waiting on a write:
//! the client's answer has already been streamed by the time the row is queued, and a store held
//! by another writer for a moment cannot make a model call slower than it was.
//!
//! # What is deliberately not written
//!
//! Credentials. `authorization`, `x-api-key` and their neighbours are recorded as present and
//! nothing more ([`SENSITIVE`]) — a journal every agent on the machine can read is not a place to
//! keep the key it authenticated with. Bodies are kept whole up to the configured cap and marked
//! where they were cut, because a prompt truncated in silence reads as a prompt that was sent that
//! way.
//!
//! # What is not kept for ever
//!
//! A row holds both bodies, hundreds of kilobytes a call, so the table is bounded by
//! [`Retention`], and the thread that writes rows is also the one that retires them. It is the
//! table's only writer, which leaves the two serialised by its queue rather than by the store's
//! write lock: a retention pass can hold a row up, but it cannot make that row's insert time out.
//!
//! The store is shared with every dashboard and agent on the machine, and a row's bodies sit in a
//! chain of overflow pages that SQLite has to read one by one to free. So a pass deletes a small
//! batch and then leaves the write lock alone for a while: a backlog drains over minutes rather
//! than in one transaction that holds everybody else out.
//!
//! Deleting stops the file growing, because freed pages are reused by the rows that follow, but it
//! does not shrink it. That takes a `VACUUM`, which rewrites a database this process only shares,
//! so it is left to the operator.
//!
//! An id names a call only for as long as its row exists. A new row takes `max(id) + 1`, so a
//! journal the age limit has emptied starts again from 1.

use std::sync::mpsc::{self, Receiver, RecvTimeoutError, Sender};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use rusqlite::params;
use tracing::{info, warn};

/// Header names whose values never reach the store.
const SENSITIVE: [&str; 6] = [
    "authorization",
    "x-api-key",
    "api-key",
    "x-goog-api-key",
    "cookie",
    "proxy-authorization",
];

/// What a redacted value is replaced with — enough to prove the header was there.
const REDACTED: &str = "<redacted>";

/// The table, created on open so a fresh store needs no migration step.
const SCHEMA: &str = "create table if not exists llm_gateway_requests (
    id integer primary key,
    started_at integer not null,
    duration_ms integer,
    provider text not null,
    method text not null,
    target text not null,
    upstream text not null,
    status integer,
    model text,
    streamed integer not null default 0,
    client text,
    request_headers text not null,
    request_body text,
    response_headers text,
    response_body text,
    response_bytes integer,
    error text
);
create index if not exists llm_gateway_requests_started_at
    on llm_gateway_requests (started_at desc);";

/// The most rows one retention pass deletes. For as long as a pass runs it holds the store's write
/// lock against every other process sharing the file, and this thread's own queue waits behind
/// it, the shutdown flush included. The batch is what keeps that short.
const PRUNE_BATCH: usize = 100;

/// How long the store is left alone after a pass that used its whole batch, which is to say while
/// there is a backlog to work through.
const PRUNE_BACKLOG: Duration = Duration::from_secs(1);

/// How long between passes otherwise, and from start-up to the first one.
const PRUNE_IDLE: Duration = Duration::from_secs(60);

/// A day in milliseconds, the unit `started_at` is in.
const DAY_MS: u64 = 24 * 60 * 60 * 1000;

/// How much of the journal is kept. A limit of zero is no limit, and with both at zero nothing is
/// ever deleted.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Retention {
    /// A row is retired once this many newer ones have been written.
    pub max_rows: u64,
    /// A row is retired this many days after its request started.
    pub max_age_days: u64,
}

/// One request's row, filled in as the exchange proceeds.
#[derive(Debug, Default)]
pub struct Entry {
    pub started_at: u64,
    pub duration_ms: u64,
    pub provider: String,
    pub method: String,
    pub target: String,
    pub upstream: String,
    pub status: Option<u16>,
    pub model: Option<String>,
    pub streamed: bool,
    pub client: Option<String>,
    pub request_headers: String,
    pub request_body: Option<String>,
    pub response_headers: Option<String>,
    pub response_body: Option<String>,
    pub response_bytes: u64,
    /// Set when the exchange never completed — a refused connection, a timeout, a broken client.
    pub error: Option<String>,
}

/// What the writing thread accepts: rows, and a request to say when it has caught up.
#[derive(Debug)]
enum Message {
    /// Boxed because a row is far larger than the acknowledgement beside it.
    Row(Box<Entry>),
    /// Answered once every row queued before it is written — the writer is FIFO, so that is all
    /// "flushed" can usefully mean.
    Flush(Sender<()>),
}

/// A handle onto the writing thread. Cloning it is how each connection gets one.
#[derive(Debug, Clone)]
pub struct Journal {
    tx: Sender<Message>,
}

impl Journal {
    /// Open the store, ensure the table, and start the writer, which keeps the table within
    /// `retention` from then on.
    ///
    /// # Errors
    /// Fails if the global database cannot be opened or the table cannot be created — both worth
    /// refusing to start over, since a gateway that cannot journal is only a proxy.
    pub fn open(retention: Retention) -> anyhow::Result<Self> {
        let conn = adi_db::Db::open().connect(None)?;
        conn.execute_batch(SCHEMA)?;

        let (tx, rx) = mpsc::channel::<Message>();
        std::thread::Builder::new()
            .name("llm-gateway-journal".into())
            .spawn(move || Writer { conn, retention }.run(&rx, Instant::now))?;

        Ok(Self { tx })
    }

    /// Queue a row. A failure here means the writer is gone, which is worth a line and nothing
    /// more: the exchange it describes has already happened.
    pub fn record(&self, entry: Entry) {
        if self.tx.send(Message::Row(Box::new(entry))).is_err() {
            warn!("the journal writer has stopped; a request went unrecorded");
        }
    }

    /// Block until everything queued so far is on disk, or `timeout` passes.
    ///
    /// Called on the way out: without it, a shutdown that arrives just after a long stream ends
    /// takes that row with it, and the one request most worth having is the last one.
    pub fn flush(&self, timeout: Duration) {
        let (ack, done) = mpsc::channel();
        if self.tx.send(Message::Flush(ack)).is_err() {
            return;
        }
        if let Err(RecvTimeoutError::Timeout) = done.recv_timeout(timeout) {
            warn!("the journal was still writing after {timeout:?}; some rows may be missing");
        }
    }
}

/// What the writing thread owns: the connection, and the limits it prunes the table to.
#[derive(Debug)]
struct Writer {
    conn: rusqlite::Connection,
    retention: Retention,
}

impl Writer {
    /// Serve the queue until every sender is dropped, i.e. until shutdown, with a retention pass
    /// between messages whenever one is due.
    ///
    /// `clock` is [`Instant::now`] everywhere but in the tests, which need time to pass on demand.
    fn run(&self, rx: &Receiver<Message>, clock: impl Fn() -> Instant) {
        // Not at start-up: a gateway that is only up for a moment has no business deleting
        // history on its way through.
        let mut next_pass = clock() + PRUNE_IDLE;
        loop {
            // Asked on every turn, not only when the queue runs dry. Under steady traffic
            // `recv_timeout` never times out, so a pass that waited for a quiet minute would never
            // run during the hours that fill the table fastest.
            if clock() >= next_pass {
                let pause = self.retention_pass(now_ms());
                // Counted from the end of the pass. On a slow disk a pass can outlast its own
                // pause, and one counted from the start would then take the write lock again the
                // moment it let go of it.
                next_pass = clock() + pause;
            }
            match rx.recv_timeout(next_pass.saturating_duration_since(clock())) {
                Ok(Message::Row(entry)) => {
                    if let Err(e) = insert(&self.conn, &entry) {
                        warn!(error = %e, "could not journal a request");
                    }
                }
                Ok(Message::Flush(ack)) => drop(ack.send(())),
                Err(RecvTimeoutError::Timeout) => {}
                Err(RecvTimeoutError::Disconnected) => return,
            }
        }
    }

    /// Run one retention pass and say how long to leave the store alone before the next.
    fn retention_pass(&self, now_ms: u64) -> Duration {
        match prune(&self.conn, now_ms, self.retention, PRUNE_BATCH) {
            Ok(0) => PRUNE_IDLE,
            Ok(deleted) => {
                info!(
                    deleted,
                    max_rows = self.retention.max_rows,
                    max_age_days = self.retention.max_age_days,
                    "retired journal rows past the retention limits"
                );
                if deleted < PRUNE_BATCH {
                    PRUNE_IDLE
                } else {
                    PRUNE_BACKLOG
                }
            }
            Err(e) => {
                warn!(error = %e, "could not prune the journal");
                PRUNE_IDLE
            }
        }
    }
}

/// Delete up to `batch` of the rows `retention` no longer keeps, oldest first, and return how many
/// went. `now_ms` is what an age is measured back from.
///
/// Two statements rather than one `or`, so that each is answered from an index of its own (the
/// `started_at` index, the rowid) whatever a planner would make of the pair: a pass that finds
/// nothing to delete has to cost a seek, not a walk over every row's leaf page.
fn prune(
    conn: &rusqlite::Connection,
    now_ms: u64,
    retention: Retention,
    batch: usize,
) -> rusqlite::Result<usize> {
    let mut deleted = 0;
    if retention.max_age_days > 0 {
        let cutoff = now_ms.saturating_sub(retention.max_age_days.saturating_mul(DAY_MS));
        deleted += conn.execute(
            "delete from llm_gateway_requests where id in (
                select id from llm_gateway_requests
                where started_at < ?1 order by started_at limit ?2
            )",
            params![bindable(cutoff), batch],
        )?;
    }
    if retention.max_rows > 0 && deleted < batch {
        // By distance from the newest id, not by `count(*)`: ids are handed out in order, so the
        // subtraction counts the rows written since for the price of one descent of the table.
        deleted += conn.execute(
            "delete from llm_gateway_requests where id in (
                select id from llm_gateway_requests
                where id <= (select max(id) from llm_gateway_requests) - ?1
                order by id limit ?2
            )",
            params![bindable(retention.max_rows), batch - deleted],
        )?;
    }
    Ok(deleted)
}

/// A `u64` as an SQLite integer. Those are signed, so a value past their range becomes the largest
/// there is, which no id or timestamp in the table reaches either: the statement it is bound into
/// still decides the same way.
fn bindable(value: u64) -> i64 {
    i64::try_from(value).unwrap_or(i64::MAX)
}

fn insert(conn: &rusqlite::Connection, entry: &Entry) -> rusqlite::Result<()> {
    conn.execute(
        "insert into llm_gateway_requests (
            started_at, duration_ms, provider, method, target, upstream, status, model,
            streamed, client, request_headers, request_body, response_headers, response_body,
            response_bytes, error
        ) values (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16)",
        params![
            entry.started_at,
            entry.duration_ms,
            entry.provider,
            entry.method,
            entry.target,
            entry.upstream,
            entry.status,
            entry.model,
            i64::from(entry.streamed),
            entry.client,
            entry.request_headers,
            entry.request_body,
            entry.response_headers,
            entry.response_body,
            entry.response_bytes,
            entry.error,
        ],
    )?;
    Ok(())
}

/// Milliseconds since the epoch — the unit both timestamps in a row are in.
#[must_use]
pub fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| u64::try_from(d.as_millis()).unwrap_or(u64::MAX))
}

/// Headers as a JSON object, with credential values replaced.
///
/// A field repeated across lines (`set-cookie`) keeps the last of them; the journal is a record of
/// what was asked for, not a wire capture.
#[must_use]
pub fn headers_json(headers: &[(String, String)]) -> String {
    let map: serde_json::Map<String, serde_json::Value> = headers
        .iter()
        .map(|(field, value)| {
            let redact = SENSITIVE
                .iter()
                .any(|name| field.eq_ignore_ascii_case(name));
            let value = if redact { REDACTED } else { value.as_str() };
            (field.to_ascii_lowercase(), serde_json::Value::from(value))
        })
        .collect();
    serde_json::Value::Object(map).to_string()
}

/// A body as text for the journal: UTF-8 kept as-is up to `cap`, anything else described.
#[must_use]
pub fn body_text(body: &[u8], cap: usize) -> Option<String> {
    if body.is_empty() {
        return None;
    }
    let Ok(text) = std::str::from_utf8(body) else {
        return Some(format!("<{} bytes, not UTF-8>", body.len()));
    };
    if text.len() <= cap {
        return Some(text.to_string());
    }
    // Cut on a character boundary, not a byte one, or the row is invalid UTF-8 itself.
    let end = (0..=cap).rev().find(|i| text.is_char_boundary(*i))?;
    Some(format!(
        "{}\n<truncated: {} of {} bytes kept>",
        &text[..end],
        end,
        text.len()
    ))
}

/// The `model` and `stream` fields out of a request body, when it is the JSON both the Anthropic
/// and the `OpenAI` wire formats send. Neither is interpreted — they are the two columns worth
/// having in a table somebody will read with `where`.
#[must_use]
pub fn model_and_stream(body: &[u8]) -> (Option<String>, bool) {
    let Ok(value) = serde_json::from_slice::<serde_json::Value>(body) else {
        return (None, false);
    };
    let model = value
        .get("model")
        .and_then(|m| m.as_str())
        .map(ToString::to_string);
    let stream = value
        .get("stream")
        .and_then(serde_json::Value::as_bool)
        .unwrap_or(false);
    (model, stream)
}

#[cfg(test)]
mod tests {
    use std::cell::Cell;

    use super::*;

    /// The moment the age limit is measured back from: far enough into the epoch that forty days
    /// earlier is still a timestamp.
    const NOW: u64 = 100 * DAY_MS;

    fn store() -> rusqlite::Connection {
        let conn = rusqlite::Connection::open_in_memory().unwrap();
        conn.execute_batch(SCHEMA).unwrap();
        conn
    }

    /// One row per timestamp, written the way the gateway writes them, so ids count up from the
    /// last one in the table.
    fn seed(conn: &rusqlite::Connection, started: impl IntoIterator<Item = u64>) {
        for started_at in started {
            let entry = Entry {
                started_at,
                ..Entry::default()
            };
            insert(conn, &entry).unwrap();
        }
    }

    fn ids(conn: &rusqlite::Connection) -> Vec<i64> {
        conn.prepare("select id from llm_gateway_requests order by id")
            .unwrap()
            .query_map([], |row| row.get(0))
            .unwrap()
            .map(Result::unwrap)
            .collect()
    }

    /// Ids 1 to 20: the first three started forty days before [`NOW`], the fourth thirty days
    /// before it to the millisecond, the rest that day.
    fn twenty_rows() -> rusqlite::Connection {
        let conn = store();
        seed(&conn, [NOW - 40 * DAY_MS; 3]);
        seed(&conn, [NOW - 30 * DAY_MS]);
        seed(&conn, [NOW; 16]);
        conn
    }

    /// A writer over an empty store that keeps the newest ten rows, whatever their age.
    fn ten_row_writer() -> Writer {
        Writer {
            conn: store(),
            retention: Retention {
                max_rows: 10,
                max_age_days: 0,
            },
        }
    }

    /// A clock that has moved on an hour every time it is read, so a pass is always due.
    fn an_hour_a_look() -> impl Fn() -> Instant {
        let now = Cell::new(Instant::now());
        move || {
            now.set(now.get() + Duration::from_secs(3600));
            now.get()
        }
    }

    #[test]
    fn a_row_past_the_age_limit_is_retired_and_one_exactly_at_it_is_not() {
        let conn = twenty_rows();
        let limits = Retention {
            max_rows: 0,
            max_age_days: 30,
        };
        assert_eq!(prune(&conn, NOW, limits, 100).unwrap(), 3);
        assert_eq!(ids(&conn), (4..=20).collect::<Vec<i64>>());
    }

    #[test]
    fn only_the_newest_rows_survive_the_row_limit() {
        let conn = twenty_rows();
        let limits = Retention {
            max_rows: 5,
            max_age_days: 0,
        };
        assert_eq!(prune(&conn, NOW, limits, 100).unwrap(), 15);
        assert_eq!(ids(&conn), (16..=20).collect::<Vec<i64>>());
        assert_eq!(prune(&conn, NOW, limits, 100).unwrap(), 0);
    }

    #[test]
    fn one_pass_deletes_no_more_than_its_batch_whichever_limit_the_rows_are_past() {
        let conn = twenty_rows();
        let limits = Retention {
            max_rows: 5,
            max_age_days: 30,
        };
        // Three rows are past the age limit and twelve more past the row limit: the batch is one
        // budget across both, spent on the oldest.
        assert_eq!(prune(&conn, NOW, limits, 4).unwrap(), 4);
        assert_eq!(ids(&conn), (5..=20).collect::<Vec<i64>>());
    }

    #[test]
    fn a_limit_of_zero_is_no_limit() {
        let conn = twenty_rows();
        let off = Retention {
            max_rows: 0,
            max_age_days: 0,
        };
        let ten_years_on = NOW + 3650 * DAY_MS;
        assert_eq!(prune(&conn, ten_years_on, off, 100).unwrap(), 0);
        assert_eq!(ids(&conn).len(), 20);
    }

    #[test]
    fn a_limit_no_journal_can_reach_deletes_nothing_rather_than_failing() {
        let conn = twenty_rows();
        let limits = Retention {
            max_rows: u64::MAX,
            max_age_days: u64::MAX,
        };
        assert_eq!(prune(&conn, NOW, limits, 100).unwrap(), 0);
        assert_eq!(ids(&conn).len(), 20);
    }

    #[test]
    fn an_empty_journal_has_nothing_to_retire() {
        let limits = Retention {
            max_rows: 5,
            max_age_days: 30,
        };
        assert_eq!(prune(&store(), NOW, limits, 100).unwrap(), 0);
    }

    #[test]
    fn a_pass_that_used_its_whole_batch_is_followed_up_sooner_than_one_that_did_not() {
        let writer = ten_row_writer();
        seed(&writer.conn, vec![NOW; PRUNE_BATCH + 50]);

        assert_eq!(writer.retention_pass(NOW), PRUNE_BACKLOG);
        assert_eq!(writer.retention_pass(NOW), PRUNE_IDLE);
        assert_eq!(ids(&writer.conn).len(), 10);
        assert_eq!(writer.retention_pass(NOW), PRUNE_IDLE);
    }

    #[test]
    fn a_pass_that_fails_is_tried_again_at_the_idle_pace() {
        let writer = ten_row_writer();
        writer
            .conn
            .execute_batch("drop table llm_gateway_requests")
            .unwrap();
        assert_eq!(writer.retention_pass(NOW), PRUNE_IDLE);
    }

    #[test]
    fn a_writer_stopped_inside_its_first_interval_wrote_its_queue_and_deleted_nothing() {
        let writer = Writer {
            conn: store(),
            retention: Retention {
                max_rows: 1,
                max_age_days: 1,
            },
        };
        // Five rows that both limits would retire on the first pass.
        seed(&writer.conn, [0; 5]);

        let (tx, rx) = mpsc::channel();
        let (ack, flushed) = mpsc::channel();
        tx.send(Message::Row(Box::default())).unwrap();
        tx.send(Message::Flush(ack)).unwrap();
        drop(tx);

        // A clock that never moves: the first interval never ends.
        let start = Instant::now();
        writer.run(&rx, || start);

        assert_eq!(ids(&writer.conn), [1, 2, 3, 4, 5, 6]);
        assert!(flushed.try_recv().is_ok(), "the flush went unanswered");
    }

    #[test]
    fn retention_keeps_pace_while_requests_never_stop_arriving() {
        let writer = ten_row_writer();
        seed(&writer.conn, vec![NOW; 250]);

        // Three requests queued ahead of shutdown: the writer never once finds its queue empty,
        // which is what steady traffic looks like from inside the loop.
        let (tx, rx) = mpsc::channel();
        for _ in 0..3 {
            tx.send(Message::Row(Box::default())).unwrap();
        }
        drop(tx);

        writer.run(&rx, an_hour_a_look());

        // Three passes between the three inserts cleared the backlog, and a fourth retired the
        // one row the last insert pushed past the limit.
        assert_eq!(ids(&writer.conn), (244..=253).collect::<Vec<i64>>());
    }

    #[test]
    fn a_gateway_nobody_is_calling_still_works_through_its_backlog() {
        let writer = ten_row_writer();
        seed(&writer.conn, vec![NOW; 250]);

        // Nothing is ever queued, and the gateway shuts down at its thirtieth look at the clock:
        // many more turns of the loop than the three passes this backlog needs.
        let (tx, rx) = mpsc::channel::<Message>();
        let tx = Cell::new(Some(tx));
        let looks = Cell::new(0);
        let clock = an_hour_a_look();
        writer.run(&rx, || {
            looks.set(looks.get() + 1);
            if looks.get() == 30 {
                drop(tx.take());
            }
            clock()
        });

        assert_eq!(ids(&writer.conn), (241..=250).collect::<Vec<i64>>());
    }

    #[test]
    fn credentials_are_recorded_as_present_and_not_as_values() {
        let headers = vec![
            ("X-Api-Key".to_string(), "sk-secret".to_string()),
            ("Content-Type".to_string(), "application/json".to_string()),
        ];
        let json = headers_json(&headers);
        assert!(json.contains("<redacted>"), "{json}");
        assert!(!json.contains("sk-secret"), "{json}");
        assert!(json.contains("application/json"), "{json}");
    }

    #[test]
    fn a_long_body_is_cut_on_a_character_boundary_and_says_so() {
        let body = "é".repeat(100);
        let text = body_text(body.as_bytes(), 33).unwrap();
        assert!(text.contains("<truncated: 32 of 200 bytes kept>"), "{text}");
        assert!(text.starts_with("éé"), "{text}");
    }

    #[test]
    fn reads_model_and_stream_off_either_wire_format() {
        let (model, stream) =
            model_and_stream(br#"{"model":"claude-opus-5","stream":true,"messages":[]}"#);
        assert_eq!(model.as_deref(), Some("claude-opus-5"));
        assert!(stream);
        assert_eq!(model_and_stream(b"not json"), (None, false));
    }
}
