//! Supervises a bundled binary as a per-user background service.
//!
//! - **macOS:** a launchd `LaunchAgent` (`gui/$UID`, `RunAtLoad` + `KeepAlive`), driven through
//!   `launchctl`. Mirrors Swift's `Launchd`.
//! - **Linux:** a `systemd --user` unit (`~/.config/systemd/user/<label>.service`,
//!   `Restart=always`), driven through `systemctl --user`. A fleet node is headless, so
//!   [`enable`] also asks logind for *lingering*: without it the per-user manager — and every
//!   service under it — is torn down at logout.
//! - **Windows:** a per-user **Task Scheduler** task (logon trigger + run-now, restart-on-failure),
//!   driven through `schtasks.exe`. A scheduled task is the unprivileged analog of a per-user
//!   LaunchAgent: it runs as the interactive user with no stored credentials and no admin rights.
//!
//! All three back-ends expose the same surface — [`enable`], [`enable_periodic`], [`disable`],
//! [`is_loaded`], [`installed_program`], [`kickstart`], plus a path helper for the file they
//! install — so the [`crate::service`] layer above never learns which OS it is on. The active
//! implementation is re-exported from the per-OS submodule below.
//!
//! The gating is per **`target_os`**, not `unix`. Linux *is* unix: while the macOS module carried
//! `#[cfg(unix)]` a Linux build compiled cleanly and then shelled out to a `/bin/launchctl` that
//! does not exist there, so a node could not be supervised at all.
//!
//! Everything renderable — plist XML, unit files, and the label→filename mapping — is a pure
//! function kept *outside* the platform modules and compiled under `cfg(test)` on every host. That
//! is what makes the Linux units testable from a macOS checkout, the same trick
//! `adi-dns/src/os_routing.rs` uses.

#[cfg(target_os = "linux")]
pub use linux::*;
#[cfg(target_os = "macos")]
pub use macos::*;
#[cfg(windows)]
pub use windows::*;

/// launchd plist rendering, re-exported from every unix build rather than from the macOS module.
///
/// [`crate::dns`] stages the root front-door plist behind `#[cfg(unix)]`; narrowing this renderer
/// to macOS would break the Linux build of a file that is not this module's to change. It is a
/// pure function, so being reachable on a host that has no launchd costs nothing.
#[cfg(any(unix, test))]
pub use plist::{plist_xml, plist_xml_periodic};

/// The current uid, cached; resolved via `id -u` to avoid an `unsafe` `getuid` call. Shared by the
/// launchd back-end (the `gui/$UID` domain) and the systemd one (`XDG_RUNTIME_DIR`).
#[cfg(unix)]
fn uid() -> u32 {
    use std::sync::OnceLock;
    static UID: OnceLock<u32> = OnceLock::new();
    *UID.get_or_init(|| {
        crate::proc::run(&["/usr/bin/id", "-u"])
            .text
            .trim()
            .parse()
            .unwrap_or(0)
    })
}

// ── macOS: launchd via launchctl ────────────────────────────────────────────────────────────
#[cfg(target_os = "macos")]
mod macos {
    use std::path::PathBuf;

    use super::{job, plist, uid};
    use super::{plist_xml, plist_xml_periodic};
    use crate::paths;
    use crate::proc;

    #[must_use]
    pub fn gui_domain() -> String {
        format!("gui/{}", uid())
    }

    /// The `gui/$UID/<label>` service target `launchctl` addresses.
    #[must_use]
    pub fn target(label: &str) -> String {
        format!("{}/{label}", gui_domain())
    }

    #[must_use]
    pub fn plist_path(label: &str) -> PathBuf {
        paths::launch_agents_dir().join(format!("{label}.plist"))
    }

    /// Install and start the `LaunchAgent`: write the plist, and have launchd run it in place of an
    /// instance that is already loaded. Takes as long as that instance needs to stop.
    ///
    /// # Errors
    /// The plist could not be written, or the job is not loaded.
    pub fn enable(
        label: &str,
        program: &[String],
        log: &str,
        env: &[(String, String)],
    ) -> Result<(), String> {
        install(label, &plist_xml(label, program, log, env))
    }

    /// Like [`enable`] but for a periodic one-shot job: runs at load and then every
    /// `interval_secs`, with no `KeepAlive` (the job exits between runs).
    ///
    /// # Errors
    /// As for [`enable`].
    pub fn enable_periodic(
        label: &str,
        program: &[String],
        log: &str,
        env: &[(String, String)],
        interval_secs: u32,
    ) -> Result<(), String> {
        install(
            label,
            &plist_xml_periodic(label, program, log, env, interval_secs),
        )
    }

    fn install(label: &str, plist: &str) -> Result<(), String> {
        job::install(
            label,
            &gui_domain(),
            &plist_path(label),
            plist,
            |args| proc::run(&[&["/bin/launchctl"], args].concat()),
            std::thread::sleep,
        )
    }

    /// Stop and uninstall the `LaunchAgent`.
    pub fn disable(label: &str) {
        let _ = proc::run(&["/bin/launchctl", "bootout", &target(label)]);
        let _ = std::fs::remove_file(plist_path(label));
    }

    /// Loaded == the plist exists and `launchctl print` can address the service.
    #[must_use]
    pub fn is_loaded(label: &str) -> bool {
        plist_path(label).exists() && proc::run(&["/bin/launchctl", "print", &target(label)]).ok()
    }

    /// The program that the installed `LaunchAgent` runs. `None` if its plist cannot be read, or
    /// names it in a way that ours do not.
    #[must_use]
    pub fn installed_program(label: &str) -> Option<PathBuf> {
        let xml = std::fs::read_to_string(plist_path(label)).ok()?;
        plist::program(&xml).map(PathBuf::from)
    }

    /// Atomically kill-and-restart a loaded `LaunchAgent` so it picks up a replaced binary
    /// (`kickstart -k` — no bootout/bootstrap race).
    ///
    /// # Errors
    /// What `launchctl` said when it would not, for example because the service is not loaded.
    pub fn kickstart(label: &str) -> Result<(), String> {
        let out = proc::run(&["/bin/launchctl", "kickstart", "-k", &target(label)]);
        if out.ok() {
            Ok(())
        } else {
            Err(format!(
                "launchctl kickstart {label} failed ({}): {}",
                out.status,
                out.text.trim()
            ))
        }
    }
}

// ── launchd: how long a stop may take ───────────────────────────────────────────────────────

/// How long the dashboards supervisor may take to stop before launchd kills it: the `ExitTimeOut`
/// of its job.
///
/// adi-hive kills a service that ignores SIGTERM after 5 s. By default launchd gives a job 5 s as
/// well and starts counting earlier, so it would end the hive just before that. Nothing else ends
/// such a service: it leads a process group of its own, which launchd leaves alone, and it would
/// keep its port from the copy that the next hive starts. Hence above the 20 s that a hive waits
/// for its services at most (`TERM_TIMEOUT` in its `main.rs`). systemd waits 90 s, and then ends
/// everything in the unit.
///
/// The other jobs keep the default. They have no services to stop, and the panel, which waits for
/// its request handlers without a limit, would only be offline for longer.
#[cfg(any(unix, test))]
const SUPERVISOR_EXIT_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(30);

/// How long a job that was booted out may take to go away.
///
/// launchd lets its process stop in its own time and kills it only after the job's `ExitTimeOut`.
/// Hence more than the longest that a plist of ours sets: with less, a service that is merely slow
/// to stop would be given up on and left off.
#[cfg(any(target_os = "macos", test))]
const UNLOAD_LIMIT: std::time::Duration =
    SUPERVISOR_EXIT_TIMEOUT.saturating_add(std::time::Duration::from_secs(5));

// ── launchd: installing a job (whoever calls it says how to run launchctl and how to pause) ─────
//
// Compiled for tests on every host, like the renderers below. All there is to get wrong here is the
// order of the calls, and no test may try that out on the jobs of the machine it runs on.
#[cfg(any(target_os = "macos", test))]
mod job {
    use std::fs::{self, File};
    use std::path::Path;
    use std::time::Duration;

    use super::UNLOAD_LIMIT;
    use crate::proc::Output;

    const UNLOAD_POLL: Duration = Duration::from_millis(100);

    const BOOTSTRAP_TRIES: u32 = 10;
    const BOOTSTRAP_PAUSE: Duration = Duration::from_millis(200);

    /// Write `xml` to the file `plist` and have launchd run that job instead of whatever it has
    /// under `label`.
    ///
    /// # Errors
    /// The file could not be written, and nothing was stopped; or the job could not be loaded, and
    /// the service is off even if it was running before.
    pub fn install(
        label: &str,
        domain: &str,
        plist: &Path,
        xml: &str,
        launchctl: impl Fn(&[&str]) -> Output,
        pause: impl Fn(Duration),
    ) -> Result<(), String> {
        let dir = plist.parent().unwrap_or(plist);
        let _ = fs::create_dir_all(dir);

        // Held until this returns, so that two `up`s take turns: the job that one has just loaded
        // would be, to the other, an old one that never goes. The directory and not the plist,
        // which `disable` deletes. Without the lock the job is still worth loading.
        let turn = File::open(dir);
        if let Ok(turn) = &turn {
            let _ = turn.lock();
        }

        fs::write(plist, xml).map_err(|e| format!("could not write {}: {e}", plist.display()))?;
        replace(label, domain, &plist.to_string_lossy(), launchctl, pause)
    }

    /// Load the job in the file `plist`, once launchd has let go of the one it has under `label`.
    ///
    /// `bootout` returns while the old process is still stopping. Until that process has exited
    /// launchd keeps the job, and refuses to `bootstrap` another one under its label ("5:
    /// Input/output error", or 37). A service that loses this race stays off, because `KeepAlive`
    /// does nothing for a job that is not loaded. The old job is gone when `print` no longer finds
    /// it.
    fn replace(
        label: &str,
        domain: &str,
        plist: &str,
        launchctl: impl Fn(&[&str]) -> Output,
        pause: impl Fn(Duration),
    ) -> Result<(), String> {
        let target = format!("{domain}/{label}");
        let print = || launchctl(&["print", &target]);

        // Not last: launchd refuses to load a label for as long as it is disabled.
        let _ = launchctl(&["enable", &target]);
        let _ = launchctl(&["bootout", &target]);

        let mut waited = Duration::ZERO;
        // Not `!ok()`: a `launchctl` that could not be run (-1) has not said that the job is gone.
        while print().status <= 0 {
            if waited >= UNLOAD_LIMIT {
                return Err(format!(
                    "{label} was not started: its old instance is still there {}s after \
                     launchctl bootout",
                    UNLOAD_LIMIT.as_secs()
                ));
            }
            pause(UNLOAD_POLL);
            waited += UNLOAD_POLL;
        }

        let mut tries = 0;
        loop {
            let boot = launchctl(&["bootstrap", domain, plist]);
            // Refused, but the label is taken again: an older ADI, which does not wait for its
            // turn, or somebody at a terminal has loaded it.
            if boot.ok() || print().ok() {
                return Ok(());
            }
            tries += 1;
            if tries == BOOTSTRAP_TRIES {
                return Err(format!(
                    "launchctl bootstrap {label} failed ({}): {}",
                    boot.status,
                    boot.text.trim()
                ));
            }
            pause(BOOTSTRAP_PAUSE);
        }
    }
}

// ── launchd plist rendering (pure) ──────────────────────────────────────────────────────────
#[cfg(any(unix, test))]
mod plist {
    use super::SUPERVISOR_EXIT_TIMEOUT;

    /// Identical XML for a per-user `LaunchAgent` and a root `LaunchDaemon`; only the install location differs.
    ///
    /// `ProcessType` is `Interactive` because launchd applies the class to the job *and to every
    /// process it spawns*, and these are the jobs somebody is waiting on: the panel answers a
    /// browser and launches the agent runs, the hives proxy each request and run the dev servers.
    /// `Background` clamps that whole tree to priority 4 with throttled I/O, behind every build
    /// and app the machine is also running. Leaving the key out is not enough — launchd.plist(5)
    /// still puts "light resource limits" on an unspecified job — and `Adaptive` follows XPC
    /// activity, which services that speak HTTP and DNS never have.
    ///
    /// The dashboards supervisor alone also gets an `ExitTimeOut`, `SUPERVISOR_EXIT_TIMEOUT`.
    #[must_use]
    pub fn plist_xml(
        label: &str,
        program: &[String],
        log: &str,
        env: &[(String, String)],
    ) -> String {
        let exit_timeout = if label == crate::dashboards::label() {
            format!(
                "\n    <key>ExitTimeOut</key>\n    <integer>{}</integer>",
                SUPERVISOR_EXIT_TIMEOUT.as_secs()
            )
        } else {
            String::new()
        };
        let lifecycle = format!(
            "    <key>RunAtLoad</key>\n    <true/>\n    <key>KeepAlive</key>\n    <true/>{exit_timeout}"
        );
        render_plist(label, program, log, env, &lifecycle, "Interactive")
    }

    /// Plist for a periodic one-shot job: fires at load and every `interval_secs`; no `KeepAlive`.
    ///
    /// `Background`, unlike [`plist_xml`]: nobody is waiting on a scheduled run, so it should
    /// yield to whatever the user is doing.
    #[must_use]
    pub fn plist_xml_periodic(
        label: &str,
        program: &[String],
        log: &str,
        env: &[(String, String)],
        interval_secs: u32,
    ) -> String {
        let lifecycle = format!(
            "    <key>RunAtLoad</key>\n    <true/>\n    <key>StartInterval</key>\n    <integer>{interval_secs}</integer>"
        );
        render_plist(label, program, log, env, &lifecycle, "Background")
    }

    fn render_plist(
        label: &str,
        program: &[String],
        log: &str,
        env: &[(String, String)],
        lifecycle: &str,
        process_type: &str,
    ) -> String {
        let args_xml = program
            .iter()
            .map(|a| format!("        <string>{}</string>", xml_escape(a)))
            .collect::<Vec<_>>()
            .join("\n");
        let env_xml = if env.is_empty() {
            String::new()
        } else {
            let entries = env
                .iter()
                .map(|(k, v)| {
                    format!(
                        "        <key>{}</key><string>{}</string>",
                        xml_escape(k),
                        xml_escape(v)
                    )
                })
                .collect::<Vec<_>>()
                .join("\n");
            format!("    <key>EnvironmentVariables</key>\n    <dict>\n{entries}\n    </dict>\n")
        };
        format!(
            r#"<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>Label</key>
    <string>{label}</string>
    <key>ProgramArguments</key>
    <array>
{args_xml}
    </array>
{env_xml}{lifecycle}
    <key>ProcessType</key>
    <string>{process_type}</string>
    <key>StandardOutPath</key>
    <string>{log}</string>
    <key>StandardErrorPath</key>
    <string>{log}</string>
</dict>
</plist>"#,
            label = xml_escape(label),
            log = xml_escape(log),
        )
    }

    /// The program that the job in `xml` runs: the first of its `ProgramArguments`, if that is an
    /// absolute path.
    #[cfg(any(target_os = "macos", test))]
    pub fn program(xml: &str) -> Option<String> {
        let (_, arguments) = xml.split_once("<key>ProgramArguments</key>")?;
        let (_, first) = arguments.split_once("<string>")?;
        let (program, _) = first.split_once("</string>")?;
        Some(xml_unescape(program)).filter(|program| program.starts_with('/'))
    }

    pub(super) fn xml_escape(s: &str) -> String {
        s.replace('&', "&amp;")
            .replace('<', "&lt;")
            .replace('>', "&gt;")
    }

    #[cfg(any(target_os = "macos", test))]
    fn xml_unescape(s: &str) -> String {
        // The ampersand last, or `&amp;lt;` would become `<`.
        s.replace("&lt;", "<")
            .replace("&gt;", ">")
            .replace("&amp;", "&")
    }
}

// ── systemd unit rendering + label→filename mapping (pure) ──────────────────────────────────
//
// Compiled on Linux and, under `cfg(test)`, everywhere — the whole point is that a macOS or
// Windows checkout still tests the units a node will run.
#[cfg(any(target_os = "linux", test))]
mod unit {
    use std::fmt::Write as _;

    /// Stem used when a label sanitizes to nothing. [`stem`] must be **total** — every label,
    /// including the empty one, has to name some file — and a caller that lands here has already
    /// lost, so the name only needs to be recognisable in `ls`.
    const FALLBACK_STEM: &str = "adi-unnamed";

    /// Longest stem we emit. Linux caps a filename at 255 bytes and systemd caps a unit name at
    /// the same, so this leaves ample room for the `.service`/`.timer` suffix. Truncation is safe
    /// on a char boundary because [`stem`] only ever emits ASCII.
    const MAX_STEM: usize = 200;

    /// The stem of the unit file for `label` — `family.adi.app.control-panel` passes through
    /// unchanged, which is the case that matters and the reason the mapping is not an escape
    /// scheme.
    ///
    /// A **total** label→filename mapping. systemd unit names admit only ASCII alphanumerics and
    /// `:-_.\`, and everything else has to be escaped; rather than systemd's reversible `\xNN`
    /// escaping we map any other character to `_`, because nothing ever recovers a label from a
    /// filename — the mapping only has to be total and confined to the unit directory.
    ///
    /// Confinement is the security property: `/` (and `\`, so a Windows-shaped label cannot smuggle
    /// one in) becomes `_`, so no label can name a file outside `~/.config/systemd/user`. `.` and
    /// `..` survive as ordinary characters, which is harmless — a suffix is always appended, so the
    /// result is never exactly `.` or `..` — but a *leading* dot is rewritten anyway, since a
    /// hidden unit file is only ever a way to confuse the operator looking for it.
    #[must_use]
    pub fn stem(label: &str) -> String {
        let mut stem: String = label
            .chars()
            .map(|c| {
                if c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_') {
                    c
                } else {
                    '_'
                }
            })
            .collect();
        let leading_dots = stem.chars().take_while(|c| *c == '.').count();
        stem.replace_range(..leading_dots, &"_".repeat(leading_dots));
        if stem.is_empty() {
            stem.push_str(FALLBACK_STEM);
        }
        stem.truncate(MAX_STEM);
        stem
    }

    /// The `.service` unit file name for `label`.
    #[must_use]
    pub fn service_name(label: &str) -> String {
        format!("{}.service", stem(label))
    }

    /// The `.timer` unit file name for `label` — only a periodic job has one.
    #[must_use]
    pub fn timer_name(label: &str) -> String {
        format!("{}.timer", stem(label))
    }

    /// A supervised daemon: the `KeepAlive` analog.
    ///
    /// `Restart=always` restarts on a clean exit too, which is what `KeepAlive` does. The backoff
    /// is a flat `RestartSec`; systemd only grew exponential backoff (`RestartSteps=`) in 254 and
    /// an unknown key on an older distro is a warning plus a silently different policy, so a fixed
    /// delay is the portable choice. `StartLimitIntervalSec=0` disables the *default* rate limit
    /// (5 starts in 10 s, after which systemd gives up for good) — launchd never gives up on a
    /// `KeepAlive` job, and a node whose services stay dead after one bad config edit is worse
    /// than one that keeps retrying.
    ///
    /// The control panel alone also gets [`SPARE_DETACHED_CHILDREN`]. A hive supervises its
    /// services, and each one that outlived it would be started a second time by the next hive, so
    /// it keeps systemd's default and takes down everything it started. That includes agent runs
    /// that should outlive it: `adi-channelsd` and `adi-mcpd` are services of the dashboards hive
    /// and launch runs of their own. No `KillMode` can tell such a run from a service. To be
    /// spared, it would have to leave the hive's cgroup when it is spawned.
    #[must_use]
    pub fn service_unit(
        label: &str,
        program: &[String],
        log: &str,
        env: &[(String, String)],
    ) -> String {
        let on_stop = if label == crate::app::label() {
            SPARE_DETACHED_CHILDREN
        } else {
            ""
        };
        render_service(
            label,
            program,
            log,
            env,
            "After=network-online.target\nWants=network-online.target\nStartLimitIntervalSec=0\n",
            &format!("Type=simple\nRestart=always\nRestartSec=2\n{on_stop}"),
            // `default.target` is the user manager's boot target — the `RunAtLoad` analog.
            Some("default.target"),
        )
    }

    /// `[Service]` lines for the control panel, whose agent runs and background jobs are meant to
    /// outlive it.
    ///
    /// launchd ends a job by process group, systemd a unit by cgroup. The agents crate relies on
    /// the former: a run is detached into a group of its own, and the next panel picks it up from
    /// its pid and log. That does not take it out of the cgroup, so systemd's default
    /// (`KillMode=control-group`) would end every run whenever the panel restarts, is updated or
    /// crashes. These lines end the panel's own group, and nothing else:
    ///
    /// - `KillMode=process` has systemd signal the panel only, as sshd's unit does to keep sessions
    ///   open across its own restart.
    /// - `ExecStop=` signals the group along with it. The panel does not exit before its request
    ///   handlers return (tokio waits for its blocking threads, without a limit), and one may be
    ///   waiting for a child in that group, such as a tool or an installer. Were the child left to
    ///   `ExecStopPost=`, which runs after that exit, the panel would sit there with its port
    ///   closed until systemd kills it, 90 s later by default.
    /// - `ExecStopPost=` does the same for a panel that died by itself, when `ExecStop=` has no
    ///   `$MAINPID` to go by. Nothing else would: a workflow attempt, for one, would go on running
    ///   its step beside the attempt the next panel makes.
    ///
    /// The second script asks the manager for `ExecMainPID`, because by the time it runs `MainPID`
    /// is 0. Without the `-gt 1`, a wrong answer could become `kill -- -1`, which is every process
    /// the user has. `kill -s TERM --` is the spelling that dash accepts as well as bash. `%n` is
    /// systemd's name for the unit, `$$` its escape for `$`.
    const SPARE_DETACHED_CHILDREN: &str = r#"KillMode=process
ExecStop=-/bin/sh -c "[ -n \"$$MAINPID\" ] && kill -s TERM -- -$$MAINPID"
ExecStopPost=-/bin/sh -c "pid=$$(systemctl --user show --property=ExecMainPID --value %n) && [ $$pid -gt 1 ] && kill -s TERM -- -$$pid 2>/dev/null"
"#;

    /// The service half of a periodic job: a one-shot that exits, with no restart supervision
    /// (matching launchd's `StartInterval` plist, which drops `KeepAlive`) and **no `[Install]`** —
    /// the `.timer` beside it is what gets enabled, and a service enabled in its own right would
    /// also run once at every boot on top of the schedule.
    #[must_use]
    pub fn service_unit_periodic(
        label: &str,
        program: &[String],
        log: &str,
        env: &[(String, String)],
    ) -> String {
        render_service(label, program, log, env, "", "Type=oneshot\n", None)
    }

    /// The timer half of a periodic job. systemd has no `StartInterval`, so the interval lives in
    /// a second unit: `OnActiveSec` is the first run after the timer starts (i.e. after each boot,
    /// which is exactly how launchd counts too) and `OnUnitActiveSec` is every run after that.
    #[must_use]
    pub fn timer_unit(label: &str, interval_secs: u32) -> String {
        let name = service_name(label);
        format!(
            "{HEADER}\
             [Unit]\n\
             Description=ADI periodic job {desc} (timer)\n\
             \n\
             [Timer]\n\
             Unit={name}\n\
             OnActiveSec={interval_secs}\n\
             OnUnitActiveSec={interval_secs}\n\
             \n\
             [Install]\n\
             WantedBy=timers.target\n",
            desc = one_line(label),
        )
    }

    const HEADER: &str =
        "# Written by adi-core — regenerated on every enable; edits are overwritten.\n";

    fn render_service(
        label: &str,
        program: &[String],
        log: &str,
        env: &[(String, String)],
        unit_lines: &str,
        service_lines: &str,
        wanted_by: Option<&str>,
    ) -> String {
        let exec = program
            .iter()
            .map(|a| quote(a))
            .collect::<Vec<_>>()
            .join(" ");
        // A `systemd --user` unit inherits none of the login shell's PATH — it gets the manager's
        // bare default (`/usr/local/bin:/usr/bin:/bin:…`). Two things a node runs are spelled as
        // bare names and so resolve through it:
        //
        //   * `bun`, which every dashboard's runner invokes as `bun run …`;
        //   * `adi-mono`, which every generated tool shim in `tools/.bin/` `exec`s.
        //
        // Neither the package's own bin directory nor bun's default install location is on that
        // default, so on a node both failed with "not found" while the units themselves looked
        // healthy. The package dir is derived from the binary being supervised rather than
        // configured, since that binary already lives in it.
        let mut path_dirs: Vec<String> = Vec::new();
        if let Some(bin_dir) = program
            .first()
            .map(std::path::Path::new)
            .and_then(std::path::Path::parent)
            .filter(|d| !d.as_os_str().is_empty())
        {
            path_dirs.push(bin_dir.to_string_lossy().into_owned());
        }
        if let Some(home) = std::env::var_os("HOME") {
            path_dirs.push(
                std::path::Path::new(&home)
                    .join(".bun")
                    .join("bin")
                    .to_string_lossy()
                    .into_owned(),
            );
        }
        path_dirs.extend(
            [
                "/usr/local/bin",
                "/usr/bin",
                "/bin",
                "/usr/local/sbin",
                "/usr/sbin",
                "/sbin",
            ]
            .map(str::to_owned),
        );
        // The derived directory is often one of the standard ones (a package installed into
        // /usr/local/bin, say); keep first occurrence so the package's own dir still wins.
        let mut seen = std::collections::HashSet::new();
        path_dirs.retain(|d| seen.insert(d.clone()));

        // An explicit PATH from the caller wins: it is a deliberate override, and silently
        // prepending to it would make that override mean something other than what it says.
        let caller_sets_path = env.iter().any(|(k, _)| k == "PATH");
        let env_lines = env
            .iter()
            .map(|(k, v)| quote(&format!("{k}={v}")))
            .chain((!caller_sets_path).then(|| quote(&format!("PATH={}", path_dirs.join(":")))))
            .fold(String::new(), |mut lines, pair| {
                let _ = writeln!(lines, "Environment={pair}");
                lines
            });
        // launchd writes `StandardOutPath`/`StandardErrPath` to a file; `append:` is the systemd
        // spelling of the same thing, so the panel's log viewer and `adi logs` keep finding one
        // file per service instead of having to learn journalctl.
        let log_line = escape(log);
        let install =
            wanted_by.map_or_else(String::new, |t| format!("\n[Install]\nWantedBy={t}\n"));
        format!(
            "{HEADER}\
             [Unit]\n\
             Description=ADI service {desc}\n\
             {unit_lines}\
             \n\
             [Service]\n\
             {service_lines}\
             ExecStart={exec}\n\
             {env_lines}\
             StandardOutput=append:{log_line}\n\
             StandardError=append:{log_line}\n\
             SyslogIdentifier={desc}\n\
             {install}",
            desc = one_line(label),
        )
    }

    /// Escape a value for a unit-file directive: systemd expands `%` specifiers everywhere, and
    /// the unquoted C escapes `\` introduces would otherwise change the value. Newlines would end
    /// the directive outright, so they become the escape systemd unescapes back.
    fn escape(s: &str) -> String {
        s.replace('\\', "\\\\")
            .replace('%', "%%")
            .replace('\n', "\\n")
            .replace('\r', "\\r")
    }

    /// Escape and double-quote one word of a whitespace-split directive (`ExecStart=`,
    /// `Environment=`) so a path or value containing spaces stays a single word.
    fn quote(s: &str) -> String {
        format!("\"{}\"", escape(s).replace('"', "\\\""))
    }

    /// The program that the unit in `text` runs: the first word of its `ExecStart=`, if that is an
    /// absolute path in quotes, which is how [`quote`] has written it.
    pub fn program(text: &str) -> Option<String> {
        let mut chars = text
            .lines()
            .find_map(|line| line.strip_prefix("ExecStart=\""))?
            .chars();
        let mut program = String::new();
        loop {
            let plain = match chars.next()? {
                '"' => return Some(program).filter(|program| program.starts_with('/')),
                '\\' => match chars.next()? {
                    'n' => '\n',
                    'r' => '\r',
                    escaped @ ('\\' | '"') => escaped,
                    _ => return None,
                },
                // Any other one is a specifier, such as `%h`, that only systemd can expand.
                '%' => chars.next().filter(|next| *next == '%')?,
                plain => plain,
            };
            program.push(plain);
        }
    }

    /// A label as a single-line free-text value (`Description=`, `SyslogIdentifier=`).
    ///
    /// Free text still has to be escaped: a newline would start a new directive outright, and a
    /// *trailing* backslash is a line continuation, which would swallow the directive on the next
    /// line rather than the value it belongs to.
    fn one_line(s: &str) -> String {
        escape(&s.replace(['\n', '\r'], " "))
    }
}

// ── Linux: systemd --user via systemctl ─────────────────────────────────────────────────────
#[cfg(target_os = "linux")]
mod linux {
    use std::path::{Path, PathBuf};

    use super::{uid, unit};
    use crate::paths;
    use crate::proc;

    /// `~/.config/systemd/user/<label>.service` — the unit file `systemctl --user` loads.
    #[must_use]
    pub fn unit_path(label: &str) -> PathBuf {
        paths::launch_agents_dir().join(unit::service_name(label))
    }

    /// `~/.config/systemd/user/<label>.timer` — written only for a periodic job.
    #[must_use]
    pub fn timer_path(label: &str) -> PathBuf {
        paths::launch_agents_dir().join(unit::timer_name(label))
    }

    /// Install and start a supervised daemon: write the unit, reload, enable it for boot, and
    /// (re)start it now.
    ///
    /// # Errors
    /// What `systemctl` said when it would not enable or start the unit.
    pub fn enable(
        label: &str,
        program: &[String],
        log: &str,
        env: &[(String, String)],
    ) -> Result<(), String> {
        ensure_linger();
        install(
            &unit_path(label),
            &unit::service_unit(label, program, log, env),
            log,
        );
        // A label that used to be periodic still has its timer on disk; left there it would keep
        // re-triggering the unit we just turned into a long-running service.
        if timer_path(label).exists() {
            let _ = systemctl(&["disable", "--now", &unit::timer_name(label)]);
            let _ = std::fs::remove_file(timer_path(label));
        }
        daemon_reload();
        enable_and_restart(label, &unit::service_name(label))
    }

    /// Like [`enable`] but for a periodic one-shot job: a `.timer` beside the `.service`, since
    /// systemd has no `StartInterval`.
    ///
    /// # Errors
    /// As for [`enable`], about the timer.
    pub fn enable_periodic(
        label: &str,
        program: &[String],
        log: &str,
        env: &[(String, String)],
        interval_secs: u32,
    ) -> Result<(), String> {
        ensure_linger();
        install(
            &unit_path(label),
            &unit::service_unit_periodic(label, program, log, env),
            log,
        );
        let _ = std::fs::write(timer_path(label), unit::timer_unit(label, interval_secs));
        daemon_reload();
        let scheduled = enable_and_restart(label, &unit::timer_name(label));
        // launchd's `RunAtLoad` fires a periodic job the moment its plist loads; a timer only
        // starts counting. Run it once now for parity — `--no-block` because a one-shot job here
        // downloads an update, and `systemctl start` would otherwise wait for it.
        let _ = systemctl(&["start", "--no-block", &unit::service_name(label)]);
        scheduled
    }

    /// Write a unit file, creating both the unit directory and the log's directory —
    /// `StandardOutput=append:` creates the file but never its parent, and a missing parent fails
    /// the whole unit at start.
    fn install(path: &Path, body: &str, log: &str) {
        let _ = std::fs::create_dir_all(paths::launch_agents_dir());
        if let Some(dir) = Path::new(log).parent() {
            let _ = std::fs::create_dir_all(dir);
        }
        let _ = std::fs::write(path, body);
    }

    /// Stop and uninstall the unit (and its timer, if it had one).
    pub fn disable(label: &str) {
        if timer_path(label).exists() {
            let _ = systemctl(&["disable", "--now", &unit::timer_name(label)]);
        }
        let _ = systemctl(&["disable", "--now", &unit::service_name(label)]);
        let _ = std::fs::remove_file(unit_path(label));
        let _ = std::fs::remove_file(timer_path(label));
        daemon_reload();
    }

    /// Loaded == the unit file exists and systemd will bring it up on its own (it is *enabled*),
    /// the same question the launchd back-end answers with "the plist exists and `launchctl print`
    /// can address it" — installed and known to the supervisor, not necessarily running right now.
    /// For a periodic job the enabled unit is the timer, so that is what gets asked.
    #[must_use]
    pub fn is_loaded(label: &str) -> bool {
        if !unit_path(label).exists() {
            return false;
        }
        if timer_path(label).exists() {
            return systemctl(&["is-enabled", &unit::timer_name(label)]).ok();
        }
        systemctl(&["is-enabled", &unit::service_name(label)]).ok()
    }

    /// Running right now — distinct from [`is_loaded`], which only says systemd will bring it up
    /// on its own. Asked where an `AddrInUse` on a socket the unit owns has to be told apart from
    /// a foreign process holding it: "enabled" says nothing about which one currently has the
    /// port, "active" does.
    #[must_use]
    pub fn is_active(label: &str) -> bool {
        systemctl(&["is-active", "-q", &unit::service_name(label)]).ok()
    }

    /// The program that the installed unit runs. `None` if its file cannot be read, or names it in
    /// a way that ours do not.
    #[must_use]
    pub fn installed_program(label: &str) -> Option<PathBuf> {
        let text = std::fs::read_to_string(unit_path(label)).ok()?;
        unit::program(&text).map(PathBuf::from)
    }

    /// Restart a loaded unit so it picks up a replaced binary. A no-op if not installed.
    ///
    /// # Errors
    /// What `systemctl` said when the unit did not come up again.
    pub fn kickstart(label: &str) -> Result<(), String> {
        if !is_loaded(label) {
            return Ok(());
        }
        control("restart", label, &unit::service_name(label))
    }

    /// systemd caches unit files; one just written is invisible until this runs.
    fn daemon_reload() {
        let _ = systemctl(&["daemon-reload"]);
    }

    /// Run `systemctl --user <args>`.
    ///
    /// `XDG_RUNTIME_DIR` names the bus socket of the per-user manager. A login shell has it, but
    /// a non-interactive context does not — `ssh node adi up`, or a cron job — and without it
    /// `systemctl --user` fails with "Failed to connect to bus" no matter how healthy the manager
    /// is. Supplying the well-known path is strictly better than failing on an environment detail.
    fn systemctl(args: &[&str]) -> proc::Output {
        let mut invocation = vec!["systemctl", "--user"];
        invocation.extend_from_slice(args);
        if std::env::var_os("XDG_RUNTIME_DIR").is_some() {
            proc::run(&invocation)
        } else {
            proc::run_with_env(
                &[("XDG_RUNTIME_DIR", format!("/run/user/{}", uid()))],
                &invocation,
            )
        }
    }

    /// Enable the unit `name` for boot and (re)start it now — the second even if systemd refused
    /// the first, because a service that lasts until the next boot is better than none.
    fn enable_and_restart(label: &str, name: &str) -> Result<(), String> {
        let failures: Vec<String> = ["enable", "restart"]
            .into_iter()
            .filter_map(|verb| control(verb, label, name).err())
            .collect();
        if failures.is_empty() {
            Ok(())
        } else {
            Err(failures.join("\n"))
        }
    }

    /// `systemctl --user <verb> <name>`, where the unit `name` is part of the service `label`.
    fn control(verb: &str, label: &str, name: &str) -> Result<(), String> {
        let out = systemctl(&[verb, name]);
        if out.ok() {
            Ok(())
        } else {
            Err(format!(
                "systemctl --user {verb} {name} failed for {label} ({}): {}",
                out.status,
                out.text.trim()
            ))
        }
    }

    /// Ask logind to keep this user's manager alive with no login session.
    ///
    /// Without lingering, the per-user systemd manager — and therefore every adi service — is torn
    /// down at the last logout. A fleet node is headless: the operator installs over ssh and logs
    /// out, so this is the difference between a node that survives the install and one that does
    /// not. The stock polkit rule (`org.freedesktop.login1.set-self-linger`) allows an *active*
    /// session to enable it for its own user with no password, which covers the normal ssh
    /// install; when it is refused we print the exact command, because a silent failure here
    /// looks later like "the node dies whenever nobody is logged in".
    fn ensure_linger() {
        let user = proc::run(&["id", "-un"]).text.trim().to_string();
        if user.is_empty() {
            return;
        }
        let shown = proc::run(&[
            "loginctl",
            "show-user",
            &user,
            "--property=Linger",
            "--value",
        ]);
        // Tolerates both the `--value` output (`yes`) and the older `Linger=yes`; anything else,
        // including the error from a user with no logind entry, falls through to the attempt.
        if shown.text.trim().ends_with("yes") {
            return;
        }
        let out = proc::run(&["loginctl", "enable-linger", &user]);
        if !out.ok() {
            eprintln!(
                "adi: could not enable lingering for {user} ({}): {}",
                out.status,
                out.text.trim()
            );
            eprintln!(
                "adi: run `sudo loginctl enable-linger {user}` — without it every adi service \
                 stops when {user} logs out"
            );
        }
    }
}

// ── Windows: Task Scheduler via schtasks.exe ────────────────────────────────────────────────
#[cfg(windows)]
mod windows {
    use std::path::PathBuf;

    use crate::paths;
    use crate::proc;

    /// Path of the task-definition XML `schtasks /Create /XML` imports for `label`.
    #[must_use]
    pub fn task_xml_path(label: &str) -> PathBuf {
        paths::launch_agents_dir().join(format!("{label}.xml"))
    }

    /// Install and start a long-running, auto-restarting task (the `KeepAlive` analog).
    ///
    /// # Errors
    /// What `schtasks` said when it would not register the task.
    pub fn enable(
        label: &str,
        program: &[String],
        log: &str,
        env: &[(String, String)],
    ) -> Result<(), String> {
        ensure_log_dir(log);
        install(label, &task_xml(label, program, log, env, None))
    }

    /// Install a periodic task: fires at logon, then repeats every `interval_secs`; the process
    /// exits between runs, so there is no restart-on-failure supervision (matches launchd's
    /// `StartInterval` job with no `KeepAlive`).
    ///
    /// # Errors
    /// As for [`enable`].
    pub fn enable_periodic(
        label: &str,
        program: &[String],
        log: &str,
        env: &[(String, String)],
        interval_secs: u32,
    ) -> Result<(), String> {
        ensure_log_dir(log);
        install(
            label,
            &task_xml(label, program, log, env, Some(interval_secs)),
        )
    }

    /// The task action is `cmd /C ... > <log>`, and cmd's redirection fails outright when the
    /// log's directory is missing -- the task then dies the instant it starts, with no output
    /// anywhere to say why. Nothing else creates this directory on a fresh install.
    fn ensure_log_dir(log: &str) {
        if let Some(parent) = std::path::Path::new(log).parent() {
            let _ = std::fs::create_dir_all(parent);
        }
    }

    fn install(label: &str, xml: &str) -> Result<(), String> {
        let dir = paths::launch_agents_dir();
        let _ = std::fs::create_dir_all(&dir);
        let path = task_xml_path(label);
        // Task Scheduler is happiest with UTF-16LE; write a BOM + UTF-16 so `schtasks /XML`
        // parses non-ASCII (paths, env values) correctly on any locale.
        let _ = std::fs::write(&path, utf16le_with_bom(xml));

        // Replace any stale registration, then start it now (the logon trigger covers future
        // sessions; `/Run` is the `RunAtLoad`-now analog).
        let create = proc::run(&[
            "schtasks",
            "/Create",
            "/TN",
            label,
            "/XML",
            &path.to_string_lossy(),
            "/F",
        ]);
        let _ = proc::run(&["schtasks", "/Run", "/TN", label]);
        if create.ok() {
            Ok(())
        } else {
            Err(format!(
                "schtasks /Create {label} failed ({}): {}",
                create.status,
                create.text.trim()
            ))
        }
    }

    /// Stop and unregister the task.
    pub fn disable(label: &str) {
        let _ = proc::run(&["schtasks", "/End", "/TN", label]);
        let _ = proc::run(&["schtasks", "/Delete", "/TN", label, "/F"]);
        let _ = std::fs::remove_file(task_xml_path(label));
    }

    /// Loaded == the task is registered (`schtasks /Query` addresses it).
    #[must_use]
    pub fn is_loaded(label: &str) -> bool {
        proc::run(&["schtasks", "/Query", "/TN", label]).ok()
    }

    /// Never known here: a task runs `ADI.exe --supervise` or a `cmd` line, with the program
    /// somewhere among its arguments.
    #[must_use]
    pub fn installed_program(_label: &str) -> Option<PathBuf> {
        None
    }

    /// Stop-and-restart the task so it picks up a replaced binary. A no-op if not registered.
    ///
    /// # Errors
    /// What `schtasks` said when it would not start the task again.
    pub fn kickstart(label: &str) -> Result<(), String> {
        if !is_loaded(label) {
            return Ok(());
        }
        let _ = proc::run(&["schtasks", "/End", "/TN", label]);
        let run = proc::run(&["schtasks", "/Run", "/TN", label]);
        if run.ok() {
            Ok(())
        } else {
            Err(format!(
                "schtasks /Run {label} failed ({}): {}",
                run.status,
                run.text.trim()
            ))
        }
    }

    /// Build a Task Scheduler 1.2 task definition. `repeat_secs = None` ⇒ a long-running service
    /// (logon trigger + restart-on-failure); `Some(n)` ⇒ a job that repeats every `n` seconds.
    #[must_use]
    fn task_xml(
        label: &str,
        program: &[String],
        log: &str,
        env: &[(String, String)],
        repeat_secs: Option<u32>,
    ) -> String {
        let (comspec, comspec_args) = action(launcher_path().as_deref(), program, log, env);

        let user = user_id_element(current_user_id().as_deref());

        let repetition = repeat_secs.map_or(String::new(), |secs| {
            format!(
                "\n      <Repetition>\n        <Interval>{}</Interval>\n        <StopAtDurationEnd>false</StopAtDurationEnd>\n      </Repetition>",
                iso8601_duration(secs)
            )
        });
        // A long-running service restarts on failure; a periodic job does not (it is meant to exit).
        let restart = if repeat_secs.is_none() {
            "\n    <RestartOnFailure>\n      <Interval>PT1M</Interval>\n      <Count>999</Count>\n    </RestartOnFailure>"
        } else {
            ""
        };

        format!(
            r#"<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo>
    <Description>ADI service {desc}</Description>
  </RegistrationInfo>
  <Triggers>
    <LogonTrigger>{user}
      <Enabled>true</Enabled>{repetition}
    </LogonTrigger>
  </Triggers>
  <Principals>
    <Principal id="Author">{user}
      <LogonType>InteractiveToken</LogonType>
      <RunLevel>LeastPrivilege</RunLevel>
    </Principal>
  </Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <AllowHardTerminate>true</AllowHardTerminate>
    <StartWhenAvailable>true</StartWhenAvailable>
    <RunOnlyIfNetworkAvailable>false</RunOnlyIfNetworkAvailable>
    <IdleSettings>
      <StopOnIdleEnd>false</StopOnIdleEnd>
      <RestartOnIdle>false</RestartOnIdle>
    </IdleSettings>
    <AllowStartOnDemand>true</AllowStartOnDemand>
    <Enabled>true</Enabled>
    <Hidden>false</Hidden>
    <RunOnlyIfIdle>false</RunOnlyIfIdle>
    <WakeToRun>false</WakeToRun>
    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>
    <Priority>7</Priority>{restart}
  </Settings>
  <Actions Context="Author">
    <Exec>
      <Command>{comspec}</Command>
      <Arguments>{args}</Arguments>
    </Exec>
  </Actions>
</Task>"#,
            desc = xml_escape(label),
            comspec = xml_escape(&comspec),
            args = xml_escape(&comspec_args),
        )
    }

    /// The command line a task runs, as `(program, arguments)`.
    ///
    /// **`ADI.exe --supervise` whenever the launcher is installed beside us**, which is every
    /// packaged install. It is a GUI-subsystem binary, so the service gets no console window —
    /// and a console window is not cosmetic on Windows: closing one kills what is attached to
    /// it, which is how people stopped the platform by tidying their desktop. It also holds the
    /// service in a job object, so ending the task ends the service instead of orphaning it.
    ///
    /// The `cmd /C set VAR=… && prog > log` wrapper is the fallback for a tree that has no
    /// ADI.exe — a cargo checkout running `adi-mono up` — where a console is the least of it.
    fn action(
        launcher: Option<&str>,
        program: &[String],
        log: &str,
        env: &[(String, String)],
    ) -> (String, String) {
        if let Some(launcher) = launcher {
            let launcher = launcher.to_string();
            let mut args = format!("--supervise --log {}", quote_argv(log));
            for (k, v) in env {
                args.push_str(&format!(" --env {}", quote_argv(&format!("{k}={v}"))));
            }
            args.push_str(" --");
            for part in program {
                args.push(' ');
                args.push_str(&quote_argv(part));
            }
            return (launcher, args);
        }

        let (command, arguments) = split_program(program);
        let mut inner = String::new();
        for (k, v) in env {
            inner.push_str(&format!("set \"{}={}\" && ", cmd_escape(k), cmd_escape(v)));
        }
        inner.push_str(&quote_cmd(&command));
        if !arguments.is_empty() {
            inner.push(' ');
            inner.push_str(&arguments);
        }
        inner.push_str(&format!(" > {} 2>&1", quote_cmd(log)));
        ("cmd.exe".to_string(), format!("/C {inner}"))
    }

    /// The app's own file name, which `apps/windows/build.sh` renames the launcher binary to.
    const LAUNCHER_EXE: &str = "ADI.exe";

    /// `ADI.exe` beside this executable, if it is there. The package puts every binary in one
    /// `bin\` directory, so whichever of them is registering the task is a sibling of it.
    fn launcher_path() -> Option<String> {
        let path = std::env::current_exe().ok()?.parent()?.join(LAUNCHER_EXE);
        path.is_file().then(|| path.to_string_lossy().into_owned())
    }

    /// Quote one argument the way `CommandLineToArgvW` reads it — which is how Task Scheduler
    /// hands `<Arguments>` to the program, and how Rust's own `std::env::args` parses them back
    /// on the other side. Not the same rules as [`quote_cmd`]: there a quote is doubled, here a
    /// quote is backslash-escaped and the backslashes before it are themselves doubled.
    fn quote_argv(s: &str) -> String {
        if !s.is_empty() && !s.contains([' ', '\t', '"']) {
            return s.to_string();
        }
        let mut out = String::from("\"");
        let mut backslashes = 0;
        for ch in s.chars() {
            match ch {
                '\\' => {
                    backslashes += 1;
                    out.push('\\');
                }
                '"' => {
                    // The run of backslashes before a quote is doubled, then the quote escaped.
                    for _ in 0..=backslashes {
                        out.push('\\');
                    }
                    backslashes = 0;
                    out.push('"');
                }
                _ => {
                    backslashes = 0;
                    out.push(ch);
                }
            }
        }
        // A trailing backslash run would escape the closing quote if left alone.
        for _ in 0..backslashes {
            out.push('\\');
        }
        out.push('"');
        out
    }

    /// Who the task runs as, as Task Scheduler spells it: `DOMAIN\user`, or a bare user name
    /// when the machine reports no domain.
    fn current_user_id() -> Option<String> {
        let user = std::env::var("USERNAME").ok().filter(|u| !u.is_empty())?;
        match std::env::var("USERDOMAIN") {
            Ok(domain) if !domain.is_empty() => Some(format!("{domain}\\{user}")),
            _ => Some(user),
        }
    }

    /// The `<UserId>` line shared by the trigger and the principal.
    ///
    /// Load-bearing, not decoration: a `<LogonTrigger>` carrying no `<UserId>` means "at logon
    /// of *any* user", and registering that is an administrator-only act -- `schtasks /Create`
    /// answers "ERROR: Access is denied." for an ordinary user, so on a stock Windows account
    /// not one adi service can be registered and `adi up` brings up nothing. Naming the user
    /// makes the byte-identical registration succeed unelevated.
    fn user_id_element(user: Option<&str>) -> String {
        user.map_or(String::new(), |u| {
            format!("\n      <UserId>{}</UserId>", xml_escape(u))
        })
    }

    /// Split `[program, arg, ...]` into the command and a single quoted arguments string.
    fn split_program(program: &[String]) -> (String, String) {
        match program.split_first() {
            Some((cmd, rest)) => (cmd.clone(), join_args(rest)),
            None => (String::new(), String::new()),
        }
    }

    fn join_args(args: &[String]) -> String {
        args.iter()
            .map(|a| quote_cmd(a))
            .collect::<Vec<_>>()
            .join(" ")
    }

    /// Quote an argument for a `cmd /C` command line: wrap in double quotes if it contains a
    /// space or is empty, doubling any embedded quote.
    fn quote_cmd(s: &str) -> String {
        if s.is_empty() || s.contains([' ', '\t']) {
            format!("\"{}\"", s.replace('"', "\"\""))
        } else {
            s.to_string()
        }
    }

    /// Escape a value destined for `cmd`'s `set VAR=value` (the risky metacharacters inside a
    /// double-quoted `set`).
    fn cmd_escape(s: &str) -> String {
        s.replace('%', "%%").replace('"', "\"\"")
    }

    fn xml_escape(s: &str) -> String {
        s.replace('&', "&amp;")
            .replace('<', "&lt;")
            .replace('>', "&gt;")
            .replace('"', "&quot;")
    }

    /// Seconds → an ISO-8601 duration (`PT6H`, `PT90S`, …) for a task `<Interval>`.
    fn iso8601_duration(mut secs: u32) -> String {
        let h = secs / 3600;
        secs %= 3600;
        let m = secs / 60;
        let s = secs % 60;
        let mut out = String::from("PT");
        if h > 0 {
            out.push_str(&format!("{h}H"));
        }
        if m > 0 {
            out.push_str(&format!("{m}M"));
        }
        if s > 0 || (h == 0 && m == 0) {
            out.push_str(&format!("{s}S"));
        }
        out
    }

    fn utf16le_with_bom(s: &str) -> Vec<u8> {
        let mut bytes = vec![0xFF, 0xFE];
        for unit in s.encode_utf16() {
            bytes.extend_from_slice(&unit.to_le_bytes());
        }
        bytes
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        #[test]
        fn service_task_has_logon_trigger_and_restart() {
            let xml = task_xml(
                "family.adi.app.dns",
                &[
                    "C:\\adi\\adi-dns.exe".to_string(),
                    "C:\\cfg.toml".to_string(),
                ],
                "C:\\log.txt",
                &[("RUST_LOG".to_string(), "info".to_string())],
                None,
            );
            assert!(xml.contains("<LogonTrigger>"));
            assert!(xml.contains("<RestartOnFailure>"));
            // Both the trigger and the principal must name the user, or registering the task
            // needs administrator rights and a normal install can start nothing.
            if current_user_id().is_some() {
                assert_eq!(xml.matches("<UserId>").count(), 2);
            }
            assert!(xml.contains("family.adi.app.dns"));
            // Program, its arg, the log redirect, and the env var all ride in the cmd wrapper.
            assert!(xml.contains("adi-dns.exe"));
            // The cmd wrapper, because a test binary has no ADI.exe beside it — see
            // `a_packaged_install_runs_the_service_under_the_launcher` for what ships.
            assert!(xml.contains("set &quot;RUST_LOG=info&quot;"));
            assert!(xml.contains("2&gt;&amp;1"));
        }

        #[test]
        fn periodic_task_repeats_and_does_not_restart() {
            let xml = task_xml(
                "family.adi.app.updater",
                &["C:\\adi\\adi-mono.exe".to_string(), "update".to_string()],
                "C:\\log.txt",
                &[],
                Some(21600),
            );
            assert!(xml.contains("<Repetition>"));
            assert!(xml.contains("<Interval>PT6H</Interval>"));
            assert!(!xml.contains("RestartOnFailure"));
        }

        fn dns_program() -> Vec<String> {
            vec![
                r"C:\Program Files\ADI\bin\adi-dns.exe".to_string(),
                r"C:\cfg.toml".to_string(),
            ]
        }

        #[test]
        fn a_packaged_install_runs_the_service_under_the_launcher() {
            // No console window and no orphan: ADI.exe is a GUI-subsystem binary that holds the
            // service in a job object. Everything cmd used to carry is an argument now.
            let (command, args) = action(
                Some(r"C:\Program Files\ADI\bin\ADI.exe"),
                &dns_program(),
                r"C:\Users\adi\.adi\mono\logs\adi-dns.log",
                &[("RUST_LOG".to_string(), "info".to_string())],
            );
            assert_eq!(command, r"C:\Program Files\ADI\bin\ADI.exe");
            assert_eq!(
                args,
                concat!(
                    r#"--supervise --log C:\Users\adi\.adi\mono\logs\adi-dns.log "#,
                    r#"--env RUST_LOG=info "#,
                    r#"-- "C:\Program Files\ADI\bin\adi-dns.exe" C:\cfg.toml"#
                )
            );
        }

        #[test]
        fn a_checkout_with_no_launcher_falls_back_to_the_cmd_wrapper() {
            let (command, args) = action(
                None,
                &dns_program(),
                r"C:\log.txt",
                &[("RUST_LOG".to_string(), "info".to_string())],
            );
            assert_eq!(command, "cmd.exe");
            assert!(args.starts_with(r#"/C set "RUST_LOG=info" && "#));
            assert!(args.ends_with(r"> C:\log.txt 2>&1"));
        }

        #[test]
        fn argv_quoting_follows_commandlinetoargvw() {
            assert_eq!(quote_argv("plain"), "plain");
            assert_eq!(
                quote_argv(r"C:\adi\bin\adi-app.exe"),
                r"C:\adi\bin\adi-app.exe"
            );
            assert_eq!(
                quote_argv(r"C:\Program Files\ADI\bin\adi-app.exe"),
                "\"C:\\Program Files\\ADI\\bin\\adi-app.exe\""
            );
            // A trailing backslash must not escape the closing quote.
            assert_eq!(
                quote_argv(r"C:\Program Files\ADI\"),
                "\"C:\\Program Files\\ADI\\\\\""
            );
            assert_eq!(quote_argv(r#"say "hi""#), r#""say \"hi\"""#);
            assert_eq!(quote_argv(""), "\"\"");
        }

        #[test]
        fn user_id_element_is_named_or_absent() {
            assert_eq!(
                user_id_element(Some("ADI-WIN-TEST\\adi")),
                "\n      <UserId>ADI-WIN-TEST\\adi</UserId>"
            );
            assert_eq!(user_id_element(None), "");
        }

        #[test]
        fn iso8601_formats_durations() {
            assert_eq!(iso8601_duration(21600), "PT6H");
            assert_eq!(iso8601_duration(90), "PT1M30S");
            assert_eq!(iso8601_duration(45), "PT45S");
            assert_eq!(iso8601_duration(0), "PT0S");
        }

        #[test]
        fn utf16_output_starts_with_bom() {
            let bytes = utf16le_with_bom("A");
            assert_eq!(&bytes[..2], &[0xFF, 0xFE]);
            assert_eq!(&bytes[2..], &[0x41, 0x00]);
        }
    }
}

// ── Tests for the pure renderers — they run on every host, including the two that will never
//    execute the back-end they cover ───────────────────────────────────────────────────────────
#[cfg(test)]
mod tests {
    use std::cell::{Cell, RefCell};
    use std::path::PathBuf;
    use std::sync::atomic::{AtomicU32, Ordering};
    use std::time::Duration;

    use super::{UNLOAD_LIMIT, job, plist, unit};
    use crate::proc::Output;

    fn env(pairs: &[(&str, &str)]) -> Vec<(String, String)> {
        pairs
            .iter()
            .map(|(k, v)| ((*k).to_string(), (*v).to_string()))
            .collect()
    }

    fn argv(args: &[&str]) -> Vec<String> {
        args.iter().map(|a| (*a).to_string()).collect()
    }

    // MARK: launchd plists (macOS)

    #[test]
    fn plist_contains_label_and_program() {
        let xml = plist::plist_xml(
            "family.adi.app.dns",
            &argv(&["/opt/adi-dns", "/cfg.toml"]),
            "/tmp/log",
            &env(&[("RUST_LOG", "info")]),
        );
        assert!(xml.contains("<string>family.adi.app.dns</string>"));
        assert!(xml.contains("<string>/opt/adi-dns</string>"));
        assert!(xml.contains("<string>/cfg.toml</string>"));
        assert!(xml.contains("<key>RUST_LOG</key><string>info</string>"));
        assert!(xml.contains("<key>KeepAlive</key>"));
    }

    #[test]
    fn plist_omits_env_dict_when_empty() {
        let xml = plist::plist_xml("l", &argv(&["/bin/x"]), "/tmp/log", &[]);
        assert!(!xml.contains("EnvironmentVariables"));
    }

    #[test]
    fn periodic_plist_swaps_keepalive_for_a_start_interval() {
        let xml = plist::plist_xml_periodic(
            "family.adi.app.updater",
            &argv(&["/opt/adi-mono", "update"]),
            "/tmp/log",
            &[],
            21600,
        );
        assert!(xml.contains("<key>StartInterval</key>"));
        assert!(xml.contains("<integer>21600</integer>"));
        assert!(xml.contains("<key>RunAtLoad</key>"));
        assert!(!xml.contains("KeepAlive"));
    }

    /// The value launchd reads for `ProcessType`: the `<string>` straight after the key, with the
    /// key present once. A bare `contains("Interactive")` would also pass on a label or a path.
    fn process_type(xml: &str) -> &str {
        let Some((_, rest)) = xml.split_once("<key>ProcessType</key>") else {
            panic!("no ProcessType key: {xml}");
        };
        assert!(
            !rest.contains("<key>ProcessType</key>"),
            "ProcessType set twice: {xml}"
        );
        let Some((value, _)) = rest
            .trim_start()
            .strip_prefix("<string>")
            .and_then(|value| value.split_once("</string>"))
        else {
            panic!("ProcessType is not followed by a string: {xml}");
        };
        value
    }

    /// Nothing else notices this value: a job in the wrong class still loads and runs, only
    /// slower, and so does every dev server and agent run it spawns.
    #[test]
    fn a_keepalive_service_runs_unthrottled() {
        let xml = plist::plist_xml(
            "family.adi.app.control-panel",
            &argv(&["/opt/adi-app", "8000"]),
            "/tmp/log",
            &[],
        );
        assert_eq!(process_type(&xml), "Interactive");
    }

    #[test]
    fn a_periodic_job_stays_background_work() {
        let xml = plist::plist_xml_periodic(
            "family.adi.app.updater",
            &argv(&["/opt/adi-mono", "update"]),
            "/tmp/log",
            &[],
            21600,
        );
        assert_eq!(process_type(&xml), "Background");
    }

    /// The seconds launchd reads for `ExitTimeOut`, once for every time the key is there.
    fn exit_timeouts(xml: &str) -> Vec<u64> {
        xml.split("<key>ExitTimeOut</key>")
            .skip(1)
            .map(|rest| {
                rest.trim_start()
                    .strip_prefix("<integer>")
                    .and_then(|value| value.split_once("</integer>")?.0.parse().ok())
                    .unwrap_or_else(|| panic!("ExitTimeOut is not followed by a number: {xml}"))
            })
            .collect()
    }

    fn keepalive_plist(label: &str) -> String {
        plist::plist_xml(label, &argv(&["/opt/adi"]), "/tmp/log", &[])
    }

    /// Killed any sooner, the supervisor leaves behind the services that were slow to stop, and the
    /// next one starts each of them a second time.
    #[test]
    fn the_supervisor_gets_the_time_it_needs_to_stop_its_services() {
        let xml = keepalive_plist(&crate::dashboards::label());
        let [seconds] = exit_timeouts(&xml)[..] else {
            panic!("expected one ExitTimeOut: {xml}");
        };
        assert!(
            seconds > 20,
            "adi-hive waits that long for its services (TERM_TIMEOUT in its main.rs): {seconds}"
        );
        assert!(
            Duration::from_secs(seconds) < UNLOAD_LIMIT,
            "an install would give up on a supervisor that is still stopping: {seconds}"
        );
    }

    /// The panel least of all: it stops only when its request handlers have returned, however long
    /// that takes, and is offline until then.
    #[test]
    fn no_other_job_may_take_longer_to_stop() {
        let front_door = adi_config::Flavor::current().label("dns-landing");
        for label in [crate::app::label(), crate::dns::label(), front_door] {
            let xml = keepalive_plist(&label);
            assert!(exit_timeouts(&xml).is_empty(), "{xml}");
        }
    }

    #[test]
    fn xml_escapes_markup() {
        assert_eq!(
            plist::xml_escape("a & b < c > d"),
            "a &amp; b &lt; c &gt; d"
        );
    }

    // MARK: installing a launchd job — scripted, never on the machine this runs on

    /// What [`job::install`] did to a launchd that a test made up.
    struct Installed {
        result: Result<(), String>,
        /// The calls in order, the plist without its directory.
        calls: Vec<String>,
        /// How often it tried to `bootstrap`, and whether launchd took any of them.
        tries: u32,
        loaded: bool,
        /// How long it paused in all. No test waits for real.
        paused: Duration,
    }

    /// An empty directory of its own for each caller.
    fn agents_dir() -> PathBuf {
        static NEXT: AtomicU32 = AtomicU32::new(0);
        let dir = std::env::temp_dir().join(format!(
            "adi-launchd-{}-{}",
            std::process::id(),
            NEXT.fetch_add(1, Ordering::Relaxed)
        ));
        std::fs::create_dir_all(&dir).expect("create the directory");
        dir
    }

    /// Runs [`job::install`] against a launchd that answers each subcommand with the exit status
    /// `launchd` gives it.
    fn install(launchd: impl FnMut(&str) -> i32) -> Installed {
        let dir = agents_dir();
        let plist = dir.join("dashboards.plist");
        let launchd = RefCell::new(launchd);
        let calls = RefCell::new(Vec::new());
        let (tries, loaded) = (Cell::new(0), Cell::new(false));
        let paused = Cell::new(Duration::ZERO);
        let result = job::install(
            "family.adi.app.dashboards",
            "gui/501",
            &plist,
            "<plist/>",
            |args| {
                let call = args.join(" ");
                calls
                    .borrow_mut()
                    .push(call.replace(&*plist.to_string_lossy(), "dashboards.plist"));
                let status = (launchd.borrow_mut())(args[0]);
                if args[0] == "bootstrap" {
                    tries.set(tries.get() + 1);
                    loaded.set(loaded.get() || status == 0);
                }
                Output {
                    status,
                    text: format!("{} failed: Input/output error\n", args[0]),
                }
            },
            |time| paused.set(paused.get() + time),
        );
        let _ = std::fs::remove_dir_all(&dir);
        Installed {
            result,
            calls: calls.into_inner(),
            tries: tries.get(),
            loaded: loaded.get(),
            paused: paused.get(),
        }
    }

    /// A service switched back on while its old process is stopping. A `bootstrap` in that time is
    /// refused, and `KeepAlive` never brings back a job that is not loaded.
    #[test]
    fn a_job_is_loaded_again_only_once_the_old_one_is_gone() {
        let mut looks_left = 3;
        let run = install(|subcommand| match subcommand {
            "print" if looks_left > 0 => {
                looks_left -= 1;
                0
            }
            "print" => 113,
            "bootstrap" if looks_left > 0 => 5,
            _ => 0,
        });

        assert_eq!(run.result, Ok(()));
        assert!(run.loaded, "nothing is loaded after {:?}", run.calls);
        assert_eq!(
            run.calls,
            [
                "enable gui/501/family.adi.app.dashboards",
                "bootout gui/501/family.adi.app.dashboards",
                "print gui/501/family.adi.app.dashboards",
                "print gui/501/family.adi.app.dashboards",
                "print gui/501/family.adi.app.dashboards",
                "print gui/501/family.adi.app.dashboards",
                "bootstrap gui/501 dashboards.plist",
            ]
        );
    }

    /// Tried all the same, the `bootstrap` would be refused with the old job still answering
    /// `print`, which is what a job that somebody else loaded looks like.
    #[test]
    fn an_old_job_that_never_goes_is_an_error_that_names_the_service() {
        let run = install(|subcommand| match subcommand {
            "bootstrap" => 5,
            _ => 0,
        });

        let error = run.result.expect_err("nothing new was loaded");
        assert!(error.contains("family.adi.app.dashboards"), "{error}");
        assert_eq!(run.tries, 0);
        assert_eq!(run.paused, UNLOAD_LIMIT);
    }

    #[test]
    fn a_launchctl_that_did_not_run_does_not_say_that_the_old_job_is_gone() {
        let mut looks = [0, -1, 0].into_iter();
        let run = install(|subcommand| match subcommand {
            "print" => looks.next().unwrap_or(113),
            "bootstrap" if looks.len() > 0 => 5,
            _ => 0,
        });

        assert_eq!(run.result, Ok(()));
        assert!(
            run.loaded,
            "took the old job for a new one: {:?}",
            run.calls
        );
    }

    #[test]
    fn a_job_that_was_not_loaded_is_loaded_without_a_pause() {
        let run = install(|subcommand| match subcommand {
            "bootout" => 3,
            "print" => 113,
            _ => 0,
        });

        assert_eq!(run.result, Ok(()));
        assert!(run.loaded, "{:?}", run.calls);
        assert_eq!(run.paused, Duration::ZERO);
    }

    /// `launchctl disable` outlasts the job it was used on: launchd refuses to load the label until
    /// it is enabled again.
    #[test]
    fn a_label_that_was_disabled_is_loaded_at_the_first_try() {
        let mut enabled = false;
        let run = install(|subcommand| match subcommand {
            "enable" => {
                enabled = true;
                0
            }
            "print" => 113,
            "bootstrap" if !enabled => 5,
            _ => 0,
        });

        assert_eq!(run.result, Ok(()));
        assert!(run.loaded, "{:?}", run.calls);
        assert_eq!(run.tries, 1);
    }

    #[test]
    fn a_bootstrap_that_is_refused_for_a_moment_is_tried_again() {
        let mut refusals = 2;
        let run = install(|subcommand| match subcommand {
            "print" => 113,
            "bootstrap" if refusals > 0 => {
                refusals -= 1;
                5
            }
            _ => 0,
        });

        assert_eq!(run.result, Ok(()));
        assert!(run.loaded, "{:?}", run.calls);
    }

    #[test]
    fn a_bootstrap_that_is_always_refused_is_an_error_with_the_reason() {
        let run = install(|subcommand| match subcommand {
            "print" => 113,
            "bootstrap" => 5,
            _ => 0,
        });

        assert_eq!(
            run.result.expect_err("nothing was loaded"),
            "launchctl bootstrap family.adi.app.dashboards failed (5): \
             bootstrap failed: Input/output error"
        );
        assert_eq!(run.tries, 10);
    }

    #[test]
    fn a_job_that_somebody_else_loaded_meanwhile_counts_as_loaded() {
        let mut taken = false;
        let run = install(|subcommand| match subcommand {
            "print" if !taken => 113,
            "bootstrap" => {
                taken = true;
                5
            }
            _ => 0,
        });

        assert_eq!(run.result, Ok(()));
        assert_eq!(run.tries, 1);
    }

    /// Two `up`s at once. Side by side, the second would sit out the limit in front of the job that
    /// the first has just loaded, and then call it a failure.
    #[cfg(unix)] // Windows does not open a directory as a file, and has no launchd.
    #[test]
    fn only_one_install_at_a_time_talks_to_launchd() {
        let dir = agents_dir();
        let calls = RefCell::new(Vec::new());
        let result = job::install(
            "family.adi.app.dashboards",
            "gui/501",
            &dir.join("dashboards.plist"),
            "<plist/>",
            |args| {
                let another = std::fs::File::open(&dir).expect("open the directory");
                let kept_out = matches!(another.try_lock(), Err(std::fs::TryLockError::WouldBlock));
                calls.borrow_mut().push((args[0].to_string(), kept_out));
                Output {
                    status: if args[0] == "print" { 113 } else { 0 },
                    text: String::new(),
                }
            },
            |_| {},
        );
        let _ = std::fs::remove_dir_all(&dir);

        assert_eq!(result, Ok(()));
        assert_eq!(
            calls.into_inner(),
            ["enable", "bootout", "print", "bootstrap"].map(|call| (call.to_string(), true))
        );
    }

    #[test]
    fn a_service_whose_plist_cannot_be_written_is_not_stopped() {
        let dir = agents_dir();
        let in_the_way = dir.join("LaunchAgents");
        std::fs::write(&in_the_way, "").expect("put a file where the directory belongs");

        let result = job::install(
            "family.adi.app.dashboards",
            "gui/501",
            &in_the_way.join("dashboards.plist"),
            "<plist/>",
            |args| panic!("launchctl {args:?}"),
            |_| {},
        );
        let _ = std::fs::remove_dir_all(&dir);

        let error = result.expect_err("there is no file to load");
        assert!(error.contains("dashboards.plist"), "{error}");
    }

    // MARK: which program an installed definition runs

    #[test]
    fn a_plist_tells_which_program_it_runs() {
        for program in [
            "/Applications/ADI.app/Contents/Resources/adi-hive",
            "/opt/R&D <&lt;new>/adi hive",
        ] {
            let xml = plist::plist_xml(
                "family.adi.app.dashboards",
                &argv(&[program, "/cfg/hive.yaml"]),
                "/tmp/log",
                &env(&[("HOME", "/Users/n")]),
            );
            assert_eq!(plist::program(&xml).as_deref(), Some(program));
        }
    }

    #[test]
    fn a_unit_tells_which_program_it_runs() {
        for program in [
            "/home/n/.adi/bin/adi-hive",
            r#"/opt/100% "new"\now\%h/adi hive"#,
        ] {
            let text = unit::service_unit(
                "family.adi.app.dashboards",
                &argv(&[program, "/cfg/hive.yaml"]),
                "/tmp/log",
                &env(&[("HOME", "/home/n")]),
            );
            assert_eq!(unit::program(&text).as_deref(), Some(program));
        }
    }

    /// Whoever asks takes `None` for "it may be any program". A wrong path would be taken at its
    /// word.
    #[test]
    fn a_definition_that_somebody_rewrote_tells_nothing_rather_than_something_wrong() {
        for xml in [
            "",
            "<key>Program</key><string>/opt/adi-hive</string>",
            "<key>ProgramArguments</key><array><string>adi-hive</string></array>",
        ] {
            assert_eq!(plist::program(xml), None, "{xml}");
        }
        for text in [
            "",
            "[Service]\nType=simple\n",
            "ExecStart=-/opt/adi-hive /cfg/hive.yaml\n",
            "ExecStart=\"%h/.adi/bin/adi-hive\"\n",
            "ExecStart=\"/home/%u/adi-hive\"\n",
            "ExecStart=\"/opt/\\x61di-hive\"\n",
            "ExecStart=\"/opt/adi-hive\n",
        ] {
            assert_eq!(unit::program(text), None, "{text}");
        }
    }

    // MARK: systemd units (Linux)

    /// A unit file is a flat list of `Key=value` lines under `[Section]` headers. Anything else
    /// on a line means a value escaped its directive, which is the failure mode every escaping
    /// rule below exists to prevent — so assert the shape, not just the presence of substrings.
    fn assert_well_formed(text: &str) {
        for line in text.lines() {
            if line.is_empty() || line.starts_with('#') {
                continue;
            }
            assert!(
                (line.starts_with('[') && line.ends_with(']')) || line.contains('='),
                "stray line in unit file: {line:?}\n---\n{text}"
            );
        }
    }

    fn daemon_unit() -> String {
        unit::service_unit(
            "family.adi.app.dns",
            &argv(&["/opt/adi/adi-dns", "/home/n/.adi/mono/dns/adi-dns.toml"]),
            "/home/n/.adi/mono/logs/adi-dns.log",
            &env(&[("RUST_LOG", "info")]),
        )
    }

    #[test]
    fn service_unit_carries_program_env_and_log() {
        let u = daemon_unit();
        assert_well_formed(&u);
        assert!(u.contains("[Unit]") && u.contains("[Service]") && u.contains("[Install]"));
        assert!(u.contains("Description=ADI service family.adi.app.dns"));
        assert!(
            u.contains("ExecStart=\"/opt/adi/adi-dns\" \"/home/n/.adi/mono/dns/adi-dns.toml\"\n"),
            "got: {u}"
        );
        assert!(u.contains("Environment=\"RUST_LOG=info\"\n"));
        // Same log file the rest of adi-core computes, so the panel's log view keeps working.
        assert!(u.contains("StandardOutput=append:/home/n/.adi/mono/logs/adi-dns.log\n"));
        assert!(u.contains("StandardError=append:/home/n/.adi/mono/logs/adi-dns.log\n"));
        assert!(u.contains("WantedBy=default.target"));
    }

    #[test]
    fn service_unit_restarts_forever_with_a_backoff() {
        let u = daemon_unit();
        assert!(u.contains("Restart=always\n"), "got: {u}");
        assert!(u.contains("RestartSec=2\n"), "got: {u}");
        // The KeepAlive analog: systemd's default start limit would give up after five restarts.
        assert!(u.contains("StartLimitIntervalSec=0\n"), "got: {u}");
    }

    #[test]
    fn service_unit_omits_caller_environment_lines_when_there_is_no_env() {
        let u = unit::service_unit("l", &argv(&["/bin/x"]), "/tmp/log", &[]);
        // One line remains no matter what: the PATH every unit carries. Nothing from the caller.
        assert_eq!(u.matches("Environment=").count(), 1, "got: {u}");
        assert!(u.contains("Environment=\"PATH="), "got: {u}");
        assert!(!u.contains("RUST_LOG"), "got: {u}");
    }

    /// A `systemd --user` unit inherits the manager's bare PATH, and a node runs two things by
    /// bare name through it: `bun` (every dashboard runner) and `adi-mono` (every `tools/.bin`
    /// shim). Both live outside the default, so the unit has to carry them or a node supervises
    /// services that cannot find the programs they are made of.
    #[test]
    fn service_unit_path_covers_the_package_dir_and_bun() {
        let u = unit::service_unit(
            "family.adi.app.dashboards",
            &argv(&[
                "/home/adi/.local/adi/bin/adi-hive",
                "/home/adi/.adi/mono/x.yaml",
            ]),
            "/tmp/log",
            &[],
        );
        let path = u
            .lines()
            .find(|l| l.starts_with("Environment=\"PATH="))
            .unwrap_or_else(|| panic!("no PATH line: {u}"));
        // The package's own bin dir, derived from the supervised binary, and ahead of the rest.
        assert!(
            path.starts_with("Environment=\"PATH=/home/adi/.local/adi/bin:"),
            "got: {path}"
        );
        assert!(path.contains("/.bun/bin:"), "got: {path}");
        assert!(path.contains("/usr/bin"), "got: {path}");
        // Deduped: the standard list must not repeat a directory already contributed above.
        let dirs: Vec<&str> = path
            .trim_start_matches("Environment=\"PATH=")
            .trim_end_matches('"')
            .split(':')
            .collect();
        let mut unique = dirs.clone();
        unique.sort_unstable();
        unique.dedup();
        assert_eq!(unique.len(), dirs.len(), "duplicate dirs in {path}");
    }

    /// An explicit PATH is an override, not a suggestion — prepending to it silently would make
    /// it mean something other than what the caller wrote.
    #[test]
    fn an_explicit_path_from_the_caller_is_left_alone() {
        let u = unit::service_unit(
            "l",
            &argv(&["/opt/adi/adi-dns"]),
            "/tmp/log",
            &[("PATH".to_string(), "/only/this".to_string())],
        );
        assert!(u.contains("Environment=\"PATH=/only/this\"\n"), "got: {u}");
        assert_eq!(u.matches("Environment=").count(), 1, "got: {u}");
    }

    #[test]
    fn periodic_service_is_a_oneshot_that_the_timer_owns() {
        let u = unit::service_unit_periodic(
            "family.adi.app.updater",
            &argv(&["/opt/adi/adi-mono", "update", "run", "--quiet"]),
            "/tmp/log",
            &[],
        );
        assert_well_formed(&u);
        assert!(u.contains("Type=oneshot\n"), "got: {u}");
        // A job meant to exit must not be restarted, and must not be enabled in its own right —
        // an [Install] section would run it once per boot on top of the schedule.
        assert!(!u.contains("Restart="), "got: {u}");
        assert!(!u.contains("[Install]"), "got: {u}");
        assert!(u.contains("ExecStart=\"/opt/adi/adi-mono\" \"update\" \"run\" \"--quiet\"\n"));
    }

    #[test]
    fn timer_unit_drives_its_service_on_the_interval() {
        let t = unit::timer_unit("family.adi.app.updater", 21600);
        assert_well_formed(&t);
        assert!(t.contains("[Timer]"));
        assert!(
            t.contains("Unit=family.adi.app.updater.service\n"),
            "got: {t}"
        );
        // First run after the timer starts, then every interval — systemd has no StartInterval.
        assert!(t.contains("OnActiveSec=21600\n"), "got: {t}");
        assert!(t.contains("OnUnitActiveSec=21600\n"), "got: {t}");
        assert!(t.contains("WantedBy=timers.target"), "got: {t}");
    }

    // MARK: what a stopped unit takes down with it

    fn panel_unit() -> String {
        unit::service_unit(
            &crate::app::label(),
            &argv(&["/opt/adi/adi-app", "8000"]),
            "/home/n/.adi/mono/logs/adi-app.log",
            &[],
        )
    }

    /// Every value `key` has in the `[Service]` section, the only one systemd reads these
    /// directives from: anywhere else they are a warning in the journal and nothing more.
    fn service_values<'a>(text: &'a str, key: &str) -> Vec<&'a str> {
        text.lines()
            .skip_while(|line| *line != "[Service]")
            .skip(1)
            .take_while(|line| !line.starts_with('['))
            .filter_map(|line| line.strip_prefix(key)?.strip_prefix('='))
            .collect()
    }

    /// An agent run leads a process group of its own and is in the unit's cgroup all the same,
    /// which is what systemd ends by default.
    #[test]
    fn a_stopped_panel_spares_the_runs_in_its_cgroup() {
        let u = panel_unit();
        assert_well_formed(&u);
        assert_eq!(service_values(&u, "KillMode"), ["process"], "got: {u}");
    }

    /// A hive supervises what it starts: services that outlived it would each be started a second
    /// time by the next one.
    #[test]
    fn every_other_unit_still_ends_all_it_started() {
        let program = argv(&["/opt/adi/adi-hive"]);
        let daemons = [
            crate::dashboards::label(),
            crate::dns::label(),
            adi_config::Flavor::current().label("dns-landing"),
        ]
        .map(|label| unit::service_unit(&label, &program, "/tmp/log", &[]));
        let oneshot =
            unit::service_unit_periodic("family.adi.app.updater", &program, "/tmp/log", &[]);
        for u in daemons.iter().chain([&oneshot]) {
            for key in ["KillMode", "ExecStop", "ExecStopPost"] {
                assert!(service_values(u, key).is_empty(), "{key} in: {u}");
            }
        }
    }

    /// The script that `key=` hands `/bin/sh` in the panel's unit, as the shell gets it: systemd
    /// has turned `\"` into `"`, `%n` into the unit's name and `$$` into `$`.
    #[cfg(unix)]
    fn panel_script(key: &str) -> String {
        let u = panel_unit();
        let [line] = service_values(&u, key)[..] else {
            panic!("expected one {key}: {u}");
        };
        let Some(script) = line
            .strip_prefix("-/bin/sh -c \"")
            .and_then(|rest| rest.strip_suffix('"'))
        else {
            panic!("not one quoted shell script: {line}");
        };
        let rest = ["\\\"", "%n", "$$"]
            .iter()
            .fold(script.to_string(), |rest, escape| rest.replace(escape, ""));
        assert!(
            !rest.contains(['"', '\\', '%', '$']),
            "systemd would rewrite more than this undoes: {line}"
        );
        script
            .replace("\\\"", "\"")
            .replace("%n", &unit::service_name(&crate::app::label()))
            .replace("$$", "$")
    }

    /// The shells a node may have as `/bin/sh`, as far as this host has them. dash is the one on
    /// Debian and Ubuntu, and it refuses spellings of a group kill that bash takes; a macOS
    /// checkout has it under its own name only.
    #[cfg(unix)]
    fn shells() -> impl Iterator<Item = &'static str> {
        ["/bin/sh", "/bin/dash"]
            .into_iter()
            .filter(|shell| std::path::Path::new(shell).exists())
    }

    /// What `shell` prints for `script` with `$MAINPID` set to `main_pid`, or not set at all.
    /// systemd sets it for as long as the main process lives.
    #[cfg(unix)]
    fn printed(shell: &str, main_pid: Option<&str>, script: &str) -> String {
        let mut command = std::process::Command::new(shell);
        command.args(["-c", script]).env_remove("MAINPID");
        if let Some(pid) = main_pid {
            command.env("MAINPID", pid);
        }
        let out = command.output().expect("run the script");
        String::from_utf8_lossy(&out.stdout).into_owned()
    }

    /// `script` where `systemctl` is a shell function with `answer` for a body, and fails unless it
    /// is asked for the pid of a main process that is gone. The real one takes the near misses
    /// without complaint: `MainPID` is 0 by then, and without `--user` it asks the system manager,
    /// which does not have the unit.
    #[cfg(unix)]
    fn with_systemctl(answer: &str, script: &str) -> String {
        let unit = unit::service_name(&crate::app::label());
        let question = format!("--user show --property=ExecMainPID --value {unit}");
        format!("systemctl() {{ [ \"$*\" = \"{question}\" ] && {answer}; }}; {script}")
    }

    /// Stands in for the panel: a shell that runs `script` and leads a process group, with a pipe
    /// for stdout that stays open until the last process of that group is gone.
    #[cfg(unix)]
    fn spawn_panel(script: &str) -> (std::process::Child, std::process::ChildStdout) {
        use std::os::unix::process::CommandExt as _;
        use std::process::Stdio;

        let mut panel = std::process::Command::new("/bin/sh")
            .args(["-c", script])
            .process_group(0)
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .expect("spawn the panel");
        let stdout = panel.stdout.take().expect("piped");
        (panel, stdout)
    }

    /// Whether everything that holds the other end of `pipe` ends, given ample time.
    #[cfg(unix)]
    fn ends(mut pipe: impl std::io::Read + Send + 'static) -> bool {
        let (ended, end) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            let _ = pipe.read_to_end(&mut Vec::new());
            let _ = ended.send(());
        });
        end.recv_timeout(std::time::Duration::from_secs(30)).is_ok()
    }

    /// Stands in for an agent run: it leads a group of its own, answers a line for as long as it
    /// lives, and ends by itself when its stdin closes.
    #[cfg(unix)]
    fn spawn_run() -> std::process::Child {
        use std::os::unix::process::CommandExt as _;
        use std::process::Stdio;

        std::process::Command::new("cat")
            .process_group(0)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .expect("spawn the run")
    }

    #[cfg(unix)]
    fn assert_still_answers(mut run: std::process::Child, shell: &str) {
        use std::io::{BufRead as _, BufReader, Write as _};

        let mut stdin = run.stdin.take().expect("piped");
        stdin.write_all(b"alive\n").expect("the run still reads");
        let mut line = String::new();
        BufReader::new(run.stdout.take().expect("piped"))
            .read_line(&mut line)
            .expect("the run still answers");
        assert_eq!(line, "alive\n", "{shell}: the run was ended as well");
        drop(stdin);
        run.wait().expect("the run ends with its input");
    }

    /// The panel exits only when its request handlers have returned, and one that waits for a tool
    /// returns when the tool ends. Signalled alone, such a panel is offline until systemd kills it.
    #[cfg(unix)]
    #[test]
    fn a_stop_ends_the_child_the_panel_is_waiting_for() {
        use std::io::{BufRead as _, BufReader};

        let script = panel_script("ExecStop");
        for shell in shells() {
            let run = spawn_run();
            // A shell acts on a trapped signal only once the command it waits for has ended.
            let (mut panel, stdout) =
                spawn_panel("trap : TERM; /bin/sh -c 'echo up; exec sleep 60'; exit 0");
            let mut stdout = BufReader::new(stdout);
            let mut up = String::new();
            stdout.read_line(&mut up).expect("the child starts");
            assert_eq!(up, "up\n");

            printed(shell, Some(&panel.id().to_string()), &script);

            assert!(ends(stdout), "{shell}: the panel still waits for its child");
            panel.wait().expect("the panel exits");
            assert_still_answers(run, shell);
        }
    }

    /// launchd's rule for a job that died: what it left in its own process group goes with it, and
    /// a child that leads another group never notices.
    #[cfg(unix)]
    #[test]
    fn a_stopped_panel_ends_its_own_group_and_no_other() {
        let script = panel_script("ExecStopPost");
        for shell in shells() {
            let run = spawn_run();
            let (mut panel, left_behind) = spawn_panel("sleep 60 &");
            panel.wait().expect("the panel exits");

            let answer = format!("echo {}", panel.id());
            printed(shell, None, &with_systemctl(&answer, &script));

            assert!(
                ends(left_behind),
                "{shell}: what the panel left in its own group outlived it"
            );
            assert_still_answers(run, shell);
        }
    }

    /// `kill -- -1` is every process the user has, and `kill -- -0` the caller's own group. The
    /// `kill` is swapped for an `echo` before anything runs, because a broken guard would
    /// otherwise end the session this test runs in.
    #[cfg(unix)]
    #[test]
    fn a_stopped_panel_signals_nobody_without_a_main_pid() {
        let [stop, stop_post] = ["ExecStop", "ExecStopPost"].map(|key| {
            let script = panel_script(key).replace("kill -s TERM", "echo");
            assert!(!script.contains("kill"), "could still signal: {script}");
            script
        });
        for shell in shells() {
            assert_eq!(printed(shell, None, &stop), "", "{shell}");
            assert_eq!(printed(shell, Some("4242"), &stop), "-- -4242\n", "{shell}");

            for answer in ["echo 0", "echo 1", "echo", "echo n/a", "false"] {
                let signalled = printed(shell, None, &with_systemctl(answer, &stop_post));
                assert_eq!(signalled, "", "{shell}, systemctl: {answer}");
            }
            let signalled = printed(shell, None, &with_systemctl("echo 4242", &stop_post));
            assert_eq!(signalled, "-- -4242\n", "{shell}");
        }
    }

    // MARK: label → filename, a total function confined to the unit directory

    #[test]
    fn ordinary_labels_map_to_their_own_name() {
        assert_eq!(
            unit::service_name("family.adi.app.control-panel"),
            "family.adi.app.control-panel.service"
        );
        assert_eq!(
            unit::timer_name("family.adi.app.updater"),
            "family.adi.app.updater.timer"
        );
    }

    #[test]
    fn hostile_labels_cannot_escape_the_unit_directory() {
        for label in [
            "../../etc/systemd/user/sshd",
            "..",
            ".",
            "a/b",
            "..\\..\\evil",
            "/etc/passwd",
            "sudo rm -rf /",
            "nul\0byte",
            "юникод",
            "tab\there",
        ] {
            let name = unit::service_name(label);
            assert!(!name.contains('/'), "{label:?} → {name:?}");
            assert!(!name.contains('\\'), "{label:?} → {name:?}");
            assert!(
                !name.contains(std::path::MAIN_SEPARATOR),
                "{label:?} → {name:?}"
            );
            assert!(!name.starts_with('.'), "{label:?} → {name:?}");
            assert!(name.ends_with(".service"), "{label:?} → {name:?}");
            assert!(name.is_ascii(), "{label:?} → {name:?}");
            // Joining onto the unit directory must stay inside it: one component, and not `..`.
            let joined = std::path::Path::new("/u").join(&name);
            assert_eq!(joined.parent(), Some(std::path::Path::new("/u")));
        }
    }

    #[test]
    fn the_empty_label_still_names_a_file() {
        assert_eq!(unit::service_name(""), "adi-unnamed.service");
        assert_eq!(unit::timer_name(""), "adi-unnamed.timer");
    }

    #[test]
    fn a_very_long_label_is_truncated_to_a_legal_filename() {
        let name = unit::service_name(&"x".repeat(4096));
        assert!(name.len() < 255, "len {}", name.len());
        assert!(name.ends_with(".service"));
    }

    // MARK: escaping — a value must never become a directive

    #[test]
    fn env_values_escape_specifiers_quotes_and_backslashes() {
        let u = unit::service_unit(
            "l",
            &argv(&["/bin/x"]),
            "/tmp/log",
            &env(&[
                ("PROMPT", "100%"),
                ("QUOTED", "a\"b"),
                ("WIN", "C:\\adi"),
                ("MULTI", "one\ntwo"),
            ]),
        );
        assert_well_formed(&u);
        // `%` is a systemd specifier prefix; `%%` is the literal.
        assert!(u.contains("Environment=\"PROMPT=100%%\"\n"), "got: {u}");
        assert!(u.contains("Environment=\"QUOTED=a\\\"b\"\n"), "got: {u}");
        assert!(u.contains("Environment=\"WIN=C:\\\\adi\"\n"), "got: {u}");
        // A raw newline would have started a new directive.
        assert!(u.contains("Environment=\"MULTI=one\\ntwo\"\n"), "got: {u}");
    }

    #[test]
    fn program_arguments_stay_single_words() {
        let u = unit::service_unit(
            "l",
            &argv(&["/opt/adi tools/adi-dns", "--config=/tmp/a b.toml"]),
            "/tmp/log",
            &[],
        );
        assert_well_formed(&u);
        assert!(
            u.contains("ExecStart=\"/opt/adi tools/adi-dns\" \"--config=/tmp/a b.toml\"\n"),
            "got: {u}"
        );
    }

    #[test]
    fn a_newline_in_the_label_cannot_inject_a_directive() {
        let u = unit::service_unit(
            "evil\nExecStartPre=/bin/rm -rf /",
            &argv(&["/bin/x"]),
            "/tmp/log",
            &[],
        );
        assert_well_formed(&u);
        assert!(!u.contains("\nExecStartPre="), "got: {u}");
    }

    #[test]
    fn a_trailing_backslash_in_the_label_cannot_swallow_the_next_directive() {
        // An unescaped `evil\` would make systemd read the *following* line as part of the
        // description, silently dropping whatever that line configured.
        let u = unit::service_unit("evil\\", &argv(&["/bin/x"]), "/tmp/log", &[]);
        assert_well_formed(&u);
        assert!(u.contains("Description=ADI service evil\\\\\n"), "got: {u}");
        assert!(u.contains("\nAfter=network-online.target"), "got: {u}");
    }

    #[test]
    fn a_percent_in_free_text_is_not_a_specifier() {
        let u = unit::service_unit("100%done", &argv(&["/bin/x"]), "/tmp/log", &[]);
        assert!(
            u.contains("Description=ADI service 100%%done\n"),
            "got: {u}"
        );
    }
}
