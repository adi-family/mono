//! `GET /api/user/me/config` & `PUT|POST /api/user/me/config` — per-user client configuration
//! stored on disk under `user-config/<scope>.json`, isolated per mesh user scope (or `local` for
//! direct callers on this machine).

use std::collections::HashSet;
use std::path::{Path, PathBuf};

use adi_agents::Agents;
use adi_config::Config;

use super::meta::ADI_AGENT_NAME;
use super::response::{Response, error, ok_json};
use crate::types::{ChatFolder, UserConfig};

const LOCAL_SCOPE: &str = "local";
const MAX_CHAT_FOLDERS: usize = 24;
const MAX_FOLDER_ID_LEN: usize = 64;
const MAX_FOLDER_NAME_LEN: usize = 32;
const ALLOWED_FOLDER_TYPES: &[&str] = &["agents", "rooms", "users", "pinned", "threads"];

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

fn valid_folder_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= MAX_FOLDER_ID_LEN
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
}

fn normalize_icon(icon: Option<String>) -> Option<String> {
    icon.and_then(|raw| {
        let trimmed = raw.trim().to_ascii_lowercase();
        if trimmed.is_empty()
            || trimmed.len() > 24
            || !trimmed
                .bytes()
                .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
        {
            None
        } else {
            Some(trimmed)
        }
    })
}

fn normalize_folders(folders: Vec<ChatFolder>) -> Vec<ChatFolder> {
    let mut seen_ids = HashSet::new();
    let mut out = Vec::new();
    for folder in folders {
        if out.len() >= MAX_CHAT_FOLDERS {
            break;
        }
        let id = folder.id.trim().to_string();
        if !valid_folder_id(&id) || !seen_ids.insert(id.clone()) {
            continue;
        }
        let name: String = folder
            .name
            .trim()
            .chars()
            .take(MAX_FOLDER_NAME_LEN)
            .collect();
        if name.is_empty() {
            continue;
        }
        let include_types = normalize_list(folder.include_types)
            .into_iter()
            .map(|t| t.to_ascii_lowercase())
            .filter(|t| ALLOWED_FOLDER_TYPES.contains(&t.as_str()))
            .collect();
        let include_sources = normalize_list(folder.include_sources);
        let include_projects = normalize_list(folder.include_projects);
        let exclude_items = normalize_list(folder.exclude_items);
        let exclude_set: HashSet<&str> = exclude_items.iter().map(String::as_str).collect();
        let include_items = normalize_list(folder.include_items)
            .into_iter()
            .filter(|item| !exclude_set.contains(item.as_str()))
            .collect();
        let order = normalize_list(folder.order);
        out.push(ChatFolder {
            id,
            name,
            icon: normalize_icon(folder.icon),
            include_types,
            include_sources,
            include_projects,
            include_items,
            exclude_items,
            order,
        });
    }
    out
}

fn normalize(mut cfg: UserConfig) -> UserConfig {
    cfg.featured_agents = normalize_list(cfg.featured_agents);
    cfg.featured_users = normalize_list(cfg.featured_users);
    cfg.chat_folders = normalize_folders(cfg.chat_folders);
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
                    chat_folders: Vec::new(),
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
        assert!(second_parsed.chat_folders.is_empty());
    }

    #[test]
    fn chat_folders_normalize_dedup_validate_and_roundtrip() {
        let agents = scratch("chat-folders");
        let cfg = agents.config();

        let saved = save_user_config(
            cfg,
            br#"{
                "featured_agents": ["adi-agent"],
                "featured_users": [],
                "seen_find_agent": true,
                "chat_folders": [
                    {
                        "id": "work",
                        "name": "  Work  ",
                        "icon": "Briefcase",
                        "include_types": ["agents", "rooms", "unknown-kind", "agents"],
                        "include_sources": ["local", "hetzner", "local"],
                        "include_projects": ["adi-family"],
                        "include_items": ["agent:adi-agent", "custom:r1", "agent:adi-agent"],
                        "exclude_items": ["custom:r1", "agent:noisy"],
                        "order": ["custom:r2", "custom:r2"]
                    },
                    {
                        "id": "work",
                        "name": "Duplicate Id Ignored"
                    },
                    {
                        "id": "../bad-id",
                        "name": "Invalid Id Ignored"
                    },
                    {
                        "id": "empty-name",
                        "name": "   "
                    },
                    {
                        "id": "people",
                        "name": "People",
                        "icon": "bad icon!",
                        "include_types": ["users", "rooms"]
                    }
                ]
            }"#,
            None,
        );
        assert_eq!(saved.status, 200);
        let parsed: UserConfig = serde_json::from_str(&saved.body).expect("json");
        assert_eq!(parsed.chat_folders.len(), 2);

        let work = &parsed.chat_folders[0];
        assert_eq!(work.id, "work");
        assert_eq!(work.name, "Work");
        assert_eq!(work.icon.as_deref(), Some("briefcase"));
        assert_eq!(work.include_types, vec!["agents", "rooms"]);
        assert_eq!(work.include_sources, vec!["local", "hetzner"]);
        assert_eq!(work.include_projects, vec!["adi-family"]);
        // Excluded item is pruned from include_items so include/exclude stay consistent.
        assert_eq!(work.include_items, vec!["agent:adi-agent"]);
        assert_eq!(work.exclude_items, vec!["custom:r1", "agent:noisy"]);
        assert_eq!(work.order, vec!["custom:r2"]);

        let people = &parsed.chat_folders[1];
        assert_eq!(people.id, "people");
        assert_eq!(people.icon, None);
        assert_eq!(people.include_types, vec!["users", "rooms"]);

        // Read back from disk confirms round-trip persistence.
        let reloaded = user_config(&agents, None);
        assert_eq!(reloaded.status, 200);
        let reloaded_parsed: UserConfig = serde_json::from_str(&reloaded.body).expect("json");
        assert_eq!(reloaded_parsed.chat_folders, parsed.chat_folders);
    }
}
