//! Bounded hybrid turn waiter for `ChatGPT`'s 60-second MCP tool-call limit.
//!
//! Instead of blocking indefinitely (and getting killed by `ChatGPT` at 60s), `adi_agent_send` and
//! `adi_agent_status` wait at most [`MAX_WAIT_SECS`] (default 35s, capped at 40s) and return one
//! of three structured outcomes:
//! - [`TurnOutcome::Completed`] — settled assistant reply anchored to the dispatched user turn
//! - [`TurnOutcome::NeedsInput`] — agent paused on an `Ask` question (ready for `adi_agent_answer`)
//! - [`TurnOutcome::Running`] — still working; caller can poll with `adi_agent_status`

use std::time::{Duration, Instant};

use adi_agents::store::{Ask, Turn};
use adi_agents::{Agents, RunLifecycle};

/// Hard upper bound on synchronous wait inside one MCP tool call, leaving a 20s buffer below
/// `OpenAI`'s 60-second hard timeout for network and serialization overhead.
pub const MAX_WAIT_SECS: u64 = 40;

/// Default wait window when the caller does not specify `wait_seconds`.
pub const DEFAULT_WAIT_SECS: u64 = 35;

const FIRST_POLL: Duration = Duration::from_millis(250);
const MAX_POLL: Duration = Duration::from_secs(2);
const STARTUP_GRACE: Duration = Duration::from_secs(2);

/// Settled result of waiting on an agent turn within one MCP tool call.
#[derive(Debug, Clone)]
pub enum TurnOutcome {
    /// Assistant produced a settled reply after the dispatched user turn.
    Completed { reply: String, at: u64 },
    /// Agent paused and asked a question that requires a human reply.
    NeedsInput { ask: Ask },
    /// Run is still active (or stopped without writing a reply yet) when the wait budget expired.
    Running {
        state: Option<RunLifecycle>,
        latest_assistant_text: Option<String>,
    },
}

/// Find the first settled assistant turn recorded after the user turn dispatched at `since_ms`
/// carrying `user_text` (or the first user turn since `since_ms` if queued/merged).
#[must_use]
pub fn find_settled_reply(turns: &[Turn], since_ms: u64, user_text: &str) -> Option<(String, u64)> {
    let mine = |t: &&Turn| t.role == "user" && !t.pending && t.at >= since_ms;
    let own = turns
        .iter()
        .position(|t| mine(&t) && t.text.trim() == user_text.trim())
        .or_else(|| turns.iter().position(|t| mine(&t)));
    own.and_then(|idx| {
        turns[idx + 1..]
            .iter()
            .find(|t| t.role == "assistant" && !t.pending)
            .map(|t| (t.text.clone(), t.at))
    })
}

/// Wait up to `wait_secs.min(MAX_WAIT_SECS)` for `run_id` to produce a settled reply or an `Ask`.
#[must_use]
pub fn wait_for_turn(
    agents: &Agents,
    agent_name: &str,
    run_id: &str,
    since_ms: u64,
    user_text: &str,
    wait_secs: u64,
) -> TurnOutcome {
    let budget = Duration::from_secs(wait_secs.min(MAX_WAIT_SECS));
    let started = Instant::now();
    let mut poll = FIRST_POLL;

    loop {
        if let Some(ask) = agents.pending_question(agent_name, run_id) {
            return TurnOutcome::NeedsInput { ask };
        }

        let Ok(Some(agent)) = agents.get(agent_name) else {
            return TurnOutcome::Running {
                state: None,
                latest_assistant_text: None,
            };
        };

        let state = agents
            .runs(&agent)
            .into_iter()
            .find(|r| r.run_id == run_id)
            .map(|r| r.state);
        let turns = if state.is_some() {
            agents.transcript(&agent, run_id)
        } else {
            Vec::new()
        };

        if let Some((reply, at)) = find_settled_reply(&turns, since_ms, user_text) {
            return TurnOutcome::Completed { reply, at };
        }

        let latest_assistant_text = turns
            .iter()
            .rev()
            .find(|t| t.role == "assistant" && !t.text.trim().is_empty())
            .map(|t| t.text.clone());

        let has_user_turn = turns
            .iter()
            .any(|t| t.role == "user" && !t.pending && t.at >= since_ms);
        let not_running = state != Some(RunLifecycle::Running)
            && (has_user_turn || started.elapsed() >= STARTUP_GRACE);

        if started.elapsed() >= budget || state.is_none() || not_running {
            if let Some(ask) = agents.pending_question(agent_name, run_id) {
                return TurnOutcome::NeedsInput { ask };
            }
            return TurnOutcome::Running {
                state,
                latest_assistant_text,
            };
        }

        let remaining = budget.saturating_sub(started.elapsed());
        std::thread::sleep(poll.min(remaining));
        poll = (poll * 2).min(MAX_POLL);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn turn(role: &str, text: &str, at: u64, pending: bool) -> Turn {
        Turn {
            role: role.to_string(),
            text: text.to_string(),
            at,
            pending,
            queued: false,
            mode: adi_agents::store::QueueMode::Regular,
            images: Vec::new(),
            steps: Vec::new(),
            metrics: None,
            markers: Vec::new(),
            reactions: Vec::new(),
        }
    }

    #[test]
    fn anchors_reply_to_own_user_turn() {
        let turns = vec![
            turn("user", "earlier", 100, false),
            turn("assistant", "old answer", 120, false),
            turn("user", "hello adi", 200, false),
            turn("assistant", "new answer", 250, false),
        ];
        assert_eq!(
            find_settled_reply(&turns, 190, "hello adi"),
            Some(("new answer".to_string(), 250))
        );
    }

    #[test]
    fn ignores_pending_assistant_turn() {
        let turns = vec![
            turn("user", "hello adi", 200, false),
            turn("assistant", "streaming...", 250, true),
        ];
        assert_eq!(find_settled_reply(&turns, 190, "hello adi"), None);
    }
}
