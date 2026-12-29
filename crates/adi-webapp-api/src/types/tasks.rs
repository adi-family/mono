use serde::{Deserialize, Serialize};

// ---- tasks (the task tree under ~/.adi/mono/tasks/tasks.json) ------------------------

/// One task, flattened for the wire. `status` is the stored lifecycle state
/// (`open`/`done`/`archived`); `effective` is the computed status
/// (`ready`/`blocked`/`done`/`archived`, derived from the stored state plus direct children).
/// `parent` is the id of the parent task, if any — the client rebuilds the tree from these links.
// Not `Eq`: `input`/`output_schema`/`result` carry `serde_json::Value`, which is `PartialEq` but
// not `Eq`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct TaskRow {
    pub id: String,
    pub title: String,
    #[serde(default)]
    pub details: Option<String>,
    pub status: String,
    pub effective: String,
    #[serde(default)]
    pub project: Option<String>,
    /// Where this task's work happens — the directory a run picking it up should start in, or
    /// `None` when the task has no opinion and the run starts where its agent is defined to.
    #[serde(default)]
    pub cwd: Option<String>,
    #[serde(default)]
    pub parent: Option<String>,
    /// Ids of tasks that block this task.
    #[serde(default)]
    pub blocked_by: Vec<String>,
    /// Ids of tasks blocked by this task (derived inverse of `blocked_by`).
    #[serde(default)]
    pub blocks: Vec<String>,
    #[serde(default)]
    pub tag: Option<String>,
    #[serde(default)]
    pub assignee: Option<String>,
    pub children_total: usize,
    pub children_open: usize,
    /// Number of tasks in `blocked_by` whose stored status is `open`.
    #[serde(default)]
    pub blocked_by_open: usize,
    pub created_at: u64,
    pub updated_at: u64,
    /// Optional planned start time (Unix epoch seconds).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub start_at: Option<u64>,
    /// Optional planned due / end time (Unix epoch seconds).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub due_at: Option<u64>,
    /// The input a run picking this up was given — a workflow's `ctx.task` most often. `None` for
    /// an ordinary task, whose instructions are [`details`](Self::details) alone.
    #[serde(default)]
    pub input: Option<serde_json::Value>,
    /// The JSON Schema a `--result`/the panel's own completion form must satisfy — spec section
    /// F: a person task's `output_schema` is what the panel renders a form from. `None` means
    /// `complete` accepts anything (or nothing).
    #[serde(default)]
    pub output_schema: Option<serde_json::Value>,
    /// The value this task was completed with, once validated — `None` until completion.
    #[serde(default)]
    pub result: Option<serde_json::Value>,
    /// Why an agent gave up on this task, if one has — a fact, not a status (`status` stays
    /// `open`); see `adi_tasks::Task::give_up_reason`'s own doc for why.
    #[serde(default)]
    pub give_up_reason: Option<String>,
    /// The workflow run this task is a step of, or `None` for a task nobody's workflow owns.
    #[serde(default)]
    pub workflow_run: Option<String>,
}

/// `GET /api/tasks` — every task in the tree as a flat list, ordered by task number. The client
/// nests them into a tree by `parent`.
// Not `Eq`: `TaskRow` carries `serde_json::Value` fields, which are `PartialEq` but not `Eq`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct TasksState {
    pub tasks: Vec<TaskRow>,
}

/// Request body creating a task — `POST /api/tasks/create`. Only `title` is required; a given
/// `parent` must be an existing task id (which makes the new task a subtask). The create endpoint
/// returns a fresh [`TasksState`], so the client refreshes the tree from one round-trip.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct NewTask {
    pub title: String,
    #[serde(default)]
    pub details: Option<String>,
    #[serde(default)]
    pub project: Option<String>,
    #[serde(default)]
    pub tag: Option<String>,
    #[serde(default)]
    pub parent: Option<String>,
    /// Optional ids of tasks that block this task.
    #[serde(default)]
    pub blocked_by: Vec<String>,
    /// Where this task's work happens (`~` allowed). Omitted, a subtask inherits its parent's.
    #[serde(default)]
    pub cwd: Option<String>,
    /// Optional assignee (agent or person name).
    #[serde(default)]
    pub assignee: Option<String>,
    /// Optional planned start time (Unix epoch seconds).
    #[serde(default)]
    pub start_at: Option<u64>,
    /// Optional planned due / end time (Unix epoch seconds).
    #[serde(default)]
    pub due_at: Option<u64>,
}

/// Request body editing a task's mutable fields — `POST /api/tasks/update`. Absent (`None`) fields
/// are left unchanged; `Some("")` clears an optional field (or detaches `parent` to root). Returns
/// a fresh [`TasksState`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct UpdateTask {
    pub id: String,
    #[serde(default)]
    pub title: Option<String>,
    #[serde(default)]
    pub details: Option<String>,
    #[serde(default)]
    pub tag: Option<String>,
    #[serde(default)]
    pub assignee: Option<String>,
    #[serde(default)]
    pub cwd: Option<String>,
    #[serde(default)]
    pub parent: Option<String>,
    /// Replacement list of blocking task ids; omit to leave unchanged, `[]` to clear all.
    #[serde(default)]
    pub blocked_by: Option<Vec<String>>,
    /// Planned start time (Unix epoch seconds); omit to leave unchanged, `null` to clear.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_opt_opt_u64"
    )]
    pub start_at: Option<Option<u64>>,
    /// Planned due / end time (Unix epoch seconds); omit to leave unchanged, `null` to clear.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_opt_opt_u64"
    )]
    pub due_at: Option<Option<u64>>,
}

/// Deserialize an optional nullable `u64` field so JSON distinguishes an absent field (`None`)
/// from an explicit `null` (`Some(None)`) or a timestamp (`Some(Some(ts))`).
#[allow(clippy::option_option)]
fn deserialize_opt_opt_u64<'de, D>(deserializer: D) -> Result<Option<Option<u64>>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    Ok(Some(Option::<u64>::deserialize(deserializer)?))
}

/// Request body for `POST /api/tasks/blockers/add` and `POST /api/tasks/blockers/remove`.
/// Returns a fresh [`TasksState`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TaskBlockerRef {
    pub id: String,
    pub blocker_id: String,
}

/// `GET /api/tasks/conversations` — count of linked agent conversations per task id, plus the
/// names of any agents currently running a conversation linked to that task.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TaskConversationsState {
    pub counts: std::collections::BTreeMap<String, usize>,
    #[serde(default, skip_serializing_if = "std::collections::BTreeMap::is_empty")]
    pub running_agents: std::collections::BTreeMap<String, Vec<String>>,
}

/// One conversation linked to a task, for `GET /api/tasks/detail`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TaskConversationDto {
    pub agent: String,
    pub run_id: String,
    pub title: String,
    pub preview: String,
    pub turn_count: usize,
    /// Unix milliseconds of the conversation's last activity (or start).
    pub last_activity: u64,
    pub running: bool,
}

/// One event in a task's activity timeline, for `GET /api/tasks/detail`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TaskActivityDto {
    /// One of `"created"`, `"subtask"`, `"message"`, `"status"`, `"updated"`.
    pub kind: String,
    pub what: String,
    /// Unix seconds when the event occurred.
    pub at: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub related_task_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub run_id: Option<String>,
}

/// One comment attached to a task, for `GET /api/tasks/detail` and `GET /api/tasks/comments`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TaskCommentDto {
    pub id: String,
    pub task_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub author: Option<String>,
    pub body: String,
    /// Unix seconds when the comment was created.
    pub created_at: u64,
}

/// `GET /api/tasks/comments?id=<id>` — comments on one task in chronological order.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TaskCommentsState {
    pub id: String,
    pub comments: Vec<TaskCommentDto>,
}

/// Request body for `POST /api/tasks/comments/add`. Returns a fresh [`TaskCommentsState`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AddTaskComment {
    pub id: String,
    pub body: String,
    #[serde(default)]
    pub author: Option<String>,
}

/// Request body for `POST /api/tasks/comments/delete`. Returns a fresh [`TaskCommentsState`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DeleteTaskComment {
    pub id: String,
    pub comment_id: String,
}

/// `GET /api/tasks/detail?id=<id>` — linked conversations, comments, and activity timeline for one task.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TaskDetailState {
    pub id: String,
    pub conversations: Vec<TaskConversationDto>,
    pub activity: Vec<TaskActivityDto>,
    #[serde(default)]
    pub comments: Vec<TaskCommentDto>,
}

/// Request body naming one task — `POST /api/tasks/archive` and `POST /api/tasks/reopen`. Both
/// return a fresh [`TasksState`], so the client refreshes the tree from one round-trip. `cascade`
/// applies only to archive: when set, the task's open descendants are archived along with it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TaskRef {
    pub id: String,
    #[serde(default)]
    pub cascade: bool,
}

/// Request body for `POST /api/tasks/complete` — spec section F: a person's own form, rendered
/// from [`TaskRow::output_schema`], submits here exactly like `adi-mono tasks complete --result`.
/// Validated server-side against the same `output_schema`; a mismatch refuses with the JSON
/// pointer path the server-side validator names, same as the CLI. Returns a fresh [`TasksState`].
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct CompleteTask {
    pub id: String,
    /// Omit for a task with no `output_schema` (nothing to validate); required otherwise.
    #[serde(default)]
    pub result: Option<serde_json::Value>,
}

/// Request body for `POST /api/tasks/give-up` — the panel's form of `adi-mono tasks give-up
/// --reason`. Stores a fact (`give_up_reason`); `status` is left exactly as it was. Returns a
/// fresh [`TasksState`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct GiveUpTask {
    pub id: String,
    pub reason: String,
}
