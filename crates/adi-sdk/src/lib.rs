//! Seeds the zero-install `@adi/sdk` Bun TypeScript client into `<store>/node_modules/@adi/sdk`.
//!
//! Every `.ts` the platform runs — triggers, tools, workflows, and dashboard backends — lives under
//! the mono store root (`~/.adi/mono`), so Bun's upward module resolution resolves
//! `import { events, agents, trigger } from "@adi/sdk"` with no install step, matching `@adi/db`
//! and `@adi/workflows`.

use std::path::PathBuf;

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
    std::fs::create_dir_all(&dir)?;
    for (name, body) in CLIENT_FILES {
        let path = dir.join(name);
        if std::fs::read_to_string(&path).is_ok_and(|current| current == *body) {
            continue;
        }
        std::fs::write(&path, body)?;
    }
    Ok(dir)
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
