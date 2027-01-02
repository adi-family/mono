//! `adi-escalations` — human-in-the-loop escalation requests, per-device message delivery
//! (`adi` always enabled + configurable presets/custom scripts), and structured submission
//! (`SubmitRequestEscalation`) for SDLC agents and workflows.

#![allow(clippy::missing_errors_doc)]

pub mod delivery;
pub mod error;
pub mod events;
pub mod model;
pub mod room;
pub mod store;

pub use delivery::{
    ADI_CHANNEL_ID, DeliveryChannel, DeliveryChannelKind, DeviceMessagingConfig, OutboundPayload,
    Preset, PresetField, ResolvedRecipient, list_devices, load_device_config, preset_by_id,
    presets, resolve_recipient, save_device_config, test_payload,
};
pub use error::{Error, Result};
pub use events::{
    ESCALATION_CREATED, ESCALATION_MESSAGE, ESCALATION_RESOLVED, ESCALATION_TIMED_OUT,
    EscalationCreated, EscalationMessageEvent, EscalationResolved, EscalationTimedOut, event_types,
};
pub use model::{
    CreateEscalation, DeliveryAttempt, Escalation, EscalationDetail, EscalationMessage,
    EscalationStatus, ListFilter, MessageDirection, SubmitEscalation,
};
pub use store::{EscalationStore, now_ms, validate_payload, validate_schema};

use adi_config::Config;
use adi_events::Events;
use serde_json::Value;

/// Result of creating an escalation (`EscalateRequest`).
#[derive(Debug, Clone, serde::Serialize)]
pub struct CreatedEscalation {
    pub escalation: Escalation,
    pub message: EscalationMessage,
    pub deliveries: Vec<DeliveryAttempt>,
}

/// Result of sending a message (`SendMessage`).
#[derive(Debug, Clone, serde::Serialize)]
pub struct SentMessage {
    pub escalation_id: Option<String>,
    pub chat_room_id: String,
    pub message_id: Option<String>,
    pub recipient: String,
    pub deliveries: Vec<DeliveryAttempt>,
}

/// High-level facade combining escalation storage, separate ADI chat room creation, per-device
/// delivery routing, and platform event emission.
#[derive(Debug, Clone)]
pub struct Escalations {
    config: Config,
    store: EscalationStore,
    events: Events,
}

impl Default for Escalations {
    fn default() -> Self {
        Self::open()
    }
}

impl Escalations {
    #[must_use]
    pub fn open() -> Self {
        Self::with_config(Config::open())
    }

    #[must_use]
    pub fn with_config(config: Config) -> Self {
        Self {
            store: EscalationStore::with_config(config.clone()),
            events: Events::with_config(config.clone()),
            config,
        }
    }

    #[must_use]
    pub fn config(&self) -> &Config {
        &self.config
    }

    #[must_use]
    pub fn store(&self) -> &EscalationStore {
        &self.store
    }

    /// Create a new escalation request, open its separate ADI chat room, deliver the opening
    /// message through the recipient's per-device settings (`adi` + enabled presets/scripts), and
    /// publish `adi.escalations.created` + `adi.escalations.message`.
    pub fn escalate(&self, req: &CreateEscalation) -> Result<CreatedEscalation> {
        let mut esc = self.store.create(req)?;
        let resolved = resolve_recipient(&self.config, &esc.recipient);

        let room_id = esc.id.clone();
        let sender = esc
            .caller_agent
            .as_deref()
            .or(esc.handler_agent.as_deref())
            .unwrap_or("adi-agent");
        let room_title = format!("Escalation: {}", esc.title);
        room::create_escalation_room(
            &self.config,
            &room_id,
            &esc.id,
            &room_title,
            &resolved.participant_id,
            &resolved.label,
            esc.handler_agent.as_deref(),
            sender,
            esc.caller_run_id.as_deref(),
            &esc.message,
        )?;
        self.store.set_chat_room(&esc.id, &room_id)?;
        esc.chat_room_id = Some(room_id.clone());

        let payload = delivery::build_payload(
            Some(&esc.id),
            Some(&room_id),
            &esc.recipient,
            resolved.devices.first().map_or("local", String::as_str),
            sender,
            &esc.title,
            &esc.message,
            esc.criteria.as_deref(),
            esc.context.as_ref(),
        );
        let deliveries = delivery::deliver_outbound(&self.config, &resolved.devices, &payload);

        let msg = self.store.record_message(
            &esc.id,
            MessageDirection::Outbound,
            sender,
            Some(&esc.recipient),
            &esc.message,
            "adi",
            &deliveries,
        )?;

        let _ = self
            .events
            .emit_event(&EscalationCreated::from_escalation(&esc));
        let _ = self
            .events
            .emit_event(&EscalationMessageEvent::from_message(
                &msg,
                esc.chat_room_id.clone(),
            ));

        Ok(CreatedEscalation {
            escalation: esc,
            message: msg,
            deliveries,
        })
    }

    /// Send a follow-up message on an existing escalation or a standalone direct message to a user
    /// via their per-device delivery settings (`adi` always enabled + presets/scripts).
    #[allow(clippy::too_many_arguments, clippy::too_many_lines)]
    pub fn send_message(
        &self,
        recipient: &str,
        text: &str,
        escalation_id: Option<&str>,
        sender_agent: &str,
        sender_run_id: Option<&str>,
        title: Option<&str>,
        context: Option<&Value>,
    ) -> Result<SentMessage> {
        let text = text.trim();
        if text.is_empty() {
            return Err(Error::Invalid("message text must not be empty".to_string()));
        }

        if let Some(esc_id) = escalation_id.map(str::trim).filter(|s| !s.is_empty()) {
            let esc = self.store.require(esc_id)?;
            if !esc.status.is_open() {
                return Err(Error::AlreadySettled {
                    id: esc.id,
                    status: esc.status.to_string(),
                });
            }
            let target_recipient = if recipient.trim().is_empty() {
                esc.recipient.as_str()
            } else {
                recipient.trim()
            };
            let resolved = resolve_recipient(&self.config, target_recipient);
            let room_id = esc.chat_room_id.clone().unwrap_or_else(|| esc.id.clone());
            let appended = room::append_message(
                &self.config,
                &room_id,
                "agent",
                sender_agent,
                sender_agent,
                sender_run_id,
                text,
            )?;
            if !appended {
                let room_title = format!("Escalation: {}", esc.title);
                room::create_escalation_room(
                    &self.config,
                    &room_id,
                    &esc.id,
                    &room_title,
                    &resolved.participant_id,
                    &resolved.label,
                    esc.handler_agent.as_deref(),
                    sender_agent,
                    sender_run_id,
                    text,
                )?;
                self.store.set_chat_room(&esc.id, &room_id)?;
            }

            let payload = delivery::build_payload(
                Some(&esc.id),
                Some(&room_id),
                target_recipient,
                resolved.devices.first().map_or("local", String::as_str),
                sender_agent,
                &esc.title,
                text,
                esc.criteria.as_deref(),
                context.or(esc.context.as_ref()),
            );
            let deliveries = delivery::deliver_outbound(&self.config, &resolved.devices, &payload);
            let msg = self.store.record_message(
                &esc.id,
                MessageDirection::Outbound,
                sender_agent,
                Some(target_recipient),
                text,
                "adi",
                &deliveries,
            )?;
            let _ = self
                .events
                .emit_event(&EscalationMessageEvent::from_message(
                    &msg,
                    Some(room_id.clone()),
                ));

            return Ok(SentMessage {
                escalation_id: Some(esc.id),
                chat_room_id: room_id,
                message_id: Some(msg.id),
                recipient: target_recipient.to_string(),
                deliveries,
            });
        }

        // Standalone direct message (no escalation_id): create a separate ADI chat room and fan out
        // through the recipient's per-device delivery channels.
        let target_recipient = recipient.trim();
        if target_recipient.is_empty() {
            return Err(Error::Invalid("recipient must not be empty".to_string()));
        }
        let resolved = resolve_recipient(&self.config, target_recipient);
        let msg_title = title.map(str::trim).filter(|s| !s.is_empty()).map_or_else(
            || format!("Message from {sender_agent}"),
            ToString::to_string,
        );
        let room_id = room::create_direct_room(
            &self.config,
            &msg_title,
            &resolved.participant_id,
            &resolved.label,
            sender_agent,
            sender_run_id,
            text,
        )?;
        let payload = delivery::build_payload(
            None,
            Some(&room_id),
            target_recipient,
            resolved.devices.first().map_or("local", String::as_str),
            sender_agent,
            &msg_title,
            text,
            None,
            context,
        );
        let deliveries = delivery::deliver_outbound(&self.config, &resolved.devices, &payload);
        Ok(SentMessage {
            escalation_id: None,
            chat_room_id: room_id,
            message_id: None,
            recipient: target_recipient.to_string(),
            deliveries,
        })
    }

    /// Record an inbound human reply on an open escalation.
    ///
    /// When `append_to_room` is `true` (used by external channels, webhooks, and CLI), the reply is
    /// also appended to the canonical ADI chat room. When the reply originated inside ADI chat
    /// itself (`POST /api/custom-chats/message`), pass `append_to_room = false` so it isn't
    /// written twice.
    pub fn record_reply(
        &self,
        escalation_id: &str,
        sender: &str,
        text: &str,
        source_channel: &str,
        append_to_room: bool,
    ) -> Result<(Escalation, EscalationMessage)> {
        let text = text.trim();
        if text.is_empty() {
            return Err(Error::Invalid("reply text must not be empty".to_string()));
        }
        let esc = self.store.require(escalation_id)?;
        if !esc.status.is_open() {
            return Err(Error::AlreadySettled {
                id: esc.id,
                status: esc.status.to_string(),
            });
        }
        if append_to_room && let Some(room_id) = &esc.chat_room_id {
            let _ = room::append_message(&self.config, room_id, "user", sender, sender, None, text);
        }
        let msg = self.store.record_message(
            &esc.id,
            MessageDirection::Inbound,
            sender,
            esc.handler_agent.as_deref(),
            text,
            source_channel,
            &[],
        )?;
        let _ = self
            .events
            .emit_event(&EscalationMessageEvent::from_message(
                &msg,
                esc.chat_room_id.clone(),
            ));
        Ok((esc, msg))
    }

    /// Finalize an escalation via `SubmitRequestEscalation`.
    pub fn submit(&self, escalation_id: &str, req: &SubmitEscalation) -> Result<Escalation> {
        let esc = self.store.submit(escalation_id, req)?;
        let outcome = esc
            .resolution_outcome
            .as_deref()
            .unwrap_or(esc.status.as_str());
        let summary = esc.resolution_summary.as_deref().unwrap_or("");
        let notice = format!("Escalation submitted ({outcome}): {summary}");

        if let Some(room_id) = &esc.chat_room_id {
            let _ = room::append_message(
                &self.config,
                room_id,
                "user",
                room::SYSTEM_SENDER_ID,
                "System",
                None,
                &notice,
            );
        }
        let resolved = resolve_recipient(&self.config, &esc.recipient);
        let payload = delivery::build_payload(
            Some(&esc.id),
            esc.chat_room_id.as_deref(),
            &esc.recipient,
            resolved.devices.first().map_or("local", String::as_str),
            esc.resolved_by.as_deref().unwrap_or("adi-platform"),
            &format!("Resolved: {}", esc.title),
            &notice,
            None,
            esc.resolution_payload.as_ref(),
        );
        let deliveries = delivery::deliver_outbound(&self.config, &resolved.devices, &payload);
        let _ = self.store.record_message(
            &esc.id,
            MessageDirection::System,
            "system",
            Some(&esc.recipient),
            &notice,
            "adi",
            &deliveries,
        );
        let _ = self
            .events
            .emit_event(&EscalationResolved::from_escalation(&esc));
        Ok(esc)
    }

    /// Cancel an open escalation.
    pub fn cancel(
        &self,
        escalation_id: &str,
        reason: Option<&str>,
        by: Option<&str>,
    ) -> Result<Escalation> {
        let esc = self.store.cancel(escalation_id, reason, by)?;
        let notice = format!(
            "Escalation cancelled: {}",
            esc.resolution_summary.as_deref().unwrap_or("")
        );
        if let Some(room_id) = &esc.chat_room_id {
            let _ = room::append_message(
                &self.config,
                room_id,
                "user",
                room::SYSTEM_SENDER_ID,
                "System",
                None,
                &notice,
            );
        }
        let _ = self.store.record_message(
            &esc.id,
            MessageDirection::System,
            "system",
            Some(&esc.recipient),
            &notice,
            "adi",
            &[],
        );
        let _ = self
            .events
            .emit_event(&EscalationResolved::from_escalation(&esc));
        Ok(esc)
    }

    /// Sweep overdue escalations once per second (called by `adi-app`'s tick loop).
    #[must_use]
    pub fn tick_timeouts(&self) -> Vec<Escalation> {
        let Ok(timed_out) = self.store.timeout_overdue(now_ms()) else {
            return Vec::new();
        };
        for esc in &timed_out {
            let notice = "Escalation timed out before a sufficient reply arrived.";
            if let Some(room_id) = &esc.chat_room_id {
                let _ = room::append_message(
                    &self.config,
                    room_id,
                    "user",
                    room::SYSTEM_SENDER_ID,
                    "System",
                    None,
                    notice,
                );
            }
            let _ = self.store.record_message(
                &esc.id,
                MessageDirection::System,
                "system",
                Some(&esc.recipient),
                notice,
                "adi",
                &[],
            );
            let _ = self
                .events
                .emit_event(&EscalationTimedOut::from_escalation(esc));
        }
        timed_out
    }

    pub fn detail(&self, id: &str) -> Result<EscalationDetail> {
        let escalation = self.store.require(id)?;
        let messages = self.store.list_messages(&escalation.id)?;
        Ok(EscalationDetail {
            escalation,
            messages,
        })
    }

    pub fn list(&self, filter: &ListFilter) -> Result<Vec<Escalation>> {
        self.store.list(filter)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn scratch(tag: &str) -> (tempfile::TempDir, Escalations) {
        let dir = tempfile::Builder::new()
            .prefix(&format!("adi-esc-{tag}-"))
            .tempdir()
            .expect("tempdir");
        let cfg = Config::with_root(dir.path().to_path_buf());
        (dir, Escalations::with_config(cfg))
    }

    #[test]
    #[allow(clippy::too_many_lines)]
    fn full_lifecycle_self_handled_with_schema_validation_and_custom_script() {
        let (dir, escalations) = scratch("lifecycle");
        let capture = dir.path().join("captured.json");

        // Configure a custom `sh` script on device `local` alongside built-in `adi`.
        let mut dev_cfg = load_device_config(escalations.config(), "local").unwrap();
        assert_eq!(dev_cfg.channels.len(), 1);
        assert!(dev_cfg.channels[0].is_adi());
        assert!(dev_cfg.channels[0].enabled);

        dev_cfg.channels.push(DeliveryChannel {
            id: "capture-sh".to_string(),
            name: "Capture SH".to_string(),
            enabled: true,
            kind: DeliveryChannelKind::Script {
                runtime: "sh".to_string(),
                code: Some(format!("cat > '{}'", capture.display())),
                path: None,
                settings: std::collections::BTreeMap::new(),
                timeout_ms: Some(5_000),
            },
        });
        // Even if someone tries to disable `adi`, save_device_config forces it back on.
        dev_cfg.channels[0].enabled = false;
        let saved = save_device_config(escalations.config(), dev_cfg).unwrap();
        assert!(saved.channels[0].is_adi());
        assert!(saved.channels[0].enabled);
        assert_eq!(saved.channels.len(), 2);

        // 1. Create escalation with output_schema.
        let created = escalations
            .escalate(&CreateEscalation {
                recipient: "Ihor".to_string(),
                title: Some("Approve prod deploy".to_string()),
                message: "Can we deploy v2.4 now?".to_string(),
                criteria: Some("Explicit approve/reject and deployment window".to_string()),
                output_schema: Some(json!({
                    "type": "object",
                    "properties": {
                        "approved": { "type": "boolean" },
                        "window": { "type": "string" }
                    },
                    "required": ["approved", "window"]
                })),
                caller_agent: Some("sdlc-deployer".to_string()),
                caller_run_id: Some("run-1".to_string()),
                ..CreateEscalation::default()
            })
            .expect("escalate");

        assert_eq!(created.escalation.status, EscalationStatus::Open);
        assert_eq!(
            created.escalation.handler_agent.as_deref(),
            Some("sdlc-deployer")
        );
        assert_eq!(created.escalation.handler_run_id.as_deref(), Some("run-1"));
        assert!(!created.escalation.is_delegated());
        assert_eq!(created.deliveries.len(), 2);
        assert!(created.deliveries.iter().all(|d| d.ok));
        assert!(capture.is_file(), "custom script ran and captured payload");
        let captured_json: Value =
            serde_json::from_str(&std::fs::read_to_string(&capture).unwrap()).unwrap();
        assert_eq!(captured_json["escalation_id"], created.escalation.id);
        assert_eq!(captured_json["recipient"], "Ihor");

        // Verify the separate ADI chat room exists on disk with escalation_id stamped.
        let room_id = created.escalation.chat_room_id.as_deref().unwrap();
        let room_file = escalations
            .config()
            .module("custom-chats")
            .dir()
            .join(format!("{room_id}.json"));
        let room_json: Value =
            serde_json::from_str(&std::fs::read_to_string(room_file).unwrap()).unwrap();
        assert_eq!(room_json["escalation_id"], created.escalation.id);
        assert_eq!(room_json["messages"].as_array().unwrap().len(), 1);

        // 2. Human sends an insufficient reply.
        let (_, reply1) = escalations
            .record_reply(&created.escalation.id, "Ihor", "Maybe later?", "adi", true)
            .expect("reply 1");
        assert_eq!(reply1.direction, MessageDirection::Inbound);

        // 3. Agent sends follow-up question via SendMessage.
        let follow_up = escalations
            .send_message(
                "Ihor",
                "Please confirm exact UTC window and whether approved.",
                Some(&created.escalation.id),
                "sdlc-deployer",
                Some("run-1"),
                None,
                None,
            )
            .expect("follow up");
        assert_eq!(follow_up.deliveries.len(), 2);

        // 4. Human gives sufficient answer.
        escalations
            .record_reply(
                &created.escalation.id,
                "Ihor",
                "Approved for 02:00 UTC tonight",
                "adi",
                true,
            )
            .expect("reply 2");

        // 5. Invalid payload is rejected with a clear schema error, leaving escalation open.
        let err = escalations
            .submit(
                &created.escalation.id,
                &SubmitEscalation {
                    outcome: Some("approved".to_string()),
                    payload: Some(json!({ "approved": true })), // missing `window`
                    summary: "Approved".to_string(),
                    submitted_by: Some("sdlc-deployer".to_string()),
                },
            )
            .expect_err("schema validation must fail");
        assert!(matches!(err, Error::SchemaValidation(_)));
        assert_eq!(
            escalations
                .store()
                .require(&created.escalation.id)
                .unwrap()
                .status,
            EscalationStatus::Open
        );

        // 6. Valid submission settles the escalation atomically.
        let resolved = escalations
            .submit(
                &created.escalation.id,
                &SubmitEscalation {
                    outcome: Some("approved".to_string()),
                    payload: Some(json!({ "approved": true, "window": "02:00 UTC" })),
                    summary: "Approved by Ihor for 02:00 UTC".to_string(),
                    submitted_by: Some("sdlc-deployer".to_string()),
                },
            )
            .expect("submit");
        assert_eq!(resolved.status, EscalationStatus::Resolved);
        assert_eq!(
            resolved.resolution_payload,
            Some(json!({ "approved": true, "window": "02:00 UTC" }))
        );

        // 7. Double-submit is refused.
        let dup = escalations.submit(
            &created.escalation.id,
            &SubmitEscalation {
                outcome: Some("approved".to_string()),
                payload: Some(json!({ "approved": true, "window": "02:00 UTC" })),
                summary: "Duplicate".to_string(),
                submitted_by: Some("sdlc-deployer".to_string()),
            },
        );
        assert!(matches!(dup, Err(Error::AlreadySettled { .. })));

        // Full detail holds opening + reply1 + followup + reply2 + system confirmation.
        let detail = escalations.detail(&created.escalation.id).unwrap();
        assert_eq!(detail.messages.len(), 5);
    }

    #[test]
    fn delegated_handler_and_timeout_sweep() {
        let (_dir, escalations) = scratch("delegated");
        let created = escalations
            .escalate(&CreateEscalation {
                recipient: "Ihor".to_string(),
                title: Some("Need product sign-off".to_string()),
                message: "Ready for review".to_string(),
                caller_agent: Some("sdlc-builder".to_string()),
                caller_run_id: Some("run-caller".to_string()),
                handler_agent: Some("pm-concierge".to_string()),
                timeout_seconds: Some(1),
                default_payload: Some(json!({ "approved": false })),
                ..CreateEscalation::default()
            })
            .expect("escalate");
        assert!(created.escalation.is_delegated());
        assert_eq!(
            created.escalation.handler_agent.as_deref(),
            Some("pm-concierge")
        );
        assert_eq!(created.escalation.handler_run_id, None);

        let overdue = escalations
            .store()
            .timeout_overdue(created.escalation.timeout_at.unwrap())
            .expect("timeout");
        assert_eq!(overdue.len(), 1);
        assert_eq!(overdue[0].status, EscalationStatus::TimedOut);
        assert_eq!(
            overdue[0].resolution_payload,
            Some(json!({ "approved": false }))
        );
        // Second sweep finds nothing.
        assert!(
            escalations
                .store()
                .timeout_overdue(created.escalation.timeout_at.unwrap() + 1000)
                .unwrap()
                .is_empty()
        );
    }

    #[test]
    fn event_catalog_entries_are_valid() {
        let types = event_types();
        assert_eq!(types.len(), 4);
        for entry in types {
            assert!(adi_events::validate_name(entry.name).is_ok());
            assert!(entry.schema.is_object());
            assert!(entry.example.is_object());
        }
    }
}
