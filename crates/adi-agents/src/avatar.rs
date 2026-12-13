//! Agent avatar validation, content-addressed upload storage, and reading.
//!
//! An agent's `avatar` manifest field is either:
//! - `preset:<id>` — a predefined image bundled by the UI (e.g. `preset:cat_v1`), or
//! - `upload:<hash>.<ext>` — a custom raster image uploaded by a user and stored under
//!   `~/.adi/mono/agents/avatars/<hash>.<ext>`.
//!
//! Storing uploads content-addressed lets a client upload an image before saving a new agent,
//! keeps renames from breaking avatar references, and allows immutable HTTP caching across all
//! connected users.

use std::fmt::Write as _;
use std::path::Path;

use sha2::{Digest, Sha256};

/// Maximum uploaded avatar size (2 MiB).
pub const MAX_AVATAR_BYTES: usize = 2 * 1024 * 1024;

/// Raw bytes of a stored uploaded avatar, ready to serve over HTTP.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AvatarBytes {
    pub bytes: Vec<u8>,
    pub content_type: &'static str,
}

/// Errors returned by avatar upload or manifest validation.
#[derive(Debug)]
pub enum AvatarError {
    UnsupportedType(String),
    InvalidImage(&'static str),
    Empty,
    TooLarge(usize),
    InvalidValue(String),
    Io(std::io::Error),
}

impl std::fmt::Display for AvatarError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::UnsupportedType(ct) => {
                write!(
                    f,
                    "unsupported avatar image type {ct:?}; expected png, jpeg, webp, or gif"
                )
            }
            Self::InvalidImage(msg) => write!(f, "invalid avatar image: {msg}"),
            Self::Empty => write!(f, "avatar image must not be empty"),
            Self::TooLarge(n) => {
                write!(
                    f,
                    "avatar image is too large ({n} bytes; max {MAX_AVATAR_BYTES} bytes)"
                )
            }
            Self::InvalidValue(v) => {
                write!(
                    f,
                    "invalid avatar value {v:?}; expected preset:<id> or upload:<hash>.<ext>"
                )
            }
            Self::Io(e) => write!(f, "failed to write avatar: {e}"),
        }
    }
}

impl std::error::Error for AvatarError {}

impl From<std::io::Error> for AvatarError {
    fn from(e: std::io::Error) -> Self {
        Self::Io(e)
    }
}

/// Map a raster image `Content-Type` header to `(extension, canonical_mime)`.
///
/// SVG is deliberately excluded so uploaded avatars cannot carry active script content.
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
        "image/jpeg" | "image/jpg" => Some(("jpg", "image/jpeg")),
        "image/webp" => Some(("webp", "image/webp")),
        "image/gif" => Some(("gif", "image/gif")),
        _ => None,
    }
}

/// Validate a stored avatar filename (`<16..=64 lowercase hex>.<ext>`) and return its MIME type.
#[must_use]
pub fn content_type_for_filename(file: &str) -> Option<&'static str> {
    let (stem, ext) = file.split_once('.')?;
    if !(16..=64).contains(&stem.len())
        || !stem
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    {
        return None;
    }
    match ext {
        "png" => Some("image/png"),
        "jpg" => Some("image/jpeg"),
        "webp" => Some("image/webp"),
        "gif" => Some("image/gif"),
        _ => None,
    }
}

/// Validate a manifest `avatar` field value (`preset:<id>` or `upload:<hash>.<ext>`).
///
/// # Errors
/// Returns [`AvatarError::InvalidValue`] if `raw` does not match one of the two supported forms.
pub fn validate_avatar_value(raw: &str) -> Result<String, AvatarError> {
    let trimmed = raw.trim();
    if let Some(id) = trimmed.strip_prefix("preset:") {
        if !id.is_empty()
            && id.len() <= 64
            && id
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
        {
            return Ok(trimmed.to_string());
        }
        return Err(AvatarError::InvalidValue(trimmed.to_string()));
    }
    if let Some(file) = trimmed.strip_prefix("upload:") {
        if content_type_for_filename(file).is_some() {
            return Ok(trimmed.to_string());
        }
        return Err(AvatarError::InvalidValue(trimmed.to_string()));
    }
    Err(AvatarError::InvalidValue(trimmed.to_string()))
}

/// Return the API URL for an uploaded avatar value, or `None` for presets / invalid values.
#[must_use]
pub fn avatar_url(avatar: &str) -> Option<String> {
    let file = avatar.strip_prefix("upload:")?;
    content_type_for_filename(file)?;
    Some(format!("/api/agents/avatar/{file}"))
}

fn matches_magic(ext: &str, bytes: &[u8]) -> bool {
    match ext {
        "png" => bytes.starts_with(b"\x89PNG\r\n\x1a\n"),
        "jpg" => bytes.len() >= 3 && bytes[0] == 0xFF && bytes[1] == 0xD8 && bytes[2] == 0xFF,
        "webp" => bytes.len() >= 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WEBP",
        "gif" => bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a"),
        _ => false,
    }
}

/// Validate and persist an uploaded avatar image under `avatars_dir`.
///
/// Returns `(avatar_value, avatar_url)`, e.g. `("upload:<hash>.webp", "/api/agents/avatar/<hash>.webp")`.
///
/// # Errors
/// Returns [`AvatarError`] if the image type, header magic, or size is invalid, or on I/O failure.
pub fn store_avatar(
    avatars_dir: &Path,
    content_type: &str,
    bytes: &[u8],
) -> Result<(String, String), AvatarError> {
    let Some((ext, _canonical)) = ext_for_content_type(content_type) else {
        return Err(AvatarError::UnsupportedType(content_type.to_string()));
    };
    if bytes.is_empty() {
        return Err(AvatarError::Empty);
    }
    if bytes.len() > MAX_AVATAR_BYTES {
        return Err(AvatarError::TooLarge(bytes.len()));
    }
    if !matches_magic(ext, bytes) {
        return Err(AvatarError::InvalidImage(
            "file bytes do not match declared Content-Type",
        ));
    }

    let digest = Sha256::digest(bytes);
    let mut hash = String::with_capacity(32);
    for b in &digest[..16] {
        let _ = write!(&mut hash, "{b:02x}");
    }
    let filename = format!("{hash}.{ext}");
    let target = avatars_dir.join(&filename);
    if !target.is_file() {
        std::fs::create_dir_all(avatars_dir)?;
        let tmp = avatars_dir.join(format!(".{filename}.tmp.{}", std::process::id()));
        std::fs::write(&tmp, bytes)?;
        std::fs::rename(&tmp, &target)?;
    }

    Ok((
        format!("upload:{filename}"),
        format!("/api/agents/avatar/{filename}"),
    ))
}

/// Read a stored uploaded avatar by filename (`<hash>.<ext>`).
#[must_use]
pub fn read_avatar(avatars_dir: &Path, filename: &str) -> Option<AvatarBytes> {
    let content_type = content_type_for_filename(filename)?;
    let bytes = std::fs::read(avatars_dir.join(filename)).ok()?;
    if bytes.is_empty() || bytes.len() > MAX_AVATAR_BYTES {
        return None;
    }
    Some(AvatarBytes {
        bytes,
        content_type,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_preset_and_upload_values() {
        assert_eq!(
            validate_avatar_value("preset:cat_v1").unwrap(),
            "preset:cat_v1"
        );
        assert_eq!(
            validate_avatar_value("upload:0123456789abcdef0123456789abcdef.webp").unwrap(),
            "upload:0123456789abcdef0123456789abcdef.webp"
        );
        assert!(validate_avatar_value("preset:../etc/passwd").is_err());
        assert!(validate_avatar_value("upload:../secret.png").is_err());
        assert!(validate_avatar_value("upload:0123456789abcdef.svg").is_err());
        assert!(validate_avatar_value("https://evil.example/a.png").is_err());
    }

    #[test]
    fn stores_and_reads_valid_png_avatar() {
        let dir = std::env::temp_dir().join(format!("adi-avatar-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let png = b"\x89PNG\r\n\x1a\nfake-png-payload";

        let (value, url) = store_avatar(&dir, "image/png", png).unwrap();
        let file = value.strip_prefix("upload:").unwrap();
        assert_eq!(url, format!("/api/agents/avatar/{file}"));
        assert_eq!(avatar_url(&value).as_deref(), Some(url.as_str()));

        let loaded = read_avatar(&dir, file).unwrap();
        assert_eq!(loaded.content_type, "image/png");
        assert_eq!(loaded.bytes, png);

        // Reject mismatched magic bytes
        assert!(matches!(
            store_avatar(&dir, "image/png", b"not-a-png"),
            Err(AvatarError::InvalidImage(_))
        ));
        // Reject SVG
        assert!(matches!(
            store_avatar(&dir, "image/svg+xml", b"<svg/>"),
            Err(AvatarError::UnsupportedType(_))
        ));

        let _ = std::fs::remove_dir_all(&dir);
    }
}
