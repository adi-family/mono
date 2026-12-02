//! Everything a run needs, already resolved and already on disk.
//!
//! The agent layer does the *work* — resolving the working directory, syncing the agent's `.bin` of
//! enabled tools, assembling `PATH` and the environment — and hands the result down. A runner
//! resolves nothing, creates no directories, and syncs no tools: by the time it is called, the cwd
//! exists, the shims are written, and `PATH` already names them.

use std::path::PathBuf;

use adi_tools::ToolHelp;

#[derive(Debug, Clone, PartialEq)]
pub struct RunSpec {
    /// Stable identity of the credential this turn runs on, never its secret value.
    ///
    /// Set from the conversation's pinned LLM-backend row. Runners whose vendor keeps threads
    /// beside a login use it to ensure a thread created on one login is never resumed on another.
    /// `None` is the pre-chain / ambient-login case, whose identity is the runtime itself.
    pub credential: Option<String>,
    /// Where the run starts. Resolved **once, at session creation**, and re-used verbatim for every
    /// later turn — an engine's session store is keyed by the directory it ran in, so re-resolving
    /// mid-conversation makes the session unresumable and puts the files earlier turns wrote out of
    /// reach.
    pub cwd: PathBuf,
    /// The assembled `PATH`: the agent's own `.bin` first, then the dirs its manifest declared, then
    /// the standard ones a launchd-minimal environment misses (see [`crate::launch::run_path`]).
    pub path: String,
    /// The run's environment: attached secrets, its scope's database pointer, the workspace vars,
    /// and the agent's own declared entries — already merged, in precedence order.
    pub env: Vec<(String, String)>,
    /// Names to remove from the ambient environment before [`env`](Self::env) is applied — the
    /// attached-secret names of whichever agent's run this process is itself already running
    /// inside, when it is (ADI-MONO-175). A spawned child otherwise inherits the whole process
    /// environment it was launched from, which defeats the per-agent secrets allowlist the moment
    /// one run launches another. Every `ADI_*` run-identity variable is stripped the same way
    /// unconditionally, wherever a child is actually spawned, and needs no entry here.
    pub inherited_strip: Vec<String>,
    /// The engine's own configuration, exactly as stored. Uninterpreted here: each runner
    /// deserializes its own typed argument struct out of this in [`check`](super::Runner::check),
    /// which is why no layer above needs a table of every backend's argument type.
    pub arguments: serde_json::Value,
    /// The enabled tools, as **data**.
    ///
    /// Not folded into a prompt here. Where tool help belongs — an appended system prompt, a system
    /// message, or nowhere at all for an engine whose "system prompt" is really an opening user
    /// turn — is a fact about the engine, so the runner composes it.
    pub tools: Vec<ToolHelp>,
    /// The tool section this conversation was opened with, already rendered — use this instead of
    /// re-rendering [`tools`](Self::tools) when it is set.
    ///
    /// Deriving the section fresh is right at *launch* and wrong on every turn after it. Each tool
    /// is asked to describe itself under a shared time budget, and one that isn't cached when the
    /// budget runs out is listed by name alone and fully described on the next turn — so the same
    /// conversation's system prompt changed between turns for no reason the model could see, and
    /// every cached token after it was thrown away and paid for again. Touching a tool's script
    /// did the same thing. Freezing what the conversation opened with keeps the stated bargain
    /// exactly: edit a tool and the *next run* sees it, not the turn you are in the middle of.
    pub tool_help: Option<String>,
    /// The agent's own system prompt. Unmodified, with one exception: a conversation opened by a
    /// fleet node carrying its own standing instructions (`fleet.toml`'s `agent_instructions`) has
    /// them spliced in behind it, once, before its first turn, and frozen from then on. Nothing
    /// else above the runner writes into it.
    pub system_prompt: Option<String>,
    /// Where the run starts, stated in prose for the prompt — `None` when there is nothing to say.
    ///
    /// Rendered above (the wording is generic, and it needs the store's config to name the project),
    /// but folded in by the runner, on the same rule as [`tools`](Self::tools): an engine whose
    /// "system prompt" is really an opening *user* turn must not be handed it.
    ///
    /// It has to reach the prompt somehow. A run that is only *told* its directory through the
    /// environment gets it right until the first command that forgets to look, and then quietly
    /// writes somewhere else — which is the failure `workspace` exists to end.
    pub workspace_note: Option<String>,
    /// What the run knows, stated in prose for the prompt — `None` when the agent has no memory
    /// and no readable base.
    ///
    /// Travels beside [`workspace_note`](Self::workspace_note), and folded in by the runner for
    /// the same reason: an engine whose "system prompt" is really an opening *user* turn must not
    /// be handed it. And for the same reason it exists at all — `$ADI_MEMORY` is there for a
    /// script the agent writes, but an agent that is never *told* it has a memory does not use
    /// one.
    pub knowledge_note: Option<String>,
    /// What this run may launch, stated in prose for the prompt — `None` when its `can_spawn` is
    /// empty, which is most agents.
    ///
    /// Travels beside [`knowledge_note`](Self::knowledge_note), for the same reason: a run that is
    /// never *told* it may launch other agents will not think to, even with `adi-agents` sitting
    /// right there on its `PATH`.
    pub spawn_note: Option<String>,
    /// What the tags the platform stamps onto messages mean, stated in prose for the prompt — see
    /// [`crate::marker`].
    ///
    /// Travels beside [`knowledge_note`](Self::knowledge_note), and folded in by the runner for the
    /// same reason. It exists for the same reason too: a marker a model has never been told about
    /// is one it has to infer from an English word, and the one it infers wrongest is the one that
    /// says a message came from somebody other than the person it has been talking to.
    pub marker_note: Option<String>,
    /// This agent's declared MCP servers ([`crate::AgentManifest::mcp`]), already resolved against
    /// its own attached secrets — never a reference, a value, because by the time it is in a
    /// `RunSpec` it is as trusted as anything else in [`env`](Self::env). A backend that speaks
    /// MCP reads this to build its own `--mcp-config`; one that does not refuses to launch at all
    /// rather than launch with the servers silently missing (`Runner::check`).
    pub mcp_servers: Vec<crate::mcp_servers::ResolvedMcpServer>,
    /// Which code tools the agent has, and whether one of them is all it has
    /// ([`CodeTools::only`](crate::CodeTools)). Read by a runner for that second fact alone: a
    /// code-only agent's engine is launched with none of its own tools and none of
    /// [`mcp_servers`](Self::mcp_servers), because for such an agent those are functions its code
    /// calls rather than tools its model is declared.
    pub code: crate::CodeTools,
    /// Optional resolved CLI executable from Installed Software (path + leading args + extra env)
    /// when a backend pins a specific installation or an explicit default override is configured.
    pub cli: Option<crate::backends::ResolvedCli>,
    /// Local filesystem paths of image attachments for the current turn, handed natively to
    /// engines whose turn protocol accepts inline image items (such as `process:codex`'s
    /// `localImage` input). Empty when the turn carries no images.
    pub image_paths: Vec<PathBuf>,
}
