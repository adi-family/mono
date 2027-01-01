use std::collections::BTreeMap;

use adi_agents::AdiReportsPolicy;
use adi_agents::AgentManifest;
use adi_agents::Agents;
use adi_agents::Backend;
use adi_agents::CodeOnly;
use adi_agents::Error as AgentStoreError;
use adi_agents::Marker;
use adi_agents::SecretAttachment;
use adi_agents::StoredAgent;
use adi_agents::StoredAgentManifest;
use adi_agents::contains_json_null;

use crate::types::{
    AgentAsk, AgentAttachment, AgentAwait, AgentAwaits, AgentBackendOption, AgentBackendRowDto,
    AgentCapabilities, AgentChatStats, AgentChoice, AgentDto, AgentFieldOwner, AgentFormField,
    AgentFormFieldKind, AgentFormOption, AgentFormSpec, AgentGoal, AgentGoals, AgentKeys,
    AgentNearDup, AgentPeek, AgentPrompt, AgentPrompts, AgentQuestion, AgentRef, AgentRepeat,
    AgentRepeatShape, AgentReviewStarted, AgentRunInfo, AgentRunOutcome, AgentRunResult, AgentRuns,
    AgentSetupPreset, AgentSetupSecret, AgentSimBlock, AgentSimField, AgentSimFieldKind,
    AgentSimResult, AgentSimSection, AgentSimState, AgentSimTool, AgentSimTurn, AgentStep,
    AgentSteps, AgentToken, AgentTokenSite, AgentTokenSource, AgentTokenSplit, AgentTokens,
    AgentToolStatus, AgentTurn, AgentTurnMetrics, AgentsState, AllAgentRuns, AnswerRun,
    CanSpawnRuleDto, CloseGoal, CustomChatReaction, GoalsOf, HideRun, IgnoreAwait, PendingAsk,
    PendingAsks, ProjectRunLimit, PromptsOf, QueueMode, ReactToRunMessage, RenameRun, ReplyToRun,
    ResolveAdiReport, ReviewRun, RewindConversation, RunAgent, RunGroup, RunRef, RunState,
    RunSteps, RunTraceRequest, SaveAgent, SecretRef, SetAgentAvatar, SetAutoTitle, SetGoal,
    SetRunLimit, SetSpawnPolicy, SimulateAgent, SimulateTurn, SpawnRefusalDto, SpawnRuleEdit,
    SpawnedByDto, StarRun, TranscriptView, TurnMarker, UnqueueFromRun,
};

use super::response::{FromBody, Response, clean, error, ok_json, parse_body};

/// The fleet node behind a request, off the headers the mesh gateway attaches when it forwards a
/// peer's request to this machine's own `/api/*` (`adi_mesh::auth::FLEET_NODE_HEADER`/
/// `FLEET_USER_HEADER`/`FLEET_PETNAME_HEADER`). `None` for a request that
/// never left this machine, which is what the control panel's own composer always sends.
///
/// `petname` is this machine's own, pinned registry key for the connection — the one identity
/// here that cannot be moved by the peer's own say-so, and so the only one ADI-MONO-171 G3's role
/// check (or any other security-relevant lookup) may trust. `nickname` is the peer's
/// self-declared, presentation-only name; `user` is the credential it
/// authenticated as.
#[derive(Debug, Clone, Copy)]
pub struct FleetSender<'a> {
    pub petname: &'a str,
    pub nickname: &'a str,
    pub user: &'a str,
}

/// The service label the control panel is served under, and so the grant a peer needs before it
/// can say anything into a conversation here — pairing hands out exactly `http:app`, and
/// "`http:app` plus the password *is* the control panel" (`crates/adi-app/src/viewer.rs`).
///
/// Written out rather than imported because the constant is a DNS label fixed by the front door,
/// and every crate that needs it already keeps its own (`adi_mesh::join`'s `DEFAULT_SERVICE`,
/// `adi_app::node::APP_SERVICE`, `adi_mesh_client::bridge::PANEL_SERVICE`).
const PANEL_SERVICE: &str = "app";

/// Whether anybody besides the person sitting at this machine can put a message into a
/// conversation here: a paired node whose grants reach [`PANEL_SERVICE`].
///
/// This is the whole of "more than one user". A machine paired with nobody has exactly one voice,
/// and on it a tag on every message would name the only person it could possibly be. The moment a
/// phone or a second machine holds a credential for this panel, that stops being true — and it
/// stops being true for the messages *already in the transcript*, which is why the question is
/// asked per send rather than once at startup.
///
/// Read off the store on each send rather than cached: pairing and unpairing happen while the app
/// runs, and one small TOML read next to launching a model is nothing. An unreadable registry
/// answers "not shared" — the same fail-quiet choice [`owner_instructions_for`] makes, and for the
/// same reason: a broken `fleet.toml` must not change how an ordinary local message reads.
fn shared_with_others(store: &Agents) -> bool {
    let Ok(registry) = adi_mesh::fleet::FleetRegistry::load_from(store.config()) else {
        return false;
    };
    registry
        .nodes
        .values()
        .any(|node| node.allows(adi_mesh::fleet::Target::Http(PANEL_SERVICE)))
}

/// The marker naming who sent this message — `<from node="…" user="…"/>` for a fleet peer, the same
/// tag naming this machine for the panel here — or `None` when nobody needs naming.
///
/// **A message is tagged whenever the conversation has more than one possible voice**
/// ([`shared_with_others`]), and that is the rule in both directions: a peer's message always
/// qualifies, since its arrival proves somebody else is here; a local one qualifies only once
/// somebody else *could* be. On a machine paired with nobody a local message stays untouched,
/// because tagging the overwhelming majority of messages — the ones a person typed straight into
/// this machine's own panel, with nobody else able to reach it — would be noise nobody asked for.
///
/// The local half names the machine rather than a person because that is the only identity this
/// end has: the panel is unauthenticated on loopback, so there is no username to print, while a
/// peer authenticated as one and its half says so. Both halves are then the same kind of name —
/// `laptop-b`/`igor` and `studio` — and neither says "me", which a transcript read on another
/// machine could not resolve.
///
/// Returned as **data**, not as words in front of the message: `adi_agents` records it on the turn
/// and renders it into the text on the way to the engine, so the transcript keeps what the person
/// typed and every reader still sees who typed it. See `adi_agents::marker`.
fn sender_marker(store: &Agents, sender: Option<FleetSender<'_>>) -> Option<Marker> {
    let (node, user) = match sender.filter(|s| !s.nickname.is_empty()) {
        Some(sender) => (sender.nickname.to_string(), sender.user.to_string()),
        None if shared_with_others(store) => {
            (adi_mesh::node::nickname_in(store.config()), String::new())
        }
        None => return None,
    };
    Some(Marker::From { node, user })
}

/// The extra system-prompt instructions `nickname`'s node carries in this machine's `fleet.toml`
/// (`adi_mesh::fleet::NodeRecord::agent_instructions`), for splicing into a conversation *it*
/// opens here — see [`adi_agents::LaunchOptions::owner_instructions`].
///
/// `None` when the node is not paired here, carries no instructions, or the registry cannot be
/// read: a missing or unreadable `fleet.toml` must never block an ordinary launch.
fn owner_instructions_for(store: &Agents, nickname: &str) -> Option<String> {
    let registry = adi_mesh::fleet::FleetRegistry::load_from(store.config()).ok()?;
    registry
        .by_nickname(nickname)?
        .agent_instructions
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string)
}

/// `GET /api/agents` — every registered agent definition. Each mutation endpoint below returns a
/// fresh [`AgentsState`], so the client refreshes from one round-trip.
#[must_use]
pub fn agents(store: &Agents) -> Response {
    match agents_state(store) {
        Ok(state) => ok_json(&state),
        Err(e) => Response::from(&e),
    }
}

/// The full [`AgentsState`]: the stored definitions decorated with live run state, plus the form
/// schema. Pty sessions are listed once; process agents consult their recorded PID. Shared with
/// the meta-handler, which reuses it to find the well-known `adi-agent` and reads back the schema,
/// and with the GraphQL resolvers: those are polled, so they take the listing typed rather than
/// through the JSON body [`agents`] answers with.
pub(crate) fn agents_state(store: &Agents) -> Result<AgentsState, AgentStoreError> {
    Ok(agents_state_among(store, &store.list()?))
}

/// [`agents_state`] for a caller that already holds [`Agents::list`]'s result: an answer that
/// carries runs as well hands the same definitions to [`all_agent_runs_among`], since listing them
/// reads every file again.
pub(crate) fn agents_state_among(store: &Agents, all: &[StoredAgent]) -> AgentsState {
    let sessions = adi_agents::running_sessions();
    // `all` is reused per row for `spawned_by` — the reverse of everyone's `can_spawn` — and for
    // `status_snapshot`, so a page of N agents costs one directory read and one batched
    // session/await/queue/question snapshot instead of N× per-agent scans.
    let snapshot = store.status_snapshot(all);
    // Both caps and the load behind them, taken once: every row's "would this be refused?" and the
    // per-project rows below are answered from this one snapshot.
    let caps = RunCaps {
        limits: store.limits(),
        load: snapshot.load.clone(),
    };
    let project_run_limits = caps.rows();
    AgentsState {
        agents: all
            .iter()
            .cloned()
            .map(|a| agent_dto(a, &sessions, &caps, &snapshot, all))
            .collect(),
        form: agent_form_spec(),
        max_concurrent_runs: caps.limits.max_concurrent_runs,
        running_runs: count(caps.load.total()),
        project_run_limits,
        auto_title_enabled: store.auto_title_enabled(),
        spawn_policy: caps.limits.spawn_policy.to_string(),
        spawn_refusals: store
            .spawn_refusals_among(all)
            .into_iter()
            .map(|r| SpawnRefusalDto {
                caller: r.caller,
                target: r.target,
                count: r.count,
                last_at: r.last_at,
            })
            .collect(),
    }
}

/// The run caps as one page render sees them: what is allowed, and what is live.
struct RunCaps {
    limits: adi_agents::RunLimits,
    load: adi_agents::RunLoad,
}

impl RunCaps {
    /// Whether an agent filed under `project` (or none) would be refused a launch right now.
    fn blocks(&self, project: Option<&str>) -> bool {
        self.limits.is_full(self.load.total())
            || project.is_some_and(|p| self.limits.project_is_full(p, self.load.in_project(p)))
    }

    /// One row per project that has a cap of its own or something running — capped-and-idle and
    /// running-but-uncapped are both worth showing, so the page can state either.
    fn rows(&self) -> Vec<ProjectRunLimit> {
        let mut projects: std::collections::BTreeSet<&String> =
            self.limits.projects.keys().collect();
        projects.extend(self.load.projects().keys());
        projects
            .into_iter()
            .map(|project| ProjectRunLimit {
                max_concurrent_runs: self.limits.project_limit(project).unwrap_or(0),
                running_runs: count(self.load.in_project(project)),
                project: project.clone(),
            })
            .collect()
    }
}

/// A live-run tally as the wire carries it. Saturating: a machine with four billion live runs has
/// worse problems than a rounded number.
fn count(runs: usize) -> u32 {
    u32::try_from(runs).unwrap_or(u32::MAX)
}

/// `POST /api/agents/limit` — set how many runs may be live at once: the global cap, or one
/// project's own when `project` names one (`0` lifts / clears). Answers with the fresh state, so
/// the page's counters settle in the same round-trip.
#[must_use]
pub fn set_run_limit(store: &Agents, body: &[u8]) -> Response {
    let Ok(req) = serde_json::from_slice::<SetRunLimit>(body) else {
        return error(
            400,
            "expected JSON body { \"max_concurrent_runs\": <number>, \"project\"?: \"…\" } — 0 lifts the limit",
        );
    };
    let stored = match req
        .project
        .as_deref()
        .map(str::trim)
        .filter(|p| !p.is_empty())
    {
        Some(project) => store.set_project_limit(project, req.max_concurrent_runs),
        None => {
            let mut limits = store.limits();
            limits.max_concurrent_runs = req.max_concurrent_runs;
            store.set_limits(limits)
        }
    };
    if let Err(e) = stored {
        return Response::from(&e);
    }
    match agents_state(store) {
        Ok(state) => ok_json(&state),
        Err(e) => Response::from(&e),
    }
}

/// `POST /api/agents/spawn-policy` — set whether an `agent:<name>` launch outside the caller's own
/// `can_spawn` is actually refused (ADI-MONO-113). Answers with the fresh state, like every other
/// setting on this page.
#[must_use]
pub fn set_spawn_policy(store: &Agents, body: &[u8]) -> Response {
    let Ok(req) = serde_json::from_slice::<SetSpawnPolicy>(body) else {
        return error(
            400,
            "expected JSON body { \"spawn_policy\": \"observe\"|\"enforce\" }",
        );
    };
    let policy: adi_agents::SpawnPolicy = match req.spawn_policy.parse() {
        Ok(policy) => policy,
        Err(e) => return error(400, &e),
    };
    let mut limits = store.limits();
    limits.spawn_policy = policy;
    if let Err(e) = store.set_limits(limits) {
        return Response::from(&e);
    }
    match agents_state(store) {
        Ok(state) => ok_json(&state),
        Err(e) => Response::from(&e),
    }
}

/// `POST /api/agents/spawn-rule` — add or remove one exact rule in an agent's `can_spawn`, without
/// touching anything else on its definition (ADI-MONO-114). What the "would have been refused"
/// list's Allow button sends, and what editing "Can be launched by" from a target's own page
/// sends — see [`SpawnRuleEdit`]. Answers with the fresh state, like every other setting on this
/// page.
#[must_use]
pub fn set_spawn_rule(store: &Agents, body: &[u8]) -> Response {
    let Ok(req) = serde_json::from_slice::<SpawnRuleEdit>(body) else {
        return error(
            400,
            "expected JSON body { \"agent\": ..., \"rule\": ..., \"add\": bool }",
        );
    };
    let rule = req.rule.trim();
    if rule.is_empty() {
        return error(400, "rule must not be blank");
    }
    if let Err(e) = store.set_can_spawn_rule(req.agent.trim(), rule, req.add) {
        return Response::from(&e);
    }
    match agents_state(store) {
        Ok(state) => ok_json(&state),
        Err(e) => Response::from(&e),
    }
}

/// `POST /api/agents/auto-title` — turn the auto-title guesser on or off. Answers with the fresh
/// state, like every other setting on this page.
#[must_use]
pub fn set_auto_title(store: &Agents, body: &[u8]) -> Response {
    let Ok(req) = serde_json::from_slice::<SetAutoTitle>(body) else {
        return error(400, "expected JSON body { \"enabled\": true|false }");
    };
    if let Err(e) = store.set_auto_title_enabled(req.enabled) {
        return Response::from(&e);
    }
    match agents_state(store) {
        Ok(state) => ok_json(&state),
        Err(e) => Response::from(&e),
    }
}

/// `POST /api/agents/run` — launch an agent in its backend. Pty engines start an interactive
/// session you type into, so the `message` is optional there. Headless engines run their first
/// turn on `message` as the prompt, so a task is **required** — launching one with no message would
/// just have it act on a placeholder and do nothing, so that is rejected (400) rather than silently
/// run. Whether later replies continue the thread is a runner capability (`process:codex` and both
/// harness engines do; `process:claude` does not).
/// `user` is the launching peer's user scope (`adi_mesh`'s `user_scope`) —
/// computed by the caller from the mesh registry alone, **never** from `body`. There is no
/// `user` or `lease` field on [`RunAgent`] for exactly that reason: a lease names whose credential
/// a run may spend, and a field the peer controls must never decide that (§5, §15 Q6).
#[must_use]
pub fn run_agent(
    store: &Agents,
    body: &[u8],
    sender: Option<FleetSender<'_>>,
    user: Option<String>,
) -> Response {
    run_agent_as(store, body, sender, user, None, None)
}

/// `POST /api/agents/run` forwarded from a child carrying `$ADI_LEASE`
/// — the loopback-only counterpart to
/// [`run_agent`]'s mesh/local path. `capability` names the session whose lease a child is asking
/// to inherit; this function trusts nothing else about the forwarded request to decide who that
/// child's caller is or whose lease it gets.
///
/// An unknown or voided capability is `403`, never a silent fall-through to the server's own
/// values: a capability that fails to resolve is either a bug or a forgery, and §11's own "The
/// capability" is explicit that it must never be read the other way.
#[must_use]
pub fn run_agent_leased(store: &Agents, body: &[u8], capability: &str) -> Response {
    let Some(resolved) = store.lease_capability_session(capability) else {
        return error(403, "unknown or voided lease capability");
    };
    // Ignores the body's own `launched_by` entirely, and weighs `can_spawn` against the parent
    // named by the capability's own session, never whatever `ADI_AGENT` the forwarding process
    // claims (§11: "This also hardens ADI-MONO-113's `spawn_policy`, which today believes
    // whatever `ADI_AGENT` says").
    let forced_launched_by = format!("{}{}", adi_agents::launcher::AGENT_PREFIX, resolved.agent);
    let caller = adi_agents::awaits::Caller {
        agent: resolved.agent,
        conv: resolved.run_id,
    };
    run_agent_as(
        store,
        body,
        None,
        Some(resolved.user),
        Some(forced_launched_by),
        Some(caller),
    )
}

/// The shared body of [`run_agent`] and [`run_agent_leased`]. `forced_launched_by`, when given,
/// overrides the body's own `launched_by` outright — the leased path's own rule — and is attached
/// unchanged, skipping [`attribute_human`], since it already names an `agent:<name>` caller rather
/// than a person.
fn run_agent_as(
    store: &Agents,
    body: &[u8],
    sender: Option<FleetSender<'_>>,
    user: Option<String>,
    forced_launched_by: Option<String>,
    caller: Option<adi_agents::awaits::Caller>,
) -> Response {
    let req = require!(body, RunAgent);
    let name = req.name.trim();
    let message = req.message.trim();
    let agent = match get_agent(store, name) {
        Ok(agent) => agent,
        Err(e) => return Response::from(&e),
    };
    let interactive = agent.manifest.executor() == "pty";
    if !interactive && message.is_empty() {
        return error(
            400,
            "This backend runs headless, so it needs an initial task — enter what it should do before running.",
        );
    }
    // A pty backend takes no task, so a blank message is its normal launch, not a missing one.
    let message = if message.is_empty() { "run" } else { message };
    let markers: Vec<Marker> = sender_marker(store, sender).into_iter().collect();
    let working_dir = req
        .working_dir
        .as_deref()
        .map(str::trim)
        .filter(|d| !d.is_empty());
    let launched_by = match forced_launched_by {
        Some(forced) => forced,
        None => {
            // Absent is automation: interactive human UIs (primary-ui, iOS AdiFleet, chat drawers)
            // pass `launched_by: "human"` explicitly, while background dashboard jobs, webhooks,
            // and scripts that omit `launched_by` must not pollute "Started by me" or notifications.
            let launched_by = req
                .launched_by
                .as_deref()
                .map(str::trim)
                .filter(|by| !by.is_empty())
                .unwrap_or(adi_agents::launcher::AUTOMATION);
            attribute_human(store.config(), launched_by, sender)
        }
    };
    // What this one run runs the agent *as* — see `adi_agents::overrides` for why an absent key and
    // an empty one mean different things. Nothing sent is the ordinary launch.
    let overrides = req.overrides.as_ref().map(|o| adi_agents::RunOverrides {
        arguments: o.arguments.clone(),
        unattended: o.unattended,
    });
    // The sending node's own standing instructions (`fleet.toml`), spliced into this run's system
    // prompt once at creation — see `owner_instructions_for` and ADI-MONO-13. `None` for a local
    // launch, which is nearly every one.
    let owner_instructions = sender.and_then(|s| owner_instructions_for(store, s.nickname));
    // Where this conversation's backend chain begins, and whether it has anywhere to fall. Both are
    // ids, and blank reads as absent: a picker left on "as defined" sends an empty string rather
    // than dropping the key, and that must mean row 1 and not an unresolvable backend. The chain is
    // pinned from here on — editing the agent afterwards does not move a conversation already
    // running.
    let start_at = req
        .start_at
        .as_deref()
        .map(str::trim)
        .filter(|id| !id.is_empty())
        .map(|id| adi_agents::llm::StartAt::Id(id.to_string()));
    let only = req
        .only
        .as_deref()
        .map(str::trim)
        .filter(|id| !id.is_empty());
    // Computed from `user` (the caller's mesh identity, never the body — see this function's own
    // doc) and the agent as resolved above. `None` whenever `user` is `None`, which is every
    // launch today: an automation, a local caller, or a mesh peer with no user scope.
    let lease = lease_for(store, &agent.manifest, user);
    // `force` is the human's "run it anyway" after a refusal — the only way past the concurrency
    // limit, and never something an automatic launch sends.
    let launch = store.launch_async(
        name,
        message,
        &adi_agents::LaunchOptions {
            working_dir,
            force: req.force,
            image_ids: &req.attachments,
            pre_run: &req.pre_run,
            launched_by: Some(&launched_by),
            overrides: overrides.as_ref(),
            owner_instructions: owner_instructions.as_deref(),
            markers: &markers,
            start_at: start_at.as_ref(),
            only,
            lease,
            caller,
        },
    );
    let launch = match launch {
        Ok(launch) => launch,
        Err(e) => return Response::from(&e),
    };
    let (message, run_id) = match launch {
        adi_agents::Launch::Pty { session, .. } => (
            format!("Started “{name}” in session {session} — watch it in the live view."),
            String::new(),
        ),
        adi_agents::Launch::Process {
            pid, log, run_id, ..
        } => (
            format!(
                "Started “{name}” as process {pid} — output: {}",
                log.display()
            ),
            run_id,
        ),
    };
    match agents_state(store) {
        Ok(state) => ok_json(&AgentRunResult {
            message,
            run_id,
            state,
        }),
        Err(e) => Response::from(&e),
    }
}

/// Whose lease a launch of `agent` should record, and which names (ADI-MONO-177
/// P1.7). `None` unless all three hold: `user` is `Some` (the launch carries a
/// mesh identity with a user scope), the server's `[user_secrets]` policy is `enabled`, and the
/// agent attaches at least one name the policy also lists as `overridable`.
///
/// **Recorded whether or not that user has ever stored a value for one of those names** — §15
/// Q4's two readings, settled here in favour of the first: a lease names what a conversation is
/// *allowed* to look for, not what it already has stored, which is what makes `missing = "fail"`
/// mean "the server never pays for this member" rather than "unless they happen to have brought
/// nothing yet". Phase 1 ships no way to store a value at all, so in this build every such lease
/// is permanently un-live — see `UserSecretsPolicy`'s own doc for what `missing` does about that,
/// landing in a later phase.
fn lease_for(
    store: &Agents,
    agent: &adi_agents::StoredAgentManifest,
    user: Option<String>,
) -> Option<adi_agents::LeaseRef> {
    let user = user?;
    let policy = adi_secrets::UserSecretsPolicy::load(store.config());
    if !policy.enabled {
        return None;
    }
    let names: Vec<String> = agent
        .secrets
        .iter()
        .map(|attachment| attachment.name.clone())
        .filter(|name| policy.overridable.contains(name))
        .collect::<std::collections::BTreeSet<_>>()
        .into_iter()
        .collect();
    if names.is_empty() {
        return None;
    }
    Some(adi_agents::LeaseRef { user, names })
}

/// `POST /api/agents/runs` — a headless agent's run history, newest first (each Run is an independent
/// run of the agent's settings). Interactive (pty) agents keep no history and answer `runs: []`.
#[must_use]
pub fn agent_runs(store: &Agents, body: &[u8]) -> Response {
    let req = require!(body, AgentRef);
    match get_agent(store, req.name.trim()) {
        Ok(agent) => ok_json(&runs_response(store, &agent)),
        Err(e) => Response::from(&e),
    }
}

/// `POST /api/agents/run/peek` — a read-only snapshot of one specific run's log (or the pty screen
/// for an interactive backend). A run that has produced nothing answers with empty output, not 404.
/// For an answerable backend the snapshot also carries its turn-by-turn transcript (`turns`) and
/// `answerable: true`.
///
/// # The lazy read
///
/// Three optional fields on the request ([`RunRef::limit`], `before`, `fold`) turn the whole
/// transcript into a page of it. They exist because this endpoint is watched **once a second** for
/// as long as somebody has a conversation open (`adi_app::live`), and the answer it was giving grew
/// without bound: the longest conversation on the machine this was written on is 3.4 MB across 46
/// turns, of which 84% is tool input and output that the transcript keeps folded away.
///
/// So: `limit` cuts the read in SQL, `fold` replaces each run of calls with the receipt line the
/// panel already draws, and the calls themselves come from [`run_steps`] when a reader opens one.
/// Ask for none of it and this answers exactly what it always did — which is what the CLI, an older
/// panel, and a paired node running last month's binary all do.
#[must_use]
pub fn peek_run(store: &Agents, body: &[u8]) -> Response {
    let req: RunRef = match serde_json::from_slice::<RunRef>(body) {
        Ok(req) if !req.run_id.trim().is_empty() => req,
        _ => {
            return error(
                400,
                "expected JSON body { \"name\": \"…\", \"run_id\": \"…\" } with a non-empty run_id",
            );
        }
    };
    let run_id = req.run_id.trim();
    let agent_name = if req.name.trim().is_empty() {
        match store.agent_of_run(run_id) {
            Some(name) => name,
            None => return error(404, &format!("no such conversation: {run_id}")),
        }
    } else {
        req.name.trim().to_string()
    };
    let agent = match get_agent(store, &agent_name) {
        Ok(agent) => agent,
        Err(e) => return Response::from(&e),
    };
    let peek = store.peek_run(&agent, run_id);
    let caps = run_caps(store, &agent, run_id);
    // Any backend that produces turns (conversations, or one-shot runs synthesized as one answered
    // turn) feeds the same progress view; the transcript is empty for the rest (e.g. pty).
    let (turns, total_turns, stats) = transcript_view(store, &agent, run_id, &req.view);
    ok_json(&AgentPeek {
        name: agent.name.clone(),
        running: peek.running,
        state: Some(wire_run_state(peek.state)),
        // A reader asking for folded runs is drawing a transcript, and nothing draws both that and
        // the raw log — so the tail (up to 64 KB of engine output, re-sent every second) is left
        // out of the one answer that has no use for it. Every other caller gets it as before.
        output: if req.view.fold {
            String::new()
        } else {
            peek.output
        },
        attach: peek.attach,
        interactive: peek.interactive,
        run_id: run_id.to_string(),
        answerable: caps.answerable,
        cwd: run_dir(store, &agent, run_id),
        caps,
        pending_question: store
            .pending_question(&agent.name, run_id)
            .as_ref()
            .map(agent_ask),
        awaits: awaits_of(store, &agent.name, run_id),
        turns,
        total_turns,
        stats,
    })
}

/// The transcript a request asked for: all of it, or a page with its runs of calls folded — plus
/// what the whole conversation adds up to, for the reader that can no longer count it.
///
/// The stats are computed **before the fold and over every turn**, because they are exactly the
/// facts a page loses: a rail counting the twenty turns it was sent would report a hundred-turn
/// conversation as twenty. That costs a full read of the conversation, and it is the one part of
/// this that a page does not make cheaper — see the note on `AgentPeek::stats`. It is paid only for
/// a reader that asked for a page, which is the panel's chat and nothing else.
fn transcript_view(
    store: &Agents,
    agent: &StoredAgent,
    run_id: &str,
    req: &TranscriptView,
) -> (Vec<AgentTurn>, usize, Option<AgentChatStats>) {
    let fold = |mut turns: Vec<AgentTurn>| -> Vec<AgentTurn> {
        if req.fold {
            let visible = req.visible_events.as_deref();
            let hidden = req.hidden_events.as_deref();
            for turn in &mut turns {
                let steps = std::mem::take(&mut turn.steps);
                turn.steps = if visible.is_some() || hidden.is_some() {
                    crate::types::fold_steps_with_step_visibility(steps, |step| {
                        crate::types::resolve_step_visibility(step, visible, hidden)
                    })
                } else {
                    crate::types::fold_steps(steps)
                };
            }
        }
        turns
    };
    if req.limit.is_none() && req.before.is_none() && !req.fold {
        // The answer this has always given: everything, unfolded, and no numbers beside it because
        // a reader holding the whole conversation can count it themselves.
        let turns: Vec<AgentTurn> = store
            .transcript(agent, run_id)
            .into_iter()
            .enumerate()
            .map(|(seq, t)| agent_turn(seq, t))
            .collect();
        let total = turns.len();
        return (turns, total, None);
    }
    // Paging backwards is the one read here that never wants the whole conversation: the numbers
    // came with the newest page and have not changed, so this is a cut made in SQL — the older turns
    // are never loaded, let alone decoded.
    if req.before.is_some() {
        let page =
            store.transcript_page(agent, run_id, req.before, req.limit.unwrap_or(usize::MAX));
        let turns = page.turns.into_iter().map(|(seq, t)| agent_turn(seq, t));
        return (fold(turns.collect()), page.total, None);
    }
    // The newest page: cut in SQL like the one above, with the numbers beside it counted
    // incrementally rather than by re-reading the conversation every second — see [`chat_stats`].
    let page = store.transcript_page(agent, run_id, None, req.limit.unwrap_or(usize::MAX));
    let turns: Vec<AgentTurn> = page
        .turns
        .into_iter()
        .map(|(seq, t)| agent_turn(seq, t))
        .collect();
    // Counted over the *unfolded* turns, and so before the fold: a folded run says how many calls
    // it holds and nothing about any of them.
    let stats = chat_stats(store, agent, run_id, page.recorded, &turns);
    (fold(turns), page.total, Some(stats))
}

/// What the whole conversation adds up to, counted once per turn rather than once per read.
///
/// A transcript is append-only, and so are counts over it: what turns 0..N add up to cannot change,
/// so this keeps that answer and folds in only what has arrived since. The page on screen supplies
/// the rest — the answer being written and the messages still queued are turns to a reader, and
/// they are the two that *do* change between reads, so they are added fresh every time and never
/// remembered.
///
/// Why it is worth the machinery: measured on this machine's longest conversation (3.4 MB, 46
/// turns), counting it whole is ~450ms of JSON decoding, and this endpoint is re-answered **once a
/// second** for as long as somebody has the chat open. Incrementally it is one turn's worth of work
/// per turn that happens, and the read beside it is a page.
fn chat_stats(
    store: &Agents,
    agent: &StoredAgent,
    run_id: &str,
    recorded: usize,
    page: &[AgentTurn],
) -> AgentChatStats {
    let mut stats = recorded_stats(store, agent, run_id, recorded);
    // Everything in the page that is not a recorded turn: the pending answer, the queue behind it.
    let live: Vec<AgentTurn> = page.iter().filter(|t| t.seq >= recorded).cloned().collect();
    stats.add(&live);
    stats.finish();
    stats
}

/// How many turns of each conversation have been counted, and what they add up to. Keyed by agent
/// and run.
type Counted = std::collections::HashMap<(String, String), (usize, AgentChatStats)>;

/// The counts over the **recorded** turns of one conversation, remembered between reads.
///
/// Keyed by the conversation and how many turns had been counted. A conversation that has grown
/// since is topped up from the turns it grew by — read by `seq` range, so a top-up decodes the new
/// turns and nothing else. A count that went *down* (the conversation was rewound, or its session
/// id reused) starts again rather than trusting arithmetic over turns that are gone.
fn recorded_stats(
    store: &Agents,
    agent: &StoredAgent,
    run_id: &str,
    recorded: usize,
) -> AgentChatStats {
    static COUNTS: std::sync::OnceLock<std::sync::Mutex<Counted>> = std::sync::OnceLock::new();

    let cache = COUNTS.get_or_init(Default::default);
    let key = (agent.name.clone(), run_id.to_string());
    cached_stats(cache, key, recorded, |upto| {
        // Exactly the turns `upto..recorded`: the newest `recorded - upto` of those below
        // `recorded`, which is the range SQL can answer without touching the ones already counted.
        let fresh = store.transcript_page(agent, run_id, Some(recorded), recorded - upto);
        fresh
            .turns
            .into_iter()
            .map(|(seq, t)| agent_turn(seq, t))
            .collect()
    })
}

/// [`recorded_stats`] over any cache, with `read` answering for the turns from the one it is given
/// up to `recorded`.
///
/// `read` is called with the cache **unlocked**. Every open chat is counted through the one cache,
/// while a read decodes all that its own chat has not counted yet and can wait on the turn gate to
/// start its next message — under the lock, each chat would wait for the slowest of them.
///
/// So two reads of one chat can overlap, and the last to finish is remembered whichever saw more
/// turns. A shorter count only costs the next read a top-up; preferring the longer one would hold
/// on to the numbers of a chat that has since been cut back.
fn cached_stats(
    cache: &std::sync::Mutex<Counted>,
    key: (String, String),
    recorded: usize,
    read: impl FnOnce(usize) -> Vec<AgentTurn>,
) -> AgentChatStats {
    /// One entry per conversation being read. Bounded because a long-lived process reading a
    /// hundred conversations should not keep a hundred summaries — and it is only ever a cache, so
    /// dropping the lot costs one recount on the next read of whatever was dropped.
    const MAX_CACHED: usize = 64;

    // A poisoned lock says a past reader panicked, which says nothing about the map.
    let lock = || {
        cache
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    };
    let (upto, mut stats) = match lock().get(&key) {
        Some((upto, stats)) if *upto <= recorded => (*upto, stats.clone()),
        _ => (0, AgentChatStats::default()),
    };
    if upto < recorded {
        stats.add(&read(upto));
        let mut counted = lock();
        if counted.len() >= MAX_CACHED {
            counted.clear();
        }
        counted.insert(key, (recorded, stats.clone()));
    }
    stats
}

/// `POST /api/agents/run/steps` — the calls behind one folded run, for a reader who opened it.
///
/// One row of one conversation, decoded, sliced to the range the [`AgentStep::Calls`] header named.
/// The answer being written is addressable too, as the turn one past the last recorded one; that one
/// is re-parsed from the live log rather than read, which is why this is a request a reader makes
/// and not something the second-by-second poll carries on its behalf.
///
/// A range that runs off the end is clamped rather than refused: a run that was still growing when
/// its header was drawn is the ordinary case, not an error.
#[must_use]
pub fn run_steps(store: &Agents, body: &[u8]) -> Response {
    let req = require!(body, RunSteps);
    let agent = match get_agent(store, req.name.trim()) {
        Ok(agent) => agent,
        Err(e) => return Response::from(&e),
    };
    let run_id = req.run_id.trim();
    let all = store
        .turn_steps(&agent, run_id, req.turn)
        .unwrap_or_default();
    let from = req.from.min(all.len());
    let to = match req.to {
        0 => all.len(),
        to => to.clamp(from, all.len()),
    };
    ok_json(&AgentSteps {
        name: agent.name.clone(),
        run_id: run_id.to_string(),
        turn: req.turn,
        from,
        steps: all[from..to].iter().cloned().map(agent_step).collect(),
    })
}

/// `POST /api/agents/run/trace` — hierarchical execution timing trace (waterfall / Gantt) for a
/// conversation, its root ancestor (when `include_ancestors` is true), and every spawned child.
///
/// Takes a [`RunTraceRequest`]; `name` may be left empty to resolve the agent from `run_id`.
#[must_use]
pub fn run_trace(store: &Agents, body: &[u8]) -> Response {
    let req = require!(body, RunTraceRequest);
    let options = adi_agents::trace::TraceOptions {
        include_ancestors: req.include_ancestors,
        max_nodes: req.max_nodes.unwrap_or(120),
    };
    match store.trace_run(req.name.trim(), req.run_id.trim(), options) {
        Ok(trace) => ok_json(&trace),
        Err(e) => Response::from(&e),
    }
}

/// `POST /api/agents/run/tokens` — what one conversation spent its context on, and what it spent
/// twice. Takes a [`RunRef`], answers an [`AgentTokens`].
///
/// Deliberately **not** folded into [`peek_run`]: this re-tokenizes the whole transcript, which costs
/// a hundred-odd milliseconds on a long conversation, and the peek runs once a second. A reader asks
/// for this when they open the panel; nothing asks for it on their behalf.
///
/// A run with no transcript is not an error — an empty itemization is the honest answer for a
/// conversation that has not said anything yet, and 404 here would make the panel look broken on a
/// chat that is merely new.
#[must_use]
pub fn run_tokens(store: &Agents, body: &[u8]) -> Response {
    let req = require!(body, RunRef);
    let agent = match get_agent(store, req.name.trim()) {
        Ok(agent) => agent,
        Err(e) => return Response::from(&e),
    };
    let run_id = req.run_id.trim();
    let turns = store.transcript(&agent, run_id);
    let report = adi_agents::analytics::analyze(&turns, adi_agents::analytics::Options::default());
    ok_json(&AgentTokens {
        name: agent.name.clone(),
        run_id: run_id.to_string(),
        encoding: report.encoding,
        total: report.total,
        by_source: report
            .by_source
            .into_iter()
            .map(|(source, tokens)| AgentTokenSplit {
                source: token_source(source),
                tokens,
            })
            .collect(),
        truncated: report.truncated,
        wasted: report.wasted,
        repeats: report
            .repeats
            .into_iter()
            .map(|r| AgentRepeat {
                preview: r.preview,
                tokens: r.tokens,
                count: r.count,
                wasted: r.wasted,
                shape: repeat_shape(r.shape),
                hint: r.shape.hint().unwrap_or_default().to_string(),
                sites: r.sites.into_iter().map(token_site).collect(),
            })
            .collect(),
        near_duplicates: report
            .near_duplicates
            .into_iter()
            .map(|g| AgentNearDup {
                preview: g.preview,
                count: g.count,
                tokens: g.tokens,
                wasted: g.wasted,
                sites: g.sites.into_iter().map(token_site).collect(),
            })
            .collect(),
    })
}

/// Map an analytics [`adi_agents::analytics::Site`] onto its wire [`AgentTokenSite`].
fn token_site(s: adi_agents::analytics::Site) -> AgentTokenSite {
    AgentTokenSite {
        turn: s.turn,
        step: s.step,
        source: token_source(s.source),
        tool: s.tool,
    }
}

/// Map an analytics [`adi_agents::analytics::Source`] onto its wire [`AgentTokenSource`].
fn token_source(s: adi_agents::analytics::Source) -> AgentTokenSource {
    use adi_agents::analytics::Source;
    match s {
        Source::User => AgentTokenSource::User,
        Source::Agent => AgentTokenSource::Agent,
        Source::Thinking => AgentTokenSource::Thinking,
        Source::ToolInput => AgentTokenSource::ToolInput,
        Source::ToolOutput => AgentTokenSource::ToolOutput,
    }
}

/// Map an analytics [`adi_agents::analytics::Shape`] onto its wire [`AgentRepeatShape`].
fn repeat_shape(s: adi_agents::analytics::Shape) -> AgentRepeatShape {
    use adi_agents::analytics::Shape;
    match s {
        Shape::Path => AgentRepeatShape::Path,
        Shape::Url => AgentRepeatShape::Url,
        Shape::Literal => AgentRepeatShape::Literal,
        Shape::Block => AgentRepeatShape::Block,
        Shape::Phrase => AgentRepeatShape::Phrase,
    }
}

/// The environment's root agent — the "primary agent" onboarding sets up, and the default reviewer.
/// Named here rather than taken from the client so a review always goes to the agent that owns this
/// machine, not to whatever the caller last had open.
const ROOT_AGENT: &str = "adi-agent";

/// `POST /api/agents/run/review` — hand one conversation to an agent and ask how it should have gone.
/// Takes a [`ReviewRun`], answers an [`AgentReviewStarted`].
///
/// Two steps, in this order for a reason. The dossier is written first (`Agents::review`), then the
/// reviewer is launched on a brief that points at it — so a launch refused by the concurrency cap
/// leaves the evidence on disk to be opened by hand, rather than throwing the analysis away with the
/// run that would have read it.
///
/// The reviewer starts in the **reviewed conversation's** directory. A workflow is a workflow
/// somewhere: the recommendations worth having are the ones that can check whether the tool being
/// proposed already exists in that tree. It is asked to propose and not to apply — see the brief in
/// [`adi_agents::review`] — so the directory is somewhere to read, not somewhere to edit.
#[must_use]
pub fn review_run(store: &Agents, body: &[u8]) -> Response {
    let req = require!(body, ReviewRun);
    let agent = match get_agent(store, req.name.trim()) {
        Ok(agent) => agent,
        Err(e) => return Response::from(&e),
    };
    let reviewer_name = match req.reviewer.trim() {
        "" => ROOT_AGENT,
        named => named,
    };
    // Checked before anything is written: "no such agent" is a much better answer than a dossier
    // nobody was ever launched to read.
    let reviewer = match get_agent(store, reviewer_name) {
        Ok(reviewer) => reviewer,
        Err(_) => {
            return error(
                404,
                &format!(
                    "No agent named “{reviewer_name}” to review with. Set up your primary agent \
                     first, or name a reviewer that exists."
                ),
            );
        }
    };

    // The conversation's own directory, looked up before anything else because its absence is also
    // the answer to "does this session exist" — and the store's own 404 for that says "no such
    // agent", which is exactly the wrong thing to tell someone whose agent is fine.
    let run_id = req.run_id.trim();
    let Some(cwd) = store.run_cwd(&agent, run_id) else {
        return error(
            404,
            &format!("No conversation “{run_id}” on agent “{}”.", agent.name),
        );
    };
    // A session outlives the tree it ran in, and starting the reviewer in a directory that has since
    // been deleted would fail the launch over something the review does not depend on.
    let working_dir = cwd.is_dir().then(|| cwd.display().to_string());

    let focus = req.focus.trim();
    let opts = adi_agents::review::Options {
        focus: (!focus.is_empty()).then(|| focus.to_string()),
        ..adi_agents::review::Options::default()
    };
    let review = match store.review(&agent, run_id, opts) {
        Ok(review) => review,
        Err(e) => return Response::from(&e),
    };

    // A person pressed Review. The brief is machine-written, but the run is theirs — and it is
    // their rail it has to be findable in afterwards.
    let review_launcher = attribute_human(store.config(), adi_agents::launcher::HUMAN, None);
    let launch = match store.launch(
        &reviewer.name,
        &review.brief,
        &adi_agents::LaunchOptions {
            working_dir: working_dir.as_deref(),
            launched_by: Some(&review_launcher),
            ..adi_agents::LaunchOptions::default()
        },
    ) {
        Ok(launch) => launch,
        Err(e) => return Response::from(&e),
    };
    let review_run_id = match launch {
        adi_agents::Launch::Process { run_id, .. } => run_id,
        adi_agents::Launch::Pty { .. } => String::new(),
    };

    ok_json(&AgentReviewStarted {
        reviewer: reviewer.name,
        run_id: review_run_id,
        dossier: review.path.display().to_string(),
        reviewed: RunRef {
            name: agent.name,
            run_id: run_id.to_string(),
            ..RunRef::default()
        },
    })
}

/// `POST /api/agents/run/reply` — say something into one of a harness agent's conversations and
/// reply with a fresh snapshot (transcript included). One turn runs at a time, so the message either
/// starts the next turn or joins that conversation's queue — either way it lands in the returned
/// transcript, a queued one flagged as such. Only a backend that keeps no conversation is refused
/// (400).
#[must_use]
pub fn reply_run(store: &Agents, body: &[u8], sender: Option<FleetSender<'_>>) -> Response {
    let req = require!(body, ReplyToRun);
    let agent = match get_agent(store, req.name.trim()) {
        Ok(agent) => agent,
        Err(e) => return Response::from(&e),
    };
    let run_id = req.run_id.trim();
    let markers: Vec<Marker> = sender_marker(store, sender).into_iter().collect();
    if let Err(e) = store.reply_as(
        &agent.name,
        run_id,
        req.message.trim(),
        &req.attachments,
        &markers,
        store_queue_mode(req.mode),
    ) {
        return Response::from(&e);
    }
    conversation_snapshot(store, &agent, run_id, &req.view)
}

/// `POST /api/agents/run/react` — toggle an emoji reaction by the caller on turn `seq` of a run
/// and return a fresh conversation snapshot.
#[must_use]
pub fn react_run_message(store: &Agents, body: &[u8], sender: Option<FleetSender<'_>>) -> Response {
    let req = require!(body, ReactToRunMessage);
    let agent = match get_agent(store, req.name.trim()) {
        Ok(agent) => agent,
        Err(e) => return Response::from(&e),
    };
    let run_id = req.run_id.trim();
    let viewer_id = super::custom_chats::custom_chat_viewer_id(sender);
    let viewer_siblings = super::siblings::sibling_member_ids(store.config(), sender);
    if let Err(e) = store.toggle_turn_reaction(
        &agent.name,
        run_id,
        req.seq,
        &viewer_id,
        &viewer_siblings,
        &req.emoji,
    ) {
        return Response::from(&e);
    }
    conversation_snapshot(store, &agent, run_id, &req.view)
}

/// `POST /api/agents/attachment` — store one image or file and answer with the reference a message
/// carries it by.
///
/// The bytes arrive as the **raw body**, with their type in `Content-Type` and their name in
/// `X-Adi-Filename` — the same shape dictation uses, and for the same reason: the page already holds
/// bytes and a type, and wrapping them in JSON would cost a base64 third for nothing.
///
/// **Any type is taken**, not only the four a model can be shown. An image goes into the request
/// body the model reads; anything else is written to disk and its *path* is named in the message,
/// which is the whole point of attaching a PDF to a conversation with an agent that can open it.
/// The two differ only in their size cap.
///
/// Uploading is deliberately separate from sending. A screenshot is pasted into the composer long
/// before Send is pressed, so this is what lets the upload happen while the message is still being
/// typed. What it stores belongs to nobody until a message actually carries it; an upload that is
/// never sent is swept a day later.
#[must_use]
pub fn store_attachment(store: &Agents, media_type: &str, filename: &str, body: &[u8]) -> Response {
    // The header arrives as `image/png` or `image/png; charset=…`; only the type is ours to keep.
    // A client that sent none at all leaves this empty, which reads as a file — the bytes are still
    // stored, under the extension their name carries.
    let media_type = media_type
        .split(';')
        .next()
        .unwrap_or_default()
        .trim()
        .to_lowercase();
    let cap = adi_agents::store::max_attachment_bytes(&media_type);
    if body.len() > cap {
        let noun = if adi_agents::store::is_image(&media_type) {
            "image"
        } else {
            "file"
        };
        return error(
            413,
            &format!(
                "that {noun} is {} bytes, over the {cap}-byte limit",
                body.len()
            ),
        );
    }
    // A pasted screenshot arrives with no name of its own, and a name is only ever shown back to
    // the person who attached it — so an unnamed one is called what it is rather than refused.
    let fallback = if adi_agents::store::is_image(&media_type) {
        "image"
    } else {
        "file"
    };
    let name = clean(Some(filename.to_string())).unwrap_or_else(|| fallback.to_string());
    match store.store_attachment(&name, &media_type, body) {
        Ok(stored) => ok_json(&agent_attachment(stored)),
        Err(e) => Response::from(&e),
    }
}

/// `GET /api/agents/attachment/<id>` — one stored attachment's bytes, with its own content type.
///
/// Not a [`Response`], which is JSON by construction: this is the one agents route that answers with
/// something that is not text. The server writes what this returns straight to the socket.
#[must_use]
pub fn attachment_bytes(store: &Agents, id: &str) -> Option<(String, Vec<u8>)> {
    let (attachment, bytes) = store.attachment(id)?;
    Some((attachment.media_type, bytes))
}

/// `GET /api/agents/attachment/<id>` — one stored attachment's filename, content type, and bytes.
#[must_use]
pub fn attachment_download(store: &Agents, id: &str) -> Option<(String, String, Vec<u8>)> {
    let (attachment, bytes) = store.attachment(id)?;
    Some((attachment.name, attachment.media_type, bytes))
}

/// `POST /api/agents/run/unqueue` — drop one message from a conversation's queue before it is asked,
/// and reply with a fresh snapshot. Idempotent: an index that is no longer queued (it started its
/// turn a moment ago) simply changes nothing.
#[must_use]
pub fn unqueue_run(store: &Agents, body: &[u8]) -> Response {
    let req = require!(body, UnqueueFromRun);
    let agent = match get_agent(store, req.name.trim()) {
        Ok(agent) => agent,
        Err(e) => return Response::from(&e),
    };
    let run_id = req.run_id.trim();
    if let Err(e) = store.unqueue(&agent.name, run_id, req.index) {
        return Response::from(&e);
    }
    conversation_snapshot(store, &agent, run_id, &req.view)
}

/// `POST /api/agents/run/rewind` — cut a conversation back to just before one of its user messages
/// and reply with a fresh snapshot. The client already holds the message it is about to edit, so
/// the snapshot is the whole answer.
#[must_use]
pub fn rewind_conversation(store: &Agents, body: &[u8]) -> Response {
    let req = require!(body, RewindConversation);
    let agent = match get_agent(store, req.name.trim()) {
        Ok(agent) => agent,
        Err(e) => return Response::from(&e),
    };
    let run_id = req.run_id.trim();
    if let Err(e) = store.rewind(&agent.name, run_id, req.seq) {
        return Response::from(&e);
    }
    conversation_snapshot(store, &agent, run_id, &req.view)
}

/// A conversation's fresh snapshot — the answer to every write into it, so the sender sees their
/// message (and the answer already streaming under it) without waiting for the next poll.
///
/// `view` is the page the writer reads its chat at ([`TranscriptView`]): a sender that watches
/// twenty folded turns should get twenty folded turns back for having said something, not the four
/// hundred it has spent the whole session not asking for.
fn conversation_snapshot(
    store: &Agents,
    agent: &StoredAgent,
    run_id: &str,
    view: &TranscriptView,
) -> Response {
    let peek = store.peek_run(agent, run_id);
    let caps = run_caps(store, agent, run_id);
    let (turns, total_turns, stats) = transcript_view(store, agent, run_id, view);
    ok_json(&AgentPeek {
        name: agent.name.clone(),
        running: peek.running,
        state: Some(wire_run_state(peek.state)),
        output: peek.output,
        attach: peek.attach,
        interactive: peek.interactive,
        run_id: run_id.to_string(),
        answerable: caps.answerable,
        cwd: run_dir(store, agent, run_id),
        caps,
        pending_question: store
            .pending_question(&agent.name, run_id)
            .as_ref()
            .map(agent_ask),
        awaits: awaits_of(store, &agent.name, run_id),
        turns,
        total_turns,
        stats,
    })
}

/// `POST /api/agents/run/answer` — settle the question a conversation is waiting on, and reply with
/// a fresh snapshot so the card disappears and the answer's turn appears in one round-trip.
///
/// A 404 here is the useful answer, not a failure: it means somebody else answered first, or the
/// deadline took the run's own default while this card sat open.
#[must_use]
pub fn answer_run(store: &Agents, body: &[u8]) -> Response {
    let req = require!(body, AnswerRun);
    let agent = match get_agent(store, req.name.trim()) {
        Ok(agent) => agent,
        Err(e) => return Response::from(&e),
    };
    let run_id = req.run_id.trim();
    let ask = clean(req.ask);
    if let Err(e) = store.answer(&agent.name, run_id, ask.as_deref(), &req.replies) {
        return Response::from(&e);
    }
    conversation_snapshot(store, &agent, run_id, &req.view)
}

/// `GET /api/agents/questions` — every unanswered question across every agent, oldest first: the
/// "needs you" inbox.
///
/// One query over a partial index, so this is cheap enough to sit on a poll. The conversation title
/// costs a lookup apiece, which is bounded by how many questions are actually open — a number that
/// is nearly always nought and never large, because one conversation may only have one.
#[must_use]
pub fn pending_questions(store: &Agents) -> Response {
    let asks = store
        .pending_questions()
        .into_iter()
        .map(|ask| PendingAsk {
            conversation: store
                .get(&ask.agent)
                .ok()
                .flatten()
                .map(|agent| {
                    store
                        .runs(&agent)
                        .into_iter()
                        .find(|r| r.run_id == ask.conv)
                        .map(|r| {
                            title_of(&adi_agents::clean_adi_refs(
                                adi_agents::marker::split(&r.message).1,
                            ))
                        })
                        .unwrap_or_default()
                })
                .unwrap_or_default(),
            agent: ask.agent.clone(),
            run_id: ask.conv.clone(),
            ask: agent_ask(&ask),
        })
        .collect();
    ok_json(&PendingAsks { asks })
}

/// `POST /api/agents/await/ignore` — drop one pending await of one conversation, and answer with
/// what it is still waiting on.
///
/// The one write a person needs over this store. Registering is the run's own business — an await
/// is a note it left *itself*, and a wake nobody asked for is not one to hand out from a browser —
/// but a wake that will never come (the event is not coming, the run it followed is long gone)
/// leaves a conversation looking alive for a week, and somebody has to be able to say so.
///
/// Rewording one in place stays in the CLI (`agents awaits update`). It is the run's sentence about
/// its own future, and the only caller with the context to change rather than cancel it is the run.
#[must_use]
pub fn ignore_await(store: &Agents, body: &[u8]) -> Response {
    let req = require!(body, IgnoreAwait);
    let (name, run_id, id) = (req.name.trim(), req.run_id.trim(), req.id.trim());
    let pending = adi_agents::awaits::Awaits::with_config(store.config().clone());
    // Scoped by the store itself, which also decides what "already gone" means: an await that fired
    // between the click and this request is an error there, and the right one — the wake is on its
    // way into the conversation, and there is nothing left to cancel.
    match adi_agents::awaits::ignore(&pending, name, run_id, id) {
        Ok(_) => ok_json(&AgentAwaits {
            awaits: awaits_of(store, name, run_id),
        }),
        Err(e) => Response::from(&e),
    }
}

/// `POST /api/agents/adi-report/approve` — send a staged `ReportToAdi` report to the ADI webhook
/// and wake the waiting conversation.
#[must_use]
pub fn approve_adi_report(store: &Agents, body: &[u8]) -> Response {
    let req = require!(body, ResolveAdiReport);
    let (name, run_id, id) = (req.name.trim(), req.run_id.trim(), req.id.trim());
    match adi_agents::approve_pending_report(store, name, run_id, id) {
        Ok(_) => ok_json(&AgentAwaits {
            awaits: awaits_of(store, name, run_id),
        }),
        Err(e) => Response::from(&e),
    }
}

/// `POST /api/agents/adi-report/decline` — decline a staged `ReportToAdi` report without sending
/// it and wake the waiting conversation.
#[must_use]
pub fn decline_adi_report(store: &Agents, body: &[u8]) -> Response {
    let req = require!(body, ResolveAdiReport);
    let (name, run_id, id) = (req.name.trim(), req.run_id.trim(), req.id.trim());
    match adi_agents::decline_pending_report(store, name, run_id, id) {
        Ok(()) => ok_json(&AgentAwaits {
            awaits: awaits_of(store, name, run_id),
        }),
        Err(e) => Response::from(&e),
    }
}

/// `POST /api/agents/goals` — one conversation's goals, or every open goal on the machine when the
/// body names neither an agent nor a run.
///
/// The conversation form answers open *and* closed goals, because what was already met is the
/// context for what is being asked now; the machine-wide form answers only what is still open,
/// which is what a "still going" panel wants.
#[must_use]
pub fn agent_goals(store: &Agents, body: &[u8]) -> Response {
    let req = parse_body::<GoalsOf>(body).unwrap_or_default();
    let (name, run_id) = (req.name.trim(), req.run_id.trim());
    let goals = if name.is_empty() && run_id.is_empty() {
        adi_agents::goals::all_open(store)
    } else {
        adi_agents::goals::of_conversation(store, name, run_id)
    };
    ok_json(&goals_response(&goals))
}

/// `POST /api/agents/prompts` — the distinct prompts a person sent one agent, newest first: what
/// its composer offers to send again. See `adi_agents::store::prompts` for what counts.
#[must_use]
pub fn agent_prompts(store: &Agents, body: &[u8]) -> Response {
    /// A screenful; past it a prompt is easier typed again than found.
    const DEFAULT: usize = 30;
    let req = require!(body, PromptsOf);
    let limit = if req.limit == 0 {
        DEFAULT
    } else {
        req.limit.min(200)
    };
    let prompts = store
        .recent_prompts(req.name.trim(), limit)
        .into_iter()
        .map(|p| AgentPrompt {
            text: p.text,
            at: p.at,
            times: p.times,
        })
        .collect();
    ok_json(&AgentPrompts { prompts })
}

/// `POST /api/agents/goal/set` — write a goal onto a conversation, or reword one that is open.
///
/// Always `human`: this endpoint is the UI, and a run setting its own goal does it through the CLI
/// with its own environment (see [`adi_agents::goals`]). Nothing distinguishes the two afterward
/// except that field, so it must not be taken from the request body.
#[must_use]
pub fn set_agent_goal(store: &Agents, body: &[u8]) -> Response {
    let req = require!(body, SetGoal);
    let agent = match get_agent(store, req.name.trim()) {
        Ok(agent) => agent,
        Err(e) => return Response::from(&e),
    };
    let run_id = req.run_id.trim();
    let result = match clean(req.goal) {
        Some(goal_id) => adi_agents::goals::edit(store, &goal_id, &req.text).and_then(|edited| {
            edited.ok_or_else(|| {
                adi_agents::Error::NotFound(format!("no goal “{goal_id}” to reword"))
            })
        }),
        None => adi_agents::goals::create(
            store,
            &agent.name,
            run_id,
            &req.text,
            adi_agents::store::SetBy::Human,
        ),
    };
    match result {
        Ok(_) => ok_json(&goals_response(&adi_agents::goals::of_conversation(
            store,
            &agent.name,
            run_id,
        ))),
        Err(e) => Response::from(&e),
    }
}

/// `POST /api/agents/goal/close` — close a goal as met or as given up on.
///
/// A goal somebody else already closed is **not** an error here, exactly as it is not one at the
/// CLI: two people looking at the same chat is the ordinary case, and the second click should show
/// the ending that happened rather than a red box. Only an id that names no goal at all is a 404.
#[must_use]
pub fn close_agent_goal(store: &Agents, body: &[u8]) -> Response {
    let req = require!(body, CloseGoal);
    let goal_id = req.goal.trim();
    let closed = if req.as_.trim() == "met" {
        adi_agents::goals::met(store, goal_id, &req.note)
    } else {
        adi_agents::goals::give_up(store, goal_id, &req.note)
    };
    match closed {
        Ok(adi_agents::store::GoalClosed::Unknown) => error(404, &format!("No goal “{goal_id}”.")),
        Ok(
            adi_agents::store::GoalClosed::Now(goal) | adi_agents::store::GoalClosed::Already(goal),
        ) => ok_json(&goals_response(&adi_agents::goals::of_conversation(
            store,
            &goal.agent,
            &goal.conv,
        ))),
        Err(e) => Response::from(&e),
    }
}

fn goals_response(goals: &[adi_agents::store::Goal]) -> AgentGoals {
    AgentGoals {
        goals: goals.iter().map(agent_goal).collect(),
    }
}

fn agent_goal(goal: &adi_agents::store::Goal) -> AgentGoal {
    AgentGoal {
        id: goal.id.clone(),
        agent: goal.agent.clone(),
        run_id: goal.conv.clone(),
        text: goal.text.clone(),
        state: goal.state.as_str().to_string(),
        set_by: goal.set_by.as_str().to_string(),
        created_at: goal.created_at,
        nudges: goal.nudges,
        closed_at: goal.closed_at,
        note: goal.note.clone(),
    }
}

/// `POST /api/agents/run/stop` — stop one specific run, then report the fresh run history. For a
/// conversation this also drops anything queued behind the answer being cut short. Idempotent for an
/// already-finished run; only an unknown agent is a 404.
///
/// A member peer (ADI-MONO-171 G3) may only stop a session it launched itself — see
/// [`member_run_refusal`]. `sender` is `None` for a local caller and every admin peer's request
/// is unrestricted, exactly as this endpoint has always behaved.
#[must_use]
pub fn stop_run(store: &Agents, body: &[u8], sender: Option<FleetSender<'_>>) -> Response {
    let req = require!(body, RunRef);
    restricted_run_mutation(store, req.name.trim(), req.run_id.trim(), sender, |name| {
        store.stop_run(name, req.run_id.trim())
    })
}

/// `POST /api/agents/run/delete` — delete one run outright and report the fresh run history. For a
/// harness agent this is the whole conversation: transcript, log, queue and all. A live run is
/// stopped first. Idempotent for a run that is already gone; only an unknown agent is a 404, and a
/// backend that keeps no run history is a 400.
///
/// Member-restricted exactly as [`stop_run`] is.
#[must_use]
pub fn delete_run(store: &Agents, body: &[u8], sender: Option<FleetSender<'_>>) -> Response {
    let req = require!(body, RunRef);
    restricted_run_mutation(store, req.name.trim(), req.run_id.trim(), sender, |name| {
        store.delete_run(name, req.run_id.trim())
    })
}

/// `POST /api/agents/run/hide` — hide one session from the chat rail, or bring it back
/// (`hidden: false`), then report the fresh run history. Only a listing preference: the run keeps
/// running and keeps everything it has written, and the history still carries it — flagged `hidden`,
/// which is what the rail leaves out. Idempotent, and for a run that is already gone a no-op; only an
/// unknown agent is a 404, and a backend that keeps no run history is a 400.
///
/// Member-restricted exactly as [`stop_run`] is.
#[must_use]
pub fn hide_run(store: &Agents, body: &[u8], sender: Option<FleetSender<'_>>) -> Response {
    let req = require!(body, HideRun);
    restricted_run_mutation(store, req.name.trim(), req.run_id.trim(), sender, |name| {
        store.set_run_hidden(name, req.run_id.trim(), req.hidden)
    })
}

/// `POST /api/agents/run/star` — mark one conversation as kept, or (`starred: false`) let it go, then
/// report the fresh run history. Nothing about the run changes and nothing is stopped.
///
/// It is not the mirror of `/run/hide` it looks like. Hiding is a preference the rail applies;
/// starring also exempts the session from the per-agent cap, so it is what keeps a conversation from
/// being swept once fifty newer ones have been opened. Idempotent, and for a run that is already gone
/// a no-op; only an unknown agent is a 404.
#[must_use]
pub fn star_run(store: &Agents, body: &[u8]) -> Response {
    let req = require!(body, StarRun);
    run_mutation(store, req.name.trim(), |name| {
        store.set_run_starred(name, req.run_id.trim(), req.starred)
    })
}

/// `POST /api/agents/run/rename` — give one conversation a name of its own, or clear a blank `title`
/// back to the title its opening message derives, then report the fresh run history. Nothing about
/// the run changes and nothing is stopped. Idempotent, and for a run that is already gone a no-op;
/// only an unknown agent is a 404.
#[must_use]
pub fn rename_run(store: &Agents, body: &[u8]) -> Response {
    let req = require!(body, RenameRun);
    let title = req.title.trim();
    let title = (!title.is_empty()).then_some(title);
    run_mutation(store, req.name.trim(), |name| {
        store.set_run_title(name, req.run_id.trim(), title)
    })
}

/// `GET /api/agents/runs/all` — the run history of every agent in one round-trip, for the
/// cross-agent chat index. One [`AgentRuns`] per agent (same shape as `/api/agents/runs`), in the
/// store's list order; the client flattens and sorts them.
///
/// `limit` is the chat rail's page: the newest N sessions across every agent — plus every one that
/// is running or blocked on a person, whatever its age — with `total` saying how many there were to
/// choose from. `None` answers with all of them, which is what the pages that read the whole
/// history — Analytics, the Agents index — ask for.
///
/// `hidden` is the decision that used to be the rail's own, moved here: `Some(false)` for the main
/// listing (a hidden run stays out unless it is asking a question nobody has answered — see
/// [`filter_by_hidden`]), `Some(true)` for the Hidden band, fetched only while it is open, and
/// `None` for everyone else — a workbench, Analytics, an older client that sends no such
/// parameter — which gets the whole history exactly as it always has.
/// The sessions rail's `?filter=` narrowing — its "Only starred" / "Only started any user" /
/// "Only started by me" box, moved server-side. `All` is the *absence* of the
/// parameter, so an unnarrowed rail sends the same request it always did; only these three ever
/// reach [`all_agent_runs`]. The wire strings are the contract with the client's
/// `SessionFilter::query_value`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RunFilter {
    /// Only runs a person started, named or not — `launched_by == human` or `human:<user>`.
    Mine,
    /// Only runs *this* person started — the same runs [`Self::Mine`] keeps, narrowed to the one
    /// whose name (`adi_agents::launcher::human_user`) matches whoever is asking (`asking_user`).
    /// On a machine paired with nobody there is only one person it could ever be, so this and
    /// [`Self::Mine`] answer the same question until a fleet puts somebody
    /// else's launches in the same store.
    Me,
    /// Only runs whose agent is starred on the Agents page.
    Starred,
}

impl RunFilter {
    /// Parse the `?filter=` value. Anything unrecognized — including `all` and an empty string —
    /// is `None`, which leaves the index unnarrowed, so a stray value fails open rather than
    /// hiding every row.
    #[must_use]
    pub fn from_query(value: &str) -> Option<Self> {
        match value {
            "mine" => Some(Self::Mine),
            "me" => Some(Self::Me),
            "starred" => Some(Self::Starred),
            _ => None,
        }
    }
}

///
/// `group` is the rail's `?group=project` ([`ProjectGrouping`]): the answer also carries
/// [`AllAgentRuns::groups`], and with a per-project page the `limit` cut is replaced by one cut per
/// project — see [`project_groups`]. `None` leaves it empty, as every other caller wants.
#[must_use]
pub fn all_agent_runs(
    store: &Agents,
    limit: Option<usize>,
    hidden: Option<bool>,
    filter: Option<RunFilter>,
    group: Option<ProjectGrouping<'_>>,
    sender: Option<FleetSender<'_>>,
) -> Response {
    match store.list() {
        Ok(agents) => ok_json(&all_agent_runs_among(
            store, &agents, limit, hidden, filter, group, sender,
        )),
        Err(e) => Response::from(&e),
    }
}

/// Cursor for keyset-paginated older thread delta queries (`(last_activity, id) < cursor`).
pub(crate) struct ActiveThreadCursor<'a> {
    pub before_last_activity: u64,
    pub before_id: Option<&'a str>,
}

/// One row produced by [`active_thread_runs_among`].
pub(crate) struct ActiveThreadRun {
    pub agent: String,
    pub interactive: bool,
    pub answerable: bool,
    pub caps: AgentCapabilities,
    pub run: AgentRunInfo,
}

/// Result of [`active_thread_runs_among`].
pub(crate) struct ActiveThreadRunsResult {
    pub asking_user: Option<String>,
    pub rows: Vec<ActiveThreadRun>,
}

fn active_thread_priority(r: &AgentRunInfo) -> u8 {
    if r.pending_question.is_some() {
        0
    } else if r.running {
        1
    } else if !r.awaits.is_empty() {
        2
    } else if r.starred {
        3
    } else {
        4
    }
}

fn is_active_thread_run(r: &AgentRunInfo, cutoff_ms: u64) -> bool {
    r.pending_question.is_some()
        || r.running
        || !r.awaits.is_empty()
        || r.starred
        || r.last_activity >= cutoff_ms
}

fn matches_hidden_run(r: &AgentRunInfo, hidden: Option<bool>) -> bool {
    match hidden {
        Some(true) => r.hidden && r.pending_question.is_none(),
        Some(false) => r.pending_question.is_some() || !r.hidden,
        None => true,
    }
}

fn matches_run_filter_one(
    r: &AgentRunInfo,
    agent_name: &str,
    filter: Option<RunFilter>,
    starred: &std::collections::HashSet<&str>,
    callers: &[adi_agents::launcher::HumanCaller<'_>],
) -> bool {
    let Some(filter) = filter else {
        return true;
    };
    match filter {
        RunFilter::Mine => adi_agents::launcher::is_human(&r.launched_by),
        RunFilter::Me => adi_agents::launcher::matches_any_human_caller(&r.launched_by, callers),
        RunFilter::Starred => starred.contains(agent_name),
    }
}

fn run_info_to_wire(
    agent_name: &str,
    r: adi_agents::RunInfo,
    waiting: &Waiting,
    awaiting: &Awaiting,
) -> AgentRunInfo {
    let title = r.effective_title().map(ToString::to_string);
    AgentRunInfo {
        caps: Some(wire_caps(r.capabilities)),
        pending_question: waiting.get(agent_name, &r.run_id),
        awaits: awaiting.get(agent_name, &r.run_id),
        run_id: r.run_id,
        started_at: r.started_at,
        last_activity: r.last_activity,
        message: title_of(&r.message),
        title,
        agent_title: r.agent_title,
        running: r.running,
        state: Some(wire_run_state(r.state)),
        hidden: r.hidden,
        starred: r.starred,
        launched_by: r.launched_by,
        overrides: r.overrides,
        outcome: r.outcome.map(agent_run_outcome),
    }
}

/// SQL-pushed query for GraphQL `activeThreads` — replaces scanning every session of every agent
/// in memory with targeted index scans (`sessions_starred`, `sessions_recent_activity`,
/// `list_potentially_live`) and keyset cursor delta paging (`before_last_activity`, `before_id`).
#[allow(clippy::too_many_arguments)]
pub(crate) fn active_thread_runs_among(
    store: &Agents,
    agents: &[StoredAgent],
    cutoff_ms: u64,
    hidden: Option<bool>,
    filter: Option<RunFilter>,
    min_count: Option<usize>,
    cursor: Option<ActiveThreadCursor<'_>>,
    limit: Option<usize>,
    sender: Option<FleetSender<'_>>,
) -> ActiveThreadRunsResult {
    let who = asking_user(sender);
    let asking_user_owned = who.map(ToString::to_string);
    let owned_callers = super::siblings::sibling_human_callers(store.config(), sender);
    let callers: Vec<adi_agents::launcher::HumanCaller<'_>> =
        owned_callers.iter().map(|c| c.as_borrowed()).collect();
    // Read pending questions and awaits once right after `store.list()` (matching
    // `all_agent_runs_among` ordering).
    let waiting = Waiting::of(store);
    let awaiting = Awaiting::of(store);

    let headless: Vec<&StoredAgent> = agents
        .iter()
        .filter(|a| Agents::has_run_history(a))
        .collect();
    if headless.is_empty() {
        return ActiveThreadRunsResult {
            asking_user: asking_user_owned,
            rows: Vec::new(),
        };
    }

    let by_name: std::collections::HashMap<&str, &StoredAgent> =
        headless.iter().map(|a| (a.name.as_str(), *a)).collect();
    let starred_agents: std::collections::HashSet<&str> = headless
        .iter()
        .filter(|a| a.manifest.starred)
        .map(|a| a.name.as_str())
        .collect();
    let filtered_agent_names: Vec<String> = headless
        .iter()
        .filter(|a| filter != Some(RunFilter::Starred) || starred_agents.contains(a.name.as_str()))
        .map(|a| a.name.clone())
        .collect();
    let launcher_sql = match filter {
        Some(RunFilter::Mine) => Some(adi_agents::store::LauncherSqlFilter::Human),
        Some(RunFilter::Me) => Some(adi_agents::store::LauncherSqlFilter::HumanCallers(&callers)),
        Some(RunFilter::Starred) | None => None,
    };

    let sessions = store.sessions();
    let all_queued = sessions.all_sessions_with_queue();
    let caps_by_agent: std::collections::HashMap<&str, AgentCapabilities> = headless
        .iter()
        .map(|a| (a.name.as_str(), agent_caps(a)))
        .collect();

    let hydrate_records =
        |records: Vec<adi_agents::store::SessionRecord>| -> Vec<(String, AgentRunInfo)> {
            let mut grouped: std::collections::HashMap<
                String,
                Vec<adi_agents::store::SessionRecord>,
            > = std::collections::HashMap::new();
            for rec in records {
                if by_name.contains_key(rec.agent.as_str()) {
                    grouped.entry(rec.agent.clone()).or_default().push(rec);
                }
            }
            let mut out = Vec::new();
            for (agent_name, agent_records) in grouped {
                let Some(&stored_agent) = by_name.get(agent_name.as_str()) else {
                    continue;
                };
                let awaiting_ids: std::collections::HashSet<String> = awaiting
                    .0
                    .keys()
                    .filter(|(a, _)| a == &agent_name)
                    .map(|(_, c)| c.clone())
                    .collect();
                let asked_ids: std::collections::HashSet<String> = waiting
                    .0
                    .keys()
                    .filter(|(a, _)| a == &agent_name)
                    .map(|(_, c)| c.clone())
                    .collect();
                let queued_ids: std::collections::HashSet<String> = all_queued
                    .iter()
                    .filter(|(a, _)| a == &agent_name)
                    .map(|(_, c)| c.clone())
                    .collect();
                for run in store.hydrate_runs(
                    stored_agent,
                    agent_records,
                    &awaiting_ids,
                    &asked_ids,
                    &queued_ids,
                ) {
                    let wire = run_info_to_wire(&agent_name, run, &waiting, &awaiting);
                    if matches_hidden_run(&wire, hidden)
                        && matches_run_filter_one(
                            &wire,
                            &agent_name,
                            filter,
                            &starred_agents,
                            &callers,
                        )
                    {
                        out.push((agent_name.clone(), wire));
                    }
                }
            }
            out
        };

    // Branch A: Keyset cursor delta page — fetch ONLY the next `page_limit` older inactive
    // unstarred rows strictly before `(before_last_activity, before_id)`.
    if let Some(cursor) = cursor {
        let page_limit = limit.unwrap_or(20);
        if page_limit == 0 || filtered_agent_names.is_empty() {
            return ActiveThreadRunsResult {
                asking_user: asking_user_owned,
                rows: Vec::new(),
            };
        }
        // Buffer for hot (pending_question / awaiting / live) sessions that might sit inside the
        // requested time range so excluding them never under-fills a page.
        let hot_buffer = waiting
            .0
            .keys()
            .filter(|(a, _)| by_name.contains_key(a.as_str()))
            .count()
            + awaiting
                .0
                .keys()
                .filter(|(a, _)| by_name.contains_key(a.as_str()))
                .count()
            + sessions
                .list_potentially_live()
                .iter()
                .filter(|r| by_name.contains_key(r.agent.as_str()))
                .count();

        let delta_filter = adi_agents::store::RecentRunsFilter {
            agents: Some(&filtered_agent_names),
            hidden,
            starred: Some(false),
            launcher: launcher_sql,
        };
        let raw = sessions.list_older_for_runs(
            cursor.before_last_activity,
            cursor.before_id,
            &delta_filter,
            page_limit.saturating_add(hot_buffer),
        );
        let mut hydrated: Vec<(String, AgentRunInfo)> = hydrate_records(raw)
            .into_iter()
            .filter(|(_, run)| {
                !run.starred
                    && !run.running
                    && run.pending_question.is_none()
                    && run.awaits.is_empty()
            })
            .collect();
        hydrated.sort_by(|a, b| {
            b.1.last_activity
                .cmp(&a.1.last_activity)
                .then_with(|| b.1.run_id.cmp(&a.1.run_id))
        });
        hydrated.truncate(page_limit);
        let rows = hydrated
            .into_iter()
            .filter_map(|(agent, run)| {
                let caps = caps_by_agent.get(agent.as_str())?.clone();
                Some(ActiveThreadRun {
                    agent,
                    interactive: caps.interactive,
                    answerable: caps.answerable,
                    caps,
                    run,
                })
            })
            .collect();
        return ActiveThreadRunsResult {
            asking_user: asking_user_owned,
            rows,
        };
    }

    // Branch B: Head page (Page 0) — targeted SQL reads for hot/active threads plus optional
    // bounded SQL backfill up to `min_count` unstarred rows.
    let mut candidate_map: std::collections::HashMap<
        (String, String),
        adi_agents::store::SessionRecord,
    > = std::collections::HashMap::new();

    // 1. Sessions with pending questions or pending awaits (tiny set, loaded regardless of age so
    //    matching sessions still surface even when older than `cutoff_ms`; `hydrate_records`
    //    applies `matches_hidden_run` and `matches_run_filter_one`).
    let mut hot_explicit_keys: Vec<(String, String)> = Vec::new();
    let mut explicit_seen: std::collections::HashSet<(String, String)> =
        std::collections::HashSet::new();
    for (agent, conv) in waiting.0.keys().chain(awaiting.0.keys()) {
        if by_name.contains_key(agent.as_str()) {
            let key = (agent.clone(), conv.clone());
            if explicit_seen.insert(key.clone()) {
                hot_explicit_keys.push(key);
            }
        }
    }
    for rec in sessions.list_for_runs_by_keys(&hot_explicit_keys) {
        candidate_map.insert((rec.agent.clone(), rec.id.clone()), rec);
    }

    // 2. Potentially live sessions (tiny set from SQL predicate).
    for rec in sessions.list_potentially_live() {
        if by_name.contains_key(rec.agent.as_str()) {
            candidate_map
                .entry((rec.agent.clone(), rec.id.clone()))
                .or_insert(rec);
        }
    }

    // 3. Starred sessions (partial index `sessions_starred`).
    if !filtered_agent_names.is_empty() {
        for rec in sessions.list_starred_for_runs(Some(&filtered_agent_names)) {
            candidate_map
                .entry((rec.agent.clone(), rec.id.clone()))
                .or_insert(rec);
        }
    }

    // 4. Recent sessions within `cutoff_ms` (index range scan on `sessions_recent_activity`).
    if !filtered_agent_names.is_empty() {
        let recent_filter = adi_agents::store::RecentRunsFilter {
            agents: Some(&filtered_agent_names),
            hidden,
            starred: None,
            launcher: launcher_sql,
        };
        for rec in sessions.list_recent_for_runs(cutoff_ms, &recent_filter, None) {
            candidate_map
                .entry((rec.agent.clone(), rec.id.clone()))
                .or_insert(rec);
        }
    }

    let mut entries: Vec<(u8, u64, String, String, AgentRunInfo)> = Vec::new();
    let mut included_active_keys: std::collections::HashSet<(String, String)> =
        std::collections::HashSet::new();
    let mut active_old_count = 0usize;

    for (agent, run) in hydrate_records(candidate_map.into_values().collect()) {
        if !is_active_thread_run(&run, cutoff_ms) {
            continue;
        }
        let priority = active_thread_priority(&run);
        let last_activity = run.last_activity;
        let run_id = run.run_id.clone();
        if last_activity < cutoff_ms {
            active_old_count += 1;
        }
        included_active_keys.insert((agent.clone(), run_id.clone()));
        entries.push((priority, last_activity, run_id, agent, run));
    }

    // Count only inactive unstarred threads toward `min_count` so active threads (pending
    // question, running, awaiting) always sit on top of at least `min_count` recent chats rather
    // than eating into the backfill budget.
    let inactive_recent_unstarred = entries
        .iter()
        .filter(|e| {
            !e.4.starred && e.4.pending_question.is_none() && !e.4.running && e.4.awaits.is_empty()
        })
        .count();
    if let Some(min_inactive) = min_count
        && inactive_recent_unstarred < min_inactive
        && !filtered_agent_names.is_empty()
    {
        let needed = min_inactive - inactive_recent_unstarred;
        let backfill_filter = adi_agents::store::RecentRunsFilter {
            agents: Some(&filtered_agent_names),
            hidden,
            starred: Some(false),
            launcher: launcher_sql,
        };
        let older_raw: Vec<adi_agents::store::SessionRecord> = sessions
            .list_older_for_runs(
                cutoff_ms,
                None,
                &backfill_filter,
                needed.saturating_add(active_old_count),
            )
            .into_iter()
            .filter(|rec| !included_active_keys.contains(&(rec.agent.clone(), rec.id.clone())))
            .collect();
        let mut older_hydrated = hydrate_records(older_raw);
        older_hydrated.sort_by(|a, b| {
            b.1.last_activity
                .cmp(&a.1.last_activity)
                .then_with(|| b.1.run_id.cmp(&a.1.run_id))
        });
        for (agent, run) in older_hydrated.into_iter().take(needed) {
            let last_activity = run.last_activity;
            let run_id = run.run_id.clone();
            entries.push((5, last_activity, run_id, agent, run));
        }
    }

    entries.sort_by(|a, b| {
        a.0.cmp(&b.0)
            .then_with(|| b.1.cmp(&a.1))
            .then_with(|| b.2.cmp(&a.2))
    });
    if let Some(max) = limit {
        entries.truncate(max);
    }

    let rows = entries
        .into_iter()
        .filter_map(|(_, _, _, agent, run)| {
            let caps = caps_by_agent.get(agent.as_str())?.clone();
            Some(ActiveThreadRun {
                agent,
                interactive: caps.interactive,
                answerable: caps.answerable,
                caps,
                run,
            })
        })
        .collect();

    ActiveThreadRunsResult {
        asking_user: asking_user_owned,
        rows,
    }
}

/// [`all_agent_runs`] as a value, for a caller that already holds [`Agents::list`]'s result — the
/// counterpart of [`agents_state_among`]. Covers the agents it is handed, which may be a selection.
pub(crate) fn all_agent_runs_among(
    store: &Agents,
    agents: &[StoredAgent],
    limit: Option<usize>,
    hidden: Option<bool>,
    filter: Option<RunFilter>,
    group: Option<ProjectGrouping<'_>>,
    sender: Option<FleetSender<'_>>,
) -> AllAgentRuns {
    // Which agents are starred, read off the manifests before `agents` is remapped into
    // `AgentRuns` (which does not carry the agent-level mark) — the set `RunFilter::Starred`
    // narrows by. The Agents page's ★ is a fact about the agent, not the run.
    let starred: std::collections::HashSet<&str> = agents
        .iter()
        .filter(|a| a.manifest.starred)
        .map(|a| a.name.as_str())
        .collect();
    // One question query for the whole answer rather than one per agent: the index is
    // partial and the usual row count is zero, but this endpoint is the chat rail's poll
    // and everything on its path is paid for on every tick.
    let waiting = Waiting::of(store);
    let awaiting = Awaiting::of(store);
    let mut runs: Vec<AgentRuns> = agents
        .iter()
        .map(|a| runs_response_with(store, a, &waiting, &awaiting))
        .collect();
    if let Some(only_hidden) = hidden {
        runs = filter_by_hidden(runs, only_hidden);
    }
    // Who is asking, by the same identity a human launch is named with (`asking_user`) —
    // computed whether or not `filter` narrows by it, because it also rides along in the
    // answer for the client to mirror `?filter=me` over `watch.runs`, which never asks the
    // server.
    let who = asking_user(sender);
    let owned_callers = super::siblings::sibling_human_callers(store.config(), sender);
    let callers: Vec<adi_agents::launcher::HumanCaller<'_>> =
        owned_callers.iter().map(|c| c.as_borrowed()).collect();
    if let Some(filter) = filter {
        runs = filter_by_run(runs, filter, &starred, &callers);
    }
    // Counted after the `hidden` and `filter` narrowings and before the `limit` cut, so the
    // rail's "N older", the Hidden band's count and a narrowed view's count each describe the
    // population that was actually asked for, not the whole store.
    let total = runs.iter().map(|a| a.runs.len()).sum();
    let groups = match group {
        Some(grouping) => match grouping.kind {
            RunGroupKind::Project => {
                let names = project_names(grouping.projects);
                let (cut, groups) = project_groups(
                    agents,
                    runs,
                    &names,
                    grouping.per_group,
                    &grouping.more,
                    limit,
                );
                runs = cut;
                groups
            }
            RunGroupKind::Agent => {
                let (cut, groups) = agent_groups(runs, grouping.per_group, &grouping.more, limit);
                runs = cut;
                groups
            }
        },
        None => {
            if let Some(limit) = limit {
                runs = newest(runs, limit);
            }
            Vec::new()
        }
    };
    AllAgentRuns {
        agents: runs,
        total,
        asking_user: who.map(ToString::to_string),
        groups,
    }
}

/// Which server-side band `?group=` asked for.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RunGroupKind {
    /// Group agents by their manifest's project (`?group=project`).
    Project,
    /// One band per agent with its own page and total (`?group=agent`).
    Agent,
}

/// The rail's `?group=project` or `?group=agent` request: the project registry headings are named
/// from, and — when `group_limit` is sent — a page **per group** instead of one page across the
/// whole index, so a quiet project or agent still shows its newest few rather than none at all.
///
/// `more` is each group's own Load more, `group_more=<key>:<n>,…`: how many sessions past
/// `per_group` that group has asked for. Under `?group=project`, the key is the project id or
/// [`NO_PROJECT_KEY`] for agents in no project; under `?group=agent`, the key is the agent name.
pub struct ProjectGrouping<'a> {
    pub kind: RunGroupKind,
    pub projects: &'a adi_projects::Projects,
    pub per_group: Option<usize>,
    pub more: BTreeMap<String, usize>,
}

/// The `group_more` key of agents filed under no project.
pub const NO_PROJECT_KEY: &str = "~";

impl<'a> ProjectGrouping<'a> {
    /// Parse the query: `None` unless `group=project` or `group=agent`. A malformed `group_limit`
    /// or `group_more` entry is dropped rather than refused, the same fail-open reading
    /// [`RunFilter::from_query`] gives a stray value.
    #[must_use]
    pub fn from_query(
        projects: &'a adi_projects::Projects,
        group: Option<&str>,
        per_group: Option<&str>,
        more: Option<&str>,
    ) -> Option<Self> {
        let kind = match group {
            Some("project") => RunGroupKind::Project,
            Some("agent") => RunGroupKind::Agent,
            _ => return None,
        };
        Some(Self {
            kind,
            projects,
            per_group: per_group.and_then(|n| n.parse().ok()),
            more: more
                .unwrap_or_default()
                .split(',')
                .filter_map(|pair| {
                    let (key, n) = pair.rsplit_once(':')?;
                    Some((key.to_string(), n.parse().ok()?))
                })
                .collect(),
        })
    }
}

/// Every registered project's display name, keyed by id — archived ones included, since an agent can
/// still be filed under one. A registry that cannot be read yields an empty map, and every group then
/// falls back to its bare id rather than failing the rail's poll.
fn project_names(projects: &adi_projects::Projects) -> BTreeMap<String, String> {
    projects
        .list()
        .unwrap_or_default()
        .into_iter()
        .map(|p| (p.id.clone(), p.display_name().to_string()))
        .collect()
}

/// The `?group=project` cut and bands: each agent filed under its manifest's project, projects
/// ordered by display name (case-insensitive), then agents in no project as the last band. Answers
/// the runs as cut, and the bands over them.
///
/// The cut is [`newest`] run once per project when there is a per-project page, so each
/// keeps what the rail's own cut always keeps (running, asking, awaiting, starred) plus its newest
/// `per_group + more`; without one it is the plain `limit` across the index. Each band's `total` is
/// counted before either, which is what tells the client a project has more behind its Load more.
///
/// "No project" goes last rather than first because it is where the root agent and every global
/// helper live — on most machines the busiest band, and one that would otherwise push every
/// project's heading below the fold. An agent with nothing left after the cut draws no band, except
/// an interactive one: its live terminal is a row the client draws without a run record.
fn project_groups(
    agents: &[StoredAgent],
    runs: Vec<AgentRuns>,
    names: &BTreeMap<String, String>,
    per_group: Option<usize>,
    more: &BTreeMap<String, usize>,
    limit: Option<usize>,
) -> (Vec<AgentRuns>, Vec<RunGroup>) {
    let project_of: std::collections::HashMap<&str, Option<&str>> = agents
        .iter()
        .map(|a| {
            let project = a
                .manifest
                .project
                .as_deref()
                .filter(|p| !p.trim().is_empty());
            (a.name.as_str(), project)
        })
        .collect();
    let project = |ar: &AgentRuns| project_of.get(ar.name.as_str()).copied().flatten();
    let mut totals: BTreeMap<Option<&str>, usize> = BTreeMap::new();
    for ar in &runs {
        *totals.entry(project(ar)).or_default() += ar.runs.len();
    }
    let runs = match per_group {
        Some(per_group) => {
            let mut buckets: BTreeMap<Option<&str>, Vec<AgentRuns>> = BTreeMap::new();
            for ar in runs {
                buckets.entry(project(&ar)).or_default().push(ar);
            }
            buckets
                .into_iter()
                .flat_map(|(key, bucket)| {
                    let more = more
                        .get(key.unwrap_or(NO_PROJECT_KEY))
                        .copied()
                        .unwrap_or(0);
                    newest(bucket, per_group.saturating_add(more))
                })
                .collect()
        }
        None => match limit {
            Some(limit) => newest(runs, limit),
            None => runs,
        },
    };
    let mut by_project: BTreeMap<Option<&str>, Vec<String>> = BTreeMap::new();
    for ar in runs
        .iter()
        .filter(|ar| ar.interactive || !ar.runs.is_empty())
    {
        by_project
            .entry(project(ar))
            .or_default()
            .push(ar.name.clone());
    }
    let mut groups: Vec<RunGroup> = by_project
        .into_iter()
        .map(|(project, agents)| RunGroup {
            label: match project {
                Some(id) => names.get(id).cloned().unwrap_or_else(|| id.to_string()),
                None => "No project".to_string(),
            },
            total: totals.get(&project).copied().unwrap_or(0),
            project: project.map(str::to_string),
            agent: None,
            agents,
        })
        .collect();
    groups.sort_by_cached_key(|g| (g.project.is_none(), g.label.to_lowercase()));
    (runs, groups)
}

/// The `?group=agent` cut and bands: one band per agent, each paged independently with
/// `per_group + more[agent]`, so an agent whose chats are older than a busier agent's still shows
/// its newest page and knows its exact pre-cut `total` for native per-agent Load more.
fn agent_groups(
    runs: Vec<AgentRuns>,
    per_group: Option<usize>,
    more: &BTreeMap<String, usize>,
    limit: Option<usize>,
) -> (Vec<AgentRuns>, Vec<RunGroup>) {
    let totals: std::collections::HashMap<String, usize> = runs
        .iter()
        .map(|ar| (ar.name.clone(), ar.runs.len()))
        .collect();
    let runs = match per_group {
        Some(per_group) => runs
            .into_iter()
            .flat_map(|ar| {
                let extra = more.get(&ar.name).copied().unwrap_or(0);
                newest(vec![ar], per_group.saturating_add(extra))
            })
            .collect(),
        None => match limit {
            Some(limit) => newest(runs, limit),
            None => runs,
        },
    };
    let groups: Vec<RunGroup> = runs
        .iter()
        .filter(|ar| ar.interactive || !ar.runs.is_empty())
        .map(|ar| RunGroup {
            project: None,
            agent: Some(ar.name.clone()),
            label: ar.name.clone(),
            agents: vec![ar.name.clone()],
            total: totals.get(&ar.name).copied().unwrap_or(0),
        })
        .collect();
    (runs, groups)
}

/// The username behind this specific request — the mesh credential's own name
/// ([`FleetSender::user`]), when the gateway attached one, or `None` for a request that never
/// left this machine. The same identity [`sender_marker`] tags a message with, read instead for
/// what a human launch is named with and what `?filter=me` narrows by.
pub(super) fn asking_user<'a>(sender: Option<FleetSender<'a>>) -> Option<&'a str> {
    sender
        .filter(|s| !s.nickname.is_empty() && !s.user.is_empty())
        .map(|s| s.user)
}

/// Originating machine id for the caller — the peer's pinned `petname` (falling back to
/// `nickname`) for fleet requests, or this machine's own mesh nickname for local requests.
/// Matches [`attribute_human`] so `RunFilter::Me`, unread counts, and notifications separate
/// distinct peers that authenticate with the same credential username.
pub(crate) fn caller_machine(
    config: &adi_config::Config,
    sender: Option<FleetSender<'_>>,
) -> Option<String> {
    match sender {
        Some(s) => (!s.petname.trim().is_empty())
            .then(|| s.petname.trim().to_string())
            .or_else(|| (!s.nickname.trim().is_empty()).then(|| s.nickname.trim().to_string())),
        None => {
            let local_name = adi_mesh::node::nickname_in(config);
            (!local_name.trim().is_empty()).then(|| local_name.trim().to_string())
        }
    }
}

/// Attribute a human launch with who asked ([`asking_user`]) and which machine originated it:
/// - Local launch (`sender: None`) → `human@<local-node>` (preserving an explicit `@machine` or
///   `:user` if already set).
/// - Fleet peer launch (`sender: Some(s)`) → `human:<user>@<petname>` (or `human@<petname>` when
///   the peer credential has no username), always using the authenticated peer identity so a peer
///   cannot spoof another user or machine.
///
/// Anything that already names an agent (`agent:<name>`) or automation (`automation`) is left
/// untouched.
pub(super) fn attribute_human(
    config: &adi_config::Config,
    launched_by: &str,
    sender: Option<FleetSender<'_>>,
) -> String {
    if !adi_agents::launcher::is_human(launched_by) {
        return launched_by.to_string();
    }
    match sender {
        Some(s) => {
            let machine = (!s.petname.trim().is_empty())
                .then_some(s.petname.trim())
                .or_else(|| (!s.nickname.trim().is_empty()).then_some(s.nickname.trim()));
            adi_agents::launcher::format_human(asking_user(Some(s)), machine)
        }
        None => {
            let user = adi_agents::launcher::human_user(launched_by);
            let local_name = adi_mesh::node::nickname_in(config);
            let machine = adi_agents::launcher::human_machine(launched_by)
                .or_else(|| (!local_name.trim().is_empty()).then_some(local_name.trim()));
            adi_agents::launcher::format_human(user, machine)
        }
    }
}

/// The `?hidden=` narrowing: keep only the runs the mode asks for, per agent.
///
/// `only_hidden: false` is the rail's main listing — everything **not** hidden, plus a hidden run
/// that is asking a question nobody has answered yet, because a question left where nobody looks is
/// a run stopped for good. `only_hidden: true` is the mirror of that for the
/// Hidden band: hidden runs, minus the ones asking a question, which the main listing above already
/// carries and must not be drawn twice.
fn filter_by_hidden(mut agents: Vec<AgentRuns>, only_hidden: bool) -> Vec<AgentRuns> {
    for a in &mut agents {
        a.runs.retain(|r| {
            if only_hidden {
                r.hidden && r.pending_question.is_none()
            } else {
                r.pending_question.is_some() || !r.hidden
            }
        });
    }
    agents
}

/// The `?filter=` narrowing: keep only the runs the sessions rail's box would draw, per agent —
/// the same job [`filter_by_hidden`] does for `?hidden=`, for the "Only starred" / "Only started
/// any user" / "Only started by me" choice instead. Applied here so the `?limit=` page and `total`
/// describe the narrowed population, which is the whole point of pushing the filter down: a
/// `limit` of 100 over the *whole* index leaves a filtered view showing a handful of rows with the
/// rest stranded behind "Load more".
///
/// [`RunFilter::Mine`] keeps a run any person started; [`RunFilter::Me`] narrows that to the one
/// whose identity matches `caller`; [`RunFilter::Starred`] keeps a run whose agent is in
/// `starred`. Pending questions do not bypass the filter: runs outside the narrowed population stay
/// filtered out even when waiting for an answer.
///
/// The client re-applies its own copy of this filter over the answer, because the rail draws rows
/// this index does not carry — a pty agent's live terminal, the open conversation's own history from
/// the unfiltered `POST /api/agents/runs`. Narrowing here only makes the paging and the counts agree
/// with what the client will draw; it is never the last word on what shows.
fn filter_by_run(
    mut agents: Vec<AgentRuns>,
    filter: RunFilter,
    starred: &std::collections::HashSet<&str>,
    callers: &[adi_agents::launcher::HumanCaller<'_>],
) -> Vec<AgentRuns> {
    for a in &mut agents {
        let agent_starred = starred.contains(a.name.as_str());
        a.runs.retain(|r| match filter {
            RunFilter::Mine => adi_agents::launcher::is_human(&r.launched_by),
            RunFilter::Me => {
                adi_agents::launcher::matches_any_human_caller(&r.launched_by, callers)
            }
            RunFilter::Starred => agent_starred,
        });
    }
    agents
}

/// Cut the whole index down to its newest `limit` sessions, counted across agents rather than
/// within each one — "the last hundred chats" is one list in the rail, and a per-agent cut would
/// spend the budget on agents nobody has touched in months.
///
/// A session that is **running**, **blocked on a person**, **awaiting a wake**, or **starred** is
/// kept whatever its age and without spending the budget. The first three are the rail's other
/// bands, and they are inboxes rather than history: a question asked three months ago and never
/// answered is exactly the row a person needs to still be shown, and it is the paging that would
/// have quietly swallowed it. An await says the same thing about a conversation nobody is blocked
/// on — it is going to speak again, and a rail that had already paged it out would show it
/// reappearing from nowhere. The last is the same argument made by hand — a star says *keep this
/// one where I can find it*, and a page that dropped it would answer the mark with the one
/// behaviour it was made to prevent. There are only ever a handful of any of them; a machine with a
/// hundred live runs has a different problem, and one with a hundred starred chats has said so
/// deliberately.
///
/// Every agent survives the cut, runs or none: an interactive agent has no runs to begin with and
/// still contributes a row, and the client reads `caps` off this same listing.
fn newest(agents: Vec<AgentRuns>, limit: usize) -> Vec<AgentRuns> {
    let held = |r: &AgentRunInfo| {
        r.running || r.pending_question.is_some() || !r.awaits.is_empty() || r.starred
    };
    let mut index: Vec<(u64, usize, usize)> = agents
        .iter()
        .enumerate()
        .flat_map(|(ai, a)| {
            a.runs
                .iter()
                .enumerate()
                .filter(|(_, r)| !held(r))
                .map(move |(ri, r)| (last_touch(r), ai, ri))
        })
        .collect();
    if index.len() <= limit {
        return agents;
    }
    // Newest first, ties settled by position — which is the store's own newest-first order, so an
    // agent whose sessions all share a timestamp is cut from its own tail rather than at random.
    index.sort_unstable_by(|a, b| b.0.cmp(&a.0).then(a.1.cmp(&b.1)).then(a.2.cmp(&b.2)));
    index.truncate(limit);
    let mut keep: Vec<std::collections::HashSet<usize>> =
        vec![std::collections::HashSet::new(); agents.len()];
    for (_, ai, ri) in index {
        keep[ai].insert(ri);
    }
    agents
        .into_iter()
        .zip(keep)
        .map(|(mut a, keep)| {
            let mut i = 0;
            a.runs.retain(|r| {
                let wanted = keep.contains(&i) || held(r);
                i += 1;
                wanted
            });
            a
        })
        .collect()
}

/// When a session last moved — its own last activity, or its start for a run old enough to predate
/// the field. The rail sorts on this, so the cut has to agree with it.
fn last_touch(r: &AgentRunInfo) -> u64 {
    r.last_activity.max(r.started_at)
}

/// Every conversation that is blocked on a person, keyed by the pair that names one.
///
/// Built once and read per run. The alternative — asking per row — is a round trip apiece to
/// answer *nothing pending* for all but a handful of several hundred conversations.
struct Waiting(std::collections::HashMap<(String, String), adi_agents::store::Ask>);

impl Waiting {
    fn of(store: &Agents) -> Self {
        Self(
            store
                .pending_questions()
                .into_iter()
                .map(|ask| ((ask.agent.clone(), ask.conv.clone()), ask))
                .collect(),
        )
    }

    fn get(&self, agent: &str, conv: &str) -> Option<AgentAsk> {
        self.0
            .get(&(agent.to_string(), conv.to_string()))
            .map(agent_ask)
    }
}

/// Every conversation with a wake registered, keyed by the pair that names one.
///
/// Built once and read per run, for the reason [`Waiting`] is: the store answers *every* pending
/// await in one directory scan, and asking it per row would be that scan again for each of several
/// hundred conversations to be told "none" by all but a handful.
struct Awaiting(std::collections::HashMap<(String, String), Vec<AgentAwait>>);

impl Awaiting {
    fn of(store: &Agents) -> Self {
        let mut by_conversation: std::collections::HashMap<(String, String), Vec<AgentAwait>> =
            std::collections::HashMap::new();
        let mut targets = std::collections::HashMap::new();
        for a in adi_agents::awaits::Awaits::with_config(store.config().clone()).list() {
            let target = resolve_await_target(store, &a, &mut targets);
            by_conversation
                .entry((a.agent.clone(), a.conv.clone()))
                .or_default()
                .push(agent_await(&a, target));
        }
        Self(by_conversation)
    }

    fn get(&self, agent: &str, conv: &str) -> Vec<AgentAwait> {
        self.0
            .get(&(agent.to_string(), conv.to_string()))
            .cloned()
            .unwrap_or_default()
    }
}

/// One conversation's pending awaits, for the snapshots that carry them.
///
/// A directory scan, on a poll that runs once a second. That is what the store costs however it is
/// asked — the records are a handful of small JSON files and a conversation may hold at most eight
/// — and paying it here is what lets the chat's await bar be a *view* of the store rather than a
/// list the tab has to remember to refresh: a wake registered from anywhere appears within a poll,
/// and one that fires disappears the same way.
fn awaits_of(store: &Agents, agent: &str, run_id: &str) -> Vec<AgentAwait> {
    let mut targets = std::collections::HashMap::new();
    adi_agents::awaits::Awaits::with_config(store.config().clone())
        .for_conversation(agent, run_id)
        .iter()
        .map(|a| {
            let target = resolve_await_target(store, a, &mut targets);
            agent_await(a, target)
        })
        .collect()
}

fn resolve_await_target(
    store: &Agents,
    a: &adi_agents::awaits::Await,
    cache: &mut std::collections::HashMap<(String, String), Option<adi_agents::AwaitTargetInfo>>,
) -> Option<adi_agents::AwaitTargetInfo> {
    let agent = a
        .when
        .get("agent")
        .map(String::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())?;
    let run_id = a
        .when
        .get("run_id")
        .map(String::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())?;
    cache
        .entry((agent.to_string(), run_id.to_string()))
        .or_insert_with(|| store.await_target_info(agent, run_id))
        .clone()
}

/// One stored await as the wire sees it. `summary` is rendered here rather than on the client
/// because [`describe`](adi_agents::awaits::Await::describe) is the store's own sentence for what a
/// wake is waiting on, and a second copy of it in a browser would be a second copy to keep true.
///
/// The stable form, not the countdown: this rides every run record the panel polls, and a summary
/// that changed each second made every waiting conversation's row redraw on every poll.
fn agent_await(
    a: &adi_agents::awaits::Await,
    target: Option<adi_agents::AwaitTargetInfo>,
) -> AgentAwait {
    let (target_title, target_last_action) = match target {
        Some(info) => (info.title, info.last_action),
        None => (None, None),
    };
    AgentAwait {
        id: a.id.clone(),
        note: a.note.clone(),
        summary: a.describe_stable(),
        events: a.events.clone(),
        when: a.when.clone(),
        at: a.at,
        every: a.every,
        check: a.check.clone(),
        expires_at: a.expires_at,
        created_at: a.created_at,
        mcp_auth: a
            .mcp_auth
            .as_ref()
            .map(|m| crate::types::AgentAwaitMcpAuth {
                server: m.server.clone(),
                agent: m.agent.clone(),
                server_name: m.server_name.clone(),
            }),
        adi_report: a
            .adi_report
            .as_ref()
            .map(|r| crate::types::AgentAwaitAdiReport {
                report_id: r.report_id.clone(),
                kind: r.kind.clone(),
                title: r.title.clone(),
                description: r.description.clone(),
                severity: r.severity.clone(),
                component: r.component.clone(),
                context: r.context.clone(),
            }),
        target_title,
        target_last_action,
    }
}

/// Build the [`AgentRuns`] history answer for an agent.
fn runs_response(store: &Agents, agent: &StoredAgent) -> AgentRuns {
    runs_response_with(store, agent, &Waiting::of(store), &Awaiting::of(store))
}

fn runs_response_with(
    store: &Agents,
    agent: &StoredAgent,
    waiting: &Waiting,
    awaiting: &Awaiting,
) -> AgentRuns {
    let caps = agent_caps(agent);
    AgentRuns {
        name: agent.name.clone(),
        interactive: caps.interactive,
        answerable: caps.answerable,
        caps,
        runs: store
            .runs(agent)
            .into_iter()
            .map(|r| run_info_to_wire(&agent.name, r, waiting, awaiting))
            .collect(),
    }
}

/// How much of a run's opening task travels with a *listing*.
///
/// Long enough to read as a first paragraph in a tooltip, short enough that four hundred of them
/// are not the answer. An agent's task is routinely a page of instructions, and at 398 sessions
/// that made the cross-agent index 1.4 MB of prompt — re-sent to every connected panel whenever
/// anything in it changed — to fill a rail that truncates each one to 72 characters anyway. The
/// whole message is never lost: it is the conversation's first turn, and the transcript carries it.
const TITLE_MAX: usize = 300;

/// A run's task, cut to [`TITLE_MAX`] characters on a character boundary.
///
/// Any marker the message opens with is dropped first. A conversation opened from a paired phone is
/// *about* what was asked, not about which machine asked it, and a rail of forty rows each starting
/// `[from: igors-macbook-pro]` says nothing and costs the width that would have. New sessions store
/// the sender as data and never had it in these words; the strip is for every one recorded before
/// that (see `adi_agents::marker`).
pub(super) fn title_of(message: &str) -> String {
    let message = adi_agents::marker::split(message).1;
    if message.chars().count() <= TITLE_MAX {
        return message.to_string();
    }
    let head: String = message.chars().take(TITLE_MAX).collect();
    format!("{head}…")
}

/// The backend's capability profile as a wire [`AgentCapabilities`].
fn agent_caps(agent: &StoredAgent) -> AgentCapabilities {
    wire_caps(adi_agents::capabilities(agent.manifest.runtime()))
}

/// A selected run is governed by the backend pinned to its session, even when the agent has since
/// been repointed. Unknown/legacy ids fall back to the current manifest, matching the runner's own
/// peek fallback for the terminal session that has no run id.
fn run_caps(store: &Agents, agent: &StoredAgent, run_id: &str) -> AgentCapabilities {
    store
        .run_capabilities(&agent.name, run_id)
        .map(wire_caps)
        .unwrap_or_else(|| agent_caps(agent))
}

/// The agent layer's capability vocabulary as the wire sees it.
fn wire_caps(c: adi_agents::BackendCapabilities) -> AgentCapabilities {
    AgentCapabilities {
        interactive: c.interactive,
        history: c.history,
        answerable: c.answerable,
        live_text: c.live_text,
        tool_steps: c.tool_steps,
        thinking: c.thinking,
        metrics: c.metrics,
        // Asking is answering in reverse: a backend with no thread to continue has nowhere to
        // deliver an answer into, so there is nothing to derive separately.
        asks: c.answerable,
        images: c.images,
        rewind: c.rewind,
        // A fact about the queue rather than about any one engine: whatever can be replied to has
        // a queue, and a finished turn is handed all of it (`Agents::advance_queue`).
        batches: c.answerable,
    }
}

/// The richer lifecycle behind `running` (ADI-MONO-101) as the wire sees it.
fn wire_run_state(s: adi_agents::RunLifecycle) -> RunState {
    match s {
        adi_agents::RunLifecycle::Running => RunState::Running,
        adi_agents::RunLifecycle::Waiting => RunState::Waiting,
        adi_agents::RunLifecycle::Finished => RunState::Finished,
    }
}

/// Map a stored [`RunOutcome`](adi_agents::store::RunOutcome) onto its wire shape.
fn agent_run_outcome(outcome: adi_agents::store::RunOutcome) -> AgentRunOutcome {
    AgentRunOutcome {
        terminal_reason: outcome.terminal_reason,
        is_error: outcome.is_error,
        cost_micro_usd: outcome.cost_micro_usd,
        duration_ms: outcome.duration_ms,
        active_ms: outcome.active_ms,
        num_turns: outcome.num_turns,
        result_head: outcome.result_head,
        noted_at: outcome.noted_at,
    }
}

/// Map a stored [`Ask`](adi_agents::store::Ask) onto the wire shape the card draws itself from.
pub(super) fn agent_ask(ask: &adi_agents::store::Ask) -> AgentAsk {
    AgentAsk {
        id: ask.id.clone(),
        asked_at: ask.asked_at,
        note: ask.note.clone(),
        questions: ask
            .questions
            .iter()
            .map(|q| AgentQuestion {
                header: q.header.clone(),
                question: q.question.clone(),
                options: q
                    .options
                    .iter()
                    .map(|o| AgentChoice {
                        label: o.label.clone(),
                        description: o.description.clone(),
                    })
                    .collect(),
                multi_select: q.multi_select,
            })
            .collect(),
        deadline: ask.deadline,
        headline: ask.headline(),
    }
}

/// Map a store [`adi_agents::Turn`] onto its wire [`AgentTurn`], including its steps and metrics.
///
/// A turn recorded before markers were data still carries them in its words, so those are read back
/// out of the text here and the text handed on without them. Every reader downstream then sees one
/// shape — `markers` beside a `text` that is only ever the message — whichever era the row is from.
fn agent_turn(seq: usize, t: adi_agents::Turn) -> AgentTurn {
    let (markers, text) = match t.markers.is_empty() {
        true => {
            let (parsed, body) = adi_agents::marker::split(&t.text);
            (parsed, body.to_string())
        }
        false => (t.markers, t.text),
    };
    AgentTurn {
        role: t.role,
        text,
        seq,
        at: t.at,
        pending: t.pending,
        queued: t.queued,
        mode: queue_mode(t.mode),
        images: t.images.into_iter().map(agent_attachment).collect(),
        steps: t.steps.into_iter().map(agent_step).collect(),
        metrics: t.metrics.map(agent_metrics),
        markers: markers.iter().map(turn_marker).collect(),
        reactions: t
            .reactions
            .into_iter()
            .map(|r| CustomChatReaction {
                emoji: r.emoji,
                users: r.users,
            })
            .collect(),
    }
}

/// Map a stored [`adi_agents::store::QueueMode`] onto its wire shape.
fn queue_mode(mode: adi_agents::store::QueueMode) -> QueueMode {
    match mode {
        adi_agents::store::QueueMode::Regular => QueueMode::Regular,
        adi_agents::store::QueueMode::Asap => QueueMode::Asap,
    }
}

/// The inverse of [`queue_mode`] — what a request's own mode becomes on the way into the store.
fn store_queue_mode(mode: QueueMode) -> adi_agents::store::QueueMode {
    match mode {
        QueueMode::Regular => adi_agents::store::QueueMode::Regular,
        QueueMode::Asap => adi_agents::store::QueueMode::Asap,
    }
}

/// Map a stored [`Marker`] onto its wire shape. Written out rather than shared through serde so the
/// page's copy can gain a kind, or fail to have one, without the store's enum changing.
fn turn_marker(m: &Marker) -> TurnMarker {
    match m {
        Marker::From { node, user } => TurnMarker::From {
            node: node.clone(),
            user: user.clone(),
        },
        Marker::AwaitWoken {
            id,
            cause,
            event,
            check,
        } => TurnMarker::AwaitWoken {
            id: id.clone(),
            cause: match cause {
                adi_agents::Woke::Event => "event",
                adi_agents::Woke::Timer => "timer",
                adi_agents::Woke::Expired => "expired",
                adi_agents::Woke::Dead => "dead",
                adi_agents::Woke::Broken => "broken",
            }
            .to_string(),
            event: event.clone(),
            check: *check,
        },
        Marker::AskAnswered { id, by } => TurnMarker::AskAnswered {
            id: id.clone(),
            by: match by {
                adi_agents::Settled::Person => "person",
                adi_agents::Settled::Default => "default",
            }
            .to_string(),
        },
        Marker::GoalCheck { open } => TurnMarker::GoalCheck { open: *open },
        Marker::PreRun { ran, dropped } => TurnMarker::PreRun {
            ran: *ran,
            dropped: *dropped,
        },
    }
}

/// Map a stored [`adi_agents::store::Attachment`] onto its wire shape.
fn agent_attachment(a: adi_agents::store::Attachment) -> AgentAttachment {
    AgentAttachment {
        id: a.id,
        name: a.name,
        media_type: a.media_type,
        size: a.size,
    }
}

/// Map a store [`adi_agents::Step`] onto its wire [`AgentStep`].
fn agent_step(s: adi_agents::Step) -> AgentStep {
    match s {
        adi_agents::Step::Message { text } => AgentStep::Message { text },
        adi_agents::Step::Thinking { text } => AgentStep::Thinking { text },
        adi_agents::Step::Tool {
            name,
            input,
            status,
            output,
        } => AgentStep::Tool {
            name,
            input,
            status: match status {
                adi_agents::ToolStatus::Running => AgentToolStatus::Running,
                adi_agents::ToolStatus::Ok => AgentToolStatus::Ok,
                adi_agents::ToolStatus::Error => AgentToolStatus::Error,
                adi_agents::ToolStatus::Unanswered => AgentToolStatus::Unanswered,
            },
            output,
        },
        adi_agents::Step::Event {
            name,
            event_type,
            metadata,
        } => AgentStep::Event {
            name,
            event_type,
            metadata,
        },
        adi_agents::Step::Unknown => AgentStep::Unknown,
    }
}

/// Map store [`adi_agents::TurnMetrics`] onto their wire [`AgentTurnMetrics`].
fn agent_metrics(m: adi_agents::TurnMetrics) -> AgentTurnMetrics {
    AgentTurnMetrics {
        input_tokens: m.input_tokens,
        output_tokens: m.output_tokens,
        cost_micro_usd: m.cost_micro_usd,
        duration_ms: m.duration_ms,
        num_turns: m.num_turns,
        permission_denials: m.permission_denials,
        is_error: m.is_error,
    }
}

/// `POST /api/agents/save` — create or update an agent definition (an upsert keyed by `name`),
/// then report the fresh list. Only `name` is required: a field the request leaves out keeps what
/// the agent already has. Passing `rename_from` renames an existing agent to `name` before applying
/// the edit, instead of leaving the old manifest behind.
///
/// A member peer (ADI-MONO-171 G3) may only edit an agent it created — see
/// [`member_agent_refusal`]. `sender` is `None` for a local caller and every admin peer's request
/// is unrestricted, exactly as this endpoint has always behaved.
#[must_use]
pub fn save_agent(store: &Agents, body: &[u8], sender: Option<FleetSender<'_>>) -> Response {
    let req = require!(body, SaveAgent);
    if req
        .arguments
        .as_ref()
        .is_some_and(|arguments| arguments.values().any(contains_json_null))
    {
        return error(
            400,
            "agent arguments cannot contain null (the manifest store is TOML)",
        );
    }
    // Read before anything is moved or written: a language nobody has heard of is a mistake in the
    // request, and must not leave a rename behind it. `None` is "not mentioned"; `Some(None)` is
    // "off".
    let code_only = match req.code_only.as_deref().map(str::trim) {
        None => None,
        Some("") => Some(None),
        Some(language) => match language.parse::<CodeOnly>() {
            Ok(language) => Some(Some(language)),
            Err(e) => return error(400, &e),
        },
    };
    let adi_reports = match req.adi_reports.as_deref().map(str::trim) {
        None => None,
        Some(raw) => match raw.parse::<AdiReportsPolicy>() {
            Ok(policy) => Some(policy),
            Err(e) => return error(400, &e),
        },
    };
    let avatar = match req.avatar.as_deref().map(str::trim) {
        None => None,
        Some("") => Some(None),
        Some(raw) => match adi_agents::avatar::validate_avatar_value(raw) {
            Ok(valid) => Some(Some(valid)),
            Err(e) => return error(400, &e.to_string()),
        },
    };
    let name = req.name.trim().to_string();
    // The ownership check is against whichever name this save is editing *before* any rename —
    // `from` when this save also renames the agent, else `name` itself — and it runs before the
    // rename, not after: otherwise a member could rename somebody else's agent on the way to
    // being refused the rest of the edit.
    let rename_from = clean(req.rename_from).filter(|from| *from != name);
    let existing_name = rename_from.clone().unwrap_or_else(|| name.clone());
    let existing = match store.get(&existing_name) {
        Ok(existing) => existing.map(|a| a.manifest),
        // Not "no such agent": what the request leaves out would then be written as its default,
        // over a definition that may have nothing wrong with it. One backend file that does not
        // parse fails this read for every agent that has a chain.
        Err(e) => return Response::from(&e),
    };
    if let Some(refusal) = member_agent_refusal(store, &existing_name, existing.as_ref(), sender) {
        return refusal;
    }
    // Move the manifest first, so the save below is an ordinary edit of an existing file — that is
    // what preserves `created_at`. A failed rename must abort the save, or the edit would land on
    // a fresh agent and strand the original.
    if let Some(from) = rename_from {
        if let Err(e) = store.rename(&from, &name) {
            return Response::from(&e);
        }
    }
    // `path` and `env` are edited by the full agent form alone. Read the stored agent (post-rename,
    // so an edit that renames still finds it) and carry them over when this request left them out —
    // otherwise saving from a form that never offered them would quietly wipe an agent's toolchain.
    let stored = match store.get(&name) {
        Ok(stored) => stored.map(|a| a.manifest),
        Err(e) => return Response::from(&e),
    };
    let manifest = AgentManifest {
        // Omit-to-keep like the fields below, and not the form's to state at all: a save is an
        // edit, not a migration, so an agent keeps the shape it was written in until
        // `agents migrate` moves it. Only a brand new definition is stamped with this build's.
        version: stored
            .as_ref()
            .map_or(adi_agents::MANIFEST_VERSION, |m| m.version),
        // Only ever reaches the file for an agent with no chain: one that has a chain takes its
        // runtime from the backend it starts on, and the store drops whatever is here rather than
        // writing a second answer to the same question. Omit-to-keep like the fields below, so a
        // form that no longer shows a runtime picker cannot take a chainless agent's runtime away.
        backend: match req.backend {
            Some(backend) => Some(Backend::from(backend.trim())),
            None => stored.as_ref().and_then(|m| m.backend.clone()),
        },
        // The system prompt is in here, which makes this the costliest field to lose to silence.
        // Stated, the map is taken whole and not merged: the agent editor removes a key by leaving
        // it out.
        arguments: match req.arguments {
            Some(arguments) => clean_arguments(arguments),
            None => stored
                .as_ref()
                .map(|m| m.arguments.clone())
                .unwrap_or_default(),
        },
        // Tags, star, and project are omit-to-keep for the reason `bin_tools` and `path` are: the
        // meta setup and the project panel don't offer them, and a save from a form that never
        // showed a field must not be how that field gets taken away.
        tags: match req.tags {
            Some(tags) => tags
                .into_iter()
                .map(|t| t.trim().to_string())
                .filter(|t| !t.is_empty())
                .collect(),
            None => stored.as_ref().map(|m| m.tags.clone()).unwrap_or_default(),
        },
        starred: req
            .starred
            .unwrap_or_else(|| stored.as_ref().is_some_and(|m| m.starred)),
        // A blank string still means global — what changed is that *saying nothing* no longer
        // does. The project decides which database, secrets, and knowledge an agent's runs reach,
        // so a save that dropped it did not lose a label, it moved the agent somewhere else.
        project: match req.project {
            Some(project) => clean(Some(project)),
            None => stored.as_ref().and_then(|m| m.project.clone()),
        },
        avatar: match avatar {
            Some(value) => value,
            None => stored.as_ref().and_then(|m| m.avatar.clone()),
        },
        // The adi tools enabled for this agent (its per-tool checkboxes) — each becomes a shim in
        // the agent's own `.bin` at launch. Trimmed and de-blanked; order + dedup left to the store.
        // Omitted means unchanged, for the reason `path` and `env` below are: a save from a form
        // that never offered the checkboxes would otherwise take every tool away.
        bin_tools: match req.bin_tools {
            Some(ids) => ids
                .into_iter()
                .map(|t| t.trim().to_string())
                .filter(|t| !t.is_empty())
                .collect(),
            None => stored
                .as_ref()
                .map(|m| m.bin_tools.clone())
                .unwrap_or_default(),
        },
        // The MCP servers given to this agent's runs. Omit-to-keep, for the same reason
        // `bin_tools` is: a save from a form with no such field must not detach them all.
        mcp: match req.mcp {
            Some(ids) => ids
                .into_iter()
                .map(|t| t.trim().to_string())
                .filter(|t| !t.is_empty())
                .collect(),
            None => stored.as_ref().map(|m| m.mcp.clone()).unwrap_or_default(),
        },
        // The commands each run pre-executes before its first message. Omit-to-keep, as above —
        // and blank lines are dropped here so an empty line left in a textarea cannot become a
        // command that runs the shell's idea of nothing on every launch.
        prelude: match req.prelude {
            Some(commands) => commands
                .into_iter()
                .map(|command| command.trim().to_string())
                .filter(|command| !command.is_empty())
                .collect(),
            None => stored
                .as_ref()
                .map(|m| m.prelude.clone())
                .unwrap_or_default(),
        },
        // The knowledge bases this agent works with, and whether it keeps one of its own. Both
        // are omit-to-keep for the same reason `bin_tools` is: only the full agent editor offers
        // them, and a save from the meta setup or the project panel must not silently cut an
        // agent off from what it knows.
        knowledge: match req.knowledge {
            Some(bases) => bases
                .into_iter()
                .map(|b| b.trim().to_string())
                .filter(|b| !b.is_empty())
                .collect(),
            None => stored
                .as_ref()
                .map(|m| m.knowledge.clone())
                .unwrap_or_default(),
        },
        memory: req
            .memory
            .unwrap_or_else(|| stored.as_ref().is_some_and(|m| m.memory)),
        // Whether this agent opts into the dispatch tick. Omit-to-keep, same reason as `memory`:
        // only the full agent editor offers the checkbox.
        dispatch: req
            .dispatch
            .unwrap_or_else(|| stored.as_ref().is_some_and(|m| m.dispatch)),
        // Which agents this one's runs may launch. Omit-to-keep, as above; send an empty list to
        // clear. The store (`Agents::save`) has the last word regardless: a save made from inside
        // a run drops this outright, whatever this request sends.
        can_spawn: match req.can_spawn {
            Some(rules) => rules
                .into_iter()
                .map(|r| r.trim().to_string())
                .filter(|r| !r.is_empty())
                .collect(),
            None => stored
                .as_ref()
                .map(|m| m.can_spawn.clone())
                .unwrap_or_default(),
        },
        // The agent's ordered backend list — its whole model configuration. Omit-to-keep, for the
        // strongest version of the reason `secrets` is: an agent whose list was silently cleared
        // has no model at all, and would fail at its next run rather than here.
        backends: match req.backends {
            Some(rows) => rows.into_iter().map(backend_row).collect(),
            None => stored
                .as_ref()
                .map(|m| m.backends.clone())
                .unwrap_or_default(),
        },
        // The secrets attached to this agent (its per-secret checkboxes). Only these are decrypted
        // and injected into the agent's runs. A blank scope is normalized to `None` (global).
        // Omit-to-keep, as above: an agent stripped of its credentials by a save that never
        // mentioned them fails at its next run, somewhere else entirely.
        secrets: match req.secrets {
            Some(secrets) => secrets.into_iter().filter_map(secret_attachment).collect(),
            None => stored
                .as_ref()
                .map(|m| m.secrets.clone())
                .unwrap_or_default(),
        },
        // Extra `PATH` dirs and env vars: what the request states, else what the agent already had.
        // Blank entries are dropped here so an empty line left in a textarea can't put an empty dir
        // on the run's `PATH` or an unnamed variable in its environment.
        path: match req.path {
            Some(dirs) => dirs
                .into_iter()
                .map(|dir| dir.trim().to_string())
                .filter(|dir| !dir.is_empty())
                .collect(),
            None => stored.as_ref().map(|m| m.path.clone()).unwrap_or_default(),
        },
        env: match req.env {
            Some(vars) => vars
                .into_iter()
                .map(|(key, value)| (key.trim().to_string(), value))
                .filter(|(key, _)| !key.is_empty())
                .collect(),
            None => stored.as_ref().map(|m| m.env.clone()).unwrap_or_default(),
        },
        // Omitted means unchanged, for the same reason `path` and `env` are: only the full agent
        // editor offers this checkbox, and a save from the meta setup or the project panel must not
        // quietly re-enable an agent's ability to stop and wait for somebody.
        unattended: req
            .unattended
            .unwrap_or_else(|| stored.as_ref().is_some_and(|m| m.unattended)),
        // The code tools, omit-to-keep like `unattended` above: a capability the agent editor
        // granted is not something a save from the project panel gets to take back by silence.
        pycode: req
            .pycode
            .unwrap_or_else(|| stored.as_ref().is_some_and(|m| m.pycode)),
        tscode: req
            .tscode
            .unwrap_or_else(|| stored.as_ref().is_some_and(|m| m.tscode)),
        // And the mode that makes one of them the only tool — omit-to-keep for the same reason,
        // and more so: silence here must never hand an agent back every tool it was denied.
        code_only: code_only.unwrap_or_else(|| stored.as_ref().and_then(|m| m.code_only)),
        adi_reports: adi_reports
            .unwrap_or_else(|| stored.as_ref().map(|m| m.adi_reports).unwrap_or_default()),
        // Only takes effect if this save turns out to create the definition — the store ignores it
        // on an edit (`Agents::save`) — so it costs nothing to compute even when `stored` says this
        // is a resave. Absent is a person: this endpoint's caller is the control panel, and somebody
        // is looking at it. Everything else that creates a definition has its own path (the CLI,
        // which reads its caller from the environment).
        created_by: match req.created_by.as_deref().map(str::trim) {
            Some(by) if !by.is_empty() => attribute_human(store.config(), by, sender),
            // Absent is a person: named with whoever is asking (`attribute_human`, the same
            // identity a human run launch gets), so ADI-MONO-171 G3's "edit only agents they
            // created" has a `human:<user>@<machine>` to compare a mesh member's own agents
            // against.
            _ => attribute_human(store.config(), adi_agents::launcher::HUMAN, sender),
        },
        // The store owns the timestamps.
        created_at: 0,
        updated_at: 0,
    };
    match store.save(&name, manifest) {
        Ok(_) => agents(store),
        Err(e) => Response::from(&e),
    }
}

/// `POST /api/agents/delete` — delete an agent definition, then report the fresh list.
///
/// Member-restricted exactly as [`save_agent`] is.
#[must_use]
pub fn delete_agent(store: &Agents, body: &[u8], sender: Option<FleetSender<'_>>) -> Response {
    let req = require!(body, AgentRef);
    let name = req.name.trim();
    let existing = match store.get(name) {
        Ok(existing) => existing.map(|a| a.manifest),
        // The definition is what says who created the agent, so a caller held to their own cannot
        // go on without it. One who may delete any agent can, and has to: deleting does not read
        // the file, and is the way to get rid of one that no longer parses.
        Err(e) => {
            let acl = super::acl::resolve_caller_acl(store.config(), sender);
            if !acl.can(adi_acl::perm::AGENTS_MANAGE_ANY, Some(name)) {
                return Response::from(&e);
            }
            None
        }
    };
    if let Some(refusal) = member_agent_refusal(store, name, existing.as_ref(), sender) {
        return refusal;
    }
    match store.delete(name) {
        Ok(_) => agents(store),
        Err(e) => Response::from(&e),
    }
}

/// `POST /api/agents/peek` — a read-only snapshot of a running agent's pty screen, for the live
/// view. A registered agent without a live session answers `running: false` (200, not an error);
/// only an unknown name is a 404.
#[must_use]
pub fn peek_agent(store: &Agents, body: &[u8]) -> Response {
    let req = require!(body, AgentRef);
    match get_agent(store, req.name.trim()) {
        Ok(agent) => peek_response(store, &agent),
        Err(e) => Response::from(&e),
    }
}

/// `POST /api/agents/send-keys` — type into a running agent's pty session (the interactive
/// half of the live view): `text` is sent literally, then `key` is pressed. Replies with a
/// fresh screen snapshot after a short settle delay, so the sender sees the effect immediately.
#[must_use]
pub fn send_agent_keys(store: &Agents, body: &[u8]) -> Response {
    let req = require!(body, AgentKeys);
    let agent = match get_agent(store, req.name.trim()) {
        Ok(agent) => agent,
        Err(e) => return Response::from(&e),
    };
    if let Err(e) = adi_agents::send_keys(&agent.name, &req.text, &req.key) {
        return Response::from(&e);
    }
    // Give the TUI a beat to redraw, so the response snapshot already shows the keystrokes.
    std::thread::sleep(std::time::Duration::from_millis(120));
    peek_response(store, &agent)
}

/// `POST /api/agents/stop` — stop a live pty session or detached process, then report the fresh
/// list. Idempotent for an already-stopped agent; only an unknown definition is a 404.
#[must_use]
pub fn stop_agent(store: &Agents, body: &[u8]) -> Response {
    let req = require!(body, AgentRef);
    let agent = match get_agent(store, req.name.trim()) {
        Ok(agent) => agent,
        Err(e) => return Response::from(&e),
    };
    match store.stop(&agent.name) {
        Ok(_) => agents(store),
        Err(e) => Response::from(&e),
    }
}

/// The shape of every run-level mutation: resolve the agent, do the one thing the endpoint names
/// to one of its runs, then answer with the fresh run history.
///
/// `op` is handed the agent's *canonical* name rather than the one the request spelled, and the run
/// id stays with the caller — the four endpoints carry it on four different body types.
fn run_mutation<R>(
    store: &Agents,
    name: &str,
    op: impl FnOnce(&str) -> Result<R, AgentStoreError>,
) -> Response {
    let agent = match get_agent(store, name) {
        Ok(agent) => agent,
        Err(e) => return Response::from(&e),
    };
    if let Err(e) = op(&agent.name) {
        return Response::from(&e);
    }
    ok_json(&runs_response(store, &agent))
}

/// [`run_mutation`], refused for a member peer acting on a session it did not launch
/// (ADI-MONO-171 G3) — the gate [`stop_run`], [`delete_run`] and [`hide_run`] share. `star_run`
/// and `rename_run` are *not* behind this gate: the task names only stop/delete/hide, and a star
/// or a title is cosmetic enough that the sandbox's "everyone can still read and run everything"
/// rule covers it.
fn restricted_run_mutation<R>(
    store: &Agents,
    name: &str,
    run_id: &str,
    sender: Option<FleetSender<'_>>,
    op: impl FnOnce(&str) -> Result<R, AgentStoreError>,
) -> Response {
    let agent = match get_agent(store, name) {
        Ok(agent) => agent,
        Err(e) => return Response::from(&e),
    };
    if let Some(refusal) = member_run_refusal(store, &agent, run_id, sender) {
        return refusal;
    }
    if let Err(e) = op(&agent.name) {
        return Response::from(&e);
    }
    ok_json(&runs_response(store, &agent))
}

/// 403 when `sender` may only manage its own runs (`agents:sessions:manage_own`) and acts on a
/// run somebody else launched, or holds neither `manage_own` nor `manage_any`.
fn member_run_refusal(
    store: &Agents,
    agent: &StoredAgent,
    run_id: &str,
    sender: Option<FleetSender<'_>>,
) -> Option<Response> {
    let acl = super::acl::resolve_caller_acl(store.config(), sender);
    if acl.can(adi_acl::perm::AGENTS_SESSIONS_MANAGE_ANY, Some(&agent.name)) {
        return None;
    }
    if !acl.can(adi_acl::perm::AGENTS_SESSIONS_MANAGE_OWN, Some(&agent.name)) {
        return Some(error(
            403,
            "access denied: missing permission to manage agent sessions",
        ));
    }
    let refusal = || Some(error(403, "members may only act on sessions they launched"));
    let Some(self_user) = asking_user(sender) else {
        return refusal();
    };
    match store.runs(agent).into_iter().find(|r| r.run_id == run_id) {
        Some(found) if adi_agents::launcher::human_user(&found.launched_by) == Some(self_user) => {
            None
        }
        Some(_) => refusal(),
        None => None,
    }
}

/// 403 when `sender` may only edit agents it created (`agents:manage_own`) and edits or deletes
/// somebody else's agent, or holds neither `manage_own` nor `manage_any`.
fn member_agent_refusal(
    store: &Agents,
    agent_name: &str,
    existing: Option<&StoredAgentManifest>,
    sender: Option<FleetSender<'_>>,
) -> Option<Response> {
    let acl = super::acl::resolve_caller_acl(store.config(), sender);
    let resource = (!agent_name.is_empty()).then_some(agent_name);
    if acl.can(adi_acl::perm::AGENTS_MANAGE_ANY, resource) {
        return None;
    }
    if !acl.can(adi_acl::perm::AGENTS_MANAGE_OWN, resource) {
        return Some(error(
            403,
            "access denied: missing permission to create or edit agents",
        ));
    }
    let existing = existing?;
    let refusal = || Some(error(403, "members may only edit agents they created"));
    let Some(self_user) = asking_user(sender) else {
        return refusal();
    };
    if adi_agents::launcher::human_user(&existing.created_by) == Some(self_user) {
        None
    } else {
        refusal()
    }
}

/// Look an agent up, folding "not registered" into [`AgentStoreError::NotFound`] (→ 404).
fn get_agent(store: &Agents, name: &str) -> Result<StoredAgent, AgentStoreError> {
    store
        .get(name)?
        .ok_or_else(|| AgentStoreError::NotFound(name.to_string()))
}

/// The [`AgentPeek`] answer for an agent: a pty screen capture for interactive backends, or the tail
/// of the detached run's log for the headless backends (which persists after the run ends). A
/// registered agent with nothing to show answers `running: false` with empty output, not an error.
fn peek_response(store: &Agents, agent: &StoredAgent) -> Response {
    let peek = store.peek(agent);
    ok_json(&AgentPeek {
        name: agent.name.clone(),
        running: peek.running,
        state: Some(wire_run_state(peek.state)),
        output: peek.output,
        attach: peek.attach,
        interactive: peek.interactive,
        run_id: String::new(),
        // …and no question either, for the same reason: being blocked on somebody is a property of
        // one conversation, and this snapshot is not of one. Awaits are the same — a wake is
        // registered against a conversation, and there is none here to have registered any.
        pending_question: None,
        awaits: Vec::new(),
        // A name-based peek isn't scoped to a run, so it carries no transcript, and no directory
        // either: a working directory is pinned to a conversation. The progress feed is driven by
        // the run-scoped `peek_run` / `reply_run` above.
        answerable: false,
        cwd: String::new(),
        caps: agent_caps(agent),
        turns: Vec::new(),
        total_turns: 0,
        stats: None,
    })
}

/// Where one conversation runs, as a string for the wire — empty for a run the store has no
/// directory for, which is what a session recorded before it kept one looks like.
fn run_dir(store: &Agents, agent: &StoredAgent, run_id: &str) -> String {
    store
        .run_cwd(agent, run_id)
        .map(|p| p.display().to_string())
        .unwrap_or_default()
}

/// Flatten a stored agent into its wire [`AgentDto`], computing adapter and live run state.
fn agent_dto(
    agent: StoredAgent,
    sessions: &std::collections::BTreeSet<String>,
    caps: &RunCaps,
    snapshot: &adi_agents::AgentsStatusSnapshot,
    all: &[StoredAgent],
) -> AgentDto {
    let executor = agent.manifest.executor().to_string();
    let runnable = adi_agents::is_runnable(&agent.manifest);
    let running = if executor == "pty" {
        sessions.contains(&adi_agents::session_name(&agent.name))
    } else {
        snapshot.running_agents.contains(&agent.name)
    };
    // The richer lifecycle behind `running` (ADI-MONO-101). A pty session has no awaits, queue or
    // questions of its own — those are served only to a headless engine — so its state is exactly
    // what `running` says.
    let state = if running {
        RunState::Running
    } else if executor != "pty" && snapshot.pending_wake_agents.contains(&agent.name) {
        RunState::Waiting
    } else {
        RunState::Finished
    };
    // Whether *this* agent is the one that would be refused: the global cap binds everybody, a
    // project cap only that project's agents.
    let at_run_limit = caps.blocks(agent.manifest.project.as_deref());
    // Each rule's own match count, against the same `all` every row already reads for
    // `spawn_refusals` — one more pass over a list already in hand, not a second directory read.
    let can_spawn = agent
        .manifest
        .can_spawn
        .iter()
        .map(|rule| CanSpawnRuleDto {
            rule: rule.clone(),
            matches: count(
                all.iter()
                    .filter(|candidate| {
                        adi_agents::spawn::allows(
                            std::slice::from_ref(rule),
                            &candidate.name,
                            candidate.manifest.project.as_deref(),
                        )
                    })
                    .count(),
            ),
        })
        .collect();
    let spawned_by = adi_agents::spawn::spawned_by_via(all, &agent)
        .into_iter()
        .map(|e| SpawnedByDto {
            caller: e.caller,
            via: e.via,
            exact: e.exact,
        })
        .collect();
    let backend_caps = agent_caps(&agent);
    let m = agent.manifest;
    let avatar_url = m.avatar.as_deref().and_then(adi_agents::avatar::avatar_url);
    AgentDto {
        name: agent.name,
        backend: m.runtime().to_string(),
        arguments: m.arguments,
        executor,
        tags: m.tags,
        starred: m.starred,
        project: m.project,
        avatar: m.avatar,
        avatar_url,
        bin_tools: m.bin_tools,
        mcp: m.mcp,
        prelude: m.prelude,
        knowledge: m.knowledge,
        memory: m.memory,
        dispatch: m.dispatch,
        can_spawn,
        spawned_by,
        backends: m
            .backends
            .into_iter()
            .map(|row| AgentBackendRowDto {
                backend: row.backend,
                overrides: row.overrides,
            })
            .collect(),
        secrets: m
            .secrets
            .into_iter()
            .map(|s| SecretRef {
                project: s.project,
                name: s.name,
            })
            .collect(),
        path: m.path,
        env: m.env,
        unattended: m.unattended,
        pycode: m.pycode,
        tscode: m.tscode,
        code_only: m.code_only.map(|language| language.as_str().to_string()),
        adi_reports: m.adi_reports.as_str().to_string(),
        created_by: m.created_by,
        created_at: m.created_at,
        updated_at: m.updated_at,
        runnable,
        running,
        state: Some(state),
        at_run_limit,
        caps: backend_caps,
    }
}

/// Normalize a wire backend row into its store form, trimming the id it names.
///
/// The overrides pass through as they stand: what may and may not be overridden is the store's
/// call, not the wire's, and `Agents::save` refuses a row that respells the login.
fn backend_row(row: AgentBackendRowDto) -> adi_agents::llm::AgentBackendEntry {
    adi_agents::llm::AgentBackendEntry {
        backend: row.backend.trim().to_string(),
        overrides: row.overrides,
    }
}

/// Normalize a wire [`SecretRef`] into a store [`SecretAttachment`], trimming the name and folding
/// a blank scope to `None` (global). Dropped (→ `None`) when the name is blank after trimming.
fn secret_attachment(reference: SecretRef) -> Option<SecretAttachment> {
    let name = reference.name.trim().to_string();
    if name.is_empty() {
        return None;
    }
    let project = reference
        .project
        .map(|p| p.trim().to_string())
        .filter(|p| !p.is_empty());
    Some(SecretAttachment { project, name })
}

/// The agentic-loop backend that picks its model provider at definition time (the `provider`
/// argument); every other backend has its engine baked into the `executor:what` id.
const ADI_HARNESS: &str = "harness:adi";

/// The backends whose engine is the Claude CLI/SDK, whatever the executor.
const CLAUDE_BACKENDS: &[&str] = &["pty:claude", "process:claude", "harness:claude-sdk"];

/// The backends whose engine is the Codex CLI.
const CODEX_BACKENDS: &[&str] = &["pty:codex", "process:codex"];

/// The backends whose engine is the Google Antigravity CLI (`agy`).
const ANTIGRAVITY_BACKENDS: &[&str] = &["pty:antigravity", "process:antigravity"];

/// Backends that share the `effort` (`low|medium|high|xhigh|max`) reasoning-depth dial.
const EFFORT_BACKENDS: &[&str] = &[
    "pty:claude",
    "process:claude",
    "harness:claude-sdk",
    "pty:antigravity",
    "process:antigravity",
];

/// The built-in Claude Code tools offered as one-tap toggles on the tool picker. Since the engine's
/// surface is deny-by-default (see `adi_agents`'s `backends::mcp`), this list is a *grant*: an agent
/// gets exactly the tools ticked here, and nothing else the CLI happens to ship.
///
/// These are the bare tool names, verified against `claude --tools <names>` — the CLI accepts each
/// one and advertises exactly those. A scoped specifier (e.g. `Edit(src/**)`) is still typed by hand
/// into the same field. Kept in the order they read best in the picker, not alphabetically.
///
/// `Bash` is deliberately absent, and so are its `BashOutput` / `KillShell` companions: a run's
/// shell is always ADI's own MCP `Bash`, so ticking the engine's would be a toggle that does
/// nothing. The rest of the CLI's surface (cron, claude.ai, worktrees, its own task tracker) is off
/// unless typed in by hand — nothing here needs it, and each is a power an agent never asked for.
const CLAUDE_TOOLS: &[&str] = &[
    "Read",
    "Edit",
    "Write",
    "Glob",
    "Grep",
    "NotebookEdit",
    "WebFetch",
    "WebSearch",
    "Task",
    "Skill",
    "ToolSearch",
    "Workflow",
];

/// Suggested models per backend, offered as one-tap chips on the Model picker. These mirror each
/// backend's `model_placeholder` — the canonical aliases/ids for that engine — while the field
/// stays free text for anything else (a full id, a provider-specific or local model).
const CLAUDE_CLI_MODELS: &[&str] = &["opus", "mythos", "haiku", "sonnet"];
const CLAUDE_SDK_MODELS: &[&str] = &["opus", "mythos", "haiku", "sonnet"];
const CODEX_MODELS: &[&str] = &["gpt-5-codex"];
const ANTIGRAVITY_MODELS: &[&str] = &[
    "gemini-4-neon-high",
    "gemini-4-argon-high",
    "gemini-3.8-flash-high",
    "claude-opus-5-5-medium",
    "claude-sonnet-5-5-medium",
];
const ADI_MODELS: &[&str] = &[
    "kimi-k3",
    "kimi-k2.6",
    "glm-5.2",
    "glm-4.7",
    "gemini-2.5-pro",
];

/// Static backend/form metadata for the Agents page. This lives server-side so the API defines
/// both the selectable backends and the field shape the client renders. Backends are
/// `executor:what` pairs — the executor (`pty` / `process` / `harness`) is the run
/// mechanism, the suffix is what it runs.
#[allow(clippy::too_many_lines)]
fn agent_form_spec() -> AgentFormSpec {
    let mut fields = Vec::new();

    let mut name = agent_field("name", "Name", AgentFormFieldKind::Text);
    name.placeholder = "athz-solver".into();
    name.hint = "a task tagged this name auto-starts it".into();
    name.mono = true;
    name.required = true;
    fields.push(name);

    // Required no longer: an agent that lists LLM backends takes its runtime from the one it
    // starts on, and the client renders this read-only for that case. Only a chainless agent —
    // one driving a CLI — still has to say what it runs on.
    let mut backend = agent_field("backend", "Runtime", AgentFormFieldKind::Select);
    backend.hint =
        "how a turn is actually run. An agent with LLM backends takes this from the one \
                    it starts on; set it here only for an agent with no backends."
            .into();
    fields.push(backend);

    // The project the agent is filed under (or global). The options are the registered
    // projects, which only the client knows live — it special-cases this field by name and
    // fills the select from its projects state, like the Triggers form does.
    let mut project = agent_field("project", "Project", AgentFormFieldKind::Select);
    project.hint = "shows on that project's page".into();
    fields.push(project);

    // The adi harness runs its own agentic loop and needs to know which provider API to call;
    // provider-specific knobs below are scoped to this choice via `providers`.
    let mut provider = field_ids(
        "provider",
        "Provider",
        AgentFormFieldKind::Select,
        &[ADI_HARNESS],
    );
    provider.options = opts(&[
        ("", "— pick a provider —"),
        ("anthropic", "Anthropic"),
        ("openai", "OpenAI"),
        ("gemini", "Gemini"),
        ("openrouter", "OpenRouter"),
        ("monshoot", "Moonshoot"),
        ("zai", "Z.ai"),
        ("ollama", "Ollama"),
        ("llama-cpp", "llama.cpp"),
        ("uzu", "Mirai Labs"),
        ("openai-compatible", "OpenAI compatible"),
    ]);
    provider.hint = "model provider the adi loop calls".into();
    fields.push(provider);

    let mut model = agent_field("model", "Model", AgentFormFieldKind::ModelPicker);
    model.placeholder = "model alias".into();
    model.hint = "tap a suggestion for the chosen backend, or type any model".into();
    model.mono = true;
    model.wide = true;
    fields.push(overridable(model));

    // ---- claude engines (any executor) ----
    let mut permission = field_ids(
        "permission_mode",
        "Permission mode",
        AgentFormFieldKind::Select,
        CLAUDE_BACKENDS,
    );
    permission.options = opts(&[
        ("", "— default —"),
        ("acceptEdits", "acceptEdits"),
        ("auto", "auto"),
        ("bypassPermissions", "bypassPermissions"),
        ("manual", "manual"),
        ("dontAsk", "dontAsk"),
        ("plan", "plan"),
    ]);
    fields.push(overridable(permission));

    fields.push(for_providers(
        overridable(sel_field(
            "effort",
            "Effort",
            EFFORT_BACKENDS,
            opts(&[
                ("", "— default —"),
                ("low", "low"),
                ("medium", "medium"),
                ("high", "high"),
                ("xhigh", "xhigh"),
                ("max", "max"),
            ]),
            "thinking / reasoning depth",
        )),
        &["anthropic"],
    ));

    fields.push(sel_field(
        "output_format",
        "Output format",
        &["process:claude"],
        opts(&[
            ("", "text (default)"),
            ("json", "json"),
            ("stream-json", "stream-json"),
        ]),
        "how the run result is emitted",
    ));

    fields.push(tools_field(
        "allowed_tools",
        "Allowed tools",
        "Read Edit Write Glob Grep",
        "the engine's built-in tools this agent gets — everything else is off. Empty means ADI's own tools only. Scoped rules like Edit(src/**) work too",
    ));

    fields.push(num_field(
        "max_budget_usd",
        "Max budget (USD)",
        &["process:claude"],
        "e.g. 5",
        "hard spend cap (print mode)",
    ));

    fields.push(txt_field(
        "fallback_model",
        "Fallback model",
        &["process:claude", "harness:claude-sdk"],
        "sonnet",
        "used when the primary model is overloaded",
    ));

    let mut append = field_ids(
        "append_system_prompt",
        "Append system prompt",
        AgentFormFieldKind::Textarea,
        CLAUDE_BACKENDS,
    );
    append.placeholder = "Appended after the default system prompt…".into();
    append.wide = true;
    fields.push(overridable(append));

    // ---- codex engines (any executor) ----
    fields.push(overridable(sel_field(
        "sandbox",
        "Sandbox",
        CODEX_BACKENDS,
        opts(&[
            ("", "— default —"),
            ("read-only", "read-only"),
            ("workspace-write", "workspace-write"),
            ("danger-full-access", "danger-full-access"),
        ]),
        "filesystem / exec sandbox policy",
    )));

    fields.push(overridable(sel_field(
        "approval",
        "Approval",
        CODEX_BACKENDS,
        opts(&[
            ("", "— default —"),
            ("untrusted", "untrusted"),
            ("on-request", "on-request"),
            ("never", "never"),
        ]),
        "when to ask before running a command",
    )));

    fields.push(for_providers(
        overridable(sel_field(
            "reasoning_effort",
            "Reasoning effort",
            CODEX_BACKENDS,
            opts(&[
                ("", "— default —"),
                ("low", "low"),
                ("medium", "medium"),
                ("high", "high"),
            ]),
            "reasoning depth",
        )),
        &["openai"],
    ));

    // Codex takes it as its own `-C` flag; the harness instead starts the run's process there.
    // Either way it is the same question — which directory is this agent's home — so it is one
    // field. Unset falls through to the agent's project directory, then to the store root.
    fields.push(txt_field(
        "working_dir",
        "Working dir",
        &[
            "pty:codex",
            "process:codex",
            "pty:antigravity",
            "process:antigravity",
            "harness:claude-sdk",
        ],
        "/path/to/repo",
        "where the agent starts (default: its project's directory, else the store root)",
    ));

    // How one machine runs the same engine against two accounts: a settings file carries its own
    // `env`, so this agent's turns can go to a different API than the CLI's own login uses.
    //
    // Wide: the value is a path (or, inline, a whole JSON object), and both run past the end of a
    // half-width box long before the part that distinguishes two of them.
    let mut settings = txt_field(
        "settings",
        "Settings file",
        &[
            "harness:claude-sdk",
            "pty:antigravity",
            "process:antigravity",
        ],
        "~/.claude/settings.glm.json",
        "engine settings JSON (path or inline) — its `env` block chooses the account and models",
    );
    settings.wide = true;
    fields.push(settings);

    fields.push(chk_field(
        "skip_git_repo_check",
        "Skip git-repo check",
        &["process:codex"],
    ));
    fields.push(chk_field("web_search", "Web search", CODEX_BACKENDS));
    // No `json_events` field: `codex exec --json` is unconditional now, because it is the only
    // shape ADI can read a Codex run's log in. Offering it as a choice offered "show me the raw
    // CLI log as the answer", which is the bug it used to cause.

    // ---- antigravity engines (any executor) ----
    fields.push(overridable(sel_field(
        "mode",
        "Mode",
        ANTIGRAVITY_BACKENDS,
        opts(&[
            ("", "— default —"),
            ("accept-edits", "accept-edits"),
            ("auto", "auto"),
            ("plan", "plan"),
        ]),
        "approval / autonomy mode (auto is recommended for headless runs)",
    )));

    let mut skip_perms = chk_field(
        "dangerously_skip_permissions",
        "Skip permission prompts",
        ANTIGRAVITY_BACKENDS,
    );
    skip_perms.hint =
        "allow tool calls without confirmation (--dangerously-skip-permissions)".into();
    fields.push(overridable(skip_perms));

    let mut term_sandbox = chk_field("terminal_sandbox", "Terminal sandbox", ANTIGRAVITY_BACKENDS);
    term_sandbox.hint =
        "run shell commands inside the Antigravity terminal sandbox (--sandbox)".into();
    fields.push(term_sandbox);

    fields.push(txt_field(
        "agent",
        "Agent profile",
        ANTIGRAVITY_BACKENDS,
        "profile name",
        "named Antigravity agent profile (--agent)",
    ));

    fields.push(txt_field(
        "print_timeout",
        "Print timeout",
        &["process:antigravity"],
        "e.g. 5m0s",
        "optional duration limit for headless runs (--print-timeout)",
    ));

    let mut disable_slash = chk_field(
        "disable_slash_commands",
        "Disable slash commands",
        &["process:antigravity"],
    );
    disable_slash.hint =
        "disable slash command and skill expansion in print mode (--disable-slash-commands)".into();
    fields.push(disable_slash);

    // ---- pty/process shared (a vendor CLI runs either way) ----
    let mut add_dir = field_executors(
        "add_dir",
        "Add dir",
        AgentFormFieldKind::Text,
        &["pty", "process"],
    );
    add_dir.placeholder = "/extra/writable/dir".into();
    add_dir.hint = "additional writable directory".into();
    add_dir.mono = true;
    add_dir.wide = true;
    fields.push(add_dir);

    // ---- harness:adi provider knobs (scoped to the `provider` argument) ----
    fields.push(for_providers(
        sel_field(
            "thinking",
            "Thinking",
            &[],
            opts(&[
                ("", "— default —"),
                ("adaptive", "adaptive"),
                ("disabled", "disabled"),
            ]),
            "extended-thinking mode",
        ),
        &["anthropic", "zai"],
    ));

    fields.push(for_providers(
        num_field(
            "frequency_penalty",
            "Frequency penalty",
            &[],
            "-2.0 – 2.0",
            "",
        ),
        &[
            "openai",
            "openrouter",
            "llama-cpp",
            "uzu",
            "openai-compatible",
        ],
    ));
    fields.push(for_providers(
        num_field(
            "presence_penalty",
            "Presence penalty",
            &[],
            "-2.0 – 2.0",
            "",
        ),
        &[
            "openai",
            "openrouter",
            "monshoot",
            "llama-cpp",
            "uzu",
            "openai-compatible",
        ],
    ));
    fields.push(for_providers(
        sel_field(
            "response_format",
            "Response format",
            &[],
            opts(&[
                ("", "— default —"),
                ("text", "text"),
                ("json_object", "json_object"),
                ("json_schema", "json_schema"),
            ]),
            "structured output",
        ),
        &[
            "openai",
            "openrouter",
            "monshoot",
            "zai",
            "llama-cpp",
            "uzu",
            "openai-compatible",
        ],
    ));

    fields.push(for_providers(
        num_field(
            "thinking_budget",
            "Thinking budget",
            &[],
            "tokens",
            "thinkingConfig budget",
        ),
        &["gemini"],
    ));

    fields.push(for_providers(
        num_field(
            "num_ctx",
            "Context size",
            &[],
            "e.g. 8192",
            "context window (num_ctx)",
        ),
        &["ollama"],
    ));
    fields.push(for_providers(
        num_field("repeat_penalty", "Repeat penalty", &[], "e.g. 1.1", ""),
        &["ollama"],
    ));
    fields.push(for_providers(
        num_field("min_p", "Min-p", &[], "0.0 – 1.0", ""),
        &["ollama"],
    ));
    fields.push(for_providers(
        txt_field(
            "keep_alive",
            "Keep alive",
            &[],
            "5m / -1",
            "how long to keep the model loaded",
        ),
        &["ollama"],
    ));
    fields.push(for_providers(
        chk_field("think", "Thinking", &[]),
        &["ollama"],
    ));
    fields.push(for_providers(
        sel_field(
            "format",
            "Response format",
            &[],
            opts(&[("", "— default —"), ("json", "json")]),
            "structured output",
        ),
        &["ollama"],
    ));

    // ---- harness:adi sampling (provider-scoped) ----
    // temperature is left OFF the providers where a non-default value 400s: Anthropic current
    // models, OpenAI o-series/gpt-5, and Monshoot kimi-k2.6 (verified). z.ai takes it but tells
    // thinking-model users not to touch it, so it is off there too. It stays only where it's
    // a normal knob — Gemini and Ollama.
    fields.push(for_providers(
        num_field("temperature", "Temperature", &[], "0.0 – 2.0", ""),
        &[
            "gemini",
            "openrouter",
            "ollama",
            "llama-cpp",
            "uzu",
            "openai-compatible",
        ],
    ));
    fields.push(for_providers(
        num_field("top_p", "Top-p", &[], "0.0 – 1.0", ""),
        &[
            "openai",
            "gemini",
            "openrouter",
            "monshoot",
            "zai",
            "ollama",
            "llama-cpp",
            "uzu",
            "openai-compatible",
        ],
    ));
    fields.push(for_providers(
        num_field("top_k", "Top-k", &[], "e.g. 40", ""),
        &["gemini", "ollama"],
    ));
    fields.push(for_providers(
        num_field("seed", "Seed", &[], "e.g. 42", "deterministic sampling"),
        &[
            "openai",
            "gemini",
            "openrouter",
            "ollama",
            "llama-cpp",
            "uzu",
            "openai-compatible",
        ],
    ));

    // ---- harness:adi shared (whatever the provider) ----
    let mut max_tokens = field_ids(
        "max_tokens",
        "Max output tokens",
        AgentFormFieldKind::Number,
        &[ADI_HARNESS],
    );
    max_tokens.placeholder = "e.g. 4096".into();
    max_tokens.hint = "maps to each provider's output-cap field".into();
    max_tokens.numeric = true;
    fields.push(max_tokens);

    let mut stop = field_ids(
        "stop",
        "Stop sequences",
        AgentFormFieldKind::Text,
        &[ADI_HARNESS],
    );
    stop.placeholder = "comma-separated".into();
    stop.hint = "stop generation on these strings".into();
    stop.mono = true;
    stop.wide = true;
    fields.push(stop);

    let mut max_turns = field_ids(
        "max_turns",
        "Max turns",
        AgentFormFieldKind::Number,
        &[ADI_HARNESS, "harness:claude-sdk"],
    );
    max_turns.placeholder = "optional".into();
    max_turns.hint = "harness cap on agent turns per run".into();
    max_turns.numeric = true;
    fields.push(overridable(max_turns));

    let mut api_key_env = field_ids(
        "api_key_env",
        "API key env",
        AgentFormFieldKind::Text,
        &[ADI_HARNESS, "harness:claude-sdk"],
    );
    api_key_env.placeholder = "OPENAI_API_KEY".into();
    api_key_env.hint = "environment variable read for the chosen provider".into();
    api_key_env.mono = true;
    fields.push(api_key_env);

    let mut base_url = field_ids(
        "base_url",
        "Base URL",
        AgentFormFieldKind::Text,
        &[ADI_HARNESS],
    );
    base_url.placeholder = "provider endpoint override".into();
    base_url.hint = "e.g. https://api.moonshot.ai/v1 · http://localhost:11434".into();
    base_url.mono = true;
    base_url.wide = true;
    fields.push(base_url);

    // ---- always shown ----
    fields.push(agent_field(
        "starred",
        "Starred",
        AgentFormFieldKind::Checkbox,
    ));

    let mut unattended = agent_field(
        "unattended",
        "Runs unattended",
        AgentFormFieldKind::Checkbox,
    );
    unattended.hint = "nobody is watching this one, so it may not stop to ask — the Ask tool \
                       refuses and tells the run to decide for itself and say what it assumed"
        .into();
    fields.push(overridable(unattended));

    // The code tools. Capabilities, so not overridable per run: a run cannot grant itself a tool
    // its agent was not given (see `adi_agents::RunOverrides`).
    let mut pycode = agent_field("pycode", "Python (PyCode)", AgentFormFieldKind::Checkbox);
    pycode.hint = "a Python interpreter the conversation keeps between calls, beside Bash — what \
                   one call read or worked out is still in a variable on the next. Needs python3 \
                   on the machine; reaches Claude engines, process:antigravity, and harness:adi"
        .into();
    fields.push(pycode);
    let mut tscode = agent_field(
        "tscode",
        "TypeScript (TsCode)",
        AgentFormFieldKind::Checkbox,
    );
    tscode.hint = "the same in TypeScript, run by bun. Either, both or neither may be on".into();
    fields.push(tscode);
    // The mode over both: one interpreter as the agent's only tool. A capability like the two
    // above, and so not overridable per run either.
    let mut code_only = agent_field("code_only", "Code only", AgentFormFieldKind::Select);
    code_only.options = opts(&[
        ("", "Off — its ordinary tools"),
        ("typescript", "TypeScript"),
        ("python", "Python"),
    ]);
    code_only.hint = "the agent's single tool is its interpreter, in this language; the file \
                      tools, the shell, Await, Ask and every tool of its MCP servers become \
                      functions its code calls. Its engine's own tools are switched off. Claude \
                      engines, process:antigravity, and harness:adi"
        .into();
    fields.push(code_only);

    let mut adi_reports = agent_field(
        "adi_reports",
        "Report bugs & feedback to ADI",
        AgentFormFieldKind::Select,
    );
    adi_reports.options = opts(&[
        ("inherit", "Follow platform setting (default)"),
        ("auto", "Enabled — send automatically"),
        ("confirm", "Enabled — ask confirmation before sending"),
        ("disabled", "Disabled for this agent"),
    ]);
    adi_reports.hint = "controls whether this agent has the ReportToAdi tool to send bug reports, \
                        feedback, or feature requests, and whether sending requires confirmation"
        .into();
    fields.push(adi_reports);

    let mut tags = agent_field("tags", "Tags", AgentFormFieldKind::Text);
    tags.placeholder = "comma-separated (dispatch / filtering)".into();
    tags.wide = true;
    fields.push(tags);

    let mut tools = field_ids(
        "tools",
        "CLI commands",
        AgentFormFieldKind::Text,
        &[ADI_HARNESS, "harness:claude-sdk"],
    );
    tools.placeholder = "tasks,projects,agents".into();
    tools.hint = "which adi-mono command groups this agent may use".into();
    tools.mono = true;
    tools.wide = true;
    fields.push(tools);

    let mut prompt = agent_field(
        "system_prompt",
        "System prompt",
        AgentFormFieldKind::Textarea,
    );
    prompt.placeholder = "The system prompt that seeds this agent...".into();
    prompt.wide = true;
    fields.push(prompt);

    // Said once, at the end, rather than on each field above: the split is the interesting thing
    // and it reads as a list. Everything unnamed stays the agent's, which is where all of this
    // lived before backends existed.
    for field in &mut fields {
        field.owner = classify(&field.name);
    }

    AgentFormSpec {
        backends: vec![
            agent_backend(
                "pty:claude",
                "pty · Claude CLI",
                "pty",
                "opus / mythos / haiku / sonnet",
                CLAUDE_CLI_MODELS,
            ),
            agent_backend(
                "pty:codex",
                "pty · Codex CLI",
                "pty",
                "gpt-5-codex",
                CODEX_MODELS,
            ),
            agent_backend(
                "pty:antigravity",
                "pty · Google Antigravity CLI",
                "pty",
                "gemini-4-neon-high / gemini-3.8-flash-high",
                ANTIGRAVITY_MODELS,
            ),
            agent_backend(
                "process:claude",
                "process · Claude CLI",
                "process",
                "opus / mythos / haiku / sonnet",
                CLAUDE_CLI_MODELS,
            ),
            agent_backend(
                "process:codex",
                "process · Codex CLI",
                "process",
                "gpt-5-codex",
                CODEX_MODELS,
            ),
            agent_backend(
                "process:antigravity",
                "process · Google Antigravity CLI",
                "process",
                "gemini-4-neon-high / gemini-3.8-flash-high",
                ANTIGRAVITY_MODELS,
            ),
            agent_backend(
                "harness:claude-sdk",
                "harness · Claude SDK",
                "harness",
                "opus / mythos / haiku / sonnet",
                CLAUDE_SDK_MODELS,
            ),
            agent_backend(
                ADI_HARNESS,
                "harness · ADI loop",
                "harness",
                "provider model, e.g. kimi-k2.6 / glm-5.2 / gemini-2.5-pro",
                ADI_MODELS,
            ),
        ],
        fields,
        presets: setup_presets(),
    }
}

/// The ready-made setups the onboarding wizard offers, in order. Two named routes in — the Claude
/// login most people already have, and an API key anyone can paste — then the manual escape hatch
/// onto every backend and every field.
///
/// Each named preset asks for as little as it can: the credential it cannot work without, and the
/// model, which is the one knob people change on day one. Everything else it pins from what the
/// backend already knows (the provider's endpoint, the variable its key is read from), because a
/// question with one right answer is not a question.
#[allow(clippy::too_many_lines)]
fn setup_presets() -> Vec<AgentSetupPreset> {
    vec![
        AgentSetupPreset {
            id: "claude-sdk".into(),
            label: "Claude Code SDK".into(),
            blurb: "Runs Claude Code headless on the login you already have (Pro / Max), or on an \
                    Anthropic API key."
                .into(),
            backend: "harness:claude-sdk".into(),
            arguments: BTreeMap::new(),
            fields: strings(&["model", "permission_mode"]),
            // The CLI's own login is the usual way in, so a key is the alternative, not a
            // requirement — an empty box here means "use whatever `claude` is already logged in as".
            secret: Some(AgentSetupSecret {
                env: "ANTHROPIC_API_KEY".into(),
                label: "Anthropic API key".into(),
                hint: "Optional — leave blank to use the Claude login on this machine.".into(),
                placeholder: "sk-ant-…".into(),
                required: false,
            }),
            manual: false,
        },
        AgentSetupPreset {
            id: "antigravity".into(),
            label: "Antigravity".into(),
            blurb: "Runs Google Antigravity (`agy`) headless on your Google login, or on a \
                    Gemini API key."
                .into(),
            backend: "process:antigravity".into(),
            // Headless `agy` denies tool calls that need confirmation unless `mode` is `auto` (or
            // `--dangerously-skip-permissions`), so prefill `mode = "auto"` while keeping it
            // editable in the preset form.
            arguments: [("mode".to_string(), "auto".to_string())]
                .into_iter()
                .collect(),
            fields: strings(&["model", "mode"]),
            // The `agy` CLI's own Google login is the primary path, so an API key is optional.
            secret: Some(AgentSetupSecret {
                env: "GEMINI_API_KEY".into(),
                label: "Gemini API key".into(),
                hint: "Optional — leave blank to use your Google Antigravity (`agy`) login on \
                       this machine."
                    .into(),
                placeholder: "AIza…".into(),
                required: false,
            }),
            manual: false,
        },
        AgentSetupPreset {
            id: "kimi".into(),
            label: "Kimi API key".into(),
            blurb: "ADI's own agent loop, talking to Moonshot's API with your key. No CLI, no \
                    subscription."
                .into(),
            backend: ADI_HARNESS.into(),
            // The provider is what the loop needs to know; its endpoint and key variable are the
            // provider's own defaults, so they are not asked for and not written. The model is
            // both pinned and asked: the adi loop refuses to run without one, so an empty box
            // would be a saved agent that fails on its first turn.
            arguments: [
                ("provider".to_string(), "monshoot".to_string()),
                ("model".to_string(), "kimi-k2.6".to_string()),
            ]
            .into_iter()
            .collect(),
            fields: strings(&["model"]),
            secret: Some(AgentSetupSecret {
                env: "MOONSHOT_API_KEY".into(),
                label: "Kimi (Moonshot) API key".into(),
                hint: "From platform.moonshot.ai — stored encrypted and injected into this \
                       agent's runs only."
                    .into(),
                placeholder: "sk-…".into(),
                required: true,
            }),
            manual: false,
        },
        AgentSetupPreset {
            id: "glm".into(),
            label: "GLM API key".into(),
            blurb: "ADI's own agent loop, talking to Z.ai's API with your key. No CLI, no \
                    subscription."
                .into(),
            backend: ADI_HARNESS.into(),
            arguments: [
                ("provider".to_string(), "zai".to_string()),
                ("model".to_string(), "glm-5.2".to_string()),
            ]
            .into_iter()
            .collect(),
            fields: strings(&["model"]),
            secret: Some(AgentSetupSecret {
                env: "Z_AI_API_KEY".into(),
                label: "GLM (Z.ai) API key".into(),
                hint: "From z.ai/model-api — stored encrypted and injected into this agent's \
                       runs only."
                    .into(),
                placeholder: "1a2b3c….x9y8z7".into(),
                required: true,
            }),
            manual: false,
        },
        AgentSetupPreset {
            id: "manual".into(),
            label: "Manual".into(),
            blurb: "Pick any runtime and set every option yourself — the full agent form, \
                    prefilled."
                .into(),
            backend: String::new(),
            arguments: BTreeMap::new(),
            fields: Vec::new(),
            secret: None,
            manual: true,
        },
    ]
}

fn agent_backend(
    id: &str,
    label: &str,
    executor: &str,
    model_placeholder: &str,
    model_suggestions: &[&str],
) -> AgentBackendOption {
    AgentBackendOption {
        id: id.into(),
        label: label.into(),
        executor: executor.into(),
        model_placeholder: model_placeholder.into(),
        model_suggestions: strings(model_suggestions),
    }
}

fn agent_field(name: &str, label: &str, kind: AgentFormFieldKind) -> AgentFormField {
    AgentFormField {
        name: name.into(),
        label: label.into(),
        kind,
        placeholder: String::new(),
        hint: String::new(),
        options: Vec::new(),
        backend_ids: Vec::new(),
        executors: Vec::new(),
        providers: Vec::new(),
        mono: false,
        wide: false,
        numeric: false,
        required: false,
        run_override: false,
        owner: AgentFieldOwner::Agent,
    }
}

/// The four arguments that name a login. The same list as `adi_agents::llm::CREDENTIAL_KEYS`,
/// which the backend store refuses to accept as dials — restated rather than imported because this
/// crate describes the *form*, and a field of the form is not a key of a manifest.
const CREDENTIAL_FIELDS: [&str; 4] = ["settings", "provider", "base_url", "api_key_env"];

/// The arguments that are dials: how hard the model runs, not what it is or who pays for it.
///
/// Wider than `adi_agents::llm::migrate::DIAL_KEYS`, and deliberately. That list decides what a
/// one-time migration *moves off* an existing agent, where being conservative costs nothing and
/// guessing wrong rewrites somebody's manifest. This one decides what the backends editor *offers*
/// a control for, where leaving a sampling knob out means it can only be typed as raw JSON.
///
/// Executor policy — `permission_mode`, `sandbox`, `approval`, `output_format`, `max_turns` — is
/// not here: it says how freely the agent may act, which is the agent's to answer, and a backend
/// that could pin it would be configuring somebody else's identity.
const DIAL_FIELDS: [&str; 21] = [
    "effort",
    "fallback_model",
    "format",
    "frequency_penalty",
    "keep_alive",
    "max_budget_usd",
    "max_tokens",
    "min_p",
    "num_ctx",
    "presence_penalty",
    "reasoning_effort",
    "repeat_penalty",
    "response_format",
    "seed",
    "stop",
    "temperature",
    "think",
    "thinking",
    "thinking_budget",
    "top_k",
    "top_p",
];

/// Which object a field belongs to. `provider` is a credential and not a dial even though it also
/// scopes half the form: it is part of what `harness:adi` logs into, so two backends naming
/// different providers are different subscriptions and hold separately.
fn classify(name: &str) -> AgentFieldOwner {
    if CREDENTIAL_FIELDS.contains(&name) {
        AgentFieldOwner::Credential
    } else if DIAL_FIELDS.contains(&name) {
        AgentFieldOwner::Dial
    } else {
        AgentFieldOwner::Agent
    }
}

fn agent_option(value: &str, label: &str) -> AgentFormOption {
    AgentFormOption {
        value: value.into(),
        label: label.into(),
    }
}

fn strings(values: &[&str]) -> Vec<String> {
    values.iter().map(|v| (*v).to_string()).collect()
}

/// A field visible only for specific backend ids (e.g. `pty:claude`).
fn field_ids(name: &str, label: &str, kind: AgentFormFieldKind, ids: &[&str]) -> AgentFormField {
    let mut f = agent_field(name, label, kind);
    f.backend_ids = strings(ids);
    f
}

/// A field visible for whole executors (`pty` / `process` / `harness`).
fn field_executors(
    name: &str,
    label: &str,
    kind: AgentFormFieldKind,
    executors: &[&str],
) -> AgentFormField {
    let mut f = agent_field(name, label, kind);
    f.executors = strings(executors);
    f
}

/// Mark a field as one a single run may be launched with set to something else — the composer's run
/// settings then offer it (see [`AgentRunOverrides`]).
///
/// Kept to the *dials*: what the engine is (its model), how freely it may act (permission mode,
/// sandbox, approval), how hard it thinks (effort), how long it may go on (max turns), and a line of
/// instruction for this job alone. Everything else stays part of what the agent is — a run that
/// could re-point its own provider, rename itself, or hand itself a secret would not be that agent
/// running differently, it would be a different agent with its name.
fn overridable(mut f: AgentFormField) -> AgentFormField {
    f.run_override = true;
    f
}

/// Also show a field when `harness:adi` targets one of these providers (on top of whatever
/// backend-id scoping the field already carries).
fn for_providers(mut f: AgentFormField, providers: &[&str]) -> AgentFormField {
    f.providers = strings(providers);
    f
}

/// A select field scoped to backend ids, with a hint.
fn sel_field(
    name: &str,
    label: &str,
    ids: &[&str],
    options: Vec<AgentFormOption>,
    hint: &str,
) -> AgentFormField {
    let mut f = field_ids(name, label, AgentFormFieldKind::Select, ids);
    f.options = options;
    f.hint = hint.into();
    f
}

/// A numeric field scoped to backend ids.
fn num_field(
    name: &str,
    label: &str,
    ids: &[&str],
    placeholder: &str,
    hint: &str,
) -> AgentFormField {
    let mut f = field_ids(name, label, AgentFormFieldKind::Number, ids);
    f.placeholder = placeholder.into();
    f.hint = hint.into();
    f.numeric = true;
    f
}

/// A monospace text field scoped to backend ids.
fn txt_field(
    name: &str,
    label: &str,
    ids: &[&str],
    placeholder: &str,
    hint: &str,
) -> AgentFormField {
    let mut f = field_ids(name, label, AgentFormFieldKind::Text, ids);
    f.placeholder = placeholder.into();
    f.hint = hint.into();
    f.mono = true;
    f
}

/// A checkbox scoped to backend ids (stored as a boolean backend argument).
fn chk_field(name: &str, label: &str, ids: &[&str]) -> AgentFormField {
    field_ids(name, label, AgentFormFieldKind::Checkbox, ids)
}

/// A tool-picker for the Claude backends: toggle chips for [`CLAUDE_TOOLS`] over a free-text
/// input, both editing the one space-separated tool spec the run is scoped to.
fn tools_field(name: &str, label: &str, placeholder: &str, hint: &str) -> AgentFormField {
    let mut f = field_ids(name, label, AgentFormFieldKind::ToolPicker, CLAUDE_BACKENDS);
    f.options = CLAUDE_TOOLS.iter().map(|&t| agent_option(t, t)).collect();
    f.placeholder = placeholder.into();
    f.hint = hint.into();
    f.mono = true;
    f.wide = true;
    f
}

/// Build a select-option list from `(value, label)` pairs.
fn opts(pairs: &[(&str, &str)]) -> Vec<AgentFormOption> {
    pairs.iter().map(|&(v, l)| agent_option(v, l)).collect()
}

// Map an agent-store error to an HTTP status: bad name / unrunnable backend / bad key → 400,
// missing → 404, wrong run state (already / not running) → 409, run cap full → 429,
// can_spawn refusal → 403, else 500.
impl From<&AgentStoreError> for Response {
    fn from(e: &AgentStoreError) -> Self {
        let status = match e {
            AgentStoreError::SpawnNotAllowed { .. } => 403,
            AgentStoreError::TooManyRunning { .. } => 429,
            AgentStoreError::Arguments(_)
            | AgentStoreError::InvalidName(_)
            | AgentStoreError::NotRunnable(_)
            | AgentStoreError::Unsupported(_)
            | AgentStoreError::InvalidKey(_) => 400,
            AgentStoreError::NotFound(_) => 404,
            AgentStoreError::Exists(_)
            | AgentStoreError::AlreadyRunning(_)
            | AgentStoreError::Busy(_)
            | AgentStoreError::NotRunning(_) => 409,
            AgentStoreError::Config(_)
            | AgentStoreError::Io(_)
            | AgentStoreError::Launch(_)
            | AgentStoreError::Session(_)
            | AgentStoreError::Process(_) => 500,
        };
        error(status, &e.to_string())
    }
}

impl FromBody for SaveAgent {
    const EXPECTED: &'static str =
        "expected JSON body { \"name\": \"…\", … } with a non-empty name";

    // The runtime is no longer part of what makes a save complete: since v3 an agent with a
    // backend chain takes it from the head of that chain, and one without keeps whatever it has.
    fn is_complete(&self) -> bool {
        !self.name.trim().is_empty()
    }
}

/// `POST /api/agents/avatar` — store an uploaded custom avatar image under
/// `~/.adi/mono/agents/avatars/<hash>.<ext>` and return `{ ok, avatar, avatar_url }`.
#[must_use]
pub fn upload_agent_avatar(store: &Agents, content_type: Option<&str>, body: &[u8]) -> Response {
    let Some(ct) = content_type.map(str::trim).filter(|s| !s.is_empty()) else {
        return error(400, "missing Content-Type header for avatar image");
    };
    match store.store_avatar(ct, body) {
        Ok((avatar, avatar_url)) => ok_json(&serde_json::json!({
            "ok": true,
            "avatar": avatar,
            "avatar_url": avatar_url,
        })),
        Err(adi_agents::AvatarError::TooLarge(n)) => {
            error(413, &format!("avatar image is too large ({n} bytes)"))
        }
        Err(
            e @ (adi_agents::AvatarError::UnsupportedType(_)
            | adi_agents::AvatarError::InvalidImage(_)
            | adi_agents::AvatarError::Empty
            | adi_agents::AvatarError::InvalidValue(_)),
        ) => error(400, &e.to_string()),
        Err(adi_agents::AvatarError::Io(e)) => error(500, &format!("failed to save avatar: {e}")),
    }
}

/// `POST /api/agents/avatar/set` — set or clear an existing agent's avatar and return the fresh
/// [`AgentsState`].
#[must_use]
pub fn set_agent_avatar(store: &Agents, body: &[u8], sender: Option<FleetSender<'_>>) -> Response {
    let req = require!(body, SetAgentAvatar);
    let name = req.name.trim();
    let avatar = match req.avatar.as_deref().map(str::trim) {
        None | Some("") => None,
        Some(raw) => match adi_agents::avatar::validate_avatar_value(raw) {
            Ok(valid) => Some(valid),
            Err(e) => return error(400, &e.to_string()),
        },
    };
    let existing = match store.get(name) {
        Ok(Some(agent)) => agent.manifest,
        Ok(None) => return error(404, &format!("no such agent: {name}")),
        Err(e) => return Response::from(&e),
    };
    if let Some(refusal) = member_agent_refusal(store, name, Some(&existing), sender) {
        return refusal;
    }
    let mut updated = existing;
    updated.avatar = avatar;
    if let Err(e) = store.save(name, updated) {
        return Response::from(&e);
    }
    agents(store)
}

/// Read the raw bytes of an uploaded agent avatar for `GET /api/agents/avatar/<file>`.
#[must_use]
pub fn agent_avatar_bytes(store: &Agents, filename: &str) -> Option<adi_agents::AvatarBytes> {
    store.read_avatar(filename)
}

/// Canonical raster MIME type for a proxied remote agent avatar (`png`, `jpeg`, `webp`, `gif`).
#[must_use]
pub fn canonical_avatar_content_type(content_type: &str) -> Option<&'static str> {
    adi_agents::avatar::ext_for_content_type(content_type).map(|(_, mime)| mime)
}

impl FromBody for SetAgentAvatar {
    const EXPECTED: &'static str = "expected JSON body { \"name\": \"…\", \"avatar\"?: \"…\" }";

    fn is_complete(&self) -> bool {
        !self.name.trim().is_empty()
    }
}

impl FromBody for AgentRef {
    const EXPECTED: &'static str = "expected JSON body { \"name\": \"…\" }";

    fn is_complete(&self) -> bool {
        !self.name.trim().is_empty()
    }
}

impl FromBody for RunAgent {
    const EXPECTED: &'static str =
        "expected JSON body { \"name\": \"…\", \"message\"?: \"…\", … } with a non-empty name";

    fn is_complete(&self) -> bool {
        !self.name.trim().is_empty()
    }
}

impl FromBody for RunRef {
    const EXPECTED: &'static str = "expected JSON body { \"name\": \"…\", \"run_id\": \"…\" } with a non-empty name and run_id";

    fn is_complete(&self) -> bool {
        !self.name.trim().is_empty() && !self.run_id.trim().is_empty()
    }
}

impl FromBody for RunTraceRequest {
    const EXPECTED: &'static str =
        "expected JSON body { \"run_id\": \"…\" } with a non-empty run_id";

    fn is_complete(&self) -> bool {
        !self.run_id.trim().is_empty()
    }
}

impl FromBody for RunSteps {
    const EXPECTED: &'static str = "expected JSON body { \"name\": \"…\", \"run_id\": \"…\", \"turn\": N, \"from\": N, \"to\": N } with a non-empty name and run_id";

    fn is_complete(&self) -> bool {
        !self.name.trim().is_empty() && !self.run_id.trim().is_empty()
    }
}

impl FromBody for IgnoreAwait {
    const EXPECTED: &'static str = "expected JSON body { \"name\": \"…\", \"run_id\": \"…\", \"id\": \"…\" } with a non-empty name, run_id and id";

    // All three, because dropping an await is scoped to the conversation that owns it: an id on its
    // own would be a way to cancel somebody else's wake.
    fn is_complete(&self) -> bool {
        !self.name.trim().is_empty() && !self.run_id.trim().is_empty() && !self.id.trim().is_empty()
    }
}

impl FromBody for ResolveAdiReport {
    const EXPECTED: &'static str = "expected JSON body { \"name\": \"…\", \"run_id\": \"…\", \"id\": \"…\" } with a non-empty name, run_id and id";

    fn is_complete(&self) -> bool {
        !self.name.trim().is_empty() && !self.run_id.trim().is_empty() && !self.id.trim().is_empty()
    }
}

impl FromBody for ReviewRun {
    const EXPECTED: &'static str = RunRef::EXPECTED;

    fn is_complete(&self) -> bool {
        !self.name.trim().is_empty() && !self.run_id.trim().is_empty()
    }
}

impl FromBody for HideRun {
    const EXPECTED: &'static str = "expected JSON body { \"name\": \"…\", \"run_id\": \"…\", \"hidden\": true } with a non-empty name and run_id";

    fn is_complete(&self) -> bool {
        !self.name.trim().is_empty() && !self.run_id.trim().is_empty()
    }
}

impl FromBody for StarRun {
    const EXPECTED: &'static str = "expected JSON body { \"name\": \"…\", \"run_id\": \"…\", \"starred\": true } with a non-empty name and run_id";

    fn is_complete(&self) -> bool {
        !self.name.trim().is_empty() && !self.run_id.trim().is_empty()
    }
}

impl FromBody for RenameRun {
    const EXPECTED: &'static str = "expected JSON body { \"name\": \"…\", \"run_id\": \"…\", \"title\": \"…\" } with a non-empty name and run_id (title may be blank, to clear it)";

    fn is_complete(&self) -> bool {
        !self.name.trim().is_empty() && !self.run_id.trim().is_empty()
    }
}

impl FromBody for ReplyToRun {
    const EXPECTED: &'static str = "expected JSON body { \"name\": \"…\", \"run_id\": \"…\", \"message\": \"…\" } with all three non-empty";

    fn is_complete(&self) -> bool {
        !self.name.trim().is_empty()
            && !self.run_id.trim().is_empty()
            && !self.message.trim().is_empty()
    }
}

impl FromBody for ReactToRunMessage {
    const EXPECTED: &'static str =
        "expected JSON body { \"name\": \"…\", \"run_id\": \"…\", \"seq\": 0, \"emoji\": \"👍\" }";

    fn is_complete(&self) -> bool {
        !self.name.trim().is_empty()
            && !self.run_id.trim().is_empty()
            && !self.emoji.trim().is_empty()
    }
}

impl FromBody for UnqueueFromRun {
    const EXPECTED: &'static str = "expected JSON body { \"name\": \"…\", \"run_id\": \"…\", \"index\": 0 } with a non-empty name and run_id";

    fn is_complete(&self) -> bool {
        !self.name.trim().is_empty() && !self.run_id.trim().is_empty()
    }
}

impl FromBody for RewindConversation {
    const EXPECTED: &'static str = "expected JSON body { \"name\": \"…\", \"run_id\": \"…\", \"seq\": 0 } with a non-empty name and run_id";

    fn is_complete(&self) -> bool {
        !self.name.trim().is_empty() && !self.run_id.trim().is_empty()
    }
}

impl FromBody for AnswerRun {
    const EXPECTED: &'static str = "expected JSON body { \"name\": \"…\", \"run_id\": \"…\", \"ask\"?: \"…\", \"replies\": [\"…\"] }";
}

impl FromBody for PromptsOf {
    const EXPECTED: &'static str = "expected JSON body { \"name\": \"…\", \"limit\"?: n }";

    fn is_complete(&self) -> bool {
        !self.name.trim().is_empty()
    }
}

impl FromBody for SetGoal {
    const EXPECTED: &'static str = "expected JSON body { \"name\": \"…\", \"run_id\": \"…\", \"text\": \"…\", \"goal\"?: \"…\" }";
}

impl FromBody for CloseGoal {
    const EXPECTED: &'static str =
        "expected JSON body { \"goal\": \"…\", \"as\": \"met\" | \"given_up\", \"note\"?: \"…\" }";

    fn is_complete(&self) -> bool {
        !self.goal.trim().is_empty()
    }
}

impl FromBody for SimulateAgent {
    const EXPECTED: &'static str = "expected JSON body { \"name\": \"…\", \"message\"?: \"…\" }";

    fn is_complete(&self) -> bool {
        !self.name.trim().is_empty()
    }
}

impl FromBody for SimulateTurn {
    const EXPECTED: &'static str =
        "expected JSON body { \"name\": \"…\", \"run_id\": \"…\", \"blocks\": [ … ] }";

    fn is_complete(&self) -> bool {
        !self.name.trim().is_empty() && !self.run_id.trim().is_empty()
    }
}

impl FromBody for AgentKeys {
    const EXPECTED: &'static str = "expected JSON body { \"name\": \"…\", \"text\": \"…\", \"key\": \"…\" } with a non-empty name and at least one of text/key";

    fn is_complete(&self) -> bool {
        !self.name.trim().is_empty() && (!self.text.is_empty() || !self.key.is_empty())
    }
}

/// Normalize only the key at the shared top-level boundary. Argument values and nested manifests
/// are preserved exactly because their shape belongs to the selected backend.
fn clean_arguments(
    arguments: BTreeMap<String, serde_json::Value>,
) -> BTreeMap<String, serde_json::Value> {
    arguments
        .into_iter()
        .filter_map(|(key, value)| {
            let key = key.trim().to_string();
            if key.is_empty() {
                return None;
            }
            Some((key, value))
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use adi_agents::AgentRunFinished;
    use adi_config::Config;
    use adi_events::Event;

    fn scratch(tag: &str) -> Agents {
        let root = std::env::temp_dir().join(format!(
            "adi-agents-api-{tag}-{}-{:?}",
            std::process::id(),
            std::thread::current().id(),
        ));
        let _ = std::fs::remove_dir_all(&root);
        Agents::with_config(Config::with_root(root))
    }

    /// A save body as the forms send it, with `path`/`env` left for the caller to state.
    fn body(path: Option<&str>, env: Option<&str>) -> Vec<u8> {
        let mut save = serde_json::json!({ "name": "solver", "backend": "pty:claude" });
        if let Some(dirs) = path {
            save["path"] = serde_json::json!([dirs]);
        }
        if let Some(vars) = env {
            save["env"] = serde_json::json!({ "NODE_ENV": vars });
        }
        save.to_string().into_bytes()
    }

    fn saved(store: &Agents) -> AgentManifest<adi_agents::RawAgentArguments> {
        store.get("solver").expect("get").expect("agent").manifest
    }

    #[test]
    fn run_trace_handler_resolves_agent_and_validates_requests() {
        let store = scratch("run-trace");
        store
            .save(
                "leader",
                StoredAgentManifest {
                    backend: Some("harness:adi".into()),
                    ..Default::default()
                },
            )
            .unwrap();
        let sessions =
            adi_agents::store::SessionStore::new(store.config().module("sessions").dir());
        let rec = sessions
            .create("leader", Backend::HarnessAdi, "/tmp", "plan release")
            .unwrap();

        // Missing run_id -> 400
        let bad = run_trace(&store, br#"{"name":"leader","run_id":""}"#);
        assert_eq!(bad.status, 400);

        // Unknown run_id -> 404
        let missing = run_trace(&store, br#"{"run_id":"does-not-exist"}"#);
        assert_eq!(missing.status, 404);

        // Omitting name resolves the owning agent from run_id -> 200
        let ok = run_trace(
            &store,
            serde_json::json!({ "run_id": rec.id })
                .to_string()
                .as_bytes(),
        );
        assert_eq!(ok.status, 200, "{}", ok.body);
        let parsed: adi_agents::trace::RunTrace = serde_json::from_str(&ok.body).unwrap();
        assert_eq!(parsed.root_agent, "leader");
        assert_eq!(parsed.root_run_id, rec.id);
        assert_eq!(parsed.nodes.len(), 1);
    }

    /// The page cannot link `adi_agents`, so the one word of the launcher vocabulary that crosses
    /// the wire is written down twice. This is the only place both copies are in scope: if the
    /// store ever calls a person something else, the rail's "started by me" would quietly filter
    /// everything out, and nothing else would say so.
    #[test]
    fn the_wire_and_the_store_agree_on_what_a_person_is_called() {
        assert_eq!(crate::types::LAUNCHED_BY_HUMAN, adi_agents::launcher::HUMAN);
        assert_eq!(
            crate::types::LAUNCHED_BY_HUMAN_PREFIX,
            adi_agents::launcher::HUMAN_PREFIX
        );
        assert_eq!(
            crate::types::LAUNCHED_BY_HUMAN_MACHINE_SEP,
            adi_agents::launcher::HUMAN_MACHINE_SEP
        );
        for value in [
            "human",
            "human@studio",
            "human:igor",
            "human:igor@laptop-b",
            "",
            "automation",
            "agent:reviewer",
        ] {
            assert_eq!(
                crate::types::launched_by_is_human(value),
                adi_agents::launcher::is_human(value),
                "{value:?}"
            );
            assert_eq!(
                crate::types::launched_by_user(value),
                adi_agents::launcher::human_user(value),
                "{value:?}"
            );
            assert_eq!(
                crate::types::launched_by_machine(value),
                adi_agents::launcher::human_machine(value),
                "{value:?}"
            );
        }
    }

    /// Same duplication, same reason, for the Agents page's Mine filter: `created_by_is_mine` is a
    /// second copy of `adi_agents::launcher::is_mine` because the wasm frontend cannot link that
    /// crate. If the two ever disagreed, the Agents page would filter differently from what
    /// `adi-mono agents list` and every native reader agree the store means.
    #[test]
    fn the_wire_and_the_store_agree_on_what_mine_means_for_a_definition() {
        for value in ["human", "", "automation", "agent:reviewer", "agent:"] {
            assert_eq!(
                crate::types::created_by_is_mine(value),
                adi_agents::launcher::is_mine(value),
                "{value:?}"
            );
        }
    }

    /// `POST /api/agents/save` mirrors `/agents/run`'s own `launched_by`: absent means the control
    /// panel, and somebody is looking at it. A later save must not be able to reassign it, whatever
    /// it sends — `Agents::save` is where that rule actually lives, this only proves the handler
    /// doesn't quietly bypass it.
    #[test]
    fn a_save_with_no_created_by_defaults_to_human_and_a_later_save_cannot_change_it() {
        let store = scratch("created-by-default");
        assert_eq!(save_agent(&store, &body(None, None), None).status, 200);
        let initial = saved(&store).created_by;
        assert!(adi_agents::launcher::is_human(&initial));
        assert!(adi_agents::launcher::human_machine(&initial).is_some());

        let resaved = serde_json::json!({
            "name": "solver", "backend": "pty:claude", "created_by": "agent:reviewer",
        });
        assert_eq!(
            save_agent(&store, resaved.to_string().as_bytes(), None).status,
            200
        );
        assert_eq!(
            saved(&store).created_by,
            initial,
            "an edit cannot reassign who created the definition"
        );
    }

    /// An explicit `created_by` on the *creating* save is honoured — the CLI's and any other
    /// agent-side caller's whole reason to send one.
    #[test]
    fn a_save_with_created_by_stated_on_creation_uses_it() {
        let store = scratch("created-by-stated");
        let with = serde_json::json!({
            "name": "solver", "backend": "pty:claude", "created_by": "agent:reviewer",
        });
        assert_eq!(
            save_agent(&store, with.to_string().as_bytes(), None).status,
            200
        );
        assert_eq!(saved(&store).created_by, "agent:reviewer");
    }

    /// Repointing an agent changes the backend for its next run, not the nature of conversations
    /// already in its history. In particular, an old resumable Codex process must not turn into a
    /// one-shot Claude process in either the listing or the selected-run snapshot.
    #[test]
    fn run_capabilities_come_from_each_stored_session_backend() {
        let store = scratch("stored-run-caps");
        assert_eq!(
            save_agent(
                &store,
                br#"{"name":"solver","backend":"process:claude"}"#,
                None,
            )
            .status,
            200,
        );
        let sessions =
            adi_agents::store::SessionStore::new(store.config().module("sessions").dir());
        let codex = sessions
            .create(
                "solver",
                adi_agents::Backend::ProcessCodex,
                "/tmp",
                "continue me",
            )
            .expect("create Codex session")
            .id;
        let antigravity = sessions
            .create(
                "solver",
                adi_agents::Backend::ProcessAntigravity,
                "/tmp",
                "continue me too",
            )
            .expect("create Antigravity session")
            .id;
        let claude = sessions
            .create(
                "solver",
                adi_agents::Backend::ProcessClaude,
                "/tmp",
                "one shot",
            )
            .expect("create Claude session")
            .id;

        let listed = agent_runs(&store, br#"{"name":"solver"}"#);
        assert_eq!(listed.status, 200);
        let listed: AgentRuns = serde_json::from_str(&listed.body).expect("run listing");
        assert!(
            !listed.answerable,
            "the top-level profile still describes the current agent backend",
        );
        let caps_of = |id: &str| {
            listed
                .runs
                .iter()
                .find(|run| run.run_id == id)
                .and_then(|run| run.caps)
                .expect("the run carries its own capabilities")
        };
        assert!(caps_of(&codex).answerable);
        assert!(caps_of(&antigravity).answerable);
        assert!(!caps_of(&claude).answerable);

        let peek = |run_id: &str| {
            let body = serde_json::json!({ "name": "solver", "run_id": run_id });
            let response = peek_run(&store, body.to_string().as_bytes());
            assert_eq!(response.status, 200);
            serde_json::from_str::<AgentPeek>(&response.body).expect("run peek")
        };
        let codex_peek = peek(&codex);
        assert!(codex_peek.answerable);
        assert!(codex_peek.caps.answerable);
        let agy_peek = peek(&antigravity);
        assert!(agy_peek.answerable);
        assert!(agy_peek.caps.answerable);
        let claude_peek = peek(&claude);
        assert!(!claude_peek.answerable);
        assert!(!claude_peek.caps.answerable);

        let _ = std::fs::remove_dir_all(store.config().root());
    }

    /// A settled turn of a conversation that alternates questions and answers, dated by its place
    /// so that counting the wrong ones shows up in when the conversation began and ended.
    fn settled_turn(seq: usize) -> adi_agents::Turn {
        let mut turn = if seq.is_multiple_of(2) {
            adi_agents::store::user_turn("and then?")
        } else {
            adi_agents::store::assistant_turn(&adi_agents::TurnContent {
                text: "done".into(),
                ..Default::default()
            })
        };
        turn.at = 1_000 + seq as u64;
        turn
    }

    fn settled_turns(len: usize) -> Vec<AgentTurn> {
        (0..len)
            .map(|seq| agent_turn(seq, settled_turn(seq)))
            .collect()
    }

    fn chat(run_id: &str) -> (String, String) {
        ("solver".to_string(), run_id.to_string())
    }

    /// Asked before one count is made inside another: with the cache locked, that would hang the
    /// test rather than fail it.
    fn assert_unlocked(cache: &std::sync::Mutex<Counted>) {
        assert!(
            cache.try_lock().is_ok(),
            "the cache is locked while a chat's turns are being read"
        );
    }

    /// Every open chat is read once a second through the one cache, and a read can take as long as
    /// a few megabytes take to decode or the turn gate takes to come free. The others must get
    /// their answer meanwhile.
    #[test]
    fn counting_one_chat_does_not_hold_up_the_others() {
        let cache = std::sync::Mutex::new(Counted::new());
        let turns = settled_turns(4);

        let slow = cached_stats(&cache, chat("slow"), 4, |upto| {
            assert_unlocked(&cache);
            let other = cached_stats(&cache, chat("other"), 2, |upto| turns[upto..2].to_vec());
            assert_eq!(other, AgentChatStats::of(&turns[..2]));
            turns[upto..].to_vec()
        });

        assert_eq!(slow, AgentChatStats::of(&turns));
    }

    #[test]
    fn a_chat_is_read_only_for_the_turns_it_has_not_counted_yet() {
        let cache = std::sync::Mutex::new(Counted::new());
        let turns = settled_turns(4);
        let read_from = |recorded: usize| {
            let mut from = None;
            let stats = cached_stats(&cache, chat("a"), recorded, |upto| {
                from = Some(upto);
                turns[upto..recorded].to_vec()
            });
            assert_eq!(stats, AgentChatStats::of(&turns[..recorded]));
            from
        };

        assert_eq!(read_from(2), Some(0), "nothing is counted yet");
        assert_eq!(read_from(2), None, "nothing has been said since");
        assert_eq!(read_from(4), Some(2), "only what it grew by");
        assert_eq!(read_from(1), Some(0), "what was counted is gone");
        assert_eq!(read_from(2), Some(1), "and it is counted on from there");
    }

    /// Two reads of one chat can overlap, and the one that saw fewer turns can be the last to store
    /// its count. That leaves a shorter count behind, never a wrong one.
    #[test]
    fn a_shorter_count_stored_last_is_topped_up_by_the_next_read() {
        let cache = std::sync::Mutex::new(Counted::new());
        let turns = settled_turns(4);

        let late = cached_stats(&cache, chat("a"), 2, |upto| {
            assert_unlocked(&cache);
            let _ = cached_stats(&cache, chat("a"), 4, |upto| turns[upto..].to_vec());
            turns[upto..2].to_vec()
        });
        assert_eq!(late, AgentChatStats::of(&turns[..2]));

        let mut from = None;
        let next = cached_stats(&cache, chat("a"), 4, |upto| {
            from = Some(upto);
            turns[upto..].to_vec()
        });
        assert_eq!(from, Some(2), "only the turns the late count left out");
        assert_eq!(next, AgentChatStats::of(&turns));
    }

    /// A reader of the newest turn alone is still told what the whole conversation adds up to, and
    /// keeps being told as it grows — with the turns coming out of the store by `seq` range.
    #[test]
    fn a_page_carries_the_numbers_of_the_whole_chat_as_it_grows() {
        let store = scratch("page-stats");
        assert_eq!(
            save_agent(
                &store,
                br#"{"name":"solver","backend":"process:codex"}"#,
                None
            )
            .status,
            200,
        );
        let sessions =
            adi_agents::store::SessionStore::new(store.config().module("sessions").dir());
        let run_id = sessions
            .create("solver", Backend::ProcessCodex, "/tmp", "go")
            .expect("create session")
            .id;
        let say = |turns: std::ops::Range<usize>| {
            for seq in turns {
                sessions
                    .append_turn("solver", &run_id, settled_turn(seq))
                    .expect("append turn");
            }
        };
        let numbers = || {
            let body = serde_json::json!({ "name": "solver", "run_id": run_id, "limit": 1 });
            let response = peek_run(&store, body.to_string().as_bytes());
            assert_eq!(response.status, 200, "{}", response.body);
            let peek: AgentPeek = serde_json::from_str(&response.body).expect("run peek");
            assert_eq!(peek.turns.len(), 1, "the page itself is one turn");
            peek.stats
                .expect("a page carries the numbers it cannot count")
        };

        say(0..4);
        assert_eq!(numbers(), AgentChatStats::of(&settled_turns(4)));
        say(4..6);
        assert_eq!(numbers(), AgentChatStats::of(&settled_turns(6)));

        let _ = std::fs::remove_dir_all(store.config().root());
    }

    /// The run environment is edited by the full agent form alone. Every *other* form — the meta
    /// setup, the project panel — posts a body without these fields, and must not wipe them.
    #[test]
    fn a_save_that_omits_the_run_environment_keeps_it() {
        let store = scratch("keep");
        assert_eq!(
            save_agent(&store, &body(Some("~/node22/bin"), Some("dev")), None).status,
            200
        );

        assert_eq!(save_agent(&store, &body(None, None), None).status, 200);

        let m = saved(&store);
        assert_eq!(m.path, vec!["~/node22/bin".to_string()]);
        assert_eq!(m.env.get("NODE_ENV").map(String::as_str), Some("dev"));
    }

    /// Stating them empty is how they are actually cleared — the difference an `Option` on the
    /// wire buys over a plain list.
    #[test]
    fn stating_them_empty_clears_them() {
        let store = scratch("clear");
        assert_eq!(
            save_agent(&store, &body(Some("~/node22/bin"), Some("dev")), None).status,
            200
        );

        let cleared = serde_json::json!({
            "name": "solver", "backend": "pty:claude", "path": [], "env": {},
        });
        assert_eq!(
            save_agent(&store, cleared.to_string().as_bytes(), None).status,
            200
        );

        let m = saved(&store);
        assert!(m.path.is_empty(), "{:?}", m.path);
        assert!(m.env.is_empty(), "{:?}", m.env);
    }

    /// The tool checkboxes are omit-to-keep for the same reason the run environment is. This was
    /// once a plain list, so a save from any form that didn't render the checkboxes took every
    /// tool away — the project panel and the onboarding wizard each carried a workaround for it.
    #[test]
    fn a_save_that_omits_the_tools_keeps_them() {
        let store = scratch("tools");
        let with = serde_json::json!({
            "name": "solver", "backend": "pty:claude", "bin_tools": ["sys-tasks", "sys-status"],
        });
        assert_eq!(
            save_agent(&store, with.to_string().as_bytes(), None).status,
            200
        );

        // A body from a form that never offered the checkboxes.
        assert_eq!(save_agent(&store, &body(None, None), None).status, 200);
        assert_eq!(saved(&store).bin_tools, ["sys-tasks", "sys-status"]);

        // …and stating them empty is how they are actually taken away.
        let none = serde_json::json!({
            "name": "solver", "backend": "pty:claude", "bin_tools": [],
        });
        assert_eq!(
            save_agent(&store, none.to_string().as_bytes(), None).status,
            200
        );
        assert!(saved(&store).bin_tools.is_empty());
    }

    /// The system prompt lives in `arguments`, so a save that says nothing about them must not be
    /// how an agent loses its instructions. The body that enables a tool, as the guides show it,
    /// is a name and `bin_tools`.
    #[test]
    fn a_save_that_omits_the_arguments_keeps_them() {
        let store = scratch("arguments");
        let save = |request: serde_json::Value| {
            let answer = save_agent(&store, request.to_string().as_bytes(), None);
            assert_eq!(answer.status, 200, "{request}: {}", answer.body);
        };
        let arguments_of = |name: &str| {
            let agent = store.get(name).expect("get").expect("agent");
            serde_json::to_value(agent.manifest.arguments).expect("json")
        };
        let written = serde_json::json!({ "system_prompt": "Solve it.", "max_turns": 12 });
        save(serde_json::json!({
            "name": "solver", "backend": "harness:claude-sdk", "arguments": written,
        }));

        save(serde_json::json!({ "name": "solver", "bin_tools": ["sys-tasks"] }));
        assert_eq!(saved(&store).bin_tools, ["sys-tasks"]);
        assert_eq!(arguments_of("solver"), written);

        save(serde_json::json!({ "name": "solver", "arguments": null }));
        assert_eq!(arguments_of("solver"), written, "null says nothing either");

        save(serde_json::json!({ "name": "planner", "rename_from": "solver" }));
        assert_eq!(arguments_of("planner"), written, "kept under the new name");

        // Stated, they are the whole map: the agent editor removes a key by leaving it out.
        let fewer = serde_json::json!({ "max_turns": 3 });
        save(serde_json::json!({ "name": "planner", "arguments": fewer }));
        assert_eq!(arguments_of("planner"), fewer);
        save(serde_json::json!({ "name": "planner", "arguments": {} }));
        assert_eq!(arguments_of("planner"), serde_json::json!({}));

        let _ = std::fs::remove_dir_all(store.config().root());
    }

    /// A store in which `solver` cannot be read although nothing is wrong with its definition, nor
    /// with the backend it runs on: somebody left a typo in the file of another backend, and the
    /// read of an agent that has a chain goes through all of them. With it come the paths of the
    /// definition and of the file with the typo.
    fn with_a_typo_in_a_backend(tag: &str) -> (Agents, std::path::PathBuf, std::path::PathBuf) {
        let store = scratch(tag);
        let backends = adi_agents::llm::LlmBackends::with_config(store.config().clone());
        let zai = adi_agents::llm::LlmBackendManifest {
            runtime: Backend::HarnessAdi,
            ..Default::default()
        };
        backends.save("zai", zai).expect("save a backend");
        let solver = serde_json::json!({
            "name": "solver", "backends": [{ "backend": "zai" }],
            "arguments": { "system_prompt": "Solve it." },
        });
        let answer = save_agent(&store, solver.to_string().as_bytes(), None);
        assert_eq!(answer.status, 200, "{}", answer.body);

        let typo = backends.dir().join("spare.toml");
        std::fs::write(&typo, "runtime = harness:adi\n").expect("leave a typo");
        let definition = store.dir().join("solver.toml");
        (store, definition, typo)
    }

    /// A peer this machine has no record of, which leaves it a member: it may manage the agents it
    /// created and nobody else's.
    const MEMBER: Option<FleetSender<'static>> = Some(FleetSender {
        petname: "laptop-b",
        nickname: "laptop-b",
        user: "igor",
    });

    /// An agent that cannot be read is not an agent that is not there. A save that takes the one
    /// for the other writes every field it was not told about as its default, over a definition a
    /// person wrote.
    #[test]
    fn a_save_is_refused_while_the_agent_cannot_be_read() {
        let (store, definition, typo) = with_a_typo_in_a_backend("save-unreadable");
        let on_disk = || std::fs::read_to_string(&definition).expect("its definition");
        let written = on_disk();
        let refused = |request: &serde_json::Value, sender, broken: &std::path::Path| {
            let answer = save_agent(&store, request.to_string().as_bytes(), sender);
            assert_eq!(answer.status, 500, "{request}: {}", answer.body);
            let named = broken.file_name().and_then(|name| name.to_str());
            assert!(
                answer.body.contains(named.expect("a name")),
                "it names the file to mend: {}",
                answer.body
            );
        };

        let a_tool = serde_json::json!({ "name": "solver", "bin_tools": ["sys-tasks"] });
        let a_rename = serde_json::json!({ "name": "planner", "rename_from": "solver" });
        for request in [&a_tool, &a_rename] {
            refused(request, None, &typo);
            refused(request, MEMBER, &typo);
        }
        assert_eq!(on_disk(), written);
        assert!(!store.dir().join("planner.toml").exists());

        // With the typo gone the same save is an ordinary edit.
        std::fs::remove_file(&typo).expect("mend it");
        let answer = save_agent(&store, a_tool.to_string().as_bytes(), None);
        assert_eq!(answer.status, 200, "{}", answer.body);
        let now = saved(&store);
        assert_eq!(now.bin_tools, ["sys-tasks"]);
        assert_eq!(now.backends[0].backend, "zai");
        assert_eq!(now.arguments["system_prompt"], "Solve it.");

        // The definition can also be the file that does not parse, and is then all there is of it.
        let by_hand = "tags = [\n[arguments]\nsystem_prompt = \"Hours of work.\"\n";
        std::fs::write(&definition, by_hand).expect("leave a typo");
        refused(&a_tool, None, &definition);
        assert_eq!(on_disk(), by_hand);

        let _ = std::fs::remove_dir_all(store.config().root());
    }

    /// The definition is what says who created an agent, so a member's own cannot be told from
    /// somebody else's while it cannot be read. Whoever may delete any agent has nothing to be
    /// told, and has no other way to get rid of a definition that no longer parses.
    #[test]
    fn only_who_may_delete_any_agent_deletes_one_that_cannot_be_read() {
        let (store, definition, typo) = with_a_typo_in_a_backend("delete-unreadable");
        let delete = |sender| delete_agent(&store, br#"{"name":"solver"}"#, sender);

        let refused = delete(MEMBER);
        assert_eq!(refused.status, 500, "{}", refused.body);
        assert!(refused.body.contains("spare.toml"), "{}", refused.body);
        assert!(definition.exists());

        std::fs::remove_file(&typo).expect("mend it");
        let refused = delete(MEMBER);
        assert_eq!(
            refused.status, 403,
            "it is somebody else's: {}",
            refused.body
        );
        assert!(definition.exists());

        std::fs::write(&definition, "tags = [\n").expect("leave a typo");
        assert_eq!(delete(MEMBER).status, 500);
        assert!(definition.exists());
        let answer = delete(None);
        assert_eq!(answer.status, 200, "{}", answer.body);
        assert!(!definition.exists());

        let _ = std::fs::remove_dir_all(store.config().root());
    }

    /// The knowledge fields are omit-to-keep for the same reason the tool checkboxes are: a save
    /// from a form that never rendered them must not cut the agent off from what it knows, or
    /// take away the memory somebody deliberately gave it.
    #[test]
    fn a_save_that_omits_the_knowledge_fields_keeps_them() {
        let store = scratch("knowledge");
        let with = serde_json::json!({
            "name": "solver", "backend": "pty:claude",
            "knowledge": ["global/runbooks", "agent:reviewer/memory"], "memory": true,
        });
        assert_eq!(
            save_agent(&store, with.to_string().as_bytes(), None).status,
            200
        );

        // A body from a form that never offered them.
        assert_eq!(save_agent(&store, &body(None, None), None).status, 200);
        let m = saved(&store);
        assert_eq!(m.knowledge, ["global/runbooks", "agent:reviewer/memory"]);
        assert!(m.memory);

        // …and stating them is how they are actually changed.
        let none = serde_json::json!({
            "name": "solver", "backend": "pty:claude", "knowledge": [], "memory": false,
        });
        assert_eq!(
            save_agent(&store, none.to_string().as_bytes(), None).status,
            200
        );
        let m = saved(&store);
        assert!(m.knowledge.is_empty());
        assert!(!m.memory);
    }

    /// The reason `POST /api/agents/spawn-rule` exists instead of routing the Allow button through
    /// `save_agent`: that endpoint takes `can_spawn` as the whole list, so a caller holding only a
    /// rule would drop all the others. This adds the rule and confirms `arguments` — and every other
    /// field — is untouched.
    #[test]
    fn set_spawn_rule_adds_a_rule_without_touching_arguments() {
        let store = scratch("spawn-rule-add");
        let with = serde_json::json!({
            "name": "caller", "backend": "pty:claude",
            "arguments": { "model": "opus" }, "tags": ["prod"],
        });
        assert_eq!(
            save_agent(&store, with.to_string().as_bytes(), None).status,
            200
        );

        let req = serde_json::json!({ "agent": "caller", "rule": "b", "add": true });
        let resp = set_spawn_rule(&store, req.to_string().as_bytes());
        assert_eq!(resp.status, 200);

        let m = store.get("caller").expect("get").expect("agent").manifest;
        assert_eq!(m.can_spawn, ["b"]);
        assert_eq!(
            m.arguments.get("model"),
            Some(&serde_json::Value::from("opus"))
        );
        assert_eq!(m.tags, ["prod"]);
    }

    /// Removing drops only the exact string — a pattern that happens to match the same name stays.
    #[test]
    fn set_spawn_rule_removes_only_an_exact_match() {
        let store = scratch("spawn-rule-remove");
        let with = serde_json::json!({
            "name": "caller", "backend": "pty:claude", "can_spawn": ["dr-*", "b"],
        });
        assert_eq!(
            save_agent(&store, with.to_string().as_bytes(), None).status,
            200
        );

        let req = serde_json::json!({ "agent": "caller", "rule": "b", "add": false });
        assert_eq!(
            set_spawn_rule(&store, req.to_string().as_bytes()).status,
            200
        );
        assert_eq!(
            store
                .get("caller")
                .expect("get")
                .expect("agent")
                .manifest
                .can_spawn,
            ["dr-*"]
        );
    }

    /// `AgentDto::can_spawn` carries each rule's own match count (ADI-MONO-114), computed with
    /// `adi_agents::spawn::allows` — the same matcher enforcement calls — so a glob's count in the
    /// editor is never a guess. Two `dr-*` workers and one unrelated agent: the glob matches two.
    #[test]
    fn agent_dto_carries_each_can_spawn_rules_current_match_count() {
        let store = scratch("can-spawn-matches");
        let with = serde_json::json!({
            "name": "caller", "backend": "pty:claude", "can_spawn": ["dr-*", "solo"],
        });
        assert_eq!(
            save_agent(&store, with.to_string().as_bytes(), None).status,
            200
        );
        for name in ["dr-1", "dr-2", "solo", "unrelated"] {
            assert_eq!(
                save_agent(
                    &store,
                    serde_json::json!({ "name": name, "backend": "pty:claude" })
                        .to_string()
                        .as_bytes(),
                    None,
                )
                .status,
                200
            );
        }

        let state = agents_state(&store).expect("state");
        let caller = state
            .agents
            .iter()
            .find(|a| a.name == "caller")
            .expect("caller");
        assert_eq!(
            caller.can_spawn,
            vec![
                CanSpawnRuleDto {
                    rule: "dr-*".into(),
                    matches: 2
                },
                CanSpawnRuleDto {
                    rule: "solo".into(),
                    matches: 1
                },
            ]
        );
    }

    /// `AgentDto::spawned_by` tells an exact-name rule (removable from this agent's own page) from
    /// one reached only through a pattern (which points at the caller's own page instead).
    #[test]
    fn agent_dto_marks_which_spawned_by_entries_are_removable_here() {
        let store = scratch("spawned-by-exact");
        for (name, can_spawn) in [
            ("a", serde_json::json!(["target"])),
            ("d", serde_json::json!(["targ*"])),
        ] {
            let with = serde_json::json!({ "name": name, "backend": "pty:claude", "can_spawn": can_spawn });
            assert_eq!(
                save_agent(&store, with.to_string().as_bytes(), None).status,
                200
            );
        }
        assert_eq!(
            save_agent(
                &store,
                serde_json::json!({ "name": "target", "backend": "pty:claude" })
                    .to_string()
                    .as_bytes(),
                None,
            )
            .status,
            200
        );

        let state = agents_state(&store).expect("state");
        let target = state
            .agents
            .iter()
            .find(|a| a.name == "target")
            .expect("target");
        let mut by = target.spawned_by.clone();
        by.sort_by(|a, b| a.caller.cmp(&b.caller));
        assert_eq!(
            by,
            vec![
                SpawnedByDto {
                    caller: "a".into(),
                    via: "target".into(),
                    exact: true
                },
                SpawnedByDto {
                    caller: "d".into(),
                    via: "targ*".into(),
                    exact: false
                },
            ]
        );
    }

    #[test]
    fn set_spawn_rule_rejects_a_blank_rule() {
        let store = scratch("spawn-rule-blank");
        let req = serde_json::json!({ "agent": "caller", "rule": "  ", "add": true });
        assert_eq!(
            set_spawn_rule(&store, req.to_string().as_bytes()).status,
            400
        );
    }

    #[test]
    fn set_spawn_rule_404s_on_an_unknown_agent() {
        let store = scratch("spawn-rule-missing");
        let req = serde_json::json!({ "agent": "ghost", "rule": "b", "add": true });
        assert_eq!(
            set_spawn_rule(&store, req.to_string().as_bytes()).status,
            404
        );
    }

    /// `GET /api/agents` state carries the "would have been refused" list the panel's Allow button
    /// reads (ADI-MONO-114) — this crate cannot seed a session directly (`Agents::sessions` is
    /// crate-private in `adi-agents`, and the grouping itself is covered there:
    /// `spawn_refusals_surfaces_a_launch_outside_the_callers_current_can_spawn`), so this only
    /// checks the field threads through and reads empty with nothing on record.
    #[test]
    fn agents_state_carries_an_empty_spawn_refusals_list_with_nothing_recorded() {
        let store = scratch("spawn-refusals-empty");
        assert_eq!(
            save_agent(&store, br#"{"name":"caller","backend":"pty:claude"}"#, None).status,
            200
        );
        assert!(
            agents_state(&store)
                .expect("state")
                .spawn_refusals
                .is_empty()
        );
    }

    /// `unattended` is omit-to-keep for the same reason `path` and `env` are: only the full agent
    /// editor offers the checkbox, and a save from the meta setup or the project panel must not
    /// quietly re-grant an agent the ability to stop and wait for somebody.
    #[test]
    fn a_save_that_omits_unattended_keeps_it() {
        let store = scratch("unattended");
        let on = serde_json::json!({
            "name": "solver", "backend": "pty:claude", "unattended": true,
        });
        assert_eq!(
            save_agent(&store, on.to_string().as_bytes(), None).status,
            200
        );
        assert!(saved(&store).unattended);

        // A body from a form that never offered it.
        assert_eq!(save_agent(&store, &body(None, None), None).status, 200);
        assert!(saved(&store).unattended, "still unattended");

        // …and stating it false is how it is actually turned off.
        let off = serde_json::json!({
            "name": "solver", "backend": "pty:claude", "unattended": false,
        });
        assert_eq!(
            save_agent(&store, off.to_string().as_bytes(), None).status,
            200
        );
        assert!(!saved(&store).unattended);
    }

    /// The code tools are switches a person sets in the agent editor: a save that states them
    /// sets them, each on its own, and a save that says nothing about them — every save from
    /// anywhere but that editor — leaves them exactly as they were.
    #[test]
    fn a_save_sets_each_code_tool_on_its_own_and_one_that_omits_them_keeps_them() {
        let store = scratch("code-tools");
        let save = |extra: serde_json::Value| {
            let mut request = serde_json::json!({ "name": "solver", "backend": "pty:claude" });
            for (key, value) in extra.as_object().expect("an object") {
                request[key] = value.clone();
            }
            assert_eq!(
                save_agent(&store, request.to_string().as_bytes(), None).status,
                200
            );
            let now = saved(&store);
            (now.pycode, now.tscode)
        };

        assert_eq!(
            save(serde_json::json!({})),
            (false, false),
            "off until somebody says so"
        );
        assert_eq!(
            save(serde_json::json!({ "tscode": true })),
            (false, true),
            "one without the other"
        );
        assert_eq!(
            save(serde_json::json!({ "pycode": true })),
            (true, true),
            "the other was not mentioned, so it stays"
        );
        assert_eq!(
            save(serde_json::json!({ "tags": ["x"] })),
            (true, true),
            "a save about something else keeps both"
        );
        assert_eq!(
            save(serde_json::json!({ "pycode": false })),
            (false, true),
            "and one can be taken away alone"
        );

        // …and the editor is told what it has, so the boxes it draws are the truth.
        let state: AgentsState = serde_json::from_str(&agents(&store).body).expect("json");
        let dto = state
            .agents
            .iter()
            .find(|a| a.name == "solver")
            .expect("listed");
        assert_eq!((dto.pycode, dto.tscode), (false, true));
        for name in ["pycode", "tscode"] {
            let field = state
                .form
                .fields
                .iter()
                .find(|f| f.name == name)
                .expect("a box to tick");
            assert_eq!(field.kind, AgentFormFieldKind::Checkbox);
            assert!(!field.run_override, "a run cannot grant itself a tool");
        }
    }

    /// Code-only is the editor's to set and nobody else's to lose: a language switches it on,
    /// an empty string switches it off, a save that does not mention it keeps it — and a language
    /// nobody has heard of is refused before anything is written, not stored as "off".
    #[test]
    fn a_save_sets_code_only_by_language_and_one_that_omits_it_keeps_it() {
        let store = scratch("code-only");
        let request = |extra: serde_json::Value| {
            let mut request = serde_json::json!({ "name": "solver", "backend": "pty:claude" });
            for (key, value) in extra.as_object().expect("an object") {
                request[key] = value.clone();
            }
            save_agent(&store, request.to_string().as_bytes(), None)
        };
        let save = |extra: serde_json::Value| {
            assert_eq!(request(extra).status, 200);
            saved(&store).code_only
        };

        assert_eq!(
            save(serde_json::json!({})),
            None,
            "off until somebody says so"
        );
        assert_eq!(
            save(serde_json::json!({ "code_only": "typescript" })),
            Some(CodeOnly::TypeScript)
        );
        assert_eq!(
            save(serde_json::json!({ "tags": ["x"] })),
            Some(CodeOnly::TypeScript),
            "a save about something else keeps it"
        );
        assert_eq!(
            save(serde_json::json!({ "code_only": "python" })),
            Some(CodeOnly::Python)
        );

        let refused = request(serde_json::json!({ "code_only": "ruby" }));
        assert_eq!(refused.status, 400, "{}", refused.body);
        assert!(
            refused.body.contains("typescript"),
            "it says what it could have been: {}",
            refused.body
        );
        assert_eq!(
            saved(&store).code_only,
            Some(CodeOnly::Python),
            "and nothing was written"
        );

        // The editor is told what the agent has, and offers the choice as one — not as a box.
        let state: AgentsState = serde_json::from_str(&agents(&store).body).expect("json");
        let dto = state
            .agents
            .iter()
            .find(|a| a.name == "solver")
            .expect("listed");
        assert_eq!(dto.code_only.as_deref(), Some("python"));
        let field = state
            .form
            .fields
            .iter()
            .find(|f| f.name == "code_only")
            .expect("a field");
        assert_eq!(field.kind, AgentFormFieldKind::Select);
        let values: Vec<&str> = field.options.iter().map(|o| o.value.as_str()).collect();
        assert_eq!(values, ["", "typescript", "python"]);
        assert!(
            !field.run_override,
            "a run cannot take its own tools away or hand them back"
        );

        assert_eq!(
            save(serde_json::json!({ "code_only": "" })),
            None,
            "empty is off, said out loud"
        );
        let state: AgentsState = serde_json::from_str(&agents(&store).body).expect("json");
        let dto = state
            .agents
            .iter()
            .find(|a| a.name == "solver")
            .expect("listed");
        assert_eq!(dto.code_only, None);
    }

    /// Tags, star, project and secrets are omit-to-keep for the same reason `unattended` is. The
    /// meta setup and the project panel do not offer them, so they used to be cleared by every save
    /// from those forms — and the project is not a label: it decides which database, secrets, and
    /// knowledge bases an agent's runs reach, so losing it moved the agent somewhere else.
    #[test]
    fn a_save_that_omits_the_filing_fields_keeps_them() {
        let store = scratch("filing");
        let full = serde_json::json!({
            "name": "solver", "backend": "pty:claude",
            "tags": ["bugbounty", "v2"], "starred": true, "project": "bugbounty",
            "secrets": [{ "project": null, "name": "VIRUSTOTAL_API" }],
        });
        assert_eq!(
            save_agent(&store, full.to_string().as_bytes(), None).status,
            200
        );

        // A body from a form that never offered any of them — the meta setup's shape.
        let partial = serde_json::json!({ "name": "solver", "backend": "pty:claude" });
        assert_eq!(
            save_agent(&store, partial.to_string().as_bytes(), None).status,
            200
        );
        let kept = saved(&store);
        assert_eq!(kept.tags, vec!["bugbounty", "v2"]);
        assert!(kept.starred);
        assert_eq!(kept.project.as_deref(), Some("bugbounty"));
        assert_eq!(kept.secrets.len(), 1, "its credentials survived the save");

        // Stating them is still how they are cleared — a blank project is how "global" is said.
        let cleared = serde_json::json!({
            "name": "solver", "backend": "pty:claude",
            "tags": [], "starred": false, "project": "", "secrets": [],
        });
        assert_eq!(
            save_agent(&store, cleared.to_string().as_bytes(), None).status,
            200
        );
        let now = saved(&store);
        assert!(now.tags.is_empty());
        assert!(!now.starred);
        assert_eq!(now.project, None);
        assert!(now.secrets.is_empty());
    }

    /// Answering into a conversation that is not there is a 404, not a turn: it is what a card
    /// left open in a second tab hits after the chat it belonged to was deleted, and starting a
    /// turn on the strength of a stale card would be the one outcome worse than saying so.
    ///
    /// The *settled-since* case — the question answered a second ago by somebody else — is the
    /// same 404 through the same path, and is pinned where the claim lives (`adi-agents`).
    #[test]
    fn answering_a_conversation_that_is_gone_is_a_404() {
        let store = scratch("answer-404");
        assert_eq!(
            save_agent(
                &store,
                serde_json::json!({ "name": "solver", "backend": "harness:adi" })
                    .to_string()
                    .as_bytes(),
                None,
            )
            .status,
            200
        );

        let answer = serde_json::json!({
            "name": "solver", "run_id": "1750000000000-0001", "replies": ["yes"],
        });
        assert_eq!(
            answer_run(&store, answer.to_string().as_bytes()).status,
            404
        );
    }

    /// The toggle is on by default, `POST /api/agents/auto-title` flips it, and the answer already
    /// carries the fresh value — the same round-trip contract as the run limit beside it.
    #[test]
    fn auto_title_defaults_on_and_the_toggle_answers_with_the_fresh_state() {
        let store = scratch("auto-title");
        assert!(agents_state(&store).expect("state").auto_title_enabled);

        let off = set_auto_title(&store, br#"{"enabled":false}"#);
        assert_eq!(off.status, 200);
        let state: AgentsState = serde_json::from_str(&off.body).expect("json");
        assert!(!state.auto_title_enabled);
        assert!(!store.auto_title_enabled(), "the store itself agrees");

        let on = set_auto_title(&store, br#"{"enabled":true}"#);
        assert_eq!(on.status, 200);
        let state: AgentsState = serde_json::from_str(&on.body).expect("json");
        assert!(state.auto_title_enabled);

        assert_eq!(set_auto_title(&store, b"not json").status, 400);
    }

    /// Starring answers with the listing that already has the mark on it. That is the whole contract
    /// the rail leans on: the row settles into its new band from this reply, without a second
    /// round-trip and without waiting for the socket's next tick.
    #[test]
    fn starring_a_run_answers_with_the_history_already_marked() {
        let store = scratch("star");
        assert_eq!(
            save_agent(
                &store,
                serde_json::json!({ "name": "solver", "backend": "harness:adi" })
                    .to_string()
                    .as_bytes(),
                None,
            )
            .status,
            200
        );
        let sessions =
            adi_agents::store::SessionStore::new(store.config().module("sessions").dir());
        let run = sessions
            .create(
                "solver",
                adi_agents::Backend::from("harness:adi"),
                "/tmp",
                "go",
            )
            .expect("create")
            .id;

        let starred = |on: bool| {
            let body = serde_json::json!({ "name": "solver", "run_id": run, "starred": on });
            let response = star_run(&store, body.to_string().as_bytes());
            assert_eq!(response.status, 200);
            let runs: AgentRuns = serde_json::from_str(&response.body).expect("json");
            runs.runs
                .iter()
                .find(|r| r.run_id == run)
                .expect("the run is still listed")
                .starred
        };

        assert!(starred(true), "the reply already carries the mark");
        assert!(!starred(false), "and carries its removal");

        // A run that is not there is a no-op, not an error — the same contract as hiding, so a
        // click from a tab whose chat has since been deleted settles quietly.
        let stale = serde_json::json!({
            "name": "solver", "run_id": "1750000000000-0001", "starred": true,
        });
        assert_eq!(star_run(&store, stale.to_string().as_bytes()).status, 200);
        // An unknown agent is still a 404, and a body missing `run_id` is still a 400.
        let unknown = serde_json::json!({ "name": "nobody", "run_id": "x", "starred": true });
        assert_eq!(star_run(&store, unknown.to_string().as_bytes()).status, 404);
        assert_eq!(star_run(&store, b"{}").status, 400);

        let _ = std::fs::remove_dir_all(store.config().root());
    }

    /// Renaming answers with the listing already carrying the new title, and a blank title clears it
    /// back to `None` rather than setting it to the empty string — the same round-trip contract as
    /// starring, and the reason a second rename with nothing typed is how a reader undoes the first.
    #[test]
    fn renaming_a_run_answers_with_the_history_already_retitled() {
        let store = scratch("rename");
        assert_eq!(
            save_agent(
                &store,
                serde_json::json!({ "name": "solver", "backend": "harness:adi" })
                    .to_string()
                    .as_bytes(),
                None,
            )
            .status,
            200
        );
        let sessions =
            adi_agents::store::SessionStore::new(store.config().module("sessions").dir());
        let run = sessions
            .create(
                "solver",
                adi_agents::Backend::from("harness:adi"),
                "/tmp",
                "go",
            )
            .expect("create")
            .id;

        let renamed = |title: &str| {
            let body = serde_json::json!({ "name": "solver", "run_id": run, "title": title });
            let response = rename_run(&store, body.to_string().as_bytes());
            assert_eq!(response.status, 200);
            let runs: AgentRuns = serde_json::from_str(&response.body).expect("json");
            runs.runs
                .iter()
                .find(|r| r.run_id == run)
                .expect("the run is still listed")
                .title
                .clone()
        };

        assert_eq!(renamed("Weekly report"), Some("Weekly report".to_string()));
        assert_eq!(
            renamed(""),
            None,
            "a blank title clears it back to the default"
        );

        // A run that is not there is a no-op, not an error — the same contract as starring.
        let stale = serde_json::json!({
            "name": "solver", "run_id": "1750000000000-0001", "title": "x",
        });
        assert_eq!(rename_run(&store, stale.to_string().as_bytes()).status, 200);
        // An unknown agent is still a 404, and a body missing `run_id` is still a 400.
        let unknown = serde_json::json!({ "name": "nobody", "run_id": "x", "title": "x" });
        assert_eq!(
            rename_run(&store, unknown.to_string().as_bytes()).status,
            404
        );
        assert_eq!(rename_run(&store, b"{}").status, 400);

        // Agent self-rename sets `agent_title` without clobbering a user's custom name; clearing
        // the user's custom name falls back to `agent_title`.
        assert!(
            store
                .set_run_agent_title("solver", &run, Some("Agent draft"))
                .expect("set agent title")
        );
        let listed = || {
            let resp = agent_runs(&store, br#"{"name":"solver"}"#);
            assert_eq!(resp.status, 200);
            let runs: AgentRuns = serde_json::from_str(&resp.body).expect("json");
            runs.runs
                .into_iter()
                .find(|r| r.run_id == run)
                .expect("run")
        };
        let row = listed();
        assert_eq!(row.title.as_deref(), Some("Agent draft"));
        assert_eq!(row.agent_title.as_deref(), Some("Agent draft"));

        assert_eq!(renamed("User pinned"), Some("User pinned".to_string()));
        assert!(
            store
                .set_run_agent_title("solver", &run, Some("Agent updated"))
                .expect("update agent title")
        );
        let row = listed();
        assert_eq!(row.title.as_deref(), Some("User pinned"));
        assert_eq!(row.agent_title.as_deref(), Some("Agent updated"));

        assert_eq!(
            renamed(""),
            Some("Agent updated".to_string()),
            "clearing the user custom title reveals the agent title"
        );

        let _ = std::fs::remove_dir_all(store.config().root());
    }

    /// The listing carries what a conversation is waiting on, and dropping one answers with the
    /// remainder.
    ///
    /// The point of the first half is that nothing had to ask for it: a run that stopped with a
    /// wake registered reads as `running: false` everywhere else, which is the one thing it is not,
    /// and the rail has only the listing to tell the difference from.
    #[test]
    fn a_run_listing_says_what_each_conversation_is_waiting_on() {
        let store = scratch("awaits");
        assert_eq!(
            save_agent(
                &store,
                serde_json::json!({ "name": "solver", "backend": "harness:adi" })
                    .to_string()
                    .as_bytes(),
                None,
            )
            .status,
            200
        );
        let sessions =
            adi_agents::store::SessionStore::new(store.config().module("sessions").dir());
        let run = sessions
            .create(
                "solver",
                adi_agents::Backend::from("harness:adi"),
                "/tmp",
                "go",
            )
            .expect("create")
            .id;

        // Registered the way launching an agent registers one on its caller's behalf: the finish
        // event, filtered down to the one run, so a stranger's ending is not read as its own.
        let pending = adi_agents::awaits::Awaits::with_config(store.config().clone());
        let registered = adi_agents::awaits::register(
            &pending,
            "solver",
            &run,
            &adi_agents::awaits::Request {
                note: "the parser build I launched".to_string(),
                events: vec![AgentRunFinished::NAME.to_string()],
                when: [("run_id".to_string(), "1750000000000-0002".to_string())]
                    .into_iter()
                    .collect(),
                ..adi_agents::awaits::Request::default()
            },
        )
        .expect("register");

        let listed = |body: &serde_json::Value| -> Vec<crate::types::AgentAwait> {
            let response = agent_runs(&store, body.to_string().as_bytes());
            assert_eq!(response.status, 200);
            let runs: AgentRuns = serde_json::from_str(&response.body).expect("json");
            runs.runs
                .into_iter()
                .find(|r| r.run_id == run)
                .expect("the run is listed")
                .awaits
        };
        let body = serde_json::json!({ "name": "solver" });
        let carried = listed(&body);
        assert_eq!(carried.len(), 1, "the listing carries the pending wake");
        assert_eq!(carried[0].id, registered.id);
        assert_eq!(carried[0].note, "the parser build I launched");
        assert!(
            carried[0].summary.contains("run_id=1750000000000-0002"),
            "the summary is the store's own sentence, filter included: {}",
            carried[0].summary,
        );

        // Scoped to the conversation that owns it: naming the right id from the wrong chat is a
        // refusal, not a cancellation — an id travels in plain text, and every await in the store
        // is one directory apart.
        let elsewhere = serde_json::json!({
            "name": "solver", "run_id": "1750000000000-0009", "id": registered.id,
        });
        assert_ne!(
            ignore_await(&store, elsewhere.to_string().as_bytes()).status,
            200,
            "another conversation cannot drop this wake",
        );
        assert_eq!(listed(&body).len(), 1, "and it is still pending");

        // …and from its own conversation it goes, with the remainder for an answer.
        let mine = serde_json::json!({ "name": "solver", "run_id": run, "id": registered.id });
        let response = ignore_await(&store, mine.to_string().as_bytes());
        assert_eq!(response.status, 200);
        let left: crate::types::AgentAwaits = serde_json::from_str(&response.body).expect("json");
        assert!(left.awaits.is_empty(), "nothing is left to wait on");
        assert!(listed(&body).is_empty(), "and the listing agrees");

        // A body missing the pair that names a conversation is a 400, not a 404 on an id.
        assert_eq!(ignore_await(&store, b"{}").status, 400);

        let _ = std::fs::remove_dir_all(store.config().root());
    }

    #[test]
    fn agent_await_carries_target_title_and_last_action_for_watched_runs() {
        let store = scratch("await-target");
        for name in ["parent", "child"] {
            assert_eq!(
                save_agent(
                    &store,
                    serde_json::json!({ "name": name, "backend": "harness:adi" })
                        .to_string()
                        .as_bytes(),
                    None,
                )
                .status,
                200
            );
        }
        let sessions =
            adi_agents::store::SessionStore::new(store.config().module("sessions").dir());
        let parent_run = sessions
            .create(
                "parent",
                adi_agents::Backend::from("harness:adi"),
                "/tmp",
                "coordinate",
            )
            .expect("create parent")
            .id;
        let child_run = sessions
            .create(
                "child",
                adi_agents::Backend::from("harness:adi"),
                "/tmp",
                "Audit Gitaly git transport",
            )
            .expect("create child")
            .id;
        sessions
            .append_turn(
                "child",
                &child_run,
                adi_agents::store::user_turn("Audit Gitaly git transport"),
            )
            .expect("user turn");
        sessions
            .append_turn(
                "child",
                &child_run,
                adi_agents::store::Turn {
                    role: "assistant".to_string(),
                    text: String::new(),
                    at: 1,
                    steps: vec![adi_agents::progress::Step::Tool {
                        name: "PyCode".to_string(),
                        input: String::new(),
                        status: adi_agents::progress::ToolStatus::Ok,
                        output: String::new(),
                    }],
                    ..adi_agents::store::user_turn("")
                },
            )
            .expect("assistant turn");
        sessions
            .set_agent_title("child", &child_run, Some("R07 Gitaly escape"))
            .expect("agent title");
        store
            .push_event(
                "child",
                &child_run,
                "Replaying git-am".to_string(),
                "session.status",
                serde_json::json!({ "status": "Replaying git-am" }),
            )
            .expect("push status");

        let pending = adi_agents::awaits::Awaits::with_config(store.config().clone());
        adi_agents::awaits::register(
            &pending,
            "parent",
            &parent_run,
            &adi_agents::awaits::Request {
                note: "child finished".to_string(),
                events: vec![AgentRunFinished::NAME.to_string()],
                when: [
                    ("agent".to_string(), "child".to_string()),
                    ("run_id".to_string(), child_run.clone()),
                ]
                .into_iter()
                .collect(),
                ..adi_agents::awaits::Request::default()
            },
        )
        .expect("register");

        let peek_resp = peek_run(
            &store,
            serde_json::json!({ "name": "parent", "run_id": parent_run, "fold": true })
                .to_string()
                .as_bytes(),
        );
        assert_eq!(peek_resp.status, 200);
        let peek: AgentPeek = serde_json::from_str(&peek_resp.body).expect("peek json");
        assert_eq!(peek.awaits.len(), 1);
        assert_eq!(
            peek.awaits[0].target_title.as_deref(),
            Some("R07 Gitaly escape")
        );
        assert_eq!(
            peek.awaits[0].target_last_action.as_deref(),
            Some("Replaying git-am")
        );

        let _ = std::fs::remove_dir_all(store.config().root());
    }

    /// A malformed body is answered in the shape it should have had, not with a bare 400.
    #[test]
    fn a_malformed_answer_body_says_what_it_wanted() {
        let store = scratch("answer-400");
        let response = answer_run(&store, b"{}");
        assert_eq!(response.status, 400);
    }

    /// The inbox is one query over every agent, and empty is the ordinary answer.
    #[test]
    fn the_question_inbox_answers_even_with_nothing_in_it() {
        let store = scratch("inbox");
        let response = pending_questions(&store);
        assert_eq!(response.status, 200);
        let body: PendingAsks = serde_json::from_str(&response.body).expect("json");
        assert!(body.asks.is_empty());
    }

    /// A blank line left in the form's textarea must not reach the run as an empty `PATH` entry —
    /// on unix an empty dir in `PATH` means the *current* directory, which is not what was asked
    /// for and is worth keeping out of an agent's runs.
    #[test]
    fn blank_entries_are_dropped_before_they_are_stored() {
        let store = scratch("blank");
        let body = serde_json::json!({
            "name": "solver",
            "backend": "pty:claude",
            "path": ["  ", "~/node22/bin", ""],
            "env": { "  ": "ignored", "NODE_ENV": "dev" },
        });
        assert_eq!(
            save_agent(&store, body.to_string().as_bytes(), None).status,
            200
        );

        let m = saved(&store);
        assert_eq!(m.path, vec!["~/node22/bin".to_string()]);
        assert_eq!(m.env.keys().collect::<Vec<_>>(), vec!["NODE_ENV"]);
    }

    /// Whether the schema shows `name` for this backend/provider — the same rule the client
    /// renders by, restated here so a preset that names a field nobody would see fails the test
    /// rather than the setup page.
    fn field_applies(spec: &AgentFormSpec, name: &str, backend: &str, provider: &str) -> bool {
        spec.fields.iter().any(|f| {
            f.name == name
                && (f.backend_ids.is_empty() && f.executors.is_empty() && f.providers.is_empty()
                    || f.backend_ids.iter().any(|id| id == backend)
                    || f.executors
                        .iter()
                        .any(|e| Some(e.as_str()) == backend.split(':').next())
                    || (backend == ADI_HARNESS && f.providers.iter().any(|p| p == provider)))
        })
    }

    /// A preset is a promise about the schema: the backend it names is selectable, and every field
    /// it asks for or pins is one the client can actually render for that backend. Nothing in the
    /// wizard checks this at runtime — a stale name would simply render nothing and save nothing.
    #[test]
    fn every_preset_names_a_real_backend_and_real_fields() {
        let spec = agent_form_spec();
        assert!(!spec.presets.is_empty());

        for preset in &spec.presets {
            if preset.manual {
                // The manual preset pins nothing and asks nothing: it *is* the whole schema.
                assert!(preset.backend.is_empty(), "{}", preset.id);
                assert!(preset.fields.is_empty(), "{}", preset.id);
                continue;
            }
            assert!(
                spec.backends.iter().any(|b| b.id == preset.backend),
                "preset {} names unknown backend {}",
                preset.id,
                preset.backend
            );
            let provider = preset
                .arguments
                .get("provider")
                .cloned()
                .unwrap_or_default();
            for name in preset.fields.iter().chain(preset.arguments.keys()) {
                assert!(
                    field_applies(&spec, name, &preset.backend, &provider),
                    "preset {} names field {name}, which does not apply to {}",
                    preset.id,
                    preset.backend
                );
            }
        }
    }

    /// The two named ways in, and what each is for: a Claude login that needs no key, and a key
    /// that needs no login. Both are load-bearing — the wizard reads `secret.required` to decide
    /// whether it may save with the box left empty.
    #[test]
    fn the_named_presets_ask_for_the_credential_they_actually_need() {
        let spec = agent_form_spec();
        let preset = |id: &str| {
            spec.presets
                .iter()
                .find(|p| p.id == id)
                .unwrap_or_else(|| panic!("no {id} preset"))
                .clone()
        };

        let claude = preset("claude-sdk");
        assert_eq!(claude.backend, "harness:claude-sdk");
        let key = claude.secret.expect("an API key is offered");
        assert_eq!(key.env, "ANTHROPIC_API_KEY");
        assert!(!key.required, "the CLI login is the other way in");

        let antigravity = preset("antigravity");
        assert_eq!(antigravity.backend, "process:antigravity");
        assert_eq!(
            antigravity.arguments.get("mode").map(String::as_str),
            Some("auto")
        );
        assert!(antigravity.fields.iter().any(|f| f == "model"));
        assert!(antigravity.fields.iter().any(|f| f == "mode"));
        let key = antigravity.secret.expect("a Gemini API key is offered");
        assert_eq!(key.env, "GEMINI_API_KEY");
        assert!(!key.required, "the agy Google login is the other way in");

        let kimi = preset("kimi");
        assert_eq!(kimi.backend, ADI_HARNESS);
        assert_eq!(
            kimi.arguments.get("provider").map(String::as_str),
            Some("monshoot")
        );
        // The loop refuses to start without a model, so the preset arrives with one — in the box,
        // where it can still be changed.
        assert!(kimi.arguments.contains_key("model"), "{:?}", kimi.arguments);
        assert!(
            kimi.fields.iter().any(|f| f == "model"),
            "{:?}",
            kimi.fields
        );
        let key = kimi.secret.expect("an API key is required");
        assert_eq!(key.env, "MOONSHOT_API_KEY");
        assert!(key.required, "there is no login for this one");

        // The GLM route is the Kimi route with a different provider behind it.
        let glm = preset("glm");
        assert_eq!(glm.backend, ADI_HARNESS);
        assert_eq!(
            glm.arguments.get("provider").map(String::as_str),
            Some("zai")
        );
        assert!(glm.arguments.contains_key("model"), "{:?}", glm.arguments);
        assert!(glm.fields.iter().any(|f| f == "model"), "{:?}", glm.fields);
        let key = glm.secret.expect("an API key is required");
        assert_eq!(key.env, "Z_AI_API_KEY");
        assert!(key.required, "there is no login for this one");
    }

    /// One agent's listing, with its sessions' timestamps stated — enough of an [`AgentRuns`] for
    /// the cut, which reads nothing else.
    fn listing(name: &str, when: &[u64]) -> AgentRuns {
        AgentRuns {
            name: name.to_string(),
            interactive: false,
            answerable: true,
            // The cut never reads these; a conversational backend's profile is stated so the
            // fixture is a listing the client would actually be sent.
            caps: AgentCapabilities {
                interactive: false,
                history: true,
                answerable: true,
                live_text: false,
                tool_steps: true,
                thinking: true,
                metrics: true,
                asks: true,
                images: true,
                rewind: true,
                batches: true,
            },
            runs: when
                .iter()
                .map(|&at| AgentRunInfo {
                    run_id: format!("{name}-{at}"),
                    caps: None,
                    started_at: at,
                    last_activity: at,
                    message: String::new(),
                    title: None,
                    agent_title: None,
                    running: false,
                    state: Some(RunState::Finished),
                    hidden: false,
                    starred: false,
                    launched_by: String::new(),
                    overrides: String::new(),
                    pending_question: None,
                    awaits: Vec::new(),
                    outcome: None,
                })
                .collect(),
        }
    }

    /// `group_limit` pages each project on its own: a project whose sessions are all older than the
    /// busy one's still shows its newest few, `total` says what each holds before the cut, and a
    /// project's own `group_more` widens it alone.
    #[test]
    fn project_groups_page_each_project_on_its_own() {
        let filed = |name: &str, project: Option<&str>| StoredAgent {
            name: name.to_string(),
            manifest: StoredAgentManifest {
                project: project.map(str::to_string),
                ..Default::default()
            },
        };
        let agents = vec![filed("busy", Some("hot")), filed("old", Some("cold"))];
        let runs = vec![
            listing("busy", &[900, 800, 700, 600, 500]),
            listing("old", &[50, 40, 30, 20]),
        ];
        let names = BTreeMap::new();

        let (cut, groups) = project_groups(
            &agents,
            runs.clone(),
            &names,
            Some(3),
            &BTreeMap::new(),
            Some(3),
        );
        assert_eq!(
            kept(&cut),
            [
                "old-50", "old-40", "old-30", "busy-900", "busy-800", "busy-700"
            ],
            "three of each, not the three newest overall",
        );
        let totals: Vec<(&str, usize)> =
            groups.iter().map(|g| (g.label.as_str(), g.total)).collect();
        assert_eq!(totals, [("cold", 4), ("hot", 5)]);

        let more: BTreeMap<String, usize> = [("cold".to_string(), 10)].into_iter().collect();
        let (cut, _) = project_groups(&agents, runs, &names, Some(3), &more, None);
        assert_eq!(cut.iter().map(|a| a.runs.len()).collect::<Vec<_>>(), [4, 3]);
    }

    /// The query: `group=project` only, `group_more` read as `<key>:<n>` pairs, a malformed pair
    /// dropped rather than failing the request.
    #[test]
    fn project_grouping_parses_its_query() {
        let projects = adi_projects::Projects::with_config(scratch("grouping").config().clone());
        assert!(ProjectGrouping::from_query(&projects, Some("machine"), None, None).is_none());
        let g = ProjectGrouping::from_query(
            &projects,
            Some("project"),
            Some("3"),
            Some("adi:10,~:20,junk,x:y"),
        )
        .expect("grouped");
        assert_eq!(g.kind, RunGroupKind::Project);
        assert_eq!(g.per_group, Some(3));
        assert_eq!(
            g.more.into_iter().collect::<Vec<_>>(),
            [("adi".to_string(), 10), ("~".to_string(), 20)]
        );

        let a = ProjectGrouping::from_query(
            &projects,
            Some("agent"),
            Some("5"),
            Some("support:5,devops:10"),
        )
        .expect("agent grouped");
        assert_eq!(a.kind, RunGroupKind::Agent);
        assert_eq!(a.per_group, Some(5));
        assert_eq!(
            a.more.into_iter().collect::<Vec<_>>(),
            [("devops".to_string(), 10), ("support".to_string(), 5)]
        );
    }

    /// `?group=agent`: each agent gets its own newest page and pre-cut total, and `group_more`
    /// widens only the named agent without affecting siblings.
    #[test]
    fn agent_groups_page_each_agent_independently() {
        let runs = vec![
            listing("busy", &[900, 800, 700, 600, 500, 400]),
            listing("quiet", &[50, 40, 30, 20]),
        ];

        let (cut, groups) = agent_groups(runs.clone(), Some(2), &BTreeMap::new(), Some(2));
        assert_eq!(
            kept(&cut),
            ["busy-900", "busy-800", "quiet-50", "quiet-40"],
            "two newest per agent, even when quiet is older than busy",
        );
        let summary: Vec<(Option<&str>, &str, usize)> = groups
            .iter()
            .map(|g| (g.agent.as_deref(), g.label.as_str(), g.total))
            .collect();
        assert_eq!(
            summary,
            [(Some("busy"), "busy", 6), (Some("quiet"), "quiet", 4)]
        );

        let more: BTreeMap<String, usize> = [("quiet".to_string(), 2)].into_iter().collect();
        let (cut, _) = agent_groups(runs, Some(2), &more, None);
        assert_eq!(
            cut.iter()
                .map(|a| (a.name.as_str(), a.runs.len()))
                .collect::<Vec<_>>(),
            [("busy", 2), ("quiet", 4)]
        );
    }

    /// `?group=project`: projects by display name, a project no longer registered under its bare
    /// id, "No project" last whatever it sorts as — and an agent with nothing left on the page
    /// draws no band at all.
    #[test]
    fn project_groups_order_by_name_and_put_no_project_last() {
        let filed = |name: &str, project: Option<&str>| StoredAgent {
            name: name.to_string(),
            manifest: StoredAgentManifest {
                project: project.map(str::to_string),
                ..Default::default()
            },
        };
        let agents = vec![
            filed("root", None),
            filed("web", Some("p-web")),
            filed("api", Some("p-api")),
            filed("api-2", Some("p-api")),
            filed("ghost", Some("gone")),
            filed("idle", Some("p-idle")),
        ];
        let runs = vec![
            listing("root", &[1]),
            listing("web", &[2]),
            listing("api", &[3]),
            listing("api-2", &[4]),
            listing("ghost", &[5]),
            listing("idle", &[]),
        ];
        let names: BTreeMap<String, String> = [
            ("p-web", "Website"),
            ("p-api", "backend"),
            ("p-idle", "Idle"),
        ]
        .into_iter()
        .map(|(id, name)| (id.to_string(), name.to_string()))
        .collect();

        let (_, groups) = project_groups(&agents, runs, &names, None, &BTreeMap::new(), None);
        let seen: Vec<(&str, Vec<&str>)> = groups
            .iter()
            .map(|g| {
                (
                    g.label.as_str(),
                    g.agents.iter().map(String::as_str).collect(),
                )
            })
            .collect();
        assert_eq!(
            seen,
            [
                ("backend", vec!["api", "api-2"]),
                ("gone", vec!["ghost"]),
                ("Website", vec!["web"]),
                ("No project", vec!["root"]),
            ]
        );
    }

    fn kept(agents: &[AgentRuns]) -> Vec<&str> {
        agents
            .iter()
            .flat_map(|a| a.runs.iter().map(|r| r.run_id.as_str()))
            .collect()
    }

    /// The page is the newest N sessions *of the whole fleet*, not N of each agent's — which is
    /// what the rail shows, one flat list newest first.
    #[test]
    fn the_page_is_the_newest_sessions_across_every_agent() {
        let agents = vec![listing("busy", &[90, 80, 70]), listing("quiet", &[100, 10])];

        let page = newest(agents, 3);

        assert_eq!(kept(&page), ["busy-90", "busy-80", "quiet-100"]);
    }

    /// Every agent survives the cut even when none of its sessions did: the client reads each
    /// agent's `caps` off this same listing, and an interactive one contributes a rail row while
    /// having no runs at all.
    #[test]
    fn an_agent_cut_down_to_nothing_is_still_listed() {
        let agents = vec![listing("old", &[1, 2]), listing("new", &[900])];

        let page = newest(agents, 1);

        assert_eq!(
            page.iter().map(|a| a.name.as_str()).collect::<Vec<_>>(),
            ["old", "new"]
        );
        assert_eq!(kept(&page), ["new-900"]);
    }

    /// The two bands that are inboxes rather than history survive any page. A question asked
    /// months ago and never answered is precisely the row a person still needs to see, and paging
    /// is the one thing that would have taken it away without saying so.
    #[test]
    fn a_waiting_or_running_session_outlives_the_page() {
        let mut agents = vec![listing("solver", &[500, 400, 3, 2, 1])];
        agents[0].runs[4].pending_question = Some(AgentAsk {
            id: "q1".to_string(),
            asked_at: 1,
            note: String::new(),
            questions: Vec::new(),
            deadline: None,
            headline: "which branch?".to_string(),
        });
        agents[0].runs[3].running = true;

        let page = newest(agents, 2);

        assert_eq!(
            kept(&page),
            ["solver-500", "solver-400", "solver-2", "solver-1"],
            "the page is the newest two; the live and the asking ride free"
        );
    }

    /// A star is the third thing that rides free, and the only one a person sets by hand. Starring
    /// an old conversation and then finding it gone from the rail anyway would answer the mark with
    /// exactly the disappearance it was made to prevent.
    #[test]
    fn a_starred_session_outlives_the_page() {
        let mut agents = vec![listing("solver", &[500, 400, 3, 2, 1])];
        agents[0].runs[4].starred = true;

        let page = newest(agents, 2);

        assert_eq!(
            kept(&page),
            ["solver-500", "solver-400", "solver-1"],
            "the page is the newest two; the starred one rides free",
        );
    }

    /// A limit no smaller than the index is not a cut — the whole thing comes back untouched,
    /// which is what a rail that has loaded everything keeps asking for.
    #[test]
    fn a_limit_wider_than_the_index_keeps_all_of_it() {
        let agents = vec![listing("a", &[3, 2]), listing("b", &[1])];

        assert_eq!(kept(&newest(agents.clone(), 3)), ["a-3", "a-2", "b-1"]);
        assert_eq!(kept(&newest(agents, 500)), ["a-3", "a-2", "b-1"]);
    }

    /// The answer says how many there were to choose from, not how many it carries — that
    /// difference is the whole of what tells the rail there is another page behind this one.
    #[test]
    fn the_total_counts_past_the_limit() {
        let store = scratch("page");
        for name in ["solver", "looper"] {
            let save = serde_json::json!({ "name": name, "backend": "harness:adi" });
            assert_eq!(
                save_agent(&store, save.to_string().as_bytes(), None).status,
                200
            );
        }
        let sessions =
            adi_agents::store::SessionStore::new(store.config().module("sessions").dir());
        for i in 0..5 {
            let agent = if i % 2 == 0 { "solver" } else { "looper" };
            sessions
                .create(
                    agent,
                    adi_agents::Backend::from("harness:adi"),
                    "/tmp",
                    "go",
                )
                .expect("open a session");
        }

        let Response { status, body } = all_agent_runs(&store, Some(2), None, None, None, None);
        assert_eq!(status, 200);
        let page: AllAgentRuns = serde_json::from_str(&body).expect("an index");
        assert_eq!(page.total, 5, "what exists, not what was sent");
        assert_eq!(page.agents.iter().map(|a| a.runs.len()).sum::<usize>(), 2);

        // And no limit is the whole history, for the pages that read all of it.
        let Response { body, .. } = all_agent_runs(&store, None, None, None, None, None);
        let all: AllAgentRuns = serde_json::from_str(&body).expect("an index");
        assert_eq!(all.total, 5);
        assert_eq!(all.agents.iter().map(|a| a.runs.len()).sum::<usize>(), 5);
    }

    /// A hidden run stays out of `?hidden=false` (the rail's main listing) unless it is asking a
    /// question nobody has answered — the one case a hidden run must not vanish from view, because
    /// nothing else shows it. `?hidden=true` (the Hidden band) is the mirror: hidden runs, minus
    /// that same asking one, which the main listing already carries.
    #[test]
    fn hidden_narrows_the_listing_but_never_drops_a_pending_question() {
        let mut agents = vec![listing("solver", &[300, 200, 100])];
        agents[0].runs[1].hidden = true; // solver-200
        agents[0].runs[2].hidden = true; // solver-100, and it is asking
        agents[0].runs[2].pending_question = Some(AgentAsk {
            id: "q1".to_string(),
            asked_at: 1,
            note: String::new(),
            questions: Vec::new(),
            deadline: None,
            headline: "which branch?".to_string(),
        });

        let visible = filter_by_hidden(agents.clone(), false);
        assert_eq!(
            kept(&visible),
            ["solver-300", "solver-100"],
            "hidden and quiet stays out; hidden and asking stays in",
        );

        let hidden_band = filter_by_hidden(agents, true);
        assert_eq!(
            kept(&hidden_band),
            ["solver-200"],
            "the asking one is already in the main listing and must not draw twice",
        );
    }

    /// The rail's "All / Only starred / Only started any user / Only started by me" box, moved
    /// server-side. `Mine` keeps the runs any person started; `Me` keeps the caller's own runs;
    /// `Starred` keeps the runs of a starred agent — and a pending question does not bypass any of
    /// those narrowings.
    #[test]
    fn filter_narrows_by_launcher_or_star_even_with_pending_question() {
        let mut agents = vec![
            listing("solver", &[500, 400, 300]),
            listing("looper", &[200, 100]),
        ];
        // solver-500 a person started; solver-400 a subagent did and it is asking; the rest are
        // ordinary agent- or automation-launched runs, and one is unattributed.
        agents[0].runs[0].launched_by = "human".to_string();
        agents[0].runs[1].launched_by = "agent:planner".to_string();
        agents[0].runs[1].pending_question = Some(AgentAsk {
            id: "q1".to_string(),
            asked_at: 1,
            note: String::new(),
            questions: Vec::new(),
            deadline: None,
            headline: "which branch?".to_string(),
        });
        agents[0].runs[2].launched_by = "agent:planner".to_string();
        agents[1].runs[0].launched_by = "automation".to_string();
        agents[1].runs[1].launched_by = String::new(); // unattributed is deliberately not a person

        let starred: std::collections::HashSet<&str> = ["looper"].into_iter().collect();

        let local = adi_agents::launcher::HumanCaller {
            is_remote: false,
            user: None,
            machine: None,
        };
        let mine = filter_by_run(agents.clone(), RunFilter::Mine, &starred, &[local]);
        assert_eq!(
            kept(&mine),
            ["solver-500"],
            "only what a person launched; a subagent run with a pending question stays out",
        );

        let me = filter_by_run(agents.clone(), RunFilter::Me, &starred, &[local]);
        assert_eq!(
            kept(&me),
            ["solver-500"],
            "only what the caller launched; a subagent run with a pending question stays out",
        );

        let starred_only = filter_by_run(agents.clone(), RunFilter::Starred, &starred, &[local]);
        assert_eq!(
            kept(&starred_only),
            ["looper-200", "looper-100"],
            "only runs of starred agents; a pending question on an unstarred agent stays out",
        );

        // `matches_run_filter_one` (used by `activeThreads`) enforces the same rule.
        let asking_subagent = &agents[0].runs[1];
        for filter in [RunFilter::Mine, RunFilter::Me, RunFilter::Starred] {
            assert!(
                !matches_run_filter_one(
                    asking_subagent,
                    "solver",
                    Some(filter),
                    &starred,
                    &[local]
                ),
                "matches_run_filter_one must not let a pending question bypass {filter:?}",
            );
        }
    }

    /// `Me` is `Mine` narrowed to the one name that matches whoever is asking — a named run of
    /// somebody else's does not count, and neither does an unnamed local launch once somebody is
    /// asking under a name of their own.
    #[test]
    fn me_narrows_mine_to_the_asking_identity() {
        let mut agents = vec![listing("solver", &[500, 450, 400, 300])];
        agents[0].runs[0].launched_by = "human:igor@igors-mac".to_string();
        agents[0].runs[1].launched_by = "human:igor@slavas-box".to_string();
        agents[0].runs[2].launched_by = "human:pat".to_string();
        agents[0].runs[3].launched_by = "human".to_string(); // a local, unnamed launch

        let no_star = std::collections::HashSet::new();

        let as_igor = filter_by_run(
            agents.clone(),
            RunFilter::Me,
            &no_star,
            &[adi_agents::launcher::HumanCaller {
                is_remote: true,
                user: Some("igor"),
                machine: Some("igors-mac"),
            }],
        );
        assert_eq!(
            kept(&as_igor),
            ["solver-500"],
            "only the run matching both username and originating peer machine"
        );

        let as_nobody = filter_by_run(
            agents,
            RunFilter::Me,
            &no_star,
            &[adi_agents::launcher::HumanCaller {
                is_remote: false,
                user: None,
                machine: None,
            }],
        );
        assert_eq!(
            kept(&as_nobody),
            ["solver-300"],
            "asked locally, only the unnamed launch is the only person it could be",
        );
    }

    // ---- fleet sender tagging and owner instructions (ADI-MONO-13) --------------------

    /// Pair a node under `petname` and let it reach `grants`, so the registry says what this
    /// machine's fleet actually is.
    fn pair_with(store: &Agents, petname: &str, grants: &[&str]) {
        let mut registry = adi_mesh::fleet::FleetRegistry::load_from(store.config()).expect("load");
        registry.nodes.insert(
            petname.to_string(),
            adi_mesh::fleet::NodeRecord {
                key: "aa".to_string(),
                nickname: petname.to_string(),
                grants: grants.iter().map(|g| g.parse().expect("grant")).collect(),
                ..adi_mesh::fleet::NodeRecord::default()
            },
        );
        registry.save_to(store.config()).expect("save");
    }

    /// The marker is what every reader of the transcript sees, so it names both halves of the
    /// identity when both are known, and carries the nickname alone when the peer verified without
    /// a username on the credential.
    #[test]
    fn sender_marker_names_the_fleet_node_it_came_from() {
        let store = scratch("tag-sender-fleet");
        assert_eq!(
            sender_marker(
                &store,
                Some(FleetSender {
                    petname: "laptop-b",
                    nickname: "laptop-b",
                    user: "igor",
                })
            ),
            Some(Marker::From {
                node: "laptop-b".to_string(),
                user: "igor".to_string(),
            })
        );
        assert_eq!(
            sender_marker(
                &store,
                Some(FleetSender {
                    petname: "laptop-b",
                    nickname: "laptop-b",
                    user: "",
                })
            ),
            Some(Marker::From {
                node: "laptop-b".to_string(),
                user: String::new(),
            })
        );
    }

    /// A local message is tagged exactly when somebody else could have sent one: paired with
    /// nobody there is only one voice and the tag would name the only person it could be, while a
    /// paired phone makes "who said this" a real question about every message in the transcript.
    #[test]
    fn sender_marker_names_this_machine_only_once_somebody_else_can_reach_it() {
        let store = scratch("tag-sender-local");
        assert_eq!(sender_marker(&store, None), None, "paired with nobody");

        // Paired, but granted nothing: `NodeRecord::allows` is default-deny, so this peer cannot
        // reach the panel and cannot be a second voice in a conversation.
        pair_with(&store, "laptop-b", &[]);
        assert_eq!(sender_marker(&store, None), None, "no grant on the panel");

        adi_mesh::node::NodeConfig {
            nickname: "studio".to_string(),
        }
        .save_to(store.config())
        .expect("name this machine");
        pair_with(&store, "laptop-b", &["http:app"]);
        assert_eq!(
            sender_marker(&store, None),
            Some(Marker::From {
                node: "studio".to_string(),
                user: String::new(),
            }),
            "a peer holds http:app, so who is talking is now a question"
        );
    }

    /// A human launch carries both the user (when present) and the originating machine id:
    /// `human:<user>@<petname>` for a fleet peer, `human@<local-node>` locally, and `human@<petname>`
    /// for a peer with no username on its credential.
    #[test]
    fn attribute_human_names_a_plain_launch_when_the_sender_can_say_who() {
        let store = scratch("attribute-human");
        assert_eq!(
            attribute_human(
                store.config(),
                adi_agents::launcher::HUMAN,
                Some(FleetSender {
                    petname: "laptop-b",
                    nickname: "laptop-b",
                    user: "igor",
                })
            ),
            "human:igor@laptop-b",
        );
        let local = attribute_human(store.config(), adi_agents::launcher::HUMAN, None);
        assert!(
            adi_agents::launcher::is_human(&local)
                && adi_agents::launcher::human_user(&local).is_none()
                && adi_agents::launcher::human_machine(&local).is_some(),
            "a local launch tags the local machine id: got {local:?}",
        );
        assert_eq!(
            attribute_human(
                store.config(),
                adi_agents::launcher::HUMAN,
                Some(FleetSender {
                    petname: "laptop-b",
                    nickname: "laptop-b",
                    user: "",
                })
            ),
            "human@laptop-b",
            "a peer with no username still tags its machine petname",
        );
        assert_eq!(
            attribute_human(
                store.config(),
                "agent:planner",
                Some(FleetSender {
                    petname: "laptop-b",
                    nickname: "laptop-b",
                    user: "igor",
                })
            ),
            "agent:planner",
            "already named a caller, so left exactly as sent",
        );
    }

    /// A rail row is named by what was *asked*, never by who asked it — including for the sessions
    /// recorded while the sender was still being written into the words.
    #[test]
    fn a_listing_names_the_task_and_not_the_sender() {
        assert_eq!(
            title_of("[from: igors-macbook-pro] pooong"),
            "pooong",
            "a session opened before markers were data"
        );
        assert_eq!(title_of("pooong"), "pooong", "and one opened since");
    }

    /// The node's standing instructions come off this machine's own `fleet.toml`, found by the
    /// nickname the gateway attached — never by the petname, which the header does not carry.
    #[test]
    fn owner_instructions_for_reads_the_senders_fleet_toml_entry() {
        let store = scratch("owner-instructions-lookup");
        let mut registry = adi_mesh::fleet::FleetRegistry::load_from(store.config()).expect("load");
        let mut record = adi_mesh::fleet::NodeRecord {
            key: "aa".to_string(),
            nickname: "laptop-b".to_string(),
            agent_instructions: Some("Always run the tests first.".to_string()),
            ..adi_mesh::fleet::NodeRecord::default()
        };
        record.set_password("igor", "hunter2");
        registry.nodes.insert("laptop-b".to_string(), record);
        registry.save_to(store.config()).expect("save");

        assert_eq!(
            owner_instructions_for(&store, "laptop-b").as_deref(),
            Some("Always run the tests first.")
        );
        assert_eq!(owner_instructions_for(&store, "nobody"), None);
    }

    /// A node that is paired but never set any instructions, or a `fleet.toml` this machine has
    /// never written, must never block or affect an ordinary launch.
    #[test]
    fn owner_instructions_for_is_none_when_there_is_nothing_to_say() {
        let store = scratch("owner-instructions-absent");
        assert_eq!(
            owner_instructions_for(&store, "laptop-b"),
            None,
            "no fleet.toml at all"
        );

        let mut registry = adi_mesh::fleet::FleetRegistry::load_from(store.config()).expect("load");
        registry.nodes.insert(
            "laptop-b".to_string(),
            adi_mesh::fleet::NodeRecord {
                key: "aa".to_string(),
                nickname: "laptop-b".to_string(),
                ..adi_mesh::fleet::NodeRecord::default()
            },
        );
        registry.save_to(store.config()).expect("save");
        assert_eq!(
            owner_instructions_for(&store, "laptop-b"),
            None,
            "paired, but nothing to add"
        );
    }

    // -- the lease reference (ADI-MONO-177 P1.7) -------------------------------------------

    fn attaching(names: &[&str]) -> adi_agents::StoredAgentManifest {
        adi_agents::StoredAgentManifest {
            secrets: names
                .iter()
                .map(|name| SecretAttachment {
                    project: None,
                    name: name.to_string(),
                })
                .collect(),
            ..Default::default()
        }
    }

    fn enable_overridable(store: &Agents, names: &[&str]) {
        adi_secrets::UserSecretsPolicy {
            enabled: true,
            overridable: names.iter().map(|n| n.to_string()).collect(),
            ..Default::default()
        }
        .save(store.config())
        .expect("save policy");
    }

    #[test]
    fn lease_for_is_none_without_a_user_scope() {
        let store = scratch("lease-no-user");
        enable_overridable(&store, &["CLAUDE_CODE_OAUTH_TOKEN"]);
        let agent = attaching(&["CLAUDE_CODE_OAUTH_TOKEN"]);
        assert_eq!(
            lease_for(&store, &agent, None),
            None,
            "no mesh identity with a user scope, no lease — a local or automation launch"
        );
    }

    #[test]
    fn lease_for_is_none_when_the_policy_is_disabled() {
        let store = scratch("lease-disabled");
        // `enabled` defaults to `false`, and nothing here turns it on.
        let agent = attaching(&["CLAUDE_CODE_OAUTH_TOKEN"]);
        assert_eq!(
            lease_for(&store, &agent, Some("u-aaa".to_string())),
            None,
            "the server has never turned the feature on"
        );
    }

    #[test]
    fn lease_for_is_none_when_nothing_attached_is_overridable() {
        let store = scratch("lease-no-overlap");
        enable_overridable(&store, &["ANTHROPIC_API_KEY"]);
        let agent = attaching(&["CLAUDE_CODE_OAUTH_TOKEN"]);
        assert_eq!(
            lease_for(&store, &agent, Some("u-aaa".to_string())),
            None,
            "the agent attaches nothing the server allows a user to replace"
        );
    }

    #[test]
    fn lease_for_names_the_intersection_of_attached_and_overridable() {
        let store = scratch("lease-intersection");
        enable_overridable(&store, &["CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_API_KEY"]);
        let agent = attaching(&["CLAUDE_CODE_OAUTH_TOKEN", "SOME_OTHER_SECRET"]);
        assert_eq!(
            lease_for(&store, &agent, Some("u-aaa".to_string())),
            Some(adi_agents::LeaseRef {
                user: "u-aaa".to_string(),
                names: vec!["CLAUDE_CODE_OAUTH_TOKEN".to_string()],
            }),
            "only the name both the agent attaches and the server allows"
        );
    }

    /// §15 Q4, settled: a lease is recorded whether or not the user has ever stored a value for
    /// one of its names — which this build cannot even test by storing one, since phase 1 ships
    /// no way to. The lease names what the conversation is *allowed* to look for.
    #[test]
    fn lease_for_does_not_require_a_stored_value() {
        let store = scratch("lease-no-storage-needed");
        enable_overridable(&store, &["CLAUDE_CODE_OAUTH_TOKEN"]);
        let agent = attaching(&["CLAUDE_CODE_OAUTH_TOKEN"]);
        assert!(lease_for(&store, &agent, Some("u-aaa".to_string())).is_some());
    }

    /// ADI-MONO-177 P1.7: `RunAgent` has no `user` or `lease` field for a body to put them in —
    /// the struct's own shape is what makes `run_agent` incapable of reading either from the
    /// request, not a check the handler performs. A body that tries anyway parses as if the extra
    /// fields were never sent, and `run_agent`'s `user` argument is the only source `lease_for`
    /// ever sees.
    #[test]
    fn a_run_bodys_user_and_lease_fields_have_nowhere_to_land() {
        let json = br#"{
            "name": "solver",
            "message": "go",
            "user": "u-evil",
            "lease": { "user": "u-forged", "names": ["ANYTHING"] }
        }"#;
        let req: RunAgent = serde_json::from_slice(json).expect("parses despite the extra fields");
        assert_eq!(req.name, "solver");
        assert_eq!(req.message, "go");
        // Round-tripping back to JSON proves the extra fields were never captured anywhere on the
        // type — there is no field whose value could be `"u-evil"` or the forged lease.
        let rewritten = serde_json::to_value(&req).expect("serialize");
        assert!(rewritten.get("user").is_none());
        assert!(rewritten.get("lease").is_none());
    }
}

// ---- the simulator (a run with a person in the model's seat) ------------------------
//
// Four endpoints over one state shape. Every one of them ends by rendering `sim_state`, so a page
// that stacks a block, ends a turn, or replies gets the prompt back grown by what it just did —
// rather than asking again and drawing something stale in between.
//
// Nothing here composes a prompt, declares a tool, or runs one. `adi_agents` does all three, on the
// paths a real run uses; these handlers are the wire.

/// `POST /api/agents/simulate` — open a run of an agent with a person in the model's seat.
///
/// Always a fresh run. The agent's own environment is materialized exactly as a real launch
/// materializes it — same cwd, same `.bin`, same PATH, same secrets — so the tools the person calls
/// really are the agent's tools.
#[must_use]
pub fn simulate_agent(store: &Agents, body: &[u8]) -> Response {
    let Some(req) = parse_body::<SimulateAgent>(body).filter(SimulateAgent::is_complete) else {
        return error(
            400,
            "expected JSON body { \"name\": \"…\", \"message\": \"…\" } with a non-empty name",
        );
    };
    let name = req.name.trim();
    let message = req.message.trim();
    if message.is_empty() {
        return error(
            400,
            "A simulated run opens on a task, the same as a real one — enter what the agent is \
             being asked to do.",
        );
    }
    let run_id = match store.simulate(name, message) {
        Ok(adi_agents::Launch::Process { run_id, .. }) => run_id,
        // A pane has no seat to sit in, and `simulate` never opens one — this cannot happen, and
        // saying so beats unwrapping it.
        Ok(adi_agents::Launch::Pty { .. }) => {
            return error(500, "a simulated run should never be a terminal session");
        }
        Err(e) => return Response::from(&e),
    };
    sim_state(store, name, &run_id)
}

/// `POST /api/agents/simulate/prompt` — the run as the model sees it: the composed prompt, its
/// split, the tools it was declared, and the conversation so far.
///
/// The prompt is the one the run *opened with*, read back rather than recomposed. Composing means
/// assembling a spec, which syncs the agent's `.bin` — a write path, and this is polled by a page.
#[must_use]
pub fn simulate_prompt(store: &Agents, body: &[u8]) -> Response {
    let req = require!(body, RunRef);
    sim_state(store, req.name.trim(), req.run_id.trim())
}

/// `POST /api/agents/simulate/turn` — close the open turn.
///
/// Every call in it runs, in order, through the same executor the adi loop calls. A failed call is
/// answered with the text the model would have read, not with an error status: that is the tool's
/// answer, and seeing it is the lesson. How the turn ends is decided by the blocks — a call in it
/// means `tool_use` and the seat stays occupied; none means `end_turn` and the run yields.
#[must_use]
pub fn simulate_turn(store: &Agents, body: &[u8]) -> Response {
    let req = require!(body, SimulateTurn);
    let (name, run_id) = (req.name.trim(), req.run_id.trim());
    if req.blocks.is_empty() {
        return error(
            400,
            "A turn has to contain something — say something, call a tool, or both, before ending \
             it.",
        );
    }
    let blocks: Vec<adi_agents::SimBlock> = req.blocks.into_iter().map(sim_block).collect();
    let turn = match store.simulate_turn(name, run_id, &blocks) {
        Ok(turn) => turn,
        Err(e) => return Response::from(&e),
    };
    let results = turn
        .results
        .into_iter()
        .map(|r| AgentSimResult {
            name: r.name,
            output: r.output,
            ok: r.ok,
        })
        .collect();
    match sim_state_of(store, name, run_id) {
        Ok(state) => ok_json(&AgentSimTurn { results, state }),
        Err(e) => Response::from(&e),
    }
}

/// `POST /api/agents/simulate/reply` — answer a yielded simulated run as yourself.
#[must_use]
pub fn simulate_reply(store: &Agents, body: &[u8]) -> Response {
    // Not `require::<ReplyToRun>`: that insists on a message too, and here an empty one has its own
    // answer below — worth more to the person typing than the shape sentence.
    let Some(req) = parse_body::<ReplyToRun>(body)
        .filter(|r| !r.name.trim().is_empty() && !r.run_id.trim().is_empty())
    else {
        return error(
            400,
            "expected JSON body { \"name\": \"…\", \"run_id\": \"…\", \"message\": \"…\" }",
        );
    };
    let (name, run_id) = (req.name.trim(), req.run_id.trim());
    let message = req.message.trim();
    if message.is_empty() {
        return error(400, "Nothing to say — type a message before sending it.");
    }
    if let Err(e) = store.simulate_user(name, run_id, message) {
        return Response::from(&e);
    }
    sim_state(store, name, run_id)
}

/// One wire block as the agent layer's own.
fn sim_block(block: AgentSimBlock) -> adi_agents::SimBlock {
    match block {
        AgentSimBlock::Text { text } => adi_agents::SimBlock::Text(text),
        AgentSimBlock::Call { name, input } => adi_agents::SimBlock::Call { name, input },
    }
}

/// The whole state of a simulated run, rendered.
fn sim_state(store: &Agents, name: &str, run_id: &str) -> Response {
    match sim_state_of(store, name, run_id) {
        Ok(state) => ok_json(&state),
        Err(e) => Response::from(&e),
    }
}

fn sim_state_of(
    store: &Agents,
    name: &str,
    run_id: &str,
) -> Result<AgentSimState, AgentStoreError> {
    let agent = get_agent(store, name)?;
    let prompt = store.simulated_prompt(name, run_id)?;

    // The peek answers liveness the same way the run list does, and its transcript is the one the
    // chat renders — no simulated special case on either.
    let peek = store.peek_run(&agent, run_id);
    let turns: Vec<AgentTurn> = store
        .transcript(&agent, run_id)
        .into_iter()
        .enumerate()
        .map(|(seq, t)| agent_turn(seq, t))
        .collect();

    // Tokenized section by section rather than whole, so the ranges are exact by construction: each
    // section is a contiguous slice, so the runs concatenate into one stream.
    //
    // The conversation is tokenized here too, and it has to be: what a turn *appended* — the calls
    // and, above all, their results — is the next thing the model reads, and a prompt view that
    // stopped at the system prompt would show a reader everything except the part their last turn
    // changed. Which is the one part they came to see.
    let mut tokens: Vec<AgentToken> = Vec::new();
    let mut sections: Vec<AgentSimSection> = Vec::new();
    let mut cut = |label: String, text: &str, tokens: &mut Vec<AgentToken>| {
        if text.is_empty() {
            return;
        }
        let from = tokens.len();
        tokens.extend(
            adi_agents::analytics::split(text)
                .into_iter()
                .map(|t| AgentToken {
                    id: t.id,
                    text: t.text,
                    special: t.special,
                }),
        );
        sections.push(AgentSimSection {
            label,
            from,
            to: tokens.len(),
        });
    };
    for section in adi_agents::runner::prompt::sections(&prompt) {
        cut(section.label.to_string(), section.text, &mut tokens);
    }
    for turn in &turns {
        // A queued message has not been asked yet, so it is not in anybody's context.
        if turn.queued {
            continue;
        }
        cut(turn.role.clone(), &turn_text(turn), &mut tokens);
    }
    // Derived, not stored: a run whose seat is empty has yielded, and a run whose seat is taken is
    // mid-loop. Keeping a copy would be a second answer to a question the runner already answers.
    //
    // Three states, and the pair of questions that separates them is "is the seat occupied?" and
    // "has anything been emitted into it?". A seat that has been given up means the last turn was
    // words only. A seat still occupied *after* something was emitted means the last turn called
    // something and the loop came back round. A seat occupied with nothing emitted is a run that
    // has not stopped at all, and has no reason for stopping to report.
    //
    // Emission is read off the timeline rather than off the turn's text, because the turn that
    // called something is still `pending` — its answer is exactly what has not been written yet —
    // so a check for a settled assistant turn reports nothing on the one state this is for.
    //
    // And it is the *open* turn that is asked, not the run: after a person answers as themselves the
    // seat is theirs again with nothing in it, and reporting the previous turn's reason there would
    // put a stale claim above an empty staging area.
    let emitted = turns
        .last()
        .is_some_and(|t| t.role != "user" && (!t.steps.is_empty() || !t.text.trim().is_empty()));
    let stop_reason = if !peek.running {
        adi_agents::STOP_END_TURN.to_string()
    } else if emitted {
        adi_agents::STOP_TOOL_USE.to_string()
    } else {
        String::new()
    };

    Ok(AgentSimState {
        name: agent.name.clone(),
        run_id: run_id.to_string(),
        prompt,
        tokens,
        sections,
        encoding: adi_agents::analytics::ENCODING.to_string(),
        tools: Agents::simulated_tools(agent.manifest.code_tools())
            .into_iter()
            .map(sim_tool)
            .collect(),
        turns,
        stop_reason,
        running: peek.running,
    })
}

/// One declared tool, with its JSON Schema decoded into the fields a form can be built from.
fn sim_tool(tool: adi_agents::ToolDeclaration) -> AgentSimTool {
    let required: Vec<&str> = tool
        .schema
        .get("required")
        .and_then(serde_json::Value::as_array)
        .map(|r| r.iter().filter_map(serde_json::Value::as_str).collect())
        .unwrap_or_default();
    let props = tool
        .schema
        .get("properties")
        .and_then(serde_json::Value::as_object);
    let field_of = |name: &str| {
        let spec = props
            .and_then(|p| p.get(name))
            .unwrap_or(&serde_json::Value::Null);
        AgentSimField {
            kind: field_kind(name, spec),
            required: required.contains(&name),
            hint: spec
                .get("description")
                .and_then(serde_json::Value::as_str)
                .unwrap_or_default()
                .to_string(),
            name: name.to_string(),
        }
    };
    // Required first, in the order the tool requires them, then the rest.
    //
    // Not the order the schema literal was written in — that order does not survive: a JSON object
    // decodes into a sorted map, so reading `properties` back gives `background, command,
    // timeout_ms` for `Bash`, which puts a flag nobody sets above the command the call is *about*.
    // The `required` array does survive, and it is the tool's own statement of what matters, so it
    // orders the top of the form and the remainder follows it alphabetically.
    let mut fields: Vec<AgentSimField> = required.iter().map(|name| field_of(name)).collect();
    if let Some(props) = props {
        fields.extend(
            props
                .keys()
                .filter(|name| !required.contains(&name.as_str()))
                .map(|name| field_of(name)),
        );
    }
    AgentSimTool {
        name: tool.name,
        description: tool.description,
        fields,
    }
}

/// Which control a parameter gets.
///
/// The schema type decides four of the five, and cannot decide the fifth: a `string` holding a shell
/// command and a `string` holding a filename are the same type and not the same control. So the
/// ones that are really *bodies* of text are named — by the parameter name, which is the only thing
/// that distinguishes them, and which is stable because it is what the model writes.
fn field_kind(name: &str, spec: &serde_json::Value) -> AgentSimFieldKind {
    match spec.get("type").and_then(serde_json::Value::as_str) {
        Some("boolean") => AgentSimFieldKind::Flag,
        Some("integer" | "number") => AgentSimFieldKind::Number,
        Some("array") => AgentSimFieldKind::List,
        _ if matches!(
            name,
            "command" | "content" | "old_string" | "new_string" | "prompt" | "question"
        ) =>
        {
            AgentSimFieldKind::Text
        }
        _ => AgentSimFieldKind::Line,
    }
}

/// One transcript turn as the model reads it: what was said, and every call it made with what came
/// back.
///
/// The call is written as the tagged block a model actually emits rather than as JSON, on the same
/// reasoning the transcript's own renderer gives: the wire format of some transport is a shape the
/// model never saw, and teaching a reader that shape means they then debug against it.
fn turn_text(turn: &AgentTurn) -> String {
    let mut out = String::new();
    let mut add = |part: &str| {
        if part.trim().is_empty() {
            return;
        }
        if !out.is_empty() {
            out.push_str("\n\n");
        }
        out.push_str(part);
    };
    for step in &turn.steps {
        match step {
            AgentStep::Message { text } | AgentStep::Thinking { text } => add(text),
            AgentStep::Tool {
                name,
                input,
                status,
                output,
            } => {
                add(&format!("<invoke name=\"{name}\">{input}</invoke>"));
                // A call still in flight has nothing back yet, and saying so beats an empty result
                // block — which would read as a tool that answered with silence.
                match status {
                    AgentToolStatus::Running => add("<result>(still running)</result>"),
                    _ => add(&format!("<result>\n{output}\n</result>")),
                }
            }
            // Neither can reach here: this reads a transcript straight out of the store, and both
            // kinds exist only on the wire — one is a run this build folded on its way out, the
            // other a kind it could not read on the way in.
            AgentStep::Event { .. } | AgentStep::Calls { .. } | AgentStep::Unknown => {}
        }
    }
    add(&turn.text);
    out
}
