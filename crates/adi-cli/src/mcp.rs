//! The `mcp` command group: register and read MCP server definitions, the thing `agents save
//! --mcp <id>` attaches to an agent.
//!
//! A definition never stores a secret's value, only its name — give a header or env value as
//! `secret:NAME` to name one, or anything else for a literal. `bearer:NAME` is shorthand for a
//! secret named with the `Bearer ` prefix most APIs' `Authorization` header wants
//! (`adi_mcp::Value::bearer`): the stored secret is the raw token, and this header renders as
//! `Bearer <token>` at launch — never write the word `Bearer` into the secret's own value.
//! `mcp show` names which secrets a server still needs and whether each is set anywhere on this
//! machine (not whether it is *attached* to any particular agent — that is `agents show`'s own
//! business).

use std::collections::BTreeMap;
use std::io::Write;

use adi_core::{Adi, McpManifest, McpServer, McpServers, McpTransport, McpValue};
use clap::Subcommand;

use crate::format::print_json;
use crate::secrets::print_line;

// `Save` carries the whole definition's worth of flags, dwarfing the id-only variants — the same
// shape `LlmCommand::Save` is in, for the same reason (see its own comment).
#[allow(clippy::large_enum_variant)]
#[derive(Debug, Subcommand)]
pub(crate) enum McpCommand {
    /// List the registered MCP server definitions.
    List {
        /// Only servers filed under this project id.
        #[arg(long)]
        project: Option<String>,
        #[arg(long)]
        json: bool,
    },
    /// Show one server's definition in full, including which secrets it needs and whether each
    /// is set anywhere on this machine (global or any project).
    Show {
        id: String,
        #[arg(long)]
        json: bool,
    },
    /// Create or replace a server definition. A save states the whole object — like `llm backends
    /// save`, a definition is a handful of fields and an omit-to-keep save is how a header quietly
    /// disappears.
    Save {
        /// The id `agents save --mcp` names. Also the filename, so it is a single path segment.
        id: String,
        /// What a human calls it, shown in the panel. Defaults to `id`.
        #[arg(long)]
        name: Option<String>,
        #[arg(long)]
        description: Option<String>,
        /// File this server under a project id; omit for a global server.
        #[arg(long)]
        project: Option<String>,
        /// `http` (streamable, the default when `--url` is given) or `stdio` (the default when
        /// `--command` is given). Only needed to disambiguate a save that gives neither.
        #[arg(long)]
        transport: Option<String>,
        /// The server's URL, for `--transport http`.
        #[arg(long)]
        url: Option<String>,
        /// A request header, as `NAME=VALUE` — give `secret:THE_NAME` to resolve a secret by name
        /// at launch (against whichever agent's run reads it) instead of writing one literally,
        /// or `bearer:THE_NAME` for the common `Authorization: Bearer <token>` case (the secret
        /// stores the raw token; `Bearer ` is glued on at launch, never stored). Repeatable;
        /// replaces the whole header set on every save.
        #[arg(long = "header")]
        headers: Vec<String>,
        /// The command to launch, for `--transport stdio`.
        #[arg(long)]
        command: Option<String>,
        /// One argument to the command, in order. Repeatable; replaces the whole argument list on
        /// every save.
        #[arg(long = "arg", allow_hyphen_values = true)]
        args: Vec<String>,
        /// An environment variable for the command, as `KEY=VALUE` (`secret:THE_NAME` or
        /// `bearer:THE_NAME` resolve a secret, the same as `--header`). Repeatable; replaces the
        /// whole env on every save.
        #[arg(long = "env")]
        env: Vec<String>,
        #[arg(long)]
        json: bool,
    },
    /// Permanently delete a server definition. An agent that still names it in its own `mcp` list
    /// is not followed here — it is the same dangling-id tolerance a deleted tool already gets.
    Rm { id: String },
    /// Sign in to a remote HTTP MCP server using OAuth 2.1 (PKCE + DCR).
    /// Omit `--agent` for the global default; pass `--agent <name>` for a per-agent override.
    Login {
        id: String,
        /// Optional agent name for a per-agent OAuth override (omit for global default).
        #[arg(long)]
        agent: Option<String>,
        /// Print the authorization URL instead of opening it in the default browser.
        #[arg(long)]
        no_open: bool,
        /// Print one JSON object per line: the link to sign in at as soon as there is one
        /// (`"status": "pending"`), then how the sign-in ended (`done` or `error`). A failed one
        /// exits 1.
        #[arg(long)]
        json: bool,
    },
    /// Clear stored OAuth credentials for an MCP server (global default or `--agent` override).
    Logout {
        id: String,
        /// Optional agent name whose per-agent override should be cleared (omit for global).
        #[arg(long)]
        agent: Option<String>,
    },
    /// Expose this local ADI node to ChatGPT and other remote MCP clients (`adi-mcpd` / `mcp.withadi.dev`).
    Expose {
        #[command(subcommand)]
        command: ExposeCommand,
    },
    /// Help written for a language model rather than for a person. Bare `llm` prints it too.
    Llm(crate::llm_help::LlmHelp),
}

#[derive(Debug, Subcommand)]
pub(crate) enum ExposeCommand {
    /// Show the local MCP bridge status, node id, and connection to `mcp.withadi.dev`.
    Status {
        #[arg(long)]
        json: bool,
    },
    /// Create a scoped grant and print a short-lived pairing code for ChatGPT OAuth pairing.
    Pair {
        /// Human-readable label shown in Settings (default: `ChatGPT`).
        #[arg(long, default_value = "ChatGPT")]
        label: String,
        /// Friendly name for this machine in ChatGPT (e.g. `macbook` or `hetzner-adi`).
        #[arg(long)]
        name: Option<String>,
        /// Client name (default: `chatgpt`).
        #[arg(long, default_value = "chatgpt")]
        client: String,
        /// Restrict this grant to read-only capabilities (status, knowledge:read, tasks:read, agents:read).
        #[arg(long)]
        read_only: bool,
        /// Explicit capability scopes to grant (repeatable or comma-separated, e.g. `status:read`,
        /// `knowledge:read`, `knowledge:write`, `tasks:read`, `tasks:write`, `agents:read`,
        /// `agents:chat`, `agents:stop`). Overrides default full capabilities.
        #[arg(
            long = "capability",
            value_delimiter = ',',
            conflicts_with = "read_only"
        )]
        capabilities: Vec<String>,
        /// Specific agent names to allow (repeatable).
        #[arg(long = "agent")]
        agents: Vec<String>,
        /// Allow all agents on this node.
        #[arg(long, conflicts_with = "agents")]
        all_agents: bool,
        /// Specific knowledge base ids to allow (repeatable).
        #[arg(long = "base")]
        bases: Vec<String>,
        /// Allow all knowledge bases on this node.
        #[arg(long, conflicts_with = "bases")]
        all_bases: bool,
        /// Specific project ids to allow (repeatable or comma-separated). Omit to allow all projects.
        #[arg(long = "project", alias = "projects", value_delimiter = ',')]
        projects: Vec<String>,
        #[arg(long)]
        json: bool,
    },
    /// Mint a one-time join code to attach a headless remote ADI server to an existing grant.
    Invite {
        /// Existing grant id to invite another node into.
        grant_id: String,
        #[arg(long)]
        json: bool,
    },
    /// Attach this (headless or local) ADI node to an existing ChatGPT grant using a join code.
    Join {
        /// One-time join code produced by `adi-mono mcp expose invite <grant-id>`.
        join_code: String,
        /// Friendly name for this instance in ChatGPT (e.g. `hetzner-adi`).
        #[arg(long)]
        name: Option<String>,
        /// Make this node the default target for the grant.
        #[arg(long)]
        default: bool,
        /// Restrict this node's grant to read-only capabilities.
        #[arg(long)]
        read_only: bool,
        /// Explicit capability scopes to grant on this node (repeatable or comma-separated).
        #[arg(
            long = "capability",
            value_delimiter = ',',
            conflicts_with = "read_only"
        )]
        capabilities: Vec<String>,
        /// Specific agent names to allow on this node (repeatable).
        #[arg(long = "agent")]
        agents: Vec<String>,
        /// Allow all agents on this node.
        #[arg(long, conflicts_with = "agents")]
        all_agents: bool,
        /// Specific knowledge base ids to allow on this node (repeatable).
        #[arg(long = "base")]
        bases: Vec<String>,
        /// Allow all knowledge bases on this node.
        #[arg(long, conflicts_with = "bases")]
        all_bases: bool,
        /// Specific project ids to allow on this node (repeatable or comma-separated). Omit to allow all projects.
        #[arg(long = "project", alias = "projects", value_delimiter = ',')]
        projects: Vec<String>,
        #[arg(long)]
        json: bool,
    },
    /// List all ADI instances attached to a grant with their live online/offline status.
    Nodes {
        grant_id: String,
        #[arg(long)]
        json: bool,
    },
    /// List all active and paused MCP grants on this node.
    Grants {
        #[arg(long)]
        json: bool,
    },
    /// Pause (or `--resume`) an existing MCP grant without deleting it.
    Pause {
        id: String,
        #[arg(long)]
        resume: bool,
        #[arg(long)]
        json: bool,
    },
    /// Revoke an MCP grant locally and on `mcp.withadi.dev`.
    Revoke {
        id: String,
        #[arg(long)]
        json: bool,
    },
}

/// Dispatch an `mcp` subcommand over the MCP server registry.
pub(crate) fn run_mcp(adi: Adi, command: McpCommand) -> Result<(), String> {
    let store = adi.mcp();
    match command {
        McpCommand::Llm(_) => unreachable!("`llm` is answered in main"),
        McpCommand::List { project, json } => {
            let mut servers = store.list().map_err(|e| e.to_string())?;
            if let Some(pid) = project.as_deref() {
                servers.retain(|s| s.manifest.project.as_deref() == Some(pid));
            }
            if json {
                print_json(&servers);
            } else if servers.is_empty() {
                println!("No MCP servers registered.");
            } else {
                for server in &servers {
                    print_server(&store, server);
                }
            }
        }
        McpCommand::Show { id, json } => {
            let server = store
                .get(&id)
                .map_err(|e| e.to_string())?
                .ok_or_else(|| format!("no such mcp server: {id}"))?;
            if json {
                print_json(&server);
            } else {
                print_server(&store, &server);
            }
        }
        McpCommand::Save {
            id,
            name,
            description,
            project,
            transport,
            url,
            headers,
            command,
            args,
            env,
            json,
        } => {
            let transport =
                build_transport(transport.as_deref(), url, headers, command, args, env)?;
            let mut manifest = McpManifest::new(name.unwrap_or_else(|| id.clone()), transport);
            if let Some(description) = description {
                manifest = manifest.with_description(description);
            }
            if let Some(project) = project {
                manifest = manifest.with_project(project);
            }
            let server = store.save(&id, manifest).map_err(|e| e.to_string())?;
            if json {
                print_json(&server);
            } else {
                println!(
                    "Saved mcp server {} ({}).",
                    server.display_name(),
                    server.id
                );
                print_server(&store, &server);
            }
        }
        McpCommand::Rm { id } => {
            if store.delete(&id).map_err(|e| e.to_string())? {
                println!("Deleted mcp server {id}.");
            } else {
                println!("No such mcp server: {id}.");
            }
        }
        McpCommand::Login {
            id,
            agent,
            no_open,
            json,
        } => login(
            &store,
            &id,
            agent.as_deref(),
            no_open,
            json,
            &mut std::io::stdout(),
        )?,
        McpCommand::Logout { id, agent } => {
            let scope_label = agent
                .as_deref()
                .map_or_else(|| "global".to_string(), |a| format!("agent {a}"));
            if store
                .delete_oauth(&id, agent.as_deref())
                .map_err(|e| e.to_string())?
            {
                println!("Signed out of mcp server {id} ({scope_label}).");
            } else {
                println!("No OAuth session stored for {id} ({scope_label}).");
            }
        }
        McpCommand::Expose { command } => run_expose(command)?,
    }
    Ok(())
}

/// `mcp login`: start a sign-in, write its link to `out` as soon as there is one, and wait for it to
/// end.
fn login(
    store: &McpServers,
    id: &str,
    agent: Option<&str>,
    no_open: bool,
    json: bool,
    out: &mut impl Write,
) -> Result<(), String> {
    let scope_label = agent.map_or_else(|| "global".to_string(), |a| format!("agent {a}"));
    let mut link_written = None;
    let signed_in = store.login_oauth_blocking(id, agent, |url| {
        link_written = Some(if json {
            let line = serde_json::json!({ "status": "pending", "authorize_url": url });
            print_line(out, line)
        } else {
            print_line(
                out,
                format_args!(
                    "Open this URL to sign in to {id} ({scope_label}):\n  {url}\n\n\
                     Waiting for browser callback..."
                ),
            )
        });
        if !no_open {
            open_browser(url);
        }
    });
    let had_link = link_written.transpose()?.is_some();

    let status = match signed_in {
        Ok(status) => status,
        Err(e) => {
            let message = e.to_string();
            if json && had_link {
                let line = serde_json::json!({ "status": "error", "message": message });
                print_line(out, line)?;
            }
            return Err(message);
        }
    };
    if json {
        let mut line = serde_json::to_value(&status).map_err(|e| e.to_string())?;
        line["status"] = "done".into();
        return print_line(out, line);
    }
    print_line(out, format_args!("Signed in to {id} ({scope_label})."))?;
    if let Some(scope) = &status.scope {
        print_line(out, format_args!("  scope: {scope}"))?;
    }
    Ok(())
}

fn run_expose(command: ExposeCommand) -> Result<(), String> {
    use adi_mcp_server::node_api::NodeApi;
    use adi_mcp_server::{GrantManifest, ScopeList};

    let api = NodeApi::local();
    match command {
        ExposeCommand::Status { json } => {
            let status = api.status().map_err(|e| e.to_string())?;
            if json {
                print_json(&status);
            } else {
                println!("MCP bridge status:");
                println!("  node_id:   {}", status.node_id);
                println!("  connected: {}", status.connected);
                println!("  mcp_url:   {}", status.mcp_url);
                println!("  local_url: {}", status.local_url);
                println!("  grants:    {}", status.grants_count);
            }
        }
        ExposeCommand::Pair {
            label,
            name,
            client,
            read_only,
            capabilities,
            agents,
            all_agents,
            bases,
            all_bases,
            projects,
            json,
        } => {
            let caps = parse_expose_capabilities(read_only, &capabilities)?;
            let manifest = GrantManifest {
                label,
                client,
                capabilities: caps,
                allowed_agents: if all_agents {
                    ScopeList::All
                } else if agents.is_empty() {
                    ScopeList::None
                } else {
                    ScopeList::Allow { ids: agents }
                },
                allowed_knowledge_bases: if all_bases {
                    ScopeList::All
                } else if bases.is_empty() {
                    ScopeList::None
                } else {
                    ScopeList::Allow { ids: bases }
                },
                allowed_projects: if projects.is_empty() {
                    ScopeList::All
                } else {
                    ScopeList::Allow { ids: projects }
                },
                paused: false,
                linked: false,
                created_at: 0,
                updated_at: 0,
            };
            let paired = api
                .pair(None, name.as_deref(), &manifest)
                .map_err(|e| e.to_string())?;
            if json {
                print_json(&paired);
            } else {
                println!("Pairing code: {}", paired.pairing_code);
                println!("  grant_id:   {}", paired.grant_id);
                println!("  mcp_url:    {}", paired.mcp_url);
                println!("  expires_in: {}s", paired.expires_in);
                println!(
                    "\nIn ChatGPT (Settings -> Apps / Developer Mode), add `{}` and enter `{}` when prompted.",
                    paired.mcp_url, paired.pairing_code
                );
            }
        }
        ExposeCommand::Invite { grant_id, json } => {
            let invite = api.invite(&grant_id).map_err(|e| e.to_string())?;
            if json {
                print_json(&invite);
            } else {
                println!("Node join code: {}", invite.join_code);
                println!("  grant_id:     {}", invite.grant_id);
                println!("  expires_in:   {}s", invite.expires_in);
                println!(
                    "\nRun on your headless server:\n  adi-mono mcp expose join {} --name <server-name> --all-agents --all-bases",
                    invite.join_code
                );
            }
        }
        ExposeCommand::Join {
            join_code,
            name,
            default,
            read_only,
            capabilities,
            agents,
            all_agents,
            bases,
            all_bases,
            projects,
            json,
        } => {
            let caps = parse_expose_capabilities(read_only, &capabilities)?;
            let manifest = GrantManifest {
                label: name
                    .as_deref()
                    .map_or_else(|| "ChatGPT".to_string(), |n| format!("ChatGPT ({n})")),
                client: "chatgpt".to_string(),
                capabilities: caps,
                allowed_agents: if all_agents {
                    ScopeList::All
                } else if agents.is_empty() {
                    ScopeList::None
                } else {
                    ScopeList::Allow { ids: agents }
                },
                allowed_knowledge_bases: if all_bases {
                    ScopeList::All
                } else if bases.is_empty() {
                    ScopeList::None
                } else {
                    ScopeList::Allow { ids: bases }
                },
                allowed_projects: if projects.is_empty() {
                    ScopeList::All
                } else {
                    ScopeList::Allow { ids: projects }
                },
                paused: false,
                linked: true,
                created_at: 0,
                updated_at: 0,
            };
            let joined = api
                .join(&join_code, name.as_deref(), default, &manifest)
                .map_err(|e| e.to_string())?;
            if json {
                print_json(&joined);
            } else {
                println!(
                    "Attached headless node `{}` ({}) to grant `{}`.",
                    joined.node_name, joined.node_id, joined.grant_id
                );
                println!("  mcp_url: {}", joined.mcp_url);
                println!(
                    "This instance now connects directly to {} even when your PC is offline.",
                    joined.mcp_url
                );
            }
        }
        ExposeCommand::Nodes { grant_id, json } => {
            let nodes = api.grant_nodes(&grant_id).map_err(|e| e.to_string())?;
            if json {
                print_json(&nodes);
            } else if nodes.is_empty() {
                println!("No nodes attached to grant {grant_id}.");
            } else {
                for n in &nodes {
                    let state = if n.online { "online" } else { "offline" };
                    let def = if n.is_default { " (default)" } else { "" };
                    println!("{}  [{}]{}  id={}", n.node_name, state, def, n.node_id);
                }
            }
        }
        ExposeCommand::Grants { json } => {
            let grants = api.grants().map_err(|e| e.to_string())?;
            if json {
                print_json(&grants);
            } else if grants.is_empty() {
                println!("No MCP grants configured.");
            } else {
                for g in &grants {
                    let state = if g.manifest.paused {
                        "paused"
                    } else if g.manifest.linked {
                        "linked"
                    } else {
                        "pending"
                    };
                    println!(
                        "{}  [{}]  {} ({})  scopes={}",
                        g.id,
                        state,
                        g.manifest.label,
                        g.manifest.client,
                        g.manifest.scope_string()
                    );
                }
            }
        }
        ExposeCommand::Pause { id, resume, json } => {
            let grant = api.set_paused(&id, !resume).map_err(|e| e.to_string())?;
            if json {
                print_json(&grant);
            } else if resume {
                println!("Resumed MCP grant {}.", grant.id);
            } else {
                println!("Paused MCP grant {}.", grant.id);
            }
        }
        ExposeCommand::Revoke { id, json } => {
            let deleted = api.revoke(&id).map_err(|e| e.to_string())?;
            if json {
                print_json(&serde_json::json!({ "id": id, "deleted": deleted }));
            } else if deleted {
                println!("Revoked MCP grant {id}.");
            } else {
                println!("No such MCP grant: {id}.");
            }
        }
    }
    Ok(())
}

fn parse_expose_capabilities(
    read_only: bool,
    raw: &[String],
) -> Result<std::collections::BTreeSet<adi_mcp_server::Capability>, String> {
    use adi_mcp_server::Capability;

    if read_only {
        return Ok(Capability::read_only());
    }
    if raw.is_empty() {
        return Ok(Capability::all());
    }
    let mut caps = std::collections::BTreeSet::new();
    for item in raw {
        let token = item.trim();
        if token.is_empty() {
            continue;
        }
        let normalized = match token {
            "status" => "status:read",
            "knowledge_read" => "knowledge:read",
            "knowledge_write" => "knowledge:write",
            "tasks_read" => "tasks:read",
            "tasks_write" => "tasks:write",
            "agents_read" => "agents:read",
            "agents_chat" => "agents:chat",
            "agents_stop" => "agents:stop",
            other => other,
        };
        let parsed = Capability::from_scope_str(normalized);
        if parsed.is_empty() {
            return Err(format!(
                "unknown capability `{token}` (expected status:read, knowledge:read, knowledge:write, tasks:read, tasks:write, agents:read, agents:chat, agents:stop, adi:read, or adi:all)"
            ));
        }
        caps.extend(parsed);
    }
    Ok(caps)
}

/// Read `--transport`, or infer it from whichever of `--url`/`--command` was actually given, and
/// build the one the flags describe.
fn build_transport(
    transport: Option<&str>,
    url: Option<String>,
    headers: Vec<String>,
    command: Option<String>,
    args: Vec<String>,
    env: Vec<String>,
) -> Result<McpTransport, String> {
    let kind = match transport.map(str::trim) {
        Some("http") => "http",
        Some("stdio") => "stdio",
        Some(other) => {
            return Err(format!(
                "--transport must be 'http' or 'stdio', got {other:?}"
            ));
        }
        None if url.is_some() => "http",
        None if command.is_some() => "stdio",
        None => {
            return Err(
                "give --url (http) or --command (stdio), or say --transport explicitly".to_string(),
            );
        }
    };
    match kind {
        "http" => Ok(McpTransport::Http {
            url: url.ok_or_else(|| "--transport http needs --url".to_string())?,
            headers: parse_values(headers)?,
        }),
        _ => Ok(McpTransport::Stdio {
            command: command.ok_or_else(|| "--transport stdio needs --command".to_string())?,
            args,
            env: parse_values(env)?,
        }),
    }
}

/// Parse repeated `KEY=VALUE` flags into the manifest's value map — `secret:NAME` becomes a
/// secret reference, anything else a literal. The value is everything after the first `=`, so it
/// may itself contain one (a URL-shaped literal, say).
fn parse_values(values: Vec<String>) -> Result<BTreeMap<String, McpValue>, String> {
    let mut out = BTreeMap::new();
    for value in values {
        let Some((key, value)) = value.split_once('=') else {
            return Err(format!("expected KEY=VALUE, got: {value}"));
        };
        let key = key.trim();
        if key.is_empty() {
            return Err("a header/env flag needs a name before the `=`".to_string());
        }
        out.insert(key.to_string(), parse_value(value));
    }
    Ok(out)
}

fn parse_value(raw: &str) -> McpValue {
    if let Some(name) = raw.strip_prefix("bearer:") {
        return McpValue::bearer(name);
    }
    match raw.strip_prefix("secret:") {
        Some(name) => McpValue::secret(name),
        None => McpValue::literal(raw),
    }
}

/// The reverse of [`parse_value`], for printing a value back the way it was given. A prefix other
/// than the `bearer:` shorthand recognizes (there is currently no flag syntax for one) still
/// prints something readable rather than silently dropping it.
fn render_value(value: &McpValue) -> String {
    match value {
        McpValue::Literal(text) => text.clone(),
        McpValue::Secret { secret, prefix } if prefix.is_empty() => format!("secret:{secret}"),
        McpValue::Secret { secret, prefix } if prefix == adi_core::MCP_BEARER_PREFIX => {
            format!("bearer:{secret}")
        }
        McpValue::Secret { secret, prefix } => format!("secret:{secret} (prefix {prefix:?})"),
    }
}

fn print_server(store: &adi_core::McpServers, server: &McpServer) {
    let project = server.manifest.project.as_deref().unwrap_or("global");
    println!(
        "{} — {project} [{}]",
        server.id,
        transport_label(&server.manifest.transport)
    );
    if let Some(description) = &server.manifest.description {
        println!("  {description}");
    }
    match &server.manifest.transport {
        McpTransport::Http { url, headers } => {
            println!("  url: {url}");
            for (name, value) in headers {
                println!("  header: {name}={}", render_value(value));
            }
            if let Ok(Some(oauth)) = store.oauth_status(&server.id, None)
                && oauth.connected
            {
                println!("  oauth: connected (global)");
            }
            if let Ok(agents) = store.oauth_agents(&server.id)
                && !agents.is_empty()
            {
                println!("  oauth agent overrides: {}", agents.join(", "));
            }
        }
        McpTransport::Stdio { command, args, env } => {
            println!("  command: {command} {}", args.join(" "));
            for (name, value) in env {
                println!("  env: {name}={}", render_value(value));
            }
        }
    }
    let required = server.manifest.transport.required_secrets();
    if !required.is_empty() {
        let secrets = adi_core::Secrets::open();
        let missing: Vec<&String> = required
            .iter()
            .filter(|name| {
                !secrets
                    .resolve(server.manifest.project.as_deref())
                    .is_ok_and(|m| m.contains_key(*name))
            })
            .collect();
        if missing.is_empty() {
            println!(
                "  secrets: {} (all set)",
                required.into_iter().collect::<Vec<_>>().join(", ")
            );
        } else {
            println!(
                "  secrets: {} — missing on this machine: {}",
                required.iter().cloned().collect::<Vec<_>>().join(", "),
                missing.into_iter().cloned().collect::<Vec<_>>().join(", ")
            );
        }
    }
}

fn open_browser(url: &str) {
    #[cfg(target_os = "macos")]
    let _ = std::process::Command::new("open").arg(url).spawn();
    #[cfg(target_os = "linux")]
    let _ = std::process::Command::new("xdg-open").arg(url).spawn();
    #[cfg(target_os = "windows")]
    let _ = std::process::Command::new("cmd")
        .args(["/c", "start", "", url])
        .spawn();
}

fn transport_label(transport: &McpTransport) -> &'static str {
    match transport {
        McpTransport::Http { .. } => "http",
        McpTransport::Stdio { .. } => "stdio",
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::secrets::tests::{Output, Server};
    use clap::Parser;
    use serde_json::{Value, json};
    use std::io::Read as _;
    use std::net::TcpStream;

    /// A parser for this group alone — the same harness every other command-group test file uses,
    /// so a test states argv the way a user types it without carrying the top-level CLI's own
    /// required arguments.
    #[derive(Debug, Parser)]
    struct Harness {
        #[command(subcommand)]
        command: McpCommand,
    }

    fn parse(args: &[&str]) -> McpCommand {
        Harness::try_parse_from(std::iter::once("mcp").chain(args.iter().copied()))
            .expect("parses")
            .command
    }

    #[test]
    fn save_infers_http_from_url_and_stdio_from_command() {
        let McpCommand::Save { transport, url, .. } =
            parse(&["save", "n8n", "--url", "http://n8n.adi/mcp/"])
        else {
            panic!("expected save");
        };
        assert_eq!(transport, None);
        assert_eq!(url, Some("http://n8n.adi/mcp/".to_string()));

        let McpCommand::Save { command, .. } = parse(&["save", "n8n", "--command", "npx"]) else {
            panic!("expected save");
        };
        assert_eq!(command, Some("npx".to_string()));
    }

    #[test]
    fn stdio_args_may_start_with_a_hyphen() {
        let McpCommand::Save { args, .. } = parse(&[
            "save",
            "n8n",
            "--command",
            "npx",
            "--arg",
            "-y",
            "--arg",
            "n8n-mcp",
        ]) else {
            panic!("expected save");
        };
        assert_eq!(args, vec!["-y".to_string(), "n8n-mcp".to_string()]);
    }

    #[test]
    fn a_header_value_prefixed_secret_colon_is_a_secret_reference() {
        assert_eq!(
            parse_value("secret:N8N_TOKEN"),
            McpValue::secret("N8N_TOKEN")
        );
        assert_eq!(
            parse_value("application/json"),
            McpValue::literal("application/json")
        );
        assert_eq!(render_value(&McpValue::secret("X")), "secret:X");
        assert_eq!(render_value(&McpValue::literal("y")), "y");
    }

    #[test]
    fn a_header_value_prefixed_bearer_colon_is_a_secret_with_the_bearer_prefix() {
        assert_eq!(
            parse_value("bearer:N8N_MCP_ACCESS_TOKEN"),
            McpValue::bearer("N8N_MCP_ACCESS_TOKEN")
        );
        assert_eq!(render_value(&McpValue::bearer("X")), "bearer:X");
        // The raw token is never stored with 'Bearer ' baked in — that's the whole point.
        assert_eq!(
            McpValue::bearer("X"),
            McpValue::secret_with_prefix("X", adi_core::MCP_BEARER_PREFIX)
        );
    }

    #[test]
    fn a_value_may_contain_its_own_equals_sign() {
        let values = parse_values(vec!["Authorization=Bearer a=b".to_string()]).expect("parse");
        assert_eq!(
            values.get("Authorization"),
            Some(&McpValue::literal("Bearer a=b"))
        );
    }

    #[test]
    fn build_transport_refuses_without_enough_to_build_one() {
        assert!(build_transport(None, None, vec![], None, vec![], vec![]).is_err());
        assert!(build_transport(Some("http"), None, vec![], None, vec![], vec![]).is_err());
        assert!(build_transport(Some("stdio"), None, vec![], None, vec![], vec![]).is_err());
        assert!(
            build_transport(Some("carrier-pigeon"), None, vec![], None, vec![], vec![]).is_err()
        );
    }

    /// Send `target` to the sign-in callback at `address`, as a browser does, and read the page
    /// that comes back.
    fn visit(address: &str, target: &str) {
        let mut stream = TcpStream::connect(address).expect("the command listens");
        // In one write, because the callback looks at the first bytes it receives and no more.
        let request = format!("GET {target} HTTP/1.1\r\nHost: {address}\r\n\r\n");
        stream.write_all(request.as_bytes()).expect("ask");
        stream.read_to_end(&mut Vec::new()).expect("an answer");
    }

    /// `mcp login acme --json --no-open` with a person who answers the sign-in with `consent`, and
    /// what it has written. The person has the link from there alone, and without one gives up.
    fn login_json(tag: &str, consent: &'static str) -> (Result<(), String>, Vec<Value>) {
        let (register, registered) = std::sync::mpsc::channel();
        let provider = Server::start(move |route| match route {
            "POST /register" => {
                register.send(()).expect("somebody to sign in");
                Some((200, json!({"client_id": "adi"})))
            }
            _ => Some((200, json!({"access_token": "token", "scope": "mcp"}))),
        });
        let provider_url = format!("http://127.0.0.1:{}", provider.port);
        let site = Server::start(move |route| match route {
            "GET /.well-known/oauth-authorization-server" => {
                let endpoints = json!({
                    "authorization_endpoint": "https://acme.example/authorize",
                    "registration_endpoint": format!("{provider_url}/register"),
                    "token_endpoint": format!("{provider_url}/token"),
                });
                Some((200, endpoints))
            }
            _ => Some((404, Value::Null)),
        });
        let root = std::env::temp_dir().join(format!("adi-cli-mcp-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let store = McpServers::with_config(adi_config::Config::with_root(root.clone()));
        let transport = McpTransport::Http {
            url: format!("http://127.0.0.1:{}/mcp", site.port),
            headers: BTreeMap::new(),
        };
        store
            .save("acme", McpManifest::new("Acme", transport))
            .expect("save");

        let out = Output::default();
        let person = std::thread::spawn({
            let out = out.clone();
            move || {
                // Not for ever: a login that ends before it registers has to fail the test.
                registered
                    .recv_timeout(std::time::Duration::from_secs(20))
                    .expect("the command registers");
                let registration = provider.body_of("POST /register");
                let callback = registration["redirect_uris"][0].as_str().expect("a URI");
                let address = callback
                    .strip_prefix("http://")
                    .and_then(|url| url.strip_suffix("/callback"))
                    .expect("a callback on loopback");
                // Answered by nothing but the wait for the browser, so after this the command is
                // in it, and a link that is not out yet comes too late.
                visit(address, "/");
                let answer = match out.state() {
                    Some(state) => format!("{consent}&state={state}"),
                    None => "error=no_link".to_string(),
                };
                visit(address, &format!("/callback?{answer}"));
            }
        });
        let ended = login(&store, "acme", None, true, true, &mut out.clone());
        person.join().expect("answers the sign-in");
        let _ = std::fs::remove_dir_all(&root);
        (ended, out.json_lines())
    }

    #[test]
    fn login_json_gives_the_link_out_before_it_waits_for_the_browser() {
        let (ended, lines) = login_json("signed-in", "code=c1");

        ended.expect("signs in");
        assert_eq!(lines.len(), 2, "{lines:?}");
        assert_eq!(lines[0]["status"], "pending");
        assert_eq!(
            lines[1],
            json!({
                "status": "done",
                "connected": true,
                "source": "global",
                "has_refresh": false,
                "scope": "mcp",
            })
        );
    }

    #[test]
    fn login_json_ends_a_sign_in_that_failed_with_the_error() {
        let (ended, lines) = login_json("turned-down", "error=access_denied");

        let message = ended.expect_err("turned down");
        assert!(message.contains("access_denied"), "{message}");
        assert_eq!(lines.len(), 2, "{lines:?}");
        assert_eq!(lines[1], json!({"status": "error", "message": message}));
    }

    #[test]
    fn login_json_that_never_gets_a_link_writes_nothing() {
        let root = std::env::temp_dir().join(format!("adi-cli-mcp-empty-{}", std::process::id()));
        let store = McpServers::with_config(adi_config::Config::with_root(root));
        let out = Output::default();

        login(&store, "acme", None, true, true, &mut out.clone()).expect_err("no such server");

        assert!(out.json_lines().is_empty());
    }

    #[test]
    fn expose_pair_and_join_accept_projects_and_capabilities() {
        let McpCommand::Expose {
            command:
                ExposeCommand::Pair {
                    projects,
                    capabilities,
                    read_only,
                    ..
                },
        } = parse(&[
            "expose",
            "pair",
            "--project",
            "adi,website",
            "--capability",
            "tasks:read,knowledge_read",
        ])
        else {
            panic!("expected expose pair");
        };
        assert!(!read_only);
        assert_eq!(projects, vec!["adi".to_string(), "website".to_string()]);
        let caps = parse_expose_capabilities(read_only, &capabilities).expect("caps");
        assert!(caps.contains(&adi_mcp_server::Capability::TasksRead));
        assert!(caps.contains(&adi_mcp_server::Capability::KnowledgeRead));
        assert!(!caps.contains(&adi_mcp_server::Capability::TasksWrite));

        let McpCommand::Expose {
            command:
                ExposeCommand::Join {
                    join_code,
                    projects,
                    capabilities,
                    ..
                },
        } = parse(&[
            "expose",
            "join",
            "ABCD-1234",
            "--projects",
            "adi",
            "--capability",
            "status",
        ])
        else {
            panic!("expected expose join");
        };
        assert_eq!(join_code, "ABCD-1234");
        assert_eq!(projects, vec!["adi".to_string()]);
        let join_caps = parse_expose_capabilities(false, &capabilities).expect("join caps");
        assert_eq!(join_caps.len(), 1);
        assert!(join_caps.contains(&adi_mcp_server::Capability::Status));
    }

    #[test]
    fn build_transport_builds_the_kind_asked_for() {
        let transport = build_transport(
            None,
            Some("http://n8n.adi/mcp/".to_string()),
            vec!["Authorization=secret:N8N_TOKEN".to_string()],
            None,
            vec![],
            vec![],
        )
        .expect("http");
        assert!(matches!(transport, McpTransport::Http { .. }));

        let transport = build_transport(
            None,
            None,
            vec![],
            Some("npx".to_string()),
            vec!["-y".to_string()],
            vec!["KEY=VALUE".to_string()],
        )
        .expect("stdio");
        assert!(matches!(transport, McpTransport::Stdio { .. }));
    }
}
