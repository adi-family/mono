//! Typed errors for `adi-mcp-server`.

use thiserror::Error;

/// Convenience result alias for this crate.
pub type Result<T> = std::result::Result<T, Error>;

/// Errors returned by grant persistence, policy enforcement, tool execution, or upstream calls.
#[derive(Debug, Error)]
pub enum Error {
    #[error("invalid grant id `{0}`")]
    InvalidId(String),

    #[error("grant not found: {0}")]
    GrantNotFound(String),

    #[error("permission denied: {0}")]
    Forbidden(String),

    #[error("invalid arguments: {0}")]
    InvalidArguments(String),

    #[error("not found: {0}")]
    NotFound(String),

    #[error("upstream app API error: {0}")]
    Upstream(String),

    #[error("bridge protocol error: {0}")]
    Protocol(String),

    #[error(transparent)]
    Config(#[from] adi_config::Error),

    #[error(transparent)]
    Secrets(#[from] adi_secrets::Error),

    #[error(transparent)]
    Agents(#[from] adi_agents::Error),

    #[error(transparent)]
    Tasks(#[from] adi_tasks::Error),

    #[error(transparent)]
    Projects(#[from] adi_projects::Error),

    #[error(transparent)]
    Json(#[from] serde_json::Error),

    #[error(transparent)]
    Io(#[from] std::io::Error),
}
