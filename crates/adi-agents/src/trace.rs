//! Hierarchical execution timing trace (waterfall / Gantt) for an agent conversation and its
//! entire spawned agent tree.
//!
//! Walks up to the root conversation (when `include_ancestors` is set) and recursively down to
//! every spawned child conversation, reconstructing:
//! - conversation lifetimes (`TraceNode`),
//! - turn execution spans, queue waits, completed/active/retired awaits, human asks, and idle gaps
//!   (`TraceSpan`),
//! - per-turn tool calls (`TraceTool`) and platform milestones (`TraceEvent`),
//! - spawn and wake dependency arrows (`TraceLink`), and
//! - a consolidated list of errors, failures, and blockers (`TraceProblem`).

use std::collections::{HashMap, HashSet, VecDeque};

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::Agents;
use crate::awaits::{Await, Awaits, Retired};
use crate::error::{Error, Result};
use crate::marker::{Marker, Settled, Woke, split as split_markers};
use crate::progress::{Step, ToolStatus};
use crate::store::{AnsweredBy, Ask, ROLE_ASSISTANT, ROLE_USER, SessionRecord, Turn, now_ms};

const DEFAULT_MAX_NODES: usize = 120;
const ABSOLUTE_MAX_NODES: usize = 500;
const MAX_ANCESTOR_DEPTH: usize = 24;
const MIN_GAP_MS: u64 = 1_500;
const QUEUE_WAIT_THRESHOLD_MS: u64 = 1_500;
const FAILING_AWAIT_WARN_THRESHOLD: u32 = 10;
const AGENT_LAUNCHER_PREFIX: &str = "agent:";

/// Tuning knobs for [`build_trace`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct TraceOptions {
    /// Walk upward from the requested conversation to its root ancestor so the full call tree is
    /// visible when inspecting a child conversation.
    pub include_ancestors: bool,
    /// Cap the number of conversations expanded into the trace.
    pub max_nodes: usize,
}

impl Default for TraceOptions {
    fn default() -> Self {
        Self {
            include_ancestors: true,
            max_nodes: DEFAULT_MAX_NODES,
        }
    }
}

/// Visual/semantic status of a node or span in the trace waterfall.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TraceStatus {
    Running,
    Waiting,
    Completed,
    Warning,
    Error,
    Stopped,
}

/// Kind of interval inside a conversation's timeline.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TraceSpanKind {
    Turn,
    Await,
    Ask,
    QueueWait,
    Idle,
}

/// Complete hierarchical timing trace for a conversation tree.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RunTrace {
    pub focus_agent: String,
    pub focus_run_id: String,
    pub root_agent: String,
    pub root_run_id: String,
    pub start_ms: u64,
    pub end_ms: u64,
    pub now_ms: u64,
    pub live: bool,
    pub truncated: bool,
    pub summary: TraceSummary,
    pub nodes: Vec<TraceNode>,
    pub links: Vec<TraceLink>,
    pub problems: Vec<TraceProblem>,
}

/// Roll-up numbers shown in the trace header strip.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct TraceSummary {
    pub total_nodes: usize,
    pub total_turns: usize,
    pub total_tools: usize,
    pub total_awaits: usize,
    pub total_asks: usize,
    pub error_count: usize,
    pub warning_count: usize,
    pub wall_ms: u64,
    pub active_ms: u64,
    pub wait_ms: u64,
    pub idle_ms: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cost_micro_usd: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub input_tokens: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub output_tokens: Option<u64>,
}

/// One conversation row in the trace tree (ordered in DFS pre-order).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TraceNode {
    pub id: String,
    pub agent: String,
    pub run_id: String,
    pub title: String,
    pub backend: String,
    pub launched_by: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent_id: Option<String>,
    pub depth: usize,
    pub is_focus: bool,
    pub start_ms: u64,
    pub end_ms: u64,
    pub duration_ms: u64,
    pub active_ms: u64,
    pub wait_ms: u64,
    pub idle_ms: u64,
    pub status: TraceStatus,
    pub running: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub terminal_reason: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub result_head: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cost_micro_usd: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub input_tokens: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub output_tokens: Option<u64>,
    pub turn_count: usize,
    pub tool_count: usize,
    pub error_count: usize,
    pub child_count: usize,
    pub spans: Vec<TraceSpan>,
}

/// One time interval inside a conversation: a turn, an await, a human ask, a queue wait, or idle.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TraceSpan {
    pub id: String,
    pub kind: TraceSpanKind,
    pub label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
    pub status: TraceStatus,
    pub start_ms: u64,
    pub end_ms: u64,
    pub duration_ms: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub engine_duration_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub trigger: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub turn_index: Option<usize>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub num_rounds: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub input_tokens: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub output_tokens: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cost_micro_usd: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub terminal_reason: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub prompt_preview: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub answer_preview: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_node_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub await_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub await_cause: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub await_event: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub check_fails: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub check_broken: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ask_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub answered_by: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub tools: Vec<TraceTool>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub events: Vec<TraceEvent>,
}

impl TraceSpan {
    fn new(
        id: String,
        kind: TraceSpanKind,
        label: String,
        status: TraceStatus,
        start_ms: u64,
        end_ms: u64,
    ) -> Self {
        Self {
            id,
            kind,
            label,
            detail: None,
            status,
            start_ms,
            end_ms,
            duration_ms: end_ms.saturating_sub(start_ms),
            engine_duration_ms: None,
            trigger: None,
            turn_index: None,
            num_rounds: None,
            input_tokens: None,
            output_tokens: None,
            cost_micro_usd: None,
            terminal_reason: None,
            error: None,
            prompt_preview: None,
            answer_preview: None,
            target_node_id: None,
            await_id: None,
            await_cause: None,
            await_event: None,
            check_fails: None,
            check_broken: None,
            ask_id: None,
            answered_by: None,
            tools: Vec::new(),
            events: Vec::new(),
        }
    }
}

/// One tool call inside a turn span.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TraceTool {
    pub id: String,
    pub index: usize,
    pub name: String,
    pub input: String,
    pub status: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub output_preview: Option<String>,
    pub start_ms: u64,
    pub end_ms: u64,
    pub estimated: bool,
}

/// One platform milestone recorded inside a turn (e.g. `agent.started`, `await.registered`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TraceEvent {
    pub name: String,
    pub event_type: String,
    pub at_ms: u64,
    pub estimated: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_node_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
}

/// A causality link between two nodes in the waterfall (`spawn` or `wake`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TraceLink {
    pub kind: String,
    pub from_node_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub from_span_id: Option<String>,
    pub to_node_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub to_span_id: Option<String>,
    pub at_ms: u64,
    pub label: String,
}

/// An error, failure, or active blocker surfaced for quick triage.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TraceProblem {
    pub id: String,
    pub severity: String,
    pub kind: String,
    pub node_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub span_id: Option<String>,
    pub agent: String,
    pub run_id: String,
    pub at_ms: u64,
    pub title: String,
    pub detail: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
struct ConvKey {
    agent: String,
    run_id: String,
}

impl ConvKey {
    fn new(agent: impl Into<String>, run_id: impl Into<String>) -> Self {
        Self {
            agent: agent.into(),
            run_id: run_id.into(),
        }
    }

    fn node_id(&self) -> String {
        format!("{}/{}", self.agent, self.run_id)
    }
}

struct LoadedConv {
    record: SessionRecord,
    turns: Vec<Turn>,
    running: bool,
    active_awaits: Vec<Await>,
    retired_awaits: Vec<Retired>,
    asks: Vec<Ask>,
}

/// Build the full timing trace rooted at `(agent, run_id)` (or its root ancestor when
/// `options.include_ancestors` is true).
pub(crate) fn build_trace(
    agents: &Agents,
    agent: &str,
    run_id: &str,
    options: TraceOptions,
) -> Result<RunTrace> {
    let store = agents.sessions();
    let resolved_agent = if agent.trim().is_empty() {
        store
            .agent_of(run_id)
            .ok_or_else(|| Error::NotFound(format!("no session {run_id}")))?
    } else {
        agent.trim().to_string()
    };
    let focus_record = store
        .get(&resolved_agent, run_id)
        .ok_or_else(|| Error::NotFound(format!("{resolved_agent}: no session {run_id}")))?;
    let max_nodes = options.max_nodes.clamp(1, ABSOLUTE_MAX_NODES);
    let now = now_ms();
    let awaits_store = Awaits::with_config(agents.config.clone());

    let focus_key = ConvKey::new(&focus_record.agent, &focus_record.id);

    // Cache loaded sessions & agent session lists to avoid redundant SQLite/file reads.
    let mut loaded: HashMap<ConvKey, LoadedConv> = HashMap::new();
    let mut sessions_by_agent: HashMap<String, Vec<SessionRecord>> = HashMap::new();
    let mut launched_by_cache: HashMap<String, Vec<SessionRecord>> = HashMap::new();

    // 1. Walk upward to root ancestor (if requested).
    let root_record = if options.include_ancestors {
        find_root_ancestor(
            agents,
            &awaits_store,
            focus_record.clone(),
            &mut loaded,
            &mut sessions_by_agent,
        )
    } else {
        focus_record.clone()
    };
    let root_key = ConvKey::new(&root_record.agent, &root_record.id);

    // 2. Discover descendant tree from root via BFS, tracking parent -> children edges.
    let mut visited: HashSet<ConvKey> = HashSet::new();
    let mut children_map: HashMap<ConvKey, Vec<ConvKey>> = HashMap::new();
    let mut parent_map: HashMap<ConvKey, ConvKey> = HashMap::new();
    let mut queue: VecDeque<ConvKey> = VecDeque::new();
    let mut truncated = false;

    ensure_loaded(agents, &awaits_store, &root_record, &mut loaded);
    visited.insert(root_key.clone());
    queue.push_back(root_key.clone());

    while let Some(current_key) = queue.pop_front() {
        let Some(current_started_at) = loaded.get(&current_key).map(|c| c.record.started_at) else {
            continue;
        };

        // Gather explicit child references from transcript `agent.started` events, active awaits,
        // and `launched_by = agent:<current.agent>` heuristic matches.
        let mut child_records: Vec<SessionRecord> = Vec::new();
        let mut seen_child_keys: HashSet<ConvKey> = HashSet::new();

        if let Some(conv) = loaded.get(&current_key) {
            for (c_agent, c_run_id) in explicit_children_of(conv) {
                let ck = ConvKey::new(&c_agent, &c_run_id);
                if ck == current_key || !seen_child_keys.insert(ck) {
                    continue;
                }
                if let Some(rec) = store.get(&c_agent, &c_run_id) {
                    child_records.push(rec);
                }
            }
        }

        // Heuristic fallback: sessions with `launched_by == "agent:<current.agent>"` whose best
        // parent among `<current.agent>`'s sessions is `current_key`.
        let launcher_tag = format!("{AGENT_LAUNCHER_PREFIX}{}", current_key.agent);
        let launched = launched_by_cache
            .entry(launcher_tag.clone())
            .or_insert_with(|| store.list_launched_by(&launcher_tag))
            .clone();
        if !launched.is_empty() {
            let sibling_sessions = sessions_by_agent
                .entry(current_key.agent.clone())
                .or_insert_with(|| store.list(&current_key.agent));
            for candidate in launched {
                if candidate.started_at < current_started_at {
                    continue;
                }
                let ck = ConvKey::new(&candidate.agent, &candidate.id);
                if ck == current_key || seen_child_keys.contains(&ck) {
                    continue;
                }
                if best_parent_session(sibling_sessions, candidate.started_at)
                    .is_some_and(|p| p.id == current_key.run_id)
                {
                    seen_child_keys.insert(ck);
                    child_records.push(candidate);
                }
            }
        }

        child_records.sort_by(|a, b| {
            a.started_at
                .cmp(&b.started_at)
                .then_with(|| a.id.cmp(&b.id))
        });

        let mut accepted_children = Vec::new();
        for child_rec in child_records {
            let ck = ConvKey::new(&child_rec.agent, &child_rec.id);
            if visited.contains(&ck) {
                continue;
            }
            if visited.len() >= max_nodes {
                truncated = true;
                break;
            }
            ensure_loaded(agents, &awaits_store, &child_rec, &mut loaded);
            visited.insert(ck.clone());
            parent_map.insert(ck.clone(), current_key.clone());
            accepted_children.push(ck.clone());
            queue.push_back(ck);
        }
        children_map.insert(current_key, accepted_children);
    }

    // Ensure focus node is always present even if max_nodes truncated before reaching it.
    if !visited.contains(&focus_key) {
        ensure_loaded(agents, &awaits_store, &focus_record, &mut loaded);
        visited.insert(focus_key.clone());
        children_map
            .entry(root_key.clone())
            .or_default()
            .push(focus_key.clone());
        parent_map.insert(focus_key.clone(), root_key.clone());
    }

    // Quick lookup of known child start timestamps for exact `agent.started` marker placement.
    let start_by_node_id: HashMap<String, u64> = loaded
        .iter()
        .map(|(k, v)| (k.node_id(), v.record.started_at))
        .collect();

    // 3. Flatten tree in DFS pre-order and build TraceNode + TraceSpan + TraceProblem + TraceLink.
    let mut ordered_keys: Vec<(ConvKey, usize)> = Vec::with_capacity(visited.len());
    flatten_dfs(&root_key, 0, &children_map, &mut ordered_keys);

    let mut nodes: Vec<TraceNode> = Vec::with_capacity(ordered_keys.len());
    let mut problems: Vec<TraceProblem> = Vec::new();
    let mut links: Vec<TraceLink> = Vec::new();

    for (key, depth) in &ordered_keys {
        let Some(conv) = loaded.get(key) else {
            continue;
        };
        let parent_id = parent_map.get(key).map(ConvKey::node_id);
        let child_count = children_map.get(key).map_or(0, Vec::len);
        let node = build_node(
            NodeBuildInput {
                conv,
                parent_id,
                depth: *depth,
                is_focus: *key == focus_key,
                child_count,
                now,
                start_by_node_id: &start_by_node_id,
            },
            &mut problems,
        );
        nodes.push(node);
    }

    // 4. Build spawn & wake dependency links now that all nodes and spans are finalized.
    let node_by_id: HashMap<&str, usize> = nodes
        .iter()
        .enumerate()
        .map(|(idx, n)| (n.id.as_str(), idx))
        .collect();

    for node in &nodes {
        if let Some(parent_id) = &node.parent_id
            && let Some(&parent_idx) = node_by_id.get(parent_id.as_str())
        {
            let parent = &nodes[parent_idx];
            // Prefer the parent turn containing `agent.started` for this child, or the turn active
            // at `node.start_ms`.
            let from_span_id = parent
                .spans
                .iter()
                .find(|s| {
                    s.kind == TraceSpanKind::Turn
                        && s.events
                            .iter()
                            .any(|e| e.target_node_id.as_deref() == Some(node.id.as_str()))
                })
                .or_else(|| {
                    parent.spans.iter().find(|s| {
                        s.kind == TraceSpanKind::Turn
                            && s.start_ms <= node.start_ms
                            && node.start_ms <= s.end_ms.saturating_add(2_000)
                    })
                })
                .map(|s| s.id.clone());
            links.push(TraceLink {
                kind: "spawn".to_string(),
                from_node_id: parent.id.clone(),
                from_span_id,
                to_node_id: node.id.clone(),
                to_span_id: None,
                at_ms: node.start_ms,
                label: format!("{} spawned {}", parent.agent, node.agent),
            });
        }

        // Wake links: when an await span in `node` watched a target child conversation and woke a
        // subsequent turn.
        for (span_idx, span) in node.spans.iter().enumerate() {
            if span.kind != TraceSpanKind::Await {
                continue;
            }
            let Some(target_id) = &span.target_node_id else {
                continue;
            };
            let Some(&target_idx) = node_by_id.get(target_id.as_str()) else {
                continue;
            };
            let target = &nodes[target_idx];
            // Only draw a wake arrow when the await actually resolved (not still pending).
            if span.status == TraceStatus::Waiting {
                continue;
            }
            let woken_turn_id = node.spans[span_idx + 1..]
                .iter()
                .find(|s| s.kind == TraceSpanKind::Turn)
                .map(|s| s.id.clone());
            links.push(TraceLink {
                kind: "wake".to_string(),
                from_node_id: target.id.clone(),
                from_span_id: None,
                to_node_id: node.id.clone(),
                to_span_id: woken_turn_id.or_else(|| Some(span.id.clone())),
                at_ms: span.end_ms,
                label: format!("{} woke {}", target.agent, node.agent),
            });
        }
    }

    // 5. Compute overall trace bounds and summary roll-up.
    let start_ms = nodes
        .iter()
        .map(|n| n.start_ms)
        .filter(|&t| t > 0)
        .min()
        .unwrap_or(focus_record.started_at);
    let end_ms = nodes
        .iter()
        .map(|n| n.end_ms)
        .max()
        .unwrap_or(start_ms)
        .max(start_ms);
    let live = nodes
        .iter()
        .any(|n| n.running || n.status == TraceStatus::Waiting);

    let mut summary = TraceSummary {
        total_nodes: nodes.len(),
        wall_ms: end_ms.saturating_sub(start_ms),
        ..TraceSummary::default()
    };
    let mut cost_sum: u64 = 0;
    let mut has_cost = false;
    let mut in_tok_sum: u64 = 0;
    let mut has_in_tok = false;
    let mut out_tok_sum: u64 = 0;
    let mut has_out_tok = false;

    for node in &nodes {
        summary.total_turns += node.turn_count;
        summary.total_tools += node.tool_count;
        summary.active_ms = summary.active_ms.saturating_add(node.active_ms);
        summary.wait_ms = summary.wait_ms.saturating_add(node.wait_ms);
        summary.idle_ms = summary.idle_ms.saturating_add(node.idle_ms);
        for span in &node.spans {
            match span.kind {
                TraceSpanKind::Await => summary.total_awaits += 1,
                TraceSpanKind::Ask => summary.total_asks += 1,
                _ => {}
            }
        }
        if let Some(c) = node.cost_micro_usd {
            cost_sum = cost_sum.saturating_add(c);
            has_cost = true;
        }
        if let Some(t) = node.input_tokens {
            in_tok_sum = in_tok_sum.saturating_add(t);
            has_in_tok = true;
        }
        if let Some(t) = node.output_tokens {
            out_tok_sum = out_tok_sum.saturating_add(t);
            has_out_tok = true;
        }
    }
    if has_cost {
        summary.cost_micro_usd = Some(cost_sum);
    }
    if has_in_tok {
        summary.input_tokens = Some(in_tok_sum);
    }
    if has_out_tok {
        summary.output_tokens = Some(out_tok_sum);
    }
    for p in &problems {
        if p.severity == "error" {
            summary.error_count += 1;
        } else {
            summary.warning_count += 1;
        }
    }

    // Sort problems chronologically so the triage list reads in causal order.
    problems.sort_by(|a, b| a.at_ms.cmp(&b.at_ms).then_with(|| a.id.cmp(&b.id)));

    Ok(RunTrace {
        focus_agent: focus_key.agent,
        focus_run_id: focus_key.run_id,
        root_agent: root_key.agent,
        root_run_id: root_key.run_id,
        start_ms,
        end_ms,
        now_ms: now,
        live,
        truncated,
        summary,
        nodes,
        links,
        problems,
    })
}

fn ensure_loaded(
    agents: &Agents,
    awaits_store: &Awaits,
    record: &SessionRecord,
    loaded: &mut HashMap<ConvKey, LoadedConv>,
) {
    let key = ConvKey::new(&record.agent, &record.id);
    if loaded.contains_key(&key) {
        return;
    }
    let store = agents.sessions();
    let (turns, running) = agents.read_session_for_trace(record);
    let active_awaits = awaits_store.for_conversation(&record.agent, &record.id);
    let retired_awaits = awaits_store.retired_for_conversation(&record.agent, &record.id);
    let asks = store.question_history(&record.agent, &record.id);
    loaded.insert(
        key,
        LoadedConv {
            record: record.clone(),
            turns,
            running,
            active_awaits,
            retired_awaits,
            asks,
        },
    );
}

fn find_root_ancestor(
    agents: &Agents,
    awaits_store: &Awaits,
    start: SessionRecord,
    loaded: &mut HashMap<ConvKey, LoadedConv>,
    sessions_by_agent: &mut HashMap<String, Vec<SessionRecord>>,
) -> SessionRecord {
    let store = agents.sessions();
    let mut current = start;
    let mut seen: HashSet<ConvKey> = HashSet::new();
    seen.insert(ConvKey::new(&current.agent, &current.id));

    for _ in 0..MAX_ANCESTOR_DEPTH {
        let Some(parent_agent) = current.launched_by.strip_prefix(AGENT_LAUNCHER_PREFIX) else {
            break;
        };
        let parent_agent = parent_agent.trim();
        if parent_agent.is_empty() {
            break;
        }
        let candidates = sessions_by_agent
            .entry(parent_agent.to_string())
            .or_insert_with(|| store.list(parent_agent))
            .clone();

        // First look for a session of `parent_agent` whose transcript explicitly has an
        // `agent.started` event referencing `(current.agent, current.id)` (preferring closest
        // started_at <= current.started_at).
        let mut eligible: Vec<&SessionRecord> = candidates
            .iter()
            .filter(|c| c.started_at <= current.started_at)
            .collect();
        eligible.sort_by(|a, b| {
            b.started_at
                .cmp(&a.started_at)
                .then_with(|| b.id.cmp(&a.id))
        });

        let mut matched: Option<SessionRecord> = None;
        for candidate in eligible.iter().take(12) {
            let ck = ConvKey::new(&candidate.agent, &candidate.id);
            if seen.contains(&ck) {
                continue;
            }
            ensure_loaded(agents, awaits_store, candidate, loaded);
            if let Some(conv) = loaded.get(&ck)
                && explicit_children_of(conv)
                    .iter()
                    .any(|(a, r)| a == &current.agent && r == &current.id)
            {
                matched = Some((*candidate).clone());
                break;
            }
        }

        // Fallback: latest session of `parent_agent` with `started_at <= current.started_at`.
        let next = matched.or_else(|| {
            best_parent_session(&candidates, current.started_at)
                .filter(|c| !seen.contains(&ConvKey::new(&c.agent, &c.id)))
                .cloned()
        });

        let Some(parent) = next else {
            break;
        };
        seen.insert(ConvKey::new(&parent.agent, &parent.id));
        current = parent;
    }

    current
}

fn best_parent_session(
    candidates: &[SessionRecord],
    child_started_at: u64,
) -> Option<&SessionRecord> {
    let mut best: Option<&SessionRecord> = None;
    for candidate in candidates {
        if candidate.started_at <= child_started_at
            && best.is_none_or(|b| {
                candidate.started_at > b.started_at
                    || (candidate.started_at == b.started_at && candidate.id > b.id)
            })
        {
            best = Some(candidate);
        }
    }
    best
}

fn explicit_children_of(conv: &LoadedConv) -> Vec<(String, String)> {
    let mut out = Vec::new();
    for turn in &conv.turns {
        for step in &turn.steps {
            if let Step::Event {
                event_type,
                metadata,
                ..
            } = step
                && event_type == "agent.started"
                && let (Some(a), Some(r)) = (
                    metadata.get("agent").and_then(Value::as_str),
                    metadata.get("run_id").and_then(Value::as_str),
                )
            {
                let a = a.trim();
                let r = r.trim();
                if !a.is_empty() && !r.is_empty() {
                    out.push((a.to_string(), r.to_string()));
                }
            }
        }
        // Also inspect woken await notes: "You started agent <name> (run <id>)"
        if turn.role == ROLE_USER
            && let Some((a, r)) = parse_started_agent_ref(&turn.text)
        {
            out.push((a, r));
        }
    }
    for aw in &conv.active_awaits {
        if let Some((a, r)) = await_target_agent(aw) {
            out.push((a, r));
        }
    }
    out
}

fn flatten_dfs(
    key: &ConvKey,
    depth: usize,
    children_map: &HashMap<ConvKey, Vec<ConvKey>>,
    out: &mut Vec<(ConvKey, usize)>,
) {
    out.push((key.clone(), depth));
    if let Some(children) = children_map.get(key) {
        for child in children {
            flatten_dfs(child, depth + 1, children_map, out);
        }
    }
}

struct NodeBuildInput<'a> {
    conv: &'a LoadedConv,
    parent_id: Option<String>,
    depth: usize,
    is_focus: bool,
    child_count: usize,
    now: u64,
    start_by_node_id: &'a HashMap<String, u64>,
}

#[derive(Default)]
struct TurnPassStats {
    prev_turn_end_ms: Option<u64>,
    total_tool_count: usize,
    turn_cost_sum: u64,
    has_turn_cost: bool,
    in_tokens_sum: u64,
    has_in_tokens: bool,
    out_tokens_sum: u64,
    has_out_tokens: bool,
    turn_active_sum: u64,
}

struct NodeBuilder<'a> {
    input: NodeBuildInput<'a>,
    node_id: String,
    spans: Vec<TraceSpan>,
    problems: &'a mut Vec<TraceProblem>,
    node_error_count: usize,
    await_reg_at: HashMap<String, u64>,
    completed_await_ids: HashSet<String>,
}

fn build_node(input: NodeBuildInput<'_>, problems: &mut Vec<TraceProblem>) -> TraceNode {
    let record = &input.conv.record;
    let node_id = format!("{}/{}", record.agent, record.id);
    NodeBuilder {
        input,
        node_id,
        spans: Vec::new(),
        problems,
        node_error_count: 0,
        await_reg_at: HashMap::new(),
        completed_await_ids: HashSet::new(),
    }
    .build()
}

type TurnPair<'a> = (Option<&'a Turn>, Option<&'a Turn>);

struct ProblemSpec<'a> {
    id: String,
    severity: &'a str,
    kind: String,
    span_id: Option<String>,
    at_ms: u64,
    title: String,
    detail: String,
}

fn pair_turns(turns: &[Turn]) -> (Vec<TurnPair<'_>>, Vec<&Turn>) {
    let mut turn_pairs = Vec::new();
    let mut queued_turns = Vec::new();
    let mut i = 0;
    while i < turns.len() {
        let t = &turns[i];
        if t.queued {
            queued_turns.push(t);
            i += 1;
            continue;
        }
        if t.role == ROLE_USER {
            if let Some(next) = turns.get(i + 1)
                && !next.queued
                && next.role == ROLE_ASSISTANT
            {
                turn_pairs.push((Some(t), Some(next)));
                i += 2;
            } else {
                turn_pairs.push((Some(t), None));
                i += 1;
            }
        } else {
            turn_pairs.push((None, Some(t)));
            i += 1;
        }
    }
    (turn_pairs, queued_turns)
}

fn extract_user_markers(user_opt: Option<&Turn>) -> (Vec<Marker>, String) {
    match user_opt {
        Some(u) => {
            if u.markers.is_empty() {
                let (parsed, body) = split_markers(&u.text);
                (parsed, body.to_string())
            } else {
                (u.markers.clone(), u.text.clone())
            }
        }
        None => (Vec::new(), String::new()),
    }
}

impl<'a> NodeBuilder<'a> {
    fn record(&self) -> &'a SessionRecord {
        &self.input.conv.record
    }

    fn push_problem(&mut self, spec: ProblemSpec<'_>) {
        if spec.severity == "error" {
            self.node_error_count += 1;
        }
        let record = self.record();
        self.problems.push(TraceProblem {
            id: spec.id,
            severity: spec.severity.to_string(),
            kind: spec.kind,
            node_id: self.node_id.clone(),
            span_id: spec.span_id,
            agent: record.agent.clone(),
            run_id: record.id.clone(),
            at_ms: spec.at_ms,
            title: spec.title,
            detail: spec.detail,
        });
    }

    fn build(mut self) -> TraceNode {
        let conv = self.input.conv;
        let record = &conv.record;
        let title = conversation_title(record);
        let (turn_pairs, queued_turns) = pair_turns(&conv.turns);

        let turn_totals = self.build_turn_spans(&turn_pairs);
        self.push_active_await_spans();
        self.push_retired_await_spans();
        self.push_ask_spans();
        self.push_queued_turn_spans(&queued_turns, turn_totals.prev_turn_end_ms);
        self.push_idle_gap_spans();

        // Sort spans chronologically (turns before coincident waits/idle on tie).
        self.spans.sort_by(|a, b| {
            a.start_ms
                .cmp(&b.start_ms)
                .then_with(|| span_kind_order(a.kind).cmp(&span_kind_order(b.kind)))
                .then_with(|| a.id.cmp(&b.id))
        });

        let has_pending_wait = !conv.active_awaits.is_empty()
            || conv.asks.iter().any(Ask::pending)
            || !queued_turns.is_empty();
        let max_span_end = self.spans.iter().map(|s| s.end_ms).max().unwrap_or(0);
        let outcome_end = record.outcome.as_ref().map_or(0, |o| o.noted_at);
        let start_ms = record.started_at;
        let end_ms = if conv.running || has_pending_wait {
            self.input
                .now
                .max(max_span_end)
                .max(record.last_activity)
                .max(start_ms)
        } else {
            max_span_end
                .max(outcome_end)
                .max(record.last_activity)
                .max(start_ms)
        };
        let duration_ms = end_ms.saturating_sub(start_ms);

        let outcome_is_error = record.outcome.as_ref().is_some_and(|o| o.is_error);
        self.maybe_record_run_error(outcome_is_error, end_ms);

        let status = self.resolve_status(has_pending_wait, outcome_is_error);
        let (active_ms, wait_ms, idle_ms) =
            self.compute_time_totals(turn_totals.turn_active_sum, duration_ms);
        let cost_micro_usd = if turn_totals.has_turn_cost {
            Some(turn_totals.turn_cost_sum)
        } else {
            record.outcome.as_ref().and_then(|o| o.cost_micro_usd)
        };

        TraceNode {
            id: self.node_id,
            agent: record.agent.clone(),
            run_id: record.id.clone(),
            title,
            backend: record.backend.to_string(),
            launched_by: record.launched_by.clone(),
            parent_id: self.input.parent_id,
            depth: self.input.depth,
            is_focus: self.input.is_focus,
            start_ms,
            end_ms,
            duration_ms,
            active_ms,
            wait_ms,
            idle_ms,
            status,
            running: conv.running,
            terminal_reason: record
                .outcome
                .as_ref()
                .and_then(|o| o.terminal_reason.clone()),
            result_head: record
                .outcome
                .as_ref()
                .map(|o| head_text(&o.result_head, 240))
                .filter(|s| !s.is_empty()),
            cost_micro_usd,
            input_tokens: turn_totals
                .has_in_tokens
                .then_some(turn_totals.in_tokens_sum),
            output_tokens: turn_totals
                .has_out_tokens
                .then_some(turn_totals.out_tokens_sum),
            turn_count: turn_pairs.len(),
            tool_count: turn_totals.total_tool_count,
            error_count: self.node_error_count,
            child_count: self.input.child_count,
            spans: self.spans,
        }
    }

    fn build_turn_spans(&mut self, turn_pairs: &[TurnPair<'_>]) -> TurnPassStats {
        let mut stats = TurnPassStats::default();
        let total_turns = turn_pairs.len();
        for (turn_idx, &pair) in turn_pairs.iter().enumerate() {
            self.build_single_turn_span(turn_idx, total_turns, pair, &mut stats);
        }
        stats
    }

    fn build_single_turn_span(
        &mut self,
        turn_idx: usize,
        total_turns: usize,
        (user_opt, assistant_opt): TurnPair<'_>,
        stats: &mut TurnPassStats,
    ) {
        let record = self.record();
        let (markers, clean_user_text) = extract_user_markers(user_opt);
        let trigger = classify_trigger(turn_idx, &markers, &record.launched_by);
        let user_at = user_opt
            .map(|u| u.at)
            .filter(|&t| t > 0)
            .unwrap_or(if turn_idx == 0 {
                record.started_at
            } else {
                stats.prev_turn_end_ms.unwrap_or(record.started_at)
            });

        let is_live_turn = assistant_opt.is_some_and(|a| a.pending)
            || (assistant_opt.is_none() && self.input.conv.running && turn_idx + 1 == total_turns);
        let metrics = assistant_opt.and_then(|a| a.metrics.as_ref());
        let engine_duration_ms = metrics.and_then(|m| m.duration_ms);
        let turn_started_event_ms = assistant_opt.and_then(|a| find_turn_started_ms(&a.steps));

        let mut turn_end_ms =
            self.resolve_turn_end_ms(is_live_turn, assistant_opt, user_at, engine_duration_ms);
        let turn_start_ms =
            self.maybe_push_queue_wait_span(turn_idx, user_at, turn_end_ms, turn_started_event_ms);
        if turn_end_ms < turn_start_ms {
            turn_end_ms = turn_start_ms;
        }

        if let Some(await_marker) = markers
            .iter()
            .find(|m| matches!(m, Marker::AwaitWoken { .. }))
        {
            self.push_completed_await_span(
                turn_idx,
                await_marker,
                &clean_user_text,
                user_at,
                stats.prev_turn_end_ms,
            );
        }

        let turn_span_id = format!("{}:turn:{turn_idx}", self.node_id);
        let (tools, turn_has_tool_error, events) = match assistant_opt {
            Some(a) => {
                let (tools, has_err) =
                    self.extract_turn_tools(&turn_span_id, a, turn_start_ms, turn_end_ms);
                stats.total_tool_count += tools.len();
                let events = self.extract_turn_events(a, turn_start_ms, turn_end_ms);
                (tools, has_err, events)
            }
            None => (Vec::new(), false, Vec::new()),
        };

        let is_turn_error = metrics.is_some_and(|m| m.is_error);
        let terminal_reason = metrics.and_then(|m| m.terminal_reason.clone());
        let has_permission_denials = metrics.is_some_and(|m| !m.permission_denials.is_empty());

        self.record_turn_problems(turn_idx, &turn_span_id, turn_end_ms, assistant_opt, metrics);

        let turn_status = if is_live_turn {
            TraceStatus::Running
        } else if is_turn_error {
            TraceStatus::Error
        } else if turn_has_tool_error || has_permission_denials {
            TraceStatus::Warning
        } else {
            TraceStatus::Completed
        };

        stats.turn_active_sum = stats
            .turn_active_sum
            .saturating_add(turn_end_ms.saturating_sub(turn_start_ms));
        Self::accumulate_metrics(stats, metrics);

        let prompt_preview =
            (!clean_user_text.trim().is_empty()).then(|| head_text(&clean_user_text, 240));
        let answer_preview = assistant_opt
            .map(|a| head_text(&a.text, 240))
            .filter(|s| !s.is_empty());

        let mut span = TraceSpan::new(
            turn_span_id,
            TraceSpanKind::Turn,
            turn_label(&trigger, turn_idx),
            turn_status,
            turn_start_ms,
            turn_end_ms,
        );
        span.detail.clone_from(&prompt_preview);
        span.engine_duration_ms = engine_duration_ms;
        span.trigger = Some(trigger);
        span.turn_index = Some(turn_idx);
        span.num_rounds = metrics.and_then(|m| m.num_turns);
        span.input_tokens = metrics.and_then(|m| m.input_tokens);
        span.output_tokens = metrics.and_then(|m| m.output_tokens);
        span.cost_micro_usd = metrics.and_then(|m| m.cost_micro_usd);
        span.terminal_reason.clone_from(&terminal_reason);
        span.error = if is_turn_error {
            terminal_reason.or_else(|| answer_preview.clone())
        } else {
            None
        };
        span.prompt_preview = prompt_preview;
        span.answer_preview = answer_preview;
        span.tools = tools;
        span.events = events;
        self.spans.push(span);

        stats.prev_turn_end_ms = Some(turn_end_ms);
    }

    fn maybe_push_queue_wait_span(
        &mut self,
        turn_idx: usize,
        user_at: u64,
        turn_end_ms: u64,
        turn_started_event_ms: Option<u64>,
    ) -> u64 {
        let Some(ev_ms) = turn_started_event_ms else {
            return user_at;
        };
        if ev_ms < user_at.saturating_add(QUEUE_WAIT_THRESHOLD_MS) || ev_ms > turn_end_ms {
            return user_at;
        }
        let mut qspan = TraceSpan::new(
            format!("{}:queue:{turn_idx}", self.node_id),
            TraceSpanKind::QueueWait,
            "Queued before start".to_string(),
            TraceStatus::Waiting,
            user_at,
            ev_ms,
        );
        qspan.detail = Some(format!(
            "Message waited {} before execution started",
            format_ms(ev_ms.saturating_sub(user_at))
        ));
        qspan.trigger = Some("queued".to_string());
        qspan.turn_index = Some(turn_idx);
        self.spans.push(qspan);
        ev_ms
    }

    fn resolve_turn_end_ms(
        &self,
        is_live_turn: bool,
        assistant_opt: Option<&Turn>,
        user_at: u64,
        engine_duration_ms: Option<u64>,
    ) -> u64 {
        let record = self.record();
        if is_live_turn {
            self.input.now.max(user_at)
        } else if let Some(a) = assistant_opt {
            if a.at > 0 {
                a.at
            } else if let Some(dur) = engine_duration_ms {
                user_at.saturating_add(dur)
            } else {
                record.last_activity.max(user_at)
            }
        } else if let Some(outcome) = &record.outcome {
            outcome.noted_at.max(user_at)
        } else {
            record.last_activity.max(user_at)
        }
    }

    fn accumulate_metrics(stats: &mut TurnPassStats, metrics: Option<&crate::TurnMetrics>) {
        let Some(m) = metrics else { return };
        if let Some(c) = m.cost_micro_usd {
            stats.turn_cost_sum = stats.turn_cost_sum.saturating_add(c);
            stats.has_turn_cost = true;
        }
        if let Some(t) = m.input_tokens {
            stats.in_tokens_sum = stats.in_tokens_sum.saturating_add(t);
            stats.has_in_tokens = true;
        }
        if let Some(t) = m.output_tokens {
            stats.out_tokens_sum = stats.out_tokens_sum.saturating_add(t);
            stats.has_out_tokens = true;
        }
    }

    fn push_completed_await_span(
        &mut self,
        turn_idx: usize,
        marker: &Marker,
        clean_user_text: &str,
        user_at: u64,
        prev_turn_end_ms: Option<u64>,
    ) {
        let Marker::AwaitWoken {
            id: await_id,
            cause,
            event,
            check,
        } = marker
        else {
            return;
        };

        self.completed_await_ids.insert(await_id.clone());
        let target_ref = parse_started_agent_ref(clean_user_text);
        let target_node_id = target_ref.as_ref().map(|(a, r)| format!("{a}/{r}"));

        let reg_ms = self
            .await_reg_at
            .get(await_id)
            .copied()
            .or_else(|| {
                target_node_id
                    .as_deref()
                    .and_then(|tid| self.input.start_by_node_id.get(tid).copied())
            })
            .or(prev_turn_end_ms)
            .unwrap_or(self.record().started_at);

        // Start the wait visually when the parent stopped working (or when the await was
        // registered, whichever is later — clamped to <= user_at).
        let wait_start = prev_turn_end_ms
            .map_or(reg_ms, |prev| prev.max(reg_ms))
            .min(user_at);
        let wait_end = user_at.max(wait_start);

        let (await_status, cause_str) = match cause {
            Woke::Event => (TraceStatus::Completed, "event"),
            Woke::Timer => (TraceStatus::Completed, "timer"),
            Woke::Expired => (TraceStatus::Error, "expired"),
            Woke::Dead => (TraceStatus::Warning, "dead"),
            Woke::Broken => (TraceStatus::Error, "broken"),
        };

        let label = if let Some((target_agent, _)) = &target_ref {
            format!("Wait for {target_agent}")
        } else if !event.is_empty() {
            format!("Await {event}")
        } else {
            format!("Await ({cause_str})")
        };

        let mut detail_parts = vec![format!("Cause: {cause_str}")];
        if !event.is_empty() {
            detail_parts.push(format!("event: {event}"));
        }
        if *check {
            detail_parts.push("check passed".to_string());
        }
        let note_head = head_text(clean_user_text, 200);
        if !note_head.is_empty() {
            detail_parts.push(note_head.clone());
        }

        let span_id = format!("{}:await:{await_id}", self.node_id);
        if matches!(cause, Woke::Expired | Woke::Broken | Woke::Dead) {
            let sev = if matches!(cause, Woke::Dead) {
                "warning"
            } else {
                "error"
            };
            self.push_problem(ProblemSpec {
                id: format!("prob:{span_id}"),
                severity: sev,
                kind: format!("await_{cause_str}"),
                span_id: Some(span_id.clone()),
                at_ms: wait_end,
                title: format!("Await {cause_str}: {label}"),
                detail: if note_head.is_empty() {
                    format!("Await {await_id} ended with cause '{cause_str}'")
                } else {
                    note_head
                },
            });
        }

        let mut span = TraceSpan::new(
            span_id,
            TraceSpanKind::Await,
            label,
            await_status,
            wait_start,
            wait_end,
        );
        span.detail = Some(detail_parts.join(" · "));
        span.turn_index = Some(turn_idx);
        span.error = if matches!(cause, Woke::Expired | Woke::Broken) {
            Some(format!("Await ended as {cause_str}"))
        } else {
            None
        };
        span.target_node_id = target_node_id;
        span.await_id = Some(await_id.clone());
        span.await_cause = Some(cause_str.to_string());
        span.await_event = (!event.is_empty()).then(|| event.clone());
        self.spans.push(span);
    }

    fn extract_turn_tools(
        &mut self,
        turn_span_id: &str,
        assistant: &Turn,
        turn_start_ms: u64,
        turn_end_ms: u64,
    ) -> (Vec<TraceTool>, bool) {
        let tool_steps: Vec<(&str, &str, ToolStatus, &str)> = assistant
            .steps
            .iter()
            .filter_map(|s| match s {
                Step::Tool {
                    name,
                    input,
                    status,
                    output,
                } => Some((name.as_str(), input.as_str(), *status, output.as_str())),
                _ => None,
            })
            .collect();

        let turn_dur = turn_end_ms.saturating_sub(turn_start_ms);
        let total_tools = tool_steps.len();
        let mut tools = Vec::with_capacity(total_tools);
        let mut has_tool_error = false;

        for (slot_idx, (name, input, status, output)) in tool_steps.into_iter().enumerate() {
            let (t_start, t_end) = if total_tools > 0 && turn_dur > 0 {
                let s = turn_start_ms
                    .saturating_add(turn_dur.saturating_mul(slot_idx as u64) / total_tools as u64);
                let e = turn_start_ms.saturating_add(
                    turn_dur.saturating_mul((slot_idx + 1) as u64) / total_tools as u64,
                );
                (s, e.max(s))
            } else {
                (turn_start_ms, turn_end_ms)
            };

            let status_str = match status {
                ToolStatus::Running => "running",
                ToolStatus::Ok => "ok",
                ToolStatus::Error => "error",
                ToolStatus::Unanswered => "unanswered",
            };
            let tool_id = format!("{turn_span_id}:tool:{slot_idx}");
            let output_preview = (!output.trim().is_empty()).then(|| head_text(output, 320));

            if matches!(status, ToolStatus::Error) {
                has_tool_error = true;
                self.push_problem(ProblemSpec {
                    id: format!("prob:{tool_id}"),
                    severity: "error",
                    kind: "tool_error".to_string(),
                    span_id: Some(turn_span_id.to_string()),
                    at_ms: t_end,
                    title: format!("Tool failed: {name}"),
                    detail: output_preview
                        .clone()
                        .unwrap_or_else(|| format!("Tool `{name}` returned an error")),
                });
            } else if matches!(status, ToolStatus::Unanswered) {
                self.push_problem(ProblemSpec {
                    id: format!("prob:{tool_id}"),
                    severity: "warning",
                    kind: "tool_unanswered".to_string(),
                    span_id: Some(turn_span_id.to_string()),
                    at_ms: t_end,
                    title: format!("Interrupted tool: {name}"),
                    detail: format!(
                        "Run stopped while tool `{name}` was still in flight ({})",
                        head_text(input, 120)
                    ),
                });
            }

            tools.push(TraceTool {
                id: tool_id,
                index: slot_idx,
                name: name.to_string(),
                input: head_text(input, 200),
                status: status_str.to_string(),
                output_preview,
                start_ms: t_start,
                end_ms: t_end,
                estimated: true,
            });
        }

        (tools, has_tool_error)
    }

    fn extract_turn_events(
        &mut self,
        assistant: &Turn,
        turn_start_ms: u64,
        turn_end_ms: u64,
    ) -> Vec<TraceEvent> {
        let turn_dur = turn_end_ms.saturating_sub(turn_start_ms);
        let step_total = assistant.steps.len().max(1);
        let mut events = Vec::new();

        for (step_idx, step) in assistant.steps.iter().enumerate() {
            let Step::Event {
                name,
                event_type,
                metadata,
            } = step
            else {
                continue;
            };
            if event_type == "turn.started" {
                continue;
            }
            let target_node = if event_type == "agent.started" {
                match (
                    metadata.get("agent").and_then(Value::as_str),
                    metadata.get("run_id").and_then(Value::as_str),
                ) {
                    (Some(ca), Some(cr)) => Some(format!("{ca}/{cr}")),
                    _ => None,
                }
            } else {
                None
            };

            let exact_at = metadata.get("at").and_then(Value::as_u64).or_else(|| {
                target_node
                    .as_deref()
                    .and_then(|tid| self.input.start_by_node_id.get(tid).copied())
            });
            let (at_ms, estimated) = if let Some(ts) = exact_at {
                (ts, false)
            } else {
                let est = turn_start_ms
                    .saturating_add(turn_dur.saturating_mul(step_idx as u64) / step_total as u64);
                (est, true)
            };

            if event_type == "await.registered"
                && let Some(aw_id) = metadata.get("id").and_then(Value::as_str)
            {
                self.await_reg_at.insert(aw_id.to_string(), at_ms);
            }

            events.push(TraceEvent {
                name: name.clone(),
                event_type: event_type.clone(),
                at_ms,
                estimated,
                target_node_id: target_node,
                detail: (!metadata.is_null()).then(|| head_text(&metadata.to_string(), 180)),
            });
        }

        events
    }

    fn record_turn_problems(
        &mut self,
        turn_idx: usize,
        turn_span_id: &str,
        turn_end_ms: u64,
        assistant_opt: Option<&Turn>,
        metrics: Option<&crate::TurnMetrics>,
    ) {
        let Some(m) = metrics else { return };
        if m.is_error {
            let answer_head = assistant_opt
                .map(|a| head_text(&a.text, 240))
                .unwrap_or_default();
            self.push_problem(ProblemSpec {
                id: format!("prob:{turn_span_id}:err"),
                severity: "error",
                kind: "turn_error".to_string(),
                span_id: Some(turn_span_id.to_string()),
                at_ms: turn_end_ms,
                title: format!(
                    "Turn {} failed{}",
                    turn_idx + 1,
                    m.terminal_reason
                        .as_deref()
                        .map(|r| format!(" ({r})"))
                        .unwrap_or_default()
                ),
                detail: if answer_head.is_empty() {
                    "The engine reported an error for this turn.".to_string()
                } else {
                    answer_head
                },
            });
        }
        if !m.permission_denials.is_empty() {
            self.push_problem(ProblemSpec {
                id: format!("prob:{turn_span_id}:perm"),
                severity: "warning",
                kind: "permission_denied".to_string(),
                span_id: Some(turn_span_id.to_string()),
                at_ms: turn_end_ms,
                title: format!("Permission denied ({})", m.permission_denials.join(", ")),
                detail: format!(
                    "Blocked tools on turn {}: {}",
                    turn_idx + 1,
                    m.permission_denials.join(", ")
                ),
            });
        }
    }

    fn push_active_await_spans(&mut self) {
        let started_at = self.record().started_at;
        let now = self.input.now;

        for aw in &self.input.conv.active_awaits {
            if self.completed_await_ids.contains(&aw.id) {
                continue;
            }
            let target_ref = await_target_agent(aw);
            let target_node_id = target_ref.as_ref().map(|(a, r)| format!("{a}/{r}"));
            let start_ms = aw.created_at.saturating_mul(1_000).max(started_at);
            let end_ms = now.max(start_ms);
            let label = if let Some((target_agent, _)) = &target_ref {
                format!("Waiting for {target_agent}")
            } else {
                format!("Waiting: {}", head_text(&aw.describe(), 80))
            };

            let is_broken = aw.broken > 0;
            let is_failing = aw.fails >= FAILING_AWAIT_WARN_THRESHOLD;
            let status = if is_broken {
                TraceStatus::Error
            } else if is_failing {
                TraceStatus::Warning
            } else {
                TraceStatus::Waiting
            };

            let span_id = format!("{}:await:{}", self.node_id, aw.id);
            let mut detail_parts = vec![aw.describe()];
            if !aw.note.trim().is_empty() {
                detail_parts.push(head_text(&aw.note, 200));
            }
            if let Some(last) = &aw.last_check
                && !last.output.trim().is_empty()
            {
                detail_parts.push(format!("Last check: {}", head_text(&last.output, 160)));
            }
            let detail = detail_parts.join(" · ");

            if is_broken {
                self.push_problem(ProblemSpec {
                    id: format!("prob:{span_id}"),
                    severity: "error",
                    kind: "await_broken".to_string(),
                    span_id: Some(span_id.clone()),
                    at_ms: end_ms,
                    title: format!("Await check broken ({}x): {label}", aw.broken),
                    detail: detail.clone(),
                });
            } else if is_failing {
                self.push_problem(ProblemSpec {
                    id: format!("prob:{span_id}"),
                    severity: "warning",
                    kind: "await_failing".to_string(),
                    span_id: Some(span_id.clone()),
                    at_ms: end_ms,
                    title: format!("Await check failing ({}x): {label}", aw.fails),
                    detail: detail.clone(),
                });
            }

            let mut span = TraceSpan::new(
                span_id,
                TraceSpanKind::Await,
                label,
                status,
                start_ms,
                end_ms,
            );
            span.detail = Some(detail);
            span.error = is_broken
                .then(|| aw.last_check.as_ref().map(|c| head_text(&c.output, 200)))
                .flatten();
            span.target_node_id = target_node_id;
            span.await_id = Some(aw.id.clone());
            span.await_cause = Some("pending".to_string());
            span.await_event = (!aw.events.is_empty()).then(|| aw.events.join(", "));
            span.check_fails = (aw.fails > 0).then_some(aw.fails);
            span.check_broken = (aw.broken > 0).then_some(aw.broken);
            self.spans.push(span);
        }
    }

    fn push_retired_await_spans(&mut self) {
        let started_at = self.record().started_at;
        for ret in &self.input.conv.retired_awaits {
            if self.completed_await_ids.contains(&ret.id) {
                continue;
            }
            let end_ms = ret.at.saturating_mul(1_000).max(started_at);
            let start_ms = self
                .await_reg_at
                .get(&ret.id)
                .copied()
                .unwrap_or(end_ms)
                .min(end_ms);
            let mut span = TraceSpan::new(
                format!("{}:await-retired:{}", self.node_id, ret.id),
                TraceSpanKind::Await,
                "Await retired".to_string(),
                TraceStatus::Warning,
                start_ms,
                end_ms,
            );
            span.detail = Some(head_text(&ret.reason, 220));
            span.await_id = Some(ret.id.clone());
            span.await_cause = Some("retired".to_string());
            self.spans.push(span);
        }
    }

    fn push_ask_spans(&mut self) {
        let started_at = self.record().started_at;
        let now = self.input.now;

        for ask in &self.input.conv.asks {
            let start_ms = ask.asked_at.max(started_at);
            let (end_ms, status, answered_by) = match &ask.answer {
                Some(ans) => {
                    let by = match ans.by {
                        AnsweredBy::Human => "human",
                        AnsweredBy::Default => "default",
                    };
                    let st = if matches!(ans.by, AnsweredBy::Default) {
                        TraceStatus::Warning
                    } else {
                        TraceStatus::Completed
                    };
                    (ans.at.max(start_ms), st, by)
                }
                None => (now.max(start_ms), TraceStatus::Waiting, "pending"),
            };

            let span_id = format!("{}:ask:{}", self.node_id, ask.id);
            let headline = ask.headline();
            let mut detail_parts = Vec::new();
            if !ask.note.trim().is_empty() {
                detail_parts.push(head_text(&ask.note, 180));
            }
            if let Some(ans) = &ask.answer {
                detail_parts.push(format!(
                    "Answered by {answered_by}: {}",
                    head_text(&ans.replies.join(" / "), 160)
                ));
            } else {
                detail_parts.push("Waiting for human answer".to_string());
                self.push_problem(ProblemSpec {
                    id: format!("prob:{span_id}"),
                    severity: "warning",
                    kind: "ask_pending".to_string(),
                    span_id: Some(span_id.clone()),
                    at_ms: start_ms,
                    title: format!("Waiting for answer: {}", head_text(&headline, 80)),
                    detail: if ask.note.trim().is_empty() {
                        headline.clone()
                    } else {
                        head_text(&ask.note, 200)
                    },
                });
            }

            let mut span = TraceSpan::new(
                span_id,
                TraceSpanKind::Ask,
                format!("Ask: {}", head_text(&headline, 72)),
                status,
                start_ms,
                end_ms,
            );
            span.detail = Some(detail_parts.join(" · "));
            span.ask_id = Some(ask.id.clone());
            span.answered_by = Some(answered_by.to_string());
            self.spans.push(span);
        }
    }

    fn push_queued_turn_spans(&mut self, queued_turns: &[&Turn], prev_turn_end_ms: Option<u64>) {
        let base_start = prev_turn_end_ms.unwrap_or(self.record().started_at);
        let now = self.input.now;

        for (q_idx, q) in queued_turns.iter().enumerate() {
            let start_ms = q.at.max(base_start);
            let end_ms = now.max(start_ms);
            let preview = head_text(&q.text, 180);
            let mut span = TraceSpan::new(
                format!("{}:queued:{q_idx}", self.node_id),
                TraceSpanKind::QueueWait,
                "Queued message".to_string(),
                TraceStatus::Waiting,
                start_ms,
                end_ms,
            );
            span.detail = Some(preview.clone());
            span.trigger = Some("queued".to_string());
            span.prompt_preview = Some(preview);
            self.spans.push(span);
        }
    }

    fn push_idle_gap_spans(&mut self) {
        let turn_windows: Vec<(u64, u64, Option<String>)> = self
            .spans
            .iter()
            .filter(|s| s.kind == TraceSpanKind::Turn)
            .map(|s| (s.start_ms, s.end_ms, s.trigger.clone()))
            .collect();
        let explicit_waits: Vec<(u64, u64)> = self
            .spans
            .iter()
            .filter(|s| {
                matches!(
                    s.kind,
                    TraceSpanKind::Await | TraceSpanKind::Ask | TraceSpanKind::QueueWait
                )
            })
            .map(|s| (s.start_ms, s.end_ms))
            .collect();

        let mut idle_spans = Vec::new();
        for pair in turn_windows.windows(2) {
            let gap_start = pair[0].1;
            let gap_end = pair[1].0;
            if gap_end <= gap_start.saturating_add(MIN_GAP_MS) {
                continue;
            }
            let covered = explicit_waits
                .iter()
                .any(|&(ws, we)| ws <= gap_end && we >= gap_start);
            if covered {
                continue;
            }
            let next_trigger = pair[1].2.as_deref().unwrap_or("user");
            let label = match next_trigger {
                "goal_check" => "Idle before goal check",
                "user" => "Idle (waiting for reply)",
                _ => "Idle between turns",
            };
            let mut span = TraceSpan::new(
                format!("{}:idle:{gap_start}", self.node_id),
                TraceSpanKind::Idle,
                label.to_string(),
                TraceStatus::Completed,
                gap_start,
                gap_end,
            );
            span.detail = Some(format!(
                "No active execution for {}",
                format_ms(gap_end.saturating_sub(gap_start))
            ));
            idle_spans.push(span);
        }
        self.spans.extend(idle_spans);
    }

    fn maybe_record_run_error(&mut self, outcome_is_error: bool, end_ms: u64) {
        if !outcome_is_error
            || self
                .problems
                .iter()
                .any(|p| p.node_id == self.node_id && p.kind == "turn_error")
        {
            return;
        }
        let record = self.record();
        let reason = record
            .outcome
            .as_ref()
            .and_then(|o| o.terminal_reason.clone());
        let detail = record
            .outcome
            .as_ref()
            .map(|o| head_text(&o.result_head, 240))
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| "Conversation ended in an error.".to_string());
        self.push_problem(ProblemSpec {
            id: format!("prob:{}:run_error", self.node_id),
            severity: "error",
            kind: "run_error".to_string(),
            span_id: None,
            at_ms: end_ms,
            title: format!(
                "Agent {} failed{}",
                record.agent,
                reason
                    .as_deref()
                    .map(|r| format!(" ({r})"))
                    .unwrap_or_default()
            ),
            detail,
        });
    }

    fn resolve_status(&self, has_pending_wait: bool, outcome_is_error: bool) -> TraceStatus {
        let record = self.record();
        if self.input.conv.running {
            TraceStatus::Running
        } else if has_pending_wait {
            if self.node_error_count > 0 {
                TraceStatus::Error
            } else {
                TraceStatus::Waiting
            }
        } else if outcome_is_error || self.node_error_count > 0 {
            TraceStatus::Error
        } else if record
            .outcome
            .as_ref()
            .and_then(|o| o.terminal_reason.as_deref())
            .is_some_and(|r| r == "stopped" || r == "aborted" || r == "interrupted")
        {
            TraceStatus::Stopped
        } else {
            TraceStatus::Completed
        }
    }

    fn compute_time_totals(&self, turn_active_sum: u64, duration_ms: u64) -> (u64, u64, u64) {
        let active_ms = if turn_active_sum > 0 {
            union_duration_ms(
                self.spans
                    .iter()
                    .filter(|s| s.kind == TraceSpanKind::Turn)
                    .map(|s| (s.start_ms, s.end_ms)),
            )
        } else {
            self.record()
                .outcome
                .as_ref()
                .and_then(|o| o.active_ms)
                .unwrap_or(0)
                .min(duration_ms)
        };
        let wait_ms = union_duration_ms(
            self.spans
                .iter()
                .filter(|s| {
                    matches!(
                        s.kind,
                        TraceSpanKind::Await | TraceSpanKind::Ask | TraceSpanKind::QueueWait
                    )
                })
                .map(|s| (s.start_ms, s.end_ms)),
        );
        let idle_ms = union_duration_ms(
            self.spans
                .iter()
                .filter(|s| s.kind == TraceSpanKind::Idle)
                .map(|s| (s.start_ms, s.end_ms)),
        );
        (active_ms, wait_ms, idle_ms)
    }
}

fn turn_label(trigger: &str, turn_idx: usize) -> String {
    match trigger {
        "launch" => format!("Turn {} · Launch", turn_idx + 1),
        "await" => format!("Turn {} · Woken by await", turn_idx + 1),
        "answer" => format!("Turn {} · After answer", turn_idx + 1),
        "goal_check" => format!("Turn {} · Goal check", turn_idx + 1),
        _ => format!("Turn {}", turn_idx + 1),
    }
}

fn span_kind_order(kind: TraceSpanKind) -> u8 {
    match kind {
        TraceSpanKind::QueueWait => 0,
        TraceSpanKind::Await => 1,
        TraceSpanKind::Ask => 2,
        TraceSpanKind::Idle => 3,
        TraceSpanKind::Turn => 4,
    }
}

fn union_duration_ms(intervals: impl IntoIterator<Item = (u64, u64)>) -> u64 {
    let mut sorted: Vec<(u64, u64)> = intervals.into_iter().filter(|&(s, e)| e > s).collect();
    if sorted.is_empty() {
        return 0;
    }
    sorted.sort_unstable();
    let mut total: u64 = 0;
    let mut cur_start = sorted[0].0;
    let mut cur_end = sorted[0].1;
    for (s, e) in sorted.into_iter().skip(1) {
        if s <= cur_end {
            cur_end = cur_end.max(e);
        } else {
            total = total.saturating_add(cur_end.saturating_sub(cur_start));
            cur_start = s;
            cur_end = e;
        }
    }
    total.saturating_add(cur_end.saturating_sub(cur_start))
}

fn find_turn_started_ms(steps: &[Step]) -> Option<u64> {
    steps.iter().find_map(|step| match step {
        Step::Event {
            event_type,
            metadata,
            ..
        } if event_type == "turn.started" => metadata
            .get("unix")
            .and_then(Value::as_u64)
            .map(|sec| sec.saturating_mul(1_000)),
        _ => None,
    })
}

fn classify_trigger(turn_idx: usize, markers: &[Marker], launched_by: &str) -> String {
    if markers
        .iter()
        .any(|m| matches!(m, Marker::AwaitWoken { .. }))
    {
        return "await".to_string();
    }
    if markers
        .iter()
        .any(|m| matches!(m, Marker::AskAnswered { .. }))
    {
        return "answer".to_string();
    }
    if markers
        .iter()
        .any(|m| matches!(m, Marker::GoalCheck { .. }))
    {
        return "goal_check".to_string();
    }
    if turn_idx == 0 {
        let _ = launched_by;
        return "launch".to_string();
    }
    "user".to_string()
}

fn conversation_title(record: &SessionRecord) -> String {
    let raw = record
        .effective_title()
        .unwrap_or_else(|| record.message.trim());
    let cleaned = crate::clean_adi_refs(raw);
    let trimmed = cleaned.trim();
    if trimmed.is_empty() {
        return "Untitled".to_string();
    }
    head_text(trimmed, 120)
}

fn await_target_agent(aw: &Await) -> Option<(String, String)> {
    let agent = aw
        .when
        .get("agent")
        .map(|s| s.trim())
        .filter(|s| !s.is_empty());
    let run_id = aw
        .when
        .get("run_id")
        .map(|s| s.trim())
        .filter(|s| !s.is_empty());
    if let (Some(a), Some(r)) = (agent, run_id) {
        return Some((a.to_string(), r.to_string()));
    }
    parse_started_agent_ref(&aw.note)
}

/// Extract `(agent, run_id)` from the standard follow-up await note written by `agents run`:
/// `"You started agent <name> (run <run_id>)…"`.
fn parse_started_agent_ref(text: &str) -> Option<(String, String)> {
    let marker = "You started agent ";
    let idx = text.find(marker)?;
    let rest = &text[idx + marker.len()..];
    let (agent, after_agent) = rest.split_once(" (run ")?;
    let (run_id, _) = after_agent.split_once(')')?;
    let agent = agent.trim();
    let run_id = run_id.trim();
    if agent.is_empty() || run_id.is_empty() || agent.contains(char::is_whitespace) {
        return None;
    }
    Some((agent.to_string(), run_id.to_string()))
}

fn head_text(text: &str, max_chars: usize) -> String {
    let flat: String = text.split_whitespace().collect::<Vec<_>>().join(" ");
    if flat.chars().count() <= max_chars {
        return flat;
    }
    let mut out: String = flat.chars().take(max_chars.saturating_sub(1)).collect();
    out.push('…');
    out
}

fn format_ms(ms: u64) -> String {
    if ms < 1_000 {
        format!("{ms}ms")
    } else if ms < 60_000 {
        format!("{:.1}s", ms as f64 / 1_000.0)
    } else {
        let secs = ms / 1_000;
        let mins = secs / 60;
        let rem = secs % 60;
        format!("{mins}m {rem}s")
    }
}

#[allow(dead_code)]
fn _settled_label(by: Settled) -> &'static str {
    match by {
        Settled::Person => "human",
        Settled::Default => "default",
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::Backend;
    use crate::progress::{TurnContent, TurnMetrics};
    use crate::store::{Answer, AskRequest, Question, RunOutcome};
    use adi_config::Config;

    fn scratch(name: &str) -> Agents {
        let dir = std::env::temp_dir().join(format!(
            "adi-trace-test-{name}-{}-{}",
            std::process::id(),
            now_ms()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        Agents::with_config(Config::with_root(&dir))
    }

    fn make_turn(role: &str, text: &str, at: u64) -> Turn {
        Turn {
            role: role.to_string(),
            text: text.to_string(),
            at,
            pending: false,
            queued: false,
            mode: crate::store::QueueMode::Regular,
            images: Vec::new(),
            steps: Vec::new(),
            metrics: None,
            markers: Vec::new(),
            reactions: Vec::new(),
        }
    }

    #[test]
    fn traces_multi_level_spawn_tree_with_awaits_asks_and_problems() {
        let agents = scratch("tree");
        let spec = crate::StoredAgentManifest {
            backend: Some("harness:adi".into()),
            ..Default::default()
        };
        agents.save_as("orchestrator", spec.clone(), None).unwrap();
        agents.save_as("worker", spec.clone(), None).unwrap();
        agents.save_as("subworker", spec, None).unwrap();

        let store = agents.sessions();
        let t0: u64 = 1_700_000_000_000;

        // Parent conversation (orchestrator)
        let parent = store
            .create_as(
                "orchestrator",
                Backend::HarnessAdi,
                None,
                "/tmp",
                "Ship feature X",
                "human",
            )
            .unwrap();
        // Child conversation (worker)
        let child = store
            .create_as(
                "worker",
                Backend::HarnessAdi,
                None,
                "/tmp",
                "Implement backend",
                "agent:orchestrator",
            )
            .unwrap();
        // Grandchild conversation (subworker) that fails with a tool error
        let grandchild = store
            .create_as(
                "subworker",
                Backend::HarnessAdi,
                None,
                "/tmp",
                "Run migration",
                "agent:worker",
            )
            .unwrap();

        // Populate parent: Turn 1 spawns child & registers await -> waits -> Turn 2 woken by child.
        let p_u1 = make_turn(ROLE_USER, "Ship feature X", t0);
        let mut p_a1 = make_turn(ROLE_ASSISTANT, "Spawned worker", t0 + 4_000);
        p_a1.steps = vec![
            Step::Tool {
                name: "Bash".into(),
                input: "adi-mono agents run worker".into(),
                status: ToolStatus::Ok,
                output: "started".into(),
            },
            Step::Event {
                name: "Agent worker started".into(),
                event_type: "agent.started".into(),
                metadata: serde_json::json!({
                    "agent": "worker",
                    "run_id": child.id,
                    "at": t0 + 2_000,
                }),
            },
            Step::Event {
                name: "Waiting on worker".into(),
                event_type: "await.registered".into(),
                metadata: serde_json::json!({
                    "id": "aw-1",
                    "at": t0 + 2_100,
                }),
            },
        ];
        p_a1.metrics = Some(TurnMetrics {
            input_tokens: Some(1_000),
            output_tokens: Some(200),
            cost_micro_usd: Some(500),
            duration_ms: Some(4_000),
            num_turns: Some(2),
            ..Default::default()
        });

        let mut p_u2 = make_turn(
            ROLE_USER,
            &format!("You started agent worker (run {}) — finished!", child.id),
            t0 + 25_000,
        );
        p_u2.markers = vec![Marker::AwaitWoken {
            id: "aw-1".into(),
            cause: Woke::Event,
            event: "adi.agents.run.finished".into(),
            check: false,
        }];
        let mut p_a2 = make_turn(ROLE_ASSISTANT, "All done", t0 + 30_000);
        p_a2.metrics = Some(TurnMetrics {
            duration_ms: Some(5_000),
            ..Default::default()
        });

        store.append_turn("orchestrator", &parent.id, p_u1).unwrap();
        store.append_turn("orchestrator", &parent.id, p_a1).unwrap();
        store.append_turn("orchestrator", &parent.id, p_u2).unwrap();
        store.append_turn("orchestrator", &parent.id, p_a2).unwrap();

        // Populate child: spawns grandchild + asks human a question.
        let c_u1 = make_turn(ROLE_USER, "Implement backend", t0 + 2_000);
        let mut c_a1 = make_turn(ROLE_ASSISTANT, "Delegated migration", t0 + 10_000);
        c_a1.steps = vec![Step::Event {
            name: "Agent subworker started".into(),
            event_type: "agent.started".into(),
            metadata: serde_json::json!({
                "agent": "subworker",
                "run_id": grandchild.id,
                "at": t0 + 5_000,
            }),
        }];
        store.append_turn("worker", &child.id, c_u1).unwrap();
        store.append_turn("worker", &child.id, c_a1).unwrap();

        let ask = store
            .ask(
                "worker",
                &child.id,
                &AskRequest {
                    note: "Need DB choice".into(),
                    questions: vec![Question {
                        header: "Database".into(),
                        question: "Use SQLite?".into(),
                        options: Vec::new(),
                        multi_select: false,
                    }],
                    after_seconds: None,
                    defaults: Vec::new(),
                },
            )
            .unwrap();
        store
            .resolve_question(
                "worker",
                &child.id,
                Some(&ask.id),
                &Answer {
                    at: ask.asked_at + 6_000,
                    by: AnsweredBy::Human,
                    replies: vec!["Yes".into()],
                },
            )
            .unwrap();

        // Populate grandchild: fails with tool error + turn error.
        let g_u1 = make_turn(ROLE_USER, "Run migration", t0 + 5_000);
        let mut g_a1 = make_turn(ROLE_ASSISTANT, "Migration failed", t0 + 14_000);
        g_a1.steps = vec![Step::Tool {
            name: "Bash".into(),
            input: "migrate.sh".into(),
            status: ToolStatus::Error,
            output: "permission denied".into(),
        }];
        g_a1.metrics = Some(TurnMetrics {
            is_error: true,
            terminal_reason: Some("tool_error".into()),
            duration_ms: Some(9_000),
            ..Default::default()
        });
        let g_metrics = g_a1.metrics.clone();
        store
            .append_turn("subworker", &grandchild.id, g_u1)
            .unwrap();
        store
            .append_turn("subworker", &grandchild.id, g_a1)
            .unwrap();
        let _ = store.record_outcome(
            "subworker",
            &grandchild.id,
            &RunOutcome::of(
                g_metrics.as_ref(),
                "Migration failed",
                t0 + 5_000,
                t0 + 14_000,
            ),
        );

        // Request trace FROM the child — should walk UP to orchestrator and include grandchild!
        let trace = agents
            .trace_run("worker", &child.id, TraceOptions::default())
            .expect("trace");

        assert_eq!(trace.root_agent, "orchestrator");
        assert_eq!(trace.root_run_id, parent.id);
        assert_eq!(trace.focus_agent, "worker");
        assert_eq!(trace.focus_run_id, child.id);
        assert_eq!(trace.nodes.len(), 3);
        assert_eq!(trace.nodes[0].agent, "orchestrator");
        assert_eq!(trace.nodes[0].depth, 0);
        assert_eq!(trace.nodes[1].agent, "worker");
        assert_eq!(trace.nodes[1].depth, 1);
        assert!(trace.nodes[1].is_focus);
        assert_eq!(trace.nodes[2].agent, "subworker");
        assert_eq!(trace.nodes[2].depth, 2);
        assert_eq!(trace.nodes[2].status, TraceStatus::Error);

        // Parent has 2 turns + 1 completed await span watching worker.
        let parent_awaits: Vec<&TraceSpan> = trace.nodes[0]
            .spans
            .iter()
            .filter(|s| s.kind == TraceSpanKind::Await)
            .collect();
        assert_eq!(parent_awaits.len(), 1);
        assert_eq!(
            parent_awaits[0].target_node_id.as_deref(),
            Some(format!("worker/{}", child.id).as_str())
        );

        // Worker has an Ask span.
        assert!(
            trace.nodes[1]
                .spans
                .iter()
                .any(|s| s.kind == TraceSpanKind::Ask)
        );

        // Spawn & wake links present.
        assert_eq!(trace.links.iter().filter(|l| l.kind == "spawn").count(), 2);
        assert_eq!(trace.links.iter().filter(|l| l.kind == "wake").count(), 1);

        // Problems surface the grandchild's tool error & turn error.
        assert!(trace.summary.error_count >= 2);
        assert!(
            trace
                .problems
                .iter()
                .any(|p| p.kind == "tool_error" && p.agent == "subworker")
        );
        assert!(
            trace
                .problems
                .iter()
                .any(|p| p.kind == "turn_error" && p.agent == "subworker")
        );

        // With include_ancestors = false, root stays at worker (2 nodes: worker + subworker).
        let sub_trace = agents
            .trace_run(
                "worker",
                &child.id,
                TraceOptions {
                    include_ancestors: false,
                    max_nodes: 50,
                },
            )
            .expect("sub trace");
        assert_eq!(sub_trace.root_agent, "worker");
        assert_eq!(sub_trace.nodes.len(), 2);

        let _ = TurnContent::default();
    }
}
