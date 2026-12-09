//! Dashboard icon discovery, reading, and writing.
//!
//! A dashboard's real image icon lives on disk inside its directory — either declared explicitly in
//! `config.toml` (`icon = "assets/logo.png"` or an `https://` / `data:image/…` URL), placed at the
//! root as `icon.{png,webp,jpg,jpeg,gif,svg,ico}`, or discovered from its existing
//! `frontend/favicon.*` / `frontend/public/favicon.*`.

use std::path::{Component, Path, PathBuf};

use thiserror::Error;

/// Maximum icon file size (512 KiB).
pub const MAX_ICON_BYTES: usize = 512 * 1024;

/// Root icon filenames managed by [`write_icon`] / [`delete_icon`], in discovery priority order.
pub const ROOT_ICON_CANDIDATES: &[&str] = &[
    "icon.png",
    "icon.webp",
    "icon.jpg",
    "icon.jpeg",
    "icon.gif",
    "icon.svg",
    "icon.ico",
];

/// Fallback favicon paths checked when no root `icon.*` exists.
const FAVICON_CANDIDATES: &[&str] = &[
    "frontend/favicon.svg",
    "frontend/favicon.png",
    "frontend/favicon.ico",
    "frontend/public/favicon.svg",
    "frontend/public/favicon.png",
    "frontend/public/favicon.ico",
];

/// A dashboard's resolved image icon.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ResolvedIcon {
    /// A local image file inside the dashboard directory.
    File {
        path: PathBuf,
        content_type: &'static str,
        /// Content hash used as a cache-busting query parameter (`?v=<version>`).
        version: String,
    },
    /// An external `https://` URL or `data:image/…` URI from `config.toml`.
    Url(String),
}

/// The raw bytes of a local dashboard icon, ready to serve over HTTP.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct IconBytes {
    pub bytes: Vec<u8>,
    pub content_type: &'static str,
    pub version: String,
}

/// Errors returned by [`write_icon`].
#[derive(Debug, Error)]
pub enum IconError {
    #[error("unsupported image type {0:?}; expected png, webp, jpeg, gif, svg, or ico")]
    UnsupportedType(String),
    #[error("icon image must not be empty")]
    Empty,
    #[error("icon image is too large ({0} bytes; max {MAX_ICON_BYTES} bytes)")]
    TooLarge(usize),
    #[error("failed to write icon: {0}")]
    Io(#[from] std::io::Error),
}

/// Whether `raw` is a safe external or inline image URL (`https://…` or `data:image/…`).
#[must_use]
pub fn is_image_url(raw: &str) -> bool {
    let trimmed = raw.trim();
    let lower = trimmed.to_ascii_lowercase();
    lower.starts_with("https://") || lower.starts_with("data:image/")
}

/// Map a file extension to its MIME type, if it is a supported icon image format.
#[must_use]
pub fn content_type_for_ext(ext: &str) -> Option<&'static str> {
    match ext.to_ascii_lowercase().as_str() {
        "png" => Some("image/png"),
        "webp" => Some("image/webp"),
        "jpg" | "jpeg" => Some("image/jpeg"),
        "gif" => Some("image/gif"),
        "svg" => Some("image/svg+xml"),
        "ico" => Some("image/x-icon"),
        _ => None,
    }
}

/// Map an HTTP `Content-Type` header (ignoring parameters like `; charset=…`) to a file extension
/// and canonical MIME type.
#[must_use]
pub fn ext_for_content_type(content_type: &str) -> Option<(&'static str, &'static str)> {
    let mime = content_type
        .split(';')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    match mime.as_str() {
        "image/png" => Some(("png", "image/png")),
        "image/webp" => Some(("webp", "image/webp")),
        "image/jpeg" | "image/jpg" => Some(("jpg", "image/jpeg")),
        "image/gif" => Some(("gif", "image/gif")),
        "image/svg+xml" => Some(("svg", "image/svg+xml")),
        "image/x-icon" | "image/vnd.microsoft.icon" => Some(("ico", "image/x-icon")),
        _ => None,
    }
}

/// Resolve a dashboard's real image icon from its directory and optional `config.toml` `icon`.
#[must_use]
pub fn resolve_icon(dir: &Path, manifest_icon: Option<&str>) -> Option<ResolvedIcon> {
    if let Some(raw) = manifest_icon.map(str::trim).filter(|s| !s.is_empty()) {
        if is_image_url(raw) {
            return Some(ResolvedIcon::Url(raw.to_string()));
        }
        if let Some(found) = check_local_candidate(dir, raw) {
            return Some(found);
        }
    }

    for rel in ROOT_ICON_CANDIDATES.iter().chain(FAVICON_CANDIDATES.iter()) {
        if let Some(found) = check_local_candidate(dir, rel) {
            return Some(found);
        }
    }

    None
}

/// Read the bytes of a dashboard's local icon file, if one resolves on disk.
#[must_use]
pub fn read_icon(dir: &Path, manifest_icon: Option<&str>) -> Option<IconBytes> {
    let ResolvedIcon::File {
        path, content_type, ..
    } = resolve_icon(dir, manifest_icon)?
    else {
        return None;
    };
    let bytes = std::fs::read(&path).ok()?;
    if bytes.is_empty() || bytes.len() > MAX_ICON_BYTES {
        return None;
    }
    let version = hash_bytes(&bytes);
    Some(IconBytes {
        bytes,
        content_type,
        version,
    })
}

/// Format the API URL for a resolved icon of dashboard `id`.
#[must_use]
pub fn icon_url_for(id: &str, resolved: &ResolvedIcon) -> String {
    match resolved {
        ResolvedIcon::File { version, .. } => format!("/api/dashboards/{id}/icon?v={version}"),
        ResolvedIcon::Url(url) => url.clone(),
    }
}

/// Write a custom root `icon.<ext>` file into `dir`, removing any previous `icon.*` files.
pub fn write_icon(dir: &Path, content_type: &str, bytes: &[u8]) -> Result<IconBytes, IconError> {
    let Some((ext, canonical_mime)) = ext_for_content_type(content_type) else {
        return Err(IconError::UnsupportedType(content_type.to_string()));
    };
    if bytes.is_empty() {
        return Err(IconError::Empty);
    }
    if bytes.len() > MAX_ICON_BYTES {
        return Err(IconError::TooLarge(bytes.len()));
    }

    let _ = delete_icon(dir)?;
    let target = dir.join(format!("icon.{ext}"));
    std::fs::write(&target, bytes)?;

    Ok(IconBytes {
        bytes: bytes.to_vec(),
        content_type: canonical_mime,
        version: hash_bytes(bytes),
    })
}

/// Remove any root `icon.*` files from `dir`. Returns `true` if at least one file was deleted.
pub fn delete_icon(dir: &Path) -> std::io::Result<bool> {
    let mut removed = false;
    for name in ROOT_ICON_CANDIDATES {
        let candidate = dir.join(name);
        match std::fs::remove_file(&candidate) {
            Ok(()) => removed = true,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => return Err(e),
        }
    }
    Ok(removed)
}

fn check_local_candidate(dir: &Path, rel: &str) -> Option<ResolvedIcon> {
    let rel_path = Path::new(rel);
    if rel_path.is_absolute()
        || rel_path.components().any(|c| {
            matches!(
                c,
                Component::ParentDir | Component::RootDir | Component::Prefix(_)
            )
        })
    {
        return None;
    }

    let ext = rel_path.extension()?.to_str()?;
    let content_type = content_type_for_ext(ext)?;

    let canonical_dir = std::fs::canonicalize(dir).ok()?;
    let canonical_file = std::fs::canonicalize(dir.join(rel_path)).ok()?;
    if !canonical_file.starts_with(&canonical_dir) {
        return None;
    }

    let meta = std::fs::metadata(&canonical_file).ok()?;
    if !meta.is_file() || meta.len() == 0 || meta.len() > MAX_ICON_BYTES as u64 {
        return None;
    }

    let bytes = std::fs::read(&canonical_file).ok()?;
    if bytes.is_empty() || bytes.len() > MAX_ICON_BYTES {
        return None;
    }

    Some(ResolvedIcon::File {
        path: canonical_file,
        content_type,
        version: hash_bytes(&bytes),
    })
}

/// 64-bit FNV-1a hash formatted as 16 lowercase hex chars (dependency-free cache buster).
fn hash_bytes(bytes: &[u8]) -> String {
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for &b in bytes {
        hash ^= u64::from(b);
        hash = hash.wrapping_mul(0x0100_0000_01b3);
    }
    format!("{hash:016x}")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(label: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "adi-dashboards-icon-{label}-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn prefers_root_icon_over_favicon() {
        let dir = temp_dir("priority");
        std::fs::create_dir_all(dir.join("frontend")).unwrap();
        std::fs::write(dir.join("frontend/favicon.svg"), b"<svg/>").unwrap();
        std::fs::write(dir.join("icon.png"), b"\x89PNG\r\n\x1a\n").unwrap();

        let resolved = resolve_icon(&dir, None).unwrap();
        match resolved {
            ResolvedIcon::File { content_type, .. } => assert_eq!(content_type, "image/png"),
            ResolvedIcon::Url(_) => panic!("expected file"),
        }

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn falls_back_to_frontend_favicon() {
        let dir = temp_dir("favicon");
        std::fs::create_dir_all(dir.join("frontend")).unwrap();
        std::fs::write(dir.join("frontend/favicon.svg"), b"<svg/>").unwrap();

        let resolved = resolve_icon(&dir, Some("git-branch")).unwrap();
        match resolved {
            ResolvedIcon::File { content_type, .. } => assert_eq!(content_type, "image/svg+xml"),
            ResolvedIcon::Url(_) => panic!("expected file"),
        }

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn rejects_path_traversal_in_manifest_icon() {
        let root = temp_dir("traversal");
        let app = root.join("app");
        std::fs::create_dir_all(&app).unwrap();
        std::fs::write(root.join("secret.png"), b"\x89PNG\r\n\x1a\n").unwrap();

        assert_eq!(resolve_icon(&app, Some("../secret.png")), None);

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn accepts_https_and_data_image_urls() {
        let dir = temp_dir("urls");
        assert_eq!(
            resolve_icon(&dir, Some("https://example.com/app.png")),
            Some(ResolvedIcon::Url("https://example.com/app.png".to_string()))
        );
        assert_eq!(
            resolve_icon(&dir, Some("data:image/png;base64,AAAA")),
            Some(ResolvedIcon::Url("data:image/png;base64,AAAA".to_string()))
        );
        assert_eq!(
            resolve_icon(&dir, Some("http://insecure.example/a.png")),
            None
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn write_and_delete_icon_replaces_old_extension() {
        let dir = temp_dir("write");
        std::fs::write(dir.join("icon.svg"), b"<svg/>").unwrap();

        let written = write_icon(&dir, "image/png; charset=binary", b"\x89PNG\r\n\x1a\n").unwrap();
        assert_eq!(written.content_type, "image/png");
        assert!(!dir.join("icon.svg").exists());
        assert!(dir.join("icon.png").exists());

        assert!(delete_icon(&dir).unwrap());
        assert!(!dir.join("icon.png").exists());
        assert!(!delete_icon(&dir).unwrap());

        let _ = std::fs::remove_dir_all(&dir);
    }
}
