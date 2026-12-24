//! A small atomic-write helper, kept local so this crate stays dependency-free (it mirrors
//! `adi_config`'s helper rather than depending on it).

use std::io;
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};

/// Write `bytes` to `path` atomically: create any missing parents, write a temp file of this
/// call's own, then rename it into place so a concurrent reader never observes a half-written
/// file. When that fails, the temp file is removed: no later write takes its name, so nothing
/// else would.
pub(crate) fn atomic_write(path: &Path, bytes: &[u8]) -> io::Result<()> {
    static NEXT: AtomicU64 = AtomicU64::new(0);

    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }

    // The counter is for two threads of one process: in a shared temp file the second truncates
    // what the first is about to rename into place, and then finds nothing left to rename. The
    // `fs` keeps clear of `adi_config`, which names its temp files by pid and a counter too, and
    // saves files that the store browser edits through this crate.
    let file_name = path
        .file_name()
        .map_or_else(|| "file".to_string(), |n| n.to_string_lossy().into_owned());
    let tmp = path.with_file_name(format!(
        "{file_name}.{}.fs{}.tmp",
        std::process::id(),
        NEXT.fetch_add(1, Ordering::Relaxed)
    ));

    let written = std::fs::write(&tmp, bytes).and_then(|()| std::fs::rename(&tmp, path));
    if written.is_err() {
        let _ = std::fs::remove_file(&tmp);
    }
    written
}
