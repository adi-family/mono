//! Dictation, and the real-time voice **agent**: speaking to the composer instead of typing.
//!
//! Two modes behind one button, chosen in the picker beside it. Dictation (below) writes a
//! draft and sends nothing. The voice **agent** (`start_agent`) is the other: in a chat it is
//! the default, and pressing the button opens a WebRTC call to OpenAI's Realtime API — the
//! operator talks, the agent talks back, and when the two have settled the message the agent
//! calls `commit_reply`, which `AgentChat::commit` sends straight to the conversation. It writes
//! nothing into the box: it is a conversation that ends in a sent message, not a draft.
//!
//! [`mic`] returns a microphone button bound to one composer's text signal. Pressing it opens the
//! microphone; pressing it again closes it and the words land in the box — as text, editable,
//! *unsent*. Dictation writes a draft and never a message: speech recognition is wrong often
//! enough that a transcript posted straight to an agent would be a sentence nobody wrote.
//!
//! **Two routes, one button.** Which one runs is the chosen engine's doing:
//!
//! - `browser` — the page's own `SpeechRecognition`. No audio leaves the machine and words appear
//!   *as they are said*, because the recogniser streams interim guesses.
//! - anything else — record with `MediaRecorder`, upload the clip to `/api/voice/transcribe`,
//!   which holds the API key (see `adi-webapp-api`'s `handlers::voice`). Nothing appears until the
//!   clip is transcribed, but the words are markedly better.
//!
//! **The engine is the user's choice**, taken from the picker beside the button and remembered in
//! `localStorage` — per browser, because which recogniser is worth using depends on the machine
//! you are sitting at, and the server has no business holding that preference.
//!
//! `SpeechRecognition` is reached through `js_sys::Reflect` rather than `web-sys`, which has it
//! only behind the `web_sys_unstable_apis` cfg. Reflection is also what the runtime needs anyway:
//! the constructor is `webkitSpeechRecognition` on Chrome and Safari and `SpeechRecognition` in
//! the specification, so it has to be looked up by name at run time regardless.

use std::cell::{Cell, RefCell};
use std::rc::Rc;

use adi_webapp_api::types::{RealtimeSessionDto, VoiceAgentDto, VoiceEngineDto};
use gloo_net::http::Request;
use leptos::html;
use leptos::prelude::LocalStorage;
use leptos::prelude::*;
use leptos::task::spawn_local;
use wasm_bindgen::prelude::*;
use wasm_bindgen_futures::JsFuture;
use web_sys::{
    AudioBufferSourceNode, AudioContext, AudioProcessingEvent, BinaryType, Blob, BlobEvent,
    BlobPropertyBag, CloseEvent, HtmlMediaElement, MediaRecorder, MediaRecorderOptions,
    MediaStream, MediaStreamConstraints, MediaStreamTrack, MessageEvent, RtcDataChannel,
    RtcDataChannelEvent, RtcDataChannelState, RtcPeerConnection, RtcRtpTransceiverDirection,
    RtcRtpTransceiverInit, RtcSdpType, RtcSessionDescriptionInit, RtcTrackEvent,
    ScriptProcessorNode, WebSocket,
};

use adi_ui::MicState;

use crate::fetch;

/// Where the engine choice is remembered. Versioned in the key, so a later change to what the
/// value means cannot be read as this one.
const ENGINE_KEY: &str = "adi.voice.engine.v1";

/// The engine id the server uses for "the browser recognises it itself".
const BROWSER: &str = "browser";

/// Prefix for real-time voice agent ids stored in `localStorage` (`agent:openai`, `agent:gemini`).
const AGENT_PREFIX: &str = "agent:";

/// Legacy single-provider storage id, mapped to the server's default configured live agent.
const LEGACY_AGENT: &str = "agent";

/// Sent down OpenAI's data channel the instant it opens, so the agent speaks first rather than
/// waiting for the operator to.
const OPENAI_RESPONSE_CREATE: &str = r#"{"type":"response.create"}"#;

/// Sent down Gemini's `"events"` data channel once `interaction.connected` arrives, so Gemini
/// greets first just like OpenAI.
const GEMINI_GREETING_EVENT: &str = r#"{"event_type":"input","content":[{"type":"text","text":"Greet the operator briefly and ask how you can help with this chat."}]}"#;

/// Sent down Gemini's `"events"` data channel on teardown so the server closes the interaction.
const GEMINI_COMPLETE_EVENT: &str = r#"{"event_type":"interaction.complete"}"#;

fn agent_storage_id(provider: &str) -> String {
    format!("{AGENT_PREFIX}{provider}")
}

fn agent_provider_from_id(id: &str) -> Option<&str> {
    if id == LEGACY_AGENT {
        Some("")
    } else {
        id.strip_prefix(AGENT_PREFIX)
    }
}

/// What the voice agent needs from the chat it is helping answer.
///
/// Given to [`mic`] only where there is a conversation to answer; without it the button dictates
/// and nothing else. `Copy`, so it threads into the press handler and the data-channel callbacks.
#[derive(Clone, Copy)]
pub struct AgentChat {
    /// The agent this chat is with, read at press time and sent as context so the voice agent
    /// talks about the right thing.
    pub agent: Signal<Option<String>>,
    /// The recent transcript, rendered to text by the caller — the voice agent's "small context".
    /// Read at press time, so it is the freshest turns and not whatever showed when the box drew.
    pub context: Signal<String>,
    /// Send a finished message to the chat, now. The agent calls into this once it has settled the
    /// reply; this is the auto-send bridge, and the one thing the agent does to the world.
    pub commit: Callback<String>,
}

/// Containers to record in, best first. Chrome and Firefox take the first; Safari records MP4 and
/// nothing else, and would silently produce an empty clip if handed a type it does not support.
const CONTAINERS: &[&str] = &[
    "audio/webm;codecs=opus",
    "audio/webm",
    "audio/mp4",
    "audio/ogg;codecs=opus",
];

/// A microphone button that dictates into `value`.
///
/// `value` is the composer's own text signal, so a dictated sentence lands where a typed one would
/// and is edited the same way. Text already in the box is kept and spoken words are appended after
/// a space — dictating is adding to the message, not replacing it.
pub fn mic(value: RwSignal<String>, chat: Option<AgentChat>) -> impl IntoView {
    let state = RwSignal::new(MicState::Idle);
    let engines = RwSignal::new(Vec::<VoiceEngineDto>::new());
    let agents = RwSignal::new(Vec::<VoiceAgentDto>::new());
    // In a chat the button defaults to the first configured live voice agent (resolved once the
    // capability list lands below); everywhere else it dictates. A remembered choice still wins.
    let engine = RwSignal::new(stored_engine().unwrap_or_else(|| {
        if chat.is_some() {
            LEGACY_AGENT.to_string()
        } else {
            BROWSER.to_string()
        }
    }));
    let picking = RwSignal::new(false);
    // The live session, so a second press can stop what the first started. Stored *locally*: a
    // recogniser and its closures are JS handles, which are neither `Send` nor `Sync`, and the
    // ordinary `StoredValue` demands both.
    let session: StoredValue<Option<Session>, LocalStorage> = StoredValue::new_local(None);

    // What the browser will not do at all is known before any press, and saying so on the button
    // beats a click that appears to work and never produces a word.
    if let Some(why) = unsupported() {
        state.set(MicState::Blocked(why));
    }

    // The engine list is only advisory — dictation works without it, on whatever was last chosen —
    // so a failed fetch leaves the button alone rather than blocking it.
    spawn_local(async move {
        if let Ok(voice) = fetch::voice().await {
            let mut voice_agents = voice.agents;
            if voice_agents.is_empty()
                && (!voice.agent.model.is_empty() || !voice.agent.detail.is_empty())
            {
                let mut fallback = voice.agent;
                if fallback.id.is_empty() {
                    fallback.id = "openai".to_string();
                }
                if fallback.label.is_empty() {
                    fallback.label = "OpenAI Live".to_string();
                }
                voice_agents.push(fallback);
            }
            let default_ready_agent = (!voice.default_agent.is_empty())
                .then_some(voice.default_agent.as_str())
                .and_then(|id| voice_agents.iter().find(|a| a.id == id && a.ready))
                .or_else(|| voice_agents.iter().find(|a| a.ready));

            let chosen = engine.get_untracked();
            // A remembered choice whose backing has since gone would fail on every press. Falling
            // back to the server's default keeps the button working; the picker still shows what
            // became of the old one.
            if let Some(requested_provider) = agent_provider_from_id(&chosen) {
                let matched = if chat.is_none() {
                    None
                } else if requested_provider.is_empty() {
                    default_ready_agent
                } else {
                    voice_agents
                        .iter()
                        .find(|a| a.id == requested_provider && a.ready)
                };
                if let Some(agent) = matched {
                    let normalized = agent_storage_id(&agent.id);
                    if chosen != normalized {
                        engine.set(normalized.clone());
                        remember_engine(&normalized);
                    }
                } else {
                    engine.set(voice.default_engine.clone());
                    remember_engine(&voice.default_engine);
                }
            } else if !voice.engines.iter().any(|e| e.id == chosen && e.ready) {
                engine.set(voice.default_engine.clone());
                remember_engine(&voice.default_engine);
            }
            agents.set(voice_agents);
            engines.set(voice.engines);
        }
    });

    let press = Callback::new(move |()| {
        if state.get_untracked() == MicState::Listening {
            match session.try_update_value(Option::take).flatten() {
                Some(live) => {
                    if let Some(settled) = live.stop() {
                        state.set(settled);
                    }
                }
                // No session behind a listening button. Nothing is running, so the button must
                // come back rather than stay lit over something that is not there.
                None => state.set(MicState::Idle),
            }
            return;
        }
        let engine_id = engine.get_untracked();
        // A voice agent is a conversation, not a dictation: it drives its own state from here
        // (see `start_agent`) and never writes into the box. Only in a chat — there is nothing to
        // answer otherwise, which is why a chat-less button never offers it.
        if let Some(provider) = agent_provider_from_id(&engine_id) {
            if let Some(chat) = chat {
                let provider = (!provider.is_empty()).then(|| provider.to_string());
                state.set(MicState::Listening);
                session.set_value(Some(start_agent(state, chat, provider)));
                return;
            }
        }
        // An agent id with no chat should be unreachable (the picker hides it and the fetch above
        // resets it), but if it is ever reached, dictate rather than send it to the transcriber.
        let engine_id = if agent_provider_from_id(&engine_id).is_some() {
            BROWSER.to_string()
        } else {
            engine_id
        };
        let started = if engine_id == BROWSER {
            start_browser(value, state)
        } else {
            start_recording(value, state, engine_id)
        };
        match started {
            Ok(live) => {
                state.set(MicState::Listening);
                session.set_value(Some(live));
            }
            Err(why) => state.set(MicState::Blocked(why)),
        }
    });

    let hint = Signal::derive(move || {
        let id = engine.get();
        if let Some(provider) = agent_provider_from_id(&id) {
            let list = agents.get();
            let found = if provider.is_empty() {
                list.iter().find(|a| a.ready).or_else(|| list.first())
            } else {
                list.iter().find(|a| a.id == provider)
            };
            return found.map_or_else(
                || "voice agent".to_string(),
                |a| format!("{} · {}", a.label, a.detail),
            );
        }
        engines
            .get()
            .iter()
            .find(|e| e.id == id)
            .map_or(id, |e| format!("{} · {}", e.label, e.detail))
    });

    // Where the open menu should sit, in viewport coordinates. Measured from the button at the
    // moment it opens rather than expressed in CSS, for the reason spelled out on `picker`.
    let menu_style = RwSignal::new(String::new());
    let anchor = NodeRef::<html::Div>::new();

    view! {
        <div class="relative flex items-end" node_ref=anchor>
            <adi_ui::MicButton state=state on_press=press hint=hint/>
            {move || (!engines.get().is_empty() || (chat.is_some() && !agents.get().is_empty())).then(|| {
                picker(PickerArgs {
                    engines,
                    agents,
                    engine,
                    picking,
                    state,
                    anchor,
                    menu_style,
                    chat_present: chat.is_some(),
                })
            })}
        </div>
    }
}

/// The engine chooser: a caret under the microphone, and the list it opens.
///
/// Beside the button rather than on a settings page, because the choice is one you revise *while*
/// dictating — the browser's recogniser mishears a name, and the fix is the next engine down, not
/// a trip across the app.
///
/// **The menu is `fixed` and positioned by measurement**, which looks like more work than
/// `absolute` and is not. The composer sits inside a panel that clips its overflow, and an
/// absolutely-positioned menu is clipped with it — the list came out one row tall, its other four
/// engines cut off at the panel's edge. A fixed element is not clipped by an ancestor's overflow,
/// but it also cannot be placed by CSS relative to that ancestor, so the button's rectangle is
/// read when the menu opens and the menu is pinned to the viewport instead.
/// Everything [`picker`] needs, as one value — the list had grown past what reads well (and past
/// the arg-count lint) once the voice agents joined the engines.
struct PickerArgs {
    engines: RwSignal<Vec<VoiceEngineDto>>,
    agents: RwSignal<Vec<VoiceAgentDto>>,
    engine: RwSignal<String>,
    picking: RwSignal<bool>,
    state: RwSignal<MicState>,
    anchor: NodeRef<html::Div>,
    menu_style: RwSignal<String>,
    /// Whether this composer answers a chat — only then are the live voice-agent rows offered.
    chat_present: bool,
}

fn picker(args: PickerArgs) -> impl IntoView {
    let PickerArgs {
        engines,
        agents,
        engine,
        picking,
        state,
        anchor,
        menu_style,
        chat_present,
    } = args;
    view! {
        <button
            class="absolute -right-1 -bottom-1 grid size-4 place-items-center rounded-full \
                   border border-line-strong bg-raise text-ink-3 hover:text-ink"
            type="button"
            title="Choose the speech engine"
            on:click=move |_| {
                picking.update(|open| *open = !*open);
                if picking.get_untracked() {
                    menu_style.set(anchored_above(anchor));
                }
            }
        >
            <adi_ui::Icon
                icon=adi_ui::Lucide::ChevronDown
                size=adi_ui::IconSize::Sm
                label="Choose the speech engine"
            />
        </button>
        {move || picking.get().then(|| view! {
            // An invisible sheet over the whole window, under the menu and above everything else.
            // It is what closes the menu when you click away — the alternative is a document
            // listener that has to be added, removed and taught not to fire on the click that
            // opened it. It also swallows the wheel, which keeps a viewport-pinned menu from
            // drifting away from the button it was measured against.
            <div class="fixed inset-0 z-40" on:click=move |_| picking.set(false)></div>
            <div class="fixed z-50 max-h-80 w-60 overflow-y-auto rounded-lg border border-line-strong bg-raise p-1"
                 style=move || menu_style.get()>
                // The live voice agents sit at the top — OpenAI Live and Gemini Live talk back and
                // send when asked. Shown only where there is a chat to answer, and shown-but-out
                // when their key is missing, the same as an unconfigured dictation engine.
                {chat_present.then(|| view! {
                    <For
                        each=move || agents.get()
                        key=|a| a.id.clone()
                        let:option
                    >
                        {
                            let storage_id = agent_storage_id(&option.id);
                            let chosen = Signal::derive({
                                let storage_id = storage_id.clone();
                                move || engine.get() == storage_id
                            });
                            view! {
                                <button
                                    class="flex w-full flex-col items-start gap-0.5 rounded-md px-2 \
                                           py-1.5 text-left hover:bg-hover disabled:opacity-40 \
                                           disabled:hover:bg-transparent"
                                    type="button"
                                    disabled=!option.ready
                                    on:click={
                                        let storage_id = storage_id.clone();
                                        move |_| {
                                            engine.set(storage_id.clone());
                                            remember_engine(&storage_id);
                                            picking.set(false);
                                            if matches!(state.get_untracked(), MicState::Blocked(_))
                                                && unsupported().is_none()
                                            {
                                                state.set(MicState::Idle);
                                            }
                                        }
                                    }
                                >
                                    <span class="flex items-center gap-1.5 text-row text-ink">
                                        <span class=move || if chosen.get() { "font-medium" } else { "" }>
                                            {option.label.clone()}
                                        </span>
                                        {move || chosen.get().then(|| view! {
                                            <adi_ui::Icon
                                                icon=adi_ui::Lucide::Check
                                                size=adi_ui::IconSize::Sm
                                                class="text-ink-2"
                                            />
                                        })}
                                    </span>
                                    <span class="text-mini text-ink-3">{option.detail.clone()}</span>
                                </button>
                            }
                        }
                    </For>
                })}
                <For
                    each=move || engines.get()
                    key=|e| e.id.clone()
                    let:option
                >
                    {
                        let id = option.id.clone();
                        let chosen = Signal::derive({
                            let id = id.clone();
                            move || engine.get() == id
                        });
                        view! {
                            <button
                                class="flex w-full flex-col items-start gap-0.5 rounded-md px-2 \
                                       py-1.5 text-left hover:bg-hover disabled:opacity-40 \
                                       disabled:hover:bg-transparent"
                                type="button"
                                // An engine with no key is shown but cannot be picked: hiding it
                                // would leave no hint that configuring it is even possible.
                                disabled=!option.ready
                                on:click={
                                    let id = id.clone();
                                    move |_| {
                                        engine.set(id.clone());
                                        remember_engine(&id);
                                        picking.set(false);
                                        // A blocked button may have been blocked by the *previous*
                                        // engine's failure, which the new one need not inherit.
                                        if matches!(state.get_untracked(), MicState::Blocked(_))
                                            && unsupported().is_none()
                                        {
                                            state.set(MicState::Idle);
                                        }
                                    }
                                }
                            >
                                // The chosen engine is said with a tick and a weight, never a
                                // colour — the composer's one orange is its send button.
                                <span class="flex items-center gap-1.5 text-row text-ink">
                                    <span class=move || if chosen.get() { "font-medium" } else { "" }>
                                        {option.label.clone()}
                                    </span>
                                    {chosen.get().then(|| view! {
                                        <adi_ui::Icon
                                            icon=adi_ui::Lucide::Check
                                            size=adi_ui::IconSize::Sm
                                            class="text-ink-2"
                                        />
                                    })}
                                </span>
                                <span class="text-mini text-ink-3">{option.detail.clone()}</span>
                            </button>
                        }
                    }
                </For>
            </div>
        })}
    }
}

/// CSS placing a fixed menu just above `anchor`, right edges aligned.
///
/// Stated as `right`/`bottom` rather than `left`/`top` so the menu's own size never enters into
/// it: growing the list moves its top edge, and the edge that matters — the one against the
/// button — stays put. `max(8)` keeps it off the window edge on a narrow screen.
fn anchored_above(anchor: NodeRef<html::Div>) -> String {
    let Some(element) = anchor.get_untracked() else {
        return String::new();
    };
    let rect = element.get_bounding_client_rect();
    let width = viewport("innerWidth");
    let height = viewport("innerHeight");
    format!(
        "right:{:.0}px;bottom:{:.0}px;",
        (width - rect.right()).max(8.0),
        (height - rect.top() + 6.0).max(8.0),
    )
}

/// One of the window's pixel dimensions.
fn viewport(name: &str) -> f64 {
    number(&window(), name).unwrap_or(0.0)
}

/// A dictation in progress, and how to end it.
enum Session {
    /// The browser's recogniser. Its event handlers are deliberately **not** held here — see
    /// `start_browser`, where they are leaked on purpose.
    Browser { recognition: JsValue },
    /// A recording bound for the server. Stopping fires `onstop`, which is what actually uploads.
    ///
    /// The recorder is behind an `Option` because the microphone permission prompt is answered
    /// *after* the session exists: the button must show Listening the moment it is pressed, and
    /// the recorder only appears once the user has said yes.
    Recording(Rc<RefCell<Option<MediaRecorder>>>),
    /// A live voice-agent call: the WebRTC peer connection and the handles its teardown needs.
    ///
    /// Behind an `Option` for the same reason the recorder is — the connection is built after two
    /// awaits (mint a key, open the microphone), and a stop pressed before it is up must still
    /// cancel it. `done` is that race's referee: whichever ends the call first — this stop or the
    /// agent's own `commit_reply` — flips it, and the setup, reaching its end, finds it set and
    /// tears down what it built instead of going live.
    Realtime {
        live: Rc<RefCell<Option<RealtimeLive>>>,
        done: Rc<Cell<bool>>,
    },
}

impl Session {
    /// End it, answering with the state to show **at once**, or `None` to leave the button where
    /// it is because this session's own events will move it.
    fn stop(self) -> Option<MicState> {
        match self {
            Self::Browser { recognition } => {
                // `stop` finalises what has been heard; `abort` would throw it away. A user who
                // pressed the button expects the last sentence to survive the press.
                call_method(&recognition, "stop");
                // Idle now, rather than waiting for `onend`. The recogniser's own end event is the
                // wrong thing to hang the button on: it arrives a task later at best, and a
                // recogniser that has already stopped for its own reasons may never send it at
                // all — which leaves a button that says it is listening and cannot be pressed off.
                Some(MicState::Idle)
            }
            // Empty when stop beat the permission prompt. Nothing was ever recorded, so there is
            // nothing to stop and nothing to upload.
            //
            // `None`: stopping a recorder is the *start* of the work, not the end of it. `onstop`
            // moves the button to Working and the upload returns it to Idle.
            Self::Recording(recorder) => {
                if let Some(recorder) = recorder.borrow().as_ref() {
                    let _ = recorder.stop();
                    return None;
                }
                Some(MicState::Idle)
            }
            Self::Realtime { live, done } => {
                done.set(true);
                if let Some(call) = live.borrow_mut().take() {
                    call.teardown();
                }
                Some(MicState::Idle)
            }
        }
    }
}

/// Why dictation cannot run here at all, if it cannot.
///
/// The insecure-origin case is the one worth spelling out: `https://app.adi` is a secure context
/// and `http://app.adi` is not, they differ by four characters, and a browser denies the
/// microphone on the second without explaining itself.
fn unsupported() -> Option<String> {
    let window = window();
    let secure = js_sys::Reflect::get(&window, &JsValue::from_str("isSecureContext"))
        .ok()
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    if !secure {
        return Some(
            "Dictation needs a secure page — open the panel over https://app.adi".to_string(),
        );
    }
    None
}

/// Recognise speech in the page, writing words into `value` as they are said.
fn start_browser(value: RwSignal<String>, state: RwSignal<MicState>) -> Result<Session, String> {
    let ctor = ["SpeechRecognition", "webkitSpeechRecognition"]
        .iter()
        .find_map(|name| {
            js_sys::Reflect::get(&window(), &JsValue::from_str(name))
                .ok()
                .filter(JsValue::is_function)
        })
        .and_then(|found| found.dyn_into::<js_sys::Function>().ok())
        .ok_or_else(|| {
            "This browser has no speech recogniser — pick another engine, or use Chrome or Safari"
                .to_string()
        })?;

    let recognition = js_sys::Reflect::construct(&ctor, &js_sys::Array::new())
        .map_err(|_| "the speech recogniser would not start".to_string())?;

    set(&recognition, "continuous", &JsValue::TRUE);
    // Interim results are the whole reason to prefer this engine: without them nothing appears
    // until a pause, and the button looks broken for as long as the sentence takes.
    set(&recognition, "interimResults", &JsValue::TRUE);
    if let Some(lang) = document_language() {
        set(&recognition, "lang", &JsValue::from_str(&lang));
    }

    // What was in the box when dictation began. Kept whole: everything recognised is appended
    // after it, so speaking into a half-typed message extends it instead of eating it.
    let base = value.get_untracked();
    let committed = Rc::new(RefCell::new(String::new()));

    let on_result = {
        let committed = Rc::clone(&committed);
        let base = base.clone();
        Closure::<dyn FnMut(JsValue)>::new(move |event: JsValue| {
            let Ok(results) = js_sys::Reflect::get(&event, &JsValue::from_str("results")) else {
                return;
            };
            let length = count(&results, "length");
            // Everything before `resultIndex` the recogniser considers settled and will not send
            // again; re-reading from zero would duplicate every finalised phrase.
            let from = count(&event, "resultIndex");

            let mut interim = String::new();
            for index in from..length {
                let Ok(result) = js_sys::Reflect::get_u32(&results, index) else {
                    continue;
                };
                let Ok(alternative) = js_sys::Reflect::get_u32(&result, 0) else {
                    continue;
                };
                let Some(text) =
                    js_sys::Reflect::get(&alternative, &JsValue::from_str("transcript"))
                        .ok()
                        .and_then(|v| v.as_string())
                else {
                    continue;
                };
                let final_ = js_sys::Reflect::get(&result, &JsValue::from_str("isFinal"))
                    .ok()
                    .and_then(|v| v.as_bool())
                    .unwrap_or(false);
                if final_ {
                    committed.borrow_mut().push_str(&text);
                } else {
                    interim.push_str(&text);
                }
            }
            let heard = format!("{}{interim}", committed.borrow());
            value.set(join(&base, heard.trim()));
        })
    };

    let on_error = Closure::<dyn FnMut(JsValue)>::new(move |event: JsValue| {
        let code = js_sys::Reflect::get(&event, &JsValue::from_str("error"))
            .ok()
            .and_then(|v| v.as_string())
            .unwrap_or_default();
        state.set(match code.as_str() {
            // The one the user can act on, and the one a browser is most likely to raise.
            "not-allowed" | "service-not-allowed" => MicState::Blocked(
                "The microphone is blocked — allow it for this site in the browser's settings"
                    .to_string(),
            ),
            // Hearing nothing is not a failure worth latching the button for.
            "no-speech" | "aborted" => MicState::Idle,
            other => MicState::Blocked(format!("the recogniser stopped: {other}")),
        });
    });

    // `onend` fires however recognition ended — stopped, timed out, or failed — so it is the one
    // place that reliably returns the button to Idle.
    let on_end = Closure::<dyn FnMut(JsValue)>::new(move |_: JsValue| {
        if state.get_untracked() == MicState::Listening {
            state.set(MicState::Idle);
        }
    });

    set(&recognition, "onresult", on_result.as_ref());
    set(&recognition, "onerror", on_error.as_ref());
    set(&recognition, "onend", on_end.as_ref());

    // Leaked on purpose, and this is the load-bearing line.
    //
    // Every one of these events arrives *after* the press that ends dictation: `stop()` is
    // asynchronous, and the recogniser still owes a final `onresult` and an `onend`. Holding the
    // closures in the `Session` meant they were dropped the moment the session was taken to be
    // stopped — and a dropped `Closure` throws when JavaScript calls it. So `onend` never ran, the
    // button never left Listening, and with the session already taken there was nothing left for a
    // second press to stop: dictation could be started and then never stopped.
    //
    // Three small closures per dictation is the price, and it is the right one to pay.
    on_result.forget();
    on_error.forget();
    on_end.forget();

    call_method(&recognition, "start");

    Ok(Session::Browser { recognition })
}

/// Record a clip and, on stop, send it to the server to be transcribed.
fn start_recording(
    value: RwSignal<String>,
    state: RwSignal<MicState>,
    engine: String,
) -> Result<Session, String> {
    let media_devices = window()
        .navigator()
        .media_devices()
        .map_err(|_| "this browser exposes no microphone".to_string())?;

    let constraints = MediaStreamConstraints::new();
    constraints.set_audio(&JsValue::TRUE);
    let request = media_devices
        .get_user_media_with_constraints(&constraints)
        .map_err(|_| "the microphone could not be opened".to_string())?;

    let mime = CONTAINERS
        .iter()
        .find(|candidate| MediaRecorder::is_type_supported(candidate))
        .copied()
        .ok_or_else(|| "this browser records no audio format the server accepts".to_string())?;

    // Permission is a promise, and a `Session` is wanted now. So the button goes to Listening on
    // the caller's return and the recorder is attached when the user answers the prompt; pressing
    // stop before then finds no session and simply resets, which is the right outcome for a
    // recording that never began.
    let started: Rc<RefCell<Option<MediaRecorder>>> = Rc::new(RefCell::new(None));
    let handoff = Rc::clone(&started);
    let base = value.get_untracked();

    spawn_local(async move {
        let Ok(stream) = JsFuture::from(request).await else {
            state.set(MicState::Blocked(
                "The microphone is blocked — allow it for this site in the browser's settings"
                    .to_string(),
            ));
            return;
        };
        let stream = stream.unchecked_into::<MediaStream>();

        let options = MediaRecorderOptions::new();
        options.set_mime_type(mime);
        let Ok(recorder) =
            MediaRecorder::new_with_media_stream_and_media_recorder_options(&stream, &options)
        else {
            state.set(MicState::Blocked(
                "the recorder would not start".to_string(),
            ));
            return;
        };

        let chunks: Rc<RefCell<Vec<Blob>>> = Rc::new(RefCell::new(Vec::new()));
        let on_data = {
            let chunks = Rc::clone(&chunks);
            Closure::<dyn FnMut(JsValue)>::new(move |event: JsValue| {
                if let Some(blob) = event.dyn_ref::<BlobEvent>().and_then(BlobEvent::data)
                    && blob.size() > 0.0
                {
                    chunks.borrow_mut().push(blob);
                }
            })
        };

        let on_stop = {
            let chunks = Rc::clone(&chunks);
            let stream = stream.clone();
            Closure::<dyn FnMut(JsValue)>::new(move |_: JsValue| {
                // Release the microphone before the upload, not after: the browser's recording
                // indicator stays lit while any track is live, and leaving it on through a slow
                // transcription reads as still listening.
                for track in stream.get_tracks().iter() {
                    if let Ok(track) = track.dyn_into::<web_sys::MediaStreamTrack>() {
                        track.stop();
                    }
                }

                let parts = js_sys::Array::new();
                for blob in chunks.borrow().iter() {
                    parts.push(blob);
                }
                let bag = BlobPropertyBag::new();
                bag.set_type(mime);
                let Ok(clip) = Blob::new_with_blob_sequence_and_options(&parts, &bag) else {
                    state.set(MicState::Idle);
                    return;
                };
                if clip.size() <= 0.0 {
                    // Nothing was captured — a press and an immediate second press. Not an error.
                    state.set(MicState::Idle);
                    return;
                }

                state.set(MicState::Working);
                upload(clip, mime, engine.clone(), base.clone(), value, state);
            })
        };

        recorder.set_ondataavailable(Some(on_data.as_ref().unchecked_ref()));
        recorder.set_onstop(Some(on_stop.as_ref().unchecked_ref()));
        // The handlers must outlive this task; the recorder holds the only reference that matters
        // and is dropped when the session is.
        on_data.forget();
        on_stop.forget();

        if recorder.start().is_err() {
            state.set(MicState::Blocked(
                "the recorder would not start".to_string(),
            ));
            return;
        }
        *handoff.borrow_mut() = Some(recorder);
    });

    Ok(Session::Recording(started))
}

/// Read the finished clip and hand it to the server, then write what came back into the composer.
///
/// `base` is the box's text from before dictation began rather than its text now, so a transcript
/// that lands late cannot append itself twice or swallow what was typed while waiting.
fn upload(
    clip: Blob,
    mime: &'static str,
    engine: String,
    base: String,
    value: RwSignal<String>,
    state: RwSignal<MicState>,
) {
    spawn_local(async move {
        let Ok(buffer) = JsFuture::from(clip.array_buffer()).await else {
            state.set(MicState::Blocked(
                "the recording could not be read".to_string(),
            ));
            return;
        };
        let bytes = js_sys::Uint8Array::new(&buffer).to_vec();
        match fetch::transcribe(&engine, mime, &bytes).await {
            Ok(transcript) => {
                let heard = transcript.text.trim();
                if !heard.is_empty() {
                    value.set(join(&base, heard));
                }
                state.set(MicState::Idle);
            }
            // The server's message names the provider and its complaint (a bad key, a rate
            // limit), which is what the user needs; it is shown rather than flattened to
            // "transcription failed".
            Err(why) => state.set(MicState::Blocked(why)),
        }
    });
}

/// Append `heard` to whatever was already typed, separated by a single space.
fn join(base: &str, heard: &str) -> String {
    let base = base.trim_end();
    if base.is_empty() {
        heard.to_string()
    } else if heard.is_empty() {
        base.to_string()
    } else {
        format!("{base} {heard}")
    }
}

/// The page's language, so the recogniser is not left guessing at an accent.
fn document_language() -> Option<String> {
    window()
        .navigator()
        .language()
        .filter(|lang| !lang.is_empty())
}

fn set(target: &JsValue, name: &str, value: &JsValue) {
    let _ = js_sys::Reflect::set(target, &JsValue::from_str(name), value);
}

fn number(target: &JsValue, name: &str) -> Option<f64> {
    js_sys::Reflect::get(target, &JsValue::from_str(name))
        .ok()
        .and_then(|v| v.as_f64())
}

/// A count or index property, which JavaScript keeps as an `f64` like every other number.
///
/// The guards are what make the conversion total rather than merely likely: a value that is not
/// finite, is negative, or is past `u32::MAX` is not an index into a list of recognised phrases,
/// and reading it as one would be worse than reading it as none.
#[expect(
    clippy::cast_possible_truncation,
    clippy::cast_sign_loss,
    reason = "the range checks immediately above make the cast exact"
)]
fn count(target: &JsValue, name: &str) -> u32 {
    let raw = number(target, name).unwrap_or(0.0);
    if !raw.is_finite() || raw <= 0.0 {
        return 0;
    }
    if raw >= f64::from(u32::MAX) {
        return u32::MAX;
    }
    raw as u32
}

/// Call a no-argument method by name, ignoring both a missing method and a throw. Both are
/// outcomes this module has nothing better to do about than carry on.
fn call_method(target: &JsValue, name: &str) {
    if let Ok(method) = js_sys::Reflect::get(target, &JsValue::from_str(name))
        && let Ok(method) = method.dyn_into::<js_sys::Function>()
    {
        let _ = method.call0(target);
    }
}

fn storage() -> Option<web_sys::Storage> {
    window().local_storage().ok().flatten()
}

fn stored_engine() -> Option<String> {
    storage()?
        .get_item(ENGINE_KEY)
        .ok()
        .flatten()
        .filter(|id| !id.is_empty())
}

fn remember_engine(id: &str) {
    if let Some(storage) = storage() {
        let _ = storage.set_item(ENGINE_KEY, id);
    }
}

fn window() -> web_sys::Window {
    leptos::prelude::window()
}

/// A live voice-agent call's handles, held so a press — or the agent finishing — can end it
/// cleanly: stop the microphone (or the browser keeps its recording dot lit), close the transport,
/// and release audio playback resources.
enum RealtimeLive {
    WebRtc {
        pc: RtcPeerConnection,
        channel: Rc<RefCell<Option<RtcDataChannel>>>,
        is_gemini: bool,
        audio: HtmlMediaElement,
        mic: MediaStream,
    },
    WebSocket {
        ws: WebSocket,
        audio_ctx: AudioContext,
        processor: ScriptProcessorNode,
        active_sources: Rc<RefCell<Vec<AudioBufferSourceNode>>>,
        mic: MediaStream,
    },
}

impl RealtimeLive {
    fn teardown(self) {
        match self {
            Self::WebRtc {
                pc,
                channel,
                is_gemini,
                audio,
                mic,
            } => {
                if is_gemini
                    && let Some(ch) = channel.borrow().as_ref()
                    && ch.ready_state() == RtcDataChannelState::Open
                {
                    let _ = ch.send_with_str(GEMINI_COMPLETE_EVENT);
                }
                stop_tracks(&mic);
                pc.close();
                audio.set_src_object(None);
                audio.remove();
            }
            Self::WebSocket {
                ws,
                audio_ctx,
                processor,
                active_sources,
                mic,
            } => {
                processor.set_onaudioprocess(None);
                let _ = processor.disconnect();
                clear_scheduled_sources(&active_sources);
                let _ = ws.close_with_code_and_reason(1000, "ended");
                stop_tracks(&mic);
                let _ = audio_ctx.close();
            }
        }
    }
}

fn clear_scheduled_sources(active_sources: &Rc<RefCell<Vec<AudioBufferSourceNode>>>) {
    for src in active_sources.borrow_mut().drain(..) {
        let _ = src.stop();
    }
}

/// Stop every track of a stream — what actually releases the microphone.
fn stop_tracks(stream: &MediaStream) {
    for track in stream.get_tracks().iter() {
        if let Ok(track) = track.dyn_into::<MediaStreamTrack>() {
            track.stop();
        }
    }
}

/// Open a real-time voice conversation with the chosen provider and, when it settles on a message,
/// send it.
fn start_agent(state: RwSignal<MicState>, chat: AgentChat, provider: Option<String>) -> Session {
    // The context is read now, at press time, so it is the freshest transcript.
    let agent = chat.agent.get_untracked();
    let context = chat.context.get_untracked();
    let commit = chat.commit;

    let live: Rc<RefCell<Option<RealtimeLive>>> = Rc::new(RefCell::new(None));
    let done = Rc::new(Cell::new(false));
    let live_task = Rc::clone(&live);
    let done_task = Rc::clone(&done);

    spawn_local(async move {
        if let Err(why) = open_agent_call(
            state,
            provider.as_deref(),
            &agent,
            &context,
            commit,
            &live_task,
            &done_task,
        )
        .await
        {
            // Only latch the failure if a stop has not already ended the call and moved the button.
            if !done_task.get() {
                state.set(MicState::Blocked(why));
            }
        }
    });

    Session::Realtime { live, done }
}

/// Parsed inbound event from any supported live voice provider.
enum LiveEvent {
    Ignore,
    GeminiConnected,
    SessionUpdated,
    ElevenLabsMetadata {
        output_sample_rate: Option<u32>,
    },
    AudioBase64(String),
    InterruptAudio,
    Ping(i64),
    Commit {
        text: String,
        call_id: Option<String>,
    },
    Error(String),
    Ended,
}

fn is_gemini_provider(provider: &str) -> bool {
    provider == "gemini" || provider == "gemini-duplex"
}

fn build_commit_tool_ack(provider: &str, call_id: &str) -> Option<String> {
    if call_id.is_empty() {
        return None;
    }
    if is_gemini_provider(provider) {
        return Some(
            serde_json::json!({
                "event_type": "function_result",
                "call_id": call_id,
                "name": "commit_reply",
                "is_error": false,
                "result": { "sent": true }
            })
            .to_string(),
        );
    }
    match provider {
        "elevenlabs" => Some(
            serde_json::json!({
                "type": "client_tool_result",
                "tool_call_id": call_id,
                "result": "Message sent to the chat.",
                "is_error": false
            })
            .to_string(),
        ),
        "deepgram" => Some(
            serde_json::json!({
                "type": "FunctionCallResponse",
                "id": call_id,
                "name": "commit_reply",
                "content": r#"{"sent":true}"#
            })
            .to_string(),
        ),
        "ultravox" => Some(
            serde_json::json!({
                "type": "client_tool_result",
                "invocationId": call_id,
                "result": "Message sent to the chat."
            })
            .to_string(),
        ),
        _ => None,
    }
}

/// The body of a voice-agent call, from credential minting to live transport.
async fn open_agent_call(
    state: RwSignal<MicState>,
    provider: Option<&str>,
    agent: &Option<String>,
    context: &str,
    commit: Callback<String>,
    live: &Rc<RefCell<Option<RealtimeLive>>>,
    done: &Rc<Cell<bool>>,
) -> Result<(), String> {
    // 1. A short-lived credential for this one call, and where to use it.
    let session = fetch::realtime_session(provider, agent.as_deref(), context).await?;
    if done.get() {
        return Ok(());
    }

    // 2. The microphone.
    let media_devices = window()
        .navigator()
        .media_devices()
        .map_err(|_| "this browser exposes no microphone".to_string())?;
    let constraints = MediaStreamConstraints::new();
    constraints.set_audio(&JsValue::TRUE);
    let request = media_devices
        .get_user_media_with_constraints(&constraints)
        .map_err(|_| "the microphone could not be opened".to_string())?;
    let mic = JsFuture::from(request)
        .await
        .map_err(|_| {
            "The microphone is blocked — allow it for this site in the browser's settings"
                .to_string()
        })?
        .unchecked_into::<MediaStream>();
    if done.get() {
        stop_tracks(&mic);
        return Ok(());
    }

    if session.transport == "websocket"
        || (!session.ws_url.is_empty() && session.webrtc_url.is_empty())
    {
        open_websocket_call(session, mic, state, commit, live, done).await
    } else {
        open_webrtc_call(session, mic, state, commit, live, done).await
    }
}

async fn open_webrtc_call(
    session: RealtimeSessionDto,
    mic: MediaStream,
    state: RwSignal<MicState>,
    commit: Callback<String>,
    live: &Rc<RefCell<Option<RealtimeLive>>>,
    done: &Rc<Cell<bool>>,
) -> Result<(), String> {
    let provider_id = session.provider.clone();
    let is_gemini = is_gemini_provider(&provider_id);
    let is_duplex = provider_id == "gemini-duplex";

    let pc =
        RtcPeerConnection::new().map_err(|_| "a WebRTC connection would not open".to_string())?;
    for track in mic.get_tracks().iter() {
        if let Ok(track) = track.dyn_into::<MediaStreamTrack>() {
            pc.add_track_0(&track, &mic);
        }
    }
    if is_gemini {
        let init = RtcRtpTransceiverInit::new();
        init.set_direction(RtcRtpTransceiverDirection::Recvonly);
        let _ = pc.add_transceiver_with_str_and_init("video", &init);
    }

    let audio = playback_element()?;
    {
        let audio = audio.clone();
        let ontrack = Closure::<dyn FnMut(JsValue)>::new(move |ev: JsValue| {
            let ev: RtcTrackEvent = ev.unchecked_into();
            if let Ok(stream) = ev.streams().get(0).dyn_into::<MediaStream>() {
                audio.set_src_object(Some(&stream));
                let _ = audio.play();
            } else if let Ok(stream) =
                MediaStream::new_with_tracks(&js_sys::Array::of1(&ev.track()))
            {
                audio.set_src_object(Some(&stream));
                let _ = audio.play();
            }
        });
        pc.set_ontrack(Some(ontrack.as_ref().unchecked_ref()));
        ontrack.forget();
    }

    let active_channel: Rc<RefCell<Option<RtcDataChannel>>> = Rc::new(RefCell::new(None));
    let greeted = Rc::new(Cell::new(false));
    let bind_channel = {
        let active_channel = Rc::clone(&active_channel);
        let greeted = Rc::clone(&greeted);
        let live = Rc::clone(live);
        let done = Rc::clone(done);
        let provider_id = provider_id.clone();
        Rc::new(move |channel: RtcDataChannel| {
            *active_channel.borrow_mut() = Some(channel.clone());
            if !is_gemini {
                let greeter = channel.clone();
                let greeted_open = Rc::clone(&greeted);
                let on_open = Closure::<dyn FnMut(JsValue)>::new(move |_: JsValue| {
                    if !greeted_open.replace(true) {
                        let _ = greeter.send_with_str(OPENAI_RESPONSE_CREATE);
                    }
                });
                channel.set_onopen(Some(on_open.as_ref().unchecked_ref()));
                on_open.forget();
            }
            let live = Rc::clone(&live);
            let done = Rc::clone(&done);
            let greeted_msg = Rc::clone(&greeted);
            let msg_channel = channel.clone();
            let provider_msg = provider_id.clone();
            let on_message = Closure::<dyn FnMut(JsValue)>::new(move |ev: JsValue| {
                if done.get() {
                    return;
                }
                let ev: MessageEvent = ev.unchecked_into();
                let Some(raw) = ev.data().as_string() else {
                    return;
                };
                match parse_live_event(&provider_msg, &raw) {
                    LiveEvent::GeminiConnected => {
                        if !is_duplex && !greeted_msg.replace(true) {
                            let _ = msg_channel.send_with_str(GEMINI_GREETING_EVENT);
                        }
                    }
                    LiveEvent::Commit { text, call_id } => {
                        if let Some(call_id) = call_id
                            && let Some(ack) = build_commit_tool_ack(&provider_msg, &call_id)
                            && msg_channel.ready_state() == RtcDataChannelState::Open
                        {
                            let _ = msg_channel.send_with_str(&ack);
                        }
                        done.set(true);
                        commit.run(text);
                        if let Some(call) = live.borrow_mut().take() {
                            call.teardown();
                        }
                        state.set(MicState::Idle);
                    }
                    LiveEvent::Error(why) => {
                        done.set(true);
                        if let Some(call) = live.borrow_mut().take() {
                            call.teardown();
                        }
                        state.set(MicState::Blocked(why));
                    }
                    LiveEvent::Ended => {
                        done.set(true);
                        if let Some(call) = live.borrow_mut().take() {
                            call.teardown();
                        }
                        state.set(MicState::Idle);
                    }
                    _ => {}
                }
            });
            channel.set_onmessage(Some(on_message.as_ref().unchecked_ref()));
            on_message.forget();
        })
    };

    let channel_label = if is_gemini { "events" } else { "oai-events" };
    let channel = pc.create_data_channel(channel_label);
    bind_channel(channel);
    if is_gemini {
        let bind_incoming = Rc::clone(&bind_channel);
        let done_dc = Rc::clone(done);
        let on_dc = Closure::<dyn FnMut(JsValue)>::new(move |ev: JsValue| {
            if done_dc.get() {
                return;
            }
            let ev: RtcDataChannelEvent = ev.unchecked_into();
            let incoming = ev.channel();
            let label = incoming.label();
            if label.is_empty() || label == "events" {
                bind_incoming(incoming);
            }
        });
        pc.set_ondatachannel(Some(on_dc.as_ref().unchecked_ref()));
        on_dc.forget();
    }

    let offer = JsFuture::from(pc.create_offer())
        .await
        .map_err(|_| "the call could not be set up".to_string())?
        .unchecked_into::<RtcSessionDescriptionInit>();
    let offer_sdp = offer
        .get_sdp()
        .ok_or_else(|| "the call produced no offer".to_string())?;
    JsFuture::from(pc.set_local_description(&offer))
        .await
        .map_err(|_| "the call could not be set up".to_string())?;

    let answer_sdp = open_call(&session, offer_sdp).await?;
    if done.get() {
        RealtimeLive::WebRtc {
            pc,
            channel: active_channel,
            is_gemini,
            audio,
            mic,
        }
        .teardown();
        return Ok(());
    }

    let answer = RtcSessionDescriptionInit::new(RtcSdpType::Answer);
    answer.set_sdp(&answer_sdp);
    JsFuture::from(pc.set_remote_description(&answer))
        .await
        .map_err(|_| {
            format!(
                "{}'s answer was not usable",
                if is_gemini { "Gemini" } else { "OpenAI" }
            )
        })?;

    if done.get() {
        RealtimeLive::WebRtc {
            pc,
            channel: active_channel,
            is_gemini,
            audio,
            mic,
        }
        .teardown();
        return Ok(());
    }
    *live.borrow_mut() = Some(RealtimeLive::WebRtc {
        pc,
        channel: active_channel,
        is_gemini,
        audio,
        mic,
    });
    Ok(())
}

/// Linearly resample mono Float32 samples into little-endian Int16 PCM bytes at `target_rate`.
#[expect(
    clippy::cast_possible_truncation,
    clippy::cast_sign_loss,
    clippy::cast_precision_loss,
    reason = "audio sample conversion and bounded index interpolation"
)]
fn resample_to_pcm16_bytes(input: &[f32], input_rate: f32, target_rate: u32) -> Vec<u8> {
    if input.is_empty() || input_rate <= 0.0 || target_rate == 0 {
        return Vec::new();
    }
    let ratio = f64::from(input_rate) / f64::from(target_rate);
    let out_len = ((input.len() as f64) / ratio).floor() as usize;
    let mut bytes = Vec::with_capacity(out_len * 2);
    for i in 0..out_len {
        let pos = (i as f64) * ratio;
        let idx = (pos.floor() as usize).min(input.len() - 1);
        let next = (idx + 1).min(input.len() - 1);
        let frac = (pos - (idx as f64)) as f32;
        let sample = (input[idx] + (input[next] - input[idx]) * frac).clamp(-1.0, 1.0);
        let pcm = if sample < 0.0 {
            (sample * 32768.0).round() as i16
        } else {
            (sample * 32767.0).round() as i16
        };
        bytes.extend_from_slice(&pcm.to_le_bytes());
    }
    bytes
}

fn bytes_to_base64(bytes: &[u8]) -> Option<String> {
    let mut binary = String::with_capacity(bytes.len());
    for &b in bytes {
        binary.push(char::from(b));
    }
    window().btoa(&binary).ok()
}

fn base64_to_bytes(b64: &str) -> Option<Vec<u8>> {
    let binary = window().atob(b64).ok()?;
    Some(binary.chars().map(|c| c as u8).collect())
}

fn schedule_pcm16_playback(
    audio_ctx: &AudioContext,
    active_sources: &Rc<RefCell<Vec<AudioBufferSourceNode>>>,
    next_play_at: &Rc<Cell<f64>>,
    bytes: &[u8],
    sample_rate: u32,
) {
    let sample_count = bytes.len() / 2;
    if sample_count == 0 || sample_rate == 0 {
        return;
    }
    #[expect(
        clippy::cast_possible_truncation,
        reason = "audio chunk lengths fit in u32"
    )]
    let Ok(buffer) = audio_ctx.create_buffer(1, sample_count as u32, sample_rate as f32) else {
        return;
    };
    let mut floats = Vec::with_capacity(sample_count);
    for chunk in bytes.chunks_exact(2) {
        let sample = i16::from_le_bytes([chunk[0], chunk[1]]);
        floats.push(f32::from(sample) / 32768.0);
    }
    if buffer.copy_to_channel(&floats, 0).is_err() {
        return;
    }
    let Ok(source) = audio_ctx.create_buffer_source() else {
        return;
    };
    source.set_buffer(Some(&buffer));
    if source
        .connect_with_audio_node(&audio_ctx.destination())
        .is_err()
    {
        return;
    }
    let now = audio_ctx.current_time();
    let start_at = (now + 0.02).max(next_play_at.get());
    next_play_at.set(start_at + buffer.duration());
    let _ = source.start_with_when(start_at);
    let mut list = active_sources.borrow_mut();
    if list.len() > 64 {
        list.drain(0..32);
    }
    list.push(source);
}

async fn open_websocket_call(
    session: RealtimeSessionDto,
    mic: MediaStream,
    state: RwSignal<MicState>,
    commit: Callback<String>,
    live: &Rc<RefCell<Option<RealtimeLive>>>,
    done: &Rc<Cell<bool>>,
) -> Result<(), String> {
    let provider_id = session.provider.clone();
    let input_rate = session.input_sample_rate.unwrap_or(16_000);
    let output_rate = Rc::new(Cell::new(session.output_sample_rate.unwrap_or(24_000)));

    let audio_ctx =
        AudioContext::new().map_err(|_| "this browser could not open Web Audio".to_string())?;
    if let Ok(resume) = audio_ctx.resume() {
        let _ = JsFuture::from(resume).await;
    }
    if done.get() {
        stop_tracks(&mic);
        let _ = audio_ctx.close();
        return Ok(());
    }

    let ws = if session.ws_protocols.is_empty() {
        WebSocket::new(&session.ws_url)
    } else {
        let protos = js_sys::Array::new();
        for p in &session.ws_protocols {
            protos.push(&JsValue::from_str(p));
        }
        WebSocket::new_with_str_sequence(&session.ws_url, &protos)
    }
    .map_err(|_| format!("could not open {} live socket", provider_id))?;
    ws.set_binary_type(BinaryType::Arraybuffer);

    let active_sources: Rc<RefCell<Vec<AudioBufferSourceNode>>> = Rc::new(RefCell::new(Vec::new()));
    let next_play_at = Rc::new(Cell::new(0.0_f64));
    let opened = Rc::new(Cell::new(false));
    let deferred_events: Rc<RefCell<Vec<String>>> = Rc::new(RefCell::new(Vec::new()));

    // Wire outbound mic PCM16 capture.
    let mic_source = audio_ctx
        .create_media_stream_source(&mic)
        .map_err(|_| "could not attach microphone to Web Audio".to_string())?;
    let processor = audio_ctx
        .create_script_processor_with_buffer_size_and_number_of_input_channels_and_number_of_output_channels(
            2048, 1, 1,
        )
        .map_err(|_| "could not create audio capture processor".to_string())?;
    let silent = audio_ctx
        .create_gain()
        .map_err(|_| "could not create audio gain node".to_string())?;
    silent.gain().set_value(0.0);
    let _ = mic_source.connect_with_audio_node(&processor);
    let _ = processor.connect_with_audio_node(&silent);
    let _ = silent.connect_with_audio_node(&audio_ctx.destination());

    {
        let ws_send = ws.clone();
        let done_cap = Rc::clone(done);
        let provider_cap = provider_id.clone();
        let ctx_rate = audio_ctx.sample_rate();
        let on_audio = Closure::<dyn FnMut(JsValue)>::new(move |ev: JsValue| {
            if done_cap.get() || ws_send.ready_state() != WebSocket::OPEN {
                return;
            }
            let ev: AudioProcessingEvent = ev.unchecked_into();
            let Ok(input_buf) = ev.input_buffer() else {
                return;
            };
            let Ok(channel) = input_buf.get_channel_data(0) else {
                return;
            };
            let pcm_bytes = resample_to_pcm16_bytes(&channel, ctx_rate, input_rate);
            if pcm_bytes.is_empty() {
                return;
            }
            if provider_cap == "xai" {
                if let Some(b64) = bytes_to_base64(&pcm_bytes) {
                    let msg = serde_json::json!({
                        "type": "input_audio_buffer.append",
                        "audio": b64
                    })
                    .to_string();
                    let _ = ws_send.send_with_str(&msg);
                }
            } else if provider_cap == "elevenlabs" {
                if let Some(b64) = bytes_to_base64(&pcm_bytes) {
                    let msg = serde_json::json!({ "user_audio_chunk": b64 }).to_string();
                    let _ = ws_send.send_with_str(&msg);
                }
            } else {
                let _ = ws_send.send_with_u8_array(&pcm_bytes);
            }
        });
        processor.set_onaudioprocess(Some(on_audio.as_ref().unchecked_ref()));
        on_audio.forget();
    }

    // On open: send initial setup events.
    {
        let ws_open = ws.clone();
        let done_open = Rc::clone(done);
        let opened_flag = Rc::clone(&opened);
        let deferred = Rc::clone(&deferred_events);
        let init_events: Vec<String> = session
            .initial_events
            .iter()
            .map(serde_json::Value::to_string)
            .collect();
        let is_xai = provider_id == "xai";
        let on_open = Closure::<dyn FnMut(JsValue)>::new(move |_: JsValue| {
            if done_open.get() {
                return;
            }
            opened_flag.set(true);
            if is_xai && init_events.len() > 1 {
                let _ = ws_open.send_with_str(&init_events[0]);
                *deferred.borrow_mut() = init_events[1..].to_vec();
            } else {
                for ev in &init_events {
                    let _ = ws_open.send_with_str(ev);
                }
            }
        });
        ws.set_onopen(Some(on_open.as_ref().unchecked_ref()));
        on_open.forget();
    }

    // On message: play binary/base64 audio, handle interrupts/pings/tool calls/errors.
    {
        let ws_msg = ws.clone();
        let audio_ctx_msg = audio_ctx.clone();
        let active_sources_msg = Rc::clone(&active_sources);
        let next_play_msg = Rc::clone(&next_play_at);
        let output_rate_msg = Rc::clone(&output_rate);
        let deferred_msg = Rc::clone(&deferred_events);
        let live_msg = Rc::clone(live);
        let done_msg = Rc::clone(done);
        let provider_msg = provider_id.clone();
        let on_message = Closure::<dyn FnMut(JsValue)>::new(move |ev: JsValue| {
            if done_msg.get() {
                return;
            }
            let ev: MessageEvent = ev.unchecked_into();
            let data = ev.data();
            if let Ok(buf) = data.clone().dyn_into::<js_sys::ArrayBuffer>() {
                let bytes = js_sys::Uint8Array::new(&buf).to_vec();
                schedule_pcm16_playback(
                    &audio_ctx_msg,
                    &active_sources_msg,
                    &next_play_msg,
                    &bytes,
                    output_rate_msg.get(),
                );
                return;
            }
            let Some(raw) = data.as_string() else {
                return;
            };
            match parse_live_event(&provider_msg, &raw) {
                LiveEvent::ElevenLabsMetadata {
                    output_sample_rate: Some(rate),
                } => {
                    output_rate_msg.set(rate);
                }
                LiveEvent::SessionUpdated => {
                    for ev in deferred_msg.borrow_mut().drain(..) {
                        let _ = ws_msg.send_with_str(&ev);
                    }
                }
                LiveEvent::Ping(event_id) => {
                    let pong =
                        serde_json::json!({ "type": "pong", "event_id": event_id }).to_string();
                    let _ = ws_msg.send_with_str(&pong);
                }
                LiveEvent::InterruptAudio => {
                    clear_scheduled_sources(&active_sources_msg);
                    next_play_msg.set(0.0);
                }
                LiveEvent::AudioBase64(b64) => {
                    if let Some(bytes) = base64_to_bytes(&b64) {
                        schedule_pcm16_playback(
                            &audio_ctx_msg,
                            &active_sources_msg,
                            &next_play_msg,
                            &bytes,
                            output_rate_msg.get(),
                        );
                    }
                }
                LiveEvent::Commit { text, call_id } => {
                    if let Some(call_id) = call_id
                        && let Some(ack) = build_commit_tool_ack(&provider_msg, &call_id)
                        && ws_msg.ready_state() == WebSocket::OPEN
                    {
                        let _ = ws_msg.send_with_str(&ack);
                    }
                    done_msg.set(true);
                    commit.run(text);
                    if let Some(call) = live_msg.borrow_mut().take() {
                        call.teardown();
                    }
                    state.set(MicState::Idle);
                }
                LiveEvent::Error(why) => {
                    done_msg.set(true);
                    if let Some(call) = live_msg.borrow_mut().take() {
                        call.teardown();
                    }
                    state.set(MicState::Blocked(why));
                }
                LiveEvent::Ended => {
                    done_msg.set(true);
                    if let Some(call) = live_msg.borrow_mut().take() {
                        call.teardown();
                    }
                    state.set(MicState::Idle);
                }
                _ => {}
            }
        });
        ws.set_onmessage(Some(on_message.as_ref().unchecked_ref()));
        on_message.forget();
    }

    // On close / error: clean up and report failure if closed abnormally before opening.
    {
        let live_close = Rc::clone(live);
        let done_close = Rc::clone(done);
        let opened_close = Rc::clone(&opened);
        let on_close = Closure::<dyn FnMut(JsValue)>::new(move |ev: JsValue| {
            if done_close.get() {
                return;
            }
            done_close.set(true);
            if let Some(call) = live_close.borrow_mut().take() {
                call.teardown();
            }
            let ev: CloseEvent = ev.unchecked_into();
            let reason = ev.reason();
            if !opened_close.get() {
                let msg = if reason.is_empty() {
                    format!("Live voice socket closed ({})", ev.code())
                } else {
                    reason
                };
                state.set(MicState::Blocked(msg));
            } else if ev.code() != 1000 && !reason.is_empty() {
                state.set(MicState::Blocked(reason));
            } else {
                state.set(MicState::Idle);
            }
        });
        ws.set_onclose(Some(on_close.as_ref().unchecked_ref()));
        on_close.forget();
    }

    if done.get() {
        RealtimeLive::WebSocket {
            ws,
            audio_ctx,
            processor,
            active_sources,
            mic,
        }
        .teardown();
        return Ok(());
    }
    *live.borrow_mut() = Some(RealtimeLive::WebSocket {
        ws,
        audio_ctx,
        processor,
        active_sources,
        mic,
    });
    Ok(())
}

/// POST the SDP offer to the live provider with the ephemeral credential, and return the answer SDP.
async fn open_call(session: &RealtimeSessionDto, offer_sdp: String) -> Result<String, String> {
    let is_gemini = is_gemini_provider(&session.provider);
    let label = if is_gemini { "Gemini" } else { "OpenAI" };
    let mut backed_off = false;
    loop {
        let req = if is_gemini {
            let payload = serde_json::json!({ "offer_sdp": &offer_sdp }).to_string();
            Request::post(&session.webrtc_url)
                .header("x-goog-api-key", &session.client_secret)
                .header("content-type", "application/json")
                .body(payload)
        } else {
            Request::post(&session.webrtc_url)
                .header(
                    "authorization",
                    &format!("Bearer {}", session.client_secret),
                )
                .header("content-type", "application/sdp")
                .body(offer_sdp.clone())
        };
        let resp = req
            .map_err(|e| format!("the SDP request would not build: {e}"))?
            .send()
            .await
            .map_err(|e| format!("{label} could not be reached: {e}"))?;
        let ok = resp.ok();
        let status = resp.status();
        let body = resp
            .text()
            .await
            .map_err(|e| format!("reading {label}'s answer failed: {e}"))?;
        if ok {
            if !is_gemini {
                return Ok(body);
            }
            let json: serde_json::Value = serde_json::from_str(&body)
                .map_err(|e| format!("Gemini's WebRTC answer was not JSON: {e}"))?;
            return json
                .get("answer_sdp")
                .and_then(serde_json::Value::as_str)
                .filter(|sdp| !sdp.is_empty())
                .map(str::to_string)
                .ok_or_else(|| "Gemini's WebRTC answer was missing answer_sdp".to_string());
        }
        let (code, message) = provider_error(&body);
        let out_of_credits = matches!(
            code.as_deref(),
            Some("insufficient_quota" | "credit_balance_exhausted" | "RESOURCE_EXHAUSTED")
        );
        if status == 429 && !out_of_credits && !backed_off {
            backed_off = true;
            gloo_timers::future::TimeoutFuture::new(1500).await;
            continue;
        }
        return Err(format!("{label} ({status}): {message}"));
    }
}

/// The provider's own error message (and `code`/`status`, when it names one) dug out of an error body.
fn provider_error(body: &str) -> (Option<String>, String) {
    if let Ok(value) = serde_json::from_str::<serde_json::Value>(body) {
        let error = value.get("error");
        let code = error
            .and_then(|e| e.get("code").or_else(|| e.get("status")))
            .and_then(serde_json::Value::as_str)
            .map(str::to_string);
        if let Some(message) = error
            .and_then(|e| e.get("message"))
            .and_then(serde_json::Value::as_str)
        {
            return (code, message.to_string());
        }
    }
    (None, body.chars().take(200).collect())
}

fn elevenlabs_pcm_rate(format: &str) -> Option<u32> {
    format
        .trim()
        .strip_prefix("pcm_")
        .and_then(|rate| rate.parse::<u32>().ok())
        .filter(|&rate| rate > 0)
}

/// Parse one inbound JSON control/event message across all supported live voice providers.
fn parse_live_event(provider: &str, raw: &str) -> LiveEvent {
    let Ok(event) = serde_json::from_str::<serde_json::Value>(raw) else {
        return LiveEvent::Ignore;
    };

    if is_gemini_provider(provider) {
        let Some(kind) = event.get("event_type").and_then(serde_json::Value::as_str) else {
            return LiveEvent::Ignore;
        };
        return match kind {
            "interaction.connected" => LiveEvent::GeminiConnected,
            "interaction.completed" | "interaction.cancelled" => LiveEvent::Ended,
            "error" => {
                let message = event
                    .pointer("/error/message")
                    .and_then(serde_json::Value::as_str)
                    .or_else(|| event.get("message").and_then(serde_json::Value::as_str))
                    .unwrap_or("Gemini Live reported an error");
                LiveEvent::Error(message.to_string())
            }
            "function_call"
                if event.get("name").and_then(serde_json::Value::as_str)
                    == Some("commit_reply") =>
            {
                let call_id = event
                    .get("call_id")
                    .and_then(serde_json::Value::as_str)
                    .map(str::to_string);
                if let Some(text) = event.get("arguments").and_then(text_from_value) {
                    LiveEvent::Commit { text, call_id }
                } else {
                    LiveEvent::Ignore
                }
            }
            _ => LiveEvent::Ignore,
        };
    }

    let kind = event
        .get("type")
        .and_then(serde_json::Value::as_str)
        .unwrap_or("");

    if provider == "elevenlabs" {
        return match kind {
            "conversation_initiation_metadata" => {
                let rate = event
                    .pointer("/conversation_initiation_metadata_event/agent_output_audio_format")
                    .and_then(serde_json::Value::as_str)
                    .and_then(elevenlabs_pcm_rate);
                LiveEvent::ElevenLabsMetadata {
                    output_sample_rate: rate,
                }
            }
            "audio" | "audio_event" => event
                .pointer("/audio_event/audio_base_64")
                .and_then(serde_json::Value::as_str)
                .map_or(LiveEvent::Ignore, |b64| {
                    LiveEvent::AudioBase64(b64.to_string())
                }),
            "interruption" => LiveEvent::InterruptAudio,
            "ping" => event
                .pointer("/ping_event/event_id")
                .and_then(serde_json::Value::as_i64)
                .map_or(LiveEvent::Ignore, LiveEvent::Ping),
            "client_tool_call" => {
                let call = event.get("client_tool_call").unwrap_or(&event);
                if call.get("tool_name").and_then(serde_json::Value::as_str) != Some("commit_reply")
                {
                    return LiveEvent::Ignore;
                }
                let call_id = call
                    .get("tool_call_id")
                    .and_then(serde_json::Value::as_str)
                    .map(str::to_string);
                call.get("parameters")
                    .and_then(text_from_value)
                    .map_or(LiveEvent::Ignore, |text| LiveEvent::Commit {
                        text,
                        call_id,
                    })
            }
            "error" => {
                let message = event
                    .get("message")
                    .or_else(|| event.get("error"))
                    .and_then(serde_json::Value::as_str)
                    .unwrap_or("ElevenLabs Live reported an error");
                LiveEvent::Error(message.to_string())
            }
            _ => LiveEvent::Ignore,
        };
    }

    if provider == "deepgram" {
        return match kind {
            "UserStartedSpeaking" => LiveEvent::InterruptAudio,
            "FunctionCallRequest" => {
                if let Some(list) = event.get("functions").and_then(serde_json::Value::as_array) {
                    for item in list {
                        if item.get("name").and_then(serde_json::Value::as_str)
                            == Some("commit_reply")
                            && let Some(text) = item.get("arguments").and_then(text_from_value)
                        {
                            let call_id = item
                                .get("id")
                                .and_then(serde_json::Value::as_str)
                                .map(str::to_string);
                            return LiveEvent::Commit { text, call_id };
                        }
                    }
                }
                LiveEvent::Ignore
            }
            "Error" | "error" => {
                let message = event
                    .get("description")
                    .or_else(|| event.get("message"))
                    .and_then(serde_json::Value::as_str)
                    .unwrap_or("Deepgram Voice reported an error");
                LiveEvent::Error(message.to_string())
            }
            _ => LiveEvent::Ignore,
        };
    }

    if provider == "ultravox" {
        return match kind {
            "playback_clear_buffer" => LiveEvent::InterruptAudio,
            "client_tool_invocation"
                if event.get("toolName").and_then(serde_json::Value::as_str)
                    == Some("commit_reply") =>
            {
                let call_id = event
                    .get("invocationId")
                    .and_then(serde_json::Value::as_str)
                    .map(str::to_string);
                event.get("parameters").and_then(text_from_value).map_or(
                    LiveEvent::Ignore,
                    |text| LiveEvent::Commit { text, call_id },
                )
            }
            "error" => {
                let message = event
                    .get("message")
                    .and_then(serde_json::Value::as_str)
                    .unwrap_or("Ultravox Live reported an error");
                LiveEvent::Error(message.to_string())
            }
            _ => LiveEvent::Ignore,
        };
    }

    // OpenAI Realtime & xAI Grok Voice
    match kind {
        "session.updated" => LiveEvent::SessionUpdated,
        "response.output_audio.delta" | "response.audio.delta" => event
            .get("delta")
            .and_then(serde_json::Value::as_str)
            .map_or(LiveEvent::Ignore, |b64| {
                LiveEvent::AudioBase64(b64.to_string())
            }),
        "input_audio_buffer.speech_started" => LiveEvent::InterruptAudio,
        "response.function_call_arguments.done" => {
            let named = event
                .get("name")
                .and_then(serde_json::Value::as_str)
                .is_none_or(|name| name == "commit_reply");
            if !named {
                return LiveEvent::Ignore;
            }
            event
                .get("arguments")
                .and_then(text_from_value)
                .map_or(LiveEvent::Ignore, |text| LiveEvent::Commit {
                    text,
                    call_id: None,
                })
        }
        "response.done" => {
            let Some(output) = event
                .pointer("/response/output")
                .and_then(serde_json::Value::as_array)
            else {
                return LiveEvent::Ignore;
            };
            output
                .iter()
                .find_map(|item| {
                    let is_commit = item.get("type").and_then(serde_json::Value::as_str)
                        == Some("function_call")
                        && item.get("name").and_then(serde_json::Value::as_str)
                            == Some("commit_reply");
                    if !is_commit {
                        return None;
                    }
                    item.get("arguments").and_then(text_from_value)
                })
                .map_or(LiveEvent::Ignore, |text| LiveEvent::Commit {
                    text,
                    call_id: None,
                })
        }
        "error" => {
            let message = event
                .pointer("/error/message")
                .and_then(serde_json::Value::as_str)
                .unwrap_or("Live voice agent reported an error");
            LiveEvent::Error(message.to_string())
        }
        _ => LiveEvent::Ignore,
    }
}

/// Extract the non-empty `text` field out of a `commit_reply` arguments value (either a JSON
/// object or a JSON-encoded string).
fn text_from_value(value: &serde_json::Value) -> Option<String> {
    if let Some(obj) = value.as_object() {
        return obj
            .get("text")
            .and_then(serde_json::Value::as_str)
            .map(str::to_string)
            .filter(|text| !text.trim().is_empty());
    }
    let raw = value.as_str()?;
    let parsed: serde_json::Value = serde_json::from_str(raw).ok()?;
    parsed
        .get("text")
        .and_then(serde_json::Value::as_str)
        .map(str::to_string)
        .filter(|text| !text.trim().is_empty())
}

/// A hidden `<audio>` appended to the page for OpenAI's voice to play through. Hidden because it is
/// an output, not a control; in the page rather than merely constructed because an autoplaying
/// media element off the DOM is treated inconsistently across browsers.
fn playback_element() -> Result<HtmlMediaElement, String> {
    let document = window()
        .document()
        .ok_or_else(|| "no document to attach playback to".to_string())?;
    let audio = document
        .create_element("audio")
        .map_err(|_| "the audio element would not be created".to_string())?
        .unchecked_into::<HtmlMediaElement>();
    audio.set_autoplay(true);
    let _ = audio.set_attribute("style", "display:none");
    if let Some(body) = document.body() {
        let _ = body.append_child(&audio);
    }
    Ok(audio)
}
