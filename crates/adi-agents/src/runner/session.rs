//! The session as a runner sees it: an identity, whether it has run before, a private scratch slot,
//! and somewhere to put output.
//!
//! This is a **borrowed view over the store**, not an object with a life of its own. It must own no
//! cached state — the CLI, the daemon, and triggers all launch runs independently (see
//! [`crate::run`]'s note on why PID files exist), so anything held in memory here would be a second
//! truth that another process can invalidate between two calls.

use std::path::Path;

use crate::error::Result;

pub trait Session {
    /// This session's id — durable, and the key everything else about it is filed under.
    fn id(&self) -> &str;

    fn agent(&self) -> &str;

    /// Whether a turn has been started here, even one whose engine then could not be.
    ///
    /// This tells a session whose child is gone from one that never had any. It does not say that
    /// there is an engine session to resume: a runner knows that from what it recorded in its
    /// [state slot](Self::state), which is what keeps "start" and "resume" the same verb.
    fn has_started(&self) -> bool;

    /// The runner's own scratch space for this session — runner-written, store-opaque, and never
    /// interpreted by anything but the runner that wrote it.
    ///
    /// A local-process runner keeps its pid here; a pty runner its session name; a runner whose
    /// engine lives behind an API keeps nothing at all, because the session id is already the key it
    /// needs. That last case is the whole reason this is a slot rather than a typed handle threaded
    /// through every method.
    fn state(&self) -> Option<serde_json::Value>;

    /// Replace the runner's scratch space.
    ///
    /// Inside a [`send`](super::Runner::send) this also says that the engine is up, and from here
    /// on [`is_alive`](super::Runner::is_alive) alone decides whether the run is over. So a send
    /// writes once it has something to be found alive by, and not before.
    ///
    /// # Errors
    /// Returns store write errors.
    fn set_state(&self, value: serde_json::Value) -> Result<()>;

    /// An owned handle onto the same scratch space, for a runner that has to write into it after
    /// this view is gone.
    ///
    /// A detached runner reaps its child on a thread, and the moment that child exits is the moment
    /// the pid in the slot stops meaning anything — a number the kernel is now free to hand to
    /// somebody else. The view itself cannot go with the thread: it is a borrow, deliberately (see
    /// the module docs). This is the `Send` half of it.
    ///
    /// `None` from a session with nowhere durable to write — a pane, a test double — which is why
    /// this defaults rather than being another method every implementor has to answer.
    fn state_writer(&self) -> Option<Box<dyn StateWriter>> {
        None
    }

    /// Where this session's raw output goes.
    ///
    /// A real path, not a sink object: a spawned child needs a file descriptor to redirect stdout
    /// and stderr into, and no amount of storage abstraction changes that. A store that keeps its
    /// records elsewhere still has to spool through a local file here.
    fn log_path(&self) -> &Path;
}

/// The state slot on its own, owned and sendable — [`Session::state_writer`]'s return.
///
/// Read-and-write rather than write-only: everything that reaches for this is correcting a slot
/// after the fact, and a blind overwrite from a thread that has been asleep since the child was
/// spawned would clobber whatever a newer turn has since put there. Read, check it is still yours,
/// then write.
pub trait StateWriter: Send {
    /// The slot's contents right now, read fresh.
    fn state(&self) -> Option<serde_json::Value>;

    /// Replace the slot.
    ///
    /// # Errors
    /// Returns store write errors, including the session having been deleted meanwhile.
    fn set_state(&self, value: serde_json::Value) -> Result<()>;

    /// Replace the slot only if it still contains the value just read.
    ///
    /// A reaper uses this after checking that the recorded child is its own. Keeping the comparison
    /// and write in one store operation prevents a newer turn from landing between those two steps
    /// and then being overwritten by the older turn's reaper.
    ///
    /// Returns `false` when another writer has changed or removed the slot meanwhile.
    ///
    /// # Errors
    /// Returns store write errors.
    fn compare_and_set_state(
        &self,
        _expected: &serde_json::Value,
        _value: serde_json::Value,
    ) -> Result<bool> {
        // A third-party session store that has not supplied an atomic primitive must fail closed:
        // leaving a stale child record is harmless (liveness verifies it), while a best-effort
        // read/write fallback could erase a newer live child's state.
        Ok(false)
    }
}
