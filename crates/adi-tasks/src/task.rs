//! The task tree's data types — the stored [`Task`], the derived [`TaskView`], the two status
//! enums, a partial-update [`TaskPatch`] — plus the pure derivation helpers that compute a
//! task's effective status and validate tree edits. None of this touches disk; the [`Tasks`]
//! store in [`crate`] owns I/O.

pub(crate) use adi_config::clean;
use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::Path;

use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

/// A task's *stored* lifecycle state — the only status written to disk. Legacy names from the
/// previous model are accepted on read (via serde aliases) so old `tasks.json` files still load.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum TaskStatus {
    /// Not yet finished (covers legacy `pending` / `in_progress`).
    #[serde(rename = "open", alias = "pending", alias = "in_progress")]
    Open,
    /// Completed.
    Done,
    /// Abandoned / no longer relevant (covers legacy `cancelled`).
    #[serde(rename = "archived", alias = "cancelled")]
    Archived,
}

impl TaskStatus {
    /// The stable wire/CLI label for this stored status (matches the serde representation).
    #[must_use]
    pub fn as_str(self) -> &'static str {
        match self {
            TaskStatus::Open => "open",
            TaskStatus::Done => "done",
            TaskStatus::Archived => "archived",
        }
    }

    /// The inverse of [`as_str`](Self::as_str), for the one column in the store that isn't typed
    /// SQL — a label this build doesn't recognise (written by a newer one, or hand-edited) reads
    /// as `open` rather than failing the row, the same leniency the legacy serde aliases give a
    /// `tasks.json` written by the previous model.
    #[must_use]
    pub(crate) fn parse(s: &str) -> Self {
        match s {
            "done" => TaskStatus::Done,
            "archived" | "cancelled" => TaskStatus::Archived,
            _ => TaskStatus::Open,
        }
    }

    /// Every label [`parse`](Self::parse) reads as something other than `open`, for a query that
    /// is after open tasks alone. It has to name what to leave out, since a label `parse` does not
    /// know is open too. A label missing here costs that query rows it did not need; one that
    /// `parse` reads as `open` would hide open tasks from it.
    pub(crate) const NOT_OPEN: [&'static str; 3] = ["done", "archived", "cancelled"];
}

/// A task's *computed* status, derived from its stored status, direct children, and `blocked_by`
/// dependencies. Never stored.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum EffectiveStatus {
    /// Open with no open direct child and no open blocker — actionable now.
    Ready,
    /// Open, waiting on at least one still-open direct child or still-open blocker.
    Blocked,
    /// Stored status is `done`.
    Done,
    /// Stored status is `archived`.
    Archived,
}

impl EffectiveStatus {
    /// The stable wire/CLI label for this computed status (matches the serde representation).
    #[must_use]
    pub fn as_str(self) -> &'static str {
        match self {
            EffectiveStatus::Ready => "ready",
            EffectiveStatus::Blocked => "blocked",
            EffectiveStatus::Done => "done",
            EffectiveStatus::Archived => "archived",
        }
    }
}

/// One tracked unit of work (a node in the task tree).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct Task {
    /// Stable id, assigned on creation (e.g. `t1`).
    pub id: String,
    /// Short one-line title.
    pub title: String,
    /// Optional longer details / notes.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub details: Option<String>,
    /// Stored lifecycle state.
    pub status: TaskStatus,
    /// Optional associated adi project id.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project: Option<String>,
    /// Where this task's work happens — the directory a run picking it up should start in
    /// (`~` allowed). A task is often *about* one place: a repo, a workspace clone, a
    /// dashboard's directory. Saying so once, on the task, is what lets whatever dispatches it
    /// hand that directory to the run (`working_dir` of `POST /api/agents/run`) instead of
    /// describing the path in prose and leaving each command to `cd` there again.
    ///
    /// `None` means the task has no opinion: the run starts wherever the agent is defined to.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cwd: Option<String>,
    /// Optional parent task id — the link that forms the tree.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent: Option<String>,
    /// Ids of tasks that block this task. While any blocker's stored status is `open`, this
    /// task's effective status is `blocked` (never `ready`). Stored sorted and deduplicated.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub blocked_by: Vec<String>,
    /// Optional free-form tag / label.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tag: Option<String>,
    /// Optional assignee.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub assignee: Option<String>,
    /// Creation time (Unix epoch seconds).
    pub created_at: u64,
    /// Last-update time (Unix epoch seconds).
    pub updated_at: u64,
    /// Optional planned start time (Unix epoch seconds).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub start_at: Option<u64>,
    /// Optional planned due / end time (Unix epoch seconds).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub due_at: Option<u64>,
    /// The input a run picking up this task was given — set once, at creation, by whatever filed
    /// it (a workflow's `ctx.task`, most often). `None` for an ordinary task nobody handed
    /// structured input: its instructions are [`details`](Self::details) alone.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub input: Option<serde_json::Value>,
    /// The JSON Schema a `--result` must satisfy to [`complete`](crate::Tasks::complete) this
    /// task. `None` means any result (or none) is accepted — `complete` requires nothing more
    /// than the task existing, same as before this field existed.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub output_schema: Option<serde_json::Value>,
    /// The value a run completed this task with, once validated against
    /// [`output_schema`](Self::output_schema). `None` until completion, and for a task completed
    /// before this field existed.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub result: Option<serde_json::Value>,
    /// The workflow run this task is a step of, or `None` for a task nobody's workflow owns.
    /// Paired with [`step_key`](Self::step_key) to form [`step_id`](Self::step_id).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workflow_run: Option<String>,
    /// This task's key within [`workflow_run`](Self::workflow_run) — unique within that run.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub step_key: Option<String>,
    /// Why an agent gave up on this task, if one has. A stored *fact*, not a status: giving up
    /// leaves [`status`](Self::status) exactly as it was (still `open`, almost always) so a
    /// dispatcher can compute "stuck" from it rather than this field doubling as one more lifecycle
    /// state. Cleared by [`reopen`](crate::Tasks::reopen) and [`complete`](crate::Tasks::complete)
    /// — both leave the "waiting on a decision about this give-up" state behind.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub give_up_reason: Option<String>,
}

impl Task {
    /// The unique id a workflow step is addressed by: `${workflow_run}/${step_key}`, or `None`
    /// when either half is absent — an ordinary task has no stepId at all, not an empty one.
    #[must_use]
    pub fn step_id(&self) -> Option<String> {
        match (&self.workflow_run, &self.step_key) {
            (Some(run), Some(key)) => Some(format!("{run}/{key}")),
            _ => None,
        }
    }
}

/// A task plus its derived fields — the shape every store method returns (never stored). Flattens
/// all of [`Task`]'s stored fields and adds the computed status, direct-child rollup, and blocker
/// rollups.
#[derive(Debug, Serialize, JsonSchema)]
pub struct TaskView {
    /// The stored task, inlined.
    #[serde(flatten)]
    pub task: Task,
    /// The computed status.
    pub effective: EffectiveStatus,
    /// Number of direct children.
    pub children_total: usize,
    /// Number of direct children whose stored status is `open`.
    pub children_open: usize,
    /// Number of tasks in `blocked_by` whose stored status is `open`.
    pub blocked_by_open: usize,
    /// Ids of tasks that have this task in their `blocked_by` (derived, never stored).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub blocks: Vec<String>,
}

impl TaskView {
    /// Build the view of `task` against the full task list `tasks` (needed for the tree and
    /// blocker rollups).
    pub(crate) fn of(task: Task, tasks: &[Task]) -> Self {
        let mut children = Children::default();
        for child in direct_children(tasks, &task.id) {
            children.add(child);
        }
        let open_ids: HashSet<&str> = tasks
            .iter()
            .filter(|t| t.status == TaskStatus::Open)
            .map(|t| t.id.as_str())
            .collect();
        let blocked_by_open = count_open_blockers(&task, &open_ids);
        let mut blocks: Vec<String> = tasks
            .iter()
            .filter(|other| other.blocked_by.iter().any(|b| b == &task.id))
            .map(|other| other.id.clone())
            .collect();
        blocks.sort();
        Self::with_rollups(task, children, blocked_by_open, blocks)
    }

    /// Build the view of `task` from its pre-computed direct-child and blocker rollups.
    pub(crate) fn with_rollups(
        task: Task,
        children: Children,
        blocked_by_open: usize,
        blocks: Vec<String>,
    ) -> Self {
        Self {
            effective: effective_status(task.status, children, blocked_by_open),
            task,
            children_total: children.total,
            children_open: children.open,
            blocked_by_open,
            blocks,
        }
    }

    /// Stable task ordering: by creation time (so a parent precedes children created after it),
    /// with the id as a tiebreak. Works across both id schemes (`t<N>` and Jira `<KEY>-<N>`).
    #[must_use]
    pub fn order(&self, other: &TaskView) -> std::cmp::Ordering {
        self.task
            .created_at
            .cmp(&other.task.created_at)
            .then_with(|| self.task.id.cmp(&other.task.id))
    }

    /// A representative view for the event catalog's example payload — a plain, ready, childless
    /// task. Built from real fields (not a hand-written JSON string) so the published example is
    /// always a valid `TaskView`.
    #[must_use]
    pub(crate) fn example() -> Self {
        Self {
            task: Task {
                id: "t1".into(),
                title: "ship it".into(),
                details: None,
                status: TaskStatus::Open,
                project: None,
                cwd: None,
                parent: None,
                blocked_by: Vec::new(),
                tag: None,
                assignee: None,
                created_at: 1_700_000_000,
                updated_at: 1_700_000_000,
                start_at: None,
                due_at: None,
                input: None,
                output_schema: None,
                result: None,
                workflow_run: None,
                step_key: None,
                give_up_reason: None,
            },
            effective: EffectiveStatus::Ready,
            children_total: 0,
            children_open: 0,
            blocked_by_open: 0,
            blocks: Vec::new(),
        }
    }
}

/// The `adi.tasks.deleted` payload: only the id of the removed task — the task itself is gone, so
/// there is no view to carry.
// A dedicated type (not an ad-hoc `json!`) so the emitted body and the published JSON Schema come
// from one definition and can never drift.
#[derive(Debug, Clone, Serialize, JsonSchema)]
pub struct TaskDeleted {
    /// The id of the task that was deleted.
    pub id: String,
}

impl TaskDeleted {
    /// Build the event for the removed task's id.
    #[must_use]
    pub fn new(id: impl Into<String>) -> Self {
        Self { id: id.into() }
    }
}

/// One comment attached to a task — append-only discussion, root-cause notes, or status updates
/// kept separate from the task's mutable [`details`](Task::details) body.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct TaskComment {
    /// Stable comment id, assigned on creation (e.g. `c1`).
    pub id: String,
    /// The task this comment belongs to.
    pub task_id: String,
    /// Optional author (agent name, peer/user label, or omitted).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub author: Option<String>,
    /// Comment markdown/plain-text body (non-empty).
    pub body: String,
    /// Creation time (Unix epoch seconds).
    pub created_at: u64,
}

impl TaskComment {
    /// Representative comment for the event catalog's example payload.
    #[must_use]
    pub(crate) fn example() -> Self {
        Self {
            id: "c1".into(),
            task_id: "t1".into(),
            author: Some("operator".into()),
            body: "Root cause identified.".into(),
            created_at: 1_700_000_000,
        }
    }
}

/// The `adi.tasks.comment_deleted` payload: ids of the removed comment and its task.
#[derive(Debug, Clone, Serialize, JsonSchema)]
pub struct TaskCommentDeleted {
    /// The id of the deleted comment.
    pub id: String,
    /// The id of the task the comment belonged to.
    pub task_id: String,
}

impl TaskCommentDeleted {
    /// Build the event for a removed comment.
    #[must_use]
    pub fn new(id: impl Into<String>, task_id: impl Into<String>) -> Self {
        Self {
            id: id.into(),
            task_id: task_id.into(),
        }
    }
}

/// The id counters plus the task list — the whole-table working set [`crate::db`] loads from
/// SQLite and saves the changes to inside one transaction, and (via `Deserialize`) the shape a
/// legacy `tasks.json` is parsed into on a one-time migration. `next_id` numbers project-less
/// tasks (the legacy `t<n>` scheme); `seq` holds a per-project-key high-water mark so
/// project-scoped tasks get stable, never-reused Jira-style `<KEY>-<n>` ids (a deleted top task's
/// number is not handed out again).
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub(crate) struct TasksDoc {
    #[serde(default)]
    pub(crate) next_id: u64,
    #[serde(default)]
    pub(crate) seq: BTreeMap<String, u64>,
    #[serde(default)]
    pub(crate) tasks: Vec<Task>,
}

/// Everything a new task can be created with — the superset
/// [`Tasks::create`](crate::Tasks::create) is a six-field front door onto, for callers (a workflow
/// run's `ctx.task`, chiefly) that also need to set the workflow-step and structured-data fields.
/// `..NewTask::default()` for anything not given.
#[derive(Debug, Default)]
pub struct NewTask {
    /// Short one-line title.
    pub title: String,
    /// Optional longer details / notes — a task's instructions, when it has any.
    pub details: Option<String>,
    /// Optional associated adi project id.
    pub project: Option<String>,
    /// Optional free-form tag / label.
    pub tag: Option<String>,
    /// Optional parent task id.
    pub parent: Option<String>,
    /// Optional ids of tasks that block this task. Every id must exist.
    pub blocked_by: Vec<String>,
    /// Where this task's work happens; inherited from the parent when absent.
    pub cwd: Option<String>,
    /// Optional assignee, set at creation rather than through a later
    /// [`update`](crate::Tasks::update) — a workflow step is usually created already assigned.
    pub assignee: Option<String>,
    /// Optional planned start time (Unix epoch seconds).
    pub start_at: Option<u64>,
    /// Optional planned due / end time (Unix epoch seconds).
    pub due_at: Option<u64>,
    /// The input a run picking this up is given.
    pub input: Option<serde_json::Value>,
    /// The JSON Schema a result must satisfy to complete this task.
    pub output_schema: Option<serde_json::Value>,
    /// The workflow run this task is a step of. Requires `step_key` to also be set.
    pub workflow_run: Option<String>,
    /// This task's key within `workflow_run`. Requires `workflow_run` to also be set.
    pub step_key: Option<String>,
}

/// A partial update to a task; `None` fields are left unchanged. Status is deliberately absent —
/// it moves only through the dedicated [`complete`](crate::Tasks::complete) /
/// [`archive`](crate::Tasks::archive) / [`reopen`](crate::Tasks::reopen) methods.
#[derive(Debug, Default)]
pub struct TaskPatch {
    /// New title (unchanged if `None`).
    pub title: Option<String>,
    /// New details; `Some("")` clears, `None` leaves unchanged.
    pub details: Option<String>,
    /// New tag; `Some("")` clears, `None` leaves unchanged.
    pub tag: Option<String>,
    /// New assignee; `Some("")` clears, `None` leaves unchanged.
    pub assignee: Option<String>,
    /// New working directory; `Some("")` clears, `None` leaves unchanged.
    pub cwd: Option<String>,
    /// A requested parent change: `None` leaves it; `Some("")` detaches to root; `Some(id)` sets.
    pub parent: Option<String>,
    /// Replacement list of blocking task ids; `None` leaves unchanged, `Some(vec![])` clears all.
    pub blocked_by: Option<Vec<String>>,
    /// New planned start time (Unix epoch seconds); `None` leaves unchanged, `Some(None)` clears.
    pub start_at: Option<Option<u64>>,
    /// New planned due / end time (Unix epoch seconds); `None` leaves unchanged, `Some(None)`
    /// clears.
    pub due_at: Option<Option<u64>>,
}

/// Validate a task's planned schedule: when both endpoints are set, `start_at` must not follow
/// `due_at`.
pub(crate) fn validate_schedule(start_at: Option<u64>, due_at: Option<u64>) -> crate::Result<()> {
    if let (Some(start), Some(due)) = (start_at, due_at)
        && start > due
    {
        return Err(crate::Error::InvalidSchedule);
    }
    Ok(())
}

/// A resolved, validated parent change to apply to a task.
#[derive(Debug)]
pub(crate) enum ParentChange {
    /// Leave the parent as-is.
    Keep,
    /// Detach to root (no parent).
    Clear,
    /// Set the parent to this (existing, non-cycling) id.
    Set(String),
}

// ---- derivation (pure, over the full task list) ----------------------------------------

/// The direct children of `id` in `tasks` (those whose `parent` equals `id`).
pub(crate) fn direct_children<'a>(
    tasks: &'a [Task],
    id: &'a str,
) -> impl Iterator<Item = &'a Task> {
    tasks
        .iter()
        .filter(move |t| t.parent.as_deref() == Some(id))
}

/// A task's direct children, counted — the rollup a [`TaskView`] carries, and all its effective
/// status depends on besides its own stored one.
#[derive(Debug, Clone, Copy, Default)]
pub(crate) struct Children {
    /// Number of direct children.
    pub(crate) total: usize,
    /// Number of direct children whose stored status is `open`.
    pub(crate) open: usize,
}

impl Children {
    fn add(&mut self, child: &Task) {
        self.total += 1;
        if child.status == TaskStatus::Open {
            self.open += 1;
        }
    }
}

/// Every task's direct children, counted in one pass over the list and keyed by the parent's id;
/// a task with none has no entry. For a caller building many views: [`TaskView::of`] scans the
/// whole list for one task's children, which over a listing is the whole list once per row.
pub(crate) fn children_by_parent(tasks: &[Task]) -> HashMap<&str, Children> {
    let mut by_parent: HashMap<&str, Children> = HashMap::new();
    for task in tasks {
        if let Some(parent) = task.parent.as_deref() {
            by_parent.entry(parent).or_default().add(task);
        }
    }
    by_parent
}

/// Normalize a list of blocker ids: trim whitespace, drop empty strings, sort and deduplicate.
pub(crate) fn normalize_blockers(raw: Vec<String>) -> Vec<String> {
    let mut ids: Vec<String> = raw.into_iter().filter_map(|id| clean(Some(id))).collect();
    ids.sort();
    ids.dedup();
    ids
}

/// Count how many tasks in `task.blocked_by` are currently open.
pub(crate) fn count_open_blockers(task: &Task, open_ids: &HashSet<&str>) -> usize {
    task.blocked_by
        .iter()
        .filter(|id| open_ids.contains(id.as_str()))
        .count()
}

/// Inverse blocker lookup: for each blocker id, the sorted ids of tasks it blocks.
pub(crate) fn blocks_by_blocker(tasks: &[Task]) -> HashMap<&str, Vec<String>> {
    let mut out: HashMap<&str, Vec<String>> = HashMap::new();
    for task in tasks {
        for blocker in &task.blocked_by {
            out.entry(blocker.as_str())
                .or_default()
                .push(task.id.clone());
        }
    }
    for list in out.values_mut() {
        list.sort();
        list.dedup();
    }
    out
}

/// The computed status of a task whose stored status is `status`, given its direct children and
/// open blockers: `archived`/`done` mirror the stored status; an open task is `blocked` while any
/// direct child or any task in `blocked_by` is still open, else `ready`.
pub(crate) fn effective_status(
    status: TaskStatus,
    children: Children,
    blocked_by_open: usize,
) -> EffectiveStatus {
    match status {
        TaskStatus::Archived => EffectiveStatus::Archived,
        TaskStatus::Done => EffectiveStatus::Done,
        TaskStatus::Open if children.open > 0 || blocked_by_open > 0 => EffectiveStatus::Blocked,
        TaskStatus::Open => EffectiveStatus::Ready,
    }
}

/// All descendant ids of `root` (its whole subtree, excluding `root` itself).
pub(crate) fn descendants(tasks: &[Task], root: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut stack = vec![root.to_string()];
    while let Some(cur) = stack.pop() {
        for t in &direct_children(tasks, &cur).cloned().collect::<Vec<_>>() {
            out.push(t.id.clone());
            stack.push(t.id.clone());
        }
    }
    out
}

/// Whether `start` transitively waits on `target` in the combined dependency graph where a task
/// waits on both its direct children (`child.parent == Some(u)`) and its blockers (`u.blocked_by`).
/// Rejecting any edge `u -> v` when `waits_on_reaches(tasks, v, u)` is true prevents self-links,
/// parent cycles, blocker cycles, and mixed parent/blocker deadlocks.
pub(crate) fn waits_on_reaches(tasks: &[Task], start: &str, target: &str) -> bool {
    if start == target {
        return true;
    }
    let by_id: HashMap<&str, &Task> = tasks.iter().map(|t| (t.id.as_str(), t)).collect();
    let mut children: HashMap<&str, Vec<&str>> = HashMap::new();
    for task in tasks {
        if let Some(parent) = task.parent.as_deref() {
            children.entry(parent).or_default().push(task.id.as_str());
        }
    }
    let mut visited: HashSet<&str> = HashSet::new();
    let mut stack = vec![start];
    visited.insert(start);
    while let Some(cur) = stack.pop() {
        if let Some(task) = by_id.get(cur) {
            for blocker in &task.blocked_by {
                let next = blocker.as_str();
                if next == target {
                    return true;
                }
                if visited.insert(next) {
                    stack.push(next);
                }
            }
        }
        if let Some(kids) = children.get(cur) {
            for &kid in kids {
                if kid == target {
                    return true;
                }
                if visited.insert(kid) {
                    stack.push(kid);
                }
            }
        }
    }
    false
}

/// Where `dir` is once the directory `from` has become `to`, spelled the way it was, or `None` if
/// it does not lie in `from`.
///
/// For a directory that somebody wrote down for a run to start in, such as a task's
/// [`cwd`](Task::cwd). A run takes `~`, `$HOME` and `${HOME}` at the start of one for the home
/// directory, so one spelled like that has to be found as well.
#[must_use]
pub fn moved_dir(dir: &str, from: &Path, to: &Path) -> Option<String> {
    moved_dir_at(&adi_config::home(), dir, from, to)
}

/// [`moved_dir`] where `home` is the home directory.
pub(crate) fn moved_dir_at(home: &Path, dir: &str, from: &Path, to: &Path) -> Option<String> {
    let below_home = |name: &str| {
        let spelled = |path: &Path| Some(Path::new(name).join(path.strip_prefix(home).ok()?));
        Some((spelled(from)?, spelled(to)?))
    };
    [
        Some((from.to_path_buf(), to.to_path_buf())),
        below_home("~"),
        below_home("$HOME"),
        below_home("${HOME}"),
    ]
    .into_iter()
    .flatten()
    .find_map(|(from, to)| {
        let rest = Path::new(dir.trim()).strip_prefix(from).ok()?;
        // Joining an empty rest would leave a separator at the end.
        let moved = if rest.as_os_str().is_empty() {
            to
        } else {
            to.join(rest)
        };
        Some(moved.display().to_string())
    })
}

/// The Jira-style key for a project id: its uppercase form (`my-app` → `MY-APP`). A project's
/// task ids are `<KEY>-<n>`, so the key is what groups them and gives the shared human-readable
/// prefix. Deriving it from the id keeps keys unique without a separate stored field.
pub(crate) fn project_key(project: &str) -> String {
    project.trim().to_ascii_uppercase()
}

/// The trailing number of a `<KEY>-<n>` id whose prefix is exactly `key`, or `None` when it isn't
/// one of that key's ids (the legacy `t<n>` ids and other keys' ids never match).
fn id_num(id: &str, key: &str) -> Option<u64> {
    id.strip_prefix(key)?.strip_prefix('-')?.parse().ok()
}

/// The highest task number already in use under `key`, or 0 if none — seeds the per-key counter
/// so ids stay unique even for tasks created before the counter existed (or under a case-variant
/// project id that maps to the same key).
pub(crate) fn max_num_for_key(tasks: &[Task], key: &str) -> u64 {
    tasks
        .iter()
        .filter_map(|t| id_num(&t.id, key))
        .max()
        .unwrap_or(0)
}
