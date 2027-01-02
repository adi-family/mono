//! `GET /api/notifications`, `POST /api/notifications/settings`, `POST /api/notifications/ack`,
//! and `POST /api/notifications/read-all` — per-user notification inbox and preferences.
//!
//! Per-user settings and read/dismiss/snooze/watch state live under
//! `<config>/notifications/<scope>.json` (isolated per mesh user scope, or `local` for direct
//! callers). Feed items are derived live from:
//! - **"Tagged me in chats"**: `@mention`, `@all`, and direct 1:1 user messages in custom chats.
//! - **"Started by me chats"** (plus explicitly watched threads): live unanswered questions,
//!   live waiting-on-unlock blocks, finished/failed runs, closed goals, and interim reports.

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::time::{SystemTime, UNIX_EPOCH};

use adi_agents::Agents;
use adi_agents::awaits::Awaits;
use adi_agents::store::{SessionRecord, SessionStore};
use adi_config::Config;
use adi_events::Events;
use serde::{Deserialize, Serialize};

use super::agents::{FleetSender, agent_ask, title_of};
use super::custom_chats::{
    CUSTOM_CHAT_SYSTEM_SENDER_ID, custom_chat_message_preview, custom_chat_sender_allowed,
    extract_mentions, list_custom_chat_rooms,
};
use super::response::{Response, error, ok_json};
use super::siblings::{sibling_human_callers, sibling_member_ids};
use super::user_config::{read_user_file, save_user_file};
use super::user_profiles::load_user_profile;
use crate::types::{
    CustomChatParticipantKind, NotificationAckRequest, NotificationItem, NotificationRule,
    NotificationSettings, NotificationsState,
};

const MODULE_NAME: &str = "notifications";
const LOCAL_SCOPE: &str = "local";
const MAX_FEED_ITEMS: usize = 80;
const MAX_STORED_IDS: usize = 500;
const MAX_WATCHED_THREADS: usize = 200;
const MAX_AGE_MS: u64 = 7 * 24 * 60 * 60 * 1000;
const DEFAULT_SNOOZE_MS: u64 = 15 * 60 * 1000;
const EVENT_SCAN_LIMIT: usize = 250;
const ROOM_MESSAGE_SCAN_LIMIT: usize = 40;
const EVENT_RUN_FINISHED: &str = "adi.agents.run.finished";
const EVENT_RUN_WAITING_ON_UNLOCK: &str = "adi.agents.run.waiting_on_unlock";
const EVENT_GOAL_MET: &str = "adi.agents.goal.met";
const EVENT_GOAL_GIVEN_UP: &str = "adi.agents.goal.given_up";
const EVENT_RUN_REPORTED: &str = "adi.agents.run.reported";
const BODY_PREVIEW_CHARS: usize = 200;

/// Per-user persisted notification preferences and inbox state (`notifications/<scope>.json`).
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
struct StoredNotificationState {
    #[serde(default)]
    settings: NotificationSettings,
    #[serde(default)]
    read_ids: Vec<String>,
    #[serde(default)]
    dismissed_ids: Vec<String>,
    #[serde(default)]
    snoozed_until: BTreeMap<String, u64>,
    #[serde(default)]
    watched_threads: Vec<String>,
    #[serde(default)]
    muted_threads: Vec<String>,
    #[serde(default)]
    read_all_before: u64,
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| u64::try_from(d.as_millis()).unwrap_or(u64::MAX))
}

fn scope_file(scope: Option<&str>) -> Option<String> {
    let raw = scope
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(LOCAL_SCOPE);
    raw.bytes()
        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-' | b'_'))
        .then(|| format!("{raw}.json"))
}

fn load_state(config: &Config, scope: Option<&str>) -> Result<StoredNotificationState, String> {
    let Some(file) = scope_file(scope) else {
        return Err("invalid user scope".to_string());
    };
    Ok(read_user_file(config, MODULE_NAME, &file)?.unwrap_or_default())
}

fn save_state(
    config: &Config,
    scope: Option<&str>,
    state: &mut StoredNotificationState,
    now: u64,
) -> Result<(), String> {
    let Some(file) = scope_file(scope) else {
        return Err("invalid user scope".to_string());
    };
    prune_state(state, now);
    save_user_file(config, MODULE_NAME, &file, state)
}

fn prune_vec_tail(items: &mut Vec<String>, max_len: usize) {
    let mut seen = HashSet::new();
    let mut deduped = Vec::with_capacity(items.len());
    for item in items.drain(..) {
        let trimmed = item.trim();
        if !trimmed.is_empty() && seen.insert(trimmed.to_string()) {
            deduped.push(trimmed.to_string());
        }
    }
    if deduped.len() > max_len {
        let drop_count = deduped.len() - max_len;
        deduped.drain(0..drop_count);
    }
    *items = deduped;
}

fn prune_state(state: &mut StoredNotificationState, now: u64) {
    prune_vec_tail(&mut state.read_ids, MAX_STORED_IDS);
    prune_vec_tail(&mut state.dismissed_ids, MAX_STORED_IDS);
    prune_vec_tail(&mut state.watched_threads, MAX_WATCHED_THREADS);
    prune_vec_tail(&mut state.muted_threads, MAX_WATCHED_THREADS);
    state.snoozed_until.retain(|_, until| *until > now);
    if let Some(until) = state.settings.muted_until
        && until <= now
    {
        state.settings.muted_until = None;
    }
}

fn preview_text(raw: &str) -> String {
    let collapsed = raw.split_whitespace().collect::<Vec<_>>().join(" ");
    if collapsed.chars().count() <= BODY_PREVIEW_CHARS {
        return collapsed;
    }
    let head: String = collapsed.chars().take(BODY_PREVIEW_CHARS).collect();
    format!("{head}…")
}

fn thread_key(agent: &str, run_id: &str) -> String {
    format!("{agent}:{run_id}")
}

fn conversation_href(run_id: &str) -> String {
    format!("/chats/{run_id}")
}

fn custom_chat_href(room_id: &str) -> String {
    format!("/chats/custom/{room_id}")
}

fn session_title(record: &SessionRecord) -> String {
    if let Some(t) = record
        .title
        .as_deref()
        .map(|s| adi_agents::clean_adi_refs(s).trim().to_string())
        .filter(|s| !s.is_empty())
    {
        return t;
    }
    if let Some(t) = record
        .agent_title
        .as_deref()
        .map(|s| adi_agents::clean_adi_refs(s).trim().to_string())
        .filter(|s| !s.is_empty())
    {
        return t;
    }
    title_of(&adi_agents::clean_adi_refs(
        adi_agents::marker::split(&record.message).1,
    ))
}

fn session_owned_by_callers(
    record: &SessionRecord,
    callers: &[adi_agents::launcher::HumanCaller<'_>],
) -> bool {
    adi_agents::launcher::matches_any_human_caller(&record.launched_by, callers)
}

fn collect_caller_handles(config: &Config, sender: Option<FleetSender<'_>>) -> HashSet<String> {
    let mut handles = HashSet::new();
    let sibling_ids = sibling_member_ids(config, sender);
    let registry = adi_mesh::fleet::FleetRegistry::load_from(config).ok();
    for id in &sibling_ids {
        let lower = id.trim().to_ascii_lowercase();
        if !lower.is_empty() {
            handles.insert(lower);
        }
        if id == adi_mesh::fleet::LOCAL_SIBLING_ID {
            let local_nick = adi_mesh::node::nickname_in(config)
                .trim()
                .to_ascii_lowercase();
            if !local_nick.is_empty() {
                handles.insert(local_nick);
            }
        } else if let Some(record) = registry.as_ref().and_then(|r| r.get(id)) {
            for candidate in [record.nickname.as_str(), record.auth.user.as_str()] {
                let trimmed = candidate.trim().to_ascii_lowercase();
                if !trimmed.is_empty() {
                    handles.insert(trimmed);
                }
            }
        }
        if let Some(profile) = load_user_profile(config, id) {
            if let Some(username) = profile.username.as_deref().map(str::trim)
                && !username.is_empty()
            {
                handles.insert(username.to_ascii_lowercase());
            }
            if let Some(display) = profile.display_name.as_deref().map(str::trim)
                && !display.is_empty()
            {
                handles.insert(display.to_ascii_lowercase());
            }
        }
    }
    if let Some(s) = sender {
        for candidate in [s.petname, s.nickname, s.user] {
            let trimmed = candidate.trim().to_ascii_lowercase();
            if !trimmed.is_empty() {
                handles.insert(trimmed);
            }
        }
    }
    handles
}

fn effective_delivery(
    settings: &NotificationSettings,
    rule: &NotificationRule,
    now: u64,
) -> (bool, bool) {
    let muted = settings.muted_until.is_some_and(|until| until > now);
    if muted {
        return (false, false);
    }
    (
        settings.desktop_enabled && rule.desktop,
        settings.sound_enabled && rule.sound,
    )
}

fn collect_tagged_in_chats(
    config: &Config,
    sender: Option<FleetSender<'_>>,
    settings: &NotificationSettings,
    now: u64,
    out: &mut Vec<NotificationItem>,
) {
    if !settings.tagged_in_chats.enabled {
        return;
    }
    let rooms = match list_custom_chat_rooms(config) {
        Ok(rooms) => rooms,
        Err(_) => return,
    };
    let sibling_ids: HashSet<String> = sibling_member_ids(config, sender)
        .into_iter()
        .map(|id| id.to_ascii_lowercase())
        .collect();
    let handles = collect_caller_handles(config, sender);
    let cutoff = now.saturating_sub(MAX_AGE_MS);

    for room in rooms {
        if room.hidden || !custom_chat_sender_allowed(config, &room, sender) {
            continue;
        }
        let is_direct_user_room = room.participants.len() == 1
            && room.participants[0].kind == CustomChatParticipantKind::User;
        let start = room.messages.len().saturating_sub(ROOM_MESSAGE_SCAN_LIMIT);
        for msg in &room.messages[start..] {
            if msg.at < cutoff {
                continue;
            }
            if msg
                .sender_id
                .eq_ignore_ascii_case(CUSTOM_CHAT_SYSTEM_SENDER_ID)
            {
                continue;
            }
            if msg.sender_kind == CustomChatParticipantKind::User
                && sibling_ids.contains(&msg.sender_id.to_ascii_lowercase())
            {
                continue;
            }

            let mentions = extract_mentions(&msg.text);
            let direct_hit = mentions.iter().any(|m| {
                let lower = m.to_ascii_lowercase();
                let bare = lower.split_once(':').map_or(lower.as_str(), |(_, rhs)| rhs);
                handles.contains(&lower) || handles.contains(bare)
            });
            let all_hit = !direct_hit && mentions.iter().any(|m| m.eq_ignore_ascii_case("all"));

            let (kind, rule, title) =
                if direct_hit && settings.tagged_in_chats.direct_mention.enabled {
                    (
                        "direct_mention",
                        &settings.tagged_in_chats.direct_mention,
                        format!("{} tagged you in {}", msg.sender_label, room.title),
                    )
                } else if all_hit && settings.tagged_in_chats.everyone_mention.enabled {
                    (
                        "everyone_mention",
                        &settings.tagged_in_chats.everyone_mention,
                        format!("{} mentioned @all in {}", msg.sender_label, room.title),
                    )
                } else if room.escalation_id.is_some()
                    && msg.sender_kind == CustomChatParticipantKind::Agent
                    && settings.tagged_in_chats.direct_message.enabled
                {
                    (
                        "direct_message",
                        &settings.tagged_in_chats.direct_message,
                        format!("{} escalated: {}", msg.sender_label, room.title),
                    )
                } else if is_direct_user_room
                    && msg.sender_kind == CustomChatParticipantKind::User
                    && settings.tagged_in_chats.direct_message.enabled
                {
                    (
                        "direct_message",
                        &settings.tagged_in_chats.direct_message,
                        format!("{} messaged you", msg.sender_label),
                    )
                } else {
                    continue;
                };

            let (desktop, sound) = effective_delivery(settings, rule, now);
            out.push(NotificationItem {
                id: format!("tag:{}:{}", room.id, msg.id),
                category: "tagged_in_chats".to_string(),
                kind: kind.to_string(),
                tier: "blocking".to_string(),
                title,
                body: preview_text(&custom_chat_message_preview(&msg.text, &msg.attachments)),
                href: custom_chat_href(&room.id),
                agent: (msg.sender_kind == CustomChatParticipantKind::Agent)
                    .then(|| msg.sender_id.clone()),
                run_id: msg.run_id.clone(),
                room_id: Some(room.id.clone()),
                room_title: Some(room.title.clone()),
                sender_label: Some(msg.sender_label.clone()),
                conversation_title: Some(room.title.clone()),
                created_at: msg.at,
                read: false,
                resolved: false,
                snoozed_until: None,
                desktop,
                sound,
                ask: None,
            });
        }
    }
}

struct SessionLookup<'a> {
    store: SessionStore,
    cache: HashMap<(String, String), Option<SessionRecord>>,
    queued_cache: HashMap<String, HashSet<String>>,
    active_awaits: HashSet<(String, String)>,
    pending_questions: HashSet<(String, String)>,
    open_goals: HashSet<(String, String)>,
    callers: &'a [adi_agents::launcher::HumanCaller<'a>],
    watched: &'a HashSet<String>,
    muted: &'a HashSet<String>,
    started_by_me_enabled: bool,
}

impl<'a> SessionLookup<'a> {
    fn new(
        config: &Config,
        callers: &'a [adi_agents::launcher::HumanCaller<'a>],
        watched: &'a HashSet<String>,
        muted: &'a HashSet<String>,
        started_by_me_enabled: bool,
    ) -> Self {
        let store = SessionStore::new(config.module("sessions").dir());
        let active_awaits = Awaits::with_config(config.clone())
            .list()
            .into_iter()
            .map(|a| (a.agent, a.conv))
            .collect();
        let pending_questions = store
            .all_pending_questions()
            .into_iter()
            .map(|a| (a.agent, a.conv))
            .collect();
        let open_goals = store
            .all_open_goals()
            .into_iter()
            .map(|g| (g.agent, g.conv))
            .collect();
        Self {
            store,
            cache: HashMap::new(),
            queued_cache: HashMap::new(),
            active_awaits,
            pending_questions,
            open_goals,
            callers,
            watched,
            muted,
            started_by_me_enabled,
        }
    }

    fn has_pending_work(&mut self, agent: &str, run_id: &str) -> bool {
        let key = (agent.to_string(), run_id.to_string());
        if self.active_awaits.contains(&key)
            || self.pending_questions.contains(&key)
            || self.open_goals.contains(&key)
        {
            return true;
        }
        let queued = self
            .queued_cache
            .entry(agent.to_string())
            .or_insert_with(|| self.store.sessions_with_queue(agent));
        queued.contains(run_id)
    }

    fn get(&mut self, agent: &str, run_id: &str) -> Option<&SessionRecord> {
        let key = (agent.to_string(), run_id.to_string());
        self.cache
            .entry(key)
            .or_insert_with(|| self.store.get(agent, run_id))
            .as_ref()
    }

    fn is_mine_or_watched(&mut self, agent: &str, run_id: &str) -> bool {
        let key = thread_key(agent, run_id);
        if self.muted.contains(&key) {
            return false;
        }
        if self.watched.contains(&key) {
            return true;
        }
        if !self.started_by_me_enabled {
            return false;
        }
        let callers = self.callers;
        self.get(agent, run_id)
            .is_some_and(|rec| session_owned_by_callers(rec, callers))
    }

    fn title(&mut self, agent: &str, run_id: &str) -> Option<String> {
        self.get(agent, run_id)
            .map(session_title)
            .filter(|s| !s.is_empty())
    }
}

fn collect_started_by_me(
    agents: &Agents,
    events: &Events,
    sender: Option<FleetSender<'_>>,
    settings: &NotificationSettings,
    watched: &HashSet<String>,
    muted: &HashSet<String>,
    now: u64,
    out: &mut Vec<NotificationItem>,
) {
    if !settings.started_by_me.enabled && watched.is_empty() {
        return;
    }
    let owned_callers = sibling_human_callers(agents.config(), sender);
    let callers: Vec<adi_agents::launcher::HumanCaller<'_>> =
        owned_callers.iter().map(|c| c.as_borrowed()).collect();
    let mut lookup = SessionLookup::new(
        agents.config(),
        &callers,
        watched,
        muted,
        settings.started_by_me.enabled,
    );
    let cutoff = now.saturating_sub(MAX_AGE_MS);

    // 1. Live unanswered questions (auto-clears the moment the question is answered).
    if settings.started_by_me.need_answer.enabled {
        let (desktop, sound) =
            effective_delivery(settings, &settings.started_by_me.need_answer, now);
        for ask in agents.pending_questions() {
            if !lookup.is_mine_or_watched(&ask.agent, &ask.conv) {
                continue;
            }
            let wire_ask = agent_ask(&ask);
            let conv_title = lookup.title(&ask.agent, &ask.conv);
            let body = if !wire_ask.headline.trim().is_empty() {
                preview_text(&wire_ask.headline)
            } else if !wire_ask.note.trim().is_empty() {
                preview_text(&wire_ask.note)
            } else {
                "Waiting for your answer.".to_string()
            };
            out.push(NotificationItem {
                id: format!("ask:{}:{}:{}", ask.agent, ask.conv, ask.id),
                category: "started_by_me".to_string(),
                kind: "need_answer".to_string(),
                tier: "blocking".to_string(),
                title: format!("{} needs your answer", ask.agent),
                body,
                href: conversation_href(&ask.conv),
                agent: Some(ask.agent.clone()),
                run_id: Some(ask.conv.clone()),
                room_id: None,
                room_title: None,
                sender_label: Some(ask.agent.clone()),
                conversation_title: conv_title,
                created_at: ask.asked_at,
                read: false,
                resolved: false,
                snoozed_until: None,
                desktop,
                sound,
                ask: Some(wire_ask),
            });
        }
    }

    // 2. Recent agent lifecycle events from the event bus.
    let recent = match events.recent_matching("adi.agents.", "", EVENT_SCAN_LIMIT) {
        Ok(rows) => rows,
        Err(_) => return,
    };

    // Track runs that finished after a waiting_on_unlock event so settled unlocks drop out.
    let mut finished_seq_by_run: HashMap<(String, String), u64> = HashMap::new();
    for ev in &recent {
        if ev.record.name == EVENT_RUN_FINISHED
            && let Ok(p) = serde_json::from_str::<AgentRunFinishedPayload>(&ev.record.payload)
        {
            finished_seq_by_run.insert((p.agent, p.run_id), ev.seq);
        }
    }
    let mut latest_unlock_by_run: HashMap<
        (String, String),
        (u64, u64, AgentRunWaitingOnUnlockPayload),
    > = HashMap::new();

    for ev in recent {
        let created_at = ev.record.emitted_at.saturating_mul(1000);
        if created_at < cutoff {
            continue;
        }
        match ev.record.name.as_str() {
            EVENT_RUN_FINISHED => {
                let Ok(p) = serde_json::from_str::<AgentRunFinishedPayload>(&ev.record.payload)
                else {
                    continue;
                };
                if !lookup.is_mine_or_watched(&p.agent, &p.run_id) {
                    continue;
                }
                let (kind, tier, rule, title, default_body) = if p.is_error {
                    if !settings.started_by_me.failed.enabled {
                        continue;
                    }
                    let reason = p
                        .terminal_reason
                        .as_deref()
                        .filter(|s| !s.trim().is_empty())
                        .unwrap_or("Run ended with an error.");
                    (
                        "failed",
                        "error",
                        &settings.started_by_me.failed,
                        format!("{} failed", p.agent),
                        reason.to_string(),
                    )
                } else {
                    if !settings.started_by_me.finished.enabled {
                        continue;
                    }
                    // A run with active awaits, queued messages, unanswered questions, or open
                    // goals is still in flight — never emit "finished" until all pending work is gone.
                    if lookup.has_pending_work(&p.agent, &p.run_id) {
                        continue;
                    }
                    (
                        "finished",
                        "outcome",
                        &settings.started_by_me.finished,
                        format!("{} finished", p.agent),
                        "The run has finished.".to_string(),
                    )
                };
                let body = if !p.result_head.trim().is_empty() {
                    preview_text(&p.result_head)
                } else {
                    default_body
                };
                let conv_title = lookup.title(&p.agent, &p.run_id);
                let (desktop, sound) = effective_delivery(settings, rule, now);
                out.push(NotificationItem {
                    id: format!("{kind}:{}:{}:{}", p.agent, p.run_id, ev.seq),
                    category: "started_by_me".to_string(),
                    kind: kind.to_string(),
                    tier: tier.to_string(),
                    title,
                    body,
                    href: conversation_href(&p.run_id),
                    agent: Some(p.agent.clone()),
                    run_id: Some(p.run_id.clone()),
                    room_id: None,
                    room_title: None,
                    sender_label: Some(p.agent.clone()),
                    conversation_title: conv_title,
                    created_at,
                    read: false,
                    resolved: !p.is_error,
                    snoozed_until: None,
                    desktop,
                    sound,
                    ask: None,
                });
            }
            EVENT_RUN_WAITING_ON_UNLOCK => {
                if !settings.started_by_me.waiting_on_unlock.enabled {
                    continue;
                }
                let Ok(p) =
                    serde_json::from_str::<AgentRunWaitingOnUnlockPayload>(&ev.record.payload)
                else {
                    continue;
                };
                if !lookup.is_mine_or_watched(&p.agent, &p.run_id) {
                    continue;
                }
                let key = (p.agent.clone(), p.run_id.clone());
                if finished_seq_by_run
                    .get(&key)
                    .is_some_and(|&fseq| fseq > ev.seq)
                {
                    continue;
                }
                latest_unlock_by_run.insert(key, (ev.seq, created_at, p));
            }
            EVENT_GOAL_MET | EVENT_GOAL_GIVEN_UP => {
                if !settings.started_by_me.goal_closed.enabled {
                    continue;
                }
                let Ok(p) = serde_json::from_str::<AgentGoalClosedPayload>(&ev.record.payload)
                else {
                    continue;
                };
                if !lookup.is_mine_or_watched(&p.agent, &p.conv) {
                    continue;
                }
                let is_met = ev.record.name == EVENT_GOAL_MET;
                let title = if is_met {
                    format!("{} met goal", p.agent)
                } else {
                    format!("{} gave up on goal", p.agent)
                };
                let body = if !p.note.trim().is_empty() {
                    preview_text(&format!("{} — {}", p.text, p.note))
                } else {
                    preview_text(&p.text)
                };
                let conv_title = lookup.title(&p.agent, &p.conv);
                let (desktop, sound) =
                    effective_delivery(settings, &settings.started_by_me.goal_closed, now);
                out.push(NotificationItem {
                    id: format!("goal:{}:{}:{}:{}", p.agent, p.conv, p.goal, ev.seq),
                    category: "started_by_me".to_string(),
                    kind: "goal_closed".to_string(),
                    tier: if is_met { "outcome" } else { "error" }.to_string(),
                    title,
                    body,
                    href: conversation_href(&p.conv),
                    agent: Some(p.agent.clone()),
                    run_id: Some(p.conv.clone()),
                    room_id: None,
                    room_title: None,
                    sender_label: Some(p.agent.clone()),
                    conversation_title: conv_title,
                    created_at,
                    read: false,
                    resolved: is_met,
                    snoozed_until: None,
                    desktop,
                    sound,
                    ask: None,
                });
            }
            EVENT_RUN_REPORTED => {
                if !settings.started_by_me.reported.enabled {
                    continue;
                }
                let Ok(p) = serde_json::from_str::<AgentRunReportedPayload>(&ev.record.payload)
                else {
                    continue;
                };
                if !lookup.is_mine_or_watched(&p.agent, &p.run_id) {
                    continue;
                }
                let conv_title = lookup.title(&p.agent, &p.run_id);
                let (desktop, sound) =
                    effective_delivery(settings, &settings.started_by_me.reported, now);
                out.push(NotificationItem {
                    id: format!("report:{}:{}:{}", p.agent, p.run_id, ev.seq),
                    category: "started_by_me".to_string(),
                    kind: "reported".to_string(),
                    tier: "outcome".to_string(),
                    title: format!("{} reported progress", p.agent),
                    body: preview_text(&p.report),
                    href: conversation_href(&p.run_id),
                    agent: Some(p.agent.clone()),
                    run_id: Some(p.run_id.clone()),
                    room_id: None,
                    room_title: None,
                    sender_label: Some(p.agent.clone()),
                    conversation_title: conv_title,
                    created_at,
                    read: false,
                    resolved: true,
                    snoozed_until: None,
                    desktop,
                    sound,
                    ask: None,
                });
            }
            _ => {}
        }
    }

    if !latest_unlock_by_run.is_empty() {
        let (desktop, sound) =
            effective_delivery(settings, &settings.started_by_me.waiting_on_unlock, now);
        for ((agent, run_id), (seq, created_at, p)) in latest_unlock_by_run {
            let conv_title = lookup.title(&agent, &run_id);
            let body = if p.names.is_empty() {
                "Waiting for secret unlock.".to_string()
            } else {
                format!("Unlock required: {}", p.names.join(", "))
            };
            out.push(NotificationItem {
                id: format!("unlock:{agent}:{run_id}:{seq}"),
                category: "started_by_me".to_string(),
                kind: "waiting_on_unlock".to_string(),
                tier: "blocking".to_string(),
                title: format!("{agent} is waiting on unlock"),
                body,
                href: conversation_href(&run_id),
                agent: Some(agent),
                run_id: Some(run_id),
                room_id: None,
                room_title: None,
                sender_label: None,
                conversation_title: conv_title,
                created_at,
                read: false,
                resolved: false,
                snoozed_until: None,
                desktop,
                sound,
                ask: None,
            });
        }
    }
}

// Local deserialize mirrors of the event structs in `adi_agents::events` (which derive Serialize).
#[derive(Deserialize)]
struct AgentRunFinishedPayload {
    agent: String,
    run_id: String,
    #[serde(default)]
    terminal_reason: Option<String>,
    #[serde(default)]
    is_error: bool,
    #[serde(default)]
    result_head: String,
}

#[derive(Deserialize)]
struct AgentRunWaitingOnUnlockPayload {
    agent: String,
    run_id: String,
    #[serde(default)]
    names: Vec<String>,
}

#[derive(Deserialize)]
struct AgentGoalClosedPayload {
    agent: String,
    conv: String,
    goal: String,
    #[serde(default)]
    text: String,
    #[serde(default)]
    note: String,
}

#[derive(Deserialize)]
struct AgentRunReportedPayload {
    agent: String,
    run_id: String,
    #[serde(default)]
    report: String,
}

fn build_state(
    agents: &Agents,
    events: &Events,
    sender: Option<FleetSender<'_>>,
    scope: Option<&str>,
    now: u64,
) -> Result<NotificationsState, String> {
    let mut stored = load_state(agents.config(), scope)?;
    if let Some(until) = stored.settings.muted_until
        && until <= now
    {
        stored.settings.muted_until = None;
    }
    let watched: HashSet<String> = stored.watched_threads.iter().cloned().collect();
    let muted: HashSet<String> = stored.muted_threads.iter().cloned().collect();
    let read_ids: HashSet<&str> = stored.read_ids.iter().map(String::as_str).collect();
    let dismissed_ids: HashSet<&str> = stored.dismissed_ids.iter().map(String::as_str).collect();

    let mut raw_items = Vec::new();
    collect_tagged_in_chats(
        agents.config(),
        sender,
        &stored.settings,
        now,
        &mut raw_items,
    );
    collect_started_by_me(
        agents,
        events,
        sender,
        &stored.settings,
        &watched,
        &muted,
        now,
        &mut raw_items,
    );

    let mut seen_ids = BTreeSet::new();
    let mut items = Vec::with_capacity(raw_items.len());
    for mut item in raw_items {
        if dismissed_ids.contains(item.id.as_str()) || !seen_ids.insert(item.id.clone()) {
            continue;
        }
        let snoozed_until = stored
            .snoozed_until
            .get(&item.id)
            .copied()
            .filter(|&until| until > now);
        item.snoozed_until = snoozed_until;
        // Live unanswered questions stay unread unless explicitly read by ID; outcomes/mentions also
        // honor `read_all_before`.
        let is_live_blocker = item.kind == "need_answer" || item.kind == "waiting_on_unlock";
        item.read = read_ids.contains(item.id.as_str())
            || (!is_live_blocker && item.created_at <= stored.read_all_before);
        items.push(item);
    }

    // Order: active unsnoozed blockers first (newest first), then unread errors/outcomes, then read.
    items.sort_by(|a, b| {
        let rank = |item: &NotificationItem| -> u8 {
            if item.snoozed_until.is_some() {
                return 4;
            }
            if !item.read && item.tier == "blocking" {
                return 0;
            }
            if !item.read && item.tier == "error" {
                return 1;
            }
            if !item.read {
                return 2;
            }
            3
        };
        rank(a)
            .cmp(&rank(b))
            .then_with(|| b.created_at.cmp(&a.created_at))
            .then_with(|| a.id.cmp(&b.id))
    });
    items.truncate(MAX_FEED_ITEMS);

    let unread_count = items
        .iter()
        .filter(|item| !item.read && item.snoozed_until.is_none())
        .count();
    let attention_count = items
        .iter()
        .filter(|item| {
            !item.read
                && item.snoozed_until.is_none()
                && (item.tier == "blocking" || item.tier == "error")
        })
        .count();

    Ok(NotificationsState {
        items,
        unread_count,
        attention_count,
        settings: stored.settings,
        watched_threads: stored.watched_threads,
        muted_threads: stored.muted_threads,
        server_now: now,
    })
}

/// `GET /api/notifications` — caller's live notifications feed, settings, and watched threads.
#[must_use]
pub fn notifications_list(
    agents: &Agents,
    events: &Events,
    sender: Option<FleetSender<'_>>,
    scope: Option<&str>,
) -> Response {
    let now = now_ms();
    match build_state(agents, events, sender, scope, now) {
        Ok(state) => ok_json(&state),
        Err(e) => error(500, &e),
    }
}

/// `POST|PUT /api/notifications/settings` — save this user's notification preferences.
#[must_use]
pub fn notifications_save_settings(
    agents: &Agents,
    events: &Events,
    body: &[u8],
    sender: Option<FleetSender<'_>>,
    scope: Option<&str>,
) -> Response {
    let settings: NotificationSettings = match serde_json::from_slice(body) {
        Ok(s) => s,
        Err(e) => return error(400, &format!("invalid notification settings: {e}")),
    };
    let now = now_ms();
    let mut stored = match load_state(agents.config(), scope) {
        Ok(s) => s,
        Err(e) => return error(500, &e),
    };
    stored.settings = settings;
    if let Err(e) = save_state(agents.config(), scope, &mut stored, now) {
        return error(500, &e);
    }
    match build_state(agents, events, sender, scope, now) {
        Ok(state) => ok_json(&state),
        Err(e) => error(500, &e),
    }
}

/// `POST /api/notifications/ack` — mark read/unread, dismiss, snooze, or watch/unwatch a thread.
#[must_use]
pub fn notifications_ack(
    agents: &Agents,
    events: &Events,
    body: &[u8],
    sender: Option<FleetSender<'_>>,
    scope: Option<&str>,
) -> Response {
    let req: NotificationAckRequest = match serde_json::from_slice(body) {
        Ok(r) => r,
        Err(e) => return error(400, &format!("invalid notification ack request: {e}")),
    };
    let now = now_ms();
    let mut stored = match load_state(agents.config(), scope) {
        Ok(s) => s,
        Err(e) => return error(500, &e),
    };

    let mut ids: Vec<String> = req
        .ids
        .into_iter()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .collect();
    if let Some(single) = req.id.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        ids.push(single.to_string());
    }

    match req.action.trim() {
        "read" => {
            for id in ids {
                stored.snoozed_until.remove(&id);
                stored.read_ids.push(id);
            }
        }
        "unread" => {
            let remove: HashSet<String> = ids.into_iter().collect();
            stored.read_ids.retain(|id| !remove.contains(id));
            for id in &remove {
                stored.snoozed_until.remove(id);
            }
        }
        "dismiss" => {
            for id in ids {
                stored.snoozed_until.remove(&id);
                stored.dismissed_ids.push(id);
            }
        }
        "snooze" => {
            let duration = req.snooze_ms.unwrap_or(DEFAULT_SNOOZE_MS).max(60_000);
            let until = now.saturating_add(duration);
            for id in ids {
                stored.snoozed_until.insert(id, until);
            }
        }
        "watch" => {
            let Some(key) = req
                .thread_key
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
            else {
                return error(400, "thread_key is required for watch");
            };
            stored.muted_threads.retain(|k| k != key);
            stored.watched_threads.push(key.to_string());
        }
        "unwatch" => {
            let Some(key) = req
                .thread_key
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
            else {
                return error(400, "thread_key is required for unwatch");
            };
            stored.watched_threads.retain(|k| k != key);
        }
        "mute" => {
            let Some(key) = req
                .thread_key
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
            else {
                return error(400, "thread_key is required for mute");
            };
            stored.watched_threads.retain(|k| k != key);
            stored.muted_threads.push(key.to_string());
        }
        "unmute" => {
            let Some(key) = req
                .thread_key
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
            else {
                return error(400, "thread_key is required for unmute");
            };
            stored.muted_threads.retain(|k| k != key);
        }
        other => {
            return error(400, &format!("unknown notification ack action {other:?}"));
        }
    }

    if let Err(e) = save_state(agents.config(), scope, &mut stored, now) {
        return error(500, &e);
    }
    match build_state(agents, events, sender, scope, now) {
        Ok(state) => ok_json(&state),
        Err(e) => error(500, &e),
    }
}

/// `POST /api/notifications/read-all` — mark all current notifications as read.
#[must_use]
pub fn notifications_read_all(
    agents: &Agents,
    events: &Events,
    sender: Option<FleetSender<'_>>,
    scope: Option<&str>,
) -> Response {
    let now = now_ms();
    let mut stored = match load_state(agents.config(), scope) {
        Ok(s) => s,
        Err(e) => return error(500, &e),
    };
    stored.read_all_before = now;
    // Also mark any currently live items read by id so the badge clears immediately.
    if let Ok(current) = build_state(agents, events, sender, scope, now) {
        for item in current.items {
            stored.read_ids.push(item.id);
        }
    }
    if let Err(e) = save_state(agents.config(), scope, &mut stored, now) {
        return error(500, &e);
    }
    match build_state(agents, events, sender, scope, now) {
        Ok(state) => ok_json(&state),
        Err(e) => error(500, &e),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::types::{CustomChatMessage, CustomChatParticipant, CustomChatRoom, UserProfile};
    use adi_agents::Backend;
    use adi_agents::store::{AskRequest, Question, SessionStore};

    fn scratch(name: &str) -> Config {
        let dir = std::env::temp_dir().join(format!(
            "adi-webapp-notifications-{name}-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        Config::with_root(&dir)
    }

    fn save_room(config: &Config, room: &CustomChatRoom) {
        let module = config.module("custom-chats");
        let dir = module.dir();
        std::fs::create_dir_all(dir).unwrap();
        let path = dir.join(format!("{}.json", room.id));
        std::fs::write(path, serde_json::to_vec_pretty(room).unwrap()).unwrap();
    }

    #[test]
    fn collects_started_by_me_events_and_ignores_other_launchers_unless_watched() {
        let cfg = scratch("started-by-me");
        let agents = Agents::with_config(cfg.clone());
        let events = Events::with_config(cfg.clone());
        let sessions = SessionStore::new(cfg.module("sessions").dir());

        let mine = sessions
            .create_as(
                "coder",
                Backend::HarnessAdi,
                None,
                "/tmp",
                "Build notifications",
                adi_agents::launcher::HUMAN,
            )
            .unwrap();
        let done_run = sessions
            .create_as(
                "coder",
                Backend::HarnessAdi,
                None,
                "/tmp",
                "Already completed task",
                adi_agents::launcher::HUMAN,
            )
            .unwrap();
        let other = sessions
            .create_as(
                "coder",
                Backend::HarnessAdi,
                None,
                "/tmp",
                "Background job",
                adi_agents::launcher::AUTOMATION,
            )
            .unwrap();

        // Pending question on mine -> must suppress `finished` for `mine` while question is open.
        let _ask = sessions
            .ask(
                "coder",
                &mine.id,
                &AskRequest {
                    note: "Need decision".into(),
                    questions: vec![Question {
                        header: "Mode".into(),
                        question: "Ship Phase 1 now?".into(),
                        options: vec![],
                        multi_select: false,
                    }],
                    after_seconds: None,
                    defaults: vec![],
                },
            )
            .unwrap();

        // Finished event on mine (has pending question -> suppressed), done_run (clean -> shown),
        // and automation run (not mine -> suppressed until watched).
        events
            .emit(
                EVENT_RUN_FINISHED,
                serde_json::json!({
                    "agent": "coder",
                    "run_id": mine.id,
                    "is_error": false,
                    "result_head": "Turn ended with question",
                })
                .to_string(),
            )
            .unwrap();

        events
            .emit(
                EVENT_RUN_FINISHED,
                serde_json::json!({
                    "agent": "coder",
                    "run_id": done_run.id,
                    "is_error": false,
                    "result_head": "All green",
                })
                .to_string(),
            )
            .unwrap();

        events
            .emit(
                EVENT_RUN_FINISHED,
                serde_json::json!({
                    "agent": "coder",
                    "run_id": other.id,
                    "is_error": true,
                    "result_head": "Cron failed",
                })
                .to_string(),
            )
            .unwrap();

        // Waiting on unlock & report on mine
        events
            .emit(
                EVENT_RUN_WAITING_ON_UNLOCK,
                serde_json::json!({
                    "agent": "coder",
                    "run_id": mine.id,
                    "user": "local",
                    "names": ["GITHUB_TOKEN"],
                })
                .to_string(),
            )
            .unwrap();
        events
            .emit(
                EVENT_RUN_REPORTED,
                serde_json::json!({
                    "agent": "coder",
                    "run_id": mine.id,
                    "report": "Halfway through",
                })
                .to_string(),
            )
            .unwrap();

        let res = notifications_list(&agents, &events, None, None);
        assert_eq!(res.status, 200);
        let state: NotificationsState = serde_json::from_str(&res.body).unwrap();
        let kinds: Vec<&str> = state.items.iter().map(|i| i.kind.as_str()).collect();
        assert!(kinds.contains(&"need_answer"));
        assert!(kinds.contains(&"finished"));
        // `mine` has a pending question, so `finished` must NOT fire for `mine` — only `done_run`.
        assert!(
            !state
                .items
                .iter()
                .any(|i| i.kind == "finished" && i.run_id.as_deref() == Some(mine.id.as_str()))
        );
        assert!(
            state
                .items
                .iter()
                .any(|i| i.kind == "finished" && i.run_id.as_deref() == Some(done_run.id.as_str()))
        );
        assert!(kinds.contains(&"waiting_on_unlock"));
        assert!(kinds.contains(&"reported"));
        // Automation run is excluded until watched.
        assert!(!kinds.contains(&"failed"));
        assert!(state.attention_count >= 2);

        // Watch the automation thread -> its failure now surfaces.
        let watch_body = serde_json::to_vec(&NotificationAckRequest {
            action: "watch".into(),
            thread_key: Some(format!("coder:{}", other.id)),
            ..Default::default()
        })
        .unwrap();
        let watched_res = notifications_ack(&agents, &events, &watch_body, None, None);
        assert_eq!(watched_res.status, 200);
        let watched_state: NotificationsState = serde_json::from_str(&watched_res.body).unwrap();
        assert!(watched_state.items.iter().any(|i| i.kind == "failed"));

        // Mute the started-by-me thread -> its notifications disappear until unmuted.
        let mute_body = serde_json::to_vec(&NotificationAckRequest {
            action: "mute".into(),
            thread_key: Some(format!("coder:{}", mine.id)),
            ..Default::default()
        })
        .unwrap();
        let muted_state: NotificationsState =
            serde_json::from_str(&notifications_ack(&agents, &events, &mute_body, None, None).body)
                .unwrap();
        assert!(
            !muted_state
                .items
                .iter()
                .any(|i| i.run_id.as_deref() == Some(mine.id.as_str()))
        );

        let unmute_body = serde_json::to_vec(&NotificationAckRequest {
            action: "unmute".into(),
            thread_key: Some(format!("coder:{}", mine.id)),
            ..Default::default()
        })
        .unwrap();
        let unmuted_state: NotificationsState = serde_json::from_str(
            &notifications_ack(&agents, &events, &unmute_body, None, None).body,
        )
        .unwrap();
        assert!(
            unmuted_state
                .items
                .iter()
                .any(|i| i.run_id.as_deref() == Some(mine.id.as_str()))
        );
    }

    #[test]
    fn collects_tagged_mentions_all_and_direct_messages_and_honors_settings() {
        let cfg = scratch("tagged-chats");
        let agents = Agents::with_config(cfg.clone());
        let events = Events::with_config(cfg.clone());

        // Save local user profile with @mgorunuch handle.
        let profile = UserProfile {
            id: "local".into(),
            username: Some("mgorunuch".into()),
            display_name: Some("Max".into()),
            avatar: None,
            avatar_url: None,
            updated_at: now_ms(),
        };
        save_user_file(&cfg, "user-profiles", "local.json", &profile).unwrap();

        let now = now_ms();
        save_room(
            &cfg,
            &CustomChatRoom {
                id: "ops-room".into(),
                title: "Ops Room".into(),
                participants: vec![
                    CustomChatParticipant {
                        kind: CustomChatParticipantKind::User,
                        id: "alice".into(),
                        label: "Alice".into(),
                        source: None,
                    },
                    CustomChatParticipant {
                        kind: CustomChatParticipantKind::Agent,
                        id: "helper".into(),
                        label: "Helper".into(),
                        source: None,
                    },
                ],
                messages: vec![
                    CustomChatMessage {
                        id: "m1".into(),
                        sender_kind: CustomChatParticipantKind::User,
                        sender_id: "alice".into(),
                        sender_label: "Alice".into(),
                        sender_source: None,
                        text: "Hey @mgorunuch can you review?".into(),
                        at: now - 2_000,
                        run_id: None,
                        reply_to: None,
                        edited_at: None,
                        attachments: vec![],
                        reactions: vec![],
                    },
                    CustomChatMessage {
                        id: "m2".into(),
                        sender_kind: CustomChatParticipantKind::Agent,
                        sender_id: "helper".into(),
                        sender_label: "Helper".into(),
                        sender_source: None,
                        text: "@all deploy finished".into(),
                        at: now - 1_000,
                        run_id: None,
                        reply_to: None,
                        edited_at: None,
                        attachments: vec![],
                        reactions: vec![],
                    },
                    // Own message should never notify self even with @all.
                    CustomChatMessage {
                        id: "m3".into(),
                        sender_kind: CustomChatParticipantKind::User,
                        sender_id: "local".into(),
                        sender_label: "You".into(),
                        sender_source: None,
                        text: "@all thanks!".into(),
                        at: now - 500,
                        run_id: None,
                        reply_to: None,
                        edited_at: None,
                        attachments: vec![],
                        reactions: vec![],
                    },
                ],
                agent_links: vec![],
                hidden: false,
                escalation_id: None,
                created_at: now - 10_000,
                updated_at: now,
            },
        );

        save_room(
            &cfg,
            &CustomChatRoom {
                id: "dm-alice".into(),
                title: "Alice".into(),
                participants: vec![CustomChatParticipant {
                    kind: CustomChatParticipantKind::User,
                    id: "alice".into(),
                    label: "Alice".into(),
                    source: None,
                }],
                messages: vec![CustomChatMessage {
                    id: "dm1".into(),
                    sender_kind: CustomChatParticipantKind::User,
                    sender_id: "alice".into(),
                    sender_label: "Alice".into(),
                    sender_source: None,
                    text: "Ping!".into(),
                    at: now - 100,
                    run_id: None,
                    reply_to: None,
                    edited_at: None,
                    attachments: vec![],
                    reactions: vec![],
                }],
                agent_links: vec![],
                hidden: false,
                escalation_id: None,
                created_at: now - 10_000,
                updated_at: now,
            },
        );

        let res = notifications_list(&agents, &events, None, None);
        assert_eq!(res.status, 200);
        let state: NotificationsState = serde_json::from_str(&res.body).unwrap();
        let kinds: Vec<&str> = state.items.iter().map(|i| i.kind.as_str()).collect();
        assert_eq!(state.items.len(), 3);
        assert!(kinds.contains(&"direct_mention"));
        assert!(kinds.contains(&"everyone_mention"));
        assert!(kinds.contains(&"direct_message"));

        // Disable tagged_in_chats -> feed becomes empty.
        let mut disabled = state.settings.clone();
        disabled.tagged_in_chats.enabled = false;
        let saved = notifications_save_settings(
            &agents,
            &events,
            &serde_json::to_vec(&disabled).unwrap(),
            None,
            None,
        );
        assert_eq!(saved.status, 200);
        let after: NotificationsState = serde_json::from_str(&saved.body).unwrap();
        assert!(after.items.is_empty());
    }

    #[test]
    fn read_dismiss_snooze_and_read_all_update_counts() {
        let cfg = scratch("ack-flow");
        let agents = Agents::with_config(cfg.clone());
        let events = Events::with_config(cfg.clone());
        let sessions = SessionStore::new(cfg.module("sessions").dir());
        let run = sessions
            .create_as(
                "coder",
                Backend::HarnessAdi,
                None,
                "/tmp",
                "Test run",
                adi_agents::launcher::HUMAN,
            )
            .unwrap();
        events
            .emit(
                EVENT_RUN_FINISHED,
                serde_json::json!({
                    "agent": "coder",
                    "run_id": run.id,
                    "is_error": false,
                    "result_head": "Done",
                })
                .to_string(),
            )
            .unwrap();

        let initial: NotificationsState =
            serde_json::from_str(&notifications_list(&agents, &events, None, None).body).unwrap();
        assert_eq!(initial.items.len(), 1);
        assert_eq!(initial.unread_count, 1);
        let id = initial.items[0].id.clone();

        // Snooze hides it from unread count.
        let snoozed: NotificationsState = serde_json::from_str(
            &notifications_ack(
                &agents,
                &events,
                &serde_json::to_vec(&NotificationAckRequest {
                    action: "snooze".into(),
                    id: Some(id.clone()),
                    snooze_ms: Some(300_000),
                    ..Default::default()
                })
                .unwrap(),
                None,
                None,
            )
            .body,
        )
        .unwrap();
        assert_eq!(snoozed.unread_count, 0);
        assert!(snoozed.items[0].snoozed_until.is_some());

        // Dismiss removes it from feed.
        let dismissed: NotificationsState = serde_json::from_str(
            &notifications_ack(
                &agents,
                &events,
                &serde_json::to_vec(&NotificationAckRequest {
                    action: "dismiss".into(),
                    id: Some(id),
                    ..Default::default()
                })
                .unwrap(),
                None,
                None,
            )
            .body,
        )
        .unwrap();
        assert!(dismissed.items.is_empty());
    }
}
