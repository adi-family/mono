//! Server-side user personalisation (`GET /api/user/profile`, `POST|PUT /api/user/profile`,
//! `GET /api/user/profiles`, `POST /api/user/avatar`, `GET /api/user/avatar/<file>`).
//!
//! Each user on a server is keyed by their unforgeable server identity (`"local"` for the machine
//! owner, or the authenticated mesh peer `petname`). Profiles live under
//! `<config>/user-profiles/<id>.json` and uploaded custom avatars are stored content-addressed
//! under `<config>/user-profiles/avatars/<hash>.<ext>`.

use std::path::PathBuf;
use std::time::{SystemTime, UNIX_EPOCH};

use adi_agents::avatar::{
    AvatarBytes, AvatarError, content_type_for_filename, read_avatar, store_avatar,
    validate_avatar_value,
};
use adi_config::Config;

use super::agents::FleetSender;
use super::response::{Response, error, ok_json};
use crate::types::{UpdateUserProfile, UserProfile, UserProfilesState};

const MODULE_NAME: &str = "user-profiles";
const LOCAL_PROFILE_ID: &str = "local";
const MAX_USERNAME_LEN: usize = 32;
const MAX_DISPLAY_NAME_LEN: usize = 64;
const RESERVED_USERNAMES: &[&str] = &["all", "everyone", "here", "system", "local"];

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| u64::try_from(d.as_millis()).unwrap_or(u64::MAX))
}

fn profiles_dir(config: &Config) -> PathBuf {
    config.module(MODULE_NAME).dir().to_path_buf()
}

fn avatars_dir(config: &Config) -> PathBuf {
    profiles_dir(config).join("avatars")
}

/// Stable profile id for a caller on this server (`"local"` or the peer's fleet petname).
#[must_use]
pub fn user_profile_id_for_sender(sender: Option<FleetSender<'_>>) -> String {
    match sender {
        Some(s) => {
            let trimmed = s.petname.trim();
            if trimmed.is_empty() {
                LOCAL_PROFILE_ID.to_string()
            } else {
                trimmed.to_string()
            }
        }
        None => LOCAL_PROFILE_ID.to_string(),
    }
}

fn valid_profile_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 64
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-' | b'_'))
}

fn profile_path(config: &Config, id: &str) -> Option<PathBuf> {
    valid_profile_id(id).then(|| profiles_dir(config).join(format!("{id}.json")))
}

/// Return the API URL for an uploaded user avatar value, or `None` for presets / invalid values.
#[must_use]
pub fn user_avatar_url(avatar: &str) -> Option<String> {
    let file = avatar.strip_prefix("upload:")?;
    content_type_for_filename(file)?;
    Some(format!("/api/user/avatar/{file}"))
}

fn hydrate_profile(mut profile: UserProfile, id: &str) -> UserProfile {
    if profile.id.trim().is_empty() {
        profile.id = id.to_string();
    }
    profile.avatar_url = profile.avatar.as_deref().and_then(user_avatar_url);
    profile
}

fn normalize_username(raw: &str) -> Result<Option<String>, String> {
    let trimmed = raw.trim().trim_start_matches('@').trim();
    if trimmed.is_empty() {
        return Ok(None);
    }
    let lower = trimmed.to_ascii_lowercase();
    if lower.len() > MAX_USERNAME_LEN {
        return Err(format!(
            "username must be at most {MAX_USERNAME_LEN} characters"
        ));
    }
    let bytes = lower.as_bytes();
    if !bytes[0].is_ascii_alphanumeric() {
        return Err("username must start with a letter or digit".to_string());
    }
    if !bytes
        .iter()
        .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || matches!(b, b'.' | b'-' | b'_'))
    {
        return Err(
            "username may only contain lowercase letters, digits, dots, hyphens, and underscores"
                .to_string(),
        );
    }
    if RESERVED_USERNAMES.contains(&lower.as_str()) {
        return Err(format!("“@{lower}” is reserved"));
    }
    Ok(Some(lower))
}

fn normalize_display_name(raw: &str) -> Result<Option<String>, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Ok(None);
    }
    if trimmed.chars().any(char::is_control) {
        return Err("display name cannot contain control characters".to_string());
    }
    if trimmed.chars().count() > MAX_DISPLAY_NAME_LEN {
        return Err(format!(
            "display name must be at most {MAX_DISPLAY_NAME_LEN} characters"
        ));
    }
    Ok(Some(trimmed.to_string()))
}

fn normalize_avatar(raw: &str) -> Result<Option<String>, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Ok(None);
    }
    validate_avatar_value(trimmed)
        .map(Some)
        .map_err(|e| e.to_string())
}

/// Load a saved `UserProfile` for `id`, or `None` if no profile exists yet.
#[must_use]
pub fn load_user_profile(config: &Config, id: &str) -> Option<UserProfile> {
    let path = profile_path(config, id)?;
    let raw = std::fs::read_to_string(&path).ok()?;
    let parsed = serde_json::from_str::<UserProfile>(&raw).ok()?;
    Some(hydrate_profile(parsed, id))
}

/// List all saved user profiles on this server.
#[must_use]
pub fn list_user_profiles(config: &Config) -> Vec<UserProfile> {
    let dir = profiles_dir(config);
    let Ok(entries) = std::fs::read_dir(&dir) else {
        return Vec::new();
    };
    let mut profiles = Vec::new();
    for entry in entries.flatten() {
        let path = entry.path();
        if path.extension().and_then(|s| s.to_str()) != Some("json") {
            continue;
        }
        let Some(stem) = path.file_stem().and_then(|s| s.to_str()) else {
            continue;
        };
        if !valid_profile_id(stem) {
            continue;
        }
        if let Ok(raw) = std::fs::read_to_string(&path)
            && let Ok(parsed) = serde_json::from_str::<UserProfile>(&raw)
        {
            profiles.push(hydrate_profile(parsed, stem));
        }
    }
    profiles.sort_by(|a, b| a.id.cmp(&b.id));
    profiles
}

fn write_profile(config: &Config, profile: &UserProfile) -> Result<(), String> {
    let Some(path) = profile_path(config, &profile.id) else {
        return Err("invalid profile id".to_string());
    };
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)
            .map_err(|e| format!("could not create user profiles dir: {e}"))?;
    }
    let json = serde_json::to_string_pretty(profile)
        .map_err(|e| format!("could not encode user profile: {e}"))?;
    let tmp = path.with_extension("json.tmp");
    std::fs::write(&tmp, json)
        .and_then(|()| std::fs::rename(&tmp, &path))
        .map_err(|e| {
            let _ = std::fs::remove_file(&tmp);
            format!("could not save user profile: {e}")
        })
}

/// Resolve the preferred human-readable display label for `sender` using their server profile
/// (custom `display_name` → custom `username` → fallback `nickname` / `petname` / `"You"`).
#[must_use]
pub fn user_profile_preferred_label(
    config: &Config,
    sender: Option<FleetSender<'_>>,
) -> Option<String> {
    let id = user_profile_id_for_sender(sender);
    let profile = load_user_profile(config, &id)?;
    profile
        .display_name
        .filter(|s| !s.trim().is_empty())
        .or_else(|| profile.username.filter(|s| !s.trim().is_empty()))
}

/// `GET /api/user/profile` — return the caller's own server profile (or an empty default).
#[must_use]
pub fn user_profile_get(config: &Config, sender: Option<FleetSender<'_>>) -> Response {
    let id = user_profile_id_for_sender(sender);
    let profile = load_user_profile(config, &id).unwrap_or_else(|| UserProfile {
        id: id.clone(),
        ..UserProfile::default()
    });
    ok_json(&profile)
}

/// `GET /api/user/profiles` — list all saved user profiles on this server so chat and call UIs
/// can render every participant's custom display name, `@username`, and avatar.
#[must_use]
pub fn user_profiles_list(config: &Config) -> Response {
    let profiles = list_user_profiles(config);
    ok_json(&UserProfilesState { profiles })
}

/// `POST|PUT /api/user/profile` — update the caller's own `username`, `display_name`, and/or
/// `avatar` on this server. Passing an empty string clears that field back to default.
#[must_use]
pub fn user_profile_save(
    config: &Config,
    body: &[u8],
    sender: Option<FleetSender<'_>>,
) -> Response {
    let req: UpdateUserProfile = match serde_json::from_slice(body) {
        Ok(req) => req,
        Err(e) => return error(400, &format!("invalid user profile update: {e}")),
    };
    let id = user_profile_id_for_sender(sender);
    let mut profile = load_user_profile(config, &id).unwrap_or_else(|| UserProfile {
        id: id.clone(),
        ..UserProfile::default()
    });

    if let Some(raw_username) = req.username {
        match normalize_username(&raw_username) {
            Ok(Some(candidate)) => {
                // Ensure uniqueness across saved profiles on this server.
                let taken = list_user_profiles(config).into_iter().any(|other| {
                    !other.id.eq_ignore_ascii_case(&id)
                        && other
                            .username
                            .as_deref()
                            .is_some_and(|u| u.eq_ignore_ascii_case(&candidate))
                });
                if taken {
                    return error(409, &format!("username “@{candidate}” is already taken"));
                }
                profile.username = Some(candidate);
            }
            Ok(None) => profile.username = None,
            Err(msg) => return error(400, &msg),
        }
    }

    if let Some(raw_display) = req.display_name {
        match normalize_display_name(&raw_display) {
            Ok(val) => profile.display_name = val,
            Err(msg) => return error(400, &msg),
        }
    }

    if let Some(raw_avatar) = req.avatar {
        match normalize_avatar(&raw_avatar) {
            Ok(val) => profile.avatar = val,
            Err(msg) => return error(400, &msg),
        }
    }

    profile.updated_at = now_ms();
    profile = hydrate_profile(profile, &id);
    if let Err(e) = write_profile(config, &profile) {
        return error(500, &e);
    }
    ok_json(&profile)
}

/// `POST /api/user/avatar` — store an uploaded custom user avatar image under
/// `<config>/user-profiles/avatars/<hash>.<ext>` and return `{ ok, avatar, avatar_url }`.
#[must_use]
pub fn upload_user_avatar(config: &Config, content_type: &str, body: &[u8]) -> Response {
    match store_avatar(&avatars_dir(config), content_type, body) {
        Ok((avatar, _agent_url)) => {
            let avatar_url = user_avatar_url(&avatar).unwrap_or_default();
            ok_json(&serde_json::json!({
                "ok": true,
                "avatar": avatar,
                "avatar_url": avatar_url,
            }))
        }
        Err(AvatarError::Empty | AvatarError::InvalidImage(_) | AvatarError::InvalidValue(_)) => {
            error(400, "invalid avatar image")
        }
        Err(AvatarError::UnsupportedType(ct)) => error(
            415,
            &format!("unsupported avatar image type {ct:?}; expected png, jpeg, webp, or gif"),
        ),
        Err(AvatarError::TooLarge(n)) => error(
            413,
            &format!("avatar image is too large ({n} bytes; max 2 MiB)"),
        ),
        Err(AvatarError::Io(e)) => error(500, &format!("failed to store avatar: {e}")),
    }
}

/// Read the raw bytes of an uploaded user avatar for `GET /api/user/avatar/<file>`.
#[must_use]
pub fn user_avatar_bytes(config: &Config, filename: &str) -> Option<AvatarBytes> {
    read_avatar(&avatars_dir(config), filename)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scratch(label: &str) -> Config {
        let dir = std::env::temp_dir().join(format!(
            "adi-user-profiles-test-{label}-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        Config::with_root(dir)
    }

    #[test]
    fn profile_crud_validation_and_username_uniqueness() {
        let cfg = scratch("crud");
        let empty = user_profile_get(&cfg, None);
        assert_eq!(empty.status, 200);
        let parsed: UserProfile = serde_json::from_str(&empty.body).expect("json");
        assert_eq!(parsed.id, "local");
        assert!(parsed.username.is_none());
        assert!(parsed.display_name.is_none());

        // Save local profile with @-prefixed uppercase username + display name.
        let saved = user_profile_save(
            &cfg,
            br#"{"username":"@Ihor.Dev","display_name":"Ihor Herasymovych","avatar":"preset:cat_v1"}"#,
            None,
        );
        assert_eq!(saved.status, 200, "{}", saved.body);
        let p: UserProfile = serde_json::from_str(&saved.body).expect("json");
        assert_eq!(p.username.as_deref(), Some("ihor.dev"));
        assert_eq!(p.display_name.as_deref(), Some("Ihor Herasymovych"));
        assert_eq!(p.avatar.as_deref(), Some("preset:cat_v1"));
        assert!(p.avatar_url.is_none());

        // Reserved usernames rejected.
        let reserved = user_profile_save(&cfg, br#"{"username":"all"}"#, None);
        assert_eq!(reserved.status, 400);

        // Another peer cannot take the same username.
        let peer = FleetSender {
            petname: "teremec",
            nickname: "Slava",
            user: "slava",
        };
        let conflict = user_profile_save(&cfg, br#"{"username":"ihor.dev"}"#, Some(peer));
        assert_eq!(conflict.status, 409);

        // Peer can claim their own unique username & display name.
        let peer_saved = user_profile_save(
            &cfg,
            br#"{"username":"slava","display_name":"Viacheslav Teremets"}"#,
            Some(peer),
        );
        assert_eq!(peer_saved.status, 200, "{}", peer_saved.body);

        // Listing returns both profiles.
        let listed = user_profiles_list(&cfg);
        assert_eq!(listed.status, 200);
        let state: UserProfilesState = serde_json::from_str(&listed.body).expect("state");
        assert_eq!(state.profiles.len(), 2);

        // Preferred label resolves display_name over fallback.
        assert_eq!(
            user_profile_preferred_label(&cfg, Some(peer)).as_deref(),
            Some("Viacheslav Teremets")
        );

        // Clearing display_name falls back to username.
        let cleared = user_profile_save(&cfg, br#"{"display_name":""}"#, Some(peer));
        assert_eq!(cleared.status, 200);
        assert_eq!(
            user_profile_preferred_label(&cfg, Some(peer)).as_deref(),
            Some("slava")
        );
    }

    #[test]
    fn avatar_upload_persists_valid_png_and_rejects_svg() {
        let cfg = scratch("avatar");
        // Minimal PNG header + bytes.
        let png = b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR";
        let uploaded = upload_user_avatar(&cfg, "image/png", png);
        assert_eq!(uploaded.status, 200, "{}", uploaded.body);
        let val: serde_json::Value = serde_json::from_str(&uploaded.body).expect("json");
        let avatar = val["avatar"].as_str().expect("avatar");
        let url = val["avatar_url"].as_str().expect("avatar_url");
        assert!(avatar.starts_with("upload:"));
        assert!(url.starts_with("/api/user/avatar/"));

        let file = avatar.strip_prefix("upload:").expect("file");
        let read = user_avatar_bytes(&cfg, file).expect("bytes");
        assert_eq!(read.content_type, "image/png");
        assert_eq!(read.bytes, png);

        // Attach uploaded avatar to profile and confirm avatar_url hydrates on read.
        let saved = user_profile_save(
            &cfg,
            serde_json::to_vec(&serde_json::json!({ "avatar": avatar }))
                .expect("json")
                .as_slice(),
            None,
        );
        assert_eq!(saved.status, 200);
        let p: UserProfile = serde_json::from_str(&saved.body).expect("profile");
        assert_eq!(p.avatar_url.as_deref(), Some(url));

        // SVG is rejected.
        let svg = upload_user_avatar(&cfg, "image/svg+xml", b"<svg/>");
        assert_eq!(svg.status, 415);
    }
}
