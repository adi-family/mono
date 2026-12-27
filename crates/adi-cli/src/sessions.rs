//! The `sessions` command group: letting a running agent inspect, name, and report status for its
//! own chat session.
//!
//! Every `self` subcommand defaults to `$ADI_AGENT` and `$ADI_RUN_ID` — the environment exported
//! into every agent turn — so a running agent can rename its own chat or set a short status label
//! for the current collapsed actions group:
//!
//! ```sh
//! adi-mono sessions self rename "Safari login crash fix"
//! adi-mono sessions self status "Running integration tests"
//! ```
//!
//! The agent's name is stored in `agent_title`, separate from the user's custom `title` set in the
//! UI. If a user sets a custom name, their name stays visible in the UI while the agent's title is
//! still recorded (and shown if the user later clears their custom name).

use adi_core::{Adi, Agents};
use clap::Subcommand;
use serde::Serialize;

use crate::format::print_json;

const AGENT_ENV: &str = "ADI_AGENT";
const CONV_ENV: &str = "ADI_RUN_ID";

#[derive(Debug, Subcommand)]
pub(crate) enum SessionsCommand {
    /// Act on the current agent's own conversation (resolved from `$ADI_AGENT` / `$ADI_RUN_ID`).
    #[command(name = "self")]
    SelfSession {
        #[command(subcommand)]
        command: SelfSessionCommand,
    },
    /// Help written for a language model rather than for a person. Bare `llm` prints it too.
    Llm(crate::llm_help::LlmHelp),
}

#[derive(Debug, Subcommand)]
pub(crate) enum SelfSessionCommand {
    /// Set or clear the agent's own name for this chat without overwriting a user's custom name.
    ///
    /// Pass a short title (`adi-mono sessions self rename "Fix login crash"`), or `--clear` (or a
    /// blank string) to clear the agent's title. If a user set a custom name in the UI, their name
    /// stays visible there while your name is still saved on the session.
    Rename {
        /// New title for this chat. Omit with `--clear` to clear the agent's title.
        #[arg(conflicts_with = "clear")]
        name: Option<String>,
        /// Clear the agent's own title for this chat.
        #[arg(long)]
        clear: bool,
        /// The agent whose conversation this is. Defaults to `$ADI_AGENT`.
        #[arg(long)]
        agent: Option<String>,
        /// The conversation id. Defaults to `$ADI_RUN_ID`.
        #[arg(long)]
        session: Option<String>,
        /// Emit machine-readable JSON.
        #[arg(long)]
        json: bool,
    },
    /// Show this chat's id, agent title, user custom title, and effective display title.
    Show {
        /// The agent whose conversation to inspect. Defaults to `$ADI_AGENT`.
        #[arg(long)]
        agent: Option<String>,
        /// The conversation id. Defaults to `$ADI_RUN_ID`.
        #[arg(long)]
        session: Option<String>,
        /// Emit machine-readable JSON.
        #[arg(long)]
        json: bool,
    },
    /// Set or clear a short "what I'm working on right now" label for the current actions group.
    ///
    /// Pass a short phrase (`adi-mono sessions self status "Building adi-app"`), or `--clear` (or
    /// a blank string) to clear it back to the default actions count summary.
    Status {
        /// Short phrase describing what you are working on right now.
        #[arg(conflicts_with = "clear")]
        text: Option<String>,
        /// Clear the current status label.
        #[arg(long)]
        clear: bool,
        /// The agent whose conversation this is. Defaults to `$ADI_AGENT`.
        #[arg(long)]
        agent: Option<String>,
        /// The conversation id. Defaults to `$ADI_RUN_ID`.
        #[arg(long)]
        session: Option<String>,
        /// Emit machine-readable JSON.
        #[arg(long)]
        json: bool,
    },
}

#[derive(Debug, Serialize)]
struct SessionTitleReport {
    agent: String,
    session: String,
    agent_title: Option<String>,
    custom_title: Option<String>,
    effective_title: Option<String>,
}

#[derive(Debug, Serialize)]
struct SessionStatusReport {
    agent: String,
    session: String,
    status: Option<String>,
}

pub(crate) fn run_sessions(adi: Adi, command: SessionsCommand) -> Result<(), String> {
    run_sessions_with(&adi.agents(), command)
}

fn run_sessions_with(store: &Agents, command: SessionsCommand) -> Result<(), String> {
    match command {
        SessionsCommand::Llm(_) => unreachable!("`llm` is answered in main"),
        SessionsCommand::SelfSession { command } => match command {
            SelfSessionCommand::Rename {
                name,
                clear,
                agent,
                session,
                json,
            } => {
                let (agent, conv) = address(agent, session)?;
                let next_title = if clear {
                    None
                } else if let Some(raw) = name {
                    normalize_title(&raw)
                } else {
                    return Err("missing title: pass a name, or --clear to clear it".to_string());
                };

                let updated = store
                    .set_run_agent_title(&agent, &conv, next_title.as_deref())
                    .map_err(|e| e.to_string())?;
                if !updated {
                    return Err(format!("no session {agent} / {conv}"));
                }

                let record = store
                    .session_record(&agent, &conv)
                    .map_err(|e| e.to_string())?
                    .ok_or_else(|| format!("no session {agent} / {conv}"))?;
                let report = SessionTitleReport {
                    agent: record.agent.clone(),
                    session: record.id.clone(),
                    agent_title: record.agent_title.clone(),
                    custom_title: record.title.clone(),
                    effective_title: record.effective_title().map(ToString::to_string),
                };

                if json {
                    print_json(&report);
                } else {
                    match (&report.agent_title, &report.custom_title) {
                        (Some(agent_title), Some(custom_title)) => {
                            println!(
                                "Session {agent} / {conv} agent title set to \"{agent_title}\". \
                                 User custom title \"{custom_title}\" remains visible in the UI."
                            );
                        }
                        (Some(agent_title), None) => {
                            println!("Session {agent} / {conv} renamed to \"{agent_title}\".");
                        }
                        (None, Some(custom_title)) => {
                            println!(
                                "Session {agent} / {conv} agent title cleared. \
                                 User custom title \"{custom_title}\" remains visible in the UI."
                            );
                        }
                        (None, None) => {
                            println!("Session {agent} / {conv} agent title cleared.");
                        }
                    }
                }
            }
            SelfSessionCommand::Show {
                agent,
                session,
                json,
            } => {
                let (agent, conv) = address(agent, session)?;
                let record = store
                    .session_record(&agent, &conv)
                    .map_err(|e| e.to_string())?
                    .ok_or_else(|| format!("no session {agent} / {conv}"))?;
                let report = SessionTitleReport {
                    agent: record.agent.clone(),
                    session: record.id.clone(),
                    agent_title: record.agent_title.clone(),
                    custom_title: record.title.clone(),
                    effective_title: record.effective_title().map(ToString::to_string),
                };
                if json {
                    print_json(&report);
                } else {
                    println!("session          {} / {}", report.agent, report.session);
                    println!(
                        "effective title  {}",
                        report.effective_title.as_deref().unwrap_or("(none)")
                    );
                    println!(
                        "agent title      {}",
                        report.agent_title.as_deref().unwrap_or("(none)")
                    );
                    println!(
                        "custom title     {}",
                        report.custom_title.as_deref().unwrap_or("(none)")
                    );
                }
            }
            SelfSessionCommand::Status {
                text,
                clear,
                agent,
                session,
                json,
            } => {
                let (agent, conv) = address(agent, session)?;
                let next_status = if clear {
                    None
                } else if let Some(raw) = text {
                    normalize_title(&raw)
                } else {
                    return Err(
                        "missing status: pass a short phrase, or --clear to clear it".to_string(),
                    );
                };

                store
                    .push_event(
                        &agent,
                        &conv,
                        next_status.clone().unwrap_or_default(),
                        "session.status",
                        serde_json::json!({ "status": next_status }),
                    )
                    .map_err(|e| e.to_string())?;

                let report = SessionStatusReport {
                    agent: agent.clone(),
                    session: conv.clone(),
                    status: next_status,
                };
                if json {
                    print_json(&report);
                } else if let Some(status) = report.status.as_deref() {
                    println!("Session {agent} / {conv} status set to \"{status}\".");
                } else {
                    println!("Session {agent} / {conv} status cleared.");
                }
            }
        },
    }
    Ok(())
}

/// Collapse embedded newlines/whitespace runs into single spaces and trim, returning `None` if
/// blank so empty strings clear the agent title cleanly.
fn normalize_title(raw: &str) -> Option<String> {
    let collapsed = raw.split_whitespace().collect::<Vec<_>>().join(" ");
    (!collapsed.is_empty()).then_some(collapsed)
}

fn address(agent: Option<String>, session: Option<String>) -> Result<(String, String), String> {
    let agent = agent
        .or_else(|| std::env::var(AGENT_ENV).ok())
        .map(|v| v.trim().to_string())
        .filter(|value| !value.is_empty())
        .ok_or_else(|| {
            format!(
                "no agent: pass --agent, or run this from inside a turn where {AGENT_ENV} is set"
            )
        })?;
    let conv = session
        .or_else(|| std::env::var(CONV_ENV).ok())
        .map(|v| v.trim().to_string())
        .filter(|value| !value.is_empty())
        .ok_or_else(|| {
            format!(
                "no conversation: pass --session, or run this from inside a turn where {CONV_ENV} \
                 is set"
            )
        })?;
    Ok((agent, conv))
}

#[cfg(test)]
mod tests {
    use super::*;
    use adi_core::{Backend, SessionStore, StoredAgentManifest};
    use clap::Parser;

    #[derive(Debug, Parser)]
    struct Harness {
        #[command(subcommand)]
        command: SessionsCommand,
    }

    fn parse(args: &[&str]) -> SessionsCommand {
        Harness::try_parse_from(std::iter::once("sessions").chain(args.iter().copied()))
            .expect("parses")
            .command
    }

    fn scratch(tag: &str) -> (Agents, SessionStore) {
        let root = std::env::temp_dir().join(format!(
            "adi-cli-sessions-{tag}-{}-{:?}",
            std::process::id(),
            std::thread::current().id(),
        ));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&root).expect("mkdir");
        let config = adi_config::Config::with_root(root);
        let sessions = SessionStore::new(config.module("sessions").dir());
        (Agents::with_config(config), sessions)
    }

    #[test]
    fn self_rename_and_show_argv_shapes_parse() {
        assert!(matches!(
            parse(&["self", "rename", "Fix login bug", "--json"]),
            SessionsCommand::SelfSession {
                command: SelfSessionCommand::Rename {
                    name: Some(ref n),
                    clear: false,
                    json: true,
                    ..
                }
            } if n == "Fix login bug"
        ));
        assert!(matches!(
            parse(&["self", "rename", "--clear"]),
            SessionsCommand::SelfSession {
                command: SelfSessionCommand::Rename {
                    name: None,
                    clear: true,
                    ..
                }
            }
        ));
        assert!(matches!(
            parse(&["self", "show", "--agent", "solver", "--session", "s-1", "--json"]),
            SessionsCommand::SelfSession {
                command: SelfSessionCommand::Show {
                    agent: Some(ref a),
                    session: Some(ref s),
                    json: true,
                }
            } if a == "solver" && s == "s-1"
        ));
        // Passing both a name and --clear is contradictory.
        assert!(
            Harness::try_parse_from(["sessions", "self", "rename", "Name", "--clear"]).is_err()
        );
        assert!(matches!(
            parse(&["self", "status", "Building adi-app", "--json"]),
            SessionsCommand::SelfSession {
                command: SelfSessionCommand::Status {
                    text: Some(ref t),
                    clear: false,
                    json: true,
                    ..
                }
            } if t == "Building adi-app"
        ));
        assert!(matches!(
            parse(&["self", "status", "--clear"]),
            SessionsCommand::SelfSession {
                command: SelfSessionCommand::Status {
                    text: None,
                    clear: true,
                    ..
                }
            }
        ));
        assert!(
            Harness::try_parse_from(["sessions", "self", "status", "Busy", "--clear"]).is_err()
        );
    }

    #[test]
    fn self_status_records_and_clears_session_status_events() {
        let (agents, sessions) = scratch("status-flow");
        agents
            .save(
                "solver",
                StoredAgentManifest {
                    backend: Some(Backend::HarnessAdi),
                    ..StoredAgentManifest::default()
                },
            )
            .expect("save agent");
        let created = sessions
            .create("solver", Backend::HarnessAdi, "/tmp", "opening message")
            .expect("create session");
        sessions
            .append_turn(
                "solver",
                &created.id,
                serde_json::from_str(r#"{"role":"user","text":"opening message"}"#).expect("turn"),
            )
            .expect("append user turn");

        run_sessions_with(
            &agents,
            parse(&[
                "self",
                "status",
                "  Building\n  adi-app  ",
                "--agent",
                "solver",
                "--session",
                &created.id,
            ]),
        )
        .expect("set status");

        run_sessions_with(
            &agents,
            parse(&[
                "self",
                "status",
                "--clear",
                "--agent",
                "solver",
                "--session",
                &created.id,
            ]),
        )
        .expect("clear status");

        let stored = agents
            .get("solver")
            .expect("get agent")
            .expect("stored agent");
        let turns = agents.transcript(&stored, &created.id);
        let steps = serde_json::to_value(turns.last().expect("live turn")).expect("serialize turn");
        let events: Vec<_> = steps["steps"]
            .as_array()
            .expect("steps array")
            .iter()
            .filter(|step| step["kind"] == "event" && step["type"] == "session.status")
            .map(|step| step["name"].as_str().unwrap_or_default().to_string())
            .collect();
        assert_eq!(events, vec!["Building adi-app", ""]);

        // Missing session errors cleanly.
        let err = run_sessions_with(
            &agents,
            parse(&[
                "self",
                "status",
                "Nope",
                "--agent",
                "solver",
                "--session",
                "missing-session",
            ]),
        )
        .expect_err("missing session should fail");
        assert!(err.contains("no session"), "{err}");

        let _ = std::fs::remove_dir_all(agents.config().root());
    }

    #[test]
    fn self_rename_sets_agent_title_without_overwriting_user_custom_title() {
        let (agents, sessions) = scratch("rename-flow");
        agents
            .save(
                "solver",
                StoredAgentManifest {
                    backend: Some(Backend::HarnessAdi),
                    ..StoredAgentManifest::default()
                },
            )
            .expect("save agent");
        let created = sessions
            .create("solver", Backend::HarnessAdi, "/tmp", "opening message")
            .expect("create session");
        sessions
            .append_turn(
                "solver",
                &created.id,
                serde_json::from_str(r#"{"role":"user","text":"opening message"}"#).expect("turn"),
            )
            .expect("append user turn");

        // Agent names itself.
        run_sessions_with(
            &agents,
            parse(&[
                "self",
                "rename",
                "  Safari\nlogin   fix  ",
                "--agent",
                "solver",
                "--session",
                &created.id,
            ]),
        )
        .expect("agent rename");
        let row = agents
            .session_record("solver", &created.id)
            .expect("get")
            .expect("row");
        assert_eq!(row.agent_title.as_deref(), Some("Safari login fix"));
        assert_eq!(row.title, None);
        assert_eq!(row.effective_title(), Some("Safari login fix"));

        // User sets custom title.
        agents
            .set_run_title("solver", &created.id, Some("My pinned name"))
            .expect("user rename");

        // Agent renames itself again — agent_title updates, user custom title still wins.
        run_sessions_with(
            &agents,
            parse(&[
                "self",
                "rename",
                "Safari login fix + tests",
                "--agent",
                "solver",
                "--session",
                &created.id,
            ]),
        )
        .expect("second agent rename");
        let row = agents
            .session_record("solver", &created.id)
            .expect("get")
            .expect("row");
        assert_eq!(row.title.as_deref(), Some("My pinned name"));
        assert_eq!(row.agent_title.as_deref(), Some("Safari login fix + tests"));
        assert_eq!(row.effective_title(), Some("My pinned name"));

        // User clears custom title — effective title falls back to agent_title.
        agents
            .set_run_title("solver", &created.id, None)
            .expect("clear user title");
        let row = agents
            .session_record("solver", &created.id)
            .expect("get")
            .expect("row");
        assert_eq!(row.effective_title(), Some("Safari login fix + tests"));

        // Agent clears its own title.
        run_sessions_with(
            &agents,
            parse(&[
                "self",
                "rename",
                "--clear",
                "--agent",
                "solver",
                "--session",
                &created.id,
            ]),
        )
        .expect("clear agent title");
        let row = agents
            .session_record("solver", &created.id)
            .expect("get")
            .expect("row");
        assert_eq!(row.agent_title, None);
        assert_eq!(row.effective_title(), None);

        // Missing session errors cleanly.
        let err = run_sessions_with(
            &agents,
            parse(&[
                "self",
                "rename",
                "Nope",
                "--agent",
                "solver",
                "--session",
                "missing-session",
            ]),
        )
        .expect_err("missing session should fail");
        assert!(err.contains("no session"), "{err}");

        let _ = std::fs::remove_dir_all(agents.config().root());
    }
}
