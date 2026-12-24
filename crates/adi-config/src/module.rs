//! A [`Module`] is one subsystem's settings directory under the store root
//! (e.g. `~/.adi/mono/hive`). Within it a module manages typed TOML config files
//! ([`Module::file`]) and raw file storage ([`Module::write_raw`] & friends).

use std::path::{Path, PathBuf};

use crate::error::Result;
use crate::file::ConfigFile;
use crate::fsutil::{atomic_write, create_new};

/// A handle to a module's settings directory. Cheap to clone; creates nothing on
/// disk until a write happens (or [`ensure_dir`](Self::ensure_dir) is called).
#[derive(Debug, Clone)]
pub struct Module {
    dir: PathBuf,
}

impl Module {
    pub(crate) fn new(dir: PathBuf) -> Self {
        Self { dir }
    }

    /// This module's settings directory.
    #[must_use]
    pub fn dir(&self) -> &Path {
        &self.dir
    }

    /// Create the module directory (and any missing parents), returning it — owner-only.
    ///
    /// # Errors
    /// [`Error::Io`](crate::Error::Io) if the directory cannot be created.
    pub fn ensure_dir(&self) -> Result<&Path> {
        // Before the first directory exists: mark the whole store never-index. Doing it
        // here rather than at an install step means it also covers a store that predates
        // the marker, and one an `ADI_DIR` override put somewhere new.
        crate::layout::ensure_root_not_indexed();
        std::fs::create_dir_all(&self.dir)?;
        // Existing directories too, not only the one this call created: every store already on
        // disk has its module dirs at the umask default (see [`crate::fsutil`]).
        crate::fsutil::harden_dir(&self.dir);
        Ok(&self.dir)
    }

    /// A typed TOML config file named `name` within this module directory.
    #[must_use]
    pub fn file<T>(&self, name: &str) -> ConfigFile<T> {
        ConfigFile::new(self.dir.join(name))
    }

    /// The typed `<name>.toml` manifest for a named entry — the file a registry keeps one of per
    /// agent / trigger. A convenience over [`file`](Self::file) so the `<name>.`[`MANIFEST_EXT`]
    /// naming convention lives here rather than at each registry's call site.
    ///
    /// [`MANIFEST_EXT`]: crate::MANIFEST_EXT
    #[must_use]
    pub fn manifest_file<T>(&self, name: &str) -> ConfigFile<T> {
        self.file(&format!("{name}.{}", crate::MANIFEST_EXT))
    }

    /// Remove a named entry's `<name>.toml` manifest, returning whether it existed. The delete
    /// half of [`manifest_file`](Self::manifest_file): a convenience over
    /// [`remove_raw`](Self::remove_raw) that keeps the `<name>.toml` convention in one place.
    ///
    /// # Errors
    /// [`Error::Io`](crate::Error::Io) on any removal failure other than not-found.
    pub fn remove_manifest(&self, name: &str) -> Result<bool> {
        self.remove_raw(&format!("{name}.{}", crate::MANIFEST_EXT))
    }

    /// Where a raw file named `name` lives (does not touch disk). Use this when the
    /// module owns its own file format (JSON, YAML, a log, a socket path, …) and only
    /// needs the store to decide *where* it goes.
    #[must_use]
    pub fn raw_path(&self, name: &str) -> PathBuf {
        self.dir.join(name)
    }

    /// Read a raw file's bytes; a missing file is `Ok(None)`.
    ///
    /// # Errors
    /// [`Error::Io`](crate::Error::Io) on any read failure other than not-found.
    pub fn read_raw(&self, name: &str) -> Result<Option<Vec<u8>>> {
        let path = self.raw_path(name);
        match std::fs::read(&path) {
            Ok(bytes) => {
                // The repair path: a file this store wrote before it set modes is fixed the first
                // time anything opens it, rather than by a sweep of a tree that is mostly not ours
                // to sweep. See [`crate::fsutil`].
                crate::fsutil::harden_existing(&path);
                Ok(Some(bytes))
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(e) => Err(e.into()),
        }
    }

    /// Atomically write `bytes` to a raw file named `name`, creating the module dir.
    ///
    /// # Errors
    /// [`Error::Io`](crate::Error::Io) if the directory or file cannot be written.
    pub fn write_raw(&self, name: &str, bytes: &[u8]) -> Result<()> {
        atomic_write(&self.raw_path(name), bytes)?;
        Ok(())
    }

    /// Create a raw file named `name` with `bytes` in it, creating the module dir. When there is
    /// one already, it is left as it is and the answer is `Ok(false)`.
    ///
    /// For what is made up on first use and must not change after, such as a key. Looking for the
    /// file and then calling [`write_raw`](Self::write_raw) lets two first users each keep a key of
    /// their own, only one of which is on disk. With this, one of them is told `true`, whatever
    /// thread or process it runs in, and the others can read what it wrote.
    ///
    /// The file never exists without its contents, except on a filesystem that has no hard links.
    /// There [`read_raw`](Self::read_raw) can find it empty just after somebody created it: take
    /// that for a file that is not there yet and call this, which returns `Ok(false)` once the
    /// contents are in. One that is still empty after a second is not going to be filled.
    ///
    /// # Errors
    /// [`Error::Io`](crate::Error::Io) if the directory or file cannot be written.
    pub fn create_raw(&self, name: &str, bytes: &[u8]) -> Result<bool> {
        Ok(create_new(&self.raw_path(name), bytes)?)
    }

    /// Every raw file in this module directory whose extension is `ext`, in filesystem order.
    /// A missing module directory is an empty list — a store nothing has written to yet is not an
    /// error. The listing half of [`raw_path`](Self::raw_path), for a module that keeps a
    /// *directory* of same-format records rather than a handful of named files.
    ///
    /// # Errors
    /// [`Error::Io`](crate::Error::Io) on a directory read failure other than not-found.
    pub fn raw_paths_with_ext(&self, ext: &str) -> Result<Vec<PathBuf>> {
        let Some(entries) = crate::optional(std::fs::read_dir(&self.dir))? else {
            return Ok(Vec::new());
        };
        Ok(entries
            .flatten()
            .map(|e| e.path())
            .filter(|p| p.extension().and_then(std::ffi::OsStr::to_str) == Some(ext))
            .collect())
    }

    /// Remove a raw file; a missing file is `Ok(false)`.
    ///
    /// # Errors
    /// [`Error::Io`](crate::Error::Io) on any removal failure other than not-found.
    pub fn remove_raw(&self, name: &str) -> Result<bool> {
        match std::fs::remove_file(self.raw_path(name)) {
            Ok(()) => Ok(true),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(false),
            Err(e) => Err(e.into()),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scratch(tag: &str) -> PathBuf {
        std::env::temp_dir().join(format!(
            "adi-config-module-{tag}-{}-{:?}",
            std::process::id(),
            std::thread::current().id(),
        ))
    }

    #[test]
    fn file_and_raw_paths_sit_inside_the_module_dir() {
        let module = Module::new(PathBuf::from("/store/hive"));
        assert_eq!(module.dir(), Path::new("/store/hive"));
        assert_eq!(
            module.file::<()>("hive.toml").path(),
            Path::new("/store/hive/hive.toml")
        );
        assert_eq!(
            module.raw_path("hive.yaml"),
            Path::new("/store/hive/hive.yaml")
        );
    }

    #[test]
    fn raw_store_round_trips_and_reports_absence() {
        let dir = scratch("raw");
        let _ = std::fs::remove_dir_all(&dir);
        let module = Module::new(dir.clone());

        assert_eq!(module.read_raw("blob.bin").expect("read missing"), None);
        assert!(!module.remove_raw("blob.bin").expect("remove missing"));

        module.write_raw("blob.bin", b"hello").expect("write");
        assert_eq!(
            module.read_raw("blob.bin").expect("read"),
            Some(b"hello".to_vec())
        );
        assert!(module.remove_raw("blob.bin").expect("remove"));
        assert_eq!(module.read_raw("blob.bin").expect("read again"), None);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn create_raw_never_replaces_a_file() {
        let dir = scratch("create");
        let _ = std::fs::remove_dir_all(&dir);
        let module = Module::new(dir.clone());

        assert!(module.create_raw("id.key", b"first").expect("create"));
        assert!(!module.create_raw("id.key", b"second").expect("again"));
        assert_eq!(
            module.read_raw("id.key").expect("read"),
            Some(b"first".to_vec())
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn raw_paths_with_ext_lists_only_that_extension() {
        let dir = scratch("listing");
        let _ = std::fs::remove_dir_all(&dir);
        let module = Module::new(dir.clone());

        // A store nothing has written to yet lists empty rather than failing.
        assert!(
            module
                .raw_paths_with_ext("json")
                .expect("list missing dir")
                .is_empty()
        );

        module.write_raw("a.json", b"{}").expect("write a");
        module.write_raw("b.json", b"{}").expect("write b");
        module.write_raw("c.toml", b"").expect("write c");
        module.write_raw("noext", b"").expect("write noext");

        let mut found: Vec<String> = module
            .raw_paths_with_ext("json")
            .expect("list")
            .iter()
            .filter_map(|p| p.file_name()?.to_str().map(ToString::to_string))
            .collect();
        found.sort();
        assert_eq!(found, ["a.json", "b.json"]);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn ensure_dir_creates_the_directory() {
        let dir = scratch("ensure");
        let _ = std::fs::remove_dir_all(&dir);
        let module = Module::new(dir.join("nested"));
        assert!(!module.dir().exists());
        module.ensure_dir().expect("ensure");
        assert!(module.dir().is_dir());
        let _ = std::fs::remove_dir_all(&dir);
    }
}
