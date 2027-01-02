//! HTTP handlers for escalations (`/api/escalations/*`) and per-device messaging settings
//! (`/api/messaging/*`).

use adi_config::Config;
use adi_escalations::{
    CreateEscalation, DeliveryChannel, DeviceMessagingConfig, EscalationStatus, Escalations,
    ListFilter, SubmitEscalation,
};
use serde::Deserialize;
use serde_json::{Value, json};

use super::response::{FromBody, Response, error, ok_json};

#[derive(Deserialize)]
struct CreateEscalationBody {
    to: String,
    message: String,
    #[serde(default)]
    title: Option<String>,
    #[serde(default)]
    criteria: Option<String>,
    #[serde(default)]
    context: Option<Value>,
    #[serde(default)]
    output_schema: Option<Value>,
    #[serde(default)]
    caller_agent: Option<String>,
    #[serde(default)]
    caller_run_id: Option<String>,
    #[serde(default)]
    handler_agent: Option<String>,
    #[serde(default)]
    workflow_run: Option<String>,
    #[serde(default)]
    step_key: Option<String>,
    #[serde(default)]
    timeout_seconds: Option<u64>,
    #[serde(default)]
    default_payload: Option<Value>,
}

impl FromBody for CreateEscalationBody {
    const EXPECTED: &'static str = "expected JSON body { \"to\": \"…\", \"message\": \"…\", … }";

    fn is_complete(&self) -> bool {
        !self.to.trim().is_empty() && !self.message.trim().is_empty()
    }
}

#[derive(Deserialize)]
struct SendMessageBody {
    #[serde(default)]
    to: String,
    message: String,
    #[serde(default)]
    escalation_id: Option<String>,
    #[serde(default)]
    sender_agent: Option<String>,
    #[serde(default)]
    sender_run_id: Option<String>,
    #[serde(default)]
    title: Option<String>,
    #[serde(default)]
    context: Option<Value>,
}

impl FromBody for SendMessageBody {
    const EXPECTED: &'static str =
        "expected JSON body { \"to\": \"…\", \"message\": \"…\", \"escalation_id\"?: \"…\" }";

    fn is_complete(&self) -> bool {
        !self.message.trim().is_empty()
            && (!self.to.trim().is_empty()
                || self
                    .escalation_id
                    .as_deref()
                    .is_some_and(|s| !s.trim().is_empty()))
    }
}

#[derive(Deserialize)]
struct ReplyEscalationBody {
    escalation_id: String,
    #[serde(default)]
    sender: Option<String>,
    text: String,
    #[serde(default)]
    source_channel: Option<String>,
}

impl FromBody for ReplyEscalationBody {
    const EXPECTED: &'static str =
        "expected JSON body { \"escalation_id\": \"…\", \"text\": \"…\", \"sender\"?: \"…\" }";

    fn is_complete(&self) -> bool {
        !self.escalation_id.trim().is_empty() && !self.text.trim().is_empty()
    }
}

#[derive(Deserialize)]
struct SubmitEscalationBody {
    escalation_id: String,
    #[serde(default)]
    outcome: Option<String>,
    #[serde(default)]
    payload: Option<Value>,
    summary: String,
    #[serde(default)]
    submitted_by: Option<String>,
}

impl FromBody for SubmitEscalationBody {
    const EXPECTED: &'static str = "expected JSON body { \"escalation_id\": \"…\", \"summary\": \"…\", \"outcome\"?: \"…\", \"payload\"?: … }";

    fn is_complete(&self) -> bool {
        !self.escalation_id.trim().is_empty() && !self.summary.trim().is_empty()
    }
}

#[derive(Deserialize)]
struct CancelEscalationBody {
    escalation_id: String,
    #[serde(default)]
    reason: Option<String>,
    #[serde(default)]
    by: Option<String>,
}

impl FromBody for CancelEscalationBody {
    const EXPECTED: &'static str =
        "expected JSON body { \"escalation_id\": \"…\", \"reason\"?: \"…\" }";

    fn is_complete(&self) -> bool {
        !self.escalation_id.trim().is_empty()
    }
}

#[derive(Deserialize)]
struct SaveMessagingConfigBody {
    #[serde(default)]
    device: Option<String>,
    channels: Vec<DeliveryChannel>,
}

impl FromBody for SaveMessagingConfigBody {
    const EXPECTED: &'static str = "expected JSON body { \"device\"?: \"…\", \"channels\": [ … ] }";
}

#[derive(Deserialize)]
struct TestMessagingBody {
    #[serde(default)]
    device: Option<String>,
    #[serde(default)]
    channel_id: Option<String>,
}

impl FromBody for TestMessagingBody {
    const EXPECTED: &'static str =
        "expected JSON body { \"device\"?: \"…\", \"channel_id\"?: \"…\" }";
}

fn map_err(err: &adi_escalations::Error) -> Response {
    match err {
        adi_escalations::Error::NotFound(_) => error(404, &err.to_string()),
        adi_escalations::Error::AlreadySettled { .. } => error(409, &err.to_string()),
        adi_escalations::Error::Invalid(_)
        | adi_escalations::Error::SchemaValidation(_)
        | adi_escalations::Error::InvalidSchema(_) => error(400, &err.to_string()),
        adi_escalations::Error::Store(_) | adi_escalations::Error::Io(_) => {
            error(500, &err.to_string())
        }
    }
}

/// `GET /api/escalations`
#[must_use]
pub fn escalations_list(
    config: &Config,
    status: Option<&str>,
    recipient: Option<&str>,
    limit: Option<usize>,
) -> Response {
    let parsed_status = match status.map(str::trim).filter(|s| !s.is_empty()) {
        Some(raw) => match EscalationStatus::parse(raw) {
            Some(s) => Some(s),
            None => return error(400, &format!("unknown escalation status `{raw}`")),
        },
        None => None,
    };
    let service = Escalations::with_config(config.clone());
    match service.list(&ListFilter {
        status: parsed_status,
        recipient: recipient
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string),
        limit,
        ..ListFilter::default()
    }) {
        Ok(escalations) => ok_json(&json!({ "escalations": escalations })),
        Err(e) => map_err(&e),
    }
}

/// `GET /api/escalations/get?id=...`
#[must_use]
pub fn escalation_get(config: &Config, id: &str) -> Response {
    let id = id.trim();
    if id.is_empty() {
        return error(400, "missing query parameter `id`");
    }
    let service = Escalations::with_config(config.clone());
    match service.detail(id) {
        Ok(detail) => ok_json(&detail),
        Err(e) => map_err(&e),
    }
}

/// `POST /api/escalations/create`
#[must_use]
pub fn escalation_create(config: &Config, body: &[u8]) -> Response {
    let req = require!(body, CreateEscalationBody);
    let service = Escalations::with_config(config.clone());
    match service.escalate(&CreateEscalation {
        recipient: req.to,
        title: req.title,
        message: req.message,
        criteria: req.criteria,
        context: req.context,
        output_schema: req.output_schema,
        caller_agent: req.caller_agent,
        caller_run_id: req.caller_run_id,
        handler_agent: req.handler_agent,
        workflow_run: req.workflow_run,
        step_key: req.step_key,
        timeout_seconds: req.timeout_seconds,
        default_payload: req.default_payload,
    }) {
        Ok(created) => ok_json(&created),
        Err(e) => map_err(&e),
    }
}

/// `POST /api/escalations/send`
#[must_use]
pub fn escalation_send(config: &Config, body: &[u8]) -> Response {
    let req = require!(body, SendMessageBody);
    let service = Escalations::with_config(config.clone());
    let sender = req
        .sender_agent
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("adi-agent");
    match service.send_message(
        &req.to,
        &req.message,
        req.escalation_id.as_deref(),
        sender,
        req.sender_run_id.as_deref(),
        req.title.as_deref(),
        req.context.as_ref(),
    ) {
        Ok(sent) => ok_json(&sent),
        Err(e) => map_err(&e),
    }
}

/// `POST /api/escalations/reply` — ingest an inbound human reply from an external channel,
/// custom script, or API client; appends to the ADI chat room and returns the escalation so the
/// app can also dispatch a delegated handler agent if needed.
#[must_use]
pub fn escalation_reply_record(
    config: &Config,
    body: &[u8],
    default_sender: &str,
) -> std::result::Result<
    (
        adi_escalations::Escalation,
        adi_escalations::EscalationMessage,
    ),
    Response,
> {
    let req = match super::response::require::<ReplyEscalationBody>(body) {
        Ok(r) => r,
        Err(bad) => return Err(bad),
    };
    let sender = req
        .sender
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(default_sender);
    let source = req
        .source_channel
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("api");
    let service = Escalations::with_config(config.clone());
    service
        .record_reply(&req.escalation_id, sender, &req.text, source, true)
        .map_err(|e| map_err(&e))
}

/// `POST /api/escalations/submit` (`SubmitRequestEscalation`)
#[must_use]
pub fn escalation_submit(config: &Config, body: &[u8]) -> Response {
    let req = require!(body, SubmitEscalationBody);
    let service = Escalations::with_config(config.clone());
    match service.submit(
        &req.escalation_id,
        &SubmitEscalation {
            outcome: req.outcome,
            payload: req.payload,
            summary: req.summary,
            submitted_by: req.submitted_by,
        },
    ) {
        Ok(esc) => ok_json(&json!({ "escalation": esc })),
        Err(e) => map_err(&e),
    }
}

/// `POST /api/escalations/cancel`
#[must_use]
pub fn escalation_cancel(config: &Config, body: &[u8]) -> Response {
    let req = require!(body, CancelEscalationBody);
    let service = Escalations::with_config(config.clone());
    match service.cancel(&req.escalation_id, req.reason.as_deref(), req.by.as_deref()) {
        Ok(esc) => ok_json(&json!({ "escalation": esc })),
        Err(e) => map_err(&e),
    }
}

/// `GET /api/messaging/devices`
#[must_use]
pub fn messaging_devices(config: &Config) -> Response {
    let devices = adi_escalations::list_devices(config);
    let configs: Vec<DeviceMessagingConfig> = devices
        .iter()
        .filter_map(|d| adi_escalations::load_device_config(config, d).ok())
        .collect();
    ok_json(&json!({ "devices": configs }))
}

/// `GET /api/messaging/presets`
#[must_use]
pub fn messaging_presets() -> Response {
    ok_json(&json!({ "presets": adi_escalations::presets() }))
}

/// `GET /api/messaging/config?device=...`
#[must_use]
pub fn messaging_config_get(config: &Config, device: Option<&str>) -> Response {
    let scope = device
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("local");
    match adi_escalations::load_device_config(config, scope) {
        Ok(cfg) => ok_json(&cfg),
        Err(e) => map_err(&e),
    }
}

/// `PUT|POST /api/messaging/config`
#[must_use]
pub fn messaging_config_save(
    config: &Config,
    body: &[u8],
    default_device: Option<&str>,
) -> Response {
    let req = require!(body, SaveMessagingConfigBody);
    let scope = req
        .device
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or(default_device)
        .unwrap_or("local")
        .to_string();
    let cfg = DeviceMessagingConfig {
        device: scope,
        channels: req.channels,
        updated_at: 0,
    };
    match adi_escalations::save_device_config(config, cfg) {
        Ok(saved) => ok_json(&saved),
        Err(e) => map_err(&e),
    }
}

/// `POST /api/messaging/test`
#[must_use]
pub fn messaging_test(config: &Config, body: &[u8], default_device: Option<&str>) -> Response {
    let req = require!(body, TestMessagingBody);
    let scope = req
        .device
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or(default_device)
        .unwrap_or("local");
    let cfg = match adi_escalations::load_device_config(config, scope) {
        Ok(c) => c,
        Err(e) => return map_err(&e),
    };
    let payload = adi_escalations::test_payload(scope);
    let attempts: Vec<_> = if let Some(cid) = req
        .channel_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        let Some(ch) = cfg.channels.iter().find(|c| c.id == cid) else {
            return error(
                404,
                &format!("channel `{cid}` not found on device `{scope}`"),
            );
        };
        vec![adi_escalations::delivery::deliver_channel(
            config, scope, ch, &payload,
        )]
    } else {
        adi_escalations::delivery::deliver_outbound(config, &[scope.to_string()], &payload)
    };
    ok_json(&json!({ "device": scope, "attempts": attempts }))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scratch_config(tag: &str) -> (tempfile::TempDir, Config) {
        let dir = tempfile::Builder::new()
            .prefix(&format!("adi-api-esc-{tag}-"))
            .tempdir()
            .expect("tempdir");
        let cfg = Config::with_root(dir.path().to_path_buf());
        (dir, cfg)
    }

    #[test]
    fn api_escalations_and_messaging_round_trip() {
        let (_dir, cfg) = scratch_config("roundtrip");

        // Presets catalog always returns built-ins.
        let presets_resp = messaging_presets();
        assert_eq!(presets_resp.status, 200);
        assert!(presets_resp.body.contains("adi-channel"));
        assert!(presets_resp.body.contains("telegram-bot"));

        // Saving empty channels still preserves `adi` as enabled.
        let save_resp = messaging_config_save(
            &cfg,
            br#"{"device":"igors-macbook-pro","channels":[]}"#,
            None,
        );
        assert_eq!(save_resp.status, 200, "{}", save_resp.body);
        let saved: Value = serde_json::from_str(&save_resp.body).unwrap();
        assert_eq!(saved["channels"][0]["id"], "adi");
        assert_eq!(saved["channels"][0]["enabled"], true);

        // Create -> reply -> submit flow over HTTP handlers.
        let created_resp = escalation_create(
            &cfg,
            br#"{"to":"Ihor","title":"Deploy v3","message":"Ship it?","output_schema":{"type":"object","properties":{"ok":{"type":"boolean"}},"required":["ok"]}}"#,
        );
        assert_eq!(created_resp.status, 200, "{}", created_resp.body);
        let created: Value = serde_json::from_str(&created_resp.body).unwrap();
        let esc_id = created["escalation"]["id"].as_str().unwrap().to_string();

        let (esc, msg) = escalation_reply_record(
            &cfg,
            format!(r#"{{"escalation_id":"{esc_id}","sender":"Ihor","text":"Yes, ship!"}}"#)
                .as_bytes(),
            "local",
        )
        .expect("reply");
        assert_eq!(esc.id, esc_id);
        assert_eq!(msg.text, "Yes, ship!");

        let bad_submit = escalation_submit(
            &cfg,
            format!(r#"{{"escalation_id":"{esc_id}","summary":"ok","payload":{{}}}}"#).as_bytes(),
        );
        assert_eq!(bad_submit.status, 400, "{}", bad_submit.body);

        let ok_submit = escalation_submit(
            &cfg,
            format!(
                r#"{{"escalation_id":"{esc_id}","outcome":"approved","summary":"Approved","payload":{{"ok":true}}}}"#
            )
            .as_bytes(),
        );
        assert_eq!(ok_submit.status, 200, "{}", ok_submit.body);
        let detail = escalation_get(&cfg, &esc_id);
        assert_eq!(detail.status, 200);
        assert!(detail.body.contains("\"status\":\"resolved\""));
    }
}
