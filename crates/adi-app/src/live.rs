//! Shared subscriptions over `GET /api/ws`, keyed by `(method, path, body)`.
//!
//! Each watched topic is computed once per interval; only changed answers are broadcast.
//! Unwatched topics stop computing but retain a snapshot until [`LINGER`] expires.
//! [`watchable`] restricts subscriptions to reads; they must never dispatch mutations.

use std::collections::{HashMap, HashSet};
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, Instant};

use serde_json::Value;
use tokio::net::TcpStream;
use tokio::sync::mpsc;
use tracing::debug;

use crate::{App, http, ws};

const TICK: Duration = Duration::from_millis(250);

/// Transcripts, terminal panes, and active logs.
const FAST: Duration = Duration::from_secs(1);

/// Lists that change when a person changes them.
const SLOW: Duration = Duration::from_secs(3);

/// Health uptime changes every second, so poll it less often to avoid constant broadcasts.
const IDLE: Duration = Duration::from_secs(15);

const PING_EVERY: Duration = Duration::from_secs(30);

const MAX_WATCHES: usize = 64;

/// Drop clients that exceed this backlog; the browser reconnects.
const QUEUE: usize = 256;

/// Retain unwatched snapshots for quick navigation back, without recomputing them.
const LINGER: Duration = Duration::from_secs(10 * 60);

/// Bound retained snapshots, evicting the longest-unwatched first.
const MAX_LINGERING: usize = 32;

/// Retry abandoned reads after this timeout so a lost task cannot permanently mute a topic.
const STALE: Duration = Duration::from_secs(60);

/// Read-only allowlist: subscriptions dispatch through the same routing as HTTP requests.
/// Match the route without its query; topic keys still include the full path.
///
/// A POST listed here also stops nudging the hub when it arrives over HTTP: [`crate::nudges_hub`]
/// takes it for a read.
pub(crate) fn watchable(method: &str, path: &str, body: &str) -> Option<Duration> {
    let path = path.split('?').next().unwrap_or(path);
    // Forwarded reads use the same allowlist, with a slower interval for mesh round trips.
    if let Some((_, inner)) = crate::viewer::split_node_path(path) {
        return watchable(method, inner, body).map(|every| every.max(SLOW));
    }
    match method {
        "GET" => match path {
            "/api/health" => Some(IDLE),
            "/api/custom-chats/get" => Some(FAST),
            "/api/agents"
            | "/api/agents/runs/all"
            | "/api/calls"
            | "/api/chats/unread"
            | "/api/custom-chats"
            | "/api/dashboards"
            | "/api/dashboards/templates"
            | "/api/db"
            | "/api/fleet"
            | "/api/fleet/nodes"
            | "/api/hive"
            | "/api/knowledge"
            | "/api/llm/backends"
            | "/api/marketplace"
            | "/api/mcp"
            | "/api/mesh"
            | "/api/meta"
            | "/api/notifications"
            | "/api/ports"
            | "/api/ports/used"
            | "/api/projects"
            | "/api/secrets"
            | "/api/settings/shared-assets"
            | "/api/tasks"
            | "/api/tasks/comments"
            | "/api/tasks/conversations"
            | "/api/tasks/detail"
            | "/api/tools"
            | "/api/triggers"
            | "/api/usage-events" => Some(SLOW),
            p if p.starts_with("/api/projects/") => Some(SLOW),
            _ => None,
        },
        // POST reads carry their subject in the body.
        "POST" => match path {
            "/api/graphql" => match adi_webapp_api::graphql::classify_live_query(body.as_bytes()) {
                Some(adi_webapp_api::graphql::LiveQueryCadence::Fast) => Some(FAST),
                Some(adi_webapp_api::graphql::LiveQueryCadence::Slow) => Some(SLOW),
                None => None,
            },
            "/api/agents/peek"
            | "/api/agents/goals"
            | "/api/agents/run/peek"
            | "/api/agents/runs"
            | "/api/projects/hook/log"
            | "/api/projects/workspaces/terminal/peek"
            | "/api/triggers/log" => Some(FAST),
            "/api/diagnostics/query" | "/api/knowledge/notes" | "/api/projects/workspaces" => {
                Some(SLOW)
            }
            _ => None,
        },
        _ => None,
    }
}

/// One subscribed HTTP read.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Watch {
    method: String,
    path: String,
    body: String,
}

impl Watch {
    /// The panel finds a frame's watch by this string, so `liveWatchKey` in `live-ws.ts` must build
    /// the same one.
    fn key(&self) -> String {
        format!("{} {}\n{}", self.method, self.path, self.body)
    }
}

#[derive(Debug)]
struct Topic {
    watch: Watch,
    every: Duration,
    watchers: HashSet<u64>,
    /// Both the change baseline and the snapshot for new subscribers.
    last: Option<Arc<String>>,
    due: Instant,
    /// Start of the outstanding read; expired claims can be retried after [`STALE`].
    computing: Option<Instant>,
    /// Nudged while a read was out. That read may have started before the change, so
    /// [`Hub::publish`] makes the topic due again at once rather than an interval later.
    dirty: bool,
    /// Start of the retention window while no watchers remain.
    unwatched_since: Option<Instant>,
}

/// Owned copy of a mesh peer's identity headers attached to a live WebSocket connection.
#[derive(Clone, Debug, PartialEq, Eq)]
struct ConnSender {
    petname: String,
    nickname: String,
    user: String,
}

impl ConnSender {
    fn from_req(req: &http::Request) -> Option<Self> {
        let sender = crate::fleet_sender(req)?;
        Some(Self {
            petname: sender.petname.to_string(),
            nickname: sender.nickname.to_string(),
            user: sender.user.to_string(),
        })
    }

    fn as_fleet_sender(&self) -> crate::handlers::FleetSender<'_> {
        crate::handlers::FleetSender {
            petname: &self.petname,
            nickname: &self.nickname,
            user: &self.user,
        }
    }
}

/// Check whether `sender` is allowed to watch `watch` over `/api/ws`.
/// Returns `Some((status, json_body))` when denied.
///
/// [`compute`] runs the read as this machine's owner, not as the sender, so nothing past this
/// point refuses it.
fn watch_acl_refusal(
    store: &adi_config::Config,
    sender: Option<&ConnSender>,
    watch: &Watch,
) -> Option<(u16, String)> {
    let sender = sender?;
    let route_path = watch.path.split('?').next().unwrap_or(&watch.path);
    if let Some(refusal) = crate::handlers::check_http_acl(
        store,
        Some(sender.as_fleet_sender()),
        &watch.method,
        route_path,
        watch.body.as_bytes(),
    ) {
        return Some((refusal.status, refusal.body));
    }
    if watch.method == "POST" && route_path == "/api/graphql" {
        let acl = crate::handlers::resolve_caller_acl(store, Some(sender.as_fleet_sender()));
        let body = watch.body.as_bytes();
        for needed in adi_webapp_api::graphql::live_query_requirements(store, body) {
            if let Err(msg) = needed.check(&acl) {
                let refusal = crate::handlers::error(403, &msg);
                return Some((refusal.status, refusal.body));
            }
        }
    }
    None
}

#[derive(Debug, Default)]
struct Inner {
    topics: HashMap<String, Topic>,
    conns: HashMap<u64, mpsc::Sender<Arc<String>>>,
    conn_senders: HashMap<u64, ConnSender>,
}

impl Inner {
    fn release(&mut self, id: u64, keep: impl Fn(&str) -> bool, now: Instant) {
        for (key, topic) in &mut self.topics {
            if !keep(key) && topic.watchers.remove(&id) && topic.watchers.is_empty() {
                topic.unwatched_since = Some(now);
            }
        }
        self.prune(now);
    }

    fn prune(&mut self, now: Instant) {
        self.topics.retain(|_, topic| {
            topic
                .unwatched_since
                .is_none_or(|since| now.saturating_duration_since(since) <= LINGER)
        });
        let mut idle: Vec<(Instant, String)> = self
            .topics
            .iter()
            .filter_map(|(key, topic)| topic.unwatched_since.map(|since| (since, key.clone())))
            .collect();
        if idle.len() <= MAX_LINGERING {
            return;
        }
        idle.sort_unstable();
        let excess = idle.len() - MAX_LINGERING;
        for (_, key) in idle.into_iter().take(excess) {
            self.topics.remove(&key);
        }
    }
}

#[derive(Debug, Default)]
pub struct Hub {
    inner: std::sync::Mutex<Inner>,
    next_conn: AtomicU64,
}

impl Hub {
    /// Recover poisoned locks so one panic does not fail all later connections.
    fn lock(&self) -> std::sync::MutexGuard<'_, Inner> {
        self.inner
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    fn attach_with_sender(&self, sender: Option<ConnSender>) -> (u64, mpsc::Receiver<Arc<String>>) {
        let id = self.next_conn.fetch_add(1, Ordering::Relaxed);
        let (tx, rx) = mpsc::channel(QUEUE);
        let mut inner = self.lock();
        inner.conns.insert(id, tx);
        if let Some(sender) = sender {
            inner.conn_senders.insert(id, sender);
        }
        (id, rx)
    }

    #[cfg(test)]
    fn attach(&self) -> (u64, mpsc::Receiver<Arc<String>>) {
        self.attach_with_sender(None)
    }

    fn detach(&self, id: u64) {
        let mut inner = self.lock();
        inner.conns.remove(&id);
        inner.conn_senders.remove(&id);
        inner.release(id, |_| false, Instant::now());
    }

    /// Re-check all active watches belonging to `petname` after a role or ACL policy update,
    /// immediately unsubscribing any watch that is no longer permitted and notifying the client.
    pub fn revalidate_peer(&self, store: &adi_config::Config, petname: &str) {
        let now = Instant::now();
        let mut inner = self.lock();
        let affected: Vec<(u64, ConnSender)> = inner
            .conn_senders
            .iter()
            .filter(|(_, s)| s.petname == petname)
            .map(|(&id, s)| (id, s.clone()))
            .collect();
        if affected.is_empty() {
            return;
        }
        let mut drops: Vec<(u64, String, String)> = Vec::new();
        for (conn_id, sender) in affected {
            for (key, topic) in &mut inner.topics {
                if !topic.watchers.contains(&conn_id) {
                    continue;
                }
                if let Some((status, body)) = watch_acl_refusal(store, Some(&sender), &topic.watch)
                {
                    topic.watchers.remove(&conn_id);
                    if topic.watchers.is_empty() {
                        topic.unwatched_since = Some(now);
                    }
                    drops.push((conn_id, key.clone(), message(key, status, &body)));
                }
            }
        }
        for (conn_id, _key, notice) in drops {
            if let Some(tx) = inner.conns.get(&conn_id) {
                let _ = tx.try_send(Arc::new(notice));
            }
        }
        inner.prune(now);
    }

    /// Replace a connection's watch list, returning cached snapshots and reads to start now.
    fn subscribe(&self, id: u64, wanted: Vec<Watch>) -> (Vec<Arc<String>>, Vec<(String, Watch)>) {
        let now = Instant::now();
        let mut inner = self.lock();
        let mut snapshots = Vec::new();
        let mut fresh = Vec::new();
        let mut keys = HashSet::new();

        for watch in wanted.into_iter().take(MAX_WATCHES) {
            let Some(every) = watchable(&watch.method, &watch.path, &watch.body) else {
                debug!(method = %watch.method, path = %watch.path, "refusing to watch");
                // Silence would leave the client waiting indefinitely for its first answer.
                snapshots.push(Arc::new(message(
                    &watch.key(),
                    400,
                    &refused(&watch.method, &watch.path),
                )));
                continue;
            };
            let key = watch.key();
            keys.insert(key.clone());
            let topic = inner.topics.entry(key.clone()).or_insert_with(|| Topic {
                watch: watch.clone(),
                every,
                watchers: HashSet::new(),
                last: None,
                due: now,
                computing: None,
                dirty: false,
                unwatched_since: None,
            });
            if !topic.watchers.insert(id) {
                continue;
            }
            let was_unwatched = topic.unwatched_since.take().is_some();
            match &topic.last {
                Some(message) => {
                    snapshots.push(Arc::clone(message));
                    // Retained snapshots may be stale; show them immediately and refresh now.
                    if was_unwatched && topic.computing.is_none() {
                        topic.computing = Some(now);
                        fresh.push((key, watch));
                    }
                }
                None if topic.computing.is_none() => {
                    topic.computing = Some(now);
                    fresh.push((key, watch));
                }
                // An in-flight read will publish to this subscriber too.
                None => {}
            }
        }

        inner.release(id, |key| keys.contains(key), now);
        (snapshots, fresh)
    }

    /// Wake all actively watched topics so the next tick recomputes them immediately.
    /// Called after HTTP mutations so other tabs see changes within `TICK` (250ms), counted from
    /// the end of the read that is out if there is one.
    pub fn nudge(&self) {
        let now = Instant::now();
        let mut inner = self.lock();
        for topic in inner.topics.values_mut() {
            // Watched or not: whoever subscribes before that read returns is given its answer.
            topic.dirty |= topic.computing.is_some();
            if !topic.watchers.is_empty() && topic.due > now {
                topic.due = now;
            }
        }
    }

    /// Claim due topics before releasing the lock, preventing duplicate reads on the next tick.
    fn take_due(&self, now: Instant) -> Vec<(String, Watch)> {
        let mut inner = self.lock();
        inner.prune(now);
        inner
            .topics
            .iter_mut()
            .filter(|(_, topic)| !topic.watchers.is_empty())
            .filter(|(_, topic)| {
                let free = match topic.computing {
                    None => true,
                    Some(started) => now.saturating_duration_since(started) > STALE,
                };
                free && topic.due <= now
            })
            .map(|(key, topic)| {
                topic.computing = Some(now);
                (key.clone(), topic.watch.clone())
            })
            .collect()
    }

    /// Publish changed answers and re-arm the topic even when unchanged.
    fn publish(&self, key: &str, message: String) {
        let mut inner = self.lock();
        let Some(topic) = inner.topics.get_mut(key) else {
            return; // let go while the read was out (see `LINGER`)
        };
        topic.computing = None;
        let now = Instant::now();
        let nudged = std::mem::take(&mut topic.dirty);
        topic.due = if nudged { now } else { now + topic.every };
        if topic.last.as_deref() == Some(&message) {
            return;
        }
        let message = Arc::new(message);
        topic.last = Some(Arc::clone(&message));
        let watchers: Vec<u64> = topic.watchers.iter().copied().collect();

        // Closing a stalled client's channel ends its task and lets the browser reconnect.
        let mut stalled = Vec::new();
        for id in watchers {
            if let Some(tx) = inner.conns.get(&id)
                && tx.try_send(Arc::clone(&message)).is_err()
            {
                stalled.push(id);
            }
        }
        drop(inner);
        for id in stalled {
            debug!(
                conn = id,
                "dropping a websocket client that stopped reading"
            );
            self.detach(id);
        }
    }
}

async fn compute(app: &Arc<App>, key: String, watch: Watch) {
    let req = http::Request {
        method: watch.method,
        path: watch.path,
        headers: HashMap::new(),
        body: watch.body.into_bytes(),
        rest: Vec::new(),
    };
    let response = crate::answer(app, req).await;
    app.live
        .publish(&key, message(&key, response.status, &response.body));
}

fn refused(method: &str, path: &str) -> String {
    crate::handlers::error(
        400,
        &format!("the live channel cannot watch {method} {path}"),
    )
    .body
}

/// Insert the HTTP response body verbatim as JSON data.
fn message(key: &str, status: u16, body: &str) -> String {
    let key = Value::String(key.to_string());
    format!("{{\"key\":{key},\"status\":{status},\"data\":{body}}}")
}

/// Recompute due topics outside connection tasks so slow reads cannot block sockets.
pub fn start(app: Arc<App>) {
    tokio::spawn(async move {
        let mut ticker = tokio::time::interval(TICK);
        ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        loop {
            ticker.tick().await;
            for (key, watch) in app.live.take_due(Instant::now()) {
                let app = Arc::clone(&app);
                tokio::spawn(async move { compute(&app, key, watch).await });
            }
        }
    });
}

/// Serve subscriptions and updates on one `/api/ws` connection.
///
/// # Errors
/// Fails on a socket error or invalid client framing.
pub async fn serve(
    mut stream: TcpStream,
    req: &http::Request,
    app: &Arc<App>,
) -> anyhow::Result<()> {
    let Some(key) = req.header("sec-websocket-key").filter(|k| !k.is_empty()) else {
        return http::write_json(
            &mut stream,
            400,
            "{\"error\":\"/api/ws expects a websocket upgrade\"}",
        )
        .await;
    };
    ws::write_upgrade(&mut stream, key).await?;

    let sender = ConnSender::from_req(req);
    let (mut rd, mut wr) = stream.into_split();
    let mut reader = ws::Reader::new(req.rest.clone());
    let (id, mut rx) = app.live.attach_with_sender(sender.clone());
    let mut ping = tokio::time::interval(PING_EVERY);
    ping.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    ping.tick().await; // the first tick is immediate; we want the first ping a period out

    // Break instead of using `?` so every exit detaches the connection and its watches.
    let outcome = loop {
        let step = tokio::select! {
            frame = reader.next(&mut rd) => match frame {
                Ok(Some(ws::Frame::Text(text))) => {
                    match take_subscription(app, id, sender.as_ref(), &text, &mut wr).await {
                        Ok(fresh) => {
                            for (key, watch) in fresh {
                                let app = Arc::clone(app);
                                tokio::spawn(async move { compute(&app, key, watch).await });
                            }
                            Ok(())
                        }
                        Err(e) => Err(e),
                    }
                }
                Ok(Some(ws::Frame::Ping(payload))) => ws::write_pong(&mut wr, &payload).await,
                Ok(Some(ws::Frame::Pong)) => Ok(()),
                Ok(Some(ws::Frame::Binary(_) | ws::Frame::Close) | None) => break Ok(()),
                Err(e) => Err(e),
            },
            message = rx.recv() => match message {
                Some(message) => ws::write_text(&mut wr, &message).await,
                None => break Ok(()),
            },
            _ = ping.tick() => ws::write_ping(&mut wr).await,
        };
        if let Err(e) = step {
            break Err(e);
        }
    };

    app.live.detach(id);
    let _ = ws::write_close(&mut wr).await;
    outcome
}

/// Replace the watch list with `{"sub":[{"method":…,"path":…,"body":…}, …]}`.
/// Send cached snapshots and return reads to start; ignore other messages.
async fn take_subscription<W: tokio::io::AsyncWrite + Unpin>(
    app: &Arc<App>,
    id: u64,
    sender: Option<&ConnSender>,
    text: &str,
    wr: &mut W,
) -> anyhow::Result<Vec<(String, Watch)>> {
    let Ok(Value::Object(message)) = serde_json::from_str::<Value>(text) else {
        return Ok(Vec::new());
    };
    let Some(Value::Array(subs)) = message.get("sub") else {
        return Ok(Vec::new());
    };
    let mut denied = Vec::new();
    let mut allowed = Vec::new();
    for sub in subs {
        let Some(method) = sub.get("method").and_then(Value::as_str) else {
            continue;
        };
        let Some(path) = sub.get("path").and_then(Value::as_str) else {
            continue;
        };
        let watch = Watch {
            method: method.to_string(),
            path: path.to_string(),
            body: sub
                .get("body")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string(),
        };
        if let Some((status, body)) = watch_acl_refusal(app.projects.config(), sender, &watch) {
            denied.push(Arc::new(self::message(&watch.key(), status, &body)));
        } else {
            allowed.push(watch);
        }
    }

    let (snapshots, fresh) = app.live.subscribe(id, allowed);
    for snapshot in denied.into_iter().chain(snapshots) {
        ws::write_text(wr, &snapshot).await?;
    }
    Ok(fresh)
}

#[cfg(test)]
mod tests {
    use adi_acl::AclPolicy;
    use adi_mesh::fleet::{FleetRegistry, NodeRecord, Role};
    use serde_json::json;

    use super::*;
    use crate::node::fake::Store;

    fn watch(method: &str, path: &str, body: &str) -> Watch {
        Watch {
            method: method.into(),
            path: path.into(),
            body: body.into(),
        }
    }

    fn graphql(query: &str, variables: &Value) -> Watch {
        let body = json!({ "query": query, "variables": variables }).to_string();
        watch("POST", "/api/graphql", &body)
    }

    /// A store whose fleet registry holds one peer, filed with this role and these ACL rules.
    fn paired(tag: &str, role: Role, preset: &str, allow: &[&str], deny: &[&str]) -> Store {
        let store = Store::new(tag);
        let rules = |rules: &[&str]| rules.iter().map(ToString::to_string).collect();
        let mut registry = FleetRegistry::default();
        registry.nodes.insert(
            "laptop-b".to_string(),
            NodeRecord {
                key: "a".repeat(52),
                nickname: "laptop-b".to_string(),
                role,
                acl: AclPolicy {
                    preset: Some(preset.to_string()),
                    allow: rules(allow),
                    deny: rules(deny),
                },
                ..NodeRecord::default()
            },
        );
        registry.save_to(&store.0).expect("save");
        store
    }

    /// Whether the peer in `store` is refused a query that the hub would otherwise run for it.
    fn refuses(store: &Store, query: &str, variables: &Value) -> bool {
        let watch = graphql(query, variables);
        assert!(
            watchable(&watch.method, &watch.path, &watch.body).is_some(),
            "the hub does not watch {query}"
        );
        let peer = ConnSender {
            petname: "laptop-b".to_string(),
            nickname: "laptop-b".to_string(),
            user: "igor".to_string(),
        };
        let refusal = watch_acl_refusal(&store.0, Some(&peer), &watch);
        if let Some((status, body)) = &refusal {
            assert_eq!(*status, 403, "{body}");
        }
        assert_eq!(
            watch_acl_refusal(&store.0, None, &watch),
            None,
            "a local connection is never refused"
        );
        refusal.is_some()
    }

    #[test]
    fn a_fragment_at_the_root_does_not_carry_a_query_past_the_acl() {
        let queries = [
            "{ ... { agentsState { agents { name } } } }",
            "{ ... on QueryRoot { agentsState { agents { name } } } }",
            "{ ...All } fragment All on QueryRoot { agentsState { agents { name } } }",
            "{ health { ok } ... { agentsState { agents { name } } } }",
        ];
        let minimal = paired("live-fragment", Role::Member, "minimal", &[], &[]);
        for query in queries {
            assert!(refuses(&minimal, query, &json!({})), "{query}");
        }
        assert!(!refuses(&minimal, "{ health { ok } }", &json!({})));

        let admin = paired("live-fragment-admin", Role::Admin, "admin", &[], &[]);
        for query in queries {
            assert!(
                !refuses(&admin, query, &json!({})),
                "a peer that may read everything has nothing to be refused: {query}"
            );
        }
    }

    #[test]
    fn a_rule_scoped_to_one_resource_holds_for_a_watch_of_it() {
        let store = paired(
            "live-scoped-deny",
            Role::Member,
            "member",
            &[],
            &[
                "agents:read@secret",
                "knowledge:read@secret",
                "knowledge:read@global/secret",
                "projects:read@secret",
            ],
        );
        let sessions = adi_agents::store::SessionStore::new(store.0.module("sessions").dir());
        let run_of = |agent: &str| {
            let run = sessions.create(agent, "harness:adi".into(), "/tmp", "hello");
            run.expect("session").id
        };
        for (query, variables) in [
            (r#"{ agent(name: "NAME") { name } }"#, json!({})),
            (r#"{ project(id: " NAME ") { id } }"#, json!({})),
            (r#"{ knowledgeNotes(base: "NAME") { base } }"#, json!({})),
            (
                r#"{ knowledgeNotes(base: "GLOBAL/ NAME") { base } }"#,
                json!({}),
            ),
            (
                r#"{ knowledgeNote(base: "NAME", id: "n") { id } }"#,
                json!({}),
            ),
            (
                r#"{ similarKnowledgeNotes(input: { base: "NAME", id: "n" }) { id } }"#,
                json!({}),
            ),
            (
                r#"{ messageSteps(agent: "NAME", runId: "r", turn: 0, from: 0, to: 1) }"#,
                json!({}),
            ),
            (
                r#"{ health { ok } chat: conversation(input: { agent: "NAME", runId: "r" }) { id } }"#,
                json!({}),
            ),
            (
                "query($input: ConversationViewInput!) { conversation(input: $input) { id } }",
                json!({ "input": { "agent": "NAME", "runId": "r" } }),
            ),
            // The panel leaves the agent blank for a chat opened from a link.
            (
                "query($input: ConversationViewInput!) { conversation(input: $input) { id } }",
                json!({ "input": { "agent": "", "runId": "RUN" } }),
            ),
            (
                r#"{ conversation(input: { agent: " ", runId: " RUN " }) { id } }"#,
                json!({}),
            ),
            (
                "query($agent: String!, $limit: Int) {
                    conversation(input: { agent: $agent, runId: \"r\", limit: $limit }) { id }
                }",
                json!({ "agent": "NAME" }),
            ),
            (
                r#"query($name: String! = "NAME") { agent(name: $name) { name } }"#,
                json!({}),
            ),
        ] {
            let named = |name: &str| {
                let run = run_of(name);
                let fill = |text: &str| text.replace("NAME", name).replace("RUN", &run);
                let variables = fill(&variables.to_string());
                (
                    fill(query),
                    serde_json::from_str(&variables).expect("variables"),
                )
            };
            let (secret, variables) = named("secret");
            assert!(refuses(&store, &secret, &variables), "{secret} {variables}");
            let (other, variables) = named("writer");
            assert!(!refuses(&store, &other, &variables), "{other} {variables}");
        }
        assert!(!refuses(&store, "{ tasks { id } }", &json!({})));
    }

    /// Every query the panel ships, by name, each with all the shipped fragments behind it.
    fn stock_queries() -> Vec<(String, String)> {
        let dir = concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../apps/primary-ui/frontend/src/graphql/operations"
        );
        let (mut queries, mut fragments) = (Vec::new(), String::new());
        for entry in std::fs::read_dir(dir).expect("the panel's operations") {
            let text = std::fs::read_to_string(entry.expect("entry").path()).expect("operations");
            // Prettier leaves a brace in the first column only where a definition ends.
            for definition in text.split_inclusive("\n}\n") {
                let opening = definition
                    .lines()
                    .find(|line| !line.is_empty() && !line.starts_with('#'))
                    .expect("a definition");
                let mut words = opening.split(|c: char| !c.is_alphanumeric());
                match (words.next(), words.next()) {
                    (Some("query"), Some(name)) => {
                        queries.push((name.to_string(), definition.to_string()));
                    }
                    (Some("fragment"), _) => fragments.push_str(definition),
                    (Some("mutation"), _) => {}
                    _ => panic!("not an operation: {opening}"),
                }
            }
        }
        queries.sort();
        for (_, query) in &mut queries {
            query.push_str(&fragments);
        }
        queries
    }

    /// What the panel sends along with a stock query.
    fn stock_variables(query: &str) -> Value {
        match query {
            "Agent" => json!({ "name": "writer" }),
            "Conversations" => json!({ "agents": ["writer"], "hidden": false, "chatLimit": 5 }),
            "ActiveThreads" => json!({ "recentMs": 43_200_000, "hidden": false }),
            "Conversation" | "LegacyConversation" => json!({
                "input": { "agent": "writer", "runId": "r1", "limit": 40, "hiddenEvents": ["tool"] }
            }),
            "MessageSteps" => {
                json!({ "agent": "writer", "runId": "r1", "turn": 2, "from": 0, "to": 9 })
            }
            "Project" => json!({ "id": "site" }),
            "TaskDetail" | "TaskComments" => json!({ "id": "7" }),
            "KnowledgeNotes" => json!({ "base": "global/notes", "limit": 50 }),
            "KnowledgeNote" => json!({ "base": "global/notes", "id": "n1" }),
            "SearchKnowledge" => json!({ "input": { "query": "mesh", "limit": 10 } }),
            "SimilarKnowledgeNotes" => json!({ "input": { "base": "global/notes", "id": "n1" } }),
            "SimilarKnowledgePairs" | "KnowledgeSimilarityMap" => {
                json!({ "input": { "bases": ["global/notes"], "minScore": 0.8 } })
            }
            _ => json!({}),
        }
    }

    /// The panel stops polling what it watches and does not react to a refused watch, so a stock
    /// query refused by mistake is a list that silently stops updating.
    #[test]
    fn no_stock_query_is_refused_to_a_peer_that_may_read_it() {
        let queries = stock_queries();
        let viewer = paired("live-stock-viewer", Role::Member, "viewer", &[], &[]);
        for (name, query) in &queries {
            assert!(!refuses(&viewer, query, &stock_variables(name)), "{name}");
        }

        let scoped = paired(
            "live-stock-scoped",
            Role::Member,
            "minimal",
            &[
                "agents:read@writer",
                "knowledge:read@global/notes",
                "projects:read@site",
            ],
            &[],
        );
        let allowed: Vec<&str> = queries
            .iter()
            .filter(|(name, query)| !refuses(&scoped, query, &stock_variables(name)))
            .map(|(name, _)| name.as_str())
            .collect();
        assert_eq!(
            allowed,
            [
                "Agent",
                "Conversation",
                "Health",
                "KnowledgeNote",
                "KnowledgeNotes",
                "LegacyConversation",
                "MessageSteps",
                "Project",
                "SimilarKnowledgeNotes",
            ],
            "a peer granted one agent, one base and one project reads those and nothing wider"
        );
    }

    #[test]
    fn every_read_the_panel_watches_is_watchable() {
        for (method, path) in [
            ("GET", "/api/health"),
            ("GET", "/api/agents"),
            ("GET", "/api/agents/runs/all"),
            ("POST", "/api/agents/peek"),
            ("POST", "/api/agents/run/peek"),
            ("POST", "/api/agents/runs"),
            ("GET", "/api/dashboards"),
            ("GET", "/api/fleet"),
            ("GET", "/api/fleet/nodes"),
            ("GET", "/api/hive"),
            ("GET", "/api/llm/backends"),
            ("GET", "/api/marketplace"),
            ("GET", "/api/mesh"),
            ("GET", "/api/meta"),
            ("GET", "/api/ports"),
            ("GET", "/api/ports/used"),
            ("GET", "/api/projects"),
            ("GET", "/api/secrets"),
            ("GET", "/api/tasks"),
            ("GET", "/api/tools"),
            ("GET", "/api/triggers"),
        ] {
            assert!(
                watchable(method, path, "").is_some(),
                "expected {method} {path} to be watchable over /api/ws"
            );
        }
    }

    #[test]
    fn a_refused_subscription_is_answered_rather_than_ignored() {
        let hub = Hub::default();
        let (a, _rx_a) = hub.attach();
        let (snapshots, fresh) = hub.subscribe(a, vec![watch("POST", "/api/agents/run", "")]);
        assert!(
            fresh.is_empty(),
            "nothing is computed for a read off the list"
        );
        assert_eq!(snapshots.len(), 1, "but the client is told");
        assert!(snapshots[0].contains("\"status\":400"), "{}", snapshots[0]);
        assert!(snapshots[0].contains("cannot watch"), "{}", snapshots[0]);
        assert!(hub.lock().topics.is_empty(), "and no topic is left behind");
    }

    #[test]
    fn only_reads_are_watchable() {
        assert_eq!(watchable("GET", "/api/health", ""), Some(IDLE));
        assert_eq!(watchable("GET", "/api/calls", ""), Some(SLOW));
        assert_eq!(watchable("GET", "/api/custom-chats", ""), Some(SLOW));
        assert_eq!(
            watchable("GET", "/api/custom-chats/get?id=cc-1", ""),
            Some(FAST)
        );
        assert_eq!(watchable("GET", "/api/tasks", ""), Some(SLOW));
        assert_eq!(watchable("GET", "/api/llm/backends", ""), Some(SLOW));
        assert_eq!(watchable("POST", "/api/agents/peek", ""), Some(FAST));
        assert_eq!(watchable("POST", "/api/diagnostics/query", ""), Some(SLOW));
        assert_eq!(watchable("GET", "/api/projects/acme", ""), Some(SLOW));
        assert_eq!(watchable("GET", "/api/fleet", ""), Some(SLOW));
        assert_eq!(
            watchable("GET", "/api/agents/runs/all?limit=100", ""),
            Some(SLOW)
        );
        assert_eq!(
            watchable("POST", "/api/graphql", r#"{"query":"{ tasks { id } }"}"#),
            Some(SLOW)
        );
        assert_eq!(
            watchable(
                "POST",
                "/api/graphql",
                r#"{"query":"query Conversation { conversation(input: { agent: \"a\", runId: \"1\" }) { running } }"}"#,
            ),
            Some(FAST)
        );
        assert_eq!(
            watchable(
                "POST",
                "/api/graphql",
                r#"{"query":"mutation { createTask(input: { title: \"x\" }) { id } }"}"#,
            ),
            None
        );
        assert_eq!(watchable("POST", "/api/fleet/unpair", ""), None);
        assert_eq!(watchable("POST", "/api/projects/remove", ""), None);
        assert_eq!(watchable("POST", "/api/agents/run", ""), None);
        assert_eq!(watchable("DELETE", "/api/health", ""), None);
        assert_eq!(watchable("POST", "/api/agents/run?limit=1", ""), None);
    }

    #[test]
    fn a_nodes_read_is_watchable_but_never_at_the_local_rate() {
        assert_eq!(
            watchable("GET", "/api/node/laptop-b/api/agents", ""),
            Some(SLOW)
        );
        assert_eq!(
            watchable("GET", "/api/node/laptop-b/api/calls", ""),
            Some(SLOW)
        );
        assert_eq!(
            watchable(
                "GET",
                "/api/node/laptop-b/api/agents/runs/all?limit=100",
                ""
            ),
            Some(SLOW)
        );
        assert_eq!(
            watchable("POST", "/api/node/laptop-b/api/agents/run/peek", ""),
            Some(SLOW)
        );
        assert_eq!(
            watchable("POST", "/api/node/laptop-b/api/agents/run", ""),
            None
        );
        assert_eq!(watchable("GET", "/api/node/laptop-b/api/ws", ""), None);
        assert_eq!(watchable("GET", "/api/node/laptop-b/index.html", ""), None);
        assert_eq!(
            watchable("GET", "/api/node/laptop-b/api/node/studio/api/agents", ""),
            None
        );
    }

    #[test]
    fn a_page_of_a_read_is_its_own_topic() {
        assert_ne!(
            watch("GET", "/api/agents/runs/all?limit=100", "").key(),
            watch("GET", "/api/agents/runs/all?limit=200", "").key()
        );
    }

    #[test]
    fn a_topic_is_keyed_by_the_request_it_repeats() {
        assert_eq!(
            watch("POST", "/api/agents/peek", "{\"name\":\"adi-agent\"}").key(),
            "POST /api/agents/peek\n{\"name\":\"adi-agent\"}"
        );
        assert_ne!(
            watch("POST", "/api/agents/peek", "{\"name\":\"a\"}").key(),
            watch("POST", "/api/agents/peek", "{\"name\":\"b\"}").key()
        );
    }

    #[test]
    fn the_message_carries_the_body_verbatim() {
        assert_eq!(
            message("GET /api/health\n", 200, "{\"ok\":true}"),
            "{\"key\":\"GET /api/health\\n\",\"status\":200,\"data\":{\"ok\":true}}"
        );
    }

    #[test]
    fn subscribing_creates_the_topic_and_asks_for_it_once() {
        let hub = Hub::default();
        let (a, _rx_a) = hub.attach();
        let (snapshots, fresh) = hub.subscribe(a, vec![watch("GET", "/api/health", "")]);
        assert!(snapshots.is_empty());
        assert_eq!(fresh.len(), 1, "nothing cached yet, so it must be computed");

        let (b, _rx_b) = hub.attach();
        let (snapshots, fresh) = hub.subscribe(b, vec![watch("GET", "/api/health", "")]);
        assert!(snapshots.is_empty() && fresh.is_empty());
        assert_eq!(hub.lock().topics.len(), 1);
    }

    #[tokio::test]
    async fn a_published_change_reaches_every_watcher_once() {
        let hub = Hub::default();
        let (a, mut rx_a) = hub.attach();
        let (b, mut rx_b) = hub.attach();
        let key = watch("GET", "/api/health", "").key();
        hub.subscribe(a, vec![watch("GET", "/api/health", "")]);
        hub.subscribe(b, vec![watch("GET", "/api/health", "")]);

        hub.publish(&key, message(&key, 200, "{\"up\":1}"));
        assert!(rx_a.recv().await.is_some());
        assert!(rx_b.recv().await.is_some());

        hub.publish(&key, message(&key, 200, "{\"up\":1}"));
        assert!(rx_a.try_recv().is_err());
        hub.publish(&key, message(&key, 200, "{\"up\":2}"));
        assert!(rx_a.try_recv().is_ok());
    }

    #[test]
    fn a_later_subscribe_gets_what_is_already_known() {
        let hub = Hub::default();
        let (a, _rx_a) = hub.attach();
        let key = watch("GET", "/api/health", "").key();
        hub.subscribe(a, vec![watch("GET", "/api/health", "")]);
        hub.publish(&key, message(&key, 200, "{\"up\":1}"));

        let (b, _rx_b) = hub.attach();
        let (snapshots, fresh) = hub.subscribe(b, vec![watch("GET", "/api/health", "")]);
        assert_eq!(snapshots.len(), 1, "the cached answer, straight away");
        assert!(fresh.is_empty(), "and no recomputation to get it");
    }

    #[test]
    fn dropping_what_you_watch_stops_the_work() {
        let hub = Hub::default();
        let (a, _rx_a) = hub.attach();
        hub.subscribe(
            a,
            vec![
                watch("GET", "/api/health", ""),
                watch("GET", "/api/tasks", ""),
            ],
        );
        assert_eq!(hub.lock().topics.len(), 2);

        let health = watch("GET", "/api/health", "").key();
        let tasks = watch("GET", "/api/tasks", "").key();
        hub.publish(&health, message(&health, 200, "{}"));
        hub.publish(&tasks, message(&tasks, 200, "{}"));

        hub.subscribe(a, vec![watch("GET", "/api/tasks", "")]);
        let due: Vec<String> = hub
            .take_due(Instant::now() + SLOW)
            .into_iter()
            .map(|(key, _)| key)
            .collect();
        assert_eq!(due, vec![tasks]);

        hub.detach(a);
        assert!(hub.lock().conns.is_empty());
        assert!(hub.take_due(Instant::now() + STALE + SLOW).is_empty());
        assert_eq!(hub.lock().topics.len(), 2);
        hub.take_due(Instant::now() + LINGER + SLOW);
        assert!(hub.lock().topics.is_empty());
    }

    #[test]
    fn going_back_to_a_page_paints_from_what_was_last_known() {
        let hub = Hub::default();
        let read = watch("GET", "/api/agents/runs/all", "");
        let key = read.key();
        let (a, _rx_a) = hub.attach();
        hub.subscribe(a, vec![read.clone()]);
        hub.publish(&key, message(&key, 200, "{\"runs\":1}"));
        hub.detach(a);

        let (b, _rx_b) = hub.attach();
        let (snapshots, fresh) = hub.subscribe(b, vec![read]);
        assert_eq!(snapshots.len(), 1, "the last answer, straight away");
        assert_eq!(
            fresh.len(),
            1,
            "and a fresh read of it, at once rather than an interval out"
        );
    }

    #[test]
    fn what_is_kept_unwatched_is_bounded() {
        let hub = Hub::default();
        let (a, _rx_a) = hub.attach();
        let reads: Vec<Watch> = (0..MAX_LINGERING + 5)
            .map(|n| {
                watch(
                    "POST",
                    "/api/agents/run/peek",
                    &format!("{{\"run_id\":\"{n}\"}}"),
                )
            })
            .collect();
        hub.subscribe(a, reads);
        hub.detach(a);
        assert_eq!(hub.lock().topics.len(), MAX_LINGERING);
    }

    #[test]
    fn a_topic_survives_one_of_its_two_watchers_leaving() {
        let hub = Hub::default();
        let (a, _rx_a) = hub.attach();
        let (b, _rx_b) = hub.attach();
        hub.subscribe(a, vec![watch("GET", "/api/health", "")]);
        hub.subscribe(b, vec![watch("GET", "/api/health", "")]);
        hub.detach(a);
        assert_eq!(hub.lock().topics.len(), 1);
    }

    #[test]
    fn only_due_topics_are_taken_and_only_once() {
        let hub = Hub::default();
        let (a, _rx_a) = hub.attach();
        let key = watch("GET", "/api/tasks", "").key();
        hub.subscribe(a, vec![watch("GET", "/api/tasks", "")]);
        assert!(hub.take_due(Instant::now()).is_empty());

        hub.publish(&key, message(&key, 200, "{}"));
        assert!(hub.take_due(Instant::now()).is_empty());
        assert_eq!(hub.take_due(Instant::now() + SLOW).len(), 1);
        assert!(hub.take_due(Instant::now() + SLOW).is_empty());
    }

    #[test]
    fn a_nudge_during_a_read_is_answered_by_a_read_that_starts_after_it() {
        let hub = Hub::default();
        let (a, _rx_a) = hub.attach();
        let key = watch("GET", "/api/tasks", "").key();
        hub.subscribe(a, vec![watch("GET", "/api/tasks", "")]);

        hub.nudge();
        assert!(
            hub.take_due(Instant::now()).is_empty(),
            "the read that is out keeps its claim"
        );
        hub.publish(&key, message(&key, 200, "{\"tasks\":1}"));
        assert_eq!(
            hub.take_due(Instant::now()).len(),
            1,
            "its answer may predate the change, so the topic is read again at once"
        );

        let before = Instant::now();
        hub.publish(&key, message(&key, 200, "{\"tasks\":2}"));
        assert!(
            hub.lock().topics[&key].due >= before + SLOW,
            "one nudge costs one more read, then the topic keeps its own interval"
        );
    }

    #[test]
    fn a_nudge_during_a_read_reaches_a_watcher_that_left_and_came_back() {
        let hub = Hub::default();
        let read = watch("GET", "/api/tasks", "");
        let key = read.key();
        let (a, _rx_a) = hub.attach();
        hub.subscribe(a, vec![read.clone()]);

        hub.subscribe(a, Vec::new());
        hub.nudge();
        let (_, fresh) = hub.subscribe(a, vec![read]);
        assert!(
            fresh.is_empty(),
            "the returning watcher is given the read that is still out"
        );

        hub.publish(&key, message(&key, 200, "{}"));
        assert_eq!(
            hub.take_due(Instant::now()).len(),
            1,
            "that read started before the change, so the topic is read again at once"
        );
    }

    #[test]
    fn a_read_that_never_came_back_does_not_mute_its_topic_forever() {
        let hub = Hub::default();
        let (a, _rx_a) = hub.attach();
        hub.subscribe(a, vec![watch("GET", "/api/tasks", "")]);
        assert!(hub.take_due(Instant::now() + SLOW).is_empty());
        assert_eq!(hub.take_due(Instant::now() + STALE + SLOW).len(), 1);
    }
}
