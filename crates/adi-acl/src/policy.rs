//! ACL rule parsing, policy storage, and deny-overrides-allow evaluation.
//!
//! # Rule grammar
//!
//! Every rule in `allow` or `deny` has the form:
//!
//! ```text
//! <perm_pattern>[@<resource_glob>]
//! ```
//!
//! Where `<perm_pattern>` is one of:
//! - `*` — matches every permission.
//! - `<prefix>:*` — matches every permission whose id starts with `<prefix>:` (e.g. `update:*`,
//!   `projects:files:*`).
//! - `<exact_permission_id>` — matches one permission from [`crate::catalog::PERMISSIONS`]
//!   (e.g. `update:run`, `apps:launch`).
//!
//! And the optional `@<resource_glob>` narrows the rule to matching resources (`*` matches any
//! sequence of characters, case-insensitively on ASCII? No — exact case-sensitive match except
//! glob `*`, matching how agent/project/app IDs work in ADI).
//!
//! # Evaluation order
//!
//! 1. **Local caller** (`EffectiveAcl::local_superuser()`): always allowed.
//! 2. **Explicit `deny` rules**: if any deny rule matches `(permission, resource)`, **DENY** —
//!    even for an `admin` role.
//! 3. **Explicit `allow` rules**: if any allow rule matches `(permission, resource)`, **ALLOW**.
//! 4. **Base preset / role rules**: derived from `policy.preset` if set, otherwise from the
//!    peer's `BaseRole` (`admin` → `["*"]`, `member` → `MEMBER_RULES`).
//! 5. **Default-deny**: anything not matched is **DENIED**.

use std::collections::BTreeMap;
use std::fmt;
use std::str::FromStr;

use anyhow::{bail, ensure};
use serde::{Deserialize, Serialize};

use crate::catalog::{ADMIN_RULES, MEMBER_RULES, PERMISSIONS, find_permission, find_preset};

/// The coarse role stored on a fleet record (`admin` or `member`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum BaseRole {
    #[default]
    Admin,
    Member,
}

impl BaseRole {
    #[must_use]
    pub const fn is_admin(self) -> bool {
        matches!(self, Self::Admin)
    }

    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Admin => "admin",
            Self::Member => "member",
        }
    }
}

impl fmt::Display for BaseRole {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

/// One parsed ACL rule: `<perm_pattern>[@<resource_glob>]`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AclRule {
    /// Permission selector (`"*"`, `"update:*"`, or `"update:run"`).
    pub permission: String,
    /// Optional resource glob (e.g. `"adi-agent"`, `"nosh*"`, `"*"`). `None` applies to any resource.
    pub resource: Option<String>,
}

impl AclRule {
    /// Validate and parse a rule string.
    ///
    /// # Errors
    /// Returns an error if the permission pattern does not match any known permission or if the
    /// resource glob is empty or contains whitespace.
    pub fn parse(raw: &str) -> anyhow::Result<Self> {
        let trimmed = raw.trim();
        ensure!(!trimmed.is_empty(), "ACL rule cannot be empty");
        ensure!(
            !trimmed.chars().any(char::is_whitespace),
            "ACL rule {trimmed:?} cannot contain whitespace"
        );
        let (perm_part, resource) = match trimmed.split_once('@') {
            Some((p, r)) => {
                ensure!(
                    !r.is_empty(),
                    "ACL rule {trimmed:?} has an empty resource after `@`"
                );
                ensure!(
                    !r.contains('@'),
                    "ACL rule {trimmed:?} cannot contain more than one `@`"
                );
                (p, Some(r.to_string()))
            }
            None => (trimmed, None),
        };
        validate_permission_pattern(perm_part)?;
        Ok(Self {
            permission: perm_part.to_string(),
            resource,
        })
    }

    /// Does this rule match `(permission, resource)`?
    ///
    /// - An unscoped rule (`self.resource == None`) matches regardless of whether `resource` is
    ///   `Some` or `None`.
    /// - A resource-scoped rule (`self.resource == Some(glob)`) matches only when `resource` is
    ///   `Some(actual)` and `glob_matches(glob, actual)` is true (or `glob == "*"`).
    #[must_use]
    pub fn matches(&self, permission: &str, resource: Option<&str>) -> bool {
        if !permission_pattern_matches(&self.permission, permission) {
            return false;
        }
        match (&self.resource, resource) {
            (None, _) => true,
            (Some(glob), Some(actual)) => glob_matches(glob, actual),
            (Some(glob), None) => glob == "*",
        }
    }

    /// Does this rule match `permission` for *at least some* resource (including scoped rules)?
    /// Useful for UI checks like "does the user have any permission to run at least one agent?".
    #[must_use]
    pub fn matches_any_resource(&self, permission: &str) -> bool {
        permission_pattern_matches(&self.permission, permission)
    }
}

impl FromStr for AclRule {
    type Err = anyhow::Error;

    fn from_str(s: &str) -> Result<Self, Self::Err> {
        Self::parse(s)
    }
}

impl fmt::Display for AclRule {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match &self.resource {
            Some(res) => write!(f, "{}@{res}", self.permission),
            None => f.write_str(&self.permission),
        }
    }
}

/// Validate a permission pattern (`"*"`, `"<prefix>:*"`, or a known permission id).
///
/// # Errors
/// Fails when the pattern is neither `*`, a `<prefix>:*` covering at least one known permission,
/// nor an exact permission id in [`PERMISSIONS`].
pub fn validate_permission_pattern(pattern: &str) -> anyhow::Result<()> {
    if pattern == "*" {
        return Ok(());
    }
    if let Some(prefix) = pattern.strip_suffix(":*") {
        ensure!(
            !prefix.is_empty(),
            "wildcard permission {pattern:?} is missing a domain prefix"
        );
        let prefix_colon = format!("{prefix}:");
        let covers_any = PERMISSIONS.iter().any(|p| p.id.starts_with(&prefix_colon));
        ensure!(
            covers_any,
            "unknown permission prefix {pattern:?} (does not match any catalog permission)"
        );
        return Ok(());
    }
    if find_permission(pattern).is_some() {
        return Ok(());
    }
    bail!("unknown ACL permission {pattern:?}")
}

/// Does `pattern` cover exact `permission`?
#[must_use]
pub fn permission_pattern_matches(pattern: &str, permission: &str) -> bool {
    if pattern == "*" || pattern == permission {
        return true;
    }
    if let Some(prefix) = pattern.strip_suffix(":*") {
        return permission
            .strip_prefix(prefix)
            .is_some_and(|rest| rest.starts_with(':'));
    }
    false
}

/// Simple `*`-wildcard glob matcher (`*` matches 0 or more chars).
#[must_use]
pub fn glob_matches(pattern: &str, text: &str) -> bool {
    if pattern == "*" {
        return true;
    }
    if !pattern.contains('*') {
        return pattern == text;
    }
    let parts: Vec<&str> = pattern.split('*').collect();
    let mut rest = text;
    if let Some(first) = parts.first()
        && !first.is_empty()
    {
        let Some(after) = rest.strip_prefix(first) else {
            return false;
        };
        rest = after;
    }
    let last_idx = parts.len() - 1;
    for part in &parts[1..last_idx] {
        if part.is_empty() {
            continue;
        }
        let Some(pos) = rest.find(part) else {
            return false;
        };
        rest = &rest[pos + part.len()..];
    }
    if let Some(last) = parts.last()
        && !last.is_empty()
    {
        return rest.ends_with(last);
    }
    true
}

/// Per-peer or per-invite ACL policy persisted alongside `role` in `fleet.toml` / `invites.toml`.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct AclPolicy {
    /// Optional built-in preset (`"admin"`, `"operator"`, `"developer"`, `"member"`, `"viewer"`,
    /// `"minimal"`). When `None`, inherits the default preset for the peer's `role`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub preset: Option<String>,
    /// Explicit allow rules layered on top of the base preset.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub allow: Vec<String>,
    /// Explicit deny rules that override both the base preset and any `allow` rule.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub deny: Vec<String>,
}

impl AclPolicy {
    /// True when no preset or explicit rules are set (so `fleet.toml` omits the section cleanly).
    #[must_use]
    pub fn is_empty(&self) -> bool {
        self.preset.is_none() && self.allow.is_empty() && self.deny.is_empty()
    }

    /// Validate all fields (preset name, allow rules, deny rules) and return a normalized copy
    /// (trimmed, deduplicated, stable order).
    ///
    /// # Errors
    /// Fails if `preset` is not a known preset id or any rule fails [`AclRule::parse`].
    pub fn validated(&self) -> anyhow::Result<Self> {
        let preset = match self
            .preset
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            Some(id) => {
                ensure!(
                    find_preset(id).is_some(),
                    "unknown ACL preset {id:?} (expected one of: admin, operator, developer, member, viewer, minimal)"
                );
                Some(id.to_string())
            }
            None => None,
        };
        let allow = validate_rule_list(&self.allow)?;
        let deny = validate_rule_list(&self.deny)?;
        Ok(Self {
            preset,
            allow,
            deny,
        })
    }

    /// Add an allow rule (removing any identical entry from `deny`). Returns `true` if changed.
    ///
    /// # Errors
    /// Fails if `raw` is not a valid ACL rule.
    pub fn add_allow(&mut self, raw: &str) -> anyhow::Result<bool> {
        let rule = AclRule::parse(raw)?.to_string();
        let removed_deny = remove_item(&mut self.deny, &rule);
        if self.allow.contains(&rule) {
            return Ok(removed_deny);
        }
        self.allow.push(rule);
        self.allow.sort();
        Ok(true)
    }

    /// Add a deny rule (removing any identical entry from `allow`). Returns `true` if changed.
    ///
    /// # Errors
    /// Fails if `raw` is not a valid ACL rule.
    pub fn add_deny(&mut self, raw: &str) -> anyhow::Result<bool> {
        let rule = AclRule::parse(raw)?.to_string();
        let removed_allow = remove_item(&mut self.allow, &rule);
        if self.deny.contains(&rule) {
            return Ok(removed_allow);
        }
        self.deny.push(rule);
        self.deny.sort();
        Ok(true)
    }

    /// Remove a rule from both `allow` and `deny`. Returns `true` if present in either.
    pub fn remove_rule(&mut self, raw: &str) -> bool {
        let trimmed = raw.trim();
        let a = remove_item(&mut self.allow, trimmed);
        let d = remove_item(&mut self.deny, trimmed);
        a || d
    }
}

fn validate_rule_list(raws: &[String]) -> anyhow::Result<Vec<String>> {
    let mut out = Vec::with_capacity(raws.len());
    for raw in raws {
        let canonical = AclRule::parse(raw)?.to_string();
        if !out.contains(&canonical) {
            out.push(canonical);
        }
    }
    out.sort();
    Ok(out)
}

fn remove_item(list: &mut Vec<String>, item: &str) -> bool {
    let before = list.len();
    list.retain(|entry| entry != item);
    list.len() != before
}

/// Why an ACL check allowed or denied a request.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DecisionReason {
    LocalSuperuser,
    ExplicitDeny,
    ExplicitAllow,
    BasePreset,
    DefaultDeny,
}

/// Detailed result of evaluating one `(permission, resource)` check.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AclDecision {
    pub allowed: bool,
    pub permission: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resource: Option<String>,
    pub reason: DecisionReason,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub matched_rule: Option<String>,
}

/// Compiled evaluator for a single caller (either the local owner or a paired mesh peer).
#[derive(Debug, Clone)]
pub struct EffectiveAcl {
    is_local: bool,
    role: BaseRole,
    preset: String,
    base_rules: Vec<AclRule>,
    allow_rules: Vec<AclRule>,
    deny_rules: Vec<AclRule>,
}

impl EffectiveAcl {
    /// Local loopback caller: unrestricted owner of this machine.
    #[must_use]
    pub fn local_superuser() -> Self {
        Self {
            is_local: true,
            role: BaseRole::Admin,
            preset: "admin".to_string(),
            base_rules: parse_valid_rules(ADMIN_RULES),
            allow_rules: Vec::new(),
            deny_rules: Vec::new(),
        }
    }

    /// Build an evaluator for a paired mesh peer from its stored `role` and `AclPolicy`.
    ///
    /// Invalid rules on disk (e.g. from a hand-edited or future `fleet.toml`) are handled
    /// fail-closed: unparseable allow rules are ignored; an unknown preset falls back to the
    /// minimal deny-all set rather than opening access.
    #[must_use]
    pub fn for_peer(role: BaseRole, policy: &AclPolicy) -> Self {
        let (preset_id, base_raw): (&str, &[&str]) = match policy.preset.as_deref() {
            Some(id) => match find_preset(id) {
                Some(def) => (def.id, def.rules),
                // Fail closed on an unknown preset name.
                None => (id, &[]),
            },
            None => match role {
                BaseRole::Admin => ("admin", ADMIN_RULES),
                BaseRole::Member => ("member", MEMBER_RULES),
            },
        };
        let base_rules = parse_valid_rules(base_raw);
        let allow_rules = policy
            .allow
            .iter()
            .filter_map(|r| AclRule::parse(r).ok())
            .collect();
        let deny_rules = policy
            .deny
            .iter()
            .filter_map(|r| AclRule::parse(r).ok())
            .collect();
        Self {
            is_local: false,
            role,
            preset: preset_id.to_string(),
            base_rules,
            allow_rules,
            deny_rules,
        }
    }

    /// Fallback for an unknown/unreadable peer record: strict minimal member (fail-closed).
    #[must_use]
    pub fn unknown_peer_fallback() -> Self {
        Self::for_peer(BaseRole::Member, &AclPolicy::default())
    }

    #[must_use]
    pub const fn is_local(&self) -> bool {
        self.is_local
    }

    #[must_use]
    pub const fn role(&self) -> BaseRole {
        self.role
    }

    #[must_use]
    pub fn preset(&self) -> &str {
        &self.preset
    }

    /// Evaluate `(permission, resource)` with deny-overrides-allow semantics.
    #[must_use]
    pub fn check(&self, permission: &str, resource: Option<&str>) -> AclDecision {
        if self.is_local {
            return AclDecision {
                allowed: true,
                permission: permission.to_string(),
                resource: resource.map(ToString::to_string),
                reason: DecisionReason::LocalSuperuser,
                matched_rule: Some("*".to_string()),
            };
        }
        if let Some(rule) = self
            .deny_rules
            .iter()
            .find(|r| r.matches(permission, resource))
        {
            return AclDecision {
                allowed: false,
                permission: permission.to_string(),
                resource: resource.map(ToString::to_string),
                reason: DecisionReason::ExplicitDeny,
                matched_rule: Some(rule.to_string()),
            };
        }
        if let Some(rule) = self
            .allow_rules
            .iter()
            .find(|r| r.matches(permission, resource))
        {
            return AclDecision {
                allowed: true,
                permission: permission.to_string(),
                resource: resource.map(ToString::to_string),
                reason: DecisionReason::ExplicitAllow,
                matched_rule: Some(rule.to_string()),
            };
        }
        if let Some(rule) = self
            .base_rules
            .iter()
            .find(|r| r.matches(permission, resource))
        {
            return AclDecision {
                allowed: true,
                permission: permission.to_string(),
                resource: resource.map(ToString::to_string),
                reason: DecisionReason::BasePreset,
                matched_rule: Some(rule.to_string()),
            };
        }
        AclDecision {
            allowed: false,
            permission: permission.to_string(),
            resource: resource.map(ToString::to_string),
            reason: DecisionReason::DefaultDeny,
            matched_rule: None,
        }
    }

    /// Shorthand boolean check.
    #[must_use]
    pub fn can(&self, permission: &str, resource: Option<&str>) -> bool {
        self.check(permission, resource).allowed
    }

    /// True if the caller is permitted `permission` either globally or for at least one specific
    /// resource (and not globally denied). Used by UIs to decide whether to show a feature section.
    #[must_use]
    pub fn can_any(&self, permission: &str) -> bool {
        if self.is_local {
            return true;
        }
        if self
            .deny_rules
            .iter()
            .any(|r| r.resource.is_none() && r.matches_any_resource(permission))
        {
            return false;
        }
        if self
            .allow_rules
            .iter()
            .any(|r| r.matches_any_resource(permission))
        {
            return true;
        }
        self.base_rules
            .iter()
            .any(|r| r.matches_any_resource(permission))
    }

    /// True when the caller holds full unrestricted access (local superuser or admin with no
    /// explicit deny rules and admin preset).
    #[must_use]
    pub fn is_full_admin(&self) -> bool {
        self.is_local
            || (self.role.is_admin() && self.preset == "admin" && self.deny_rules.is_empty())
    }

    /// Map of every catalog permission id → whether it is globally allowed (`can(id, None)`).
    #[must_use]
    pub fn effective_map(&self) -> BTreeMap<String, bool> {
        PERMISSIONS
            .iter()
            .map(|p| (p.id.to_string(), self.can(p.id, None)))
            .collect()
    }

    /// Map of every catalog permission id → whether it is allowed globally or for at least one
    /// resource (`can_any(id)`).
    #[must_use]
    pub fn effective_any_map(&self) -> BTreeMap<String, bool> {
        PERMISSIONS
            .iter()
            .map(|p| (p.id.to_string(), self.can_any(p.id)))
            .collect()
    }
}

fn parse_valid_rules(raws: &[&str]) -> Vec<AclRule> {
    raws.iter().filter_map(|r| AclRule::parse(r).ok()).collect()
}
