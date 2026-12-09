//! The Hive settings page: every service declared across all projects' and dashboards'
//! `.adi/hive.yaml` plus the global front door, each with a live running/stopped indicator. This
//! view is meant to be the one place every hive service is visible, whichever adi-hive instance
//! actually supervises it.
//!
//! The front-door group is read-only here — see [`FRONT_DOOR_READ_ONLY_REASON`] — because it is
//! either a hand-managed file this page would be a second, easy-to-forget way to edit, or (the
//! common case) generated fresh by adi-core on every `up` and every pairing, which would silently
//! discard whatever this page wrote to it.

use adi_ui::{EmptyRow, Row as TableRow, Table};
use adi_webapp_api::types::{
    Dashboard, FRONT_DOOR_READ_ONLY_REASON, FrontDoorStatus, HiveService, Project, ServiceState,
};
use leptos::prelude::*;
use wasm_bindgen_futures::spawn_local;

use crate::fetch;
use crate::routing::{Route, open_project, project_href, push_state};
use crate::state::{Flash, State};
use crate::ui::{Sort, cpu_cell, dash, fmt_bytes, fmt_cpu, fmt_ports, memory_cell};

/// Every column the Hive table can show, in its declared order — the set the settings menu
/// offers, and the order a user who has never rearranged it sees. Sort keys and cell builders
/// both match on the header *text*, so a column can move or hide without either noticing.
/// The trailing blank column holds the row's Start/Stop control and does not sort.
pub(crate) const COLS: &[&str] = &[
    "Source", "Service", "Host", "Ports", "Command", "Restart", "Start", "CPU", "Memory", "Status",
    "",
];

/// Re-fetch `/api/hive` — which re-reads every project's `.adi/hive.yaml` and the global hive
/// from disk (re-running any `bash`…`` port commands) — and refresh the Services view.
fn reload_hive(state: State) {
    spawn_local(async move {
        match fetch::hive().await {
            Ok(h) => {
                // Whatever the re-read changed is now in the table; if it changed nothing, there
                // is nothing to report either.
                state.hive.set(Some(h));
                state.flash.set(None);
            }
            Err(e) => state.flash.set(Some(Flash::err(format!(
                "Couldn't reload hive config: {e}"
            )))),
        }
    });
}

/// What this page is for — shared between the loading state (before `front_door_hint` has a
/// status to append) and the loaded one.
const HIVE_PAGE_SUMMARY: &str = "Every service declared across your projects, dashboards, and \
    this machine's front door, with what is actually running.";

/// What this page shows, plus this machine's front-door state — matching the wording
/// `adi-mono status` and the installers already use (`apps/linux/install.sh`), so a person meets
/// one consistent explanation of ".adi routing" rather than a fourth phrasing of it here.
///
/// "Not routed" is the ordinary state of a fresh node (ADI-MONO-59: nothing binds `:80` until the
/// operator asks), so it reads as a fact rather than a fault — the panel already works over plain
/// `http://` either way.
fn front_door_hint(front_door: FrontDoorStatus) -> String {
    let status = match (front_door.routed, front_door.answering) {
        (true, true) => "This machine's front door is running and `.adi` is routed here \u{2014} \
             http://app.adi works."
            .to_string(),
        (true, false) => "`.adi` is routed here, but nothing is answering behind it \u{2014} \
             `adi-mono dns grant-network` repairs it."
            .to_string(),
        (false, true) => {
            "This machine's front door is running, but `.adi` is not routed here yet \u{2014} \
             `adi-mono dns install-route` finishes it."
                .to_string()
        }
        (false, false) => {
            "This machine's front door is off, which is the normal state until you ask for it: \
             the panel already works over plain http; `.adi` needs \
             `adi-mono dns install-route`."
                .to_string()
        }
    };
    format!("{HIVE_PAGE_SUMMARY} {status}")
}

/// The Hive page: one table of every declared service, with what it all adds up to in the head.
pub(crate) fn hive_view(state: State, route: RwSignal<Route>) -> AnyView {
    let State { hive, .. } = state;
    view! {
        <section class="adi-panel">
            <div class="adi-panel__head">
                <h2 class="adi-panel__title">"Services"</h2>
                <span class="adi-updated"
                    title="Declared services, how many are running, and how many are on-demand services waiting to be visited">
                    {move || hive.get().map_or_else(|| "\u{2014}".to_string(), |h| {
                        let idle = h.services.iter()
                            .filter(|s| s.state == ServiceState::IdleStopped).count();
                        let running = h.services.iter().filter(|s| s.running).count();
                        // The idle count only earns its place when there is one — on a hive with no
                        // on-demand services this line reads exactly as it always did.
                        if idle == 0 {
                            format!("{} declared · {running} running", h.services.len())
                        } else {
                            format!("{} declared · {running} running · {idle} idle-stopped",
                                    h.services.len())
                        }
                    })}
                </span>
                <span class="adi-spacer"></span>
                <span class="adi-updated" title="Total CPU and memory of every running service">
                    {move || hive.get().map_or_else(|| "\u{2014}".to_string(), |h| {
                        let (cpu, mem) = h.services.iter().filter_map(|s| s.usage.as_ref())
                            .fold((0.0_f32, 0_u64), |(c, m), u|
                                (c + u.cpu_percent, m.saturating_add(u.memory_bytes)));
                        format!("{} CPU · {}", fmt_cpu(cpu), fmt_bytes(mem))
                    })}
                </span>
                <button class="adi-btn adi-btn--ghost" type="button"
                    title="Re-read every project's .adi/hive.yaml and the global hive from disk"
                    on:click=move |_| reload_hive(state)>"Reload config"</button>
            </div>
            <Table state=state.tables.hive>{move || hive_rows(state, route)}</Table>
            <p class="adi-hint">
                {move || hive.get().map_or_else(
                    || HIVE_PAGE_SUMMARY.to_string(),
                    |h| front_door_hint(h.front_door),
                )}
            </p>
        </section>
    }
    .into_any()
}

/// The separator between the steps of a source's name path.
const PATH_SEP: &str = " > ";

/// Where a service comes from, as the Source cell reads it. A service carries only ids, so the
/// human `label` — a project's full name path, a dashboard's name — is resolved per render
/// against the loaded listings.
///
/// `group` keeps the page's long-standing grouping (front-door, then dashboards, then projects)
/// and, with `label`, gives the Source column its order for free: derived `Ord` compares the
/// group first, then the very text the cell shows.
#[derive(Clone, PartialEq, Eq, PartialOrd, Ord)]
struct Source {
    group: u8,
    label: String,
}

/// A project's full name path — `proj1 > subproj > subproj2` — walked up its `parent` links.
///
/// An id the listing doesn't hold falls back to the id itself, so a row never renders blank
/// while the projects list is still loading. The walk is bounded by the number of projects, so a
/// `parent` cycle (a hand-edited manifest) can't hang the render.
pub(crate) fn project_path(projects: &[Project], id: &str) -> String {
    let mut steps: Vec<String> = Vec::new();
    let mut cursor = Some(id.to_string());
    while let Some(current) = cursor {
        let Some(project) = projects.iter().find(|p| p.id == current) else {
            steps.push(current);
            break;
        };
        steps.push(project.name.clone());
        cursor = project.parent.clone();
        if steps.len() > projects.len() {
            break;
        }
    }
    steps.reverse();
    steps.join(PATH_SEP)
}

/// Resolve a service's Source cell: a project's name path, a dashboard's name (itself prefixed
/// by the path of the project it's filed under, so every row locates itself the same way), or
/// the front door.
fn source_of(s: &HiveService, projects: &[Project], dashboards: &[Dashboard]) -> Source {
    match (&s.project, &s.dashboard) {
        (Some(id), _) => Source {
            group: 2,
            label: project_path(projects, id),
        },
        (None, Some(id)) => Source {
            group: 1,
            label: dashboards
                .iter()
                .find(|d| &d.id == id)
                .map_or_else(|| id.clone(), |d| dashboard_path(d, projects)),
        },
        (None, None) => Source {
            group: 0,
            label: "front-door".to_string(),
        },
    }
}

/// A dashboard's name, prefixed by the path of the project it is filed under (if any).
fn dashboard_path(d: &Dashboard, projects: &[Project]) -> String {
    let Some(id) = &d.project else {
        return d.name.clone();
    };
    let path = project_path(projects, id);
    // A dashboard named after the project it sits in would read `Bugbounty > Bugbounty`; the
    // repeat says nothing, so the path already is the label.
    if path.rsplit(PATH_SEP).next() == Some(d.name.as_str()) {
        return path;
    }
    format!("{path}{PATH_SEP}{}", d.name)
}

/// Order the rows by the clicked column. Absent values sort as empty/zero, which puts a stopped
/// service's blank usage at the bottom of a descending CPU or Memory sort — where "what is
/// costing me the most?" wants it.
///
/// Written out rather than handed to [`ui::sort_rows`](crate::ui::sort_rows) like every other
/// table's: this one tiebreaks twice, on the source grouping and then the name, and a
/// [`Key`](crate::ui::Key) describes a single value.
fn sort_rows(rows: &mut [(HiveService, Source)], sort: Sort) {
    /// An optional text cell as a sort key.
    fn text(value: Option<&String>) -> &str {
        value.map_or("", String::as_str)
    }
    rows.sort_by(|(a, a_src), (b, b_src)| {
        let ord = match sort.col {
            "Service" => a.name.cmp(&b.name),
            "Host" => text(a.host.as_ref()).cmp(text(b.host.as_ref())),
            // By the port itself, not its `key:port` rendering — `http:9` belongs before `http:80`.
            "Ports" => a
                .primary_port
                .unwrap_or(0)
                .cmp(&b.primary_port.unwrap_or(0)),
            "Command" => text(a.run.as_ref()).cmp(text(b.run.as_ref())),
            "Restart" => text(a.restart.as_ref()).cmp(text(b.restart.as_ref())),
            "Start" => text(a.start.as_ref()).cmp(text(b.start.as_ref())),
            "CPU" => cpu(a).total_cmp(&cpu(b)),
            "Memory" => mem(a).cmp(&mem(b)),
            // By how *up* the service is, not by the enum's declaration order: ascending puts the
            // stopped ones first, so one click gathers whatever is not running.
            "Status" => liveness(a).cmp(&liveness(b)),
            // "Source", and any header without a key of its own. Sorted by the displayed name
            // path, so the column orders the way it reads.
            _ => a_src.cmp(b_src),
        };
        // Only the key flips with the direction: the tiebreaks stay ascending, so a descending
        // sort is the exact mirror of its ascending self.
        sort.dir(ord)
            .then_with(|| a_src.cmp(b_src))
            .then_with(|| a.name.cmp(&b.name))
    });
}

/// How far up a service is, as the Status column orders it: stopped, then waiting to be visited,
/// then coming up, then serving.
fn liveness(s: &HiveService) -> u8 {
    match s.state {
        ServiceState::Stopped => 0,
        ServiceState::IdleStopped => 1,
        ServiceState::Starting => 2,
        ServiceState::Running => 3,
    }
}

/// A service's sampled CPU share, or zero when it isn't running.
fn cpu(s: &HiveService) -> f32 {
    s.usage.as_ref().map_or(0.0, |u| u.cpu_percent)
}

/// A service's sampled resident memory, or zero when it isn't running.
fn mem(s: &HiveService) -> u64 {
    s.usage.as_ref().map_or(0, |u| u.memory_bytes)
}

/// Rows for the aggregated hive table, in the order and arrangement the header controls select.
fn hive_rows(state: State, route: RwSignal<Route>) -> AnyView {
    let table = state.tables.hive;
    let Some(h) = state.hive.get() else {
        return view! { <EmptyRow state=table>"Loading…"</EmptyRow> }.into_any();
    };
    if h.services.is_empty() {
        // Should only be reached before this machine's first `adi-mono up` — after that the front
        // door alone always declares its own routes (see the hint below the table). Say what the
        // page is for rather than leave a table with nothing in it and no explanation.
        return view! {
            <EmptyRow state=table>
                "No hive services declared yet \u{2014} they will appear here once a project, a \
                 dashboard, or this machine's front door declares one. See below."
            </EmptyRow>
        }
        .into_any();
    }
    // A service names its origin by id; the Source cell shows the name path instead, resolved
    // against the projects list (shell data, loaded on every route) and the dashboards listing
    // (fetched alongside the hive on this route).
    let projects = state.projects.get().map(|p| p.projects).unwrap_or_default();
    let dashboards = state
        .dashboards
        .get()
        .map(|d| d.dashboards)
        .unwrap_or_default();
    let mut rows: Vec<(HiveService, Source)> = h
        .services
        .into_iter()
        .map(|s| {
            let source = source_of(&s, &projects, &dashboards);
            (s, source)
        })
        .collect();
    sort_rows(&mut rows, state.tables.hive.sort.get());
    rows.into_iter()
        .map(|(s, src)| {
            let action = row_action(&s, state);
            view! {
                <TableRow state=table cell=move |col| cell(col, &s, &src, state, route)
                    actions=action/>
            }
        })
        .collect::<Vec<_>>()
        .into_any()
}

/// The one control a row gets: Start or Stop, for a service this panel can actually act on.
///
/// A service with no runner has nothing to start, a **dashboard's** service is supervised by its
/// own per-user hive — `/api/hive/start` reads a project's hive.yaml or the front door's, so it
/// would go looking for a service that is not in either — and the **front door** group (no
/// project, no dashboard) is read-only (see [`FRONT_DOOR_READ_ONLY_REASON`]): the API refuses a
/// start/stop aimed at it, so offering the button here would just be one more way to hit that
/// refusal. All three get nothing rather than a button that fails.
///
/// Starting an on-demand service by hand is deliberately allowed, and is not a special case: it
/// starts the same process a visit would, and its idle window then runs exactly as it would have.
fn row_action(s: &HiveService, state: State) -> AnyView {
    if s.run.is_none() || s.dashboard.is_some() || s.project.is_none() {
        return ().into_any();
    }
    let (project, service) = (s.project.clone(), s.name.clone());
    if s.running {
        let (p, n) = (project, service);
        return view! {
            <button class="adi-btn adi-btn--sm" type="button" title="Stop this service"
                on:click=move |_| act(state, p.clone(), n.clone(), false)>"Stop"</button>
        }
        .into_any();
    }
    let title = if s.state == ServiceState::IdleStopped {
        "Start it now rather than waiting for a visit to its host"
    } else {
        "Run this service's command with its ports-manager port"
    };
    view! {
        <button class="adi-btn adi-btn--sm" type="button" title=title
            on:click=move |_| act(state, project.clone(), service.clone(), true)>"Start"</button>
    }
    .into_any()
}

/// Start or stop one service on the backend, then re-read the hive so the row's state catches up.
fn act(state: State, project: Option<String>, service: String, start: bool) {
    spawn_local(async move {
        let done = if start {
            fetch::start_service(project, service.clone())
                .await
                .map(|_| ())
        } else {
            fetch::stop_service(project, service.clone())
                .await
                .map(|_| ())
        };
        match done {
            Ok(()) => {
                state.flash.set(None);
                // The port takes a moment to answer, so this read may still show the old state; the
                // Reload button and the next visit to the page both settle it.
                reload_hive_quietly(state);
            }
            Err(e) => {
                let verb = if start { "start" } else { "stop" };
                state
                    .flash
                    .set(Some(Flash::err(format!("Couldn't {verb} {service}: {e}"))));
            }
        }
    });
}

/// Re-read `/api/hive` without a flash of its own — the action that asked for it has already said
/// what happened, and two notices for one click is one too many.
fn reload_hive_quietly(state: State) {
    spawn_local(async move {
        if let Ok(h) = fetch::hive().await {
            state.hive.set(Some(h));
        }
    });
}

/// One service's cell under `col`. Matching the header text — the same key the sort uses — is
/// what lets the user hide and reorder columns without the row builder knowing about it.
fn cell(col: &str, s: &HiveService, src: &Source, state: State, route: RwSignal<Route>) -> AnyView {
    match col {
        "Service" => view! { <span class="adi-hive-name">{s.name.clone()}</span> }.into_any(),
        "Host" => host_cell(s.host.as_deref()),
        "Ports" => {
            view! { <span class="adi-mono adi-muted">{fmt_ports(&s.ports)}</span> }.into_any()
        }
        "Command" => {
            view! { <span class="adi-mono adi-muted">{dash(s.run.clone())}</span> }.into_any()
        }
        "Restart" => {
            view! { <span class="adi-mono adi-muted">{dash(s.restart.clone())}</span> }.into_any()
        }
        "Start" => start_cell(s),
        "CPU" => cpu_cell(s.usage.as_ref()),
        "Memory" => memory_cell(s.usage.as_ref()),
        "Status" => status_cell(s),
        // "Source", and anything the layout offers that this match doesn't name.
        _ => view! { <span>{source_cell(s, src, state, route)}</span> }.into_any(),
    }
}

/// The Start cell: which policy the service is under, and — for an on-demand one — how long it may
/// go unvisited, which is the number somebody reading this column actually wants.
fn start_cell(s: &HiveService) -> AnyView {
    let on_demand = s.start.as_deref() == Some("on-demand");
    if !on_demand {
        return view! {
            <span class="adi-mono adi-muted"
                title="started with the hive and kept alive, whether or not anybody is looking at it">
                "always"
            </span>
        }
        .into_any();
    }
    let title = s.idle_stop.as_ref().map_or_else(
        || "started by a visit; stopped after an hour with no request".to_string(),
        |idle| format!("started by a visit; stopped after {idle} with no request"),
    );
    view! { <span class="adi-mono" title=title>"on-demand"</span> }.into_any()
}

/// The Status cell. Four states rather than a light: an on-demand service that is stopped because
/// nobody has asked for it is doing exactly what it was told to, and the red dot a down service
/// gets would say the opposite.
fn status_cell(s: &HiveService) -> AnyView {
    let (attr, title) = match s.state {
        ServiceState::Running => ("online", "its port is answering"),
        ServiceState::Starting => ("", "a visit started it; it has not answered yet"),
        ServiceState::IdleStopped => (
            "",
            "an on-demand service, stopped because nobody has asked for it — a visit starts it",
        ),
        ServiceState::Stopped => ("down", "not running"),
    };
    let label = s.state.label();
    view! {
        <span>
            <span class="adi-status" data-state=attr title=title>
                <span class="adi-status__led"></span><span>{label}</span>
            </span>
        </span>
    }
    .into_any()
}

/// The Host cell: the front door serves every declared host over plain HTTP, so the name doubles
/// as the way in. A new tab, since leaving the panel to visit a service is rarely what was meant.
///
/// The name shown is the one this machine's front door routes; the link is that name *from where
/// the page is being read* (see [`origin::service_url`](crate::origin::service_url)), which is a
/// different address when the panel is being read over the mesh. When there is no such address the
/// name stays, unlinked — the row is still telling the truth about the service.
fn host_cell(host: Option<&str>) -> AnyView {
    let Some(host) = host else {
        return view! { <span class="adi-muted">{dash(None)}</span> }.into_any();
    };
    let Some(href) = crate::origin::service_url(host) else {
        return view! { <span class="adi-mono">{host.to_string()}</span> }.into_any();
    };
    view! {
        <span class="adi-mono">
            <a href=href.clone() target="_blank" rel="noreferrer" title=href>{host.to_string()}</a>
        </span>
    }
    .into_any()
}

/// The Source cell's contents: the resolved name path, linking into the project detail page or
/// the dashboards listing. The id stays in the `title`, since it is what the YAML and the store
/// paths use.
fn source_cell(s: &HiveService, src: &Source, state: State, route: RwSignal<Route>) -> AnyView {
    let label = src.label.clone();
    match (&s.project, &s.dashboard) {
        // Supervised by the per-user dashboards hive, not the front door.
        (_, Some(id)) => {
            let title = format!("dashboard {id}");
            view! {
                <a href=Route::Dashboards.path() title=title
                    on:click=move |ev: web_sys::MouseEvent| {
                        if ev.meta_key() || ev.ctrl_key() || ev.shift_key() || ev.button() != 0 { return; }
                        ev.prevent_default();
                        push_state(Route::Dashboards.path());
                        route.set(Route::Dashboards);
                    }>{label}</a>
            }
            .into_any()
        }
        (None, None) => {
            let title = format!("read-only \u{2014} {FRONT_DOOR_READ_ONLY_REASON}");
            view! { <span class="adi-chip" title=title>"front-door"</span> }.into_any()
        }
        (Some(id), None) => {
            let open_id = id.clone();
            let href = project_href(id);
            let title = format!("project {id}");
            view! {
                <a href=href title=title
                    on:click=move |ev: web_sys::MouseEvent| {
                        if ev.meta_key() || ev.ctrl_key() || ev.shift_key() || ev.button() != 0 { return; }
                        ev.prevent_default();
                        open_project(state, route, open_id.clone());
                    }>{label}</a>
            }
            .into_any()
        }
    }
}

#[cfg(test)]
mod tests {
    use adi_webapp_api::types::ProcessUsage;

    use super::*;

    /// Ascending by `header`, asserting the table actually declares it — so a renamed column
    /// breaks its tests instead of silently falling through the comparator's catch-all.
    fn asc(header: &'static str) -> Sort {
        Sort::new(known(header))
    }

    /// The sort a second click on `header` produces: that column, descending.
    fn desc(header: &'static str) -> Sort {
        Sort {
            col: known(header),
            desc: true,
        }
    }

    fn known(header: &'static str) -> &'static str {
        assert!(COLS.contains(&header), "{header} is not a column");
        header
    }

    /// A service with just the fields the sorts read; `cpu`/`mem` of `None` means "not running",
    /// which is what a stopped service carries.
    fn svc(name: &str, project: Option<&str>, usage: Option<(f32, u64)>) -> HiveService {
        HiveService {
            project: project.map(str::to_string),
            dashboard: None,
            name: name.to_string(),
            host: None,
            ports: Vec::new(),
            run: None,
            restart: None,
            start: None,
            idle_stop: None,
            primary_port: None,
            running: usage.is_some(),
            state: if usage.is_some() {
                ServiceState::Running
            } else {
                ServiceState::Stopped
            },
            usage: usage.map(|(cpu, memory_bytes)| ProcessUsage {
                pid: 1,
                cpu_percent: cpu,
                memory_bytes,
                processes: 1,
                uptime_secs: 0,
            }),
        }
    }

    /// A project in the listing the paths are resolved against.
    fn proj(id: &str, name: &str, parent: Option<&str>) -> Project {
        Project {
            id: id.to_string(),
            name: name.to_string(),
            description: None,
            parent: parent.map(str::to_string),
            created_at: 0,
            archived_at: None,
        }
    }

    /// Pair each service with its resolved source, the way a render does, so the tests order
    /// exactly what the table orders.
    fn rows(services: Vec<HiveService>, projects: &[Project]) -> Vec<(HiveService, Source)> {
        services
            .into_iter()
            .map(|s| {
                let source = source_of(&s, projects, &[]);
                (s, source)
            })
            .collect()
    }

    fn names(rows: &[(HiveService, Source)]) -> Vec<&str> {
        rows.iter().map(|(s, _)| s.name.as_str()).collect()
    }

    /// The Source cell reads as a path of names, not the opaque ids the service carries.
    #[test]
    fn a_nested_project_resolves_to_its_full_name_path() {
        let projects = [
            proj("p1", "proj1", None),
            proj("p2", "subproj", Some("p1")),
            proj("p3", "subproj2", Some("p2")),
        ];
        assert_eq!(
            project_path(&projects, "p3"),
            "proj1 > subproj > subproj2",
            "every ancestor, root first"
        );
        assert_eq!(project_path(&projects, "p1"), "proj1", "a root is one step");
    }

    /// The listing arrives asynchronously and manifests are hand-editable, so neither an
    /// unknown id nor a `parent` cycle may blank the cell or hang the render.
    #[test]
    fn an_unresolvable_path_degrades_to_the_id() {
        assert_eq!(
            project_path(&[], "3156da92"),
            "3156da92",
            "before the projects list loads, the id still identifies the row"
        );
        // A parent chain that points back into itself.
        let looped = [proj("a", "A", Some("b")), proj("b", "B", Some("a"))];
        assert!(
            !project_path(&looped, "a").is_empty(),
            "a cycle terminates with something to show"
        );
    }

    /// A dashboard names itself the same way, under the project it is filed beneath.
    #[test]
    fn a_dashboard_reads_as_its_project_path_plus_its_own_name() {
        let projects = [proj("p1", "proj1", None)];
        let board = Dashboard {
            id: "84ddcba0".to_string(),
            dir: String::new(),
            name: "Metrics".to_string(),
            description: None,
            project: Some("p1".to_string()),
            host: None,
            frontend_port: None,
            backend_port: None,
            frontend_running: false,
            backend_running: false,
            modules: Vec::new(),
            routes: Vec::new(),
            archived_at: None,
            moved_to: None,
            never_started: false,
            icon: None,
            icon_url: None,
            created_from: None,
        };
        let mut svc = svc("frontend", None, None);
        svc.dashboard = Some(board.id.clone());

        let source = source_of(&svc, &projects, std::slice::from_ref(&board));
        assert_eq!(source.label, "proj1 > Metrics");

        // Unfiled, it is just its own name.
        let unfiled = Dashboard {
            project: None,
            ..board.clone()
        };
        assert_eq!(
            source_of(&svc, &projects, &[unfiled]).label,
            "Metrics",
            "no project to prefix"
        );

        // Named after its own project, the prefix would only repeat itself.
        let eponymous = Dashboard {
            name: "proj1".to_string(),
            ..board
        };
        assert_eq!(
            source_of(&svc, &projects, &[eponymous]).label,
            "proj1",
            "no `proj1 > proj1`"
        );
    }

    /// The default: the source grouping the page has always shown — front-door, then dashboards,
    /// then projects — with each group's services by name.
    #[test]
    fn the_default_sort_preserves_the_source_grouping() {
        // A dashboard service carries no project id — only a dashboard one.
        let mut board = svc("frontend", None, None);
        board.dashboard = Some("board".to_string());
        let mut services = rows(
            vec![
                svc("web", Some("proj"), None),
                svc("app", None, None),
                board,
                svc("api", None, None),
            ],
            &[proj("proj", "Web Project", None)],
        );

        sort_rows(&mut services, asc("Source"));
        assert_eq!(names(&services), ["api", "app", "frontend", "web"]);
    }

    /// The point of the feature: "what is costing me the most?" is one click on Memory.
    #[test]
    fn memory_sorts_by_the_sampled_bytes_not_the_formatted_cell() {
        let mut services = rows(
            vec![
                svc("small", Some("a"), Some((0.0, 900_000))),
                svc("huge", Some("b"), Some((0.0, 4_000_000_000))),
                svc("mid", Some("c"), Some((0.0, 30_000_000))),
            ],
            &[],
        );
        sort_rows(&mut services, asc("Memory"));
        assert_eq!(names(&services), ["small", "mid", "huge"]);

        sort_rows(&mut services, desc("Memory"));
        assert_eq!(
            names(&services),
            ["huge", "mid", "small"],
            "descending is the exact mirror"
        );
    }

    /// A stopped service has no sample at all; it must sort as zero rather than vanish or float
    /// to the top of a "biggest first" view.
    #[test]
    fn stopped_services_sort_as_zero_usage() {
        let mut services = rows(
            vec![
                svc("stopped", Some("a"), None),
                svc("busy", Some("b"), Some((45.0, 1_000))),
                svc("idle", Some("c"), Some((0.5, 1_000))),
            ],
            &[],
        );
        sort_rows(&mut services, asc("CPU"));
        assert_eq!(names(&services), ["stopped", "idle", "busy"]);

        sort_rows(&mut services, desc("CPU"));
        assert_eq!(names(&services), ["busy", "idle", "stopped"]);
    }

    /// Status sorts by how far up a service is, and an idle-stopped one sits above a stopped one:
    /// the question the column answers is "what is not running?", and "waiting to be visited" is a
    /// different answer from "down".
    #[test]
    fn status_sorts_by_how_far_up_a_service_is() {
        let state = |name: &str, state: ServiceState| HiveService {
            state,
            running: state == ServiceState::Running,
            ..svc(name, Some("p"), None)
        };
        let mut services = rows(
            vec![
                state("up", ServiceState::Running),
                state("down", ServiceState::Stopped),
                state("waiting", ServiceState::IdleStopped),
                state("coming", ServiceState::Starting),
            ],
            &[],
        );
        sort_rows(&mut services, asc("Status"));
        assert_eq!(names(&services), ["down", "waiting", "coming", "up"]);

        sort_rows(&mut services, desc("Status"));
        assert_eq!(names(&services), ["up", "coming", "waiting", "down"]);
    }

    /// The Start column sorts by the policy the server settled. A row with none at all — an older
    /// server that predates the field — sorts as empty rather than being guessed at.
    #[test]
    fn the_start_column_sorts_by_the_policy() {
        let with = |name: &str, start: Option<&str>| HiveService {
            start: start.map(str::to_string),
            ..svc(name, Some("p"), None)
        };
        let mut services = rows(
            vec![
                with("watch", Some("on-demand")),
                with("api", Some("always")),
                with("legacy", None),
            ],
            &[],
        );
        sort_rows(&mut services, asc("Start"));
        assert_eq!(
            names(&services),
            ["legacy", "api", "watch"],
            "unset sorts as empty, then always, then on-demand"
        );
    }

    /// Rows that tie on the sort key keep the source grouping — in both directions, since only
    /// the key flips. Without that, every redraw of a mostly-idle hive would reshuffle.
    #[test]
    fn ties_keep_a_stable_order_in_both_directions() {
        let tied = || {
            rows(
                vec![
                    svc("web", Some("bbb"), None),
                    svc("api", Some("aaa"), None),
                    svc("app", None, None),
                ],
                &[],
            )
        };
        // Every row's Restart is None, so all three tie on the key.
        let mut ascending = tied();
        sort_rows(&mut ascending, asc("Restart"));
        let mut descending = tied();
        sort_rows(&mut descending, desc("Restart"));

        assert_eq!(names(&ascending), ["app", "api", "web"]);
        assert_eq!(
            names(&descending),
            names(&ascending),
            "a tie is direction-independent"
        );
    }

    /// A stock, never-configured Linux box: nothing is granted yet — the normal state per
    /// ADI-MONO-59, not a fault — and the hint must say so and name the one command that changes
    /// it, rather than read like an error.
    #[test]
    fn an_ungranted_front_door_reads_as_the_normal_state_not_a_fault() {
        let hint = front_door_hint(FrontDoorStatus {
            routed: false,
            answering: false,
        });
        assert!(hint.contains("normal state"), "{hint}");
        assert!(hint.contains("adi-mono dns install-route"), "{hint}");
    }

    /// The fully-on state names the address that now works, matching what `adi-mono status` and
    /// the installers already say instead of a fourth phrasing of the same fact.
    #[test]
    fn a_running_and_routed_front_door_says_the_adi_address_works() {
        let hint = front_door_hint(FrontDoorStatus {
            routed: true,
            answering: true,
        });
        assert!(hint.contains("app.adi"), "{hint}");
        assert!(!hint.contains("install-route"), "{hint}");
    }

    /// The two half-states each point at the one command that finishes the job, so a person acting
    /// on the hint never has to guess which command applies.
    #[test]
    fn a_half_granted_front_door_names_the_one_command_that_finishes_it() {
        let installed_not_routed = front_door_hint(FrontDoorStatus {
            routed: false,
            answering: true,
        });
        assert!(
            installed_not_routed.contains("install-route"),
            "{installed_not_routed}"
        );

        let routed_not_answering = front_door_hint(FrontDoorStatus {
            routed: true,
            answering: false,
        });
        assert!(
            routed_not_answering.contains("grant-network"),
            "{routed_not_answering}"
        );
    }
}
