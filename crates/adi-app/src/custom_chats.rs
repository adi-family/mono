//! Async multimachine orchestrator for custom chat rooms.
//!
//! Custom chat rooms are stored on this machine (`<config>/custom-chats/<id>.json`), which acts
//! as the hub: local agents run against `app.agents`, while remote paired-node agents (`source:
//! Some(node)`) are launched, replied to, and synced over the mesh via [`viewer::proxy`] using
//! the standard `/api/agents/run`, `/api/agents/run/reply`, and `/api/agents/run/peek` endpoints
//! (so remote nodes do not even need custom-chat endpoints of their own).
//!
//! When an agent reply explicitly `@mentions` another participating agent (or `@all`), that target
//! agent is automatically dispatched into the room (excluding the author itself and bounded by
//! [`handlers::MAX_AGENT_RELAY_HOPS`] consecutive agent messages since the last human message).

use std::collections::HashSet;
use std::sync::Arc;

use adi_agents::Marker;
use adi_webapp_api::handlers::{self, FleetSender, Response, error, ok_json};
use adi_webapp_api::types::{
    AgentPeek, CustomChatAgentLink, CustomChatParticipant, CustomChatParticipantKind,
    CustomChatRoom, CustomChatRoomView, CustomChatsState, SendCustomChatMessage,
};
use tokio::task::JoinSet;

use crate::{App, viewer};

#[derive(serde::Deserialize)]
struct RemoteRunId {
    #[serde(default)]
    run_id: String,
}

async fn dispatch_remote_agent(
    app: &Arc<App>,
    node: &str,
    agent_name: &str,
    existing_run_id: Option<String>,
    reply_prompt: Option<String>,
    fresh_prompt: String,
) -> Result<(String, bool /* reused_existing */), String> {
    if let (Some(run_id), Some(prompt)) = (existing_run_id, reply_prompt) {
        let body = serde_json::to_vec(&serde_json::json!({
            "name": agent_name,
            "run_id": run_id,
            "message": prompt,
        }))
        .map_err(|e| format!("could not encode reply for @{node}:{agent_name}: {e}"))?;
        let resp = viewer::proxy(
            &app.secrets,
            "POST",
            node,
            "/api/agents/run/reply",
            Some("application/json"),
            None,
            &body,
        )
        .await;
        if resp.status == 200 {
            return Ok((run_id, true));
        }
    }

    let body = serde_json::to_vec(&serde_json::json!({
        "name": agent_name,
        "message": fresh_prompt,
    }))
    .map_err(|e| format!("could not encode launch for @{node}:{agent_name}: {e}"))?;
    let resp = viewer::proxy(
        &app.secrets,
        "POST",
        node,
        "/api/agents/run",
        Some("application/json"),
        None,
        &body,
    )
    .await;
    if resp.status != 200 {
        let detail = serde_json::from_str::<serde_json::Value>(&resp.body)
            .ok()
            .and_then(|v| {
                v.get("error")
                    .and_then(|e| e.as_str())
                    .map(ToString::to_string)
            })
            .unwrap_or_else(|| format!("HTTP {}", resp.status));
        return Err(format!("could not launch @{node}:{agent_name}: {detail}"));
    }
    let parsed: RemoteRunId = serde_json::from_str(&resp.body)
        .map_err(|e| format!("unexpected response from @{node}:{agent_name}: {e}"))?;
    Ok((parsed.run_id, false))
}

/// Dispatch one or more participating agents (local and/or remote) concurrently against `room`.
async fn dispatch_participants(
    app: &Arc<App>,
    room: &mut CustomChatRoom,
    participants: Vec<CustomChatParticipant>,
    markers: &[Marker],
    running_agents: &mut Vec<String>,
) -> Vec<String> {
    let mut dispatch_errors = Vec::new();
    let mut remote_jobs: Vec<(
        CustomChatParticipant,
        Option<usize>,
        Option<String>,
        Option<String>,
        String,
    )> = Vec::new();

    for participant in participants {
        match participant.source.as_deref() {
            None => {
                match handlers::dispatch_local_custom_chat_agent(
                    &app.agents,
                    room,
                    &participant.id,
                    markers,
                ) {
                    Ok(()) => {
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
                let (existing_run_id, reply_prompt) = match existing_idx {
                    Some(idx) => {
                        let link = &room.agent_links[idx];
                        let prompt = handlers::build_custom_chat_prompt(
                            room,
                            &participant.id,
                            Some(node),
                            link.last_prompted_msg_idx,
                            false,
                        );
                        (Some(link.run_id.clone()), Some(prompt))
                    }
                    None => (None, None),
                };
                let fresh_prompt =
                    handlers::build_custom_chat_prompt(room, &participant.id, Some(node), 0, true);
                remote_jobs.push((
                    participant,
                    existing_idx,
                    existing_run_id,
                    reply_prompt,
                    fresh_prompt,
                ));
            }
        }
    }

    if !remote_jobs.is_empty() {
        let mut set = JoinSet::new();
        for (participant, existing_idx, existing_run_id, reply_prompt, fresh_prompt) in remote_jobs
        {
            let app = Arc::clone(app);
            set.spawn(async move {
                let node = participant.source.clone().unwrap_or_default();
                let res = dispatch_remote_agent(
                    &app,
                    &node,
                    &participant.id,
                    existing_run_id,
                    reply_prompt,
                    fresh_prompt,
                )
                .await;
                (participant, existing_idx, res)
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
                    if !run_id.is_empty() {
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

    dispatch_errors
}

async fn sync_room(app: &Arc<App>, room: &mut CustomChatRoom) -> (bool, Vec<String>) {
    let prev_msg_count = room.messages.len();
    let (mut mutated, mut running_agents) =
        handlers::sync_local_room_agent_turns(&app.agents, room);

    // Collect remote links to peek concurrently.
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
                });
                let body = serde_json::to_vec(&payload).unwrap_or_default();
                let resp = viewer::proxy(
                    &app.secrets,
                    "POST",
                    &node,
                    "/api/agents/run/peek",
                    Some("application/json"),
                    None,
                    &body,
                )
                .await;
                if resp.status != 200 {
                    return None;
                }
                let peek: AgentPeek = serde_json::from_str(&resp.body).ok()?;
                Some((idx, node, agent, peek))
            });
        }

        let mut results = Vec::new();
        while let Some(joined) = set.join_next().await {
            if let Ok(Some(item)) = joined {
                results.push(item);
            }
        }
        // Apply in deterministic link order so message timestamps/ordering stay stable.
        results.sort_by_key(|(idx, _, _, _)| *idx);

        for (idx, node, agent, peek) in results {
            if peek.running {
                let key = handlers::custom_chat_agent_key(&agent, Some(&node));
                if !running_agents.contains(&key) {
                    running_agents.push(key);
                }
            }
            if handlers::apply_custom_chat_remote_turns(room, idx, &peek.turns) {
                mutated = true;
            }
        }
    }

    // Agent-to-agent @mention relay: if any newly ingested agent message explicitly tagged
    // another participating agent (or @all), dispatch those targets (bounded to avoid loops).
    if room.messages.len() > prev_msg_count
        && handlers::consecutive_agent_messages(room) <= handlers::MAX_AGENT_RELAY_HOPS
    {
        let mut relay_targets = Vec::new();
        let mut seen_keys = HashSet::new();
        for msg in &room.messages[prev_msg_count..] {
            if msg.sender_kind != CustomChatParticipantKind::Agent {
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
            let _ = dispatch_participants(app, room, relay_targets, &[], &mut running_agents).await;
            mutated = true;
        }
    }

    (mutated, running_agents)
}

/// `GET /api/custom-chats` — list all rooms, syncing both local and remote agent runs.
pub(crate) async fn list(app: &Arc<App>) -> Response {
    let rooms = match handlers::list_custom_chat_rooms(app.agents.config()) {
        Ok(rooms) => rooms,
        Err(e) => return error(500, &e),
    };

    let mut set = JoinSet::new();
    for mut room in rooms {
        let app = Arc::clone(app);
        set.spawn(async move {
            let (mutated, running_agents) = sync_room(&app, &mut room).await;
            if mutated {
                let _ = handlers::save_custom_chat_room(app.agents.config(), &room);
            }
            handlers::custom_chat_summary_of(&room, running_agents)
        });
    }

    let mut summaries = Vec::new();
    while let Some(joined) = set.join_next().await {
        if let Ok(summary) = joined {
            summaries.push(summary);
        }
    }

    summaries.sort_by(|a, b| {
        b.updated_at
            .cmp(&a.updated_at)
            .then_with(|| b.created_at.cmp(&a.created_at))
            .then_with(|| a.id.cmp(&b.id))
    });
    ok_json(&CustomChatsState { rooms: summaries })
}

/// `GET /api/custom-chats/get?id=<room_id>` — fetch one room and sync local + remote replies.
pub(crate) async fn get(app: &Arc<App>, id: &str) -> Response {
    let id = id.trim();
    if !handlers::valid_custom_chat_id(id) {
        return error(400, "invalid custom chat id");
    }
    let mut room = match handlers::load_custom_chat_room(app.agents.config(), id) {
        Ok(Some(room)) => room,
        Ok(None) => return error(404, &format!("custom chat “{id}” not found")),
        Err(e) => return error(500, &e),
    };
    let (mutated, running_agents) = sync_room(app, &mut room).await;
    if mutated {
        let _ = handlers::save_custom_chat_room(app.agents.config(), &room);
    }
    ok_json(&CustomChatRoomView {
        room,
        running_agents,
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
        Err(_) => return error(400, "expected { id, text, sender_label? }"),
    };
    let id = req.id.trim();
    if !handlers::valid_custom_chat_id(id) {
        return error(400, "invalid custom chat id");
    }
    let text = req.text.trim();
    if text.is_empty() {
        return error(400, "message text is required");
    }

    let mut room = match handlers::load_custom_chat_room(app.agents.config(), id) {
        Ok(Some(room)) => room,
        Ok(None) => return error(404, &format!("custom chat “{id}” not found")),
        Err(e) => return error(500, &e),
    };

    let (_, mut running_agents) = sync_room(app, &mut room).await;
    handlers::append_custom_chat_human_message(
        &mut room,
        sender,
        req.sender_label.as_deref(),
        text,
    );

    let triggered = handlers::select_triggered_agents(&room.participants, text);
    let markers = handlers::custom_chat_sender_markers(sender);
    let dispatch_errors =
        dispatch_participants(app, &mut room, triggered, &markers, &mut running_agents).await;

    if let Err(e) = handlers::save_custom_chat_room(app.agents.config(), &room) {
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
