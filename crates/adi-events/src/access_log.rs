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
//!
//! # One file, appended to from both sides of a privilege boundary
//!
//! The root front door and the user's own processes share a day's file, and whichever of them
//! writes first after UTC midnight creates it. Left as root made it (`root`, `0644`), the file
//! refuses every later append from `adi-app` and the CLI, and [`record`] discards that error by
//! design — a whole day of `api` and `cli` records gone without a trace. So when root is the one
//! to create the day's file, or the directory itself on a fresh store, it hands it to the owner
//! of the directory it created it in.
//!
//! That is a `chown` by root inside a directory somebody else can write, which is why it is
//! confined to what this very call brought into existence and goes through an open descriptor,
//! never a path. `create_new` cannot return the target of a link planted at the day's name; a
//! `chown` of whatever that name leads to would give the target away. A file that already
//! existed is appended to and never re-owned.
//!
//! What this does not do is pin the directory it creates in. That directory is found by name to
//! create in it and by name again to read its owner, and the name is the store owner's to
//! re-point in between. Binding the two lookups takes `openat`, which std does not expose, so the
//! rule keeps a planted link from costing anybody else a file; it is not a defence against the
//! store's owner.
//!
//! # Retention
//!
//! A day's file is removed once `KEEP_DAYS` full days have passed since. Any of the writers may be
//! the only one running, so each process does it, ahead of its first append of a UTC day, and a
//! failure is as silent as one of [`record`]'s.
//!
//! The name alone decides, and only a name this module gives counts. Its date is when the lines
//! were written, which the mtime of a copied or restored file is not; and a day somebody set aside
//! under another name is theirs to keep.
//!
//! Root prunes too, in a directory that is the user's. Removing a name never reaches what a link
//! there leads to, so the most a re-pointed directory can cost anybody is another old file named
//! the same way.

use std::fs::{self, File, OpenOptions};
use std::io::{self, ErrorKind, Write};
use std::path::{Path, PathBuf};
use std::sync::OnceLock;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use adi_config::Config;
use serde::{Deserialize, Serialize};
use serde_json::Value;

/// Module directory under `~/.adi/mono/` where daily access-log files are stored.
pub const MODULE: &str = "access-log";

/// Environment variable to opt out of access logging (`0`, `false`, or `off`).
pub const ENV_ENABLED: &str = "ADI_ACCESS_LOG";

/// How many days of files are kept behind today's: as long as the `VictoriaLogs` they are shipped
/// to keeps the lines (`-retentionPeriod=30d` in `observability/hive.yaml`). It refuses lines older
/// than that as well, so a file removed here holds nothing the shipper could still deliver.
const KEEP_DAYS: u64 = 30;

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
    /// The first append a process makes on a UTC day also removes the files past the retention:
    /// see this module's header.
    ///
    /// # Errors
    /// Returns an I/O or serialization error if the directory cannot be created or the line cannot
    /// be appended. A file that could not be removed is not an error.
    pub fn write(&self, entry: &AccessEntry) -> std::io::Result<()> {
        // Not kept per directory: a process records into one store.
        static PRUNED_ON: AtomicU64 = AtomicU64::new(0);
        self.write_at(entry, SystemTime::now(), &PRUNED_ON)
    }

    /// [`Self::write`] at `now`, in a process that last pruned on the UTC day `pruned_on` (days
    /// since the epoch).
    fn write_at(
        &self,
        entry: &AccessEntry,
        now: SystemTime,
        pruned_on: &AtomicU64,
    ) -> io::Result<()> {
        let mut line = serde_json::to_vec(entry).map_err(std::io::Error::other)?;
        line.push(b'\n');
        let today = now.duration_since(UNIX_EPOCH).unwrap_or_default().as_secs() / 86_400;
        // Ahead of the append, which fails on a full volume: that is when the space is needed.
        if pruned_on.swap(today, Ordering::Relaxed) != today {
            self.prune(now);
        }
        let mut file = open_day_file(&self.dir, &daily_filename(now))?;
        file.write_all(&line)
    }

    /// Remove the day files that are more than [`KEEP_DAYS`] days behind `now`.
    ///
    /// Every error is ignored: `NotFound` is another writer pruning at the same moment, and a file
    /// that cannot be removed today is still past its day tomorrow.
    fn prune(&self, now: SystemTime) {
        let Some(horizon) = now.checked_sub(Duration::from_secs(KEEP_DAYS * 86_400)) else {
            return;
        };
        let oldest_kept = daily_filename(horizon);
        let Ok(entries) = fs::read_dir(&self.dir) else {
            return;
        };
        for entry in entries.flatten() {
            let name = entry.file_name();
            // The date is fixed-width, so the names sort in the order of their days.
            if name
                .to_str()
                .is_some_and(|name| is_day_file(name) && name < oldest_kept.as_str())
            {
                let _ = fs::remove_file(entry.path());
            }
        }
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

/// Open `dir/name` for appending, creating the file — and `dir` — on the first write of the day.
///
/// Whatever this call creates is handed to the owner of the directory it was created in, and
/// nothing that already existed is: see this module's header.
fn open_day_file(dir: &Path, name: &str) -> io::Result<File> {
    let path = dir.join(name);
    match open_existing(&path) {
        Err(e) if e.kind() == ErrorKind::NotFound => {}
        opened => return opened,
    }
    if create_dir_if_missing(dir)? {
        give_new_dir_to_parent_owner(dir);
    }
    let (file, created) = create_or_open(&path)?;
    if created {
        give_to_owner_of(dir, &file);
    }
    Ok(file)
}

fn open_existing(path: &Path) -> io::Result<File> {
    OpenOptions::new().append(true).open(path)
}

/// Create `path`, or open it when another writer created it first; `true` only for the former.
///
/// `create_new` is `O_EXCL`, so `true` means a file that did not exist a moment ago and that no
/// link at `path` led to — the only kind of file that is ever re-owned. A dangling link there is
/// reported as existing and then fails to open, rather than being created through.
fn create_or_open(path: &Path) -> io::Result<(File, bool)> {
    match OpenOptions::new().append(true).create_new(true).open(path) {
        Ok(file) => Ok((file, true)),
        Err(e) if e.kind() == ErrorKind::AlreadyExists => Ok((open_existing(path)?, false)),
        Err(e) => Err(e),
    }
}

/// [`fs::create_dir_all`], reporting whether this call is the one that created `dir` itself.
fn create_dir_if_missing(dir: &Path) -> io::Result<bool> {
    if let Some(parent) = dir.parent() {
        fs::create_dir_all(parent)?;
    }
    match fs::create_dir(dir) {
        Ok(()) => Ok(true),
        Err(_) if dir.is_dir() => Ok(false),
        Err(e) => Err(e),
    }
}

/// The `(uid, gid)` something this process has just created should be given to, from the uid that
/// owns it now and the owner of the directory it was created in.
///
/// `Some` only for what root created in a directory root does not own: the front door, a root
/// daemon whose `HOME` is the login user's, writing into that user's store. Every other writer
/// either is the directory's owner already or has no privilege to give a file away.
#[cfg(unix)]
fn handoff(created_by: u32, dir_owner: u32, dir_group: u32) -> Option<(u32, u32)> {
    (created_by == 0 && dir_owner != 0).then_some((dir_owner, dir_group))
}

/// Hand `created`, something this process has just made inside `dir`, to that directory's owner.
///
/// Through the open handle, so that what is re-owned is the thing that was made and not whatever
/// its name leads to by now. Best-effort like the rest of [`record`]: a file left with root costs
/// the user's processes a day of records, which is no reason to also drop the line about to be
/// written.
fn give_to_owner_of(dir: &Path, created: &File) {
    #[cfg(unix)]
    {
        use std::os::unix::fs::{MetadataExt as _, fchown};

        // `metadata`, not `symlink_metadata`: a directory that is a link is judged by where it
        // leads. The link itself belongs to whoever planted it.
        let (Ok(created_meta), Ok(dir_meta)) = (created.metadata(), fs::metadata(dir)) else {
            return;
        };
        if let Some((uid, gid)) = handoff(created_meta.uid(), dir_meta.uid(), dir_meta.gid()) {
            let _ = fchown(created, Some(uid), Some(gid));
        }
    }
    #[cfg(not(unix))]
    let _ = (dir, created);
}

/// Hand a log directory this process has just created to the owner of the directory it sits in.
fn give_new_dir_to_parent_owner(dir: &Path) {
    #[cfg(unix)]
    if let (Some(parent), Some(handle)) = (dir.parent(), real_dir_at(dir)) {
        give_to_owner_of(parent, &handle);
    }
    #[cfg(not(unix))]
    let _ = dir;
}

/// A handle on the directory `path` names: `None` when the name leads there through a link, or
/// to anything but a directory.
///
/// `mkdir` returns no descriptor, so re-owning a directory this process has just made means going
/// back to it by name — in a parent that is the user's, where the name may lead somewhere else by
/// now. `lchown` would re-own whatever that is, a hard link to somebody else's file included. A
/// handle checked to be the very directory `lstat` finds under the name can be at most another
/// directory its parent's owner could already replace.
#[cfg(unix)]
fn real_dir_at(path: &Path) -> Option<File> {
    use std::os::unix::fs::MetadataExt as _;

    let at_path = fs::symlink_metadata(path).ok()?;
    if !at_path.is_dir() {
        return None;
    }
    let handle = File::open(path).ok()?;
    let opened = handle.metadata().ok()?;
    ((opened.dev(), opened.ino()) == (at_path.dev(), at_path.ino())).then_some(handle)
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

/// Whether `name` is one [`daily_filename`] gives.
fn is_day_file(name: &str) -> bool {
    name.strip_prefix("access-")
        .and_then(|rest| rest.strip_suffix(".jsonl"))
        .is_some_and(|date| {
            date.len() == 10
                && date.bytes().enumerate().all(|(at, byte)| match at {
                    4 | 7 => byte == b'-',
                    _ => byte.is_ascii_digit(),
                })
        })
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

    /// A day pinned in the past, so a test that plants a file by name cannot miss the name the
    /// code under test opens when the run straddles UTC midnight.
    const DAY_FILE: &str = "access-2024-02-29.jsonl";

    /// 2024-02-29T12:34:56Z, a moment of [`DAY_FILE`]'s day.
    fn on_day_file() -> SystemTime {
        UNIX_EPOCH + Duration::from_secs(1_709_210_096)
    }

    fn scratch(tag: &str) -> PathBuf {
        let dir =
            std::env::temp_dir().join(format!("adi-access-log-test-{tag}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        dir
    }

    fn entry(action: &str) -> AccessEntry {
        AccessEntry::cli("adi-cli", &[action.to_owned()], 0, 1, None)
    }

    /// The `action` of every line in `dir`, oldest file first. Every file, because a test that
    /// writes through the wall clock may straddle UTC midnight and leave two.
    fn actions(dir: &Path) -> Vec<String> {
        let mut files: Vec<PathBuf> = fs::read_dir(dir)
            .expect("read dir")
            .map(|e| e.expect("dir entry").path())
            .collect();
        files.sort();
        let mut actions = Vec::new();
        for file in files {
            for line in fs::read_to_string(&file).expect("read day file").lines() {
                let parsed: Value = serde_json::from_str(line).expect("valid json line");
                actions.push(parsed["action"].as_str().expect("action").to_owned());
            }
        }
        actions
    }

    #[cfg(unix)]
    #[test]
    fn only_what_root_created_in_somebody_elses_directory_is_handed_over() {
        // The front door's first record of the day, in the user's store.
        assert_eq!(handoff(0, 501, 20), Some((501, 20)));
        // Root's own directory: there is nobody to hand it to.
        assert_eq!(handoff(0, 0, 0), None);
        // Created by the directory's owner: already theirs.
        assert_eq!(handoff(501, 501, 20), None);
        // Created by an unprivileged user who does not own the directory: a `chown` that
        // process has no privilege for.
        assert_eq!(handoff(502, 501, 20), None);
        assert_eq!(handoff(501, 0, 0), None);
    }

    #[test]
    fn a_second_write_appends_to_the_file_the_first_one_created() {
        let tmp = scratch("append");
        let log = AccessLog::with_dir(tmp.join("mono").join("access-log"));

        log.write(&entry("first"))
            .expect("the write that creates the directory and the file");
        log.write(&entry("second"))
            .expect("the write that finds them");

        assert_eq!(actions(log.dir()), ["first", "second"]);
        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn a_directory_is_reported_created_only_by_the_call_that_made_it() {
        let tmp = scratch("mkdir");
        let dir = tmp.join("mono").join("access-log");

        assert!(create_dir_if_missing(&dir).expect("create with its parents"));
        assert!(!create_dir_if_missing(&dir).expect("find it there"));

        let file = tmp.join("a-file");
        fs::write(&file, b"").expect("write");
        assert!(
            create_dir_if_missing(&file).is_err(),
            "a file where the directory belongs is neither created nor found"
        );
        let _ = fs::remove_dir_all(&tmp);
    }

    /// A new directory is re-owned through a handle, and the handle must be the directory itself:
    /// between `mkdir` and here its name can be swapped for a link to somebody else's directory,
    /// or for a hard link to somebody else's file.
    #[cfg(unix)]
    #[test]
    fn only_a_directory_found_under_its_own_name_is_opened_for_the_hand_over() {
        use std::os::unix::fs::MetadataExt as _;

        let tmp = scratch("real-dir");
        let dir = tmp.join("access-log");
        fs::create_dir_all(&dir).expect("mkdir");
        let handle = real_dir_at(&dir).expect("a directory under its own name");
        assert_eq!(
            handle.metadata().expect("fstat").ino(),
            fs::metadata(&dir).expect("stat").ino()
        );

        let link = tmp.join("link-to-a-directory");
        std::os::unix::fs::symlink(&dir, &link).expect("symlink");
        assert!(real_dir_at(&link).is_none(), "followed a link");

        let file = tmp.join("a-file");
        fs::write(&file, b"").expect("write");
        assert!(real_dir_at(&file).is_none(), "took a file for a directory");

        assert!(real_dir_at(&tmp.join("gone")).is_none());
        let _ = fs::remove_dir_all(&tmp);
    }

    /// The first write of the day, raced and lost: this writer saw no file, and by the time it
    /// went to create one somebody else had. It appends to theirs without taking it for its own,
    /// since only a file reported as created is ever handed over.
    #[test]
    fn a_writer_that_loses_the_race_to_create_the_file_appends_to_the_winners() {
        let tmp = scratch("lost-race");
        fs::create_dir_all(&tmp).expect("mkdir");
        let path = tmp.join(DAY_FILE);

        let (mut winner, created) = create_or_open(&path).expect("create");
        assert!(created);
        winner.write_all(b"winner\n").expect("append");

        let (mut loser, created) = create_or_open(&path).expect("open the winner's file");
        assert!(!created);
        loser.write_all(b"loser\n").expect("append");

        assert_eq!(fs::read_to_string(&path).expect("read"), "winner\nloser\n");
        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn writers_racing_for_the_first_line_of_the_day_all_land() {
        const WRITERS: usize = 8;
        let tmp = scratch("first-line");
        let log = AccessLog::with_dir(tmp.join("access-log"));
        let line_up = std::sync::Barrier::new(WRITERS);

        std::thread::scope(|scope| {
            for _ in 0..WRITERS {
                scope.spawn(|| {
                    line_up.wait();
                    log.write(&entry("raced")).expect("write");
                });
            }
        });

        assert_eq!(actions(log.dir()), ["raced"; WRITERS]);
        let _ = fs::remove_dir_all(&tmp);
    }

    /// What makes the hand-over safe to do as root: the file it re-owns is one `create_new` made,
    /// and `create_new` refuses a link somebody planted at the day's path. Opening that path
    /// with `create(true)` instead follows the link and creates its target, wherever that is.
    #[cfg(unix)]
    #[test]
    fn a_link_planted_at_the_days_path_is_never_created_through() {
        let tmp = scratch("planted-link");
        let dir = tmp.join("access-log");
        fs::create_dir_all(&dir).expect("mkdir");
        let elsewhere = tmp.join("somebody-elses-file");
        std::os::unix::fs::symlink(&elsewhere, dir.join(DAY_FILE)).expect("symlink");

        let opened = open_day_file(&dir, DAY_FILE);

        assert!(
            !elsewhere.exists(),
            "the link was followed and its target created"
        );
        assert!(opened.is_err(), "a dangling link is not a day file");
        let _ = fs::remove_dir_all(&tmp);
    }

    /// The planted link the hand-over must not fall for: one that leads to a file that exists.
    /// It is appended through, and reported as not created — re-own it and root has given away
    /// whatever the link points at.
    #[cfg(unix)]
    #[test]
    fn an_existing_file_reached_through_a_link_is_appended_to_not_created() {
        let tmp = scratch("live-link");
        let dir = tmp.join("access-log");
        fs::create_dir_all(&dir).expect("mkdir");
        let elsewhere = tmp.join("somebody-elses-file");
        fs::write(&elsewhere, b"theirs\n").expect("write");
        let path = dir.join(DAY_FILE);
        std::os::unix::fs::symlink(&elsewhere, &path).expect("symlink");

        let (mut file, created) = create_or_open(&path).expect("open through the link");
        file.write_all(b"ours\n").expect("append");

        assert!(!created);
        assert_eq!(
            fs::read_to_string(&elsewhere).expect("read"),
            "theirs\nours\n"
        );
        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn pruning_removes_the_day_files_past_the_retention_and_nothing_else() {
        let tmp = scratch("prune");
        let expired = [
            "access-2023-12-31.jsonl",
            "access-2024-01-20.jsonl",
            "access-2024-01-29.jsonl",
        ];
        // Sorted. The first five would sort before the cutoff, but this module named none of them.
        let kept = [
            "access-2023-12-31.incident.jsonl",
            "access-2023-12-31.jsonl.gz",
            "access-2023-12.jsonl",
            "access-2023-eu-01.jsonl",
            "access-2023_12_31.jsonl",
            "access-2024-01-30.jsonl",
            "access-2024-01-31.jsonl",
            DAY_FILE,
            "notes.txt",
        ];
        // A day file by name that cannot be removed, which must not stop the rest from going.
        let stuck = "access-2000-01-01.jsonl";
        fs::create_dir_all(tmp.join(stuck)).expect("mkdir");
        for name in expired.iter().chain(&kept) {
            fs::write(tmp.join(name), b"{}\n").expect("plant");
        }

        AccessLog::with_dir(&tmp).prune(on_day_file());

        let mut left: Vec<String> = fs::read_dir(&tmp)
            .expect("read dir")
            .map(|e| {
                e.expect("dir entry")
                    .file_name()
                    .into_string()
                    .expect("utf-8")
            })
            .collect();
        left.sort();
        assert_eq!(left[0], stuck);
        assert_eq!(left[1..], kept);
        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn a_process_prunes_on_its_first_write_of_a_utc_day_and_not_again_that_day() {
        const HOUR: Duration = Duration::from_secs(3_600);
        let tmp = scratch("prune-daily");
        let log = AccessLog::with_dir(&tmp);
        let expired = tmp.join("access-2000-01-01.jsonl");
        let plant = || fs::write(&expired, b"{}\n").expect("plant");
        let write = |now, pruned_on: &AtomicU64| {
            log.write_at(&entry("any"), now, pruned_on).expect("write");
        };
        let pruned_on = AtomicU64::new(0);

        // On a fresh store, where there is no directory to read yet.
        write(on_day_file(), &pruned_on);
        plant();
        write(on_day_file() + HOUR, &pruned_on);
        assert!(expired.exists(), "read the directory twice in one day");
        write(on_day_file() + 24 * HOUR, &pruned_on);
        assert!(!expired.exists(), "the next day began without a prune");

        plant();
        write(on_day_file() + 24 * HOUR, &AtomicU64::new(0));
        assert!(!expired.exists(), "a new process wrote without a prune");
        let _ = fs::remove_dir_all(&tmp);
    }

    /// A full volume fails every append, so a prune that waited for one to succeed would never
    /// come. A directory in the day file's place fails it here.
    #[test]
    fn a_write_that_fails_has_pruned_all_the_same() {
        let tmp = scratch("prune-then-fail");
        fs::create_dir_all(tmp.join(DAY_FILE)).expect("mkdir");
        let expired = tmp.join("access-2000-01-01.jsonl");
        fs::write(&expired, b"{}\n").expect("plant");

        let written =
            AccessLog::with_dir(&tmp).write_at(&entry("lost"), on_day_file(), &AtomicU64::new(0));

        assert!(written.is_err(), "appended to a directory");
        assert!(!expired.exists(), "the failed append came before the prune");
        let _ = fs::remove_dir_all(&tmp);
    }

    /// The front door prunes as root, in a directory where the user can plant a link to a file
    /// that is not theirs.
    #[cfg(unix)]
    #[test]
    fn pruning_a_link_leaves_the_file_it_leads_to() {
        let tmp = scratch("prune-link");
        let dir = tmp.join("access-log");
        fs::create_dir_all(&dir).expect("mkdir");
        let elsewhere = tmp.join("somebody-elses-file");
        fs::write(&elsewhere, b"theirs\n").expect("write");
        let link = dir.join("access-2000-01-01.jsonl");
        std::os::unix::fs::symlink(&elsewhere, &link).expect("symlink");

        AccessLog::with_dir(&dir).prune(on_day_file());

        assert!(fs::symlink_metadata(&link).is_err(), "the link is left");
        assert_eq!(fs::read_to_string(&elsewhere).expect("read"), "theirs\n");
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
