//! Custom chat rooms (`GET /api/custom-chats`, `GET /api/custom-chats/get`,
//! `POST /api/custom-chats/create`, `message`, `message/edit`, `message/react`, `update`, `delete`).
//!
//! Rooms are persisted as atomic JSON files under `<config>/custom-chats/<id>.json`.
//! Any mix of local agents, remote paired-node agents, and paired fleet users can participate:
//! - Multiple agents: an agent responds only when explicitly `@mentioned` (e.g. `@agent` or
//!   `@node:agent`) or `@all`.
//! - Single agent: that sole agent responds to every human message automatically.
//! - Zero agents (user-only / DM room): messages persist without launching any agent.

use std::collections::{BTreeSet, HashMap, HashSet};
use std::path::PathBuf;
use std::sync::{Mutex, OnceLock};
use std::time::{SystemTime, UNIX_EPOCH};

use adi_agents::{Agents, Error as AgentError, Marker};
use adi_config::Config;

use super::agents::{FleetSender, attribute_human};
use super::response::{FromBody, Response, error, ok_json};
use crate::types::{
    AgentAttachment, AgentStep, AgentTurn, CreateCustomChat, CustomChatAgentLink,
    CustomChatMessage, CustomChatParticipant, CustomChatParticipantKind, CustomChatReaction,
    CustomChatRef, CustomChatReplyRef, CustomChatRoom, CustomChatRoomView, CustomChatSummary,
    CustomChatsState, EditCustomChatMessage, ReactCustomChatMessage, SendCustomChatMessage,
    UpdateCustomChat,
};

const MODULE_NAME: &str = "custom-chats";
const MAX_ID_LEN: usize = 64;
const MAX_CONTEXT_MESSAGES: usize = 20;
/// Owner namespace used in the attachment store for files attached to custom chat rooms.
pub const CUSTOM_CHAT_ATTACHMENT_OWNER: &str = "__custom_chat__";
/// Sender id used for room-level system notices (e.g. relay cap reached).
pub const CUSTOM_CHAT_SYSTEM_SENDER_ID: &str = "system";
/// Maximum agent-to-agent relay rounds allowed since the last human message before requiring a
/// human message to continue (prevents infinite ping-pong loops).
pub const MAX_AGENT_RELAY_HOPS: usize = 6;

/// Summary of a pending question on one of the room's linked agent runs.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct CustomChatPendingQuestion {
    pub agent: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source: Option<String>,
    pub run_id: String,
    #[serde(default)]
    pub headline: String,
}

/// Wire envelope extending [`CustomChatRoomView`] with optional diagnostic/interactive metadata
/// while remaining 100% deserializable as [`CustomChatRoomView`].
#[derive(Debug, Clone, serde::Serialize)]
pub struct CustomChatRoomViewEnvelope {
    #[serde(flatten)]
    pub view: CustomChatRoomView,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub dispatch_errors: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub sync_errors: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub pending_questions: Vec<CustomChatPendingQuestion>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub viewer_id: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub viewer_siblings: Vec<String>,
}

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
    const EXPECTED: &'static str = "expected { id, text?, attachments?, sender_label? }";
}

impl FromBody for EditCustomChatMessage {
    const EXPECTED: &'static str = "expected { id, message_id, text }";
}

impl FromBody for ReactCustomChatMessage {
    const EXPECTED: &'static str = "expected { id, message_id, emoji }";
}

impl FromBody for UpdateCustomChat {
    const EXPECTED: &'static str = "expected { id, title?, participants? }";
}

impl FromBody for CustomChatRef {
    const EXPECTED: &'static str = "expected { id }";
}

fn room_file(id: &str) -> Option<String> {
    valid_custom_chat_id(id).then(|| format!("{id}.json"))
}

fn room_path(config: &Config, id: &str) -> Option<PathBuf> {
    Some(rooms_dir(config).join(room_file(id)?))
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

/// Merge an updated room snapshot with the latest on-disk version under `room_lock()` and save.
///
/// Prevents concurrent metadata edits (`title`, `hidden`, `participants`) or deletions from being
/// overwritten by an in-flight sync/poll, while preserving newly appended messages and advancing
/// `agent_links` progress monotonically. Returns `Ok(false)` if the room was deleted on disk.
pub fn merge_and_save_custom_chat_room(
    config: &Config,
    base: &CustomChatRoom,
    updated: &CustomChatRoom,
) -> Result<bool, String> {
    let _guard = room_lock().lock().unwrap_or_else(|e| e.into_inner());
    let Some(mut disk) = load_room_unlocked(config, &updated.id)? else {
        return Ok(false);
    };

    if updated.title != base.title {
        disk.title = updated.title.clone();
    }
    if updated.hidden != base.hidden {
        disk.hidden = updated.hidden;
    }
    if updated.participants != base.participants {
        disk.participants = updated.participants.clone();
    }

    let base_by_id: HashMap<&str, &CustomChatMessage> =
        base.messages.iter().map(|m| (m.id.as_str(), m)).collect();
    let mut disk_idx_by_id: HashMap<String, usize> = disk
        .messages
        .iter()
        .enumerate()
        .map(|(i, m)| (m.id.clone(), i))
        .collect();
    let mut edited_ids: HashMap<String, String> = HashMap::new();
    for msg in &updated.messages {
        if let Some(&idx) = disk_idx_by_id.get(&msg.id) {
            let existing = &mut disk.messages[idx];
            if msg.edited_at > existing.edited_at {
                existing.text = msg.text.clone();
                existing.edited_at = msg.edited_at;
                edited_ids.insert(
                    existing.id.clone(),
                    custom_chat_message_preview(&existing.text, &existing.attachments),
                );
            } else if base_by_id
                .get(msg.id.as_str())
                .is_some_and(|b| b.reply_to != msg.reply_to)
            {
                existing.reply_to = msg.reply_to.clone();
            }
            if base_by_id
                .get(msg.id.as_str())
                .is_some_and(|b| b.reactions != msg.reactions)
            {
                existing.reactions = msg.reactions.clone();
            }
        } else {
            disk_idx_by_id.insert(msg.id.clone(), disk.messages.len());
            disk.messages.push(msg.clone());
        }
    }
    if !edited_ids.is_empty() {
        for msg in &mut disk.messages {
            if let Some(reply) = msg.reply_to.as_mut()
                && let Some(new_preview) = edited_ids.get(&reply.id)
            {
                reply.text = new_preview.clone();
            }
        }
    }

    for link in &updated.agent_links {
        if let Some(existing) = disk.agent_links.iter_mut().find(|cur| {
            cur.agent.eq_ignore_ascii_case(&link.agent)
                && match (cur.source.as_deref(), link.source.as_deref()) {
                    (Some(a), Some(b)) => a.eq_ignore_ascii_case(b),
                    (None, None) => true,
                    _ => false,
                }
        }) {
            if existing.run_id == link.run_id {
                existing.synced_turn_seq = existing.synced_turn_seq.max(link.synced_turn_seq);
                existing.last_prompted_msg_idx = existing
                    .last_prompted_msg_idx
                    .max(link.last_prompted_msg_idx);
            } else {
                *existing = link.clone();
            }
        } else {
            disk.agent_links.push(link.clone());
        }
    }

    prune_custom_chat_agent_links(&mut disk);
    disk.updated_at = disk.updated_at.max(updated.updated_at);
    save_room_unlocked(config, &disk)?;
    Ok(true)
}

/// Remove any `agent_links` whose agent is no longer a participant in `room`.
pub fn prune_custom_chat_agent_links(room: &mut CustomChatRoom) {
    let participants = &room.participants;
    room.agent_links.retain(|link| {
        participants.iter().any(|p| {
            p.kind == CustomChatParticipantKind::Agent
                && p.id.eq_ignore_ascii_case(&link.agent)
                && match (p.source.as_deref(), link.source.as_deref()) {
                    (Some(a), Some(b)) => a.eq_ignore_ascii_case(b),
                    (None, None) => true,
                    _ => false,
                }
        })
    });
}

/// Apply an [`UpdateCustomChat`] mutation to `room`, normalizing participants, pruning removed
/// `agent_links`, and resetting blank titles to participant names.
pub fn apply_custom_chat_update(
    room: &mut CustomChatRoom,
    req: UpdateCustomChat,
) -> Result<(), String> {
    if let Some(participants) = req.participants {
        let normalized = normalize_participants(participants);
        if normalized.is_empty() {
            return Err("custom chat must keep at least one participant".to_string());
        }
        room.participants = normalized;
        prune_custom_chat_agent_links(room);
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
    Ok(())
}

fn save_room_unlocked(config: &Config, room: &CustomChatRoom) -> Result<(), String> {
    let Some(name) = room_file(&room.id) else {
        return Err("invalid custom chat id".to_string());
    };
    let json = serde_json::to_vec_pretty(room)
        .map_err(|e| format!("could not encode custom chat room: {e}"))?;
    config
        .module(MODULE_NAME)
        .write_raw(&name, &json)
        .map_err(|e| format!("could not save custom chat room: {e}"))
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

/// Mask fenced code blocks (`` ``` `` / `~~~`), inline code spans (`` `...` ``), and
/// `[[adi:...]]` / `![[adi:...]]` spans so `@mentions` inside code or ADI refs never trigger
/// agent routing.
fn mask_non_mention_spans(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut in_fence: Option<(char, usize)> = None;

    for segment in text.split_inclusive('\n') {
        let (line, newline) = match segment.strip_suffix('\n') {
            Some(l) => (l, "\n"),
            None => (segment, ""),
        };

        let trimmed_start = line.trim_start_matches(' ');
        let leading_spaces = line.len() - trimmed_start.len();

        if let Some((fence_ch, fence_len)) = in_fence {
            for _ in line.chars() {
                out.push(' ');
            }
            out.push_str(newline);
            if leading_spaces <= 3 {
                let run = trimmed_start.chars().take_while(|&c| c == fence_ch).count();
                if run >= fence_len && trimmed_start[run..].trim().is_empty() {
                    in_fence = None;
                }
            }
            continue;
        }

        if leading_spaces <= 3 {
            if let Some(first) = trimmed_start.chars().next()
                && (first == '`' || first == '~')
            {
                let run = trimmed_start.chars().take_while(|&c| c == first).count();
                let info = &trimmed_start[run..];
                if run >= 3 && (first == '~' || !info.contains('`')) {
                    in_fence = Some((first, run));
                    for _ in line.chars() {
                        out.push(' ');
                    }
                    out.push_str(newline);
                    continue;
                }
            }
        }

        mask_inline_line(line, &mut out);
        out.push_str(newline);
    }

    out
}

fn mask_inline_line(line: &str, out: &mut String) {
    let bytes = line.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        // Mask `![[adi:...]]` and `[[adi:...]]`.
        let starts_ref = line[i..].starts_with("![[adi:") || line[i..].starts_with("[[adi:");
        if starts_ref && let Some(rel_end) = line[i..].find("]]") {
            let end = i + rel_end + 2;
            for _ in line[i..end].chars() {
                out.push(' ');
            }
            i = end;
            continue;
        }

        // Mask inline code spans delimited by matching runs of `k` backticks.
        if bytes[i] == b'`' {
            let mut k = 0;
            while i + k < bytes.len() && bytes[i + k] == b'`' {
                k += 1;
            }
            let mut j = i + k;
            let mut found_close = None;
            while j < bytes.len() {
                if bytes[j] == b'`' {
                    let mut close_k = 0;
                    while j + close_k < bytes.len() && bytes[j + close_k] == b'`' {
                        close_k += 1;
                    }
                    if close_k == k {
                        found_close = Some(j + close_k);
                        break;
                    }
                    j += close_k;
                } else {
                    let ch = line[j..].chars().next().unwrap_or(' ');
                    j += ch.len_utf8();
                }
            }
            if let Some(end) = found_close {
                for _ in line[i..end].chars() {
                    out.push(' ');
                }
                i = end;
                continue;
            }
            for _ in 0..k {
                out.push('`');
            }
            i += k;
            continue;
        }

        let ch = line[i..].chars().next().unwrap_or(' ');
        out.push(ch);
        i += ch.len_utf8();
    }
}

/// Extract `@handle` mentions from message text (supporting `@agent`, `@local:agent`, and
/// `@node:agent`, while ignoring fenced code blocks, inline code, `[[adi:...]]` spans, emails,
/// and npm scoped packages like `@scope/pkg`).
pub(super) fn extract_mentions(text: &str) -> Vec<String> {
    let masked = mask_non_mention_spans(text);
    let chars: Vec<char> = masked.chars().collect();
    let mut mentions = Vec::new();
    let mut i = 0;
    while i < chars.len() {
        if chars[i] == '@' {
            let boundary_ok = i == 0
                || !(chars[i - 1].is_ascii_alphanumeric()
                    || matches!(chars[i - 1], '_' | '-' | '@' | '.' | ':'));
            if boundary_ok && i + 1 < chars.len() && chars[i + 1].is_ascii_alphanumeric() {
                let mut j = i + 1;
                while j < chars.len()
                    && (chars[j].is_ascii_alphanumeric()
                        || matches!(chars[j], '_' | '-' | '.' | ':'))
                {
                    j += 1;
                }
                // Skip npm-style scopes like `@tanstack/react-query` or path segments.
                if j < chars.len() && chars[j] == '/' {
                    i = j + 1;
                    continue;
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
        if node_part == "local" {
            return agent.source.is_none()
                && (agent.id.eq_ignore_ascii_case(id_part)
                    || agent.label.eq_ignore_ascii_case(id_part));
        }
        return agent
            .source
            .as_deref()
            .is_some_and(|s| s.eq_ignore_ascii_case(node_part))
            && (agent.id.eq_ignore_ascii_case(id_part)
                || agent.label.eq_ignore_ascii_case(id_part));
    }
    agent.id.eq_ignore_ascii_case(mention_lower) || agent.label.eq_ignore_ascii_case(mention_lower)
}

/// Preferred unambiguous `@mention` handle for `participant` inside a room.
/// Uses `local:<id>` / `<source>:<id>` when another agent in the room shares the same id.
#[must_use]
pub fn custom_chat_mention_handle(
    participant: &CustomChatParticipant,
    participants: &[CustomChatParticipant],
) -> String {
    if participant.kind == CustomChatParticipantKind::Agent {
        let same_id_count = participants
            .iter()
            .filter(|p| {
                p.kind == CustomChatParticipantKind::Agent
                    && p.id.eq_ignore_ascii_case(&participant.id)
            })
            .count();
        if same_id_count > 1 {
            return match participant
                .source
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                Some(node) => format!("{node}:{}", participant.id),
                None => format!("local:{}", participant.id),
            };
        }
    }
    participant.id.clone()
}

/// Count trailing agent-authored messages since the last human message in `room`.
#[must_use]
pub fn consecutive_agent_messages(room: &CustomChatRoom) -> usize {
    room.messages
        .iter()
        .rev()
        .take_while(|msg| {
            msg.sender_kind == CustomChatParticipantKind::Agent
                && msg.sender_id != CUSTOM_CHAT_SYSTEM_SENDER_ID
        })
        .count()
}

/// Estimate the number of agent-to-agent relay rounds since the last human message in `room`.
/// Unlike [`consecutive_agent_messages`], an `@all` fan-out to N agents does not consume N hops
/// unless those agents themselves explicitly `@mention` other agents.
#[must_use]
pub fn relay_rounds_since_last_human(room: &CustomChatRoom) -> usize {
    let start_idx = room
        .messages
        .iter()
        .rposition(|msg| msg.sender_kind == CustomChatParticipantKind::User)
        .map_or(0, |idx| idx + 1);
    room.messages[start_idx..]
        .iter()
        .filter(|msg| {
            msg.sender_kind == CustomChatParticipantKind::Agent
                && msg.sender_id != CUSTOM_CHAT_SYSTEM_SENDER_ID
                && !select_explicitly_mentioned_agents(
                    &room.participants,
                    &msg.text,
                    Some((&msg.sender_id, msg.sender_source.as_deref())),
                )
                .is_empty()
        })
        .count()
}

/// Append a deduplicated room-level system notice (e.g. relay cap reached).
/// Returns `true` if a new notice was appended.
pub fn append_custom_chat_system_notice(room: &mut CustomChatRoom, text: &str) -> bool {
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return false;
    }
    if room.messages.last().is_some_and(|last| {
        last.sender_id == CUSTOM_CHAT_SYSTEM_SENDER_ID && last.text.trim() == trimmed
    }) {
        return false;
    }
    let at = custom_chat_now_ms();
    room.messages.push(CustomChatMessage {
        id: format!("msg-{}", uuid::Uuid::new_v4().simple()),
        sender_kind: CustomChatParticipantKind::Agent,
        sender_id: CUSTOM_CHAT_SYSTEM_SENDER_ID.to_string(),
        sender_label: "System".to_string(),
        sender_source: None,
        text: trimmed.to_string(),
        at,
        run_id: None,
        reply_to: None,
        edited_at: None,
        attachments: Vec::new(),
        reactions: Vec::new(),
    });
    if at > room.updated_at {
        room.updated_at = at;
    }
    true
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
        let is_qualified = lower.contains(':');
        let candidates: Vec<&CustomChatParticipant> = agents
            .iter()
            .copied()
            .filter(|agent| participant_matches_mention(agent, &lower))
            .collect();
        // When an unqualified `@name` matches both a local agent and remote agents with the same
        // name, prefer local-only so bare `@agent` never broadcasts across machines unintentionally.
        let has_local_match = !is_qualified && candidates.iter().any(|a| a.source.is_none());
        for agent in candidates {
            if has_local_match && agent.source.is_some() {
                continue;
            }
            let key =
                custom_chat_agent_key(&agent.id, agent.source.as_deref()).to_ascii_lowercase();
            if seen.insert(key) {
                matched.push(agent.clone());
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
    match sender {
        Some(s) => {
            // Authenticated fleet senders cannot spoof their label via request body.
            let id = s.petname.trim().to_string();
            let nick = s.nickname.trim();
            let label = if !nick.is_empty() {
                nick.to_string()
            } else {
                id.clone()
            };
            (id, label)
        }
        None => {
            let custom = override_label.map(str::trim).filter(|s| !s.is_empty());
            ("local".to_string(), custom.unwrap_or("You").to_string())
        }
    }
}

/// Stable viewer id matching `CustomChatMessage::sender_id` for the current caller.
#[must_use]
pub fn custom_chat_viewer_id(sender: Option<FleetSender<'_>>) -> String {
    match sender {
        Some(s) => s.petname.trim().to_string(),
        None => "local".to_string(),
    }
}

/// Resolve the caller's BYO user secret scope from the fleet registry (never from request body).
#[must_use]
pub fn custom_chat_user_scope(config: &Config, sender: Option<FleetSender<'_>>) -> Option<String> {
    let sender = sender?;
    let registry = adi_mesh::fleet::FleetRegistry::load_from(config).ok()?;
    let record = registry.get(sender.petname)?;
    record
        .user
        .clone()
        .filter(|_| record.auth.user == sender.user)
}

/// Check whether `sender` is allowed to read or participate in `room`.
/// Local callers and peers holding `chats:manage` for the room are always allowed; other peers
/// require `chats:read` for the room AND must be listed as a `User` participant in the room.
#[must_use]
pub fn custom_chat_sender_allowed(
    config: &Config,
    room: &CustomChatRoom,
    sender: Option<FleetSender<'_>>,
) -> bool {
    let Some(sender) = sender else {
        return true;
    };
    let acl = super::acl::resolve_caller_acl(config, Some(sender));
    if acl.can(adi_acl::perm::CHATS_MANAGE, Some(&room.id)) {
        return true;
    }
    if !acl.can(adi_acl::perm::CHATS_READ, Some(&room.id)) {
        return false;
    }
    let siblings = super::siblings::sibling_member_ids(config, Some(sender));
    if siblings
        .iter()
        .any(|s| s == adi_mesh::fleet::LOCAL_SIBLING_ID)
    {
        return true;
    }
    room.participants.iter().any(|p| {
        p.kind == CustomChatParticipantKind::User
            && siblings.iter().any(|sid| p.id.eq_ignore_ascii_case(sid))
    })
}

fn custom_chat_owner_instructions(
    config: &Config,
    sender: Option<FleetSender<'_>>,
) -> Option<String> {
    let sender = sender?;
    let registry = adi_mesh::fleet::FleetRegistry::load_from(config).ok()?;
    let record = registry.get(sender.petname).or_else(|| {
        registry
            .nodes
            .values()
            .find(|node| node.nickname == sender.nickname)
    })?;
    record
        .agent_instructions
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string)
}

fn custom_chat_lease_for(
    store: &Agents,
    agent_name: &str,
    user_scope: Option<&str>,
) -> Option<adi_agents::LeaseRef> {
    let user = user_scope?.trim();
    if user.is_empty() {
        return None;
    }
    let policy = adi_secrets::UserSecretsPolicy::load(store.config());
    if !policy.enabled {
        return None;
    }
    let agent = store.get(agent_name).ok()??;
    let names: Vec<String> = agent
        .manifest
        .secrets
        .iter()
        .map(|attachment| attachment.name.clone())
        .filter(|name| policy.overridable.contains(name))
        .collect::<BTreeSet<_>>()
        .into_iter()
        .collect();
    if names.is_empty() {
        return None;
    }
    Some(adi_agents::LeaseRef {
        user: user.to_string(),
        names,
    })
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

fn reply_preview_snippet(text: &str) -> String {
    let collapsed = text.split_whitespace().collect::<Vec<_>>().join(" ");
    collapsed.chars().take(240).collect()
}

/// Concise preview string for reply quotes, sidebar subtitles, and notifications, falling back to
/// an attachment summary when a message carries files without text.
#[must_use]
pub fn custom_chat_message_preview(text: &str, attachments: &[AgentAttachment]) -> String {
    let snippet = reply_preview_snippet(text);
    if !snippet.is_empty() {
        return snippet;
    }
    match attachments {
        [] => String::new(),
        [only] => {
            let name = only.name.trim();
            if name.is_empty() {
                "📎 Attachment".to_string()
            } else {
                format!("📎 {name}")
            }
        }
        many => format!("📎 {} files", many.len()),
    }
}

/// Resolve uploaded attachment ids from the store into wire [`AgentAttachment`] records,
/// deduplicating while preserving order.
#[must_use]
pub fn resolve_custom_chat_attachments(store: &Agents, ids: &[String]) -> Vec<AgentAttachment> {
    if ids.is_empty() {
        return Vec::new();
    }
    let mut seen = HashSet::new();
    let mut deduped = Vec::with_capacity(ids.len());
    for raw in ids {
        let id = raw.trim();
        if !id.is_empty() && seen.insert(id.to_string()) {
            deduped.push(id.to_string());
        }
    }
    store
        .resolve_attachments(&deduped)
        .into_iter()
        .map(|a| AgentAttachment {
            id: a.id,
            name: a.name,
            media_type: a.media_type,
            size: a.size,
        })
        .collect()
}

/// Claim attachments for `room_id` so the unclaimed upload sweep keeps them until the room is
/// deleted.
pub fn claim_custom_chat_attachments(
    store: &Agents,
    room_id: &str,
    attachments: &[AgentAttachment],
) {
    if attachments.is_empty() {
        return;
    }
    let ids: Vec<String> = attachments.iter().map(|a| a.id.clone()).collect();
    store.claim_attachments(CUSTOM_CHAT_ATTACHMENT_OWNER, room_id, &ids);
}

/// Collect attachment ids from the message window that will be forwarded to an agent.
#[must_use]
pub fn custom_chat_window_attachment_ids(room: &CustomChatRoom, start_idx: usize) -> Vec<String> {
    let total = room.messages.len();
    let window_start = if start_idx >= total {
        total.saturating_sub(1)
    } else if total - start_idx > MAX_CONTEXT_MESSAGES {
        total - MAX_CONTEXT_MESSAGES
    } else {
        start_idx
    };
    let mut seen = HashSet::new();
    let mut ids = Vec::new();
    for msg in &room.messages[window_start..] {
        for att in &msg.attachments {
            if !att.id.is_empty() && seen.insert(att.id.clone()) {
                ids.push(att.id.clone());
            }
        }
    }
    ids
}

fn build_reply_ref(room: &CustomChatRoom, reply_to_id: Option<&str>) -> Option<CustomChatReplyRef> {
    let target_id = reply_to_id?.trim();
    if target_id.is_empty() {
        return None;
    }
    let parent = room.messages.iter().find(|m| m.id == target_id)?;
    let preview = custom_chat_message_preview(&parent.text, &parent.attachments);
    Some(CustomChatReplyRef {
        id: parent.id.clone(),
        sender_kind: parent.sender_kind,
        sender_id: parent.sender_id.clone(),
        sender_label: parent.sender_label.clone(),
        sender_source: parent.sender_source.clone(),
        text: preview,
    })
}

/// Apply an in-place edit to a human message authored by `sender` inside `room`.
/// Edit an existing human message in `room` authored by `sender` (or any confirmed sibling).
///
/// Updates any `reply_to` quote previews in the room that reference the edited message.
/// Returns `Ok(true)` if the message text changed, `Ok(false)` if unchanged, or `Err((status, msg))`.
pub fn apply_custom_chat_message_edit(
    room: &mut CustomChatRoom,
    sender: Option<FleetSender<'_>>,
    message_id: &str,
    new_text: &str,
) -> Result<bool, (u16, String)> {
    let viewer_id = custom_chat_viewer_id(sender);
    apply_custom_chat_message_edit_for_ids(room, &[viewer_id], message_id, new_text)
}

/// Same as [`apply_custom_chat_message_edit`], allowing any sibling viewer id in `viewer_ids`.
pub fn apply_custom_chat_message_edit_for_ids(
    room: &mut CustomChatRoom,
    viewer_ids: &[String],
    message_id: &str,
    new_text: &str,
) -> Result<bool, (u16, String)> {
    let message_id = message_id.trim();
    if message_id.is_empty() {
        return Err((400, "message_id is required".to_string()));
    }
    let trimmed = new_text.trim();
    let Some(idx) = room.messages.iter().position(|m| m.id == message_id) else {
        return Err((404, "message not found".to_string()));
    };
    let target = &room.messages[idx];
    if target.sender_kind != CustomChatParticipantKind::User
        || !viewer_ids
            .iter()
            .any(|vid| target.sender_id.eq_ignore_ascii_case(vid))
    {
        return Err((403, "you can only edit your own messages".to_string()));
    }
    if trimmed.is_empty() && target.attachments.is_empty() {
        return Err((400, "message text is required".to_string()));
    }
    if target.text == trimmed {
        return Ok(false);
    }

    let prev_edited = target.edited_at.unwrap_or(0);
    let now = custom_chat_now_ms().max(prev_edited.saturating_add(1));
    room.messages[idx].text = trimmed.to_string();
    room.messages[idx].edited_at = Some(now);

    let preview = custom_chat_message_preview(trimmed, &room.messages[idx].attachments);
    for msg in &mut room.messages {
        if let Some(reply) = msg.reply_to.as_mut()
            && reply.id == message_id
        {
            reply.text = preview.clone();
        }
    }
    room.updated_at = room.updated_at.max(now);
    Ok(true)
}

const MAX_REACTIONS_PER_MESSAGE: usize = adi_agents::MAX_REACTIONS_PER_MESSAGE;

fn valid_reaction_emoji(raw: &str) -> Option<&str> {
    adi_agents::valid_reaction_emoji(raw)
}

/// Stable reactor identifier for an agent reacting in a custom chat room:
/// `"agent:<id>"` for local agents and `"agent:<source>:<id>"` for remote paired-node agents.
#[must_use]
pub fn custom_chat_agent_reactor_id(agent: &str, source: Option<&str>) -> String {
    adi_agents::agent_reactor_id(agent, source)
}

/// Idempotently add or remove an emoji reaction by `reactor_id` on `message_id` inside `room`.
///
/// Unlike [`apply_custom_chat_message_reaction`], this never toggles off an already-present
/// reaction when `remove == false`, so re-applying reactions from pending and settled turns is
/// safe. Returns `Ok(true)` only when `room.messages` actually changed.
pub fn set_custom_chat_message_reaction(
    room: &mut CustomChatRoom,
    reactor_id: &str,
    message_id: &str,
    emoji: &str,
    remove: bool,
) -> Result<bool, (u16, String)> {
    let message_id = message_id.trim();
    if message_id.is_empty() {
        return Err((400, "message_id is required".to_string()));
    }
    let reactor_id = reactor_id.trim();
    if reactor_id.is_empty() {
        return Err((400, "reactor_id is required".to_string()));
    }
    let Some(emoji) = valid_reaction_emoji(emoji) else {
        return Err((400, "valid reaction emoji is required".to_string()));
    };
    let Some(idx) = room.messages.iter().position(|m| m.id == message_id) else {
        return Err((404, "message not found".to_string()));
    };
    if room.messages[idx].sender_id == CUSTOM_CHAT_SYSTEM_SENDER_ID {
        return Err((400, "cannot react to system notices".to_string()));
    }

    let reactions = &mut room.messages[idx].reactions;
    if remove {
        if let Some(pos) = reactions.iter().position(|r| r.emoji == emoji) {
            if let Some(user_pos) = reactions[pos]
                .users
                .iter()
                .position(|u| u.eq_ignore_ascii_case(reactor_id))
            {
                reactions[pos].users.remove(user_pos);
                if reactions[pos].users.is_empty() {
                    reactions.remove(pos);
                }
                return Ok(true);
            }
        }
        return Ok(false);
    }

    if let Some(pos) = reactions.iter().position(|r| r.emoji == emoji) {
        if reactions[pos]
            .users
            .iter()
            .any(|u| u.eq_ignore_ascii_case(reactor_id))
        {
            return Ok(false);
        }
        reactions[pos].users.push(reactor_id.to_string());
        return Ok(true);
    }

    if reactions.len() >= MAX_REACTIONS_PER_MESSAGE {
        return Err((
            400,
            "too many distinct reactions on this message".to_string(),
        ));
    }
    reactions.push(CustomChatReaction {
        emoji: emoji.to_string(),
        users: vec![reactor_id.to_string()],
    });
    Ok(true)
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct ParsedAgentReaction {
    message_id: Option<String>,
    emoji: String,
    remove: bool,
}

fn parse_reaction_metadata(metadata: &serde_json::Value) -> Option<ParsedAgentReaction> {
    let emoji = valid_reaction_emoji(metadata.get("emoji")?.as_str()?)?.to_string();
    let message_id = metadata
        .get("message_id")
        .and_then(serde_json::Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string);
    let remove = metadata
        .get("remove")
        .and_then(serde_json::Value::as_bool)
        .unwrap_or(false);
    Some(ParsedAgentReaction {
        message_id,
        emoji,
        remove,
    })
}

fn extract_step_reactions_local(steps: &[adi_agents::Step]) -> Vec<ParsedAgentReaction> {
    steps
        .iter()
        .filter_map(|step| match step {
            adi_agents::Step::Event {
                event_type,
                metadata,
                ..
            } if event_type == "message.reaction" => parse_reaction_metadata(metadata),
            _ => None,
        })
        .collect()
}

fn extract_step_reactions_remote(steps: &[AgentStep]) -> Vec<ParsedAgentReaction> {
    steps
        .iter()
        .filter_map(|step| match step {
            AgentStep::Event {
                event_type,
                metadata,
                ..
            } if event_type == "message.reaction" => parse_reaction_metadata(metadata),
            _ => None,
        })
        .collect()
}

/// Parse one `[[react:...]]` or `[[unreact:...]]` directive body (without outer brackets).
fn parse_inline_reaction_body(body: &str, remove: bool) -> Option<ParsedAgentReaction> {
    let trimmed = body.trim();
    if trimmed.is_empty() {
        return None;
    }
    if let Some((first, second)) = trimmed.split_once(':') {
        let msg_id = first.trim();
        let emoji = valid_reaction_emoji(second)?;
        let message_id = (!msg_id.is_empty()).then(|| msg_id.to_string());
        return Some(ParsedAgentReaction {
            message_id,
            emoji: emoji.to_string(),
            remove,
        });
    }
    let emoji = valid_reaction_emoji(trimmed)?;
    Some(ParsedAgentReaction {
        message_id: None,
        emoji: emoji.to_string(),
        remove,
    })
}

/// Extract and strip inline `[[react:<message_id>:<emoji>]]`, `[[react:<emoji>]]`,
/// `[[unreact:<message_id>:<emoji>]]`, and `[[unreact:<emoji>]]` directives from an agent's reply,
/// ignoring fenced code blocks and inline code spans.
fn extract_inline_reactions(text: &str) -> (String, Vec<ParsedAgentReaction>) {
    let mut cleaned = String::with_capacity(text.len());
    let mut reactions = Vec::new();
    let mut in_fence: Option<(char, usize)> = None;

    for segment in text.split_inclusive('\n') {
        let (line, newline) = match segment.strip_suffix('\n') {
            Some(l) => (l, "\n"),
            None => (segment, ""),
        };
        let trimmed_start = line.trim_start_matches(' ');
        let leading_spaces = line.len() - trimmed_start.len();

        if let Some((fence_ch, fence_len)) = in_fence {
            cleaned.push_str(segment);
            if leading_spaces <= 3 {
                let run = trimmed_start.chars().take_while(|&c| c == fence_ch).count();
                if run >= fence_len && trimmed_start[run..].trim().is_empty() {
                    in_fence = None;
                }
            }
            continue;
        }

        if leading_spaces <= 3
            && let Some(first) = trimmed_start.chars().next()
            && (first == '`' || first == '~')
        {
            let run = trimmed_start.chars().take_while(|&c| c == first).count();
            let info = &trimmed_start[run..];
            if run >= 3 && (first == '~' || !info.contains('`')) {
                in_fence = Some((first, run));
                cleaned.push_str(segment);
                continue;
            }
        }

        let mut line_out = String::with_capacity(line.len());
        let mut line_had_directive = false;
        let bytes = line.as_bytes();
        let mut i = 0;
        while i < bytes.len() {
            // Preserve inline code spans untouched.
            if bytes[i] == b'`' {
                let mut k = 0;
                while i + k < bytes.len() && bytes[i + k] == b'`' {
                    k += 1;
                }
                let mut j = i + k;
                let mut found_close = None;
                while j < bytes.len() {
                    if bytes[j] == b'`' {
                        let mut close_k = 0;
                        while j + close_k < bytes.len() && bytes[j + close_k] == b'`' {
                            close_k += 1;
                        }
                        if close_k == k {
                            found_close = Some(j + close_k);
                            break;
                        }
                        j += close_k;
                    } else {
                        let ch = line[j..].chars().next().unwrap_or(' ');
                        j += ch.len_utf8();
                    }
                }
                let end = found_close.unwrap_or(i + k);
                line_out.push_str(&line[i..end]);
                i = end;
                continue;
            }

            let rest = &line[i..];
            let directive = if let Some(after) = rest.strip_prefix("[[react:") {
                Some((after, false, "[[react:".len()))
            } else if let Some(after) = rest.strip_prefix("[[unreact:") {
                Some((after, true, "[[unreact:".len()))
            } else {
                None
            };
            if let Some((after, remove, prefix_len)) = directive
                && let Some(rel_end) = after.find("]]")
                && let Some(parsed) = parse_inline_reaction_body(&after[..rel_end], remove)
            {
                reactions.push(parsed);
                line_had_directive = true;
                i += prefix_len + rel_end + 2;
                continue;
            }

            let ch = rest.chars().next().unwrap_or(' ');
            line_out.push(ch);
            i += ch.len_utf8();
        }

        if line_had_directive && line_out.trim().is_empty() {
            continue;
        }
        if line_had_directive {
            cleaned.push_str(line_out.trim());
        } else {
            cleaned.push_str(&line_out);
        }
        cleaned.push_str(newline);
    }

    (cleaned.trim().to_string(), reactions)
}

fn default_agent_reaction_target_id(
    room: &CustomChatRoom,
    agent: &str,
    source: Option<&str>,
) -> Option<String> {
    let is_self = |msg: &CustomChatMessage| {
        msg.sender_kind == CustomChatParticipantKind::Agent
            && msg.sender_id.eq_ignore_ascii_case(agent)
            && match (msg.sender_source.as_deref(), source) {
                (Some(a), Some(b)) => a.eq_ignore_ascii_case(b),
                (None, None) => true,
                _ => false,
            }
    };
    room.messages
        .iter()
        .rev()
        .find(|m| m.sender_id != CUSTOM_CHAT_SYSTEM_SENDER_ID && !is_self(m))
        .or_else(|| {
            room.messages
                .iter()
                .rev()
                .find(|m| m.sender_id != CUSTOM_CHAT_SYSTEM_SENDER_ID)
        })
        .map(|m| m.id.clone())
}

fn apply_agent_reactions(
    room: &mut CustomChatRoom,
    agent: &str,
    source: Option<&str>,
    reactions: &[ParsedAgentReaction],
) -> bool {
    if reactions.is_empty() {
        return false;
    }
    let reactor_id = custom_chat_agent_reactor_id(agent, source);
    let mut mutated = false;
    for item in reactions {
        let target_id = match item.message_id.as_deref() {
            Some(id) => id.to_string(),
            None => match default_agent_reaction_target_id(room, agent, source) {
                Some(id) => id,
                None => continue,
            },
        };
        if let Ok(true) = set_custom_chat_message_reaction(
            room,
            &reactor_id,
            &target_id,
            &item.emoji,
            item.remove,
        ) {
            mutated = true;
        }
    }
    mutated
}

/// Toggle an emoji reaction by `sender` (or any confirmed sibling) on `message_id` inside `room`.
///
/// Returns `Ok(true)` when the message's reactions changed, or `Err((status, msg))`.
pub fn apply_custom_chat_message_reaction(
    room: &mut CustomChatRoom,
    sender: Option<FleetSender<'_>>,
    message_id: &str,
    emoji: &str,
) -> Result<bool, (u16, String)> {
    let viewer_id = custom_chat_viewer_id(sender);
    apply_custom_chat_message_reaction_for_ids(
        room,
        &viewer_id,
        &[viewer_id.clone()],
        message_id,
        emoji,
    )
}

/// Same as [`apply_custom_chat_message_reaction`], recognizing any confirmed sibling id in
/// `viewer_ids` as the same reactor.
pub fn apply_custom_chat_message_reaction_for_ids(
    room: &mut CustomChatRoom,
    viewer_id: &str,
    viewer_ids: &[String],
    message_id: &str,
    emoji: &str,
) -> Result<bool, (u16, String)> {
    let message_id = message_id.trim();
    if message_id.is_empty() {
        return Err((400, "message_id is required".to_string()));
    }
    let Some(emoji) = valid_reaction_emoji(emoji) else {
        return Err((400, "valid reaction emoji is required".to_string()));
    };
    let Some(idx) = room.messages.iter().position(|m| m.id == message_id) else {
        return Err((404, "message not found".to_string()));
    };
    if room.messages[idx].sender_id == CUSTOM_CHAT_SYSTEM_SENDER_ID {
        return Err((400, "cannot react to system notices".to_string()));
    }

    let reactions = &mut room.messages[idx].reactions;
    if let Some(pos) = reactions.iter().position(|r| r.emoji == emoji) {
        if let Some(user_pos) = reactions[pos]
            .users
            .iter()
            .position(|u| viewer_ids.iter().any(|vid| u.eq_ignore_ascii_case(vid)))
        {
            reactions[pos].users.remove(user_pos);
            if reactions[pos].users.is_empty() {
                reactions.remove(pos);
            }
        } else {
            reactions[pos].users.push(viewer_id.to_string());
        }
    } else {
        if reactions.len() >= MAX_REACTIONS_PER_MESSAGE {
            return Err((
                400,
                "too many distinct reactions on this message".to_string(),
            ));
        }
        reactions.push(CustomChatReaction {
            emoji: emoji.to_string(),
            users: vec![viewer_id.to_string()],
        });
    }
    Ok(true)
}

/// Resolve `(sender_id, sender_label)` applying the caller's server `UserProfile` when available.
#[must_use]
pub fn custom_chat_sender_info_for_config(
    config: &Config,
    sender: Option<FleetSender<'_>>,
    override_label: Option<&str>,
) -> (String, String) {
    let (id, fallback_label) = custom_chat_sender_info(sender, override_label);
    let label = super::user_profiles::user_profile_preferred_label(config, sender)
        .unwrap_or(fallback_label);
    (id, label)
}

/// Append a human message to `room` and advance `room.updated_at`.
pub fn append_custom_chat_human_message(
    room: &mut CustomChatRoom,
    sender: Option<FleetSender<'_>>,
    override_label: Option<&str>,
    text: &str,
) {
    append_custom_chat_human_message_with_reply(room, sender, override_label, text, None);
}

/// Append a human message (optionally replying to an earlier message in `room`).
pub fn append_custom_chat_human_message_with_reply(
    room: &mut CustomChatRoom,
    sender: Option<FleetSender<'_>>,
    override_label: Option<&str>,
    text: &str,
    reply_to_id: Option<&str>,
) {
    let (sender_id, sender_label) = custom_chat_sender_info(sender, override_label);
    append_custom_chat_human_message_resolved(
        room,
        sender,
        sender_id,
        sender_label,
        text,
        reply_to_id,
        Vec::new(),
    );
}

/// Append a human message using the caller's server `UserProfile` display name / username when set.
pub fn append_custom_chat_human_message_for_config(
    config: &Config,
    room: &mut CustomChatRoom,
    sender: Option<FleetSender<'_>>,
    override_label: Option<&str>,
    text: &str,
    reply_to_id: Option<&str>,
) {
    append_custom_chat_human_message_with_attachments_for_config(
        config,
        room,
        sender,
        override_label,
        text,
        reply_to_id,
        Vec::new(),
    );
}

/// Append a human message with optional file attachments, using the caller's server `UserProfile`.
pub fn append_custom_chat_human_message_with_attachments_for_config(
    config: &Config,
    room: &mut CustomChatRoom,
    sender: Option<FleetSender<'_>>,
    override_label: Option<&str>,
    text: &str,
    reply_to_id: Option<&str>,
    attachments: Vec<AgentAttachment>,
) {
    let (sender_id, sender_label) =
        custom_chat_sender_info_for_config(config, sender, override_label);
    append_custom_chat_human_message_resolved(
        room,
        sender,
        sender_id,
        sender_label,
        text,
        reply_to_id,
        attachments,
    );
}

fn append_custom_chat_human_message_resolved(
    room: &mut CustomChatRoom,
    sender: Option<FleetSender<'_>>,
    sender_id: String,
    sender_label: String,
    text: &str,
    reply_to_id: Option<&str>,
    attachments: Vec<AgentAttachment>,
) {
    let sender_source = sender
        .map(|s| s.petname.trim())
        .filter(|s| !s.is_empty())
        .map(ToString::to_string);
    let reply_to = build_reply_ref(room, reply_to_id);
    let at = custom_chat_now_ms();
    room.messages.push(CustomChatMessage {
        id: format!("msg-{}", uuid::Uuid::new_v4().simple()),
        sender_kind: CustomChatParticipantKind::User,
        sender_id,
        sender_label,
        sender_source,
        text: text.to_string(),
        at,
        run_id: None,
        reply_to,
        edited_at: None,
        attachments,
        reactions: Vec::new(),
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
            if turn.pending && turn.role == "assistant" {
                let pending_reactions = extract_step_reactions_remote(&turn.steps);
                if apply_agent_reactions(room, &agent, source.as_deref(), &pending_reactions) {
                    mutated = true;
                }
            }
            break;
        }
        synced_seq = seq + 1;
        mutated = true;
        if turn.role == "assistant" {
            let mut turn_reactions = extract_step_reactions_remote(&turn.steps);
            let (cleaned_text, inline_reactions) = extract_inline_reactions(&turn.text);
            turn_reactions.extend(inline_reactions);
            let _ = apply_agent_reactions(room, &agent, source.as_deref(), &turn_reactions);

            let body = cleaned_text.trim();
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
                    reply_to: None,
                    edited_at: None,
                    attachments: Vec::new(),
                    reactions: Vec::new(),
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
/// into `room.messages`, and return `(mutated, running_local_agent_keys, pending_questions)`.
pub fn sync_local_room_agent_turns_detailed(
    store: &Agents,
    room: &mut CustomChatRoom,
) -> (bool, Vec<String>, Vec<CustomChatPendingQuestion>) {
    let mut mutated = false;
    let mut running_agents = Vec::new();
    let mut pending_questions = Vec::new();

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
        if let Some(ask) = store.pending_question(&agent.name, &run_id) {
            pending_questions.push(CustomChatPendingQuestion {
                agent: agent_name.clone(),
                source: None,
                run_id: run_id.clone(),
                headline: ask.headline(),
            });
        }

        let agent_label = agent_label_for(room, &agent_name, None);
        let turns = store.transcript(&agent, &run_id);
        for (seq, turn) in turns.into_iter().enumerate() {
            if seq < synced_seq {
                continue;
            }
            if turn.pending || turn.queued {
                if turn.pending && turn.role == "assistant" {
                    let pending_reactions = extract_step_reactions_local(&turn.steps);
                    if apply_agent_reactions(room, &agent_name, None, &pending_reactions) {
                        mutated = true;
                    }
                }
                break;
            }
            synced_seq = seq + 1;
            mutated = true;
            if turn.role == "assistant" {
                let mut turn_reactions = extract_step_reactions_local(&turn.steps);
                let raw_text = if turn.markers.is_empty() {
                    adi_agents::marker::split(&turn.text).1.to_string()
                } else {
                    turn.text
                };
                let (cleaned_text, inline_reactions) = extract_inline_reactions(&raw_text);
                turn_reactions.extend(inline_reactions);
                let _ = apply_agent_reactions(room, &agent_name, None, &turn_reactions);

                let body = cleaned_text.trim();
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
                        reply_to: None,
                        edited_at: None,
                        attachments: Vec::new(),
                        reactions: Vec::new(),
                    });
                    if at > room.updated_at {
                        room.updated_at = at;
                    }
                }
            }
        }
        room.agent_links[idx].synced_turn_seq = synced_seq;
    }

    (mutated, running_agents, pending_questions)
}

/// Pull newly completed assistant turns from each **local** (`source == None`) linked agent run
/// into `room.messages`, and return `(mutated, running_local_agent_keys)`.
pub fn sync_local_room_agent_turns(
    store: &Agents,
    room: &mut CustomChatRoom,
) -> (bool, Vec<String>) {
    let (mutated, running_agents, _) = sync_local_room_agent_turns_detailed(store, room);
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
                let handle = custom_chat_mention_handle(p, &room.participants);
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

    let self_participant = CustomChatParticipant {
        kind: CustomChatParticipantKind::Agent,
        id: agent_name.to_string(),
        label: agent_name.to_string(),
        source: agent_source.map(ToString::to_string),
    };
    let self_handle = custom_chat_mention_handle(&self_participant, &room.participants);
    let mut lines = Vec::new();
    lines.push(format!(
        "[Custom Chat: \"{}\" | id: {} | Participants: {}]",
        room.title, room.id, participants_line
    ));
    if is_first {
        lines.push(format!(
            "You are @{self_handle} participating in this shared custom chat room. Reply concisely and directly to the room. You can tag another participating agent with @handle (or @all) to ask them to respond. You can react to messages with an emoji using the `React` tool (pass `message_id` from the `[msg-...]` prefix) or inline `[[react:<message_id>:<emoji>]]` / `[[react:<emoji>]]`; if you only want to react without posting a message, omit text."
        ));
    }
    lines.push(String::new());

    for msg in &room.messages[window_start..] {
        let prefix = match msg.sender_kind {
            CustomChatParticipantKind::Agent if msg.sender_id == CUSTOM_CHAT_SYSTEM_SENDER_ID => {
                "[System]".to_string()
            }
            CustomChatParticipantKind::Agent => {
                let p = CustomChatParticipant {
                    kind: CustomChatParticipantKind::Agent,
                    id: msg.sender_id.clone(),
                    label: msg.sender_label.clone(),
                    source: msg.sender_source.clone(),
                };
                format!("@{}", custom_chat_mention_handle(&p, &room.participants))
            }
            CustomChatParticipantKind::User => msg.sender_label.clone(),
        };
        let body = if msg.attachments.is_empty() {
            msg.text.clone()
        } else {
            let names: Vec<&str> = msg
                .attachments
                .iter()
                .map(|a| {
                    let trimmed = a.name.trim();
                    if trimmed.is_empty() {
                        a.id.as_str()
                    } else {
                        trimmed
                    }
                })
                .collect();
            let note = format!("[Attached: {}]", names.join(", "));
            if msg.text.trim().is_empty() {
                note
            } else {
                format!("{} {note}", msg.text)
            }
        };
        let reactions_suffix = if msg.reactions.is_empty() {
            String::new()
        } else {
            let summary = msg
                .reactions
                .iter()
                .map(|r| {
                    if r.users.len() > 1 {
                        format!("{}×{}", r.emoji, r.users.len())
                    } else {
                        r.emoji.clone()
                    }
                })
                .collect::<Vec<_>>()
                .join(" ");
            format!(" [reactions: {summary}]")
        };
        let id_prefix = if msg.sender_id == CUSTOM_CHAT_SYSTEM_SENDER_ID {
            String::new()
        } else {
            format!("[{}] ", msg.id)
        };
        if let Some(reply) = &msg.reply_to {
            let quoted: String = reply.text.chars().take(120).collect();
            lines.push(format!(
                "{id_prefix}{prefix} (replying to {}: \"{quoted}\"): {body}{reactions_suffix}",
                reply.sender_label
            ));
        } else {
            lines.push(format!("{id_prefix}{prefix}: {body}{reactions_suffix}"));
        }
    }

    lines.join("\n")
}

/// Dispatch a message to a **local** (`source == None`) agent in `room`, applying caller
/// `user_scope` (BYO secret leases) and fleet `owner_instructions`.
pub fn dispatch_local_custom_chat_agent_scoped(
    store: &Agents,
    room: &mut CustomChatRoom,
    agent_name: &str,
    markers: &[Marker],
    sender: Option<FleetSender<'_>>,
    user_scope: Option<&str>,
) -> Result<(), String> {
    let existing_idx = room
        .agent_links
        .iter()
        .position(|link| link.agent == agent_name && link.source.is_none());

    if let Some(idx) = existing_idx {
        let run_id = room.agent_links[idx].run_id.clone();
        let start_idx = room.agent_links[idx].last_prompted_msg_idx;
        let prompt = build_custom_chat_prompt(room, agent_name, None, start_idx, false);
        let attachment_ids = custom_chat_window_attachment_ids(room, start_idx);
        let forwarded_ids: &[String] =
            if !attachment_ids.is_empty() && store.run_takes_images(agent_name, &run_id) {
                &attachment_ids
            } else {
                &[]
            };
        match store.reply_as(
            agent_name,
            &run_id,
            &prompt,
            forwarded_ids,
            markers,
            adi_agents::store::QueueMode::Asap,
        ) {
            Ok(_) => {
                room.agent_links[idx].last_prompted_msg_idx = room.messages.len();
                return Ok(());
            }
            Err(AgentError::NotFound(_)) => {
                // Only fall back to launching a fresh run when the prior run no longer exists.
            }
            Err(err) => {
                return Err(format!("could not reply to @{agent_name}: {err}"));
            }
        }
    }

    let prompt = build_custom_chat_prompt(room, agent_name, None, 0, true);
    let attachment_ids = custom_chat_window_attachment_ids(room, 0);
    let launched_by = attribute_human(store.config(), adi_agents::launcher::HUMAN, sender);
    let owner_instructions = custom_chat_owner_instructions(store.config(), sender);
    let lease = custom_chat_lease_for(store, agent_name, user_scope);
    let launch_res = store.launch_async(
        agent_name,
        &prompt,
        &adi_agents::LaunchOptions {
            launched_by: Some(&launched_by),
            owner_instructions: owner_instructions.as_deref(),
            image_ids: &attachment_ids,
            markers,
            lease: lease.clone(),
            ..adi_agents::LaunchOptions::default()
        },
    );
    let launch = match launch_res {
        Err(AgentError::Unsupported(_)) if !attachment_ids.is_empty() => store
            .launch_async(
                agent_name,
                &prompt,
                &adi_agents::LaunchOptions {
                    launched_by: Some(&launched_by),
                    owner_instructions: owner_instructions.as_deref(),
                    markers,
                    lease,
                    ..adi_agents::LaunchOptions::default()
                },
            )
            .map_err(|e| format!("could not launch @{agent_name}: {e}"))?,
        other => other.map_err(|e| format!("could not launch @{agent_name}: {e}"))?,
    };

    let run_id = match launch {
        adi_agents::Launch::Process { run_id, .. } => run_id,
        adi_agents::Launch::Pty { .. } => {
            return Err(format!(
                "@{agent_name} uses an interactive PTY backend and cannot participate in custom chat transcripts"
            ));
        }
    };
    if run_id.trim().is_empty() {
        return Err(format!(
            "@{agent_name} launched without a conversation run id"
        ));
    }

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
    Ok(())
}

/// Dispatch a message to a **local** (`source == None`) agent in `room` (default local scope).
pub fn dispatch_local_custom_chat_agent(
    store: &Agents,
    room: &mut CustomChatRoom,
    agent_name: &str,
    markers: &[Marker],
) -> Result<(), String> {
    dispatch_local_custom_chat_agent_scoped(store, room, agent_name, markers, None, None)
}

#[must_use]
pub fn custom_chat_summary_of(
    room: &CustomChatRoom,
    running_agents: Vec<String>,
) -> CustomChatSummary {
    custom_chat_summary_with_unread(room, running_agents, 0)
}

#[must_use]
pub fn custom_chat_summary_with_unread(
    room: &CustomChatRoom,
    running_agents: Vec<String>,
    unread_count: usize,
) -> CustomChatSummary {
    CustomChatSummary {
        id: room.id.clone(),
        title: room.title.clone(),
        participants: room.participants.clone(),
        message_count: room.messages.len(),
        unread_count,
        last_message: room.messages.last().cloned(),
        running_agents,
        hidden: room.hidden,
        escalation_id: room.escalation_id.clone(),
        created_at: room.created_at,
        updated_at: room.updated_at,
    }
}

#[must_use]
pub fn custom_chat_summary_for_viewer(
    room: &CustomChatRoom,
    running_agents: Vec<String>,
    viewer_id: &str,
    read_state: &super::chat_reads::ChatReadState,
) -> CustomChatSummary {
    custom_chat_summary_for_viewer_ids(room, running_agents, &[viewer_id.to_string()], read_state)
}

#[must_use]
pub fn custom_chat_summary_for_viewer_ids(
    room: &CustomChatRoom,
    running_agents: Vec<String>,
    viewer_ids: &[String],
    read_state: &super::chat_reads::ChatReadState,
) -> CustomChatSummary {
    let unread_count = if room.hidden {
        0
    } else {
        super::chat_reads::unread_messages_in_room_for_ids(room, viewer_ids, read_state)
    };
    custom_chat_summary_with_unread(room, running_agents, unread_count)
}

/// `GET /api/custom-chats` — list all custom chat rooms ordered by most recently updated (local-only sync).
#[must_use]
pub fn custom_chats_list(store: &Agents) -> Response {
    let mut rooms = match list_custom_chat_rooms(store.config()) {
        Ok(rooms) => rooms,
        Err(e) => return error(500, &e),
    };
    let read_state =
        super::chat_reads::load_chat_read_state(store.config(), "local").unwrap_or_default();
    let mut summaries = Vec::with_capacity(rooms.len());
    for room in &mut rooms {
        let (mutated, running_agents) = sync_local_room_agent_turns(store, room);
        if mutated {
            let _ = save_custom_chat_room(store.config(), room);
        }
        summaries.push(custom_chat_summary_for_viewer(
            room,
            running_agents,
            "local",
            &read_state,
        ));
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
    let (mutated, running_agents, pending_questions) =
        sync_local_room_agent_turns_detailed(store, &mut room);
    if mutated {
        let _ = save_custom_chat_room(store.config(), &room);
    }
    ok_json(&CustomChatRoomViewEnvelope {
        view: CustomChatRoomView {
            room,
            running_agents,
        },
        dispatch_errors: Vec::new(),
        sync_errors: Vec::new(),
        pending_questions,
        viewer_id: Some("local".to_string()),
        viewer_siblings: super::siblings::sibling_member_ids(store.config(), None),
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
        escalation_id: None,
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
    let attachments = resolve_custom_chat_attachments(store, &req.attachments);
    if text.is_empty() && attachments.is_empty() {
        return error(400, "message text or attachments are required");
    }

    let mut room = match load_custom_chat_room(store.config(), id) {
        Ok(Some(room)) => room,
        Ok(None) => return error(404, &format!("custom chat “{id}” not found")),
        Err(e) => return error(500, &e),
    };
    if !custom_chat_sender_allowed(store.config(), &room, sender) {
        return error(403, "you are not a participant in this custom chat");
    }

    let (synced_mutated, mut running_agents, pending_questions) =
        sync_local_room_agent_turns_detailed(store, &mut room);
    let pre_human_snapshot = room.clone();
    append_custom_chat_human_message_with_attachments_for_config(
        store.config(),
        &mut room,
        sender,
        req.sender_label.as_deref(),
        text,
        req.reply_to_id.as_deref(),
        attachments.clone(),
    );
    claim_custom_chat_attachments(store, &room.id, &attachments);

    let triggered = select_triggered_agents(&room.participants, text);
    let triggered_count = triggered.len();
    let markers = custom_chat_sender_markers(sender);
    let scope = custom_chat_user_scope(store.config(), sender);
    let mut dispatch_errors = Vec::new();
    let mut dispatched_count = 0usize;
    for participant in triggered {
        if participant.source.is_some() {
            dispatch_errors.push(format!(
                "remote agent @{} requires the async multimachine host",
                custom_chat_agent_key(&participant.id, participant.source.as_deref())
            ));
            continue;
        }
        match dispatch_local_custom_chat_agent_scoped(
            store,
            &mut room,
            &participant.id,
            &markers,
            sender,
            scope.as_deref(),
        ) {
            Ok(()) => {
                dispatched_count += 1;
                let key = custom_chat_agent_key(&participant.id, None);
                if !running_agents.contains(&key) {
                    running_agents.push(key);
                }
            }
            Err(err) => dispatch_errors.push(err),
        }
    }

    // On total dispatch failure, do not persist the human message so client retries never
    // duplicate it; still persist any prior synced agent turns.
    if triggered_count > 0 && dispatched_count == 0 && !dispatch_errors.is_empty() {
        if synced_mutated {
            let _ = save_custom_chat_room(store.config(), &pre_human_snapshot);
        }
        return error(502, &dispatch_errors.join("; "));
    }

    if let Err(e) = save_custom_chat_room(store.config(), &room) {
        return error(500, &e);
    }

    let viewer_id = custom_chat_viewer_id(sender);
    let canonical_id = super::siblings::canonical_sibling_viewer_id(store.config(), sender);
    let viewer_siblings = super::siblings::sibling_member_ids(store.config(), sender);
    if let Some(last) = room.messages.last() {
        let _ = super::chat_reads::record_custom_chat_read(
            store.config(),
            &canonical_id,
            &room.id,
            Some(last.id.clone()),
            last.at,
        );
    }

    ok_json(&CustomChatRoomViewEnvelope {
        view: CustomChatRoomView {
            room,
            running_agents,
        },
        dispatch_errors,
        sync_errors: Vec::new(),
        pending_questions,
        viewer_id: Some(viewer_id),
        viewer_siblings,
    })
}

/// `POST /api/custom-chats/message/edit` — edit an existing human message authored by `sender`
/// (local-only fallback handler for unit tests and direct calls).
#[must_use]
pub fn custom_chat_edit_message(
    store: &Agents,
    body: &[u8],
    sender: Option<FleetSender<'_>>,
) -> Response {
    let req = require!(body, EditCustomChatMessage);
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
    if !custom_chat_sender_allowed(store.config(), &room, sender) {
        return error(403, "you are not a participant in this custom chat");
    }

    let viewer_siblings = super::siblings::sibling_member_ids(store.config(), sender);
    let edited = match apply_custom_chat_message_edit_for_ids(
        &mut room,
        &viewer_siblings,
        &req.message_id,
        &req.text,
    ) {
        Ok(edited) => edited,
        Err((status, msg)) => return error(status, &msg),
    };

    let (synced, running_agents, pending_questions) =
        sync_local_room_agent_turns_detailed(store, &mut room);
    if (edited || synced)
        && let Err(e) = save_room_unlocked(store.config(), &room)
    {
        return error(500, &e);
    }

    ok_json(&CustomChatRoomViewEnvelope {
        view: CustomChatRoomView {
            room,
            running_agents,
        },
        dispatch_errors: Vec::new(),
        sync_errors: Vec::new(),
        pending_questions,
        viewer_id: Some(custom_chat_viewer_id(sender)),
        viewer_siblings,
    })
}

/// `POST /api/custom-chats/message/react` — toggle an emoji reaction on a message in `room`
/// (local-only fallback handler for unit tests and direct calls).
#[must_use]
pub fn custom_chat_react_message(
    store: &Agents,
    body: &[u8],
    sender: Option<FleetSender<'_>>,
) -> Response {
    let req = require!(body, ReactCustomChatMessage);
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
    if !custom_chat_sender_allowed(store.config(), &room, sender) {
        return error(403, "you are not a participant in this custom chat");
    }

    let viewer_id = custom_chat_viewer_id(sender);
    let viewer_siblings = super::siblings::sibling_member_ids(store.config(), sender);
    let reacted = match apply_custom_chat_message_reaction_for_ids(
        &mut room,
        &viewer_id,
        &viewer_siblings,
        &req.message_id,
        &req.emoji,
    ) {
        Ok(reacted) => reacted,
        Err((status, msg)) => return error(status, &msg),
    };

    let (synced, running_agents, pending_questions) =
        sync_local_room_agent_turns_detailed(store, &mut room);
    if (reacted || synced)
        && let Err(e) = save_room_unlocked(store.config(), &room)
    {
        return error(500, &e);
    }

    ok_json(&CustomChatRoomViewEnvelope {
        view: CustomChatRoomView {
            room,
            running_agents,
        },
        dispatch_errors: Vec::new(),
        sync_errors: Vec::new(),
        pending_questions,
        viewer_id: Some(viewer_id),
        viewer_siblings,
    })
}

/// `POST /api/custom-chats/update` — rename a custom chat room or update its participants.
#[must_use]
pub fn custom_chat_update(store: &Agents, body: &[u8]) -> Response {
    let req = require!(body, UpdateCustomChat);
    let id = req.id.trim().to_string();
    if !valid_custom_chat_id(&id) {
        return error(400, "invalid custom chat id");
    }

    let _guard = room_lock().lock().unwrap_or_else(|e| e.into_inner());
    let mut room = match load_room_unlocked(store.config(), &id) {
        Ok(Some(room)) => room,
        Ok(None) => return error(404, &format!("custom chat “{id}” not found")),
        Err(e) => return error(500, &e),
    };

    if let Err(msg) = apply_custom_chat_update(&mut room, req) {
        return error(400, &msg);
    }

    let (_, running_agents, pending_questions) =
        sync_local_room_agent_turns_detailed(store, &mut room);
    if let Err(e) = save_room_unlocked(store.config(), &room) {
        return error(500, &e);
    }
    ok_json(&CustomChatRoomViewEnvelope {
        view: CustomChatRoomView {
            room,
            running_agents,
        },
        dispatch_errors: Vec::new(),
        sync_errors: Vec::new(),
        pending_questions,
        viewer_id: Some("local".to_string()),
        viewer_siblings: super::siblings::sibling_member_ids(store.config(), None),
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
        Ok(()) => {
            store.delete_attachments_for(CUSTOM_CHAT_ATTACHMENT_OWNER, id);
            ok_json(&serde_json::json!({ "deleted": id }))
        }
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
                reply_to_id: None,
                attachments: Vec::new(),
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
        let first_id = after_msg.room.messages[0].id.clone();

        let replied = custom_chat_message(
            &store,
            serde_json::to_vec(&SendCustomChatMessage {
                id: room_id.clone(),
                text: "Checking in!".to_string(),
                sender_label: None,
                reply_to_id: Some(first_id.clone()),
                attachments: Vec::new(),
            })
            .expect("json")
            .as_slice(),
            None,
        );
        assert_eq!(replied.status, 200, "{}", replied.body);
        let after_reply: CustomChatRoomView = serde_json::from_str(&replied.body).expect("view");
        assert_eq!(after_reply.room.messages.len(), 2);
        let reply_ref = after_reply.room.messages[1]
            .reply_to
            .as_ref()
            .expect("reply_to");
        assert_eq!(reply_ref.id, first_id);
        assert_eq!(reply_ref.sender_label, "You");
        assert_eq!(reply_ref.text, "Hello Alice!");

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
        assert_eq!(fetched_view.room.messages.len(), 2);
        assert_eq!(
            fetched_view.room.messages[1]
                .reply_to
                .as_ref()
                .map(|r| r.id.as_str()),
            Some(first_id.as_str())
        );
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

    #[test]
    fn edit_message_enforces_ownership_updates_reply_quotes_and_merges_safely() {
        let store = scratch_agents("edit-msg");
        let created = custom_chat_create(
            &store,
            br#"{"title":"Edit Sync","participants":[{"kind":"user","id":"alice-laptop","label":"Alice"}]}"#,
        );
        assert_eq!(created.status, 200);
        let view: CustomChatRoomView = serde_json::from_str(&created.body).expect("view");
        let room_id = view.room.id;

        // Local user sends a message.
        let posted = custom_chat_message(
            &store,
            serde_json::to_vec(&SendCustomChatMessage {
                id: room_id.clone(),
                text: "Original text".to_string(),
                sender_label: None,
                reply_to_id: None,
                attachments: Vec::new(),
            })
            .expect("json")
            .as_slice(),
            None,
        );
        assert_eq!(posted.status, 200);
        let after_first: CustomChatRoomView = serde_json::from_str(&posted.body).expect("view");
        let first_id = after_first.room.messages[0].id.clone();
        assert_eq!(after_first.room.messages[0].edited_at, None);

        // Alice replies to the first message.
        let alice = FleetSender {
            petname: "alice-laptop",
            nickname: "Alice",
            user: "alice",
        };
        let replied = custom_chat_message(
            &store,
            serde_json::to_vec(&SendCustomChatMessage {
                id: room_id.clone(),
                text: "Replying to you".to_string(),
                sender_label: None,
                reply_to_id: Some(first_id.clone()),
                attachments: Vec::new(),
            })
            .expect("json")
            .as_slice(),
            Some(alice),
        );
        assert_eq!(replied.status, 200);
        let after_reply: CustomChatRoomView = serde_json::from_str(&replied.body).expect("view");
        let alice_msg_id = after_reply.room.messages[1].id.clone();

        // No-op edit does not set edited_at.
        let noop = custom_chat_edit_message(
            &store,
            serde_json::to_vec(&EditCustomChatMessage {
                id: room_id.clone(),
                message_id: first_id.clone(),
                text: "  Original text  ".to_string(),
            })
            .expect("json")
            .as_slice(),
            None,
        );
        assert_eq!(noop.status, 200);
        let after_noop: CustomChatRoomView = serde_json::from_str(&noop.body).expect("view");
        assert_eq!(after_noop.room.messages[0].edited_at, None);

        // Blank edit is rejected with 400.
        let blank = custom_chat_edit_message(
            &store,
            serde_json::to_vec(&EditCustomChatMessage {
                id: room_id.clone(),
                message_id: first_id.clone(),
                text: "   ".to_string(),
            })
            .expect("json")
            .as_slice(),
            None,
        );
        assert_eq!(blank.status, 400);

        // Unknown message returns 404.
        let unknown = custom_chat_edit_message(
            &store,
            serde_json::to_vec(&EditCustomChatMessage {
                id: room_id.clone(),
                message_id: "msg-does-not-exist".to_string(),
                text: "Hi".to_string(),
            })
            .expect("json")
            .as_slice(),
            None,
        );
        assert_eq!(unknown.status, 404);

        // Alice cannot edit local user's message; local user cannot edit Alice's message.
        let forbidden_alice = custom_chat_edit_message(
            &store,
            serde_json::to_vec(&EditCustomChatMessage {
                id: room_id.clone(),
                message_id: first_id.clone(),
                text: "Hijacked".to_string(),
            })
            .expect("json")
            .as_slice(),
            Some(alice),
        );
        assert_eq!(forbidden_alice.status, 403);

        let forbidden_local = custom_chat_edit_message(
            &store,
            serde_json::to_vec(&EditCustomChatMessage {
                id: room_id.clone(),
                message_id: alice_msg_id.clone(),
                text: "Hijacked".to_string(),
            })
            .expect("json")
            .as_slice(),
            None,
        );
        assert_eq!(forbidden_local.status, 403);

        // Local user edits their own message -> text, edited_at, and Alice's reply quote all update.
        let edited = custom_chat_edit_message(
            &store,
            serde_json::to_vec(&EditCustomChatMessage {
                id: room_id.clone(),
                message_id: first_id.clone(),
                text: "Updated text".to_string(),
            })
            .expect("json")
            .as_slice(),
            None,
        );
        assert_eq!(edited.status, 200, "{}", edited.body);
        let after_edit: CustomChatRoomView = serde_json::from_str(&edited.body).expect("view");
        assert_eq!(after_edit.room.messages[0].text, "Updated text");
        let first_edit_at = after_edit.room.messages[0].edited_at.expect("edited_at");
        assert_eq!(
            after_edit.room.messages[1]
                .reply_to
                .as_ref()
                .map(|r| r.text.as_str()),
            Some("Updated text")
        );

        // Alice can edit her own message.
        let alice_edit = custom_chat_edit_message(
            &store,
            serde_json::to_vec(&EditCustomChatMessage {
                id: room_id.clone(),
                message_id: alice_msg_id.clone(),
                text: "Replying with fix".to_string(),
            })
            .expect("json")
            .as_slice(),
            Some(alice),
        );
        assert_eq!(alice_edit.status, 200, "{}", alice_edit.body);
        let after_alice_edit: CustomChatRoomView =
            serde_json::from_str(&alice_edit.body).expect("view");
        assert_eq!(after_alice_edit.room.messages[1].text, "Replying with fix");
        assert!(after_alice_edit.room.messages[1].edited_at.is_some());

        // Merge with an older snapshot does NOT revert the newer edit, while a newer edit wins.
        let stale_snapshot = after_reply.room.clone();
        assert!(
            merge_and_save_custom_chat_room(store.config(), &stale_snapshot, &stale_snapshot)
                .expect("merge")
        );
        let after_stale = load_custom_chat_room(store.config(), &room_id)
            .expect("load")
            .expect("room");
        assert_eq!(after_stale.messages[0].text, "Updated text");
        assert_eq!(after_stale.messages[1].text, "Replying with fix");

        let mut newer = after_stale.clone();
        assert!(
            apply_custom_chat_message_edit(&mut newer, None, &first_id, "Updated twice")
                .expect("apply")
        );
        let second_edit_at = newer.messages[0].edited_at.expect("edited_at");
        assert!(second_edit_at > first_edit_at);
        assert!(
            merge_and_save_custom_chat_room(store.config(), &after_stale, &newer).expect("merge")
        );
        let reloaded = load_custom_chat_room(store.config(), &room_id)
            .expect("load")
            .expect("room");
        assert_eq!(reloaded.messages[0].text, "Updated twice");
        assert_eq!(
            reloaded.messages[1]
                .reply_to
                .as_ref()
                .map(|r| r.text.as_str()),
            Some("Updated twice")
        );
    }

    #[test]
    fn extract_mentions_skips_code_blocks_inline_code_and_npm_scopes() {
        let text = concat!(
            "Hey @alice, install @tanstack/react-query and `@inline-agent` or ``@double-tick``.\n",
            "```ts\n",
            "const x = '@fenced-backtick';\n",
            "// @all should not trigger here\n",
            "```\n",
            "~~~\n",
            "@fenced-tilde\n",
            "~~~\n",
            "Email bob@example.com or see [[adi:task:T-1@hetzner-nosh|Task]].\n",
            "Ping @local:adi-agent and @hetzner-nosh:adi-agent."
        );
        assert_eq!(
            extract_mentions(text),
            vec!["alice", "local:adi-agent", "hetzner-nosh:adi-agent"]
        );
    }

    #[test]
    fn local_mention_disambiguation_and_bare_local_first() {
        let multi = vec![
            agent("adi-agent", None),
            agent("adi-agent", Some("hetzner-nosh")),
            agent("adi-agent", Some("studio")),
            agent("ihor-base", Some("hetzner-nosh")),
        ];

        // @local:adi-agent matches ONLY the local agent.
        assert_eq!(
            keys(select_triggered_agents(
                &multi,
                "@local:adi-agent check this"
            )),
            vec!["adi-agent"]
        );

        // Bare @adi-agent prefers local-only instead of broadcasting to all remote copies.
        assert_eq!(
            keys(select_triggered_agents(&multi, "@adi-agent check this")),
            vec!["adi-agent"]
        );

        // @local:adi-agent excluded as self never falls back to remote copies.
        assert!(
            select_explicitly_mentioned_agents(
                &multi,
                "@local:adi-agent note to self",
                Some(("adi-agent", None))
            )
            .is_empty()
        );

        // Preferred handles disambiguate colliding local and remote agents.
        assert_eq!(
            custom_chat_mention_handle(&multi[0], &multi),
            "local:adi-agent"
        );
        assert_eq!(
            custom_chat_mention_handle(&multi[1], &multi),
            "hetzner-nosh:adi-agent"
        );
        assert_eq!(custom_chat_mention_handle(&multi[3], &multi), "ihor-base");
    }

    #[test]
    fn update_prunes_agent_links_for_removed_participants() {
        let store = scratch_agents("prune-links");
        let now = custom_chat_now_ms();
        let room = CustomChatRoom {
            id: "cc-prune".to_string(),
            title: "Team".to_string(),
            participants: vec![
                agent("alpha", None),
                agent("beta", Some("hetzner-nosh")),
                user("alice", "Alice"),
            ],
            messages: Vec::new(),
            agent_links: vec![
                CustomChatAgentLink {
                    agent: "alpha".to_string(),
                    source: None,
                    run_id: "run-1".to_string(),
                    synced_turn_seq: 2,
                    last_prompted_msg_idx: 1,
                },
                CustomChatAgentLink {
                    agent: "beta".to_string(),
                    source: Some("hetzner-nosh".to_string()),
                    run_id: "run-2".to_string(),
                    synced_turn_seq: 3,
                    last_prompted_msg_idx: 1,
                },
            ],
            hidden: false,
            escalation_id: None,
            created_at: now,
            updated_at: now,
        };
        save_custom_chat_room(store.config(), &room).expect("save");

        let resp = custom_chat_update(
            &store,
            serde_json::to_vec(&UpdateCustomChat {
                id: "cc-prune".to_string(),
                title: None,
                participants: Some(vec![agent("alpha", None), user("alice", "Alice")]),
                hidden: None,
            })
            .expect("json")
            .as_slice(),
        );
        assert_eq!(resp.status, 200, "{}", resp.body);
        let view: CustomChatRoomView = serde_json::from_str(&resp.body).expect("view");
        assert_eq!(view.room.agent_links.len(), 1);
        assert_eq!(view.room.agent_links[0].agent, "alpha");
    }

    #[test]
    fn sender_info_prevents_fleet_spoofing_and_sets_sender_source() {
        let sender = FleetSender {
            petname: "alice-laptop",
            nickname: "Alice",
            user: "alice",
        };
        let (id, label) = custom_chat_sender_info(Some(sender), Some("Spoofed Admin"));
        assert_eq!(id, "alice-laptop");
        assert_eq!(label, "Alice");

        let now = custom_chat_now_ms();
        let mut room = CustomChatRoom {
            id: "cc-sender".to_string(),
            title: "Room".to_string(),
            participants: vec![user("alice-laptop", "Alice")],
            messages: Vec::new(),
            agent_links: Vec::new(),
            hidden: false,
            escalation_id: None,
            created_at: now,
            updated_at: now,
        };
        append_custom_chat_human_message(&mut room, Some(sender), Some("Spoofed"), "hi");
        assert_eq!(room.messages[0].sender_id, "alice-laptop");
        assert_eq!(room.messages[0].sender_label, "Alice");
        assert_eq!(
            room.messages[0].sender_source.as_deref(),
            Some("alice-laptop")
        );
    }

    #[test]
    fn relay_rounds_do_not_exhaust_on_at_all_fanout() {
        let now = custom_chat_now_ms();
        let participants: Vec<CustomChatParticipant> = (1..=8)
            .map(|i| agent(&format!("agent-{i}"), None))
            .collect();
        let mut messages = vec![CustomChatMessage {
            id: "h-1".to_string(),
            sender_kind: CustomChatParticipantKind::User,
            sender_id: "local".to_string(),
            sender_label: "You".to_string(),
            sender_source: None,
            text: "@all status please".to_string(),
            at: now,
            run_id: None,
            reply_to: None,
            edited_at: None,
            attachments: Vec::new(),
            reactions: Vec::new(),
        }];
        for i in 1..=8 {
            messages.push(CustomChatMessage {
                id: format!("a-{i}"),
                sender_kind: CustomChatParticipantKind::Agent,
                sender_id: format!("agent-{i}"),
                sender_label: format!("agent-{i}"),
                sender_source: None,
                text: format!("Agent {i} is healthy."),
                at: now + i as u64,
                run_id: Some(format!("run-{i}")),
                reply_to: None,
                edited_at: None,
                attachments: Vec::new(),
                reactions: Vec::new(),
            });
        }
        let mut room = CustomChatRoom {
            id: "cc-fanout".to_string(),
            title: "Fanout".to_string(),
            participants,
            messages,
            agent_links: Vec::new(),
            hidden: false,
            escalation_id: None,
            created_at: now,
            updated_at: now,
        };
        // 8 agent replies with no @mentions => 0 relay rounds consumed!
        assert_eq!(relay_rounds_since_last_human(&room), 0);

        // One agent tagging another counts as 1 relay round.
        room.messages.push(CustomChatMessage {
            id: "a-9".to_string(),
            sender_kind: CustomChatParticipantKind::Agent,
            sender_id: "agent-1".to_string(),
            sender_label: "agent-1".to_string(),
            sender_source: None,
            text: "@agent-2 can you double check?".to_string(),
            at: now + 9,
            run_id: Some("run-1".to_string()),
            reply_to: None,
            edited_at: None,
            attachments: Vec::new(),
            reactions: Vec::new(),
        });
        assert_eq!(relay_rounds_since_last_human(&room), 1);
    }

    #[test]
    fn total_dispatch_failure_does_not_persist_duplicate_human_message() {
        let store = scratch_agents("total-fail");
        let created = custom_chat_create(
            &store,
            br#"{"title":"Missing","participants":[{"kind":"agent","id":"does-not-exist","label":"Ghost"}]}"#,
        );
        assert_eq!(created.status, 200);
        let view: CustomChatRoomView = serde_json::from_str(&created.body).expect("view");
        let room_id = view.room.id;

        let posted = custom_chat_message(
            &store,
            serde_json::to_vec(&SendCustomChatMessage {
                id: room_id.clone(),
                text: "hello ghost".to_string(),
                sender_label: None,
                reply_to_id: None,
                attachments: Vec::new(),
            })
            .expect("json")
            .as_slice(),
            None,
        );
        assert_eq!(posted.status, 502);

        let after = load_custom_chat_room(store.config(), &room_id)
            .expect("load")
            .expect("room");
        assert!(
            after.messages.is_empty(),
            "human message should not be persisted on total dispatch failure"
        );
    }

    /// `room_lock` holds off this process only. A second adi-app on the same store saves without
    /// waiting for it, as the threads here do.
    #[test]
    fn saves_by_two_processes_at_once_all_succeed_and_only_whole_rooms_are_read() {
        let dir = tempfile::tempdir().expect("tempdir");
        let config = Config::with_root(dir.path());
        // Each of a length of its own, so that any mix of two shows.
        let rooms: Vec<CustomChatRoom> = (1..=8)
            .map(|n| CustomChatRoom {
                id: "cc-shared".to_string(),
                title: n.to_string().repeat(n * 1000),
                participants: vec![user("alice", "Alice")],
                messages: Vec::new(),
                agent_links: Vec::new(),
                hidden: false,
                escalation_id: None,
                created_at: 1,
                updated_at: 1,
            })
            .collect();
        save_room_unlocked(&config, &rooms[0]).expect("first save");

        std::thread::scope(|scope| {
            let writers: Vec<_> = rooms
                .iter()
                .map(|room| {
                    scope.spawn(|| {
                        for _ in 0..100 {
                            save_room_unlocked(&config, room).expect("save");
                        }
                    })
                })
                .collect();
            while writers.iter().any(|writer| !writer.is_finished()) {
                let read = load_room_unlocked(&config, "cc-shared")
                    .expect("a whole room")
                    .expect("a room");
                assert!(
                    rooms.contains(&read),
                    "read a title of {} bytes that is not one whole save",
                    read.title.len()
                );
            }
        });
    }

    #[test]
    fn file_attachments_persist_claim_quote_prompt_edit_and_cleanup_on_delete() {
        let store = scratch_agents("attachments");
        let created = custom_chat_create(
            &store,
            br#"{"title":"Files Room","participants":[{"kind":"user","id":"alice","label":"Alice"}]}"#,
        );
        assert_eq!(created.status, 200);
        let view: CustomChatRoomView = serde_json::from_str(&created.body).expect("view");
        let room_id = view.room.id;

        // Upload two files into the attachment store.
        let pdf = store
            .store_attachment("Q4 Report.pdf", "application/pdf", b"%PDF-1.7 test")
            .expect("pdf");
        let img = store
            .store_attachment("chart.png", "image/png", b"\x89PNG\r\n\x1a\n")
            .expect("img");

        // Reject completely empty message with unknown attachment id.
        let empty = custom_chat_message(
            &store,
            serde_json::to_vec(&SendCustomChatMessage {
                id: room_id.clone(),
                text: "   ".to_string(),
                sender_label: None,
                reply_to_id: None,
                attachments: vec!["nonexistent-id".to_string()],
            })
            .expect("json")
            .as_slice(),
            None,
        );
        assert_eq!(empty.status, 400);

        // File-only message (empty text) succeeds and records attachment metadata.
        let posted = custom_chat_message(
            &store,
            serde_json::to_vec(&SendCustomChatMessage {
                id: room_id.clone(),
                text: String::new(),
                sender_label: None,
                reply_to_id: None,
                attachments: vec![pdf.id.clone(), img.id.clone()],
            })
            .expect("json")
            .as_slice(),
            None,
        );
        assert_eq!(posted.status, 200, "{}", posted.body);
        let after_post: CustomChatRoomView = serde_json::from_str(&posted.body).expect("view");
        assert_eq!(after_post.room.messages.len(), 1);
        let first = &after_post.room.messages[0];
        assert_eq!(first.text, "");
        assert_eq!(first.attachments.len(), 2);
        assert_eq!(first.attachments[0].name, "Q4 Report.pdf");
        assert_eq!(first.attachments[1].name, "chart.png");

        // Reply to the file-only message uses an attachment preview snippet.
        let replied = custom_chat_message(
            &store,
            serde_json::to_vec(&SendCustomChatMessage {
                id: room_id.clone(),
                text: "Got them, thanks!".to_string(),
                sender_label: None,
                reply_to_id: Some(first.id.clone()),
                attachments: Vec::new(),
            })
            .expect("json")
            .as_slice(),
            None,
        );
        assert_eq!(replied.status, 200, "{}", replied.body);
        let after_reply: CustomChatRoomView = serde_json::from_str(&replied.body).expect("view");
        let quote = after_reply.room.messages[1]
            .reply_to
            .as_ref()
            .expect("reply_to");
        assert_eq!(quote.text, "📎 2 files");

        // Agent prompt includes attachment names.
        let prompt = build_custom_chat_prompt(&after_reply.room, "helper", None, 0, true);
        assert!(
            prompt.contains("[Attached: Q4 Report.pdf, chart.png]"),
            "prompt missing attachment summary: {prompt}"
        );

        // Editing caption on a message with attachments preserves attachments and updates quote.
        let edited = custom_chat_edit_message(
            &store,
            serde_json::to_vec(&EditCustomChatMessage {
                id: room_id.clone(),
                message_id: first.id.clone(),
                text: "Here is the Q4 report".to_string(),
            })
            .expect("json")
            .as_slice(),
            None,
        );
        assert_eq!(edited.status, 200, "{}", edited.body);
        let after_edit: CustomChatRoomView = serde_json::from_str(&edited.body).expect("view");
        assert_eq!(after_edit.room.messages[0].text, "Here is the Q4 report");
        assert_eq!(after_edit.room.messages[0].attachments.len(), 2);
        assert_eq!(
            after_edit.room.messages[1]
                .reply_to
                .as_ref()
                .map(|r| r.text.as_str()),
            Some("Here is the Q4 report")
        );

        // Claimed attachments are still readable, and deleting the room cleans them up.
        assert!(store.attachment(&pdf.id).is_some());
        assert!(store.attachment(&img.id).is_some());
        let deleted = custom_chat_delete(
            &store,
            serde_json::to_vec(&CustomChatRef {
                id: room_id.clone(),
            })
            .expect("json")
            .as_slice(),
        );
        assert_eq!(deleted.status, 200);
        assert!(store.attachment(&pdf.id).is_none());
        assert!(store.attachment(&img.id).is_none());
    }

    #[test]
    fn custom_chat_message_reactions_toggle_merge_and_validate() {
        let store = scratch_agents("reactions");
        let created = custom_chat_create(
            &store,
            serde_json::to_vec(&CreateCustomChat {
                title: "DM".to_string(),
                participants: vec![CustomChatParticipant {
                    kind: CustomChatParticipantKind::User,
                    id: "alice".to_string(),
                    label: "Alice".to_string(),
                    source: None,
                }],
            })
            .unwrap()
            .as_slice(),
        );
        assert_eq!(created.status, 200);
        let room_id = serde_json::from_str::<CustomChatRoomView>(&created.body)
            .unwrap()
            .room
            .id;

        let sent = custom_chat_message(
            &store,
            serde_json::to_vec(&SendCustomChatMessage {
                id: room_id.clone(),
                text: "Ship it!".to_string(),
                sender_label: None,
                reply_to_id: None,
                attachments: Vec::new(),
            })
            .unwrap()
            .as_slice(),
            None,
        );
        assert_eq!(sent.status, 200);
        let msg_id = serde_json::from_str::<CustomChatRoomView>(&sent.body)
            .unwrap()
            .room
            .messages[0]
            .id
            .clone();

        // Invalid emoji rejected.
        let invalid = custom_chat_react_message(
            &store,
            serde_json::to_vec(&ReactCustomChatMessage {
                id: room_id.clone(),
                message_id: msg_id.clone(),
                emoji: "   ".to_string(),
            })
            .unwrap()
            .as_slice(),
            None,
        );
        assert_eq!(invalid.status, 400);

        // Local user reacts with 👍.
        let r1 = custom_chat_react_message(
            &store,
            serde_json::to_vec(&ReactCustomChatMessage {
                id: room_id.clone(),
                message_id: msg_id.clone(),
                emoji: "👍".to_string(),
            })
            .unwrap()
            .as_slice(),
            None,
        );
        assert_eq!(r1.status, 200, "{}", r1.body);
        let v1: CustomChatRoomView = serde_json::from_str(&r1.body).unwrap();
        assert_eq!(
            v1.room.messages[0].reactions,
            vec![CustomChatReaction {
                emoji: "👍".to_string(),
                users: vec!["local".to_string()],
            }]
        );

        // Alice (fleet peer) also reacts with 👍 and 🔥.
        let alice = FleetSender {
            petname: "alice",
            nickname: "Alice",
            user: "alice",
        };
        let r2 = custom_chat_react_message(
            &store,
            serde_json::to_vec(&ReactCustomChatMessage {
                id: room_id.clone(),
                message_id: msg_id.clone(),
                emoji: "👍".to_string(),
            })
            .unwrap()
            .as_slice(),
            Some(alice),
        );
        assert_eq!(r2.status, 200, "{}", r2.body);
        let r3 = custom_chat_react_message(
            &store,
            serde_json::to_vec(&ReactCustomChatMessage {
                id: room_id.clone(),
                message_id: msg_id.clone(),
                emoji: "🔥".to_string(),
            })
            .unwrap()
            .as_slice(),
            Some(alice),
        );
        assert_eq!(r3.status, 200, "{}", r3.body);
        let v3: CustomChatRoomView = serde_json::from_str(&r3.body).unwrap();
        assert_eq!(
            v3.room.messages[0].reactions,
            vec![
                CustomChatReaction {
                    emoji: "👍".to_string(),
                    users: vec!["local".to_string(), "alice".to_string()],
                },
                CustomChatReaction {
                    emoji: "🔥".to_string(),
                    users: vec!["alice".to_string()],
                },
            ]
        );

        // Local user toggles 👍 off -> alice's 👍 remains.
        let r4 = custom_chat_react_message(
            &store,
            serde_json::to_vec(&ReactCustomChatMessage {
                id: room_id.clone(),
                message_id: msg_id.clone(),
                emoji: "👍".to_string(),
            })
            .unwrap()
            .as_slice(),
            None,
        );
        assert_eq!(r4.status, 200);
        let v4: CustomChatRoomView = serde_json::from_str(&r4.body).unwrap();
        assert_eq!(
            v4.room.messages[0].reactions,
            vec![
                CustomChatReaction {
                    emoji: "👍".to_string(),
                    users: vec!["alice".to_string()],
                },
                CustomChatReaction {
                    emoji: "🔥".to_string(),
                    users: vec!["alice".to_string()],
                },
            ]
        );

        // Alice toggles 🔥 off -> entry is removed completely.
        let r5 = custom_chat_react_message(
            &store,
            serde_json::to_vec(&ReactCustomChatMessage {
                id: room_id.clone(),
                message_id: msg_id.clone(),
                emoji: "🔥".to_string(),
            })
            .unwrap()
            .as_slice(),
            Some(alice),
        );
        assert_eq!(r5.status, 200);
        let v5: CustomChatRoomView = serde_json::from_str(&r5.body).unwrap();
        assert_eq!(v5.room.messages[0].reactions.len(), 1);
        assert_eq!(v5.room.messages[0].reactions[0].emoji, "👍");

        // merge_and_save_custom_chat_room persists reaction updates cleanly.
        let base = v5.room.clone();
        let mut updated = base.clone();
        assert!(apply_custom_chat_message_reaction(&mut updated, None, &msg_id, "🎉").unwrap());
        assert!(merge_and_save_custom_chat_room(store.config(), &base, &updated).unwrap());
        let reloaded = load_custom_chat_room(store.config(), &room_id)
            .unwrap()
            .unwrap();
        assert_eq!(reloaded.messages[0].reactions.len(), 2);
        assert_eq!(reloaded.messages[0].reactions[1].emoji, "🎉");
    }

    #[test]
    fn agent_reactions_apply_from_step_events_and_inline_directives() {
        let mut room = CustomChatRoom {
            id: "cc-agent-react".to_string(),
            title: "Team".to_string(),
            participants: vec![
                CustomChatParticipant {
                    kind: CustomChatParticipantKind::User,
                    id: "local".to_string(),
                    label: "You".to_string(),
                    source: None,
                },
                CustomChatParticipant {
                    kind: CustomChatParticipantKind::Agent,
                    id: "helper".to_string(),
                    label: "Helper".to_string(),
                    source: Some("hetzner".to_string()),
                },
            ],
            messages: vec![CustomChatMessage {
                id: "msg-1".to_string(),
                sender_kind: CustomChatParticipantKind::User,
                sender_id: "local".to_string(),
                sender_label: "You".to_string(),
                sender_source: None,
                text: "Ship it!".to_string(),
                at: 1_000,
                run_id: None,
                reply_to: None,
                edited_at: None,
                attachments: Vec::new(),
                reactions: Vec::new(),
            }],
            agent_links: vec![CustomChatAgentLink {
                agent: "helper".to_string(),
                source: Some("hetzner".to_string()),
                run_id: "run-1".to_string(),
                synced_turn_seq: 0,
                last_prompted_msg_idx: 1,
            }],
            hidden: false,
            escalation_id: None,
            created_at: 1_000,
            updated_at: 1_000,
        };

        // Prompt includes message id prefix and React instructions.
        let prompt = build_custom_chat_prompt(&room, "helper", Some("hetzner"), 0, true);
        assert!(prompt.contains("[msg-1] You: Ship it!"), "{prompt}");
        assert!(prompt.contains("`React`"), "{prompt}");

        let reaction_step = AgentStep::Event {
            name: "Reacted 🔥".to_string(),
            event_type: "message.reaction".to_string(),
            metadata: serde_json::json!({
                "emoji": "🔥",
                "message_id": "msg-1",
                "remove": false,
            }),
        };

        // Pending turn applies reaction idempotently without advancing synced_turn_seq.
        let pending_turn = AgentTurn {
            role: "assistant".to_string(),
            text: String::new(),
            seq: 0,
            at: 0,
            pending: true,
            queued: false,
            mode: crate::types::QueueMode::Regular,
            images: Vec::new(),
            steps: vec![reaction_step.clone()],
            metrics: None,
            markers: Vec::new(),
            reactions: Vec::new(),
        };
        assert!(apply_custom_chat_remote_turns(
            &mut room,
            0,
            &[pending_turn.clone()]
        ));
        assert_eq!(room.agent_links[0].synced_turn_seq, 0);
        assert_eq!(room.messages.len(), 1);
        assert_eq!(
            room.messages[0].reactions,
            vec![CustomChatReaction {
                emoji: "🔥".to_string(),
                users: vec!["agent:hetzner:helper".to_string()],
            }]
        );

        // Re-syncing the same pending turn is a no-op (idempotent).
        assert!(!apply_custom_chat_remote_turns(
            &mut room,
            0,
            &[pending_turn]
        ));

        // Settled silent reaction-only turn (via inline directive) adds 👍 without appending an empty bubble.
        let settled_silent = AgentTurn {
            role: "assistant".to_string(),
            text: "[[react:msg-1:👍]]".to_string(),
            seq: 0,
            at: 2_000,
            pending: false,
            queued: false,
            mode: crate::types::QueueMode::Regular,
            images: Vec::new(),
            steps: vec![reaction_step],
            metrics: None,
            markers: Vec::new(),
            reactions: Vec::new(),
        };
        assert!(apply_custom_chat_remote_turns(
            &mut room,
            0,
            &[settled_silent]
        ));
        assert_eq!(room.agent_links[0].synced_turn_seq, 1);
        assert_eq!(
            room.messages.len(),
            1,
            "silent reaction-only turn must not post an empty message bubble"
        );
        assert_eq!(
            room.messages[0].reactions,
            vec![
                CustomChatReaction {
                    emoji: "🔥".to_string(),
                    users: vec!["agent:hetzner:helper".to_string()],
                },
                CustomChatReaction {
                    emoji: "👍".to_string(),
                    users: vec!["agent:hetzner:helper".to_string()],
                },
            ]
        );

        // Inline directive inside code block is ignored; real directive alongside reply text is stripped.
        let settled_reply = AgentTurn {
            role: "assistant".to_string(),
            text: "[[unreact:msg-1:👍]] On it! Use `[[react:msg-1:🎉]]` in docs.".to_string(),
            seq: 1,
            at: 3_000,
            pending: false,
            queued: false,
            mode: crate::types::QueueMode::Regular,
            images: Vec::new(),
            steps: Vec::new(),
            metrics: None,
            markers: Vec::new(),
            reactions: Vec::new(),
        };
        assert!(apply_custom_chat_remote_turns(
            &mut room,
            0,
            &[settled_reply]
        ));
        assert_eq!(room.messages.len(), 2);
        assert_eq!(
            room.messages[1].text,
            "On it! Use `[[react:msg-1:🎉]]` in docs."
        );
        assert_eq!(
            room.messages[0].reactions,
            vec![CustomChatReaction {
                emoji: "🔥".to_string(),
                users: vec!["agent:hetzner:helper".to_string()],
            }]
        );

        // Prompt shows current reactions summary.
        let prompt2 = build_custom_chat_prompt(&room, "helper", Some("hetzner"), 0, false);
        assert!(prompt2.contains("[reactions: 🔥]"), "{prompt2}");
    }
}
