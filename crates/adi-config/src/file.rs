//! A [`ConfigFile<T>`] is a typed TOML settings file within a module directory:
//! load it (optionally defaulting or creating it), and save it back atomically.

use std::marker::PhantomData;
use std::path::{Path, PathBuf};

use serde::Serialize;
use serde::de::DeserializeOwned;

use crate::error::{Error, Result};
use crate::fsutil::atomic_write;

/// A handle to one TOML config file. The type parameter `T` is the config shape it
/// (de)serializes; the handle is cheap and holds no file descriptor.
#[derive(Debug, Clone)]
pub struct ConfigFile<T> {
    path: PathBuf,
    // `fn() -> T` so the handle is `Send + Sync` regardless of `T`.
    _marker: PhantomData<fn() -> T>,
}

impl<T> ConfigFile<T> {
    pub(crate) fn new(path: PathBuf) -> Self {
        Self {
            path,
            _marker: PhantomData,
        }
    }

    /// The file's path on disk.
    #[must_use]
    pub fn path(&self) -> &Path {
        &self.path
    }

    /// True if the file currently exists.
    #[must_use]
    pub fn exists(&self) -> bool {
        self.path.exists()
    }

    fn parse(&self, raw: &str) -> Result<T>
    where
        T: DeserializeOwned,
    {
        toml::from_str(raw).map_err(|source| Error::Parse {
            path: self.path.clone(),
            source,
        })
    }
}

impl<T: DeserializeOwned> ConfigFile<T> {
    /// Load and parse the file. A missing file is an error — use
    /// [`load_or_default`](Self::load_or_default) or
    /// [`load_or_create`](Self::load_or_create) to tolerate absence.
    ///
    /// # Errors
    /// [`Error::Io`] if the file cannot be read; [`Error::Parse`] on invalid TOML.
    pub fn load(&self) -> Result<T> {
        let raw = std::fs::read_to_string(&self.path)?;
        // The repair path for a file written before this store set modes — see [`crate::fsutil`].
        crate::fsutil::harden_existing(&self.path);
        self.parse(&raw)
    }
}

/// A manifest persisted through a [`ConfigFile`] that carries upsert timestamps — `created_at` /
/// `updated_at`, stamped from [`now_unix`](crate::now_unix). Implement it so
/// [`ConfigFile::carried_created_at`] can read the prior `created_at` and decide whether the next
/// save is a first write or an edit.
pub trait Timestamped {
    /// Unix epoch seconds this record was first saved; `0` before it has ever been saved.
    fn created_at(&self) -> u64;
}

impl<T: DeserializeOwned + Timestamped> ConfigFile<T> {
    /// The `created_at` to carry onto the next save of this file: the value already on disk when
    /// it is positive (an edit), otherwise `now` (a first save). The single home for the
    /// preserve-or-init half of the upsert timestamp rule every store shares — pair it with a
    /// plain `updated_at = now` stamp.
    #[must_use]
    pub fn carried_created_at(&self, now: u64) -> u64 {
        match self.load() {
            Ok(existing) if existing.created_at() > 0 => existing.created_at(),
            _ => now,
        }
    }
}

impl<T: DeserializeOwned + Default> ConfigFile<T> {
    /// Load the file, or return `T::default()` if it does not exist. Unlike
    /// [`load_or_create`](Self::load_or_create) this does not write anything.
    ///
    /// # Errors
    /// [`Error::Io`] on a read failure other than not-found; [`Error::Parse`] on invalid TOML.
    pub fn load_or_default(&self) -> Result<T> {
        match std::fs::read_to_string(&self.path) {
            Ok(raw) => {
                crate::fsutil::harden_existing(&self.path);
                self.parse(&raw)
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(T::default()),
            Err(e) => Err(e.into()),
        }
    }

    /// [`load_or_default`](Self::load_or_default) for a caller that passes the error on to a person.
    /// On its own an I/O error does not say which file it is about, and that is the one to mend.
    pub(crate) fn load_to_report(&self) -> Result<T> {
        self.load_or_default().map_err(|error| match error {
            Error::Io(e) => Error::Io(std::io::Error::new(
                e.kind(),
                format!("{}: {e}", self.path.display()),
            )),
            names_the_file => names_the_file,
        })
    }
}

impl<T: Serialize> ConfigFile<T> {
    /// Serialize `value` to pretty TOML and write it atomically, creating parents.
    ///
    /// # Errors
    /// [`Error::Encode`] if the value cannot be serialized; [`Error::Io`] on write failure.
    pub fn save(&self, value: &T) -> Result<()> {
        let toml = toml::to_string_pretty(value).map_err(|source| Error::Encode {
            path: self.path.clone(),
            source,
        })?;
        atomic_write(&self.path, toml.as_bytes())?;
        Ok(())
    }
}

impl<T: Serialize + DeserializeOwned + Default> ConfigFile<T> {
    /// Load the file, first materializing it from `T::default()` when absent so the
    /// on-disk config exists for the user to edit afterwards.
    ///
    /// # Errors
    /// Any [`Error`] from the underlying save or load.
    pub fn load_or_create(&self) -> Result<T> {
        if self.exists() {
            return self.load();
        }
        let value = T::default();
        self.save(&value)?;
        Ok(value)
    }

    /// Change some of what the file holds and keep the rest: load it, or start from `T::default()`
    /// when there is none, apply `change`, save the result and return it.
    ///
    /// A file that is there but cannot be read is an error and is left as it is. A reader may go
    /// on with the default then, but to save that would reset everything `change` does not touch.
    ///
    /// This takes no lock: of two edits at the same time, only the one saved last is kept.
    ///
    /// # Errors
    /// [`Error::Io`], which names the file, if it cannot be read, [`Error::Parse`] on invalid TOML,
    /// and whatever [`save`](Self::save) returns.
    pub fn edit(&self, change: impl FnOnce(&mut T)) -> Result<T> {
        let mut value = self.load_to_report()?;
        change(&mut value);
        self.save(&value)?;
        Ok(value)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde::Deserialize;

    #[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
    struct Settings {
        name: String,
        port: u16,
    }

    impl Default for Settings {
        fn default() -> Self {
            Self {
                name: "default".to_string(),
                port: 8080,
            }
        }
    }

    fn scratch(tag: &str) -> PathBuf {
        std::env::temp_dir().join(format!(
            "adi-config-file-{tag}-{}-{:?}",
            std::process::id(),
            std::thread::current().id(),
        ))
    }

    #[test]
    fn save_then_load_round_trips() {
        let dir = scratch("roundtrip");
        let _ = std::fs::remove_dir_all(&dir);
        let file: ConfigFile<Settings> = ConfigFile::new(dir.join("settings.toml"));

        let value = Settings {
            name: "hive".to_string(),
            port: 8009,
        };
        file.save(&value).expect("save");
        assert!(file.exists());
        assert_eq!(file.load().expect("load"), value);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn load_missing_is_an_error_but_default_is_not() {
        let dir = scratch("missing");
        let _ = std::fs::remove_dir_all(&dir);
        let file: ConfigFile<Settings> = ConfigFile::new(dir.join("settings.toml"));

        assert!(matches!(file.load(), Err(Error::Io(_))));
        assert_eq!(
            file.load_or_default().expect("default"),
            Settings::default()
        );
        assert!(!file.exists(), "load_or_default must not write");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn load_or_create_materializes_the_default_then_reads_it_back() {
        let dir = scratch("create");
        let _ = std::fs::remove_dir_all(&dir);
        let file: ConfigFile<Settings> = ConfigFile::new(dir.join("settings.toml"));

        let created = file.load_or_create().expect("create");
        assert_eq!(created, Settings::default());
        assert!(file.exists(), "load_or_create must persist the default");

        assert_eq!(file.load_or_create().expect("reload"), Settings::default());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn an_edit_keeps_what_it_does_not_change_and_creates_a_missing_file() {
        let dir = scratch("edit");
        let _ = std::fs::remove_dir_all(&dir);
        let file: ConfigFile<Settings> = ConfigFile::new(dir.join("settings.toml"));

        let saved = file.edit(|s| s.port = 8009).expect("no file yet");
        assert_eq!(saved.name, Settings::default().name);
        let saved = file.edit(|s| s.name = "hive".to_string()).expect("edit");
        assert_eq!(saved.port, 8009);
        assert_eq!(file.load().expect("load"), saved);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn an_edit_of_a_file_that_cannot_be_read_names_the_file_and_leaves_it_alone() {
        let dir = scratch("edit-unreadable");
        let file: ConfigFile<Settings> = ConfigFile::new(dir.join("settings.toml"));
        std::fs::create_dir_all(&dir).unwrap();
        for (unreadable, bytes) in [
            ("not TOML", &b"name = \"hive\"\nport = "[..]),
            ("not text", &b"name = \"hive\xff\"\nport = 8009\n"[..]),
        ] {
            std::fs::write(file.path(), bytes).unwrap();
            let error = file.edit(|s| s.port = 1).expect_err(unreadable).to_string();
            assert!(error.contains("settings.toml"), "{unreadable}: {error}");
            assert_eq!(std::fs::read(file.path()).unwrap(), bytes, "{unreadable}");
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn carried_created_at_preserves_a_positive_stamp_and_inits_otherwise() {
        #[derive(Serialize, Deserialize, Default)]
        struct Stamped {
            created_at: u64,
        }
        impl Timestamped for Stamped {
            fn created_at(&self) -> u64 {
                self.created_at
            }
        }

        let dir = scratch("carried");
        let _ = std::fs::remove_dir_all(&dir);
        let file: ConfigFile<Stamped> = ConfigFile::new(dir.join("m.toml"));

        // No file yet — a first save takes `now`.
        assert_eq!(file.carried_created_at(100), 100);

        // An existing positive stamp is preserved, ignoring `now`.
        file.save(&Stamped { created_at: 42 }).expect("save");
        assert_eq!(file.carried_created_at(100), 42);

        // A never-stamped (`0`) file counts as a first save.
        file.save(&Stamped { created_at: 0 }).expect("save zero");
        assert_eq!(file.carried_created_at(100), 100);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn invalid_toml_surfaces_as_a_parse_error() {
        let dir = scratch("corrupt");
        let file: ConfigFile<Settings> = ConfigFile::new(dir.join("settings.toml"));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(file.path(), b"name = \nport = ").unwrap();
        assert!(matches!(file.load(), Err(Error::Parse { .. })));
        let _ = std::fs::remove_dir_all(&dir);
    }
}
