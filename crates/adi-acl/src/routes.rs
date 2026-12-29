//! Exhaustive HTTP REST, WebSocket, Binary, and GraphQL route-to-ACL mapping.
//!
//! **Default-deny:** any `/api/*` route not explicitly classified here returns
//! [`RouteRequirement::Unmapped`], which denies every non-admin peer (and any peer without `*`)
//! so a newly added route can never accidentally leak open to restricted peers.

use crate::catalog::perm;
use crate::policy::EffectiveAcl;

/// What an HTTP or GraphQL operation requires from the caller's [`EffectiveAcl`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RouteRequirement {
    /// Allowed for any authenticated caller (e.g. `/api/health`, `/api/acl/me`, `/api/acl/catalog`).
    Public,
    /// Requires one specific permission, optionally scoped to a resource extracted from the request.
    Require {
        permission: &'static str,
        resource: Option<String>,
    },
    /// Satisfied if the caller holds *any* of the listed permissions (for routes reachable via
    /// overlapping grants, e.g. `apps:launch` or `hive:control` for starting an app service, or
    /// `agents:manage_own` vs `agents:manage_any` where the handler enforces ownership).
    RequireAny {
        permissions: &'static [&'static str],
        resource: Option<String>,
    },
    /// Delegated to GraphQL resolver-level ACL checks (each query/mutation field enforces its own
    /// [`graphql_requirement`]).
    GraphQl,
    /// Route is not in the ACL table — default-deny for non-superuser peers.
    Unmapped,
}

impl RouteRequirement {
    #[must_use]
    pub fn require(permission: &'static str) -> Self {
        Self::Require {
            permission,
            resource: None,
        }
    }

    #[must_use]
    pub fn require_resource(permission: &'static str, resource: Option<String>) -> Self {
        Self::Require {
            permission,
            resource,
        }
    }

    #[must_use]
    pub fn require_any(permissions: &'static [&'static str], resource: Option<String>) -> Self {
        Self::RequireAny {
            permissions,
            resource,
        }
    }

    /// Check whether `acl` satisfies this requirement.
    /// Returns `Ok(())` when allowed, or `Err(reason)` with an operator-readable denial message.
    ///
    /// # Errors
    /// Returns a human-readable refusal string naming the missing permission(s).
    pub fn check(&self, acl: &EffectiveAcl) -> Result<(), String> {
        if acl.is_local() {
            return Ok(());
        }
        match self {
            Self::Public | Self::GraphQl => Ok(()),
            Self::Require {
                permission,
                resource,
            } => {
                if acl.can(permission, resource.as_deref()) {
                    Ok(())
                } else {
                    Err(format_denial(&[permission], resource.as_deref()))
                }
            }
            Self::RequireAny {
                permissions,
                resource,
            } => {
                // An explicit deny on any candidate permission blocks the route even when an
                // overlapping sibling permission is inherited from a preset or role.
                for p in *permissions {
                    let decision = acl.check(p, resource.as_deref());
                    if decision.reason == crate::policy::DecisionReason::ExplicitDeny {
                        return Err(format_denial(&[p], resource.as_deref()));
                    }
                }
                if permissions.iter().any(|p| acl.can(p, resource.as_deref())) {
                    Ok(())
                } else {
                    Err(format_denial(permissions, resource.as_deref()))
                }
            }
            Self::Unmapped => {
                if acl.is_full_admin() {
                    Ok(())
                } else {
                    Err("access denied: endpoint requires full admin permission".to_string())
                }
            }
        }
    }
}

fn format_denial(permissions: &[&str], resource: Option<&str>) -> String {
    let needed = permissions.join(" or ");
    match resource {
        Some(res) => format!("access denied: missing permission `{needed}` for `{res}`"),
        None => format!("access denied: missing permission `{needed}`"),
    }
}

/// Extract a JSON string field from a request body, best-effort (never panics on malformed JSON).
fn json_str(body: &[u8], keys: &[&str]) -> Option<String> {
    if body.is_empty() {
        return None;
    }
    let value: serde_json::Value = serde_json::from_slice(body).ok()?;
    for key in keys {
        if let Some(s) = value
            .get(*key)
            .and_then(serde_json::Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            return Some(s.to_string());
        }
    }
    None
}

/// Extract a `<project>/<service>` resource identifier from a Hive service request body.
fn hive_service_resource(body: &[u8]) -> Option<String> {
    let value: serde_json::Value = serde_json::from_slice(body).ok()?;
    let service = value
        .get("service")
        .or_else(|| value.get("name"))
        .and_then(serde_json::Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let project = value
        .get("project")
        .and_then(serde_json::Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty());
    match (project, service) {
        (Some(p), Some(s)) => Some(format!("{p}/{s}")),
        (None, Some(s)) => Some(s.to_string()),
        (Some(p), None) => Some(p.to_string()),
        (None, None) => None,
    }
}

/// Check if a `POST /api/fleet/grants/add` body is the caller granting itself an `http:<label>`.
fn self_http_grant_service(body: &[u8], caller_petname: Option<&str>) -> Option<String> {
    let caller = caller_petname?;
    let value: serde_json::Value = serde_json::from_slice(body).ok()?;
    let petname = value.get("petname")?.as_str()?.trim();
    let grant = value.get("grant")?.as_str()?.trim();
    if petname == caller
        && let Some(service) = grant.strip_prefix("http:")
        && !service.is_empty()
    {
        return Some(service.to_string());
    }
    None
}

/// Map any HTTP/WebSocket request to `/api/*` onto its required ACL permission(s).
///
/// `path` should be the route path without query string (e.g. `req.route_path()`).
#[must_use]
#[allow(clippy::too_many_lines)]
pub fn http_route_requirement(
    method: &str,
    path: &str,
    body: &[u8],
    caller_petname: Option<&str>,
) -> RouteRequirement {
    // Remote node proxy (`/api/node/<node>/...`) — always requires `fleet:proxy@<node>`.
    if let Some(after) = path.strip_prefix("/api/node/") {
        let node = after
            .split('/')
            .next()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string);
        return RouteRequirement::require_resource(perm::FLEET_PROXY, node);
    }

    // Forwarded Hive services (`/api/channels*` and `/api/mcp-bridge*`).
    if path == "/api/channels" || path.starts_with("/api/channels/") {
        return if method == "GET" {
            RouteRequirement::require(perm::CHANNELS_READ)
        } else {
            RouteRequirement::require(perm::CHANNELS_MANAGE)
        };
    }
    if path == "/api/mcp-bridge" || path.starts_with("/api/mcp-bridge/") {
        return if method == "GET" {
            RouteRequirement::require(perm::MCP_BRIDGE_READ)
        } else {
            RouteRequirement::require(perm::MCP_BRIDGE_MANAGE)
        };
    }

    // Prefix / dynamic-segment routes.
    if method == "GET" && path.starts_with("/api/agents/attachment/") {
        return RouteRequirement::require_any(&[perm::AGENTS_READ, perm::CHATS_READ], None);
    }
    if method == "GET" && path.starts_with("/api/agents/avatar/") {
        return RouteRequirement::require(perm::AGENTS_READ);
    }
    if method == "GET" && path.starts_with("/api/user/avatar/") {
        return RouteRequirement::require_any(&[perm::SETTINGS_READ, perm::USER_SELF], None);
    }
    if method == "GET" && path.starts_with("/api/system/diagnose/download/") {
        return RouteRequirement::require(perm::SYSTEM_DIAGNOSE);
    }
    if let Some(rest) = path.strip_prefix("/api/dashboards/")
        && let Some(id) = rest.strip_suffix("/icon")
        && !id.is_empty()
        && !id.contains('/')
    {
        return match method {
            "GET" => RouteRequirement::require_resource(perm::APPS_READ, Some(id.to_string())),
            "POST" | "DELETE" => {
                RouteRequirement::require_resource(perm::APPS_MANAGE, Some(id.to_string()))
            }
            _ => RouteRequirement::Unmapped,
        };
    }
    if path.starts_with("/api/hooks/") && matches!(method, "GET" | "POST") {
        let name = path.strip_prefix("/api/hooks/").map(ToString::to_string);
        return RouteRequirement::require_resource(perm::TRIGGERS_FIRE, name);
    }
    if path.starts_with("/api/licence") {
        return RouteRequirement::require(perm::SYSTEM_MANAGE);
    }

    // Exact routes.
    match (method, path) {
        // Public authenticated utility, ACL introspection, and live WebSocket (individual WS topic
        // subscriptions are gated inside `live.rs`).
        ("GET", "/api/health" | "/api/acl/catalog" | "/api/acl/me" | "/api/ws") => {
            RouteRequirement::Public
        }

        // GraphQL (individual query/mutation fields are gated in resolvers)
        ("GET" | "POST", "/api/graphql") => RouteRequirement::GraphQl,

        // Updates
        ("GET", "/api/update" | "/api/update/changelog") => {
            RouteRequirement::require(perm::UPDATE_READ)
        }
        ("POST", "/api/update/check") => RouteRequirement::require(perm::UPDATE_CHECK),
        ("POST", "/api/update/run") => RouteRequirement::require(perm::UPDATE_RUN),

        // System & diagnostics
        ("GET", "/api/system") => RouteRequirement::require(perm::SYSTEM_READ),
        ("POST", "/api/system/action" | "/api/system/power" | "/api/system/restart") => {
            RouteRequirement::require(perm::SYSTEM_MANAGE)
        }
        ("POST", "/api/system/diagnose") => RouteRequirement::require(perm::SYSTEM_DIAGNOSE),
        ("GET", "/api/diagnostics") | ("POST", "/api/diagnostics/query") => {
            RouteRequirement::require(perm::DIAGNOSTICS_READ)
        }
        ("POST", "/api/diagnostics/report") => RouteRequirement::require(perm::DIAGNOSTICS_WRITE),

        // Settings & usage events & meta
        ("GET", "/api/settings/shared-assets" | "/api/usage-events" | "/api/meta") => {
            RouteRequirement::require(perm::SETTINGS_READ)
        }
        (
            "POST",
            "/api/settings/shared-assets"
            | "/api/usage-events/toggle"
            | "/api/usage-events/agent-reports"
            | "/api/usage-events/forget",
        ) => RouteRequirement::require(perm::SETTINGS_MANAGE),

        // User self-service config, profiles, chat read state, sibling links & notifications
        ("GET" | "PUT" | "POST", "/api/user/me/config" | "/api/user/profile")
        | ("POST", "/api/user/avatar")
        | ("GET", "/api/chats/unread" | "/api/notifications" | "/api/siblings")
        | (
            "POST",
            "/api/chats/read"
            | "/api/chats/read-all"
            | "/api/siblings/request"
            | "/api/siblings/confirm"
            | "/api/siblings/cancel"
            | "/api/siblings/unlink",
        )
        | (
            "PUT" | "POST",
            "/api/notifications/settings"
            | "/api/notifications/ack"
            | "/api/notifications/read-all",
        ) => RouteRequirement::require(perm::USER_SELF),
        ("GET", "/api/user/profiles") => {
            RouteRequirement::require_any(&[perm::SETTINGS_READ, perm::USER_SELF], None)
        }

        // Ports
        ("GET", "/api/ports" | "/api/ports/used") => RouteRequirement::require(perm::PORTS_READ),
        ("POST", "/api/ports/reserve" | "/api/ports/release") => {
            RouteRequirement::require(perm::PORTS_MANAGE)
        }

        // Projects, project files, workspaces, terminals, hooks
        ("GET", "/api/projects") => RouteRequirement::require(perm::PROJECTS_READ),
        (
            "POST",
            "/api/projects/create"
            | "/api/projects/archive"
            | "/api/projects/unarchive"
            | "/api/projects/remove"
            | "/api/projects/rename",
        ) => RouteRequirement::require_resource(
            perm::PROJECTS_MANAGE,
            json_str(body, &["project", "name", "id"]),
        ),
        ("POST", "/api/projects/files" | "/api/projects/file/read") => {
            RouteRequirement::require_resource(
                perm::PROJECTS_FILES_READ,
                json_str(body, &["project", "id"]),
            )
        }
        ("POST", "/api/projects/file/write") => RouteRequirement::require_resource(
            perm::PROJECTS_FILES_WRITE,
            json_str(body, &["project", "id"]),
        ),
        ("POST", "/api/projects/workspaces") => RouteRequirement::require_resource(
            perm::PROJECTS_WORKSPACES_READ,
            json_str(body, &["project", "id"]),
        ),
        ("POST", "/api/projects/workspaces/create" | "/api/projects/workspaces/remove") => {
            RouteRequirement::require_resource(
                perm::PROJECTS_WORKSPACES_MANAGE,
                json_str(body, &["project", "id"]),
            )
        }
        (
            "POST",
            "/api/projects/workspaces/terminal/open"
            | "/api/projects/workspaces/terminal/peek"
            | "/api/projects/workspaces/terminal/send"
            | "/api/projects/workspaces/terminal/kill",
        ) => RouteRequirement::require_resource(
            perm::PROJECTS_TERMINAL,
            json_str(body, &["project", "id"]),
        ),
        ("POST", "/api/projects/hook/log") => RouteRequirement::require_resource(
            perm::PROJECTS_HOOKS_READ,
            json_str(body, &["project", "id"]),
        ),
        ("POST", "/api/projects/hook/run") => RouteRequirement::require_resource(
            perm::PROJECTS_HOOKS_RUN,
            json_str(body, &["project", "id"]),
        ),
        ("POST", "/api/projects/hook/create") => RouteRequirement::require_resource(
            perm::PROJECTS_HOOKS_MANAGE,
            json_str(body, &["project", "id"]),
        ),

        // Direct FS & project SQLite
        (
            "POST",
            "/api/fs/list"
            | "/api/fs/read"
            | "/api/fs/read-binary"
            | "/api/fs/git-base"
            | "/api/fs/git-log",
        ) => {
            RouteRequirement::require_resource(perm::FS_READ, json_str(body, &["project", "path"]))
        }
        ("POST", "/api/fs/write" | "/api/fs/create" | "/api/fs/write-binary") => {
            RouteRequirement::require_resource(perm::FS_WRITE, json_str(body, &["project", "path"]))
        }
        ("POST", "/api/fs/sqlite/tables" | "/api/fs/sqlite/schema" | "/api/fs/sqlite/query") => {
            RouteRequirement::require(perm::FS_SQLITE_READ)
        }
        ("POST", "/api/fs/sqlite/exec") => RouteRequirement::require(perm::FS_SQLITE_WRITE),

        // Knowledge bases
        ("GET", "/api/knowledge")
        | (
            "POST",
            "/api/knowledge/search"
            | "/api/knowledge/similar"
            | "/api/knowledge/similar/pairs"
            | "/api/knowledge/similar/map"
            | "/api/knowledge/notes"
            | "/api/knowledge/note/get",
        ) => RouteRequirement::require_resource(
            perm::KNOWLEDGE_READ,
            json_str(body, &["base", "scope"]),
        ),
        (
            "POST",
            "/api/knowledge/note/add" | "/api/knowledge/note/edit" | "/api/knowledge/note/remove",
        ) => RouteRequirement::require_resource(
            perm::KNOWLEDGE_WRITE,
            json_str(body, &["base", "scope"]),
        ),
        (
            "POST",
            "/api/knowledge/base/create" | "/api/knowledge/base/remove" | "/api/knowledge/reembed",
        ) => RouteRequirement::require_resource(
            perm::KNOWLEDGE_MANAGE,
            json_str(body, &["base", "name", "scope"]),
        ),

        // Fleet & ACL management
        (
            "GET",
            "/api/fleet"
            | "/api/fleet/nodes"
            | "/api/fleet/invites"
            | "/api/fleet/dashboards"
            | "/api/fleet/reach",
        ) => RouteRequirement::require(perm::FLEET_READ),
        ("POST", "/api/fleet/grants/add") => {
            if let Some(service) = self_http_grant_service(body, caller_petname) {
                RouteRequirement::require_any(
                    &[
                        perm::FLEET_GRANT_SELF_HTTP,
                        perm::APPS_LAUNCH,
                        perm::FLEET_MANAGE,
                    ],
                    Some(service),
                )
            } else {
                RouteRequirement::require_resource(perm::FLEET_MANAGE, json_str(body, &["petname"]))
            }
        }
        (
            "POST",
            "/api/fleet/invite"
            | "/api/fleet/invites/cancel"
            | "/api/fleet/join"
            | "/api/fleet/rename"
            | "/api/fleet/unpair"
            | "/api/fleet/sources/drop"
            | "/api/fleet/viewers/drop"
            | "/api/fleet/grants/remove"
            | "/api/fleet/instructions"
            | "/api/fleet/nickname/accept"
            | "/api/fleet/nickname/dismiss"
            | "/api/fleet/role"
            | "/api/fleet/acl"
            | "/api/fleet/dashboards/unlock"
            | "/api/fleet/dashboards/forget"
            | "/api/fleet/dashboards/allow",
        ) => RouteRequirement::require_resource(
            perm::FLEET_MANAGE,
            json_str(body, &["petname", "node"]),
        ),

        // Mesh
        ("GET", "/api/mesh") => RouteRequirement::require(perm::MESH_READ),
        (
            "POST",
            "/api/mesh/start"
            | "/api/mesh/stop"
            | "/api/mesh/allow"
            | "/api/mesh/deny"
            | "/api/mesh/peers/allow"
            | "/api/mesh/peers/deny"
            | "/api/mesh/forwards/add"
            | "/api/mesh/forwards/remove",
        ) => RouteRequirement::require(perm::MESH_MANAGE),

        // Tasks
        (
            "GET",
            "/api/tasks" | "/api/tasks/comments" | "/api/tasks/conversations" | "/api/tasks/detail",
        ) => RouteRequirement::require(perm::TASKS_READ),
        (
            "POST",
            "/api/tasks/create"
            | "/api/tasks/update"
            | "/api/tasks/archive"
            | "/api/tasks/reopen"
            | "/api/tasks/complete"
            | "/api/tasks/give-up"
            | "/api/tasks/comments/add"
            | "/api/tasks/comments/delete"
            | "/api/tasks/blockers/add"
            | "/api/tasks/blockers/remove",
        ) => RouteRequirement::require_resource(perm::TASKS_WRITE, json_str(body, &["project"])),
        ("POST", "/api/tasks/delete") => {
            RouteRequirement::require_resource(perm::TASKS_DELETE, json_str(body, &["project"]))
        }

        // Tools
        ("GET", "/api/tools") | ("POST", "/api/tools/script/read" | "/api/tools/ui/read") => {
            RouteRequirement::require_resource(perm::TOOLS_READ, json_str(body, &["name", "tool"]))
        }
        ("POST", "/api/tools/run") => {
            RouteRequirement::require_resource(perm::TOOLS_RUN, json_str(body, &["name", "tool"]))
        }
        (
            "POST",
            "/api/tools/create"
            | "/api/tools/link"
            | "/api/tools/archive"
            | "/api/tools/unarchive"
            | "/api/tools/remove"
            | "/api/tools/script/write"
            | "/api/tools/ui/write",
        ) => RouteRequirement::require_resource(
            perm::TOOLS_MANAGE,
            json_str(body, &["name", "tool"]),
        ),

        // MCP
        ("GET", "/api/mcp")
        | (
            "POST",
            "/api/mcp/app/tools"
            | "/api/mcp/app/agent-catalog"
            | "/api/mcp/app/resource"
            | "/api/mcp/app/resources",
        ) => RouteRequirement::require_resource(perm::MCP_READ, json_str(body, &["server", "id"])),
        ("POST", "/api/mcp/app/call" | "/api/mcp/app/resource/raw") => {
            RouteRequirement::require_resource(perm::MCP_CALL, json_str(body, &["server", "id"]))
        }
        (
            "POST",
            "/api/mcp/save"
            | "/api/mcp/remove"
            | "/api/mcp/oauth/start"
            | "/api/mcp/oauth/disconnect",
        ) => RouteRequirement::require_resource(
            perm::MCP_MANAGE,
            json_str(body, &["server", "id", "name"]),
        ),

        // Shared DB
        ("GET", "/api/db") | ("POST", "/api/db/tables" | "/api/db/schema" | "/api/db/query") => {
            RouteRequirement::require(perm::DB_READ)
        }
        ("POST", "/api/db/exec") => RouteRequirement::require(perm::DB_WRITE),

        // LLM & Embeddings
        ("GET", "/api/llm/backends")
        | (
            "POST",
            "/api/llm/summary" | "/api/llm/calls" | "/api/llm/call" | "/api/llm/backends/models",
        ) => RouteRequirement::require_resource(perm::LLM_READ, json_str(body, &["id", "backend"])),
        ("POST", "/api/llm/backends/test") => {
            RouteRequirement::require_resource(perm::LLM_TEST, json_str(body, &["id", "backend"]))
        }
        (
            "POST",
            "/api/llm/backends/save"
            | "/api/llm/backends/delete"
            | "/api/llm/holds/release"
            | "/api/llm/settings",
        ) => {
            RouteRequirement::require_resource(perm::LLM_MANAGE, json_str(body, &["id", "backend"]))
        }
        ("GET", "/api/embeddings/backends") => RouteRequirement::require(perm::EMBEDDINGS_READ),
        (
            "POST",
            "/api/embeddings/backends/save"
            | "/api/embeddings/backends/delete"
            | "/api/embeddings/backends/test"
            | "/api/embeddings/settings"
            | "/api/embeddings/reembed",
        ) => RouteRequirement::require(perm::EMBEDDINGS_MANAGE),

        // Software
        ("GET", "/api/software" | "/api/software/auth/status") => {
            RouteRequirement::require(perm::SOFTWARE_READ)
        }
        (
            "POST",
            "/api/software/rescan"
            | "/api/software/save"
            | "/api/software/delete"
            | "/api/software/default"
            | "/api/software/probe",
        ) => RouteRequirement::require(perm::SOFTWARE_MANAGE),
        ("POST", "/api/software/install") => RouteRequirement::require(perm::SOFTWARE_INSTALL),
        (
            "POST",
            "/api/software/auth/start" | "/api/software/auth/submit" | "/api/software/auth/cancel",
        ) => RouteRequirement::require(perm::SOFTWARE_AUTH),

        // Secrets & Leases
        ("GET", "/api/secrets" | "/api/secrets/policy") => {
            RouteRequirement::require(perm::SECRETS_READ)
        }
        ("POST", "/api/secrets/reveal") => RouteRequirement::require(perm::SECRETS_REVEAL),
        (
            "POST",
            "/api/secrets/set"
            | "/api/secrets/set-oauth"
            | "/api/secrets/remove"
            | "/api/secrets/refresh"
            | "/api/secrets/policy",
        ) => RouteRequirement::require(perm::SECRETS_MANAGE),
        ("GET", "/api/secrets/mine" | "/api/leases/session")
        | (
            "POST",
            "/api/secrets/mine/set"
            | "/api/secrets/mine/remove"
            | "/api/secrets/mine/settings"
            | "/api/leases/unlock"
            | "/api/leases/renew"
            | "/api/leases/revoke",
        ) => RouteRequirement::require(perm::SECRETS_MINE),
        ("GET", "/api/leases") => {
            RouteRequirement::require_any(&[perm::SECRETS_MINE, perm::SECRETS_MANAGE], None)
        }

        // OAuth via the callback relay (ADI-MONO-248) — `start`/`callback-url` register and
        // exchange this node's own client secrets, and `status` can report a secret name. Same
        // manage-only treatment as the secrets routes above, not split by read/write.
        ("POST", "/api/oauth/start" | "/api/oauth/callback-url") => {
            RouteRequirement::require(perm::SECRETS_MANAGE)
        }
        ("GET", "/api/oauth/status") => RouteRequirement::require(perm::SECRETS_MANAGE),

        // Voice
        ("GET", "/api/voice") => RouteRequirement::require(perm::VOICE_READ),
        ("POST", "/api/voice/transcribe" | "/api/voice/realtime/session") => {
            RouteRequirement::require(perm::VOICE_USE)
        }

        // Custom chats & Calls
        ("GET", "/api/calls" | "/api/calls/ws") => RouteRequirement::require(perm::CALLS_USE),
        ("GET", "/api/custom-chats" | "/api/custom-chats/get") => {
            RouteRequirement::require(perm::CHATS_READ)
        }
        (
            "POST",
            "/api/custom-chats/message"
            | "/api/custom-chats/message/edit"
            | "/api/custom-chats/message/react",
        ) => RouteRequirement::require_resource(perm::CHATS_MESSAGE, json_str(body, &["id"])),
        (
            "POST",
            "/api/custom-chats/create" | "/api/custom-chats/update" | "/api/custom-chats/delete",
        ) => RouteRequirement::require_resource(perm::CHATS_MANAGE, json_str(body, &["id"])),

        // Agents & Sessions
        ("GET", "/api/agents" | "/api/agents/runs/all" | "/api/agents/questions") => {
            RouteRequirement::require(perm::AGENTS_READ)
        }
        (
            "POST",
            "/api/agents/runs"
            | "/api/agents/run/peek"
            | "/api/agents/run/steps"
            | "/api/agents/run/tokens"
            | "/api/agents/run/trace"
            | "/api/agents/goals"
            | "/api/agents/prompts"
            | "/api/agents/peek",
        ) => RouteRequirement::require_resource(
            perm::AGENTS_READ,
            json_str(body, &["agent", "name"]),
        ),
        ("POST", "/api/agents/attachment") => {
            RouteRequirement::require_any(&[perm::AGENTS_RUN, perm::CHATS_MESSAGE], None)
        }
        (
            "POST",
            "/api/agents/run"
            | "/api/agents/run/reply"
            | "/api/agents/run/react"
            | "/api/agents/run/answer"
            | "/api/agents/goal/set"
            | "/api/agents/goal/close"
            | "/api/agents/await/ignore"
            | "/api/agents/simulate"
            | "/api/agents/simulate/prompt"
            | "/api/agents/simulate/turn"
            | "/api/agents/simulate/reply",
        ) => {
            RouteRequirement::require_resource(perm::AGENTS_RUN, json_str(body, &["agent", "name"]))
        }
        (
            "POST",
            "/api/agents/run/stop"
            | "/api/agents/run/delete"
            | "/api/agents/run/hide"
            | "/api/agents/run/unqueue"
            | "/api/agents/run/rewind"
            | "/api/agents/run/star"
            | "/api/agents/run/rename",
        ) => RouteRequirement::require_any(
            &[
                perm::AGENTS_SESSIONS_MANAGE_OWN,
                perm::AGENTS_SESSIONS_MANAGE_ANY,
            ],
            json_str(body, &["agent", "name"]),
        ),
        ("POST", "/api/agents/run/review" | "/api/agents/stop" | "/api/agents/send-keys") => {
            RouteRequirement::require_resource(
                perm::AGENTS_SESSIONS_MANAGE_ANY,
                json_str(body, &["agent", "name"]),
            )
        }
        (
            "POST",
            "/api/agents/save"
            | "/api/agents/delete"
            | "/api/agents/avatar"
            | "/api/agents/avatar/set",
        ) => RouteRequirement::require_any(
            &[perm::AGENTS_MANAGE_OWN, perm::AGENTS_MANAGE_ANY],
            json_str(body, &["name", "agent"]),
        ),
        (
            "POST",
            "/api/agents/limit"
            | "/api/agents/spawn-policy"
            | "/api/agents/spawn-rule"
            | "/api/agents/auto-title"
            | "/api/agents/adi-report/approve"
            | "/api/agents/adi-report/decline",
        ) => RouteRequirement::require(perm::AGENTS_ADMIN),

        // Triggers & Events
        ("GET", "/api/triggers" | "/api/triggers/relay-key") | ("POST", "/api/triggers/log") => {
            RouteRequirement::require_resource(perm::TRIGGERS_READ, json_str(body, &["name", "id"]))
        }
        ("POST", "/api/triggers/fire") => {
            RouteRequirement::require_resource(perm::TRIGGERS_FIRE, json_str(body, &["name", "id"]))
        }
        ("POST", "/api/triggers/save" | "/api/triggers/delete" | "/api/triggers/restart") => {
            RouteRequirement::require_resource(
                perm::TRIGGERS_MANAGE,
                json_str(body, &["name", "id"]),
            )
        }
        ("POST", "/api/events/emit") => RouteRequirement::require(perm::EVENTS_EMIT),

        // Workflows
        ("GET", "/api/workflows")
        | ("POST", "/api/workflows/runs" | "/api/workflows/run/detail") => {
            RouteRequirement::require_resource(
                perm::WORKFLOWS_READ,
                json_str(body, &["workflow", "id"]),
            )
        }
        ("POST", "/api/workflows/run" | "/api/workflows/run/rewind") => {
            RouteRequirement::require_resource(
                perm::WORKFLOWS_RUN,
                json_str(body, &["workflow", "id"]),
            )
        }
        ("POST", "/api/workflows/enable" | "/api/workflows/disable") => {
            RouteRequirement::require_resource(
                perm::WORKFLOWS_MANAGE,
                json_str(body, &["workflow", "id"]),
            )
        }

        // Hive
        ("GET", "/api/hive") => RouteRequirement::require(perm::HIVE_READ),
        ("POST", "/api/hive/start" | "/api/hive/stop") => RouteRequirement::require_any(
            &[perm::HIVE_CONTROL, perm::APPS_LAUNCH],
            hive_service_resource(body),
        ),
        ("POST", "/api/hive/create") => RouteRequirement::require_resource(
            perm::HIVE_MANAGE,
            json_str(body, &["project", "name"]),
        ),

        // Apps / Dashboards
        ("GET", "/api/dashboards" | "/api/dashboards/templates") => {
            RouteRequirement::require(perm::APPS_READ)
        }
        (
            "POST",
            "/api/dashboards/create"
            | "/api/dashboards/archive"
            | "/api/dashboards/unarchive"
            | "/api/dashboards/project"
            | "/api/dashboards/delete"
            | "/api/dashboards/transfer"
            | "/api/dashboards/import",
        ) => RouteRequirement::require_resource(
            perm::APPS_MANAGE,
            json_str(body, &["id", "name", "dashboard"]),
        ),

        // Marketplace
        ("GET", "/api/marketplace") => RouteRequirement::require(perm::MARKETPLACE_READ),
        ("POST", "/api/marketplace/start" | "/api/marketplace/start-service") => {
            RouteRequirement::require_any(
                &[perm::MARKETPLACE_LAUNCH, perm::APPS_LAUNCH],
                json_str(body, &["id", "package", "service"]),
            )
        }
        (
            "POST",
            "/api/marketplace/install"
            | "/api/marketplace/uninstall"
            | "/api/marketplace/update"
            | "/api/marketplace/bundle/update",
        ) => RouteRequirement::require_resource(
            perm::MARKETPLACE_INSTALL,
            json_str(body, &["id", "package", "bundle"]),
        ),
        ("POST", "/api/marketplace/sources/add" | "/api/marketplace/sync") => {
            RouteRequirement::require(perm::MARKETPLACE_SOURCES)
        }

        // Dynamic project detail (`GET /api/projects/<name>`) — must sit after exact `/api/projects/*`.
        ("GET", p) if p.starts_with("/api/projects/") => {
            let name = p
                .strip_prefix("/api/projects/")
                .filter(|s| !s.is_empty())
                .map(ToString::to_string);
            RouteRequirement::require_resource(perm::PROJECTS_READ, name)
        }

        // Everything else is unmapped → default-deny for non-admin peers!
        _ => RouteRequirement::Unmapped,
    }
}

/// Map a GraphQL query or mutation field name to its required ACL permission(s).
#[must_use]
pub fn graphql_requirement(
    is_mutation: bool,
    field: &str,
    resource: Option<String>,
) -> RouteRequirement {
    if !is_mutation {
        return match field {
            "health" => RouteRequirement::Public,
            "projects" | "project" => {
                RouteRequirement::require_resource(perm::PROJECTS_READ, resource)
            }
            "tasks" | "task" | "taskComments" | "taskConversations" | "taskDetail" => {
                RouteRequirement::require_resource(perm::TASKS_READ, resource)
            }
            "knowledge"
            | "knowledgeNotes"
            | "knowledgeNote"
            | "searchKnowledge"
            | "similarKnowledgeNotes"
            | "similarKnowledgePairs"
            | "knowledgeSimilarityMap" => {
                RouteRequirement::require_resource(perm::KNOWLEDGE_READ, resource)
            }
            "agentsState" | "agents" | "activeThreads" | "agent" | "conversation"
            | "messageSteps" => RouteRequirement::require_resource(perm::AGENTS_READ, resource),
            _ => RouteRequirement::Unmapped,
        };
    }

    match field {
        "createProject" | "archiveProject" | "unarchiveProject" | "removeProject" => {
            RouteRequirement::require_resource(perm::PROJECTS_MANAGE, resource)
        }
        "createTask" | "updateTask" | "archiveTask" | "reopenTask" | "completeTask"
        | "giveUpTask" | "addTaskComment" | "deleteTaskComment" | "addTaskBlocker"
        | "removeTaskBlocker" => RouteRequirement::require_resource(perm::TASKS_WRITE, resource),
        "deleteTask" => RouteRequirement::require_resource(perm::TASKS_DELETE, resource),
        "createKnowledgeBase" | "removeKnowledgeBase" | "reembedKnowledge" => {
            RouteRequirement::require_resource(perm::KNOWLEDGE_MANAGE, resource)
        }
        "addKnowledgeNote" | "editKnowledgeNote" | "removeKnowledgeNote" => {
            RouteRequirement::require_resource(perm::KNOWLEDGE_WRITE, resource)
        }
        "startConversation" | "sendMessage" | "answerQuestion" | "ignoreAwait" => {
            RouteRequirement::require_resource(perm::AGENTS_RUN, resource)
        }
        "stopConversation"
        | "deleteConversation"
        | "hideConversation"
        | "starConversation"
        | "renameConversation"
        | "cancelQueuedMessage"
        | "rewindConversation" => RouteRequirement::require_any(
            &[
                perm::AGENTS_SESSIONS_MANAGE_OWN,
                perm::AGENTS_SESSIONS_MANAGE_ANY,
            ],
            resource,
        ),
        "saveAgent" | "deleteAgent" | "setAgentAvatar" => RouteRequirement::require_any(
            &[perm::AGENTS_MANAGE_OWN, perm::AGENTS_MANAGE_ANY],
            resource,
        ),
        _ => RouteRequirement::Unmapped,
    }
}
