//! Shared application state: the signal bundles a data refresh writes to, the per-page form
//! structs, the backend-liveness/flash enums, and the `load` routine that fans a fetch into the
//! signals. Every page module reads from [`State`]; the router and view helpers thread it around.

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};

use adi_ui::{Block, Flag, ToolDecl};
use adi_webapp_api::types::{
    AgentBackendRowDto, AgentGoal, AgentPeek, AgentRef, AgentRunInfo, AgentRuns, AgentSimState,
    AgentStep, AgentTokens, AgentsState, AllAgentRuns, ChannelAllowlistDto, ChannelConnected,
    ChannelConnectionDto, ChannelTargetDto, ChannelsState, DashboardTemplatesState,
    DashboardsState, DbExecResult, DbQueryResult, DbState, DbTablesState, DirListing,
    EmbeddingBackendDto, EmbeddingBackendsDto, FileEntry, FleetDashboards, FleetNodes, FleetState,
    Health, HiveState, KnowledgeBaseDto, KnowledgeNoteDto, KnowledgeNotes, KnowledgeResults,
    KnowledgeState, LimitRuleDto, LlmBackendDto, LlmBackendsDto, MarketplaceState, MeshState,
    MetaState, PortsState, ProjectDetail, ProjectHookLog, ProjectHookRef, ProjectsState,
    RunDetailDto, RunRef, RunsState, SecretsState, SharedAssetsState, TasksState, TestResultDto,
    ToolsState, TranscriptView, TriggerLog, TriggerRef, TriggersState, UsageEventsState, UsedPorts,
    WorkflowsState, WorkspaceTerm, WorkspaceTermRef, WorkspacesRef, WorkspacesState,
};
use leptos::prelude::*;

use crate::fetch;
use crate::live::Sub;
use crate::routing::{ProjectSection, Route, WorkflowTab, current_path, project_id_from_path};
use crate::ui::TableState;

/// The well-known root agent: the one onboarding sets up, the one the chat home opens on, and the
/// one a dashboard's "edit with adi-agent" launcher talks to. Every other agent is reached from the
/// chat home's agent picker.
pub(crate) const ROOT_AGENT: &str = "adi-agent";

/// How many sessions one source's page starts at — and what pressing that source's own **Load
/// more** adds each press.
///
/// A hundred, because it is more than anyone scrolls and far less than a fleet accumulates: the
/// index reached four hundred sessions on this machine alone, and each selected source is watched
/// over the live channel, so its whole page is re-sent to every open panel each time anything on
/// it moves.
///
/// **Each source pages itself now**, not a shared rail-wide budget divided between them: the rail
/// draws one block per source (`SessionGroup::Machine`, two or more selected) and each block
/// carries its own Load more, so there is no longer one number to split. See [`source_limit`].
pub(crate) const SESSION_PAGE: usize = 100;

/// How many sessions each project's section of a project-grouped rail opens on
/// ([`SessionGroup::Project`]) — enough to see what a project is doing without one busy project
/// pushing every other heading below the fold. The server cuts each project to this
/// (`?group_limit=`), so a project whose sessions are all old still shows its newest few.
pub(crate) const PROJECT_PAGE: usize = 3;

/// How many more one project's own Load more brings.
pub(crate) const PROJECT_STEP: usize = 10;

/// Everything about the rail's grouping that goes into its request path: the grouping, and — for
/// [`SessionGroup::Project`] — how far past [`PROJECT_PAGE`] each project has been widened, keyed
/// as the server keys it (`RunGroup::project`, or `~` for no project).
#[derive(Clone, PartialEq, Eq, Debug, Default)]
pub(crate) struct RailGrouping {
    pub(crate) group: SessionGroup,
    pub(crate) more: BTreeMap<String, usize>,
}

/// The rail's current [`RailGrouping`]. `tracked` for the effect that subscribes with it, so a
/// regrouping or a project's Load more re-subscribes; untracked for one-off fetches.
pub(crate) fn rail_grouping(s: State, tracked: bool) -> RailGrouping {
    if tracked {
        RailGrouping {
            group: s.session_group.get(),
            more: s.rail_project_more.get(),
        }
    } else {
        RailGrouping {
            group: s.session_group.get_untracked(),
            more: s.rail_project_more.get_untracked(),
        }
    }
}

/// What one source is currently asked for: this machine's own [`State::rail_limit`] for `None`, or
/// one ticked node's own entry in [`State::rail_node_limits`] — [`SESSION_PAGE`] before that
/// source's own Load more has ever been pressed, since a source with no entry yet has asked for
/// exactly one page.
pub(crate) fn source_limit(s: State, node: Option<&str>) -> usize {
    match node {
        None => s.rail_limit.get(),
        Some(n) => s
            .rail_node_limits
            .get()
            .get(n)
            .copied()
            .unwrap_or(SESSION_PAGE),
    }
}

/// [`source_limit`], read untracked — for the fetches that run inside a task rather than an effect
/// ([`refresh_rail_node`], the fallback poll, a row mutation settling).
pub(crate) fn source_limit_untracked(s: State, node: Option<&str>) -> usize {
    match node {
        None => s.rail_limit.get_untracked(),
        Some(n) => s
            .rail_node_limits
            .get_untracked()
            .get(n)
            .copied()
            .unwrap_or(SESSION_PAGE),
    }
}

/// Signals a data refresh writes to; `Copy` (each field is an arena handle) so it threads
/// cheaply through async tasks and event handlers.
#[derive(Clone, Copy)]
pub(crate) struct State {
    pub(crate) status: RwSignal<Status>,
    pub(crate) ports: RwSignal<Option<PortsState>>,
    pub(crate) health: RwSignal<Option<Health>>,
    pub(crate) flash: RwSignal<Option<Flash>>,
    /// Why a read a page needs last failed, by the endpoint it names (`/api/llm/backends`).
    ///
    /// Every data signal above is an `Option`, and every table renders `None` as "Loading…". That
    /// makes "not asked yet" and "asked, and it failed" the same picture — so a page whose
    /// endpoint 404s, 500s or is refused by the live channel used to sit on its loading row for
    /// the life of the tab. Both paths that can fail write here: [`load`]'s one-shot fetch and the
    /// live channel's answer (`crate::live::on_read_result`). A read that succeeds clears its own
    /// entry, so a page recovers on its own the moment the backend does.
    ///
    /// Keyed by endpoint rather than by page because one read feeds several tables and one page
    /// makes several reads; the table that wanted it is the right place to say so.
    pub(crate) read_errors: RwSignal<BTreeMap<String, String>>,
    pub(crate) secs_since: RwSignal<u32>,
    pub(crate) used: RwSignal<Option<UsedPorts>>,
    pub(crate) mesh: RwSignal<Option<MeshState>>,
    /// The paired remote nodes (`/api/fleet`), shown on the Fleet page and, in its presence half
    /// alone, as the chat home's presence strip (`active`/`last_seen`, ADI-MONO-11).
    pub(crate) fleet: RwSignal<Option<FleetState>>,
    /// The panel-wide source picker: a paired node's petname, or `None` for
    /// this machine. One pointer for the *whole* workbench — where an ordinary bare read or write
    /// lands when it names no source of its own — which is a different question from the chat
    /// rail's own multi-select ([`Self::session_local`]/[`Self::session_nodes`]) and never touches
    /// it: the rail merges several sources' *sessions* into one list; this points everything else
    /// at exactly one machine.
    ///
    /// **Read back only by [`crate::App`]**, which is the one shell this exists on (the chat shell
    /// has no picker and never sets or reads it). Its own effect mirrors this into
    /// `fetch::set_panel_source` — what every bare read and write actually follows — and passes it
    /// into `subscriptions`'s forwarded watches; no page reads this signal to decide where to send
    /// a request of its own, which is what keeps "where is the panel pointed" one fact instead of
    /// two that could disagree.
    ///
    /// **Persisted**, the way the rail's sources are ([`SESSION_SOURCES_KEY`]) — a pointer built on
    /// purpose (most often "drive that node from here for a while") is worth surviving a reload
    /// more than it is worth forcing a re-point on every visit. A stored node that has since been
    /// unpaired or locked is still shown — the picker lists it disabled with a way to unpick it,
    /// never silently falls back — so pointing at nothing reachable is a state on screen, not a
    /// surprise.
    pub(crate) panel_source: RwSignal<Option<String>>,
    /// Where the picker's dropdown is open, in viewport coordinates — `None` while it is closed.
    /// On [`State`] for the same reason [`Self::session_filter_menu`] is: the titlebar is not
    /// rebuilt on every poll, but the picker's own click handler is, and a signal made there would
    /// forget the open menu the next time around.
    pub(crate) panel_source_menu: RwSignal<Option<(i32, i32)>>,
    pub(crate) projects: RwSignal<Option<ProjectsState>>,
    pub(crate) project_detail: RwSignal<Option<ProjectDetail>>,
    pub(crate) current_project: RwSignal<String>,
    /// Which section of the open project is showing (`/projects/<id>/<section>`).
    pub(crate) current_section: RwSignal<ProjectSection>,
    /// The read-only task tree (`/api/tasks`), shown on the Tasks page.
    pub(crate) tasks: RwSignal<Option<TasksState>>,
    /// Agent definitions (`/api/agents`), shown on the Agents page.
    pub(crate) agents: RwSignal<Option<AgentsState>>,
    /// The agent whose editor is open (`/agents/<name>/edit`), the way `current_project` carries
    /// the open project. Empty both when no editor is open and on `/agents/new`, where the
    /// definition being written has no name until it is saved.
    pub(crate) current_agent: RwSignal<String>,
    /// Every agent's run history (`/api/agents/runs/all`) — the data behind the cross-agent
    /// "All chats" index shown above the Agents list and the single-agent live view, and (on the
    /// chat home) the sessions rail's own page, narrowed server-side to what the main list may
    /// draw (`?hidden=false`).
    pub(crate) all_chats: RwSignal<Option<AllAgentRuns>>,
    /// This machine's own `?hidden=true` answer — the rail's **Hidden** band. `None` until the
    /// band is opened: unlike [`Self::all_chats`] it is never on the ordinary poll, since a band
    /// nobody has opened has nothing worth spending a request on.
    pub(crate) hidden_chats: RwSignal<Option<AllAgentRuns>>,
    /// Tool definitions (`/api/tools`), shown on the Tools page and each project's Tools panel.
    pub(crate) tools: RwSignal<Option<ToolsState>>,
    /// Secret metadata across every scope (`/api/secrets`), shown on the Secrets page and each
    /// project's Secrets panel — never the values, which are fetched on demand by an explicit
    /// reveal.
    pub(crate) secrets: RwSignal<Option<SecretsState>>,
    /// Which databases exist in the shared SQLite store (`/api/db`), shown on the Database page.
    /// Only the listing lives here — a scope's tables and any query result are page-local, fetched
    /// on demand, because they're too big and too transient to belong to the polled shell state.
    pub(crate) db: RwSignal<Option<DbState>>,
    /// The Meta page's state (`/api/meta`): the well-known `adi-agent`, the default system prompt
    /// to seed a new one with, and the agent form schema.
    pub(crate) meta: RwSignal<Option<MetaState>>,
    /// The LLM backend registry (`/api/llm/backends`) — every way to answer a turn, plus the live
    /// holds and the two global switches, shown on the LLM backends page.
    pub(crate) llm_backends: RwSignal<Option<LlmBackendsDto>>,
    /// Trigger definitions (`/api/triggers`), shown on the Triggers page.
    pub(crate) triggers: RwSignal<Option<TriggersState>>,
    pub(crate) hive: RwSignal<Option<HiveState>>,
    /// The shared-assets CDN setting (`/api/settings/shared-assets`), shown on its own settings
    /// page: whether the webapp bundle is served from the CDN instead of this instance, and the
    /// base URL it would use.
    pub(crate) shared_assets: RwSignal<Option<SharedAssetsState>>,
    /// Usage events (ADI-MONO-157): the on/off switch and the install id (`/api/usage-events`).
    /// Read by its own settings page and by the onboarding welcome screen, which needs the
    /// install id for its "Getting started" link and must not show it while this is off.
    pub(crate) usage_events: RwSignal<Option<UsageEventsState>>,
    /// The dashboards listing (`/dashboards`).
    pub(crate) dashboards: RwSignal<Option<DashboardsState>>,
    /// Every dashboard template this machine has (`/api/dashboards/templates`), for the create
    /// form's picker — which greys out a template whose `requires` this machine does not meet.
    pub(crate) dashboard_templates: RwSignal<Option<DashboardTemplatesState>>,
    /// The apps marketplace (`/marketplace`): configured sources and the cached entries. Read
    /// from the store on the server, so it loads offline; the one call that leaves the machine
    /// is the page's Sync button, never this signal's refresh.
    pub(crate) marketplace: RwSignal<Option<MarketplaceState>>,
    /// What the *fleet* is running (`/api/fleet/dashboards`) — one entry per paired node, asked of
    /// that node's own control panel over the mesh. Not part of the poll: every read of it leaves
    /// the machine, so it is fetched on load and when [`fleet_dashboards_busy`] says the rail asked
    /// for it again.
    ///
    /// [`fleet_dashboards_busy`]: Self::fleet_dashboards_busy
    pub(crate) fleet_dashboards: RwSignal<Option<FleetDashboards>>,
    /// Whether a fleet listing is in flight, so the rail can say it is asking rather than sit
    /// looking finished for the second or two a mesh round trip takes.
    pub(crate) fleet_dashboards_busy: RwSignal<bool>,
    /// The rail's inline "give this machine the node's password" form. See [`FleetUnlock`].
    pub(crate) fleet_unlock: FleetUnlock,
    /// The open project's workspaces + hooks snapshot (`/api/projects/workspaces`), shown in
    /// the detail page's Workspaces panel. Refreshed by the 4s poll, so a `creating`
    /// workspace flips to `ready` on its own once the hook finishes.
    pub(crate) workspaces: RwSignal<Option<WorkspacesState>>,
    /// The project file browser/editor state (the Files panel on the detail page).
    pub(crate) files: FilesState,
    /// The store browser in the right rail — the whole `~/.adi/mono` tree, on every page.
    pub(crate) store: StoreBrowser,
    /// The open table-row kebab menu, shared by every page's action columns. See [`RowMenu`].
    pub(crate) row_menu: RwSignal<Option<RowMenu>>,
    /// The open right-click menu on a chat-home session row. See [`SessionMenu`].
    pub(crate) session_menu: RwSignal<Option<SessionMenu>>,
    /// Whether the chat rail's **Hidden** band is expanded. Collapsed by default — that band exists
    /// to get a session *back*, not to be read; it is page state rather than a stored preference, so
    /// a reload closes it again.
    pub(crate) show_hidden: RwSignal<bool>,
    /// Which of the rail's per-machine blocks have been collapsed to just their header row, by the
    /// label in it (`SessionGroup::Machine`, two or more sources selected — see
    /// `pages::agents::actions::chat_all_sessions`). Empty by default: every block starts expanded,
    /// and a block missing here is simply one nobody has collapsed.
    ///
    /// Page state, like the rest of the rail's narrowing signals: a reload comes back to every
    /// block open rather than to whatever was folded away looking for one chat.
    ///
    /// Keyed by label rather than by index because the blocks themselves come and go — one empties
    /// and is dropped, the grouping changes and they are relabelled wholesale — and an index would
    /// then hand one block's fold to whichever one landed in its slot. A label left behind by a
    /// block that no longer exists costs nothing.
    pub(crate) rail_collapsed_bands: RwSignal<BTreeSet<String>>,
    /// How many sessions past [`PROJECT_PAGE`] each project's own Load more has asked for, keyed as
    /// [`RailGrouping::more`] is. Page state like the folds above: a reload opens every project on
    /// its first few again.
    pub(crate) rail_project_more: RwSignal<BTreeMap<String, usize>>,
    /// How the chat rail is narrowed — see [`SessionFilter`]. [`SessionFilter::Mine`] by default:
    /// the rail opens on the conversations *you* started, because a working fleet starts most of
    /// its own work and the handful you had is otherwise buried under hundreds the machine (or a
    /// paired teammate's machine) spawned for itself. The funnel takes the accent while it is
    /// narrowed, and **All sessions** is one press away, so nothing is hidden without the head
    /// saying so.
    ///
    /// Page state rather than a stored preference, like the two signals around it — a reload comes
    /// back to your own sessions, not to the last narrowing.
    ///
    /// Whatever is on screen is exempt while a filter is on, the same escape hatch the agent
    /// picker gives itself: a filter must never hide what the centre pane is showing.
    pub(crate) session_filter: RwSignal<SessionFilter>,
    /// Where the rail's filter menu is open, in viewport coordinates (the left and top of the
    /// button it drops from) — `None` while it is closed.
    ///
    /// On [`State`] rather than in the view, for the reason [`Self::session_menu`] is: the chat
    /// home is re-rendered whenever `/api/meta` moves, and a signal created inside it would take
    /// the open menu with it twice a second.
    pub(crate) session_filter_menu: RwSignal<Option<(i32, i32)>>,
    /// How the rail's rows are **grouped** — see [`SessionGroup`]. [`SessionGroup::Machine`] by
    /// default, which on a machine with nothing paired draws exactly the flat list it always did.
    ///
    /// **Persisted**, unlike the narrowing above it, because it is a preference about the selection
    /// in [`Self::session_nodes`] — which is itself persisted. An operator who merged four machines
    /// and grouped the rail by them would otherwise rebuild half of that arrangement on every
    /// reload, with the half that survived making the half that didn't look broken.
    pub(crate) session_group: RwSignal<SessionGroup>,
    /// **Which sources** the rail is merging (multi-select): this machine, when
    /// true, plus every node named in [`Self::session_nodes`]. Together they replace the single
    /// "pointed node" of the first cut of this feature — a row's own actions now resolve their own
    /// source ([`AgentsWatch::node`], or the row's own tag in the rail), so nothing here has to be
    /// "the" address for a request the way the old single field was.
    ///
    /// **Persisted**, unlike that first cut, and deliberately so — see [`session_sources_key`] for
    /// the full reasoning. In short: the old rule ("a reload comes back to this machine") existed so
    /// a stale tab could never send a Stop to a machine the operator had forgotten they were
    /// pointed at. With multi-select every row carries its own source's name right where the Stop
    /// button is, so the fact that mattered — which machine *this* action reaches — is back on
    /// screen at the moment of the click rather than living only in a menu nobody is looking at. A
    /// selection an operator built on purpose (probably to keep watching a long-running remote job)
    /// is worth more, persisted, than the old single pick was — and the risk the old rule guarded
    /// against is smaller here, not larger, because acting blind is no longer possible.
    pub(crate) session_local: RwSignal<bool>,
    /// The paired nodes selected alongside (or instead of) this machine. See [`Self::session_local`].
    pub(crate) session_nodes: RwSignal<BTreeSet<String>>,
    /// Where the rail's node menu is open, in viewport coordinates — `None` while it is closed.
    /// On [`State`] for the same reason [`Self::session_filter_menu`] is.
    pub(crate) session_node_menu: RwSignal<Option<(i32, i32)>>,
    /// The paired nodes this machine holds a password for (`/api/fleet/nodes`) — what the node menu
    /// offers. Local and cheap, unlike [`Self::fleet_dashboards`] beside it, so it is watched with
    /// the rest of the chat page rather than fetched on a click.
    pub(crate) fleet_nodes: RwSignal<Option<FleetNodes>>,
    /// One selected node's own `/api/agents` — read for the rail's per-agent pty-liveness and its ★
    /// filter, the same way [`Self::agents`] already is for this machine. Keyed by petname; this
    /// machine is never a key here; it already keeps [`Self::agents`] fresh on the schedule every
    /// other page relies on; a second copy under a `None` key would be two clocks telling the same
    /// fact.
    pub(crate) rail_node_agents: RwSignal<BTreeMap<String, AgentsState>>,
    /// One selected node's own `/api/agents/runs/all?hidden=false` — the sessions rail's
    /// per-source merge. See [`Self::rail_node_agents`] for why this
    /// machine is never a key.
    pub(crate) rail_node_chats: RwSignal<BTreeMap<String, AllAgentRuns>>,
    /// One selected node's own `?hidden=true` answer — [`Self::hidden_chats`] for a paired node,
    /// present only for a node that is both selected and has had the Hidden band opened while it
    /// was.
    pub(crate) rail_node_hidden_chats: RwSignal<BTreeMap<String, AllAgentRuns>>,
    /// How many sessions **this machine's own** page has asked for — [`SESSION_PAGE`] to begin
    /// with, another page each time this source's own **Load more** is pressed. See
    /// [`source_limit`] and [`Self::rail_node_limits`] for a paired node's own count.
    ///
    /// The rail is the one place the whole index is expensive: it is watched over the live channel,
    /// so every agent's every session used to be re-sent to every open panel whenever any one of
    /// them moved. A page is what the rail reads anyway — nobody scrolls four hundred chats — and
    /// the pages that genuinely need all of it (Analytics, the Agents index) still ask without a
    /// limit.
    ///
    /// Page state rather than a stored preference, like the rail's other two: a reload comes back
    /// to the first page.
    pub(crate) rail_limit: RwSignal<usize>,
    /// One selected node's own page size — [`Self::rail_limit`] for a paired node. Absent for a
    /// source that has never pressed its own Load more, which [`source_limit`] reads as
    /// [`SESSION_PAGE`]; removed when the node is unticked, so re-selecting it starts at the first
    /// page again rather than resuming a stale wider one.
    pub(crate) rail_node_limits: RwSignal<BTreeMap<String, usize>>,
    /// Which side rail is open as a drawer, on a viewport too narrow to seat both beside the chat.
    /// `None` on a wide one, where the rails are always in the layout and this is never read.
    ///
    /// It lives here rather than in the view for the same reason [`Self::show_hidden`] does: the
    /// chat home is re-rendered whenever `/api/meta` moves, and a signal created inside it would
    /// take the open drawer with it every time a poll landed.
    pub(crate) chat_drawer: RwSignal<Option<ChatDrawer>>,
    /// How every table on the site is sorted and arranged. See [`Tables`].
    pub(crate) tables: Tables,
}

/// One [`TableState`] per table in the control panel: how each is sorted, which columns it shows,
/// and in what order.
///
/// These live on [`State`], beside [`State::row_menu`], rather than in the views: a page function
/// is re-run on every route render, so signals created inside it would reset the user's
/// arrangement on each redraw. Each field's storage key is what its layout persists under, so
/// renaming one forgets that table's saved arrangement — which is the right outcome when a table
/// changes enough to warrant a new name, and a bug otherwise.
///
/// A table shown in two places with different columns (the global Tools page and a project's
/// Tools panel, say) gets a state each: they are the same rows but not the same table, and one
/// arrangement can't describe both. Live and archived halves of a page are split for the same
/// reason, plus a practical one — sharing a state would open both settings menus at once.
///
/// `Copy` (every [`TableState`] is a bundle of arena handles), so it threads into views and
/// handlers as cheaply as the rest of [`State`].
#[derive(Clone, Copy)]
pub(crate) struct Tables {
    pub(crate) agents: TableState,
    /// The Global Analytics page's per-agent breakdown.
    pub(crate) analytics_agents: TableState,
    /// The cross-agent "All chats" index.
    pub(crate) chats: TableState,
    /// One agent's run history, for a backend whose runs read as a conversation…
    pub(crate) chat_runs: TableState,
    /// …and for a one-shot backend, where a run is a task.
    pub(crate) runs: TableState,
    pub(crate) dashboards: TableState,
    pub(crate) dashboards_archived: TableState,
    pub(crate) db_scopes: TableState,
    pub(crate) db_tables: TableState,
    pub(crate) hive: TableState,
    /// The port registry's active leases.
    pub(crate) leases: TableState,
    /// The scan of every listening port on the machine.
    pub(crate) used_ports: TableState,
    pub(crate) mesh_allow: TableState,
    pub(crate) mesh_peers: TableState,
    pub(crate) mesh_forwards: TableState,
    /// The paired remote nodes on the Fleet page.
    pub(crate) fleet: TableState,
    pub(crate) projects: TableState,
    pub(crate) projects_archived: TableState,
    pub(crate) secrets: TableState,
    /// The Knowledge page's base list …
    pub(crate) knowledge_bases: TableState,
    /// … and the notes of whichever base is open on it.
    pub(crate) knowledge_notes: TableState,
    /// The LLM traffic page's three rollups of the gateway journal …
    pub(crate) llm_models: TableState,
    pub(crate) llm_providers: TableState,
    pub(crate) llm_clients: TableState,
    /// … and the calls themselves.
    pub(crate) llm_calls: TableState,
    /// The LLM backends registry — the ways to answer a turn, not the traffic through them.
    pub(crate) llm_backends: TableState,
    /// The embedding backends registry — the ways `indexer`/`knowledge`/`facts` turn text into a
    /// vector.
    pub(crate) embedding_backends: TableState,
    pub(crate) tasks: TableState,
    pub(crate) tasks_done: TableState,
    pub(crate) tools: TableState,
    pub(crate) tools_archived: TableState,
    pub(crate) triggers: TableState,
    pub(crate) workspaces: TableState,
    pub(crate) hooks: TableState,
    // ---- a project detail page's panels ----
    pub(crate) project_agents: TableState,
    pub(crate) project_secrets: TableState,
    /// A project's Knowledge panel keeps its own layouts — its bases table drops the Level
    /// column the global one carries.
    pub(crate) project_knowledge_bases: TableState,
    pub(crate) project_knowledge_notes: TableState,
    pub(crate) project_tasks: TableState,
    pub(crate) project_tools: TableState,
    pub(crate) project_triggers: TableState,
    pub(crate) files: TableState,
    pub(crate) services: TableState,
    pub(crate) subprojects: TableState,
}

impl Tables {
    /// Restore every table from storage, each falling back to its page's declared columns.
    pub(crate) fn new() -> Self {
        use crate::pages::columns as c;

        Self {
            agents: TableState::new("agents", c::AGENT_COLS),
            analytics_agents: TableState::sorted(
                "analytics-agents",
                c::ANALYTICS_AGENT_COLS,
                c::BUSIEST_FIRST,
            ),
            chats: TableState::sorted("chats", c::CHAT_COLS, c::NEWEST_FIRST),
            chat_runs: TableState::sorted("chat-runs", c::CHAT_RUN_COLS, c::NEWEST_FIRST),
            runs: TableState::sorted("runs", c::RUN_COLS, c::NEWEST_FIRST),
            dashboards: TableState::new("dashboards", c::DASHBOARD_COLS),
            dashboards_archived: TableState::new("dashboards-archived", c::DASHBOARD_COLS),
            db_scopes: TableState::new("db-scopes", c::DB_SCOPE_COLS),
            db_tables: TableState::new("db-tables", c::DB_TABLE_COLS),
            hive: TableState::new("hive", c::HIVE_COLS),
            leases: TableState::new("leases", c::LEASE_COLS),
            used_ports: TableState::new("used-ports", c::USED_PORT_COLS),
            mesh_allow: TableState::new("mesh-allow", c::MESH_ALLOW_COLS),
            mesh_peers: TableState::new("mesh-peers", c::MESH_PEER_COLS),
            mesh_forwards: TableState::new("mesh-forwards", c::MESH_FORWARD_COLS),
            fleet: TableState::new("fleet", c::FLEET_COLS),
            projects: TableState::new("projects", c::PROJECT_COLS),
            projects_archived: TableState::new("projects-archived", c::PROJECT_ARCHIVED_COLS),
            secrets: TableState::new("secrets", c::SECRET_COLS),
            knowledge_bases: TableState::new("knowledge-bases", c::KNOWLEDGE_BASE_COLS),
            knowledge_notes: TableState::new("knowledge-notes", c::KNOWLEDGE_NOTE_COLS),
            llm_models: TableState::sorted("llm-models", c::LLM_MODEL_COLS, c::MOST_CALLS_FIRST),
            llm_providers: TableState::sorted(
                "llm-providers",
                c::LLM_PROVIDER_COLS,
                c::MOST_CALLS_FIRST,
            ),
            llm_clients: TableState::sorted("llm-clients", c::LLM_CLIENT_COLS, c::MOST_CALLS_FIRST),
            llm_calls: TableState::sorted("llm-calls", c::LLM_CALL_COLS, c::LATEST_FIRST),
            llm_backends: TableState::new("llm-backends", c::LLM_BACKEND_COLS),
            embedding_backends: TableState::new("embedding-backends", c::EMBEDDING_BACKEND_COLS),
            tasks: TableState::new("tasks", c::TASK_COLS),
            tasks_done: TableState::new("tasks-done", c::TASK_COLS),
            tools: TableState::new("tools", c::TOOL_COLS),
            tools_archived: TableState::new("tools-archived", c::TOOL_COLS),
            triggers: TableState::new("triggers", c::TRIGGER_COLS),
            workspaces: TableState::new("workspaces", c::WORKSPACE_COLS),
            hooks: TableState::new("hooks", c::HOOK_COLS),
            project_agents: TableState::new("project-agents", c::PROJECT_AGENT_COLS),
            project_secrets: TableState::new("project-secrets", c::PROJECT_SECRET_COLS),
            project_knowledge_bases: TableState::new(
                "project-knowledge-bases",
                c::PROJECT_KNOWLEDGE_BASE_COLS,
            ),
            project_knowledge_notes: TableState::new(
                "project-knowledge-notes",
                c::KNOWLEDGE_NOTE_COLS,
            ),
            project_tasks: TableState::new("project-tasks", c::PROJECT_TASK_COLS),
            project_tools: TableState::new("project-tools", c::PROJECT_TOOL_COLS),
            project_triggers: TableState::new("project-triggers", c::PROJECT_TRIGGER_COLS),
            files: TableState::new("files", c::FILE_COLS),
            services: TableState::new("services", c::SERVICE_COLS),
            subprojects: TableState::new("subprojects", c::SUBPROJECT_COLS),
        }
    }
}

impl State {
    /// A fresh state with every signal empty. Used by the standalone dashboard-agent embed page,
    /// which reuses the agent chat components but not the main App shell (which seeds its own
    /// project/section from the path).
    pub(crate) fn fresh() -> Self {
        let sources = load_session_sources();
        Self {
            status: RwSignal::new(Status::Connecting),
            ports: RwSignal::new(None),
            health: RwSignal::new(None),
            flash: RwSignal::new(None),
            read_errors: RwSignal::new(BTreeMap::new()),
            secs_since: RwSignal::new(0),
            used: RwSignal::new(None),
            mesh: RwSignal::new(None),
            fleet: RwSignal::new(None),
            // This shell (the chat home, the marketplace door, the dashboard embed) has no picker
            // and never reads either signal — always this machine, never opened. `fresh()` still
            // has to fill them, since `State` is one shape; `App`'s own literal construction is
            // what actually seeds `panel_source` from storage.
            panel_source: RwSignal::new(None),
            panel_source_menu: RwSignal::new(None),
            projects: RwSignal::new(None),
            project_detail: RwSignal::new(None),
            current_project: RwSignal::new(String::new()),
            current_section: RwSignal::new(ProjectSection::Overview),
            tasks: RwSignal::new(None),
            agents: RwSignal::new(None),
            current_agent: RwSignal::new(String::new()),
            all_chats: RwSignal::new(None),
            hidden_chats: RwSignal::new(None),
            tools: RwSignal::new(None),
            secrets: RwSignal::new(None),
            db: RwSignal::new(None),
            meta: RwSignal::new(None),
            llm_backends: RwSignal::new(None),
            triggers: RwSignal::new(None),
            hive: RwSignal::new(None),
            shared_assets: RwSignal::new(None),
            usage_events: RwSignal::new(None),
            dashboards: RwSignal::new(None),
            dashboard_templates: RwSignal::new(None),
            marketplace: RwSignal::new(None),
            fleet_dashboards: RwSignal::new(None),
            fleet_dashboards_busy: RwSignal::new(false),
            fleet_unlock: FleetUnlock::new(),
            workspaces: RwSignal::new(None),
            files: FilesState::new(),
            store: StoreBrowser::new(),
            row_menu: RwSignal::new(None),
            session_menu: RwSignal::new(None),
            show_hidden: RwSignal::new(false),
            rail_collapsed_bands: RwSignal::new(BTreeSet::new()),
            rail_project_more: RwSignal::new(BTreeMap::new()),
            session_filter: RwSignal::new(SessionFilter::default()),
            session_filter_menu: RwSignal::new(None),
            session_group: RwSignal::new(load_session_group()),
            session_local: RwSignal::new(sources.local),
            session_nodes: RwSignal::new(sources.nodes),
            session_node_menu: RwSignal::new(None),
            fleet_nodes: RwSignal::new(None),
            rail_node_agents: RwSignal::new(BTreeMap::new()),
            rail_node_chats: RwSignal::new(BTreeMap::new()),
            rail_node_hidden_chats: RwSignal::new(BTreeMap::new()),
            rail_limit: RwSignal::new(SESSION_PAGE),
            rail_node_limits: RwSignal::new(BTreeMap::new()),
            chat_drawer: RwSignal::new(None),
            tables: Tables::new(),
        }
    }
}

/// What the chat rail is narrowed to — the Sessions head's filter box.
///
/// A fleet grows a long tail of one-off and machine-made agents, and their conversations land in
/// the same flat list as the handful a person actually had. Three narrowings answer that, and they
/// are different questions: *which agents matter* (the shortlist starred on the Agents page, which
/// is also what the agent picker draws from), *which conversations are anybody's* (the ones a
/// person started, as against the ones agents spawned for themselves), and, of those, *which are
/// yours* — a question [`Self::AnyUser`] cannot answer once a fleet can put
/// somebody else's launches in the same merged rail, because every human launch used to read the
/// same regardless of whose credential made it.
#[derive(Clone, Copy, PartialEq, Eq, Debug, Default)]
pub(crate) enum SessionFilter {
    /// Every conversation, whoever it belongs to and whoever started it.
    All,
    /// Only sessions of agents starred on the Agents page.
    Starred,
    /// Only sessions a person started, named or not — `launched_by: "human"` or `"human:<user>"`
    /// on the run. A session opened before the store recorded who started it is *not* one of
    /// these: nobody wrote it down, and a filter that assumed a person would be showing a year of
    /// agent-spawned runs under that name.
    AnyUser,
    /// Only sessions started under *your own* name — the same runs [`Self::AnyUser`] keeps,
    /// narrowed to the one whose credential matches the identity the request asked under
    /// (`AllAgentRuns::asking_user`). On a machine paired with nobody there is only one person it
    /// could ever be, so this and [`Self::AnyUser`] agree there; the two only part ways once a
    /// paired node's own launches can land in the same rail.
    ///
    /// The default, and the one narrowing worth opening on: the rail's job is the conversations you
    /// are having, and on a machine whose agents launch each other — or whose fleet now includes
    /// somebody else's machine — those are the minority of what is in it.
    #[default]
    Mine,
}

impl SessionFilter {
    /// What the box says while this one is chosen.
    pub(crate) fn label(self) -> &'static str {
        match self {
            Self::All => "All sessions",
            Self::Starred => "Only starred",
            Self::AnyUser => "Only started any user",
            Self::Mine => "Only started by me",
        }
    }

    /// Every option the box offers, in the order it offers them.
    pub(crate) const ALL: [Self; 4] = [Self::All, Self::Starred, Self::AnyUser, Self::Mine];

    /// The `filter=` value that tells the server to narrow the index this way before it pages it,
    /// or `None` for [`Self::All`] — which sends no parameter, so the unnarrowed rail keeps the
    /// exact request path (and so the exact live topic) it has always used. The strings are the
    /// wire contract with `RunFilter::from_query` on the backend; `"mine"` keeps its old meaning
    /// (any person) so an older paired node answers [`Self::AnyUser`] exactly as it always did.
    pub(crate) fn query_value(self) -> Option<&'static str> {
        match self {
            Self::All => None,
            Self::Starred => Some("starred"),
            Self::AnyUser => Some("mine"),
            Self::Mine => Some("me"),
        }
    }
}

/// How the chat rail's rows are **grouped** — the second half of the Sessions head's filter menu,
/// under the narrowing. Grouping and narrowing are separate questions: one decides which sessions
/// are listed, the other only how the listed ones are arranged.
///
/// Like a Finder window's "Group by", picking one *replaces* the headings rather than adding a
/// second level of them: a 264px rail has room for one heading ladder, and a band inside a band at
/// the same 12px would read as two bands of the same kind.
///
/// **Activity is not one of the choices, and that is the point.** The rail used to band by state —
/// "Waiting on you", "Running now", "Awaiting" — which answered *what is happening* and took away
/// *where*: a heading ladder can only be one question deep, so a fleet's rail was five state bands
/// with every machine shuffled through them. A state now travels with the row it belongs to, as the
/// dot and the word [`adi_ui::SessionItem`] draws, and so survives whichever way the rail is banded.
/// The activity *order* is untouched — it is what sorts the rows inside every band
/// (`activity_bands`), so what is stopped on you is still the first thing under every heading.
#[derive(Clone, Copy, PartialEq, Eq, Debug, Default, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum SessionGroup {
    /// No headings: every session in one list, what needs you first. What a rail with one source
    /// has always looked like, and what the machine grouping below collapses to anyway when only
    /// one machine is selected.
    ///
    /// `alias = "activity"` so a browser that stored the old state-banded grouping lands here
    /// rather than on the default — it is the option that kept that one's flat reading order.
    #[serde(alias = "activity")]
    Flat,
    /// One band per source: this machine, then each ticked node. Within a band
    /// the rows keep the activity order, so what needs you is still at the top of each machine. For
    /// the operator who merges several machines and then has to *find* one of them again in a list
    /// that interleaves all of them by recency.
    ///
    /// **The default**, and harmless on the machine most panels open on: one source is one band, and
    /// a band whose heading would name the only machine on screen draws no heading at all
    /// (`grouped_bands`). So this is [`Self::Flat`] until a node is ticked, and the grouping the
    /// operator wanted from the moment there is a second machine to tell apart.
    #[default]
    Machine,
    /// One heading per project the session's agent is filed under, projects by name and "No
    /// project" last. The banding is the **server's** (`?group=project`, `AllAgentRuns::groups`):
    /// only it reads the agent manifests and the project registry, so the client draws the bands it
    /// is handed rather than re-deriving them.
    ///
    /// Drawn as sections of one scrolling list rather than as [`Self::Machine`]'s equal-height
    /// blocks: a fleet has two or three machines, but a store can have a dozen projects, and a
    /// dozen fixed-height blocks on a 264px rail is a dozen two-row windows.
    Project,
}

impl SessionGroup {
    /// What the menu item says.
    pub(crate) fn label(self) -> &'static str {
        match self {
            Self::Flat => "Disabled",
            Self::Machine => "Machine",
            Self::Project => "Project",
        }
    }

    /// The `group=` value that asks the server to band the index this way, or `None` for the
    /// groupings the client draws on its own — which send no parameter, so their request path (and
    /// so their live topic) is the one the rail has always used.
    pub(crate) fn query_value(self) -> Option<&'static str> {
        match self {
            Self::Flat | Self::Machine => None,
            Self::Project => Some("project"),
        }
    }

    /// The item's title — what picking it does to the rail.
    pub(crate) fn hint(self) -> &'static str {
        match self {
            Self::Flat => {
                "no grouping: every session in one list, whatever machine it is on \u{2014} what \
                 is stopped on you first, then what is running, then the rest"
            }
            Self::Machine => {
                "band the rail by the machine each session is on, this machine first \u{2014} \
                 inside a band the order is the same one, and with a single machine selected \
                 there is no heading to draw"
            }
            Self::Project => {
                "head the rail by the project each session's agent belongs to, sessions in no \
                 project last \u{2014} one scrolling list, the same order inside every heading"
            }
        }
    }

    /// Every option the menu offers, in the order it offers them.
    pub(crate) const ALL: [Self; 3] = [Self::Flat, Self::Machine, Self::Project];
}

/// A side rail of the chat home, when it is showing as a drawer over the conversation.
///
/// Only one is ever open: they come in from opposite edges and each covers most of the screen, so
/// two at once would be two scrims and a chat you cannot see either way.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub(crate) enum ChatDrawer {
    /// The left rail: the agent picker and its sessions.
    Sessions,
    /// The right rail: the open conversation's analytics, or the live dashboards when none is open.
    Right,
}

/// The right rail's store browser: a lazily-expanded tree over `~/.adi/mono` (served through
/// the `adi-fs` jail rooted there) plus an inline editor for the selected file. `Copy` (arena
/// handles) so it threads into the view and async handlers.
///
/// The tree keeps one listing per expanded directory rather than a single "current directory",
/// so expanding a folder never collapses what is already open above it.
#[derive(Clone, Copy)]
pub(crate) struct StoreBrowser {
    /// Whether the rail is showing at all. Collapsed by default — it is a side tool, not the
    /// app's navigator (that is the left explorer).
    pub(crate) open: RwSignal<bool>,
    /// Every loaded directory listing, keyed by its path relative to the store root (`""` is
    /// the root). A key being present is what makes a directory rendered-as-expanded.
    pub(crate) dirs: RwSignal<BTreeMap<String, Vec<FileEntry>>>,
    /// The directories the user has expanded. Kept apart from `dirs` so a folder can read as
    /// expanded while its listing is still in flight.
    pub(crate) expanded: RwSignal<HashSet<String>>,
    /// The file open in the editor (its path relative to the store root), or `None`.
    pub(crate) open_file: RwSignal<Option<String>>,
    /// The open file's last-loaded/saved content — compared against `buffer` to detect edits.
    pub(crate) original: RwSignal<String>,
    /// The editable textarea buffer.
    pub(crate) buffer: RwSignal<String>,
    /// Whether a list/read/write is in flight.
    pub(crate) busy: RwSignal<bool>,
    /// Why the last list/read/write failed, or `None`. Shown in the rail, since the page's
    /// flash line can be scrolled far away from it.
    pub(crate) error: RwSignal<Option<String>>,
    /// The open right-click menu: the directory a create would land in, and the viewport point
    /// to draw at. `None` when no menu is showing.
    pub(crate) menu: RwSignal<Option<StoreMenu>>,
    /// The create in progress: which directory it lands in and whether it's a directory. The
    /// tree renders a name input inside that folder while this is set.
    pub(crate) creating: RwSignal<Option<StoreDraft>>,
    /// The name being typed into that input.
    pub(crate) draft: RwSignal<String>,
}

/// An open row-actions (kebab) menu, shared by every table: which row it belongs to (a caller-
/// supplied key, unique among the rows on screen) and where to anchor. `right`/`top` are distances
/// from the viewport's right/top edges, so the menu opens leftward from the right-aligned kebab and
/// never spills off the right edge. `None` when no menu is showing.
#[derive(Clone, PartialEq, Eq)]
pub(crate) struct RowMenu {
    pub(crate) key: String,
    pub(crate) right: i32,
    pub(crate) top: i32,
}

/// An open right-click menu on one of the chat rail's session rows. Carries which session was
/// right-clicked — the rail spans every agent, so a row is named by its agent *and* run id — and
/// both of the row's flags, which are what decide between Hide and Unhide and between Star and
/// Unstar.
#[derive(Clone, PartialEq, Eq)]
pub(crate) struct SessionMenu {
    /// The row's own source — a paired node's petname, or `None` for this machine
    /// (multi-select) — so Hide/Star from this menu lands on the machine that
    /// actually owns the row, not on whichever source happens to be watched.
    pub(crate) node: Option<String>,
    pub(crate) agent: String,
    pub(crate) run_id: String,
    /// The row's title, shown as the menu's heading so it is unmistakable which chat is being acted
    /// on — a rail can hold several rows that read alike.
    pub(crate) title: String,
    pub(crate) hidden: bool,
    pub(crate) starred: bool,
    /// Where to draw, in viewport pixels (the menu is `position: fixed`).
    pub(crate) x: i32,
    /// See [`x`](Self::x).
    pub(crate) y: i32,
}

/// An open right-click menu on the store tree.
#[derive(Clone, PartialEq, Eq)]
pub(crate) struct StoreMenu {
    /// The directory a create from this menu lands in — the row itself for a folder, its parent
    /// for a file, so "New file" next to a file always means "beside it".
    pub(crate) dir: String,
    /// Where to draw, in viewport pixels (the menu is `position: fixed`).
    pub(crate) x: i32,
    /// See [`x`](Self::x).
    pub(crate) y: i32,
}

/// A create the tree is collecting a name for.
#[derive(Clone, PartialEq, Eq)]
pub(crate) struct StoreDraft {
    /// The directory the new entry lands in (`""` is the store root).
    pub(crate) dir: String,
    /// Whether to create a directory rather than an empty file.
    pub(crate) is_dir: bool,
}

impl StoreBrowser {
    /// Fresh signals for the store browser (collapsed, nothing loaded or open).
    pub(crate) fn new() -> Self {
        Self {
            open: RwSignal::new(false),
            dirs: RwSignal::new(BTreeMap::new()),
            expanded: RwSignal::new(HashSet::new()),
            open_file: RwSignal::new(None),
            original: RwSignal::new(String::new()),
            buffer: RwSignal::new(String::new()),
            busy: RwSignal::new(false),
            error: RwSignal::new(None),
            menu: RwSignal::new(None),
            creating: RwSignal::new(None),
            draft: RwSignal::new(String::new()),
        }
    }

    /// Whether the editor buffer differs from what was last loaded or saved.
    pub(crate) fn dirty(self) -> bool {
        self.buffer.get() != self.original.get()
    }
}

/// The project detail page's file browser + editor state, scoped to the open project's own
/// directory (served through the isolated `adi-fs` jail). `Copy` (arena handles) so it threads
/// into the view and async handlers. Loading is navigation-driven, not part of the 4s poll, so
/// the poll never clobbers the editor buffer.
#[derive(Clone, Copy)]
pub(crate) struct FilesState {
    /// The directory currently being browsed, relative to the project root (`""` is the root).
    pub(crate) dir: RwSignal<String>,
    /// The listing of `dir`, or `None` while loading.
    pub(crate) listing: RwSignal<Option<DirListing>>,
    /// The file open in the editor (its path relative to the project root), or `None`.
    pub(crate) open: RwSignal<Option<String>>,
    /// The open file's last-loaded/saved content — compared against `buffer` to detect edits.
    pub(crate) original: RwSignal<String>,
    /// The editable textarea buffer.
    pub(crate) buffer: RwSignal<String>,
    /// Whether a read/write is in flight (disables the editor's buttons).
    pub(crate) busy: RwSignal<bool>,
    /// Which project id the browser currently reflects — so re-entering a fresh project reloads.
    pub(crate) loaded_for: RwSignal<String>,
}

impl FilesState {
    /// Fresh signals for the file browser (root dir, nothing loaded or open).
    pub(crate) fn new() -> Self {
        Self {
            dir: RwSignal::new(String::new()),
            listing: RwSignal::new(None),
            open: RwSignal::new(None),
            original: RwSignal::new(String::new()),
            buffer: RwSignal::new(String::new()),
            busy: RwSignal::new(false),
            loaded_for: RwSignal::new(String::new()),
        }
    }

    /// Clear the browser back to "nothing loaded" (used when leaving a project or switching to
    /// another), so the load effect re-fetches from the root next time.
    pub(crate) fn reset(self) {
        self.dir.set(String::new());
        self.listing.set(None);
        self.open.set(None);
        self.original.set(String::new());
        self.buffer.set(String::new());
        self.loaded_for.set(String::new());
    }
}

/// The Projects page's local signals: the create-form inputs, a busy flag, and whether the
/// archive below the main table is expanded. `Copy` so it threads into the page view and handlers.
/// (The project *hierarchy* lives in the workbench explorer, not on this page.)
#[derive(Clone, Copy)]
pub(crate) struct ProjectsForm {
    pub(crate) name: RwSignal<String>,
    pub(crate) description: RwSignal<String>,
    /// The project to nest the new one under (its id), or empty for a top-level project.
    pub(crate) parent: RwSignal<String>,
    pub(crate) busy: RwSignal<bool>,
    /// Whether the collapsed archive under the main table is open. Archived projects are hidden
    /// by default; expanding is the only way to see and restore them.
    pub(crate) show_archived: RwSignal<bool>,
}

/// The Tasks page's local signals: the create-form inputs (title, optional project/parent/tag,
/// optional details) and a busy flag. A tag matching an agent name is the future dispatch hook.
/// `Copy` so it threads into the page view and handlers.
#[derive(Clone, Copy)]
pub(crate) struct TasksForm {
    pub(crate) title: RwSignal<String>,
    /// The project to file the task under (its id), or empty for a project-less task. A
    /// project-scoped task gets a Jira-style `<KEY>-<n>` id.
    pub(crate) project: RwSignal<String>,
    pub(crate) parent: RwSignal<String>,
    pub(crate) tag: RwSignal<String>,
    /// Where the task's work happens — the directory a run picking it up starts in. Blank leaves
    /// it to the agent's own home; a subtask inherits its parent's.
    pub(crate) cwd: RwSignal<String>,
    pub(crate) details: RwSignal<String>,
    pub(crate) busy: RwSignal<bool>,
    /// Whether the collapsed block of finished tasks at the foot of the page is open. Done and
    /// archived tasks are hidden by default so the tree shows only what is still open.
    pub(crate) show_done: RwSignal<bool>,
    /// The completion-form draft text (raw JSON, as typed) for each open task carrying an
    /// `output_schema`, keyed by task id — spec section F's form, rendered from that schema.
    pub(crate) completion_drafts: RwSignal<BTreeMap<String, String>>,
}

/// The Dashboards page's create form, plus whether the collapsed archive below the main table is
/// open. Archived dashboards are hidden by default; expanding is the only way to see and restore
/// them.
///
/// The `transfer_*` half is the "run this on a node" panel. It is a *page*
/// form rather than per-row state because only one transfer is ever being set up at a time:
/// `transfer_id` naming the dashboard is what opens the panel, and clearing it is what closes it.
#[derive(Clone, Copy)]
pub(crate) struct DashboardsForm {
    pub(crate) name: RwSignal<String>,
    pub(crate) description: RwSignal<String>,
    /// Which scaffold the create form asks for — empty (or `"dashboard"`) is the dependency-free
    /// default; `"vite-react"` the Vite + React one. A plain string, not an enum, so a template
    /// a newer server knows about but this build doesn't still round-trips through the picker.
    pub(crate) template: RwSignal<String>,
    pub(crate) busy: RwSignal<bool>,
    pub(crate) show_archived: RwSignal<bool>,
    /// The dashboard being transferred (its id), or empty when the panel is closed.
    pub(crate) transfer_id: RwSignal<String>,
    /// The destination node's petname.
    pub(crate) transfer_node: RwSignal<String>,
    /// Whether the local copy is stood down once the node has it — `false` is a plain copy.
    pub(crate) transfer_move: RwSignal<bool>,
    /// With a move, also delete the local directory. Off by default: the node's copy would then be
    /// the only one in existence.
    pub(crate) transfer_delete: RwSignal<bool>,
    /// The node's own Basic-auth password, typed per transfer. Never persisted — not here, and not
    /// on the server.
    pub(crate) transfer_password: RwSignal<String>,
    /// Set while the upload is in flight; a transfer crosses a relay and carries files, so it is
    /// the one action on this page that is visibly slow.
    pub(crate) transfer_busy: RwSignal<bool>,
}

/// The Marketplace page's action state. Sources are added from the CLI
/// (`adi-mono marketplace add`), and the page says so when there are none; what the page *does*
/// own is the one question an install has to ask — what to call this copy.
///
/// `installing` holds the `<marketplace>/<slug>` of the row whose install form is open (empty
/// when none is), so exactly one row expands at a time and `name` can be a single signal rather
/// than one per row. `busy` is keyed the same way — plus `"sync"` — so exactly the button a
/// person pressed disables while it runs.
#[derive(Clone, Copy)]
pub(crate) struct MarketplaceForm {
    pub(crate) busy: RwSignal<Option<String>>,
    /// The `<marketplace>/<slug>` whose install dialog is open, or empty.
    pub(crate) installing: RwSignal<String>,
    /// Which element the open dialog is about — `<kind>/<name>`, or empty for the whole bundle.
    pub(crate) element: RwSignal<String>,
    /// Where the open dialog would install: a project it registers, one that already exists, or
    /// the machine's global scope. A new project is the default because it is what we recommend.
    pub(crate) dest: RwSignal<Destination>,
    /// The project id chosen under [`Destination::Existing`].
    pub(crate) project: RwSignal<String>,
    /// The name a [`Destination::New`] project is registered under — prefilled from the bundle.
    pub(crate) new_project: RwSignal<String>,
    /// What this copy will be called — prefilled with the entry's own name when the form opens.
    pub(crate) name: RwSignal<String>,
    /// Whether to start the app as part of installing it. Set true each time the form opens: on
    /// the page, pressing Install *is* the deliberate act, and an install that leaves nothing to
    /// open reads as one that failed. The CLI keeps the opposite default.
    pub(crate) start_now: RwSignal<bool>,
}

/// Where an install the dialog is about would land.
///
/// Three, not two, because "a project that does not exist yet" is the answer most installs want
/// and making the operator go and create one first is how a recommendation becomes a chore.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Destination {
    /// Register a project and install into it. The default, and what the panel recommends.
    New,
    /// A project this machine already has.
    Existing,
    /// No project at all: every agent on the machine can reach it, and a second copy of the same
    /// bundle has nowhere to go.
    Global,
}

impl MarketplaceForm {
    pub(crate) fn new() -> Self {
        Self {
            busy: RwSignal::new(None),
            installing: RwSignal::new(String::new()),
            element: RwSignal::new(String::new()),
            dest: RwSignal::new(Destination::New),
            project: RwSignal::new(String::new()),
            new_project: RwSignal::new(String::new()),
            name: RwSignal::new(String::new()),
            start_now: RwSignal::new(false),
        }
    }
}

/// The Tools page's create/link form. `linking` flips the form between creating a new owned
/// script (name + runtime) and linking an existing file by `path`; `project` files the tool
/// under a project (empty = global). `show_archived` expands the collapsed archive at the foot.
/// `Copy` so it threads into the page view and handlers.
#[derive(Clone, Copy)]
pub(crate) struct ToolsForm {
    pub(crate) name: RwSignal<String>,
    /// The script language of a *new* tool: `sh` or `ts`.
    pub(crate) runtime: RwSignal<String>,
    pub(crate) description: RwSignal<String>,
    /// The project to file the tool under (its id), or empty for a global tool.
    pub(crate) project: RwSignal<String>,
    /// The existing file path, when linking rather than creating.
    pub(crate) path: RwSignal<String>,
    /// Whether the form is in "link an existing file" mode (vs. "create a new script").
    pub(crate) linking: RwSignal<bool>,
    pub(crate) busy: RwSignal<bool>,
    pub(crate) show_archived: RwSignal<bool>,
}

impl ToolsForm {
    /// Fresh signals for the create/link form (create mode, sh runtime, nothing typed).
    pub(crate) fn new() -> Self {
        Self {
            name: RwSignal::new(String::new()),
            runtime: RwSignal::new("sh".to_string()),
            description: RwSignal::new(String::new()),
            project: RwSignal::new(String::new()),
            path: RwSignal::new(String::new()),
            linking: RwSignal::new(false),
            busy: RwSignal::new(false),
            show_archived: RwSignal::new(false),
        }
    }
}

/// The Secrets page's create form plus its reveal cache. `project` files the secret under a
/// project (empty = global). `revealed` holds the values a user has explicitly revealed, keyed
/// by scope+name (see `reveal_key`), so a value is shown only after a deliberate Reveal and
/// never persists across a reload. `Copy` so it threads into the page view and handlers.
#[derive(Clone, Copy)]
pub(crate) struct SecretsForm {
    pub(crate) name: RwSignal<String>,
    pub(crate) value: RwSignal<String>,
    pub(crate) description: RwSignal<String>,
    /// The project to file the secret under (its id), or empty for a global secret.
    pub(crate) project: RwSignal<String>,
    /// Where the value comes from: `"text"` (typed) or `"oauth"` (obtained through a provider
    /// flow). Toggled in the create form.
    pub(crate) source: RwSignal<String>,
    /// The OAuth provider selected for an `oauth`-source secret (`"google"`, `"github"`).
    pub(crate) provider: RwSignal<String>,
    /// The access scopes ticked for the flow (e.g. individual Gmail permissions). What's
    /// requested; the provider returns what it actually granted, which is stored on the secret.
    pub(crate) scopes: RwSignal<Vec<String>>,
    pub(crate) busy: RwSignal<bool>,
    /// Revealed plaintext values, keyed by `reveal_key(project, name)`. Empty by default; a row
    /// masks its value until its key is present here.
    pub(crate) revealed: RwSignal<BTreeMap<String, String>>,
}

impl SecretsForm {
    /// Fresh signals for the create form (global scope, nothing typed, nothing revealed).
    pub(crate) fn new() -> Self {
        Self {
            name: RwSignal::new(String::new()),
            value: RwSignal::new(String::new()),
            description: RwSignal::new(String::new()),
            project: RwSignal::new(String::new()),
            source: RwSignal::new("text".to_string()),
            provider: RwSignal::new("google".to_string()),
            // Sensible default for the default provider (Google): read Gmail + identify the
            // account. The user ticks more in the create form.
            scopes: RwSignal::new(vec![
                "https://www.googleapis.com/auth/gmail.readonly".to_string(),
                "email".to_string(),
            ]),
            busy: RwSignal::new(false),
            revealed: RwSignal::new(BTreeMap::new()),
        }
    }

    /// Forget every revealed value — called when leaving the page so a value never lingers in
    /// memory across a navigation.
    pub(crate) fn clear_revealed(self) {
        self.revealed.set(BTreeMap::new());
    }
}

/// Everything the Knowledge page holds that isn't on the server: the search box and its last
/// answer, which base is open, and the two create forms.
///
/// Page-local, like [`DbConsole`]: a base's counts are a status pass over its storage, so they
/// are fetched when the page is looked at rather than polled into the shell state every four
/// seconds whatever page is open.
#[derive(Clone, Copy)]
pub(crate) struct KnowledgeConsole {
    /// Every base and the providers this build offers, or `None` before the first load.
    pub(crate) state: RwSignal<Option<KnowledgeState>>,
    /// The search box.
    pub(crate) query: RwSignal<String>,
    /// Rank by words instead of by meaning — no model, no wait, and no idea what a synonym is.
    pub(crate) words: RwSignal<bool>,
    /// The base the search is narrowed to; empty searches every one of them.
    pub(crate) scope: RwSignal<String>,
    /// The last search's answer, or `None` before anything was asked.
    pub(crate) results: RwSignal<Option<KnowledgeResults>>,
    /// Which base's notes are open below the search, or empty for none.
    pub(crate) open_base: RwSignal<String>,
    pub(crate) notes: RwSignal<Option<KnowledgeNotes>>,
    /// The note open in the reader — the whole body, which a list never shows.
    pub(crate) open_note: RwSignal<Option<KnowledgeNoteDto>>,
    /// The new-base form.
    pub(crate) new_base: RwSignal<String>,
    pub(crate) new_provider: RwSignal<String>,
    /// The new-note form.
    pub(crate) title: RwSignal<String>,
    pub(crate) body: RwSignal<String>,
    pub(crate) tags: RwSignal<String>,
    /// Why the last action failed, kept beside the page rather than in the shared flash: a
    /// search that could not load the model is about this page and nothing else.
    pub(crate) error: RwSignal<Option<String>>,
    /// Whether a request is in flight — a search may be loading a model, and the page says so
    /// rather than looking broken for the several seconds that takes.
    pub(crate) busy: RwSignal<bool>,
}

impl KnowledgeConsole {
    pub(crate) fn new() -> Self {
        Self {
            state: RwSignal::new(None),
            query: RwSignal::new(String::new()),
            words: RwSignal::new(false),
            scope: RwSignal::new(String::new()),
            results: RwSignal::new(None),
            open_base: RwSignal::new(String::new()),
            notes: RwSignal::new(None),
            open_note: RwSignal::new(None),
            new_base: RwSignal::new(String::new()),
            new_provider: RwSignal::new(String::new()),
            title: RwSignal::new(String::new()),
            body: RwSignal::new(String::new()),
            tags: RwSignal::new(String::new()),
            error: RwSignal::new(None),
            busy: RwSignal::new(false),
        }
    }

    /// Forget the open base, its notes, and the reader — what leaving the page does, so coming
    /// back shows the store as it is now rather than as it was.
    pub(crate) fn close(self) {
        self.open_base.set(String::new());
        self.notes.set(None);
        self.open_note.set(None);
        self.error.set(None);
    }
}

/// The Database page's console: which scope is open, that scope's tables, the SQL buffer, and
/// whatever the last run produced.
///
/// Reading and writing are separate actions here for the same reason they're separate endpoints —
/// `Run` holds a read-only connection server-side, so browsing can't mutate — and the two results
/// are different shapes, hence both `rows` and `exec`. `Copy` so it threads into the view and
/// async handlers.
#[derive(Clone, Copy)]
pub(crate) struct DbConsole {
    /// The open scope: a project id, or empty for the global database.
    pub(crate) project: RwSignal<String>,
    /// The open scope's tables and views, or `None` before the first load.
    pub(crate) tables: RwSignal<Option<DbTablesState>>,
    /// The `create` statements for the open scope (or one table), or empty when the schema panel
    /// is closed. Reading this before querying a table someone else made is the advice the guide
    /// gives agents, so the panel offers it too.
    pub(crate) schema: RwSignal<String>,
    /// The SQL buffer.
    pub(crate) sql: RwSignal<String>,
    /// The last `Run`'s result set, or `None` if the last action wrote (or nothing ran yet).
    pub(crate) rows: RwSignal<Option<DbQueryResult>>,
    /// The last `Execute`'s counts, or `None` if the last action read.
    pub(crate) exec: RwSignal<Option<DbExecResult>>,
    /// Why the last statement failed, or `None`. Kept beside the results rather than in the shared
    /// flash: a SQL error belongs next to the SQL that caused it.
    pub(crate) error: RwSignal<Option<String>>,
    /// Whether a statement is in flight.
    pub(crate) busy: RwSignal<bool>,
}

impl DbConsole {
    pub(crate) fn new() -> Self {
        Self {
            project: RwSignal::new(String::new()),
            tables: RwSignal::new(None),
            schema: RwSignal::new(String::new()),
            sql: RwSignal::new(String::new()),
            rows: RwSignal::new(None),
            exec: RwSignal::new(None),
            error: RwSignal::new(None),
            busy: RwSignal::new(false),
        }
    }

    /// The open scope as the API wants it — `None` for global.
    pub(crate) fn scope(self) -> Option<String> {
        let project = self.project.get_untracked();
        (!project.is_empty()).then_some(project)
    }

    /// Drop whatever the last statement produced, before running the next one.
    pub(crate) fn clear_result(self) {
        self.rows.set(None);
        self.exec.set(None);
        self.error.set(None);
    }
}

/// The Tools page's script editor panel: which tool's script is open (`None` = closed), the
/// resolved on-disk path, the runtime (for syntax highlighting), the edit buffer with its saved
/// baseline, a busy flag, and any load error. `Copy` so it threads into the view and async
/// handlers.
#[derive(Clone, Copy)]
pub(crate) struct ToolEditor {
    /// The open tool's id, or `None` while the editor is closed.
    pub(crate) open: RwSignal<Option<String>>,
    /// The tool's display name, for the panel heading.
    pub(crate) name: RwSignal<String>,
    /// The resolved script path (owned file, or linked target).
    pub(crate) path: RwSignal<String>,
    /// The script runtime (`sh` | `ts`), driving the highlighter.
    pub(crate) runtime: RwSignal<String>,
    /// The last-loaded/saved content — compared against `buffer` to detect edits.
    pub(crate) original: RwSignal<String>,
    /// The editable buffer.
    pub(crate) buffer: RwSignal<String>,
    /// Whether a read/write is in flight.
    pub(crate) busy: RwSignal<bool>,
    /// Why the script couldn't be loaded, or `None`.
    pub(crate) error: RwSignal<Option<String>>,
}

impl ToolEditor {
    pub(crate) fn new() -> Self {
        Self {
            open: RwSignal::new(None),
            name: RwSignal::new(String::new()),
            path: RwSignal::new(String::new()),
            runtime: RwSignal::new(String::new()),
            original: RwSignal::new(String::new()),
            buffer: RwSignal::new(String::new()),
            busy: RwSignal::new(false),
            error: RwSignal::new(None),
        }
    }

    /// Close the editor and drop its buffers.
    pub(crate) fn close(self) {
        self.open.set(None);
        self.name.set(String::new());
        self.path.set(String::new());
        self.runtime.set(String::new());
        self.original.set(String::new());
        self.buffer.set(String::new());
        self.error.set(None);
    }
}

/// The Tools page's run panel: which tool was last run (`None` = closed), the args input, the
/// captured output, its exit code + success flag, and a busy flag while a run is in flight.
/// `Copy` so it threads into the view and async handlers.
#[derive(Clone, Copy)]
pub(crate) struct ToolRunView {
    /// The tool whose output is showing, or `None` while the panel is closed.
    pub(crate) id: RwSignal<Option<String>>,
    /// The tool's display name, for the panel heading.
    pub(crate) name: RwSignal<String>,
    /// The args input buffer (space-separated; passed to the tool verbatim).
    pub(crate) args: RwSignal<String>,
    /// The last run's combined output.
    pub(crate) output: RwSignal<String>,
    /// The last run's exit code, or `None` before a run / when signal-killed.
    pub(crate) code: RwSignal<Option<i32>>,
    /// Whether the last run exited cleanly.
    pub(crate) ok: RwSignal<bool>,
    /// Whether a run is in flight.
    pub(crate) busy: RwSignal<bool>,
}

impl ToolRunView {
    pub(crate) fn new() -> Self {
        Self {
            id: RwSignal::new(None),
            name: RwSignal::new(String::new()),
            args: RwSignal::new(String::new()),
            output: RwSignal::new(String::new()),
            code: RwSignal::new(None),
            ok: RwSignal::new(false),
            busy: RwSignal::new(false),
        }
    }

    /// Close the run panel and drop its output.
    pub(crate) fn close(self) {
        self.id.set(None);
        self.name.set(String::new());
        self.args.set(String::new());
        self.output.set(String::new());
        self.code.set(None);
        self.ok.set(false);
    }
}

/// The Agents page's local create/edit form. Numeric fields (`temperature`, `max_turns`) are held
/// as strings and parsed on submit; `editing` is `Some(name)` while an existing agent is loaded
/// into the form (drives the header + a "New agent" reset). `Copy` so it threads into handlers.
#[derive(Clone, Copy)]
pub(crate) struct AgentsForm {
    pub(crate) name: RwSignal<String>,
    pub(crate) backend: RwSignal<String>,
    /// The project to file the agent under (its id), or empty for a global agent.
    pub(crate) project: RwSignal<String>,
    pub(crate) model: RwSignal<String>,
    pub(crate) permission_mode: RwSignal<String>,
    pub(crate) temperature: RwSignal<String>,
    pub(crate) max_turns: RwSignal<String>,
    pub(crate) tags: RwSignal<String>,
    pub(crate) tools: RwSignal<String>,
    /// The adi tool ids enabled for this agent (its per-tool checkboxes) — each becomes a shim in
    /// the agent's own `.bin`. Distinct from `tools` above, which is the LLM `--allowed-tools` spec.
    pub(crate) bin_tools: RwSignal<BTreeSet<String>>,
    /// The secrets attached to this agent (its per-secret checkboxes), each keyed by its
    /// `(scope, name)` pair — `None` scope is a global secret. Only these are injected into the
    /// agent's runs as env vars (an allowlist).
    pub(crate) secrets: RwSignal<BTreeSet<(Option<String>, String)>>,
    /// The knowledge bases this agent works with (its per-base checkboxes), by written id. A
    /// wish list rather than a grant: what it actually reaches is decided by the three isolation
    /// levels at read time, which is why the checkbox list marks the ones out of its scope.
    pub(crate) knowledge: RwSignal<BTreeSet<String>>,
    /// Whether the agent keeps a memory of its own — the `agent:<name>/memory` base, which it
    /// alone writes and every other agent may read.
    pub(crate) memory: RwSignal<bool>,
    /// Whether the dispatch tick may hand this agent a ready task its `assignee` names it as
    /// (ADI-MONO-144) — off by default, the same reasoning `memory` follows.
    pub(crate) dispatch: RwSignal<bool>,
    /// Which agents this one's runs may launch: an exact name, a glob (`dr-*`), `project:<id>`,
    /// or `*`. Chips rather than a checkbox picker like `knowledge` — the rules name a pattern,
    /// not one of a fixed set of existing bases. Server-guarded: a save made from inside a run
    /// cannot change this, whatever the form sends (see `Agents::save`).
    pub(crate) can_spawn: RwSignal<Vec<String>>,
    /// The "add a rule" box under the `can_spawn` chips — held on the form rather than created
    /// fresh in the render closure (as the backend-chain picker does) because it is free text: a
    /// picker reset by the next 4s poll loses nothing typed, a text box reset mid-type does.
    pub(crate) can_spawn_draft: RwSignal<String>,
    /// The `adi-mcp` server ids given to this agent's runs, beside ADI's own per-conversation MCP
    /// server (`agents save --mcp`'s CLI mirror). Chips rather than a checkbox picker like
    /// `knowledge`, for the same reason `can_spawn` is: this page doesn't otherwise fetch the mcp
    /// registry, and typing an id this agent's own definitions already use is no heavier than a
    /// picker would be for a list this short.
    pub(crate) mcp: RwSignal<Vec<String>>,
    /// The "add a server" box under the `mcp` chips — held on the form for the same reason
    /// `can_spawn_draft` is.
    pub(crate) mcp_draft: RwSignal<String>,
    /// The "grant" box under the read-only-turned-editable "Can be launched by" view: the agent
    /// name being added to *its* `can_spawn` (not this one's) via `POST /api/agents/spawn-rule`.
    /// Held on the form for the same reason `can_spawn_draft` is.
    pub(crate) spawn_grant_draft: RwSignal<String>,
    /// The bases the checkbox list offers, fetched once when the form first renders them. Held on
    /// the form rather than in the shell state because a base's counts are a status pass over its
    /// storage — not something the 4s poll should run on every page.
    pub(crate) knowledge_bases: RwSignal<Option<Vec<KnowledgeBaseDto>>>,
    /// Commands every run of this agent really runs before its first message reaches the model,
    /// one per line — its standing orientation read. Parsed on submit.
    pub(crate) prelude: RwSignal<String>,
    /// Extra `PATH` dirs for the agent's runs, one per line — how an agent pins a toolchain the
    /// machine's default `PATH` doesn't point at. Parsed on submit.
    pub(crate) path: RwSignal<String>,
    /// Extra environment variables for the agent's runs, one `KEY=VALUE` per line. Parsed on submit.
    pub(crate) env: RwSignal<String>,
    pub(crate) system_prompt: RwSignal<String>,
    pub(crate) starred: RwSignal<bool>,
    /// Whether the agent runs with nobody watching — the `Ask` tool refuses on an unattended agent,
    /// so a question can never leave the work stopped in silence.
    pub(crate) unattended: RwSignal<bool>,
    /// Whether the agent has `PyCode` — a Python interpreter its conversation keeps between calls.
    pub(crate) pycode: RwSignal<bool>,
    /// Whether the agent has `TsCode` — the same in TypeScript. Independent of `pycode`.
    pub(crate) tscode: RwSignal<bool>,
    /// The agent's code-only language — `typescript`, `python`, or empty for an agent with its
    /// ordinary tools. A select's value, hence a string rather than a switch.
    pub(crate) code_only: RwSignal<String>,
    /// The agent's ordered LLM backend list — its whole model configuration. Row 1 is what a new
    /// conversation starts on, the rest are where it goes when one runs out. The agent itself
    /// carries no model, provider or login: those are the backend's, named here in order.
    pub(crate) llm_rows: RwSignal<Vec<AgentBackendRowDto>>,
    /// Which row a drag is carrying, while one is in flight — `None` the rest of the time. On the
    /// form rather than inside the list view because that view is rebuilt on every render, and a
    /// signal made there would be a new one halfway through the drag.
    pub(crate) llm_drag_from: RwSignal<Option<usize>>,
    /// The row whose overrides are unfolded, by position, or `None` when none is. One at a time:
    /// the overrides are the exception, and a column of open editors is a chain you cannot read.
    pub(crate) llm_row_open: RwSignal<Option<usize>>,
    /// The complete backend argument map loaded for editing, including structured values the
    /// schema-driven form does not render directly.
    pub(crate) arguments: RwSignal<BTreeMap<String, serde_json::Value>>,
    /// String representations for schema-rendered scalar backend arguments.
    pub(crate) argument_values: RwSignal<BTreeMap<String, String>>,
    pub(crate) editing: RwSignal<Option<String>>,
    pub(crate) busy: RwSignal<bool>,
}

impl AgentsForm {
    /// A blank form — "New agent" on the Agents page, and the starting point the onboarding
    /// wizard seeds from `/api/meta`.
    pub(crate) fn new() -> Self {
        Self {
            name: RwSignal::new(String::new()),
            backend: RwSignal::new(String::new()),
            project: RwSignal::new(String::new()),
            model: RwSignal::new(String::new()),
            permission_mode: RwSignal::new(String::new()),
            temperature: RwSignal::new(String::new()),
            max_turns: RwSignal::new(String::new()),
            tags: RwSignal::new(String::new()),
            tools: RwSignal::new(String::new()),
            bin_tools: RwSignal::new(BTreeSet::new()),
            knowledge: RwSignal::new(BTreeSet::new()),
            memory: RwSignal::new(false),
            dispatch: RwSignal::new(false),
            can_spawn: RwSignal::new(Vec::new()),
            can_spawn_draft: RwSignal::new(String::new()),
            mcp: RwSignal::new(Vec::new()),
            mcp_draft: RwSignal::new(String::new()),
            spawn_grant_draft: RwSignal::new(String::new()),
            knowledge_bases: RwSignal::new(None),
            secrets: RwSignal::new(BTreeSet::new()),
            prelude: RwSignal::new(String::new()),
            path: RwSignal::new(String::new()),
            env: RwSignal::new(String::new()),
            system_prompt: RwSignal::new(String::new()),
            starred: RwSignal::new(false),
            unattended: RwSignal::new(false),
            pycode: RwSignal::new(false),
            tscode: RwSignal::new(false),
            code_only: RwSignal::new(String::new()),
            llm_rows: RwSignal::new(Vec::new()),
            llm_drag_from: RwSignal::new(None),
            llm_row_open: RwSignal::new(None),
            arguments: RwSignal::new(BTreeMap::new()),
            argument_values: RwSignal::new(BTreeMap::new()),
            editing: RwSignal::new(None),
            busy: RwSignal::new(false),
        }
    }
}

/// The Meta page's setup form for the default `adi-agent`: the chosen backend and the (editable)
/// system prompt, a busy flag while a save is in flight, and `editing` — true while reconfiguring
/// an agent that already exists (the same form doubles as create and edit). `Copy` so it threads
/// into the page view and handlers. Seeded from the server's default prompt on first load (see
/// [`crate::App`]).
#[derive(Clone, Copy)]
pub(crate) struct MetaForm {
    /// The selected backend id (`pty:claude`, `process:codex`, …).
    pub(crate) backend: RwSignal<String>,
    /// The system prompt buffer — prefilled with the server's default, then editable.
    pub(crate) prompt: RwSignal<String>,
    pub(crate) busy: RwSignal<bool>,
    /// True while reconfiguring an agent that already exists, so the setup form shows in place of
    /// the ready view.
    pub(crate) editing: RwSignal<bool>,
}

impl MetaForm {
    pub(crate) fn new() -> Self {
        Self {
            backend: RwSignal::new(String::new()),
            prompt: RwSignal::new(String::new()),
            busy: RwSignal::new(false),
            editing: RwSignal::new(false),
        }
    }
}

/// The Triggers page's local create/edit form. `editing` is `Some(name)` while an existing
/// trigger is loaded into the form (drives the header + a "New trigger" reset); `extra` holds
/// the kind-specific settings (secret, schedule, …). `Copy` so it threads into handlers.
#[derive(Clone, Copy)]
pub(crate) struct TriggersForm {
    pub(crate) name: RwSignal<String>,
    /// How the trigger launches: `webhook` or `background`.
    pub(crate) kind: RwSignal<String>,
    /// The language of the code block: `sh` or `ts`.
    pub(crate) runtime: RwSignal<String>,
    /// The preset the form was prefilled from, which decides the settings inputs it offers.
    /// `None` once the user starts from scratch.
    pub(crate) preset: RwSignal<Option<String>>,
    /// The project to file the trigger under (its id), or empty for a global trigger.
    pub(crate) project: RwSignal<String>,
    pub(crate) description: RwSignal<String>,
    pub(crate) code: RwSignal<String>,
    pub(crate) enabled: RwSignal<bool>,
    pub(crate) extra: RwSignal<BTreeMap<String, String>>,
    /// For an event trigger: the subscription patterns, one per line (`adi.tasks.*`). Held as raw
    /// text and split on save; irrelevant to the other kinds.
    pub(crate) events: RwSignal<String>,
    /// Restrict which projects may fire this trigger — the checked project ids. Empty means
    /// unrestricted (fires for every project). For event/webhook triggers the project is read
    /// from the fire's payload.
    pub(crate) trigger_on: RwSignal<Vec<String>>,
    pub(crate) editing: RwSignal<Option<String>>,
    pub(crate) busy: RwSignal<bool>,
    /// This node's webhook-relay public signing key, fetched once
    /// the relay section is shown and cached here — it's a per-node constant, not per-trigger.
    pub(crate) relay_key: RwSignal<Option<String>>,
    /// What kind of hook secret the loaded trigger has (never the value — the server drops
    /// that out of the wire DTO entirely). Shown beside the Hook secret field so an inline,
    /// legacy secret's status is visible without ever receiving it.
    pub(crate) hook_secret_status: RwSignal<adi_webapp_api::types::HookSecretStatus>,
    /// Set by the Hook secret field's "Remove" action for the next save only — the one explicit
    /// way to clear a hook secret, since a save that merely didn't touch the field (every other
    /// edit) must keep whatever was already there.
    pub(crate) clear_hook_secret: RwSignal<bool>,
}

/// The Triggers page's log view: which trigger's fire log is open (`None` = closed) and the
/// latest snapshot. The shell re-polls it every second while open (a fired code block may still
/// be appending); leaving the page closes it. `Copy` so it threads into the poll closure.
#[derive(Clone, Copy)]
pub(crate) struct TriggersLogView {
    /// The watched trigger's name, or `None` while the log view is closed.
    pub(crate) name: RwSignal<Option<String>>,
    /// The last log snapshot received, or `None` before the first one lands.
    pub(crate) log: RwSignal<Option<TriggerLog>>,
}

impl TriggersLogView {
    pub(crate) fn new() -> Self {
        Self {
            name: RwSignal::new(None),
            log: RwSignal::new(None),
        }
    }

    /// Close the log view (stops the polling; the poll no-ops while `name` is `None`).
    pub(crate) fn close(self) {
        self.name.set(None);
        self.log.set(None);
    }
}

/// The project detail page's hook-log view: which hook's run log is open (`None` = closed) —
/// keyed by (project id, hook name), since hook logs are project-scoped — and the latest
/// snapshot. The shell re-polls it every second while open (a running hook may still be
/// appending); leaving the page closes it. `Copy` so it threads into the poll closure.
#[derive(Clone, Copy)]
pub(crate) struct HookLogView {
    /// The watched (project id, hook name), or `None` while the log view is closed.
    pub(crate) watched: RwSignal<Option<(String, String)>>,
    /// The last log snapshot received, or `None` before the first one lands.
    pub(crate) log: RwSignal<Option<ProjectHookLog>>,
}

impl HookLogView {
    pub(crate) fn new() -> Self {
        Self {
            watched: RwSignal::new(None),
            log: RwSignal::new(None),
        }
    }

    /// Close the log view (stops the polling; the poll no-ops while `watched` is `None`).
    pub(crate) fn close(self) {
        self.watched.set(None);
        self.log.set(None);
    }
}

/// The project detail page's workspace terminal view: which workspace's pty terminal is
/// being watched (`None` = closed) — keyed by (project id, workspace name) — the latest pane
/// snapshot, and the send-bar input buffer. The shell polls a fresh peek every second while
/// open; leaving the page closes it. The workspace twin of [`AgentsWatch`]. `Copy` so it
/// threads into the poll closure and handlers.
#[derive(Clone, Copy)]
pub(crate) struct TermWatch {
    /// The watched (project id, workspace name), or `None` while the terminal view is closed.
    pub(crate) watched: RwSignal<Option<(String, String)>>,
    /// The last snapshot received, or `None` before the first one lands.
    pub(crate) peek: RwSignal<Option<WorkspaceTerm>>,
    /// The send bar's text buffer (typed into the session on submit).
    pub(crate) input: RwSignal<String>,
}

impl TermWatch {
    pub(crate) fn new() -> Self {
        Self {
            watched: RwSignal::new(None),
            peek: RwSignal::new(None),
            input: RwSignal::new(String::new()),
        }
    }

    /// Close the terminal view (stops the polling; the poll no-ops while `watched` is
    /// `None`). The pty session itself keeps running — closing the view never kills it.
    pub(crate) fn close(self) {
        self.watched.set(None);
        self.peek.set(None);
        self.input.set(String::new());
    }
}

/// The project detail page's hook editor: which hook script is open (`None` = closed) —
/// keyed by (project id, hook name) so save/reload always target the project the file was
/// read from — plus the edit buffer and its saved baseline. Rendered as its own panel next
/// to the Workspaces panel; a navigation builds a fresh (closed) one. `Copy` so it threads
/// into the view and async handlers.
#[derive(Clone, Copy)]
pub(crate) struct HookEditor {
    /// The open (project id, hook name), or `None` while the editor is closed.
    pub(crate) open: RwSignal<Option<(String, String)>>,
    /// The last-loaded/saved content — compared against `buffer` to detect edits.
    pub(crate) original: RwSignal<String>,
    /// The editable textarea buffer.
    pub(crate) buffer: RwSignal<String>,
    /// Whether a read/write is in flight (disables the editor's buttons).
    pub(crate) busy: RwSignal<bool>,
}

impl HookEditor {
    pub(crate) fn new() -> Self {
        Self {
            open: RwSignal::new(None),
            original: RwSignal::new(String::new()),
            buffer: RwSignal::new(String::new()),
            busy: RwSignal::new(false),
        }
    }

    /// Close the editor and drop its buffers.
    pub(crate) fn close(self) {
        self.open.set(None);
        self.original.set(String::new());
        self.buffer.set(String::new());
    }
}

/// The Agents page's live view: which agent's pty pane is being watched (`None` = closed), the
/// latest snapshot, and the send-bar input buffer. The shell polls a fresh peek every second
/// while open; leaving the page closes it. `Copy` so it threads into the poll closure and
/// handlers.
#[derive(Clone, Copy)]
pub(crate) struct AgentsWatch {
    /// The watched agent's name, or `None` while the live view is closed.
    pub(crate) name: RwSignal<Option<String>>,
    /// Which source the open conversation lives on — a paired node's petname, or `None` for this
    /// machine. Set whenever `name`/`run_id` are, by whichever rail row (or
    /// picker) opened them, and read by every fetch this view makes from here on: a poll, a reply, a
    /// stop, a delete. Never guessed from `state.session_nodes` — the rail may have several sources
    /// selected at once, and only the row that was actually clicked knows which one this
    /// conversation is.
    pub(crate) node: RwSignal<Option<String>>,
    /// Whether the watched agent is interactive (pty) — it then shows a live pane and a send bar.
    /// A headless agent shows its run history and a task composer instead.
    pub(crate) interactive: RwSignal<bool>,
    /// For a headless agent, the run whose log the view is showing (or `None` = none selected yet).
    pub(crate) run_id: RwSignal<Option<String>>,
    /// For a headless agent, its run history (newest first), refreshed by the poll.
    pub(crate) runs: RwSignal<Vec<AgentRunInfo>>,
    /// Whether the watched agent's runs are answerable conversations: the run detail shows a chat
    /// transcript + reply box rather than a plain log. This describes the agent's current backend
    /// and therefore the next run; a selected historical run has its own value below.
    pub(crate) answerable: RwSignal<bool>,
    /// The selected historical run's answerability. Kept separate from [`Self::answerable`] because
    /// an agent may have been repointed since this conversation opened. `None` before a row or its
    /// first snapshot supplies the per-run capability (and for responses from an older server).
    pub(crate) selected_answerable: RwSignal<Option<bool>>,
    /// The last snapshot received, or `None` before the first one lands.
    pub(crate) peek: RwSignal<Option<AgentPeek>>,
    /// The selected run's log tail, kept apart from `peek` so the inline viewer binds to a plain
    /// `String` signal and the poll only touches it when the log actually grew — the log follows
    /// (`tail -f`) without the whole panel re-rendering each second.
    pub(crate) log: RwSignal<String>,
    /// Text buffer: the send bar (pty) or the run composer's task (headless).
    pub(crate) input: RwSignal<String>,
    /// Text buffer for the chat reply box under a selected answerable conversation — kept apart
    /// from `input` (the new-conversation composer) so the two don't clobber each other.
    pub(crate) reply: RwSignal<String>,
    /// True while an answer to the open conversation's question is in flight, so the card cannot be
    /// sent twice by an impatient second click on a request that is already gone.
    pub(crate) answering: RwSignal<bool>,
    /// A context line prepended to every message this view sends (new run *and* reply). Empty in the
    /// normal app; the dashboard-agent embed sets it to "editing dashboard <id> …" so the one global
    /// `adi-agent` session always knows which dashboard it was opened from.
    pub(crate) context_prefix: RwSignal<String>,
    /// Where the *next* run started from this composer should begin, when the human wants one run
    /// somewhere other than the agent's usual home — a recon agent pointed at this target, a
    /// reviewer pointed at that checkout. Empty means "as the agent is defined", which is the
    /// normal case; it applies to the launch only, and the conversation then keeps that directory
    /// for its replies.
    pub(crate) run_dir: RwSignal<String>,
    /// What the *next* run started from this composer replaces in its agent's definition — a model,
    /// a permission mode. Sparse: a key is here only because somebody set it, since "leave it as the
    /// agent has it" and "set it to nothing" are different instructions (see `AgentRunOverrides`).
    ///
    /// Values are the strings the controls hold; they become typed arguments at send. Kept per agent
    /// in this browser's `localStorage` alongside `run_dir`, because pointing an agent at a target
    /// and turning its model up are the same act — this machine's standing way of running that agent
    /// — and re-typing it on every reload is how it stops being used.
    pub(crate) run_overrides: RwSignal<BTreeMap<String, String>>,
    /// Which of the agent's backends the *next* run started here begins on, by id — empty for "the
    /// first one it lists", which is nearly every launch. It rotates rather than truncates: starting
    /// third runs the third, then the first, then the second, so a run begun on a second choice
    /// still has everywhere else to fall when that one runs out.
    pub(crate) run_start_at: RwSignal<String>,
    /// Whether the composer's run-settings panel is open. Closed is the normal state: the settings
    /// are for the launch that is deliberately unlike the others, and every other launch should see
    /// a composer rather than a form.
    pub(crate) run_settings_open: RwSignal<bool>,
    /// The open conversation's token itemization: what its context went on, and what it sent twice.
    ///
    /// The one thing in this struct the poll never touches. Everything else here is refreshed each
    /// second because it is free once the peek has landed; this costs a tokenizer pass over the whole
    /// transcript, so it is fetched when a reader asks for it and then left alone.
    pub(crate) tokens: RwSignal<Option<AgentTokens>>,
    /// Which run the report in `tokens` is *of*. Opening another conversation must not leave the
    /// previous one's numbers on screen under a new title, and a report carries no such claim itself.
    pub(crate) tokens_of: RwSignal<Option<String>>,
    /// Whether a report is in flight, and what the last attempt failed with (empty when it didn't).
    pub(crate) tokens_busy: RwSignal<bool>,
    pub(crate) tokens_error: RwSignal<String>,
    /// Whether a hand-off to the reviewing agent is in flight. Not `_of`-stamped like the token
    /// report: a review produces no state to leave on screen — the reply is a place to go, and the
    /// screen has gone there by the time it matters.
    pub(crate) review_busy: RwSignal<bool>,
    /// The open conversation's goals — what it is for, open and closed alike.
    ///
    /// Fetched when a conversation is opened and after every write, not on the poll: a goal changes
    /// when somebody changes it, and the once-a-second snapshot has no reason to carry a list that
    /// is nearly always the same three rows.
    pub(crate) goals: RwSignal<Vec<AgentGoal>>,
    /// Which conversation the list in `goals` is *of*, for the reason `tokens_of` exists: opening
    /// another chat must not leave the last one's goals on screen under a new title.
    pub(crate) goals_of: RwSignal<Option<String>>,
    /// The goal input, and whether a goal write is in flight.
    pub(crate) goal_input: RwSignal<String>,
    pub(crate) goal_busy: RwSignal<bool>,
    /// Whether the goal editor is open. Closed is the normal state and it costs one line — most
    /// conversations never have a goal, and a permanently open text box for something rarely used
    /// takes more of the screen than the composer it sits above.
    pub(crate) goal_editor: RwSignal<bool>,
    /// The goal the open editor is rewording, or `None` when it is writing a new one.
    pub(crate) goal_editing: RwSignal<Option<String>>,
    /// Whether a "stop waiting" is in flight. The awaits themselves are not held here — they ride
    /// the conversation snapshot, so the bar is a view of the store and refreshes on the poll —
    /// but the click that drops one still has to say it was heard before the next one lands.
    pub(crate) await_busy: RwSignal<bool>,
    /// Images attached to the message the *new-conversation* composer is holding.
    ///
    /// Two trays for the same reason there are two text buffers: the box that starts a conversation
    /// and the box that answers in one are different messages, and a screenshot pasted into one must
    /// not turn up attached to the other.
    pub(crate) input_files: RwSignal<Vec<adi_ui::Attached>>,
    /// Images attached to the reply being typed into the open conversation.
    pub(crate) reply_files: RwSignal<Vec<adi_ui::Attached>>,
    /// How many of the newest turns this tab is watching — the transcript's window.
    ///
    /// Read **tracked** where the subscription is built, so widening it re-subscribes at the wider
    /// page and the earlier turns arrive at once rather than at the socket's next tick. Exactly how
    /// the sessions rail's own `state.rail_limit` works, and for the same reason.
    ///
    /// It starts at [`CHAT_PAGE`] and grows by it. It never shrinks while a conversation is open:
    /// a reader who asked for more history and then sent a message should not have it taken away.
    pub(crate) turn_limit: RwSignal<usize>,
    /// The calls behind the runs a reader has opened, by cache key (`run_cache_key` in
    /// `pages::agents::actions`).
    ///
    /// A folded run arrives as a header and nothing else; this is where what was fetched for it
    /// lives. The key carries the run's shape — its range, its count, its head's status — so a
    /// *settled* run is fetched exactly once ever, and one still being written is re-fetched only
    /// when it actually gains a call or answers one.
    pub(crate) steps: RwSignal<HashMap<String, Vec<AgentStep>>>,
    /// The run ids the reader has opened, so a run stays open through the rebuild that brings its
    /// calls. The `<details>` cannot hold this itself — it is destroyed and remade by that rebuild.
    pub(crate) open_runs: RwSignal<HashSet<String>>,
}

impl AgentsWatch {
    pub(crate) fn new() -> Self {
        Self {
            name: RwSignal::new(None),
            node: RwSignal::new(None),
            interactive: RwSignal::new(false),
            run_id: RwSignal::new(None),
            runs: RwSignal::new(Vec::new()),
            answerable: RwSignal::new(false),
            selected_answerable: RwSignal::new(None),
            peek: RwSignal::new(None),
            log: RwSignal::new(String::new()),
            input: RwSignal::new(String::new()),
            reply: RwSignal::new(String::new()),
            answering: RwSignal::new(false),
            context_prefix: RwSignal::new(String::new()),
            run_dir: RwSignal::new(String::new()),
            run_overrides: RwSignal::new(BTreeMap::new()),
            run_start_at: RwSignal::new(String::new()),
            run_settings_open: RwSignal::new(false),
            tokens: RwSignal::new(None),
            tokens_of: RwSignal::new(None),
            tokens_busy: RwSignal::new(false),
            tokens_error: RwSignal::new(String::new()),
            review_busy: RwSignal::new(false),
            goals: RwSignal::new(Vec::new()),
            goals_of: RwSignal::new(None),
            goal_input: RwSignal::new(String::new()),
            goal_busy: RwSignal::new(false),
            goal_editor: RwSignal::new(false),
            goal_editing: RwSignal::new(None),
            await_busy: RwSignal::new(false),
            input_files: RwSignal::new(Vec::new()),
            reply_files: RwSignal::new(Vec::new()),
            turn_limit: RwSignal::new(CHAT_PAGE),
            steps: RwSignal::new(HashMap::new()),
            open_runs: RwSignal::new(HashSet::new()),
        }
    }

    /// Forget everything that belongs to *this* conversation's transcript, for a view about to show
    /// another one.
    ///
    /// Called wherever the open conversation changes. A window widened to read one chat's history,
    /// the calls fetched inside it, and the runs left open in it all describe that chat and nothing
    /// else — carried over, they would show the next conversation opened at page four with somebody
    /// else's tool calls in it.
    pub(crate) fn reset_transcript(self) {
        self.turn_limit.set(CHAT_PAGE);
        self.steps.update(HashMap::clear);
        self.open_runs.update(HashSet::clear);
    }

    /// Close the live view (stops the polling; `poll_watch` no-ops while `name` is `None`).
    pub(crate) fn close(self) {
        self.name.set(None);
        self.node.set(None);
        self.interactive.set(false);
        self.run_id.set(None);
        self.runs.set(Vec::new());
        self.answerable.set(false);
        self.selected_answerable.set(None);
        self.peek.set(None);
        self.log.set(String::new());
        self.input.set(String::new());
        self.reply.set(String::new());
        self.context_prefix.set(String::new());
        self.tokens.set(None);
        self.tokens_of.set(None);
        self.tokens_busy.set(false);
        self.tokens_error.set(String::new());
        self.review_busy.set(false);
        self.goals.set(Vec::new());
        self.goals_of.set(None);
        self.goal_input.set(String::new());
        self.goal_busy.set(false);
        self.goal_editor.set(false);
        self.goal_editing.set(None);
        self.await_busy.set(false);
        self.input_files.set(Vec::new());
        self.reply_files.set(Vec::new());
        self.reset_transcript();
        // The settings themselves are not cleared — they belong to the agent, and are restored from
        // this browser next time it is picked. Only the panel closes: a form left standing over a
        // view that has gone is a form about nothing.
        self.run_settings_open.set(false);
    }
}

/// The reserve form's local signals; `Copy` so it threads into the page view and handlers.
#[derive(Clone, Copy)]
pub(crate) struct Form {
    pub(crate) svc: RwSignal<String>,
    pub(crate) key: RwSignal<String>,
    pub(crate) reserving: RwSignal<bool>,
    pub(crate) reserved: RwSignal<String>,
}

/// The Mesh page's local signals: the three add-forms' inputs, a shared busy flag, and node
/// refs to the id/ticket fields so the Copy buttons can select their text. `Copy` so it
/// threads into the page view and handlers.
#[derive(Clone, Copy)]
pub(crate) struct MeshForm {
    pub(crate) allow_port: RwSignal<String>,
    pub(crate) peer: RwSignal<String>,
    pub(crate) fwd_listen: RwSignal<String>,
    pub(crate) fwd_peer: RwSignal<String>,
    pub(crate) fwd_port: RwSignal<String>,
    pub(crate) busy: RwSignal<bool>,
    pub(crate) id_ref: NodeRef<leptos::html::Input>,
    pub(crate) ticket_ref: NodeRef<leptos::html::Input>,
}

/// The Fleet page's local signals: the grant form's node picker and grant text, the instructions
/// form's own node picker and text, the pairing invite on screen, plus a shared busy flag.
/// Renaming and unpairing are row actions rather than form fields — they name their node by the
/// row you clicked — so nothing here holds a petname of its own for those two. `Copy`, so it
/// threads into the page view and its handlers.
#[derive(Clone, Copy)]
pub(crate) struct FleetForm {
    /// Which node the grant lands on (a petname, empty until picked).
    pub(crate) grant_node: RwSignal<String>,
    /// The grant in its string form: `http:*`, `http:nosh`, `tcp:127.0.0.1:22`, `ctl:read`.
    pub(crate) grant: RwSignal<String>,
    /// Which node the standing agent instructions form edits (a petname, empty until picked) —
    /// its own signal rather than [`grant_node`](Self::grant_node), because picking a node for one
    /// form has no business moving what the other is doing.
    pub(crate) instructions_node: RwSignal<String>,
    /// The instructions text being edited, pre-filled from the picked node's current value —
    /// see `pages::fleet`'s node-picker `on:change`.
    pub(crate) instructions: RwSignal<String>,
    pub(crate) busy: RwSignal<bool>,
    /// The invite being shown, or `None` when none is. A bearer token until it is spent, so it
    /// lives here for exactly as long as it is on the screen — [`clear_invite`](Self::clear_invite)
    /// takes it away when the page is left, and the page itself drops it once it expires.
    pub(crate) invite: RwSignal<Option<adi_webapp_api::types::FleetInvite>>,
    /// When that invite dies, in `Date.now()` milliseconds on *this* browser's clock, captured
    /// from `ttl_secs` as the answer landed. Counting down to the server's absolute `expires`
    /// instead would show a live token as dead on a machine whose clock runs a little ahead —
    /// this panel is reachable over the mesh, so the two clocks need not be the same one.
    pub(crate) invite_until: RwSignal<f64>,
    /// Whether an invite is being minted, kept apart from [`busy`](Self::busy) so the grant form
    /// is not disabled by a click on the pairing button.
    pub(crate) minting: RwSignal<bool>,
    /// An invite minted *elsewhere*, pasted here to be spent — the other direction of
    /// pairing. Cleared the moment it is accepted: a token that has been spent is a token no screen
    /// should still be holding.
    pub(crate) join_token: RwSignal<String>,
    /// Whether that invite is being spent. Its own flag, like [`minting`](Self::minting), because
    /// the handshake dials another machine — seconds, not a local round-trip — and nothing else on
    /// the page should be disabled for the length of it.
    pub(crate) joining: RwSignal<bool>,
    /// What the last spent invite bought, and the **only copy of that password there will ever
    /// be** — both machines keep a salted verifier and neither keeps the plaintext. So it is held
    /// exactly as long as the screen showing it: [`clear_pairing`](Self::clear_pairing) takes it
    /// away with the invite when the page is left.
    pub(crate) joined: RwSignal<Option<adi_webapp_api::types::FleetJoined>>,
    /// Whether to grant the viewer back what it granted us (ADI-MONO-171 G4) — on by default,
    /// matching pairing's ordinary mutual grant.
    pub(crate) grant_back: RwSignal<bool>,
}

impl FleetForm {
    pub(crate) fn new() -> Self {
        Self {
            grant_node: RwSignal::new(String::new()),
            grant: RwSignal::new(String::new()),
            instructions_node: RwSignal::new(String::new()),
            instructions: RwSignal::new(String::new()),
            busy: RwSignal::new(false),
            invite: RwSignal::new(None),
            invite_until: RwSignal::new(0.0),
            minting: RwSignal::new(false),
            join_token: RwSignal::new(String::new()),
            joining: RwSignal::new(false),
            joined: RwSignal::new(None),
            grant_back: RwSignal::new(true),
        }
    }

    /// Forget the invite on screen — called when leaving the page, so a live pairing token never
    /// lingers in memory across a navigation. The same rule [`SecretsForm::clear_revealed`] keeps
    /// for a revealed secret, and for the same reason: it is a credential, and the screen showing
    /// it is the only place it was ever meant to be.
    pub(crate) fn clear_invite(self) {
        self.invite.set(None);
        self.invite_until.set(0.0);
    }

    /// Forget every credential this page has held: the invite it minted, the one it was given to
    /// spend, and the password the spending bought. Called when leaving the page, because all
    /// three are bearer secrets and none of them has a reason to outlive the screen — the same
    /// rule [`clear_invite`](Self::clear_invite) keeps, applied to the direction that dials.
    pub(crate) fn clear_pairing(self) {
        self.clear_invite();
        self.join_token.set(String::new());
        self.joined.set(None);
    }
}

/// The LLM backends page's editor: one backend being written, field by field, plus the busy flag
/// the two forms on that page share.
///
/// There is one editor and not one per row, for the reason [`FleetUnlock`] gives below: only one
/// backend can be edited at a time, so a login typed for `anthropic` can never be saved onto
/// `codex` because a poll re-rendered the table underneath it. [`edit`](Self::edit) is what fills
/// it, and it fills *every* field — a save states the whole object, so a field left over from the
/// last backend would be silently written onto this one.
///
/// `Copy`, so it threads into the page view and its handlers like every other form here.
#[derive(Clone, Copy)]
pub(crate) struct LlmBackendsForm {
    /// The id of the backend being edited, or empty when the form is writing a new one. It is also
    /// what makes a save a **rename**: `editing` and [`id`](Self::id) differing says the definition
    /// moves and every agent row naming the old id follows it.
    pub(crate) editing: RwSignal<String>,
    pub(crate) id: RwSignal<String>,
    pub(crate) label: RwSignal<String>,
    /// `"single"` (the default) or `"group"`. The runtime, login, model, dials and the two blocks
    /// about running out all belong to `"single"` only; a `"group"` carries [`members`](Self::members)
    /// in their place.
    pub(crate) kind: RwSignal<String>,
    /// Only for `kind` `"group"`: the ordered backend ids it tries, best first.
    pub(crate) members: RwSignal<Vec<String>>,
    pub(crate) runtime: RwSignal<String>,
    pub(crate) model: RwSignal<String>,
    /// The context window in tokens, as typed. Text rather than a number so an empty field can mean
    /// "unstated" — which is a real answer here, and the one that warns about nothing.
    pub(crate) context_tokens: RwSignal<String>,
    /// The login, in its four spellings — a CLI settings file, or provider + base URL + key
    /// variable. What a backend shares with another backend, and never overridden by an agent row.
    pub(crate) settings: RwSignal<String>,
    pub(crate) provider: RwSignal<String>,
    pub(crate) base_url: RwSignal<String>,
    pub(crate) api_key_env: RwSignal<String>,
    /// The dials the runtime declares a control for, by name, as typed. Text rather than JSON
    /// values because a half-typed number (`0.`) is a normal state for a form to be in; the save
    /// converts each one by the kind its field declares.
    pub(crate) dials: RwSignal<BTreeMap<String, String>>,
    /// Every other dial — one whose value is not a single word or number, or whose name no runtime
    /// declares — as a JSON object. The escape hatch, so a hand-written backend opened here and
    /// saved again comes back with everything it arrived with.
    pub(crate) extra_dials: RwSignal<String>,
    /// How this backend says "I am out", in the order the rules are tried — the first match decides.
    pub(crate) rules: RwSignal<Vec<LimitRuleDto>>,
    /// Whether the background prober may ask this backend whether it is back. Off leaves its holds
    /// to expire on their own deadline, which is the only option for a backend that cannot be
    /// asked cheaply.
    pub(crate) probe_on: RwSignal<bool>,
    pub(crate) probe_model: RwSignal<String>,
    pub(crate) probe_prompt: RwSignal<String>,
    pub(crate) busy: RwSignal<bool>,
    /// Whether a **Test** is in flight — a real, billed request through this backend, run on the
    /// form as it currently stands. Separate from [`busy`](Self::busy): saving and testing are two
    /// different requests, and a save must not wait on a test that happens to be running.
    pub(crate) testing: RwSignal<bool>,
    /// What the last test found, or `None` before one has run — cleared on every edit and every
    /// clear, since a verdict about a backend that has since changed under it would be a stale
    /// claim rather than a fact.
    pub(crate) test_result: RwSignal<Option<TestResultDto>>,
}

impl LlmBackendsForm {
    pub(crate) fn new() -> Self {
        Self {
            editing: RwSignal::new(String::new()),
            id: RwSignal::new(String::new()),
            label: RwSignal::new(String::new()),
            kind: RwSignal::new("single".to_string()),
            members: RwSignal::new(Vec::new()),
            runtime: RwSignal::new(String::new()),
            model: RwSignal::new(String::new()),
            context_tokens: RwSignal::new(String::new()),
            settings: RwSignal::new(String::new()),
            provider: RwSignal::new(String::new()),
            base_url: RwSignal::new(String::new()),
            api_key_env: RwSignal::new(String::new()),
            dials: RwSignal::new(BTreeMap::new()),
            extra_dials: RwSignal::new(String::new()),
            rules: RwSignal::new(Vec::new()),
            probe_on: RwSignal::new(false),
            probe_model: RwSignal::new(String::new()),
            probe_prompt: RwSignal::new(String::new()),
            busy: RwSignal::new(false),
            testing: RwSignal::new(false),
            test_result: RwSignal::new(None),
        }
    }

    /// Empty the form back to "writing a new backend". Every field, including the ones the next
    /// backend may not use — see the note on the struct.
    pub(crate) fn clear(self) {
        self.editing.set(String::new());
        self.id.set(String::new());
        self.label.set(String::new());
        self.kind.set("single".to_string());
        self.members.set(Vec::new());
        self.runtime.set(String::new());
        self.model.set(String::new());
        self.context_tokens.set(String::new());
        self.settings.set(String::new());
        self.provider.set(String::new());
        self.base_url.set(String::new());
        self.api_key_env.set(String::new());
        self.dials.set(BTreeMap::new());
        self.extra_dials.set(String::new());
        self.rules.set(Vec::new());
        self.probe_on.set(false);
        self.probe_model.set(String::new());
        self.probe_prompt.set(String::new());
        self.test_result.set(None);
    }

    /// Load one backend into the editor. The computed halves of the DTO — the credential, the live
    /// hold, who uses it — are deliberately not read: they are facts about the backend, not fields
    /// of it, and a save has nothing to say about any of them.
    ///
    /// `declared` is every dial name the form schema knows a control for, whichever runtime it
    /// belongs to. A dial in it lands in [`dials`](Self::dials) and is saved back with that field's
    /// own type; anything else goes to [`extra_dials`](Self::extra_dials) as JSON, where it keeps
    /// the type it arrived with. The schema, not the value, decides — so a dial is never retyped by
    /// a round trip through this form.
    pub(crate) fn edit(self, backend: &LlmBackendDto, declared: &BTreeSet<String>) {
        self.test_result.set(None);
        self.editing.set(backend.id.clone());
        self.id.set(backend.id.clone());
        self.label.set(backend.label.clone());
        self.kind.set(if backend.kind.is_empty() {
            "single".to_string()
        } else {
            backend.kind.clone()
        });
        self.members.set(backend.members.clone());
        self.runtime.set(backend.runtime.clone());
        self.model.set(backend.model.clone());
        self.context_tokens.set(match backend.context_tokens {
            0 => String::new(),
            n => n.to_string(),
        });
        self.settings.set(backend.settings.clone());
        self.provider.set(backend.provider.clone());
        self.base_url.set(backend.base_url.clone());
        self.api_key_env.set(backend.api_key_env.clone());
        let (dials, extra) = split_dials(&backend.params, declared);
        self.dials.set(dials);
        self.extra_dials.set(extra);
        self.rules.set(backend.limit_rules.clone());
        self.probe_on.set(backend.probe.is_some());
        self.probe_model.set(
            backend
                .probe
                .as_ref()
                .and_then(|p| p.model.clone())
                .unwrap_or_default(),
        );
        self.probe_prompt.set(
            backend
                .probe
                .as_ref()
                .map(|p| p.prompt.clone())
                .unwrap_or_default(),
        );
    }
}

/// Everything the Workflows page holds that isn't on the server — page-local, like
/// [`EmbeddingsConsole`] beside it: no live-channel subscription for `/api/workflows*`, so it is
/// fetched once when the page opens rather than polled into the shell state.
///
/// `Copy`, for the same reason every other console here is: it threads into the page view and
/// its handlers as cheaply as a few `RwSignal`s.
#[derive(Clone, Copy)]
pub(crate) struct WorkflowsConsole {
    /// The discovered workflows, or `None` before the first load.
    pub(crate) workflows: RwSignal<Option<WorkflowsState>>,
    pub(crate) error: RwSignal<Option<String>>,
    /// The workflow id whose own page ([`Route::WorkflowDetail`]) is open — empty when on the
    /// list. Set by [`Self::open`] (a row click), and by the shell's routing on a deep link,
    /// reload or Back/Forward — the way `State::current_agent` is for the agent editor.
    pub(crate) selected: RwSignal<String>,
    /// Which tab of that page is showing. Lives beside `selected` rather than being derived from
    /// the URL on every read, since nothing here re-parses `?tab=` reactively — see
    /// [`crate::routing::WorkflowTab`].
    pub(crate) tab: RwSignal<WorkflowTab>,
    /// The "run manually" box's raw JSON input text. Reseeded from the open workflow's own input
    /// schema when [`Self::selected`] changes to a workflow it hasn't been seeded for yet (see
    /// [`Self::seeded_for`]) — kept across tab switches and re-renders after that, so editing it
    /// and then checking the Code tab doesn't lose the draft.
    pub(crate) run_input: RwSignal<String>,
    /// The id [`Self::run_input`] was last seeded for — `""` for never. Compared against
    /// `selected` rather than reseeding unconditionally, so a schema landing late (the list load
    /// racing the page open) seeds exactly once and an edit already in progress is never clobbered
    /// by the same workflow's schema arriving a second time.
    pub(crate) seeded_for: RwSignal<String>,
    pub(crate) busy: RwSignal<bool>,
    /// The selected workflow's runs, or `None` before the first load for it.
    pub(crate) runs: RwSignal<Option<RunsState>>,
    /// The run key currently expanded into its own timeline (Runs tab) or just started (Run
    /// manually tab) — empty for none.
    pub(crate) selected_run: RwSignal<String>,
    pub(crate) run_detail: RwSignal<Option<RunDetailDto>>,
    /// The selected workflow's own TypeScript source, read through the store browser's
    /// `/api/fs/read` — `None` before the first load for it (or while a fresh one is in flight).
    pub(crate) source: RwSignal<Option<String>>,
    /// The same content, mirrored into its own buffer for [`adi_ui::CodeEditor`]'s two-way (but
    /// `readonly`) binding — [`Self::source`] stays the tri-state signal (`None` while loading, so
    /// a failed read never gets confused with an empty file).
    pub(crate) source_buffer: RwSignal<String>,
    /// Why the source read failed, kept separate from [`Self::error`] so a source read failing
    /// (a file deleted out from under the list, say) doesn't blank the list or the runs below it.
    pub(crate) source_error: RwSignal<Option<String>>,
}

impl WorkflowsConsole {
    pub(crate) fn new() -> Self {
        Self {
            workflows: RwSignal::new(None),
            error: RwSignal::new(None),
            selected: RwSignal::new(String::new()),
            tab: RwSignal::new(WorkflowTab::Input),
            run_input: RwSignal::new(String::new()),
            seeded_for: RwSignal::new(String::new()),
            busy: RwSignal::new(false),
            runs: RwSignal::new(None),
            selected_run: RwSignal::new(String::new()),
            run_detail: RwSignal::new(None),
            source: RwSignal::new(None),
            source_buffer: RwSignal::new(String::new()),
            source_error: RwSignal::new(None),
        }
    }

    /// Open `id`'s own page on `tab` — a row click on the list (global or a project's panel).
    /// Resets everything scoped to whichever workflow was open before, the same way navigating
    /// from one agent's editor to another's would.
    pub(crate) fn open(self, id: &str, tab: WorkflowTab) {
        self.selected.set(id.to_string());
        self.tab.set(tab);
        self.runs.set(None);
        self.source.set(None);
        self.source_buffer.set(String::new());
        self.source_error.set(None);
        self.close_run();
    }

    /// Expand `run_key`'s own timeline (or collapse it back if it is already the one open) — the
    /// Runs tab's row click.
    pub(crate) fn toggle_run(self, run_key: &str) {
        if self.selected_run.get_untracked() == run_key {
            self.close_run();
        } else {
            self.selected_run.set(run_key.to_string());
            self.run_detail.set(None);
        }
    }

    pub(crate) fn close_run(self) {
        self.selected_run.set(String::new());
        self.run_detail.set(None);
    }
}

/// Everything the Embeddings page holds that isn't on the server: the registry snapshot and the
/// whole-object editor. Page-local, like [`KnowledgeConsole`]: nothing on this page is watched over
/// the live channel (`adi-app/src/live.rs`'s own note on `/api/embeddings/backends` says why — no
/// prober, no hold, nothing outside the panel moves it), so it is fetched once when the page opens
/// rather than polled into the shell state every four seconds.
///
/// `Copy`, like [`LlmBackendsForm`] beside it, and for the same reason: it threads into the page
/// view and its handlers as cheaply as the rest of this module.
#[derive(Clone, Copy)]
pub(crate) struct EmbeddingsConsole {
    /// The registry, plus each consumer's assignment — or `None` before the first load.
    pub(crate) backends: RwSignal<Option<EmbeddingBackendsDto>>,
    /// Why the last load failed, kept beside the page rather than in the shared flash: a load
    /// failure is about this page and nothing else, the same reasoning [`KnowledgeConsole::error`]
    /// follows.
    pub(crate) error: RwSignal<Option<String>>,
    /// The id of the backend being edited, or empty when the form is writing a new one.
    pub(crate) editing: RwSignal<String>,
    pub(crate) id: RwSignal<String>,
    pub(crate) label: RwSignal<String>,
    pub(crate) runtime: RwSignal<String>,
    /// Ignored on save for `candle`/`hash`, which take neither this nor [`dimensions`](Self::dimensions)
    /// from configuration — see `adi_embeddings::Runtime::fixed_model`.
    pub(crate) model: RwSignal<String>,
    /// As typed, so an empty field is a real state ("not entered yet") rather than a false `0`.
    pub(crate) dimensions: RwSignal<String>,
    pub(crate) base_url: RwSignal<String>,
    pub(crate) api_key_env: RwSignal<String>,
    /// Other backend ids to fail over to, comma-separated as typed — only ever accepted between
    /// backends declaring the same model and width; the registry refuses anything else.
    pub(crate) fallbacks: RwSignal<String>,
    pub(crate) busy: RwSignal<bool>,
    /// Whether a **Test** is in flight — see [`LlmBackendsForm::testing`] for why it is its own
    /// signal rather than reusing [`busy`](Self::busy).
    pub(crate) testing: RwSignal<bool>,
    /// What the last test found, or `None` before one has run — cleared on every edit and every
    /// clear, the same as [`LlmBackendsForm::test_result`].
    pub(crate) test_result: RwSignal<Option<TestResultDto>>,
}

impl EmbeddingsConsole {
    pub(crate) fn new() -> Self {
        Self {
            backends: RwSignal::new(None),
            error: RwSignal::new(None),
            editing: RwSignal::new(String::new()),
            id: RwSignal::new(String::new()),
            label: RwSignal::new(String::new()),
            runtime: RwSignal::new(String::new()),
            model: RwSignal::new(String::new()),
            dimensions: RwSignal::new(String::new()),
            base_url: RwSignal::new(String::new()),
            api_key_env: RwSignal::new(String::new()),
            fallbacks: RwSignal::new(String::new()),
            busy: RwSignal::new(false),
            testing: RwSignal::new(false),
            test_result: RwSignal::new(None),
        }
    }

    /// Empty the form back to "writing a new backend".
    pub(crate) fn clear(self) {
        self.editing.set(String::new());
        self.id.set(String::new());
        self.label.set(String::new());
        self.runtime.set(String::new());
        self.model.set(String::new());
        self.dimensions.set(String::new());
        self.base_url.set(String::new());
        self.api_key_env.set(String::new());
        self.fallbacks.set(String::new());
        self.test_result.set(None);
    }

    /// Load one backend into the editor. The computed halves of the DTO — whether it is available,
    /// which consumers use it — are deliberately not read: they are facts about the backend, not
    /// fields of it, and a save has nothing to say about either.
    pub(crate) fn edit(self, backend: &EmbeddingBackendDto) {
        self.test_result.set(None);
        self.editing.set(backend.id.clone());
        self.id.set(backend.id.clone());
        self.label.set(backend.label.clone());
        self.runtime.set(backend.runtime.clone());
        self.model.set(backend.model.clone());
        self.dimensions.set(match backend.dimensions {
            0 => String::new(),
            n => n.to_string(),
        });
        self.base_url.set(backend.base_url.clone());
        self.api_key_env.set(backend.api_key_env.clone());
        self.fallbacks.set(backend.fallbacks.join(", "));
    }
}

/// Everything the Channels page holds that isn't on the server: the connection list, the
/// router-connection status pill's own data, and the Connect dialog's form.
/// Page-local, like [`EmbeddingsConsole`] beside it and for the same reason — nothing here
/// rides the shell's 4s poll, so it is fetched once when the page opens.
///
/// `Copy`, like every other per-page console in this module.
#[derive(Clone, Copy)]
pub(crate) struct ChannelsConsole {
    pub(crate) connections: RwSignal<Option<ChannelsState>>,
    /// Whether each provider's socket to the router is actually open right now
    /// (`GET /api/channels/status`) — the router-connection pill on each card.
    pub(crate) status: RwSignal<BTreeMap<String, bool>>,
    pub(crate) agents: RwSignal<Option<AgentsState>>,
    pub(crate) error: RwSignal<Option<String>>,

    /// Which service's Connect dialog is open — a provider id, or empty for none. The one
    /// signal that opens a card's dialog; see `pages::channels`'s own note on why this (and not
    /// one `RwSignal<bool>` per card) is what's threaded through.
    pub(crate) connect_provider: RwSignal<String>,
    pub(crate) connect_agent: RwSignal<String>,
    /// `false` (the default, "only me") or `true` ("anyone in this chat/workspace").
    pub(crate) connect_open_allowlist: RwSignal<bool>,
    pub(crate) connect_busy: RwSignal<bool>,
    /// Set once `connect` has actually registered the connection — the dialog's second phase
    /// (the install/link URL, and waiting for `linked`) renders only once this is `Some`.
    pub(crate) connect_result: RwSignal<Option<ChannelConnected>>,
    pub(crate) connect_linked: RwSignal<bool>,

    /// The connection whose target is being edited inline ("Change agent"), or empty for none.
    pub(crate) editing_route: RwSignal<String>,
    pub(crate) route_agent: RwSignal<String>,

    /// The connection whose allowlist is being edited inline ("Who may talk"), or empty for none.
    pub(crate) editing_allow: RwSignal<String>,
    /// `"owner_only"` · `"open"` · `"list"`.
    pub(crate) allow_mode: RwSignal<String>,
    /// Comma-separated sender ids, only read when [`allow_mode`](Self::allow_mode) is `"list"`.
    pub(crate) allow_senders: RwSignal<String>,
}

impl ChannelsConsole {
    pub(crate) fn new() -> Self {
        Self {
            connections: RwSignal::new(None),
            status: RwSignal::new(BTreeMap::new()),
            agents: RwSignal::new(None),
            error: RwSignal::new(None),
            connect_provider: RwSignal::new(String::new()),
            connect_agent: RwSignal::new(String::new()),
            connect_open_allowlist: RwSignal::new(false),
            connect_busy: RwSignal::new(false),
            connect_result: RwSignal::new(None),
            connect_linked: RwSignal::new(false),
            editing_route: RwSignal::new(String::new()),
            route_agent: RwSignal::new(String::new()),
            editing_allow: RwSignal::new(String::new()),
            allow_mode: RwSignal::new(String::new()),
            allow_senders: RwSignal::new(String::new()),
        }
    }

    /// Open `provider`'s Connect dialog, blank — called by the card's own Connect button.
    pub(crate) fn open_connect(self, provider: &str) {
        self.connect_provider.set(provider.to_string());
        self.connect_agent.set(String::new());
        self.connect_open_allowlist.set(false);
        self.connect_result.set(None);
        self.connect_linked.set(false);
    }

    /// Close the Connect dialog, wherever it was — the scrim, Escape, the × or a submit that
    /// finished. The connection itself (if one was made) is never undone by closing this; only
    /// the dialog's own transient state goes.
    pub(crate) fn close_connect(self) {
        self.connect_provider.set(String::new());
        self.connect_agent.set(String::new());
        self.connect_open_allowlist.set(false);
        self.connect_result.set(None);
        self.connect_linked.set(false);
    }

    /// Open the inline "Change agent" editor for `connection`, pre-filled with its current
    /// target when that target is an agent (the only kind this build dispatches to).
    pub(crate) fn start_edit_route(self, connection: &ChannelConnectionDto) {
        self.editing_route.set(connection.id.clone());
        self.route_agent.set(match &connection.target {
            ChannelTargetDto::Agent { agent } => agent.clone(),
            ChannelTargetDto::Trigger { .. } | ChannelTargetDto::AppRoute { .. } => String::new(),
        });
    }

    pub(crate) fn cancel_edit_route(self) {
        self.editing_route.set(String::new());
    }

    /// Open the inline "Who may talk" editor for `connection`, pre-filled from its current
    /// allowlist.
    pub(crate) fn start_edit_allow(self, connection: &ChannelConnectionDto) {
        self.editing_allow.set(connection.id.clone());
        match &connection.allowlist {
            ChannelAllowlistDto::OwnerOnly => {
                self.allow_mode.set("owner_only".to_string());
                self.allow_senders.set(String::new());
            }
            ChannelAllowlistDto::Open => {
                self.allow_mode.set("open".to_string());
                self.allow_senders.set(String::new());
            }
            ChannelAllowlistDto::List { sender_ids } => {
                self.allow_mode.set("list".to_string());
                self.allow_senders.set(sender_ids.join(", "));
            }
        }
    }

    pub(crate) fn cancel_edit_allow(self) {
        self.editing_allow.set(String::new());
    }
}

/// Split a backend's dials into the ones the form has a control for and the ones it does not.
///
/// A dial gets a control when the schema declares its name *and* its value is a single word or
/// number — the two things a text box can hold without losing anything. Everything else is left as
/// JSON, indented, so it can still be read and edited; an empty remainder is an empty buffer rather
/// than `{}`, so a backend with nothing unusual opens on an empty box rather than on braces to
/// delete.
fn split_dials(
    params: &BTreeMap<String, serde_json::Value>,
    declared: &BTreeSet<String>,
) -> (BTreeMap<String, String>, String) {
    let mut dials = BTreeMap::new();
    let mut extra = serde_json::Map::new();
    for (name, value) in params {
        match scalar_text(value) {
            Some(text) if declared.contains(name) => {
                dials.insert(name.clone(), text);
            }
            _ => {
                extra.insert(name.clone(), value.clone());
            }
        }
    }
    let extra = if extra.is_empty() {
        String::new()
    } else {
        serde_json::to_string_pretty(&extra).unwrap_or_default()
    };
    (dials, extra)
}

/// One dial value as a form control would show it, or `None` for a value no control can hold —
/// an object, an array, or a null.
fn scalar_text(value: &serde_json::Value) -> Option<String> {
    match value {
        serde_json::Value::String(s) => Some(s.clone()),
        serde_json::Value::Number(n) => Some(n.to_string()),
        serde_json::Value::Bool(b) => Some(b.to_string()),
        _ => None,
    }
}

/// The dashboards rail's unlock form: the one node whose password is being typed, and what has
/// been typed into it.
///
/// One form and not one per node, deliberately — only one can be open at a time, so a password
/// typed for `laptop-b` can never be submitted against `studio` because the rail re-rendered under
/// it. Clearing [`node`](Self::node) is what closes the form, and it takes the password with it:
/// nothing typed here outlives the row it was typed into.
#[derive(Clone, Copy)]
pub(crate) struct FleetUnlock {
    /// The petname whose form is open, or empty when none is.
    pub(crate) node: RwSignal<String>,
    pub(crate) password: RwSignal<String>,
    pub(crate) busy: RwSignal<bool>,
    /// What the node said when it refused, shown under the form. `None` until it has.
    pub(crate) error: RwSignal<Option<String>>,
}

impl FleetUnlock {
    pub(crate) fn new() -> Self {
        Self {
            node: RwSignal::new(String::new()),
            password: RwSignal::new(String::new()),
            busy: RwSignal::new(false),
            error: RwSignal::new(None),
        }
    }

    /// Open the form on `node`, from a clean slate: the previous node's password and refusal must
    /// never carry over into this one.
    pub(crate) fn open(self, node: &str) {
        self.node.set(node.to_string());
        self.password.set(String::new());
        self.error.set(None);
    }

    /// Close it, dropping what was typed — in particular the password, which has no reason to
    /// outlive the form.
    pub(crate) fn close(self) {
        self.node.set(String::new());
        self.password.set(String::new());
        self.error.set(None);
    }
}

/// Backend liveness as shown by the status pill.
#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum Status {
    Connecting,
    Online,
    Down,
}

impl Status {
    /// The `data-state` value the CSS keys the LED colour off.
    pub(crate) fn data(self) -> &'static str {
        match self {
            Status::Connecting => "unknown",
            Status::Online => "online",
            Status::Down => "down",
        }
    }

    pub(crate) fn label(self) -> &'static str {
        match self {
            Status::Connecting => "connecting…",
            Status::Online => "online",
            Status::Down => "offline",
        }
    }
}

/// The simulator's own state: which run is open, what has been staged into the turn that is still
/// open, and the flags taken while reading.
///
/// Deliberately apart from [`AgentsWatch`]. That view watches a run somebody else is doing; this one
/// *is* the run. Sharing a struct would mean one poll clobbering the other's idea of which run is on
/// screen, and the two are never the same run.
#[derive(Clone, Copy)]
pub(crate) struct Simulate {
    /// The agent being simulated, or `None` while the simulator is closed.
    pub(crate) name: RwSignal<Option<String>>,
    /// The run as the server last reported it — the composed prompt, its split, its tools, its
    /// turns. `None` between opening the simulator and the run existing.
    pub(crate) run: RwSignal<Option<AgentSimState>>,
    /// The declared tools, with a signal-backed field per parameter. Rebuilt on every landing, so a
    /// call that has been made does not leave its arguments sitting in the form.
    pub(crate) tools: RwSignal<Vec<ToolDecl>>,
    /// What has been emitted into the open turn. Held here rather than server-side because nothing
    /// has happened yet: a staged block is a thing a person may still drop.
    pub(crate) blocks: RwSignal<Vec<Block>>,
    /// Passages marked while reading, each with its note. These are the point of the feature.
    pub(crate) flags: RwSignal<Vec<Flag>>,
    /// A request is in flight — a turn executing, or a reply being sent.
    pub(crate) busy: RwSignal<bool>,
}

impl Simulate {
    pub(crate) fn new() -> Self {
        Self {
            name: RwSignal::new(None),
            run: RwSignal::new(None),
            tools: RwSignal::new(Vec::new()),
            blocks: RwSignal::new(Vec::new()),
            flags: RwSignal::new(Vec::new()),
            busy: RwSignal::new(false),
        }
    }
}

/// Why the last action failed — one line, and nothing else.
///
/// **A flash is a failure, on purpose. There is no success and no note.** A mutation that worked
/// is reported by the screen changing — the row appears, the list reorders, the live view opens —
/// so a line repeating it is noise above the very thing it is describing. The neutral `note` went
/// the same way: an outcome worth a sentence is worth putting where the reader is already looking,
/// not in the line a failure uses.
///
/// That the line means one thing is what lets it be unconditionally red, and what lets
/// [`crate::ui::flash_view`] hang a dismiss off it — closing a failure you have read loses
/// nothing, where closing a mixed channel would.
#[derive(Clone)]
pub(crate) struct Flash {
    pub(crate) msg: String,
}

impl Flash {
    pub(crate) fn err(msg: String) -> Self {
        Self { msg }
    }
}

/// Write `value` into `sig` only when it differs from what's already there. The 4s poll re-fetches
/// every page's data and, without this, re-set each signal unconditionally — notifying subscribers
/// and tearing down their DOM every tick even when nothing changed, which dropped input focus and
/// reset scroll offsets mid-interaction. Gating on real change keeps a settled page's reactive graph
/// perfectly still between polls; only genuinely new data re-renders. Reads untracked so `load`
/// itself never subscribes to anything.
fn set_if_changed<T: PartialEq + Send + Sync + 'static>(sig: RwSignal<Option<T>>, value: T) {
    if sig.with_untracked(|current| current.as_ref() != Some(&value)) {
        sig.set(Some(value));
    }
}

/// File the outcome of one read against the endpoint it came from: `Some(why)` on a failure,
/// `None` to say it is answering again. See [`State::read_errors`].
///
/// Written only on real change, for the same reason [`set_if_changed`] exists — the live channel
/// reports every answer, and a failing endpoint reports the same failure every few seconds.
pub(crate) fn note_read(s: State, path: &str, why: Option<String>) {
    let differs = s.read_errors.with_untracked(|errors| match &why {
        Some(why) => errors.get(path) != Some(why),
        None => errors.contains_key(path),
    });
    if !differs {
        return;
    }
    s.read_errors.update(|errors| match why {
        Some(why) => {
            errors.insert(path.to_string(), why);
        }
        None => {
            errors.remove(path);
        }
    });
}

/// Why the read of `path` last failed, if it did — what a table shows in place of "Loading…".
///
/// Looked up under the same key the read itself is filed by. A bare page's read follows the
/// panel-wide picker exactly as `fetch::get`/`Sub::get_on` do, so while it is
/// pointed at a node the failure this table wants is filed under `/api/node/<node>/api/…` — looking
/// it up under the bare path here would leave the table on "Loading…" forever instead of showing
/// the node's own refusal (a lock, a timeout, an unreachable gateway), which is exactly the
/// "generic read error" ADI-MONO-90 asks not to show. [`read_error_local`] is the plain lookup, for
/// the handful of pages whose reads never follow the picker at all.
pub(crate) fn read_error(s: State, path: &str) -> Option<String> {
    let routed = fetch::routed_for(s.panel_source.get().as_deref(), path);
    s.read_errors.with(|errors| errors.get(&routed).cloned())
}

/// [`read_error`], but never following the picker — for `/api/fleet`/`/api/mesh`, whose reads are
/// always local and so are never filed under a node's own key.
pub(crate) fn read_error_local(s: State, path: &str) -> Option<String> {
    s.read_errors.with(|errors| errors.get(path).cloned())
}

/// Take one of [`load`]'s reads: the value on success, the reason on failure.
///
/// The `if let Ok(…)` this replaces dropped the error on the floor. A dropped error is invisible in
/// exactly the way that matters — the signal stays `None`, which is what a table renders as
/// "Loading…" — so an endpoint that could not answer looked identical to one that had not answered
/// yet, for as long as the tab stayed open. Naming the endpoint here keeps the message with the
/// table that wanted it.
///
/// Filed under the *routed* key — `fetch::routed_for(panel_source, path)`, the same one
/// [`crate::live::Sub`] files a subscription's failure under — because the fetch this wraps already
/// followed the picker to get its answer: filing the failure under the bare
/// `path` instead would leave [`read_error`] unable to find it the moment the picker points
/// anywhere but this machine. [`took_local`] is the plain version, for `load`'s three reads that
/// never follow the picker at all.
fn took<T: PartialEq + Send + Sync + 'static>(
    s: State,
    path: &str,
    sig: RwSignal<Option<T>>,
    answer: Result<T, String>,
) {
    took_impl(s, path, sig, answer, true);
}

/// [`took`], but never following the picker — for `load`'s `/api/fleet`, `/api/fleet/nodes` and
/// `/api/mesh` reads, each exempt from the picker.
fn took_local<T: PartialEq + Send + Sync + 'static>(
    s: State,
    path: &str,
    sig: RwSignal<Option<T>>,
    answer: Result<T, String>,
) {
    took_impl(s, path, sig, answer, false);
}

fn took_impl<T: PartialEq + Send + Sync + 'static>(
    s: State,
    path: &str,
    sig: RwSignal<Option<T>>,
    answer: Result<T, String>,
    follow_picker: bool,
) {
    let key = if follow_picker {
        fetch::routed_for(s.panel_source.get_untracked().as_deref(), path)
    } else {
        path.to_string()
    };
    match answer {
        Ok(value) => {
            note_read(s, &key, None);
            set_if_changed(sig, value);
        }
        Err(why) => note_read(s, &key, Some(why)),
    }
}

/// Ask every paired node what it is running, and fold the answer into the dashboards rail.
///
/// **Deliberately not a subscription.** Every other list on the page is local state a poll can read
/// for free; this one is an authenticated HTTP call to each node over the mesh, which is a third of
/// a second before any payload and wakes a relay to get there. So it is asked
/// when the page loads and when a person asks again — never on a four-second timer.
///
/// A refusal is a flash and nothing else: the rail keeps whatever it last knew, because a fleet
/// that was there a moment ago is better information than an empty list.
pub(crate) fn refresh_fleet_dashboards(s: State) {
    if s.fleet_dashboards_busy.get_untracked() {
        return;
    }
    s.fleet_dashboards_busy.set(true);
    wasm_bindgen_futures::spawn_local(async move {
        match fetch::fleet_dashboards().await {
            Ok(f) => set_if_changed(s.fleet_dashboards, f),
            Err(e) => s.flash.set(Some(Flash::err(e))),
        }
        s.fleet_dashboards_busy.set(false);
    });
}

/// The `localStorage` key the panel-wide source picker's pointer is kept under —
/// see [`State::panel_source`] for why it is persisted.
const PANEL_SOURCE_KEY: &str = "adi-panel-source";

/// The saved pointer, or this machine on a first run, in private mode, or if the stored value is
/// not readable JSON (a format this build no longer writes, say). Whatever it names — including a
/// node this machine no longer holds a password for, or has never heard of — is handed back
/// unchanged: the picker is what notices that and draws the node disabled, not this.
///
/// `pub(crate)` rather than the usual private loader beside a `fresh()` field: unlike the rail's
/// sources, `App`'s own `State` is a literal, not `State::fresh()`, so seeding `panel_source` from
/// storage happens at that literal's own call site.
pub(crate) fn load_panel_source() -> Option<String> {
    crate::ui::storage()
        .and_then(|s| s.get_item(PANEL_SOURCE_KEY).ok().flatten())
        .and_then(|raw| serde_json::from_str(&raw).ok())
        .unwrap_or_default()
}

fn save_panel_source(node: Option<&str>) {
    let Some(storage) = crate::ui::storage() else {
        return;
    };
    if let Ok(raw) = serde_json::to_string(&node) {
        let _ = storage.set_item(PANEL_SOURCE_KEY, &raw);
    }
}

/// Point the whole panel at a paired node (`Some(petname)`), or back at this machine (`None`), and
/// remember the choice for the next reload.
///
/// This only ever moves [`State::panel_source`] — it is `App`'s own effect over that signal, not
/// this function, that mirrors the change into `fetch::set_panel_source` and into
/// `subscriptions`'s forwarded watches. Calling this from anywhere but the picker itself would
/// still work, but nothing else in the panel has a reason to: it is the one control this points.
pub(crate) fn set_panel_source(s: State, node: Option<String>) {
    save_panel_source(node.as_deref());
    s.panel_source.set(node);
}

/// The `localStorage` key the chat home's agent picker remembers its last pick under — distinct
/// from [`PANEL_SOURCE_KEY`], which points the whole panel at a node rather
/// than one agent on one of the rail's selected sources (§13).
const LAST_AGENT_KEY: &str = "adi-last-agent";

/// What the picker round-trips through `localStorage`: the agent's own name, and which source it
/// was on — `None` for this machine.
#[derive(serde::Serialize, serde::Deserialize)]
struct LastAgent {
    node: Option<String>,
    name: String,
}

/// The browser's last pick from the chat home's agent picker, or `None` on a first run, in private
/// mode, or if the stored value is not readable JSON. Handed back unchanged, same as
/// [`load_panel_source`] — whether it still names a real agent is for the caller to find out.
pub(crate) fn load_last_agent() -> Option<(Option<String>, String)> {
    let last: LastAgent = crate::ui::storage()
        .and_then(|s| s.get_item(LAST_AGENT_KEY).ok().flatten())
        .and_then(|raw| serde_json::from_str(&raw).ok())?;
    Some((last.node, last.name))
}

/// Remember the picker's choice, so the next reload opens on it instead of the root agent.
pub(crate) fn save_last_agent(node: Option<&str>, name: &str) {
    let Some(storage) = crate::ui::storage() else {
        return;
    };
    if let Ok(raw) = serde_json::to_string(&LastAgent {
        node: node.map(str::to_string),
        name: name.to_string(),
    }) {
        let _ = storage.set_item(LAST_AGENT_KEY, &raw);
    }
}

/// Whether [`load_last_agent`]'s remembered source might still answer: a paired node this browser
/// still has selected ([`State::session_nodes`]), but whose own agent list
/// ([`State::rail_node_agents`]) has not landed yet. The chat home's root-agent default holds off
/// while this is true, rather than claim the chat before the remembered source ever gets its
/// chance.
pub(crate) fn last_agent_pending(s: State) -> bool {
    let Some((Some(node), _)) = load_last_agent() else {
        return false;
    };
    s.session_nodes.get_untracked().contains(&node)
        && !s.rail_node_agents.get_untracked().contains_key(&node)
}

/// The `localStorage` key the sessions rail's selected sources are kept under
/// (multi-select) — see [`Self::session_local`] on [`State`] for why this one, unlike the
/// single-node pick it replaces, is worth persisting.
const SESSION_SOURCES_KEY: &str = "adi-session-sources";

/// The selection as it round-trips through `localStorage`: this machine, and which paired nodes.
#[derive(serde::Serialize, serde::Deserialize)]
struct SessionSources {
    #[serde(default = "default_true")]
    local: bool,
    #[serde(default)]
    nodes: BTreeSet<String>,
}

/// This machine alone — what a first run, a private window and an unreadable stored value all mean.
/// Written out rather than derived: `#[derive(Default)]` ignores the `serde` attribute above and
/// would hand back `local: false`, which is "no sources selected" and an empty rail on first paint.
impl Default for SessionSources {
    fn default() -> Self {
        Self {
            local: true,
            nodes: BTreeSet::new(),
        }
    }
}

fn default_true() -> bool {
    true
}

/// The saved selection, or this machine alone on a first run, in private mode, or if the stored
/// value is not readable JSON (a format this build no longer writes, say).
fn load_session_sources() -> SessionSources {
    let mut sources: SessionSources = crate::ui::storage()
        .and_then(|s| s.get_item(SESSION_SOURCES_KEY).ok().flatten())
        .and_then(|raw| serde_json::from_str(&raw).ok())
        .unwrap_or_default();
    // The same floor [`toggle_session_source`] holds the live selection to, applied to what is on
    // disk: an older build could persist "nothing selected", and a rail that opens with no sources
    // at all reads as a panel with no sessions rather than as a selection to fix.
    if !sources.local && sources.nodes.is_empty() {
        sources.local = true;
    }
    sources
}

fn save_session_sources(local: bool, nodes: &BTreeSet<String>) {
    let Some(storage) = crate::ui::storage() else {
        return;
    };
    if let Ok(raw) = serde_json::to_string(&SessionSources {
        local,
        nodes: nodes.clone(),
    }) {
        let _ = storage.set_item(SESSION_SOURCES_KEY, &raw);
    }
}

/// The `localStorage` key the sessions rail's grouping is kept under — see [`State::session_group`]
/// for why this one is persisted while the narrowing beside it is not.
const SESSION_GROUP_KEY: &str = "adi-session-group";

/// The saved grouping, or the activity bands on a first run, in private mode, or if the stored value
/// names a grouping this build no longer has.
fn load_session_group() -> SessionGroup {
    crate::ui::storage()
        .and_then(|s| s.get_item(SESSION_GROUP_KEY).ok().flatten())
        .and_then(|raw| serde_json::from_str(&raw).ok())
        .unwrap_or_default()
}

/// Group the sessions rail one way or the other, and remember it for the next reload.
pub(crate) fn set_session_group(s: State, group: SessionGroup) {
    s.session_group.set(group);
    if let Some(storage) = crate::ui::storage()
        && let Ok(raw) = serde_json::to_string(&group)
    {
        let _ = storage.set_item(SESSION_GROUP_KEY, &raw);
    }
}

/// Add or drop one source from the sessions rail's merge: this machine
/// (`node: None`), or a paired node by petname. Persists the resulting selection and asks the newly
/// added source for its rail data at once, so ticking a node fills its rows immediately rather than
/// waiting for the next poll.
///
/// **Never clears the rail wholesale** — that was right for a single pointed node, where switching
/// meant leaving one machine for another and everything on screen described the one being left. Here
/// a toggle only ever adds or removes one source from a set several others may still be in, so only
/// that source's own rows come or go. The one exception is the open conversation: if it belongs to
/// the source being turned off, it is closed, for the reason [`AgentsWatch::node`] exists at all — a
/// run id is only unique on the machine that minted it, and a poll left pointed at a source no longer
/// selected would ask a machine the rail no longer shows for a run it has no way to name back.
///
/// **This machine is the floor.** Whatever the last untick was, a selection that would come out
/// empty comes back as this machine instead: an empty rail says "you have no sessions", which is a
/// different and alarming claim, and the only way out of it is the same menu the operator just used
/// to get there. Nothing else about a toggle changes — a selection with anything at all left in it
/// is left exactly as it was built.
pub(crate) fn toggle_session_source(s: State, watch: AgentsWatch, node: Option<String>, on: bool) {
    match &node {
        None => s.session_local.set(on),
        Some(node) => s.session_nodes.update(|set| {
            if on {
                set.insert(node.clone());
            } else {
                set.remove(node);
            }
        }),
    }
    let floored = !s.session_local.get_untracked() && s.session_nodes.get_untracked().is_empty();
    if floored {
        s.session_local.set(true);
    }
    save_session_sources(
        s.session_local.get_untracked(),
        &s.session_nodes.get_untracked(),
    );

    // Unticking this machine when it was the only source is a no-op, not a close: the floor put it
    // straight back, so the conversation on screen still belongs to a selected source. Unticking the
    // last *node* still tears that node down — the floor selects this machine, which does not make a
    // run on the node it just dropped any more reachable.
    if floored && node.is_none() {
        return;
    }
    if !on {
        s.rail_node_agents.update(|m| {
            if let Some(node) = &node {
                m.remove(node);
            }
        });
        s.rail_node_chats.update(|m| {
            if let Some(node) = &node {
                m.remove(node);
            }
        });
        s.rail_node_hidden_chats.update(|m| {
            if let Some(node) = &node {
                m.remove(node);
            }
        });
        // Dropped rather than kept, so re-ticking this node starts at the first page again — a
        // stale wider page from before it was unticked has nothing to do with what it holds now.
        s.rail_node_limits.update(|m| {
            if let Some(node) = &node {
                m.remove(node);
            }
        });
        if watch.node.get_untracked() == node {
            watch.close();
        }
        return;
    }
    if let Some(node) = node {
        refresh_rail_node(s, node);
    }
    // Local was already kept fresh before this source existed — nothing more to fetch for it.
}

/// Fetch one node's `/api/agents` and `/api/agents/runs/all` for the rail's per-source merge, and
/// fold the answer in. Called when a node is newly selected, and again by the 4s fallback poll
/// (`main.rs`) for as long as it stays selected and the live channel is down — the same two schedules
/// [`crate::main`]'s `refresh` keeps for this machine's own copies of the same two reads.
pub(crate) fn refresh_rail_node(s: State, node: String) {
    let limit = Some(source_limit_untracked(s, Some(&node)));
    let filter = s.session_filter.get_untracked();
    let group = rail_grouping(s, false);
    wasm_bindgen_futures::spawn_local(async move {
        // Still selected? A slow answer for a node ticked and un-ticked in the same second must not
        // resurrect a row for a source the rail no longer shows.
        if !s.session_nodes.get_untracked().contains(&node) {
            return;
        }
        match fetch::agents_on(&node).await {
            Ok(a) => {
                if s.session_nodes.get_untracked().contains(&node) {
                    s.rail_node_agents.update(|m| {
                        m.insert(node.clone(), a);
                    });
                }
            }
            Err(e) => s.flash.set(Some(Flash::err(format!("{node}: {e}")))),
        }
        if let Ok(c) = fetch::all_agent_runs_visible_on(&node, limit, filter, &group).await
            && s.session_nodes.get_untracked().contains(&node)
        {
            s.rail_node_chats.update(|m| {
                m.insert(node, c);
            });
        }
    });
}

/// Fetch every selected source's `?hidden=true` answer and fold it in — the Hidden band's own
/// eager refresh for the moment it is opened, so it shows something the instant it is clicked
/// rather than waiting for the live channel's next tick. [`refresh_rail_node`] is the same idea
/// for a node's ordinary page.
pub(crate) fn refresh_hidden_chats(s: State) {
    if s.session_local.get_untracked() {
        wasm_bindgen_futures::spawn_local(async move {
            if let Ok(c) = fetch::hidden_runs().await {
                s.hidden_chats.set(Some(c));
            }
        });
    }
    for node in s.session_nodes.get_untracked() {
        wasm_bindgen_futures::spawn_local(async move {
            if let Ok(c) = fetch::hidden_runs_on(&node).await {
                s.rail_node_hidden_chats.update(|m| {
                    m.insert(node, c);
                });
            }
        });
    }
}

/// What the live channel should be watching for the page that is open, and where each answer
/// goes — the subscription form of [`load`] plus the per-second watches the shell used to poll.
///
/// This is deliberately the same shape as [`load`], read the same way: an entry here is the very
/// request the line beside it in `load` makes. The two are kept side by side so a page that starts
/// needing something new is one edit in each, and the fallback path can never fetch something the
/// live path forgets to watch.
///
/// Reads its signals *tracked*, so the effect that calls it re-runs — and re-subscribes — the
/// moment the page moves: a route change, a different project, another chat opened, or (§14) the
/// panel-wide source picker pointed somewhere else.
pub(crate) fn subscriptions(
    s: State,
    route: Route,
    watch: AgentsWatch,
    triggers_log: TriggersLogView,
    hook_log: HookLogView,
    term: TermWatch,
) -> Vec<Sub> {
    // Which source every *ordinary* watch below follows — read tracked, so
    // pointing the picker elsewhere re-subscribes this whole list at the new address rather than
    // leaving it watching the machine that was pointed at when the effect last ran. The handful of
    // subs still pushed as plain `Sub::get` below are the exceptions §14 lists — always this
    // machine's own socket, whatever `source` says.
    let source = s.panel_source.get();
    let node = source.as_deref();
    let mut subs = vec![
        // Liveness and uptime. Every message is a sign of life, but this is the one that arrives
        // whether or not anything on the page is changing — and it is about *this* machine's own
        // socket, never the picker's target (§14).
        Sub::get("/api/health", move |health: Health| {
            set_if_changed(s.health, health);
            s.status.set(Status::Online);
        }),
        // The explorer renders the project tree on every route, so the project list is shell data
        // rather than something an individual page opts into.
        Sub::get_on(node, "/api/projects", move |p: ProjectsState| {
            set_if_changed(s.projects, p);
        }),
        // The picker's own list, and cheap for the same reason `fetch::fleet_nodes` is local
        // (§14): asking no node anything is what makes it safe to watch, and it would be circular
        // for the menu's contents to follow the pointer the menu itself moves.
        Sub::get("/api/fleet/nodes", move |n: FleetNodes| {
            set_if_changed(s.fleet_nodes, n);
        }),
    ];

    // Page-specific data, watched only where it's shown.
    if route == Route::Projects {
        // The list shows a per-project open-task count, so it needs the task tree too.
        subs.push(Sub::get_on(node, "/api/tasks", move |t: TasksState| {
            set_if_changed(s.tasks, t);
        }));
    }
    if route == Route::ProjectDetail {
        let id = s.current_project.get();
        if !id.is_empty() {
            subs.push(Sub::get_on(
                node,
                format!("/api/projects/{id}"),
                move |d: ProjectDetail| set_if_changed(s.project_detail, d),
            ));
            subs.push(Sub::get_on(node, "/api/tasks", move |t: TasksState| {
                set_if_changed(s.tasks, t);
            }));
            subs.push(Sub::get_on(
                node,
                "/api/triggers",
                move |t: TriggersState| {
                    set_if_changed(s.triggers, t);
                },
            ));
            subs.push(Sub::get_on(node, "/api/agents", move |a: AgentsState| {
                set_if_changed(s.agents, a);
            }));
            // The cross-agent "All chats" index above the project's Agents panel.
            subs.push(Sub::get_on(
                node,
                "/api/agents/runs/all",
                move |c: AllAgentRuns| {
                    set_if_changed(s.all_chats, c);
                },
            ));
            // The project's Tools panel lists the tools filed under it (from the shared list).
            subs.push(Sub::get_on(node, "/api/tools", move |t: ToolsState| {
                set_if_changed(s.tools, t);
            }));
            // The project's Secrets panel filters the shared secrets list to this project.
            subs.push(Sub::get_on(
                node,
                "/api/secrets",
                move |sec: SecretsState| {
                    set_if_changed(s.secrets, sec);
                },
            ));
            // The Workspaces panel's snapshot; watching it flips `creating` → `ready` live.
            subs.push(Sub::post_on(
                node,
                "/api/projects/workspaces",
                &WorkspacesRef { id },
                move |w: WorkspacesState| set_if_changed(s.workspaces, w),
            ));
        }
    }
    if route == Route::Tasks {
        subs.push(Sub::get_on(node, "/api/tasks", move |t: TasksState| {
            set_if_changed(s.tasks, t);
        }));
    }
    if route == Route::Meta {
        subs.push(Sub::get_on(node, "/api/meta", move |m: MetaState| {
            set_if_changed(s.meta, m);
        }));
    }
    // Both pages are the same two listings read differently: analytics adds them up, the graph
    // draws what set what off.
    if matches!(route, Route::Analytics | Route::LiveGraph) {
        // The whole page is these two listings joined: what is defined, and what it has run.
        subs.push(Sub::get_on(node, "/api/agents", move |a: AgentsState| {
            set_if_changed(s.agents, a);
        }));
        subs.push(Sub::get_on(
            node,
            "/api/agents/runs/all",
            move |c: AllAgentRuns| {
                set_if_changed(s.all_chats, c);
            },
        ));
    }
    // The editor page needs the same three: the definitions (its own agent, and the backend
    // schema the form is built from), and the tool/secret checkboxes.
    if matches!(route, Route::Agents | Route::AgentDetail) {
        subs.push(Sub::get_on(node, "/api/agents", move |a: AgentsState| {
            set_if_changed(s.agents, a);
        }));
        // The agent form's per-tool and per-secret checkboxes (metadata only — a secret's value
        // is never fetched here).
        subs.push(Sub::get_on(node, "/api/tools", move |t: ToolsState| {
            set_if_changed(s.tools, t);
        }));
        subs.push(Sub::get_on(
            node,
            "/api/secrets",
            move |sec: SecretsState| {
                set_if_changed(s.secrets, sec);
            },
        ));
        // …and the LLM backend registry, which the editor's model list names: a row is a backend id,
        // and what the row *shows* — the model behind it, its context, whether it is held right now
        // — is only in the registry.
        subs.push(Sub::get_on(
            node,
            "/api/llm/backends",
            move |b: LlmBackendsDto| {
                set_if_changed(s.llm_backends, b);
            },
        ));
    }
    if route == Route::Tools {
        subs.push(Sub::get_on(node, "/api/tools", move |t: ToolsState| {
            set_if_changed(s.tools, t);
        }));
    }
    if route == Route::Secrets {
        subs.push(Sub::get_on(
            node,
            "/api/secrets",
            move |sec: SecretsState| {
                set_if_changed(s.secrets, sec);
            },
        ));
    }
    if route == Route::Database {
        subs.push(Sub::get_on(node, "/api/db", move |d: DbState| {
            set_if_changed(s.db, d);
        }));
    }
    if route == Route::Triggers {
        subs.push(Sub::get_on(
            node,
            "/api/triggers",
            move |t: TriggersState| {
                set_if_changed(s.triggers, t);
            },
        ));
    }
    if route == Route::Hive {
        subs.push(Sub::get_on(node, "/api/hive", move |h: HiveState| {
            set_if_changed(s.hive, h);
        }));
        // The Hive table lists dashboard services too, and names their source — which needs the
        // dashboards' own listing, since a service carries only its dashboard's id.
        subs.push(Sub::get_on(
            node,
            "/api/dashboards",
            move |d: DashboardsState| {
                set_if_changed(s.dashboards, d);
            },
        ));
    }
    if route == Route::Dashboards {
        subs.push(Sub::get_on(
            node,
            "/api/dashboards",
            move |d: DashboardsState| {
                set_if_changed(s.dashboards, d);
            },
        ));
        // The transfer panel's node picker: every *paired* node a dashboard can be sent to, which
        // is this machine's own fleet whatever the panel-wide picker is pointed at (§14's
        // always-local list, same as the picker's own).
        subs.push(Sub::get("/api/fleet", move |f: FleetState| {
            set_if_changed(s.fleet, f);
        }));
        // Local to this machine, never the node the panel-wide picker is pointed at — a
        // marketplace install landing a template folder shows up here on its own.
        subs.push(Sub::get(
            "/api/dashboards/templates",
            move |t: DashboardTemplatesState| {
                set_if_changed(s.dashboard_templates, t);
            },
        ));
    }
    if route == Route::PortsManager {
        // The registry's leases, and the scan of what is actually listening.
        subs.push(Sub::get_on(node, "/api/ports", move |p: PortsState| {
            set_if_changed(s.ports, p);
        }));
        subs.push(Sub::get_on(node, "/api/ports/used", move |u: UsedPorts| {
            set_if_changed(s.used, u);
        }));
    }
    if route == Route::Mesh {
        // Always this machine's own mesh daemon (§14) — a picked node's mesh is reached only by
        // pairing with it, never through this panel's picker.
        subs.push(Sub::get("/api/mesh", move |m: MeshState| {
            set_if_changed(s.mesh, m);
        }));
    }
    if route == Route::Fleet {
        // Always this machine's own registry (§14), for the same reason `/api/mesh` above is.
        subs.push(Sub::get("/api/fleet", move |f: FleetState| {
            set_if_changed(s.fleet, f);
        }));
    }
    if route == Route::SharedAssets {
        subs.push(Sub::get_on(
            node,
            "/api/settings/shared-assets",
            move |v: SharedAssetsState| {
                set_if_changed(s.shared_assets, v);
            },
        ));
    }
    if route == Route::UsageEvents {
        // Always this machine's own switch and install id, like `/api/update/*` (§14's L3) — a
        // picked node's usage events are a different setting entirely.
        subs.push(Sub::get("/api/usage-events", move |v: UsageEventsState| {
            set_if_changed(s.usage_events, v);
        }));
    }
    if route == Route::LlmBackends {
        // Polled rather than fetched once, because the interesting half of this page is not the
        // registry but the holds on it: a backend goes out and comes back without anyone touching
        // the panel, and the prober's sweep is what changes it.
        subs.push(Sub::get_on(
            node,
            "/api/llm/backends",
            move |b: LlmBackendsDto| {
                set_if_changed(s.llm_backends, b);
            },
        ));
        // The editor's runtime picker offers exactly the runtimes the agent form offers, and that
        // list is the API's to declare — so it comes from the agent form spec rather than a second
        // copy here that could drift from it.
        subs.push(Sub::get_on(node, "/api/agents", move |a: AgentsState| {
            set_if_changed(s.agents, a);
        }));
    }

    // The views that used to have a poll each: an open chat, an open log, an open terminal. The
    // chat's own watches are explicit by construction (`chat_subscriptions` reads `watch.node`,
    // §13) and so never touch the picker; the log and terminal watches below are ordinary panel
    // reads and follow it like everything else in this function.
    subs.extend(chat_subscriptions(watch));
    if let Some(name) = triggers_log.name.get() {
        subs.push(Sub::post_on(
            node,
            "/api/triggers/log",
            &TriggerRef { name },
            move |snapshot: TriggerLog| set_if_changed(triggers_log.log, snapshot),
        ));
    }
    if let Some((id, name)) = hook_log.watched.get() {
        subs.push(Sub::post_on(
            node,
            "/api/projects/hook/log",
            &ProjectHookRef { id, name },
            move |snapshot: ProjectHookLog| set_if_changed(hook_log.log, snapshot),
        ));
    }
    if let Some((id, name)) = term.watched.get() {
        subs.push(Sub::post_on(
            node,
            "/api/projects/workspaces/terminal/peek",
            &WorkspaceTermRef { id, name },
            move |peek: WorkspaceTerm| set_if_changed(term.peek, peek),
        ));
    }
    subs
}

/// What an open chat watches: the agent's live pane, or its run history and the transcript of
/// whichever run is selected. Shared by the shell, the chat home and the dashboard embed, which
/// all show the same live view.
pub(crate) fn chat_subscriptions(watch: AgentsWatch) -> Vec<Sub> {
    let Some(name) = watch.name.get() else {
        return Vec::new();
    };
    // Tracked: which source this conversation is on decides where every sub below is addressed, and
    // opening a different row's conversation must re-subscribe at the new source rather than go on
    // watching the old one under the new title.
    let node = watch.node.get();
    // An interactive (pty) agent keeps no run history — the pane is the whole of it.
    if watch.interactive.get() {
        return vec![Sub::post_on(
            node.as_deref(),
            "/api/agents/peek",
            &AgentRef { name },
            move |peek: AgentPeek| set_if_changed(watch.peek, peek),
        )];
    }

    let mut subs = vec![Sub::post_on(
        node.as_deref(),
        "/api/agents/runs",
        &AgentRef { name: name.clone() },
        move |runs: AgentRuns| {
            // Whether these runs are answerable conversations — drives the chat vs. log view.
            if watch.answerable.get_untracked() != runs.answerable {
                watch.answerable.set(runs.answerable);
            }
            if watch.runs.get_untracked() != runs.runs {
                watch.runs.set(runs.runs);
            }
        },
    )];
    // …and the selected run's transcript, if one is open. The tail feeds a dedicated `log` signal
    // that the inline viewer follows; both are written only on real change, so a finished run's
    // viewer sits perfectly still while a live one still grows.
    if let Some(run_id) = watch.run_id.get() {
        subs.push(Sub::post_on(
            node.as_deref(),
            "/api/agents/run/peek",
            &RunRef {
                name,
                run_id,
                // Tracked, so widening the window re-subscribes at the wider page and the earlier
                // turns land at once — the same trick the sessions rail's Load more uses.
                view: chat_view(watch.turn_limit.get()),
            },
            move |peek: AgentPeek| {
                if watch.log.get_untracked() != peek.output {
                    watch.log.set(peek.output.clone());
                }
                set_if_changed(watch.peek, peek);
            },
        ));
    }
    subs
}

/// How many turns the chat asks for at a time, and how much more each "earlier messages" brings.
///
/// Twenty is several screens of a newest-first feed, and it is the *turn* count rather than a byte
/// budget because that is what a reader scrolls through. What it saves is not subtle: on the longest
/// conversation on this machine, twenty folded turns are 39 KB where the whole thing is 3.4 MB.
pub(crate) const CHAT_PAGE: usize = 20;

/// What the chat asks a conversation for: the newest `limit` turns, with runs of tool calls folded
/// to their receipt lines.
///
/// One place, because three requests have to agree — the watch, and the snapshots that come back
/// from a reply and from an unqueue. A send that answered with the whole conversation would undo
/// the whole of this the moment somebody typed.
pub(crate) fn chat_view(limit: usize) -> TranscriptView {
    TranscriptView {
        limit: Some(limit),
        before: None,
        fold: true,
        ..Default::default()
    }
}

/// Fetch `/api/health` + `/api/ports` together and fan the result into the signals.
///
/// The fallback path: with the live channel up this never runs (see [`subscriptions`]) — the
/// shell's timers check [`crate::live::connected`] first. It is what keeps the panel working
/// against a backend too old to speak `/api/ws`, or while a socket is down between reconnects.
pub(crate) async fn load(s: State) {
    match (fetch::health().await, fetch::ports().await) {
        (Ok(h), Ok(p)) => {
            set_if_changed(s.health, h);
            set_if_changed(s.ports, p);
            s.status.set(Status::Online);
            s.secs_since.set(0);
        }
        (Err(e), _) | (_, Err(e)) => {
            s.status.set(Status::Down);
            s.flash
                .set(Some(Flash::err(format!("Couldn't reach the backend: {e}"))));
        }
    }
    // The explorer renders the project tree on every route, so the project list is shell
    // data rather than something an individual page opts into.
    //
    // Every read below goes through `took`, which files a failure against its endpoint instead of
    // dropping it — see [`State::read_errors`] for why an `if let Ok(…)` here was invisible.
    took(s, "/api/projects", s.projects, fetch::projects().await);
    // The panel-wide source picker's own list — always local, like the
    // matching subscription in [`subscriptions`], and on every route for the same reason the
    // titlebar that draws it is.
    took_local(
        s,
        "/api/fleet/nodes",
        s.fleet_nodes,
        fetch::fleet_nodes().await,
    );

    // Page-specific data, fetched only where it's shown.
    let path = current_path();
    if path == Route::Projects.path() {
        // The list shows a per-project open-task count, so it needs the task tree too.
        took(s, "/api/tasks", s.tasks, fetch::tasks().await);
    }
    if let Some(id) = project_id_from_path(&path) {
        took(
            s,
            &format!("/api/projects/{id}"),
            s.project_detail,
            fetch::project_detail(&id).await,
        );
        took(s, "/api/tasks", s.tasks, fetch::tasks().await);
        took(s, "/api/triggers", s.triggers, fetch::triggers().await);
        took(s, "/api/agents", s.agents, fetch::agents().await);
        // The cross-agent "All chats" index above the project's Agents panel.
        took(
            s,
            "/api/agents/runs/all",
            s.all_chats,
            fetch::all_agent_runs(None).await,
        );
        // The project's Tools panel lists the tools filed under it (from the shared list).
        took(s, "/api/tools", s.tools, fetch::tools().await);
        // The project's Secrets panel filters the shared secrets list to this project.
        took(s, "/api/secrets", s.secrets, fetch::secrets().await);
        // The Workspaces panel's snapshot; polling it flips `creating` → `ready` live.
        took(
            s,
            "/api/projects/workspaces",
            s.workspaces,
            fetch::workspaces(&id).await,
        );
    }
    if path == Route::Tasks.path() {
        took(s, "/api/tasks", s.tasks, fetch::tasks().await);
    }
    if path == Route::Analytics.path() || path == Route::LiveGraph.path() {
        // The whole page is these two listings joined: what is defined, and what it has run.
        took(s, "/api/agents", s.agents, fetch::agents().await);
        took(
            s,
            "/api/agents/runs/all",
            s.all_chats,
            fetch::all_agent_runs(None).await,
        );
    }
    if path == Route::Meta.path() {
        took(s, "/api/meta", s.meta, fetch::meta().await);
    }
    // The list, and an agent's editor page — which is reached by its own URL, so it is matched by
    // shape rather than against `Route::Agents.path()`.
    if path == Route::Agents.path() || crate::routing::agent_form_from_path(&path).is_some() {
        took(s, "/api/agents", s.agents, fetch::agents().await);
        // The agent form's per-tool checkboxes are populated from the tools list.
        took(s, "/api/tools", s.tools, fetch::tools().await);
        // The agent form's per-secret checkboxes are populated from the secrets list (metadata
        // only — values are never fetched here).
        took(s, "/api/secrets", s.secrets, fetch::secrets().await);
        // …and its model list, which names backends from the registry — see the matching
        // subscription above.
        took(
            s,
            "/api/llm/backends",
            s.llm_backends,
            fetch::llm_backends().await,
        );
    }
    if path == Route::Tools.path() {
        took(s, "/api/tools", s.tools, fetch::tools().await);
    }
    if path == Route::Secrets.path() {
        took(s, "/api/secrets", s.secrets, fetch::secrets().await);
    }
    if path == Route::Database.path() {
        took(s, "/api/db", s.db, fetch::db().await);
    }
    if path == Route::Triggers.path() {
        took(s, "/api/triggers", s.triggers, fetch::triggers().await);
    }
    if path == Route::Hive.path() {
        took(s, "/api/hive", s.hive, fetch::hive().await);
        // The Hive table lists dashboard services too, and names their source — which needs the
        // dashboards' own listing, since a service carries only its dashboard's id.
        took(
            s,
            "/api/dashboards",
            s.dashboards,
            fetch::dashboards().await,
        );
    }
    if path == Route::Dashboards.path() {
        took(
            s,
            "/api/dashboards",
            s.dashboards,
            fetch::dashboards().await,
        );
        took(
            s,
            "/api/dashboards/templates",
            s.dashboard_templates,
            fetch::dashboard_templates().await,
        );
    }
    if path == Route::Marketplace.path() {
        took(
            s,
            "/api/marketplace",
            s.marketplace,
            fetch::marketplace().await,
        );
    }
    if path == Route::PortsManager.path() {
        took(s, "/api/ports/used", s.used, fetch::used().await);
    }
    if path == Route::Mesh.path() {
        took_local(s, "/api/mesh", s.mesh, fetch::mesh().await);
    }
    if path == Route::Fleet.path() {
        took_local(s, "/api/fleet", s.fleet, fetch::fleet().await);
    }
    if path == Route::SharedAssets.path() {
        took(
            s,
            "/api/settings/shared-assets",
            s.shared_assets,
            fetch::shared_assets().await,
        );
    }
    if path == Route::LlmBackends.path() {
        took(
            s,
            "/api/llm/backends",
            s.llm_backends,
            fetch::llm_backends().await,
        );
        // The editor's runtime picker is built from the agent form spec, so the page needs the
        // agent listing here too — see the matching subscription above.
        took(s, "/api/agents", s.agents, fetch::agents().await);
    }
}

#[cfg(test)]
mod tests {
    use super::split_dials;
    use std::collections::{BTreeMap, BTreeSet};

    fn params(pairs: &[(&str, serde_json::Value)]) -> BTreeMap<String, serde_json::Value> {
        pairs
            .iter()
            .map(|(name, value)| ((*name).to_string(), value.clone()))
            .collect()
    }

    /// A dial with a control gets one; everything else stays JSON with the type it arrived with.
    /// The two halves together are the whole of the backend's params — nothing is dropped by being
    /// opened in the editor.
    #[test]
    fn dials_split_into_the_ones_a_control_can_hold_and_the_rest() {
        let declared: BTreeSet<String> = ["effort", "max_tokens", "stop"]
            .iter()
            .map(|n| (*n).to_string())
            .collect();
        let (dials, extra) = split_dials(
            &params(&[
                ("effort", serde_json::json!("high")),
                ("max_tokens", serde_json::json!(8192)),
                // Declared, but a list — no text box holds one, so it keeps its JSON.
                ("stop", serde_json::json!(["\n\nHuman:"])),
                // A scalar nothing declares: a knob added by hand, or by a newer server.
                ("mystery", serde_json::json!(1)),
            ]),
            &declared,
        );
        assert_eq!(dials.get("effort").map(String::as_str), Some("high"));
        assert_eq!(dials.get("max_tokens").map(String::as_str), Some("8192"));
        assert!(!dials.contains_key("stop") && !dials.contains_key("mystery"));
        assert!(
            extra.contains("stop") && extra.contains("mystery"),
            "{extra}"
        );
    }

    /// A backend with nothing unusual opens on an empty box, not on `{}` to delete.
    #[test]
    fn nothing_left_over_is_an_empty_box() {
        let declared: BTreeSet<String> = ["effort"].iter().map(|n| (*n).to_string()).collect();
        let (dials, extra) =
            split_dials(&params(&[("effort", serde_json::json!("low"))]), &declared);
        assert_eq!(dials.len(), 1);
        assert_eq!(extra, "");
    }
}
