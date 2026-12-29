//! The `tasks` command group: the task-tree subcommand surface and its dispatch over
//! the shared task store.

use std::path::PathBuf;

use adi_core::{Adi, NewTask, TaskComment, TaskPatch, TaskView};
use clap::Subcommand;

use crate::format::{parse_effective_status_opt, parse_task_status_opt, print_json};

#[derive(Debug, Subcommand)]
pub(crate) enum TasksCommand {
    /// List tasks, optionally filtered.
    List {
        #[arg(long)]
        project: Option<String>,
        #[arg(long)]
        tag: Option<String>,
        /// Stored status: open, done, archived.
        #[arg(long)]
        status: Option<String>,
        /// Computed status: ready, blocked, done, archived.
        #[arg(long)]
        effective: Option<String>,
        #[arg(long)]
        json: bool,
    },
    /// Create a task.
    Add {
        title: String,
        #[arg(long)]
        details: Option<String>,
        #[arg(long)]
        project: Option<String>,
        #[arg(long)]
        tag: Option<String>,
        #[arg(long)]
        parent: Option<String>,
        /// Task id that blocks this task (repeatable). While any blocker is open, this task's
        /// effective status is `blocked`.
        #[arg(long = "blocked-by")]
        blocked_by: Vec<String>,
        /// Where this task's work happens — the directory a run picking it up starts in.
        /// A subtask inherits it from its parent unless it states its own.
        #[arg(long)]
        cwd: Option<String>,
        #[arg(long)]
        json: bool,
    },
    /// Show one task.
    Show {
        id: String,
        #[arg(long)]
        json: bool,
    },
    /// Edit task fields. Pass an empty string to clear an optional field.
    Edit {
        id: String,
        #[arg(long)]
        title: Option<String>,
        #[arg(long)]
        details: Option<String>,
        #[arg(long)]
        tag: Option<String>,
        #[arg(long)]
        assignee: Option<String>,
        #[arg(long)]
        parent: Option<String>,
        /// Add a blocking task id (repeatable).
        #[arg(long = "add-blocker")]
        add_blocker: Vec<String>,
        /// Remove a blocking task id (repeatable).
        #[arg(long = "remove-blocker")]
        remove_blocker: Vec<String>,
        /// Where this task's work happens; pass an empty string to clear it.
        #[arg(long)]
        cwd: Option<String>,
        #[arg(long)]
        json: bool,
    },
    /// Mark a task done. If it has a required output shape, `--result` (or `--result-file`)
    /// must satisfy it or the call is refused with the exact path of the mismatch.
    Complete {
        id: String,
        /// The result, as a JSON literal.
        #[arg(long)]
        result: Option<String>,
        /// The result, read from a file of JSON.
        #[arg(long)]
        result_file: Option<PathBuf>,
        #[arg(long)]
        json: bool,
    },
    /// Mark a task done. If it has a required output shape, `--result` (or `--result-file`)
    /// must satisfy it or the call is refused with the exact path of the mismatch.
    Done {
        id: String,
        /// The result, as a JSON literal.
        #[arg(long)]
        result: Option<String>,
        /// The result, read from a file of JSON.
        #[arg(long)]
        result_file: Option<PathBuf>,
        #[arg(long)]
        json: bool,
    },
    /// Give up on a task without finishing it — a fact recorded for whatever dispatches it,
    /// leaving the task's status untouched (reopening it clears the reason).
    GiveUp {
        id: String,
        #[arg(long)]
        reason: String,
        #[arg(long)]
        json: bool,
    },
    /// Archive a task.
    Archive {
        id: String,
        #[arg(long)]
        cascade: bool,
        #[arg(long)]
        json: bool,
    },
    /// Reopen a done or archived task.
    Reopen {
        id: String,
        #[arg(long)]
        json: bool,
    },
    /// Permanently delete a task.
    Rm { id: String },
    /// Permanently delete a task.
    Delete { id: String },
    /// Add a comment to a task. Pass `-` as body to read from stdin.
    Comment {
        id: String,
        body: String,
        /// Optional author label (defaults to `$ADI_AGENT` when running inside an agent).
        #[arg(long)]
        author: Option<String>,
        #[arg(long)]
        json: bool,
    },
    /// List comments attached to a task.
    Comments {
        id: String,
        #[arg(long)]
        json: bool,
    },
    /// Delete one comment from a task.
    CommentRm { id: String, comment_id: String },
    /// Mark a task as blocked by another task. While the blocker is open, this task's effective
    /// status is `blocked`.
    Block {
        id: String,
        /// Id of the task that blocks this one.
        #[arg(long = "by")]
        by: String,
        #[arg(long)]
        json: bool,
    },
    /// Remove a blocking dependency from a task.
    Unblock {
        id: String,
        /// Id of the blocking task to remove.
        #[arg(long = "by")]
        by: String,
        #[arg(long)]
        json: bool,
    },
    /// Help written for a language model rather than for a person. Bare `llm` prints it too.
    Llm(crate::llm_help::LlmHelp),
}

/// Dispatch a `tasks` subcommand over the shared task store.
pub(crate) fn run_tasks(adi: Adi, command: TasksCommand) -> Result<(), String> {
    let store = adi.tasks();
    match command {
        TasksCommand::Llm(_) => unreachable!("`llm` is answered in main"),
        TasksCommand::List {
            project,
            tag,
            status,
            effective,
            json,
        } => {
            let status = parse_task_status_opt(status)?;
            let effective = parse_effective_status_opt(effective)?;
            let mut tasks = store
                .list(project, tag, status, effective)
                .map_err(|e| e.to_string())?;
            tasks.sort_by(|a, b| a.order(b));
            if json {
                print_json(&tasks);
            } else if tasks.is_empty() {
                println!("No tasks.");
            } else {
                for task in &tasks {
                    print_task(task);
                }
            }
        }
        TasksCommand::Add {
            title,
            details,
            project,
            tag,
            parent,
            blocked_by,
            cwd,
            json,
        } => {
            let task = store
                .create_full(NewTask {
                    title,
                    details,
                    project,
                    tag,
                    parent,
                    blocked_by,
                    cwd,
                    ..NewTask::default()
                })
                .map_err(|e| e.to_string())?;
            task_event(&adi, &task, "created");
            if json {
                print_json(&task);
            } else {
                println!("Created task {}.", task.task.id);
                print_task(&task);
            }
        }
        TasksCommand::Show { id, json } => {
            let task = store.get(&id).map_err(|e| e.to_string())?;
            if json {
                print_json(&task);
            } else {
                let comments = store.list_comments(&id).unwrap_or_default();
                print_task_show(&task, &comments);
            }
        }
        TasksCommand::Edit {
            id,
            title,
            details,
            tag,
            assignee,
            parent,
            add_blocker,
            remove_blocker,
            cwd,
            json,
        } => {
            // Every field is optional, so clap accepts a call naming none of them — and without
            // this, the patch below would change nothing yet still print "Updated", which is a
            // write command claiming to have written.
            if edit_names_nothing(
                title.as_deref(),
                details.as_deref(),
                tag.as_deref(),
                assignee.as_deref(),
                parent.as_deref(),
                cwd.as_deref(),
                &add_blocker,
                &remove_blocker,
            ) {
                return Err(
                    "edit needs at least one of --title, --details, --tag, --assignee, \
                     --parent, --cwd, --add-blocker, --remove-blocker"
                        .to_string(),
                );
            }
            let blocked_by = if add_blocker.is_empty() && remove_blocker.is_empty() {
                None
            } else {
                let mut next = store.get(&id).map_err(|e| e.to_string())?.task.blocked_by;
                let remove_set: std::collections::HashSet<&str> =
                    remove_blocker.iter().map(|s| s.trim()).collect();
                next.retain(|b| !remove_set.contains(b.as_str()));
                next.extend(add_blocker);
                Some(next)
            };
            let task = store
                .update(
                    &id,
                    TaskPatch {
                        title,
                        details,
                        tag,
                        assignee,
                        parent,
                        cwd,
                        blocked_by,
                    },
                )
                .map_err(|e| e.to_string())?;
            task_event(&adi, &task, "updated");
            if json {
                print_json(&task);
            } else {
                println!("Updated task {}.", task.task.id);
                print_task(&task);
            }
        }
        TasksCommand::Complete {
            id,
            result,
            result_file,
            json,
        }
        | TasksCommand::Done {
            id,
            result,
            result_file,
            json,
        } => {
            let result = parse_result(result, result_file)?;
            let task = store.complete(&id, result).map_err(|e| e.to_string())?;
            task_event(&adi, &task, "completed");
            if json {
                print_json(&task);
            } else {
                println!("Completed task {}.", task.task.id);
                print_task(&task);
            }
        }
        TasksCommand::GiveUp { id, reason, json } => {
            let task = store.give_up(&id, &reason).map_err(|e| e.to_string())?;
            task_event(&adi, &task, "gave_up");
            if json {
                print_json(&task);
            } else {
                println!("Gave up on task {}.", task.task.id);
                print_task(&task);
            }
        }
        TasksCommand::Archive { id, cascade, json } => {
            let task = store.archive(&id, cascade).map_err(|e| e.to_string())?;
            task_event(&adi, &task, "archived");
            if json {
                print_json(&task);
            } else {
                println!("Archived task {}.", task.task.id);
                print_task(&task);
            }
        }
        TasksCommand::Reopen { id, json } => {
            let task = store.reopen(&id).map_err(|e| e.to_string())?;
            task_event(&adi, &task, "reopened");
            if json {
                print_json(&task);
            } else {
                println!("Reopened task {}.", task.task.id);
                print_task(&task);
            }
        }
        TasksCommand::Rm { id } | TasksCommand::Delete { id } => {
            store.delete(&id).map_err(|e| e.to_string())?;
            adi.agents().push_event_for_caller(
                format!("Task {id} deleted"),
                "task.deleted",
                serde_json::json!({ "id": id }),
            );
            println!("Deleted task {id}.");
        }
        TasksCommand::Comment {
            id,
            body,
            author,
            json,
        } => {
            let body = if body == "-" {
                use std::io::Read;
                let mut buf = String::new();
                std::io::stdin()
                    .read_to_string(&mut buf)
                    .map_err(|e| format!("couldn't read comment body from stdin: {e}"))?;
                buf
            } else {
                body
            };
            let author = author.or_else(|| {
                std::env::var("ADI_AGENT")
                    .ok()
                    .filter(|s| !s.trim().is_empty())
            });
            let comment = store
                .add_comment(&id, body, author)
                .map_err(|e| e.to_string())?;
            adi.agents().push_event_for_caller(
                format!("Comment {} added to task {id}", comment.id),
                "task.commented",
                serde_json::json!({ "id": id, "comment_id": comment.id }),
            );
            if json {
                print_json(&comment);
            } else {
                println!("Added comment {} to task {id}.", comment.id);
                print_comment(&comment);
            }
        }
        TasksCommand::Comments { id, json } => {
            let comments = store.list_comments(&id).map_err(|e| e.to_string())?;
            if json {
                print_json(&comments);
            } else if comments.is_empty() {
                println!("No comments on task {id}.");
            } else {
                for comment in &comments {
                    print_comment(comment);
                }
            }
        }
        TasksCommand::CommentRm { id, comment_id } => {
            store
                .delete_comment(&id, &comment_id)
                .map_err(|e| e.to_string())?;
            adi.agents().push_event_for_caller(
                format!("Comment {comment_id} deleted from task {id}"),
                "task.comment_deleted",
                serde_json::json!({ "id": id, "comment_id": comment_id }),
            );
            println!("Deleted comment {comment_id} from task {id}.");
        }
        TasksCommand::Block { id, by, json } => {
            let task = store.add_blocker(&id, &by).map_err(|e| e.to_string())?;
            task_event(&adi, &task, "updated");
            if json {
                print_json(&task);
            } else {
                println!("Task {} is now blocked by {by}.", task.task.id);
                print_task(&task);
            }
        }
        TasksCommand::Unblock { id, by, json } => {
            let task = store.remove_blocker(&id, &by).map_err(|e| e.to_string())?;
            task_event(&adi, &task, "updated");
            if json {
                print_json(&task);
            } else {
                println!("Removed blocker {by} from task {}.", task.task.id);
                print_task(&task);
            }
        }
    }
    Ok(())
}

/// Record `task.<verb>` onto the conversation running this command, if one is (a no-op for a
/// person at a terminal).
fn task_event(adi: &Adi, task: &TaskView, verb: &str) {
    let label = match verb {
        "gave_up" => "given up",
        other => other,
    };
    adi.agents().push_event_for_caller(
        format!("Task {} {label}", task.task.id),
        format!("task.{verb}"),
        serde_json::json!({
            "id": task.task.id,
            "title": task.task.title,
        }),
    );
}

/// Parse `--result`/`--result-file` into the JSON value to pass to `complete`, if either was
/// given. Giving both is refused rather than silently preferring one.
fn parse_result(
    result: Option<String>,
    result_file: Option<PathBuf>,
) -> Result<Option<serde_json::Value>, String> {
    match (result, result_file) {
        (Some(_), Some(_)) => Err("pass either --result or --result-file, not both".to_string()),
        (Some(s), None) => serde_json::from_str(&s)
            .map(Some)
            .map_err(|e| format!("--result is not valid JSON: {e}")),
        (None, Some(path)) => {
            let bytes = std::fs::read(&path)
                .map_err(|e| format!("couldn't read {}: {e}", path.display()))?;
            serde_json::from_slice(&bytes)
                .map(Some)
                .map_err(|e| format!("{} is not valid JSON: {e}", path.display()))
        }
        (None, None) => Ok(None),
    }
}

/// Whether an `edit` call named not one field to change — the hole that let it succeed as a
/// no-op (ADI-56; see the same check in `knowledge::edit_names_nothing`).
#[allow(clippy::too_many_arguments)]
fn edit_names_nothing(
    title: Option<&str>,
    details: Option<&str>,
    tag: Option<&str>,
    assignee: Option<&str>,
    parent: Option<&str>,
    cwd: Option<&str>,
    add_blocker: &[String],
    remove_blocker: &[String],
) -> bool {
    title.is_none()
        && details.is_none()
        && tag.is_none()
        && assignee.is_none()
        && parent.is_none()
        && cwd.is_none()
        && add_blocker.is_empty()
        && remove_blocker.is_empty()
}

/// Print a task in the compact human CLI format.
fn print_task(task: &TaskView) {
    println!(
        "{} — {} [{}]",
        task.task.id,
        task.task.title,
        task.effective.as_str()
    );
    println!("  {}", task_meta_line(task));
    if let Some(details) = &task.task.details {
        println!("  {details}");
    }
}

/// The one-line `key: value · key: value` summary shared by [`print_task`] and
/// [`print_task_show`].
fn task_meta_line(task: &TaskView) -> String {
    let mut meta = vec![format!("status: {}", task.task.status.as_str())];
    if let Some(project) = &task.task.project {
        meta.push(format!("project: {project}"));
    }
    if let Some(parent) = &task.task.parent {
        meta.push(format!("parent: {parent}"));
    }
    if let Some(tag) = &task.task.tag {
        meta.push(format!("tag: {tag}"));
    }
    if let Some(assignee) = &task.task.assignee {
        meta.push(format!("assignee: {assignee}"));
    }
    if let Some(cwd) = &task.task.cwd {
        meta.push(format!("cwd: {cwd}"));
    }
    if let Some(step_id) = task.task.step_id() {
        meta.push(format!("step: {step_id}"));
    }
    if task.children_total > 0 {
        meta.push(format!(
            "subtasks: {}/{} open",
            task.children_open, task.children_total
        ));
    }
    if !task.task.blocked_by.is_empty() {
        meta.push(format!(
            "blocked by: {} ({}/{} open)",
            task.task.blocked_by.join(", "),
            task.blocked_by_open,
            task.task.blocked_by.len()
        ));
    }
    if !task.blocks.is_empty() {
        meta.push(format!("blocks: {}", task.blocks.join(", ")));
    }
    if let Some(reason) = &task.task.give_up_reason {
        meta.push(format!("gave up: {reason}"));
    }
    meta.join(" · ")
}

/// Print a task the way `tasks show` does: the compact summary, then its instructions, its
/// input, the output shape a result must satisfy, any comments, and the exact commands to finish
/// or give up.
fn print_task_show(task: &TaskView, comments: &[TaskComment]) {
    print_task(task);
    println!();
    println!("Instructions:");
    match &task.task.details {
        Some(details) => println!("  {details}"),
        None => println!("  (none)"),
    }
    if let Some(input) = &task.task.input {
        println!();
        println!("Input:");
        print_indented_json(input);
    }
    if let Some(schema) = &task.task.output_schema {
        println!();
        println!("Required output shape:");
        print_indented_json(schema);
    }
    if !comments.is_empty() {
        println!();
        println!("Comments ({}):", comments.len());
        for comment in comments {
            print_comment(comment);
        }
    }
    println!();
    println!("To finish:");
    if task.task.output_schema.is_some() {
        println!(
            "  adi-mono tasks complete {} --result '<json matching the shape above>'",
            task.task.id
        );
    } else {
        println!("  adi-mono tasks complete {}", task.task.id);
    }
    println!("To give up:");
    println!(
        "  adi-mono tasks give-up {} --reason \"<why>\"",
        task.task.id
    );
}

fn print_comment(comment: &TaskComment) {
    let who = comment.author.as_deref().unwrap_or("anonymous");
    println!("  [{}] {} (unix {}):", comment.id, who, comment.created_at);
    for line in comment.body.lines() {
        println!("    {line}");
    }
}

/// Pretty-print `value` indented two spaces, for the blocks `print_task_show` shows under
/// "Input:" and "Required output shape:".
fn print_indented_json(value: &serde_json::Value) {
    let pretty = serde_json::to_string_pretty(value).unwrap_or_else(|_| value.to_string());
    for line in pretty.lines() {
        println!("  {line}");
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use clap::Parser;

    /// A parser for this group alone, the way `knowledge`'s tests do it.
    #[derive(Debug, Parser)]
    struct Harness {
        #[command(subcommand)]
        command: TasksCommand,
    }

    fn parse(args: &[&str]) -> TasksCommand {
        Harness::try_parse_from(std::iter::once("tasks").chain(args.iter().copied()))
            .expect("parses")
            .command
    }

    /// ADI-56: a call naming no field at all parses (every field on `edit` is optional), but must
    /// not be mistaken for an edit that actually changed something.
    #[test]
    fn edit_naming_no_field_is_recognized_as_empty() {
        let TasksCommand::Edit {
            title,
            details,
            tag,
            assignee,
            parent,
            add_blocker,
            remove_blocker,
            cwd,
            ..
        } = parse(&["edit", "task-1"])
        else {
            panic!("expected edit");
        };
        assert!(edit_names_nothing(
            title.as_deref(),
            details.as_deref(),
            tag.as_deref(),
            assignee.as_deref(),
            parent.as_deref(),
            cwd.as_deref(),
            &add_blocker,
            &remove_blocker,
        ));

        let TasksCommand::Edit {
            title,
            details,
            tag,
            assignee,
            parent,
            add_blocker,
            remove_blocker,
            cwd,
            ..
        } = parse(&["edit", "task-1", "--title", "New title"])
        else {
            panic!("expected edit");
        };
        assert!(!edit_names_nothing(
            title.as_deref(),
            details.as_deref(),
            tag.as_deref(),
            assignee.as_deref(),
            parent.as_deref(),
            cwd.as_deref(),
            &add_blocker,
            &remove_blocker,
        ));

        let TasksCommand::Edit {
            title,
            details,
            tag,
            assignee,
            parent,
            add_blocker,
            remove_blocker,
            cwd,
            ..
        } = parse(&["edit", "task-1", "--add-blocker", "task-2"])
        else {
            panic!("expected edit");
        };
        assert!(!edit_names_nothing(
            title.as_deref(),
            details.as_deref(),
            tag.as_deref(),
            assignee.as_deref(),
            parent.as_deref(),
            cwd.as_deref(),
            &add_blocker,
            &remove_blocker,
        ));
    }
}
