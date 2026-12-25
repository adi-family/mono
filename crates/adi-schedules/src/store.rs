//! `schedules.db`, under the `schedules` module dir — one file of its own, for the same reason
//! `adi-tasks`' `tasks.db` and `adi-agents`' `sessions.db` are each their own file rather than
//! sharing the platform-wide `db/global.db`: this is bookkeeping the dispatcher-equivalent sweep
//! owns, not a user's own data.
//!
//! Two tables, and the whole point of this module is that both are updated in the same write
//! transaction as the slot computation that decided them:
//!
//! * `schedule_rule_cursor` — one row per rule (a workflow, its cron and its timezone), the last
//!   slot [`crate::slots::due`] resolved to, fire or skip. The anchor every later evaluation
//!   computes *from*. A rule with no row is new, and starts from now.
//! * `poured_runs` — one row per `wf@slot` run key that has ever actually fired, the unique claim
//!   the spec asks for. A `UNIQUE` index is the real guarantee (two processes racing the same
//!   slot can't both win); the single-process sweep loop calling [`crate::tick`] never needs to
//!   race itself, but nothing here assumes that.
//!
//! A third, `schedule_cursor`, is where older builds keep their one cursor per workflow. This build
//! never adds to it, and [`ScheduleStore::reconcile`] takes over what it finds there.

use std::collections::BTreeMap;
use std::path::PathBuf;

use jiff::Timestamp;
use rusqlite::{Connection, OptionalExtension, TransactionBehavior};

use adi_config::Config;

use crate::error::{Error, Result};
use crate::rule::ScheduleRule;
use crate::slots;

/// The config module this store persists under: `~/.adi/mono/schedules`.
const MODULE: &str = "schedules";
const DB_FILE: &str = "schedules.db";

const PRAGMAS: &str = "\
    pragma busy_timeout = 5000;\n\
    pragma journal_mode = WAL;\n\
    pragma synchronous = NORMAL;\n";

const SCHEMA: &str = "\
CREATE TABLE IF NOT EXISTS schedule_rule_cursor (
    workflow      TEXT    NOT NULL,
    cron          TEXT    NOT NULL,
    tz            TEXT    NOT NULL,
    last_slot_utc TEXT    NOT NULL,
    updated_at    INTEGER NOT NULL,
    PRIMARY KEY (workflow, cron, tz)
);
CREATE TABLE IF NOT EXISTS schedule_cursor (
    workflow      TEXT    NOT NULL PRIMARY KEY,
    last_slot_utc TEXT    NOT NULL,
    updated_at    INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS poured_runs (
    run_key    TEXT    NOT NULL PRIMARY KEY,
    workflow   TEXT    NOT NULL,
    slot_utc   TEXT    NOT NULL,
    poured_at  INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS poured_runs_workflow ON poured_runs (workflow);
";

/// One claimed, due-to-fire slot — `run_key` already belongs to this call and no other, by the
/// time it comes back from [`ScheduleStore::resolve`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Due {
    pub workflow: String,
    pub slot: Timestamp,
    /// `${workflow}@${slot}` — spec section D's run key, RFC 3339 UTC to the second.
    pub run_key: String,
}

fn run_key(workflow: &str, slot: Timestamp) -> String {
    format!("{workflow}@{slot:.0}")
}

/// The schedule sweep's own store: the cursor every rule resolves against, and the claim that
/// makes a `wf@slot` run key fire at most once, ever.
#[derive(Debug, Clone)]
pub struct ScheduleStore {
    config: Config,
}

impl Default for ScheduleStore {
    fn default() -> Self {
        Self::open()
    }
}

impl ScheduleStore {
    /// Open the store backed by the standard config (`~/.adi/mono`, honoring `$ADI_DIR`).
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

    /// The `schedules` module directory: `~/.adi/mono/schedules` (where `schedules.db` lives).
    #[must_use]
    pub fn dir(&self) -> PathBuf {
        self.config.module(MODULE).dir().to_path_buf()
    }

    fn db_path(&self) -> PathBuf {
        self.dir().join(DB_FILE)
    }

    fn connect(&self) -> Result<Connection> {
        let path = self.db_path();
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent).map_err(|e| {
                Error::Store(anyhow::anyhow!("couldn't create {}: {e}", parent.display()))
            })?;
        }
        let conn = Connection::open(&path)
            .map_err(|e| Error::Store(anyhow::anyhow!("couldn't open {}: {e}", path.display())))?;
        conn.execute_batch(PRAGMAS).map_err(|e| {
            Error::Store(anyhow::anyhow!(
                "couldn't configure the schedule database: {e}"
            ))
        })?;
        conn.execute_batch(SCHEMA).map_err(|e| {
            Error::Store(anyhow::anyhow!("couldn't create the schedule schema: {e}"))
        })?;
        Ok(conn)
    }

    /// `rule`'s cursor — the last slot any evaluation resolved to, fire or skip — or `None` for a
    /// rule that is new to this store.
    ///
    /// # Errors
    /// [`Error::Store`] on a read failure.
    pub fn cursor(&self, rule: &ScheduleRule) -> Result<Option<Timestamp>> {
        let conn = self.connect()?;
        cursor_on(&conn, rule)
    }

    /// Bring the cursors in line with `rules`, which is everything one sweep lists, before any of
    /// them is [resolved](Self::resolve):
    ///
    /// * A rule that its workflow no longer lists loses its cursor. Should it come back, it starts
    ///   from now like any new one, and the slots it has passed in between are not owed.
    /// * A cursor that an older build kept for a whole workflow goes to each of its rules, except
    ///   to one that has its own: every slot the older build fired since then is claimed, and the
    ///   others are still owed.
    ///
    /// A workflow with no rule in `rules` keeps its cursors, since it may only have been
    /// unreadable for a moment. What it misses meanwhile is owed. If it is known to have no
    /// schedule any more, [`forget`](Self::forget) is what drops them.
    ///
    /// # Errors
    /// [`Error::Store`] on a read/write failure, and nothing has changed then.
    pub fn reconcile(&self, rules: &[ScheduleRule]) -> Result<()> {
        // So that a machine without schedules does not get a database opened every second.
        if rules.is_empty() {
            return Ok(());
        }
        reconcile_on(&mut self.connect()?, rules)
            .map_err(|e| Error::Store(anyhow::anyhow!("couldn't reconcile the cursors: {e}")))
    }

    /// Drop every cursor of `workflow`, so that its rules start from now when they are next swept.
    /// For one that is about to be switched on again, or whose last schedule was taken out: what
    /// passes while it is off, or without a schedule, is not owed.
    ///
    /// # Errors
    /// [`Error::Store`] on a write failure, and nothing is dropped then.
    pub fn forget(&self, workflow: &str) -> Result<()> {
        // Most workflows never had a schedule. They are no reason to create a database.
        if matches!(self.db_path().try_exists(), Ok(false)) {
            return Ok(());
        }
        forget_on(&mut self.connect()?, workflow)
            .map_err(|e| Error::Store(anyhow::anyhow!("couldn't drop a workflow's cursors: {e}")))
    }

    /// Every `wf@slot` run key this store has ever claimed for `workflow`, oldest first — the
    /// audit trail behind [`resolve`](Self::resolve)'s claim, and what a test asserts against to
    /// show a slot fired exactly once.
    ///
    /// # Errors
    /// [`Error::Store`] on a read failure.
    pub fn poured(&self, workflow: &str) -> Result<Vec<Due>> {
        let conn = self.connect()?;
        let mut stmt = conn
            .prepare(
                "SELECT run_key, workflow, slot_utc FROM poured_runs \
                 WHERE workflow = ?1 ORDER BY poured_at, run_key",
            )
            .map_err(|e| Error::Store(anyhow::anyhow!("couldn't read poured runs: {e}")))?;
        let rows = stmt
            .query_map([workflow], |row| {
                let run_key: String = row.get(0)?;
                let workflow: String = row.get(1)?;
                let slot_utc: String = row.get(2)?;
                Ok((run_key, workflow, slot_utc))
            })
            .map_err(|e| Error::Store(anyhow::anyhow!("couldn't read poured runs: {e}")))?;
        let mut out = Vec::new();
        for row in rows {
            let (run_key, workflow, slot_utc) =
                row.map_err(|e| Error::Store(anyhow::anyhow!("couldn't read a poured run: {e}")))?;
            out.push(Due {
                workflow,
                slot: parse_slot(&slot_utc)?,
                run_key,
            });
        }
        Ok(out)
    }

    /// Resolve `rule` against this store's own cursor, advance the cursor, and claim the run key —
    /// all inside one write transaction, so a crash between "decided to fire" and "recorded that
    /// we did" can't leave the two disagreeing. Returns the claimed [`Due`] only when this call is
    /// the one allowed to pour it: nothing due, a backlog dropped under `catchUp: skip`, or a slot
    /// some earlier call already claimed (another process racing the same workflow, in practice)
    /// all come back `None` alike — there is nothing left for the caller to do differently between
    /// them.
    ///
    /// # Errors
    /// [`Error::InvalidCron`] / [`Error::UnknownTimezone`] if `rule` itself doesn't parse,
    /// [`Error::Store`] on a read/write failure.
    pub fn resolve(&self, rule: &ScheduleRule, now: Timestamp) -> Result<Option<Due>> {
        let mut conn = self.connect()?;
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(|e| Error::Store(anyhow::anyhow!("couldn't start a transaction: {e}")))?;

        let last = cursor_on(&tx, rule)?;
        let resolved = slots::due(rule, last, now)?;

        if let Some(advance_to) = resolved.advance_to {
            tx.execute(
                "INSERT INTO schedule_rule_cursor (workflow, cron, tz, last_slot_utc, updated_at) \
                 VALUES (?1, ?2, ?3, ?4, ?5) \
                 ON CONFLICT (workflow, cron, tz) DO UPDATE SET \
                     last_slot_utc = excluded.last_slot_utc, updated_at = excluded.updated_at",
                rusqlite::params![
                    rule.workflow,
                    rule.cron,
                    rule.tz,
                    format!("{advance_to:.0}"),
                    now.as_second(),
                ],
            )
            .map_err(|e| Error::Store(anyhow::anyhow!("couldn't advance the cursor: {e}")))?;
        }

        let due = match resolved.fire {
            None => None,
            Some(slot) => {
                let key = run_key(&rule.workflow, slot);
                let claimed = tx
                    .execute(
                        "INSERT OR IGNORE INTO poured_runs (run_key, workflow, slot_utc, poured_at) \
                         VALUES (?1, ?2, ?3, ?4)",
                        rusqlite::params![
                            key,
                            rule.workflow,
                            format!("{slot:.0}"),
                            now.as_second(),
                        ],
                    )
                    .map_err(|e| Error::Store(anyhow::anyhow!("couldn't claim a run key: {e}")))?;
                (claimed == 1).then_some(Due {
                    workflow: rule.workflow.clone(),
                    slot,
                    run_key: key,
                })
            }
        };

        tx.commit().map_err(|e| {
            Error::Store(anyhow::anyhow!(
                "couldn't commit the schedule transaction: {e}"
            ))
        })?;
        Ok(due)
    }
}

fn cursor_on(conn: &Connection, rule: &ScheduleRule) -> Result<Option<Timestamp>> {
    let stored: Option<String> = conn
        .query_row(
            "SELECT last_slot_utc FROM schedule_rule_cursor \
             WHERE workflow = ?1 AND cron = ?2 AND tz = ?3",
            [&rule.workflow, &rule.cron, &rule.tz],
            |row| row.get(0),
        )
        .optional()
        .map_err(|e| Error::Store(anyhow::anyhow!("couldn't read the cursor: {e}")))?;
    stored.map(|s| parse_slot(&s)).transpose()
}

/// [`ScheduleStore::reconcile`], as one transaction. Every sweep comes here and hardly any has
/// something to write, so it looks before it takes the write lock.
fn reconcile_on(conn: &mut Connection, rules: &[ScheduleRule]) -> rusqlite::Result<()> {
    let mut listed: BTreeMap<&str, Vec<&ScheduleRule>> = BTreeMap::new();
    for rule in rules {
        listed.entry(&rule.workflow).or_default().push(rule);
    }
    let mut inherited: Vec<String> = conn
        .prepare("SELECT workflow FROM schedule_cursor")?
        .query_map([], |row| row.get(0))?
        .collect::<rusqlite::Result<_>>()?;
    inherited.retain(|workflow| listed.contains_key(workflow.as_str()));
    let mut unlisted: Vec<[String; 3]> = conn
        .prepare("SELECT workflow, cron, tz FROM schedule_rule_cursor")?
        .query_map([], |row| Ok([row.get(0)?, row.get(1)?, row.get(2)?]))?
        .collect::<rusqlite::Result<_>>()?;
    unlisted.retain(|[workflow, cron, tz]| {
        listed
            .get(workflow.as_str())
            .is_some_and(|own| own.iter().all(|r| r.cron != *cron || r.tz != *tz))
    });
    if inherited.is_empty() && unlisted.is_empty() {
        return Ok(());
    }

    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    for workflow in &inherited {
        for rule in &listed[workflow.as_str()] {
            tx.execute(
                "INSERT OR IGNORE INTO schedule_rule_cursor \
                     (workflow, cron, tz, last_slot_utc, updated_at) \
                 SELECT workflow, ?2, ?3, last_slot_utc, updated_at \
                 FROM schedule_cursor WHERE workflow = ?1",
                [workflow, &rule.cron, &rule.tz],
            )?;
        }
        tx.execute(
            "DELETE FROM schedule_cursor WHERE workflow = ?1",
            [workflow],
        )?;
    }
    for rule in unlisted {
        tx.execute(
            "DELETE FROM schedule_rule_cursor WHERE workflow = ?1 AND cron = ?2 AND tz = ?3",
            rule,
        )?;
    }
    tx.commit()
}

/// [`ScheduleStore::forget`], as one transaction. The older table is cleared too, since the build
/// that switches a workflow on need not be the one that sweeps it.
fn forget_on(conn: &mut Connection, workflow: &str) -> rusqlite::Result<()> {
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    for table in ["schedule_rule_cursor", "schedule_cursor"] {
        tx.execute(
            &format!("DELETE FROM {table} WHERE workflow = ?1"),
            [workflow],
        )?;
    }
    tx.commit()
}

fn parse_slot(s: &str) -> Result<Timestamp> {
    s.parse::<Timestamp>()
        .map_err(|e| Error::Store(anyhow::anyhow!("couldn't parse a stored slot {s:?}: {e}")))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scratch(tag: &str) -> ScheduleStore {
        let root = std::env::temp_dir().join(format!(
            "adi-schedules-store-{tag}-{}-{:?}",
            std::process::id(),
            std::thread::current().id(),
        ));
        let _ = std::fs::remove_dir_all(&root);
        ScheduleStore::with_config(Config::with_root(root))
    }

    fn utc(y: i32, mo: u32, d: u32, h: u32, mi: u32, s: u32) -> Timestamp {
        format!("{y:04}-{mo:02}-{d:02}T{h:02}:{mi:02}:{s:02}Z")
            .parse()
            .expect("valid instant")
    }

    #[test]
    fn existing_cursor_strings_and_run_keys_keep_their_wire_format() {
        let expected = utc(2026, 1, 1, 12, 0, 0);
        assert_eq!(parse_slot("2026-01-01T12:00:00Z").unwrap(), expected);
        assert_eq!(parse_slot("2026-01-01T13:00:00+01:00").unwrap(), expected);
        let fractional = parse_slot("2026-01-01T12:00:00.123456789Z").unwrap();
        assert_eq!(run_key("wf", fractional), "wf@2026-01-01T12:00:00Z");
    }

    #[test]
    fn a_fresh_workflow_has_no_cursor_and_resolving_it_sets_one_with_no_fire() {
        let store = scratch("fresh");
        let rule = ScheduleRule::new("wf", "0 * * * * *", "UTC");
        assert_eq!(store.cursor(&rule).expect("read"), None);

        let now = utc(2026, 1, 1, 12, 0, 30);
        assert_eq!(store.resolve(&rule, now).expect("resolve"), None);
        assert_eq!(store.cursor(&rule).expect("read"), Some(now));
        assert!(store.poured("wf").expect("poured").is_empty());
    }

    #[test]
    fn a_due_slot_is_claimed_exactly_once_even_if_resolved_twice() {
        let store = scratch("claim-once");
        let rule = ScheduleRule::new("wf", "0 * * * * *", "UTC");
        store
            .resolve(&rule, utc(2026, 1, 1, 12, 0, 0))
            .expect("seed cursor");

        let now = utc(2026, 1, 1, 12, 1, 30);
        let first = store.resolve(&rule, now).expect("resolve").expect("due");
        assert_eq!(first.slot, utc(2026, 1, 1, 12, 1, 0));
        assert_eq!(first.run_key, "wf@2026-01-01T12:01:00Z");

        // Simulate a racing second claim attempt at the *same* slot by rewinding the cursor back:
        // the unique index on `poured_runs`, not the cursor, is what must refuse the double-fire.
        let conn = store.connect().expect("connect");
        conn.execute(
            "UPDATE schedule_rule_cursor SET last_slot_utc = ?1 WHERE workflow = 'wf'",
            [format!("{:.0}", utc(2026, 1, 1, 12, 0, 0))],
        )
        .expect("rewind");
        assert_eq!(
            store.resolve(&rule, now).expect("resolve again"),
            None,
            "the same slot must never be claimed twice"
        );
        assert_eq!(store.poured("wf").expect("poured").len(), 1);
    }

    #[test]
    fn two_workflows_keep_independent_cursors() {
        let store = scratch("independent");
        let a = ScheduleRule::new("a", "0 * * * * *", "UTC");
        let b = ScheduleRule::new("b", "0 * * * * *", "UTC");
        store.resolve(&a, utc(2026, 1, 1, 0, 0, 0)).expect("seed a");
        store.resolve(&b, utc(2026, 1, 1, 6, 0, 0)).expect("seed b");

        assert_eq!(store.cursor(&a).expect("a"), Some(utc(2026, 1, 1, 0, 0, 0)));
        assert_eq!(store.cursor(&b).expect("b"), Some(utc(2026, 1, 1, 6, 0, 0)));
    }

    /// Somebody else may be writing for as long as they like: a sweep checks this every second.
    #[test]
    fn cursors_that_match_the_schedules_are_reconciled_without_the_write_lock() {
        let store = scratch("lock-free");
        let rule = ScheduleRule::new("wf", "0 * * * * *", "UTC");
        let now = utc(2026, 1, 1, 12, 0, 0);
        store.resolve(&rule, now).expect("seed cursor");

        let mut writer = store.connect().expect("connect");
        let writing = writer
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .expect("the write lock");
        store
            .reconcile(std::slice::from_ref(&rule))
            .expect("reconcile");
        drop(writing);
        drop(writer);
        assert_eq!(store.cursor(&rule).expect("read"), Some(now));
        std::fs::remove_dir_all(store.config.root()).ok();
    }

    #[test]
    fn forgetting_a_workflow_drops_all_of_its_cursors_and_nobody_elses() {
        let store = scratch("forget");
        let now = utc(2026, 1, 1, 12, 0, 0);
        let rules = [
            ScheduleRule::new("a", "0 0 9 * * *", "UTC"),
            ScheduleRule::new("a", "0 0 17 * * *", "UTC"),
            ScheduleRule::new("b", "0 0 9 * * *", "UTC"),
        ];
        for rule in &rules {
            store.resolve(rule, now).expect("seed cursor");
        }
        let conn = store.connect().expect("connect");
        conn.execute(
            "INSERT INTO schedule_cursor SELECT DISTINCT workflow, last_slot_utc, 0 \
             FROM schedule_rule_cursor",
            [],
        )
        .expect("the cursors of an older build");

        store.forget("a").expect("forget");
        let left: String = conn
            .query_row(
                "SELECT group_concat(workflow) FROM schedule_cursor",
                [],
                |row| row.get(0),
            )
            .expect("read");
        assert_eq!(left, "b");
        drop(conn);
        assert_eq!(
            rules.map(|rule| store.cursor(&rule).expect("read")),
            [None, None, Some(now)]
        );
        std::fs::remove_dir_all(store.config.root()).ok();
    }

    #[test]
    fn a_backlog_claims_only_the_slot_it_actually_fires() {
        let store = scratch("backlog-claim");
        let rule = ScheduleRule::new("wf", "0 * * * * *", "UTC");
        store
            .resolve(&rule, utc(2026, 1, 1, 12, 0, 0))
            .expect("seed cursor");

        // Five minutes with no tick: a real backlog.
        let due = store
            .resolve(&rule, utc(2026, 1, 1, 12, 5, 30))
            .expect("resolve")
            .expect("one fire");
        assert_eq!(due.slot, utc(2026, 1, 1, 12, 5, 0));
        assert_eq!(
            store.poured("wf").expect("poured").len(),
            1,
            "never one row per missed slot"
        );
    }
}
