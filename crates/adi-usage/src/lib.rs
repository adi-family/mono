//! adi-usage — first-party usage events for the Individuals funnel (ADI-MONO-157).
//!
//! Started beside `adi_triggers::EventDispatcher` (`adi-app/src/main.rs`), this reads the
//! platform event bus with its own cursor, applies the collector's allowlist
//! (`adi-analytics:dictionary/events.json`) and queues the result to
//! `~/.adi/mono/analytics/queue.jsonl`. A timer flushes the queue to the collector
//! (`POST <relay>/v1/app`) every ten minutes and once more at shutdown.
//!
//! **On by default** (operator decision, 2026-10-16) — [`settings::DEFAULT_ENABLED`] is the one
//! constant that decides. `DO_NOT_TRACK=1`, `ADI_ANALYTICS=0` or the Settings page toggle switch
//! it off, and a settings file that cannot be read counts as "off", since it may say so. While it
//! (or an env override, or the panel's toggle) says off, [`dispatch::Usage`] still catches up on
//! the bus and acks every event — so switching this on later resumes from "now" rather than
//! replaying a backlog — but queues and sends nothing.
//!
//! ```text
//! bus (adi_events) ──▶ dispatch::Usage ──▶ queue.jsonl ──▶ client::flush ──▶ POST /v1/app
//!                        │                                      ▲
//!                        └─ settings::effective() gates both ───┘
//! ```

mod client;
mod dispatch;
mod queue;
mod settings;
mod state;

pub use client::{DEFAULT_RELAY_URL, FlushOutcome, RELAY_URL_ENV};
pub use dispatch::Usage;
pub use settings::{
    AGENT_REPORTS_ENV, DEFAULT_ENABLED, DEFAULT_FEEDBACK_WEBHOOK_URL, DO_NOT_TRACK_ENV, ENV_VAR,
    FEEDBACK_WEBHOOK_SECRET_ENV, FEEDBACK_WEBHOOK_URL_ENV, Settings, agent_reports_confirm,
    agent_reports_effective, agent_reports_env_override, effective, env_override,
    feedback_webhook_secret, feedback_webhook_url, set_agent_reports, set_agent_reports_confirm,
    set_enabled,
};
pub use state::{State, forget};

/// This crate's module directory within the standard store: `~/.adi/mono/analytics`.
pub const MODULE: &str = "analytics";

/// A handle to [`MODULE`] in the given store — what the panel's `/api/analytics` handlers and
/// `adi-mono analytics` both open before calling into [`settings`] or [`state`].
#[must_use]
pub fn module(config: &adi_config::Config) -> adi_config::Module {
    config.module(MODULE)
}
