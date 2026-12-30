//! `process:claude` command construction (`claude --print`).

use crate::arguments::{
    ClaudeEffort, ClaudeOutputFormat, ClaudePermissionMode, ProcessClaudeArguments,
};
use crate::backends::mcp::ToolScope;
use crate::backends::{push_disallowed_tools, push_mcp_config, push_option, push_tool_scope};

pub(crate) fn argv(
    config: &ProcessClaudeArguments,
    message: Option<&str>,
    mcp: Option<&str>,
    tools: &ToolScope,
) -> Vec<String> {
    let mut argv = vec!["claude".to_string(), "--print".to_string()];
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
    // Default to a streamed event log so a run's progress (tool calls, thinking, metrics) is
    // captured and can be shown as a feed; an explicit format is respected unless stdin carries
    // `stream-json` (for inline images), which the CLI requires to pair with
    // `--output-format stream-json --verbose`.
    let output_format = if message.is_none() {
        ClaudeOutputFormat::StreamJson
    } else {
        config
            .output_format
            .unwrap_or(ClaudeOutputFormat::StreamJson)
    };
    match output_format {
        ClaudeOutputFormat::StreamJson => {
            argv.extend([
                "--output-format".to_string(),
                "stream-json".to_string(),
                "--verbose".to_string(),
            ]);
        }
        other => push_option(&mut argv, "--output-format", Some(other.as_str())),
    }
    if message.is_none() {
        argv.extend(["--input-format".to_string(), "stream-json".to_string()]);
    }
    push_tool_scope(&mut argv, tools);
    push_disallowed_tools(&mut argv, config.disallowed_tools.as_deref());
    if let Some(value) = config.max_budget_usd {
        push_option(&mut argv, "--max-budget-usd", Some(&value.to_string()));
    }
    push_option(
        &mut argv,
        "--fallback-model",
        config.fallback_model.as_deref(),
    );
    push_option(&mut argv, "--add-dir", config.add_dir.as_deref());

    let prompts = [
        config.system_prompt.as_deref(),
        config.append_system_prompt.as_deref(),
    ]
    .into_iter()
    .flatten()
    .map(str::trim)
    .filter(|value| !value.is_empty())
    .collect::<Vec<_>>();
    if !prompts.is_empty() {
        argv.extend(["--append-system-prompt".into(), prompts.join("\n\n")]);
    }
    push_mcp_config(&mut argv, mcp);
    if let Some(message) = message {
        // `--tools` / `--allowed-tools` are variadic, so end option parsing with `--` before the
        // positional prompt or it could be swallowed as another tool value.
        argv.push("--".to_string());
        argv.push(run_message(message));
    }
    argv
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
    use crate::AgentManifest;
    use crate::backends::mcp::scope_tools;

    #[test]
    fn argv_uses_print_mode_and_process_options() {
        let manifest = AgentManifest {
            backend: Some("process:claude".into()),
            arguments: ProcessClaudeArguments {
                model: Some("sonnet".into()),
                permission_mode: Some(ClaudePermissionMode::DontAsk),
                system_prompt: Some("You are a release agent.".into()),
                output_format: Some(ClaudeOutputFormat::Json),
                max_budget_usd: Some(2.5),
                effort: Some(ClaudeEffort::High),
                ..ProcessClaudeArguments::default()
            },
            ..AgentManifest::default()
        };
        assert_eq!(
            argv(
                &manifest.arguments,
                Some("prepare the release"),
                None,
                &scope_tools(manifest.arguments.allowed_tools.as_deref()),
            ),
            [
                "claude",
                "--print",
                "--model",
                "sonnet",
                "--permission-mode",
                "dontAsk",
                "--effort",
                "high",
                "--output-format",
                "json",
                "--tools",
                "",
                "--allowed-tools",
                "mcp__adi",
                "--max-budget-usd",
                "2.5",
                "--append-system-prompt",
                "You are a release agent.",
                "--",
                "prepare the release",
            ]
        );
    }

    #[test]
    fn argv_defaults_to_stream_json_so_a_run_emits_progress() {
        let argv = argv(
            &ProcessClaudeArguments::default(),
            Some("go"),
            None,
            &scope_tools(None),
        );
        let window = argv.windows(3).find(|w| w[0] == "--output-format");
        assert_eq!(
            window,
            Some(
                [
                    "--output-format".to_string(),
                    "stream-json".to_string(),
                    "--verbose".to_string()
                ]
                .as_slice()
            )
        );
    }

    #[test]
    fn argv_uses_stream_json_input_and_forces_stream_json_output_when_message_is_on_stdin() {
        let config = ProcessClaudeArguments {
            output_format: Some(ClaudeOutputFormat::Json),
            ..ProcessClaudeArguments::default()
        };
        let argv = argv(&config, None, None, &scope_tools(None));
        assert!(
            argv.windows(2)
                .any(|w| w == ["--input-format", "stream-json"])
        );
        assert!(
            argv.windows(3)
                .any(|w| w == ["--output-format", "stream-json", "--verbose"])
        );
        assert!(!argv.iter().any(|a| a == "--"));
    }

    /// ADI-57: `disallowed_tools` reaches `process:claude` the same way it reaches the other two
    /// Claude engines — right after `--allowed-tools`, as its own flag.
    #[test]
    fn disallowed_tools_reaches_the_engine_as_its_own_flag() {
        let config = ProcessClaudeArguments {
            allowed_tools: Some("Bash".into()),
            disallowed_tools: Some("mcp__adi__Ask".into()),
            ..ProcessClaudeArguments::default()
        };
        let argv = argv(
            &config,
            Some("go"),
            None,
            &scope_tools(config.allowed_tools.as_deref()),
        );
        let at = argv
            .iter()
            .position(|a| a == "--disallowed-tools")
            .expect("--disallowed-tools");
        assert_eq!(argv[at + 1], "mcp__adi__Ask");
    }
}
