//! `/api/voice` — dictation (audio in, words back) and real-time voice **agents**.
//!
//! Two different things reached through one button. Dictation records a clip and this module
//! transcribes it. The voice agents (`realtime_session`) are spoken conversations: the panel opens
//! a WebRTC call straight to OpenAI's Realtime API or Gemini's Live Interactions API, and this
//! module's part is only to mint the short-lived credential that call rides on — configured with
//! the chat's context and a `commit_reply` tool, so the finished message comes back to the panel
//! to be sent. The account key stays here either way; what the browser is handed is ephemeral.
//!
//! **Why the server is in this at all.** The browser can recognise speech by itself, and for the
//! `browser` engine it does — nothing here runs. The rest are HTTP services behind an API key,
//! and a key that reached the page would be a key handed to every script on it. So the panel
//! uploads the clip and this module holds the credential, which also means the four providers'
//! disagreements are settled once, here, instead of in wasm:
//!
//! - <https://platform.openai.com/docs/api-reference/audio/createTranscription>
//! - <https://console.groq.com/docs/speech-to-text>
//! - <https://elevenlabs.io/docs/api-reference/speech-to-text/convert>
//! - <https://developers.deepgram.com/reference/listen-file>
//!
//! Three of them take `multipart/form-data` and name the model field differently; Deepgram takes
//! the audio bytes raw and asks for the model in the query string. All four bury the text at a
//! different depth of the response JSON.
//!
//! The audio arrives as a raw body rather than a form, because the panel already has the bytes
//! and a `Content-Type` from `MediaRecorder` and has nothing to add to them.

use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use adi_secrets::Secrets;
use serde_json::Value;
use sha2::{Digest, Sha256};

use crate::types::{
    RealtimeSessionDto, RealtimeSessionRequest, Transcript, VoiceAgentDto, VoiceEngineDto,
    VoiceState,
};

use super::response::{Response, error, ok_json, parse_body};

/// Long enough for a minute of speech over a slow uplink, short enough that a wedged provider
/// frees the blocking-pool thread it is sitting on. Dictation is interactive: a caller who has
/// waited this long has already given up and pressed the button again.
const TRANSCRIBE_TIMEOUT: Duration = Duration::from_secs(60);

/// Refuse a clip bigger than this before spending a request on it. Roughly ten minutes of Opus —
/// far past a dictated message, and well under the 25 MiB the strictest provider here accepts, so
/// the rejection comes from us with a readable reason rather than from them with a 413.
const MAX_CLIP: usize = 8 << 20;

/// How a provider wants the audio handed to it.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Wire {
    /// `multipart/form-data`, audio under `file`, model under the named field.
    Multipart { model_field: &'static str },
    /// The bytes as the whole body, model in the query string.
    Raw,
}

/// One speech-to-text service: everything that differs between them, in one place.
struct Engine {
    id: &'static str,
    label: &'static str,
    /// Tried in order; the first that resolves wins. Both a stored secret and a plain environment
    /// variable count, so a key already exported for the agent loop works here without being
    /// entered twice.
    key_names: &'static [&'static str],
    url: &'static str,
    model: &'static str,
    wire: Wire,
    /// Builds the auth header. A pair rather than a bearer string because `ElevenLabs` uses its own
    /// header name and Deepgram its own scheme.
    auth: fn(&str) -> (String, String),
    /// Where the text sits in the response. Walked key by key; the first path that resolves to a
    /// string wins, so a provider that renamed a field stays readable across the rename.
    text_paths: &'static [&'static [&'static str]],
}

fn bearer(key: &str) -> (String, String) {
    ("authorization".into(), format!("Bearer {key}"))
}

/// Every engine the server can call. `browser` is deliberately absent: it never reaches here.
const ENGINES: &[Engine] = &[
    Engine {
        id: "openai",
        label: "OpenAI",
        key_names: &["OPENAI_API_KEY"],
        url: "https://api.openai.com/v1/audio/transcriptions",
        model: "gpt-4o-transcribe",
        wire: Wire::Multipart {
            model_field: "model",
        },
        auth: bearer,
        text_paths: &[&["text"]],
    },
    Engine {
        id: "groq",
        label: "Groq",
        key_names: &["GROQ_API_KEY"],
        url: "https://api.groq.com/openai/v1/audio/transcriptions",
        model: "whisper-large-v3-turbo",
        wire: Wire::Multipart {
            model_field: "model",
        },
        auth: bearer,
        text_paths: &[&["text"]],
    },
    Engine {
        id: "elevenlabs",
        label: "ElevenLabs",
        key_names: &["ELEVENLABS_API_KEY", "ELEVEN_API_KEY"],
        url: "https://api.elevenlabs.io/v1/speech-to-text",
        model: "scribe_v1",
        // The one that names the model `model_id` rather than `model`; sending `model` is not an
        // error there, it is simply ignored, and the request fails as if none was given.
        wire: Wire::Multipart {
            model_field: "model_id",
        },
        auth: |key| ("xi-api-key".into(), key.to_string()),
        text_paths: &[&["text"]],
    },
    Engine {
        id: "deepgram",
        label: "Deepgram",
        key_names: &["DEEPGRAM_API_KEY"],
        url: "https://api.deepgram.com/v1/listen",
        model: "nova-3",
        wire: Wire::Raw,
        auth: |key| ("authorization".into(), format!("Token {key}")),
        text_paths: &[&[
            "results",
            "channels",
            "0",
            "alternatives",
            "0",
            "transcript",
        ]],
    },
];

/// The id the panel sends for "recognise it yourself".
pub const BROWSER_ENGINE: &str = "browser";

/// A key for a provider, from the secret store first and the process environment second.
///
/// Reading the environment matters on this machine specifically: the agent loop takes provider
/// keys from env vars, so the common case is that a key is already exported and voice should just
/// work rather than demand the same value be stored again.
fn resolve_key_names(store: &Secrets, key_names: &[&str]) -> Option<String> {
    for name in key_names {
        if let Ok(Some(value)) = store.reveal(None, name)
            && !value.trim().is_empty()
        {
            return Some(value);
        }
        if let Ok(value) = std::env::var(name)
            && !value.trim().is_empty()
        {
            return Some(value);
        }
    }
    None
}

fn resolve_key(store: &Secrets, engine: &Engine) -> Option<String> {
    resolve_key_names(store, engine.key_names)
}

/// Real-time voice agent provider ids.
pub const OPENAI_LIVE_PROVIDER: &str = "openai";
pub const GEMINI_LIVE_PROVIDER: &str = "gemini";
pub const GEMINI_DUPLEX_PROVIDER: &str = "gemini-duplex";
pub const ELEVENLABS_LIVE_PROVIDER: &str = "elevenlabs";
pub const XAI_LIVE_PROVIDER: &str = "xai";
pub const DEEPGRAM_LIVE_PROVIDER: &str = "deepgram";
pub const ULTRAVOX_LIVE_PROVIDER: &str = "ultravox";

const TRANSPORT_WEBRTC: &str = "webrtc";
const TRANSPORT_WEBSOCKET: &str = "websocket";

/// One real-time voice agent provider.
struct AgentProvider {
    id: &'static str,
    label: &'static str,
    /// Tried in order; the first that resolves wins.
    key_names: &'static [&'static str],
    model: &'static str,
}

/// The Realtime model OpenAI Live talks through.
const OPENAI_AGENT_MODEL: &str = "gpt-realtime";
const OPENAI_AGENT_VOICE: &str = "marin";
const OPENAI_CLIENT_SECRETS_URL: &str = "https://api.openai.com/v1/realtime/client_secrets";
const OPENAI_WEBRTC_URL: &str = "https://api.openai.com/v1/realtime/calls";

/// Gemini Live models on the Live Interactions WebRTC API.
const GEMINI_AGENT_MODEL: &str = "gemini-live-1";
const GEMINI_DUPLEX_MODEL: &str = "gemini-live-duplex-1";
const GEMINI_INTERACTIONS_URL: &str =
    "https://generativelanguage.googleapis.com/v1beta/interactions";

/// ElevenLabs Conversational AI (Agents) endpoints.
const ELEVENLABS_AGENT_MODEL: &str = "convai";
const ELEVENLABS_AGENT_NAME: &str = "ADI Voice Agent";
const ELEVENLABS_AGENT_ID_NAMES: &[&str] =
    &["VOICE_AGENT_ELEVENLABS_AGENT_ID", "ELEVENLABS_AGENT_ID"];
const ELEVENLABS_AGENTS_URL: &str = "https://api.elevenlabs.io/v1/convai/agents";
const ELEVENLABS_AGENT_CREATE_URL: &str = "https://api.elevenlabs.io/v1/convai/agents/create";
const ELEVENLABS_TOOLS_URL: &str = "https://api.elevenlabs.io/v1/convai/tools";
const ELEVENLABS_SIGNED_URL: &str =
    "https://api.elevenlabs.io/v1/convai/conversation/get-signed-url";

/// xAI Grok Voice Agent API endpoints (OpenAI-compatible Realtime over WebSocket).
const XAI_AGENT_MODEL: &str = "grok-voice-latest";
const XAI_AGENT_VOICE: &str = "Ara";
const XAI_CLIENT_SECRETS_URL: &str = "https://api.x.ai/v1/realtime/client_secrets";
const XAI_WS_URL: &str = "wss://api.x.ai/v1/realtime";

/// Deepgram Voice Agent API endpoints (Nova-3 STT + Aura-2 TTS + managed LLM over WebSocket).
const DEEPGRAM_AGENT_MODEL: &str = "nova-3 + aura-2";
const DEEPGRAM_GRANT_URL: &str = "https://api.deepgram.com/v1/auth/grant";
const DEEPGRAM_WS_URL: &str = "wss://agent.deepgram.com/v1/agent/converse";

/// Ultravox Live API endpoint (ad-hoc WebSocket call returning a single-use `joinUrl`).
const ULTRAVOX_AGENT_MODEL: &str = "ultravox-v0.7";
const ULTRAVOX_AGENT_VOICE: &str = "Mark";
const ULTRAVOX_CALLS_URL: &str = "https://api.ultravox.ai/api/calls";

/// Every real-time voice agent provider the server can mint a session for.
///
/// OpenAI Live uses its own dedicated `VOICE_AGENT_OPENAI_API_KEY` secret (distinct from dictation's
/// `OPENAI_API_KEY`, so the operator can rotate or revoke it independently). Other providers check
/// their dedicated `VOICE_AGENT_<PROVIDER>_API_KEY` first and fall back to the standard provider
/// key so existing setups work out of the box.
const AGENT_PROVIDERS: &[AgentProvider] = &[
    AgentProvider {
        id: OPENAI_LIVE_PROVIDER,
        label: "OpenAI Live",
        key_names: &["VOICE_AGENT_OPENAI_API_KEY"],
        model: OPENAI_AGENT_MODEL,
    },
    AgentProvider {
        id: GEMINI_LIVE_PROVIDER,
        label: "Gemini Live",
        key_names: &["VOICE_AGENT_GEMINI_API_KEY", "GEMINI_API_KEY"],
        model: GEMINI_AGENT_MODEL,
    },
    AgentProvider {
        id: GEMINI_DUPLEX_PROVIDER,
        label: "Gemini Live Duplex",
        key_names: &["VOICE_AGENT_GEMINI_API_KEY", "GEMINI_API_KEY"],
        model: GEMINI_DUPLEX_MODEL,
    },
    AgentProvider {
        id: ELEVENLABS_LIVE_PROVIDER,
        label: "ElevenLabs Live",
        key_names: &[
            "VOICE_AGENT_ELEVENLABS_API_KEY",
            "ELEVENLABS_API_KEY",
            "ELEVEN_API_KEY",
        ],
        model: ELEVENLABS_AGENT_MODEL,
    },
    AgentProvider {
        id: XAI_LIVE_PROVIDER,
        label: "xAI Grok Voice",
        key_names: &["VOICE_AGENT_XAI_API_KEY", "XAI_API_KEY"],
        model: XAI_AGENT_MODEL,
    },
    AgentProvider {
        id: DEEPGRAM_LIVE_PROVIDER,
        label: "Deepgram Voice",
        key_names: &["VOICE_AGENT_DEEPGRAM_API_KEY", "DEEPGRAM_API_KEY"],
        model: DEEPGRAM_AGENT_MODEL,
    },
    AgentProvider {
        id: ULTRAVOX_LIVE_PROVIDER,
        label: "Ultravox Live",
        key_names: &["VOICE_AGENT_ULTRAVOX_API_KEY", "ULTRAVOX_API_KEY"],
        model: ULTRAVOX_AGENT_MODEL,
    },
];

/// In-process cache of auto-provisioned ElevenLabs agent ids, keyed by SHA-256 of the API key so
/// repeated calls reuse one `"ADI Voice Agent"` instead of creating duplicates.
fn elevenlabs_agent_cache() -> &'static Mutex<HashMap<String, String>> {
    static CACHE: OnceLock<Mutex<HashMap<String, String>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

fn key_fingerprint(key: &str) -> String {
    let digest = Sha256::digest(key.as_bytes());
    let mut hex = String::with_capacity(16);
    for byte in &digest[..8] {
        use std::fmt::Write as _;
        let _ = write!(&mut hex, "{byte:02x}");
    }
    hex
}

fn percent_encode_query(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for byte in value.bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.' | b'~') {
            out.push(char::from(byte));
        } else {
            use std::fmt::Write as _;
            let _ = write!(&mut out, "%{byte:02X}");
        }
    }
    out
}

/// Long enough for a provider to mint a key over a slow link, short enough that a wedged provider
/// frees the blocking-pool thread. The browser is holding a pressed button on the other end of this.
const MINT_TIMEOUT: Duration = Duration::from_secs(20);

fn resolve_agent_key(store: &Secrets, provider: &AgentProvider) -> Option<String> {
    resolve_key_names(store, provider.key_names)
}

fn missing_agent_key_hint(provider: &AgentProvider) -> String {
    match provider.key_names {
        [first, second, ..] => format!("set {first} (or {second}) to talk with {}", provider.label),
        [first] => format!("set {first} to talk with {}", provider.label),
        [] => format!("configure a key to talk with {}", provider.label),
    }
}

/// The voice agent's standing instructions, with whatever context the panel sent folded in.
fn agent_instructions(req: &RealtimeSessionRequest) -> String {
    let mut s = String::from(
        "You are a voice assistant the operator is talking to while they look at a chat. Help them with THIS conversation, out loud: answer their questions about it, tell them what the latest messages say, summarize what happened, explain or translate — from the transcript below. Keep your answers short and spoken, the way you would say them, not written out. ",
    );
    if let Some(name) = req
        .agent
        .as_deref()
        .map(str::trim)
        .filter(|n| !n.is_empty())
    {
        s.push_str(&format!(
            "The chat is with an assistant called \"{name}\". "
        ));
    }
    s.push_str(
        "Send a message only when the operator clearly asks you to (for example 'reply …', 'tell them …', 'send …', 'answer that'). When they do, compose the exact message and call the `commit_reply` function with it to send it — no need to ask again or read it all back first. If they are only asking you about the chat, just answer them and do not send anything. Speak the operator's own language.",
    );
    if let Some(ctx) = req
        .context
        .as_deref()
        .map(str::trim)
        .filter(|c| !c.is_empty())
    {
        s.push_str("\n\nThe conversation so far, oldest first and the latest message last:\n");
        s.push_str(ctx);
    }
    s
}

fn openai_session_body(req: &RealtimeSessionRequest) -> Value {
    // The one tool the agent has: the bridge back to the panel. The model calls it with the
    // finished text, the browser reads that off the data channel and sends it to the chat.
    serde_json::json!({
        "session": {
            "type": "realtime",
            "model": OPENAI_AGENT_MODEL,
            "instructions": agent_instructions(req),
            "audio": { "output": { "voice": OPENAI_AGENT_VOICE } },
            "tools": [{
                "type": "function",
                "name": "commit_reply",
                "description": "Send the finished message to the chat. Call this once the \
                                message is settled; its text is sent verbatim.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "text": {
                            "type": "string",
                            "description": "The exact message text to send."
                        }
                    },
                    "required": ["text"],
                    "additionalProperties": false
                }
            }],
            "tool_choice": "auto"
        }
    })
}

fn gemini_interaction_body(
    req: &RealtimeSessionRequest,
    model: &str,
    thinking_level: &str,
) -> Value {
    // Live Interactions API requires `store: false`. Omitting `speech_config` uses the default
    // voice (`Fola`) without pinning a single language.
    serde_json::json!({
        "model": model,
        "store": false,
        "system_instruction": agent_instructions(req),
        "generation_config": {
            "thinking_level": thinking_level
        },
        "tools": [{
            "type": "function",
            "name": "commit_reply",
            "description": "Send the finished message to the chat. Call this once the \
                            message is settled; its text is sent verbatim.",
            "parameters": {
                "type": "object",
                "properties": {
                    "text": {
                        "type": "string",
                        "description": "The exact message text to send."
                    }
                },
                "required": ["text"]
            }
        }]
    })
}

fn xai_initial_events(req: &RealtimeSessionRequest) -> Vec<Value> {
    vec![
        serde_json::json!({
            "type": "session.update",
            "session": {
                "voice": XAI_AGENT_VOICE,
                "instructions": agent_instructions(req),
                "turn_detection": { "type": "server_vad" },
                "audio": {
                    "input": { "format": { "type": "audio/pcm", "rate": 24000 } },
                    "output": { "format": { "type": "audio/pcm", "rate": 24000 } }
                },
                "tools": [
                    {
                        "type": "function",
                        "name": "commit_reply",
                        "description": "Send the finished message to the chat. Call this once the \
                                        message is settled; its text is sent verbatim.",
                        "parameters": {
                            "type": "object",
                            "properties": {
                                "text": {
                                    "type": "string",
                                    "description": "The exact message text to send."
                                }
                            },
                            "required": ["text"]
                        }
                    },
                    { "type": "web_search" }
                ]
            }
        }),
        serde_json::json!({ "type": "response.create" }),
    ]
}

fn deepgram_settings_event(req: &RealtimeSessionRequest) -> Value {
    serde_json::json!({
        "type": "Settings",
        "audio": {
            "input": { "encoding": "linear16", "sample_rate": 16000 },
            "output": { "encoding": "linear16", "sample_rate": 24000, "container": "none" }
        },
        "agent": {
            "listen": { "provider": { "type": "deepgram", "model": "nova-3" } },
            "think": {
                "provider": { "type": "open_ai", "model": "gpt-4o-mini" },
                "prompt": agent_instructions(req),
                "functions": [{
                    "name": "commit_reply",
                    "description": "Send the finished message to the chat. Call this once the \
                                    message is settled; its text is sent verbatim.",
                    "parameters": {
                        "type": "object",
                        "properties": {
                            "text": {
                                "type": "string",
                                "description": "The exact message text to send."
                            }
                        },
                        "required": ["text"]
                    }
                }]
            },
            "speak": { "provider": { "type": "deepgram", "model": "aura-2-thalia-en" } },
            "greeting": "Hi, how can I help with this chat?"
        }
    })
}

fn ultravox_call_body(req: &RealtimeSessionRequest) -> Value {
    serde_json::json!({
        "systemPrompt": agent_instructions(req),
        "model": ULTRAVOX_AGENT_MODEL,
        "voice": ULTRAVOX_AGENT_VOICE,
        "firstSpeakerSettings": { "agent": {} },
        "medium": {
            "serverWebSocket": {
                "inputSampleRate": 16000,
                "outputSampleRate": 16000,
                "dataMessages": {
                    "clientToolInvocation": true,
                    "playbackClearBuffer": true
                }
            }
        },
        "selectedTools": [{
            "temporaryTool": {
                "modelToolName": "commit_reply",
                "description": "Send the finished message to the chat. Call this once the \
                                message is settled; its text is sent verbatim.",
                "dynamicParameters": [{
                    "name": "text",
                    "location": "PARAMETER_LOCATION_BODY",
                    "schema": {
                        "type": "string",
                        "description": "The exact message text to send."
                    },
                    "required": true
                }],
                "client": {}
            }
        }]
    })
}

fn elevenlabs_tool_body() -> Value {
    serde_json::json!({
        "tool_config": {
            "type": "client",
            "name": "commit_reply",
            "description": "Send the finished message to the chat. Call this once the \
                            message is settled; its text is sent verbatim.",
            "expects_response": true,
            "parameters": {
                "type": "object",
                "properties": {
                    "text": {
                        "type": "string",
                        "description": "The exact message text to send."
                    }
                },
                "required": ["text"]
            }
        }
    })
}

fn elevenlabs_agent_body(tool_id: Option<&str>) -> Value {
    let mut prompt = serde_json::json!({
        "prompt": "{{adi_instructions}}"
    });
    if let Some(id) = tool_id {
        prompt["tool_ids"] = serde_json::json!([id]);
    } else {
        prompt["tools"] = serde_json::json!([{
            "type": "client",
            "name": "commit_reply",
            "description": "Send the finished message to the chat. Call this once the \
                            message is settled; its text is sent verbatim.",
            "expects_response": true,
            "parameters": {
                "type": "object",
                "properties": {
                    "text": {
                        "type": "string",
                        "description": "The exact message text to send."
                    }
                },
                "required": ["text"]
            }
        }]);
    }
    serde_json::json!({
        "name": ELEVENLABS_AGENT_NAME,
        "conversation_config": {
            "asr": {
                "user_input_audio_format": "pcm_16000"
            },
            "tts": {
                "agent_output_audio_format": "pcm_16000"
            },
            "agent": {
                "first_message": "Hi, how can I help with this chat?",
                "prompt": prompt
            }
        },
        "platform_settings": {
            "overrides": {
                "conversation_config_override": {
                    "agent": {
                        "first_message": true,
                        "prompt": { "prompt": true }
                    }
                }
            }
        }
    })
}

fn elevenlabs_initial_events(req: &RealtimeSessionRequest, custom_agent: bool) -> Vec<Value> {
    let instructions = agent_instructions(req);
    let mut events = vec![serde_json::json!({
        "type": "conversation_initiation_client_data",
        "dynamic_variables": {
            "adi_instructions": instructions
        }
    })];
    // A user-supplied ElevenLabs agent might not reference `{{adi_instructions}}` in its prompt,
    // so also push the chat instructions and recent turns as a contextual update.
    if custom_agent {
        events.push(serde_json::json!({
            "type": "contextual_update",
            "text": agent_instructions(req)
        }));
    }
    events
}

fn build_http_client(timeout: Duration) -> Result<reqwest::blocking::Client, String> {
    // reqwest is built with `rustls-no-provider` (see the workspace manifest), so a client cannot
    // be built until some crypto provider is installed. `install_default` errors only when one
    // already is, which is the outcome wanted.
    rustls::crypto::ring::default_provider()
        .install_default()
        .ok();

    reqwest::blocking::Client::builder()
        .timeout(timeout)
        .build()
        .map_err(|e| format!("couldn't build the HTTP client: {e}"))
}

/// Mint one ephemeral OpenAI Realtime key, configured for this chat.
fn mint_openai_session(
    key: &str,
    req: &RealtimeSessionRequest,
) -> Result<RealtimeSessionDto, String> {
    let client = build_http_client(MINT_TIMEOUT)?;
    let body = openai_session_body(req);

    let resp = client
        .post(OPENAI_CLIENT_SECRETS_URL)
        .header("authorization", format!("Bearer {key}"))
        .header("content-type", "application/json")
        .body(serde_json::to_string(&body).unwrap_or_default())
        .send()
        .map_err(|e| format!("OpenAI could not be reached: {e}"))?;

    let status = resp.status();
    let text = resp
        .text()
        .map_err(|e| format!("reading OpenAI's answer failed: {e}"))?;
    if !status.is_success() {
        return Err(format!(
            "OpenAI returned {status}: {}",
            provider_message(&text)
        ));
    }

    let json: Value = serde_json::from_str(&text)
        .map_err(|e| format!("OpenAI answered something that isn't JSON: {e}"))?;

    // GA puts the ephemeral key at the top level as `value`; the older sessions endpoint nests it
    // under `client_secret`. Read either, so the one line here is all that moves if OpenAI does.
    let client_secret = dig(&json, &["value"])
        .or_else(|| dig(&json, &["client_secret", "value"]))
        .ok_or_else(|| {
            format!(
                "OpenAI minted no client secret: {}",
                text.chars().take(200).collect::<String>()
            )
        })?;
    let expires_at = parse_expires_at(
        json.get("expires_at")
            .or_else(|| json.pointer("/client_secret/expires_at")),
    );

    Ok(RealtimeSessionDto {
        provider: OPENAI_LIVE_PROVIDER.to_string(),
        transport: TRANSPORT_WEBRTC.to_string(),
        client_secret,
        model: OPENAI_AGENT_MODEL.to_string(),
        webrtc_url: OPENAI_WEBRTC_URL.to_string(),
        ws_url: String::new(),
        ws_protocols: Vec::new(),
        initial_events: Vec::new(),
        input_sample_rate: None,
        output_sample_rate: None,
        expires_at,
    })
}

/// Create one Gemini Live Interaction and mint its interaction-scoped ephemeral WebRTC token.
fn mint_gemini_session(
    key: &str,
    req: &RealtimeSessionRequest,
    provider_id: &str,
    model: &str,
    thinking_level: &str,
) -> Result<RealtimeSessionDto, String> {
    let client = build_http_client(MINT_TIMEOUT)?;
    let body = gemini_interaction_body(req, model, thinking_level);

    let create_resp = client
        .post(GEMINI_INTERACTIONS_URL)
        .header("x-goog-api-key", key)
        .header("content-type", "application/json")
        .body(serde_json::to_string(&body).unwrap_or_default())
        .send()
        .map_err(|e| format!("Gemini could not be reached: {e}"))?;

    let create_status = create_resp.status();
    let create_text = create_resp
        .text()
        .map_err(|e| format!("reading Gemini's answer failed: {e}"))?;
    if !create_status.is_success() {
        return Err(format!(
            "Gemini returned {create_status}: {}",
            provider_message(&create_text)
        ));
    }

    let create_json: Value = serde_json::from_str(&create_text)
        .map_err(|e| format!("Gemini answered something that isn't JSON: {e}"))?;
    let interaction_id = dig(&create_json, &["id"]).ok_or_else(|| {
        format!(
            "Gemini created no interaction id: {}",
            create_text.chars().take(200).collect::<String>()
        )
    })?;

    let token_url = format!("{GEMINI_INTERACTIONS_URL}/{interaction_id}/auth_tokens");
    let token_resp = client
        .post(&token_url)
        .header("x-goog-api-key", key)
        .header("content-type", "application/json")
        .body("{}")
        .send()
        .map_err(|e| format!("Gemini auth token request failed: {e}"))?;

    let token_status = token_resp.status();
    let token_text = token_resp
        .text()
        .map_err(|e| format!("reading Gemini's auth token failed: {e}"))?;
    if !token_status.is_success() {
        return Err(format!(
            "Gemini returned {token_status}: {}",
            provider_message(&token_text)
        ));
    }

    let token_json: Value = serde_json::from_str(&token_text)
        .map_err(|e| format!("Gemini auth token answer isn't JSON: {e}"))?;
    let client_secret = dig(&token_json, &["auth_token"])
        .or_else(|| dig(&token_json, &["name"]))
        .ok_or_else(|| {
            format!(
                "Gemini minted no auth token: {}",
                token_text.chars().take(200).collect::<String>()
            )
        })?;
    let expires_at = parse_expires_at(
        token_json
            .get("expires_at")
            .or_else(|| token_json.get("expire_time")),
    );

    Ok(RealtimeSessionDto {
        provider: provider_id.to_string(),
        transport: TRANSPORT_WEBRTC.to_string(),
        client_secret,
        model: model.to_string(),
        webrtc_url: format!("{GEMINI_INTERACTIONS_URL}/{interaction_id}:webrtc"),
        ws_url: String::new(),
        ws_protocols: Vec::new(),
        initial_events: Vec::new(),
        input_sample_rate: None,
        output_sample_rate: None,
        expires_at,
    })
}

/// Find or create the single reusable `"ADI Voice Agent"` on ElevenLabs so users only need an API
/// key without manually configuring a dashboard agent (or use `VOICE_AGENT_ELEVENLABS_AGENT_ID`).
fn resolve_elevenlabs_agent_id(
    client: &reqwest::blocking::Client,
    store: &Secrets,
    key: &str,
) -> Result<(String, bool), String> {
    if let Some(explicit) = resolve_key_names(store, ELEVENLABS_AGENT_ID_NAMES) {
        return Ok((explicit.trim().to_string(), true));
    }

    let fp = key_fingerprint(key);
    if let Some(cached) = elevenlabs_agent_cache()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .get(&fp)
        .cloned()
    {
        return Ok((cached, false));
    }

    // Check if an `"ADI Voice Agent"` already exists in this ElevenLabs workspace.
    let list_url = format!("{ELEVENLABS_AGENTS_URL}?search=ADI%20Voice%20Agent");
    if let Ok(list_resp) = client.get(&list_url).header("xi-api-key", key).send()
        && list_resp.status().is_success()
        && let Ok(text) = list_resp.text()
        && let Ok(json) = serde_json::from_str::<Value>(&text)
        && let Some(agents) = json.get("agents").and_then(Value::as_array)
        && let Some(found_id) = agents.iter().find_map(|item| {
            let name_match =
                item.get("name").and_then(Value::as_str) == Some(ELEVENLABS_AGENT_NAME);
            name_match
                .then(|| item.get("agent_id").and_then(Value::as_str))
                .flatten()
                .map(str::to_string)
        })
    {
        elevenlabs_agent_cache()
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(fp, found_id.clone());
        return Ok((found_id, false));
    }

    // Best-effort create a dedicated `commit_reply` client tool via `/v1/convai/tools`.
    let tool_id = client
        .post(ELEVENLABS_TOOLS_URL)
        .header("xi-api-key", key)
        .header("content-type", "application/json")
        .body(serde_json::to_string(&elevenlabs_tool_body()).unwrap_or_default())
        .send()
        .ok()
        .filter(|resp| resp.status().is_success())
        .and_then(|resp| resp.text().ok())
        .and_then(|text| serde_json::from_str::<Value>(&text).ok())
        .and_then(|json| dig(&json, &["id"]).or_else(|| dig(&json, &["tool_id"])));

    let create_body = elevenlabs_agent_body(tool_id.as_deref());
    let create_resp = client
        .post(ELEVENLABS_AGENT_CREATE_URL)
        .header("xi-api-key", key)
        .header("content-type", "application/json")
        .body(serde_json::to_string(&create_body).unwrap_or_default())
        .send()
        .map_err(|e| format!("ElevenLabs could not be reached: {e}"))?;
    let status = create_resp.status();
    let text = create_resp
        .text()
        .map_err(|e| format!("reading ElevenLabs agent creation failed: {e}"))?;
    if !status.is_success() {
        return Err(format!(
            "ElevenLabs returned {status} while creating voice agent: {}",
            provider_message(&text)
        ));
    }
    let json: Value = serde_json::from_str(&text)
        .map_err(|e| format!("ElevenLabs answered something that isn't JSON: {e}"))?;
    let agent_id = dig(&json, &["agent_id"]).ok_or_else(|| {
        format!(
            "ElevenLabs returned no agent_id: {}",
            text.chars().take(200).collect::<String>()
        )
    })?;
    elevenlabs_agent_cache()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .insert(fp, agent_id.clone());
    Ok((agent_id, false))
}

/// Mint a signed WebSocket URL for ElevenLabs Conversational AI.
fn mint_elevenlabs_session(
    store: &Secrets,
    key: &str,
    req: &RealtimeSessionRequest,
) -> Result<RealtimeSessionDto, String> {
    let client = build_http_client(MINT_TIMEOUT)?;
    let (agent_id, custom_agent) = resolve_elevenlabs_agent_id(&client, store, key)?;

    let signed_url = format!(
        "{ELEVENLABS_SIGNED_URL}?agent_id={}",
        percent_encode_query(&agent_id)
    );
    let resp = client
        .get(&signed_url)
        .header("xi-api-key", key)
        .send()
        .map_err(|e| format!("ElevenLabs could not be reached: {e}"))?;
    let status = resp.status();
    let text = resp
        .text()
        .map_err(|e| format!("reading ElevenLabs signed URL failed: {e}"))?;
    if !status.is_success() {
        return Err(format!(
            "ElevenLabs returned {status}: {}",
            provider_message(&text)
        ));
    }
    let json: Value = serde_json::from_str(&text)
        .map_err(|e| format!("ElevenLabs answered something that isn't JSON: {e}"))?;
    let ws_url = dig(&json, &["signed_url"]).ok_or_else(|| {
        format!(
            "ElevenLabs returned no signed_url: {}",
            text.chars().take(200).collect::<String>()
        )
    })?;

    Ok(RealtimeSessionDto {
        provider: ELEVENLABS_LIVE_PROVIDER.to_string(),
        transport: TRANSPORT_WEBSOCKET.to_string(),
        client_secret: String::new(),
        model: ELEVENLABS_AGENT_MODEL.to_string(),
        webrtc_url: String::new(),
        ws_url,
        ws_protocols: Vec::new(),
        initial_events: elevenlabs_initial_events(req, custom_agent),
        input_sample_rate: Some(16_000),
        output_sample_rate: Some(16_000),
        expires_at: None,
    })
}

/// Mint an ephemeral xAI Grok Voice client secret for `wss://api.x.ai/v1/realtime`.
fn mint_xai_session(key: &str, req: &RealtimeSessionRequest) -> Result<RealtimeSessionDto, String> {
    let client = build_http_client(MINT_TIMEOUT)?;
    let body = serde_json::json!({ "expires_after": { "seconds": 300 } });

    let resp = client
        .post(XAI_CLIENT_SECRETS_URL)
        .header("authorization", format!("Bearer {key}"))
        .header("content-type", "application/json")
        .body(serde_json::to_string(&body).unwrap_or_default())
        .send()
        .map_err(|e| format!("xAI could not be reached: {e}"))?;
    let status = resp.status();
    let text = resp
        .text()
        .map_err(|e| format!("reading xAI's answer failed: {e}"))?;
    if !status.is_success() {
        return Err(format!(
            "xAI returned {status}: {}",
            provider_message(&text)
        ));
    }
    let json: Value = serde_json::from_str(&text)
        .map_err(|e| format!("xAI answered something that isn't JSON: {e}"))?;
    let client_secret = dig(&json, &["value"])
        .or_else(|| dig(&json, &["client_secret", "value"]))
        .ok_or_else(|| {
            format!(
                "xAI minted no client secret: {}",
                text.chars().take(200).collect::<String>()
            )
        })?;
    let expires_at = parse_expires_at(
        json.get("expires_at")
            .or_else(|| json.pointer("/client_secret/expires_at")),
    );

    Ok(RealtimeSessionDto {
        provider: XAI_LIVE_PROVIDER.to_string(),
        transport: TRANSPORT_WEBSOCKET.to_string(),
        ws_protocols: vec![format!("xai-client-secret.{client_secret}")],
        client_secret,
        model: XAI_AGENT_MODEL.to_string(),
        webrtc_url: String::new(),
        ws_url: XAI_WS_URL.to_string(),
        initial_events: xai_initial_events(req),
        input_sample_rate: Some(24_000),
        output_sample_rate: Some(24_000),
        expires_at,
    })
}

/// Mint a short-lived Deepgram JWT via `POST /v1/auth/grant` for `wss://agent.deepgram.com/v1/agent/converse`.
fn mint_deepgram_session(
    key: &str,
    req: &RealtimeSessionRequest,
) -> Result<RealtimeSessionDto, String> {
    let client = build_http_client(MINT_TIMEOUT)?;
    let resp = client
        .post(DEEPGRAM_GRANT_URL)
        .header("authorization", format!("Token {key}"))
        .header("content-type", "application/json")
        .body(r#"{"ttl_seconds":60}"#)
        .send()
        .map_err(|e| format!("Deepgram could not be reached: {e}"))?;
    let status = resp.status();
    let text = resp
        .text()
        .map_err(|e| format!("reading Deepgram's grant failed: {e}"))?;
    if !status.is_success() {
        return Err(format!(
            "Deepgram returned {status}: {}",
            provider_message(&text)
        ));
    }
    let json: Value = serde_json::from_str(&text)
        .map_err(|e| format!("Deepgram answered something that isn't JSON: {e}"))?;
    let token = dig(&json, &["access_token"]).ok_or_else(|| {
        format!(
            "Deepgram returned no access_token: {}",
            text.chars().take(200).collect::<String>()
        )
    })?;
    let expires_at = json
        .get("expires_in")
        .and_then(Value::as_i64)
        .and_then(|ttl| {
            let now = SystemTime::now().duration_since(UNIX_EPOCH).ok()?.as_secs();
            i64::try_from(now).ok().map(|n| n.saturating_add(ttl))
        });

    Ok(RealtimeSessionDto {
        provider: DEEPGRAM_LIVE_PROVIDER.to_string(),
        transport: TRANSPORT_WEBSOCKET.to_string(),
        ws_protocols: vec!["bearer".to_string(), token.clone()],
        client_secret: token,
        model: DEEPGRAM_AGENT_MODEL.to_string(),
        webrtc_url: String::new(),
        ws_url: DEEPGRAM_WS_URL.to_string(),
        initial_events: vec![deepgram_settings_event(req)],
        input_sample_rate: Some(16_000),
        output_sample_rate: Some(24_000),
        expires_at,
    })
}

/// Create one ad-hoc Ultravox call configured for raw PCM16 WebSocket audio and return its `joinUrl`.
fn mint_ultravox_session(
    key: &str,
    req: &RealtimeSessionRequest,
) -> Result<RealtimeSessionDto, String> {
    let client = build_http_client(MINT_TIMEOUT)?;
    let body = ultravox_call_body(req);

    let resp = client
        .post(ULTRAVOX_CALLS_URL)
        .header("x-api-key", key)
        .header("content-type", "application/json")
        .body(serde_json::to_string(&body).unwrap_or_default())
        .send()
        .map_err(|e| format!("Ultravox could not be reached: {e}"))?;
    let status = resp.status();
    let text = resp
        .text()
        .map_err(|e| format!("reading Ultravox's answer failed: {e}"))?;
    if !status.is_success() {
        return Err(format!(
            "Ultravox returned {status}: {}",
            provider_message(&text)
        ));
    }
    let json: Value = serde_json::from_str(&text)
        .map_err(|e| format!("Ultravox answered something that isn't JSON: {e}"))?;
    let ws_url = dig(&json, &["joinUrl"]).ok_or_else(|| {
        format!(
            "Ultravox returned no joinUrl: {}",
            text.chars().take(200).collect::<String>()
        )
    })?;

    Ok(RealtimeSessionDto {
        provider: ULTRAVOX_LIVE_PROVIDER.to_string(),
        transport: TRANSPORT_WEBSOCKET.to_string(),
        client_secret: String::new(),
        model: ULTRAVOX_AGENT_MODEL.to_string(),
        webrtc_url: String::new(),
        ws_url,
        ws_protocols: Vec::new(),
        initial_events: Vec::new(),
        input_sample_rate: Some(16_000),
        output_sample_rate: Some(16_000),
        expires_at: None,
    })
}

/// Parse an expiration timestamp from either Unix seconds (`i64`) or an RFC3339 UTC string
/// (`YYYY-MM-DDTHH:MM:SS(.frac)?Z`).
fn parse_expires_at(value: Option<&Value>) -> Option<i64> {
    let val = value?;
    if let Some(secs) = val.as_i64() {
        return Some(secs);
    }
    let s = val.as_str()?.trim();
    parse_rfc3339_utc(s)
}

fn parse_rfc3339_utc(s: &str) -> Option<i64> {
    let core = s.strip_suffix('Z').or_else(|| s.strip_suffix('z'))?;
    let (date, time_full) = core.split_once('T').or_else(|| core.split_once('t'))?;
    let time = time_full.split('.').next()?;
    let mut date_parts = date.split('-');
    let year: i64 = date_parts.next()?.parse().ok()?;
    let month: u32 = date_parts.next()?.parse().ok()?;
    let day: u32 = date_parts.next()?.parse().ok()?;
    if date_parts.next().is_some() || !(1..=12).contains(&month) || !(1..=31).contains(&day) {
        return None;
    }
    let mut time_parts = time.split(':');
    let hour: i64 = time_parts.next()?.parse().ok()?;
    let minute: i64 = time_parts.next()?.parse().ok()?;
    let second: i64 = time_parts.next()?.parse().ok()?;
    if time_parts.next().is_some()
        || !(0..=23).contains(&hour)
        || !(0..=59).contains(&minute)
        || !(0..=60).contains(&second)
    {
        return None;
    }
    // Howard Hinnant's civil-from-days inverse (`days_from_civil`), valid across proleptic Gregorian.
    let y = year - i64::from(month <= 2);
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let m = i64::from(month);
    let d = i64::from(day);
    let doy = (153 * (m + if m > 2 { -3 } else { 9 }) + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146_097 + doe - 719_468;
    Some(days * 86_400 + hour * 3_600 + minute * 60 + second)
}

/// `POST /api/voice/realtime/session` — a short-lived key and where to use it, for one call.
///
/// The body ([`RealtimeSessionRequest`]) carries optional chat context and an optional `provider`
/// (`"openai"` or `"gemini"`). When `provider` is omitted, the first configured provider wins
/// (preferring OpenAI for backwards compatibility). The account key never travels past this
/// function: what the browser gets back is the ephemeral credential minted for this one session.
#[must_use]
pub fn realtime_session(store: &Secrets, body: &[u8]) -> Response {
    let req: RealtimeSessionRequest = parse_body(body).unwrap_or_default();
    let requested = req
        .provider
        .as_deref()
        .map(str::trim)
        .filter(|p| !p.is_empty());

    let provider = match requested {
        Some(id) => {
            let Some(found) = AGENT_PROVIDERS
                .iter()
                .find(|p| p.id.eq_ignore_ascii_case(id))
            else {
                return error(400, &format!("unknown voice-agent provider {id:?}"));
            };
            found
        }
        None => AGENT_PROVIDERS
            .iter()
            .find(|p| resolve_agent_key(store, p).is_some())
            .unwrap_or(&AGENT_PROVIDERS[0]),
    };

    let Some(key) = resolve_agent_key(store, provider) else {
        return error(
            400,
            &format!(
                "no {} key: {} (as a secret or env var)",
                provider.label,
                missing_agent_key_hint(provider)
            ),
        );
    };

    let minted = match provider.id {
        OPENAI_LIVE_PROVIDER => mint_openai_session(&key, &req),
        GEMINI_LIVE_PROVIDER => {
            mint_gemini_session(&key, &req, GEMINI_LIVE_PROVIDER, GEMINI_AGENT_MODEL, "low")
        }
        GEMINI_DUPLEX_PROVIDER => mint_gemini_session(
            &key,
            &req,
            GEMINI_DUPLEX_PROVIDER,
            GEMINI_DUPLEX_MODEL,
            "medium",
        ),
        ELEVENLABS_LIVE_PROVIDER => mint_elevenlabs_session(store, &key, &req),
        XAI_LIVE_PROVIDER => mint_xai_session(&key, &req),
        DEEPGRAM_LIVE_PROVIDER => mint_deepgram_session(&key, &req),
        ULTRAVOX_LIVE_PROVIDER => mint_ultravox_session(&key, &req),
        other => Err(format!("unsupported voice-agent provider {other:?}")),
    };
    match minted {
        Ok(dto) => ok_json(&dto),
        Err(e) => error(502, &e),
    }
}

/// `GET /api/voice` — the engines, the live voice agents, and which of them are usable right now.
#[must_use]
pub fn voice(store: &Secrets) -> Response {
    let mut engines = vec![VoiceEngineDto {
        id: BROWSER_ENGINE.to_string(),
        label: "Browser".to_string(),
        ready: true,
        in_browser: true,
        detail: "the browser's own recogniser — no key, no upload".to_string(),
    }];

    // The default is the first *configured* remote engine, in the order declared above, and the
    // browser only if none is: a machine that has paid for a better recogniser should not have to
    // pick it every time, and one that hasn't should still be able to dictate.
    let mut default_engine = BROWSER_ENGINE.to_string();
    for engine in ENGINES {
        let ready = resolve_key(store, engine).is_some();
        if ready && default_engine == BROWSER_ENGINE {
            default_engine = engine.id.to_string();
        }
        engines.push(VoiceEngineDto {
            id: engine.id.to_string(),
            label: engine.label.to_string(),
            ready,
            in_browser: false,
            detail: if ready {
                engine.model.to_string()
            } else {
                format!("set {} to use this", engine.key_names[0])
            },
        });
    }

    let mut agents = Vec::with_capacity(AGENT_PROVIDERS.len());
    let mut default_agent = String::new();
    for provider in AGENT_PROVIDERS {
        let ready = resolve_agent_key(store, provider).is_some();
        if ready && default_agent.is_empty() {
            default_agent = provider.id.to_string();
        }
        agents.push(VoiceAgentDto {
            id: provider.id.to_string(),
            label: provider.label.to_string(),
            ready,
            model: provider.model.to_string(),
            detail: if ready {
                format!("{} — talks with you, then sends", provider.model)
            } else {
                missing_agent_key_hint(provider)
            },
        });
    }

    let primary_agent = agents
        .iter()
        .find(|a| a.ready)
        .or_else(|| agents.first())
        .cloned()
        .unwrap_or_default();

    ok_json(&VoiceState {
        engines,
        default_engine,
        agent: primary_agent,
        agents,
        default_agent,
    })
}

/// `POST /api/voice/transcribe?engine=<id>` — a recorded clip in, its words out.
///
/// `content_type` is whatever the browser's `MediaRecorder` chose (`audio/webm;codecs=opus` on
/// Chrome, `audio/mp4` on Safari). It is passed through rather than interpreted: every provider
/// here sniffs the container itself, and the filename extension below exists only because
/// multipart demands *a* name.
#[must_use]
pub fn transcribe(store: &Secrets, engine_id: &str, content_type: &str, audio: &[u8]) -> Response {
    if engine_id == BROWSER_ENGINE {
        return error(
            400,
            "the browser engine recognises speech in the page; it never uploads audio",
        );
    }
    let Some(engine) = ENGINES.iter().find(|e| e.id == engine_id) else {
        return error(400, &format!("unknown speech engine {engine_id:?}"));
    };
    if audio.is_empty() {
        return error(400, "no audio in the request body");
    }
    if audio.len() > MAX_CLIP {
        return error(
            413,
            &format!(
                "that clip is {} MiB; dictation is capped at {} MiB",
                audio.len() >> 20,
                MAX_CLIP >> 20
            ),
        );
    }
    let Some(key) = resolve_key(store, engine) else {
        return error(
            400,
            &format!(
                "no {} key: set {} as a secret (or export it) to dictate through {}",
                engine.label, engine.key_names[0], engine.label
            ),
        );
    };

    match call(engine, &key, content_type, audio) {
        Ok(text) => ok_json(&Transcript {
            text,
            engine: engine.id.to_string(),
        }),
        Err(e) => error(502, &e),
    }
}

/// One request to the provider, and the text dug out of whatever it answered.
fn call(engine: &Engine, key: &str, content_type: &str, audio: &[u8]) -> Result<String, String> {
    let client = build_http_client(TRANSCRIBE_TIMEOUT)?;

    // The raw-bodied provider has nowhere but the query string to put the model, having spent the
    // body on the audio.
    let url = match engine.wire {
        Wire::Multipart { .. } => engine.url.to_string(),
        Wire::Raw => format!("{}?model={}", engine.url, engine.model),
    };
    let (auth_name, auth_value) = (engine.auth)(key);
    let mut req = client.post(url).header(auth_name, auth_value);

    req = match engine.wire {
        Wire::Multipart { model_field } => {
            let part = reqwest::blocking::multipart::Part::bytes(audio.to_vec())
                .file_name(format!("clip.{}", extension(content_type)))
                .mime_str(content_type)
                .map_err(|e| {
                    format!("the recording's content type {content_type:?} is not usable: {e}")
                })?;
            req.multipart(
                reqwest::blocking::multipart::Form::new()
                    .part("file", part)
                    .text(model_field, engine.model),
            )
        }
        Wire::Raw => req
            .header("content-type", content_type)
            .body(audio.to_vec()),
    };

    let resp = req
        .send()
        .map_err(|e| format!("{} could not be reached: {e}", engine.label))?;
    let status = resp.status();
    let body = resp
        .text()
        .map_err(|e| format!("reading {}'s answer failed: {e}", engine.label))?;

    if !status.is_success() {
        // The provider's own message, trimmed of the JSON around it where it has one. What went
        // wrong is nearly always something only they know (a revoked key, a rate limit, a
        // rejected container), so it travels to the user rather than being flattened.
        return Err(format!(
            "{} returned {status}: {}",
            engine.label,
            provider_message(&body)
        ));
    }

    let json: Value = serde_json::from_str(&body)
        .map_err(|e| format!("{} answered something that isn't JSON: {e}", engine.label))?;

    engine
        .text_paths
        .iter()
        .find_map(|path| dig(&json, path))
        .map(|text| text.trim().to_string())
        .ok_or_else(|| {
            format!(
                "{} answered without a transcript: {}",
                engine.label,
                body.chars().take(200).collect::<String>()
            )
        })
}

/// Walk a JSON path, taking a numeric segment as an array index. Returns the string it lands on.
fn dig(value: &Value, path: &[&str]) -> Option<String> {
    let mut node = value;
    for key in path {
        node = match key.parse::<usize>() {
            Ok(index) => node.get(index)?,
            Err(_) => node.get(key)?,
        };
    }
    node.as_str().map(str::to_string)
}

/// The human part of an error body. Providers nest their message differently and some send plain
/// text; anything unrecognised falls back to the body itself, capped so a returned HTML page
/// cannot become the error message.
fn provider_message(body: &str) -> String {
    let trimmed = body.trim();
    if let Ok(json) = serde_json::from_str::<Value>(trimmed) {
        for path in [
            ["error", "message"].as_slice(),
            ["detail", "message"].as_slice(),
            ["error"].as_slice(),
            ["message"].as_slice(),
            ["detail"].as_slice(),
        ] {
            if let Some(found) = dig(&json, path) {
                return found;
            }
        }
    }
    trimmed.chars().take(300).collect()
}

/// A filename extension matching the container, because multipart needs a name and at least one
/// provider reads the extension when the part's MIME type is one it does not know.
fn extension(content_type: &str) -> &'static str {
    let base = content_type
        .split(';')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    match base.as_str() {
        "audio/mpeg" | "audio/mp3" => "mp3",
        "audio/mp4" | "audio/x-m4a" | "audio/aac" => "m4a",
        "audio/wav" | "audio/x-wav" | "audio/wave" => "wav",
        "audio/ogg" => "ogg",
        _ => "webm",
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn browser_engine_never_uploads() {
        let store = Secrets::open();
        let resp = transcribe(&store, BROWSER_ENGINE, "audio/webm", b"xx");
        assert_eq!(resp.status, 400);
        assert!(resp.body.contains("never uploads"), "{}", resp.body);
    }

    #[test]
    fn an_unknown_engine_is_refused_before_any_request() {
        let store = Secrets::open();
        let resp = transcribe(&store, "nope", "audio/webm", b"xx");
        assert_eq!(resp.status, 400);
        assert!(resp.body.contains("unknown speech engine"), "{}", resp.body);
    }

    #[test]
    fn an_empty_clip_is_refused() {
        let store = Secrets::open();
        let resp = transcribe(&store, "openai", "audio/webm", b"");
        assert_eq!(resp.status, 400);
        assert!(resp.body.contains("no audio"), "{}", resp.body);
    }

    #[test]
    fn an_oversized_clip_is_refused_without_a_key_lookup() {
        let store = Secrets::open();
        let big = vec![0u8; MAX_CLIP + 1];
        let resp = transcribe(&store, "openai", "audio/webm", &big);
        assert_eq!(resp.status, 413);
    }

    #[test]
    fn every_engine_is_listed_and_the_browser_is_always_ready() {
        let store = Secrets::open();
        let resp = voice(&store);
        assert_eq!(resp.status, 200);
        let state: VoiceState = serde_json::from_str(&resp.body).unwrap();
        assert_eq!(state.engines.len(), ENGINES.len() + 1);
        let browser = &state.engines[0];
        assert_eq!(browser.id, BROWSER_ENGINE);
        assert!(browser.ready && browser.in_browser);
        // Whatever the machine has configured, the default must name something in the list.
        assert!(state.engines.iter().any(|e| e.id == state.default_engine));
    }

    #[test]
    fn an_unconfigured_engine_says_which_secret_to_set() {
        let store = Secrets::open();
        let resp = voice(&store);
        let state: VoiceState = serde_json::from_str(&resp.body).unwrap();
        for engine in state.engines.iter().filter(|e| !e.ready) {
            assert!(engine.detail.starts_with("set "), "{}", engine.detail);
        }
    }

    #[test]
    fn the_transcript_is_dug_out_of_each_providers_shape() {
        let openai = serde_json::json!({ "text": "hello there" });
        assert_eq!(dig(&openai, &["text"]).unwrap(), "hello there");

        // Deepgram's, which is the one that needs array indices.
        let deepgram = serde_json::json!({
            "results": { "channels": [ { "alternatives": [ { "transcript": "hello there" } ] } ] }
        });
        let path: &[&str] = &[
            "results",
            "channels",
            "0",
            "alternatives",
            "0",
            "transcript",
        ];
        assert_eq!(dig(&deepgram, path).unwrap(), "hello there");
    }

    #[test]
    fn a_provider_error_keeps_the_providers_own_words() {
        let body =
            r#"{"error":{"message":"Incorrect API key provided","type":"invalid_request_error"}}"#;
        assert_eq!(provider_message(body), "Incorrect API key provided");
        // ElevenLabs nests it one level deeper, under `detail`.
        assert_eq!(
            provider_message(r#"{"detail":{"message":"quota"}}"#),
            "quota"
        );
        // And anything unparseable still says something rather than nothing.
        assert_eq!(provider_message("  upstream is down  "), "upstream is down");
    }

    #[test]
    fn the_container_decides_the_filename() {
        assert_eq!(extension("audio/webm;codecs=opus"), "webm");
        assert_eq!(extension("audio/mp4"), "m4a");
        assert_eq!(extension("AUDIO/WAV"), "wav");
        // Anything unrecognised is called webm, which is what every browser but Safari records.
        assert_eq!(extension("application/octet-stream"), "webm");
    }

    #[test]
    fn all_live_voice_agents_are_listed() {
        let store = Secrets::open();
        let resp = voice(&store);
        assert_eq!(resp.status, 200);
        let state: VoiceState = serde_json::from_str(&resp.body).unwrap();
        let ids: Vec<&str> = state.agents.iter().map(|a| a.id.as_str()).collect();
        assert_eq!(
            ids,
            vec![
                OPENAI_LIVE_PROVIDER,
                GEMINI_LIVE_PROVIDER,
                GEMINI_DUPLEX_PROVIDER,
                ELEVENLABS_LIVE_PROVIDER,
                XAI_LIVE_PROVIDER,
                DEEPGRAM_LIVE_PROVIDER,
                ULTRAVOX_LIVE_PROVIDER,
            ]
        );
        for agent in state.agents.iter().filter(|a| !a.ready) {
            assert!(agent.detail.starts_with("set "), "{}", agent.detail);
        }
        if let Some(first_ready) = state.agents.iter().find(|a| a.ready) {
            assert_eq!(state.default_agent, first_ready.id);
            assert_eq!(state.agent.id, first_ready.id);
        } else {
            assert!(state.default_agent.is_empty());
        }
    }

    #[test]
    fn unknown_realtime_provider_is_rejected_before_any_request() {
        let store = Secrets::open();
        let resp = realtime_session(&store, br#"{"provider":"bogus"}"#);
        assert_eq!(resp.status, 400);
        assert!(
            resp.body.contains("unknown voice-agent provider"),
            "{}",
            resp.body
        );
    }

    #[test]
    fn provider_session_builders_configure_commit_reply_and_context() {
        let req = RealtimeSessionRequest {
            provider: Some(GEMINI_LIVE_PROVIDER.to_string()),
            agent: Some("planner".to_string()),
            context: Some("User: hi\n\nAssistant: hello".to_string()),
        };

        // Gemini Live + Gemini Live Duplex
        let gemini = gemini_interaction_body(&req, GEMINI_AGENT_MODEL, "low");
        assert_eq!(gemini["model"], GEMINI_AGENT_MODEL);
        assert_eq!(gemini["store"], false);
        assert_eq!(gemini["generation_config"]["thinking_level"], "low");
        assert!(
            gemini["system_instruction"]
                .as_str()
                .unwrap()
                .contains("planner")
        );
        assert_eq!(gemini["tools"][0]["name"], "commit_reply");

        let duplex = gemini_interaction_body(&req, GEMINI_DUPLEX_MODEL, "medium");
        assert_eq!(duplex["model"], GEMINI_DUPLEX_MODEL);
        assert_eq!(duplex["generation_config"]["thinking_level"], "medium");

        // xAI Grok Voice
        let xai = xai_initial_events(&req);
        assert_eq!(xai[0]["type"], "session.update");
        assert_eq!(xai[0]["session"]["tools"][0]["name"], "commit_reply");
        assert_eq!(xai[0]["session"]["audio"]["input"]["format"]["rate"], 24000);
        assert_eq!(xai[1]["type"], "response.create");

        // Deepgram Voice Agent
        let dg = deepgram_settings_event(&req);
        assert_eq!(dg["type"], "Settings");
        assert_eq!(dg["audio"]["input"]["sample_rate"], 16000);
        assert_eq!(dg["audio"]["output"]["sample_rate"], 24000);
        assert_eq!(dg["agent"]["think"]["functions"][0]["name"], "commit_reply");
        assert!(
            dg["agent"]["think"]["prompt"]
                .as_str()
                .unwrap()
                .contains("User: hi")
        );

        // Ultravox Live
        let uv = ultravox_call_body(&req);
        assert_eq!(uv["model"], ULTRAVOX_AGENT_MODEL);
        assert_eq!(uv["medium"]["serverWebSocket"]["inputSampleRate"], 16000);
        assert_eq!(
            uv["selectedTools"][0]["temporaryTool"]["modelToolName"],
            "commit_reply"
        );
        assert!(uv["selectedTools"][0]["temporaryTool"]["client"].is_object());

        // ElevenLabs Live
        let el_agent = elevenlabs_agent_body(Some("tool_123"));
        assert_eq!(el_agent["name"], ELEVENLABS_AGENT_NAME);
        assert_eq!(
            el_agent["conversation_config"]["agent"]["prompt"]["tool_ids"][0],
            "tool_123"
        );
        let el_init = elevenlabs_initial_events(&req, false);
        assert_eq!(el_init.len(), 1);
        assert_eq!(el_init[0]["type"], "conversation_initiation_client_data");
        assert!(
            el_init[0]["dynamic_variables"]["adi_instructions"]
                .as_str()
                .unwrap()
                .contains("planner")
        );
        let el_custom = elevenlabs_initial_events(&req, true);
        assert_eq!(el_custom.len(), 2);
        assert_eq!(el_custom[1]["type"], "contextual_update");
    }

    #[test]
    fn parse_expires_at_accepts_unix_seconds_and_rfc3339_utc() {
        assert_eq!(
            parse_expires_at(Some(&serde_json::json!(1_700_000_000))),
            Some(1_700_000_000)
        );
        assert_eq!(
            parse_expires_at(Some(&serde_json::json!("2026-12-21T05:00:00Z"))),
            Some(1_797_829_200)
        );
        assert_eq!(
            parse_expires_at(Some(&serde_json::json!("2026-12-21T05:00:00.123456Z"))),
            Some(1_797_829_200)
        );
        assert_eq!(
            parse_expires_at(Some(&serde_json::json!("not-a-date"))),
            None
        );
    }
}
