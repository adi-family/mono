//! `/api/software/*` — auto-detected and manually configured installed software on this machine.
//!
//! Backed by [`adi_config::software::SoftwareRegistry`], which every ADI crate can also query
//! directly (`resolve("claude-code")`, `snapshot()`, …).

use std::collections::BTreeMap;
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::sync::{LazyLock, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use adi_config::Config;
use adi_config::software::{
    CustomCategory, InstallOrigin, ManualSoftware, ProbeResult, SoftwareCategory, SoftwareError,
    SoftwareInstall, SoftwareRegistry, SoftwareSnapshot,
};
use adi_secrets::Secrets;

use crate::types::{
    InstallSoftwareRequest, InstallSoftwareResponseDto, ProbeSoftwareRequest, SaveSoftwareRequest,
    SetSoftwareDefaultRequest, SoftwareAuthStatusDto, SoftwareCategoryDto, SoftwareInstallDto,
    SoftwareProbeDto, SoftwareRef, SoftwareStateDto, StartSoftwareAuthRequest,
    SubmitSoftwareAuthRequest,
};

use super::response::{FromBody, Response, error, ok_json};

/// `GET /api/software` — return the cached system snapshot merged with live manual entries and
/// defaults (instant when `<store>/software/cache.toml` exists), triggering a non-blocking
/// background rescan when the cache is older than [`adi_config::software::CACHE_STALE_SECS`].
#[must_use]
pub fn software(config: &Config) -> Response {
    let registry = SoftwareRegistry::with_config(config.clone());
    match registry.cached_snapshot() {
        Ok(snap) => {
            registry.refresh_cache_if_stale(snap.scanned_at);
            ok_json(&snapshot_dto(snap))
        }
        Err(err) => software_error(&err),
    }
}

/// `POST /api/software/rescan` — force a fresh system scan, update the cache, and return all
/// categories, auto-detected installations, manual entries, and resolved defaults.
#[must_use]
pub fn rescan_software(config: &Config) -> Response {
    let registry = SoftwareRegistry::with_config(config.clone());
    snapshot_response(&registry)
}

/// `POST /api/software/save` — create or update a manual installation, then return the fresh
/// snapshot.
#[must_use]
pub fn save_software(config: &Config, body: &[u8]) -> Response {
    let req = require!(body, SaveSoftwareRequest);
    let registry = SoftwareRegistry::with_config(config.clone());
    let custom_category =
        if req.category_name.trim().is_empty() && req.category_description.trim().is_empty() {
            None
        } else {
            Some(CustomCategory {
                slug: req.category.clone(),
                name: req.category_name,
                description: req.category_description,
            })
        };
    let entry = ManualSoftware {
        id: req.id,
        category: req.category,
        label: req.label,
        path: req.path,
        args: req.args,
        env: req.env,
        version_args: req.version_args,
        notes: req.notes,
        created_at: 0,
        updated_at: 0,
    };
    if let Err(err) = registry.save_manual(entry, custom_category, req.set_default) {
        return software_error(&err);
    }
    cached_snapshot_response(&registry)
}

/// `POST /api/software/delete` — remove a manual installation by id, then return the updated
/// snapshot from cache + live config.
#[must_use]
pub fn delete_software(config: &Config, body: &[u8]) -> Response {
    let req = require!(body, SoftwareRef);
    let registry = SoftwareRegistry::with_config(config.clone());
    match registry.delete_manual(&req.id) {
        Ok(true) => cached_snapshot_response(&registry),
        Ok(false) => error(
            404,
            &format!("no manual installation named {}", req.id.trim()),
        ),
        Err(err) => software_error(&err),
    }
}

/// `POST /api/software/default` — choose or clear the preferred installation for a category, then
/// return the updated snapshot from cache + live config.
#[must_use]
pub fn set_software_default(config: &Config, body: &[u8]) -> Response {
    let req = require!(body, SetSoftwareDefaultRequest);
    let registry = SoftwareRegistry::with_config(config.clone());
    if let Err(err) = registry.set_default(&req.category, req.id.as_deref()) {
        return software_error(&err);
    }
    cached_snapshot_response(&registry)
}

/// `POST /api/software/probe` — check whether a path exists, is executable, and report its
/// version output. Always returns 200 with the probe verdict inside.
#[must_use]
pub fn probe_software(config: &Config, body: &[u8]) -> Response {
    let req = require!(body, ProbeSoftwareRequest);
    let registry = SoftwareRegistry::with_config(config.clone());
    let probed = registry.probe_path(&req.path, &req.version_args);
    ok_json(&probe_dto(probed))
}

/// Optional test-only installer script override (`<script> <category>`) used by isolated E2E tests.
const TEST_INSTALLER_ENV: &str = "ADI_SOFTWARE_TEST_INSTALLER";

/// `POST /api/software/install` — install an allowlisted built-in AI CLI (`claude-code`, `codex`,
/// or `antigravity`), immediately rescan software, and return the refreshed snapshot.
#[must_use]
pub fn install_software(config: &Config, body: &[u8]) -> Response {
    let req = require!(body, InstallSoftwareRequest);
    let category = req.category.trim().to_string();
    if !matches!(category.as_str(), "claude-code" | "codex" | "antigravity") {
        return error(
            400,
            "unsupported install category — expected claude-code, codex, or antigravity",
        );
    }

    let (install_ok, raw_output, install_err) = run_software_installer(&category);
    let registry = SoftwareRegistry::with_config(config.clone());
    let snap = match registry.snapshot() {
        Ok(snap) => snap,
        Err(err) => return software_error(&err),
    };
    let installed = snap
        .installs
        .iter()
        .any(|inst| inst.category == category && inst.available);
    let ok = install_ok && installed;
    let err_msg = if ok {
        None
    } else {
        install_err.or_else(|| {
            Some(format!(
                "Installer finished, but {category} was not detected on this machine."
            ))
        })
    };

    ok_json(&InstallSoftwareResponseDto {
        ok,
        category,
        installed,
        output: truncate_output(&raw_output, 4000),
        error: err_msg,
        state: snapshot_dto(snap),
    })
}

// ---- Background PTY sign-in (`claude setup-token`, `codex login`, `agy login`) --------------

const CLAUDE_OAUTH_SECRET_NAME: &str = "CLAUDE_CODE_OAUTH_TOKEN";

#[derive(Debug, Clone, Default)]
struct AuthSessionState {
    status: String,
    auth_url: Option<String>,
    device_code: Option<String>,
    needs_code: bool,
    token_saved: bool,
    secret_name: Option<String>,
    error: Option<String>,
}

static AUTH_SESSIONS: LazyLock<Mutex<BTreeMap<String, AuthSessionState>>> =
    LazyLock::new(|| Mutex::new(BTreeMap::new()));

fn auth_session_name(category: &str) -> String {
    format!("setup-auth:{category}")
}

fn is_supported_auth_category(category: &str) -> bool {
    matches!(category, "claude-code" | "codex" | "antigravity")
}

fn auth_dto(category: &str, state: &AuthSessionState) -> SoftwareAuthStatusDto {
    SoftwareAuthStatusDto {
        category: category.to_string(),
        status: if state.status.is_empty() {
            "idle".to_string()
        } else {
            state.status.clone()
        },
        auth_url: state.auth_url.clone(),
        device_code: state.device_code.clone(),
        needs_code: state.needs_code,
        token_saved: state.token_saved,
        secret_name: state.secret_name.clone(),
        error: state.error.clone(),
    }
}

/// `POST /api/software/auth/start` — launch an interactive CLI sign-in command inside a background
/// PTY (`claude setup-token`, `codex login --device-auth`, or `agy login`), wait briefly for the
/// authorization link/code to appear, and return live status without ever leaking captured secrets.
#[must_use]
pub fn start_software_auth(config: &Config, secrets: &Secrets, body: &[u8]) -> Response {
    let req = require!(body, StartSoftwareAuthRequest);
    let category = req.category.trim().to_string();
    if !is_supported_auth_category(&category) {
        return error(
            400,
            "unsupported auth category — expected claude-code, codex, or antigravity",
        );
    }

    let session_name = auth_session_name(&category);
    let _ = adi_pty::stop(&session_name);

    let registry = SoftwareRegistry::with_config(config.clone());
    let Some(install) = registry.resolve(&category) else {
        let failed = AuthSessionState {
            status: "failed".to_string(),
            error: Some(format!("{category} is not installed on this machine.")),
            ..Default::default()
        };
        AUTH_SESSIONS
            .lock()
            .unwrap()
            .insert(category.clone(), failed.clone());
        return ok_json(&auth_dto(&category, &failed));
    };

    let mut argv: Vec<String> = vec![install.path.clone()];
    argv.extend(install.args.iter().cloned());
    match category.as_str() {
        "claude-code" => argv.push("setup-token".to_string()),
        "codex" => {
            argv.push("login".to_string());
            argv.push("--device-auth".to_string());
        }
        "antigravity" => {
            argv.push("login".to_string());
            argv.push("--no-browser".to_string());
        }
        _ => {}
    }

    let mut env: Vec<(String, String)> = vec![
        ("PATH".to_string(), adi_config::augmented_path()),
        ("NO_COLOR".to_string(), "1".to_string()),
        ("TERM".to_string(), "xterm-256color".to_string()),
    ];
    if let Ok(home) = std::env::var("HOME") {
        if !home.trim().is_empty() {
            env.push(("HOME".to_string(), home));
        }
    }
    #[cfg(not(windows))]
    env.push(("BROWSER".to_string(), noop_browser_bin().to_string()));
    for (k, v) in &install.env {
        env.push((k.clone(), v.clone()));
    }

    let cwd = std::env::var("HOME")
        .ok()
        .filter(|h| !h.trim().is_empty())
        .map(PathBuf::from)
        .filter(|p| p.is_dir())
        .or_else(|| std::env::current_dir().ok())
        .unwrap_or_else(std::env::temp_dir);

    if let Err(err) = adi_pty::launch(&session_name, &argv, &cwd, &env, &[]) {
        let failed = AuthSessionState {
            status: "failed".to_string(),
            error: Some(format!("Could not start sign-in command: {err}")),
            ..Default::default()
        };
        AUTH_SESSIONS
            .lock()
            .unwrap()
            .insert(category.clone(), failed.clone());
        return ok_json(&auth_dto(&category, &failed));
    }

    AUTH_SESSIONS.lock().unwrap().insert(
        category.clone(),
        AuthSessionState {
            status: "starting".to_string(),
            ..Default::default()
        },
    );

    let deadline = Instant::now() + Duration::from_millis(1600);
    let mut current = inspect_auth_session(config, secrets, &category);
    while Instant::now() < deadline
        && matches!(current.status.as_str(), "starting")
        && current.auth_url.is_none()
        && current.device_code.is_none()
    {
        thread::sleep(Duration::from_millis(100));
        current = inspect_auth_session(config, secrets, &category);
    }

    ok_json(&auth_dto(&category, &current))
}

/// `GET /api/software/auth/status?category=...` — poll the background CLI sign-in session.
#[must_use]
pub fn software_auth_status(config: &Config, secrets: &Secrets, category: &str) -> Response {
    let category = category.trim();
    if !is_supported_auth_category(category) {
        return error(
            400,
            "unsupported auth category — expected claude-code, codex, or antigravity",
        );
    }
    let state = inspect_auth_session(config, secrets, category);
    ok_json(&auth_dto(category, &state))
}

/// `POST /api/software/auth/submit` — write the browser authorization code to the running PTY
/// session, wait briefly for the token to be emitted, and save it encrypted in ADI's secrets store.
#[must_use]
pub fn submit_software_auth(config: &Config, secrets: &Secrets, body: &[u8]) -> Response {
    let req = require!(body, SubmitSoftwareAuthRequest);
    let category = req.category.trim().to_string();
    if !is_supported_auth_category(&category) {
        return error(
            400,
            "unsupported auth category — expected claude-code, codex, or antigravity",
        );
    }

    let existing = inspect_auth_session(config, secrets, &category);
    if existing.status == "completed" {
        return ok_json(&auth_dto(&category, &existing));
    }

    let session_name = auth_session_name(&category);
    if !adi_pty::is_running(&session_name) {
        let failed = AuthSessionState {
            status: "failed".to_string(),
            error: Some("Sign-in session is no longer running. Start it again.".to_string()),
            ..existing
        };
        AUTH_SESSIONS
            .lock()
            .unwrap()
            .insert(category.clone(), failed.clone());
        return ok_json(&auth_dto(&category, &failed));
    }

    if let Err(err) = adi_pty::send_keys(&session_name, req.code.trim(), "Enter") {
        let failed = AuthSessionState {
            status: "failed".to_string(),
            error: Some(format!("Could not send authorization code: {err}")),
            ..existing
        };
        AUTH_SESSIONS
            .lock()
            .unwrap()
            .insert(category.clone(), failed.clone());
        return ok_json(&auth_dto(&category, &failed));
    }

    let deadline = Instant::now() + Duration::from_millis(3200);
    let mut current = inspect_auth_session(config, secrets, &category);
    while Instant::now() < deadline && !matches!(current.status.as_str(), "completed" | "failed") {
        thread::sleep(Duration::from_millis(120));
        current = inspect_auth_session(config, secrets, &category);
    }

    ok_json(&auth_dto(&category, &current))
}

/// `POST /api/software/auth/cancel` — stop any running background CLI sign-in PTY session.
#[must_use]
pub fn cancel_software_auth(body: &[u8]) -> Response {
    let req = require!(body, StartSoftwareAuthRequest);
    let category = req.category.trim().to_string();
    if !is_supported_auth_category(&category) {
        return error(
            400,
            "unsupported auth category — expected claude-code, codex, or antigravity",
        );
    }
    let session_name = auth_session_name(&category);
    let _ = adi_pty::stop(&session_name);
    AUTH_SESSIONS.lock().unwrap().remove(&category);
    ok_json(&auth_dto(&category, &AuthSessionState::default()))
}

fn inspect_auth_session(config: &Config, secrets: &Secrets, category: &str) -> AuthSessionState {
    let mut state = AUTH_SESSIONS
        .lock()
        .unwrap()
        .get(category)
        .cloned()
        .unwrap_or_default();

    if state.status == "completed" {
        return state;
    }

    let session_name = auth_session_name(category);
    let screen = adi_pty::capture(&session_name);
    let running = adi_pty::is_running(&session_name);

    let Some(screen) = screen else {
        if state.status.is_empty() {
            state.status = "idle".to_string();
        }
        return state;
    };

    if let Some(url) = extract_auth_url(&screen) {
        state.auth_url = Some(url);
    }
    if let Some(code) = extract_device_code(&screen) {
        state.device_code = Some(code);
    }

    if category == "claude-code" {
        if let Some(token) = extract_claude_oauth_token(&screen) {
            match secrets.set(
                None,
                CLAUDE_OAUTH_SECRET_NAME,
                &token,
                Some("Claude OAuth token (connected via setup)"),
            ) {
                Ok(_) => {
                    let _ = adi_pty::stop(&session_name);
                    state.status = "completed".to_string();
                    state.token_saved = true;
                    state.secret_name = Some(CLAUDE_OAUTH_SECRET_NAME.to_string());
                    state.needs_code = false;
                    state.error = None;
                }
                Err(err) => {
                    let _ = adi_pty::stop(&session_name);
                    state.status = "failed".to_string();
                    state.error = Some(format!("Captured token, but could not save it: {err}"));
                }
            }
            AUTH_SESSIONS
                .lock()
                .unwrap()
                .insert(category.to_string(), state.clone());
            return state;
        }
    }

    if category == "codex" && codex_login_ready() {
        let _ = adi_pty::stop(&session_name);
        state.status = "completed".to_string();
        state.needs_code = false;
        state.error = None;
        AUTH_SESSIONS
            .lock()
            .unwrap()
            .insert(category.to_string(), state.clone());
        return state;
    }

    if category == "antigravity" && antigravity_login_ready(config) {
        let _ = adi_pty::stop(&session_name);
        state.status = "completed".to_string();
        state.needs_code = false;
        state.error = None;
        AUTH_SESSIONS
            .lock()
            .unwrap()
            .insert(category.to_string(), state.clone());
        return state;
    }

    let needs_code = matches!(category, "claude-code" | "antigravity")
        && (detect_needs_code(&screen) || state.auth_url.is_some());
    state.needs_code = needs_code;

    if running {
        if needs_code {
            state.status = "needs_code".to_string();
        } else if state.auth_url.is_some() || state.device_code.is_some() {
            state.status = "waiting_browser".to_string();
        } else if state.status.is_empty() {
            state.status = "starting".to_string();
        }
    } else if state.status != "completed" {
        if (category == "codex" && codex_login_ready())
            || (category == "antigravity" && antigravity_login_ready(config))
        {
            state.status = "completed".to_string();
            state.needs_code = false;
            state.error = None;
        } else {
            state.status = "failed".to_string();
            state.error = Some(extract_safe_error_line(&screen).unwrap_or_else(|| {
                match category {
                    "codex" => {
                        "Sign-in command exited before completing ChatGPT login. Try signing in manually below."
                            .to_string()
                    }
                    "antigravity" => {
                        "Sign-in command exited before completing Google sign-in. Try signing in manually below."
                            .to_string()
                    }
                    _ => {
                        "Sign-in command exited before producing a token. Paste a token manually below."
                            .to_string()
                    }
                }
            }));
        }
    }

    AUTH_SESSIONS
        .lock()
        .unwrap()
        .insert(category.to_string(), state.clone());
    state
}

#[cfg(not(windows))]
fn noop_browser_bin() -> &'static str {
    if std::path::Path::new("/usr/bin/true").is_file() {
        "/usr/bin/true"
    } else if std::path::Path::new("/bin/true").is_file() {
        "/bin/true"
    } else {
        "true"
    }
}

fn is_url_char(ch: char) -> bool {
    ch.is_ascii_alphanumeric()
        || matches!(
            ch,
            '-' | '.'
                | '_'
                | '~'
                | ':'
                | '/'
                | '?'
                | '#'
                | '['
                | ']'
                | '@'
                | '!'
                | '$'
                | '&'
                | '\''
                | '('
                | ')'
                | '*'
                | '+'
                | ','
                | ';'
                | '='
                | '%'
        )
}

fn is_token_char(ch: char) -> bool {
    ch.is_ascii_alphanumeric() || matches!(ch, '-' | '_')
}

/// Extract the OAuth sign-in URL from a `vt100` PTY screen capture, rejoining lines wrapped at
/// terminal width (120 cols). Prefers known provider auth hosts over incidental documentation links.
fn extract_auth_url(screen: &str) -> Option<String> {
    let lines: Vec<&str> = screen.lines().collect();
    let mut candidates: Vec<String> = Vec::new();

    for (idx, line) in lines.iter().enumerate() {
        let mut search_from = 0;
        while let Some(rel) = line[search_from..].find("https://") {
            let start = search_from + rel;
            let rest = &line[start..];
            let end_in_line = rest.find(|c: char| !is_url_char(c)).unwrap_or(rest.len());
            let mut url = rest[..end_in_line].to_string();

            // Rejoin continuation rows when the URL reached the end of this terminal row.
            if end_in_line == rest.len() {
                let mut prev_len = line.len();
                let mut next_idx = idx + 1;
                while next_idx < lines.len() {
                    let next_line = lines[next_idx];
                    if next_line.is_empty()
                        || next_line.starts_with(char::is_whitespace)
                        || next_line.starts_with("http://")
                        || next_line.starts_with("https://")
                        || next_line.ends_with(':')
                    {
                        break;
                    }
                    // Only join if the previous row looked wrapped (long row or ended mid-query/path)
                    // AND the next row is a single unbroken URL continuation token.
                    let prev_looks_wrapped = prev_len >= 60
                        || url.ends_with('=')
                        || url.ends_with('&')
                        || url.ends_with('%')
                        || url.ends_with('-')
                        || url.ends_with('_');
                    if !prev_looks_wrapped {
                        break;
                    }
                    let cont_end = next_line
                        .find(|c: char| !is_url_char(c))
                        .unwrap_or(next_line.len());
                    if cont_end == 0 || cont_end != next_line.len() {
                        break;
                    }
                    url.push_str(&next_line[..cont_end]);
                    prev_len = next_line.len();
                    next_idx += 1;
                }
            }

            let cleaned = url
                .trim_end_matches(|c: char| matches!(c, '.' | ',' | ')' | ']' | ';' | '"'))
                .to_string();
            if cleaned.len() > "https://a.b".len() {
                candidates.push(cleaned);
            }
            search_from = start + end_in_line.max(8);
            if search_from >= line.len() {
                break;
            }
        }
    }

    let preferred_prefixes = [
        "https://claude.ai/",
        "https://console.anthropic.com/",
        "https://auth.openai.com/",
        "https://accounts.google.com/",
    ];
    for prefix in preferred_prefixes {
        if let Some(found) = candidates.iter().find(|u| u.starts_with(prefix)) {
            return Some(found.clone());
        }
    }
    candidates.into_iter().next()
}

/// Extract a Claude OAuth token (`sk-ant-oat01-…`) from PTY screen text, rejoining terminal wraps.
fn extract_claude_oauth_token(screen: &str) -> Option<String> {
    let prefix = "sk-ant-oat01-";
    let lines: Vec<&str> = screen.lines().collect();

    for (idx, line) in lines.iter().enumerate() {
        let Some(start) = line.find(prefix) else {
            continue;
        };
        let rest = &line[start..];
        let end_in_line = rest.find(|c: char| !is_token_char(c)).unwrap_or(rest.len());
        let mut token = rest[..end_in_line].to_string();

        if end_in_line == rest.len() {
            let mut next_idx = idx + 1;
            while next_idx < lines.len() {
                let next_line = lines[next_idx];
                if next_line.is_empty()
                    || next_line.starts_with(char::is_whitespace)
                    || next_line.contains(char::is_whitespace)
                    || next_line.ends_with(':')
                {
                    break;
                }
                if !next_line.chars().all(is_token_char) {
                    break;
                }
                token.push_str(next_line);
                next_idx += 1;
            }
        }

        if token.len() >= 32 {
            return Some(token);
        }
    }
    None
}

fn codex_auth_path() -> Option<PathBuf> {
    if let Ok(codex_home) = std::env::var("CODEX_HOME") {
        let trimmed = codex_home.trim();
        if !trimmed.is_empty() {
            return Some(PathBuf::from(trimmed).join("auth.json"));
        }
    }
    let home = std::env::var("HOME").ok()?;
    if home.trim().is_empty() {
        return None;
    }
    Some(PathBuf::from(home).join(".codex").join("auth.json"))
}

fn codex_login_ready() -> bool {
    let Some(path) = codex_auth_path() else {
        return false;
    };
    let Ok(raw) = std::fs::read_to_string(path) else {
        return false;
    };
    let Ok(parsed) = serde_json::from_str::<serde_json::Value>(&raw) else {
        return false;
    };
    let has_token = |key: &str| {
        parsed
            .get("tokens")
            .and_then(|t| t.get(key))
            .and_then(serde_json::Value::as_str)
            .is_some_and(|s| !s.trim().is_empty())
    };
    has_token("id_token") || has_token("access_token")
}

fn antigravity_login_ready(config: &Config) -> bool {
    let Some(install) = SoftwareRegistry::with_config(config.clone()).resolve("antigravity") else {
        return false;
    };
    let mut cmd = Command::new(&install.path);
    cmd.args(&install.args)
        .args(["login", "--status"])
        .env("PATH", adi_config::augmented_path())
        .env("NO_COLOR", "1")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    for (k, v) in &install.env {
        cmd.env(k, v);
    }
    cmd.status().is_ok_and(|s| s.success())
}

/// Extract an uppercase device verification code like `ABCD-1234` / `WXYZ-12345` / `ABCD-EFGH` if present.
fn extract_device_code(screen: &str) -> Option<String> {
    let mut fallback: Option<String> = None;
    for word in screen.split_whitespace() {
        let trimmed = word.trim_matches(|c: char| !c.is_ascii_alphanumeric() && c != '-');
        if let Some((left, right)) = trimmed.split_once('-') {
            if right.contains('-') {
                continue;
            }
            let valid_chars = left
                .chars()
                .all(|c| c.is_ascii_uppercase() || c.is_ascii_digit())
                && right
                    .chars()
                    .all(|c| c.is_ascii_uppercase() || c.is_ascii_digit());
            if !valid_chars || !trimmed.chars().any(|c| c.is_ascii_uppercase()) {
                continue;
            }
            let has_digit = trimmed.chars().any(|c| c.is_ascii_digit());
            if has_digit && (4..=6).contains(&left.len()) && (4..=6).contains(&right.len()) {
                return Some(trimmed.to_string());
            }
            if left.len() == 4 && (4..=5).contains(&right.len()) && fallback.is_none() {
                fallback = Some(trimmed.to_string());
            }
        }
    }
    fallback
}

fn detect_needs_code(screen: &str) -> bool {
    let lower = screen.to_ascii_lowercase();
    lower.contains("paste code")
        || lower.contains("enter code")
        || lower.contains("authorization code")
        || lower.contains("code here")
        || lower.contains("paste the code")
}

/// Return the last concise diagnostic line from a failed PTY screen, redacting anything that looks
/// like an OAuth token or API key.
fn extract_safe_error_line(screen: &str) -> Option<String> {
    screen
        .lines()
        .rev()
        .map(str::trim)
        .find(|line| {
            !line.is_empty()
                && !line.contains("sk-ant-")
                && !line.contains("sk-proj-")
                && !line.starts_with("https://")
        })
        .map(|line| truncate_output(line, 240))
}

fn run_software_installer(category: &str) -> (bool, String, Option<String>) {
    if let Some(test_script) = std::env::var_os(TEST_INSTALLER_ENV).filter(|v| !v.is_empty()) {
        return exec_installer(Command::new(test_script).arg(category));
    }

    let path_env = adi_config::augmented_path();
    #[cfg(windows)]
    let mut cmd = match category {
        "claude-code" => {
            let mut c = Command::new("powershell");
            c.args([
                "-NoProfile",
                "-Command",
                "irm https://claude.ai/install.ps1 | iex",
            ]);
            c
        }
        "antigravity" => {
            let mut c = Command::new("powershell");
            c.args([
                "-NoProfile",
                "-Command",
                "irm https://antigravity.google/cli/install.ps1 | iex",
            ]);
            c
        }
        "codex" => {
            let mut c = Command::new("npm");
            c.args(["install", "-g", "@openai/codex"]);
            c
        }
        _ => return (false, String::new(), Some("unsupported category".into())),
    };

    #[cfg(not(windows))]
    let mut cmd = match category {
        "claude-code" => {
            let mut c = Command::new("sh");
            c.args(["-c", "curl -fsSL https://claude.ai/install.sh | bash"]);
            c
        }
        "antigravity" => {
            let mut c = Command::new("sh");
            c.args([
                "-c",
                "curl -fsSL https://antigravity.google/cli/install.sh | bash",
            ]);
            c
        }
        "codex" => {
            let mut c = Command::new("sh");
            c.args([
                "-c",
                "if command -v npm >/dev/null 2>&1; then npm install -g @openai/codex; \
                 elif command -v bun >/dev/null 2>&1; then bun install -g @openai/codex; \
                 else echo 'Neither npm nor bun is installed on this machine.' >&2; exit 127; fi",
            ]);
            c
        }
        _ => return (false, String::new(), Some("unsupported category".into())),
    };

    cmd.env("PATH", path_env);
    exec_installer(&mut cmd)
}

fn exec_installer(cmd: &mut Command) -> (bool, String, Option<String>) {
    cmd.stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    match cmd.output() {
        Ok(out) => {
            let mut combined = String::from_utf8_lossy(&out.stdout).into_owned();
            let err_text = String::from_utf8_lossy(&out.stderr);
            if !err_text.trim().is_empty() {
                if !combined.is_empty() && !combined.ends_with('\n') {
                    combined.push('\n');
                }
                combined.push_str(&err_text);
            }
            if out.status.success() {
                (true, combined, None)
            } else {
                let tail = combined
                    .lines()
                    .rev()
                    .find(|line| !line.trim().is_empty())
                    .map(str::trim)
                    .unwrap_or("installer exited with an error");
                (
                    false,
                    combined.clone(),
                    Some(format!("Install failed: {tail}")),
                )
            }
        }
        Err(err) => (
            false,
            String::new(),
            Some(format!("Could not launch installer: {err}")),
        ),
    }
}

fn truncate_output(raw: &str, max_chars: usize) -> String {
    let trimmed = raw.trim();
    if trimmed.chars().count() <= max_chars {
        return trimmed.to_string();
    }
    let tail: String = trimmed
        .chars()
        .rev()
        .take(max_chars)
        .collect::<Vec<_>>()
        .into_iter()
        .rev()
        .collect();
    format!("…{tail}")
}

fn snapshot_response(registry: &SoftwareRegistry) -> Response {
    match registry.snapshot() {
        Ok(snap) => ok_json(&snapshot_dto(snap)),
        Err(err) => software_error(&err),
    }
}

fn cached_snapshot_response(registry: &SoftwareRegistry) -> Response {
    match registry.cached_snapshot() {
        Ok(snap) => ok_json(&snapshot_dto(snap)),
        Err(err) => software_error(&err),
    }
}

fn software_error(err: &SoftwareError) -> Response {
    match err {
        SoftwareError::Invalid(msg) => error(400, msg),
        SoftwareError::Config(cfg) => error(500, &cfg.to_string()),
    }
}

fn snapshot_dto(snap: SoftwareSnapshot) -> SoftwareStateDto {
    SoftwareStateDto {
        categories: snap.categories.into_iter().map(category_dto).collect(),
        installs: snap.installs.into_iter().map(install_dto).collect(),
        scanned_at: snap.scanned_at,
    }
}

fn category_dto(cat: SoftwareCategory) -> SoftwareCategoryDto {
    SoftwareCategoryDto {
        slug: cat.slug,
        name: cat.name,
        group: cat.group,
        description: cat.description,
        binaries: cat.binaries,
        builtin: cat.builtin,
        default_id: cat.default_id,
    }
}

fn install_dto(inst: SoftwareInstall) -> SoftwareInstallDto {
    SoftwareInstallDto {
        id: inst.id,
        category: inst.category,
        label: inst.label,
        path: inst.path,
        resolved_path: inst.resolved_path,
        source: inst.source,
        origin: match inst.origin {
            InstallOrigin::Detected => "detected".to_string(),
            InstallOrigin::Manual => "manual".to_string(),
        },
        version: inst.version,
        available: inst.available,
        is_default: inst.is_default,
        args: inst.args,
        env: inst.env,
        version_args: inst.version_args,
        notes: inst.notes,
    }
}

fn probe_dto(probe: ProbeResult) -> SoftwareProbeDto {
    SoftwareProbeDto {
        path: probe.path,
        expanded_path: probe.expanded_path,
        exists: probe.exists,
        executable: probe.executable,
        resolved_path: probe.resolved_path,
        source: probe.source,
        version: probe.version,
        error: probe.error,
    }
}

impl FromBody for SaveSoftwareRequest {
    const EXPECTED: &'static str =
        "expected JSON body { \"category\": \"claude-code\", \"path\": \"/path/to/bin\", … }";

    fn is_complete(&self) -> bool {
        !self.category.trim().is_empty() && !self.path.trim().is_empty()
    }
}

impl FromBody for SoftwareRef {
    const EXPECTED: &'static str = "expected JSON body { \"id\": \"…\" }";

    fn is_complete(&self) -> bool {
        !self.id.trim().is_empty()
    }
}

impl FromBody for SetSoftwareDefaultRequest {
    const EXPECTED: &'static str =
        "expected JSON body { \"category\": \"claude-code\", \"id\"?: \"…\" }";

    fn is_complete(&self) -> bool {
        !self.category.trim().is_empty()
    }
}

impl FromBody for ProbeSoftwareRequest {
    const EXPECTED: &'static str =
        "expected JSON body { \"path\": \"/path/to/bin\", \"version_args\"?: [\"--version\"] }";

    fn is_complete(&self) -> bool {
        !self.path.trim().is_empty()
    }
}

impl FromBody for InstallSoftwareRequest {
    const EXPECTED: &'static str =
        "expected JSON body { \"category\": \"claude-code\" | \"codex\" | \"antigravity\" }";

    fn is_complete(&self) -> bool {
        !self.category.trim().is_empty()
    }
}

impl FromBody for StartSoftwareAuthRequest {
    const EXPECTED: &'static str =
        "expected JSON body { \"category\": \"claude-code\" | \"codex\" | \"antigravity\" }";

    fn is_complete(&self) -> bool {
        !self.category.trim().is_empty()
    }
}

impl FromBody for SubmitSoftwareAuthRequest {
    const EXPECTED: &'static str =
        "expected JSON body { \"category\": \"claude-code\", \"code\": \"…\" }";

    fn is_complete(&self) -> bool {
        !self.category.trim().is_empty() && !self.code.trim().is_empty()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{Value, json};

    fn scratch() -> Config {
        let root = std::env::temp_dir().join(format!(
            "adi-webapp-api-software-{}-{:?}",
            std::process::id(),
            std::thread::current().id(),
        ));
        let _ = std::fs::remove_dir_all(&root);
        Config::with_root(root)
    }

    #[test]
    fn manual_software_round_trips_through_api_handlers() {
        let cfg = scratch();
        let res = save_software(
            &cfg,
            json!({
                "category": "custom-cli",
                "category_name": "Custom CLI",
                "label": "My wrapper",
                "path": "/bin/sh",
                "args": ["-c"],
                "env": {"FOO": "bar"},
                "set_default": true
            })
            .to_string()
            .as_bytes(),
        );
        assert_eq!(res.status, 200, "{}", res.body);
        let parsed: Value = serde_json::from_str(&res.body).unwrap();
        let entry = parsed["installs"]
            .as_array()
            .unwrap()
            .iter()
            .find(|i| i["category"] == "custom-cli")
            .expect("custom-cli entry present");
        let id = entry["id"].as_str().unwrap().to_string();
        assert_eq!(entry["origin"], "manual");
        assert_eq!(entry["is_default"], true);
        assert_eq!(entry["label"], "My wrapper");

        let probe = probe_software(
            &cfg,
            br#"{"path":"/bin/sh","version_args":["-c","echo 1.2.3"]}"#,
        );
        assert_eq!(probe.status, 200, "{}", probe.body);
        let probed: Value = serde_json::from_str(&probe.body).unwrap();
        assert_eq!(probed["exists"], true);
        assert_eq!(probed["executable"], true);

        let cleared = set_software_default(&cfg, br#"{"category":"custom-cli","id":null}"#);
        assert_eq!(cleared.status, 200, "{}", cleared.body);

        let del = delete_software(&cfg, json!({ "id": id }).to_string().as_bytes());
        assert_eq!(del.status, 200, "{}", del.body);
        assert_eq!(
            delete_software(&cfg, json!({ "id": id }).to_string().as_bytes()).status,
            404
        );
    }

    #[test]
    fn missing_fields_return_400() {
        let cfg = scratch();
        assert_eq!(
            save_software(&cfg, br#"{"category":"","path":""}"#).status,
            400
        );
        assert_eq!(delete_software(&cfg, br#"{"id":""}"#).status, 400);
        assert_eq!(
            set_software_default(&cfg, br#"{"category":""}"#).status,
            400
        );
        assert_eq!(probe_software(&cfg, br#"{"path":""}"#).status, 400);
        assert_eq!(install_software(&cfg, br#"{"category":""}"#).status, 400);
        assert_eq!(
            install_software(&cfg, br#"{"category":"arbitrary-cmd"}"#).status,
            400
        );
        let secrets = Secrets::with_config(cfg.clone());
        assert_eq!(
            start_software_auth(&cfg, &secrets, br#"{"category":"arbitrary-cmd"}"#).status,
            400
        );
        assert_eq!(
            software_auth_status(&cfg, &secrets, "arbitrary-cmd").status,
            400
        );
        assert_eq!(
            submit_software_auth(&cfg, &secrets, br#"{"category":"claude-code","code":""}"#).status,
            400
        );
        assert_eq!(
            cancel_software_auth(br#"{"category":"arbitrary-cmd"}"#).status,
            400
        );
    }

    #[test]
    fn extracts_wrapped_oauth_url_and_token_from_pty_screen() {
        let wrapped_url_screen = "\
Browser didn't open? Use the url below to sign in:
https://claude.ai/oauth/authorize?code=true&client_id=9d1c250a-e61b-44d9-88ed-5944d1962f5e&response_type=code&redirect_uri=
https%3A%2F%2Fconsole.anthropic.com%2Foauth%2Fcode%2Fcallback&scope=user%3Ainference&state=abc123XYZ
Paste code here if prompted > ";
        assert_eq!(
            extract_auth_url(wrapped_url_screen).as_deref(),
            Some(
                "https://claude.ai/oauth/authorize?code=true&client_id=9d1c250a-e61b-44d9-88ed-5944d1962f5e&response_type=code&redirect_uri=https%3A%2F%2Fconsole.anthropic.com%2Foauth%2Fcode%2Fcallback&scope=user%3Ainference&state=abc123XYZ"
            )
        );
        assert!(detect_needs_code(wrapped_url_screen));

        let wrapped_token_screen = "\
Your OAuth token (valid for 1 year):

sk-ant-oat01-AAAAbbbbCCCCddddEEEEffffGGGGhhhhIIIIjjjjKKKKllllMMMMnnnnOOOOppppQQQQrrrr
SSSSttttUUUUvvvvWWWWxxxxYYYYzzzz000011112222

Store this token securely.";
        assert_eq!(
            extract_claude_oauth_token(wrapped_token_screen).as_deref(),
            Some(
                "sk-ant-oat01-AAAAbbbbCCCCddddEEEEffffGGGGhhhhIIIIjjjjKKKKllllMMMMnnnnOOOOppppQQQQrrrrSSSSttttUUUUvvvvWWWWxxxxYYYYzzzz000011112222"
            )
        );

        let device_screen =
            "Open https://auth.openai.com/codex/device and enter code WXYZ-4829 to continue.";
        assert_eq!(
            extract_auth_url(device_screen).as_deref(),
            Some("https://auth.openai.com/codex/device")
        );
        assert_eq!(
            extract_device_code(device_screen).as_deref(),
            Some("WXYZ-4829")
        );
        assert_eq!(
            extract_device_code("Enter one-time code ABCD-EFGHI in your browser").as_deref(),
            Some("ABCD-EFGHI")
        );
    }
}
