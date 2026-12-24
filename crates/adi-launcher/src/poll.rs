//! When to ask `adi-mono status` again, and which answer counts.
//!
//! One status call on Windows is eight processes or more: the CLI, and a `schtasks` or a
//! `tasklist` for nearly everything it has to find out. All the tray makes of the answer is a
//! tooltip and a menu, which nobody sees except while the pointer is over the icon. So the calls
//! come every two seconds only when somebody may be about to look or a command has just ended,
//! and once a minute otherwise. The macOS app draws the same line in its `StatusPoll.swift`.
//!
//! No Win32 and no clock in here: the caller says what has happened and when. That is what lets
//! the rules be tested in virtual time, and on the Mac this crate is written on.

use std::time::{Duration, Instant};

use crate::cli::Report;

/// The pause between two calls while somebody may be looking, and for [`SETTLING`].
const FAST: Duration = Duration::from_secs(2);

/// The pause between two calls while nobody is looking. There are calls at all then because the
/// tooltip and the menu open with what is known, and this is how old that can be.
const SLOW: Duration = Duration::from_secs(60);

/// How long the calls stay fast after a command. Services come up one after another, and this is
/// as long as the tray waits for the first of them.
const SETTLING: Duration = Duration::from_secs(30);

/// How long a call may take. One that hangs holds back the next for this long and no longer, and
/// [`cli::report`](crate::cli::report) stops it then, so that hung calls do not pile up either.
pub const PATIENCE: Duration = Duration::from_secs(30);

/// A status call, by its place in the order in which they were made.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, PartialOrd, Ord)]
pub struct Call(u64);

/// What has become of the latest call.
#[derive(Debug, Clone, Copy, Default)]
enum Latest {
    /// There is none that can say what is true now: nothing has been asked yet, or a command has
    /// ended since.
    #[default]
    Void,
    Asked(Instant),
    Answered {
        asked: Instant,
        at: Instant,
    },
}

/// What the tray knows, and when it should ask again.
#[derive(Debug, Default)]
pub struct StatusPoll {
    known: Report,
    /// The latest call, which is also the number of calls so far.
    made: Call,
    latest: Latest,
    /// Only a call made after this one can say something newer than `known`.
    outdated: Call,
    /// Somebody may have been about to look since the latest call.
    wanted: bool,
    /// Until when the last command keeps the calls fast.
    settled: Option<Instant>,
}

impl StatusPoll {
    /// The last answer that counted. A failed call does not clear it: one CLI invocation that
    /// could not run is not the same as ADI being off, and a tooltip that blinks between the two
    /// is a liar.
    pub fn known(&self) -> &Report {
        &self.known
    }

    /// How long until the next call is due; zero is now.
    ///
    /// Counted from the end of the latest call and not from its start, so that calls which take
    /// seconds on a busy machine do not run back to back. But the start decides whether a command
    /// still keeps them fast: a call that hangs right after the command ends no sooner than
    /// [`SETTLING`] does, and would leave the tray with the state from before the command for
    /// [`SLOW`] on top of that.
    pub fn wait(&self, now: Instant) -> Duration {
        let (asked, since, at_least) = match self.latest {
            Latest::Void => return Duration::ZERO,
            Latest::Asked(at) => (at, at, PATIENCE),
            Latest::Answered { asked, at } => (asked, at, Duration::ZERO),
        };
        let settling = self.settled.is_some_and(|until| asked < until);
        let pace = if self.wanted || settling { FAST } else { SLOW };
        (since + pace.max(at_least)).saturating_duration_since(now)
    }

    /// A call is being made now, whether it was due or somebody could not wait for that.
    pub fn call(&mut self, now: Instant) -> Call {
        self.made.0 += 1;
        self.latest = Latest::Asked(now);
        self.wanted = false;
        self.made
    }

    /// The answer to `call`, or `None` because it has failed. Says whether it is news.
    ///
    /// Not every answer is. The call after a command does not wait for one that is still under
    /// way from before it, so answers can come out of order, and the older one would put a state
    /// back that is over.
    pub fn answered(&mut self, call: Call, answer: Option<Report>, now: Instant) -> bool {
        if call == self.made
            && let Latest::Asked(asked) = self.latest
        {
            self.latest = Latest::Answered { asked, at: now };
        }
        match answer {
            Some(report) if call > self.outdated => {
                self.outdated = call;
                self.known = report;
                true
            }
            _ => false,
        }
    }

    /// Somebody may be about to look: the pointer moves over the icon, or the menu opens. Says
    /// whether the next call is due earlier for it.
    ///
    /// It is not while the latest one is under two seconds old. The pointer reports every step it
    /// takes across the icon, and all of them together are worth one call.
    pub fn attend(&mut self, now: Instant) -> bool {
        let recent = match self.latest {
            Latest::Void => true,
            Latest::Asked(at) | Latest::Answered { at, .. } => {
                now.saturating_duration_since(at) < FAST
            }
        };
        if recent || self.wanted {
            return false;
        }
        self.wanted = true;
        true
    }

    /// A command has ended. What was asked before may have been answered from the state before
    /// it, so none of that counts any more, and a call is due now.
    pub fn commanded(&mut self, now: Instant) {
        self.outdated = self.made;
        self.latest = Latest::Void;
        self.settled = Some(now + SETTLING);
    }

    /// Whether an answer is on its way, or about to be asked for, that is worth waiting for
    /// before acting on [`known`](Self::known).
    pub fn expecting(&self, now: Instant) -> bool {
        matches!(self.latest, Latest::Asked(_)) || self.wait(now).is_zero()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const TICK: Duration = Duration::from_millis(100);
    const SECOND: Duration = Duration::from_secs(1);
    const MINUTE: Duration = Duration::from_secs(60);

    fn running(any_running: bool) -> Report {
        Report {
            any_running,
            ..Report::default()
        }
    }

    /// The poll thread of `tray.rs` in virtual time. Like that one it sleeps until the time it was
    /// told, or until it is rung, so a change that should have rung it and did not is a late call.
    struct Tray {
        poll: StatusPoll,
        start: Instant,
        now: Instant,
        wakes: Instant,
        rung: bool,
        /// How long a call made now takes. `None` is one that hangs, and never answers.
        takes: Option<Duration>,
        /// The calls that will be answered, and when.
        under_way: Vec<(Call, Instant)>,
        /// When each call was made, from the start.
        calls: Vec<Duration>,
    }

    impl Tray {
        fn new(takes: Option<Duration>) -> Self {
            let start = Instant::now();
            Self {
                poll: StatusPoll::default(),
                start,
                now: start,
                wakes: start,
                rung: false,
                takes,
                under_way: Vec::new(),
                calls: Vec::new(),
            }
        }

        /// Let `time` pass, with `each` happening on every tick of it. The calls made meanwhile.
        fn pass(&mut self, time: Duration, each: fn(&mut Self)) -> Vec<Duration> {
            let before = self.calls.len();
            let end = self.now + time;
            while self.now < end {
                each(self);
                self.answer();
                if self.rung || self.now >= self.wakes {
                    self.look();
                }
                self.now += TICK;
            }
            self.calls[before..].to_vec()
        }

        fn look(&mut self) {
            self.rung = false;
            if self.poll.wait(self.now).is_zero() {
                let call = self.poll.call(self.now);
                self.under_way
                    .extend(self.takes.map(|takes| (call, self.now + takes)));
                self.calls.push(self.now - self.start);
            }
            self.wakes = self.now + self.poll.wait(self.now);
        }

        fn answer(&mut self) {
            let now = self.now;
            for (call, _) in self.under_way.extract_if(.., |(_, at)| *at <= now) {
                self.poll.answered(call, Some(running(true)), now);
                self.rung = true;
            }
        }

        fn point(&mut self) {
            self.rung |= self.poll.attend(self.now);
        }

        fn command(&mut self) {
            self.poll.commanded(self.now);
            self.rung = true;
        }
    }

    fn nothing(_: &mut Tray) {}

    fn gaps(calls: &[Duration]) -> Vec<Duration> {
        calls
            .windows(2)
            .map(|pair| pair[1].saturating_sub(pair[0]))
            .collect()
    }

    #[test]
    fn a_tray_nobody_looks_at_makes_a_call_a_minute() {
        let mut tray = Tray::new(Some(SECOND));
        let calls = tray.pass(60 * MINUTE, nothing);
        assert!((55..=60).contains(&calls.len()), "{}", calls.len());
    }

    #[test]
    fn the_pointer_over_the_icon_gets_a_call_at_once_and_then_one_every_two_seconds() {
        let mut tray = Tray::new(Some(SECOND));
        tray.pass(30 * SECOND, nothing);

        let calls = tray.pass(20 * SECOND, Tray::point);
        assert_eq!(calls[0], 30 * SECOND);
        assert!(calls.len() >= 6, "{calls:?}");
        assert!(
            gaps(&calls)
                .iter()
                .all(|gap| (FAST..=FAST + SECOND + TICK).contains(gap)),
            "{calls:?}"
        );

        let after = tray.pass(10 * MINUTE, nothing);
        assert!(
            after.len() <= 11,
            "it goes back to a call a minute: {after:?}"
        );
    }

    #[test]
    fn a_pointer_on_its_way_across_the_icon_is_worth_one_call() {
        let mut tray = Tray::new(Some(SECOND));
        tray.pass(30 * SECOND, nothing);
        tray.pass(5 * TICK, Tray::point);
        tray.pass(30 * SECOND, nothing);
        assert_eq!(tray.calls, [Duration::ZERO, 30 * SECOND]);
    }

    #[test]
    fn a_command_gets_a_call_at_once_and_fast_ones_until_the_services_are_up() {
        let mut tray = Tray::new(Some(SECOND));
        tray.pass(30 * SECOND, nothing);

        tray.command();
        let calls = tray.pass(SETTLING, nothing);
        assert_eq!(calls[0], 30 * SECOND);
        assert!(calls.len() >= 9, "{calls:?}");

        let after = tray.pass(10 * MINUTE, nothing);
        assert!(
            after.len() <= 11,
            "it goes back to a call a minute: {after:?}"
        );
    }

    #[test]
    fn a_command_does_not_wait_for_a_call_that_is_under_way() {
        let mut tray = Tray::new(None);
        tray.pass(5 * SECOND, nothing);
        tray.command();
        assert_eq!(tray.pass(SECOND, nothing), [5 * SECOND]);
    }

    #[test]
    fn a_call_that_hangs_holds_back_the_next_but_not_for_good() {
        let mut tray = Tray::new(None);
        let calls = tray.pass(5 * MINUTE, Tray::point);
        assert_eq!(calls.len(), 10, "{calls:?}");
        assert!(gaps(&calls).iter().all(|gap| *gap == PATIENCE), "{calls:?}");
        assert!(!tray.poll.known().any_running);

        tray.takes = Some(SECOND);
        tray.pass(PATIENCE + SECOND + TICK, nothing);
        assert!(
            tray.poll.known().any_running,
            "a CLI that recovers is heard"
        );
    }

    #[test]
    fn a_call_that_hangs_after_a_command_does_not_use_up_the_fast_ones() {
        // `cli::report` gives up a moment after the time for a call is over.
        let given_up = PATIENCE + TICK;
        let start = Instant::now();
        let mut poll = StatusPoll::default();
        poll.commanded(start);
        let call = poll.call(start);
        poll.answered(call, None, start + given_up);
        assert_eq!(poll.wait(start + given_up), FAST);

        let next = start + given_up + FAST;
        let call = poll.call(next);
        poll.answered(call, None, next + given_up);
        assert_eq!(
            poll.wait(next + given_up),
            SLOW,
            "a CLI that goes on hanging does not keep them fast"
        );
    }

    #[test]
    fn slow_calls_leave_the_machine_a_pause_between_them() {
        let mut tray = Tray::new(Some(5 * SECOND));
        let calls = tray.pass(MINUTE, Tray::point);
        assert!(
            gaps(&calls).iter().all(|gap| *gap >= 5 * SECOND + FAST),
            "{calls:?}"
        );
    }

    #[test]
    fn an_answer_from_before_a_command_is_dropped_after_it() {
        let now = Instant::now();
        let mut poll = StatusPoll::default();
        let before = poll.call(now);
        poll.commanded(now);

        assert!(!poll.answered(before, Some(running(true)), now));
        assert!(!poll.known().any_running);
        assert!(
            poll.wait(now).is_zero(),
            "nor is it an answer to the call the command makes due"
        );

        let after = poll.call(now);
        assert!(poll.answered(after, Some(running(true)), now));
        assert!(poll.known().any_running);
    }

    #[test]
    fn a_late_answer_does_not_replace_a_newer_one() {
        let now = Instant::now();
        let mut poll = StatusPoll::default();
        let first = poll.call(now);
        let second = poll.call(now);
        assert!(poll.answered(second, Some(running(true)), now));
        assert!(!poll.answered(first, Some(running(false)), now));
        assert!(poll.known().any_running);
    }

    #[test]
    fn an_older_answer_does_not_end_the_wait_for_the_latest_call() {
        let now = Instant::now();
        let mut poll = StatusPoll::default();
        let first = poll.call(now);
        poll.call(now);
        assert!(poll.answered(first, Some(running(true)), now));
        assert_eq!(poll.wait(now + FAST) + FAST, SLOW);
        assert!(poll.expecting(now + FAST), "the latest is still under way");
    }

    #[test]
    fn a_failed_call_leaves_what_is_known() {
        let now = Instant::now();
        let mut poll = StatusPoll::default();
        let first = poll.call(now);
        poll.answered(first, Some(running(true)), now);
        let second = poll.call(now);
        assert!(!poll.answered(second, None, now));
        assert!(poll.known().any_running);
        assert_eq!(poll.wait(now), SLOW, "and is not made up for at once");
    }

    #[test]
    fn a_click_waits_for_an_answer_only_when_what_is_known_is_old() {
        let start = Instant::now();
        let mut poll = StatusPoll::default();
        assert!(poll.expecting(start), "nothing is known yet");
        let call = poll.call(start);
        assert!(poll.expecting(start), "the answer is on its way");
        poll.answered(call, Some(running(true)), start);
        poll.attend(start + SECOND);
        assert!(
            !poll.expecting(start + SECOND),
            "a second old is new enough"
        );

        let later = start + 30 * SECOND;
        assert!(!poll.expecting(later), "nobody has asked for more");
        assert!(poll.attend(later));
        assert!(poll.expecting(later));
        let call = poll.call(later);
        poll.answered(call, None, later);
        assert!(!poll.expecting(later), "a failed call is not waited for");
    }
}
