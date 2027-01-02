//! Platform events emitted by `adi-escalations`.

use adi_events::{Event, EventType};
use schemars::JsonSchema;
use serde::Serialize;
use serde_json::{Value, json};

use crate::model::{Escalation, EscalationMessage, EscalationStatus, MessageDirection};

pub const ESCALATION_CREATED: &str = "adi.escalations.created";
pub const ESCALATION_MESSAGE: &str = "adi.escalations.message";
pub const ESCALATION_RESOLVED: &str = "adi.escalations.resolved";
pub const ESCALATION_TIMED_OUT: &str = "adi.escalations.timed_out";

/// `adi.escalations.created` — a new escalation request was opened and delivered.
#[derive(Debug, Clone, Serialize, JsonSchema)]
pub struct EscalationCreated {
    pub escalation_id: String,
    pub recipient: String,
    pub title: String,
    pub message: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub caller_agent: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub caller_run_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub handler_agent: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub chat_room_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workflow_run: Option<String>,
}

impl EscalationCreated {
    #[must_use]
    pub fn from_escalation(esc: &Escalation) -> Self {
        Self {
            escalation_id: esc.id.clone(),
            recipient: esc.recipient.clone(),
            title: esc.title.clone(),
            message: esc.message.clone(),
            caller_agent: esc.caller_agent.clone(),
            caller_run_id: esc.caller_run_id.clone(),
            handler_agent: esc.handler_agent.clone(),
            chat_room_id: esc.chat_room_id.clone(),
            workflow_run: esc.workflow_run.clone(),
        }
    }
}

impl Event for EscalationCreated {
    const NAME: &'static str = ESCALATION_CREATED;
}

/// `adi.escalations.message` — an outbound prompt or inbound human reply on an escalation.
#[derive(Debug, Clone, Serialize, JsonSchema)]
pub struct EscalationMessageEvent {
    pub escalation_id: String,
    pub message_id: String,
    pub direction: MessageDirection,
    pub sender: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub recipient: Option<String>,
    pub text: String,
    pub source_channel: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub chat_room_id: Option<String>,
}

impl EscalationMessageEvent {
    #[must_use]
    pub fn from_message(msg: &EscalationMessage, chat_room_id: Option<String>) -> Self {
        Self {
            escalation_id: msg.escalation_id.clone(),
            message_id: msg.id.clone(),
            direction: msg.direction,
            sender: msg.sender.clone(),
            recipient: msg.recipient.clone(),
            text: msg.text.clone(),
            source_channel: msg.source_channel.clone(),
            chat_room_id,
        }
    }
}

impl Event for EscalationMessageEvent {
    const NAME: &'static str = ESCALATION_MESSAGE;
}

/// `adi.escalations.resolved` — an escalation was submitted (`resolved`, `rejected`, or `cancelled`).
#[derive(Debug, Clone, Serialize, JsonSchema)]
pub struct EscalationResolved {
    pub escalation_id: String,
    pub status: EscalationStatus,
    pub outcome: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub payload: Option<Value>,
    pub summary: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resolved_by: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub caller_agent: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub caller_run_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub handler_agent: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub chat_room_id: Option<String>,
}

impl EscalationResolved {
    #[must_use]
    pub fn from_escalation(esc: &Escalation) -> Self {
        Self {
            escalation_id: esc.id.clone(),
            status: esc.status,
            outcome: esc
                .resolution_outcome
                .clone()
                .unwrap_or_else(|| esc.status.as_str().to_string()),
            payload: esc.resolution_payload.clone(),
            summary: esc.resolution_summary.clone().unwrap_or_default(),
            resolved_by: esc.resolved_by.clone(),
            caller_agent: esc.caller_agent.clone(),
            caller_run_id: esc.caller_run_id.clone(),
            handler_agent: esc.handler_agent.clone(),
            chat_room_id: esc.chat_room_id.clone(),
        }
    }
}

impl Event for EscalationResolved {
    const NAME: &'static str = ESCALATION_RESOLVED;
}

/// `adi.escalations.timed_out` — an escalation deadline elapsed before submission.
#[derive(Debug, Clone, Serialize, JsonSchema)]
pub struct EscalationTimedOut {
    pub escalation_id: String,
    pub recipient: String,
    pub title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_payload: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub caller_agent: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub caller_run_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub chat_room_id: Option<String>,
}

impl EscalationTimedOut {
    #[must_use]
    pub fn from_escalation(esc: &Escalation) -> Self {
        Self {
            escalation_id: esc.id.clone(),
            recipient: esc.recipient.clone(),
            title: esc.title.clone(),
            default_payload: esc.default_payload.clone(),
            caller_agent: esc.caller_agent.clone(),
            caller_run_id: esc.caller_run_id.clone(),
            chat_room_id: esc.chat_room_id.clone(),
        }
    }
}

impl Event for EscalationTimedOut {
    const NAME: &'static str = ESCALATION_TIMED_OUT;
}

fn schema<T: JsonSchema>() -> Value {
    serde_json::to_value(schemars::schema_for!(T)).unwrap_or(Value::Null)
}

/// `adi-escalations`'s slice of the platform event catalog.
#[must_use]
pub fn event_types() -> Vec<EventType> {
    vec![
        EventType::of_event(
            "An escalation request was created and sent to a human recipient.",
            schema::<EscalationCreated>(),
            &EscalationCreated {
                escalation_id: "esc-1750000000000-0001".into(),
                recipient: "Ihor".into(),
                title: "Approve production DB migration 042".into(),
                message: "OK to run migration 042 now?".into(),
                caller_agent: Some("sdlc-deployer".into()),
                caller_run_id: Some("1750000000000-0001".into()),
                handler_agent: Some("sdlc-deployer".into()),
                chat_room_id: Some("esc-1750000000000-0001".into()),
                workflow_run: None,
            },
        ),
        EventType::of_event(
            "An outbound prompt or inbound human reply was recorded on an escalation.",
            schema::<EscalationMessageEvent>(),
            &EscalationMessageEvent {
                escalation_id: "esc-1750000000000-0001".into(),
                message_id: "emsg-1750000000001-0001".into(),
                direction: MessageDirection::Inbound,
                sender: "Ihor".into(),
                recipient: Some("sdlc-deployer".into()),
                text: "Approved for 02:00 UTC tonight.".into(),
                source_channel: "adi".into(),
                chat_room_id: Some("esc-1750000000000-0001".into()),
            },
        ),
        EventType::of_event(
            "An escalation was finalized via SubmitRequestEscalation or cancelled.",
            schema::<EscalationResolved>(),
            &EscalationResolved {
                escalation_id: "esc-1750000000000-0001".into(),
                status: EscalationStatus::Resolved,
                outcome: "approved".into(),
                payload: Some(json!({"approved": true, "window": "02:00 UTC"})),
                summary: "Approved by Ihor for 02:00 UTC".into(),
                resolved_by: Some("sdlc-deployer".into()),
                caller_agent: Some("sdlc-deployer".into()),
                caller_run_id: Some("1750000000000-0001".into()),
                handler_agent: Some("sdlc-deployer".into()),
                chat_room_id: Some("esc-1750000000000-0001".into()),
            },
        ),
        EventType::of_event(
            "An escalation timed out before a sufficient submission arrived.",
            schema::<EscalationTimedOut>(),
            &EscalationTimedOut {
                escalation_id: "esc-1750000000000-0001".into(),
                recipient: "Ihor".into(),
                title: "Approve production DB migration 042".into(),
                default_payload: None,
                caller_agent: Some("sdlc-deployer".into()),
                caller_run_id: Some("1750000000000-0001".into()),
                chat_room_id: Some("esc-1750000000000-0001".into()),
            },
        ),
    ]
}
