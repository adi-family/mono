//! `pty:codex` command construction.

use crate::arguments::{CodexApproval, CodexSandbox, PtyCodexArguments};
use crate::backends::process::codex_mcp;
use crate::backends::push_option;
use crate::mcp_servers::ResolvedMcpServer;
use crate::runner::Session;

/// Build the Codex CLI command run by the shared pty executor. `workspace` is the session's
/// resolved directory (`crate::workspace::resolve`, by way of [`RunSpec::cwd`](crate::runner::RunSpec))
/// — passed as `--cd` because it scopes Codex's sandbox, not just where the process starts. The
/// manifest's own `working_dir` already fed into that resolution, so it is not read again here.
pub(crate) fn argv(
    config: &PtyCodexArguments,
    workspace: Option<&str>,
    mcp_servers: &[ResolvedMcpServer],
    session: Option<&dyn Session>,
) -> Vec<String> {
    let mut argv = vec!["codex".to_string()];
    push_option(&mut argv, "--model", config.model.as_deref());
    push_option(
        &mut argv,
        "--sandbox",
        config.sandbox.map(CodexSandbox::as_str),
    );
    push_option(
        &mut argv,
        "--ask-for-approval",
        config.approval.map(CodexApproval::as_str),
    );
    push_option(&mut argv, "--cd", workspace);
    push_option(&mut argv, "--add-dir", config.add_dir.as_deref());
    if config.web_search {
        argv.push("--search".into());
    }
    if let Some(effort) = config.reasoning_effort {
        argv.extend([
            "--config".into(),
            format!("model_reasoning_effort={}", effort.as_str()),
        ]);
    }
    if let (Some(session), Some(cwd)) = (session, workspace) {
        for flag in codex_mcp::adi_server_flags(session.agent(), session.id(), cwd) {
            argv.extend(["--config".into(), flag]);
        }
    }
    for flag in codex_mcp::config_flags(mcp_servers) {
        argv.extend(["--config".into(), flag]);
    }
    if let Some(prompt) = config
        .system_prompt
        .as_deref()
        .map(str::trim)
        .filter(|prompt| !prompt.is_empty())
    {
        argv.extend([
            "--config".into(),
            format!("developer_instructions={}", codex_mcp::toml_string(prompt)),
        ]);
    }
    argv
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::AgentManifest;
    use crate::arguments::{CodexReasoningEffort, CodexSandbox};

    #[test]
    fn argv_honors_model_and_sandbox() {
        let manifest = AgentManifest {
            backend: Some("pty:codex".into()),
            arguments: PtyCodexArguments {
                model: Some("gpt-5-codex".into()),
                sandbox: Some(CodexSandbox::WorkspaceWrite),
                approval: Some(CodexApproval::Never),
                reasoning_effort: Some(CodexReasoningEffort::High),
                working_dir: Some("/repo".into()),
                add_dir: Some("/shared".into()),
                web_search: true,
                system_prompt: Some("Fix the tests.".into()),
                software: None,
            },
            ..AgentManifest::default()
        };
        assert_eq!(
            argv(&manifest.arguments, Some("/repo"), &[], None),
            [
                "codex",
                "--model",
                "gpt-5-codex",
                "--sandbox",
                "workspace-write",
                "--ask-for-approval",
                "never",
                "--cd",
                "/repo",
                "--add-dir",
                "/shared",
                "--search",
                "--config",
                "model_reasoning_effort=high",
                "--config",
                "developer_instructions=\"Fix the tests.\"",
            ]
        );
    }
}
