//! Canonical catalog of ADI ACL domains, permissions, and built-in presets.
//!
//! Every permission enforced anywhere in `adi-app`, `adi-webapp-api`, `adi-cli`, or the UI is
//! declared here once. Adding a new permission means adding one entry to [`PERMISSIONS`] and
//! referencing its constant from [`crate::routes`].

use serde::{Deserialize, Serialize};

/// Relative blast radius of a permission, shown in the UI and CLI.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RiskLevel {
    /// Read-only inspection or personal preferences.
    Low,
    /// Interactive usage or reversible mutations (running agents, editing notes/tasks, launching apps).
    Medium,
    /// Host-level changes, execution, or sensitive configuration (updates, installs, terminals, tools).
    High,
    /// Full administrative or secret-exposing authority (revealing secrets, managing users/mesh, system power).
    Critical,
}

/// One UI/CLI grouping of related permissions.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub struct DomainDef {
    pub id: &'static str,
    pub label: &'static str,
    pub description: &'static str,
}

/// Static metadata for a single permission.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub struct PermissionDef {
    pub id: &'static str,
    pub domain: &'static str,
    pub label: &'static str,
    pub description: &'static str,
    pub risk: RiskLevel,
    /// Optional hint describing what `<resource>` means in `<id>@<resource>` rules (e.g. `"agent name"`).
    pub resource_hint: Option<&'static str>,
}

/// Built-in role preset metadata.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub struct PresetDef {
    pub id: &'static str,
    pub label: &'static str,
    pub description: &'static str,
    pub rules: &'static [&'static str],
}

/// Serializable catalog payload served by `GET /api/acl/catalog`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AclCatalog {
    pub domains: Vec<AclDomainInfo>,
    pub permissions: Vec<AclPermissionInfo>,
    pub presets: Vec<AclPresetInfo>,
}

/// Owned domain entry for wire serialization.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AclDomainInfo {
    pub id: String,
    pub label: String,
    pub description: String,
}

/// Owned permission entry for wire serialization.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AclPermissionInfo {
    pub id: String,
    pub domain: String,
    pub label: String,
    pub description: String,
    pub risk: RiskLevel,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resource_hint: Option<String>,
}

/// Owned preset entry for wire serialization.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AclPresetInfo {
    pub id: String,
    pub label: String,
    pub description: String,
    pub rules: Vec<String>,
}

// ---------------------------------------------------------------------------------------
// Permission ID constants
// ---------------------------------------------------------------------------------------

pub mod perm {
    // Updates
    pub const UPDATE_READ: &str = "update:read";
    pub const UPDATE_CHECK: &str = "update:check";
    pub const UPDATE_RUN: &str = "update:run";

    // Apps & dashboards
    pub const APPS_READ: &str = "apps:read";
    pub const APPS_LAUNCH: &str = "apps:launch";
    pub const APPS_MANAGE: &str = "apps:manage";

    // Hive services
    pub const HIVE_READ: &str = "hive:read";
    pub const HIVE_CONTROL: &str = "hive:control";
    pub const HIVE_MANAGE: &str = "hive:manage";

    // Marketplace
    pub const MARKETPLACE_READ: &str = "marketplace:read";
    pub const MARKETPLACE_LAUNCH: &str = "marketplace:launch";
    pub const MARKETPLACE_INSTALL: &str = "marketplace:install";
    pub const MARKETPLACE_SOURCES: &str = "marketplace:sources";

    // Agents & sessions
    pub const AGENTS_READ: &str = "agents:read";
    pub const AGENTS_RUN: &str = "agents:run";
    pub const AGENTS_SESSIONS_MANAGE_OWN: &str = "agents:sessions:manage_own";
    pub const AGENTS_SESSIONS_MANAGE_ANY: &str = "agents:sessions:manage_any";
    pub const AGENTS_MANAGE_OWN: &str = "agents:manage_own";
    pub const AGENTS_MANAGE_ANY: &str = "agents:manage_any";
    pub const AGENTS_ADMIN: &str = "agents:admin";

    // Custom chats & voice/video calls
    pub const CHATS_READ: &str = "chats:read";
    pub const CHATS_MESSAGE: &str = "chats:message";
    pub const CHATS_MANAGE: &str = "chats:manage";
    pub const CALLS_USE: &str = "calls:use";

    // Projects, files, workspaces, terminals, hooks
    pub const PROJECTS_READ: &str = "projects:read";
    pub const PROJECTS_MANAGE: &str = "projects:manage";
    pub const PROJECTS_FILES_READ: &str = "projects:files:read";
    pub const PROJECTS_FILES_WRITE: &str = "projects:files:write";
    pub const PROJECTS_WORKSPACES_READ: &str = "projects:workspaces:read";
    pub const PROJECTS_WORKSPACES_MANAGE: &str = "projects:workspaces:manage";
    pub const PROJECTS_TERMINAL: &str = "projects:terminal";
    pub const PROJECTS_HOOKS_READ: &str = "projects:hooks:read";
    pub const PROJECTS_HOOKS_RUN: &str = "projects:hooks:run";
    pub const PROJECTS_HOOKS_MANAGE: &str = "projects:hooks:manage";

    // Direct filesystem & project SQLite browser
    pub const FS_READ: &str = "fs:read";
    pub const FS_WRITE: &str = "fs:write";
    pub const FS_SQLITE_READ: &str = "fs:sqlite:read";
    pub const FS_SQLITE_WRITE: &str = "fs:sqlite:write";

    // Knowledge bases
    pub const KNOWLEDGE_READ: &str = "knowledge:read";
    pub const KNOWLEDGE_WRITE: &str = "knowledge:write";
    pub const KNOWLEDGE_MANAGE: &str = "knowledge:manage";

    // Tasks
    pub const TASKS_READ: &str = "tasks:read";
    pub const TASKS_WRITE: &str = "tasks:write";
    pub const TASKS_DELETE: &str = "tasks:delete";

    // Custom tools
    pub const TOOLS_READ: &str = "tools:read";
    pub const TOOLS_RUN: &str = "tools:run";
    pub const TOOLS_MANAGE: &str = "tools:manage";

    // Shared SQLite database
    pub const DB_READ: &str = "db:read";
    pub const DB_WRITE: &str = "db:write";

    // MCP servers, apps, and external bridge
    pub const MCP_READ: &str = "mcp:read";
    pub const MCP_CALL: &str = "mcp:call";
    pub const MCP_MANAGE: &str = "mcp:manage";
    pub const MCP_BRIDGE_READ: &str = "mcp_bridge:read";
    pub const MCP_BRIDGE_MANAGE: &str = "mcp_bridge:manage";

    // Channels (Slack/Telegram/etc.)
    pub const CHANNELS_READ: &str = "channels:read";
    pub const CHANNELS_MANAGE: &str = "channels:manage";

    // Triggers & events
    pub const TRIGGERS_READ: &str = "triggers:read";
    pub const TRIGGERS_FIRE: &str = "triggers:fire";
    pub const TRIGGERS_MANAGE: &str = "triggers:manage";
    pub const EVENTS_EMIT: &str = "events:emit";

    // Workflows
    pub const WORKFLOWS_READ: &str = "workflows:read";
    pub const WORKFLOWS_RUN: &str = "workflows:run";
    pub const WORKFLOWS_MANAGE: &str = "workflows:manage";

    // LLM & embedding backends
    pub const LLM_READ: &str = "llm:read";
    pub const LLM_TEST: &str = "llm:test";
    pub const LLM_MANAGE: &str = "llm:manage";
    pub const EMBEDDINGS_READ: &str = "embeddings:read";
    pub const EMBEDDINGS_MANAGE: &str = "embeddings:manage";

    // Software & CLI runtimes
    pub const SOFTWARE_READ: &str = "software:read";
    pub const SOFTWARE_MANAGE: &str = "software:manage";
    pub const SOFTWARE_INSTALL: &str = "software:install";
    pub const SOFTWARE_AUTH: &str = "software:auth";

    // Secrets & BYO credential leases
    pub const SECRETS_READ: &str = "secrets:read";
    pub const SECRETS_REVEAL: &str = "secrets:reveal";
    pub const SECRETS_MANAGE: &str = "secrets:manage";
    pub const SECRETS_MINE: &str = "secrets:mine";

    // Voice & transcription
    pub const VOICE_READ: &str = "voice:read";
    pub const VOICE_USE: &str = "voice:use";

    // Ports
    pub const PORTS_READ: &str = "ports:read";
    pub const PORTS_MANAGE: &str = "ports:manage";

    // Fleet, pairing & node proxy
    pub const FLEET_READ: &str = "fleet:read";
    pub const FLEET_GRANT_SELF_HTTP: &str = "fleet:grant_self_http";
    pub const FLEET_MANAGE: &str = "fleet:manage";
    pub const FLEET_PROXY: &str = "fleet:proxy";

    // Mesh transport
    pub const MESH_READ: &str = "mesh:read";
    pub const MESH_MANAGE: &str = "mesh:manage";

    // System, power & diagnostics
    pub const SYSTEM_READ: &str = "system:read";
    pub const SYSTEM_DIAGNOSE: &str = "system:diagnose";
    pub const SYSTEM_MANAGE: &str = "system:manage";
    pub const DIAGNOSTICS_READ: &str = "diagnostics:read";
    pub const DIAGNOSTICS_WRITE: &str = "diagnostics:write";

    // General settings & user profile
    pub const SETTINGS_READ: &str = "settings:read";
    pub const SETTINGS_MANAGE: &str = "settings:manage";
    pub const USER_SELF: &str = "user:self";
}

// ---------------------------------------------------------------------------------------
// Domains
// ---------------------------------------------------------------------------------------

pub const DOMAINS: &[DomainDef] = &[
    DomainDef {
        id: "update",
        label: "Updates",
        description: "Checking, viewing changelogs, and installing ADI platform updates.",
    },
    DomainDef {
        id: "apps",
        label: "Apps & Dashboards",
        description: "Viewing, launching, creating, transferring, and deleting local apps.",
    },
    DomainDef {
        id: "hive",
        label: "Hive Services",
        description: "Inspecting, starting, stopping, and creating Hive-supervised services.",
    },
    DomainDef {
        id: "marketplace",
        label: "Marketplace",
        description: "Browsing, launching, installing, updating, and managing App Center packages.",
    },
    DomainDef {
        id: "agents",
        label: "Agents & Sessions",
        description: "Viewing, running, managing sessions, editing agents, and agent admin limits.",
    },
    DomainDef {
        id: "chats",
        label: "Chats & Calls",
        description: "Multi-participant custom chats and real-time voice/video calls.",
    },
    DomainDef {
        id: "projects",
        label: "Projects & Workspaces",
        description: "Registered projects, project files, worktrees, terminals, and hooks.",
    },
    DomainDef {
        id: "fs",
        label: "Filesystem & Project SQLite",
        description: "Direct file browsing, editing, git views, and project SQLite queries.",
    },
    DomainDef {
        id: "knowledge",
        label: "Knowledge Bases",
        description: "Reading, searching, writing notes, and managing knowledge bases.",
    },
    DomainDef {
        id: "tasks",
        label: "Tasks",
        description: "Reading, creating, updating, completing, and deleting tasks.",
    },
    DomainDef {
        id: "tools",
        label: "Tools",
        description: "Listing, running, and authoring custom ADI tools and scripts.",
    },
    DomainDef {
        id: "db",
        label: "Shared Database",
        description: "Querying and executing SQL against the shared ADI SQLite store.",
    },
    DomainDef {
        id: "mcp",
        label: "MCP & External Bridge",
        description: "MCP server configurations, interactive MCP Apps, and external MCP bridge grants.",
    },
    DomainDef {
        id: "channels",
        label: "Channels",
        description: "Slack, Telegram, and external chat channel integrations.",
    },
    DomainDef {
        id: "triggers",
        label: "Triggers & Events",
        description: "Event-driven triggers, webhook hooks, and emitting platform events.",
    },
    DomainDef {
        id: "workflows",
        label: "Workflows",
        description: "Viewing, running, rewinding, and toggling durable workflows.",
    },
    DomainDef {
        id: "llm",
        label: "LLM & Embeddings",
        description: "Model backends, usage analytics, holds, and embedding providers.",
    },
    DomainDef {
        id: "software",
        label: "Software & Runtimes",
        description: "Detected CLI runtimes, installation, and provider authentication.",
    },
    DomainDef {
        id: "secrets",
        label: "Secrets & Leases",
        description: "Global encrypted secrets, BYO user secrets, and credential leases.",
    },
    DomainDef {
        id: "voice",
        label: "Voice",
        description: "Voice configuration, transcription, and realtime voice sessions.",
    },
    DomainDef {
        id: "ports",
        label: "Ports",
        description: "Viewing and leasing managed local ports.",
    },
    DomainDef {
        id: "fleet",
        label: "Users & Fleet",
        description: "Paired devices, invites, roles, ACL policies, grants, and remote node proxying.",
    },
    DomainDef {
        id: "mesh",
        label: "Mesh Networking",
        description: "Mesh daemon lifecycle, exposed raw TCP ports, and port forwards.",
    },
    DomainDef {
        id: "system",
        label: "System & Diagnostics",
        description: "Host status, restarts, power actions, and diagnostic bundles/logs.",
    },
    DomainDef {
        id: "settings",
        label: "Settings & Profile",
        description: "Shared assets, telemetry settings, and personal user profile/config.",
    },
];

// ---------------------------------------------------------------------------------------
// Permissions
// ---------------------------------------------------------------------------------------

pub const PERMISSIONS: &[PermissionDef] = &[
    // Updates
    PermissionDef {
        id: perm::UPDATE_READ,
        domain: "update",
        label: "View updates & changelog",
        description: "See current update availability, status, and release changelogs.",
        risk: RiskLevel::Low,
        resource_hint: None,
    },
    PermissionDef {
        id: perm::UPDATE_CHECK,
        domain: "update",
        label: "Check for updates",
        description: "Trigger a check against the release feed for newer ADI versions.",
        risk: RiskLevel::Medium,
        resource_hint: None,
    },
    PermissionDef {
        id: perm::UPDATE_RUN,
        domain: "update",
        label: "Run updates",
        description: "Download, apply, and restart into a new ADI release.",
        risk: RiskLevel::High,
        resource_hint: None,
    },
    // Apps & dashboards
    PermissionDef {
        id: perm::APPS_READ,
        domain: "apps",
        label: "View apps & dashboards",
        description: "List installed apps, templates, status, and dashboard icons.",
        risk: RiskLevel::Low,
        resource_hint: Some("app id"),
    },
    PermissionDef {
        id: perm::APPS_LAUNCH,
        domain: "apps",
        label: "Launch & stop apps",
        description: "Start or stop app services, wake marketplace apps, and grant self HTTP access to apps.",
        risk: RiskLevel::Medium,
        resource_hint: Some("app or service id"),
    },
    PermissionDef {
        id: perm::APPS_MANAGE,
        domain: "apps",
        label: "Manage apps",
        description: "Create, archive, unarchive, delete, assign project, transfer, import, or edit icons of apps.",
        risk: RiskLevel::High,
        resource_hint: Some("app id"),
    },
    // Hive
    PermissionDef {
        id: perm::HIVE_READ,
        domain: "hive",
        label: "View Hive services",
        description: "Inspect Hive-managed services, routes, and running status.",
        risk: RiskLevel::Low,
        resource_hint: Some("service name"),
    },
    PermissionDef {
        id: perm::HIVE_CONTROL,
        domain: "hive",
        label: "Start & stop Hive services",
        description: "Start and stop any Hive-supervised local service.",
        risk: RiskLevel::High,
        resource_hint: Some("project/service"),
    },
    PermissionDef {
        id: perm::HIVE_MANAGE,
        domain: "hive",
        label: "Create Hive services",
        description: "Declare and register new Hive-supervised services.",
        risk: RiskLevel::High,
        resource_hint: Some("project name"),
    },
    // Marketplace
    PermissionDef {
        id: perm::MARKETPLACE_READ,
        domain: "marketplace",
        label: "Browse Marketplace",
        description: "View available and installed App Center packages and sources.",
        risk: RiskLevel::Low,
        resource_hint: None,
    },
    PermissionDef {
        id: perm::MARKETPLACE_LAUNCH,
        domain: "marketplace",
        label: "Launch Marketplace apps",
        description: "Start installed Marketplace apps and their bundled services.",
        risk: RiskLevel::Medium,
        resource_hint: Some("package id"),
    },
    PermissionDef {
        id: perm::MARKETPLACE_INSTALL,
        domain: "marketplace",
        label: "Install & update Marketplace packages",
        description: "Install, uninstall, and update Marketplace apps and bundles.",
        risk: RiskLevel::High,
        resource_hint: Some("package id"),
    },
    PermissionDef {
        id: perm::MARKETPLACE_SOURCES,
        domain: "marketplace",
        label: "Manage Marketplace sources",
        description: "Add third-party Marketplace catalog sources and trigger catalog syncs.",
        risk: RiskLevel::High,
        resource_hint: None,
    },
    // Agents
    PermissionDef {
        id: perm::AGENTS_READ,
        domain: "agents",
        label: "View agents & transcripts",
        description: "List agents, read runs, transcripts, goals, prompts, questions, and attachments.",
        risk: RiskLevel::Low,
        resource_hint: Some("agent name"),
    },
    PermissionDef {
        id: perm::AGENTS_RUN,
        domain: "agents",
        label: "Run & chat with agents",
        description: "Start agent runs, reply to chats, answer questions, upload attachments, and simulate.",
        risk: RiskLevel::Medium,
        resource_hint: Some("agent name"),
    },
    PermissionDef {
        id: perm::AGENTS_SESSIONS_MANAGE_OWN,
        domain: "agents",
        label: "Manage own sessions",
        description: "Stop, delete, hide, rewind, unqueue, star, or rename sessions launched by this user.",
        risk: RiskLevel::Medium,
        resource_hint: Some("agent name"),
    },
    PermissionDef {
        id: perm::AGENTS_SESSIONS_MANAGE_ANY,
        domain: "agents",
        label: "Manage any session",
        description: "Stop, delete, hide, rewind, review, or send keys to any user's agent session.",
        risk: RiskLevel::High,
        resource_hint: Some("agent name"),
    },
    PermissionDef {
        id: perm::AGENTS_MANAGE_OWN,
        domain: "agents",
        label: "Create & edit own agents",
        description: "Create new agents and edit or delete agents created by this user.",
        risk: RiskLevel::Medium,
        resource_hint: Some("agent name"),
    },
    PermissionDef {
        id: perm::AGENTS_MANAGE_ANY,
        domain: "agents",
        label: "Edit & delete any agent",
        description: "Modify, set avatars for, or delete any agent definition on this node.",
        risk: RiskLevel::High,
        resource_hint: Some("agent name"),
    },
    PermissionDef {
        id: perm::AGENTS_ADMIN,
        domain: "agents",
        label: "Agent platform controls",
        description: "Configure global run limits, spawn policy/rules, auto-title, and ADI bug report approvals.",
        risk: RiskLevel::High,
        resource_hint: None,
    },
    // Chats & calls
    PermissionDef {
        id: perm::CHATS_READ,
        domain: "chats",
        label: "View custom chats",
        description: "List and read custom chat rooms this user participates in (or all rooms if admin/wildcard).",
        risk: RiskLevel::Low,
        resource_hint: Some("chat id"),
    },
    PermissionDef {
        id: perm::CHATS_MESSAGE,
        domain: "chats",
        label: "Send custom chat messages",
        description: "Post messages into accessible custom chat rooms.",
        risk: RiskLevel::Medium,
        resource_hint: Some("chat id"),
    },
    PermissionDef {
        id: perm::CHATS_MANAGE,
        domain: "chats",
        label: "Manage custom chats",
        description: "Create, update participants/settings, and delete custom chat rooms.",
        risk: RiskLevel::Medium,
        resource_hint: Some("chat id"),
    },
    PermissionDef {
        id: perm::CALLS_USE,
        domain: "chats",
        label: "Voice & video calls",
        description: "List active calls and connect to the call WebSocket relay.",
        risk: RiskLevel::Medium,
        resource_hint: None,
    },
    // Projects
    PermissionDef {
        id: perm::PROJECTS_READ,
        domain: "projects",
        label: "View projects",
        description: "List registered projects and inspect project metadata.",
        risk: RiskLevel::Low,
        resource_hint: Some("project name"),
    },
    PermissionDef {
        id: perm::PROJECTS_MANAGE,
        domain: "projects",
        label: "Manage projects",
        description: "Create, rename, archive, unarchive, and remove projects.",
        risk: RiskLevel::High,
        resource_hint: Some("project name"),
    },
    PermissionDef {
        id: perm::PROJECTS_FILES_READ,
        domain: "projects",
        label: "Read project files",
        description: "List and read files within registered projects.",
        risk: RiskLevel::Low,
        resource_hint: Some("project name"),
    },
    PermissionDef {
        id: perm::PROJECTS_FILES_WRITE,
        domain: "projects",
        label: "Write project files",
        description: "Modify files within registered projects.",
        risk: RiskLevel::High,
        resource_hint: Some("project name"),
    },
    PermissionDef {
        id: perm::PROJECTS_WORKSPACES_READ,
        domain: "projects",
        label: "View project workspaces",
        description: "List git worktree workspaces for projects.",
        risk: RiskLevel::Low,
        resource_hint: Some("project name"),
    },
    PermissionDef {
        id: perm::PROJECTS_WORKSPACES_MANAGE,
        domain: "projects",
        label: "Manage project workspaces",
        description: "Create and remove git worktree workspaces.",
        risk: RiskLevel::High,
        resource_hint: Some("project name"),
    },
    PermissionDef {
        id: perm::PROJECTS_TERMINAL,
        domain: "projects",
        label: "Use project terminals",
        description: "Open, peek, send keystrokes to, and kill interactive workspace shells.",
        risk: RiskLevel::Critical,
        resource_hint: Some("project name"),
    },
    PermissionDef {
        id: perm::PROJECTS_HOOKS_READ,
        domain: "projects",
        label: "View project hook logs",
        description: "Read execution logs from project hooks.",
        risk: RiskLevel::Low,
        resource_hint: Some("project name"),
    },
    PermissionDef {
        id: perm::PROJECTS_HOOKS_RUN,
        domain: "projects",
        label: "Run project hooks",
        description: "Execute configured project hooks.",
        risk: RiskLevel::High,
        resource_hint: Some("project name"),
    },
    PermissionDef {
        id: perm::PROJECTS_HOOKS_MANAGE,
        domain: "projects",
        label: "Create project hooks",
        description: "Author new project hook scripts.",
        risk: RiskLevel::High,
        resource_hint: Some("project name"),
    },
    // FS
    PermissionDef {
        id: perm::FS_READ,
        domain: "fs",
        label: "Browse & read filesystem",
        description: "List directories, read text/binary files, and inspect git history via the FS API.",
        risk: RiskLevel::Low,
        resource_hint: Some("project or path"),
    },
    PermissionDef {
        id: perm::FS_WRITE,
        domain: "fs",
        label: "Write & create files",
        description: "Create or overwrite text and binary files via the FS API.",
        risk: RiskLevel::High,
        resource_hint: Some("project or path"),
    },
    PermissionDef {
        id: perm::FS_SQLITE_READ,
        domain: "fs",
        label: "Query project SQLite files",
        description: "Inspect schemas and run read-only queries on SQLite databases in projects.",
        risk: RiskLevel::Low,
        resource_hint: None,
    },
    PermissionDef {
        id: perm::FS_SQLITE_WRITE,
        domain: "fs",
        label: "Mutate project SQLite files",
        description: "Execute write SQL statements on SQLite databases in projects.",
        risk: RiskLevel::High,
        resource_hint: None,
    },
    // Knowledge
    PermissionDef {
        id: perm::KNOWLEDGE_READ,
        domain: "knowledge",
        label: "Read & search knowledge",
        description: "List bases, read notes, run semantic/text search, and view similarity maps.",
        risk: RiskLevel::Low,
        resource_hint: Some("knowledge base"),
    },
    PermissionDef {
        id: perm::KNOWLEDGE_WRITE,
        domain: "knowledge",
        label: "Edit knowledge notes",
        description: "Add, edit, and remove notes inside knowledge bases.",
        risk: RiskLevel::Medium,
        resource_hint: Some("knowledge base"),
    },
    PermissionDef {
        id: perm::KNOWLEDGE_MANAGE,
        domain: "knowledge",
        label: "Manage knowledge bases",
        description: "Create or delete knowledge bases and trigger full re-embedding.",
        risk: RiskLevel::High,
        resource_hint: Some("knowledge base"),
    },
    // Tasks
    PermissionDef {
        id: perm::TASKS_READ,
        domain: "tasks",
        label: "View tasks",
        description: "List tasks, task details, and linked conversations.",
        risk: RiskLevel::Low,
        resource_hint: Some("project name"),
    },
    PermissionDef {
        id: perm::TASKS_WRITE,
        domain: "tasks",
        label: "Create & update tasks",
        description: "Create, edit, archive, complete, reopen, and give up on tasks.",
        risk: RiskLevel::Medium,
        resource_hint: Some("project name"),
    },
    PermissionDef {
        id: perm::TASKS_DELETE,
        domain: "tasks",
        label: "Delete tasks",
        description: "Permanently delete tasks.",
        risk: RiskLevel::Medium,
        resource_hint: Some("project name"),
    },
    // Tools
    PermissionDef {
        id: perm::TOOLS_READ,
        domain: "tools",
        label: "View tools",
        description: "List custom tools and read tool scripts and UI definitions.",
        risk: RiskLevel::Low,
        resource_hint: Some("tool name"),
    },
    PermissionDef {
        id: perm::TOOLS_RUN,
        domain: "tools",
        label: "Run tools",
        description: "Execute custom ADI tool scripts.",
        risk: RiskLevel::High,
        resource_hint: Some("tool name"),
    },
    PermissionDef {
        id: perm::TOOLS_MANAGE,
        domain: "tools",
        label: "Manage tools",
        description: "Create, link, archive, unarchive, remove, and edit tool scripts and UIs.",
        risk: RiskLevel::High,
        resource_hint: Some("tool name"),
    },
    // Shared DB
    PermissionDef {
        id: perm::DB_READ,
        domain: "db",
        label: "Query shared database",
        description: "List tables, inspect schemas, and run read-only SQL on the shared DB.",
        risk: RiskLevel::Low,
        resource_hint: None,
    },
    PermissionDef {
        id: perm::DB_WRITE,
        domain: "db",
        label: "Mutate shared database",
        description: "Execute write SQL statements against the shared ADI database.",
        risk: RiskLevel::Critical,
        resource_hint: None,
    },
    // MCP
    PermissionDef {
        id: perm::MCP_READ,
        domain: "mcp",
        label: "View MCP servers & apps",
        description: "List registered MCP servers, app catalogs, tools, and resources.",
        risk: RiskLevel::Low,
        resource_hint: Some("server id"),
    },
    PermissionDef {
        id: perm::MCP_CALL,
        domain: "mcp",
        label: "Invoke MCP App tools",
        description: "Call MCP App tools and fetch raw MCP resources.",
        risk: RiskLevel::High,
        resource_hint: Some("server id"),
    },
    PermissionDef {
        id: perm::MCP_MANAGE,
        domain: "mcp",
        label: "Manage MCP servers",
        description: "Add, edit, remove MCP servers and connect/disconnect MCP OAuth.",
        risk: RiskLevel::High,
        resource_hint: Some("server id"),
    },
    PermissionDef {
        id: perm::MCP_BRIDGE_READ,
        domain: "mcp",
        label: "View MCP bridge grants",
        description: "Inspect external MCP bridge status and client grants.",
        risk: RiskLevel::Medium,
        resource_hint: None,
    },
    PermissionDef {
        id: perm::MCP_BRIDGE_MANAGE,
        domain: "mcp",
        label: "Manage MCP bridge grants",
        description: "Create, edit, pause, or revoke external MCP bridge client grants.",
        risk: RiskLevel::Critical,
        resource_hint: None,
    },
    // Channels
    PermissionDef {
        id: perm::CHANNELS_READ,
        domain: "channels",
        label: "View channels",
        description: "Inspect Slack, Telegram, and other chat channel connections.",
        risk: RiskLevel::Medium,
        resource_hint: None,
    },
    PermissionDef {
        id: perm::CHANNELS_MANAGE,
        domain: "channels",
        label: "Manage channels",
        description: "Connect, configure, pause, or disconnect chat channels.",
        risk: RiskLevel::High,
        resource_hint: None,
    },
    // Triggers & events
    PermissionDef {
        id: perm::TRIGGERS_READ,
        domain: "triggers",
        label: "View triggers",
        description: "List triggers, read execution logs, and view webhook relay public key.",
        risk: RiskLevel::Low,
        resource_hint: Some("trigger name"),
    },
    PermissionDef {
        id: perm::TRIGGERS_FIRE,
        domain: "triggers",
        label: "Fire triggers",
        description: "Manually fire a trigger or invoke webhook trigger endpoints.",
        risk: RiskLevel::High,
        resource_hint: Some("trigger name"),
    },
    PermissionDef {
        id: perm::TRIGGERS_MANAGE,
        domain: "triggers",
        label: "Manage triggers",
        description: "Create, edit, delete, and restart triggers.",
        risk: RiskLevel::High,
        resource_hint: Some("trigger name"),
    },
    PermissionDef {
        id: perm::EVENTS_EMIT,
        domain: "triggers",
        label: "Emit platform events",
        description: "Publish events onto the ADI event bus.",
        risk: RiskLevel::High,
        resource_hint: None,
    },
    // Workflows
    PermissionDef {
        id: perm::WORKFLOWS_READ,
        domain: "workflows",
        label: "View workflows",
        description: "List durable workflows, runs, and step details.",
        risk: RiskLevel::Low,
        resource_hint: Some("workflow id"),
    },
    PermissionDef {
        id: perm::WORKFLOWS_RUN,
        domain: "workflows",
        label: "Run & rewind workflows",
        description: "Start workflow runs and rewind failed/completed steps.",
        risk: RiskLevel::High,
        resource_hint: Some("workflow id"),
    },
    PermissionDef {
        id: perm::WORKFLOWS_MANAGE,
        domain: "workflows",
        label: "Enable & disable workflows",
        description: "Enable or disable workflow definitions.",
        risk: RiskLevel::High,
        resource_hint: Some("workflow id"),
    },
    // LLM & embeddings
    PermissionDef {
        id: perm::LLM_READ,
        domain: "llm",
        label: "View LLM backends & traffic",
        description: "List LLM backends, available models, and LLM call traffic analytics.",
        risk: RiskLevel::Low,
        resource_hint: Some("backend id"),
    },
    PermissionDef {
        id: perm::LLM_TEST,
        domain: "llm",
        label: "Test LLM backends",
        description: "Send live billed test prompts to LLM backends.",
        risk: RiskLevel::Medium,
        resource_hint: Some("backend id"),
    },
    PermissionDef {
        id: perm::LLM_MANAGE,
        domain: "llm",
        label: "Manage LLM backends",
        description: "Add, edit, delete LLM backends, release rate-limit holds, and change routing settings.",
        risk: RiskLevel::High,
        resource_hint: Some("backend id"),
    },
    PermissionDef {
        id: perm::EMBEDDINGS_READ,
        domain: "llm",
        label: "View embedding backends",
        description: "Inspect configured embedding providers and models.",
        risk: RiskLevel::Low,
        resource_hint: None,
    },
    PermissionDef {
        id: perm::EMBEDDINGS_MANAGE,
        domain: "llm",
        label: "Manage embedding backends",
        description: "Save, delete, test embedding providers, update settings, and trigger re-embedding.",
        risk: RiskLevel::High,
        resource_hint: None,
    },
    // Software
    PermissionDef {
        id: perm::SOFTWARE_READ,
        domain: "software",
        label: "View installed software",
        description: "List detected CLI runtimes and provider authentication status.",
        risk: RiskLevel::Low,
        resource_hint: None,
    },
    PermissionDef {
        id: perm::SOFTWARE_MANAGE,
        domain: "software",
        label: "Configure software entries",
        description: "Rescan, probe, save, delete, or change default software entries.",
        risk: RiskLevel::High,
        resource_hint: None,
    },
    PermissionDef {
        id: perm::SOFTWARE_INSTALL,
        domain: "software",
        label: "Install software",
        description: "Download and install CLI runtimes and packages onto the host.",
        risk: RiskLevel::Critical,
        resource_hint: None,
    },
    PermissionDef {
        id: perm::SOFTWARE_AUTH,
        domain: "software",
        label: "Authenticate host runtimes",
        description: "Start, submit, or cancel CLI provider authentication on the host.",
        risk: RiskLevel::Critical,
        resource_hint: None,
    },
    // Secrets
    PermissionDef {
        id: perm::SECRETS_READ,
        domain: "secrets",
        label: "List global secret names",
        description: "List secret names and metadata (values remain hidden) and read user-secrets policy.",
        risk: RiskLevel::Medium,
        resource_hint: None,
    },
    PermissionDef {
        id: perm::SECRETS_REVEAL,
        domain: "secrets",
        label: "Reveal global secret values",
        description: "Decrypt and return plaintext values of global or project secrets.",
        risk: RiskLevel::Critical,
        resource_hint: None,
    },
    PermissionDef {
        id: perm::SECRETS_MANAGE,
        domain: "secrets",
        label: "Manage global secrets & policy",
        description: "Set, rotate, refresh, remove global secrets, edit user-secrets policy, and view all leases.",
        risk: RiskLevel::Critical,
        resource_hint: None,
    },
    PermissionDef {
        id: perm::SECRETS_MINE,
        domain: "secrets",
        label: "Manage own user secrets & leases",
        description: "Store, remove, and lease this user's own BYO credentials.",
        risk: RiskLevel::Low,
        resource_hint: None,
    },
    // Voice
    PermissionDef {
        id: perm::VOICE_READ,
        domain: "voice",
        label: "View voice settings",
        description: "Check available voice and transcription providers.",
        risk: RiskLevel::Low,
        resource_hint: None,
    },
    PermissionDef {
        id: perm::VOICE_USE,
        domain: "voice",
        label: "Use voice & transcription",
        description: "Transcribe audio and open realtime voice sessions.",
        risk: RiskLevel::Medium,
        resource_hint: None,
    },
    // Ports
    PermissionDef {
        id: perm::PORTS_READ,
        domain: "ports",
        label: "View ports",
        description: "List leased and currently listening local ports.",
        risk: RiskLevel::Low,
        resource_hint: None,
    },
    PermissionDef {
        id: perm::PORTS_MANAGE,
        domain: "ports",
        label: "Reserve & release ports",
        description: "Allocate or release managed local port leases.",
        risk: RiskLevel::Medium,
        resource_hint: None,
    },
    // Fleet
    PermissionDef {
        id: perm::FLEET_READ,
        domain: "fleet",
        label: "View paired nodes & fleet",
        description: "List paired peers, open invites, remote dashboards, and reachability.",
        risk: RiskLevel::Low,
        resource_hint: None,
    },
    PermissionDef {
        id: perm::FLEET_GRANT_SELF_HTTP,
        domain: "fleet",
        label: "Self-grant HTTP app access",
        description: "Allow this peer to grant itself `http:<service>` to open apps hosted here.",
        risk: RiskLevel::Medium,
        resource_hint: Some("service label"),
    },
    PermissionDef {
        id: perm::FLEET_MANAGE,
        domain: "fleet",
        label: "Manage users, roles & ACLs",
        description: "Mint/cancel invites, join/unpair nodes, edit roles, ACL policies, grants, and instructions.",
        risk: RiskLevel::Critical,
        resource_hint: Some("petname"),
    },
    PermissionDef {
        id: perm::FLEET_PROXY,
        domain: "fleet",
        label: "Proxy to paired remote nodes",
        description: "Forward API and WebSocket calls through this node's credentials to other paired nodes.",
        risk: RiskLevel::Critical,
        resource_hint: Some("remote node petname"),
    },
    // Mesh
    PermissionDef {
        id: perm::MESH_READ,
        domain: "mesh",
        label: "View mesh status",
        description: "Inspect mesh daemon state, allowed raw ports, peers, and forwards.",
        risk: RiskLevel::Medium,
        resource_hint: None,
    },
    PermissionDef {
        id: perm::MESH_MANAGE,
        domain: "mesh",
        label: "Manage mesh daemon & tunnels",
        description: "Start/stop the mesh daemon and modify raw TCP port allows, authorized peers, and forwards.",
        risk: RiskLevel::Critical,
        resource_hint: None,
    },
    // System & diagnostics
    PermissionDef {
        id: perm::SYSTEM_READ,
        domain: "system",
        label: "View system status",
        description: "Inspect host system status, services, and resource overview.",
        risk: RiskLevel::Medium,
        resource_hint: None,
    },
    PermissionDef {
        id: perm::SYSTEM_DIAGNOSE,
        domain: "system",
        label: "Generate & download diagnostics",
        description: "Create and download diagnostic archive bundles.",
        risk: RiskLevel::High,
        resource_hint: None,
    },
    PermissionDef {
        id: perm::SYSTEM_MANAGE,
        domain: "system",
        label: "Control system & restarts",
        description: "Restart ADI services and run host system/power actions.",
        risk: RiskLevel::Critical,
        resource_hint: None,
    },
    PermissionDef {
        id: perm::DIAGNOSTICS_READ,
        domain: "system",
        label: "View diagnostics log",
        description: "Read shared diagnostic errors and process logs.",
        risk: RiskLevel::High,
        resource_hint: None,
    },
    PermissionDef {
        id: perm::DIAGNOSTICS_WRITE,
        domain: "system",
        label: "Report diagnostics",
        description: "Submit diagnostic entries into the shared log.",
        risk: RiskLevel::Medium,
        resource_hint: None,
    },
    // Settings & user profile
    PermissionDef {
        id: perm::SETTINGS_READ,
        domain: "settings",
        label: "View settings & profiles",
        description: "Read shared assets config, usage-events settings, metadata, and user profiles.",
        risk: RiskLevel::Low,
        resource_hint: None,
    },
    PermissionDef {
        id: perm::SETTINGS_MANAGE,
        domain: "settings",
        label: "Manage host settings",
        description: "Modify shared assets settings, usage-events preferences, and agent report controls.",
        risk: RiskLevel::High,
        resource_hint: None,
    },
    PermissionDef {
        id: perm::USER_SELF,
        domain: "settings",
        label: "Manage own profile & config",
        description: "Read and update this user's own config, profile, and avatar.",
        risk: RiskLevel::Low,
        resource_hint: None,
    },
];

// ---------------------------------------------------------------------------------------
// Built-in presets
// ---------------------------------------------------------------------------------------

/// Default rules inherited by `Role::Admin` (unrestricted unless explicitly denied).
pub const ADMIN_RULES: &[&str] = &["*"];

/// Default rules inherited by `Role::Member` when no custom preset is chosen.
///
/// Collaborative by default (agents, knowledge, tasks, chats, apps read/launch, read-only views,
/// own secrets & profile), while denying host-level admin, updates, filesystem/shell writes,
/// global secrets, mesh, fleet management, and remote node proxying unless explicitly granted.
pub const MEMBER_RULES: &[&str] = &[
    perm::APPS_READ,
    perm::APPS_LAUNCH,
    perm::HIVE_READ,
    perm::MARKETPLACE_READ,
    perm::MARKETPLACE_LAUNCH,
    perm::AGENTS_READ,
    perm::AGENTS_RUN,
    perm::AGENTS_SESSIONS_MANAGE_OWN,
    perm::AGENTS_MANAGE_OWN,
    perm::CHATS_READ,
    perm::CHATS_MESSAGE,
    perm::CALLS_USE,
    perm::PROJECTS_READ,
    perm::PROJECTS_FILES_READ,
    perm::PROJECTS_WORKSPACES_READ,
    perm::PROJECTS_HOOKS_READ,
    perm::FS_READ,
    perm::FS_SQLITE_READ,
    perm::KNOWLEDGE_READ,
    perm::KNOWLEDGE_WRITE,
    perm::TASKS_READ,
    perm::TASKS_WRITE,
    perm::TOOLS_READ,
    perm::DB_READ,
    perm::MCP_READ,
    perm::TRIGGERS_READ,
    perm::WORKFLOWS_READ,
    perm::LLM_READ,
    perm::EMBEDDINGS_READ,
    perm::SOFTWARE_READ,
    perm::SECRETS_READ,
    perm::SECRETS_MINE,
    perm::VOICE_READ,
    perm::VOICE_USE,
    perm::PORTS_READ,
    perm::FLEET_READ,
    perm::FLEET_GRANT_SELF_HTTP,
    perm::SETTINGS_READ,
    perm::USER_SELF,
];

/// Preset for trusted operators: run updates, launch & manage apps/Hive/Marketplace, inspect
/// system/diagnostics, without exposing global secrets or user/mesh administration.
pub const OPERATOR_RULES: &[&str] = &[
    "update:*",
    "apps:*",
    "hive:*",
    "marketplace:*",
    "agents:*",
    "chats:*",
    perm::CALLS_USE,
    perm::PROJECTS_READ,
    perm::PROJECTS_FILES_READ,
    perm::PROJECTS_WORKSPACES_READ,
    perm::PROJECTS_HOOKS_READ,
    perm::PROJECTS_HOOKS_RUN,
    perm::FS_READ,
    perm::FS_SQLITE_READ,
    "knowledge:*",
    "tasks:*",
    perm::TOOLS_READ,
    perm::TOOLS_RUN,
    perm::DB_READ,
    perm::MCP_READ,
    perm::MCP_CALL,
    perm::CHANNELS_READ,
    "triggers:*",
    "workflows:*",
    perm::LLM_READ,
    perm::LLM_TEST,
    perm::EMBEDDINGS_READ,
    perm::SOFTWARE_READ,
    perm::SOFTWARE_MANAGE,
    perm::SECRETS_READ,
    perm::SECRETS_MINE,
    "voice:*",
    "ports:*",
    perm::FLEET_READ,
    perm::FLEET_GRANT_SELF_HTTP,
    perm::SYSTEM_READ,
    perm::SYSTEM_DIAGNOSE,
    perm::DIAGNOSTICS_READ,
    perm::DIAGNOSTICS_WRITE,
    perm::SETTINGS_READ,
    perm::USER_SELF,
];

/// Preset for developers working on codebases: projects, files, workspaces, terminals, hooks,
/// tools, workflows, apps launch, agents, knowledge, and tasks.
pub const DEVELOPER_RULES: &[&str] = &[
    perm::UPDATE_READ,
    perm::APPS_READ,
    perm::APPS_LAUNCH,
    perm::APPS_MANAGE,
    perm::HIVE_READ,
    perm::HIVE_CONTROL,
    perm::MARKETPLACE_READ,
    perm::MARKETPLACE_LAUNCH,
    perm::AGENTS_READ,
    perm::AGENTS_RUN,
    perm::AGENTS_SESSIONS_MANAGE_OWN,
    perm::AGENTS_MANAGE_OWN,
    perm::CHATS_READ,
    perm::CHATS_MESSAGE,
    perm::CALLS_USE,
    "projects:*",
    "fs:*",
    "knowledge:*",
    "tasks:*",
    "tools:*",
    perm::DB_READ,
    perm::MCP_READ,
    perm::MCP_CALL,
    perm::TRIGGERS_READ,
    perm::TRIGGERS_FIRE,
    perm::WORKFLOWS_READ,
    perm::WORKFLOWS_RUN,
    perm::LLM_READ,
    perm::LLM_TEST,
    perm::EMBEDDINGS_READ,
    perm::SOFTWARE_READ,
    perm::SECRETS_READ,
    perm::SECRETS_MINE,
    "voice:*",
    "ports:*",
    perm::FLEET_READ,
    perm::FLEET_GRANT_SELF_HTTP,
    perm::SETTINGS_READ,
    perm::USER_SELF,
];

/// Strict read-only viewer preset: inspect dashboards, agents, knowledge, tasks, and own profile.
pub const VIEWER_RULES: &[&str] = &[
    perm::UPDATE_READ,
    perm::APPS_READ,
    perm::HIVE_READ,
    perm::MARKETPLACE_READ,
    perm::AGENTS_READ,
    perm::CHATS_READ,
    perm::PROJECTS_READ,
    perm::PROJECTS_FILES_READ,
    perm::PROJECTS_WORKSPACES_READ,
    perm::PROJECTS_HOOKS_READ,
    perm::FS_READ,
    perm::FS_SQLITE_READ,
    perm::KNOWLEDGE_READ,
    perm::TASKS_READ,
    perm::TOOLS_READ,
    perm::DB_READ,
    perm::MCP_READ,
    perm::TRIGGERS_READ,
    perm::WORKFLOWS_READ,
    perm::LLM_READ,
    perm::EMBEDDINGS_READ,
    perm::SOFTWARE_READ,
    perm::VOICE_READ,
    perm::PORTS_READ,
    perm::FLEET_READ,
    perm::SECRETS_MINE,
    perm::SETTINGS_READ,
    perm::USER_SELF,
];

/// Minimal locked-down preset: only own profile & BYO secrets; grant specific permissions via `allow`.
pub const MINIMAL_RULES: &[&str] = &[perm::USER_SELF, perm::SECRETS_MINE];

pub const PRESETS: &[PresetDef] = &[
    PresetDef {
        id: "admin",
        label: "Admin",
        description: "Unrestricted access to all node capabilities unless explicitly denied.",
        rules: ADMIN_RULES,
    },
    PresetDef {
        id: "operator",
        label: "Operator",
        description: "Run updates, launch and manage apps, Hive, Marketplace, workflows, and diagnostics — no global secret reveal or fleet/mesh admin.",
        rules: OPERATOR_RULES,
    },
    PresetDef {
        id: "developer",
        label: "Developer",
        description: "Full access to projects, files, terminals, tools, apps, agents, knowledge, and tasks — no system/update/secrets/fleet admin.",
        rules: DEVELOPER_RULES,
    },
    PresetDef {
        id: "member",
        label: "Member",
        description: "Collaborative defaults: run agents, manage own sessions/agents, launch apps, edit notes & tasks, read-only elsewhere.",
        rules: MEMBER_RULES,
    },
    PresetDef {
        id: "viewer",
        label: "Viewer",
        description: "Read-only inspection across apps, agents, projects, knowledge, and tasks.",
        rules: VIEWER_RULES,
    },
    PresetDef {
        id: "minimal",
        label: "Minimal",
        description: "Deny almost everything except own profile; grant only specific permissions explicitly.",
        rules: MINIMAL_RULES,
    },
];

/// Look up a permission definition by its exact id.
#[must_use]
pub fn find_permission(id: &str) -> Option<&'static PermissionDef> {
    PERMISSIONS.iter().find(|p| p.id == id)
}

/// Look up a domain definition by its exact id.
#[must_use]
pub fn find_domain(id: &str) -> Option<&'static DomainDef> {
    DOMAINS.iter().find(|d| d.id == id)
}

/// Look up a preset definition by its exact id.
#[must_use]
pub fn find_preset(id: &str) -> Option<&'static PresetDef> {
    PRESETS.iter().find(|p| p.id == id)
}

/// Build the full serializable ACL catalog for API responses and CLI output.
#[must_use]
pub fn catalog() -> AclCatalog {
    AclCatalog {
        domains: DOMAINS
            .iter()
            .map(|d| AclDomainInfo {
                id: d.id.to_string(),
                label: d.label.to_string(),
                description: d.description.to_string(),
            })
            .collect(),
        permissions: PERMISSIONS
            .iter()
            .map(|p| AclPermissionInfo {
                id: p.id.to_string(),
                domain: p.domain.to_string(),
                label: p.label.to_string(),
                description: p.description.to_string(),
                risk: p.risk,
                resource_hint: p.resource_hint.map(ToString::to_string),
            })
            .collect(),
        presets: PRESETS
            .iter()
            .map(|p| AclPresetInfo {
                id: p.id.to_string(),
                label: p.label.to_string(),
                description: p.description.to_string(),
                rules: p.rules.iter().map(|r| (*r).to_string()).collect(),
            })
            .collect(),
    }
}
