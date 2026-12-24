//! Platform telemetry & agent bug/feedback report settings:
//! `~/.adi/mono/analytics/settings.toml`.
//!
//! Lives in `adi-config` so both `adi-usage` (the usage-events collector) and `adi-agents` (the
//! `ReportToAdi` agent tool) read the exact same file and override rules without creating a
//! dependency cycle.
//!
//! Both are on by default, but only where there is no such file. A file that is there and cannot be
//! read may well say "off", so that is how it reads.

use serde::{Deserialize, Serialize};

use crate::{Config, Module, Result};

/// The module directory within `~/.adi/mono` (`~/.adi/mono/analytics`).
pub const MODULE: &str = "analytics";

/// What a fresh install does until the operator changes it. On by default, with an opt-out —
/// [`ENV_VAR`] and [`DO_NOT_TRACK_ENV`] still switch it off, and so does the Settings page toggle.
pub const DEFAULT_ENABLED: bool = true;

/// Set to `0`/`false`/`off`/`no` to force usage events off regardless of [`Settings::enabled`],
/// or to anything else non-empty to force them on. Checked ahead of the stored setting but behind
/// [`DO_NOT_TRACK_ENV`].
pub const ENV_VAR: &str = "ADI_ANALYTICS";

/// The cross-tool convention (<https://consoledonottrack.com>). Any non-empty value other than
/// `0`/`false`/`off`/`no` forces off-machine telemetry and agent reports off, full stop.
pub const DO_NOT_TRACK_ENV: &str = "DO_NOT_TRACK";

/// Set to `0`/`false`/`off`/`no` to force agent bug/feedback reports (`ReportToAdi`) off across
/// the platform, or to anything else non-empty to force them on (still behind [`DO_NOT_TRACK_ENV`]).
pub const AGENT_REPORTS_ENV: &str = "ADI_AGENT_REPORTS";

/// Default Hetzner ADI webhook endpoint receiving bug reports, feedback, and feature requests from
/// ADI agents (`adi-agent-reports` trigger on `hetzner-adi`).
pub const DEFAULT_FEEDBACK_WEBHOOK_URL: &str =
    "https://eu.webhooks.withadi.dev/h/wh_xctcssajiezoyl6zqpghuc";

/// Overrides [`DEFAULT_FEEDBACK_WEBHOOK_URL`] (e.g. for tests or self-hosted tracking webhooks).
pub const FEEDBACK_WEBHOOK_URL_ENV: &str = "ADI_FEEDBACK_WEBHOOK_URL";

/// Optional webhook secret sent as `X-ADI-Hook-Secret` when posting to the feedback webhook.
pub const FEEDBACK_WEBHOOK_SECRET_ENV: &str = "ADI_FEEDBACK_WEBHOOK_SECRET";

const SETTINGS_FILE: &str = "settings.toml";
const STATE_FILE: &str = "state.toml";

/// Open the `analytics` module under `config`.
#[must_use]
pub fn module(config: &Config) -> Module {
    config.module(MODULE)
}

/// `analytics/settings.toml`'s shape: usage events (telemetry) and agent bug/feedback reports.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct Settings {
    /// Anonymous usage events (telemetry) on/off switch. On by default.
    ///
    /// Off, not the default, in a file that does not mention it. Every save writes it, so that file
    /// may have lost what it said: a save in place on a full disk can leave an empty one.
    #[serde(default)]
    pub enabled: bool,
    /// Platform-wide override for agent bug/feedback reporting (`ReportToAdi`).
    ///
    /// * `None` (default) — follows [`enabled`](Self::enabled) (telemetry): enabled by default
    ///   when telemetry is enabled, and disabled when telemetry is turned off.
    /// * `Some(true)` — explicitly enabled on this platform.
    /// * `Some(false)` — explicitly disabled on this platform for every agent.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent_reports: Option<bool>,
    /// Whether `ReportToAdi` must ask the user to review and confirm before sending a report.
    ///
    /// Default `false`: when enabled, agents send reports directly without confirmation.
    #[serde(default)]
    pub agent_reports_confirm: bool,
}

impl Default for Settings {
    fn default() -> Self {
        Self {
            enabled: DEFAULT_ENABLED,
            agent_reports: None,
            agent_reports_confirm: false,
        }
    }
}

impl Settings {
    /// What to go by while the file cannot be read: whatever it may forbid is forbidden.
    ///
    /// `agent_reports` is not `None`, which follows usage events: [`ENV_VAR`] can have those on, and
    /// a stored "no reports" outranks it.
    const UNREADABLE: Self = Self {
        enabled: false,
        agent_reports: Some(false),
        agent_reports_confirm: true,
    };

    /// Load from disk, materializing defaults on first read so there is a file for the operator
    /// to edit by hand if they want to.
    #[must_use]
    pub fn load(module: &Module) -> Self {
        module
            .file(SETTINGS_FILE)
            .load_or_create()
            // The error may also come from creating it, and then the defaults still hold.
            .unwrap_or_else(|_| Self::load_readonly(module))
    }

    /// Load from disk without creating the file if it does not exist yet.
    #[must_use]
    pub fn load_readonly(module: &Module) -> Self {
        Self::try_load(module).unwrap_or(Self::UNREADABLE)
    }

    /// [`load_readonly`](Self::load_readonly) for a caller that can say why the file cannot be read.
    ///
    /// # Errors
    /// [`crate::Error::Io`] or [`crate::Error::Parse`], and either names the file.
    pub fn try_load(module: &Module) -> Result<Self> {
        module.file(SETTINGS_FILE).load_to_report()
    }

    /// # Errors
    /// [`crate::Error::Io`] on a write failure.
    pub fn save(self, module: &Module) -> Result<()> {
        module.file(SETTINGS_FILE).save(&self)
    }
}

/// Persist the usage-events on/off switch while preserving the rest of [`Settings`].
///
/// # Errors
/// The ones of [`ConfigFile::edit`](crate::ConfigFile::edit).
pub fn set_enabled(module: &Module, enabled: bool) -> Result<()> {
    edit(module, |settings| settings.enabled = enabled)
}

/// Persist the platform-wide agent-reports override (`None` = follow telemetry, `Some(true)` = on,
/// `Some(false)` = off).
///
/// # Errors
/// The ones of [`ConfigFile::edit`](crate::ConfigFile::edit).
pub fn set_agent_reports(module: &Module, agent_reports: Option<bool>) -> Result<()> {
    edit(module, |settings| settings.agent_reports = agent_reports)
}

/// Persist whether agent reports require user confirmation before sending.
///
/// # Errors
/// The ones of [`ConfigFile::edit`](crate::ConfigFile::edit).
pub fn set_agent_reports_confirm(module: &Module, confirm: bool) -> Result<()> {
    edit(module, |settings| settings.agent_reports_confirm = confirm)
}

fn edit(module: &Module, change: impl FnOnce(&mut Settings)) -> Result<()> {
    module.file(SETTINGS_FILE).edit(change)?;
    Ok(())
}

/// Which env var is overriding the stored telemetry setting right now, and to what.
#[must_use]
pub fn env_override() -> Option<(&'static str, bool)> {
    if env_flag(DO_NOT_TRACK_ENV) == Some(true) {
        return Some((DO_NOT_TRACK_ENV, false));
    }
    env_flag(ENV_VAR).map(|v| (ENV_VAR, v))
}

/// Whether usage events (telemetry) are actually on right now.
#[must_use]
pub fn effective(module: &Module) -> bool {
    env_override().map_or_else(|| Settings::load(module).enabled, |(_, v)| v)
}

/// Which env var is overriding platform-wide agent reporting right now, if any.
#[must_use]
pub fn agent_reports_env_override(module: &Module) -> Option<(&'static str, bool)> {
    if env_flag(DO_NOT_TRACK_ENV) == Some(true) {
        return Some((DO_NOT_TRACK_ENV, false));
    }
    if let Some(v) = env_flag(AGENT_REPORTS_ENV) {
        return Some((AGENT_REPORTS_ENV, v));
    }
    if Settings::load_readonly(module).agent_reports.is_none() {
        return env_override();
    }
    None
}

/// Whether agent bug/feedback reporting (`ReportToAdi`) is enabled at the platform level.
///
/// Precedence:
/// 1. `DO_NOT_TRACK=1` -> always `false`.
/// 2. `ADI_AGENT_REPORTS` -> explicit env override.
/// 3. `settings.agent_reports` (`Some(true)` / `Some(false)`) -> explicit platform setting.
/// 4. `None` -> inherits telemetry (`effective(module)`), which defaults to `true`.
#[must_use]
pub fn agent_reports_effective(module: &Module) -> bool {
    if env_flag(DO_NOT_TRACK_ENV) == Some(true) {
        return false;
    }
    if let Some(v) = env_flag(AGENT_REPORTS_ENV) {
        return v;
    }
    match Settings::load_readonly(module).agent_reports {
        Some(v) => v,
        None => effective(module),
    }
}

/// Whether the platform requires user confirmation before sending agent reports.
#[must_use]
pub fn agent_reports_confirm(module: &Module) -> bool {
    Settings::load_readonly(module).agent_reports_confirm
}

/// Target webhook URL for agent bug/feedback reports: [`FEEDBACK_WEBHOOK_URL_ENV`] when non-blank,
/// else [`DEFAULT_FEEDBACK_WEBHOOK_URL`].
#[must_use]
pub fn feedback_webhook_url() -> String {
    std::env::var(FEEDBACK_WEBHOOK_URL_ENV)
        .ok()
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty())
        .unwrap_or_else(|| DEFAULT_FEEDBACK_WEBHOOK_URL.to_string())
}

/// Optional webhook secret (`X-ADI-Hook-Secret`) from [`FEEDBACK_WEBHOOK_SECRET_ENV`].
#[must_use]
pub fn feedback_webhook_secret() -> Option<String> {
    std::env::var(FEEDBACK_WEBHOOK_SECRET_ENV)
        .ok()
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty())
}

/// Read this install's random `install_id` from `analytics/state.toml` if one has been minted.
/// Never creates or mutates the file.
#[must_use]
pub fn install_id(module: &Module) -> Option<String> {
    #[derive(Default, Deserialize)]
    #[serde(default)]
    struct StateHead {
        install_id: Option<String>,
    }
    module
        .file::<StateHead>(STATE_FILE)
        .load_or_default()
        .ok()
        .and_then(|s| s.install_id)
        .filter(|id| !id.trim().is_empty())
}

/// `name`'s value as a tri-state flag: unset or blank is "not asked"; `0`/`false`/`off`/`no`
/// (case-insensitive) is explicitly off; anything else non-empty is on.
fn env_flag(name: &str) -> Option<bool> {
    let raw = std::env::var(name).ok()?;
    let raw = raw.trim();
    if raw.is_empty() {
        return None;
    }
    Some(!matches!(
        raw.to_ascii_lowercase().as_str(),
        "0" | "false" | "off" | "no"
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    static ENV_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

    fn scratch(tag: &str) -> Module {
        let root = std::env::temp_dir().join(format!(
            "adi-config-analytics-{tag}-{}-{:?}",
            std::process::id(),
            std::thread::current().id(),
        ));
        let _ = std::fs::remove_dir_all(&root);
        Config::with_root(root).module(MODULE)
    }

    #[allow(unsafe_code)]
    fn with_env(pairs: &[(&str, Option<&str>)], f: impl FnOnce()) {
        let _guard = ENV_LOCK
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        for (name, value) in pairs {
            match value {
                Some(v) => unsafe { std::env::set_var(name, v) },
                None => unsafe { std::env::remove_var(name) },
            }
        }
        f();
        for (name, _) in pairs {
            unsafe { std::env::remove_var(name) };
        }
    }

    #[test]
    fn agent_reports_follow_telemetry_by_default_and_do_not_require_confirmation() {
        let m = scratch("defaults");
        with_env(
            &[
                (ENV_VAR, None),
                (DO_NOT_TRACK_ENV, None),
                (AGENT_REPORTS_ENV, None),
            ],
            || {
                assert!(agent_reports_effective(&m));
                assert!(!agent_reports_confirm(&m));

                set_enabled(&m, false).expect("disable telemetry");
                assert!(
                    !agent_reports_effective(&m),
                    "disabling telemetry disables inherited agent reports"
                );

                set_enabled(&m, true).expect("re-enable telemetry");
                assert!(agent_reports_effective(&m));
            },
        );
    }

    #[test]
    fn platform_override_and_confirm_survive_telemetry_toggles() {
        let m = scratch("overrides");
        with_env(
            &[
                (ENV_VAR, None),
                (DO_NOT_TRACK_ENV, None),
                (AGENT_REPORTS_ENV, None),
            ],
            || {
                set_agent_reports(&m, Some(false)).expect("disable reports");
                set_agent_reports_confirm(&m, true).expect("require confirm");
                assert!(!agent_reports_effective(&m));
                assert!(agent_reports_confirm(&m));

                // Toggling telemetry must not clobber agent report settings.
                set_enabled(&m, false).expect("disable telemetry");
                set_enabled(&m, true).expect("enable telemetry");
                assert!(!agent_reports_effective(&m));
                assert!(agent_reports_confirm(&m));

                // Explicitly enabling reports works even with telemetry off.
                set_enabled(&m, false).expect("disable telemetry");
                set_agent_reports(&m, Some(true)).expect("enable reports");
                assert!(agent_reports_effective(&m));
            },
        );
    }

    #[test]
    fn a_change_to_a_file_that_does_not_parse_is_refused_and_leaves_the_file_alone() {
        type Setter = fn(&Module) -> Result<()>;
        let m = scratch("broken");
        let broken = "enabled = false\nagent_reports = no\n";
        m.write_raw(SETTINGS_FILE, broken.as_bytes())
            .expect("write");

        let setters: [(&str, Setter); 3] = [
            ("enabled", |m| set_enabled(m, true)),
            ("agent_reports", |m| set_agent_reports(m, Some(true))),
            ("confirm", |m| set_agent_reports_confirm(m, true)),
        ];
        for (setting, set) in setters {
            let result = set(&m);
            let left = std::fs::read_to_string(m.raw_path(SETTINGS_FILE)).expect("read");
            assert_eq!(left, broken, "setting {setting} reset the others");
            let error = result.expect_err(setting).to_string();
            assert!(error.contains(SETTINGS_FILE), "{setting}: {error}");
        }
        let _ = std::fs::remove_dir_all(m.dir().parent().expect("root"));
    }

    const NO_ENV: [(&str, Option<&str>); 3] = [
        (ENV_VAR, None),
        (DO_NOT_TRACK_ENV, None),
        (AGENT_REPORTS_ENV, None),
    ];

    /// What such a file says is not known, and here it says "off".
    #[test]
    fn a_file_that_cannot_be_read_does_not_count_as_consent() {
        let m = scratch("unreadable");
        with_env(&NO_ENV, || {
            for (unreadable, bytes) in [
                ("a typo", &b"enabled = false\nagent_reports = no\n"[..]),
                ("not text", &b"enabled = false # \xff\n"[..]),
            ] {
                m.write_raw(SETTINGS_FILE, bytes).expect("write");
                assert!(!effective(&m), "{unreadable}: usage events are on");
                assert!(
                    !agent_reports_effective(&m),
                    "{unreadable}: agent reports are on"
                );
                assert_eq!(
                    m.read_raw(SETTINGS_FILE).expect("read").as_deref(),
                    Some(bytes),
                    "{unreadable}: reading it changed it"
                );
            }
        });
        let _ = std::fs::remove_dir_all(m.dir().parent().expect("root"));
    }

    #[test]
    fn an_env_override_leaves_the_rest_of_a_file_that_cannot_be_read_off() {
        let m = scratch("unreadable-env");
        m.write_raw(SETTINGS_FILE, b"agent_reports = no\n")
            .expect("write");
        with_env(
            &[
                (ENV_VAR, Some("1")),
                (DO_NOT_TRACK_ENV, None),
                (AGENT_REPORTS_ENV, None),
            ],
            || {
                assert!(effective(&m));
                assert!(!agent_reports_effective(&m), "the file may forbid them");
            },
        );
        with_env(
            &[
                (ENV_VAR, None),
                (DO_NOT_TRACK_ENV, None),
                (AGENT_REPORTS_ENV, Some("1")),
            ],
            || {
                assert!(agent_reports_effective(&m));
                assert!(agent_reports_confirm(&m), "the file may ask for it");
            },
        );
        let _ = std::fs::remove_dir_all(m.dir().parent().expect("root"));
    }

    #[test]
    fn whatever_is_left_of_a_saved_opt_out_reads_as_off() {
        let m = scratch("cut-short");
        set_enabled(&m, false).expect("opt out");
        let saved = m.read_raw(SETTINGS_FILE).expect("read").expect("saved");
        with_env(&NO_ENV, || {
            for end in 0..=saved.len() {
                m.write_raw(SETTINGS_FILE, &saved[..end]).expect("write");
                let left = String::from_utf8_lossy(&saved[..end]);
                assert!(!effective(&m), "usage events are on with {left:?} left");
                assert!(
                    !agent_reports_effective(&m),
                    "agent reports are on with {left:?} left"
                );
            }
        });
        let _ = std::fs::remove_dir_all(m.dir().parent().expect("root"));
    }

    #[test]
    fn do_not_track_and_env_override_agent_reports() {
        let m = scratch("env");
        set_agent_reports(&m, Some(true)).expect("save");
        with_env(
            &[
                (DO_NOT_TRACK_ENV, Some("1")),
                (AGENT_REPORTS_ENV, Some("1")),
            ],
            || {
                assert!(!agent_reports_effective(&m));
                assert_eq!(
                    agent_reports_env_override(&m),
                    Some((DO_NOT_TRACK_ENV, false))
                );
            },
        );
        with_env(
            &[(DO_NOT_TRACK_ENV, None), (AGENT_REPORTS_ENV, Some("0"))],
            || {
                assert!(!agent_reports_effective(&m));
                assert_eq!(
                    agent_reports_env_override(&m),
                    Some((AGENT_REPORTS_ENV, false))
                );
            },
        );
    }
}
