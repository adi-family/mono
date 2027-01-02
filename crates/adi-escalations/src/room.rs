//! Direct on-disk persistence helper for separate ADI escalation chat rooms
//! (`<config>/custom-chats/<room_id>.json`).
//!
//! Wire-compatible with `adi_webapp_api::types::CustomChatRoom`, allowing any process
//! (`adi-app`, `adi-mono mcp-serve`, `adi-mono escalations ...`) to create an escalation's
//! separate ADI chat room and append messages atomically without requiring an HTTP hop.

use std::path::PathBuf;
use std::sync::{Mutex, OnceLock};

use adi_config::Config;
use anyhow::Context as _;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::error::Result;
use crate::store::{new_id, now_ms};

const CUSTOM_CHATS_MODULE: &str = "custom-chats";
pub const SYSTEM_SENDER_ID: &str = "system";

fn lock() -> &'static Mutex<()> {
    static LOCK: OnceLock<Mutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| Mutex::new(()))
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct Participant {
    kind: String,
    id: String,
    #[serde(default)]
    label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    source: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct Message {
    id: String,
    sender_kind: String,
    sender_id: String,
    sender_label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    sender_source: Option<String>,
    text: String,
    at: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    run_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    reply_to: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    edited_at: Option<u64>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    attachments: Vec<Value>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    reactions: Vec<Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct Room {
    id: String,
    title: String,
    #[serde(default)]
    participants: Vec<Participant>,
    #[serde(default)]
    messages: Vec<Message>,
    #[serde(default)]
    agent_links: Vec<Value>,
    #[serde(default)]
    hidden: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    escalation_id: Option<String>,
    created_at: u64,
    updated_at: u64,
}

fn room_path(config: &Config, room_id: &str) -> PathBuf {
    config
        .module(CUSTOM_CHATS_MODULE)
        .dir()
        .join(format!("{room_id}.json"))
}

fn save_unlocked(config: &Config, room: &Room) -> Result<()> {
    let path = room_path(config, &room.id);
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let tmp = path.with_extension(format!("json.tmp.{}", now_ms()));
    let body = serde_json::to_string_pretty(room).context("serializing escalation chat room")?;
    std::fs::write(&tmp, body)?;
    std::fs::rename(&tmp, &path)?;
    Ok(())
}

fn load_unlocked(config: &Config, room_id: &str) -> Result<Option<Room>> {
    let path = room_path(config, room_id);
    match std::fs::read_to_string(&path) {
        Ok(raw) => Ok(Some(
            serde_json::from_str::<Room>(&raw)
                .with_context(|| format!("parsing {}", path.display()))?,
        )),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(crate::error::Error::Io(e)),
    }
}

/// Create a dedicated custom chat room for an escalation and append its opening message.
#[allow(clippy::too_many_arguments)]
pub fn create_escalation_room(
    config: &Config,
    room_id: &str,
    escalation_id: &str,
    title: &str,
    recipient_id: &str,
    recipient_label: &str,
    handler_agent: Option<&str>,
    sender_agent: &str,
    sender_run_id: Option<&str>,
    initial_text: &str,
) -> Result<()> {
    let _guard = lock()
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    let now = now_ms();
    let mut participants = vec![Participant {
        kind: "user".to_string(),
        id: recipient_id.to_string(),
        label: recipient_label.to_string(),
        source: None,
    }];
    if let Some(agent) = handler_agent.filter(|a| !a.trim().is_empty()) {
        participants.push(Participant {
            kind: "agent".to_string(),
            id: agent.to_string(),
            label: agent.to_string(),
            source: None,
        });
    }
    let room = Room {
        id: room_id.to_string(),
        title: title.to_string(),
        participants,
        messages: vec![Message {
            id: new_id("msg"),
            sender_kind: "agent".to_string(),
            sender_id: sender_agent.to_string(),
            sender_label: sender_agent.to_string(),
            sender_source: None,
            text: initial_text.to_string(),
            at: now,
            run_id: sender_run_id.map(ToString::to_string),
            reply_to: None,
            edited_at: None,
            attachments: Vec::new(),
            reactions: Vec::new(),
        }],
        agent_links: Vec::new(),
        hidden: false,
        escalation_id: Some(escalation_id.to_string()),
        created_at: now,
        updated_at: now,
    };
    save_unlocked(config, &room)
}

/// Create a standalone direct chat room (for `SendMessage` without an `escalation_id`) and
/// append the message.
pub fn create_direct_room(
    config: &Config,
    title: &str,
    recipient_id: &str,
    recipient_label: &str,
    sender_agent: &str,
    sender_run_id: Option<&str>,
    text: &str,
) -> Result<String> {
    let _guard = lock()
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    let now = now_ms();
    let room_id = new_id("dm");
    let room = Room {
        id: room_id.clone(),
        title: title.to_string(),
        participants: vec![
            Participant {
                kind: "user".to_string(),
                id: recipient_id.to_string(),
                label: recipient_label.to_string(),
                source: None,
            },
            Participant {
                kind: "agent".to_string(),
                id: sender_agent.to_string(),
                label: sender_agent.to_string(),
                source: None,
            },
        ],
        messages: vec![Message {
            id: new_id("msg"),
            sender_kind: "agent".to_string(),
            sender_id: sender_agent.to_string(),
            sender_label: sender_agent.to_string(),
            sender_source: None,
            text: text.to_string(),
            at: now,
            run_id: sender_run_id.map(ToString::to_string),
            reply_to: None,
            edited_at: None,
            attachments: Vec::new(),
            reactions: Vec::new(),
        }],
        agent_links: Vec::new(),
        hidden: false,
        escalation_id: None,
        created_at: now,
        updated_at: now,
    };
    save_unlocked(config, &room)?;
    Ok(room_id)
}

/// Append a message to an existing custom chat room. No-op (`Ok(false)`) if the room was deleted.
pub fn append_message(
    config: &Config,
    room_id: &str,
    sender_kind: &str,
    sender_id: &str,
    sender_label: &str,
    run_id: Option<&str>,
    text: &str,
) -> Result<bool> {
    let _guard = lock()
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    let Some(mut room) = load_unlocked(config, room_id)? else {
        return Ok(false);
    };
    let now = now_ms();
    room.messages.push(Message {
        id: new_id("msg"),
        sender_kind: sender_kind.to_string(),
        sender_id: sender_id.to_string(),
        sender_label: sender_label.to_string(),
        sender_source: None,
        text: text.to_string(),
        at: now,
        run_id: run_id.map(ToString::to_string),
        reply_to: None,
        edited_at: None,
        attachments: Vec::new(),
        reactions: Vec::new(),
    });
    room.updated_at = now;
    save_unlocked(config, &room)?;
    Ok(true)
}
