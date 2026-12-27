//! A cross-platform interactive terminal-session manager: the in-process replacement for the
//! external tmux server that agent runs and workspace terminals used to be driven through. Each
//! session spawns a command under a real pseudo-terminal (ConPTY on Windows, a unix pty elsewhere,
//! via `portable-pty`); a reader thread feeds the child's output into a `vt100` screen model, and
//! the visible screen is snapshotted for the live view. Input is written straight to the pty.
//!
//! Sessions live in a process-global registry keyed by name, so — unlike tmux's own server — they
//! last only as long as this process and are visible only to it. A session whose child exits is
//! kept (marked not-running) so its final screen stays capturable until it is stopped or relaunched.

use std::collections::{BTreeMap, BTreeSet};
use std::io::{Read, Write};
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, LazyLock, Mutex, MutexGuard, PoisonError};
use std::thread;

use portable_pty::{CommandBuilder, PtySize, native_pty_system};

const ROWS: u16 = 40;
const COLS: u16 = 120;

#[derive(Debug)]
pub enum Error {
    InvalidKey(String),
    Launch(String),
}
impl std::fmt::Display for Error {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::InvalidKey(k) => write!(f, "invalid key token {k:?}"),
            Self::Launch(m) => write!(f, "{m}"),
        }
    }
}
impl std::error::Error for Error {}

struct Session {
    _master: Box<dyn portable_pty::MasterPty + Send>,
    /// Behind a lock of its own, and shared, so that [`send_keys`] can write with [`SESSIONS`]
    /// released.
    writer: Arc<Mutex<Box<dyn Write + Send>>>,
    killer: Box<dyn portable_pty::ChildKiller + Send + Sync>,
    parser: Arc<Mutex<vt100::Parser>>,
    alive: Arc<AtomicBool>,
}

static SESSIONS: LazyLock<Mutex<BTreeMap<String, Session>>> =
    LazyLock::new(|| Mutex::new(BTreeMap::new()));

fn lock_sessions() -> MutexGuard<'static, BTreeMap<String, Session>> {
    SESSIONS.lock().unwrap_or_else(PoisonError::into_inner)
}

/// Launch `argv` under a fresh pty as session `name`, in `cwd`, with `env` overlaid on the
/// inherited environment. `strip` names additional inherited variables to remove before `env` is
/// applied, for a caller that holds secrets of its own a child must not see (ADI-MONO-175); every
/// `ADI_*` run-identity variable is removed unconditionally, independent of `strip`, since a pty
/// session has no business inheriting whichever run happened to open it — except the
/// [`adi_config::FLAVOR_ENV_KEYS`] install-configuration allowlist (ADI-MONO-185), which a pty
/// session needs for the same reason a detached one does: nothing re-exports *which install*
/// launched this process per session, so scrubbing it away would address `release` from under a
/// dev install or a relocated store. Caller must ensure no live session of that name exists
/// (check [`is_running`]); a dead session of that name is replaced.
pub fn launch(
    name: &str,
    argv: &[String],
    cwd: &Path,
    env: &[(String, String)],
    strip: &[String],
) -> Result<(), Error> {
    let (program, args) = argv
        .split_first()
        .ok_or_else(|| Error::Launch("empty command".to_string()))?;
    let pair = native_pty_system()
        .openpty(PtySize {
            rows: ROWS,
            cols: COLS,
            pixel_width: 0,
            pixel_height: 0,
        })
        .map_err(|e| Error::Launch(format!("open pty: {e}")))?;
    let mut cmd = CommandBuilder::new(program);
    cmd.args(args);
    cmd.cwd(cwd);
    // `CommandBuilder::new` seeds its own env map from this same ambient environment, so a key
    // read here is still there to remove.
    for (key, _) in std::env::vars() {
        let run_identity =
            key.starts_with("ADI_") && !adi_config::FLAVOR_ENV_KEYS.contains(&key.as_str());
        if run_identity || strip.iter().any(|s| s == &key) {
            cmd.env_remove(&key);
        }
    }
    for (k, v) in env {
        cmd.env(k, v);
    }
    let child = pair
        .slave
        .spawn_command(cmd)
        .map_err(|e| Error::Launch(format!("spawn: {e}")))?;
    drop(pair.slave);
    let reader = pair
        .master
        .try_clone_reader()
        .map_err(|e| Error::Launch(format!("reader: {e}")))?;
    let writer = pair
        .master
        .take_writer()
        .map_err(|e| Error::Launch(format!("writer: {e}")))?;
    let killer = child.clone_killer();
    let parser = Arc::new(Mutex::new(vt100::Parser::new(ROWS, COLS, 0)));
    let alive = Arc::new(AtomicBool::new(true));
    {
        let parser = Arc::clone(&parser);
        let alive = Arc::clone(&alive);
        let mut reader = reader;
        let mut child = child;
        thread::spawn(move || {
            let mut buf = [0u8; 8192];
            loop {
                match reader.read(&mut buf) {
                    Ok(0) | Err(_) => break,
                    Ok(n) => {
                        if let Ok(mut p) = parser.lock() {
                            p.process(&buf[..n]);
                        }
                    }
                }
            }
            let _ = child.wait();
            alive.store(false, Ordering::Relaxed);
        });
    }
    let replaced = lock_sessions().insert(
        name.to_string(),
        Session {
            _master: pair.master,
            writer: Arc::new(Mutex::new(writer)),
            killer,
            parser,
            alive,
        },
    );
    // Dropping a session's writer sends its child an end-of-file, which is a pty write and can
    // block like one; left as the statement's own value, the replaced session would be dropped
    // while the registry was still locked.
    drop(replaced);
    Ok(())
}

#[must_use]
pub fn is_running(name: &str) -> bool {
    lock_sessions()
        .get(name)
        .is_some_and(|s| s.alive.load(Ordering::Relaxed))
}

#[must_use]
pub fn running(prefix: &str) -> BTreeSet<String> {
    lock_sessions()
        .iter()
        .filter(|(n, s)| n.starts_with(prefix) && s.alive.load(Ordering::Relaxed))
        .map(|(n, _)| n.clone())
        .collect()
}

#[must_use]
pub fn capture(name: &str) -> Option<String> {
    let reg = lock_sessions();
    let session = reg.get(name)?;
    let parser = session.parser.lock().ok()?;
    Some(parser.screen().contents().trim_end().to_string())
}

/// Type `text` into session `name`, then press `key`. Either may be empty, and a session that
/// does not exist is not an error: nothing is typed.
///
/// Blocks while the tty's input queue is full, which lasts for as long as the child leaves it
/// unread. A blocked send holds up later sends to the same session and nothing else: every other
/// call here, [`stop`] included, still answers.
///
/// # Errors
/// [`Error::InvalidKey`] when `key` is not a single key token; nothing is typed then.
pub fn send_keys(name: &str, text: &str, key: &str) -> Result<(), Error> {
    let key_bytes = if key.is_empty() {
        Vec::new()
    } else {
        key_to_bytes(key)?
    };
    // The registry is let go before the write, not after: a write that blocks while holding it
    // would park every pty call in the process, including the `stop` that takes the child away.
    let Some(writer) = lock_sessions()
        .get(name)
        .map(|session| Arc::clone(&session.writer))
    else {
        return Ok(());
    };
    // Poison is ignored on purpose: a writer has no state a panicked write could have left
    // half-made, and honouring it would end all typing into the session.
    let mut writer = writer.lock().unwrap_or_else(PoisonError::into_inner);
    if !text.is_empty() {
        let _ = writer.write_all(text.as_bytes());
    }
    if !key_bytes.is_empty() {
        let _ = writer.write_all(&key_bytes);
    }
    let _ = writer.flush();
    Ok(())
}

pub fn stop(name: &str) -> Result<bool, Error> {
    let Some(mut session) = lock_sessions().remove(name) else {
        return Ok(false);
    };
    let was_live = session.alive.load(Ordering::Relaxed);
    let _ = session.killer.kill();
    Ok(was_live)
}

fn key_to_bytes(key: &str) -> Result<Vec<u8>, Error> {
    if let Some(rest) = key.strip_prefix("C-") {
        let mut chars = rest.chars();
        if let (Some(c), None) = (chars.next(), chars.next()) {
            if c.is_ascii_alphabetic() {
                return Ok(vec![(c.to_ascii_uppercase() as u8) & 0x1f]);
            }
        }
    }
    let seq: &[u8] = match key {
        "Enter" => b"\r",
        "Escape" => b"\x1b",
        "Tab" => b"\t",
        "Space" => b" ",
        "BSpace" | "Backspace" => b"\x7f",
        "Up" => b"\x1b[A",
        "Down" => b"\x1b[B",
        "Right" => b"\x1b[C",
        "Left" => b"\x1b[D",
        "Home" => b"\x1b[H",
        "End" => b"\x1b[F",
        "PageUp" => b"\x1b[5~",
        "PageDown" => b"\x1b[6~",
        "Delete" | "DC" => b"\x1b[3~",
        "Insert" | "IC" => b"\x1b[2~",
        "F1" => b"\x1bOP",
        "F2" => b"\x1bOQ",
        "F3" => b"\x1bOR",
        "F4" => b"\x1bOS",
        "F5" => b"\x1b[15~",
        "F6" => b"\x1b[17~",
        "F7" => b"\x1b[18~",
        "F8" => b"\x1b[19~",
        "F9" => b"\x1b[20~",
        "F10" => b"\x1b[21~",
        "F11" => b"\x1b[23~",
        "F12" => b"\x1b[24~",
        other => {
            let mut chars = other.chars();
            if let (Some(_), None) = (chars.next(), chars.next()) {
                return Ok(other.as_bytes().to_vec());
            }
            return Err(Error::InvalidKey(key.to_string()));
        }
    };
    Ok(seq.to_vec())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn key_tokens_encode_to_expected_bytes() {
        assert_eq!(key_to_bytes("Enter").unwrap(), b"\r");
        assert_eq!(key_to_bytes("Up").unwrap(), b"\x1b[A");
        assert_eq!(key_to_bytes("C-c").unwrap(), vec![0x03]);
        assert_eq!(key_to_bytes("a").unwrap(), b"a");
        assert!(matches!(
            key_to_bytes("Enter Escape"),
            Err(Error::InvalidKey(_))
        ));
    }
    #[test]
    fn absent_session_is_inert() {
        assert!(!is_running("adi-pty-test-absent"));
        assert!(capture("adi-pty-test-absent").is_none());
    }

    /// What a write that does not return must leave working. Unix only, because each of these
    /// builds a session around a real pty master.
    #[cfg(unix)]
    mod blocked_writes {
        use super::*;
        use std::sync::mpsc;
        use std::time::Duration;

        /// How long to wait for what happens at once when the code is right, so that a registry
        /// still locked behind a write fails the test instead of hanging it. Only a failing run
        /// spends it.
        const PATIENCE: Duration = Duration::from_secs(10);

        /// A pty master whose child has stopped reading, without the kernel: it stays inside
        /// every `write` until the test hangs up `release`. It stays inside its drop as well,
        /// because portable-pty's writer sends an end-of-file as it goes — a write like any other.
        struct Parked {
            entered: mpsc::Sender<()>,
            release: mpsc::Receiver<()>,
        }

        impl Parked {
            fn park(&self) {
                let _ = self.entered.send(());
                let _ = self.release.recv();
            }
        }

        impl Write for Parked {
            fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
                self.park();
                Ok(buf.len())
            }

            fn flush(&mut self) -> std::io::Result<()> {
                Ok(())
            }
        }

        impl Drop for Parked {
            fn drop(&mut self) {
                // An unwinding test still holds `release` further up its own stack, so parking
                // here would turn its failure into a hang.
                if !thread::panicking() {
                    self.park();
                }
            }
        }

        /// The writer, the end that reports each time it parks, and the end that frees it.
        fn parked() -> (Parked, mpsc::Receiver<()>, mpsc::Sender<()>) {
            let (entered, has_entered) = mpsc::channel();
            let (release, released) = mpsc::channel();
            let writer = Parked {
                entered,
                release: released,
            };
            (writer, has_entered, release)
        }

        #[derive(Debug)]
        struct NoChild;

        impl portable_pty::ChildKiller for NoChild {
            fn kill(&mut self) -> std::io::Result<()> {
                Ok(())
            }

            fn clone_killer(&self) -> Box<dyn portable_pty::ChildKiller + Send + Sync> {
                Box::new(Self)
            }
        }

        /// Registers a live session that has a pty but no child, typing into `writer`.
        fn register(name: &str, writer: Box<dyn Write + Send>) {
            let pair = native_pty_system()
                .openpty(PtySize {
                    rows: ROWS,
                    cols: COLS,
                    pixel_width: 0,
                    pixel_height: 0,
                })
                .expect("open a pty");
            let session = Session {
                _master: pair.master,
                writer: Arc::new(Mutex::new(writer)),
                killer: Box::new(NoChild),
                parser: Arc::new(Mutex::new(vt100::Parser::new(ROWS, COLS, 0))),
                alive: Arc::new(AtomicBool::new(true)),
            };
            SESSIONS.lock().unwrap().insert(name.to_string(), session);
        }

        /// What `probe` returned, or `None` when it has not within [`PATIENCE`].
        fn answer<T: Send + 'static>(probe: impl FnOnce() -> T + Send + 'static) -> Option<T> {
            let (answered, reply) = mpsc::channel();
            thread::spawn(move || {
                let _ = answered.send(probe());
            });
            reply.recv_timeout(PATIENCE).ok()
        }

        #[test]
        fn a_send_blocked_in_its_write_leaves_the_registry_free() {
            const NAME: &str = "adi-pty-test-blocked-send";
            let (writer, has_entered, release) = parked();
            register(NAME, Box::new(writer));

            let sender = thread::spawn(|| send_keys(NAME, "typed", "Enter"));
            has_entered
                .recv_timeout(PATIENCE)
                .expect("the send never reached the writer");

            let seen = answer(|| {
                (
                    is_running(NAME),
                    running(NAME).contains(NAME),
                    capture(NAME).is_some(),
                    is_running("adi-pty-test-absent"),
                    stop(NAME).expect("stop"),
                )
            });
            assert_eq!(
                seen,
                Some((true, true, true, false, true)),
                "the registry stayed locked behind the blocked write",
            );
            assert!(!is_running(NAME));

            drop(release);
            sender.join().expect("the sender").expect("send_keys");
        }

        #[test]
        fn a_replaced_session_is_dropped_outside_the_registry() {
            const NAME: &str = "adi-pty-test-replaced";
            let (writer, has_entered, release) = parked();
            register(NAME, Box::new(writer));

            let launcher = thread::spawn(|| {
                launch(
                    NAME,
                    &["/bin/cat".to_string()],
                    &std::env::temp_dir(),
                    &[],
                    &[],
                )
                .expect("launch");
            });
            has_entered
                .recv_timeout(PATIENCE)
                .expect("the replaced session was never dropped");

            assert_eq!(
                answer(|| is_running(NAME)),
                Some(true),
                "the registry stayed locked while the replaced session was dropped",
            );

            drop(release);
            launcher.join().expect("the launcher");
            assert!(stop(NAME).expect("stop"));
        }

        /// The failure itself, against a real pty: a child that never reads, and a paste of
        /// complete lines far larger than the tty's input queue, so the kernel parks the write.
        /// Echo is how the test knows the write is under way — a line reaches the screen only
        /// once the tty has taken it, and it cannot take them all. macOS only: failing a parked
        /// master write when the slave closes is the kernel's doing, and macOS is where that was
        /// measured.
        #[cfg(target_os = "macos")]
        #[test]
        fn stopping_a_session_releases_a_send_its_child_never_read() {
            const NAME: &str = "adi-pty-test-unread-paste";
            const LINE: &str = "adi-pty unread line\n";
            launch(
                NAME,
                &["/bin/sleep".to_string(), "60".to_string()],
                &std::env::temp_dir(),
                &[],
                &[],
            )
            .expect("launch");

            let (sent, has_sent) = mpsc::channel();
            thread::spawn(move || {
                let _ = sent.send(send_keys(NAME, &LINE.repeat(4096), ""));
            });

            let stopped = answer(|| {
                while !capture(NAME).is_some_and(|screen| screen.contains(LINE.trim_end())) {
                    thread::sleep(Duration::from_millis(10));
                }
                stop(NAME).expect("stop")
            });
            assert_eq!(
                stopped,
                Some(true),
                "the session could not be stopped behind its own blocked write",
            );

            has_sent
                .recv_timeout(PATIENCE)
                .expect("the send outlived its session")
                .expect("send_keys");
        }
    }
}
