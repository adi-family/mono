//! Installed software detection, catalog, and manual registry.
//!
//! ADI relies on external CLIs and runtimes — Claude Code (`claude`), Codex (`codex`),
//! Antigravity (`agy`), Bun, Node.js, Python, Ollama, and others — and a developer machine often
//! has **multiple installations** of the same tool (Homebrew + nvm, Homebrew + `~/.bun/bin`,
//! system Python + pyenv, or a custom wrapper script with its own config env).
//!
//! This module gives every crate in the workspace one shared registry under
//! `<store>/software/config.toml`:
//!
//! * **Slugged categories** (`claude-code`, `codex`, `antigravity`, `bun`, `node`, …), plus
//!   user-defined custom slugs for anything outside the built-in catalog.
//! * **Multi-source auto-detection** across [`crate::augmented_path`] and common version-manager /
//!   local install locations, deduplicating symlinks that point at the exact same binary while
//!   preserving distinct versions/sources.
//! * **Manual entries** for geek users — custom executable paths, fixed leading arguments, extra
//!   environment variables, and custom version flags.
//! * **Per-category default selection** so callers anywhere in ADI can ask
//!   [`SoftwareRegistry::resolve`] for the operator's preferred binary for a slugged category.

use std::collections::{BTreeMap, BTreeSet};
use std::fmt;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};

use crate::{Config, Error as ConfigError, augmented_path, home, now_unix, valid_name};

/// Store module directory (`<store>/software/`).
pub const SOFTWARE_MODULE: &str = "software";

/// Persisted manual entries, custom categories, and per-category defaults.
pub const CONFIG_FILE: &str = "config.toml";

/// Cached results of the last system scan (`<store>/software/cache.toml`).
pub const CACHE_FILE: &str = "cache.toml";

/// Optional environment override restricting software auto-detection to explicit directories
/// (PATH-separated list; an empty string disables auto-detection completely). Used by isolated
/// integration and E2E instances so they do not pick up host binaries under Homebrew or `PATH`.
pub const SOFTWARE_SEARCH_DIRS_ENV: &str = "ADI_SOFTWARE_SEARCH_DIRS";

/// Age in seconds after which a cached snapshot triggers a non-blocking background rescan.
pub const CACHE_STALE_SECS: u64 = 300;

/// Hard ceiling on waiting for a binary's `--version` probe so a broken or interactive binary
/// never stalls a system scan.
const PROBE_TIMEOUT: Duration = Duration::from_millis(1500);

/// Maximum characters kept from a version output line.
const MAX_VERSION_LEN: usize = 120;

/// Built-in category definition.
#[derive(Debug, Clone, Copy)]
struct BuiltinCategory {
    slug: &'static str,
    name: &'static str,
    group: &'static str,
    description: &'static str,
    binaries: &'static [&'static str],
    version_args: &'static [&'static str],
    extra_dirs: &'static [&'static str],
}

/// Built-in slugged categories, in display order.
const BUILTIN_CATEGORIES: &[BuiltinCategory] = &[
    BuiltinCategory {
        slug: "claude-code",
        name: "Claude Code CLI",
        group: "agent-cli",
        description: "Anthropic's Claude Code CLI (`claude`), used by Claude CLI and SDK agents.",
        binaries: &["claude"],
        version_args: &["--version"],
        extra_dirs: &[
            "~/.claude/local",
            "~/.local/bin",
            "~/.nvm/versions/node/*/bin",
            "~/.fnm/node-versions/*/installation/bin",
            "~/.volta/bin",
        ],
    },
    BuiltinCategory {
        slug: "codex",
        name: "Codex CLI",
        group: "agent-cli",
        description: "OpenAI's Codex CLI (`codex`), used by Codex agents.",
        binaries: &["codex"],
        version_args: &["--version"],
        extra_dirs: &[
            "~/.local/bin",
            "~/.nvm/versions/node/*/bin",
            "~/.fnm/node-versions/*/installation/bin",
            "~/.volta/bin",
        ],
    },
    BuiltinCategory {
        slug: "antigravity",
        name: "Antigravity CLI",
        group: "agent-cli",
        description: "Google Antigravity CLI (`agy`), used by Antigravity agents.",
        binaries: &["agy"],
        version_args: &["--version"],
        extra_dirs: &["~/.local/bin"],
    },
    BuiltinCategory {
        slug: "gemini-cli",
        name: "Gemini CLI",
        group: "agent-cli",
        description: "Google's Gemini CLI (`gemini`).",
        binaries: &["gemini"],
        version_args: &["--version"],
        extra_dirs: &[
            "~/.local/bin",
            "~/.nvm/versions/node/*/bin",
            "~/.fnm/node-versions/*/installation/bin",
            "~/.volta/bin",
        ],
    },
    BuiltinCategory {
        slug: "opencode",
        name: "OpenCode CLI",
        group: "agent-cli",
        description: "OpenCode terminal coding agent (`opencode`).",
        binaries: &["opencode"],
        version_args: &["--version"],
        extra_dirs: &["~/.opencode/bin", "~/.local/bin"],
    },
    BuiltinCategory {
        slug: "ollama",
        name: "Ollama",
        group: "llm",
        description: "Local model runner (`ollama`) for running open-weight LLMs on this machine.",
        binaries: &["ollama"],
        version_args: &["--version"],
        extra_dirs: &["/Applications/Ollama.app/Contents/Resources"],
    },
    BuiltinCategory {
        slug: "llama-cpp",
        name: "llama.cpp",
        group: "llm",
        description: "Local LLM inference engine (`llama`, `llama-server`, `llama-cli`) for running GGUF models.",
        binaries: &["llama", "llama-server", "llama-cli"],
        version_args: &["--version"],
        extra_dirs: &["~/.llama-app", "~/.local/bin"],
    },
    BuiltinCategory {
        slug: "bun",
        name: "Bun",
        group: "runtime",
        description: "JavaScript/TypeScript runtime (`bun`) powering ADI dashboards, triggers and TsCode.",
        binaries: &["bun"],
        version_args: &["--version"],
        extra_dirs: &["~/.bun/bin"],
    },
    BuiltinCategory {
        slug: "node",
        name: "Node.js",
        group: "runtime",
        description: "Node.js runtime (`node`) for JavaScript tooling and MCP servers.",
        binaries: &["node"],
        version_args: &["--version"],
        extra_dirs: &[
            "~/.nvm/versions/node/*/bin",
            "~/.fnm/node-versions/*/installation/bin",
            "~/.volta/tools/image/node/*/bin",
            "~/.asdf/installs/nodejs/*/bin",
            "~/.local/share/mise/installs/node/*/bin",
        ],
    },
    BuiltinCategory {
        slug: "python",
        name: "Python 3",
        group: "runtime",
        description: "Python 3 interpreter (`python3`) used by PyCode and helper runners.",
        binaries: &["python3"],
        version_args: &["--version"],
        extra_dirs: &[
            "~/.pyenv/versions/*/bin",
            "~/.local/share/uv/python/*/bin",
            "~/.asdf/installs/python/*/bin",
            "~/.local/share/mise/installs/python/*/bin",
        ],
    },
    BuiltinCategory {
        slug: "uv",
        name: "uv",
        group: "runtime",
        description: "Fast Python package and environment manager (`uv`).",
        binaries: &["uv"],
        version_args: &["--version"],
        extra_dirs: &["~/.local/bin", "~/.cargo/bin"],
    },
    BuiltinCategory {
        slug: "git",
        name: "Git",
        group: "dev-tool",
        description: "Version control (`git`) used by workspaces, projects and marketplace installs.",
        binaries: &["git"],
        version_args: &["--version"],
        extra_dirs: &[],
    },
    BuiltinCategory {
        slug: "gh",
        name: "GitHub CLI",
        group: "dev-tool",
        description: "GitHub command-line tool (`gh`).",
        binaries: &["gh"],
        version_args: &["--version"],
        extra_dirs: &[],
    },
    BuiltinCategory {
        slug: "docker",
        name: "Docker",
        group: "dev-tool",
        description: "Container CLI (`docker`).",
        binaries: &["docker"],
        version_args: &["--version"],
        extra_dirs: &["/Applications/Docker.app/Contents/Resources/bin"],
    },
    BuiltinCategory {
        slug: "ripgrep",
        name: "ripgrep",
        group: "dev-tool",
        description: "Fast code search (`rg`).",
        binaries: &["rg"],
        version_args: &["--version"],
        extra_dirs: &["~/.cargo/bin"],
    },
];

/// Errors returned by [`SoftwareRegistry`] operations.
#[derive(Debug)]
pub enum SoftwareError {
    /// Invalid category slug, entry id, or missing required field.
    Invalid(String),
    /// Underlying store read/write failure.
    Config(ConfigError),
}

impl fmt::Display for SoftwareError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Invalid(msg) => f.write_str(msg),
            Self::Config(err) => err.fmt(f),
        }
    }
}

impl std::error::Error for SoftwareError {}

impl From<ConfigError> for SoftwareError {
    fn from(value: ConfigError) -> Self {
        Self::Config(value)
    }
}

/// Whether an installation was found automatically or added by the user.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum InstallOrigin {
    /// Discovered by scanning `PATH` and known install locations.
    #[default]
    Detected,
    /// Added explicitly by the user in `software/config.toml`.
    Manual,
}

/// One slugged category in the catalog (built-in or user-defined).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SoftwareCategory {
    /// Machine slug (`claude-code`, `codex`, `antigravity`, or a user slug).
    pub slug: String,
    /// Human-readable display name (`Claude Code CLI`).
    pub name: String,
    /// Grouping (`agent-cli` | `llm` | `runtime` | `dev-tool` | `custom`).
    pub group: String,
    /// Short explanation of what this software is used for.
    #[serde(default)]
    pub description: String,
    /// Default executable names scanned for this category (empty for custom categories).
    #[serde(default)]
    pub binaries: Vec<String>,
    /// Whether this category ships with ADI or was defined by a manual entry.
    pub builtin: bool,
    /// The chosen default installation id for this category, if any.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_id: Option<String>,
}

/// One concrete installation/source of a software category.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SoftwareInstall {
    /// Stable identifier (e.g. `auto:claude-code:local-bin-claude` or a manual id).
    pub id: String,
    /// Category slug this installation provides.
    pub category: String,
    /// Display label (`Homebrew`, `nvm · v22.14.0`, or user-chosen label).
    pub label: String,
    /// Executable path as discovered or configured.
    pub path: String,
    /// Canonical path when `path` is a symlink pointing elsewhere.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resolved_path: Option<String>,
    /// Detected or configured source kind (`homebrew`, `nvm`, `bun`, `local`, `system`, `manual`, …).
    pub source: String,
    /// `detected` or `manual`.
    pub origin: InstallOrigin,
    /// First non-empty line of the version probe, if it succeeded.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
    /// Whether the executable currently exists and is executable on disk.
    pub available: bool,
    /// Whether this entry is the resolved default for its category.
    pub is_default: bool,
    /// Fixed leading arguments (manual entries only).
    #[serde(default)]
    pub args: Vec<String>,
    /// Extra environment variables (manual entries only).
    #[serde(default)]
    pub env: BTreeMap<String, String>,
    /// Version probe flags used for manual entries (defaults to `["--version"]`).
    #[serde(default)]
    pub version_args: Vec<String>,
    /// Optional user notes (manual entries only).
    #[serde(default)]
    pub notes: String,
}

/// Complete snapshot of categories and installations on this machine.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SoftwareSnapshot {
    pub categories: Vec<SoftwareCategory>,
    pub installs: Vec<SoftwareInstall>,
    pub scanned_at: u64,
}

/// Result of probing a single executable path on demand.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ProbeResult {
    pub path: String,
    pub expanded_path: String,
    pub exists: bool,
    pub executable: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resolved_path: Option<String>,
    pub source: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

/// User-defined custom category metadata stored in `software/config.toml`.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct CustomCategory {
    pub slug: String,
    pub name: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub description: String,
}

/// Manually configured installation stored in `software/config.toml`.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct ManualSoftware {
    pub id: String,
    pub category: String,
    pub label: String,
    pub path: String,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub args: Vec<String>,
    #[serde(skip_serializing_if = "BTreeMap::is_empty")]
    pub env: BTreeMap<String, String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub version_args: Vec<String>,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub notes: String,
    pub created_at: u64,
    pub updated_at: u64,
}

/// Persisted contents of `<store>/software/config.toml`.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct SoftwareConfig {
    /// Category slug -> preferred installation id (detected or manual).
    #[serde(skip_serializing_if = "BTreeMap::is_empty")]
    pub defaults: BTreeMap<String, String>,
    /// User-added manual software installations.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub manual: Vec<ManualSoftware>,
    /// Optional metadata for custom user-defined categories.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub categories: Vec<CustomCategory>,
}

/// Cached probe result for one manual installation so cached reads and config mutations
/// (`set_default`, `delete_manual`) never spawn subprocesses for unchanged manual entries.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(default)]
struct CachedManualProbe {
    id: String,
    path: String,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    version_args: Vec<String>,
    available: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    resolved_path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    version: Option<String>,
}

/// Persisted scan cache in `<store>/software/cache.toml`.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(default)]
struct SoftwareCache {
    /// Unix epoch seconds when the last full system scan completed.
    scanned_at: u64,
    /// Auto-detected installations from the last full system scan.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    detected: Vec<SoftwareInstall>,
    /// Cached probe results for manual entries.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    manual_probes: Vec<CachedManualProbe>,
}

/// Guard ensuring at most one background cache refresh runs at a time per process.
static BACKGROUND_REFRESHING: AtomicBool = AtomicBool::new(false);

struct RefreshGuard;

impl Drop for RefreshGuard {
    fn drop(&mut self) {
        BACKGROUND_REFRESHING.store(false, Ordering::Release);
    }
}

/// Reusable entry point for software detection, manual overrides, and category resolution.
#[derive(Debug, Clone)]
pub struct SoftwareRegistry {
    config: Config,
    /// Optional override for search directories (used in unit tests to isolate from the host).
    search_dirs_override: Option<Vec<PathBuf>>,
    /// Skip built-in `extra_dirs` expansion when `search_dirs_override` is set.
    isolated: bool,
}

impl SoftwareRegistry {
    /// Open against the default ADI store (`Config::open()`).
    #[must_use]
    pub fn open() -> Self {
        Self::with_config(Config::open())
    }

    /// Open against an explicit [`Config`] store.
    #[must_use]
    pub fn with_config(config: Config) -> Self {
        if let Some(raw) = std::env::var_os(SOFTWARE_SEARCH_DIRS_ENV) {
            let dirs: Vec<PathBuf> = std::env::split_paths(&raw)
                .filter(|p| !p.as_os_str().is_empty())
                .collect();
            return Self {
                config,
                search_dirs_override: Some(dirs),
                isolated: true,
            };
        }
        Self {
            config,
            search_dirs_override: None,
            isolated: false,
        }
    }

    /// Restrict auto-detection to explicit directories (primarily for deterministic testing).
    #[must_use]
    pub fn with_search_dirs(mut self, dirs: Vec<PathBuf>) -> Self {
        self.search_dirs_override = Some(dirs);
        self.isolated = true;
        self
    }

    fn config_file(&self) -> crate::ConfigFile<SoftwareConfig> {
        self.config.module(SOFTWARE_MODULE).file(CONFIG_FILE)
    }

    fn cache_file(&self) -> crate::ConfigFile<SoftwareCache> {
        self.config.module(SOFTWARE_MODULE).file(CACHE_FILE)
    }

    fn load_cache(&self) -> Option<SoftwareCache> {
        let cache = self.cache_file().load().ok()?;
        (cache.scanned_at > 0).then_some(cache)
    }

    fn save_cache(&self, cache: &SoftwareCache) {
        // Cache writes are best-effort; a read-only or temporary store failure must not break reads.
        let _ = self.cache_file().save(cache);
    }

    /// Read the stored configuration, defaulting to empty when the file does not exist yet.
    ///
    /// # Errors
    /// Returns [`SoftwareError::Config`] if the TOML file exists but cannot be parsed.
    pub fn load_config(&self) -> Result<SoftwareConfig, SoftwareError> {
        Ok(self.config_file().load_or_default()?)
    }

    /// Atomically write the stored configuration.
    ///
    /// # Errors
    /// Returns [`SoftwareError::Config`] on I/O or serialization errors.
    pub fn save_config(&self, cfg: &SoftwareConfig) -> Result<(), SoftwareError> {
        self.config_file().save(cfg)?;
        Ok(())
    }

    /// Scan the machine and merge detected installations with manual entries and saved defaults.
    /// Always performs a fresh system scan and updates `<store>/software/cache.toml`.
    ///
    /// # Errors
    /// Returns [`SoftwareError::Config`] if the persisted configuration is unreadable.
    pub fn snapshot(&self) -> Result<SoftwareSnapshot, SoftwareError> {
        let stored = self.load_config()?;
        let base_dirs = self.base_search_dirs();
        let home_dir = home();
        let home_ref: &Path = &home_dir;

        // 1. Collect auto-detected candidates for every built-in category.
        let mut raw_detected: Vec<DetectedCandidate> = Vec::new();
        for cat in BUILTIN_CATEGORIES {
            let candidates = discover_category_candidates(cat, &base_dirs, home_ref, self.isolated);
            raw_detected.extend(candidates);
        }

        // 2. Collect manual entries to probe alongside detected binaries.
        let manual_entries = stored.manual.clone();

        // 3. Probe versions in parallel so the whole scan completes in a few hundred milliseconds.
        let (detected_installs, manual_installs) = std::thread::scope(|scope| {
            let det_handles: Vec<_> = raw_detected
                .into_iter()
                .map(|cand| {
                    scope.spawn(move || {
                        let version = probe_version(&cand.path, cand.version_args);
                        SoftwareInstall {
                            version,
                            ..cand.into_install(home_ref)
                        }
                    })
                })
                .collect();

            let man_handles: Vec<_> = manual_entries
                .into_iter()
                .map(|entry| scope.spawn(move || probe_manual_entry(entry, home_ref)))
                .collect();

            let mut det = Vec::with_capacity(det_handles.len());
            for handle in det_handles {
                if let Ok(item) = handle.join() {
                    det.push(item);
                }
            }
            let mut man = Vec::with_capacity(man_handles.len());
            for handle in man_handles {
                if let Ok(item) = handle.join() {
                    man.push(item);
                }
            }
            (det, man)
        });

        let scanned_at = now_unix();
        let cache = SoftwareCache {
            scanned_at,
            detected: detected_installs.clone(),
            manual_probes: manual_installs
                .iter()
                .map(CachedManualProbe::from_install)
                .collect(),
        };
        self.save_cache(&cache);

        Ok(assemble_snapshot(
            &stored,
            detected_installs,
            manual_installs,
            scanned_at,
        ))
    }

    /// Return a snapshot backed by `<store>/software/cache.toml` merged with the live
    /// `<store>/software/config.toml` (manual entries, custom categories, and defaults).
    ///
    /// Falls back to a full [`snapshot`](Self::snapshot) only when no cache exists yet.
    /// Any manual entry that was added or had its path/version flags edited since the last scan
    /// is probed individually without rescanning the whole machine.
    ///
    /// # Errors
    /// Returns [`SoftwareError::Config`] if the persisted configuration is unreadable.
    pub fn cached_snapshot(&self) -> Result<SoftwareSnapshot, SoftwareError> {
        let Some(mut cache) = self.load_cache() else {
            return self.snapshot();
        };
        let stored = self.load_config()?;
        let home_dir = home();
        let home_ref: &Path = &home_dir;

        let mut detected_installs = cache.detected.clone();
        for inst in &mut detected_installs {
            inst.is_default = false;
        }

        let mut manual_installs = Vec::with_capacity(stored.manual.len());
        let mut to_probe: Vec<ManualSoftware> = Vec::new();
        for entry in &stored.manual {
            if let Some(hit) = cache.manual_probes.iter().find(|p| {
                p.id == entry.id && p.path == entry.path && p.version_args == entry.version_args
            }) {
                manual_installs.push(manual_install_from_probe(entry.clone(), hit));
            } else {
                to_probe.push(entry.clone());
            }
        }

        let probes_dirty = !to_probe.is_empty() || cache.manual_probes.len() != stored.manual.len();
        if !to_probe.is_empty() {
            let probed: Vec<SoftwareInstall> = std::thread::scope(|scope| {
                let handles: Vec<_> = to_probe
                    .into_iter()
                    .map(|entry| scope.spawn(move || probe_manual_entry(entry, home_ref)))
                    .collect();
                let mut out = Vec::with_capacity(handles.len());
                for handle in handles {
                    if let Ok(item) = handle.join() {
                        out.push(item);
                    }
                }
                out
            });
            manual_installs.extend(probed);
        }

        if probes_dirty {
            cache.manual_probes = manual_installs
                .iter()
                .map(CachedManualProbe::from_install)
                .collect();
            self.save_cache(&cache);
        }

        Ok(assemble_snapshot(
            &stored,
            detected_installs,
            manual_installs,
            cache.scanned_at,
        ))
    }

    /// If the cached snapshot is older than [`CACHE_STALE_SECS`], kick off a single non-blocking
    /// background rescan so the next read gets fresh data without stalling the caller.
    pub fn refresh_cache_if_stale(&self, scanned_at: u64) {
        if self.isolated || now_unix().saturating_sub(scanned_at) < CACHE_STALE_SECS {
            return;
        }
        if BACKGROUND_REFRESHING
            .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .is_err()
        {
            return;
        }
        let registry = self.clone();
        if std::thread::Builder::new()
            .name("adi-software-refresh".into())
            .spawn(move || {
                let _guard = RefreshGuard;
                let _ = registry.snapshot();
            })
            .is_err()
        {
            BACKGROUND_REFRESHING.store(false, Ordering::Release);
        }
    }

    /// Resolve the preferred available installation for a slugged category (e.g. `"claude-code"`,
    /// `"codex"`, `"antigravity"`, `"bun"`). Intended as the primary entry point for other ADI
    /// crates.
    ///
    /// Only looks at files, so it is cheap enough for every launch and every request. The
    /// `version` in the answer is the one the last scan read, or `None` if no scan saw this
    /// installation.
    #[must_use]
    pub fn resolve(&self, category: &str) -> Option<SoftwareInstall> {
        let stored = self.load_config().ok()?;
        self.look_up(&stored, category, |item| {
            item.is_default && item.category == category
        })
    }

    /// Resolve a specific installation by its stable id (e.g. `"auto:claude-code:..."` or
    /// `"manual:codex:..."`). Checks persisted manual entries first, and the auto-detected sources
    /// when the id is not one of those. Like [`resolve`](Self::resolve), it starts no program.
    #[must_use]
    pub fn resolve_id(&self, category: &str, id: &str) -> Option<SoftwareInstall> {
        let id = id.trim();
        if id.is_empty() {
            return None;
        }
        let stored = self.load_config().ok()?;
        let home_dir = home();
        if let Some(entry) = stored
            .manual
            .iter()
            .find(|m| m.id == id && (category.is_empty() || m.category == category))
        {
            let expanded = expand_tilde(&entry.path, &home_dir);
            let available = is_executable_file(&expanded);
            if !available {
                return None;
            }
            let canonical = expanded
                .canonicalize()
                .ok()
                .filter(|c| c != &expanded)
                .map(|c| c.to_string_lossy().into_owned());
            let is_default = stored.defaults.get(&entry.category).map(String::as_str) == Some(id);
            return Some(SoftwareInstall {
                id: entry.id.clone(),
                category: entry.category.clone(),
                label: if entry.label.trim().is_empty() {
                    "Manual".to_string()
                } else {
                    entry.label.clone()
                },
                origin: InstallOrigin::Manual,
                source: "manual".to_string(),
                path: expanded.to_string_lossy().into_owned(),
                resolved_path: canonical,
                version: None,
                args: entry.args.clone(),
                env: entry.env.clone(),
                version_args: entry.version_args.clone(),
                notes: entry.notes.clone(),
                available: true,
                is_default,
            });
        }
        self.look_up(&stored, category, |item| item.id == id)
    }

    /// The first available installation `wanted` accepts, out of what a [`snapshot`](Self::snapshot)
    /// would list for `category`, or for every category when it is empty.
    ///
    /// Which one that is depends on nothing but files and `stored`, so unlike a scan this runs no
    /// `--version`. A scan starts every program on the machine and takes seconds.
    fn look_up(
        &self,
        stored: &SoftwareConfig,
        category: &str,
        wanted: impl Fn(&SoftwareInstall) -> bool,
    ) -> Option<SoftwareInstall> {
        let home_dir = home();
        let base_dirs = self.base_search_dirs();
        let in_scope = |slug: &str| category.is_empty() || slug == category;

        let detected = BUILTIN_CATEGORIES
            .iter()
            .filter(|cat| in_scope(cat.slug))
            .flat_map(|cat| discover_category_candidates(cat, &base_dirs, &home_dir, self.isolated))
            .map(|found| found.into_install(&home_dir))
            .collect();
        let manual = stored
            .manual
            .iter()
            .filter(|entry| in_scope(&entry.category))
            .map(|entry| manual_install(entry.clone(), &home_dir))
            .collect();

        let mut found = assemble_snapshot(stored, detected, manual, 0)
            .installs
            .into_iter()
            .find(|item| item.available && wanted(item))?;
        found.version = self.load_cache().and_then(|scan| scan.version_of(&found));
        Some(found)
    }

    /// Resolve the operator's explicitly saved default for `category` from `software/config.toml`,
    /// returning `None` immediately (without scanning the filesystem) when no default override was
    /// stored for that category.
    #[must_use]
    pub fn explicit_default(&self, category: &str) -> Option<SoftwareInstall> {
        let stored = self.load_config().ok()?;
        let default_id = stored.defaults.get(category)?;
        self.resolve_id(category, default_id)
    }

    /// List all installations (manual and detected) for a single category slug, default first.
    ///
    /// # Errors
    /// Returns [`SoftwareError::Config`] if the persisted configuration is unreadable.
    pub fn list_category(&self, category: &str) -> Result<Vec<SoftwareInstall>, SoftwareError> {
        let snapshot = self.snapshot()?;
        Ok(snapshot
            .installs
            .into_iter()
            .filter(|item| item.category == category)
            .collect())
    }

    /// Create or update a manual installation, optionally defining custom category metadata and/or
    /// marking it as the category's default.
    ///
    /// # Errors
    /// Returns [`SoftwareError::Invalid`] if the category slug, id, or path is invalid.
    pub fn save_manual(
        &self,
        mut entry: ManualSoftware,
        custom_category: Option<CustomCategory>,
        set_default: bool,
    ) -> Result<ManualSoftware, SoftwareError> {
        entry.category = normalize_slug(&entry.category);
        validate_slug(&entry.category, "category slug")?;

        entry.path = entry.path.trim().to_string();
        if entry.path.is_empty() {
            return Err(SoftwareError::Invalid(
                "Give the installation an executable path.".to_string(),
            ));
        }

        entry.label = entry.label.trim().to_string();
        entry.notes = entry.notes.trim().to_string();
        entry.args = entry
            .args
            .into_iter()
            .map(|a| a.trim().to_string())
            .filter(|a| !a.is_empty())
            .collect();
        entry.version_args = entry
            .version_args
            .into_iter()
            .map(|a| a.trim().to_string())
            .filter(|a| !a.is_empty())
            .collect();
        entry.env = entry
            .env
            .into_iter()
            .filter_map(|(k, v)| {
                let k = k.trim().to_string();
                (!k.is_empty()).then_some((k, v))
            })
            .collect();

        let mut cfg = self.load_config()?;
        let now = now_unix();

        let trimmed_id = entry.id.trim().to_string();
        if trimmed_id.is_empty() {
            let base = if entry.label.is_empty() {
                format!("manual-{}", entry.category)
            } else {
                format!("{}-{}", entry.category, normalize_slug(&entry.label))
            };
            let taken: BTreeSet<String> = cfg.manual.iter().map(|m| m.id.clone()).collect();
            entry.id = next_unique_id(&base, &taken);
        } else {
            if !valid_name(&trimmed_id) || trimmed_id.starts_with("auto:") {
                return Err(SoftwareError::Invalid(
                    "Manual entry id must use ASCII letters, digits, '.', '-' or '_'.".to_string(),
                ));
            }
            entry.id = trimmed_id;
        }

        if let Some(existing) = cfg.manual.iter_mut().find(|m| m.id == entry.id) {
            entry.created_at = existing.created_at;
            entry.updated_at = now;
            *existing = entry.clone();
        } else {
            entry.created_at = now;
            entry.updated_at = now;
            cfg.manual.push(entry.clone());
        }

        if let Some(mut custom) = custom_category {
            custom.slug = normalize_slug(&custom.slug);
            let is_builtin = BUILTIN_CATEGORIES.iter().any(|b| b.slug == custom.slug);
            if !is_builtin
                && !custom.slug.is_empty()
                && validate_slug(&custom.slug, "category slug").is_ok()
            {
                custom.name = custom.name.trim().to_string();
                custom.description = custom.description.trim().to_string();
                if let Some(existing) = cfg.categories.iter_mut().find(|c| c.slug == custom.slug) {
                    if !custom.name.is_empty() {
                        existing.name = custom.name;
                    }
                    if !custom.description.is_empty() {
                        existing.description = custom.description;
                    }
                } else {
                    cfg.categories.push(custom);
                }
            }
        }

        if set_default {
            cfg.defaults
                .insert(entry.category.clone(), entry.id.clone());
        }

        self.save_config(&cfg)?;
        Ok(entry)
    }

    /// Delete a manual installation by id. Returns `true` if one was removed.
    ///
    /// # Errors
    /// Returns [`SoftwareError::Config`] on store read/write failure.
    pub fn delete_manual(&self, id: &str) -> Result<bool, SoftwareError> {
        let id = id.trim();
        let mut cfg = self.load_config()?;
        let before = cfg.manual.len();
        cfg.manual.retain(|m| m.id != id);
        if cfg.manual.len() == before {
            return Ok(false);
        }
        // Clear any default pointing at the deleted entry and drop unused custom categories.
        cfg.defaults.retain(|_, v| v != id);
        let used_categories: BTreeSet<String> =
            cfg.manual.iter().map(|m| m.category.clone()).collect();
        cfg.categories.retain(|c| used_categories.contains(&c.slug));
        self.save_config(&cfg)?;
        Ok(true)
    }

    /// Set (or clear when `install_id` is `None`/empty) the preferred installation for `category`.
    ///
    /// # Errors
    /// Returns [`SoftwareError::Invalid`] for an invalid category slug.
    pub fn set_default(
        &self,
        category: &str,
        install_id: Option<&str>,
    ) -> Result<(), SoftwareError> {
        let slug = normalize_slug(category);
        validate_slug(&slug, "category slug")?;
        let mut cfg = self.load_config()?;
        match install_id.map(str::trim).filter(|id| !id.is_empty()) {
            Some(id) => {
                cfg.defaults.insert(slug, id.to_string());
            }
            None => {
                cfg.defaults.remove(&slug);
            }
        }
        self.save_config(&cfg)?;
        Ok(())
    }

    /// Verify a candidate executable path on demand (existence, executability, symlink target,
    /// detected source tag, and version output).
    #[must_use]
    pub fn probe_path(&self, raw_path: &str, version_args: &[String]) -> ProbeResult {
        let trimmed = raw_path.trim();
        let home_dir = home();
        if trimmed.is_empty() {
            return ProbeResult {
                path: String::new(),
                expanded_path: String::new(),
                exists: false,
                executable: false,
                resolved_path: None,
                source: "manual".to_string(),
                version: None,
                error: Some("Enter an executable path to check.".to_string()),
            };
        }
        let expanded = expand_tilde(trimmed, &home_dir);
        let exists = expanded.exists();
        let executable = is_executable_file(&expanded);
        let resolved_path = if exists {
            canonical_if_different(&expanded).map(|p| p.display().to_string())
        } else {
            None
        };
        let (source, _) = classify_source(&expanded, &home_dir);
        let args: Vec<&str> = if version_args.is_empty() {
            vec!["--version"]
        } else {
            version_args.iter().map(String::as_str).collect()
        };
        let version = if executable {
            probe_version(&expanded, &args)
        } else {
            None
        };
        let error = if !exists {
            Some(format!("No file found at {}.", expanded.display()))
        } else if expanded.is_dir() {
            Some(format!(
                "{} is a directory, not an executable.",
                expanded.display()
            ))
        } else if !executable {
            Some(format!(
                "{} exists but is not executable.",
                expanded.display()
            ))
        } else {
            None
        };
        ProbeResult {
            path: trimmed.to_string(),
            expanded_path: expanded.display().to_string(),
            exists,
            executable,
            resolved_path,
            source,
            version,
            error,
        }
    }

    fn base_search_dirs(&self) -> Vec<PathBuf> {
        if let Some(ref dirs) = self.search_dirs_override {
            return dirs.clone();
        }
        let mut dirs = Vec::new();
        let mut seen = BTreeSet::new();
        for part in std::env::split_paths(&augmented_path()) {
            if !part.as_os_str().is_empty() && seen.insert(part.clone()) {
                dirs.push(part);
            }
        }
        dirs
    }
}

impl SoftwareCache {
    /// The version the last scan read from `install`, matched by path as well as id so that a
    /// manual entry pointed at another program since does not carry the old one's version.
    fn version_of(&self, install: &SoftwareInstall) -> Option<String> {
        match install.origin {
            InstallOrigin::Detected => self
                .detected
                .iter()
                .find(|seen| seen.id == install.id && seen.path == install.path)
                .and_then(|seen| seen.version.clone()),
            InstallOrigin::Manual => self
                .manual_probes
                .iter()
                .find(|seen| {
                    seen.id == install.id
                        && seen.path == install.path
                        && seen.version_args == install.version_args
                })
                .and_then(|seen| seen.version.clone()),
        }
    }
}

impl CachedManualProbe {
    fn from_install(inst: &SoftwareInstall) -> Self {
        Self {
            id: inst.id.clone(),
            path: inst.path.clone(),
            version_args: inst.version_args.clone(),
            available: inst.available,
            resolved_path: inst.resolved_path.clone(),
            version: inst.version.clone(),
        }
    }
}

fn probe_manual_entry(entry: ManualSoftware, home_ref: &Path) -> SoftwareInstall {
    let mut install = manual_install(entry, home_ref);
    if install.available {
        let version_args: Vec<&str> = if install.version_args.is_empty() {
            vec!["--version"]
        } else {
            install.version_args.iter().map(String::as_str).collect()
        };
        install.version = probe_version(&expand_tilde(&install.path, home_ref), &version_args);
    }
    install
}

/// `entry` as an installation, without running it: `version` is left for the caller to fill in.
fn manual_install(entry: ManualSoftware, home_ref: &Path) -> SoftwareInstall {
    let expanded = expand_tilde(&entry.path, home_ref);
    let available = is_executable_file(&expanded);
    let resolved_path = if available {
        canonical_if_different(&expanded).map(|p| p.display().to_string())
    } else {
        None
    };
    let label = if entry.label.trim().is_empty() {
        entry.id.clone()
    } else {
        entry.label.clone()
    };
    SoftwareInstall {
        id: entry.id,
        category: entry.category,
        label,
        path: entry.path,
        resolved_path,
        source: "manual".to_string(),
        origin: InstallOrigin::Manual,
        version: None,
        available,
        is_default: false,
        args: entry.args,
        env: entry.env,
        version_args: entry.version_args,
        notes: entry.notes,
    }
}

fn manual_install_from_probe(entry: ManualSoftware, probe: &CachedManualProbe) -> SoftwareInstall {
    let label = if entry.label.trim().is_empty() {
        entry.id.clone()
    } else {
        entry.label.clone()
    };
    SoftwareInstall {
        id: entry.id,
        category: entry.category,
        label,
        path: entry.path,
        resolved_path: probe.resolved_path.clone(),
        source: "manual".to_string(),
        origin: InstallOrigin::Manual,
        version: probe.version.clone(),
        available: probe.available,
        is_default: false,
        args: entry.args,
        env: entry.env,
        version_args: entry.version_args,
        notes: entry.notes,
    }
}

fn assemble_snapshot(
    stored: &SoftwareConfig,
    detected_installs: Vec<SoftwareInstall>,
    manual_installs: Vec<SoftwareInstall>,
    scanned_at: u64,
) -> SoftwareSnapshot {
    // Merge manual entries first, then detected installs.
    let mut installs = Vec::with_capacity(manual_installs.len() + detected_installs.len());
    installs.extend(manual_installs);
    installs.extend(detected_installs);

    // Build category list: all built-in categories + any custom categories referenced by
    // `stored.categories` or `stored.manual`.
    let mut categories: Vec<SoftwareCategory> = BUILTIN_CATEGORIES
        .iter()
        .map(|cat| SoftwareCategory {
            slug: cat.slug.to_string(),
            name: cat.name.to_string(),
            group: cat.group.to_string(),
            description: cat.description.to_string(),
            binaries: cat.binaries.iter().map(|b| (*b).to_string()).collect(),
            builtin: true,
            default_id: None,
        })
        .collect();

    let mut known_slugs: BTreeSet<String> = categories.iter().map(|c| c.slug.clone()).collect();
    for custom in &stored.categories {
        if !custom.slug.is_empty() && known_slugs.insert(custom.slug.clone()) {
            categories.push(SoftwareCategory {
                slug: custom.slug.clone(),
                name: if custom.name.trim().is_empty() {
                    humanize_slug(&custom.slug)
                } else {
                    custom.name.clone()
                },
                group: "custom".to_string(),
                description: custom.description.clone(),
                binaries: Vec::new(),
                builtin: false,
                default_id: None,
            });
        }
    }
    for inst in &installs {
        if known_slugs.insert(inst.category.clone()) {
            categories.push(SoftwareCategory {
                slug: inst.category.clone(),
                name: humanize_slug(&inst.category),
                group: "custom".to_string(),
                description: String::new(),
                binaries: Vec::new(),
                builtin: false,
                default_id: None,
            });
        }
    }

    // Resolve default installation per category: explicit default if it still exists and is
    // available, else the first available installation for that category.
    for category in &mut categories {
        let preferred = stored.defaults.get(&category.slug).cloned();
        let chosen_id = preferred
            .filter(|pref| {
                installs
                    .iter()
                    .any(|i| i.category == category.slug && i.id == *pref && i.available)
            })
            .or_else(|| {
                installs
                    .iter()
                    .find(|i| i.category == category.slug && i.available)
                    .map(|i| i.id.clone())
            });
        if let Some(ref chosen) = chosen_id {
            for inst in &mut installs {
                if inst.category == category.slug && inst.id == *chosen {
                    inst.is_default = true;
                }
            }
        }
        category.default_id = chosen_id;
    }

    // Sort installs within each category: default first, then available, then manual before
    // detected, then by label/path.
    installs.sort_by(|a, b| {
        a.category
            .cmp(&b.category)
            .then_with(|| b.is_default.cmp(&a.is_default))
            .then_with(|| b.available.cmp(&a.available))
            .then_with(|| {
                (a.origin != InstallOrigin::Manual).cmp(&(b.origin != InstallOrigin::Manual))
            })
            .then_with(|| a.label.cmp(&b.label))
            .then_with(|| a.path.cmp(&b.path))
    });

    SoftwareSnapshot {
        categories,
        installs,
        scanned_at,
    }
}

/// A candidate discovered before running its version probe.
struct DetectedCandidate {
    category: &'static str,
    path: PathBuf,
    resolved_path: Option<PathBuf>,
    version_args: &'static [&'static str],
}

impl DetectedCandidate {
    /// The found file as an installation, without running it: `version` is left for the caller to
    /// fill in.
    fn into_install(self, home_dir: &Path) -> SoftwareInstall {
        let (source, label) = classify_source(&self.path, home_dir);
        SoftwareInstall {
            id: detected_id(self.category, &self.path, home_dir),
            category: self.category.to_string(),
            label,
            path: self.path.display().to_string(),
            resolved_path: self.resolved_path.map(|p| p.display().to_string()),
            source,
            origin: InstallOrigin::Detected,
            version: None,
            available: true,
            is_default: false,
            args: Vec::new(),
            env: BTreeMap::new(),
            version_args: self.version_args.iter().map(|s| (*s).to_string()).collect(),
            notes: String::new(),
        }
    }
}

fn discover_category_candidates(
    cat: &BuiltinCategory,
    base_dirs: &[PathBuf],
    home_dir: &Path,
    isolated: bool,
) -> Vec<DetectedCandidate> {
    let mut search_dirs: Vec<PathBuf> = base_dirs.to_vec();
    if !isolated {
        for pattern in cat.extra_dirs {
            for dir in expand_dir_pattern(pattern, home_dir) {
                if !search_dirs.contains(&dir) {
                    search_dirs.push(dir);
                }
            }
        }
    }

    let mut out = Vec::new();
    let mut seen_paths: BTreeSet<PathBuf> = BTreeSet::new();
    let mut seen_canonical: BTreeSet<PathBuf> = BTreeSet::new();

    for dir in search_dirs {
        for bin in cat.binaries {
            let candidate = dir.join(bin);
            if !seen_paths.insert(candidate.clone()) {
                continue;
            }
            if !is_executable_file(&candidate) {
                continue;
            }
            let canonical = std::fs::canonicalize(&candidate).unwrap_or_else(|_| candidate.clone());
            if !seen_canonical.insert(canonical.clone()) {
                continue;
            }
            let resolved_path = (canonical != candidate).then_some(canonical);
            out.push(DetectedCandidate {
                category: cat.slug,
                path: candidate,
                resolved_path,
                version_args: cat.version_args,
            });
        }
    }
    out
}

/// Expand `~` and single `*` wildcards in directory patterns (e.g. `~/.nvm/versions/node/*/bin`).
fn expand_dir_pattern(pattern: &str, home_dir: &Path) -> Vec<PathBuf> {
    let expanded = expand_tilde(pattern, home_dir);
    let raw = expanded.to_string_lossy();
    if !raw.contains('*') {
        return if expanded.is_dir() {
            vec![expanded]
        } else {
            Vec::new()
        };
    }

    // Walk path segments expanding `*` one level at a time.
    let mut current = vec![PathBuf::new()];
    for comp in expanded.components() {
        let seg = comp.as_os_str().to_string_lossy();
        if seg == "*" {
            let mut next = Vec::new();
            for base in current {
                if let Ok(entries) = std::fs::read_dir(&base) {
                    let mut children: Vec<PathBuf> = entries
                        .flatten()
                        .map(|e| e.path())
                        .filter(|p| p.is_dir())
                        .collect();
                    children.sort();
                    next.extend(children);
                }
            }
            current = next;
        } else {
            for base in &mut current {
                base.push(comp.as_os_str());
            }
        }
    }
    current.into_iter().filter(|p| p.is_dir()).collect()
}

/// Expand a leading `~/` or `$HOME/` against `home_dir`.
#[must_use]
pub fn expand_tilde(raw: &str, home_dir: &Path) -> PathBuf {
    if let Some(rest) = raw.strip_prefix("~/") {
        return home_dir.join(rest);
    }
    if raw == "~" {
        return home_dir.to_path_buf();
    }
    if let Some(rest) = raw.strip_prefix("$HOME/") {
        return home_dir.join(rest);
    }
    PathBuf::from(raw)
}

fn canonical_if_different(path: &Path) -> Option<PathBuf> {
    let canon = std::fs::canonicalize(path).ok()?;
    (canon != path).then_some(canon)
}

#[cfg(unix)]
fn is_executable_file(path: &Path) -> bool {
    use std::os::unix::fs::PermissionsExt;
    match std::fs::metadata(path) {
        Ok(meta) => meta.is_file() && (meta.permissions().mode() & 0o111 != 0),
        Err(_) => false,
    }
}

#[cfg(not(unix))]
fn is_executable_file(path: &Path) -> bool {
    std::fs::metadata(path).is_ok_and(|meta| meta.is_file())
}

/// Run `<path> <args...>` with stdin closed and a hard timeout, returning the first non-empty
/// line of output.
fn probe_version(path: &Path, args: &[&str]) -> Option<String> {
    let mut cmd = Command::new(path);
    cmd.args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let mut child = cmd.spawn().ok()?;
    let deadline = Instant::now() + PROBE_TIMEOUT;

    loop {
        match child.try_wait() {
            Ok(Some(_)) => break,
            Ok(None) => {
                if Instant::now() >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    return None;
                }
                std::thread::sleep(Duration::from_millis(15));
            }
            Err(_) => {
                let _ = child.kill();
                let _ = child.wait();
                return None;
            }
        }
    }

    let output = child.wait_with_output().ok()?;
    let line =
        first_non_empty_line(&output.stdout).or_else(|| first_non_empty_line(&output.stderr))?;
    Some(truncate_chars(&line, MAX_VERSION_LEN))
}

fn first_non_empty_line(bytes: &[u8]) -> Option<String> {
    let text = String::from_utf8_lossy(bytes);
    text.lines()
        .map(str::trim)
        .find(|line| !line.is_empty())
        .map(ToString::to_string)
}

fn truncate_chars(text: &str, max: usize) -> String {
    if text.chars().count() <= max {
        return text.to_string();
    }
    let mut out: String = text.chars().take(max.saturating_sub(1)).collect();
    out.push('…');
    out
}

/// Classify a discovered binary path into `(source_tag, human_label)`.
fn classify_source(path: &Path, home_dir: &Path) -> (String, String) {
    let s = path.to_string_lossy();
    let home_str = home_dir.to_string_lossy();

    if s.starts_with("/opt/homebrew/") || s.starts_with("/usr/local/Cellar/") {
        return ("homebrew".into(), "Homebrew".into());
    }
    if let Some(idx) = s.find("/.nvm/versions/node/") {
        let rest = &s[idx + "/.nvm/versions/node/".len()..];
        let ver = rest.split('/').next().unwrap_or("node");
        return ("nvm".into(), format!("nvm · {ver}"));
    }
    if let Some(idx) = s.find("/.fnm/node-versions/") {
        let rest = &s[idx + "/.fnm/node-versions/".len()..];
        let ver = rest.split('/').next().unwrap_or("node");
        return ("fnm".into(), format!("fnm · {ver}"));
    }
    if s.contains("/.volta/") {
        return ("volta".into(), "Volta".into());
    }
    if let Some(idx) = s.find("/.pyenv/versions/") {
        let rest = &s[idx + "/.pyenv/versions/".len()..];
        let ver = rest.split('/').next().unwrap_or("python");
        return ("pyenv".into(), format!("pyenv · {ver}"));
    }
    if s.contains("/.local/share/mise/") {
        return ("mise".into(), "mise".into());
    }
    if s.contains("/.asdf/") {
        return ("asdf".into(), "asdf".into());
    }
    if s.contains("/.bun/bin/") {
        return ("bun".into(), "~/.bun/bin".into());
    }
    if s.contains("/.cargo/bin/") {
        return ("cargo".into(), "Cargo".into());
    }
    if s.contains("/.claude/local/") {
        return ("claude-local".into(), "~/.claude/local".into());
    }
    if s.contains("/.llama-app/") {
        return ("llama-app".into(), "Llama.app".into());
    }
    if s.contains("/.local/bin/") {
        return ("local".into(), "~/.local/bin".into());
    }
    if s.starts_with("/Applications/") {
        let app = s
            .strip_prefix("/Applications/")
            .and_then(|rest| rest.split('/').next())
            .unwrap_or("App");
        return ("app-bundle".into(), app.to_string());
    }
    if s.starts_with("/usr/local/bin/") {
        return ("usr-local".into(), "/usr/local/bin".into());
    }
    if s.starts_with("/usr/bin/") || s.starts_with("/bin/") {
        return ("system".into(), "System".into());
    }
    if let Some(rel) = s.strip_prefix(home_str.as_ref())
        && let Some(parent) = Path::new(rel).parent()
    {
        return ("home".into(), format!("~{}", parent.display()));
    }
    let dir = path
        .parent()
        .map_or_else(|| "PATH".into(), |p| p.display().to_string());
    ("path".into(), dir)
}

/// Deterministic identifier for an auto-detected installation so saved defaults stay stable.
fn detected_id(category: &str, path: &Path, home_dir: &Path) -> String {
    let raw = path.to_string_lossy();
    let home_str = home_dir.to_string_lossy();
    let compact = raw
        .strip_prefix(home_str.as_ref())
        .map_or_else(|| raw.to_string(), |rel| format!("home{rel}"));
    let slugged = normalize_slug(&compact);
    format!("auto:{category}:{slugged}")
}

/// Normalize a user-supplied category slug to lowercase kebab-case (`a-z`, `0-9`, `-`).
#[must_use]
pub fn normalize_slug(raw: &str) -> String {
    let mut out = String::new();
    for ch in raw.trim().chars() {
        if ch.is_ascii_alphanumeric() {
            out.push(ch.to_ascii_lowercase());
        } else if !out.is_empty() && !out.ends_with('-') {
            out.push('-');
        }
    }
    out.trim_matches('-').to_string()
}

fn validate_slug(slug: &str, kind: &str) -> Result<(), SoftwareError> {
    if slug.is_empty() {
        return Err(SoftwareError::Invalid(format!("A {kind} is required.")));
    }
    if slug.len() > 64 {
        return Err(SoftwareError::Invalid(format!(
            "The {kind} must be 64 characters or fewer."
        )));
    }
    if !slug
        .chars()
        .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-')
        || slug.starts_with('-')
        || slug.ends_with('-')
    {
        return Err(SoftwareError::Invalid(format!(
            "The {kind} must use lowercase letters, digits and hyphens."
        )));
    }
    Ok(())
}

fn humanize_slug(slug: &str) -> String {
    slug.split('-')
        .filter(|part| !part.is_empty())
        .map(|part| {
            let mut chars = part.chars();
            match chars.next() {
                Some(first) => format!("{}{}", first.to_ascii_uppercase(), chars.as_str()),
                None => String::new(),
            }
        })
        .collect::<Vec<_>>()
        .join(" ")
}

fn next_unique_id(base: &str, taken: &BTreeSet<String>) -> String {
    let base = normalize_slug(base);
    let base = if base.is_empty() {
        "manual".to_string()
    } else {
        base
    };
    if !taken.contains(&base) {
        return base;
    }
    for n in 2..1000 {
        let candidate = format!("{base}-{n}");
        if !taken.contains(&candidate) {
            return candidate;
        }
    }
    format!("{base}-{}", now_unix())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scratch(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "adi-config-software-{tag}-{}-{:?}",
            std::process::id(),
            std::thread::current().id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[cfg(unix)]
    fn write_script(dir: &Path, name: &str, script: &str) -> PathBuf {
        use std::os::unix::fs::PermissionsExt;
        std::fs::create_dir_all(dir).unwrap();
        let bin = dir.join(name);
        std::fs::write(&bin, script).unwrap();
        std::fs::set_permissions(&bin, std::fs::Permissions::from_mode(0o755)).unwrap();
        bin
    }

    #[cfg(unix)]
    fn write_fake_bin(dir: &Path, name: &str, version_output: &str) -> PathBuf {
        write_script(dir, name, &format!("#!/bin/sh\necho '{version_output}'\n"))
    }

    #[cfg(unix)]
    #[test]
    fn detects_multiple_sources_deduplicates_symlinks_and_resolves_default() {
        let root = scratch("multi");
        let store = Config::with_root(root.join("store"));
        let dir_a = root.join("bin-a");
        let dir_b = root.join("bin-b");
        let dir_c = root.join("bin-c");

        let claude_a = write_fake_bin(&dir_a, "claude", "2.1.0 (Claude Code)");
        let claude_b = write_fake_bin(&dir_b, "claude", "2.2.0-beta (Claude Code)");
        std::fs::create_dir_all(&dir_c).unwrap();
        std::os::unix::fs::symlink(&claude_a, dir_c.join("claude")).unwrap();

        let registry = SoftwareRegistry::with_config(store).with_search_dirs(vec![
            dir_a.clone(),
            dir_b.clone(),
            dir_c,
        ]);
        let snap = registry.snapshot().unwrap();
        let claudes: Vec<_> = snap
            .installs
            .iter()
            .filter(|i| i.category == "claude-code")
            .collect();
        // Symlink in dir_c points at claude_a, so only 2 distinct installs are reported.
        assert_eq!(claudes.len(), 2, "{claudes:?}");
        assert!(
            claudes
                .iter()
                .any(|i| i.version.as_deref() == Some("2.1.0 (Claude Code)"))
        );
        assert!(
            claudes
                .iter()
                .any(|i| i.version.as_deref() == Some("2.2.0-beta (Claude Code)"))
        );

        // Pick claude_b explicitly as default and verify `resolve` honors it.
        let second = claudes
            .iter()
            .find(|i| i.path == claude_b.display().to_string())
            .unwrap();
        registry
            .set_default("claude-code", Some(&second.id))
            .unwrap();
        let resolved = registry.resolve("claude-code").unwrap();
        assert_eq!(resolved.id, second.id);
        assert!(resolved.is_default);

        let _ = std::fs::remove_dir_all(&root);
    }

    #[cfg(unix)]
    #[test]
    fn saves_probes_and_deletes_manual_entries_including_custom_categories() {
        let root = scratch("manual");
        let store = Config::with_root(root.join("store"));
        let custom_dir = root.join("custom");
        let wrapper = write_fake_bin(&custom_dir, "my-aider", "aider 0.99.1");

        let registry = SoftwareRegistry::with_config(store).with_search_dirs(Vec::new());

        let probed = registry.probe_path(&wrapper.display().to_string(), &[]);
        assert!(probed.exists && probed.executable);
        assert_eq!(probed.version.as_deref(), Some("aider 0.99.1"));
        assert!(probed.error.is_none());

        let saved = registry
            .save_manual(
                ManualSoftware {
                    id: String::new(),
                    category: "Aider CLI".into(),
                    label: "Work Aider".into(),
                    path: wrapper.display().to_string(),
                    args: vec!["--no-auto-commits".into()],
                    env: [("AIDER_MODEL".into(), "opus".into())]
                        .into_iter()
                        .collect(),
                    version_args: Vec::new(),
                    notes: "Custom wrapper".into(),
                    created_at: 0,
                    updated_at: 0,
                },
                Some(CustomCategory {
                    slug: "aider-cli".into(),
                    name: "Aider CLI".into(),
                    description: "Terminal pair programmer".into(),
                }),
                true,
            )
            .unwrap();
        assert_eq!(saved.category, "aider-cli");
        assert!(!saved.id.is_empty());

        let snap = registry.snapshot().unwrap();
        let custom_cat = snap
            .categories
            .iter()
            .find(|c| c.slug == "aider-cli")
            .unwrap();
        assert!(!custom_cat.builtin);
        assert_eq!(custom_cat.name, "Aider CLI");
        assert_eq!(custom_cat.default_id.as_deref(), Some(saved.id.as_str()));

        let resolved = registry.resolve("aider-cli").unwrap();
        assert_eq!(resolved.origin, InstallOrigin::Manual);
        assert_eq!(resolved.version.as_deref(), Some("aider 0.99.1"));
        assert_eq!(resolved.args, vec!["--no-auto-commits"]);
        assert_eq!(
            resolved.env.get("AIDER_MODEL").map(String::as_str),
            Some("opus")
        );

        assert!(registry.delete_manual(&saved.id).unwrap());
        assert!(!registry.delete_manual(&saved.id).unwrap());
        assert!(registry.resolve("aider-cli").is_none());

        let _ = std::fs::remove_dir_all(&root);
    }

    #[cfg(unix)]
    #[test]
    fn cached_snapshot_reuses_scan_until_explicit_rescan_while_reflecting_config_changes() {
        let root = scratch("cache");
        let store = Config::with_root(root.join("store"));
        let dir_a = root.join("bin-a");
        let dir_b = root.join("bin-b");

        write_fake_bin(&dir_a, "claude", "2.1.0 (Claude Code)");
        let registry = SoftwareRegistry::with_config(store.clone())
            .with_search_dirs(vec![dir_a.clone(), dir_b.clone()]);

        // First cached_snapshot has no cache yet, so it scans and writes cache.toml.
        let first = registry.cached_snapshot().unwrap();
        assert!(
            store
                .module(SOFTWARE_MODULE)
                .file::<SoftwareCache>(CACHE_FILE)
                .exists()
        );
        let first_claudes: Vec<_> = first
            .installs
            .iter()
            .filter(|i| i.category == "claude-code")
            .collect();
        assert_eq!(first_claudes.len(), 1);

        // Add a second binary on disk; cached_snapshot should still serve the cached scan.
        write_fake_bin(&dir_b, "claude", "2.2.0 (Claude Code)");
        let cached = registry.cached_snapshot().unwrap();
        assert_eq!(cached.scanned_at, first.scanned_at);
        let cached_claudes: Vec<_> = cached
            .installs
            .iter()
            .filter(|i| i.category == "claude-code")
            .collect();
        assert_eq!(cached_claudes.len(), 1);

        // Manual entry added to config.toml appears immediately in cached_snapshot without rescan.
        let wrapper = write_fake_bin(&root.join("custom"), "my-claude", "2.9.0-custom");
        let saved = registry
            .save_manual(
                ManualSoftware {
                    id: String::new(),
                    category: "claude-code".into(),
                    label: "Custom Claude".into(),
                    path: wrapper.display().to_string(),
                    ..ManualSoftware::default()
                },
                None,
                true,
            )
            .unwrap();
        let after_save = registry.cached_snapshot().unwrap();
        assert_eq!(after_save.scanned_at, first.scanned_at);
        let manual = after_save
            .installs
            .iter()
            .find(|i| i.id == saved.id)
            .expect("manual entry present in cached snapshot");
        assert!(manual.is_default);
        assert_eq!(manual.version.as_deref(), Some("2.9.0-custom"));

        // Explicit snapshot() rescans the machine and picks up dir_b/claude too.
        let rescanned = registry.snapshot().unwrap();
        let rescanned_claudes: Vec<_> = rescanned
            .installs
            .iter()
            .filter(|i| i.category == "claude-code")
            .collect();
        assert_eq!(rescanned_claudes.len(), 3);

        let _ = std::fs::remove_dir_all(&root);
    }

    /// Every launch of an agent and every load of the panel's home page makes a lookup, so one
    /// must not start the programs it finds, let alone all the others on the machine.
    #[cfg(unix)]
    #[test]
    fn looking_up_a_program_starts_none() {
        let root = scratch("lookup-starts-none");
        let bin = root.join("bin");
        let log = root.join("started.log");
        let stub = |name: &str| {
            let script = format!(
                "#!/bin/sh\necho {name} >> '{}'\necho 1.0.0\n",
                log.display()
            );
            write_script(&bin, name, &script)
        };
        let claude = stub("claude").display().to_string();
        stub("codex");
        let registry = SoftwareRegistry::with_config(Config::with_root(root.join("store")))
            .with_search_dirs(vec![bin.clone()]);

        let found = registry.resolve("claude-code").unwrap();
        assert_eq!(found.path, claude);
        for category in ["claude-code", ""] {
            let by_id = registry.resolve_id(category, &found.id).unwrap();
            assert_eq!(by_id.path, claude, "in category {category:?}");
        }
        assert!(registry.resolve_id("codex", &found.id).is_none());
        registry
            .set_default("claude-code", Some(&found.id))
            .unwrap();
        let explicit = registry.explicit_default("claude-code").unwrap();
        assert_eq!(explicit.path, claude);

        let started = std::fs::read_to_string(&log).unwrap_or_default();
        assert_eq!(started, "", "lookups started programs");
        registry.snapshot().unwrap();
        assert!(log.exists(), "the stubs do leave a line when they run");

        let _ = std::fs::remove_dir_all(&root);
    }

    /// A lookup leaves out the version probes of a scan and nothing else: whichever installation a
    /// scan reports as the default is the one it answers with, field for field.
    #[cfg(unix)]
    #[test]
    fn a_lookup_answers_what_a_scan_reports() {
        let root = scratch("lookup-as-scan");
        let (dir_a, dir_b) = (root.join("bin-a"), root.join("bin-b"));
        write_fake_bin(&dir_a, "claude", "2.1.0");
        write_fake_bin(&dir_b, "claude", "2.2.0");
        write_fake_bin(&dir_b, "codex", "0.9.0");
        let registry = SoftwareRegistry::with_config(Config::with_root(root.join("store")))
            .with_search_dirs(vec![dir_a, dir_b]);

        let check = |when: &str| -> SoftwareSnapshot {
            let scan = registry.snapshot().unwrap();
            for category in &scan.categories {
                let slug = category.slug.as_str();
                let default = scan
                    .installs
                    .iter()
                    .find(|item| Some(&item.id) == category.default_id.as_ref());
                assert_eq!(registry.resolve(slug).as_ref(), default, "{when}: {slug}");
            }
            for item in &scan.installs {
                if item.origin == InstallOrigin::Detected {
                    let by_id = registry.resolve_id(&item.category, &item.id);
                    assert_eq!(by_id.as_ref(), Some(item), "{when}: {}", item.id);
                }
            }
            scan
        };
        let id_of = |scan: &SoftwareSnapshot, version: &str| -> String {
            let mut installs = scan.installs.iter();
            let found = installs.find(|item| item.version.as_deref() == Some(version));
            found.unwrap().id.clone()
        };

        let scan = check("nothing chosen");
        let second = id_of(&scan, "2.2.0");
        registry.set_default("claude-code", Some(&second)).unwrap();
        check("the second one chosen");

        let wrapper = write_fake_bin(&root.join("custom"), "my-claude", "2.9.0");
        let manual = ManualSoftware {
            category: "claude-code".into(),
            path: wrapper.display().to_string(),
            ..ManualSoftware::default()
        };
        registry.save_manual(manual, None, false).unwrap();
        check("a manual entry beside the chosen one");
        registry.set_default("claude-code", None).unwrap();
        let scan = check("a manual entry and nothing chosen");
        let manual = registry.resolve("claude-code").unwrap();
        assert_eq!(manual.id, id_of(&scan, "2.9.0"));

        std::fs::remove_file(&wrapper).unwrap();
        check("the manual entry's program gone");
        registry
            .set_default("claude-code", Some(&manual.id))
            .unwrap();
        check("the chosen program gone");

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn normalize_slug_produces_clean_kebab_case() {
        assert_eq!(normalize_slug("Claude Code CLI"), "claude-code-cli");
        assert_eq!(normalize_slug("  my_tool/v2  "), "my-tool-v2");
    }

    #[cfg(unix)]
    #[test]
    fn detects_llama_cpp_server_and_cli_under_llm_group() {
        let root = scratch("llama-cpp");
        let store = Config::with_root(root.join("store"));
        let bin_dir = root.join("bin");

        let llama = write_fake_bin(&bin_dir, "llama", "version: 1.1.0-dev (build 12970)");
        let server = write_fake_bin(&bin_dir, "llama-server", "version: 5000 (abc1234)");
        let cli = write_fake_bin(&bin_dir, "llama-cli", "version: 5000 (abc1234)");

        let registry = SoftwareRegistry::with_config(store).with_search_dirs(vec![bin_dir]);
        let snap = registry.snapshot().unwrap();

        let cat = snap
            .categories
            .iter()
            .find(|c| c.slug == "llama-cpp")
            .expect("llama-cpp built-in category present");
        assert_eq!(cat.name, "llama.cpp");
        assert_eq!(cat.group, "llm");
        assert!(cat.builtin);

        let installs: Vec<_> = snap
            .installs
            .iter()
            .filter(|i| i.category == "llama-cpp")
            .collect();
        assert_eq!(installs.len(), 3, "{installs:?}");
        assert!(
            installs
                .iter()
                .any(|i| i.path == llama.display().to_string())
        );
        assert!(
            installs
                .iter()
                .any(|i| i.path == server.display().to_string())
        );
        assert!(installs.iter().any(|i| i.path == cli.display().to_string()));

        // `llama` is listed first in `binaries`, so it becomes the automatic default.
        let resolved = registry.resolve("llama-cpp").unwrap();
        assert_eq!(resolved.path, llama.display().to_string());

        let (src, label) = classify_source(
            Path::new("/Users/alice/.llama-app/llama"),
            Path::new("/Users/alice"),
        );
        assert_eq!(src, "llama-app");
        assert_eq!(label, "Llama.app");

        let _ = std::fs::remove_dir_all(&root);
    }
}
