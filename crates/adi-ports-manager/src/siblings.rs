//! The other installs on this machine. Each keeps its own registry under its own store
//! directory (`~/.adi`, `~/.adi-dev`, …), yet all of them lease from the same port range, and
//! the bind probe only sees what is listening *now* — so a port leased to a stopped service
//! looks free to the install next door unless that install reads this registry too.
//!
//! Siblings are found from the registry path's own shape, never through `$HOME` or the
//! environment. A registry anywhere else — a test's temp directory, a hand-placed file — has
//! no siblings and so can never pick up this machine's real leases, and a root daemon pinned
//! to a user's store finds that user's installs rather than root's.
//!
//! This narrows the collision, it does not close it: each install serializes on its own lock
//! only, so two of them making a first reservation at the same instant can still agree on a
//! port.

use std::collections::HashSet;
use std::ffi::OsStr;
use std::path::{Path, PathBuf};

use crate::config::{PORTS_MODULE, REGISTRY_FILE};
use crate::registry::Registry;

/// What every install's store directory name starts with: `.adi`, `.adi-dev`, `.adi-<flavour>`.
const STORE_PREFIX: &str = ".adi";

/// The settings directory `adi_config` keeps inside a store directory.
const MONO_DIR: &str = "mono";

/// Every port leased by another install whose store directory sits beside this registry's.
/// Empty unless `registry_path` is `<home>/<.adi*>/mono/ports/registry.json`.
///
/// The sibling registries are read without their locks, which is sound because
/// [`Registry::save`] replaces the file by rename. One that cannot be read contributes
/// nothing: another install's broken registry must not stop this one allocating.
pub fn leased_ports(registry_path: &Path) -> HashSet<u16> {
    let Some((home, own)) = store_of(registry_path) else {
        return HashSet::new();
    };
    let Ok(entries) = std::fs::read_dir(home) else {
        return HashSet::new();
    };
    entries
        .flatten()
        .map(|entry| entry.file_name())
        .filter(|name| name != own && is_store_name(name))
        .filter_map(|name| Registry::load(&registry_in(&home.join(name))).ok())
        .flat_map(|registry| registry.ports())
        .collect()
}

/// Splits `<home>/<store>/mono/ports/registry.json` into `(home, store)`; `None` for a path of
/// any other shape.
fn store_of(registry_path: &Path) -> Option<(&Path, &OsStr)> {
    let store = registry_path.ancestors().nth(3)?;
    let (home, name) = (store.parent()?, store.file_name()?);
    (is_store_name(name) && registry_in(store) == registry_path).then_some((home, name))
}

fn is_store_name(name: &OsStr) -> bool {
    name.to_str()
        .is_some_and(|name| name.starts_with(STORE_PREFIX))
}

/// Where the install whose store directory is `store` keeps its registry.
fn registry_in(store: &Path) -> PathBuf {
    store.join(MONO_DIR).join(PORTS_MODULE).join(REGISTRY_FILE)
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicU32, Ordering};

    use super::*;

    /// A unique temp directory standing in for the home that holds the store directories.
    fn temp_home() -> PathBuf {
        static COUNTER: AtomicU32 = AtomicU32::new(0);
        let n = COUNTER.fetch_add(1, Ordering::Relaxed);
        let home =
            std::env::temp_dir().join(format!("adi-ports-siblings-{}-{n}", std::process::id()));
        let _ = std::fs::remove_dir_all(&home);
        home
    }

    /// Write a registry at `registry_path` that leases exactly `ports`.
    fn lease(registry_path: &Path, ports: &[u16]) {
        let mut registry = Registry::default();
        for port in ports {
            registry.insert(&format!("svc-{port}"), "http", *port);
        }
        registry.save(registry_path).expect("save registry");
    }

    #[test]
    fn collects_the_leases_of_every_other_install_beside_this_one() {
        let home = temp_home();
        let own = registry_in(&home.join(".adi-dev"));
        lease(&own, &[8001]);
        lease(&registry_in(&home.join(".adi")), &[8004, 8005]);
        lease(&registry_in(&home.join(".adi-staging")), &[8007]);
        // An install that has never leased anything: a store directory with no registry yet.
        std::fs::create_dir_all(home.join(".adi-fresh").join(MONO_DIR)).expect("mkdir");
        // Not a store directory, so it is never opened, whatever it holds.
        lease(&registry_in(&home.join("Documents")), &[8009]);

        assert_eq!(leased_ports(&own), HashSet::from([8004, 8005, 8007]));
        let _ = std::fs::remove_dir_all(&home);
    }

    #[test]
    fn a_registry_outside_a_store_directory_has_no_siblings() {
        let home = temp_home();
        lease(&registry_in(&home.join(".adi")), &[8004]);

        for own in [
            home.join(".adi-dev").join(REGISTRY_FILE),
            home.join(".adi-dev")
                .join(MONO_DIR)
                .join(PORTS_MODULE)
                .join("other.json"),
            registry_in(&home.join("scratch")),
        ] {
            assert!(
                leased_ports(&own).is_empty(),
                "{} picked up a neighbour's leases",
                own.display()
            );
        }
        let _ = std::fs::remove_dir_all(&home);
    }

    #[test]
    fn a_sibling_registry_that_cannot_be_read_is_skipped() {
        let home = temp_home();
        let own = registry_in(&home.join(".adi"));
        lease(&registry_in(&home.join(".adi-dev")), &[8004]);
        let corrupt = registry_in(&home.join(".adi-broken"));
        std::fs::create_dir_all(corrupt.parent().expect("parent")).expect("mkdir");
        std::fs::write(&corrupt, b"{ not json").expect("write garbage");

        assert_eq!(leased_ports(&own), HashSet::from([8004]));
        let _ = std::fs::remove_dir_all(&home);
    }

    /// Discovery matches on the path `adi_config` builds for a store. If that layout moves,
    /// nothing else fails: siblings just stop being found.
    #[test]
    fn the_default_registry_has_the_shape_discovery_matches() {
        let path = crate::default_registry_path();
        let store = path.ancestors().nth(3).expect("a store directory");
        assert_eq!(registry_in(store), path);
    }
}
