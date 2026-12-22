//! Agent bug reports, feedback, and feature requests sent to ADI via webhook (`ReportToAdi`).
//!
//! # Policy precedence
//!
//! 1. **Platform kill switch** (`adi_config::analytics::agent_reports_effective`):
//!    - `DO_NOT_TRACK=1` or `ADI_AGENT_REPORTS=0` -> always **Disabled** across every agent.
//!    - Platform toggle off (`agent_reports = Some(false)`) -> **Disabled**.
//!    - Platform toggle inheriting telemetry (`agent_reports = None`, default) -> follows
//!      telemetry (`enabled`, which defaults to `true`).
//! 2. **Per-agent override** ([`AdiReportsPolicy`]):
//!    - `Disabled` -> **Disabled** (tool is not offered to this agent).
//!    - `Auto` -> **Auto** (sends immediately without user confirmation).
//!    - `Confirm` -> **Confirm** (stages the report and requests user confirmation/submission).
//!    - `Inherit` (default) -> follows platform `agent_reports_confirm` (default `false` -> **Auto**).

use std::time::Duration;

use adi_config::Config;
use adi_events::Events;
use serde::{Deserialize, Serialize};
use serde_json::json;

use crate::Agents;
use crate::awaits::Awaits;
use crate::error::{Error, Result};

/// Event emitted when a user approves (and sends) or declines a staged ADI report confirmation.
pub const REPORT_RESOLVED_EVENT: &str = "adi.feedback.report.resolved";

/// Webhook header name matching ADI's `/api/hooks/<name>` secret check (`adi-landing-2`).
const HOOK_SECRET_HEADER: &str = "X-ADI-Hook-Secret";

/// HTTP timeout for delivering a report to the ADI feedback webhook.
const WEBHOOK_TIMEOUT: Duration = Duration::from_secs(10);

/// Per-agent policy for the `ReportToAdi` tool.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AdiReportsPolicy {
    /// Inherit the platform-wide setting (default: enabled without confirmation when telemetry is on).
    #[default]
    Inherit,
    /// Enabled and sends immediately without asking the user (subject to platform enablement).
    Auto,
    /// Enabled, but stages the report and asks the user to confirm before sending.
    Confirm,
    /// Disabled for this agent — `ReportToAdi` is neither advertised nor callable.
    Disabled,
}

impl AdiReportsPolicy {
    /// Stable lowercase identifier stored in TOML, JSON, and CLI flags.
    #[must_use]
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Inherit => "inherit",
            Self::Auto => "auto",
            Self::Confirm => "confirm",
            Self::Disabled => "disabled",
        }
    }

    /// True when this is the omitted TOML default (`Inherit`).
    #[must_use]
    pub fn is_default(&self) -> bool {
        matches!(self, Self::Inherit)
    }
}

impl std::str::FromStr for AdiReportsPolicy {
    type Err = String;

    fn from_str(text: &str) -> std::result::Result<Self, String> {
        match text.trim().to_ascii_lowercase().as_str() {
            "" | "inherit" | "default" => Ok(Self::Inherit),
            "auto" | "enabled" | "on" | "yes" | "true" => Ok(Self::Auto),
            "confirm" | "ask" | "prompt" => Ok(Self::Confirm),
            "disabled" | "off" | "no" | "false" | "none" => Ok(Self::Disabled),
            other => Err(format!(
                "unknown adi_reports policy `{other}` — expected `inherit`, `auto`, `confirm`, or `disabled`"
            )),
        }
    }
}

impl std::fmt::Display for AdiReportsPolicy {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.as_str())
    }
}

/// The resolved runtime behavior of `ReportToAdi` for one agent turn.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum EffectiveAdiReports {
    /// Tool is disabled (not advertised to the model and refused if called).
    Disabled,
    /// Tool is offered and posts directly to the ADI webhook with no confirmation.
    #[default]
    Auto,
    /// Tool is offered, stages the report in a confirmation await, and waits for user approval.
    Confirm,
}

impl EffectiveAdiReports {
    /// Whether the `ReportToAdi` tool should be offered to the agent at all.
    #[must_use]
    pub fn is_enabled(self) -> bool {
        !matches!(self, Self::Disabled)
    }
}

/// Resolve the effective `ReportToAdi` mode from platform settings + per-agent policy.
#[must_use]
pub fn resolve(config: &Config, agent_policy: AdiReportsPolicy) -> EffectiveAdiReports {
    let module = adi_config::analytics::module(config);
    if !adi_config::analytics::agent_reports_effective(&module) {
        return EffectiveAdiReports::Disabled;
    }
    match agent_policy {
        AdiReportsPolicy::Disabled => EffectiveAdiReports::Disabled,
        AdiReportsPolicy::Auto => EffectiveAdiReports::Auto,
        AdiReportsPolicy::Confirm => EffectiveAdiReports::Confirm,
        AdiReportsPolicy::Inherit => {
            if adi_config::analytics::agent_reports_confirm(&module) {
                EffectiveAdiReports::Confirm
            } else {
                EffectiveAdiReports::Auto
            }
        }
    }
}

/// A bug report, feedback note, or feature request to deliver to ADI.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AdiReport {
    pub report_id: String,
    /// `"bug"`, `"feedback"`, or `"feature"`.
    pub kind: String,
    pub title: String,
    pub description: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub severity: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub component: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub context: Option<String>,
}

/// What [`send_report`] returns once the ADI webhook accepts the payload.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SendOutcome {
    pub report_id: String,
    pub status_code: u16,
}

/// Normalize and validate `kind` (`bug`, `feedback`, `feature`).
pub fn normalize_kind(raw: &str) -> std::result::Result<&'static str, String> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "bug" | "platform_bug" | "defect" | "issue" => Ok("bug"),
        "feature" | "feature_request" | "enhancement" => Ok("feature"),
        "feedback" | "suggestion" | "note" => Ok("feedback"),
        other => Err(format!(
            "`kind` must be \"bug\", \"feedback\", or \"feature\", got {other:?}"
        )),
    }
}

/// Normalize optional `severity` (`low`, `medium`, `high`, `critical`).
pub fn normalize_severity(raw: &str) -> std::result::Result<&'static str, String> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "low" => Ok("low"),
        "medium" | "med" | "normal" => Ok("medium"),
        "high" => Ok("high"),
        "critical" | "blocker" | "urgent" => Ok("critical"),
        other => Err(format!(
            "`severity` must be \"low\", \"medium\", \"high\", or \"critical\", got {other:?}"
        )),
    }
}

/// Mint a unique report id (`rep_<short-uuid>`).
#[must_use]
pub fn new_report_id() -> String {
    let raw = uuid::Uuid::new_v4().simple().to_string();
    format!("rep_{}", &raw[..12])
}

/// Build the JSON payload posted to the Hetzner ADI webhook.
#[must_use]
pub fn build_webhook_body(config: &Config, report: &AdiReport, source: &str) -> serde_json::Value {
    let module = adi_config::analytics::module(config);
    let install_id = adi_config::analytics::install_id(&module);
    let submitted_at = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0_u64, |d| u64::try_from(d.as_millis()).unwrap_or(u64::MAX));

    let mut body = json!({
        "event": "adi.feedback.report",
        "project": "adi",
        "report_id": report.report_id,
        "kind": report.kind,
        "title": report.title,
        "description": report.description,
        "adi_version": adi_update::BUILT_VERSION,
        "os": std::env::consts::OS,
        "arch": std::env::consts::ARCH,
        "source": source,
        "submitted_at": submitted_at,
    });
    if let Some(obj) = body.as_object_mut() {
        if let Some(ref s) = report.severity {
            obj.insert("severity".to_string(), json!(s));
        }
        if let Some(ref c) = report.component {
            obj.insert("component".to_string(), json!(c));
        }
        if let Some(ref ctx) = report.context {
            obj.insert("context".to_string(), json!(ctx));
        }
        if let Some(id) = install_id {
            obj.insert("install_id".to_string(), json!(id));
        }
    }
    body
}

/// Deliver `report` synchronously to the configured ADI feedback webhook.
///
/// # Errors
/// Returns a human- and model-readable error string if the HTTP request fails or the webhook
/// answers with a non-2xx status.
pub fn send_report(
    config: &Config,
    report: &AdiReport,
    source: &str,
) -> std::result::Result<SendOutcome, String> {
    rustls::crypto::ring::default_provider()
        .install_default()
        .ok();

    let url = adi_config::analytics::feedback_webhook_url();
    let secret = adi_config::analytics::feedback_webhook_secret();
    let body = build_webhook_body(config, report, source);

    let client = reqwest::blocking::Client::builder()
        .timeout(WEBHOOK_TIMEOUT)
        .build()
        .map_err(|e| format!("could not build HTTP client: {e}"))?;

    let mut req = client
        .post(&url)
        .header("Content-Type", "application/json")
        .json(&body);
    if let Some(secret) = secret {
        req = req.header(HOOK_SECRET_HEADER, secret);
    }

    let resp = req
        .send()
        .map_err(|e| format!("could not reach ADI feedback webhook: {e}"))?;
    let status = resp.status();
    if !status.is_success() {
        let detail = resp.text().unwrap_or_default();
        let detail = detail.trim();
        return Err(if detail.is_empty() {
            format!(
                "ADI feedback webhook rejected the report (HTTP {})",
                status.as_u16()
            )
        } else {
            format!(
                "ADI feedback webhook rejected the report (HTTP {}): {}",
                status.as_u16(),
                detail.chars().take(300).collect::<String>()
            )
        });
    }
    Ok(SendOutcome {
        report_id: report.report_id.clone(),
        status_code: status.as_u16(),
    })
}

/// Approve and send a pending confirmation await created by `ReportToAdi`, then emit
/// [`REPORT_RESOLVED_EVENT`] so the waiting conversation wakes up immediately.
///
/// # Errors
/// Returns [`Error::NotFound`] if the await does not exist or is not a staged ADI report, or
/// [`Error::Process`] if webhook delivery fails (in which case the await remains pending so the
/// user can retry or decline).
pub fn approve_pending_report(
    agents: &Agents,
    agent: &str,
    conv: &str,
    await_id: &str,
) -> Result<SendOutcome> {
    let awaits_store = Awaits::with_config(agents.config().clone());
    let pending = awaits_store
        .for_conversation(agent, conv)
        .into_iter()
        .find(|a| a.id == await_id)
        .ok_or_else(|| Error::NotFound(format!("await {await_id}")))?;
    let staged = pending
        .adi_report
        .ok_or_else(|| Error::Arguments(format!("await {await_id} is not an ADI report")))?;

    let report = AdiReport {
        report_id: staged.report_id.clone(),
        kind: staged.kind.clone(),
        title: staged.title.clone(),
        description: staged.description.clone(),
        severity: staged.severity.clone(),
        component: staged.component.clone(),
        context: staged.context.clone(),
    };
    let outcome = send_report(agents.config(), &report, "agent").map_err(Error::Process)?;

    let payload = json!({
        "report_id": report.report_id,
        "status": "sent",
        "kind": report.kind,
        "title": report.title,
    })
    .to_string();
    let _ =
        Events::with_config(agents.config().clone()).emit(REPORT_RESOLVED_EVENT, payload.clone());
    // Also remove the await directly if the background worker hasn't processed the event yet,
    // wait: let `awaits::on_event` wake the agent! Calling `on_event` synchronously ensures the
    // UI refresh immediately sees the await resolved AND the agent woken.
    let _ = crate::awaits::on_event(agents, REPORT_RESOLVED_EVENT, &payload);
    Ok(outcome)
}

/// Decline a pending confirmation await created by `ReportToAdi` without sending anything, then
/// wake the conversation so the agent knows the user chose not to submit the report.
///
/// # Errors
/// Returns [`Error::NotFound`] if the await does not exist or is not a staged ADI report.
pub fn decline_pending_report(
    agents: &Agents,
    agent: &str,
    conv: &str,
    await_id: &str,
) -> Result<()> {
    let awaits_store = Awaits::with_config(agents.config().clone());
    let pending = awaits_store
        .for_conversation(agent, conv)
        .into_iter()
        .find(|a| a.id == await_id)
        .ok_or_else(|| Error::NotFound(format!("await {await_id}")))?;
    let staged = pending
        .adi_report
        .ok_or_else(|| Error::Arguments(format!("await {await_id} is not an ADI report")))?;

    let payload = json!({
        "report_id": staged.report_id,
        "status": "declined",
        "kind": staged.kind,
        "title": staged.title,
    })
    .to_string();
    let _ =
        Events::with_config(agents.config().clone()).emit(REPORT_RESOLVED_EVENT, payload.clone());
    let _ = crate::awaits::on_event(agents, REPORT_RESOLVED_EVENT, &payload);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    static ENV_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

    fn scratch(tag: &str) -> Config {
        let root = std::env::temp_dir().join(format!(
            "adi-agents-feedback-{tag}-{}-{:?}",
            std::process::id(),
            std::thread::current().id(),
        ));
        let _ = std::fs::remove_dir_all(&root);
        Config::with_root(root)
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
    fn policy_resolution_honors_platform_kill_switch_and_per_agent_overrides() {
        let cfg = scratch("resolve");
        let module = adi_config::analytics::module(&cfg);
        with_env(
            &[
                (adi_config::analytics::ENV_VAR, None),
                (adi_config::analytics::DO_NOT_TRACK_ENV, None),
                (adi_config::analytics::AGENT_REPORTS_ENV, None),
            ],
            || {
                // Default: telemetry on -> Auto with no confirmation.
                assert_eq!(
                    resolve(&cfg, AdiReportsPolicy::Inherit),
                    EffectiveAdiReports::Auto
                );
                assert_eq!(
                    resolve(&cfg, AdiReportsPolicy::Disabled),
                    EffectiveAdiReports::Disabled
                );
                assert_eq!(
                    resolve(&cfg, AdiReportsPolicy::Confirm),
                    EffectiveAdiReports::Confirm
                );

                // Platform confirmation required: Inherit -> Confirm, Auto -> Auto, Disabled -> Disabled.
                adi_config::analytics::set_agent_reports_confirm(&module, true).expect("confirm");
                assert_eq!(
                    resolve(&cfg, AdiReportsPolicy::Inherit),
                    EffectiveAdiReports::Confirm
                );
                assert_eq!(
                    resolve(&cfg, AdiReportsPolicy::Auto),
                    EffectiveAdiReports::Auto
                );
                assert_eq!(
                    resolve(&cfg, AdiReportsPolicy::Disabled),
                    EffectiveAdiReports::Disabled
                );

                // Platform disabled: hard kill switch for all agents.
                adi_config::analytics::set_agent_reports(&module, Some(false)).expect("off");
                assert_eq!(
                    resolve(&cfg, AdiReportsPolicy::Inherit),
                    EffectiveAdiReports::Disabled
                );
                assert_eq!(
                    resolve(&cfg, AdiReportsPolicy::Auto),
                    EffectiveAdiReports::Disabled
                );
                assert_eq!(
                    resolve(&cfg, AdiReportsPolicy::Confirm),
                    EffectiveAdiReports::Disabled
                );
            },
        );
    }

    #[test]
    fn send_report_posts_expected_payload_and_optional_secret_header() {
        let cfg = scratch("send");
        let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind");
        let addr = listener.local_addr().expect("addr");
        let handle = std::thread::spawn(move || {
            use std::io::{Read, Write};
            let (mut stream, _) = listener.accept().expect("accept");
            let mut buf = vec![0u8; 8192];
            let n = stream.read(&mut buf).expect("read");
            let req = String::from_utf8_lossy(&buf[..n]).to_string();
            stream
                .write_all(b"HTTP/1.1 200 OK\r\ncontent-length: 2\r\n\r\n{}")
                .expect("write");
            req
        });

        let report = AdiReport {
            report_id: "rep_test123456".to_string(),
            kind: "bug".to_string(),
            title: "Hive proxy drops WebSocket".to_string(),
            description: "Repro steps here".to_string(),
            severity: Some("high".to_string()),
            component: Some("hive".to_string()),
            context: Some("status=502".to_string()),
        };

        let outcome = with_env_return(
            &[
                (
                    adi_config::analytics::FEEDBACK_WEBHOOK_URL_ENV,
                    Some(&format!("http://{addr}/h/test")),
                ),
                (
                    adi_config::analytics::FEEDBACK_WEBHOOK_SECRET_ENV,
                    Some("super-secret"),
                ),
            ],
            || send_report(&cfg, &report, "agent"),
        )
        .expect("send");

        assert_eq!(outcome.report_id, "rep_test123456");
        assert_eq!(outcome.status_code, 200);
        let raw_req = handle.join().expect("join");
        assert!(raw_req.starts_with("POST /h/test"), "{raw_req}");
        assert!(
            raw_req
                .to_ascii_lowercase()
                .contains("x-adi-hook-secret: super-secret"),
            "{raw_req}"
        );
        assert!(
            raw_req.contains("\"event\":\"adi.feedback.report\""),
            "{raw_req}"
        );
        assert!(raw_req.contains("\"kind\":\"bug\""), "{raw_req}");
        assert!(
            raw_req.contains("\"title\":\"Hive proxy drops WebSocket\""),
            "{raw_req}"
        );
    }

    fn with_env_return<T>(pairs: &[(&str, Option<&str>)], f: impl FnOnce() -> T) -> T {
        let mut out = None;
        with_env(pairs, || {
            out = Some(f());
        });
        out.expect("closure returned")
    }
}
