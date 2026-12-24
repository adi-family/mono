//! Pinning a workflow run to its file's content, not its path — spec section E: "A run stays
//! pinned to the file version it started with." [`crate::pour`] already hashes the file at pour
//! time and stores that hash on the run row; this module is what makes the hash actually *do*
//! something, by keeping a content-addressed copy every attempt reads instead of the live file.
//! Without it, editing `workflows/weekly.ts` while a run of it is still in flight would change
//! what the next attempt executes mid-run — exactly the hazard the spec sentence rules out.
//!
//! Written directly under the store root (`<root>/workflows-versions/<hash>.ts`), sibling to
//! `node_modules`, so a pinned copy's own `import`s resolve `@adi/workflows`/`zod` by the same
//! upward search every other `.ts` this platform runs relies on — moving a file to a different
//! directory must never break what it imports.

use std::path::PathBuf;

use adi_config::Config;

use crate::error::{Error, Result};

const VERSIONS_DIR: &str = "workflows-versions";

/// The pinned copy's path for a given content hash — present or not.
#[must_use]
pub fn pinned_path(config: &Config, hash: &str) -> PathBuf {
    config.module(VERSIONS_DIR).raw_path(&file_name(hash))
}

fn file_name(hash: &str) -> String {
    format!("{hash}.ts")
}

/// Have the pinned copy for `hash` hold `content`, which `hash` is the hash of. Cheap to call on
/// every pour: once a hash's copy is whole, every later run sharing that exact content (two
/// schedules firing the same unedited file, say) reuses it rather than rewriting the same bytes.
///
/// That there is a copy does not make it whole. A full disk or a kill cuts it short when it is
/// written in place, as an older build does, and this one on a filesystem without hard links. Every
/// run of that version would then fail on what is left, until somebody edits the workflow.
///
/// # Errors
/// [`Error::Store`] if the copy can't be read or written.
pub fn ensure_pinned(config: &Config, hash: &str, content: &[u8]) -> Result<PathBuf> {
    let versions = config.module(VERSIONS_DIR);
    let name = file_name(hash);
    let path = versions.raw_path(&name);
    versions
        .read_raw(&name)
        .and_then(|copy| match copy {
            Some(copy) if copy == content => Ok(()),
            Some(_) => versions.write_raw(&name, content),
            // `false` is another pour of the same content that got there first.
            None => versions.create_raw(&name, content).map(|_created| ()),
        })
        .map_err(|e| Error::Store(anyhow::anyhow!("couldn't pin {}: {e}", path.display())))?;
    Ok(path)
}

/// Read back the already-pinned path for `hash`, or an error if nothing was ever pinned under it
/// — a run whose pour never completed [`ensure_pinned`] cannot be attempted.
///
/// # Errors
/// [`Error::Store`] if the file is missing or can't be found.
pub fn require_pinned(config: &Config, hash: &str) -> Result<PathBuf> {
    let path = pinned_path(config, hash);
    if !path.is_file() {
        return Err(Error::Store(anyhow::anyhow!(
            "no pinned copy for file hash {hash} at {}",
            path.display()
        )));
    }
    Ok(path)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{Duration, SystemTime};

    fn scratch(tag: &str) -> Config {
        let root = std::env::temp_dir().join(format!(
            "adi-workflows-pin-{tag}-{}-{:?}",
            std::process::id(),
            std::thread::current().id(),
        ));
        let _ = std::fs::remove_dir_all(&root);
        Config::with_root(root)
    }

    #[test]
    fn a_pinned_copy_is_written_once_and_read_back() {
        let config = scratch("roundtrip");
        let path = ensure_pinned(&config, "deadbeef", b"export const on = [];").expect("pin");
        assert_eq!(
            std::fs::read(&path).expect("read pinned"),
            b"export const on = [];"
        );
        assert_eq!(require_pinned(&config, "deadbeef").expect("require"), path);
    }

    #[test]
    fn requiring_an_unpinned_hash_is_an_error() {
        let config = scratch("missing");
        assert!(require_pinned(&config, "nope").is_err());
    }

    #[test]
    fn a_version_that_is_pinned_already_is_not_written_again() {
        let config = scratch("idempotent");
        let path = ensure_pinned(&config, "h", b"same").expect("first pin");
        let long_ago = SystemTime::UNIX_EPOCH + Duration::from_secs(1);
        std::fs::File::options()
            .write(true)
            .open(&path)
            .and_then(|copy| copy.set_modified(long_ago))
            .expect("date it back");

        ensure_pinned(&config, "h", b"same").expect("second pin");
        let modified = std::fs::metadata(&path).and_then(|copy| copy.modified());
        assert_eq!(modified.expect("its date"), long_ago);
        std::fs::remove_dir_all(config.root()).ok();
    }

    /// What a full disk or a kill has left of a copy that was written under its own name.
    #[test]
    fn a_copy_that_was_cut_short_is_replaced_at_the_next_pour() {
        let config = scratch("cut-short");
        let path = pinned_path(&config, "h");
        let versions = path.parent().expect("the versions dir");
        std::fs::create_dir_all(versions).expect("mkdir");
        for left in ["", "export const"] {
            std::fs::write(&path, left).expect("a copy cut short");
            ensure_pinned(&config, "h", b"export const on = [];").expect("pin");
            assert_eq!(
                std::fs::read(&path).expect("read"),
                b"export const on = [];",
                "{left:?} was kept"
            );
        }
        let names: Vec<_> = std::fs::read_dir(versions)
            .expect("read dir")
            .map(|entry| entry.expect("entry").file_name())
            .collect();
        assert_eq!(names, ["h.ts"], "a temp file was left behind");
        std::fs::remove_dir_all(config.root()).ok();
    }
}
