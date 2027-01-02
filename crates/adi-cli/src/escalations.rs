//! `adi-mono escalations` — CLI surface for `EscalateRequest`, `SendMessage`,
//! `SubmitRequestEscalation`, and per-device messaging delivery settings.

use std::collections::BTreeMap;

use adi_core::Adi;
use adi_escalations::{
    CreateEscalation, DeliveryChannel, DeliveryChannelKind, DeviceMessagingConfig,
    EscalationStatus, Escalations, ListFilter, SubmitEscalation,
};
use clap::Subcommand;
use serde_json::{Value, json};

#[derive(Debug, Subcommand)]
pub enum EscalationsCommand {
    /// Create a new escalation request (`EscalateRequest`) and deliver it to the recipient.
    Create {
        /// Recipient name, `@username`, fleet device petname, or `local`.
        #[arg(long)]
        to: String,
        /// Opening message sent to the recipient.
        #[arg(long)]
        message: String,
        /// Short title for the escalation and its dedicated ADI chat room.
        #[arg(long)]
        title: Option<String>,
        /// Sufficiency criteria for calling `SubmitRequestEscalation`.
        #[arg(long)]
        criteria: Option<String>,
        /// Optional JSON object with SDLC context.
        #[arg(long)]
        context: Option<String>,
        /// Optional JSON Schema string that `submit --payload` must satisfy.
        #[arg(long)]
        output_schema: Option<String>,
        /// Optional agent assigned to converse with the recipient (defaults to caller agent).
        #[arg(long)]
        handler_agent: Option<String>,
        /// Optional timeout in seconds.
        #[arg(long)]
        timeout_seconds: Option<u64>,
        #[arg(long)]
        json: bool,
    },
    /// Send a follow-up or standalone chat message (`SendMessage`).
    Send {
        /// Recipient name, `@username`, fleet device petname, or `local`.
        #[arg(long, default_value = "")]
        to: String,
        /// Message text.
        #[arg(long)]
        message: String,
        /// Open escalation id (optional; omit to send a standalone direct message).
        #[arg(long)]
        escalation: Option<String>,
        /// Optional title when creating a standalone direct chat.
        #[arg(long)]
        title: Option<String>,
        #[arg(long)]
        json: bool,
    },
    /// Record a human reply on an open escalation (used by external channels/scripts or testing).
    Reply {
        /// Escalation id.
        id: String,
        /// Sender name (defaults to `local`).
        #[arg(long, default_value = "local")]
        from: String,
        /// Reply text.
        #[arg(long)]
        text: String,
        /// Origin channel tag (`adi`, `preset:...`, `script:...`, `cli`).
        #[arg(long, default_value = "cli")]
        source: String,
        #[arg(long)]
        json: bool,
    },
    /// Finalize an open escalation (`SubmitRequestEscalation`).
    Submit {
        /// Escalation id.
        id: String,
        /// Concise human-readable summary of the confirmed decision/answer.
        #[arg(long)]
        summary: String,
        /// Outcome label (`resolved`, `approved`, `answered`, `rejected`).
        #[arg(long, default_value = "resolved")]
        outcome: String,
        /// Optional JSON payload validated against the escalation's `output_schema`.
        #[arg(long)]
        payload: Option<String>,
        #[arg(long)]
        json: bool,
    },
    /// Cancel an open escalation.
    Cancel {
        id: String,
        #[arg(long)]
        reason: Option<String>,
        #[arg(long)]
        json: bool,
    },
    /// List escalations.
    List {
        #[arg(long)]
        status: Option<String>,
        #[arg(long)]
        recipient: Option<String>,
        #[arg(long)]
        limit: Option<usize>,
        #[arg(long)]
        json: bool,
    },
    /// Show one escalation and its full message log.
    Show {
        id: String,
        #[arg(long)]
        json: bool,
    },
    /// Show or configure per-device messaging delivery channels (`adi` is always enabled).
    Config {
        /// Device scope (`local` or paired fleet petname).
        #[arg(long, default_value = "local")]
        device: String,
        /// Optional JSON file path (or `-` for stdin) to replace this device's channel list.
        #[arg(long)]
        set_json: Option<String>,
        #[arg(long)]
        json: bool,
    },
    /// List known device scopes and their configured channels.
    Devices {
        #[arg(long)]
        json: bool,
    },
    /// List built-in delivery presets (e.g. `adi-channel`, `telegram-bot`, `slack-webhook`, `webhook`).
    Presets {
        #[arg(long)]
        json: bool,
    },
    /// Add a preset or custom script channel to a device's delivery config.
    AddChannel {
        #[arg(long, default_value = "local")]
        device: String,
        #[arg(long)]
        id: String,
        #[arg(long)]
        name: Option<String>,
        /// Preset id (`adi-channel`, `telegram-bot`, `slack-webhook`, `webhook`).
        #[arg(long)]
        preset: Option<String>,
        /// Custom script runtime (`typescript` or `sh`) when not using `--preset`.
        #[arg(long)]
        runtime: Option<String>,
        /// Inline script code for custom script channels.
        #[arg(long)]
        code: Option<String>,
        /// File path for custom script channels.
        #[arg(long)]
        path: Option<String>,
        /// Extra settings as `KEY=VALUE` (repeatable).
        #[arg(long = "set")]
        settings: Vec<String>,
        #[arg(long)]
        json: bool,
    },
    /// Send a test delivery through a device's channels (or one channel by `--channel`).
    Test {
        #[arg(long, default_value = "local")]
        device: String,
        #[arg(long)]
        channel: Option<String>,
        #[arg(long)]
        json: bool,
    },
    /// Compact LLM-oriented help for `adi-mono escalations`.
    Llm(crate::llm_help::LlmHelp),
}

pub(crate) fn run_escalations(adi: Adi, command: EscalationsCommand) -> Result<(), String> {
    let agents = adi.agents();
    let config = agents.config();
    let service = Escalations::with_config(config.clone());
    let env_agent = std::env::var("ADI_AGENT")
        .ok()
        .filter(|s| !s.trim().is_empty());
    let env_run = std::env::var("ADI_RUN_ID")
        .ok()
        .filter(|s| !s.trim().is_empty());

    match command {
        EscalationsCommand::Create {
            to,
            message,
            title,
            criteria,
            context,
            output_schema,
            handler_agent,
            timeout_seconds,
            json: as_json,
        } => {
            let context = parse_opt_json(context.as_deref(), "--context")?;
            let output_schema = parse_opt_json(output_schema.as_deref(), "--output-schema")?;
            let created = service
                .escalate(&CreateEscalation {
                    recipient: to,
                    title,
                    message,
                    criteria,
                    context,
                    output_schema,
                    caller_agent: env_agent,
                    caller_run_id: env_run,
                    handler_agent,
                    timeout_seconds,
                    ..CreateEscalation::default()
                })
                .map_err(|e| e.to_string())?;
            if as_json {
                println!(
                    "{}",
                    serde_json::to_string_pretty(&created).map_err(|e| e.to_string())?
                );
            } else {
                println!(
                    "{}  room={}  to={}  status={}",
                    created.escalation.id,
                    created.escalation.chat_room_id.as_deref().unwrap_or("-"),
                    created.escalation.recipient,
                    created.escalation.status
                );
            }
        }
        EscalationsCommand::Send {
            to,
            message,
            escalation,
            title,
            json: as_json,
        } => {
            let sender = env_agent.as_deref().unwrap_or("cli");
            let sent = service
                .send_message(
                    &to,
                    &message,
                    escalation.as_deref(),
                    sender,
                    env_run.as_deref(),
                    title.as_deref(),
                    None,
                )
                .map_err(|e| e.to_string())?;
            if as_json {
                println!(
                    "{}",
                    serde_json::to_string_pretty(&sent).map_err(|e| e.to_string())?
                );
            } else {
                println!(
                    "sent  room={}  to={}  deliveries={}",
                    sent.chat_room_id,
                    sent.recipient,
                    sent.deliveries.len()
                );
            }
        }
        EscalationsCommand::Reply {
            id,
            from,
            text,
            source,
            json: as_json,
        } => {
            let (esc, msg) = service
                .record_reply(&id, &from, &text, &source, true)
                .map_err(|e| e.to_string())?;
            if as_json {
                println!(
                    "{}",
                    serde_json::to_string_pretty(&json!({ "escalation": esc, "message": msg }))
                        .map_err(|e| e.to_string())?
                );
            } else {
                println!("recorded reply {} on {}", msg.id, esc.id);
            }
        }
        EscalationsCommand::Submit {
            id,
            summary,
            outcome,
            payload,
            json: as_json,
        } => {
            let payload = parse_opt_json(payload.as_deref(), "--payload")?;
            let esc = service
                .submit(
                    &id,
                    &SubmitEscalation {
                        outcome: Some(outcome),
                        payload,
                        summary,
                        submitted_by: env_agent.or_else(|| Some("cli".to_string())),
                    },
                )
                .map_err(|e| e.to_string())?;
            if as_json {
                println!(
                    "{}",
                    serde_json::to_string_pretty(&esc).map_err(|e| e.to_string())?
                );
            } else {
                println!(
                    "{}  status={}  outcome={}  summary={}",
                    esc.id,
                    esc.status,
                    esc.resolution_outcome.as_deref().unwrap_or("-"),
                    esc.resolution_summary.as_deref().unwrap_or("-")
                );
            }
        }
        EscalationsCommand::Cancel {
            id,
            reason,
            json: as_json,
        } => {
            let esc = service
                .cancel(&id, reason.as_deref(), env_agent.as_deref().or(Some("cli")))
                .map_err(|e| e.to_string())?;
            if as_json {
                println!(
                    "{}",
                    serde_json::to_string_pretty(&esc).map_err(|e| e.to_string())?
                );
            } else {
                println!("cancelled {}", esc.id);
            }
        }
        EscalationsCommand::List {
            status,
            recipient,
            limit,
            json: as_json,
        } => {
            let parsed_status = match status.as_deref() {
                Some(raw) => Some(
                    EscalationStatus::parse(raw)
                        .ok_or_else(|| format!("unknown status `{raw}`"))?,
                ),
                None => None,
            };
            let list = service
                .list(&ListFilter {
                    status: parsed_status,
                    recipient,
                    limit,
                    ..ListFilter::default()
                })
                .map_err(|e| e.to_string())?;
            if as_json {
                println!(
                    "{}",
                    serde_json::to_string_pretty(&list).map_err(|e| e.to_string())?
                );
            } else if list.is_empty() {
                println!("(no escalations)");
            } else {
                for esc in list {
                    println!(
                        "{}  {:9}  to={:<14}  handler={:<18}  {}",
                        esc.id,
                        esc.status.as_str(),
                        esc.recipient,
                        esc.handler_agent.as_deref().unwrap_or("-"),
                        esc.title
                    );
                }
            }
        }
        EscalationsCommand::Show { id, json: as_json } => {
            let detail = service.detail(&id).map_err(|e| e.to_string())?;
            if as_json {
                println!(
                    "{}",
                    serde_json::to_string_pretty(&detail).map_err(|e| e.to_string())?
                );
            } else {
                let esc = &detail.escalation;
                println!("{}  [{}]", esc.id, esc.status);
                println!("Title:     {}", esc.title);
                println!("Recipient: {}", esc.recipient);
                println!("Handler:   {}", esc.handler_agent.as_deref().unwrap_or("-"));
                println!("Room:      {}", esc.chat_room_id.as_deref().unwrap_or("-"));
                if let Some(c) = &esc.criteria {
                    println!("Criteria:  {c}");
                }
                if let Some(s) = &esc.resolution_summary {
                    println!("Summary:   {s}");
                }
                if let Some(p) = &esc.resolution_payload {
                    println!("Payload:   {p}");
                }
                println!("Messages ({}):", detail.messages.len());
                for m in &detail.messages {
                    println!(
                        "  [{}] ({}) {}: {}",
                        m.direction.as_str(),
                        m.source_channel,
                        m.sender,
                        m.text
                    );
                }
            }
        }
        EscalationsCommand::Config {
            device,
            set_json,
            json: as_json,
        } => {
            let cfg = if let Some(src) = set_json {
                let raw = if src == "-" {
                    use std::io::Read as _;
                    let mut buf = String::new();
                    std::io::stdin()
                        .read_to_string(&mut buf)
                        .map_err(|e| e.to_string())?;
                    buf
                } else {
                    std::fs::read_to_string(&src)
                        .map_err(|e| format!("reading messaging config from {src}: {e}"))?
                };
                let channels: Vec<DeliveryChannel> = serde_json::from_str(&raw)
                    .map_err(|e| format!("parsing channels JSON array: {e}"))?;
                adi_escalations::save_device_config(
                    config,
                    DeviceMessagingConfig {
                        device: device.clone(),
                        channels,
                        updated_at: 0,
                    },
                )
                .map_err(|e| e.to_string())?
            } else {
                adi_escalations::load_device_config(config, &device).map_err(|e| e.to_string())?
            };
            if as_json {
                println!(
                    "{}",
                    serde_json::to_string_pretty(&cfg).map_err(|e| e.to_string())?
                );
            } else {
                println!("Device: {}", cfg.device);
                for ch in &cfg.channels {
                    let state = if ch.enabled { "enabled" } else { "disabled" };
                    println!("  - {} ({}) [{}]", ch.id, ch.name, state);
                }
            }
        }
        EscalationsCommand::Devices { json: as_json } => {
            let devices = adi_escalations::list_devices(config);
            let configs: Vec<DeviceMessagingConfig> = devices
                .iter()
                .filter_map(|d| adi_escalations::load_device_config(config, d).ok())
                .collect();
            if as_json {
                println!(
                    "{}",
                    serde_json::to_string_pretty(&configs).map_err(|e| e.to_string())?
                );
            } else {
                for cfg in configs {
                    println!("{} ({} channels)", cfg.device, cfg.channels.len());
                }
            }
        }
        EscalationsCommand::Presets { json: as_json } => {
            let presets = adi_escalations::presets();
            if as_json {
                println!(
                    "{}",
                    serde_json::to_string_pretty(&presets).map_err(|e| e.to_string())?
                );
            } else {
                for p in presets {
                    println!("{:<16} {} — {}", p.id, p.label, p.description);
                }
            }
        }
        EscalationsCommand::AddChannel {
            device,
            id,
            name,
            preset,
            runtime,
            code,
            path,
            settings,
            json: as_json,
        } => {
            let mut map = BTreeMap::new();
            for item in settings {
                let Some((k, v)) = item.split_once('=') else {
                    return Err(format!("--set expects KEY=VALUE, got `{item}`"));
                };
                map.insert(k.trim().to_string(), v.to_string());
            }
            let kind = if let Some(preset_id) = preset {
                DeliveryChannelKind::Preset {
                    preset_id,
                    settings: map,
                }
            } else {
                DeliveryChannelKind::Script {
                    runtime: runtime.unwrap_or_else(|| "typescript".to_string()),
                    code,
                    path,
                    settings: map,
                    timeout_ms: None,
                }
            };
            let mut cfg =
                adi_escalations::load_device_config(config, &device).map_err(|e| e.to_string())?;
            cfg.channels.retain(|c| c.id != id);
            cfg.channels.push(DeliveryChannel {
                id: id.clone(),
                name: name.unwrap_or(id),
                enabled: true,
                kind,
            });
            let saved =
                adi_escalations::save_device_config(config, cfg).map_err(|e| e.to_string())?;
            if as_json {
                println!(
                    "{}",
                    serde_json::to_string_pretty(&saved).map_err(|e| e.to_string())?
                );
            } else {
                println!(
                    "saved {} channels on device {}",
                    saved.channels.len(),
                    saved.device
                );
            }
        }
        EscalationsCommand::Test {
            device,
            channel,
            json: as_json,
        } => {
            let cfg =
                adi_escalations::load_device_config(config, &device).map_err(|e| e.to_string())?;
            let payload = adi_escalations::test_payload(&device);
            let attempts = if let Some(cid) = channel {
                let ch = cfg
                    .channels
                    .iter()
                    .find(|c| c.id == cid)
                    .ok_or_else(|| format!("channel `{cid}` not found on `{device}`"))?;
                vec![adi_escalations::delivery::deliver_channel(
                    config, &device, ch, &payload,
                )]
            } else {
                adi_escalations::delivery::deliver_outbound(
                    config,
                    std::slice::from_ref(&device),
                    &payload,
                )
            };
            if as_json {
                println!(
                    "{}",
                    serde_json::to_string_pretty(&attempts).map_err(|e| e.to_string())?
                );
            } else {
                for a in attempts {
                    let status = if a.ok { "ok" } else { "FAILED" };
                    let err = a.error.as_deref().unwrap_or("");
                    println!(
                        "{}  {} ({})  {} {}",
                        a.device, a.channel_id, a.channel_kind, status, err
                    );
                }
            }
        }
        EscalationsCommand::Llm(_) => {}
    }
    Ok(())
}

fn parse_opt_json(raw: Option<&str>, flag: &str) -> Result<Option<Value>, String> {
    match raw {
        Some(s) => Ok(Some(
            serde_json::from_str(s).map_err(|e| format!("{flag} must be valid JSON: {e}"))?,
        )),
        None => Ok(None),
    }
}
