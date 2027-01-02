//! Typed errors for `adi-escalations`.

use thiserror::Error;

/// Everything an escalation operation can fail with.
#[derive(Debug, Error)]
pub enum Error {
    #[error("escalation not found: {0}")]
    NotFound(String),

    #[error("escalation {id} is already {status} and cannot be modified")]
    AlreadySettled { id: String, status: String },

    #[error("invalid argument: {0}")]
    Invalid(String),

    #[error("payload failed output_schema validation: {0}")]
    SchemaValidation(String),

    #[error("invalid output_schema: {0}")]
    InvalidSchema(String),

    #[error("storage error: {0}")]
    Store(#[from] anyhow::Error),

    #[error("io error: {0}")]
    Io(#[from] std::io::Error),
}

pub type Result<T> = std::result::Result<T, Error>;
