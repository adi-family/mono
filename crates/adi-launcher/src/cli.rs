//! The bridge to `adi-core`, through the `adi-mono` CLI sitting next to this executable.
//!
//! Deliberately the same arrangement as the macOS app's `Core.swift`: the launcher owns no
//! service, route or config logic of its own — every action is `adi-mono <args>` and all live
//! state is the JSON of `adi-mono status --json`. One definition of "running", in Rust, in
//! `adi-core`; nothing here can drift from it. Only [`Report::panel_answers`] asks the panel
//! itself, and only whether such a report still holds.

use std::io::Read;
use std::net::{Ipv4Addr, SocketAddr, TcpStream};
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::mpsc::{self, Receiver};
use std::thread;
use std::time::Duration;

use serde::Deserialize;

#[cfg(windows)]
use crate::supervise::Job;

/// The CLI's file name. Slated to be renamed to `adi`; this constant and
/// `crates/adi-cli/Cargo.toml`'s `[[bin]] name` are the two places that decide it.
pub const BINARY: &str = "adi-mono";

/// The zone this install serves. Windows ships the release flavour only — there is no
/// `ADI Dev.exe` to keep off the real install, which is what the macOS bundle's `ADIDomain`
/// key exists to prevent.
pub const DOMAIN: &str = "adi";

/// How long the panel has to take a connection, which is what `adi-core` gives it too. It does so
/// at once if it is there; the limit is for when it is not, because Windows knocks at a closed port
/// for a second or two before it says so.
const PANEL_PATIENCE: Duration = Duration::from_millis(300);

/// Codable mirror of what `adi-mono status --json` emits (see `crates/adi-core/src/commands.rs`).
/// Only the fields the tray actually renders; serde ignores the rest, so a new service or action
/// appearing in the core needs no change here.
#[derive(Debug, Default, Clone, Deserialize)]
pub struct Report {
    #[serde(default)]
    pub any_running: bool,
    #[serde(default)]
    pub services: Vec<Service>,
    #[serde(default)]
    pub setup: Setup,
}

#[derive(Debug, Default, Clone, Deserialize)]
pub struct Service {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub enabled: bool,
    #[serde(default)]
    pub detail: String,
}

/// What still has to happen before `http://app.adi/` resolves. On Windows that is one thing —
/// the NRPT rule — and it is optional: the panel is always reachable on its loopback port.
#[derive(Debug, Default, Clone, Deserialize)]
pub struct Setup {
    #[serde(default)]
    pub dns_route: bool,
}

impl Report {
    /// True when at least one service is enabled, whether or not it has come up yet — the
    /// difference between "Off" and "Starting…".
    pub fn any_enabled(&self) -> bool {
        self.services.iter().any(|s| s.enabled)
    }

    /// Where to send the browser.
    ///
    /// The friendly name only once the route is actually installed: opening `http://app.adi/`
    /// on a machine without the NRPT rule lands on a browser error page, which reads as "ADI is
    /// broken" rather than "one optional step was skipped". Without it, the panel's own loopback
    /// port — read from the `app` service's detail line, because the port is allocated by the
    /// ports registry and never hard-coded.
    pub fn dashboard_url(&self) -> String {
        if self.setup.dns_route {
            return format!("https://app.{DOMAIN}/");
        }
        self.app_port().map_or_else(
            || format!("https://app.{DOMAIN}/"),
            |p| format!("http://127.0.0.1:{p}/"),
        )
    }

    /// Whether the panel answers on the port that this report gives it. Blocks for
    /// [`PANEL_PATIENCE`] at most.
    ///
    /// Not a second definition of "running": a yes says that the report still holds, and a no only
    /// that it takes a new one to know.
    pub fn panel_answers(&self) -> bool {
        self.app_port().is_some_and(|port| {
            let panel = SocketAddr::from((Ipv4Addr::LOCALHOST, port));
            TcpStream::connect_timeout(&panel, PANEL_PATIENCE).is_ok()
        })
    }

    /// The loopback port from the `app` service's `detail` (`127.0.0.1:<port>`).
    fn app_port(&self) -> Option<u16> {
        let detail = &self.services.iter().find(|s| s.id == "app")?.detail;
        let rest = detail.split("127.0.0.1:").nth(1)?;
        let digits: String = rest.chars().take_while(char::is_ascii_digit).collect();
        digits.parse().ok()
    }
}

/// The bundled CLI, resolved as a sibling of this executable — the same rule `adi-core` uses to
/// find the daemons (`sibling_binary`), so the whole install stays relocatable: what matters is
/// that the five files sit in one directory, not which directory it is.
pub fn binary_path() -> PathBuf {
    let name = format!("{BINARY}{}", std::env::consts::EXE_SUFFIX);
    std::env::current_exe()
        .ok()
        .and_then(|exe| exe.parent().map(|dir| dir.join(&name)))
        .unwrap_or_else(|| PathBuf::from(name))
}

/// Run `adi-mono <args>` to completion; the exit status and its combined output.
///
/// Blocking, and every caller runs it on a thread of its own: `up` starts four services and
/// `dns install-route` waits on a UAC prompt, neither of which may stall the message loop —
/// a tray icon that stops answering is a hung app.
pub fn run(args: &[&str]) -> (i32, String) {
    let mut command = Command::new(binary_path());
    command.args(args);
    no_console(&mut command);
    match command.output() {
        Ok(out) => {
            let mut text = String::from_utf8_lossy(&out.stdout).into_owned();
            text.push_str(&String::from_utf8_lossy(&out.stderr));
            (out.status.code().unwrap_or(-1), text)
        }
        Err(e) => (-1, format!("could not run {BINARY}: {e}")),
    }
}

/// `adi-mono status --json`, decoded. `None` when the CLI could not be run, took longer than
/// `limit` or said something this build does not understand — the caller keeps the last good
/// report rather than blinking the tray to "Off" on one failed poll.
pub fn report(limit: Duration) -> Option<Report> {
    let mut command = Command::new(binary_path());
    command.args(["status", "--json"]);
    no_console(&mut command);
    let output = Running::start(&mut command)?.output(limit)?;
    serde_json::from_slice(&output).ok()
}

/// A command that is stopped when this is dropped.
///
/// On Windows together with everything it has started: a status call that hangs is most likely
/// one waiting for its `schtasks` or `tasklist`, which would stay behind if only the CLI went.
struct Running {
    child: Child,
    output: Receiver<Vec<u8>>,
    #[cfg(windows)]
    tree: Option<Job>,
}

impl Running {
    fn start(command: &mut Command) -> Option<Self> {
        let mut child = command
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .ok()?;
        #[cfg(windows)]
        let tree = Job::create().inspect(|job| {
            use std::os::windows::io::AsRawHandle;
            job.adopt(child.as_raw_handle());
        });
        let mut stdout = child.stdout.take()?;
        let (done, output) = mpsc::channel();
        thread::spawn(move || {
            let mut bytes = Vec::new();
            if stdout.read_to_end(&mut bytes).is_ok() {
                let _ = done.send(bytes);
            }
        });
        Some(Self {
            child,
            output,
            #[cfg(windows)]
            tree,
        })
    }

    /// What it has printed, once it has ended. `None` if it failed or is not done within `limit`.
    fn output(mut self, limit: Duration) -> Option<Vec<u8>> {
        let output = self.output.recv_timeout(limit).ok()?;
        self.child.wait().ok()?.success().then_some(output)
    }
}

impl Drop for Running {
    fn drop(&mut self) {
        #[cfg(windows)]
        drop(self.tree.take());
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

/// Keep a spawned CLI from flashing a console window on screen.
///
/// This process has no console of its own (`windows_subsystem = "windows"`), so a child that
/// wants one gets a brand new window — a black rectangle that appears and vanishes on every
/// status poll.
#[cfg(windows)]
fn no_console(command: &mut Command) {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    command.creation_flags(CREATE_NO_WINDOW);
}

#[cfg(not(windows))]
fn no_console(_command: &mut Command) {}

#[cfg(test)]
mod tests {
    use std::env;
    use std::io::{ErrorKind, Write};
    use std::net::TcpListener;

    use super::*;

    /// Set for the copy of this test binary that stands in for a CLI that hangs: the address of
    /// the test that has started it.
    const HANG: &str = "ADI_LAUNCHER_TEST_HANG";

    /// More than any healthy machine needs, so that running out of it is a failure and not a race.
    const AGES: Duration = Duration::from_secs(60);

    fn report_from(json: &str) -> Report {
        serde_json::from_str(json).expect("status json")
    }

    fn this_binary() -> Command {
        Command::new(env::current_exe().expect("the test binary"))
    }

    fn cli_that_hangs(address: &str) -> Command {
        let mut command = this_binary();
        command
            .args(["--exact", "cli::tests::stands_in_for_a_cli_that_hangs"])
            .env(HANG, address);
        command
    }

    /// Nothing at all in an ordinary run. In the copy with [`HANG`] set it sits there until it is
    /// stopped or the test that has started it is gone, and says so if neither happens in ages. A
    /// byte from the test has it hang the way the CLI does, in the wait for a program of its own.
    #[test]
    fn stands_in_for_a_cli_that_hangs() {
        let Ok(address) = env::var(HANG) else { return };
        let mut line = TcpStream::connect(&address).expect("the test is listening");
        line.set_read_timeout(Some(AGES)).expect("a read timeout");
        if matches!(line.read(&mut [0]), Ok(1)) {
            let _ = cli_that_hangs(&address).status();
        }
        let _ = line.write(&[0]);
    }

    /// The test's end of the line to the next stand-in that hangs.
    fn next_line(listener: &TcpListener) -> TcpStream {
        let listener = listener.try_clone().expect("a second handle");
        let (accepted, line) = mpsc::channel();
        thread::spawn(move || accepted.send(listener.accept()));
        let (line, _) = line
            .recv_timeout(AGES)
            .expect("the stand-in gets as far as hanging")
            .expect("a connection");
        line.set_read_timeout(Some(AGES)).expect("a read timeout");
        line
    }

    /// The other end of a line closes with the stand-in, and with nothing else.
    fn assert_stopped(mut line: TcpStream) {
        match line.read(&mut [0]) {
            Ok(0) => {}
            Err(e) if e.kind() == ErrorKind::ConnectionReset => {}
            still_there => panic!("the call goes on after its limit: {still_there:?}"),
        }
    }

    #[test]
    fn a_call_that_hangs_is_stopped_at_the_limit() {
        let listener = TcpListener::bind(("127.0.0.1", 0)).expect("a port");
        let address = listener.local_addr().expect("its address").to_string();
        let call = Running::start(&mut cli_that_hangs(&address)).expect("the stand-in starts");
        let line = next_line(&listener);

        assert_eq!(call.output(Duration::ZERO), None);
        assert_stopped(line);
    }

    /// On Windows only, because nothing elsewhere stops more than the CLI itself.
    #[cfg(windows)]
    #[test]
    fn a_call_that_hangs_is_stopped_with_the_program_it_waits_for() {
        let listener = TcpListener::bind(("127.0.0.1", 0)).expect("a port");
        let address = listener.local_addr().expect("its address").to_string();
        let call = Running::start(&mut cli_that_hangs(&address)).expect("the stand-in starts");
        let mut cli = next_line(&listener);
        // Only now, because what the stand-in starts before it is in the job stays out of it.
        cli.write_all(&[0]).expect("the stand-in is there");
        let schtasks = next_line(&listener);

        assert_eq!(call.output(Duration::ZERO), None);
        assert_stopped(cli);
        assert_stopped(schtasks);
    }

    #[test]
    fn a_call_that_ends_in_time_gives_what_it_printed() {
        let call = Running::start(this_binary().arg("--list")).expect("starts");
        let output = call.output(AGES).expect("ends");
        let output = String::from_utf8_lossy(&output);
        assert!(
            output.contains("a_call_that_ends_in_time_gives_what_it_printed"),
            "{output}"
        );
    }

    #[test]
    fn a_call_that_fails_gives_nothing() {
        let call = Running::start(this_binary().arg("--no-such-flag")).expect("starts");
        assert_eq!(call.output(AGES), None);
        assert!(Running::start(&mut Command::new("adi-no-such-program")).is_none());
    }

    #[test]
    fn dashboard_url_prefers_the_friendly_name_once_the_route_is_installed() {
        let report = report_from(
            r#"{"any_running":true,"setup":{"dns_route":true},
                "services":[{"id":"app","enabled":true,"detail":"serving 127.0.0.1:8000"}]}"#,
        );
        assert_eq!(report.dashboard_url(), "https://app.adi/");
    }

    #[test]
    fn dashboard_url_falls_back_to_the_allocated_loopback_port() {
        let report = report_from(
            r#"{"any_running":true,"setup":{"dns_route":false},
                "services":[{"id":"dns","enabled":true,"detail":"127.0.0.1:53"},
                            {"id":"app","enabled":true,"detail":"serving 127.0.0.1:8123 (pid 4)"}]}"#,
        );
        assert_eq!(report.dashboard_url(), "http://127.0.0.1:8123/");
    }

    #[test]
    fn the_panel_answers_only_where_it_listens() {
        let running_at = |address: SocketAddr| {
            report_from(&format!(
                r#"{{"services":[{{"id":"app","detail":"Running · http://app.adi ({address})"}}]}}"#
            ))
        };
        let panel = TcpListener::bind(("127.0.0.1", 0)).expect("a port");
        let address = panel.local_addr().expect("its address");
        assert!(running_at(address).panel_answers());

        // Not the panel's own port after closing it: a process that another test starts just then
        // has a copy of the listener for a moment longer. At this end of a line the port is taken
        // too, and nothing has ever listened there.
        let line = TcpStream::connect(address).expect("a line");
        let silent = line.local_addr().expect("its address");
        assert!(!running_at(silent).panel_answers());

        let stopped = report_from(r#"{"services":[{"id":"app","detail":"Stopped"}]}"#);
        assert!(!stopped.panel_answers());
    }

    #[test]
    fn an_unparsable_status_is_not_a_crash() {
        // Every field is optional on purpose: an older or newer core that adds or drops one
        // must leave the tray running, not take it down.
        let report = report_from(r#"{"services":[]}"#);
        assert!(!report.any_running);
        assert!(!report.any_enabled());
        assert_eq!(report.dashboard_url(), "https://app.adi/");
    }

    #[test]
    fn enabled_but_not_yet_answering_is_distinguishable_from_off() {
        let report = report_from(
            r#"{"any_running":false,"services":[{"id":"app","enabled":true,"detail":""}]}"#,
        );
        assert!(report.any_enabled());
        assert!(!report.any_running);
    }

    #[test]
    fn the_cli_is_looked_for_next_to_this_executable() {
        let path = binary_path();
        assert_eq!(
            path.file_name().and_then(|n| n.to_str()),
            Some(format!("{BINARY}{}", std::env::consts::EXE_SUFFIX).as_str())
        );
        assert_eq!(
            path.parent(),
            std::env::current_exe()
                .ok()
                .and_then(|e| e.parent().map(std::path::Path::to_path_buf))
                .as_deref()
        );
    }
}
