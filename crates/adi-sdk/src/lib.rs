//! Seeds the zero-install `@adi/sdk` Bun TypeScript client into `<store>/node_modules/@adi/sdk`.
//!
//! Every `.ts` the platform runs — triggers, tools, workflows, and dashboard backends — lives under
//! the mono store root (`~/.adi/mono`), so Bun's upward module resolution resolves
//! `import { events, agents, trigger } from "@adi/sdk"` with no install step, matching `@adi/db`
//! and `@adi/workflows`.

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

use adi_config::Config;

/// Where the Bun client is seeded under the mono store root.
const CLIENT_DIR: &[&str] = &["node_modules", "@adi", "sdk"];

/// Files embedded in the binary and written verbatim into [`CLIENT_DIR`].
const CLIENT_FILES: &[(&str, &str)] = &[
    (
        "package.json",
        include_str!("../templates/client/package.json"),
    ),
    ("index.ts", include_str!("../templates/client/index.ts")),
];

/// Seed the `@adi/sdk` Bun client into `<config.root>/node_modules/@adi/sdk`.
///
/// Rewrites a file only when its content differs, so upgrades ship the matching SDK while unchanged
/// starts touch no disk. Returns the seeded package directory.
///
/// # Errors
/// Returns [`std::io::Error`] if the package directory or files cannot be created or written.
pub fn ensure_client(config: &Config) -> std::io::Result<PathBuf> {
    let dir = CLIENT_DIR
        .iter()
        .fold(config.root().to_path_buf(), |path, seg| path.join(seg));
    seed(&dir, CLIENT_FILES)?;
    Ok(dir)
}

/// Put `files`, each a name and its contents, into `dir`. One that holds just that already is left
/// alone.
///
/// A file is replaced by renaming a finished one of the same mode over it, never written to. Two
/// builds that ship different clients, such as the panel and an older CLI, replace each other's
/// again and again, and a script that imports a half-written one does not start.
fn seed(dir: &Path, files: &[(&str, &str)]) -> std::io::Result<()> {
    static NEXT_TMP: AtomicU64 = AtomicU64::new(0);

    std::fs::create_dir_all(dir)?;
    for (name, body) in files {
        let path = dir.join(name);
        if std::fs::read_to_string(&path).is_ok_and(|current| current == *body) {
            continue;
        }
        // `Module::write_raw` does the same, but leaves a file and its directory to their owner
        // alone, and a service can run in a container, as somebody else. The counter is for the
        // threads of adi-app, which seeds before each `ts` trigger it fires.
        let tmp = dir.join(format!(
            "{name}.{}.{}.tmp",
            std::process::id(),
            NEXT_TMP.fetch_add(1, Ordering::Relaxed)
        ));
        let replaced = std::fs::write(&tmp, body).and_then(|()| {
            // The mode of a new file comes from the umask of whoever writes it. Under 077 a service
            // that runs as somebody else could no longer read the client.
            if let Ok(current) = std::fs::metadata(&path) {
                std::fs::set_permissions(&tmp, current.permissions())?;
            }
            std::fs::rename(&tmp, &path)
        });
        if replaced.is_err() {
            let _ = std::fs::remove_file(&tmp);
        }
        replaced?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scratch(tag: &str) -> Config {
        let root = std::env::temp_dir().join(format!(
            "adi-sdk-{tag}-{}-{:?}",
            std::process::id(),
            std::thread::current().id(),
        ));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&root).expect("scratch root");
        Config::with_root(&root)
    }

    #[test]
    fn ensure_client_seeds_package_and_is_idempotent() {
        let cfg = scratch("seed");
        let dir = ensure_client(&cfg).expect("seed");
        assert_eq!(dir, cfg.root().join("node_modules/@adi/sdk"));
        assert!(dir.join("package.json").is_file());
        assert!(dir.join("index.ts").is_file());

        // Overwrite with stale content -> second call refreshes it.
        std::fs::write(dir.join("index.ts"), "// stale").expect("tamper");
        ensure_client(&cfg).expect("re-seed");
        let fresh = std::fs::read_to_string(dir.join("index.ts")).expect("read");
        assert!(fresh.contains("export function createClient"));

        let _ = std::fs::remove_dir_all(cfg.root());
    }

    fn names_in(dir: &Path) -> Vec<String> {
        std::fs::read_dir(dir)
            .expect("read dir")
            .map(|entry| entry.expect("entry").file_name().display().to_string())
            .collect()
    }

    /// The panel and the CLI at different versions, while dashboards start.
    #[test]
    fn a_client_that_two_builds_replace_in_turn_is_always_read_whole() {
        let cfg = scratch("two-builds");
        let dir = cfg.root().join("client");
        // About as long as the real one, and each of a length of its own, so that any mix shows.
        let builds = ["older ".repeat(4_000), "newer client ".repeat(2_000)];
        seed(&dir, &[("index.ts", &builds[0])]).expect("seed");

        std::thread::scope(|scope| {
            let seeders: Vec<_> = (0..2)
                .map(|n| {
                    let (dir, builds) = (&dir, &builds);
                    scope.spawn(move || {
                        for round in 0..500 {
                            let body = &builds[(n + round) % 2];
                            seed(dir, &[("index.ts", body)]).expect("seed");
                        }
                    })
                })
                .collect();
            while seeders.iter().any(|seeder| !seeder.is_finished()) {
                let read = std::fs::read_to_string(dir.join("index.ts")).expect("read");
                assert!(
                    builds.contains(&read),
                    "read {} bytes that are not one whole client",
                    read.len()
                );
            }
        });
        assert_eq!(names_in(&dir), ["index.ts"], "a temp file was left behind");
        let _ = std::fs::remove_dir_all(cfg.root());
    }

    /// Whoever could read the client before still can: a CLI that replaces it may run with any umask.
    #[cfg(unix)]
    #[test]
    fn a_replaced_file_keeps_its_mode() {
        use std::os::unix::fs::PermissionsExt as _;

        let cfg = scratch("mode");
        let path = cfg.root().join("index.ts");
        std::fs::write(&path, "older client").expect("write");
        // No umask gives a new file an execute bit, so only a copy of this mode has one.
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o744)).expect("chmod");

        seed(cfg.root(), &[("index.ts", "newer client")]).expect("seed");
        assert_eq!(
            std::fs::read_to_string(&path).expect("read"),
            "newer client"
        );
        let mode = std::fs::metadata(&path)
            .expect("metadata")
            .permissions()
            .mode();
        assert_eq!(mode & 0o777, 0o744);
        let _ = std::fs::remove_dir_all(cfg.root());
    }

    #[test]
    fn a_file_that_cannot_be_replaced_leaves_no_temp_file() {
        let cfg = scratch("not-replaced");
        std::fs::create_dir(cfg.root().join("index.ts")).expect("mkdir");
        seed(cfg.root(), &[("index.ts", "client")]).expect_err("a file cannot replace a directory");
        assert_eq!(names_in(cfg.root()), ["index.ts"]);
        let _ = std::fs::remove_dir_all(cfg.root());
    }

    #[test]
    fn seeded_sdk_resolves_from_nested_trigger_script_in_bun() {
        let cfg = scratch("bun-resolve");
        ensure_client(&cfg).expect("seed");
        let script_dir = cfg.root().join("triggers/src");
        std::fs::create_dir_all(&script_dir).expect("triggers/src");
        let script = script_dir.join("check.ts");
        std::fs::write(
            &script,
            "import { trigger, events, agents } from \"@adi/sdk\";\n\
             if (typeof events.emit !== \"function\" || typeof agents.run !== \"function\") process.exit(1);\n\
             console.log(trigger.extra(\"agent\", \"none\"));\n",
        )
        .expect("script");

        let out = std::process::Command::new("bun")
            .arg("run")
            .arg(&script)
            .env("ADI_AGENT", "triage-bot")
            .output()
            .expect("bun run");
        assert!(
            out.status.success(),
            "bun failed: {}",
            String::from_utf8_lossy(&out.stderr)
        );
        assert_eq!(String::from_utf8_lossy(&out.stdout).trim(), "triage-bot");

        let _ = std::fs::remove_dir_all(cfg.root());
    }
}
