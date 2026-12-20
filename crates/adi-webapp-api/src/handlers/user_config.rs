//! `GET /api/user/me/config` & `PUT|POST /api/user/me/config` — per-user client configuration
//! stored on disk under `user-config/<scope>.json`, isolated per mesh user scope (or `local` for
//! direct callers on this machine).

use std::collections::HashSet;
use std::path::PathBuf;

use adi_config::Config;

use super::response::{Response, error, ok_json};
use crate::types::UserConfig;

const LOCAL_SCOPE: &str = "local";

fn config_path(config: &Config, scope: Option<&str>) -> Option<PathBuf> {
    let raw = scope
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(LOCAL_SCOPE);
    if !raw
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-' | b'_'))
    {
        return None;
    }
    Some(
        config
            .module("user-config")
            .dir()
            .join(format!("{raw}.json")),
    )
}

fn normalize_list(entries: Vec<String>) -> Vec<String> {
    let mut seen = HashSet::new();
    entries
        .into_iter()
        .map(|entry| entry.trim().to_string())
        .filter(|entry| !entry.is_empty() && seen.insert(entry.clone()))
        .collect()
}

fn normalize(mut cfg: UserConfig) -> UserConfig {
    cfg.featured_agents = normalize_list(cfg.featured_agents);
    cfg.featured_users = normalize_list(cfg.featured_users);
    cfg
}

/// `GET /api/user/me/config` — returns this user's saved config, or defaults when none exists yet.
#[must_use]
pub fn user_config(config: &Config, scope: Option<&str>) -> Response {
    let Some(path) = config_path(config, scope) else {
        return error(400, "invalid user scope");
    };
    match std::fs::read_to_string(&path) {
        Ok(raw) => match serde_json::from_str::<UserConfig>(&raw) {
            Ok(cfg) => ok_json(&normalize(cfg)),
            Err(_) => ok_json(&UserConfig::default()),
        },
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => ok_json(&UserConfig::default()),
        Err(e) => error(500, &format!("could not read user config: {e}")),
    }
}

/// `PUT|POST /api/user/me/config` — replaces this user's saved config and returns the stored copy.
#[must_use]
pub fn save_user_config(config: &Config, body: &[u8], scope: Option<&str>) -> Response {
    let Some(path) = config_path(config, scope) else {
        return error(400, "invalid user scope");
    };
    let incoming: UserConfig = match serde_json::from_slice(body) {
        Ok(cfg) => cfg,
        Err(e) => return error(400, &format!("invalid user config: {e}")),
    };
    let normalized = normalize(incoming);
    if let Some(parent) = path.parent()
        && let Err(e) = std::fs::create_dir_all(parent)
    {
        return error(500, &format!("could not create user config dir: {e}"));
    }
    let json = match serde_json::to_string_pretty(&normalized) {
        Ok(s) => s,
        Err(e) => return error(500, &format!("could not encode user config: {e}")),
    };
    let tmp = path.with_extension("json.tmp");
    if let Err(e) = std::fs::write(&tmp, &json).and_then(|()| std::fs::rename(&tmp, &path)) {
        let _ = std::fs::remove_file(&tmp);
        return error(500, &format!("could not save user config: {e}"));
    }
    ok_json(&normalized)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scratch(label: &str) -> Config {
        let dir = std::env::temp_dir().join(format!(
            "adi-user-config-test-{label}-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        Config::with_root(dir)
    }

    #[test]
    fn user_config_defaults_empty_persists_deduped_and_isolates_scopes() {
        let cfg = scratch("scopes");
        let empty = user_config(&cfg, None);
        assert_eq!(empty.status, 200);
        let parsed: UserConfig = serde_json::from_str(&empty.body).expect("json");
        assert!(parsed.featured_agents.is_empty());

        let saved = save_user_config(
            &cfg,
            br#"{"featured_agents":[" adi-agent ","hetzner-adi:adi-agent","adi-agent",""],"featured_users":[" alice ","bob","alice",""]}"#,
            None,
        );
        assert_eq!(saved.status, 200);
        let parsed: UserConfig = serde_json::from_str(&saved.body).expect("json");
        assert_eq!(
            parsed.featured_agents,
            vec!["adi-agent", "hetzner-adi:adi-agent"]
        );
        assert_eq!(parsed.featured_users, vec!["alice", "bob"]);

        let read_back = user_config(&cfg, None);
        assert_eq!(read_back.status, 200);
        let read_back_parsed: UserConfig = serde_json::from_str(&read_back.body).expect("json");
        assert_eq!(
            read_back_parsed.featured_agents,
            vec!["adi-agent", "hetzner-adi:adi-agent"]
        );
        assert_eq!(read_back_parsed.featured_users, vec!["alice", "bob"]);

        let other = user_config(&cfg, Some("user-42"));
        assert_eq!(other.status, 200);
        assert!(
            serde_json::from_str::<UserConfig>(&other.body)
                .expect("json")
                .featured_agents
                .is_empty()
        );

        let bad = user_config(&cfg, Some("../escape"));
        assert_eq!(bad.status, 400);
    }
}
