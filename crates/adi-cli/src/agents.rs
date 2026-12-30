//! The `agents` command group: the agent-definition subcommand surface and its dispatch
//! over the shared agent-definition store.

use std::collections::BTreeMap;

use adi_core::{
    Adi, AgentManifest, AgentQuestionAsked, AgentRunFinished, AgentRunIdle, AgentRunReported,
    AgentSummaryArguments, Agents, AgentsError, Backend, Event, LEASE_CAP_ENV, LEASE_CAP_URL_ENV,
    Launch, LaunchOptions, MANIFEST_VERSION, RunInfo, RunLifecycle, RunOverrides, SecretAttachment,
    StoredAgent, UNVERSIONED, awaits, launcher, llm::LlmBackends, migrations,
};
use clap::Subcommand;

use crate::format::{clean, clean_tags, parse_arguments, print_json};

// `Save` carries the whole definition's worth of flags, dwarfing the name-only variants; a
// one-shot CLI enum, so the size gap costs nothing worth boxing over.
#[allow(clippy::large_enum_variant)]
#[derive(Debug, Subcommand)]
pub(crate) enum AgentsCommand {
    /// List agent definitions.
    List {
        /// Only agents whose name contains this (case-insensitive).
        #[arg(value_name = "FILTER")]
        filter: Option<String>,
        /// Only agents filed under this project id.
        #[arg(long)]
        project: Option<String>,
        /// Only agents carrying this tag.
        #[arg(long)]
        tag: Option<String>,
        #[arg(long)]
        json: bool,
    },
    /// Show one agent definition.
    Show {
        name: String,
        #[arg(long)]
        json: bool,
    },
    /// Create or replace an agent definition.
    Save {
        name: String,
        /// The `executor:what` runtime this agent runs on, e.g. `pty:claude`, `process:codex`, `process:antigravity`.
        /// **Only for an agent with no `--llm` chain**: one that has a chain takes its runtime from
        /// the backend it starts on, so naming it here is refused rather than quietly ignored.
        #[arg(long)]
        backend: Option<String>,
        /// A row of this agent's LLM backend chain, in order — the ids from `adi-mono llm
        /// backends`. Repeatable; comma-separated values are also accepted. **Row 1 is what a new
        /// conversation starts on**, and the rest are where it goes when a backend runs out. Omit
        /// every `--llm` to leave an existing chain alone; pass `--no-llm` to clear it.
        ///
        /// Per-row overrides are not offered here: a row overriding a model is a second way to
        /// reach one, and it belongs on the backend or in the file, not in a flag.
        #[arg(long = "llm")]
        llm: Vec<String>,
        /// Clear this agent's backend chain (see `--llm`).
        #[arg(long = "no-llm", conflicts_with = "llm")]
        no_llm: bool,
        #[arg(long)]
        system_prompt: Option<String>,
        /// CLI command groups this agent may use, stored as the manifest's command scope.
        #[arg(long = "command-scope")]
        command_scope: Option<String>,
        #[arg(long)]
        model: Option<String>,
        #[arg(long)]
        permission_mode: Option<String>,
        /// `harness:claude-sdk` / `*:antigravity`: the engine settings JSON this agent runs under — a path or an
        /// inline object. Its `env` block picks the account and models, so two agents on one machine
        /// can run the same engine against different APIs.
        #[arg(long)]
        settings: Option<String>,
        #[arg(long)]
        temperature: Option<f64>,
        #[arg(long)]
        max_turns: Option<u32>,
        /// Repeatable; comma-separated values are also accepted. Omit every `--tag` to leave an
        /// existing agent's tags alone; pass `--no-tag` to clear them.
        #[arg(long = "tag")]
        tags: Vec<String>,
        /// Clear the agent's tags (see `--tag`).
        #[arg(long, conflicts_with = "tags")]
        no_tag: bool,
        /// Star the agent. Omit both this and `--no-starred` to leave the setting as it was.
        #[arg(long)]
        starred: bool,
        /// Take the agent's star away (see `--starred`).
        #[arg(long, conflicts_with = "starred")]
        no_starred: bool,
        /// The project to file the agent under (its id). Omit it to leave an existing agent's
        /// project alone; pass `--no-project` to make it global.
        #[arg(long)]
        project: Option<String>,
        /// Unfile the agent from its project, making it global (see `--project`).
        #[arg(long, conflicts_with = "project")]
        no_project: bool,
        /// An adi tool id to enable for this agent (its own `.bin`). Repeatable; comma-separated
        /// values are also accepted. Omit every `--tool` to leave an existing agent's tools as they
        /// are; pass `--no-tool` to take them all away. Distinct from `--command-scope` (the LLM's
        /// allowed tools).
        #[arg(long = "tool")]
        tools: Vec<String>,
        /// Clear the agent's enabled tools (see `--tool`).
        #[arg(long, conflicts_with = "tools")]
        no_tool: bool,
        /// An `adi-mcp` MCP server id to give this agent's runs, beside ADI's own per-conversation
        /// server. Repeatable; comma-separated values are also accepted (`adi-mono mcp list`
        /// shows the ids). Omit every `--mcp` to leave an existing agent's servers as they are;
        /// pass `--no-mcp` to detach them all. A backend with no MCP support refuses to launch
        /// rather than silently drop them (`adi-mono agents show` lists which backends can).
        #[arg(long = "mcp")]
        mcp_servers: Vec<String>,
        /// Detach every MCP server from the agent (see `--mcp`).
        #[arg(long, conflicts_with = "mcp_servers")]
        no_mcp: bool,
        /// A secret to attach to this agent (injected into its runs as an env var under its name).
        /// Give `NAME` for a global secret or `PROJECT/NAME` for a project-scoped one. Repeatable;
        /// comma-separated values are also accepted. Only attached secrets are injected — an
        /// explicit allowlist. Omit every `--secret` to leave an existing agent's attachments
        /// alone; pass `--no-secret` to detach them all.
        #[arg(long = "secret")]
        secrets: Vec<String>,
        /// Detach every secret from the agent (see `--secret`).
        #[arg(long, conflicts_with = "secrets")]
        no_secret: bool,
        /// A directory to put on this agent's run `PATH`, ahead of the machine's own — how an agent
        /// pins a toolchain the default `PATH` doesn't point at. `~` and `$HOME` are expanded at
        /// launch. Repeatable. Omit every `--path` to leave an existing agent's dirs as they are;
        /// pass `--no-path` to clear them.
        #[arg(long = "path")]
        path: Vec<String>,
        /// Clear the agent's extra `PATH` dirs (see `--path`).
        #[arg(long, conflicts_with = "path")]
        no_path: bool,
        /// An environment variable for this agent's runs, as `KEY=VALUE`. Repeatable. Omit every
        /// `--env` to leave an existing agent's variables alone; pass `--no-env` to clear them.
        /// `PATH` is rejected here — it is built from `--path`.
        #[arg(long = "env")]
        env: Vec<String>,
        /// Clear the agent's extra environment variables (see `--env`).
        #[arg(long, conflicts_with = "env")]
        no_env: bool,
        /// This agent runs with nobody watching, so it may not stop to ask: the `Ask` tool refuses
        /// and tells the run to decide for itself and say what it assumed. For a trigger's agent, a
        /// scheduled sweep — anything whose questions nobody would see. Omit both this and
        /// `--no-unattended` to leave the setting as it was.
        #[arg(long)]
        unattended: bool,
        /// Let the agent stop and ask again (see `--unattended`).
        #[arg(long, conflicts_with = "unattended")]
        no_unattended: bool,
        /// Give the agent `PyCode`: a Python interpreter its conversation keeps between calls,
        /// beside `Bash` — what one call read or worked out is still in a variable on the next.
        /// Needs `python3` on the machine. Off unless given; independent of `--tscode`, so an
        /// agent may have either, both or neither. Omit both this and `--no-pycode` to leave the
        /// setting as it was.
        #[arg(long)]
        pycode: bool,
        /// Take `PyCode` away again (see `--pycode`).
        #[arg(long, conflicts_with = "pycode")]
        no_pycode: bool,
        /// Give the agent `TsCode`: the same thing in TypeScript, run by `bun` (see `--pycode`).
        #[arg(long)]
        tscode: bool,
        /// Take `TsCode` away again (see `--tscode`).
        #[arg(long, conflicts_with = "tscode")]
        no_tscode: bool,
        /// Make the agent code-only: its single tool is its interpreter — `TsCode`, or `PyCode`
        /// with `--code-only=python` — and everything else it could do is a function its code
        /// calls instead of a tool of its own: the file tools, the shell, `Await`, `Ask`,
        /// `Report`, and every tool of every MCP server attached to it. Its engine's own tools
        /// are switched off whatever its tool list says, and `--pycode`/`--tscode` are beside
        /// the point while it is on. Runs on the Claude backends and on harness:adi. Omit both
        /// this and `--no-code-only` to leave the setting as it was.
        #[arg(
            long,
            value_name = "LANGUAGE",
            num_args = 0..=1,
            require_equals = true,
            default_missing_value = "typescript"
        )]
        code_only: Option<String>,
        /// Give the agent its ordinary tools back (see `--code-only`).
        #[arg(long, conflicts_with = "code_only")]
        no_code_only: bool,
        /// Per-agent policy for the `ReportToAdi` tool (`inherit`, `auto`, `confirm`, `disabled`).
        /// Omit both this and `--no-adi-reports` to leave the setting as it was.
        #[arg(long, value_name = "POLICY")]
        adi_reports: Option<String>,
        /// Disable the `ReportToAdi` tool for this agent (shorthand for `--adi-reports disabled`).
        #[arg(long, conflicts_with = "adi_reports")]
        no_adi_reports: bool,
        /// A command every run of this agent really runs before its first message reaches the
        /// model — its standing orientation read. Repeatable, run in order, in the run's own shell
        /// and directory; the real output is carried into the opening message, labelled as the
        /// tool call it was. Omit every `--prelude` to leave an existing agent's alone; pass
        /// `--no-prelude` to clear them.
        #[arg(long = "prelude", value_name = "COMMAND")]
        prelude: Vec<String>,
        /// Clear the agent's pre-run commands (see `--prelude`).
        #[arg(long, conflicts_with = "prelude")]
        no_prelude: bool,
        /// A knowledge base this agent works with — `global/<name>`, `project:<id>/<name>`, or
        /// `agent:<name>/<base>`. Repeatable; comma-separated values are also accepted. Omit every
        /// `--knowledge` to leave an existing agent's bases alone; pass `--no-knowledge` to clear
        /// them. What the agent may actually reach is still decided by the isolation levels.
        #[arg(long = "knowledge")]
        knowledge: Vec<String>,
        /// Clear the agent's knowledge bases (see `--knowledge`).
        #[arg(long, conflicts_with = "knowledge")]
        no_knowledge: bool,
        /// Give this agent a memory of its own: the `agent:<name>/memory` base, which it alone
        /// writes and every other agent may read. Omit both this and `--no-memory` to leave the
        /// setting as it was, so a save that never mentions memory cannot quietly take an
        /// agent's away.
        #[arg(long)]
        memory: bool,
        /// Take the agent's own memory away (see `--memory`).
        #[arg(long, conflicts_with = "memory")]
        no_memory: bool,
        /// Opt this agent into the dispatch tick: a ready task whose `assignee` names it will be
        /// launched automatically. Off by default — a task sits `ready` and untouched until its
        /// agent opts in. Omit both this and `--no-dispatch` to leave the setting as it was.
        #[arg(long)]
        dispatch: bool,
        /// Opt the agent back out of the dispatch tick (see `--dispatch`).
        #[arg(long, conflicts_with = "dispatch")]
        no_dispatch: bool,
        /// Which agents this one's runs may launch: an exact name, a glob (`dr-*`),
        /// `project:<id>` (every agent filed directly under that project), or `*` (everything).
        /// Repeatable; comma-separated values are also accepted. Omit every `--can-spawn` to
        /// leave an existing agent's list alone; pass `--no-can-spawn` to clear it. **Only a
        /// human may set or change this** — a save made from inside a run drops this field
        /// outright, whatever it says (see `Agents::save`).
        #[arg(long = "can-spawn")]
        can_spawn: Vec<String>,
        /// Clear the agent's `can_spawn` (see `--can-spawn`).
        #[arg(long, conflicts_with = "can_spawn")]
        no_can_spawn: bool,
        /// Repeatable key=value backend argument. Objects and arrays may be supplied as JSON.
        /// Overlaid on the agent's existing arguments — what you don't state stays as it was.
        /// Pass `--no-argument` to start from nothing instead.
        ///
        /// On a Claude backend (`*:claude`, `harness:claude-sdk`), `allowed_tools` and
        /// `disallowed_tools` take the engine's own `--allowed-tools`/`--disallowed-tools` syntax
        /// (space- or comma-separated, `Edit(src/**)` scoped rules included). They are not
        /// opposites of each other: `allowed_tools` grants the engine's built-ins and pre-approves
        /// them (naming an `mcp__…` tool there does nothing — ADI's own MCP set always arrives
        /// whole); `disallowed_tools` is the one that withdraws a tool outright, built-in or
        /// `mcp__<server>__<tool>` alike, so it is the only way to take back one tool of ADI's own
        /// set (`mcp__adi__Ask`, `mcp__adi__McpAuth`) while keeping the rest (ADI-57).
        #[arg(long = "argument", visible_alias = "extra")]
        arguments: Vec<String>,
        /// Discard the agent's existing backend arguments (its system prompt included) and keep
        /// only what this invocation states.
        #[arg(long)]
        no_argument: bool,
        #[arg(long)]
        json: bool,
    },
    /// Launch an agent in its backend. Pty executors open an interactive session and
    /// process executors run a headless CLI in the background.
    Run {
        name: String,
        /// The task sent to a process backend, e.g. `adi-mono agents run my-agent "do the
        /// thing"`. Ignored by pty backends — an interactive session takes no task, it's typed
        /// into once the session opens. Same as `-m`/`--message`; giving both is refused. Leave
        /// it off entirely and a process backend is sent the placeholder task "run" (with a
        /// one-line notice on stderr), since forgetting it is far more likely than meaning it.
        #[arg(value_name = "TASK", conflicts_with = "message")]
        task: Option<String>,
        /// Same as the positional TASK, for a caller that already writes `-m`.
        #[arg(short, long, value_name = "TASK")]
        message: Option<String>,
        /// A command to really run before this run's first message reaches the model, after the
        /// agent's own `--prelude`. Repeatable, run in order; its real output is carried into the
        /// opening message, labelled as the tool call it was.
        ///
        /// For a launcher that already knows the agent's first move: filing a task and launching
        /// the agent to work it means you hold the id, so `--pre-run "adi-mono tasks show <id>"`
        /// hands over the task instead of writing an instruction the agent spends a turn obeying.
        #[arg(long = "pre-run", value_name = "COMMAND")]
        pre_run: Vec<String>,
        /// Where this run starts, overriding the agent's own `working_dir` and its project
        /// directory. For pointing one agent at a different target each run.
        #[arg(long, value_name = "PATH")]
        dir: Option<String>,
        /// A setting this run replaces in the agent's definition — `--set model=opus`,
        /// `--set permission_mode=bypassPermissions`, `--set unattended=true`,
        /// `--set disallowed_tools=mcp__adi__Ask`. Repeatable.
        ///
        /// For the launch that is deliberately unlike the others, without editing the agent and
        /// having to edit it back. `--set <key>=` (nothing after the `=`) *unsets* the agent's own
        /// value for this run, back to the engine's default. The conversation keeps whatever is set
        /// here for every later turn, so a chat cannot answer its second message as a different
        /// agent than its first.
        #[arg(long = "set", value_name = "KEY=VALUE")]
        set: Vec<String>,
        /// Launch even when as many runs are already live as the store allows. The deliberate
        /// override of the concurrency limit — for a human who wants this one now.
        #[arg(long)]
        force: bool,
        /// Don't register the wake that would report this run back to whoever launched it.
        ///
        /// Only means anything when an agent is the one launching: a run that starts another agent
        /// is woken when it ends (see `agents awaits`), and this is how it says up front that it
        /// does not want to be. From a terminal there is nobody to wake and nothing is registered
        /// either way.
        #[arg(long, conflicts_with = "wait")]
        no_await: bool,
        /// Block until the run finishes, print its answer, and exit with its status.
        ///
        /// What turns a launch into something another program can be composed out of: a shell
        /// script, a CI step, or an agent's own `Bash` — which is how one agent waits for another
        /// without either of them learning a new verb. Not for interactive backends: a pty run has
        /// no ending to wait for, only a pane somebody is looking at.
        #[arg(long)]
        wait: bool,
    },
    /// The wakes a conversation is holding: what it is waiting on, and what to do about it.
    ///
    /// A run registers these itself with the `Await` tool, and some of them are registered *for*
    /// it — launching an agent leaves a wake that reports the launched run's ending back. Either
    /// way a conversation may hold only a few at once, so dropping the ones it will not read is
    /// part of using them.
    Awaits {
        #[command(subcommand)]
        command: AwaitsCommand,
    },
    /// List runs across every agent (or one), newest first, with what became of each.
    ///
    /// What a supervisor reads instead of opening conversations: a finished run carries its
    /// engine's own verdict, so "which of these died, and how" is one command rather than a hunt
    /// through logs. Listing is also what *notices* an ending, so running this is what publishes
    /// `adi.agents.run.finished` for anything that stopped since the last look.
    Runs {
        /// Only this agent's runs — same as `--agent`, which still works for a script that already
        /// passes it that way.
        #[arg(value_name = "AGENT")]
        agent: Option<String>,
        /// Only this agent's runs.
        #[arg(long = "agent", value_name = "AGENT", conflicts_with = "agent")]
        agent_flag: Option<String>,
        /// `running`, `waiting` (a turn ended but a pending await, a queued message, or an
        /// unanswered question means it will move again on its own — see ADI-MONO-101), `failed`
        /// (the engine called it an error), `done` (finished without one), or `unknown` (stopped
        /// before an outcome was ever recorded).
        #[arg(long)]
        status: Option<String>,
        /// Only runs started within this window: `90s`, `30m`, `2h`, `7d`.
        #[arg(long)]
        since: Option<String>,
        /// At most this many rows, after filtering.
        #[arg(long, default_value_t = 40)]
        limit: usize,
        #[arg(long)]
        json: bool,
    },
    /// Show, or set, how many agent runs may be live at once — overall, or (with `--project`) for
    /// one project's agents. The caps bind every launch the platform makes on its own (a trigger
    /// firing, a queued chat turn); a human overrides them per run with `agents run --force`.
    Limit {
        /// The new cap. `0` lifts it (for a project: clears its own cap). Omit to read the
        /// current ones.
        max: Option<u32>,
        /// Set this project's cap instead of the global one. A project cap narrows the global
        /// number, it never lifts it.
        #[arg(long)]
        project: Option<String>,
        #[arg(long)]
        json: bool,
    },
    /// Show, or set, whether an `agent:<name>` launch outside the caller's own `can_spawn` is
    /// actually refused (ADI-MONO-113). `observe` (the default) never refuses one — it only logs
    /// it and publishes `adi.agents.spawn.refused` — until an operator has seen what switching to
    /// `enforce` would change and does so on purpose.
    SpawnPolicy {
        /// `observe` or `enforce`. Omit to read the current one.
        policy: Option<String>,
        #[arg(long)]
        json: bool,
    },
    /// List the questions runs are waiting on a person to answer.
    ///
    /// A run that needs a decision writes it down and ends its turn, so nothing is held open —
    /// which also means nothing will move until somebody answers. This is what is waiting.
    Questions {
        /// Only this agent's questions.
        #[arg(long)]
        agent: Option<String>,
        #[arg(long)]
        json: bool,
    },
    /// Answer the question a conversation is waiting on, and let it carry on.
    ///
    /// Give one reply per question, in the order they were asked (`agents questions` prints them
    /// numbered). One reply for a single-question ask is the ordinary case.
    Answer {
        /// The agent whose conversation is waiting.
        name: String,
        /// The conversation id — what `agents questions` prints as `conv`.
        conv: String,
        /// The answers, in the order the questions were asked.
        #[arg(required = true)]
        replies: Vec<String>,
        /// Answer this specific ask, refusing if it has been settled since. Without it, whatever is
        /// pending now is answered.
        #[arg(long)]
        ask: Option<String>,
    },
    /// Stop a running agent (one run with `--run-id`, or all live runs of the agent if omitted).
    Stop {
        name: String,
        /// Stop only this specific run id instead of every live run of the agent.
        #[arg(long)]
        run_id: Option<String>,
    },
    /// Delete an agent definition.
    Rm { name: String },
    /// Delete an agent definition.
    Delete { name: String },
    /// Bring every agent definition up to the shape this binary writes, and record on each file
    /// that it happened.
    ///
    /// Prints the plan and writes nothing unless `--apply` is given. Safe to run again: an agent
    /// already stamped current is not offered a step it has had, and a definition stamped *above*
    /// what this binary knows — one a newer ADI wrote — is reported and left untouched rather than
    /// written back in a shape this version understands.
    Migrate {
        /// Actually write it. Without this the command is a description.
        #[arg(long)]
        apply: bool,
        #[arg(long)]
        json: bool,
    },
    /// Help written for a language model rather than for a person. Bare `llm` prints it too.
    Llm(crate::llm_help::LlmHelp),
}

/// What can be done to the wakes one conversation is holding.
///
/// Every verb defaults to the conversation in the environment, so a run acts on its *own* awaits by
/// naming nothing — and can only ever act on its own, since an id alone would otherwise let one run
/// cancel a wake another is still counting on.
#[derive(Debug, Subcommand)]
pub(crate) enum AwaitsCommand {
    /// Show what this conversation is waiting on.
    List {
        /// The agent whose conversation to read. Defaults to `$ADI_AGENT`.
        #[arg(long)]
        agent: Option<String>,
        /// The conversation id. Defaults to `$ADI_RUN_ID`.
        #[arg(long)]
        session: Option<String>,
        /// Also show awaits the system retired without ever waking you — a dead job's own poll,
        /// most often (ADI-MONO-165). These never cost you a turn; this is the only place they
        /// still show up.
        #[arg(long)]
        history: bool,
        #[arg(long)]
        json: bool,
    },
    /// Drop a wake — the answer to an update you have decided you don't need.
    ///
    /// Reach for it as soon as you know: a wake nobody will read still holds one of the few slots a
    /// conversation gets, and it still costs a turn when it fires.
    Ignore {
        /// The await ids to drop, as `agents awaits list` prints them.
        #[arg(required = true)]
        ids: Vec<String>,
        /// The agent whose conversation holds them. Defaults to `$ADI_AGENT`.
        #[arg(long)]
        agent: Option<String>,
        /// The conversation id. Defaults to `$ADI_RUN_ID`.
        #[arg(long)]
        session: Option<String>,
    },
    /// Change a wake in place: what it says, when it looks, how sure it has to be.
    ///
    /// Everything you don't name is left exactly as it was. Changing beats dropping and registering
    /// a replacement, which leaves a gap the thing you are waiting on can finish inside.
    Update {
        /// The await to change.
        id: String,
        /// Replace the note you are handed back on waking.
        #[arg(long)]
        note: Option<String>,
        /// Replace the event patterns outright. Repeatable.
        #[arg(long = "event", value_name = "PATTERN")]
        events: Vec<String>,
        /// Replace the payload fields a matching event must carry, as `field=value`. Repeatable.
        #[arg(long = "when", value_name = "FIELD=VALUE")]
        when: Vec<String>,
        /// Move the next look to this many seconds from now.
        #[arg(long, value_name = "SECONDS")]
        after: Option<u64>,
        /// Look again this often while the check says "not yet".
        #[arg(long, value_name = "SECONDS")]
        every: Option<u64>,
        /// Replace the command that decides whether it is really the moment. Empty removes it.
        #[arg(long)]
        check: Option<String>,
        /// Give up this many seconds from now, waking the conversation to say it lapsed.
        #[arg(long, value_name = "SECONDS")]
        expires_in: Option<u64>,
        /// The agent whose conversation holds it. Defaults to `$ADI_AGENT`.
        #[arg(long)]
        agent: Option<String>,
        /// The conversation id. Defaults to `$ADI_RUN_ID`.
        #[arg(long)]
        session: Option<String>,
    },
}

/// Dispatch an `agents` subcommand over the shared agent-definition store.
pub(crate) fn run_agents(adi: Adi, command: AgentsCommand) -> Result<(), String> {
    let store = adi.agents();
    match command {
        AgentsCommand::Llm(_) => unreachable!("`llm` is answered in main"),
        AgentsCommand::List {
            filter,
            project,
            tag,
            json,
        } => {
            let mut agents = store.list().map_err(|e| e.to_string())?;
            let total = agents.len();
            if let Some(needle) = clean(filter).map(|f| f.to_ascii_lowercase()) {
                agents.retain(|a| a.name.to_ascii_lowercase().contains(&needle));
            }
            if let Some(project) = clean(project) {
                agents.retain(|a| a.manifest.project.as_deref() == Some(project.as_str()));
            }
            if let Some(tag) = clean(tag) {
                agents.retain(|a| a.manifest.tags.contains(&tag));
            }
            if json {
                print_json(&agents);
            } else if agents.is_empty() {
                if total == 0 {
                    println!("No agents registered.");
                } else {
                    println!("No agents match.");
                }
            } else {
                print_agent_rows(&agents, total);
            }
        }
        AgentsCommand::Show { name, json } => {
            let agent = store
                .get(&name)
                .map_err(|e| e.to_string())?
                .ok_or_else(|| format!("no such agent: {name}"))?;
            // The reverse of everyone else's `can_spawn` — never stored on `agent` itself, so it
            // is computed here rather than carried on the manifest `print_agent` reads.
            let spawned_by = store.spawned_by(&agent).map_err(|e| e.to_string())?;
            if json {
                let mut value = serde_json::to_value(&agent).map_err(|e| e.to_string())?;
                value["spawned_by"] = serde_json::json!(spawned_by);
                print_json(&value);
            } else {
                print_agent(&agent);
                if !spawned_by.is_empty() {
                    println!("  can be spawned by: {}", spawned_by.join(", "));
                }
            }
        }
        AgentsCommand::Save {
            name,
            backend,
            llm,
            no_llm,
            system_prompt,
            command_scope,
            model,
            permission_mode,
            settings,
            temperature,
            max_turns,
            tags,
            no_tag,
            starred,
            no_starred,
            project,
            no_project,
            tools,
            no_tool,
            mcp_servers,
            no_mcp,
            secrets,
            no_secret,
            path,
            no_path,
            env,
            no_env,
            unattended,
            no_unattended,
            pycode,
            no_pycode,
            tscode,
            no_tscode,
            code_only,
            no_code_only,
            adi_reports,
            no_adi_reports,
            prelude,
            no_prelude,
            knowledge,
            no_knowledge,
            memory,
            no_memory,
            dispatch,
            no_dispatch,
            can_spawn,
            no_can_spawn,
            arguments: arguments_flags,
            no_argument,
            json,
        } => {
            let backend = clean(backend);
            // Read first: everything below either states a field or leaves the stored one alone,
            // and both need what is already there. A read that fails ends the save: taken for "no
            // such agent", it would have every field without a flag written as its default.
            let stored = store
                .get(&name)
                .map_err(|e| e.to_string())?
                .map(|a| a.manifest);
            // The engine's arguments are *overlaid* on what the agent already had, not swapped for
            // them. They are one map holding unrelated things — the system prompt beside the model
            // beside a max-turns cap — so a save that states the model and says nothing else means
            // "set the model", never "and throw the prompt away". It used to mean the latter, which
            // made `agents save --tool …` on a live agent a way to silently erase its instructions.
            // `--no-argument` is how the map is actually emptied.
            let mut arguments = if no_argument {
                BTreeMap::new()
            } else {
                stored
                    .as_ref()
                    .map(|m| m.arguments.clone())
                    .unwrap_or_default()
            };
            arguments.extend(parse_arguments(arguments_flags)?);
            warn_mcp_in_allowed_tools(&arguments);
            if let Some(value) = clean(system_prompt) {
                arguments.insert("system_prompt".into(), value.into());
            }
            if let Some(value) = clean(command_scope) {
                arguments.insert("tools".into(), value.into());
            }
            if let Some(value) = clean(model) {
                arguments.insert("model".into(), value.into());
            }
            if let Some(value) = clean(permission_mode) {
                arguments.insert("permission_mode".into(), value.into());
            }
            if let Some(value) = clean(settings) {
                arguments.insert("settings".into(), value.into());
            }
            if let Some(value) = temperature {
                arguments.insert("temperature".into(), value.into());
            }
            if let Some(value) = max_turns {
                arguments.insert("max_turns".into(), value.into());
            }
            // Everything below follows the same rule as the arguments above: stated wins, omitted
            // keeps, and each field has an explicit `--no-…` for actually taking it away.
            //
            // `tags`, `starred`, `project`, `secrets`, and `unattended` did not, and the comment
            // above claimed they did. A save stating one field replaced all five with whatever the
            // flags happened to default to — so `agents save <name> --backend … --memory`, the
            // obvious way to turn a setting on, silently unfiled the agent from its project,
            // dropped its tags and its star, and detached every secret. It cost 62 agents at once
            // to find. A field that resets itself when unmentioned is not a default, it is a trap:
            // the caller cannot state what they do not know the flag exists for.
            // Each field is `kept`/`flag`, never a hand-rolled if/else. That uniformity is the
            // actual fix: the five that were wrong were wrong *individually*, each written out
            // longhand at its own call site, and nothing made the odd one out visible.
            let old = stored.as_ref();
            // The chain is settled before the manifest is built, because since v3 it decides
            // whether the runtime is this caller's to state at all.
            let backends = kept(
                no_llm,
                stated(llm, |ids| {
                    clean_tags(ids).into_iter().map(chain_row).collect()
                }),
                old.map(|m| m.backends.clone()),
            );
            // Two answers to "what does this run on" is the thing v3 exists to remove, so a save
            // that gives both is refused here rather than half-honoured by the store.
            if backend.is_some() && !backends.is_empty() {
                return Err(format!(
                    "`--backend` is not this agent's to set: it starts on the LLM backend `{}`, \
                     and runs on whatever runtime that backend names. Change the backend, or drop \
                     the chain with `--no-llm`.",
                    backends[0].backend
                ));
            }
            // Stated wins, omitted keeps — the rule the rest of this save follows. A chainless
            // agent has nowhere else to get a runtime from, so an edit that mentions neither keeps
            // the one it was written with, and only an agent that never had one is refused.
            let runtime = backend
                .map(Backend::from)
                .or_else(|| old.and_then(|m| m.backend.clone()));
            if runtime.is_none() && backends.is_empty() {
                return Err(format!(
                    "nothing says what `{name}` runs on: give it an LLM backend with `--llm <id>` \
                     (`adi-mono llm backends` lists them), or a runtime of its own with \
                     `--backend <executor:what>`"
                ));
            }
            let manifest = AgentManifest {
                // Kept, like everything below: a save is an edit, not a migration, so an existing
                // definition stays stamped with the shape it was written in and only a brand new
                // one gets this binary's. The store enforces the same rule against the file on
                // disk; stating it here keeps the manifest the CLI builds honest about itself.
                version: old.map_or(MANIFEST_VERSION, |m| m.version),
                // Only ever written for an agent with no chain; the store drops it for one that
                // has a chain, because there the head of the chain is the answer.
                backend: runtime,
                backends,
                arguments,
                tags: kept(
                    no_tag,
                    stated(tags, clean_tags),
                    old.map(|m| m.tags.clone()),
                ),
                starred: flag(starred, no_starred, old.is_some_and(|m| m.starred)),
                // The costliest of the five to get wrong: an agent's project decides which
                // database, secrets, and knowledge bases its runs reach, so a save that dropped it
                // did not merely lose a label — it moved the agent somewhere else.
                // Doubly wrapped on purpose: the outer `Option` is "was it mentioned", the inner is
                // the agent's own "filed under a project, or global".
                project: kept(
                    no_project,
                    clean(project).map(Some),
                    old.map(|m| m.project.clone()),
                ),
                avatar: old.and_then(|m| m.avatar.clone()),
                bin_tools: kept(
                    no_tool,
                    stated(tools, clean_tags),
                    old.map(|m| m.bin_tools.clone()),
                ),
                mcp: kept(
                    no_mcp,
                    stated(mcp_servers, clean_tags),
                    old.map(|m| m.mcp.clone()),
                ),
                secrets: kept(
                    no_secret,
                    stated(secrets, parse_secret_attachments),
                    old.map(|m| m.secrets.clone()),
                ),
                // Not `clean_tags`: a directory may legitimately contain a comma, so each `--path`
                // is one dir, never a comma-separated list.
                path: kept(
                    no_path,
                    stated(path, |dirs| {
                        dirs.into_iter()
                            .map(|dir| dir.trim().to_string())
                            .filter(|dir| !dir.is_empty())
                            .collect()
                    }),
                    old.map(|m| m.path.clone()),
                ),
                env: kept(
                    no_env,
                    if env.is_empty() {
                        None
                    } else {
                        Some(parse_env_vars(env)?)
                    },
                    old.map(|m| m.env.clone()),
                ),
                unattended: flag(unattended, no_unattended, old.is_some_and(|m| m.unattended)),
                pycode: flag(pycode, no_pycode, old.is_some_and(|m| m.pycode)),
                tscode: flag(tscode, no_tscode, old.is_some_and(|m| m.tscode)),
                code_only: kept(
                    no_code_only,
                    code_only
                        .map(|language| language.parse::<adi_core::CodeOnly>().map(Some))
                        .transpose()?,
                    old.map(|m| m.code_only),
                ),
                adi_reports: if no_adi_reports {
                    adi_core::AdiReportsPolicy::Disabled
                } else if let Some(raw) = adi_reports {
                    raw.parse::<adi_core::AdiReportsPolicy>()?
                } else {
                    old.map(|m| m.adi_reports).unwrap_or_default()
                },
                // Kept verbatim, not split on commas the way `--knowledge` is: a shell command
                // routinely contains one, and a prelude cut in half at `--json,--limit` would run
                // two commands neither of which was asked for.
                prelude: kept(
                    no_prelude,
                    stated(prelude, |commands| commands),
                    old.map(|m| m.prelude.clone()),
                ),
                knowledge: kept(
                    no_knowledge,
                    stated(knowledge, clean_tags),
                    old.map(|m| m.knowledge.clone()),
                ),
                memory: flag(memory, no_memory, old.is_some_and(|m| m.memory)),
                dispatch: flag(dispatch, no_dispatch, old.is_some_and(|m| m.dispatch)),
                // Stated wins, omitted keeps — same rule as everything above. The store has the
                // last word regardless: a save made from inside a run drops this outright, no
                // matter what is typed here (see `Agents::save`, and the field's own doc).
                can_spawn: kept(
                    no_can_spawn,
                    stated(can_spawn, clean_tags),
                    old.map(|m| m.can_spawn.clone()),
                ),
                // Only takes effect if this save is the one that creates the definition — the store
                // ignores it on an edit (see `Agents::save`) — so it costs nothing to compute here
                // even when `old` says this is a resave.
                created_by: created_by_for_save(),
                created_at: 0,
                updated_at: 0,
            };
            let existed = old.is_some();
            let agent = store.save(&name, manifest).map_err(|e| e.to_string())?;
            let (event_type, verb) = if existed {
                ("agent.updated", "updated")
            } else {
                ("agent.created", "created")
            };
            store.push_event_for_caller(
                format!("Agent {} {verb}", agent.name),
                event_type,
                serde_json::json!({ "agent": agent.name }),
            );
            if json {
                print_json(&agent);
            } else {
                println!("Saved agent {}.", agent.name);
                print_agent(&agent);
            }
        }
        AgentsCommand::Run {
            name,
            task,
            message,
            pre_run,
            dir,
            set,
            force,
            no_await,
            wait,
        } => {
            // `conflicts_with` already refuses both at parse time; `task.or(message)` is just
            // which of the two the caller actually used. Neither is the default "run" that was
            // sent the day the agent forgot `-m` — that only shows up below, and only for a
            // backend that would otherwise act on it.
            let given = task.or(message);
            let no_task_given = given.is_none();
            let message = given.unwrap_or_else(|| "run".to_string());
            let overrides = RunOverrides::parse_pairs(&set)?;
            warn_mcp_in_allowed_tools(&overrides.arguments);

            // A run started inside a leased run forwards to `adi-app` instead of launching
            // in-process (ADI-MONO-182 P3.3): `adi-app` is the
            // only process that can provision the lease's values, so a child that inherited
            // `$ADI_LEASE` has to ask it, not guess at the server's own values locally.
            if let Ok(capability) = std::env::var(LEASE_CAP_ENV) {
                let lease_url = std::env::var(LEASE_CAP_URL_ENV).map_err(|_| {
                    format!(
                        "${LEASE_CAP_ENV} is set but ${LEASE_CAP_URL_ENV} is not — refusing \
                         rather than launching in-process on different credentials"
                    )
                })?;
                return run_leased(
                    &store,
                    &LeasedRunArgs {
                        lease_url: &lease_url,
                        capability: &capability,
                        name: &name,
                        message: &message,
                        dir: dir.as_deref(),
                        force,
                        pre_run: &pre_run,
                        overrides: (!overrides.is_empty()).then_some(&overrides),
                        no_task_given,
                        follow: if wait {
                            LeasedFollow::Wait
                        } else if no_await {
                            LeasedFollow::Detach
                        } else {
                            LeasedFollow::Await
                        },
                    },
                );
            }

            let by = launched_by();
            // Captured *before* the launch (ADI-MONO-216): a run fast enough to publish its own
            // finish event before `follow_the_run` registers the wake below must still have that
            // event count as happening after the wait began, not before it.
            let baseline_seq = awaits::Awaits::with_config(store.config().clone()).event_head();
            let launch = store
                .launch(
                    &name,
                    &message,
                    &LaunchOptions {
                        working_dir: dir.as_deref(),
                        force,
                        pre_run: &pre_run,
                        launched_by: Some(&by),
                        overrides: (!overrides.is_empty()).then_some(&overrides),
                        caller: awaits::caller(),
                        ..LaunchOptions::default()
                    },
                )
                .map_err(|e| match e {
                    // The refusal is the one error a human can act on from here, so it says how.
                    AgentsError::TooManyRunning { .. } => {
                        format!("{e}: re-run with --force to launch it anyway")
                    }
                    other => other.to_string(),
                })?;
            match launch {
                Launch::Pty { command, session } => {
                    if wait {
                        return Err(
                            "--wait needs a run that ends; a pty agent opens a pane instead"
                                .to_string(),
                        );
                    }
                    println!("Started agent {name} in session {session}.");
                    println!("  command: {command}");
                    println!("  view:    in the control panel's live view (no external attach)");
                }
                Launch::Process {
                    command,
                    pid,
                    log,
                    run_id,
                } => {
                    if no_task_given {
                        eprintln!(
                            "no task given — sent the placeholder task \"run\"; pass one as \
                             `adi-mono agents run {name} \"<task>\"` or `-m`"
                        );
                    }
                    if wait {
                        return await_run(&store, &name, &run_id);
                    }
                    println!("Started agent {name} as background process {pid}.");
                    println!("  run:     {run_id}");
                    // Said back, because a launch that differs from the agent is the one worth
                    // being sure about — and `--set` is typed, so it is also the one worth checking.
                    if !overrides.is_empty() {
                        println!("  as:      {}", overrides.summary());
                    }
                    println!("  command: {command}");
                    println!("  log:     {}", log.display());
                    if !no_await
                        && let Some(note) =
                            follow_the_run(&store, &name, &run_id, &message, baseline_seq)
                    {
                        println!();
                        println!("{note}");
                    }
                }
            }
        }
        AgentsCommand::Awaits { command } => run_awaits(&store, command)?,
        AgentsCommand::Runs {
            agent,
            agent_flag,
            status,
            since,
            limit,
            json,
        } => {
            let agent = agent.or(agent_flag);
            let cutoff = match since.as_deref().map(parse_since).transpose()? {
                Some(window) => now_ms().saturating_sub(window),
                None => 0,
            };
            let wanted = status.as_deref().map(str::trim).filter(|s| !s.is_empty());
            let agents = match &agent {
                Some(name) => vec![
                    store
                        .get(name)
                        .map_err(|e| e.to_string())?
                        .ok_or_else(|| format!("no such agent: {name}"))?,
                ],
                None => store.list().map_err(|e| e.to_string())?,
            };

            // "waiting" is a promise that something will wake the run. With the scheduler stopped
            // nothing will, and a listing that says "waiting" all the same is how runs sat for
            // hours on 2026-11-24 with their work finished — and, until the reaper in
            // `awaits::tick` catches up (ADI-55), how a `pid`/registry disagreement like ADI-55's
            // own report starts. Folded into every waiting row's own `pending_awaits` and
            // `scheduler_stalled` fields below, not only a blanket warning, so `--json` carries the
            // same disagreement a person reading stderr would see.
            let awaits_store = awaits::Awaits::with_config(store.config().clone());
            let now = adi_config::now_unix();
            let scheduler = awaits_store.scheduler();
            let stalled = scheduler.stalled(now);

            let mut rows: Vec<RunRow> = Vec::new();
            for a in &agents {
                for run in store.runs(a) {
                    if run.started_at < cutoff {
                        continue;
                    }
                    let pending_awaits = if run.state == RunLifecycle::Waiting {
                        awaits_store
                            .for_conversation(&a.name, &run.run_id)
                            .iter()
                            .map(awaits::Await::describe)
                            .collect()
                    } else {
                        Vec::new()
                    };
                    let row = RunRow::of(&a.name, run, pending_awaits, stalled);
                    if wanted.is_some_and(|want| row.status != want) {
                        continue;
                    }
                    rows.push(row);
                }
            }
            // Newest first across every agent, which is the order a supervisor reads in — the
            // per-agent listings arrive already sorted but interleaved.
            rows.sort_unstable_by(|a, b| b.started_at.cmp(&a.started_at));
            rows.truncate(limit);

            if stalled && rows.iter().any(|row| row.status == "waiting") {
                eprintln!(
                    "WARNING: {}. Runs listed as waiting on an await will stay that way.",
                    scheduler.describe(now)
                );
            }
            if json {
                print_json(&rows);
            } else if rows.is_empty() {
                println!("No runs match.");
            } else {
                for row in &rows {
                    row.print();
                }
            }
        }
        AgentsCommand::Limit { max, project, json } => {
            let limits = match (max, project.as_deref()) {
                (Some(max), Some(project)) => store
                    .set_project_limit(project, max)
                    .map_err(|e| e.to_string())?,
                (Some(max_concurrent_runs), None) => {
                    let mut limits = store.limits();
                    limits.max_concurrent_runs = max_concurrent_runs;
                    store.set_limits(limits).map_err(|e| e.to_string())?
                }
                (None, _) => store.limits(),
            };
            let load = store.run_load();
            if json {
                print_json(&serde_json::json!({
                    "max_concurrent_runs": limits.max_concurrent_runs,
                    "running": load.total(),
                    "projects": limits.projects.iter().map(|(id, max)| serde_json::json!({
                        "project": id,
                        "max_concurrent_runs": max,
                        "running": load.in_project(id),
                    })).collect::<Vec<_>>(),
                }));
            } else {
                if limits.max_concurrent_runs == 0 {
                    println!("No overall limit ({} running).", load.total());
                } else {
                    println!(
                        "At most {} agent runs at once ({} running).",
                        limits.max_concurrent_runs,
                        load.total()
                    );
                }
                for (id, max) in &limits.projects {
                    println!("  {id}: at most {max} ({} running)", load.in_project(id));
                }
            }
        }
        AgentsCommand::SpawnPolicy { policy, json } => {
            let limits = match policy.as_deref() {
                Some(word) => {
                    let mut limits = store.limits();
                    limits.spawn_policy = word.parse()?;
                    store.set_limits(limits).map_err(|e| e.to_string())?
                }
                None => store.limits(),
            };
            if json {
                print_json(&serde_json::json!({ "spawn_policy": limits.spawn_policy.to_string() }));
            } else {
                println!("spawn policy: {}", limits.spawn_policy);
            }
        }
        AgentsCommand::Questions { agent, json } => {
            let agent = clean(agent);
            let waiting: Vec<_> = store
                .pending_questions()
                .into_iter()
                .filter(|ask| agent.as_ref().is_none_or(|name| ask.agent == *name))
                .collect();
            if json {
                print_json(&waiting);
            } else if waiting.is_empty() {
                println!("Nothing is waiting on you.");
            } else {
                for ask in &waiting {
                    print_ask(ask);
                }
            }
        }
        AgentsCommand::Answer {
            name,
            conv,
            replies,
            ask,
        } => {
            let ask = clean(ask);
            let sent = store
                .answer(&name, &conv, ask.as_deref(), &replies)
                .map_err(|e| e.to_string())?;
            match sent {
                adi_core::Sent::Started(_) => println!("Answered — {name} is working on it."),
                adi_core::Sent::Queued { place } => {
                    println!("Answered — {place} in line behind what {name} is already saying.")
                }
            }
        }
        AgentsCommand::Stop { name, run_id } => {
            if let Some(run_id) = run_id {
                if store.stop_run(&name, &run_id).map_err(|e| e.to_string())? {
                    store.push_event_for_caller(
                        format!("Agent {name} run {run_id} stopped"),
                        "agent.stopped",
                        serde_json::json!({ "agent": name, "run_id": run_id }),
                    );
                    println!("Stopped agent {name} run {run_id}.");
                } else {
                    println!("Agent {name} run {run_id} wasn't running.");
                }
            } else if store.stop(&name).map_err(|e| e.to_string())? {
                store.push_event_for_caller(
                    format!("Agent {name} stopped"),
                    "agent.stopped",
                    serde_json::json!({ "agent": name }),
                );
                println!("Stopped agent {name}.");
            } else {
                println!("Agent {name} wasn't running.");
            }
        }
        AgentsCommand::Rm { name } | AgentsCommand::Delete { name } => {
            if store.delete(&name).map_err(|e| e.to_string())? {
                store.push_event_for_caller(
                    format!("Agent {name} deleted"),
                    "agent.deleted",
                    serde_json::json!({ "agent": name }),
                );
                println!("Deleted agent {name}.");
            } else {
                println!("No such agent: {name}.");
            }
        }
        AgentsCommand::Migrate { apply, json } => {
            let registry = LlmBackends::with_config(store.config().clone());
            let plan = migrations::plan(&store).map_err(|e| e.to_string())?;
            let applied = if apply {
                Some(migrations::apply(&store, &registry).map_err(|e| e.to_string())?)
            } else {
                None
            };
            report_migration(&plan, applied.as_ref(), json);
        }
    }
    Ok(())
}

/// Print a manifest-version plan — or, when `applied` is set, what carrying it out did.
///
/// The same lines either way, on purpose: what somebody approved is what says it happened, so
/// there is nothing to compare between two differently-shaped outputs.
fn report_migration(plan: &migrations::Plan, applied: Option<&migrations::Applied>, json: bool) {
    if json {
        print_json(&serde_json::json!({
            "writes": MANIFEST_VERSION,
            "plan": plan,
            "applied": applied,
        }));
        return;
    }
    println!("This binary writes manifest version {MANIFEST_VERSION}.");
    if !plan.ahead.is_empty() {
        println!(
            "\n{} definition(s) are from a NEWER adi and are left alone:",
            plan.ahead.len()
        );
        for (name, version) in &plan.ahead {
            println!("  {name:<24} claims version {version}");
        }
        println!("  Upgrade adi before touching these — this binary does not know their shape.");
    }
    if plan.pending.is_empty() {
        println!(
            "\nNothing to migrate: all {} agent(s) are current.",
            plan.current
        );
        return;
    }
    println!(
        "\n{} agent(s) behind, {} already current. Steps to run:",
        plan.pending.len(),
        plan.current
    );
    for step in plan.steps() {
        println!(
            "  {} → {}  {} — {}",
            step.from, step.to, step.name, step.what
        );
    }
    println!();
    for agent in &plan.pending {
        // `v0` would be a lie about what is in the file: there is no version line at all, which is
        // a different thing from a file that claims to be the oldest shape.
        let from = if agent.from == UNVERSIONED {
            "unstamped".to_string()
        } else {
            format!("v{}", agent.from)
        };
        println!(
            "  {:<24} {from} → v{MANIFEST_VERSION} via {}",
            agent.agent,
            agent.steps.join(", ")
        );
    }
    match applied {
        Some(applied) => {
            println!();
            for note in &applied.notes {
                println!("  {note}");
            }
            // A step may refuse one agent without failing the run. Printed apart from the notes,
            // and with the reason, because these are the only ones somebody has to act on — the
            // next run picks them up once they are settled.
            if !applied.held.is_empty() {
                println!("\n{} agent(s) held back:", applied.held.len());
                for (name, why) in &applied.held {
                    println!("  {name:<24} {why}");
                }
            }
            println!("\nMigrated {} agent(s).", applied.agents);
        }
        None => println!("\nNothing written. Re-run with --apply to do it."),
    }
}

/// Print one waiting ask: who is blocked, on what, and the numbered questions to answer in order.
///
/// Numbered because `agents answer` takes the replies positionally — the numbers here are the order
/// to type them in, which is the whole reason a multi-question ask is legible from a terminal at all.
fn print_ask(ask: &adi_core::Ask) {
    println!("{} · conv {}", ask.agent, ask.conv);
    println!("  ask {}", ask.id);
    if !ask.note.is_empty() {
        println!("  {}", ask.note);
    }
    for (index, question) in ask.questions.iter().enumerate() {
        let header = if question.header.is_empty() {
            String::new()
        } else {
            format!("[{}] ", question.header)
        };
        println!("  {}. {header}{}", index + 1, question.question);
        for option in &question.options {
            match option.description.is_empty() {
                true => println!("       - {}", option.label),
                false => println!("       - {} — {}", option.label, option.description),
            }
        }
    }
    println!(
        "  answer with: adi-mono agents answer {} {} {}",
        ask.agent,
        ask.conv,
        ask.questions
            .iter()
            .map(|_| "'…'")
            .collect::<Vec<_>>()
            .join(" ")
    );
    println!();
}

/// One field of a save: `--no-…` clears it, a stated value wins, and an unmentioned one keeps what
/// the agent already had.
///
/// The whole rule, in one place, so no field can quietly disagree with it. Five of them did — every
/// one written out longhand at its own call site, and the mistake was invisible because there was
/// nothing to compare against. A save is a *patch*, not a whole new agent: the caller states what
/// they came to change, and cannot be expected to restate settings they may not know exist.
fn kept<T: Default>(clear: bool, stated: Option<T>, stored: Option<T>) -> T {
    if clear {
        return T::default();
    }
    stated.or(stored).unwrap_or_default()
}

/// One `--llm` value as a chain row.
///
/// Bare ids only. A row may also carry overrides, but a flag that took them would be a second way
/// to set a model from the command line — the thing this whole design removed — and the id alone is
/// what the picker and the panel deal in too.
fn chain_row(id: String) -> adi_core::llm::AgentBackendEntry {
    adi_core::llm::AgentBackendEntry::new(id)
}

/// Warn on stderr when `arguments` names an `mcp__…` tool inside `allowed_tools` (ADI-57):
/// `allowed_tools` is accepted there without complaint and then does nothing with it, which cost
/// a real agent five probe runs to discover. Checked at both `agents save --argument` and
/// `agents run --set`, since either is a door a caller can write it through.
fn warn_mcp_in_allowed_tools(arguments: &BTreeMap<String, serde_json::Value>) {
    if let Some(message) = mcp_in_allowed_tools_warning(arguments) {
        eprintln!("{message}");
    }
}

/// [`warn_mcp_in_allowed_tools`]'s message, split out so a test can check it without capturing
/// stderr.
fn mcp_in_allowed_tools_warning(arguments: &BTreeMap<String, serde_json::Value>) -> Option<String> {
    let value = arguments.get("allowed_tools").and_then(|v| v.as_str())?;
    let named = adi_core::mcp_names_in_allowed_tools(value);
    if named.is_empty() {
        return None;
    }
    Some(format!(
        "WARNING: `allowed_tools` names {} — an MCP tool there has no effect (ADI's whole MCP \
         set arrives, or none of it); withdraw it with `disallowed_tools` instead.",
        named.join(", ")
    ))
}

/// The same rule for a boolean, which has no empty value to mean "unmentioned" — so the pair of
/// flags carries it: `--x` on, `--no-x` off, neither leaves it alone.
fn flag(on: bool, off: bool, stored: bool) -> bool {
    on || (!off && stored)
}

/// A repeatable flag's value, or `None` when it was never passed.
///
/// The empty `Vec` clap hands back for an absent flag is indistinguishable from one the caller
/// emptied on purpose, so it is turned into `None` *before* [`kept`] sees it — and `--no-…` is the
/// only way to mean "empty".
fn stated<T>(values: Vec<String>, parse: impl FnOnce(Vec<String>) -> T) -> Option<T> {
    (!values.is_empty()).then(|| parse(values))
}

/// Parse `--secret` values into attachments. Each value is a comma-separated list of
/// `NAME` (global) or `PROJECT/NAME` (project-scoped) references; blanks are dropped.
/// Parse `--env KEY=VALUE` flags into the manifest's env table. The value is everything after the
/// first `=`, so it may contain one itself. `PATH` is rejected rather than accepted-and-ignored:
/// it is assembled at launch from `--path`, so honouring it here would be a lie.
fn parse_env_vars(values: Vec<String>) -> Result<BTreeMap<String, String>, String> {
    let mut vars = BTreeMap::new();
    for value in values {
        let Some((key, value)) = value.split_once('=') else {
            return Err(format!("--env expects KEY=VALUE, got: {value}"));
        };
        let key = key.trim();
        if key.is_empty() {
            return Err("--env needs a variable name before the `=`".to_string());
        }
        if key == "PATH" {
            return Err("--env cannot set PATH; use --path to add directories to it".to_string());
        }
        vars.insert(key.to_string(), value.trim().to_string());
    }
    Ok(vars)
}

fn parse_secret_attachments(values: Vec<String>) -> Vec<SecretAttachment> {
    values
        .iter()
        .flat_map(|value| value.split(','))
        .filter_map(|token| {
            let token = token.trim();
            if token.is_empty() {
                return None;
            }
            let attachment = match token.split_once('/') {
                Some((project, name)) => SecretAttachment {
                    project: Some(project.trim().to_string()),
                    name: name.trim().to_string(),
                },
                None => SecretAttachment {
                    project: None,
                    name: token.to_string(),
                },
            };
            (!attachment.name.is_empty()).then_some(attachment)
        })
        .collect()
}

/// One run in a cross-agent listing: who ran it, when, and what became of it.
#[derive(Debug, serde::Serialize)]
struct RunRow {
    agent: String,
    run_id: String,
    started_at: u64,
    /// `running`, `waiting`, `failed`, `done`, or `unknown` — the one word every engine's verdict
    /// is flattened to, so a filter works without knowing any of their vocabularies. `waiting`
    /// (ADI-MONO-101) is a turn that ended but is going to move again on its own: a pending await
    /// (a background job is one), a queued message, or an unanswered question — none of that is
    /// `unknown`, which means nobody knows how the run went, not that it hasn't gone yet.
    status: &'static str,
    /// The engine's own word, kept beside `status` because the distinctions are what a reader acts
    /// on: `api_error` and `aborted_tools` are both failures wanting opposite responses.
    #[serde(skip_serializing_if = "Option::is_none")]
    terminal_reason: Option<String>,
    /// Wall clock (ADI-MONO-131): when it was noticed finished minus when it started. See
    /// `active_ms` for how long a model was actually thinking inside that span.
    #[serde(skip_serializing_if = "Option::is_none")]
    duration_ms: Option<u64>,
    /// The engine's own figure — `duration_ms`'s entire meaning before ADI-MONO-131.
    #[serde(skip_serializing_if = "Option::is_none")]
    active_ms: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    cost_micro_usd: Option<u64>,
    message: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    result_head: String,
    /// What a `waiting` row is actually waiting on, each described the way `agents awaits list`
    /// would — empty for every other status (ADI-55). Carried here, not only in a blanket stderr
    /// warning, so a caller reading `--json` alone (the diagnostic ADI-55's own report built by
    /// hand) can see what this host's own `agents runs` already knows.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pending_awaits: Vec<String>,
    /// Whether the await scheduler itself has gone quiet (ADI-55) — when `true` on a `waiting`
    /// row, `pending_awaits` is a promise nothing is currently able to keep, not a normal pause
    /// between polls.
    #[serde(skip_serializing_if = "is_false")]
    scheduler_stalled: bool,
}

#[allow(clippy::trivially_copy_pass_by_ref)]
fn is_false(stalled: &bool) -> bool {
    !*stalled
}

impl RunRow {
    fn of(agent: &str, run: RunInfo, pending_awaits: Vec<String>, scheduler_stalled: bool) -> Self {
        let outcome = run.outcome;
        let waiting = run.state == RunLifecycle::Waiting;
        Self {
            agent: agent.to_string(),
            run_id: run.run_id,
            started_at: run.started_at,
            status: match (run.state, &outcome) {
                (RunLifecycle::Running, _) => "running",
                (RunLifecycle::Waiting, _) => "waiting",
                (RunLifecycle::Finished, Some(o)) if o.is_error => "failed",
                (RunLifecycle::Finished, Some(o)) if o.is_reported() => "done",
                // Stopped, settled, and nothing is actually known about how: a run from before the
                // store kept outcomes, or one whose log held no telemetry to parse. Not `done` —
                // that would be this listing claiming a run worked on the strength of having
                // noticed it stop.
                (RunLifecycle::Finished, _) => "unknown",
            },
            terminal_reason: outcome.as_ref().and_then(|o| o.terminal_reason.clone()),
            duration_ms: outcome.as_ref().and_then(|o| o.duration_ms),
            active_ms: outcome.as_ref().and_then(|o| o.active_ms),
            cost_micro_usd: outcome.as_ref().and_then(|o| o.cost_micro_usd),
            message: title(&run.message),
            result_head: outcome.map(|o| o.result_head).unwrap_or_default(),
            pending_awaits,
            scheduler_stalled: waiting && scheduler_stalled,
        }
    }

    fn print(&self) {
        let reason = self
            .terminal_reason
            .as_deref()
            .filter(|r| *r != self.status)
            .map(|r| format!(" ({r})"))
            .unwrap_or_default();
        println!("{} {}{}", self.agent, self.status, reason);
        println!("  run: {}", self.run_id);
        let mut facts = Vec::new();
        if let Some(ms) = self.duration_ms {
            let active = self
                .active_ms
                .map(|ms| format!(", {:.1}s active", ms as f64 / 1000.0))
                .unwrap_or_default();
            facts.push(format!("{:.1}s{active}", ms as f64 / 1000.0));
        }
        if let Some(micro) = self.cost_micro_usd {
            facts.push(format!("${:.2}", micro as f64 / 1_000_000.0));
        }
        if !facts.is_empty() {
            println!("  {}", facts.join("  "));
        }
        println!("  task: {}", self.message);
        if !self.result_head.is_empty() {
            println!("  said: {}", self.result_head);
        }
        for pending in &self.pending_awaits {
            println!("  pending: {pending}");
        }
        if self.scheduler_stalled {
            println!("  WARNING: the await scheduler is stalled — nothing will wake this run");
        }
    }
}

/// `text`'s first line, cut to `width` characters — a listing shows one line per run.
fn title(text: &str) -> String {
    let line = text.lines().next().unwrap_or_default().trim();
    let mut out: String = line.chars().take(100).collect();
    if out.chars().count() < line.chars().count() {
        out.push('…');
    }
    out
}

/// A `90s` / `30m` / `2h` / `7d` window, in milliseconds.
fn parse_since(text: &str) -> Result<u64, String> {
    let text = text.trim();
    let (digits, unit) = text.split_at(text.len().saturating_sub(1));
    let per = match unit {
        "s" => 1_000,
        "m" => 60 * 1_000,
        "h" => 60 * 60 * 1_000,
        "d" => 24 * 60 * 60 * 1_000,
        _ => return Err(format!("--since wants a unit of s/m/h/d, got {text:?}")),
    };
    digits
        .parse::<u64>()
        .map(|n| n * per)
        .map_err(|_| format!("--since wants a number then s/m/h/d, got {text:?}"))
}

/// The moment, in unix milliseconds.
fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| u64::try_from(d.as_millis()).unwrap_or(u64::MAX))
        .unwrap_or(0)
}

/// Print the roster: one line per agent — star, name, runtime, project.
///
/// Everything else a definition carries (chain, tools, secrets, memory, env, …) is `agents show`'s
/// to print. Repeating it for every agent turned sixty agents into several hundred lines, and the
/// list is for finding an agent, not reading one.
///
/// `total` is the unfiltered count — the summary line says "N of M agents" when a filter narrowed
/// it, and just "N agents" when it didn't, rather than leaving a filtered list looking complete.
fn print_agent_rows(agents: &[StoredAgent], total: usize) {
    let runtimes: Vec<String> = agents
        .iter()
        .map(|agent| agent.manifest.runtime().to_string())
        .collect();
    let name_width = agents
        .iter()
        .map(|a| a.name.chars().count())
        .max()
        .unwrap_or(0);
    let runtime_width = runtimes
        .iter()
        .map(|r| r.chars().count())
        .max()
        .unwrap_or(0);
    for (agent, runtime) in agents.iter().zip(&runtimes) {
        let star = if agent.manifest.starred { '★' } else { ' ' };
        let project = agent.manifest.project.as_deref().unwrap_or_default();
        let row = format!(
            "{star} {:name_width$}  {runtime:runtime_width$}  {project}",
            agent.name
        );
        println!("{}", row.trim_end());
    }
    println!();
    let count = if agents.len() == total {
        format!("{total} agents")
    } else {
        format!("{} of {total} agents", agents.len())
    };
    println!("{count} — `adi-mono agents show <name>` for one agent's details.");
}

/// Print an agent definition in the compact human CLI format.
fn print_agent(agent: &StoredAgent) {
    let arguments = agent
        .manifest
        .typed_arguments::<AgentSummaryArguments>()
        .unwrap_or_default();
    println!(
        "{} — {} [{}]",
        agent.name,
        agent.manifest.runtime(),
        agent.manifest.executor()
    );
    // The chain first, and the manifest's own model only when there is no chain: with one, the
    // model comes from whichever row is answering, and printing a leftover argument beside it would
    // show two answers to "what does this run on".
    if agent.manifest.backends.is_empty() {
        if let Some(model) = arguments.model {
            println!("  model: {model}");
        }
    } else {
        let rows: Vec<&str> = agent
            .manifest
            .backends
            .iter()
            .map(|row| row.backend.as_str())
            .collect();
        println!("  llm: {} (starts on {})", rows.join(" → "), rows[0]);
    }
    if let Some(project) = &agent.manifest.project {
        println!("  project: {project}");
    }
    if !agent.manifest.created_by.is_empty() {
        println!("  created by: {}", agent.manifest.created_by);
    }
    if let Some(tools) = arguments.tools.filter(|tools| !tools.trim().is_empty()) {
        println!("  commands: {tools}");
    }
    if !agent.manifest.bin_tools.is_empty() {
        println!("  tools (.bin): {}", agent.manifest.bin_tools.join(", "));
    }
    if !agent.manifest.mcp.is_empty() {
        println!("  mcp servers: {}", agent.manifest.mcp.join(", "));
    }
    let code: Vec<&str> = [
        (agent.manifest.pycode, "PyCode"),
        (agent.manifest.tscode, "TsCode"),
    ]
    .into_iter()
    .filter_map(|(on, tool)| on.then_some(tool))
    .collect();
    if let Some(language) = agent.manifest.code_only {
        // Said instead of the switches, not beside them: while this is on they decide nothing.
        println!(
            "  code-only: {language} — {} is its one tool, and every other is a function inside it",
            language.tool()
        );
    } else if !code.is_empty() {
        println!("  code tools: {}", code.join(", "));
    }
    if !agent.manifest.adi_reports.is_default() {
        println!("  adi reports: {}", agent.manifest.adi_reports);
    }
    // One line per command rather than a joined list: these are shell commands, and a reader
    // scanning a comma-separated line of them cannot tell a separator from a command's own comma.
    for command in &agent.manifest.prelude {
        println!("  pre-run: {command}");
    }
    if !agent.manifest.secrets.is_empty() {
        let refs: Vec<String> = agent
            .manifest
            .secrets
            .iter()
            .map(|s| match &s.project {
                Some(project) => format!("{project}/{}", s.name),
                None => s.name.clone(),
            })
            .collect();
        println!("  secrets: {}", refs.join(", "));
    }
    if !agent.manifest.knowledge.is_empty() {
        println!("  knowledge: {}", agent.manifest.knowledge.join(", "));
    }
    if agent.manifest.memory {
        println!("  memory: agent:{}/memory", agent.name);
    }
    if agent.manifest.dispatch {
        println!("  dispatch: opted in");
    }
    if !agent.manifest.can_spawn.is_empty() {
        println!("  can spawn: {}", agent.manifest.can_spawn.join(", "));
    }
    if !agent.manifest.path.is_empty() {
        println!("  path: {}", agent.manifest.path.join(", "));
    }
    if !agent.manifest.env.is_empty() {
        // Names only: an agent's env table is ordinary config, but printing values into a terminal
        // (and its scrollback) is not what `agents show` is for.
        let names: Vec<&str> = agent.manifest.env.keys().map(String::as_str).collect();
        println!("  env: {}", names.join(", "));
    }
    if !agent.manifest.tags.is_empty() {
        println!("  tags: {}", agent.manifest.tags.join(", "));
    }
    if agent.manifest.starred {
        println!("  starred");
    }
}

/// Block until `run_id` finishes, print what the agent answered, and exit with the run's own
/// status — the whole of `--wait`.
///
/// The wait is a poll rather than a subscription because a run's ending is a property of a process
/// this one did not spawn: the launch is detached, so there is no child here to wait on, and the
/// store's liveness answer is the same one every other reader uses.
///
/// The exit status is the *agent's*, not this command's: a turn the engine reported as failed exits
/// non-zero, so `adi-mono agents run … --wait && deploy` means what it looks like. A run that
/// answered nothing is a failure too — there is no result to have composed anything out of.
/// Who this `agents run` is being typed by, in the vocabulary of [`adi_agents::launcher`].
///
/// The same three-way answer [`follow_the_run`] already depends on, asked one step earlier: a
/// command run inside an agent's conversation carries it in the environment, so that is an agent's
/// launch. Otherwise it comes down to whether anybody is there — a terminal means a person typed
/// this, and no terminal means a trigger, a cron or a script did, with nobody to call it theirs.
fn launched_by() -> String {
    use std::io::IsTerminal as _;

    launcher::by_caller().unwrap_or_else(|| {
        if std::io::stdin().is_terminal() {
            launcher::format_human(None, Some(&adi_mesh::node::nickname()))
        } else {
            launcher::AUTOMATION.to_string()
        }
    })
}

/// Who `agents save` is being typed by, for a definition's `created_by` — simpler than
/// [`launched_by`] beside it, and deliberately so: a launch distinguishes a person from an
/// unattended script (`AUTOMATION`), but nothing here ever runs unattended enough to need that
/// distinction, so the CLI with no `$ADI_AGENT` is always a person saving a definition by hand.
fn created_by_for_save() -> String {
    launcher::by_caller()
        .unwrap_or_else(|| launcher::format_human(None, Some(&adi_mesh::node::nickname())))
}

/// The wake that reports a launched run back to whoever launched it.
///
/// This is the whole of "starting an agent is not a dead end". Before it, a run that launched
/// another had two ways to learn how it went, and both were bad: block the turn on `--wait` and pay
/// for the whole of somebody else's work with its own, or let the turn end and remember to come back
/// and poll — which nothing made it do, so mostly it didn't. Here the launch answers with a wake
/// already registered, and the turn is free to end.
///
/// Four events, not one (ADI-MONO-101, ADI-MONO-129): the run finishing for real, the run choosing
/// to hand back an interim report on purpose (the `Report` tool), the run stopping to ask a person
/// something, or a turn ending and leaving the run waiting on something of its own rather than
/// really finished. A launcher that only heard the first would sit silent through the rest — and,
/// for the last one, would never hear at all: before ADI-MONO-129 nothing told it a run had ended a
/// turn still parked on a pending await, so a run stuck on one that was never going to fire (a dead
/// background job, most often) left its launcher waiting right along with it. The event name carried
/// in the wake says which of the four it was — [`crate::awaits::on_event`] hands it over verbatim —
/// and its payload carries the rest.
///
/// The `when` filter is what makes each one a wake rather than a false alarm: all four of these
/// event names are published for every run on the machine, and the launcher wants exactly the one
/// it started. `run_id` is spelled the same way across all four payloads for exactly this reason —
/// see `AgentQuestionAsked::run_id` in `adi-agents`.
///
/// `baseline_seq` is the event log's position read before `store.launch` was ever called
/// (ADI-MONO-216): a run quick enough to finish in the gap between that launch and this wake
/// landing in the store must still have its own finish event count as happening after the wait
/// began, not read as something that already happened before anyone asked.
fn follow_the_run(
    store: &Agents,
    agent: &str,
    run_id: &str,
    message: &str,
    baseline_seq: u64,
) -> Option<String> {
    let who = awaits::caller()?;
    let pending = awaits::Awaits::with_config(store.config().clone());
    Some(awaits::follow_up(
        &pending,
        &who,
        &awaits::Request {
            baseline_seq: Some(baseline_seq),
            note: format!(
                "You started agent {agent} (run {run_id}) with:\n\n{message}\n\nThis wake fires on \
                 any of four things: the run finishing for real, the run sending you an interim \
                 report on purpose (`adi.agents.run.reported`), the run stopping to ask a person \
                 something (`adi.agents.question.asked`), or a turn ending with the run still waiting \
                 on something of its own (`adi.agents.run.idle` — a pending await most often, and the \
                 payload names which). The event name above this note says which one happened, and \
                 its payload carries the rest. On a question, relay it to whoever needs to answer it \
                 — `adi-mono agents answer {agent} {run_id} <reply>...` — rather than answering it \
                 yourself. On an idle turn, look at what it is waiting on before deciding whether to \
                 leave it be. `adi-mono agents runs --agent {agent}` has the full picture either way."
            ),
            events: vec![
                AgentRunFinished::NAME.to_string(),
                AgentRunReported::NAME.to_string(),
                AgentQuestionAsked::NAME.to_string(),
                AgentRunIdle::NAME.to_string(),
            ],
            when: [
                ("agent".to_string(), agent.to_string()),
                ("run_id".to_string(), run_id.to_string()),
            ]
            .into_iter()
            .collect(),
            ..awaits::Request::default()
        },
    ))
}

/// Forward `agents run` to `$ADI_LEASE_URL/api/agents/run` with `X-Adi-Lease: $ADI_LEASE`
/// (ADI-MONO-182 P3.3) — the body `run_agent_leased` expects, in
/// `RunAgent`'s own field names. `adi-app` ignores whatever `launched_by` this sends (it derives
/// the real caller from the capability itself, P3.2), so nothing here bothers naming one.
///
/// `--wait` and the follow-up wake both work unmodified once the run exists, because both key
/// their polling on `run_id` alone, real from the moment `adi-app`'s own session is created, and
/// read the *same* `sessions.db` this process does — the same claim the design makes for them
/// (§11: "the CLI prints the answer exactly as it prints a local launch today, and
/// `follow_the_run` registers the wake locally as before").
///
/// How the CLI behaves after a leased launch succeeds.
#[derive(Clone, Copy)]
enum LeasedFollow {
    Wait,
    Await,
    Detach,
}

/// Parameters for launching an agent through a leased capability against `adi-app`.
struct LeasedRunArgs<'a> {
    lease_url: &'a str,
    capability: &'a str,
    name: &'a str,
    message: &'a str,
    dir: Option<&'a str>,
    force: bool,
    pre_run: &'a [String],
    overrides: Option<&'a RunOverrides>,
    no_task_given: bool,
    follow: LeasedFollow,
}

/// Refuses, rather than falling back to an in-process launch, the moment anything about reaching
/// `adi-app` goes wrong — an unreachable app, a non-2xx answer, or an answer that isn't JSON —
/// settling §15 Q3 as the body already does: moving credentials without `adi-app` ever seeing the
/// launch is the one thing this must never do.
fn run_leased(store: &Agents, args: &LeasedRunArgs<'_>) -> Result<(), String> {
    let LeasedRunArgs {
        lease_url,
        capability,
        name,
        message,
        dir,
        force,
        pre_run,
        overrides,
        no_task_given,
        follow,
    } = *args;
    let mut body = serde_json::json!({ "name": name, "message": message, "force": force });
    if let Some(dir) = dir {
        body["working_dir"] = serde_json::Value::String(dir.to_string());
    }
    if !pre_run.is_empty() {
        body["pre_run"] = serde_json::json!(pre_run);
    }
    if let Some(overrides) = overrides {
        body["overrides"] = serde_json::to_value(overrides).map_err(|e| e.to_string())?;
    }

    // Captured before the request is even sent (ADI-MONO-216), the same reasoning the local
    // launch above uses: `adi-app` shares this store's own event log, so a run quick enough to
    // finish before the response (let alone before `follow_the_run` below) still publishes after
    // this point.
    let baseline_seq = awaits::Awaits::with_config(store.config().clone()).event_head();
    let client = adi_mesh::node_api::gateway_client(crate::secrets::NODE_TIMEOUT)
        .map_err(|e| e.to_string())?;
    let response = client
        .post(format!("{lease_url}/api/agents/run"))
        .header("X-Adi-Lease", capability)
        .json(&body)
        .send()
        .map_err(|e| format!("reaching adi-app at {lease_url}: {e} — is it running?"))?;
    let status = response.status();
    let text = response
        .text()
        .map_err(|e| format!("reading adi-app's answer: {e}"))?;
    let answer: serde_json::Value = serde_json::from_str(&text)
        .map_err(|e| format!("adi-app answered something that is not JSON: {e}"))?;
    if !status.is_success() {
        let msg = answer["error"].as_str().unwrap_or(&text);
        return Err(format!("adi-app: {msg}"));
    }

    if no_task_given {
        eprintln!(
            "no task given — sent the placeholder task \"run\"; pass one as \
             `adi-mono agents run {name} \"<task>\"` or `-m`"
        );
    }
    let run_id = answer["run_id"].as_str().unwrap_or_default();
    if run_id.is_empty() {
        // A pty launch: no run to follow or wait on, same as a local one.
        if matches!(follow, LeasedFollow::Wait) {
            return Err(
                "--wait needs a run that ends; a pty agent opens a pane instead".to_string(),
            );
        }
        println!("{}", answer["message"].as_str().unwrap_or_default());
        return Ok(());
    }
    if matches!(follow, LeasedFollow::Wait) {
        return await_run(store, name, run_id);
    }
    println!("Started agent {name} through its lease at {lease_url}.");
    println!("  run:     {run_id}");
    if matches!(follow, LeasedFollow::Await)
        && let Some(note) = follow_the_run(store, name, run_id, message, baseline_seq)
    {
        println!();
        println!("{note}");
    }
    Ok(())
}

/// Dispatch an `agents awaits` subcommand over one conversation's pending wakes.
fn run_awaits(store: &Agents, command: AwaitsCommand) -> Result<(), String> {
    let pending = awaits::Awaits::with_config(store.config().clone());
    match command {
        AwaitsCommand::List {
            agent,
            session,
            history,
            json,
        } => {
            let (agent, conv) = awaits_address(agent, session)?;
            let held = pending.for_conversation(&agent, &conv);
            let retired = history.then(|| pending.retired_for_conversation(&agent, &conv));
            // A list of what is pending means nothing without knowing that something is firing
            // it: the store lists awaits exactly the same whether or not they can ever fire.
            let scheduler = pending.scheduler();
            let now = adi_config::now_unix();
            if json {
                #[derive(serde::Serialize)]
                struct Listed<'a> {
                    pending: &'a [awaits::Await],
                    #[serde(skip_serializing_if = "Option::is_none")]
                    retired: Option<&'a Vec<awaits::Retired>>,
                    scheduler: Liveness,
                }
                #[derive(serde::Serialize)]
                struct Liveness {
                    #[serde(flatten)]
                    heartbeat: awaits::Scheduler,
                    seconds_ago: Option<u64>,
                    stalled: bool,
                }
                print_json(&Listed {
                    pending: &held,
                    retired: retired.as_ref(),
                    scheduler: Liveness {
                        heartbeat: scheduler,
                        seconds_ago: scheduler.age(now),
                        stalled: scheduler.stalled(now),
                    },
                });
            } else if held.is_empty() {
                println!("{agent}/{conv} is waiting on nothing.");
            } else {
                for a in &held {
                    print_await(a, now);
                }
            }
            if !json {
                let said = scheduler.describe(now);
                if scheduler.stalled(now) {
                    println!("WARNING: {said}.");
                } else {
                    println!("({said}.)");
                }
            }
            if !json && let Some(retired) = &retired {
                if retired.is_empty() {
                    println!("Nothing retired without waking you.");
                } else {
                    println!("Retired without waking you:");
                    for r in retired {
                        println!("{}  {}", r.id, title(&r.reason));
                    }
                }
            }
        }
        AwaitsCommand::Ignore {
            ids,
            agent,
            session,
        } => {
            let (agent, conv) = awaits_address(agent, session)?;
            // Every id is attempted before anything is refused: somebody dropping three has decided
            // they want none of them, and leaving two registered because the first was already
            // spent is not what they asked for.
            let mut refused = Vec::new();
            for id in &ids {
                match awaits::ignore(&pending, &agent, &conv, id) {
                    Ok(gone) => {
                        println!("Dropped {} — it was waiting {}.", gone.id, gone.describe());
                    }
                    Err(e) => refused.push(e.to_string()),
                }
            }
            if !refused.is_empty() {
                return Err(refused.join("\n"));
            }
        }
        AwaitsCommand::Update {
            id,
            note,
            events,
            when,
            after,
            every,
            check,
            expires_in,
            agent,
            session,
        } => {
            // Every field but `id` is optional, so clap accepts a call naming none of them — and
            // `awaits::update` resets `fails`/`broken`/`last_check` unconditionally, so that would
            // be a real mutation, not just a misleading message.
            if awaits_update_names_nothing(
                note.as_deref(),
                &events,
                &when,
                after,
                every,
                check.as_deref(),
                expires_in,
            ) {
                return Err(
                    "update needs at least one of --note, --event, --when, --after, --every, \
                     --check, --expires-in"
                        .to_string(),
                );
            }
            let (agent, conv) = awaits_address(agent, session)?;
            let change = awaits::Change {
                note,
                events: stated(events, |patterns| patterns),
                when: if when.is_empty() {
                    None
                } else {
                    Some(parse_when(&when)?)
                },
                after_seconds: after,
                every_seconds: every,
                check,
                expires_in_seconds: expires_in,
            };
            let changed =
                awaits::update(&pending, &agent, &conv, &id, &change).map_err(|e| e.to_string())?;
            println!("Await {} now wakes you {}.", changed.id, changed.describe());
        }
    }
    Ok(())
}

/// Whether an `awaits update` call named not one field to change — the hole that let it succeed
/// as a no-op (ADI-56; see the same check in `knowledge::edit_names_nothing`).
#[allow(clippy::too_many_arguments)]
fn awaits_update_names_nothing(
    note: Option<&str>,
    events: &[String],
    when: &[String],
    after: Option<u64>,
    every: Option<u64>,
    check: Option<&str>,
    expires_in: Option<u64>,
) -> bool {
    note.is_none()
        && events.is_empty()
        && when.is_empty()
        && after.is_none()
        && every.is_none()
        && check.is_none()
        && expires_in.is_none()
}

/// The conversation a wake belongs to: what was named, or what the environment says.
///
/// Same fallback the goals CLI uses and for the same reason — a run acts on its own awaits by naming
/// nothing, because `ADI_AGENT` and `ADI_RUN_ID` are already in the environment of every command a
/// turn runs.
fn awaits_address(
    agent: Option<String>,
    session: Option<String>,
) -> Result<(String, String), String> {
    let from_run = awaits::caller();
    let named = |value: Option<String>| value.filter(|v| !v.trim().is_empty());
    let agent = named(agent)
        .or_else(|| from_run.as_ref().map(|c| c.agent.clone()))
        .ok_or_else(|| {
            "no agent: pass --agent, or run this from inside a turn where $ADI_AGENT is set"
                .to_string()
        })?;
    let conv = named(session)
        .or_else(|| from_run.as_ref().map(|c| c.conv.clone()))
        .ok_or_else(|| {
            "no conversation: pass --session, or run this from inside a turn where $ADI_RUN_ID is \
             set"
            .to_string()
        })?;
    Ok((agent, conv))
}

/// `FIELD=VALUE` pairs as the payload filter they stand for.
fn parse_when(values: &[String]) -> Result<BTreeMap<String, String>, String> {
    let mut fields = BTreeMap::new();
    for value in values {
        let Some((field, want)) = value.split_once('=') else {
            return Err(format!("--when expects FIELD=VALUE, got: {value}"));
        };
        let field = field.trim();
        if field.is_empty() {
            return Err("--when needs a payload field name before the `=`".to_string());
        }
        fields.insert(field.to_string(), want.trim().to_string());
    }
    Ok(fields)
}

fn print_await(a: &awaits::Await, now: u64) {
    println!("{}  waking {}", a.id, a.describe());
    if !a.note.trim().is_empty() {
        println!("    note:  {}", title(&a.note));
    }
    if let Some(check) = a.check.as_deref() {
        println!("    check: {}", title(check));
    }
    if let Some(last) = &a.last_check {
        let times = match a.fails {
            0 | 1 => String::new(),
            n => format!(", {n} times in a row"),
        };
        println!(
            "    not yet{times} — last asked {} ago: {}",
            awaits::duration_words(now.saturating_sub(last.at)),
            title(&last.verdict())
        );
    }
}

fn await_run(store: &Agents, name: &str, run_id: &str) -> Result<(), String> {
    /// Long enough that a multi-minute run costs a handful of store reads, short enough that a
    /// quick one is not held up by the polling itself.
    const LOOK_EVERY: std::time::Duration = std::time::Duration::from_millis(500);

    let agent = store
        .get(name)
        .map_err(|e: AgentsError| e.to_string())?
        .ok_or_else(|| format!("no agent named {name}"))?;

    while store.peek_run(&agent, run_id).running {
        std::thread::sleep(LOOK_EVERY);
    }

    // The answer is the last thing the agent said, which is what a caller composing on this wants —
    // not the log, which carries the engine's own event stream around it.
    let answer = store
        .transcript(&agent, run_id)
        .into_iter()
        .rfind(|turn| turn.role == "assistant");

    match answer {
        Some(turn) => {
            let text = turn.text.trim();
            if !text.is_empty() {
                println!("{text}");
            }
            // `is_error` is the engine's own verdict on the turn, so a run that failed says so in
            // the only way a shell reads.
            if turn.metrics.as_ref().is_some_and(|m| m.is_error) || text.is_empty() {
                std::process::exit(1);
            }
            Ok(())
        }
        None => Err(format!("run {run_id} finished without answering")),
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use clap::Parser as _;

    use super::*;

    /// A parser for this group alone, so a test states argv the way a user types it without
    /// carrying the whole top-level CLI's required arguments.
    #[derive(Debug, clap::Parser)]
    struct Harness {
        #[command(subcommand)]
        command: AgentsCommand,
    }

    fn parse(args: &[&str]) -> AgentsCommand {
        Harness::try_parse_from(std::iter::once("agents").chain(args.iter().copied()))
            .expect("parses")
            .command
    }

    /// ADI-MONO-140: `agents list` takes an optional substring filter positionally, plus
    /// `--project` and `--tag`, all three independent of one another.
    #[test]
    fn list_accepts_a_name_filter_project_and_tag() {
        let AgentsCommand::List {
            filter,
            project,
            tag,
            ..
        } = parse(&["list", "research"])
        else {
            panic!("expected list");
        };
        assert_eq!(filter.as_deref(), Some("research"));
        assert_eq!(project, None);
        assert_eq!(tag, None);

        let AgentsCommand::List {
            filter,
            project,
            tag,
            ..
        } = parse(&["list", "--project", "acme", "--tag", "ops"])
        else {
            panic!("expected list");
        };
        assert_eq!(filter, None);
        assert_eq!(project.as_deref(), Some("acme"));
        assert_eq!(tag.as_deref(), Some("ops"));
    }

    /// ADI-MONO-132: `adi-mono agents runs frontend-2` reads naturally and now parses — the
    /// positional and `--agent` both land on the same filter, and asking for both at once is
    /// refused rather than silently picking one.
    #[test]
    fn runs_accepts_the_agent_name_positionally_or_as_a_flag() {
        let AgentsCommand::Runs {
            agent, agent_flag, ..
        } = parse(&["runs", "frontend-2"])
        else {
            panic!("expected runs");
        };
        assert_eq!(agent.as_deref(), Some("frontend-2"));
        assert_eq!(agent_flag, None);

        let AgentsCommand::Runs {
            agent, agent_flag, ..
        } = parse(&["runs", "--agent", "frontend-2"])
        else {
            panic!("expected runs");
        };
        assert_eq!(agent, None);
        assert_eq!(agent_flag.as_deref(), Some("frontend-2"));

        assert!(
            Harness::try_parse_from(["agents", "runs", "one", "--agent", "two"]).is_err(),
            "naming it twice is a mistake worth refusing, not guessing between"
        );
    }

    /// ADI-MONO-140: `adi-mono agents run <name> "<task>"` is accepted, `-m`/`--message` keeps
    /// working for whatever already writes it that way, and giving both is a mistake worth
    /// refusing rather than silently picking one — the opposite of today's parse-and-ignore,
    /// which lets `-m` default to the literal word "run" with nothing said about it.
    #[test]
    fn run_accepts_the_task_positionally_or_as_a_flag() {
        let AgentsCommand::Run { task, message, .. } = parse(&["run", "frontend-2", "do it"])
        else {
            panic!("expected run");
        };
        assert_eq!(task.as_deref(), Some("do it"));
        assert_eq!(message, None);

        let AgentsCommand::Run { task, message, .. } = parse(&["run", "frontend-2", "-m", "do it"])
        else {
            panic!("expected run");
        };
        assert_eq!(task, None);
        assert_eq!(message.as_deref(), Some("do it"));

        let AgentsCommand::Run { task, message, .. } = parse(&["run", "frontend-2"]) else {
            panic!("expected run");
        };
        assert_eq!(task, None);
        assert_eq!(message, None);

        assert!(
            Harness::try_parse_from(["agents", "run", "frontend-2", "one", "-m", "two"]).is_err(),
            "giving both the positional task and -m is a mistake worth refusing, not guessing \
             between"
        );
    }

    /// ADI-56: a call naming no field at all parses (every field but `id` on `awaits update` is
    /// optional), but must not be mistaken for an update that actually changed something.
    #[test]
    fn awaits_update_naming_no_field_is_recognized_as_empty() {
        let AgentsCommand::Awaits { command } = parse(&["awaits", "update", "wk_1"]) else {
            panic!("expected awaits");
        };
        let AwaitsCommand::Update {
            note,
            events,
            when,
            after,
            every,
            check,
            expires_in,
            ..
        } = command
        else {
            panic!("expected update");
        };
        assert!(awaits_update_names_nothing(
            note.as_deref(),
            &events,
            &when,
            after,
            every,
            check.as_deref(),
            expires_in
        ));

        let AgentsCommand::Awaits { command } =
            parse(&["awaits", "update", "wk_1", "--note", "new note"])
        else {
            panic!("expected awaits");
        };
        let AwaitsCommand::Update {
            note,
            events,
            when,
            after,
            every,
            check,
            expires_in,
            ..
        } = command
        else {
            panic!("expected update");
        };
        assert!(!awaits_update_names_nothing(
            note.as_deref(),
            &events,
            &when,
            after,
            every,
            check.as_deref(),
            expires_in
        ));
    }

    /// ADI-MONO-182 P3.3, settling §15 Q3: when `adi-app` can't be reached, `run_leased` refuses
    /// rather than falling back to an in-process launch on the server's own values — tested
    /// against a port deliberately bound to nothing and immediately dropped, the same way
    /// `secrets::local_leases_at_an_unreachable_port_names_it_in_the_error` proves the parallel
    /// case for `secrets leases`.
    #[test]
    fn run_leased_refuses_rather_than_falling_back_when_adi_app_is_unreachable() {
        let port = std::net::TcpListener::bind("127.0.0.1:0")
            .expect("bind an ephemeral port")
            .local_addr()
            .expect("read it back")
            .port();
        let store = Agents::with_config(adi_config::Config::with_root(std::env::temp_dir().join(
            format!(
                "adi-cli-run-leased-unreachable-{}-{:?}",
                std::process::id(),
                std::thread::current().id(),
            ),
        )));
        let err = run_leased(
            &store,
            &LeasedRunArgs {
                lease_url: &format!("http://127.0.0.1:{port}"),
                capability: "whatever-capability",
                name: "solver",
                message: "go",
                dir: None,
                force: false,
                pre_run: &[],
                overrides: None,
                no_task_given: false,
                follow: LeasedFollow::Detach,
            },
        )
        .expect_err("nothing listens there any more");
        assert!(err.contains("adi-app"), "{err}");
    }

    /// `$ADI_AGENT` set (a turn) records `agent:<name>`; unset (a person at a terminal, or a script)
    /// records `human` — the simpler of the two rules `created_by_for_save` exists to state, next to
    /// `launched_by` which also weighs whether anyone is watching.
    #[test]
    fn created_by_for_save_reads_the_caller_a_turn_carries() {
        // SAFETY: this is the one test in this process that touches `ADI_AGENT` / `ADI_RUN_ID`.
        let agent = std::env::var("ADI_AGENT").ok();
        let conv = std::env::var("ADI_RUN_ID").ok();
        #[allow(unsafe_code)]
        unsafe {
            std::env::set_var("ADI_AGENT", "reviewer");
            std::env::set_var("ADI_RUN_ID", "conv-1");
        }
        assert_eq!(created_by_for_save(), "agent:reviewer");

        #[allow(unsafe_code)]
        unsafe {
            std::env::remove_var("ADI_AGENT");
            std::env::remove_var("ADI_RUN_ID");
        }
        assert!(launcher::is_human(&created_by_for_save()));
        assert!(launcher::human_machine(&created_by_for_save()).is_some());

        #[allow(unsafe_code)]
        unsafe {
            match agent {
                Some(v) => std::env::set_var("ADI_AGENT", v),
                None => std::env::remove_var("ADI_AGENT"),
            }
            match conv {
                Some(v) => std::env::set_var("ADI_RUN_ID", v),
                None => std::env::remove_var("ADI_RUN_ID"),
            }
        }
    }

    /// The rule, in the three shapes it comes in. A save is a patch: what the caller did not
    /// mention must survive it.
    #[test]
    fn an_unmentioned_field_survives_the_save() {
        let stored = || Some(vec!["bugbounty".to_string(), "v2".to_string()]);

        // Unmentioned — clap hands back an empty Vec, which must not read as "empty it".
        assert_eq!(
            kept(false, stated(vec![], clean_tags), stored()),
            vec!["bugbounty", "v2"]
        );
        // Stated wins.
        assert_eq!(
            kept(false, stated(vec!["one".into()], clean_tags), stored()),
            vec!["one"]
        );
        // `--no-…` is the only way to actually clear it.
        assert!(
            kept::<Vec<String>>(true, stated(vec!["one".into()], clean_tags), stored()).is_empty()
        );
        // Nothing stated and nothing stored is empty, not a panic.
        assert!(kept::<Vec<String>>(false, stated(vec![], clean_tags), None).is_empty());
    }

    /// Whether the test called `name` may run its body here: in a process with a home of its own.
    ///
    /// A command opens the store under `$HOME`, which belongs to the whole process, and a test must
    /// not reach the developer's. So the test is started again, alone and with a new home, and the
    /// answer is `true` there. Here it is `false`, once that run has passed.
    pub(crate) fn in_a_home_of_its_own(name: &str) -> bool {
        const ALONE: &str = "ADI_CLI_TEST_ALONE";
        if std::env::var_os(ALONE).is_some() {
            return true;
        }
        let home = std::env::temp_dir().join(format!(
            "adi-cli-home-{}-{:?}",
            std::process::id(),
            std::thread::current().id()
        ));
        let _ = std::fs::remove_dir_all(&home);
        std::fs::create_dir_all(&home).expect("a temp home");
        let ran = std::process::Command::new(std::env::current_exe().expect("this binary"))
            .args(["--exact", name])
            .env(ALONE, "1")
            .env("HOME", &home)
            // An absolute one, from the developer's shell, would lead out of that home.
            .env("ADI_DIR", ".adi")
            .output();
        let _ = std::fs::remove_dir_all(&home);
        let ran = ran.expect("the test starts again");
        let said = String::from_utf8_lossy(&ran.stdout);
        // The count too: a name that matches no test is a success with none run.
        assert!(ran.status.success() && said.contains("1 passed"), "{said}");
        false
    }

    /// An agent that cannot be read is not an agent that is not there. A save that takes the one
    /// for the other writes every field it was given no flag for as its default, the prompt
    /// included.
    #[test]
    fn a_save_is_refused_while_the_agent_cannot_be_read() {
        if !in_a_home_of_its_own("agents::tests::a_save_is_refused_while_the_agent_cannot_be_read")
        {
            return;
        }
        let save =
            |flags: &[&str]| run_agents(Adi, parse(&[&["save", "solver"][..], flags].concat()));
        let store = Adi.agents();
        let backends = LlmBackends::with_config(store.config().clone());
        let zai = adi_core::llm::LlmBackendManifest {
            runtime: Backend::HarnessAdi,
            ..Default::default()
        };
        backends.save("zai", zai).expect("save a backend");
        save(&["--llm", "zai", "--system-prompt", "Solve it."]).expect("a new agent");
        let definition =
            || std::fs::read_to_string(store.dir().join("solver.toml")).expect("its definition");
        let written = definition();

        // Not in the backend it runs on: the read of an agent that has a chain goes through all of
        // them.
        std::fs::write(backends.dir().join("spare.toml"), "runtime = harness:adi\n")
            .expect("leave a typo");
        let refused = save(&["--llm", "zai", "--tool", "sys-tasks"]).expect_err("unreadable");
        assert!(refused.contains("spare.toml"), "{refused}");
        assert_eq!(definition(), written);
    }

    /// ADI-57: `disallowed_tools` used to be refused outright ("not a recognised argument for any
    /// of this agent's runtimes"); it is now a recognised Claude-engine argument and round-trips
    /// to the stored definition like any other.
    #[test]
    fn disallowed_tools_is_a_recognised_argument_and_round_trips() {
        if !in_a_home_of_its_own(
            "agents::tests::disallowed_tools_is_a_recognised_argument_and_round_trips",
        ) {
            return;
        }
        let save =
            |flags: &[&str]| run_agents(Adi, parse(&[&["save", "watcher"][..], flags].concat()));
        save(&[
            "--backend",
            "harness:claude-sdk",
            "--argument",
            "allowed_tools=Bash",
            "--argument",
            "disallowed_tools=mcp__adi__Ask,mcp__adi__McpAuth",
        ])
        .expect("disallowed_tools is a recognised argument");

        let store = Adi.agents();
        let agent = store.get("watcher").expect("read").expect("saved");
        assert_eq!(
            agent
                .manifest
                .arguments
                .get("disallowed_tools")
                .and_then(|v| v.as_str()),
            Some("mcp__adi__Ask,mcp__adi__McpAuth")
        );
    }

    /// The other half of ADI-57: naming an `mcp__…` tool in `allowed_tools` is still accepted (so
    /// an existing agent's definition never breaks), but a caller doing it now gets a warning
    /// pointing at `disallowed_tools` instead of silence, and one naming only built-ins sees
    /// nothing at all.
    #[test]
    fn mcp_names_in_allowed_tools_warn_and_plain_ones_dont() {
        let mut arguments = BTreeMap::new();
        arguments.insert(
            "allowed_tools".to_string(),
            serde_json::json!("Bash,mcp__adi__Ask"),
        );
        let warning = mcp_in_allowed_tools_warning(&arguments).expect("mcp__ names warn");
        assert!(warning.contains("mcp__adi__Ask"), "{warning}");
        assert!(warning.contains("disallowed_tools"), "{warning}");

        arguments.insert(
            "allowed_tools".to_string(),
            serde_json::json!("Read Edit Write Glob Grep"),
        );
        assert!(
            mcp_in_allowed_tools_warning(&arguments).is_none(),
            "an agent naming only built-ins still gets the full MCP set and no warning"
        );

        assert!(mcp_in_allowed_tools_warning(&BTreeMap::new()).is_none());
    }

    /// A project decides which database, secrets, and knowledge an agent's runs reach. Dropping it
    /// on an unrelated save moved 62 agents at once; the inner `Option` is the agent's own
    /// "global", the outer is "was it mentioned".
    #[test]
    fn a_project_is_not_lost_by_a_save_that_never_mentions_it() {
        let filed = || Some(Some("bugbounty".to_string()));
        assert_eq!(kept(false, None, filed()), Some("bugbounty".to_string()));
        assert_eq!(
            kept(false, Some(Some("other".to_string())), filed()),
            Some("other".to_string())
        );
        assert_eq!(
            kept::<Option<String>>(true, None, filed()),
            None,
            "--no-project makes it global"
        );
        // An agent that was already global stays global rather than becoming a phantom project.
        assert_eq!(kept::<Option<String>>(false, None, Some(None)), None);
    }

    /// A bare `bool` has no "unmentioned" value of its own, so the pair of flags carries it. This
    /// is what `--starred`, `--unattended`, `--memory`, `--pycode` and `--tscode` all now share.
    #[test]
    fn a_boolean_needs_both_flags_to_mean_anything() {
        assert!(flag(true, false, false), "--x turns it on");
        assert!(!flag(false, true, true), "--no-x turns it off");
        assert!(flag(false, false, true), "neither keeps it on");
        assert!(!flag(false, false, false), "neither keeps it off");
    }
}
