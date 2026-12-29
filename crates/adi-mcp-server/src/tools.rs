//! v1 ADI MCP tool catalog and grant-enforced execution handlers.
//!
//! Every tool declares explicit OpenAI-required annotations (`readOnlyHint`, `destructiveHint`,
//! `openWorldHint`, `idempotentHint`) and returns both readable `content` text and machine-usable
//! `structuredContent` JSON.

use std::fmt::Write as _;

use adi_agents::store::{Ask, QueueMode};
use adi_agents::{Agents, Launch, LaunchOptions, Marker, RunLifecycle, launcher};
use adi_projects::Projects;
use adi_tasks::{NewTask, TaskPatch, TaskStatus, TaskView, Tasks};
use serde_json::{Value, json};

use crate::error::{Error, Result};
use crate::grant::{Capability, GrantManifest};
use crate::knowledge::KnowledgeClient;
use crate::protocol::{CallToolResult, ToolAnnotations, ToolDefinition};
use crate::turn::{DEFAULT_WAIT_SECS, MAX_WAIT_SECS, TurnOutcome, wait_for_turn};

const READ_ONLY: ToolAnnotations = ToolAnnotations {
    title: None,
    read_only_hint: true,
    destructive_hint: false,
    open_world_hint: false,
    idempotent_hint: true,
};

const WRITE_NON_DESTRUCTIVE: ToolAnnotations = ToolAnnotations {
    title: None,
    read_only_hint: false,
    destructive_hint: false,
    open_world_hint: false,
    idempotent_hint: false,
};

const WRITE_IDEMPOTENT: ToolAnnotations = ToolAnnotations {
    title: None,
    read_only_hint: false,
    destructive_hint: false,
    open_world_hint: false,
    idempotent_hint: true,
};

const AGENT_OPEN_WORLD: ToolAnnotations = ToolAnnotations {
    title: None,
    read_only_hint: false,
    destructive_hint: false,
    open_world_hint: true,
    idempotent_hint: false,
};

const DESTRUCTIVE_IDEMPOTENT: ToolAnnotations = ToolAnnotations {
    title: None,
    read_only_hint: false,
    destructive_hint: true,
    open_world_hint: false,
    idempotent_hint: true,
};

fn output_template(uri: &str) -> Value {
    json!({
        "ui": {
            "resourceUri": uri,
            "visibility": ["model", "app"],
        },
        "openai/outputTemplate": uri,
        "openai/widgetAccessible": true,
    })
}

fn app_accessible() -> Value {
    json!({
        "ui": {
            "visibility": ["model", "app"],
        },
        "openai/widgetAccessible": true,
    })
}

/// Build the list of tools visible to `grant`, filtered strictly by its active capabilities.
#[allow(clippy::too_many_lines)]
#[must_use]
pub fn list_for_grant(grant: &GrantManifest) -> Vec<ToolDefinition> {
    if grant.paused {
        return Vec::new();
    }
    let mut tools = Vec::new();

    if grant.capabilities.contains(&Capability::Status) {
        tools.push(ToolDefinition {
            name: "adi_status".into(),
            title: "ADI Node Status".into(),
            description: "Inspect ADI node health, registered projects, and counts of allowed agents and open tasks.".into(),
            input_schema: json!({
                "type": "object",
                "properties": {},
                "additionalProperties": false
            }),
            annotations: READ_ONLY,
            meta: None,
        });
    }

    if grant.capabilities.contains(&Capability::KnowledgeRead) {
        tools.push(ToolDefinition {
            name: "adi_knowledge_list_bases".into(),
            title: "List Knowledge Bases".into(),
            description: "List knowledge bases permitted for this connection, including note counts and descriptions.".into(),
            input_schema: json!({
                "type": "object",
                "properties": {},
                "additionalProperties": false
            }),
            annotations: READ_ONLY,
            meta: None,
        });
        tools.push(ToolDefinition {
            name: "adi_knowledge_list_notes".into(),
            title: "List Knowledge Notes".into(),
            description: "List notes inside a permitted knowledge base, newest first, optionally filtered by tags.".into(),
            input_schema: json!({
                "type": "object",
                "properties": {
                    "base": { "type": "string", "description": "Knowledge base id (e.g. `project:adi/practices`)." },
                    "tags": {
                        "type": "array",
                        "items": { "type": "string" },
                        "description": "Optional list of tags every returned note must carry."
                    },
                    "limit": { "type": "integer", "minimum": 1, "maximum": 200, "default": 50 }
                },
                "required": ["base"],
                "additionalProperties": false
            }),
            annotations: READ_ONLY,
            meta: None,
        });
        tools.push(ToolDefinition {
            name: "adi_knowledge_search".into(),
            title: "Search Knowledge".into(),
            description: "Search ADI knowledge notes semantically (or by text match) across permitted knowledge bases.".into(),
            input_schema: json!({
                "type": "object",
                "properties": {
                    "query": { "type": "string", "description": "Search query text." },
                    "bases": {
                        "type": "array",
                        "items": { "type": "string" },
                        "description": "Optional list of knowledge base ids to restrict the search to."
                    },
                    "limit": { "type": "integer", "minimum": 1, "maximum": 50, "default": 10 },
                    "text_only": { "type": "boolean", "default": false, "description": "Set true for exact text search instead of semantic embedding search." }
                },
                "required": ["query"],
                "additionalProperties": false
            }),
            annotations: READ_ONLY,
            meta: Some(output_template(crate::widgets::URI_KNOWLEDGE)),
        });
        tools.push(ToolDefinition {
            name: "adi_knowledge_get".into(),
            title: "Get Knowledge Note".into(),
            description: "Read the full body and metadata of one knowledge note by base and note id.".into(),
            input_schema: json!({
                "type": "object",
                "properties": {
                    "base": { "type": "string", "description": "Knowledge base id (e.g. `project:adi/practices`)." },
                    "id": { "type": "string", "description": "Note id." }
                },
                "required": ["base", "id"],
                "additionalProperties": false
            }),
            annotations: READ_ONLY,
            meta: Some(app_accessible()),
        });
    }

    if grant.capabilities.contains(&Capability::KnowledgeRead)
        || grant.capabilities.contains(&Capability::TasksRead)
    {
        // OpenAI ChatGPT Connector / Deep Research conventional search & fetch tools.
        tools.push(ToolDefinition {
            name: "search".into(),
            title: "Search ADI".into(),
            description: "Search across permitted ADI knowledge bases and tasks. Returns canonical ids for use with `fetch`.".into(),
            input_schema: json!({
                "type": "object",
                "properties": {
                    "query": { "type": "string", "description": "Natural-language search query." }
                },
                "required": ["query"],
                "additionalProperties": false
            }),
            annotations: READ_ONLY,
            meta: None,
        });
        tools.push(ToolDefinition {
            name: "fetch".into(),
            title: "Fetch ADI Item".into(),
            description: "Fetch the full contents of an ADI item returned by `search` (`knowledge:<base>:<id>` or `task:<id>`).".into(),
            input_schema: json!({
                "type": "object",
                "properties": {
                    "id": { "type": "string", "description": "Canonical item id returned by `search`." }
                },
                "required": ["id"],
                "additionalProperties": false
            }),
            annotations: READ_ONLY,
            meta: None,
        });
    }

    if grant.capabilities.contains(&Capability::KnowledgeWrite) {
        tools.push(ToolDefinition {
            name: "adi_knowledge_add".into(),
            title: "Add Knowledge Note".into(),
            description:
                "Create a new note in a permitted ADI knowledge base and embed it for search."
                    .into(),
            input_schema: json!({
                "type": "object",
                "properties": {
                    "base": { "type": "string", "description": "Target knowledge base id." },
                    "title": { "type": "string", "description": "Short descriptive title." },
                    "body": { "type": "string", "description": "Markdown body of the note." },
                    "tags": { "type": "array", "items": { "type": "string" } },
                    "source": { "type": "string", "description": "Optional provenance or URL." }
                },
                "required": ["base", "title", "body"],
                "additionalProperties": false
            }),
            annotations: WRITE_NON_DESTRUCTIVE,
            meta: None,
        });
        tools.push(ToolDefinition {
            name: "adi_knowledge_edit".into(),
            title: "Edit Knowledge Note".into(),
            description: "Update an existing note in a permitted ADI knowledge base. Omitted fields remain unchanged.".into(),
            input_schema: json!({
                "type": "object",
                "properties": {
                    "base": { "type": "string" },
                    "id": { "type": "string" },
                    "title": { "type": "string" },
                    "body": { "type": "string" },
                    "tags": { "type": "array", "items": { "type": "string" } },
                    "source": { "type": "string" }
                },
                "required": ["base", "id"],
                "additionalProperties": false
            }),
            annotations: DESTRUCTIVE_IDEMPOTENT,
            meta: None,
        });
    }

    if grant.capabilities.contains(&Capability::TasksRead) {
        tools.push(ToolDefinition {
            name: "adi_tasks_list".into(),
            title: "List Tasks".into(),
            description: "List ADI tasks, optionally filtered by project, status (`open`, `done`, `archived`), tag, or parent task id.".into(),
            input_schema: json!({
                "type": "object",
                "properties": {
                    "project": { "type": "string" },
                    "status": { "type": "string", "enum": ["open", "done", "archived"] },
                    "tag": { "type": "string" },
                    "parent": { "type": "string", "description": "Optional parent task id to list subtasks of." },
                    "limit": { "type": "integer", "minimum": 1, "maximum": 200, "default": 50 }
                },
                "additionalProperties": false
            }),
            annotations: READ_ONLY,
            meta: Some(output_template(crate::widgets::URI_TASKS)),
        });
        tools.push(ToolDefinition {
            name: "adi_tasks_show".into(),
            title: "Show Task".into(),
            description: "Inspect a single ADI task in full, including details, status, assignee, comments, and result.".into(),
            input_schema: json!({
                "type": "object",
                "properties": {
                    "id": { "type": "string", "description": "Task id (e.g. `ADI-12`)." }
                },
                "required": ["id"],
                "additionalProperties": false
            }),
            annotations: READ_ONLY,
            meta: Some(app_accessible()),
        });
        tools.push(ToolDefinition {
            name: "adi_tasks_comments".into(),
            title: "List Task Comments".into(),
            description: "List comments attached to an ADI task in chronological order.".into(),
            input_schema: json!({
                "type": "object",
                "properties": {
                    "id": { "type": "string", "description": "Task id (e.g. `ADI-12`)." }
                },
                "required": ["id"],
                "additionalProperties": false
            }),
            annotations: READ_ONLY,
            meta: Some(app_accessible()),
        });
    }

    if grant.capabilities.contains(&Capability::TasksWrite) {
        tools.push(ToolDefinition {
            name: "adi_tasks_create".into(),
            title: "Create Task".into(),
            description: "Create a new open ADI task in an allowed project.".into(),
            input_schema: json!({
                "type": "object",
                "properties": {
                    "title": { "type": "string" },
                    "details": { "type": "string" },
                    "project": { "type": "string" },
                    "tag": { "type": "string" },
                    "parent": { "type": "string" },
                    "blocked_by": {
                        "type": "array",
                        "items": { "type": "string" },
                        "description": "Optional ids of tasks that block this task."
                    },
                    "assignee": { "type": "string" },
                    "start_at": { "type": "integer", "description": "Optional planned start time (Unix epoch seconds)." },
                    "due_at": { "type": "integer", "description": "Optional planned due / end time (Unix epoch seconds)." }
                },
                "required": ["title"],
                "additionalProperties": false
            }),
            annotations: WRITE_NON_DESTRUCTIVE,
            meta: None,
        });
        tools.push(ToolDefinition {
            name: "adi_tasks_update".into(),
            title: "Update Task".into(),
            description: "Edit mutable fields or status (`open`, `done`, `archived`) of an existing ADI task.".into(),
            input_schema: json!({
                "type": "object",
                "properties": {
                    "id": { "type": "string" },
                    "title": { "type": "string" },
                    "details": { "type": "string" },
                    "status": { "type": "string", "enum": ["open", "done", "archived"] },
                    "tag": { "type": "string" },
                    "assignee": { "type": "string" },
                    "blocked_by": {
                        "type": "array",
                        "items": { "type": "string" },
                        "description": "Replacement list of blocking task ids (pass [] to clear all)."
                    },
                    "start_at": { "type": ["integer", "null"], "description": "Planned start time (Unix epoch seconds); pass null to clear." },
                    "due_at": { "type": ["integer", "null"], "description": "Planned due / end time (Unix epoch seconds); pass null to clear." }
                },
                "required": ["id"],
                "additionalProperties": false
            }),
            annotations: DESTRUCTIVE_IDEMPOTENT,
            meta: Some(app_accessible()),
        });
        tools.push(ToolDefinition {
            name: "adi_tasks_complete".into(),
            title: "Complete Task".into(),
            description: "Mark an ADI task done, optionally attaching a structured JSON result."
                .into(),
            input_schema: json!({
                "type": "object",
                "properties": {
                    "id": { "type": "string" },
                    "result": {
                        "type": "object",
                        "description": "Optional structured completion payload.",
                        "additionalProperties": true
                    }
                },
                "required": ["id"],
                "additionalProperties": false
            }),
            annotations: WRITE_IDEMPOTENT,
            meta: Some(app_accessible()),
        });
        tools.push(ToolDefinition {
            name: "adi_tasks_comment".into(),
            title: "Comment on Task".into(),
            description: "Append a comment to an ADI task (e.g. root-cause analysis or status note).".into(),
            input_schema: json!({
                "type": "object",
                "properties": {
                    "id": { "type": "string", "description": "Task id (e.g. `ADI-12`)." },
                    "body": { "type": "string", "description": "Comment body text (markdown allowed)." },
                    "author": { "type": "string", "description": "Optional author name." }
                },
                "required": ["id", "body"],
                "additionalProperties": false
            }),
            annotations: WRITE_NON_DESTRUCTIVE,
            meta: Some(app_accessible()),
        });
    }

    if grant.capabilities.contains(&Capability::AgentsRead) {
        tools.push(ToolDefinition {
            name: "adi_agents_list".into(),
            title: "List Agents".into(),
            description: "List ADI agents permitted for this connection with their names, descriptions, projects, backends, tags, and active/total run counts. Optionally filter by `project` or `search`.".into(),
            input_schema: json!({
                "type": "object",
                "properties": {
                    "project": { "type": "string", "description": "Optional project id filter." },
                    "search": { "type": "string", "description": "Optional substring filter over agent name, description, project, or tags." },
                    "limit": { "type": "integer", "minimum": 1, "maximum": 500, "default": 200 }
                },
                "additionalProperties": false
            }),
            annotations: READ_ONLY,
            meta: None,
        });
        tools.push(ToolDefinition {
            name: "adi_agent_runs".into(),
            title: "List Agent Runs".into(),
            description: "List recent conversation runs for a permitted ADI agent, or across all permitted agents when `agent` is omitted (returns agent, run_id, state, title, and last activity).".into(),
            input_schema: json!({
                "type": "object",
                "properties": {
                    "agent": { "type": "string", "description": "Optional permitted ADI agent name. Omit to list recent runs across all permitted agents." },
                    "limit": { "type": "integer", "minimum": 1, "maximum": 100, "default": 20 }
                },
                "additionalProperties": false
            }),
            annotations: READ_ONLY,
            meta: None,
        });
        tools.push(ToolDefinition {
            name: "adi_agent_status".into(),
            title: "Get Agent Run Status".into(),
            description: "Check status, recent transcript turns, or pending questions for an agent run. Optionally wait up to 40s for completion.".into(),
            input_schema: json!({
                "type": "object",
                "properties": {
                    "agent": { "type": "string" },
                    "run_id": { "type": "string" },
                    "wait_seconds": { "type": "integer", "minimum": 0, "maximum": 40, "default": 0 },
                    "tail": { "type": "integer", "minimum": 1, "maximum": 30, "default": 6 }
                },
                "required": ["agent", "run_id"],
                "additionalProperties": false
            }),
            annotations: READ_ONLY,
            meta: Some(output_template(crate::widgets::URI_AGENT_RUN)),
        });
    }

    if grant.capabilities.contains(&Capability::AgentsChat) {
        tools.push(ToolDefinition {
            name: "adi_agent_send".into(),
            title: "Message ADI Agent".into(),
            description: "Start a new conversation or reply to an existing run on a permitted ADI agent. Waits up to 40s for a reply; if still running, returns `status: \"running\"` and `run_id` so you can poll with `adi_agent_status`.".into(),
            input_schema: json!({
                "type": "object",
                "properties": {
                    "agent": { "type": "string", "description": "Permitted ADI agent name." },
                    "message": { "type": "string", "description": "Message to send to the agent." },
                    "run_id": { "type": "string", "description": "Existing conversation run_id to continue; omit to start a fresh conversation." },
                    "wait_seconds": { "type": "integer", "minimum": 0, "maximum": 40, "default": 35 }
                },
                "required": ["agent", "message"],
                "additionalProperties": false
            }),
            annotations: AGENT_OPEN_WORLD,
            meta: Some(output_template(crate::widgets::URI_AGENT_RUN)),
        });
        tools.push(ToolDefinition {
            name: "adi_agent_answer".into(),
            title: "Answer Agent Question".into(),
            description:
                "Answer a pending `Ask` question on a permitted ADI agent run and resume execution."
                    .into(),
            input_schema: json!({
                "type": "object",
                "properties": {
                    "agent": { "type": "string" },
                    "run_id": { "type": "string" },
                    "ask_id": { "type": "string", "description": "Optional specific question id." },
                    "replies": {
                        "type": "array",
                        "items": { "type": "string" },
                        "minItems": 1,
                        "description": "One answer string per question posed by the agent."
                    }
                },
                "required": ["agent", "run_id", "replies"],
                "additionalProperties": false
            }),
            annotations: WRITE_NON_DESTRUCTIVE,
            meta: Some(app_accessible()),
        });
    }

    if grant.capabilities.contains(&Capability::AgentsStop) {
        tools.push(ToolDefinition {
            name: "adi_agent_stop".into(),
            title: "Stop Agent Run".into(),
            description: "Stop an active run on a permitted ADI agent.".into(),
            input_schema: json!({
                "type": "object",
                "properties": {
                    "agent": { "type": "string" },
                    "run_id": { "type": "string" }
                },
                "required": ["agent", "run_id"],
                "additionalProperties": false
            }),
            annotations: DESTRUCTIVE_IDEMPOTENT,
            meta: Some(app_accessible()),
        });
    }

    for tool in &mut tools {
        if tool.annotations.title.is_none() {
            tool.annotations.title = Some(tool.title.clone());
        }
    }

    tools
}

/// Shared execution context for handling MCP tool calls against a local ADI installation.
#[derive(Debug)]
pub struct ToolContext<'a> {
    pub agents: &'a Agents,
    pub tasks: &'a Tasks,
    pub projects: &'a Projects,
    pub knowledge: &'a dyn KnowledgeClient,
    pub node_id: &'a str,
}

/// Dispatch one `tools/call` invocation under `grant`.
///
/// Domain/permission errors are translated cleanly into `CallToolResult::err(...)` so `ChatGPT`
/// surfaces clear feedback to the user instead of crashing the MCP session.
#[must_use]
pub fn call_tool(
    ctx: &ToolContext<'_>,
    grant: &GrantManifest,
    name: &str,
    args: &Value,
) -> CallToolResult {
    match dispatch(ctx, grant, name, args) {
        Ok(res) => res,
        Err(e) => CallToolResult::err(e.to_string()),
    }
}

fn dispatch(
    ctx: &ToolContext<'_>,
    grant: &GrantManifest,
    name: &str,
    args: &Value,
) -> Result<CallToolResult> {
    match name {
        "adi_status" => handle_status(ctx, grant),
        "adi_knowledge_list_bases" => handle_knowledge_list_bases(ctx, grant),
        "adi_knowledge_list_notes" => handle_knowledge_list_notes(ctx, grant, args),
        "adi_knowledge_search" => handle_knowledge_search(ctx, grant, args),
        "adi_knowledge_get" => handle_knowledge_get(ctx, grant, args),
        "adi_knowledge_add" => handle_knowledge_add(ctx, grant, args),
        "adi_knowledge_edit" => handle_knowledge_edit(ctx, grant, args),
        "search" => handle_connector_search(ctx, grant, args),
        "fetch" => handle_connector_fetch(ctx, grant, args),
        "adi_tasks_list" => handle_tasks_list(ctx, grant, args),
        "adi_tasks_show" => handle_tasks_show(ctx, grant, args),
        "adi_tasks_comments" => handle_tasks_comments(ctx, grant, args),
        "adi_tasks_create" => handle_tasks_create(ctx, grant, args),
        "adi_tasks_update" => handle_tasks_update(ctx, grant, args),
        "adi_tasks_complete" => handle_tasks_complete(ctx, grant, args),
        "adi_tasks_comment" => handle_tasks_comment(ctx, grant, args),
        "adi_agents_list" => handle_agents_list(ctx, grant, args),
        "adi_agent_runs" => handle_agent_runs(ctx, grant, args),
        "adi_agent_status" => handle_agent_status(ctx, grant, args),
        "adi_agent_send" => handle_agent_send(ctx, grant, args),
        "adi_agent_answer" => handle_agent_answer(ctx, grant, args),
        "adi_agent_stop" => handle_agent_stop(ctx, grant, args),
        other => Err(Error::NotFound(format!("unknown MCP tool `{other}`"))),
    }
}

fn req_str<'a>(args: &'a Value, field: &str) -> Result<&'a str> {
    args.get(field)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| Error::InvalidArguments(format!("`{field}` must be a non-empty string")))
}

fn opt_str<'a>(args: &'a Value, field: &str) -> Option<&'a str> {
    args.get(field)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
}

fn opt_string_vec(args: &Value, field: &str) -> Option<Vec<String>> {
    args.get(field).and_then(Value::as_array).map(|arr| {
        arr.iter()
            .filter_map(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string)
            .collect()
    })
}

fn opt_u64(args: &Value, field: &str, default: u64) -> u64 {
    args.get(field).and_then(Value::as_u64).unwrap_or(default)
}

fn opt_timestamp(args: &Value, field: &str) -> Result<Option<u64>> {
    match args.get(field) {
        None | Some(Value::Null) => Ok(None),
        Some(v) => v.as_u64().map(Some).ok_or_else(|| {
            Error::InvalidArguments(format!("`{field}` must be a Unix timestamp (u64)"))
        }),
    }
}

#[allow(clippy::option_option)]
fn opt_nullable_timestamp(args: &Value, field: &str) -> Result<Option<Option<u64>>> {
    match args.get(field) {
        None => Ok(None),
        Some(Value::Null) => Ok(Some(None)),
        Some(v) => v.as_u64().map(|ts| Some(Some(ts))).ok_or_else(|| {
            Error::InvalidArguments(format!("`{field}` must be a Unix timestamp (u64) or null"))
        }),
    }
}

fn base_id_str(base: &Value) -> Option<String> {
    if let Some(s) = base.get("id").and_then(Value::as_str) {
        return Some(s.to_string());
    }
    let id = base.get("id")?;
    let name = id.get("name").and_then(Value::as_str)?;
    let scope = id.get("scope")?;
    let level = scope.get("level").and_then(Value::as_str)?;
    match level {
        "global" => Some(format!("global/{name}")),
        "project" => scope
            .get("project")
            .and_then(Value::as_str)
            .map(|p| format!("project:{p}/{name}")),
        "agent" => scope
            .get("agent")
            .and_then(Value::as_str)
            .map(|a| format!("agent:{a}/{name}")),
        _ => None,
    }
}

fn handle_status(ctx: &ToolContext<'_>, grant: &GrantManifest) -> Result<CallToolResult> {
    grant.require_capability(Capability::Status)?;
    let projects: Vec<String> = ctx
        .projects
        .list()?
        .into_iter()
        .map(|p| p.id)
        .filter(|id| grant.allowed_projects.allows(id))
        .collect();
    let allowed_agents = ctx
        .agents
        .list()?
        .into_iter()
        .filter(|a| {
            grant.allowed_agents.allows(&a.name)
                && grant.require_project(a.manifest.project.as_deref()).is_ok()
        })
        .count();
    let open_tasks = ctx
        .tasks
        .list(None, None, Some(TaskStatus::Open), None)?
        .into_iter()
        .filter(|t| grant.require_project(t.task.project.as_deref()).is_ok())
        .count();

    let structured = json!({
        "ok": true,
        "node_id": ctx.node_id,
        "grant_label": grant.label,
        "projects": projects,
        "allowed_agents_count": allowed_agents,
        "open_tasks_count": open_tasks,
    });
    let mut summary = format!(
        "ADI node {} is online ({} project(s), {} permitted agent(s), {} open task(s)).",
        ctx.node_id,
        projects.len(),
        allowed_agents,
        open_tasks
    );
    if !projects.is_empty() {
        let _ = write!(summary, "\nProjects: {}", projects.join(", "));
    }
    Ok(CallToolResult::ok(summary, structured))
}

fn handle_knowledge_list_bases(
    ctx: &ToolContext<'_>,
    grant: &GrantManifest,
) -> Result<CallToolResult> {
    grant.require_capability(Capability::KnowledgeRead)?;
    let bases: Vec<Value> = ctx
        .knowledge
        .list_bases()?
        .into_iter()
        .filter(|b| {
            base_id_str(b)
                .as_deref()
                .is_some_and(|id| grant.allowed_knowledge_bases.allows(id))
        })
        .collect();
    let mut summary = format!("Found {} permitted knowledge base(s):", bases.len());
    for b in &bases {
        let id = base_id_str(b).unwrap_or_else(|| "unknown".to_string());
        let count = b
            .get("notes")
            .or_else(|| b.get("count"))
            .or_else(|| b.get("notes_count"))
            .and_then(Value::as_u64);
        let desc = b
            .get("description")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let _ = write!(summary, "\n- {id}");
        if let Some(n) = count {
            let _ = write!(summary, " ({n} notes)");
        }
        if let Some(d) = desc {
            let _ = write!(summary, " — {d}");
        }
    }
    Ok(CallToolResult::ok(summary, json!({ "bases": bases })))
}

fn handle_knowledge_list_notes(
    ctx: &ToolContext<'_>,
    grant: &GrantManifest,
    args: &Value,
) -> Result<CallToolResult> {
    grant.require_capability(Capability::KnowledgeRead)?;
    let base = req_str(args, "base")?;
    grant.require_knowledge_base(base)?;
    let tags = opt_string_vec(args, "tags");
    let limit = usize::try_from(opt_u64(args, "limit", 50).clamp(1, 200)).unwrap_or(50);
    let result = ctx
        .knowledge
        .list_notes(base, tags.as_deref(), Some(limit))?;
    let notes = result
        .get("notes")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let mut summary = format!("Found {} note(s) in `{base}`:", notes.len());
    for note in &notes {
        let id = note.get("id").and_then(Value::as_str).unwrap_or("?");
        let title = note.get("title").and_then(Value::as_str).unwrap_or(id);
        let note_tags: Vec<&str> = note
            .get("tags")
            .and_then(Value::as_array)
            .map(|arr| arr.iter().filter_map(Value::as_str).collect())
            .unwrap_or_default();
        let _ = write!(summary, "\n- {id} — {title}");
        if !note_tags.is_empty() {
            let _ = write!(summary, " [{}]", note_tags.join(", "));
        }
    }
    Ok(CallToolResult::ok(
        summary,
        json!({ "base": base, "notes": notes }),
    ))
}

fn allowed_search_bases(
    ctx: &ToolContext<'_>,
    grant: &GrantManifest,
    requested: Option<Vec<String>>,
) -> Result<Vec<String>> {
    if let Some(bases) = requested
        && !bases.is_empty()
    {
        for base in &bases {
            grant.require_knowledge_base(base)?;
        }
        return Ok(bases);
    }
    let all = ctx.knowledge.list_bases()?;
    let permitted: Vec<String> = all
        .iter()
        .filter_map(base_id_str)
        .filter(|id| grant.allowed_knowledge_bases.allows(id))
        .collect();
    if permitted.is_empty() {
        return Err(Error::Forbidden(
            "no knowledge bases are permitted for this grant".to_string(),
        ));
    }
    Ok(permitted)
}

fn handle_knowledge_search(
    ctx: &ToolContext<'_>,
    grant: &GrantManifest,
    args: &Value,
) -> Result<CallToolResult> {
    grant.require_capability(Capability::KnowledgeRead)?;
    let query = req_str(args, "query")?;
    let limit = usize::try_from(opt_u64(args, "limit", 10).clamp(1, 50)).unwrap_or(10);
    let text_only = args
        .get("text_only")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let bases = allowed_search_bases(ctx, grant, opt_string_vec(args, "bases"))?;
    let result = ctx.knowledge.search(query, &bases, limit, text_only)?;
    let hits = result
        .get("hits")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let semantic = result
        .get("semantic")
        .and_then(Value::as_bool)
        .unwrap_or(!text_only);
    let mut summary = format!(
        "Found {} knowledge note(s) matching `{query}` across {} base(s):",
        hits.len(),
        bases.len()
    );
    for hit in &hits {
        let note = hit.get("note").unwrap_or(hit);
        let id = note.get("id").and_then(Value::as_str).unwrap_or("?");
        let base = note.get("base").and_then(Value::as_str).unwrap_or("?");
        let title = note.get("title").and_then(Value::as_str).unwrap_or(id);
        let body = note.get("body").and_then(Value::as_str).unwrap_or("");
        let snippet: String = body.chars().take(240).collect();
        let _ = write!(summary, "\n- [{base}] {id} — {title}");
        if semantic
            && let Some(score) = hit.get("score").and_then(Value::as_f64)
            && score >= 0.01
        {
            let _ = write!(summary, " ({:.0}%)", score * 100.0);
        }
        if !snippet.trim().is_empty() {
            let _ = write!(summary, "\n  {}", snippet.trim().replace('\n', " "));
        }
    }
    Ok(CallToolResult::ok(summary, result))
}

fn handle_knowledge_get(
    ctx: &ToolContext<'_>,
    grant: &GrantManifest,
    args: &Value,
) -> Result<CallToolResult> {
    grant.require_capability(Capability::KnowledgeRead)?;
    let base = req_str(args, "base")?;
    let id = req_str(args, "id")?;
    grant.require_knowledge_base(base)?;
    let note = ctx.knowledge.get_note(base, id)?;
    let title = note.get("title").and_then(Value::as_str).unwrap_or(id);
    let body = note.get("body").and_then(Value::as_str).unwrap_or("");
    let tags: Vec<&str> = note
        .get("tags")
        .and_then(Value::as_array)
        .map(|arr| arr.iter().filter_map(Value::as_str).collect())
        .unwrap_or_default();
    let mut text = format!("# {title}\nBase: {base} | ID: {id}");
    if !tags.is_empty() {
        let _ = write!(text, " | Tags: {}", tags.join(", "));
    }
    let _ = write!(text, "\n\n{body}");
    Ok(CallToolResult::ok(
        text,
        json!({ "base": base, "note": note }),
    ))
}

fn handle_knowledge_add(
    ctx: &ToolContext<'_>,
    grant: &GrantManifest,
    args: &Value,
) -> Result<CallToolResult> {
    grant.require_capability(Capability::KnowledgeWrite)?;
    let base = req_str(args, "base")?;
    let title = req_str(args, "title")?;
    let body = req_str(args, "body")?;
    grant.require_knowledge_base(base)?;
    let tags = opt_string_vec(args, "tags").unwrap_or_default();
    let source = opt_str(args, "source");
    let saved = ctx.knowledge.add_note(base, title, body, &tags, source)?;
    let note_id = saved
        .get("note")
        .and_then(|n| n.get("id"))
        .and_then(Value::as_str)
        .or_else(|| saved.get("id").and_then(Value::as_str));
    let mut summary = match note_id {
        Some(id) => format!("Saved note `{title}` (id: `{id}`) into `{base}`."),
        None => format!("Saved note `{title}` into `{base}`."),
    };
    if saved.get("embedded").and_then(Value::as_bool) == Some(false) {
        let reason = saved
            .get("embed_error")
            .and_then(Value::as_str)
            .unwrap_or("embedding unavailable");
        let _ = write!(
            summary,
            "\nWarning: note was NOT embedded ({reason}); it will not appear in semantic search until `adi-mono knowledge reembed {base}` is run."
        );
    }
    Ok(CallToolResult::ok(summary, saved))
}

fn handle_knowledge_edit(
    ctx: &ToolContext<'_>,
    grant: &GrantManifest,
    args: &Value,
) -> Result<CallToolResult> {
    grant.require_capability(Capability::KnowledgeWrite)?;
    let base = req_str(args, "base")?;
    let id = req_str(args, "id")?;
    grant.require_knowledge_base(base)?;
    let title = opt_str(args, "title");
    let body = opt_str(args, "body");
    let tags = opt_string_vec(args, "tags");
    let source = opt_str(args, "source");
    let saved = ctx
        .knowledge
        .edit_note(base, id, title, body, tags.as_deref(), source)?;
    let mut summary = format!("Updated note `{id}` in `{base}`.");
    if saved.get("embedded").and_then(Value::as_bool) == Some(false) {
        let reason = saved
            .get("embed_error")
            .and_then(Value::as_str)
            .unwrap_or("embedding unavailable");
        let _ = write!(
            summary,
            "\nWarning: note `{id}` was NOT re-embedded ({reason}); it will not appear in semantic search until `adi-mono knowledge reembed {base}` is run."
        );
    }
    Ok(CallToolResult::ok(summary, saved))
}

fn handle_connector_search(
    ctx: &ToolContext<'_>,
    grant: &GrantManifest,
    args: &Value,
) -> Result<CallToolResult> {
    if grant.paused {
        return Err(Error::Forbidden("this MCP grant is paused".to_string()));
    }
    let can_knowledge = grant.capabilities.contains(&Capability::KnowledgeRead);
    let can_tasks = grant.capabilities.contains(&Capability::TasksRead);
    if !can_knowledge && !can_tasks {
        return Err(Error::Forbidden(
            "grant requires `knowledge:read` or `tasks:read` to use `search`".to_string(),
        ));
    }
    let query = req_str(args, "query")?;
    let app_host = crate::service::app_host();
    let mut results = Vec::new();

    if can_knowledge
        && let Ok(bases) = allowed_search_bases(ctx, grant, None)
        && let Ok(found) = ctx.knowledge.search(query, &bases, 8, false)
        && let Some(hits) = found.get("hits").and_then(Value::as_array)
    {
        for hit in hits {
            let note = hit.get("note").unwrap_or(hit);
            let id = note.get("id").and_then(Value::as_str).unwrap_or_default();
            let base = note.get("base").and_then(Value::as_str).unwrap_or_default();
            let title = note.get("title").and_then(Value::as_str).unwrap_or(id);
            let body = note.get("body").and_then(Value::as_str).unwrap_or("");
            let snippet: String = body.chars().take(240).collect();
            results.push(json!({
                "id": format!("knowledge:{base}:{id}"),
                "title": title,
                "text": snippet,
                "url": format!("http://{app_host}/knowledge?base={base}&note={id}"),
            }));
        }
    }

    if can_tasks && let Ok(views) = ctx.tasks.list(None, None, None, None) {
        let needle = query.to_lowercase();
        for view in views {
            if grant.require_project(view.task.project.as_deref()).is_err() {
                continue;
            }
            let matches = view.task.title.to_lowercase().contains(&needle)
                || view
                    .task
                    .details
                    .as_deref()
                    .is_some_and(|d| d.to_lowercase().contains(&needle));
            if matches {
                results.push(json!({
                    "id": format!("task:{}", view.task.id),
                    "title": format!("{}: {}", view.task.id, view.task.title),
                    "text": view.task.details.unwrap_or_default(),
                    "url": format!("http://{app_host}/tasks/{}", view.task.id),
                }));
                if results.len() >= 15 {
                    break;
                }
            }
        }
    }

    let payload = json!({ "results": results });
    Ok(CallToolResult::ok(
        serde_json::to_string(&payload).unwrap_or_default(),
        payload,
    ))
}

fn handle_connector_fetch(
    ctx: &ToolContext<'_>,
    grant: &GrantManifest,
    args: &Value,
) -> Result<CallToolResult> {
    let raw_id = req_str(args, "id")?;
    let app_host = crate::service::app_host();
    if let Some(rest) = raw_id.strip_prefix("knowledge:") {
        grant.require_capability(Capability::KnowledgeRead)?;
        let (base, note_id) = rest.rsplit_once(':').ok_or_else(|| {
            Error::InvalidArguments("expected `knowledge:<base>:<note_id>`".to_string())
        })?;
        grant.require_knowledge_base(base)?;
        let note = ctx.knowledge.get_note(base, note_id)?;
        let title = note.get("title").and_then(Value::as_str).unwrap_or(note_id);
        let body = note.get("body").and_then(Value::as_str).unwrap_or("");
        let doc = json!({
            "id": raw_id,
            "title": title,
            "text": body,
            "url": format!("http://{app_host}/knowledge?base={base}&note={note_id}"),
            "metadata": { "kind": "knowledge", "base": base, "note_id": note_id },
        });
        return Ok(CallToolResult::ok(
            serde_json::to_string(&doc).unwrap_or_default(),
            doc,
        ));
    }
    if let Some(task_id) = raw_id.strip_prefix("task:") {
        grant.require_capability(Capability::TasksRead)?;
        let view = ctx.tasks.get(task_id)?;
        grant.require_project(view.task.project.as_deref())?;
        let doc = json!({
            "id": raw_id,
            "title": format!("{}: {}", view.task.id, view.task.title),
            "text": view.task.details.clone().unwrap_or_default(),
            "url": format!("http://{app_host}/tasks/{}", view.task.id),
            "metadata": task_json(&view),
        });
        return Ok(CallToolResult::ok(
            serde_json::to_string(&doc).unwrap_or_default(),
            doc,
        ));
    }
    Err(Error::InvalidArguments(
        "id must start with `knowledge:` or `task:`".to_string(),
    ))
}

fn task_json(view: &TaskView) -> Value {
    json!({
        "id": view.task.id,
        "title": view.task.title,
        "details": view.task.details,
        "status": view.task.status,
        "effective": view.effective,
        "project": view.task.project,
        "tag": view.task.tag,
        "parent": view.task.parent,
        "blocked_by": view.task.blocked_by,
        "blocks": view.blocks,
        "assignee": view.task.assignee,
        "children_total": view.children_total,
        "children_open": view.children_open,
        "blocked_by_open": view.blocked_by_open,
        "result": view.task.result,
        "created_at": view.task.created_at,
        "updated_at": view.task.updated_at,
        "start_at": view.task.start_at,
        "due_at": view.task.due_at,
    })
}

fn parse_status(raw: &str) -> Result<TaskStatus> {
    match raw {
        "open" => Ok(TaskStatus::Open),
        "done" => Ok(TaskStatus::Done),
        "archived" => Ok(TaskStatus::Archived),
        other => Err(Error::InvalidArguments(format!(
            "invalid status `{other}` (expected `open`, `done`, or `archived`)"
        ))),
    }
}

fn handle_tasks_list(
    ctx: &ToolContext<'_>,
    grant: &GrantManifest,
    args: &Value,
) -> Result<CallToolResult> {
    grant.require_capability(Capability::TasksRead)?;
    let project = opt_str(args, "project");
    if let Some(p) = project {
        grant.require_project(Some(p))?;
    } else if matches!(grant.allowed_projects, crate::grant::ScopeList::None) {
        grant.require_project(None)?;
    }
    let status = opt_str(args, "status").map(parse_status).transpose()?;
    let tag = opt_str(args, "tag");
    let parent = opt_str(args, "parent");
    let limit = usize::try_from(opt_u64(args, "limit", 50).clamp(1, 200)).unwrap_or(50);

    let mut views = ctx.tasks.list(
        project.map(ToString::to_string),
        tag.map(ToString::to_string),
        status,
        None,
    )?;
    views.sort_by(TaskView::order);
    let matched: Vec<&TaskView> = views
        .iter()
        .filter(|v| grant.require_project(v.task.project.as_deref()).is_ok())
        .filter(|v| parent.is_none_or(|p| v.task.parent.as_deref() == Some(p)))
        .take(limit)
        .collect();
    let filtered: Vec<Value> = matched.iter().map(|v| task_json(v)).collect();

    let mut summary = format!("Returned {} task(s):", matched.len());
    for v in &matched {
        let _ = write!(
            summary,
            "\n- {} [{:?}] {}",
            v.task.id, v.effective, v.task.title
        );
        let mut meta = Vec::new();
        if let Some(p) = &v.task.project {
            meta.push(format!("project={p}"));
        }
        if let Some(t) = &v.task.tag {
            meta.push(format!("tag={t}"));
        }
        if let Some(a) = &v.task.assignee {
            meta.push(format!("assignee={a}"));
        }
        if v.children_total > 0 {
            meta.push(format!(
                "subtasks={}/{} open",
                v.children_open, v.children_total
            ));
        }
        if !v.task.blocked_by.is_empty() {
            meta.push(format!("blocked_by={}", v.task.blocked_by.join(",")));
        }
        if !meta.is_empty() {
            let _ = write!(summary, " ({})", meta.join(", "));
        }
    }
    Ok(CallToolResult::ok(summary, json!({ "tasks": filtered })))
}

fn handle_tasks_show(
    ctx: &ToolContext<'_>,
    grant: &GrantManifest,
    args: &Value,
) -> Result<CallToolResult> {
    grant.require_capability(Capability::TasksRead)?;
    let id = req_str(args, "id")?;
    let view = ctx.tasks.get(id)?;
    grant.require_project(view.task.project.as_deref())?;
    let mut summary = format!(
        "# {}: {}\nStatus: {:?} (effective: {:?})",
        view.task.id, view.task.title, view.task.status, view.effective
    );
    if let Some(p) = &view.task.project {
        let _ = write!(summary, " | Project: {p}");
    }
    if let Some(t) = &view.task.tag {
        let _ = write!(summary, " | Tag: {t}");
    }
    if let Some(a) = &view.task.assignee {
        let _ = write!(summary, " | Assignee: {a}");
    }
    if let Some(parent) = &view.task.parent {
        let _ = write!(summary, " | Parent: {parent}");
    }
    if view.children_total > 0 {
        let _ = write!(
            summary,
            " | Subtasks: {}/{} open",
            view.children_open, view.children_total
        );
    }
    if !view.task.blocked_by.is_empty() {
        let _ = write!(
            summary,
            " | Blocked by: {} ({}/{} open)",
            view.task.blocked_by.join(", "),
            view.blocked_by_open,
            view.task.blocked_by.len()
        );
    }
    if !view.blocks.is_empty() {
        let _ = write!(summary, " | Blocks: {}", view.blocks.join(", "));
    }
    if let Some(details) = view
        .task
        .details
        .as_deref()
        .filter(|d| !d.trim().is_empty())
    {
        let _ = write!(summary, "\n\n{details}");
    }
    if let Some(res) = &view.task.result {
        let _ = write!(
            summary,
            "\n\nResult:\n{}",
            serde_json::to_string_pretty(res).unwrap_or_else(|_| res.to_string())
        );
    }
    let comments = ctx.tasks.list_comments(id)?;
    if !comments.is_empty() {
        let _ = write!(summary, "\n\nComments ({}):", comments.len());
        for c in &comments {
            let who = c.author.as_deref().unwrap_or("anonymous");
            let _ = write!(summary, "\n- [{}] {}: {}", c.id, who, c.body);
        }
    }
    Ok(CallToolResult::ok(
        summary,
        json!({ "task": task_json(&view), "comments": comments }),
    ))
}

fn handle_tasks_comments(
    ctx: &ToolContext<'_>,
    grant: &GrantManifest,
    args: &Value,
) -> Result<CallToolResult> {
    grant.require_capability(Capability::TasksRead)?;
    let id = req_str(args, "id")?;
    let view = ctx.tasks.get(id)?;
    grant.require_project(view.task.project.as_deref())?;
    let comments = ctx.tasks.list_comments(id)?;
    let summary = if comments.is_empty() {
        format!("No comments on task `{id}`.")
    } else {
        let mut s = format!("{} comment(s) on task `{id}`:", comments.len());
        for c in &comments {
            let who = c.author.as_deref().unwrap_or("anonymous");
            let _ = write!(s, "\n- [{}] {}: {}", c.id, who, c.body);
        }
        s
    };
    Ok(CallToolResult::ok(
        summary,
        json!({ "id": id, "comments": comments }),
    ))
}

fn handle_tasks_comment(
    ctx: &ToolContext<'_>,
    grant: &GrantManifest,
    args: &Value,
) -> Result<CallToolResult> {
    grant.require_capability(Capability::TasksWrite)?;
    let id = req_str(args, "id")?;
    let body = req_str(args, "body")?;
    let author = opt_str(args, "author").map(ToString::to_string);
    let view = ctx.tasks.get(id)?;
    grant.require_project(view.task.project.as_deref())?;
    let comment = ctx.tasks.add_comment(id, body.to_string(), author)?;
    let summary = format!("Added comment `{}` to task `{id}`.", comment.id);
    Ok(CallToolResult::ok(summary, json!({ "comment": comment })))
}

fn handle_tasks_create(
    ctx: &ToolContext<'_>,
    grant: &GrantManifest,
    args: &Value,
) -> Result<CallToolResult> {
    grant.require_capability(Capability::TasksWrite)?;
    let title = req_str(args, "title")?;
    let project = opt_str(args, "project");
    let parent = opt_str(args, "parent");
    let effective_project = if let Some(parent_id) = parent {
        let parent_view = ctx.tasks.get(parent_id)?;
        grant.require_project(parent_view.task.project.as_deref())?;
        project
            .map(ToString::to_string)
            .or_else(|| parent_view.task.project.clone())
    } else {
        project.map(ToString::to_string)
    };
    grant.require_project(effective_project.as_deref())?;
    let blocked_by: Vec<String> = args
        .get("blocked_by")
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(Value::as_str)
                .map(ToString::to_string)
                .collect()
        })
        .unwrap_or_default();
    let created = ctx.tasks.create_full(NewTask {
        title: title.to_string(),
        details: opt_str(args, "details").map(ToString::to_string),
        project: effective_project,
        tag: opt_str(args, "tag").map(ToString::to_string),
        parent: parent.map(ToString::to_string),
        blocked_by,
        assignee: opt_str(args, "assignee").map(ToString::to_string),
        start_at: opt_timestamp(args, "start_at")?,
        due_at: opt_timestamp(args, "due_at")?,
        ..NewTask::default()
    })?;
    let summary = format!("Created task {}: {}", created.task.id, created.task.title);
    Ok(CallToolResult::ok(
        summary,
        json!({ "task": task_json(&created) }),
    ))
}

fn handle_tasks_update(
    ctx: &ToolContext<'_>,
    grant: &GrantManifest,
    args: &Value,
) -> Result<CallToolResult> {
    grant.require_capability(Capability::TasksWrite)?;
    let id = req_str(args, "id")?;
    let existing = ctx.tasks.get(id)?;
    grant.require_project(existing.task.project.as_deref())?;
    let blocked_by: Option<Vec<String>> = match args.get("blocked_by") {
        None | Some(Value::Null) => None,
        Some(Value::Array(items)) => Some(
            items
                .iter()
                .filter_map(Value::as_str)
                .map(ToString::to_string)
                .collect(),
        ),
        Some(_) => {
            return Err(Error::InvalidArguments(
                "`blocked_by` must be an array of task ids".to_string(),
            ));
        }
    };
    let start_at = opt_nullable_timestamp(args, "start_at")?;
    let due_at = opt_nullable_timestamp(args, "due_at")?;
    let patch = TaskPatch {
        title: opt_str(args, "title").map(ToString::to_string),
        details: opt_str(args, "details").map(ToString::to_string),
        tag: opt_str(args, "tag").map(ToString::to_string),
        assignee: opt_str(args, "assignee").map(ToString::to_string),
        cwd: None,
        parent: None,
        blocked_by,
        start_at,
        due_at,
    };
    let status = opt_str(args, "status").map(parse_status).transpose()?;
    let mut updated = if patch.title.is_some()
        || patch.details.is_some()
        || patch.tag.is_some()
        || patch.assignee.is_some()
        || patch.blocked_by.is_some()
        || patch.start_at.is_some()
        || patch.due_at.is_some()
    {
        ctx.tasks.update(id, patch)?
    } else {
        existing
    };
    if let Some(next_status) = status {
        updated = match next_status {
            TaskStatus::Open => ctx.tasks.reopen(id)?,
            TaskStatus::Done => ctx.tasks.complete(id, None)?,
            TaskStatus::Archived => ctx.tasks.archive(id, false)?,
        };
    }
    let summary = format!("Updated task {}: {}", updated.task.id, updated.task.title);
    Ok(CallToolResult::ok(
        summary,
        json!({ "task": task_json(&updated) }),
    ))
}

fn handle_tasks_complete(
    ctx: &ToolContext<'_>,
    grant: &GrantManifest,
    args: &Value,
) -> Result<CallToolResult> {
    grant.require_capability(Capability::TasksWrite)?;
    let id = req_str(args, "id")?;
    let existing = ctx.tasks.get(id)?;
    grant.require_project(existing.task.project.as_deref())?;
    let result = args.get("result").cloned();
    let done = ctx.tasks.complete(id, result)?;
    let summary = format!("Completed task {}: {}", done.task.id, done.task.title);
    Ok(CallToolResult::ok(
        summary,
        json!({ "task": task_json(&done) }),
    ))
}

fn format_ask_text(ask: &Ask) -> String {
    let mut out = format!("Ask ID: {}", ask.id);
    if !ask.note.trim().is_empty() {
        let _ = write!(out, "\nContext: {}", ask.note.trim());
    }
    for (idx, q) in ask.questions.iter().enumerate() {
        let _ = write!(out, "\n{}. {}", idx + 1, q.question);
        if !q.options.is_empty() {
            let labels: Vec<&str> = q.options.iter().map(|o| o.label.as_str()).collect();
            let _ = write!(out, " [options: {}]", labels.join(" | "));
        }
    }
    out
}

fn extract_agent_description(args: &adi_agents::RawAgentArguments) -> Option<String> {
    for key in ["description", "system_prompt", "append_system_prompt"] {
        if let Some(raw) = args.get(key).and_then(Value::as_str) {
            let first = raw
                .lines()
                .map(str::trim)
                .find(|line| !line.is_empty())
                .unwrap_or("");
            if !first.is_empty() {
                let mut truncated: String = first.chars().take(180).collect();
                if first.chars().count() > 180 {
                    truncated.push('…');
                }
                return Some(truncated);
            }
        }
    }
    None
}

struct AgentRow {
    name: String,
    description: Option<String>,
    project: Option<String>,
    backend: Option<String>,
    tags: Vec<String>,
    starred: bool,
    active: usize,
    total_runs: usize,
}

fn handle_agents_list(
    ctx: &ToolContext<'_>,
    grant: &GrantManifest,
    args: &Value,
) -> Result<CallToolResult> {
    grant.require_capability(Capability::AgentsRead)?;
    let project_filter = opt_str(args, "project");
    if let Some(p) = project_filter {
        grant.require_project(Some(p))?;
    } else if matches!(grant.allowed_projects, crate::grant::ScopeList::None) {
        grant.require_project(None)?;
    }
    let search_filter = opt_str(args, "search").map(str::to_lowercase);
    let limit = usize::try_from(opt_u64(args, "limit", 200).clamp(1, 500)).unwrap_or(200);

    let mut rows: Vec<AgentRow> = ctx
        .agents
        .list()?
        .into_iter()
        .filter(|a| {
            grant.allowed_agents.allows(&a.name)
                && grant.require_project(a.manifest.project.as_deref()).is_ok()
        })
        .filter(|a| project_filter.is_none_or(|p| a.manifest.project.as_deref() == Some(p)))
        .map(|a| {
            let description = extract_agent_description(&a.manifest.arguments);
            (a, description)
        })
        .filter(|(a, description)| {
            search_filter.as_deref().is_none_or(|q| {
                a.name.to_lowercase().contains(q)
                    || description
                        .as_deref()
                        .is_some_and(|d| d.to_lowercase().contains(q))
                    || a.manifest
                        .project
                        .as_deref()
                        .is_some_and(|p| p.to_lowercase().contains(q))
                    || a.manifest.tags.iter().any(|t| t.to_lowercase().contains(q))
            })
        })
        .map(|(a, description)| {
            let runs = ctx.agents.runs(&a);
            let active = runs
                .iter()
                .filter(|r| r.state == RunLifecycle::Running)
                .count();
            let backend = a.manifest.backend.as_ref().map(ToString::to_string);
            AgentRow {
                name: a.name,
                description,
                project: a.manifest.project,
                backend,
                tags: a.manifest.tags,
                starred: a.manifest.starred,
                active,
                total_runs: runs.len(),
            }
        })
        .collect();

    // Sort active agents first, then starred, then alphabetical.
    rows.sort_by(|a, b| {
        b.active
            .cmp(&a.active)
            .then_with(|| b.starred.cmp(&a.starred))
            .then_with(|| a.name.cmp(&b.name))
    });
    let total = rows.len();
    rows.truncate(limit);

    let mut summary = format!("Found {total} permitted ADI agent(s):");
    let mut agents = Vec::with_capacity(rows.len());
    for row in rows {
        let _ = write!(summary, "\n- {}", row.name);
        let mut details = Vec::new();
        if row.active > 0 {
            details.push(format!("active={}", row.active));
        }
        details.push(format!("runs={}", row.total_runs));
        if let Some(p) = &row.project {
            details.push(format!("project={p}"));
        }
        if let Some(b) = &row.backend {
            details.push(format!("backend={b}"));
        }
        if !row.tags.is_empty() {
            details.push(format!("tags={}", row.tags.join(",")));
        }
        let _ = write!(summary, " ({})", details.join(", "));
        if let Some(desc) = &row.description {
            let _ = write!(summary, " — {desc}");
        }
        agents.push(json!({
            "name": row.name,
            "description": row.description,
            "project": row.project,
            "backend": row.backend,
            "tags": row.tags,
            "starred": row.starred,
            "active_runs": row.active,
            "total_runs": row.total_runs,
        }));
    }
    if total > agents.len() {
        let _ = write!(
            summary,
            "\n…showing {} of {total}. Pass `project` or `search` to narrow.",
            agents.len()
        );
    }
    Ok(CallToolResult::ok(
        summary,
        json!({ "total": total, "agents": agents }),
    ))
}

fn handle_agent_runs(
    ctx: &ToolContext<'_>,
    grant: &GrantManifest,
    args: &Value,
) -> Result<CallToolResult> {
    grant.require_capability(Capability::AgentsRead)?;
    let limit = usize::try_from(opt_u64(args, "limit", 20).clamp(1, 100)).unwrap_or(20);

    if let Some(agent_name) = opt_str(args, "agent") {
        grant.require_agent(agent_name)?;
        let agent = ctx
            .agents
            .get(agent_name)?
            .ok_or_else(|| Error::NotFound(format!("agent `{agent_name}` not found")))?;
        grant.require_project(agent.manifest.project.as_deref())?;
        let mut runs = ctx.agents.runs(&agent);
        runs.sort_by(|a, b| b.last_activity.cmp(&a.last_activity));
        let total = runs.len();
        runs.truncate(limit);

        let mut summary = format!(
            "Agent `{agent_name}` has {total} run(s) (showing {}):",
            runs.len()
        );
        let mut out = Vec::with_capacity(runs.len());
        for r in runs {
            let state = format!("{:?}", r.state).to_lowercase();
            let label = r
                .title
                .as_deref()
                .filter(|t| !t.trim().is_empty())
                .unwrap_or(r.message.as_str());
            let short_label: String = label.trim().chars().take(100).collect();
            let _ = write!(
                summary,
                "\n- {} [{}] {}",
                r.run_id,
                state,
                short_label.replace('\n', " ")
            );
            out.push(json!({
                "agent": agent_name,
                "run_id": r.run_id,
                "state": state,
                "title": r.title,
                "message": r.message,
                "started_at": r.started_at,
                "last_activity": r.last_activity,
            }));
        }
        return Ok(CallToolResult::ok(
            summary,
            json!({ "agent": agent_name, "total": total, "runs": out }),
        ));
    }

    // No `agent` filter provided: aggregate recent runs across all permitted agents.
    let mut all_runs = Vec::new();
    for agent in ctx.agents.list()? {
        if !grant.allowed_agents.allows(&agent.name)
            || grant
                .require_project(agent.manifest.project.as_deref())
                .is_err()
        {
            continue;
        }
        for r in ctx.agents.runs(&agent) {
            all_runs.push((agent.name.clone(), r));
        }
    }
    all_runs.sort_by(|a, b| b.1.last_activity.cmp(&a.1.last_activity));
    let total = all_runs.len();
    all_runs.truncate(limit);

    let mut summary = format!(
        "Found {total} run(s) across permitted agents (showing {}):",
        all_runs.len()
    );
    let mut out = Vec::with_capacity(all_runs.len());
    for (agent_name, r) in all_runs {
        let state = format!("{:?}", r.state).to_lowercase();
        let label = r
            .title
            .as_deref()
            .filter(|t| !t.trim().is_empty())
            .unwrap_or(r.message.as_str());
        let short_label: String = label.trim().chars().take(100).collect();
        let _ = write!(
            summary,
            "\n- [{agent_name}] {} [{}] {}",
            r.run_id,
            state,
            short_label.replace('\n', " ")
        );
        out.push(json!({
            "agent": agent_name,
            "run_id": r.run_id,
            "state": state,
            "title": r.title,
            "message": r.message,
            "started_at": r.started_at,
            "last_activity": r.last_activity,
        }));
    }
    Ok(CallToolResult::ok(
        summary,
        json!({ "total": total, "runs": out }),
    ))
}

fn handle_agent_status(
    ctx: &ToolContext<'_>,
    grant: &GrantManifest,
    args: &Value,
) -> Result<CallToolResult> {
    grant.require_capability(Capability::AgentsRead)?;
    let agent_name = req_str(args, "agent")?;
    let run_id = req_str(args, "run_id")?;
    grant.require_agent(agent_name)?;

    let wait_secs = opt_u64(args, "wait_seconds", 0).min(MAX_WAIT_SECS);
    let tail = usize::try_from(opt_u64(args, "tail", 6).clamp(1, 30)).unwrap_or(6);

    let agent = ctx
        .agents
        .get(agent_name)?
        .ok_or_else(|| Error::NotFound(format!("agent `{agent_name}` not found")))?;
    grant.require_project(agent.manifest.project.as_deref())?;

    if wait_secs > 0 {
        // Optional short long-poll until a non-running state or pending question appears.
        let started = std::time::Instant::now();
        let budget = std::time::Duration::from_secs(wait_secs);
        while started.elapsed() < budget {
            if ctx.agents.pending_question(agent_name, run_id).is_some() {
                break;
            }
            let is_running = ctx
                .agents
                .runs(&agent)
                .into_iter()
                .find(|r| r.run_id == run_id)
                .is_some_and(|r| r.state == RunLifecycle::Running);
            if !is_running {
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(500));
        }
    }

    let state = ctx
        .agents
        .runs(&agent)
        .into_iter()
        .find(|r| r.run_id == run_id)
        .map(|r| format!("{:?}", r.state).to_lowercase())
        .ok_or_else(|| Error::NotFound(format!("run `{run_id}` not found on `{agent_name}`")))?;

    let pending_question = ctx.agents.pending_question(agent_name, run_id);
    let turns = ctx.agents.transcript(&agent, run_id);
    let start = turns.len().saturating_sub(tail);
    let recent: Vec<Value> = turns[start..]
        .iter()
        .map(|t| {
            json!({
                "role": t.role,
                "text": t.text,
                "at": t.at,
                "pending": t.pending,
            })
        })
        .collect();

    let status = if pending_question.is_some() {
        "needs_input"
    } else {
        state.as_str()
    };
    let mut summary = format!("Agent `{agent_name}` | Run `{run_id}` | Status: `{status}`");
    if let Some(ask) = &pending_question {
        let _ = write!(
            summary,
            "\n\nPending question (answer with `adi_agent_answer`):\n{}",
            format_ask_text(ask)
        );
    }
    if !recent.is_empty() {
        summary.push_str("\n\nRecent turns:");
        for t in &turns[start..] {
            let role = if t.pending {
                format!("{} (streaming)", t.role)
            } else {
                t.role.clone()
            };
            let _ = write!(summary, "\n[{role}]: {}", t.text.trim());
        }
    }

    Ok(CallToolResult::ok(
        summary,
        json!({
            "agent": agent_name,
            "run_id": run_id,
            "status": status,
            "pending_question": pending_question,
            "recent_turns": recent,
        }),
    ))
}

fn handle_agent_send(
    ctx: &ToolContext<'_>,
    grant: &GrantManifest,
    args: &Value,
) -> Result<CallToolResult> {
    grant.require_capability(Capability::AgentsChat)?;
    let agent_name = req_str(args, "agent")?;
    let message = req_str(args, "message")?;
    grant.require_agent(agent_name)?;
    let agent = ctx
        .agents
        .get(agent_name)?
        .ok_or_else(|| Error::NotFound(format!("agent `{agent_name}` not found")))?;
    grant.require_project(agent.manifest.project.as_deref())?;

    let wait_secs = opt_u64(args, "wait_seconds", DEFAULT_WAIT_SECS).min(MAX_WAIT_SECS);
    let from = Marker::From {
        node: grant.client.clone(),
        user: if grant.label.is_empty() {
            "mcp-client".to_string()
        } else {
            grant.label.clone()
        },
    };
    let since_ms = adi_agents::store::now_ms();

    let run_id = if let Some(existing) = opt_str(args, "run_id") {
        ctx.agents.reply_as(
            agent_name,
            existing,
            message,
            &[],
            std::slice::from_ref(&from),
            QueueMode::Asap,
        )?;
        existing.to_string()
    } else {
        let launch = ctx.agents.launch(
            agent_name,
            message,
            &LaunchOptions {
                markers: std::slice::from_ref(&from),
                launched_by: Some(launcher::AUTOMATION),
                ..LaunchOptions::default()
            },
        )?;
        match launch {
            Launch::Process { run_id, .. } => run_id,
            Launch::Pty { .. } => {
                return Err(Error::InvalidArguments(format!(
                    "agent `{agent_name}` uses an interactive PTY backend and cannot be driven over MCP"
                )));
            }
        }
    };

    match wait_for_turn(
        ctx.agents, agent_name, &run_id, since_ms, message, wait_secs,
    ) {
        TurnOutcome::Completed { reply, at } => Ok(CallToolResult::ok(
            format!("[{agent_name} · run_id={run_id}]\n\n{reply}"),
            json!({
                "status": "completed",
                "agent": agent_name,
                "run_id": run_id,
                "reply": reply,
                "at": at,
            }),
        )),
        TurnOutcome::NeedsInput { ask } => Ok(CallToolResult::ok(
            format!(
                "Agent `{agent_name}` (run_id=`{run_id}`) paused to ask:\n{}\n\nCall `adi_agent_answer` with the user's reply.",
                format_ask_text(&ask)
            ),
            json!({
                "status": "needs_input",
                "agent": agent_name,
                "run_id": run_id,
                "question": ask,
            }),
        )),
        TurnOutcome::Running {
            state,
            latest_assistant_text,
        } => {
            let mut text = format!(
                "Agent `{agent_name}` (run_id=`{run_id}`) is still working after {wait_secs}s. Call `adi_agent_status` with `agent=\"{agent_name}\"` and `run_id=\"{run_id}\"` to check progress or retrieve the final reply."
            );
            if let Some(partial) = latest_assistant_text
                .as_deref()
                .filter(|s| !s.trim().is_empty())
            {
                let _ = write!(text, "\n\nLatest progress:\n{}", partial.trim());
            }
            Ok(CallToolResult::ok(
                text,
                json!({
                    "status": "running",
                    "lifecycle": state.map(|s| format!("{s:?}").to_lowercase()),
                    "agent": agent_name,
                    "run_id": run_id,
                    "latest_assistant_text": latest_assistant_text,
                }),
            ))
        }
    }
}

fn handle_agent_answer(
    ctx: &ToolContext<'_>,
    grant: &GrantManifest,
    args: &Value,
) -> Result<CallToolResult> {
    grant.require_capability(Capability::AgentsChat)?;
    let agent_name = req_str(args, "agent")?;
    let run_id = req_str(args, "run_id")?;
    grant.require_agent(agent_name)?;
    let agent = ctx
        .agents
        .get(agent_name)?
        .ok_or_else(|| Error::NotFound(format!("agent `{agent_name}` not found")))?;
    grant.require_project(agent.manifest.project.as_deref())?;
    let ask_id = opt_str(args, "ask_id");
    let replies = opt_string_vec(args, "replies").unwrap_or_default();
    if replies.is_empty() {
        return Err(Error::InvalidArguments(
            "`replies` must contain at least one answer".to_string(),
        ));
    }
    ctx.agents.answer(agent_name, run_id, ask_id, &replies)?;
    Ok(CallToolResult::ok(
        format!("Delivered answer to `{agent_name}` run `{run_id}`."),
        json!({
            "status": "answered",
            "agent": agent_name,
            "run_id": run_id,
        }),
    ))
}

fn handle_agent_stop(
    ctx: &ToolContext<'_>,
    grant: &GrantManifest,
    args: &Value,
) -> Result<CallToolResult> {
    grant.require_capability(Capability::AgentsStop)?;
    let agent_name = req_str(args, "agent")?;
    let run_id = req_str(args, "run_id")?;
    grant.require_agent(agent_name)?;
    let agent = ctx
        .agents
        .get(agent_name)?
        .ok_or_else(|| Error::NotFound(format!("agent `{agent_name}` not found")))?;
    grant.require_project(agent.manifest.project.as_deref())?;
    let stopped = ctx.agents.stop_run(agent_name, run_id)?;
    Ok(CallToolResult::ok(
        if stopped {
            format!("Stopped run `{run_id}` on `{agent_name}`.")
        } else {
            format!("Run `{run_id}` on `{agent_name}` was already stopped.")
        },
        json!({
            "stopped": stopped,
            "agent": agent_name,
            "run_id": run_id,
        }),
    ))
}
