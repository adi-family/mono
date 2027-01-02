//! Core data types for escalations, messages, and delivery attempts.

use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use serde_json::Value;

/// Lifecycle state of an escalation request.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum EscalationStatus {
    /// Open and awaiting user reply / sufficiency confirmation.
    Open,
    /// Sufficient answer received and submitted via `SubmitRequestEscalation`.
    Resolved,
    /// Explicitly rejected by the user / handler.
    Rejected,
    /// Deadline passed before a sufficient submission arrived.
    TimedOut,
    /// Cancelled by the caller or an operator.
    Cancelled,
}

impl EscalationStatus {
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Open => "open",
            Self::Resolved => "resolved",
            Self::Rejected => "rejected",
            Self::TimedOut => "timed_out",
            Self::Cancelled => "cancelled",
        }
    }

    #[must_use]
    pub fn parse(raw: &str) -> Option<Self> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "open" => Some(Self::Open),
            "resolved" => Some(Self::Resolved),
            "rejected" => Some(Self::Rejected),
            "timed_out" | "timedout" => Some(Self::TimedOut),
            "cancelled" | "canceled" => Some(Self::Cancelled),
            _ => None,
        }
    }

    #[must_use]
    pub const fn is_open(self) -> bool {
        matches!(self, Self::Open)
    }
}

impl std::fmt::Display for EscalationStatus {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.as_str())
    }
}

/// Direction of a message recorded on an escalation thread.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum MessageDirection {
    /// Sent from an agent/platform to the recipient.
    Outbound,
    /// Reply from the human recipient.
    Inbound,
    /// Platform status notice (e.g., resolved or timed out).
    System,
}

impl MessageDirection {
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Outbound => "outbound",
            Self::Inbound => "inbound",
            Self::System => "system",
        }
    }

    #[must_use]
    pub fn parse(raw: &str) -> Option<Self> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "outbound" => Some(Self::Outbound),
            "inbound" => Some(Self::Inbound),
            "system" => Some(Self::System),
            _ => None,
        }
    }
}

/// Result of attempting to deliver an outbound message through one channel on one device.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct DeliveryAttempt {
    pub device: String,
    pub channel_id: String,
    pub channel_kind: String,
    pub ok: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    pub at: u64,
}

/// A persisted escalation request.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct Escalation {
    pub id: String,
    pub status: EscalationStatus,
    /// Target recipient name, username, fleet petname, or `"local"`.
    pub recipient: String,
    pub title: String,
    /// Initial prompt sent to the recipient.
    pub message: String,
    /// Criteria describing what constitutes a sufficient answer before calling
    /// `SubmitRequestEscalation`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub criteria: Option<String>,
    /// Optional structured SDLC context (PR, diff, task id, links).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub context: Option<Value>,
    /// Optional JSON Schema that `SubmitRequestEscalation.payload` must satisfy.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub output_schema: Option<Value>,
    /// Calling agent that initiated the escalation, if any.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub caller_agent: Option<String>,
    /// Calling agent's conversation/run id, woken when resolved or on inbound reply.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub caller_run_id: Option<String>,
    /// Agent responsible for conversing with the user and submitting the escalation.
    /// Defaults to `caller_agent` when not explicitly assigned to another agent.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub handler_agent: Option<String>,
    /// Conversation/run id of the handler agent (`caller_run_id` in self-handled mode, or a
    /// dedicated run id when delegated to another agent).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub handler_run_id: Option<String>,
    /// Separate ADI custom chat room id holding the canonical conversation.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub chat_room_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workflow_run: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub step_key: Option<String>,
    /// Optional deadline in Unix milliseconds.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub timeout_at: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_payload: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resolution_outcome: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resolution_payload: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resolution_summary: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resolved_by: Option<String>,
    pub created_at: u64,
    pub updated_at: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resolved_at: Option<u64>,
}

impl Escalation {
    /// Whether this escalation is handled by a different agent than the caller.
    #[must_use]
    pub fn is_delegated(&self) -> bool {
        match (&self.caller_agent, &self.handler_agent) {
            (Some(caller), Some(handler)) => caller != handler,
            (None, Some(_)) => true,
            _ => false,
        }
    }
}

/// One message recorded on an escalation thread.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct EscalationMessage {
    pub id: String,
    pub escalation_id: String,
    pub direction: MessageDirection,
    pub sender: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub recipient: Option<String>,
    pub text: String,
    /// Origin of the message (`"adi"`, `"preset:<id>"`, `"script:<id>"`, `"api"`, `"cli"`).
    pub source_channel: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub deliveries: Vec<DeliveryAttempt>,
    pub created_at: u64,
}

/// Parameters for creating a new escalation request.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct CreateEscalation {
    pub recipient: String,
    #[serde(default)]
    pub title: Option<String>,
    pub message: String,
    #[serde(default)]
    pub criteria: Option<String>,
    #[serde(default)]
    pub context: Option<Value>,
    #[serde(default)]
    pub output_schema: Option<Value>,
    #[serde(default)]
    pub caller_agent: Option<String>,
    #[serde(default)]
    pub caller_run_id: Option<String>,
    /// Optional agent assigned to converse with the recipient and call
    /// `SubmitRequestEscalation`. Omit to let `caller_agent` handle it directly.
    #[serde(default)]
    pub handler_agent: Option<String>,
    #[serde(default)]
    pub workflow_run: Option<String>,
    #[serde(default)]
    pub step_key: Option<String>,
    #[serde(default)]
    pub timeout_seconds: Option<u64>,
    #[serde(default)]
    pub default_payload: Option<Value>,
}

/// Parameters for finalizing an escalation via `SubmitRequestEscalation`.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct SubmitEscalation {
    /// `"resolved"` / `"approved"` / `"answered"` (maps to [`EscalationStatus::Resolved`]), or
    /// `"rejected"` (maps to [`EscalationStatus::Rejected`]).
    #[serde(default)]
    pub outcome: Option<String>,
    #[serde(default)]
    pub payload: Option<Value>,
    pub summary: String,
    #[serde(default)]
    pub submitted_by: Option<String>,
}

/// Filter options for listing escalations.
#[derive(Debug, Clone, Default)]
pub struct ListFilter {
    pub status: Option<EscalationStatus>,
    pub recipient: Option<String>,
    pub caller_agent: Option<String>,
    pub handler_agent: Option<String>,
    pub limit: Option<usize>,
}

/// Full view returned by `show` / `GET /api/escalations/get`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct EscalationDetail {
    pub escalation: Escalation,
    pub messages: Vec<EscalationMessage>,
}
