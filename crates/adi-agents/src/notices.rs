//! Out-of-band platform notices attached to tool call results.
//!
//! Commands executed inside a `Bash`, `PyCode`, or `TsCode` tool call (such as `adi-mono agents
//! run`) can trigger platform side effects on behalf of the calling conversation — most notably
//! registering a follow-up [`crate::awaits::Await`]. Previously those receipts travelled only over
//! child stdout, so any wrapper script (`bb-file`, a Python `sh()` capture, a pipe, or `>/dev/null`)
//! could swallow the receipt and leave the model unaware that a wake was already registered.
//!
//! Each foreground tool call creates a per-call [`Collector`] whose file path is passed down via
//! [`ENV_KEY`] (`ADI_TOOL_NOTICES`). Platform commands append JSONL [`Notice`] lines via [`emit`].
//! When the tool call returns — after output truncation, and on both `Ok` and `Err` — the
//! collector appends any notice whose `dedup_key` is not already present in the returned text.

use std::collections::HashSet;
use std::fs::OpenOptions;
use std::io::Write as _;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

use serde::{Deserialize, Serialize};

/// Environment variable naming the per-tool-call sideband file where platform commands append
/// [`Notice`] records. Inherited by child processes of a single tool call, never persisted in
/// `.shell-env`, and scrubbed from detached child agents by `scrub_ambient` (all `ADI_*`).
pub(crate) const ENV_KEY: &str = "ADI_TOOL_NOTICES";

/// One platform notice recorded during a tool call.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
struct Notice {
    /// Substring checked against the tool's output before appending: when non-empty and already
    /// present in the returned text (e.g. an await id `w-...` printed directly by `adi-mono`), the
    /// notice is skipped so direct callers never see the same receipt twice.
    #[serde(default)]
    dedup_key: String,
    /// Human- and model-readable notice text appended under `[ADI platform notice]`.
    text: String,
}

/// Append a notice to the enclosing tool call's sideband file, if [`ENV_KEY`] is set.
///
/// Quietly does nothing outside a tool call (e.g. a human at a terminal) and never fails the
/// caller's operation.
pub(crate) fn emit(dedup_key: impl Into<String>, text: impl Into<String>) {
    let Some(path) = std::env::var_os(ENV_KEY) else {
        return;
    };
    if path.is_empty() {
        return;
    }
    emit_to(Path::new(&path), dedup_key, text);
}

/// Append a notice to an explicit sideband file path (also used by unit tests without mutating
/// process-global environment).
pub(crate) fn emit_to(path: &Path, dedup_key: impl Into<String>, text: impl Into<String>) {
    let text = text.into();
    if text.trim().is_empty() {
        return;
    }
    let notice = Notice {
        dedup_key: dedup_key.into(),
        text,
    };
    let Ok(line) = serde_json::to_string(&notice) else {
        return;
    };
    if let Ok(mut file) = OpenOptions::new().create(true).append(true).open(path) {
        let _ = writeln!(file, "{line}");
    }
}

/// Per-tool-call collector owning one temporary sideband path.
///
/// The file is not created until a child process actually calls [`emit`], so ordinary commands
/// pay zero disk I/O. Dropping the collector always cleans up the file if one was created.
pub(crate) struct Collector {
    path: PathBuf,
}

impl Collector {
    #[must_use]
    pub(crate) fn new() -> Self {
        static SEQ: AtomicU64 = AtomicU64::new(0);
        let seq = SEQ.fetch_add(1, Ordering::Relaxed);
        let pid = std::process::id();
        let path = std::env::temp_dir().join(format!("adi-tool-notices-{pid}-{seq}.jsonl"));
        Self { path }
    }

    #[must_use]
    pub(crate) fn path(&self) -> &Path {
        &self.path
    }

    /// Read any notices emitted during the call that are not already represented in `output`,
    /// remove the sideband file, and return the formatted footer block (if non-empty).
    #[must_use]
    pub(crate) fn finish(self, output: &str) -> Option<String> {
        let raw = std::fs::read_to_string(&self.path).ok()?;
        let _ = std::fs::remove_file(&self.path);

        let mut seen_keys: HashSet<String> = HashSet::new();
        let mut seen_texts: HashSet<String> = HashSet::new();
        let mut unseen: Vec<String> = Vec::new();

        for line in raw.lines() {
            let trimmed = line.trim();
            if trimmed.is_empty() {
                continue;
            }
            let Ok(notice) = serde_json::from_str::<Notice>(trimmed) else {
                continue;
            };
            let body = notice.text.trim();
            if body.is_empty() {
                continue;
            }
            if !notice.dedup_key.is_empty() {
                if output.contains(&notice.dedup_key) {
                    continue;
                }
                if !seen_keys.insert(notice.dedup_key) {
                    continue;
                }
            }
            if !seen_texts.insert(body.to_string()) {
                continue;
            }
            unseen.push(body.to_string());
        }

        if unseen.is_empty() {
            return None;
        }
        Some(format!(
            "\n\n[ADI platform notice]\n{}",
            unseen.join("\n\n")
        ))
    }

    /// Append any unseen notices to either the `Ok` or `Err` tool result text.
    ///
    /// Called after output truncation so a long command's output can never clip a platform receipt.
    pub(crate) fn attach(self, result: Result<String, String>) -> Result<String, String> {
        match result {
            Ok(mut text) => {
                if let Some(footer) = self.finish(&text) {
                    text.push_str(&footer);
                }
                Ok(text)
            }
            Err(mut text) => {
                if let Some(footer) = self.finish(&text) {
                    text.push_str(&footer);
                }
                Err(text)
            }
        }
    }
}

impl Drop for Collector {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.path);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn collector_appends_unseen_notice_and_skips_one_already_in_output() {
        let collector = Collector::new();
        let path = collector.path().to_path_buf();
        emit_to(
            &path,
            "w-already-shown",
            "Registered await w-already-shown for you.",
        );
        emit_to(
            &path,
            "w-swallowed",
            "Registered await w-swallowed for you (bb-rce-scout).",
        );
        // Duplicate of the same key is collapsed.
        emit_to(
            &path,
            "w-swallowed",
            "Registered await w-swallowed for you (bb-rce-scout).",
        );

        let result = collector
            .attach(Ok("BUGBOUNTY-2333\nseen w-already-shown".to_string()))
            .expect("ok");
        assert!(result.contains("[ADI platform notice]"), "{result}");
        assert!(
            result.contains("Registered await w-swallowed for you (bb-rce-scout)."),
            "{result}"
        );
        assert!(
            !result.contains("Registered await w-already-shown"),
            "{result}"
        );
        assert!(!path.exists(), "sideband file should be cleaned up");
    }

    #[test]
    fn collector_attaches_notices_to_errors_and_noops_when_empty() {
        let empty = Collector::new();
        let empty_path = empty.path().to_path_buf();
        assert_eq!(
            empty.attach(Ok("plain".to_string())),
            Ok("plain".to_string())
        );
        assert!(!empty_path.exists());

        let failed = Collector::new();
        emit_to(
            failed.path(),
            "w-123",
            "Registered await w-123 before wrapper exited.",
        );
        let err = failed
            .attach(Err("wrapper crashed".to_string()))
            .expect_err("err");
        assert!(err.starts_with("wrapper crashed"), "{err}");
        assert!(err.contains("[ADI platform notice]"), "{err}");
        assert!(err.contains("w-123"), "{err}");
    }
}
