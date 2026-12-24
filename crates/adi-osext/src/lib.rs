//! Cross-platform OS primitives shared across the adi platform.
//!
//! macOS is the primary target, but the same binaries also build and run on Windows. A handful of
//! process- and filesystem-level operations have no portable std API, so they live here behind one
//! signature with per-OS implementations, instead of scattering `#[cfg(unix)]` / `#[cfg(windows)]`
//! blocks through every crate that spawns a child or links a file.

#[cfg(feature = "signals")]
mod signals;
#[cfg(feature = "signals")]
pub use signals::shutdown_signal;

use std::path::Path;
use std::process::Command;

/// Whether a process with this pid is currently alive.
///
/// A direct syscall, deliberately: this is the platform's hottest OS probe — every run listing,
/// every conversation poll and every stale-lock sweep asks it, several times per request. Spawning
/// a helper process to answer it (`kill -0`, `tasklist`) costs a `fork` + `exec` + `wait` — about
/// 2ms each on a busy machine, all of it spent blocked in the kernel — which is how a handful of
/// pollers used to starve the app server of threads. Asking the kernel directly costs nanoseconds.
///
/// - **Unix:** `kill(pid, 0)` — signal 0 sends nothing and only runs the existence/permission
///   check. `EPERM` means the process is there but owned by someone else, so it counts as alive.
/// - **Windows:** open a `SYNCHRONIZE` handle and poll it: a live process keeps the handle
///   unsignalled (`WAIT_TIMEOUT`), an exited one signals it immediately.
///
/// Either way a wrong answer only degrades a status display or a stale-lock cleanup.
#[must_use]
pub fn pid_alive(pid: u32) -> bool {
    // Pid 0 is not a process: to `kill(2)` it means "my whole process group", which would report
    // every caller as alive. A pid file holding it is garbage, so read it as dead.
    if pid == 0 {
        return false;
    }
    #[cfg(unix)]
    {
        let Ok(pid) = i32::try_from(pid) else {
            return false;
        };
        // SAFETY: signal 0 performs no action — `kill` only resolves the pid and runs the
        // permission check. Declared inline to keep this crate free of a `libc` dependency,
        // as `adi-hive` does for `geteuid`.
        #[allow(unsafe_code)]
        let sent = unsafe {
            unsafe extern "C" {
                fn kill(pid: i32, sig: i32) -> i32;
            }
            kill(pid, 0)
        };
        // `EPERM` is the kernel saying "it exists, but it isn't yours" — alive either way.
        sent == 0 || std::io::Error::last_os_error().kind() == std::io::ErrorKind::PermissionDenied
    }
    #[cfg(windows)]
    {
        // kernel32 is linked by std on every Windows target, so declaring these inline keeps the
        // crate dependency-free. The constants are winnt.h `SYNCHRONIZE` and winbase.h
        // `WAIT_TIMEOUT`, kept as literals for the same reason.
        const SYNCHRONIZE: u32 = 0x0010_0000;
        const WAIT_TIMEOUT: u32 = 0x0000_0102;

        // SAFETY: the handle is null-checked before it is waited on, and closed exactly once.
        // A zero timeout makes the wait a pure poll: a live process leaves its handle
        // unsignalled, an exited one signals it at once.
        #[allow(unsafe_code)]
        unsafe {
            unsafe extern "system" {
                fn OpenProcess(access: u32, inherit: i32, pid: u32) -> *mut core::ffi::c_void;
                fn WaitForSingleObject(handle: *mut core::ffi::c_void, millis: u32) -> u32;
                fn CloseHandle(handle: *mut core::ffi::c_void) -> i32;
            }
            let handle = OpenProcess(SYNCHRONIZE, 0, pid);
            if handle.is_null() {
                // No such process — or one we may not open at all, which reads the same as gone.
                return false;
            }
            let alive = WaitForSingleObject(handle, 0) == WAIT_TIMEOUT;
            CloseHandle(handle);
            alive
        }
    }
    #[cfg(not(any(unix, windows)))]
    {
        false
    }
}

/// When a process started, in unix milliseconds — the second half of a process's identity.
///
/// A pid on its own does not name a process; it names a *slot*. The kernel hands the number back
/// out once the process exits, so a pid written down on Monday can be answering for somebody else's
/// browser tab on Thursday, and [`pid_alive`] will cheerfully say yes. The pair (pid, start time)
/// is what actually identifies one incarnation: the number can be reused, but not with the same
/// start time, because the reuse happens strictly later.
///
/// Wall-clock rather than an opaque token on purpose — a recorded value has to survive a reboot in
/// a file a human may end up reading, and it is worth being able to compare it against the mtime of
/// something the process wrote.
///
/// - **macOS:** `proc_pidinfo(PROC_PIDTBSDINFO)` → `pbi_start_tvsec`/`pbi_start_tvusec`, already
///   unix time. The reply's own `pbi_pid` is checked against the pid asked about, so a struct
///   layout that ever drifts out from under this reads as "cannot tell" instead of as garbage.
/// - **Linux:** field 22 of `/proc/<pid>/stat` (start, in clock ticks since boot) resolved against
///   `btime` from `/proc/stat`. Pure file reads.
/// - **Windows:** `GetProcessTimes`, whose creation `FILETIME` is 100ns units since 1601.
///
/// `None` when the process is gone, may not be inspected, or the platform cannot say — all of which
/// callers must read as "unverifiable", never as "dead".
#[must_use]
pub fn process_start_millis(pid: u32) -> Option<u64> {
    if pid == 0 {
        return None;
    }
    start_millis(pid)
}

/// [`process_start_millis`] for one platform. Split out so each implementation reads on its own
/// terms rather than as a branch of a `cfg` ladder three screens long.
#[cfg(target_os = "macos")]
fn start_millis(pid: u32) -> Option<u64> {
    // `proc_pidinfo` lives in libSystem, which every macOS binary already links, so declaring it
    // inline keeps this crate dependency-free the same way `kill` above does.
    const PROC_PIDTBSDINFO: i32 = 3;
    // `sizeof(struct proc_bsdinfo)`. The two fields this wants are the trailing pair, and
    // `pbi_pid` sits at byte 12 — read as raw bytes at fixed offsets rather than through a
    // hand-declared struct, so there is no repeat of the layout to drift.
    const PROC_BSDINFO_SIZE: usize = 136;
    const OFF_PID: usize = 12;
    const OFF_START_SEC: usize = 120;
    const OFF_START_USEC: usize = 128;

    let mut buf = [0u8; PROC_BSDINFO_SIZE];
    // SAFETY: the buffer is exactly the size handed to the call, and the reply is only read
    // back after the kernel reports it filled that many bytes.
    #[allow(unsafe_code)]
    let written = unsafe {
        unsafe extern "C" {
            fn proc_pidinfo(
                pid: i32,
                flavor: i32,
                arg: u64,
                buffer: *mut core::ffi::c_void,
                buffersize: i32,
            ) -> i32;
        }
        proc_pidinfo(
            i32::try_from(pid).ok()?,
            PROC_PIDTBSDINFO,
            0,
            buf.as_mut_ptr().cast(),
            i32::try_from(PROC_BSDINFO_SIZE).ok()?,
        )
    };
    if usize::try_from(written).ok()? != PROC_BSDINFO_SIZE {
        return None;
    }
    // The layout self-check: if this ever stops being the pid asked about, the offsets below
    // are not what this thinks they are and the honest answer is "cannot tell".
    let echoed = u32::from_ne_bytes(buf[OFF_PID..OFF_PID + 4].try_into().ok()?);
    if echoed != pid {
        return None;
    }
    let secs = u64::from_ne_bytes(buf[OFF_START_SEC..OFF_START_SEC + 8].try_into().ok()?);
    let usecs = u64::from_ne_bytes(buf[OFF_START_USEC..OFF_START_USEC + 8].try_into().ok()?);
    secs.checked_mul(1000)?.checked_add(usecs / 1000)
}

#[cfg(target_os = "linux")]
fn start_millis(pid: u32) -> Option<u64> {
    // Field 2 of `/proc/<pid>/stat` is the executable name in parentheses and may itself contain
    // spaces and parentheses, so everything is counted from the *last* `)`. After it the fields
    // resume at 3, which puts field 22 (start time) at index 19.
    const STARTTIME_AFTER_COMM: usize = 19;

    let stat = std::fs::read_to_string(format!("/proc/{pid}/stat")).ok()?;
    let tail = &stat[stat.rfind(')')? + 1..];
    let ticks: u64 = tail
        .split_whitespace()
        .nth(STARTTIME_AFTER_COMM)?
        .parse()
        .ok()?;

    // `_SC_CLK_TCK` is 2 on Linux. It is 100 on every mainstream configuration, but ask rather
    // than assume — a wrong divisor here would shift every start time by the same factor and
    // quietly make every comparison fail.
    #[allow(unsafe_code)]
    let hz = unsafe {
        unsafe extern "C" {
            fn sysconf(name: i32) -> i64;
        }
        sysconf(2)
    };
    let hz = u64::try_from(hz).unwrap_or(0).max(1);

    // Boot time, so the ticks-since-boot become a wall clock. `btime` is fixed for the life of
    // a boot, which is what makes the result stable enough to compare for equality.
    let boot_secs: u64 = std::fs::read_to_string("/proc/stat")
        .ok()?
        .lines()
        .find_map(|line| line.strip_prefix("btime ")?.trim().parse().ok())?;
    boot_secs
        .checked_mul(1000)?
        .checked_add(ticks.checked_mul(1000)? / hz)
}

#[cfg(windows)]
fn start_millis(pid: u32) -> Option<u64> {
    // winnt.h `PROCESS_QUERY_LIMITED_INFORMATION` — enough to read the times, and grantable for
    // processes a full query handle would be refused for.
    const PROCESS_QUERY_LIMITED_INFORMATION: u32 = 0x1000;
    // A `FILETIME` counts 100ns units from 1601-01-01; this is the gap to the unix epoch.
    const EPOCH_DIFF_MILLIS: u64 = 11_644_473_600_000;

    #[repr(C)]
    #[derive(Default, Clone, Copy)]
    struct FileTime {
        low: u32,
        high: u32,
    }

    // SAFETY: the four out-params are owned, initialized locals; the handle is null-checked
    // before use and closed exactly once.
    #[allow(unsafe_code)]
    unsafe {
        unsafe extern "system" {
            fn OpenProcess(access: u32, inherit: i32, pid: u32) -> *mut core::ffi::c_void;
            fn GetProcessTimes(
                handle: *mut core::ffi::c_void,
                creation: *mut FileTime,
                exit: *mut FileTime,
                kernel: *mut FileTime,
                user: *mut FileTime,
            ) -> i32;
            fn CloseHandle(handle: *mut core::ffi::c_void) -> i32;
        }
        let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
        if handle.is_null() {
            return None;
        }
        let (mut creation, mut exit, mut kernel, mut user) = (
            FileTime::default(),
            FileTime::default(),
            FileTime::default(),
            FileTime::default(),
        );
        let ok = GetProcessTimes(
            handle,
            &raw mut creation,
            &raw mut exit,
            &raw mut kernel,
            &raw mut user,
        );
        CloseHandle(handle);
        if ok == 0 {
            return None;
        }
        let ticks = (u64::from(creation.high) << 32) | u64::from(creation.low);
        (ticks / 10_000).checked_sub(EPOCH_DIFF_MILLIS)
    }
}

#[cfg(not(any(target_os = "macos", target_os = "linux", windows)))]
fn start_millis(_pid: u32) -> Option<u64> {
    None
}

/// How far two readings of the same process's start time may differ and still be the same process.
///
/// Nothing should move it at all — both readings come from [`process_start_millis`], so they are
/// normally identical to the millisecond. The slack is for the one platform that computes rather
/// than reports the value: Linux derives it from `btime`, which a clock step can nudge. A pid
/// recycled onto another process is minutes or days away from the original, never one second.
const START_SLACK_MILLIS: u64 = 2_000;

/// Whether `pid` is alive **and** is still the same process that was running when `started_millis`
/// was recorded.
///
/// This is [`pid_alive`] with the reuse hole closed. Prefer it anywhere a pid was written down and
/// read back later — a run's state slot, a pid file, a lock — and above all before *signalling*:
/// a stale pid that has been recycled belongs to an innocent process, and killing it is a great
/// deal worse than mis-reporting it.
///
/// Unverifiable reads as **not** the same process. That is the safe direction for every caller
/// here: it under-reports what is running (a finished-looking run somebody can start again) instead
/// of over-reporting it (a run nothing can clear, holding a concurrency slot, whose stop signal
/// lands on a stranger).
#[must_use]
pub fn pid_alive_as(pid: u32, started_millis: u64) -> bool {
    pid_alive(pid)
        && process_start_millis(pid)
            .is_some_and(|now| now.abs_diff(started_millis) <= START_SLACK_MILLIS)
}

/// Detach a to-be-spawned child from the launcher's process group.
///
/// The platform launches long-lived children (agents, service daemons, hook runners) that must
/// survive the launcher and *not* receive a Ctrl-C / signal delivered to the launcher's group.
/// On Unix they survive a [`kill_tree`] that takes the launcher as well.
///
/// - **Unix:** `setpgid(0, 0)` via `process_group(0)` — the child leads a new group.
/// - **Windows:** `CREATE_NEW_PROCESS_GROUP` — the child is excluded from the parent's group, so a
///   console `CTRL_C_EVENT` sent to the parent's group is not delivered to it.
///
/// The `Command` is returned for chaining.
pub fn detach_process_group(cmd: &mut Command) -> &mut Command {
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt as _;
        cmd.process_group(0);
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt as _;
        // winbase.h CREATE_NEW_PROCESS_GROUP. Kept as a literal so this crate stays dependency-free.
        const CREATE_NEW_PROCESS_GROUP: u32 = 0x0000_0200;
        cmd.creation_flags(CREATE_NEW_PROCESS_GROUP);
    }
    cmd
}

/// Kill a child process and what is running under it.
///
/// [`std::process::Child::kill`] reaches one pid, and when the child is a shell that is seldom the
/// one that matters. Anything but a single exec'd command was forked — a pipeline, an `&&` chain,
/// a loop, a script that set a trap — so the process that is actually hung is a child of the one
/// being killed. It lives on as an orphan under pid 1, with nobody waiting on it and every
/// descriptor it inherited still open.
///
/// This is for a child that has to stay in its launcher's process group. One that can lead a group
/// of its own ([`detach_process_group`]) is killed through that group, which needs none of this.
///
/// A process in another group than its parent's is left alone, and so is everything under it, just
/// as a signal to the group would leave it. It was put there to outlive whoever started it, and
/// that one may still be in this tree: `adi-mono agents run --wait` stays to wait for the run it
/// has detached, and a shell that runs out of time around it is no reason to kill the run.
///
/// The price is that a program which groups its workers only to signal them itself leaves them
/// behind when it is killed here. Coreutils `timeout` is one, and it turns up in everyday
/// commands, so it is recognised by name and killed with what it runs. Otherwise a `cargo build`
/// under `timeout 600` would go on for minutes after its caller was told it had been killed.
///
/// - **Unix:** read the process table with `ps`, then `SIGKILL` `root` and each descendant, parents
///   before children. The table is read first because the parent links are the only record of the
///   tree, and a link is rewritten to pid 1 the moment that parent dies. Parents go first so that
///   none of them lives to see its child die and move on to the next line of its script.
/// - **Windows:** `taskkill /T /F`, which follows the same links itself. It cannot tell a detached
///   child from any other, so there that one goes too.
///
/// `root` must be a child the caller spawned and has not yet waited on. That is what pins the
/// number: the pid of an unreaped child cannot be handed to another process. Reaping it is still
/// the caller's job.
///
/// Best-effort, and it reports nothing: a caller already past its deadline has no use for a
/// failure. If the table cannot be read, `root` alone is killed. A caller holding the
/// [`std::process::Child`] should still call its `kill` afterwards: that costs nothing once the
/// process is dead, and it is the only kill there is where this could do none. The call blocks
/// while `ps` or `taskkill` runs, which for `ps` is tens of milliseconds.
///
/// Two things get past it: a process forked after the table was read, and one whose own parent had
/// already exited, which was reparented before this ever looked.
pub fn kill_tree(root: u32) {
    if !may_kill(root) {
        return;
    }
    #[cfg(unix)]
    {
        // On macOS `comm` is `argv[0]`, which `ps` has to ask for one process at a time. That makes
        // the table twice as old by the time it gets here, and whatever was forked since it was
        // read gets away.
        let program = if cfg!(target_os = "macos") {
            "ucomm="
        } else {
            "comm="
        };
        // One `-o` per column: POSIX gives everything after an `=` to that column's header, so
        // `pid=,ppid=` is two columns to some `ps` and one column titled `,ppid=` to others.
        let table = Command::new("ps")
            .args([
                "-A", "-o", "pid=", "-o", "ppid=", "-o", "pgid=", "-o", program,
            ])
            .output()
            .map(|listed| String::from_utf8_lossy(&listed.stdout).into_owned())
            .unwrap_or_default();
        for pid in tree(root, &table) {
            sigkill(pid);
        }
    }
    #[cfg(windows)]
    {
        use std::process::Stdio;
        let _ = Command::new("taskkill")
            .args(["/T", "/F", "/PID", &root.to_string()])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
    }
}

/// Whether [`kill_tree`] may signal `pid`, whatever its caller or a process table says about it.
///
/// None of the three refused can be a child of the caller, and each is ruinous as a target:
/// `kill(2)` reads pid 0 as the caller's whole process group, the tree under pid 1 is every daemon
/// and orphan on the machine, and the caller is the one process that has to outlive the call.
fn may_kill(pid: u32) -> bool {
    pid > 1 && pid != std::process::id()
}

/// `root` and every process below it in a table of `pid ppid pgid program` lines, each parent
/// ahead of its own children, stopping at whatever [`kill_tree`] leaves alone.
///
/// A line that does not start with three numbers is skipped. The table is another program's
/// output, and a listing in any other shape — a header, a `ps` that ignored the columns asked
/// for — must yield the root alone, never parent links read off the wrong columns.
#[cfg(unix)]
fn tree(root: u32, table: &str) -> Vec<u32> {
    use std::collections::{HashMap, HashSet};

    let mut group_of: HashMap<u32, u32> = HashMap::new();
    let mut children: HashMap<u32, Vec<(u32, bool)>> = HashMap::new();
    for line in table.lines() {
        let mut fields = line.split_whitespace();
        let mut number = || fields.next()?.parse::<u32>().ok();
        let (Some(pid), Some(parent), Some(group)) = (number(), number(), number()) else {
            continue;
        };
        // Homebrew's coreutils goes by the second name.
        let is_timeout = matches!(fields.last(), Some("timeout" | "gtimeout"));
        group_of.insert(pid, group);
        children.entry(parent).or_default().push((pid, is_timeout));
    }

    // `ps` does not read the table atomically, so a pid recycled mid-read can close a loop in
    // it. Each process is taken once, the first time it is reached.
    let mut seen = HashSet::from([root]);
    let mut found = vec![root];
    let mut next = 0;
    while let Some(parent) = found.get(next).copied() {
        next += 1;
        for &(child, is_timeout) in children.get(&parent).into_iter().flatten() {
            let detached = group_of.get(&child) != group_of.get(&parent) && !is_timeout;
            if !detached && seen.insert(child) {
                found.push(child);
            }
        }
    }
    found
}

/// `SIGKILL` for one process, sent directly rather than through `/bin/kill`: a spawn per process
/// would give the rest of the tree that long to fork something the table never listed.
#[cfg(unix)]
fn sigkill(pid: u32) {
    // The same number on every Unix, which most signals are not.
    const SIGKILL: i32 = 9;
    if !may_kill(pid) {
        return;
    }
    let Ok(pid) = i32::try_from(pid) else {
        return;
    };
    // SAFETY: `kill` takes two integers and touches no memory of ours. Declared inline for the
    // reason it is in `pid_alive`.
    #[allow(unsafe_code)]
    unsafe {
        unsafe extern "C" {
            fn kill(pid: i32, sig: i32) -> i32;
        }
        kill(pid, SIGKILL);
    }
}

/// Write a daemon's status file: create its directory, write `json`, and leave the file readable
/// by everyone.
///
/// The mode is the whole point of having this here. `adi-dns` and `adi-hive` run as root and their
/// status file is read by a per-user GUI, so a default-umask `0600` would hide from that GUI the
/// one thing it opens the file for — the port the daemon bound at runtime. Losing the `chmod` is
/// not fatal to the daemon, so it is not propagated.
///
/// Takes bytes rather than a `Serialize` value so this crate stays free of serde; the callers
/// already own their own status shape and serialize it themselves.
///
/// # Errors
/// Fails if the directory can't be created or the file can't be written — a read-only or
/// root-owned status directory. Callers log it and keep serving; the status file is a report on
/// the daemon, never a thing the daemon needs.
pub fn write_status_file(path: &Path, json: &[u8]) -> std::io::Result<()> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    std::fs::write(path, json)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt as _;
        let _ = std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o644));
    }
    Ok(())
}

/// Create a symbolic link at `link` pointing to the file `target`.
///
/// - **Unix:** `symlink(2)` (works for files or directories).
/// - **Windows:** `CreateSymbolicLinkW` without the directory flag. Requires the process to hold
///   `SeCreateSymbolicLinkPrivilege` (elevation, or Developer Mode enabled); otherwise it errors,
///   which callers that have a copy fallback should handle.
pub fn symlink_file(target: &Path, link: &Path) -> std::io::Result<()> {
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(target, link)
    }
    #[cfg(windows)]
    {
        std::os::windows::fs::symlink_file(target, link)
    }
    #[cfg(not(any(unix, windows)))]
    {
        let _ = (target, link);
        Err(std::io::Error::new(
            std::io::ErrorKind::Unsupported,
            "symlinks unsupported on this platform",
        ))
    }
}

/// Create a symbolic link at `link` pointing to the directory `target`.
///
/// Same privilege caveat on Windows as [`symlink_file`], but uses the directory link flag.
pub fn symlink_dir(target: &Path, link: &Path) -> std::io::Result<()> {
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(target, link)
    }
    #[cfg(windows)]
    {
        std::os::windows::fs::symlink_dir(target, link)
    }
    #[cfg(not(any(unix, windows)))]
    {
        let _ = (target, link);
        Err(std::io::Error::new(
            std::io::ErrorKind::Unsupported,
            "symlinks unsupported on this platform",
        ))
    }
}

/// The soft limit on open descriptors [`raise_fd_limit`] asks for: macOS's `OPEN_MAX`.
///
/// "As many as the hard limit allows" is not an answer macOS takes. Under launchd the hard limit
/// is unlimited, `setrlimit(2)` there rejects `RLIM_INFINITY` for this resource, and its manual
/// names `min(OPEN_MAX, rlim_max)` as what to ask for instead. Linux would take its hard limit,
/// often half a million, but children inherit the soft one and some still size a table or a
/// close-everything loop by it — so the same modest number is used everywhere.
pub const FD_LIMIT_CEILING: u64 = 10_240;

/// Raise this process's soft limit on open file descriptors to [`FD_LIMIT_CEILING`], or to its
/// hard limit if that is lower, and report the soft limit now in force.
///
/// For a long-lived server to call before it opens anything. A supervisor's default is sized for a
/// command-line tool — launchd starts every service with 256 — and a process holding listeners,
/// child pipes and a database connection per worker thread spends that in one burst. What fails
/// then is whatever opens a file in that instant: an `accept`, a config read, a port lease, each
/// reporting its own unrelated error.
///
/// Children inherit the result, and are meant to: an agent CLI a control panel launches would
/// otherwise start with the same 256.
///
/// Only ever raises, and cannot fail. If the kernel refuses, the limit stays where it was and the
/// returned value says so — which makes it worth a field in the caller's startup log, because
/// macOS has no `/proc/<pid>/limits` to read it from afterwards. `None` where there is no such
/// limit to read: Windows, and any Unix this crate does not carry the constants for.
#[must_use = "log the limit in force; a refused raise is reported no other way"]
pub fn raise_fd_limit() -> Option<u64> {
    let [soft, hard] = nofile::get()?;
    let wanted = hard.min(FD_LIMIT_CEILING);
    let raised = soft < wanted && nofile::set([wanted, hard]);
    Some(if raised { wanted } else { soft })
}

/// `RLIMIT_NOFILE` through `getrlimit`/`setrlimit`, as `[soft, hard]`.
///
/// Compiled only where both things it hard-codes are known to hold. The resource number belongs to
/// the kernel's ABI rather than to libc: 8 on macOS, and 7 on Linux for 64-bit x86 and Arm — MIPS
/// and SPARC number it differently. And `struct rlimit` is read as two `u64`s, which is what
/// `rlim_t` is on these targets under glibc and musl alike, but not on 32-bit glibc. Everything
/// else gets the do-nothing twin below instead of a guess.
#[cfg(any(
    target_os = "macos",
    all(
        target_os = "linux",
        target_pointer_width = "64",
        any(target_arch = "x86_64", target_arch = "aarch64")
    )
))]
mod nofile {
    const RLIMIT_NOFILE: i32 = if cfg!(target_os = "macos") { 8 } else { 7 };

    pub(super) fn get() -> Option<[u64; 2]> {
        let mut limits = [0u64; 2];
        // SAFETY: `getrlimit` writes one `struct rlimit` — two `rlim_t`, 64 bits each on the
        // targets this module is compiled for — into a buffer of exactly that size. Declared
        // inline for the reason `kill` is.
        #[allow(unsafe_code)]
        let status = unsafe {
            unsafe extern "C" {
                fn getrlimit(resource: i32, limits: *mut [u64; 2]) -> i32;
            }
            getrlimit(RLIMIT_NOFILE, &raw mut limits)
        };
        (status == 0).then_some(limits)
    }

    pub(super) fn set(limits: [u64; 2]) -> bool {
        // SAFETY: `setrlimit` only reads the `struct rlimit` it is handed, whose layout is the
        // one `get` describes.
        #[allow(unsafe_code)]
        let status = unsafe {
            unsafe extern "C" {
                fn setrlimit(resource: i32, limits: *const [u64; 2]) -> i32;
            }
            setrlimit(RLIMIT_NOFILE, &raw const limits)
        };
        status == 0
    }
}

#[cfg(not(any(
    target_os = "macos",
    all(
        target_os = "linux",
        target_pointer_width = "64",
        any(target_arch = "x86_64", target_arch = "aarch64")
    )
)))]
mod nofile {
    pub(super) fn get() -> Option<[u64; 2]> {
        None
    }

    pub(super) fn set(_limits: [u64; 2]) -> bool {
        false
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The two answers that matter: a process that is running, and one that has exited. The second
    /// is a child we reap ourselves, so its pid is known-dead rather than merely unlikely.
    #[test]
    fn liveness_follows_the_process() {
        assert!(pid_alive(std::process::id()), "we are running");

        let mut cmd = Command::new(if cfg!(windows) { "cmd" } else { "true" });
        if cfg!(windows) {
            cmd.args(["/C", "exit"]);
        }
        let mut child = cmd.spawn().expect("spawning a trivial child");
        let pid = child.id();
        child.wait().expect("reaping the child");
        assert!(!pid_alive(pid), "a reaped child is gone");
    }

    /// Pid 0 means "my process group" to `kill(2)`, which would answer yes for everyone. A pid file
    /// holding it is corrupt, and corrupt must not read as alive.
    #[test]
    fn pid_zero_is_never_alive() {
        assert!(!pid_alive(0));
    }

    /// The platform can answer the question at all, and answers it consistently. A start time that
    /// moved between two reads would fail every later comparison and report live runs as dead.
    #[test]
    fn a_process_reports_a_stable_start_time() {
        let ours = process_start_millis(std::process::id()).expect("this platform can say");
        assert!(ours > 0, "a start time is a real unix instant");
        assert_eq!(
            Some(ours),
            process_start_millis(std::process::id()),
            "asked twice, answered the same"
        );
        assert!(pid_alive_as(std::process::id(), ours));
    }

    /// The whole point: the same pid with somebody else's start time is somebody else. This is what
    /// a recycled pid looks like from the inside, without having to wait for the kernel to recycle
    /// one — the pid is real and alive, and only the start time gives it away.
    #[test]
    fn a_recycled_pid_is_not_the_process_that_was_recorded() {
        let pid = std::process::id();
        let ours = process_start_millis(pid).expect("this platform can say");

        // A day earlier: alive, right number, wrong incarnation.
        assert!(!pid_alive_as(pid, ours - 86_400_000));
        // And a day later, which is the case that actually bit — the browser tab that took the
        // number over long after the run that recorded it had finished.
        assert!(!pid_alive_as(pid, ours + 86_400_000));
    }

    /// A pid nobody is using has no start time and cannot be confirmed as anything.
    #[test]
    fn a_dead_pid_has_no_start_time() {
        let mut cmd = Command::new(if cfg!(windows) { "cmd" } else { "true" });
        if cfg!(windows) {
            cmd.args(["/C", "exit"]);
        }
        let mut child = cmd.spawn().expect("spawning a trivial child");
        let pid = child.id();
        let started = process_start_millis(pid);
        child.wait().expect("reaping the child");

        assert_eq!(
            process_start_millis(pid),
            None,
            "a reaped child has no start"
        );
        // Even holding the start time it really had while it lived, it is not alive now.
        if let Some(started) = started {
            assert!(!pid_alive_as(pid, started));
        }
    }

    /// A child's start time is its own, and lands inside the window we watched it spawn in — the
    /// property that lets a spawn record a token it can check later.
    #[test]
    fn a_child_starts_when_it_was_spawned() {
        let before = u64::try_from(
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .expect("a clock after 1970")
                .as_millis(),
        )
        .expect("a clock inside the next half-billion years");

        let mut cmd = Command::new(if cfg!(windows) { "cmd" } else { "sleep" });
        if cfg!(windows) {
            cmd.args(["/C", "timeout", "/T", "2"]);
        } else {
            cmd.arg("2");
        }
        let mut child = cmd.spawn().expect("spawning a sleeper");
        let pid = child.id();
        let started = process_start_millis(pid).expect("a live child has a start time");

        // Generous either way: this only has to prove the reading is of *this* spawn rather than
        // of some unrelated instant, and CI machines stall.
        assert!(
            started + 60_000 >= before,
            "child start {started} is not from before the spawn at {before}"
        );
        assert!(pid_alive_as(pid, started), "the child is itself");

        let _ = child.kill();
        let _ = child.wait();
    }

    /// Pid 0 is corrupt input here too, and must not come back with a plausible-looking answer.
    #[test]
    fn pid_zero_has_no_start_time() {
        assert_eq!(process_start_millis(0), None);
        assert!(!pid_alive_as(0, 1));
    }

    /// A wrong answer for any of these is not a missed kill but a `SIGKILL` for the caller's own
    /// process group, for everything launchd or init has adopted, or for the caller.
    #[test]
    fn the_pids_that_are_never_a_child_are_never_a_target() {
        assert!(!may_kill(0));
        assert!(!may_kill(1));
        assert!(!may_kill(std::process::id()));
    }

    /// The walk follows parent links down from the root and goes nowhere else. The launcher above
    /// it, the tree beside it and the orphans under pid 1 are all in the table, and none of them
    /// comes back.
    #[cfg(unix)]
    #[test]
    fn a_tree_is_the_root_and_its_descendants_parents_first() {
        let table = [
            "    1     0     1 launchd",
            "  100     1   100 adi-app",
            "  200   100   100 sh",
            "  201   200   100 sh",
            "  300   201   100 node",
            "  202   200   100 tee",
            "  400   100   100 sh",
            "  401   400   100 Google Chrome He",
            "  500     1   100 sleep",
        ]
        .join("\n");
        assert_eq!(tree(200, &table), [200, 201, 202, 300]);
        assert_eq!(tree(400, &table), [400, 401]);
        assert_eq!(
            tree(999, &table),
            [999],
            "a root the table never listed still gets its own signal"
        );
    }

    /// A detached process is left alone with everything it runs. `timeout` leads a group as well,
    /// but not to get away, so the walk goes on through it: to the command it runs, and no further
    /// than a process that was detached under that one.
    #[cfg(unix)]
    #[test]
    fn a_tree_ends_where_a_process_was_detached_but_not_at_a_timeout() {
        let table = [
            "  100     1   100 adi-app",
            "  200   100   100 sh",
            "  201   200   100 adi-mono",
            "  300   201   300 claude",
            "  301   300   300 node",
            "  202   200   202 gtimeout        ",
            "  302   202   202 cargo",
            "  203   200   203 timeout",
            "  303   203   203 adi-mono",
            "  403   303   403 codex",
        ]
        .join("\n");
        assert_eq!(tree(200, &table), [200, 201, 202, 203, 302, 303]);
        assert_eq!(
            tree(300, &table),
            [300, 301],
            "the group is compared with the parent's, so a root that leads one is still a tree"
        );
    }

    /// A table that cannot be trusted adds nothing to the root: a loop ends where it started, and
    /// a listing in another shape is not mined for the numbers it happens to hold.
    #[cfg(unix)]
    #[test]
    fn a_table_that_loops_or_is_the_wrong_shape_is_not_followed() {
        assert_eq!(tree(10, "10 11 9 sh\n11 10 9 sh\n"), [10, 11]);
        assert_eq!(tree(10, ""), [10]);
        // What `ps -f` prints: uid, pid, ppid and the rest. Read as `pid ppid pgid`, its columns
        // make whichever process holds pid 501 a child of the sleeper.
        assert_eq!(
            tree(77, "  UID   PID  PPID CMD\n  501    77     1 sleep 60\n"),
            [77]
        );
        assert_eq!(tree(77, "77 1 77 sh\n78 ? 77 sh\n79 77\n80\n"), [77]);
    }

    /// The case this exists for, and one level past it: a shell whose child is a shell that forked
    /// a sleeper. Killing the first shell alone leaves the other two running under pid 1, and a
    /// walk that stopped at the root's own children would still leave the sleeper.
    ///
    /// All three share the first shell's stdout, so the pipe reaches end-of-file only once every
    /// one of them is gone. Reading to that point is therefore the wait for the whole tree to die,
    /// with no pid polled that might by then be somebody else's. A walk that missed the sleeper
    /// fails on the clock instead, because the sleeper would hold the pipe for its full minute.
    #[cfg(unix)]
    #[test]
    fn killing_a_tree_reaches_what_its_children_forked() {
        use std::io::{BufRead as _, Read as _};

        let mut shell = Command::new("sh")
            .args(["-c", "sh -c 'sleep 60 & echo forked; wait' & wait"])
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::piped())
            .spawn()
            .expect("spawning a shell");
        let mut stdout = std::io::BufReader::new(shell.stdout.take().expect("a piped stdout"));
        let mut line = String::new();
        stdout
            .read_line(&mut line)
            .expect("the inner shell says when it has forked");
        assert_eq!(line, "forked\n");

        let began = std::time::Instant::now();
        kill_tree(shell.id());
        shell.wait().expect("reaping the shell");
        stdout
            .read_to_end(&mut Vec::new())
            .expect("reading to the end of the pipe");
        assert!(
            began.elapsed() < std::time::Duration::from_secs(30),
            "the sleeper was left holding the pipe: {:?}",
            began.elapsed()
        );
    }

    /// Whether a `cat` is still there to send `line` back through these pipes. The end of its
    /// output says that nobody holds it any more, so neither answer is a matter of waiting.
    #[cfg(unix)]
    fn echoes(
        input: &mut std::process::ChildStdin,
        output: &mut std::io::BufReader<std::process::ChildStdout>,
        line: &str,
    ) -> bool {
        use std::io::{BufRead as _, Write as _};

        let _ = writeln!(input, "{line}");
        // `ends_with`, because the test harness of a launcher that is this binary writes to the
        // same pipe, and not always a whole line.
        std::iter::from_fn(|| {
            let mut read = String::new();
            matches!(output.read_line(&mut read), Ok(1..)).then_some(read)
        })
        .any(|read| read.trim_end().ends_with(line))
    }

    /// The other half of [`detach_process_group`]'s promise. `adi-mono agents run --wait` starts a
    /// run this way and stays to wait for it, and the shell it was typed in can run out of time.
    ///
    /// The launcher is this same test, started again, and what it detaches is a `cat` between the
    /// two pipes this one holds. A line that comes back was sent back by a process that is alive.
    #[cfg(unix)]
    #[test]
    fn killing_a_tree_spares_what_was_detached_in_it() {
        use std::process::Stdio;

        const LAUNCHER: &str = "ADI_OSEXT_TEST_LAUNCHER";
        if std::env::var_os(LAUNCHER).is_some() {
            let mut cat = detach_process_group(&mut Command::new("cat"))
                .spawn()
                .expect("spawning a detached child");
            let _ = cat.wait();
            return;
        }

        let mut launcher = Command::new(std::env::current_exe().expect("this binary"))
            .args([
                "--exact",
                "tests::killing_a_tree_spares_what_was_detached_in_it",
            ])
            .env(LAUNCHER, "1")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .expect("the test starts again");
        let mut input = launcher.stdin.take().expect("a piped stdin");
        let mut output = std::io::BufReader::new(launcher.stdout.take().expect("a piped stdout"));
        assert!(echoes(&mut input, &mut output, "started"));

        kill_tree(launcher.id());
        launcher.wait().expect("reaping the launcher");
        assert!(
            echoes(&mut input, &mut output, "still here"),
            "the detached child was killed along with its launcher"
        );
    }

    /// `timeout` against the real `ps`, because how it is listed is not this crate's to decide.
    /// Its own deadline is far off, so spared, it would keep what it runs going long past the kill.
    #[cfg(unix)]
    #[test]
    fn killing_a_tree_does_not_spare_what_runs_under_a_timeout() {
        use std::process::Stdio;

        // It comes with coreutils, which macOS does not.
        if Command::new("timeout")
            .arg("--version")
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .is_err()
        {
            return;
        }
        let mut shell = Command::new("sh")
            .args(["-c", "timeout 60 cat; :"])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .expect("spawning a shell");
        let mut input = shell.stdin.take().expect("a piped stdin");
        let mut output = std::io::BufReader::new(shell.stdout.take().expect("a piped stdout"));
        assert!(echoes(&mut input, &mut output, "started"));

        kill_tree(shell.id());
        shell.wait().expect("reaping the shell");
        assert!(
            !echoes(&mut input, &mut output, "still here"),
            "the command under `timeout` outlived the shell that ran it"
        );
    }

    /// The case this exists for — a service launchd starts with 256 descriptors comes up with the
    /// ceiling — and its inverse: a limit already past the ceiling is somebody's decision, and
    /// stays where they put it.
    ///
    /// Both starting points are set here rather than taken from the environment, because a
    /// developer shell usually sits far above the ceiling and would leave the raise unexercised.
    /// And it is one test that puts the limit back, not two: the limit belongs to the whole
    /// process and the harness runs this file's tests on parallel threads, so a second test
    /// moving it would be asserting on this one's writes.
    #[cfg(any(
        target_os = "macos",
        all(
            target_os = "linux",
            target_pointer_width = "64",
            any(target_arch = "x86_64", target_arch = "aarch64")
        )
    ))]
    #[test]
    fn raising_the_fd_limit_lifts_a_low_soft_limit_and_lowers_nothing() {
        let [ambient, hard] = nofile::get().expect("this platform reports its descriptor limit");
        let wanted = hard.min(FD_LIMIT_CEILING);

        assert!(
            nofile::set([hard.min(256), hard]),
            "a soft limit can always be lowered"
        );
        assert_eq!(raise_fd_limit(), Some(wanted));
        assert_eq!(
            nofile::get(),
            Some([wanted, hard]),
            "raised to the ceiling, and the hard limit is not ours to move"
        );

        // A kernel that will not hold a soft limit above the ceiling (an old macOS, whose
        // per-process maximum was the ceiling) has nothing here to lower.
        let above = hard.min(FD_LIMIT_CEILING + 1);
        if nofile::set([above, hard]) {
            assert_eq!(raise_fd_limit(), Some(above));
            assert_eq!(nofile::get(), Some([above, hard]));
        }

        nofile::set([ambient, hard]);
    }
}
