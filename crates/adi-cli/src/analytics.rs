//! The `analytics` command group: usage events on/off, agent bug/feedback reports settings, and
//! this install's id (ADI-MONO-157) — the CLI twin of the panel's "Usage events" settings page.
//!
//! No `adi` facade, like `mesh`/`marketplace`: this is `adi-usage`'s own settings/state under the
//! store the resolved flavour already points at, not platform state `Adi` owns.

use clap::Subcommand;
use serde_json::json;

use crate::format::print_json;

#[derive(Debug, Clone, Copy, Subcommand)]
pub(crate) enum AnalyticsCommand {
    /// Turn usage events on.
    Enable,
    /// Turn usage events off. An existing install id is left on disk, dormant — it is reused,
    /// not re-minted, if this is switched back on. `forget` is what actually clears it.
    Disable,
    /// Configure platform-wide agent bug/feedback reports (`ReportToAdi`).
    Reports {
        #[command(subcommand)]
        action: AgentReportsCommand,
    },
    /// Whether usage events and agent reports are actually on right now, and why — an env
    /// override, if set, wins over the stored setting.
    Status {
        #[arg(long)]
        json: bool,
    },
    /// Print this install's id, or say there isn't one yet.
    Id,
    /// Clear this install's id. A fresh one is minted only the next time usage events run while
    /// on — never by this command.
    Forget,
    /// Help written for a language model rather than for a person. Bare `llm` prints it too.
    Llm(crate::llm_help::LlmHelp),
}

#[derive(Debug, Clone, Copy, Subcommand)]
pub(crate) enum AgentReportsCommand {
    /// Explicitly enable agent bug/feedback reports (`ReportToAdi`) on this platform.
    Enable,
    /// Disable agent bug/feedback reports (`ReportToAdi`) for every agent on this platform.
    Disable,
    /// Follow the usage-events (telemetry) switch (default).
    Inherit,
    /// Require user confirmation before an agent sends a report to ADI.
    Confirm,
    /// Allow agents to send reports directly without user confirmation (default).
    NoConfirm,
}

pub(crate) fn run_analytics(command: AnalyticsCommand) -> Result<(), String> {
    let module = adi_usage::module(&adi_config::Config::open());
    match command {
        AnalyticsCommand::Llm(_) => unreachable!("`llm` is answered in main"),
        AnalyticsCommand::Enable => {
            adi_usage::set_enabled(&module, true).map_err(|e| e.to_string())?;
            println!("usage events: on");
        }
        AnalyticsCommand::Disable => {
            adi_usage::set_enabled(&module, false).map_err(|e| e.to_string())?;
            println!("usage events: off");
        }
        AnalyticsCommand::Reports { action } => match action {
            AgentReportsCommand::Enable => {
                adi_usage::set_agent_reports(&module, Some(true)).map_err(|e| e.to_string())?;
                println!("agent reports: on");
            }
            AgentReportsCommand::Disable => {
                adi_usage::set_agent_reports(&module, Some(false)).map_err(|e| e.to_string())?;
                println!("agent reports: off");
            }
            AgentReportsCommand::Inherit => {
                adi_usage::set_agent_reports(&module, None).map_err(|e| e.to_string())?;
                println!("agent reports: follow usage events");
            }
            AgentReportsCommand::Confirm => {
                adi_usage::set_agent_reports_confirm(&module, true).map_err(|e| e.to_string())?;
                println!("agent reports confirmation: required");
            }
            AgentReportsCommand::NoConfirm => {
                adi_usage::set_agent_reports_confirm(&module, false).map_err(|e| e.to_string())?;
                println!("agent reports confirmation: off (auto-send)");
            }
        },
        AnalyticsCommand::Status { json: as_json } => print_status(&module, as_json),
        AnalyticsCommand::Id => match adi_usage::State::load(&module).install_id {
            Some(id) => println!("{id}"),
            None => {
                println!("no install id yet — minted the first time usage events run while on");
            }
        },
        AnalyticsCommand::Forget => {
            adi_usage::forget(&module).map_err(|e| e.to_string())?;
            println!("install id forgotten");
        }
    }
    Ok(())
}

fn print_status(module: &adi_config::Module, as_json: bool) {
    let settings = adi_usage::Settings::load(module);
    let persisted = settings.enabled;
    let enabled = adi_usage::effective(module);
    let env_override = adi_usage::env_override().map(|(name, _)| name.to_string());
    let agent_reports_enabled = adi_usage::agent_reports_effective(module);
    let agent_reports_env_override =
        adi_usage::agent_reports_env_override(module).map(|(name, _)| name.to_string());
    let install_id = adi_usage::State::load(module).install_id;
    if as_json {
        print_json(&json!({
            "enabled": enabled,
            "persisted": persisted,
            "env_override": env_override,
            "install_id": install_id,
            "agent_reports_enabled": agent_reports_enabled,
            "agent_reports_persisted": settings.agent_reports,
            "agent_reports_env_override": agent_reports_env_override,
            "agent_reports_confirm": settings.agent_reports_confirm,
        }));
        return;
    }
    println!("usage events: {}", if enabled { "on" } else { "off" });
    if let Some(name) = &env_override {
        println!("  overridden by {name} in the environment");
    }
    println!("  stored setting: {}", if persisted { "on" } else { "off" });
    println!(
        "agent reports (ReportToAdi): {}",
        if agent_reports_enabled { "on" } else { "off" }
    );
    if let Some(name) = &agent_reports_env_override {
        println!("  overridden by {name} in the environment");
    }
    println!(
        "  stored mode: {}",
        match settings.agent_reports {
            None => "follow usage events (default)",
            Some(true) => "enabled",
            Some(false) => "disabled",
        }
    );
    println!(
        "  confirmation: {}",
        if settings.agent_reports_confirm {
            "required"
        } else {
            "off (auto-send)"
        }
    );
    match &install_id {
        Some(id) => println!("  install id: {id}"),
        None => println!("  install id: none yet"),
    }
}
