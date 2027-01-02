//! adi-tools — register, edit, and run *tools*: small CLIs an agent invokes. A pure library
//! (no CLI, no daemon) over the shared [`adi_config`] store, mirroring [`adi_projects`].
//!
//! Each tool is a directory under `~/.adi/mono/tools/<id>/` whose `config.toml` is a metadata
//! [`Manifest`]. A tool is either:
//!
//! * **owned** — its script lives in the store at `tools/<id>/script.<ext>`, created and edited
//!   through here; or
//! * **linked** — [`Manifest::linked_path`] points at an existing file on disk, which the store
//!   reads and (optionally) writes through to but never copies or deletes.
//!
//! Every active tool is also exposed as a `tools/.bin/<name>` shim — a tiny `sh` script that
//! `exec`s `adi-mono tools run <id> "$@"` — so an agent with that `.bin` on its `PATH` runs a
//! tool by name. The shims are regenerated from the manifests on every mutation.
//!
//! A tool's id is minted from its name ([`adi_config::mint`]), so `confirm-sync` is both what it
//! is called and where it lives. Ids minted before that rule are UUIDs and stay exactly as they
//! are; [`rename`](Tools::rename) is how one becomes a name, and the UUID it had keeps resolving
//! through the registry's alias index forever after — 75 agent definitions cite tool ids verbatim
//! in their `bin_tools`, and none of them may stop working because a tool was given a better name.
//!
//! ```
//! # let tmp = std::env::temp_dir().join(format!("adi-tools-doctest-{}", std::process::id()));
//! # let _ = std::fs::remove_dir_all(&tmp);
//! use adi_tools::Tools;
//!
//! # let store = Tools::with_config(adi_config::Config::with_root(&tmp));
//! // In real code: let store = Tools::open();
//! let tool = store.create_file("greet", None, "sh", None, Some("echo hi\n".into()))?;
//! assert_eq!(tool.manifest.name, "greet");
//! assert!(!tool.is_linked());
//! assert_eq!(store.read_script(&tool.id)?.trim(), "echo hi");
//!
//! store.archive(&tool.id)?;
//! assert!(store.get(&tool.id)?.unwrap().is_archived());
//! # std::fs::remove_dir_all(&tmp).ok();
//! # Ok::<(), adi_tools::Error>(())
//! ```

mod error;
mod help;
mod run;
mod system;
mod tool;

use adi_config::{Aliases, clean, optional};
use std::path::{Path, PathBuf};

use adi_config::{Config, ConfigFile, Module, now_unix};

pub use error::{Error, Result};
pub use help::ToolHelp;
pub use run::RunOutput;
pub use system::{SYS_AGENTS, SYS_ESCALATIONS, SYS_FACTS, SYS_KNOWLEDGE, SYS_KNOWLEDGE_ROOT};
pub use tool::{
    Manifest, RUNTIME_SH, RUNTIME_TS, Tool, normalize_runtime, runtime_ext, runtime_from_path,
    validate_runtime,
};

use tool::{CLI, validate_id};

/// The store module tools live under, the manifest file within each tool dir, the owned-script
/// stem, and the shim directory agents put on their `PATH`.
const TOOLS_MODULE: &str = "tools";
const MANIFEST_FILE: &str = "config.toml";
const SCRIPT_STEM: &str = "script";
const UI_FILE: &str = "ui.html";
const BIN_DIR: &str = ".bin";
/// The parent of the per-agent bin dirs (`tools/.agent-bin/<agent>`). Dot-prefixed so
/// [`Tools::list`] skips it, and separate from [`BIN_DIR`] so regenerating one never wipes the other.
const AGENT_BIN_DIR: &str = ".agent-bin";
/// How the file name of a shim that is still being written begins. A finished one is named by a
/// slug or an id, and neither can hold a `#`, so no tool's shim is ever mistaken for one of these.
const UNFINISHED_PREFIX: &str = ".#";
/// The age at which an unfinished shim is taken for the leavings of a sync that died, and removed.
/// A live one has its file renamed into place within an instant of writing it, and another sync
/// of the same directory must not remove it before that.
const UNFINISHED_MAX_AGE: std::time::Duration = std::time::Duration::from_secs(60);
/// The word a tool's id falls back to when its name has nothing sluggable in it.
const ID_FALLBACK: &str = "tool";

/// The tools registry: lists, reads, edits, and runs the per-tool manifests + scripts under the
/// `tools` module dir. Cheap to clone; all state is on disk.
#[derive(Debug, Clone)]
pub struct Tools {
    config: Config,
}

impl Default for Tools {
    fn default() -> Self {
        Self::open()
    }
}

impl Tools {
    /// Open the registry backed by the standard store (`~/.adi/mono`, honoring `$ADI_DIR`).
    #[must_use]
    pub fn open() -> Self {
        Self {
            config: Config::open(),
        }
    }

    /// Open the registry backed by a caller-supplied [`Config`] — for tests or alternate installs.
    #[must_use]
    pub fn with_config(config: Config) -> Self {
        Self { config }
    }

    /// The store this registry reads from.
    #[must_use]
    pub fn config(&self) -> &Config {
        &self.config
    }

    /// The `tools` directory: `~/.adi/mono/tools`.
    #[must_use]
    pub fn dir(&self) -> PathBuf {
        self.config.module(TOOLS_MODULE).dir().to_path_buf()
    }

    /// The shim directory agents add to their `PATH`: `~/.adi/mono/tools/.bin`. Holds one
    /// `sh` shim per active tool (regenerated by [`sync_bin`](Self::sync_bin)).
    #[must_use]
    pub fn bin_dir(&self) -> PathBuf {
        self.dir().join(BIN_DIR)
    }

    /// A tool's own directory: `tools/<id>`. Returns the path even if it doesn't exist yet.
    ///
    /// # Errors
    /// [`Error::InvalidId`] for an unsafe id — the security boundary before the id is joined onto
    /// the store path.
    pub fn tool_dir(&self, id: &str) -> Result<PathBuf> {
        Ok(self.dir().join(self.resolve(id)?))
    }

    /// The manifest file handle for `id`, at `tools/<id>/config.toml` (touches no disk).
    fn manifest_file(&self, id: &str) -> ConfigFile<Manifest> {
        self.module().file(&format!("{id}/{MANIFEST_FILE}"))
    }

    /// The `tools` module handle — the directory the manifests and the alias index share.
    fn module(&self) -> Module {
        self.config.module(TOOLS_MODULE)
    }

    /// The ids tools used to have, each pointing at the id it has now. See [`Aliases`].
    ///
    /// # Errors
    /// [`Error::Config`] if the index exists but can't be read or parsed.
    pub fn aliases(&self) -> Result<Aliases> {
        Ok(Aliases::load(&self.module())?)
    }

    /// The id `id` actually names: itself when a tool is registered under it, else what the alias
    /// index says the tool was renamed to, else `id` unchanged (so "no such tool" is reported
    /// against the id the caller typed rather than something it was silently rewritten to).
    ///
    /// This is the one place a legacy UUID becomes a current id, and every read and mutation path
    /// goes through it — which is what makes an old `bin_tools` entry, a stale shim, or a UUID out
    /// of somebody's shell history keep working after a rename.
    ///
    /// # Errors
    /// [`Error::InvalidId`] for an unsafe id, or [`Error::Config`] on an unreadable alias index.
    pub fn resolve(&self, id: &str) -> Result<String> {
        validate_id(id)?;
        if self.manifest_file(id).exists() {
            return Ok(id.to_string());
        }
        Ok(self.aliases()?.target(id).unwrap_or(id).to_string())
    }

    /// Whether anything occupies `id`: a tool's directory (registered or half-made by hand), or an
    /// id some tool was renamed away from. Both count, because minting an id that still resolves
    /// elsewhere would silently re-point every reference that names it.
    fn is_taken(&self, id: &str, aliases: &Aliases) -> bool {
        self.dir().join(id).exists() || aliases.is_alias(id)
    }

    /// Mint the id for a new tool called `name` — a slug of the name, uniquified against
    /// everything already taken. See [`adi_config::mint`].
    fn mint_id(&self, name: &str) -> Result<String> {
        let aliases = self.aliases()?;
        Ok(adi_config::mint(name, ID_FALLBACK, |candidate| {
            self.is_taken(candidate, &aliases)
        }))
    }

    /// Where a tool's script lives: the linked file for a linked tool, else the owned
    /// `tools/<id>/script.<ext>` in the store. Returns the path even if it doesn't exist.
    ///
    /// # Errors
    /// [`Error::InvalidId`] for an unsafe id, [`Error::NotFound`] when the tool isn't registered.
    pub fn script_path(&self, id: &str) -> Result<PathBuf> {
        let tool = self.require(id)?;
        Ok(self.script_path_of(&tool))
    }

    /// The script path of an already-loaded tool (no disk read) — see [`script_path`](Self::script_path).
    fn script_path_of(&self, tool: &Tool) -> PathBuf {
        match &tool.manifest.linked_path {
            Some(path) => PathBuf::from(path),
            None => self.dir().join(&tool.id).join(format!(
                "{SCRIPT_STEM}.{}",
                runtime_ext(&tool.manifest.runtime)
            )),
        }
    }

    /// Where a tool's optional UI snippet template lives (`tools/<id>/ui.html`).
    ///
    /// # Errors
    /// [`Error::InvalidId`] for an unsafe id, [`Error::NotFound`] when the tool isn't registered.
    pub fn ui_path(&self, id: &str) -> Result<PathBuf> {
        let tool = self.require(id)?;
        Ok(self.dir().join(&tool.id).join(UI_FILE))
    }

    /// Check directly on disk whether `tools/<resolved_id>/ui.html` is a non-empty file.
    fn ui_file_exists(&self, resolved_id: &str) -> bool {
        std::fs::metadata(self.dir().join(resolved_id).join(UI_FILE))
            .ok()
            .is_some_and(|meta| meta.is_file() && meta.len() > 0)
    }

    /// True if `id` has a non-empty `ui.html` snippet template on disk.
    #[must_use]
    pub fn has_ui(&self, id: &str) -> bool {
        self.ui_path(id)
            .ok()
            .and_then(|p| std::fs::metadata(p).ok())
            .is_some_and(|meta| meta.is_file() && meta.len() > 0)
    }

    /// Read a tool's optional `ui.html` snippet template, or `Ok(None)` if it has none.
    ///
    /// # Errors
    /// [`Error::InvalidId`], [`Error::NotFound`], or [`Error::Io`].
    pub fn read_ui(&self, id: &str) -> Result<Option<String>> {
        let path = self.ui_path(id)?;
        match std::fs::read_to_string(&path) {
            Ok(content) if !content.trim().is_empty() => Ok(Some(content)),
            Ok(_) => Ok(None),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(e) => Err(Error::Io(e)),
        }
    }

    /// Write or clear a tool's `ui.html` snippet template. Blank content removes the file.
    ///
    /// # Errors
    /// [`Error::InvalidId`], [`Error::NotFound`], or [`Error::Io`].
    pub fn write_ui(&self, id: &str, content: &str) -> Result<()> {
        let path = self.ui_path(id)?;
        if content.trim().is_empty() {
            match std::fs::remove_file(&path) {
                Ok(()) => Ok(()),
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
                Err(e) => Err(Error::Io(e)),
            }
        } else {
            std::fs::write(&path, content)?;
            Ok(())
        }
    }

    /// Every registered tool, sorted by id. A tool dir without a `config.toml` isn't registered
    /// yet and is skipped; a missing `tools/` dir yields an empty list.
    ///
    /// # Errors
    /// [`Error::Io`] on a directory read failure, or [`Error::Config`] if a manifest is invalid TOML.
    pub fn list(&self) -> Result<Vec<Tool>> {
        let Some(entries) = optional(std::fs::read_dir(self.dir()))? else {
            return Ok(Vec::new());
        };

        let mut tools = Vec::new();
        for entry in entries {
            let entry = entry?;
            if !entry.file_type()?.is_dir() {
                continue;
            }
            let Ok(id) = entry.file_name().into_string() else {
                continue;
            };
            // The `.bin` shim dir (and any other dotfile) is not a tool.
            if id.starts_with('.') || validate_id(&id).is_err() {
                continue;
            }
            let file = self.manifest_file(&id);
            if !file.exists() {
                continue;
            }
            let has_ui = self.ui_file_exists(&id);
            tools.push(Tool {
                id,
                manifest: file.load()?,
                has_ui,
            });
        }
        tools.sort_by(|a, b| a.id.cmp(&b.id));
        Ok(tools)
    }

    /// The tool with this id, or `None` if it isn't registered. `id` may be an id the tool no
    /// longer has (see [`resolve`](Self::resolve)); the returned [`Tool`] always carries the
    /// current one.
    ///
    /// # Errors
    /// [`Error::InvalidId`] for an unsafe id, or [`Error::Config`] if the manifest is invalid TOML.
    pub fn get(&self, id: &str) -> Result<Option<Tool>> {
        let id = self.resolve(id)?;
        let file = self.manifest_file(&id);
        if !file.exists() {
            return Ok(None);
        }
        let has_ui = self.ui_file_exists(&id);
        Ok(Some(Tool {
            id,
            manifest: file.load()?,
            has_ui,
        }))
    }

    /// Register a new **owned** tool under an id minted from its name: writes its `config.toml`
    /// and an executable script (from `content`, or a runtime starter when omitted), then
    /// regenerates the `.bin` shims. A blank `name` falls back to the minted id.
    ///
    /// # Errors
    /// [`Error::InvalidRuntime`] for an unknown runtime, or [`Error::Config`]/[`Error::Io`] on a
    /// write failure.
    pub fn create_file(
        &self,
        name: &str,
        description: Option<String>,
        runtime: &str,
        project: Option<String>,
        content: Option<String>,
    ) -> Result<Tool> {
        let runtime = validate_runtime(runtime)?;
        let name = clean(Some(name.to_string()));
        let id = self.mint_id(name.as_deref().unwrap_or_default())?;
        let manifest = Manifest {
            name: name.clone().unwrap_or_else(|| id.clone()),
            description: clean(description),
            runtime: runtime.to_string(),
            linked_path: None,
            project: clean(project),
            system: false,
            created_at: now_unix(),
            archived_at: None,
        };
        let tool = Tool {
            id: id.clone(),
            manifest,
            has_ui: false,
        };
        self.manifest_file(&id).save(&tool.manifest)?;
        let body = content.unwrap_or_else(|| starter(runtime, tool.display_name()));
        write_file(&self.script_path_of(&tool), &body)?;
        self.sync_bin()?;
        Ok(tool)
    }

    /// Register a new **linked** tool that points at an existing file `path` on disk under an id
    /// minted from its name: writes only a manifest (the file is never copied), then regenerates
    /// the `.bin` shims. `name` defaults to the file's stem, `runtime` is inferred from the
    /// extension when blank.
    ///
    /// # Errors
    /// [`Error::LinkedMissing`] when `path` doesn't exist, [`Error::InvalidRuntime`] for an
    /// explicit unknown runtime, or [`Error::Config`]/[`Error::Io`] on a write failure.
    pub fn link(
        &self,
        path: &str,
        name: Option<String>,
        runtime: Option<String>,
        description: Option<String>,
        project: Option<String>,
    ) -> Result<Tool> {
        let raw = PathBuf::from(path.trim());
        if !raw.exists() {
            return Err(Error::LinkedMissing(raw.display().to_string()));
        }
        // Store an absolute path so the shim/run resolve it regardless of the caller's cwd.
        let abs = std::fs::canonicalize(&raw).unwrap_or(raw);
        let runtime = match runtime.as_deref().map(str::trim).filter(|r| !r.is_empty()) {
            Some(r) => validate_runtime(r)?.to_string(),
            None => runtime_from_path(&abs.to_string_lossy()).to_string(),
        };
        let name = clean(name).unwrap_or_else(|| {
            abs.file_stem()
                .map(|s| s.to_string_lossy().into_owned())
                .unwrap_or_else(|| "tool".to_string())
        });

        let id = self.mint_id(&name)?;
        let manifest = Manifest {
            name,
            description: clean(description),
            runtime,
            linked_path: Some(abs.display().to_string()),
            project: clean(project),
            system: false,
            created_at: now_unix(),
            archived_at: None,
        };
        self.manifest_file(&id).save(&manifest)?;
        self.sync_bin()?;
        Ok(Tool {
            id,
            manifest,
            has_ui: false,
        })
    }

    /// The tool's script text — the owned `script.<ext>`, or the linked file's contents.
    ///
    /// # Errors
    /// [`Error::NotFound`] when unregistered, [`Error::LinkedMissing`] when a linked file is gone,
    /// or [`Error::Io`] on a read failure.
    pub fn read_script(&self, id: &str) -> Result<String> {
        let path = self.script_path(id)?;
        match std::fs::read_to_string(&path) {
            Ok(text) => Ok(text),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                Err(Error::LinkedMissing(path.display().to_string()))
            }
            Err(e) => Err(Error::Io(e)),
        }
    }

    /// Overwrite the tool's script — the owned `script.<ext>` in the store, or (for a linked tool)
    /// the linked file itself, since the user linked it to edit it here.
    ///
    /// # Errors
    /// [`Error::NotFound`] when unregistered, or [`Error::Io`] on a write failure.
    pub fn write_script(&self, id: &str, content: &str) -> Result<()> {
        let path = self.script_path(id)?;
        write_file(&path, content)
    }

    /// Archive a tool (soft delete), stamping `archived_at` and dropping its `.bin` shim so it can
    /// no longer be run by name. Idempotent: re-archiving keeps the original timestamp.
    ///
    /// # Errors
    /// [`Error::NotFound`] if unregistered, plus the usual id/config/io errors.
    pub fn archive(&self, id: &str) -> Result<Tool> {
        let mut tool = self.require(id)?;
        if tool.manifest.archived_at.is_none() {
            tool.manifest.archived_at = Some(now_unix());
            // `tool.id`, not `id`: the caller may have named the tool by an id it no longer has,
            // and writing the manifest back under that one would create a second, half-made tool.
            self.manifest_file(&tool.id).save(&tool.manifest)?;
            self.sync_bin()?;
        }
        Ok(tool)
    }

    /// Restore an archived tool, clearing `archived_at` and re-creating its `.bin` shim.
    /// Idempotent for an active tool.
    ///
    /// # Errors
    /// [`Error::NotFound`] if unregistered, plus the usual id/config/io errors.
    pub fn unarchive(&self, id: &str) -> Result<Tool> {
        let mut tool = self.require(id)?;
        if tool.manifest.archived_at.is_some() {
            tool.manifest.archived_at = None;
            self.manifest_file(&tool.id).save(&tool.manifest)?;
            self.sync_bin()?;
        }
        Ok(tool)
    }

    /// Permanently delete a tool's directory (its manifest and, for an owned tool, its script),
    /// then regenerate the `.bin` shims. A **linked** tool's target file is never touched — only
    /// the store's manifest dir is removed. A built-in **system** tool is protected: it cannot be
    /// hard-deleted (archive it to disable it instead). Returns `false` if the tool wasn't there.
    ///
    /// Every id the tool answered to goes with it: an alias to a deleted tool would hold that id
    /// reserved against a future mint for nobody's benefit, since the thing it pointed at is gone.
    ///
    /// # Errors
    /// [`Error::InvalidId`] for an unsafe id, [`Error::SystemProtected`] for a system tool, or
    /// [`Error::Io`] on a removal failure.
    pub fn remove(&self, id: &str) -> Result<bool> {
        let id = self.resolve(id)?;
        if self.get(&id)?.is_some_and(|t| t.is_system()) {
            return Err(Error::SystemProtected(id));
        }
        let dir = self.dir().join(&id);
        let removed = optional(std::fs::remove_dir_all(&dir))?.is_some();
        if removed {
            Aliases::forget(&self.module(), &id)?;
            self.sync_bin()?;
        }
        Ok(removed)
    }

    /// Give a tool a new id, leaving the old one resolving.
    ///
    /// The id *is* the tool's directory, so this moves it whole — the manifest and the owned
    /// script travel with it and nothing inside has to be rewritten — and then records the old id
    /// in the alias index. That second half is the point: a tool id is written down in places this
    /// crate cannot reach (an agent's `bin_tools`, a project's `.adi/hive.yaml`, a note, a shell
    /// history), and after this returns every one of them still names this tool.
    ///
    /// `from` may itself be an id the tool no longer has, so a rename can be corrected without
    /// first working out which id is current. Renaming to the id it already has is a no-op rather
    /// than an error: the caller asked for a state, and that state already holds.
    ///
    /// This is the *registry* half. Callers that own the whole store (`adi_core::rename_tool`)
    /// follow it into the agent definitions afterwards, so the new id is what those actually cost.
    ///
    /// A built-in **system** tool is protected, as it is from delete: its `sys-*` id is the handle
    /// the platform re-seeds it by ([`seed_system`](Self::seed_system)) and names in code, so a
    /// renamed one would simply be created again beside itself on the next start-up.
    ///
    /// # Errors
    /// [`Error::InvalidId`] for an unsafe id on either side, [`Error::NotFound`] if `from` names
    /// no tool, [`Error::SystemProtected`] for a system tool, [`Error::Exists`] if anything
    /// already occupies `to`, or [`Error::Io`] / [`Error::Config`] if the move or the index write
    /// fails.
    pub fn rename(&self, from: &str, to: &str) -> Result<Tool> {
        validate_id(to)?;
        let tool = self.require(from)?;
        if tool.id == to {
            return Ok(tool);
        }
        if tool.is_system() {
            return Err(Error::SystemProtected(tool.id));
        }
        // Refuse an occupied directory, not just a registered tool: an unregistered `tools/<to>`
        // somebody made by hand would otherwise swallow the moved tool as a child of itself.
        if self.is_taken(to, &self.aliases()?) {
            return Err(Error::Exists(to.to_string()));
        }
        std::fs::rename(self.dir().join(&tool.id), self.dir().join(to))?;
        Aliases::record(&self.module(), &tool.id, to)?;
        self.sync_bin()?;
        let has_ui = self.ui_file_exists(to);
        Ok(Tool {
            id: to.to_string(),
            manifest: tool.manifest,
            has_ui,
        })
    }

    /// Follow a project rename into this registry: every tool filed under `from` — archived ones
    /// too — is re-filed under `to`. Returns how many manifests changed.
    ///
    /// A project-scoped tool runs in its project's directory and against its project's database
    /// (see [`run`](Self::run) and `adi_config::Config::db_env`), so a tool left pointing at an id
    /// nothing answers to is a tool that runs in the wrong place. The shims are untouched: a
    /// tool's `.bin` name comes from its own name, never from its project.
    ///
    /// # Errors
    /// [`Error::Config`] if a manifest can't be written, plus everything [`list`](Self::list) can
    /// return.
    pub fn rename_project(&self, from: &str, to: &str) -> Result<usize> {
        let mut changed = 0;
        for mut tool in self.list()? {
            if tool.manifest.project.as_deref() != Some(from) {
                continue;
            }
            tool.manifest.project = Some(to.to_string());
            self.manifest_file(&tool.id).save(&tool.manifest)?;
            changed += 1;
        }
        Ok(changed)
    }

    /// Run a tool once and capture its combined output — the ▶ Run path. `working_dir` sets the
    /// process's cwd; `None` runs in the store root. `args` are forwarded to the script.
    ///
    /// Blocks until the tool exits, but for ten minutes at most, or as many seconds as
    /// `ADI_TOOL_RUN_TIMEOUT_SECONDS` says in the calling process's environment. A tool still
    /// running then is killed, with the processes under it, and comes back without an exit code.
    /// Only the first 1 MiB of each stream is kept. The output ends with a note if either happened.
    ///
    /// # Errors
    /// [`Error::NotFound`] when unregistered, [`Error::LinkedMissing`] when the script is gone, or
    /// [`Error::Launch`] when the interpreter can't be spawned.
    pub fn run(
        &self,
        id: &str,
        args: &[String],
        working_dir: Option<&std::path::Path>,
    ) -> Result<RunOutput> {
        let tool = self.require(id)?;
        let script = self.script_path_of(&tool);
        let root = self.config.root().to_path_buf();
        let cwd = working_dir.unwrap_or(&root);
        run::run_capture(&tool, &script, args, cwd, &self.config, run::limit())
    }

    /// Build the ready-to-spawn [`std::process::Command`] for a tool — the CLI's `tools run` path,
    /// which inherits the caller's stdio and forwards the exit code. Same resolution as
    /// [`run`](Self::run); the caller decides how to spawn it.
    ///
    /// # Errors
    /// [`Error::NotFound`] when unregistered, or [`Error::LinkedMissing`] when the script is gone.
    pub fn command(
        &self,
        id: &str,
        args: &[String],
        working_dir: Option<&std::path::Path>,
    ) -> Result<std::process::Command> {
        let tool = self.require(id)?;
        let script = self.script_path_of(&tool);
        let root = self.config.root().to_path_buf();
        let cwd = working_dir.unwrap_or(&root);
        run::command(&tool, &script, args, cwd, &self.config)
    }

    /// Ensure the built-in **system tools** exist — the adi-ecosystem CLIs (`adi-tasks`,
    /// `adi-projects`, …) that wrap `adi-mono` subcommands. Idempotent: a system tool is created
    /// (with its stable `sys-*` id, `system` flag, and wrapper script) only when absent, so a
    /// user's edits or a deliberate archive are preserved across calls. Returns whether anything
    /// was created. Does **not** regenerate any `.bin` — callers do that (see [`sync_bin`](Self::sync_bin)).
    ///
    /// # Errors
    /// [`Error::Config`]/[`Error::Io`] on a write failure.
    pub fn seed_system(&self) -> Result<bool> {
        let mut created = false;
        for sys in system::SYSTEM_TOOLS {
            let file = self.manifest_file(sys.id);
            if file.exists() {
                continue;
            }
            let manifest = Manifest {
                name: sys.name.to_string(),
                description: Some(sys.description.to_string()),
                runtime: RUNTIME_SH.to_string(),
                linked_path: None,
                project: None,
                system: true,
                created_at: now_unix(),
                archived_at: None,
            };
            file.save(&manifest)?;
            let tool = Tool {
                id: sys.id.to_string(),
                manifest,
                has_ui: false,
            };
            write_file(&self.script_path_of(&tool), &sys.script())?;
            created = true;
        }
        Ok(created)
    }

    /// Regenerate the global `.bin` (`tools/.bin`): one `sh` shim per **active, global** tool —
    /// the seeded system tools plus any user tool that isn't filed under a project — each `exec`ing
    /// `adi-mono tools run <id>`. Project-scoped tools live only in their agents' bins (see
    /// [`sync_agent_bin`](Self::sync_agent_bin)), never here. Does not seed — call
    /// [`seed_system`](Self::seed_system) first (the platform does, at startup). Returns what the
    /// directory now holds (`shim name` → `tool id`); on a slug collision the lower id wins.
    ///
    /// # Errors
    /// [`Error::Io`] if a shim can't be written. A tool that stays keeps the shim it had.
    pub fn sync_bin(&self) -> Result<std::collections::BTreeMap<String, String>> {
        let tools: Vec<Tool> = self
            .list()?
            .into_iter()
            .filter(|t| !t.is_archived() && t.manifest.project.is_none())
            .collect();
        self.write_shims(&self.bin_dir(), &tools)
    }

    /// A single agent's own bin directory: `tools/.agent-bin/<agent>`. This is the directory an
    /// agent gets prepended to its `PATH`. Returns the path even if it doesn't exist yet.
    #[must_use]
    pub fn agent_bin_dir(&self, agent_name: &str) -> PathBuf {
        self.dir().join(AGENT_BIN_DIR).join(agent_name)
    }

    /// Materialize an agent's own bin dir and return it. It holds a shim for exactly the tools the
    /// agent has **enabled** — the ids in `enabled` (the agent's per-tool checkboxes) that are still
    /// registered and active. Nothing is force-fed: an agent gets a tool only when it's ticked on,
    /// system or user alike. An empty `enabled` yields an empty bin.
    ///
    /// Sessions of the agent that are already running look their tools up in this same directory,
    /// so it is updated in place: a tool that stays enabled is there for them throughout.
    ///
    /// # Errors
    /// [`Error::Io`] if a shim can't be written, or [`Error::Config`] on a bad manifest. Either way
    /// a tool that stays enabled keeps the shim it had.
    pub fn sync_agent_bin(&self, agent_name: &str, enabled: &[String]) -> Result<PathBuf> {
        let dir = self.agent_bin_dir(agent_name);
        let enabled = self.enabled_set(enabled)?;
        let tools: Vec<Tool> = self
            .list()?
            .into_iter()
            .filter(|t| !t.is_archived() && enabled.contains(&t.id))
            .collect();
        self.write_shims(&dir, &tools)?;
        Ok(dir)
    }

    /// The current ids an `enabled` list denotes — each entry put through the alias index, so a
    /// definition still naming a tool by the UUID it was created under selects the same tool it
    /// always did. Nothing else in a launch would say otherwise: the agent would simply start
    /// without a tool its own definition says it has.
    fn enabled_set(&self, enabled: &[String]) -> Result<std::collections::HashSet<String>> {
        let aliases = self.aliases()?;
        Ok(enabled
            .iter()
            .map(|id| aliases.target(id).unwrap_or(id).to_string())
            .collect())
    }

    /// What the tools in `enabled` say about themselves — one entry per tool an agent actually gets
    /// a shim for, in the same order and under the same names as [`sync_agent_bin`](Self::sync_agent_bin)
    /// writes them, so what the agent is told matches what it can run. Each tool is asked
    /// `llm help`, then `help`, then `--help`; see [`ToolHelp`].
    ///
    /// Best-effort throughout, because this feeds a prompt and must never fail a launch: an
    /// unreadable registry yields no entries, a tool that answers nothing is listed by name alone,
    /// and the whole sweep is bounded — tools not yet cached when the budget runs out are left for
    /// the next launch to pick up.
    #[must_use]
    pub fn help_for(&self, enabled: &[String]) -> Vec<ToolHelp> {
        let Ok(tools) = self.list() else {
            return Vec::new();
        };
        let Ok(enabled) = self.enabled_set(enabled) else {
            return Vec::new();
        };
        let deadline = std::time::Instant::now() + help::TOTAL_BUDGET;
        let tools_dir = self.dir();
        let mut seen = std::collections::HashSet::new();
        let candidates: Vec<_> = tools
            .iter()
            .filter(|t| !t.is_archived() && enabled.contains(&t.id))
            .filter_map(|tool| {
                let name = tool.bin_name();
                // The same first-wins rule the shims are written under: a colliding second tool has
                // no shim, so telling the agent about it would name something it can't run.
                seen.insert(name.clone())
                    .then(|| (tool, name, self.script_path_of(tool)))
            })
            .collect();
        if candidates.is_empty() {
            return Vec::new();
        }
        // Probe uncached tools concurrently so cold-cache launches pay max(tool) instead of
        // sum(tools). Cache files are per-tool (`tools/.help/<id>`), so probes never collide.
        std::thread::scope(|scope| {
            let handles: Vec<_> = candidates
                .into_iter()
                .map(|(tool, name, script)| {
                    let tools_dir = &tools_dir;
                    let config = &self.config;
                    scope.spawn(move || {
                        let text = help::text(
                            tools_dir,
                            tool,
                            &script,
                            |args| {
                                let args: Vec<String> =
                                    args.iter().map(ToString::to_string).collect();
                                run::command(tool, &script, &args, config.root(), config).ok()
                            },
                            deadline,
                        );
                        ToolHelp {
                            name,
                            description: tool.manifest.description.clone(),
                            help: text,
                        }
                    })
                })
                .collect();
            handles
                .into_iter()
                .filter_map(|handle| handle.join().ok())
                .collect()
        })
    }

    /// Leave `dir` holding one shim per tool in `tools` (assumed already filtered and sorted by
    /// id), first-wins on a slug collision, and nothing else. Returns the map of them (`shim name`
    /// → id).
    ///
    /// Never by clearing it first, because the directory is in use: every running session of an
    /// agent has it at the front of its `PATH`, and each launch and turn of that agent comes
    /// through here. A shim that stays is at no moment missing or unfinished, one that is already
    /// right is not written again, and syncs of one directory can overlap.
    fn write_shims(
        &self,
        dir: &Path,
        tools: &[Tool],
    ) -> Result<std::collections::BTreeMap<String, String>> {
        // The sweep would go through a link and empty a directory that is not ours.
        if dir.is_symlink() {
            std::fs::remove_file(dir)?;
        }
        std::fs::create_dir_all(dir)?;

        let mut shims = std::collections::BTreeMap::new();
        for tool in tools {
            // First (lowest-id) tool with a given shim name wins; a later collision gets no shim.
            shims.entry(tool.bin_name()).or_insert(tool);
        }
        // Ahead of the writes, not after them: where the file system ignores case, a shim renamed
        // onto a stray `Graph` goes on being listed as `Graph`, and would be swept as the stray.
        sweep_shims(dir, &shims);
        // Every one is tried: a shim that can't be written must not cost the next tool its own.
        let mut outcome = Ok(());
        for (name, tool) in &shims {
            outcome = outcome.and(put_shim(dir, name, &shim(tool)));
        }
        outcome?;
        Ok(shims
            .into_iter()
            .map(|(name, tool)| (name, tool.id.clone()))
            .collect())
    }

    /// Load a tool, turning absence into [`Error::NotFound`].
    fn require(&self, id: &str) -> Result<Tool> {
        self.get(id)?.ok_or_else(|| Error::NotFound(id.to_string()))
    }
}

/// The `sh` shim written to `.bin/<name>` for `tool` — a thin delegator to the CLI, so every run
/// funnels through one place (identity env, cwd, logging can all live there).
fn shim(tool: &Tool) -> String {
    format!(
        "#!/bin/sh\n\
         # adi tool: {name} ({id})\n\
         # Generated by `adi-mono tools sync-bin` — edits here are overwritten.\n\
         exec {CLI} tools run {id} \"$@\"\n",
        name = one_line(tool.display_name()),
        id = tool.id,
    )
}

/// `name` without line breaks, for the text of a script. A comment ends with its line, so whatever
/// of the name came after a break would be run.
fn one_line(name: &str) -> String {
    // The last two are not control characters, but bun ends a line at them.
    name.replace(
        |c: char| c.is_control() || matches!(c, '\u{2028}' | '\u{2029}'),
        " ",
    )
}

/// `name` for the code of a script, where it goes between the double quotes of `sh` or the
/// backticks of TypeScript. As it is, a quote in it would end the text there, a backslash would
/// change it, and a `$(…)` would be run.
fn escaped(name: &str) -> String {
    let mut out = String::with_capacity(name.len());
    for c in name.chars() {
        if matches!(c, '\\' | '"' | '$' | '`') {
            out.push('\\');
        }
        out.push(c);
    }
    out
}

/// The starter script a freshly created owned tool gets, so ▶ Run does something on the first click.
///
/// It answers `llm help` from the outset, because that answer is what every agent enabling this
/// tool will be told about it (see [`help`]). Starting with the branch in place makes describing
/// the tool an edit rather than a thing to remember.
fn starter(runtime: &str, name: &str) -> String {
    let name = one_line(name);
    let escaped = escaped(&name);
    match normalize_runtime(runtime) {
        // The greeting is a single argument, because with a second one bun takes a `%` in the name
        // for a format.
        RUNTIME_TS => format!(
            "#!/usr/bin/env bun\n\
             // {name} — an adi tool. Arguments arrive in Bun.argv.slice(2).\n\
             const args = Bun.argv.slice(2);\n\
             \n\
             // What agents are told about this tool: describe what it does, its commands and\n\
             // flags, what it prints, and one example. Keep it short.\n\
             if (args[0] === \"llm\" && args[1] === \"help\") {{\n\
             \x20 console.log(`{escaped} — TODO: say what this tool does.\n\
             \n\
             Usage: {escaped} <args…>`);\n\
             \x20 process.exit(0);\n\
             }}\n\
             \n\
             console.log(`hello from {escaped} ${{args.join(\" \")}}`);\n"
        ),
        // `printf`, because in many shells `echo` takes a backslash in the name for an escape.
        _ => format!(
            "#!/bin/sh\n\
             # {name} — an adi tool. Arguments arrive in \"$@\".\n\
             set -eu\n\
             \n\
             # What agents are told about this tool: describe what it does, its commands and\n\
             # flags, what it prints, and one example. Keep it short.\n\
             if [ \"${{1:-}}\" = \"llm\" ] && [ \"${{2:-}}\" = \"help\" ]; then\n\
             \x20 cat <<'HELP'\n\
             {name} — TODO: say what this tool does.\n\
             \n\
             Usage: {name} <args…>\n\
             HELP\n\
             \x20 exit 0\n\
             fi\n\
             \n\
             printf '%s\\n' \"hello from {escaped} $*\"\n"
        ),
    }
}

/// Write `content` to `path`, creating any missing parent directories. Used for both the owned
/// script in the store and a linked tool's target file (the user edits it here).
fn write_file(path: &std::path::Path, content: &str) -> Result<()> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    std::fs::write(path, content)?;
    Ok(())
}

/// Write `content` to `path` and mark it executable (`0o755` on Unix), creating parents. Used for
/// the `.bin` shims so an agent can run them directly.
fn write_executable(path: &std::path::Path, content: &str) -> Result<()> {
    write_file(path, content)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt as _;
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o755))?;
    }
    Ok(())
}

/// Whether `path` is already the file [`write_executable`] would make of `content`.
fn is_executable_with(path: &Path, content: &str) -> bool {
    let Ok(meta) = std::fs::symlink_metadata(path) else {
        return false;
    };
    #[cfg(unix)]
    let runnable = {
        use std::os::unix::fs::PermissionsExt as _;
        meta.permissions().mode() & 0o777 == 0o755
    };
    #[cfg(not(unix))]
    let runnable = true;
    meta.is_file() && runnable && std::fs::read(path).is_ok_and(|held| held == content.as_bytes())
}

/// Make `dir/<name>` the shim that says `content`, or leave it alone if it is that already.
///
/// The new one is finished under a name of its own and then renamed over the old. Whoever runs the
/// shim meanwhile gets one or the other whole, and a shell that is still reading the old one goes
/// on reading it.
fn put_shim(dir: &Path, name: &str, content: &str) -> Result<()> {
    static NEXT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

    let path = dir.join(name);
    if is_executable_with(&path, content) {
        return Ok(());
    }
    // `name` is left out of it, or one near the limit on a file name's length would go over.
    let unfinished = dir.join(format!(
        "{UNFINISHED_PREFIX}{}.{}",
        std::process::id(),
        NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed)
    ));
    let put = write_executable(&unfinished, content)
        .and_then(|()| Ok(std::fs::rename(&unfinished, &path)?));
    if put.is_err() {
        let _ = std::fs::remove_file(&unfinished);
    }
    put
}

/// Remove from `dir` whatever is not one of `shims`, except a shim that another sync may still be
/// writing. Best-effort: an entry that will not go must not cost an agent the tools it does have.
fn sweep_shims(dir: &Path, shims: &std::collections::BTreeMap<String, &Tool>) {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let name = entry.file_name();
        let name = name.to_string_lossy();
        let is_dir = entry.file_type().is_ok_and(|kind| kind.is_dir());
        let stays = if name.starts_with(UNFINISHED_PREFIX) {
            let modified = entry.metadata().and_then(|meta| meta.modified()).ok();
            let age = modified.and_then(|at| at.elapsed().ok());
            // One whose age can't be told may still be in use.
            age.is_none_or(|age| age <= UNFINISHED_MAX_AGE)
        } else {
            !is_dir && shims.contains_key(name.as_ref())
        };
        if stays {
            continue;
        }
        let _ = if is_dir {
            std::fs::remove_dir_all(entry.path())
        } else {
            std::fs::remove_file(entry.path())
        };
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scratch(tag: &str) -> Tools {
        let root = std::env::temp_dir().join(format!(
            "adi-tools-{tag}-{}-{:?}",
            std::process::id(),
            std::thread::current().id(),
        ));
        let _ = std::fs::remove_dir_all(&root);
        Tools::with_config(Config::with_root(root))
    }

    #[test]
    fn create_owned_then_get_list_and_read_script() {
        let store = scratch("owned");
        assert!(store.list().expect("empty").is_empty());

        let tool = store
            .create_file("Greet", Some("says hi".into()), "sh", None, None)
            .expect("create");
        assert_eq!(tool.manifest.name, "Greet");
        assert_eq!(tool.runtime(), "sh");
        assert!(!tool.is_linked());
        assert!(tool.manifest.created_at > 0);

        let got = store.get(&tool.id).expect("get").expect("present");
        assert_eq!(got, tool);
        assert_eq!(store.list().expect("list").len(), 1);

        // The starter script is written and readable.
        let body = store.read_script(&tool.id).expect("read");
        assert!(body.contains("hello from Greet"), "body was {body:?}");

        // Edit it, then read it back.
        store
            .write_script(&tool.id, "echo custom\n")
            .expect("write");
        assert_eq!(
            store.read_script(&tool.id).expect("reread"),
            "echo custom\n"
        );
    }

    /// The id is the name, so nothing has to carry a UUID around to say which tool it means.
    #[test]
    fn a_new_tools_id_is_a_slug_of_its_name() {
        let store = scratch("mint");
        let tool = store
            .create_file("Confirm Sync", None, "sh", None, None)
            .expect("create");
        assert_eq!(tool.id, "confirm-sync");
        assert!(store.tool_dir(&tool.id).expect("dir").is_dir());

        // A second tool of the same name takes the next number rather than the first one's dir.
        let again = store
            .create_file("confirm sync", None, "sh", None, None)
            .expect("create again");
        assert_eq!(again.id, "confirm-sync-2");

        // Nothing sluggable in the name: the kind's own word, then the same numbering.
        let cyrillic = store
            .create_file("Инструмент", None, "sh", None, None)
            .expect("create cyrillic");
        assert_eq!(cyrillic.id, "tool");
        let blank = store
            .create_file("  ", None, "sh", None, None)
            .expect("blank");
        assert_eq!(blank.id, "tool-2");
        assert_eq!(
            blank.manifest.name, "tool-2",
            "a blank name falls back to the id"
        );

        // A linked tool mints from the name it infers from the file, on the same rule.
        let target = store.dir().join("external").join("Build Thing.ts");
        std::fs::create_dir_all(target.parent().expect("parent")).expect("mkdir");
        std::fs::write(&target, "console.log(1)\n").expect("write");
        let linked = store
            .link(&target.to_string_lossy(), None, None, None, None)
            .expect("link");
        assert_eq!(linked.id, "build-thing");
    }

    /// The hard constraint of the whole change: after a rename the old id still names the tool.
    /// Agent definitions, generated shims and the operator's own notes all cite ids verbatim.
    #[test]
    fn a_renamed_tool_still_answers_to_the_id_it_had() {
        let store = scratch("rename");
        let uuid = "ec5bd98c-35c1-4e9e-ba25-5c2dbd3d5a99";
        let manifest = Manifest {
            name: "confirm-sync".into(),
            runtime: RUNTIME_SH.into(),
            created_at: now_unix(),
            ..Manifest::default()
        };
        store.manifest_file(uuid).save(&manifest).expect("seed");
        store.write_script(uuid, "printf ran\n").expect("script");

        let renamed = store.rename(uuid, "confirm-sync").expect("rename");
        assert_eq!(renamed.id, "confirm-sync");

        // Both ids resolve, to the same tool, with its script and its shim intact.
        let by_old = store.get(uuid).expect("get old").expect("present");
        let by_new = store
            .get("confirm-sync")
            .expect("get new")
            .expect("present");
        assert_eq!(by_old, by_new);
        assert_eq!(
            by_old.id, "confirm-sync",
            "the current id is what is reported"
        );
        assert_eq!(store.read_script(uuid).expect("script"), "printf ran\n");
        assert_eq!(store.run(uuid, &[], None).expect("run").output, "ran");
        assert!(store.bin_dir().join("confirm-sync").exists());

        // An agent definition that still names the UUID gets the same shim it always did.
        let dir = store
            .sync_agent_bin("adi-agent", &[uuid.to_string()])
            .expect("agent bin");
        assert!(
            dir.join("confirm-sync").exists(),
            "the old id lost the tool"
        );
        assert_eq!(store.help_for(&[uuid.to_string()]).len(), 1);

        // And the id it gave up is not free to be minted onto something else.
        let other = store
            .create_file("confirm sync", None, "sh", None, None)
            .expect("other");
        assert_eq!(other.id, "confirm-sync-2");
        assert_eq!(
            store.get(uuid).expect("get old").expect("present").id,
            "confirm-sync"
        );
    }

    /// A rename is correctable and idempotent, and it never lands on something already there.
    #[test]
    fn rename_is_guarded_and_reachable_through_an_old_id() {
        let store = scratch("rename-guard");
        let a = store.create_file("A", None, "sh", None, None).expect("a");
        store.create_file("B", None, "sh", None, None).expect("b");

        assert!(matches!(store.rename(&a.id, "b"), Err(Error::Exists(_))));
        assert!(matches!(
            store.rename("ghost", "c"),
            Err(Error::NotFound(_))
        ));
        assert!(matches!(
            store.rename(&a.id, "../x"),
            Err(Error::InvalidId(_))
        ));
        // Every refusal left both tools exactly where they were.
        assert!(store.get("a").expect("get a").is_some());
        assert!(store.get("b").expect("get b").is_some());

        store.rename("a", "first").expect("rename");
        // Correct it through the id it no longer has, then again through the one before that.
        store.rename("a", "second").expect("re-rename by old id");
        assert_eq!(store.get("a").expect("get").expect("present").id, "second");
        assert_eq!(
            store.get("first").expect("get").expect("present").id,
            "second"
        );
        // Renaming to the id it already has is a no-op, not an error.
        assert_eq!(store.rename("second", "second").expect("noop").id, "second");
    }

    /// A `sys-*` id is a compile-time handle (`SYS_KNOWLEDGE_ROOT`) and the key `seed_system`
    /// re-creates by, so a renamed system tool would be recreated beside itself on next start-up.
    #[test]
    fn a_system_tool_cannot_be_renamed() {
        let store = scratch("rename-sys");
        store.seed_system().expect("seed");
        assert!(matches!(
            store.rename("sys-tasks", "adi-tasks"),
            Err(Error::SystemProtected(_))
        ));
        assert!(store.get("sys-tasks").expect("get").is_some());
    }

    /// Deleting a tool releases the ids it answered to — an alias to nothing would keep an id
    /// reserved against a future mint while pointing at a tool that no longer exists.
    #[test]
    fn removing_a_tool_forgets_its_old_ids() {
        let store = scratch("rename-rm");
        store
            .create_file("Old Name", None, "sh", None, None)
            .expect("create");
        store.rename("old-name", "new-name").expect("rename");
        assert!(store.remove("old-name").expect("remove by old id"));
        assert!(store.get("new-name").expect("get").is_none());
        assert!(store.aliases().expect("aliases").all().is_empty());
        // Free again: a fresh tool may now take the id.
        let fresh = store
            .create_file("Old Name", None, "sh", None, None)
            .expect("fresh");
        assert_eq!(fresh.id, "old-name");
    }

    #[test]
    fn rename_project_refiles_that_projects_tools_and_nobody_elses() {
        let store = scratch("rename-project");
        let mine = store
            .create_file("Mine", None, "sh", Some("old".into()), None)
            .expect("mine");
        let archived = store
            .create_file("Archived", None, "sh", Some("old".into()), None)
            .expect("archived");
        store.archive(&archived.id).expect("archive");
        let theirs = store
            .create_file("Theirs", None, "sh", Some("other".into()), None)
            .expect("theirs");
        let global = store
            .create_file("Global", None, "sh", None, None)
            .expect("global");

        assert_eq!(store.rename_project("old", "new").expect("rename"), 2);
        let project_of = |id: &str| {
            store
                .get(id)
                .expect("get")
                .expect("present")
                .manifest
                .project
        };
        assert_eq!(project_of(&mine.id).as_deref(), Some("new"));
        assert_eq!(project_of(&archived.id).as_deref(), Some("new"));
        assert_eq!(project_of(&theirs.id).as_deref(), Some("other"));
        assert_eq!(project_of(&global.id), None);

        // Nothing left to follow the second time.
        assert_eq!(store.rename_project("old", "new").expect("again"), 0);
    }

    #[test]
    fn owned_script_lands_at_the_runtime_extension() {
        let store = scratch("ext");
        let sh = store.create_file("s", None, "sh", None, None).expect("sh");
        assert!(
            store
                .script_path(&sh.id)
                .expect("path")
                .ends_with("script.sh")
        );
        let ts = store.create_file("t", None, "ts", None, None).expect("ts");
        assert!(
            store
                .script_path(&ts.id)
                .expect("path")
                .ends_with("script.ts")
        );
    }

    #[test]
    fn an_unknown_runtime_is_refused() {
        let store = scratch("badruntime");
        assert!(matches!(
            store.create_file("x", None, "perl", None, None),
            Err(Error::InvalidRuntime(_))
        ));
    }

    #[test]
    fn link_points_at_an_existing_file_and_infers_runtime() {
        let store = scratch("link");
        let dir = store.dir().join("external");
        std::fs::create_dir_all(&dir).expect("mkdir");
        let target = dir.join("build.ts");
        std::fs::write(&target, "console.log('x')\n").expect("write target");

        let tool = store
            .link(&target.to_string_lossy(), None, None, None, None)
            .expect("link");
        assert!(tool.is_linked());
        assert_eq!(tool.manifest.name, "build");
        assert_eq!(tool.runtime(), "ts");
        // Reads through to the linked file.
        assert_eq!(
            store.read_script(&tool.id).expect("read"),
            "console.log('x')\n"
        );

        // Removing a linked tool never deletes the target file.
        assert!(store.remove(&tool.id).expect("remove"));
        assert!(target.exists(), "linked target must survive removal");
    }

    #[test]
    fn linking_a_missing_path_is_refused() {
        let store = scratch("linkmissing");
        assert!(matches!(
            store.link("/no/such/file-xyz", None, None, None, None),
            Err(Error::LinkedMissing(_))
        ));
    }

    #[test]
    fn archive_toggles_state_and_bin_shim() {
        let store = scratch("archive");
        let tool = store
            .create_file("deploy", None, "sh", None, None)
            .expect("create");
        let shim = store.bin_dir().join("deploy");
        assert!(shim.exists(), "active tool should have a .bin shim");

        let archived = store.archive(&tool.id).expect("archive");
        assert!(archived.is_archived());
        assert!(!shim.exists(), "archived tool's shim should be gone");

        let restored = store.unarchive(&tool.id).expect("unarchive");
        assert!(!restored.is_archived());
        assert!(shim.exists(), "restored tool's shim should return");
    }

    #[test]
    fn bin_shim_delegates_to_the_cli_run() {
        let store = scratch("shim");
        let tool = store
            .create_file("My Tool", None, "sh", None, None)
            .expect("create");
        let shim = store.bin_dir().join("my-tool");
        let body = std::fs::read_to_string(&shim).expect("shim");
        assert!(
            body.contains(&format!("adi-mono tools run {}", tool.id)),
            "shim: {body}"
        );
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt as _;
            let mode = std::fs::metadata(&shim).expect("meta").permissions().mode();
            assert_eq!(mode & 0o111, 0o111, "shim must be executable");
        }
    }

    #[test]
    fn colliding_bin_names_keep_the_lower_id() {
        let store = scratch("collide");
        // Two tools whose names slug to the same shim name.
        let a = store
            .create_file("Same Name", None, "sh", None, None)
            .expect("a");
        let b = store
            .create_file("same-name", None, "sh", None, None)
            .expect("b");
        let map = store.sync_bin().expect("sync");
        let winner = map.get("same-name").expect("a shim named same-name");
        let lower = std::cmp::min(a.id.clone(), b.id.clone());
        assert_eq!(winner, &lower, "lower id wins the shim");
    }

    #[test]
    fn seed_system_is_idempotent_and_flags_system_tools() {
        let store = scratch("seed");
        assert!(
            store.seed_system().expect("seed"),
            "first seed creates tools"
        );
        assert!(
            !store.seed_system().expect("reseed"),
            "second seed is a no-op"
        );
        let tools = store.list().expect("list");
        assert!(!tools.is_empty());
        assert!(tools.iter().all(|t| t.is_system()), "all seeded are system");
        // A known one wraps its adi-mono subcommand.
        let tasks = store.get("sys-tasks").expect("get").expect("present");
        assert!(tasks.is_system());
        assert_eq!(tasks.manifest.name, "adi-tasks");
        assert!(
            store
                .read_script("sys-tasks")
                .expect("script")
                .contains("adi-mono tasks")
        );
    }

    /// The knowledge base is only reachable by an agent if it has a `.bin` for it — a subcommand
    /// nothing seeds a shim for is a subcommand no agent can run.
    #[test]
    fn the_knowledge_base_is_one_of_the_tools_every_agent_can_have() {
        let store = scratch("knowledge");
        store.seed_system().expect("seed");

        let tool = store.get("sys-knowledge").expect("get").expect("present");
        assert!(tool.is_system());
        assert_eq!(tool.manifest.name, "adi-knowledge");
        assert!(
            store
                .read_script("sys-knowledge")
                .expect("script")
                .contains("adi-mono knowledge")
        );

        let dir = store
            .sync_agent_bin("solver", &["sys-knowledge".to_string()])
            .expect("agent bin");
        assert!(dir.join("adi-knowledge").exists(), "no shim to run it by");
    }

    /// The root variant is a separate tool over the same subcommand, and the `--root` in its script
    /// is the whole of the difference — without it the shim is plain `adi-knowledge` under another
    /// name, and the one thing it exists for (writing into another agent's memory) silently fails
    /// the isolation check instead.
    #[test]
    fn the_root_knowledge_shim_carries_the_flag_that_makes_it_root() {
        let store = scratch("knowledge-root");
        store.seed_system().expect("seed");

        let tool = store
            .get(SYS_KNOWLEDGE_ROOT)
            .expect("get")
            .expect("present");
        assert!(tool.is_system());
        assert_eq!(tool.manifest.name, "adi-knowledge-root");
        assert!(
            store
                .read_script(SYS_KNOWLEDGE_ROOT)
                .expect("script")
                .contains("adi-mono knowledge --root")
        );

        // Ticking one does not tick the other: an agent gets root because somebody gave it root.
        let dir = store
            .sync_agent_bin("reviewer", &[SYS_KNOWLEDGE_ROOT.to_string()])
            .expect("agent bin");
        assert!(
            dir.join("adi-knowledge-root").exists(),
            "no shim to run it by"
        );
        assert!(
            !dir.join("adi-knowledge").exists(),
            "the plain tool arrived on its own"
        );
    }

    #[test]
    fn a_system_tool_cannot_be_hard_deleted() {
        let store = scratch("sysdel");
        store.seed_system().expect("seed");
        assert!(matches!(
            store.remove("sys-tasks"),
            Err(Error::SystemProtected(_))
        ));
        // But it can be archived (to disable it).
        assert!(store.archive("sys-tasks").expect("archive").is_archived());
    }

    #[test]
    fn agent_bin_holds_only_the_enabled_tools() {
        let store = scratch("agentbin");
        store.seed_system().expect("seed");
        let mine = store
            .create_file("mine", None, "sh", None, None)
            .expect("mine");
        let other = store
            .create_file("other", None, "sh", None, None)
            .expect("other");

        // Enable one user tool + one system tool; the other user tool is left off.
        let enabled = vec![mine.id.clone(), "sys-tasks".to_string()];
        let dir = store.sync_agent_bin("solver", &enabled).expect("agent bin");
        assert!(dir.ends_with(".agent-bin/solver"), "got {}", dir.display());
        assert!(dir.join("mine").exists(), "enabled user tool present");
        assert!(
            dir.join("adi-tasks").exists(),
            "enabled system tool present"
        );
        assert!(!dir.join("other").exists(), "unselected tool absent");

        // An empty selection yields an empty bin (nothing force-fed).
        let empty = store.sync_agent_bin("bare", &[]).expect("empty");
        assert_eq!(std::fs::read_dir(&empty).expect("read").count(), 0);
        let _ = other;
    }

    /// A store with one tool per name, and their ids. Filed under a project, so that a shim of
    /// theirs is only ever written into an agent's bin.
    fn store_with(tag: &str, names: &[&str]) -> (Tools, Vec<String>) {
        let store = scratch(tag);
        let ids = names
            .iter()
            .map(|name| {
                store
                    .create_file(name, None, "sh", Some("acme".into()), None)
                    .expect("create")
                    .id
            })
            .collect();
        (store, ids)
    }

    fn names_in(dir: &Path) -> Vec<String> {
        let mut names: Vec<String> = std::fs::read_dir(dir)
            .expect("read dir")
            .map(|entry| entry.expect("entry").file_name())
            .map(|name| name.into_string().expect("utf-8"))
            .collect();
        names.sort();
        names
    }

    #[cfg(unix)]
    fn mode_of(path: &Path) -> u32 {
        use std::os::unix::fs::PermissionsExt as _;
        std::fs::metadata(path).expect("meta").permissions().mode() & 0o777
    }

    /// A session's shell looks its tools up in this directory while other launches of the same
    /// agent sync it. Whatever moment it looks at, each shim is there, whole and executable, and
    /// no sync fails because of the one beside it.
    #[cfg(unix)]
    #[test]
    fn a_shim_that_stays_enabled_is_there_throughout_every_sync() {
        let store = scratch("overlap");
        let dir = store.agent_bin_dir("solver");
        // The same shims under two spellings of their tools' names: with the two syncs taking
        // turns, each has every one of them to replace.
        let spellings: [fn(&str) -> String; 2] = [str::to_lowercase, str::to_uppercase];
        let [lower, upper] = spellings.map(|spell| {
            (0..12)
                .map(|n| Tool {
                    id: format!("tool-{n}"),
                    manifest: Manifest {
                        name: spell(&format!("tool-{n}")),
                        ..Manifest::default()
                    },
                    has_ui: false,
                })
                .collect::<Vec<_>>()
        });
        store.write_shims(&dir, &lower).expect("first sync");

        std::thread::scope(|scope| {
            let syncs = [&lower, &upper].map(|tools| {
                let (store, dir) = (&store, &dir);
                scope.spawn(move || {
                    for _ in 0..100 {
                        store.write_shims(dir, tools).expect("overlapping sync");
                    }
                })
            });
            while !syncs.iter().all(std::thread::ScopedJoinHandle::is_finished) {
                for (a, b) in lower.iter().zip(&upper) {
                    let path = dir.join(a.bin_name());
                    let text = std::fs::read_to_string(&path)
                        .unwrap_or_else(|e| panic!("{}: {e}", path.display()));
                    assert!(text == shim(a) || text == shim(b), "half a shim: {text:?}");
                    assert_eq!(mode_of(&path), 0o755);
                }
            }
        });
        let _ = std::fs::remove_dir_all(store.config().root());
    }

    /// Any text can be a tool's name, but no file can be called `..` or by more than 255 characters,
    /// and a command keeps no letter of a name in Cyrillic. Such a tool has one all the same, and of
    /// its own: where two share a command, an agent that has both gets only the first. Registering a
    /// global tool syncs the common directory and fails if that does, so all of them are registered
    /// there as well.
    #[test]
    fn a_tool_with_an_unusable_name_has_a_command_of_its_own() {
        let too_long = "m".repeat(256);
        let cut = &too_long[..255];
        let names = [".", "..", "...", "Инструмент", &too_long, "greet"];
        let (store, ids) = store_with("unusable-name", &names);

        let dir = store.sync_agent_bin("solver", &ids).expect("agent bin");
        let commands = ["greet", cut, "tool", "tool-2", "tool-3", "tool-4"];
        assert_eq!(names_in(&dir), commands);
        let told = store.help_for(&ids).into_iter().map(|tool| tool.name);
        assert_eq!(told.collect::<Vec<_>>(), commands);

        for name in names {
            store
                .create_file(name, None, "sh", None, None)
                .unwrap_or_else(|e| panic!("{name:?}: {e}"));
        }
        let commands = ["greet", cut, "tool-5", "tool-6", "tool-7", "tool-8"];
        assert_eq!(names_in(&store.bin_dir()), commands);
        let _ = std::fs::remove_dir_all(store.config().root());
    }

    /// What `command` prints for an agent that finds the shims in `dir` first on its PATH and,
    /// behind them, an `adi-mono` that repeats what it was called with.
    #[cfg(unix)]
    fn call(store: &Tools, dir: &Path, command: &str) -> String {
        let installed = store.config().root().join("installed");
        write_executable(
            &installed.join("adi-mono"),
            "#!/bin/sh\necho adi-mono \"$@\"\n",
        )
        .expect("a stand-in for adi-mono");
        let path = std::env::join_paths([dir, &installed]).expect("PATH");
        let out = std::process::Command::new(dir.join(command))
            .arg("hi")
            .env("PATH", path)
            .output()
            .expect("run the shim");
        assert!(out.status.success(), "{command}: {out:?}");
        String::from_utf8(out.stdout).expect("utf-8")
    }

    /// Every shim calls `adi-mono`, and finds it on a PATH that starts with the directory the shims
    /// are in. One of that name would be what they all call, itself included, and no call would end.
    /// `sh` and `bun`, one of which `adi-mono` then starts, are looked up on a PATH with that
    /// directory on it as well.
    #[cfg(unix)]
    #[test]
    fn no_shim_takes_the_place_of_a_program_that_runs_the_tools() {
        let names = ["adi-mono", "bun", "greet", "sh"];
        let (store, ids) = store_with("program-names", &names);
        let dir = store.sync_agent_bin("solver", &ids).expect("agent bin");
        // Before anything is called, because with an `adi-mono` in there the calls do not return.
        let commands = ["adi-mono-tool", "bun-tool", "greet", "sh-tool"];
        assert_eq!(names_in(&dir), commands);
        for (command, id) in commands.into_iter().zip(names) {
            let said = call(&store, &dir, command);
            assert_eq!(said, format!("adi-mono tools run {id} hi\n"));
        }
        let _ = std::fs::remove_dir_all(store.config().root());
    }

    /// A shim has its tool's name in a comment, and that ends with the line. The rest of the first
    /// name here would be a syntax error, and the rest of the second would run.
    #[cfg(unix)]
    #[test]
    fn a_line_break_in_a_name_puts_no_code_in_the_shim() {
        let (store, ids) = store_with("line-break", &["a\necho b", "c\necho d\n#"]);
        let dir = store.sync_agent_bin("solver", &ids).expect("agent bin");
        for command in ["a-echo-b", "c-echo-d"] {
            let said = call(&store, &dir, command);
            assert_eq!(said, format!("adi-mono tools run {command} hi\n"));
        }
        let _ = std::fs::remove_dir_all(store.config().root());
    }

    /// The script a new tool starts with has the name in a comment as well, and for TypeScript a
    /// line ends at more than a newline.
    #[test]
    fn a_line_break_in_a_name_puts_no_code_in_the_starter() {
        for runtime in [RUNTIME_SH, RUNTIME_TS] {
            let on_one_line = starter(runtime, "a echo b");
            for line_break in ['\n', '\r', '\u{2028}', '\u{2029}'] {
                let script = starter(runtime, &format!("a{line_break}echo b"));
                assert_eq!(script, on_one_line, "{runtime}, {line_break:?}");
            }
        }
    }

    /// A starter also has the name in the lines that print it. It has to come out of there as it is,
    /// and not be looked up, run or taken for the end of the text.
    #[cfg(unix)]
    #[test]
    fn a_new_tool_prints_its_name_as_it_is() {
        let store = scratch("starter-name");
        let names = [
            "say \"hi",
            "cost in $EUR",
            "a `echo b` c",
            "a $(echo b) ${c}",
            "win\\new",
            "John's 50%off",
        ];
        for name in names {
            let tool = store
                .create_file(name, None, "sh", None, None)
                .expect("create");
            let run = |args: &[&str]| {
                let args: Vec<String> = args.iter().map(ToString::to_string).collect();
                let out = store.run(&tool.id, &args, None).expect("run");
                assert!(out.ok(), "{name:?}: {out:?}");
                out.output
            };
            assert_eq!(run(&["hi"]), format!("hello from {name} hi\n"));
            let help = run(&["llm", "help"]);
            assert!(help.starts_with(&format!("{name} — ")), "{help}");
            assert!(help.contains(&format!("Usage: {name} <")), "{help}");
        }
        let _ = std::fs::remove_dir_all(store.config().root());
    }

    /// The same for TypeScript. Running it would need bun, so this goes by what the script says.
    #[test]
    fn a_ts_starter_has_the_name_escaped_where_it_prints_it() {
        let script = starter(RUNTIME_TS, r#"a `b` ${c} "d" \e"#);
        for line in [
            r#"  console.log(`a \`b\` \${c} \"d\" \\e — TODO: say what this tool does."#,
            r#"Usage: a \`b\` \${c} \"d\" \\e <args…>`);"#,
            r#"console.log(`hello from a \`b\` \${c} \"d\" \\e ${args.join(" ")}`);"#,
        ] {
            assert!(script.lines().any(|it| it == line), "{line}\n{script}");
        }
    }

    /// A tool whose shim cannot be written is an error, and no other tool's loss: neither of one a
    /// running session already has nor of one that was enabled along with it.
    #[test]
    fn a_shim_that_cannot_be_written_costs_no_other_tool_its_own() {
        // The longest file name there is room for, and one that is a character too long. A name is
        // cut before it gets to be the second, so that one is an id, which is what a tool with
        // nothing usable in its name goes by.
        let (longest, unwritable) = ("a".repeat(255), "m".repeat(256));
        let named = [
            ("1", longest.as_str()),
            (&unwritable, "!"),
            ("3", "x"),
            ("4", "z"),
        ];
        let tools = named.map(|(id, name)| Tool {
            id: id.to_string(),
            manifest: Manifest {
                name: name.to_string(),
                ..Manifest::default()
            },
            has_ui: false,
        });
        let store = scratch("failed-sync");
        let dir = store.agent_bin_dir("solver");
        let before = [tools[0].clone(), tools[2].clone()];
        store.write_shims(&dir, &before).expect("first sync");
        assert_eq!(names_in(&dir), [longest.as_str(), "x"]);

        assert!(matches!(store.write_shims(&dir, &tools), Err(Error::Io(_))));
        assert_eq!(names_in(&dir), [longest.as_str(), "x", "z"]);
        let _ = std::fs::remove_dir_all(store.config().root());
    }

    /// An agent launch goes by this error, so `sync_agent_bin` has to hand it on.
    #[test]
    fn a_sync_that_fails_says_so() {
        let store = scratch("blocked-sync");
        let dir = store.agent_bin_dir("solver");
        write_file(&dir, "").expect("a file in the directory's place");
        assert!(matches!(
            store.sync_agent_bin("solver", &[]),
            Err(Error::Io(_))
        ));
        let _ = std::fs::remove_dir_all(store.config().root());
    }

    /// Nearly every launch and turn finds the tools as the last one left them, and writes nothing.
    #[cfg(unix)]
    #[test]
    fn a_sync_with_nothing_to_change_touches_nothing() {
        let (store, ids) = store_with("untouched", &["greet"]);
        let dir = store.sync_agent_bin("solver", &ids).expect("agent bin");

        let long_ago = std::time::UNIX_EPOCH + std::time::Duration::from_secs(1_000_000_000);
        // The directory's own time moves with every entry made, renamed or removed in it, so it
        // answers for files that came and went as well.
        let watched = [dir.join("greet"), dir];
        for path in &watched {
            std::fs::File::open(path)
                .and_then(|file| file.set_modified(long_ago))
                .expect("backdate");
        }
        store.sync_agent_bin("solver", &ids).expect("second sync");
        for path in &watched {
            let modified = std::fs::metadata(path).and_then(|meta| meta.modified());
            assert_eq!(modified.expect("mtime"), long_ago, "{}", path.display());
        }
        let _ = std::fs::remove_dir_all(store.config().root());
    }

    /// Updating the directory in place ends where building it from nothing would, whatever it was
    /// found to hold.
    #[test]
    fn a_sync_leaves_the_enabled_shims_and_nothing_else() {
        let names = ["blocked", "cased", "dropped", "edited", "kept", "unset"];
        let (store, ids) = store_with("converge", &names);
        let dir = store.sync_agent_bin("solver", &ids).expect("agent bin");
        assert_eq!(names_in(&dir), names);

        std::fs::remove_file(dir.join("blocked")).expect("rm");
        std::fs::create_dir_all(dir.join("blocked").join("inner")).expect("mkdir");
        std::fs::create_dir_all(dir.join("stray-dir").join("inner")).expect("mkdir");
        std::fs::write(dir.join("stray"), "").expect("write");
        std::fs::write(dir.join("edited"), "#!/bin/sh\nexit 1\n").expect("write");
        // Where the file system ignores case, a file renamed onto this one keeps its spelling.
        std::fs::remove_file(dir.join("cased")).expect("rm");
        std::fs::write(dir.join("CASED"), "#!/bin/sh\n").expect("write");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt as _;
            std::fs::set_permissions(dir.join("unset"), std::fs::Permissions::from_mode(0o644))
                .expect("chmod");
        }

        let enabled: Vec<String> = ids.into_iter().filter(|id| id != "dropped").collect();
        store.sync_agent_bin("solver", &enabled).expect("sync");
        assert_eq!(names_in(&dir), enabled);
        for id in &enabled {
            let tool = store.get(id).expect("get").expect("present");
            let text = std::fs::read_to_string(dir.join(id)).expect("shim");
            assert_eq!(text, shim(&tool));
            #[cfg(unix)]
            assert_eq!(mode_of(&dir.join(id)), 0o755, "{id}");
        }

        store.sync_agent_bin("solver", &[]).expect("empty sync");
        assert!(names_in(&dir).is_empty());
        let _ = std::fs::remove_dir_all(store.config().root());
    }

    /// Another sync may be about to rename the fresh one into place. Nobody will come back for the
    /// old one, and nothing else would ever remove it.
    #[test]
    fn an_unfinished_shim_is_removed_only_once_it_is_old() {
        let store = scratch("unfinished");
        let dir = store.sync_agent_bin("solver", &[]).expect("agent bin");
        let [fresh, old] = ["1.0", "1.1"].map(|n| format!("{UNFINISHED_PREFIX}{n}"));
        for name in [&fresh, &old] {
            std::fs::write(dir.join(name), "#!/bin/sh\n").expect("write");
        }
        std::fs::File::options()
            .write(true)
            .open(dir.join(&old))
            .and_then(|file| {
                file.set_modified(std::time::SystemTime::now() - UNFINISHED_MAX_AGE * 2)
            })
            .expect("backdate");

        store.sync_agent_bin("solver", &[]).expect("sync");
        assert_eq!(names_in(&dir), [fresh]);
        let _ = std::fs::remove_dir_all(store.config().root());
    }

    /// What a sync removes is only ever its own directory's. A link standing in for that directory
    /// is replaced, and the directory at its other end keeps everything it has.
    #[cfg(unix)]
    #[test]
    fn a_bin_directory_that_is_a_link_is_not_followed() {
        let (store, ids) = store_with("linked-dir", &["greet"]);
        let elsewhere = store.config().root().join("elsewhere");
        std::fs::create_dir_all(&elsewhere).expect("mkdir");
        std::fs::write(elsewhere.join("mine"), "").expect("write");
        let dir = store.agent_bin_dir("solver");
        std::fs::create_dir_all(dir.parent().expect("parent")).expect("mkdir");
        std::os::unix::fs::symlink(&elsewhere, &dir).expect("link");

        store.sync_agent_bin("solver", &ids).expect("sync");
        assert_eq!(names_in(&elsewhere), ["mine"]);
        assert!(!dir.is_symlink());
        assert_eq!(names_in(&dir), ["greet"]);
        let _ = std::fs::remove_dir_all(store.config().root());
    }

    #[test]
    fn run_executes_and_captures_output() {
        let store = scratch("run");
        let tool = store
            .create_file("echoer", None, "sh", None, None)
            .expect("create");
        store
            .write_script(&tool.id, "printf 'ran:%s' \"$1\"\n")
            .expect("write");
        let out = store.run(&tool.id, &["ok".to_string()], None).expect("run");
        assert!(out.ok());
        assert_eq!(out.output, "ran:ok");
    }

    /// A tool describes itself from the moment it is created: the starter answers `llm help`, so
    /// enabling a brand-new tool on an agent already puts something real in that agent's prompt —
    /// a `TODO` to replace, rather than silence to notice.
    #[test]
    fn a_new_tool_answers_llm_help_out_of_the_box() {
        let store = scratch("starter-help");
        let tool = store
            .create_file("greet", Some("Say hello.".into()), "sh", None, None)
            .expect("create");

        let described = store.help_for(&[tool.id.clone()]);
        assert_eq!(described.len(), 1);
        assert_eq!(described[0].name, "greet");
        assert_eq!(described[0].description.as_deref(), Some("Say hello."));
        let help = described[0]
            .help
            .as_deref()
            .expect("the starter's own help");
        assert!(help.starts_with("greet —"), "{help}");
        assert!(help.contains("Usage: greet"), "{help}");

        // The `ts` starter carries the same branch; running it would need bun, so read the script.
        let ts = store
            .create_file("greet-ts", None, "ts", None, None)
            .expect("create");
        let script = store.read_script(&ts.id).expect("read");
        assert!(script.contains(r#"args[0] === "llm""#), "{script}");
    }

    /// A tool enabled on nothing is asked nothing, and an unregistered id contributes no entry —
    /// the two ways a prompt would otherwise gain a command that isn't there.
    #[test]
    fn help_covers_exactly_the_enabled_registered_tools() {
        let store = scratch("help-scope");
        let tool = store
            .create_file("greet", None, "sh", None, None)
            .expect("create");
        assert!(store.help_for(&[]).is_empty());
        assert!(store.help_for(&["ghost".to_string()]).is_empty());

        store.archive(&tool.id).expect("archive");
        assert!(
            store.help_for(&[tool.id]).is_empty(),
            "an archived tool has no shim, so it must not be described"
        );
    }

    #[test]
    fn mutating_an_unregistered_tool_is_not_found() {
        let store = scratch("missing");
        assert!(matches!(store.archive("ghost"), Err(Error::NotFound(_))));
        assert!(matches!(
            store.read_script("ghost"),
            Err(Error::NotFound(_))
        ));
        assert!(store.get("ghost").expect("get").is_none());
        assert!(!store.remove("ghost").expect("remove missing"));
    }

    #[test]
    fn invalid_ids_never_touch_disk() {
        let store = scratch("invalid");
        assert!(matches!(store.get("../escape"), Err(Error::InvalidId(_))));
        assert!(matches!(store.remove(".."), Err(Error::InvalidId(_))));
        assert!(matches!(store.tool_dir("a/b"), Err(Error::InvalidId(_))));
    }

    #[test]
    fn list_skips_the_bin_dir_and_dirs_without_a_manifest() {
        let store = scratch("skip");
        store
            .create_file("real", None, "sh", None, None)
            .expect("create");
        std::fs::create_dir_all(store.dir().join("bare")).expect("mkdir");
        let all = store.list().expect("list");
        assert_eq!(all.len(), 1, "only the real tool is listed");
        assert_eq!(all[0].manifest.name, "real");
    }

    #[test]
    fn ui_template_read_write_clear_and_has_ui_flag() {
        let store = scratch("ui-template");
        let tool = store
            .create_file("deploy-status", None, "sh", None, None)
            .expect("create");

        assert!(!tool.has_ui);
        assert!(!store.has_ui(&tool.id));
        assert_eq!(store.read_ui(&tool.id).expect("read empty"), None);

        let path = store.ui_path(&tool.id).expect("ui path");
        assert!(path.ends_with(format!("{}/ui.html", tool.id)));

        let html = "<div><strong>Status:</strong> OK</div>\n";
        store.write_ui(&tool.id, html).expect("write ui");
        assert!(store.has_ui(&tool.id));
        assert_eq!(
            store.read_ui(&tool.id).expect("read ui").as_deref(),
            Some(html)
        );
        assert!(store.get(&tool.id).expect("get").expect("present").has_ui);
        let listed = store.list().expect("list");
        assert_eq!(listed.len(), 1);
        assert!(listed[0].has_ui);

        // Clearing with blank/whitespace removes ui.html and flips has_ui back to false.
        store.write_ui(&tool.id, "   \n\t  ").expect("clear ui");
        assert!(!store.has_ui(&tool.id));
        assert!(!path.exists(), "clearing should remove ui.html from disk");
        assert_eq!(store.read_ui(&tool.id).expect("read cleared"), None);
        assert!(!store.get(&tool.id).expect("get").expect("present").has_ui);

        // Clearing an already-absent file is idempotent.
        store.write_ui(&tool.id, "").expect("clear again");

        // Unknown tool errors with NotFound.
        assert!(matches!(store.ui_path("ghost"), Err(Error::NotFound(_))));
        assert!(matches!(store.read_ui("ghost"), Err(Error::NotFound(_))));
        assert!(matches!(
            store.write_ui("ghost", "<p>hi</p>"),
            Err(Error::NotFound(_))
        ));
    }
}
