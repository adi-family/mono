//! GraphQL types, queries, and mutations for Agents, Conversations, and Messages.

use async_graphql::{Context, Error as GqlError, InputObject, Json, Object, SimpleObject};

use crate::handlers::{
    ActiveThreadCursor, RunFilter, active_thread_runs_among, agent_runs, agents_state,
    agents_state_among, all_agent_runs_among, answer_run, delete_agent, delete_run, hide_run,
    ignore_await, peek_run, rename_run, reply_run, rewind_conversation, run_agent, run_steps,
    save_agent, set_agent_avatar, star_run, stop_run, unqueue_run,
};
use crate::types::{AgentDto, AgentPeek, AgentRunInfo, AgentRuns, AgentTurn, AgentsState};

use super::{app_ctx, caller_opt, decode_handler, decode_handler_ok, run_blocking};

fn to_json_value<T: serde::Serialize>(value: &T) -> Json<serde_json::Value> {
    Json(serde_json::to_value(value).unwrap_or(serde_json::Value::Null))
}

fn state_to_string(state: &Option<crate::types::RunState>) -> Option<String> {
    state.as_ref().and_then(|s| {
        serde_json::to_value(s)
            .ok()
            .and_then(|v| v.as_str().map(str::to_owned))
    })
}

fn queue_mode_to_string(mode: &crate::types::QueueMode) -> String {
    serde_json::to_value(mode)
        .ok()
        .and_then(|v| v.as_str().map(str::to_owned))
        .unwrap_or_else(|| "regular".to_string())
}

// MARK: Agent output types

/// A registered agent definition, its live status, and its conversations.
#[derive(Debug, Clone)]
pub struct AgentGql {
    pub id: String,
    pub name: String,
    pub image: Option<String>,
    pub backend: String,
    pub arguments: Json<serde_json::Value>,
    pub executor: String,
    pub tags: Vec<String>,
    pub starred: bool,
    pub project: Option<String>,
    pub avatar: Option<String>,
    pub avatar_url: Option<String>,
    pub bin_tools: Vec<String>,
    pub mcp: Vec<String>,
    pub prelude: Vec<String>,
    pub knowledge: Vec<String>,
    pub memory: bool,
    pub dispatch: bool,
    pub can_spawn: Json<serde_json::Value>,
    pub spawned_by: Json<serde_json::Value>,
    pub backends: Json<serde_json::Value>,
    pub secrets: Json<serde_json::Value>,
    pub path: Vec<String>,
    pub env: Json<serde_json::Value>,
    pub created_by: String,
    pub created_at: u64,
    pub updated_at: u64,
    pub unattended: bool,
    pub pycode: bool,
    pub tscode: bool,
    pub code_only: Option<String>,
    pub adi_reports: String,
    pub runnable: bool,
    pub running: bool,
    pub state: Option<String>,
    pub at_run_limit: bool,
    pub caps: Json<serde_json::Value>,
    /// Pre-fetched run history populated when `agents { conversations }` is queried, avoiding N+1.
    preloaded_runs: Option<AgentRuns>,
}

#[Object(name = "Agent")]
impl AgentGql {
    async fn id(&self) -> &str {
        &self.id
    }

    async fn name(&self) -> &str {
        &self.name
    }

    async fn image(&self) -> Option<&str> {
        self.image.as_deref()
    }

    async fn backend(&self) -> &str {
        &self.backend
    }

    async fn arguments(&self) -> &Json<serde_json::Value> {
        &self.arguments
    }

    async fn executor(&self) -> &str {
        &self.executor
    }

    async fn tags(&self) -> &[String] {
        &self.tags
    }

    async fn starred(&self) -> bool {
        self.starred
    }

    async fn project(&self) -> Option<&str> {
        self.project.as_deref()
    }

    async fn avatar(&self) -> Option<&str> {
        self.avatar.as_deref()
    }

    async fn avatar_url(&self) -> Option<&str> {
        self.avatar_url.as_deref()
    }

    async fn bin_tools(&self) -> &[String] {
        &self.bin_tools
    }

    async fn mcp(&self) -> &[String] {
        &self.mcp
    }

    async fn prelude(&self) -> &[String] {
        &self.prelude
    }

    async fn knowledge(&self) -> &[String] {
        &self.knowledge
    }

    async fn memory(&self) -> bool {
        self.memory
    }

    async fn dispatch(&self) -> bool {
        self.dispatch
    }

    async fn can_spawn(&self) -> &Json<serde_json::Value> {
        &self.can_spawn
    }

    async fn spawned_by(&self) -> &Json<serde_json::Value> {
        &self.spawned_by
    }

    async fn backends(&self) -> &Json<serde_json::Value> {
        &self.backends
    }

    async fn secrets(&self) -> &Json<serde_json::Value> {
        &self.secrets
    }

    async fn path(&self) -> &[String] {
        &self.path
    }

    async fn env(&self) -> &Json<serde_json::Value> {
        &self.env
    }

    async fn created_by(&self) -> &str {
        &self.created_by
    }

    async fn created_at(&self) -> u64 {
        self.created_at
    }

    async fn updated_at(&self) -> u64 {
        self.updated_at
    }

    async fn unattended(&self) -> bool {
        self.unattended
    }

    async fn pycode(&self) -> bool {
        self.pycode
    }

    async fn tscode(&self) -> bool {
        self.tscode
    }

    async fn code_only(&self) -> Option<&str> {
        self.code_only.as_deref()
    }

    async fn adi_reports(&self) -> &str {
        &self.adi_reports
    }

    async fn runnable(&self) -> bool {
        self.runnable
    }

    async fn running(&self) -> bool {
        self.running
    }

    async fn state(&self) -> Option<&str> {
        self.state.as_deref()
    }

    async fn at_run_limit(&self) -> bool {
        self.at_run_limit
    }

    async fn caps(&self) -> &Json<serde_json::Value> {
        &self.caps
    }

    /// Whether this agent's runs are interactive PTY sessions rather than headless transcripts.
    async fn interactive(&self, ctx: &Context<'_>) -> async_graphql::Result<bool> {
        let runs = self.resolve_runs(ctx).await?;
        Ok(runs.interactive)
    }

    /// Whether this agent's conversations accept replies.
    async fn answerable(&self, ctx: &Context<'_>) -> async_graphql::Result<bool> {
        let runs = self.resolve_runs(ctx).await?;
        Ok(runs.answerable)
    }

    /// Paged conversations belonging to this agent, newest first.
    async fn conversations(
        &self,
        ctx: &Context<'_>,
        limit: Option<usize>,
        offset: Option<usize>,
        hidden: Option<bool>,
        filter: Option<String>,
    ) -> async_graphql::Result<ConversationPageGql> {
        let offset = offset.unwrap_or(0);
        let runs = self.resolve_runs(ctx).await?;
        let caller = caller_opt(ctx);
        let config = app_ctx(ctx)?.agents.config();
        let mut filtered = filter_runs(
            &runs.runs,
            hidden,
            filter.as_deref(),
            self.starred,
            caller.as_ref(),
            config,
        );
        filtered.sort_by(|a, b| b.last_activity.cmp(&a.last_activity));
        let total = filtered.len();
        let page_limit = limit.unwrap_or(total);
        let items: Vec<ChatSummaryGql> = filtered
            .into_iter()
            .skip(offset)
            .take(page_limit)
            .map(|r| ChatSummaryGql::from_run(&runs.caps, r.clone()))
            .collect();
        let end = offset.saturating_add(items.len());
        let has_next = end < total;
        let has_prev = offset > 0;
        let next_offset = has_next.then_some(end);
        let prev_offset = has_prev.then(|| offset.saturating_sub(page_limit.max(1)));
        Ok(ConversationPageGql {
            items,
            total,
            limit: page_limit,
            offset,
            has_next,
            has_prev,
            next_offset,
            prev_offset,
        })
    }
}

impl AgentGql {
    async fn resolve_runs(&self, ctx: &Context<'_>) -> async_graphql::Result<AgentRuns> {
        if let Some(runs) = &self.preloaded_runs {
            return Ok(runs.clone());
        }
        let store = app_ctx(ctx)?.agents.clone();
        let payload = serde_json::json!({ "name": self.name });
        run_blocking(move || {
            let body = serde_json::to_vec(&payload).map_err(|e| e.to_string())?;
            decode_handler(agent_runs(&store, &body))
        })
        .await
    }
}

fn filter_runs<'a>(
    runs: &'a [AgentRunInfo],
    hidden: Option<bool>,
    filter: Option<&str>,
    agent_starred: bool,
    caller: Option<&super::GraphqlCaller>,
    config: &adi_config::Config,
) -> Vec<&'a AgentRunInfo> {
    let run_filter = filter.and_then(RunFilter::from_query);
    let sender = caller.map(super::GraphqlCaller::as_fleet_sender);
    let owned_callers = crate::handlers::sibling_human_callers(config, sender);
    let callers: Vec<adi_agents::launcher::HumanCaller<'_>> =
        owned_callers.iter().map(|c| c.as_borrowed()).collect();
    runs.iter()
        .filter(|r| match hidden {
            Some(false) => !r.hidden || r.pending_question.is_some(),
            Some(true) => r.hidden && r.pending_question.is_none(),
            None => true,
        })
        .filter(|r| match run_filter {
            None => true,
            Some(RunFilter::Starred) => r.starred || agent_starred,
            Some(RunFilter::Me) => {
                adi_agents::launcher::matches_any_human_caller(&r.launched_by, &callers)
            }
            Some(RunFilter::Mine) => adi_agents::launcher::is_human(&r.launched_by),
        })
        .collect()
}

impl From<AgentDto> for AgentGql {
    fn from(a: AgentDto) -> Self {
        let state = state_to_string(&a.state);
        let id = a.name.clone();
        let image = a.avatar_url.clone().or_else(|| a.avatar.clone());
        Self {
            id,
            name: a.name,
            image,
            backend: a.backend,
            arguments: to_json_value(&a.arguments),
            executor: a.executor,
            tags: a.tags,
            starred: a.starred,
            project: a.project,
            avatar: a.avatar,
            avatar_url: a.avatar_url,
            bin_tools: a.bin_tools,
            mcp: a.mcp,
            prelude: a.prelude,
            knowledge: a.knowledge,
            memory: a.memory,
            dispatch: a.dispatch,
            can_spawn: to_json_value(&a.can_spawn),
            spawned_by: to_json_value(&a.spawned_by),
            backends: to_json_value(&a.backends),
            secrets: to_json_value(&a.secrets),
            path: a.path,
            env: to_json_value(&a.env),
            created_by: a.created_by,
            created_at: a.created_at,
            updated_at: a.updated_at,
            unattended: a.unattended,
            pycode: a.pycode,
            tscode: a.tscode,
            code_only: a.code_only,
            adi_reports: a.adi_reports,
            runnable: a.runnable,
            running: a.running,
            state,
            at_run_limit: a.at_run_limit,
            caps: to_json_value(&a.caps),
            preloaded_runs: None,
        }
    }
}

impl AgentGql {
    fn fallback(name: &str) -> Self {
        Self {
            id: name.to_string(),
            name: name.to_string(),
            image: None,
            backend: String::new(),
            arguments: Json(serde_json::json!({})),
            executor: String::new(),
            tags: Vec::new(),
            starred: false,
            project: None,
            avatar: None,
            avatar_url: None,
            bin_tools: Vec::new(),
            mcp: Vec::new(),
            prelude: Vec::new(),
            knowledge: Vec::new(),
            memory: false,
            dispatch: false,
            can_spawn: Json(serde_json::json!([])),
            spawned_by: Json(serde_json::json!([])),
            backends: Json(serde_json::json!([])),
            secrets: Json(serde_json::json!([])),
            path: Vec::new(),
            env: Json(serde_json::json!({})),
            created_by: String::new(),
            created_at: 0,
            updated_at: 0,
            unattended: false,
            pycode: false,
            tscode: false,
            code_only: None,
            adi_reports: "inherit".to_string(),
            runnable: false,
            running: false,
            state: None,
            at_run_limit: false,
            caps: Json(serde_json::json!({})),
            preloaded_runs: None,
        }
    }
}

/// Full agents listing plus form schema and global run-limit settings.
#[derive(Debug, Clone, SimpleObject)]
#[graphql(name = "AgentsState")]
pub struct AgentsStateGql {
    pub agents: Vec<AgentGql>,
    pub form: Json<serde_json::Value>,
    pub max_concurrent_runs: u32,
    pub running_runs: u32,
    pub project_run_limits: Json<serde_json::Value>,
    pub auto_title_enabled: bool,
    pub spawn_policy: String,
    pub spawn_refusals: Json<serde_json::Value>,
}

impl From<AgentsState> for AgentsStateGql {
    fn from(s: AgentsState) -> Self {
        Self {
            agents: s.agents.into_iter().map(AgentGql::from).collect(),
            form: to_json_value(&s.form),
            max_concurrent_runs: s.max_concurrent_runs,
            running_runs: s.running_runs,
            project_run_limits: to_json_value(&s.project_run_limits),
            auto_title_enabled: s.auto_title_enabled,
            spawn_policy: s.spawn_policy,
            spawn_refusals: to_json_value(&s.spawn_refusals),
        }
    }
}

// MARK: Conversation & Message output types

// MARK: Conversation & Message output types

/// Paged list of conversations belonging to one agent.
#[derive(Debug, Clone, SimpleObject)]
#[graphql(name = "ConversationPage")]
pub struct ConversationPageGql {
    pub items: Vec<ChatSummaryGql>,
    pub total: usize,
    pub limit: usize,
    pub offset: usize,
    pub has_next: bool,
    pub has_prev: bool,
    pub next_offset: Option<usize>,
    pub prev_offset: Option<usize>,
}

/// Summary of one conversation belonging to an agent.
#[derive(Debug, Clone, SimpleObject)]
#[graphql(name = "ChatSummary")]
pub struct ChatSummaryGql {
    pub id: String,
    pub caps: Json<serde_json::Value>,
    pub started_at: u64,
    pub last_activity: u64,
    pub message: String,
    pub title: Option<String>,
    pub agent_title: Option<String>,
    pub running: bool,
    pub state: Option<String>,
    pub hidden: bool,
    pub starred: bool,
    pub launched_by: String,
    pub overrides: String,
    pub pending_question: Option<Json<serde_json::Value>>,
    pub outcome: Option<Json<serde_json::Value>>,
    pub awaits: Json<serde_json::Value>,
}

const DEFAULT_ACTIVE_THREAD_RECENT_MS: u64 = 12 * 60 * 60 * 1000;

impl ChatSummaryGql {
    fn from_run(group_caps: &crate::types::AgentCapabilities, r: AgentRunInfo) -> Self {
        let state = state_to_string(&r.state);
        let caps = r
            .caps
            .as_ref()
            .map_or_else(|| to_json_value(group_caps), to_json_value);
        Self {
            id: r.run_id,
            caps,
            started_at: r.started_at,
            last_activity: r.last_activity,
            message: r.message,
            title: r.title,
            agent_title: r.agent_title,
            running: r.running,
            state,
            hidden: r.hidden,
            starred: r.starred,
            launched_by: r.launched_by,
            overrides: r.overrides,
            pending_question: r.pending_question.as_ref().map(to_json_value),
            outcome: r.outcome.as_ref().map(to_json_value),
            awaits: to_json_value(&r.awaits),
        }
    }
}

/// One message (turn) in a conversation transcript.
#[derive(Debug, Clone, SimpleObject)]
#[graphql(name = "Message")]
pub struct MessageGql {
    pub role: String,
    pub text: String,
    pub seq: usize,
    pub at: u64,
    pub pending: bool,
    pub queued: bool,
    pub mode: String,
    pub images: Json<serde_json::Value>,
    pub steps: Json<serde_json::Value>,
    pub metrics: Option<Json<serde_json::Value>>,
    pub markers: Json<serde_json::Value>,
    pub reactions: Json<serde_json::Value>,
}

impl From<AgentTurn> for MessageGql {
    fn from(t: AgentTurn) -> Self {
        let mode = queue_mode_to_string(&t.mode);
        Self {
            role: t.role,
            text: t.text,
            seq: t.seq,
            at: t.at,
            pending: t.pending,
            queued: t.queued,
            mode,
            images: to_json_value(&t.images),
            steps: to_json_value(&t.steps),
            metrics: t.metrics.as_ref().map(to_json_value),
            markers: to_json_value(&t.markers),
            reactions: to_json_value(&t.reactions),
        }
    }
}

/// Conversation including its nested agent, metadata, and (on demand or preloaded) message page.
#[derive(Debug, Clone)]
pub struct ConversationGql {
    pub id: String,
    pub agent: AgentGql,
    pub running: bool,
    pub state: Option<String>,
    pub interactive: bool,
    pub answerable: bool,
    pub asking_user: Option<String>,
    pub caps: Json<serde_json::Value>,
    pub started_at: u64,
    pub last_activity: u64,
    pub message: String,
    pub title: Option<String>,
    pub agent_title: Option<String>,
    pub hidden: bool,
    pub starred: bool,
    pub launched_by: String,
    pub overrides: String,
    pub pending_question: Option<Json<serde_json::Value>>,
    pub outcome: Option<Json<serde_json::Value>>,
    pub awaits: Json<serde_json::Value>,
    /// Pre-fetched peek snapshot populated when `conversation` / mutations load messages,
    /// or lazily resolved when a listing query also selects transcript fields.
    preloaded_peek: Option<AgentPeek>,
}

#[Object(name = "Conversation")]
impl ConversationGql {
    async fn id(&self) -> &str {
        &self.id
    }

    async fn agent(&self) -> &AgentGql {
        &self.agent
    }

    async fn running(&self) -> bool {
        self.running
    }

    async fn state(&self) -> Option<&str> {
        self.state.as_deref()
    }

    async fn output(&self, ctx: &Context<'_>) -> async_graphql::Result<String> {
        Ok(self.resolve_peek(ctx).await?.output)
    }

    async fn attach(&self, ctx: &Context<'_>) -> async_graphql::Result<String> {
        Ok(self.resolve_peek(ctx).await?.attach)
    }

    async fn interactive(&self) -> bool {
        self.interactive
    }

    async fn answerable(&self) -> bool {
        self.answerable
    }

    async fn asking_user(&self) -> Option<&str> {
        self.asking_user.as_deref()
    }

    async fn cwd(&self, ctx: &Context<'_>) -> async_graphql::Result<String> {
        Ok(self.resolve_peek(ctx).await?.cwd)
    }

    async fn caps(&self) -> &Json<serde_json::Value> {
        &self.caps
    }

    async fn started_at(&self) -> u64 {
        self.started_at
    }

    async fn last_activity(&self) -> u64 {
        self.last_activity
    }

    async fn message(&self) -> &str {
        &self.message
    }

    async fn title(&self) -> Option<&str> {
        self.title.as_deref()
    }

    async fn agent_title(&self) -> Option<&str> {
        self.agent_title.as_deref()
    }

    async fn hidden(&self) -> bool {
        self.hidden
    }

    async fn starred(&self) -> bool {
        self.starred
    }

    async fn launched_by(&self) -> &str {
        &self.launched_by
    }

    async fn overrides(&self) -> &str {
        &self.overrides
    }

    async fn pending_question(&self) -> Option<&Json<serde_json::Value>> {
        self.pending_question.as_ref()
    }

    async fn outcome(&self) -> Option<&Json<serde_json::Value>> {
        self.outcome.as_ref()
    }

    async fn awaits(&self) -> &Json<serde_json::Value> {
        &self.awaits
    }

    async fn messages(&self, ctx: &Context<'_>) -> async_graphql::Result<Vec<MessageGql>> {
        let peek = self.resolve_peek(ctx).await?;
        Ok(peek.turns.into_iter().map(MessageGql::from).collect())
    }

    async fn total_messages(&self, ctx: &Context<'_>) -> async_graphql::Result<usize> {
        Ok(self.resolve_peek(ctx).await?.total_turns)
    }

    async fn stats(
        &self,
        ctx: &Context<'_>,
    ) -> async_graphql::Result<Option<Json<serde_json::Value>>> {
        let peek = self.resolve_peek(ctx).await?;
        Ok(peek.stats.as_ref().map(to_json_value))
    }
}

impl ConversationGql {
    async fn resolve_peek(&self, ctx: &Context<'_>) -> async_graphql::Result<AgentPeek> {
        if let Some(peek) = &self.preloaded_peek {
            return Ok(peek.clone());
        }
        let store = app_ctx(ctx)?.agents.clone();
        let payload = serde_json::json!({
            "name": self.agent.name,
            "run_id": self.id,
        });
        run_blocking(move || {
            let body = serde_json::to_vec(&payload).map_err(|e| e.to_string())?;
            decode_handler(peek_run(&store, &body))
        })
        .await
    }

    fn from_run(
        agent: AgentGql,
        interactive: bool,
        answerable: bool,
        asking_user: Option<String>,
        group_caps: &crate::types::AgentCapabilities,
        r: AgentRunInfo,
    ) -> Self {
        let state = state_to_string(&r.state);
        let caps = r
            .caps
            .as_ref()
            .map_or_else(|| to_json_value(group_caps), to_json_value);
        Self {
            id: r.run_id,
            agent,
            running: r.running,
            state,
            interactive,
            answerable,
            asking_user,
            caps,
            started_at: r.started_at,
            last_activity: r.last_activity,
            message: r.message,
            title: r.title,
            agent_title: r.agent_title,
            hidden: r.hidden,
            starred: r.starred,
            launched_by: r.launched_by,
            overrides: r.overrides,
            pending_question: r.pending_question.as_ref().map(to_json_value),
            outcome: r.outcome.as_ref().map(to_json_value),
            awaits: to_json_value(&r.awaits),
            preloaded_peek: None,
        }
    }

    fn from_peek(p: AgentPeek, agent_info: Option<AgentGql>) -> Self {
        let state = state_to_string(&p.state);
        let agent = agent_info.unwrap_or_else(|| AgentGql::fallback(&p.name));
        Self {
            id: p.run_id.clone(),
            agent,
            running: p.running,
            state,
            interactive: p.interactive,
            answerable: p.answerable,
            asking_user: None,
            caps: to_json_value(&p.caps),
            started_at: 0,
            last_activity: 0,
            message: String::new(),
            title: None,
            agent_title: None,
            hidden: false,
            starred: false,
            launched_by: String::new(),
            overrides: String::new(),
            pending_question: p.pending_question.as_ref().map(to_json_value),
            outcome: None,
            awaits: to_json_value(&p.awaits),
            preloaded_peek: Some(p),
        }
    }
}

impl From<AgentPeek> for ConversationGql {
    fn from(p: AgentPeek) -> Self {
        Self::from_peek(p, None)
    }
}

/// Reference returned when starting a new conversation.
#[derive(Debug, Clone, SimpleObject)]
#[graphql(name = "StartedConversation")]
pub struct StartedConversationGql {
    pub agent: String,
    pub run_id: String,
}

// MARK: Inputs

/// Options for reading a conversation snapshot and its messages.
#[derive(Debug, InputObject)]
pub struct ConversationViewInput {
    pub agent: String,
    pub run_id: String,
    pub limit: Option<usize>,
    pub before: Option<usize>,
    pub fold: Option<bool>,
    pub visible_events: Option<Vec<String>>,
    pub hidden_events: Option<Vec<String>>,
}

/// Input for starting a new conversation with an agent.
#[derive(Debug, InputObject)]
pub struct StartConversationInput {
    pub agent: String,
    pub message: String,
    pub attachments: Option<Vec<String>>,
    pub launched_by: Option<String>,
}

/// Input for sending a message (reply) into an existing conversation.
#[derive(Debug, InputObject)]
pub struct SendMessageInput {
    pub agent: String,
    pub run_id: String,
    pub message: String,
    pub attachments: Option<Vec<String>>,
    pub mode: Option<String>,
    pub limit: Option<usize>,
    pub fold: Option<bool>,
    pub visible_events: Option<Vec<String>>,
    pub hidden_events: Option<Vec<String>>,
}

// MARK: Queries

/// Agents, conversations, and messages GraphQL queries.
#[derive(Debug, Default)]
pub struct AgentsQuery;

#[Object]
impl AgentsQuery {
    /// Full agents state including form metadata and concurrency settings.
    async fn agents_state(&self, ctx: &Context<'_>) -> async_graphql::Result<AgentsStateGql> {
        super::require_acl(ctx, false, "agentsState", None)?;
        let store = app_ctx(ctx)?.agents.clone();
        let state: AgentsState = run_blocking(move || agents_state(&store)).await?;
        Ok(AgentsStateGql::from(state))
    }

    /// Registered agents. Pass `ids` to load only a specific list of agents in order
    /// (e.g. the user's starred `featured_agents`), reading run history only for those agents.
    async fn agents(
        &self,
        ctx: &Context<'_>,
        ids: Option<Vec<String>>,
    ) -> async_graphql::Result<Vec<AgentGql>> {
        super::require_acl(ctx, false, "agents", None)?;
        let look = ctx.look_ahead();
        let needs_runs = look.field("conversations").exists()
            || look.field("interactive").exists()
            || look.field("answerable").exists();
        let store = app_ctx(ctx)?.agents.clone();
        let caller = caller_opt(ctx);

        let (selected_agents, mut runs_by_agent): (
            Vec<AgentDto>,
            std::collections::HashMap<String, AgentRuns>,
        ) = run_blocking(move || {
            let mut definitions = store.list().map_err(|e| e.to_string())?;
            let state = agents_state_among(&store, &definitions);
            let selected: Vec<AgentDto> = if let Some(wanted) = ids {
                let mut by_name: std::collections::HashMap<String, AgentDto> = state
                    .agents
                    .into_iter()
                    .map(|dto| (dto.name.clone(), dto))
                    .collect();
                let mut ordered = Vec::with_capacity(wanted.len());
                for id in wanted {
                    if let Some(dto) = by_name.remove(id.trim()) {
                        ordered.push(dto);
                    }
                }
                ordered
            } else {
                state.agents
            };

            let mut runs_by_agent = std::collections::HashMap::new();
            if needs_runs {
                // The answer is the same without this, only dearer: listing an agent's runs reads
                // its whole history, and `ids` asks for a few agents.
                let names: std::collections::HashSet<&str> =
                    selected.iter().map(|dto| dto.name.as_str()).collect();
                definitions.retain(|agent| names.contains(agent.name.as_str()));
                let sender = caller.as_ref().map(super::GraphqlCaller::as_fleet_sender);
                let all =
                    all_agent_runs_among(&store, &definitions, None, None, None, None, sender);
                for g in all.agents {
                    runs_by_agent.insert(g.name.clone(), g);
                }
            }
            Ok::<_, String>((selected, runs_by_agent))
        })
        .await?;

        Ok(selected_agents
            .into_iter()
            .map(|dto| {
                let preloaded = runs_by_agent.remove(&dto.name);
                let mut gql = AgentGql::from(dto);
                gql.preloaded_runs = preloaded;
                gql
            })
            .collect())
    }

    /// Active/recent conversation threads across agents (needing answer, running, awaiting,
    /// starred, or recent).
    ///
    /// Pass `agents` to restrict results to a specific set of agents (e.g. a chat folder filter).
    /// Pass `min_count` on the head page to backfill older inactive unstarred threads up to
    /// `min_count` in addition to any live active threads (pending question, running, awaiting).
    /// Pass `before_last_activity` (and optional `before_id`) with `limit` to fetch only the next
    /// keyset-paginated delta page of older unstarred threads directly from SQLite.
    #[allow(clippy::too_many_arguments)]
    async fn active_threads(
        &self,
        ctx: &Context<'_>,
        recent_ms: Option<u64>,
        hidden: Option<bool>,
        filter: Option<String>,
        agents: Option<Vec<String>>,
        min_count: Option<usize>,
        limit: Option<usize>,
        before_last_activity: Option<u64>,
        before_id: Option<String>,
    ) -> async_graphql::Result<Vec<ConversationGql>> {
        super::require_acl(ctx, false, "activeThreads", None)?;
        let store = app_ctx(ctx)?.agents.clone();
        let caller = caller_opt(ctx);
        let window_ms = recent_ms.unwrap_or(DEFAULT_ACTIVE_THREAD_RECENT_MS);

        let threads: Vec<ConversationGql> = run_blocking(move || {
            let mut definitions = store.list().map_err(|e| e.to_string())?;
            if let Some(wanted_agents) = agents {
                let wanted: std::collections::HashSet<&str> = wanted_agents
                    .iter()
                    .map(|name| name.trim())
                    .filter(|name| !name.is_empty())
                    .collect();
                if wanted.is_empty() {
                    return Ok::<_, String>(Vec::new());
                }
                definitions.retain(|agent| wanted.contains(agent.name.as_str()));
                if definitions.is_empty() {
                    return Ok::<_, String>(Vec::new());
                }
            }

            let state = agents_state_among(&store, &definitions);
            let agents_by_name: std::collections::HashMap<String, AgentGql> = state
                .agents
                .into_iter()
                .map(|dto| (dto.name.clone(), AgentGql::from(dto)))
                .collect();

            let run_filter = filter.as_deref().and_then(RunFilter::from_query);
            let sender = caller.as_ref().map(super::GraphqlCaller::as_fleet_sender);
            let now_ms = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map_or(0, |d| u64::try_from(d.as_millis()).unwrap_or(u64::MAX));
            let cutoff_ms = now_ms.saturating_sub(window_ms);
            let cursor = before_last_activity.map(|ts| ActiveThreadCursor {
                before_last_activity: ts,
                before_id: before_id.as_deref(),
            });

            let result = active_thread_runs_among(
                &store,
                &definitions,
                cutoff_ms,
                hidden,
                run_filter,
                min_count,
                cursor,
                limit,
                sender,
            );
            let asking_user = result.asking_user;
            let selected = result
                .rows
                .into_iter()
                .map(|row| {
                    let agent = agents_by_name
                        .get(&row.agent)
                        .cloned()
                        .unwrap_or_else(|| AgentGql::fallback(&row.agent));
                    ConversationGql::from_run(
                        agent,
                        row.interactive,
                        row.answerable,
                        asking_user.clone(),
                        &row.caps,
                        row.run,
                    )
                })
                .collect();
            Ok::<_, String>(selected)
        })
        .await?;

        Ok(threads)
    }

    /// Look up one agent by name.
    async fn agent(
        &self,
        ctx: &Context<'_>,
        name: String,
    ) -> async_graphql::Result<Option<AgentGql>> {
        super::require_acl(ctx, false, "agent", Some(&name))?;
        let store = app_ctx(ctx)?.agents.clone();
        let target = name.trim().to_string();
        let state: AgentsState = run_blocking(move || agents_state(&store)).await?;
        Ok(state
            .agents
            .into_iter()
            .find(|a| a.name == target)
            .map(AgentGql::from))
    }

    /// Snapshot of one conversation including its paged messages (`turns`).
    async fn conversation(
        &self,
        ctx: &Context<'_>,
        input: ConversationViewInput,
    ) -> async_graphql::Result<ConversationGql> {
        super::require_acl(ctx, false, "conversation", Some(&input.agent))?;
        let store = app_ctx(ctx)?.agents.clone();
        let mut payload = serde_json::Map::new();
        payload.insert("name".into(), serde_json::Value::String(input.agent));
        payload.insert("run_id".into(), serde_json::Value::String(input.run_id));
        if let Some(limit) = input.limit {
            payload.insert("limit".into(), serde_json::json!(limit));
        }
        if let Some(before) = input.before {
            payload.insert("before".into(), serde_json::json!(before));
        }
        if let Some(fold) = input.fold {
            payload.insert("fold".into(), serde_json::json!(fold));
        }
        if let Some(visible) = input.visible_events {
            payload.insert("visible_events".into(), serde_json::json!(visible));
        }
        if let Some(hidden) = input.hidden_events {
            payload.insert("hidden_events".into(), serde_json::json!(hidden));
        }
        let (peek, agent_info): (AgentPeek, Option<AgentGql>) = run_blocking(move || {
            let body = serde_json::to_vec(&payload).map_err(|e| e.to_string())?;
            let peek: AgentPeek = decode_handler(peek_run(&store, &body))?;
            let info = agents_state(&store)
                .ok()
                .and_then(|s| s.agents.into_iter().find(|a| a.name == peek.name))
                .map(AgentGql::from);
            Ok::<_, String>((peek, info))
        })
        .await?;
        Ok(ConversationGql::from_peek(peek, agent_info))
    }

    /// Expand folded steps for one assistant message (turn).
    async fn message_steps(
        &self,
        ctx: &Context<'_>,
        agent: String,
        run_id: String,
        turn: usize,
        from: usize,
        to: usize,
    ) -> async_graphql::Result<Json<serde_json::Value>> {
        super::require_acl(ctx, false, "messageSteps", Some(&agent))?;
        let store = app_ctx(ctx)?.agents.clone();
        let payload = serde_json::json!({
            "name": agent,
            "run_id": run_id,
            "turn": turn,
            "from": from,
            "to": to,
        });
        let value: serde_json::Value = run_blocking(move || {
            let body = serde_json::to_vec(&payload).map_err(|e| e.to_string())?;
            decode_handler(run_steps(&store, &body))
        })
        .await?;
        Ok(Json(value))
    }
}

// MARK: Mutations

/// Agents, conversations, and messages GraphQL mutations.
#[derive(Debug, Default)]
pub struct AgentsMutation;

#[Object]
impl AgentsMutation {
    /// Create or update an agent definition and return the refreshed agents state.
    async fn save_agent(
        &self,
        ctx: &Context<'_>,
        input: Json<serde_json::Value>,
    ) -> async_graphql::Result<AgentsStateGql> {
        let agent_name = input.0.get("name").and_then(serde_json::Value::as_str);
        super::require_acl(ctx, true, "saveAgent", agent_name)?;
        let store = app_ctx(ctx)?.agents.clone();
        let caller = caller_opt(ctx);
        let state: AgentsState = run_blocking(move || {
            let body = serde_json::to_vec(&input.0).map_err(|e| e.to_string())?;
            let sender = caller.as_ref().map(super::GraphqlCaller::as_fleet_sender);
            decode_handler(save_agent(&store, &body, sender))
        })
        .await?;
        Ok(AgentsStateGql::from(state))
    }

    /// Delete an agent definition and return the refreshed agents state.
    async fn delete_agent(
        &self,
        ctx: &Context<'_>,
        name: String,
    ) -> async_graphql::Result<AgentsStateGql> {
        super::require_acl(ctx, true, "deleteAgent", Some(&name))?;
        let store = app_ctx(ctx)?.agents.clone();
        let caller = caller_opt(ctx);
        let payload = serde_json::json!({ "name": name });
        let state: AgentsState = run_blocking(move || {
            let body = serde_json::to_vec(&payload).map_err(|e| e.to_string())?;
            let sender = caller.as_ref().map(super::GraphqlCaller::as_fleet_sender);
            decode_handler(delete_agent(&store, &body, sender))
        })
        .await?;
        Ok(AgentsStateGql::from(state))
    }

    /// Set or clear an agent's avatar and return the refreshed agents state.
    async fn set_agent_avatar(
        &self,
        ctx: &Context<'_>,
        name: String,
        avatar: Option<String>,
    ) -> async_graphql::Result<AgentsStateGql> {
        super::require_acl(ctx, true, "setAgentAvatar", Some(&name))?;
        let store = app_ctx(ctx)?.agents.clone();
        let caller = caller_opt(ctx);
        let payload = serde_json::json!({ "name": name, "avatar": avatar });
        let state: AgentsState = run_blocking(move || {
            let body = serde_json::to_vec(&payload).map_err(|e| e.to_string())?;
            let sender = caller.as_ref().map(super::GraphqlCaller::as_fleet_sender);
            decode_handler(set_agent_avatar(&store, &body, sender))
        })
        .await?;
        Ok(AgentsStateGql::from(state))
    }

    /// Start a new conversation with an agent.
    async fn start_conversation(
        &self,
        ctx: &Context<'_>,
        input: StartConversationInput,
    ) -> async_graphql::Result<StartedConversationGql> {
        super::require_acl(ctx, true, "startConversation", Some(&input.agent))?;
        let store = app_ctx(ctx)?.agents.clone();
        let caller = caller_opt(ctx);
        let agent = input.agent.clone();
        let mut payload = serde_json::json!({
            "name": input.agent,
            "message": input.message,
            "attachments": input.attachments.unwrap_or_default(),
        });
        if let Some(launched_by) = input.launched_by
            && let Some(obj) = payload.as_object_mut()
        {
            obj.insert(
                "launched_by".to_string(),
                serde_json::Value::String(launched_by),
            );
        }
        let value: serde_json::Value = run_blocking(move || {
            let body = serde_json::to_vec(&payload).map_err(|e| e.to_string())?;
            let sender = caller.as_ref().map(super::GraphqlCaller::as_fleet_sender);
            let scope = caller.as_ref().and_then(|c| c.user_scope.clone());
            decode_handler(run_agent(&store, &body, sender, scope))
        })
        .await?;
        let run_id = value
            .get("run_id")
            .and_then(serde_json::Value::as_str)
            .map(str::to_owned)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| GqlError::new("this agent did not open a conversation"))?;
        Ok(StartedConversationGql { agent, run_id })
    }

    /// Send a message (reply) into an existing conversation and return the updated snapshot.
    async fn send_message(
        &self,
        ctx: &Context<'_>,
        input: SendMessageInput,
    ) -> async_graphql::Result<ConversationGql> {
        super::require_acl(ctx, true, "sendMessage", Some(&input.agent))?;
        let store = app_ctx(ctx)?.agents.clone();
        let caller = caller_opt(ctx);
        let mut payload = serde_json::Map::new();
        payload.insert("name".into(), serde_json::Value::String(input.agent));
        payload.insert("run_id".into(), serde_json::Value::String(input.run_id));
        payload.insert("message".into(), serde_json::Value::String(input.message));
        payload.insert(
            "attachments".into(),
            serde_json::json!(input.attachments.unwrap_or_default()),
        );
        if let Some(mode) = input.mode {
            payload.insert("mode".into(), serde_json::Value::String(mode));
        }
        if let Some(limit) = input.limit {
            payload.insert("limit".into(), serde_json::json!(limit));
        }
        if let Some(fold) = input.fold {
            payload.insert("fold".into(), serde_json::json!(fold));
        }
        if let Some(visible) = input.visible_events {
            payload.insert("visible_events".into(), serde_json::json!(visible));
        }
        if let Some(hidden) = input.hidden_events {
            payload.insert("hidden_events".into(), serde_json::json!(hidden));
        }
        let peek: AgentPeek = run_blocking(move || {
            let body = serde_json::to_vec(&payload).map_err(|e| e.to_string())?;
            let sender = caller.as_ref().map(super::GraphqlCaller::as_fleet_sender);
            decode_handler(reply_run(&store, &body, sender))
        })
        .await?;
        Ok(ConversationGql::from(peek))
    }

    /// Stop a running conversation.
    async fn stop_conversation(
        &self,
        ctx: &Context<'_>,
        agent: String,
        run_id: String,
    ) -> async_graphql::Result<bool> {
        super::require_acl(ctx, true, "stopConversation", Some(&agent))?;
        let store = app_ctx(ctx)?.agents.clone();
        let caller = caller_opt(ctx);
        let payload = serde_json::json!({ "name": agent, "run_id": run_id });
        run_blocking(move || {
            let body = serde_json::to_vec(&payload).map_err(|e| e.to_string())?;
            let sender = caller.as_ref().map(super::GraphqlCaller::as_fleet_sender);
            decode_handler_ok(stop_run(&store, &body, sender))
        })
        .await
    }

    /// Delete a conversation.
    async fn delete_conversation(
        &self,
        ctx: &Context<'_>,
        agent: String,
        run_id: String,
    ) -> async_graphql::Result<bool> {
        super::require_acl(ctx, true, "deleteConversation", Some(&agent))?;
        let store = app_ctx(ctx)?.agents.clone();
        let caller = caller_opt(ctx);
        let payload = serde_json::json!({ "name": agent, "run_id": run_id });
        run_blocking(move || {
            let body = serde_json::to_vec(&payload).map_err(|e| e.to_string())?;
            let sender = caller.as_ref().map(super::GraphqlCaller::as_fleet_sender);
            decode_handler_ok(delete_run(&store, &body, sender))
        })
        .await
    }

    /// Hide or unhide a conversation from the chat rail.
    async fn hide_conversation(
        &self,
        ctx: &Context<'_>,
        agent: String,
        run_id: String,
        hidden: bool,
    ) -> async_graphql::Result<bool> {
        super::require_acl(ctx, true, "hideConversation", Some(&agent))?;
        let store = app_ctx(ctx)?.agents.clone();
        let caller = caller_opt(ctx);
        let payload = serde_json::json!({ "name": agent, "run_id": run_id, "hidden": hidden });
        run_blocking(move || {
            let body = serde_json::to_vec(&payload).map_err(|e| e.to_string())?;
            let sender = caller.as_ref().map(super::GraphqlCaller::as_fleet_sender);
            decode_handler_ok(hide_run(&store, &body, sender))
        })
        .await
    }

    /// Star or unstar a conversation.
    async fn star_conversation(
        &self,
        ctx: &Context<'_>,
        agent: String,
        run_id: String,
        starred: bool,
    ) -> async_graphql::Result<bool> {
        super::require_acl(ctx, true, "starConversation", Some(&agent))?;
        let store = app_ctx(ctx)?.agents.clone();
        let payload = serde_json::json!({ "name": agent, "run_id": run_id, "starred": starred });
        run_blocking(move || {
            let body = serde_json::to_vec(&payload).map_err(|e| e.to_string())?;
            decode_handler_ok(star_run(&store, &body))
        })
        .await
    }

    /// Rename a conversation.
    async fn rename_conversation(
        &self,
        ctx: &Context<'_>,
        agent: String,
        run_id: String,
        title: String,
    ) -> async_graphql::Result<bool> {
        super::require_acl(ctx, true, "renameConversation", Some(&agent))?;
        let store = app_ctx(ctx)?.agents.clone();
        let payload = serde_json::json!({ "name": agent, "run_id": run_id, "title": title });
        run_blocking(move || {
            let body = serde_json::to_vec(&payload).map_err(|e| e.to_string())?;
            decode_handler_ok(rename_run(&store, &body))
        })
        .await
    }

    /// Cancel a queued message in a conversation and return the updated snapshot.
    #[allow(clippy::too_many_arguments)]
    async fn cancel_queued_message(
        &self,
        ctx: &Context<'_>,
        agent: String,
        run_id: String,
        index: usize,
        limit: Option<usize>,
        fold: Option<bool>,
        visible_events: Option<Vec<String>>,
        hidden_events: Option<Vec<String>>,
    ) -> async_graphql::Result<ConversationGql> {
        super::require_acl(ctx, true, "cancelQueuedMessage", Some(&agent))?;
        let store = app_ctx(ctx)?.agents.clone();
        let mut payload = serde_json::Map::new();
        payload.insert("name".into(), serde_json::Value::String(agent));
        payload.insert("run_id".into(), serde_json::Value::String(run_id));
        payload.insert("index".into(), serde_json::json!(index));
        if let Some(limit) = limit {
            payload.insert("limit".into(), serde_json::json!(limit));
        }
        if let Some(fold) = fold {
            payload.insert("fold".into(), serde_json::json!(fold));
        }
        if let Some(visible) = visible_events {
            payload.insert("visible_events".into(), serde_json::json!(visible));
        }
        if let Some(hidden) = hidden_events {
            payload.insert("hidden_events".into(), serde_json::json!(hidden));
        }
        let peek: AgentPeek = run_blocking(move || {
            let body = serde_json::to_vec(&payload).map_err(|e| e.to_string())?;
            decode_handler(unqueue_run(&store, &body))
        })
        .await?;
        Ok(ConversationGql::from(peek))
    }

    /// Rewind a conversation to just before user message `seq` and return the updated snapshot.
    #[allow(clippy::too_many_arguments)]
    async fn rewind_conversation(
        &self,
        ctx: &Context<'_>,
        agent: String,
        run_id: String,
        seq: usize,
        limit: Option<usize>,
        fold: Option<bool>,
        visible_events: Option<Vec<String>>,
        hidden_events: Option<Vec<String>>,
    ) -> async_graphql::Result<ConversationGql> {
        super::require_acl(ctx, true, "rewindConversation", Some(&agent))?;
        let store = app_ctx(ctx)?.agents.clone();
        let mut payload = serde_json::Map::new();
        payload.insert("name".into(), serde_json::Value::String(agent));
        payload.insert("run_id".into(), serde_json::Value::String(run_id));
        payload.insert("seq".into(), serde_json::json!(seq));
        if let Some(limit) = limit {
            payload.insert("limit".into(), serde_json::json!(limit));
        }
        if let Some(fold) = fold {
            payload.insert("fold".into(), serde_json::json!(fold));
        }
        if let Some(visible) = visible_events {
            payload.insert("visible_events".into(), serde_json::json!(visible));
        }
        if let Some(hidden) = hidden_events {
            payload.insert("hidden_events".into(), serde_json::json!(hidden));
        }
        let peek: AgentPeek = run_blocking(move || {
            let body = serde_json::to_vec(&payload).map_err(|e| e.to_string())?;
            decode_handler(rewind_conversation(&store, &body))
        })
        .await?;
        Ok(ConversationGql::from(peek))
    }

    /// Answer a pending Ask question on a conversation and return the updated snapshot.
    #[allow(clippy::too_many_arguments)]
    async fn answer_question(
        &self,
        ctx: &Context<'_>,
        agent: String,
        run_id: String,
        ask: String,
        replies: Vec<String>,
        limit: Option<usize>,
        fold: Option<bool>,
        visible_events: Option<Vec<String>>,
        hidden_events: Option<Vec<String>>,
    ) -> async_graphql::Result<ConversationGql> {
        super::require_acl(ctx, true, "answerQuestion", Some(&agent))?;
        let store = app_ctx(ctx)?.agents.clone();
        let mut payload = serde_json::Map::new();
        payload.insert("name".into(), serde_json::Value::String(agent));
        payload.insert("run_id".into(), serde_json::Value::String(run_id));
        payload.insert("ask".into(), serde_json::Value::String(ask));
        payload.insert("replies".into(), serde_json::json!(replies));
        if let Some(limit) = limit {
            payload.insert("limit".into(), serde_json::json!(limit));
        }
        if let Some(fold) = fold {
            payload.insert("fold".into(), serde_json::json!(fold));
        }
        if let Some(visible) = visible_events {
            payload.insert("visible_events".into(), serde_json::json!(visible));
        }
        if let Some(hidden) = hidden_events {
            payload.insert("hidden_events".into(), serde_json::json!(hidden));
        }
        let peek: AgentPeek = run_blocking(move || {
            let body = serde_json::to_vec(&payload).map_err(|e| e.to_string())?;
            decode_handler(answer_run(&store, &body))
        })
        .await?;
        Ok(ConversationGql::from(peek))
    }

    /// Cancel/ignore a pending await on a conversation and return the remaining awaits.
    async fn ignore_await(
        &self,
        ctx: &Context<'_>,
        agent: String,
        run_id: String,
        id: String,
    ) -> async_graphql::Result<Json<serde_json::Value>> {
        super::require_acl(ctx, true, "ignoreAwait", Some(&agent))?;
        let store = app_ctx(ctx)?.agents.clone();
        let payload = serde_json::json!({ "name": agent, "run_id": run_id, "id": id });
        let value: serde_json::Value = run_blocking(move || {
            let body = serde_json::to_vec(&payload).map_err(|e| e.to_string())?;
            decode_handler(ignore_await(&store, &body))
        })
        .await?;
        Ok(Json(value))
    }
}

#[cfg(test)]
mod tests {
    use adi_agents::store::{AskRequest, Choice, Question, SessionStore};
    use adi_agents::{Agents, Backend, RunOverrides, awaits};
    use adi_config::Config;

    use super::super::test_support::test_schema;
    use super::super::{AppSchema, execute_http};
    use crate::handlers::{agents, all_agent_runs, save_agent};
    use crate::types::{AgentDto, AgentRunInfo, AgentsState, AllAgentRuns};

    /// Every `Agent` field a REST row carries too, aliased to the name it has there, so a row of a
    /// GraphQL answer decodes as the [`AgentDto`] it was built from and the two compare whole.
    const AGENT_ROW: &str = "name backend arguments executor tags starred project avatar \
        avatar_url: avatarUrl bin_tools: binTools mcp prelude knowledge memory dispatch \
        can_spawn: canSpawn spawned_by: spawnedBy backends secrets path env \
        created_by: createdBy created_at: createdAt updated_at: updatedAt unattended pycode tscode \
        code_only: codeOnly adi_reports: adiReports runnable running state \
        at_run_limit: atRunLimit caps";

    /// [`AGENT_ROW`]'s counterpart for a run, decoding as the [`AgentRunInfo`] it was built from.
    const RUN_ROW: &str = "run_id: id caps started_at: startedAt last_activity: lastActivity \
        message title agent_title: agentTitle running state hidden starred \
        launched_by: launchedBy overrides pending_question: pendingQuestion outcome awaits";

    /// A second handle on the store `test_schema` built its schema over: the registry is the
    /// directory, so what this one saves is what the resolvers list.
    fn store_in(dir: &tempfile::TempDir) -> Agents {
        Agents::with_config(Config::with_root(dir.path().to_path_buf()))
    }

    fn save(store: &Agents, agent: &serde_json::Value) {
        let saved = save_agent(store, agent.to_string().as_bytes(), None);
        assert_eq!(saved.status, 200, "{}", saved.body);
    }

    /// Registers `lead` and `worker`, opens one conversation of `worker`'s, and answers its id.
    ///
    /// `lead` may launch `worker`, which puts a match count on one row and a `spawned_by` entry on
    /// the other: the two fields no row can take from its own definition, only from the whole
    /// listing.
    fn seed(store: &Agents) -> String {
        save(
            store,
            &serde_json::json!({
                "name": "lead", "backend": "pty:claude",
                "arguments": { "model": "opus", "system_prompt": "Say \"done\".\nThen stop." },
                "tags": ["prod"], "starred": true, "project": "acme", "avatar": "preset:fox",
                "prelude": ["git status"], "can_spawn": ["worker"],
                "path": ["~/bin"], "env": { "NODE_ENV": "test" }, "code_only": "python",
            }),
        );
        save(
            store,
            &serde_json::json!({ "name": "worker", "backend": "harness:adi" }),
        );
        SessionStore::new(store.config().module("sessions").dir())
            .create(
                "worker",
                Backend::from("harness:adi"),
                store.dir(),
                "fix the test",
            )
            .expect("open a session")
            .id
    }

    fn rest_listing(store: &Agents) -> AgentsState {
        serde_json::from_str(&agents(store).body).expect("the REST listing")
    }

    async fn ask(schema: &AppSchema, query: &str) -> serde_json::Value {
        let body = serde_json::json!({ "query": query }).to_string();
        let resp = execute_http(schema, body.as_bytes(), None).await;
        assert_eq!(resp.status, 200, "{}", resp.body);
        serde_json::from_str(&resp.body).expect("a GraphQL response is JSON")
    }

    async fn data(schema: &AppSchema, query: &str) -> serde_json::Value {
        let mut answer = ask(schema, query).await;
        assert!(answer.get("errors").is_none(), "{query}: {answer}");
        answer["data"].take()
    }

    /// The rows at `at` in a GraphQL answer: one, a list of them, or none.
    fn rows<T: serde::de::DeserializeOwned>(data: &serde_json::Value, at: &str) -> Vec<T> {
        let found = match data.pointer(at).cloned().unwrap_or_default() {
            serde_json::Value::Array(rows) => rows,
            serde_json::Value::Null => Vec::new(),
            row => vec![row],
        };
        found
            .into_iter()
            .map(|row| {
                serde_json::from_value(row).expect("a row decodes as what it was built from")
            })
            .collect()
    }

    #[tokio::test]
    async fn agents_state_is_the_listing_rest_answers() {
        let (dir, schema) = test_schema();
        let store = store_in(&dir);
        seed(&store);
        let rest = rest_listing(&store);

        let query = format!(
            "{{ agentsState {{ agents {{ {AGENT_ROW} }} form \
             max_concurrent_runs: maxConcurrentRuns running_runs: runningRuns \
             project_run_limits: projectRunLimits auto_title_enabled: autoTitleEnabled \
             spawn_policy: spawnPolicy spawn_refusals: spawnRefusals }} }}"
        );
        let mut answered = data(&schema, &query).await;
        let state: AgentsState = serde_json::from_value(answered["agentsState"].take())
            .expect("agentsState decodes as the AgentsState it was built from");
        assert_eq!(state, rest);
    }

    /// Wherever else an `Agent` is answered it is the row `GET /api/agents` answers, whole —
    /// including for the two resolvers that want a single agent and still have to read every
    /// definition to say who may launch it.
    #[tokio::test]
    async fn every_resolver_answers_an_agent_as_the_row_rest_answers() {
        let (dir, schema) = test_schema();
        let store = store_in(&dir);
        let run_id = seed(&store);
        let [lead, worker]: [AgentDto; 2] = rest_listing(&store)
            .agents
            .try_into()
            .expect("lead and worker, by name");
        assert_eq!(
            (
                lead.can_spawn.first().map(|rule| rule.matches),
                worker.spawned_by.len()
            ),
            (Some(1), 1),
            "the fixture has to exercise both fields that come from the whole listing"
        );

        let cases = [
            (
                "agents",
                format!("{{ agents {{ {AGENT_ROW} }} }}"),
                "/agents",
                vec![lead.clone(), worker.clone()],
            ),
            (
                "agents(ids:)",
                format!(r#"{{ agents(ids: ["worker", "lead"]) {{ {AGENT_ROW} }} }}"#),
                "/agents",
                vec![worker.clone(), lead.clone()],
            ),
            (
                "activeThreads",
                format!("{{ activeThreads {{ agent {{ {AGENT_ROW} }} }} }}"),
                "/activeThreads/0/agent",
                vec![worker.clone()],
            ),
            (
                "agent",
                format!(r#"{{ agent(name: "lead") {{ {AGENT_ROW} }} }}"#),
                "/agent",
                vec![lead],
            ),
            (
                "conversation",
                format!(
                    r#"{{ conversation(input: {{ agent: "worker", runId: "{run_id}" }}) {{ agent {{ {AGENT_ROW} }} }} }}"#
                ),
                "/conversation/agent",
                vec![worker],
            ),
        ];
        let mut diverged = Vec::new();
        for (resolver, query, at, want) in cases {
            let got: Vec<AgentDto> = rows(&data(&schema, &query).await, at);
            if got != want {
                diverged.push((resolver, got, want));
            }
        }
        assert!(
            diverged.is_empty(),
            "rows that differ from REST's, as (resolver, got, want): {diverged:#?}"
        );
    }

    /// Wherever a run is listed it is the row `GET /api/agents/runs/all` answers, whole. One of
    /// `worker`'s runs here is over and the other is waiting on a person and on a clock, so
    /// between them every optional part of a row is filled in.
    #[tokio::test]
    async fn every_resolver_answers_a_run_as_the_row_rest_answers() {
        let (dir, schema) = test_schema();
        let store = store_in(&dir);
        seed(&store);
        let sessions = SessionStore::new(store.config().module("sessions").dir());
        let waiting = sessions
            .create_as(
                "worker",
                Backend::from("harness:adi"),
                None,
                store.dir(),
                "bump the version",
                "agent:lead",
            )
            .expect("open a session")
            .id;
        let overrides = RunOverrides {
            arguments: [("model".to_string(), "opus".into())].into(),
            unattended: None,
        };
        let ask = AskRequest {
            note: "Both builds are green.".to_string(),
            questions: vec![Question {
                header: "Rollout".to_string(),
                question: "Now or on Monday?".to_string(),
                options: vec![Choice {
                    label: "Now".to_string(),
                    description: "Ships tonight".to_string(),
                }],
                multi_select: false,
            }],
            ..AskRequest::default()
        };
        let wake = awaits::Request {
            note: "the nightly build".to_string(),
            after_seconds: Some(3600),
            ..awaits::Request::default()
        };
        let pending = awaits::Awaits::with_config(store.config().clone());
        sessions
            .set_hidden("worker", &waiting, true)
            .and_then(|_| sessions.set_starred("worker", &waiting, true))
            .and_then(|_| sessions.set_title("worker", &waiting, Some("Release")))
            .and_then(|_| sessions.set_agent_title("worker", &waiting, Some("Version bump")))
            .and_then(|_| sessions.set_overrides("worker", &waiting, &overrides))
            .and_then(|_| sessions.ask("worker", &waiting, &ask))
            .and_then(|_| awaits::register(&pending, "worker", &waiting, &wake))
            .expect("fill in the waiting run");

        let rest = all_agent_runs(&store, None, None, None, None, None);
        let rest: AllAgentRuns = serde_json::from_str(&rest.body).expect("the REST index");
        let by_id = |mut runs: Vec<AgentRunInfo>| {
            runs.sort_by(|a, b| a.run_id.cmp(&b.run_id));
            runs
        };
        let want = by_id(rest.agents.into_iter().flat_map(|a| a.runs).collect());
        assert!(
            matches!(&want[..], [over, held] if over.outcome.is_some()
                && held.pending_question.is_some()
                && !held.awaits.is_empty()),
            "the fixture has to fill in what a run's own state decides: {want:#?}"
        );

        for (query, at) in [
            (
                format!("{{ agents {{ conversations {{ items {{ {RUN_ROW} }} }} }} }}"),
                "/agents/1/conversations/items",
            ),
            (
                format!(
                    r#"{{ agents(ids: ["worker"]) {{ conversations {{ items {{ {RUN_ROW} }} }} }} }}"#
                ),
                "/agents/0/conversations/items",
            ),
            (
                format!("{{ activeThreads {{ {RUN_ROW} }} }}"),
                "/activeThreads",
            ),
        ] {
            let got = by_id(rows(&data(&schema, &query).await, at));
            assert_eq!(got, want, "{query}");
        }
    }

    /// `agents(ids:)` reads the runs of the agents it names and of no others. The answer cannot
    /// show which it read, but the store can: a run's ending is recorded by the first listing to
    /// come across it.
    #[tokio::test]
    async fn agents_by_id_leaves_every_other_agents_runs_unread() {
        let (dir, schema) = test_schema();
        let store = store_in(&dir);
        let run_id = seed(&store);
        let sessions = SessionStore::new(store.config().module("sessions").dir());

        for (id, read) in [("lead", false), ("worker", true)] {
            let query = format!(r#"{{ agents(ids: ["{id}"]) {{ conversations {{ total }} }} }}"#);
            data(&schema, &query).await;
            let run = sessions.get("worker", &run_id).expect("the seeded run");
            assert_eq!(run.outcome.is_some(), read, "after {query}");
        }
    }

    /// Asks `query` and deletes `worker`'s definition in the middle of it: after the resolver has
    /// listed the definitions, before it has read any runs.
    ///
    /// The moment is held by a named pipe where a pending await would be: the awaits are read
    /// between the two, and neither end of a pipe opens until the other does. The pipe is
    /// unlinked before it is let go of, or the next read of the awaits would wait on it for a
    /// writer that never comes.
    #[cfg(unix)]
    async fn ask_while_worker_is_deleted(
        schema: &AppSchema,
        store: &Agents,
        query: &str,
    ) -> serde_json::Value {
        let awaits = store.config().module("awaits");
        std::fs::create_dir_all(awaits.dir()).expect("the awaits directory");
        let gate = awaits.raw_path("gate.json");
        let made = std::process::Command::new("mkfifo").arg(&gate).status();
        assert!(made.expect("run mkfifo").success());

        let definition = store.dir().join("worker.toml");
        let (deleted, was_deleted) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            let held = std::fs::OpenOptions::new()
                .write(true)
                .open(&gate)
                .expect("open the gate");
            std::fs::remove_file(&definition).expect("delete the definition");
            std::fs::remove_file(&gate).expect("unlink the gate");
            deleted.send(()).expect("the test is still asking");
            drop(held);
        });
        let answer = ask(schema, query).await;
        was_deleted
            .try_recv()
            .expect("the awaits were never read, so nothing was deleted mid-request");
        answer
    }

    /// An answer that carries runs is built from one reading of the definitions. A resolver that
    /// went back to the store for the runs would find `worker` gone: `agents` would answer with an
    /// error where its conversations belong, and `activeThreads` without its thread.
    #[cfg(unix)]
    #[tokio::test]
    async fn an_answer_with_runs_reads_the_definitions_once() {
        let mut reread = Vec::new();
        for query in [
            "{ agents { name conversations { total } } }",
            r#"{ agents(ids: ["worker"]) { name conversations { total } } }"#,
            "{ activeThreads { agent { name backend } } }",
        ] {
            let (dir, schema) = test_schema();
            let store = store_in(&dir);
            seed(&store);
            let want = serde_json::json!({ "data": data(&schema, query).await });
            let got = ask_while_worker_is_deleted(&schema, &store, query).await;
            if got != want {
                reread.push((query, got, want));
            }
        }
        assert!(
            reread.is_empty(),
            "answers a second reading changed, as (query, got, want): {reread:#?}"
        );
    }

    /// A listing the store cannot read is the same sentence from GraphQL as from REST — and no
    /// reason to refuse `conversation`, which wants the listing only to say more about the agent
    /// a peek has already named.
    #[tokio::test]
    async fn an_unreadable_listing_fails_as_rest_does_and_conversation_answers_without_it() {
        let (dir, schema) = test_schema();
        let store = store_in(&dir);
        save(
            &store,
            &serde_json::json!({ "name": "worker", "backend": "harness:adi" }),
        );
        std::fs::write(store.dir().join("broken.toml"), "name = [")
            .expect("plant a definition that is not TOML");

        let rest = agents(&store);
        assert_eq!(rest.status, 500, "{}", rest.body);
        let mut refused: serde_json::Value =
            serde_json::from_str(&rest.body).expect("a REST error is JSON");
        let refusal = refused["error"].take();
        assert!(refusal.is_string(), "{}", rest.body);

        for query in [
            "{ agentsState { spawnPolicy } }",
            "{ agents { name } }",
            "{ activeThreads { id } }",
            r#"{ agent(name: "worker") { name } }"#,
        ] {
            let answer = ask(&schema, query).await;
            assert_eq!(answer["errors"][0]["message"], refusal, "{query}: {answer}");
        }

        let unlisted = data(
            &schema,
            r#"{ conversation(input: { agent: "worker", runId: "r1" }) { agent { name backend } } }"#,
        )
        .await;
        assert_eq!(
            unlisted["conversation"]["agent"],
            serde_json::json!({ "name": "worker", "backend": "" })
        );
    }

    #[tokio::test]
    async fn agents_and_conversations_queries_succeed_on_empty_store() {
        let (_dir, schema) = test_schema();

        let agents_resp = execute_http(
            &schema,
            br#"{"query":"{ agents { name backend running } agentsState { autoTitleEnabled spawnPolicy } }"}"#,
            None,
        )
        .await;
        assert_eq!(agents_resp.status, 200);
        let agents_json: serde_json::Value = serde_json::from_str(&agents_resp.body).expect("json");
        assert!(agents_json.get("errors").is_none(), "{}", agents_resp.body);
        assert!(agents_json["data"]["agents"].is_array());

        let convs_resp = execute_http(
            &schema,
            br#"{"query":"{ agents { id name image conversations(limit: 5, offset: 0, hidden: false) { total limit offset hasNext hasPrev nextOffset prevOffset items { id title } } } }"}"#,
            None,
        )
        .await;
        assert_eq!(convs_resp.status, 200);
        let convs_json: serde_json::Value = serde_json::from_str(&convs_resp.body).expect("json");
        assert!(convs_json.get("errors").is_none(), "{}", convs_resp.body);
        assert!(convs_json["data"]["agents"].is_array());

        let active_resp = execute_http(
            &schema,
            br#"{"query":"{ activeThreads { __typename id agent { name starred project } title message startedAt lastActivity running state hidden starred launchedBy overrides askingUser interactive answerable caps pendingQuestion outcome awaits } }"}"#,
            None,
        )
        .await;
        assert_eq!(active_resp.status, 200);
        let active_json: serde_json::Value = serde_json::from_str(&active_resp.body).expect("json");
        assert!(active_json.get("errors").is_none(), "{}", active_resp.body);
        assert!(active_json["data"]["activeThreads"].is_array());
    }

    #[tokio::test]
    async fn active_threads_supports_agent_filter_and_min_count_backfill() {
        let (dir, schema) = test_schema();
        let store = store_in(&dir);
        for name in ["slava-base", "other-agent"] {
            let saved = save_agent(
                &store,
                serde_json::to_vec(&serde_json::json!({
                    "name": name,
                    "backend": "harness:adi",
                }))
                .expect("json")
                .as_slice(),
                None,
            );
            assert_eq!(saved.status, 200, "{}", saved.body);
        }

        let sessions = SessionStore::new(store.config().module("sessions").dir());
        for i in 0..4 {
            sessions
                .create_as(
                    "slava-base",
                    Backend::from("harness:adi"),
                    None,
                    store.dir(),
                    &format!("slava thread {i}"),
                    "human",
                )
                .expect("create slava run");
        }
        for i in 0..3 {
            sessions
                .create_as(
                    "other-agent",
                    Backend::from("harness:adi"),
                    None,
                    store.dir(),
                    &format!("other thread {i}"),
                    "human",
                )
                .expect("create other run");
        }

        // Wait 2ms so `recentMs: 0` places all finished threads outside the recent window.
        tokio::time::sleep(std::time::Duration::from_millis(2)).await;

        // Legacy behavior (no minCount): returns 0 when all runs are older than `recentMs`.
        let legacy = data(
            &schema,
            r#"{ activeThreads(recentMs: 0, agents: ["slava-base"]) { id agent { name } } }"#,
        )
        .await;
        assert_eq!(legacy["activeThreads"].as_array().expect("arr").len(), 0);

        // Folder-scoped backfill (`agents: ["slava-base"], minCount: 2`) returns only 2 slava-base threads.
        let paged = data(
            &schema,
            r#"{ activeThreads(recentMs: 0, agents: ["slava-base"], minCount: 2) { id agent { name } } }"#,
        )
        .await;
        let paged_rows = paged["activeThreads"].as_array().expect("arr");
        assert_eq!(paged_rows.len(), 2);
        assert!(
            paged_rows
                .iter()
                .all(|row| row["agent"]["name"] == "slava-base")
        );

        // Requesting minCount: 10 returns all 4 slava-base threads and never leaks other-agent.
        let full = data(
            &schema,
            r#"{ activeThreads(recentMs: 0, agents: ["slava-base"], minCount: 10) { id agent { name } } }"#,
        )
        .await;
        let full_rows = full["activeThreads"].as_array().expect("arr");
        assert_eq!(full_rows.len(), 4);
        assert!(
            full_rows
                .iter()
                .all(|row| row["agent"]["name"] == "slava-base")
        );

        // Empty agents list returns empty immediately.
        let empty = data(
            &schema,
            r#"{ activeThreads(recentMs: 0, agents: [], minCount: 10) { id } }"#,
        )
        .await;
        assert_eq!(empty["activeThreads"].as_array().expect("arr").len(), 0);
    }

    #[tokio::test]
    async fn active_threads_cursor_delta_pagination_skips_unfetched_history() {
        let (dir, schema) = test_schema();
        let store = store_in(&dir);
        let saved = save_agent(
            &store,
            serde_json::to_vec(&serde_json::json!({
                "name": "worker",
                "backend": "harness:adi",
            }))
            .expect("json")
            .as_slice(),
            None,
        );
        assert_eq!(saved.status, 200, "{}", saved.body);

        let sessions = SessionStore::new(store.config().module("sessions").dir());
        let mut created_ids = Vec::new();
        for i in 0..5 {
            let rec = sessions
                .create_as(
                    "worker",
                    Backend::from("harness:adi"),
                    None,
                    store.dir(),
                    &format!("thread {i}"),
                    "human",
                )
                .expect("create run");
            created_ids.push(rec.id);
        }
        tokio::time::sleep(std::time::Duration::from_millis(2)).await;

        // Page 0: request only 2 older backfill threads.
        let page0 = data(
            &schema,
            r#"{ activeThreads(recentMs: 0, minCount: 2) { id lastActivity } }"#,
        )
        .await;
        let rows0 = page0["activeThreads"].as_array().expect("arr");
        assert_eq!(rows0.len(), 2);
        let ids0: Vec<String> = rows0
            .iter()
            .map(|r| r["id"].as_str().expect("id").to_string())
            .collect();

        // Proof that older runs were NOT scanned/hydrated: runs outside page 0 still have no outcome.
        for id in &created_ids {
            let rec = sessions.get("worker", id).expect("session");
            if ids0.contains(id) {
                assert!(rec.outcome.is_some(), "page 0 row {id} should be hydrated");
            } else {
                assert!(
                    rec.outcome.is_none(),
                    "unfetched row {id} must remain unread on page 0"
                );
            }
        }

        // Page 1: cursor delta fetch strictly after the last item of page 0 (limit 2).
        let last0 = rows0.last().expect("last0");
        let cursor0_ts = last0["lastActivity"].as_u64().expect("ts");
        let cursor0_id = last0["id"].as_str().expect("id");
        let page1 = data(
            &schema,
            &format!(
                r#"{{ activeThreads(recentMs: 0, beforeLastActivity: {cursor0_ts}, beforeId: "{cursor0_id}", limit: 2) {{ id lastActivity }} }}"#
            ),
        )
        .await;
        let rows1 = page1["activeThreads"].as_array().expect("arr");
        assert_eq!(rows1.len(), 2);
        let ids1: Vec<String> = rows1
            .iter()
            .map(|r| r["id"].as_str().expect("id").to_string())
            .collect();
        for id in &ids1 {
            assert!(!ids0.contains(id), "page 1 duplicated page 0 id {id}");
        }

        // Page 2: remaining 1 thread.
        let last1 = rows1.last().expect("last1");
        let cursor1_ts = last1["lastActivity"].as_u64().expect("ts");
        let cursor1_id = last1["id"].as_str().expect("id");
        let page2 = data(
            &schema,
            &format!(
                r#"{{ activeThreads(recentMs: 0, beforeLastActivity: {cursor1_ts}, beforeId: "{cursor1_id}", limit: 2) {{ id lastActivity }} }}"#
            ),
        )
        .await;
        let rows2 = page2["activeThreads"].as_array().expect("arr");
        assert_eq!(rows2.len(), 1);
        let id2 = rows2[0]["id"].as_str().expect("id").to_string();
        assert!(!ids0.contains(&id2) && !ids1.contains(&id2));

        // Page 3: exhausted -> empty.
        let cursor2_ts = rows2[0]["lastActivity"].as_u64().expect("ts");
        let page3 = data(
            &schema,
            &format!(
                r#"{{ activeThreads(recentMs: 0, beforeLastActivity: {cursor2_ts}, beforeId: "{id2}", limit: 2) {{ id }} }}"#
            ),
        )
        .await;
        assert_eq!(page3["activeThreads"].as_array().expect("arr").len(), 0);
    }

    #[tokio::test]
    async fn active_threads_backfills_min_count_in_addition_to_active_and_filters_hidden_and_launcher()
     {
        let (dir, schema) = test_schema();
        let store = store_in(&dir);
        for name in ["alpha", "beta"] {
            let saved = save_agent(
                &store,
                serde_json::to_vec(&serde_json::json!({
                    "name": name,
                    "backend": "harness:adi",
                }))
                .expect("json")
                .as_slice(),
                None,
            );
            assert_eq!(saved.status, 200, "{}", saved.body);
        }

        let sessions = SessionStore::new(store.config().module("sessions").dir());
        let awaits = adi_agents::awaits::Awaits::with_config(store.config().clone());

        // 18 finished human-started runs on alpha, 2 of which are hidden.
        let mut hidden_ids = Vec::new();
        for i in 0..18 {
            let rec = sessions
                .create_as(
                    "alpha",
                    Backend::from("harness:adi"),
                    None,
                    store.dir(),
                    &format!("alpha human {i}"),
                    "human",
                )
                .expect("create human run");
            if i == 2 || i == 5 {
                sessions.set_hidden("alpha", &rec.id, true).expect("hide");
                hidden_ids.push(rec.id);
            }
        }
        // Non-"me" runs on alpha (automation, subagent, other human) must be excluded by filter: "me".
        let auto_rec = sessions
            .create_as(
                "alpha",
                Backend::from("harness:adi"),
                None,
                store.dir(),
                "alpha cron",
                "automation",
            )
            .expect("create auto");
        let sub_rec = sessions
            .create_as(
                "alpha",
                Backend::from("harness:adi"),
                None,
                store.dir(),
                "alpha subagent",
                "agent:beta",
            )
            .expect("create sub");
        let other_human = sessions
            .create_as(
                "alpha",
                Backend::from("harness:adi"),
                None,
                store.dir(),
                "alpha teammate",
                "human:teammate@peer",
            )
            .expect("create teammate");
        // Another agent's run (excluded when filtering by agents: ["alpha"]).
        let beta_rec = sessions
            .create_as(
                "beta",
                Backend::from("harness:adi"),
                None,
                store.dir(),
                "beta human",
                "human",
            )
            .expect("create beta");

        // 2 active (awaiting) human runs on alpha, plus 1 hidden awaiting run that must stay hidden.
        let mut active_ids = Vec::new();
        for i in 0..2 {
            let rec = sessions
                .create_as(
                    "alpha",
                    Backend::from("harness:adi"),
                    None,
                    store.dir(),
                    &format!("alpha awaiting {i}"),
                    "human",
                )
                .expect("create awaiting");
            adi_agents::awaits::register(
                &awaits,
                "alpha",
                &rec.id,
                &adi_agents::awaits::Request {
                    note: format!("wait {i}"),
                    after_seconds: Some(3600),
                    ..Default::default()
                },
            )
            .expect("create await");
            active_ids.push(rec.id);
        }
        let hidden_awaiting = sessions
            .create_as(
                "alpha",
                Backend::from("harness:adi"),
                None,
                store.dir(),
                "alpha hidden awaiting",
                "human",
            )
            .expect("create hidden awaiting");
        sessions
            .set_hidden("alpha", &hidden_awaiting.id, true)
            .expect("hide awaiting");
        adi_agents::awaits::register(
            &awaits,
            "alpha",
            &hidden_awaiting.id,
            &adi_agents::awaits::Request {
                note: "hidden wait".into(),
                after_seconds: Some(3600),
                ..Default::default()
            },
        )
        .expect("create hidden await");

        tokio::time::sleep(std::time::Duration::from_millis(2)).await;

        let res = data(
            &schema,
            r#"{ activeThreads(recentMs: 0, hidden: false, filter: "me", agents: ["alpha"], minCount: 15) { id agent { name } hidden launchedBy awaits } }"#,
        )
        .await;
        let rows = res["activeThreads"].as_array().expect("arr");
        // 2 active awaiting runs at the top + 15 backfilled inactive runs = 17 total.
        assert_eq!(rows.len(), 17, "expected 2 active + 15 inactive rows");

        let ids: Vec<&str> = rows.iter().map(|r| r["id"].as_str().expect("id")).collect();
        // Top 2 rows must be the 2 active awaiting runs.
        for row in &rows[..2] {
            assert!(
                !row["awaits"].as_array().expect("awaits").is_empty(),
                "top rows must be active awaiting threads"
            );
        }
        for row in &rows[2..] {
            assert!(
                row["awaits"].as_array().expect("awaits").is_empty(),
                "rows after active threads must be inactive recent threads"
            );
        }
        for active_id in &active_ids {
            assert!(ids[..2].contains(&active_id.as_str()));
        }
        // Hidden, non-me, and other-agent runs must never appear.
        for hid in &hidden_ids {
            assert!(!ids.contains(&hid.as_str()), "hidden run {hid} leaked");
        }
        assert!(!ids.contains(&hidden_awaiting.id.as_str()));
        assert!(!ids.contains(&auto_rec.id.as_str()));
        assert!(!ids.contains(&sub_rec.id.as_str()));
        assert!(!ids.contains(&other_human.id.as_str()));
        assert!(!ids.contains(&beta_rec.id.as_str()));
        assert!(rows.iter().all(|r| r["agent"]["name"] == "alpha"));
        assert!(rows.iter().all(|r| r["hidden"] == false));
    }
}
