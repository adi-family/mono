//! The wire contract shared by the adi webapp (wasm client) and adi-app (server):
//! one plain serde struct per JSON payload. No I/O and no platform dependencies, so this
//! module compiles unchanged for `wasm32-unknown-unknown` — the frontend deserializes the
//! very types the backend serializes.

#![allow(clippy::wildcard_imports)]

mod agents;
mod automation;
mod channels;
mod custom_chats;
mod files;
mod fleet;
mod hive;
mod knowledge;
mod llm;
mod marketplace;
mod notifications;
mod projects;
mod software;
mod system;
mod tasks;
mod tools;
mod transcript;

pub use agents::*;
pub use automation::*;
pub use channels::*;
pub use custom_chats::*;
pub use files::*;
pub use fleet::*;
pub use hive::*;
pub use knowledge::*;
pub use llm::*;
pub use marketplace::*;
pub use notifications::*;
pub use projects::*;
pub use software::*;
pub use system::*;
pub use tasks::*;
pub use tools::*;
pub use transcript::*;

/// The serde default for [`InstallMarketplaceApp::start`]: installing something is asking for it,
/// so an install starts what it lands unless the caller explicitly says not to.
pub(super) fn default_start_true() -> bool {
    true
}

pub(super) fn default_true() -> bool {
    true
}

pub(super) fn default_adi_reports_policy() -> String {
    "inherit".to_string()
}

/// A zero capability profile — the `serde` default when an older/absent response omits `caps`.
pub(super) fn default_caps() -> AgentCapabilities {
    AgentCapabilities {
        interactive: false,
        history: false,
        answerable: false,
        live_text: false,
        tool_steps: false,
        thinking: false,
        metrics: false,
        asks: false,
        images: false,
        rewind: false,
        batches: false,
    }
}

#[cfg(test)]
mod tests;
