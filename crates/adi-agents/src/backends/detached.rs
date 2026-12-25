//! The detached-child primitives every headless run is built out of: spawn one, tail its log,
//! find out whether it is still alive, and signal its process tree.
//!
//! Process mechanics only. This module used to also own the *run* — a per-agent directory of
//! `<run_id>.{pid,log,json}` files, a run history, hiding, pruning, and metadata sidecars — which
//! made it a second session store keyed by executor subdir, and that layout is the bug that
//! motivated the rewrite: change an agent's backend and its history moved out from under it.
//! Sessions belong to [`crate::store`] now, and what is left here is what a store should never have
//! to know: how to fork a child that outlives its launcher.
//!
//! Where the pid file goes is still decided here ([`pid_path_in`]) because the reaper thread has to
//! delete it after [`spawn_child`] returns — the one piece of layout that a caller cannot own.

use std::collections::BTreeMap;
use std::fs::File;
use std::io::{Read as _, Seek as _, SeekFrom, Write as _};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, ExitStatus, Stdio};
use std::sync::mpsc;

use adi_config::now_unix;

use crate::error::{Error, Result};

/// A spawned child, named the only way a process can be named durably.
///
/// The pid alone is a slot, not an identity: the kernel reissues it after the child exits, so a
/// number written down here and read back tomorrow may by then belong to a stranger. `started` is
/// what pins it to one incarnation — see [`adi_osext::process_start_millis`].
///
/// `started` is `None` only when the child was gone before it could be asked, or on a platform that
/// cannot say. Callers must read that as "unverifiable", never as "not running".
#[derive(Debug, Clone, Copy)]
pub(crate) struct Spawned {
    pub(crate) pid: u32,
    pub(crate) started: Option<u64>,
}

/// What a child would inherit from `ambient` with every `ADI_*` run-identity variable and every
/// name in `strip` removed (ADI-MONO-175), except the small allowlist of install-configuration
/// variables in [`adi_config::FLAVOR_ENV_KEYS`] (ADI-MONO-185).
///
/// `ADI_*` otherwise unconditional: a spawned child's own identity is set explicitly, in its own
/// `run_env`, by whoever is launching it (see [`crate::workspace::env`]), so nothing it legitimately
/// needs is lost by refusing to let it inherit somebody else's. The allowlisted exception exists
/// because *which install* a run belongs to — `ADI_DIR`, `ADI_FLAVOR`, and the rest of a
/// [`adi_config::Flavor`]'s own overrides — is not something any launcher re-exports per run; it is
/// set once, ambiently, by whatever started this process, and a child that lost it would silently
/// address `release` instead of the install it was actually launched under. An allowlist rather than
/// a longer strip list because install configuration is the closed, rarely-changing side of this
/// boundary — every other `ADI_*` name this tree defines is per-run and grows with every new
/// feature, so naming those instead would mean this filter silently stops covering the next one.
/// `strip` carries the one thing that needs a lookup to know — the attached-secret names of
/// whichever agent's run this process is itself already running inside, if any (see
/// [`crate::Agents::inherited_strip`]) — and wins over the allowlist, on the off chance a declared
/// secret is itself named like one of its keys.
///
/// Takes `ambient` as an iterator rather than reading `std::env` itself, so [`spawn_child`] and
/// [`crate::runner::detached::hash_child_environment`] — which must never disagree about what a
/// child actually receives — can both call this and a test can call it against a fixed map
/// instead of the real process environment.
pub(crate) fn scrub_ambient(
    ambient: impl IntoIterator<Item = (String, String)>,
    strip: &[String],
) -> BTreeMap<String, String> {
    ambient
        .into_iter()
        .filter(|(key, _)| {
            let named_to_strip = strip.iter().any(|name| name == key);
            let run_identity =
                key.starts_with("ADI_") && !adi_config::FLAVOR_ENV_KEYS.contains(&key.as_str());
            !named_to_strip && !run_identity
        })
        .collect()
}

/// Spawn one detached child of a run: `argv` writing its combined stdout+stderr to `log`, its PID
/// recorded at `<run_id>.pid`, and a reaper thread that drops the PID file once the child exits.
/// Returns the child's identity.
///
/// `log` is truncated fresh for this child — parsing one turn's stream (see
/// [`claude_stream`](super::claude_stream), [`codex_stream`](super::codex_stream)) and incrementally
/// tailing a live one both assume it holds exactly this child's output, from byte zero. What the
/// *previous* occupant of this slot wrote is not lost to that: [`archive_previous_turn`] moves it
/// aside first, so an agent's whole run survives across turns even though any one turn's own log
/// does not (ADI-MONO-130). Each turn's own log is bookended with its own wall-clock start and end,
/// written by this function and the reaper below, so recovering one's timeline never again has to
/// fall back to run-id epochs, a job's `.exit` sentinel, and file mtimes the way the run this was
/// filed over did.
///
/// `on_exit` runs on that same reaper thread once the child is gone. It is how a caller marks the
/// run finished in its own records without having to poll for the ending — and it is the caller's,
/// not this module's, because what "finished" means is a matter for the layer that owns the run.
/// It is handed the identity it was spawned with so it can check that what it is about to clear is
/// still *this* child, rather than a turn that has started since.
///
/// Shared by the one-shot [`launch`] and the harness conversation turns, which spawn a fresh child
/// into the *same* `run_id` slot for each answer — so this is the single place the detached-child
/// wiring (secrets, `PATH`, working dir, process group, reaping) lives.
// Nine, and every one of them is a distinct decision the caller has already made — where to file
// it, where to run it, what to run, what to run it with, who it must not inherit from, and who to
// tell when it ends. Bundling them into a struct would move the same list one line up and give
// the caller a type to fill in.
#[cfg(test)]
#[allow(clippy::too_many_arguments)]
pub(crate) fn spawn_child(
    dir: &Path,
    run_id: &str,
    log: &Path,
    base_dir: &Path,
    run_path: &str,
    argv: &[String],
    run_env: &[(String, String)],
    inherited_strip: &[String],
    on_exit: impl FnOnce(Spawned) + Send + 'static,
) -> Result<Spawned> {
    spawn_child_with_stdin(
        dir,
        run_id,
        log,
        base_dir,
        run_path,
        argv,
        run_env,
        inherited_strip,
        None,
        on_exit,
    )
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn spawn_child_with_stdin(
    dir: &Path,
    run_id: &str,
    log: &Path,
    base_dir: &Path,
    run_path: &str,
    argv: &[String],
    run_env: &[(String, String)],
    inherited_strip: &[String],
    stdin_bytes: Option<Vec<u8>>,
    on_exit: impl FnOnce(Spawned) + Send + 'static,
) -> Result<Spawned> {
    archive_previous_turn(dir, run_id, log);
    let mut log_file = File::create(log)?;
    let _ = writeln!(log_file, "=== turn started: unix {} ===", now_unix());
    let errlog = log_file.try_clone()?;
    let (program, command_args) = argv
        .split_first()
        .ok_or_else(|| Error::Launch("backend built an empty command".to_string()))?;

    let base = scrub_ambient(std::env::vars(), inherited_strip);
    let mut command = Command::new(program);
    command
        .args(command_args)
        .env_clear()
        // The scrubbed ambient environment first, so a name it kept can still be shadowed by what
        // follows; then injected secrets and the agent's declared vars, under their literal names;
        // `PATH` is set right after so nothing there can shadow the tool path.
        .envs(&base)
        .envs(run_env.iter().map(|(k, v)| (k, v)))
        .env("PATH", run_path)
        .stdin(if stdin_bytes.is_some() {
            Stdio::piped()
        } else {
            Stdio::null()
        })
        .stdout(Stdio::from(log_file))
        .stderr(Stdio::from(errlog));
    // Detach the run from the launcher's process group so a Ctrl-C / signal to the parent
    // doesn't tear down the agent. Unix: new process group; Windows: the equivalent flag.
    adi_osext::detach_process_group(&mut command);
    command.current_dir(base_dir);

    // Write on a dedicated thread so a multi-megabyte inline image payload never deadlocks against
    // the OS pipe buffer before the child starts reading; dropping `stdin` closes the write end and
    // signals EOF.
    let feeder = stdin_bytes
        .map(|bytes| {
            standby(move |mut stdin: ChildStdin| {
                let _ = stdin.write_all(&bytes);
            })
        })
        .transpose()?;
    // Long-lived app servers must reap completed children, so this thread exists whether or not
    // anybody wants the ending. The PID file goes, and `on_exit` lets the layer that owns the run
    // strike its own record of the child at the same moment; the log and metadata stay as history.
    let pid_file = pid_path_in(dir, run_id);
    let reaper_pid_file = pid_file.clone();
    let reaper_log = log.to_path_buf();
    let reaper = standby(move |(mut child, spawned): (Child, Spawned)| {
        let status = child.wait();
        if read_pid(&reaper_pid_file) == Some(spawned.pid) {
            let _ = std::fs::remove_file(reaper_pid_file);
        }
        stamp_turn_ended(&reaper_log, status.as_ref().ok());
        on_exit(spawned);
    })?;

    let mut child = command
        .spawn()
        .map_err(|e| Error::Launch(format!("couldn't spawn {program}: {e}")))?;
    if let (Some(feeder), Some(stdin)) = (feeder, child.stdin.take()) {
        let _ = feeder.send(stdin);
    }
    let pid = child.id();
    // Asked immediately, and of the child rather than the clock: this is the number that makes the
    // pid mean one process instead of one slot, and reading it here is the only moment it is
    // certainly still the right one. A child that has already exited has none, which is honest —
    // there is nothing running to record.
    let spawned = Spawned {
        pid,
        started: adi_osext::process_start_millis(pid),
    };
    if let Err(e) = std::fs::write(&pid_file, format!("{pid}\n")) {
        let _ = child.kill();
        return Err(Error::Io(e));
    }
    let _ = reaper.send((child, spawned));

    Ok(spawned)
}

/// A thread that waits for what it is to do `work` with, and ends without it once the sender is
/// dropped.
///
/// Whatever goes on beside a child gets its thread this way, before there is a child. A machine
/// that has no thread to spare then fails the launch with nothing started. Noticed after the spawn,
/// it would leave an engine at work that nobody has the pid of.
fn standby<T: Send + 'static>(work: impl FnOnce(T) + Send + 'static) -> Result<mpsc::Sender<T>> {
    let (hand_over, handed) = mpsc::channel();
    std::thread::Builder::new()
        .spawn(move || {
            if let Ok(given) = handed.recv() {
                work(given);
            }
        })
        .map_err(|e| Error::Launch(format!("couldn't start a thread for it: {e}")))?;
    Ok(hand_over)
}

/// Move a slot's existing log aside before [`spawn_child`] truncates it for a fresh turn
/// (ADI-MONO-130), so a run's earlier turns are never simply gone — only no longer the file
/// [`log_path`](crate::store::SessionStore::log_path) names.
///
/// Named by the moment it is archived, in milliseconds: the one wall-clock boundary both the turn
/// that just ended and the one about to start agree on, and this module has no reason to keep a
/// turn counter of its own. Skipped for a missing log — the common case of a slot that has never
/// run — so a conversation's very first turn does not leave a stray file sitting beside it.
fn archive_previous_turn(dir: &Path, run_id: &str, log: &Path) {
    if !log.exists() {
        return;
    }
    let archived = dir.join(format!("{run_id}.{}.log", now_millis()));
    let _ = std::fs::rename(log, archived);
}

/// Append this turn's own ending to its own log, right where [`spawn_child`] opened it with the
/// start (ADI-MONO-130) — so a turn's log is self-contained however it is later recovered, archived
/// beside its siblings or read live mid-turn. Best-effort: a log that cannot be opened for appending
/// (the slot was deleted out from under a run no human is watching, say) is not worth failing a
/// reaper thread over.
fn stamp_turn_ended(log: &Path, status: Option<&ExitStatus>) {
    let Ok(mut file) = std::fs::OpenOptions::new().append(true).open(log) else {
        return;
    };
    let how = status.map_or_else(
        || "unknown — the child could not be waited on".to_string(),
        ExitStatus::to_string,
    );
    let _ = writeln!(file, "=== turn ended: unix {} ({how}) ===", now_unix());
}

/// The current moment in unix milliseconds, for naming an archived turn's log — second resolution
/// would collide if two turns ever began inside the same second, which a fast-looping agent can.
fn now_millis() -> u128 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or_default()
}

/// The last `max_bytes` of a log, as much of it as is whole lines: a cut lands mid-line, so the
/// first partial one is dropped rather than shown as a sentence that starts nowhere.
///
/// Takes the path rather than a session, so the store stays the only thing that knows where a run's
/// files live — this would otherwise be a second place that had to agree with it about the layout.
pub(crate) fn tail_of(path: &Path, max_bytes: u64) -> Option<String> {
    let mut file = File::open(path).ok()?;
    let len = file.metadata().ok()?.len();
    let start = len.saturating_sub(max_bytes);
    if start > 0 {
        file.seek(SeekFrom::Start(start)).ok()?;
    }
    let mut buf = Vec::new();
    file.read_to_end(&mut buf).ok()?;
    let text = String::from_utf8_lossy(&buf);
    let trimmed = text.trim_end();
    let body = if start > 0 {
        trimmed.split_once('\n').map_or(trimmed, |(_, rest)| rest)
    } else {
        trimmed
    };
    Some(body.to_string())
}

pub(crate) fn pid_path_in(dir: &Path, run_id: &str) -> PathBuf {
    dir.join(format!("{run_id}.pid"))
}

pub(crate) fn read_pid(path: &Path) -> Option<u32> {
    std::fs::read_to_string(path).ok()?.trim().parse().ok()
}

/// Whether a run's recorded pid still names a living process — one shared syscall-backed probe
/// ([`adi_osext::pid_alive`]), not a second copy of it.
///
/// This is the hottest question the store asks: every run listing checks one pid per run, and every
/// conversation poll checks the same one twice. It used to spawn `/bin/kill -0` to answer, which
/// cost a `fork`/`exec`/`wait` per call — milliseconds, spent blocked in the kernel — and that is
/// what let a couple of open chats starve the app server's threads.
pub(crate) fn pid_alive(pid: u32) -> bool {
    adi_osext::pid_alive(pid)
}

/// Whether a run's recorded pid still names the *same* process it named when it was written down —
/// [`adi_osext::pid_alive_as`], the reuse-proof form of the probe above.
///
/// Prefer this everywhere a pid has been through a file. A run's pid outlives its child by design
/// (nothing rewrites the record when a turn ends, and an app that was killed never got the chance),
/// so by the time anyone reads it the number may have been handed to something else entirely — and
/// [`pid_alive`] will say yes about a browser tab.
pub(crate) fn pid_alive_as(pid: u32, started: u64) -> bool {
    adi_osext::pid_alive_as(pid, started)
}

/// When the process now holding `pid` started, in unix milliseconds.
///
/// For deciding whether a pid recorded before start times were kept can still plausibly be the
/// child it claims to be — a process that started long after the run last wrote anything never was.
pub(crate) fn process_start_millis(pid: u32) -> Option<u64> {
    adi_osext::process_start_millis(pid)
}

/// Signal a run's whole process tree. Unix: `kill -<sig> -<pid>` (negative pid = the group the
/// run leads). Windows: `taskkill /T` reaches the tree; `/F` on a hard kill (there is no graceful
/// signal for a headless child).
#[cfg(unix)]
pub(crate) fn signal_group(pid: u32, signal: &str) -> Result<()> {
    let status = Command::new("/bin/kill")
        .args([format!("-{signal}"), "--".into(), format!("-{pid}")])
        .status()
        .map_err(|e| Error::Process(e.to_string()))?;
    if status.success() || !pid_alive(pid) {
        Ok(())
    } else {
        Err(Error::Process(format!(
            "couldn't send SIG{signal} to process group {pid}"
        )))
    }
}

#[cfg(not(unix))]
pub(crate) fn signal_group(pid: u32, _signal: &str) -> Result<()> {
    // Headless agents have no window, so WM_CLOSE (soft `taskkill`) never reaches them — force
    // the whole tree (`/T /F`). The unix TERM-then-wait grace has no meaningful analog here.
    let status = Command::new("taskkill")
        .args(["/T", "/F", "/PID", &pid.to_string()])
        .status()
        .map_err(|e| Error::Process(e.to_string()))?;
    if status.success() || !pid_alive(pid) {
        Ok(())
    } else {
        Err(Error::Process(format!(
            "couldn't taskkill process tree {pid}"
        )))
    }
}

#[cfg(test)]
mod tests {
    use std::time::Duration;

    use super::*;

    fn scratch_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "adi-agents-detached-{tag}-{}-{:?}",
            std::process::id(),
            std::thread::current().id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("scratch dir");
        dir
    }

    /// A name no other test's env var could collide with, for the ADI-MONO-175 tests below: they
    /// mutate the real process environment (there is no per-child view to fake it with), and
    /// `cargo test` runs this file's tests concurrently in the same process. Deliberately not
    /// `ADI_`-prefixed — most of these tests are about a name that is *not* `ADI_*`, and an
    /// accidental prefix match would strip it for the wrong reason. No hyphen in `tag`: the child's
    /// shell would end the name there, and never show a value that did leak.
    fn unique_probe_name(tag: &str) -> String {
        static COUNTER: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
        let n = COUNTER.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        format!("AGENTS_TEST_PROBE_{tag}_{}_{n}", std::process::id())
    }

    /// Same uniqueness guarantee as [`unique_probe_name`], but for the one test that needs its
    /// probe to actually be an `ADI_*` name.
    fn unique_adi_probe_name(tag: &str) -> String {
        format!("ADI_{}", unique_probe_name(tag))
    }

    /// A command that writes `$VAR`/`%VAR%` to `file` — empty (unix) or the literal `%VAR%` token
    /// back (Windows) when the child never had it. Look for a value in the [line](line_written_to)
    /// rather than compare the whole of it, since the two platforms spell "unset" differently.
    fn write_env_probe_argv(file: &str, var: &str) -> Vec<String> {
        #[cfg(unix)]
        {
            vec![
                "/bin/sh".into(),
                "-c".into(),
                format!("echo \"${var}\" > {file}"),
            ]
        }
        #[cfg(not(unix))]
        {
            vec!["cmd".into(), "/c".into(), format!("echo %{var}% > {file}")]
        }
    }

    /// The line that a child writes to `file`. The shell makes the file before it has the line, so
    /// one that is there may still be empty.
    fn line_written_to(file: &Path) -> String {
        let mut line = String::new();
        wait_for(|| {
            line = std::fs::read_to_string(file).unwrap_or_default();
            line.ends_with('\n')
        });
        line
    }

    /// A command that writes its working directory to `file`. `sh -c 'pwd > file'` on Unix;
    /// `cmd /c 'cd > file'` on Windows (`cd` with no args prints the cwd).
    fn write_cwd_argv(file: &str) -> Vec<String> {
        #[cfg(unix)]
        {
            vec!["/bin/sh".into(), "-c".into(), format!("pwd > {file}")]
        }
        #[cfg(not(unix))]
        {
            vec!["cmd".into(), "/c".into(), format!("cd > {file}")]
        }
    }

    /// The child runs in the directory it was given, not the launcher's. A run's directory is
    /// resolved once, at session creation, and every later turn re-enters it — an engine's own
    /// session store is keyed by cwd, so a child that starts somewhere else leaves the session
    /// unresumable and the files earlier turns wrote out of reach.
    #[test]
    fn a_child_starts_in_the_directory_it_was_given() {
        let dir = scratch_dir("basedir-run");
        let base = scratch_dir("basedir-cwd");

        let child = spawn_child(
            &dir,
            "run-1",
            &dir.join("run-1.log"),
            &base,
            "",
            &write_cwd_argv("cwd.txt"),
            &[],
            &[],
            |_| {},
        )
        .expect("spawn");
        assert!(child.pid > 0);

        let got = line_written_to(&base.join("cwd.txt"));
        // macOS temp dirs are symlinks (/var → /private/var), so compare canonical paths.
        let got = std::fs::canonicalize(got.trim()).unwrap();
        let want = std::fs::canonicalize(&base).unwrap();
        assert_eq!(got, want, "the child started in the directory it was given");

        let _ = std::fs::remove_dir_all(&dir);
        let _ = std::fs::remove_dir_all(&base);
    }

    /// A spawned child records its pid where the reaper — and every later liveness check — expects
    /// it, and the reaper drops that file once the child exits. This is what makes "is it running?"
    /// answerable from a *different* process than the one that launched it.
    #[test]
    fn a_pid_is_recorded_and_dropped_when_the_child_exits() {
        let dir = scratch_dir("pidfile");
        let argv = vec![
            "/bin/sh".to_string(),
            "-c".to_string(),
            "exit 0".to_string(),
        ];
        let child = spawn_child(
            &dir,
            "run-1",
            &dir.join("run-1.log"),
            &dir,
            "",
            &argv,
            &[],
            &[],
            |_| {},
        )
        .expect("spawn");

        let pid_file = pid_path_in(&dir, "run-1");
        for _ in 0..200 {
            if !pid_file.exists() {
                break;
            }
            std::thread::sleep(Duration::from_millis(10));
        }
        assert!(
            !pid_file.exists(),
            "the reaper drops the pid of an exited child"
        );
        assert!(!pid_alive(child.pid), "the child is gone");

        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A spawn is named by more than its pid: the start time of the process that got the number.
    /// That pair is what a later reader compares against, and without it there is nothing to tell a
    /// live child from a stranger the kernel handed the same slot to.
    #[test]
    fn a_spawn_records_which_process_got_the_pid() {
        let dir = scratch_dir("spawn-identity");
        let argv = vec![
            "/bin/sh".to_string(),
            "-c".to_string(),
            "sleep 2".to_string(),
        ];
        let child = spawn_child(
            &dir,
            "run-1",
            &dir.join("run-1.log"),
            &dir,
            "",
            &argv,
            &[],
            &[],
            |_| {},
        )
        .expect("spawn");

        let started = child.started.expect("a live child has a start time");
        assert!(pid_alive_as(child.pid, started), "the child is itself");
        assert!(
            !pid_alive_as(child.pid, started - 3_600_000),
            "an hour-old recording of the same number is not this child"
        );

        let _ = signal_group(child.pid, "KILL");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// The ending, delivered to the caller that owns the run rather than polled for. This is what
    /// lets a finished turn stop reading as running the moment it finishes, instead of the next
    /// time somebody happens to ask.
    #[test]
    fn the_caller_is_told_when_the_child_exits() {
        use std::sync::mpsc;

        let dir = scratch_dir("on-exit");
        let argv = vec![
            "/bin/sh".to_string(),
            "-c".to_string(),
            "exit 0".to_string(),
        ];
        let (tx, rx) = mpsc::channel();
        let child = spawn_child(
            &dir,
            "run-1",
            &dir.join("run-1.log"),
            &dir,
            "",
            &argv,
            &[],
            &[],
            move |finished| {
                let _ = tx.send(finished);
            },
        )
        .expect("spawn");

        let finished = rx
            .recv_timeout(Duration::from_secs(10))
            .expect("the reaper reports the ending");
        assert_eq!(finished.pid, child.pid, "and reports which child ended");
        assert_eq!(finished.started, child.started);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_tail_reads_the_end_and_drops_a_partial_first_line() {
        let dir = scratch_dir("tail");
        assert!(tail_of(&dir.join("missing.log"), 1024).is_none());

        let log = dir.join("run-1.log");
        std::fs::write(&log, "line one\nline two\n").unwrap();
        assert_eq!(tail_of(&log, 1024).as_deref(), Some("line one\nline two"));
        assert_eq!(tail_of(&log, 13).as_deref(), Some("line two"));

        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Wait up to a few seconds for a predicate to come true, for a reaper thread's write that
    /// lands after `child.wait()` returns rather than synchronously with `spawn_child`.
    fn wait_for(mut done: impl FnMut() -> bool) {
        for _ in 0..200 {
            if done() {
                return;
            }
            std::thread::sleep(Duration::from_millis(10));
        }
        panic!("condition never became true");
    }

    /// ADI-MONO-130: the bug this was filed over. A second turn into the same slot must not erase
    /// the first — it goes to its own side-by-side file instead, bookended with its own start and
    /// end, so a run's whole timeline survives turn after turn without anybody reaching for run-id
    /// epochs or file mtimes to reconstruct it.
    #[test]
    fn a_second_turn_archives_the_first_instead_of_erasing_it() {
        let dir = scratch_dir("archive");
        let log = dir.join("run-1.log");
        let exit_now = vec![
            "/bin/sh".to_string(),
            "-c".to_string(),
            "echo first".to_string(),
        ];

        spawn_child(&dir, "run-1", &log, &dir, "", &exit_now, &[], &[], |_| {})
            .expect("first turn");
        wait_for(|| std::fs::read_to_string(&log).is_ok_and(|s| s.contains("turn ended")));
        let first_turn = std::fs::read_to_string(&log).expect("first turn's log");
        assert!(first_turn.contains("turn started"), "{first_turn}");
        assert!(first_turn.contains("first"), "{first_turn}");

        let exit_again = vec![
            "/bin/sh".to_string(),
            "-c".to_string(),
            "echo second".to_string(),
        ];
        spawn_child(&dir, "run-1", &log, &dir, "", &exit_again, &[], &[], |_| {})
            .expect("second turn");
        wait_for(|| std::fs::read_to_string(&log).is_ok_and(|s| s.contains("turn ended")));
        let second_turn = std::fs::read_to_string(&log).expect("second turn's log");
        assert!(
            second_turn.contains("second") && !second_turn.contains("first"),
            "the live slot is the new turn alone: {second_turn}"
        );

        let archived: Vec<_> = std::fs::read_dir(&dir)
            .expect("read dir")
            .filter_map(std::result::Result::ok)
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .filter(|name| name.starts_with("run-1.") && name != "run-1.log")
            .filter(|name| name.ends_with(".log"))
            .collect();
        assert_eq!(
            archived.len(),
            1,
            "exactly the first turn went aside: {archived:?}"
        );
        let kept = std::fs::read_to_string(dir.join(&archived[0])).expect("archived log");
        assert_eq!(kept, first_turn, "archived whole, markers and all");

        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A conversation's very first turn has nothing to archive — there is no earlier occupant of the
    /// slot — and must not leave a stray file beside it for that reason alone.
    #[test]
    fn a_first_turn_archives_nothing() {
        let dir = scratch_dir("archive-first");
        let log = dir.join("run-1.log");
        let argv = vec![
            "/bin/sh".to_string(),
            "-c".to_string(),
            "exit 0".to_string(),
        ];

        spawn_child(&dir, "run-1", &log, &dir, "", &argv, &[], &[], |_| {}).expect("spawn");
        wait_for(|| std::fs::read_to_string(&log).is_ok_and(|s| s.contains("turn ended")));

        let others: Vec<_> = std::fs::read_dir(&dir)
            .expect("read dir")
            .filter_map(std::result::Result::ok)
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .filter(|name| name != "run-1.log" && name != "run-1.pid")
            .collect();
        assert!(others.is_empty(), "nothing archived yet: {others:?}");

        let _ = std::fs::remove_dir_all(&dir);
    }

    /// [`scrub_ambient`] alone, with no process spawned: `ADI_*` goes unconditionally, `strip`'s
    /// names go too, and everything else survives untouched.
    #[test]
    fn scrub_ambient_drops_adi_star_and_the_strip_list_and_nothing_else() {
        let ambient = vec![
            ("ADI_AGENT".to_string(), "caller".to_string()),
            ("ADI_RUN_ID".to_string(), "conv-1".to_string()),
            (
                "CLAUDE_CODE_OAUTH_TOKEN".to_string(),
                "caller-secret".to_string(),
            ),
            ("HOME".to_string(), "/home/someone".to_string()),
            ("LANG".to_string(), "en_US.UTF-8".to_string()),
        ];
        let strip = vec!["CLAUDE_CODE_OAUTH_TOKEN".to_string()];

        let scrubbed = scrub_ambient(ambient, &strip);

        assert!(
            !scrubbed.contains_key("ADI_AGENT"),
            "ADI_* is unconditional"
        );
        assert!(
            !scrubbed.contains_key("ADI_RUN_ID"),
            "ADI_* is unconditional"
        );
        assert!(
            !scrubbed.contains_key("CLAUDE_CODE_OAUTH_TOKEN"),
            "named in strip"
        );
        assert_eq!(
            scrubbed.get("HOME").map(String::as_str),
            Some("/home/someone")
        );
        assert_eq!(
            scrubbed.get("LANG").map(String::as_str),
            Some("en_US.UTF-8")
        );
    }

    /// An empty strip list still drops every `ADI_*` — the one rule [`scrub_ambient`] never needs
    /// data to apply. `ADI_LEASE`/`ADI_LEASE_URL` (ADI-MONO-182
    /// P3.1) need no special case of their own for exactly this reason: they are `ADI_*`, so a
    /// child this process spawns with no `LaunchOptions::lease` of its own — `env -u ADI_LEASE
    /// adi-mono agents run …`, or simply a launch nothing ever gave one — never inherits a
    /// capability it was never provisioned with, the same way it never inherited a server secret
    /// before P3.1 existed.
    #[test]
    fn scrub_ambient_strips_adi_star_even_with_an_empty_strip_list() {
        let ambient = vec![
            ("ADI_LEASE".to_string(), "cap".to_string()),
            (
                "ADI_LEASE_URL".to_string(),
                "http://127.0.0.1:8000".to_string(),
            ),
        ];
        assert!(scrub_ambient(ambient, &[]).is_empty());
    }

    /// ADI-MONO-185: the one carve-out in the otherwise-unconditional `ADI_*` rule above. A child
    /// still needs to know which install launched it — `ADI_DIR`/`ADI_FLAVOR` are read by every
    /// later `adi_config::Flavor::current()` in that process — and nothing re-exports them per
    /// run the way `ADI_AGENT`/`ADI_RUN_ID` are, so losing them here silently addressed `release`
    /// from underneath a dev install or a relocated store.
    #[test]
    fn scrub_ambient_keeps_the_flavor_allowlist_but_nothing_else_adi_star() {
        let ambient = vec![
            ("ADI_DIR".to_string(), ".adi-dev".to_string()),
            ("ADI_FLAVOR".to_string(), "dev".to_string()),
            ("ADI_AGENT".to_string(), "caller".to_string()),
            ("ADI_RUN_ID".to_string(), "conv-1".to_string()),
            ("ADI_LEASE".to_string(), "cap".to_string()),
        ];
        let scrubbed = scrub_ambient(ambient, &[]);

        assert_eq!(
            scrubbed.get("ADI_DIR").map(String::as_str),
            Some(".adi-dev")
        );
        assert_eq!(scrubbed.get("ADI_FLAVOR").map(String::as_str), Some("dev"));
        assert!(
            !scrubbed.contains_key("ADI_AGENT"),
            "run identity is still unconditional"
        );
        assert!(
            !scrubbed.contains_key("ADI_RUN_ID"),
            "run identity is still unconditional"
        );
        assert!(
            !scrubbed.contains_key("ADI_LEASE"),
            "a capability is still unconditional"
        );
    }

    /// `strip` wins even over the flavor allowlist, for the corner case of a declared secret that
    /// happens to share a name with one of its keys.
    #[test]
    fn scrub_ambient_strip_list_overrides_the_flavor_allowlist() {
        let ambient = vec![("ADI_DIR".to_string(), ".adi".to_string())];
        let strip = vec!["ADI_DIR".to_string()];
        assert!(scrub_ambient(ambient, &strip).is_empty());
    }

    /// The end-to-end case ADI-MONO-175 is about: a value this test process has in its own
    /// environment — standing in for a secret a parent run's process was handed — must not reach
    /// a child [`spawn_child`] launches, once its name is in `inherited_strip`. Real process
    /// spawn, real OS environment inheritance, nothing faked.
    #[test]
    fn a_strip_listed_ambient_value_never_reaches_the_spawned_child() {
        let dir = scratch_dir("strip-listed");
        let probe = unique_probe_name("stripped");
        // SAFETY: `probe` is unique to this call, so no other test's env read or write can race it.
        #[allow(unsafe_code)]
        unsafe {
            std::env::set_var(&probe, "leaked-parent-secret");
        }

        let child = spawn_child(
            &dir,
            "run-1",
            &dir.join("run-1.log"),
            &dir,
            "",
            &write_env_probe_argv("probe.txt", &probe),
            &[],
            &[probe.clone()],
            |_| {},
        );
        #[allow(unsafe_code)]
        unsafe {
            std::env::remove_var(&probe);
        }
        child.expect("spawn");

        let line = line_written_to(&dir.join("probe.txt"));
        assert!(
            !line.contains("leaked-parent-secret"),
            "a name in inherited_strip must not reach the child"
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    /// The companion case: a name that is *not* in `inherited_strip` is an ordinary inherited
    /// variable, and [`scrub_ambient`] must leave it alone — the fix strips named secrets and
    /// `ADI_*`, nothing broader.
    #[test]
    fn an_unlisted_ambient_value_still_reaches_the_spawned_child() {
        let dir = scratch_dir("unlisted-kept");
        let probe = unique_probe_name("kept");
        // SAFETY: `probe` is unique to this call, so no other test's env read or write can race it.
        #[allow(unsafe_code)]
        unsafe {
            std::env::set_var(&probe, "ordinary-inherited-value");
        }

        let child = spawn_child(
            &dir,
            "run-1",
            &dir.join("run-1.log"),
            &dir,
            "",
            &write_env_probe_argv("probe.txt", &probe),
            &[],
            &[],
            |_| {},
        );
        #[allow(unsafe_code)]
        unsafe {
            std::env::remove_var(&probe);
        }
        child.expect("spawn");

        let line = line_written_to(&dir.join("probe.txt"));
        assert!(
            line.contains("ordinary-inherited-value"),
            "a name nobody asked to strip is still inherited"
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Every `ADI_*` name is stripped from the ambient environment unconditionally, regardless of
    /// `inherited_strip` — the other half of ADI-MONO-175, which matters most for a name like
    /// `ADI_LEASE` that a spawn's own `run_env` does not always set.
    #[test]
    fn an_ambient_adi_star_variable_never_reaches_the_spawned_child() {
        let dir = scratch_dir("adi-star-kept-out");
        let probe = unique_adi_probe_name("adi_star");
        assert!(probe.starts_with("ADI_"), "the case under test: {probe}");
        // SAFETY: `probe` is unique to this call, so no other test's env read or write can race it.
        #[allow(unsafe_code)]
        unsafe {
            std::env::set_var(&probe, "leaked-identity");
        }

        let child = spawn_child(
            &dir,
            "run-1",
            &dir.join("run-1.log"),
            &dir,
            "",
            &write_env_probe_argv("probe.txt", &probe),
            &[],
            &[],
            |_| {},
        );
        #[allow(unsafe_code)]
        unsafe {
            std::env::remove_var(&probe);
        }
        child.expect("spawn");

        let line = line_written_to(&dir.join("probe.txt"));
        assert!(
            !line.contains("leaked-identity"),
            "ADI_* is stripped unconditionally, with no strip entry needed"
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    /// ADI-MONO-185, end to end: a child spawned by a process running under a non-release
    /// install still lands in that same install, because `ADI_FLAVOR`/`ADI_DIR` are the one part
    /// of the ambient `ADI_*` set [`spawn_child`] does not scrub away. No other test in this file
    /// reads either name via the real process environment, so setting them here — rather than a
    /// [`unique_probe_name`] — cannot race a concurrent test the way mutating, say, `ADI_AGENT`
    /// would.
    #[test]
    fn a_child_keeps_the_launching_installs_flavor_and_dir() {
        let dir = scratch_dir("flavor-kept");
        // SAFETY: nothing else in this test binary reads `ADI_FLAVOR`/`ADI_DIR` from the real
        // process environment, so no concurrent test can observe or race this.
        #[allow(unsafe_code)]
        unsafe {
            std::env::set_var("ADI_FLAVOR", "dev");
            std::env::set_var("ADI_DIR", ".adi-dev");
        }

        let flavor_argv = write_env_probe_argv("flavor.txt", "ADI_FLAVOR");
        let child_flavor = spawn_child(
            &dir,
            "run-1",
            &dir.join("run-1.log"),
            &dir,
            "",
            &flavor_argv,
            &[],
            &[],
            |_| {},
        );
        let dir_argv = write_env_probe_argv("dir.txt", "ADI_DIR");
        let child_dir = spawn_child(
            &dir,
            "run-2",
            &dir.join("run-2.log"),
            &dir,
            "",
            &dir_argv,
            &[],
            &[],
            |_| {},
        );
        #[allow(unsafe_code)]
        unsafe {
            std::env::remove_var("ADI_FLAVOR");
            std::env::remove_var("ADI_DIR");
        }
        child_flavor.expect("spawn");
        child_dir.expect("spawn");

        let flavor_line = line_written_to(&dir.join("flavor.txt"));
        let dir_line = line_written_to(&dir.join("dir.txt"));
        assert!(
            flavor_line.contains("dev"),
            "the launching install's flavor survives the scrub"
        );
        assert!(
            dir_line.contains(".adi-dev"),
            "the launching install's store directory survives the scrub"
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Stripping the ambient copy of a name must not block the run's own, deliberate value for
    /// that same name: `run_env` is layered on top of the scrubbed base, so a child's attached
    /// secret still reaches it even when the same name happened to be in `inherited_strip` too
    /// (the ordinary case: the caller's own secret and the child's own secret share a name).
    #[test]
    fn run_env_still_wins_over_a_stripped_name() {
        let dir = scratch_dir("run-env-wins");
        let probe = unique_probe_name("overridden");
        // SAFETY: `probe` is unique to this call, so no other test's env read or write can race it.
        #[allow(unsafe_code)]
        unsafe {
            std::env::set_var(&probe, "parents-value");
        }

        let child = spawn_child(
            &dir,
            "run-1",
            &dir.join("run-1.log"),
            &dir,
            "",
            &write_env_probe_argv("probe.txt", &probe),
            &[(probe.clone(), "childs-own-value".to_string())],
            &[probe.clone()],
            |_| {},
        );
        #[allow(unsafe_code)]
        unsafe {
            std::env::remove_var(&probe);
        }
        child.expect("spawn");

        let line = line_written_to(&dir.join("probe.txt"));
        assert!(
            line.contains("childs-own-value"),
            "the run's own explicit value for a stripped name still wins"
        );
        assert!(
            !line.contains("parents-value"),
            "the parent's ambient value for that name is gone"
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[test]
    fn spawn_child_with_stdin_delivers_payload_and_closes_eof() {
        let dir = scratch_dir("stdin-payload");
        let log = dir.join("run-1.log");
        let payload = b"{\"type\":\"user\",\"text\":\"hello-from-stdin\"}\n".to_vec();
        let argv = vec!["/bin/cat".to_string()];

        let (tx, rx) = std::sync::mpsc::channel();
        spawn_child_with_stdin(
            &dir,
            "run-1",
            &log,
            &dir,
            "/usr/bin:/bin",
            &argv,
            &[],
            &[],
            Some(payload),
            move |_| {
                let _ = tx.send(());
            },
        )
        .expect("spawn");

        rx.recv_timeout(Duration::from_secs(5))
            .expect("cat should see EOF and exit");
        let logged = std::fs::read_to_string(&log).expect("read log");
        assert!(
            logged.contains("hello-from-stdin"),
            "expected piped stdin in log, got:\n{logged}"
        );

        let _ = std::fs::remove_dir_all(&dir);
    }
}
