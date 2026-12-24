//! Small filesystem helpers shared by the config-file and raw-store code.
//!
//! # The store is private
//!
//! Everything under `~/.adi/mono` belongs to one person, and some of it is worth exactly as much
//! as the machine: `mesh/identity.key` is the node's long-term iroh secret, and
//! `mesh/invites.toml` plus `mesh/ticket` are together a *complete* invite — a live single-use
//! nonce and the address to dial it at, which is what the join handshake accepts from a key no
//! registry has ever seen. Until this module set a mode, all of it landed at whatever the umask
//! said, which is `0644`/`0755` on a stock macOS account — and macOS puts every local account in
//! `staff`, so a second account on the machine could read all of it. Backups, Time Machine and
//! any sync of the store carried the same bytes.
//!
//! So writes here are private by construction:
//!
//! * [`atomic_write`] creates its temp file `0600` **at creation**, with `OpenOptions::mode`, and
//!   only then renames. Not a `chmod` after the write and certainly not one after the rename:
//!   either would leave a window in which the finished bytes are readable, and the whole point of
//!   the temp-file dance is that no such window exists. [`create_new`], for a file that must never
//!   replace another, does the same.
//! * [`harden_dir`] leaves a directory `0700`, and [`harden_existing`] repairs a file that was
//!   written before any of this — which is what stops it being fixed for new installs only. Every
//!   store already on disk has an `identity.key` at `0644` and nothing rewrites it.
//!
//! # Repairing what is already there, without walking the store
//!
//! [`harden_existing`] is called on the files this crate *reads*, not by a sweep of the tree. The
//! store is not only config: `projects/` and `dashboards/` on a working machine are 18 GB and
//! 50 GB of checked-out code, and a recursive `chmod` over that would be both slow and wrong — it
//! would strip the executable bit off every script it passed. Hardening what we touch reaches
//! exactly the files this crate owns, the first time anything opens them, and reaches nothing
//! else.
//!
//! That is also why the repair keeps the owner's bits and drops only group and other
//! (`mode & 0o700`): `0644` becomes `0600`, and a `0755` tool script becomes `0700` — still
//! executable, which it would not be if the repair forced `0600` the way a fresh write does.
//!
//! # What is deliberately not private
//!
//! Two files in the store cross a privilege boundary and are published on purpose:
//! `ports/registry.json` and `hive/status.json` are written by the **root** front door and read by
//! per-user tools, so they are `0644`. Neither is written through this module — each has its own
//! writer that sets the mode explicitly (`adi-ports-manager`'s `Registry::save`, `adi-osext`'s
//! `write_status_file`) — so there is nothing here to exempt, and no `write_public` sibling is
//! needed. If one is ever wanted, that is the shape: opt out by name, with the private path
//! staying the default.
//!
//! All of this is `#[cfg(unix)]`. Windows has no POSIX mode, and the store already sits under the
//! per-user profile directory.

use std::io::{self, Write as _};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

/// Write `bytes` to `path` atomically: create parents, write a temp file of this call's own,
/// then rename it into place so a reader never observes a half-written file. When that fails,
/// the temp file is removed: no later write takes its name, so nothing else would.
///
/// The result is `0600`, and it is `0600` from the moment the temp file exists — see this
/// module's header.
pub(crate) fn atomic_write(path: &Path, bytes: &[u8]) -> io::Result<()> {
    ensure_parent(path)?;
    let tmp = temp_path(path);
    let written = write_private(&tmp, bytes).and_then(|()| std::fs::rename(&tmp, path));
    if written.is_err() {
        let _ = std::fs::remove_file(&tmp);
    }
    written
}

/// Create `path` with `bytes` in it, private like every write here. When something has that name
/// already, it is left as it is and the answer is `Ok(false)`: of any number of callers at once,
/// in this process or another, one is told `true`, and the others can read what that one wrote.
pub(crate) fn create_new(path: &Path, bytes: &[u8]) -> io::Result<bool> {
    ensure_parent(path)?;
    publish_new(path, bytes, |tmp, path| std::fs::hard_link(tmp, path))
}

/// [`create_new`], once the directory is there.
///
/// The name is a hard link to a finished temp file, so it never exists without its contents. A
/// rename would not do: it replaces a file that is there. Nor would writing under the name itself:
/// a process that dies before the write leaves an empty file, and nobody can create it again.
///
/// `hard_link` is [`std::fs::hard_link`], a parameter only so a test can be the filesystem that
/// has none.
fn publish_new(
    path: &Path,
    bytes: &[u8],
    hard_link: impl FnOnce(&Path, &Path) -> io::Result<()>,
) -> io::Result<bool> {
    let tmp = write_temp(bytes, || temp_path(path))?;
    let linked = hard_link(&tmp, path);
    let _ = std::fs::remove_file(&tmp);
    let created = match linked {
        Ok(()) => true,
        Err(e) if e.kind() == io::ErrorKind::AlreadyExists => false,
        // No hard links here, as on exFAT and many network shares. Systems differ in how they say
        // so and std has no `ErrorKind` for most of it, so every other error counts; a real one
        // comes back from this create. It is as exclusive as the link, but the name is there
        // before the contents are.
        Err(_) => write_new(path, |file| file.write_all(bytes))?,
    };
    if !created {
        wait_until_filled(path);
    }
    Ok(created)
}

/// Give whoever has just created `path` in place, for want of hard links, the time to fill it. On
/// exFAT under macOS that takes long enough for others to find the file empty nearly every time.
/// Whether there are hard links cannot be told from the answer to one: a taken name is
/// `AlreadyExists` either way.
///
/// A second at most, because a creator that died before its write never fills it.
fn wait_until_filled(path: &Path) {
    for _ in 0..200 {
        if std::fs::metadata(path).map_or(true, |file| file.len() > 0) {
            return;
        }
        std::thread::sleep(Duration::from_millis(5));
    }
}

/// Write `bytes` to a new file under the first of `names` that is free, and return that name.
///
/// A taken one is not this call's, although it is made from this process's pid: a process that
/// died had the same pid, or one in another container on the same store has it now. To link that
/// file would be to publish its bytes.
fn write_temp(bytes: &[u8], mut names: impl FnMut() -> PathBuf) -> io::Result<PathBuf> {
    loop {
        let tmp = names();
        if write_new(&tmp, |file| file.write_all(bytes))? {
            return Ok(tmp);
        }
    }
}

/// Create `path`, private from the instant it exists, and have `write` fill it; `Ok(false)` when
/// the name is taken. The file is removed again if anything fails.
///
/// It is synced, which [`write_private`] deliberately is not. A power loss could otherwise leave it
/// empty for good, and the price is paid once in the life of a file, not on every save.
///
/// `write` is a parameter only so a test can be the disk that is full.
fn write_new(
    path: &Path,
    write: impl FnOnce(&mut std::fs::File) -> io::Result<()>,
) -> io::Result<bool> {
    let mut file = match private_options().create_new(true).open(path) {
        Err(e) if e.kind() == io::ErrorKind::AlreadyExists => return Ok(false),
        opened => opened?,
    };
    let written = write(&mut file).and_then(|()| match file.sync_all() {
        // `ENOTSUP`, what macOS answers to a full sync on an SMB share. std has no `ErrorKind`
        // for it, and such a share can hold the file all the same.
        Err(e) if cfg!(target_os = "macos") && e.raw_os_error() == Some(45) => Ok(()),
        synced => synced,
    });
    if written.is_err() {
        let _ = std::fs::remove_file(path);
    }
    written.map(|()| true)
}

/// Create the directory `path` goes into if it is missing, and leave it owner-only.
fn ensure_parent(path: &Path) -> io::Result<()> {
    if let Some(parent) = path.parent() {
        // The other path that brings store directories into existence, so it carries the
        // same guarantee as `Module::ensure_dir`: a write can be the very first thing that
        // creates the store, and it should not leave it indexable.
        crate::layout::ensure_root_not_indexed();
        std::fs::create_dir_all(parent)?;
        harden_dir(parent);
    }
    Ok(())
}

/// Where one write of `path` puts its bytes before they get that name.
///
/// Different on every call, because the pid alone does not tell apart two threads of one process,
/// and adi-app saves from many. In a shared temp file the second truncates what the first is about
/// to rename into place, and then finds nothing left to rename: its save fails, and the file can
/// hold a mix of the two until the next save.
fn temp_path(path: &Path) -> PathBuf {
    static NEXT: AtomicU64 = AtomicU64::new(0);

    let file_name = path.file_name().map_or_else(
        || "config".to_string(),
        |n| n.to_string_lossy().into_owned(),
    );
    path.with_file_name(format!(
        "{file_name}.{}.{}.tmp",
        std::process::id(),
        NEXT.fetch_add(1, Ordering::Relaxed)
    ))
}

/// Write `bytes` to `path`, owner-only from the instant the file exists.
///
/// The mode is passed to `open(2)`, not applied afterwards: a `chmod` after the write is a window,
/// however short, in which the bytes are readable by everyone. An existing file is truncated and
/// keeps whatever mode it already had, which is why [`atomic_write`] always writes a *fresh* temp
/// name rather than reusing one.
pub(crate) fn write_private(path: &Path, bytes: &[u8]) -> io::Result<()> {
    // `write_all`, and deliberately no `sync_all`: this replaces a `std::fs::write`, and adding an
    // fsync to every write in the store would be a durability change smuggled in under a
    // permissions one — paid on every task, manifest and run record the app saves.
    private_options()
        .create(true)
        .truncate(true)
        .open(path)?
        .write_all(bytes)
}

/// Options to write a file that is owner-only from the instant they create it.
fn private_options() -> std::fs::OpenOptions {
    let mut options = std::fs::OpenOptions::new();
    options.write(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt as _;
        options.mode(0o600);
    }
    options
}

/// Leave a directory owner-only (`0700`). Best-effort: a directory somebody else owns — the root
/// front door writes into `hive/` — is not ours to change, and failing the caller's write over it
/// would be worse than leaving the mode alone.
pub(crate) fn harden_dir(path: &Path) {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt as _;
        let Ok(meta) = std::fs::metadata(path) else {
            return;
        };
        let mode = meta.permissions().mode();
        if mode & 0o077 != 0 {
            let _ = std::fs::set_permissions(path, std::fs::Permissions::from_mode(mode & 0o700));
        }
    }
    #[cfg(not(unix))]
    let _ = path;
}

/// Take group and other access away from a file that predates this module, keeping the owner's own
/// bits — so an executable stays executable (see this module's header).
///
/// Best-effort and silent, for the same reason as [`harden_dir`]: it runs on the read path, and a
/// file we may read but not chmod must still be readable.
pub(crate) fn harden_existing(path: &Path) {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt as _;
        let Ok(meta) = std::fs::metadata(path) else {
            return;
        };
        if !meta.is_file() {
            return;
        }
        let mode = meta.permissions().mode();
        if mode & 0o077 != 0 {
            let _ = std::fs::set_permissions(path, std::fs::Permissions::from_mode(mode & 0o700));
        }
    }
    #[cfg(not(unix))]
    let _ = path;
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt as _;

    fn scratch(tag: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "adi-config-fsutil-{tag}-{}-{:?}",
            std::process::id(),
            std::thread::current().id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("scratch");
        dir
    }

    fn mode(path: &Path) -> u32 {
        std::fs::metadata(path)
            .expect("metadata")
            .permissions()
            .mode()
            & 0o7777
    }

    fn names_in(dir: &Path) -> Vec<String> {
        std::fs::read_dir(dir)
            .expect("read dir")
            .map(|entry| entry.expect("entry").file_name().display().to_string())
            .collect()
    }

    #[test]
    fn a_written_config_file_is_owner_only() {
        let dir = scratch("write");
        let path = dir.join("identity.key");
        atomic_write(&path, b"secret").expect("write");
        assert_eq!(mode(&path), 0o600);
        // …and so is the directory it was written into.
        assert_eq!(mode(&dir), 0o700);
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn a_write_creates_missing_parents_owner_only() {
        let dir = scratch("parents");
        let path = dir.join("mesh/invites.toml");
        atomic_write(&path, b"[invites]\n").expect("write");
        assert_eq!(mode(&path), 0o600);
        assert_eq!(mode(&dir.join("mesh")), 0o700);
        std::fs::remove_dir_all(&dir).ok();
    }

    /// The mode is set on the temp file *before* the rename, so the finished bytes are never
    /// group-readable for even an instant. Asserted on the temp-file writer itself, since the
    /// temp file `atomic_write` makes is gone by the time it returns.
    #[test]
    fn the_temp_file_is_owner_only_from_the_moment_it_exists() {
        let dir = scratch("tmp");
        let tmp = dir.join("registry.json.1234.tmp");
        write_private(&tmp, b"{}").expect("write");
        assert_eq!(
            mode(&tmp),
            0o600,
            "0o{:o} — group could read the temp file",
            mode(&tmp)
        );
        std::fs::remove_dir_all(&dir).ok();
    }

    /// What adi-app does whenever two of its threads save the same file.
    #[test]
    fn threads_saving_one_file_at_once_all_succeed_and_only_whole_saves_are_read() {
        let dir = scratch("threads");
        let path = dir.join("fleet.toml");
        // Each a letter and a length of its own, so that any mix of two saves shows.
        let saves: Vec<Vec<u8>> = (0..8)
            .map(|n| vec![b'a' + n; 10_000 + 1_000 * usize::from(n)])
            .collect();
        atomic_write(&path, &saves[0]).expect("first save");

        std::thread::scope(|scope| {
            let writers: Vec<_> = saves
                .iter()
                .map(|save| {
                    scope.spawn(|| {
                        for _ in 0..300 {
                            atomic_write(&path, save).expect("save");
                        }
                    })
                })
                .collect();
            while writers.iter().any(|writer| !writer.is_finished()) {
                let read = std::fs::read(&path).expect("read");
                assert!(
                    saves.contains(&read),
                    "read {} bytes that are not one whole save",
                    read.len()
                );
            }
        });
        assert_eq!(
            names_in(&dir),
            ["fleet.toml"],
            "a temp file was left behind"
        );
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn a_save_that_fails_leaves_no_temp_file() {
        let dir = scratch("failed");
        let taken = dir.join("taken");
        std::fs::create_dir(&taken).expect("mkdir");
        atomic_write(&taken, b"x").expect_err("a file cannot replace a directory");
        assert_eq!(names_in(&dir), ["taken"], "a temp file was left behind");
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn a_created_file_is_owner_only_and_leaves_no_temp_file() {
        let dir = scratch("create");
        let path = dir.join("mesh/identity.key");
        assert!(create_new(&path, b"secret").expect("create"));
        assert_eq!(mode(&path), 0o600);
        assert_eq!(mode(&dir.join("mesh")), 0o700);
        assert_eq!(names_in(&dir.join("mesh")), ["identity.key"]);
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn a_new_file_is_owner_only_before_anything_is_written_to_it() {
        let dir = scratch("create-mode");
        write_new(&dir.join("identity.key"), |file| {
            assert_eq!(file.metadata()?.permissions().mode() & 0o7777, 0o600);
            Ok(())
        })
        .expect("create");
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn of_threads_creating_one_file_at_once_only_one_is_told_it_did() {
        const CREATORS: u8 = 8;
        const ROUNDS: usize = 10;
        let dir = scratch("create-race");
        for round in 0..ROUNDS {
            let path = dir.join(format!("{round}.key"));
            let start = std::sync::Barrier::new(usize::from(CREATORS));
            let told: Vec<bool> = std::thread::scope(|scope| {
                let creators: Vec<_> = (0..CREATORS)
                    .map(|n| {
                        let (path, start) = (&path, &start);
                        scope.spawn(move || {
                            start.wait();
                            create_new(path, &[n; 32]).expect("create")
                        })
                    })
                    .collect();
                creators
                    .into_iter()
                    .map(|creator| creator.join().expect("creator"))
                    .collect()
            });
            let first: Vec<u8> = (0..CREATORS).filter(|&n| told[usize::from(n)]).collect();
            assert_eq!(first.len(), 1, "round {round}: told true: {first:?}");
            assert_eq!(std::fs::read(&path).expect("read"), [first[0]; 32]);
        }
        assert_eq!(names_in(&dir).len(), ROUNDS, "a temp file was left behind");
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn a_filesystem_without_hard_links_still_creates_a_file_only_once() {
        let dir = scratch("no-links");
        let path = dir.join("identity.key");
        let no_links = |_: &Path, _: &Path| Err(io::ErrorKind::Unsupported.into());
        assert!(publish_new(&path, b"first", no_links).expect("create"));
        assert!(!publish_new(&path, b"second", no_links).expect("create again"));
        assert_eq!(std::fs::read(&path).expect("read"), b"first");
        assert_eq!(mode(&path), 0o600);
        assert_eq!(names_in(&dir), ["identity.key"]);
        std::fs::remove_dir_all(&dir).ok();
    }

    /// A filesystem without hard links answers `AlreadyExists` when the name was taken before the
    /// link was tried, and that it has none when the name was free. `hard_link` is where the test
    /// has another creator take the name, and fill the file only later.
    #[test]
    fn a_file_that_somebody_else_is_still_filling_is_awaited() {
        let dir = scratch("no-links-await");
        for answer in [io::ErrorKind::AlreadyExists, io::ErrorKind::Unsupported] {
            for round in 0..10 {
                let path = dir.join(format!("{answer:?}-{round}.key"));
                let read = std::thread::scope(|scope| {
                    let created = publish_new(&path, b"second", |_, path| {
                        let mut first = std::fs::File::create_new(path)?;
                        scope.spawn(move || first.write_all(b"first").expect("write"));
                        Err(answer.into())
                    });
                    assert!(!created.expect("create"));
                    std::fs::read(&path).expect("read")
                });
                assert_eq!(read, b"first", "{answer:?}, round {round}");
            }
        }
        std::fs::remove_dir_all(&dir).ok();
    }

    /// Whoever finds an empty key file can neither use it nor create it again.
    #[test]
    fn a_new_file_that_cannot_be_finished_is_removed() {
        let dir = scratch("create-full");
        let error = write_new(&dir.join("identity.key"), |file| {
            file.write_all(b"half a k")?;
            Err(io::ErrorKind::StorageFull.into())
        })
        .expect_err("the disk is full");
        assert_eq!(error.kind(), io::ErrorKind::StorageFull);
        assert!(names_in(&dir).is_empty(), "an unfinished file was left");
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn a_temp_file_that_is_somebody_elses_is_passed_over() {
        let dir = scratch("create-leftover");
        let (theirs, free) = (dir.join("theirs.tmp"), dir.join("free.tmp"));
        std::fs::write(&theirs, b"theirs").expect("write");
        let mut names = [theirs.clone(), free.clone()].into_iter();
        let ours = write_temp(b"ours", || names.next().expect("a free name")).expect("write");
        assert_eq!(ours, free);
        assert_eq!(std::fs::read(&free).expect("read"), b"ours");
        assert_eq!(std::fs::read(&theirs).expect("read"), b"theirs");
        std::fs::remove_dir_all(&dir).ok();
    }

    /// The repair path: a file written before any of this, fixed the next time it is touched.
    #[test]
    fn an_old_world_readable_file_is_repaired_without_losing_its_owner_bits() {
        let dir = scratch("repair");
        let key = dir.join("identity.key");
        std::fs::write(&key, b"old").expect("write");
        std::fs::set_permissions(&key, std::fs::Permissions::from_mode(0o644)).expect("chmod");
        harden_existing(&key);
        assert_eq!(mode(&key), 0o600);

        // A tool script must stay executable — dropping to 0600 would break every agent's shim.
        let script = dir.join("tool.sh");
        std::fs::write(&script, b"#!/bin/sh\n").expect("write");
        std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755)).expect("chmod");
        harden_existing(&script);
        assert_eq!(mode(&script), 0o700, "the owner's execute bit must survive");

        // Already private: left exactly as it is.
        harden_existing(&key);
        assert_eq!(mode(&key), 0o600);
        std::fs::remove_dir_all(&dir).ok();
    }

    /// A directory is repaired the same way, and a missing path is not an error.
    #[test]
    fn hardening_tolerates_what_it_cannot_change() {
        let dir = scratch("tolerate");
        let sub = dir.join("mesh");
        std::fs::create_dir_all(&sub).expect("mkdir");
        std::fs::set_permissions(&sub, std::fs::Permissions::from_mode(0o755)).expect("chmod");
        harden_dir(&sub);
        assert_eq!(mode(&sub), 0o700);

        // Neither call may panic on something that is not there, or on the wrong kind of thing.
        harden_existing(&dir.join("nope"));
        harden_dir(&dir.join("nope"));
        harden_existing(&sub);
        assert_eq!(mode(&sub), 0o700, "a directory is not a file to harden");
        std::fs::remove_dir_all(&dir).ok();
    }
}
