//! Server-relayed realtime voice, video, and screen-share hub (`GET /api/calls`,
//! `GET /api/calls/ws?room=<room_key>&name=<display_name>`).
//!
//! Each participant uploads their audio/video/screen stream **once** over a single WebSocket to
//! `adi-app`, which wraps the binary payload in a single shared `Arc<Vec<u8>>` with a 2-byte
//! `sender_slot` tag and fans it out in memory via non-blocking per-peer channels to all other
//! participants in the room. This avoids $O(N)$ client upload multiplication across group calls,
//! prevents slow peers from stalling fast peers, and works natively over both local HTTPS and
//! the iroh mesh (`*.n.adi`) without UDP/STUN/TURN/NAT traversal issues.
//!
//! ## Wire protocol
//! - **Text frames (JSON control):**
//!   - Server → Client:
//!     - `{"type":"welcome","room":"...","self":{...},"participants":[...]}`
//!     - `{"type":"peer_joined","peer":{...}}`
//!     - `{"type":"peer_left","slot":2}`
//!     - `{"type":"peer_state","slot":2,"muted":false,"video":true,"screen":false,"speaking":true,"name":"..."}`
//!   - Client → Server:
//!     - `{"type":"state","muted":bool,"video":bool,"screen":bool,"speaking":bool}`
//!     - `{"type":"rename","name":"..."}`
//! - **Binary frames (realtime media):**
//!   - Client → Server: `[kind: u8][flags: u8][payload...]`
//!     - `kind = 1`: Audio PCM16 mono (`flags`: sample-rate code, `1 = 16kHz`, `2 = 24kHz`)
//!     - `kind = 2`: Camera video frame (`flags`: `1 = image/webp`, `2 = image/jpeg`)
//!     - `kind = 3`: Screen share frame (`flags`: `1 = image/webp`, `2 = image/jpeg`)
//!   - Server → Other Clients: `[kind: u8][flags: u8][sender_slot_hi: u8][sender_slot_lo: u8][payload...]`

use std::collections::{HashMap, VecDeque};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use adi_webapp_api::handlers::{FleetSender, Response, error, ok_json};
use serde::{Deserialize, Serialize};
use tokio::net::TcpStream;
use tokio::sync::{Notify, mpsc};
use tokio::time::MissedTickBehavior;
use tracing::debug;

use crate::{App, http, ws};

/// Cap inbound media frames at 2 MiB (plenty for high-res screen frames while bounding memory).
const MAX_MEDIA_FRAME_BYTES: usize = 2 * 1024 * 1024;
const CONTROL_CHANNEL_CAP: usize = 64;
const DIRECT_WRITER_CHANNEL_CAP: usize = 16;
/// Per-receiver audio ring capacity (96 × 32ms ≈ 3s of burst absorption, drop-oldest on overflow).
const AUDIO_QUEUE_CAP: usize = 96;
const PING_INTERVAL: Duration = Duration::from_secs(20);
/// Disconnect half-open/stalled sockets if no inbound frame/pong arrives within 45s.
const PONG_LIVENESS_TIMEOUT: Duration = Duration::from_secs(45);
/// Bound every outbound socket write so a stalled receiver cannot hang the writer task forever.
const WRITE_TIMEOUT: Duration = Duration::from_secs(15);
const CLOSE_WRITE_TIMEOUT: Duration = Duration::from_secs(2);
const MAX_ROOM_LEN: usize = 160;
const MAX_NAME_LEN: usize = 64;

const MEDIA_KIND_AUDIO: u8 = 1;
const MEDIA_KIND_VIDEO: u8 = 2;
const MEDIA_KIND_SCREEN: u8 = 3;

const AUDIO_FLAG_16K: u8 = 1;
const AUDIO_FLAG_24K: u8 = 2;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct CallPeerInfo {
    pub slot: u16,
    pub id: String,
    pub name: String,
    pub muted: bool,
    pub video: bool,
    pub screen: bool,
    pub speaking: bool,
    pub joined_at: u64,
}

#[derive(Debug, Clone, Serialize)]
pub struct ActiveCallRoom {
    pub room: String,
    pub participants: Vec<CallPeerInfo>,
}

#[derive(Debug, Clone, Serialize)]
pub struct ActiveCallsResponse {
    pub rooms: Vec<ActiveCallRoom>,
}

#[derive(Debug, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
enum ClientControl {
    State {
        #[serde(default)]
        muted: Option<bool>,
        #[serde(default)]
        video: Option<bool>,
        #[serde(default)]
        screen: Option<bool>,
        #[serde(default)]
        speaking: Option<bool>,
    },
    Rename {
        name: String,
    },
    Ping,
}

enum WriterDirect {
    Pong(Vec<u8>),
    Text(String),
}

#[derive(Default)]
struct PeerMediaQueueInner {
    audio: VecDeque<Arc<Vec<u8>>>,
    visual_order: VecDeque<(u16, u8)>,
    visual_frames: HashMap<(u16, u8), Arc<Vec<u8>>>,
    closed: bool,
}

/// Prioritized per-peer outbound media buffer:
/// - Audio frames live in a dedicated bounded ring buffer (`AUDIO_QUEUE_CAP`, drop-oldest on
///   overflow) and are always drained ahead of visual frames so video/screen bursts never starve
///   or head-of-line-block voice.
/// - Video and screen-share frames coalesce per `(sender_slot, kind)` so slow receivers always
///   get the latest visual frame instead of accumulating megabytes of stale frames.
#[derive(Default)]
struct PeerMediaQueue {
    inner: Mutex<PeerMediaQueueInner>,
    notify: Notify,
}

impl PeerMediaQueue {
    fn push(&self, kind: u8, sender_slot: u16, frame: Arc<Vec<u8>>) {
        {
            let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            if inner.closed {
                return;
            }
            if kind == MEDIA_KIND_AUDIO {
                if inner.audio.len() >= AUDIO_QUEUE_CAP {
                    inner.audio.pop_front();
                }
                inner.audio.push_back(frame);
            } else {
                let key = (sender_slot, kind);
                if !inner.visual_frames.contains_key(&key) {
                    inner.visual_order.push_back(key);
                }
                inner.visual_frames.insert(key, frame);
            }
        }
        self.notify.notify_one();
    }

    fn try_pop_locked(inner: &mut PeerMediaQueueInner) -> Option<Arc<Vec<u8>>> {
        if let Some(audio) = inner.audio.pop_front() {
            return Some(audio);
        }
        while let Some(key) = inner.visual_order.pop_front() {
            if let Some(frame) = inner.visual_frames.remove(&key) {
                return Some(frame);
            }
        }
        None
    }

    #[cfg(test)]
    fn try_recv(&self) -> Option<Arc<Vec<u8>>> {
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        Self::try_pop_locked(&mut inner)
    }

    async fn recv(&self) -> Option<Arc<Vec<u8>>> {
        loop {
            // Register waiter before locking so notifications cannot be missed across await.
            let notified = self.notify.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            {
                let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
                if let Some(frame) = Self::try_pop_locked(&mut inner) {
                    return Some(frame);
                }
                if inner.closed {
                    return None;
                }
            }
            notified.await;
        }
    }

    fn close(&self) {
        {
            let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            inner.closed = true;
            inner.audio.clear();
            inner.visual_order.clear();
            inner.visual_frames.clear();
        }
        self.notify.notify_waiters();
    }
}

struct PeerHandle {
    info: CallPeerInfo,
    control_tx: mpsc::Sender<String>,
    media_queue: Arc<PeerMediaQueue>,
}

#[derive(Default)]
struct RoomState {
    next_slot: u16,
    peers: HashMap<u16, PeerHandle>,
    /// Latest tagged screen-share frame per active sharer so late joiners / reconnecting peers
    /// immediately see static screens without waiting for the next pixel change.
    latest_screen: HashMap<u16, Arc<Vec<u8>>>,
}

#[derive(Default)]
pub struct CallHub {
    rooms: Mutex<HashMap<String, RoomState>>,
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| u64::try_from(d.as_millis()).unwrap_or(u64::MAX))
        .unwrap_or(0)
}

pub fn valid_room_key(room: &str) -> bool {
    !room.is_empty()
        && room.len() <= MAX_ROOM_LEN
        && room.bytes().all(|b| {
            b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-' | b'_' | b':' | b'@' | b'/')
        })
}

fn sanitize_name(raw: &str, fallback: &str) -> String {
    let trimmed = raw.trim();
    let base = if trimmed.is_empty() {
        fallback
    } else {
        trimmed
    };
    base.chars().take(MAX_NAME_LEN).collect()
}

/// Tag a client's `[kind, flags, payload...]` frame with the 2-byte big-endian `sender_slot`.
/// Rejects empty payloads (`inbound.len() <= 2`), unknown kinds, and invalid audio rate flags.
pub fn tag_media_frame(sender_slot: u16, inbound: &[u8]) -> Option<Vec<u8>> {
    if inbound.len() <= 2 {
        return None;
    }
    let kind = inbound[0];
    if !matches!(
        kind,
        MEDIA_KIND_AUDIO | MEDIA_KIND_VIDEO | MEDIA_KIND_SCREEN
    ) {
        return None;
    }
    let flags = inbound[1];
    if kind == MEDIA_KIND_AUDIO && !matches!(flags, AUDIO_FLAG_16K | AUDIO_FLAG_24K) {
        return None;
    }
    let payload = &inbound[2..];
    let slot_bytes = sender_slot.to_be_bytes();
    let mut out = Vec::with_capacity(4 + payload.len());
    out.push(kind);
    out.push(flags);
    out.push(slot_bytes[0]);
    out.push(slot_bytes[1]);
    out.extend_from_slice(payload);
    Some(out)
}

/// Broadcast a JSON control message to every peer in `room` (except `skip_slot`).
/// If a lagging peer's bounded control channel is full (or already closed), evict that peer
/// immediately rather than silently dropping `peer_joined`/`peer_left`/`peer_state` and desyncing UI.
fn broadcast_control_locked(room: &mut RoomState, skip_slot: Option<u16>, msg: &str) -> bool {
    let mut pending_evictions = Vec::new();
    for (&slot, peer) in &room.peers {
        if Some(slot) == skip_slot {
            continue;
        }
        if peer.control_tx.try_send(msg.to_string()).is_err() {
            pending_evictions.push(slot);
        }
    }

    let mut evicted_any = false;
    while !pending_evictions.is_empty() {
        let mut evicted_now = Vec::new();
        for slot in pending_evictions.drain(..) {
            if let Some(removed) = room.peers.remove(&slot) {
                evicted_any = true;
                room.latest_screen.remove(&slot);
                removed.media_queue.close();
                // Dropping `removed.control_tx` closes `control_rx`, terminating the lagging writer.
                drop(removed);
                evicted_now.push(slot);
            }
        }
        for evicted_slot in evicted_now {
            let left_msg = serde_json::json!({
                "type": "peer_left",
                "slot": evicted_slot,
            })
            .to_string();
            for (&slot, peer) in &room.peers {
                if peer.control_tx.try_send(left_msg.clone()).is_err() {
                    pending_evictions.push(slot);
                }
            }
        }
    }
    evicted_any
}

impl CallHub {
    pub fn list_active(&self) -> ActiveCallsResponse {
        let guard = self.rooms.lock().unwrap_or_else(|e| e.into_inner());
        let mut rooms: Vec<ActiveCallRoom> = guard
            .iter()
            .filter(|(_, state)| !state.peers.is_empty())
            .map(|(room, state)| {
                let mut participants: Vec<CallPeerInfo> =
                    state.peers.values().map(|p| p.info.clone()).collect();
                participants.sort_by_key(|p| (p.joined_at, p.slot));
                ActiveCallRoom {
                    room: room.clone(),
                    participants,
                }
            })
            .collect();
        rooms.sort_by(|a, b| a.room.cmp(&b.room));
        ActiveCallsResponse { rooms }
    }

    fn join(
        &self,
        room_key: &str,
        id: String,
        name: String,
    ) -> Option<(
        CallPeerInfo,
        Vec<CallPeerInfo>,
        mpsc::Receiver<String>,
        Arc<PeerMediaQueue>,
    )> {
        let (control_tx, control_rx) = mpsc::channel(CONTROL_CHANNEL_CAP);
        let media_queue = Arc::new(PeerMediaQueue::default());

        let mut guard = self.rooms.lock().unwrap_or_else(|e| e.into_inner());
        let room = guard.entry(room_key.to_string()).or_default();

        // Find the next unused non-zero u16 slot in this room.
        let mut slot = room.next_slot.wrapping_add(1);
        for _ in 0..u16::MAX {
            if slot != 0 && !room.peers.contains_key(&slot) {
                break;
            }
            slot = slot.wrapping_add(1);
        }
        if slot == 0 || room.peers.contains_key(&slot) {
            return None;
        }
        room.next_slot = slot;

        let info = CallPeerInfo {
            slot,
            id,
            name,
            muted: false,
            video: false,
            screen: false,
            speaking: false,
            joined_at: now_ms(),
        };

        let joined_msg = serde_json::json!({
            "type": "peer_joined",
            "peer": info,
        })
        .to_string();
        broadcast_control_locked(room, None, &joined_msg);

        // Snapshot surviving peers and cached screen frames after any lagging peers were evicted.
        let existing: Vec<CallPeerInfo> = room.peers.values().map(|p| p.info.clone()).collect();
        for (&sharer_slot, frame) in &room.latest_screen {
            if sharer_slot != slot {
                media_queue.push(MEDIA_KIND_SCREEN, sharer_slot, Arc::clone(frame));
            }
        }

        room.peers.insert(
            slot,
            PeerHandle {
                info: info.clone(),
                control_tx,
                media_queue: Arc::clone(&media_queue),
            },
        );

        Some((info, existing, control_rx, media_queue))
    }

    fn update_peer_state(
        &self,
        room_key: &str,
        slot: u16,
        mutate: impl FnOnce(&mut CallPeerInfo),
    ) -> bool {
        let mut guard = self.rooms.lock().unwrap_or_else(|e| e.into_inner());
        let Some(room) = guard.get_mut(room_key) else {
            return false;
        };
        let Some(peer) = room.peers.get_mut(&slot) else {
            return false;
        };
        let before = peer.info.clone();
        mutate(&mut peer.info);
        let updated = peer.info.clone();
        if !updated.screen {
            room.latest_screen.remove(&slot);
        }
        let msg = serde_json::json!({
            "type": "peer_state",
            "slot": updated.slot,
            "name": updated.name,
            "muted": updated.muted,
            "video": updated.video,
            "screen": updated.screen,
            "speaking": updated.speaking,
        })
        .to_string();
        let evicted = broadcast_control_locked(room, Some(slot), &msg);
        if room.peers.is_empty() {
            guard.remove(room_key);
        }
        evicted
            || before.name != updated.name
            || before.muted != updated.muted
            || before.video != updated.video
            || before.screen != updated.screen
    }

    fn relay_media(&self, room_key: &str, sender_slot: u16, inbound: &[u8]) {
        let Some(tagged) = tag_media_frame(sender_slot, inbound) else {
            return;
        };
        let kind = tagged[0];
        let shared = Arc::new(tagged);
        let mut guard = self.rooms.lock().unwrap_or_else(|e| e.into_inner());
        let Some(room) = guard.get_mut(room_key) else {
            return;
        };
        // Only cache screen frames while the sender is actively sharing; prevents a late in-flight
        // frame from re-populating `latest_screen` after `screen = false` cleared it.
        if kind == MEDIA_KIND_SCREEN
            && room
                .peers
                .get(&sender_slot)
                .is_some_and(|peer| peer.info.screen)
        {
            room.latest_screen.insert(sender_slot, Arc::clone(&shared));
        }
        for (other_slot, other) in &room.peers {
            if *other_slot != sender_slot {
                // Non-blocking prioritized fan-out: audio buffers in a dedicated ring while
                // video/screen frames coalesce to the latest frame per sender so slow peers never
                // stall fast peers or starve voice behind video bursts.
                other
                    .media_queue
                    .push(kind, sender_slot, Arc::clone(&shared));
            }
        }
    }

    fn leave(&self, room_key: &str, slot: u16) -> bool {
        let mut guard = self.rooms.lock().unwrap_or_else(|e| e.into_inner());
        let Some(room) = guard.get_mut(room_key) else {
            return false;
        };
        let Some(removed) = room.peers.remove(&slot) else {
            return false;
        };
        room.latest_screen.remove(&slot);
        removed.media_queue.close();
        if room.peers.is_empty() {
            guard.remove(room_key);
            return true;
        }
        let left_msg = serde_json::json!({
            "type": "peer_left",
            "slot": slot,
        })
        .to_string();
        broadcast_control_locked(room, None, &left_msg);
        if room.peers.is_empty() {
            guard.remove(room_key);
        }
        true
    }
}

/// `GET /api/calls` — list currently active calls and their connected participants.
pub fn list_active(app: &App) -> Response {
    ok_json(&app.calls.list_active())
}

/// `GET /api/calls/ws?room=<room>&name=<display_name>` — upgrade and relay media for one peer.
pub async fn serve(
    mut stream: TcpStream,
    req: &http::Request,
    app: &Arc<App>,
    sender: Option<FleetSender<'_>>,
) -> anyhow::Result<()> {
    let room_key = req.query_param("room").unwrap_or_default();
    let room_key = room_key.trim().to_string();
    if !valid_room_key(&room_key) {
        let resp = error(400, "invalid or missing call room");
        return http::write_json(&mut stream, resp.status, &resp.body).await;
    }

    let Some(ws_key) = req.header("sec-websocket-key") else {
        let resp = error(400, "missing Sec-WebSocket-Key");
        return http::write_json(&mut stream, resp.status, &resp.body).await;
    };

    let requested_name = req.query_param("name").unwrap_or_default();
    let profile_label =
        adi_webapp_api::handlers::user_profile_preferred_label(app.agents.config(), sender);
    let (peer_id, peer_name) = match sender {
        Some(s) => {
            let id = s.petname.trim().to_string();
            let default_name = profile_label
                .as_deref()
                .filter(|v| !v.is_empty())
                .or_else(|| {
                    let nick = s.nickname.trim();
                    (!nick.is_empty()).then_some(nick)
                })
                .unwrap_or(&id);
            let name = sanitize_name(&requested_name, default_name);
            (id, name)
        }
        None => (
            "local".to_string(),
            sanitize_name(&requested_name, profile_label.as_deref().unwrap_or("You")),
        ),
    };

    let Some((self_info, existing_peers, mut control_rx, media_queue)) =
        app.calls.join(&room_key, peer_id, peer_name)
    else {
        let resp = error(503, "call room is full");
        return http::write_json(&mut stream, resp.status, &resp.body).await;
    };
    let slot = self_info.slot;

    // Disable Nagle's algorithm so small 32ms voice packets flush immediately without TCP stalls.
    let _ = stream.set_nodelay(true);

    if let Err(err) = ws::write_upgrade(&mut stream, ws_key).await {
        app.calls.leave(&room_key, slot);
        return Err(err);
    }
    app.live.nudge();

    let (mut rd, mut wr) = stream.into_split();
    let mut reader = ws::Reader::with_max_payload(req.rest.clone(), MAX_MEDIA_FRAME_BYTES);

    let welcome = serde_json::json!({
        "type": "welcome",
        "room": room_key,
        "self": self_info,
        "participants": existing_peers,
    })
    .to_string();
    if let Err(err) = tokio::time::timeout(WRITE_TIMEOUT, ws::write_text(&mut wr, &welcome))
        .await
        .map_err(|_| anyhow::anyhow!("call websocket welcome write timed out"))
        .and_then(|res| res)
    {
        app.calls.leave(&room_key, slot);
        app.live.nudge();
        return Err(err);
    }

    let started = Instant::now();
    let last_inbound_ms = Arc::new(AtomicU64::new(0));
    let (direct_tx, mut direct_rx) = mpsc::channel::<WriterDirect>(DIRECT_WRITER_CHANNEL_CAP);

    let writer_last_inbound = Arc::clone(&last_inbound_ms);
    let writer_room = room_key.clone();
    let mut writer_handle: tokio::task::JoinHandle<anyhow::Result<()>> = tokio::spawn(async move {
        let mut ping = tokio::time::interval(PING_INTERVAL);
        ping.set_missed_tick_behavior(MissedTickBehavior::Delay);
        // First tick fires immediately; consume it so the first ping is after PING_INTERVAL.
        ping.tick().await;

        let liveness_ms = u64::try_from(PONG_LIVENESS_TIMEOUT.as_millis()).unwrap_or(u64::MAX);
        loop {
            tokio::select! {
                biased;
                ctrl = control_rx.recv() => {
                    match ctrl {
                        Some(text) => {
                            match tokio::time::timeout(WRITE_TIMEOUT, ws::write_text(&mut wr, &text)).await {
                                Ok(Ok(())) => {}
                                Ok(Err(err)) => return Err(err),
                                Err(_) => anyhow::bail!("call websocket control write timed out"),
                            }
                        }
                        None => {
                            let _ = tokio::time::timeout(CLOSE_WRITE_TIMEOUT, ws::write_close(&mut wr)).await;
                            return Ok(());
                        }
                    }
                }
                Some(direct) = direct_rx.recv() => {
                    let step = match direct {
                        WriterDirect::Pong(payload) => {
                            tokio::time::timeout(WRITE_TIMEOUT, ws::write_pong(&mut wr, &payload)).await
                        }
                        WriterDirect::Text(text) => {
                            tokio::time::timeout(WRITE_TIMEOUT, ws::write_text(&mut wr, &text)).await
                        }
                    };
                    match step {
                        Ok(Ok(())) => {}
                        Ok(Err(err)) => return Err(err),
                        Err(_) => anyhow::bail!("call websocket direct write timed out"),
                    }
                }
                media = media_queue.recv() => {
                    match media {
                        Some(bytes) => {
                            match tokio::time::timeout(WRITE_TIMEOUT, ws::write_binary(&mut wr, &bytes)).await {
                                Ok(Ok(())) => {}
                                Ok(Err(err)) => return Err(err),
                                Err(_) => anyhow::bail!("call websocket media write timed out"),
                            }
                        }
                        None => return Ok(()),
                    }
                }
                _ = ping.tick() => {
                    let elapsed = u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX);
                    let last = writer_last_inbound.load(Ordering::Relaxed);
                    if elapsed.saturating_sub(last) >= liveness_ms {
                        debug!(room = %writer_room, slot, "disconnecting stale call peer after pong timeout");
                        let _ = tokio::time::timeout(CLOSE_WRITE_TIMEOUT, ws::write_close(&mut wr)).await;
                        return Ok(());
                    }
                    match tokio::time::timeout(WRITE_TIMEOUT, ws::write_ping(&mut wr)).await {
                        Ok(Ok(())) => {}
                        Ok(Err(err)) => return Err(err),
                        Err(_) => anyhow::bail!("call websocket ping write timed out"),
                    }
                }
            }
        }
    });

    let reader_app = Arc::clone(app);
    let reader_room = room_key.clone();
    let reader_last_inbound = Arc::clone(&last_inbound_ms);
    let mut reader_handle: tokio::task::JoinHandle<anyhow::Result<()>> = tokio::spawn(async move {
        loop {
            match reader.next(&mut rd).await {
                Ok(Some(ws::Frame::Binary(bytes))) => {
                    reader_last_inbound.store(
                        u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX),
                        Ordering::Relaxed,
                    );
                    reader_app.calls.relay_media(&reader_room, slot, &bytes);
                }
                Ok(Some(ws::Frame::Text(text))) => {
                    reader_last_inbound.store(
                        u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX),
                        Ordering::Relaxed,
                    );
                    if let Ok(ctrl) = serde_json::from_str::<ClientControl>(&text) {
                        match ctrl {
                            ClientControl::State {
                                muted,
                                video,
                                screen,
                                speaking,
                            } => {
                                let should_nudge = reader_app.calls.update_peer_state(
                                    &reader_room,
                                    slot,
                                    |info| {
                                        if let Some(v) = muted {
                                            info.muted = v;
                                        }
                                        if let Some(v) = video {
                                            info.video = v;
                                        }
                                        if let Some(v) = screen {
                                            info.screen = v;
                                        }
                                        if let Some(v) = speaking {
                                            info.speaking = v;
                                        }
                                    },
                                );
                                if should_nudge {
                                    reader_app.live.nudge();
                                }
                            }
                            ClientControl::Rename { name } => {
                                let clean = sanitize_name(&name, "");
                                if !clean.is_empty()
                                    && reader_app.calls.update_peer_state(
                                        &reader_room,
                                        slot,
                                        |info| {
                                            info.name = clean;
                                        },
                                    )
                                {
                                    reader_app.live.nudge();
                                }
                            }
                            ClientControl::Ping => {
                                let _ = direct_tx.try_send(WriterDirect::Text(
                                    "{\"type\":\"pong\"}".to_string(),
                                ));
                            }
                        }
                    }
                }
                Ok(Some(ws::Frame::Ping(payload))) => {
                    reader_last_inbound.store(
                        u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX),
                        Ordering::Relaxed,
                    );
                    if direct_tx.try_send(WriterDirect::Pong(payload)).is_err() {
                        return Ok(());
                    }
                }
                Ok(Some(ws::Frame::Pong)) => {
                    reader_last_inbound.store(
                        u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX),
                        Ordering::Relaxed,
                    );
                }
                Ok(Some(ws::Frame::Close) | None) => {
                    return Ok(());
                }
                Err(err) => {
                    debug!(room = %reader_room, slot, error = %err, "call websocket closed with error");
                    return Ok(());
                }
            }
        }
    });

    let result: anyhow::Result<()> = tokio::select! {
        r = &mut reader_handle => {
            writer_handle.abort();
            match r {
                Ok(res) => res,
                Err(_) => Ok(()),
            }
        }
        w = &mut writer_handle => {
            reader_handle.abort();
            match w {
                Ok(res) => res,
                Err(_) => Ok(()),
            }
        }
    };

    if app.calls.leave(&room_key, slot) {
        app.live.nudge();
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn room_key_validation() {
        assert!(valid_room_key("custom:cc-1234"));
        assert!(valid_room_key("chat:local:adi-agent:run_42"));
        assert!(valid_room_key("chat:hetzner-nosh:ihor-base:17975000-001"));
        assert!(!valid_room_key(""));
        assert!(!valid_room_key("room with spaces"));
        assert!(!valid_room_key("room?bad=1"));
    }

    #[test]
    fn media_frame_tagging_validates_kind_flags_and_non_empty_payload() {
        let tagged = tag_media_frame(0x0102, &[MEDIA_KIND_AUDIO, AUDIO_FLAG_16K, 0xAA, 0xBB])
            .expect("tagged 16k");
        assert_eq!(
            tagged,
            vec![MEDIA_KIND_AUDIO, AUDIO_FLAG_16K, 0x01, 0x02, 0xAA, 0xBB]
        );
        let tagged_24k = tag_media_frame(0x0007, &[MEDIA_KIND_AUDIO, AUDIO_FLAG_24K, 0x10, 0x20])
            .expect("tagged 24k");
        assert_eq!(
            tagged_24k,
            vec![MEDIA_KIND_AUDIO, AUDIO_FLAG_24K, 0x00, 0x07, 0x10, 0x20]
        );

        // Invalid audio rate flags must be rejected.
        assert!(tag_media_frame(1, &[MEDIA_KIND_AUDIO, 0, 0xAA]).is_none());
        assert!(tag_media_frame(1, &[MEDIA_KIND_AUDIO, 3, 0xAA]).is_none());
        assert!(tag_media_frame(1, &[MEDIA_KIND_AUDIO, 255, 0xAA]).is_none());

        // Empty 0-byte payloads (len <= 2) must be rejected for all kinds.
        assert!(tag_media_frame(1, &[MEDIA_KIND_AUDIO, AUDIO_FLAG_16K]).is_none());
        assert!(tag_media_frame(1, &[MEDIA_KIND_VIDEO, 1]).is_none());
        assert!(tag_media_frame(1, &[MEDIA_KIND_SCREEN, 1]).is_none());
        assert!(tag_media_frame(1, &[MEDIA_KIND_AUDIO]).is_none());
        assert!(tag_media_frame(1, &[]).is_none());

        // Unknown media kind must be rejected.
        assert!(tag_media_frame(1, &[99, 1, 1]).is_none());
    }

    #[test]
    fn hub_relays_media_and_cleans_up_empty_rooms() {
        let hub = CallHub::default();
        let (p1, existing1, mut ctrl1, media1) = hub
            .join("custom:r1", "local".into(), "Alice".into())
            .unwrap();
        assert!(existing1.is_empty());

        let (p2, existing2, mut ctrl2, media2) =
            hub.join("custom:r1", "bob".into(), "Bob".into()).unwrap();
        assert_eq!(existing2.len(), 1);
        assert_eq!(existing2[0].slot, p1.slot);

        // Peer 1 receives peer_joined for Peer 2.
        let joined = ctrl1.try_recv().expect("peer_joined");
        assert!(joined.contains("\"peer_joined\""));
        assert!(joined.contains("\"Bob\""));

        // Active list reports 1 room with 2 peers.
        let active = hub.list_active();
        assert_eq!(active.rooms.len(), 1);
        assert_eq!(active.rooms[0].participants.len(), 2);

        // Peer 1 uploads media once; only Peer 2 receives it (never echoed to Peer 1).
        hub.relay_media("custom:r1", p1.slot, &[MEDIA_KIND_AUDIO, 1, 10, 20, 30]);
        assert!(media1.try_recv().is_none());
        let received = media2.try_recv().expect("media for peer 2");
        assert_eq!(
            &received[..],
            &[MEDIA_KIND_AUDIO, 1, 0, p1.slot as u8, 10, 20, 30]
        );

        // Leaving notifies peer 2, and last peer removes the room.
        hub.leave("custom:r1", p1.slot);
        let left = ctrl2.try_recv().expect("peer_left");
        assert!(left.contains("\"peer_left\""));

        hub.leave("custom:r1", p2.slot);
        assert!(hub.list_active().rooms.is_empty());
    }

    #[test]
    fn media_queue_prioritizes_audio_coalesces_visual_and_drops_oldest_audio() {
        let queue = PeerMediaQueue::default();

        // Push 2 stale video frames and 1 screen frame from sender 1, then an audio frame.
        queue.push(
            MEDIA_KIND_VIDEO,
            1,
            Arc::new(vec![MEDIA_KIND_VIDEO, 1, 0, 1, 10]),
        );
        queue.push(
            MEDIA_KIND_VIDEO,
            1,
            Arc::new(vec![MEDIA_KIND_VIDEO, 1, 0, 1, 11]),
        );
        queue.push(
            MEDIA_KIND_SCREEN,
            1,
            Arc::new(vec![MEDIA_KIND_SCREEN, 1, 0, 1, 20]),
        );
        queue.push(
            MEDIA_KIND_AUDIO,
            1,
            Arc::new(vec![MEDIA_KIND_AUDIO, 1, 0, 1, 99]),
        );

        // Audio must drain BEFORE queued visual frames.
        let first = queue.try_recv().expect("audio first");
        assert_eq!(first[0], MEDIA_KIND_AUDIO);
        assert_eq!(first[4], 99);

        // Video coalesced to the latest frame (payload 11, not 10).
        let second = queue.try_recv().expect("latest video");
        assert_eq!(second[0], MEDIA_KIND_VIDEO);
        assert_eq!(second[4], 11);

        // Screen frame follows intact.
        let third = queue.try_recv().expect("screen frame");
        assert_eq!(third[0], MEDIA_KIND_SCREEN);
        assert_eq!(third[4], 20);
        assert!(queue.try_recv().is_none());

        // Pushing more than AUDIO_QUEUE_CAP audio frames drops oldest and keeps newest.
        for i in 0..(AUDIO_QUEUE_CAP + 5) {
            queue.push(
                MEDIA_KIND_AUDIO,
                1,
                Arc::new(vec![MEDIA_KIND_AUDIO, 1, 0, 1, i as u8]),
            );
        }
        let oldest_kept = queue.try_recv().expect("oldest kept audio");
        assert_eq!(oldest_kept[4], 5);
    }

    #[test]
    fn late_joiner_receives_cached_screen_frame_until_sharer_stops() {
        let hub = CallHub::default();
        let (p1, _, _ctrl1, _media1) = hub
            .join("custom:screen-room", "local".into(), "Alice".into())
            .unwrap();
        hub.update_peer_state("custom:screen-room", p1.slot, |info| {
            info.screen = true;
        });
        hub.relay_media(
            "custom:screen-room",
            p1.slot,
            &[MEDIA_KIND_SCREEN, 1, 42, 43],
        );

        // Peer 2 joins late and immediately gets Alice's cached screen frame.
        let (p2, _, _ctrl2, media2) = hub
            .join("custom:screen-room", "bob".into(), "Bob".into())
            .unwrap();
        let cached = media2.try_recv().expect("cached screen frame");
        assert_eq!(cached[0], MEDIA_KIND_SCREEN);
        assert_eq!(&cached[4..], &[42, 43]);

        // Once Alice turns screen sharing off, Peer 3 joining later gets no stale frame.
        hub.update_peer_state("custom:screen-room", p1.slot, |info| {
            info.screen = false;
        });
        let (p3, _, _ctrl3, media3) = hub
            .join("custom:screen-room", "carol".into(), "Carol".into())
            .unwrap();
        assert!(media3.try_recv().is_none());

        hub.leave("custom:screen-room", p1.slot);
        hub.leave("custom:screen-room", p2.slot);
        hub.leave("custom:screen-room", p3.slot);
    }

    #[test]
    fn stale_screen_frame_is_not_cached_when_peer_screen_is_off() {
        let hub = CallHub::default();
        let (p1, _, _ctrl1, _media1) = hub
            .join("custom:race-room", "local".into(), "Alice".into())
            .unwrap();

        // Peer 1 turns screen off (or never turned it on), yet a late in-flight screen frame arrives.
        hub.relay_media("custom:race-room", p1.slot, &[MEDIA_KIND_SCREEN, 1, 9, 8]);

        // A late joiner must NOT receive a cached screen frame for a peer whose `screen` is false.
        let (p2, _, _ctrl2, media2) = hub
            .join("custom:race-room", "bob".into(), "Bob".into())
            .unwrap();
        assert!(media2.try_recv().is_none());

        // Turn screen on, send frame, then turn off and send one more late frame -> still not cached.
        hub.update_peer_state("custom:race-room", p1.slot, |info| {
            info.screen = true;
        });
        hub.relay_media("custom:race-room", p1.slot, &[MEDIA_KIND_SCREEN, 1, 1, 2]);
        hub.update_peer_state("custom:race-room", p1.slot, |info| {
            info.screen = false;
        });
        hub.relay_media("custom:race-room", p1.slot, &[MEDIA_KIND_SCREEN, 1, 3, 4]);

        let (p3, _, _ctrl3, media3) = hub
            .join("custom:race-room", "carol".into(), "Carol".into())
            .unwrap();
        assert!(media3.try_recv().is_none());

        hub.leave("custom:race-room", p1.slot);
        hub.leave("custom:race-room", p2.slot);
        hub.leave("custom:race-room", p3.slot);
    }

    #[test]
    fn peer_state_and_rename_broadcast_and_lagging_peer_is_evicted() {
        let hub = CallHub::default();
        let (p1, _, mut ctrl1, _m1) = hub
            .join("custom:ctrl-room", "local".into(), "Alice".into())
            .unwrap();
        let (p2, _, mut ctrl2, _m2) = hub
            .join("custom:ctrl-room", "bob".into(), "Bob".into())
            .unwrap();
        let (p3, _, mut ctrl3, _m3) = hub
            .join("custom:ctrl-room", "carol".into(), "Carol".into())
            .unwrap();
        // Drain initial join messages for p1 and p3, but intentionally NEVER drain p2.
        while ctrl1.try_recv().is_ok() {}
        while ctrl3.try_recv().is_ok() {}

        // Rename p1 and toggle state; p3 should receive the update.
        let nudged = hub.update_peer_state("custom:ctrl-room", p1.slot, |info| {
            info.name = "Alice Renamed".to_string();
            info.muted = true;
        });
        assert!(nudged);
        let state_msg = ctrl3.try_recv().expect("peer_state for carol");
        assert!(state_msg.contains("\"peer_state\""));
        assert!(state_msg.contains("\"Alice Renamed\""));
        assert!(state_msg.contains("\"muted\":true"));

        // Overflow p2's bounded control channel (while healthy p3 keeps reading) so p2 is evicted.
        for i in 0..(CONTROL_CHANNEL_CAP + 8) {
            hub.update_peer_state("custom:ctrl-room", p1.slot, |info| {
                info.speaking = i % 2 == 0;
            });
            while ctrl3.try_recv().is_ok() {}
        }

        // p2 must be evicted from active participants and p1/p3 notified via peer_left.
        let active = hub.list_active();
        assert_eq!(active.rooms.len(), 1);
        let slots: Vec<u16> = active.rooms[0]
            .participants
            .iter()
            .map(|p| p.slot)
            .collect();
        assert!(!slots.contains(&p2.slot), "lagging peer must be evicted");
        assert!(slots.contains(&p1.slot));
        assert!(slots.contains(&p3.slot));

        let mut saw_left = false;
        while let Ok(msg) = ctrl1.try_recv() {
            if msg.contains("\"peer_left\"") && msg.contains(&format!("\"slot\":{}", p2.slot)) {
                saw_left = true;
            }
        }
        assert!(
            saw_left,
            "healthy peer must receive peer_left for evicted peer"
        );

        // Draining p2's receiver must eventually return Disconnected because its sender was dropped.
        while ctrl2.try_recv().is_ok() {}
        assert!(matches!(
            ctrl2.try_recv(),
            Err(mpsc::error::TryRecvError::Disconnected)
        ));

        hub.leave("custom:ctrl-room", p1.slot);
        hub.leave("custom:ctrl-room", p3.slot);
        assert!(hub.list_active().rooms.is_empty());
    }
}
