//! The deadline half of asking: what happens when nobody answers.
//!
//! An [ask](crate::store::Ask) that names `after_seconds` is a run saying *I need this decided, but
//! not at any price* — if the answer does not come, take my assumption and carry on. That promise
//! needs a clock, and this crate has none: like [`awaits`](crate::awaits), the store and the
//! decision live here and the app owns the tick, calling [`tick`] once a second.
//!
//! # Why this is not an await
//!
//! An ask *looks* like an await with a different trigger, and the first design here made it one.
//! It does not survive contact with the wake path. An await fires by replying into the
//! conversation, and a reply from a person is exactly what settles a question — so an unrelated
//! await firing while an ask was open would have answered it with its own wake note. Distinguishing
//! them meant a marker on the await record that only the question code could read, which is a
//! record pretending to be two things.
//!
//! What is actually shared is the *worker*, not the record: the app's await thread already wakes
//! once a second with a store handle, and this rides on it. The reuse is three lines at the call
//! site rather than a field nobody else understands.
//!
//! # Settled and queued in one commit
//!
//! [`tick`] settles the ask and puts its default into the conversation's queue together, exactly as
//! a person's answer is handed over. The settling is a conditional `UPDATE`, so a person answering
//! in the same instant either wins (and the sweep finds nothing to do) or loses (and their answer is
//! refused rather than becoming a second turn on a question that has already moved on). The turn
//! comes after that: it can take a while to start, and it can fail to.

use crate::store::now_ms;
use crate::{Agents, Sent};

/// One ask the deadline settled, reported back so the app can log it. `error` is set when no turn
/// comes of it, because the conversation can take no message or because the turn could not start.
/// The ask is settled either way, which is why it is worth saying out loud.
#[derive(Debug, Clone)]
pub struct Settled {
    pub id: String,
    pub agent: String,
    pub conv: String,
    /// The one-line version of what went unanswered.
    pub question: String,
    /// Whether the answer started a turn or joined the conversation's queue.
    pub queued: bool,
    pub error: Option<String>,
}

/// Settle every pending ask whose deadline has passed, taking the run's own default and delivering
/// it into the conversation. Called by the app on its own clock.
///
/// A deadline is in whole seconds, so once a second is as fine as it can be seen; a sweep with
/// nothing overdue is one indexed query.
#[must_use]
pub fn tick(agents: &Agents) -> Vec<Settled> {
    let store = agents.sessions();
    let now = now_ms();
    let mut settled = Vec::new();
    for (ask, default) in store.overdue_questions(now) {
        let Ok(refused) = agents.refusal(&ask.agent, &ask.conv) else {
            continue;
        };
        // Settled even when its conversation can take no message, or it would be overdue for good.
        let claimed =
            agents.settle_question(&ask.agent, &ask.conv, Some(&ask.id), &default, |ask| {
                refused.is_none().then(|| ask.as_message(&default))
            });
        let Ok(Some(place)) = claimed else {
            // Either somebody answered between the query and here (nothing to do, and nothing to
            // report: the conversation is moving again by the route it should have), or the store
            // would not take the answer — which it will not take on the next tick either, so
            // reporting it as a settlement would be a lie and it is left overdue and visible.
            continue;
        };
        let sent = match refused {
            Some(error) => Err(error),
            None => agents.start_settled(&ask.agent, &ask.conv, place),
        };
        settled.push(Settled {
            id: ask.id.clone(),
            agent: ask.agent.clone(),
            conv: ask.conv.clone(),
            question: ask.headline(),
            queued: matches!(sent, Ok(Sent::Queued { .. })),
            error: sent.err().map(|e| e.to_string()),
        });
    }
    settled
}

#[cfg(test)]
mod tests {
    use crate::store::{AskRequest, Question, SessionStore};

    fn one(text: &str) -> Question {
        Question {
            header: String::new(),
            question: text.to_string(),
            options: Vec::new(),
            multi_select: false,
        }
    }

    /// The sweep's own arithmetic, exercised against the store without an `Agents` to deliver
    /// through: what it finds, and that claiming it once leaves nothing for the next pass.
    ///
    /// Delivery is [`Agents::deliver`]'s job and is covered where that is — here the question is
    /// only whether a deadline that has passed produces exactly one settlement.
    #[test]
    fn a_passed_deadline_settles_once_and_then_has_nothing_left_to_do() {
        let dir = std::env::temp_dir().join(format!(
            "adi-question-tick-{}-{:?}",
            std::process::id(),
            std::thread::current().id(),
        ));
        let _ = std::fs::remove_dir_all(&dir);
        let store = SessionStore::new(&dir);
        let conv = store
            .create("chat", crate::Backend::HarnessAdi, "/tmp", "go")
            .expect("create")
            .id;
        store
            .ask(
                "chat",
                &conv,
                &AskRequest {
                    questions: vec![one("ship it?")],
                    after_seconds: Some(1),
                    defaults: vec!["no".to_string()],
                    ..AskRequest::default()
                },
            )
            .expect("ask");

        let deadline = store
            .pending_question("chat", &conv)
            .expect("pending")
            .deadline
            .expect("a deadline");
        let due = store.overdue_questions(deadline);
        assert_eq!(due.len(), 1, "one ask is overdue");

        let (ask, default) = &due[0];
        assert!(
            store
                .resolve_question("chat", &conv, Some(&ask.id), default)
                .expect("resolve")
                .is_some(),
            "the sweep claims it"
        );
        assert!(
            store.overdue_questions(deadline).is_empty(),
            "and the next pass finds nothing — a default is taken once"
        );

        let _ = std::fs::remove_dir_all(&dir);
    }
}
