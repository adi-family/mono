//! What [`Triggers::list_tolerant`](crate::Triggers::list_tolerant) hands to a reader that has to
//! go on without the triggers it cannot read.

#[cfg(feature = "supervisor")]
use std::collections::BTreeSet;
use std::io::ErrorKind;

use crate::error::{Error, Result};
use crate::trigger::Trigger;

/// The registered triggers, told apart by whether their manifests load.
#[derive(Debug, Default)]
pub struct Listing {
    /// The ones that do, sorted by name.
    pub triggers: Vec<Trigger>,
    /// The ones that do not, sorted by name. That such a trigger exists is all there is to know:
    /// not its kind, and not whether it is enabled.
    pub broken: Vec<BrokenTrigger>,
}

/// A trigger whose manifest does not load.
#[derive(Debug)]
pub struct BrokenTrigger {
    /// The trigger name, which is the manifest's file stem.
    pub name: String,
    /// What is wrong with the manifest. Its text quotes the file: see [`reason`](Self::reason).
    pub error: Error,
}

impl BrokenTrigger {
    /// What is wrong, in one line that is safe to log. Of TOML that does not parse it gives the file
    /// and the place in it. The rest of [`error`](Self::error)'s text quotes that place, and what
    /// stands there can be a token or a hook secret.
    #[must_use]
    pub fn reason(&self) -> String {
        let text = self.error.to_string();
        text.lines().next().unwrap_or_default().to_string()
    }
}

impl Listing {
    /// File what came of loading `name`'s manifest.
    ///
    /// # Errors
    /// The one in `loaded`, unless it is about this manifest: TOML that does not parse, bytes that
    /// are not text, a file that is not ours to read. Any other, such as having no descriptors
    /// left, would have come of the next manifest too, and to take every trigger for broken then
    /// is to drop events that only had to wait for the next tick.
    pub(crate) fn add(&mut self, name: String, loaded: Result<Trigger>) -> Result<()> {
        match loaded {
            Ok(trigger) => self.triggers.push(trigger),
            Err(error) => match io_kind(&error) {
                // Deleted since the directory was read.
                Some(ErrorKind::NotFound) => {}
                None | Some(ErrorKind::InvalidData | ErrorKind::PermissionDenied) => {
                    self.broken.push(BrokenTrigger { name, error });
                }
                Some(_) => return Err(error),
            },
        }
        Ok(())
    }
}

/// The kind of I/O error that kept a manifest from loading, or `None` if it was read.
fn io_kind(error: &Error) -> Option<ErrorKind> {
    match error {
        Error::Config(adi_config::Error::Io(e)) => Some(e.kind()),
        _ => None,
    }
}

/// Those of `broken` that `told` does not name yet. Leaves `told` naming what is broken now.
///
/// For the log: the store is read every few seconds, and a file can stay broken for days.
#[cfg(feature = "supervisor")]
pub(crate) fn newly_broken<'a>(
    broken: &'a [BrokenTrigger],
    told: &mut BTreeSet<String>,
) -> Vec<&'a BrokenTrigger> {
    let now = broken.iter().map(|b| b.name.clone()).collect();
    let before = std::mem::replace(told, now);
    broken
        .iter()
        .filter(|b| !before.contains(&b.name))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn io(error: impl Into<std::io::Error>) -> Error {
        Error::Config(adi_config::Error::Io(error.into()))
    }

    fn names(broken: &[BrokenTrigger]) -> Vec<&str> {
        broken.iter().map(|b| b.name.as_str()).collect()
    }

    #[test]
    fn only_what_is_wrong_with_its_own_file_makes_a_trigger_broken() {
        let mut listing = Listing::default();
        for (name, kind) in [
            ("denied", ErrorKind::PermissionDenied),
            ("binary", ErrorKind::InvalidData),
            ("deleted", ErrorKind::NotFound),
        ] {
            listing
                .add(name.into(), Err(io(kind)))
                .expect("no reason to give up on the others");
        }
        assert_eq!(names(&listing.broken), ["denied", "binary"]);

        // EMFILE, which has no `ErrorKind` of its own.
        let no_descriptors = std::io::Error::from_raw_os_error(24);
        listing
            .add("next".into(), Err(io(no_descriptors)))
            .expect_err("nothing this manifest did");
        assert_eq!(names(&listing.broken), ["denied", "binary"]);
    }

    #[test]
    fn a_reason_says_where_and_does_not_quote_the_manifest() {
        let dir = std::env::temp_dir().join(format!("adi-triggers-reason-{}", std::process::id()));
        std::fs::create_dir_all(&dir).expect("mkdir");
        let store = crate::Triggers::with_config(adi_config::Config::with_root(&dir));
        std::fs::create_dir_all(store.dir()).expect("mkdir");
        for (code, line) in [
            ("kind = \"webhook\"\n[extra]\nsecret = \"hunter2\n", 3),
            ("kind = \"webhook\"\nenabled = \"hunter2\"\n", 2),
        ] {
            std::fs::write(store.dir().join("hook.toml"), code).expect("write");
            let broken = store.list_tolerant().expect("list").broken;
            assert!(broken[0].error.to_string().contains("hunter2"));
            let reason = broken[0].reason();
            assert!(reason.contains("hook.toml"), "{reason}");
            assert!(reason.contains(&format!("line {line}")), "{reason}");
            assert!(!reason.contains("hunter2"), "{reason}");
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[cfg(feature = "supervisor")]
    #[test]
    fn a_manifest_is_news_once_each_time_it_breaks() {
        fn broken(names: &[&str]) -> Vec<BrokenTrigger> {
            names
                .iter()
                .map(|name| BrokenTrigger {
                    name: (*name).to_string(),
                    error: io(ErrorKind::InvalidData),
                })
                .collect()
        }
        let mut told = BTreeSet::new();
        for (now, news) in [
            (vec!["a"], vec!["a"]),
            (vec!["a"], vec![]),
            (vec!["a", "b"], vec!["b"]),
            (vec!["b"], vec![]),
            (vec!["a", "b"], vec!["a"]),
        ] {
            let now = broken(&now);
            let new = newly_broken(&now, &mut told);
            assert_eq!(new.iter().map(|b| &b.name).collect::<Vec<_>>(), news);
        }
    }
}
