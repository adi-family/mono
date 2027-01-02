//! Async multimachine orchestrator for custom chat rooms.
//!
//! Custom chat rooms are stored on this machine (`<config>/custom-chats/<id>.json`), which acts
//! as the hub: local agents run against `app.agents`, while remote paired-node agents (`source:
//! Some(node)`) are launched and replied to via [`viewer::post`], and synced via
//! [`viewer::proxy`], over the mesh using the standard `/api/agents/run`, `/api/agents/run/reply`,
//! and `/api/agents/run/peek` endpoints (so remote nodes do not even need custom-chat endpoints of
//! their own).
//!
//! When an agent reply explicitly `@mentions` another participating agent (or `@all`), that target
//! agent is automatically dispatched into the room (excluding the author itself and bounded by
//! [`handlers::MAX_AGENT_RELAY_HOPS`] relay rounds since the last human message).

use std::collections::{HashMap, HashSet};
use std::net::SocketAddr;
use std::sync::{Arc, OnceLock};
use std::time::{Duration, Instant};

use adi_agents::{Agents, Marker};
use adi_mesh::gateway;
use adi_secrets::Secrets;
use adi_webapp_api::handlers::{
    self, CUSTOM_CHAT_SYSTEM_SENDER_ID, CustomChatPendingQuestion, CustomChatRoomViewEnvelope,
    FleetSender, Response, error, ok_json,
};
use adi_webapp_api::types::{
    AgentPeek, CustomChatAgentLink, CustomChatParticipant, CustomChatParticipantKind,
    CustomChatRoom, CustomChatRoomView, CustomChatsState, EditCustomChatMessage,
    ReactCustomChatMessage, SendCustomChatMessage, UpdateCustomChat,
};
use tokio::task::JoinSet;
use tracing::warn;

use crate::{App, viewer};

const REMOTE_PEEK_TIMEOUT: Duration = Duration::from_secs(4);
const REMOTE_DISPATCH_TIMEOUT: Duration = Duration::from_secs(15);
const REMOTE_PEEK_TURN_LIMIT: usize = 24;
const RECENT_REMOTE_ACTIVITY_MS: u64 = 2 * 60 * 1000;
const WATCHER_MAX_DURATION: Duration = Duration::from_secs(15 * 60);

#[derive(serde::Deserialize)]
struct RemoteRunId {
    #[serde(default)]
    run_id: String,
}

#[derive(serde::Deserialize)]
struct RemoteAttachmentId {
    #[serde(default)]
    id: String,
}

struct RemoteAttachmentPayload {
    name: String,
    media_type: String,
    bytes: Vec<u8>,
}

struct RemoteDispatchJob {
    participant: CustomChatParticipant,
    existing_idx: Option<usize>,
    existing_run_id: Option<String>,
    reply_prompt: Option<String>,
    reply_attachments: Vec<RemoteAttachmentPayload>,
    fresh_prompt: String,
    fresh_attachments: Vec<RemoteAttachmentPayload>,
}

#[derive(Debug, Default, Clone)]
struct RelayState {
    last_human_msg_id: Option<String>,
    relay_rounds: usize,
}

#[derive(Debug, Default)]
struct SyncRoomResult {
    mutated: bool,
    running_agents: Vec<String>,
    pending_questions: Vec<CustomChatPendingQuestion>,
    sync_errors: Vec<String>,
}

fn room_async_lock(room_id: &str) -> Arc<tokio::sync::Mutex<()>> {
    static LOCKS: OnceLock<std::sync::Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>> =
        OnceLock::new();
    let map = LOCKS.get_or_init(|| std::sync::Mutex::new(HashMap::new()));
    let mut guard = map.lock().unwrap_or_else(|e| e.into_inner());
    Arc::clone(
        guard
            .entry(room_id.to_string())
            .or_insert_with(|| Arc::new(tokio::sync::Mutex::new(()))),
    )
}

fn remove_room_runtime_state(room_id: &str) {
    if let Some(map) = active_remote_rooms().lock().ok() {
        let mut map = map;
        map.remove(room_id);
    }
    if let Some(mut map) = relay_states().lock().ok() {
        map.remove(room_id);
    }
}

fn active_remote_rooms() -> &'static std::sync::Mutex<HashMap<String, Vec<String>>> {
    static ACTIVE: OnceLock<std::sync::Mutex<HashMap<String, Vec<String>>>> = OnceLock::new();
    ACTIVE.get_or_init(|| std::sync::Mutex::new(HashMap::new()))
}

fn watching_rooms() -> &'static std::sync::Mutex<HashSet<String>> {
    static WATCHING: OnceLock<std::sync::Mutex<HashSet<String>>> = OnceLock::new();
    WATCHING.get_or_init(|| std::sync::Mutex::new(HashSet::new()))
}

fn relay_states() -> &'static std::sync::Mutex<HashMap<String, RelayState>> {
    static RELAYS: OnceLock<std::sync::Mutex<HashMap<String, RelayState>>> = OnceLock::new();
    RELAYS.get_or_init(|| std::sync::Mutex::new(HashMap::new()))
}

fn set_active_remote_agents(room_id: &str, remote_running: Vec<String>) {
    let mut guard = active_remote_rooms()
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    if remote_running.is_empty() {
        guard.remove(room_id);
    } else {
        guard.insert(room_id.to_string(), remote_running);
    }
}

fn cached_active_remote_agents(room_id: &str) -> Option<Vec<String>> {
    let guard = active_remote_rooms()
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    guard.get(room_id).cloned()
}

fn last_human_msg_id(room: &CustomChatRoom) -> Option<String> {
    room.messages
        .iter()
        .rev()
        .find(|m| m.sender_kind == CustomChatParticipantKind::User)
        .map(|m| m.id.clone())
}

fn reset_relay_state(room: &CustomChatRoom) {
    let mut guard = relay_states().lock().unwrap_or_else(|e| e.into_inner());
    guard.insert(
        room.id.clone(),
        RelayState {
            last_human_msg_id: last_human_msg_id(room),
            relay_rounds: 0,
        },
    );
}

fn current_relay_rounds(room: &CustomChatRoom) -> usize {
    let current_human = last_human_msg_id(room);
    let guard = relay_states().lock().unwrap_or_else(|e| e.into_inner());
    if let Some(state) = guard.get(&room.id)
        && state.last_human_msg_id == current_human
    {
        return state.relay_rounds;
    }
    drop(guard);
    handlers::relay_rounds_since_last_human(room)
}

fn record_relay_round(room: &CustomChatRoom, next_rounds: usize) {
    let mut guard = relay_states().lock().unwrap_or_else(|e| e.into_inner());
    guard.insert(
        room.id.clone(),
        RelayState {
            last_human_msg_id: last_human_msg_id(room),
            relay_rounds: next_rounds,
        },
    );
}

fn response_error_detail(resp: &Response) -> String {
    serde_json::from_str::<serde_json::Value>(&resp.body)
        .ok()
        .and_then(|v| {
            v.get("error")
                .and_then(|e| e.as_str())
                .map(ToString::to_string)
        })
        .unwrap_or_else(|| format!("HTTP {}", resp.status))
}

fn load_remote_attachment_payloads(
    agents: &Agents,
    ids: &[String],
) -> Vec<RemoteAttachmentPayload> {
    ids.iter()
        .filter_map(|id| {
            let (att, bytes) = agents.attachment(id)?;
            Some(RemoteAttachmentPayload {
                name: att.name,
                media_type: att.media_type,
                bytes,
            })
        })
        .collect()
}

async fn upload_remote_attachments(
    secrets: &Secrets,
    gateway: SocketAddr,
    node: &str,
    payloads: &[RemoteAttachmentPayload],
) -> Vec<String> {
    let mut remote_ids = Vec::with_capacity(payloads.len());
    for item in payloads {
        let base_mime = item
            .media_type
            .split(';')
            .next()
            .unwrap_or_default()
            .trim()
            .to_ascii_lowercase();
        let content_type = if base_mime.is_empty()
            || matches!(
                base_mime.as_str(),
                "text/plain" | "application/x-www-form-urlencoded" | "multipart/form-data"
            ) {
            "application/octet-stream"
        } else {
            item.media_type.as_str()
        };
        let filename = (!item.name.trim().is_empty()).then_some(item.name.as_str());
        let uploaded = tokio::time::timeout(
            REMOTE_DISPATCH_TIMEOUT,
            viewer::post_bytes(
                secrets,
                gateway,
                node,
                "/api/agents/attachment",
                content_type,
                filename,
                item.bytes.clone(),
            ),
        )
        .await;
        match uploaded {
            Ok(Ok(raw)) => {
                if let Ok(parsed) = serde_json::from_str::<RemoteAttachmentId>(&raw)
                    && !parsed.id.trim().is_empty()
                {
                    remote_ids.push(parsed.id);
                }
            }
            Ok(Err(err)) => {
                warn!(
                    node = %node,
                    filename = %item.name,
                    error = %err.message,
                    "custom chat failed to forward attachment to remote node"
                );
            }
            Err(_) => {
                warn!(
                    node = %node,
                    filename = %item.name,
                    "custom chat timed out forwarding attachment to remote node"
                );
            }
        }
    }
    remote_ids
}

#[allow(clippy::too_many_arguments)]
async fn dispatch_remote_agent(
    secrets: &Secrets,
    gateway: SocketAddr,
    node: &str,
    agent_name: &str,
    existing_run_id: Option<String>,
    reply_prompt: Option<String>,
    reply_attachments: Vec<RemoteAttachmentPayload>,
    fresh_prompt: String,
    fresh_attachments: Vec<RemoteAttachmentPayload>,
) -> Result<(String, bool /* reused_existing */), String> {
    if let (Some(run_id), Some(prompt)) = (existing_run_id, reply_prompt) {
        let remote_ids = if reply_attachments.is_empty() {
            Vec::new()
        } else {
            upload_remote_attachments(secrets, gateway, node, &reply_attachments).await
        };
        let mut payload = serde_json::json!({
            "name": agent_name,
            "run_id": run_id,
            "message": prompt,
        });
        if !remote_ids.is_empty() {
            payload["attachments"] = serde_json::json!(remote_ids);
        }
        let body = serde_json::to_vec(&payload)
            .map_err(|e| format!("could not encode reply for @{node}:{agent_name}: {e}"))?;
        let replied = tokio::time::timeout(
            REMOTE_DISPATCH_TIMEOUT,
            viewer::post(secrets, gateway, node, "/api/agents/run/reply", body),
        )
        .await
        .map_err(|_| {
            format!(
                "timed out replying to @{node}:{agent_name} after {}s",
                REMOTE_DISPATCH_TIMEOUT.as_secs()
            )
        })?;
        match replied {
            Ok(_) => return Ok((run_id, true)),
            // Only fall back to launching a fresh run when the node says the prior run no longer
            // exists (404). Never duplicate runs on timeouts, unpaired or locked nodes, a node too
            // old to take replies, rate limits (429), or 5xx.
            Err(e) if e.node_status == Some(404) => {}
            Err(e) if !remote_ids.is_empty() && matches!(e.node_status, Some(400 | 415 | 501)) => {
                let fallback_body = serde_json::to_vec(&serde_json::json!({
                    "name": agent_name,
                    "run_id": run_id,
                    "message": prompt,
                }))
                .map_err(|err| format!("could not encode reply for @{node}:{agent_name}: {err}"))?;
                let retried = tokio::time::timeout(
                    REMOTE_DISPATCH_TIMEOUT,
                    viewer::post(
                        secrets,
                        gateway,
                        node,
                        "/api/agents/run/reply",
                        fallback_body,
                    ),
                )
                .await
                .map_err(|_| {
                    format!(
                        "timed out replying to @{node}:{agent_name} after {}s",
                        REMOTE_DISPATCH_TIMEOUT.as_secs()
                    )
                })?;
                match retried {
                    Ok(_) => return Ok((run_id, true)),
                    Err(err) if err.node_status == Some(404) => {}
                    Err(err) => {
                        return Err(format!(
                            "could not reply to @{node}:{agent_name}: {}",
                            err.message
                        ));
                    }
                }
            }
            Err(e) => {
                return Err(format!(
                    "could not reply to @{node}:{agent_name}: {}",
                    e.message
                ));
            }
        }
    }

    let remote_ids = if fresh_attachments.is_empty() {
        Vec::new()
    } else {
        upload_remote_attachments(secrets, gateway, node, &fresh_attachments).await
    };
    let mut payload = serde_json::json!({
        "name": agent_name,
        "message": fresh_prompt,
    });
    if !remote_ids.is_empty() {
        payload["attachments"] = serde_json::json!(remote_ids);
    }
    let body = serde_json::to_vec(&payload)
        .map_err(|e| format!("could not encode launch for @{node}:{agent_name}: {e}"))?;
    let launch_attempt = tokio::time::timeout(
        REMOTE_DISPATCH_TIMEOUT,
        viewer::post(secrets, gateway, node, "/api/agents/run", body),
    )
    .await
    .map_err(|_| {
        format!(
            "timed out launching @{node}:{agent_name} after {}s",
            REMOTE_DISPATCH_TIMEOUT.as_secs()
        )
    })?;
    let launched = match launch_attempt {
        Ok(ok) => ok,
        Err(e) if !remote_ids.is_empty() && matches!(e.node_status, Some(400 | 415 | 501)) => {
            let fallback_body = serde_json::to_vec(&serde_json::json!({
                "name": agent_name,
                "message": fresh_prompt,
            }))
            .map_err(|err| format!("could not encode launch for @{node}:{agent_name}: {err}"))?;
            tokio::time::timeout(
                REMOTE_DISPATCH_TIMEOUT,
                viewer::post(secrets, gateway, node, "/api/agents/run", fallback_body),
            )
            .await
            .map_err(|_| {
                format!(
                    "timed out launching @{node}:{agent_name} after {}s",
                    REMOTE_DISPATCH_TIMEOUT.as_secs()
                )
            })?
            .map_err(|err| format!("could not launch @{node}:{agent_name}: {}", err.message))?
        }
        Err(e) => {
            return Err(format!(
                "could not launch @{node}:{agent_name}: {}",
                e.message
            ));
        }
    };
    let parsed: RemoteRunId = serde_json::from_str(&launched)
        .map_err(|e| format!("unexpected response from @{node}:{agent_name}: {e}"))?;
    if parsed.run_id.trim().is_empty() {
        return Err(format!(
            "@{node}:{agent_name} started an interactive PTY session without a run id and cannot participate in custom chat transcripts"
        ));
    }
    Ok((parsed.run_id, false))
}

/// Dispatch one or more participating agents (local and/or remote) concurrently against `room`.
/// Returns `(dispatched_count, dispatch_errors)`.
#[allow(clippy::too_many_arguments)]
async fn dispatch_participants(
    agents: &Agents,
    secrets: &Secrets,
    gateway: SocketAddr,
    room: &mut CustomChatRoom,
    participants: Vec<CustomChatParticipant>,
    markers: &[Marker],
    sender: Option<FleetSender<'_>>,
    user_scope: Option<&str>,
    running_agents: &mut Vec<String>,
) -> (usize, Vec<String>) {
    let mut dispatched_count = 0usize;
    let mut dispatch_errors = Vec::new();
    let mut remote_jobs: Vec<RemoteDispatchJob> = Vec::new();

    for participant in participants {
        match participant.source.as_deref() {
            None => {
                match handlers::dispatch_local_custom_chat_agent_scoped(
                    agents,
                    room,
                    &participant.id,
                    markers,
                    sender,
                    user_scope,
                ) {
                    Ok(()) => {
                        dispatched_count += 1;
                        let key = handlers::custom_chat_agent_key(&participant.id, None);
                        if !running_agents.contains(&key) {
                            running_agents.push(key);
                        }
                    }
                    Err(err) => dispatch_errors.push(err),
                }
            }
            Some(node) => {
                let existing_idx = room.agent_links.iter().position(|link| {
                    link.agent == participant.id && link.source.as_deref() == Some(node)
                });
                let (existing_run_id, reply_prompt, reply_attachments) = match existing_idx {
                    Some(idx) => {
                        let link = &room.agent_links[idx];
                        let prompt = handlers::build_custom_chat_prompt(
                            room,
                            &participant.id,
                            Some(node),
                            link.last_prompted_msg_idx,
                            false,
                        );
                        let ids = handlers::custom_chat_window_attachment_ids(
                            room,
                            link.last_prompted_msg_idx,
                        );
                        (
                            Some(link.run_id.clone()),
                            Some(prompt),
                            load_remote_attachment_payloads(agents, &ids),
                        )
                    }
                    None => (None, None, Vec::new()),
                };
                let fresh_prompt =
                    handlers::build_custom_chat_prompt(room, &participant.id, Some(node), 0, true);
                let fresh_ids = handlers::custom_chat_window_attachment_ids(room, 0);
                let fresh_attachments = load_remote_attachment_payloads(agents, &fresh_ids);
                remote_jobs.push(RemoteDispatchJob {
                    participant,
                    existing_idx,
                    existing_run_id,
                    reply_prompt,
                    reply_attachments,
                    fresh_prompt,
                    fresh_attachments,
                });
            }
        }
    }

    if !remote_jobs.is_empty() {
        let mut set = JoinSet::new();
        for job in remote_jobs {
            let secrets = secrets.clone();
            set.spawn(async move {
                let node = job.participant.source.clone().unwrap_or_default();
                let res = dispatch_remote_agent(
                    &secrets,
                    gateway,
                    &node,
                    &job.participant.id,
                    job.existing_run_id,
                    job.reply_prompt,
                    job.reply_attachments,
                    job.fresh_prompt,
                    job.fresh_attachments,
                )
                .await;
                (job.participant, job.existing_idx, res)
            });
        }

        let msg_count = room.messages.len();
        while let Some(joined) = set.join_next().await {
            let Ok((participant, existing_idx, res)) = joined else {
                continue;
            };
            let node = participant.source.clone();
            match res {
                Ok((run_id, reused)) => {
                    dispatched_count += 1;
                    if let Some(idx) = existing_idx {
                        if reused {
                            room.agent_links[idx].last_prompted_msg_idx = msg_count;
                        } else {
                            room.agent_links[idx] = CustomChatAgentLink {
                                agent: participant.id.clone(),
                                source: node.clone(),
                                run_id,
                                synced_turn_seq: 0,
                                last_prompted_msg_idx: msg_count,
                            };
                        }
                    } else {
                        room.agent_links.push(CustomChatAgentLink {
                            agent: participant.id.clone(),
                            source: node.clone(),
                            run_id,
                            synced_turn_seq: 0,
                            last_prompted_msg_idx: msg_count,
                        });
                    }
                    let key = handlers::custom_chat_agent_key(&participant.id, node.as_deref());
                    if !running_agents.contains(&key) {
                        running_agents.push(key);
                    }
                }
                Err(err) => dispatch_errors.push(err),
            }
        }
    }

    // Keep cached remote running status fresh for non-blocking `list()` polls.
    let remote_running: Vec<String> = running_agents
        .iter()
        .filter(|k| k.contains(':'))
        .cloned()
        .collect();
    if !remote_running.is_empty() {
        set_active_remote_agents(&room.id, remote_running);
    }

    (dispatched_count, dispatch_errors)
}

async fn sync_room(app: &Arc<App>, room: &mut CustomChatRoom) -> SyncRoomResult {
    let prev_msg_count = room.messages.len();
    let (mut mutated, mut running_agents, mut pending_questions) =
        handlers::sync_local_room_agent_turns_detailed(&app.agents, room);
    let mut sync_errors = Vec::new();
    let mut remote_running_keys = Vec::new();

    // Collect remote links to peek concurrently (folded + bounded tail + short timeout).
    let remote_targets: Vec<(usize, String, String, String)> = room
        .agent_links
        .iter()
        .enumerate()
        .filter_map(|(idx, link)| {
            let node = link.source.as_deref()?.trim();
            if node.is_empty() || link.run_id.trim().is_empty() {
                return None;
            }
            Some((
                idx,
                node.to_string(),
                link.agent.clone(),
                link.run_id.clone(),
            ))
        })
        .collect();

    if !remote_targets.is_empty() {
        let mut set = JoinSet::new();
        for (idx, node, agent, run_id) in remote_targets {
            let app = Arc::clone(app);
            set.spawn(async move {
                let payload = serde_json::json!({
                    "name": agent,
                    "run_id": run_id,
                    "fold": true,
                    "limit": REMOTE_PEEK_TURN_LIMIT,
                    "visible_events": ["message.reaction"],
                });
                let body = serde_json::to_vec(&payload).unwrap_or_default();
                let resp = match tokio::time::timeout(
                    REMOTE_PEEK_TIMEOUT,
                    viewer::proxy(
                        &app.secrets,
                        "POST",
                        &node,
                        "/api/agents/run/peek",
                        Some("application/json"),
                        None,
                        &body,
                    ),
                )
                .await
                {
                    Ok(resp) => resp,
                    Err(_) => {
                        return (
                            idx,
                            node.clone(),
                            agent.clone(),
                            run_id,
                            Err(format!(
                                "@{node}:{agent}: timed out after {}s",
                                REMOTE_PEEK_TIMEOUT.as_secs()
                            )),
                        );
                    }
                };
                if resp.status != 200 {
                    let detail = response_error_detail(&resp);
                    return (
                        idx,
                        node.clone(),
                        agent.clone(),
                        run_id,
                        Err(format!("@{node}:{agent}: {detail}")),
                    );
                }
                match serde_json::from_str::<AgentPeek>(&resp.body) {
                    Ok(peek) => (idx, node, agent, run_id, Ok(peek)),
                    Err(err) => (
                        idx,
                        node.clone(),
                        agent.clone(),
                        run_id,
                        Err(format!("@{node}:{agent}: invalid peek response ({err})")),
                    ),
                }
            });
        }

        let mut results = Vec::new();
        while let Some(joined) = set.join_next().await {
            if let Ok(item) = joined {
                results.push(item);
            }
        }
        // Apply in deterministic link order so message timestamps/ordering stay stable.
        results.sort_by_key(|(idx, _, _, _, _)| *idx);

        for (idx, node, agent, run_id, outcome) in results {
            match outcome {
                Ok(peek) => {
                    let key = handlers::custom_chat_agent_key(&agent, Some(&node));
                    if peek.running {
                        if !running_agents.contains(&key) {
                            running_agents.push(key.clone());
                        }
                        if !remote_running_keys.contains(&key) {
                            remote_running_keys.push(key);
                        }
                    }
                    if let Some(ask) = peek.pending_question {
                        pending_questions.push(CustomChatPendingQuestion {
                            agent: agent.clone(),
                            source: Some(node.clone()),
                            run_id,
                            headline: ask.headline,
                        });
                    }
                    if handlers::apply_custom_chat_remote_turns(room, idx, &peek.turns) {
                        mutated = true;
                    }
                }
                Err(err) => {
                    warn!(room_id = %room.id, error = %err, "custom chat remote peek failed");
                    sync_errors.push(err);
                }
            }
        }
    }

    // Agent-to-agent @mention relay: if any newly ingested agent message explicitly tagged
    // another participating agent (or @all), dispatch those targets (bounded by relay rounds).
    if room.messages.len() > prev_msg_count {
        let mut relay_targets = Vec::new();
        let mut seen_keys = HashSet::new();
        for msg in &room.messages[prev_msg_count..] {
            if msg.sender_kind != CustomChatParticipantKind::Agent
                || msg.sender_id == CUSTOM_CHAT_SYSTEM_SENDER_ID
            {
                continue;
            }
            let targets = handlers::select_explicitly_mentioned_agents(
                &room.participants,
                &msg.text,
                Some((&msg.sender_id, msg.sender_source.as_deref())),
            );
            for target in targets {
                let key = handlers::custom_chat_agent_key(&target.id, target.source.as_deref())
                    .to_ascii_lowercase();
                if seen_keys.insert(key) {
                    relay_targets.push(target);
                }
            }
        }

        if !relay_targets.is_empty() {
            let rounds = current_relay_rounds(room);
            if rounds < handlers::MAX_AGENT_RELAY_HOPS {
                record_relay_round(room, rounds + 1);
                let (dispatched, relay_errors) = dispatch_participants(
                    &app.agents,
                    &app.secrets,
                    gateway::configured_addr(),
                    room,
                    relay_targets,
                    &[],
                    None,
                    None,
                    &mut running_agents,
                )
                .await;
                if dispatched > 0 {
                    mutated = true;
                    for key in &running_agents {
                        if key.contains(':') && !remote_running_keys.contains(key) {
                            remote_running_keys.push(key.clone());
                        }
                    }
                }
                for err in relay_errors {
                    warn!(room_id = %room.id, error = %err, "custom chat agent relay dispatch failed");
                    sync_errors.push(format!("relay: {err}"));
                }
            } else {
                warn!(
                    room_id = %room.id,
                    rounds,
                    cap = handlers::MAX_AGENT_RELAY_HOPS,
                    "custom chat agent relay cap reached"
                );
                let notice = format!(
                    "Stopped automatic agent relay after {} rounds. Send a message to continue.",
                    handlers::MAX_AGENT_RELAY_HOPS
                );
                if handlers::append_custom_chat_system_notice(room, &notice) {
                    mutated = true;
                }
            }
        }
    }

    set_active_remote_agents(&room.id, remote_running_keys);

    SyncRoomResult {
        mutated,
        running_agents,
        pending_questions,
        sync_errors,
    }
}

/// Spawn a coalesced background watcher for `room_id` so replies are ingested and agent-to-agent
/// relays still fire even after the browser tab closes.
fn ensure_background_room_watcher(app: Arc<App>, room_id: String) {
    {
        let mut guard = watching_rooms().lock().unwrap_or_else(|e| e.into_inner());
        if !guard.insert(room_id.clone()) {
            return;
        }
    }

    tokio::spawn(async move {
        let started = Instant::now();
        let mut ticks = 0u32;
        loop {
            let delay = if ticks < 15 {
                Duration::from_secs(2)
            } else {
                Duration::from_secs(4)
            };
            tokio::time::sleep(delay).await;
            ticks = ticks.saturating_add(1);

            if started.elapsed() >= WATCHER_MAX_DURATION {
                break;
            }

            let lock = room_async_lock(&room_id);
            let _guard = lock.lock().await;
            let Ok(Some(mut room)) = handlers::load_custom_chat_room(app.agents.config(), &room_id)
            else {
                remove_room_runtime_state(&room_id);
                break;
            };
            let base = room.clone();
            let sync = sync_room(&app, &mut room).await;
            if sync.mutated {
                let _ =
                    handlers::merge_and_save_custom_chat_room(app.agents.config(), &base, &room);
            }
            if sync.running_agents.is_empty() {
                break;
            }
        }

        let mut guard = watching_rooms().lock().unwrap_or_else(|e| e.into_inner());
        guard.remove(&room_id);
    });
}

fn has_remote_links(room: &CustomChatRoom) -> bool {
    room.agent_links
        .iter()
        .any(|link| link.source.as_deref().is_some_and(|s| !s.trim().is_empty()))
}

fn has_local_links(room: &CustomChatRoom) -> bool {
    room.agent_links.iter().any(|link| link.source.is_none())
}

/// `GET /api/custom-chats` scoped to `sender` without stalling on offline remote nodes.
pub(crate) async fn list_for(app: &Arc<App>, sender: Option<FleetSender<'_>>) -> Response {
    let rooms = match handlers::list_custom_chat_rooms(app.agents.config()) {
        Ok(rooms) => rooms,
        Err(e) => return error(500, &e),
    };

    let now_ms = handlers::custom_chat_now_ms();
    let canonical_id = handlers::canonical_sibling_viewer_id(app.agents.config(), sender);
    let viewer_siblings = handlers::sibling_member_ids(app.agents.config(), sender);
    let read_state =
        handlers::load_chat_read_state(app.agents.config(), &canonical_id).unwrap_or_default();
    let mut summaries = Vec::with_capacity(rooms.len());

    for room in rooms {
        if !handlers::custom_chat_sender_allowed(app.agents.config(), &room, sender) {
            continue;
        }

        let mut current = room;
        let mut running_agents = Vec::new();

        // Sync local links quickly without touching the network (skip idle hidden rooms).
        if !current.hidden && has_local_links(&current) {
            let lock = room_async_lock(&current.id);
            let _guard = lock.lock().await;
            if let Ok(Some(mut fresh)) =
                handlers::load_custom_chat_room(app.agents.config(), &current.id)
            {
                let base = fresh.clone();
                let prev_len = fresh.messages.len();
                let (mutated, local_running, _) =
                    handlers::sync_local_room_agent_turns_detailed(&app.agents, &mut fresh);
                if mutated {
                    let _ = handlers::merge_and_save_custom_chat_room(
                        app.agents.config(),
                        &base,
                        &fresh,
                    );
                }
                // If a new local message mentions another agent, wake the background watcher so
                // relays fire promptly without blocking list().
                let newly_mentioned = fresh.messages.len() > prev_len
                    && fresh.messages[prev_len..].iter().any(|msg| {
                        msg.sender_kind == CustomChatParticipantKind::Agent
                            && msg.sender_id != CUSTOM_CHAT_SYSTEM_SENDER_ID
                            && !handlers::select_explicitly_mentioned_agents(
                                &fresh.participants,
                                &msg.text,
                                Some((&msg.sender_id, msg.sender_source.as_deref())),
                            )
                            .is_empty()
                    });
                if newly_mentioned || !local_running.is_empty() {
                    ensure_background_room_watcher(Arc::clone(app), fresh.id.clone());
                }
                running_agents.extend(local_running);
                current = fresh;
            }
        }

        // Never stall `list()` waiting on remote peeks for historical/hidden/idle rooms.
        // Return cached remote running status immediately and kick off bounded background sync
        // only for active or recently updated visible rooms with remote links.
        if let Some(remote_running) = cached_active_remote_agents(&current.id) {
            for key in remote_running {
                if !running_agents.contains(&key) {
                    running_agents.push(key);
                }
            }
            if !current.hidden {
                ensure_background_room_watcher(Arc::clone(app), current.id.clone());
            }
        } else if !current.hidden
            && has_remote_links(&current)
            && now_ms.saturating_sub(current.updated_at) <= RECENT_REMOTE_ACTIVITY_MS
        {
            ensure_background_room_watcher(Arc::clone(app), current.id.clone());
        }

        summaries.push(handlers::custom_chat_summary_for_viewer_ids(
            &current,
            running_agents,
            &viewer_siblings,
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

/// `GET /api/custom-chats/get?id=<room_id>` — fetch one room scoped to `sender` and sync local + remote replies.
pub(crate) async fn get_for(app: &Arc<App>, id: &str, sender: Option<FleetSender<'_>>) -> Response {
    let id = id.trim();
    if !handlers::valid_custom_chat_id(id) {
        return error(400, "invalid custom chat id");
    }

    let lock = room_async_lock(id);
    let _guard = lock.lock().await;

    let mut room = match handlers::load_custom_chat_room(app.agents.config(), id) {
        Ok(Some(room)) => room,
        Ok(None) => return error(404, &format!("custom chat “{id}” not found")),
        Err(e) => return error(500, &e),
    };
    if !handlers::custom_chat_sender_allowed(app.agents.config(), &room, sender) {
        return error(403, "you are not a participant in this custom chat");
    }

    let base = room.clone();
    let sync = sync_room(app, &mut room).await;
    if sync.mutated {
        let _ = handlers::merge_and_save_custom_chat_room(app.agents.config(), &base, &room);
    }
    if !sync.running_agents.is_empty() {
        ensure_background_room_watcher(Arc::clone(app), room.id.clone());
    }
    ok_json(&CustomChatRoomViewEnvelope {
        view: CustomChatRoomView {
            room,
            running_agents: sync.running_agents,
        },
        dispatch_errors: Vec::new(),
        sync_errors: sync.sync_errors,
        pending_questions: sync.pending_questions,
        viewer_id: Some(handlers::custom_chat_viewer_id(sender)),
        viewer_siblings: handlers::sibling_member_ids(app.agents.config(), sender),
    })
}

/// `POST /api/custom-chats/message` — persist a human message and trigger matching local and
/// remote agents concurrently.
pub(crate) async fn message(
    app: &Arc<App>,
    body: &[u8],
    sender: Option<FleetSender<'_>>,
) -> Response {
    let req: SendCustomChatMessage = match serde_json::from_slice(body) {
        Ok(req) => req,
        Err(_) => return error(400, "expected { id, text?, attachments?, sender_label? }"),
    };
    let id = req.id.trim();
    if !handlers::valid_custom_chat_id(id) {
        return error(400, "invalid custom chat id");
    }
    let text = req.text.trim();
    let attachments = handlers::resolve_custom_chat_attachments(&app.agents, &req.attachments);
    if text.is_empty() && attachments.is_empty() {
        return error(400, "message text or attachments are required");
    }

    let lock = room_async_lock(id);
    let _guard = lock.lock().await;

    let mut room = match handlers::load_custom_chat_room(app.agents.config(), id) {
        Ok(Some(room)) => room,
        Ok(None) => return error(404, &format!("custom chat “{id}” not found")),
        Err(e) => return error(500, &e),
    };
    if !handlers::custom_chat_sender_allowed(app.agents.config(), &room, sender) {
        return error(403, "you are not a participant in this custom chat");
    }

    let base_before_sync = room.clone();
    let mut sync = sync_room(app, &mut room).await;
    let pre_human_snapshot = room.clone();

    handlers::append_custom_chat_human_message_with_attachments_for_config(
        app.agents.config(),
        &mut room,
        sender,
        req.sender_label.as_deref(),
        text,
        req.reply_to_id.as_deref(),
        attachments.clone(),
    );
    handlers::claim_custom_chat_attachments(&app.agents, &room.id, &attachments);
    reset_relay_state(&room);

    // Escalation chat rooms route replies through `adi-escalations` instead of generic
    // `agent_links` turn mirroring so internal SDLC turns never leak into the user's chat.
    if let Some(esc_id) = room.escalation_id.clone() {
        if let Err(e) =
            handlers::merge_and_save_custom_chat_room(app.agents.config(), &base_before_sync, &room)
        {
            return error(500, &e);
        }
        let sender_name = room
            .messages
            .last()
            .map(|m| m.sender_label.clone())
            .unwrap_or_else(|| "User".to_string());
        let escalations = adi_escalations::Escalations::with_config(app.agents.config().clone());
        match escalations.record_reply(&esc_id, &sender_name, text, "adi", false) {
            Ok((esc, msg)) => {
                if esc.is_delegated() {
                    dispatch_delegated_escalation_reply(&app.agents, &escalations, &esc, &msg);
                }
            }
            Err(adi_escalations::Error::AlreadySettled { .. }) => {
                // Allow trailing messages in a settled room without re-opening or erroring.
            }
            Err(e) => {
                warn!(escalation = %esc_id, error = %e, "failed to record escalation reply");
            }
        }
        let viewer_id = handlers::custom_chat_viewer_id(sender);
        let canonical_id = handlers::canonical_sibling_viewer_id(app.agents.config(), sender);
        let viewer_siblings = handlers::sibling_member_ids(app.agents.config(), sender);
        if let Some(last) = room.messages.last() {
            let _ = handlers::record_custom_chat_read(
                app.agents.config(),
                &canonical_id,
                &room.id,
                Some(last.id.clone()),
                last.at,
            );
        }
        return ok_json(&CustomChatRoomViewEnvelope {
            view: CustomChatRoomView {
                room,
                running_agents: Vec::new(),
            },
            dispatch_errors: Vec::new(),
            sync_errors: sync.sync_errors,
            pending_questions: Vec::new(),
            viewer_id: Some(viewer_id),
            viewer_siblings,
        });
    }

    let triggered = handlers::select_triggered_agents(&room.participants, text);
    let triggered_count = triggered.len();
    let markers = handlers::custom_chat_sender_markers(sender);
    let user_scope = handlers::custom_chat_user_scope(app.agents.config(), sender);
    let (dispatched_count, dispatch_errors) = dispatch_participants(
        &app.agents,
        &app.secrets,
        gateway::configured_addr(),
        &mut room,
        triggered,
        &markers,
        sender,
        user_scope.as_deref(),
        &mut sync.running_agents,
    )
    .await;

    // On total dispatch failure, do not persist the human message so retrying never creates
    // duplicate user messages; still save any pre-existing synced turns.
    if triggered_count > 0 && dispatched_count == 0 && !dispatch_errors.is_empty() {
        if sync.mutated {
            let _ = handlers::merge_and_save_custom_chat_room(
                app.agents.config(),
                &base_before_sync,
                &pre_human_snapshot,
            );
        }
        return error(502, &dispatch_errors.join("; "));
    }

    if let Err(e) =
        handlers::merge_and_save_custom_chat_room(app.agents.config(), &base_before_sync, &room)
    {
        return error(500, &e);
    }

    let viewer_id = handlers::custom_chat_viewer_id(sender);
    let canonical_id = handlers::canonical_sibling_viewer_id(app.agents.config(), sender);
    let viewer_siblings = handlers::sibling_member_ids(app.agents.config(), sender);
    if let Some(last) = room.messages.last() {
        let _ = handlers::record_custom_chat_read(
            app.agents.config(),
            &canonical_id,
            &room.id,
            Some(last.id.clone()),
            last.at,
        );
    }

    if dispatched_count > 0 || !sync.running_agents.is_empty() {
        ensure_background_room_watcher(Arc::clone(app), room.id.clone());
    }

    ok_json(&CustomChatRoomViewEnvelope {
        view: CustomChatRoomView {
            room,
            running_agents: sync.running_agents,
        },
        dispatch_errors,
        sync_errors: sync.sync_errors,
        pending_questions: sync.pending_questions,
        viewer_id: Some(viewer_id),
        viewer_siblings,
    })
}

/// `POST /api/custom-chats/message/edit` — edit an existing human message authored by `sender`
/// in-place under the per-room async lock.
pub(crate) async fn edit_message(
    app: &Arc<App>,
    body: &[u8],
    sender: Option<FleetSender<'_>>,
) -> Response {
    let req: EditCustomChatMessage = match serde_json::from_slice(body) {
        Ok(req) => req,
        Err(_) => return error(400, "expected { id, message_id, text }"),
    };
    let id = req.id.trim().to_string();
    if !handlers::valid_custom_chat_id(&id) {
        return error(400, "invalid custom chat id");
    }

    let lock = room_async_lock(&id);
    let _guard = lock.lock().await;

    let mut room = match handlers::load_custom_chat_room(app.agents.config(), &id) {
        Ok(Some(room)) => room,
        Ok(None) => return error(404, &format!("custom chat “{id}” not found")),
        Err(e) => return error(500, &e),
    };
    if !handlers::custom_chat_sender_allowed(app.agents.config(), &room, sender) {
        return error(403, "you are not a participant in this custom chat");
    }

    let base = room.clone();
    let viewer_siblings = handlers::sibling_member_ids(app.agents.config(), sender);
    let edited = match handlers::apply_custom_chat_message_edit_for_ids(
        &mut room,
        &viewer_siblings,
        &req.message_id,
        &req.text,
    ) {
        Ok(edited) => edited,
        Err((status, msg)) => return error(status, &msg),
    };

    let sync = sync_room(app, &mut room).await;
    if (edited || sync.mutated)
        && let Err(e) = handlers::merge_and_save_custom_chat_room(app.agents.config(), &base, &room)
    {
        return error(500, &e);
    }
    if !sync.running_agents.is_empty() {
        ensure_background_room_watcher(Arc::clone(app), room.id.clone());
    }

    ok_json(&CustomChatRoomViewEnvelope {
        view: CustomChatRoomView {
            room,
            running_agents: sync.running_agents,
        },
        dispatch_errors: Vec::new(),
        sync_errors: sync.sync_errors,
        pending_questions: sync.pending_questions,
        viewer_id: Some(handlers::custom_chat_viewer_id(sender)),
        viewer_siblings,
    })
}

/// `POST /api/custom-chats/message/react` — toggle an emoji reaction by `sender` under the
/// per-room async lock.
pub(crate) async fn react_message(
    app: &Arc<App>,
    body: &[u8],
    sender: Option<FleetSender<'_>>,
) -> Response {
    let req: ReactCustomChatMessage = match serde_json::from_slice(body) {
        Ok(req) => req,
        Err(_) => return error(400, "expected { id, message_id, emoji }"),
    };
    let id = req.id.trim().to_string();
    if !handlers::valid_custom_chat_id(&id) {
        return error(400, "invalid custom chat id");
    }

    let lock = room_async_lock(&id);
    let _guard = lock.lock().await;

    let mut room = match handlers::load_custom_chat_room(app.agents.config(), &id) {
        Ok(Some(room)) => room,
        Ok(None) => return error(404, &format!("custom chat “{id}” not found")),
        Err(e) => return error(500, &e),
    };
    if !handlers::custom_chat_sender_allowed(app.agents.config(), &room, sender) {
        return error(403, "you are not a participant in this custom chat");
    }

    let base = room.clone();
    let viewer_id = handlers::custom_chat_viewer_id(sender);
    let viewer_siblings = handlers::sibling_member_ids(app.agents.config(), sender);
    let reacted = match handlers::apply_custom_chat_message_reaction_for_ids(
        &mut room,
        &viewer_id,
        &viewer_siblings,
        &req.message_id,
        &req.emoji,
    ) {
        Ok(reacted) => reacted,
        Err((status, msg)) => return error(status, &msg),
    };

    let sync = sync_room(app, &mut room).await;
    if (reacted || sync.mutated)
        && let Err(e) = handlers::merge_and_save_custom_chat_room(app.agents.config(), &base, &room)
    {
        return error(500, &e);
    }
    if !sync.running_agents.is_empty() {
        ensure_background_room_watcher(Arc::clone(app), room.id.clone());
    }

    ok_json(&CustomChatRoomViewEnvelope {
        view: CustomChatRoomView {
            room,
            running_agents: sync.running_agents,
        },
        dispatch_errors: Vec::new(),
        sync_errors: sync.sync_errors,
        pending_questions: sync.pending_questions,
        viewer_id: Some(viewer_id),
        viewer_siblings,
    })
}

/// `POST /api/custom-chats/update` — async room update that prunes removed `agent_links` and
/// syncs both local and remote agent runs.
pub(crate) async fn update(
    app: &Arc<App>,
    body: &[u8],
    sender: Option<FleetSender<'_>>,
) -> Response {
    let req: UpdateCustomChat = match serde_json::from_slice(body) {
        Ok(req) => req,
        Err(_) => return error(400, "expected { id, title?, participants?, hidden? }"),
    };
    let id = req.id.trim().to_string();
    if !handlers::valid_custom_chat_id(&id) {
        return error(400, "invalid custom chat id");
    }

    let lock = room_async_lock(&id);
    let _guard = lock.lock().await;

    let mut room = match handlers::load_custom_chat_room(app.agents.config(), &id) {
        Ok(Some(room)) => room,
        Ok(None) => return error(404, &format!("custom chat “{id}” not found")),
        Err(e) => return error(500, &e),
    };
    if !handlers::custom_chat_sender_allowed(app.agents.config(), &room, sender) {
        return error(403, "you are not a participant in this custom chat");
    }

    let base = room.clone();
    if let Err(msg) = handlers::apply_custom_chat_update(&mut room, req) {
        return error(400, &msg);
    }

    let sync = sync_room(app, &mut room).await;
    if let Err(e) = handlers::merge_and_save_custom_chat_room(app.agents.config(), &base, &room) {
        return error(500, &e);
    }
    if !sync.running_agents.is_empty() {
        ensure_background_room_watcher(Arc::clone(app), room.id.clone());
    }

    ok_json(&CustomChatRoomViewEnvelope {
        view: CustomChatRoomView {
            room,
            running_agents: sync.running_agents,
        },
        dispatch_errors: Vec::new(),
        sync_errors: sync.sync_errors,
        pending_questions: sync.pending_questions,
        viewer_id: Some(handlers::custom_chat_viewer_id(sender)),
        viewer_siblings: handlers::sibling_member_ids(app.agents.config(), sender),
    })
}

/// `POST /api/custom-chats/delete` — async delete synchronized with the per-room mutex.
pub(crate) async fn delete(
    app: &Arc<App>,
    body: &[u8],
    sender: Option<FleetSender<'_>>,
) -> Response {
    let req: adi_webapp_api::types::CustomChatRef = match serde_json::from_slice(body) {
        Ok(req) => req,
        Err(_) => return error(400, "expected { id }"),
    };
    let id = req.id.trim().to_string();
    if !handlers::valid_custom_chat_id(&id) {
        return error(400, "invalid custom chat id");
    }

    let lock = room_async_lock(&id);
    let _guard = lock.lock().await;

    if let Ok(Some(room)) = handlers::load_custom_chat_room(app.agents.config(), &id)
        && !handlers::custom_chat_sender_allowed(app.agents.config(), &room, sender)
    {
        return error(403, "you are not a participant in this custom chat");
    }

    let resp = handlers::custom_chat_delete(&app.agents, body);
    if resp.status == 200 {
        remove_room_runtime_state(&id);
    }
    resp
}

/// Dispatch an inbound human reply on a **delegated** escalation (`handler_agent != caller_agent`)
/// to its assigned handler agent. Launches a dedicated run on the first reply and continues that
/// same run on subsequent follow-up replies.
pub(crate) fn dispatch_delegated_escalation_reply(
    agents: &Agents,
    escalations: &adi_escalations::Escalations,
    esc: &adi_escalations::Escalation,
    msg: &adi_escalations::EscalationMessage,
) {
    let Some(handler) = esc.handler_agent.as_deref() else {
        return;
    };
    let follow_up_prompt = format!(
        "User {} replied on escalation `{}` ({}):\n\n{}\n\n\
         Evaluate whether this answer satisfies the escalation criteria. If more detail is \
         needed, call `SendMessage` with `to: {:?}` and `escalation_id: {:?}`. Once sufficient, \
         call `SubmitRequestEscalation` with `escalation_id: {:?}`.",
        msg.sender, esc.id, esc.title, msg.text, esc.recipient, esc.id, esc.id
    );

    if let Some(run_id) = esc.handler_run_id.as_deref() {
        match agents.reply_as(
            handler,
            run_id,
            &follow_up_prompt,
            &[],
            &[],
            adi_agents::store::QueueMode::Asap,
        ) {
            Ok(_) => return,
            Err(adi_agents::Error::NotFound(_)) => {
                // Previous handler run was pruned; fall through to start a fresh run.
            }
            Err(e) => {
                warn!(
                    escalation = %esc.id,
                    handler = %handler,
                    run_id = %run_id,
                    error = %e,
                    "failed to forward escalation reply to handler run"
                );
                return;
            }
        }
    }

    let mut opening = format!(
        "You have been assigned to handle escalation `{}` (`{}`).\n\
         - Recipient: {}\n\
         - Initial question sent to recipient: {}\n",
        esc.id, esc.title, esc.recipient, esc.message
    );
    if let Some(criteria) = &esc.criteria {
        opening.push_str(&format!("- Sufficiency criteria: {criteria}\n"));
    }
    if let Some(schema) = &esc.output_schema {
        opening.push_str(&format!("- Required output_schema: {schema}\n"));
    }
    if let Some(context) = &esc.context {
        opening.push_str(&format!("- Context: {context}\n"));
    }
    opening.push_str(&format!(
        "\nLatest reply from {} (via {}):\n{}\n\n\
         Decide whether the reply is sufficient. If you need clarification, call `SendMessage` \
         with `to: {:?}` and `escalation_id: {:?}`. When you have a sufficient answer, call \
         `SubmitRequestEscalation` with `escalation_id: {:?}`.",
        msg.sender, msg.source_channel, msg.text, esc.recipient, esc.id, esc.id
    ));

    match agents.launch(
        handler,
        &opening,
        &adi_agents::LaunchOptions {
            launched_by: Some(adi_agents::launcher::AUTOMATION),
            ..adi_agents::LaunchOptions::default()
        },
    ) {
        Ok(adi_agents::Launch::Process { run_id, .. }) => {
            if let Err(e) = escalations.store().set_handler_run(&esc.id, &run_id) {
                warn!(escalation = %esc.id, error = %e, "couldn't persist handler_run_id");
            }
        }
        Ok(adi_agents::Launch::Pty { .. }) => {
            warn!(escalation = %esc.id, handler = %handler, "delegated handler is a pty agent");
        }
        Err(e) => {
            warn!(
                escalation = %esc.id,
                handler = %handler,
                error = %e,
                "couldn't launch delegated escalation handler agent"
            );
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::node::fake;
    use adi_webapp_api::types::CustomChatMessage;

    fn sample_room(id: &str, human_id: &str) -> CustomChatRoom {
        CustomChatRoom {
            id: id.to_string(),
            title: "Test".to_string(),
            participants: vec![
                CustomChatParticipant {
                    kind: CustomChatParticipantKind::Agent,
                    id: "alpha".to_string(),
                    label: "Alpha".to_string(),
                    source: None,
                },
                CustomChatParticipant {
                    kind: CustomChatParticipantKind::Agent,
                    id: "beta".to_string(),
                    label: "Beta".to_string(),
                    source: Some("studio".to_string()),
                },
            ],
            messages: vec![CustomChatMessage {
                id: human_id.to_string(),
                sender_kind: CustomChatParticipantKind::User,
                sender_id: "local".to_string(),
                sender_label: "You".to_string(),
                sender_source: None,
                text: "@all hello".to_string(),
                at: 1,
                run_id: None,
                reply_to: None,
                edited_at: None,
                attachments: Vec::new(),
                reactions: Vec::new(),
            }],
            agent_links: Vec::new(),
            hidden: false,
            escalation_id: None,
            created_at: 1,
            updated_at: 1,
        }
    }

    #[test]
    fn relay_state_tracks_rounds_and_resets_on_new_human_message() {
        let mut room = sample_room("cc-relay-state-test", "h-1");
        reset_relay_state(&room);
        assert_eq!(current_relay_rounds(&room), 0);

        record_relay_round(&room, 1);
        assert_eq!(current_relay_rounds(&room), 1);

        record_relay_round(&room, 2);
        assert_eq!(current_relay_rounds(&room), 2);

        // New human message invalidates the old round count automatically.
        room.messages.push(CustomChatMessage {
            id: "h-2".to_string(),
            sender_kind: CustomChatParticipantKind::User,
            sender_id: "local".to_string(),
            sender_label: "You".to_string(),
            sender_source: None,
            text: "next question".to_string(),
            at: 2,
            run_id: None,
            reply_to: None,
            edited_at: None,
            attachments: Vec::new(),
            reactions: Vec::new(),
        });
        assert_eq!(current_relay_rounds(&room), 0);
        remove_room_runtime_state(&room.id);
    }

    /// A room whose `beta`, on the node `studio`, has been talked to in the run `r-1`.
    fn room_talking_to_beta(id: &str) -> CustomChatRoom {
        let mut room = sample_room(id, "h-1");
        room.agent_links.push(CustomChatAgentLink {
            agent: "beta".to_string(),
            source: Some("studio".to_string()),
            run_id: "r-1".to_string(),
            synced_turn_seq: 7,
            last_prompted_msg_idx: 0,
        });
        room
    }

    /// Send what is new in `room` to `beta`, from the machine whose store is `hub`.
    async fn prompt_beta(
        hub: &fake::Store,
        gateway: SocketAddr,
        room: &mut CustomChatRoom,
    ) -> (usize, Vec<String>) {
        let beta = room.participants[1].clone();
        dispatch_participants(
            &Agents::with_config(hub.0.clone()),
            &Secrets::with_config(hub.0.clone()),
            gateway,
            room,
            vec![beta],
            &[],
            None,
            None,
            &mut Vec::new(),
        )
        .await
    }

    #[tokio::test]
    async fn a_run_its_node_no_longer_has_is_replaced_by_one_fresh_run() {
        let (hub, studio) = (
            fake::Store::new("chat-gone-hub"),
            fake::Store::new("chat-gone-node"),
        );
        viewer::pair_unlocked(&Secrets::with_config(hub.0.clone()), "studio");
        let agents = Agents::with_config(studio.0.clone());
        let beta = br#"{"name":"beta","backend":"harness:adi"}"#;
        assert_eq!(handlers::save_agent(&agents, beta, None).status, 200);
        // The fresh run is only named here: launching it would start an agent.
        let node = fake::Node::start(move |req| match req.path.as_str() {
            "/api/agents/run" => ok_json(&serde_json::json!({ "run_id": "r-2" })),
            "/api/agents/run/reply" => {
                let asked: serde_json::Value = serde_json::from_slice(&req.body).expect("json");
                if asked["run_id"] == "r-2" {
                    ok_json(&serde_json::json!({}))
                } else {
                    handlers::reply_run(&agents, &req.body, None)
                }
            }
            _ => error(404, "no such API endpoint"),
        })
        .await;
        let before = room_talking_to_beta("cc-run-gone");
        handlers::save_custom_chat_room(&hub.0, &before).expect("save");

        let mut room = before.clone();
        let sent = prompt_beta(&hub, node.gateway, &mut room).await;
        assert_eq!(sent, (1, vec![]));
        assert_eq!(
            node.served(),
            ["POST /api/agents/run/reply 404", "POST /api/agents/run 200"]
        );
        let fresh = CustomChatAgentLink {
            agent: "beta".to_string(),
            source: Some("studio".to_string()),
            run_id: "r-2".to_string(),
            synced_turn_seq: 0,
            last_prompted_msg_idx: 1,
        };
        assert_eq!(room.agent_links, [fresh]);

        handlers::merge_and_save_custom_chat_room(&hub.0, &before, &room).expect("merge");
        let mut room = handlers::load_custom_chat_room(&hub.0, &before.id)
            .expect("load")
            .expect("room");
        let sent = prompt_beta(&hub, node.gateway, &mut room).await;
        assert_eq!(sent, (1, vec![]));
        assert_eq!(
            node.served(),
            ["POST /api/agents/run/reply 200"],
            "the room goes on in the run that replaced the lost one"
        );
        remove_room_runtime_state(&room.id);
    }

    /// The router's 404 has the status of a lost run, and the run may be alive behind it.
    #[tokio::test]
    async fn a_node_with_no_reply_route_is_not_given_another_run() {
        let hub = fake::Store::new("chat-no-route-hub");
        viewer::pair_unlocked(&Secrets::with_config(hub.0.clone()), "studio");
        let node = fake::Node::start(|req| match req.path.as_str() {
            "/api/agents/run" => ok_json(&serde_json::json!({ "run_id": "r-2" })),
            _ => error(404, "no such API endpoint"),
        })
        .await;
        let mut room = room_talking_to_beta("cc-no-reply-route");
        let before = room.agent_links.clone();

        let (sent, errors) = prompt_beta(&hub, node.gateway, &mut room).await;
        assert_eq!(node.served(), ["POST /api/agents/run/reply 404"]);
        assert_eq!(sent, 0);
        assert_eq!(
            errors,
            [
                "could not reply to @studio:beta: studio has no /api/agents/run/reply endpoint — \
                 its adi is older than this one, so update it first"
            ]
        );
        assert_eq!(room.agent_links, before);
        remove_room_runtime_state(&room.id);
    }

    #[tokio::test]
    async fn a_node_that_is_not_paired_is_neither_replied_to_nor_given_a_run() {
        let hub = fake::Store::new("chat-unpaired-hub");
        let node = fake::Node::start(|_| ok_json(&serde_json::json!({ "run_id": "r-2" }))).await;
        let mut room = room_talking_to_beta("cc-unpaired");
        let before = room.agent_links.clone();

        let (sent, errors) = prompt_beta(&hub, node.gateway, &mut room).await;
        assert!(node.served().is_empty());
        assert_eq!(sent, 0);
        assert_eq!(
            errors,
            [
                "could not reply to @studio:beta: no node named \"studio\" is paired with this \
                 machine"
            ]
        );
        assert_eq!(room.agent_links, before);
        remove_room_runtime_state(&room.id);
    }

    #[tokio::test]
    async fn room_async_lock_serializes_same_room_and_allows_distinct_rooms() {
        let lock_a1 = room_async_lock("cc-lock-a");
        let lock_a2 = room_async_lock("cc-lock-a");
        let lock_b = room_async_lock("cc-lock-b");

        assert!(Arc::ptr_eq(&lock_a1, &lock_a2));
        assert!(!Arc::ptr_eq(&lock_a1, &lock_b));

        let guard_a = lock_a1.lock().await;
        assert!(lock_a2.try_lock().is_err());
        assert!(lock_b.try_lock().is_ok());
        drop(guard_a);
        assert!(lock_a2.try_lock().is_ok());
    }

    #[test]
    fn handlers_mention_scoping_pruning_and_merge_contracts() {
        let dir = std::env::temp_dir().join(format!(
            "adi-app-custom-chats-contract-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        let store = adi_agents::Agents::with_config(adi_config::Config::with_root(dir));

        let multi = vec![
            CustomChatParticipant {
                kind: CustomChatParticipantKind::Agent,
                id: "adi-agent".to_string(),
                label: "ADI Local".to_string(),
                source: None,
            },
            CustomChatParticipant {
                kind: CustomChatParticipantKind::Agent,
                id: "adi-agent".to_string(),
                label: "ADI Remote".to_string(),
                source: Some("hetzner-nosh".to_string()),
            },
        ];

        // Code blocks, inline code, and npm scopes are ignored; @local:adi-agent targets local only.
        let text = "Check `@all` and @tanstack/react-query\n```\n@hetzner-nosh:adi-agent\n```\nPing @local:adi-agent";
        let triggered = handlers::select_triggered_agents(&multi, text);
        assert_eq!(triggered.len(), 1);
        assert_eq!(triggered[0].id, "adi-agent");
        assert_eq!(triggered[0].source, None);

        // Bare @adi-agent prefers local-only instead of broadcasting to remote copies.
        let bare = handlers::select_triggered_agents(&multi, "@adi-agent status");
        assert_eq!(bare.len(), 1);
        assert_eq!(bare[0].source, None);

        // Fleet sender label cannot be spoofed by request body, and sender_source is set.
        let sender = FleetSender {
            petname: "alice-laptop",
            nickname: "Alice",
            user: "alice",
        };
        let (sid, slabel) = handlers::custom_chat_sender_info(Some(sender), Some("Spoofed"));
        assert_eq!(sid, "alice-laptop");
        assert_eq!(slabel, "Alice");

        // Create room with missing agent -> total dispatch failure must NOT persist human message.
        let created = handlers::custom_chat_create(
            &store,
            br#"{"title":"Ghost","participants":[{"kind":"agent","id":"no-such-agent","label":"Ghost"}]}"#,
        );
        assert_eq!(created.status, 200);
        let view: CustomChatRoomView = serde_json::from_str(&created.body).expect("view");
        let posted = handlers::custom_chat_message(
            &store,
            serde_json::to_vec(&SendCustomChatMessage {
                id: view.room.id.clone(),
                text: "hello".to_string(),
                sender_label: None,
                reply_to_id: None,
                attachments: Vec::new(),
            })
            .expect("json")
            .as_slice(),
            None,
        );
        assert_eq!(posted.status, 502);
        let reloaded = handlers::load_custom_chat_room(store.config(), &view.room.id)
            .expect("load")
            .expect("room");
        assert!(reloaded.messages.is_empty());

        // Merge does not resurrect a deleted room.
        let del = handlers::custom_chat_delete(
            &store,
            serde_json::to_vec(&adi_webapp_api::types::CustomChatRef {
                id: view.room.id.clone(),
            })
            .expect("json")
            .as_slice(),
        );
        assert_eq!(del.status, 200);
        let saved = handlers::merge_and_save_custom_chat_room(store.config(), &reloaded, &reloaded)
            .expect("merge");
        assert!(!saved);
        assert!(
            handlers::load_custom_chat_room(store.config(), &view.room.id)
                .expect("load")
                .is_none()
        );
    }

    #[tokio::test]
    async fn remote_agent_dispatch_forwards_hub_attachments() {
        let hub = fake::Store::new("chat-remote-att-hub");
        viewer::pair_unlocked(&Secrets::with_config(hub.0.clone()), "studio");
        let hub_agents = Agents::with_config(hub.0.clone());
        let stored = hub_agents
            .store_attachment("spec.pdf", "application/pdf", b"%PDF-1.7 remote")
            .expect("store");

        let received_attachments = Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
        let seen_reply = Arc::clone(&received_attachments);
        let node = fake::Node::start(move |req| match req.path.as_str() {
            "/api/agents/attachment" => ok_json(&serde_json::json!({
                "id": "remote-att-1",
                "name": "spec.pdf",
                "media_type": "application/pdf",
                "size": req.body.len(),
            })),
            "/api/agents/run/reply" => {
                let body: serde_json::Value = serde_json::from_slice(&req.body).expect("json");
                let atts: Vec<String> = body["attachments"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(|v| v.as_str().map(ToString::to_string))
                    .collect();
                *seen_reply.lock().expect("lock") = atts;
                ok_json(&serde_json::json!({}))
            }
            _ => error(404, "no such API endpoint"),
        })
        .await;

        let mut room = room_talking_to_beta("cc-remote-att");
        room.messages[0]
            .attachments
            .push(adi_webapp_api::types::AgentAttachment {
                id: stored.id,
                name: stored.name,
                media_type: stored.media_type,
                size: stored.size,
            });

        let (sent, errors) = prompt_beta(&hub, node.gateway, &mut room).await;
        assert_eq!(sent, 1);
        assert!(errors.is_empty(), "{errors:?}");
        assert_eq!(
            node.served(),
            [
                "POST /api/agents/attachment 200",
                "POST /api/agents/run/reply 200"
            ]
        );
        assert_eq!(
            *received_attachments.lock().expect("lock"),
            vec!["remote-att-1"]
        );
        remove_room_runtime_state(&room.id);
    }
}
