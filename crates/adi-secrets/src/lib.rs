//! adi-secrets — encrypted, scoped secrets for the adi platform: a pure library (no CLI, no
//! daemon) over the shared [`adi_config`] store. Each secret is one AEAD-encrypted
//! `<name>.toml` under `~/.adi/mono/secrets/`, in one of two scopes:
//!
//! * **global** — `secrets/global/<name>.toml`, available everywhere.
//! * **per-project** — `secrets/projects/<project-id>/<name>.toml`, scoped to an
//!   [`adi-projects`](adi_config) id, and overriding a global secret of the same name when a
//!   run [resolves](Secrets::resolve) its environment.
//!
//! Scope is the platform-wide `project: Option<&str>` convention — `None` is global. Values
//! are encrypted at rest (see [`crypto`]); metadata (name, description, timestamps) is
//! plaintext. Only [`reveal`](Secrets::reveal) and [`resolve`](Secrets::resolve) ever produce
//! a plaintext value; [`list`](Secrets::list)/[`get`](Secrets::get) return metadata alone.
//!
//! ```
//! # let tmp = std::env::temp_dir().join(format!("adi-secrets-doctest-{}", std::process::id()));
//! # let _ = std::fs::remove_dir_all(&tmp);
//! use adi_secrets::Secrets;
//!
//! # let store = Secrets::with_config(adi_config::Config::with_root(&tmp));
//! // In real code: let store = Secrets::open();
//! store.set(None, "API_KEY", "s3cr3t", Some("demo key"))?;
//! assert_eq!(store.reveal(None, "API_KEY")?.as_deref(), Some("s3cr3t"));
//!
//! // A project-scoped secret overrides the global one of the same name on resolve.
//! store.set(Some("proj"), "API_KEY", "proj-value", None)?;
//! let env = store.resolve(Some("proj"))?;
//! assert_eq!(env.get("API_KEY").map(String::as_str), Some("proj-value"));
//! # std::fs::remove_dir_all(&tmp).ok();
//! # Ok::<(), adi_secrets::Error>(())
//! ```

mod crypto;
mod error;
mod secret;
mod settings;
pub mod wrap;

use adi_config::{clean, optional};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

use adi_config::{Config, ConfigFile, now_unix};

pub use error::{Error, Result};
pub use secret::{OAuthInfo, OAuthToken, Secret, Wrap, WrappedSecret};
pub use settings::{Missing, UserSecretsPolicy, UserSettings, effective_missing};

use secret::{Manifest, OAuthMeta, validate_name, validate_project};

/// A held [`Secrets::lock`] — releases the advisory lock when dropped (closing the file
/// descriptor releases an `flock`, same as every other holder of one, including a process that
/// crashed while holding it).
#[derive(Debug)]
pub struct SecretLock {
    _file: std::fs::File,
}

/// The store module secrets live under, and the scope subdirectories within it.
const SECRETS_MODULE: &str = "secrets";
const GLOBAL_DIR: &str = "global";
const PROJECTS_DIR: &str = "projects";
const USERS_DIR: &str = "users";

/// Where a secret lives — a **third kind of scope**, not a
/// reserved project id: `adi-app` keeps node passwords in a pseudo-project called `fleet-nodes`
/// (`adi-app/src/viewer.rs:27`), which works only because nothing resolves that scope into a run.
/// A user scope exists *to be* resolved into runs, so `User`'s id must never be mistaken for a
/// [`Project`](Self::Project) id even though both pass the same filesystem-name check
/// ([`validate_project`]).
///
/// [`Secrets::set`]/[`list`](Secrets::list)/[`get`](Secrets::get)/[`reveal`](Secrets::reveal)/
/// [`remove`](Secrets::remove) — the ones whose public signature is `project: Option<&str>` —
/// are thin wrappers over this: `None` is [`Global`](Self::Global), `Some(id)` is
/// [`Project`](Self::Project). There is no `Option`-shaped convenience for [`User`](Self::User),
/// because a user scope is a capability with its own rules (§4.2, §7), not a drop-in third
/// `Option` variant.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Scope<'a> {
    /// `secrets/global/<name>.toml` — available everywhere.
    Global,
    /// `secrets/projects/<id>/<name>.toml` — scoped to an [`adi-projects`](adi_config) id.
    Project(&'a str),
    /// `secrets/users/<u>/<name>.toml` — scoped to one minted user id
    ///. Wrapped to the user's device from phase 2 on; in phase 1
    /// nothing writes one.
    User(&'a str),
}

impl<'a> Scope<'a> {
    /// The platform-wide `project: Option<&str>` convention, lifted into a [`Scope`]: `None` is
    /// [`Global`](Self::Global), `Some(id)` is [`Project`](Self::Project). Never produces
    /// [`User`](Self::User) — there is no `Option` shape for it.
    fn from_project(project: Option<&'a str>) -> Self {
        match project {
            None => Self::Global,
            Some(id) => Self::Project(id),
        }
    }
}

/// The secrets store: sets, reads, and resolves per-scope encrypted secrets under the
/// `secrets` module dir. Cheap to clone; all state is on disk.
#[derive(Debug, Clone)]
pub struct Secrets {
    config: Config,
}

impl Default for Secrets {
    fn default() -> Self {
        Self::open()
    }
}

impl Secrets {
    /// Open the store backed by the standard store (`~/.adi/mono`, honoring `$ADI_DIR`).
    #[must_use]
    pub fn open() -> Self {
        Self {
            config: Config::open(),
        }
    }

    /// Open the store backed by a caller-supplied [`Config`] — for tests or alternate installs.
    #[must_use]
    pub fn with_config(config: Config) -> Self {
        Self { config }
    }

    /// The store this reads from.
    #[must_use]
    pub fn config(&self) -> &Config {
        &self.config
    }

    /// The `secrets` directory: `~/.adi/mono/secrets`.
    #[must_use]
    pub fn dir(&self) -> PathBuf {
        self.config.module(SECRETS_MODULE).dir().to_path_buf()
    }

    /// Set (create or overwrite) a secret in a scope: `None` for global, `Some(project-id)`
    /// for a project. The value is encrypted at rest; `created_at` is preserved across an
    /// overwrite. Returns the metadata [`Secret`] (never the value).
    ///
    /// # Errors
    /// [`Error::InvalidName`] for an unsafe name or project id, [`Error::Crypto`] on a key or
    /// cipher failure, or [`Error::Config`]/[`Error::Io`] on a write failure.
    pub fn set(
        &self,
        project: Option<&str>,
        name: &str,
        value: &str,
        description: Option<&str>,
    ) -> Result<Secret> {
        let scope = Scope::from_project(project);
        let file = self.manifest_file(scope, name)?;
        self.ensure_scope_dir(scope)?;

        let key = crypto::load_or_create_key(&self.dir())?;
        let (nonce, ciphertext) = crypto::encrypt(&key, &aad(scope, name), value.as_bytes())?;

        let now = now_unix();
        let created_at = file.carried_created_at(now);

        let manifest = Manifest {
            description: clean(description),
            nonce,
            ciphertext,
            created_at,
            updated_at: now,
            // A plain `set` makes (or keeps) this a text secret — any prior OAuth provenance is
            // dropped, since the value no longer came from a provider.
            oauth: None,
            // `set`/`set_oauth` are the master-key path (global/project scopes); a wrapped
            // manifest is only ever built by `set_wrapped`.
            wraps: Vec::new(),
        };
        file.save(&manifest)?;
        harden_file(file.path())?;
        Ok(view(project, name, &manifest))
    }

    /// Set (create or overwrite) a secret from an OAuth token. The access token becomes the
    /// secret's encrypted value (so it injects into runs exactly like a text secret); the
    /// refresh token is encrypted separately; the provider, lifetime, and scope are stored as
    /// metadata. `created_at` is preserved across a refresh. Returns the metadata [`Secret`].
    ///
    /// # Errors
    /// [`Error::InvalidName`] for an unsafe name / project id / provider, [`Error::Crypto`] on a
    /// key or cipher failure, or [`Error::Config`]/[`Error::Io`] on a write failure.
    pub fn set_oauth(
        &self,
        project: Option<&str>,
        name: &str,
        token: &OAuthToken,
        description: Option<&str>,
    ) -> Result<Secret> {
        let scope = Scope::from_project(project);
        let file = self.manifest_file(scope, name)?;
        // The provider is later joined into a URL path (`/refresh/<provider>`), so it must be a
        // safe segment too.
        validate_project(&token.provider)?;
        self.ensure_scope_dir(scope)?;

        let key = crypto::load_or_create_key(&self.dir())?;
        let (nonce, ciphertext) =
            crypto::encrypt(&key, &aad(scope, name), token.access_token.as_bytes())?;
        let (refresh_nonce, refresh_ciphertext) = match token.refresh_token.as_deref() {
            Some(rt) if !rt.is_empty() => {
                let (n, c) = crypto::encrypt(&key, &aad_refresh(scope, name), rt.as_bytes())?;
                (Some(n), Some(c))
            }
            _ => (None, None),
        };

        let now = now_unix();
        let created_at = file.carried_created_at(now);

        let manifest = Manifest {
            description: clean(description),
            nonce,
            ciphertext,
            created_at,
            updated_at: now,
            oauth: Some(OAuthMeta {
                provider: token.provider.clone(),
                obtained_at: now,
                expires_at: token.expires_at,
                scope: token.scope.clone(),
                refresh_nonce,
                refresh_ciphertext,
                via_relay: token.via_relay,
            }),
            wraps: Vec::new(),
        };
        file.save(&manifest)?;
        harden_file(file.path())?;
        Ok(view(project, name, &manifest))
    }

    /// Decrypt and return an OAuth secret's stored refresh token, or `None` if it isn't set or
    /// holds no refresh token. Server-side only — the refresh token is used to mint a new access
    /// token and is never surfaced to a client.
    ///
    /// # Errors
    /// [`Error::InvalidName`] for an unsafe name/id, [`Error::Decrypt`] if it can't be decrypted,
    /// or [`Error::Config`]/[`Error::Crypto`] on a load/key failure.
    pub fn reveal_refresh(&self, project: Option<&str>, name: &str) -> Result<Option<String>> {
        let scope = Scope::from_project(project);
        let file = self.manifest_file(scope, name)?;
        if !file.exists() {
            return Ok(None);
        }
        let manifest: Manifest = file.load()?;
        let Some(oauth) = manifest.oauth else {
            return Ok(None);
        };
        let (Some(nonce), Some(ciphertext)) = (oauth.refresh_nonce, oauth.refresh_ciphertext)
        else {
            return Ok(None);
        };
        let key = crypto::load_or_create_key(&self.dir())?;
        let plaintext = crypto::decrypt(&key, &aad_refresh(scope, name), &nonce, &ciphertext)?;
        Ok(Some(decode_value(plaintext)?))
    }

    /// Every secret in one scope, metadata only, sorted by name. `None` lists global secrets;
    /// `Some(id)` lists that project's. A missing scope dir yields an empty list. This is
    /// scope-specific — it does **not** merge global into a project (that is [`resolve`]).
    ///
    /// [`resolve`]: Self::resolve
    ///
    /// # Errors
    /// [`Error::InvalidName`] for an unsafe project id, [`Error::Io`] on a read failure, or
    /// [`Error::Config`] if a manifest is invalid TOML.
    pub fn list(&self, project: Option<&str>) -> Result<Vec<Secret>> {
        let scope = Scope::from_project(project);
        let dir = self.scope_dir(scope)?;
        let Some(entries) = optional(std::fs::read_dir(dir))? else {
            return Ok(Vec::new());
        };

        let mut secrets = Vec::new();
        for entry in entries {
            let entry = entry?;
            if !entry.file_type()?.is_file() {
                continue;
            }
            let Ok(file_name) = entry.file_name().into_string() else {
                continue;
            };
            // The key name is the `<name>.toml` stem; skip the key file and anything else.
            let Some(name) = file_name.strip_suffix(".toml") else {
                continue;
            };
            if validate_name(name).is_err() {
                continue;
            }
            let manifest = self.manifest_file(scope, name)?.load()?;
            secrets.push(view(project, name, &manifest));
        }
        secrets.sort_by(|a, b| a.name.cmp(&b.name));
        Ok(secrets)
    }

    /// Every secret across every scope — the global set plus each project's — metadata only,
    /// sorted by scope then name (global first). This is what a UI lists once and filters by
    /// `project` client-side; a run uses [`resolve`](Self::resolve) instead.
    ///
    /// **Never walks `users/`.** This backs the admin-facing secrets page (`GET /api/secrets`),
    /// and a user scope is write-only: an admin and the user
    /// themselves can set, replace and remove a user secret, but no API — this one included —
    /// ever lists or reveals its value.
    ///
    /// # Errors
    /// [`Error::Io`] on a read failure, or [`Error::Config`] if a manifest is invalid TOML.
    pub fn list_all(&self) -> Result<Vec<Secret>> {
        let mut secrets = self.list(None)?;

        let projects_dir = self.dir().join(PROJECTS_DIR);
        if let Some(entries) = optional(std::fs::read_dir(projects_dir))? {
            for entry in entries {
                let entry = entry?;
                if !entry.file_type()?.is_dir() {
                    continue;
                }
                let Ok(id) = entry.file_name().into_string() else {
                    continue;
                };
                if validate_project(&id).is_err() {
                    continue;
                }
                secrets.extend(self.list(Some(&id))?);
            }
        }
        // Global (project == None) sorts first, then by project id, then by name.
        secrets.sort_by(|a, b| (&a.project, &a.name).cmp(&(&b.project, &b.name)));
        Ok(secrets)
    }

    /// The metadata for one secret, or `None` if it isn't set in this scope. Never the value.
    ///
    /// # Errors
    /// [`Error::InvalidName`] for an unsafe name/id, or [`Error::Config`] on invalid TOML.
    pub fn get(&self, project: Option<&str>, name: &str) -> Result<Option<Secret>> {
        let file = self.manifest_file(Scope::from_project(project), name)?;
        if !file.exists() {
            return Ok(None);
        }
        Ok(Some(view(project, name, &file.load()?)))
    }

    /// Decrypt and return one secret's plaintext value, or `None` if it isn't set in this
    /// scope. This is the **only** single-secret path that produces a plaintext value — kept
    /// explicit so callers opt into revealing.
    ///
    /// # Errors
    /// [`Error::InvalidName`] for an unsafe name/id, [`Error::Decrypt`] if the value can't be
    /// decrypted, or [`Error::Config`]/[`Error::Crypto`] on a load/key failure.
    pub fn reveal(&self, project: Option<&str>, name: &str) -> Result<Option<String>> {
        let scope = Scope::from_project(project);
        let file = self.manifest_file(scope, name)?;
        if !file.exists() {
            return Ok(None);
        }
        let manifest: Manifest = file.load()?;
        let key = crypto::load_or_create_key(&self.dir())?;
        let plaintext = crypto::decrypt(
            &key,
            &aad(scope, name),
            &manifest.nonce,
            &manifest.ciphertext,
        )?;
        Ok(Some(decode_value(plaintext)?))
    }

    /// Acquire an OS-level advisory lock (`flock`) serializing a read-refresh-write cycle on one
    /// secret **across processes**, not just threads — `adi-oauth`'s own rotating-refresh-token
    /// race (ADI-MONO-248 follow-up): `adi-app` and `adi-mono` are separate processes, so an
    /// in-process `Mutex` alone can't stop both from reading the same about-to-expire secret,
    /// each refreshing it, and the second write clobbering the first's rotated refresh token.
    ///
    /// Blocks the calling thread until held. The lock file is a sibling of the secret's own
    /// manifest and touches nothing else about it — `set`/`get`/`reveal` themselves never take
    /// this lock, only a caller doing its own read-modify-write around a rotating credential
    /// needs to, and [`rename_project`](Self::rename_project), which moves one.
    ///
    /// # Errors
    /// [`Error::InvalidName`] for an unsafe name/id, or [`Error::Io`] on a filesystem failure.
    pub fn lock(&self, project: Option<&str>, name: &str) -> Result<SecretLock> {
        let path = self
            .manifest_file(Scope::from_project(project), name)?
            .path()
            .with_extension("toml.lock");
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent)?;
        }
        let file = std::fs::OpenOptions::new()
            .create(true)
            .truncate(false)
            .write(true)
            .open(&path)?;
        fs2::FileExt::lock_exclusive(&file).map_err(Error::Io)?;
        Ok(SecretLock { _file: file })
    }

    /// Follow a project rename into this store: move every secret scoped to `from` into `to`.
    /// Returns how many were moved.
    ///
    /// This cannot be a directory move. A ciphertext is bound to its exact location by its
    /// [AAD](aad) — that binding is the thing that stops a value being copied into another
    /// project's scope and still decrypting — so each secret is decrypted under the old scope and
    /// re-encrypted under the new one, with a fresh nonce. An OAuth secret's refresh token is
    /// carried across the same way, under its own AAD. Everything else — description, both
    /// timestamps, the provider metadata — is preserved: the secret did not change, its address
    /// did.
    ///
    /// A secret with a refresh token is moved under its [`lock`](Self::lock). When a refresh holds
    /// that just then, this waits for it to finish and moves the token it stored. The other secrets
    /// go first, so a run that starts under the new id in the meantime has them.
    ///
    /// One refresh takes no lock: the manual one of a login made through `oauth-router`
    /// (`POST /api/secrets/refresh`). A rename that meets it does not wait. It can move a refresh
    /// token the provider has just retired, and the new one is then stored under the old id.
    ///
    /// The old scope's directory is removed if that leaves it empty. If something else is still in
    /// it, such as the file a [`lock`](Self::lock) leaves behind, it stays, and that is not an
    /// error. A `from` with no secrets is a no-op that touches neither the master key nor the disk.
    ///
    /// # Errors
    /// [`Error::InvalidName`] for an unsafe id on either side, [`Error::Decrypt`] if a value in
    /// scope can't be decrypted, or [`Error::Config`]/[`Error::Crypto`]/[`Error::Io`] on a key,
    /// lock or write failure, or when a moved secret can't be deleted from the old scope.
    pub fn rename_project(&self, from: &str, to: &str) -> Result<usize> {
        validate_project(from)?;
        validate_project(to)?;
        if from == to {
            return Ok(0);
        }
        let mut secrets = self.list(Some(from))?;
        if secrets.is_empty() {
            return Ok(0);
        }
        // Whatever is moved after a login that is being refreshed has to wait along with it, so the
        // logins go last.
        let can_refresh = |secret: &Secret| secret.oauth.as_ref().is_some_and(|o| o.has_refresh);
        secrets.sort_by_key(can_refresh);

        let key = crypto::load_or_create_key(&self.dir())?;
        self.ensure_scope_dir(Scope::Project(to))?;
        let mut moved = 0;
        for secret in secrets {
            let name = secret.name.as_str();
            // A refresh holds this from before it reads the refresh token until it has stored the
            // one it got in return. A move in between would take along the spent token and leave
            // the good one under the old id. The new address needs no lock, as nothing is there to
            // refresh yet, and with one lock at a time two renames never wait for each other.
            let _lock = if can_refresh(&secret) {
                Some(self.lock(Some(from), name)?)
            } else {
                None
            };
            let source = self.manifest_file(Scope::Project(from), name)?;
            // Deleted, or moved by the same rename asked for twice, while this one waited.
            if !source.exists() {
                continue;
            }
            let manifest: Manifest = source.load()?;

            let value = crypto::decrypt(
                &key,
                &aad(Scope::Project(from), name),
                &manifest.nonce,
                &manifest.ciphertext,
            )?;
            let (nonce, ciphertext) =
                crypto::encrypt(&key, &aad(Scope::Project(to), name), &value)?;
            let oauth = match manifest.oauth {
                Some(meta) => Some(recrypt_refresh(&key, from, to, name, meta)?),
                None => None,
            };

            let target = self.manifest_file(Scope::Project(to), name)?;
            target.save(&Manifest {
                description: manifest.description,
                nonce,
                ciphertext,
                created_at: manifest.created_at,
                updated_at: manifest.updated_at,
                oauth,
                // Project scope is always master-key encrypted — wraps belong to `Scope::User`
                // alone, and a project rename never touches that scope.
                wraps: Vec::new(),
            })?;
            harden_file(target.path())?;
            optional(std::fs::remove_file(source.path()))?;
            moved += 1;
        }
        // Best-effort: every secret has moved by now, so no answer here makes the rename a failure.
        // And only when it is empty — anything left behind is somebody else's (a lock file another
        // process may be holding, say), and a rename is not a licence to delete it.
        let _ = std::fs::remove_dir(self.scope_dir(Scope::Project(from))?);
        Ok(moved)
    }

    /// Delete a secret from a scope. Returns `false` if it wasn't there.
    ///
    /// # Errors
    /// [`Error::InvalidName`] for an unsafe name/id, or [`Error::Io`] on a removal failure.
    pub fn remove(&self, project: Option<&str>, name: &str) -> Result<bool> {
        let file = self.manifest_file(Scope::from_project(project), name)?;
        Ok(optional(std::fs::remove_file(file.path()))?.is_some())
    }

    /// One user's own secret names, metadata only — never a value, and never which scope at all
    /// beyond "this user's own". `project` on the returned
    /// [`Secret`] is always `None`: a user id must never be mistaken for a project id (§4.2), and
    /// nothing reads this field for a `/mine` listing anyway.
    ///
    /// # Errors
    /// [`Error::InvalidName`] for an unsafe user id, [`Error::Io`] on a read failure, or
    /// [`Error::Config`] if a manifest is invalid TOML.
    pub fn list_mine(&self, user: &str) -> Result<Vec<Secret>> {
        let scope = Scope::User(user);
        let dir = self.scope_dir(scope)?;
        let Some(entries) = optional(std::fs::read_dir(dir))? else {
            return Ok(Vec::new());
        };
        let mut secrets = Vec::new();
        for entry in entries {
            let entry = entry?;
            if !entry.file_type()?.is_file() {
                continue;
            }
            let Ok(file_name) = entry.file_name().into_string() else {
                continue;
            };
            let Some(name) = file_name.strip_suffix(".toml") else {
                continue;
            };
            // `.settings.toml` (§15 Q1) and any other dotfile can never be a secret name, so this
            // skips it the same way `list` skips anything `validate_name` would refuse.
            if validate_name(name).is_err() {
                continue;
            }
            let manifest = self.manifest_file(scope, name)?.load()?;
            secrets.push(view(None, name, &manifest));
        }
        secrets.sort_by(|a, b| a.name.cmp(&b.name));
        Ok(secrets)
    }

    /// Store one of `user`'s own values, already sealed on their device (P2.1) — the
    /// only way a [`Scope::User`] secret is ever written. Unlike [`set`](Self::set),
    /// this never touches the master key and never sees a plaintext value: `nonce`/`ciphertext`
    /// are the value already sealed under a DEK the caller generated, and `wraps` is that DEK
    /// sealed to one or more devices. `created_at` is preserved across an overwrite, exactly like
    /// [`set`](Self::set).
    ///
    /// Callers (the own-scope HTTP route) are responsible for the checks §7/§8 name before this is
    /// reached — that `wraps` is non-empty, that `name` is on the server's `overridable` list, and
    /// that `user` has a scope at all. This method itself only validates the name (so it can never
    /// be used for path traversal) and persists exactly what it is given.
    ///
    /// # Errors
    /// [`Error::InvalidName`] for an unsafe user id or secret name, or [`Error::Config`]/
    /// [`Error::Io`] on a write failure.
    pub fn set_wrapped(
        &self,
        user: &str,
        name: &str,
        description: Option<&str>,
        nonce: String,
        ciphertext: String,
        wraps: Vec<Wrap>,
    ) -> Result<Secret> {
        let scope = Scope::User(user);
        let file = self.manifest_file(scope, name)?;
        self.ensure_scope_dir(scope)?;

        let now = now_unix();
        let created_at = file.carried_created_at(now);

        let manifest = Manifest {
            description: clean(description),
            nonce,
            ciphertext,
            created_at,
            updated_at: now,
            oauth: None,
            wraps,
        };
        file.save(&manifest)?;
        harden_file(file.path())?;
        Ok(view(None, name, &manifest))
    }

    /// One user's own values, **wrapped** — every field a device needs to unwrap and open them
    /// itself, never a plaintext. This is a different type
    /// from [`list_mine`](Self::list_mine)'s [`Secret`] on purpose: `Secret` is the admin-facing
    /// metadata shape used everywhere else in this crate, and must never grow a ciphertext field
    /// that some *other* caller could be tempted to serialize somewhere it shouldn't.
    ///
    /// # Errors
    /// [`Error::InvalidName`] for an unsafe user id, [`Error::Io`] on a read failure, or
    /// [`Error::Config`] if a manifest is invalid TOML.
    pub fn list_mine_wrapped(&self, user: &str) -> Result<Vec<WrappedSecret>> {
        let scope = Scope::User(user);
        let dir = self.scope_dir(scope)?;
        let Some(entries) = optional(std::fs::read_dir(dir))? else {
            return Ok(Vec::new());
        };
        let mut secrets = Vec::new();
        for entry in entries {
            let entry = entry?;
            if !entry.file_type()?.is_file() {
                continue;
            }
            let Ok(file_name) = entry.file_name().into_string() else {
                continue;
            };
            let Some(name) = file_name.strip_suffix(".toml") else {
                continue;
            };
            if validate_name(name).is_err() {
                continue;
            }
            let manifest: Manifest = self.manifest_file(scope, name)?.load()?;
            secrets.push(WrappedSecret {
                name: name.to_string(),
                description: manifest.description,
                created_at: manifest.created_at,
                updated_at: manifest.updated_at,
                nonce: manifest.nonce,
                ciphertext: manifest.ciphertext,
                wraps: manifest.wraps,
            });
        }
        secrets.sort_by(|a, b| a.name.cmp(&b.name));
        Ok(secrets)
    }

    /// Delete one of `user`'s own secrets. Returns `false` if it wasn't there — the user-scope
    /// counterpart of [`remove`](Self::remove), which has no `Option`-shaped overload for
    /// [`Scope::User`] either (§4.2).
    ///
    /// # Errors
    /// [`Error::InvalidName`] for an unsafe user id/name, or [`Error::Io`] on a removal failure.
    pub fn remove_mine(&self, user: &str, name: &str) -> Result<bool> {
        let file = self.manifest_file(Scope::User(user), name)?;
        Ok(optional(std::fs::remove_file(file.path()))?.is_some())
    }

    /// Delete everything `user` ever stored here: `secrets/users/<u>/`, whole. The id is never
    /// reissued, so this is safe only once nothing paired could
    /// ever open those wraps again — the caller's job, not this one's, since this crate has no
    /// idea whether a second peer still shares the id (`adi_mesh::fleet::FleetRegistry::has_user`
    /// answers that, in the crate that owns the fleet registry). A no-op, not an error, if the
    /// directory was never created (phase 1 writes nothing into it yet).
    ///
    /// # Errors
    /// [`Error::InvalidName`] for an unsafe user id, or [`Error::Io`] on a removal failure.
    pub fn forget_user(&self, user: &str) -> Result<()> {
        let dir = self.scope_dir(Scope::User(user))?;
        optional(std::fs::remove_dir_all(dir))?;
        Ok(())
    }

    /// The resolved environment for a run: every global secret, then every secret of `project`
    /// overlaid on top (so a project secret **overrides** a global one of the same name). This
    /// is the single function the run-injection paths call. `None` resolves the global set only.
    ///
    /// # Errors
    /// Anything [`list`](Self::list)/`reveal` can return, including [`Error::Decrypt`] if any
    /// value in scope can't be decrypted.
    pub fn resolve(&self, project: Option<&str>) -> Result<BTreeMap<String, String>> {
        let global = self.list(None)?;
        let scoped = match project {
            Some(id) => self.list(Some(id))?,
            None => Vec::new(),
        };
        // No secrets in scope ⇒ no key touched. Keeps every run on a secrets-free system from
        // materializing a master key it never needs.
        if global.is_empty() && scoped.is_empty() {
            return Ok(BTreeMap::new());
        }

        let key = crypto::load_or_create_key(&self.dir())?;
        let mut env = BTreeMap::new();
        for secret in global {
            let value = self.decrypt_named(&key, None, &secret.name)?;
            env.insert(secret.name, value);
        }
        for secret in scoped {
            // `scoped` is only non-empty when `project` is `Some`.
            let value = self.decrypt_named(&key, project, &secret.name)?;
            env.insert(secret.name, value); // project overrides global by key name
        }
        Ok(env)
    }

    /// Load and decrypt one secret's value with an already-loaded key.
    fn decrypt_named(&self, key: &[u8; 32], project: Option<&str>, name: &str) -> Result<String> {
        let scope = Scope::from_project(project);
        let manifest = self.manifest_file(scope, name)?.load()?;
        let plaintext = crypto::decrypt(
            key,
            &aad(scope, name),
            &manifest.nonce,
            &manifest.ciphertext,
        )?;
        decode_value(plaintext)
    }

    /// The manifest-file handle for a secret in a scope (touches no disk). Validates the name
    /// (and the scope's project/user id, if any) before joining onto the store path.
    fn manifest_file(&self, scope: Scope<'_>, name: &str) -> Result<ConfigFile<Manifest>> {
        validate_name(name)?;
        let rel = match scope {
            Scope::Global => format!("{GLOBAL_DIR}/{name}.toml"),
            Scope::Project(id) => {
                validate_project(id)?;
                format!("{PROJECTS_DIR}/{id}/{name}.toml")
            }
            Scope::User(user) => {
                validate_project(user)?;
                format!("{USERS_DIR}/{user}/{name}.toml")
            }
        };
        Ok(self.config.module(SECRETS_MODULE).file(&rel))
    }

    /// The directory a scope's secrets live in (touches no disk).
    fn scope_dir(&self, scope: Scope<'_>) -> Result<PathBuf> {
        Ok(match scope {
            Scope::Global => self.dir().join(GLOBAL_DIR),
            Scope::Project(id) => {
                validate_project(id)?;
                self.dir().join(PROJECTS_DIR).join(id)
            }
            Scope::User(user) => {
                validate_project(user)?;
                self.dir().join(USERS_DIR).join(user)
            }
        })
    }

    /// Create a scope's directory tree with `0700` throughout, before a secret is written into
    /// it — so the file's parents are never left world-readable by the default umask.
    fn ensure_scope_dir(&self, scope: Scope<'_>) -> Result<()> {
        let base = self.dir();
        std::fs::create_dir_all(&base)?;
        harden_dir(&base)?;
        let parent = match scope {
            Scope::Global => None,
            Scope::Project(_) => Some(PROJECTS_DIR),
            Scope::User(_) => Some(USERS_DIR),
        };
        if let Some(parent) = parent {
            let parent_dir = base.join(parent);
            std::fs::create_dir_all(&parent_dir)?;
            harden_dir(&parent_dir)?;
        }
        let dir = self.scope_dir(scope)?;
        std::fs::create_dir_all(&dir)?;
        harden_dir(&dir)?;
        Ok(())
    }
}

/// The additional-authenticated-data string binding a ciphertext to its exact location, so a
/// value copied to a different scope/name won't decrypt. A user secret's AAD is
/// `user:<u>/<NAME>` — the `user:` prefix, unlike
/// `global/`/`projects/`, isn't a path segment, since nothing ever lists `users/` the way it
/// lists the other two scopes (`list_all`), but the binding works the same way: it can't collide
/// with `global/<NAME>` or `projects/<id>/<NAME>`, so a ciphertext moved between scopes won't open.
fn aad(scope: Scope<'_>, name: &str) -> String {
    match scope {
        Scope::Global => format!("{GLOBAL_DIR}/{name}"),
        Scope::Project(id) => format!("{PROJECTS_DIR}/{id}/{name}"),
        Scope::User(user) => format!("user:{user}/{name}"),
    }
}

/// Re-encrypt an OAuth secret's refresh token from project scope `from` into scope `to`, leaving
/// the rest of its provenance untouched. A secret with no stored refresh token carries across
/// unchanged. Beside [`aad_refresh`], which is the only reason it exists.
fn recrypt_refresh(
    key: &[u8; 32],
    from: &str,
    to: &str,
    name: &str,
    meta: OAuthMeta,
) -> Result<OAuthMeta> {
    let (Some(nonce), Some(ciphertext)) = (&meta.refresh_nonce, &meta.refresh_ciphertext) else {
        return Ok(meta);
    };
    let refresh = crypto::decrypt(
        key,
        &aad_refresh(Scope::Project(from), name),
        nonce,
        ciphertext,
    )?;
    let (refresh_nonce, refresh_ciphertext) =
        crypto::encrypt(key, &aad_refresh(Scope::Project(to), name), &refresh)?;
    Ok(OAuthMeta {
        refresh_nonce: Some(refresh_nonce),
        refresh_ciphertext: Some(refresh_ciphertext),
        ..meta
    })
}

/// The AAD binding an OAuth secret's **refresh token** to its location — distinct from the
/// value's AAD so the two ciphertexts in one file can't be swapped for each other.
fn aad_refresh(scope: Scope<'_>, name: &str) -> String {
    format!("{}#refresh", aad(scope, name))
}

/// Build the metadata view of a stored secret — including OAuth provenance, but never a token.
fn view(project: Option<&str>, name: &str, manifest: &Manifest) -> Secret {
    Secret {
        project: project.map(str::to_string),
        name: name.to_string(),
        description: manifest.description.clone(),
        created_at: manifest.created_at,
        updated_at: manifest.updated_at,
        oauth: manifest.oauth.as_ref().map(|m| OAuthInfo {
            provider: m.provider.clone(),
            obtained_at: m.obtained_at,
            expires_at: m.expires_at,
            scope: m.scope.clone(),
            has_refresh: m.refresh_ciphertext.is_some(),
            via_relay: m.via_relay,
        }),
    }
}

/// A decrypted value must be valid UTF-8 (secrets are text); non-UTF-8 reads as tampering.
fn decode_value(plaintext: Vec<u8>) -> Result<String> {
    String::from_utf8(plaintext).map_err(|_| Error::Decrypt)
}

/// Set a file to `0600` (owner read/write only).
///
/// On Windows there is no POSIX mode; files already live under the per-user profile
/// directory (owner-scoped by default), so this is a no-op there.
pub(crate) fn harden_file(path: &Path) -> Result<()> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt as _;
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600))?;
    }
    #[cfg(not(unix))]
    let _ = path;
    Ok(())
}

/// Set a directory to `0700` (owner-only). No-op on Windows (see [`harden_file`]).
pub(crate) fn harden_dir(path: &Path) -> Result<()> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt as _;
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o700))?;
    }
    #[cfg(not(unix))]
    let _ = path;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scratch(tag: &str) -> Secrets {
        let root = std::env::temp_dir().join(format!(
            "adi-secrets-{tag}-{}-{:?}",
            std::process::id(),
            std::thread::current().id(),
        ));
        let _ = std::fs::remove_dir_all(&root);
        Secrets::with_config(Config::with_root(root))
    }

    #[test]
    fn set_then_get_reveal_and_list_round_trip() {
        let store = scratch("crud");
        assert!(store.list(None).expect("empty").is_empty());

        let meta = store
            .set(None, "API_KEY", "s3cr3t", Some("a demo key"))
            .expect("set");
        assert_eq!(meta.name, "API_KEY");
        assert_eq!(meta.project, None);
        assert_eq!(meta.description.as_deref(), Some("a demo key"));
        assert!(meta.created_at > 0);

        // get returns metadata, never the value.
        let got = store.get(None, "API_KEY").expect("get").expect("present");
        assert_eq!(got, meta);

        // reveal is the only path to the plaintext.
        assert_eq!(
            store.reveal(None, "API_KEY").expect("reveal").as_deref(),
            Some("s3cr3t")
        );

        let all = store.list(None).expect("list");
        assert_eq!(all.len(), 1);
        assert_eq!(all[0].name, "API_KEY");
    }

    #[test]
    fn no_plaintext_value_is_written_to_disk() {
        let store = scratch("nodisk");
        store
            .set(None, "TOKEN", "super-secret-value", None)
            .expect("set");
        let path = store.dir().join("global/TOKEN.toml");
        let raw = std::fs::read_to_string(&path).expect("read");
        assert!(
            !raw.contains("super-secret-value"),
            "value leaked into {path:?}"
        );
        assert!(raw.contains("ciphertext"));
    }

    #[test]
    fn set_overwrites_value_but_keeps_created_at() {
        let store = scratch("overwrite");
        let first = store.set(None, "K", "v1", None).expect("set");
        let second = store.set(None, "K", "v2", None).expect("overwrite");
        assert_eq!(first.created_at, second.created_at);
        assert!(second.updated_at >= first.updated_at);
        assert_eq!(
            store.reveal(None, "K").expect("reveal").as_deref(),
            Some("v2")
        );
    }

    #[test]
    fn project_scope_is_separate_from_global_and_overrides_on_resolve() {
        let store = scratch("scope");
        store
            .set(None, "SHARED", "global-value", None)
            .expect("global");
        store.set(None, "ONLY_GLOBAL", "g", None).expect("global2");
        store
            .set(Some("proj"), "SHARED", "project-value", None)
            .expect("project");
        store
            .set(Some("proj"), "ONLY_PROJECT", "p", None)
            .expect("project2");

        // list is scope-specific.
        assert_eq!(
            store
                .list(None)
                .expect("g")
                .iter()
                .map(|s| s.name.clone())
                .collect::<Vec<_>>(),
            vec!["ONLY_GLOBAL", "SHARED"]
        );
        assert_eq!(
            store
                .list(Some("proj"))
                .expect("p")
                .iter()
                .map(|s| s.name.clone())
                .collect::<Vec<_>>(),
            vec!["ONLY_PROJECT", "SHARED"]
        );

        // resolve(None) = global only.
        let global = store.resolve(None).expect("resolve global");
        assert_eq!(
            global.get("SHARED").map(String::as_str),
            Some("global-value")
        );
        assert!(!global.contains_key("ONLY_PROJECT"));

        // resolve(project) = global overlaid by project; project wins on SHARED.
        let merged = store.resolve(Some("proj")).expect("resolve merged");
        assert_eq!(
            merged.get("SHARED").map(String::as_str),
            Some("project-value")
        );
        assert_eq!(merged.get("ONLY_GLOBAL").map(String::as_str), Some("g"));
        assert_eq!(merged.get("ONLY_PROJECT").map(String::as_str), Some("p"));
    }

    #[test]
    fn resolving_an_empty_store_creates_no_master_key() {
        let store = scratch("emptyresolve");
        assert!(store.resolve(Some("proj")).expect("resolve").is_empty());
        // A run on a secrets-free system must not materialize a key just by resolving.
        assert!(!store.dir().join(crypto::KEY_FILE).exists());
    }

    #[test]
    fn list_all_spans_every_scope_global_first() {
        let store = scratch("listall");
        assert!(store.list_all().expect("empty").is_empty());
        store.set(None, "G", "g", None).expect("global");
        store.set(Some("beta"), "B", "b", None).expect("beta");
        store.set(Some("alpha"), "A", "a", None).expect("alpha");

        let all = store.list_all().expect("list_all");
        let scoped: Vec<(Option<&str>, &str)> = all
            .iter()
            .map(|s| (s.project.as_deref(), s.name.as_str()))
            .collect();
        assert_eq!(
            scoped,
            vec![(None, "G"), (Some("alpha"), "A"), (Some("beta"), "B")]
        );
    }

    // POSIX-only: hardening sets mode bits on Unix; on Windows `harden_*` is a no-op (files
    // already live under the per-user profile), so there is nothing to assert.
    #[cfg(unix)]
    #[test]
    fn files_are_0600_and_dirs_are_0700() {
        use std::os::unix::fs::PermissionsExt as _;
        let store = scratch("perms");
        store.set(Some("proj"), "K", "v", None).expect("set");

        let mode = |p: &Path| std::fs::metadata(p).expect("meta").permissions().mode() & 0o777;
        assert_eq!(mode(&store.dir().join("projects/proj/K.toml")), 0o600);
        assert_eq!(mode(&store.dir().join(crypto::KEY_FILE)), 0o600);
        assert_eq!(mode(&store.dir()), 0o700);
        assert_eq!(mode(&store.dir().join("projects/proj")), 0o700);
    }

    #[test]
    fn remove_deletes_only_the_scoped_secret() {
        let store = scratch("remove");
        store.set(None, "K", "g", None).expect("global");
        store.set(Some("proj"), "K", "p", None).expect("project");

        assert!(store.remove(Some("proj"), "K").expect("remove project"));
        assert!(store.get(Some("proj"), "K").expect("get").is_none());
        // The global one is untouched.
        assert_eq!(
            store.reveal(None, "K").expect("reveal").as_deref(),
            Some("g")
        );
        assert!(!store.remove(Some("proj"), "K").expect("remove missing"));
    }

    #[test]
    fn rename_project_re_encrypts_every_secret_into_the_new_scope() {
        let store = scratch("rename-project");
        store
            .set(Some("old"), "API_KEY", "s3cr3t", Some("the key"))
            .expect("set");
        let created = store
            .get(Some("old"), "API_KEY")
            .expect("get")
            .expect("present")
            .created_at;
        let token = OAuthToken {
            provider: "google".to_string(),
            access_token: "ya29.access".to_string(),
            refresh_token: Some("1//refresh".to_string()),
            expires_at: Some(1_800_000_000),
            scope: Some("email".to_string()),
            via_relay: false,
        };
        store
            .set_oauth(Some("old"), "GOOGLE_TOKEN", &token, None)
            .expect("set_oauth");
        store
            .set(Some("other"), "API_KEY", "not mine", None)
            .expect("other project");
        store.set(None, "API_KEY", "global", None).expect("global");

        assert_eq!(store.rename_project("old", "new").expect("rename"), 2);

        // The values decrypt at the new address — which they only can if they were re-encrypted
        // under it, since the AAD binds a ciphertext to its scope.
        assert_eq!(
            store
                .reveal(Some("new"), "API_KEY")
                .expect("reveal")
                .as_deref(),
            Some("s3cr3t")
        );
        assert_eq!(
            store
                .reveal(Some("new"), "GOOGLE_TOKEN")
                .expect("reveal")
                .as_deref(),
            Some("ya29.access")
        );
        assert_eq!(
            store
                .reveal_refresh(Some("new"), "GOOGLE_TOKEN")
                .expect("refresh")
                .as_deref(),
            Some("1//refresh")
        );

        // Metadata travelled unchanged — a rename is not a re-set.
        let moved = store
            .get(Some("new"), "API_KEY")
            .expect("get")
            .expect("present");
        assert_eq!(moved.description.as_deref(), Some("the key"));
        assert_eq!(moved.created_at, created);
        let oauth = store
            .get(Some("new"), "GOOGLE_TOKEN")
            .expect("get")
            .expect("present")
            .oauth
            .expect("oauth info");
        assert_eq!(oauth.provider, "google");
        assert_eq!(oauth.expires_at, Some(1_800_000_000));
        assert!(oauth.has_refresh);

        // The lock file of the login is all that is left of the old scope, and no other scope was
        // touched.
        let left: Vec<_> = std::fs::read_dir(store.dir().join("projects/old"))
            .expect("read dir")
            .map(|entry| entry.expect("entry").file_name())
            .collect();
        assert_eq!(left, ["GOOGLE_TOKEN.toml.lock"]);
        assert_eq!(
            store
                .reveal(Some("other"), "API_KEY")
                .expect("reveal")
                .as_deref(),
            Some("not mine")
        );
        assert_eq!(
            store.reveal(None, "API_KEY").expect("reveal").as_deref(),
            Some("global")
        );

        // Nothing to move the second time, and renaming onto itself is a no-op.
        assert_eq!(store.rename_project("old", "new").expect("again"), 0);
        assert_eq!(store.rename_project("new", "new").expect("self"), 0);
        assert_eq!(
            store
                .reveal(Some("new"), "API_KEY")
                .expect("reveal")
                .as_deref(),
            Some("s3cr3t")
        );
    }

    #[test]
    fn rename_project_leaves_nothing_of_a_project_without_a_login() {
        let store = scratch("rename-project-plain");
        store
            .set(Some("old"), "API_KEY", "s3cr3t", None)
            .expect("set");
        assert_eq!(store.rename_project("old", "new").expect("rename"), 1);
        assert!(!store.dir().join("projects/old").exists());
        std::fs::remove_dir_all(store.config().root()).ok();
    }

    #[test]
    fn rename_project_succeeds_when_a_lock_file_stays_in_the_old_scope() {
        let store = scratch("rename-project-leftover");
        store
            .set(Some("old"), "TOKEN", "s3cr3t", None)
            .expect("set");
        // What refreshing an OAuth secret leaves behind: the file outlives the lock.
        drop(store.lock(Some("old"), "TOKEN").expect("lock"));

        assert_eq!(store.rename_project("old", "new").expect("rename"), 1);

        assert_eq!(
            store
                .reveal(Some("new"), "TOKEN")
                .expect("reveal")
                .as_deref(),
            Some("s3cr3t")
        );
        assert!(store.list(Some("old")).expect("list old").is_empty());
        assert!(
            store.dir().join("projects/old/TOKEN.toml.lock").exists(),
            "a rename deleted a lock file that another process may be holding"
        );
        std::fs::remove_dir_all(store.config().root()).ok();
    }

    fn relay_login(refresh_token: &str) -> OAuthToken {
        OAuthToken {
            provider: "x".to_string(),
            access_token: "access".to_string(),
            refresh_token: Some(refresh_token.to_string()),
            expires_at: Some(1),
            scope: None,
            via_relay: true,
        }
    }

    /// The provider retires a refresh token as it hands out the next one, so a copy of the old one
    /// is a login that has to be made again.
    #[test]
    fn rename_project_waits_for_a_refresh_and_moves_the_token_it_stored() {
        let store = scratch("rename-project-refresh");
        store
            .set_oauth(Some("old"), "TOKEN", &relay_login("retired"), None)
            .expect("log in");

        let refresh = store.lock(Some("old"), "TOKEN").expect("lock");
        let (tx, renamed) = std::sync::mpsc::channel();
        let renaming = store.clone();
        std::thread::spawn(move || tx.send(renaming.rename_project("old", "new")));
        assert!(
            renamed
                .recv_timeout(std::time::Duration::from_millis(200))
                .is_err(),
            "the rename did not wait for the refresh"
        );
        store
            .set_oauth(Some("old"), "TOKEN", &relay_login("rotated"), None)
            .expect("store the new token");
        drop(refresh);

        let moved = renamed.recv().expect("the rename panicked");
        assert_eq!(moved.expect("rename"), 1);
        assert_eq!(
            store
                .reveal_refresh(Some("new"), "TOKEN")
                .expect("reveal")
                .as_deref(),
            Some("rotated")
        );
        assert!(store.list(Some("old")).expect("list old").is_empty());
        std::fs::remove_dir_all(store.config().root()).ok();
    }

    /// Wait for what another thread is about to do.
    fn wait_for(what: &str, done: impl Fn() -> bool) {
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
        while !done() {
            assert!(
                std::time::Instant::now() < deadline,
                "gave up waiting for {what}"
            );
            std::thread::sleep(std::time::Duration::from_millis(5));
        }
    }

    /// Rename `old` to `new` on a thread of its own, and return once that has listed the secrets.
    fn start_rename(store: &Secrets) -> std::thread::JoinHandle<Result<usize>> {
        let renaming = store.clone();
        let rename = std::thread::spawn(move || renaming.rename_project("old", "new"));
        // It makes this directory right after it has listed them.
        wait_for("the rename to start", || {
            store.dir().join("projects/new").exists()
        });
        rename
    }

    /// A refresh takes seconds when the provider is slow, and a run that starts under the new id in
    /// that time needs the other secrets.
    #[test]
    fn rename_project_moves_the_other_secrets_before_it_waits_for_a_login() {
        let store = scratch("rename-project-order");
        store
            .set_oauth(Some("old"), "A_TOKEN", &relay_login("refresh"), None)
            .expect("log in");
        store
            .set(Some("old"), "B_KEY", "s3cr3t", None)
            .expect("set");

        let refresh = store.lock(Some("old"), "A_TOKEN").expect("lock");
        let rename = start_rename(&store);
        wait_for("B_KEY to move while A_TOKEN is refreshed", || {
            store.get(Some("new"), "B_KEY").expect("get").is_some()
        });
        drop(refresh);

        let moved = rename.join().expect("the rename panicked");
        assert_eq!(moved.expect("rename"), 2);
        std::fs::remove_dir_all(store.config().root()).ok();
    }

    /// A refresh that started in the middle of the move would trade in the token that is being
    /// carried off, and store the new one under the old id.
    #[cfg(unix)]
    #[test]
    fn rename_project_holds_the_lock_until_the_login_has_moved() {
        let store = scratch("rename-project-holds");
        store
            .set_oauth(Some("old"), "TOKEN", &relay_login("refresh"), None)
            .expect("log in");

        let held = store.lock(Some("old"), "TOKEN").expect("lock");
        let rename = start_rename(&store);
        // The move begins with a read of the login. A named pipe in its place makes that last until
        // this test writes to the pipe.
        let login = store.dir().join("projects/old/TOKEN.toml");
        let manifest = std::fs::read(&login).expect("read");
        std::fs::remove_file(&login).expect("remove");
        let made = std::process::Command::new("mkfifo").arg(&login).status();
        assert!(made.expect("run mkfifo").success());
        drop(held);

        let lock = std::fs::File::open(login.with_extension("toml.lock")).expect("lock file");
        wait_for("the rename to hold the lock during the move", || {
            let free = fs2::FileExt::try_lock_exclusive(&lock).is_ok();
            if free {
                fs2::FileExt::unlock(&lock).expect("unlock");
            }
            !free
        });
        std::fs::write(&login, manifest).expect("write to the pipe");

        let _refresh = store.lock(Some("old"), "TOKEN").expect("lock");
        assert!(!login.exists(), "the lock was free before the login moved");
        let moved = rename.join().expect("the rename panicked");
        assert_eq!(moved.expect("rename"), 1);
        std::fs::remove_dir_all(store.config().root()).ok();
    }

    /// As when the same rename is asked for twice: the one that gets the lock second finds nothing.
    #[test]
    fn rename_project_passes_over_a_login_that_is_gone_once_it_has_the_lock() {
        let store = scratch("rename-project-gone");
        store
            .set_oauth(Some("old"), "TOKEN", &relay_login("refresh"), None)
            .expect("log in");

        let held = store.lock(Some("old"), "TOKEN").expect("lock");
        let rename = start_rename(&store);
        assert!(store.remove(Some("old"), "TOKEN").expect("remove"));
        drop(held);

        let moved = rename.join().expect("the rename panicked");
        assert_eq!(moved.expect("rename"), 0);
        std::fs::remove_dir_all(store.config().root()).ok();
    }

    #[test]
    fn set_oauth_stores_tokens_encrypted_with_metadata() {
        let store = scratch("oauth");
        let token = OAuthToken {
            provider: "google".to_string(),
            access_token: "ya29.access".to_string(),
            refresh_token: Some("1//refresh".to_string()),
            expires_at: Some(1_800_000_000),
            scope: Some("email profile".to_string()),
            via_relay: false,
        };
        let meta = store
            .set_oauth(None, "GOOGLE_TOKEN", &token, Some("login"))
            .expect("set_oauth");

        // The view exposes provenance but never a token.
        let info = meta.oauth.expect("oauth info");
        assert_eq!(info.provider, "google");
        assert_eq!(info.expires_at, Some(1_800_000_000));
        assert!(info.has_refresh);

        // The access token is the secret's value — reveal + resolve return it, injecting like text.
        assert_eq!(
            store
                .reveal(None, "GOOGLE_TOKEN")
                .expect("reveal")
                .as_deref(),
            Some("ya29.access")
        );
        assert_eq!(
            store
                .resolve(None)
                .expect("resolve")
                .get("GOOGLE_TOKEN")
                .map(String::as_str),
            Some("ya29.access")
        );
        // The refresh token round-trips through its server-side path.
        assert_eq!(
            store
                .reveal_refresh(None, "GOOGLE_TOKEN")
                .expect("refresh")
                .as_deref(),
            Some("1//refresh")
        );

        // Neither token appears in plaintext on disk.
        let raw =
            std::fs::read_to_string(store.dir().join("global/GOOGLE_TOKEN.toml")).expect("read");
        assert!(!raw.contains("ya29.access") && !raw.contains("1//refresh"));
        assert!(raw.contains("provider = \"google\""));
    }

    #[test]
    fn set_oauth_without_refresh_reports_no_refresh() {
        let store = scratch("norefresh");
        let token = OAuthToken {
            provider: "github".to_string(),
            access_token: "gho_x".to_string(),
            refresh_token: None,
            expires_at: None,
            scope: None,
            via_relay: false,
        };
        let meta = store
            .set_oauth(None, "GH", &token, None)
            .expect("set_oauth");
        assert!(!meta.oauth.expect("info").has_refresh);
        assert_eq!(store.reveal_refresh(None, "GH").expect("refresh"), None);
    }

    #[test]
    fn a_plain_set_clears_prior_oauth_provenance() {
        let store = scratch("cleared");
        let token = OAuthToken {
            provider: "google".to_string(),
            access_token: "at".to_string(),
            refresh_token: Some("rt".to_string()),
            expires_at: Some(1),
            scope: None,
            via_relay: false,
        };
        store.set_oauth(None, "K", &token, None).expect("oauth");
        assert!(
            store
                .get(None, "K")
                .expect("get")
                .expect("present")
                .oauth
                .is_some()
        );
        // Overwriting with a plain text value drops the OAuth metadata + refresh token.
        store.set(None, "K", "plain", None).expect("set");
        let after = store.get(None, "K").expect("get").expect("present");
        assert!(after.oauth.is_none());
        assert_eq!(store.reveal_refresh(None, "K").expect("refresh"), None);
    }

    #[test]
    fn invalid_names_never_touch_disk() {
        let store = scratch("invalid");
        assert!(matches!(
            store.get(None, "../escape"),
            Err(Error::InvalidName(_))
        ));
        assert!(matches!(
            store.set(Some("a/b"), "K", "v", None),
            Err(Error::InvalidName(_))
        ));
        assert!(matches!(
            store.reveal(None, ".."),
            Err(Error::InvalidName(_))
        ));
        assert!(matches!(
            store.list(Some("../x")),
            Err(Error::InvalidName(_))
        ));
    }

    #[test]
    fn a_moved_ciphertext_fails_to_decrypt() {
        // A value encrypted under global/K is bound there by AAD; copying its file into the
        // project scope must not decrypt as projects/proj/K.
        let store = scratch("aadmove");
        store.set(None, "K", "v", None).expect("set");
        let from = store.dir().join("global/K.toml");
        store
            .ensure_scope_dir(Scope::Project("proj"))
            .expect("scope dir");
        let to = store.dir().join("projects/proj/K.toml");
        std::fs::copy(&from, &to).expect("copy");
        assert!(matches!(
            store.reveal(Some("proj"), "K"),
            Err(Error::Decrypt)
        ));
    }

    // -- Scope::User (ADI-MONO-177 P1.3) --------------------------------------------------

    /// Write a secret directly into `scope`, the way a future `set --user` will, without going
    /// through the two-argument `project: Option<&str>` surface — there is no `Option` shape for
    /// [`Scope::User`].
    fn set_scoped(store: &Secrets, scope: Scope<'_>, name: &str, value: &str) {
        let file = store.manifest_file(scope, name).expect("manifest file");
        store.ensure_scope_dir(scope).expect("scope dir");
        let key = crypto::load_or_create_key(&store.dir()).expect("key");
        let (nonce, ciphertext) =
            crypto::encrypt(&key, &aad(scope, name), value.as_bytes()).expect("encrypt");
        file.save(&Manifest {
            description: None,
            nonce,
            ciphertext,
            created_at: now_unix(),
            updated_at: now_unix(),
            oauth: None,
            wraps: Vec::new(),
        })
        .expect("save");
    }

    /// [`Secrets::reveal`] has no `Scope` overload either; this is its test-only mirror.
    fn reveal_scoped(store: &Secrets, scope: Scope<'_>, name: &str) -> Result<String> {
        let manifest: Manifest = store.manifest_file(scope, name)?.load()?;
        let key = crypto::load_or_create_key(&store.dir())?;
        let plaintext = crypto::decrypt(
            &key,
            &aad(scope, name),
            &manifest.nonce,
            &manifest.ciphertext,
        )?;
        decode_value(plaintext)
    }

    #[test]
    fn a_user_secret_lives_under_users_u_and_round_trips() {
        let store = scratch("user-roundtrip");
        set_scoped(
            &store,
            Scope::User("u-aaa"),
            "CLAUDE_CODE_OAUTH_TOKEN",
            "sk-mine",
        );

        assert!(
            store
                .dir()
                .join("users/u-aaa/CLAUDE_CODE_OAUTH_TOKEN.toml")
                .exists(),
            "stored at the documented path"
        );
        assert_eq!(
            reveal_scoped(&store, Scope::User("u-aaa"), "CLAUDE_CODE_OAUTH_TOKEN").expect("reveal"),
            "sk-mine"
        );
    }

    #[test]
    fn a_user_ciphertext_fails_to_open_in_global_or_another_users_scope() {
        let store = scratch("user-aadmove");
        set_scoped(&store, Scope::User("u-aaa"), "K", "mine");

        let from = store.dir().join("users/u-aaa/K.toml");

        // Copied into global.
        store.ensure_scope_dir(Scope::Global).expect("scope dir");
        let to_global = store.dir().join("global/K.toml");
        std::fs::copy(&from, &to_global).expect("copy to global");
        assert!(matches!(store.reveal(None, "K"), Err(Error::Decrypt)));

        // Copied into another user's scope.
        store
            .ensure_scope_dir(Scope::User("u-bbb"))
            .expect("scope dir");
        let to_other_user = store.dir().join("users/u-bbb/K.toml");
        std::fs::copy(&from, &to_other_user).expect("copy to another user");
        assert!(matches!(
            reveal_scoped(&store, Scope::User("u-bbb"), "K"),
            Err(Error::Decrypt)
        ));

        // The original is untouched.
        assert_eq!(
            reveal_scoped(&store, Scope::User("u-aaa"), "K").expect("reveal"),
            "mine"
        );
    }

    #[test]
    fn list_all_never_walks_users() {
        let store = scratch("user-listall");
        store.set(None, "G", "g", None).expect("global");
        store.set(Some("proj"), "P", "p", None).expect("project");
        set_scoped(&store, Scope::User("u-aaa"), "SECRET", "mine");

        let all = store.list_all().expect("list_all");
        let names: Vec<&str> = all.iter().map(|s| s.name.as_str()).collect();
        assert_eq!(names, vec!["G", "P"], "no user secret ever appears here");
    }

    #[test]
    fn a_user_id_is_validated_the_same_way_a_project_id_is() {
        let store = scratch("user-validate");
        assert!(matches!(
            store.manifest_file(Scope::User("../escape"), "K"),
            Err(Error::InvalidName(_))
        ));
        assert!(store.manifest_file(Scope::User("u-aaa"), "K").is_ok());
    }

    // -- list_mine / remove_mine (ADI-MONO-178 P1.11) ---------------------------------------

    #[test]
    fn list_mine_is_empty_for_a_user_with_nothing_stored() {
        let store = scratch("list-mine-empty");
        assert!(store.list_mine("u-aaa").expect("list").is_empty());
    }

    #[test]
    fn list_mine_sees_only_this_users_own_names_metadata_only() {
        let store = scratch("list-mine-own");
        set_scoped(
            &store,
            Scope::User("u-aaa"),
            "CLAUDE_CODE_OAUTH_TOKEN",
            "sk-mine",
        );
        set_scoped(&store, Scope::User("u-bbb"), "OTHER_USERS_KEY", "not-mine");
        store.set(None, "GLOBAL", "g", None).expect("global");

        let mine = store.list_mine("u-aaa").expect("list");
        assert_eq!(mine.len(), 1);
        assert_eq!(mine[0].name, "CLAUDE_CODE_OAUTH_TOKEN");
        assert_eq!(
            mine[0].project, None,
            "a user id is never shown as a project id"
        );
    }

    /// `.settings.toml` (§15 Q1) sits beside a user's own secrets on disk and must never be
    /// listed as one.
    #[test]
    fn list_mine_skips_the_users_own_settings_file() {
        let store = scratch("list-mine-skips-settings");
        set_scoped(&store, Scope::User("u-aaa"), "REAL_SECRET", "value");
        UserSettings::default()
            .save(&store.config, "u-aaa")
            .expect("write the user's own settings file");

        let mine = store.list_mine("u-aaa").expect("list");
        assert_eq!(mine.len(), 1, "{mine:?}");
        assert_eq!(mine[0].name, "REAL_SECRET");
    }

    #[test]
    fn remove_mine_deletes_only_this_users_own_copy() {
        let store = scratch("remove-mine");
        set_scoped(&store, Scope::User("u-aaa"), "K", "mine");
        set_scoped(&store, Scope::User("u-bbb"), "K", "also-mine");

        assert!(store.remove_mine("u-aaa", "K").expect("remove"));
        assert!(
            !store.remove_mine("u-aaa", "K").expect("remove again"),
            "already gone"
        );
        assert_eq!(
            reveal_scoped(&store, Scope::User("u-bbb"), "K").expect("reveal"),
            "also-mine",
            "a different user's copy is untouched"
        );
    }

    #[test]
    fn forget_user_deletes_the_whole_scope_and_leaves_others_alone() {
        let store = scratch("forget-user");
        set_scoped(&store, Scope::User("u-aaa"), "K", "mine");
        set_scoped(&store, Scope::User("u-bbb"), "K", "also-mine");

        store.forget_user("u-aaa").expect("forget");
        assert!(!store.dir().join("users/u-aaa").exists());
        assert_eq!(
            reveal_scoped(&store, Scope::User("u-bbb"), "K").expect("reveal"),
            "also-mine",
            "a different user's scope is untouched"
        );
    }

    #[test]
    fn list_mine_wrapped_carries_everything_a_device_needs_and_nothing_more() {
        let store = scratch("list-mine-wrapped");
        store
            .set_wrapped(
                "u-aaa",
                "K",
                Some("my key"),
                "n".into(),
                "c".into(),
                vec![Wrap {
                    kind: "device-key-v1".to_string(),
                    nonce: "wn".into(),
                    wrapped: "wc".into(),
                }],
            )
            .expect("set_wrapped");
        set_scoped(&store, Scope::User("u-bbb"), "K", "not mine");

        let mine = store.list_mine_wrapped("u-aaa").expect("list");
        assert_eq!(mine.len(), 1);
        assert_eq!(mine[0].name, "K");
        assert_eq!(mine[0].description.as_deref(), Some("my key"));
        assert_eq!(mine[0].nonce, "n");
        assert_eq!(mine[0].ciphertext, "c");
        assert_eq!(mine[0].wraps.len(), 1);
        assert_eq!(mine[0].wraps[0].kind, "device-key-v1");
    }

    #[test]
    fn list_mine_wrapped_skips_the_users_own_settings_file() {
        let store = scratch("list-mine-wrapped-skips-settings");
        store
            .set_wrapped("u-aaa", "K", None, "n".into(), "c".into(), vec![])
            .expect("set_wrapped");
        UserSettings::default()
            .save(&store.config, "u-aaa")
            .expect("write the user's own settings file");
        assert_eq!(store.list_mine_wrapped("u-aaa").expect("list").len(), 1);
    }

    // -- set_wrapped (ADI-MONO-180 P2.1) ----------------------------------------------------

    /// A full device-side round trip through [`wrap`]: seal a value under a fresh DEK, wrap the
    /// DEK to a device key, store it with [`Secrets::set_wrapped`] exactly as the own-scope API
    /// will, then read it back the way the same device's unlock path would — all without the
    /// server ever touching the master key or a plaintext value.
    #[test]
    fn set_wrapped_round_trips_through_a_devices_own_crypto() {
        let store = scratch("set-wrapped-roundtrip");
        let wrap_key = wrap::generate_dek();
        let dek = wrap::generate_dek();
        let (value_nonce, ciphertext) =
            wrap::seal_value(&dek, "u-aaa", "K", b"sk-mine").expect("seal value");
        let (wrap_nonce, wrapped) =
            wrap::wrap_dek(&wrap_key, "u-aaa", "K", &dek).expect("wrap dek");

        let meta = store
            .set_wrapped(
                "u-aaa",
                "K",
                Some("my key"),
                value_nonce.clone(),
                ciphertext.clone(),
                vec![Wrap {
                    kind: "device-key-v1".to_string(),
                    nonce: wrap_nonce.clone(),
                    wrapped: wrapped.clone(),
                }],
            )
            .expect("set_wrapped");
        assert_eq!(meta.name, "K");
        assert_eq!(
            meta.project, None,
            "a user id is never shown as a project id"
        );

        // Nothing resembling the plaintext landed on disk.
        let raw = std::fs::read_to_string(store.dir().join("users/u-aaa/K.toml")).expect("read");
        assert!(!raw.contains("sk-mine"), "{raw}");
        assert!(raw.contains("device-key-v1"), "{raw}");

        // The device's own unlock path: unwrap the DEK, then open the value.
        let manifest: Manifest = store
            .manifest_file(Scope::User("u-aaa"), "K")
            .expect("manifest file")
            .load()
            .expect("load");
        assert_eq!(manifest.wraps.len(), 1);
        let recovered_dek = wrap::unwrap_dek(
            &wrap_key,
            "u-aaa",
            "K",
            &manifest.wraps[0].nonce,
            &manifest.wraps[0].wrapped,
        )
        .expect("unwrap dek");
        assert_eq!(recovered_dek, dek);
        assert_eq!(
            wrap::open_value(
                &recovered_dek,
                "u-aaa",
                "K",
                &manifest.nonce,
                &manifest.ciphertext
            )
            .expect("open value"),
            b"sk-mine"
        );

        // It lists like any other user secret, metadata only.
        let mine = store.list_mine("u-aaa").expect("list");
        assert_eq!(mine.len(), 1);
        assert_eq!(mine[0].description.as_deref(), Some("my key"));
    }

    #[test]
    fn set_wrapped_preserves_created_at_across_an_overwrite() {
        let store = scratch("set-wrapped-overwrite");
        let first = store
            .set_wrapped("u-aaa", "K", None, "n1".into(), "c1".into(), vec![])
            .expect("first");
        let second = store
            .set_wrapped("u-aaa", "K", None, "n2".into(), "c2".into(), vec![])
            .expect("second");
        assert_eq!(first.created_at, second.created_at);
        assert!(second.updated_at >= first.updated_at);
    }

    #[test]
    fn set_wrapped_validates_the_user_id_and_name() {
        let store = scratch("set-wrapped-invalid");
        assert!(matches!(
            store.set_wrapped("../escape", "K", None, "n".into(), "c".into(), vec![]),
            Err(Error::InvalidName(_))
        ));
        assert!(matches!(
            store.set_wrapped("u-aaa", "../escape", None, "n".into(), "c".into(), vec![]),
            Err(Error::InvalidName(_))
        ));
    }

    #[test]
    fn forget_user_is_a_no_op_when_nothing_was_ever_stored() {
        let store = scratch("forget-user-never-written");
        store
            .forget_user("u-never-stored-anything000")
            .expect("forgetting an empty scope is not an error");
    }

    #[test]
    fn lock_is_released_on_drop_so_a_second_acquire_does_not_block() {
        let store = scratch("lock-drop");
        store.set(None, "K", "v", None).expect("set");
        {
            let _held = store.lock(None, "K").expect("first acquire");
        }
        let _again = store.lock(None, "K").expect("re-acquire after drop");
    }

    #[test]
    fn lock_is_exclusive_across_two_open_handles_to_the_same_store() {
        let store = scratch("lock-exclusive");
        store.set(None, "K", "v", None).expect("set");
        let held = store.lock(None, "K").expect("first acquire");

        // A second, independently-opened `Secrets` over the same store models the real
        // cross-process case (`adi-app` and `adi-mono` each open their own) — the contended
        // thread blocks on the OS-level `flock`, so proving it is blocked (rather than merely
        // slow) means racing it against a timeout on another thread.
        let other = Secrets::with_config(store.config().clone());
        let (tx, rx) = std::sync::mpsc::channel();
        let waiter = std::thread::spawn(move || {
            let _second = other
                .lock(None, "K")
                .expect("second acquire, once released");
            let _ = tx.send(());
        });
        assert!(
            rx.recv_timeout(std::time::Duration::from_millis(200))
                .is_err(),
            "the second lock must not be grantable while the first is still held"
        );
        drop(held);
        rx.recv_timeout(std::time::Duration::from_secs(5))
            .expect("released promptly once the first lock dropped");
        waiter.join().unwrap();
    }
}
