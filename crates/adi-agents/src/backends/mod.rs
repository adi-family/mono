pub(crate) mod adi_events;
pub(crate) mod antigravity_stream;
pub(crate) mod claude_stream;
pub(crate) mod codex_home;
pub(crate) mod codex_stream;
pub(crate) mod detached;
pub(crate) mod harness;
// A `Bash` command that outlives the turn that started it, and the wake that reports it.
pub(crate) mod jobs;
// The MCP door into [`harness::tools`], for the Claude engines whose loop — and whose tool set — is
// their own. A sibling of `harness` rather than a child: it serves that table, it is not part of it.
pub(crate) mod mcp;
// The MCP *client*: an agent's own servers, reached from this process for the one kind of agent
// whose engine is not handed them — a code-only one, whose scripts call them.
pub(crate) mod mcp_hub;
pub(crate) mod process;
pub(crate) mod pty;
// The interpreters a conversation keeps between `PyCode` and `TsCode` calls. Beside `shell` because
// they share that state, and for the same reason not under one engine: every engine reaches them.
#[cfg(unix)]
pub(crate) mod interpreter;
// Code-only: what the one tool of such an agent says about the tools it replaced, and the door a
// cell calls them through. Unix only because the interpreters are.
#[cfg(unix)]
pub(crate) mod code_only;
// The shell a conversation keeps between commands. Here rather than under one engine because two
// engines reach it: the adi loop's own `Bash` runs through it, and the Claude CLI's `Bash` is bent
// through it by the hook the runner installs.
pub(crate) mod shell;

pub(crate) fn push_option(argv: &mut Vec<String>, flag: &str, value: Option<&str>) {
    if let Some(value) = value.map(str::trim).filter(|value| !value.is_empty()) {
        argv.extend([flag.into(), value.into()]);
    }
}

/// Quiet the Codex CLI's `tracing` output, for any run that opens it.
///
/// Codex defaults to `INFO` on stderr, and at `INFO` it narrates itself: every HTTP request, the
/// models cache, the shell snapshot, and two `codex_otel` events per phase that carry the logged-in
/// account's **id and email address**. A one-line answer arrived behind a hundred and twenty lines
/// of it — in a pty pane, on screen; headless, merged into the run's log, where it used to be
/// handed to the reader as the agent's answer (see [`codex_stream`], which is the other half of
/// this fix). None of it is ADI's to show, and all of it is `RUST_LOG` away.
///
/// `error` rather than `off`, because a Codex that fails to start should still be able to say so.
/// An agent that sets `RUST_LOG` itself is left alone: asking for the wall is a legitimate thing to
/// want while debugging one of these runs, and this is a default, not a policy.
pub(crate) fn quiet_codex_env(env: &mut Vec<(String, String)>) {
    if env.iter().any(|(name, _)| name == "RUST_LOG") {
        return;
    }
    env.push(("RUST_LOG".to_string(), "error".to_string()));
}

/// Push one run's tool surface onto a Claude CLI command line — the same two flags, in the same
/// order, for every engine that speaks this CLI (see [`mcp::ToolScope`] for what each one does).
///
/// `--tools` is pushed *always*, empty included: an empty value is the CLI's spelling of "no
/// built-ins at all", and it is exactly the case [`push_option`] would drop — leaving the flag off
/// hands the run every built-in the engine ships, which is the opposite of what was asked for.
pub(crate) fn push_tool_scope(argv: &mut Vec<String>, scope: &mcp::ToolScope) {
    argv.extend(["--tools".to_string(), scope.builtins.clone()]);
    push_option(argv, "--allowed-tools", Some(&scope.allowed));
}

/// Push `--disallowed-tools`, when the agent named one (ADI-57).
///
/// Passed straight through — the CLI parses the same comma-or-space syntax `--allowed-tools`
/// does, so there is nothing to normalise here. Confirmed against the real CLI (2.1.280): a name
/// here, built-in or `mcp__<server>__<tool>`, is dropped from the `init` event's own `tools`
/// array, not merely refused when called — which is what [`push_tool_scope`]'s `--allowed-tools`
/// can never do for an MCP tool, since that flag only pre-approves, never un-declares.
pub(crate) fn push_disallowed_tools(argv: &mut Vec<String>, value: Option<&str>) {
    push_option(argv, "--disallowed-tools", value);
}

/// Point a Claude CLI command at this run's own MCP server — ADI's tools, served by [`mcp`].
///
/// `--strict-mcp-config` always rides with it: without that flag the machine's own MCP
/// configuration loads too, and an agent's tool surface would quietly depend on whatever the person
/// at this keyboard happens to have installed.
pub(crate) fn push_mcp_config(argv: &mut Vec<String>, mcp: Option<&str>) {
    if let Some(mcp) = mcp {
        argv.extend([
            "--mcp-config".to_string(),
            mcp.to_string(),
            "--strict-mcp-config".to_string(),
        ]);
    }
}

/// Resolved CLI binary from [`adi_config::software::SoftwareRegistry`]: executable path, optional
/// leading arguments (for wrapper/manual installs), and optional extra environment variables.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ResolvedCli {
    pub program: String,
    pub leading_args: Vec<String>,
    pub extra_env: std::collections::BTreeMap<String, String>,
}

/// Map a CLI-backed runtime to its slugged category in Installed Software and its fallback bare
/// executable name on `PATH`.
#[must_use]
pub(crate) fn software_category(
    backend: &crate::backend::Backend,
) -> Option<(&'static str, &'static str)> {
    use crate::backend::Backend;
    match backend {
        Backend::HarnessClaudeSdk | Backend::ProcessClaude | Backend::PtyClaude => {
            Some(("claude-code", "claude"))
        }
        Backend::ProcessCodex | Backend::PtyCodex => Some(("codex", "codex")),
        Backend::ProcessAntigravity | Backend::PtyAntigravity => Some(("antigravity", "agy")),
        Backend::HarnessAdi | Backend::Other(_) => None,
    }
}

/// Resolve the CLI binary for `backend` using Installed Software (`SoftwareRegistry`):
///
/// 1. If the backend explicitly pinned `selected_id`, resolve that exact installation.
/// 2. Else if the operator explicitly set a default for that category in `software/config.toml`,
///    resolve that default (fast path: skips full system scan when no override is saved).
/// 3. Else if the fallback bare binary is already on `path_env`, return `None` so normal `PATH`
///    lookup runs untouched (preserving agent `path` overrides and isolated test harnesses).
/// 4. Else fall back to `SoftwareRegistry::resolve(category)` to catch tools installed outside
///    `PATH` (e.g. `~/.claude/local`).
#[must_use]
pub(crate) fn resolve_cli_software(
    config: &adi_config::Config,
    backend: &crate::backend::Backend,
    selected_id: Option<&str>,
    path_env: Option<&str>,
) -> Option<ResolvedCli> {
    let (category, fallback_bin) = software_category(backend)?;
    let registry = adi_config::software::SoftwareRegistry::with_config(config.clone());
    let selected = selected_id.map(str::trim).filter(|id| !id.is_empty());

    let install = if let Some(id) = selected {
        registry.resolve_id(category, id)
    } else if let Some(explicit) = registry.explicit_default(category) {
        Some(explicit)
    } else if path_env.is_some_and(|p| binary_on_path(fallback_bin, p)) {
        None
    } else {
        registry.resolve(category)
    }?;

    Some(ResolvedCli {
        program: install.path,
        leading_args: install.args,
        extra_env: install.env,
    })
}

/// Replace `argv[0]` with `cli.program` and splice `cli.leading_args` immediately after it.
pub(crate) fn apply_cli_prefix(argv: &mut Vec<String>, cli: Option<&ResolvedCli>) {
    let Some(cli) = cli else {
        return;
    };
    if argv.is_empty() {
        return;
    }
    argv[0].clone_from(&cli.program);
    if !cli.leading_args.is_empty() {
        let rest = argv.split_off(1);
        argv.extend(cli.leading_args.iter().cloned());
        argv.extend(rest);
    }
}

fn binary_on_path(name: &str, path_env: &str) -> bool {
    for dir in std::env::split_paths(path_env) {
        if dir.as_os_str().is_empty() {
            continue;
        }
        let candidate = dir.join(name);
        if is_exec(&candidate) {
            return true;
        }
        #[cfg(windows)]
        if is_exec(&dir.join(format!("{name}.exe"))) {
            return true;
        }
    }
    false
}

fn is_exec(path: &std::path::Path) -> bool {
    let Ok(meta) = path.metadata() else {
        return false;
    };
    if !meta.is_file() {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt as _;
        meta.permissions().mode() & 0o111 != 0
    }
    #[cfg(not(unix))]
    {
        true
    }
}

/// Build a single NDJSON `user` message for `claude --print --input-format stream-json` carrying
/// inline base64 image blocks followed by the turn's text.
///
/// `Ok(None)` only when there are no images, so the caller passes the prompt positionally.
///
/// # Errors
/// [`Error::Launch`](crate::error::Error::Launch) when an attached image cannot be read or is not one of the four types a
/// request body carries. Never skipped: the message already tells the model the images are "above",
/// so a turn sent without one would point it at a picture that is not there.
pub(crate) fn claude_stream_json_input(
    message: &str,
    image_paths: &[std::path::PathBuf],
) -> crate::error::Result<Option<Vec<u8>>> {
    use base64::Engine as _;

    if image_paths.is_empty() {
        return Ok(None);
    }

    let mut content: Vec<serde_json::Value> = Vec::with_capacity(image_paths.len() + 1);
    for path in image_paths {
        let media_type = crate::store::image_media_type(path).ok_or_else(|| {
            crate::error::Error::Launch(format!(
                "attached image {} is not a png, jpeg, webp or gif",
                path.display()
            ))
        })?;
        let bytes = std::fs::read(path).map_err(|e| {
            crate::error::Error::Launch(format!(
                "couldn't read attached image {}: {e}",
                path.display()
            ))
        })?;
        content.push(serde_json::json!({
            "type": "image",
            "source": {
                "type": "base64",
                "media_type": media_type,
                "data": base64::engine::general_purpose::STANDARD.encode(bytes),
            },
        }));
    }

    let text = message.trim();
    if !text.is_empty() {
        content.push(serde_json::json!({
            "type": "text",
            "text": text,
        }));
    }

    let envelope = serde_json::json!({
        "type": "user",
        "message": {
            "role": "user",
            "content": content,
        },
    });
    let mut payload = serde_json::to_vec(&envelope).map_err(|e| {
        crate::error::Error::Launch(format!("couldn't encode the turn for claude: {e}"))
    })?;
    payload.push(b'\n');
    Ok(Some(payload))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::backend::Backend;
    use adi_config::Config;
    use adi_config::software::{ManualSoftware, SoftwareRegistry};
    use std::collections::BTreeMap;

    #[test]
    fn apply_cli_prefix_replaces_program_and_splices_leading_args() {
        let mut argv = vec!["claude".into(), "--print".into(), "hi".into()];
        let cli = ResolvedCli {
            program: "/opt/custom/claude-wrap".into(),
            leading_args: vec!["--profile".into(), "work".into()],
            extra_env: BTreeMap::new(),
        };
        apply_cli_prefix(&mut argv, Some(&cli));
        assert_eq!(
            argv,
            vec![
                "/opt/custom/claude-wrap",
                "--profile",
                "work",
                "--print",
                "hi"
            ]
        );
    }

    #[test]
    #[cfg(unix)]
    fn resolve_cli_software_honors_explicit_selection_and_saved_default() {
        use std::os::unix::fs::PermissionsExt as _;

        let dir = std::env::temp_dir().join(format!("adi-cli-resolve-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let store = dir.join("store");
        let bin = dir.join("bin");
        std::fs::create_dir_all(&bin).unwrap();
        let custom_claude = bin.join("claude-work");
        std::fs::write(&custom_claude, "#!/bin/sh\necho 2.9.0\n").unwrap();
        let mut perms = std::fs::metadata(&custom_claude).unwrap().permissions();
        perms.set_mode(0o755);
        std::fs::set_permissions(&custom_claude, perms).unwrap();

        let cfg = Config::with_root(&store);
        let registry = SoftwareRegistry::with_config(cfg.clone());
        let mut env = BTreeMap::new();
        env.insert("CLAUDE_PROFILE".into(), "work".into());
        let saved = registry
            .save_manual(
                ManualSoftware {
                    id: String::new(),
                    category: "claude-code".into(),
                    label: "Work Claude".into(),
                    path: custom_claude.to_string_lossy().into_owned(),
                    args: vec!["--flag".into()],
                    env,
                    version_args: vec![],
                    notes: String::new(),
                    created_at: 0,
                    updated_at: 0,
                },
                None,
                false,
            )
            .unwrap();
        let entry_id = saved.id;

        // Explicit backend selection resolves directly to the manual binary + args + env.
        let resolved = resolve_cli_software(
            &cfg,
            &Backend::HarnessClaudeSdk,
            Some(&entry_id),
            Some(bin.to_str().unwrap()),
        )
        .expect("explicit selection resolves");
        assert_eq!(resolved.program, custom_claude.to_string_lossy());
        assert_eq!(resolved.leading_args, vec!["--flag"]);
        assert_eq!(
            resolved.extra_env.get("CLAUDE_PROFILE").map(String::as_str),
            Some("work")
        );

        // Saving it as the category default also makes Auto (selected_id = None) resolve to it.
        registry
            .set_default("claude-code", Some(&entry_id))
            .unwrap();
        let resolved_default = resolve_cli_software(
            &cfg,
            &Backend::HarnessClaudeSdk,
            None,
            Some("/usr/bin:/bin"),
        )
        .expect("explicit default resolves");
        assert_eq!(resolved_default.program, custom_claude.to_string_lossy());

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn claude_stream_json_input_encodes_images_and_text() {
        assert!(claude_stream_json_input("hi", &[]).unwrap().is_none());

        let dir = std::env::temp_dir().join(format!(
            "adi-claude-img-{}-{}",
            std::process::id(),
            crate::store::now_ms()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let png = dir.join("shot.png");
        let jpg = dir.join("photo.JPEG");
        std::fs::write(&png, b"\x89PNG").unwrap();
        std::fs::write(&jpg, b"\xff\xd8\xff").unwrap();

        let bytes = claude_stream_json_input("what is in these?", &[png, jpg])
            .expect("readable images")
            .expect("stream-json payload");
        assert!(bytes.ends_with(b"\n"), "must be newline-delimited JSON");

        let parsed: serde_json::Value = serde_json::from_slice(&bytes).expect("valid JSON");
        assert_eq!(parsed["type"], "user");
        assert_eq!(parsed["message"]["role"], "user");
        let content = parsed["message"]["content"]
            .as_array()
            .expect("content array");
        assert_eq!(content.len(), 3);
        assert_eq!(content[0]["type"], "image");
        assert_eq!(content[0]["source"]["type"], "base64");
        assert_eq!(content[0]["source"]["media_type"], "image/png");
        assert_eq!(content[0]["source"]["data"], "iVBORw==");
        assert_eq!(content[1]["type"], "image");
        assert_eq!(content[1]["source"]["media_type"], "image/jpeg");
        assert_eq!(content[1]["source"]["data"], "/9j/");
        assert_eq!(content[2]["type"], "text");
        assert_eq!(content[2]["text"], "what is in these?");

        let _ = std::fs::remove_dir_all(&dir);
    }

    /// The message already says the images are "above"; sending the turn without one would point
    /// the model at a picture that never arrived.
    #[test]
    fn claude_stream_json_input_refuses_an_image_it_cannot_send() {
        let dir = std::env::temp_dir().join(format!(
            "adi-claude-img-bad-{}-{}",
            std::process::id(),
            crate::store::now_ms()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let png = dir.join("shot.png");
        let pdf = dir.join("doc.pdf");
        std::fs::write(&png, b"\x89PNG").unwrap();
        std::fs::write(&pdf, b"%PDF").unwrap();

        assert!(claude_stream_json_input("hi", &[png.clone(), dir.join("missing.png")]).is_err());
        assert!(claude_stream_json_input("hi", &[png, pdf]).is_err());

        let _ = std::fs::remove_dir_all(&dir);
    }
}
