//! One SQLite file per base, holding the whole of `graph.sql`.
//!
//! Shaped after `adi-knowledge`'s sqlite backend — the same pragmas, the same
//! `Mutex<Connection>`, the same "schema is a const applied on open" — but deliberately **not**
//! behind a provider trait the way that crate's storage is. There, the trait earns its keep
//! because a base is a bag of notes and a hosted vector store could hold one just as well. Here
//! the schema *is* the design: the version counter, the edge stamp, and a recursive CTE that
//! answers transitive staleness in one query are what the whole thing is for, and a trait over
//! them would be thirty methods with one implementation and no second one in sight.
//!
//! Every SQL statement in this crate lives in this file, so the shape of the data has one place
//! to be read.

use std::collections::{BTreeMap, BTreeSet};
use std::path::Path;
use std::sync::Mutex;

use rusqlite::{Connection, OptionalExtension, Transaction, params};

use crate::error::{Error, Result};
use crate::model::{Committed, Event, Fact, Neighbour, Pending, Stale, Truncation, Verdict};

/// The file a base's facts live in, inside the base directory.
pub(crate) const DB_FILE: &str = "facts.db";

/// The same settings the rest of the platform's SQLite uses, for the same reason: agents, their
/// tools, and a person at the terminal reach one base at once. `busy_timeout` is set first
/// deliberately — setting `journal_mode` takes a lock, and on a connection with no timeout yet
/// that fails outright when another process is mid-write.
const PRAGMAS: &str = "\
    pragma busy_timeout = 5000;\n\
    pragma journal_mode = WAL;\n\
    pragma foreign_keys = ON;\n\
    pragma synchronous = NORMAL;\n";

const SCHEMA: &str = include_str!("graph.sql");

/// A base's facts, its graph, and its staged transactions.
#[derive(Debug)]
pub(crate) struct Db {
    conn: Mutex<Connection>,
}

/// A candidate pair, before anybody has looked at it.
#[derive(Debug, Clone)]
pub(crate) struct Candidate {
    pub new_seq: i64,
    pub base_id: Option<String>,
    pub base_seq: Option<i64>,
    pub strength: f32,
    pub kind: String,
    pub why: String,
}

impl Db {
    /// Open (creating and migrating if needed) the base at `path`.
    pub(crate) fn open(path: &Path) -> Result<Self> {
        let mut conn = Connection::open(path)?;
        conn.execute_batch(PRAGMAS)?;
        conn.execute_batch(SCHEMA)?;
        migrate(&mut conn)?;
        // Every transaction on this connection writes, and most of them read before they do.
        // Take the write lock at `begin`, where SQLite still waits out `busy_timeout` for it: a
        // deferred transaction that has already read gets BUSY at once when another connection
        // is writing or has committed since that read.
        conn.set_transaction_behavior(rusqlite::TransactionBehavior::Immediate);
        Ok(Self {
            conn: Mutex::new(conn),
        })
    }

    fn conn(&self) -> Result<std::sync::MutexGuard<'_, Connection>> {
        self.conn
            .lock()
            .map_err(|e| Error::Backend(format!("fact base lock poisoned: {e}")))
    }

    // ------------------------------------------------------------------ nodes

    /// Every node, with the provenance a classifier needs to read it.
    ///
    /// Every kind, not only `fact`. A derived artifact is a node, so a new fact is checked
    /// against it too; that is how "we can support China" surfaced against a plan that said
    /// "skip China for now" (`CLI.md`).
    ///
    /// Read through `facts_v` rather than `nodes`, so the author and creator come back as names
    /// rather than as the integers they are interned to.
    pub(crate) fn nodes(&self) -> Result<Vec<Fact>> {
        let conn = self.conn()?;
        let mut stmt = conn.prepare(
            "select id, fact, author, creator, version, updated_at, kind from facts_v order by id",
        )?;
        let rows = stmt.query_map([], row_to_fact)?;
        Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
    }

    /// Every fact in the base, most recently touched first.
    ///
    /// What `facts list` prints. Separate from [`nodes`](Self::nodes) because it is a person's
    /// question rather than the pair scan's: newest first is the order somebody reading wants,
    /// and a cap keeps a large base from filling a terminal.
    pub(crate) fn list(&self, limit: usize) -> Result<Vec<Fact>> {
        let conn = self.conn()?;
        let mut stmt = conn.prepare(
            "select id, fact, author, creator, version, updated_at, kind from facts_v
             order by updated_at desc, id limit ?1",
        )?;
        let rows = stmt.query_map(
            params![i64::try_from(limit).unwrap_or(i64::MAX)],
            row_to_fact,
        )?;
        Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
    }

    /// One fact as it stands, with the identities spelled back out.
    pub(crate) fn fact(&self, id: &str) -> Result<Option<Fact>> {
        let conn = self.conn()?;
        Ok(conn
            .prepare("select id, fact, author, creator, version, updated_at, kind from facts_v where id = ?1")?
            .query_row(params![id], row_to_fact)
            .optional()?)
    }

    // ------------------------------------------------------------------ graph

    /// Everything out of date, and what changed under it. Shallowest first.
    pub(crate) fn stale(&self) -> Result<Vec<Stale>> {
        let conn = self.conn()?;
        let mut stmt = conn.prepare(
            "select s.id, n.fact, s.root_cause, s.depth
             from stale s join nodes n on n.id = s.id
             order by s.depth, s.id",
        )?;
        let rows = stmt.query_map([], |r| {
            Ok(Stale {
                id: r.get(0)?,
                fact: r.get(1)?,
                root_cause: r.get(2)?,
                depth: r.get(3)?,
            })
        })?;
        Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
    }

    /// A derived node was regenerated: bring its incoming edges up to its sources' versions,
    /// then bump its own so anything built on *it* goes stale in turn.
    pub(crate) fn refresh(&self, id: &str) -> Result<()> {
        let mut conn = self.conn()?;
        let tx = conn.transaction()?;
        if node_version(&tx, id)?.is_none() {
            return Err(Error::NoSuchFact(id.to_string()));
        }
        let sources: Vec<String> = {
            let mut stmt = tx.prepare("select src from edges where dst = ?1")?;
            let rows = stmt.query_map(params![id], |r| r.get(0))?;
            rows.collect::<rusqlite::Result<Vec<_>>>()?
        };
        for source in &sources {
            let version = node_version(&tx, source)?.unwrap_or(1);
            tx.execute(
                "update edges set src_version = ?1 where src = ?2 and dst = ?3",
                params![version, source, id],
            )?;
        }
        bump(&tx, id)?;
        tx.commit()?;
        Ok(())
    }

    // ---------------------------------------------------------------- vectors

    /// The cached vector for a node, if **this** model made it.
    ///
    /// A row from another model is treated as absent rather than returned. Facts are embedded by
    /// `nomic-embed-text` and the code index by a candle model; comparing across two vector
    /// spaces produces plausible-looking rankings and no error anywhere.
    ///
    /// `dims` is checked against the blob it was stored with rather than against the embedder's
    /// declared width — the model's name already fixes the space, and validating a row against
    /// itself catches a truncated blob without making the check depend on an
    /// [`Embedder::dimensions`](adi_indexer::embed::Embedder::dimensions) that a swapped model
    /// would make wrong.
    pub(crate) fn cached_vector(&self, id: &str, model: &str) -> Result<Option<Vec<f32>>> {
        let conn = self.conn()?;
        let row: Option<(String, i64, Vec<u8>)> = conn
            .prepare("select model, dims, vec from vectors where id = ?1")?
            .query_row(params![id], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
            .optional()?;
        Ok(row
            .filter(|(m, _, _)| m == model)
            .map(|(_, dims, blob)| (dims, adi_knowledge::backend::decode_vector(&blob)))
            .filter(|(dims, vector)| usize::try_from(*dims).unwrap_or(0) == vector.len())
            .map(|(_, vector)| vector))
    }

    /// Cache the vector that `model` made of `fact`, and say whether that was still the sentence of
    /// this node.
    ///
    /// Nothing is locked while the model works. A `commit` that gives the node another sentence in
    /// that time throws its vector away, and this must not put one of the old sentence in the free
    /// place: no reader could tell it from the right one.
    pub(crate) fn store_vector(
        &self,
        id: &str,
        fact: &str,
        model: &str,
        vector: &[f32],
    ) -> Result<bool> {
        let conn = self.conn()?;
        let stored = conn.execute(
            "insert or replace into vectors (id, model, dims, vec)
             select id, ?3, ?4, ?5 from nodes where id = ?1 and fact = ?2",
            params![
                id,
                fact,
                model,
                i64::try_from(vector.len()).unwrap_or(0),
                adi_knowledge::backend::encode_vector(vector)
            ],
        )?;
        Ok(stored > 0)
    }

    /// Cheap SQL summary of stored vectors: total fact nodes and `(model, count)` pairs.
    pub(crate) fn vector_summary(&self) -> Result<(usize, Vec<(String, usize)>)> {
        let conn = self.conn()?;
        let total: i64 = conn.query_row("select count(*) from nodes", [], |r| r.get(0))?;
        let mut stmt = conn.prepare("select model, count(*) from vectors group by model")?;
        let rows = stmt
            .query_map([], |r| {
                let model: String = r.get(0)?;
                let count: i64 = r.get(1)?;
                Ok((model, usize::try_from(count).unwrap_or(0)))
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        Ok((usize::try_from(total).unwrap_or(0), rows))
    }

    // ------------------------------------------------------------ transactions

    /// Stage a batch of facts under a fresh transaction: the note they came from when there was
    /// one, what they were derived from, and what kind of node they become.
    ///
    /// `sources` are checked here so a typo costs nothing — the caller finds out before the
    /// batch is embedded and classified — and checked **again** at commit, because the base can
    /// move while a transaction is open.
    #[allow(
        clippy::too_many_arguments,
        reason = "one argument per thing a batch carries into the base — who, what, from where, \
                  as what. A struct here would be `Incoming` again, one layer down."
    )]
    pub(crate) fn stage(
        &self,
        tx_id: &str,
        author: &str,
        creator: &str,
        note: Option<(&str, &str)>,
        facts: &[String],
        sources: &[String],
        kind: &str,
    ) -> Result<()> {
        let mut conn = self.conn()?;
        let tx = conn.transaction()?;
        for source in sources {
            resolve_source(&tx, source, facts.len(), None)?;
        }
        let (author_id, creator_id) = (actor(&tx, author)?, actor(&tx, creator)?);
        let now = now_ms();
        if let Some((note_id, text)) = note {
            tx.execute(
                "insert or replace into notes (id, text, author, created_at) values (?1, ?2, ?3, ?4)",
                params![note_id, text, author_id, now],
            )?;
        }
        tx.execute(
            "insert into transactions (id, state, author, creator, note_id, kind, created_at)
             values (?1, 'needs_review', ?2, ?3, ?4, ?5, ?6)",
            params![
                tx_id,
                author_id,
                creator_id,
                note.map(|(id, _)| id),
                kind,
                now
            ],
        )?;
        for (seq, fact) in facts.iter().enumerate() {
            tx.execute(
                "insert into staged (tx, seq, fact, original) values (?1, ?2, ?3, ?3)",
                params![tx_id, i64::try_from(seq).unwrap_or(0), fact],
            )?;
        }
        for source in sources {
            tx.execute(
                "insert or ignore into tx_sources (tx, src) values (?1, ?2)",
                params![tx_id, source],
            )?;
        }
        tx.commit()?;
        Ok(())
    }

    /// Record the pairs a reviewer has to rule on, and settle the transaction's state.
    pub(crate) fn record_pending(&self, tx_id: &str, candidates: &[Candidate]) -> Result<()> {
        let mut conn = self.conn()?;
        let tx = conn.transaction()?;
        for (pair, c) in candidates.iter().enumerate() {
            tx.execute(
                "insert into pending (tx, pair, new_seq, base_id, base_seq, strength, kind, why)
                 values (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
                params![
                    tx_id,
                    i64::try_from(pair).unwrap_or(0),
                    c.new_seq,
                    c.base_id,
                    c.base_seq,
                    f64::from(c.strength),
                    c.kind,
                    c.why
                ],
            )?;
        }
        let state = if candidates.is_empty() {
            "ready"
        } else {
            "needs_review"
        };
        tx.execute(
            "update transactions set state = ?1 where id = ?2",
            params![state, tx_id],
        )?;
        tx.commit()?;
        Ok(())
    }

    /// A transaction's state, or `None` if there is no such transaction.
    pub(crate) fn state(&self, tx_id: &str) -> Result<Option<String>> {
        let conn = self.conn()?;
        Ok(conn
            .prepare("select state from transactions where id = ?1")?
            .query_row(params![tx_id], |r| r.get(0))
            .optional()?)
    }

    /// Refuse a transaction that is already closed, without waiting for the write lock.
    ///
    /// An early answer only: [`resolve`](Self::resolve), [`commit`](Self::commit) and
    /// [`abort`](Self::abort) ask again once they hold that lock.
    pub(crate) fn require_open(&self, tx_id: &str) -> Result<()> {
        let conn = self.conn()?;
        require_open(&conn, tx_id)
    }

    /// The staged facts still due to land, in order.
    pub(crate) fn staged(&self, tx_id: &str) -> Result<Vec<String>> {
        let conn = self.conn()?;
        let mut stmt =
            conn.prepare("select fact from staged where tx = ?1 and dropped = 0 order by seq")?;
        let rows = stmt.query_map(params![tx_id], |r| r.get(0))?;
        Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
    }

    /// Every pair in a transaction, strongest first, with both sentences resolved.
    pub(crate) fn pending(&self, tx_id: &str) -> Result<Vec<Pending>> {
        let conn = self.conn()?;
        let mut stmt = conn.prepare(
            "select p.pair, p.new_seq, p.base_id, p.base_seq, p.strength, p.kind, p.why,
                    p.verdict, p.keep, a.name,
                    mine.fact,
                    coalesce(node.fact, theirs.fact, '')
             from pending p
             left join actors a    on a.id = p.confirmer
             join staged mine      on mine.tx = p.tx and mine.seq = p.new_seq
             left join nodes node  on node.id = p.base_id
             left join staged theirs on theirs.tx = p.tx and theirs.seq = p.base_seq
             where p.tx = ?1
             order by p.strength desc, p.pair",
        )?;
        let rows = stmt.query_map(params![tx_id], |r| {
            Ok(Pending {
                pair: r.get(0)?,
                new_seq: r.get(1)?,
                base_id: r.get(2)?,
                base_seq: r.get(3)?,
                strength: r.get::<_, f64>(4)? as f32,
                kind: r.get(5)?,
                why: r.get(6)?,
                verdict: r.get(7)?,
                keep: r.get(8)?,
                confirmer: r.get(9)?,
                new_text: r.get(10)?,
                other_text: r.get(11)?,
            })
        })?;
        Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
    }

    /// One pair by number.
    pub(crate) fn pair(&self, tx_id: &str, pair: i64) -> Result<Option<Pending>> {
        Ok(self.pending(tx_id)?.into_iter().find(|p| p.pair == pair))
    }

    /// Write a verdict, and bring the staged batch in line with it.
    ///
    /// A pair can be ruled on again for as long as the transaction is open. The new ruling takes
    /// the place of the old one, along with everything that one did to the batch.
    pub(crate) fn resolve(
        &self,
        tx_id: &str,
        pair: &Pending,
        verdict: Verdict,
        keep: Option<&str>,
        fact: Option<&str>,
        confirmer: &str,
    ) -> Result<usize> {
        let mut conn = self.conn()?;
        let tx = conn.transaction()?;
        require_open(&tx, tx_id)?;
        // First, or a merge that an older build ruled before this would count as newer than it.
        adopt_merges(&tx, tx_id)?;
        let confirmer_id = actor(&tx, confirmer)?;
        let last: i64 = tx.query_row(
            "select coalesce(max(resolved_at), 0) from pending where tx = ?1",
            params![tx_id],
            |r| r.get(0),
        )?;
        tx.execute(
            "update pending set verdict = ?1, keep = ?2, confirmer = ?3, resolved_at = ?4,
                    fact = ?5, fact_at = ?4
             where tx = ?6 and pair = ?7",
            params![
                verdict.as_str(),
                keep,
                confirmer_id,
                // `apply_rulings` goes by this order, and two rulings can share a millisecond.
                now_ms().max(last + 1),
                fact,
                tx_id,
                pair.pair
            ],
        )?;
        apply_rulings(&tx, tx_id)?;

        let left: i64 = tx.query_row(
            "select count(*) from pending where tx = ?1 and verdict is null",
            params![tx_id],
            |r| r.get(0),
        )?;
        if left == 0 {
            tx.execute(
                "update transactions set state = 'ready' where id = ?1",
                params![tx_id],
            )?;
        }
        tx.commit()?;
        Ok(usize::try_from(left).unwrap_or(0))
    }

    /// Land a transaction. Refuses while any pair is open, and says which.
    #[allow(
        clippy::too_many_lines,
        reason = "one transaction end to end: rewrite the losers, insert the survivors, log both. \
                  Splitting it would mean threading the same open `Transaction` and half a dozen \
                  intermediate lists through helpers that mean nothing apart."
    )]
    pub(crate) fn commit(&self, tx_id: &str) -> Result<Committed> {
        let mut conn = self.conn()?;
        let tx = conn.transaction()?;
        require_open(&tx, tx_id)?;

        let open: Vec<i64> = {
            let mut stmt = tx.prepare(
                "select pair from pending where tx = ?1 and verdict is null order by strength desc",
            )?;
            let rows = stmt.query_map(params![tx_id], |r| r.get(0))?;
            rows.collect::<rusqlite::Result<Vec<_>>>()?
        };
        if !open.is_empty() {
            return Err(Error::StillOpen {
                count: open.len(),
                pairs: open
                    .iter()
                    .map(|p| format!("p{p}"))
                    .collect::<Vec<_>>()
                    .join(", "),
            });
        }
        // An older build may have given the last ruling, and it leaves the staged rows with the
        // effect of every ruling that a pair ever had.
        apply_rulings(&tx, tx_id)?;

        let (author, creator, note_id, kind): (i64, i64, Option<String>, String) = tx.query_row(
            "select author, creator, note_id, kind from transactions where id = ?1",
            params![tx_id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
        )?;
        let sources: Vec<String> = {
            let mut stmt = tx.prepare("select src from tx_sources where tx = ?1 order by src")?;
            let rows = stmt.query_map(params![tx_id], |r| r.get(0))?;
            rows.collect::<rusqlite::Result<Vec<_>>>()?
        };

        // A base fact is rewritten in place when the incoming one wins: always for `merge`
        // (which supplies the sentence), and for `supersede` only when the winner was the
        // incoming side. Never a second row — an extra row is what would leave the base holding
        // both the merged sentence and the original it was meant to replace.
        //
        // An incoming fact that another pair dropped still rewrites the one it won against. Each
        // ruling is about its own pair, and `drop` only keeps the incoming fact from getting a
        // row, which a rewrite does not give it either.
        let rewrites: Vec<(i64, String, String, Option<i64>)> = {
            let mut stmt = tx.prepare(
                "select new_seq, base_id, verdict, confirmer from pending
                 where tx = ?1 and base_id is not null and verdict in ('merge', 'supersede')",
            )?;
            let rows = stmt.query_map(params![tx_id], |r| {
                Ok((
                    r.get::<_, i64>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, Option<i64>>(3)?,
                ))
            })?;
            let mut keeps = Vec::new();
            for row in rows {
                let (new_seq, base_id, verdict, confirmer) = row?;
                let keep: Option<String> = tx.query_row(
                    "select keep from pending where tx = ?1 and new_seq = ?2 and base_id = ?3",
                    params![tx_id, new_seq, base_id],
                    |r| r.get(0),
                )?;
                if verdict == "merge" || keep.as_deref() == Some(&format!("#{new_seq}")) {
                    keeps.push((new_seq, base_id, verdict, confirmer));
                }
            }
            keeps
        };

        let mut rewritten = Vec::new();
        for (seq, base_id, verdict, confirmer) in &rewrites {
            let winner: String = tx.query_row(
                "select fact from staged where tx = ?1 and seq = ?2",
                params![tx_id, seq],
                |r| r.get(0),
            )?;
            let (was, version): (String, i64) = tx.query_row(
                "select fact, version from nodes where id = ?1",
                params![base_id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )?;
            tx.execute(
                "update nodes set fact = ?1, version = version + 1, updated_at = ?2 where id = ?3",
                params![winner, now_ms(), base_id],
            )?;
            // The cached vector describes the sentence that just stopped being this node's
            // sentence. Left in place it would rank the node by what it used to say, silently.
            tx.execute("delete from vectors where id = ?1", params![base_id])?;
            tx.execute(
                "update staged set dropped = 1 where tx = ?1 and seq = ?2",
                params![tx_id, seq],
            )?;
            log(
                &tx,
                base_id,
                version + 1,
                verdict,
                &was,
                &winner,
                "",
                *confirmer,
                tx_id,
            )?;
            rewritten.push(base_id.clone());
        }

        // A pair whose two halves are both in this batch: the loser never reaches the base, so it
        // never gets an id anybody could reference. It is logged against the survivor as
        // `absorbed`, with its text, so the decision stays findable by the wording somebody
        // remembers.
        let absorbed: Vec<(i64, String, String, Option<i64>)> = {
            let mut stmt = tx.prepare(
                "select new_seq, base_seq, verdict, keep, confirmer from pending
                 where tx = ?1 and base_id is null and verdict in ('merge', 'supersede')",
            )?;
            let rows = stmt.query_map(params![tx_id], |r| {
                Ok((
                    r.get::<_, i64>(0)?,
                    r.get::<_, i64>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, Option<String>>(3)?,
                    r.get::<_, Option<i64>>(4)?,
                ))
            })?;
            let mut out = Vec::new();
            for row in rows {
                let (new_seq, base_seq, verdict, keep, confirmer) = row?;
                let loser = if verdict == "merge" || keep.as_deref() == Some(&format!("#{new_seq}"))
                {
                    base_seq
                } else {
                    new_seq
                };
                let winner = if loser == base_seq { new_seq } else { base_seq };
                let text: String = tx.query_row(
                    "select fact from staged where tx = ?1 and seq = ?2",
                    params![tx_id, loser],
                    |r| r.get(0),
                )?;
                out.push((winner, text, verdict, confirmer));
            }
            out
        };

        let rows: Vec<(i64, String)> = {
            let mut stmt = tx.prepare(
                "select seq, fact from staged where tx = ?1 and dropped = 0 order by seq",
            )?;
            let rows = stmt.query_map(params![tx_id], |r| Ok((r.get(0)?, r.get(1)?)))?;
            rows.collect::<rusqlite::Result<Vec<_>>>()?
        };

        // Nodes first, edges second, in two passes. A `#N` source names a fact staged in this
        // same batch, so its id does not exist until every row has been inserted.
        let mut added: Vec<(String, String)> = Vec::new();
        let mut ids_by_seq: Vec<(i64, String)> = Vec::new();
        for (seq, fact) in rows {
            let id = fresh_id(&tx, seq, &kind)?;
            let now = now_ms();
            tx.execute(
                "insert into nodes (id, fact, author, creator, version, updated_at, kind)
                 values (?1, ?2, ?3, ?4, 1, ?5, ?6)",
                params![id, fact, author, creator, now, &kind],
            )?;
            log(
                &tx,
                &id,
                1,
                "created",
                "",
                &fact,
                &sources.join(", "),
                Some(creator),
                tx_id,
            )?;
            for (winner, lost, verdict, confirmer) in &absorbed {
                if *winner == seq {
                    log(
                        &tx, &id, 1, "absorbed", lost, &fact, verdict, *confirmer, tx_id,
                    )?;
                }
            }
            ids_by_seq.push((seq, id.clone()));
            added.push((id, fact));
        }
        // The rest are in the base facts they replaced. A base fact that two of them replaced says
        // what the second one made it say, and only that one is found there.
        let replaced: BTreeMap<&String, (i64, &str)> = rewrites
            .iter()
            .map(|(seq, base_id, verdict, _)| (base_id, (*seq, verdict.as_str())))
            .collect();
        ids_by_seq.extend(replaced.iter().map(|(id, (seq, _))| (*seq, (*id).clone())));

        // Every edge is stamped with its source's version **as of now**, not as of staging. A
        // source that moved while the transaction was open would otherwise be recorded at the
        // version it had when the caller started typing, and the derived node would be born
        // claiming to be current when it never saw that text.
        let now = now_ms();
        let mut given = BTreeSet::new();
        if let Some(note_id) = note_id {
            // The note is a node so that editing it makes every fact drawn from it stale — the
            // same mechanism as `--from`, with no special case for "came from prose".
            tx.execute(
                "insert or ignore into nodes (id, fact, author, creator, version, updated_at, kind)
                 values (?1, '(source note)', ?2, ?3, 1, ?4, 'note')",
                params![note_id, author, creator, now],
            )?;
            given.insert(note_id);
        }
        // `--from #0` on a batch that includes #0 is the readable way to say "everything else here
        // follows from that one". With `#1` named as well the two are premises side by side: both
        // rest on the batch's other sources, and neither rests on the other.
        let mut premises = BTreeSet::new();
        let mut dropped_premise = None;
        for source in &sources {
            match resolve_source(&tx, source, 0, Some(&ids_by_seq)) {
                Ok(ids) if source.starts_with('#') => premises.extend(ids),
                Ok(ids) => given.extend(ids),
                Err(e @ Error::SourceDropped(_)) => dropped_premise = dropped_premise.or(Some(e)),
                Err(e) => return Err(e),
            }
        }
        // A dropped `#N` is an error only when something landed that would rest on it. Nothing did
        // when all that landed are premises, or when nothing landed at all.
        if let Some(e) = dropped_premise
            && ids_by_seq.iter().any(|(_, id)| !premises.contains(id))
        {
            return Err(e);
        }
        // Premises first: replacing one can cut it loose from a base fact that the rest of the batch
        // rewrites, and `link` refuses that fact an edge from it for as long as it is built on it.
        ids_by_seq.sort_by_key(|(_, id)| !premises.contains(id));
        let all = &given | &premises;
        let mut linked = 0usize;
        for (_, dst) in &ids_by_seq {
            let srcs = if premises.contains(dst) { &given } else { &all };
            let superseded = replaced
                .get(dst)
                .is_some_and(|(_, verdict)| *verdict == "supersede");
            linked += link(&tx, srcs, dst, superseded, now)?;
        }

        let dropped: i64 = tx.query_row(
            "select count(*) from staged where tx = ?1 and dropped = 1",
            params![tx_id],
            |r| r.get(0),
        )?;
        tx.execute(
            "update transactions set state = 'committed' where id = ?1",
            params![tx_id],
        )?;
        tx.commit()?;
        Ok(Committed {
            added,
            linked,
            rewritten,
            dropped: usize::try_from(dropped).unwrap_or(0),
        })
    }

    pub(crate) fn abort(&self, tx_id: &str) -> Result<()> {
        let mut conn = self.conn()?;
        let tx = conn.transaction()?;
        require_open(&tx, tx_id)?;
        tx.execute(
            "update transactions set state = 'aborted' where id = ?1",
            params![tx_id],
        )?;
        tx.commit()?;
        Ok(())
    }

    // ---------------------------------------------------------------- history

    /// A fact's decision log, oldest first.
    pub(crate) fn history(&self, id: &str) -> Result<Vec<Event>> {
        let conn = self.conn()?;
        let mut stmt = conn.prepare(
            "select h.version, h.event, h.was, h.now, coalesce(a.name, ''), h.at
             from history h left join actors a on a.id = h.confirmer
             where h.id = ?1 order by h.seq",
        )?;
        let rows = stmt.query_map(params![id], |r| {
            Ok(Event {
                version: r.get(0)?,
                event: r.get(1)?,
                was: r.get(2)?,
                now: r.get(3)?,
                confirmer: r.get(4)?,
                at: r.get(5)?,
            })
        })?;
        Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
    }
}

/// Rank every other node against `vector`, best first.
///
/// Nothing is dropped for scoring low. Both callers take a top-N slice of the result, which is
/// what bounds it; a similarity cut-off here would mean an answer of "nothing" whenever the best
/// the base had to offer happened to sit below some number.
pub(crate) fn rank(
    mine: &str,
    vector: &[f32],
    others: &[(String, String, Vec<f32>)],
) -> Vec<Neighbour> {
    let mut out: Vec<Neighbour> = others
        .iter()
        .filter(|(id, _, _)| id != mine)
        .map(|(id, fact, v)| Neighbour {
            id: id.clone(),
            fact: fact.clone(),
            strength: adi_knowledge::backend::cosine(vector, v),
        })
        .collect();
    out.sort_by(|a, b| {
        b.strength
            .partial_cmp(&a.strength)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then_with(|| a.id.cmp(&b.id))
    });
    out
}

/// Cap a candidate list, reporting what was cut and below what strength.
///
/// Truncation is always reported. A silent cap reads as "nothing else to see", which is the one
/// lie this interface must never tell.
pub(crate) fn cap<T>(
    mut candidates: Vec<T>,
    max: usize,
    strength: impl Fn(&T) -> f32,
) -> (Vec<T>, Option<Truncation>) {
    if candidates.len() <= max {
        return (candidates, None);
    }
    let dropped = candidates.len() - max;
    candidates.truncate(max);
    let below = candidates.last().map_or(0.0, &strength);
    (candidates, Some(Truncation { dropped, below }))
}

/// Refuse to work on a transaction that has already landed or been thrown away.
///
/// Anything that closes one or rules on it asks this inside its own write transaction, whatever
/// it was told before: waiting for the write lock means waiting for another writer, and that
/// writer may be closing this same transaction. The staged rows outlive that, so nothing else
/// would stop the batch landing a second time.
fn require_open(conn: &Connection, tx_id: &str) -> Result<()> {
    let state: String = conn
        .prepare("select state from transactions where id = ?1")?
        .query_row(params![tx_id], |r| r.get(0))
        .optional()?
        .ok_or_else(|| Error::NoSuchTransaction(tx_id.to_string()))?;
    if state == "committed" || state == "aborted" {
        return Err(Error::TransactionClosed {
            tx: tx_id.to_string(),
            state,
        });
    }
    Ok(())
}

/// Make the staged batch what the rulings on record add up to.
///
/// From the start every time: each sentence as it was sent and nothing dropped, then every ruled
/// pair in the order the rulings were given. Applying only the newest ruling, on top of what is
/// there, would leave the effect of the one it replaces: `coexist` after `drop` would keep the
/// fact out of the base under a log that says both stand.
///
/// **`merge` and `supersede` are one mechanism**: the losing fact is replaced, never left beside
/// the winner. Which row that is depends on whether the other side is already in the base or is
/// another fact in this same batch — and getting that wrong is where two of the prototype's three
/// silent bugs lived. `merge` used to rewrite only the incoming fact and leave the base one alive,
/// and when both sides were staged neither `merge` nor `supersede` retired anything at all, so
/// both landed.
fn apply_rulings(tx: &Transaction<'_>, tx_id: &str) -> Result<()> {
    adopt_merges(tx, tx_id)?;
    tx.execute(
        "update staged set dropped = 0,
                original = coalesce(original, fact), fact = coalesce(original, fact)
         where tx = ?1",
        params![tx_id],
    )?;

    let drop = |seq: i64| -> Result<()> {
        tx.execute(
            "update staged set dropped = 1 where tx = ?1 and seq = ?2",
            params![tx_id, seq],
        )?;
        Ok(())
    };
    let mut stmt = tx.prepare(
        "select new_seq, base_seq, verdict, keep, fact from pending
         where tx = ?1 and verdict is not null order by resolved_at, pair",
    )?;
    let mut rulings = stmt.query(params![tx_id])?;
    while let Some(ruling) = rulings.next()? {
        let new_seq: i64 = ruling.get(0)?;
        let base_seq: Option<i64> = ruling.get(1)?;
        match ruling.get::<_, String>(2)?.parse::<Verdict>()? {
            Verdict::Coexist => {}
            Verdict::Drop => drop(new_seq)?,
            Verdict::Merge => {
                tx.execute(
                    "update staged set fact = ?1 where tx = ?2 and seq = ?3",
                    params![ruling.get::<_, String>(4)?, tx_id, new_seq],
                )?;
                if let Some(seq) = base_seq {
                    drop(seq)?;
                }
            }
            Verdict::Supersede => {
                let keep: Option<String> = ruling.get(3)?;
                if keep != Some(format!("#{new_seq}")) {
                    drop(new_seq)?;
                } else if let Some(seq) = base_seq {
                    drop(seq)?;
                }
            }
        }
    }
    Ok(())
}

/// Take over the merges an older build has ruled since the last ruling given here.
///
/// That build writes the sentence into the staged row and nowhere else, so it has to be taken from
/// there before the row is put back to what was sent. The time it writes down is what its own clock
/// says. Whatever that is, these merges came after every ruling given here, because each of those
/// took over the ones before it.
fn adopt_merges(tx: &Transaction<'_>, tx_id: &str) -> Result<()> {
    tx.execute(
        "update pending set resolved_at = max(resolved_at, here.last + 1),
                fact_at = max(resolved_at, here.last + 1),
                fact = (select s.fact from staged s
                        where s.tx = pending.tx and s.seq = pending.new_seq)
         from (select coalesce(max(fact_at), 0) as last from pending where tx = ?1) here
         where tx = ?1 and verdict = 'merge' and fact_at is not resolved_at",
        params![tx_id],
    )?;
    Ok(())
}

/// Intern an identity. Everything that writes a name goes through here, so `actors` is the only
/// place a name is spelled out.
fn actor(tx: &Transaction<'_>, name: &str) -> Result<i64> {
    let name = name.trim();
    if let Some(id) = tx
        .prepare("select id from actors where name = ?1")?
        .query_row(params![name], |r| r.get::<_, i64>(0))
        .optional()?
    {
        return Ok(id);
    }
    // A name carrying a colon or an `@` is an agent id — `agent:chat@1`. A bare word is a
    // person. Nothing else distinguishes the two at this layer, and guessing beats asking every
    // caller to declare it.
    let kind = if name.contains(':') || name.contains('@') {
        "agent"
    } else {
        "human"
    };
    tx.execute(
        "insert into actors (name, kind) values (?1, ?2)",
        params![name, kind],
    )?;
    Ok(tx.last_insert_rowid())
}

/// Turn one `--from` argument into the node ids its edges will start from.
///
/// Two forms, and both can go wrong quietly if nobody checks:
///
/// * a **committed id**, which must exist — a typo would otherwise write no edge at all, and a
///   derived node with a missing edge is one that never goes stale. That is the failure this
///   whole design exists to prevent, arriving as silence;
/// * **`#N`**, a fact staged in this same batch. `staged` is `Some` at commit, when every
///   surviving row has an id; `None` at staging, when the only thing checkable is that `N` is in
///   range. One that replaced base facts is found under their ids, and there can be several. A
///   `#N` that was dropped by a verdict has no id to point at, and saying so is the difference
///   between a refused commit and a dangling edge.
fn resolve_source(
    tx: &Transaction<'_>,
    source: &str,
    staged_len: usize,
    staged: Option<&[(i64, String)]>,
) -> Result<Vec<String>> {
    let Some(n) = source.strip_prefix('#') else {
        if node_version(tx, source)?.is_none() {
            return Err(Error::NoSuchFact(source.to_string()));
        }
        return Ok(vec![source.to_string()]);
    };
    let seq: i64 = n
        .trim()
        .parse()
        .map_err(|_| Error::BadSource(source.to_string()))?;
    let Some(rows) = staged else {
        if seq < 0 || usize::try_from(seq).unwrap_or(usize::MAX) >= staged_len {
            return Err(Error::BadSource(source.to_string()));
        }
        return Ok(vec![source.to_string()]);
    };
    let ids: Vec<String> = rows
        .iter()
        .filter(|(s, _)| *s == seq)
        .map(|(_, id)| id.clone())
        .collect();
    if ids.is_empty() {
        return Err(Error::SourceDropped(source.to_string()));
    }
    Ok(ids)
}

/// Record that `dst` was derived from `srcs`, and count the edges that took.
///
/// A source that was itself built on `dst` gets none. A base fact that was rewritten can have a
/// whole tree under it, and an edge back from there would close a loop: refreshing either side puts
/// the other out of date, so `stale` could never be emptied again.
///
/// `superseded` says that the old sentence of `dst` is gone, and what it rested on goes with it,
/// but only when the new one names sources and all of them come from elsewhere. Without any, `dst`
/// would never be out of date again. And a source that is `dst` itself, or was built on it, still
/// rests on what the old sentence did.
fn link(
    tx: &Transaction<'_>,
    srcs: &BTreeSet<String>,
    dst: &str,
    superseded: bool,
    now: i64,
) -> Result<usize> {
    if srcs.is_empty() {
        return Ok(0);
    }
    let built_on_dst: BTreeSet<String> = {
        let mut stmt = tx.prepare(
            "with recursive below(id) as (
                 select ?1
                 union
                 select e.dst from edges e join below b on b.id = e.src
             )
             select id from below",
        )?;
        let rows = stmt.query_map(params![dst], |r| r.get(0))?;
        rows.collect::<rusqlite::Result<_>>()?
    };
    if superseded && srcs.is_disjoint(&built_on_dst) {
        tx.execute("delete from edges where dst = ?1", params![dst])?;
    }
    let mut linked = 0;
    for src in srcs.difference(&built_on_dst) {
        let version = node_version(tx, src)?.ok_or_else(|| Error::NoSuchFact(src.clone()))?;
        tx.execute(
            "insert or replace into edges (src, dst, src_version, created_at)
             values (?1, ?2, ?3, ?4)",
            params![src, dst, version, now],
        )?;
        linked += 1;
    }
    Ok(linked)
}

/// Columns `graph.sql` has gained since bases were first created: table, name, definition.
///
/// Each one is nullable or has a default. Builds of different ages work on one base, and an older
/// one goes on inserting rows without naming a column it has never heard of.
const ADDED_COLUMNS: [(&str, &str, &str); 4] = [
    ("transactions", "kind", "text not null default 'fact'"),
    ("staged", "original", "text"),
    ("pending", "fact", "text"),
    ("pending", "fact_at", "integer"),
];

/// Add what `create table if not exists` cannot.
///
/// A base created before one of [`ADDED_COLUMNS`] existed has the table without it, and the schema
/// script will not add it — every later write that names it would fail with `no such column` and
/// no hint about why.
fn migrate(conn: &mut Connection) -> Result<()> {
    if missing_columns(conn)?.is_empty() {
        return Ok(());
    }
    // Every command opens the base, so after an upgrade several processes get here at once. The
    // ones that had to wait for the write lock look again: the columns are there by then, and
    // adding one twice is an error.
    let tx = conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
    for (table, column, definition) in missing_columns(&tx)? {
        tx.execute_batch(&format!(
            "alter table {table} add column {column} {definition}"
        ))?;
    }
    tx.commit()?;
    Ok(())
}

fn missing_columns(conn: &Connection) -> Result<Vec<(&'static str, &'static str, &'static str)>> {
    let mut stmt = conn.prepare("select 1 from pragma_table_info(?1) where name = ?2")?;
    let mut missing = Vec::new();
    for added in ADDED_COLUMNS {
        if !stmt.exists(params![added.0, added.1])? {
            missing.push(added);
        }
    }
    Ok(missing)
}

fn node_version(tx: &Transaction<'_>, id: &str) -> Result<Option<i64>> {
    Ok(tx
        .prepare("select version from nodes where id = ?1")?
        .query_row(params![id], |r| r.get(0))
        .optional()?)
}

/// Bump a node's version — the one write the staleness graph reads.
fn bump(tx: &Transaction<'_>, id: &str) -> Result<()> {
    tx.execute(
        "update nodes set version = version + 1, updated_at = ?1 where id = ?2",
        params![now_ms(), id],
    )?;
    Ok(())
}

#[allow(
    clippy::too_many_arguments,
    reason = "one row of an append-only log, written in one place"
)]
fn log(
    tx: &Transaction<'_>,
    id: &str,
    version: i64,
    event: &str,
    was: &str,
    now: &str,
    other: &str,
    confirmer: Option<i64>,
    tx_id: &str,
) -> Result<()> {
    tx.execute(
        "insert into history (id, at, version, event, was, now, other, confirmer, tx)
         values (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
        params![
            id,
            now_ms(),
            version,
            event,
            was,
            now,
            other,
            confirmer,
            tx_id
        ],
    )?;
    Ok(())
}

/// A node id nothing else has taken.
///
/// `f_<ms>_<seq>` is the prototype's shape and reads well in a reference; an artifact gets `d_`
/// so a stale-report line says at a glance whether a person stated it or an agent derived it.
/// The retry is insurance the prototype did not have: two processes committing in the same
/// millisecond would otherwise collide on the primary key and fail the whole transaction.
fn fresh_id(tx: &Transaction<'_>, seq: i64, kind: &str) -> Result<String> {
    let prefix = if kind == "artifact" { "d" } else { "f" };
    let stem = format!("{prefix}_{:x}_{seq}", now_ms());
    for suffix in 0..1000 {
        let candidate = if suffix == 0 {
            stem.clone()
        } else {
            format!("{stem}_{suffix}")
        };
        if node_version(tx, &candidate)?.is_none() {
            return Ok(candidate);
        }
    }
    Err(Error::Backend(format!("cannot find a free id near {stem}")))
}

fn row_to_fact(row: &rusqlite::Row<'_>) -> rusqlite::Result<Fact> {
    Ok(Fact {
        id: row.get(0)?,
        fact: row.get(1)?,
        author: row.get(2)?,
        creator: row.get(3)?,
        version: row.get(4)?,
        updated_at: row.get(5)?,
        kind: row.get(6)?,
    })
}

/// Wall clock in milliseconds — for `updated_at` and for id stems, never for staleness.
pub(crate) fn now_ms() -> i64 {
    i64::try_from(
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis(),
    )
    .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Hold the write lock on another connection until `conn` next asks for it, then let go and run
    /// `meanwhile` before `conn` gets its turn.
    ///
    /// The handler stands in for `busy_timeout`, which SQLite consults at the same point: only on
    /// behalf of a transaction that has not read anything yet. It fixes the order of events
    /// without a thread or a sleep.
    fn behind_another_writer(
        conn: &mut Connection,
        path: &Path,
        meanwhile: impl FnOnce() -> Result<()> + Send + 'static,
    ) {
        let holder = Connection::open(path).expect("second connection");
        holder
            .execute_batch("begin immediate")
            .expect("hold the write lock");
        let mut other = Some((holder, meanwhile));
        conn.busy_handler(Some(move |_| {
            other.take().is_some_and(|(holder, meanwhile)| {
                holder.execute_batch("commit").is_ok() && meanwhile().is_ok()
            })
        }))
        .expect("busy handler");
    }

    /// `facts add` on a base that another process is in the middle of writing. This passes only
    /// if `stage` asks for the write lock while SQLite will still wait for it, which is before
    /// the transaction has read anything.
    #[test]
    fn staging_waits_for_another_writer_instead_of_failing() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join(DB_FILE);
        let db = Db::open(&path).expect("open");
        behind_another_writer(&mut db.conn().expect("conn"), &path, || Ok(()));

        let fact = "The office is in Lisbon.".to_string();
        db.stage(
            "tx_1",
            "igor",
            "agent:chat@1",
            None,
            std::slice::from_ref(&fact),
            &[],
            "fact",
        )
        .expect("the write should have waited for the lock");
        assert_eq!(db.staged("tx_1").expect("staged"), vec![fact]);
    }

    /// Rule on the one pair in `tx_1`.
    fn resolve(db: &Db) -> Result<()> {
        let pair = db.pair("tx_1", 0)?.expect("the pair");
        db.resolve("tx_1", &pair, Verdict::Coexist, None, None, "igor")
            .map(drop)
    }

    const SENT: [&str; 3] = [
        "The office is in Lisbon.",
        "The office is in Porto.",
        "The office is by the sea.",
    ];

    const MERGED: &str = "The office is in Portugal.";

    /// A base with `facts` staged in it as `tx_1`, the first of them in a pair with each other one.
    fn in_review(path: &Path, facts: &[&str]) -> Db {
        let db = Db::open(path).expect("open");
        let facts: Vec<String> = facts.iter().map(ToString::to_string).collect();
        db.stage("tx_1", "igor", "agent:chat@1", None, &facts, &[], "fact")
            .expect("stage");
        let pairs: Vec<Candidate> = (1..facts.len() as i64)
            .map(|seq| Candidate {
                new_seq: 0,
                base_id: None,
                base_seq: Some(seq),
                strength: 0.9,
                kind: "controversy".to_string(),
                why: String::new(),
            })
            .collect();
        db.record_pending("tx_1", &pairs).expect("pending");
        db
    }

    /// The same with two facts, and the pair they make ruled on, so that all it needs is a commit.
    fn ready_to_land(path: &Path) -> Db {
        let db = in_review(path, &SENT[..2]);
        resolve(&db).expect("rule on the pair");
        db
    }

    /// Two callers at one transaction. The second found it open and asked for the write lock, and
    /// the first closed it during that wait. Whatever the second came to do, it is too late: a
    /// batch that landed must not land again or be reopened, and one thrown away must stay out.
    #[test]
    fn a_transaction_closed_during_the_wait_for_the_lock_is_refused() {
        type Call = fn(&Db) -> Result<()>;
        let commit: Call = |db| db.commit("tx_1").map(drop);
        let abort: Call = |db| db.abort("tx_1");

        for (close, closed, landed) in [(commit, "committed", 2), (abort, "aborted", 0)] {
            for (name, late) in [("commit", commit), ("resolve", resolve), ("abort", abort)] {
                let case = format!("{name} of a transaction just {closed}");
                let dir = tempfile::tempdir().expect("tempdir");
                let path = dir.path().join(DB_FILE);
                let db = ready_to_land(&path);
                let other = Db::open(&path).expect("the other caller");
                behind_another_writer(&mut db.conn().expect("conn"), &path, move || close(&other));

                let told = late(&db).expect_err(&case);
                assert!(
                    matches!(&told, Error::TransactionClosed { state, .. } if state == closed),
                    "{case}: {told:?}"
                );
                let state = db.state("tx_1").expect("state");
                assert_eq!(state.as_deref(), Some(closed), "{case}");
                assert_eq!(db.nodes().expect("nodes").len(), landed, "{case}");
            }
        }
    }

    /// Rule on a pair of `tx_1`, and say what is due to land after that.
    fn rule(db: &Db, pair: i64, verdict: Verdict, fact: Option<&str>) -> Vec<String> {
        let pair = db.pair("tx_1", pair).expect("pair").expect("the pair");
        db.resolve("tx_1", &pair, verdict, Some(&pair.mine()), fact, "igor")
            .expect("resolve");
        db.staged("tx_1").expect("staged")
    }

    /// Land `tx_1`, and say what that added to the base.
    fn landed(db: &Db) -> Vec<String> {
        let done = db.commit("tx_1").expect("commit");
        done.added.into_iter().map(|(_, fact)| fact).collect()
    }

    /// Two rulings can fall into one millisecond, and a clock can be set back. Neither may turn an
    /// earlier ruling into the last one, whichever build either of them was given to.
    #[test]
    fn the_last_ruling_is_the_last_one_given_whatever_the_clock_says() {
        for second_by_an_older_build in [false, true] {
            for ruled_once_more in [false, true] {
                let dir = tempfile::tempdir().expect("tempdir");
                let path = dir.path().join(DB_FILE);
                let db = in_review(&path, &SENT);
                rule(&db, 1, Verdict::Merge, Some("Ruled first."));
                db.conn()
                    .expect("conn")
                    .execute_batch(
                        "update pending set resolved_at = resolved_at + 3600000,
                                fact_at = fact_at + 3600000
                         where verdict is not null",
                    )
                    .expect("put the first ruling an hour ahead");
                if second_by_an_older_build {
                    rule_as_an_older_build(&path, 0, Verdict::Merge, "#0", now_ms());
                } else {
                    rule(&db, 0, Verdict::Merge, Some(MERGED));
                }
                let mut last = MERGED;
                if ruled_once_more {
                    last = "Ruled last.";
                    rule(&db, 1, Verdict::Merge, Some(last));
                }
                assert_eq!(
                    landed(&db),
                    [last],
                    "the second ruling by an older build: {second_by_an_older_build}"
                );
            }
        }
    }

    /// Run what a build from before [`ADDED_COLUMNS`] would, word for word as it has it.
    fn as_an_older_build(path: &Path, statements: &str) {
        Connection::open(path)
            .and_then(|conn| conn.execute_batch(statements))
            .expect("an older build must still be able to use the base");
    }

    /// Give the base the shape an older build creates it in.
    fn before_the_upgrade(path: &Path) {
        for (table, column, _) in ADDED_COLUMNS {
            as_an_older_build(path, &format!("alter table {table} drop column {column}"));
        }
    }

    /// Rule on a pair of `tx_1` as an older build does. The verdict goes on record without the
    /// sentence of a merge, here [`MERGED`], and its effect goes on top of what the staged rows say.
    fn rule_as_an_older_build(path: &Path, pair: i64, verdict: Verdict, keep: &str, at: i64) {
        let drop =
            |seq: i64| format!("update staged set dropped = 1 where tx = 'tx_1' and seq = {seq};");
        let effect = match verdict {
            Verdict::Coexist => String::new(),
            Verdict::Merge => format!(
                "update staged set fact = '{MERGED}' where tx = 'tx_1' and seq = 0; {}",
                drop(pair + 1)
            ),
            Verdict::Supersede if keep == "#0" => drop(pair + 1),
            Verdict::Supersede | Verdict::Drop => drop(0),
        };
        as_an_older_build(
            path,
            &format!(
                "update pending set verdict = '{verdict}', keep = '{keep}', confirmer = 1,
                        resolved_at = {at}
                 where tx = 'tx_1' and pair = {pair};
                 {effect}"
            ),
        );
    }

    /// An older build that rules on a pair again leaves the staged rows with the effect of both
    /// rulings, and what happens to the batch next can be a commit by this one.
    #[test]
    fn a_batch_an_older_build_ruled_on_last_lands_as_the_rulings_say() {
        let cases: [(Verdict, (Verdict, &str), &[&str]); 4] = [
            (Verdict::Drop, (Verdict::Coexist, "#0"), &SENT[..2]),
            (Verdict::Merge, (Verdict::Coexist, "#0"), &SENT[..2]),
            (Verdict::Supersede, (Verdict::Supersede, "#1"), &SENT[1..2]),
            (Verdict::Drop, (Verdict::Merge, "#0"), &[MERGED]),
        ];
        for (first, (last, keep), lands) in cases {
            for ruled_here_first in [false, true] {
                let dir = tempfile::tempdir().expect("tempdir");
                let path = dir.path().join(DB_FILE);
                let db = in_review(&path, &SENT[..2]);
                if ruled_here_first {
                    rule(&db, 0, first, Some("The office is in Iberia."));
                } else {
                    rule_as_an_older_build(&path, 0, first, "#0", now_ms());
                }
                rule_as_an_older_build(&path, 0, last, keep, now_ms() + 1000);
                assert_eq!(
                    landed(&db),
                    lands,
                    "{first}, then {last}; ruled here first: {ruled_here_first}"
                );
            }
        }
    }

    /// A batch an older build staged, whether that was before this one first opened the base or
    /// after. Only the staged row says what was sent, and a merge writes over it.
    #[test]
    fn a_batch_an_older_build_staged_can_be_ruled_on_twice() {
        for upgraded in [false, true] {
            let dir = tempfile::tempdir().expect("tempdir");
            let path = dir.path().join(DB_FILE);
            drop(Db::open(&path).expect("create"));
            if !upgraded {
                before_the_upgrade(&path);
            }
            as_an_older_build(
                &path,
                "insert into actors (name, kind) values ('igor', 'human');
                 insert into transactions (id, state, author, creator, note_id, created_at)
                     values ('tx_1', 'needs_review', 1, 1, null, 1);
                 insert into staged (tx, seq, fact) values ('tx_1', 0, 'The office is in Lisbon.');
                 insert into staged (tx, seq, fact) values ('tx_1', 1, 'The office is in Porto.');
                 insert into pending (tx, pair, new_seq, base_id, base_seq, strength, kind, why)
                     values ('tx_1', 0, 0, null, 1, 0.9, 'controversy', '');",
            );

            let db = Db::open(&path).expect("open");
            assert_eq!(rule(&db, 0, Verdict::Merge, Some(MERGED)), [MERGED]);
            assert_eq!(rule(&db, 0, Verdict::Coexist, None), SENT[..2]);
        }
    }

    /// Builds of different ages can take turns on one batch. An older one writes the sentence of a
    /// merge into the staged row only, and leaves standing what was recorded here for the ruling it
    /// replaces. A later ruling here must neither lose the one nor bring back the other.
    #[test]
    fn a_merge_an_older_build_ruled_counts_like_one_ruled_here() {
        for ruled_here_first in [false, true] {
            let dir = tempfile::tempdir().expect("tempdir");
            let path = dir.path().join(DB_FILE);
            let db = in_review(&path, &SENT);
            if ruled_here_first {
                rule(&db, 0, Verdict::Merge, Some("The office is in Iberia."));
            }
            rule_as_an_older_build(&path, 0, Verdict::Merge, "#0", now_ms() + 1000);

            let case = format!("ruled here first: {ruled_here_first}");
            let merged = [MERGED, SENT[2]];
            assert_eq!(rule(&db, 1, Verdict::Coexist, None), merged, "{case}");
            assert_eq!(rule(&db, 0, Verdict::Coexist, None), SENT, "{case}");
        }
    }

    /// Every command opens the base, so after an upgrade several of them find the old shape at
    /// once. The one that waits for the write lock gets it with the columns already added.
    #[test]
    fn two_processes_can_upgrade_one_base_at_the_same_time() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join(DB_FILE);
        drop(Db::open(&path).expect("create"));
        before_the_upgrade(&path);

        let mut conn = Connection::open(&path).expect("open");
        let same_base = path.clone();
        behind_another_writer(&mut conn, &path, move || Db::open(&same_base).map(drop));
        migrate(&mut conn).expect("the other process has added the columns");
        assert!(missing_columns(&conn).expect("columns").is_empty());
    }
}
