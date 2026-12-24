//! The command surface the GUI triggers: `Adi` is the top-level facade and `Adi::dns()`
//! returns the `Dns` subsystem. The `adi-mono` CLI is a thin argv adapter over this.

use serde::Serialize;

use adi_config::Flavor;

use crate::app::App;
use crate::bun;
use crate::dashboards::Dashboards;
use crate::diagnose::Diagnose;
use crate::dns::Dns;
use crate::install;
use crate::launchd;
use crate::service::{Service, ServiceReport, serving};
use crate::update::{Update, Updater};

/// Aggregate live state across every managed service — the JSON the GUI polls.
#[derive(Debug, Serialize)]
pub struct Report {
    /// Whether anything is up that somebody could reach. The updater never counts: its own entry
    /// below is `running` for as long as it is scheduled, also with everything else down.
    pub any_running: bool,
    pub services: Vec<ServiceReport>,
    /// What still has to happen before any of the above means anything.
    pub setup: SetupReport,
}

/// The gate in front of the whole app, as three answers.
///
/// The app cannot derive these for itself: whether the bundle is somewhere services may point
/// at is a question about the *running executable*, and whether the two privileged grants are
/// in place is a question about files under `/etc` and `/Library`. It reads them here and shows
/// one of three windows, so there is exactly one definition of "ready" rather than one in Rust
/// and a second in Swift that drifts from it.
#[derive(Debug, Clone, Serialize)]
pub struct SetupReport {
    /// The bundle is somewhere a service may record a path to. False from a mounted disk image
    /// or a translocated copy — see [`crate::install`].
    pub location_durable: bool,
    /// Names in this install's zone resolve locally.
    pub dns_route: bool,
    /// The front door is installed, so those names have something answering them.
    pub front_door: bool,
    /// The front door is not merely installed but **answering**.
    ///
    /// A separate answer because the one above is a `stat` on a daemon plist, and a plist
    /// launchd never loaded satisfies it: that machine reports itself fully provisioned while
    /// every `.adi` name resolves and then hangs. This one is a connect to the address the
    /// browser uses, which is the only way to tell those two apart without root.
    ///
    /// Deliberately **not** part of [`Self::ready`]. `ready` gates onboarding and auto-start,
    /// and a front door that stopped is not a machine that needs its setup walked through
    /// again — it needs the one repair, which the DNS service offers as an action.
    pub front_door_answering: bool,
    /// All three. Nothing should be enabled, and nothing auto-started, until this is true.
    pub ready: bool,
}

/// The adi platform command surface — a zero-sized facade over the platform commands.
#[derive(Debug, Default, Clone, Copy)]
pub struct Adi;

#[allow(clippy::unused_self)]
impl Adi {
    #[must_use]
    pub fn new() -> Self {
        Self
    }

    /// The DNS subsystem facade — `Adi::new().dns().enable()` mirrors `adi.dns.enable()`.
    #[must_use]
    pub fn dns(self) -> Dns {
        Dns::new()
    }

    /// The auto-update facade — check/install releases (`adi.update().run(…)`).
    #[must_use]
    pub fn update(self) -> Update {
        Update::new()
    }

    /// The diagnostics facade — collect one sendable archive of this machine's state
    /// (`adi.diagnose().collect(None)`). Reads only; it starts and stops nothing.
    #[must_use]
    pub fn diagnose(self) -> Diagnose {
        Diagnose::new()
    }

    /// The projects registry backed by the standard store — `Adi::new().projects().list()`.
    #[must_use]
    pub fn projects(self) -> adi_projects::Projects {
        adi_projects::Projects::open()
    }

    /// Rename a project across the whole store — its registry entry, and every store that files
    /// something under a project id. See [`crate::projects::rename_project`], which this is the
    /// standard-store spelling of.
    ///
    /// # Errors
    /// [`adi_projects::Error`] when the registry refuses the move.
    pub fn rename_project(
        self,
        from: &str,
        to: &str,
    ) -> adi_projects::Result<crate::projects::ProjectRenamed> {
        crate::projects::rename_project(&adi_config::Config::open(), from, to)
    }

    /// The task tree backed by the standard store — `Adi::new().tasks().list(...)`.
    #[must_use]
    pub fn tasks(self) -> adi_tasks::Tasks {
        adi_tasks::Tasks::open()
    }

    /// The tools registry backed by the standard store — `Adi::new().tools().list()`.
    #[must_use]
    pub fn tools(self) -> adi_tools::Tools {
        adi_tools::Tools::open()
    }

    /// Rename a tool across the whole store — its registry entry, and every agent definition that
    /// has it ticked on. See [`crate::tools::rename_tool`], which this is the standard-store
    /// spelling of.
    ///
    /// # Errors
    /// [`adi_tools::Error`] when the registry refuses the move.
    pub fn rename_tool(self, from: &str, to: &str) -> adi_tools::Result<crate::tools::ToolRenamed> {
        crate::tools::rename_tool(&adi_config::Config::open(), from, to)
    }

    /// The MCP server registry backed by the standard store — `Adi::new().mcp().list()`.
    #[must_use]
    pub fn mcp(self) -> adi_mcp::McpServers {
        adi_mcp::McpServers::open()
    }

    /// The secrets store backed by the standard store — `Adi::new().secrets().resolve(...)`.
    #[must_use]
    pub fn secrets(self) -> adi_secrets::Secrets {
        adi_secrets::Secrets::open()
    }

    /// The shared SQLite store backed by the standard store — `Adi::new().db().query(...)`.
    #[must_use]
    pub fn db(self) -> adi_db::Db {
        adi_db::Db::open()
    }

    /// The agent-definition registry backed by the standard store.
    #[must_use]
    pub fn agents(self) -> adi_agents::Agents {
        adi_agents::Agents::open()
    }

    /// The knowledge store backed by the standard store — `Adi::new().knowledge().search(…)`.
    ///
    /// It comes back as the [admin](adi_knowledge::Reader::admin) reader, which is right for the
    /// CLI and the control panel: they act for the person who owns the store. Anything acting on
    /// an *agent's* behalf must narrow it with
    /// [`as_agent`](adi_knowledge::KnowledgeStore::as_agent) first, or the three isolation levels
    /// will not apply to it.
    #[must_use]
    pub fn knowledge(self) -> adi_knowledge::KnowledgeStore {
        adi_knowledge::KnowledgeStore::open()
    }

    /// The trigger-definition registry backed by the standard store.
    #[must_use]
    pub fn triggers(self) -> adi_triggers::Triggers {
        adi_triggers::Triggers::open()
    }

    /// The event bus backed by the standard store — `Adi::new().events().emit(name, payload)`.
    /// Publishing here reaches every [event trigger](adi_triggers::KIND_EVENT) the app's
    /// dispatcher delivers to.
    #[must_use]
    pub fn events(self) -> adi_events::Events {
        adi_events::Events::open()
    }

    /// The workflow engine backed by the standard store — `Adi::new().workflows().list_workflows()`
    /// (WF-6: `adi-mono workflows list/show/run/runs/rewind/enable/disable`).
    #[must_use]
    pub fn workflows(self) -> adi_workflows::Engine {
        adi_workflows::Engine::open()
    }

    /// Every managed service, in display + apply order. DNS is first so, when enabling, its
    /// `on_enable` migrates the front door (proxy-only) before the control-panel agent
    /// binds the shared port — otherwise the old runner-supervised adi-app would collide
    /// with the new agent on it.
    pub(crate) fn services(self) -> Vec<Box<dyn Service>> {
        let mut services: Vec<Box<dyn Service>> = vec![
            Box::new(Dns::new()),
            Box::new(App::new()),
            // After the panel: it is the panel that scaffolds dashboards, and the supervisor has
            // nothing to run until one exists. Before the updater only because the updater is
            // periodic and cares about neither.
            Box::new(Dashboards::new()),
        ];
        // Only an install that *is* the release channel may install itself from it. A dev
        // build that ran the updater would download the released bundle and swap it over its
        // own — silently turning ADI Dev.app into a stale copy of ADI.app.
        if Flavor::current().auto_update {
            services.push(Box::new(Updater::new()));
        }
        services
    }

    /// Enable every service (`adi.enable()`).
    ///
    /// Refuses outright when this build is running somewhere a service must not point at — a
    /// mounted disk image, or Gatekeeper's randomised copy. See [`crate::install`]: the paths
    /// written into the services would be gone by the next boot, and installing them anyway
    /// produces a stack that looks installed and never starts. That refusal is printed, not
    /// returned.
    ///
    /// # Errors
    /// Why each service that is not loaded now is not, a line for each. The others are up.
    pub fn enable(self) -> Result<(), String> {
        if !install::allow_install() {
            return Ok(());
        }
        // Before the services, because one of them is the dashboards supervisor and `bun` is what
        // it exists to run. Never fatal and never checked: see [`crate::bun`].
        let _ = bun::ensure();
        if let Err(error) = crate::channels::ensure() {
            eprintln!("adi: could not provision channels: {error}");
        }
        if let Err(error) = crate::mcp_bridge::ensure() {
            eprintln!("adi: could not provision mcp-bridge: {error}");
        }
        enable_all(&self.services())
    }

    /// Bring every service up **without restarting any that are already running**
    /// (`adi.up()`) — the launch-time bootstrap. On a fresh machine this installs and
    /// starts everything (one admin prompt for the privileged DNS route/front door); on a
    /// machine where the stack is already up it's a no-op that never interrupts the DNS.
    ///
    /// A service that does not come up is printed, not returned: `up` is one step of an install,
    /// and the steps after it, such as pairing a node, do not need every service.
    pub fn ensure_enabled(self) {
        // The app runs this on every launch, which makes it the path someone actually hits
        // after double-clicking the app inside the mounted disk image.
        if !install::allow_install() {
            return;
        }
        // Costs one `stat` on a machine that has bun, which is what makes it safe on a path the
        // app runs at every launch; only a machine without it reaches the network at all.
        let _ = bun::ensure();
        if let Err(error) = crate::channels::ensure() {
            eprintln!("adi: could not provision channels: {error}");
        }
        if let Err(error) = crate::mcp_bridge::ensure() {
            eprintln!("adi: could not provision mcp-bridge: {error}");
        }
        for svc in self.services() {
            if let Err(error) = svc.ensure_enabled() {
                eprintln!("adi: {error}");
            }
        }
    }

    /// Disable every service (`adi.disable()`).
    pub fn disable(self) {
        for svc in self.services() {
            svc.disable();
        }
    }

    /// Bounce every *running* service except DNS and the updater, so a supervisor picks the
    /// service back up from whatever binary is on disk right now — the fix for a service left
    /// running a stale build (after an update, `Update::run` does this by itself in `restart_onto`,
    /// and includes DNS). Returns the ids of those that were restarted.
    ///
    /// DNS is deliberately excluded, always: this is a bulk action, and `.adi` name resolution is
    /// never something a bulk action gets to take down as a side effect — a repair to the DNS
    /// service is its own [`Dns`] action, chosen on purpose, not bundled in here.
    ///
    /// The updater has nothing to bounce: to kick that job is to run an update, which restarts DNS
    /// after all. It would also kill one that is in progress, and once the new version is in place
    /// nobody else is there to check its health and roll it back.
    ///
    /// Each kick is [`launchd::kickstart`], not a disable-then-enable: it asks the platform's own
    /// supervisor (launchd/systemd/Task Scheduler) to restart a *loaded* unit in place, which is
    /// the one thing here able to outlive the very process this call is running in — the panel's
    /// own `app` service among them. A caller running this in-process must have already answered
    /// whoever asked before calling it.
    #[must_use]
    pub fn restart(self) -> Vec<String> {
        restart(&self.services(), launchd::kickstart)
    }

    /// Run one action from a service's own `report().actions` — the button model a GUI built off
    /// [`Self::report`] triggers by name rather than by a hardcoded list of its own. `args` is
    /// that action's own `args` field verbatim: `[service_id, verb]`.
    ///
    /// **Refuses the `app` service outright.** The control panel (`adi-app`) *is* the `app`
    /// service, so toggling it from inside a request that same process is answering would tear
    /// the process down mid-reply (`Service::enable`/`disable` bootout/restart a loaded unit) —
    /// exactly the hazard [`Self::restart`]'s own doc explains. A caller that needs to affect the
    /// panel's own process has to do it the way [`Self::restart`] and the platform-wide
    /// [`Self::enable`]/[`Self::disable`] are meant to be called: from something that outlives
    /// the request, never from directly inside this method.
    ///
    /// # Errors
    /// An unknown shape, the `app` service, an unknown service, or what that service's
    /// [`Service::run`] failed with.
    pub fn run_action(self, args: &[String]) -> Result<(), String> {
        let [id, verb] = args else {
            return Err(format!("expected [service, verb], got {args:?}"));
        };
        if id == "app" {
            return Err(
                "the app service can't be toggled in place — restart it instead".to_string(),
            );
        }
        self.services()
            .into_iter()
            .find(|svc| svc.id() == id)
            .ok_or_else(|| format!("no such service: {id}"))?
            .run(verb)
    }

    /// Live state across all services (`adi.status()`).
    #[must_use]
    pub fn report(self) -> Report {
        let (any_running, services) = report_on(&self.services());
        Report {
            any_running,
            services,
            setup: self.setup(),
        }
    }

    /// What still stands between this install and being usable.
    #[must_use]
    pub fn setup(self) -> SetupReport {
        let location_durable = install::current().is_durable();
        let dns = self.dns();
        // Asked in order, and each is only meaningful once the one before it holds: a route
        // written from a disk image points at binaries that will not be there, so a build that
        // cannot be installed from is reported as having neither grant rather than as having
        // grants that happen to be lying around from some other copy.
        let (dns_route, front_door) = if location_durable {
            (dns.dns_route_installed(), dns.front_door_installed())
        } else {
            (false, false)
        };
        // Only worth a probe where something is supposed to be listening: with no front door
        // installed the answer is already no, and this is on the status poll's path.
        let front_door_answering = front_door && dns.front_door_answering();
        SetupReport {
            location_durable,
            dns_route,
            front_door,
            front_door_answering,
            ready: location_durable && dns_route && front_door,
        }
    }
}

/// Enable every one of `services`, in order. One that fails does not keep the next from its turn.
fn enable_all(services: &[Box<dyn Service>]) -> Result<(), String> {
    let failures: Vec<String> = services
        .iter()
        .filter_map(|svc| svc.enable().err())
        .collect();
    if failures.is_empty() {
        Ok(())
    } else {
        Err(failures.join("\n"))
    }
}

/// [`Adi::restart`] of the running ones among `services`, by way of `kick`.
fn restart(
    services: &[Box<dyn Service>],
    kick: impl Fn(&str) -> Result<(), String>,
) -> Vec<String> {
    serving(services)
        .filter(|svc| svc.id() != "dns")
        .filter_map(|svc| match kick(&svc.label()) {
            Ok(()) => Some(svc.id().to_string()),
            Err(error) => {
                eprintln!("adi: {error}");
                None
            }
        })
        .collect()
}

/// Whether any of `services` is up, in the sense of [`serving`], and what each has to report.
fn report_on(services: &[Box<dyn Service>]) -> (bool, Vec<ServiceReport>) {
    let reports: Vec<ServiceReport> = services.iter().map(|svc| svc.report()).collect();
    let any_running = services
        .iter()
        .zip(&reports)
        .any(|(svc, report)| report.running && !svc.is_periodic());
    (any_running, reports)
}

#[cfg(test)]
mod tests {
    use std::cell::RefCell;
    use std::path::PathBuf;
    use std::rc::Rc;

    use super::*;

    /// A service that nothing on this machine backs. Its `enable` only notes that it was asked, and
    /// fails if `broken`.
    #[derive(Default)]
    struct Fake {
        id: &'static str,
        broken: bool,
        running: bool,
        asked: Rc<RefCell<Vec<&'static str>>>,
    }

    impl Service for Fake {
        fn id(&self) -> &'static str {
            self.id
        }
        fn name(&self) -> &'static str {
            self.id
        }
        fn label(&self) -> String {
            format!("test.{}", self.id)
        }
        fn status_path(&self) -> PathBuf {
            PathBuf::new()
        }
        fn log_path(&self) -> PathBuf {
            PathBuf::new()
        }
        fn program(&self) -> Vec<String> {
            Vec::new()
        }
        fn enable(&self) -> Result<(), String> {
            self.asked.borrow_mut().push(self.id);
            if self.broken {
                Err(format!("{} is not loaded", self.label()))
            } else {
                Ok(())
            }
        }
        fn is_periodic(&self) -> bool {
            self.id == "update"
        }
        fn is_running(&self) -> bool {
            self.running
        }
        /// The default asks launchd or its counterpart, and the machine has one.
        fn report(&self) -> ServiceReport {
            ServiceReport {
                id: self.id.to_string(),
                name: self.id.to_string(),
                enabled: true,
                running: self.running,
                detail: String::new(),
                problems: Vec::new(),
                actions: Vec::new(),
            }
        }
    }

    /// The services of a release install, of which those in `running` say that they run.
    fn registry(running: &[&str]) -> [Box<dyn Service>; 4] {
        ["dns", "app", "dashboards", "update"].map(|id| -> Box<dyn Service> {
            Box::new(Fake {
                id,
                running: running.contains(&id),
                ..Fake::default()
            })
        })
    }

    #[test]
    fn enabling_goes_on_past_a_failure_and_returns_all_of_them() {
        let asked = Rc::new(RefCell::new(Vec::new()));
        let services = [("dns", true), ("app", false), ("dashboards", true)].map(
            |(id, broken)| -> Box<dyn Service> {
                Box::new(Fake {
                    id,
                    broken,
                    asked: Rc::clone(&asked),
                    ..Fake::default()
                })
            },
        );

        assert_eq!(
            enable_all(&services),
            Err("test.dns is not loaded\ntest.dashboards is not loaded".to_string())
        );
        assert_eq!(*asked.borrow(), ["dns", "app", "dashboards"]);
        assert_eq!(enable_all(&services[1..2]), Ok(()));
    }

    /// What `POST /api/system/action` answers with, through [`Adi::run_action`].
    #[test]
    fn an_enable_action_fails_when_the_service_is_not_loaded() {
        let svc = Fake {
            id: "dashboards",
            broken: true,
            ..Fake::default()
        };
        assert_eq!(
            svc.run("enable"),
            Err("test.dashboards is not loaded".to_string())
        );
    }

    #[test]
    fn a_restart_leaves_dns_and_the_updater_alone() {
        let kicked = RefCell::new(Vec::new());
        let restarted = restart(
            &registry(&["dns", "app", "dashboards", "update"]),
            |label| {
                kicked.borrow_mut().push(label.to_string());
                Ok(())
            },
        );
        assert_eq!(*kicked.borrow(), ["test.app", "test.dashboards"]);
        assert_eq!(restarted, ["app", "dashboards"]);

        assert!(restart(&registry(&["dns", "update"]), |label| panic!("{label}")).is_empty());
    }

    #[test]
    fn a_restart_does_not_claim_a_service_that_was_down_or_would_not_restart() {
        let restarted = restart(&registry(&["app", "dashboards"]), |label| match label {
            "test.app" => Err("(from a test) test.app was not restarted".to_string()),
            _ => Ok(()),
        });
        assert_eq!(restarted, ["dashboards"]);
        assert_eq!(restart(&registry(&["app"]), |_| Ok(())), ["app"]);
    }

    #[test]
    fn a_scheduled_updater_is_nothing_that_runs() {
        let (any_running, reports) = report_on(&registry(&["update"]));
        assert!(!any_running);
        // Its own row still says so. The apps show it.
        assert!(reports.iter().any(|svc| svc.id == "update" && svc.running));

        assert!(report_on(&registry(&["dashboards", "update"])).0);
        assert!(!report_on(&registry(&[])).0);
    }

    // Every case below returns before touching a real service — `run_action` refuses `app` and
    // an unknown id before calling `Service::run`, so none of these can restart, install or
    // uninstall anything on the host these tests happen to run on.

    #[test]
    fn run_action_refuses_a_malformed_shape() {
        assert!(Adi::new().run_action(&[]).is_err());
        assert!(Adi::new().run_action(&["dns".to_string()]).is_err());
    }

    #[test]
    fn run_action_refuses_the_app_service_in_place() {
        let err = Adi::new()
            .run_action(&["app".to_string(), "disable".to_string()])
            .unwrap_err();
        assert!(err.contains("restart"), "{err}");
    }

    #[test]
    fn run_action_refuses_an_unknown_service() {
        let err = Adi::new()
            .run_action(&["ghost".to_string(), "enable".to_string()])
            .unwrap_err();
        assert!(err.contains("no such service"), "{err}");
    }
}
