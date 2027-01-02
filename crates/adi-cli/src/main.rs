//! adi-mono — the adi platform CLI: a thin argv adapter over `adi-core`'s command
//! surface where every subcommand maps 1:1 to a method call, so the GUI can trigger
//! platform actions by running this binary.

mod agents;
mod analytics;
mod channels;
mod db;
mod dns;
mod embeddings;
mod escalations;
mod events;
mod facts;
mod format;
mod goals;
mod indexer;
mod knowledge;
mod llm;
mod llm_help;
mod logs;
mod marketplace;
mod mcp;
mod mesh;
mod projects;
mod qr;
mod reader;
mod secrets;
mod sessions;
mod tasks;
mod tools;
mod triggers;
mod update;
mod workflows;

use adi_core::{Adi, Service, VERSION};
use clap::{Parser, Subcommand};

use crate::agents::{AgentsCommand, run_agents};
use crate::analytics::{AnalyticsCommand, run_analytics};
use crate::channels::{ChannelsCommand, run_channels};
use crate::db::{DbCommand, run_db};
use crate::dns::DnsCommand;
use crate::embeddings::{EmbeddingsCommand, run_embeddings};
use crate::escalations::{EscalationsCommand, run_escalations};
use crate::events::{EventsCommand, run_events};
use crate::facts::{FactsCommand, run_facts};
use crate::format::{print_bun, print_json, print_report, print_service};
use crate::goals::{GoalsCommand, run_goals};
use crate::indexer::{IndexerCommand, run_indexer};
use crate::knowledge::{KnowledgeCliError, KnowledgeCommand, run_knowledge};
use crate::llm::{LlmCommand, run_llm};
use crate::marketplace::{MarketplaceCommand, run_marketplace};
use crate::mcp::run_mcp;
use crate::mesh::{MeshCommand, run_mesh};
use crate::projects::{ProjectsCommand, run_projects};
use crate::secrets::{SecretsCommand, run_secrets};
use crate::sessions::{SessionsCommand, run_sessions};
use crate::tasks::{TasksCommand, run_tasks};
use crate::tools::{ToolsCommand, run_tools};
use crate::triggers::{TriggersCommand, run_triggers};
use crate::update::{UpdateCommand, run_update};
use crate::workflows::{WorkflowsCommand, run_workflows};

#[derive(Debug, Parser)]
// `version = VERSION`, not clap's default `version`: the default is CARGO_PKG_VERSION, which
// stays at the workspace floor and would report an older number than the bundle it ships in.
#[command(name = "adi-mono", about = "Control the adi platform.", version = VERSION)]
struct Cli {
    /// Which install to act on: `release` (the default), `dev`, or any other flavour id.
    ///
    /// Equivalent to `ADI_FLAVOR`, and composes with the per-field `ADI_*` overrides the same
    /// way. Without it every command addresses the real install — which is the right default,
    /// and the reason it is spelled out rather than inferred from anything.
    #[arg(long, global = true, value_name = "ID")]
    flavor: Option<String>,

    #[command(subcommand)]
    command: Command,
}

#[derive(Debug, Subcommand)]
enum Command {
    /// Print the resolved flavour — which install this invocation would act on.
    ///
    /// `--env` emits shell-quoted assignments, which is how the macOS build learns the app
    /// name and bundle id: the presets then have exactly one definition, in Rust, instead of
    /// a second copy in a build script that nothing keeps in step.
    Flavor {
        #[arg(long)]
        json: bool,
        #[arg(long, conflicts_with = "json")]
        env: bool,
    },
    /// Bring every service up if not already running (the launch-time bootstrap; never
    /// restarts a running service). Safe to run on every app launch.
    Up,
    /// Enable every adi service.
    Enable,
    /// Disable every adi service.
    Disable,
    /// Show live status across all services.
    Status {
        /// Emit machine-readable JSON (what the GUI polls).
        #[arg(long)]
        json: bool,
    },
    /// Bounce every running service except DNS and the updater, so a supervisor picks each one
    /// back up from whatever is on disk right now — see [`adi_core::Adi::restart`]. This is what
    /// the panel's own System page hands to a detached process rather than calling in-process: it
    /// may be restarting the very service this CLI was run from.
    Restart {
        /// Emit machine-readable JSON.
        #[arg(long)]
        json: bool,
    },
    /// Make sure `bun` — the runtime every dashboard is served by — is installed.
    ///
    /// `up` and `enable` already do this; the verb exists so it can be asked for on its own,
    /// and so a machine whose dashboards do not start can be told why in one line. An existing
    /// bun is reported and left exactly as it is.
    Bun {
        /// Emit machine-readable JSON.
        #[arg(long)]
        json: bool,
    },
    /// DNS resolver commands.
    Dns {
        #[command(subcommand)]
        command: DnsCommand,
    },
    /// Project registry commands (metadata under ~/.adi/mono/projects).
    Projects {
        #[command(subcommand)]
        command: ProjectsCommand,
    },
    /// Task tree commands.
    Tasks {
        #[command(subcommand)]
        command: TasksCommand,
    },
    /// Tool commands: user CLIs (sh/ts) created in-store or linked by path, run by agents.
    Tools {
        #[command(subcommand)]
        command: ToolsCommand,
    },
    /// Secret commands: encrypted global / per-project key-values, injected into runs.
    Secrets {
        #[command(subcommand)]
        command: SecretsCommand,
    },
    /// Database commands: run SQL against the shared SQLite store (global or per-project).
    Db {
        #[command(subcommand)]
        command: DbCommand,
    },
    /// Agent definition commands.
    Agents {
        #[command(subcommand)]
        command: AgentsCommand,
    },
    /// LLM backend commands: the registry of ways to answer a turn, the shared record of which
    /// ones are spent, and the prober that finds out they are back. An agent lists these in order
    /// (`agents save --backend <id>`) instead of carrying model settings of its own.
    Llm {
        #[command(subcommand)]
        command: LlmCommand,
    },
    /// Embedding backend commands: the registry of ways to turn text into a vector, and which of
    /// `indexer`/`knowledge`/`facts` resolves through each. Narrower than `llm` on purpose — no
    /// holds, no prober — since nothing here is rate-limited the way a chat subscription is.
    Embeddings {
        #[command(subcommand)]
        command: EmbeddingsCommand,
    },
    /// Goal commands: what a conversation is for, and the two ways it ends.
    Goals {
        #[command(subcommand)]
        command: GoalsCommand,
    },
    /// Session commands: let an agent inspect and name its own chat session.
    Sessions {
        #[command(subcommand)]
        command: SessionsCommand,
    },
    /// Trigger commands (background code blocks fired by webhooks & co.).
    Triggers {
        #[command(subcommand)]
        command: TriggersCommand,
    },
    /// Workflow commands: a TypeScript file per workflow, run with checkpoints
    /// (ADI-MONO-141 §E/F).
    Workflows {
        #[command(subcommand)]
        command: WorkflowsCommand,
    },
    /// Human-in-the-loop escalation requests, per-device message delivery, and submission.
    Escalations {
        #[command(subcommand)]
        command: EscalationsCommand,
    },
    /// Knowledge base commands: scoped collections of text notes, embedded so they can be
    /// searched by meaning. Global, per-project, or per-agent.
    Knowledge {
        /// Act as this agent, so the isolation levels apply as they would to its runs. Without
        /// it (and `--as-project`) the CLI is the owner of the store and reaches everything.
        #[arg(long, value_name = "AGENT")]
        as_agent: Option<String>,
        /// Act as somebody working in this project.
        #[arg(long, value_name = "PROJECT")]
        as_project: Option<String>,
        /// Run as the owner of the store regardless of who the environment says you are — the one
        /// way to write into another agent's memory. Overrides `--as-agent` / `--as-project`.
        #[arg(long)]
        root: bool,
        #[command(subcommand)]
        command: KnowledgeCommand,
    },
    /// Fact base commands: plain sentences an agent writes in bulk, and a graph that makes
    /// anything built on a changed fact go stale. Global, per-project, or per-agent.
    Facts {
        /// The base to work on. Default: `global/default`, or `$ADI_FACTS_BASE`.
        #[arg(long, value_name = "BASE")]
        base: Option<String>,
        /// Act as this agent, so the isolation levels apply as they would to its runs.
        #[arg(long, value_name = "AGENT")]
        as_agent: Option<String>,
        /// Act as somebody working in this project.
        #[arg(long, value_name = "PROJECT")]
        as_project: Option<String>,
        /// Run as the owner of the store regardless of who the environment says you are.
        /// Overrides `--as-agent` / `--as-project`.
        #[arg(long)]
        root: bool,
        #[command(subcommand)]
        command: FactsCommand,
    },
    /// Code index commands: index a project's source and search it by meaning, name, or path.
    Indexer {
        #[command(subcommand)]
        command: IndexerCommand,
    },
    /// Fleet commands: pair remote adi machines over the mesh, and say what they may reach.
    Mesh {
        #[command(subcommand)]
        command: MeshCommand,
    },
    /// Access control (ACL) commands: inspect permissions, presets, and manage per-peer roles and allow/deny rules.
    Acl {
        #[command(subcommand)]
        command: mesh::AclCommand,
    },
    /// Apps marketplace commands: manifest sources you host anywhere, synced and installed
    /// from this store. Installed is not started — `marketplace start` is the act that runs it.
    Marketplace {
        #[command(subcommand)]
        command: MarketplaceCommand,
    },
    /// Channels commands: connect Telegram/Slack to an agent, list connections, change where one
    /// goes and who may talk to it, disconnect. Needs `adi-app` running
    /// on this machine — every verb here calls its `/api/channels/*`, the same endpoints the
    /// `/settings/channels` panel calls.
    Channels {
        #[command(subcommand)]
        command: ChannelsCommand,
    },
    /// Event bus commands: publish platform events and peek at what hasn't been delivered yet.
    Events {
        #[command(subcommand)]
        command: EventsCommand,
    },
    /// Read or append durable diagnostics shared by services and the dashboard Event log.
    Logs {
        #[command(subcommand)]
        command: logs::LogsCommand,
    },
    /// Auto-update commands: one update swaps the whole app bundle (every binary).
    Update {
        #[command(subcommand)]
        command: UpdateCommand,
    },
    /// Usage events commands (ADI-MONO-157): on/off, status, this install's id, and forgetting
    /// it. On by default — see `adi_usage::settings::DEFAULT_ENABLED` — turn off here with
    /// `disable`, or with `DO_NOT_TRACK=1`/`ADI_ANALYTICS=0` in the environment.
    Analytics {
        #[command(subcommand)]
        command: AnalyticsCommand,
    },
    /// Collect one sendable archive of this machine's ADI state — versions, setup, services,
    /// routes, ports, logs and crash reports — for somebody debugging it from the outside.
    ///
    /// Reads only: nothing is started, stopped or reconfigured, so it is safe to run on a
    /// machine mid-incident. Secrets, the database and agent transcripts are never opened, and
    /// credential-looking config values are blanked out before anything is written.
    Diagnose {
        /// Where to write it — a file, or a directory to name it in. Default: the store's
        /// `reports/` directory.
        #[arg(long, value_name = "PATH")]
        out: Option<std::path::PathBuf>,
        /// Emit machine-readable JSON (what the macOS app's report button reads).
        #[arg(long)]
        json: bool,
    },
    /// Internal: serve one conversation's ADI tools to a Claude engine over MCP on stdio. Spawned
    /// by that engine's CLI, which the runner points at this command; not for direct use. Named
    /// `mcp-serve` rather than the bare `mcp` the registry group below now owns.
    #[command(hide = true)]
    McpServe {
        /// The agent whose conversation these tools belong to.
        #[arg(long)]
        agent: String,
        /// The session (run) id whose shell and awaits these tools act on.
        #[arg(long)]
        session: String,
        /// The run's own directory — what relative paths resolve against.
        #[arg(long, value_name = "PATH")]
        dir: String,
    },
    /// Register and read MCP server definitions an agent may be given — `adi-mono agents save
    /// --mcp <id>` is how one is attached. See `adi_mcp` for the definition's shape.
    #[command(subcommand)]
    Mcp(mcp::McpCommand),
    /// Internal: run one turn of a `harness:adi` conversation — read its transcript, call the
    /// provider, and print the answer. Spawned by the app for each `adi` turn; not for direct use.
    #[command(hide = true)]
    HarnessTurn {
        /// The agent whose conversation this turn belongs to.
        #[arg(long)]
        agent: String,
        /// The conversation (run) id to answer into.
        #[arg(long)]
        conv: String,
    },
}

/// The group whose `llm` verb `command` is, if it is one. Every group with verbs has `llm`; a group
/// missing here would fall through to its own dispatch and hit that dispatch's `unreachable!`, which
/// is why the tests ask every group in the tree through this function.
fn llm_help_requested(command: &Command) -> Option<&'static llm_help::Group> {
    let name = match command {
        Command::Dns {
            command: DnsCommand::Llm(_),
        } => "dns",
        Command::Projects {
            command: ProjectsCommand::Llm(_),
        } => "projects",
        Command::Tasks {
            command: TasksCommand::Llm(_),
        } => "tasks",
        Command::Tools {
            command: ToolsCommand::Llm(_),
        } => "tools",
        Command::Secrets {
            command: SecretsCommand::Llm(_),
        } => "secrets",
        Command::Db {
            command: DbCommand::Llm(_),
        } => "db",
        Command::Agents {
            command: AgentsCommand::Llm(_),
        } => "agents",
        Command::Llm {
            command: LlmCommand::Llm(_),
        } => "llm",
        Command::Embeddings {
            command: EmbeddingsCommand::Llm(_),
        } => "embeddings",
        Command::Goals {
            command: GoalsCommand::Llm(_),
        } => "goals",
        Command::Sessions {
            command: SessionsCommand::Llm(_),
        } => "sessions",
        Command::Triggers {
            command: TriggersCommand::Llm(_),
        } => "triggers",
        Command::Workflows {
            command: WorkflowsCommand::Llm(_),
        } => "workflows",
        Command::Escalations {
            command: EscalationsCommand::Llm(_),
        } => "escalations",
        Command::Knowledge {
            command: KnowledgeCommand::Llm(_),
            ..
        } => "knowledge",
        Command::Facts {
            command: FactsCommand::Llm(_),
            ..
        } => "facts",
        Command::Indexer {
            command: IndexerCommand::Llm(_),
        } => "indexer",
        Command::Mesh {
            command: MeshCommand::Llm(_),
        } => "mesh",
        Command::Acl {
            command: mesh::AclCommand::Llm(_),
        } => "acl",
        Command::Marketplace {
            command: MarketplaceCommand::Llm(_),
        } => "marketplace",
        Command::Channels {
            command: ChannelsCommand::Llm(_),
        } => "channels",
        Command::Events {
            command: EventsCommand::Llm(_),
        } => "events",
        Command::Logs {
            command: logs::LogsCommand::Llm(_),
        } => "logs",
        Command::Update {
            command: UpdateCommand::Llm(_),
        } => "update",
        Command::Analytics {
            command: AnalyticsCommand::Llm(_),
        } => "analytics",
        Command::Mcp(mcp::McpCommand::Llm(_)) => "mcp",
        _ => return None,
    };
    llm_help::group(name)
}

/// Print the resolved flavour, for a human, a script, or `jq`.
fn print_flavor(json: bool, env: bool) {
    let flavour = adi_config::Flavor::current();
    if json {
        match serde_json::to_string_pretty(flavour) {
            Ok(text) => println!("{text}"),
            Err(e) => {
                logs::report_error(&e.to_string());
                std::process::exit(1);
            }
        }
    } else if env {
        for (key, value) in flavour.env() {
            // Single-quoted, with embedded quotes escaped the POSIX way, so a caller can
            // `eval` this without an app name containing a space splitting into two words.
            println!("{key}='{}'", value.replace('\'', r"'\''"));
        }
    } else {
        println!("flavor          {}", flavour.id);
        println!("app             {}", flavour.app_name);
        println!("bundle id       {}", flavour.bundle_id);
        println!("domain          .{}", flavour.domain);
        println!("store           ~/{}/mono", flavour.dir_name);
        println!("labels          {}.*", flavour.label_prefix);
        println!("resolver        127.0.0.1:{}", flavour.resolver_port);
        println!("front door      {}:80", flavour.frontdoor_addr);
        println!("supervisor      127.0.0.1:{}", flavour.supervisor_port);
        println!("auto-update     {}", flavour.auto_update);
    }
}

fn main() {
    let started = std::time::Instant::now();
    let raw_args: Vec<String> = std::env::args().skip(1).collect();
    let cli = Cli::try_parse().unwrap_or_else(|error| {
        if error.exit_code() != 0 {
            logs::report_error(&error.to_string());
            record_cli_access(&raw_args, error.exit_code(), started);
        }
        error.exit()
    });
    // Before anything else: every path, label, port and hostname below is derived from the
    // flavour, and it resolves itself from the environment the first time it is asked. Pinning
    // has to happen while nothing has asked yet.
    if let Some(id) = cli.flavor.as_deref() {
        if let Err(active) = adi_config::Flavor::pin(adi_config::Flavor::for_id(id)) {
            eprintln!(
                "error: --flavor came too late; already running as '{}'",
                active.id
            );
            record_cli_access(&raw_args, 1, started);
            std::process::exit(1);
        }
    }
    // `llm` under any group prints and exits before `Adi::new()` opens anything: `adi-tools`
    // captures it on every agent launch with a three-second budget, and a store that cannot be
    // opened must not cost it that — nor turn the help into an error.
    if let Some(group) = llm_help_requested(&cli.command) {
        print!(
            "{}",
            llm_help::render(&<Cli as clap::CommandFactory>::command(), group)
        );
        return;
    }
    let adi = Adi::new();
    let code = dispatch_command(adi, cli.command);
    record_cli_access(&raw_args, code, started);
    if code != 0 {
        std::process::exit(code);
    }
}

fn record_cli_access(raw_args: &[String], exit_code: i32, started: std::time::Instant) {
    let duration_ms = u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX);
    let cwd = std::env::current_dir()
        .ok()
        .map(|p| p.display().to_string());
    let meta = serde_json::json!({
        "pid": std::process::id(),
        "cwd": cwd,
        "flavor": adi_config::Flavor::current().id,
    });
    adi_events::access_log::record(&adi_events::access_log::AccessEntry::cli(
        "adi-cli",
        raw_args,
        exit_code,
        duration_ms,
        Some(meta),
    ));
}

fn finish_cli<T, E: std::fmt::Display>(res: Result<T, E>) -> i32 {
    match res {
        Ok(_) => 0,
        Err(e) => {
            logs::report_error(&e.to_string());
            1
        }
    }
}

fn dispatch_command(adi: Adi, command: Command) -> i32 {
    match command {
        Command::Flavor { json, env } => {
            print_flavor(json, env);
            0
        }
        Command::Up => {
            adi.ensure_enabled();
            0
        }
        Command::Enable => finish_cli(adi.enable()),
        Command::Disable => {
            adi.disable();
            0
        }
        Command::Status { json } => {
            print_report(&adi.report(), json);
            0
        }
        Command::Restart { json } => {
            run_restart(adi, json);
            0
        }
        Command::Bun { json } => i32::from(!print_bun(&adi_core::bun::ensure(), json)),
        Command::Dns { command } => {
            match command {
                DnsCommand::Enable => return finish_cli(adi.dns().enable()),
                DnsCommand::Disable => adi.dns().disable(),
                DnsCommand::Status { json } => print_service(&adi.dns().report(), json),
                DnsCommand::InstallRoute => adi.dns().install_route(),
                DnsCommand::GrantDns => adi.dns().install_dns_route(),
                DnsCommand::GrantNetwork => adi.dns().install_front_door(),
                DnsCommand::RemoveRoute => adi.dns().remove_route(),
                DnsCommand::Llm(_) => unreachable!("`llm` is answered above"),
            }
            0
        }
        Command::Projects { command } => finish_cli(run_projects(adi, command)),
        Command::Tasks { command } => finish_cli(run_tasks(adi, command)),
        Command::Tools { command } => finish_cli(run_tools(adi, command)),
        Command::Secrets { command } => finish_cli(run_secrets(adi, command)),
        Command::Db { command } => finish_cli(run_db(adi, command)),
        Command::Agents { command } => finish_cli(run_agents(adi, command)),
        Command::Llm { command } => finish_cli(run_llm(adi, command)),
        Command::Embeddings { command } => finish_cli(run_embeddings(adi, command)),
        Command::Goals { command } => finish_cli(run_goals(adi, command)),
        Command::Sessions { command } => finish_cli(run_sessions(adi, command)),
        Command::Triggers { command } => finish_cli(run_triggers(adi, command)),
        Command::Workflows { command } => finish_cli(run_workflows(adi, command)),
        Command::Escalations { command } => finish_cli(run_escalations(adi, command)),
        // Not `finish_cli`: `reembed` has a second failure shape (busy, not broken) that needs
        // its own exit code, which `finish_cli`'s uniform "anything Err is a 1" can't carry.
        Command::Knowledge {
            as_agent,
            as_project,
            root,
            command,
        } => match run_knowledge(adi, as_agent, as_project, root, command) {
            Ok(()) => 0,
            Err(KnowledgeCliError::Busy(e)) => {
                logs::report_error(&e);
                knowledge::EXIT_BUSY
            }
            Err(KnowledgeCliError::Failed(e)) => {
                logs::report_error(&e);
                1
            }
        },
        // No `adi` facade, unlike `knowledge`: the fact store carries an injectable classifier,
        // and putting it on the facade would make `adi-app` — which links that facade — carry a
        // blocking HTTP client it never calls.
        Command::Facts {
            base,
            as_agent,
            as_project,
            root,
            command,
        } => finish_cli(run_facts(base, as_agent, as_project, root, command)),
        // Like `mesh`, no `adi` facade: an index is state under the project, not the platform.
        Command::Indexer { command } => finish_cli(run_indexer(command)),
        // The one group that does not take the `adi` facade: its state is the mesh module's own.
        Command::Mesh { command } => finish_cli(run_mesh(command)),
        Command::Acl { command } => finish_cli(mesh::run_acl(command)),
        // Like `mesh`: the marketplace's state is its own module under the store.
        Command::Marketplace { command } => finish_cli(run_marketplace(command)),
        // Like `mesh`/`marketplace`: no `adi` facade — every verb calls `adi-app`'s own
        // `/api/channels/*` rather than touching platform state directly.
        Command::Channels { command } => finish_cli(run_channels(command)),
        Command::Events { command } => finish_cli(run_events(adi, command)),
        Command::Logs { command } => finish_cli(logs::run(adi.events(), command)),
        Command::Update { command } => {
            run_update(adi, command);
            0
        }
        // Like `mesh`/`marketplace`: no `adi` facade — this is `adi-usage`'s own settings/state.
        Command::Analytics { command } => finish_cli(run_analytics(command)),
        Command::Diagnose { out, json } => {
            run_diagnose(adi, out.as_deref(), json);
            0
        }
        // stdout is the MCP transport, so a failure cannot be reported there — only on stderr,
        // which the engine's CLI surfaces as the server's own log.
        Command::McpServe {
            agent,
            session,
            dir,
        } => finish_cli(
            adi.agents()
                .serve_mcp(&agent, &session, std::path::Path::new(&dir)),
        ),
        Command::Mcp(command) => finish_cli(run_mcp(adi, command)),
        // The answer (or a readable error) is this process's stdout, which the spawning conversation
        // captures as the turn's output and folds into the transcript. Flush explicitly: a
        // `process::exit` skips the normal stdout flush.
        Command::HarnessTurn { agent, conv } => {
            use std::io::Write as _;
            // The loop writes its own events — commentary, each tool call, the answer — to stdout
            // as it goes, so nothing is printed here on success: doing so would say the answer
            // twice. A failure has written no answer event, and its one plain line is read back as
            // the turn's text.
            let mut out = std::io::stdout();
            let code = match adi.agents().run_adi_turn(&agent, &conv, &mut out) {
                Ok(_) => 0,
                Err(e) => {
                    let _ = writeln!(out, "⚠ adi loop error: {e}");
                    1
                }
            };
            let _ = out.flush();
            code
        }
    }
}

/// Collect a diagnostic archive and say where it landed.
///
/// The human form leads with the path, because the whole point of the command is that somebody
/// has to find that file and send it; the findings follow, so a person who can fix it themselves
/// need not send anything.
fn run_diagnose(adi: Adi, out: Option<&std::path::Path>, json: bool) {
    match adi.diagnose().collect(out) {
        Ok(bundle) => {
            if json {
                print_json(&bundle);
                return;
            }
            println!("Wrote {}", bundle.path.display());
            println!(
                "{} · {} files — send this file to whoever is debugging it.",
                adi_config::human_bytes(bundle.bytes),
                bundle.files.len()
            );
            if bundle.findings.is_empty() {
                println!("\nEvery check passed, so nothing here says what is wrong.");
            } else {
                println!("\nWhat looks wrong:");
                for finding in &bundle.findings {
                    println!("  - {finding}");
                }
            }
        }
        Err(e) => {
            logs::report_error(&e.to_string());
            std::process::exit(1);
        }
    }
}

/// Bounce every running service except DNS and the updater, and say which ones were restarted.
fn run_restart(adi: Adi, json: bool) {
    let restarted = adi.restart();
    if json {
        print_json(&serde_json::json!({ "restarted": restarted }));
        return;
    }
    if restarted.is_empty() {
        println!("Nothing was restarted.");
    } else {
        println!("Restarted: {}", restarted.join(", "));
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use clap::CommandFactory as _;

    #[test]
    fn the_command_tree_is_well_formed() {
        Cli::command().debug_assert();
    }

    /// Every group with verbs, as the tree has them — the list the `llm` tests walk, so a group
    /// added later is covered without anybody remembering to add it here.
    fn groups() -> Vec<String> {
        Cli::command()
            .get_subcommands()
            .filter(|group| !group.is_hide_set() && group.has_subcommands())
            .map(|group| group.get_name().to_string())
            .collect()
    }

    /// `adi-mono dns llm` was an error: only `facts` and `workflows` had the verb, so every other
    /// system tool's agents were handed clap's bare listing instead. Both spellings `adi-tools`
    /// relies on — `llm help` first, bare `llm` for a person — must reach `main`'s early answer
    /// for every group; one that missed it would fall through to its own dispatch's
    /// `unreachable!`.
    #[test]
    fn every_group_answers_llm_and_llm_help() {
        let groups = groups();
        assert!(groups.len() >= 20, "the walk found only {groups:?}");
        for name in &groups {
            for argv in [
                vec!["adi-mono", name, "llm"],
                vec!["adi-mono", name, "llm", "help"],
            ] {
                let cli = Cli::try_parse_from(&argv)
                    .unwrap_or_else(|e| panic!("{} does not parse: {e}", argv.join(" ")));
                let group = llm_help_requested(&cli.command)
                    .unwrap_or_else(|| panic!("{} is not answered in main", argv.join(" ")));
                assert_eq!(
                    &group.name,
                    name,
                    "{} answers as the wrong group",
                    argv.join(" ")
                );
            }
        }
        // And the table names nothing the tree does not have: a renamed group must not leave a
        // stale entry that no argv can reach.
        for group in llm_help::GROUPS {
            assert!(
                groups.iter().any(|name| name == group.name),
                "{} is not a group",
                group.name
            );
        }
    }

    /// A generated help that runs past `adi-tools`' cap loses its tail — the end of the command
    /// reference — and nothing errors; the agent is just never told those verbs exist. Every
    /// verb must appear, under the name the agent runs the tool by.
    #[test]
    fn every_generated_llm_help_fits_the_cap_and_names_every_verb() {
        let cli = Cli::command();
        for group in llm_help::GROUPS {
            let llm_help::Text::Intro(_) = group.text else {
                continue;
            };
            let text = llm_help::render(&cli, group);
            assert!(
                text.len() <= llm_help::MAX_HELP_CHARS,
                "{}: {} chars, cap is {}",
                group.name,
                text.len(),
                llm_help::MAX_HELP_CHARS
            );
            assert!(
                text.starts_with(group.prog),
                "{} does not open with {}",
                group.name,
                group.prog
            );
            let cmd = cli.find_subcommand(group.name).expect("group");
            for verb in cmd.get_subcommands() {
                if verb.is_hide_set() || matches!(verb.get_name(), "help" | "llm") {
                    continue;
                }
                assert!(
                    text.contains(&format!(" {} ", verb.get_name()))
                        || text.contains(&format!(" {}\n", verb.get_name()))
                        || text.contains(&format!("`{}`", verb.get_name())),
                    "{}: `{}` is missing from\n{text}",
                    group.name,
                    verb.get_name()
                );
            }
        }
    }

    /// The reference shows what a caller of the group has to type — not the global `--flavor`
    /// on every line, and not the `--no-<flag>` half of a pair, which the footer covers once.
    #[test]
    fn the_generated_reference_reads_like_a_usage_line() {
        let cli = Cli::command();
        let dns = llm_help::render(&cli, llm_help::group("dns").expect("dns"));
        assert!(dns.contains("  adi-dns status [--json]\n"), "{dns}");
        assert!(!dns.contains("--flavor"), "{dns}");
        assert!(
            !dns.contains("--no-"),
            "dns has no negated flag, so no footer for one: {dns}"
        );

        let knowledge = llm_help::render(&cli, llm_help::group("knowledge").expect("knowledge"));
        assert!(
            knowledge.contains(
                "  adi-knowledge [--as-agent <AGENT>] [--as-project <PROJECT>] [--root] <COMMAND>\n"
            ),
            "the group's own flags go before the verb: {knowledge}"
        );
        assert!(
            knowledge.contains("  adi-knowledge base new <BASE>"),
            "nested verbs keep their path: {knowledge}"
        );

        let tasks = llm_help::render(&cli, llm_help::group("tasks").expect("tasks"));
        assert!(
            tasks.contains("Permanently delete a task (also `delete`)"),
            "{tasks}"
        );
        assert!(
            !tasks.contains("  adi-tasks delete "),
            "a twin verb is listed once: {tasks}"
        );

        let agents = llm_help::render(&cli, llm_help::group("agents").expect("agents"));
        assert!(
            agents.contains("  adi-agents save <NAME> [OPTIONS]\n"),
            "{agents}"
        );
        assert!(!agents.contains("[--no-tag]"), "{agents}");
        assert!(agents.contains("`--no-<flag>`"), "{agents}");
    }

    /// The macOS app's report button runs exactly this argv, so it is pinned here rather than
    /// only in Swift, where nothing in CI would notice it drifting.
    #[test]
    fn diagnose_is_reachable_and_takes_a_destination() {
        let cli = Cli::try_parse_from(["adi-mono", "diagnose", "--json"]).expect("parses");
        assert!(matches!(
            cli.command,
            Command::Diagnose {
                out: None,
                json: true
            }
        ));
        let cli =
            Cli::try_parse_from(["adi-mono", "diagnose", "--out", "/tmp/r.zip"]).expect("parses");
        assert!(matches!(
            cli.command,
            Command::Diagnose { out: Some(ref p), json: false } if p.as_os_str() == "/tmp/r.zip"
        ));
    }

    /// The panel's System page hands this exact argv to a detached process — pinned here so a
    /// rename of the flag would fail a test rather than only show up as a button that 404s.
    #[test]
    fn restart_is_reachable_and_takes_json() {
        let cli = Cli::try_parse_from(["adi-mono", "restart", "--json"]).expect("parses");
        assert!(matches!(cli.command, Command::Restart { json: true }));
        let cli = Cli::try_parse_from(["adi-mono", "restart"]).expect("parses");
        assert!(matches!(cli.command, Command::Restart { json: false }));
    }

    #[test]
    fn the_indexer_group_is_reachable_from_the_top_level() {
        // Its own argv surface is tested in `indexer.rs`; this pins the wiring.
        let cli = Cli::try_parse_from(["adi-mono", "indexer", "status", "--json"]).expect("parses");
        assert!(matches!(
            cli.command,
            Command::Indexer {
                command: IndexerCommand::Status { json: true, .. }
            }
        ));
        assert!(Cli::try_parse_from(["adi-mono", "indexer"]).is_err());
    }

    #[test]
    fn the_knowledge_group_is_reachable_from_the_top_level() {
        // Its own argv surface is tested in `knowledge.rs`; this pins the wiring, including the
        // two identity flags — which sit on the group, before the subcommand.
        let cli = Cli::try_parse_from([
            "adi-mono",
            "knowledge",
            "--as-agent",
            "solver",
            "search",
            "how do I deploy",
        ])
        .expect("parses");
        assert!(matches!(
            cli.command,
            Command::Knowledge {
                as_agent: Some(ref a),
                as_project: None,
                root: false,
                command: KnowledgeCommand::Search { .. },
            } if a.as_str() == "solver"
        ));
        assert!(Cli::try_parse_from(["adi-mono", "knowledge"]).is_err());
    }

    #[test]
    fn the_facts_group_is_reachable_from_the_top_level() {
        // Its own argv surface is tested in `facts.rs`; this pins the wiring, including that
        // `--base` and the identity flags sit on the group, before the verb.
        let cli = Cli::try_parse_from([
            "adi-mono",
            "facts",
            "--base",
            "project:acme/default",
            "--as-agent",
            "solver",
            "stale",
        ])
        .expect("parses");
        assert!(matches!(
            cli.command,
            Command::Facts {
                base: Some(ref b),
                as_agent: Some(ref a),
                root: false,
                command: FactsCommand::Stale,
                ..
            } if b.as_str() == "project:acme/default" && a.as_str() == "solver"
        ));
        assert!(Cli::try_parse_from(["adi-mono", "facts"]).is_err());
    }

    /// The prober service's argv, pinned here as well as in the hive file: `llm probe --watch` is
    /// what a supervised process runs forever, and a rename of the flag that only broke the yaml
    /// would show up as a service that restarts rather than as a failing test.
    #[test]
    fn the_llm_group_is_reachable_from_the_top_level() {
        let cli = Cli::try_parse_from(["adi-mono", "llm", "probe", "--watch"]).expect("parses");
        assert!(matches!(
            cli.command,
            Command::Llm {
                command: LlmCommand::Probe {
                    id: None,
                    watch: true,
                    json: false
                }
            }
        ));
        // `--watch` sweeps the whole store, so naming one backend as well is a contradiction.
        assert!(Cli::try_parse_from(["adi-mono", "llm", "probe", "x", "--watch"]).is_err());
        assert!(Cli::try_parse_from(["adi-mono", "llm"]).is_err());
    }

    #[test]
    fn the_embeddings_group_is_reachable_from_the_top_level() {
        let cli =
            Cli::try_parse_from(["adi-mono", "embeddings", "backends", "--json"]).expect("parses");
        assert!(matches!(
            cli.command,
            Command::Embeddings {
                command: EmbeddingsCommand::Backends { json: true }
            }
        ));
        assert!(Cli::try_parse_from(["adi-mono", "embeddings"]).is_err());
    }

    #[test]
    fn the_mesh_group_is_reachable_from_the_top_level() {
        // The group's own argv surface is tested in `mesh.rs`; what this pins is the wiring —
        // that `adi-mono mesh …` reaches it at all, which a module compiled but never registered
        // would pass every one of those tests without.
        let cli = Cli::try_parse_from(["adi-mono", "mesh", "fleet", "--json"]).expect("parses");
        assert!(matches!(
            cli.command,
            Command::Mesh {
                command: MeshCommand::Fleet { json: true }
            }
        ));
        assert!(Cli::try_parse_from(["adi-mono", "mesh"]).is_err());
    }

    #[test]
    fn the_marketplace_group_is_reachable_from_the_top_level() {
        // Its own argv surface is tested in `marketplace.rs`; this pins the wiring — that
        // `adi-mono marketplace …` reaches it at all.
        let cli =
            Cli::try_parse_from(["adi-mono", "marketplace", "install", "adi/crm"]).expect("parses");
        assert!(matches!(
            cli.command,
            Command::Marketplace {
                command: MarketplaceCommand::Install {
                    ref spec,
                    no_start: false,
                    ..
                }
            } if spec == "adi/crm"
        ));
        assert!(Cli::try_parse_from(["adi-mono", "marketplace"]).is_err());
    }

    #[test]
    fn the_workflows_group_is_reachable_from_the_top_level() {
        // Its own argv surface is tested in `workflows.rs`; this pins the wiring — that
        // `adi-mono workflows …` reaches it at all.
        let cli = Cli::try_parse_from(["adi-mono", "workflows", "list", "--json"]).expect("parses");
        assert!(matches!(
            cli.command,
            Command::Workflows {
                command: WorkflowsCommand::List { json: true }
            }
        ));
        assert!(Cli::try_parse_from(["adi-mono", "workflows"]).is_err());
    }

    #[test]
    fn the_channels_group_is_reachable_from_the_top_level() {
        // Its own argv surface is tested in `channels.rs`; this pins the wiring — that
        // `adi-mono channels …` reaches it at all.
        let cli = Cli::try_parse_from(["adi-mono", "channels", "list", "--json"]).expect("parses");
        assert!(matches!(
            cli.command,
            Command::Channels {
                command: ChannelsCommand::List { json: true }
            }
        ));
        assert!(Cli::try_parse_from(["adi-mono", "channels"]).is_err());
    }

    #[test]
    fn the_sessions_group_is_reachable_from_the_top_level() {
        let cli = Cli::try_parse_from(["adi-mono", "sessions", "self", "rename", "Deploy check"])
            .expect("parses");
        assert!(matches!(
            cli.command,
            Command::Sessions {
                command: SessionsCommand::SelfSession { .. }
            }
        ));
        assert!(Cli::try_parse_from(["adi-mono", "sessions"]).is_err());
    }
}
