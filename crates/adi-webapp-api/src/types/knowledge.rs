use serde::{Deserialize, Serialize};

// ---------------------------------------------------------------- knowledge

/// One knowledge base, with what it holds. Counts come from the store's own status pass, so a
/// base that cannot be opened (a provider this build has never heard of) still lists — with its
/// error where the counts would be, rather than vanishing from the page.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct KnowledgeBaseDto {
    /// The written id: `global/runbooks`, `project:acme/notes`, `agent:solver/memory`.
    pub id: String,
    /// The isolation level: `global`, `project`, or `agent`.
    pub level: String,
    /// The owner id — a project id or an agent name; absent for a global base.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub owner: Option<String>,
    /// The base's name within its scope.
    pub name: String,
    /// Which backend provider holds it.
    pub provider: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    /// Whether this is an agent's own memory (`agent:<name>/memory`).
    #[serde(default)]
    pub memory: bool,
    pub notes: usize,
    /// How many notes have current vectors …
    pub embedded: usize,
    /// … and how many need embedding or re-embedding.
    pub stale: usize,
    /// Why the counts are missing, when they are.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    pub created_at: u64,
    pub updated_at: u64,
}

/// One storage provider a base can be held in.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct KnowledgeProviderDto {
    pub name: String,
    pub description: String,
}

/// `GET /api/knowledge` — every base, and what this build can hold one in.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct KnowledgeState {
    pub bases: Vec<KnowledgeBaseDto>,
    pub providers: Vec<KnowledgeProviderDto>,
    /// The embedding model, once one has been loaded. `None` means nothing has needed it yet —
    /// not that none is available, which is why the page says "not loaded" rather than "none".
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
}

/// One note. `body` is the whole note on a single-note read, and a preview in a list — the
/// page never has to ask which, because a list is never long enough to matter and a read is
/// always deliberate.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct KnowledgeNoteDto {
    pub id: String,
    pub base: String,
    pub title: String,
    pub body: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub tags: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source: Option<String>,
    /// Whether its vectors are current — a `false` here is what the page marks as "not embedded".
    #[serde(default)]
    pub embedded: bool,
    #[serde(default)]
    pub chunks: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    pub created_at: u64,
    pub updated_at: u64,
}

/// `POST /api/knowledge/notes` — the notes in one base.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct KnowledgeNotes {
    pub base: String,
    pub notes: Vec<KnowledgeNoteDto>,
}

/// One search result: the note, how well it matched, and which chunk of it did.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct KnowledgeHitDto {
    #[serde(flatten)]
    pub note: KnowledgeNoteDto,
    pub score: f32,
    #[serde(default)]
    pub chunk: u32,
}

/// `POST /api/knowledge/search` — what was asked, and what came back.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct KnowledgeResults {
    pub query: String,
    /// Whether this ranked by meaning (embeddings) or by words (full text).
    pub semantic: bool,
    /// The bases actually searched, so a result page can say what it covered.
    #[serde(default)]
    pub bases: Vec<String>,
    pub hits: Vec<KnowledgeHitDto>,
}

/// `POST /api/knowledge/search` request. An empty `bases` searches everything readable.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct KnowledgeSearch {
    pub query: String,
    #[serde(default)]
    pub bases: Vec<String>,
    #[serde(default)]
    pub limit: Option<usize>,
    /// Rank by words instead of by meaning — no model, no wait.
    #[serde(default)]
    pub text: bool,
}

/// A base by id — for status, delete, re-embed, and listing its notes.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct KnowledgeBaseRef {
    pub base: String,
    /// Listing only: keep the notes carrying every one of these tags.
    #[serde(default)]
    pub tags: Vec<String>,
    #[serde(default)]
    pub limit: Option<usize>,
}

/// `POST /api/knowledge/base/create`.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct NewKnowledgeBase {
    pub base: String,
    /// Which provider holds it; omitted means the default (sqlite).
    #[serde(default)]
    pub provider: Option<String>,
    #[serde(default)]
    pub description: Option<String>,
}

/// `POST /api/knowledge/note/add`.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct NewKnowledgeNote {
    pub base: String,
    pub title: String,
    #[serde(default)]
    pub body: String,
    #[serde(default)]
    pub tags: Vec<String>,
    #[serde(default)]
    pub source: Option<String>,
}

/// One note by id, within its base.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct KnowledgeNoteRef {
    pub base: String,
    pub id: String,
}

/// What a write to a note answers with: the note, and whether it came back searchable by
/// meaning. An unembedded note is still stored — the reason travels with the result rather than
/// failing the write, so the page can say so instead of the user finding out at search time.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct KnowledgeSaved {
    pub note: KnowledgeNoteDto,
    pub embedded: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub embed_error: Option<String>,
}

/// What a re-embed pass did.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct KnowledgeReembed {
    pub base: String,
    pub scanned: usize,
    pub embedded: usize,
    pub unchanged: usize,
    pub chunks: usize,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub failed: Vec<String>,
}

/// `POST /api/knowledge/similar` request. An empty `bases` searches every visible base.
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
pub struct KnowledgeSimilarRequest {
    pub base: String,
    pub id: String,
    #[serde(default)]
    pub bases: Vec<String>,
    #[serde(default)]
    pub limit: Option<usize>,
    #[serde(default)]
    pub min_score: Option<f32>,
}

/// `POST /api/knowledge/similar` response.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct KnowledgeSimilarResponse {
    pub base: String,
    pub id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(default)]
    pub bases: Vec<String>,
    pub hits: Vec<KnowledgeHitDto>,
}

/// `POST /api/knowledge/similar/pairs` request. An empty `bases` scans every visible base.
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
pub struct KnowledgeSimilarPairsRequest {
    #[serde(default)]
    pub bases: Vec<String>,
    #[serde(default)]
    pub min_score: Option<f32>,
    #[serde(default)]
    pub limit: Option<usize>,
}

/// One pair of semantically similar notes.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct KnowledgeSimilarPairDto {
    pub a: KnowledgeNoteDto,
    pub b: KnowledgeNoteDto,
    pub score: f32,
    #[serde(default)]
    pub chunk_a: u32,
    #[serde(default)]
    pub chunk_b: u32,
}

/// `POST /api/knowledge/similar/pairs` response.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct KnowledgeSimilarPairsResponse {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(default)]
    pub bases: Vec<String>,
    pub min_score: f32,
    pub scanned: usize,
    pub total_embedded: usize,
    pub pairs: Vec<KnowledgeSimilarPairDto>,
}

/// `POST /api/knowledge/similar/map` request. An empty `bases` maps every visible base.
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
pub struct KnowledgeSimilarityMapRequest {
    #[serde(default)]
    pub bases: Vec<String>,
    #[serde(default)]
    pub min_score: Option<f32>,
    #[serde(default)]
    pub max_points: Option<usize>,
}

/// One note positioned on the 2D embedding similarity map.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct KnowledgeSimilarityPointDto {
    pub note: KnowledgeNoteDto,
    pub x: f32,
    pub y: f32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cluster: Option<usize>,
}

/// One edge connecting two notes above the similarity threshold on the 2D map.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct KnowledgeSimilarityEdgeDto {
    pub a_base: String,
    pub a_id: String,
    pub b_base: String,
    pub b_id: String,
    pub score: f32,
}

/// `POST /api/knowledge/similar/map` response.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct KnowledgeSimilarityMapResponse {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(default)]
    pub bases: Vec<String>,
    pub min_score: f32,
    pub total_embedded: usize,
    pub clusters: usize,
    pub points: Vec<KnowledgeSimilarityPointDto>,
    pub edges: Vec<KnowledgeSimilarityEdgeDto>,
}

/// One way of turning speech into text, as offered to the panel.
///
/// The list is fixed at compile time — these are the services the server knows how to call —
/// but `ready` is not: an engine whose key is missing is still *listed*, because a picker that
/// hides what it cannot do leaves the user with no way to find out what to configure.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct VoiceEngineDto {
    /// Stable identifier, and the value `POST /api/voice/transcribe` takes as `?engine=`.
    pub id: String,
    /// What the picker shows.
    pub label: String,
    /// Whether choosing it right now would work. For the remote engines this means a key was
    /// found; the browser engine is always ready, because the page either has the API or does
    /// not and only the page can tell.
    pub ready: bool,
    /// The browser does the recognition itself and no audio leaves the machine. The panel needs
    /// this to know it must *not* record and upload for this engine.
    pub in_browser: bool,
    /// Said in the picker under the label: the model used, or which secret is missing.
    pub detail: String,
}

/// `GET /api/voice` — what the panel can dictate and talk live through.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct VoiceState {
    pub engines: Vec<VoiceEngineDto>,
    /// Which engine to start on when the user has expressed no preference: the first configured
    /// remote one, else the browser. Only a default — the panel remembers its own choice.
    pub default_engine: String,
    /// Legacy singular voice-agent slot kept for older clients: mirrors the preferred ready agent
    /// in [`Self::agents`] (or the first entry when none is configured).
    #[serde(default)]
    pub agent: VoiceAgentDto,
    /// Real-time **voice agents** (OpenAI Live, Gemini Live, …) — each holds a spoken conversation
    /// and calls `commit_reply` to send a message when asked.
    #[serde(default)]
    pub agents: Vec<VoiceAgentDto>,
    /// Which voice agent to default to when the user picks live voice without a saved provider:
    /// the id of the first ready entry in [`Self::agents`], or empty when none is configured.
    #[serde(default)]
    pub default_agent: String,
}

/// One real-time voice agent provider, in [`VoiceState`].
///
/// Dictation turns speech into text you then edit and send; a voice agent *holds a conversation*
/// — it talks back, asks what it needs, and once the two of you have settled the message it sends
/// it to the chat itself. Reached over WebRTC with a short-lived key/token this server mints (see
/// `POST /api/voice/realtime/session`). The account key never leaves the machine.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct VoiceAgentDto {
    /// Stable provider identifier (`"openai"`, `"gemini"`), sent as `provider` on
    /// `POST /api/voice/realtime/session`.
    #[serde(default)]
    pub id: String,
    /// What the picker shows (e.g. `"OpenAI Live"`, `"Gemini Live"`).
    #[serde(default)]
    pub label: String,
    /// Whether a key was found — the agent cannot run without one, and the picker shows it out
    /// with the reason when it is missing, exactly as an unconfigured engine is.
    pub ready: bool,
    /// The Realtime/Live model it talks through, shown under the label when it is ready.
    pub model: String,
    /// Said in the picker under the label: the model when ready, or which secret to set.
    pub detail: String,
}

/// `POST /api/voice/transcribe` — what the audio turned out to say.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct Transcript {
    pub text: String,
    /// The engine that produced it, echoed back so the panel can say where the words came from
    /// even if the choice changed while the clip was in flight.
    pub engine: String,
}

/// `POST /api/voice/realtime/session` — ask for a short-lived key to open a voice-agent call.
///
/// The body carries the *context* the agent should have before it speaks: which agent the chat is
/// with, and a plain-text rendering of the last few turns, plus which live provider (`"openai"` or
/// `"gemini"`) to mint a session for. All fields are optional — an omitted provider selects the
/// first configured one (preferring OpenAI for backwards compatibility).
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct RealtimeSessionRequest {
    /// Which live voice provider to use (`"openai"` or `"gemini"`). Omitted selects the default.
    #[serde(default)]
    pub provider: Option<String>,
    /// The agent this conversation is with, named to the voice agent so it talks about the right
    /// thing.
    #[serde(default)]
    pub agent: Option<String>,
    /// The recent transcript, already rendered to text by the panel — the voice agent reads it as
    /// the standing context of the chat it is helping answer.
    #[serde(default)]
    pub context: Option<String>,
}

/// `POST /api/voice/realtime/session` — everything the browser needs to open the live call,
/// and nothing it must never hold: the credential here is always short-lived / session-scoped,
/// never the account key.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct RealtimeSessionDto {
    /// Which live voice provider this session belongs to (`"openai"`, `"gemini"`,
    /// `"gemini-duplex"`, `"elevenlabs"`, `"xai"`, `"deepgram"`, `"ultravox"`).
    #[serde(default)]
    pub provider: String,
    /// Transport protocol for the browser: `"webrtc"` (default when omitted) or `"websocket"`.
    #[serde(default)]
    pub transport: String,
    /// The short-lived credential the browser presents during WebRTC signaling or WebSocket auth
    /// (empty when already signed into [`Self::ws_url`], e.g. ElevenLabs / Ultravox).
    pub client_secret: String,
    /// The Realtime/Live model the call runs on — echoed so the browser never hard-codes a model
    /// the server chose.
    pub model: String,
    /// Where the browser POSTs its SDP offer (when `transport == "webrtc"`).
    pub webrtc_url: String,
    /// Where the browser opens its WebSocket (when `transport == "websocket"`).
    #[serde(default)]
    pub ws_url: String,
    /// Optional WebSocket subprotocol entries (`new WebSocket(ws_url, ws_protocols)`), used by
    /// providers that authenticate browser sockets via `Sec-WebSocket-Protocol` (xAI, Deepgram).
    #[serde(default)]
    pub ws_protocols: Vec<String>,
    /// Initial JSON frames the browser should send right after opening the WebSocket (e.g.
    /// Deepgram `Settings`, xAI `session.update`, ElevenLabs `conversation_initiation_client_data`).
    #[serde(default)]
    pub initial_events: Vec<serde_json::Value>,
    /// Input PCM16 sample rate in Hz for WebSocket providers (typically 16000 or 24000).
    #[serde(default)]
    pub input_sample_rate: Option<u32>,
    /// Output PCM16 sample rate in Hz for WebSocket providers (typically 16000 or 24000).
    #[serde(default)]
    pub output_sample_rate: Option<u32>,
    /// Unix seconds the ephemeral key dies at, when the provider says so — the panel can refuse a
    /// call that would outlive its key.
    #[serde(default)]
    pub expires_at: Option<i64>,
}
