//! The `Service` trait every managed service conforms to, plus the report types the GUI
//! renders. Default trait methods drive the launchd lifecycle uniformly, so adding a
//! service is data, not new control flow.

use std::path::PathBuf;

use serde::Serialize;

use adi_config::Flavor;

use crate::launchd;
use crate::status::{self, DaemonStatus};

/// One selectable action for a service; `args` is the argv to invoke on the `adi-mono` CLI to perform it.
#[derive(Debug, Clone, Serialize)]
pub struct Action {
    pub id: String,
    pub title: String,
    pub args: Vec<String>,
}

/// A service's live state plus its available actions — one row in the GUI.
#[derive(Debug, Clone, Serialize)]
pub struct ServiceReport {
    pub id: String,
    pub name: String,
    pub enabled: bool,
    pub running: bool,
    pub detail: String,
    /// What is wrong with a service that is nonetheless running — each one a sentence, already
    /// folded into [`detail`](Self::detail). Empty is healthy. "Its port answers" was the whole
    /// of `running`, and a control panel whose await scheduler had been dead for eleven hours
    /// answered its port the entire time.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub problems: Vec<String>,
    pub actions: Vec<Action>,
}

/// The ones of `services` that are up: what a restart bounces, and what an update expects back.
///
/// A periodic job is never among them. That it is running says that it is scheduled, and with
/// everything else down it still says so.
pub(crate) fn serving(services: &[Box<dyn Service>]) -> impl Iterator<Item = &dyn Service> {
    services
        .iter()
        .map(AsRef::as_ref)
        .filter(|svc| !svc.is_periodic() && svc.is_running())
}

pub trait Service {
    /// Short, stable id and CLI namespace (e.g. `dns` → `adi-mono dns …`).
    fn id(&self) -> &'static str;
    fn name(&self) -> &'static str;
    /// Supervisor label, namespaced under the flavour's prefix (`family.adi.app.*` for the
    /// real install). Build it with [`adi_config::Flavor::label`] rather than a literal, or a
    /// second install's services will be installed over the first's.
    fn label(&self) -> String;
    fn status_path(&self) -> PathBuf;
    fn log_path(&self) -> PathBuf;

    /// Full argv (binary + args); may write a config file as a side effect.
    fn program(&self) -> Vec<String>;

    /// The environment the supervisor starts the service with.
    ///
    /// Always carries the resolved [`adi_config::Flavor`]. A service launchd starts at login
    /// gets a bare environment, so without this it would resolve the *default* identity and a
    /// dev install's services would come up pointed at the real install's store, ports and
    /// zone. Overriding this method should extend the result rather than replace it.
    fn env(&self) -> Vec<(String, String)> {
        let mut env = vec![("RUST_LOG".to_string(), "info".to_string())];
        env.extend(
            Flavor::current()
                .env()
                .into_iter()
                .map(|(k, v)| (k.to_string(), v)),
        );
        env
    }

    fn on_enable(&self) {}
    fn on_disable(&self) {}

    /// Human status line shown when the service is running.
    fn detail(&self, status: Option<&DaemonStatus>) -> String {
        status.map_or_else(String::new, |s| format!("Running · {}", s.bound_addr))
    }

    /// What is wrong with this service although it is running — see
    /// [`ServiceReport::problems`]. Asked only of a running service.
    fn problems(&self) -> Vec<String> {
        Vec::new()
    }

    /// Service-specific actions beyond the universal enable/disable toggle.
    fn extra_actions(&self) -> Vec<Action> {
        Vec::new()
    }

    /// Perform one of this service's actions by verb — `args[1]` of the `Action` a caller read
    /// off [`Self::report`] (`args[0]`, the service id, is how [`crate::Adi::run_action`] finds
    /// the service before this is ever called). The universal toggle every service gets; a
    /// service whose [`Self::extra_actions`] offers more overrides this to also handle its own,
    /// falling through to this default for `enable`/`disable`.
    ///
    /// # Errors
    /// A verb this service does not recognise, or what [`Self::enable`] failed with.
    fn run(&self, verb: &str) -> Result<(), String> {
        match verb {
            "enable" => self.enable(),
            "disable" => {
                self.disable();
                Ok(())
            }
            other => Err(format!("{}: no such action `{other}`", self.id())),
        }
    }

    // MARK: lifecycle — uniform across services; only the data above differs.

    /// Install the service and (re)start it.
    ///
    /// # Errors
    /// Why the OS supervisor does not have it loaded now, even if it had before.
    /// [`on_enable`](Self::on_enable) runs in that case too.
    fn enable(&self) -> Result<(), String> {
        let program = self.program();
        let loaded = launchd::enable(
            &self.label(),
            &program,
            &self.log_path().to_string_lossy(),
            &self.env(),
        );
        self.on_enable();
        loaded
    }

    /// Enable the service **only if it isn't already loaded**, so a launch-time bootstrap
    /// never bootouts/restarts a running service (critical for the DNS, which must not be
    /// interrupted). When already loaded, just re-run the idempotent [`on_enable`](Self::on_enable)
    /// so any one-time side effects (e.g. the DNS route/front-door install) are in place —
    /// those are themselves guarded, so this stays a no-op on a fully-provisioned machine.
    ///
    /// # Errors
    /// As for [`enable`](Self::enable).
    fn ensure_enabled(&self) -> Result<(), String> {
        if launchd::is_loaded(&self.label()) {
            self.on_enable();
            Ok(())
        } else {
            self.enable()
        }
    }

    fn disable(&self) {
        launchd::disable(&self.label());
        self.on_disable();
    }

    /// Whether this is a job that runs every few hours and ends again, not a process that stays up.
    ///
    /// For such a job [`is_running`](Self::is_running) says that it is scheduled. And a restart is
    /// not harmless: it starts one more run, and kills the one that may be in progress.
    fn is_periodic(&self) -> bool {
        false
    }

    /// Whether the service is currently up. Defaults to "its status file names a live
    /// PID"; a service without a status file (e.g. the control panel) overrides this to
    /// probe differently (e.g. whether its port is listening).
    fn is_running(&self) -> bool {
        status::read(&self.status_path()).is_some_and(|s| status::process_alive(s.pid))
    }

    /// Build this service's live report: loaded state, running PID, status line, and actions.
    fn report(&self) -> ServiceReport {
        let enabled = launchd::is_loaded(&self.label());
        let status = status::read(&self.status_path());
        let running = self.is_running();

        let problems = if running { self.problems() } else { Vec::new() };
        let detail = if running {
            let detail = self.detail(status.as_ref());
            if problems.is_empty() {
                detail
            } else {
                format!("{detail} · DEGRADED: {}", problems.join("; "))
            }
        } else if enabled {
            "Enabled · starting…".to_string()
        } else {
            "Stopped".to_string()
        };

        let toggle = Action {
            id: "toggle".to_string(),
            title: format!(
                "{} {}",
                if enabled { "Disable" } else { "Enable" },
                self.name()
            ),
            args: vec![
                self.id().to_string(),
                if enabled { "disable" } else { "enable" }.to_string(),
            ],
        };
        let mut actions = vec![toggle];
        actions.extend(self.extra_actions());

        ServiceReport {
            id: self.id().to_string(),
            name: self.name().to_string(),
            enabled,
            running,
            detail,
            problems,
            actions,
        }
    }
}
