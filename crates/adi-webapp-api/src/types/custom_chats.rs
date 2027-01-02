use serde::{Deserialize, Serialize};

use super::*;

/// A Telegram-style chat folder that organizes agents, custom chats, pinned threads, and people
/// into a non-exclusive tab in the Chats sidebar.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ChatFolder {
    /// Stable folder id (`[a-zA-Z0-9_-]`, max 64 chars).
    pub id: String,
    /// Display name shown on the folder tab (max 32 chars).
    pub name: String,
    /// Optional Lucide icon key (e.g. `"folder"`, `"bot"`, `"users"`, `"briefcase"`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub icon: Option<String>,
    /// Optional item-kind rules (`"agents"`, `"rooms"`, `"users"`, `"pinned"`, `"threads"`).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub include_types: Vec<String>,
    /// Optional machine scopes (`"local"` for this machine, or paired node petnames).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub include_sources: Vec<String>,
    /// Optional project ids/names narrowing agent/thread rule matches.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub include_projects: Vec<String>,
    /// Explicitly included sidebar item keys (`agent:*`, `custom:*`, `pinned:*`, `user:*`).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub include_items: Vec<String>,
    /// Explicitly excluded sidebar item keys overriding rule matches.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub exclude_items: Vec<String>,
    /// Per-folder sidebar display order for unified top items.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub order: Vec<String>,
}

/// `GET /api/user/me/config` & `PUT|POST /api/user/me/config` — the caller's client-specific
/// configuration stored on the server under the caller's user scope (`local` for a direct caller
/// on this machine, or the mesh user id for a paired user).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct UserConfig {
    /// Agents featured/starred in this user's Chats view, in display order.
    /// Local agents are named `"<agent>"`; paired-node agents are named `"<node>:<agent>"`.
    #[serde(default)]
    pub featured_agents: Vec<String>,
    /// Paired fleet users featured/starred in this user's Chats sidebar, in display order.
    /// Each entry is the user's fleet petname (or `<node>:<petname>` when from a remote source).
    #[serde(default)]
    pub featured_users: Vec<String>,
    /// Whether this user has clicked "Find agent or user" at least once (hides the onboarding arrow).
    #[serde(default)]
    pub seen_find_agent: bool,
    /// User-defined Telegram-style chat folders shown as tabs in the Chats sidebar, in display order.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub chat_folders: Vec<ChatFolder>,
}

/// Server-side user personalisation profile (`<config>/user-profiles/<id>.json`).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct UserProfile {
    /// Stable profile owner id on this server (`"local"` for the machine owner, or fleet `petname`).
    #[serde(default)]
    pub id: String,
    /// Custom `@username` handle on this server (lowercase `[a-z0-9._-]`, max 32 chars).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub username: Option<String>,
    /// Custom human-readable display name shown in chats, calls, and member lists.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub display_name: Option<String>,
    /// Stored avatar value (`upload:<hash>.<ext>` or `preset:<id>`), if customized.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub avatar: Option<String>,
    /// Resolved API URL for an uploaded avatar (`/api/user/avatar/<hash>.<ext>`), if any.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub avatar_url: Option<String>,
    /// Unix milliseconds when this profile was last updated.
    #[serde(default)]
    pub updated_at: u64,
}

/// `GET /api/user/profiles` response.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct UserProfilesState {
    #[serde(default)]
    pub profiles: Vec<UserProfile>,
}

/// `POST|PUT /api/user/profile` partial update request. Empty strings clear fields back to default.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct UpdateUserProfile {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub username: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub display_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub avatar: Option<String>,
}

/// Whether a participant or message sender in a custom chat room is an agent or a human user.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum CustomChatParticipantKind {
    Agent,
    User,
}

/// One participant (agent or paired fleet user) in a custom chat room.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CustomChatParticipant {
    pub kind: CustomChatParticipantKind,
    /// Agent name (for `agent`) or fleet petname (for `user`).
    pub id: String,
    /// Display name shown in the UI.
    #[serde(default)]
    pub label: String,
    /// Optional remote machine petname when an agent belongs to a paired peer.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source: Option<String>,
}

/// Tracks one participating agent's underlying ADI conversation run for a custom chat room.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CustomChatAgentLink {
    pub agent: String,
    /// Remote fleet node petname when this agent runs on a paired peer; `None` for this machine.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source: Option<String>,
    pub run_id: String,
    /// Next turn sequence number in the agent's transcript to inspect for new replies.
    #[serde(default)]
    pub synced_turn_seq: usize,
    /// Index in `CustomChatRoom::messages` after the last message forwarded to this agent.
    #[serde(default)]
    pub last_prompted_msg_idx: usize,
}

/// Quoted parent message snapshot attached to a custom chat reply.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CustomChatReplyRef {
    pub id: String,
    pub sender_kind: CustomChatParticipantKind,
    pub sender_id: String,
    pub sender_label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sender_source: Option<String>,
    pub text: String,
}

/// One emoji reaction entry on a custom chat message.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CustomChatReaction {
    pub emoji: String,
    /// Viewer ids (`"local"` or mesh peer `petname`) who reacted with `emoji`.
    #[serde(default)]
    pub users: Vec<String>,
}

/// One persisted message inside a custom chat room.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CustomChatMessage {
    pub id: String,
    pub sender_kind: CustomChatParticipantKind,
    pub sender_id: String,
    pub sender_label: String,
    /// For remote agent messages, the paired fleet node petname that ran the agent.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sender_source: Option<String>,
    pub text: String,
    /// Unix milliseconds when the message was recorded.
    pub at: u64,
    /// For agent messages, the underlying agent run id so the UI can link to the full trace.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub run_id: Option<String>,
    /// Optional quoted parent message when this message is a direct reply.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reply_to: Option<CustomChatReplyRef>,
    /// Unix milliseconds when this message was last edited, if ever.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub edited_at: Option<u64>,
    /// Files or images attached to this message (stored via `POST /api/agents/attachment`).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub attachments: Vec<AgentAttachment>,
    /// Emoji reactions added to this message by room participants.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub reactions: Vec<CustomChatReaction>,
}

/// Full persisted state of a custom chat room (`custom-chats/<id>.json`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CustomChatRoom {
    pub id: String,
    pub title: String,
    #[serde(default)]
    pub participants: Vec<CustomChatParticipant>,
    #[serde(default)]
    pub messages: Vec<CustomChatMessage>,
    #[serde(default)]
    pub agent_links: Vec<CustomChatAgentLink>,
    #[serde(default)]
    pub hidden: bool,
    /// When this room was created for an escalation request, its canonical escalation id.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub escalation_id: Option<String>,
    pub created_at: u64,
    pub updated_at: u64,
}

/// Summary row returned by `GET /api/custom-chats`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CustomChatSummary {
    pub id: String,
    pub title: String,
    #[serde(default)]
    pub participants: Vec<CustomChatParticipant>,
    #[serde(default)]
    pub message_count: usize,
    /// Unread messages in this room for the requesting viewer.
    #[serde(default)]
    pub unread_count: usize,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_message: Option<CustomChatMessage>,
    #[serde(default)]
    pub running_agents: Vec<String>,
    #[serde(default)]
    pub hidden: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub escalation_id: Option<String>,
    pub created_at: u64,
    pub updated_at: u64,
}

/// `GET /api/custom-chats` response.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct CustomChatsState {
    #[serde(default)]
    pub rooms: Vec<CustomChatSummary>,
}

/// `GET /api/custom-chats/get`, `POST /api/custom-chats/create`, `message`, `update` response.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CustomChatRoomView {
    pub room: CustomChatRoom,
    #[serde(default)]
    pub running_agents: Vec<String>,
}

/// `POST /api/custom-chats/create` request.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct CreateCustomChat {
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub participants: Vec<CustomChatParticipant>,
}

/// `POST /api/custom-chats/message` request.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct SendCustomChatMessage {
    pub id: String,
    #[serde(default)]
    pub text: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sender_label: Option<String>,
    /// Optional message id within the room that this message replies to.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reply_to_id: Option<String>,
    /// Attachment ids previously uploaded via `POST /api/agents/attachment`.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub attachments: Vec<String>,
}

/// `POST /api/custom-chats/message/edit` request.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct EditCustomChatMessage {
    pub id: String,
    pub message_id: String,
    pub text: String,
}

/// `POST /api/custom-chats/message/react` request — toggles an emoji reaction for the caller.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ReactCustomChatMessage {
    pub id: String,
    pub message_id: String,
    pub emoji: String,
}

/// `POST /api/custom-chats/update` request.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct UpdateCustomChat {
    pub id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub participants: Option<Vec<CustomChatParticipant>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub hidden: Option<bool>,
}

/// `POST /api/custom-chats/delete` request.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct CustomChatRef {
    pub id: String,
}
