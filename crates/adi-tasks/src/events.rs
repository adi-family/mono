//! adi-tasks' slice of the platform event catalog: the `adi.tasks.*` events, each described by a
//! JSON Schema and a concrete example generated from the very type the store serializes at the emit
//! site — a transparent [`TaskView`] wrapper for every mutation but `deleted`, [`TaskDeleted`]
//! for that one. The schemas reflect the emitted types, so the documented payloads stay in sync.
//! The full platform catalog (task events + agent events) is assembled a layer up, in
//! `adi_agents::event_catalog`.

use adi_events::{Event, EventType};
use schemars::JsonSchema;
use serde::Serialize;
use serde_json::Value;

use crate::task::{TaskComment, TaskCommentDeleted, TaskDeleted, TaskView};

/// `adi.tasks.created` — a task was created, carrying its resulting view.
#[derive(Debug, Clone, Copy, Serialize, JsonSchema)]
#[serde(transparent)]
pub struct TaskCreated<'a>(pub &'a TaskView);

impl<'a> TaskCreated<'a> {
    /// Wrap the resulting task view without copying it.
    #[must_use]
    pub fn new(view: &'a TaskView) -> Self {
        Self(view)
    }
}

impl Event for TaskCreated<'_> {
    const NAME: &'static str = "adi.tasks.created";
}

/// `adi.tasks.updated` — a task's fields were edited, carrying its resulting view.
#[derive(Debug, Clone, Copy, Serialize, JsonSchema)]
#[serde(transparent)]
pub struct TaskUpdated<'a>(pub &'a TaskView);

impl<'a> TaskUpdated<'a> {
    /// Wrap the resulting task view without copying it.
    #[must_use]
    pub fn new(view: &'a TaskView) -> Self {
        Self(view)
    }
}

impl Event for TaskUpdated<'_> {
    const NAME: &'static str = "adi.tasks.updated";
}

/// `adi.tasks.completed` — a task was marked done, carrying its resulting view.
#[derive(Debug, Clone, Copy, Serialize, JsonSchema)]
#[serde(transparent)]
pub struct TaskCompleted<'a>(pub &'a TaskView);

impl<'a> TaskCompleted<'a> {
    /// Wrap the resulting task view without copying it.
    #[must_use]
    pub fn new(view: &'a TaskView) -> Self {
        Self(view)
    }
}

impl Event for TaskCompleted<'_> {
    const NAME: &'static str = "adi.tasks.completed";
}

/// `adi.tasks.archived` — a task was archived, carrying its resulting view.
#[derive(Debug, Clone, Copy, Serialize, JsonSchema)]
#[serde(transparent)]
pub struct TaskArchived<'a>(pub &'a TaskView);

impl<'a> TaskArchived<'a> {
    /// Wrap the resulting task view without copying it.
    #[must_use]
    pub fn new(view: &'a TaskView) -> Self {
        Self(view)
    }
}

impl Event for TaskArchived<'_> {
    const NAME: &'static str = "adi.tasks.archived";
}

/// `adi.tasks.reopened` — a task was reopened, carrying its resulting view.
#[derive(Debug, Clone, Copy, Serialize, JsonSchema)]
#[serde(transparent)]
pub struct TaskReopened<'a>(pub &'a TaskView);

impl<'a> TaskReopened<'a> {
    /// Wrap the resulting task view without copying it.
    #[must_use]
    pub fn new(view: &'a TaskView) -> Self {
        Self(view)
    }
}

impl Event for TaskReopened<'_> {
    const NAME: &'static str = "adi.tasks.reopened";
}

impl Event for TaskDeleted {
    const NAME: &'static str = "adi.tasks.deleted";
}

/// `adi.tasks.gave_up` — an agent gave up on a task, carrying its resulting view (status
/// unchanged; see [`Task::give_up_reason`](crate::Task::give_up_reason)).
#[derive(Debug, Clone, Copy, Serialize, JsonSchema)]
#[serde(transparent)]
pub struct TaskGaveUp<'a>(pub &'a TaskView);

impl<'a> TaskGaveUp<'a> {
    /// Wrap the resulting task view without copying it.
    #[must_use]
    pub fn new(view: &'a TaskView) -> Self {
        Self(view)
    }
}

impl Event for TaskGaveUp<'_> {
    const NAME: &'static str = "adi.tasks.gave_up";
}

/// `adi.tasks.commented` — a comment was posted on a task.
#[derive(Debug, Clone, Copy, Serialize, JsonSchema)]
#[serde(transparent)]
pub struct TaskCommented<'a>(pub &'a TaskComment);

impl<'a> TaskCommented<'a> {
    /// Wrap the created comment without copying it.
    #[must_use]
    pub fn new(comment: &'a TaskComment) -> Self {
        Self(comment)
    }
}

impl Event for TaskCommented<'_> {
    const NAME: &'static str = "adi.tasks.commented";
}

impl Event for TaskCommentDeleted {
    const NAME: &'static str = "adi.tasks.comment_deleted";
}

/// The `adi.tasks.*` catalog entries, in reading order. Every mutation but `deleted` carries the
/// resulting [`TaskView`]; `deleted` carries only the id via [`TaskDeleted`].
#[must_use]
pub fn event_types() -> Vec<EventType> {
    // The transparent wrappers preserve the existing view payload and its published schema.
    let view_schema = serde_json::to_value(schemars::schema_for!(TaskView)).unwrap_or(Value::Null);
    let view = TaskView::example();
    vec![
        EventType::of_event(
            "A task was created.",
            view_schema.clone(),
            &TaskCreated::new(&view),
        ),
        EventType::of_event(
            "A task's fields (title, details, tag, assignee, parent, blocked_by) were edited.",
            view_schema.clone(),
            &TaskUpdated::new(&view),
        ),
        EventType::of_event(
            "A task was marked done.",
            view_schema.clone(),
            &TaskCompleted::new(&view),
        ),
        EventType::of_event(
            "A task was archived.",
            view_schema.clone(),
            &TaskArchived::new(&view),
        ),
        EventType::of_event(
            "A done or archived task was reopened.",
            view_schema.clone(),
            &TaskReopened::new(&view),
        ),
        EventType::of_event(
            "An agent gave up on a task; its status is unchanged.",
            view_schema,
            &TaskGaveUp::new(&view),
        ),
        EventType::of_event(
            "A task was permanently deleted (only its id survives).",
            serde_json::to_value(schemars::schema_for!(TaskDeleted)).unwrap_or(Value::Null),
            &TaskDeleted::new("t1"),
        ),
        EventType::of_event(
            "A comment was added to a task.",
            serde_json::to_value(schemars::schema_for!(TaskComment)).unwrap_or(Value::Null),
            &TaskCommented::new(&TaskComment::example()),
        ),
        EventType::of_event(
            "A comment was deleted from a task.",
            serde_json::to_value(schemars::schema_for!(TaskCommentDeleted)).unwrap_or(Value::Null),
            &TaskCommentDeleted::new("c1", "t1"),
        ),
    ]
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn task_view_event_catalog_preserves_flat_payloads_and_schemas() {
        let schema = serde_json::to_value(schemars::schema_for!(TaskView)).expect("schema");
        let example = serde_json::to_value(TaskView::example()).expect("example");
        for event in event_types().into_iter().take(6) {
            assert_eq!(event.schema, schema, "{} schema changed", event.name);
            assert_eq!(event.example, example, "{} payload changed", event.name);
        }
    }
}
