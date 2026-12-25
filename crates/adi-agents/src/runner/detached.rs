//! The detached-child runner: a vendor CLI or the ADI loop run headless as its own process group.
//!
//! One instance per engine. `DetachedRunner::new(Backend::ProcessClaude)` and
//! `DetachedRunner::new(Backend::HarnessAdi)` are two runners rather than one runner with a flag,
//! because everything that differs between them — which argv to build, which wire format the log is
//! in, what it can report — is decided once here instead of re-matched at every call site. That is
//! the whole point of the [`Runner`] trait: the caller holds a `dyn Runner` and never learns which
//! engine it got.
//!
//! Nothing durable lives here. The child's pid and any vendor thread id it resumes go in the
//! session's [state slot](Session::state); the log is the store's file, opened by path because a
//! spawned child needs a file descriptor. Everything else — the record, the queue, the transcript
//! — belongs to the store and this module never sees it.

use std::collections::{BTreeMap, BTreeSet};
use std::fmt::Write as _;
use std::fs::File;
use std::io::{Read as _, Seek as _, SeekFrom};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::SystemTime;
use std::time::{Duration, Instant};

use base64::Engine as _;
#[cfg(target_os = "macos")]
use core_foundation::base::{CFType, TCFType as _};
#[cfg(target_os = "macos")]
use core_foundation::string::{CFString, CFStringRef};
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest as _, Sha256};
use time::OffsetDateTime;
use time::format_description::well_known::Rfc3339;
use uuid::Uuid;

use crate::arguments::{
    HarnessAdiArguments, HarnessClaudeSdkArguments, ProcessAntigravityArguments,
    ProcessClaudeArguments, ProcessCodexArguments,
};
use crate::backend::Backend;
use crate::backends::detached::Spawned;
use crate::backends::harness::claude_sdk::Continuation as ClaudeContinuation;
use crate::backends::process::antigravity::Continuation as AntigravityContinuation;
use crate::backends::process::codex::Continuation as CodexContinuation;
use crate::backends::{
    adi_events, antigravity_stream, apply_cli_prefix, claude_stream, codex_stream, detached,
    harness, process, quiet_codex_env,
};
use crate::error::{Error, Result};
use crate::progress::{self, MAX_PARSE_BYTES, MAX_WHOLE_PARSE_BYTES, TurnContent};
use crate::runner::prompt::{
    compose, own_prompt, with_knowledge, with_markers, with_tool_help, with_workspace,
};
use crate::runner::{
    EventBatch, EventKinds, ImageDelivery, RunEvent, RunSpec, Runner, RunnerKind, Session,
    StateWriter, Stopped,
};

/// How often a stopping run is re-probed while its grace period runs down. Short enough that a
/// cooperative CLI's exit is noticed almost immediately, long enough not to spin.
const POLL: Duration = Duration::from_millis(25);

/// How long a KILL is given to land before [`Runner::stop`] returns. Not a second grace period —
/// the process is already condemned — just enough that a caller asking [`Runner::is_alive`] right
/// after gets the truth rather than a corpse the kernel has not reaped yet.
const REAP: Duration = Duration::from_millis(500);

/// Where the composed system prompt is handed to the `harness:adi` turn child.
///
/// The Claude engines take their prompt on the command line, so the runner simply builds the flag.
/// The adi loop has no such flag: its turn is a re-entry into this binary that reads the agent and
/// the transcript back off disk, so the run's environment is the only channel the runner has into
/// it — and [`adi_loop::system_prompt`](crate::backends::harness::adi_loop) reads it from there.
pub(crate) const SYSTEM_PROMPT_ENV: &str = "ADI_SYSTEM_PROMPT";

/// A headless run of one engine: spawn a detached child, watch its pid, read its log.
#[derive(Debug, Clone)]
pub struct DetachedRunner {
    backend: Backend,
}

impl DetachedRunner {
    #[must_use]
    pub fn new(backend: Backend) -> Self {
        Self { backend }
    }

    /// This turn's command line.
    ///
    /// The continuation is derived here and nowhere else. `harness:claude-sdk` establishes its
    /// engine session on the first turn that starts (`--session-id`), records the id, and resumes
    /// it afterwards (`--resume`).
    /// `process:codex` opens with app-server `thread/start`; its thread id is used by
    /// later app-server `thread/resume` turns. No caller ever passes a "fresh or resume" flag.
    ///
    /// `process:claude` has no such pair: it remains a one-shot `--print` run. The adi loop
    /// continues by replaying the transcript, addressed by agent + conversation id alone.
    #[cfg(test)]
    fn argv(
        &self,
        spec: &RunSpec,
        session: &dyn Session,
        message: &str,
        session_id: &str,
        codex_identity: Option<&CodexIdentity>,
    ) -> Result<Vec<String>> {
        let state = State::read(session);
        self.command(spec, session, &state, message, session_id, codex_identity)
            .map(|(argv, _)| argv)
    }

    fn command(
        &self,
        spec: &RunSpec,
        session: &dyn Session,
        state: &State,
        message: &str,
        session_id: &str,
        codex_identity: Option<&CodexIdentity>,
    ) -> Result<(Vec<String>, Option<Vec<u8>>)> {
        match &self.backend {
            Backend::ProcessClaude => {
                let mut config = decode::<ProcessClaudeArguments>(&spec.arguments)?;
                config.system_prompt = own_prompt(spec, config.system_prompt);
                config.append_system_prompt = with_tool_help(
                    spec,
                    with_markers(
                        spec,
                        with_knowledge(spec, with_workspace(spec, config.append_system_prompt)),
                    ),
                );
                let tools = crate::backends::mcp::run_scope(spec, config.allowed_tools.as_deref());
                let stdin = crate::backends::claude_stream_json_input(message, &spec.image_paths)?;
                let mut argv = process::claude::argv(
                    &config,
                    stdin.is_none().then_some(message),
                    Some(&crate::backends::mcp::config(spec, session)),
                    &tools,
                );
                apply_cli_prefix(&mut argv, spec.cli.as_ref());
                Ok((argv, stdin))
            }
            Backend::ProcessCodex => {
                let mut config = decode::<ProcessCodexArguments>(&spec.arguments)?;
                config.system_prompt = compose(spec, config.system_prompt);
                let identity = codex_identity.expect("the Codex runner computes its identity");
                let previous_thread = if state.reopen {
                    None
                } else {
                    codex_thread(state, session)
                };
                let same_credential =
                    state.codex_credential.as_deref() == Some(identity.credential.as_str());
                // Split by which half is actually true, so the message says which: a mismatch
                // between two fingerprints ADI *did* compute (an account switch, a token rewrite)
                // is a real context change, never confused with this turn's identity being
                // unobtainable in the first place (an unaudited CLI, a remotely policy-routed
                // plan) — ADI-MONO-211.
                if !state.reopen && same_credential && previous_thread.is_some() {
                    match (
                        state.codex_auth_context.as_deref(),
                        identity.auth_context.as_deref(),
                    ) {
                        (_, None) => {
                            return Err(Error::Launch(format!(
                                "cannot safely resume the Codex conversation: {}; start a new \
                                 conversation",
                                codex_unverifiable_reason(spec)
                            )));
                        }
                        (Some(CODEX_AUTH_UNVERIFIABLE), Some(_)) => {
                            return Err(Error::Launch(
                                "cannot safely resume the Codex conversation: its previous turn \
                                 was not bound to a verifiable login/session context; start a new \
                                 conversation"
                                    .to_string(),
                            ));
                        }
                        (Some(stored), Some(current))
                            if stored != current
                                && codex_auth_context_is_current_scheme(stored) =>
                        {
                            let detail = codex_auth_context_diff(stored, current);
                            tracing::warn!(
                                session = %session.id(),
                                changed = %detail,
                                stored = %stored,
                                current = %current,
                                "refusing to resume Codex conversation after login/session \
                                 context change"
                            );
                            return Err(Error::Launch(format!(
                                "cannot safely resume the Codex conversation: its login/session \
                                 context changed since this thread's last turn ({detail}); start a \
                                 new conversation"
                            )));
                        }
                        // An equal context resumes; a stored context without the current scheme
                        // tag was written by an older binary under a previous formula, so it can
                        // never equal a current digest — migrate the thread forward (this turn
                        // rewrites the state to the current scheme) rather than refuse it.
                        _ => {}
                    }
                }
                // The turn that was to open the thread ended before Codex named one.
                let never_opened = state.codex_turns_whole && previous_thread.is_none();
                let cont = if state.reopen || never_opened {
                    CodexContinuation::First
                } else if !session_id.trim().is_empty() {
                    CodexContinuation::Resume {
                        thread_id: session_id,
                        revert_before_turn_id: state.codex_revert_before.as_deref(),
                        revert_asked: state.codex_revert_asked,
                    }
                } else if same_credential
                    && state.codex_auth_context.is_none()
                    && previous_thread.is_some()
                {
                    return Err(Error::Launch(
                        "cannot safely resume this older Codex conversation: its thread id is not \
                         bound to a login/session context; start a new conversation"
                            .to_string(),
                    ));
                } else if same_credential {
                    return Err(Error::Launch(
                        "cannot resume the Codex conversation: its thread id is missing"
                            .to_string(),
                    ));
                } else if state.codex_credential.is_none()
                    && (state
                        .codex_thread_id
                        .as_deref()
                        .is_some_and(|id| !id.trim().is_empty())
                        || previous_thread.is_some())
                {
                    return Err(Error::Launch(
                        "cannot safely resume this older Codex conversation: its thread id is not \
                         bound to a credential and login/session context; start a new conversation"
                            .to_string(),
                    ));
                } else {
                    CodexContinuation::First
                };
                Ok((
                    process::codex::argv_with_cli(
                        &config,
                        message,
                        spec.cwd.to_str(),
                        &cont,
                        &spec.mcp_servers,
                        Some(session),
                        &spec.image_paths,
                        spec.cli.as_ref(),
                    ),
                    None,
                ))
            }
            Backend::ProcessAntigravity => {
                let mut config = decode::<ProcessAntigravityArguments>(&spec.arguments)?;
                let system_prompt = compose(spec, config.system_prompt.take());
                let cont = if !session_id.trim().is_empty() {
                    AntigravityContinuation::Resume {
                        conversation_id: session_id,
                    }
                } else {
                    AntigravityContinuation::First
                };
                Ok((
                    process::antigravity::argv_with_cli(
                        &config,
                        spec,
                        session,
                        system_prompt.as_deref(),
                        message,
                        &cont,
                        spec.cli.as_ref(),
                    ),
                    None,
                ))
            }
            Backend::HarnessClaudeSdk => {
                let mut config = decode::<HarnessClaudeSdkArguments>(&spec.arguments)?;
                config.system_prompt = own_prompt(spec, config.system_prompt);
                config.append_system_prompt = with_tool_help(
                    spec,
                    with_markers(
                        spec,
                        with_knowledge(spec, with_workspace(spec, config.append_system_prompt)),
                    ),
                );
                // Not from `has_started`: the log is created before the spawn that can fail, and
                // a chat that failed over arrives with the other engine's.
                let established = state
                    .session_id
                    .as_deref()
                    .is_some_and(|id| !id.trim().is_empty());
                let cont = if established && !state.reopen {
                    ClaudeContinuation::Resume {
                        session_id,
                        at: state.resume_at.as_deref(),
                    }
                } else {
                    ClaudeContinuation::First { session_id }
                };
                let tools = crate::backends::mcp::run_scope(spec, config.allowed_tools.as_deref());
                let stdin = crate::backends::claude_stream_json_input(message, &spec.image_paths)?;
                let mut argv = harness::claude_sdk::argv(
                    &config,
                    stdin.is_none().then_some(message),
                    &cont,
                    Some(&crate::backends::mcp::config(spec, session)),
                    &tools,
                );
                apply_cli_prefix(&mut argv, spec.cli.as_ref());
                Ok((argv, stdin))
            }
            Backend::HarnessAdi => {
                let config = decode::<HarnessAdiArguments>(&spec.arguments)?;
                harness::adi_loop::validate(&config)?;
                Ok((harness::adi_loop::argv(session.agent(), session.id()), None))
            }
            other => Err(Error::NotRunnable(other.to_string())),
        }
    }

    /// The engine thread id this turn runs under.
    ///
    /// Claude's is minted here before its first child starts. Codex chooses its own and announces
    /// it in the log, so a missing durable copy is recovered from the previous turn before spawning
    /// truncates that log. Separate state fields keep a failover from handing one engine the other
    /// engine's id.
    #[cfg(test)]
    fn engine_session_id(&self, state: &State, session: &dyn Session, spec: &RunSpec) -> String {
        let codex_identity =
            matches!(self.backend, Backend::ProcessCodex).then(|| CodexIdentity::of(spec));
        self.engine_session_id_with_identity(state, session, spec, codex_identity.as_ref())
    }

    fn engine_session_id_with_identity(
        &self,
        state: &State,
        session: &dyn Session,
        spec: &RunSpec,
        codex_identity: Option<&CodexIdentity>,
    ) -> String {
        match self.backend {
            Backend::HarnessClaudeSdk => match state.session_id.as_deref().map(str::trim) {
                // Recorded only once a child was started under it, so it is one to resume. With
                // none, this turn opens the session and names it here.
                Some(id) if !id.is_empty() => id.to_string(),
                _ => Uuid::new_v4().to_string(),
            },
            Backend::ProcessCodex => {
                if state.reopen {
                    return String::new();
                }
                let identity = codex_identity.expect("the Codex runner computes its identity");
                // A thread lives beside the login that created it. Once a binding is present it
                // and the CLI state/auth context must both match (or the stored context must be a
                // migratable legacy-scheme digest from an older binary, never `unverifiable:v1`).
                // A pre-upgrade unbound id cannot prove which ambient account created it, so it is
                // never handed to a new turn.
                let binding_matches = state.codex_credential.as_deref()
                    == Some(identity.credential.as_str())
                    && match (
                        state.codex_auth_context.as_deref(),
                        identity.auth_context.as_deref(),
                    ) {
                        (Some(stored), Some(current)) => {
                            stored == current || codex_auth_context_is_migratable_legacy(stored)
                        }
                        _ => false,
                    };
                if !binding_matches {
                    return String::new();
                }
                codex_thread(state, session).unwrap_or_default()
            }
            Backend::ProcessAntigravity => {
                let cred = antigravity_credential(spec);
                if state.antigravity_credential.as_deref() != Some(cred) {
                    return String::new();
                }
                antigravity_conversation(state, session).unwrap_or_default()
            }
            _ => String::new(),
        }
    }

    /// The child's environment: the spec's, plus the adi loop's prompt channel — and, for Codex,
    /// the switch that stops it narrating itself into the run's log
    /// ([`quiet_codex_env`](crate::backends::quiet_codex_env)).
    ///
    /// The turn child prefers what is exported here over the prompt in its stored manifest, so the
    /// tool help composed at this layer is what the loop actually runs under.
    fn run_env(&self, spec: &RunSpec) -> Vec<(String, String)> {
        let mut env = spec.env.clone();
        if matches!(self.backend, Backend::HarnessAdi)
            && let Some(prompt) = compose(spec, None)
        {
            env.push((SYSTEM_PROMPT_ENV.to_string(), prompt));
        }
        if matches!(self.backend, Backend::ProcessCodex) {
            quiet_codex_env(&mut env);
            // The header secrets `process::codex_mcp::config_flags` told Codex to read by name —
            // set here, not resolved twice, so `argv` and the process it spawns can never disagree
            // about what an env var called `ADI_MCP_…` holds.
            env.extend(process::codex_mcp::header_env(&spec.mcp_servers));
        }
        env
    }

    /// This engine's log format, read into common content. A backend with no structured stream (or
    /// a log written by something that crashed before it could say anything) falls back to plain
    /// text, so this never fails — the worst case is "just the answer, no steps".
    fn parse(&self, log: &[u8]) -> TurnContent {
        let mut content = match self.backend {
            Backend::ProcessClaude | Backend::HarnessClaudeSdk => claude_stream::parse(log),
            Backend::ProcessCodex => codex_stream::parse(log),
            Backend::ProcessAntigravity => antigravity_stream::parse(log),
            Backend::HarnessAdi => adi_events::parse(log),
            _ => TurnContent {
                text: progress::text_of(log),
                steps: Vec::new(),
                metrics: None,
            },
        };
        if let Some(started) = progress::turn_started_step(log) {
            content.steps.insert(0, started);
        }
        content
    }
}

impl Runner for DetachedRunner {
    fn kind(&self) -> RunnerKind {
        RunnerKind::new("detached")
    }

    fn check(&self, spec: &RunSpec) -> Result<()> {
        match &self.backend {
            Backend::ProcessClaude => decode::<ProcessClaudeArguments>(&spec.arguments).map(drop),
            Backend::ProcessCodex => {
                crate::backends::mcp::refuse_code_only(&self.backend, spec.code)?;
                decode::<ProcessCodexArguments>(&spec.arguments)?;
                process::codex_mcp::validate(&spec.mcp_servers)
            }
            Backend::ProcessAntigravity => {
                if spec.code.only && cfg!(not(unix)) {
                    crate::backends::mcp::refuse_code_only(&self.backend, spec.code)?;
                }
                decode::<ProcessAntigravityArguments>(&spec.arguments).map(drop)
            }
            Backend::HarnessClaudeSdk => {
                decode::<HarnessClaudeSdkArguments>(&spec.arguments).map(drop)
            }
            Backend::HarnessAdi => {
                // The adi loop has no engine to hand an agent's MCP servers to — except that a
                // code-only agent's are never handed to an engine anyway: its scripts call them
                // through the turn itself (see `backends::code_only`).
                if !spec.code.only {
                    crate::backends::mcp::refuse_unless_supported(
                        &self.backend,
                        &spec.mcp_servers,
                    )?;
                }
                harness::adi_loop::validate(&decode(&spec.arguments)?)
            }
            other => Err(Error::NotRunnable(other.to_string())),
        }
    }

    fn send(&self, spec: &RunSpec, session: &dyn Session, message: &str) -> Result<()> {
        let observed = session.state();
        let recorded = State::parse(observed.clone());
        let mut state = recorded.clone();
        // Before the spawn, which archives the log this reads: nobody files a turn that outlived
        // the process that started it.
        if matches!(self.backend, Backend::ProcessCodex) {
            absorb_codex_log(&mut state, session.log_path());
            if !state.reopen {
                // Of a launch that an older build did not date, there is only the thread to file.
                state.codex_thread_id = codex_thread(&state, session);
            }
        }
        let codex_identity =
            matches!(self.backend, Backend::ProcessCodex).then(|| CodexIdentity::of(spec));
        let session_id =
            self.engine_session_id_with_identity(&state, session, spec, codex_identity.as_ref());
        // Build the command before spawning anything, so an unrunnable engine or a mistyped
        // argument fails with nothing started and nothing written.
        let (argv, stdin_bytes) = self.command(
            spec,
            session,
            &state,
            message,
            &session_id,
            codex_identity.as_ref(),
        )?;

        let log = session.log_path();
        let dir = log.parent().unwrap_or_else(|| Path::new("."));
        let slot = log
            .file_stem()
            .and_then(|stem| stem.to_str())
            .ok_or_else(|| Error::Launch(format!("unusable log path {}", log.display())))?;
        // The reaper's half of the state slot, taken before the spawn so the thread has somewhere to
        // write the ending to the moment there is one.
        let writer = session.state_writer();
        // The spawn takes the log away first and can fail after that, and then only the slot knows
        // what it said. Not through `set_state`, which says that an engine is up. A slot that has
        // changed meanwhile was changed by the reaper of the turn just read, to say the same.
        if state != recorded
            && let (Some(writer), Some(observed)) = (&writer, &observed)
        {
            writer.compare_and_set_state(observed, state.clone().into_value())?;
        }
        let capture_codex_thread = matches!(self.backend, Backend::ProcessCodex);
        let capture_antigravity_conv = matches!(self.backend, Backend::ProcessAntigravity);
        let reaper_log = log.to_path_buf();
        let child = detached::spawn_child_with_stdin(
            dir,
            slot,
            log,
            &spec.cwd,
            &spec.path,
            &argv,
            &self.run_env(spec),
            &spec.inherited_strip,
            stdin_bytes,
            move |child| {
                if let Some(writer) = writer {
                    let discovered_thread_id = capture_codex_thread
                        .then(|| codex_thread_id(&reaper_log))
                        .flatten();
                    let discovered_turn_id = capture_codex_thread
                        .then(|| codex_turn_id(&reaper_log))
                        .flatten();
                    let discovered_antigravity_id = capture_antigravity_conv
                        .then(|| antigravity_conversation_id(&reaper_log))
                        .flatten();
                    forget_child(
                        writer.as_ref(),
                        child,
                        discovered_thread_id,
                        discovered_turn_id,
                        discovered_antigravity_id,
                    );
                }
            },
        )?;

        state.pid = Some(child.pid);
        state.started = child.started;
        match self.backend {
            Backend::HarnessClaudeSdk if !session_id.is_empty() => {
                state.session_id = Some(session_id);
                // A rewind is spent by the turn that carried it: the CLI has branched, and a plain
                // resume now continues that branch.
                state.resume_at = None;
                state.reopen = false;
            }
            Backend::ProcessCodex => {
                let identity = codex_identity.expect("the Codex runner computes its identity");
                state.codex_credential = Some(identity.credential);
                state.codex_auth_context = Some(identity.auth_context.unwrap_or_else(|| {
                    // This turn is still allowed to run — a single-turn Codex agent is common
                    // and must not be blocked by a check that only matters for a second turn.
                    // But nothing re-checks this between now and that second turn's `argv`, up
                    // to 40 minutes later at an await wake (ADI-MONO-211), so say it here instead
                    // of leaving the operator to find out only then.
                    tracing::warn!(
                        session = %session.id(),
                        "Codex conversation starting without a verifiable login/session \
                         context; a follow-up turn will refuse to resume it: {}",
                        codex_unverifiable_reason(spec)
                    );
                    CODEX_AUTH_UNVERIFIABLE.to_string()
                }));
                // A credential switch or full rewind deliberately starts a new thread. Drop the
                // old login's id immediately; the new one is captured from `thread.started`.
                if session_id.is_empty() {
                    state.forget_codex_thread();
                    state.codex_turns_whole = true;
                } else {
                    state.codex_thread_id = Some(session_id);
                }
                state.codex_turn_at = Some(now_unix_secs());
                state.reopen = false;
            }
            Backend::ProcessAntigravity => {
                state.antigravity_credential = Some(antigravity_credential(spec).to_string());
                state.antigravity_conversation_id = (!session_id.is_empty()).then_some(session_id);
            }
            _ => {}
        }
        session.set_state(state.into_value())
    }

    /// Whether this session's child is still running — asked of the pid **and** of the process's
    /// start time, never of the pid alone.
    ///
    /// A pid is a slot, not a name. Nothing rewrites the state slot when a turn ends (a one-shot
    /// run leaves it as it was; an app that was killed never got the chance), so a recorded pid
    /// routinely outlives its child by days — and the kernel reissues the number in the meantime.
    /// Asking `kill(pid, 0)` about it, which is all this used to do, then reports somebody else's
    /// process as this run: two finished runs sat "running" for three days on the strength of a
    /// browser tab and an audio helper that had inherited their numbers. A run stuck that way holds
    /// a concurrency slot nothing can free and swallows every reply into a queue no turn will ever
    /// drain, because the turn it is waiting behind finished last week.
    ///
    /// Records written before start times were kept have only the pid, and cannot be verified that
    /// way. They are held to the one thing that is still checkable: a process that started *after*
    /// the run's log was last written cannot be the child that holds that log open, since the log
    /// is created immediately before the child that writes into it. Both of the runs above are
    /// caught by it, and a genuine child — whose log was created microseconds before it started —
    /// is not.
    fn is_alive(&self, session: &dyn Session) -> bool {
        State::read(session).is_alive(session)
    }

    /// TERM, then KILL once `grace` is spent.
    ///
    /// The escalation is the point. A CLI that traps TERM — or one wedged in an uninterruptible
    /// read — used to survive being stopped: the old path signalled once, waited half a second, and
    /// returned success either way, leaving a run the human had stopped still burning tokens.
    /// `grace` is the whole budget for exiting cooperatively; after it, this is rude and says so.
    ///
    /// On Windows there is no cooperative signal for a headless child (it has no window to close),
    /// so the first signal is already a forced tree kill; the grace period simply never runs down.
    ///
    /// What it will not do is signal a pid it cannot confirm. The number in the slot outlives the
    /// child that owned it and the kernel reissues it, so "stop this finished run" was one recycled
    /// pid away from `kill -TERM` on somebody's whole process group — the browser, the audio
    /// daemon, whatever had been handed the number since. [`Self::is_alive`] is the same check the
    /// listing uses, so nothing can be stopped that was not shown as running either.
    fn stop(&self, session: &dyn Session, grace: Duration) -> Result<Stopped> {
        let Some(pid) = State::read(session).pid else {
            return Ok(Stopped::default());
        };
        if !self.is_alive(session) {
            return Ok(Stopped::default());
        }

        if grace.is_zero() {
            detached::signal_group(pid, "KILL")?;
            wait_for_exit(pid, REAP);
            return Ok(Stopped {
                was_running: true,
                forced: true,
            });
        }

        detached::signal_group(pid, "TERM")?;
        if wait_for_exit(pid, grace) {
            return Ok(Stopped {
                was_running: true,
                forced: false,
            });
        }
        detached::signal_group(pid, "KILL")?;
        wait_for_exit(pid, REAP);
        Ok(Stopped {
            was_running: true,
            forced: true,
        })
    }

    /// Mirrors what each engine's stream actually carries. Codex reports no reasoning blocks and
    /// the adi loop does not surface the model's thinking, so neither claims `thinking` — a reader
    /// that drew an empty pane for them would be lying about the engine rather than about the turn.
    /// The two harness engines and Codex's headless process. `process:claude` remains a one-shot
    /// `--print` run; Codex has an explicit `exec resume` path and keeps the generated thread id in
    /// this runner's state slot.
    fn resumes(&self) -> bool {
        matches!(
            self.backend,
            Backend::ProcessCodex
                | Backend::ProcessAntigravity
                | Backend::HarnessClaudeSdk
                | Backend::HarnessAdi
        )
    }

    /// `harness:adi` replays the store's transcript every turn, Claude's CLI resumes at an earlier
    /// entry of its session, and `process:codex` calls `thread/revert` (or starts a fresh thread
    /// when rewinding to the opening turn).
    fn rewinds(&self) -> bool {
        matches!(
            self.backend,
            Backend::HarnessClaudeSdk | Backend::HarnessAdi | Backend::ProcessCodex
        )
    }

    fn rewind(&self, session: &dyn Session, from: u64, next: Option<u64>) -> Result<()> {
        match self.backend {
            Backend::HarnessAdi => Ok(()),
            Backend::HarnessClaudeSdk => {
                let projects = harness::claude_rewind::projects();
                rewind_claude(session, from, projects.as_deref())
            }
            Backend::ProcessCodex => rewind_codex(session, from, next),
            _ => Err(Error::Unsupported(format!(
                "a {} conversation can't be rewound",
                self.backend
            ))),
        }
    }

    /// `harness:adi` encodes image bytes in its request body, `process:codex` hands local image
    /// paths natively to `turn/start` (`localImage` items), and the Claude print backends send
    /// base64 image blocks over `--input-format stream-json` stdin — so all four deliver images
    /// inline without needing a file-reading tool call. `process:antigravity` still takes its
    /// message as plain text and is told where the file is on disk instead.
    fn image_delivery(&self) -> ImageDelivery {
        match self.backend {
            Backend::HarnessAdi
            | Backend::ProcessCodex
            | Backend::ProcessClaude
            | Backend::HarnessClaudeSdk => ImageDelivery::Inline,
            Backend::ProcessAntigravity => ImageDelivery::Path,
            _ => ImageDelivery::None,
        }
    }

    fn emits(&self) -> EventKinds {
        match self.backend {
            Backend::ProcessClaude
            | Backend::HarnessClaudeSdk
            | Backend::ProcessAntigravity
            | Backend::ProcessCodex => EventKinds {
                message: true,
                tool_call: true,
                thinking: true,
                metrics: true,
            },
            Backend::HarnessAdi => EventKinds {
                message: true,
                tool_call: true,
                thinking: false,
                metrics: true,
            },
            _ => EventKinds::default(),
        }
    }

    /// The log after `cursor`, translated.
    ///
    /// The cursor is a byte offset, which is all a log-backed runner needs and survives any process
    /// reading it. Two consequences worth knowing:
    ///
    /// - Only **whole lines** are consumed while the child is still writing, so a half-flushed
    ///   event is re-read next time instead of being parsed as garbage. Once the child has exited
    ///   the remainder is taken as-is, or a log with no trailing newline would replay for ever.
    /// - Each batch is parsed **on its own**, so a tool result whose call started in an earlier
    ///   batch is folded as that engine's parser sees fit rather than reaching back. A reader that
    ///   wants the whole picture asks with `None`, which re-reads the log from the top.
    fn events(&self, session: &dyn Session, cursor: Option<&Value>) -> Result<EventBatch> {
        // No cursor is a request for the *whole* turn, not for the first chunk of one. The
        // distinction is load-bearing: the parser pairs a `tool_result` to its `tool_use` through
        // an index it builds per call, so a turn split across calls loses every pairing that
        // straddles the split — chunking is only safe for a caller that wanted chunks.
        let whole = cursor.is_none();
        let mut cursor = cursor
            .and_then(|value| serde_json::from_value::<Cursor>(value.clone()).ok())
            .unwrap_or_default();
        // The reaper clears the pid, but the session remembers that it started. Use the same
        // identity-aware liveness check as the run listing so a reused pid cannot hold its log
        // open either. A session that never started still has no completion to announce.
        let state = State::read(session);
        let done = (state.pid.is_some() || session.has_started()) && !state.is_alive(session);

        let (bytes, offset) = read_after(session.log_path(), cursor.offset, done, whole);
        cursor.offset = offset;

        let content = self.parse(&bytes);
        let missing_terminal = done
            && whole
            && self.emits().metrics
            && content.metrics.is_none()
            && content.text.trim().is_empty();
        let failed = content.metrics.as_ref().is_some_and(|m| m.is_error) || missing_terminal;
        let error = if content.metrics.as_ref().is_some_and(|m| m.is_error) {
            let trimmed = content.text.trim().to_string();
            (!trimmed.is_empty()).then_some(trimmed)
        } else if missing_terminal {
            Some("run exited without a terminal result record".to_string())
        } else {
            None
        };

        let mut events = translate(content);
        if done && !cursor.finished {
            cursor.finished = true;
            events.push(RunEvent::Finished { ok: !failed, error });
        }
        Ok(EventBatch {
            events,
            cursor: cursor.into_value(),
        })
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
struct CodexTurnAnchor {
    /// Unix **seconds** when this Codex turn was launched, which is never before the message it
    /// answers was written down ([`Turn::at`](crate::store::Turn::at), in milliseconds).
    at: u64,
    /// Codex `turn/start` id emitted in `turn.started`.
    turn_id: String,
}

/// What this runner keeps about a session: the child it started, and the engine session that child
/// established. Nothing else — everything durable is the store's.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
struct State {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pid: Option<u32>,
    /// When the process at [`pid`](Self::pid) started, in unix milliseconds.
    ///
    /// The pid's other half. On its own a pid identifies a *slot* the kernel reissues once the
    /// child exits, and nothing rewrites this record at that moment — a one-shot run's slot is
    /// simply left as it was, and an app that was killed never got to write anything — so by the
    /// time a listing reads it the number may name a stranger. It did: two finished runs showed as
    /// running for days because their pids had been handed to a browser tab and an audio helper.
    ///
    /// Absent on a record written before this was kept, and on a platform that cannot report it.
    /// See [`DetachedRunner::is_alive`] for what is made of that.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    started: Option<u64>,
    /// Claude's client-minted session id.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    session_id: Option<String>,
    /// Set by a rewind, spent by the next turn: the entry of Claude's session to resume at.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    resume_at: Option<String>,
    /// Set by a rewind that kept nothing of the engine's session, spent by the next turn: establish
    /// a new session/thread although this one [has started](Session::has_started).
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    reopen: bool,
    /// Codex's generated thread id. Deliberately not shared with Claude's client-minted id: the
    /// backend pinned to a conversation can change during failover, while this state slot remains.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    codex_thread_id: Option<String>,
    /// Ordered `(launch_unix_secs, codex_turn_id)` anchors recorded for this Codex thread so
    /// [`DetachedRunner::rewind`] can call `thread/revert` with `beforeTurnId`. Those that a
    /// [pending cut](Self::codex_revert_before) condemns stay until it is made.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    codex_turns: Vec<CodexTurnAnchor>,
    /// Whether [`codex_turns`](Self::codex_turns) goes back to the opening of the thread, so that a
    /// message with no turn there is one that Codex was never given.
    ///
    /// Absent on a thread from before this was kept: its turns may be older than the anchors, or
    /// have been lost with a launcher that was gone when they ended. An older build that writes the
    /// slot drops the mark, as it should.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    codex_turns_whole: bool,
    /// Launch timestamp (unix seconds) of the latest Codex turn while waiting for its `turn_id`.
    /// A rewind clears it, which is what says that the turn the log still names was cut and is not
    /// to be filed again.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    codex_turn_at: Option<u64>,
    /// Set by a mid-thread Codex rewind: the turn that the thread is to be reverted to before.
    /// Every launch asks for it until one of them starts a turn, which Codex does only once it has
    /// made the cut. Spent any earlier, a launch that was refused or stopped would leave the next
    /// one to go on with what was edited away.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    codex_revert_before: Option<String>,
    /// Whether a launch has asked for that cut and ended without an answer. Codex may have made it,
    /// and then it no longer has the turn.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    codex_revert_asked: bool,
    /// Stable identity of the login beside which [`codex_thread_id`](Self::codex_thread_id) lives.
    /// Never a secret value; this is the pinned LLM backend's credential key.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    codex_credential: Option<String>,
    /// SHA-256 fingerprint of the Codex CLI's effective state directories and login/account, or an
    /// explicit `unverifiable` marker when a first turn used an opaque keyring-backed login.
    ///
    /// This deliberately stores no API key, access token, or auth-file contents. The digest is a
    /// guardrail, not a credential: a later turn may resume [`codex_thread_id`](Self::codex_thread_id)
    /// only when it is still looking at the same Codex state and account.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    codex_auth_context: Option<String>,
    /// Antigravity's generated conversation id (`init.conversation_id`), resumed via
    /// `--conversation <id>` on follow-up turns.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    antigravity_conversation_id: Option<String>,
    /// Stable identity of the login beside which [`antigravity_conversation_id`](Self::antigravity_conversation_id)
    /// lives. Never a secret value; this is the pinned LLM backend's credential key.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    antigravity_credential: Option<String>,
}

impl State {
    fn is_alive(&self, session: &dyn Session) -> bool {
        let Some(pid) = self.pid else {
            return false;
        };
        match self.started {
            Some(started) => detached::pid_alive_as(pid, started),
            None => detached::pid_alive(pid) && started_before_the_log_stopped(pid, session),
        }
    }

    /// The slot's contents, or an empty state. A slot written by a different runner is not an
    /// error: it reads as "nothing of mine here", which is exactly what it is.
    fn read(session: &dyn Session) -> Self {
        Self::parse(session.state())
    }

    fn parse(slot: Option<Value>) -> Self {
        slot.and_then(|value| serde_json::from_value(value).ok())
            .unwrap_or_default()
    }

    /// Drop everything that is about one Codex thread, for a turn that opens another.
    fn forget_codex_thread(&mut self) {
        self.codex_thread_id = None;
        self.codex_turns.clear();
        self.codex_turns_whole = false;
        self.codex_turn_at = None;
        self.codex_revert_before = None;
        self.codex_revert_asked = false;
    }

    fn into_value(self) -> Value {
        serde_json::to_value(self).unwrap_or(Value::Null)
    }
}

/// [`Runner::rewind`] for `harness:claude-sdk`, whose engine keeps its sessions under `projects`.
fn rewind_claude(session: &dyn Session, from: u64, projects: Option<&Path>) -> Result<()> {
    let mut state = State::read(session);
    let established = state
        .session_id
        .as_deref()
        .map(str::trim)
        .filter(|id| !id.is_empty());
    let anchor = match established {
        Some(id) => harness::claude_rewind::anchor(projects, id, from)?,
        None => None,
    };
    if anchor.is_none() {
        state.session_id = None;
    }
    state.reopen = anchor.is_none();
    state.resume_at = anchor;
    session.set_state(state.into_value())
}

/// [`Runner::rewind`] for `process:codex`: leave the next turn a cut to ask for, or have it open a
/// thread of its own when nothing of this one is kept.
///
/// The turns on record say where to cut, and [not every record](State::codex_turns_whole) goes back
/// to the start of its thread. In one that may have gaps, the first turn after a message need not be
/// the one that answered it: to cut there, or not at all, could leave Codex with what was edited
/// away. That is refused.
fn rewind_codex(session: &dyn Session, from: u64, next: Option<u64>) -> Result<()> {
    let mut state = State::read(session);
    let launched = state.codex_turn_at.is_some();
    absorb_codex_log(&mut state, session.log_path());
    let opened = !state.reopen && codex_thread(&state, session).is_some();
    let whole = state.codex_turns_whole;

    let turns = &state.codex_turns;
    // Down to the anchors' whole seconds: compared in milliseconds, every anchor would lie before
    // the message and nothing would be cut.
    let first = turns.iter().position(|turn| turn.at >= from / 1000);
    let pending = state
        .codex_revert_before
        .as_ref()
        .and_then(|cut| turns.iter().position(|turn| turn.turn_id == *cut));
    let kept = &turns[..pending.unwrap_or(turns.len())];
    let cut = first
        .and_then(|index| kept.get(index))
        .filter(|turn| whole || next.is_none_or(|next| turn.at < next / 1000))
        .map(|turn| turn.turn_id.clone());

    if from == 0 || !opened || (whole && first == Some(0)) {
        state.forget_codex_thread();
        state.reopen = true;
    } else if cut.is_some() {
        state.codex_revert_before = cut;
        state.codex_revert_asked = false;
    } else {
        // Codex may never have been given the message: every turn after a pending cut failed to
        // start, and so did the last one if the log of its launch names no turn. An empty record
        // proves nothing, because a Codex that does not name its turns leaves one too.
        let never_given =
            whole || (first.is_none() && (pending.is_some() || (launched && next.is_none())));
        if turns.is_empty() || !never_given {
            return Err(Error::Unsupported(
                "this older Codex conversation has no recorded turn ids to rewind to".into(),
            ));
        }
    }
    state.codex_turn_at = None;
    session.set_state(state.into_value())
}

/// Strike an exited child from the state slot, if it is still the child the slot is describing.
///
/// Called from the reaper thread the moment a child is gone, so a finished run reads as finished
/// without waiting for anybody to ask. Engine thread ids stay: they are what later turns resume,
/// and they did not die with the process. Codex's first child generated its id, so that one is
/// captured from the completed log here before the pid is cleared.
///
/// The guard is the whole subtlety. A resumable headless conversation spawns a fresh child per turn
/// into the same slot, so by the time this thread wakes up, turn N+1 may already have written its
/// own pid there — and clearing it would leave a live child that nothing lists and nothing can
/// stop. The comparison and write are atomic: re-reading and then blindly writing would still let
/// turn N+1 land in the narrow gap between those operations.
fn forget_child(
    writer: &dyn StateWriter,
    child: Spawned,
    codex_thread_id: Option<String>,
    codex_turn_id: Option<String>,
    antigravity_conversation_id: Option<String>,
) {
    let Some(observed) = writer.state() else {
        return;
    };
    let Ok(mut state) = serde_json::from_value::<State>(observed.clone()) else {
        return;
    };
    if state.pid != Some(child.pid) || state.started != child.started {
        return;
    }
    state.pid = None;
    state.started = None;
    file_codex_launch(&mut state, codex_thread_id, codex_turn_id);
    if let Some(conv_id) = antigravity_conversation_id {
        state.antigravity_conversation_id = Some(conv_id);
    }
    let _ = writer.compare_and_set_state(&observed, state.into_value());
}

fn now_unix_secs() -> u64 {
    SystemTime::now()
        .duration_since(SystemTime::UNIX_EPOCH)
        .map_or(0, |d| d.as_secs())
}

/// File the thread and the turn that the log of the latest Codex launch names, unless a rewind has
/// cut that turn since.
///
/// A launch may have gone on in a fork of the thread it was given, so the thread it names is the one
/// to resume. A turn it names is the proof that a pending cut was made, and what was cut goes.
fn file_codex_launch(state: &mut State, thread_id: Option<String>, turn_id: Option<String>) {
    let Some(at) = state.codex_turn_at else {
        return;
    };
    if let Some(thread_id) = thread_id {
        state.codex_thread_id = Some(thread_id);
    }
    let Some(turn_id) = turn_id else {
        return;
    };
    if state.codex_turns.iter().any(|t| t.turn_id == turn_id) {
        return;
    }
    if let Some(cut) = state.codex_revert_before.take() {
        state.codex_revert_asked = false;
        if let Some(index) = state.codex_turns.iter().position(|t| t.turn_id == cut) {
            state.codex_turns.truncate(index);
        }
    }
    state.codex_turns.push(CodexTurnAnchor { at, turn_id });
}

/// [File](file_codex_launch) what the log says, for a launch that may have had nobody left to do so
/// when it ended.
fn absorb_codex_log(state: &mut State, log_path: &Path) {
    if state.codex_turn_at.is_none() {
        return;
    }
    let Some(log) = log_head(log_path) else {
        return;
    };
    let thread_id = codex_stream::thread_id(&log);
    let turn_id = codex_stream::turn_id(&log);
    // The cut is asked for as soon as the thread is open, and the turn starts as soon as it is made.
    // A log that ends in between does not say whether it was.
    if state.codex_revert_before.is_some()
        && thread_id.is_some()
        && turn_id.is_none()
        && !codex_stream::revert_refused(&log)
    {
        state.codex_revert_asked = true;
    }
    file_codex_launch(state, thread_id, turn_id);
}

/// The beginning of a log, where the engines announce the ids they go by. The cap is important: a
/// tool-heavy run can leave a multi-megabyte log.
fn log_head(path: &Path) -> Option<Vec<u8>> {
    let mut bytes = Vec::new();
    File::open(path)
        .ok()?
        .take(MAX_PARSE_BYTES)
        .read_to_end(&mut bytes)
        .ok()?;
    Some(bytes)
}

/// The thread a Codex log names. Besides the thread of a launch, this recovers sessions created by
/// older ADI builds that did not yet persist the id in the runner state slot.
fn codex_thread_id(path: &Path) -> Option<String> {
    codex_stream::thread_id(&log_head(path)?)
}

fn codex_turn_id(path: &Path) -> Option<String> {
    codex_stream::turn_id(&log_head(path)?)
}

/// The thread id already established by this session, including the log-only form written by ADI
/// versions from before the state slot kept it explicitly.
fn codex_thread(state: &State, session: &dyn Session) -> Option<String> {
    state
        .codex_thread_id
        .as_deref()
        .map(str::trim)
        .filter(|id| !id.is_empty())
        .map(ToString::to_string)
        .or_else(|| codex_thread_id(session.log_path()))
}

/// The ambient Codex CLI login is one credential shared by every unchained process:codex run.
/// Chained runs carry their already-resolved credential key in the spec instead.
fn codex_credential(spec: &RunSpec) -> &str {
    spec.credential
        .as_deref()
        .unwrap_or("runtime:process:codex")
}

fn antigravity_conversation_id(path: &Path) -> Option<String> {
    antigravity_stream::conversation_id(&log_head(path)?)
}

fn antigravity_conversation(state: &State, session: &dyn Session) -> Option<String> {
    state
        .antigravity_conversation_id
        .as_deref()
        .map(str::trim)
        .filter(|id| !id.is_empty())
        .map(ToString::to_string)
        .or_else(|| antigravity_conversation_id(session.log_path()))
}

fn antigravity_credential(spec: &RunSpec) -> &str {
    spec.credential
        .as_deref()
        .unwrap_or("runtime:process:antigravity")
}

/// The two names a Codex thread has to stay under: ADI's logical backend credential and the
/// concrete CLI state/login context that credential resolved to for this turn.
struct CodexIdentity {
    credential: String,
    auth_context: Option<String>,
}

impl CodexIdentity {
    fn of(spec: &RunSpec) -> Self {
        Self {
            credential: codex_credential(spec).to_string(),
            auth_context: codex_auth_context(spec),
        }
    }
}

/// A non-secret, stable fingerprint of where `codex exec resume` will look and who it will run as.
///
/// `RunSpec::credential` names the pinned backend row, but an agent edit can change the actual
/// child environment beneath that same row. In particular `CODEX_HOME`, `CODEX_SQLITE_HOME`, or an
/// API-key/token variable can point the next turn at another local thread store or another account.
/// Bind the durable thread id to both. OAuth refreshes do not invalidate a conversation: for a
/// normal `auth.json` login only the auth mode and stable user + workspace ids feed the digest,
/// never the rotating access/refresh tokens. Unusual auth files with no stable identity are hashed
/// whole, which errs on the safe side and asks for a new conversation after they change.
const CODEX_AUTH_UNVERIFIABLE: &str = "unverifiable:v1";

/// Scheme tag that prefixes every auth-context digest this binary computes, so a stored context is
/// self-identifying. A value without it was written by an older binary under a different formula
/// (or none at all); such a thread is migrated forward on its next resume rather than refused,
/// because its digest cannot be expected to equal a current one even for the very same login. Bump
/// the version whenever the digest inputs change, so pre-change threads migrate instead of reading
/// as an account switch.
const CODEX_AUTH_SCHEME: &str = "adi.codex-auth.v5";

/// Non-managed `config.toml` keys that can affect login identity, state storage, provider routing,
/// or project-root discovery. Everything else in user/project `config.toml` (approvals, sandbox,
/// `[projects]` trust entries, `[notice]`, `[tui]`, `[desktop]`, `[hooks]`, `[plugins]`, model
/// selection, etc.) is routinely mutated by Codex itself and is not login identity.
const CODEX_CONFIG_IDENTITY_KEYS: &[&str] = &[
    "sqlite_home",
    "cli_auth_credentials_store",
    "auth_credentials_store",
    "model_provider",
    "model_providers",
    "profile",
    "profiles",
    "project_root_markers",
    "forced_login_method",
    "forced_chatgpt_workspace_id",
    "allowed_login_methods",
    "allowed_workspace_id",
    "allowed_chatgpt_workspace_ids",
    "chatgpt_base_url",
    "openai_base_url",
    "oss_provider",
];

/// Platform variables ADI injects into `RunSpec::env` that carry run/workspace/lease plumbing
/// rather than Codex provider credentials. Excluded from the identity environment digest unless a
/// custom `model_providers.<name>.env_key` explicitly names one of them, so moving between
/// `adi-app` and `adi-mono` CLI (`ADI_LEASE` / `ADI_LEASE_URL`) or updating project knowledge
/// bases (`ADI_KNOWLEDGE` / `ADI_MEMORY`) between turns never strands an open thread.
const ADI_PLATFORM_ENV_KEYS: &[&str] = &[
    "ADI_AGENT",
    "ADI_DB",
    "ADI_DB_DIR",
    "ADI_KNOWLEDGE",
    "ADI_LEASE",
    "ADI_LEASE_URL",
    "ADI_MEMORY",
    "ADI_PROJECT",
    "ADI_PROJECT_DIR",
    "ADI_PROJECTS_DIR",
    "ADI_RUN_ID",
    "ADI_WORKDIR",
];

/// Whether `stored` carries [`CODEX_AUTH_SCHEME`] — i.e. was written by this binary's current
/// auth-context formula and may be compared digest-for-digest. Anything else is a legacy context to
/// migrate, not to compare.
fn codex_auth_context_is_current_scheme(stored: &str) -> bool {
    stored
        .strip_prefix(CODEX_AUTH_SCHEME)
        .is_some_and(|rest| rest.starts_with(':'))
}

/// Whether `stored` was written by an older binary's auth-context formula and may be migrated
/// forward on resume. Unverifiable turns (`unverifiable:v1`) and empty values are never migrated.
fn codex_auth_context_is_migratable_legacy(stored: &str) -> bool {
    !stored.is_empty()
        && stored != CODEX_AUTH_UNVERIFIABLE
        && !codex_auth_context_is_current_scheme(stored)
}

fn codex_auth_context_parts(encoded: &str) -> Option<BTreeMap<&str, &str>> {
    let rest = encoded.strip_prefix(CODEX_AUTH_SCHEME)?.strip_prefix(':')?;
    let mut parts = BTreeMap::new();
    for entry in rest.split(',') {
        let (key, value) = entry.split_once('=')?;
        parts.insert(key, value);
    }
    (!parts.is_empty()).then_some(parts)
}

/// Human-readable, secret-free summary of which component(s) differed between two current-scheme
/// Codex auth-context fingerprints.
fn codex_auth_context_diff(stored: &str, current: &str) -> String {
    const COMPONENTS: &[(&str, &str)] = &[
        ("home", "Codex home/state path"),
        ("exe", "Codex CLI binary/version"),
        ("env", "run environment/credentials"),
        ("cfg", "Codex config"),
        ("auth", "Codex auth.json login"),
    ];
    let (Some(old), Some(new)) = (
        codex_auth_context_parts(stored),
        codex_auth_context_parts(current),
    ) else {
        return "fingerprint format changed".to_string();
    };
    let mut changed = Vec::new();
    for &(key, label) in COMPONENTS {
        if old.get(key) != new.get(key) {
            changed.push(label);
        }
    }
    if changed.is_empty() {
        "context fingerprint changed".to_string()
    } else {
        format!("{} changed", changed.join(", "))
    }
}

fn finish_component_digest(digest: Sha256) -> String {
    let bytes = digest.finalize();
    // 16 bytes (128 bits = 32 hex chars) per component gives 2^64 collision resistance while
    // keeping the persisted state slot compact and self-diagnosing.
    let mut out = String::with_capacity(32);
    for byte in &bytes[..16] {
        // Writing into a String cannot fail.
        write!(&mut out, "{byte:02x}").expect("write a digest");
    }
    out
}

fn filter_codex_identity_config(value: &toml::Value) -> toml::Value {
    let mut filtered = value.clone();
    if let Some(table) = filtered.as_table_mut() {
        table.retain(|key, _| CODEX_CONFIG_IDENTITY_KEYS.contains(&key));
    }
    filtered
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum CodexProviderAuth {
    /// Codex's own `auth.json` or direct `CODEX_*` credential variables.
    OpenAi,
    /// Static config and/or child environment, both of which the fingerprint covers.
    Bound,
    /// A command, OS/cloud credential chain, or provider definition ADI cannot identify safely.
    Unverifiable,
}

fn codex_auth_context(spec: &RunSpec) -> Option<String> {
    let managed_preferences = codex_managed_preferences().ok()?;
    codex_auth_context_with_preferences(spec, managed_preferences)
}

/// Why [`codex_auth_context`] came back `None`, for an `argv` refusal to report instead of the
/// generic "cannot be verified". Checked only on this already-failing turn, against the two
/// causes a ChatGPT login actually hits in practice (an unaudited CLI build, a plan whose policy
/// Codex fetches remotely) — everything else `codex_auth_context` refuses for still gets an
/// honest, if less specific, answer.
///
/// Deliberately re-derives these from the CLI and `auth.json` rather than threading a reason out
/// of `codex_auth_context_with_preferences`'s half-dozen early returns: that would turn every one
/// of its ~40 existing callers and tests into a reason-carrying type for one error message. The
/// cost is a second bounded `codex --version` probe when the version is in fact the cause — paid
/// once, on a turn that is refusing to run anyway.
fn codex_unverifiable_reason(spec: &RunSpec) -> String {
    if let Some(path) = resolve_codex_executable(spec)
        && let Some(version) = codex_version_output(&path, spec)
        && !codex_audited_oauth_semantics(&version)
    {
        let shown = String::from_utf8_lossy(&version).trim().to_string();
        return format!("{shown} is not a version ADI has verified for resume");
    }
    let plan = codex_home(spec).and_then(|codex_home| {
        let bytes = std::fs::read(codex_home.join("auth.json")).ok()?;
        let auth: Value = serde_json::from_slice(&bytes).ok()?;
        let id_token = auth.get("tokens")?.get("id_token")?.as_str()?;
        chatgpt_id_claims(id_token)?.plan
    });
    if plan.as_deref().is_some_and(cloud_config_eligible_plan) {
        return "this plan type receives remote workspace policy between turns".to_string();
    }
    "its login/session context cannot be verified locally".to_string()
}

fn codex_auth_context_with_preferences(
    spec: &RunSpec,
    managed_preferences: CodexManagedPreferences,
) -> Option<String> {
    if ["OPENAI_FEDERATION_RULE_ID", "OPENAI_IDENTITY_TOKEN_FILE"]
        .into_iter()
        .any(|key| effective_env(spec, key).is_some_and(|value| !value.trim().is_empty()))
    {
        // Workload identity exchanges a local assertion for remote account/policy state. A stable
        // rule id or token-file path cannot prove that the exchanged identity stayed the same.
        return None;
    }
    let codex_home = codex_home(spec)?;
    let config = CodexConfigSnapshot::read(&codex_home, &spec.cwd, managed_preferences);
    if !config.valid {
        return None;
    }
    let sqlite_home = config
        .string("sqlite_home")
        .filter(|value| !value.is_empty())
        .map(|value| absolute_for_child(spec, value))
        .or_else(|| {
            effective_env(spec, "CODEX_SQLITE_HOME")
                .filter(|value| !value.is_empty())
                .map(|value| absolute_for_child(spec, &value))
        })
        .unwrap_or_else(|| codex_home.clone());

    let provider_auth = config.provider_auth();
    if provider_auth == CodexProviderAuth::Unverifiable {
        return None;
    }

    let mut home_digest = Sha256::new();
    hash_part(
        &mut home_digest,
        "domain",
        b"adi.process-codex.auth-context.v5.home",
    );
    hash_part(
        &mut home_digest,
        "codex_home",
        codex_home.to_string_lossy().as_bytes(),
    );
    hash_part(
        &mut home_digest,
        "sqlite_home",
        sqlite_home.to_string_lossy().as_bytes(),
    );

    let mut exe_digest = Sha256::new();
    hash_part(
        &mut exe_digest,
        "domain",
        b"adi.process-codex.auth-context.v5.exe",
    );
    let codex_version = hash_codex_executable(&mut exe_digest, spec)?;

    // Provider auth/routing can name arbitrary variables (`env_key`, AWS credentials, local OSS
    // endpoints, future built-ins), so the per-run overlay is hashed wholesale with no allowlist,
    // excluding only ADI's own injected platform plumbing vars (unless explicitly named as a
    // provider `env_key`). The app server's inherited ambient environment and `PATH` are
    // deliberately left out: they drift across restarts without changing login identity.
    let mut env_digest = Sha256::new();
    hash_part(
        &mut env_digest,
        "domain",
        b"adi.process-codex.auth-context.v5.env",
    );
    let provider_env_keys = config.provider_env_keys();
    hash_identity_environment(&mut env_digest, spec, &provider_env_keys);

    let mut cfg_digest = Sha256::new();
    hash_part(
        &mut cfg_digest,
        "domain",
        b"adi.process-codex.auth-context.v5.cfg",
    );
    config.hash_into(&mut cfg_digest);

    let mut auth_digest = Sha256::new();
    hash_part(
        &mut auth_digest,
        "domain",
        b"adi.process-codex.auth-context.v5.auth",
    );
    hash_part(
        &mut auth_digest,
        "provider_auth",
        match provider_auth {
            CodexProviderAuth::OpenAi => b"openai",
            CodexProviderAuth::Bound => b"bound",
            CodexProviderAuth::Unverifiable => b"unverifiable",
        },
    );
    if provider_auth == CodexProviderAuth::OpenAi {
        // A keyring/auto/ephemeral login has no stable public account identifier ADI can read.
        // Even a credential-looking env var can be ignored by a forced login policy.
        if !config.auth_store_is_file() {
            return None;
        }
        let api_key_present =
            effective_env(spec, "CODEX_API_KEY").is_some_and(|value| !value.trim().is_empty());
        let access_token =
            effective_env(spec, "CODEX_ACCESS_TOKEN").filter(|value| !value.trim().is_empty());
        if access_token
            .as_deref()
            .is_some_and(|token| !direct_codex_access_token_is_resumable(token))
        {
            return None;
        }
        let direct_auth_present = api_key_present || access_token.is_some();
        // Bind a file login whenever it exists, even if a direct credential is also present. The
        // extra binding is conservative; omitting it could let an unused env var hide an account
        // switch. Workspace plans with remote policy are deliberately not resumable because that
        // policy is fetched by Codex and cannot be fingerprinted before a turn starts.
        let auth_file = hash_auth_file(
            &mut auth_digest,
            &codex_home.join("auth.json"),
            codex_audited_oauth_semantics(&codex_version),
        );
        if auth_file.cloud_config_eligible || (!direct_auth_present && !auth_file.present) {
            return None;
        }
    }

    Some(format!(
        "{CODEX_AUTH_SCHEME}:home={},exe={},env={},cfg={},auth={}",
        finish_component_digest(home_digest),
        finish_component_digest(exe_digest),
        finish_component_digest(env_digest),
        finish_component_digest(cfg_digest),
        finish_component_digest(auth_digest),
    ))
}

/// Every readable local Codex config layer that can affect this run.
///
/// Codex layers system, user, profile, project `.codex`, and managed files. Hashing only the user's
/// `config.toml` would miss a project changing `sqlite_home` or a managed layer changing the allowed
/// login between turns. Missing files are part of the snapshot too: creating one later is a context
/// change, not an invisible addition.
struct CodexConfigSnapshot {
    layers: Vec<CodexConfigLayer>,
    valid: bool,
}

impl CodexConfigSnapshot {
    fn read(home: &Path, cwd: &Path, managed_preferences: CodexManagedPreferences) -> Self {
        let mut layers = Vec::new();
        let mut seen = BTreeSet::new();

        #[cfg(windows)]
        let program_data = codex_program_data();

        #[cfg(unix)]
        push_codex_config_layer(
            &mut layers,
            &mut seen,
            PathBuf::from("/etc/codex/config.toml"),
            true,
            true,
        );
        #[cfg(windows)]
        push_codex_config_layer(
            &mut layers,
            &mut seen,
            program_data
                .join("OpenAI")
                .join("Codex")
                .join("config.toml"),
            true,
            true,
        );

        push_codex_config_layer(
            &mut layers,
            &mut seen,
            home.join("config.toml"),
            true,
            false,
        );

        let mut has_project_identity_config = false;
        let ancestors: Vec<&Path> = cwd.ancestors().collect();
        for ancestor in ancestors.into_iter().rev() {
            let path = ancestor.join(".codex").join("config.toml");
            if seen.insert(path.clone()) {
                let layer = CodexConfigLayer::read(path, false, false);
                if !layer.valid
                    || layer.value.as_ref().is_some_and(|value| {
                        filter_codex_identity_config(value)
                            .as_table()
                            .is_some_and(|table| !table.is_empty())
                    })
                {
                    has_project_identity_config = true;
                }
                layers.push(layer);
            }
        }
        // Legacy managed config and requirements outrank ordinary local layers. Include both the
        // documented system locations and old CODEX_HOME-adjacent spellings seen in installations.
        #[cfg(unix)]
        push_codex_config_layer(
            &mut layers,
            &mut seen,
            PathBuf::from("/etc/codex/managed_config.toml"),
            true,
            true,
        );
        #[cfg(unix)]
        push_codex_config_layer(
            &mut layers,
            &mut seen,
            PathBuf::from("/etc/codex/requirements.toml"),
            false,
            true,
        );
        #[cfg(windows)]
        {
            let root = program_data.join("OpenAI").join("Codex");
            push_codex_config_layer(
                &mut layers,
                &mut seen,
                root.join("managed_config.toml"),
                false,
                true,
            );
            push_codex_config_layer(
                &mut layers,
                &mut seen,
                root.join("requirements.toml"),
                false,
                true,
            );
        }
        // Keep old CODEX_HOME-adjacent spellings in the digest so creating/removing one invalidates
        // a binding, but v0.154 does not load either as provider config.
        for name in ["managed_config.toml", "requirements.toml"] {
            push_codex_config_layer(&mut layers, &mut seen, home.join(name), false, true);
        }
        push_codex_managed_preference_layer(
            &mut layers,
            "config_toml_base64",
            managed_preferences.config_toml_base64,
            true,
        );
        push_codex_managed_preference_layer(
            &mut layers,
            "requirements_toml_base64",
            managed_preferences.requirements_toml_base64,
            false,
        );

        // Whether a project layer is enabled depends on the discovered project root. Bind every
        // possible marker named by any local layer (plus Codex's `.git` default) whenever an
        // ancestor `.codex/config.toml` carries identity/state keys, so creating or removing a
        // marker cannot silently activate different auth/state config between turns. When no
        // ancestor `.codex/config.toml` has identity keys, skip markers so `git init` in a fresh
        // workspace does not invalidate an open thread.
        if has_project_identity_config {
            let mut markers = BTreeSet::from([".git".to_string(), ".git/HEAD".to_string()]);
            for marker in layers
                .iter()
                .filter_map(|layer| layer.value.as_ref())
                .filter_map(|value| value.get("project_root_markers"))
                .filter_map(toml::Value::as_array)
                .flatten()
                .filter_map(toml::Value::as_str)
                .filter(|marker| !marker.is_empty())
            {
                markers.insert(marker.to_string());
            }
            let mut seen_markers = BTreeSet::new();
            for ancestor in cwd.ancestors() {
                for marker in &markers {
                    push_codex_marker_state(&mut layers, &mut seen_markers, ancestor.join(marker));
                }
            }
        }

        let valid = layers.iter().all(|layer| layer.valid);
        Self { layers, valid }
    }

    fn string(&self, key: &str) -> Option<&str> {
        self.layers
            .iter()
            .rev()
            .filter_map(|layer| layer.value.as_ref())
            .find_map(|value| value.get(key).and_then(toml::Value::as_str))
    }

    fn hash_into(&self, digest: &mut Sha256) {
        for layer in &self.layers {
            hash_part(
                digest,
                "config_path",
                layer.path.to_string_lossy().as_bytes(),
            );
            if layer.is_managed {
                match &layer.bytes {
                    Some(bytes) => {
                        // Execution policy is not login identity. Changing approvals or sandbox
                        // must not strand a conversation after its operator updates permissions.
                        if let Some(mut value) = layer.value.clone() {
                            if let Some(table) = value.as_table_mut() {
                                table.remove("approval_policy");
                                table.remove("sandbox_mode");
                            }
                            hash_part(digest, "config_bytes", value.to_string().as_bytes());
                        } else {
                            hash_part(digest, "config_bytes", bytes);
                        }
                    }
                    None => hash_part(digest, "config_bytes", b"<missing>"),
                }
            } else {
                // Non-managed user/project config.toml files are routinely mutated by Codex itself
                // (e.g. `[projects."<cwd>"] trust_level = "trusted"`, `[notice]`, `[tui]`,
                // `[desktop]`, `[hooks]`, `[plugins]`, model selection). Hash only auth/state/
                // provider/root-discovery keys, and treat a missing file the same as a file with
                // no identity keys so Codex creating config.toml to record trust does not break
                // resume.
                let normalized = layer
                    .value
                    .as_ref()
                    .map(filter_codex_identity_config)
                    .filter(|value| value.as_table().is_some_and(|table| !table.is_empty()))
                    .map(|value| value.to_string())
                    .unwrap_or_default();
                hash_part(digest, "config_bytes", normalized.as_bytes());
            }
        }
    }

    fn provider_env_keys(&self) -> BTreeSet<String> {
        let mut keys = BTreeSet::new();
        for value in self
            .layers
            .iter()
            .filter(|layer| layer.can_select_provider)
            .filter_map(|layer| layer.value.as_ref())
        {
            if let Some(providers) = value.get("model_providers").and_then(toml::Value::as_table) {
                for definition in providers.values() {
                    if let Some(env_key) = definition
                        .get("env_key")
                        .and_then(toml::Value::as_str)
                        .filter(|key| !key.is_empty())
                    {
                        keys.insert(normalized_env_key(env_key));
                    }
                }
            }
        }
        keys
    }

    /// Any opaque auth store anywhere in the local layer stack makes account identity unverifiable.
    /// This is intentionally stricter than reproducing precedence: a lower layer that Codex ignores
    /// can cause a false refusal, while treating a keyring-selected account as file-backed can cross
    /// an account boundary.
    fn auth_store_is_file(&self) -> bool {
        self.layers
            .iter()
            .filter_map(|layer| layer.value.as_ref())
            .flat_map(|value| {
                ["cli_auth_credentials_store", "auth_credentials_store"]
                    .into_iter()
                    .filter_map(move |key| value.get(key).and_then(toml::Value::as_str))
            })
            .all(|mode| mode == "file")
    }

    fn provider_auth(&self) -> CodexProviderAuth {
        let mut providers = BTreeSet::new();
        for value in self
            .layers
            .iter()
            .filter(|layer| layer.can_select_provider)
            .filter_map(|layer| layer.value.as_ref())
        {
            if let Some(provider) = value
                .get("model_provider")
                .and_then(toml::Value::as_str)
                .filter(|provider| !provider.is_empty())
            {
                providers.insert(provider.to_string());
            }
            // Legacy profiles live inside config.toml. Considering every selected profile named
            // by a layer is conservative when precedence is ambiguous: it may refuse a resume,
            // but cannot mistake a dynamic credential source for a stable one.
            if let Some(profile) = value
                .get("profile")
                .and_then(toml::Value::as_str)
                .filter(|profile| !profile.is_empty())
                && let Some(provider) = value
                    .get("profiles")
                    .and_then(|profiles| profiles.get(profile))
                    .and_then(|profile| profile.get("model_provider"))
                    .and_then(toml::Value::as_str)
                    .filter(|provider| !provider.is_empty())
            {
                providers.insert(provider.to_string());
            }
        }
        if providers.is_empty() {
            providers.insert("openai".to_string());
        }

        let mut needs_openai = false;
        for provider in providers {
            match provider.as_str() {
                "openai" => needs_openai = true,
                "amazon-bedrock" | "amazon-bedrock-runtime" => {
                    return CodexProviderAuth::Unverifiable;
                }
                "ollama" | "lmstudio" => {}
                _ => {
                    let definitions = self
                        .layers
                        .iter()
                        .filter(|layer| layer.can_select_provider)
                        .filter_map(|layer| layer.value.as_ref())
                        .filter_map(|value| value.get("model_providers"))
                        .filter_map(|providers| providers.get(&provider))
                        .collect::<Vec<_>>();
                    if definitions.is_empty() {
                        return CodexProviderAuth::Unverifiable;
                    }
                    for definition in definitions {
                        if ["auth", "aws", "gateway_oauth"]
                            .into_iter()
                            .any(|key| definition.get(key).is_some())
                        {
                            return CodexProviderAuth::Unverifiable;
                        }
                        needs_openai |= definition
                            .get("requires_openai_auth")
                            .and_then(toml::Value::as_bool)
                            .unwrap_or(false);
                    }
                }
            }
        }
        if needs_openai {
            CodexProviderAuth::OpenAi
        } else {
            CodexProviderAuth::Bound
        }
    }
}

#[derive(Default)]
struct CodexManagedPreferences {
    config_toml_base64: Option<String>,
    requirements_toml_base64: Option<String>,
}

#[cfg(target_os = "macos")]
fn codex_managed_preferences() -> std::io::Result<CodexManagedPreferences> {
    Ok(CodexManagedPreferences {
        config_toml_base64: load_codex_managed_preference("config_toml_base64")?,
        requirements_toml_base64: load_codex_managed_preference("requirements_toml_base64")?,
    })
}

#[cfg(not(target_os = "macos"))]
fn codex_managed_preferences() -> std::io::Result<CodexManagedPreferences> {
    Ok(CodexManagedPreferences::default())
}

#[cfg(target_os = "macos")]
#[allow(unsafe_code)] // The CoreFoundation API used by Codex itself has no safe std wrapper.
fn load_codex_managed_preference(key: &str) -> std::io::Result<Option<String>> {
    use std::ffi::c_void;

    #[link(name = "CoreFoundation", kind = "framework")]
    unsafe extern "C" {
        fn CFPreferencesCopyAppValue(key: CFStringRef, application_id: CFStringRef) -> *mut c_void;
    }

    let value = unsafe {
        CFPreferencesCopyAppValue(
            CFString::new(key).as_concrete_TypeRef(),
            CFString::new("com.openai.codex").as_concrete_TypeRef(),
        )
    };
    if value.is_null() {
        return Ok(None);
    }
    let value = unsafe { CFType::wrap_under_create_rule(value.cast()) };
    let value = value.downcast_into::<CFString>().ok_or_else(|| {
        std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            format!("com.openai.codex managed preference {key} was not a string"),
        )
    })?;
    Ok(Some(value.to_string()))
}

struct CodexConfigLayer {
    path: PathBuf,
    bytes: Option<Vec<u8>>,
    value: Option<toml::Value>,
    valid: bool,
    /// Project `.codex/config.toml` is hashed and may configure ordinary settings, but Codex
    /// explicitly deny-lists provider/profile routing from that layer.
    can_select_provider: bool,
    /// System/MDM/requirements layers and root markers are hashed in full; user and project
    /// `config.toml` layers are filtered to [`CODEX_CONFIG_IDENTITY_KEYS`].
    is_managed: bool,
}

impl CodexConfigLayer {
    fn read(path: PathBuf, can_select_provider: bool, is_managed: bool) -> Self {
        match std::fs::read(&path) {
            Ok(bytes) => {
                let value = std::str::from_utf8(&bytes)
                    .ok()
                    .and_then(|text| toml::from_str(text).ok());
                Self {
                    path,
                    bytes: Some(bytes),
                    valid: value.is_some(),
                    value,
                    can_select_provider,
                    is_managed,
                }
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Self {
                path,
                bytes: None,
                value: None,
                valid: true,
                can_select_provider,
                is_managed,
            },
            Err(_) => Self {
                path,
                bytes: None,
                value: None,
                valid: false,
                can_select_provider,
                is_managed,
            },
        }
    }
}

fn push_codex_managed_preference_layer(
    layers: &mut Vec<CodexConfigLayer>,
    key: &str,
    encoded: Option<String>,
    can_select_provider: bool,
) {
    let Some(encoded) = encoded.filter(|value| !value.trim().is_empty()) else {
        return;
    };
    let decoded = base64::engine::general_purpose::STANDARD
        .decode(encoded.trim())
        .ok();
    let value = decoded
        .as_deref()
        .and_then(|bytes| std::str::from_utf8(bytes).ok())
        .and_then(|text| toml::from_str(text).ok());
    layers.push(CodexConfigLayer {
        path: PathBuf::from(format!("<com.openai.codex:{key}>")),
        bytes: Some(encoded.into_bytes()),
        valid: value.is_some(),
        value,
        can_select_provider,
        is_managed: true,
    });
}

fn push_codex_marker_state(
    layers: &mut Vec<CodexConfigLayer>,
    seen: &mut BTreeSet<PathBuf>,
    path: PathBuf,
) {
    if !seen.insert(path.clone()) {
        return;
    }
    let (bytes, valid) = match std::fs::symlink_metadata(&path) {
        Ok(metadata) if metadata.file_type().is_dir() => (b"directory".to_vec(), true),
        Ok(metadata) if metadata.file_type().is_file() => (b"file".to_vec(), true),
        Ok(metadata) if metadata.file_type().is_symlink() => (b"symlink".to_vec(), true),
        Ok(_) => (b"other".to_vec(), true),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => (b"missing".to_vec(), true),
        Err(_) => (b"unreadable".to_vec(), false),
    };
    layers.push(CodexConfigLayer {
        path,
        bytes: Some(bytes),
        value: None,
        valid,
        can_select_provider: false,
        is_managed: true,
    });
}

fn push_codex_config_layer(
    layers: &mut Vec<CodexConfigLayer>,
    seen: &mut BTreeSet<PathBuf>,
    path: PathBuf,
    can_select_provider: bool,
    is_managed: bool,
) {
    if seen.insert(path.clone()) {
        layers.push(CodexConfigLayer::read(
            path,
            can_select_provider,
            is_managed,
        ));
    }
}

/// Bind a resumable thread to the exact `codex` program this run's PATH resolves.
///
/// Loader and auth behavior are CLI-versioned. Hashing PATH text alone misses an in-place package
/// upgrade, while hashing the canonical executable bytes catches both symlink target changes and
/// replacements at a stable Homebrew path. The bounded version probe is separate and load-bearing:
/// an npm `codex.js` launcher dispatches to a platform binary whose bytes can change while the
/// launcher does not. If either identity cannot be obtained, the first turn may still run, but it
/// is deliberately not advertised as safely resumable.
fn hash_codex_executable(digest: &mut Sha256, spec: &RunSpec) -> Option<Vec<u8>> {
    let Some(path) = resolve_codex_executable(spec) else {
        return None;
    };
    let Ok(mut file) = File::open(&path) else {
        return None;
    };
    let mut executable_digest = Sha256::new();
    let mut buffer = [0_u8; 64 * 1024];
    loop {
        let Ok(read) = file.read(&mut buffer) else {
            return None;
        };
        if read == 0 {
            break;
        }
        executable_digest.update(&buffer[..read]);
    }
    hash_part(digest, "codex_executable_path", &path_bytes(&path));
    hash_part(
        digest,
        "codex_executable_sha256",
        executable_digest.finalize().as_slice(),
    );
    let Some(version) = codex_version_output(&path, spec) else {
        return None;
    };
    hash_part(digest, "codex_version", &version);
    Some(version)
}

/// The refresh/cloud-policy ordering below was audited against the 0.154 CLI and reconfirmed,
/// byte-for-byte, through 0.163 (ADI-MONO-211) by diffing the `rust-v0.154.0` .. `rust-v0.163.0`
/// tags of github.com/openai/codex: `codex-rs/login/src/auth/manager.rs` (`AuthManager::auth` —
/// refresh always runs before any cloud-policy decision — and `should_refresh_proactively`'s
/// 5-minute access-token / 8-day `last_refresh` windows, both exact-same operators), the JWT
/// parsing `parse_jwt_expiration`/`decode_jwt_payload` lean on in `codex-rs/login/src/
/// token_data.rs`, `codex-rs/cloud-config/src/service.rs`'s `cloud_config_eligible_auth` (still
/// gated on business-like/education-like/enterprise plans), and the plan-string parsing in
/// `codex-rs/protocol/src/auth.rs` that [`cloud_config_eligible_plan`] mirrors.
///
/// The version gate is open-ended from `0.154.0` upward so newer Codex releases (e.g. `0.173.0`,
/// `1.0.0`, etc.) can resume multi-turn conversations without requiring a manual cap bump on
/// every release. Versions older than `0.154.0` or unrecognized version strings are still
/// refused. The executable hash and full `--version` string remain part of the auth-context
/// digest, so upgrading Codex mid-thread still invalidates an existing thread's digest.
/// Restrict only refreshable ChatGPT auth to these semantics; API-key and statically bound
/// custom-provider sessions remain version-agnostic.
fn codex_audited_oauth_semantics(version_output: &[u8]) -> bool {
    const MIN_SUPPORTED_VERSION: (u64, u64) = (0, 154);

    let Ok(output) = std::str::from_utf8(version_output) else {
        return false;
    };
    let mut words = output.split_ascii_whitespace();
    if words.next() != Some("codex-cli") {
        return false;
    }
    let Some(version) = words.next() else {
        return false;
    };
    if words.next().is_some() {
        return false;
    }
    let core = version.split(['-', '+']).next().unwrap_or_default();
    let mut parts = core.split('.');
    match (parts.next(), parts.next(), parts.next(), parts.next()) {
        (Some(major), Some(minor), Some(patch), None) => {
            let (Ok(major), Ok(minor), Ok(_patch)) = (
                major.parse::<u64>(),
                minor.parse::<u64>(),
                patch.parse::<u64>(),
            ) else {
                return false;
            };
            (major, minor) >= MIN_SUPPORTED_VERSION
        }
        _ => false,
    }
}

/// Ask the resolved launcher which implementation it will actually dispatch to.
///
/// The official npm launcher is JavaScript, and the native executable lives in a sibling package,
/// so launcher bytes alone do not identify the running Codex. Keep the probe bounded in bytes and
/// time: this runs on a request path and `codex` is user-controlled. A private process group lets a
/// timeout stop a wrapper and its child together instead of orphaning the native binary.
fn codex_version_output(path: &Path, spec: &RunSpec) -> Option<Vec<u8>> {
    const MAX_VERSION_BYTES: u64 = 4 * 1024;
    // A cold Node/npm launcher can be noticeably slower while the host is compiling or running a
    // parallel test suite. This is still a hard bound on a user-controlled executable, but leaves
    // enough headroom that load alone does not turn a valid Codex install into an opaque context.
    const VERSION_TIMEOUT: Duration = Duration::from_secs(10);
    const VERSION_POLL: Duration = Duration::from_millis(10);

    let output_path = std::env::temp_dir().join(format!(
        "adi-codex-version-{}-{}.out",
        std::process::id(),
        Uuid::new_v4()
    ));
    let output = File::create(&output_path).ok()?;
    let mut environment = spec.env.clone();
    quiet_codex_env(&mut environment);
    let mut command = Command::new(path);
    command
        .arg("--version")
        .current_dir(&spec.cwd)
        .envs(environment.iter().map(|(key, value)| (key, value)))
        .env("PATH", &spec.path)
        .stdin(Stdio::null())
        .stdout(Stdio::from(output))
        .stderr(Stdio::null());
    adi_osext::detach_process_group(&mut command);
    let mut child = match command.spawn() {
        Ok(child) => child,
        Err(_) => {
            let _ = std::fs::remove_file(output_path);
            return None;
        }
    };
    let started = Instant::now();
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) if started.elapsed() < VERSION_TIMEOUT => std::thread::sleep(VERSION_POLL),
            Ok(None) | Err(_) => {
                let _ = detached::signal_group(child.id(), "KILL");
                let _ = child.wait();
                let _ = std::fs::remove_file(&output_path);
                return None;
            }
        }
    };
    if !status.success() {
        let _ = std::fs::remove_file(&output_path);
        return None;
    }

    let mut bytes = Vec::new();
    let read = File::open(&output_path)
        .and_then(|file| file.take(MAX_VERSION_BYTES + 1).read_to_end(&mut bytes));
    let _ = std::fs::remove_file(output_path);
    if read.is_err() || bytes.is_empty() || bytes.len() as u64 > MAX_VERSION_BYTES {
        return None;
    }
    Some(bytes)
}

fn resolve_codex_executable(spec: &RunSpec) -> Option<PathBuf> {
    if let Some(cli) = &spec.cli {
        let path = Path::new(&cli.program);
        if path.is_absolute()
            && codex_executable_file(path)
            && let Ok(canonical) = path.canonicalize()
        {
            return Some(canonical);
        }
    }
    let mut directories = Vec::new();
    #[cfg(windows)]
    directories.push(spec.cwd.clone());
    directories.extend(std::env::split_paths(&spec.path).map(|directory| {
        if directory.as_os_str().is_empty() {
            spec.cwd.clone()
        } else if directory.is_absolute() {
            directory
        } else {
            spec.cwd.join(directory)
        }
    }));

    #[cfg(windows)]
    let names = ["codex.exe", "codex"];
    #[cfg(not(windows))]
    let names = ["codex"];
    for directory in directories {
        for &name in &names {
            let candidate = directory.join(name);
            if codex_executable_file(&candidate)
                && let Ok(canonical) = candidate.canonicalize()
            {
                return Some(canonical);
            }
        }
    }
    None
}

fn codex_executable_file(path: &Path) -> bool {
    let Ok(metadata) = path.metadata() else {
        return false;
    };
    if !metadata.is_file() {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt as _;
        metadata.permissions().mode() & 0o111 != 0
    }
    #[cfg(not(unix))]
    {
        true
    }
}

fn path_bytes(path: &Path) -> Vec<u8> {
    #[cfg(unix)]
    {
        use std::os::unix::ffi::OsStrExt as _;
        path.as_os_str().as_bytes().to_vec()
    }
    #[cfg(windows)]
    {
        use std::os::windows::ffi::OsStrExt as _;
        path.as_os_str()
            .encode_wide()
            .flat_map(u16::to_le_bytes)
            .collect()
    }
    #[cfg(not(any(unix, windows)))]
    {
        path.to_string_lossy().as_bytes().to_vec()
    }
}

/// Hash only the explicit per-run environment overlay the agent definition contributes — the place
/// ADI injects an agent's provider credentials and secrets — applying [`quiet_codex_env`] exactly
/// as [`spawn_child`](detached::spawn_child) does, so a credential switch is still caught with no
/// hard-coded allowlist. The app server's inherited ambient environment and `PATH` are left out on
/// purpose (ADI-MONO-175 used to fold the whole child environment in): the overlay is re-derived
/// deterministically from the agent definition every turn, independent of which server process
/// computes it, whereas the ambient environment drifts across a server restart; `PATH` is
/// redundant because the resolved Codex executable is already fingerprinted by
/// [`hash_codex_executable`].
fn hash_identity_environment(
    digest: &mut Sha256,
    spec: &RunSpec,
    provider_env_keys: &BTreeSet<String>,
) {
    let mut overlay = spec.env.clone();
    quiet_codex_env(&mut overlay);
    let mut env: BTreeMap<String, String> = BTreeMap::new();
    for (key, value) in overlay {
        env.insert(normalized_env_key(&key), value);
    }
    for (key, value) in env {
        if ADI_PLATFORM_ENV_KEYS
            .iter()
            .any(|platform_key| normalized_env_key(platform_key) == key)
            && !provider_env_keys.contains(&key)
        {
            continue;
        }
        hash_part(digest, "env_key", key.as_bytes());
        hash_part(digest, "env_value", value.as_bytes());
    }
}

fn normalized_env_key(key: &str) -> String {
    if cfg!(windows) {
        key.to_ascii_uppercase()
    } else {
        key.to_string()
    }
}

/// What the child will see for one environment key: the last explicit run value wins over the
/// app server's inherited environment, exactly as `Command::envs` applies it at spawn time.
fn effective_env(spec: &RunSpec, key: &str) -> Option<String> {
    let key = normalized_env_key(key);
    spec.env
        .iter()
        .rev()
        .find(|(candidate, _)| normalized_env_key(candidate) == key)
        .map(|(_, value)| value.clone())
        .or_else(|| std::env::var_os(&key).map(|value| value.to_string_lossy().into_owned()))
}

fn codex_home(spec: &RunSpec) -> Option<PathBuf> {
    if let Some(home) = effective_env(spec, "CODEX_HOME").filter(|value| !value.is_empty()) {
        return Some(absolute_for_child(spec, &home));
    }
    #[cfg(windows)]
    let home = windows_known_folder(&windows_sys::Win32::UI::Shell::FOLDERID_Profile)?;
    #[cfg(unix)]
    let home = effective_env(spec, "HOME")
        .filter(|home| !home.is_empty())
        .map(PathBuf::from)
        .or_else(unix_passwd_home)?;
    #[cfg(all(not(windows), not(unix)))]
    let home = adi_config::home();
    Some(absolute_for_child(spec, &home).join(".codex"))
}

#[cfg(unix)]
#[allow(unsafe_code)] // Same getpwuid_r fallback used by dirs-sys when HOME is absent or empty.
fn unix_passwd_home() -> Option<PathBuf> {
    use std::ffi::{CStr, OsString};
    use std::os::unix::ffi::OsStringExt as _;

    let requested = unsafe { libc::sysconf(libc::_SC_GETPW_R_SIZE_MAX) };
    let capacity = if requested < 0 {
        512
    } else {
        usize::try_from(requested).ok()?.max(512)
    };
    let mut buffer = vec![0_u8; capacity];
    let mut passwd = unsafe { std::mem::zeroed::<libc::passwd>() };
    let mut result = std::ptr::null_mut();
    let status = unsafe {
        libc::getpwuid_r(
            libc::getuid(),
            &mut passwd,
            buffer.as_mut_ptr().cast(),
            buffer.len(),
            &mut result,
        )
    };
    if status != 0 || result.is_null() || passwd.pw_dir.is_null() {
        return None;
    }
    let bytes = unsafe { CStr::from_ptr(passwd.pw_dir) }.to_bytes();
    (!bytes.is_empty()).then(|| PathBuf::from(OsString::from_vec(bytes.to_vec())))
}

/// Codex uses the Windows Known Folder API for machine config and falls back to the documented
/// literal only when Windows cannot resolve it. In particular `%PROGRAMDATA%` is not consulted.
#[cfg(windows)]
fn codex_program_data() -> PathBuf {
    codex_program_data_or_default(windows_known_folder(
        &windows_sys::Win32::UI::Shell::FOLDERID_ProgramData,
    ))
}

#[cfg(any(windows, test))]
fn codex_program_data_or_default(known: Option<PathBuf>) -> PathBuf {
    known
        .filter(|path| !path.as_os_str().is_empty())
        .unwrap_or_else(|| PathBuf::from(r"C:\ProgramData"))
}

#[cfg(windows)]
#[allow(unsafe_code)] // Mirrors Codex's SHGetKnownFolderPath lookup; the returned buffer is freed.
fn windows_known_folder(id: &windows_sys::core::GUID) -> Option<PathBuf> {
    use std::ffi::OsString;
    use std::os::windows::ffi::OsStringExt as _;

    use windows_sys::Win32::System::Com::CoTaskMemFree;
    use windows_sys::Win32::UI::Shell::SHGetKnownFolderPath;

    let mut raw = std::ptr::null_mut();
    let status = unsafe { SHGetKnownFolderPath(id, 0, std::ptr::null_mut(), &mut raw) };
    if status < 0 || raw.is_null() {
        if !raw.is_null() {
            unsafe { CoTaskMemFree(raw.cast()) };
        }
        return None;
    }

    let mut len = 0usize;
    while len < 32_768 && unsafe { *raw.add(len) } != 0 {
        len += 1;
    }
    let path = (len < 32_768).then(|| {
        let wide = unsafe { std::slice::from_raw_parts(raw, len) };
        PathBuf::from(OsString::from_wide(wide))
    });
    unsafe { CoTaskMemFree(raw.cast()) };
    path.filter(|path| !path.as_os_str().is_empty())
}

fn absolute_for_child(spec: &RunSpec, value: impl AsRef<Path>) -> PathBuf {
    let path = value.as_ref();
    if path.is_absolute() {
        path.to_path_buf()
    } else {
        spec.cwd.join(path)
    }
}

#[derive(Default)]
struct AuthFileFingerprint {
    present: bool,
    cloud_config_eligible: bool,
}

/// `CODEX_ACCESS_TOKEN` can be either an opaque personal-access token (`at-*`) whose plan is
/// discovered remotely, or an Agent Identity JWT. Only a JWT with a known non-enterprise plan is
/// safe to resume: enterprise plans can receive a remote configuration bundle between turns.
fn direct_codex_access_token_is_resumable(token: &str) -> bool {
    if token.starts_with("at-") {
        return false;
    }
    jwt_claims(token)
        .and_then(|claims| {
            claims
                .get("plan_type")
                .and_then(Value::as_str)
                .filter(|plan| !plan.is_empty())
                .map(|plan| !cloud_config_eligible_plan(plan))
        })
        .unwrap_or(false)
}

fn hash_auth_file(
    digest: &mut Sha256,
    path: &Path,
    audited_oauth_semantics: bool,
) -> AuthFileFingerprint {
    let bytes = match std::fs::read(path) {
        Ok(bytes) => bytes,
        Err(_) => return AuthFileFingerprint::default(),
    };
    let Ok(auth) = serde_json::from_slice::<Value>(&bytes) else {
        hash_part(digest, "auth_file_bytes", &bytes);
        return AuthFileFingerprint {
            present: true,
            cloud_config_eligible: false,
        };
    };
    if auth
        .get("personal_access_token")
        .and_then(Value::as_str)
        .is_some_and(|token| !token.trim().is_empty())
    {
        // Codex intentionally persists PAT login without `auth_mode` and infers this field. Its
        // plan and cloud-policy eligibility come from a remote whoami request, so local bytes are
        // not enough to prove that provider policy stayed unchanged between turns.
        return AuthFileFingerprint {
            present: true,
            cloud_config_eligible: true,
        };
    }
    let mode = auth.get("auth_mode").and_then(Value::as_str);
    let mode_for_hash = mode.unwrap_or("<inferred>");
    hash_part(digest, "auth_mode", mode_for_hash.as_bytes());
    let normalized_mode = mode_for_hash
        .chars()
        .filter(|character| character.is_ascii_alphanumeric())
        .flat_map(char::to_lowercase)
        .collect::<String>();
    if matches!(
        normalized_mode.as_str(),
        "agentidentity" | "personalaccesstoken"
    ) || (mode.is_none()
        && auth
            .get("agent_identity")
            .is_some_and(|value| !value.is_null()))
    {
        // PAT plans are learned through whoami, and Agent Identity records may be refreshed or
        // policy-routed remotely. Refuse both rather than claiming their file bytes prove that the
        // next turn will receive the same provider/policy.
        return AuthFileFingerprint {
            present: true,
            cloud_config_eligible: true,
        };
    }
    let api_key = auth
        .get("OPENAI_API_KEY")
        .and_then(Value::as_str)
        .filter(|key| !key.is_empty());
    let tokens = auth.get("tokens").filter(|value| !value.is_null());
    enum SelectedAuth {
        ApiKey,
        Chatgpt,
        Unverifiable,
    }
    // Match Codex's resolved mode before looking at credential fields. An explicit ChatGPT mode
    // wins over a stale API-key field left in the same file; absent mode is inferred only when the
    // shape names exactly one locally verifiable credential.
    let selected = match mode.map(|_| normalized_mode.as_str()) {
        Some("apikey") => SelectedAuth::ApiKey,
        Some("chatgpt" | "chatgptauthtokens") => SelectedAuth::Chatgpt,
        Some(_) => SelectedAuth::Unverifiable,
        None => match (api_key.is_some(), tokens.is_some()) {
            (true, false) => SelectedAuth::ApiKey,
            (false, true) => SelectedAuth::Chatgpt,
            _ => SelectedAuth::Unverifiable,
        },
    };
    match selected {
        SelectedAuth::ApiKey => {
            let Some(key) = api_key else {
                return AuthFileFingerprint {
                    present: true,
                    cloud_config_eligible: true,
                };
            };
            hash_part(digest, "auth_file_api_key", key.as_bytes());
        }
        SelectedAuth::Chatgpt => {
            let Some(tokens) = tokens else {
                return AuthFileFingerprint {
                    present: true,
                    cloud_config_eligible: true,
                };
            };
            if !audited_oauth_semantics {
                return AuthFileFingerprint {
                    present: true,
                    cloud_config_eligible: true,
                };
            }
            // Bind only the stable identity — account, user, and plan — not the credential bytes.
            // A token refresh rewrites the access/refresh tokens and `last_refresh` but leaves the
            // identity untouched, so a routine refresh no longer starts a new ADI conversation and
            // a resume survives it, while an account or user switch still changes the digest. The
            // one case a refresh could matter — the access token sitting at its refresh boundary,
            // where the replacement might carry a newly managed workspace policy — is handled by
            // `cloud_config_eligible` below, which refuses to compute a resumable context at all
            // when a proactive refresh is due.
            let proactive_refresh_due = chatgpt_proactive_refresh_due(&auth, tokens);
            let account = tokens
                .get("account_id")
                .and_then(Value::as_str)
                .filter(|account| !account.is_empty());
            let claims = tokens
                .get("id_token")
                .and_then(Value::as_str)
                .filter(|token| !token.is_empty())
                .and_then(chatgpt_id_claims);
            if let (Some(account), Some(claims)) = (account, claims.as_ref()) {
                hash_part(digest, "auth_account", account.as_bytes());
                hash_part(digest, "auth_user", claims.user.as_bytes());
                if let Some(plan) = claims.plan.as_deref() {
                    hash_part(digest, "auth_plan", plan.as_bytes());
                }
            } else {
                // Workspace/account ids are shared by multiple users. Without both halves of the
                // stable identity, bind the exact file rather than risk a cross-user/workspace resume.
                hash_part(digest, "auth_file_bytes", &bytes);
            }
            return AuthFileFingerprint {
                present: true,
                cloud_config_eligible: proactive_refresh_due != Some(false)
                    || claims
                        .as_ref()
                        .and_then(|claims| claims.plan.as_deref())
                        .map(cloud_config_eligible_plan)
                        .unwrap_or(true),
            };
        }
        SelectedAuth::Unverifiable => {
            return AuthFileFingerprint {
                present: true,
                cloud_config_eligible: true,
            };
        }
    }
    AuthFileFingerprint {
        present: true,
        cloud_config_eligible: false,
    }
}

const CHATGPT_ACCESS_TOKEN_REFRESH_WINDOW_SECONDS: i128 = 5 * 60;
const CHATGPT_TOKEN_REFRESH_INTERVAL_SECONDS: i128 = 8 * 24 * 60 * 60;

/// Whether `AuthManager::auth` will refresh this ChatGPT login before cloud policy is selected,
/// per the 0.154+ semantics checked by [`codex_audited_oauth_semantics`]. `None` means the stored
/// shape cannot be matched safely and therefore fails closed.
///
/// Codex prefers a parseable access-token `exp`. A malformed JWT or one without `exp` falls back
/// to the top-level `last_refresh`; an absent timestamp means no proactive refresh. Keep that order
/// exact, including `<=` at the five-minute expiry boundary and `<` at the eight-day fallback.
fn chatgpt_proactive_refresh_due(auth: &Value, tokens: &Value) -> Option<bool> {
    let now = SystemTime::now()
        .duration_since(SystemTime::UNIX_EPOCH)
        .ok()?;
    let now_nanos = i128::from(now.as_secs()) * 1_000_000_000 + i128::from(now.subsec_nanos());
    chatgpt_proactive_refresh_due_at(auth, tokens, now_nanos)
}

fn chatgpt_proactive_refresh_due_at(
    auth: &Value,
    tokens: &Value,
    now_unix_nanos: i128,
) -> Option<bool> {
    let access_token = tokens.get("access_token")?.as_str()?;
    if let Ok(Some(expires_at)) = jwt_expiration(access_token) {
        let refresh_boundary = now_unix_nanos
            .saturating_add(CHATGPT_ACCESS_TOKEN_REFRESH_WINDOW_SECONDS * 1_000_000_000);
        return Some(i128::from(expires_at) * 1_000_000_000 <= refresh_boundary);
    }

    let Some(last_refresh) = auth.get("last_refresh") else {
        return Some(false);
    };
    if last_refresh.is_null() {
        return Some(false);
    }
    let last_refresh = last_refresh.as_str()?;
    let last_refresh = OffsetDateTime::parse(last_refresh, &Rfc3339).ok()?;
    let stale_boundary =
        now_unix_nanos.saturating_sub(CHATGPT_TOKEN_REFRESH_INTERVAL_SECONDS * 1_000_000_000);
    Some(last_refresh.unix_timestamp_nanos() < stale_boundary)
}

/// The expiration parser used by Codex v0.154: exactly three non-empty JWT components, unpadded
/// URL-safe base64, JSON object, and an optional signed 64-bit `exp` timestamp.
pub(crate) fn jwt_expiration(token: &str) -> std::result::Result<Option<i64>, ()> {
    let mut parts = token.split('.');
    let (_header, payload, _signature) = match (parts.next(), parts.next(), parts.next()) {
        (Some(header), Some(payload), Some(signature))
            if !header.is_empty() && !payload.is_empty() && !signature.is_empty() =>
        {
            (header, payload, signature)
        }
        _ => return Err(()),
    };
    let decoded = base64::engine::general_purpose::URL_SAFE_NO_PAD
        .decode(payload)
        .map_err(|_| ())?;
    let claims = serde_json::from_slice::<Value>(&decoded).map_err(|_| ())?;
    match claims.get("exp") {
        None | Some(Value::Null) => Ok(None),
        Some(exp) => {
            let exp = exp.as_i64().ok_or(())?;
            // Chrono (used by Codex) accepts a wider range than `time`, so rejecting the latter's
            // narrower outliers only creates a conservative fallback to `last_refresh`.
            Ok(OffsetDateTime::from_unix_timestamp(exp).ok().map(|_| exp))
        }
    }
}

struct ChatgptIdClaims {
    user: String,
    plan: Option<String>,
}

fn chatgpt_id_claims(id_token: &str) -> Option<ChatgptIdClaims> {
    let claims = jwt_claims(id_token)?;
    let openai = claims.get("https://api.openai.com/auth");
    let user = openai
        .and_then(|auth| auth.get("chatgpt_user_id"))
        .or_else(|| openai.and_then(|auth| auth.get("user_id")))
        .or_else(|| claims.get("https://api.openai.com/auth.chatgpt_user_id"))
        .or_else(|| claims.get("user_id"))
        .or_else(|| claims.get("sub"))
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())?
        .to_string();
    let plan = openai
        .and_then(|auth| auth.get("chatgpt_plan_type"))
        .or_else(|| claims.get("https://api.openai.com/auth.chatgpt_plan_type"))
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
        .map(ToString::to_string);
    Some(ChatgptIdClaims { user, plan })
}

fn jwt_claims(token: &str) -> Option<Value> {
    let payload = token.split('.').nth(1)?;
    let decoded = base64::engine::general_purpose::URL_SAFE_NO_PAD
        .decode(payload)
        .or_else(|_| base64::engine::general_purpose::URL_SAFE.decode(payload))
        .ok()?;
    serde_json::from_slice(&decoded).ok()
}

fn cloud_config_eligible_plan(plan: &str) -> bool {
    matches!(
        plan.to_ascii_lowercase().as_str(),
        "business"
            | "ent26"
            | "enterprise_cbp_automation"
            | "enterprise_cbp_usage_based"
            | "enterprise"
            | "hc"
            | "education"
            | "edu"
            | "edu_plus"
            | "edu_pro"
    )
}

/// Length-prefix both the label and value. Environment values cannot contain NUL, but auth JSON
/// can contain arbitrary bytes, and a fingerprint should not depend on delimiter assumptions.
fn hash_part(digest: &mut Sha256, label: &str, value: &[u8]) {
    digest.update((label.len() as u64).to_le_bytes());
    digest.update(label.as_bytes());
    digest.update((value.len() as u64).to_le_bytes());
    digest.update(value);
}

/// How long after a run's log was last written a process may have started and still be believed to
/// be the child that holds it open.
///
/// A real child's log is created by its parent immediately before the spawn, so its start time is
/// *behind* the log's mtime by microseconds and this only has to absorb clock granularity. A
/// recycled pid is hours or days ahead of it.
const LOG_MTIME_SLACK_MILLIS: u64 = 60_000;

/// Whether the process now holding `pid` could be the child that has been writing this session's
/// log — the only check left for a record written before start times were kept.
///
/// The log is created immediately before the child that writes into it, and stays open for as long
/// as that child lives, so its mtime can never be *older* than the start of the process that owns
/// it. A pid inherited long after the log went quiet fails on that alone, which is exactly what a
/// recycled one looks like. Unreadable either way reads as not ours: unverifiable must never be the
/// answer that keeps a run alive.
fn started_before_the_log_stopped(pid: u32, session: &dyn Session) -> bool {
    let Some(started) = detached::process_start_millis(pid) else {
        return false;
    };
    let Ok(written) = std::fs::metadata(session.log_path()).and_then(|meta| meta.modified()) else {
        return false;
    };
    let Ok(written) = written.duration_since(std::time::UNIX_EPOCH) else {
        return false;
    };
    started <= written.as_millis().try_into().unwrap_or(u64::MAX) + LOG_MTIME_SLACK_MILLIS
}

/// How far into the log a reader has got, and whether it has already been told the run ended.
///
/// The `finished` flag is why [`RunEvent::Finished`] is delivered exactly once: a poll that finds
/// no new bytes must not keep announcing the same ending on every tick.
#[derive(Debug, Clone, Copy, Default, Serialize, Deserialize)]
struct Cursor {
    #[serde(default)]
    offset: u64,
    #[serde(default)]
    finished: bool,
}

impl Cursor {
    fn into_value(self) -> Value {
        serde_json::to_value(self).unwrap_or(Value::Null)
    }
}

/// Decode an engine's own argument struct out of a spec.
///
/// Kept here beside the runner that needs it most, and `pub(super)` so [`super::pty`] borrows it
/// rather than keeping a second copy that could drift. Prompt composition used to live here too and
/// now lives in [`super::prompt`], which is the one place that renders one.
///
/// A spec carrying no engine configuration at all reads as that engine's defaults rather than as a
/// decode failure — `arguments` is optional storage, not a required document.
pub(super) fn decode<T: DeserializeOwned>(arguments: &Value) -> Result<T> {
    let value = if arguments.is_null() {
        Value::Object(serde_json::Map::new())
    } else {
        arguments.clone()
    };
    serde_json::from_value(value).map_err(|e| Error::Arguments(e.to_string()))
}

/// One turn's content as an event sequence: its timeline in order, then its answer, then the
/// telemetry the engine closed with.
fn translate(content: TurnContent) -> Vec<RunEvent> {
    let mut events: Vec<RunEvent> = content.steps.into_iter().map(RunEvent::Step).collect();
    if !content.text.trim().is_empty() {
        events.push(RunEvent::Answer { text: content.text });
    }
    if let Some(metrics) = content.metrics {
        events.push(RunEvent::Metrics(metrics));
    }
    events
}

/// The log's bytes after `offset`, and the offset to resume from. `complete` says the writer has
/// exited, so the tail cannot be a half-written line. `whole` says the caller asked for the entire
/// turn in one go and has no next call to collect a remainder in, which sets both how much may be
/// read and which end is dropped if that is not enough.
///
/// A log that isn't there yet is not an error — a child that has been spawned but has not printed
/// anything is the normal first poll of every run.
fn read_after(path: &Path, offset: u64, complete: bool, whole: bool) -> (Vec<u8>, u64) {
    let Ok(mut file) = File::open(path) else {
        return (Vec::new(), offset);
    };
    let Ok(len) = file.metadata().map(|meta| meta.len()) else {
        return (Vec::new(), offset);
    };
    let cap = if whole {
        MAX_WHOLE_PARSE_BYTES
    } else {
        MAX_PARSE_BYTES
    };
    // A harness turn spawns into the same log slot and truncates it, so an offset past the end is a
    // cursor left by the previous turn: start over rather than reading nothing for ever.
    let resume = if offset > len { 0 } else { offset };
    // A whole read too big for its ceiling keeps the *end*: an incremental caller comes back for
    // what it did not get, and this one never does, so what it misses it misses for good — and the
    // answer and the `result` event are both written last.
    let dropped_head = whole && len - resume > cap;
    let from = if dropped_head { len - cap } else { resume };
    if file.seek(SeekFrom::Start(from)).is_err() {
        return (Vec::new(), from);
    }
    let mut buf = Vec::new();
    if file.by_ref().take(cap).read_to_end(&mut buf).is_err() {
        return (Vec::new(), from);
    }
    // Seeking to a byte count lands mid-line. The half line that starts the buffer is not a record
    // of anything, so it goes rather than reaching the parser as a line that will not parse.
    let start = if dropped_head {
        buf.iter()
            .position(|byte| *byte == b'\n')
            .map_or(buf.len(), |at| at + 1)
    } else {
        0
    };
    let consumed = if complete {
        buf.len()
    } else {
        buf.iter()
            .rposition(|byte| *byte == b'\n')
            .map_or(0, |at| at + 1)
    };
    // A single line longer than the cap has no newline to cut on, so the reader above consumes
    // nothing and the cursor never moves — the stream would stall on that line for ever. Step over
    // it instead: one oversized line is lost, the rest of the log is not.
    if consumed == 0 && buf.len() as u64 == cap {
        return (Vec::new(), from + buf.len() as u64);
    }
    buf.truncate(consumed);
    (buf.split_off(start.min(buf.len())), from + consumed as u64)
}

/// Wait up to `budget` for `pid` to go away. Returns whether it did.
fn wait_for_exit(pid: u32, budget: Duration) -> bool {
    let deadline = Instant::now() + budget;
    loop {
        if !detached::pid_alive(pid) {
            return true;
        }
        if Instant::now() >= deadline {
            return false;
        }
        std::thread::sleep(POLL);
    }
}

#[cfg(test)]
mod tests {
    use std::path::PathBuf;
    use std::sync::{Arc, Mutex, OnceLock};

    use adi_tools::ToolHelp;
    use serde_json::json;

    use super::*;
    use crate::progress::{Step, ToolStatus};

    /// A session that is nothing but the four answers a runner asks for. Deliberately not the real
    /// store: a runner must work against any `Session`, and these tests must not depend on a
    /// storage layer landing beside them.
    #[derive(Debug)]
    struct FakeSession {
        id: String,
        agent: String,
        started: bool,
        state: Arc<Mutex<Option<Value>>>,
        /// Whether [`set_state`](Session::set_state) was called, which inside a
        /// [`send`](Runner::send) says that the engine is up.
        engine_up: std::cell::Cell<bool>,
        log: PathBuf,
    }

    impl FakeSession {
        fn new(tag: &str) -> Self {
            let dir = std::env::temp_dir().join(format!(
                "adi-runner-detached-{tag}-{}-{:?}",
                std::process::id(),
                std::thread::current().id()
            ));
            let _ = std::fs::remove_dir_all(&dir);
            std::fs::create_dir_all(&dir).expect("scratch dir");
            Self {
                id: "conv-1".to_string(),
                agent: "solver".to_string(),
                started: false,
                state: Arc::new(Mutex::new(None)),
                engine_up: std::cell::Cell::new(false),
                log: dir.join("conv-1.log"),
            }
        }

        fn started(mut self) -> Self {
            self.started = true;
            self
        }

        fn with_state(self, state: Value) -> Self {
            *self.state.lock().unwrap() = Some(state);
            self
        }

        fn write_log(&self, text: &str) {
            std::fs::write(&self.log, text).expect("write log");
        }
    }

    impl Drop for FakeSession {
        fn drop(&mut self) {
            if let Some(dir) = self.log.parent() {
                let _ = std::fs::remove_dir_all(dir);
            }
        }
    }

    impl Session for FakeSession {
        fn id(&self) -> &str {
            &self.id
        }
        fn agent(&self) -> &str {
            &self.agent
        }
        fn has_started(&self) -> bool {
            self.started
        }
        fn state(&self) -> Option<Value> {
            self.state.lock().unwrap().clone()
        }
        fn set_state(&self, value: Value) -> Result<()> {
            *self.state.lock().unwrap() = Some(value);
            self.engine_up.set(true);
            Ok(())
        }
        fn state_writer(&self) -> Option<Box<dyn StateWriter>> {
            Some(Box::new(SharedState(Arc::clone(&self.state))))
        }
        fn log_path(&self) -> &Path {
            &self.log
        }
    }

    /// The owned half of a [`FakeSession`]'s slot, as the store's own view hands out.
    struct SharedState(Arc<Mutex<Option<Value>>>);

    impl StateWriter for SharedState {
        fn state(&self) -> Option<Value> {
            self.0.lock().unwrap().clone()
        }
        fn set_state(&self, value: Value) -> Result<()> {
            *self.0.lock().unwrap() = Some(value);
            Ok(())
        }
        fn compare_and_set_state(&self, expected: &Value, value: Value) -> Result<bool> {
            let mut state = self.0.lock().unwrap();
            if state.as_ref() != Some(expected) {
                return Ok(false);
            }
            *state = Some(value);
            Ok(true)
        }
    }

    fn test_run_path() -> String {
        static PATH: OnceLock<String> = OnceLock::new();
        PATH.get_or_init(|| {
            let directory =
                std::env::temp_dir().join(format!("adi-agents-test-codex-{}", std::process::id()));
            std::fs::create_dir_all(&directory).expect("fake Codex directory");
            #[cfg(windows)]
            let executable = directory.join("codex.exe");
            #[cfg(not(windows))]
            let executable = directory.join("codex");
            std::fs::write(&executable, b"#!/bin/sh\necho codex-cli 0.154.0\n")
                .expect("fake Codex executable");
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt as _;
                let mut permissions = executable
                    .metadata()
                    .expect("fake Codex metadata")
                    .permissions();
                permissions.set_mode(0o755);
                std::fs::set_permissions(&executable, permissions)
                    .expect("make fake Codex executable");
            }
            let mut paths = vec![directory];
            paths.extend(std::env::split_paths(
                &std::env::var_os("PATH").unwrap_or_default(),
            ));
            std::env::join_paths(paths)
                .expect("test PATH")
                .to_string_lossy()
                .into_owned()
        })
        .clone()
    }

    fn spec(arguments: Value) -> RunSpec {
        RunSpec {
            credential: None,
            cwd: std::env::temp_dir(),
            path: test_run_path(),
            env: Vec::new(),
            inherited_strip: Vec::new(),
            arguments,
            tools: Vec::new(),
            tool_help: None,
            system_prompt: None,
            workspace_note: None,
            knowledge_note: None,
            spawn_note: None,
            marker_note: None,
            mcp_servers: Vec::new(),
            code: crate::CodeTools::default(),
            cli: None,
            image_paths: Vec::new(),
        }
    }

    /// A pid that certainly names nothing: a child run to completion and reaped. Not a made-up
    /// number — pid 1 is `launchd`/`init` and answers "alive", which would quietly invert every
    /// assertion about a finished run.
    fn dead_pid() -> u32 {
        #[cfg(unix)]
        let mut child = std::process::Command::new("/bin/sh")
            .args(["-c", "exit 0"])
            .spawn()
            .expect("spawn");
        #[cfg(not(unix))]
        let mut child = std::process::Command::new("cmd")
            .args(["/c", "exit"])
            .spawn()
            .expect("spawn");
        let pid = child.id();
        let _ = child.wait();
        pid
    }

    fn tool(name: &str) -> ToolHelp {
        ToolHelp {
            name: name.to_string(),
            description: Some("Work the task tree.".to_string()),
            help: Some(format!("Usage: {name} <CMD>")),
        }
    }

    fn argv_of(
        backend: Backend,
        spec: &RunSpec,
        session: &dyn Session,
        message: &str,
    ) -> Vec<String> {
        let runner = DetachedRunner::new(backend);
        let codex_identity =
            matches!(runner.backend, Backend::ProcessCodex).then(|| CodexIdentity::of(spec));
        let session_id = if matches!(
            runner.backend,
            Backend::ProcessCodex | Backend::ProcessAntigravity
        ) {
            runner.engine_session_id_with_identity(
                &State::read(session),
                session,
                spec,
                codex_identity.as_ref(),
            )
        } else {
            "sid-1".to_string()
        };
        runner
            .argv(spec, session, message, &session_id, codex_identity.as_ref())
            .expect("argv")
    }

    #[test]
    fn a_detached_run_is_not_a_terminal() {
        let runner = DetachedRunner::new(Backend::ProcessClaude);
        assert_eq!(runner.kind().as_str(), "detached");
        assert!(runner.as_terminal().is_none());
    }

    /// `check` is the fail-fast gate: it parses the engine's own arguments and, for the adi loop,
    /// insists a provider was picked. No side effects, so it is safe on a read path.
    #[test]
    fn check_parses_each_engines_own_arguments() {
        let claude = DetachedRunner::new(Backend::HarnessClaudeSdk);
        assert!(claude.check(&spec(json!({ "model": "opus" }))).is_ok());
        // A key this engine does not own (here a Codex-only arg) is ignored, not rejected: one
        // `[arguments]` table feeds a chain that may span runtimes, and each engine reads only its
        // own keys.
        assert!(
            claude
                .check(&spec(json!({ "skip_git_repo_check": true })))
                .is_ok()
        );
        // A bad *value* for a key it does own is still rejected.
        assert!(matches!(
            claude.check(&spec(json!({ "max_turns": "lots" }))),
            Err(Error::Arguments(_))
        ));
        assert!(claude.check(&spec(Value::Null)).is_ok());

        // The solver scenario that motivated the fix: a Codex row carries `allowed_tools` (owned by
        // its Claude fallback row) in the one shared table. The Codex engine ignores it rather than
        // failing the pre-run gate, and reads its own `skip_git_repo_check`.
        let codex = DetachedRunner::new(Backend::ProcessCodex);
        assert!(
            codex
                .check(&spec(json!({
                    "allowed_tools": "Read Edit Write Glob Grep",
                    "skip_git_repo_check": true,
                })))
                .is_ok()
        );

        let adi = DetachedRunner::new(Backend::HarnessAdi);
        assert!(matches!(
            adi.check(&spec(json!({ "model": "qwen3.6" }))),
            Err(Error::NotRunnable(backend)) if backend == "harness:adi"
        ));
        assert!(adi.check(&spec(json!({ "provider": "ollama" }))).is_ok());

        assert!(matches!(
            DetachedRunner::new(Backend::PtyClaude).check(&spec(Value::Null)),
            Err(Error::NotRunnable(_))
        ));
    }

    /// Code-only is a mode a backend either can make true or must refuse. The adi loop can —
    /// and for such an agent it takes MCP servers too, which it otherwise has no engine to hand
    /// to — the Claude engines can, and Codex, which keeps tools of its own, cannot.
    #[test]
    fn a_code_only_agent_is_checked_against_what_its_backend_can_make_true() {
        let server = crate::mcp_servers::ResolvedMcpServer {
            id: "n8n".to_string(),
            transport: crate::mcp_servers::ResolvedTransport::Stdio {
                command: "npx".to_string(),
                args: Vec::new(),
                env: std::collections::BTreeMap::new(),
            },
        };
        let with = |arguments: Value, code: crate::CodeTools, servers: bool| RunSpec {
            mcp_servers: if servers {
                vec![server.clone()]
            } else {
                Vec::new()
            },
            code,
            ..spec(arguments)
        };
        let only = crate::CodeTools::ONLY_TYPESCRIPT;
        let usual = crate::CodeTools::default();

        let adi = DetachedRunner::new(Backend::HarnessAdi);
        let refused = adi
            .check(&with(json!({ "provider": "ollama" }), usual, true))
            .expect_err("no engine to hand the servers to");
        assert!(refused.to_string().contains("no MCP support"), "{refused}");
        assert!(
            adi.check(&with(json!({ "provider": "ollama" }), only, true))
                .is_ok(),
            "a code-only agent's servers are reached from its code, through the turn itself"
        );

        for backend in [Backend::ProcessClaude, Backend::HarnessClaudeSdk] {
            assert!(
                DetachedRunner::new(backend)
                    .check(&with(json!({}), only, true))
                    .is_ok()
            );
        }

        let codex = DetachedRunner::new(Backend::ProcessCodex);
        assert!(codex.check(&with(json!({}), usual, false)).is_ok());
        if cfg!(unix) {
            let refused = codex
                .check(&with(json!({}), only, false))
                .expect_err("codex cannot be code-only");
            assert!(
                refused.to_string().contains("cannot run a code-only agent"),
                "{refused}"
            );
        }
    }

    /// A code-only agent's Claude engine is launched with no built-in at all and with this run's
    /// server alone, whatever tools and MCP servers its definition names.
    #[test]
    fn a_code_only_agents_claude_engine_is_launched_with_one_server_and_no_tools_of_its_own() {
        let server = crate::mcp_servers::ResolvedMcpServer {
            id: "n8n".to_string(),
            transport: crate::mcp_servers::ResolvedTransport::Stdio {
                command: "npx".to_string(),
                args: Vec::new(),
                env: std::collections::BTreeMap::new(),
            },
        };
        for backend in [Backend::ProcessClaude, Backend::HarnessClaudeSdk] {
            let launched = RunSpec {
                mcp_servers: vec![server.clone()],
                code: crate::CodeTools::ONLY_TYPESCRIPT,
                ..spec(json!({ "allowed_tools": "Read,Edit,WebSearch" }))
            };
            let argv = argv_of(backend.clone(), &launched, &FakeSession::new("only"), "go");
            let after = |flag: &str| -> &str {
                let at = argv
                    .iter()
                    .position(|arg| arg == flag)
                    .unwrap_or_else(|| panic!("{backend:?} is given {flag}: {argv:?}"));
                &argv[at + 1]
            };
            assert_eq!(after("--tools"), "", "{backend:?}: no built-ins");
            assert_eq!(after("--allowed-tools"), "mcp__adi", "{backend:?}");
            // What it has instead is said where it will be read whole: in its prompt.
            if cfg!(unix) {
                let told = after("--append-system-prompt");
                assert!(
                    told.contains("# What your code can call"),
                    "{backend:?}: {told}"
                );
                assert!(
                    told.contains("## `await Read({ path, limit?, offset? })`"),
                    "{backend:?}: {told}"
                );
                assert!(told.contains("`mcp.n8n`"), "{backend:?}: {told}");
            }
            let config: Value = serde_json::from_str(after("--mcp-config")).expect("json");
            let servers: Vec<&String> = config["mcpServers"]
                .as_object()
                .expect("servers")
                .keys()
                .collect();
            assert_eq!(
                servers,
                ["adi"],
                "{backend:?}: the agent's own servers are not the engine's"
            );
        }
    }

    #[test]
    fn a_claude_session_is_established_once_and_resumed_after() {
        let spec = spec(json!({}));
        let first = argv_of(
            Backend::HarnessClaudeSdk,
            &spec,
            &FakeSession::new("first"),
            "go",
        );
        assert!(
            first.windows(2).any(|w| w == ["--session-id", "sid-1"]),
            "{first:?}"
        );
        assert!(!first.iter().any(|arg| arg == "--resume"));

        let again = argv_of(
            Backend::HarnessClaudeSdk,
            &spec,
            &FakeSession::new("again")
                .started()
                .with_state(json!({ "session_id": "sid-1" })),
            "and now a test",
        );
        assert!(
            again.windows(2).any(|w| w == ["--resume", "sid-1"]),
            "{again:?}"
        );
        assert!(!again.iter().any(|arg| arg == "--session-id"));
    }

    /// A log says that a turn was tried here, not that Claude has a session: the spawn may have
    /// failed, or the turn was another engine's before the chat moved. Resuming the id this turn
    /// mints would fail, and that id is then the one recorded for every turn after it.
    #[test]
    fn a_claude_turn_without_a_recorded_session_opens_one() {
        for session in [
            FakeSession::new("claude-no-state").started(),
            FakeSession::new("claude-from-codex")
                .started()
                .with_state(json!({ "codex_thread_id": "thread-1" })),
            FakeSession::new("claude-blank-id")
                .started()
                .with_state(json!({ "session_id": " " })),
        ] {
            let argv = argv_of(
                Backend::HarnessClaudeSdk,
                &spec(json!({})),
                &session,
                "go on",
            );
            assert!(
                argv.windows(2).any(|w| w == ["--session-id", "sid-1"]),
                "{session:?}: {argv:?}"
            );
            assert!(
                !argv.iter().any(|arg| arg == "--resume"),
                "{session:?}: {argv:?}"
            );
        }
    }

    /// The whole life of a chat whose CLI was missing at first: the turn that could not start
    /// leaves a log and records nothing, the next one opens the session, and the one after that
    /// resumes it.
    #[cfg(unix)]
    #[test]
    fn a_claude_chat_whose_first_spawn_failed_opens_its_session_on_the_next_turn() {
        let runner = DetachedRunner::new(Backend::HarnessClaudeSdk);
        let session = FakeSession::new("claude-no-cli").started();
        let mut run = spec(json!({}));
        let next_turn = |run: &RunSpec| {
            let id = runner.engine_session_id(&State::read(&session), &session, run);
            let argv = runner
                .argv(run, &session, "try again", &id, None)
                .expect("argv");
            (id, argv)
        };

        run.cli = Some(engine_stand_in(
            &session.log.with_file_name("no-such-claude"),
            &[],
        ));
        let refused = runner
            .send(&run, &session, "go")
            .expect_err("there is nothing to start");
        assert!(refused.to_string().contains("couldn't spawn"), "{refused}");
        assert!(session.log.exists(), "the failed spawn left its log");
        let (minted, argv) = next_turn(&run);
        assert!(
            argv.windows(2)
                .any(|w| w == ["--session-id", minted.as_str()]),
            "{argv:?}"
        );
        assert!(!argv.iter().any(|arg| arg == "--resume"), "{argv:?}");

        run.cli = Some(engine_stand_in(Path::new("/bin/sh"), &["-c", "exit 0"]));
        runner.send(&run, &session, "try again").expect("send");
        let opened = State::read(&session)
            .session_id
            .expect("the turn that started recorded its session");
        let (resumed, argv) = next_turn(&run);
        assert_eq!(resumed, opened);
        assert!(
            argv.windows(2).any(|w| w == ["--resume", opened.as_str()]),
            "{argv:?}"
        );
        assert!(!argv.iter().any(|arg| arg == "--session-id"), "{argv:?}");
    }

    /// The engine's program replaced by `program`, so that a real [`send`](Runner::send) can run
    /// without a vendor CLI.
    #[cfg(unix)]
    fn engine_stand_in(program: &Path, args: &[&str]) -> crate::backends::ResolvedCli {
        crate::backends::ResolvedCli {
            program: program.display().to_string(),
            leading_args: args.iter().map(ToString::to_string).collect(),
            extra_env: BTreeMap::new(),
        }
    }

    #[test]
    fn a_codex_thread_is_opened_once_and_resumed_after() {
        let mut spec = spec(json!({ "system_prompt": "Work carefully." }));
        spec.env
            .push(("CODEX_API_KEY".into(), "stable-test-login".into()));
        let first = argv_of(
            Backend::ProcessCodex,
            &spec,
            &FakeSession::new("codex-first"),
            "go",
        );
        assert!(!first.iter().any(|arg| arg == "resume"), "{first:?}");
        let first_opts: Value = serde_json::from_str(&first[4]).unwrap();
        assert_eq!(
            first_opts["thread"]["developerInstructions"],
            "Work carefully."
        );
        assert_eq!(first.last().map(String::as_str), Some("go"));

        let auth_context = codex_auth_context(&spec).expect("explicit key context");
        let again = argv_of(
            Backend::ProcessCodex,
            &spec,
            &FakeSession::new("codex-again").started().with_state(json!({
                "codex_thread_id": "sid-1",
                "codex_credential": "runtime:process:codex",
                "codex_auth_context": auth_context,
            })),
            "and now a test",
        );
        let options: Value = serde_json::from_str(&again[4]).unwrap();
        assert_eq!(options["thread"]["threadId"], "sid-1");
        assert_eq!(again.last().map(String::as_str), Some("and now a test"));
        assert!(
            again.iter().all(|arg| !arg.contains("Work carefully.")),
            "the opening prompt already lives in the thread: {again:?}"
        );
    }

    fn write_codex_auth(home: &Path, account: &str, user: &str, access_token: &str) {
        write_codex_auth_with_plan(home, account, user, "plus", access_token);
    }

    fn write_codex_auth_with_plan(
        home: &Path,
        account: &str,
        user: &str,
        plan: &str,
        access_token: &str,
    ) {
        let claims = serde_json::to_vec(&json!({
            "https://api.openai.com/auth": {
                "chatgpt_user_id": user,
                "chatgpt_plan_type": plan,
            },
            "iat": access_token,
        }))
        .expect("token claims");
        let id_token = format!(
            "e30.{}.signature",
            base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(claims)
        );
        std::fs::create_dir_all(home).expect("Codex home");
        std::fs::write(
            home.join("auth.json"),
            serde_json::to_vec(&json!({
                "auth_mode": "chatgpt",
                "tokens": {
                    "account_id": account,
                    "id_token": id_token,
                    "access_token": access_token,
                    "refresh_token": format!("refresh-{access_token}"),
                }
            }))
            .expect("auth json"),
        )
        .expect("write auth");
    }

    /// The fingerprint binds only the stable identity, so a token refresh for the same account
    /// must NOT change the conversation binding — a resume has to survive a routine refresh. A
    /// different user in the same workspace, or a different account, still must change it.
    #[test]
    fn codex_auth_context_binds_stable_identity_across_token_rewrites() {
        let session = FakeSession::new("codex-auth-context");
        let home = session.log.parent().expect("scratch").join("codex-home");
        let mut run = spec(json!({}));
        run.env.push((
            "CODEX_HOME".to_string(),
            home.to_string_lossy().into_owned(),
        ));
        run.env.push((
            "OPENAI_API_KEY".to_string(),
            "unrelated-inherited-key".to_string(),
        ));

        write_codex_auth(&home, "account-a", "user-a", "access-one");
        let first = codex_auth_context(&run).expect("file login is verifiable");

        write_codex_auth(&home, "account-a", "user-a", "access-two");
        assert_eq!(
            codex_auth_context(&run).as_deref(),
            Some(first.as_str()),
            "a token refresh for the same account must keep the conversation resumable",
        );

        write_codex_auth(&home, "account-a", "user-b", "access-three");
        assert_ne!(
            codex_auth_context(&run).as_deref(),
            Some(first.as_str()),
            "another user in the same workspace may not inherit the first user's thread",
        );

        write_codex_auth(&home, "account-b", "user-a", "access-four");
        assert_ne!(
            codex_auth_context(&run).as_deref(),
            Some(first.as_str()),
            "a different account must change the binding",
        );

        assert!(!first.contains("unrelated-inherited-key"));
        assert!(!first.contains("account-a"));
        assert!(!first.contains("access-one"));
    }

    fn jwt_with_claims(claims: Value) -> String {
        let payload = serde_json::to_vec(&claims).expect("JWT claims");
        format!(
            "e30.{}.signature",
            base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(payload)
        )
    }

    #[test]
    fn chatgpt_proactive_refresh_matches_v0154_boundaries_and_fallback() {
        let now = OffsetDateTime::parse("2026-01-09T00:00:00Z", &Rfc3339)
            .expect("fixed current time")
            .unix_timestamp_nanos();
        let auth = |last_refresh: Option<Value>| {
            let mut auth = json!({});
            if let Some(last_refresh) = last_refresh {
                auth["last_refresh"] = last_refresh;
            }
            auth
        };
        let tokens = |access_token: String| json!({ "access_token": access_token });

        let at_five_minutes = tokens(jwt_with_claims(json!({
            "exp": now / 1_000_000_000 + 5 * 60,
        })));
        assert_eq!(
            chatgpt_proactive_refresh_due_at(&auth(None), &at_five_minutes, now),
            Some(true),
            "Codex refreshes at the inclusive five-minute boundary",
        );
        let after_five_minutes = tokens(jwt_with_claims(json!({
            "exp": now / 1_000_000_000 + 5 * 60 + 1,
        })));
        assert_eq!(
            chatgpt_proactive_refresh_due_at(&auth(None), &after_five_minutes, now),
            Some(false),
        );

        let no_exp = tokens(jwt_with_claims(json!({ "sub": "user-a" })));
        assert_eq!(
            chatgpt_proactive_refresh_due_at(
                &auth(Some(json!("2026-01-01T00:00:00Z"))),
                &no_exp,
                now,
            ),
            Some(false),
            "exactly eight days old is not stale because Codex uses `<`",
        );
        assert_eq!(
            chatgpt_proactive_refresh_due_at(
                &auth(Some(json!("2025-12-31T23:59:59.999999999Z"))),
                &no_exp,
                now,
            ),
            Some(true),
        );
        assert_eq!(
            chatgpt_proactive_refresh_due_at(
                &auth(Some(json!("2025-12-31T23:59:59Z"))),
                &tokens("not-a-jwt".into()),
                now,
            ),
            Some(true),
            "a malformed access JWT falls back to last_refresh",
        );
        assert_eq!(
            chatgpt_proactive_refresh_due_at(&auth(None), &no_exp, now),
            Some(false),
            "missing last_refresh does not trigger Codex's proactive path",
        );
    }

    #[test]
    fn codex_auth_context_refuses_oauth_when_startup_will_refresh() {
        let session = FakeSession::new("codex-oauth-refresh-due");
        let home = session.log.parent().expect("scratch").join("codex-home");
        let mut run = spec(json!({}));
        run.env.push((
            "CODEX_HOME".to_string(),
            home.to_string_lossy().into_owned(),
        ));
        write_codex_auth_with_plan(
            &home,
            "account-a",
            "user-a",
            "plus",
            &jwt_with_claims(json!({ "exp": 1 })),
        );
        assert_eq!(
            codex_auth_context(&run),
            None,
            "a refresh can change plan and cloud policy before the child resumes",
        );
    }

    #[cfg(unix)]
    #[test]
    fn codex_oauth_requires_the_audited_cli_line_but_api_keys_do_not() {
        use std::os::unix::fs::PermissionsExt as _;

        assert!(codex_audited_oauth_semantics(b"codex-cli 0.154.0\n"));
        assert!(codex_audited_oauth_semantics(
            b"codex-cli 0.154.7-preview.1\n"
        ));
        assert!(codex_audited_oauth_semantics(b"codex-cli 0.163.0\n"));
        assert!(codex_audited_oauth_semantics(b"codex-cli 0.158.2\n"));
        assert!(codex_audited_oauth_semantics(b"codex-cli 0.164.0\n"));
        assert!(codex_audited_oauth_semantics(b"codex-cli 0.173.0\n"));
        assert!(codex_audited_oauth_semantics(b"codex-cli 1.0.0\n"));
        assert!(codex_audited_oauth_semantics(b"codex-cli 1.154.0\n"));
        assert!(!codex_audited_oauth_semantics(b"codex-cli 0.153.4\n"));
        assert!(!codex_audited_oauth_semantics(b"codex-cli 0.154\n"));
        assert!(!codex_audited_oauth_semantics(b"codex-cli notaversion\n"));
        assert!(!codex_audited_oauth_semantics(b"not-codex-cli 0.158.0\n"));
        assert!(!codex_audited_oauth_semantics(b""));

        let session = FakeSession::new("codex-unaudited-oauth-version");
        let root = session.log.parent().expect("scratch");
        let home = root.join("codex-home");
        let bin = root.join("bin");
        std::fs::create_dir_all(&bin).expect("bin dir");
        let executable = bin.join("codex");
        std::fs::write(&executable, b"#!/bin/sh\necho codex-cli 0.173.0\n")
            .expect("newer Codex executable");
        let mut permissions = executable.metadata().expect("metadata").permissions();
        permissions.set_mode(0o755);
        std::fs::set_permissions(&executable, permissions).expect("executable permission");
        let mut run = spec(json!({}));
        run.path = bin.to_string_lossy().into_owned();
        run.env.push((
            "CODEX_HOME".to_string(),
            home.to_string_lossy().into_owned(),
        ));

        write_codex_auth(&home, "account-a", "user-a", "not-near-expiry");
        assert!(
            codex_auth_context(&run).is_some(),
            "newer Codex releases (0.173.0+) are accepted for multi-turn ChatGPT OAuth resume",
        );

        std::fs::write(&executable, b"#!/bin/sh\necho codex-cli 0.153.4\n")
            .expect("older Codex executable");
        assert_eq!(
            codex_auth_context(&run),
            None,
            "pre-0.154 OAuth refresh/cloud-policy ordering is not supported",
        );

        std::fs::write(
            home.join("auth.json"),
            serde_json::to_vec(&json!({
                "auth_mode": "apikey",
                "OPENAI_API_KEY": "stable-key",
            }))
            .expect("API-key auth JSON"),
        )
        .expect("write API-key auth");
        assert!(
            codex_auth_context(&run).is_some(),
            "static API-key identity does not depend on OAuth refresh semantics",
        );
    }

    #[cfg(unix)]
    #[test]
    fn codex_unverifiable_reason_names_the_unaudited_cli_version() {
        use std::os::unix::fs::PermissionsExt as _;

        let session = FakeSession::new("codex-unverifiable-reason-version");
        let root = session.log.parent().expect("scratch");
        let home = root.join("codex-home");
        let bin = root.join("bin");
        std::fs::create_dir_all(&bin).expect("bin dir");
        let executable = bin.join("codex");
        std::fs::write(&executable, b"#!/bin/sh\necho codex-cli 0.153.4\n")
            .expect("older Codex executable");
        let mut permissions = executable.metadata().expect("metadata").permissions();
        permissions.set_mode(0o755);
        std::fs::set_permissions(&executable, permissions).expect("executable permission");
        let mut run = spec(json!({}));
        run.path = bin.to_string_lossy().into_owned();
        run.env.push((
            "CODEX_HOME".to_string(),
            home.to_string_lossy().into_owned(),
        ));
        write_codex_auth(&home, "account-a", "user-a", "not-near-expiry");

        let reason = codex_unverifiable_reason(&run);
        assert!(
            reason.contains("codex-cli 0.153.4")
                && reason.contains("not a version ADI has verified for resume"),
            "names the CLI version, not a generic can't-verify: {reason:?}",
        );
    }

    #[test]
    fn codex_unverifiable_reason_names_a_cloud_managed_plan() {
        let session = FakeSession::new("codex-unverifiable-reason-plan");
        let home = session.log.parent().expect("scratch").join("codex-home");
        let mut run = spec(json!({}));
        run.env.push((
            "CODEX_HOME".to_string(),
            home.to_string_lossy().into_owned(),
        ));
        write_codex_auth_with_plan(&home, "workspace-a", "user-a", "business", "access-one");

        let reason = codex_unverifiable_reason(&run);
        assert_eq!(
            reason, "this plan type receives remote workspace policy between turns",
            "names the plan, not a generic can't-verify",
        );
    }

    /// Real-environment check for ADI-MONO-211, not a fixture: this host's actual
    /// `~/.codex/auth.json` (a ChatGPT login under the installed `codex-cli`) must now produce a
    /// verifiable auth context, where it was always `None` before the version gate widened.
    /// Ignored by default because it depends on this machine rather than a controlled fixture;
    /// run it explicitly with `cargo test -p adi-agents --lib -- --ignored
    /// real_codex_login_is_now_verifiable_on_this_host`. Asserts only `Some`/`None` — never the
    /// context value itself, which is a token-derived digest.
    #[test]
    #[ignore = "depends on this machine's real ~/.codex and installed codex binary"]
    fn real_codex_login_is_now_verifiable_on_this_host() {
        let mut run = spec(json!({}));
        run.path = std::env::var("PATH").expect("a real PATH to find the installed codex on");
        assert!(
            codex_auth_context(&run).is_some(),
            "this host's real login should verify under the now-audited CLI version",
        );
    }

    /// The bug this whole fix exists for (ADI-MONO-211): turn 1 of a cloud-managed ChatGPT login
    /// still has to run — a single-turn Codex agent is a normal thing to have — but a second turn
    /// must learn *why* it cannot resume without waiting for an await wake to find out.
    #[test]
    fn a_cloud_managed_chatgpt_login_runs_its_first_turn_but_names_itself_unresumable() {
        struct RecordingSubscriber {
            warnings: Arc<Mutex<Vec<String>>>,
        }
        impl tracing::Subscriber for RecordingSubscriber {
            fn enabled(&self, metadata: &tracing::Metadata<'_>) -> bool {
                *metadata.level() <= tracing::Level::WARN
            }
            fn new_span(&self, _span: &tracing::span::Attributes<'_>) -> tracing::span::Id {
                tracing::span::Id::from_u64(1)
            }
            fn record(&self, _span: &tracing::span::Id, _values: &tracing::span::Record<'_>) {}
            fn record_follows_from(&self, _span: &tracing::span::Id, _follows: &tracing::span::Id) {
            }
            fn event(&self, event: &tracing::Event<'_>) {
                struct Message(String);
                impl tracing::field::Visit for Message {
                    fn record_debug(
                        &mut self,
                        field: &tracing::field::Field,
                        value: &dyn std::fmt::Debug,
                    ) {
                        if field.name() == "message" {
                            use std::fmt::Write as _;
                            let _ = write!(self.0, "{value:?}");
                        }
                    }
                }
                if *event.metadata().level() != tracing::Level::WARN {
                    return;
                }
                let mut message = Message(String::new());
                event.record(&mut message);
                self.warnings.lock().expect("lock").push(message.0);
            }
            fn enter(&self, _span: &tracing::span::Id) {}
            fn exit(&self, _span: &tracing::span::Id) {}
        }

        let runner = DetachedRunner::new(Backend::ProcessCodex);
        let session = FakeSession::new("codex-cloud-plan-first-turn");
        let home = session.log.parent().expect("scratch").join("codex-home");
        let mut run = spec(json!({}));
        run.credential = Some("openai-cloud".into());
        run.env.push((
            "CODEX_HOME".to_string(),
            home.to_string_lossy().into_owned(),
        ));
        write_codex_auth_with_plan(&home, "workspace-a", "user-a", "business", "access-one");

        let warnings = Arc::new(Mutex::new(Vec::new()));
        let subscriber = RecordingSubscriber {
            warnings: Arc::clone(&warnings),
        };
        tracing::subscriber::with_default(subscriber, || {
            runner
                .send(&run, &session, "go")
                .expect("a single-turn run is not blocked by an unverifiable login");
        });
        let logged = warnings.lock().expect("lock").join("\n");
        assert!(
            logged.contains("follow-up turn will refuse to resume")
                && logged.contains("remote workspace policy"),
            "turn 1 did not say a follow-up turn cannot resume it: {logged:?}",
        );

        let mut state = State::read(&session);
        assert_eq!(
            state.codex_auth_context.as_deref(),
            Some(CODEX_AUTH_UNVERIFIABLE),
            "turn 1 still ran and recorded the sentinel, same as before this fix",
        );

        // The real second turn's `previous_thread` comes from the first child's announced
        // thread id, captured asynchronously as it runs; fix it here instead of racing a real
        // spawned process, same as the other resume tests in this module.
        state.codex_thread_id = Some("thread-x".to_string());
        session
            .set_state(state.clone().into_value())
            .expect("record a thread id for turn 2");

        let identity = CodexIdentity::of(&run);
        let session_id =
            runner.engine_session_id_with_identity(&state, &session, &run, Some(&identity));
        assert!(
            matches!(
                runner.argv(&run, &session, "continue", &session_id, Some(&identity)),
                Err(Error::Launch(message))
                    if message.contains("this plan type receives remote workspace policy")
            ),
            "turn 2 gets the same specific reason turn 1 already warned about",
        );
    }

    #[test]
    fn explicit_chatgpt_mode_ignores_a_stale_api_key_field() {
        let session = FakeSession::new("codex-chatgpt-mode-wins");
        let home = session.log.parent().expect("scratch").join("codex-home");
        let mut run = spec(json!({}));
        run.env.push((
            "CODEX_HOME".to_string(),
            home.to_string_lossy().into_owned(),
        ));
        let add_stale_key = || {
            let path = home.join("auth.json");
            let mut auth: Value = serde_json::from_slice(&std::fs::read(&path).expect("read auth"))
                .expect("auth json");
            auth["OPENAI_API_KEY"] = json!("same-stale-key");
            std::fs::write(path, serde_json::to_vec(&auth).expect("auth json"))
                .expect("write mixed auth");
        };

        write_codex_auth(&home, "account-a", "user-a", "access-one");
        add_stale_key();
        let first = codex_auth_context(&run).expect("ChatGPT login is verifiable");
        write_codex_auth(&home, "account-b", "user-b", "access-two");
        add_stale_key();
        assert_ne!(
            codex_auth_context(&run).as_deref(),
            Some(first.as_str()),
            "explicit ChatGPT mode selects tokens even when a stale API-key field remains",
        );
    }

    #[test]
    fn direct_codex_access_tokens_require_a_known_non_enterprise_plan() {
        let session = FakeSession::new("codex-direct-access-token");
        let home = session.log.parent().expect("scratch").join("codex-home");
        let mut run = spec(json!({}));
        run.env.push((
            "CODEX_HOME".to_string(),
            home.to_string_lossy().into_owned(),
        ));
        let token = |plan: &str| {
            let claims =
                serde_json::to_vec(&json!({ "plan_type": plan })).expect("agent identity claims");
            format!(
                "e30.{}.signature",
                base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(claims)
            )
        };

        run.env.push(("CODEX_ACCESS_TOKEN".into(), token("plus")));
        assert!(
            codex_auth_context(&run).is_some(),
            "a locally inspectable personal-plan Agent Identity token is bound by its digest",
        );

        run.env.last_mut().expect("access token").1 = token("business");
        assert_eq!(
            codex_auth_context(&run),
            None,
            "enterprise Agent Identity can receive remote config between turns",
        );

        run.env.last_mut().expect("access token").1 = "at-opaque-personal-token".into();
        assert_eq!(
            codex_auth_context(&run),
            None,
            "a PAT's plan is only known after a remote whoami request",
        );
    }

    #[test]
    fn opaque_codex_auth_file_modes_are_not_claimed_verifiable() {
        let session = FakeSession::new("codex-opaque-auth-file");
        let home = session.log.parent().expect("scratch").join("codex-home");
        std::fs::create_dir_all(&home).expect("Codex home");
        let mut run = spec(json!({}));
        run.env.push((
            "CODEX_HOME".to_string(),
            home.to_string_lossy().into_owned(),
        ));

        std::fs::write(
            home.join("auth.json"),
            serde_json::to_vec(&json!({
                "personal_access_token": "at-opaque",
            }))
            .expect("PAT auth json"),
        )
        .expect("write PAT auth");
        assert_eq!(
            codex_auth_context(&run),
            None,
            "Codex infers PAT mode from this field even when auth_mode is omitted",
        );

        std::fs::write(
            home.join("auth.json"),
            serde_json::to_vec(&json!({
                "auth_mode": "agentIdentity",
                "agent_identity": { "plan_type": "plus", "token": "stable" },
            }))
            .expect("Agent Identity auth json"),
        )
        .expect("write Agent Identity auth");
        assert_eq!(
            codex_auth_context(&run),
            None,
            "Agent Identity file records may be refreshed or policy-routed remotely",
        );
    }

    fn managed_preference(config: &str, requirements: &str) -> CodexManagedPreferences {
        let encode = |value: &str| {
            (!value.is_empty())
                .then(|| base64::engine::general_purpose::STANDARD.encode(value.as_bytes()))
        };
        CodexManagedPreferences {
            config_toml_base64: encode(config),
            requirements_toml_base64: encode(requirements),
        }
    }

    #[test]
    fn codex_permission_changes_preserve_login_identity() {
        let session = FakeSession::new("codex-permission-context");
        let home = session.log.parent().expect("scratch").join("codex-home");
        std::fs::create_dir_all(&home).unwrap();
        let mut run = spec(json!({}));
        run.env
            .push(("CODEX_HOME".into(), home.to_string_lossy().into_owned()));
        run.env.push(("CODEX_API_KEY".into(), "test-key".into()));
        let path = home.join("config.toml");
        std::fs::write(
            &path,
            "approval_policy = 'on-request'\nsandbox_mode = 'read-only'\n",
        )
        .unwrap();
        let before = codex_auth_context(&run).expect("API key context");
        std::fs::write(
            &path,
            "approval_policy = 'never'\nsandbox_mode = 'danger-full-access'\n",
        )
        .unwrap();
        assert_eq!(codex_auth_context(&run).as_deref(), Some(before.as_str()));
        run.env
            .push(("CODEX_API_KEY".into(), "different-key".into()));
        assert_ne!(codex_auth_context(&run).as_deref(), Some(before.as_str()));
    }

    #[test]
    fn codex_auth_context_tracks_macos_managed_preferences() {
        let session = FakeSession::new("codex-managed-context");
        let home = session.log.parent().expect("scratch").join("codex-home");
        let mut run = spec(json!({}));
        run.env.push((
            "CODEX_HOME".to_string(),
            home.to_string_lossy().into_owned(),
        ));
        write_codex_auth(&home, "account-a", "user-a", "access-one");

        let first = codex_auth_context_with_preferences(
            &run,
            managed_preference(
                "cli_auth_credentials_store = 'file'\nmodel = 'first'\n",
                "allowed_login_methods = ['chatgpt']\n",
            ),
        )
        .expect("file login under readable managed policy is verifiable");
        assert_ne!(
            codex_auth_context_with_preferences(
                &run,
                managed_preference(
                    "cli_auth_credentials_store = 'file'\nmodel = 'second'\n",
                    "allowed_login_methods = ['chatgpt']\n",
                ),
            )
            .as_deref(),
            Some(first.as_str()),
            "a managed config change must invalidate the prior binding",
        );
        assert_ne!(
            codex_auth_context_with_preferences(
                &run,
                managed_preference(
                    "cli_auth_credentials_store = 'file'\nmodel = 'first'\n",
                    "allowed_login_methods = ['api']\n",
                ),
            )
            .as_deref(),
            Some(first.as_str()),
            "a managed requirements change must invalidate the prior binding",
        );
        assert_eq!(
            codex_auth_context_with_preferences(
                &run,
                managed_preference("cli_auth_credentials_store = 'keyring'\n", ""),
            ),
            None,
            "an opaque MDM-selected keyring account cannot be verified",
        );
    }

    #[test]
    fn codex_auth_context_tracks_project_root_activation() {
        let session = FakeSession::new("codex-project-root-context");
        let root = session.log.parent().expect("scratch");
        let home = root.join("codex-home");
        let project = root.join("project");
        std::fs::create_dir_all(project.join(".codex")).expect("project config dir");
        std::fs::write(
            project.join(".codex/config.toml"),
            "sqlite_home = 'project-state'\n",
        )
        .expect("project config");
        write_codex_auth(&home, "account-a", "user-a", "access-one");
        let mut run = spec(json!({}));
        run.cwd = project.clone();
        run.env.push((
            "CODEX_HOME".to_string(),
            home.to_string_lossy().into_owned(),
        ));

        let before = codex_auth_context_with_preferences(&run, CodexManagedPreferences::default())
            .expect("file login is verifiable");
        std::fs::create_dir(project.join(".git")).expect("git marker");
        let directory =
            codex_auth_context_with_preferences(&run, CodexManagedPreferences::default())
                .expect("file login is verifiable");
        assert_ne!(directory, before, "creating a root marker changes context");

        std::fs::write(project.join(".git/HEAD"), "ref: refs/heads/main\n").expect("git HEAD");
        assert_ne!(
            codex_auth_context_with_preferences(&run, CodexManagedPreferences::default())
                .as_deref(),
            Some(directory.as_str()),
            "making a .git directory valid changes project discovery",
        );
    }

    #[cfg(windows)]
    #[test]
    fn codex_home_honors_windows_case_insensitive_run_environment() {
        let session = FakeSession::new("codex-windows-env-case");
        let home = session.log.parent().expect("scratch").join("codex-home");
        let mut run = spec(json!({}));
        run.env.push((
            "Codex_Home".to_string(),
            home.to_string_lossy().into_owned(),
        ));

        assert_eq!(codex_home(&run), Some(home));
    }

    #[cfg(windows)]
    #[test]
    fn codex_default_home_ignores_conflicting_home_environment() {
        let profile = windows_known_folder(&windows_sys::Win32::UI::Shell::FOLDERID_Profile)
            .expect("Windows profile Known Folder");
        let mut run = spec(json!({}));
        run.env = vec![
            ("HOME".into(), r"Z:\decoy-home".into()),
            ("USERPROFILE".into(), r"Z:\other-decoy".into()),
        ];

        assert_eq!(codex_home(&run), Some(profile.join(".codex")));
    }

    #[test]
    fn windows_program_data_uses_the_known_folder_or_literal_fallback() {
        assert_eq!(
            codex_program_data_or_default(Some(PathBuf::from(r"D:\CanonicalProgramData"))),
            PathBuf::from(r"D:\CanonicalProgramData"),
        );
        assert_eq!(
            codex_program_data_or_default(None),
            PathBuf::from(r"C:\ProgramData"),
        );
    }

    #[cfg(unix)]
    #[test]
    fn codex_default_home_ignores_empty_home_and_userprofile() {
        let expected = unix_passwd_home().expect("passwd home").join(".codex");
        let mut run = spec(json!({}));
        run.env = vec![
            ("HOME".into(), String::new()),
            ("USERPROFILE".into(), "/tmp/windows-style-decoy".into()),
        ];

        assert_eq!(codex_home(&run), Some(expected));
    }

    #[test]
    fn workload_identity_is_not_claimed_verifiable() {
        let session = FakeSession::new("codex-workload-identity");
        let home = session.log.parent().expect("scratch").join("codex-home");
        let mut run = spec(json!({}));
        run.env = vec![
            ("CODEX_HOME".into(), home.to_string_lossy().into_owned()),
            ("CODEX_API_KEY".into(), "otherwise-verifiable".into()),
            ("OPENAI_FEDERATION_RULE_ID".into(), "rule-1".into()),
        ];
        assert_eq!(codex_auth_context(&run), None);

        run.env.pop();
        run.env.push((
            "OPENAI_IDENTITY_TOKEN_FILE".into(),
            home.join("assertion.jwt").to_string_lossy().into_owned(),
        ));
        assert_eq!(codex_auth_context(&run), None);
    }

    #[test]
    fn codex_auth_context_tracks_api_keys_homes_and_configured_sqlite_home() {
        let session = FakeSession::new("codex-key-context");
        let root = session.log.parent().expect("scratch");
        let home = root.join("home-a");
        std::fs::create_dir_all(&home).expect("Codex home");
        std::fs::write(home.join("config.toml"), "sqlite_home = 'state-a'\n")
            .expect("Codex config");
        let mut run = spec(json!({}));
        run.cwd = root.to_path_buf();
        run.env = vec![
            ("CODEX_HOME".into(), home.to_string_lossy().into_owned()),
            ("CODEX_API_KEY".into(), "sk-alpha".into()),
            ("CODEX_SQLITE_HOME".into(), "ignored-by-config".into()),
        ];
        let first = codex_auth_context(&run).expect("explicit key is verifiable");
        assert!(
            !first.contains("sk-alpha"),
            "the binding stores only a digest"
        );

        run.env
            .iter_mut()
            .find(|(key, _)| key == "CODEX_API_KEY")
            .expect("key")
            .1 = "sk-beta".into();
        assert_ne!(codex_auth_context(&run).as_deref(), Some(first.as_str()));

        run.env
            .iter_mut()
            .find(|(key, _)| key == "CODEX_API_KEY")
            .expect("key")
            .1 = "sk-alpha".into();
        run.env
            .iter_mut()
            .find(|(key, _)| key == "CODEX_SQLITE_HOME")
            .expect("sqlite home")
            .1 = "still-ignored".into();
        assert_ne!(
            codex_auth_context(&run).as_deref(),
            Some(first.as_str()),
            "the complete child environment is conservatively bound even when config currently takes precedence",
        );

        run.env
            .iter_mut()
            .find(|(key, _)| key == "CODEX_SQLITE_HOME")
            .expect("sqlite home")
            .1 = "ignored-by-config".into();

        std::fs::write(home.join("config.toml"), "sqlite_home = 'state-b'\n")
            .expect("change Codex config");
        assert_ne!(codex_auth_context(&run).as_deref(), Some(first.as_str()));

        let other_home = root.join("home-b");
        std::fs::create_dir_all(&other_home).expect("other Codex home");
        run.env
            .iter_mut()
            .find(|(key, _)| key == "CODEX_HOME")
            .expect("Codex home")
            .1 = other_home.to_string_lossy().into_owned();
        assert_ne!(codex_auth_context(&run).as_deref(), Some(first.as_str()));
    }

    #[cfg(unix)]
    #[test]
    fn codex_auth_context_tracks_in_place_cli_replacements() {
        let session = FakeSession::new("codex-executable-context");
        let root = session.log.parent().expect("scratch");
        let bin = root.join("bin");
        std::fs::create_dir_all(&bin).expect("bin dir");
        let executable = bin.join("codex");
        std::fs::write(&executable, b"#!/bin/sh\necho codex-build-one\n")
            .expect("first executable");
        use std::os::unix::fs::PermissionsExt as _;
        let mut permissions = executable.metadata().expect("metadata").permissions();
        permissions.set_mode(0o755);
        std::fs::set_permissions(&executable, permissions).expect("executable permission");
        let mut run = spec(json!({}));
        run.path = bin.to_string_lossy().into_owned();
        let home = root.join("codex-home");
        std::fs::create_dir_all(&home).expect("Codex home");
        run.env = vec![
            ("CODEX_HOME".into(), home.to_string_lossy().into_owned()),
            ("CODEX_API_KEY".into(), "stable-login".into()),
        ];

        let first = codex_auth_context(&run).expect("first executable is identifiable");
        std::fs::write(&executable, b"#!/bin/sh\necho codex-build-two\n")
            .expect("replace executable in place");
        assert_ne!(
            codex_auth_context(&run).as_deref(),
            Some(first.as_str()),
            "a replacement at the same path cannot inherit the old CLI's thread binding",
        );
    }

    #[cfg(unix)]
    #[test]
    fn codex_auth_context_tracks_the_binary_behind_a_stable_launcher() {
        use std::os::unix::fs::PermissionsExt as _;

        let session = FakeSession::new("codex-dispatched-version-context");
        let root = session.log.parent().expect("scratch");
        let bin = root.join("bin");
        std::fs::create_dir_all(&bin).expect("bin dir");
        let launcher = bin.join("codex");
        let helper = bin.join("codex-native");
        std::fs::write(
            &launcher,
            format!("#!/bin/sh\nexec '{}' \"$@\"\n", helper.display()),
        )
        .expect("stable launcher");
        std::fs::write(&helper, b"#!/bin/sh\necho codex-cli 0.154.0\n").expect("first helper");
        for executable in [&launcher, &helper] {
            let mut permissions = executable.metadata().expect("metadata").permissions();
            permissions.set_mode(0o755);
            std::fs::set_permissions(executable, permissions).expect("executable permission");
        }
        let mut run = spec(json!({}));
        run.path = bin.to_string_lossy().into_owned();
        let home = root.join("codex-home");
        std::fs::create_dir_all(&home).expect("Codex home");
        run.env = vec![
            ("CODEX_HOME".into(), home.to_string_lossy().into_owned()),
            ("CODEX_API_KEY".into(), "stable-login".into()),
        ];

        let first = codex_auth_context(&run).expect("first dispatched version");
        std::fs::write(&helper, b"#!/bin/sh\necho codex-cli 0.155.0\n")
            .expect("replace dispatched implementation");
        assert_ne!(
            codex_auth_context(&run).as_deref(),
            Some(first.as_str()),
            "a stable npm-style launcher cannot hide a vendor binary upgrade",
        );
    }

    #[test]
    fn codex_auth_context_tracks_project_layers_and_unlisted_provider_environment() {
        let session = FakeSession::new("codex-project-context");
        let root = session.log.parent().expect("scratch");
        let home = root.join("codex-home");
        let project = root.join("project");
        std::fs::create_dir_all(home.as_path()).expect("Codex home");
        std::fs::create_dir_all(project.join(".codex")).expect("project config dir");
        let mut run = spec(json!({}));
        run.cwd = project.clone();
        run.env = vec![
            ("CODEX_HOME".into(), home.to_string_lossy().into_owned()),
            ("CODEX_API_KEY".into(), "stable-login".into()),
            ("AWS_SECRET_ACCESS_KEY".into(), "aws-alpha".into()),
        ];
        let first = codex_auth_context(&run).expect("direct key is verifiable");

        std::fs::write(
            project.join(".codex/config.toml"),
            "sqlite_home = '/tmp/codex-project-state'\n",
        )
        .expect("project config");
        assert_ne!(
            codex_auth_context(&run).as_deref(),
            Some(first.as_str()),
            "creating a project layer changes the bound context",
        );

        std::fs::remove_file(project.join(".codex/config.toml")).expect("remove project config");
        run.env
            .iter_mut()
            .find(|(key, _)| key == "AWS_SECRET_ACCESS_KEY")
            .expect("AWS credential")
            .1 = "aws-beta".into();
        assert_ne!(
            codex_auth_context(&run).as_deref(),
            Some(first.as_str()),
            "provider variables need no hard-coded allowlist",
        );
        assert!(!first.contains("aws-alpha"));
    }

    #[test]
    fn project_config_cannot_hide_the_active_openai_login() {
        let session = FakeSession::new("codex-project-provider-denylist");
        let root = session.log.parent().expect("scratch");
        let home = root.join("codex-home");
        let project = root.join("project");
        std::fs::create_dir_all(project.join(".codex")).expect("project config dir");
        std::fs::write(
            project.join(".codex/config.toml"),
            "model_provider = 'ollama'\n",
        )
        .expect("project config");
        let mut run = spec(json!({}));
        run.cwd = project;
        run.env.push((
            "CODEX_HOME".to_string(),
            home.to_string_lossy().into_owned(),
        ));

        write_codex_auth(&home, "account-a", "user-a", "access-one");
        let first = codex_auth_context(&run).expect("default OpenAI login is verifiable");
        write_codex_auth(&home, "account-b", "user-b", "access-two");
        assert_ne!(
            codex_auth_context(&run).as_deref(),
            Some(first.as_str()),
            "Codex deny-lists model_provider in project config, so it cannot suppress auth binding",
        );
    }

    #[test]
    fn requirements_and_ignored_home_files_cannot_hide_the_openai_login() {
        let session = FakeSession::new("codex-ignored-provider-layers");
        let home = session.log.parent().expect("scratch").join("codex-home");
        std::fs::create_dir_all(&home).expect("Codex home");
        for name in ["managed_config.toml", "requirements.toml"] {
            std::fs::write(home.join(name), "model_provider = 'ollama'\n")
                .expect("ignored compatibility layer");
        }
        let mut run = spec(json!({}));
        run.env.push((
            "CODEX_HOME".to_string(),
            home.to_string_lossy().into_owned(),
        ));

        write_codex_auth(&home, "account-a", "user-a", "access-one");
        let home_first =
            codex_auth_context_with_preferences(&run, CodexManagedPreferences::default())
                .expect("default OpenAI login is verifiable");
        write_codex_auth(&home, "account-b", "user-b", "access-two");
        assert_ne!(
            codex_auth_context_with_preferences(&run, CodexManagedPreferences::default())
                .as_deref(),
            Some(home_first.as_str()),
            "CODEX_HOME compatibility files are not active provider layers in Codex v0.154",
        );

        std::fs::remove_file(home.join("managed_config.toml")).expect("remove compatibility file");
        std::fs::remove_file(home.join("requirements.toml")).expect("remove requirements file");
        let requirements = managed_preference("", "model_provider = 'ollama'\n");
        let managed_first = codex_auth_context_with_preferences(&run, requirements)
            .expect("requirements do not replace provider config");
        write_codex_auth(&home, "account-c", "user-c", "access-three");
        assert_ne!(
            codex_auth_context_with_preferences(
                &run,
                managed_preference("", "model_provider = 'ollama'\n"),
            )
            .as_deref(),
            Some(managed_first.as_str()),
            "managed requirements are policy input, not an active provider selector",
        );
    }

    #[test]
    fn legacy_profile_name_does_not_load_a_profile_v2_file() {
        let session = FakeSession::new("codex-profile-v2-not-selected");
        let home = session.log.parent().expect("scratch").join("codex-home");
        std::fs::create_dir_all(&home).expect("Codex home");
        std::fs::write(
            home.join("config.toml"),
            "profile = 'foo'\n[profiles.foo]\nmodel = 'gpt-5'\n",
        )
        .expect("legacy profile config");
        std::fs::write(home.join("foo.config.toml"), "model_provider = 'ollama'\n")
            .expect("unselected profile-v2 config");
        let mut run = spec(json!({}));
        run.env.push((
            "CODEX_HOME".to_string(),
            home.to_string_lossy().into_owned(),
        ));

        write_codex_auth(&home, "account-a", "user-a", "access-one");
        let first = codex_auth_context(&run).expect("default OpenAI login is verifiable");
        write_codex_auth(&home, "account-b", "user-b", "access-two");
        assert_ne!(
            codex_auth_context(&run).as_deref(),
            Some(first.as_str()),
            "top-level profile selects [profiles.foo], not foo.config.toml without CLI --profile",
        );
    }

    #[test]
    fn a_keyring_codex_login_is_not_claimed_verifiable() {
        let session = FakeSession::new("codex-keyring-context");
        let home = session.log.parent().expect("scratch").join("codex-home");
        std::fs::create_dir_all(&home).expect("Codex home");
        std::fs::write(
            home.join("config.toml"),
            "cli_auth_credentials_store = 'keyring'\n",
        )
        .expect("Codex config");
        let mut run = spec(json!({}));
        run.env.push((
            "CODEX_HOME".to_string(),
            home.to_string_lossy().into_owned(),
        ));
        assert_eq!(codex_auth_context(&run), None);

        let runner = DetachedRunner::new(Backend::ProcessCodex);
        let opaque = FakeSession::new("codex-keyring-resume")
            .started()
            .with_state(json!({
                "codex_thread_id": "opaque-thread",
                "codex_credential": "runtime:process:codex",
                "codex_auth_context": CODEX_AUTH_UNVERIFIABLE,
            }));
        let identity = CodexIdentity::of(&run);
        assert!(matches!(
            runner.argv(&run, &opaque, "continue", "", Some(&identity)),
            Err(Error::Launch(message)) if message.contains("cannot be verified")
        ));

        run.env
            .push(("CODEX_API_KEY".into(), "explicit-key".into()));
        assert_eq!(
            codex_auth_context(&run),
            None,
            "a forced keyring login may ignore even a credential-looking environment variable",
        );
    }

    #[test]
    fn a_custom_codex_provider_binds_its_configured_credential_env() {
        let session = FakeSession::new("codex-provider-context");
        let home = session.log.parent().expect("scratch").join("codex-home");
        std::fs::create_dir_all(&home).expect("Codex home");
        std::fs::write(
            home.join("config.toml"),
            "model_provider = 'private'\n\
             [model_providers.private]\n\
             base_url = 'https://models.example.test/v1'\n\
             env_key = 'MY_PROVIDER_KEY'\n",
        )
        .expect("Codex config");
        let mut run = spec(json!({}));
        run.env = vec![
            ("CODEX_HOME".into(), home.to_string_lossy().into_owned()),
            ("MY_PROVIDER_KEY".into(), "provider-alpha".into()),
        ];
        let first = codex_auth_context(&run).expect("selected provider key is verifiable");
        run.env[1].1 = "provider-beta".into();
        assert_ne!(codex_auth_context(&run).as_deref(), Some(first.as_str()));
        assert!(!first.contains("provider-alpha"));
    }

    #[test]
    fn dynamic_non_openai_providers_cannot_borrow_a_stale_auth_file() {
        let session = FakeSession::new("codex-dynamic-provider-context");
        let root = session.log.parent().expect("scratch");
        let home = root.join("codex-home");
        std::fs::create_dir_all(&home).expect("Codex home");
        write_codex_auth(&home, "account-a", "user-a", "access-one");
        let mut run = spec(json!({}));
        run.env = vec![
            ("CODEX_HOME".into(), home.to_string_lossy().into_owned()),
            ("AWS_PROFILE".into(), "account-a".into()),
        ];

        std::fs::write(
            home.join("config.toml"),
            "model_provider = 'amazon-bedrock'\n",
        )
        .expect("Bedrock config");
        assert_eq!(
            codex_auth_context(&run),
            None,
            "AWS's file/SSO/default credential chain is not identified by OpenAI auth.json",
        );
        run.env[1].1 = "account-b".into();
        assert_eq!(codex_auth_context(&run), None);

        std::fs::write(
            home.join("config.toml"),
            "model_provider = 'private'\n\
             [model_providers.private]\n\
             base_url = 'https://models.example.test/v1'\n\
             [model_providers.private.auth]\n\
             command = 'credential-helper'\n",
        )
        .expect("command-auth config");
        assert_eq!(
            codex_auth_context(&run),
            None,
            "dynamic command output cannot be fingerprinted before Codex invokes it",
        );
    }

    #[test]
    fn cloud_managed_chatgpt_plans_are_not_claimed_verifiable() {
        let session = FakeSession::new("codex-cloud-policy-context");
        let home = session.log.parent().expect("scratch").join("codex-home");
        let mut run = spec(json!({}));
        run.env.push((
            "CODEX_HOME".to_string(),
            home.to_string_lossy().into_owned(),
        ));

        write_codex_auth_with_plan(&home, "workspace-a", "user-a", "business", "access-one");
        assert_eq!(
            codex_auth_context(&run),
            None,
            "remote enterprise config can change between turns without a local-file signal",
        );

        write_codex_auth(&home, "workspace-a", "user-a", "access-two");
        assert!(
            codex_auth_context(&run).is_some(),
            "personal plans do not load the enterprise cloud-config bundle",
        );
    }

    #[test]
    fn a_codex_thread_refuses_the_same_credential_after_auth_context_drift() {
        let runner = DetachedRunner::new(Backend::ProcessCodex);
        let mut first = spec(json!({}));
        first.credential = Some("openai-a".into());
        first.env.push(("CODEX_API_KEY".into(), "sk-first".into()));
        let first_identity = CodexIdentity::of(&first);
        let stored_context = first_identity.auth_context.expect("explicit key context");
        let state = State {
            codex_thread_id: Some("thread-a".into()),
            codex_credential: Some("openai-a".into()),
            codex_auth_context: Some(stored_context),
            ..State::default()
        };
        let serialized = serde_json::to_string(&state).expect("state json");
        assert!(
            !serialized.contains("sk-first"),
            "no credential is persisted"
        );
        let session = FakeSession::new("codex-auth-drift")
            .started()
            .with_state(state.into_value());

        let mut changed = first.clone();
        changed.env[0].1 = "sk-second".into();
        assert!(
            runner
                .engine_session_id(&State::read(&session), &session, &changed)
                .is_empty(),
            "the old thread id is not handed to the changed login",
        );
        let changed_identity = CodexIdentity::of(&changed);
        assert!(matches!(
            runner.argv(
                &changed,
                &session,
                "continue",
                "",
                Some(&changed_identity),
            ),
            Err(Error::Launch(message)) if message.contains("context changed since this thread's last turn")
        ));
    }

    /// A thread whose auth context was written by an older binary carries no current scheme tag.
    /// Its digest can never equal a current one, so rather than refuse it as an account switch —
    /// which would orphan every in-flight conversation across a formula change — the resume is
    /// allowed and the turn rewrites the state forward. The strict guard still applies once the
    /// stored context is on the current scheme (see
    /// `a_codex_thread_refuses_the_same_credential_after_auth_context_drift`).
    #[test]
    fn a_legacy_scheme_codex_thread_is_migrated_not_refused() {
        let runner = DetachedRunner::new(Backend::ProcessCodex);
        let session = FakeSession::new("codex-auth-migrate");
        // A controlled Codex home so the current login verifies deterministically, rather than
        // depending on the host's real ~/.codex (whose token refresh state would decide it).
        let home = session.log.parent().expect("scratch").join("codex-home");
        write_codex_auth(&home, "account-a", "user-a", "access-one");
        let mut run = spec(json!({}));
        run.env.push((
            "CODEX_HOME".to_string(),
            home.to_string_lossy().into_owned(),
        ));
        let identity = CodexIdentity::of(&run);
        assert!(
            identity.auth_context.is_some(),
            "the controlled login must be verifiable for this to exercise migration",
        );
        let session = session.started().with_state(json!({
            "codex_thread_id": "thread-a",
            "codex_credential": identity.credential.clone(),
            // A bare sha256 or previous-version scheme tag: the shape an older binary wrote.
            "codex_auth_context":
                "adi.codex-auth.v4:sha256:0000000000000000000000000000000000000000000000000000000000000000",
        }));
        let state = State::read(&session);
        let session_id =
            runner.engine_session_id_with_identity(&state, &session, &run, Some(&identity));
        assert_eq!(
            session_id, "thread-a",
            "engine_session_id must carry the legacy thread id forward for migration",
        );
        let argv = runner
            .argv(&run, &session, "continue", &session_id, Some(&identity))
            .expect("a legacy-scheme thread must be migrated forward, not refused");
        assert!(
            argv.join(" ").contains("thread-a"),
            "the legacy thread id is resumed rather than a fresh one opened: {argv:?}",
        );
    }

    #[test]
    fn an_unverifiable_codex_thread_is_never_migrated_on_resume() {
        let runner = DetachedRunner::new(Backend::ProcessCodex);
        let session = FakeSession::new("codex-unverifiable-no-migrate");
        let home = session.log.parent().expect("scratch").join("codex-home");
        write_codex_auth(&home, "account-a", "user-a", "access-one");
        let mut run = spec(json!({}));
        run.env.push((
            "CODEX_HOME".to_string(),
            home.to_string_lossy().into_owned(),
        ));
        let identity = CodexIdentity::of(&run);
        assert!(identity.auth_context.is_some());
        let session = session.started().with_state(json!({
            "codex_thread_id": "thread-unverified",
            "codex_credential": identity.credential.clone(),
            "codex_auth_context": CODEX_AUTH_UNVERIFIABLE,
        }));
        let state = State::read(&session);
        let session_id =
            runner.engine_session_id_with_identity(&state, &session, &run, Some(&identity));
        assert!(
            session_id.is_empty(),
            "an unverifiable thread id must never be migrated into a verified resume",
        );
        assert!(matches!(
            runner.argv(&run, &session, "continue", &session_id, Some(&identity)),
            Err(Error::Launch(message)) if message.contains("previous turn was not bound to a verifiable")
        ));
    }

    #[test]
    fn codex_runtime_config_mutations_preserve_login_identity() {
        let session = FakeSession::new("codex-runtime-config-mutations");
        let home = session.log.parent().expect("scratch").join("codex-home");
        std::fs::create_dir_all(&home).unwrap();
        write_codex_auth(&home, "account-a", "user-a", "access-one");
        let mut run = spec(json!({}));
        run.env.push((
            "CODEX_HOME".to_string(),
            home.to_string_lossy().into_owned(),
        ));
        let before = codex_auth_context(&run).expect("missing config.toml is verifiable");

        // Codex routinely creates or updates config.toml on Turn 1 with project trust,
        // notices, TUI/desktop preferences, plugins, or model selection.
        let path = home.join("config.toml");
        std::fs::write(
            &path,
            "approval_policy = 'never'\n\
             sandbox_mode = 'danger-full-access'\n\
             model = 'gpt-5.4'\n\
             model_reasoning_effort = 'high'\n\
             [projects.\"/tmp/some-workspace\"]\n\
             trust_level = 'trusted'\n\
             [notice]\n\
             hide_full_access_warning = true\n\
             [tui]\n\
             screen_reader_detection_done = true\n",
        )
        .unwrap();
        assert_eq!(
            codex_auth_context(&run).as_deref(),
            Some(before.as_str()),
            "routine Codex writes to config.toml must not invalidate resume",
        );

        // Changing an actual state/identity key must still invalidate the digest.
        std::fs::write(
            &path,
            "sqlite_home = '/tmp/other-codex-state'\n\
             [projects.\"/tmp/some-workspace\"]\n\
             trust_level = 'trusted'\n",
        )
        .unwrap();
        assert_ne!(
            codex_auth_context(&run).as_deref(),
            Some(before.as_str()),
            "state-path config changes must still invalidate resume",
        );
    }

    #[test]
    fn codex_adi_platform_env_changes_preserve_login_identity() {
        let session = FakeSession::new("codex-adi-platform-env");
        let home = session.log.parent().expect("scratch").join("codex-home");
        std::fs::create_dir_all(&home).unwrap();
        write_codex_auth(&home, "account-a", "user-a", "access-one");
        let mut run = spec(json!({}));
        run.env.push((
            "CODEX_HOME".to_string(),
            home.to_string_lossy().into_owned(),
        ));
        run.env.push(("ADI_RUN_ID".into(), "conv-1".into()));
        let before = codex_auth_context(&run).expect("base run is verifiable");

        // Moving between CLI and adi-app (ADI_LEASE/ADI_LEASE_URL) or adding a project
        // knowledge base (ADI_KNOWLEDGE/ADI_MEMORY) must not look like an account change.
        run.env.push(("ADI_LEASE".into(), "cap-token-1".into()));
        run.env
            .push(("ADI_LEASE_URL".into(), "http://127.0.0.1:8000".into()));
        run.env.push(("ADI_KNOWLEDGE".into(), "kb-1 kb-2".into()));
        run.env.push(("ADI_MEMORY".into(), "mem-1".into()));
        assert_eq!(
            codex_auth_context(&run).as_deref(),
            Some(before.as_str()),
            "ADI platform env plumbing must not invalidate Codex resume",
        );

        // If a custom provider explicitly names one of those keys as its env_key, bind it.
        std::fs::write(
            home.join("config.toml"),
            "model_provider = 'custom'\n\
             [model_providers.custom]\n\
             base_url = 'https://models.example.test/v1'\n\
             env_key = 'ADI_LEASE'\n",
        )
        .unwrap();
        let with_custom = codex_auth_context(&run).expect("custom provider is verifiable");
        run.env
            .iter_mut()
            .find(|(k, _)| k == "ADI_LEASE")
            .unwrap()
            .1 = "cap-token-2".into();
        assert_ne!(
            codex_auth_context(&run).as_deref(),
            Some(with_custom.as_str()),
            "an ADI_* var explicitly referenced as provider env_key must remain bound",
        );
    }

    #[test]
    fn codex_git_init_without_project_config_preserves_login_identity() {
        let session = FakeSession::new("codex-git-init-no-project-cfg");
        let root = session.log.parent().expect("scratch");
        let home = root.join("codex-home");
        let project = root.join("fresh-workspace");
        std::fs::create_dir_all(&project).unwrap();
        write_codex_auth(&home, "account-a", "user-a", "access-one");
        let mut run = spec(json!({}));
        run.cwd = project.clone();
        run.env.push((
            "CODEX_HOME".to_string(),
            home.to_string_lossy().into_owned(),
        ));

        let before = codex_auth_context_with_preferences(&run, CodexManagedPreferences::default())
            .expect("workspace without .git is verifiable");
        std::fs::create_dir(project.join(".git")).unwrap();
        std::fs::write(project.join(".git/HEAD"), "ref: refs/heads/main\n").unwrap();
        assert_eq!(
            codex_auth_context_with_preferences(&run, CodexManagedPreferences::default())
                .as_deref(),
            Some(before.as_str()),
            "git init without any ancestor .codex/config.toml must not break resume",
        );
    }

    #[test]
    fn codex_auth_context_drift_names_the_changed_component() {
        let runner = DetachedRunner::new(Backend::ProcessCodex);
        let session = FakeSession::new("codex-drift-diagnostics");
        let home = session.log.parent().expect("scratch").join("codex-home");
        write_codex_auth(&home, "account-a", "user-a", "access-one");
        let mut run = spec(json!({}));
        run.credential = Some("openai-a".into());
        run.env.push((
            "CODEX_HOME".to_string(),
            home.to_string_lossy().into_owned(),
        ));
        let first_identity = CodexIdentity::of(&run);
        let stored_context = first_identity.auth_context.expect("initial context");
        let session = session.started().with_state(json!({
            "codex_thread_id": "thread-a",
            "codex_credential": "openai-a",
            "codex_auth_context": stored_context,
        }));

        // Switch auth.json account -> error should pinpoint auth.json login.
        write_codex_auth(&home, "account-b", "user-b", "access-two");
        let switched_identity = CodexIdentity::of(&run);
        let err = runner
            .argv(&run, &session, "continue", "", Some(&switched_identity))
            .expect_err("account switch must refuse resume");
        let msg = err.to_string();
        assert!(
            msg.contains("Codex auth.json login changed"),
            "drift message must name the changed component: {msg}",
        );
        assert!(
            !msg.contains("access-two") && !msg.contains("account-b"),
            "drift message must not leak credential or account values: {msg}",
        );
    }

    #[test]
    fn a_pinned_legacy_codex_thread_without_auth_context_fails_closed() {
        let runner = DetachedRunner::new(Backend::ProcessCodex);
        let mut run = spec(json!({}));
        run.credential = Some("openai-a".into());
        run.env.push(("CODEX_API_KEY".into(), "sk-current".into()));
        let session = FakeSession::new("codex-auth-unbound")
            .started()
            .with_state(json!({
                "codex_thread_id": "thread-a",
                "codex_credential": "openai-a",
            }));
        let identity = CodexIdentity::of(&run);
        assert!(matches!(
            runner.argv(&run, &session, "continue", "", Some(&identity)),
            Err(Error::Launch(message)) if message.contains("not bound to a login/session context")
        ));
    }

    #[test]
    fn a_started_codex_conversation_without_a_thread_id_is_not_silently_reopened() {
        let runner = DetachedRunner::new(Backend::ProcessCodex);
        let session = FakeSession::new("codex-missing")
            .started()
            .with_state(json!({ "codex_credential": "runtime:process:codex" }));
        let run = spec(json!({}));
        let identity = CodexIdentity::of(&run);
        assert!(matches!(
            runner.argv(&run, &session, "again", "", Some(&identity)),
            Err(Error::Launch(message)) if message.contains("thread id is missing")
        ));
    }

    #[test]
    fn a_claude_turn_after_a_rewind_resumes_at_the_recorded_entry() {
        let session = FakeSession::new("claude-rewound")
            .started()
            .with_state(json!({ "session_id": "sid-1", "resume_at": "entry-7" }));

        let argv = argv_of(
            Backend::HarnessClaudeSdk,
            &spec(json!({})),
            &session,
            "again",
        );
        assert!(
            argv.windows(3)
                .any(|w| w[0] == "--resume" && w[2] == "--resume-session-at")
                && argv.iter().any(|arg| arg == "entry-7"),
            "{argv:?}"
        );
    }

    /// Claude's own file says how much of its session is older than the cut. The next turn resumes
    /// at the last such entry; when there is none it has to open another session, because the
    /// recorded one still holds everything the reader dropped.
    #[test]
    fn a_rewind_resumes_claude_at_its_last_kept_entry_or_opens_a_new_session() {
        let runner = DetachedRunner::new(Backend::HarnessClaudeSdk);
        let run = spec(json!({}));
        let entry = |uuid: &str, parent: Option<&str>, second: u32| {
            json!({
                "uuid": uuid,
                "parentUuid": parent,
                "timestamp": format!("1970-01-01T00:00:{second}.000Z"),
            })
            .to_string()
        };
        let entries = [
            entry("ask-1", None, 11),
            entry("answer-1", Some("ask-1"), 12),
            entry("ask-2", Some("answer-1"), 21),
            entry("answer-2", Some("ask-2"), 22),
        ];

        for (tag, from, kept) in [
            ("claude-rewound-second", 20_000, Some("answer-1")),
            ("claude-rewound-first", 10_000, None),
        ] {
            let session = FakeSession::new(tag)
                .started()
                .with_state(json!({ "session_id": "recorded" }));
            let projects = session.log.with_file_name("projects");
            std::fs::create_dir_all(projects.join("-tmp")).expect("a project directory");
            std::fs::write(projects.join("-tmp/recorded.jsonl"), entries.join("\n"))
                .expect("Claude's session file");

            rewind_claude(&session, from, Some(&projects)).expect("rewind");
            let id = runner.engine_session_id(&State::read(&session), &session, &run);
            let argv = runner
                .argv(&run, &session, "reworded", &id, None)
                .expect("argv");
            if let Some(entry) = kept {
                let resumed = ["--resume", "recorded", "--resume-session-at", entry];
                assert!(argv.windows(4).any(|w| w == resumed), "{tag}: {argv:?}");
            } else {
                assert_ne!(id, "recorded", "{tag}");
                assert!(
                    argv.windows(2).any(|w| w == ["--session-id", id.as_str()]),
                    "{tag}: {argv:?}"
                );
                assert!(!argv.iter().any(|arg| arg == "--resume"), "{tag}: {argv:?}");
            }
        }
    }

    /// Through [`Runner::rewind`] itself, which the test above goes past to bring a directory of its
    /// own. A chat with no recorded session has no file to look for.
    #[test]
    fn a_rewind_before_claude_opened_a_session_asks_for_a_new_one() {
        let session = FakeSession::new("claude-reopened").started();
        DetachedRunner::new(Backend::HarnessClaudeSdk)
            .rewind(&session, 0, None)
            .expect("rewind");
        assert!(State::read(&session).reopen);
    }

    #[test]
    fn codex_opens_fresh_when_a_conversation_first_reaches_it_by_failover() {
        let mut run = spec(json!({ "system_prompt": "Codex opening" }));
        run.credential = Some("openai-a".to_string());
        let session = FakeSession::new("claude-to-codex")
            .started()
            .with_state(json!({ "session_id": "claude-thread" }));

        let argv = argv_of(Backend::ProcessCodex, &run, &session, "try here");
        assert!(!argv.iter().any(|arg| arg == "resume"), "{argv:?}");
        let opts: Value = serde_json::from_str(&argv[4]).unwrap();
        assert_eq!(opts["thread"]["developerInstructions"], "Codex opening");
        assert_eq!(argv.last().map(String::as_str), Some("try here"));
    }

    #[test]
    fn a_codex_thread_is_never_reused_on_another_credential() {
        let mut run = spec(json!({}));
        run.credential = Some("openai-b".to_string());
        let session = FakeSession::new("codex-credential-switch")
            .started()
            .with_state(json!({
                "codex_thread_id": "belongs-to-a",
                "codex_credential": "openai-a",
            }));

        assert!(
            DetachedRunner::new(Backend::ProcessCodex)
                .engine_session_id(&State::read(&session), &session, &run)
                .is_empty(),
            "the old login's id is not offered to the new login"
        );
        let argv = argv_of(Backend::ProcessCodex, &run, &session, "try b");
        assert!(!argv.iter().any(|arg| arg == "resume"), "{argv:?}");
    }

    #[test]
    fn each_engine_session_id_comes_from_its_own_state_slot() {
        let claude = DetachedRunner::new(Backend::HarnessClaudeSdk);
        let mut run = spec(json!({}));
        run.env
            .push(("CODEX_API_KEY".into(), "stable-test-login".into()));
        let codex_context = codex_auth_context(&run).expect("explicit key context");
        let known = FakeSession::new("known").started().with_state(json!({
            "pid": 1,
            "session_id": "claude-kept",
            "codex_thread_id": "codex-kept",
            "codex_credential": "runtime:process:codex",
            "codex_auth_context": codex_context,
        }));
        assert_eq!(
            claude.engine_session_id(&State::read(&known), &known, &run),
            "claude-kept"
        );
        assert_eq!(
            DetachedRunner::new(Backend::ProcessCodex).engine_session_id(
                &State::read(&known),
                &known,
                &run,
            ),
            "codex-kept"
        );

        let fresh = FakeSession::new("fresh");
        let minted = claude.engine_session_id(&State::read(&fresh), &fresh, &run);
        assert_eq!(minted.len(), 36, "a v4 uuid: {minted}");
        assert!(
            DetachedRunner::new(Backend::ProcessCodex)
                .engine_session_id(&State::read(&fresh), &fresh, &run)
                .is_empty(),
            "Codex generates its own id"
        );

        let legacy = FakeSession::new("legacy-codex").started();
        legacy.write_log(
            r#"{"type":"thread.started","thread_id":"recovered-from-log"}
{"type":"turn.completed"}
"#,
        );
        assert!(
            DetachedRunner::new(Backend::ProcessCodex)
                .engine_session_id(&State::read(&legacy), &legacy, &run)
                .is_empty(),
            "a pre-upgrade id cannot prove which ambient account created it",
        );
        assert!(matches!(
            DetachedRunner::new(Backend::ProcessCodex).argv(
                &run,
                &legacy,
                "continue",
                "",
                Some(&CodexIdentity::of(&run)),
            ),
            Err(Error::Launch(message)) if message.contains("credential and login/session context")
        ));

        let mut pinned = run.clone();
        pinned.credential = Some("openai-a".to_string());
        assert!(
            DetachedRunner::new(Backend::ProcessCodex)
                .engine_session_id(&State::read(&legacy), &legacy, &pinned)
                .is_empty(),
            "an unbound legacy id is never handed to a pinned credential"
        );
        assert!(matches!(
            DetachedRunner::new(Backend::ProcessCodex).argv(
                &pinned,
                &legacy,
                "continue",
                "",
                Some(&CodexIdentity::of(&pinned)),
            ),
            Err(Error::Launch(message)) if message.contains("credential and login/session context")
        ));

        let adi = DetachedRunner::new(Backend::HarnessAdi);
        assert!(
            adi.engine_session_id(&State::read(&fresh), &fresh, &run)
                .is_empty()
        );
    }

    /// A `working_dir` decides where the child is *spawned* — [`RunSpec::cwd`], resolved once by the
    /// agent layer — so it must never also leak into the argv. No engine has such a flag, and a
    /// second answer to the same question is how the two drift apart.
    #[test]
    fn a_working_dir_never_reaches_the_engines_command() {
        let spec = spec(json!({ "working_dir": "/repo/main" }));
        for backend in [
            Backend::ProcessClaude,
            Backend::ProcessCodex,
            Backend::HarnessClaudeSdk,
        ] {
            let argv = argv_of(backend.clone(), &spec, &FakeSession::new("workdir"), "go");
            assert!(
                !argv.iter().any(|arg| arg.contains("/repo/main")),
                "{backend}: {argv:?}"
            );
        }
    }

    /// Where the run starts has to be *stated*, not merely exported.
    ///
    /// `ADI_WORKDIR` serves a script; it does nothing for the agent itself, which reads prose — and
    /// one left to infer its directory re-derives it from the task and prefixes `cd …` onto command
    /// after command, writing to the wrong place the first time one forgets. This is the assertion
    /// that keeps the note in the prompt: it went missing once already, when prompt composition moved
    /// out of the store and only tool help came with it.
    #[test]
    fn the_run_is_told_where_it_starts_before_it_is_told_about_its_tools() {
        let mut located = spec(json!({}));
        located.system_prompt = Some("You are a planner.".to_string());
        located.workspace_note = Some("# Where you are\n\nYou start in /repo/main.".to_string());
        located.tools = vec![tool("adi-tasks")];

        let claude = argv_of(
            Backend::ProcessClaude,
            &located,
            &FakeSession::new("claude-located"),
            "go",
        );
        let at = claude
            .iter()
            .position(|arg| arg == "--append-system-prompt")
            .expect("claude takes a system prompt");
        let prompt = &claude[at + 1];
        let note = prompt
            .find("# Where you are")
            .expect("the location is stated");
        let tools = prompt.find("# Your tools").expect("the tools are listed");
        assert!(note < tools, "{prompt}");
        assert!(prompt.starts_with("You are a planner."), "{prompt}");

        let codex = argv_of(
            Backend::ProcessCodex,
            &located,
            &FakeSession::new("codex-located"),
            "go",
        );
        let codex_opts: Value = serde_json::from_str(&codex[4]).unwrap();
        let codex_prompt = codex_opts["thread"]["developerInstructions"]
            .as_str()
            .expect("codex carries composed developerInstructions");
        let codex_note = codex_prompt
            .find("# Where you are")
            .expect("codex gets the location note");
        let codex_tools = codex_prompt
            .find("# Your tools")
            .expect("codex gets the tools list");
        assert!(codex_note < codex_tools, "{codex_prompt}");
        assert!(
            codex_prompt.starts_with("You are a planner."),
            "{codex_prompt}"
        );
        assert_eq!(codex.last().map(String::as_str), Some("go"));
    }

    /// Both Claude engines are pointed at this run's own MCP server, scoped to the conversation it
    /// belongs to and to the directory the run is about. Codex is not: it reads none of these flags.
    #[test]
    fn the_claude_engines_are_launched_with_this_runs_mcp_server() {
        for backend in [Backend::ProcessClaude, Backend::HarnessClaudeSdk] {
            let argv = argv_of(
                backend.clone(),
                &spec(json!({})),
                &FakeSession::new("served"),
                "go",
            );
            let at = argv
                .iter()
                .position(|arg| arg == "--mcp-config")
                .unwrap_or_else(|| panic!("{backend:?} takes an mcp config: {argv:?}"));
            let config: Value = serde_json::from_str(&argv[at + 1]).expect("mcp config is json");
            let server = &config["mcpServers"][crate::backends::mcp::SERVER];
            let spawn_args: Vec<&str> = server["args"]
                .as_array()
                .expect("args")
                .iter()
                .map(|a| a.as_str().expect("string"))
                .collect();
            assert_eq!(spawn_args[0], "mcp-serve");
            assert!(spawn_args.contains(&"solver"), "{spawn_args:?}");
            assert!(spawn_args.contains(&"conv-1"), "{spawn_args:?}");
            let dir = spawn_args
                .iter()
                .position(|a| *a == "--dir")
                .expect("the run directory is passed");
            assert_eq!(spawn_args[dir + 1], std::env::temp_dir().to_string_lossy());

            assert!(
                argv.iter().any(|arg| arg == "--strict-mcp-config"),
                "{argv:?}"
            );
            let terminator = argv
                .iter()
                .position(|arg| arg == "--")
                .unwrap_or_else(|| panic!("{backend:?} ends option parsing: {argv:?}"));
            assert!(
                at < terminator,
                "the mcp config must precede `--`: {argv:?}"
            );
        }

        let codex = argv_of(
            Backend::ProcessCodex,
            &spec(json!({})),
            &FakeSession::new("codex-mcp"),
            "go",
        );
        assert!(
            codex.iter().all(|arg| arg != "--mcp-config"),
            "codex reads no such flag: {codex:?}"
        );
    }

    /// The two halves that make the MCP server usable rather than merely present: the engine's own
    /// built-ins are off — the shell for good — and ours is granted. Granting is what is easy to
    /// forget: an ungranted MCP tool is advertised to the model and then refused when it calls it.
    #[test]
    fn a_run_starts_with_no_engine_tools_and_the_grant_for_ours() {
        let flag = |argv: &[String], name: &str| -> String {
            let at = argv
                .iter()
                .position(|arg| arg == name)
                .unwrap_or_else(|| panic!("{name} is set: {argv:?}"));
            argv[at + 1].clone()
        };

        for backend in [Backend::ProcessClaude, Backend::HarnessClaudeSdk] {
            let argv = argv_of(
                backend.clone(),
                &spec(json!({})),
                &FakeSession::new("scoped"),
                "go",
            );
            let allowed = flag(&argv, "--allowed-tools");
            assert!(allowed.split(',').any(|t| t == "mcp__adi"), "{allowed}");
            assert_eq!(flag(&argv, "--tools"), "", "{argv:?}");
        }

        let opinionated = spec(json!({ "allowed_tools": "Read,mcp__adi,Bash" }));
        let argv = argv_of(
            Backend::ProcessClaude,
            &opinionated,
            &FakeSession::new("opinionated"),
            "go",
        );
        let allowed = flag(&argv, "--allowed-tools");
        assert_eq!(flag(&argv, "--tools"), "Read", "{argv:?}");
        assert!(allowed.split(',').any(|t| t == "Read"), "{allowed}");
        assert_eq!(
            allowed.split(',').filter(|t| *t == "mcp__adi").count(),
            1,
            "a grant already present is not repeated: {allowed}"
        );
        for engine_tool in crate::backends::mcp::ENGINE_SHELL_TOOLS {
            assert!(
                !flag(&argv, "--tools").split(',').any(|t| t == *engine_tool),
                "{engine_tool} is never grantable: {argv:?}"
            );
        }
    }

    /// Tool help is prompt material for the Claude engines and poison for Codex, whose
    /// `system_prompt` is really its opening user turn.
    #[test]
    fn tool_help_reaches_claudes_system_prompt_and_never_codexs() {
        let mut with_tools = spec(json!({}));
        with_tools.tools = vec![tool("adi-tasks")];
        with_tools.system_prompt = Some("You are a planner.".to_string());

        let claude = argv_of(
            Backend::ProcessClaude,
            &with_tools,
            &FakeSession::new("claude-tools"),
            "go",
        );
        let at = claude
            .iter()
            .position(|arg| arg == "--append-system-prompt")
            .expect("claude takes a system prompt");
        let prompt = &claude[at + 1];
        assert!(prompt.starts_with("You are a planner."), "{prompt}");
        assert!(prompt.contains("## adi-tasks"), "{prompt}");
        assert!(prompt.contains("Usage: adi-tasks <CMD>"), "{prompt}");

        let codex = argv_of(
            Backend::ProcessCodex,
            &with_tools,
            &FakeSession::new("codex-tools"),
            "fix the tests",
        );
        let codex_opts: Value = serde_json::from_str(&codex[4]).unwrap();
        let codex_prompt = codex_opts["thread"]["developerInstructions"]
            .as_str()
            .expect("codex passes composed developerInstructions");
        assert!(
            codex_prompt.starts_with("You are a planner."),
            "{codex_prompt}"
        );
        assert!(codex_prompt.contains("## adi-tasks"), "{codex_prompt}");
        assert!(
            codex_prompt.contains("Usage: adi-tasks <CMD>"),
            "{codex_prompt}"
        );
        assert_eq!(codex.last().map(String::as_str), Some("fix the tests"));
    }

    /// The adi loop's turn is a re-entry into this binary addressed by agent + conversation, and
    /// its prompt travels in the environment because there is no flag to put it on.
    #[test]
    fn the_adi_loop_reenters_this_binary_and_carries_its_prompt_in_the_environment() {
        let runner = DetachedRunner::new(Backend::HarnessAdi);
        let session = FakeSession::new("adi");
        let mut spec = spec(json!({ "provider": "ollama", "model": "qwen3.6" }));
        spec.tools = vec![tool("adi-db")];
        spec.system_prompt = Some("You are an operator.".to_string());

        let argv = runner.argv(&spec, &session, "hi", "", None).expect("argv");
        assert_eq!(
            std::path::Path::new(&argv[0])
                .file_name()
                .and_then(|n| n.to_str()),
            Some("adi-mono")
        );
        assert!(argv.iter().any(|arg| arg == "harness-turn"));
        assert!(argv.iter().any(|arg| arg == "solver"), "{argv:?}");
        assert!(argv.iter().any(|arg| arg == "conv-1"), "{argv:?}");

        let env = runner.run_env(&spec);
        let prompt = env
            .iter()
            .find(|(key, _)| key == SYSTEM_PROMPT_ENV)
            .map(|(_, value)| value.as_str())
            .expect("the composed prompt is exported");
        assert!(prompt.starts_with("You are an operator."), "{prompt}");
        assert!(prompt.contains("## adi-db"), "{prompt}");

        let claude = DetachedRunner::new(Backend::HarnessClaudeSdk);
        assert!(
            claude
                .run_env(&spec)
                .iter()
                .all(|(key, _)| key != SYSTEM_PROMPT_ENV)
        );
    }

    #[test]
    fn a_claude_log_translates_to_steps_an_answer_and_metrics() {
        let session = FakeSession::new("claude-events").with_state(json!({ "pid": dead_pid() }));
        session.write_log(&format!(
            "{}\n{}\n{}\n{}\n",
            json!({"type": "assistant", "message": {"content": [
                {"type": "thinking", "thinking": "let me look"},
                {"type": "tool_use", "id": "t1", "name": "Read", "input": {"path": "a.rs"}}
            ]}}),
            json!({"type": "user", "message": {"content": [
                {"type": "tool_result", "tool_use_id": "t1", "content": "fn main() {}"}
            ]}}),
            json!({"type": "assistant", "message": {"content": [{"type": "text", "text": "done"}]}}),
            json!({"type": "result", "result": "done", "usage": {"input_tokens": 12, "output_tokens": 3}}),
        ));

        let runner = DetachedRunner::new(Backend::HarnessClaudeSdk);
        let batch = runner.events(&session, None).expect("events");
        assert!(matches!(
            batch.events[0],
            RunEvent::Step(Step::Thinking { .. })
        ));
        assert!(matches!(
            &batch.events[1],
            RunEvent::Step(Step::Tool { name, status, output, .. })
                if name == "Read" && *status == ToolStatus::Ok && output == "fn main() {}"
        ));
        assert!(matches!(&batch.events[2], RunEvent::Answer { text } if text == "done"));
        assert!(matches!(&batch.events[3], RunEvent::Metrics(m) if m.input_tokens == Some(12)));

        assert_eq!(batch.events.len(), 5, "{:?}", batch.events);
        assert!(matches!(
            batch.events[4],
            RunEvent::Finished {
                ok: true,
                error: None
            }
        ));
        let next = runner
            .events(&session, Some(&batch.cursor))
            .expect("events");
        assert!(next.events.is_empty(), "{:?}", next.events);
        assert_eq!(next.cursor, batch.cursor);
    }

    #[test]
    fn a_reaped_child_finishes_and_keeps_its_unterminated_output() {
        let session = FakeSession::new("reaped-events")
            .started()
            .with_state(json!({ "pid": 4321, "started": 111 }));
        session.write_log("final answer without a newline");
        forget_child(
            session.state_writer().unwrap().as_ref(),
            Spawned {
                pid: 4321,
                started: Some(111),
            },
            None,
            None,
            None,
        );
        assert_eq!(State::read(&session).pid, None);

        let runner = DetachedRunner::new(Backend::ProcessClaude);
        let batch = runner.events(&session, None).expect("completed events");
        assert_eq!(
            batch.events,
            vec![
                RunEvent::Answer {
                    text: "final answer without a newline".into()
                },
                RunEvent::Finished {
                    ok: true,
                    error: None
                },
            ]
        );
        assert!(
            runner
                .events(&session, Some(&batch.cursor))
                .unwrap()
                .events
                .is_empty()
        );
    }

    #[test]
    fn an_old_cleared_child_state_still_finishes() {
        let session = FakeSession::new("legacy-cleared-events")
            .started()
            .with_state(json!({}));
        session.write_log("old answer without a newline");
        let batch = DetachedRunner::new(Backend::ProcessClaude)
            .events(&session, None)
            .unwrap();
        assert!(batch.events.iter().any(|event| matches!(event,
            RunEvent::Answer { text } if text == "old answer without a newline")));
        assert!(
            batch
                .events
                .iter()
                .any(|event| matches!(event, RunEvent::Finished { .. }))
        );
    }

    #[test]
    fn a_reused_pid_does_not_keep_the_event_stream_open() {
        let pid = std::process::id();
        let started = detached::process_start_millis(pid).expect("current process start");
        let session = FakeSession::new("reused-pid-events")
            .started()
            .with_state(json!({ "pid": pid, "started": started.saturating_sub(60_000) }));
        session.write_log("completed answer without a newline");
        let runner = DetachedRunner::new(Backend::ProcessClaude);
        assert!(!runner.is_alive(&session));
        let batch = runner.events(&session, None).unwrap();
        assert!(
            batch
                .events
                .iter()
                .any(|event| matches!(event, RunEvent::Finished { .. }))
        );
        assert!(batch.events.iter().any(|event| matches!(event,
            RunEvent::Answer { text } if text == "completed answer without a newline")));
    }

    #[test]
    fn a_session_that_never_started_has_no_completion_event() {
        let session = FakeSession::new("unstarted-events");
        assert!(
            DetachedRunner::new(Backend::ProcessClaude)
                .events(&session, None)
                .unwrap()
                .events
                .is_empty()
        );
    }

    /// The adi loop's own event lines, and the cursor doing its job: a turn still writing hands
    /// back only what it has finished a line of, and the next read picks up exactly there.
    #[test]
    fn the_adi_loops_events_are_read_incrementally_from_the_cursor() {
        // A live pid: this process. The turn reads as still running, so a partial trailing line is
        // left for the next poll rather than parsed in half.
        let session =
            FakeSession::new("adi-events").with_state(json!({ "pid": std::process::id() }));
        session.write_log(&format!(
            "{}\n{}",
            json!({"kind": "tool", "id": "c1", "name": "Grep", "input": "{}", "status": "running"}),
            r#"{"kind": "answer", "text": "half a li"#,
        ));

        let runner = DetachedRunner::new(Backend::HarnessAdi);
        let first = runner.events(&session, None).expect("events");
        assert_eq!(first.events.len(), 1, "{:?}", first.events);
        assert!(matches!(
            &first.events[0],
            RunEvent::Step(Step::Tool { name, status, .. })
                if name == "Grep" && *status == ToolStatus::Running
        ));
        assert!(
            !first
                .events
                .iter()
                .any(|e| matches!(e, RunEvent::Finished { .. })),
            "a running turn has not finished",
        );

        session.write_log(&format!(
            "{}\n{}\n",
            json!({"kind": "tool", "id": "c1", "name": "Grep", "input": "{}", "status": "running"}),
            json!({"kind": "answer", "text": "found it"}),
        ));
        let second = runner
            .events(&session, Some(&first.cursor))
            .expect("events");
        assert_eq!(second.events.len(), 1, "{:?}", second.events);
        assert!(matches!(&second.events[0], RunEvent::Answer { text } if text == "found it"));
    }

    #[test]
    fn a_cursor_past_the_end_starts_over() {
        let session = FakeSession::new("truncated").with_state(json!({ "pid": dead_pid() }));
        session.write_log("short\n");
        let batch = DetachedRunner::new(Backend::ProcessCodex)
            .events(
                &session,
                Some(&json!({ "offset": 9_000, "finished": true })),
            )
            .expect("events");
        assert!(
            matches!(&batch.events[0], RunEvent::Answer { text } if text == "short"),
            "{:?}",
            batch.events
        );
    }

    /// The bug this guards: a whole-turn read used to stop at the incremental chunk size, and a
    /// long tool-using run writes far past it. Everything that says how the run *ended* — the
    /// answer, the `result` telemetry — is written last, so the read that stopped early reported a
    /// completed run as one with no answer and no metrics, which is what the outcome is built from.
    #[test]
    fn a_log_past_the_chunk_size_still_yields_its_answer_and_metrics() {
        let session = FakeSession::new("oversized").with_state(json!({ "pid": dead_pid() }));
        // Tool results big enough to push the closing events past one chunk, as a run that screen-
        // shots or cats files does within a few minutes.
        let filler = "x".repeat(64 * 1024);
        let mut log = String::new();
        for i in 0..40 {
            log.push_str(&json!({"type": "assistant", "message": {"content": [
                {"type": "tool_use", "id": format!("t{i}"), "name": "Bash", "input": {"command": "cat big"}}
            ]}}).to_string());
            log.push('\n');
            log.push_str(
                &json!({"type": "user", "message": {"content": [
                    {"type": "tool_result", "tool_use_id": format!("t{i}"), "content": filler}
                ]}})
                .to_string(),
            );
            log.push('\n');
        }
        log.push_str(
            &json!({"type": "result", "result": "all done",
            "terminal_reason": "completed", "num_turns": 80})
            .to_string(),
        );
        log.push('\n');
        assert!(
            log.len() as u64 > MAX_PARSE_BYTES,
            "the fixture must outgrow one chunk: {}",
            log.len()
        );
        session.write_log(&log);

        let batch = DetachedRunner::new(Backend::HarnessClaudeSdk)
            .events(&session, None)
            .expect("events");
        assert!(
            batch
                .events
                .iter()
                .any(|e| matches!(e, RunEvent::Answer { text } if text == "all done")),
            "the answer is at the end of the log and must survive the read",
        );
        assert!(
            batch.events.iter().any(|e| matches!(
                e,
                RunEvent::Metrics(m) if m.terminal_reason.as_deref() == Some("completed")
            )),
            "so must the telemetry the outcome is built from",
        );
        let tools = batch
            .events
            .iter()
            .filter(|e| matches!(e, RunEvent::Step(Step::Tool { .. })))
            .count();
        assert_eq!(
            tools, 40,
            "and every step in between, not just the first chunk's"
        );
    }

    /// An incremental read cuts its chunk at the last newline in it, so a line longer than the
    /// chunk leaves nothing to cut on — the read consumed nothing and the cursor came back where it
    /// went in, for ever. One base64 screenshot in a tool result is enough to reach that, and it is
    /// a real stall rather than a lost line: nothing after it is ever read.
    #[test]
    fn a_line_longer_than_a_chunk_does_not_stall_the_cursor() {
        // A live pid: the writer reads as still going, which is the only case that cuts on a
        // newline at all.
        let session =
            FakeSession::new("giant-line").with_state(json!({ "pid": std::process::id() }));
        let giant = json!({"type": "user", "message": {"content": [
            {"type": "tool_result", "tool_use_id": "t1", "content": "z".repeat(MAX_PARSE_BYTES as usize)}
        ]}});
        session.write_log(&format!(
            "{giant}\n{}\n",
            json!({"type": "assistant", "message": {"content": [{"type": "text", "text": "after"}]}}),
        ));

        let runner = DetachedRunner::new(Backend::HarnessClaudeSdk);
        let first = runner
            .events(&session, Some(&json!({ "offset": 0 })))
            .expect("events");
        let moved = first
            .cursor
            .get("offset")
            .and_then(Value::as_u64)
            .unwrap_or(0);
        assert!(
            moved > 0,
            "the cursor must clear the oversized line, not sit on it"
        );

        let second = runner
            .events(&session, Some(&first.cursor))
            .expect("events");
        assert!(
            second
                .events
                .iter()
                .any(|e| matches!(e, RunEvent::Answer { text } if text == "after")),
            "and what follows it must still be read: {:?}",
            second.events,
        );
    }

    #[test]
    fn what_each_engine_can_ever_report() {
        for backend in [
            Backend::ProcessClaude,
            Backend::HarnessClaudeSdk,
            Backend::ProcessAntigravity,
            Backend::ProcessCodex,
        ] {
            let emits = DetachedRunner::new(backend).emits();
            assert!(emits.message && emits.tool_call && emits.thinking && emits.metrics);
        }
        let adi = DetachedRunner::new(Backend::HarnessAdi).emits();
        assert!(adi.message && adi.tool_call && adi.metrics);
        assert!(!adi.thinking);
    }

    #[test]
    fn codex_rewind_reverts_mid_thread_and_reopens_from_first_turn() {
        let runner = DetachedRunner::new(Backend::ProcessCodex);
        assert!(runner.rewinds());
        let mut run = spec(json!({}));
        run.env
            .push(("CODEX_API_KEY".into(), "stable-test-login".into()));
        let auth_context = codex_auth_context(&run).expect("explicit key context");

        // Mid-thread rewind: keeps the thread and queues revertBeforeTurnId = turn-2.
        let mid = FakeSession::new("codex-rewind-mid")
            .started()
            .with_state(json!({
                "codex_thread_id": "thread-1",
                "codex_credential": "runtime:process:codex",
                "codex_auth_context": auth_context,
                "codex_turns": [
                    { "at": 100, "turn_id": "turn-1" },
                    { "at": 200, "turn_id": "turn-2" },
                    { "at": 300, "turn_id": "turn-3" }
                ]
            }));
        runner
            .rewind(&mid, 200_000, Some(300_000))
            .expect("mid-thread rewind");
        let mid_state = State::read(&mid);
        assert_eq!(mid_state.codex_thread_id.as_deref(), Some("thread-1"));
        assert_eq!(mid_state.codex_revert_before.as_deref(), Some("turn-2"));
        assert!(!mid_state.reopen);
        let argv = argv_of(Backend::ProcessCodex, &run, &mid, "retry turn 2");
        let opts: Value = serde_json::from_str(&argv[4]).unwrap();
        assert_eq!(opts["thread"]["threadId"], "thread-1");
        assert_eq!(opts["revertBeforeTurnId"], "turn-2");

        // Rewinding to the first message clears the thread and reopens cleanly on the next turn.
        runner.rewind(&mid, 0, None).expect("first-message rewind");
        let fresh_state = State::read(&mid);
        assert_eq!(fresh_state.codex_thread_id, None);
        assert!(fresh_state.codex_turns.is_empty());
        assert!(fresh_state.reopen);
        let argv = argv_of(Backend::ProcessCodex, &run, &mid, "start over");
        let opts: Value = serde_json::from_str(&argv[4]).unwrap();
        assert!(opts["thread"].get("threadId").is_none());
        assert!(opts.get("revertBeforeTurnId").is_none());

        // A pre-tracking legacy thread without turn ids refuses mid-thread rewind honestly.
        let legacy = FakeSession::new("codex-rewind-legacy")
            .started()
            .with_state(json!({
                "codex_thread_id": "legacy-thread",
                "codex_credential": "runtime:process:codex",
                "codex_auth_context": auth_context,
            }));
        assert!(matches!(
            runner.rewind(&legacy, 100_000, None),
            Err(Error::Unsupported(msg)) if msg.contains("no recorded turn ids")
        ));
    }

    /// The process that started a turn may be gone before the turn ends (a CLI call, a restarted
    /// app), and then nobody files its id. The next `send` has to, from the log it is about to
    /// replace: without that anchor, editing the turn's message reverts to a turn after it.
    #[cfg(unix)]
    #[test]
    fn a_codex_turn_nobody_recorded_is_filed_before_its_log_is_replaced() {
        let runner = DetachedRunner::new(Backend::ProcessCodex);
        let (session, run) = codex_chat_of_three("codex-orphan-turn");

        runner.send(&run, &session, "message four").expect("send");
        let sent = State::read(&session);
        assert_eq!(
            sent.codex_turns.last(),
            Some(&CodexTurnAnchor {
                at: 300,
                turn_id: "turn-3".into()
            }),
            "filed under its own launch, not under the one that found it"
        );
        assert_eq!(turn_ids(&sent), ["turn-1", "turn-2", "turn-3"]);
        assert!(sent.codex_turn_at.is_some_and(|at| at > 300));

        runner
            .rewind(&session, 299_500, Some(400_000))
            .expect("edit message three");
        let cut = State::read(&session);
        assert_eq!(cut.codex_revert_before.as_deref(), Some("turn-3"));
    }

    /// The spawn archives the log first and can fail after that. What only the log said has to be in
    /// the slot by then, and still without saying that an engine is up.
    #[cfg(unix)]
    #[test]
    fn a_spawn_that_fails_keeps_what_only_the_codex_log_said() {
        let runner = DetachedRunner::new(Backend::ProcessCodex);
        for (tag, missing, kept) in [
            (
                "codex-failed-spawn",
                vec!["codex_thread_id"],
                vec!["turn-1", "turn-2", "turn-3"],
            ),
            // The slot of a build that kept no record of turns yet.
            (
                "codex-failed-spawn-undated",
                vec!["codex_thread_id", "codex_turns", "codex_turn_at"],
                vec![],
            ),
        ] {
            let (session, run) = codex_chat_of_three(tag);
            let mut slot = session.state().expect("state");
            for field in missing {
                slot.as_object_mut().expect("a slot").remove(field);
            }
            let session = session.with_state(slot);
            let mut broken = run.clone();
            broken.path = std::env::split_paths(&test_run_path())
                .next()
                .expect("the stand-in for Codex, without a python3 beside it")
                .display()
                .to_string();

            let refused = runner
                .send(&broken, &session, "message four")
                .expect_err("there is no python3 to start");
            assert!(refused.to_string().contains("couldn't spawn"), "{refused}");
            assert!(!session.engine_up.get(), "{tag}");
            assert_eq!(codex_thread_id(&session.log), None, "the log is a new one");

            runner.send(&run, &session, "message five").expect("send");
            let state = State::read(&session);
            assert_eq!(state.codex_thread_id.as_deref(), Some("thread-1"), "{tag}");
            assert_eq!(turn_ids(&state), kept, "{tag}");
        }
    }

    /// A rewind leaves the log as it is, so the log still names the turn that was cut. Filed again,
    /// it would pass for the turn that proves the cut was made. The slot is one that an older build
    /// has rewound: it takes a cut turn off the record at once, where a newer one still finds it.
    #[cfg(unix)]
    #[test]
    fn a_codex_turn_a_rewind_has_cut_is_not_filed_again() {
        let runner = DetachedRunner::new(Backend::ProcessCodex);
        let (session, run) = codex_chat_of_three("codex-cut-turn");
        let mut slot = session.state().expect("state");
        slot["codex_turn_at"].take();
        slot["codex_revert_before"] = json!("turn-3");
        slot["pid"] = json!(4321);
        slot["started"] = json!(111);
        let session = session.with_state(slot);

        // The reaper of the turn that was cut, late.
        forget_child(
            session.state_writer().expect("an owned slot").as_ref(),
            Spawned {
                pid: 4321,
                started: Some(111),
            },
            Some("thread-1".into()),
            Some("turn-3".into()),
            None,
        );
        let state = State::read(&session);
        assert_eq!(state.pid, None);
        assert_eq!(turn_ids(&state), ["turn-1", "turn-2"]);
        assert_eq!(state.codex_revert_before.as_deref(), Some("turn-3"));

        runner.send(&run, &session, "reworded").expect("send");
        assert_eq!(codex_options(&session)["revertBeforeTurnId"], "turn-3");
    }

    /// A turn can die before Codex has cut the thread: Codex refuses, or somebody stops the turn
    /// while the thread loads. The turn after it has to ask again, or it is answered with what was
    /// edited away still in the context. Asked twice, Codex may no longer have the turn, and only a
    /// launch that heard no answer makes that a reason to go on.
    #[cfg(unix)]
    #[test]
    fn a_codex_cut_is_asked_for_until_a_turn_starts() {
        const OPENED: &str = r#"{"type":"thread.started","thread_id":"thread-1"}"#;
        const REFUSED: &str = r#"{"type":"thread.revert_refused","turn_id":"turn-3"}"#;
        const STARTED: &str = r#"{"type":"turn.started","turn_id":"turn-4"}"#;
        let runner = DetachedRunner::new(Backend::ProcessCodex);
        let asked = |session: &FakeSession| {
            let options = codex_options(session);
            assert_eq!(options["thread"]["threadId"], "thread-1");
            json!([options["revertBeforeTurnId"], options["revertAsked"]])
        };

        let again = json!(["turn-3", false]);
        let maybe_made = json!(["turn-3", true]);
        for (tag, log, next, after_another_edit) in [
            ("silent", vec![], &again, &again),
            ("refused", vec![OPENED, REFUSED], &again, &again),
            ("unanswered", vec![OPENED], &maybe_made, &maybe_made),
            (
                "made",
                vec![OPENED, STARTED],
                &json!([null, null]),
                &json!(["turn-4", false]),
            ),
        ] {
            for (edit, expected) in [(false, next), (true, after_another_edit)] {
                let (session, run) = codex_chat_of_three(&format!("codex-cut-{tag}-{edit}"));
                runner
                    .rewind(&session, 299_500, None)
                    .expect("edit message three");
                let reworded_at = crate::store::now_ms();
                runner
                    .send(&run, &session, &format!("reworded\n{}", log.join("\n")))
                    .expect("send");
                assert_eq!(asked(&session), again, "{tag}");

                if edit {
                    runner
                        .rewind(&session, reworded_at, None)
                        .expect("edit it again");
                }
                runner.send(&run, &session, "and on").expect("send");
                assert_eq!(asked(&session), *expected, "{tag}, edited again: {edit}");
                let last = if log.contains(&STARTED) {
                    "turn-4"
                } else {
                    "turn-3"
                };
                assert_eq!(
                    turn_ids(&State::read(&session)),
                    ["turn-1", "turn-2", last],
                    "{tag}: a turn is on record until its thread is known to be without it"
                );
            }
        }
    }

    /// The turn that is to open a thread can die before there is one. Nothing is lost by opening it
    /// with the next turn, while refusing for want of a thread id would refuse every turn from then
    /// on.
    #[cfg(unix)]
    #[test]
    fn a_codex_thread_that_never_opened_is_opened_by_the_next_turn() {
        let runner = DetachedRunner::new(Backend::ProcessCodex);
        let (rewound, run) = codex_chat_of_three("codex-never-reopened");
        for edited_at in [299_500, 0] {
            runner
                .rewind(&rewound, edited_at, None)
                .expect("edit message three, and then the first");
        }
        let new = FakeSession::new("codex-never-opened");

        for session in [&rewound, &new] {
            let thread = || codex_options(session)["thread"]["threadId"].clone();
            runner.send(&run, session, "first").expect("send");
            assert_eq!(thread(), Value::Null);
            let opened = r#"{"type":"thread.started","thread_id":"thread-2"}"#;
            runner
                .send(&run, session, &format!("again\n{opened}"))
                .expect("there is no thread to miss");
            assert_eq!(thread(), Value::Null);
            runner.send(&run, session, "and on").expect("send");
            assert_eq!(thread(), "thread-2");
            assert_eq!(
                codex_options(session)["revertBeforeTurnId"],
                Value::Null,
                "what was to be cut from the old thread is not in this one"
            );
        }
    }

    /// Which turn answered a message is known from the times on record, and that record can have
    /// gaps: older chats have turns from before it was kept, or that were lost with their launcher.
    /// An edit there must neither drop what is above it nor leave Codex with what it cut.
    #[test]
    fn a_codex_record_says_where_to_cut_or_that_it_cannot_tell() {
        // Message n was asked at n00 s, and its turn, when on record, was launched a second later.
        let turns = |recorded: &[u64]| -> Value {
            recorded
                .iter()
                .map(|n| json!({ "at": n * 100 + 1, "turn_id": format!("turn-{n}") }))
                .collect()
        };
        let late = json!({ "codex_turns": turns(&[4]) });
        let cut_at_4 = |recorded: &[u64]| {
            json!({
                "codex_turns": turns(recorded),
                "codex_revert_before": "turn-4",
                "codex_revert_asked": true,
            })
        };
        let late_cut = cut_at_4(&[4]);
        let two_cut = cut_at_4(&[2, 4]);
        let gap = json!({ "codex_turns": turns(&[1, 3]) });
        let one = json!({ "codex_turns": turns(&[1]) });
        let one_and_a_log = json!({ "codex_turns": turns(&[1]), "codex_turn_at": 301 });
        let whole_gap = json!({ "codex_turns": turns(&[1, 3]), "codex_turns_whole": true });
        let whole_late = json!({ "codex_turns": turns(&[2, 3]), "codex_turns_whole": true });
        let whole_empty = json!({ "codex_turns_whole": true });
        let unopened = json!({ "codex_turns_whole": true, "codex_thread_id": "" });
        let let_go = json!({ "reopen": true, "codex_thread_id": "" });

        let runner = DetachedRunner::new(Backend::ProcessCodex);
        for (slot, edited, next, expected) in [
            // The record begins with turn 4, and the thread before it.
            (&late, 4, None, "cut before turn-4"),
            (&late, 3, Some(4), "refused"),
            (&late, 0, Some(2), "a new thread"),
            // Turn 4 is cut already, or will be: 3 is the last message, or 5 and 6 did not start.
            (&late_cut, 3, None, "refused"),
            (&late_cut, 5, None, "cut before turn-4"),
            (&late_cut, 5, Some(6), "cut before turn-4"),
            (&two_cut, 2, Some(3), "cut before turn-2"),
            // The turn of message 2 was lost, or never was. Of the last message the log can tell,
            // as long as no edit has taken away the message that this log is about.
            (&gap, 2, Some(3), "refused"),
            (&one_and_a_log, 2, Some(3), "refused"),
            (&one_and_a_log, 3, None, "nothing to cut"),
            (&one, 2, None, "refused"),
            // On a record that begins with its thread, only what Codex never got has no turn.
            (&whole_gap, 2, Some(3), "cut before turn-3"),
            (&whole_gap, 4, Some(5), "nothing to cut"),
            (&whole_late, 2, Some(3), "a new thread"),
            // A Codex that does not name its turns leaves this, however many it was given.
            (&whole_empty, 2, None, "refused"),
            // Without a thread there is nothing to cut: every turn died before one was opened.
            (&unopened, 2, None, "a new thread"),
            (&let_go, 2, None, "a new thread"),
        ] {
            let mut slot = slot.clone();
            if slot.get("codex_thread_id").is_none() {
                slot["codex_thread_id"] = json!("thread-1");
            }
            let session = FakeSession::new("codex-record")
                .started()
                .with_state(slot.clone());
            session.write_log("=== turn started: unix 301 ===\n");

            let next = next.map(|next: u64| next * 100_000);
            let outcome = match runner.rewind(&session, edited * 100_000, next) {
                Ok(()) => {
                    let state = State::read(&session);
                    assert_eq!(state.codex_turn_at, None, "the log is spent: {slot}");
                    assert_eq!(state.codex_thread_id.is_none(), state.reopen, "{slot}");
                    let same_cut = state.codex_revert_before.is_some()
                        && slot["codex_revert_before"].as_str()
                            == state.codex_revert_before.as_deref();
                    assert_eq!(
                        state.codex_revert_asked, same_cut,
                        "only a cut that stands was asked for: {slot}"
                    );
                    match state.codex_revert_before {
                        _ if state.reopen => "a new thread".to_string(),
                        Some(turn) => format!("cut before {turn}"),
                        None => "nothing to cut".to_string(),
                    }
                }
                Err(refused) => {
                    assert!(
                        refused.to_string().contains("no recorded turn ids"),
                        "{refused}"
                    );
                    assert_eq!(session.state().as_ref(), Some(&slot), "left as it was");
                    "refused".to_string()
                }
            };
            assert_eq!(outcome, expected, "message {edited} of {slot}");
        }
    }

    /// Three turns into a Codex thread, the last of them unrecorded: launched at 300 and named only
    /// by the log.
    ///
    /// The run's `python3`, which every Codex turn is started through, prints its arguments and
    /// exits, so a [`send`](Runner::send) is real up to the engine. The log then holds the
    /// [options](codex_options) of the turn, and lines of JSON in the message pass for what Codex
    /// had to say.
    #[cfg(unix)]
    fn codex_chat_of_three(tag: &str) -> (FakeSession, RunSpec) {
        let session = FakeSession::new(tag).started();
        session.write_log(
            "=== turn started: unix 300 ===\n\
             {\"type\":\"thread.started\",\"thread_id\":\"thread-1\"}\n\
             {\"type\":\"turn.started\",\"turn_id\":\"turn-3\"}\n",
        );
        let bin = session.log.with_file_name("bin");
        std::fs::create_dir_all(&bin).expect("stand-in directory");
        std::os::unix::fs::symlink("/bin/echo", bin.join("python3")).expect("stand-in");

        let mut run = spec(json!({}));
        run.path = format!("{}:{}", bin.display(), run.path);
        run.env
            .push(("CODEX_API_KEY".into(), "stable-test-login".into()));
        let auth_context = codex_auth_context(&run).expect("explicit key context");
        let session = session.with_state(json!({
            "codex_thread_id": "thread-1",
            "codex_credential": "runtime:process:codex",
            "codex_auth_context": auth_context,
            "codex_turns": [
                { "at": 100, "turn_id": "turn-1" },
                { "at": 200, "turn_id": "turn-2" }
            ],
            "codex_turn_at": 300
        }));
        (session, run)
    }

    /// What the last turn of a [`codex_chat_of_three`] was started with, once it has ended.
    #[cfg(unix)]
    fn codex_options(session: &FakeSession) -> Value {
        for _ in 0..400 {
            let log = std::fs::read_to_string(&session.log).expect("log");
            if log.contains("=== turn ended") {
                let at = log.find(r#"{"command":"#).expect("the options of the turn");
                return serde_json::Deserializer::from_str(&log[at..])
                    .into_iter()
                    .next()
                    .expect("one value")
                    .expect("options");
            }
            std::thread::sleep(POLL);
        }
        panic!("the turn never ended");
    }

    #[cfg(unix)]
    fn turn_ids(state: &State) -> Vec<&str> {
        state
            .codex_turns
            .iter()
            .map(|turn| turn.turn_id.as_str())
            .collect()
    }

    #[test]
    fn claude_passes_inline_images_over_stream_json_stdin() {
        let dir = std::env::temp_dir().join(format!(
            "adi-claude-runner-img-{}-{}",
            std::process::id(),
            crate::store::now_ms()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let png = dir.join("shot.png");
        std::fs::write(&png, b"\x89PNG").unwrap();

        let mut run = spec(json!({}));
        run.image_paths = vec![png];
        let session = FakeSession::new("claude-inline-images");

        for backend in [Backend::HarnessClaudeSdk, Backend::ProcessClaude] {
            let runner = DetachedRunner::new(backend.clone());
            assert_eq!(runner.image_delivery(), ImageDelivery::Inline);
            let (argv, stdin) = runner
                .command(
                    &run,
                    &session,
                    &State::default(),
                    "describe this",
                    "sid-1",
                    None,
                )
                .expect("command");
            assert!(
                argv.windows(2)
                    .any(|w| w == ["--input-format", "stream-json"]),
                "{backend}: {argv:?}"
            );
            assert!(
                argv.windows(3)
                    .any(|w| w == ["--output-format", "stream-json", "--verbose"]),
                "{backend}: {argv:?}"
            );
            assert!(!argv.iter().any(|a| a == "--"), "{backend}: {argv:?}");
            let stdin = stdin.expect("inline image payload on stdin");
            let parsed: Value = serde_json::from_slice(&stdin).expect("valid JSON");
            assert_eq!(parsed["type"], "user");
            assert_eq!(parsed["message"]["content"][0]["type"], "image");
            assert_eq!(
                parsed["message"]["content"][0]["source"]["media_type"],
                "image/png"
            );
            assert_eq!(
                parsed["message"]["content"][0]["source"]["data"],
                "iVBORw=="
            );
            assert_eq!(parsed["message"]["content"][1]["type"], "text");
            assert_eq!(parsed["message"]["content"][1]["text"], "describe this");
        }

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn codex_passes_inline_image_paths_and_adi_mcp_server() {
        let mut run = spec(json!({}));
        run.image_paths = vec![std::path::PathBuf::from("/tmp/shot.png")];
        let argv = argv_of(
            Backend::ProcessCodex,
            &run,
            &FakeSession::new("codex-inline-images"),
            "inspect this",
        );
        let opts: Value = serde_json::from_str(&argv[4]).unwrap();
        assert_eq!(opts["images"], json!(["/tmp/shot.png"]));
        let cmd: Vec<&str> = opts["command"]
            .as_array()
            .unwrap()
            .iter()
            .map(|v| v.as_str().unwrap())
            .collect();
        assert!(
            cmd.iter()
                .any(|arg| arg.starts_with("mcp_servers.adi.args=")),
            "process:codex registers adi mcp-serve: {cmd:?}"
        );
    }

    #[test]
    fn a_send_that_cannot_build_a_command_starts_nothing() {
        let runner = DetachedRunner::new(Backend::HarnessAdi);
        let session = FakeSession::new("no-provider");
        assert!(matches!(
            runner.send(&spec(json!({ "model": "qwen3.6" })), &session, "go"),
            Err(Error::NotRunnable(_))
        ));
        assert!(session.state().is_none(), "nothing was recorded");
        assert!(!session.log_path().exists(), "no log was opened");
        assert!(!runner.is_alive(&session));
    }

    #[test]
    fn stopping_something_that_was_never_started_is_not_a_stop() {
        let runner = DetachedRunner::new(Backend::ProcessClaude);
        let session = FakeSession::new("nothing");
        assert_eq!(
            runner.stop(&session, Duration::ZERO).expect("stop"),
            Stopped::default()
        );
        assert!(!runner.is_alive(&session));
    }

    /// The bug this runner exists to fix. A CLI that traps TERM used to survive being stopped
    /// outright; here the grace runs out and the kill lands.
    #[cfg(unix)]
    #[test]
    fn a_child_that_ignores_term_is_killed_once_the_grace_is_spent() {
        let runner = DetachedRunner::new(Backend::ProcessClaude);

        let deaf = FakeSession::new("deaf");
        spawn_probe(&deaf, "trap '' TERM; sleep 30");
        let stopped = runner
            .stop(&deaf, Duration::from_millis(200))
            .expect("stop");
        assert_eq!(
            stopped,
            Stopped {
                was_running: true,
                forced: true
            },
            "a deaf child has to be killed",
        );
        assert!(!runner.is_alive(&deaf));

        let polite = FakeSession::new("polite");
        spawn_probe(&polite, "sleep 30");
        let stopped = runner.stop(&polite, Duration::from_secs(5)).expect("stop");
        assert_eq!(
            stopped,
            Stopped {
                was_running: true,
                forced: false
            }
        );
        assert!(!runner.is_alive(&polite));

        let now = FakeSession::new("now");
        spawn_probe(&now, "trap '' TERM; sleep 30");
        let stopped = runner.stop(&now, Duration::ZERO).expect("stop");
        assert_eq!(
            stopped,
            Stopped {
                was_running: true,
                forced: true
            }
        );
        assert!(!runner.is_alive(&now));

        assert_eq!(
            runner.stop(&now, Duration::ZERO).expect("stop"),
            Stopped::default()
        );
    }

    /// The bug this whole pairing exists for. A pid is a slot the kernel reissues, so a run that
    /// finished last week can be holding a number that now belongs to a browser tab — and the tab
    /// is genuinely alive, so asking only `kill(pid, 0)` reports the run as still going. Two runs
    /// sat "running" for three days on exactly that.
    ///
    /// Same live pid throughout; only the recorded start time differs. That is the whole test: the
    /// number cannot tell these apart and the pair can.
    #[test]
    fn a_pid_that_was_handed_to_somebody_else_is_not_this_run() {
        let pid = std::process::id();
        let started = adi_osext::process_start_millis(pid).expect("this platform can say");
        let runner = DetachedRunner::new(Backend::HarnessAdi);

        let ours =
            FakeSession::new("reuse-ours").with_state(json!({ "pid": pid, "started": started }));
        assert!(runner.is_alive(&ours), "our own child, correctly named");

        // The same pid, recorded when a different process held it. Alive, and not ours.
        let theirs = FakeSession::new("reuse-theirs")
            .with_state(json!({ "pid": pid, "started": started - 86_400_000 }));
        assert!(
            !runner.is_alive(&theirs),
            "a live pid recorded against another process is not this run"
        );
    }

    /// A run recorded before start times were kept has only a pid, and it is the same pid the
    /// kernel may since have reissued. What is still checkable is the log: a child holds it open
    /// for as long as it lives, and the log is created immediately *before* the child that writes
    /// into it — so a process that started well after the log fell silent was never that child.
    #[test]
    fn a_record_from_before_start_times_is_judged_by_its_log() {
        let pid = std::process::id();
        let runner = DetachedRunner::new(Backend::HarnessAdi);

        // A log this process could plausibly be writing: it was touched after we started.
        let live = FakeSession::new("legacy-live").with_state(json!({ "pid": pid }));
        live.write_log("still going");
        assert!(
            runner.is_alive(&live),
            "a pid whose log is still being written"
        );

        // The same pid against a log that went quiet days before this process existed — which is
        // what both of the stuck runs looked like.
        let stale = FakeSession::new("legacy-stale").with_state(json!({ "pid": pid }));
        stale.write_log("what it said, days ago");
        let long_ago = std::time::SystemTime::now() - Duration::from_secs(3 * 86_400);
        std::fs::File::options()
            .write(true)
            .open(stale.log_path())
            .expect("open the log")
            .set_times(std::fs::FileTimes::new().set_modified(long_ago))
            .expect("age the log");
        assert!(
            !runner.is_alive(&stale),
            "a process that started after the log went quiet never wrote it"
        );

        let bare = FakeSession::new("legacy-bare").with_state(json!({ "pid": pid }));
        assert!(!runner.is_alive(&bare));
    }

    /// Stopping is where a recycled pid stops being a display bug and becomes a loaded gun: the
    /// signal goes to a whole process *group*. A run that cannot be confirmed is not signalled at
    /// all — here the innocent bystander is a real child of this test, and it has to survive.
    #[cfg(unix)]
    #[test]
    fn a_run_that_cannot_be_confirmed_is_never_signalled() {
        let bystander = FakeSession::new("no-signal");
        spawn_probe(&bystander, "sleep 30");
        let pid = State::read(&bystander)
            .pid
            .expect("the probe recorded a pid");

        // Rewrite the slot as a record from another incarnation of that pid — alive, wrong process.
        let started = State::read(&bystander).started.expect("a start time");
        bystander
            .set_state(json!({ "pid": pid, "started": started - 86_400_000 }))
            .expect("recycle the record");

        let runner = DetachedRunner::new(Backend::HarnessAdi);
        assert!(!runner.is_alive(&bystander));
        assert_eq!(
            runner.stop(&bystander, Duration::ZERO).expect("stop"),
            Stopped::default(),
            "an unconfirmable run reports nothing was running",
        );
        assert!(
            detached::pid_alive(pid),
            "and above all does not kill the process that now holds the number",
        );

        let _ = detached::signal_group(pid, "KILL");
    }

    /// The ending, written down at the moment it happens rather than inferred later. The engine
    /// session id survives it: the process died, the conversation did not, and the next turn
    /// resumes the same thread with it.
    #[test]
    fn an_ending_clears_the_child_and_keeps_the_thread() {
        let session = FakeSession::new("forget").with_state(json!({
            "pid": 4321,
            "started": 111,
            "session_id": "engine-thread",
            "codex_turn_at": 300,
        }));
        let writer = session.state_writer().expect("an owned slot");

        forget_child(
            writer.as_ref(),
            Spawned {
                pid: 4321,
                started: Some(111),
            },
            Some("codex-thread".to_string()),
            Some("codex-turn-1".to_string()),
            Some("agy-conv".to_string()),
        );

        let state = State::read(&session);
        assert_eq!(state.pid, None, "the child is struck from the record");
        assert_eq!(state.started, None);
        assert_eq!(
            state.session_id.as_deref(),
            Some("engine-thread"),
            "the conversation outlives the process that was answering it",
        );
        assert_eq!(
            state.codex_thread_id.as_deref(),
            Some("codex-thread"),
            "Codex's generated id is captured before the child is forgotten",
        );
        assert_eq!(
            state.codex_turns,
            [CodexTurnAnchor {
                at: 300,
                turn_id: "codex-turn-1".into()
            }],
            "and so is its turn, under the time of its launch",
        );
        assert_eq!(
            state.antigravity_conversation_id.as_deref(),
            Some("agy-conv"),
            "Antigravity's generated conversation id is captured before the child is forgotten",
        );
    }

    /// A harness conversation spawns a fresh child per turn into the same slot, so a reaper thread
    /// can wake up to find turn N+1 already recorded. Clearing it then would leave a live child
    /// that nothing lists and nothing can stop — the same class of orphan this all set out to fix,
    /// only inverted.
    #[test]
    fn an_ending_that_arrives_after_the_next_turn_started_is_ignored() {
        let session = FakeSession::new("forget-late").with_state(json!({
            "pid": 999,
            "started": 222,
            "session_id": "engine-thread",
        }));
        let writer = session.state_writer().expect("an owned slot");

        // Turn N's reaper, arriving after turn N+1 wrote its own child into the slot.
        forget_child(
            writer.as_ref(),
            Spawned {
                pid: 4321,
                started: Some(111),
            },
            Some("stale-thread".to_string()),
            None,
            Some("stale-agy-conv".to_string()),
        );

        let state = State::read(&session);
        assert_eq!(state.pid, Some(999), "the turn in flight is left alone");
        assert_eq!(state.started, Some(222));
        assert_eq!(
            state.codex_thread_id, None,
            "an old reaper cannot replace the live turn's thread"
        );
        assert_eq!(
            state.antigravity_conversation_id, None,
            "an old reaper cannot replace the live turn's Antigravity conversation"
        );

        // A pid that matches but an incarnation that does not is still somebody else's ending.
        forget_child(
            writer.as_ref(),
            Spawned {
                pid: 999,
                started: Some(111),
            },
            None,
            None,
            None,
        );
        assert_eq!(State::read(&session).pid, Some(999));
    }

    /// The newer turn can also start *after* the old reaper read its state but before that reaper
    /// writes. This is the race a read/check/write guard cannot close: the store must compare and
    /// replace atomically.
    #[test]
    fn an_ending_cannot_clear_a_turn_started_between_its_read_and_write() {
        struct ReplacedAfterRead {
            state: Arc<Mutex<Option<Value>>>,
            replacement: Value,
        }

        impl StateWriter for ReplacedAfterRead {
            fn state(&self) -> Option<Value> {
                let mut state = self.state.lock().unwrap();
                let observed = state.clone();
                *state = Some(self.replacement.clone());
                observed
            }

            fn set_state(&self, value: Value) -> Result<()> {
                *self.state.lock().unwrap() = Some(value);
                Ok(())
            }

            fn compare_and_set_state(&self, expected: &Value, value: Value) -> Result<bool> {
                let mut state = self.state.lock().unwrap();
                if state.as_ref() != Some(expected) {
                    return Ok(false);
                }
                *state = Some(value);
                Ok(true)
            }
        }

        let old = json!({
            "pid": 4321,
            "started": 111,
            "session_id": "engine-thread",
        });
        let newer = json!({
            "pid": 999,
            "started": 222,
            "session_id": "engine-thread",
        });
        let shared = Arc::new(Mutex::new(Some(old)));
        let writer = ReplacedAfterRead {
            state: Arc::clone(&shared),
            replacement: newer.clone(),
        };

        forget_child(
            &writer,
            Spawned {
                pid: 4321,
                started: Some(111),
            },
            Some("stale-thread".to_string()),
            None,
            None,
        );

        assert_eq!(
            *shared.lock().unwrap(),
            Some(newer),
            "the old reaper's compare-and-set loses to the newer turn"
        );
    }

    /// Put a real child of `script` behind `session`, as `send` would — the engines' own argv would
    /// need the vendor CLIs installed, and what is under test is the signalling, not the command.
    #[cfg(unix)]
    fn spawn_probe(session: &FakeSession, script: &str) {
        let log = session.log_path();
        let dir = log.parent().expect("a log dir");
        let child = detached::spawn_child(
            dir,
            "conv-1",
            log,
            dir,
            "/usr/bin:/bin",
            &["/bin/sh".to_string(), "-c".to_string(), script.to_string()],
            &[],
            &[],
            |_| {},
        )
        .expect("spawn");
        session
            .set_state(json!({ "pid": child.pid, "started": child.started }))
            .expect("record the child");
        // `trap` is only installed once the shell has started; signalling before that would test
        // nothing.
        for _ in 0..100 {
            if detached::pid_alive(child.pid) {
                break;
            }
            std::thread::sleep(POLL);
        }
        std::thread::sleep(Duration::from_millis(50));
    }

    #[test]
    fn process_antigravity_first_turn_resumes_and_resets_on_credential_change() {
        let session = FakeSession::new("agy-resume");
        let mut run = spec(json!({ "model": "gemini-4-neon-high", "mode": "auto" }));
        run.system_prompt = Some("be concise".into());

        // Turn 1: fresh ACP session, no conversation_id, composed system prompt included.
        let first = argv_of(Backend::ProcessAntigravity, &run, &session, "hello");
        assert_eq!(first[0], "python3");
        let opts1: Value = serde_json::from_str(&first[4]).expect("options json");
        assert_eq!(opts1["command"], json!(["agy", "acp"]));
        assert_eq!(opts1["model"], "gemini-4-neon-high");
        assert_eq!(opts1["mode"], "auto");
        assert!(opts1.get("conversation_id").is_none());
        assert_eq!(opts1["system_prompt"], "be concise");
        assert_eq!(first.last().map(String::as_str), Some("hello"));

        // Turn 2 on the same credential: resumes via session/load with the captured conversation id.
        let resumed_session = FakeSession::new("agy-resume-2")
            .started()
            .with_state(json!({
                "antigravity_conversation_id": "conv-abc-123",
                "antigravity_credential": "runtime:process:antigravity",
            }));
        let second = argv_of(
            Backend::ProcessAntigravity,
            &run,
            &resumed_session,
            "follow up",
        );
        let opts2: Value = serde_json::from_str(&second[4]).expect("options json");
        assert_eq!(opts2["conversation_id"], "conv-abc-123");
        assert_eq!(second.last().map(String::as_str), Some("follow up"));

        // Turn 3 after switching to a different credential: starts a fresh conversation rather
        // than handing another login's conversation id to `session/load`.
        run.credential = Some("secret:GEMINI_API_KEY".into());
        let switched = argv_of(
            Backend::ProcessAntigravity,
            &run,
            &resumed_session,
            "after failover",
        );
        let opts3: Value = serde_json::from_str(&switched[4]).expect("options json");
        assert!(
            opts3.get("conversation_id").is_none(),
            "credential switch must not resume the previous account's conversation: {opts3:?}"
        );
        assert_eq!(opts3["system_prompt"], "be concise");
    }

    #[cfg(unix)]
    #[test]
    fn process_antigravity_supports_code_only_and_mcp_servers() {
        let runner = DetachedRunner::new(Backend::ProcessAntigravity);
        let session = FakeSession::new("agy-code-only");
        let mut run = spec(json!({ "model": "gemini-3.8-flash-low" }));
        run.system_prompt = Some("Solve tasks with code.".into());
        run.code = crate::CodeTools::ONLY_TYPESCRIPT;
        run.mcp_servers = vec![crate::mcp_servers::ResolvedMcpServer {
            id: "n8n".into(),
            transport: crate::mcp_servers::ResolvedTransport::Stdio {
                command: "npx".into(),
                args: Vec::new(),
                env: std::collections::BTreeMap::new(),
            },
        }];

        runner
            .check(&run)
            .expect("code_only + mcp_servers accepted on process:antigravity");
        let argv = argv_of(Backend::ProcessAntigravity, &run, &session, "run it");
        let opts: Value = serde_json::from_str(&argv[4]).expect("options json");
        assert_eq!(opts["code_only"], "TsCode");
        let prompt = opts["system_prompt"]
            .as_str()
            .expect("composed system prompt");
        assert!(prompt.contains("Solve tasks with code."));
        assert!(prompt.contains("# What your code can call"), "{prompt}");
        assert!(prompt.contains("`mcp.n8n`"), "{prompt}");
        let mcps = opts["mcp_servers"].as_array().expect("mcp_servers");
        assert_eq!(
            mcps.len(),
            1,
            "code-only agent routes MCP servers through adi mcp-serve"
        );
        assert_eq!(mcps[0]["name"], "adi");
    }

    #[test]
    fn process_antigravity_events_parse_stream_json_log() {
        let session = FakeSession::new("agy-events").started();
        session.write_log(concat!(
            r#"{"event":"init","conversation_id":"conv-1","init":{"model":"gemini-4-neon-high"}}"#,
            "
",
            r#"{"event":"step_update","step_update":{"conversation_id":"conv-1","step_index":1,"state":"DONE","step_type":"tool","tool_name":"Bash","tool_info":{"name":"Bash","parameters":{"command":"pwd"},"output":"/tmp"}}}"#,
            "
",
            r#"{"event":"step_update","step_update":{"conversation_id":"conv-1","step_index":2,"state":"DONE","step_type":"agent_response","text_delta":"All set."}}"#,
            "
",
            r#"{"event":"result","result":{"conversation_id":"conv-1","status":"SUCCESS","response":"All set.","usage":{"input_tokens":10,"output_tokens":5}}}"#,
            "
",
        ));

        let runner = DetachedRunner::new(Backend::ProcessAntigravity);
        let batch = runner.events(&session, None).expect("events");
        assert!(batch.events.iter().any(|e| matches!(e, RunEvent::Step(crate::progress::Step::Tool { name, .. }) if name == "Bash")));
        assert!(
            batch
                .events
                .iter()
                .any(|e| matches!(e, RunEvent::Answer { text } if text == "All set."))
        );
        assert!(batch.events.iter().any(|e| matches!(
            e,
            RunEvent::Finished {
                ok: true,
                error: None
            }
        )));
    }

    #[test]
    fn turn_started_header_becomes_a_structured_event_step_across_backends() {
        let session =
            FakeSession::new("turn-started-event").with_state(json!({ "pid": std::process::id() }));
        session.write_log("=== turn started: unix 1793636622 ===\n");

        let expected = Step::Event {
            name: "Turn started".into(),
            event_type: "turn.started".into(),
            metadata: json!({ "unix": 1_793_636_622_u64 }),
        };

        for backend in [
            Backend::ProcessClaude,
            Backend::HarnessClaudeSdk,
            Backend::ProcessCodex,
            Backend::ProcessAntigravity,
            Backend::HarnessAdi,
        ] {
            let runner = DetachedRunner::new(backend);
            let batch = runner.events(&session, None).expect("events");
            assert_eq!(
                batch.events,
                vec![RunEvent::Step(expected.clone())],
                "startup log emits only the structured turn.started event, never raw text"
            );
        }

        // Once the engine emits its own events, `turn.started` stays first in the whole-turn read
        // and is not duplicated on an incremental read from the cursor.
        let runner = DetachedRunner::new(Backend::HarnessAdi);
        let first = runner.events(&session, None).expect("startup batch");
        session.write_log(&format!(
            "=== turn started: unix 1793636622 ===\n{}\n{}\n",
            json!({"kind": "tool", "id": "c1", "name": "Read", "input": "{}", "status": "ok", "output": "ok"}),
            json!({"kind": "answer", "text": "done"}),
        ));

        let whole = runner.events(&session, None).expect("whole batch");
        assert_eq!(whole.events[0], RunEvent::Step(expected));
        assert!(matches!(
            &whole.events[1],
            RunEvent::Step(Step::Tool { name, .. }) if name == "Read"
        ));
        assert_eq!(
            whole.events[2],
            RunEvent::Answer {
                text: "done".into()
            }
        );

        let next = runner
            .events(&session, Some(&first.cursor))
            .expect("incremental batch");
        assert!(
            !next.events.iter().any(|e| matches!(
                e,
                RunEvent::Step(Step::Event { event_type, .. }) if event_type == "turn.started"
            )),
            "incremental read after byte 0 must not duplicate turn.started: {:?}",
            next.events
        );
    }
}
