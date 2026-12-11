//! Custom downloadable binaries: declarative `binaries/<name>.toml` manifests in a bundle
//! repository, downloaded over HTTPS (or `file:///` in development), verified against a mandatory
//! SHA-256 digest, unpacked safely, and exposed under `~/.adi/mono/binaries/`.
//!
//! **Why declarative TOML instead of binaries in git?** `layout::scan_for_rust` refuses compiled
//! executables inside bundle repositories, and checking multi-platform binaries into git bloats
//! every clone. Pinning a `binaries/<name>.toml` (with a required 64-hex `sha256` per platform)
//! inside a commit-pinned git repo preserves the marketplace's core guarantee: the exact bytes
//! that land on disk are cryptographically bound to the 40-hex commit the operator reviewed.
//!
//! **Inert on arrival**: installing downloads, verifies, and places the executable on disk — it
//! never executes the binary during install.

use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::{Component, Path, PathBuf};
use std::process::Command;

use adi_config::Config;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::fetch;

/// Store module name for installed custom binaries (`~/.adi/mono/binaries/`).
pub const BINARIES_MODULE: &str = "binaries";
const BIN_DIR: &str = ".bin";
const PROJECT_BIN_DIR: &str = ".project-bin";
const MANIFEST_FILE: &str = "config.toml";
const UNPACK_SEARCH_DEPTH: usize = 3;
const SHA256_LEN: usize = 64;

/// Supported download payload formats.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum ArchiveFormat {
    /// The downloaded file itself is the executable binary.
    #[serde(rename = "raw")]
    Raw,
    /// A gzipped tar archive (`.tar.gz` / `.tgz`).
    #[serde(rename = "tar.gz", alias = "tgz", alias = "tar-gz")]
    TarGz,
    /// A zip archive (`.zip`).
    #[serde(rename = "zip")]
    Zip,
}

impl ArchiveFormat {
    /// Infer the archive format from a URL's path component (ignoring query string / fragment).
    #[must_use]
    pub fn from_url(url: &str) -> Self {
        let lower = url.trim().to_ascii_lowercase();
        let path = lower.split(['?', '#']).next().unwrap_or_default();
        if path.ends_with(".tar.gz") || path.ends_with(".tgz") {
            Self::TarGz
        } else if path.ends_with(".zip") {
            Self::Zip
        } else {
            Self::Raw
        }
    }
}

/// One platform's downloadable artifact inside `binaries/<name>.toml`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PlatformArtifact {
    /// Download URL (`https://`, or `file:///` in local development).
    pub url: String,
    /// Mandatory 64-character hex SHA-256 digest of the downloaded payload.
    pub sha256: String,
    /// Payload format (`raw`, `tar.gz`, `zip`). Auto-detected from `url` when omitted.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub format: Option<ArchiveFormat>,
    /// Optional relative path to the executable inside an archive (e.g. `bin/my-cli`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub archive_path: Option<String>,
}

impl PlatformArtifact {
    /// Resolved format: explicit `format`, else inferred from `url`.
    #[must_use]
    pub fn resolved_format(&self) -> ArchiveFormat {
        self.format
            .unwrap_or_else(|| ArchiveFormat::from_url(&self.url))
    }

    /// Validate URL scheme, SHA-256 shape, and `archive_path` safety.
    fn validate(&self, platform: &str) -> std::result::Result<(), String> {
        let url = self.url.trim();
        let valid_url = (url.starts_with("https://") && url.len() > "https://".len())
            || (url.starts_with("file:///") && url.len() > "file:///".len());
        if !valid_url {
            return Err(format!(
                "platforms.{platform}.url must be https:// (or file:/// in local dev), got {url:?}"
            ));
        }
        let sha = self.sha256.trim();
        if sha.len() != SHA256_LEN || !sha.chars().all(|c| c.is_ascii_hexdigit()) {
            return Err(format!(
                "platforms.{platform}.sha256 must be a 64-character hex SHA-256 digest"
            ));
        }
        if let Some(rel) = self.archive_path.as_deref() {
            let trimmed = rel.trim();
            if trimmed.is_empty() {
                return Err(format!("platforms.{platform}.archive_path cannot be blank"));
            }
            let p = Path::new(trimmed);
            if p.is_absolute()
                || p.components().any(|c| {
                    matches!(
                        c,
                        Component::ParentDir | Component::RootDir | Component::Prefix(_)
                    )
                })
            {
                return Err(format!(
                    "platforms.{platform}.archive_path must be a safe relative path, got {trimmed:?}"
                ));
            }
        }
        Ok(())
    }
}

/// Declarative binary manifest stored at `binaries/<name>.toml` in a bundle repository.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct BinaryManifest {
    /// Human-facing name (defaults to the element's published name).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    /// One-line description.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    /// Optional human-readable version label (e.g. `"1.2.0"`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
    /// Executable filename (defaults to the element's published name).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bin: Option<String>,
    /// Platform-keyed download artifacts (e.g. `macos-aarch64`, `macos-x86_64`, `macos`,
    /// `linux-x86_64`, `linux-aarch64`, `windows-x86_64`).
    #[serde(default)]
    pub platforms: BTreeMap<String, PlatformArtifact>,
}

impl BinaryManifest {
    /// Validate the manifest's fields and every declared platform entry.
    pub fn validate(&self, published_name: &str) -> std::result::Result<(), String> {
        if let Some(bin) = self.bin.as_deref() {
            let trimmed = bin.trim();
            if trimmed.is_empty() || !valid_bin_name(trimmed) {
                return Err(format!(
                    "bin {bin:?} is not a safe executable filename (letters, digits, `-`, `_`, `.`)"
                ));
            }
        }
        if !valid_bin_name(published_name) {
            return Err(format!(
                "published binary name {published_name:?} is not valid"
            ));
        }
        if self.platforms.is_empty() {
            return Err("binary manifest declares no [platforms.<target>] entries".to_string());
        }
        for (platform, artifact) in &self.platforms {
            artifact.validate(platform)?;
        }
        Ok(())
    }

    /// The executable filename to install for this host (appending `.exe` on Windows when absent).
    #[must_use]
    pub fn exe_name(&self, published_name: &str) -> String {
        let base = self
            .bin
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(published_name);
        let suffix = std::env::consts::EXE_SUFFIX;
        if !suffix.is_empty() && !base.to_ascii_lowercase().ends_with(suffix) {
            format!("{base}{suffix}")
        } else {
            base.to_string()
        }
    }

    /// Select the artifact matching `os` and `arch`.
    ///
    /// Tries exact `"{os}-{arch}"` first, then universal `"{os}"` on macOS (matching `adi-update`).
    #[must_use]
    pub fn select_platform(&self, os: &str, arch: &str) -> Option<(&str, &PlatformArtifact)> {
        let exact = format!("{os}-{arch}");
        if let Some((k, v)) = self.platforms.get_key_value(&exact) {
            return Some((k.as_str(), v));
        }
        if os == "macos"
            && let Some((k, v)) = self.platforms.get_key_value("macos")
        {
            return Some((k.as_str(), v));
        }
        None
    }

    /// Select the artifact for the running host.
    pub fn select_for_host(&self) -> std::result::Result<(&str, &PlatformArtifact), String> {
        let os = std::env::consts::OS;
        let arch = std::env::consts::ARCH;
        self.select_platform(os, arch).ok_or_else(|| {
            let available: Vec<&str> = self.platforms.keys().map(String::as_str).collect();
            format!(
                "no binary published for this platform ({os}-{arch}); available: {}",
                available.join(", ")
            )
        })
    }
}

/// On-disk metadata persisted at `~/.adi/mono/binaries/<id>/config.toml`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct StoredBinaryManifest {
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
    /// Executable filename inside `<id>/bin/` and exposed in `.bin/`.
    pub bin: String,
    /// The platform key that was selected at install/update time.
    pub platform: String,
    /// The URL the artifact was downloaded from.
    pub url: String,
    /// The artifact's verified SHA-256 digest.
    pub sha256: String,
    /// The installed executable's own SHA-256 digest (for drift detection).
    pub binary_sha256: String,
    /// Project id this binary is filed under, or `None` for global scope.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project: Option<String>,
    #[serde(default)]
    pub installed_at: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub updated_at: Option<u64>,
}

/// One installed custom binary in the store.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct InstalledBinary {
    pub id: String,
    pub manifest: StoredBinaryManifest,
}

/// Store handle for `~/.adi/mono/binaries/`.
#[derive(Debug, Clone)]
pub struct Binaries {
    config: Config,
}

impl Binaries {
    #[must_use]
    pub fn open() -> Self {
        Self {
            config: Config::open(),
        }
    }

    #[must_use]
    pub fn with_config(config: Config) -> Self {
        Self { config }
    }

    /// Root directory: `~/.adi/mono/binaries`.
    #[must_use]
    pub fn dir(&self) -> PathBuf {
        self.config.module(BINARIES_MODULE).dir().to_path_buf()
    }

    /// Global shim/symlink directory on `PATH`: `~/.adi/mono/binaries/.bin`.
    #[must_use]
    pub fn bin_dir(&self) -> PathBuf {
        self.dir().join(BIN_DIR)
    }

    /// Per-project shim/symlink directory: `~/.adi/mono/binaries/.project-bin/<project>`.
    #[must_use]
    pub fn project_bin_dir(&self, project: &str) -> PathBuf {
        self.dir().join(PROJECT_BIN_DIR).join(project)
    }

    /// One installed binary's directory: `~/.adi/mono/binaries/<id>`.
    #[must_use]
    pub fn entry_dir(&self, id: &str) -> PathBuf {
        self.dir().join(id)
    }

    /// Path to the installed executable: `~/.adi/mono/binaries/<id>/bin/<exe>`.
    #[must_use]
    pub fn exe_path(&self, id: &str, bin: &str) -> PathBuf {
        self.entry_dir(id).join("bin").join(bin)
    }

    /// Read one installed binary by id, if present.
    pub fn get(&self, id: &str) -> std::result::Result<Option<InstalledBinary>, String> {
        let path = self.entry_dir(id).join(MANIFEST_FILE);
        if !path.is_file() {
            return Ok(None);
        }
        let raw =
            fs::read_to_string(&path).map_err(|e| format!("reading {}: {e}", path.display()))?;
        let manifest: StoredBinaryManifest =
            toml::from_str(&raw).map_err(|e| format!("parsing {}: {e}", path.display()))?;
        Ok(Some(InstalledBinary {
            id: id.to_string(),
            manifest,
        }))
    }

    /// List all installed binaries, sorted by id.
    pub fn list(&self) -> std::result::Result<Vec<InstalledBinary>, String> {
        let root = self.dir();
        if !root.is_dir() {
            return Ok(Vec::new());
        }
        let mut out = Vec::new();
        let entries =
            fs::read_dir(&root).map_err(|e| format!("reading {}: {e}", root.display()))?;
        for entry in entries.flatten() {
            let name = entry.file_name();
            let Some(id) = name.to_str() else {
                continue;
            };
            if id.starts_with('.') || !entry.path().is_dir() {
                continue;
            }
            if let Ok(Some(item)) = self.get(id) {
                out.push(item);
            }
        }
        out.sort_by(|a, b| a.id.cmp(&b.id));
        Ok(out)
    }

    /// Install a binary from a validated [`BinaryManifest`].
    ///
    /// Returns `Ok(None)` when `may_mint` is `false` and `published_name` already exists (collision
    /// refusal for global installs). Returns `Ok(Some((installed, renamed)))` on success.
    pub fn install(
        &self,
        published_name: &str,
        manifest: &BinaryManifest,
        project: Option<&str>,
        may_mint: bool,
    ) -> std::result::Result<Option<(InstalledBinary, bool)>, String> {
        manifest.validate(published_name)?;
        let (platform, artifact) = manifest.select_for_host()?;
        let exe_name = manifest.exe_name(published_name);

        let id = adi_config::mint(published_name, "binary", |candidate| {
            self.entry_dir(candidate).exists()
        });
        if id != published_name && !may_mint {
            return Ok(None);
        }
        let renamed = id != published_name;

        let staged_exe = download_and_extract(&self.dir(), &id, artifact, &exe_name)?;
        let binary_sha256 = sha256_file(&staged_exe)?;

        let dest_dir = self.entry_dir(&id);
        let dest_bin_dir = dest_dir.join("bin");
        fs::create_dir_all(&dest_bin_dir)
            .map_err(|e| format!("creating {}: {e}", dest_bin_dir.display()))?;
        let dest_exe = dest_bin_dir.join(&exe_name);
        move_or_copy(&staged_exe, &dest_exe)?;
        set_executable(&dest_exe)?;
        cleanup_staging(&self.dir(), &id);

        let stored = StoredBinaryManifest {
            name: manifest
                .name
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or(published_name)
                .to_string(),
            description: manifest
                .description
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string),
            version: manifest
                .version
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string),
            bin: exe_name,
            platform: platform.to_string(),
            url: artifact.url.trim().to_string(),
            sha256: artifact.sha256.trim().to_ascii_lowercase(),
            binary_sha256,
            project: project.map(str::to_string),
            installed_at: adi_config::now_unix(),
            updated_at: None,
        };
        write_manifest(&dest_dir.join(MANIFEST_FILE), &stored)?;
        self.sync_bin()?;

        Ok(Some((
            InstalledBinary {
                id,
                manifest: stored,
            },
            renamed,
        )))
    }

    /// Update an already-installed binary in place.
    ///
    /// Skips re-downloading when `forced` is `false`, `platform`, `url`, `sha256`, and `bin` match
    /// the installed copy, and the executable on disk still matches its recorded `binary_sha256`.
    pub fn update(
        &self,
        id: &str,
        published_name: &str,
        manifest: &BinaryManifest,
        project: Option<&str>,
        forced: bool,
    ) -> std::result::Result<(InstalledBinary, bool), String> {
        manifest.validate(published_name)?;
        let (platform, artifact) = manifest.select_for_host()?;
        let exe_name = manifest.exe_name(published_name);
        let existing = self
            .get(id)?
            .ok_or_else(|| format!("binary {id} is not installed"))?;

        let new_url = artifact.url.trim().to_string();
        let new_sha = artifact.sha256.trim().to_ascii_lowercase();
        let existing_exe = self.exe_path(id, &existing.manifest.bin);
        let same_payload = !forced
            && existing.manifest.platform == platform
            && existing.manifest.url == new_url
            && existing.manifest.sha256 == new_sha
            && existing.manifest.bin == exe_name
            && existing_exe.is_file()
            && sha256_file(&existing_exe)
                .ok()
                .as_deref()
                .is_some_and(|s| s == existing.manifest.binary_sha256);

        let (binary_sha256, downloaded) = if same_payload {
            (existing.manifest.binary_sha256.clone(), false)
        } else {
            let staged_exe = download_and_extract(&self.dir(), id, artifact, &exe_name)?;
            let bin_sha = sha256_file(&staged_exe)?;

            let dest_bin_dir = self.entry_dir(id).join("bin");
            fs::create_dir_all(&dest_bin_dir)
                .map_err(|e| format!("creating {}: {e}", dest_bin_dir.display()))?;
            let dest_exe = dest_bin_dir.join(&exe_name);
            move_or_copy(&staged_exe, &dest_exe)?;
            set_executable(&dest_exe)?;
            if existing.manifest.bin != exe_name {
                let _ = fs::remove_file(&existing_exe);
            }
            cleanup_staging(&self.dir(), id);
            (bin_sha, true)
        };

        let stored = StoredBinaryManifest {
            name: manifest
                .name
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or(published_name)
                .to_string(),
            description: manifest
                .description
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string),
            version: manifest
                .version
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string),
            bin: exe_name,
            platform: platform.to_string(),
            url: new_url,
            sha256: new_sha,
            binary_sha256,
            project: project.map(str::to_string),
            installed_at: existing.manifest.installed_at,
            updated_at: Some(adi_config::now_unix()),
        };

        let metadata_changed = stored.name != existing.manifest.name
            || stored.description != existing.manifest.description
            || stored.version != existing.manifest.version
            || stored.project != existing.manifest.project;

        if downloaded || metadata_changed {
            write_manifest(&self.entry_dir(id).join(MANIFEST_FILE), &stored)?;
            self.sync_bin()?;
        }

        Ok((
            InstalledBinary {
                id: id.to_string(),
                manifest: stored,
            },
            downloaded || metadata_changed,
        ))
    }

    /// Remove an installed binary and refresh `.bin/` symlinks.
    pub fn remove(&self, id: &str) -> std::result::Result<bool, String> {
        let dir = self.entry_dir(id);
        if !dir.exists() {
            return Ok(false);
        }
        fs::remove_dir_all(&dir).map_err(|e| format!("removing {}: {e}", dir.display()))?;
        self.sync_bin()?;
        Ok(true)
    }

    /// Rebuild `~/.adi/mono/binaries/.bin/` and `~/.adi/mono/binaries/.project-bin/` from the
    /// installed binaries on disk.
    ///
    /// Global binaries take priority in `.bin/`; project-scoped binaries are also exposed in `.bin/`
    /// when their executable name does not collide with a global binary (so single-project installs
    /// — the panel's default — work out of the box on `PATH`), and every project-scoped binary is
    /// also linked under `.project-bin/<project>/<bin>`.
    pub fn sync_bin(&self) -> std::result::Result<(), String> {
        let installed = self.list()?;
        let bin_dir = self.bin_dir();
        let _ = fs::remove_dir_all(&bin_dir);
        fs::create_dir_all(&bin_dir).map_err(|e| format!("creating {}: {e}", bin_dir.display()))?;

        let project_root = self.dir().join(PROJECT_BIN_DIR);
        let _ = fs::remove_dir_all(&project_root);

        let mut claimed_global: BTreeSet<String> = BTreeSet::new();

        // Pass 1: global binaries claim their exact bin name in `.bin/`.
        for item in installed.iter().filter(|b| b.manifest.project.is_none()) {
            let target = self.exe_path(&item.id, &item.manifest.bin);
            if !target.is_file() {
                continue;
            }
            if claimed_global.insert(item.manifest.bin.clone()) {
                link_binary(&target, &bin_dir.join(&item.manifest.bin))?;
            }
        }

        // Pass 2: project-scoped binaries link into `.project-bin/<project>/<bin>` and also into
        // `.bin/<bin>` if no global (or earlier project) binary already claimed that name.
        for item in installed.iter().filter(|b| b.manifest.project.is_some()) {
            let target = self.exe_path(&item.id, &item.manifest.bin);
            if !target.is_file() {
                continue;
            }
            if let Some(project) = item.manifest.project.as_deref() {
                let pdir = self.project_bin_dir(project);
                fs::create_dir_all(&pdir)
                    .map_err(|e| format!("creating {}: {e}", pdir.display()))?;
                link_binary(&target, &pdir.join(&item.manifest.bin))?;
            }
            if claimed_global.insert(item.manifest.bin.clone()) {
                link_binary(&target, &bin_dir.join(&item.manifest.bin))?;
            }
        }
        Ok(())
    }
}

/// Download, SHA-256 verify, and extract the executable into a staging directory under
/// `binaries/.staging/<id>/`. Returns the path to the staged executable file.
fn download_and_extract(
    binaries_root: &Path,
    id: &str,
    artifact: &PlatformArtifact,
    exe_name: &str,
) -> std::result::Result<PathBuf, String> {
    let staging = staging_dir(binaries_root, id);
    let _ = fs::remove_dir_all(&staging);
    fs::create_dir_all(&staging).map_err(|e| format!("creating {}: {e}", staging.display()))?;

    let payload_path = staging.join("payload");
    fetch::download_verified(
        artifact.url.trim(),
        &payload_path,
        &artifact.sha256,
        fetch::MAX_BINARY_BYTES,
    )?;

    match artifact.resolved_format() {
        ArchiveFormat::Raw => Ok(payload_path),
        ArchiveFormat::TarGz => {
            let unpack = staging.join("unpack");
            fs::create_dir_all(&unpack)
                .map_err(|e| format!("creating {}: {e}", unpack.display()))?;
            run_unpack_tar(&payload_path, &unpack, true)?;
            locate_extracted_binary(&unpack, artifact.archive_path.as_deref(), exe_name)
        }
        ArchiveFormat::Zip => {
            let unpack = staging.join("unpack");
            fs::create_dir_all(&unpack)
                .map_err(|e| format!("creating {}: {e}", unpack.display()))?;
            run_unpack_zip(&payload_path, &unpack)?;
            locate_extracted_binary(&unpack, artifact.archive_path.as_deref(), exe_name)
        }
    }
}

fn staging_dir(binaries_root: &Path, id: &str) -> PathBuf {
    binaries_root.join(".staging").join(id)
}

fn cleanup_staging(binaries_root: &Path, id: &str) {
    let _ = fs::remove_dir_all(staging_dir(binaries_root, id));
}

fn run_unpack_tar(archive: &Path, unpack: &Path, gzip: bool) -> std::result::Result<(), String> {
    let flag = if gzip { "-xzf" } else { "-xf" };
    let out = Command::new("tar")
        .arg(flag)
        .arg(archive)
        .arg("-C")
        .arg(unpack)
        .output()
        .map_err(|e| format!("running tar to unpack archive: {e}"))?;
    if !out.status.success() {
        let stderr = String::from_utf8_lossy(&out.stderr);
        return Err(format!("tar could not unpack archive: {}", stderr.trim()));
    }
    Ok(())
}

fn run_unpack_zip(archive: &Path, unpack: &Path) -> std::result::Result<(), String> {
    // Try `unzip` first (present on macOS and most Linux), falling back to `tar -xf` (bsdtar on
    // macOS and Windows 10+ natively extracts zip files).
    if let Ok(out) = Command::new("unzip")
        .arg("-q")
        .arg("-o")
        .arg(archive)
        .arg("-d")
        .arg(unpack)
        .output()
    {
        if out.status.success() {
            return Ok(());
        }
    }
    run_unpack_tar(archive, unpack, false)
}

/// Locate the executable inside `unpack`, verifying the resolved path cannot escape `unpack`
/// (guarding against symlinks or traversal entries inside hostile archives).
fn locate_extracted_binary(
    unpack: &Path,
    archive_path: Option<&str>,
    exe_name: &str,
) -> std::result::Result<PathBuf, String> {
    let canonical_root = unpack
        .canonicalize()
        .map_err(|e| format!("resolving {}: {e}", unpack.display()))?;

    if let Some(rel) = archive_path.map(str::trim).filter(|s| !s.is_empty()) {
        let candidate = unpack.join(rel);
        let resolved = candidate
            .canonicalize()
            .map_err(|_| format!("archive does not contain {rel:?}"))?;
        if !resolved.starts_with(&canonical_root) {
            return Err(format!(
                "archive_path {rel:?} resolves outside the archive root — refused"
            ));
        }
        if !resolved.is_file() {
            return Err(format!("archive_path {rel:?} is not a regular file"));
        }
        return Ok(resolved);
    }

    // Breadth-first search up to UNPACK_SEARCH_DEPTH levels for `exe_name`.
    let alt_name = exe_name.strip_suffix(".exe");
    let mut level = vec![unpack.to_path_buf()];
    for _ in 0..=UNPACK_SEARCH_DEPTH {
        let mut next = Vec::new();
        for dir in level {
            let Ok(entries) = fs::read_dir(&dir) else {
                continue;
            };
            let mut sorted: Vec<_> = entries.flatten().collect();
            sorted.sort_by_key(fs::DirEntry::file_name);
            for entry in sorted {
                let path = entry.path();
                let Ok(meta) = fs::symlink_metadata(&path) else {
                    continue;
                };
                if meta.file_type().is_symlink() {
                    continue;
                }
                if meta.is_dir() {
                    next.push(path);
                    continue;
                }
                if meta.is_file() {
                    let fname = entry.file_name();
                    let Some(fname_str) = fname.to_str() else {
                        continue;
                    };
                    if fname_str == exe_name || alt_name.is_some_and(|alt| fname_str == alt) {
                        let resolved = path
                            .canonicalize()
                            .map_err(|e| format!("resolving {}: {e}", path.display()))?;
                        if resolved.starts_with(&canonical_root) {
                            return Ok(resolved);
                        }
                    }
                }
            }
        }
        level = next;
        if level.is_empty() {
            break;
        }
    }

    Err(format!(
        "no executable named {exe_name:?} found inside the unpacked archive (set archive_path if it has a different name)"
    ))
}

fn move_or_copy(src: &Path, dest: &Path) -> std::result::Result<(), String> {
    if fs::rename(src, dest).is_ok() {
        return Ok(());
    }
    fs::copy(src, dest)
        .map_err(|e| format!("copying {} to {}: {e}", src.display(), dest.display()))?;
    let _ = fs::remove_file(src);
    Ok(())
}

#[cfg(unix)]
fn set_executable(path: &Path) -> std::result::Result<(), String> {
    use std::os::unix::fs::PermissionsExt;
    let mut perms = fs::metadata(path)
        .map_err(|e| format!("reading permissions of {}: {e}", path.display()))?
        .permissions();
    perms.set_mode(0o755);
    fs::set_permissions(path, perms).map_err(|e| format!("chmod +x {}: {e}", path.display()))
}

#[cfg(not(unix))]
fn set_executable(_path: &Path) -> std::result::Result<(), String> {
    Ok(())
}

#[cfg(unix)]
fn link_binary(target: &Path, link_path: &Path) -> std::result::Result<(), String> {
    let _ = fs::remove_file(link_path);
    std::os::unix::fs::symlink(target, link_path).map_err(|e| {
        format!(
            "symlinking {} -> {}: {e}",
            link_path.display(),
            target.display()
        )
    })
}

#[cfg(not(unix))]
fn link_binary(target: &Path, link_path: &Path) -> std::result::Result<(), String> {
    let _ = fs::remove_file(link_path);
    fs::copy(target, link_path).map(|_| ()).map_err(|e| {
        format!(
            "copying {} -> {}: {e}",
            target.display(),
            link_path.display()
        )
    })
}

fn write_manifest(path: &Path, manifest: &StoredBinaryManifest) -> std::result::Result<(), String> {
    let text = toml::to_string_pretty(manifest)
        .map_err(|e| format!("encoding {}: {e}", path.display()))?;
    let tmp = path.with_extension("toml.tmp");
    fs::write(&tmp, text).map_err(|e| format!("writing {}: {e}", tmp.display()))?;
    fs::rename(&tmp, path).map_err(|e| format!("renaming {}: {e}", path.display()))?;
    Ok(())
}

/// Compute hex SHA-256 of a file on disk.
pub fn sha256_file(path: &Path) -> std::result::Result<String, String> {
    let mut file = fs::File::open(path).map_err(|e| format!("opening {}: {e}", path.display()))?;
    let mut hasher = Sha256::new();
    let mut buf = vec![0u8; 64 * 1024];
    loop {
        let n = std::io::Read::read(&mut file, &mut buf)
            .map_err(|e| format!("reading {}: {e}", path.display()))?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    Ok(hex::encode(hasher.finalize()))
}

/// Whether `name` is a single safe executable filename (no path separators, no `..`, ASCII
/// alphanumerics plus `-`, `_`, `.`, starting with an alphanumeric).
fn valid_bin_name(name: &str) -> bool {
    if name.is_empty() || name.len() > 128 || name == "." || name == ".." || name.contains("..") {
        return false;
    }
    let mut chars = name.chars();
    let Some(first) = chars.next() else {
        return false;
    };
    first.is_ascii_alphanumeric()
        && chars.all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scratch(tag: &str) -> PathBuf {
        let root = std::env::temp_dir().join(format!(
            "adi-marketplace-binary-{tag}-{}-{:?}",
            std::process::id(),
            std::thread::current().id(),
        ));
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(&root).expect("scratch");
        root
    }

    fn host_key() -> String {
        format!("{}-{}", std::env::consts::OS, std::env::consts::ARCH)
    }

    #[test]
    fn manifest_rejects_http_and_bad_sha256() {
        let bad_url: BinaryManifest = toml::from_str(
            r#"
            [platforms.macos-aarch64]
            url = "http://example.com/tool"
            sha256 = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
            "#,
        )
        .expect("parses");
        assert!(bad_url.validate("tool").is_err());

        let bad_sha: BinaryManifest = toml::from_str(
            r#"
            [platforms.macos-aarch64]
            url = "https://example.com/tool"
            sha256 = "not-a-sha"
            "#,
        )
        .expect("parses");
        assert!(bad_sha.validate("tool").is_err());

        let bad_archive_path: BinaryManifest = toml::from_str(
            r#"
            [platforms.macos-aarch64]
            url = "https://example.com/tool.tar.gz"
            sha256 = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
            archive_path = "../escape"
            "#,
        )
        .expect("parses");
        assert!(bad_archive_path.validate("tool").is_err());
    }

    #[test]
    fn platform_selection_prefers_exact_and_falls_back_to_universal_macos() {
        let manifest: BinaryManifest = toml::from_str(
            r#"
            [platforms.macos]
            url = "https://example.com/universal"
            sha256 = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"

            [platforms.linux-x86_64]
            url = "https://example.com/linux"
            sha256 = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
            "#,
        )
        .expect("parses");

        assert_eq!(
            manifest.select_platform("macos", "aarch64").map(|(k, _)| k),
            Some("macos")
        );
        assert_eq!(
            manifest.select_platform("linux", "x86_64").map(|(k, _)| k),
            Some("linux-x86_64")
        );
        assert_eq!(manifest.select_platform("linux", "aarch64"), None);
    }

    #[test]
    fn installs_raw_binary_verifies_sha_and_exposes_in_bin_dir() {
        let root = scratch("raw-install");
        let store = Binaries::with_config(Config::with_root(root.join("store")));
        let payload = root.join("hello-bin");
        let bytes = b"#!/bin/sh\necho hello-custom-binary\n";
        fs::write(&payload, bytes).expect("write payload");
        let sha = hex::encode(Sha256::digest(bytes));

        let manifest: BinaryManifest = toml::from_str(&format!(
            r#"
            name = "Hello CLI"
            version = "0.1.0"
            [platforms."{}"]
            url = "file://{}"
            sha256 = "{sha}"
            "#,
            host_key(),
            payload.display()
        ))
        .expect("parse");

        let (installed, renamed) = store
            .install("hello-cli", &manifest, None, false)
            .expect("install")
            .expect("not blocked");
        assert!(!renamed);
        assert_eq!(installed.id, "hello-cli");
        assert_eq!(installed.manifest.version.as_deref(), Some("0.1.0"));
        assert!(
            store
                .exe_path("hello-cli", &installed.manifest.bin)
                .is_file()
        );
        assert!(store.bin_dir().join(&installed.manifest.bin).exists());

        // Global collision is refused when may_mint is false.
        let blocked = store
            .install("hello-cli", &manifest, None, false)
            .expect("no error");
        assert!(blocked.is_none());

        // Project-scoped collision mints a suffixed id.
        let (second, second_renamed) = store
            .install("hello-cli", &manifest, Some("proj-a"), true)
            .expect("install second")
            .expect("minted");
        assert!(second_renamed);
        assert_eq!(second.id, "hello-cli-2");
        assert!(
            store
                .project_bin_dir("proj-a")
                .join(&second.manifest.bin)
                .exists()
        );

        // Remove cleans up directory and symlinks.
        assert!(store.remove("hello-cli").expect("remove"));
        assert!(!store.entry_dir("hello-cli").exists());

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn refuses_sha256_mismatch_without_leaving_files() {
        let root = scratch("sha-mismatch");
        let store = Binaries::with_config(Config::with_root(root.join("store")));
        let payload = root.join("bad-bin");
        fs::write(&payload, b"tampered bytes").expect("write");

        let manifest: BinaryManifest = toml::from_str(&format!(
            r#"
            [platforms."{}"]
            url = "file://{}"
            sha256 = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
            "#,
            host_key(),
            payload.display()
        ))
        .expect("parse");

        let err = store
            .install("bad-cli", &manifest, None, false)
            .expect_err("must fail on sha256 mismatch");
        assert!(err.contains("sha256 mismatch"), "{err}");
        assert!(!store.entry_dir("bad-cli").exists());

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn installs_binary_from_tar_gz_archive() {
        let root = scratch("tar-gz");
        let store = Binaries::with_config(Config::with_root(root.join("store")));
        let src_dir = root.join("pkg");
        fs::create_dir_all(src_dir.join("bin")).expect("mkdir");
        fs::write(src_dir.join("bin").join("mytool"), b"#!/bin/sh\necho ok\n").expect("write");

        let archive = root.join("mytool.tar.gz");
        let status = Command::new("tar")
            .arg("-czf")
            .arg(&archive)
            .arg("-C")
            .arg(&src_dir)
            .arg("bin/mytool")
            .status()
            .expect("tar");
        assert!(status.success());

        let sha = sha256_file(&archive).expect("sha");
        let manifest: BinaryManifest = toml::from_str(&format!(
            r#"
            [platforms."{}"]
            url = "file://{}"
            sha256 = "{sha}"
            "#,
            host_key(),
            archive.display()
        ))
        .expect("parse");

        let (installed, _) = store
            .install("mytool", &manifest, None, false)
            .expect("install")
            .expect("landed");
        assert!(store.exe_path("mytool", &installed.manifest.bin).is_file());
        assert!(store.bin_dir().join(&installed.manifest.bin).exists());

        let _ = fs::remove_dir_all(&root);
    }
}
