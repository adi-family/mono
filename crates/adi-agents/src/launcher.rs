//! Who asked for a run — the vocabulary written to
//! [`SessionRecord::launched_by`](crate::store::SessionRecord::launched_by), and reused verbatim by
//! [`AgentManifest::created_by`](crate::AgentManifest::created_by): one asks who started a
//! *conversation*, the other who created the *definition*, and both are answered in the same three
//! words so a reader never has to learn a second vocabulary for the second question.
//!
//! Three words and an absence:
//!
//! * [`HUMAN`] — a person asked for it. The control panel (somebody is looking at it), or a
//!   terminal somebody typed into. [`HUMAN_PREFIX`] names the person (`human:<user>`) when the
//!   request crossed the mesh under a credential (`adi_mesh`'s `FLEET_USER_HEADER`), and
//!   [`HUMAN_MACHINE_SEP`] attaches the originating machine id (`human@<machine>` for a local or
//!   unnamed launch, `human:<user>@<machine>` for a named fleet peer). Bare `"human"` and
//!   `"human:<user>"` without `@<machine>` remain valid for historical sessions.
//! * `agent:<name>` — another agent's run asked for it, through a tool on its PATH. See
//!   [`by_caller`].
//! * [`AUTOMATION`] — something started it with nobody there: a trigger, a cron, a script, or an
//!   API caller that did not declare itself a person.
//! * `""` — nobody wrote it down. Every session opened before this existed, and any launcher that
//!   declines to say. Never treated as human: a filter for "mine" that swept in everything
//!   unattributed would be no filter at all on a machine with a year of history.
//!   [`created_by`](crate::AgentManifest::created_by) reads this one differently — see [`is_mine`]
//!   for why.

/// A person asked for this run, with no name on it.
pub const HUMAN: &str = "human";

/// The prefix a human launch carries once it names who asked — `human:<user>`, the credential
/// that named them. May also carry `@<machine>` via [`HUMAN_MACHINE_SEP`].
pub const HUMAN_PREFIX: &str = "human:";

/// Separator before the originating machine id on a human launch (`human@<machine>` or
/// `human:<user>@<machine>`).
pub const HUMAN_MACHINE_SEP: char = '@';

/// Something with nobody watching asked for this run — a trigger, a schedule, a script.
pub const AUTOMATION: &str = "automation";

/// The prefix an agent-launched run carries, ahead of the launching agent's name.
pub const AGENT_PREFIX: &str = "agent:";

/// Format a human launcher tag with an optional username and optional originating machine id:
/// - `(None, None)` -> `"human"`
/// - `(None, Some("studio"))` -> `"human@studio"`
/// - `(Some("igor"), None)` -> `"human:igor"`
/// - `(Some("igor"), Some("laptop-b"))` -> `"human:igor@laptop-b"`
#[must_use]
pub fn format_human(user: Option<&str>, machine: Option<&str>) -> String {
    let user = user.map(str::trim).filter(|s| !s.is_empty());
    let machine = machine.map(str::trim).filter(|s| !s.is_empty());
    match (user, machine) {
        (Some(u), Some(m)) => format!("{HUMAN_PREFIX}{u}{HUMAN_MACHINE_SEP}{m}"),
        (Some(u), None) => format!("{HUMAN_PREFIX}{u}"),
        (None, Some(m)) => format!("{HUMAN}{HUMAN_MACHINE_SEP}{m}"),
        (None, None) => HUMAN.to_string(),
    }
}

/// `agent:<name>` when this process is running inside an agent's conversation, `None` when it is
/// not.
///
/// The same environment [`awaits::caller`](crate::awaits::caller) reads, and for the same reason: a
/// tool run by an agent is handed its conversation in `ADI_AGENT` / `ADI_RUN_ID`, so a launch made
/// through one is attributable without anybody passing an extra flag. A person's shell has neither
/// set, which is what makes the absence meaningful rather than merely missing.
#[must_use]
pub fn by_caller() -> Option<String> {
    crate::awaits::caller().map(|who| format!("{AGENT_PREFIX}{}", who.agent))
}

#[must_use]
pub fn is_human(launched_by: &str) -> bool {
    launched_by == HUMAN
        || launched_by.starts_with(HUMAN_PREFIX)
        || launched_by
            .strip_prefix(HUMAN)
            .is_some_and(|rest| rest.starts_with(HUMAN_MACHINE_SEP))
}

/// The named person behind a human launch — the part after [`HUMAN_PREFIX`] and before any
/// `@<machine>` suffix — or `None` for a bare [`HUMAN`] or `human@<machine>` launch.
#[must_use]
pub fn human_user(launched_by: &str) -> Option<&str> {
    let rest = launched_by.strip_prefix(HUMAN_PREFIX)?;
    let user = rest.split_once(HUMAN_MACHINE_SEP).map_or(rest, |(u, _)| u);
    (!user.is_empty()).then_some(user)
}

/// The originating machine id behind a human launch — the part after `@` in `human@<machine>` or
/// `human:<user>@<machine>` — or `None` when none was recorded.
#[must_use]
pub fn human_machine(launched_by: &str) -> Option<&str> {
    if !is_human(launched_by) {
        return None;
    }
    let (_, machine) = launched_by.split_once(HUMAN_MACHINE_SEP)?;
    (!machine.is_empty()).then_some(machine)
}

/// Identifies the person and machine behind a request when checking whether a human-launched
/// session belongs to that caller (`RunFilter::Me`, unread counts, "Started by me" notifications).
///
/// Two paired peers may authenticate with the same credential username (e.g. both
/// `igors-macbook-pro` and `teremec` using `"adi"`), so the originating machine (`@<machine>` /
/// fleet petname) must also match whenever the session recorded one. Legacy sessions without
/// `@<machine>` still match by username alone for remote peers, or bare `"human"` for local
/// callers.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct HumanCaller<'a> {
    pub is_remote: bool,
    pub user: Option<&'a str>,
    pub machine: Option<&'a str>,
}

/// Owned counterpart of [`HumanCaller`] for building a caller's sibling set (`me + sibling
/// devices`) once and passing borrowed slices into SQL or in-memory filters.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OwnedHumanCaller {
    pub is_remote: bool,
    pub user: Option<String>,
    pub machine: Option<String>,
}

impl OwnedHumanCaller {
    #[must_use]
    pub fn as_borrowed(&self) -> HumanCaller<'_> {
        HumanCaller {
            is_remote: self.is_remote,
            user: self.user.as_deref(),
            machine: self.machine.as_deref(),
        }
    }
}

/// Whether `launched_by` matches any caller in `callers` (the requesting machine plus any
/// confirmed sibling accounts).
#[must_use]
pub fn matches_any_human_caller(launched_by: &str, callers: &[HumanCaller<'_>]) -> bool {
    callers
        .iter()
        .any(|caller| matches_human_caller(launched_by, *caller))
}

/// Whether `launched_by` is a human launch owned by `caller`.
#[must_use]
pub fn matches_human_caller(launched_by: &str, caller: HumanCaller<'_>) -> bool {
    if !is_human(launched_by) {
        return false;
    }
    let run_user = human_user(launched_by);
    let run_machine = human_machine(launched_by);
    let caller_user = caller.user.map(str::trim).filter(|s| !s.is_empty());
    let caller_machine = caller.machine.map(str::trim).filter(|s| !s.is_empty());

    if !caller.is_remote {
        if run_user.is_some() {
            return false;
        }
        return match (run_machine, caller_machine) {
            (Some(rm), Some(cm)) => rm == cm,
            (None, _) | (Some(_), None) => true,
        };
    }

    if let Some(cu) = caller_user {
        if run_user != Some(cu) {
            return false;
        }
        match (run_machine, caller_machine) {
            (Some(rm), Some(cm)) => rm == cm,
            (None, _) | (Some(_), None) => true,
        }
    } else {
        run_user.is_none() && caller_machine.is_some() && run_machine == caller_machine
    }
}

/// Whether this vocabulary's owner counts as "mine" for the **Agents page's** Mine filter — a
/// different question from [`is_human`], which the sessions rail's own "started by me" filter asks
/// of the same three words.
///
/// The difference is deliberate, and it is `""`: a session's empty `launched_by` means "opened
/// before the store wrote this down", one gap among the ones that keep rolling off as old sessions
/// age out, so [`is_human`] is right to treat it as not a person's. An agent *definition*'s empty
/// `created_by` means something else — no definition on the machine has ever had one filled in
/// (`created_by` has no backfill), and a definition never ages out the way a session does. Reading
/// `""` as "not mine" here would leave the Mine filter, and every agent picker built on it, empty of
/// nearly every agent that is real — so unknown counts as mine on this side, and only the two known
/// machine-made words (`automation`, `agent:<name>`) are filtered out.
///
/// Flip this in one place — the whole reason it is a function and not `created_by == HUMAN` at each
/// call site — if backfilling ever makes `""` rare enough that treating it as "not mine" stops
/// emptying the page.
#[must_use]
pub fn is_mine(created_by: &str) -> bool {
    created_by != AUTOMATION && !created_by.starts_with(AGENT_PREFIX)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_the_word_human_reads_as_a_person() {
        assert!(is_human(HUMAN));
        assert!(
            is_human("human@studio"),
            "a machine-tagged local launch is a person's"
        );
        assert!(is_human("human:igor"), "a named launch is still a person's");
        assert!(
            is_human("human:igor@laptop-b"),
            "a user+machine launch is a person's"
        );
        assert!(!is_human(""));
        assert!(!is_human(AUTOMATION));
        assert!(!is_human("agent:adi-agent"));
        assert!(!is_human("humanoid"));
    }

    #[test]
    fn human_user_names_only_a_tagged_launch() {
        assert_eq!(human_user(HUMAN), None);
        assert_eq!(human_user("human@studio"), None);
        assert_eq!(human_user("human:igor"), Some("igor"));
        assert_eq!(human_user("human:igor@laptop-b"), Some("igor"));
        assert_eq!(
            human_user("human:"),
            None,
            "an empty name is no name at all"
        );
        assert_eq!(human_user("human:@laptop-b"), None);
        assert_eq!(human_user(AUTOMATION), None);
    }

    #[test]
    fn human_machine_extracts_originating_machine() {
        assert_eq!(human_machine(HUMAN), None);
        assert_eq!(human_machine("human:igor"), None);
        assert_eq!(human_machine("human@studio"), Some("studio"));
        assert_eq!(human_machine("human:igor@laptop-b"), Some("laptop-b"));
        assert_eq!(human_machine("human@"), None);
        assert_eq!(human_machine("agent:coder@studio"), None);
    }

    #[test]
    fn format_human_handles_user_and_machine_combinations() {
        assert_eq!(format_human(None, None), "human");
        assert_eq!(format_human(None, Some("studio")), "human@studio");
        assert_eq!(format_human(Some("igor"), None), "human:igor");
        assert_eq!(
            format_human(Some("igor"), Some("laptop-b")),
            "human:igor@laptop-b"
        );
        assert_eq!(format_human(Some(" "), Some("studio")), "human@studio");
    }

    #[test]
    fn mine_counts_human_and_unknown_but_not_machine_made() {
        assert!(is_mine(HUMAN));
        assert!(is_mine("human@studio"));
        assert!(is_mine(""), "no definition has ever had this filled in");
        assert!(!is_mine(AUTOMATION));
        assert!(!is_mine("agent:adi-agent"));
    }

    #[test]
    fn matches_human_caller_separates_peers_sharing_a_username() {
        let ihor = HumanCaller {
            is_remote: true,
            user: Some("adi"),
            machine: Some("igors-macbook-pro"),
        };
        let slava = HumanCaller {
            is_remote: true,
            user: Some("adi"),
            machine: Some("teremec"),
        };
        let local = HumanCaller {
            is_remote: false,
            user: None,
            machine: Some("hetzner-nosh"),
        };
        let unnamed_peer = HumanCaller {
            is_remote: true,
            user: None,
            machine: Some("guest-laptop"),
        };

        assert!(matches_human_caller("human:adi@igors-macbook-pro", ihor));
        assert!(!matches_human_caller("human:adi@teremec", ihor));
        assert!(
            matches_human_caller("human:adi", ihor),
            "legacy launch without @machine still matches its user"
        );
        assert!(!matches_human_caller("human", ihor));
        assert!(!matches_human_caller("human@hetzner-nosh", ihor));
        assert!(!matches_human_caller("automation", ihor));
        assert!(!matches_human_caller("agent:ihor-base", ihor));

        assert!(matches_human_caller("human:adi@teremec", slava));
        assert!(!matches_human_caller("human:adi@igors-macbook-pro", slava));

        assert!(matches_human_caller("human", local));
        assert!(matches_human_caller("human@hetzner-nosh", local));
        assert!(!matches_human_caller("human@teremec", local));
        assert!(!matches_human_caller("human:adi@teremec", local));

        assert!(matches_human_caller("human@guest-laptop", unnamed_peer));
        assert!(!matches_human_caller("human", unnamed_peer));
        assert!(!matches_human_caller("human@hetzner-nosh", unnamed_peer));
    }
}
