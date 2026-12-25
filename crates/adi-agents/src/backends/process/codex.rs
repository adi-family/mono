//! Bounded Codex app-server stdio client, embedded in the binary.

use std::path::PathBuf;

use crate::arguments::ProcessCodexArguments;
use crate::backends::{ResolvedCli, apply_cli_prefix};
use crate::mcp_servers::ResolvedMcpServer;
use crate::runner::Session;

/// Whether this turn opens a Codex thread or continues one the first turn established.
///
/// Unlike Claude, Codex chooses its own thread id and reports it in the `thread.started` event.
/// The runner keeps that id after the child exits and hands it back here for every later turn.
pub(crate) enum Continuation<'a> {
    First,
    Resume {
        thread_id: &'a str,
        revert_before_turn_id: Option<&'a str>,
        /// Whether an earlier launch asked for that revert and ended without an answer, so that
        /// Codex may no longer have the turn.
        revert_asked: bool,
    },
}

/// `workspace` is the run's resolved directory (`crate::workspace::resolve`, by way of
/// [`RunSpec::cwd`](crate::runner::RunSpec)), passed as RPC `cwd` because it scopes Codex's sandbox,
/// not just where the process starts. The manifest's own `working_dir` already fed into that
/// resolution, so it is not read again here.
#[cfg(test)]
pub(crate) fn argv(
    config: &ProcessCodexArguments,
    message: &str,
    workspace: Option<&str>,
    cont: &Continuation<'_>,
    mcp_servers: &[ResolvedMcpServer],
) -> Vec<String> {
    argv_with_cli(
        config,
        message,
        workspace,
        cont,
        mcp_servers,
        None,
        &[],
        None,
    )
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn argv_with_cli(
    config: &ProcessCodexArguments,
    message: &str,
    workspace: Option<&str>,
    cont: &Continuation<'_>,
    mcp_servers: &[ResolvedMcpServer],
    session: Option<&dyn Session>,
    image_paths: &[PathBuf],
    cli: Option<&ResolvedCli>,
) -> Vec<String> {
    let mut command = vec![
        "codex".to_string(),
        "app-server".into(),
        "--listen".into(),
        "stdio://".into(),
    ];
    apply_cli_prefix(&mut command, cli);
    if let (Some(session), Some(cwd)) = (session, workspace) {
        for flag in super::codex_mcp::adi_server_flags(session.agent(), session.id(), cwd) {
            command.extend(["-c".to_string(), flag]);
        }
    }
    for flag in super::codex_mcp::config_flags(mcp_servers) {
        command.extend(["-c".to_string(), flag]);
    }
    if let Some(effort) = config.reasoning_effort {
        command.extend([
            "-c".into(),
            format!("model_reasoning_effort={}", effort.as_str()),
        ]);
    }
    if config.web_search {
        command.extend(["-c".into(), "web_search=\"live\"".into()]);
    }
    if let Some(dir) = &config.add_dir {
        command.extend([
            "-c".into(),
            format!(
                "sandbox_workspace_write.writable_roots=[{}]",
                serde_json::to_string(dir).unwrap()
            ),
        ]);
    }
    let mut thread = serde_json::json!({});
    if let Some(model) = &config.model {
        thread["model"] = model.clone().into();
    }
    if let Some(cwd) = workspace {
        thread["cwd"] = cwd.into();
    }
    if let Some(sandbox) = config.sandbox {
        thread["sandbox"] = sandbox.as_str().into();
    }
    if let Some(approval) = config.approval {
        thread["approvalPolicy"] = approval.as_str().into();
    }
    if matches!(cont, Continuation::First)
        && let Some(prompt) = config
            .system_prompt
            .as_deref()
            .map(str::trim)
            .filter(|prompt| !prompt.is_empty())
    {
        thread["developerInstructions"] = prompt.into();
    }
    let mut options = serde_json::json!({
        "command": command,
        "thread": thread,
        "summary": "auto",
    });
    if let Continuation::Resume {
        thread_id,
        revert_before_turn_id,
        revert_asked,
    } = cont
    {
        options["thread"]["threadId"] = (*thread_id).into();
        if let Some(before) = revert_before_turn_id {
            options["revertBeforeTurnId"] = (*before).into();
            options["revertAsked"] = (*revert_asked).into();
        }
    }
    if !image_paths.is_empty() {
        let images: Vec<String> = image_paths
            .iter()
            .map(|p| p.to_string_lossy().into_owned())
            .collect();
        options["images"] = serde_json::json!(images);
    }
    vec![
        "python3".into(),
        "-u".into(),
        "-c".into(),
        include_str!("codex_app_server.py").into(),
        options.to_string(),
        run_message(message),
    ]
}

fn run_message(message: &str) -> String {
    let message = message.trim();
    if message.is_empty() {
        "run".into()
    } else {
        message.into()
    }
}
#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rpc_parameters_preserve_options_and_literal_prompts() {
        let config = ProcessCodexArguments {
            model: Some("example".into()),
            sandbox: Some(crate::arguments::CodexSandbox::WorkspaceWrite),
            approval: Some(crate::arguments::CodexApproval::Never),
            add_dir: Some("/tmp/a space".into()),
            web_search: true,
            system_prompt: Some("You are a helper.".into()),
            ..Default::default()
        };
        let args = argv(
            &config,
            "--help",
            Some("/workspace"),
            &Continuation::First,
            &[],
        );
        let opts: serde_json::Value = serde_json::from_str(&args[4]).unwrap();
        assert_eq!(opts["thread"]["cwd"], "/workspace");
        assert_eq!(opts["thread"]["model"], "example");
        assert_eq!(opts["thread"]["sandbox"], "workspace-write");
        assert_eq!(opts["thread"]["approvalPolicy"], "never");
        assert_eq!(opts["thread"]["developerInstructions"], "You are a helper.");
        assert_eq!(opts["summary"], "auto");
        assert!(opts["thread"].get("threadId").is_none());
        assert_eq!(args.last().unwrap(), "--help");
        let args = argv(
            &config,
            "-",
            None,
            &Continuation::Resume {
                thread_id: "saved",
                revert_before_turn_id: Some("turn-2"),
                revert_asked: true,
            },
            &[],
        );
        let opts: serde_json::Value = serde_json::from_str(&args[4]).unwrap();
        assert_eq!(opts["thread"]["threadId"], "saved");
        assert_eq!(opts["revertBeforeTurnId"], "turn-2");
        assert_eq!(opts["revertAsked"], true);
        assert_eq!(args.last().unwrap(), "-");
    }
}
