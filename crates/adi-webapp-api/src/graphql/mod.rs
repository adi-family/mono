//! GraphQL API surface over the shared ADI stores (`async-graphql`).
//!
//! Exposed at `/api/graphql` by `adi-app` alongside the existing REST endpoints.
//! Resolvers delegate directly to the same store operations as [`crate::handlers`],
//! running blocking disk I/O via `tokio::task::spawn_blocking`.

mod agents;
mod knowledge;

use std::fmt;
use std::time::Instant;

use adi_agents::Agents;
use adi_events::Events;
use adi_knowledge::KnowledgeStore;
use adi_projects::Projects;
use adi_tasks::{NewTask as StoreNewTask, TaskPatch, Tasks};
use async_graphql::{
    Context, EmptySubscription, Error as GqlError, InputObject, Json, MergedObject, Object,
    Request as GqlRequest, Schema, SimpleObject, Variables,
    http::GraphiQLSource,
    parser::{parse_query, types as ast},
};
use serde::de::DeserializeOwned;

use crate::handlers::{
    FleetSender, Response, error, ok_json, projects_state, task_comments_state,
    task_conversations_state, task_detail_state, tasks_state,
};
use crate::types::{
    Project as ProjectDto, TaskActivityDto, TaskCommentDto, TaskConversationDto, TaskDetailState,
    TaskRow,
};

pub use agents::{
    AgentGql, AgentsMutation, AgentsQuery, AgentsStateGql, ChatSummaryGql, ConversationGql,
    ConversationPageGql, ConversationViewInput, MessageGql, SendMessageInput,
    StartConversationInput, StartedConversationGql,
};
pub use knowledge::{
    AddKnowledgeNoteInput, CreateKnowledgeBaseInput, EditKnowledgeNoteInput, KnowledgeBaseGql,
    KnowledgeHitGql, KnowledgeMutation, KnowledgeNoteGql, KnowledgeNotesGql, KnowledgeProviderGql,
    KnowledgeQuery, KnowledgeReembedGql, KnowledgeResultsGql, KnowledgeSavedGql, KnowledgeStateGql,
    SearchKnowledgeInput,
};

/// Compiled GraphQL schema for the ADI app.
pub type AppSchema = Schema<QueryRoot, MutationRoot, EmptySubscription>;

/// Root GraphQL query combining all domains.
#[derive(Debug, Default, MergedObject)]
pub struct QueryRoot(CoreQuery, KnowledgeQuery, AgentsQuery);

/// Root GraphQL mutation combining all domains.
#[derive(Debug, Default, MergedObject)]
pub struct MutationRoot(CoreMutation, KnowledgeMutation, AgentsMutation);

/// Shared runtime stores and metadata injected into every GraphQL resolver.
#[derive(Clone)]
pub struct GraphqlContext {
    pub service: &'static str,
    pub version: &'static str,
    pub start: Instant,
    pub projects: Projects,
    pub tasks: Tasks,
    pub agents: Agents,
    pub events: Events,
    pub knowledge: KnowledgeStore,
}

impl fmt::Debug for GraphqlContext {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("GraphqlContext")
            .field("service", &self.service)
            .field("version", &self.version)
            .field("start", &self.start)
            .finish_non_exhaustive()
    }
}

/// Optional per-request mesh caller metadata forwarded to handlers that enforce sender attribution.
#[derive(Debug, Clone)]
pub struct GraphqlCaller {
    pub petname: String,
    pub nickname: String,
    pub user: String,
    pub user_scope: Option<String>,
}

impl GraphqlCaller {
    #[must_use]
    pub fn as_fleet_sender(&self) -> FleetSender<'_> {
        FleetSender {
            petname: &self.petname,
            nickname: &self.nickname,
            user: &self.user,
        }
    }
}

/// Build the live GraphQL schema backed by the given runtime context.
#[must_use]
pub fn build_schema(ctx: GraphqlContext) -> AppSchema {
    Schema::build(
        QueryRoot::default(),
        MutationRoot::default(),
        EmptySubscription,
    )
    .data(ctx)
    .limit_depth(16)
    .finish()
}

/// Export the GraphQL Schema Definition Language (SDL) without opening any stores.
#[must_use]
pub fn schema_sdl() -> String {
    Schema::build(
        QueryRoot::default(),
        MutationRoot::default(),
        EmptySubscription,
    )
    .finish()
    .sdl()
}

/// Render the GraphiQL IDE HTML pointing at `endpoint` (e.g. `"/api/graphql"`).
#[must_use]
pub fn graphiql_html(endpoint: &str) -> String {
    GraphiQLSource::build().endpoint(endpoint).finish()
}

/// Cadence hint for live WebSocket subscriptions watching a read-only GraphQL query.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LiveQueryCadence {
    /// Active streaming conversation snapshots (1s cadence).
    Fast,
    /// Lists and metadata that change on user/agent actions (3s cadence).
    Slow,
}

/// Classify a `POST /api/graphql` request body for `/api/ws` subscriptions.
///
/// Returns `None` for invalid JSON, invalid GraphQL syntax, or any document containing a
/// mutation or subscription (mutations must never be watched).
#[must_use]
pub fn classify_live_query(body: &[u8]) -> Option<LiveQueryCadence> {
    let payload: serde_json::Value = serde_json::from_slice(body).ok()?;
    let query = payload.get("query")?.as_str()?;
    let op_name = payload
        .get("operationName")
        .and_then(serde_json::Value::as_str);
    let doc = parse_query(query).ok()?;

    let mut saw_query = false;
    let mut is_fast = false;
    match &doc.operations {
        ast::DocumentOperations::Single(op) => {
            if op.node.ty != ast::OperationType::Query {
                return None;
            }
            saw_query = true;
            is_fast = selection_is_fast(&op.node.selection_set.node);
        }
        ast::DocumentOperations::Multiple(ops) => {
            for (name, op) in ops {
                if let Some(target) = op_name
                    && name.as_str() != target
                {
                    continue;
                }
                if op.node.ty != ast::OperationType::Query {
                    return None;
                }
                saw_query = true;
                if selection_is_fast(&op.node.selection_set.node) {
                    is_fast = true;
                }
            }
        }
    }

    if !saw_query {
        return None;
    }
    Some(if is_fast {
        LiveQueryCadence::Fast
    } else {
        LiveQueryCadence::Slow
    })
}

/// Extract the top-level query field names from a GraphQL JSON request body, for live WS ACL
/// gating. Returns `None` if the body is invalid or contains a non-query operation.
#[must_use]
pub fn query_field_names(body: &[u8]) -> Option<Vec<String>> {
    let payload: serde_json::Value = serde_json::from_slice(body).ok()?;
    let query = payload.get("query")?.as_str()?;
    let op_name = payload
        .get("operationName")
        .and_then(serde_json::Value::as_str);
    let doc = parse_query(query).ok()?;
    let mut fields = Vec::new();
    match &doc.operations {
        ast::DocumentOperations::Single(op) => {
            if op.node.ty != ast::OperationType::Query {
                return None;
            }
            collect_selection_fields(&op.node.selection_set.node, &mut fields);
        }
        ast::DocumentOperations::Multiple(ops) => {
            for (name, op) in ops {
                if let Some(target) = op_name
                    && name.as_str() != target
                {
                    continue;
                }
                if op.node.ty != ast::OperationType::Query {
                    return None;
                }
                collect_selection_fields(&op.node.selection_set.node, &mut fields);
            }
        }
    }
    (!fields.is_empty()).then_some(fields)
}

fn collect_selection_fields(set: &ast::SelectionSet, out: &mut Vec<String>) {
    for item in &set.items {
        if let ast::Selection::Field(field) = &item.node {
            let name = field.node.name.node.as_str();
            if !name.starts_with("__") {
                out.push(name.to_string());
            }
        }
    }
}

fn selection_is_fast(set: &ast::SelectionSet) -> bool {
    set.items.iter().any(|item| match &item.node {
        ast::Selection::Field(field) => field.node.name.node.as_str() == "conversation",
        _ => false,
    })
}

/// Execute a `POST /api/graphql` JSON request body against `schema`.
pub async fn execute_http(
    schema: &AppSchema,
    body: &[u8],
    caller: Option<GraphqlCaller>,
) -> Response {
    let mut request: GqlRequest = match serde_json::from_slice(body) {
        Ok(req) => req,
        Err(e) => return error(400, &format!("invalid GraphQL request body: {e}")),
    };
    if let Some(caller) = caller {
        request = request.data(caller);
    }
    let response = schema.execute(request).await;
    ok_json(&response)
}

/// Refuse a GraphQL document that a GET may not carry: anything but queries.
///
/// A browser sends a GET without asking the server first, and one opened from a link in another
/// app tells [`crate::origin::check`] nothing about where it came from, so a mutation would run on
/// a single click. `operationName` does not matter: a document that holds a mutation is refused
/// whole. One that does not parse is let through, because the executor explains what is wrong
/// with it and runs nothing.
#[must_use]
pub fn refuse_over_get(query: &str) -> Option<Response> {
    let doc = parse_query(query).ok()?;
    doc.operations
        .iter()
        .any(|(_, op)| op.node.ty != ast::OperationType::Query)
        .then(|| {
            error(
                405,
                "GET /api/graphql only runs queries — send a mutation as POST /api/graphql",
            )
        })
}

/// Execute a `GET /api/graphql?query=...` request against `schema`.
pub async fn execute_get_query(
    schema: &AppSchema,
    query: &str,
    variables: Option<&str>,
    operation_name: Option<&str>,
    caller: Option<GraphqlCaller>,
) -> Response {
    if let Some(refusal) = refuse_over_get(query) {
        return refusal;
    }
    let mut request = GqlRequest::new(query);
    if let Some(raw_vars) = variables
        && !raw_vars.trim().is_empty()
    {
        match serde_json::from_str::<serde_json::Value>(raw_vars) {
            Ok(value) => request = request.variables(Variables::from_json(value)),
            Err(e) => return error(400, &format!("invalid GraphQL variables: {e}")),
        }
    }
    if let Some(op) = operation_name
        && !op.trim().is_empty()
    {
        request = request.operation_name(op);
    }
    if let Some(caller) = caller {
        request = request.data(caller);
    }
    let response = schema.execute(request).await;
    ok_json(&response)
}

pub(crate) fn app_ctx<'a>(ctx: &'a Context<'_>) -> async_graphql::Result<&'a GraphqlContext> {
    ctx.data::<GraphqlContext>()
        .map_err(|_| GqlError::new("GraphQL context is not configured"))
}

pub(crate) fn caller_opt(ctx: &Context<'_>) -> Option<GraphqlCaller> {
    ctx.data_opt::<GraphqlCaller>().cloned()
}

/// Enforce the ACL requirement for one GraphQL query/mutation field before running the resolver.
pub(crate) fn require_acl(
    ctx: &Context<'_>,
    is_mutation: bool,
    field: &str,
    resource: Option<&str>,
) -> async_graphql::Result<()> {
    let caller = caller_opt(ctx);
    let Some(caller) = caller else {
        return Ok(());
    };
    let app = app_ctx(ctx)?;
    let acl =
        crate::handlers::resolve_caller_acl(app.projects.config(), Some(caller.as_fleet_sender()));
    let req = adi_acl::graphql_requirement(
        is_mutation,
        field,
        resource
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string),
    );
    req.check(&acl).map_err(GqlError::new)
}

pub(crate) async fn run_blocking<T, E, F>(work: F) -> async_graphql::Result<T>
where
    T: Send + 'static,
    E: fmt::Display + Send + 'static,
    F: FnOnce() -> Result<T, E> + Send + 'static,
{
    tokio::task::spawn_blocking(work)
        .await
        .map_err(|e| GqlError::new(format!("blocking task failed: {e}")))?
        .map_err(|e| GqlError::new(e.to_string()))
}

/// Unwrap a REST handler [`Response`] into a typed DTO or a human-readable error message.
pub(crate) fn decode_handler<T: DeserializeOwned>(resp: Response) -> Result<T, String> {
    if resp.status >= 400 {
        let msg = serde_json::from_str::<serde_json::Value>(&resp.body)
            .ok()
            .and_then(|v| {
                v.get("error")
                    .and_then(serde_json::Value::as_str)
                    .map(str::to_owned)
            })
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| format!("request failed with status {}", resp.status));
        return Err(msg);
    }
    serde_json::from_str(&resp.body).map_err(|e| format!("decoding handler response: {e}"))
}

/// Unwrap a REST handler [`Response`] that only signals success or error.
pub(crate) fn decode_handler_ok(resp: Response) -> Result<bool, String> {
    if resp.status >= 400 {
        let msg = serde_json::from_str::<serde_json::Value>(&resp.body)
            .ok()
            .and_then(|v| {
                v.get("error")
                    .and_then(serde_json::Value::as_str)
                    .map(str::to_owned)
            })
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| format!("request failed with status {}", resp.status));
        return Err(msg);
    }
    Ok(true)
}

// MARK: Core Output types

/// Service liveness and identity.
#[derive(Debug, Clone, SimpleObject)]
#[graphql(name = "Health")]
pub struct HealthGql {
    pub ok: bool,
    pub service: String,
    pub version: String,
    pub uptime_secs: u64,
}

/// A registered ADI project.
#[derive(Debug, Clone, SimpleObject)]
#[graphql(name = "Project")]
pub struct ProjectGql {
    pub id: String,
    pub name: String,
    pub description: Option<String>,
    pub parent: Option<String>,
    pub created_at: u64,
    pub archived_at: Option<u64>,
}

impl From<ProjectDto> for ProjectGql {
    fn from(p: ProjectDto) -> Self {
        Self {
            id: p.id,
            name: p.name,
            description: p.description,
            parent: p.parent,
            created_at: p.created_at,
            archived_at: p.archived_at,
        }
    }
}

/// A task row in the task tree.
#[derive(Debug, Clone, SimpleObject)]
#[graphql(name = "Task")]
pub struct TaskGql {
    pub id: String,
    pub title: String,
    pub details: Option<String>,
    pub status: String,
    pub effective: String,
    pub project: Option<String>,
    pub cwd: Option<String>,
    pub parent: Option<String>,
    pub tag: Option<String>,
    pub assignee: Option<String>,
    pub children_total: usize,
    pub children_open: usize,
    pub created_at: u64,
    pub updated_at: u64,
    pub input: Option<Json<serde_json::Value>>,
    pub output_schema: Option<Json<serde_json::Value>>,
    pub result: Option<Json<serde_json::Value>>,
    pub give_up_reason: Option<String>,
    pub workflow_run: Option<String>,
}

impl From<TaskRow> for TaskGql {
    fn from(t: TaskRow) -> Self {
        Self {
            id: t.id,
            title: t.title,
            details: t.details,
            status: t.status,
            effective: t.effective,
            project: t.project,
            cwd: t.cwd,
            parent: t.parent,
            tag: t.tag,
            assignee: t.assignee,
            children_total: t.children_total,
            children_open: t.children_open,
            created_at: t.created_at,
            updated_at: t.updated_at,
            input: t.input.map(Json),
            output_schema: t.output_schema.map(Json),
            result: t.result.map(Json),
            give_up_reason: t.give_up_reason,
            workflow_run: t.workflow_run,
        }
    }
}

/// Linked conversation count for one task.
#[derive(Debug, Clone, SimpleObject)]
#[graphql(name = "TaskConversationCount")]
pub struct TaskConversationCountGql {
    pub task_id: String,
    pub count: usize,
}

/// An agent conversation linked to a task.
#[derive(Debug, Clone, SimpleObject)]
#[graphql(name = "TaskConversation")]
pub struct TaskConversationGql {
    pub agent: String,
    pub run_id: String,
    pub title: String,
    pub preview: String,
    pub turn_count: usize,
    pub last_activity: u64,
    pub running: bool,
}

impl From<TaskConversationDto> for TaskConversationGql {
    fn from(c: TaskConversationDto) -> Self {
        Self {
            agent: c.agent,
            run_id: c.run_id,
            title: c.title,
            preview: c.preview,
            turn_count: c.turn_count,
            last_activity: c.last_activity,
            running: c.running,
        }
    }
}

/// An entry in a task's activity timeline.
#[derive(Debug, Clone, SimpleObject)]
#[graphql(name = "TaskActivity")]
pub struct TaskActivityGql {
    pub kind: String,
    pub what: String,
    pub at: u64,
    pub related_task_id: Option<String>,
    pub agent: Option<String>,
    pub run_id: Option<String>,
}

impl From<TaskActivityDto> for TaskActivityGql {
    fn from(a: TaskActivityDto) -> Self {
        Self {
            kind: a.kind,
            what: a.what,
            at: a.at,
            related_task_id: a.related_task_id,
            agent: a.agent,
            run_id: a.run_id,
        }
    }
}

/// One comment attached to a task.
#[derive(Debug, Clone, SimpleObject)]
#[graphql(name = "TaskComment")]
pub struct TaskCommentGql {
    pub id: String,
    pub task_id: String,
    pub author: Option<String>,
    pub body: String,
    pub created_at: u64,
}

impl From<TaskCommentDto> for TaskCommentGql {
    fn from(c: TaskCommentDto) -> Self {
        Self {
            id: c.id,
            task_id: c.task_id,
            author: c.author,
            body: c.body,
            created_at: c.created_at,
        }
    }
}

/// Linked conversations, comments, and activity timeline for one task.
#[derive(Debug, Clone, SimpleObject)]
#[graphql(name = "TaskDetail")]
pub struct TaskDetailGql {
    pub id: String,
    pub conversations: Vec<TaskConversationGql>,
    pub activity: Vec<TaskActivityGql>,
    pub comments: Vec<TaskCommentGql>,
}

impl From<TaskDetailState> for TaskDetailGql {
    fn from(d: TaskDetailState) -> Self {
        Self {
            id: d.id,
            conversations: d
                .conversations
                .into_iter()
                .map(TaskConversationGql::from)
                .collect(),
            activity: d.activity.into_iter().map(TaskActivityGql::from).collect(),
            comments: d.comments.into_iter().map(TaskCommentGql::from).collect(),
        }
    }
}

// MARK: Core Input types

/// Input for creating a project.
#[derive(Debug, InputObject)]
pub struct CreateProjectInput {
    pub name: String,
    pub description: Option<String>,
    pub parent: Option<String>,
}

/// Input for creating a task.
#[derive(Debug, InputObject)]
pub struct CreateTaskInput {
    pub title: String,
    pub details: Option<String>,
    pub project: Option<String>,
    pub tag: Option<String>,
    pub parent: Option<String>,
    pub cwd: Option<String>,
    pub assignee: Option<String>,
}

/// Input for editing mutable fields of an existing task.
#[derive(Debug, InputObject)]
pub struct UpdateTaskInput {
    pub id: String,
    pub title: Option<String>,
    pub details: Option<String>,
    pub tag: Option<String>,
    pub assignee: Option<String>,
    pub cwd: Option<String>,
    pub parent: Option<String>,
}

// MARK: Core Query

/// Core GraphQL queries (health, projects, tasks).
#[derive(Debug, Default)]
pub struct CoreQuery;

#[Object]
impl CoreQuery {
    /// Service health and uptime.
    async fn health(&self, ctx: &Context<'_>) -> async_graphql::Result<HealthGql> {
        let app = app_ctx(ctx)?;
        Ok(HealthGql {
            ok: true,
            service: app.service.to_string(),
            version: app.version.to_string(),
            uptime_secs: app.start.elapsed().as_secs(),
        })
    }

    /// All registered projects.
    async fn projects(&self, ctx: &Context<'_>) -> async_graphql::Result<Vec<ProjectGql>> {
        require_acl(ctx, false, "projects", None)?;
        let store = app_ctx(ctx)?.projects.clone();
        let state = run_blocking(move || projects_state(&store)).await?;
        Ok(state.projects.into_iter().map(ProjectGql::from).collect())
    }

    /// Look up a single project by id.
    async fn project(
        &self,
        ctx: &Context<'_>,
        id: String,
    ) -> async_graphql::Result<Option<ProjectGql>> {
        require_acl(ctx, false, "project", Some(&id))?;
        let store = app_ctx(ctx)?.projects.clone();
        let id = id.trim().to_string();
        let state = run_blocking(move || projects_state(&store)).await?;
        Ok(state
            .projects
            .into_iter()
            .find(|p| p.id == id)
            .map(ProjectGql::from))
    }

    /// The full task tree as a flat list ordered by task number.
    async fn tasks(&self, ctx: &Context<'_>) -> async_graphql::Result<Vec<TaskGql>> {
        require_acl(ctx, false, "tasks", None)?;
        let store = app_ctx(ctx)?.tasks.clone();
        let state = run_blocking(move || tasks_state(&store)).await?;
        Ok(state.tasks.into_iter().map(TaskGql::from).collect())
    }

    /// Look up a single task by id.
    async fn task(&self, ctx: &Context<'_>, id: String) -> async_graphql::Result<Option<TaskGql>> {
        require_acl(ctx, false, "task", None)?;
        let store = app_ctx(ctx)?.tasks.clone();
        let id = id.trim().to_string();
        let state = run_blocking(move || tasks_state(&store)).await?;
        Ok(state
            .tasks
            .into_iter()
            .find(|t| t.id == id)
            .map(TaskGql::from))
    }

    /// Count of linked agent conversations per task id.
    async fn task_conversations(
        &self,
        ctx: &Context<'_>,
    ) -> async_graphql::Result<Vec<TaskConversationCountGql>> {
        require_acl(ctx, false, "taskConversations", None)?;
        let app = app_ctx(ctx)?;
        let tasks = app.tasks.clone();
        let agents = app.agents.clone();
        let state = run_blocking(move || task_conversations_state(&tasks, &agents)).await?;
        let mut counts: Vec<TaskConversationCountGql> = state
            .counts
            .into_iter()
            .map(|(task_id, count)| TaskConversationCountGql { task_id, count })
            .collect();
        counts.sort_by(|a, b| a.task_id.cmp(&b.task_id));
        Ok(counts)
    }

    /// Linked conversations and activity timeline for one task.
    async fn task_detail(
        &self,
        ctx: &Context<'_>,
        id: String,
    ) -> async_graphql::Result<TaskDetailGql> {
        require_acl(ctx, false, "taskDetail", None)?;
        let trimmed = id.trim().to_string();
        if trimmed.is_empty() {
            return Err(GqlError::new("task id is required"));
        }
        let app = app_ctx(ctx)?;
        let tasks = app.tasks.clone();
        let agents = app.agents.clone();
        let events = app.events.clone();
        let state =
            run_blocking(move || task_detail_state(&tasks, &agents, &events, &trimmed)).await?;
        Ok(TaskDetailGql::from(state))
    }

    /// Comments attached to one task in chronological order.
    async fn task_comments(
        &self,
        ctx: &Context<'_>,
        id: String,
    ) -> async_graphql::Result<Vec<TaskCommentGql>> {
        require_acl(ctx, false, "taskComments", None)?;
        let trimmed = id.trim().to_string();
        if trimmed.is_empty() {
            return Err(GqlError::new("task id is required"));
        }
        let store = app_ctx(ctx)?.tasks.clone();
        let state = run_blocking(move || task_comments_state(&store, &trimmed)).await?;
        Ok(state
            .comments
            .into_iter()
            .map(TaskCommentGql::from)
            .collect())
    }
}

// MARK: Core Mutation

/// Core GraphQL mutations (projects, tasks).
#[derive(Debug, Default)]
pub struct CoreMutation;

#[Object]
impl CoreMutation {
    /// Register a new project and return the refreshed project list.
    async fn create_project(
        &self,
        ctx: &Context<'_>,
        input: CreateProjectInput,
    ) -> async_graphql::Result<Vec<ProjectGql>> {
        require_acl(ctx, true, "createProject", Some(&input.name))?;
        if input.name.trim().is_empty() {
            return Err(GqlError::new("project name is required"));
        }
        let store = app_ctx(ctx)?.projects.clone();
        let state = run_blocking(move || {
            store.create(input.name.trim(), input.description, input.parent)?;
            projects_state(&store)
        })
        .await?;
        Ok(state.projects.into_iter().map(ProjectGql::from).collect())
    }

    /// Archive a project and return the refreshed project list.
    async fn archive_project(
        &self,
        ctx: &Context<'_>,
        id: String,
    ) -> async_graphql::Result<Vec<ProjectGql>> {
        require_acl(ctx, true, "archiveProject", Some(&id))?;
        let id = id.trim().to_string();
        if id.is_empty() {
            return Err(GqlError::new("project id is required"));
        }
        let store = app_ctx(ctx)?.projects.clone();
        let state = run_blocking(move || {
            store.archive(&id)?;
            projects_state(&store)
        })
        .await?;
        Ok(state.projects.into_iter().map(ProjectGql::from).collect())
    }

    /// Restore an archived project and return the refreshed project list.
    async fn unarchive_project(
        &self,
        ctx: &Context<'_>,
        id: String,
    ) -> async_graphql::Result<Vec<ProjectGql>> {
        require_acl(ctx, true, "unarchiveProject", Some(&id))?;
        let id = id.trim().to_string();
        if id.is_empty() {
            return Err(GqlError::new("project id is required"));
        }
        let store = app_ctx(ctx)?.projects.clone();
        let state = run_blocking(move || {
            store.unarchive(&id)?;
            projects_state(&store)
        })
        .await?;
        Ok(state.projects.into_iter().map(ProjectGql::from).collect())
    }

    /// Permanently delete a project and return the refreshed project list.
    async fn remove_project(
        &self,
        ctx: &Context<'_>,
        id: String,
    ) -> async_graphql::Result<Vec<ProjectGql>> {
        require_acl(ctx, true, "removeProject", Some(&id))?;
        let id = id.trim().to_string();
        if id.is_empty() {
            return Err(GqlError::new("project id is required"));
        }
        let store = app_ctx(ctx)?.projects.clone();
        let state = run_blocking(move || {
            store.remove(&id)?;
            projects_state(&store)
        })
        .await?;
        Ok(state.projects.into_iter().map(ProjectGql::from).collect())
    }

    /// Create a task and return the refreshed task tree.
    async fn create_task(
        &self,
        ctx: &Context<'_>,
        input: CreateTaskInput,
    ) -> async_graphql::Result<Vec<TaskGql>> {
        require_acl(ctx, true, "createTask", input.project.as_deref())?;
        if input.title.trim().is_empty() {
            return Err(GqlError::new("task title is required"));
        }
        let store = app_ctx(ctx)?.tasks.clone();
        let state = run_blocking(move || {
            store.create_full(StoreNewTask {
                title: input.title.trim().to_string(),
                details: input.details,
                project: input.project,
                tag: input.tag,
                parent: input.parent,
                cwd: input.cwd,
                assignee: input.assignee,
                ..StoreNewTask::default()
            })?;
            tasks_state(&store)
        })
        .await?;
        Ok(state.tasks.into_iter().map(TaskGql::from).collect())
    }

    /// Edit mutable fields of a task and return the refreshed task tree.
    async fn update_task(
        &self,
        ctx: &Context<'_>,
        input: UpdateTaskInput,
    ) -> async_graphql::Result<Vec<TaskGql>> {
        require_acl(ctx, true, "updateTask", None)?;
        let id = input.id.trim().to_string();
        if id.is_empty() {
            return Err(GqlError::new("task id is required"));
        }
        let store = app_ctx(ctx)?.tasks.clone();
        let state = run_blocking(move || {
            store.update(
                &id,
                TaskPatch {
                    title: input.title,
                    details: input.details,
                    tag: input.tag,
                    assignee: input.assignee,
                    cwd: input.cwd,
                    parent: input.parent,
                },
            )?;
            tasks_state(&store)
        })
        .await?;
        Ok(state.tasks.into_iter().map(TaskGql::from).collect())
    }

    /// Archive a task (and optionally its open descendants) and return the refreshed task tree.
    async fn archive_task(
        &self,
        ctx: &Context<'_>,
        id: String,
        cascade: Option<bool>,
    ) -> async_graphql::Result<Vec<TaskGql>> {
        require_acl(ctx, true, "archiveTask", None)?;
        let cascade = cascade.unwrap_or(false);
        let id = id.trim().to_string();
        if id.is_empty() {
            return Err(GqlError::new("task id is required"));
        }
        let store = app_ctx(ctx)?.tasks.clone();
        let state = run_blocking(move || {
            store.archive(&id, cascade)?;
            tasks_state(&store)
        })
        .await?;
        Ok(state.tasks.into_iter().map(TaskGql::from).collect())
    }

    /// Reopen a done or archived task and return the refreshed task tree.
    async fn reopen_task(
        &self,
        ctx: &Context<'_>,
        id: String,
    ) -> async_graphql::Result<Vec<TaskGql>> {
        require_acl(ctx, true, "reopenTask", None)?;
        let id = id.trim().to_string();
        if id.is_empty() {
            return Err(GqlError::new("task id is required"));
        }
        let store = app_ctx(ctx)?.tasks.clone();
        let state = run_blocking(move || {
            store.reopen(&id)?;
            tasks_state(&store)
        })
        .await?;
        Ok(state.tasks.into_iter().map(TaskGql::from).collect())
    }

    /// Permanently delete a task (reparenting direct children) and return the refreshed task tree.
    async fn delete_task(
        &self,
        ctx: &Context<'_>,
        id: String,
    ) -> async_graphql::Result<Vec<TaskGql>> {
        require_acl(ctx, true, "deleteTask", None)?;
        let id = id.trim().to_string();
        if id.is_empty() {
            return Err(GqlError::new("task id is required"));
        }
        let store = app_ctx(ctx)?.tasks.clone();
        let state = run_blocking(move || {
            store.delete(&id)?;
            tasks_state(&store)
        })
        .await?;
        Ok(state.tasks.into_iter().map(TaskGql::from).collect())
    }

    /// Complete a task with an optional structured result and return the refreshed task tree.
    async fn complete_task(
        &self,
        ctx: &Context<'_>,
        id: String,
        result: Option<Json<serde_json::Value>>,
    ) -> async_graphql::Result<Vec<TaskGql>> {
        require_acl(ctx, true, "completeTask", None)?;
        let id = id.trim().to_string();
        if id.is_empty() {
            return Err(GqlError::new("task id is required"));
        }
        let store = app_ctx(ctx)?.tasks.clone();
        let state = run_blocking(move || {
            store.complete(&id, result.map(|Json(v)| v))?;
            tasks_state(&store)
        })
        .await?;
        Ok(state.tasks.into_iter().map(TaskGql::from).collect())
    }

    /// Record a give-up reason on a task and return the refreshed task tree.
    async fn give_up_task(
        &self,
        ctx: &Context<'_>,
        id: String,
        reason: String,
    ) -> async_graphql::Result<Vec<TaskGql>> {
        require_acl(ctx, true, "giveUpTask", None)?;
        let id = id.trim().to_string();
        let reason = reason.trim().to_string();
        if id.is_empty() || reason.is_empty() {
            return Err(GqlError::new("task id and reason are required"));
        }
        let store = app_ctx(ctx)?.tasks.clone();
        let state = run_blocking(move || {
            store.give_up(&id, &reason)?;
            tasks_state(&store)
        })
        .await?;
        Ok(state.tasks.into_iter().map(TaskGql::from).collect())
    }

    /// Append a comment to a task and return the task's refreshed comments list.
    async fn add_task_comment(
        &self,
        ctx: &Context<'_>,
        id: String,
        body: String,
        author: Option<String>,
    ) -> async_graphql::Result<Vec<TaskCommentGql>> {
        require_acl(ctx, true, "addTaskComment", None)?;
        let id = id.trim().to_string();
        if id.is_empty() || body.trim().is_empty() {
            return Err(GqlError::new("task id and comment body are required"));
        }
        let default_author = caller_opt(ctx).and_then(|c| {
            let candidate = if !c.user.trim().is_empty() {
                c.user
            } else if !c.nickname.trim().is_empty() {
                c.nickname
            } else {
                c.petname
            };
            let trimmed = candidate.trim().to_string();
            (!trimmed.is_empty()).then_some(trimmed)
        });
        let resolved_author = author
            .and_then(|a| {
                let trimmed = a.trim().to_string();
                (!trimmed.is_empty()).then_some(trimmed)
            })
            .or(default_author);
        let store = app_ctx(ctx)?.tasks.clone();
        let state = run_blocking(move || {
            store.add_comment(&id, body, resolved_author)?;
            task_comments_state(&store, &id)
        })
        .await?;
        Ok(state
            .comments
            .into_iter()
            .map(TaskCommentGql::from)
            .collect())
    }

    /// Remove a comment from a task and return the task's refreshed comments list.
    async fn delete_task_comment(
        &self,
        ctx: &Context<'_>,
        id: String,
        comment_id: String,
    ) -> async_graphql::Result<Vec<TaskCommentGql>> {
        require_acl(ctx, true, "deleteTaskComment", None)?;
        let id = id.trim().to_string();
        let comment_id = comment_id.trim().to_string();
        if id.is_empty() || comment_id.is_empty() {
            return Err(GqlError::new("task id and comment id are required"));
        }
        let store = app_ctx(ctx)?.tasks.clone();
        let state = run_blocking(move || {
            store.delete_comment(&id, &comment_id)?;
            task_comments_state(&store, &id)
        })
        .await?;
        Ok(state
            .comments
            .into_iter()
            .map(TaskCommentGql::from)
            .collect())
    }
}

#[cfg(test)]
pub(crate) mod test_support {
    use super::*;
    use adi_config::Config;

    pub fn test_schema() -> (tempfile::TempDir, AppSchema) {
        let dir = tempfile::tempdir().expect("tempdir");
        let config = Config::with_root(dir.path().to_path_buf());
        let ctx = GraphqlContext {
            service: "adi-app-test",
            version: "0.0.0-test",
            start: Instant::now(),
            projects: Projects::with_config(config.clone()),
            tasks: Tasks::with_config(config.clone()),
            agents: Agents::with_config(config.clone()),
            events: Events::with_config(config.clone()),
            knowledge: KnowledgeStore::with_config(config),
        };
        (dir, build_schema(ctx))
    }
}

#[cfg(test)]
mod tests {
    use super::test_support::test_schema;
    use super::*;

    #[test]
    fn sdl_contains_core_and_extended_types() {
        let sdl = schema_sdl();
        for expected in [
            "type QueryRoot",
            "type MutationRoot",
            "type Health",
            "type Project",
            "type Task",
            "type TaskComment",
            "type TaskDetail",
            "type KnowledgeBase",
            "type KnowledgeNote",
            "type Agent",
            "type Conversation",
            "type Message",
            "createTask",
            "createKnowledgeBase",
            "sendMessage",
        ] {
            assert!(sdl.contains(expected), "SDL missing `{expected}`");
        }
        assert!(
            !sdl.contains("type ActiveThread"),
            "SDL should not define ActiveThread; activeThreads must return Conversation"
        );
    }

    #[tokio::test]
    async fn health_query_returns_service_metadata() {
        let (_dir, schema) = test_schema();
        let resp = execute_http(
            &schema,
            br#"{"query":"{ health { ok service version uptimeSecs } }"}"#,
            None,
        )
        .await;
        assert_eq!(resp.status, 200);
        let json: serde_json::Value = serde_json::from_str(&resp.body).expect("json");
        assert!(json.get("errors").is_none());
        assert_eq!(json["data"]["health"]["ok"], true);
        assert_eq!(json["data"]["health"]["service"], "adi-app-test");
        assert_eq!(json["data"]["health"]["version"], "0.0.0-test");
    }

    #[tokio::test]
    async fn task_lifecycle_mutations_and_queries_roundtrip() {
        let (_dir, schema) = test_schema();

        let create = execute_http(
            &schema,
            br#"{"query":"mutation { createTask(input: { title: \"Ship GraphQL\" }) { id title status effective } }"}"#,
            None,
        )
        .await;
        assert_eq!(create.status, 200);
        let created: serde_json::Value = serde_json::from_str(&create.body).expect("json");
        assert!(created.get("errors").is_none(), "{}", create.body);
        let id = created["data"]["createTask"][0]["id"]
            .as_str()
            .expect("task id")
            .to_string();
        assert_eq!(created["data"]["createTask"][0]["title"], "Ship GraphQL");
        assert_eq!(created["data"]["createTask"][0]["status"], "open");

        let complete_body = serde_json::json!({
            "query": "mutation($id: String!) { completeTask(id: $id) { id status effective } }",
            "variables": { "id": id },
        });
        let complete = execute_http(&schema, complete_body.to_string().as_bytes(), None).await;
        assert_eq!(complete.status, 200);
        let completed: serde_json::Value = serde_json::from_str(&complete.body).expect("json");
        assert!(completed.get("errors").is_none(), "{}", complete.body);
        assert_eq!(completed["data"]["completeTask"][0]["status"], "done");

        let comment_body = serde_json::json!({
            "query": "mutation($id: String!, $body: String!, $author: String) { addTaskComment(id: $id, body: $body, author: $author) { id taskId author body createdAt } }",
            "variables": { "id": id, "body": "Root cause note", "author": "operator" },
        });
        let commented = execute_http(&schema, comment_body.to_string().as_bytes(), None).await;
        assert_eq!(commented.status, 200);
        let commented_json: serde_json::Value =
            serde_json::from_str(&commented.body).expect("json");
        assert!(commented_json.get("errors").is_none(), "{}", commented.body);
        assert_eq!(commented_json["data"]["addTaskComment"][0]["id"], "c1");
        assert_eq!(
            commented_json["data"]["addTaskComment"][0]["body"],
            "Root cause note"
        );

        let detail_body = serde_json::json!({
            "query": "query($id: String!) { taskDetail(id: $id) { id conversations { runId } activity { kind what } comments { id author body } } }",
            "variables": { "id": id },
        });
        let detail = execute_http(&schema, detail_body.to_string().as_bytes(), None).await;
        assert_eq!(detail.status, 200);
        let detail_json: serde_json::Value = serde_json::from_str(&detail.body).expect("json");
        assert!(detail_json.get("errors").is_none(), "{}", detail.body);
        assert_eq!(detail_json["data"]["taskDetail"]["id"], id);
        assert_eq!(detail_json["data"]["taskDetail"]["comments"][0]["id"], "c1");

        let del_comment_body = serde_json::json!({
            "query": "mutation($id: String!, $commentId: String!) { deleteTaskComment(id: $id, commentId: $commentId) { id } }",
            "variables": { "id": id, "commentId": "c1" },
        });
        let del_comment =
            execute_http(&schema, del_comment_body.to_string().as_bytes(), None).await;
        assert_eq!(del_comment.status, 200);
        let del_json: serde_json::Value = serde_json::from_str(&del_comment.body).expect("json");
        assert!(del_json.get("errors").is_none(), "{}", del_comment.body);
        assert_eq!(del_json["data"]["deleteTaskComment"], serde_json::json!([]));
    }

    #[tokio::test]
    async fn project_create_and_archive_roundtrip() {
        let (_dir, schema) = test_schema();

        let create = execute_http(
            &schema,
            br#"{"query":"mutation { createProject(input: { name: \"Alpha\" }) { id name archivedAt } }"}"#,
            None,
        )
        .await;
        assert_eq!(create.status, 200);
        let json: serde_json::Value = serde_json::from_str(&create.body).expect("json");
        assert!(json.get("errors").is_none(), "{}", create.body);
        let id = json["data"]["createProject"][0]["id"]
            .as_str()
            .expect("project id")
            .to_string();

        let archive_body = serde_json::json!({
            "query": "mutation($id: String!) { archiveProject(id: $id) { id archivedAt } }",
            "variables": { "id": id },
        });
        let archived = execute_http(&schema, archive_body.to_string().as_bytes(), None).await;
        assert_eq!(archived.status, 200);
        let archived_json: serde_json::Value = serde_json::from_str(&archived.body).expect("json");
        assert!(archived_json.get("errors").is_none(), "{}", archived.body);
        assert!(archived_json["data"]["archiveProject"][0]["archivedAt"].is_u64());
    }

    #[tokio::test]
    async fn get_query_executes_and_bad_json_returns_400() {
        let (_dir, schema) = test_schema();
        let bad = execute_http(&schema, b"not json", None).await;
        assert_eq!(bad.status, 400);

        let get_resp = execute_get_query(&schema, "{ health { ok } }", None, None, None).await;
        assert_eq!(get_resp.status, 200);
        let json: serde_json::Value = serde_json::from_str(&get_resp.body).expect("json");
        assert_eq!(json["data"]["health"]["ok"], true);
    }

    #[tokio::test]
    async fn a_get_never_runs_a_mutation() {
        let (_dir, schema) = test_schema();
        let create = r#"mutation Make { createProject(input: { name: "Alpha" }) { id } }"#;
        let both = format!("query Look {{ projects {{ id }} }} {create}");
        for (query, operation) in [
            (create, None),
            (create, Some("Make")),
            (both.as_str(), Some("Make")),
            (both.as_str(), Some("Look")),
        ] {
            let refused = execute_get_query(&schema, query, None, operation, None).await;
            assert_eq!(refused.status, 405, "{operation:?}: {}", refused.body);
        }

        let projects = execute_get_query(&schema, "{ projects { id } }", None, None, None).await;
        assert_eq!(projects.status, 200);
        let json: serde_json::Value = serde_json::from_str(&projects.body).expect("json");
        assert_eq!(json["data"]["projects"], serde_json::json!([]));
    }
}
