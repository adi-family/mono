//! The sweep itself: the one function the app (or, in this crate's own tests, a fixture) calls
//! once a tick, and the two traits WF-5's workflow engine implements to be that caller for real —
//! see the crate docs for why the seam sits here rather than this crate reading `.ts` files or
//! owning a run row of its own.

use jiff::Timestamp;

use crate::rule::ScheduleRule;
use crate::store::{Due, ScheduleStore};

/// Every workflow with at least one schedule trigger, as of this tick. Supplied by whatever reads
/// the workflow files (`on: schedule(cron, tz)`, spec section E) — this crate never parses one
/// itself.
///
/// A workflow is listed with all of its rules or not at all: the sweep takes a rule that is missing
/// for removed, and forgets how far it had come ([`ScheduleStore::reconcile`]). A workflow that is
/// missing may only have been unreadable, and keeps its place. If it is known to have no schedule
/// any more, that is for the caller to say, with [`ScheduleStore::forget`].
pub trait ScheduleSource {
    fn schedules(&self) -> Vec<ScheduleRule>;
}

/// What happens once a slot is due and already uniquely claimed (see [`ScheduleStore::resolve`]):
/// build whatever `due.run_key` demands — for WF-5, the run row and its root task. `pour` is never
/// called twice for the same `run_key`; it does not need its own dedupe.
pub trait RunPourer {
    fn pour(&self, due: &Due);
}

/// Sweep every schedule `source` reports, resolving each against `store` and calling `pourer` for
/// whatever is newly due. Returns what fired, in the order `source` listed its schedules — the
/// same shape `adi-agents`' own dispatch and goal ticks use for their own "what happened"
/// reports: only what actually fired is worth reporting, not every rule a tick found nothing to
/// do for.
///
/// A rule that fails to resolve (a cron expression or timezone that doesn't parse) is logged and
/// skipped, not propagated — one bad workflow file must never stop every other schedule in the
/// same tick. Only a store that cannot be [reconciled](ScheduleStore::reconcile) ends the tick:
/// resolving a rule whose cursor is still an older build's would take it for a new one, and lose
/// the slot it is owed. The next tick tries again.
pub fn tick(
    store: &ScheduleStore,
    source: &dyn ScheduleSource,
    pourer: &dyn RunPourer,
    now: Timestamp,
) -> Vec<Due> {
    let mut fired = Vec::new();
    let rules = source.schedules();
    if let Err(e) = store.reconcile(&rules) {
        tracing::warn!(error = %e, "schedule sweep skipped");
        return fired;
    }
    for rule in rules {
        match store.resolve(&rule, now) {
            Ok(Some(due)) => {
                pourer.pour(&due);
                fired.push(due);
            }
            Ok(None) => {}
            Err(e) => {
                tracing::warn!(
                    workflow = %rule.workflow, cron = %rule.cron, tz = %rule.tz, error = %e,
                    "schedule sweep could not resolve this rule"
                );
            }
        }
    }
    fired
}

#[cfg(test)]
mod tests {
    use super::*;
    use adi_config::Config;
    use std::cell::RefCell;

    fn scratch(tag: &str) -> ScheduleStore {
        let root = std::env::temp_dir().join(format!(
            "adi-schedules-sweep-{tag}-{}-{:?}",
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

    struct FixedSchedules(Vec<ScheduleRule>);
    impl ScheduleSource for FixedSchedules {
        fn schedules(&self) -> Vec<ScheduleRule> {
            self.0.clone()
        }
    }

    #[derive(Default)]
    struct RecordingPourer(RefCell<Vec<Due>>);
    impl RunPourer for RecordingPourer {
        fn pour(&self, due: &Due) {
            self.0.borrow_mut().push(due.clone());
        }
    }

    #[test]
    fn a_tick_with_nothing_due_pours_nothing() {
        let store = scratch("nothing-due");
        let source = FixedSchedules(vec![ScheduleRule::new("wf", "0 * * * * *", "UTC")]);
        let pourer = RecordingPourer::default();

        // First tick ever: establishes the cursor, never fires.
        assert!(tick(&store, &source, &pourer, utc(2026, 1, 1, 12, 0, 30)).is_empty());
        assert!(pourer.0.borrow().is_empty());
    }

    #[test]
    fn a_due_slot_is_poured_exactly_once_across_several_ticks() {
        let store = scratch("poured-once");
        let source = FixedSchedules(vec![ScheduleRule::new("wf", "0 * * * * *", "UTC")]);
        let pourer = RecordingPourer::default();

        tick(&store, &source, &pourer, utc(2026, 1, 1, 12, 0, 0));
        let fired = tick(&store, &source, &pourer, utc(2026, 1, 1, 12, 1, 0));
        assert_eq!(fired.len(), 1);
        assert_eq!(fired[0].run_key, "wf@2026-01-01T12:01:00Z");

        // The same instant swept again (the app's own tick loop runs every second, far more often
        // than this cron fires) pours nothing more.
        let again = tick(&store, &source, &pourer, utc(2026, 1, 1, 12, 1, 0));
        assert!(again.is_empty());
        assert_eq!(
            pourer.0.borrow().len(),
            1,
            "pour is called exactly once for this slot, ever"
        );
    }

    #[test]
    fn two_workflows_are_swept_independently_in_one_tick() {
        let store = scratch("two-workflows");
        let source = FixedSchedules(vec![
            ScheduleRule::new("a", "0 * * * * *", "UTC"),
            ScheduleRule::new("b", "0 * * * * *", "UTC"),
        ]);
        let pourer = RecordingPourer::default();
        tick(&store, &source, &pourer, utc(2026, 1, 1, 12, 0, 0));
        let fired = tick(&store, &source, &pourer, utc(2026, 1, 1, 12, 1, 0));
        let workflows: Vec<&str> = fired.iter().map(|d| d.workflow.as_str()).collect();
        assert_eq!(workflows, vec!["a", "b"]);
    }

    #[test]
    fn a_rule_that_fails_to_parse_is_skipped_without_stopping_the_rest() {
        let store = scratch("bad-rule-skipped");
        let source = FixedSchedules(vec![
            ScheduleRule::new("broken", "nonsense", "UTC"),
            ScheduleRule::new("fine", "0 * * * * *", "UTC"),
        ]);
        let pourer = RecordingPourer::default();
        tick(&store, &source, &pourer, utc(2026, 1, 1, 12, 0, 0));
        let fired = tick(&store, &source, &pourer, utc(2026, 1, 1, 12, 1, 0));
        assert_eq!(
            fired.len(),
            1,
            "the broken rule never fires, but the working one still does"
        );
        assert_eq!(fired[0].workflow, "fine");
    }

    /// Due every day at `hour`.
    fn daily(workflow: &str, hour: u32) -> ScheduleRule {
        ScheduleRule::new(workflow, format!("0 0 {hour} * * *"), "UTC")
    }

    /// The run keys that one sweep of `rules` pours.
    fn sweep(store: &ScheduleStore, rules: &[ScheduleRule], now: Timestamp) -> Vec<String> {
        let source = FixedSchedules(rules.to_vec());
        tick(store, &source, &RecordingPourer::default(), now)
            .into_iter()
            .map(|due| due.run_key)
            .collect()
    }

    fn discard(store: &ScheduleStore) {
        let _ = std::fs::remove_dir_all(store.dir().parent().expect("the scratch root"));
    }

    const NOTHING: [&str; 0] = [];

    #[test]
    fn an_edited_schedule_starts_from_now_and_so_does_one_that_is_put_back() {
        let nine = daily("wf", 9);
        for (tag, edited) in [
            ("edited-cron", daily("wf", 11)),
            // 08:00 UTC.
            (
                "edited-zone",
                ScheduleRule::new("wf", "0 0 9 * * *", "Europe/Berlin"),
            ),
        ] {
            let store = scratch(tag);
            let nine = std::slice::from_ref(&nine);
            sweep(&store, nine, utc(2026, 1, 1, 8, 0, 0));
            assert_eq!(
                sweep(&store, nine, utc(2026, 1, 1, 9, 0, 0)),
                ["wf@2026-01-01T09:00:00Z"]
            );

            assert_eq!(
                sweep(&store, &[edited], utc(2026, 1, 1, 12, 0, 0)),
                NOTHING,
                "{tag}: its slot had passed before the schedule was written"
            );
            assert_eq!(
                sweep(&store, nine, utc(2026, 1, 4, 12, 0, 0)),
                NOTHING,
                "{tag}: these slots passed while the schedule was not there"
            );
            assert_eq!(
                sweep(&store, nine, utc(2026, 1, 5, 9, 0, 0)),
                ["wf@2026-01-05T09:00:00Z"]
            );
            discard(&store);
        }
    }

    /// The later slot comes first, so that a cursor the two shared would pass the other one by.
    #[test]
    fn each_schedule_of_a_workflow_is_owed_its_own_missed_slot() {
        let store = scratch("own-cursors");
        let rules = [daily("wf", 11), daily("wf", 9)];
        sweep(&store, &rules, utc(2026, 1, 1, 12, 0, 0));
        assert_eq!(
            sweep(&store, &rules, utc(2026, 1, 2, 12, 0, 0)),
            ["wf@2026-01-02T11:00:00Z", "wf@2026-01-02T09:00:00Z"]
        );
        discard(&store);
    }

    /// What an older build leaves behind for `wf`: one cursor per workflow, in its own table.
    fn older_build_stopped_at(store: &ScheduleStore, slot: &str) -> rusqlite::Connection {
        store.poured("wf").expect("create the database");
        let db = rusqlite::Connection::open(store.dir().join("schedules.db")).expect("open");
        db.execute("INSERT INTO schedule_cursor VALUES ('wf', ?1, 0)", [slot])
            .expect("a cursor of an older build");
        db
    }

    #[test]
    fn a_cursor_left_by_an_older_build_becomes_that_of_every_schedule_of_its_workflow() {
        let store = scratch("older-build");
        older_build_stopped_at(&store, "2026-01-01T17:00:00Z");

        let (nine, eleven) = (daily("wf", 9), daily("wf", 11));
        let noon = utc(2026, 1, 2, 12, 0, 0);
        assert_eq!(
            sweep(&store, &[eleven.clone(), nine.clone()], noon),
            ["wf@2026-01-02T11:00:00Z", "wf@2026-01-02T09:00:00Z"]
        );
        assert_eq!(
            sweep(&store, &[eleven, nine, daily("wf", 10)], noon),
            NOTHING,
            "a schedule added later has nothing to do with that cursor"
        );
        discard(&store);
    }

    /// It finds no cursor either, once this build has moved it, and starts from now every time.
    #[test]
    fn an_older_build_sweeping_the_same_store_does_not_carry_a_schedule_past_its_slot() {
        let store = scratch("both-builds");
        let nine = [daily("wf", 9)];
        sweep(&store, &nine, utc(2026, 1, 1, 12, 0, 0));
        older_build_stopped_at(&store, "2026-01-02T09:00:01Z");
        assert_eq!(
            sweep(&store, &nine, utc(2026, 1, 2, 9, 0, 2)),
            ["wf@2026-01-02T09:00:00Z"]
        );
        discard(&store);
    }

    #[test]
    fn a_sweep_that_cannot_move_an_older_cursor_leaves_its_slot_to_the_next_one() {
        let store = scratch("cannot-move");
        let db = older_build_stopped_at(&store, "2026-01-01T17:00:00Z");
        db.execute_batch(
            "CREATE TRIGGER refuse BEFORE DELETE ON schedule_cursor
             BEGIN SELECT RAISE(ABORT, 'refused'); END",
        )
        .expect("refuse");
        let nine = [daily("wf", 9)];
        let noon = utc(2026, 1, 2, 12, 0, 0);
        assert_eq!(sweep(&store, &nine, noon), NOTHING);

        db.execute_batch("DROP TRIGGER refuse").expect("allow");
        drop(db);
        assert_eq!(sweep(&store, &nine, noon), ["wf@2026-01-02T09:00:00Z"]);
        discard(&store);
    }

    /// Which is what happens to one whose file cannot be read for a moment.
    #[test]
    fn a_workflow_left_out_of_a_sweep_is_still_owed_what_it_missed() {
        let store = scratch("left-out");
        let both = [daily("a", 9), daily("b", 9)];
        sweep(&store, &both, utc(2026, 1, 1, 12, 0, 0));
        assert_eq!(
            sweep(&store, &both[..1], utc(2026, 1, 2, 9, 0, 0)),
            ["a@2026-01-02T09:00:00Z"]
        );
        assert_eq!(
            sweep(&store, &both, utc(2026, 1, 2, 12, 0, 0)),
            ["b@2026-01-02T09:00:00Z"]
        );
        discard(&store);
    }
}
