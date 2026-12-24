//! Auto-update as an ADI service: the [`Update`] facade over the `adi-update` engine,
//! plus [`Updater`] — a *periodic* `LaunchAgent` (`family.adi.app.updater`) that runs
//! `adi-mono update run --quiet` at login and every few hours. One update swaps the
//! whole app bundle, so every bundled binary — including ones added by future
//! releases — ships in a single artifact with no updater changes.

use std::io::Write as _;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use adi_update::{Check, Engine, Error as UpdateError, State};
use serde::Serialize;

use crate::commands::Adi;
use crate::dashboards;
use crate::dns::sibling_binary;
use crate::launchd;
use crate::paths;
use crate::proc;
use crate::service::{Action, Service};
use crate::status::{self, DaemonStatus};

const LABEL: &str = "family.adi.app.updater";

/// How long the restarted stack gets to come back before the update is judged a failure and
/// rolled back. Generous: a cold start compiles nothing but does bind ports, read the store and
/// (on a node) wait for the mesh, the old dashboards supervisor may need half a minute to stop its
/// services, and a false rollback is worse than a slow one.
const HEALTH_TIMEOUT: Duration = Duration::from_secs(90);

/// How often the health check re-asks. Short enough that a healthy update finishes promptly.
const HEALTH_POLL: Duration = Duration::from_millis(500);

/// What `update run` did — the CLI prints it (or serializes it with `--json`).
#[derive(Debug, Clone, Serialize)]
#[serde(tag = "outcome", rename_all = "kebab-case")]
pub enum RunOutcome {
    UpToDate {
        installed: String,
        latest: String,
    },
    Installed {
        from: String,
        to: String,
        restarted: bool,
    },
    /// The new version installed but the stack didn't come back, so the previous one was put
    /// back and restarted. `from` is the version that failed.
    RolledBack {
        from: String,
        to: String,
        why: String,
    },
}

/// The update command surface (`adi.update().*`) — a zero-sized facade like `Dns`.
#[derive(Debug, Default, Clone, Copy)]
pub struct Update;

#[allow(clippy::unused_self)]
impl Update {
    #[must_use]
    pub fn new() -> Self {
        Self
    }

    /// Fetch the release manifest and compare against the installed app.
    ///
    /// # Errors
    /// [`UpdateError`] when the manifest can't be fetched or parsed.
    pub fn check(self) -> Result<Check, UpdateError> {
        Engine::open().check()
    }

    /// The persisted last check/install record.
    #[must_use]
    pub fn state(self) -> State {
        Engine::open().state()
    }

    /// Check and, when a newer version is published (or `force`), download + verify +
    /// install it. With `restart`, the running stack is moved onto the new binaries — and if
    /// it doesn't come back, the previous version is restored and restarted.
    ///
    /// # Errors
    /// Any [`UpdateError`]; a failed swap rolls the previous install back in place. A rollback
    /// that *itself* fails is an error rather than a [`RunOutcome`], because at that point the
    /// machine is running a version known to be broken and nobody should have to read past a
    /// success line to find that out.
    pub fn run(self, force: bool, restart: bool) -> Result<RunOutcome, UpdateError> {
        let engine = Engine::open();
        let check = engine.check()?;
        if !check.update_available && !force {
            return Ok(RunOutcome::UpToDate {
                installed: check.installed,
                latest: check.latest,
            });
        }

        // Snapshot before anything moves: only services that were *already* up are expected
        // back afterwards. Without this, a stack the user had deliberately stopped would read
        // as a failed update and roll back a release that is perfectly fine.
        let expected = if restart {
            running_services()
        } else {
            Vec::new()
        };

        let installed = engine.install(&check.manifest)?;
        if !restart {
            return Ok(RunOutcome::Installed {
                from: installed.from,
                to: installed.to,
                restarted: false,
            });
        }

        let old_supervisor = restart_onto(&installed.path);
        if let Err(why) = wait_healthy(&expected, old_supervisor) {
            engine.rollback(&installed, &why)?;
            // `installed.path` holds the previous version again — restart onto that.
            restart_onto(&installed.path);
            return Ok(RunOutcome::RolledBack {
                from: installed.to,
                to: installed.from,
                why,
            });
        }
        Ok(RunOutcome::Installed {
            from: installed.from,
            to: installed.to,
            restarted: true,
        })
    }
}

/// The ids of every managed service currently up — the health check's expectations.
fn running_services() -> Vec<String> {
    Adi::new()
        .services()
        .iter()
        .filter(|svc| svc.is_running())
        .map(|svc| svc.id().to_string())
        .collect()
}

/// Wait until every service in `expected` is running again, or give up after
/// [`HEALTH_TIMEOUT`] and name the ones still down. `old_supervisor` is what [`restart_onto`]
/// returned.
///
/// This is what stands between a bad release and a bricked machine: the supervisors restart a
/// crashing binary forever, so without a verdict here a broken update would sit in a crash loop
/// with no DNS, no front door, and no way left to deliver the fix.
fn wait_healthy(expected: &[String], old_supervisor: Option<i32>) -> Result<(), String> {
    if expected.is_empty() {
        return Ok(());
    }
    let services = Adi::new().services();
    let all_but = |up: &dyn Fn(&dyn Service) -> bool| -> Vec<String> {
        services
            .iter()
            .filter(|svc| expected.iter().any(|id| id == svc.id()) && !up(svc.as_ref()))
            .map(|svc| svc.name().to_string())
            .collect()
    };
    let started = Instant::now();
    let unchanged = wait_for_verdict(
        || all_but(&|svc| is_back(svc, old_supervisor)),
        || all_but(&|svc| svc.is_running()),
        || started.elapsed(),
        std::thread::sleep,
    )?;
    if !unchanged.is_empty() {
        note(&format!(
            "adi: {} still runs in its old process, which the update could not stop",
            unchanged.join(", ")
        ));
    }
    Ok(())
}

/// The wait of [`wait_healthy`]. `not_back` names the services it is still waiting for, `down` the
/// ones that do not answer. Returns those that answer, but from their old process.
///
/// Only the ones that are down are held against the release. An old supervisor that is still there
/// holds the verdict up, but does not decide it: every OS kills a job that does not stop, long
/// before [`HEALTH_TIMEOUT`]. What is left by then never was the job that this restarted, but for
/// example a hive that somebody runs by hand, and it would survive a rollback as well.
fn wait_for_verdict(
    not_back: impl Fn() -> Vec<String>,
    down: impl Fn() -> Vec<String>,
    waited: impl Fn() -> Duration,
    pause: impl Fn(Duration),
) -> Result<Vec<String>, String> {
    while !not_back().is_empty() {
        if waited() < HEALTH_TIMEOUT {
            pause(HEALTH_POLL);
            continue;
        }
        let down = down();
        if down.is_empty() {
            return Ok(not_back());
        }
        return Err(format!(
            "{} did not come back within {}s of the restart",
            down.join(", "),
            HEALTH_TIMEOUT.as_secs()
        ));
    }
    Ok(Vec::new())
}

/// Whether `svc` is up after the restart, and if it is the supervisor, whether that is a new one.
fn is_back(svc: &dyn Service, old_supervisor: Option<i32>) -> bool {
    if svc.label() != dashboards::label() {
        return svc.is_running();
    }
    // A hive deletes its status file a moment before it exits, hence the second look at the old one.
    let now = dashboards::running_pid()
        .or_else(|| old_supervisor.filter(|pid| status::process_alive(*pid)));
    // After `now`: once the old process is gone, only a new one can answer.
    let port_answers = svc.is_running();
    came_back(old_supervisor, now, port_answers)
}

/// Whether the supervisor is up on the new build. `old` is the process that was told to stop, `now`
/// the one there is.
///
/// An answering port is not enough, because `old` goes on answering until the last of its services
/// has stopped. It has to do where one of the two is not known: a new supervisor that keeps its
/// status file elsewhere, or could not write it, is no reason to roll a release back.
fn came_back(old: Option<i32>, now: Option<i32>, port_answers: bool) -> bool {
    port_answers && (old.is_none() || now != old)
}

/// The bundled CLI inside an install — `Contents/Resources/adi-mono` in a macOS bundle, or
/// the binary directory itself on a node.
fn mono_in(install: &Path) -> PathBuf {
    let file = format!("{}{}", crate::BIN_NAME, std::env::consts::EXE_SUFFIX);
    if cfg!(target_os = "macos") {
        install.join("Contents/Resources").join(file)
    } else {
        install.join(file)
    }
}

/// Move the running stack onto the freshly-swapped install:
///
/// * kickstart the per-user services ([`labels_to_restart`]) through whichever supervisor this
///   OS uses — launchd, `systemd --user`, or Task Scheduler; no password;
/// * on macOS the root front door is **not** touched here — it watches its own binary
///   (`ADI_WATCH_SELF`, see `adi-hive`) and exits once the bundle changes, so
///   launchd's `KeepAlive` respawns the new build without an admin prompt;
/// * relaunch the menu-bar app if it was running (macOS only — a node is headless);
/// * run the **new** `adi-mono up` to reconcile — this is what enables services a
///   newer version introduces, so future additions need no updater changes.
///
/// Returns the pid that the dashboards supervisor had until then, if it was restarted.
fn restart_onto(app: &Path) -> Option<i32> {
    let labels = labels_to_restart(
        &Adi::new().services(),
        app,
        launchd::is_loaded,
        launchd::installed_program,
    );
    let old_supervisor = restart_each(&labels, dashboards::running_pid, |label| {
        if let Err(error) = launchd::kickstart(label) {
            note(&format!("adi: {error}"));
        }
    });
    if cfg!(target_os = "macos") {
        relaunch_menubar(app);
    }
    let mono = mono_in(app);
    if mono.exists() {
        let up = proc::run(&[mono.to_string_lossy().as_ref(), "up"]);
        let said = up.text.trim();
        if !up.ok() {
            note(&format!(
                "adi: post-update `{} up` failed: {said}",
                crate::BIN_NAME
            ));
        } else if !said.is_empty() {
            note(said);
        }
    }
    old_supervisor
}

/// The labels of the services to restart onto the update in `install`, in the order of `services`:
/// the ones that are loaded and meant to stay up.
///
/// Not the updater: this code runs in that job, and would be killed before the health check. And
/// not the supervisor if it runs a program from outside `install`, as on a machine with a build of
/// its own: the update has not changed that program, and a restart takes every dashboard and dev
/// server down with it. Where the program is not known, it is restarted.
fn labels_to_restart(
    services: &[Box<dyn Service>],
    install: &Path,
    is_loaded: impl Fn(&str) -> bool,
    program: impl Fn(&str) -> Option<PathBuf>,
) -> Vec<String> {
    let runs_another_build = |label: &str| {
        label == dashboards::label()
            && program(label).is_some_and(|program| !is_inside(&program, install))
    };
    services
        .iter()
        .filter(|svc| !svc.is_periodic())
        .map(|svc| svc.label())
        .filter(|label| is_loaded(label) && !runs_another_build(label))
        .collect()
}

/// Whether `program` is part of `install`, also if there is a link on the way to one of them.
fn is_inside(program: &Path, install: &Path) -> bool {
    let real = |path: &Path| path.canonicalize().unwrap_or_else(|_| path.to_path_buf());
    program.starts_with(install) || real(program).starts_with(real(install))
}

/// Restart every one of `labels`, and return the pid that the supervisor among them had before.
fn restart_each(
    labels: &[String],
    supervisor_pid: impl Fn() -> Option<i32>,
    restart: impl Fn(&str),
) -> Option<i32> {
    let mut old_supervisor = None;
    for label in labels {
        if *label == dashboards::label() {
            // Not after the loop, where this can be the pid of the new one.
            old_supervisor = supervisor_pid();
        }
        restart(label);
    }
    old_supervisor
}

/// Print to stderr, which is the updater's log.
///
/// `eprintln!` would panic if nobody reads it any more, and end the update before its health check:
/// when the menu-bar app has started this, [`relaunch_menubar`] has just made it quit.
fn note(text: &str) {
    let _ = writeln!(std::io::stderr(), "{text}");
}

/// If the menu-bar app is running, terminate it (plain SIGTERM — never Apple Events,
/// which would trigger a TCC automation prompt) and reopen it from the new bundle.
fn relaunch_menubar(app: &Path) {
    let exe = app.join("Contents/MacOS/ADI");
    let exe = exe.to_string_lossy().into_owned();
    if !proc::run(&["/usr/bin/pgrep", "-f", &exe]).ok() {
        return;
    }
    let _ = proc::run(&["/usr/bin/pkill", "-TERM", "-f", &exe]);
    for _ in 0..50 {
        if !proc::run(&["/usr/bin/pgrep", "-f", &exe]).ok() {
            break;
        }
        std::thread::sleep(std::time::Duration::from_millis(100));
    }
    let _ = proc::run(&["/usr/bin/open", &app.to_string_lossy()]);
}

/// The background auto-updater as a service row. A periodic one-shot job, not a
/// daemon — "running" mirrors whether it's scheduled, and the detail line summarizes
/// the last check from `update/state.json`.
#[derive(Debug, Default, Clone, Copy)]
pub struct Updater;

impl Updater {
    #[must_use]
    pub fn new() -> Self {
        Self
    }
}

impl Service for Updater {
    fn id(&self) -> &'static str {
        "update"
    }
    fn name(&self) -> &'static str {
        "Updates"
    }
    fn label(&self) -> String {
        LABEL.to_string()
    }
    fn status_path(&self) -> PathBuf {
        adi_config::Config::open()
            .module("update")
            .raw_path("state.json")
    }
    fn log_path(&self) -> PathBuf {
        paths::logs_dir().join("adi-updater.log")
    }

    /// The agent runs the bundled CLI itself: `adi-mono update run --quiet`.
    fn program(&self) -> Vec<String> {
        vec![
            sibling_binary(crate::BIN_NAME, "ADI_MONO_BIN"),
            "update".to_string(),
            "run".to_string(),
            "--quiet".to_string(),
        ]
    }

    /// Periodic install: `StartInterval` from the updater settings instead of `KeepAlive`.
    fn enable(&self) -> Result<(), String> {
        let interval = Engine::open().settings().check_interval_secs();
        let scheduled = launchd::enable_periodic(
            &self.label(),
            &self.program(),
            &self.log_path().to_string_lossy(),
            &self.env(),
            interval,
        );
        self.on_enable();
        scheduled
    }

    fn is_periodic(&self) -> bool {
        true
    }

    /// A one-shot job has no long-lived PID; scheduled == running.
    fn is_running(&self) -> bool {
        launchd::is_loaded(&self.label())
    }

    fn detail(&self, _status: Option<&DaemonStatus>) -> String {
        detail_line(&Engine::open().state())
    }

    fn extra_actions(&self) -> Vec<Action> {
        vec![Action {
            id: "check".to_string(),
            title: "Check for updates now".to_string(),
            args: vec!["update".to_string(), "run".to_string()],
        }]
    }
}

/// One human line for the GUI row, from the persisted state.
fn detail_line(state: &State) -> String {
    let installed = state.installed_version.as_deref().unwrap_or("?");
    match state.last_outcome.as_deref() {
        Some("update-available") => format!(
            "Update {} available",
            state.latest_version.as_deref().unwrap_or("?")
        ),
        Some("installed") => format!("Updated to {installed}"),
        Some("rolled-back") => format!("{installed} · an update was rolled back"),
        Some("error") => format!("{installed} · last check failed"),
        Some("up-to-date") => format!("{installed} · up to date"),
        _ => "Auto-update scheduled".to_string(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn detail_line_covers_every_outcome() {
        let mut state = State {
            installed_version: Some("0.1.0".to_string()),
            latest_version: Some("0.2.0".to_string()),
            ..State::default()
        };
        assert_eq!(detail_line(&state), "Auto-update scheduled");

        state.last_outcome = Some("up-to-date".to_string());
        assert_eq!(detail_line(&state), "0.1.0 · up to date");

        state.last_outcome = Some("update-available".to_string());
        assert_eq!(detail_line(&state), "Update 0.2.0 available");

        state.last_outcome = Some("installed".to_string());
        assert_eq!(detail_line(&state), "Updated to 0.1.0");

        state.last_outcome = Some("error".to_string());
        assert_eq!(detail_line(&state), "0.1.0 · last check failed");

        state.last_outcome = Some("rolled-back".to_string());
        assert_eq!(detail_line(&state), "0.1.0 · an update was rolled back");
    }

    #[test]
    fn the_cli_is_found_where_this_platform_keeps_it() {
        let install = std::path::Path::new("/tmp/install");
        let mono = mono_in(install);
        assert!(mono.starts_with(install));
        assert_eq!(
            mono.file_stem().and_then(|s| s.to_str()),
            Some(crate::BIN_NAME)
        );
        // The macOS payload is a bundle; every other platform installs loose binaries.
        assert_eq!(
            mono.parent() == Some(install),
            !cfg!(target_os = "macos"),
            "a bundle nests the CLI under Contents/Resources, a node package does not"
        );
    }

    #[test]
    fn an_empty_expectation_set_is_healthy_without_waiting() {
        // Nothing was running before the update, so nothing has to come back — and the check
        // must not sit through its timeout deciding that.
        let started = std::time::Instant::now();
        assert!(wait_healthy(&[], None).is_ok());
        assert!(started.elapsed() < HEALTH_TIMEOUT);
    }

    const INSTALL: &str = "/Applications/ADI.app";

    /// What [`restart_onto`] restarts after an update of [`INSTALL`], if `loaded` says which services
    /// are loaded and all of them run `program`.
    fn restarted(loaded: impl Fn(&str) -> bool, program: Option<&str>) -> Vec<String> {
        let services: [Box<dyn Service>; 4] = [
            Box::new(crate::dns::Dns::new()),
            Box::new(crate::app::App::new()),
            Box::new(dashboards::Dashboards::new()),
            Box::new(Updater::new()),
        ];
        labels_to_restart(&services, Path::new(INSTALL), loaded, |_| {
            program.map(PathBuf::from)
        })
    }

    #[test]
    fn an_update_restarts_all_that_stays_up_and_never_itself() {
        let bundled = format!("{INSTALL}/Contents/Resources/adi-hive");
        let all = [
            crate::dns::label(),
            crate::app::label(),
            dashboards::label(),
        ];
        assert_eq!(restarted(|_| true, Some(&bundled)), all);
        // An installed definition that cannot be read may well name the new build.
        assert_eq!(restarted(|_| true, None), all);
    }

    #[test]
    fn an_update_leaves_a_service_that_is_off_alone() {
        let panel = crate::app::label();
        assert_eq!(
            restarted(|label| label != panel, None),
            [crate::dns::label(), dashboards::label()]
        );
        assert!(restarted(|_| false, None).is_empty());
    }

    #[test]
    fn an_update_leaves_a_supervisor_that_runs_another_build_alone() {
        for program in [
            "/Users/n/adi-family/target/release/adi-hive",
            "/Applications/ADI.app.old/Contents/Resources/adi-hive",
        ] {
            assert_eq!(
                restarted(|_| true, Some(program)),
                [crate::dns::label(), crate::app::label()],
                "{program}"
            );
        }
    }

    #[cfg(unix)]
    #[test]
    fn a_link_does_not_make_an_install_look_like_another_build() {
        let dir = std::env::temp_dir().join(format!("adi-core-update-link-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let (real, link) = (dir.join("adi-1.2"), dir.join("adi"));
        std::fs::create_dir_all(&real).expect("the install");
        std::fs::write(real.join("adi-hive"), "").expect("its adi-hive");
        std::os::unix::fs::symlink(&real, &link).expect("a link to it");

        let by_link = is_inside(&link.join("adi-hive"), &real);
        let by_path = is_inside(&real.join("adi-hive"), &link);
        let elsewhere = is_inside(&real.join("adi-hive"), &dir.join("other"));
        let _ = std::fs::remove_dir_all(&dir);

        assert!(by_link && by_path);
        assert!(!elsewhere);
    }

    #[test]
    fn the_old_supervisor_does_not_pass_for_the_new_one() {
        let (old, new) = (Some(100), Some(200));
        assert!(!came_back(old, old, true), "its port still answers");
        assert!(came_back(old, new, true));
        assert!(!came_back(old, new, false));
        assert!(!came_back(old, None, false), "the new one did not start");
    }

    /// Otherwise a good release is rolled back, at every check for as long as it is the latest one.
    #[test]
    fn a_supervisor_with_an_unknown_pid_is_judged_by_its_port() {
        let (old, new) = (Some(100), Some(200));
        assert!(came_back(old, None, true), "the old one is gone");
        for now in [new, None] {
            assert!(came_back(None, now, true));
            assert!(!came_back(None, now, false));
        }
    }

    #[test]
    fn the_supervisor_is_identified_before_it_is_told_to_stop() {
        let labels = [crate::app::label(), dashboards::label()];
        let pid = std::cell::Cell::new(100);
        let old = restart_each(
            &labels,
            || Some(pid.get()),
            |label| {
                if label == dashboards::label() {
                    pid.set(200);
                }
            },
        );
        assert_eq!(old, Some(100));

        let old = restart_each(&labels[..1], || Some(100), |_| {});
        assert_eq!(old, None, "the supervisor was not among them");
    }

    /// Run [`wait_for_verdict`] on a clock that only its own pauses move. `at` says what is not back
    /// yet, and what is down, that long after the restart. Returns also when the verdict fell.
    fn verdict<'a>(
        at: impl Fn(Duration) -> (&'a [&'a str], &'a [&'a str]),
    ) -> (Result<Vec<String>, String>, Duration) {
        let names = |names: &[&str]| names.iter().map(ToString::to_string).collect();
        let clock = std::cell::Cell::new(Duration::ZERO);
        let verdict = wait_for_verdict(
            || names(at(clock.get()).0),
            || names(at(clock.get()).1),
            || clock.get(),
            |pause| clock.set(clock.get() + pause),
        );
        (verdict, clock.get())
    }

    #[test]
    fn an_update_is_healthy_as_soon_as_everything_is_back() {
        let new_one_is_up = Duration::from_secs(20);
        let (verdict, after) = verdict(|now| {
            if now < new_one_is_up {
                (&["Dashboards"], &[])
            } else {
                (&[], &[])
            }
        });
        assert_eq!(verdict, Ok(Vec::new()));
        assert_eq!(after, new_one_is_up);
    }

    #[test]
    fn a_service_that_does_not_answer_condemns_the_update() {
        let (verdict, after) = verdict(|_| (&["Dashboards", "Control panel"], &["Control panel"]));
        let why = verdict.expect_err("the control panel is down");
        assert!(why.starts_with("Control panel did not come back"), "{why}");
        assert_eq!(after, HEALTH_TIMEOUT);
    }

    /// A hive that somebody started by hand has the port and the status file. No restart of the job
    /// ends it, and no rollback either.
    #[test]
    fn an_old_supervisor_that_never_stops_does_not_condemn_the_update() {
        let (verdict, after) = verdict(|_| (&["Dashboards"], &[]));
        assert_eq!(verdict, Ok(vec!["Dashboards".to_string()]));
        assert_eq!(after, HEALTH_TIMEOUT);
    }

    #[test]
    fn updater_program_is_the_cli_run_quietly() {
        let program = Updater::new().program();
        // The resolved binary is the CLI itself — `adi-mono` on Unix, `adi-mono.exe` on Windows,
        // where `sibling_binary` appends the executable suffix.
        let file = std::path::Path::new(&program[0])
            .file_stem()
            .and_then(|s| s.to_str())
            .unwrap_or(&program[0]);
        assert_eq!(file, crate::BIN_NAME);
        assert_eq!(&program[1..], ["update", "run", "--quiet"]);
    }
}
