//! What an agent run is launched *into*: the `PATH` it resolves its commands on.
//!
//! A run started by the daemon inherits launchd's minimal environment — a bare `PATH` like
//! `/usr/bin:/bin`, without the user's Homebrew, cargo, or bun dirs, let alone a project's pinned
//! toolchain. Every executor therefore rebuilds `PATH` before it spawns. This is the one place that
//! build lives, so the detached and pty executors cannot drift apart on what a run can find.

use std::path::{Path, PathBuf};

/// The `PATH` an agent run gets, in resolution order:
///
/// 1. the agent's own `.bin` — its enabled tools, so it runs them by name;
/// 2. the dirs its manifest `declared` (see [`AgentManifest::path`](crate::AgentManifest::path)),
///    so an agent can pin a toolchain ahead of the machine's default one;
/// 3. the standard user and system tool dirs launchd's minimal `PATH` misses;
/// 4. whatever `PATH` this process already had.
///
/// Joined with the platform separator, so it is right on Windows too.
pub(crate) fn run_path(bin_dir: Option<&Path>, declared: &[String]) -> String {
    let mut dirs: Vec<PathBuf> = Vec::new();
    if let Some(bin) = bin_dir {
        dirs.push(bin.to_path_buf());
    }
    dirs.extend(declared.iter().filter_map(|dir| expand_home(dir)));
    #[cfg(test)]
    dirs.push(stand_ins());
    #[cfg(unix)]
    if let Some(home) = std::env::var_os("HOME") {
        let home = PathBuf::from(home);
        // `.bun/bin` belongs here for the same reason `adi_config::launch_env` lists it: a project
        // whose scripts run under bun has nothing else to find it by.
        for dir in [".local/bin", "bin", ".cargo/bin", ".bun/bin"] {
            dirs.push(home.join(dir));
        }
    }
    #[cfg(unix)]
    for dir in ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin"] {
        dirs.push(PathBuf::from(dir));
    }
    if let Some(existing) = std::env::var_os("PATH") {
        dirs.extend(std::env::split_paths(&existing));
    }
    std::env::join_paths(dirs)
        .map(|joined| joined.to_string_lossy().into_owned())
        .unwrap_or_default()
}

/// The programs this crate's tests launch in place of the agent engines and of `adi-mono`.
///
/// [`run_path`] names the developer's own tool dirs, so without these a test that starts a run finds
/// the real, signed-in engine there: a paid agent with a shell, handed "Work task t1: ship it", which
/// went looking for a `t1` in the developer's own stores. An engine's stand-in does nothing, and lives
/// as long as the test process, because tests about a busy slot need a run that is still running.
///
/// The installed `adi-mono` reads the developer's own store too, whatever store the test uses: the
/// `tasks show` that dispatch runs ahead of each run put the developer's task into the test's message
/// and a line into their access log. Its stand-in ends at once, because the launch waits for it.
#[cfg(test)]
fn stand_ins() -> PathBuf {
    static DIR: std::sync::OnceLock<PathBuf> = std::sync::OnceLock::new();
    DIR.get_or_init(|| {
        let pid = std::process::id();
        let dir = std::env::temp_dir().join(format!("adi-agents-stand-ins-{pid}"));
        std::fs::create_dir_all(&dir).expect("stand-in dir");
        let engine = format!("#!/bin/sh\nwhile kill -0 {pid} 2>/dev/null; do sleep 1; done\n");
        let mut programs: Vec<(&str, &str)> = ENGINE_BACKENDS
            .iter()
            .map(|backend| {
                let (_, name) = crate::backends::software_category(backend).expect("a CLI engine");
                (name, engine.as_str())
            })
            .collect();
        programs.push(("adi-mono", "#!/bin/sh\necho \"stand-in for adi-mono $*\"\n"));
        for (name, script) in programs {
            // On Windows this is no program at all, so a launch fails there as it does on a machine
            // without the engine.
            let file = dir.join(format!("{name}{}", std::env::consts::EXE_SUFFIX));
            std::fs::write(&file, script).expect("write a stand-in");
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                std::fs::set_permissions(&file, std::fs::Permissions::from_mode(0o755))
                    .expect("make it executable");
            }
        }
        dir
    })
    .clone()
}

/// One backend for each engine a run can be launched on, and so for each program that needs a
/// stand-in.
#[cfg(test)]
const ENGINE_BACKENDS: [crate::Backend; 3] = [
    crate::Backend::HarnessClaudeSdk,
    crate::Backend::ProcessCodex,
    crate::Backend::ProcessAntigravity,
];

/// One declared `path` entry as a directory: a leading `~`, `$HOME`, or `${HOME}` expanded against
/// the current `HOME`, everything else taken as written. `None` for a blank entry, and for a
/// `~`/`$HOME` entry when this process has no `HOME` — a run's `PATH` is better one dir short than
/// carrying a literal `$HOME/...` that resolves to nothing.
///
/// Shared with [`crate::workspace`]: a `working_dir` is written by the same hand, in the same TOML
/// with the same absent shell, so `~/repo` has to mean there what it means here.
pub(crate) fn expand_home(dir: &str) -> Option<PathBuf> {
    let dir = dir.trim();
    if dir.is_empty() {
        return None;
    }
    // `${HOME}` before `$HOME`, or the longer form would match the shorter prefix and leave `{}`.
    for prefix in ["~", "${HOME}", "$HOME"] {
        let Some(rest) = dir.strip_prefix(prefix) else {
            continue;
        };
        // Only a whole leading segment counts: `~/x` expands, `~someone/x` is a literal path.
        if !rest.is_empty() && !rest.starts_with('/') {
            break;
        }
        let home = PathBuf::from(std::env::var_os("HOME")?);
        let rest = rest.trim_start_matches('/');
        return Some(if rest.is_empty() {
            home
        } else {
            home.join(rest)
        });
    }
    Some(PathBuf::from(dir))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The declared dirs sit between the agent's own `.bin` and every standard dir — an agent can
    /// outrank the machine's `node` without ever outranking its own tools.
    #[test]
    fn declared_dirs_rank_under_the_agent_bin_and_over_the_system() {
        let path = run_path(
            Some(Path::new("/store/.bin/solver")),
            &["/opt/node22/bin".to_string()],
        );
        let dirs: Vec<_> = std::env::split_paths(&path).collect();
        let at = |needle: &str| dirs.iter().position(|d| d == Path::new(needle));

        let own_bin = at("/store/.bin/solver").expect("the agent's own .bin");
        let declared = at("/opt/node22/bin").expect("the declared dir");
        assert!(own_bin < declared, "{path}");
        #[cfg(unix)]
        {
            let system = at("/usr/bin").expect("the system dir");
            assert!(declared < system, "{path}");
        }
    }

    /// `~` and `$HOME` are what a manifest is actually written with — TOML has no shell to expand
    /// them, so this does.
    #[test]
    fn home_prefixes_expand_and_a_literal_path_survives() {
        let Some(home) = std::env::var_os("HOME").map(PathBuf::from) else {
            return;
        };
        for entry in ["~/.nvm/bin", "$HOME/.nvm/bin", "${HOME}/.nvm/bin"] {
            assert_eq!(expand_home(entry), Some(home.join(".nvm/bin")), "{entry}");
        }
        assert_eq!(expand_home("~"), Some(home));
        assert_eq!(
            expand_home("/opt/node22/bin"),
            Some("/opt/node22/bin".into())
        );
        assert_eq!(expand_home("~someone/bin"), Some("~someone/bin".into()));
    }

    #[test]
    fn blank_entries_are_dropped() {
        assert_eq!(expand_home("   "), None);
        let path = run_path(None, &[String::new(), "  ".to_string()]);
        assert!(
            !std::env::split_paths(&path).any(|d| d.as_os_str().is_empty()),
            "{path}"
        );
    }

    /// The program that a run launched by a test gets for this name.
    #[cfg(unix)]
    fn found(name: &str) -> Option<PathBuf> {
        std::env::split_paths(&run_path(None, &[]))
            .map(|dir| dir.join(name))
            .find(|file| file.is_file())
    }

    /// Whatever engines the machine running the tests has, a run launched here gets a stand-in.
    #[test]
    #[cfg(unix)]
    fn no_test_can_launch_a_real_engine() {
        for backend in [
            crate::Backend::HarnessClaudeSdk,
            crate::Backend::ProcessClaude,
            crate::Backend::PtyClaude,
            crate::Backend::ProcessCodex,
            crate::Backend::PtyCodex,
            crate::Backend::ProcessAntigravity,
            crate::Backend::PtyAntigravity,
        ] {
            let (_, engine) = crate::backends::software_category(&backend).expect("a CLI engine");
            assert_eq!(found(engine), Some(stand_ins().join(engine)), "{backend}");
        }
    }

    /// The installed `adi-mono` works on the store of whoever runs the tests.
    #[test]
    #[cfg(unix)]
    fn no_test_can_run_the_installed_adi_mono() {
        assert_eq!(found("adi-mono"), Some(stand_ins().join("adi-mono")));
    }

    /// Under launchd the inherited `PATH` is `/usr/bin:/bin` and nothing else — the standard dirs
    /// have to come from here, or a run cannot find the tools it was told to use.
    #[test]
    #[cfg(unix)]
    fn the_standard_tool_dirs_are_present() {
        let path = run_path(None, &[]);
        let dirs: Vec<_> = std::env::split_paths(&path).collect();
        for dir in ["/opt/homebrew/bin", "/usr/local/bin"] {
            assert!(dirs.iter().any(|d| d == Path::new(dir)), "{dir} in {path}");
        }
        if let Some(home) = std::env::var_os("HOME").map(PathBuf::from) {
            for dir in [".local/bin", ".cargo/bin", ".bun/bin"] {
                assert!(dirs.contains(&home.join(dir)), "{dir} in {path}");
            }
        }
    }
}
