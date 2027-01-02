//! Per-viewer chat read cursors and unread message counts (`GET /api/chats/unread`,
//! `POST /api/chats/read`, `POST /api/chats/read-all`).
//!
//! State is stored per server viewer (`"local"` for the machine owner, or the authenticated mesh
//! peer `petname`) under `<config>/chat-reads/<viewer>.json`, so marking a chat read never
//! mutates room files or disturbs other participants.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::{Mutex, OnceLock};
use std::time::{SystemTime, UNIX_EPOCH};

use adi_agents::Agents;
use adi_agents::store::SessionStore;
use adi_config::Config;
use serde::{Deserialize, Serialize};

use super::agents::FleetSender;
use super::custom_chats::{
    custom_chat_sender_allowed, list_custom_chat_rooms, load_custom_chat_room, valid_custom_chat_id,
};
use super::response::{FromBody, Response, error, ok_json};
use super::siblings::{
    caller_has_local_sibling, canonical_sibling_viewer_id, sibling_human_callers,
    sibling_member_ids,
};
use super::user_config::{read_user_file, save_user_file};
use crate::types::{
    ChatUnreadState, CustomChatParticipantKind, CustomChatRoom, MarkAllChatsReadRequest,
    MarkChatReadRequest,
};

const MODULE_NAME: &str = "chat-reads";
const MAX_ROOM_CURSORS: usize = 500;
const MAX_CONVERSATION_CURSORS: usize = 1000;

/// Stored read position for one custom chat room or agent conversation.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ChatReadCursor {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub message_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub seq: Option<usize>,
    #[serde(default)]
    pub read_at: u64,
}

/// Per-viewer persisted read state (`chat-reads/<viewer>.json`).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ChatReadState {
    #[serde(default)]
    pub initialized: bool,
    #[serde(default)]
    pub conversations_read_before: u64,
    #[serde(default)]
    pub rooms_read_before: u64,
    #[serde(default)]
    pub rooms: BTreeMap<String, ChatReadCursor>,
    #[serde(default)]
    pub conversations: BTreeMap<String, ChatReadCursor>,
}

impl FromBody for MarkChatReadRequest {
    const EXPECTED: &'static str = "expected { room_id } or { agent, run_id }";
}

impl FromBody for MarkAllChatsReadRequest {
    const EXPECTED: &'static str = "expected { scope? }";
}

fn reads_lock() -> &'static Mutex<()> {
    static LOCK: OnceLock<Mutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| Mutex::new(()))
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| u64::try_from(d.as_millis()).unwrap_or(u64::MAX))
}

fn valid_viewer_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 64
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-' | b'_'))
}

fn state_file(viewer_id: &str) -> Option<String> {
    let normalized = viewer_id.trim();
    valid_viewer_id(normalized).then(|| format!("{normalized}.json"))
}

fn prune_cursors(map: &mut BTreeMap<String, ChatReadCursor>, max_len: usize) {
    if map.len() <= max_len {
        return;
    }
    let mut entries: Vec<(String, u64)> = map
        .iter()
        .map(|(key, cursor)| (key.clone(), cursor.read_at))
        .collect();
    entries.sort_by(|a, b| a.1.cmp(&b.1).then_with(|| a.0.cmp(&b.0)));
    let drop_count = map.len() - max_len;
    for (key, _) in entries.into_iter().take(drop_count) {
        map.remove(&key);
    }
}

/// Load a viewer's persisted chat read state (defaults cleanly when absent).
pub fn load_chat_read_state(config: &Config, viewer_id: &str) -> Result<ChatReadState, String> {
    let _guard = reads_lock().lock().unwrap_or_else(|e| e.into_inner());
    load_state_unlocked(config, viewer_id)
}

fn load_state_unlocked(config: &Config, viewer_id: &str) -> Result<ChatReadState, String> {
    let Some(file) = state_file(viewer_id) else {
        return Err("invalid viewer id".to_string());
    };
    Ok(read_user_file(config, MODULE_NAME, &file)?.unwrap_or_default())
}

fn save_state_unlocked(
    config: &Config,
    viewer_id: &str,
    state: &mut ChatReadState,
) -> Result<(), String> {
    let Some(file) = state_file(viewer_id) else {
        return Err("invalid viewer id".to_string());
    };
    prune_cursors(&mut state.rooms, MAX_ROOM_CURSORS);
    prune_cursors(&mut state.conversations, MAX_CONVERSATION_CURSORS);
    save_user_file(config, MODULE_NAME, &file, state)
}

/// Conversation read-state key `"<agent>:<run_id>"`.
#[must_use]
pub fn chat_conversation_key(agent: &str, run_id: &str) -> String {
    format!("{agent}:{run_id}")
}

/// Compute unread messages in `room` for `viewer_id` against `state`.
///
/// Messages authored by `viewer_id` never count as unread, and sending a message implicitly marks
/// everything at or before that message as read.
#[must_use]
pub fn unread_messages_in_room(
    room: &CustomChatRoom,
    viewer_id: &str,
    state: &ChatReadState,
) -> usize {
    unread_messages_in_room_for_ids(room, &[viewer_id.to_string()], state)
}

/// Compute unread messages in `room` for any confirmed sibling viewer id in `viewer_ids`.
#[must_use]
pub fn unread_messages_in_room_for_ids(
    room: &CustomChatRoom,
    viewer_ids: &[String],
    state: &ChatReadState,
) -> usize {
    if room.messages.is_empty() {
        return 0;
    }

    let is_own = |msg: &crate::types::CustomChatMessage| {
        msg.sender_kind == CustomChatParticipantKind::User
            && viewer_ids
                .iter()
                .any(|vid| msg.sender_id.eq_ignore_ascii_case(vid))
    };

    let own_idx = room.messages.iter().rposition(is_own);
    let cursor = state.rooms.get(&room.id);
    let cursor_idx = cursor.and_then(|c| {
        c.message_id
            .as_deref()
            .and_then(|mid| room.messages.iter().position(|m| m.id == mid))
    });

    let mut unread = 0usize;
    for (idx, msg) in room.messages.iter().enumerate() {
        if is_own(msg) {
            continue;
        }
        if own_idx.is_some_and(|last_own| idx <= last_own) {
            continue;
        }
        if cursor_idx.is_some_and(|read_idx| idx <= read_idx) {
            continue;
        }
        if cursor.is_some_and(|c| cursor_idx.is_none() && c.read_at > 0 && msg.at <= c.read_at) {
            continue;
        }
        if state.rooms_read_before > 0 && msg.at <= state.rooms_read_before {
            continue;
        }
        unread += 1;
    }
    unread
}

/// Advance `viewer_id`'s read cursor for `room_id` to `(message_id, read_at)` without ever moving
/// it backwards.
pub fn record_custom_chat_read(
    config: &Config,
    viewer_id: &str,
    room_id: &str,
    message_id: Option<String>,
    read_at: u64,
) -> Result<(), String> {
    if !valid_custom_chat_id(room_id) {
        return Err("invalid custom chat id".to_string());
    }
    let _guard = reads_lock().lock().unwrap_or_else(|e| e.into_inner());
    let mut state = load_state_unlocked(config, viewer_id)?;
    let entry = state.rooms.entry(room_id.to_string()).or_default();
    if read_at >= entry.read_at {
        entry.read_at = read_at;
        if message_id.is_some() {
            entry.message_id = message_id;
        }
    } else if entry.message_id.is_none() && message_id.is_some() {
        entry.message_id = message_id;
    }
    save_state_unlocked(config, viewer_id, &mut state)
}

fn compute_unread_state(
    store: &Agents,
    sender: Option<FleetSender<'_>>,
    viewer_ids: &[String],
    state: &ChatReadState,
) -> Result<ChatUnreadState, String> {
    let config = store.config();
    let mut rooms = BTreeMap::new();
    let mut linked_room_sessions: HashSet<(String, String)> = HashSet::new();
    for room in list_custom_chat_rooms(config)? {
        for link in &room.agent_links {
            if link.source.is_none() {
                linked_room_sessions.insert((link.agent.to_ascii_lowercase(), link.run_id.clone()));
            }
        }
        if room.hidden || !custom_chat_sender_allowed(config, &room, sender) {
            continue;
        }
        let count = unread_messages_in_room_for_ids(&room, viewer_ids, state);
        if count > 0 {
            rooms.insert(room.id, count);
        }
    }

    let acl = super::acl::resolve_caller_acl(config, sender);
    let owned_callers = sibling_human_callers(config, sender);
    let callers: Vec<adi_agents::launcher::HumanCaller<'_>> =
        owned_callers.iter().map(|c| c.as_borrowed()).collect();
    let includes_local = caller_has_local_sibling(config, sender);
    let sessions = SessionStore::new(config.module("sessions").dir());
    let assistant_turns = sessions.assistant_turns_after(state.conversations_read_before);

    let mut by_conversation: HashMap<(String, String), Vec<(usize, u64)>> = HashMap::new();
    for (agent, session, seq, at, launched_by) in assistant_turns {
        if linked_room_sessions.contains(&(agent.to_ascii_lowercase(), session.clone())) {
            continue;
        }
        if !acl.can(adi_acl::perm::AGENTS_READ, Some(&agent)) {
            continue;
        }
        // Only count unread replies for sessions owned by the requesting viewer or a confirmed
        // sibling. Legacy unattributed sessions (`""`) belong to the local owner (and its
        // confirmed siblings).
        let owned = if launched_by.is_empty() {
            includes_local
        } else {
            adi_agents::launcher::matches_any_human_caller(&launched_by, &callers)
        };
        if !owned {
            continue;
        }
        by_conversation
            .entry((agent, session))
            .or_default()
            .push((seq, at));
    }

    let mut conversations = BTreeMap::new();
    for ((agent, session), turns) in by_conversation {
        let last_user_seq = sessions.last_user_seq(&agent, &session);
        let key = chat_conversation_key(&agent, &session);
        let cursor = state.conversations.get(&key);
        let mut unread = 0usize;
        for (seq, at) in turns {
            if last_user_seq.is_some_and(|u| seq <= u) {
                continue;
            }
            if state.conversations_read_before > 0 && at <= state.conversations_read_before {
                continue;
            }
            if let Some(c) = cursor {
                let covered_by_seq = c
                    .seq
                    .is_some_and(|read_seq| seq <= read_seq && (c.read_at == 0 || at <= c.read_at));
                let covered_by_time = c.seq.is_none() && c.read_at > 0 && at <= c.read_at;
                if covered_by_seq || covered_by_time {
                    continue;
                }
            }
            unread += 1;
        }
        if unread > 0 {
            conversations.insert(key, unread);
        }
    }

    let total = rooms.values().sum::<usize>() + conversations.values().sum::<usize>();
    Ok(ChatUnreadState {
        initialized: state.initialized,
        rooms,
        conversations,
        total,
        server_now: now_ms(),
    })
}

/// `GET /api/chats/unread` — return per-viewer unread counts across custom chats and agent
/// conversations (shared across confirmed sibling accounts).
#[must_use]
pub fn chats_unread(store: &Agents, sender: Option<FleetSender<'_>>) -> Response {
    let config = store.config();
    let viewer_id = canonical_sibling_viewer_id(config, sender);
    let viewer_ids = sibling_member_ids(config, sender);
    let state = match load_chat_read_state(config, &viewer_id) {
        Ok(state) => state,
        Err(e) => return error(500, &e),
    };
    match compute_unread_state(store, sender, &viewer_ids, &state) {
        Ok(unread) => ok_json(&unread),
        Err(e) => error(500, &e),
    }
}

/// `POST /api/chats/read` — mark one custom chat room or one agent conversation read for the
/// requesting viewer (shared across confirmed sibling accounts).
#[must_use]
pub fn chats_mark_read(store: &Agents, body: &[u8], sender: Option<FleetSender<'_>>) -> Response {
    let req = require!(body, MarkChatReadRequest);
    let config = store.config();
    let viewer_id = canonical_sibling_viewer_id(config, sender);
    let viewer_ids = sibling_member_ids(config, sender);
    let now = now_ms();

    if let Some(raw_room_id) = req
        .room_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        if !valid_custom_chat_id(raw_room_id) {
            return error(400, "invalid custom chat id");
        }
        let room = match load_custom_chat_room(config, raw_room_id) {
            Ok(Some(room)) => room,
            Ok(None) => return error(404, &format!("custom chat “{raw_room_id}” not found")),
            Err(e) => return error(500, &e),
        };
        if !custom_chat_sender_allowed(config, &room, sender) {
            return error(403, "you are not a participant in this custom chat");
        }
        let requested_id = req
            .message_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let matched = requested_id
            .and_then(|mid| room.messages.iter().find(|m| m.id == mid))
            .or_else(|| room.messages.last());
        let message_id = matched
            .map(|m| m.id.clone())
            .or_else(|| requested_id.map(ToString::to_string));
        let read_at = req
            .read_at
            .filter(|&ts| ts > 0)
            .or_else(|| matched.map(|m| m.at))
            .unwrap_or(now);

        let state = {
            let _guard = reads_lock().lock().unwrap_or_else(|e| e.into_inner());
            let mut state = match load_state_unlocked(config, &viewer_id) {
                Ok(state) => state,
                Err(e) => return error(500, &e),
            };
            let entry = state.rooms.entry(room.id.clone()).or_default();
            let current_idx = entry
                .message_id
                .as_deref()
                .and_then(|mid| room.messages.iter().position(|m| m.id == mid));
            let next_idx = message_id
                .as_deref()
                .and_then(|mid| room.messages.iter().position(|m| m.id == mid));
            let should_advance = match (current_idx, next_idx) {
                (Some(cur), Some(nxt)) => nxt >= cur,
                (None, Some(_)) => true,
                _ => read_at >= entry.read_at,
            };
            if should_advance {
                entry.message_id = message_id;
                entry.read_at = entry.read_at.max(read_at);
            }
            if let Err(e) = save_state_unlocked(config, &viewer_id, &mut state) {
                return error(500, &e);
            }
            state
        };

        return match compute_unread_state(store, sender, &viewer_ids, &state) {
            Ok(unread) => ok_json(&unread),
            Err(e) => error(500, &e),
        };
    }

    let agent = req
        .agent
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let run_id = req
        .run_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let (Some(agent), Some(run_id)) = (agent, run_id) else {
        return error(400, "expected { room_id } or { agent, run_id }");
    };

    let acl = super::acl::resolve_caller_acl(config, sender);
    if !acl.can(adi_acl::perm::AGENTS_READ, Some(agent)) {
        return error(403, "forbidden");
    }

    let sessions = SessionStore::new(config.module("sessions").dir());
    let latest = sessions.latest_turn_cursor(agent, run_id);
    let seq = req.seq.or_else(|| latest.map(|(s, _)| s));
    let read_at = req
        .read_at
        .filter(|&ts| ts > 0)
        .or_else(|| latest.map(|(_, at)| at).filter(|&ts| ts > 0))
        .unwrap_or(now);

    let key = chat_conversation_key(agent, run_id);
    let state = {
        let _guard = reads_lock().lock().unwrap_or_else(|e| e.into_inner());
        let mut state = match load_state_unlocked(config, &viewer_id) {
            Ok(state) => state,
            Err(e) => return error(500, &e),
        };
        let entry = state.conversations.entry(key).or_default();
        let advance = match (entry.seq, seq) {
            (Some(cur), Some(nxt)) => {
                nxt > cur || (nxt == cur && read_at >= entry.read_at) || read_at > entry.read_at
            }
            (None, Some(_)) => true,
            _ => read_at >= entry.read_at,
        };
        if advance {
            entry.seq = seq;
            entry.read_at = read_at;
        }
        if let Err(e) = save_state_unlocked(config, &viewer_id, &mut state) {
            return error(500, &e);
        }
        state
    };

    match compute_unread_state(store, sender, &viewer_ids, &state) {
        Ok(unread) => ok_json(&unread),
        Err(e) => error(500, &e),
    }
}

/// `POST /api/chats/read-all` — mark all chats read or initialize the conversation baseline.
#[must_use]
pub fn chats_mark_all_read(
    store: &Agents,
    body: &[u8],
    sender: Option<FleetSender<'_>>,
) -> Response {
    let req: MarkAllChatsReadRequest = if body.is_empty() {
        MarkAllChatsReadRequest::default()
    } else {
        require!(body, MarkAllChatsReadRequest)
    };
    let scope = req
        .scope
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("all");
    if !matches!(
        scope,
        "all" | "rooms" | "conversations" | "init_conversations"
    ) {
        return error(
            400,
            "scope must be one of: all, rooms, conversations, init_conversations",
        );
    }

    let config = store.config();
    let viewer_id = canonical_sibling_viewer_id(config, sender);
    let viewer_ids = sibling_member_ids(config, sender);
    let now = now_ms();

    let state = {
        let _guard = reads_lock().lock().unwrap_or_else(|e| e.into_inner());
        let mut state = match load_state_unlocked(config, &viewer_id) {
            Ok(state) => state,
            Err(e) => return error(500, &e),
        };
        match scope {
            "init_conversations" => {
                if !state.initialized {
                    state.initialized = true;
                    state.conversations_read_before = state.conversations_read_before.max(now);
                    if let Err(e) = save_state_unlocked(config, &viewer_id, &mut state) {
                        return error(500, &e);
                    }
                }
            }
            "conversations" => {
                state.initialized = true;
                state.conversations_read_before = state.conversations_read_before.max(now);
                if let Err(e) = save_state_unlocked(config, &viewer_id, &mut state) {
                    return error(500, &e);
                }
            }
            "rooms" => {
                state.rooms_read_before = state.rooms_read_before.max(now);
                if let Ok(rooms) = list_custom_chat_rooms(config) {
                    for room in rooms {
                        if !custom_chat_sender_allowed(config, &room, sender) {
                            continue;
                        }
                        if let Some(last) = room.messages.last() {
                            let entry = state.rooms.entry(room.id).or_default();
                            entry.message_id = Some(last.id.clone());
                            entry.read_at = entry.read_at.max(last.at).max(now);
                        }
                    }
                }
                if let Err(e) = save_state_unlocked(config, &viewer_id, &mut state) {
                    return error(500, &e);
                }
            }
            _ => {
                // "all"
                state.initialized = true;
                state.conversations_read_before = state.conversations_read_before.max(now);
                state.rooms_read_before = state.rooms_read_before.max(now);
                if let Ok(rooms) = list_custom_chat_rooms(config) {
                    for room in rooms {
                        if !custom_chat_sender_allowed(config, &room, sender) {
                            continue;
                        }
                        if let Some(last) = room.messages.last() {
                            let entry = state.rooms.entry(room.id).or_default();
                            entry.message_id = Some(last.id.clone());
                            entry.read_at = entry.read_at.max(last.at).max(now);
                        }
                    }
                }
                if let Err(e) = save_state_unlocked(config, &viewer_id, &mut state) {
                    return error(500, &e);
                }
            }
        }
        state
    };

    match compute_unread_state(store, sender, &viewer_ids, &state) {
        Ok(unread) => ok_json(&unread),
        Err(e) => error(500, &e),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::handlers::custom_chats::save_custom_chat_room;
    use crate::types::{CustomChatMessage, CustomChatParticipant};
    use adi_agents::Backend;
    use adi_agents::store::Turn;

    fn temp_agents(tag: &str) -> Agents {
        let root = std::env::temp_dir().join(format!(
            "adi-chat-reads-{tag}-{}-{:?}",
            std::process::id(),
            std::thread::current().id()
        ));
        let _ = std::fs::remove_dir_all(&root);
        Agents::with_config(adi_config::Config::with_root(root))
    }

    fn msg(
        id: &str,
        kind: CustomChatParticipantKind,
        sender_id: &str,
        at: u64,
    ) -> CustomChatMessage {
        CustomChatMessage {
            id: id.to_string(),
            sender_kind: kind,
            sender_id: sender_id.to_string(),
            sender_label: sender_id.to_string(),
            sender_source: None,
            text: format!("msg {id}"),
            at,
            run_id: None,
            reply_to: None,
            edited_at: None,
            attachments: Vec::new(),
            reactions: Vec::new(),
        }
    }

    #[test]
    fn custom_chat_unread_counts_other_senders_and_clears_on_read() {
        let store = temp_agents("rooms");
        let room = CustomChatRoom {
            id: "cc-room-1".to_string(),
            title: "Team".to_string(),
            participants: vec![CustomChatParticipant {
                kind: CustomChatParticipantKind::User,
                id: "alice".to_string(),
                label: "Alice".to_string(),
                source: None,
            }],
            messages: vec![
                msg("m1", CustomChatParticipantKind::User, "local", 1000),
                msg("m2", CustomChatParticipantKind::User, "alice", 2000),
                msg("m3", CustomChatParticipantKind::Agent, "bot", 3000),
            ],
            agent_links: Vec::new(),
            hidden: false,
            escalation_id: None,
            created_at: 1000,
            updated_at: 3000,
        };
        save_custom_chat_room(store.config(), &room).expect("save room");

        let resp = chats_unread(&store, None);
        assert_eq!(resp.status, 200);
        let state: ChatUnreadState = serde_json::from_str(&resp.body).expect("json");
        assert_eq!(state.rooms.get("cc-room-1"), Some(&2));
        assert_eq!(state.total, 2);

        // Marking m2 read leaves only m3 unread.
        let mark_m2 = chats_mark_read(
            &store,
            br#"{"room_id":"cc-room-1","message_id":"m2","read_at":2000}"#,
            None,
        );
        assert_eq!(mark_m2.status, 200);
        let after_m2: ChatUnreadState = serde_json::from_str(&mark_m2.body).expect("json");
        assert_eq!(after_m2.rooms.get("cc-room-1"), Some(&1));

        // Marking latest read clears the room completely.
        let mark_latest = chats_mark_read(&store, br#"{"room_id":"cc-room-1"}"#, None);
        assert_eq!(mark_latest.status, 200);
        let after_latest: ChatUnreadState = serde_json::from_str(&mark_latest.body).expect("json");
        assert_eq!(after_latest.rooms.get("cc-room-1"), None);
        assert_eq!(after_latest.total, 0);
    }

    fn turn(role: &str, text: &str, at: u64) -> Turn {
        Turn {
            role: role.to_string(),
            text: text.to_string(),
            at,
            pending: false,
            queued: false,
            mode: adi_agents::store::QueueMode::Regular,
            images: Vec::new(),
            steps: Vec::new(),
            metrics: None,
            markers: Vec::new(),
            reactions: Vec::new(),
        }
    }

    #[test]
    fn agent_conversation_unread_tracks_assistant_turns_after_user_and_cursor() {
        let store = temp_agents("convs");
        let sessions = SessionStore::new(store.config().module("sessions").dir());
        let record = sessions
            .create("coder", Backend::from("claude"), "/tmp", "hello")
            .expect("create session");
        sessions
            .append_turn("coder", &record.id, turn("user", "hello", 1000))
            .expect("t0");
        sessions
            .append_turn("coder", &record.id, turn("assistant", "hi there", 2000))
            .expect("t1");
        sessions
            .append_turn("coder", &record.id, turn("assistant", "follow up", 3000))
            .expect("t2");

        let key = chat_conversation_key("coder", &record.id);
        let resp = chats_unread(&store, None);
        assert_eq!(resp.status, 200);
        let unread: ChatUnreadState = serde_json::from_str(&resp.body).expect("json");
        assert_eq!(unread.conversations.get(&key), Some(&2));
        assert_eq!(unread.total, 2);

        // Mark read up to seq 1 -> only seq 2 remains unread.
        let body = serde_json::to_vec(&MarkChatReadRequest {
            agent: Some("coder".to_string()),
            run_id: Some(record.id.clone()),
            seq: Some(1),
            read_at: Some(2000),
            ..Default::default()
        })
        .unwrap();
        let after_one: ChatUnreadState =
            serde_json::from_str(&chats_mark_read(&store, &body, None).body).unwrap();
        assert_eq!(after_one.conversations.get(&key), Some(&1));

        // Sending a new user turn implicitly marks prior assistant turns read.
        sessions
            .append_turn("coder", &record.id, turn("user", "thanks", 4000))
            .expect("t3");
        let after_reply: ChatUnreadState =
            serde_json::from_str(&chats_unread(&store, None).body).unwrap();
        assert_eq!(after_reply.conversations.get(&key), None);
        assert_eq!(after_reply.total, 0);

        // A new assistant reply after the user turn becomes 1 unread.
        sessions
            .append_turn(
                "coder",
                &record.id,
                turn("assistant", "you're welcome", 5000),
            )
            .expect("t4");
        let after_new: ChatUnreadState =
            serde_json::from_str(&chats_unread(&store, None).body).unwrap();
        assert_eq!(after_new.conversations.get(&key), Some(&1));

        // Mark all read clears it.
        let cleared: ChatUnreadState =
            serde_json::from_str(&chats_mark_all_read(&store, br#"{"scope":"all"}"#, None).body)
                .unwrap();
        assert!(cleared.initialized);
        assert_eq!(cleared.total, 0);
    }

    #[test]
    fn init_conversations_is_idempotent_and_leaves_custom_chats_unread() {
        let store = temp_agents("init");
        let sessions = SessionStore::new(store.config().module("sessions").dir());
        let record = sessions
            .create("coder", Backend::from("claude"), "/tmp", "old")
            .expect("create session");
        sessions
            .append_turn("coder", &record.id, turn("user", "old", 1000))
            .expect("t0");
        sessions
            .append_turn("coder", &record.id, turn("assistant", "old reply", 2000))
            .expect("t1");

        let room = CustomChatRoom {
            id: "cc-dm".to_string(),
            title: "Alice".to_string(),
            participants: vec![CustomChatParticipant {
                kind: CustomChatParticipantKind::User,
                id: "alice".to_string(),
                label: "Alice".to_string(),
                source: None,
            }],
            messages: vec![msg("m1", CustomChatParticipantKind::User, "alice", 2000)],
            agent_links: Vec::new(),
            hidden: false,
            escalation_id: None,
            created_at: 2000,
            updated_at: 2000,
        };
        save_custom_chat_room(store.config(), &room).expect("save room");

        let init: ChatUnreadState = serde_json::from_str(
            &chats_mark_all_read(&store, br#"{"scope":"init_conversations"}"#, None).body,
        )
        .unwrap();
        assert!(init.initialized);
        assert!(init.conversations.is_empty());
        assert_eq!(init.rooms.get("cc-dm"), Some(&1));

        // New assistant turn after init shows up as unread; calling init_conversations again does not clear it.
        sessions
            .append_turn(
                "coder",
                &record.id,
                turn("assistant", "fresh reply", now_ms() + 10_000),
            )
            .expect("t2");

        let after_second_init: ChatUnreadState = serde_json::from_str(
            &chats_mark_all_read(&store, br#"{"scope":"init_conversations"}"#, None).body,
        )
        .unwrap();
        assert_eq!(
            after_second_init
                .conversations
                .get(&chat_conversation_key("coder", &record.id)),
            Some(&1)
        );
    }

    #[test]
    fn excludes_agent_spawned_automation_and_custom_chat_linked_sessions() {
        let store = temp_agents("excluded-sessions");
        let sessions = SessionStore::new(store.config().module("sessions").dir());

        let human = sessions
            .create_as(
                "coder",
                Backend::from("claude"),
                None,
                "/tmp",
                "hi",
                "human",
            )
            .expect("human session");
        sessions
            .append_turn("coder", &human.id, turn("assistant", "human reply", 2000))
            .expect("human reply");

        let spawned = sessions
            .create_as(
                "tochka-prod-read",
                Backend::from("claude"),
                None,
                "/tmp",
                "check bank",
                "agent:ihor-base",
            )
            .expect("agent-spawned session");
        sessions
            .append_turn(
                "tochka-prod-read",
                &spawned.id,
                turn("assistant", "bank report", 2100),
            )
            .expect("spawned reply");

        let automated = sessions
            .create_as(
                "cron-worker",
                Backend::from("claude"),
                None,
                "/tmp",
                "nightly",
                "automation",
            )
            .expect("automation session");
        sessions
            .append_turn(
                "cron-worker",
                &automated.id,
                turn("assistant", "done", 2200),
            )
            .expect("automation reply");

        let linked = sessions
            .create_as(
                "coder",
                Backend::from("claude"),
                None,
                "/tmp",
                "room prompt",
                "human",
            )
            .expect("room-linked session");
        sessions
            .append_turn("coder", &linked.id, turn("assistant", "room reply", 2300))
            .expect("linked reply");

        let room = CustomChatRoom {
            id: "cc-linked".to_string(),
            title: "Group".to_string(),
            participants: vec![CustomChatParticipant {
                kind: CustomChatParticipantKind::Agent,
                id: "coder".to_string(),
                label: "Coder".to_string(),
                source: None,
            }],
            messages: vec![msg("m1", CustomChatParticipantKind::Agent, "coder", 2300)],
            agent_links: vec![crate::types::CustomChatAgentLink {
                agent: "coder".to_string(),
                source: None,
                run_id: linked.id.clone(),
                synced_turn_seq: 1,
                last_prompted_msg_idx: 0,
            }],
            hidden: false,
            escalation_id: None,
            created_at: 1000,
            updated_at: 2300,
        };
        save_custom_chat_room(store.config(), &room).expect("save room");

        let unread: ChatUnreadState =
            serde_json::from_str(&chats_unread(&store, None).body).expect("json");
        assert_eq!(unread.rooms.get("cc-linked"), Some(&1));
        assert_eq!(
            unread
                .conversations
                .get(&chat_conversation_key("coder", &human.id)),
            Some(&1)
        );
        assert_eq!(
            unread
                .conversations
                .get(&chat_conversation_key("tochka-prod-read", &spawned.id)),
            None
        );
        assert_eq!(
            unread
                .conversations
                .get(&chat_conversation_key("cron-worker", &automated.id)),
            None
        );
        assert_eq!(
            unread
                .conversations
                .get(&chat_conversation_key("coder", &linked.id)),
            None
        );
        assert_eq!(unread.total, 2);

        // Marking the room read leaves only the standalone human conversation unread.
        let after_room_read: ChatUnreadState = serde_json::from_str(
            &chats_mark_read(&store, br#"{"room_id":"cc-linked"}"#, None).body,
        )
        .expect("json");
        assert!(after_room_read.rooms.is_empty());
        assert_eq!(after_room_read.conversations.len(), 1);
        assert_eq!(after_room_read.total, 1);
    }

    #[test]
    fn excludes_other_peers_human_sessions_even_with_shared_username() {
        let store = temp_agents("shared-user-peers");
        let sessions = SessionStore::new(store.config().module("sessions").dir());

        let ihor_run = sessions
            .create_as(
                "ihor-base",
                Backend::from("claude"),
                None,
                "/tmp",
                "my task",
                "human:adi@igors-macbook-pro",
            )
            .expect("ihor session");
        sessions
            .append_turn(
                "ihor-base",
                &ihor_run.id,
                turn("assistant", "ihor reply", 2000),
            )
            .expect("ihor reply");

        let slava_run = sessions
            .create_as(
                "slava-base",
                Backend::from("claude"),
                None,
                "/tmp",
                "slava task",
                "human:adi@teremec",
            )
            .expect("slava session");
        sessions
            .append_turn(
                "slava-base",
                &slava_run.id,
                turn("assistant", "slava reply", 2100),
            )
            .expect("slava reply");

        let local_run = sessions
            .create_as(
                "local-agent",
                Backend::from("claude"),
                None,
                "/tmp",
                "local task",
                "human",
            )
            .expect("local session");
        sessions
            .append_turn(
                "local-agent",
                &local_run.id,
                turn("assistant", "local reply", 2200),
            )
            .expect("local reply");

        let ihor = FleetSender {
            petname: "igors-macbook-pro",
            nickname: "igors-macbook-pro",
            user: "adi",
        };
        let slava = FleetSender {
            petname: "teremec",
            nickname: "teremec",
            user: "adi",
        };

        let ihor_unread: ChatUnreadState =
            serde_json::from_str(&chats_unread(&store, Some(ihor)).body).expect("ihor json");
        assert_eq!(
            ihor_unread
                .conversations
                .get(&chat_conversation_key("ihor-base", &ihor_run.id)),
            Some(&1)
        );
        assert_eq!(
            ihor_unread
                .conversations
                .get(&chat_conversation_key("slava-base", &slava_run.id)),
            None
        );
        assert_eq!(
            ihor_unread
                .conversations
                .get(&chat_conversation_key("local-agent", &local_run.id)),
            None
        );
        assert_eq!(ihor_unread.total, 1);

        let slava_unread: ChatUnreadState =
            serde_json::from_str(&chats_unread(&store, Some(slava)).body).expect("slava json");
        assert_eq!(
            slava_unread
                .conversations
                .get(&chat_conversation_key("slava-base", &slava_run.id)),
            Some(&1)
        );
        assert_eq!(
            slava_unread
                .conversations
                .get(&chat_conversation_key("ihor-base", &ihor_run.id)),
            None
        );
        assert_eq!(slava_unread.total, 1);

        let local_unread: ChatUnreadState =
            serde_json::from_str(&chats_unread(&store, None).body).expect("local json");
        assert_eq!(
            local_unread
                .conversations
                .get(&chat_conversation_key("local-agent", &local_run.id)),
            Some(&1)
        );
        assert_eq!(
            local_unread
                .conversations
                .get(&chat_conversation_key("slava-base", &slava_run.id)),
            None
        );
        assert_eq!(local_unread.total, 1);
    }
}
