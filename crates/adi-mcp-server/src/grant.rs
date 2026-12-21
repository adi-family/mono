//! Per-client MCP access grants (`~/.adi/mono/mcp-bridge/grants/<id>.toml`).
//!
//! Access is **deny-by-default**: an external MCP client (`ChatGPT`, Claude, Cursor, …) only sees
//! and invokes tools permitted by its [`GrantManifest`]'s capabilities, allowed agents, and allowed
//! knowledge bases.

use std::collections::BTreeSet;

use adi_config::{Config, Timestamped, now_unix};
use serde::{Deserialize, Serialize};

use crate::error::{Error, Result};

const GRANTS_MODULE: &str = "mcp-bridge/grants";

/// Fine-grained capabilities granted to one external MCP connection.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Capability {
    /// Read node health, projects, and summary status.
    Status,
    /// List, search, and read notes from allowed knowledge bases.
    KnowledgeRead,
    /// Add and edit notes in allowed knowledge bases.
    KnowledgeWrite,
    /// List and inspect tasks.
    TasksRead,
    /// Create, update, complete, and reopen tasks.
    TasksWrite,
    /// List allowed agents, runs, transcripts, and pending questions.
    AgentsRead,
    /// Start or continue runs on allowed agents and answer pending questions.
    AgentsChat,
    /// Stop active runs on allowed agents.
    AgentsStop,
}

impl Capability {
    /// All standard read-only capabilities.
    #[must_use]
    pub fn read_only() -> BTreeSet<Self> {
        [
            Self::Status,
            Self::KnowledgeRead,
            Self::TasksRead,
            Self::AgentsRead,
        ]
        .into_iter()
        .collect()
    }

    /// Full capability set (still bounded by `allowed_agents` and `allowed_knowledge_bases`).
    #[must_use]
    pub fn all() -> BTreeSet<Self> {
        [
            Self::Status,
            Self::KnowledgeRead,
            Self::KnowledgeWrite,
            Self::TasksRead,
            Self::TasksWrite,
            Self::AgentsRead,
            Self::AgentsChat,
            Self::AgentsStop,
        ]
        .into_iter()
        .collect()
    }

    /// Canonical OAuth scope name corresponding to this capability.
    #[must_use]
    pub const fn scope_name(self) -> &'static str {
        match self {
            Self::Status => "status:read",
            Self::KnowledgeRead => "knowledge:read",
            Self::KnowledgeWrite => "knowledge:write",
            Self::TasksRead => "tasks:read",
            Self::TasksWrite => "tasks:write",
            Self::AgentsRead => "agents:read",
            Self::AgentsChat => "agents:chat",
            Self::AgentsStop => "agents:stop",
        }
    }

    /// Parse an OAuth scope string into capabilities (`adi:all` / `adi:read` expand cleanly).
    #[must_use]
    pub fn from_scope_str(scopes: &str) -> BTreeSet<Self> {
        let mut out = BTreeSet::new();
        for token in scopes.split(|c: char| c.is_whitespace() || c == ',') {
            match token.trim() {
                "adi:all" | "mcp:all" => out.extend(Self::all()),
                "adi:read" | "mcp:read" => out.extend(Self::read_only()),
                "status:read" => {
                    out.insert(Self::Status);
                }
                "knowledge:read" => {
                    out.insert(Self::KnowledgeRead);
                }
                "knowledge:write" => {
                    out.insert(Self::KnowledgeWrite);
                }
                "tasks:read" => {
                    out.insert(Self::TasksRead);
                }
                "tasks:write" => {
                    out.insert(Self::TasksWrite);
                }
                "agents:read" => {
                    out.insert(Self::AgentsRead);
                }
                "agents:chat" => {
                    out.insert(Self::AgentsChat);
                }
                "agents:stop" => {
                    out.insert(Self::AgentsStop);
                }
                _ => {}
            }
        }
        out
    }
}

/// Access scope for an entity collection (agents, knowledge bases, or projects).
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(tag = "mode", rename_all = "snake_case")]
pub enum ScopeList {
    /// Deny everything (the safe default).
    #[default]
    None,
    /// Allow only the explicitly named ids.
    Allow { ids: Vec<String> },
    /// Allow every non-system item on this node.
    All,
}

impl ScopeList {
    /// Whether `id` is permitted by this scope rule.
    #[must_use]
    pub fn allows(&self, id: &str) -> bool {
        match self {
            Self::None => false,
            Self::Allow { ids } => ids.iter().any(|item| item == id),
            Self::All => true,
        }
    }
}

/// On-disk definition of one external MCP client grant.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct GrantManifest {
    /// Human-readable label shown in Settings (e.g. `"ChatGPT — Igor"`).
    pub label: String,
    /// External client family (`"chatgpt"`, `"claude"`, `"cursor"`, `"local"`).
    pub client: String,
    /// Permitted tool capabilities.
    pub capabilities: BTreeSet<Capability>,
    /// Which ADI agents this grant may inspect or message.
    pub allowed_agents: ScopeList,
    /// Which knowledge bases (e.g. `"global/notes"`, `"project:adi/practices"`) this grant may read/write.
    pub allowed_knowledge_bases: ScopeList,
    /// Optional project filter for tasks (`ScopeList::All` means all projects).
    pub allowed_projects: ScopeList,
    /// Instant kill switch without deleting the grant.
    pub paused: bool,
    /// Whether the remote client has completed OAuth pairing against this grant.
    pub linked: bool,
    pub created_at: u64,
    pub updated_at: u64,
}

impl Default for GrantManifest {
    fn default() -> Self {
        Self {
            label: String::new(),
            client: "chatgpt".to_string(),
            capabilities: Capability::read_only(),
            allowed_agents: ScopeList::None,
            allowed_knowledge_bases: ScopeList::None,
            allowed_projects: ScopeList::All,
            paused: false,
            linked: false,
            created_at: 0,
            updated_at: 0,
        }
    }
}

impl Timestamped for GrantManifest {
    fn created_at(&self) -> u64 {
        self.created_at
    }
}

impl GrantManifest {
    /// Permissive manifest for Phase 0 local developer-mode testing (`adi-mcpd` local `/mcp`).
    #[must_use]
    pub fn local_dev() -> Self {
        Self {
            label: "Local Developer Mode".to_string(),
            client: "chatgpt-dev".to_string(),
            capabilities: Capability::all(),
            allowed_agents: ScopeList::All,
            allowed_knowledge_bases: ScopeList::All,
            allowed_projects: ScopeList::All,
            paused: false,
            linked: true,
            created_at: 0,
            updated_at: 0,
        }
    }

    /// Space-separated OAuth scope string matching this grant's capabilities.
    #[must_use]
    pub fn scope_string(&self) -> String {
        self.capabilities
            .iter()
            .map(|c| c.scope_name())
            .collect::<Vec<_>>()
            .join(" ")
    }

    /// Return a copy of this grant whose capabilities are intersected with an OAuth token's
    /// `scopes` string (empty `scopes` leaves local capabilities untouched).
    #[must_use]
    pub fn with_scope_intersection(&self, scopes: &str) -> Self {
        let trimmed = scopes.trim();
        if trimmed.is_empty() {
            return self.clone();
        }
        let token_caps = Capability::from_scope_str(trimmed);
        let mut out = self.clone();
        out.capabilities = self
            .capabilities
            .intersection(&token_caps)
            .copied()
            .collect();
        out
    }

    /// Check whether this grant is active and holds `cap`.
    ///
    /// # Errors
    /// Returns [`Error::Forbidden`] when paused or missing the capability.
    pub fn require_capability(&self, cap: Capability) -> Result<()> {
        if self.paused {
            return Err(Error::Forbidden("this MCP grant is paused".to_string()));
        }
        if !self.capabilities.contains(&cap) {
            return Err(Error::Forbidden(format!(
                "grant does not permit capability `{}`",
                cap.scope_name()
            )));
        }
        Ok(())
    }

    /// Check whether this grant may access `agent`.
    ///
    /// # Errors
    /// Returns [`Error::Forbidden`] if `agent` is outside `allowed_agents`.
    pub fn require_agent(&self, agent: &str) -> Result<()> {
        if !self.allowed_agents.allows(agent) {
            return Err(Error::Forbidden(format!(
                "grant is not allowed to access agent `{agent}`"
            )));
        }
        Ok(())
    }

    /// Check whether this grant may access `base`.
    ///
    /// # Errors
    /// Returns [`Error::Forbidden`] if `base` is outside `allowed_knowledge_bases`.
    pub fn require_knowledge_base(&self, base: &str) -> Result<()> {
        if !self.allowed_knowledge_bases.allows(base) {
            return Err(Error::Forbidden(format!(
                "grant is not allowed to access knowledge base `{base}`"
            )));
        }
        Ok(())
    }

    /// Check whether this grant may access `project`.
    ///
    /// Unscoped (`None` / empty) items are only permitted when `allowed_projects` is
    /// [`ScopeList::All`]; restricted grants (`ScopeList::None` or `ScopeList::Allow`) deny
    /// unscoped items as well as disallowed project ids.
    ///
    /// # Errors
    /// Returns [`Error::Forbidden`] if `project` is outside `allowed_projects`.
    pub fn require_project(&self, project: Option<&str>) -> Result<()> {
        let normalized = project.map(str::trim).filter(|s| !s.is_empty());
        match (&self.allowed_projects, normalized) {
            (ScopeList::All, _) => Ok(()),
            (ScopeList::None, _) => Err(Error::Forbidden(
                "grant is not allowed to access any projects".to_string(),
            )),
            (ScopeList::Allow { ids }, Some(p)) => {
                if ids.iter().any(|item| item == p) {
                    Ok(())
                } else {
                    Err(Error::Forbidden(format!(
                        "grant is not allowed to access project `{p}`"
                    )))
                }
            }
            (ScopeList::Allow { .. }, None) => Err(Error::Forbidden(
                "grant is restricted to specific projects and cannot access unscoped items"
                    .to_string(),
            )),
        }
    }
}

/// One persisted grant paired with its filename-derived id.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Grant {
    pub id: String,
    pub manifest: GrantManifest,
}

/// Mint a cryptographically random, non-guessable grant id (UUID v4).
#[must_use]
pub fn new_grant_id() -> String {
    uuid::Uuid::new_v4().to_string()
}

fn validate_id(id: &str) -> Result<()> {
    adi_config::validate_name(id, Error::InvalidId)
}

/// File-backed store of MCP grants (`~/.adi/mono/mcp-bridge/grants/<id>.toml`).
#[derive(Debug, Clone)]
pub struct Grants {
    config: Config,
}

impl Default for Grants {
    fn default() -> Self {
        Self::open()
    }
}

impl Grants {
    /// Open the default store (`~/.adi/mono`).
    #[must_use]
    pub fn open() -> Self {
        Self {
            config: Config::open(),
        }
    }

    /// Open a store backed by `config`.
    #[must_use]
    pub fn with_config(config: Config) -> Self {
        Self { config }
    }

    fn module(&self) -> adi_config::Module {
        self.config.module(GRANTS_MODULE)
    }

    /// List all persisted grants, newest first.
    ///
    /// # Errors
    /// Propagates directory or manifest parse errors.
    pub fn list(&self) -> Result<Vec<Grant>> {
        let dir = self.module().dir().to_path_buf();
        let entries = match std::fs::read_dir(dir) {
            Ok(entries) => entries,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
            Err(e) => return Err(Error::Io(e)),
        };
        let mut out = Vec::new();
        for entry in entries.flatten() {
            let path = entry.path();
            if path.extension().and_then(|e| e.to_str()) != Some(adi_config::MANIFEST_EXT) {
                continue;
            }
            let Some(id) = path.file_stem().and_then(|s| s.to_str()) else {
                continue;
            };
            if let Some(grant) = self.get(id)? {
                out.push(grant);
            }
        }
        out.sort_by(|a, b| {
            b.manifest
                .created_at
                .cmp(&a.manifest.created_at)
                .then_with(|| b.id.cmp(&a.id))
        });
        Ok(out)
    }

    /// Load one grant by id.
    ///
    /// # Errors
    /// Returns [`Error::InvalidId`] or config parse errors.
    pub fn get(&self, id: &str) -> Result<Option<Grant>> {
        validate_id(id)?;
        let file = self.module().manifest_file::<GrantManifest>(id);
        if !file.exists() {
            return Ok(None);
        }
        Ok(Some(Grant {
            id: id.to_string(),
            manifest: file.load()?,
        }))
    }

    /// Require an existing grant by id.
    ///
    /// # Errors
    /// Returns [`Error::GrantNotFound`] if missing.
    pub fn require(&self, id: &str) -> Result<Grant> {
        self.get(id)?
            .ok_or_else(|| Error::GrantNotFound(id.to_string()))
    }

    /// Create or update a grant, stamping `created_at` and `updated_at`.
    ///
    /// # Errors
    /// Returns [`Error::InvalidId`] or persistence errors.
    pub fn save(&self, id: &str, mut manifest: GrantManifest) -> Result<Grant> {
        validate_id(id)?;
        let now = now_unix();
        let existing = self.get(id)?;
        manifest.created_at = existing.map_or(now, |g| g.manifest.created_at);
        manifest.updated_at = now;
        self.module().manifest_file(id).save(&manifest)?;
        Ok(Grant {
            id: id.to_string(),
            manifest,
        })
    }

    /// Pause or resume an existing grant.
    ///
    /// # Errors
    /// Returns [`Error::GrantNotFound`] if missing.
    pub fn set_paused(&self, id: &str, paused: bool) -> Result<Grant> {
        let mut grant = self.require(id)?;
        grant.manifest.paused = paused;
        self.save(id, grant.manifest)
    }

    /// Delete a grant, returning whether it existed.
    ///
    /// # Errors
    /// Returns [`Error::InvalidId`] or removal errors.
    pub fn delete(&self, id: &str) -> Result<bool> {
        validate_id(id)?;
        Ok(self.module().remove_manifest(id)?)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn grant_crud_and_policy_checks() {
        let dir = tempfile::tempdir().expect("tempdir");
        let store = Grants::with_config(Config::with_root(dir.path()));
        let id = new_grant_id();
        let manifest = GrantManifest {
            label: "ChatGPT".into(),
            client: "chatgpt".into(),
            capabilities: [Capability::KnowledgeRead, Capability::AgentsRead]
                .into_iter()
                .collect(),
            allowed_agents: ScopeList::Allow {
                ids: vec!["adi-agent".into()],
            },
            allowed_knowledge_bases: ScopeList::Allow {
                ids: vec!["project:adi/practices".into()],
            },
            allowed_projects: ScopeList::All,
            paused: false,
            linked: false,
            created_at: 0,
            updated_at: 0,
        };
        let saved = store.save(&id, manifest).expect("save");
        assert!(saved.manifest.created_at > 0);
        assert!(
            saved
                .manifest
                .require_capability(Capability::KnowledgeRead)
                .is_ok()
        );
        assert!(
            saved
                .manifest
                .require_capability(Capability::AgentsChat)
                .is_err()
        );
        assert!(saved.manifest.require_agent("adi-agent").is_ok());
        assert!(saved.manifest.require_agent("secret-agent").is_err());
        assert!(
            saved
                .manifest
                .require_knowledge_base("project:adi/practices")
                .is_ok()
        );
        assert!(
            saved
                .manifest
                .require_knowledge_base("agent:adi-agent/memory")
                .is_err()
        );

        let paused = store.set_paused(&id, true).expect("pause");
        assert!(
            paused
                .manifest
                .require_capability(Capability::KnowledgeRead)
                .is_err()
        );
        assert!(store.delete(&id).expect("delete"));
        assert!(store.list().expect("list").is_empty());
    }
}
