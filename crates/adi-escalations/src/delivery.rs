//! Per-device message delivery settings, built-in presets, recipient resolution, and script execution.
//!
//! **Invariant**: the built-in `adi` channel (ADI chat room + panel/AdiFleet notifications) is
//! **always enabled** on every device and cannot be disabled or removed. Each device may configure
//! any number of additional delivery channels — either a built-in [`Preset`] (such as Telegram,
//! Slack, a linked `adi-channels` connection, or a generic webhook) or a custom executable script
//! (`typescript` via `bun`, or `sh`).

use std::collections::{BTreeMap, BTreeSet};
use std::io::{Read as _, Write as _};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

use adi_config::Config;
use anyhow::Context as _;
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::error::{Error, Result};
use crate::model::DeliveryAttempt;
use crate::store::now_ms;

const MESSAGING_MODULE: &str = "messaging";
const LOCAL_DEVICE: &str = "local";
const DEFAULT_SCRIPT_TIMEOUT_MS: u64 = 15_000;
const MAX_SCRIPT_TIMEOUT_MS: u64 = 60_000;
const MAX_OUTPUT_BYTES: usize = 8 * 1024;

/// Stable channel id for the built-in ADI chat transport.
pub const ADI_CHANNEL_ID: &str = "adi";

/// One named configuration field exposed by a delivery [`Preset`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct PresetField {
    pub key: String,
    pub label: String,
    pub hint: String,
    #[serde(default)]
    pub default: String,
    #[serde(default)]
    pub required: bool,
}

/// Built-in delivery preset definition.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct Preset {
    pub id: String,
    pub label: String,
    pub description: String,
    /// `"typescript"` or `"sh"`.
    pub runtime: String,
    pub fields: Vec<PresetField>,
    pub code: String,
}

/// Kind of delivery channel configured on a device.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum DeliveryChannelKind {
    /// Built-in ADI chat transport. Always enabled and cannot be disabled.
    Adi,
    /// Built-in preset (e.g. `adi-channel`, `telegram-bot`, `slack-webhook`, `webhook`).
    Preset {
        preset_id: String,
        #[serde(default)]
        settings: BTreeMap<String, String>,
    },
    /// Custom user-supplied script executed on every outbound message.
    Script {
        /// `"typescript"` (runs via `bun`) or `"sh"` (runs via `/bin/sh`).
        #[serde(default = "default_runtime")]
        runtime: String,
        /// Inline script body (mutually exclusive with `path`; if both exist, `code` wins).
        #[serde(default, skip_serializing_if = "Option::is_none")]
        code: Option<String>,
        /// Optional path to a script file (absolute or relative to the ADI store root).
        #[serde(default, skip_serializing_if = "Option::is_none")]
        path: Option<String>,
        #[serde(default)]
        settings: BTreeMap<String, String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        timeout_ms: Option<u64>,
    },
}

fn default_runtime() -> String {
    "typescript".to_string()
}

/// One delivery channel entry in a device's messaging config.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct DeliveryChannel {
    pub id: String,
    pub name: String,
    #[serde(default = "default_true")]
    pub enabled: bool,
    #[serde(flatten)]
    pub kind: DeliveryChannelKind,
}

fn default_true() -> bool {
    true
}

impl DeliveryChannel {
    /// The canonical always-enabled ADI chat channel entry.
    #[must_use]
    pub fn built_in_adi() -> Self {
        Self {
            id: ADI_CHANNEL_ID.to_string(),
            name: "ADI Chat".to_string(),
            enabled: true,
            kind: DeliveryChannelKind::Adi,
        }
    }

    #[must_use]
    pub const fn is_adi(&self) -> bool {
        matches!(self.kind, DeliveryChannelKind::Adi)
    }
}

/// Per-device messaging settings persisted at `<config>/messaging/<device>.json`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct DeviceMessagingConfig {
    pub device: String,
    #[serde(default)]
    pub channels: Vec<DeliveryChannel>,
    #[serde(default)]
    pub updated_at: u64,
}

impl DeviceMessagingConfig {
    #[must_use]
    pub fn default_for(device: impl Into<String>) -> Self {
        Self {
            device: device.into(),
            channels: vec![DeliveryChannel::built_in_adi()],
            updated_at: 0,
        }
    }

    /// Normalize channels so that `adi` is ALWAYS present first with `enabled: true`, and no
    /// duplicate channel ids exist.
    pub fn normalize(&mut self) {
        let mut seen = BTreeSet::new();
        let mut extras = Vec::new();
        for mut ch in std::mem::take(&mut self.channels) {
            if ch.is_adi() || ch.id.eq_ignore_ascii_case(ADI_CHANNEL_ID) {
                continue;
            }
            let id = ch.id.trim().to_string();
            if id.is_empty() || !seen.insert(id.clone()) {
                continue;
            }
            ch.id = id;
            if ch.name.trim().is_empty() {
                ch.name.clone_from(&ch.id);
            }
            extras.push(ch);
        }
        let mut out = Vec::with_capacity(extras.len() + 1);
        out.push(DeliveryChannel::built_in_adi());
        out.extend(extras);
        self.channels = out;
    }

    /// Every enabled non-ADI channel on this device.
    pub fn enabled_external_channels(&self) -> impl Iterator<Item = &DeliveryChannel> {
        self.channels.iter().filter(|ch| ch.enabled && !ch.is_adi())
    }
}

/// Structured payload handed to every external delivery preset/script on stdin.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct OutboundPayload {
    pub escalation_id: Option<String>,
    pub chat_room_id: Option<String>,
    pub recipient: String,
    pub device: String,
    pub sender: String,
    pub title: String,
    pub text: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub criteria: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub context: Option<Value>,
    pub reply_cli: Option<String>,
    pub reply_url: Option<String>,
}

/// Catalog of built-in delivery presets.
#[must_use]
pub fn presets() -> Vec<Preset> {
    vec![
        Preset {
            id: "adi-channel".to_string(),
            label: "ADI Channel (Telegram / Slack)".to_string(),
            description: "Send through an existing linked ADI channel connection (adi-channelsd)."
                .to_string(),
            runtime: "typescript".to_string(),
            fields: vec![
                PresetField {
                    key: "connection_id".to_string(),
                    label: "Connection ID".to_string(),
                    hint: "Linked adi-channels connection id (from Channels settings)".to_string(),
                    default: String::new(),
                    required: true,
                },
                PresetField {
                    key: "thread".to_string(),
                    label: "Thread / Chat ID (optional)".to_string(),
                    hint: "Slack channel/thread or Telegram topic; optional for Telegram DMs"
                        .to_string(),
                    default: String::new(),
                    required: false,
                },
            ],
            code: PRESET_ADI_CHANNEL.to_string(),
        },
        Preset {
            id: "telegram-bot".to_string(),
            label: "Telegram Bot".to_string(),
            description: "Send via Telegram Bot API using a bot token env var and chat_id."
                .to_string(),
            runtime: "typescript".to_string(),
            fields: vec![
                PresetField {
                    key: "token_env".to_string(),
                    label: "Bot token env var".to_string(),
                    hint: "Environment variable or ADI secret name holding the bot token"
                        .to_string(),
                    default: "TELEGRAM_BOT_TOKEN".to_string(),
                    required: true,
                },
                PresetField {
                    key: "chat_id".to_string(),
                    label: "Chat ID".to_string(),
                    hint: "Target Telegram chat or user id".to_string(),
                    default: String::new(),
                    required: true,
                },
            ],
            code: PRESET_TELEGRAM_BOT.to_string(),
        },
        Preset {
            id: "slack-webhook".to_string(),
            label: "Slack Webhook".to_string(),
            description: "Post escalation messages to a Slack channel or DM via Incoming Webhook."
                .to_string(),
            runtime: "typescript".to_string(),
            fields: vec![PresetField {
                key: "webhook_url_env".to_string(),
                label: "Webhook URL env var".to_string(),
                hint: "Environment variable or ADI secret name holding the Slack webhook URL"
                    .to_string(),
                default: "SLACK_WEBHOOK_URL".to_string(),
                required: true,
            }],
            code: PRESET_SLACK_WEBHOOK.to_string(),
        },
        Preset {
            id: "webhook".to_string(),
            label: "Generic HTTP Webhook".to_string(),
            description: "POST the full escalation JSON payload to any HTTP endpoint.".to_string(),
            runtime: "typescript".to_string(),
            fields: vec![
                PresetField {
                    key: "url".to_string(),
                    label: "Webhook URL".to_string(),
                    hint: "Target HTTPS endpoint receiving the JSON POST".to_string(),
                    default: String::new(),
                    required: true,
                },
                PresetField {
                    key: "auth_header_env".to_string(),
                    label: "Authorization header env var (optional)".to_string(),
                    hint: "Optional env var holding an Authorization header value".to_string(),
                    default: String::new(),
                    required: false,
                },
            ],
            code: PRESET_WEBHOOK.to_string(),
        },
    ]
}

#[must_use]
pub fn preset_by_id(id: &str) -> Option<Preset> {
    presets().into_iter().find(|p| p.id == id)
}

const PRESET_ADI_CHANNEL: &str = r#"// Built-in preset: send via local adi-channelsd Hive service.
const raw = await new Response(Bun.stdin.stream()).text();
const payload = JSON.parse(raw || "{}");
const connection = (process.env.ADI_CONNECTION_ID ?? "").trim();
if (!connection) {
  console.error("ADI_CONNECTION_ID is required");
  process.exit(1);
}
const thread = (process.env.ADI_THREAD ?? "").trim() || undefined;
const domain = process.env.ADI_DOMAIN ?? "adi";
const hivePort = process.env.ADI_SUPERVISOR_PORT ?? "80";
const header = payload.title ? `[${payload.title}]\n` : "";
const text = `${header}${payload.text ?? ""}`.trim();
const res = await fetch(`http://127.0.0.1:${hivePort}/api/channels/send`, {
  method: "POST",
  headers: { "content-type": "application/json", host: `channels.${domain}` },
  body: JSON.stringify({ connection, thread, text }),
});
if (!res.ok) {
  console.error(`adi-channel send failed: ${res.status} ${await res.text()}`);
  process.exit(1);
}
"#;

const PRESET_TELEGRAM_BOT: &str = r#"// Built-in preset: send via Telegram Bot API.
const raw = await new Response(Bun.stdin.stream()).text();
const payload = JSON.parse(raw || "{}");
const tokenEnv = (process.env.ADI_TOKEN_ENV ?? "TELEGRAM_BOT_TOKEN").trim();
const token = process.env[tokenEnv];
const chatId = (process.env.ADI_CHAT_ID ?? "").trim();
if (!token || !chatId) {
  console.error(`Missing ${tokenEnv} or ADI_CHAT_ID`);
  process.exit(1);
}
const lines = [
  payload.title ? `[${payload.title}]` : null,
  payload.text ?? "",
  payload.escalation_id ? `\nEscalation: ${payload.escalation_id}` : null,
].filter(Boolean);
const res = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ chat_id: chatId, text: lines.join("\n") }),
});
if (!res.ok) {
  console.error(`Telegram sendMessage failed: ${res.status} ${await res.text()}`);
  process.exit(1);
}
"#;

const PRESET_SLACK_WEBHOOK: &str = r#"// Built-in preset: post to a Slack Incoming Webhook.
const raw = await new Response(Bun.stdin.stream()).text();
const payload = JSON.parse(raw || "{}");
const urlEnv = (process.env.ADI_WEBHOOK_URL_ENV ?? "SLACK_WEBHOOK_URL").trim();
const url = process.env[urlEnv];
if (!url) {
  console.error(`Missing ${urlEnv}`);
  process.exit(1);
}
const text = payload.title ? `*${payload.title}*\n${payload.text ?? ""}` : (payload.text ?? "");
const res = await fetch(url, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ text }),
});
if (!res.ok) {
  console.error(`Slack webhook failed: ${res.status} ${await res.text()}`);
  process.exit(1);
}
"#;

const PRESET_WEBHOOK: &str = r#"// Built-in preset: generic JSON HTTP webhook.
const raw = await new Response(Bun.stdin.stream()).text();
const url = (process.env.ADI_URL ?? "").trim();
if (!url) {
  console.error("ADI_URL is required");
  process.exit(1);
}
const headers: Record<string, string> = { "content-type": "application/json" };
const authEnv = (process.env.ADI_AUTH_HEADER_ENV ?? "").trim();
if (authEnv && process.env[authEnv]) {
  headers["authorization"] = process.env[authEnv]!;
}
const res = await fetch(url, { method: "POST", headers, body: raw || "{}" });
if (!res.ok) {
  console.error(`Webhook POST failed: ${res.status} ${await res.text()}`);
  process.exit(1);
}
"#;

fn valid_device_scope(device: &str) -> bool {
    let d = device.trim();
    !d.is_empty()
        && d.len() <= 64
        && d.bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-' | b'_'))
}

fn device_config_path(config: &Config, device: &str) -> Result<PathBuf> {
    let scope = device.trim();
    if !valid_device_scope(scope) {
        return Err(Error::Invalid(format!("invalid device scope `{device}`")));
    }
    Ok(config
        .module(MESSAGING_MODULE)
        .dir()
        .join(format!("{scope}.json")))
}

/// Load a device's messaging config, always guaranteeing the built-in `adi` channel is enabled.
pub fn load_device_config(config: &Config, device: &str) -> Result<DeviceMessagingConfig> {
    let path = device_config_path(config, device)?;
    let mut cfg = match std::fs::read_to_string(&path) {
        Ok(raw) => serde_json::from_str::<DeviceMessagingConfig>(&raw)
            .with_context(|| format!("parsing {}", path.display()))?,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            DeviceMessagingConfig::default_for(device.trim())
        }
        Err(e) => return Err(Error::Io(e)),
    };
    cfg.device = device.trim().to_string();
    cfg.normalize();
    Ok(cfg)
}

/// Atomically persist a device's messaging config (preserving the `adi`-always-enabled invariant).
pub fn save_device_config(
    config: &Config,
    mut cfg: DeviceMessagingConfig,
) -> Result<DeviceMessagingConfig> {
    let path = device_config_path(config, &cfg.device)?;
    cfg.device = cfg.device.trim().to_string();
    cfg.normalize();
    cfg.updated_at = now_ms();

    // Validate presets and scripts before saving so bad configs fail early.
    for ch in &cfg.channels {
        match &ch.kind {
            DeliveryChannelKind::Adi => {}
            DeliveryChannelKind::Preset { preset_id, .. } => {
                if preset_by_id(preset_id).is_none() {
                    return Err(Error::Invalid(format!(
                        "channel `{}` references unknown preset `{preset_id}`",
                        ch.id
                    )));
                }
            }
            DeliveryChannelKind::Script {
                runtime,
                code,
                path: script_path,
                ..
            } => {
                if !matches!(runtime.as_str(), "typescript" | "ts" | "sh") {
                    return Err(Error::Invalid(format!(
                        "channel `{}` has unsupported runtime `{runtime}` (expected `typescript` or `sh`)",
                        ch.id
                    )));
                }
                let has_code = code.as_deref().is_some_and(|c| !c.trim().is_empty());
                let has_path = script_path.as_deref().is_some_and(|p| !p.trim().is_empty());
                if !has_code && !has_path {
                    return Err(Error::Invalid(format!(
                        "script channel `{}` must provide either `code` or `path`",
                        ch.id
                    )));
                }
            }
        }
    }

    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let tmp = path.with_extension(format!("json.tmp.{}", now_ms()));
    let body = serde_json::to_string_pretty(&cfg).context("serializing messaging config")?;
    std::fs::write(&tmp, body)?;
    std::fs::rename(&tmp, &path)?;
    Ok(cfg)
}

/// List all known devices (always includes `"local"`, plus any configured device files and
/// profiles in `user-profiles/`).
#[must_use]
pub fn list_devices(config: &Config) -> Vec<String> {
    let mut devices = BTreeSet::new();
    devices.insert(LOCAL_DEVICE.to_string());

    if let Ok(entries) = std::fs::read_dir(config.module(MESSAGING_MODULE).dir()) {
        for entry in entries.flatten() {
            let path = entry.path();
            if path.extension().and_then(|e| e.to_str()) == Some("json")
                && let Some(stem) = path.file_stem().and_then(|s| s.to_str())
                && valid_device_scope(stem)
            {
                devices.insert(stem.to_string());
            }
        }
    }
    for profile in read_user_profiles(config) {
        if valid_device_scope(&profile.id) {
            devices.insert(profile.id);
        }
    }
    devices.into_iter().collect()
}

/// Resolved target info for a human recipient (e.g. `"Ihor"`, `"local"`, `"igors-macbook-pro"`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ResolvedRecipient {
    /// Device scopes to deliver to (each has its own `DeviceMessagingConfig`).
    pub devices: Vec<String>,
    /// Primary user id for ADI custom-chat participants (`None` for local machine owner when
    /// `local` is the sole user, or fleet petname for a paired user).
    pub participant_id: String,
    /// Human display label for ADI chat participants.
    pub label: String,
}

#[derive(Debug, Deserialize)]
struct StoredUserProfile {
    #[serde(default)]
    id: String,
    #[serde(default)]
    username: Option<String>,
    #[serde(default)]
    display_name: Option<String>,
}

fn read_user_profiles(config: &Config) -> Vec<StoredUserProfile> {
    let dir = config.module("user-profiles").dir().to_path_buf();
    let Ok(entries) = std::fs::read_dir(dir) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for entry in entries.flatten() {
        let path = entry.path();
        if path.extension().and_then(|e| e.to_str()) != Some("json") {
            continue;
        }
        let Ok(raw) = std::fs::read_to_string(&path) else {
            continue;
        };
        if let Ok(mut profile) = serde_json::from_str::<StoredUserProfile>(&raw) {
            if profile.id.trim().is_empty()
                && let Some(stem) = path.file_stem().and_then(|s| s.to_str())
            {
                profile.id = stem.to_string();
            }
            out.push(profile);
        }
    }
    out
}

/// Resolve a recipient string (`"Ihor"`, `"@ihor"`, `"igors-macbook-pro"`, `"local"`) to target
/// device scope(s) and display identity.
#[must_use]
pub fn resolve_recipient(config: &Config, raw: &str) -> ResolvedRecipient {
    let trimmed = raw.trim();
    let normalized = trimmed.trim_start_matches('@');
    let mut matched_devices = BTreeSet::new();
    let mut label = normalized.to_string();
    let mut participant_id = LOCAL_DEVICE.to_string();

    if normalized.eq_ignore_ascii_case(LOCAL_DEVICE) {
        matched_devices.insert(LOCAL_DEVICE.to_string());
    }

    for profile in read_user_profiles(config) {
        let id_match = profile.id.eq_ignore_ascii_case(normalized);
        let user_match = profile
            .username
            .as_deref()
            .is_some_and(|u| u.trim_start_matches('@').eq_ignore_ascii_case(normalized));
        let display_match = profile
            .display_name
            .as_deref()
            .is_some_and(|d| d.eq_ignore_ascii_case(normalized));
        if id_match || user_match || display_match {
            if valid_device_scope(&profile.id) {
                matched_devices.insert(profile.id.clone());
                participant_id.clone_from(&profile.id);
            }
            if let Some(dn) = profile
                .display_name
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                label = dn.to_string();
            }
        }
    }

    // If a messaging config file exists directly under that device name, include it too.
    if valid_device_scope(normalized) {
        let direct_path = config
            .module(MESSAGING_MODULE)
            .dir()
            .join(format!("{normalized}.json"));
        if direct_path.is_file() {
            matched_devices.insert(normalized.to_string());
            participant_id = normalized.to_string();
        }
    }

    if matched_devices.is_empty() {
        matched_devices.insert(LOCAL_DEVICE.to_string());
    }

    ResolvedRecipient {
        devices: matched_devices.into_iter().collect(),
        participant_id,
        label,
    }
}

/// Deliver an outbound message to every enabled external channel on each resolved device.
///
/// The built-in `adi` channel is always recorded first as `ok: true` (the caller has already
/// persisted the message to the ADI chat room). External presets/scripts are best-effort: failures
/// are returned in [`DeliveryAttempt`] rather than aborting the escalation.
#[must_use]
pub fn deliver_outbound(
    config: &Config,
    devices: &[String],
    payload: &OutboundPayload,
) -> Vec<DeliveryAttempt> {
    let mut attempts = Vec::new();
    for device in devices {
        // ADI chat is ALWAYS enabled and already persisted as the canonical message.
        attempts.push(DeliveryAttempt {
            device: device.clone(),
            channel_id: ADI_CHANNEL_ID.to_string(),
            channel_kind: "adi".to_string(),
            ok: true,
            error: None,
            at: now_ms(),
        });

        let cfg = match load_device_config(config, device) {
            Ok(c) => c,
            Err(e) => {
                attempts.push(DeliveryAttempt {
                    device: device.clone(),
                    channel_id: "_config".to_string(),
                    channel_kind: "config".to_string(),
                    ok: false,
                    error: Some(e.to_string()),
                    at: now_ms(),
                });
                continue;
            }
        };

        for channel in cfg.enabled_external_channels() {
            let mut device_payload = payload.clone();
            device_payload.device.clone_from(device);
            attempts.push(deliver_channel(config, device, channel, &device_payload));
        }
    }
    attempts
}

/// Execute one external channel (preset or custom script) and capture its result.
#[must_use]
pub fn deliver_channel(
    config: &Config,
    device: &str,
    channel: &DeliveryChannel,
    payload: &OutboundPayload,
) -> DeliveryAttempt {
    let at = now_ms();
    match &channel.kind {
        DeliveryChannelKind::Adi => DeliveryAttempt {
            device: device.to_string(),
            channel_id: channel.id.clone(),
            channel_kind: "adi".to_string(),
            ok: true,
            error: None,
            at,
        },
        DeliveryChannelKind::Preset {
            preset_id,
            settings,
        } => {
            let Some(preset) = preset_by_id(preset_id) else {
                return DeliveryAttempt {
                    device: device.to_string(),
                    channel_id: channel.id.clone(),
                    channel_kind: format!("preset:{preset_id}"),
                    ok: false,
                    error: Some(format!("unknown preset `{preset_id}`")),
                    at,
                };
            };
            let mut merged = BTreeMap::new();
            for field in &preset.fields {
                if !field.default.is_empty() {
                    merged.insert(field.key.clone(), field.default.clone());
                }
            }
            for (k, v) in settings {
                merged.insert(k.clone(), v.clone());
            }
            let res = run_script(
                config,
                &preset.runtime,
                Some(&preset.code),
                None,
                &merged,
                payload,
                Duration::from_millis(DEFAULT_SCRIPT_TIMEOUT_MS),
            );
            DeliveryAttempt {
                device: device.to_string(),
                channel_id: channel.id.clone(),
                channel_kind: format!("preset:{preset_id}"),
                ok: res.is_ok(),
                error: res.err(),
                at: now_ms(),
            }
        }
        DeliveryChannelKind::Script {
            runtime,
            code,
            path,
            settings,
            timeout_ms,
        } => {
            let timeout = Duration::from_millis(
                timeout_ms
                    .unwrap_or(DEFAULT_SCRIPT_TIMEOUT_MS)
                    .clamp(1_000, MAX_SCRIPT_TIMEOUT_MS),
            );
            let res = run_script(
                config,
                runtime,
                code.as_deref(),
                path.as_deref(),
                settings,
                payload,
                timeout,
            );
            DeliveryAttempt {
                device: device.to_string(),
                channel_id: channel.id.clone(),
                channel_kind: format!("script:{runtime}"),
                ok: res.is_ok(),
                error: res.err(),
                at: now_ms(),
            }
        }
    }
}

#[allow(clippy::too_many_lines)]
fn run_script(
    config: &Config,
    runtime: &str,
    code: Option<&str>,
    path: Option<&str>,
    settings: &BTreeMap<String, String>,
    payload: &OutboundPayload,
    timeout: Duration,
) -> std::result::Result<(), String> {
    let payload_json = serde_json::to_string(payload).map_err(|e| e.to_string())?;
    let mut temp_file: Option<PathBuf> = None;

    let script_path = if let Some(body) = code.filter(|s| !s.trim().is_empty()) {
        let ext = if runtime == "sh" { "sh" } else { "ts" };
        let tmp = std::env::temp_dir().join(format!(
            "adi-delivery-{}-{}.{ext}",
            std::process::id(),
            now_ms()
        ));
        std::fs::write(&tmp, body).map_err(|e| format!("writing temp delivery script: {e}"))?;
        temp_file = Some(tmp.clone());
        tmp
    } else if let Some(rel_or_abs) = path.filter(|s| !s.trim().is_empty()) {
        let p = Path::new(rel_or_abs);
        if p.is_absolute() {
            p.to_path_buf()
        } else {
            config.root().join(p)
        }
    } else {
        return Err("delivery script has neither `code` nor `path`".to_string());
    };

    let mut cmd = match runtime {
        "sh" => {
            let mut c = Command::new("/bin/sh");
            c.arg(&script_path);
            c
        }
        "typescript" | "ts" => {
            let mut c = Command::new("bun");
            c.arg("run").arg(&script_path);
            c
        }
        other => {
            cleanup_temp(temp_file.as_deref());
            return Err(format!("unsupported delivery script runtime `{other}`"));
        }
    };

    cmd.env("PATH", adi_config::augmented_path())
        .env("ADI_RECIPIENT", &payload.recipient)
        .env("ADI_DEVICE", &payload.device)
        .env("ADI_SENDER", &payload.sender)
        .env("ADI_TITLE", &payload.title)
        .env("ADI_MESSAGE", &payload.text)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    if let Some(esc_id) = &payload.escalation_id {
        cmd.env("ADI_ESCALATION_ID", esc_id);
    }
    if let Some(room_id) = &payload.chat_room_id {
        cmd.env("ADI_CHAT_ROOM_ID", room_id);
    }
    if let Some(reply_cli) = &payload.reply_cli {
        cmd.env("ADI_REPLY_CLI", reply_cli);
    }
    if let Some(reply_url) = &payload.reply_url {
        cmd.env("ADI_REPLY_URL", reply_url);
    }
    for (k, v) in settings {
        let key = k
            .trim()
            .chars()
            .map(|c| {
                if c.is_ascii_alphanumeric() {
                    c.to_ascii_uppercase()
                } else {
                    '_'
                }
            })
            .collect::<String>();
        if !key.is_empty() {
            cmd.env(format!("ADI_{key}"), v);
        }
    }

    let mut child = match cmd.spawn() {
        Ok(c) => c,
        Err(e) => {
            cleanup_temp(temp_file.as_deref());
            return Err(format!("spawning delivery script: {e}"));
        }
    };

    if let Some(mut stdin) = child.stdin.take() {
        let _ = stdin.write_all(payload_json.as_bytes());
    }

    let deadline = Instant::now() + timeout;
    let status = loop {
        match child.try_wait() {
            Ok(Some(st)) => break Ok(st),
            Ok(None) => {
                if Instant::now() >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    break Err(format!(
                        "delivery script timed out after {}ms",
                        timeout.as_millis()
                    ));
                }
                std::thread::sleep(Duration::from_millis(25));
            }
            Err(e) => break Err(format!("waiting for delivery script: {e}")),
        }
    };

    let result = match status {
        Ok(st) if st.success() => Ok(()),
        Ok(st) => {
            let mut stderr = String::new();
            if let Some(mut pipe) = child.stderr.take() {
                let mut buf = vec![0u8; MAX_OUTPUT_BYTES];
                let n = pipe.read(&mut buf).unwrap_or(0);
                stderr = String::from_utf8_lossy(&buf[..n]).trim().to_string();
            }
            let detail = if stderr.is_empty() {
                format!("exit status {st}")
            } else {
                format!("exit status {st}: {stderr}")
            };
            Err(detail)
        }
        Err(e) => Err(e),
    };

    cleanup_temp(temp_file.as_deref());
    result
}

fn cleanup_temp(path: Option<&Path>) {
    if let Some(p) = path {
        let _ = std::fs::remove_file(p);
    }
}

/// Build an outbound payload with standard reply pointers for an escalation or standalone message.
#[must_use]
#[allow(clippy::too_many_arguments)]
pub fn build_payload(
    escalation_id: Option<&str>,
    chat_room_id: Option<&str>,
    recipient: &str,
    device: &str,
    sender: &str,
    title: &str,
    text: &str,
    criteria: Option<&str>,
    context: Option<&Value>,
) -> OutboundPayload {
    let domain = std::env::var("ADI_DOMAIN").unwrap_or_else(|_| "adi".to_string());
    let (reply_cli, reply_url) = match escalation_id {
        Some(id) => (
            Some(format!(
                "adi-mono escalations reply {id} --from {recipient} --text \"<answer>\""
            )),
            Some(format!("https://app.{domain}/api/escalations/reply")),
        ),
        None => (None, None),
    };
    OutboundPayload {
        escalation_id: escalation_id.map(ToString::to_string),
        chat_room_id: chat_room_id.map(ToString::to_string),
        recipient: recipient.to_string(),
        device: device.to_string(),
        sender: sender.to_string(),
        title: title.to_string(),
        text: text.to_string(),
        criteria: criteria.map(ToString::to_string),
        context: context.cloned(),
        reply_cli,
        reply_url,
    }
}

/// Build a test payload for verifying a device delivery channel from Settings / CLI.
#[must_use]
pub fn test_payload(device: &str) -> OutboundPayload {
    OutboundPayload {
        escalation_id: None,
        chat_room_id: None,
        recipient: device.to_string(),
        device: device.to_string(),
        sender: "adi-platform".to_string(),
        title: "ADI Escalation Channel Test".to_string(),
        text: "Test delivery from ADI per-device messaging settings.".to_string(),
        criteria: None,
        context: Some(json!({ "test": true })),
        reply_cli: None,
        reply_url: None,
    }
}
