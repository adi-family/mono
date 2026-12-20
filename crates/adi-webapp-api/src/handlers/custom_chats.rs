//! Custom chat rooms (`GET /api/custom-chats`, `GET /api/custom-chats/get`,
//! `POST /api/custom-chats/create`, `message`, `update`, `delete`).
//!
//! Rooms are persisted as atomic JSON files under `<config>/custom-chats/<id>.json`.
//! Any mix of local agents, remote paired-node agents, and paired fleet users can participate:
//! - Multiple agents: an agent responds only when explicitly `@mentioned` (e.g. `@agent` or
//!   `@node:agent`) or `@all`.
//! - Single agent: that sole agent responds to every human message automatically.
//! - Zero agents (user-only / DM room): messages persist without launching any agent.

use std::collections::HashSet;
use std::path::PathBuf;
use std::sync::{Mutex, OnceLock};
use std::time::{SystemTime, UNIX_EPOCH};

use adi_agents::{Agents, Marker};
use adi_config::Config;

use super::agents::FleetSender;
use super::response::{FromBody, Response, error, ok_json};
use crate::types::{
    AgentTurn, CreateCustomChat, CustomChatAgentLink, CustomChatMessage, CustomChatParticipant,
    CustomChatParticipantKind, CustomChatRef, CustomChatRoom, CustomChatRoomView,
    CustomChatSummary, CustomChatsState, SendCustomChatMessage, UpdateCustomChat,
};

const MODULE_NAME: &str = "custom-chats";
const MAX_ID_LEN: usize = 64;
const MAX_CONTEXT_MESSAGES: usize = 20;
/// Maximum consecutive agent-authored messages allowed to auto-trigger other agents before a
/// human message is required to continue (prevents infinite ping-pong loops).
pub const MAX_AGENT_RELAY_HOPS: usize = 6;

fn room_lock() -> &'static Mutex<()> {
    static LOCK: OnceLock<Mutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| Mutex::new(()))
}

#[must_use]
pub fn custom_chat_now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| u64::try_from(d.as_millis()).unwrap_or(u64::MAX))
        .unwrap_or(0)
}

#[must_use]
pub fn valid_custom_chat_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= MAX_ID_LEN
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
}

fn rooms_dir(config: &Config) -> PathBuf {
    config.module(MODULE_NAME).dir().to_path_buf()
}

impl FromBody for CreateCustomChat {
    const EXPECTED: &'static str = "expected { participants, title? }";
}

impl FromBody for SendCustomChatMessage {
    const EXPECTED: &'static str = "expected { id, text, sender_label? }";
}

impl FromBody for UpdateCustomChat {
    const EXPECTED: &'static str = "expected { id, title?, participants? }";
}

impl FromBody for CustomChatRef {
    const EXPECTED: &'static str = "expected { id }";
}

fn room_path(config: &Config, id: &str) -> Option<PathBuf> {
    valid_custom_chat_id(id).then(|| rooms_dir(config).join(format!("{id}.json")))
}

/// Stable identifier for an agent in `running_agents`: `"<node>:<agent>"` for remote agents,
/// `"<agent>"` for local agents.
#[must_use]
pub fn custom_chat_agent_key(agent: &str, source: Option<&str>) -> String {
    match source.map(str::trim).filter(|s| !s.is_empty()) {
        Some(node) => format!("{node}:{agent}"),
        None => agent.to_string(),
    }
}

/// Load a custom chat room from disk.
pub fn load_custom_chat_room(config: &Config, id: &str) -> Result<Option<CustomChatRoom>, String> {
    let _guard = room_lock().lock().unwrap_or_else(|e| e.into_inner());
    load_room_unlocked(config, id)
}

fn load_room_unlocked(config: &Config, id: &str) -> Result<Option<CustomChatRoom>, String> {
    let Some(path) = room_path(config, id) else {
        return Err("invalid custom chat id".to_string());
    };
    match std::fs::read_to_string(&path) {
        Ok(raw) => serde_json::from_str::<CustomChatRoom>(&raw)
            .map(Some)
            .map_err(|e| format!("corrupt custom chat room {id}: {e}")),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(format!("could not read custom chat room {id}: {e}")),
    }
}

/// List all persisted custom chat rooms from disk.
pub fn list_custom_chat_rooms(config: &Config) -> Result<Vec<CustomChatRoom>, String> {
    let _guard = room_lock().lock().unwrap_or_else(|e| e.into_inner());
    let dir = rooms_dir(config);
    let entries = match std::fs::read_dir(&dir) {
        Ok(entries) => entries,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(e) => return Err(format!("could not list custom chats: {e}")),
    };
    let mut rooms = Vec::new();
    for entry in entries.flatten() {
        let path = entry.path();
        if path.extension().and_then(|e| e.to_str()) != Some("json") {
            continue;
        }
        let Ok(raw) = std::fs::read_to_string(&path) else {
            continue;
        };
        let Ok(room) = serde_json::from_str::<CustomChatRoom>(&raw) else {
            continue;
        };
        rooms.push(room);
    }
    Ok(rooms)
}

/// Atomically persist a custom chat room to disk.
pub fn save_custom_chat_room(config: &Config, room: &CustomChatRoom) -> Result<(), String> {
    let _guard = room_lock().lock().unwrap_or_else(|e| e.into_inner());
    save_room_unlocked(config, room)
}

fn save_room_unlocked(config: &Config, room: &CustomChatRoom) -> Result<(), String> {
    let Some(path) = room_path(config, &room.id) else {
        return Err("invalid custom chat id".to_string());
    };
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)
            .map_err(|e| format!("could not create custom chats dir: {e}"))?;
    }
    let json = serde_json::to_string_pretty(room)
        .map_err(|e| format!("could not encode custom chat room: {e}"))?;
    let tmp = path.with_extension("json.tmp");
    std::fs::write(&tmp, &json)
        .and_then(|()| std::fs::rename(&tmp, &path))
        .map_err(|e| {
            let _ = std::fs::remove_file(&tmp);
            format!("could not save custom chat room: {e}")
        })
}

fn normalize_participants(participants: Vec<CustomChatParticipant>) -> Vec<CustomChatParticipant> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for p in participants {
        let id = p.id.trim().to_string();
        if id.is_empty() {
            continue;
        }
        let source = p
            .source
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());
        let key = (p.kind, id.to_ascii_lowercase(), source.clone());
        if !seen.insert(key) {
            continue;
        }
        let label = {
            let trimmed = p.label.trim();
            if trimmed.is_empty() {
                id.clone()
            } else {
                trimmed.to_string()
            }
        };
        out.push(CustomChatParticipant {
            kind: p.kind,
            id,
            label,
            source,
        });
    }
    out
}

fn default_room_title(participants: &[CustomChatParticipant]) -> String {
    if participants.is_empty() {
        return "Custom chat".to_string();
    }
    let names: Vec<&str> = participants
        .iter()
        .take(4)
        .map(|p| {
            let l = p.label.trim();
            if l.is_empty() { p.id.as_str() } else { l }
        })
        .collect();
    if participants.len() > 4 {
        format!("{} +{}", names.join(", "), participants.len() - 4)
    } else {
        names.join(", ")
    }
}

/// Mask `[[adi:...]]` and `![[adi:...]]` spans so `@node` targets inside ADI refs never trigger
/// `@mention` routing.
fn mask_adi_refs(text: &str) -> String {
    let bytes = text.as_bytes();
    let mut out = String::with_capacity(text.len());
    let mut i = 0;
    while i < bytes.len() {
        let starts_ref = text[i..].starts_with("![[adi:") || text[i..].starts_with("[[adi:");
        if starts_ref && let Some(rel_end) = text[i..].find("]]") {
            let end = i + rel_end + 2;
            for _ in i..end {
                out.push(' ');
            }
            i = end;
            continue;
        }
        let ch = text[i..].chars().next().unwrap_or(' ');
        out.push(ch);
        i += ch.len_utf8();
    }
    out
}

/// Extract `@handle` mentions from user message text (supporting `@agent` and `@node:agent`,
/// while ignoring `[[adi:...]]` spans and emails).
fn extract_mentions(text: &str) -> Vec<String> {
    let masked = mask_adi_refs(text);
    let chars: Vec<char> = masked.chars().collect();
    let mut mentions = Vec::new();
    let mut i = 0;
    while i < chars.len() {
        if chars[i] == '@' {
            let boundary_ok = i == 0
                || !(chars[i - 1].is_ascii_alphanumeric()
                    || matches!(chars[i - 1], '_' | '-' | '@' | '.' | ':'));
            if boundary_ok {
                let mut j = i + 1;
                while j < chars.len()
                    && (chars[j].is_ascii_alphanumeric()
                        || matches!(chars[j], '_' | '-' | '.' | ':'))
                {
                    j += 1;
                }
                if j > i + 1 {
                    let token: String = chars[i + 1..j].iter().collect();
                    let trimmed = token.trim_end_matches(['.', ':']);
                    if !trimmed.is_empty() {
                        mentions.push(trimmed.to_string());
                    }
                }
                i = j;
                continue;
            }
        }
        i += 1;
    }
    mentions
}

fn participant_matches_mention(agent: &CustomChatParticipant, mention_lower: &str) -> bool {
    if let Some((node_part, id_part)) = mention_lower.split_once(':') {
        return agent
            .source
            .as_deref()
            .is_some_and(|s| s.eq_ignore_ascii_case(node_part))
            && (agent.id.eq_ignore_ascii_case(id_part)
                || agent.label.eq_ignore_ascii_case(id_part));
    }
    agent.id.eq_ignore_ascii_case(mention_lower) || agent.label.eq_ignore_ascii_case(mention_lower)
}

/// Count trailing agent-authored messages since the last human message in `room`.
#[must_use]
pub fn consecutive_agent_messages(room: &CustomChatRoom) -> usize {
    room.messages
        .iter()
        .rev()
        .take_while(|msg| msg.sender_kind == CustomChatParticipantKind::Agent)
        .count()
}

fn same_agent(participant: &CustomChatParticipant, excluded: Option<(&str, Option<&str>)>) -> bool {
    let Some((ex_id, ex_source)) = excluded else {
        return false;
    };
    participant.id.eq_ignore_ascii_case(ex_id)
        && match (participant.source.as_deref(), ex_source) {
            (Some(a), Some(b)) => a.eq_ignore_ascii_case(b),
            (None, None) => true,
            _ => false,
        }
}

/// Find participating agents **explicitly** tagged via `@handle`, `@node:handle`, or `@all`.
/// Never falls back to the sole-agent auto-reply rule, and excludes `exclude_agent` (so an agent
/// never triggers itself).
#[must_use]
pub fn select_explicitly_mentioned_agents(
    participants: &[CustomChatParticipant],
    text: &str,
    exclude_agent: Option<(&str, Option<&str>)>,
) -> Vec<CustomChatParticipant> {
    let agents: Vec<&CustomChatParticipant> = participants
        .iter()
        .filter(|p| p.kind == CustomChatParticipantKind::Agent && !same_agent(p, exclude_agent))
        .collect();
    if agents.is_empty() {
        return Vec::new();
    }

    let mentions = extract_mentions(text);
    if mentions.iter().any(|m| m.eq_ignore_ascii_case("all")) {
        return agents.into_iter().cloned().collect();
    }

    let mut matched = Vec::new();
    let mut seen = HashSet::new();
    for mention in &mentions {
        let lower = mention.to_ascii_lowercase();
        for agent in &agents {
            let key =
                custom_chat_agent_key(&agent.id, agent.source.as_deref()).to_ascii_lowercase();
            if participant_matches_mention(agent, &lower) && seen.insert(key) {
                matched.push((*agent).clone());
            }
        }
    }
    matched
}

/// Decide which participating agents should respond to a human message in a custom chat room:
/// - `@all` triggers every participating agent (across all machines).
/// - Explicit `@<node>:<agent>` or `@<agent>` triggers only matching participating agents.
/// - No explicit mention + exactly 1 participating agent -> triggers that sole agent.
/// - Otherwise (0 agents, or 2+ agents without a mention) -> no agent is triggered.
#[must_use]
pub fn select_triggered_agents(
    participants: &[CustomChatParticipant],
    text: &str,
) -> Vec<CustomChatParticipant> {
    let explicit = select_explicitly_mentioned_agents(participants, text, None);
    if !explicit.is_empty() {
        return explicit;
    }

    let agents: Vec<&CustomChatParticipant> = participants
        .iter()
        .filter(|p| p.kind == CustomChatParticipantKind::Agent)
        .collect();
    if agents.len() == 1 {
        return vec![agents[0].clone()];
    }

    Vec::new()
}

#[must_use]
pub fn custom_chat_sender_info(
    sender: Option<FleetSender<'_>>,
    override_label: Option<&str>,
) -> (String, String) {
    let custom = override_label.map(str::trim).filter(|s| !s.is_empty());
    match sender {
        Some(s) => {
            let id = s.petname.trim().to_string();
            let label = custom
                .map(ToString::to_string)
                .or_else(|| {
                    let nick = s.nickname.trim();
                    (!nick.is_empty()).then(|| nick.to_string())
                })
                .unwrap_or_else(|| id.clone());
            (id, label)
        }
        None => ("local".to_string(), custom.unwrap_or("You").to_string()),
    }
}

#[must_use]
pub fn custom_chat_sender_markers(sender: Option<FleetSender<'_>>) -> Vec<Marker> {
    match sender.filter(|s| !s.nickname.is_empty()) {
        Some(s) => vec![Marker::From {
            node: s.nickname.to_string(),
            user: s.user.to_string(),
        }],
        None => Vec::new(),
    }
}

/// Append a human message to `room` and advance `room.updated_at`.
pub fn append_custom_chat_human_message(
    room: &mut CustomChatRoom,
    sender: Option<FleetSender<'_>>,
    override_label: Option<&str>,
    text: &str,
) {
    let (sender_id, sender_label) = custom_chat_sender_info(sender, override_label);
    let at = custom_chat_now_ms();
    room.messages.push(CustomChatMessage {
        id: format!("msg-{}", uuid::Uuid::new_v4().simple()),
        sender_kind: CustomChatParticipantKind::User,
        sender_id,
        sender_label,
        sender_source: None,
        text: text.to_string(),
        at,
        run_id: None,
    });
    room.updated_at = at;
}

fn agent_label_for(room: &CustomChatRoom, agent: &str, source: Option<&str>) -> String {
    room.participants
        .iter()
        .find(|p| {
            p.kind == CustomChatParticipantKind::Agent
                && p.id == agent
                && p.source.as_deref() == source
        })
        .map(|p| p.label.clone())
        .filter(|l| !l.trim().is_empty())
        .unwrap_or_else(|| agent.to_string())
}

/// Apply completed assistant turns from a remote `AgentPeek` snapshot onto `room` for `link_idx`.
/// Returns `true` if `room` changed (new message appended or `synced_turn_seq` advanced).
pub fn apply_custom_chat_remote_turns(
    room: &mut CustomChatRoom,
    link_idx: usize,
    turns: &[AgentTurn],
) -> bool {
    let Some(link) = room.agent_links.get(link_idx) else {
        return false;
    };
    let agent = link.agent.clone();
    let source = link.source.clone();
    let run_id = link.run_id.clone();
    let mut synced_seq = link.synced_turn_seq;
    let agent_label = agent_label_for(room, &agent, source.as_deref());

    // Older servers omit `seq` (all zeroes); fall back to the vector position in that case.
    let implicit_seq = turns.len() > 1 && turns.iter().all(|t| t.seq == 0);
    let mut mutated = false;

    for (idx, turn) in turns.iter().enumerate() {
        let seq = if implicit_seq { idx } else { turn.seq };
        if seq < synced_seq {
            continue;
        }
        if turn.pending || turn.queued {
            break;
        }
        synced_seq = seq + 1;
        mutated = true;
        if turn.role == "assistant" {
            let body = turn.text.trim();
            if !body.is_empty() {
                let at = if turn.at > 0 {
                    turn.at
                } else {
                    custom_chat_now_ms()
                };
                room.messages.push(CustomChatMessage {
                    id: format!("msg-{}", uuid::Uuid::new_v4().simple()),
                    sender_kind: CustomChatParticipantKind::Agent,
                    sender_id: agent.clone(),
                    sender_label: agent_label.clone(),
                    sender_source: source.clone(),
                    text: body.to_string(),
                    at,
                    run_id: Some(run_id.clone()),
                });
                if at > room.updated_at {
                    room.updated_at = at;
                }
            }
        }
    }

    if let Some(link) = room.agent_links.get_mut(link_idx) {
        link.synced_turn_seq = synced_seq;
    }
    mutated
}

/// Pull newly completed assistant turns from each **local** (`source == None`) linked agent run
/// into `room.messages`, and return `(mutated, running_local_agent_keys)`.
pub fn sync_local_room_agent_turns(
    store: &Agents,
    room: &mut CustomChatRoom,
) -> (bool, Vec<String>) {
    let mut mutated = false;
    let mut running_agents = Vec::new();

    for idx in 0..room.agent_links.len() {
        if room.agent_links[idx].source.is_some() {
            continue;
        }
        let agent_name = room.agent_links[idx].agent.clone();
        let run_id = room.agent_links[idx].run_id.clone();
        let mut synced_seq = room.agent_links[idx].synced_turn_seq;

        let Ok(Some(agent)) = store.get(&agent_name) else {
            continue;
        };
        let peek = store.peek_run(&agent, &run_id);
        if peek.running {
            running_agents.push(custom_chat_agent_key(&agent_name, None));
        }

        let agent_label = agent_label_for(room, &agent_name, None);
        let turns = store.transcript(&agent, &run_id);
        for (seq, turn) in turns.into_iter().enumerate() {
            if seq < synced_seq {
                continue;
            }
            if turn.pending || turn.queued {
                break;
            }
            synced_seq = seq + 1;
            mutated = true;
            if turn.role == "assistant" {
                let raw_text = if turn.markers.is_empty() {
                    adi_agents::marker::split(&turn.text).1.to_string()
                } else {
                    turn.text
                };
                let body = raw_text.trim();
                if !body.is_empty() {
                    let at = if turn.at > 0 {
                        turn.at
                    } else {
                        custom_chat_now_ms()
                    };
                    room.messages.push(CustomChatMessage {
                        id: format!("msg-{}", uuid::Uuid::new_v4().simple()),
                        sender_kind: CustomChatParticipantKind::Agent,
                        sender_id: agent_name.clone(),
                        sender_label: agent_label.clone(),
                        sender_source: None,
                        text: body.to_string(),
                        at,
                        run_id: Some(run_id.clone()),
                    });
                    if at > room.updated_at {
                        room.updated_at = at;
                    }
                }
            }
        }
        room.agent_links[idx].synced_turn_seq = synced_seq;
    }

    (mutated, running_agents)
}

#[must_use]
pub fn build_custom_chat_prompt(
    room: &CustomChatRoom,
    agent_name: &str,
    agent_source: Option<&str>,
    start_idx: usize,
    is_first: bool,
) -> String {
    let participants_line = room
        .participants
        .iter()
        .map(|p| match p.kind {
            CustomChatParticipantKind::Agent => {
                let handle = custom_chat_agent_key(&p.id, p.source.as_deref());
                format!("@{handle} (agent)")
            }
            CustomChatParticipantKind::User => format!("{} (user)", p.label),
        })
        .collect::<Vec<_>>()
        .join(", ");

    let total = room.messages.len();
    let window_start = if start_idx >= total {
        total.saturating_sub(1)
    } else if total - start_idx > MAX_CONTEXT_MESSAGES {
        total - MAX_CONTEXT_MESSAGES
    } else {
        start_idx
    };

    let self_handle = custom_chat_agent_key(agent_name, agent_source);
    let mut lines = Vec::new();
    lines.push(format!(
        "[Custom Chat: \"{}\" | id: {} | Participants: {}]",
        room.title, room.id, participants_line
    ));
    if is_first {
        lines.push(format!(
            "You are @{self_handle} participating in this shared custom chat room. Reply concisely and directly to the room. You can tag another participating agent with @handle (or @all) to ask them to respond."
        ));
    }
    lines.push(String::new());

    for msg in &room.messages[window_start..] {
        let prefix = match msg.sender_kind {
            CustomChatParticipantKind::Agent => {
                format!(
                    "@{}",
                    custom_chat_agent_key(&msg.sender_id, msg.sender_source.as_deref())
                )
            }
            CustomChatParticipantKind::User => msg.sender_label.clone(),
        };
        lines.push(format!("{prefix}: {}", msg.text));
    }

    lines.join("\n")
}

/// Dispatch a message to a **local** (`source == None`) agent in `room`.
pub fn dispatch_local_custom_chat_agent(
    store: &Agents,
    room: &mut CustomChatRoom,
    agent_name: &str,
    markers: &[Marker],
) -> Result<(), String> {
    let existing_idx = room
        .agent_links
        .iter()
        .position(|link| link.agent == agent_name && link.source.is_none());

    if let Some(idx) = existing_idx {
        let run_id = room.agent_links[idx].run_id.clone();
        let start_idx = room.agent_links[idx].last_prompted_msg_idx;
        let prompt = build_custom_chat_prompt(room, agent_name, None, start_idx, false);
        if store
            .reply_as(
                agent_name,
                &run_id,
                &prompt,
                &[],
                markers,
                adi_agents::store::QueueMode::Regular,
            )
            .is_ok()
        {
            room.agent_links[idx].last_prompted_msg_idx = room.messages.len();
            return Ok(());
        }
    }

    let prompt = build_custom_chat_prompt(room, agent_name, None, 0, true);
    let launch = store
        .launch_async(
            agent_name,
            &prompt,
            &adi_agents::LaunchOptions {
                launched_by: Some(adi_agents::launcher::HUMAN),
                markers,
                ..adi_agents::LaunchOptions::default()
            },
        )
        .map_err(|e| format!("could not launch @{agent_name}: {e}"))?;

    let run_id = match launch {
        adi_agents::Launch::Process { run_id, .. } => run_id,
        adi_agents::Launch::Pty { .. } => String::new(),
    };
    if !run_id.is_empty() {
        let link = CustomChatAgentLink {
            agent: agent_name.to_string(),
            source: None,
            run_id,
            synced_turn_seq: 0,
            last_prompted_msg_idx: room.messages.len(),
        };
        if let Some(idx) = existing_idx {
            room.agent_links[idx] = link;
        } else {
            room.agent_links.push(link);
        }
    }
    Ok(())
}

#[must_use]
pub fn custom_chat_summary_of(
    room: &CustomChatRoom,
    running_agents: Vec<String>,
) -> CustomChatSummary {
    CustomChatSummary {
        id: room.id.clone(),
        title: room.title.clone(),
        participants: room.participants.clone(),
        message_count: room.messages.len(),
        last_message: room.messages.last().cloned(),
        running_agents,
        hidden: room.hidden,
        created_at: room.created_at,
        updated_at: room.updated_at,
    }
}

/// `GET /api/custom-chats` — list all custom chat rooms ordered by most recently updated (local-only sync).
#[must_use]
pub fn custom_chats_list(store: &Agents) -> Response {
    let mut rooms = match list_custom_chat_rooms(store.config()) {
        Ok(rooms) => rooms,
        Err(e) => return error(500, &e),
    };
    let mut summaries = Vec::with_capacity(rooms.len());
    for room in &mut rooms {
        let (mutated, running_agents) = sync_local_room_agent_turns(store, room);
        if mutated {
            let _ = save_custom_chat_room(store.config(), room);
        }
        summaries.push(custom_chat_summary_of(room, running_agents));
    }
    summaries.sort_by(|a, b| {
        b.updated_at
            .cmp(&a.updated_at)
            .then_with(|| b.created_at.cmp(&a.created_at))
            .then_with(|| a.id.cmp(&b.id))
    });
    ok_json(&CustomChatsState { rooms: summaries })
}

/// `GET /api/custom-chats/get?id=<room_id>` — fetch one custom chat room (local-only sync).
#[must_use]
pub fn custom_chat_get(store: &Agents, id: &str) -> Response {
    let id = id.trim();
    if !valid_custom_chat_id(id) {
        return error(400, "invalid custom chat id");
    }
    let mut room = match load_custom_chat_room(store.config(), id) {
        Ok(Some(room)) => room,
        Ok(None) => return error(404, &format!("custom chat “{id}” not found")),
        Err(e) => return error(500, &e),
    };
    let (mutated, running_agents) = sync_local_room_agent_turns(store, &mut room);
    if mutated {
        let _ = save_custom_chat_room(store.config(), &room);
    }
    ok_json(&CustomChatRoomView {
        room,
        running_agents,
    })
}

/// `POST /api/custom-chats/create` — create a new custom chat room with any mix of agents & users.
#[must_use]
pub fn custom_chat_create(store: &Agents, body: &[u8]) -> Response {
    let req = require!(body, CreateCustomChat);
    let participants = normalize_participants(req.participants);
    if participants.is_empty() {
        return error(400, "select at least one agent or user");
    }
    let title = {
        let trimmed = req.title.trim();
        if trimmed.is_empty() {
            default_room_title(&participants)
        } else {
            trimmed.to_string()
        }
    };
    let now = custom_chat_now_ms();
    let room = CustomChatRoom {
        id: format!("cc-{}", uuid::Uuid::new_v4().simple()),
        title,
        participants,
        messages: Vec::new(),
        agent_links: Vec::new(),
        hidden: false,
        created_at: now,
        updated_at: now,
    };

    if let Err(e) = save_custom_chat_room(store.config(), &room) {
        return error(500, &e);
    }
    ok_json(&CustomChatRoomView {
        room,
        running_agents: Vec::new(),
    })
}

/// `POST /api/custom-chats/message` — local-only fallback handler (for unit tests and direct calls).
#[must_use]
pub fn custom_chat_message(
    store: &Agents,
    body: &[u8],
    sender: Option<FleetSender<'_>>,
) -> Response {
    let req = require!(body, SendCustomChatMessage);
    let id = req.id.trim();
    if !valid_custom_chat_id(id) {
        return error(400, "invalid custom chat id");
    }
    let text = req.text.trim();
    if text.is_empty() {
        return error(400, "message text is required");
    }

    let mut room = match load_custom_chat_room(store.config(), id) {
        Ok(Some(room)) => room,
        Ok(None) => return error(404, &format!("custom chat “{id}” not found")),
        Err(e) => return error(500, &e),
    };

    let (_, mut running_agents) = sync_local_room_agent_turns(store, &mut room);

    let (sender_id, sender_label) = custom_chat_sender_info(sender, req.sender_label.as_deref());
    let at = custom_chat_now_ms();
    room.messages.push(CustomChatMessage {
        id: format!("msg-{}", uuid::Uuid::new_v4().simple()),
        sender_kind: CustomChatParticipantKind::User,
        sender_id,
        sender_label,
        sender_source: None,
        text: text.to_string(),
        at,
        run_id: None,
    });
    room.updated_at = at;

    let triggered = select_triggered_agents(&room.participants, text);
    let markers = custom_chat_sender_markers(sender);
    let mut dispatch_errors = Vec::new();
    for participant in triggered {
        if participant.source.is_some() {
            dispatch_errors.push(format!(
                "remote agent @{} requires the async multimachine host",
                custom_chat_agent_key(&participant.id, participant.source.as_deref())
            ));
            continue;
        }
        match dispatch_local_custom_chat_agent(store, &mut room, &participant.id, &markers) {
            Ok(()) => {
                let key = custom_chat_agent_key(&participant.id, None);
                if !running_agents.contains(&key) {
                    running_agents.push(key);
                }
            }
            Err(err) => dispatch_errors.push(err),
        }
    }

    if let Err(e) = save_custom_chat_room(store.config(), &room) {
        return error(500, &e);
    }

    if !dispatch_errors.is_empty() && running_agents.is_empty() {
        return error(502, &dispatch_errors.join("; "));
    }

    ok_json(&CustomChatRoomView {
        room,
        running_agents,
    })
}

/// `POST /api/custom-chats/update` — rename a custom chat room or update its participants.
#[must_use]
pub fn custom_chat_update(store: &Agents, body: &[u8]) -> Response {
    let req = require!(body, UpdateCustomChat);
    let id = req.id.trim();
    if !valid_custom_chat_id(id) {
        return error(400, "invalid custom chat id");
    }

    let _guard = room_lock().lock().unwrap_or_else(|e| e.into_inner());
    let mut room = match load_room_unlocked(store.config(), id) {
        Ok(Some(room)) => room,
        Ok(None) => return error(404, &format!("custom chat “{id}” not found")),
        Err(e) => return error(500, &e),
    };

    if let Some(participants) = req.participants {
        let normalized = normalize_participants(participants);
        if normalized.is_empty() {
            return error(400, "custom chat must keep at least one participant");
        }
        room.participants = normalized;
    }
    if let Some(title) = req.title {
        let trimmed = title.trim();
        room.title = if trimmed.is_empty() {
            default_room_title(&room.participants)
        } else {
            trimmed.to_string()
        };
    }
    if let Some(hidden) = req.hidden {
        room.hidden = hidden;
    }
    room.updated_at = custom_chat_now_ms();

    let (_, running_agents) = sync_local_room_agent_turns(store, &mut room);
    if let Err(e) = save_room_unlocked(store.config(), &room) {
        return error(500, &e);
    }
    ok_json(&CustomChatRoomView {
        room,
        running_agents,
    })
}

/// `POST /api/custom-chats/delete` — remove a custom chat room from disk.
#[must_use]
pub fn custom_chat_delete(store: &Agents, body: &[u8]) -> Response {
    let req = require!(body, CustomChatRef);
    let id = req.id.trim();
    let Some(path) = room_path(store.config(), id) else {
        return error(400, "invalid custom chat id");
    };

    let _guard = room_lock().lock().unwrap_or_else(|e| e.into_inner());
    match std::fs::remove_file(&path) {
        Ok(()) => ok_json(&serde_json::json!({ "deleted": id })),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            error(404, &format!("custom chat “{id}” not found"))
        }
        Err(e) => error(500, &format!("could not delete custom chat: {e}")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scratch_agents(label: &str) -> Agents {
        let dir = std::env::temp_dir().join(format!(
            "adi-custom-chats-test-{label}-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        Agents::with_config(Config::with_root(dir))
    }

    fn agent(id: &str, source: Option<&str>) -> CustomChatParticipant {
        CustomChatParticipant {
            kind: CustomChatParticipantKind::Agent,
            id: id.to_string(),
            label: id.to_string(),
            source: source.map(ToString::to_string),
        }
    }

    fn user(id: &str, label: &str) -> CustomChatParticipant {
        CustomChatParticipant {
            kind: CustomChatParticipantKind::User,
            id: id.to_string(),
            label: label.to_string(),
            source: None,
        }
    }

    fn keys(list: Vec<CustomChatParticipant>) -> Vec<String> {
        list.into_iter()
            .map(|p| custom_chat_agent_key(&p.id, p.source.as_deref()))
            .collect()
    }

    #[test]
    fn mention_routing_rules_including_multimachine() {
        // User-only room: never triggers any agent.
        let users_only = vec![user("alice", "Alice"), user("bob", "Bob")];
        assert!(select_triggered_agents(&users_only, "hello @all").is_empty());

        // Single remote agent + user: sole agent auto-replies even without @mention.
        let one_remote = vec![
            agent("ihor-base", Some("hetzner-nosh")),
            user("alice", "Alice"),
        ];
        assert_eq!(
            keys(select_triggered_agents(&one_remote, "hey check this out")),
            vec!["hetzner-nosh:ihor-base"]
        );

        // Multiple agents across machines (including colliding names):
        let multi = vec![
            agent("adi-agent", None),
            agent("adi-agent", Some("hetzner-nosh")),
            agent("ihor-base", Some("hetzner-nosh")),
            user("alice", "Alice"),
        ];
        assert!(select_triggered_agents(&multi, "hey team what do you think?").is_empty());
        assert_eq!(
            keys(select_triggered_agents(
                &multi,
                "@hetzner-nosh:adi-agent check logs"
            )),
            vec!["hetzner-nosh:adi-agent"]
        );
        assert_eq!(
            keys(select_triggered_agents(&multi, "@ihor-base check PR #4")),
            vec!["hetzner-nosh:ihor-base"]
        );
        assert_eq!(
            keys(select_triggered_agents(&multi, "@all status report")),
            vec![
                "adi-agent",
                "hetzner-nosh:adi-agent",
                "hetzner-nosh:ihor-base"
            ]
        );

        // @node inside [[adi:...]] link does not falsely trigger mentions.
        assert!(
            select_triggered_agents(
                &multi,
                "look at [[adi:task:T-1@hetzner-nosh|Task 1]] before we start"
            )
            .is_empty()
        );

        // Agent-to-agent relay: explicit mention triggers target agent(s) and excludes self.
        assert_eq!(
            keys(select_explicitly_mentioned_agents(
                &multi,
                "@ihor-base, you're tagged. @adi-agent added you.",
                Some(("adi-agent", None))
            )),
            vec!["hetzner-nosh:ihor-base", "hetzner-nosh:adi-agent"]
        );
        assert!(
            select_explicitly_mentioned_agents(
                &multi,
                "@adi-agent talking to myself",
                Some(("adi-agent", None))
            )
            .iter()
            .all(|p| !(p.id == "adi-agent" && p.source.is_none()))
        );
        assert_eq!(
            keys(select_explicitly_mentioned_agents(
                &multi,
                "@all please chime in",
                Some(("adi-agent", None))
            )),
            vec!["hetzner-nosh:adi-agent", "hetzner-nosh:ihor-base"]
        );
        assert!(
            select_explicitly_mentioned_agents(
                &one_remote,
                "no explicit tag here",
                Some(("other", None))
            )
            .is_empty()
        );
    }

    #[test]
    fn crud_lifecycle_persists_user_only_room() {
        let store = scratch_agents("crud");

        let created = custom_chat_create(
            &store,
            br#"{"title":"Design Sync","participants":[{"kind":"user","id":"alice","label":"Alice"}]}"#,
        );
        assert_eq!(created.status, 200, "{}", created.body);
        let view: CustomChatRoomView = serde_json::from_str(&created.body).expect("view");
        assert_eq!(view.room.title, "Design Sync");
        assert_eq!(view.room.participants.len(), 1);
        let room_id = view.room.id.clone();

        let listed = custom_chats_list(&store);
        assert_eq!(listed.status, 200);
        let state: CustomChatsState = serde_json::from_str(&listed.body).expect("list");
        assert_eq!(state.rooms.len(), 1);
        assert_eq!(state.rooms[0].id, room_id);

        let posted = custom_chat_message(
            &store,
            serde_json::to_vec(&SendCustomChatMessage {
                id: room_id.clone(),
                text: "Hello Alice!".to_string(),
                sender_label: None,
            })
            .expect("json")
            .as_slice(),
            None,
        );
        assert_eq!(posted.status, 200, "{}", posted.body);
        let after_msg: CustomChatRoomView = serde_json::from_str(&posted.body).expect("view");
        assert_eq!(after_msg.room.messages.len(), 1);
        assert_eq!(after_msg.room.messages[0].text, "Hello Alice!");
        assert_eq!(after_msg.room.messages[0].sender_label, "You");

        let updated = custom_chat_update(
            &store,
            serde_json::to_vec(&UpdateCustomChat {
                id: room_id.clone(),
                title: Some("Renamed Sync".to_string()),
                participants: Some(vec![user("alice", "Alice"), user("bob", "Bob")]),
                hidden: Some(true),
            })
            .expect("json")
            .as_slice(),
        );
        assert_eq!(updated.status, 200);
        let after_update: CustomChatRoomView = serde_json::from_str(&updated.body).expect("view");
        assert_eq!(after_update.room.title, "Renamed Sync");
        assert_eq!(after_update.room.participants.len(), 2);
        assert!(after_update.room.hidden);

        let fetched = custom_chat_get(&store, &room_id);
        assert_eq!(fetched.status, 200);
        let fetched_view: CustomChatRoomView = serde_json::from_str(&fetched.body).expect("view");
        assert_eq!(fetched_view.room.messages.len(), 1);
        assert_eq!(fetched_view.room.title, "Renamed Sync");

        let deleted = custom_chat_delete(
            &store,
            serde_json::to_vec(&CustomChatRef {
                id: room_id.clone(),
            })
            .expect("json")
            .as_slice(),
        );
        assert_eq!(deleted.status, 200);

        let missing = custom_chat_get(&store, &room_id);
        assert_eq!(missing.status, 404);
    }
}
