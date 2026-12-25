//! `GET /api/user/me/config` & `PUT|POST /api/user/me/config` — per-user client configuration
//! stored on disk under `user-config/<scope>.json`, isolated per mesh user scope (or `local` for
//! direct callers on this machine).

use std::collections::HashSet;

use adi_agents::Agents;
use adi_config::{Config, Module};
use adi_events::Events;
use adi_events::diagnostics::{Diagnostic, Level, complain};
use serde::Serialize;
use serde::de::DeserializeOwned;
use sha2::{Digest, Sha256};

use super::meta::ADI_AGENT_NAME;
use super::response::{Response, error, ok_json};
use crate::types::{ChatFolder, UserConfig};

const MODULE_NAME: &str = "user-config";
const LOCAL_SCOPE: &str = "local";
const MAX_CHAT_FOLDERS: usize = 24;
const MAX_FOLDER_ID_LEN: usize = 64;
const MAX_FOLDER_NAME_LEN: usize = 32;
const ALLOWED_FOLDER_TYPES: &[&str] = &["agents", "rooms", "users", "pinned", "threads"];

fn config_file(scope: Option<&str>) -> Option<String> {
    let raw = scope
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(LOCAL_SCOPE);
    raw.bytes()
        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-' | b'_'))
        .then(|| format!("{raw}.json"))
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

/// What `name` in `module`, a JSON file that belongs to one user, holds; `None` when there is no
/// such file.
///
/// One that is there but does not parse is an error. Taken for a missing file, it would be answered
/// as the settings of somebody new, and the page would save those over what is left of it. An empty
/// one, which is what losing power can leave, has nothing left to save over and counts as missing.
pub(super) fn read_user_file<T: DeserializeOwned>(
    config: &Config,
    module: &str,
    name: &str,
) -> Result<Option<T>, String> {
    let module = config.module(module);
    let path = module.raw_path(name);
    let raw = module
        .read_raw(name)
        .map_err(|e| format!("{}: {e}", path.display()))?;
    raw.filter(|raw| !raw.is_empty())
        .map(|raw| serde_json::from_slice(&raw))
        .transpose()
        .map_err(|e| {
            format!(
                "{} is damaged ({e}). Repair it, or move it away to start over.",
                path.display()
            )
        })
}

/// Replace what `name` in `module` holds with `value`. Of any number of saves at once the last one
/// wins, whole.
///
/// If the file there does not parse, a copy of it is kept beside the new one: it may be all that is
/// left of what the user had saved.
pub(super) fn save_user_file<T: Serialize + DeserializeOwned>(
    config: &Config,
    module: &str,
    name: &str,
    value: &T,
) -> Result<(), String> {
    let module = config.module(module);
    let json = serde_json::to_vec_pretty(value).map_err(|e| e.to_string())?;
    keep_damaged::<T>(config, &module, name)
        .and_then(|()| module.write_raw(name, &json))
        .map_err(|e| format!("{}: {e}", module.raw_path(name).display()))
}

fn keep_damaged<T: DeserializeOwned>(
    config: &Config,
    module: &Module,
    name: &str,
) -> adi_config::Result<()> {
    let Some(raw) = module.read_raw(name)?.filter(|raw| !raw.is_empty()) else {
        return Ok(());
    };
    let Err(damage) = serde_json::from_slice::<T>(&raw) else {
        return Ok(());
    };
    // Named after what is in it, so that of several saves that find it only one keeps it. Not
    // `.json`, because every file with that ending is listed as some user's.
    let hash = Sha256::digest(&raw);
    let copy = format!(
        "{name}.damaged-{:02x}{:02x}{:02x}{:02x}",
        hash[0], hash[1], hash[2], hash[3]
    );
    if module.create_raw(&copy, &raw)? {
        let reported = Events::with_config(config.clone()).report(&Diagnostic {
            level: Level::Warning,
            source: "adi-app".into(),
            area: "User settings".into(),
            message: format!(
                "{} is damaged ({damage}). A save is replacing it; what was in it is kept in {}.",
                module.raw_path(name).display(),
                module.raw_path(&copy).display()
            ),
            context: serde_json::Value::Null,
            event_key: None,
        });
        if let Err(e) = reported {
            complain(&format!("could not store a warning about {copy}: {e}"));
        }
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
    let Some(name) = config_file(scope) else {
        return error(400, "invalid user scope");
    };
    match read_user_file(agents.config(), MODULE_NAME, &name) {
        Ok(Some(cfg)) => ok_json(&normalize(cfg)),
        Ok(None) => ok_json(&first_config(agents, &name)),
        Err(e) => error(500, &format!("could not read user config: {e}")),
    }
}

/// What a user who has no config file yet starts with.
fn first_config(agents: &Agents, name: &str) -> UserConfig {
    if !is_fresh_primary_agent_only(agents) {
        return UserConfig::default();
    }
    let initial = UserConfig {
        featured_agents: vec![ADI_AGENT_NAME.to_string()],
        featured_users: Vec::new(),
        seen_find_agent: false,
        chat_folders: Vec::new(),
    };
    // Best-effort persist so later unstarring or adding agents keeps the user's state. Created
    // rather than written: the user may have saved one since the caller found none. An empty file is
    // left alone, because creating would wait for somebody to fill it.
    let module = agents.config().module(MODULE_NAME);
    if !module.raw_path(name).exists()
        && let Ok(json) = serde_json::to_vec_pretty(&initial)
    {
        let _ = module.create_raw(name, &json);
    }
    // The page builds its next save on this answer, so it has to be what is on disk by now.
    match read_user_file(agents.config(), MODULE_NAME, name) {
        Ok(Some(saved)) => normalize(saved),
        _ => initial,
    }
}

/// `PUT|POST /api/user/me/config` — replaces this user's saved config and returns the stored copy.
#[must_use]
pub fn save_user_config(config: &Config, body: &[u8], scope: Option<&str>) -> Response {
    let Some(name) = config_file(scope) else {
        return error(400, "invalid user scope");
    };
    let incoming: UserConfig = match serde_json::from_slice(body) {
        Ok(cfg) => cfg,
        Err(e) => return error(400, &format!("invalid user config: {e}")),
    };
    let normalized = normalize(incoming);
    if let Err(e) = save_user_file(config, MODULE_NAME, &name, &normalized) {
        return error(500, &format!("could not save user config: {e}"));
    }
    ok_json(&normalized)
}

#[cfg(test)]
mod tests {
    use std::path::PathBuf;

    use adi_events::diagnostics::Query;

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

    /// Two tabs, or a tab and an agent.
    #[test]
    fn saves_of_one_config_at_once_all_succeed_and_only_whole_ones_are_read() {
        let dir = tempfile::tempdir().expect("tempdir");
        let agents = Agents::with_config(Config::with_root(dir.path()));
        // Each of a length of its own, so that any mix of two shows.
        let configs: Vec<UserConfig> = (1..=8)
            .map(|n| UserConfig {
                featured_agents: (0..n * 50).map(|i| format!("agent-{n}-{i}")).collect(),
                ..UserConfig::default()
            })
            .collect();
        let save = |cfg: &UserConfig| {
            let body = serde_json::to_vec(cfg).expect("json");
            let saved = save_user_config(agents.config(), &body, None);
            assert_eq!(saved.status, 200, "{}", saved.body);
        };
        save(&configs[0]);

        std::thread::scope(|scope| {
            let writers: Vec<_> = configs
                .iter()
                .map(|cfg| scope.spawn(|| (0..100).for_each(|_| save(cfg))))
                .collect();
            while writers.iter().any(|writer| !writer.is_finished()) {
                let read = user_config(&agents, None);
                assert_eq!(read.status, 200, "{}", read.body);
                let read: UserConfig = serde_json::from_str(&read.body).expect("json");
                assert!(
                    configs.contains(&read),
                    "read {} agents that are not one whole save",
                    read.featured_agents.len()
                );
            }
        });
    }

    #[test]
    fn a_damaged_config_is_an_error_and_the_save_that_replaces_it_keeps_it() {
        let dir = tempfile::tempdir().expect("tempdir");
        let agents = Agents::with_config(Config::with_root(dir.path()));
        let save = |body: &[u8]| {
            let saved = save_user_config(agents.config(), body, None);
            assert_eq!(saved.status, 200, "{}", saved.body);
        };
        save(br#"{"featured_agents":["designer"],"featured_users":["alice"]}"#);
        let folder = dir.path().join("user-config");
        let path = folder.join("local.json");
        let whole = std::fs::read(&path).expect("read");
        let cut_off = &whole[..whole.len() - 10];
        std::fs::write(&path, cut_off).expect("cut it off");

        let read = user_config(&agents, None);
        assert_eq!(read.status, 500, "{}", read.body);
        assert!(read.body.contains("local.json"), "{}", read.body);
        assert_eq!(std::fs::read(&path).expect("read"), cut_off);

        // Only the first of these finds something to keep. The second replaces a whole file and the
        // third an empty one.
        save(br#"{"featured_agents":["reviewer"]}"#);
        save(br#"{"featured_agents":["editor"]}"#);
        std::fs::write(&path, b"").expect("empty it");
        let read: UserConfig =
            serde_json::from_str(&user_config(&agents, None).body).expect("json");
        assert_eq!(read, UserConfig::default());
        save(br#"{"featured_agents":["writer"]}"#);
        let read: UserConfig =
            serde_json::from_str(&user_config(&agents, None).body).expect("json");
        assert_eq!(read.featured_agents, ["writer"]);
        let kept: Vec<PathBuf> = std::fs::read_dir(&folder)
            .expect("read dir")
            .map(|entry| entry.expect("entry").path())
            .filter(|other| *other != path)
            .collect();
        assert_eq!(kept.len(), 1, "{kept:?}");
        assert_eq!(std::fs::read(&kept[0]).expect("read"), cut_off);
        let logged = Events::with_config(agents.config().clone())
            .diagnostics(&Query::default())
            .expect("log");
        assert_eq!(logged.len(), 1, "{logged:?}");
        let message = &logged[0].diagnostic.message;
        assert!(
            message.contains(&kept[0].display().to_string()),
            "{message}"
        );
    }

    /// The read has found no file, and the save lands before it stores what a new user starts with.
    /// Told those defaults, the page would build its next save on them.
    #[test]
    fn a_first_read_does_not_undo_a_save_that_overtakes_it() {
        let dir = tempfile::tempdir().expect("tempdir");
        let agents = Agents::with_config(Config::with_root(dir.path()));
        let only_agent = br#"{"name":"adi-agent","backend":"harness:adi"}"#;
        assert_eq!(save_agent(&agents, only_agent, None).status, 200);

        let body = br#"{"featured_agents":["designer"]}"#;
        let saved = save_user_config(agents.config(), body, None);
        assert_eq!(saved.status, 200, "{}", saved.body);
        let first = first_config(&agents, "local.json");
        assert_eq!(first.featured_agents, ["designer"]);
        let read: UserConfig =
            serde_json::from_str(&user_config(&agents, None).body).expect("json");
        assert_eq!(read.featured_agents, ["designer"]);
    }
}
