// Copyright (c) 2024-2026 With ADI, Inc.
// SPDX-License-Identifier: BUSL-1.1
// See LICENSE file for details

//! Append-only JSONL system access log (`~/.adi/mono/access-log/access-YYYY-MM-DD.jsonl`).
//!
//! Records every request made to the ADI system — HTTP traffic through `adi-hive`'s front door,
//! API calls handled by `adi-app`, and `adi-mono` CLI invocations — in a uniform `VictoriaLogs`-
//! compatible JSON Lines format (`_time`, `_msg`, plus structured filter fields).
//!
//! Writes use `O_APPEND` on daily-rotated files so short-lived CLI commands and concurrent HTTP
//! workers never contend on a database lock and never stall a request if logging fails.
//! Set `ADI_ACCESS_LOG=0` (or `off`/`false`) to disable recording.

use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;
use std::time::{SystemTime, UNIX_EPOCH};

use adi_config::Config;
use serde::{Deserialize, Serialize};
use serde_json::Value;

/// Module directory under `~/.adi/mono/` where daily access-log files are stored.
pub const MODULE: &str = "access-log";

/// Environment variable to opt out of access logging (`0`, `false`, or `off`).
pub const ENV_ENABLED: &str = "ADI_ACCESS_LOG";

/// One structured access-log record, formatted for direct ingestion by `VictoriaLogs`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct AccessEntry {
    /// RFC 3339 UTC timestamp with millisecond precision (`VictoriaLogs` `_time` field).
    #[serde(rename = "_time")]
    pub time: String,
    /// Human-readable summary line (`VictoriaLogs` `_msg` field).
    #[serde(rename = "_msg")]
    pub msg: String,
    /// Request category: `"http"`, `"api"`, `"cli"`, `"llm"`, `"mcp"`, etc.
    pub kind: String,
    /// Producing binary/service: `"adi-hive"`, `"adi-app"`, `"adi-cli"`, etc.
    pub source: String,
    /// Concise action string, e.g. `"GET /api/tasks"` or `"tasks list"`.
    pub action: String,
    /// Target host for HTTP requests (e.g. `"app.adi"`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub host: Option<String>,
    /// HTTP verb (`"GET"`, `"POST"`, …).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub method: Option<String>,
    /// Sanitized request path (sensitive query parameters redacted).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
    /// Upstream target or service name when proxied.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub upstream: Option<String>,
    /// HTTP status code (e.g. `200`, `502`) or process exit code (`0`, `1`).
    pub status: i32,
    /// Total elapsed duration in milliseconds.
    pub duration_ms: u64,
    /// Caller identity when known (`"local"`, `"mesh"`, `"agent:<id>"`, …).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub actor: Option<String>,
    /// Optional structured metadata (byte counts, cwd, pid, flavor, …).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub meta: Option<Value>,
}

/// Parameters for building an HTTP or API [`AccessEntry`].
#[derive(Debug, Clone)]
pub struct HttpRecord<'a> {
    pub kind: &'a str,
    pub source: &'a str,
    pub host: Option<&'a str>,
    pub method: &'a str,
    pub target: &'a str,
    pub upstream: Option<&'a str>,
    pub status: i32,
    pub duration_ms: u64,
    pub actor: Option<&'a str>,
    pub meta: Option<Value>,
}

impl AccessEntry {
    /// Construct an HTTP / API access entry with automatic timestamp and query redaction.
    #[must_use]
    pub fn http(rec: &HttpRecord<'_>) -> Self {
        let now = SystemTime::now();
        let path = sanitize_target(rec.target);
        let action = format!("{} {path}", rec.method);
        let msg = match rec.host {
            Some(host) => format!(
                "{} {host}{path} -> {} ({}ms)",
                rec.method, rec.status, rec.duration_ms
            ),
            None => format!(
                "{} {path} -> {} ({}ms)",
                rec.method, rec.status, rec.duration_ms
            ),
        };
        Self {
            time: format_rfc3339_millis(now),
            msg,
            kind: rec.kind.to_owned(),
            source: rec.source.to_owned(),
            action,
            host: rec.host.map(str::to_owned),
            method: Some(rec.method.to_owned()),
            path: Some(path),
            upstream: rec.upstream.map(str::to_owned),
            status: rec.status,
            duration_ms: rec.duration_ms,
            actor: rec.actor.map(str::to_owned),
            meta: rec.meta.clone(),
        }
    }

    /// Construct a CLI command-run access entry with automatic secret redaction.
    #[must_use]
    pub fn cli(
        source: &str,
        raw_args: &[String],
        exit_code: i32,
        duration_ms: u64,
        meta: Option<Value>,
    ) -> Self {
        let now = SystemTime::now();
        let safe_args = sanitize_cli_args(raw_args);
        let action = if safe_args.is_empty() {
            source.to_owned()
        } else {
            safe_args.join(" ")
        };
        let msg = format!("{source} {action} -> {exit_code} ({duration_ms}ms)");
        Self {
            time: format_rfc3339_millis(now),
            msg,
            kind: "cli".to_owned(),
            source: source.to_owned(),
            action,
            host: None,
            method: None,
            path: None,
            upstream: None,
            status: exit_code,
            duration_ms,
            actor: Some("local".to_owned()),
            meta,
        }
    }
}

/// Handle to the local JSONL access-log directory.
#[derive(Debug, Clone)]
pub struct AccessLog {
    dir: PathBuf,
}

impl AccessLog {
    /// Open the default access-log directory under the active ADI config root.
    #[must_use]
    pub fn open() -> Self {
        Self::with_config(&Config::open())
    }

    /// Open the access-log directory under a specific [`Config`] store.
    #[must_use]
    pub fn with_config(config: &Config) -> Self {
        Self {
            dir: config.module(MODULE).dir().to_path_buf(),
        }
    }

    /// Open an explicit directory (handy for tests).
    #[must_use]
    pub fn with_dir(dir: impl Into<PathBuf>) -> Self {
        Self { dir: dir.into() }
    }

    /// Directory where `access-YYYY-MM-DD.jsonl` files live.
    #[must_use]
    pub fn dir(&self) -> &Path {
        &self.dir
    }

    /// Append one entry to today's daily JSONL file.
    ///
    /// # Errors
    /// Returns an I/O or serialization error if the directory cannot be created or the line cannot
    /// be appended.
    pub fn write(&self, entry: &AccessEntry) -> std::io::Result<()> {
        fs::create_dir_all(&self.dir)?;
        let path = self.dir.join(daily_filename(SystemTime::now()));
        let mut line = serde_json::to_vec(entry).map_err(std::io::Error::other)?;
        line.push(b'\n');
        let mut file = OpenOptions::new().create(true).append(true).open(path)?;
        file.write_all(&line)
    }

    /// Best-effort append: silently ignores errors so access logging can never break a request.
    pub fn record(&self, entry: &AccessEntry) {
        if !is_enabled() {
            return;
        }
        let _ = self.write(entry);
    }
}

/// Record one entry into the default ADI access log, ignoring errors.
pub fn record(entry: &AccessEntry) {
    if !is_enabled() {
        return;
    }
    let _ = AccessLog::open().write(entry);
}

/// Returns `false` when `ADI_ACCESS_LOG` is explicitly set to `0`, `false`, or `off`, or when
/// running inside a Cargo test harness binary (unless `ADI_ACCESS_LOG` is explicitly enabled).
#[must_use]
pub fn is_enabled() -> bool {
    match std::env::var(ENV_ENABLED) {
        Ok(val) => !matches!(
            val.trim().to_ascii_lowercase().as_str(),
            "0" | "false" | "off" | "no"
        ),
        Err(_) => !running_in_test_harness(),
    }
}

/// Detect whether the current process is a Cargo unit/integration test harness so tests never
/// pollute the machine's live `~/.adi/mono/access-log/` files.
///
/// Note that `#[cfg(test)]` is only set for `adi-events` itself and not when downstream crates
/// (like `adi-hive` or `adi-app`) run `cargo test`, so we also recognize Cargo's test binary
/// layout (`.../deps/<name>-<16hex>[.exe]`).
fn running_in_test_harness() -> bool {
    static IS_TEST_HARNESS: OnceLock<bool> = OnceLock::new();
    if cfg!(test) {
        return true;
    }
    *IS_TEST_HARNESS.get_or_init(|| std::env::current_exe().is_ok_and(|p| is_test_harness_exe(&p)))
}

fn is_test_harness_exe(path: &Path) -> bool {
    let parent_is_deps = path
        .parent()
        .and_then(|p| p.file_name())
        .and_then(|n| n.to_str())
        == Some("deps");
    if !parent_is_deps {
        return false;
    }
    let Some(stem) = path.file_stem().and_then(|s| s.to_str()) else {
        return false;
    };
    let Some((prefix, hash)) = stem.rsplit_once('-') else {
        return false;
    };
    !prefix.is_empty() && hash.len() == 16 && hash.bytes().all(|b| b.is_ascii_hexdigit())
}

/// Redact sensitive query parameter values in an HTTP request target.
#[must_use]
pub fn sanitize_target(target: &str) -> String {
    let Some((path, query)) = target.split_once('?') else {
        return target.to_owned();
    };
    let mut out = String::with_capacity(target.len());
    out.push_str(path);
    out.push('?');
    for (idx, pair) in query.split('&').enumerate() {
        if idx > 0 {
            out.push('&');
        }
        if let Some((key, val)) = pair.split_once('=') {
            out.push_str(key);
            out.push('=');
            if is_sensitive_key(key) {
                out.push_str("<redacted>");
            } else {
                out.push_str(val);
            }
        } else {
            out.push_str(pair);
        }
    }
    out
}

/// Redact secret values from CLI argument vectors before logging.
#[must_use]
pub fn sanitize_cli_args(args: &[String]) -> Vec<String> {
    let mut out = Vec::with_capacity(args.len());
    let mut redact_next = false;

    // Detect `secrets set <NAME> <VALUE>` (with optional global flags like `--flavor dev`).
    let mut saw_secrets = false;
    let mut saw_set = false;
    let mut set_positionals = 0usize;

    for arg in args {
        if redact_next {
            out.push("<redacted>".to_owned());
            redact_next = false;
            continue;
        }

        if let Some((flag, _val)) = arg.split_once('=')
            && flag.starts_with('-')
            && is_sensitive_key(flag.trim_start_matches('-'))
        {
            out.push(format!("{flag}=<redacted>"));
            continue;
        }

        if arg.starts_with('-') {
            if is_sensitive_key(arg.trim_start_matches('-')) {
                redact_next = true;
            }
            out.push(arg.clone());
            continue;
        }

        if saw_secrets && saw_set {
            set_positionals += 1;
            if set_positionals >= 2 {
                out.push("<redacted>".to_owned());
                continue;
            }
        } else if !saw_secrets && arg == "secrets" {
            saw_secrets = true;
        } else if saw_secrets && !saw_set && arg == "set" {
            saw_set = true;
        }

        out.push(arg.clone());
    }
    out
}

fn is_sensitive_key(key: &str) -> bool {
    let lower = key.to_ascii_lowercase();
    lower.contains("secret")
        || lower.contains("token")
        || lower.contains("password")
        || lower.contains("passwd")
        || lower.contains("api_key")
        || lower.contains("api-key")
        || lower.contains("apikey")
        || lower == "key"
        || lower == "auth"
        || lower == "authorization"
        || lower == "code"
}

fn daily_filename(now: SystemTime) -> String {
    let (year, month, day, _, _, _, _) = utc_components(now);
    format!("access-{year:04}-{month:02}-{day:02}.jsonl")
}

fn format_rfc3339_millis(now: SystemTime) -> String {
    let (year, month, day, hour, min, sec, millis) = utc_components(now);
    format!("{year:04}-{month:02}-{day:02}T{hour:02}:{min:02}:{sec:02}.{millis:03}Z")
}

/// Convert a [`SystemTime`] to UTC `(year, month, day, hour, minute, second, millis)` using
/// Howard Hinnant's civil-from-days algorithm (no external time crate needed).
fn utc_components(now: SystemTime) -> (i64, u32, u32, u32, u32, u32, u32) {
    let dur = now.duration_since(UNIX_EPOCH).unwrap_or_default();
    let total_secs = dur.as_secs();
    let millis = dur.subsec_millis();

    let secs_of_day = u32::try_from(total_secs % 86_400).unwrap_or(0);
    let hour = secs_of_day / 3600;
    let min = (secs_of_day % 3600) / 60;
    let sec = secs_of_day % 60;

    let days = i64::try_from(total_secs / 86_400).unwrap_or(0);
    let (year, month, day) = civil_from_days(days);
    (year, month, day, hour, min, sec, millis)
}

fn civil_from_days(days_since_epoch: i64) -> (i64, u32, u32) {
    let z = days_since_epoch + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = u32::try_from(z - era * 146_097).unwrap_or(0);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = i64::from(yoe) + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = if m <= 2 { y + 1 } else { y };
    (year, m, d)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    #[test]
    fn utc_components_handles_epoch_and_leap_day() {
        assert_eq!(utc_components(UNIX_EPOCH), (1970, 1, 1, 0, 0, 0, 0));
        // 2024-02-29T12:34:56.789Z = 1709210096s + 789ms
        let t = UNIX_EPOCH + Duration::from_secs(1_709_210_096) + Duration::from_millis(789);
        assert_eq!(utc_components(t), (2024, 2, 29, 12, 34, 56, 789));
        assert_eq!(format_rfc3339_millis(t), "2024-02-29T12:34:56.789Z");
        assert_eq!(daily_filename(t), "access-2024-02-29.jsonl");
    }

    #[test]
    fn sanitize_target_redacts_sensitive_query_params() {
        assert_eq!(
            sanitize_target("/api/auth?token=abc123&page=2&api_key=xyz"),
            "/api/auth?token=<redacted>&page=2&api_key=<redacted>"
        );
        assert_eq!(sanitize_target("/api/tasks"), "/api/tasks");
    }

    #[test]
    fn sanitize_cli_args_redacts_secrets_and_flags() {
        let args: Vec<String> = vec!["secrets", "set", "MY_KEY", "super-secret-value"]
            .into_iter()
            .map(String::from)
            .collect();
        assert_eq!(
            sanitize_cli_args(&args),
            vec!["secrets", "set", "MY_KEY", "<redacted>"]
        );

        let flag_args: Vec<String> = vec![
            "mesh",
            "join",
            "--token",
            "tok_123",
            "--api-key=sk_live",
            "--json",
        ]
        .into_iter()
        .map(String::from)
        .collect();
        assert_eq!(
            sanitize_cli_args(&flag_args),
            vec![
                "mesh",
                "join",
                "--token",
                "<redacted>",
                "--api-key=<redacted>",
                "--json"
            ]
        );
    }

    #[test]
    fn writes_valid_victorialogs_jsonl() {
        let tmp = std::env::temp_dir().join(format!("adi-access-log-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&tmp);
        let log = AccessLog::with_dir(&tmp);

        let entry = AccessEntry::http(&HttpRecord {
            kind: "http",
            source: "adi-hive",
            host: Some("app.adi"),
            method: "GET",
            target: "/api/health?token=secret",
            upstream: Some("127.0.0.1:8000"),
            status: 200,
            duration_ms: 7,
            actor: Some("local"),
            meta: Some(serde_json::json!({"bytes": 42})),
        });
        log.write(&entry).expect("write access log");

        let file = tmp.join(daily_filename(SystemTime::now()));
        let content = fs::read_to_string(&file).expect("read access log");
        let parsed: serde_json::Value =
            serde_json::from_str(content.trim()).expect("valid json line");
        assert_eq!(parsed["kind"], "http");
        assert_eq!(parsed["source"], "adi-hive");
        assert_eq!(parsed["host"], "app.adi");
        assert_eq!(parsed["path"], "/api/health?token=<redacted>");
        assert_eq!(parsed["status"], 200);
        assert!(parsed["_time"].as_str().unwrap().ends_with('Z'));
        assert!(parsed["_msg"].as_str().unwrap().contains("app.adi"));

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn suppresses_default_logging_inside_test_harnesses() {
        assert!(
            !is_enabled(),
            "tests must not write to the machine access log by default"
        );
        assert!(is_test_harness_exe(Path::new(
            "/Users/me/repo/target/debug/deps/adi_hive-a1b2c3d4e5f60718"
        )));
        assert!(is_test_harness_exe(Path::new(
            "/Users/me/repo/target/release/deps/integration-0123456789abcdef.exe"
        )));
        assert!(!is_test_harness_exe(Path::new(
            "/Users/me/repo/target/release/adi-app"
        )));
        assert!(!is_test_harness_exe(Path::new(
            "/Applications/ADI.app/Contents/Resources/adi-hive"
        )));
        assert!(!is_test_harness_exe(Path::new(
            "/Users/me/repo/target/debug/deps/adi-app"
        )));
    }
}
