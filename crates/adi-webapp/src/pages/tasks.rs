//! The Tasks page: a view of the task tree (`~/.adi/mono/tasks/tasks.json`) as a nested table,
//! a create form, and a collapsed block of finished tasks; deeper mutations stay in the
//! `adi-mono tasks ...` CLI surface.

use adi_ui::{EmptyRow, Icon, IconSize, Lucide, Row as TableRow, Table};
use adi_webapp_api::types::{NewTask, TaskRow, TasksState};
use leptos::prelude::*;

use crate::fetch;
use crate::state::{Flash, State, TasksForm};
use crate::ui::{
    Key, TextField, apply_mutation, confirm, effective_label_title, flash_view, menu_item, prompt,
    row_actions, sort_rows, task_tree_rows, updated_text,
};

/// The columns of both task tables — the open tree and the collapsed Done block, which are the
/// same rows split by status. The trailing blank one holds the row's Archive / Reopen controls.
pub(crate) const COLS: &[&str] = &["Task", "ID", "Project", "Tag", "Status", "Subtasks", ""];

/// The Tasks page: a view of the task tree (`~/.adi/mono/tasks/tasks.json`) as a nested table,
/// a create form, and a collapsed block of finished tasks; deeper mutations stay in the
/// `adi-mono tasks ...` CLI surface.
pub(crate) fn tasks_view(state: State, form: TasksForm) -> AnyView {
    let tasks = state.tasks;
    let projects = state.projects;
    let secs_since = state.secs_since;
    let flash = state.flash;
    let TasksForm {
        title,
        project,
        parent,
        tag,
        cwd,
        details,
        busy,
        show_done,
        ..
    } = form;
    view! {
        <section class="adi-panel">
            <div class="adi-panel__head">
                <span class="adi-updated" title="Open tasks, at every depth">
                    {move || tasks.get().map_or_else(|| "\u{2014}".to_string(),
                        |t| format!("{} open", t.tasks.iter().filter(|x| !is_finished(&x.effective)).count()))}
                </span>
                <span class="adi-spacer"></span>
                <span class="adi-updated">{move || updated_text(tasks, secs_since)}</span>
            </div>

            <Table state=state.tables.tasks>{move || task_rows(state, false)}</Table>
        </section>

        {move || needs_input_view(state, form)}

        <section class="adi-panel">
            <div class="adi-panel__head">
                <h2 class="adi-panel__title">"New task"</h2>
            </div>

            <form class="adi-form" on:submit=move |ev| {
                ev.prevent_default();
                let t = title.get().trim().to_string();
                if t.is_empty() {
                    flash.set(Some(Flash::err("A task title is required.".to_string())));
                    return;
                }
                let det = details.get().trim().to_string();
                let par = parent.get().trim().to_string();
                let tg = tag.get().trim().to_string();
                let proj = project.get().trim().to_string();
                let dir = cwd.get().trim().to_string();
                let body = NewTask {
                    title: t.clone(),
                    details: (!det.is_empty()).then_some(det),
                    project: (!proj.is_empty()).then_some(proj),
                    tag: (!tg.is_empty()).then_some(tg),
                    parent: (!par.is_empty()).then_some(par),
                    cwd: (!dir.is_empty()).then_some(dir),
                    assignee: None,
                };
                title.set(String::new());
                details.set(String::new());
                parent.set(String::new());
                tag.set(String::new());
                // Keep the project *and* the directory — several tasks about one place is the
                // normal case, and retyping the path each time is how one of them gets it wrong.
                apply_tasks(state, Some(busy), fetch::create_task(body));
            }>
                <TextField id="task-title" label="Title" placeholder="What needs doing?" wide=true
                    field_class="adi-field--grow" value=title />
                <div class="adi-field">
                    <label class="adi-field__label" for="task-project">"Project"</label>
                    <select class="adi-input" id="task-project"
                        prop:value=move || project.get()
                        on:change=move |ev| project.set(event_target_value(&ev))>
                        <option value="">"— none —"</option>
                        {move || projects.get().map(|p| p.projects.into_iter()
                            .filter(|proj| !proj.is_archived())
                            .map(|proj| {
                                let id = proj.id.clone();
                                let label = proj.name.clone();
                                view! { <option value=id>{label}</option> }
                            }).collect::<Vec<_>>()).unwrap_or_default()}
                    </select>
                </div>
                <div class="adi-field">
                    <label class="adi-field__label" for="task-parent">"Parent (subtask of)"</label>
                    <select class="adi-input" id="task-parent"
                        prop:value=move || parent.get()
                        on:change=move |ev| parent.set(event_target_value(&ev))>
                        <option value="">"— none (root) —"</option>
                        {move || tasks.get().map(|t| t.tasks.into_iter().map(|task| {
                            let id = task.id.clone();
                            let label = format!("{} · {}", task.id, task.title);
                            view! { <option value=id>{label}</option> }
                        }).collect::<Vec<_>>()).unwrap_or_default()}
                    </select>
                </div>
                <TextField id="task-tag" label="Tag" placeholder="agent name" mono=true
                    hint="= an agent name auto-starts it" value=tag />
                <TextField id="task-cwd" label="Working dir" placeholder="/path/to/work (optional)"
                    mono=true wide=true
                    hint="where a run picking this up starts; subtasks inherit it" value=cwd />
                <TextField id="task-details" label="Details" placeholder="optional notes" wide=true
                    field_class="adi-field--grow" value=details />
                <button class="adi-btn adi-btn--primary" type="submit" prop:disabled=move || busy.get()>
                    "Add task"
                </button>
            </form>
            {flash_view(flash)}
            <div class="adi-hint">
                "A row's menu archives it, which takes the task and its subtasks off the plate; "
                "under Done, the menu reopens one or deletes it for good (its subtasks reparent). "
                "Completing and editing stay in the " <code>"adi-mono tasks"</code> " CLI."
            </div>
        </section>

        {done_section(state, show_done)}
    }
    .into_any()
}

/// Whether a computed effective status counts as finished — the tasks that drop out of the main
/// tree into the collapsed block. `archived` rides along with `done`: both are off the plate.
pub(crate) fn is_finished(effective: &str) -> bool {
    matches!(effective, "done" | "archived")
}

/// The finished tasks: their own collapsed panel at the foot of the page, with a caret header and
/// a count. Renders nothing at all until something is actually finished, so a fresh tree stays
/// quiet. Mirrors the archive on the Projects page.
fn done_section(state: State, show: RwSignal<bool>) -> AnyView {
    view! {
        {move || {
            let n = state.tasks.get().map_or(0, |t| {
                t.tasks.iter().filter(|x| is_finished(&x.effective)).count()
            });
            (n > 0).then(|| {
                let open = show.get();
                view! {
                    <section class="adi-panel">
                        <div class="adi-panel__head">
                            {fold_button(open, "Done", n, move || show.update(|v| *v = !*v))}
                        </div>
                        {open.then(|| view! { <Table state=state.tables.tasks_done>{move || task_rows(state, true)}</Table> }.into_any())}
                    </section>
                }
                .into_any()
            })
        }}
    }
    .into_any()
}

/// The heading of a section that folds — Done here, Archived on the Tools page: a chevron that
/// turns, the word, and how many rows are under it in meta type.
pub(crate) fn fold_button(
    open: bool,
    label: &'static str,
    count: usize,
    toggle: impl Fn() + 'static,
) -> AnyView {
    let chevron = if open {
        Lucide::ChevronDown
    } else {
        Lucide::ChevronRight
    };
    view! {
        <button class="adi-fold" type="button" aria-expanded=open.to_string()
            on:click=move |_| toggle()>
            <Icon icon=chevron size=IconSize::Md/>
            {label}
            <span class="adi-muted adi-tabnums">{count.to_string()}</span>
        </button>
    }
    .into_any()
}

/// Run a task mutation (create, archive, reopen): set the returned tree, or flash the error;
/// toggles `busy` around the request when a form is driving it.
fn apply_tasks<F>(state: State, busy: Option<RwSignal<bool>>, fut: F)
where
    F: std::future::Future<Output = Result<TasksState, String>> + 'static,
{
    apply_mutation(state, busy, |s, t| s.tasks.set(Some(t)), fut);
}

/// Spec section F: every open task carrying an `output_schema` — a person task a `ctx.task`/
/// `ctx.ask` assigned, almost always — gets a form here, rendered from that schema, that finishes
/// it through the same validation `adi-mono tasks complete --result` applies. Renders nothing at
/// all while none are open, so an ordinary task tree with no workflow in it looks exactly as it
/// did before this existed.
fn needs_input_view(state: State, form: TasksForm) -> AnyView {
    let Some(st) = state.tasks.get() else {
        return ().into_any();
    };
    let mut waiting: Vec<TaskRow> = st
        .tasks
        .into_iter()
        .filter(|t| t.status == "open" && t.output_schema.is_some())
        .collect();
    if waiting.is_empty() {
        return ().into_any();
    }
    waiting.sort_by(|a, b| a.created_at.cmp(&b.created_at));
    view! {
        <section class="adi-panel">
            <div class="adi-panel__head">
                <h2 class="adi-panel__title">"Needs your input"</h2>
                <span class="adi-updated adi-tabnums">{waiting.len().to_string()}</span>
            </div>
            {waiting.iter().map(|t| completion_card(state, form, t)).collect::<Vec<_>>()}
        </section>
    }
    .into_any()
}

/// One task's completion form: its instructions/input for context, the `output_schema` it must
/// satisfy (shown for reference, not re-derived into per-field inputs — see the module doc on
/// why a raw-JSON box is what this build offers), a Submit that validates server-side exactly as
/// the CLI does, and a Give-up that stores a reason without touching the task's stored status.
fn completion_card(state: State, form: TasksForm, t: &TaskRow) -> AnyView {
    let id = t.id.clone();
    let submit_id = id.clone();
    let giveup_id = id.clone();
    let draft_id = id.clone();
    let input_id = id.clone();
    let schema = t.output_schema.clone().unwrap_or_default();
    view! {
        <div class="adi-field adi-field--full">
            <p>
                <span class="adi-taskrow__title">{t.title.clone()}</span>
                {t.assignee.clone().map(|a| view! { " — for "<span class="adi-chip">{a}</span> })}
            </p>
            {t.details.clone().map(|d| view! { <p class="adi-cell__sub">{d}</p> })}
            {t.input.clone().map(|v| view! {
                <details class="adi-field">
                    <summary class="adi-field__label">"Input"</summary>
                    <pre class="adi-mono adi-cell__sub">{serde_json::to_string_pretty(&v).unwrap_or_default()}</pre>
                </details>
            })}
            <details class="adi-field">
                <summary class="adi-field__label">"Required result shape"</summary>
                <pre class="adi-mono adi-cell__sub">{serde_json::to_string_pretty(&schema).unwrap_or_default()}</pre>
            </details>
            <div class="adi-copyrow">
                <textarea class="adi-textarea adi-mono" rows="3" placeholder="{} (the result, as JSON)"
                    prop:value=move || form.completion_drafts.get().get(&input_id).cloned().unwrap_or_default()
                    on:input=move |ev| {
                        let text = event_target_value(&ev);
                        form.completion_drafts.update(|m| { m.insert(draft_id.clone(), text); });
                    }></textarea>
                <button class="adi-btn adi-btn--primary" type="button"
                    on:click=move |_| submit_completion(state, form, submit_id.clone())>
                    "Submit"
                </button>
                <button class="adi-btn adi-btn--ghost" type="button"
                    on:click=move |_| give_up(state, giveup_id.clone())>
                    "Give up"
                </button>
            </div>
        </div>
    }
    .into_any()
}

/// Parse the draft box as JSON and complete the task with it — the same validation
/// `adi-mono tasks complete --result` runs, server-side, against the task's own `output_schema`.
fn submit_completion(state: State, form: TasksForm, id: String) {
    let raw = form
        .completion_drafts
        .get_untracked()
        .get(&id)
        .cloned()
        .unwrap_or_default();
    let result = if raw.trim().is_empty() {
        None
    } else {
        match serde_json::from_str(&raw) {
            Ok(v) => Some(v),
            Err(e) => {
                state.flash.set(Some(Flash::err(format!(
                    "the result box isn't valid JSON: {e}"
                ))));
                return;
            }
        }
    };
    let cleared = id.clone();
    apply_mutation(
        state,
        None,
        move |s, t| {
            s.tasks.set(Some(t));
            form.completion_drafts.update(|m| {
                m.remove(&cleared);
            });
        },
        fetch::complete_task(id, result),
    );
}

/// Ask for a reason and give up on the task (a stored fact; `status` is left exactly as it was).
fn give_up(state: State, id: String) {
    let Some(reason) = prompt("Why are you giving up on this task?", "") else {
        return;
    };
    if reason.trim().is_empty() {
        return;
    }
    apply_tasks(state, None, fetch::give_up_task(id, reason));
}

/// Render a task table body: a loading/empty placeholder, or the tree flattened into rows (a
/// parent immediately followed by its subtree), each indented by its depth. `finished` picks the
/// side of the split — the open tree, or the collapsed Done block — and with it the row's menu:
/// Archive on a live row, Reopen and Delete on a finished one.
///
/// Each side is tree-flattened over its own subset, so an open subtask of a finished parent
/// re-roots into the main tree rather than disappearing with its parent.
///
/// The sort orders the flat list *before* flattening, so it reorders siblings and the tree
/// survives — sorting by status shouldn't tear subtasks away from the task they belong to.
fn task_rows(state: State, finished: bool) -> AnyView {
    let table = if finished {
        state.tables.tasks_done
    } else {
        state.tables.tasks
    };
    let Some(state_tasks) = state.tasks.get() else {
        return view! { <EmptyRow state=table>"Loading…"</EmptyRow> }.into_any();
    };
    let mut rows: Vec<_> = state_tasks
        .tasks
        .into_iter()
        .filter(|t| is_finished(&t.effective) == finished)
        .collect();
    if rows.is_empty() {
        return view! { <EmptyRow state=table>{if finished {
            "Nothing finished yet."
        } else {
            "No open tasks — add one below, or use the adi-mono tasks add CLI command."
        }}</EmptyRow> }
        .into_any();
    }
    sort_rows(&mut rows, table.sort.get(), task_key, |t| {
        Key::text(&t.title)
    });

    task_tree_rows(rows)
        .into_iter()
        .map(|(depth, t)| {
            let action = {
                let id = t.id.clone();
                let items = if finished {
                    let del_id = id.clone();
                    vec![
                        menu_item(state, "Reopen", false, move || {
                            apply_tasks(state, None, fetch::reopen_task(id.clone()));
                        }),
                        menu_item(state, "Delete", true, move || {
                            if !confirm(&format!(
                                "Permanently delete task {del_id}? This cannot be undone.")) {
                                return;
                            }
                            apply_tasks(state, None, fetch::delete_task(del_id.clone()));
                        }),
                    ]
                } else {
                    vec![menu_item(state, "Archive", false, move || {
                        apply_tasks(state, None, fetch::archive_task(id.clone()));
                    })]
                };
                row_actions(state, format!("task:{}", t.id), (), items)
            };
            view! { <TableRow state=table cell=move |col| task_cell(col, &t, depth) actions=action/> }.into_any()
        })
        .collect::<Vec<_>>()
        .into_any()
}

/// A task's sort key under `col`. Shared with a project's Tasks panel, which shows a subset of
/// the same columns over the same rows.
pub(crate) fn task_key(t: &TaskRow, col: &str) -> Key {
    match col {
        "ID" => Key::text(&t.id),
        "Project" => Key::maybe(t.project.as_deref()),
        "Tag" => Key::maybe(t.tag.as_deref()),
        "Status" => Key::text(&t.effective),
        "Subtasks" => Key::count(t.children_open),
        // "Task", and any header without a key of its own.
        _ => Key::text(&t.title),
    }
}

/// One task's cell under `col`, indented by its `depth` in the tree. Matching the header text —
/// the same key the sort uses — is what lets the user hide and reorder columns without the row
/// builder knowing about it. Shared with a project's Tasks panel.
pub(crate) fn task_cell(col: &str, t: &TaskRow, depth: usize) -> AnyView {
    /// An optional tag cell — the shape both Project and Tag render as.
    fn chip(value: Option<&String>) -> AnyView {
        match value {
            Some(v) if !v.trim().is_empty() => {
                view! { <span><span class="adi-chip">{v.clone()}</span></span> }.into_any()
            }
            _ => view! { <span><span class="adi-muted">"—"</span></span> }.into_any(),
        }
    }
    match col {
        "ID" => view! { <span class="adi-mono adi-muted">{t.id.clone()}</span> }.into_any(),
        "Project" => chip(t.project.as_ref()),
        "Tag" => chip(t.tag.as_ref()),
        "Status" => {
            let label = effective_label_title(&t.effective);
            view! {
                <span><span class="adi-tstatus" data-status=t.effective.clone()>{label}</span></span>
            }
            .into_any()
        }
        "Subtasks" => {
            let subtasks = if t.children_total > 0 {
                format!("{}/{} open", t.children_open, t.children_total)
            } else {
                String::new()
            };
            view! { <span class="adi-muted adi-tabnums">{subtasks}</span> }.into_any()
        }
        // "Task", and anything the layout offers that this match doesn't name.
        _ => task_title(t, depth, None),
    }
}

/// The Task cell: the title behind one hairline rail per level of depth, so a subtask reads as
/// belonging to the row above it, with a sub-project's `marker` after it when the row is filed
/// somewhere else. Shared with a project's Tasks panel.
pub(crate) fn task_title(t: &TaskRow, depth: usize, marker: Option<AnyView>) -> AnyView {
    // The hover text is what a row can say without a column of its own: the details, and the
    // directory the work happens in when the task names one.
    let mut hover = t.details.clone().unwrap_or_default();
    if let Some(cwd) = t.cwd.as_deref().filter(|c| !c.trim().is_empty()) {
        if !hover.is_empty() {
            hover.push_str("\n\n");
        }
        hover.push_str(&format!("cwd: {cwd}"));
    }
    let rails = (0..depth)
        .map(|_| view! { <span class="adi-taskrow__rail" aria-hidden="true"></span> })
        .collect::<Vec<_>>();
    view! {
        <span class="adi-taskrow" title=hover>
            {rails}
            <span class="adi-taskrow__title">{t.title.clone()}</span>
            {marker}
        </span>
    }
    .into_any()
}
