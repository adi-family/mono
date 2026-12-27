use serde::{Deserialize, Serialize};

use super::*;

/// Delivery channels for one notification rule.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct NotificationRule {
    /// Whether matching events appear in the notifications inbox.
    #[serde(default = "default_true")]
    pub enabled: bool,
    /// Whether matching events raise a browser / OS desktop notification.
    #[serde(default = "default_true")]
    pub desktop: bool,
    /// Whether matching events play the notification chime.
    #[serde(default = "default_true")]
    pub sound: bool,
}

impl NotificationRule {
    #[must_use]
    pub const fn loud() -> Self {
        Self {
            enabled: true,
            desktop: true,
            sound: true,
        }
    }

    #[must_use]
    pub const fn quiet_desktop() -> Self {
        Self {
            enabled: true,
            desktop: true,
            sound: false,
        }
    }

    #[must_use]
    pub const fn inbox_only() -> Self {
        Self {
            enabled: true,
            desktop: false,
            sound: false,
        }
    }
}

impl Default for NotificationRule {
    fn default() -> Self {
        Self::loud()
    }
}

/// Notification settings for the "Tagged me in chats" category.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TaggedInChatsSettings {
    #[serde(default = "default_true")]
    pub enabled: bool,
    /// Someone (human or agent) explicitly `@mentioned` you in a chat room.
    #[serde(default = "NotificationRule::loud")]
    pub direct_mention: NotificationRule,
    /// Someone tagged `@all` in a chat room you participate in.
    #[serde(default = "NotificationRule::quiet_desktop")]
    pub everyone_mention: NotificationRule,
    /// New message in a direct 1:1 user chat.
    #[serde(default = "NotificationRule::loud")]
    pub direct_message: NotificationRule,
}

impl Default for TaggedInChatsSettings {
    fn default() -> Self {
        Self {
            enabled: true,
            direct_mention: NotificationRule::loud(),
            everyone_mention: NotificationRule::quiet_desktop(),
            direct_message: NotificationRule::loud(),
        }
    }
}

/// Notification settings for the "Started by me chats" category (and explicitly watched chats).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct StartedByMeSettings {
    #[serde(default = "default_true")]
    pub enabled: bool,
    /// Agent stopped to ask you a question (`pending_question`).
    #[serde(default = "NotificationRule::loud")]
    pub need_answer: NotificationRule,
    /// Agent run finished normally.
    #[serde(default = "NotificationRule::loud")]
    pub finished: NotificationRule,
    /// Agent run failed or ended in error.
    #[serde(default = "NotificationRule::loud")]
    pub failed: NotificationRule,
    /// Agent run paused waiting on a secret lease unlock.
    #[serde(default = "NotificationRule::loud")]
    pub waiting_on_unlock: NotificationRule,
    /// A conversation goal was marked met or given up.
    #[serde(default = "NotificationRule::inbox_only")]
    pub goal_closed: NotificationRule,
    /// Agent sent an interim progress report (`Report` tool).
    #[serde(default = "NotificationRule::inbox_only")]
    pub reported: NotificationRule,
}

impl Default for StartedByMeSettings {
    fn default() -> Self {
        Self {
            enabled: true,
            need_answer: NotificationRule::loud(),
            finished: NotificationRule::loud(),
            failed: NotificationRule::loud(),
            waiting_on_unlock: NotificationRule::loud(),
            goal_closed: NotificationRule::inbox_only(),
            reported: NotificationRule::inbox_only(),
        }
    }
}

/// Complete per-user notification preferences stored server-side.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct NotificationSettings {
    /// Master toggle for browser / OS desktop notifications.
    #[serde(default = "default_true")]
    pub desktop_enabled: bool,
    /// Master toggle for chime audio.
    #[serde(default = "default_true")]
    pub sound_enabled: bool,
    /// Suppress desktop/chime alerts for the exact conversation currently open and focused.
    #[serde(default = "default_true")]
    pub suppress_active_thread: bool,
    /// Unix milliseconds until which desktop/chime interruptions are muted (Do Not Disturb).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub muted_until: Option<u64>,
    #[serde(default)]
    pub tagged_in_chats: TaggedInChatsSettings,
    #[serde(default)]
    pub started_by_me: StartedByMeSettings,
}

impl Default for NotificationSettings {
    fn default() -> Self {
        Self {
            desktop_enabled: true,
            sound_enabled: true,
            suppress_active_thread: true,
            muted_until: None,
            tagged_in_chats: TaggedInChatsSettings::default(),
            started_by_me: StartedByMeSettings::default(),
        }
    }
}

/// One notification item in the user's inbox (`GET /api/notifications`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct NotificationItem {
    /// Stable deterministic identifier used for deduplication, read/dismiss, and desktop tags.
    pub id: String,
    /// `"tagged_in_chats"` or `"started_by_me"`.
    pub category: String,
    /// Rule key: `"direct_mention"`, `"everyone_mention"`, `"direct_message"`, `"need_answer"`,
    /// `"finished"`, `"failed"`, `"waiting_on_unlock"`, `"goal_closed"`, or `"reported"`.
    pub kind: String,
    /// Visual urgency tier: `"blocking"`, `"error"`, or `"outcome"`.
    pub tier: String,
    /// Short human-readable headline.
    pub title: String,
    /// 1-2 line preview (question headline, message text, result snippet, or locked secret names).
    #[serde(default)]
    pub body: String,
    /// In-app route target (e.g. `"/chats/<run_id>"` or `"/chats/custom/<room_id>"`).
    pub href: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub run_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub room_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub room_title: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sender_label: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub conversation_title: Option<String>,
    /// Unix milliseconds when this notification occurred.
    pub created_at: u64,
    /// Whether the user has read this notification.
    pub read: bool,
    /// Whether the underlying condition is already settled (`false` for live blockers).
    pub resolved: bool,
    /// Unix milliseconds until which this notification is snoozed, if any.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub snoozed_until: Option<u64>,
    /// Effective desktop delivery flag for this item under the user's current settings.
    #[serde(default)]
    pub desktop: bool,
    /// Effective chime delivery flag for this item under the user's current settings.
    #[serde(default)]
    pub sound: bool,
    /// Attached pending question payload for live `need_answer` items (supports inline reply).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ask: Option<AgentAsk>,
}

/// `GET /api/notifications` response.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct NotificationsState {
    #[serde(default)]
    pub items: Vec<NotificationItem>,
    #[serde(default)]
    pub unread_count: usize,
    /// Unread blocking + error items (what the quiet topbar badge counts).
    #[serde(default)]
    pub attention_count: usize,
    #[serde(default)]
    pub settings: NotificationSettings,
    /// Thread keys (`"<agent>:<run_id>"`) the user explicitly watches for stop/question alerts.
    #[serde(default)]
    pub watched_threads: Vec<String>,
    /// Thread keys (`"<agent>:<run_id>"`) the user explicitly muted (overrides `started_by_me`).
    #[serde(default)]
    pub muted_threads: Vec<String>,
    /// Server wall clock in Unix milliseconds.
    #[serde(default)]
    pub server_now: u64,
}

/// `POST /api/notifications/ack` request.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct NotificationAckRequest {
    /// `"read"`, `"unread"`, `"dismiss"`, `"snooze"`, `"watch"`, `"unwatch"`, `"mute"`, or `"unmute"`.
    pub action: String,
    #[serde(default)]
    pub id: Option<String>,
    #[serde(default)]
    pub ids: Vec<String>,
    /// Snooze duration in milliseconds (defaults to 15 minutes for `"snooze"`).
    #[serde(default)]
    pub snooze_ms: Option<u64>,
    /// Thread key `"<agent>:<run_id>"` for `"watch"` / `"unwatch"`.
    #[serde(default)]
    pub thread_key: Option<String>,
}

/// `GET /api/chats/unread` response — per-viewer unread message counts across custom chats and
/// agent conversations on this server.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ChatUnreadState {
    /// Whether this viewer has completed initial agent-conversation baseline seeding.
    #[serde(default)]
    pub initialized: bool,
    /// Unread message counts per visible custom chat room id (non-zero entries only).
    #[serde(default)]
    pub rooms: std::collections::BTreeMap<String, usize>,
    /// Unread message counts per visible agent conversation `"<agent>:<run_id>"` (non-zero entries only).
    #[serde(default)]
    pub conversations: std::collections::BTreeMap<String, usize>,
    /// Sum of unread messages across all visible custom chats and agent conversations.
    #[serde(default)]
    pub total: usize,
    /// Server wall clock in Unix milliseconds.
    #[serde(default)]
    pub server_now: u64,
}

/// `POST /api/chats/read` request — marks a single custom chat room or agent conversation read.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct MarkChatReadRequest {
    /// Custom chat room id to mark read.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub room_id: Option<String>,
    /// Agent name (paired with `run_id`) to mark an agent conversation read.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent: Option<String>,
    /// Run / session id (paired with `agent`) to mark an agent conversation read.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub run_id: Option<String>,
    /// Last read message id for a custom chat (defaults to the room's latest message).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub message_id: Option<String>,
    /// Last read turn sequence number for an agent conversation (defaults to the latest turn).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub seq: Option<usize>,
    /// Timestamp in Unix milliseconds (defaults to the target message/turn timestamp or server now).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub read_at: Option<u64>,
}

/// `POST /api/chats/read-all` request — marks all chats read or initializes the baseline.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct MarkAllChatsReadRequest {
    /// `"all"` (default), `"rooms"`, `"conversations"`, or `"init_conversations"`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub scope: Option<String>,
}
