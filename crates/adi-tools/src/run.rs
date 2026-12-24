//! Running a tool. A tool is a small CLI an agent invokes; both ways it runs — the CLI's
//! `tools run <id>` (which inherits the caller's stdio and forwards the exit code) and the app's
//! ▶ Run button (which captures the output for the UI) — build the same [`std::process::Command`]
//! through [`command`], then decide only *how* to spawn it.
//!
//! Only the captured run is bounded, in how long it may take and in how much of its output is kept.
//! A terminal has somebody at it to press ctrl-C. Behind the button one of the app's threads waits
//! while the app's memory fills, and closing the browser stops neither. The same pieces bound a tool
//! that is asked for its [`help`](crate::help), which a launch is waiting for.

use std::io::{ErrorKind, Read};
use std::path::Path;
use std::process::{Child, Command, ExitStatus, Stdio};
use std::sync::{Arc, Mutex, PoisonError};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use crate::error::{Error, Result};
use crate::tool::{BUN, RUNTIME_TS, SH, Tool, normalize_runtime};

/// How long a captured run may take. Generous, because a person asked for it and a slow tool is not
/// a broken one: what this has to end is a tool that was never going to exit, like a watcher, a
/// server or a `tail -f`.
const DEFAULT_LIMIT: Duration = Duration::from_secs(10 * 60);

/// Overrides [`DEFAULT_LIMIT`], in whole seconds. Read from the environment of the process doing
/// the run, which for the ▶ Run button is adi-app's.
const LIMIT_ENV: &str = "ADI_TOOL_RUN_TIMEOUT_SECONDS";

/// How much of each stream a captured run keeps, in bytes.
const MAX_CAPTURE: usize = 1 << 20;

/// How often a running tool is asked whether it has exited.
const POLL: Duration = Duration::from_millis(20);

/// How long the readers get to finish once the tool is gone. The pipes close with it, so this is
/// normally over at once, and it is long only so that a busy machine does not cost a run its last
/// lines. It is waited out when the tool left something running that still holds them.
pub(crate) const DRAIN_GRACE: Duration = Duration::from_secs(2);

/// The captured result of a one-off tool run — what the ▶ Run button shows.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RunOutput {
    /// The process exit code, or `None` if it was killed: by a signal, or for still running when
    /// its time was up.
    pub code: Option<i32>,
    /// The run's combined stdout+stderr (stderr appended after stdout). It ends with a note in
    /// brackets if the tool ran out of time or printed more than is kept.
    pub output: String,
}

impl RunOutput {
    /// Whether the run exited cleanly (`code == Some(0)`).
    #[must_use]
    pub fn ok(&self) -> bool {
        self.code == Some(0)
    }
}

/// Build the ready-to-spawn [`Command`] for `tool` with `args`, resolving its runtime to an
/// interpreter (`sh <script>` or `bun run <script>`), running in `working_dir`, and exporting the
/// tool's identity plus an augmented `PATH` so `bun`/Homebrew binaries resolve under a minimal
/// launchd environment.
///
/// `script_path` is where the tool's code lives — its owned `script.<ext>` in the store, or the
/// linked file on disk (the store resolves this; see [`Tools::script_path`](crate::Tools::script_path)).
///
/// # Errors
/// [`Error::LinkedMissing`] when the (linked) script file doesn't exist.
pub(crate) fn command(
    tool: &Tool,
    script_path: &Path,
    args: &[String],
    working_dir: &Path,
    config: &adi_config::Config,
) -> Result<Command> {
    if !script_path.exists() {
        return Err(Error::LinkedMissing(script_path.display().to_string()));
    }

    let (program, mut argv) = match normalize_runtime(&tool.manifest.runtime) {
        RUNTIME_TS => (
            BUN,
            vec!["run".to_string(), script_path.display().to_string()],
        ),
        // `sh` and anything a newer build might have written: run it as a shell script.
        _ => (SH, vec![script_path.display().to_string()]),
    };
    argv.extend(args.iter().cloned());

    let mut cmd = Command::new(program);
    cmd.args(&argv)
        .current_dir(working_dir)
        .env("PATH", adi_config::augmented_path())
        .env("ADI_TOOL_ID", &tool.id)
        .env("ADI_TOOL_NAME", tool.display_name());
    if let Some(project) = &tool.manifest.project {
        cmd.env("ADI_TOOL_PROJECT", project);
    }
    // Point the tool at its scope's database (a project-filed tool gets that project's), so a `ts`
    // tool's `import … from "@adi/db"` and a `sh` tool's `adi-db` both land on the same file
    // without the tool's author configuring anything.
    cmd.envs(config.db_env(tool.manifest.project.as_deref()));
    Ok(cmd)
}

/// How long [`run_capture`] lets a tool run: what [`LIMIT_ENV`] asks for, or [`DEFAULT_LIMIT`].
pub(crate) fn limit() -> Duration {
    limit_from(std::env::var(LIMIT_ENV).ok().as_deref())
}

/// [`limit`], given what the variable holds. Anything but a whole number of seconds above zero
/// leaves the default standing: a typo must not be what takes the limit away, and a limit of zero
/// would kill every tool as it started.
fn limit_from(set: Option<&str>) -> Duration {
    set.and_then(|value| value.trim().parse().ok())
        .filter(|&seconds| seconds > 0)
        .map_or(DEFAULT_LIMIT, Duration::from_secs)
}

/// Run `tool` once and capture its output — the ▶ Run path. Spawns the [`command`] with piped
/// stdio, waits for it, and returns the exit code plus combined stdout+stderr.
///
/// A tool still running after `limit` is killed, along with the processes under it, and only the
/// first [`MAX_CAPTURE`] bytes of each stream are kept. Neither is an error: what was captured
/// comes back with a note at its end saying what happened.
///
/// The run is over when the tool is. What it leaves running can hold its pipes open for days, so
/// the output is whatever has arrived by [`DRAIN_GRACE`] after the exit.
///
/// # Errors
/// [`Error::LinkedMissing`] when the script is gone, or [`Error::Launch`] when the interpreter
/// can't be spawned or waited on.
pub(crate) fn run_capture(
    tool: &Tool,
    script_path: &Path,
    args: &[String],
    working_dir: &Path,
    config: &adi_config::Config,
    limit: Duration,
) -> Result<RunOutput> {
    let mut child = command(tool, script_path, args, working_dir, config)?
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| Error::Launch(format!("couldn't spawn tool: {e}")))?;
    let stdout = child.stdout.take().map(Drain::start);
    let stderr = child.stderr.take().map(Drain::start);

    // Nothing is killed when the wait itself fails. That says the child is not ours to wait for,
    // so its pid may already belong to another process.
    let exited = wait_up_to(&mut child, limit)
        .map_err(|e| Error::Launch(format!("couldn't wait for tool: {e}")))?;
    if exited.is_none() {
        kill_and_reap(&mut child);
    }

    let until = Instant::now() + DRAIN_GRACE;
    let collect = |drain: Option<Drain>| drain.map(|d| d.collect(until)).unwrap_or_default();
    let (stdout, stderr) = (collect(stdout), collect(stderr));

    let mut output = String::from_utf8_lossy(&stdout.bytes).into_owned();
    let errors = String::from_utf8_lossy(&stderr.bytes);
    if !errors.trim().is_empty() {
        push_on_new_line(&mut output, &errors);
    }
    if stdout.cut || stderr.cut {
        let note = format!("[output was cut at {} MiB per stream]", MAX_CAPTURE >> 20);
        push_on_new_line(&mut output, &note);
    }
    if exited.is_none() {
        let note = format!(
            "[still running after {limit:?}, so the tool and what it was running were killed. \
             `adi-mono tools run {}` in a terminal has no time limit; {LIMIT_ENV} in the app's \
             environment changes the one here.]",
            tool.id
        );
        push_on_new_line(&mut output, &note);
    }
    Ok(RunOutput {
        code: exited.and_then(|status| status.code()),
        output,
    })
}

/// Append `text` to `output`, starting a line of its own.
fn push_on_new_line(output: &mut String, text: &str) {
    if !output.is_empty() && !output.ends_with('\n') {
        output.push('\n');
    }
    output.push_str(text);
}

/// Wait for `child` to exit, or give up once `limit` has passed: `None` if it is still running.
///
/// `std` has no timed wait, hence the polling. Elapsed time is held against the limit, rather than
/// the clock against a deadline, because a deadline is a sum and a large enough [`LIMIT_ENV`]
/// would overflow it.
pub(crate) fn wait_up_to(
    child: &mut Child,
    limit: Duration,
) -> std::io::Result<Option<ExitStatus>> {
    let began = Instant::now();
    loop {
        if let Some(status) = child.try_wait()? {
            return Ok(Some(status));
        }
        if began.elapsed() >= limit {
            return Ok(None);
        }
        std::thread::sleep(POLL);
    }
}

/// Kill a tool that has run out of time, along with the processes under it, and reap it.
///
/// The whole tree, because the child is only the interpreter and what hangs is usually something it
/// forked. And by its parent links, because a process group of its own to kill it through would
/// take the tool out of the app's. That group is what launchd clears when the app stops, so a tool
/// outside it would outlive an app restarted in the middle of a run.
pub(crate) fn kill_and_reap(child: &mut Child) {
    adi_osext::kill_tree(child.id());
    let _ = child.kill();
    let _ = child.wait();
}

/// One stream of a running tool, being read on a thread of its own.
///
/// It is read from the start of the run, and on past the point where anything is kept. A pipe holds
/// about 64 KiB, and a tool that fills it blocks until somebody empties it. A reader that waited for
/// the exit, or stopped at the cap, would have a tool that merely prints a lot killed for hanging.
pub(crate) struct Drain {
    kept: Arc<Mutex<Kept>>,
    reader: JoinHandle<()>,
}

/// The first [`MAX_CAPTURE`] bytes of a stream.
#[derive(Default)]
pub(crate) struct Kept {
    pub(crate) bytes: Vec<u8>,
    /// Whether there was more.
    cut: bool,
}

impl Drain {
    pub(crate) fn start(mut stream: impl Read + Send + 'static) -> Self {
        let kept = Arc::new(Mutex::new(Kept::default()));
        // Weak, because the reader outlives the run when something the tool left running holds the
        // pipe. It has to go on emptying it, or that process would block on a full pipe or die on
        // a closed one, but from then on it must not keep what it reads.
        let keeping = Arc::downgrade(&kept);
        let reader = std::thread::spawn(move || {
            let mut chunk = [0; 8192];
            loop {
                match stream.read(&mut chunk) {
                    Ok(0) => break,
                    Ok(n) => {
                        if let Some(kept) = keeping.upgrade() {
                            let mut kept = kept.lock().unwrap_or_else(PoisonError::into_inner);
                            let room = MAX_CAPTURE - kept.bytes.len();
                            kept.bytes.extend_from_slice(&chunk[..n.min(room)]);
                            kept.cut |= n > room;
                        }
                    }
                    Err(e) if e.kind() == ErrorKind::Interrupted => {}
                    Err(_) => break,
                }
            }
        });
        Self { kept, reader }
    }

    /// What has been kept once the stream ends, or once it is `until`.
    pub(crate) fn collect(self, until: Instant) -> Kept {
        while !self.reader.is_finished() && Instant::now() < until {
            std::thread::sleep(Duration::from_millis(1));
        }
        std::mem::take(&mut *self.kept.lock().unwrap_or_else(PoisonError::into_inner))
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use crate::tool::{Manifest, RUNTIME_SH};

    /// For a run whose limit is not what is being tested. It is also the largest limit there is, so
    /// every such run checks that the arithmetic around it does not overflow.
    const NO_LIMIT: Duration = Duration::MAX;

    fn owned(runtime: &str) -> Tool {
        Tool {
            id: "t1".to_string(),
            manifest: Manifest {
                name: "greet".to_string(),
                runtime: runtime.to_string(),
                ..Manifest::default()
            },
            has_ui: false,
        }
    }

    /// A store rooted in a scratch dir, so a run's `ADI_DB` points somewhere disposable.
    fn config(tag: &str) -> adi_config::Config {
        adi_config::Config::with_root(
            std::env::temp_dir().join(format!("adi-tools-run-cfg-{tag}-{}", std::process::id())),
        )
    }

    #[test]
    fn a_missing_script_is_refused() {
        let tool = owned(RUNTIME_SH);
        let path = std::env::temp_dir().join("adi-tools-nope-does-not-exist.sh");
        let _ = std::fs::remove_file(&path);
        assert!(matches!(
            command(&tool, &path, &[], &std::env::temp_dir(), &config("missing")),
            Err(Error::LinkedMissing(_))
        ));
    }

    #[test]
    fn a_sh_tool_runs_its_script_and_captures_output() {
        let dir = std::env::temp_dir().join(format!("adi-tools-run-sh-{}", std::process::id()));
        std::fs::create_dir_all(&dir).expect("mkdir");
        let script = dir.join("script.sh");
        std::fs::write(&script, "printf '%s:%s' \"$ADI_TOOL_NAME\" \"$1\"\n").expect("write");
        let tool = owned(RUNTIME_SH);
        let out = run_capture(
            &tool,
            &script,
            &["hi".to_string()],
            &dir,
            &config("sh"),
            NO_LIMIT,
        )
        .expect("run");
        assert!(out.ok(), "expected clean exit, got {out:?}");
        assert_eq!(out.output, "greet:hi");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_nonzero_exit_is_reported_with_its_code() {
        let dir = std::env::temp_dir().join(format!("adi-tools-run-fail-{}", std::process::id()));
        std::fs::create_dir_all(&dir).expect("mkdir");
        let script = dir.join("script.sh");
        std::fs::write(&script, "echo boom >&2; exit 3\n").expect("write");
        let tool = owned(RUNTIME_SH);
        let out = run_capture(&tool, &script, &[], &dir, &config("fail"), NO_LIMIT).expect("run");
        assert_eq!(out.code, Some(3));
        assert!(out.output.contains("boom"), "stderr captured: {out:?}");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// The override is typed into a service definition nobody compiles, so what a mistake in it
    /// leaves behind has to be a working limit.
    #[test]
    fn only_a_usable_number_of_seconds_overrides_the_limit() {
        assert_eq!(limit_from(Some("90")), Duration::from_secs(90));
        assert_eq!(limit_from(Some(" 90\n")), Duration::from_secs(90));
        for unusable in [
            None,
            Some(""),
            Some("0"),
            Some("-5"),
            Some("1.5"),
            Some("10m"),
        ] {
            assert_eq!(limit_from(unusable), DEFAULT_LIMIT, "{unusable:?}");
        }
    }

    #[test]
    fn a_ts_tool_targets_bun() {
        let tool = owned(RUNTIME_TS);
        // The script must exist for `command` to build; content is irrelevant to the shape check.
        let dir = std::env::temp_dir().join(format!("adi-tools-run-ts-{}", std::process::id()));
        std::fs::create_dir_all(&dir).expect("mkdir");
        let script = dir.join("script.ts");
        std::fs::write(&script, "console.log('hi')\n").expect("write");
        let cmd = command(&tool, &script, &[], &dir, &config("ts")).expect("command");
        assert_eq!(cmd.get_program(), "bun");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// The `PATH` an interpreter is looked up on has the agent's own in it, which starts with the
    /// agent's commands, and on a Linux node none of the directories ahead of that has `bun`. A
    /// tool with that for its command would be what runs the script of every TypeScript tool.
    #[test]
    fn no_tool_gets_the_name_of_an_interpreter_for_its_command() {
        // Nothing is run, so any path that exists will do for the script.
        let here = std::env::temp_dir();
        for runtime in [RUNTIME_SH, RUNTIME_TS] {
            let mut tool = owned(runtime);
            let cmd = command(&tool, &here, &[], &here, &config("interpreter")).expect("command");
            let interpreter = cmd.get_program().to_str().expect("utf-8");
            tool.manifest.name = interpreter.to_string();
            assert_ne!(tool.bin_name(), interpreter);
        }
    }

    #[test]
    fn a_run_is_pointed_at_its_scope_database() {
        // What makes `adi-db` and `import … from "@adi/db"` work inside a tool without any setup:
        // the run is launched already pointed at the right file.
        let dir = std::env::temp_dir().join(format!("adi-tools-run-db-{}", std::process::id()));
        std::fs::create_dir_all(&dir).expect("mkdir");
        let script = dir.join("script.sh");
        std::fs::write(&script, "printf '%s' \"$ADI_DB\"\n").expect("write");

        let mut tool = owned(RUNTIME_SH);
        let store = config("db");
        let global = run_capture(&tool, &script, &[], &dir, &store, NO_LIMIT).expect("global run");
        assert!(
            global.output.ends_with("db/global.db"),
            "got {:?}",
            global.output
        );

        // A tool filed under a project gets that project's database instead.
        tool.manifest.project = Some("acme".to_string());
        let scoped = run_capture(&tool, &script, &[], &dir, &store, NO_LIMIT).expect("project run");
        assert!(
            scoped.output.ends_with("db/projects/acme.db"),
            "got {:?}",
            scoped.output
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Fail if a `sleep` forked by the command that `run` runs is still there after the limit. `run`
    /// is given the file its command has to write the pid of that `sleep` to, and the limit.
    ///
    /// The command has to have forked by then, and how soon it does is up to the machine, so the
    /// limit starts short and doubles until it has. By half the limit, not merely in time, because
    /// `kill_tree` can miss a process that is forked while it is at work.
    #[cfg(unix)]
    pub(crate) fn assert_killed_with_what_it_forked(
        dir: &Path,
        mut run: impl FnMut(&Path, Duration),
    ) {
        let pidfile = dir.join("sleeper.pid");
        let mut limit = Duration::from_millis(250);
        let sleeper = loop {
            let _ = std::fs::remove_file(&pidfile);
            let started = std::time::SystemTime::now();
            run(&pidfile, limit);

            let forked = std::fs::metadata(&pidfile).and_then(|file| file.modified());
            let pid = std::fs::read_to_string(&pidfile)
                .ok()
                .and_then(|pid| pid.trim().parse::<u32>().ok());
            if let (Ok(forked), Some(pid)) = (forked, pid)
                && forked < started + limit / 2
            {
                break pid;
            }
            limit *= 2;
            assert!(
                limit <= Duration::from_secs(8),
                "the shell never got as far as forking"
            );
        };

        // Signalled is not yet gone: pid 1 still has to reap what it inherited.
        let gone_by = Instant::now() + Duration::from_secs(10);
        while adi_osext::pid_alive(sleeper) && Instant::now() < gone_by {
            std::thread::sleep(Duration::from_millis(10));
        }
        assert!(
            !adi_osext::pid_alive(sleeper),
            "the sleeper outlived the command that forked it"
        );
    }

    /// The shell a run starts is seldom the process that is hung, so what has to be gone at the
    /// limit is what the script forked. Killing the shell alone would answer the request and leave
    /// the `tail` running, one more for every click.
    #[cfg(unix)]
    #[test]
    fn a_tool_still_running_at_its_limit_is_killed_with_what_it_forked() {
        let dir = std::env::temp_dir().join(format!("adi-tools-run-limit-{}", std::process::id()));
        std::fs::create_dir_all(&dir).expect("mkdir");
        let script = dir.join("script.sh");
        std::fs::write(&script, "sleep 30 &\necho $! > \"$1\"\nwait\n").expect("write");
        let tool = owned(RUNTIME_SH);
        assert_killed_with_what_it_forked(&dir, |pidfile, limit| {
            let args = [pidfile.display().to_string()];
            let out = run_capture(&tool, &script, &args, &dir, &config("limit"), limit)
                .expect("a tool that hangs is a result, not an error");
            assert_eq!(out.code, None, "it did not exit, it was killed: {out:?}");
            assert!(out.output.contains("still running after"), "{out:?}");
        });
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// What is past the cap is dropped, but it is still read, or the tool would block on a pipe
    /// nobody empties and be killed at its limit. The limit here is only what turns that mistake
    /// into a failure instead of a test that never ends.
    #[cfg(unix)]
    #[test]
    fn a_tool_that_prints_past_the_cap_finishes_and_has_its_output_cut() {
        let dir = std::env::temp_dir().join(format!("adi-tools-run-cap-{}", std::process::id()));
        std::fs::create_dir_all(&dir).expect("mkdir");
        let script = dir.join("script.sh");
        std::fs::write(&script, "yes | head -c 3000000 && echo done >&2\n").expect("write");
        let tool = owned(RUNTIME_SH);
        let limit = Duration::from_secs(60);
        let out = run_capture(&tool, &script, &[], &dir, &config("cap"), limit).expect("run");
        assert_eq!(out.code, Some(0), "it was left to finish");
        let tail = &out.output[out.output.len().saturating_sub(120)..];
        assert!(
            out.output.len() < MAX_CAPTURE + 200,
            "{} bytes kept, ending {tail:?}",
            out.output.len()
        );
        assert!(
            tail.ends_with("y\ny\ndone\n[output was cut at 1 MiB per stream]"),
            "{tail:?}"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A tool may start a server and leave it running, still holding the pipes the tool was given.
    /// Reading those to their end would be waiting for the server to shut down.
    #[cfg(unix)]
    #[test]
    fn a_run_ends_with_its_tool_and_not_with_what_the_tool_left_running() {
        let dir = std::env::temp_dir().join(format!("adi-tools-run-left-{}", std::process::id()));
        std::fs::create_dir_all(&dir).expect("mkdir");
        let script = dir.join("script.sh");
        std::fs::write(&script, "sleep 30 &\necho $!\n").expect("write");
        let tool = owned(RUNTIME_SH);
        let out = run_capture(&tool, &script, &[], &dir, &config("left"), NO_LIMIT).expect("run");
        assert_eq!(out.code, Some(0));
        let left: u32 = out
            .output
            .trim()
            .parse()
            .expect("the pid, and nothing else");
        assert!(
            adi_osext::pid_alive(left),
            "the run waited for what the tool had left behind"
        );
        let _ = Command::new("kill").arg(left.to_string()).status();
        let _ = std::fs::remove_dir_all(&dir);
    }
}
