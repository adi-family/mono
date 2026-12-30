//! `pty:claude` command construction.

use crate::arguments::{ClaudeEffort, ClaudePermissionMode, PtyClaudeArguments};
use crate::backends::mcp::ToolScope;
use crate::backends::{push_disallowed_tools, push_mcp_config, push_option, push_tool_scope};

pub(crate) fn argv(
    config: &PtyClaudeArguments,
    mcp: Option<&str>,
    tools: &ToolScope,
) -> Vec<String> {
    let mut argv = vec!["claude".to_string()];
    push_option(&mut argv, "--model", config.model.as_deref());
    push_option(
        &mut argv,
        "--permission-mode",
        config.permission_mode.map(ClaudePermissionMode::as_str),
    );
    push_option(
        &mut argv,
        "--effort",
        config.effort.map(ClaudeEffort::as_str),
    );
    push_tool_scope(&mut argv, tools);
    push_disallowed_tools(&mut argv, config.disallowed_tools.as_deref());
    push_option(&mut argv, "--add-dir", config.add_dir.as_deref());
    push_mcp_config(&mut argv, mcp);

    let prompt = [
        config.system_prompt.as_deref(),
        config.append_system_prompt.as_deref(),
    ]
    .into_iter()
    .flatten()
    .map(str::trim)
    .filter(|value| !value.is_empty())
    .collect::<Vec<_>>()
    .join("\n\n");
    if !prompt.is_empty() {
        argv.extend(["--append-system-prompt".into(), prompt]);
    }
    argv
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::AgentManifest;
    use crate::arguments::{ClaudeEffort, ClaudePermissionMode};
    use crate::backends::mcp::scope_tools;

    #[test]
    fn argv_honors_model_permission_mode_and_prompt() {
        let manifest = AgentManifest {
            backend: Some("pty:claude".into()),
            arguments: PtyClaudeArguments {
                model: Some("opus".into()),
                permission_mode: Some(ClaudePermissionMode::Plan),
                effort: Some(ClaudeEffort::High),
                allowed_tools: Some("Read Edit".into()),
                disallowed_tools: None,
                add_dir: Some("/work".into()),
                system_prompt: Some("You are a solver.".into()),
                append_system_prompt: Some("Stay concise.".into()),
                software: None,
            },
            ..AgentManifest::default()
        };
        assert_eq!(
            argv(
                &manifest.arguments,
                None,
                &scope_tools(manifest.arguments.allowed_tools.as_deref()),
            ),
            [
                "claude",
                "--model",
                "opus",
                "--permission-mode",
                "plan",
                "--effort",
                "high",
                "--tools",
                "Read,Edit",
                "--allowed-tools",
                "Read,Edit,mcp__adi",
                "--add-dir",
                "/work",
                "--append-system-prompt",
                "You are a solver.\n\nStay concise.",
            ]
        );
    }

    /// ADI-57: `disallowed_tools` reaches `pty:claude` the same way it reaches
    /// `harness:claude-sdk` — right after `--allowed-tools`, as its own flag.
    #[test]
    fn disallowed_tools_reaches_the_engine_as_its_own_flag() {
        let config = PtyClaudeArguments {
            allowed_tools: Some("Bash".into()),
            disallowed_tools: Some("mcp__adi__Ask".into()),
            ..PtyClaudeArguments::default()
        };
        let argv = argv(&config, None, &scope_tools(config.allowed_tools.as_deref()));
        let at = argv
            .iter()
            .position(|a| a == "--disallowed-tools")
            .expect("--disallowed-tools");
        assert_eq!(argv[at + 1], "mcp__adi__Ask");
    }
}
