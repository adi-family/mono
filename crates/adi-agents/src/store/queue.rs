//! What is waiting to be said next: the `queue` table, one row per message, oldest first by `seq`.
//!
//! One turn runs at a time, so anything said while a session is still answering waits here. Stored
//! rather than held in the browser, and for the same reason the record is: you can queue three
//! things, close the tab, and come back to find them answered.
//!
//! Nothing here knows whether a turn is running — that is the runner's question. The store only
//! keeps the line and hands out its head when asked.
//!
//! # Two things take from it, and one of them is a live turn
//!
//! Waiting for the answer to land is the floor, not the rule. An engine that drives its own loop
//! can take the next message *while it is still working* — [`take_as_turn`] is that door. The other
//! is the start of the turn after it, [`begin_turn`](super::SessionStore::begin_turn). Both remove
//! the message and write it into the transcript in one transaction: a message that has left the
//! queue but never reached the transcript is a message nobody will ever answer.
//!
//! The first is also a door only [`QueueMode::Asap`] gets to use. A
//! [`Regular`](QueueMode::Regular) message means "when the chat ends", so [`take_as_turn`] answers
//! only from the asap messages and leaves every regular one exactly where it was — the next turn is
//! what eventually gets to them, in the same `seq` order they were typed in.
//!
//! # A finished turn takes the whole line, not its head
//!
//! Three things typed while an answer was being written are three parts of one thought, and a
//! queue that handed them out one per turn had the agent act on the first before it had read the
//! third — then answer the second against work the third was about to withdraw. So the turn that
//! starts when one ends is given everything that was waiting ([`take_batch`]), up to a size an
//! engine can be handed in one piece ([`BATCH_BYTES`]).
//!
//! [`dequeue`] and [`dequeue_batch`] remove and nothing more. They are for a caller that does
//! something else with a message than ask it.
//!
//! # The lock is the database's now
//!
//! Every edit below is a read-modify-write, and the callers are concurrent by construction: an app
//! server answering requests in parallel, an open chat polling twice a second, and a CLI in another
//! process entirely. This used to be guarded by a process-global `Mutex`, which covered the first
//! two and did nothing whatever about the third — two processes could each read the head, each act
//! on it, and the same message be asked twice. A transaction covers all three, because the lock is
//! held by the file rather than by one process's memory.

use rusqlite::{Connection, OptionalExtension};
use serde::{Deserialize, Serialize};

use crate::error::Result;
use crate::marker::Marker;

use super::attachments::Attachment;
use super::db::sql_err;

/// When a queued message should be heard.
///
/// `Asap` is the default for user replies: heard at the earliest point the turn *in progress* can
/// hear anything at all, which for `harness:adi` is the top of its next round
/// (`crate::backends::harness::adi_loop::take_queued`) — a model call and the tool calls it asked
/// for, not a whole answer. `Regular` waits for the turn in flight to end and starts the next one
/// (`Agents::advance_queue`), which is what platform deliveries (awaits, goals, question defaults)
/// and legacy `NULL` queue rows use.
///
/// **Not every backend has a door that early.** `harness:claude-sdk` is a vendor CLI running its
/// own loop, and `process:*` hands a message to a spawned child once and never speaks to it
/// again — neither can be interrupted mid-turn by anything on this side. An `Asap` message queued
/// behind one of those is simply heard when the run ends, same as a `Regular` one would be: this
/// is a request to overtake the queue, not a promise every engine can keep.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum QueueMode {
    #[default]
    Regular,
    Asap,
}

/// A message waiting its turn: what was typed, whatever was attached to it, and when it wants to
/// be heard.
///
/// A struct rather than a bare string because the images have to wait *with* the message. Queue
/// the text alone and a screenshot pasted alongside it either arrives on the wrong turn or does
/// not arrive at all — and the person who attached it has already watched it appear in their own
/// bubble.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct QueuedMessage {
    pub text: String,
    pub images: Vec<Attachment>,
    /// What the platform stamped on it, waiting here with the words for the same reason the images
    /// do: a message queued behind an answer is asked minutes later, and by then nothing else
    /// remembers that a peer sent it.
    pub markers: Vec<Marker>,
    pub mode: QueueMode,
}

impl QueuedMessage {
    /// A message with nothing attached — what almost every queued message is.
    #[must_use]
    pub fn text(text: impl Into<String>) -> Self {
        Self {
            text: text.into(),
            images: Vec::new(),
            markers: Vec::new(),
            mode: QueueMode::Regular,
        }
    }
}

/// Put `message` at the back of the line, returning the `seq` of its row and its **1-based** place
/// in the line.
///
/// One-based because the number is shown to the person who typed it: the message just queued is
/// "1st in line", and an empty queue that now holds one entry answers `1`.
///
/// # Errors
/// Returns the database error. A message that could not be written down was not queued, and the
/// sender has to hear that rather than wait for an answer that will never come.
pub(super) fn enqueue(
    conn: &Connection,
    agent: &str,
    id: &str,
    message: &QueuedMessage,
) -> Result<(i64, usize)> {
    let tx = conn
        .unchecked_transaction()
        .map_err(|e| sql_err("queue a message in", e))?;
    let row = insert(&tx, agent, id, message)?;
    tx.commit().map_err(|e| sql_err("queue a message in", e))?;
    Ok(row)
}

/// The body of [`enqueue`], inside a transaction the caller owns and commits.
///
/// # Errors
/// Returns the database error.
pub(super) fn insert(
    tx: &Connection,
    agent: &str,
    id: &str,
    message: &QueuedMessage,
) -> Result<(i64, usize)> {
    let seq: i64 = tx
        .query_row(
            "SELECT COALESCE(MAX(seq), -1) + 1 FROM queue WHERE agent = ?1 AND session = ?2",
            [agent, id],
            |row| row.get(0),
        )
        .map_err(|e| sql_err("queue a message in", e))?;
    tx.execute(
        "INSERT INTO queue (agent, session, seq, message, images, marker, mode)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
        rusqlite::params![
            agent,
            id,
            seq,
            message.text,
            encode(&message.images),
            encode_markers(&message.markers),
            encode_mode(message.mode),
        ],
    )
    .map_err(|e| sql_err("queue a message in", e))?;
    let place: i64 = tx
        .query_row(
            "SELECT COUNT(*) FROM queue WHERE agent = ?1 AND session = ?2",
            [agent, id],
            |row| row.get(0),
        )
        .map_err(|e| sql_err("queue a message in", e))?;
    Ok((seq, usize::try_from(place).unwrap_or(0)))
}

/// Take the head of the line, or `None` when nothing is waiting.
///
/// The removal is committed *before* the message is handed back, so the caller holds the only copy
/// there is. To ask it, start a turn with [`begin_turn`](super::SessionStore::begin_turn) instead.
///
/// # Errors
/// Returns the database error, with the queue left as it was — the caller must not act on a
/// message whose removal was not recorded, or somebody else acts on it too.
pub(super) fn dequeue(conn: &Connection, agent: &str, id: &str) -> Result<Option<QueuedMessage>> {
    let tx = conn
        .unchecked_transaction()
        .map_err(|e| sql_err("take from the queue of", e))?;
    let Some(message) = take_head(&tx, agent, id, false)? else {
        return Ok(None);
    };
    tx.commit()
        .map_err(|e| sql_err("take from the queue of", e))?;
    Ok(Some(message))
}

/// How much queued text one turn is handed at once, in bytes.
///
/// The ceiling is not about the model. Every engine but the adi loop is handed its message as one
/// argument on a command line, and Linux caps a single argument at 128 KiB (`MAX_ARG_STRLEN`) — a
/// spawn over it fails with `E2BIG` before the engine has read a word. Half of that leaves room
/// for what is added on the way out: the tags, the attachment paths, the envelope a batch travels
/// in. Messages past the budget are not lost and not refused; they stay queued and are the next
/// turn's batch.
pub const BATCH_BYTES: usize = 64 * 1024;

/// What one attachment costs the budget: a line naming where its bytes are on disk.
const ATTACHMENT_WEIGHT: usize = 320;
/// What one marker costs it: a tag, with a node name and a user in it at worst.
const MARKER_WEIGHT: usize = 160;
/// What every message costs it besides its own words: the block it is wrapped in.
const MESSAGE_WEIGHT: usize = 48;

/// Roughly what `message` weighs once an engine is handed it — an estimate on the generous side,
/// because the only thing it decides is where a batch stops.
fn weight(message: &QueuedMessage) -> usize {
    message.text.len()
        + message.images.len() * ATTACHMENT_WEIGHT
        + message.markers.len() * MARKER_WEIGHT
        + MESSAGE_WEIGHT
}

/// [`take_batch`], in a transaction of its own: either every message handed back has left the
/// queue, or none has. As with [`dequeue`], the caller then holds the only copies there are.
///
/// # Errors
/// Returns the database error, with the queue left as it was.
pub(super) fn dequeue_batch(
    conn: &Connection,
    agent: &str,
    id: &str,
    budget: usize,
) -> Result<Vec<QueuedMessage>> {
    let tx = conn
        .unchecked_transaction()
        .map_err(|e| sql_err("take from the queue of", e))?;
    let taken = take_batch(&tx, agent, id, budget)?;
    if taken.is_empty() {
        return Ok(taken);
    }
    tx.commit()
        .map_err(|e| sql_err("take from the queue of", e))?;
    Ok(taken)
}

/// Remove everything waiting, oldest first, as far as `budget` bytes go, and hand it back — what a
/// turn that has just ended is asked next — inside a transaction the caller owns and commits. Empty
/// when nothing is waiting.
///
/// **The head is always taken**, whatever it weighs: a message too big for the budget on its own
/// was going to be sent alone anyway, and a budget that could refuse it would leave it at the head
/// of its queue for ever. Past the head, the batch stops at the first message that would not fit —
/// never skipping over it to a smaller one behind, because the order they were typed in is the
/// order they have to be read in.
///
/// # Errors
/// Returns the database error.
pub(super) fn take_batch(
    tx: &Connection,
    agent: &str,
    id: &str,
    budget: usize,
) -> Result<Vec<QueuedMessage>> {
    let mut taken: Vec<QueuedMessage> = Vec::new();
    let mut spent = 0_usize;
    while let Some((seq, message)) = peek_head(tx, agent, id, false)? {
        let cost = weight(&message);
        if !taken.is_empty() && spent.saturating_add(cost) > budget {
            break;
        }
        remove(tx, agent, id, seq)?;
        spent = spent.saturating_add(cost);
        taken.push(message);
    }
    Ok(taken)
}

/// Take the oldest **asap** message and record it as a question in the same breath, returning what
/// was taken. `None` when nothing asap is waiting — a queue holding nothing but regular messages
/// is left entirely alone, because a regular message means "when the chat ends" and this is
/// called only while it hasn't.
///
/// For an engine that can hear a new message mid-answer: it is already inside a turn, so there is no
/// launch to hang the message on and nothing else will write it down. Pop and append therefore
/// commit together — either the message is out of the queue *and* in the transcript, or it is still
/// in the queue and gets offered again on the next round.
///
/// # Errors
/// Returns the database error, and [`Error::NotFound`](crate::error::Error::NotFound) when the
/// session has been deleted out from under the turn. Nothing is committed in either case, so the
/// message stays where it was.
pub(super) fn take_as_turn(
    conn: &Connection,
    agent: &str,
    id: &str,
) -> Result<Option<QueuedMessage>> {
    let tx = conn
        .unchecked_transaction()
        .map_err(|e| sql_err("take from the queue of", e))?;
    let Some(message) = take_head(&tx, agent, id, true)? else {
        return Ok(None);
    };
    record_as_turn(&tx, agent, id, &message)?;
    tx.commit()
        .map_err(|e| sql_err("take from the queue of", e))?;
    Ok(Some(message))
}

/// Write `message` into the transcript as the question it is, inside a transaction the caller owns
/// and commits.
///
/// # Errors
/// Returns the database error, and [`Error::NotFound`](crate::error::Error::NotFound) when the
/// session is gone.
pub(super) fn record_as_turn(
    tx: &Connection,
    agent: &str,
    id: &str,
    message: &QueuedMessage,
) -> Result<()> {
    let mut turn = super::transcript::user_turn_with(&message.text, message.images.clone());
    turn.markers.clone_from(&message.markers);
    super::transcript::insert(tx, agent, id, turn)
}

/// Remove the oldest message and hand it back, inside a transaction the caller owns and commits —
/// what both ways of taking one are built from. `None` when the line — or, with `only_asap`, its
/// asap messages — is empty.
///
/// `only_asap` is the whole difference between the two doors: [`dequeue`]'s plain head answers
/// whatever is oldest, whichever mode it was queued in, because a turn has just ended and every
/// message queued behind it is due; [`take_as_turn`]'s mid-turn door must not touch a regular
/// message at all, because "regular" means it is waiting for exactly that ending.
fn take_head(
    tx: &Connection,
    agent: &str,
    id: &str,
    only_asap: bool,
) -> Result<Option<QueuedMessage>> {
    let Some((seq, message)) = peek_head(tx, agent, id, only_asap)? else {
        return Ok(None);
    };
    remove(tx, agent, id, seq)?;
    Ok(Some(message))
}

/// The oldest message and the `seq` it sits at, left where it is — the half of [`take_head`] a
/// batch needs on its own, because it has to weigh a message before deciding to take it.
fn peek_head(
    tx: &Connection,
    agent: &str,
    id: &str,
    only_asap: bool,
) -> Result<Option<(i64, QueuedMessage)>> {
    let sql = if only_asap {
        "SELECT seq, message, images, marker, mode FROM queue
         WHERE agent = ?1 AND session = ?2 AND mode = 'asap'
         ORDER BY seq LIMIT 1"
    } else {
        "SELECT seq, message, images, marker, mode FROM queue
         WHERE agent = ?1 AND session = ?2
         ORDER BY seq LIMIT 1"
    };
    let head: Option<(i64, String, Option<String>, Option<String>, Option<String>)> = tx
        .query_row(sql, [agent, id], |row| {
            Ok((
                row.get(0)?,
                row.get(1)?,
                row.get(2)?,
                row.get(3)?,
                row.get(4)?,
            ))
        })
        .optional()
        .map_err(|e| sql_err("take from the queue of", e))?;
    Ok(head.map(|(seq, text, images, marker, mode)| {
        (
            seq,
            QueuedMessage {
                text,
                images: decode(images.as_deref()),
                markers: decode_markers(marker.as_deref()),
                mode: decode_mode(mode.as_deref()),
            },
        )
    }))
}

/// Drop the message at `seq`, inside the caller's transaction.
fn remove(tx: &Connection, agent: &str, id: &str, seq: i64) -> Result<()> {
    tx.execute(
        "DELETE FROM queue WHERE agent = ?1 AND session = ?2 AND seq = ?3",
        rusqlite::params![agent, id, seq],
    )
    .map_err(|e| sql_err("take from the queue of", e))?;
    Ok(())
}

/// Take back the row that [`enqueue`] put at `seq`, unless it has left the queue already.
///
/// The numbering starts over once a queue is empty, so by now the same `seq` can be what somebody
/// typed after a Stop. That is why the row has to have the same words as well.
///
/// # Errors
/// Returns the database error.
pub(super) fn take_back(
    conn: &Connection,
    agent: &str,
    id: &str,
    seq: i64,
    text: &str,
) -> Result<()> {
    conn.execute(
        "DELETE FROM queue WHERE agent = ?1 AND session = ?2 AND seq = ?3 AND message = ?4",
        rusqlite::params![agent, id, seq, text],
    )
    .map_err(|e| sql_err("drop a queued message from", e))?;
    Ok(())
}

/// How many messages are waiting.
pub(super) fn len(conn: &Connection, agent: &str, id: &str) -> usize {
    conn.query_row(
        "SELECT COUNT(*) FROM queue WHERE agent = ?1 AND session = ?2",
        [agent, id],
        |row| row.get::<_, i64>(0),
    )
    .map(|n| usize::try_from(n).unwrap_or(0))
    .unwrap_or(0)
}

/// The messages waiting their turn, oldest first.
pub(super) fn load(conn: &Connection, agent: &str, id: &str) -> Vec<QueuedMessage> {
    let Ok(mut stmt) = conn.prepare_cached(
        "SELECT message, images, marker, mode FROM queue
         WHERE agent = ?1 AND session = ?2 ORDER BY seq",
    ) else {
        return Vec::new();
    };
    stmt.query_map([agent, id], |row| {
        Ok(QueuedMessage {
            text: row.get(0)?,
            images: decode(row.get::<_, Option<String>>(1)?.as_deref()),
            markers: decode_markers(row.get::<_, Option<String>>(2)?.as_deref()),
            mode: decode_mode(row.get::<_, Option<String>>(3)?.as_deref()),
        })
    })
    .map(|rows| rows.flatten().collect())
    .unwrap_or_default()
}

/// The attachments column, as it is written. `NULL` for a message with none — the column was added
/// to a table that already had rows in it, and every one of those predates images.
fn encode(images: &[Attachment]) -> Option<String> {
    (!images.is_empty()).then(|| serde_json::to_string(images).unwrap_or_default())
}

/// The attachments column, as it is read. Unparseable is the same as absent: the queue's job is to
/// deliver the message, and a row whose images cannot be decoded still has words worth asking.
fn decode(json: Option<&str>) -> Vec<Attachment> {
    json.and_then(|raw| serde_json::from_str(raw).ok())
        .unwrap_or_default()
}

/// The marker column, as it is written. `NULL` for the messages nobody stamped, which is most of
/// them — and all of them on a machine paired with nobody.
fn encode_markers(markers: &[Marker]) -> Option<String> {
    (!markers.is_empty()).then(|| serde_json::to_string(markers).unwrap_or_default())
}

/// The marker column, as it is read. Unparseable reads as unstamped, on the same rule the images
/// keep: a row whose marker cannot be decoded still has words worth asking.
fn decode_markers(json: Option<&str>) -> Vec<Marker> {
    json.and_then(|raw| serde_json::from_str(raw).ok())
        .unwrap_or_default()
}

/// The mode column, as it is written — spelled out for every message this build ever queues, so
/// `NULL` only ever means one thing: a row filed before this column existed.
fn encode_mode(mode: QueueMode) -> &'static str {
    match mode {
        QueueMode::Regular => "regular",
        QueueMode::Asap => "asap",
    }
}

/// The mode column, as it is read. `NULL` and anything this build does not recognize both read as
/// `Regular` — the same forgiving rule the images and marker columns keep, and the one that lets a
/// message queued before this column existed go on meaning what it always meant: heard when the
/// chat ends.
fn decode_mode(value: Option<&str>) -> QueueMode {
    match value {
        Some("asap") => QueueMode::Asap,
        _ => QueueMode::Regular,
    }
}

/// Drop the message at `index` (0-based, in the order they will be asked), for something you have
/// thought better of. Returns whether there was one there to drop — an index past the end is a
/// stale click, not an error.
///
/// # Errors
/// Returns the database error.
pub(super) fn unqueue(conn: &Connection, agent: &str, id: &str, index: usize) -> Result<bool> {
    let tx = conn
        .unchecked_transaction()
        .map_err(|e| sql_err("drop a queued message from", e))?;
    // By position rather than by `seq`: the caller counted rows in a view, and gaps left by earlier
    // removals mean the two stopped agreeing long ago.
    let seq: Option<i64> = tx
        .query_row(
            "SELECT seq FROM queue WHERE agent = ?1 AND session = ?2
             ORDER BY seq LIMIT 1 OFFSET ?3",
            rusqlite::params![agent, id, i64::try_from(index).unwrap_or(i64::MAX)],
            |row| row.get(0),
        )
        .optional()
        .map_err(|e| sql_err("drop a queued message from", e))?;
    let Some(seq) = seq else {
        return Ok(false);
    };
    tx.execute(
        "DELETE FROM queue WHERE agent = ?1 AND session = ?2 AND seq = ?3",
        rusqlite::params![agent, id, seq],
    )
    .map_err(|e| sql_err("drop a queued message from", e))?;
    tx.commit()
        .map_err(|e| sql_err("drop a queued message from", e))?;
    Ok(true)
}

/// Forget everything waiting — what stopping the current answer does. A queued message was written
/// expecting the answer you just cut short, so it goes with it.
///
/// # Errors
/// Returns the database error.
pub(super) fn clear(conn: &Connection, agent: &str, id: &str) -> Result<()> {
    conn.execute(
        "DELETE FROM queue WHERE agent = ?1 AND session = ?2",
        [agent, id],
    )
    .map_err(|e| sql_err("clear the queue of", e))?;
    Ok(())
}
