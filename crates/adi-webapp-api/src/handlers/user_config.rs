//! `GET /api/user/me/config` & `PUT|POST /api/user/me/config` — per-user client configuration
//! stored on disk under `user-config/<scope>.json`, isolated per mesh user scope (or `local` for
//! direct callers on this machine).

use std::collections::HashSet;
use std::path::{Path, PathBuf};

use adi_agents::Agents;
use adi_config::Config;

use super::meta::ADI_AGENT_NAME;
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

fn write_config_file(path: &Path, cfg: &UserConfig) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)
            .map_err(|e| format!("could not create user config dir: {e}"))?;
    }
    let json = serde_json::to_string_pretty(cfg)
        .map_err(|e| format!("could not encode user config: {e}"))?;
    let tmp = path.with_extension("json.tmp");
    if let Err(e) = std::fs::write(&tmp, &json).and_then(|()| std::fs::rename(&tmp, path)) {
        let _ = std::fs::remove_file(&tmp);
        return Err(format!("could not save user config: {e}"));
    }
    Ok(())
}

/// On a fresh install where ONLY the primary `adi-agent` exists in the app, automatically star
/// `adi-agent` for a brand-new user (keeping `seen_find_agent: false` so the Find-agent hint
/// arrow still teaches them how to find more agents until they click it).
fn is_fresh_primary_agent_only(agents: &Agents) -> bool {
    match agents.list() {
        Ok(list) => list.len() == 1 && list[0].name == ADI_AGENT_NAME,
        Err(_) => false,
    }
}

/// `GET /api/user/me/config` — returns this user's saved config. When none exists yet and this is
/// a fresh single-agent install containing only `adi-agent`, initializes and persists
/// `featured_agents: ["adi-agent"]` for the new user.
#[must_use]
pub fn user_config(agents: &Agents, scope: Option<&str>) -> Response {
    let Some(path) = config_path(agents.config(), scope) else {
        return error(400, "invalid user scope");
    };
    match std::fs::read_to_string(&path) {
        Ok(raw) => match serde_json::from_str::<UserConfig>(&raw) {
            Ok(cfg) => ok_json(&normalize(cfg)),
            Err(_) => ok_json(&UserConfig::default()),
        },
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            if is_fresh_primary_agent_only(agents) {
                let initial = UserConfig {
                    featured_agents: vec![ADI_AGENT_NAME.to_string()],
                    featured_users: Vec::new(),
                    seen_find_agent: false,
                };
                // Best-effort persist so later unstarring or adding agents keeps the user's state.
                let _ = write_config_file(&path, &initial);
                return ok_json(&initial);
            }
            ok_json(&UserConfig::default())
        }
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
    if let Err(msg) = write_config_file(&path, &normalized) {
        return error(500, &msg);
    }
    ok_json(&normalized)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::handlers::save_agent;

    fn scratch(label: &str) -> Agents {
        let dir = std::env::temp_dir().join(format!(
            "adi-user-config-test-{label}-{}-{:?}",
            std::process::id(),
            std::thread::current().id(),
        ));
        let _ = std::fs::remove_dir_all(&dir);
        Agents::with_config(Config::with_root(dir))
    }

    #[test]
    fn user_config_defaults_empty_persists_deduped_and_isolates_scopes() {
        let agents = scratch("scopes");
        let cfg = agents.config();
        let empty = user_config(&agents, None);
        assert_eq!(empty.status, 200);
        let parsed: UserConfig = serde_json::from_str(&empty.body).expect("json");
        assert!(parsed.featured_agents.is_empty());
        assert!(!parsed.seen_find_agent);

        let saved = save_user_config(
            cfg,
            br#"{"featured_agents":[" adi-agent ","hetzner-adi:adi-agent","adi-agent",""],"featured_users":[" alice ","bob","alice",""],"seen_find_agent":true}"#,
            None,
        );
        assert_eq!(saved.status, 200);
        let parsed: UserConfig = serde_json::from_str(&saved.body).expect("json");
        assert_eq!(
            parsed.featured_agents,
            vec!["adi-agent", "hetzner-adi:adi-agent"]
        );
        assert_eq!(parsed.featured_users, vec!["alice", "bob"]);
        assert!(parsed.seen_find_agent);

        let read_back = user_config(&agents, None);
        assert_eq!(read_back.status, 200);
        let read_back_parsed: UserConfig = serde_json::from_str(&read_back.body).expect("json");
        assert_eq!(
            read_back_parsed.featured_agents,
            vec!["adi-agent", "hetzner-adi:adi-agent"]
        );
        assert_eq!(read_back_parsed.featured_users, vec!["alice", "bob"]);
        assert!(read_back_parsed.seen_find_agent);

        let other = user_config(&agents, Some("user-42"));
        assert_eq!(other.status, 200);
        let other_parsed: UserConfig = serde_json::from_str(&other.body).expect("json");
        assert!(other_parsed.featured_agents.is_empty());
        assert!(!other_parsed.seen_find_agent);

        let bad = user_config(&agents, Some("../escape"));
        assert_eq!(bad.status, 400);
    }

    #[test]
    fn auto_favorites_primary_agent_only_on_fresh_single_agent_install() {
        let agents = scratch("fresh-primary");

        // Before onboarding (0 agents): empty, does not lock config file.
        let before = user_config(&agents, None);
        let before_parsed: UserConfig = serde_json::from_str(&before.body).expect("json");
        assert!(before_parsed.featured_agents.is_empty());

        // Onboarding creates adi-agent (now the ONLY agent in the app).
        assert_eq!(
            save_agent(
                &agents,
                br#"{"name":"adi-agent","backend":"harness:adi"}"#,
                None,
            )
            .status,
            200
        );

        // First read auto-stars adi-agent with seen_find_agent = false.
        let after = user_config(&agents, None);
        let after_parsed: UserConfig = serde_json::from_str(&after.body).expect("json");
        assert_eq!(after_parsed.featured_agents, vec!["adi-agent"]);
        assert!(!after_parsed.seen_find_agent);

        // Explicit unstarring persists and is NOT overwritten on subsequent reads.
        assert_eq!(
            save_user_config(
                agents.config(),
                br#"{"featured_agents":[],"featured_users":[],"seen_find_agent":true}"#,
                None,
            )
            .status,
            200
        );
        let unstarred = user_config(&agents, None);
        let unstarred_parsed: UserConfig = serde_json::from_str(&unstarred.body).expect("json");
        assert!(unstarred_parsed.featured_agents.is_empty());
        assert!(unstarred_parsed.seen_find_agent);

        // Once a second agent exists, a brand-new user does NOT get auto-starred.
        assert_eq!(
            save_agent(
                &agents,
                br#"{"name":"code-reviewer","backend":"harness:adi"}"#,
                None,
            )
            .status,
            200
        );
        let second_user = user_config(&agents, Some("alice"));
        let second_parsed: UserConfig = serde_json::from_str(&second_user.body).expect("json");
        assert!(second_parsed.featured_agents.is_empty());
        assert!(!second_parsed.seen_find_agent);
    }
}
