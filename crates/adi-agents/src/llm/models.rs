//! Live model discovery for CLI-backed LLM runtimes (Claude Code SDK/CLI, Codex CLI, and
//! Antigravity CLI), with fast static fallbacks when a CLI is unavailable or times out.
//!
//! Every probe is read-only and spends zero tokens:
//! * **Claude (`claude`)**: spawns `--print --input-format stream-json --output-format stream-json
//!   --verbose --no-session-persistence` and sends one `control_request` (`subtype: "initialize"`),
//!   reading `response.response.models` before terminating the child.
//! * **Codex (`codex`)**: spawns `app-server --listen stdio://` and sends JSON-RPC `initialize` +
//!   `model/list`, reading `result.data` before terminating the child.
//! * **Antigravity (`agy`)**: runs `agy models` and parses its tab-separated `<id>\t<label>` list.

use std::collections::{BTreeSet, HashMap};
use std::io::{BufRead, BufReader, Write};
use std::process::{Child, Command, Stdio};
use std::sync::{Mutex, OnceLock, mpsc};
use std::time::{Duration, Instant};

use adi_config::Config;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::backend::Backend;
use crate::backends::{ResolvedCli, resolve_cli_software};

/// Hard ceiling on waiting for an SDK/CLI model-list probe so an interactive or broken binary
/// never stalls the settings form.
const PROBE_TIMEOUT: Duration = Duration::from_secs(6);

/// How long a live SDK model list stays cached per `(runtime, program, args, settings)`.
const CACHE_TTL: Duration = Duration::from_secs(300);

/// One selectable model returned by an SDK/CLI or static fallback.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct BackendModelOption {
    pub id: String,
    pub label: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub description: String,
    #[serde(default)]
    pub is_default: bool,
}

/// Result of querying available models for a backend runtime + optional software install.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct BackendModels {
    pub models: Vec<BackendModelOption>,
    /// `"sdk"` when returned live by the installed SDK/CLI, or `"fallback"` when using built-in
    /// defaults.
    pub source: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

/// Canonical Claude model aliases (always shown first, with `opus` as default).
pub const CLAUDE_CANONICAL_MODELS: &[(&str, &str)] = &[
    ("opus", "Opus"),
    ("mythos", "Mythos"),
    ("haiku", "Haiku"),
    ("sonnet", "Sonnet"),
];

#[derive(Debug, Clone, Hash, PartialEq, Eq)]
struct CacheKey {
    runtime: String,
    program: String,
    leading_args: Vec<String>,
    settings: String,
    api_key_env: String,
}

fn cache() -> &'static Mutex<HashMap<CacheKey, (Instant, BackendModels)>> {
    static CACHE: OnceLock<Mutex<HashMap<CacheKey, (Instant, BackendModels)>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

/// Query available models for `runtime` using the resolved Installed Software installation
/// (or built-in fallback if the runtime has no CLI probe or the CLI fails/times out).
#[must_use]
pub fn list_backend_models(
    config: &Config,
    runtime: &Backend,
    software: Option<&str>,
    settings: Option<&str>,
    api_key_env: Option<&str>,
    refresh: bool,
) -> BackendModels {
    let settings_clean = settings.map(str::trim).unwrap_or_default();
    let api_key_env_clean = api_key_env.map(str::trim).unwrap_or_default();
    let path_env = adi_config::augmented_path();
    let cli = resolve_cli_software(config, runtime, software, Some(&path_env));

    let (program, leading_args) = match (&cli, runtime) {
        (Some(resolved), _) => (resolved.program.clone(), resolved.leading_args.clone()),
        (None, Backend::HarnessClaudeSdk | Backend::ProcessClaude | Backend::PtyClaude) => {
            ("claude".to_string(), Vec::new())
        }
        (None, Backend::ProcessCodex | Backend::PtyCodex) => ("codex".to_string(), Vec::new()),
        (None, Backend::ProcessAntigravity | Backend::PtyAntigravity) => {
            ("agy".to_string(), Vec::new())
        }
        (None, _) => {
            return BackendModels {
                models: Vec::new(),
                source: "fallback".to_string(),
                error: None,
            };
        }
    };

    let key = CacheKey {
        runtime: runtime.to_string(),
        program: program.clone(),
        leading_args: leading_args.clone(),
        settings: settings_clean.to_string(),
        api_key_env: api_key_env_clean.to_string(),
    };

    if !refresh
        && let Ok(guard) = cache().lock()
        && let Some((at, cached)) = guard.get(&key)
        && at.elapsed() < CACHE_TTL
    {
        return cached.clone();
    }

    let mut extra_env: Vec<(String, String)> = cli
        .as_ref()
        .map(|c: &ResolvedCli| {
            c.extra_env
                .iter()
                .map(|(k, v)| (k.clone(), v.clone()))
                .collect()
        })
        .unwrap_or_default();

    // Resolve the selected OAuth token / API key secret for Claude CLI probes so model
    // discovery runs against the same account the backend is configured to use.
    if matches!(
        runtime,
        Backend::HarnessClaudeSdk | Backend::ProcessClaude | Backend::PtyClaude
    ) && settings_clean.is_empty()
    {
        let secrets = adi_secrets::Secrets::with_config(config.clone());
        if !api_key_env_clean.is_empty() {
            match secrets.reveal(None, api_key_env_clean) {
                Ok(Some(value)) => {
                    extra_env.retain(|(k, _)| k != "CLAUDE_CODE_OAUTH_TOKEN");
                    extra_env.push(("CLAUDE_CODE_OAUTH_TOKEN".to_string(), value.clone()));
                    if api_key_env_clean != "CLAUDE_CODE_OAUTH_TOKEN" {
                        extra_env.push((api_key_env_clean.to_string(), value));
                    }
                }
                _ => {
                    return fallback_claude(Some(format!(
                        "Secret {api_key_env_clean} is not stored in Global Secrets."
                    )));
                }
            }
        } else if !extra_env
            .iter()
            .any(|(k, _)| k == "CLAUDE_CODE_OAUTH_TOKEN")
            && let Ok(Some(value)) = secrets.reveal(None, "CLAUDE_CODE_OAUTH_TOKEN")
        {
            extra_env.push(("CLAUDE_CODE_OAUTH_TOKEN".to_string(), value));
        }
    }

    let result = match runtime {
        Backend::HarnessClaudeSdk | Backend::ProcessClaude | Backend::PtyClaude => {
            match probe_claude_models(
                &program,
                &leading_args,
                settings_clean,
                &path_env,
                &extra_env,
            ) {
                Ok(models) if !models.is_empty() => BackendModels {
                    models,
                    source: "sdk".to_string(),
                    error: None,
                },
                Ok(_) => fallback_claude(Some("Claude SDK returned no models.".to_string())),
                Err(err) => fallback_claude(Some(err)),
            }
        }
        Backend::ProcessCodex | Backend::PtyCodex => {
            match probe_codex_models(&program, &leading_args, &path_env, &extra_env) {
                Ok(models) if !models.is_empty() => BackendModels {
                    models,
                    source: "sdk".to_string(),
                    error: None,
                },
                Ok(_) => fallback_codex(Some("Codex returned no models.".to_string())),
                Err(err) => fallback_codex(Some(err)),
            }
        }
        Backend::ProcessAntigravity | Backend::PtyAntigravity => {
            match probe_antigravity_models(
                &program,
                &leading_args,
                settings_clean,
                &path_env,
                &extra_env,
            ) {
                Ok(models) if !models.is_empty() => BackendModels {
                    models,
                    source: "sdk".to_string(),
                    error: None,
                },
                Ok(_) => fallback_antigravity(Some("Antigravity returned no models.".to_string())),
                Err(err) => fallback_antigravity(Some(err)),
            }
        }
        _ => BackendModels {
            models: Vec::new(),
            source: "fallback".to_string(),
            error: None,
        },
    };

    // Only cache live SDK hits so installing/fixing a CLI is picked up immediately.
    if result.source == "sdk"
        && let Ok(mut guard) = cache().lock()
    {
        guard.insert(key, (Instant::now(), result.clone()));
    }

    result
}

fn fallback_claude(error: Option<String>) -> BackendModels {
    BackendModels {
        models: CLAUDE_CANONICAL_MODELS
            .iter()
            .enumerate()
            .map(|(index, (id, label))| BackendModelOption {
                id: (*id).to_string(),
                label: (*label).to_string(),
                description: String::new(),
                is_default: index == 0,
            })
            .collect(),
        source: "fallback".to_string(),
        error,
    }
}

fn fallback_codex(error: Option<String>) -> BackendModels {
    BackendModels {
        models: vec![BackendModelOption {
            id: "gpt-5-codex".to_string(),
            label: "gpt-5-codex".to_string(),
            description: String::new(),
            is_default: true,
        }],
        source: "fallback".to_string(),
        error,
    }
}

fn fallback_antigravity(error: Option<String>) -> BackendModels {
    let models = [
        "gemini-4-neon-high",
        "gemini-4-argon-high",
        "gemini-3.8-flash-high",
        "claude-opus-5-5-medium",
        "claude-sonnet-5-5-medium",
    ]
    .into_iter()
    .enumerate()
    .map(|(index, id)| BackendModelOption {
        id: id.to_string(),
        label: id.to_string(),
        description: String::new(),
        is_default: index == 0,
    })
    .collect();
    BackendModels {
        models,
        source: "fallback".to_string(),
        error,
    }
}

fn expand_settings(value: &str) -> String {
    if value.starts_with('{') {
        return value.to_string();
    }
    crate::launch::expand_home(value).map_or_else(|| value.to_string(), |p| p.display().to_string())
}

fn probe_claude_models(
    program: &str,
    leading_args: &[String],
    settings: &str,
    path_env: &str,
    extra_env: &[(String, String)],
) -> Result<Vec<BackendModelOption>, String> {
    let mut cmd = Command::new(program);
    cmd.args(leading_args)
        .args([
            "--print",
            "--input-format",
            "stream-json",
            "--output-format",
            "stream-json",
            "--verbose",
            "--no-session-persistence",
        ])
        .env("PATH", path_env)
        .envs(extra_env.iter().map(|(k, v)| (k, v)))
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    if !settings.is_empty() {
        cmd.args(["--settings", &expand_settings(settings)]);
    }

    let mut child = cmd
        .spawn()
        .map_err(|e| format!("couldn't launch {program}: {e}"))?;

    if let Some(mut stdin) = child.stdin.take() {
        let req = serde_json::json!({
            "type": "control_request",
            "request_id": "adi-models",
            "request": { "subtype": "initialize" }
        });
        let _ = writeln!(stdin, "{req}");
        let _ = stdin.flush();
        // Keep stdin open briefly by moving it into the helper only? No — dropping stdin after
        // initialize can cause EOF before response in some builds, so keep handle alive until done.
        let line = read_matching_line(&mut child, |line| {
            serde_json::from_str::<Value>(line)
                .ok()
                .filter(|v| v.get("type").and_then(Value::as_str) == Some("control_response"))
        });
        drop(stdin);
        stop_child(child);
        let value = line?;
        return Ok(parse_claude_initialize(&value));
    }

    stop_child(child);
    Err("Claude CLI stdin was unavailable.".to_string())
}

fn probe_codex_models(
    program: &str,
    leading_args: &[String],
    path_env: &str,
    extra_env: &[(String, String)],
) -> Result<Vec<BackendModelOption>, String> {
    let mut cmd = Command::new(program);
    cmd.args(leading_args)
        .args(["app-server", "--listen", "stdio://"])
        .env("PATH", path_env)
        .env("RUST_LOG", "error")
        .envs(extra_env.iter().map(|(k, v)| (k, v)))
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());

    let mut child = cmd
        .spawn()
        .map_err(|e| format!("couldn't launch {program}: {e}"))?;

    if let Some(mut stdin) = child.stdin.take() {
        let init = serde_json::json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "initialize",
            "params": {
                "clientInfo": { "name": "adi", "version": env!("CARGO_PKG_VERSION") },
                "capabilities": {}
            }
        });
        let list = serde_json::json!({
            "jsonrpc": "2.0",
            "id": 2,
            "method": "model/list",
            "params": {}
        });
        let _ = writeln!(stdin, "{init}");
        let _ = writeln!(stdin, "{list}");
        let _ = stdin.flush();

        let line = read_matching_line(&mut child, |line| {
            serde_json::from_str::<Value>(line)
                .ok()
                .filter(|v| v.get("id").and_then(Value::as_u64) == Some(2))
        });
        drop(stdin);
        stop_child(child);
        let value = line?;
        return Ok(parse_codex_model_list(&value));
    }

    stop_child(child);
    Err("Codex CLI stdin was unavailable.".to_string())
}

fn probe_antigravity_models(
    program: &str,
    leading_args: &[String],
    settings: &str,
    path_env: &str,
    extra_env: &[(String, String)],
) -> Result<Vec<BackendModelOption>, String> {
    let mut cmd = Command::new(program);
    cmd.args(leading_args);
    if !settings.is_empty() {
        cmd.args(["--settings", &expand_settings(settings)]);
    }
    cmd.arg("models")
        .env("PATH", path_env)
        .envs(extra_env.iter().map(|(k, v)| (k, v)))
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());

    let mut child = cmd
        .spawn()
        .map_err(|e| format!("couldn't launch {program}: {e}"))?;

    let Some(stdout) = child.stdout.take() else {
        stop_child(child);
        return Err("Antigravity CLI stdout was unavailable.".to_string());
    };

    let (tx, rx) = mpsc::channel();
    std::thread::spawn(move || {
        let mut out = String::new();
        let mut reader = BufReader::new(stdout);
        let mut line = String::new();
        while reader.read_line(&mut line).unwrap_or(0) > 0 {
            out.push_str(&line);
            line.clear();
        }
        let _ = tx.send(out);
    });

    let output = rx
        .recv_timeout(PROBE_TIMEOUT)
        .map_err(|_| "Timed out waiting for Antigravity models.".to_string());
    stop_child(child);
    Ok(parse_antigravity_models(&output?))
}

fn read_matching_line<T, F>(child: &mut Child, matcher: F) -> Result<T, String>
where
    T: Send + 'static,
    F: Fn(&str) -> Option<T> + Send + 'static,
{
    let Some(stdout) = child.stdout.take() else {
        return Err("CLI stdout was unavailable.".to_string());
    };
    let (tx, rx) = mpsc::channel();
    std::thread::spawn(move || {
        let reader = BufReader::new(stdout);
        for line in reader.lines().map_while(Result::ok) {
            if let Some(found) = matcher(&line) {
                let _ = tx.send(found);
                break;
            }
        }
    });
    rx.recv_timeout(PROBE_TIMEOUT)
        .map_err(|_| "Timed out waiting for SDK response.".to_string())
}

fn stop_child(mut child: Child) {
    let _ = child.kill();
    let _ = child.wait();
}

/// Parse Claude SDK `control_response` into selectable models.
///
/// Always keeps the four canonical aliases (`opus`, `mythos`, `haiku`, `sonnet`) at the top with
/// `opus` as default, enriching their display labels/descriptions from the live SDK response, then
/// appends any additional models reported by the SDK.
pub(crate) fn parse_claude_initialize(value: &Value) -> Vec<BackendModelOption> {
    let raw = value
        .pointer("/response/response/models")
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or(&[]);

    // Index live SDK metadata by id and by family prefix (so e.g. `claude-mythos-5-2` enriches the
    // canonical `mythos` alias when the SDK only lists concrete mythos ids).
    let mut sdk_items: Vec<(String, String, String)> = Vec::new();
    for item in raw {
        let Some(id) = item
            .get("value")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty() && *s != "default")
        else {
            continue;
        };
        let label = item
            .get("displayName")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(id)
            .to_string();
        let description = item
            .get("description")
            .and_then(Value::as_str)
            .map(str::trim)
            .unwrap_or_default()
            .to_string();
        sdk_items.push((id.to_string(), label, description));
    }

    let mut out = Vec::new();
    let mut seen = BTreeSet::new();

    for (index, (alias, fallback_label)) in CLAUDE_CANONICAL_MODELS.iter().enumerate() {
        let matched = sdk_items.iter().find(|(id, _, _)| id == alias).or_else(|| {
            sdk_items
                .iter()
                .find(|(id, _, _)| id.starts_with(&format!("claude-{alias}-")))
        });
        let (label, description) = match matched {
            Some((_, lbl, desc)) => (lbl.clone(), desc.clone()),
            None => ((*fallback_label).to_string(), String::new()),
        };
        seen.insert((*alias).to_string());
        out.push(BackendModelOption {
            id: (*alias).to_string(),
            label,
            description,
            is_default: index == 0,
        });
    }

    for (id, label, description) in sdk_items {
        if seen.insert(id.clone()) {
            out.push(BackendModelOption {
                id,
                label,
                description,
                is_default: false,
            });
        }
    }

    out
}

pub(crate) fn parse_codex_model_list(value: &Value) -> Vec<BackendModelOption> {
    let raw = value
        .pointer("/result/data")
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or(&[]);

    let mut out = Vec::new();
    let mut seen = BTreeSet::new();
    for item in raw {
        if item.get("hidden").and_then(Value::as_bool).unwrap_or(false) {
            continue;
        }
        let Some(id) = item
            .get("model")
            .or_else(|| item.get("id"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        else {
            continue;
        };
        if !seen.insert(id.to_string()) {
            continue;
        }
        let label = item
            .get("displayName")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(id)
            .to_string();
        let description = item
            .get("description")
            .and_then(Value::as_str)
            .map(str::trim)
            .unwrap_or_default()
            .to_string();
        let is_default = item
            .get("isDefault")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        out.push(BackendModelOption {
            id: id.to_string(),
            label,
            description,
            is_default,
        });
    }
    if !out.is_empty() && !out.iter().any(|m| m.is_default) {
        out[0].is_default = true;
    }
    out
}

pub(crate) fn parse_antigravity_models(stdout: &str) -> Vec<BackendModelOption> {
    let mut out = Vec::new();
    let mut seen = BTreeSet::new();
    for line in stdout.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with("Fetching ") {
            continue;
        }
        let Some((raw_id, raw_label)) = trimmed.split_once('\t') else {
            continue;
        };
        let id = raw_id.trim();
        let label = raw_label.trim();
        if id.is_empty() || id.contains(' ') || !seen.insert(id.to_string()) {
            continue;
        }
        out.push(BackendModelOption {
            id: id.to_string(),
            label: if label.is_empty() {
                id.to_string()
            } else {
                label.to_string()
            },
            description: String::new(),
            is_default: out.is_empty(),
        });
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn claude_parse_puts_canonical_models_first_with_opus_default() {
        let payload = serde_json::json!({
            "type": "control_response",
            "response": {
                "response": {
                    "models": [
                        { "value": "default", "displayName": "Default", "resolvedModel": "claude-opus-5-5" },
                        { "value": "opus", "displayName": "Opus 5.5", "description": "Complex work" },
                        { "value": "fable", "displayName": "Fable 5.2", "description": "Toughest" },
                        { "value": "sonnet", "displayName": "Sonnet 5.5", "description": "Efficient" },
                        { "value": "haiku", "displayName": "Haiku 5.5", "description": "Fastest" },
                        { "value": "claude-mythos-5-2", "displayName": "Mythos 5.2", "description": "" }
                    ]
                }
            }
        });
        let models = parse_claude_initialize(&payload);
        let ids: Vec<&str> = models.iter().map(|m| m.id.as_str()).collect();
        assert_eq!(
            ids,
            vec![
                "opus",
                "mythos",
                "haiku",
                "sonnet",
                "fable",
                "claude-mythos-5-2"
            ]
        );
        assert!(models[0].is_default);
        assert_eq!(models[0].label, "Opus 5.5");
        assert_eq!(models[1].label, "Mythos 5.2");
    }

    #[test]
    fn codex_parse_skips_hidden_and_keeps_default() {
        let payload = serde_json::json!({
            "jsonrpc": "2.0",
            "id": 2,
            "result": {
                "data": [
                    { "model": "gpt-6.1-terra", "displayName": "GPT-6.1 Terra", "description": "Fast", "isDefault": true, "hidden": false },
                    { "model": "internal-hidden", "displayName": "Hidden", "hidden": true },
                    { "model": "gpt-6-astra", "displayName": "GPT-6 Astra", "hidden": false }
                ]
            }
        });
        let models = parse_codex_model_list(&payload);
        assert_eq!(models.len(), 2);
        assert_eq!(models[0].id, "gpt-6.1-terra");
        assert!(models[0].is_default);
        assert_eq!(models[1].id, "gpt-6-astra");
    }

    #[test]
    fn antigravity_parse_reads_tab_separated_lines() {
        let out = "Fetching available models...\ngemini-4-neon-high\tGemini 4 Neon (High)\nclaude-opus-5-5-high\tClaude Opus 5.5 (High)\n";
        let models = parse_antigravity_models(out);
        assert_eq!(models.len(), 2);
        assert_eq!(models[0].id, "gemini-4-neon-high");
        assert_eq!(models[0].label, "Gemini 4 Neon (High)");
        assert!(models[0].is_default);
        assert_eq!(models[1].id, "claude-opus-5-5-high");
    }
}
