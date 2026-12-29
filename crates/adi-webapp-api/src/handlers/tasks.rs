use adi_agents::Agents;
use adi_events::Events;
use adi_tasks::{
    Error as TaskStoreError, NewTask as StoreNewTask, TaskComment, TaskPatch, TaskView, Tasks,
};

use crate::types::{
    AddTaskComment, CompleteTask, DeleteTaskComment, GiveUpTask, NewTask, TaskActivityDto,
    TaskBlockerRef, TaskCommentDto, TaskCommentsState, TaskConversationDto, TaskConversationsState,
    TaskDetailState, TaskRef, TaskRow, TasksState, UpdateTask,
};

use super::response::{FromBody, Response, error, mutate, ok_json};

/// `GET /api/tasks` — the whole task tree as a flat list, ordered by task number so a parent
/// precedes the children created after it. The client nests them into a tree by `parent`.
#[must_use]
pub fn tasks(store: &Tasks) -> Response {
    match tasks_state(store) {
        Ok(state) => ok_json(&state),
        Err(e) => Response::from(&e),
    }
}

/// The full task tree as data, shared by the REST and GraphQL endpoints.
///
/// # Errors
/// Whatever [`Tasks::list`] returns.
pub fn tasks_state(store: &Tasks) -> Result<TasksState, TaskStoreError> {
    let mut views = store.list(None, None, None, None)?;
    views.sort_by(|a, b| a.order(b));
    Ok(TasksState {
        tasks: views.iter().map(task_row).collect(),
    })
}

/// Owner namespace stamped into `attachments.agent` for images embedded in task details or
/// comments, keeping them out of the 24-hour unclaimed upload sweep until the task is deleted.
pub const TASK_ATTACHMENT_OWNER: &str = "__task__";

const ATTACHMENT_URL_PREFIX: &str = "/api/agents/attachment/";

/// Extract deduplicated attachment ids referenced via `/api/agents/attachment/<id>` in markdown.
#[must_use]
pub fn extract_task_attachment_ids(text: &str) -> Vec<String> {
    let mut ids = Vec::new();
    let mut rest = text;
    while let Some(pos) = rest.find(ATTACHMENT_URL_PREFIX) {
        let after = &rest[pos + ATTACHMENT_URL_PREFIX.len()..];
        let len = after
            .bytes()
            .take_while(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
            .count();
        if len > 0 {
            let id = &after[..len];
            if !ids.iter().any(|existing: &String| existing == id) {
                ids.push(id.to_string());
            }
        }
        rest = &after[len..];
    }
    ids
}

/// Claim any uploaded attachments referenced in a task's details or comment text so the unclaimed
/// sweep retains them for the task's lifetime.
pub fn claim_task_attachments(agents: &Agents, task_id: &str, text: Option<&str>) {
    let Some(text) = text else {
        return;
    };
    let ids = extract_task_attachment_ids(text);
    if !ids.is_empty() {
        agents.claim_attachments(TASK_ATTACHMENT_OWNER, task_id, &ids);
    }
}

/// Remove every attachment claimed by `task_id` when that task is permanently deleted.
pub fn delete_task_attachments(agents: &Agents, task_id: &str) {
    agents.delete_attachments_for(TASK_ATTACHMENT_OWNER, task_id);
}

/// `POST /api/tasks/create` — create a task (stored status `open`), then report the fresh tree.
/// Only `title` is required; a given `parent` must be an existing task id.
#[must_use]
pub fn create_task(store: &Tasks, agents: Option<&Agents>, body: &[u8]) -> Response {
    mutate(
        body,
        |req: NewTask| {
            let created = store.create_full(StoreNewTask {
                title: req.title.trim().to_string(),
                details: req.details.clone(),
                project: req.project,
                tag: req.tag,
                parent: req.parent,
                blocked_by: req.blocked_by,
                cwd: req.cwd,
                assignee: req.assignee,
                start_at: req.start_at,
                due_at: req.due_at,
                ..StoreNewTask::default()
            })?;
            if let Some(agents) = agents {
                claim_task_attachments(agents, &created.task.id, req.details.as_deref());
            }
            Ok::<_, TaskStoreError>(created)
        },
        || tasks(store),
    )
}

/// `POST /api/tasks/update` — edit mutable fields of a task, then report the fresh tree.
#[must_use]
pub fn update_task(store: &Tasks, agents: Option<&Agents>, body: &[u8]) -> Response {
    mutate(
        body,
        |req: UpdateTask| {
            let id = req.id.trim().to_string();
            let details_for_claim = req.details.clone();
            let updated = store.update(
                &id,
                TaskPatch {
                    title: req.title,
                    details: req.details,
                    tag: req.tag,
                    assignee: req.assignee,
                    cwd: req.cwd,
                    parent: req.parent,
                    blocked_by: req.blocked_by,
                    start_at: req.start_at,
                    due_at: req.due_at,
                },
            )?;
            if let Some(agents) = agents {
                claim_task_attachments(agents, &id, details_for_claim.as_deref());
            }
            Ok::<_, TaskStoreError>(updated)
        },
        || tasks(store),
    )
}

/// `GET /api/tasks/conversations` — count of linked agent conversations per task id.
#[must_use]
pub fn task_conversations(store: &Tasks, agents: &Agents) -> Response {
    match task_conversations_state(store, agents) {
        Ok(state) => ok_json(&state),
        Err(e) => Response::from(&e),
    }
}

/// Linked conversation counts and running agents per task id as data, shared by REST and GraphQL.
///
/// # Errors
/// Whatever [`Tasks::list`] returns.
pub fn task_conversations_state(
    store: &Tasks,
    agents: &Agents,
) -> Result<TaskConversationsState, TaskStoreError> {
    let views = store.list(None, None, None, None)?;
    let ids: Vec<String> = views.into_iter().map(|v| v.task.id).collect();
    let summaries = agents.task_conversation_summaries(&ids);
    let mut counts = std::collections::BTreeMap::new();
    let mut running_agents = std::collections::BTreeMap::new();
    for (task_id, summary) in summaries {
        counts.insert(task_id.clone(), summary.count);
        if !summary.running_agents.is_empty() {
            running_agents.insert(task_id, summary.running_agents);
        }
    }
    Ok(TaskConversationsState {
        counts,
        running_agents,
    })
}

/// `GET /api/tasks/detail?id=<id>` — linked conversations and activity timeline for one task.
#[must_use]
pub fn task_detail(store: &Tasks, agents: &Agents, events: &Events, id: &str) -> Response {
    let id = id.trim();
    if id.is_empty() {
        return error(400, "query parameter `id` is required");
    }
    match task_detail_state(store, agents, events, id) {
        Ok(state) => ok_json(&state),
        Err(e) => Response::from(&e),
    }
}

/// Linked conversations and activity timeline for one task as data, shared by REST and GraphQL.
///
/// # Errors
/// Whatever [`Tasks::get`] returns.
pub fn task_detail_state(
    store: &Tasks,
    agents: &Agents,
    events: &Events,
    id: &str,
) -> Result<TaskDetailState, TaskStoreError> {
    let view = store.get(id)?;

    let sessions = agents.task_conversations(id);
    let conversations: Vec<TaskConversationDto> = sessions
        .iter()
        .map(|s| TaskConversationDto {
            agent: s.agent.clone(),
            run_id: s.run_id.clone(),
            title: s.title.clone(),
            preview: s.preview.clone(),
            turn_count: s.turn_count,
            last_activity: s.last_activity,
            running: s.running,
        })
        .collect();

    let mut activity = Vec::new();
    let mut saw_created = false;
    let id_needle = format!("\"{id}\"");
    if let Ok(logged) = events.recent_matching("adi.tasks.", &id_needle, 100) {
        for item in logged {
            let Ok(payload) = serde_json::from_str::<serde_json::Value>(&item.record.payload)
            else {
                continue;
            };
            let ev_id = payload.get("id").and_then(serde_json::Value::as_str);
            let ev_parent = payload.get("parent").and_then(serde_json::Value::as_str);
            let ev_title = payload
                .get("title")
                .and_then(serde_json::Value::as_str)
                .unwrap_or("");
            if ev_id == Some(id) {
                let (kind, what) = match item.record.name.as_str() {
                    "adi.tasks.created" => {
                        saw_created = true;
                        ("created", "Task created".to_string())
                    }
                    "adi.tasks.completed" => ("status", "Marked done".to_string()),
                    "adi.tasks.archived" => ("status", "Task archived".to_string()),
                    "adi.tasks.reopened" => ("status", "Task reopened".to_string()),
                    "adi.tasks.gave_up" => {
                        let reason = payload
                            .get("give_up_reason")
                            .and_then(serde_json::Value::as_str)
                            .unwrap_or("");
                        let what = if reason.is_empty() {
                            "Agent gave up".to_string()
                        } else {
                            format!("Gave up: {reason}")
                        };
                        ("status", what)
                    }
                    "adi.tasks.updated" => ("updated", "Task updated".to_string()),
                    _ => continue,
                };
                activity.push(TaskActivityDto {
                    kind: kind.to_string(),
                    what,
                    at: item.record.emitted_at,
                    related_task_id: None,
                    agent: None,
                    run_id: None,
                });
            } else if ev_parent == Some(id) {
                let Some(child_id) = ev_id else {
                    continue;
                };
                let label = if ev_title.is_empty() {
                    child_id.to_string()
                } else {
                    ev_title.to_string()
                };
                let what = match item.record.name.as_str() {
                    "adi.tasks.created" => format!("Subtask added: {label}"),
                    "adi.tasks.completed" => format!("{label} marked done"),
                    "adi.tasks.archived" => format!("{label} archived"),
                    "adi.tasks.reopened" => format!("{label} reopened"),
                    _ => continue,
                };
                activity.push(TaskActivityDto {
                    kind: "subtask".to_string(),
                    what,
                    at: item.record.emitted_at,
                    related_task_id: Some(child_id.to_string()),
                    agent: None,
                    run_id: None,
                });
            }
        }
    }

    if !saw_created && view.task.created_at > 0 {
        activity.push(TaskActivityDto {
            kind: "created".to_string(),
            what: "Task created".to_string(),
            at: view.task.created_at,
            related_task_id: None,
            agent: None,
            run_id: None,
        });
    }

    for session in &sessions {
        let at_secs = if session.last_activity > 10_000_000_000 {
            session.last_activity / 1000
        } else {
            session.last_activity
        };
        activity.push(TaskActivityDto {
            kind: "message".to_string(),
            what: format!("Conversation with {}: {}", session.agent, session.title),
            at: at_secs,
            related_task_id: None,
            agent: Some(session.agent.clone()),
            run_id: Some(session.run_id.clone()),
        });
    }

    let comments: Vec<TaskCommentDto> = store
        .list_comments(id)?
        .into_iter()
        .map(task_comment_dto)
        .collect();

    activity.sort_by(|a, b| a.at.cmp(&b.at));

    Ok(TaskDetailState {
        id: id.to_string(),
        conversations,
        activity,
        comments,
    })
}

/// `GET /api/tasks/comments?id=<id>` — comments attached to one task in chronological order.
#[must_use]
pub fn task_comments(store: &Tasks, id: &str) -> Response {
    let id = id.trim();
    if id.is_empty() {
        return error(400, "query parameter `id` is required");
    }
    match task_comments_state(store, id) {
        Ok(state) => ok_json(&state),
        Err(e) => Response::from(&e),
    }
}

/// Comments for one task as data, shared by REST and GraphQL.
///
/// # Errors
/// Whatever [`Tasks::list_comments`] returns.
pub fn task_comments_state(store: &Tasks, id: &str) -> Result<TaskCommentsState, TaskStoreError> {
    let comments = store
        .list_comments(id)?
        .into_iter()
        .map(task_comment_dto)
        .collect();
    Ok(TaskCommentsState {
        id: id.to_string(),
        comments,
    })
}

/// `POST /api/tasks/comments/add` — append a comment to a task and return the fresh comment list.
#[must_use]
pub fn add_task_comment(
    store: &Tasks,
    agents: Option<&Agents>,
    body: &[u8],
    default_author: Option<&str>,
) -> Response {
    let req = match serde_json::from_slice::<AddTaskComment>(body) {
        Ok(r) if r.is_complete() => r,
        _ => return error(400, AddTaskComment::EXPECTED),
    };
    let id = req.id.trim().to_string();
    let author = req
        .author
        .and_then(|a| {
            let trimmed = a.trim().to_string();
            (!trimmed.is_empty()).then_some(trimmed)
        })
        .or_else(|| {
            default_author
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToString::to_string)
        });
    let comment_body = req.body;
    match store.add_comment(&id, comment_body.clone(), author) {
        Ok(_) => {
            if let Some(agents) = agents {
                claim_task_attachments(agents, &id, Some(&comment_body));
            }
            task_comments(store, &id)
        }
        Err(e) => Response::from(&e),
    }
}

/// `POST /api/tasks/comments/delete` — remove a comment from a task and return the fresh list.
#[must_use]
pub fn delete_task_comment(store: &Tasks, body: &[u8]) -> Response {
    let req = match serde_json::from_slice::<DeleteTaskComment>(body) {
        Ok(r) if r.is_complete() => r,
        _ => return error(400, DeleteTaskComment::EXPECTED),
    };
    let id = req.id.trim().to_string();
    match store.delete_comment(&id, req.comment_id.trim()) {
        Ok(()) => task_comments(store, &id),
        Err(e) => Response::from(&e),
    }
}

pub(crate) fn task_comment_dto(c: TaskComment) -> TaskCommentDto {
    TaskCommentDto {
        id: c.id,
        task_id: c.task_id,
        author: c.author,
        body: c.body,
        created_at: c.created_at,
    }
}

/// `POST /api/tasks/archive` — archive a task (stored status `archived`), then report the fresh
/// tree. With `cascade`, its open descendants are archived along with it; without, they stay open
/// and re-root into the live tree.
#[must_use]
pub fn archive_task(store: &Tasks, body: &[u8]) -> Response {
    mutate(
        body,
        |req: TaskRef| store.archive(req.id.trim(), req.cascade),
        || tasks(store),
    )
}

/// `POST /api/tasks/reopen` — return a done or archived task to `open`, then report the fresh
/// tree. This is the undo for archive.
#[must_use]
pub fn reopen_task(store: &Tasks, body: &[u8]) -> Response {
    mutate(
        body,
        |req: TaskRef| store.reopen(req.id.trim()),
        || tasks(store),
    )
}

/// `POST /api/tasks/delete` — permanently remove a task, reparenting its direct children to the
/// deleted task's parent so no dangling links remain, then report the fresh tree. Irreversible —
/// the UI gates it behind a confirm. The body's `cascade` is ignored (children are kept, reparented).
#[must_use]
pub fn delete_task(store: &Tasks, agents: Option<&Agents>, body: &[u8]) -> Response {
    mutate(
        body,
        |req: TaskRef| {
            let id = req.id.trim().to_string();
            store.delete(&id)?;
            if let Some(agents) = agents {
                delete_task_attachments(agents, &id);
            }
            Ok::<_, TaskStoreError>(())
        },
        || tasks(store),
    )
}

/// `POST /api/tasks/complete` — spec section F: the panel's own form, rendered from a task's
/// `output_schema`, finishes a task exactly like `adi-mono tasks complete --result` does: the same
/// store call, the same validation, the same refusal naming the exact path that didn't fit.
#[must_use]
pub fn complete_task(store: &Tasks, body: &[u8]) -> Response {
    mutate(
        body,
        |req: CompleteTask| store.complete(req.id.trim(), req.result),
        || tasks(store),
    )
}

/// `POST /api/tasks/give-up` — the panel's form of `adi-mono tasks give-up --reason`. Stores a
/// fact (`give_up_reason`); the task's stored `status` is left exactly as it was.
#[must_use]
pub fn give_up_task(store: &Tasks, body: &[u8]) -> Response {
    mutate(
        body,
        |req: GiveUpTask| store.give_up(req.id.trim(), req.reason.trim()),
        || tasks(store),
    )
}

/// `POST /api/tasks/blockers/add` — add a blocking task dependency (`id` is blocked by
/// `blocker_id`), then report the fresh tree.
#[must_use]
pub fn add_task_blocker(store: &Tasks, body: &[u8]) -> Response {
    mutate(
        body,
        |req: TaskBlockerRef| store.add_blocker(req.id.trim(), req.blocker_id.trim()),
        || tasks(store),
    )
}

/// `POST /api/tasks/blockers/remove` — remove a blocking task dependency, then report the fresh
/// tree.
#[must_use]
pub fn remove_task_blocker(store: &Tasks, body: &[u8]) -> Response {
    mutate(
        body,
        |req: TaskBlockerRef| store.remove_blocker(req.id.trim(), req.blocker_id.trim()),
        || tasks(store),
    )
}

/// Flatten a store [`TaskView`] into its wire [`TaskRow`] DTO, stringifying the status enums.
pub(crate) fn task_row(view: &TaskView) -> TaskRow {
    let task = &view.task;
    TaskRow {
        id: task.id.clone(),
        title: task.title.clone(),
        details: task.details.clone(),
        status: task.status.as_str().to_string(),
        effective: view.effective.as_str().to_string(),
        project: task.project.clone(),
        cwd: task.cwd.clone(),
        parent: task.parent.clone(),
        blocked_by: task.blocked_by.clone(),
        blocks: view.blocks.clone(),
        tag: task.tag.clone(),
        assignee: task.assignee.clone(),
        children_total: view.children_total,
        children_open: view.children_open,
        blocked_by_open: view.blocked_by_open,
        created_at: task.created_at,
        updated_at: task.updated_at,
        start_at: task.start_at,
        due_at: task.due_at,
        input: task.input.clone(),
        output_schema: task.output_schema.clone(),
        result: task.result.clone(),
        give_up_reason: task.give_up_reason.clone(),
        workflow_run: task.workflow_run.clone(),
    }
}

// Map a task-store error to an HTTP status: missing → 404, bad edit → 400, conflict → 409, else
// 500.
impl From<&TaskStoreError> for Response {
    fn from(e: &TaskStoreError) -> Self {
        let status = match e {
            TaskStoreError::NotFound(_) | TaskStoreError::CommentNotFound(_) => 404,
            TaskStoreError::ParentMissing(_)
            | TaskStoreError::Cycle
            | TaskStoreError::BlockerMissing(_)
            | TaskStoreError::BlockerCycle
            | TaskStoreError::InvalidOutputSchema(_)
            | TaskStoreError::ResultRequired
            | TaskStoreError::ResultInvalid { .. }
            | TaskStoreError::EmptyComment
            | TaskStoreError::InvalidSchedule => 400,
            TaskStoreError::ReopenFirst
            | TaskStoreError::DuplicateStepId(_)
            | TaskStoreError::NotOpen(_) => 409,
            TaskStoreError::Store(_) => 500,
        };
        error(status, &e.to_string())
    }
}

impl FromBody for NewTask {
    const EXPECTED: &'static str = "expected JSON body { \"title\": \"…\" } with a non-empty title";

    fn is_complete(&self) -> bool {
        !self.title.trim().is_empty()
    }
}

impl FromBody for UpdateTask {
    const EXPECTED: &'static str =
        "expected JSON body { \"id\": \"…\", ... } with a non-empty task id";

    fn is_complete(&self) -> bool {
        !self.id.trim().is_empty()
    }
}

impl FromBody for TaskRef {
    const EXPECTED: &'static str = "expected JSON body { \"id\": \"…\" } with a non-empty task id";

    fn is_complete(&self) -> bool {
        !self.id.trim().is_empty()
    }
}

impl FromBody for CompleteTask {
    const EXPECTED: &'static str =
        "expected JSON body { \"id\": \"…\", \"result\"?: <json> } with a non-empty task id";

    fn is_complete(&self) -> bool {
        !self.id.trim().is_empty()
    }
}

impl FromBody for GiveUpTask {
    const EXPECTED: &'static str =
        "expected JSON body { \"id\": \"…\", \"reason\": \"…\" } with both non-empty";

    fn is_complete(&self) -> bool {
        !self.id.trim().is_empty() && !self.reason.trim().is_empty()
    }
}

impl FromBody for AddTaskComment {
    const EXPECTED: &'static str =
        "expected JSON body { \"id\": \"…\", \"body\": \"…\" } with both non-empty";

    fn is_complete(&self) -> bool {
        !self.id.trim().is_empty() && !self.body.trim().is_empty()
    }
}

impl FromBody for DeleteTaskComment {
    const EXPECTED: &'static str =
        "expected JSON body { \"id\": \"…\", \"comment_id\": \"…\" } with both non-empty";

    fn is_complete(&self) -> bool {
        !self.id.trim().is_empty() && !self.comment_id.trim().is_empty()
    }
}

impl FromBody for TaskBlockerRef {
    const EXPECTED: &'static str =
        "expected JSON body { \"id\": \"…\", \"blocker_id\": \"…\" } with both non-empty";

    fn is_complete(&self) -> bool {
        !self.id.trim().is_empty() && !self.blocker_id.trim().is_empty()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn extract_task_attachment_ids_finds_unique_ids_from_markdown() {
        let md = "Fix header\n\n![Captured](/api/agents/attachment/0123456789abcdef01234567)\n\
                  Duplicate: ![again](/api/agents/attachment/0123456789abcdef01234567?v=1)\n\
                  Second: [file](/api/agents/attachment/fedcba9876543210fedcba98#top)";
        assert_eq!(
            extract_task_attachment_ids(md),
            vec![
                "0123456789abcdef01234567".to_string(),
                "fedcba9876543210fedcba98".to_string(),
            ]
        );
        assert!(extract_task_attachment_ids("no attachments here").is_empty());
    }

    #[test]
    fn rest_update_task_distinguishes_absent_null_and_timestamp() {
        let omit: UpdateTask = serde_json::from_str(r#"{"id":"t1","title":"x"}"#).unwrap();
        assert_eq!(omit.start_at, None);
        assert_eq!(omit.due_at, None);

        let clear: UpdateTask = serde_json::from_str(r#"{"id":"t1","start_at":null}"#).unwrap();
        assert_eq!(clear.start_at, Some(None));
        assert_eq!(clear.due_at, None);

        let set: UpdateTask =
            serde_json::from_str(r#"{"id":"t1","start_at":1700000000,"due_at":1700086400}"#)
                .unwrap();
        assert_eq!(set.start_at, Some(Some(1_700_000_000)));
        assert_eq!(set.due_at, Some(Some(1_700_086_400)));
    }
}

// MARK: agents — AgentDef definitions under ~/.adi/mono/agents
