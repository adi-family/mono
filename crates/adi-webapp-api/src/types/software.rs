use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

// ------------------------------------------------------------ installed software

/// One slugged software category (`claude-code`, `codex`, `antigravity`, `bun`, or a custom slug).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct SoftwareCategoryDto {
    pub slug: String,
    pub name: String,
    pub group: String,
    #[serde(default)]
    pub description: String,
    #[serde(default)]
    pub binaries: Vec<String>,
    pub builtin: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_id: Option<String>,
}

/// One detected or manually added installation of a software category.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct SoftwareInstallDto {
    pub id: String,
    pub category: String,
    pub label: String,
    pub path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resolved_path: Option<String>,
    pub source: String,
    /// `"detected"` or `"manual"`.
    pub origin: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
    pub available: bool,
    pub is_default: bool,
    #[serde(default)]
    pub args: Vec<String>,
    #[serde(default)]
    pub env: BTreeMap<String, String>,
    #[serde(default)]
    pub version_args: Vec<String>,
    #[serde(default)]
    pub notes: String,
}

/// `GET /api/software` and `POST /api/software/rescan` — full snapshot of installed software.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct SoftwareStateDto {
    pub categories: Vec<SoftwareCategoryDto>,
    pub installs: Vec<SoftwareInstallDto>,
    pub scanned_at: u64,
}

/// `POST /api/software/save` — create or update a manual software installation.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct SaveSoftwareRequest {
    #[serde(default)]
    pub id: String,
    pub category: String,
    #[serde(default)]
    pub category_name: String,
    #[serde(default)]
    pub category_description: String,
    #[serde(default)]
    pub label: String,
    pub path: String,
    #[serde(default)]
    pub args: Vec<String>,
    #[serde(default)]
    pub env: BTreeMap<String, String>,
    #[serde(default)]
    pub version_args: Vec<String>,
    #[serde(default)]
    pub notes: String,
    #[serde(default)]
    pub set_default: bool,
}

/// `POST /api/software/delete` — remove a manual software installation by id.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct SoftwareRef {
    pub id: String,
}

/// `POST /api/software/default` — choose (or clear) the default installation for a category.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct SetSoftwareDefaultRequest {
    pub category: String,
    #[serde(default)]
    pub id: Option<String>,
}

/// `POST /api/software/probe` — check whether a candidate executable path exists and get its version.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ProbeSoftwareRequest {
    pub path: String,
    #[serde(default)]
    pub version_args: Vec<String>,
}

/// `POST /api/software/install` — install one of the allowlisted built-in AI CLI tools
/// (`claude-code`, `codex`, `antigravity`), rescan software, and return the updated snapshot.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct InstallSoftwareRequest {
    pub category: String,
}

/// Result of `POST /api/software/install`.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct InstallSoftwareResponseDto {
    pub ok: bool,
    pub category: String,
    pub installed: bool,
    #[serde(default)]
    pub output: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    pub state: SoftwareStateDto,
}

/// `POST /api/software/auth/start` / `POST /api/software/auth/cancel` — start or stop a
/// background PTY sign-in flow for an allowlisted AI CLI (`claude-code`, `codex`, `antigravity`).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct StartSoftwareAuthRequest {
    pub category: String,
}

/// `POST /api/software/auth/submit` — submit an OAuth authorization code to a running background
/// CLI sign-in session.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct SubmitSoftwareAuthRequest {
    pub category: String,
    pub code: String,
}

/// Live status of a background CLI sign-in session (`claude setup-token`, `codex login`, `agy login`).
/// Never includes raw secret/token values — captured tokens are persisted directly into the
/// encrypted secrets store and reported only via `token_saved` + `secret_name`.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct SoftwareAuthStatusDto {
    pub category: String,
    /// `"idle"` | `"starting"` | `"waiting_browser"` | `"needs_code"` | `"completed"` | `"failed"`
    pub status: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub auth_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub device_code: Option<String>,
    #[serde(default)]
    pub needs_code: bool,
    #[serde(default)]
    pub token_saved: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub secret_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

/// Result of `POST /api/software/probe`.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct SoftwareProbeDto {
    pub path: String,
    pub expanded_path: String,
    pub exists: bool,
    pub executable: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resolved_path: Option<String>,
    pub source: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}
