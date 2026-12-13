//! The Agents panel of the project detail page.

use adi_ui::{EmptyRow, Row as TableRow, Table};
use adi_webapp_api::types::{AgentsState, SaveAgent};
use leptos::prelude::*;

use crate::fetch;
use crate::pages::agents::{
    agent_actions, agent_cell, agent_key, agent_name_cell, open_agent_editor,
    project_run_limit_view,
};
use crate::routing::{ProjectSection, Route, reconfigure_href};
use crate::state::{AgentsForm, AgentsWatch, Flash, State};
use crate::ui::{Key, TextField, apply_mutation, menu_item, row_actions, sort_rows};

/// The panel's columns. No Project column — every row is this project's (or a sub-project's,
/// which the Name cell marks inline) — and a Status one the global page doesn't carry, since
/// this panel is where a project's agents are actually watched running.
pub(crate) const COLS: &[&str] = &["Name", "Backend", "Model", "Status", ""];

/// The project detail page's quick agent create form (name, backend, system prompt; the project
/// is fixed to the open project). Full editing — models, permission modes, backend params —
/// lives on the Agents page. `Copy` so it threads into the panel view and its submit handler.
#[derive(Clone, Copy)]
pub(crate) struct QuickAgentForm {
    pub(crate) name: RwSignal<String>,
    pub(crate) backend: RwSignal<String>,
    pub(crate) system_prompt: RwSignal<String>,
    pub(crate) busy: RwSignal<bool>,
}

/// The Agents panel on a project's detail page: the agents filed under this project (from the
/// shared list at `/api/agents`) with live Run/View/Stop actions, plus a quick create form
/// pre-scoped to it.
pub(crate) fn agents_panel(
    state: State,
    form: QuickAgentForm,
    watch: AgentsWatch,
    edit_form: AgentsForm,
    route: RwSignal<Route>,
) -> AnyView {
    let QuickAgentForm {
        name,
        backend,
        system_prompt,
        busy,
    } = form;
    let agents = state.agents;
    view! {
        <section class="adi-panel">
            <div class="adi-panel__head">
                <h2 class="adi-panel__title">"Agents"</h2>
                // This project's own run cap. It counts the agents filed *directly* under it — a
                // sub-project's runs weigh on that sub-project, which sets its own number.
                {project_run_limit_view(state)}
                <span class="adi-spacer"></span>
                <span class="adi-updated">"filed under this project & its sub-projects"</span>
            </div>
            <Table state=state.tables.project_agents>{move || project_agent_rows(state, watch, edit_form, route)}</Table>
            <form class="adi-form" on:submit=move |ev| {
                ev.prevent_default();
                let id = state.current_project.get_untracked();
                if id.is_empty() {
                    return;
                }
                let nm = name.get().trim().to_string();
                if nm.is_empty() {
                    state.flash.set(Some(Flash::err("An agent name is required.".to_string())));
                    return;
                }
                let be = backend.get().trim().to_string();
                if be.is_empty() {
                    state.flash.set(Some(Flash::err("Pick a backend.".to_string())));
                    return;
                }
                let mut arguments = std::collections::BTreeMap::new();
                let prompt = system_prompt.get();
                if !prompt.is_empty() {
                    arguments.insert("system_prompt".to_string(), prompt.into());
                }
                let body = SaveAgent {
                    name: nm.clone(),
                    // Created with no chain, so this panel states the runtime itself.
                    backend: Some(be),
                    arguments,
                    tags: None,
                    starred: None,
                    project: Some(id),
                    avatar: None,
                    bin_tools: None,
                    mcp: None,
                    prelude: None,
                    secrets: None,
                    // This panel only creates; renaming lives on the Agents page.
                    // No form offers the knowledge bases or the memory toggle yet, so none of them
                    // states one: `None` leaves whatever the agent already has. Set them with
                    // `adi-mono agents save --knowledge … --memory` until the editor grows the
                    // checkboxes.
                    knowledge: None,
                    memory: None,
                    dispatch: None,
                    // Same as `knowledge`/`memory` above: not offered here, so not stated.
                    can_spawn: None,
                    // The ordered backend list is the agent editor's; this panel creates an agent
                    // and leaves what it answers on to be set there.
                    backends: None,
                    // This form doesn't edit the run environment — `None` leaves whatever the
                    // agent already has, instead of clearing it on every save.
                    path: None,
                    env: None,
                    unattended: None,
                    pycode: None,
                    tscode: None,
                    code_only: None,
                    rename_from: None,
                    // Absent means human — this is the control panel.
                    created_by: None,
                };
                name.set(String::new());
                system_prompt.set(String::new());
                apply_mutation(state, Some(busy),
                    |s: State, a: AgentsState| s.agents.set(Some(a)), fetch::save_agent(body));
            }>
                <TextField id="pagent-name" label="Name" placeholder="athz-solver" mono=true
                    hint="a task tagged this name auto-starts it" value=name />
                <div class="adi-field">
                    <label class="adi-field__label" for="pagent-backend">"Backend"</label>
                    <select class="adi-input" id="pagent-backend"
                        prop:value=move || backend.get()
                        on:change=move |ev| backend.set(event_target_value(&ev))>
                        <option value="">"— pick a backend —"</option>
                        {move || agents.get().map(|a| a.form.backends.into_iter().map(|b| {
                            let id = b.id.clone();
                            view! { <option value=id>{b.label}</option> }
                        }).collect::<Vec<_>>()).unwrap_or_default()}
                    </select>
                </div>
                <TextField id="pagent-prompt" label="System prompt" placeholder="optional seed prompt" wide=true
                    field_class="adi-field--grow" value=system_prompt />
                <button class="adi-btn adi-btn--primary" type="submit" prop:disabled=move || busy.get()>
                    "Add agent"
                </button>
            </form>
            <div class="adi-hint">
                "These appear in the global agents list too. Models, permission modes, and other "
                "backend params live on the Agents page."
            </div>
        </section>
    }
    .into_any()
}

/// Rows for the project's agent table: this project's own agents plus those filed under its
/// nested sub-projects (each marked with a chip linking to the owning sub-project), with the
/// shared Run/View/Stop actions and an Edit that hands the agent to the full form on the Agents
/// page. Loading/empty placeholders otherwise.
fn project_agent_rows(
    state: State,
    watch: AgentsWatch,
    edit_form: AgentsForm,
    route: RwSignal<Route>,
) -> AnyView {
    // The open project and the sub-projects nested under it — their agents fold into this panel,
    // marked as such.
    let scope = super::ProjectScope::open(state, true);
    let table = state.tables.project_agents;
    let Some(st) = state.agents.get() else {
        return view! { <EmptyRow state=table>"Loading…"</EmptyRow> }.into_any();
    };
    let mut mine: Vec<_> = st
        .agents
        .into_iter()
        .filter(|a| scope.contains(a.project.as_deref()))
        .collect();
    if mine.is_empty() {
        return view! { <EmptyRow state=table>"No agents in this project yet — add one below."</EmptyRow> }.into_any();
    }
    sort_rows(
        &mut mine,
        table.sort.get(),
        |a, col| match col {
            // The panel's own column: running agents first on a descending sort.
            "Status" => Key::Bool(a.running),
            other => agent_key(a, other),
        },
        |a| Key::text(&a.name),
    );
    mine.into_iter()
        .map(|a| {
            // If the agent belongs to a sub-project rather than this one, mark it with a chip
            // that opens that sub-project's Agents section. Kept as its ids, not a built view:
            // the cell builder is called per column, so it renders the marker rather than
            // consuming one.
            let owner = scope.owner(a.project.as_deref());
            // The full 49-field form lives on the agent's own editor page; Edit takes you there,
            // rather than duplicating the schema-driven form in this panel.
            let a_edit = a.clone();
            let a_name = a.name.clone();
            let edit = menu_item(state, "Edit", false, move || {
                open_agent_editor(state, route, edit_form, Some(&a_edit));
            });
            // The setup wizard, on this agent — a real navigation into the root document (see
            // `routing::reconfigure_href`), not a route change.
            let reconfigure = menu_item(state, "Reconfigure", false, move || {
                if let Some(w) = web_sys::window() {
                    let _ = w.location().set_href(&reconfigure_href(&a_name));
                }
            });
            let actions = row_actions(
                state,
                format!("agent:{}", a.name),
                agent_actions(state, watch, &a),
                vec![edit, reconfigure],
            );
            view! { <TableRow state=table cell=move |col| match col {
                // Running is a live state: the accent dot (DESIGN.md §3), not a badge.
                "Status" => {
                    if a.running {
                        view! {
                            <span class="adi-status" data-state="running">
                                <span class="adi-status__led"></span>"running"
                            </span>
                        }
                        .into_any()
                    } else {
                        view! { <span><span class="adi-muted">"—"</span></span> }.into_any()
                    }
                }
                // Only the Name cell differs from the global page's, by carrying the owning
                // sub-project's marker after the name.
                "Name" => {
                    let marker = owner.clone().map(|(oid, oname)| {
                        super::sub_marker(state, route, oid, oname, ProjectSection::Agents)
                    });
                    view! { <span>{agent_name_cell(&a)}{marker}</span> }.into_any()
                }
                other => agent_cell(other, &a),
            } actions=actions/> }
            .into_any()
        })
        .collect::<Vec<_>>()
        .into_any()
}
