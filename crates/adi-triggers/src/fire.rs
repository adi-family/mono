//! Launching a trigger's code block. Both ways a trigger runs — a one-off fire (a webhook
//! delivery, a manual ▶ Fire) and a supervised background process — funnel through
//! [`Launch`], which resolves the runtime (`sh -c` or `bun run`), exports the trigger's
//! identity and settings into the environment, and stages the event payload.
//!
//! A fire spawns that launch **detached** (its own process group, so it outlives the caller)
//! with output captured to `triggers/logs/<name>.log`. The supervised path
//! ([`crate::supervisor`]) builds the same launch under tokio so it can wait on the child and
//! relaunch it.

use std::collections::{BTreeMap, HashMap};
use std::io::{ErrorKind, Read as _};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};

use crate::error::{Error, Result};
use crate::trigger::{RUNTIME_TS, Trigger, normalize_runtime};

/// Where a trigger's fire artifacts live under the module dir: `logs/<name>.log` (the code
/// block's combined stdout+stderr) and, for as long as a fire that carries an event is running,
/// that fire's [`EventFiles`].
const LOGS_DIR: &str = "logs";

/// The extensions of a launch's two [`EventFiles`]: the event's body, and its request headers
/// as JSON.
const PAYLOAD_EXT: &str = "payload";
const HEADERS_EXT: &str = "headers";

/// Where a non-shell runtime's code block is materialized so its interpreter can run it:
/// `src/<name>.ts`. Brought in line with the manifest on every launch, so it never drifts.
const SRC_DIR: &str = "src";

/// A payload no larger than this is *also* exported inline as `ADI_PAYLOAD`, saving trivial
/// consumers the file read. Larger payloads are file-only — environment blocks have hard
/// platform limits a 1 MiB webhook body would blow through.
const INLINE_PAYLOAD_MAX: usize = 32 * 1024;

/// How much of the tail of a log [`read_log`] returns, so one response stays bounded no matter
/// how chatty a code block is.
const LOG_TAIL_MAX: u64 = 64 * 1024;

/// A successfully fired trigger: the spawned process and where its output lands.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Firing {
    /// The spawned code block's process id.
    pub pid: u32,
    /// The log file capturing the run's stdout+stderr.
    pub log: PathBuf,
}

/// Why a fire did not start, told apart by whether the same fire could work later.
#[derive(Debug)]
pub(crate) enum NotFired {
    /// This machine is out of something that starting any trigger takes. That passes.
    Machine(Error),
    /// Something is wrong with this trigger, and will be until somebody puts it right.
    Trigger(Error),
}

impl From<Error> for NotFired {
    fn from(error: Error) -> Self {
        match &error {
            Error::Io(cause) | Error::Config(adi_config::Error::Io(cause))
                if is_shortage(cause) =>
            {
                Self::Machine(error)
            }
            _ => Self::Trigger(error),
        }
    }
}

impl From<NotFired> for Error {
    fn from(failed: NotFired) -> Self {
        match failed {
            NotFired::Machine(error) | NotFired::Trigger(error) => error,
        }
    }
}

/// What a refused spawn of `program` amounts to. Told here, because [`Error::Launch`] keeps no more
/// of `cause` than its text.
fn not_spawned(program: &str, cause: &std::io::Error) -> NotFired {
    let error = Error::Launch(format!("couldn't spawn {program}: {cause}"));
    if is_shortage(cause) {
        NotFired::Machine(error)
    } else {
        NotFired::Trigger(error)
    }
}

/// Whether `error` says that this machine has no disk, memory, processes or descriptors to give,
/// and nothing about the file or the program that was asked for.
fn is_shortage(error: &std::io::Error) -> bool {
    match error.kind() {
        ErrorKind::StorageFull
        | ErrorKind::QuotaExceeded
        | ErrorKind::ReadOnlyFilesystem
        | ErrorKind::OutOfMemory
        // EAGAIN: how one more process or thread is refused.
        | ErrorKind::WouldBlock => true,
        // ENFILE and EMFILE, which have no `ErrorKind`.
        _ => cfg!(unix) && matches!(error.raw_os_error(), Some(23 | 24)),
    }
}

/// A resolved, ready-to-spawn invocation of a trigger's code block: what to execute, where, and
/// with which environment. Runtime-agnostic by construction — the caller only decides *how* to
/// spawn it (detached via `std::process`, or supervised via `tokio::process`).
#[derive(Debug)]
pub(crate) struct Launch {
    /// The interpreter to execute (`sh`, `bun`).
    pub(crate) program: &'static str,
    /// Its arguments — the inline script for `sh -c`, or the staged module path for `bun run`.
    pub(crate) args: Vec<String>,
    /// The environment to add on top of the inherited one.
    pub(crate) env: Vec<(String, String)>,
    /// The files `env` points the code block at for its event. Dropping them removes them, so
    /// whoever spawns this launch holds on to them until the process has exited.
    pub(crate) event_files: EventFiles,
}

/// The log file for a trigger's runs: `<module_dir>/logs/<name>.log`.
#[must_use]
pub(crate) fn log_path(module_dir: &Path, name: &str) -> PathBuf {
    module_dir.join(LOGS_DIR).join(format!("{name}.log"))
}

/// The files one launch stages for the event it was fired with — the payload and the request
/// headers — at `logs/<name>.<pid>-<n>.payload` and `.headers`. Removed when this is dropped.
///
/// They are the launch's own because fires of one trigger overlap: a burst of webhooks or a
/// replayed batch launches the next code block before the last has read its event. Under one
/// name shared by every fire of the trigger, each block would read whichever delivery was
/// written last, and check one delivery's signature header against another's body. The pid
/// keeps the names apart from those of any other process firing out of the same store.
#[derive(Debug)]
pub(crate) struct EventFiles {
    /// `<module_dir>/logs`.
    dir: PathBuf,
    /// `<name>.<pid>-<n>`: the file name both files share, short of the extension.
    stem: String,
    written: Vec<PathBuf>,
}

impl EventFiles {
    fn new(module_dir: &Path, name: &str) -> Self {
        Self {
            dir: module_dir.join(LOGS_DIR),
            stem: format!("{name}.{}-{}", std::process::id(), next_unique()),
            written: Vec::new(),
        }
    }

    /// Write `bytes` to this launch's `.<ext>` file and return its path.
    fn write(&mut self, ext: &str, bytes: &[u8]) -> Result<PathBuf> {
        std::fs::create_dir_all(&self.dir)?;
        let file = self.dir.join(format!("{}.{ext}", self.stem));
        // Owned before it is written: a write that fails part-way (a full disk) has already
        // created the file.
        self.written.push(file.clone());
        std::fs::write(&file, bytes)?;
        Ok(file)
    }
}

impl Drop for EventFiles {
    fn drop(&mut self) {
        for file in &self.written {
            let _ = std::fs::remove_file(file);
        }
    }
}

/// How long a dead host's event file is left where it is. A fire is detached, so the code block
/// the file was staged for can outlive the host and still be about to read it; a block that has
/// not opened its event after a day is not going to.
#[cfg(feature = "supervisor")]
const ORPHANED_AFTER: std::time::Duration = std::time::Duration::from_secs(24 * 60 * 60);

/// Remove the [`EventFiles`] of hosts that are gone. A fire's files are removed by the host that
/// staged them, when the code block exits — so a host that died or was restarted while a block
/// was still running left them where nothing will ever look again.
///
/// Best-effort: a file that cannot be examined or removed is still there for the next start.
#[cfg(feature = "supervisor")]
pub(crate) fn sweep_orphaned_event_files(module_dir: &Path) {
    let Ok(entries) = std::fs::read_dir(module_dir.join(LOGS_DIR)) else {
        return;
    };
    for entry in entries.flatten() {
        let name = entry.file_name();
        let Some(host) = name.to_str().and_then(event_file_host) else {
            continue;
        };
        let old = entry
            .metadata()
            .and_then(|meta| meta.modified())
            .is_ok_and(|written| written.elapsed().is_ok_and(|age| age >= ORPHANED_AFTER));
        if old && !adi_osext::pid_alive(host) {
            let _ = std::fs::remove_file(entry.path());
        }
    }
}

/// The pid of the host that staged `file_name`, if that is the name of one of a launch's
/// [`EventFiles`]: `<name>.<pid>-<n>.payload` or `.headers`.
#[cfg(feature = "supervisor")]
fn event_file_host(file_name: &str) -> Option<u32> {
    let (stem, ext) = file_name.rsplit_once('.')?;
    if ext != PAYLOAD_EXT && ext != HEADERS_EXT {
        return None;
    }
    let (_, launch) = stem.rsplit_once('.')?;
    let (pid, n) = launch.split_once('-')?;
    n.parse::<u64>().ok()?;
    pid.parse().ok()
}

/// A number no other call in this process is given: with the pid, what keeps the file names of
/// one launch from colliding with those of another running beside it.
fn next_unique() -> u64 {
    static NEXT: AtomicU64 = AtomicU64::new(0);
    NEXT.fetch_add(1, Ordering::Relaxed)
}

/// Resolve `trigger` into a spawnable [`Launch`]: pick the interpreter for its runtime (staging
/// a `ts` block to `src/<name>.ts`), export its identity and every setting, and — when the event
/// carries them — write the payload and headers files the block reads, which the returned
/// launch owns.
///
/// # Errors
/// [`Error::NoCode`] when the trigger has no code block, or [`Error::Io`] when the staged
/// source, payload, or headers file can't be written.
pub(crate) fn launch(
    module_dir: &Path,
    trigger: &Trigger,
    payload: Option<&[u8]>,
    headers: Option<&HashMap<String, String>>,
    event: Option<&str>,
    run_env: &[(String, String)],
) -> Result<Launch> {
    let code = trigger.manifest.code.trim();
    if code.is_empty() {
        return Err(Error::NoCode(trigger.name.clone()));
    }

    let (program, args) = match normalize_runtime(&trigger.manifest.runtime) {
        RUNTIME_TS => {
            let module = stage_source(module_dir, &trigger.name, &trigger.manifest.code, "ts")?;
            ("bun", vec!["run".to_string(), module.display().to_string()])
        }
        // `sh` and anything a newer build might have written: run it as a shell script.
        _ => ("sh", vec!["-c".to_string(), trigger.manifest.code.clone()]),
    };

    // Resolved secrets go in FIRST, under their literal key names, so the platform's own
    // reserved vars pushed below (PATH, ADI_TRIGGER*) win if a secret is unwisely named after
    // one — the injection can never break a launch by shadowing `PATH`.
    let mut env: Vec<(String, String)> = run_env.to_vec();
    env.push(("PATH".to_string(), adi_config::augmented_path()));
    env.push(("ADI_TRIGGER".to_string(), trigger.name.clone()));
    env.push((
        "ADI_TRIGGER_KIND".to_string(),
        trigger.manifest.kind.clone(),
    ));
    // For an event trigger, the concrete event name that matched — so one handler subscribed to
    // `adi.tasks.*` can branch on whether it was `created` or `updated`.
    if let Some(name) = event {
        env.push(("ADI_EVENT".to_string(), name.to_string()));
    }
    env.extend(extra_env(&trigger.manifest.extra));

    // The payload is written *before* the spawn so the code block always finds a complete file.
    let mut event_files = EventFiles::new(module_dir, &trigger.name);
    if let Some(bytes) = payload {
        let file = event_files.write(PAYLOAD_EXT, bytes)?;
        env.push(("ADI_PAYLOAD_FILE".to_string(), file.display().to_string()));
        if bytes.len() <= INLINE_PAYLOAD_MAX
            && let Ok(text) = std::str::from_utf8(bytes)
        {
            env.push(("ADI_PAYLOAD".to_string(), text.to_string()));
        }
    }

    // Request headers, when the event source carries them (a webhook delivery) — written the
    // same way the payload is, so a code block can verify a provider's HMAC signature over a
    // header it couldn't see at all before this.
    if let Some(h) = headers {
        let json = serde_json::to_vec(h).expect("header map serializes");
        let file = event_files.write(HEADERS_EXT, &json)?;
        env.push(("ADI_HEADERS_FILE".to_string(), file.display().to_string()));
    }

    Ok(Launch {
        program,
        args,
        env,
        event_files,
    })
}

/// Export a trigger's settings into its code block as `ADI_<KEY>`, uppercased with `-` folded
/// to `_` — this is the contract every [preset](crate::presets) field is written against. A key
/// that isn't a usable environment-variable name is dropped rather than mangled; so are
/// [`crate::HOOK_SECRET_EXTRA`]/[`crate::HOOK_SECRET_REF_EXTRA`] — the platform's own gate on
/// this trigger, never a business setting its code has any reason to read, and no preset ever
/// reads either (ADI-MONO-242: closes the one path that put the hook secret into the fired
/// process's own environment, and so its log, for no reason it was ever used).
fn extra_env(extra: &BTreeMap<String, String>) -> Vec<(String, String)> {
    extra
        .iter()
        .filter(|(k, _)| {
            k.as_str() != crate::HOOK_SECRET_EXTRA && k.as_str() != crate::HOOK_SECRET_REF_EXTRA
        })
        .filter(|(k, _)| {
            !k.is_empty()
                && !k.starts_with(|c: char| c.is_ascii_digit())
                && k.chars()
                    .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-'))
        })
        .map(|(k, v)| {
            (
                format!("ADI_{}", k.to_uppercase().replace('-', "_")),
                v.clone(),
            )
        })
        .collect()
}

/// Bring `<module_dir>/src/<name>.<ext>` in line with a non-shell code block so its interpreter
/// has a file to run, returning that path. Done on every launch: the manifest is the source of
/// truth.
///
/// Another launch of the same trigger may have an interpreter loading this very file right now,
/// so it must never hold anything but a whole block. A module that already matches is left
/// untouched, and a changed one is written beside it and renamed over it — writing in place
/// truncates first, and a module loaded in that instant is empty.
fn stage_source(module_dir: &Path, name: &str, code: &str, ext: &str) -> Result<PathBuf> {
    let dir = module_dir.join(SRC_DIR);
    std::fs::create_dir_all(&dir)?;
    let file = dir.join(format!("{name}.{ext}"));
    if std::fs::read(&file).is_ok_and(|staged| staged == code.as_bytes()) {
        return Ok(file);
    }

    let scratch = dir.join(format!(
        "{name}.{ext}.{}-{}.tmp",
        std::process::id(),
        next_unique()
    ));
    let replaced = std::fs::write(&scratch, code).and_then(|()| std::fs::rename(&scratch, &file));
    if replaced.is_err() {
        let _ = std::fs::remove_file(&scratch);
    }
    replaced?;
    Ok(file)
}

/// Open a trigger's log for writing: truncating for a one-off fire (each fire's log replaces
/// the last), appending for a supervised process (a crash loop's history is the whole point).
pub(crate) fn open_log(module_dir: &Path, name: &str, append: bool) -> Result<std::fs::File> {
    let path = log_path(module_dir, name);
    std::fs::create_dir_all(path.parent().expect("log path has the logs dir as parent"))?;
    Ok(std::fs::OpenOptions::new()
        .write(true)
        .create(true)
        .append(append)
        .truncate(!append)
        .open(&path)?)
}

/// Spawn `trigger`'s code block detached: its own process group, in `$HOME` (a trigger shouldn't
/// inherit the daemon's working directory), with its identity and the payload in the
/// environment, and output redirected to the trigger's log (truncated — each fire replaces the
/// last). The payload and headers files are this fire's own ([`EventFiles`]) and are removed
/// once the code block exits.
///
/// # Errors
/// [`Error::NoCode`] when the trigger has no code block, [`Error::Io`] when the log/payload
/// files can't be written or there is no thread to reap the process on, or [`Error::Launch`] when
/// the interpreter can't be spawned.
pub(crate) fn fire(
    module_dir: &Path,
    trigger: &Trigger,
    payload: Option<&[u8]>,
    headers: Option<&HashMap<String, String>>,
    event: Option<&str>,
    run_env: &[(String, String)],
) -> std::result::Result<Firing, NotFired> {
    let spec = launch(module_dir, trigger, payload, headers, event, run_env)?;
    let log_file = open_log(module_dir, &trigger.name, false)?;
    let errlog = log_file.try_clone().map_err(Error::Io)?;

    let mut cmd = Command::new(spec.program);
    cmd.args(&spec.args)
        .stdin(Stdio::null())
        .stdout(Stdio::from(log_file))
        .stderr(Stdio::from(errlog));
    // One-off fire outlives the caller in its own process group / group-equivalent.
    adi_osext::detach_process_group(&mut cmd);
    for (key, value) in &spec.env {
        cmd.env(key, value);
    }
    if let Ok(home) = std::env::var("HOME") {
        cmd.current_dir(home);
    }

    // Reaped on a thread of its own: this is the launch every event source funnels into
    // (`Triggers::fire`/`fire_event`), so on a long-running daemon a fire that is never waited
    // on is a zombie left behind on every matching event, not a one-off leak. The event files
    // are held across the wait because the block may open them at any point until it exits.
    //
    // The thread comes first because it can be refused as well. After the spawn that would be a
    // failed fire whose block is running all the same, and to try it again is to run it twice.
    let (started, to_reap) = std::sync::mpsc::channel::<(Child, EventFiles)>();
    std::thread::Builder::new()
        .spawn(move || {
            if let Ok((mut child, event_files)) = to_reap.recv() {
                let _ = child.wait();
                drop(event_files);
            }
        })
        .map_err(Error::Io)?;

    let child = cmd.spawn().map_err(|e| not_spawned(spec.program, &e))?;
    let pid = child.id();
    let _ = started.send((child, spec.event_files));
    Ok(Firing {
        pid,
        log: log_path(module_dir, &trigger.name),
    })
}

/// When the trigger last ran, as Unix epoch seconds — derived from its log file's mtime, so no
/// manifest write races the launch. `None` if it never ran.
#[must_use]
pub(crate) fn last_fired(module_dir: &Path, name: &str) -> Option<u64> {
    let modified = std::fs::metadata(log_path(module_dir, name))
        .ok()?
        .modified()
        .ok()?;
    modified
        .duration_since(std::time::UNIX_EPOCH)
        .ok()
        .map(|d| d.as_secs())
}

/// The tail (last [`LOG_TAIL_MAX`] bytes, lossily UTF-8) of the trigger's most recent run log,
/// or `None` if it never ran. Reading is best-effort: the code block may still be running and
/// appending.
#[must_use]
pub(crate) fn read_log(module_dir: &Path, name: &str) -> Option<String> {
    let path = log_path(module_dir, name);
    let mut file = std::fs::File::open(&path).ok()?;
    let len = file.metadata().ok()?.len();
    if len > LOG_TAIL_MAX {
        use std::io::Seek as _;
        file.seek(std::io::SeekFrom::End(-LOG_TAIL_MAX.cast_signed()))
            .ok()?;
    }
    let mut bytes = Vec::new();
    file.read_to_end(&mut bytes).ok()?;
    Some(String::from_utf8_lossy(&bytes).into_owned())
}

#[cfg(test)]
mod tests {
    use std::time::{Duration, SystemTime};

    use super::*;
    use crate::trigger::{KIND_BACKGROUND, RUNTIME_SH, TriggerManifest};
    use crate::{HOOK_SECRET_EXTRA, HOOK_SECRET_REF_EXTRA};

    fn scratch_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "adi-triggers-fire-{tag}-{}-{:?}",
            std::process::id(),
            std::thread::current().id(),
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("scratch dir");
        dir
    }

    fn trigger(name: &str, code: &str) -> Trigger {
        Trigger {
            name: name.to_string(),
            manifest: TriggerManifest {
                kind: KIND_BACKGROUND.into(),
                runtime: RUNTIME_SH.into(),
                code: code.into(),
                ..TriggerManifest::default()
            },
        }
    }

    /// Poll `path` until `pred` holds on its contents (the fired process is detached, so the
    /// log lands asynchronously).
    fn wait_for_log(path: &Path, pred: impl Fn(&str) -> bool) -> String {
        for _ in 0..100 {
            if let Ok(text) = std::fs::read_to_string(path)
                && pred(&text)
            {
                return text;
            }
            std::thread::sleep(std::time::Duration::from_millis(20));
        }
        panic!(
            "log at {} never matched; last contents: {:?}",
            path.display(),
            std::fs::read_to_string(path).ok()
        );
    }

    /// Poll until `pred` holds. The budget is generous because what is waited on is a real
    /// process, which a machine busy with the rest of the workspace's suites can starve for
    /// seconds.
    fn wait_until(mut pred: impl FnMut() -> bool) -> bool {
        for _ in 0..1500 {
            if pred() {
                return true;
            }
            std::thread::sleep(Duration::from_millis(20));
        }
        false
    }

    /// The payload and headers files present under `dir`'s logs, by file name.
    fn event_files(dir: &Path) -> Vec<String> {
        let Ok(entries) = std::fs::read_dir(dir.join(LOGS_DIR)) else {
            return Vec::new();
        };
        let mut names: Vec<String> = entries
            .flatten()
            .filter_map(|entry| entry.file_name().into_string().ok())
            .filter(|name| name.ends_with(".payload") || name.ends_with(".headers"))
            .collect();
        names.sort();
        names
    }

    /// The event dispatcher stops the whole log for a shortage, so nothing else may pass for one,
    /// wherever in a fire it comes up.
    #[test]
    fn a_shortage_of_this_machine_is_told_from_what_is_wrong_with_the_trigger() {
        fn machines_fault(cause: impl Fn() -> std::io::Error) -> bool {
            let filed = [
                Error::Io(cause()).into(),
                Error::Config(adi_config::Error::Io(cause())).into(),
                not_spawned("sh", &cause()),
            ];
            let machine = filed.map(|failed| matches!(failed, NotFired::Machine(_)));
            assert!(machine.iter().all(|m| *m == machine[0]), "{:?}", cause());
            machine[0]
        }

        for kind in [
            ErrorKind::StorageFull,
            ErrorKind::QuotaExceeded,
            ErrorKind::ReadOnlyFilesystem,
            ErrorKind::OutOfMemory,
            ErrorKind::WouldBlock,
        ] {
            assert!(machines_fault(|| kind.into()), "{kind}");
        }
        for kind in [
            ErrorKind::NotFound,
            ErrorKind::PermissionDenied,
            ErrorKind::IsADirectory,
            ErrorKind::InvalidFilename,
            ErrorKind::ArgumentListTooLong,
        ] {
            assert!(!machines_fault(|| kind.into()), "{kind}");
        }
        // What the system itself says: ENOMEM, ENFILE, EMFILE, ENOSPC and EROFS.
        #[cfg(unix)]
        for code in [12, 23, 24, 28, 30] {
            let cause = || std::io::Error::from_raw_os_error(code);
            assert!(machines_fault(cause), "{}", cause());
        }

        assert!(matches!(
            Error::InvalidName("a/b".into()).into(),
            NotFired::Trigger(_)
        ));
    }

    #[test]
    fn firing_without_code_is_refused() {
        let dir = scratch_dir("nocode");
        let t = trigger("empty", "   ");
        assert!(matches!(
            fire(&dir, &t, None, None, None, &[]),
            Err(NotFired::Trigger(Error::NoCode(_)))
        ));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn fire_runs_the_code_block_with_identity_env() {
        let dir = scratch_dir("env");
        let t = trigger(
            "greeter",
            "printf '%s/%s' \"$ADI_TRIGGER\" \"$ADI_TRIGGER_KIND\"",
        );
        let firing = fire(&dir, &t, None, None, None, &[]).expect("fire");
        assert!(firing.pid > 0);
        let text = wait_for_log(&firing.log, |s| !s.is_empty());
        assert_eq!(text, "greeter/background");
        assert!(last_fired(&dir, "greeter").is_some());
        assert_eq!(
            read_log(&dir, "greeter").as_deref(),
            Some("greeter/background")
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn fire_hands_the_payload_over_as_file_and_inline_env() {
        let dir = scratch_dir("payload");
        let t = trigger(
            "hook",
            "printf '%s|' \"$ADI_PAYLOAD\"; cat \"$ADI_PAYLOAD_FILE\"",
        );
        let firing = fire(&dir, &t, Some(b"{\"x\":1}"), None, None, &[]).expect("fire");
        let text = wait_for_log(&firing.log, |s| s.contains('|') && s.len() > 8);
        assert_eq!(text, "{\"x\":1}|{\"x\":1}");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// The headers counterpart of the payload test above: a webhook delivery's request headers
    /// land in `ADI_HEADERS_FILE` as JSON, so a code block can check a provider's HMAC signature
    /// header it had no way to see before this.
    #[test]
    fn fire_hands_headers_over_as_a_json_file() {
        let dir = scratch_dir("headers");
        let t = trigger("hook", "cat \"$ADI_HEADERS_FILE\"");
        let mut headers = HashMap::new();
        headers.insert("x-hub-signature-256".to_string(), "sha256=abc".to_string());
        let firing = fire(&dir, &t, None, Some(&headers), None, &[]).expect("fire");
        let text = wait_for_log(&firing.log, |s| !s.is_empty());
        let got: HashMap<String, String> = serde_json::from_str(&text).expect("json headers");
        assert_eq!(got, headers);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A fire with no headers writes no headers file at all, and sets no `ADI_HEADERS_FILE` — a
    /// manual fire or an event trigger never has request headers to pass on.
    #[test]
    fn fire_without_headers_writes_no_headers_file() {
        let dir = scratch_dir("noheaders");
        let t = trigger("hook", "printf '%s' \"${ADI_HEADERS_FILE:-unset}\"");
        let firing = fire(&dir, &t, None, None, None, &[]).expect("fire");
        assert_eq!(wait_for_log(&firing.log, |s| !s.is_empty()), "unset");
        assert_eq!(event_files(&dir), Vec::<String>::new());
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Two deliveries to one trigger, the second landing before the first's code block has read
    /// its event — a burst of webhooks, a replayed batch. Each block must read the delivery it
    /// was fired for: handed a path every fire shares, both would read the later one, and a
    /// block would check one delivery's signature header against the other's body.
    #[test]
    fn overlapping_fires_each_read_their_own_payload_and_headers() {
        let dir = scratch_dir("overlap");
        let gate = dir.join("gate");
        let out = dir.join("out");
        // Held at the gate until both fires have landed, so which block reads first is not
        // left to timing.
        let t = trigger(
            "hook",
            "until [ -e \"$GATE\" ]; do sleep 0.02; done\n\
             printf '%s|%s\\n' \"$(cat \"$ADI_PAYLOAD_FILE\")\" \"$(cat \"$ADI_HEADERS_FILE\")\" >> \"$OUT\"",
        );
        let run_env = vec![
            ("GATE".to_string(), gate.display().to_string()),
            ("OUT".to_string(), out.display().to_string()),
        ];
        let delivery = |id: &str| HashMap::from([("x-delivery".to_string(), id.to_string())]);

        fire(
            &dir,
            &t,
            Some(b"first"),
            Some(&delivery("1")),
            None,
            &run_env,
        )
        .expect("first fire");
        fire(
            &dir,
            &t,
            Some(b"second"),
            Some(&delivery("2")),
            None,
            &run_env,
        )
        .expect("second fire");
        std::fs::write(&gate, b"").expect("open the gate");

        let read = || {
            let mut lines: Vec<String> = std::fs::read_to_string(&out)
                .unwrap_or_default()
                .lines()
                .map(str::to_string)
                .collect();
            lines.sort();
            lines
        };
        assert!(
            wait_until(|| read().len() == 2),
            "both code blocks should have reported; got {:?}",
            read()
        );
        assert_eq!(
            read(),
            vec![
                "first|{\"x-delivery\":\"1\"}".to_string(),
                "second|{\"x-delivery\":\"2\"}".to_string(),
            ]
        );
        assert!(
            wait_until(|| event_files(&dir).is_empty()),
            "a fire's files should go once its code block has exited; left: {:?}",
            event_files(&dir)
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// The file a launch exports to its code block, by the variable it is exported under.
    fn exported_file(spec: &Launch, var: &str) -> PathBuf {
        let (_, file) = spec
            .env
            .iter()
            .find(|(key, _)| key == var)
            .unwrap_or_else(|| panic!("{var} is not exported"));
        PathBuf::from(file)
    }

    /// The handover itself, without a process in the way: each launch's files are complete by
    /// the time it is built, are no other launch's, and last exactly as long as it does.
    #[test]
    fn a_launch_stages_event_files_of_its_own_and_removes_them_when_dropped() {
        let dir = scratch_dir("own-files");
        let t = trigger("hook", "true");
        let headers =
            HashMap::from([("x-hub-signature-256".to_string(), "sha256=abc".to_string())]);

        let first = launch(&dir, &t, Some(b"one"), Some(&headers), None, &[]).expect("launch");
        let second = launch(&dir, &t, Some(b"two"), None, None, &[]).expect("launch");
        let first_payload = exported_file(&first, "ADI_PAYLOAD_FILE");
        let first_headers = exported_file(&first, "ADI_HEADERS_FILE");
        let second_payload = exported_file(&second, "ADI_PAYLOAD_FILE");
        assert_eq!(std::fs::read(&first_payload).expect("payload"), b"one");
        assert_eq!(std::fs::read(&second_payload).expect("payload"), b"two");
        assert_eq!(
            std::fs::read(&first_headers).expect("headers"),
            serde_json::to_vec(&headers).unwrap()
        );

        drop(first);
        assert!(!first_payload.exists() && !first_headers.exists());
        assert_eq!(
            std::fs::read(&second_payload).expect("payload"),
            b"two",
            "another launch's files are not this one's to remove"
        );
        drop(second);
        assert_eq!(event_files(&dir), Vec::<String>::new());
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A fire that never starts has no exit to clear its files at, so it must not leave them:
    /// every delivery to a trigger whose interpreter is missing would add two more.
    #[test]
    fn a_fire_that_fails_to_start_leaves_no_event_files() {
        let dir = scratch_dir("failed-start");
        let t = trigger("hook", "true");
        let headers = HashMap::from([("x-delivery".to_string(), "1".to_string())]);
        // A directory where the log belongs: the event is staged, then the log cannot be opened.
        std::fs::create_dir_all(log_path(&dir, "hook")).expect("block the log");

        assert!(matches!(
            fire(&dir, &t, Some(b"{}"), Some(&headers), None, &[]),
            Err(NotFired::Trigger(Error::Io(_)))
        ));
        assert_eq!(event_files(&dir), Vec::<String>::new());
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A pid no process can have: above every platform's limit, and still a valid `pid_t`.
    #[cfg(feature = "supervisor")]
    const NO_SUCH_PID: u32 = i32::MAX.cast_unsigned();

    /// Plant `name` under `dir`'s logs, last written `age` ago.
    #[cfg(feature = "supervisor")]
    fn plant(dir: &Path, name: &str, age: Duration) {
        let logs = dir.join(LOGS_DIR);
        std::fs::create_dir_all(&logs).expect("logs dir");
        let file = std::fs::File::create(logs.join(name)).expect("plant");
        file.set_modified(SystemTime::now() - age)
            .expect("backdate");
    }

    /// What a host that died mid-fire leaves is cleared, and nothing else is: not the files of a
    /// host still running, not those a detached code block may yet read, and none of the other
    /// things kept beside them.
    #[cfg(feature = "supervisor")]
    #[test]
    fn the_sweep_takes_only_old_event_files_of_hosts_that_are_gone() {
        let dir = scratch_dir("sweep");
        let old = ORPHANED_AFTER + Duration::from_secs(60);
        let recent = Duration::from_secs(60);
        let me = std::process::id();

        for orphaned in [
            format!("hook.{NO_SUCH_PID}-0.payload"),
            format!("hook.{NO_SUCH_PID}-0.headers"),
            format!("dotted.name-2.{NO_SUCH_PID}-41.payload"),
        ] {
            plant(&dir, &orphaned, old);
        }
        let mut kept = vec![
            (format!("hook.{NO_SUCH_PID}-1.payload"), recent),
            (format!("hook.{me}-0.payload"), old),
            (format!("hook.{me}-0.headers"), old),
            ("hook.payload".to_string(), old),
            ("hook.headers".to_string(), old),
            (format!("hook.{NO_SUCH_PID}-0.log"), old),
            ("hook.log".to_string(), old),
        ];
        for (name, age) in &kept {
            plant(&dir, name, *age);
        }

        sweep_orphaned_event_files(&dir);

        let mut left: Vec<String> = std::fs::read_dir(dir.join(LOGS_DIR))
            .expect("logs dir")
            .flatten()
            .filter_map(|entry| entry.file_name().into_string().ok())
            .collect();
        left.sort();
        kept.sort();
        let kept: Vec<String> = kept.into_iter().map(|(name, _)| name).collect();
        assert_eq!(left, kept);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// An event fire hands the matched event name over as `ADI_EVENT` alongside the payload, so a
    /// handler subscribed to a wildcard can tell which concrete event it got.
    #[test]
    fn an_event_fire_exposes_the_event_name() {
        let dir = scratch_dir("eventname");
        let t = trigger("on-task", "printf '%s|%s' \"$ADI_EVENT\" \"$ADI_PAYLOAD\"");
        let firing = fire(
            &dir,
            &t,
            Some(b"{\"id\":\"t1\"}"),
            None,
            Some("adi.tasks.created"),
            &[],
        )
        .expect("fire");
        assert_eq!(
            wait_for_log(&firing.log, |s| s.contains('|')),
            "adi.tasks.created|{\"id\":\"t1\"}"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// The preset contract: every setting reaches the code block as `ADI_<KEY>`.
    #[test]
    fn settings_reach_the_code_block_as_adi_env_vars() {
        let dir = scratch_dir("extras");
        let mut t = trigger(
            "notify",
            "printf '%s/%s' \"$ADI_CHAT_ID\" \"$ADI_TOKEN_ENV\"",
        );
        t.manifest.extra.insert("chat_id".into(), "4242".into());
        t.manifest
            .extra
            .insert("token_env".into(), "MY_TOKEN".into());
        let firing = fire(&dir, &t, None, None, None, &[]).expect("fire");
        assert_eq!(
            wait_for_log(&firing.log, |s| s.contains('/')),
            "4242/MY_TOKEN"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// ADI-MONO-242: the hook secret (inline or by reference) is the platform's own gate on this
    /// trigger, not a business setting — it must never reach the fired code block's environment,
    /// and so never its log either.
    #[test]
    fn the_hook_secret_extras_never_reach_the_code_block() {
        let extra = BTreeMap::from([
            (HOOK_SECRET_EXTRA.to_string(), "s3cr3t".to_string()),
            (HOOK_SECRET_REF_EXTRA.to_string(), "SOME_SECRET".to_string()),
            ("chat_id".to_string(), "42".to_string()),
        ]);
        assert_eq!(
            extra_env(&extra),
            vec![("ADI_CHAT_ID".to_string(), "42".to_string())],
            "only the ordinary setting survives"
        );
    }

    #[test]
    fn a_dashed_setting_key_becomes_an_underscored_env_var() {
        let extra = BTreeMap::from([
            ("chat-id".to_string(), "7".to_string()),
            ("1bad".to_string(), "x".to_string()),
            ("also bad".to_string(), "x".to_string()),
        ]);
        assert_eq!(
            extra_env(&extra),
            vec![("ADI_CHAT_ID".to_string(), "7".to_string())],
            "only the usable key survives, uppercased with dashes folded"
        );
    }

    /// Injected secrets reach the code block under their literal names, and a secret can never
    /// shadow a reserved platform var (here `ADI_TRIGGER`), which is pushed after the secrets.
    #[test]
    fn secret_env_injects_by_literal_name_and_never_shadows_platform_vars() {
        let dir = scratch_dir("secretenv");
        let t = trigger("reader", "printf '%s|%s' \"$MY_SECRET\" \"$ADI_TRIGGER\"");
        let run_env = vec![
            ("MY_SECRET".to_string(), "s3cr3t".to_string()),
            // A secret unwisely named after a platform var must lose to the real one.
            ("ADI_TRIGGER".to_string(), "hijacked".to_string()),
        ];
        let firing = fire(&dir, &t, None, None, None, &run_env).expect("fire");
        assert_eq!(
            wait_for_log(&firing.log, |s| s.contains('|')),
            "s3cr3t|reader"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A `ts` trigger is staged to a real file and handed to `bun run` — the launch resolves
    /// without needing bun installed to assert the shape.
    #[test]
    fn a_typescript_block_is_staged_and_handed_to_bun() {
        let dir = scratch_dir("ts");
        let mut t = trigger("poller", "console.log('hi');\n");
        t.manifest.runtime = RUNTIME_TS.into();

        let spec = launch(&dir, &t, None, None, None, &[]).expect("launch");
        assert_eq!(spec.program, "bun");
        let staged = dir.join(SRC_DIR).join("poller.ts");
        assert_eq!(
            spec.args,
            vec!["run".to_string(), staged.display().to_string()]
        );
        assert_eq!(
            std::fs::read_to_string(&staged).expect("staged module"),
            "console.log('hi');\n"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Every launch of a `ts` trigger stages its module again, and that launch may be a second
    /// fire whose `bun` is about to load the same file. An unchanged block has to be left alone:
    /// writing it again truncates it first, and a module loaded in that instant is empty.
    #[test]
    fn restaging_an_unchanged_block_leaves_the_module_alone() {
        let dir = scratch_dir("ts-unchanged");
        let mut t = trigger("poller", "console.log('hi');\n");
        t.manifest.runtime = RUNTIME_TS.into();
        launch(&dir, &t, None, None, None, &[]).expect("launch");

        let staged = dir.join(SRC_DIR).join("poller.ts");
        let long_ago = SystemTime::UNIX_EPOCH + Duration::from_secs(1_000_000_000);
        std::fs::File::options()
            .write(true)
            .open(&staged)
            .expect("open the staged module")
            .set_modified(long_ago)
            .expect("backdate it");

        launch(&dir, &t, None, None, None, &[]).expect("launch again");
        assert_eq!(
            std::fs::metadata(&staged)
                .and_then(|meta| meta.modified())
                .expect("mtime"),
            long_ago,
            "a module that already matches its block must not be written again"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// An edited block does have to be written, and the same reader must still never find it
    /// half-done: the new module replaces the old one whole, so a `bun` that had already opened
    /// the file reads all of the block it was launched for.
    #[test]
    fn restaging_an_edited_block_replaces_the_module_whole() {
        let dir = scratch_dir("ts-edited");
        let mut t = trigger("poller", "console.log('before');\n");
        t.manifest.runtime = RUNTIME_TS.into();
        launch(&dir, &t, None, None, None, &[]).expect("launch");

        let staged = dir.join(SRC_DIR).join("poller.ts");
        let mut loading = std::fs::File::open(&staged).expect("open the staged module");

        t.manifest.code = "console.log('after');\n".into();
        launch(&dir, &t, None, None, None, &[]).expect("launch the edited block");

        let mut loaded = String::new();
        loading.read_to_string(&mut loaded).expect("read");
        assert_eq!(
            loaded, "console.log('before');\n",
            "a module already being loaded must not change under its reader"
        );
        assert_eq!(
            std::fs::read_to_string(&staged).expect("staged module"),
            "console.log('after');\n"
        );
        let left: Vec<String> = std::fs::read_dir(dir.join(SRC_DIR))
            .expect("src dir")
            .flatten()
            .filter_map(|entry| entry.file_name().into_string().ok())
            .collect();
        assert_eq!(left, vec!["poller.ts".to_string()], "nothing else is left");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A supervised relaunch appends, so a crash loop leaves a readable history; a one-off fire
    /// truncates, so its log is exactly that run.
    #[test]
    fn logs_append_when_supervised_and_truncate_when_fired() {
        let dir = scratch_dir("logmode");
        {
            use std::io::Write as _;
            let mut first = open_log(&dir, "svc", false).expect("open");
            write!(first, "one\n").expect("write");
            let mut second = open_log(&dir, "svc", true).expect("reopen append");
            write!(second, "two\n").expect("write");
        }
        assert_eq!(read_log(&dir, "svc").as_deref(), Some("one\ntwo\n"));

        {
            use std::io::Write as _;
            let mut fresh = open_log(&dir, "svc", false).expect("reopen truncate");
            write!(fresh, "three\n").expect("write");
        }
        assert_eq!(read_log(&dir, "svc").as_deref(), Some("three\n"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn never_fired_reads_as_none() {
        let dir = scratch_dir("silent");
        assert_eq!(last_fired(&dir, "ghost"), None);
        assert_eq!(read_log(&dir, "ghost"), None);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
