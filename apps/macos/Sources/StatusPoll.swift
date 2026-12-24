import Foundation

/// When to ask `adi-mono status` again, and which answer may be shown.
///
/// One status call is several processes: the CLI, and a `launchctl` for every service. So the app
/// asks every two seconds only while somebody can see the answer or something is changing it, and
/// about once a minute otherwise.
///
/// The caller passes in the time and what it knows about the window, so a small program can drive
/// these rules without AppKit and without waiting for a clock.
struct StatusPoll {
    /// The pace while the window can be seen or a command is running.
    static let fast: TimeInterval = 2
    /// The pace for a window nobody can see. It is kept up at all so that a window coming back,
    /// which is drawn before a new answer can arrive, shows a state at most a minute old.
    static let slow: TimeInterval = 60
    /// How long an unfinished setup keeps the fast pace once the window is out of sight. The
    /// missing piece is often granted in System Settings, on top of this window. There is an end
    /// to it because some installs are never finished, and those stay open all day too.
    static let setupGrace: TimeInterval = 5 * 60
    /// How long a call without an answer holds back the next one. With no end to it, a single
    /// `adi-mono` that hangs would leave the window on its last answer until the app is restarted.
    static let patience: TimeInterval = 30

    /// What to do now, and when to look again.
    struct Step: Equatable {
        /// Make a call. Its answer goes to `answered` with the time this look was given.
        let ask: Bool
        /// Read the trust settings with it. Only the setup or the user changes those, so the slow
        /// pace leaves them alone.
        let trust: Bool
        /// Seconds until the next look, unless something the pace depends on changes first.
        let next: TimeInterval
    }

    /// When the window was last in sight or a command last running.
    private var attended = -TimeInterval.infinity
    /// The poll's own call that has no answer yet, by the time it was made.
    private var pending: TimeInterval?
    /// The latest call made by anyone, and those whose report and trust settings are on screen.
    private var newest = -TimeInterval.infinity
    private var shownReport = -TimeInterval.infinity
    private var shownTrust = -TimeInterval.infinity

    /// Decide whether a call is due: none is pending, and the newest is as old as the pace allows.
    ///
    /// It is safe to look at any time. Coming into view makes a call due at once that was up to a
    /// minute away, and a window that flickers in and out of view causes no more than one every
    /// two seconds.
    mutating func look(at now: TimeInterval, visible: Bool, working: Bool, setUp: Bool) -> Step {
        if visible || working { attended = now }
        let hurry = visible || working || (!setUp && now - attended < Self.setupGrace)
        let pace = hurry ? Self.fast : Self.slow

        if let asked = pending, now - asked >= Self.patience { pending = nil }
        let ask = pending == nil && now - newest >= pace
        if ask {
            pending = now
            newest = now
        }
        return Step(ask: ask, trust: hurry, next: pending == nil ? newest + pace - now : pace)
    }

    /// Take the answer to a call made at `asked`, and say what of it may be shown. `report` and
    /// `trust` tell whether it has those: a failed call has no report, and only some calls read the
    /// trust settings.
    ///
    /// Every answer comes through here, also those to the call an action makes when its command has
    /// ended. That call never waits for the poll's, so the poll's can be the older one and still
    /// finish later. Shown then, its report would put the state from before the command back on
    /// screen.
    ///
    /// Each of the two is held against the last of its own kind, not against the last answer. The
    /// call after a command does not read the trust settings, so those of an older poll are still
    /// the latest there are. At launch they are the first, and without them the window offers a
    /// setup that is already done.
    mutating func answered(_ asked: TimeInterval, report: Bool,
                           trust: Bool) -> (report: Bool, trust: Bool) {
        if pending == asked { pending = nil }
        newest = max(newest, asked)
        let show = (report: report && asked >= shownReport, trust: trust && asked >= shownTrust)
        if show.report { shownReport = asked }
        if show.trust { shownTrust = asked }
        return show
    }
}
