//! adi-triggers — trigger definitions ([`TriggerManifest`]) for the adi platform: a library
//! over the shared [`adi_config`] store. A trigger is a named code block plus one fact about
//! *how it launches*, and there are only two ways:
//!
//! * [`KIND_WEBHOOK`] — launched by an inbound call to the app's `/api/hooks/<name>`, with the
//!   request body as its payload.
//! * [`KIND_BACKGROUND`] — a long-lived independent process, kept alive by [`Supervisor`] for
//!   as long as the trigger is enabled.
//!
//! What a trigger *does* is its code block — shell or TypeScript, per its
//! [runtime](RUNTIME_TS) — prefilled from a [preset](presets) rather than baked into a kind.
//! Each trigger is one `<name>.toml` file under `~/.adi/mono/triggers/`.
//!
//! Both launch paths run through the same layer: [`Triggers::fire`] spawns a code block
//! detached (own process group, output to `triggers/logs/<name>.log`, settings exported as
//! `ADI_<KEY>`, payload via `ADI_PAYLOAD_FILE`), and [`Supervisor`] does the same under tokio
//! so it can wait on the process and relaunch it. Status is published to
//! `triggers/run/<name>.toml` so [`Triggers::status`] answers "is it up?" from any process.
//!
//! ```
//! # let tmp = std::env::temp_dir().join(format!("adi-triggers-doctest-{}", std::process::id()));
//! # let _ = std::fs::remove_dir_all(&tmp);
//! use adi_triggers::{Triggers, TriggerManifest};
//!
//! # let store = Triggers::with_config(adi_config::Config::with_root(&tmp));
//! // In real code: let store = Triggers::open();
//! let mut spec = TriggerManifest::default();
//! spec.kind = "webhook".into();
//! spec.code = "echo deployed".into();
//! let saved = store.save("deploy-hook", spec)?;
//! assert_eq!(saved.name, "deploy-hook");
//! assert!(saved.manifest.enabled);
//! assert!(saved.manifest.created_at > 0);
//!
//! assert_eq!(store.list()?.len(), 1);
//! assert!(store.delete("deploy-hook")?);
//! # std::fs::remove_dir_all(&tmp).ok();
//! # Ok::<(), adi_triggers::Error>(())
//! ```

#[cfg(feature = "supervisor")]
mod dispatch;
mod error;
mod fire;
mod hook_secret;
mod listing;
pub mod presets;
mod run;
#[cfg(feature = "supervisor")]
mod supervisor;
#[cfg(all(test, feature = "supervisor"))]
mod testlog;
mod trigger;

use std::collections::HashMap;
use std::path::PathBuf;

use adi_config::{Config, ConfigFile, now_unix};

#[cfg(feature = "supervisor")]
pub use dispatch::{EventDispatcher, EventObserver};
pub use error::{Error, Result};
pub use fire::Firing;
pub use hook_secret::{
    HOOK_SECRET_EXTRA, HOOK_SECRET_REF_EXTRA, HookSecret, MigrateError, Migrated,
    default_secret_name, reconcile_hook_secret,
};
pub use listing::{BrokenTrigger, Listing};
pub use presets::{Preset, PresetField};
pub use run::{RunState, Status};
#[cfg(feature = "supervisor")]
pub use supervisor::Supervisor;
pub use trigger::{
    KIND_BACKGROUND, KIND_EVENT, KIND_WEBHOOK, RUNTIME_SH, RUNTIME_TS, Trigger, TriggerManifest,
    clean_trigger_on, normalize_kind, normalize_runtime, payload_project,
};

use trigger::validate_name;

/// The store module triggers live under, and each trigger file's extension.
const TRIGGERS_MODULE: &str = "triggers";
const MANIFEST_EXT: &str = "toml";

/// The event log cursor name the `supervisor`-feature event dispatcher owns. Public — and not
/// itself gated by that feature, since it names no tokio type — so a consumer without the feature
/// (the CLI's `events list`, peeking at the dispatcher's own backlog) can agree with the app on
/// which cursor that is without linking the async runtime to do it. Load-bearing: it is this
/// dispatcher's identity across restarts, so it must never change once a real install has caught
/// up under it.
pub const SUBSCRIBER: &str = "triggers.event-dispatcher";

/// The cursor that dispatcher keeps for its observer, which is told of an event at once, while
/// [`SUBSCRIBER`] stays on one for which this machine cannot start a trigger. So a dispatcher that
/// has stopped leaves both behind, and a machine that is short of something only `SUBSCRIBER`.
/// Public and unchanging for the same reasons.
pub const OBSERVER: &str = "triggers.event-observer";

/// The trigger registry: lists, reads, mutates, and fires the per-trigger manifests under the
/// `triggers` module dir. Cheap to clone; all state is on disk.
#[derive(Debug, Clone)]
pub struct Triggers {
    config: Config,
}

impl Default for Triggers {
    fn default() -> Self {
        Self::open()
    }
}

impl Triggers {
    /// Open the registry backed by the standard store (`~/.adi/mono`, honoring `$ADI_DIR`).
    #[must_use]
    pub fn open() -> Self {
        Self {
            config: Config::open(),
        }
    }

    /// Open the registry backed by a caller-supplied [`Config`] — for tests or alternate installations.
    #[must_use]
    pub fn with_config(config: Config) -> Self {
        Self { config }
    }

    /// The store this registry reads from.
    #[must_use]
    pub fn config(&self) -> &Config {
        &self.config
    }

    /// The `triggers` directory: `~/.adi/mono/triggers`.
    #[must_use]
    pub fn dir(&self) -> PathBuf {
        self.config.module(TRIGGERS_MODULE).dir().to_path_buf()
    }

    /// The manifest file handle for `name`, at `triggers/<name>.toml` (touches no disk).
    fn trigger_file(&self, name: &str) -> ConfigFile<TriggerManifest> {
        self.config.module(TRIGGERS_MODULE).manifest_file(name)
    }

    /// Every registered trigger, sorted by name. A file without a `.toml` extension is skipped;
    /// a missing `triggers/` dir yields an empty list.
    ///
    /// For whoever has to know if one is missing: a person looking at the list, an edit that is to
    /// reach every trigger. What acts on triggers unattended wants
    /// [`list_tolerant`](Self::list_tolerant).
    ///
    /// # Errors
    /// [`Error::Io`] on a directory read failure, or [`Error::Config`] if a manifest is invalid TOML.
    pub fn list(&self) -> Result<Vec<Trigger>> {
        self.load_all()?
            .into_iter()
            .map(|(_, loaded)| loaded)
            .collect()
    }

    /// Every registered trigger, as [`list`](Self::list) finds them, except that a manifest that
    /// does not load costs the caller that one trigger and no other.
    ///
    /// # Errors
    /// [`Error::Io`] on a directory read failure, or [`Error::Config`] if a manifest cannot be read
    /// for a reason that is not its own, such as a process with no descriptors left. Either way the
    /// answer is unknown, which is not the same as no triggers.
    pub fn list_tolerant(&self) -> Result<Listing> {
        let mut listing = Listing::default();
        for (name, loaded) in self.load_all()? {
            listing.add(name, loaded)?;
        }
        Ok(listing)
    }

    /// Load every manifest in the `triggers/` dir: each trigger's name, in order, and what came of
    /// it.
    fn load_all(&self) -> Result<Vec<(String, Result<Trigger>)>> {
        let entries = match std::fs::read_dir(self.dir()) {
            Ok(entries) => entries,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
            Err(e) => return Err(Error::Io(e)),
        };

        let mut all = Vec::new();
        for entry in entries {
            let entry = entry?;
            if !entry.file_type()?.is_file() {
                continue;
            }
            let Ok(file_name) = entry.file_name().into_string() else {
                continue;
            };
            let Some(name) = file_name.strip_suffix(&format!(".{MANIFEST_EXT}")) else {
                continue;
            };
            if validate_name(name).is_err() {
                continue;
            }
            let loaded = self.trigger_file(name).load().map(|mut manifest| {
                manifest.normalize();
                Trigger {
                    name: name.to_string(),
                    manifest,
                }
            });
            all.push((name.to_string(), loaded.map_err(Error::from)));
        }
        all.sort_by(|(a, _), (b, _)| a.cmp(b));
        Ok(all)
    }

    /// The trigger with this name, or `None` if it isn't registered.
    ///
    /// # Errors
    /// [`Error::InvalidName`] for an unsafe name, or [`Error::Config`] if the manifest is invalid TOML.
    pub fn get(&self, name: &str) -> Result<Option<Trigger>> {
        validate_name(name)?;
        let file = self.trigger_file(name);
        if !file.exists() {
            return Ok(None);
        }
        let mut manifest = file.load()?;
        manifest.normalize();
        Ok(Some(Trigger {
            name: name.to_string(),
            manifest,
        }))
    }

    /// Create or overwrite a trigger definition (an upsert), writing its `<name>.toml`. The
    /// store owns the timestamps: `created_at` is preserved across edits (set once on first
    /// save), `updated_at` is stamped every save — any values in `manifest` are ignored.
    ///
    /// # Errors
    /// [`Error::InvalidName`] for an unsafe name, or [`Error::Config`] on a writing failure.
    pub fn save(&self, name: &str, mut manifest: TriggerManifest) -> Result<Trigger> {
        validate_name(name)?;
        // Fold the incoming kind/runtime onto the live set, so a caller passing a retired kind
        // (or nothing at all) still writes a manifest the supervisor understands.
        manifest.normalize();
        let file = self.trigger_file(name);
        let now = now_unix();
        manifest.created_at = file.carried_created_at(now);
        manifest.updated_at = now;
        file.save(&manifest)?;
        Ok(Trigger {
            name: name.to_string(),
            manifest,
        })
    }

    /// Follow a project rename into this registry: every trigger filed under `from`, and every
    /// `trigger_on` allowlist that names it, is re-pointed at `to`. Returns how many definitions
    /// changed.
    ///
    /// Both fields matter and for different reasons: a trigger's own `project` decides the
    /// directory and database its code block runs against, while an allowlist entry decides
    /// whether it fires at all — an entry left naming a dead id silently stops matching, which is
    /// the kind of failure nobody reports because nothing happens.
    ///
    /// The timestamps are deliberately left alone: following a rename is not an edit anybody made.
    ///
    /// # Errors
    /// [`Error::Config`] if a manifest can't be written, plus everything [`list`](Self::list) can
    /// return.
    pub fn rename_project(&self, from: &str, to: &str) -> Result<usize> {
        let mut changed = 0;
        for mut trigger in self.list()? {
            let mut touched = false;
            if trigger.manifest.project.as_deref() == Some(from) {
                trigger.manifest.project = Some(to.to_string());
                touched = true;
            }
            for allowed in &mut trigger.manifest.trigger_on {
                if allowed == from {
                    *allowed = to.to_string();
                    touched = true;
                }
            }
            if !touched {
                continue;
            }
            self.trigger_file(&trigger.name).save(&trigger.manifest)?;
            changed += 1;
        }
        Ok(changed)
    }

    /// Fire a registered trigger: spawn its code block detached, with `payload` (an event body,
    /// if the source carries one) handed over via `ADI_PAYLOAD_FILE`/`ADI_PAYLOAD`, and `headers`
    /// (the request's HTTP headers, for a webhook delivery) via `ADI_HEADERS_FILE`. This is the
    /// mechanism every event source funnels into — the webhook endpoint passes the request body
    /// and headers, a manual fire passes `None` for both. Enabled-ness is *not* checked here:
    /// gating belongs to the event source (a manual fire is an explicit user action and always
    /// allowed).
    ///
    /// Both files are written for this fire alone, so deliveries that overlap never read each
    /// other's, and they are removed when the code block exits — a block that leaves work
    /// running behind it must have read them by then.
    ///
    /// # Errors
    /// [`Error::NotFound`] for an unregistered name, plus everything the spawn can return
    /// ([`Error::NoCode`], [`Error::Io`], [`Error::Launch`]).
    pub fn fire(
        &self,
        name: &str,
        payload: Option<&[u8]>,
        headers: Option<&HashMap<String, String>>,
    ) -> Result<Firing> {
        let trigger = self
            .get(name)?
            .ok_or_else(|| Error::NotFound(name.to_string()))?;
        if normalize_runtime(&trigger.manifest.runtime) == RUNTIME_TS {
            let _ = adi_sdk::ensure_client(&self.config);
        }
        let run_env = self.run_env(trigger.manifest.project.as_deref());
        fire::fire(&self.dir(), &trigger, payload, headers, None, &run_env).map_err(Error::from)
    }

    /// Fire a registered trigger *because a platform event matched it*: like [`fire`](Self::fire),
    /// but the concrete event name is handed to the code block as `ADI_EVENT` in addition to the
    /// payload. This is the path the [`EventDispatcher`] takes for every [event
    /// trigger](KIND_EVENT) whose patterns match a drained event — a platform event carries no
    /// request headers, so this never writes `ADI_HEADERS_FILE`.
    ///
    /// # Errors
    /// [`Error::NotFound`] for an unregistered name, plus everything the spawn can return
    /// ([`Error::NoCode`], [`Error::Io`], [`Error::Launch`]), each filed by whether the same fire
    /// could work later.
    #[cfg(feature = "supervisor")]
    pub(crate) fn fire_event(
        &self,
        name: &str,
        event: &str,
        payload: Option<&[u8]>,
    ) -> std::result::Result<Firing, fire::NotFired> {
        let trigger = self
            .get(name)?
            .ok_or_else(|| Error::NotFound(name.to_string()))?;
        if normalize_runtime(&trigger.manifest.runtime) == RUNTIME_TS {
            let _ = adi_sdk::ensure_client(&self.config);
        }
        let run_env = self.run_env(trigger.manifest.project.as_deref());
        fire::fire(&self.dir(), &trigger, payload, None, Some(event), &run_env)
    }

    /// The environment a trigger's code block runs with.
    ///
    /// Two things go in. First the secrets: every global secret plus the trigger's project's,
    /// resolved (project overrides global) into literal `KEY=value` pairs — a namespace distinct
    /// from the `ADI_<KEY>` settings. Then the pointer to the trigger's scope of the shared
    /// database (`ADI_DB`), so a `ts` block's `import … from "@adi/db"` and a `sh` block's `adi-db`
    /// reach the right file with no setup. The database pair goes last, so it wins over a secret
    /// that happens to be named `ADI_DB` rather than being silently redirected by one.
    ///
    /// Resolved against **this store's** [`Config`], so a test store stays isolated. Best-effort:
    /// if the secrets store can't be read or decrypted, the launch proceeds with no injected
    /// secrets rather than failing.
    pub(crate) fn run_env(&self, project: Option<&str>) -> Vec<(String, String)> {
        let secrets = adi_secrets::Secrets::with_config(self.config.clone());
        // Whichever secret in scope is a due callback-relay OAuth secret (ADI-MONO-248)
        // refreshes here, before `resolve` below reads it — so the env a trigger fires with is
        // never a token already dead at the moment of injection. Best-effort, like the rest of
        // this function; a long-lived supervised trigger can still outlive the token it started
        // with. A plain secret or an oauth-router one is untouched.
        adi_oauth::token::refresh_relay_secrets_sync(
            &secrets,
            adi_oauth::token::relay_secrets_in_scope(&secrets, project),
        );
        let mut env: Vec<(String, String)> = secrets
            .resolve(project)
            .unwrap_or_default()
            .into_iter()
            .collect();
        env.extend(self.config.db_env(project));
        env
    }

    /// When the trigger last fired (Unix epoch seconds, from its log's mtime), or `None` if it
    /// never fired or isn't safely named.
    #[must_use]
    pub fn last_fired(&self, name: &str) -> Option<u64> {
        validate_name(name).ok()?;
        fire::last_fired(&self.dir(), name)
    }

    /// The tail of the trigger's most recent fire log, or `None` if it never fired or isn't
    /// safely named.
    #[must_use]
    pub fn read_log(&self, name: &str) -> Option<String> {
        validate_name(name).ok()?;
        fire::read_log(&self.dir(), name)
    }

    /// Whether a background trigger is up right now, and since when — read from the state its
    /// supervisor publishes, so this answers correctly from *any* process (the CLI included,
    /// even though supervision happens inside the app). `None` means nothing is running it: a
    /// webhook trigger, a disabled one, or one whose supervisor has gone away.
    #[must_use]
    pub fn status(&self, name: &str) -> Status {
        validate_name(name).ok()?;
        let state: RunState = self.run_file(name).load().ok()?;
        state.is_live().then_some(state)
    }

    /// Every published run state, as `(trigger name, state)` — including stale ones, which is
    /// the point: a supervisor starting up uses these to find processes a previous one left
    /// behind. Unreadable entries are skipped rather than failing the sweep.
    #[must_use]
    pub fn published_run_states(&self) -> Vec<(String, RunState)> {
        let dir = self.dir().join(run::RUN_DIR);
        let Ok(entries) = std::fs::read_dir(dir) else {
            return Vec::new();
        };
        entries
            .flatten()
            .filter_map(|entry| {
                let file_name = entry.file_name().into_string().ok()?;
                let name = file_name
                    .strip_suffix(&format!(".{MANIFEST_EXT}"))?
                    .to_string();
                validate_name(&name).ok()?;
                let state = self.run_file(&name).load().ok()?;
                Some((name, state))
            })
            .collect()
    }

    /// The run-state file for `name`, at `triggers/run/<name>.toml`.
    fn run_file(&self, name: &str) -> ConfigFile<RunState> {
        self.config
            .module(TRIGGERS_MODULE)
            .file(&format!("{}/{name}.{MANIFEST_EXT}", run::RUN_DIR))
    }

    /// Publish a supervised trigger's run state for other processes to read. Best-effort: a
    /// status file that can't be written costs a status readout, never the running process.
    #[cfg(feature = "supervisor")]
    pub(crate) fn publish_run_state(&self, name: &str, state: &RunState) {
        if validate_name(name).is_ok() {
            let _ = self.run_file(name).save(state);
        }
    }

    /// Withdraw a trigger's published run state — it is no longer running.
    #[cfg(feature = "supervisor")]
    pub(crate) fn clear_run_state(&self, name: &str) {
        if validate_name(name).is_ok() {
            let _ = self
                .config
                .module(TRIGGERS_MODULE)
                .remove_raw(&format!("{}/{name}.{MANIFEST_EXT}", run::RUN_DIR));
        }
    }

    /// Take the lock that makes its holder the store's one supervisor, or `None` while another
    /// supervisor has it, in this process or any other.
    ///
    /// The kernel gives the lock up for a host that is killed, and the triggers that host leaves
    /// running do not keep it: std opens files close-on-exec. A holder that lives on has to
    /// [unlock](std::fs::File::unlock) it, not just drop it. Until it execs, a child that some
    /// other thread is spawning has the file open too, and the lock lasts until the last copy is
    /// closed.
    ///
    /// Nothing may remove the lock file, because a supervisor that then created a new one would
    /// lock that beside the holder of the old.
    ///
    /// # Errors
    /// [`Error::Config`] or [`Error::Io`] when the lock file can't be created, opened, or locked.
    #[cfg(feature = "supervisor")]
    pub(crate) fn lock_supervision(&self) -> Result<Option<std::fs::File>> {
        let dir = self
            .config
            .module(TRIGGERS_MODULE)
            .ensure_dir()?
            .join(run::RUN_DIR);
        std::fs::create_dir_all(&dir)?;
        let file = std::fs::File::options()
            .write(true)
            .create(true)
            .truncate(false)
            .open(dir.join(run::LOCK_FILE))?;
        match file.try_lock() {
            Ok(()) => Ok(Some(file)),
            Err(std::fs::TryLockError::WouldBlock) => Ok(None),
            Err(std::fs::TryLockError::Error(e)) => Err(Error::Io(e)),
        }
    }

    /// Delete a trigger definition (its fire log is kept — history is cheap and separate).
    /// Returns `false` if it wasn't registered.
    ///
    /// # Errors
    /// [`Error::InvalidName`] for an unsafe name, or [`Error::Config`] on a removal failure.
    pub fn delete(&self, name: &str) -> Result<bool> {
        validate_name(name)?;
        Ok(self.config.module(TRIGGERS_MODULE).remove_manifest(name)?)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scratch(tag: &str) -> Triggers {
        let root = std::env::temp_dir().join(format!(
            "adi-triggers-{tag}-{}-{:?}",
            std::process::id(),
            std::thread::current().id(),
        ));
        let _ = std::fs::remove_dir_all(&root);
        Triggers::with_config(Config::with_root(root))
    }

    fn spec(kind: &str, code: &str) -> TriggerManifest {
        TriggerManifest {
            kind: kind.into(),
            code: code.into(),
            ..TriggerManifest::default()
        }
    }

    #[test]
    fn save_then_get_and_list_round_trip() {
        let store = scratch("crud");
        assert!(store.list().expect("empty list").is_empty());

        let mut m = spec(KIND_WEBHOOK, "echo deployed");
        m.description = "Redeploy on push".into();
        m.project = Some("demo".into());
        m.extra.insert("secret".into(), "s3cr3t".into());
        let saved = store.save("deploy-hook", m).expect("save");
        assert_eq!(saved.name, "deploy-hook");
        assert_eq!(saved.manifest.kind, KIND_WEBHOOK);
        assert_eq!(saved.manifest.project.as_deref(), Some("demo"));
        assert_eq!(
            saved.manifest.extra.get("secret").map(String::as_str),
            Some("s3cr3t")
        );
        assert!(saved.manifest.enabled);
        assert!(saved.manifest.created_at > 0);

        let got = store.get("deploy-hook").expect("get").expect("present");
        assert_eq!(got, saved);
        assert_eq!(store.list().expect("list").len(), 1);
    }

    #[test]
    fn save_is_an_upsert_that_preserves_created_at() {
        let store = scratch("upsert");
        let first = store
            .save("a", spec(KIND_BACKGROUND, "true"))
            .expect("create");
        let created = first.manifest.created_at;
        assert!(created > 0);

        let mut edited = spec(KIND_BACKGROUND, "date");
        edited.enabled = false;
        let second = store.save("a", edited).expect("update");
        assert_eq!(second.manifest.kind, KIND_BACKGROUND);
        assert!(!second.manifest.enabled);
        assert_eq!(second.manifest.created_at, created);
        assert_eq!(store.list().expect("list").len(), 1);
    }

    #[test]
    fn rename_project_follows_both_the_owner_and_the_allowlist() {
        let store = scratch("rename-project");
        let mut owned = spec(KIND_BACKGROUND, "true");
        owned.project = Some("old".into());
        let saved = store.save("owned", owned).expect("owned");

        let mut listener = spec(KIND_EVENT, "true");
        listener.trigger_on = vec!["old".into(), "other".into()];
        store.save("listener", listener).expect("listener");

        let mut stranger = spec(KIND_BACKGROUND, "true");
        stranger.project = Some("other".into());
        store.save("stranger", stranger).expect("stranger");

        assert_eq!(store.rename_project("old", "new").expect("rename"), 2);

        let owned = store.get("owned").expect("get").expect("present");
        assert_eq!(owned.manifest.project.as_deref(), Some("new"));
        // Following a rename is nobody's edit, so the definition's own clock does not move.
        assert_eq!(owned.manifest.updated_at, saved.manifest.updated_at);

        let listener = store.get("listener").expect("get").expect("present");
        assert_eq!(listener.manifest.trigger_on, vec!["new", "other"]);

        let stranger = store.get("stranger").expect("get").expect("present");
        assert_eq!(stranger.manifest.project.as_deref(), Some("other"));

        assert_eq!(store.rename_project("old", "new").expect("again"), 0);
    }

    /// The panel, the CLI and a rename have to hear about a manifest that does not load. A rename
    /// that passed over it would leave it naming a project that is gone.
    #[test]
    fn a_manifest_that_does_not_load_fails_the_list_and_is_set_apart_by_the_tolerant_one() {
        let store = scratch("broken");
        let saved = store
            .save("good", spec(KIND_EVENT, "true"))
            .expect("save good");
        for (name, bytes) in [
            ("bad", &b"kind = \""[..]),
            ("binary", b"\xff\xfe"),
            ("kindless", b"code = \"true\""),
        ] {
            std::fs::write(store.dir().join(format!("{name}.toml")), bytes).expect("write");
        }

        let is_bad = |error: Error| {
            matches!(&error, Error::Config(adi_config::Error::Parse { path, .. })
                if path.ends_with("triggers/bad.toml"))
        };
        assert!(store.list().is_err_and(is_bad));
        assert!(store.rename_project("old", "new").is_err_and(is_bad));

        let listing = store.list_tolerant().expect("tolerant list");
        assert_eq!(listing.triggers, [saved]);
        let broken: Vec<_> = listing.broken.iter().map(|b| b.name.as_str()).collect();
        assert_eq!(broken, ["bad", "binary", "kindless"]);
        let _ = std::fs::remove_dir_all(store.config().root());
    }

    /// Nothing can be said of the triggers then, and "there are none" would be saying something.
    #[test]
    fn a_directory_that_cannot_be_read_fails_the_tolerant_list_too() {
        let store = scratch("no-directory");
        assert!(
            store
                .list_tolerant()
                .expect("a store without triggers")
                .triggers
                .is_empty()
        );
        std::fs::create_dir_all(store.config().root()).expect("mkdir");
        std::fs::write(store.dir(), "").expect("a file where the directory belongs");
        assert!(matches!(store.list_tolerant(), Err(Error::Io(_))));
        let _ = std::fs::remove_dir_all(store.config().root());
    }

    #[test]
    fn delete_removes_the_trigger() {
        let store = scratch("delete");
        store
            .save("gone", spec(KIND_BACKGROUND, "true"))
            .expect("create");
        assert!(store.delete("gone").expect("delete"));
        assert!(store.get("gone").expect("get").is_none());
        assert!(!store.delete("gone").expect("delete missing"));
    }

    #[test]
    fn invalid_names_never_touch_disk() {
        let store = scratch("invalid");
        assert!(matches!(store.get("../escape"), Err(Error::InvalidName(_))));
        assert!(matches!(
            store.save("a/b", spec(KIND_BACKGROUND, "true")),
            Err(Error::InvalidName(_))
        ));
        assert!(matches!(store.delete(".."), Err(Error::InvalidName(_))));
        assert_eq!(store.last_fired("../x"), None);
        assert_eq!(store.read_log("../x"), None);
    }

    /// A state file published before start times were recorded has no such key. It has to keep
    /// loading: the supervisor's startup sweep skips a state it cannot read, and a skipped state
    /// is an orphan nobody reaps.
    #[test]
    fn a_run_state_without_a_start_time_still_loads() {
        let store = scratch("run-state-no-start");
        let run_dir = store.dir().join(run::RUN_DIR);
        std::fs::create_dir_all(&run_dir).expect("run dir");
        std::fs::write(
            run_dir.join("bot.toml"),
            "pid = 4242\nstarted_at = 1700000000\nrestarts = 2\nheartbeat_at = 1700000300\n\
             command = \"sh -c true\"\n",
        )
        .expect("write the state file");

        assert_eq!(
            store.published_run_states(),
            vec![(
                "bot".to_string(),
                RunState {
                    pid: 4242,
                    started_at: 1_700_000_000,
                    started_millis: 0,
                    restarts: 2,
                    heartbeat_at: 1_700_000_300,
                    command: "sh -c true".into(),
                }
            )]
        );
    }

    #[test]
    fn firing_an_unknown_trigger_is_not_found() {
        let store = scratch("fire-missing");
        assert!(matches!(
            store.fire("ghost", None, None),
            Err(Error::NotFound(_))
        ));
    }

    #[test]
    fn fire_spawns_and_the_log_becomes_readable() {
        let store = scratch("fire");
        store
            .save("pinger", spec(KIND_BACKGROUND, "printf fired"))
            .expect("create");
        let firing = store.fire("pinger", None, None).expect("fire");
        assert!(firing.pid > 0);
        for _ in 0..100 {
            if store.read_log("pinger").as_deref() == Some("fired") {
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(20));
        }
        assert_eq!(store.read_log("pinger").as_deref(), Some("fired"));
        assert!(store.last_fired("pinger").is_some());
    }

    /// `run_env`'s pre-fire refresh pass (ADI-MONO-248 follow-up) only ever touches a *due*
    /// callback-relay OAuth secret: a fresh relay secret and an oauth-router-sourced one
    /// (`via_relay: false`), expired or not, both resolve exactly as stored — proof is that
    /// this test has no fake provider server to answer a refresh and still passes.
    #[test]
    fn run_env_leaves_non_due_and_non_relay_oauth_secrets_untouched() {
        let store = scratch("run-env-oauth-untouched");
        let secrets = adi_secrets::Secrets::with_config(store.config.clone());
        secrets
            .set_oauth(
                None,
                "FRESH_RELAY",
                &adi_secrets::OAuthToken {
                    provider: "x".into(),
                    access_token: "at-fresh".into(),
                    refresh_token: Some("rt-fresh".into()),
                    expires_at: Some(adi_config::now_unix() + 3600),
                    scope: None,
                    via_relay: true,
                },
                None,
            )
            .expect("set fresh relay secret");
        secrets
            .set_oauth(
                None,
                "EXPIRED_ROUTER",
                &adi_secrets::OAuthToken {
                    provider: "google".into(),
                    access_token: "at-stale-router".into(),
                    refresh_token: Some("rt-router".into()),
                    expires_at: Some(adi_config::now_unix().saturating_sub(10)),
                    scope: None,
                    via_relay: false,
                },
                None,
            )
            .expect("set expired router secret");

        let env: std::collections::BTreeMap<String, String> =
            store.run_env(None).into_iter().collect();
        assert_eq!(env.get("FRESH_RELAY").map(String::as_str), Some("at-fresh"));
        assert_eq!(
            env.get("EXPIRED_ROUTER").map(String::as_str),
            Some("at-stale-router")
        );
    }
}
