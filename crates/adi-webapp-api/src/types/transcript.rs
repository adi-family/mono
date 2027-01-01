use serde::{Deserialize, Serialize};

use super::*;

/// How much of a conversation a reader wants back — the transcript's **lazy read**.
///
/// Flattened into every request that answers with one ([`RunRef`], [`ReplyToRun`], [`AnswerRun`],
/// [`UnqueueFromRun`]), so "which page, folded or not" is one vocabulary rather than a convention
/// each endpoint re-invents. Every field defaults to the answer those endpoints have always given —
/// the whole conversation, every call spelled out — so a client that says nothing gets what it
/// always got, and an older server that has never heard of them ignores them and does the same.
/// That is the whole compatibility story: the fold is something a reader opts into.
///
/// It exists because a conversation is watched **once a second** while it is open, and the answer
/// grew without bound: 3.4 MB across 46 turns on the machine this was written on, 84% of it tool
/// input and output the transcript keeps folded away.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct TranscriptView {
    /// How many of the newest turns to answer with. `None` is all of them.
    /// [`AgentPeek::total_turns`] says what they are a window onto.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub limit: Option<usize>,
    /// Page backwards: answer with the `limit` turns *before* this one (exclusive), rather than the
    /// newest. What "earlier messages" asks for, and the one read here that is cut in SQL — the
    /// older turns are never loaded, let alone decoded.
    ///
    /// A page that is not the newest carries no answer-in-flight and no queued messages: those live
    /// at the end of the conversation, and repeating them at the foot of every page a reader opened
    /// would show the same live answer several times over.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub before: Option<usize>,
    /// Whether runs of tool calls may be sent as headers ([`AgentStep::Calls`]) instead of their
    /// contents, to be fetched per run by `POST /api/agents/run/steps` when a reader opens one.
    ///
    /// Opt-in because it changes the *shape* of a step, and a client too old to know the `calls`
    /// kind would fail to read the whole transcript over it. On this machine's longest conversation
    /// it is the difference between 3.4 MB and 39 KB, and a folded run draws exactly what a closed
    /// one always drew.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub fold: bool,
    /// Optional explicit list of platform event types (or trailing-dot prefixes like `"agent."`)
    /// that stay visible outside compacted action groups. When `None`, [`default_event_visibility`]
    /// is used.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub visible_events: Option<Vec<String>>,
    /// Optional explicit list of platform event types (or trailing-dot prefixes) to hide
    /// completely from the transcript (neither standalone nor counted in compacted action groups).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub hidden_events: Option<Vec<String>>,
}

/// Request naming one specific run of an agent — `POST /api/agents/run/peek` and `/run/stop`.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct RunRef {
    #[serde(default)]
    pub name: String,
    pub run_id: String,
    /// Which page of the transcript to answer with, for the endpoints that answer with one. Ignored
    /// by the rest — `/run/stop` stops a run whatever a reader wanted to see of it.
    #[serde(default, flatten)]
    pub view: TranscriptView,
}

/// `POST /api/agents/run/steps` request — the calls behind one folded run.
///
/// `turn` is the turn's own place in the conversation ([`AgentTurn::seq`]), and `from`/`to` are the
/// half-open range of steps the [`AgentStep::Calls`] header named. Asking for a range is what makes
/// this one read per run opened rather than one per call.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct RunSteps {
    pub name: String,
    pub run_id: String,
    pub turn: usize,
    #[serde(default)]
    pub from: usize,
    /// Exclusive. `0` (or anything past the end) means "to the end of the turn".
    #[serde(default)]
    pub to: usize,
}

/// `POST /api/agents/run/steps` answer — the steps of one range of one turn, spelled out.
///
/// It echoes what it is a range *of*, so a late answer for a run the reader has since scrolled past
/// is filed against the right run instead of the one now in its place.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct AgentSteps {
    pub name: String,
    pub run_id: String,
    pub turn: usize,
    pub from: usize,
    /// The steps themselves, never folded — this *is* the unfolding.
    #[serde(default)]
    pub steps: Vec<AgentStep>,
}

/// `POST /api/agents/run/react` request — toggles an emoji reaction on turn `seq` of a run.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ReactToRunMessage {
    #[serde(default)]
    pub name: String,
    pub run_id: String,
    pub seq: usize,
    pub emoji: String,
    #[serde(default, flatten)]
    pub view: TranscriptView,
}

/// `POST /api/agents/run/hide` request — hide one session from the chat rail, or (`hidden: false`)
/// bring it back. Nothing about the run changes: it keeps running, and keeps its log and transcript.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct HideRun {
    pub name: String,
    pub run_id: String,
    pub hidden: bool,
}

/// `POST /api/agents/run/star` request — mark one conversation as kept, or (`starred: false`) let it
/// go. Nothing about the run changes, but unlike hiding this outlives the rail: a starred session is
/// exempt from the per-agent session cap, so the mark is what keeps a conversation from ageing out.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct StarRun {
    pub name: String,
    pub run_id: String,
    pub starred: bool,
}

/// `POST /api/agents/run/rename` request — give one conversation a name of its own, replacing the
/// title a listing would otherwise derive from what it was opened with. A blank `title` clears it
/// back to that default rather than setting an empty one.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RenameRun {
    pub name: String,
    pub run_id: String,
    pub title: String,
}

/// `POST /api/agents/run/reply` request — say `message` into an answerable agent conversation
/// (`run_id` is the conversation id). It becomes the next turn, or — while the agent is still
/// answering — waits in that conversation's queue. The runner capability decides whether a backend
/// is answerable; anything else rejects it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ReplyToRun {
    pub name: String,
    pub run_id: String,
    pub message: String,
    /// Images attached to this reply, by the ids `POST /api/agents/attachment` minted — see
    /// [`RunAgent::attachments`].
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub attachments: Vec<String>,
    /// When this should be heard, if it queues at all — see [`QueueMode`]. Defaults to `asap` so
    /// replies reach a running turn on its next step unless the caller explicitly asks for
    /// `regular` (wait for the turn in flight to end).
    #[serde(default = "default_reply_mode")]
    pub mode: QueueMode,
    /// Which page of the conversation to answer with. The reply's answer is a fresh snapshot, and a
    /// sender that reads its chat twenty turns at a time does not want the other four hundred back
    /// for having said something.
    #[serde(default, flatten)]
    pub view: TranscriptView,
}

/// Default [`ReplyToRun::mode`] when a client omits it: deliver on the next step (`Asap`).
fn default_reply_mode() -> QueueMode {
    QueueMode::Asap
}

/// When a queued message wants to be heard — the wire twin of `adi_agents::store::QueueMode`.
///
/// `Asap` (the default for [`ReplyToRun`]) asks to overtake the queue and reach the model at the
/// earliest point a *running* turn can hear anything at all — which only `harness:adi` has a door
/// for (the top of its next tool-calling round). `Regular` waits for the turn in flight to end.
/// Every other backend — `harness:claude-sdk`'s vendor CLI, and `process:*`, which hands a message
/// to a spawned child once and never speaks to it again — has no such door, so an `Asap` message
/// queued behind one of those is simply heard when the run ends, same as `Regular` would be. This
/// asks to overtake the queue; it is not a promise every engine can keep.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum QueueMode {
    #[default]
    Regular,
    Asap,
}

/// Whether to omit [`AgentTurn::mode`] on the wire — every turn that was never `Asap`, which is
/// nearly all of them, and every turn that is not still queued at all.
#[allow(clippy::trivially_copy_pass_by_ref)]
fn is_regular(mode: &QueueMode) -> bool {
    *mode == QueueMode::Regular
}

/// One image attached to a message: enough to draw it, not the bytes themselves.
///
/// The bytes are fetched once from `GET /api/agents/attachment/<id>`. A transcript is polled every
/// second, and one that inlined its images would re-send every screenshot in the conversation on
/// every tick.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AgentAttachment {
    /// What to fetch the bytes by, and what to name it in a send.
    pub id: String,
    /// The original filename, for the reader — a pasted screenshot is named by whoever pasted it.
    #[serde(default)]
    pub name: String,
    /// `image/png`, `image/jpeg`, `image/webp` or `image/gif`.
    #[serde(default)]
    pub media_type: String,
    /// Bytes on disk, so a client can show the size without asking for the file.
    #[serde(default)]
    pub size: u64,
}

/// `POST /api/agents/run/answer` request — settle the question a conversation is waiting on, with
/// one reply per question in the order they were asked.
///
/// `ask` names the ask being answered so a card left open in another tab cannot settle the question
/// that has since replaced it; omit it to answer whatever is pending. Either way exactly one caller
/// wins — the loser gets a 404 rather than starting a second turn on a settled question.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AnswerRun {
    pub name: String,
    pub run_id: String,
    #[serde(default)]
    pub ask: Option<String>,
    pub replies: Vec<String>,
    /// Which page of the conversation to answer with — see [`ReplyToRun::view`].
    #[serde(default, flatten)]
    pub view: TranscriptView,
}

/// One question a run stopped to ask, on the wire.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AgentQuestion {
    /// Two or three words naming the decision — the chip beside the question.
    #[serde(default)]
    pub header: String,
    pub question: String,
    /// The answers offered as one tap. Empty means free text only.
    #[serde(default)]
    pub options: Vec<AgentChoice>,
    #[serde(default)]
    pub multi_select: bool,
}

/// One offered answer: what the button says, and what choosing it implies.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AgentChoice {
    pub label: String,
    #[serde(default)]
    pub description: String,
}

/// A run's request for a human decision — everything the card needs to draw itself.
///
/// Carried on [`AgentRunInfo`] (so a listing can badge the conversations that need somebody) and on
/// [`AgentPeek`] (so the open chat can draw the card). Present only while it is unanswered: a
/// settled ask is history, and history is the transcript's job.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AgentAsk {
    pub id: String,
    /// Unix milliseconds it was asked.
    #[serde(default)]
    pub asked_at: u64,
    /// What the run was doing when it stopped to ask, in its own words.
    #[serde(default)]
    pub note: String,
    pub questions: Vec<AgentQuestion>,
    /// Unix milliseconds after which the run's own defaults are taken instead, if it named a
    /// deadline. The client counts down against it — an answer that arrives after this has no
    /// question left to settle.
    #[serde(default)]
    pub deadline: Option<u64>,
    /// The first question plus how many came with it: one line, fit for a rail badge.
    #[serde(default)]
    pub headline: String,
}

/// One row of the cross-agent "needs you" inbox: an unanswered ask, and enough about the
/// conversation it came from to open it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PendingAsk {
    pub agent: String,
    /// The conversation blocked on it — the `run_id` every other agent endpoint takes.
    pub run_id: String,
    /// That conversation's title (the message it was opened with, cut short).
    #[serde(default)]
    pub conversation: String,
    pub ask: AgentAsk,
}

/// `GET /api/agents/questions` — every unanswered question across every agent, oldest first.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PendingAsks {
    pub asks: Vec<PendingAsk>,
}

/// One goal on a conversation: what would make it done, and where it got to.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AgentGoal {
    pub id: String,
    pub agent: String,
    /// The conversation it is nudged into — the `run_id` every other agent endpoint takes.
    pub run_id: String,
    pub text: String,
    /// `open`, `met`, or `given_up`.
    pub state: String,
    /// `human` or `agent` — whether somebody set this or the run set it for itself.
    #[serde(default)]
    pub set_by: String,
    #[serde(default)]
    pub created_at: u64,
    /// How many times the conversation has been asked about it. Shown because nothing closes a goal
    /// on the run's behalf, so a number that keeps climbing is the only sign of a run circling one.
    #[serde(default)]
    pub nudges: u64,
    #[serde(default)]
    pub closed_at: Option<u64>,
    /// The evidence a `met` carried, or the reason a give-up did.
    #[serde(default)]
    pub note: String,
}

/// `POST /api/agents/prompts` request — what a person already said to one agent.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct PromptsOf {
    #[serde(default)]
    pub name: String,
    /// How many distinct prompts to answer with; `0` takes the server's default.
    #[serde(default)]
    pub limit: usize,
}

/// One prompt a person sent an agent, start prompt or reply — what the composer offers to send
/// again.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AgentPrompt {
    pub text: String,
    /// Unix milliseconds it was last sent.
    pub at: u64,
    /// How many times the same words were sent among the recent ones read.
    #[serde(default)]
    pub times: usize,
}

/// The answer to `POST /api/agents/prompts`: distinct prompts, newest first.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct AgentPrompts {
    pub prompts: Vec<AgentPrompt>,
}

/// `POST /api/agents/goals` request — one conversation's goals, or (with neither field) every open
/// goal on the machine.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct GoalsOf {
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub run_id: String,
}

/// `POST /api/agents/goal/set` request — write a goal onto a conversation, or reword one.
///
/// `goal` names an existing goal to reword; without it this creates a new one. A conversation may
/// carry several, so creating never replaces.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct SetGoal {
    pub name: String,
    pub run_id: String,
    pub text: String,
    #[serde(default)]
    pub goal: Option<String>,
}

/// `POST /api/agents/goal/close` request — close a goal, one way or the other.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct CloseGoal {
    pub goal: String,
    /// `met` closes it as done; anything else closes it as given up on. Two spellings rather than a
    /// boolean because the caller is naming an action, and `met: false` is not what giving up means.
    #[serde(default)]
    pub as_: String,
    /// The evidence, or the reason.
    #[serde(default)]
    pub note: String,
}

/// The answer to every goal endpoint: the goals in question, newest state included.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct AgentGoals {
    pub goals: Vec<AgentGoal>,
}

/// One pending await on a conversation: the wake it left itself, and what is holding it.
///
/// A conversation registers these with the `Await` tool, and an action that starts something and
/// returns before it ends — launching another agent, most of all — registers one on its caller's
/// behalf. Either way the run has stopped and is coming back by itself, which is a state no other
/// field on a run says: `running: false` reads it as finished, and it is not.
///
/// Mirrors `adi_agents::awaits::Await`, minus the parts only the worker needs (`cwd`, the raw
/// `when` filter): what a reader wants is what it is waiting for and when it gives up.
/// OAuth login action metadata attached to an [`AgentAwait`] created by `McpAuth`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AgentAwaitMcpAuth {
    pub server: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub server_name: Option<String>,
}

/// Metadata attached to an [`AgentAwait`] created by `ReportToAdi` when user confirmation is
/// required, so the chat UI renders a review & Send / Decline card.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AgentAwaitAdiReport {
    pub report_id: String,
    pub kind: String,
    pub title: String,
    pub description: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub severity: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub component: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub context: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AgentAwait {
    /// The await's id — what `POST /api/agents/await/ignore` names to drop it.
    pub id: String,
    /// The run's note to its future self, handed back verbatim when the wake lands. Usually the
    /// most human line here: it is the only part a person wrote.
    #[serde(default)]
    pub note: String,
    /// One line saying what would wake it — `adi_agents::awaits::Await::describe`, rendered by the
    /// server so a client never has to reassemble "on X carrying Y, if the check passes" itself.
    #[serde(default)]
    pub summary: String,
    /// The event patterns it is watching, if any.
    #[serde(default)]
    pub events: Vec<String>,
    /// Payload fields a matching event must carry (e.g. `agent`, `run_id` when waiting on another
    /// agent's run).
    #[serde(default, skip_serializing_if = "std::collections::BTreeMap::is_empty")]
    pub when: std::collections::BTreeMap<String, String>,
    /// Its next deadline, as Unix **seconds** — the unit the store keeps, not the milliseconds the
    /// rest of this module uses, because an await's clock is whole seconds all the way down.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub at: Option<u64>,
    /// How long it re-arms for when a check says "not yet" — what makes a deadline a poll.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub every: Option<u64>,
    /// The command that decides whether a candidate is really the moment.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub check: Option<String>,
    /// When it gives up, as Unix seconds.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expires_at: Option<u64>,
    /// When it was registered, as Unix seconds.
    #[serde(default)]
    pub created_at: u64,
    /// Present when this await is waiting for an MCP OAuth 2.1 login so the UI can show a Sign in
    /// button directly in the chat.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mcp_auth: Option<AgentAwaitMcpAuth>,
    /// Present when this await is waiting for the user to confirm or decline sending a staged
    /// `ReportToAdi` bug/feedback/feature report.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub adi_report: Option<AgentAwaitAdiReport>,
    /// Display title of the watched target conversation when this await targets another agent run
    /// (`when.agent` + `when.run_id`): custom title, else agent title, else opening message.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_title: Option<String>,
    /// Brief summary of what the watched target run is currently doing (or last did): its live
    /// `session.status` phrase if set, else its current/latest tool or step, or a lifecycle label
    /// (`Starting`, `Waiting for answer`, `Finished`, `Failed`, `Idle`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_last_action: Option<String>,
}

/// `POST /api/agents/adi-report/approve` and `/decline` request body.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct ResolveAdiReport {
    pub name: String,
    pub run_id: String,
    pub id: String,
}

/// `POST /api/agents/await/ignore` request — drop one pending await of one conversation.
///
/// Scoped to the conversation, exactly as `adi_agents::awaits::ignore` is: an id travels in plain
/// text and every await in the store is one directory apart, so without the pair naming the
/// conversation one caller could cancel another's wake and leave it waiting on something that is
/// never coming.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct IgnoreAwait {
    pub name: String,
    pub run_id: String,
    pub id: String,
}

/// The answer to `POST /api/agents/await/ignore`: what the conversation is still waiting on.
///
/// The remainder rather than the record that went, so a caller that drops one does not have to
/// subtract it from a list it may already have re-fetched.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct AgentAwaits {
    pub awaits: Vec<AgentAwait>,
}

/// `POST /api/agents/run/unqueue` request — drop the message at `index` from a conversation's queue,
/// before it is ever asked. Out-of-range is a no-op, not an error: a queued message that started its
/// turn between the click and the request is simply gone.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct UnqueueFromRun {
    pub name: String,
    pub run_id: String,
    pub index: usize,
    /// Which page of the conversation to answer with — see [`ReplyToRun::view`].
    #[serde(default, flatten)]
    pub view: TranscriptView,
}

/// `POST /api/agents/run/rewind` request — cut a conversation back to just before the user message
/// numbered `seq` ([`AgentTurn::seq`]), so it can be said again differently. That turn and every
/// turn after it are dropped, here and in the engine's own history.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RewindConversation {
    pub name: String,
    pub run_id: String,
    pub seq: usize,
    /// Which page of the conversation to answer with — see [`ReplyToRun::view`].
    #[serde(default, flatten)]
    pub view: TranscriptView,
}

/// One message in a harness conversation's transcript: a `user` question or an `assistant` answer.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AgentTurn {
    /// `"user"` or `"assistant"`.
    pub role: String,
    pub text: String,
    /// This turn's place in the conversation, counted from zero — the number it keeps for as long
    /// as the conversation exists, and the one every anchor, link and step request is built from.
    ///
    /// Carried rather than counted because a page is not the transcript: the reader of the newest
    /// twenty of a hundred turns still has to address turn 83 as 83. `0` on every turn is what an
    /// older server sends (it has no such field), and a client seeing that falls back to counting —
    /// which is right there, because such a server also sends the whole conversation.
    #[serde(default)]
    pub seq: usize,
    /// Unix milliseconds the turn was recorded (0 for the still-streaming answer).
    #[serde(default)]
    pub at: u64,
    /// True only for the provisional, still-streaming answer of a turn still in flight.
    #[serde(default)]
    pub pending: bool,
    /// True only for a user message still waiting in the conversation's queue — typed while the
    /// agent was answering, and not yet asked. Its index among the queued turns is its place in the
    /// queue, which is what `/api/agents/run/unqueue` takes.
    #[serde(default)]
    pub queued: bool,
    /// When a still-[`queued`](Self::queued) message wants to be heard. Meaningless once `queued`
    /// is false — an asked turn has already been heard, whatever it was queued as.
    #[serde(default, skip_serializing_if = "is_regular")]
    pub mode: QueueMode,
    /// The images this message carries, in the order they were attached. Only ever on a user turn —
    /// pictures travel from the person to the model, never back.
    #[serde(default)]
    pub images: Vec<AgentAttachment>,
    /// The assistant turn's activity — tool calls and thinking — parsed from the engine's output.
    /// Empty for user turns and engines that emit no structured progress.
    #[serde(default)]
    pub steps: Vec<AgentStep>,
    /// The assistant turn's telemetry (tokens / cost / duration), when the engine reports it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub metrics: Option<AgentTurnMetrics>,
    /// What the platform stamped on this message: who sent it, and which wake, answer or nudge it
    /// *is*. Empty for an ordinary message typed at this machine, and for every assistant turn.
    ///
    /// The client never parses this out of [`text`](Self::text) — the server reads it off the turn,
    /// or, for a turn recorded before markers were data, out of the words it was written into. So a
    /// reader gets one shape whichever it is, and `text` is always the message itself.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub markers: Vec<TurnMarker>,
    /// Emoji reactions added to this turn by agents or humans.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub reactions: Vec<CustomChatReaction>,
}

impl AgentTurn {
    /// Whether the transcript draws **nothing at all** for this turn — no bubble, no receipt, no
    /// note — so there is nowhere to send a reader who is told about it.
    ///
    /// Only ever true of a turn the engine gave up on before it said or did anything. It decides
    /// whether a failed turn is listed as a link or merely counted, and it has to agree with what
    /// the transcript actually renders (`feed_turn`, which a test in the panel holds to this).
    #[must_use]
    pub fn draws_nothing(&self) -> bool {
        self.text.trim().is_empty()
            && self.images.is_empty()
            && self.markers.is_empty()
            && self.steps.iter().all(|step| match step {
                AgentStep::Message { text } => text.trim().is_empty(),
                AgentStep::Unknown => true,
                _ => false,
            })
    }
}

/// One thing the platform stamped on a message — the wire twin of `adi_agents::Marker`, whose
/// module explains what each kind means and why they exist at all.
///
/// Its own type rather than the store's because this crate is compiled to wasm without the store:
/// the page cannot depend on `adi-agents`, which links SQLite. The JSON is identical, so the two
/// stay one contract as long as this file and that module agree.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "kebab-case")]
pub enum TurnMarker {
    /// Who said the words after it, on a machine more than one voice can reach. `user` is empty for
    /// a node that authenticated as no particular credential.
    From {
        node: String,
        #[serde(default)]
        user: String,
    },
    /// An await this conversation registered has fired, come due, or expired.
    AwaitWoken {
        id: String,
        /// `event`, `timer` or `expired`.
        cause: String,
        #[serde(default)]
        event: String,
        #[serde(default)]
        check: bool,
    },
    /// A question this conversation asked has been settled — `by` is `person` or `default`.
    AskAnswered { id: String, by: String },
    /// A quiet conversation being asked whether its open goals are met.
    GoalCheck {
        #[serde(default)]
        open: usize,
    },
    /// Commands were run before the message reached the model.
    PreRun {
        #[serde(default)]
        ran: usize,
        #[serde(default)]
        dropped: usize,
    },
    /// A kind this build has no variant for. A newer server may stamp a marker this page has never
    /// heard of, and a transcript that fails to deserialize over one unknown tag would be a blank
    /// chat — so it reads as "something, but not one I can draw".
    #[serde(other)]
    Unknown,
}

impl TurnMarker {
    /// Who sent the message, `<node>/<user>` or just `<node>` — `None` for every marker that is not
    /// a sender. What a reader shows beside a bubble instead of the conversation's own machine.
    #[must_use]
    pub fn sender(&self) -> Option<String> {
        match self {
            Self::From { node, user } if user.is_empty() => Some(node.clone()),
            Self::From { node, user } => Some(format!("{node}/{user}")),
            _ => None,
        }
    }
}

/// A tool step's lifecycle status. `unanswered` is a call the run ended on top of — it went out and
/// nothing ever came back, which is not the same as a tool that answered with an error.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AgentToolStatus {
    Running,
    Ok,
    Error,
    Unanswered,
}

/// One item on an assistant turn's timeline, in the order it happened: something the agent said, a
/// thinking block, or a tool call. The turn's *final* message is not a step — it lives in
/// [`AgentTurn::text`]. Mirrors `adi_agents::Step`, plus the two kinds that exist only on the wire.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum AgentStep {
    /// Something the agent said mid-turn, between tool calls.
    Message { text: String },
    /// A model reasoning block (shown dim/collapsed).
    Thinking { text: String },
    /// A tool invocation and, once it returns, its result.
    Tool {
        name: String,
        #[serde(default)]
        input: String,
        status: AgentToolStatus,
        #[serde(default)]
        output: String,
    },
    /// A platform milestone recorded onto the turn — e.g. another agent started, an agent
    /// definition created, a workflow started. Rendered outside folded tool runs; the client
    /// inspects `event_type` and `metadata` to pick an icon and optional click navigation.
    Event {
        name: String,
        #[serde(rename = "type")]
        event_type: String,
        #[serde(default, skip_serializing_if = "serde_json::Value::is_null")]
        metadata: serde_json::Value,
    },
    /// **A run of calls, as its own receipt line** — the header of steps `from..to` instead of the
    /// steps themselves. Sent only to a reader that asked for it ([`RunRef::fold`]); the calls
    /// arrive from `POST /api/agents/run/steps` when one is opened.
    ///
    /// It carries precisely what a *closed* run draws and not one field more (`adi_ui::ToolRun`):
    /// how many calls, which tools, one line of the call worth showing, and how that call ended. So
    /// folding costs nothing on screen — the transcript is identical until somebody opens a run,
    /// and 84% of a transcript's bytes are tool input and output nobody has opened.
    ///
    /// The range is over the *unfolded* turn: `from` is the header's identity within the turn, and
    /// `from..to` is what an expansion asks for.
    Calls {
        from: usize,
        /// Exclusive.
        to: usize,
        /// How many steps the run holds — calls and thinking blocks alike, because both draw as a
        /// line inside an opened run and `to - from` is the same number said less plainly.
        count: usize,
        /// The tools used, deduped, in first-use order. Cut to three by the reader, not here.
        tools: Vec<String>,
        /// The one line the closed run shows: the first argument of the call worth showing (the one
        /// still running, else the last), whitespace flattened.
        #[serde(default)]
        preview: String,
        /// That same call's status — the dot and the word on the closed line.
        status: AgentToolStatus,
        /// Latest human-readable status label reported by the agent during this run
        /// (`adi-mono sessions self status "<text>"`), replacing the default `"N actions · …"`
        /// header when present.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        status_text: Option<String>,
    },
    /// A kind this build has no variant for, so that a newer server cannot blank a transcript.
    ///
    /// The same tolerance [`TurnMarker::Unknown`] has, for the same reason: a step is one item in a
    /// long list, and failing the whole read over one unknown tag would trade a line nobody can
    /// draw for a conversation nobody can see.
    #[serde(other)]
    Unknown,
}

/// How a platform event appears in the chat transcript.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum EventVisibility {
    /// Shown as a standalone row breaking compacted action groups.
    Visible,
    /// Folded into the surrounding compacted actions group.
    Compacted,
    /// Omitted from both standalone rows and compacted action groups.
    Hidden,
}

/// Event types hidden completely from the transcript by default.
pub const DEFAULT_HIDDEN_EVENTS: &[&str] = &[
    "agent.stopped",
    "agent.updated",
    "message.reaction",
    "session.status",
];

/// Event type prefixes that stay visible outside compacted action groups by default (unless listed
/// in [`DEFAULT_HIDDEN_EVENTS`]).
///
/// Empty by default so every non-hidden platform event (`agent.*`, `task.*`, `knowledge.*`,
/// `turn.started`, `await.registered`, `workflow.*`, etc.) compacts into the surrounding actions
/// group alongside tool calls and thinking blocks. Callers can still opt individual types or
/// prefixes back into standalone rows via `visible_events`.
pub const VISIBLE_EVENT_PREFIXES: &[&str] = &[];

/// Default display mode for a platform event type.
#[must_use]
pub fn default_event_visibility(event_type: &str) -> EventVisibility {
    if DEFAULT_HIDDEN_EVENTS.contains(&event_type) {
        EventVisibility::Hidden
    } else if VISIBLE_EVENT_PREFIXES
        .iter()
        .any(|prefix| event_type.starts_with(prefix))
    {
        EventVisibility::Visible
    } else {
        EventVisibility::Compacted
    }
}

/// Whether a platform event type stays visible outside compacted action groups by default.
#[must_use]
pub fn is_visible_event(event_type: &str) -> bool {
    default_event_visibility(event_type) == EventVisibility::Visible
}

/// Whether `event_type` matches any caller-supplied rule: an exact event type
/// (e.g. `"agent.started"`) or a trailing-dot category prefix (e.g. `"agent."`).
#[must_use]
pub fn matches_visible_events(event_type: &str, rules: &[String]) -> bool {
    rules.iter().any(|rule| {
        if rule.ends_with('.') {
            event_type.starts_with(rule.as_str())
        } else {
            event_type == rule
        }
    })
}

/// Resolve an event type's visibility given optional caller-supplied `visible` / `hidden` lists.
#[must_use]
pub fn resolve_event_visibility(
    event_type: &str,
    visible: Option<&[String]>,
    hidden: Option<&[String]>,
) -> EventVisibility {
    if let Some(hidden_rules) = hidden
        && matches_visible_events(event_type, hidden_rules)
    {
        return EventVisibility::Hidden;
    }
    match visible {
        Some(visible_rules) => {
            if matches_visible_events(event_type, visible_rules) {
                EventVisibility::Visible
            } else {
                EventVisibility::Compacted
            }
        }
        None if hidden.is_some() => match default_event_visibility(event_type) {
            EventVisibility::Visible => EventVisibility::Visible,
            EventVisibility::Compacted | EventVisibility::Hidden => EventVisibility::Compacted,
        },
        None => default_event_visibility(event_type),
    }
}

/// Short action label used on a compacted group's summary line for a folded platform event.
#[must_use]
pub fn event_action_label(event_type: &str, name: &str) -> String {
    match event_type {
        "await.registered" => "Waiting".to_string(),
        "turn.started" => "Turn started".to_string(),
        t if t.starts_with("workflow.") => "Workflow".to_string(),
        t if t.starts_with("agent.") => "Agent".to_string(),
        t if t.starts_with("task.") => "Task".to_string(),
        t if t.starts_with("knowledge.") => "Knowledge".to_string(),
        _ => {
            let trimmed = name.trim();
            if !trimmed.is_empty() {
                trimmed.to_string()
            } else if !event_type.is_empty() {
                event_type.to_string()
            } else {
                "Event".to_string()
            }
        }
    }
}

impl AgentStep {
    /// Whether this step belongs to a compacted *action run* under the default visibility rule.
    ///
    /// Tool calls, thinking blocks, and non-hidden platform events (`turn.started`, `agent.*`,
    /// `task.*`, `knowledge.*`, `await.registered`, `workflow.*`, …) fold together into one
    /// actions group. Only messages break a group by default.
    #[must_use]
    pub fn in_run(&self) -> bool {
        self.in_run_with(is_visible_event)
    }

    /// Whether this step compacts into an action run when `is_visible` decides which event
    /// types remain standalone rows.
    #[must_use]
    pub fn in_run_with(&self, is_visible: impl Fn(&str) -> bool) -> bool {
        match self {
            Self::Tool { .. } | Self::Thinking { .. } => true,
            Self::Event { event_type, .. } => !is_visible(event_type),
            Self::Message { .. } | Self::Calls { .. } | Self::Unknown => false,
        }
    }

    /// A tool call's arguments, one per parameter — **the way the model wrote them**.
    ///
    /// The wire hands the whole input over as one string, because that is what the engine captured.
    /// Almost always it is a JSON object, and showing it as one is the difference between reading a
    /// call and decoding it. A string value is unwrapped, so a newline in an edit is a newline on
    /// screen rather than `\n`. Anything that is not an object — a bare string, a number, something
    /// that does not parse — stays one `input`, because inventing a shape for it would be a lie.
    ///
    /// Here, in the crate both sides share, because the server now writes the preview line that the
    /// client used to derive: two implementations of "the first argument" would drift, and the drift
    /// would show as a receipt line that changes when a conversation is folded.
    #[must_use]
    pub fn params_of(input: &str) -> Vec<(String, String)> {
        let one = || vec![("input".to_string(), input.to_string())];
        let Ok(serde_json::Value::Object(map)) = serde_json::from_str::<serde_json::Value>(input)
        else {
            return one();
        };
        if map.is_empty() {
            return one();
        }
        map.into_iter()
            .map(|(k, v)| {
                let text = match v {
                    serde_json::Value::String(s) => s,
                    other => other.to_string(),
                };
                (k, text)
            })
            .collect()
    }

    /// What one call shows on a closed receipt: its first argument, whitespace flattened — the
    /// command of a `Bash`, the path of a `Read`. Empty for a call with no arguments.
    ///
    /// **Cut**, and that is not cosmetic. A `Write` call's first argument is the whole file it
    /// wrote; unclipped, one preview on a transcript's summary line was measured at 12 KB — larger
    /// than every folded header around it put together, to fill a line the box truncates at a
    /// couple of hundred pixels. [`PREVIEW`](Self::PREVIEW) is far past what any line shows.
    #[must_use]
    pub fn preview_of(input: &str) -> String {
        let flat = Self::params_of(input)
            .first()
            .map(|(_, v)| v.split_whitespace().collect::<Vec<_>>().join(" "))
            .unwrap_or_default();
        if flat.chars().count() > Self::PREVIEW {
            return flat.chars().take(Self::PREVIEW).collect::<String>() + "\u{2026}";
        }
        flat
    }

    /// How much of a call's first argument a preview line carries. Two hundred characters is
    /// several times the widest place one is drawn, and a hard ceiling on what a fold costs.
    pub const PREVIEW: usize = 200;

    /// The preview line and status of one run of steps: the call still running if there is one, else
    /// the last step in the run — which is exactly what a closed run has always shown.
    fn head_of(run: &[Self]) -> (String, AgentToolStatus) {
        let head = run
            .iter()
            .find(|s| {
                matches!(
                    s,
                    Self::Tool {
                        status: AgentToolStatus::Running,
                        ..
                    }
                )
            })
            .or_else(|| run.last());
        match head {
            Some(Self::Tool { input, status, .. }) => (Self::preview_of(input), *status),
            // A thinking block has no status of its own and draws as a line with its text; the run
            // it ends is finished by definition, since nothing about it is still happening.
            Some(Self::Thinking { text }) => (
                text.split_whitespace().collect::<Vec<_>>().join(" "),
                AgentToolStatus::Ok,
            ),
            Some(Self::Event { name, .. }) => (
                name.split_whitespace().collect::<Vec<_>>().join(" "),
                AgentToolStatus::Ok,
            ),
            _ => (String::new(), AgentToolStatus::Ok),
        }
    }
}

/// Resolve a step's visibility given optional caller-supplied `visible` / `hidden` lists.
///
/// Supports platform events by `event_type`, tool calls via `"tool.call"`, and thinking blocks
/// via `"thinking"`.
#[must_use]
pub fn resolve_step_visibility(
    step: &AgentStep,
    visible: Option<&[String]>,
    hidden: Option<&[String]>,
) -> EventVisibility {
    let key = match step {
        AgentStep::Event { event_type, .. } => {
            return resolve_event_visibility(event_type, visible, hidden);
        }
        AgentStep::Tool { .. } => "tool.call",
        AgentStep::Thinking { .. } => "thinking",
        AgentStep::Message { .. } | AgentStep::Calls { .. } | AgentStep::Unknown => {
            return EventVisibility::Visible;
        }
    };
    if let Some(hidden_rules) = hidden
        && matches_visible_events(key, hidden_rules)
    {
        return EventVisibility::Hidden;
    }
    if let Some(visible_rules) = visible
        && matches_visible_events(key, visible_rules)
    {
        return EventVisibility::Visible;
    }
    EventVisibility::Compacted
}

/// Replace every run of compactable actions in a turn with its header, leaving messages and
/// visible milestones intact and omitting hidden steps.
///
/// The runs are maximal stretches of tool calls, thinking blocks, and compacted platform events,
/// broken by anything the agent *said* mid-turn or by a visible milestone. Hidden steps are
/// skipped without breaking a run or inflating its count, while preserving original step indices
/// (`from..to`) for on-demand expansion.
///
/// A step kind this build cannot read is left where it is: it is not an action, and dropping it
/// would renumber every step after it.
#[must_use]
pub fn fold_steps(steps: Vec<AgentStep>) -> Vec<AgentStep> {
    fold_steps_with_step_visibility(steps, |step| match step {
        AgentStep::Event { event_type, .. } => default_event_visibility(event_type),
        AgentStep::Tool { .. } | AgentStep::Thinking { .. } => EventVisibility::Compacted,
        AgentStep::Message { .. } | AgentStep::Calls { .. } | AgentStep::Unknown => {
            EventVisibility::Visible
        }
    })
}

/// Like [`fold_steps`], with a caller-supplied predicate choosing which platform event types stay
/// standalone outside compacted action groups (all other events compact).
#[must_use]
pub fn fold_steps_with(steps: Vec<AgentStep>, is_visible: impl Fn(&str) -> bool) -> Vec<AgentStep> {
    fold_steps_with_visibility(steps, |event_type| {
        if is_visible(event_type) {
            EventVisibility::Visible
        } else {
            EventVisibility::Compacted
        }
    })
}

/// Like [`fold_steps`], with a caller-supplied classifier deciding whether each platform event is
/// [`EventVisibility::Visible`], [`EventVisibility::Compacted`], or [`EventVisibility::Hidden`].
#[must_use]
pub fn fold_steps_with_visibility(
    steps: Vec<AgentStep>,
    visibility: impl Fn(&str) -> EventVisibility,
) -> Vec<AgentStep> {
    fold_steps_with_step_visibility(steps, |step| match step {
        AgentStep::Event { event_type, .. } => visibility(event_type),
        AgentStep::Tool { .. } | AgentStep::Thinking { .. } => EventVisibility::Compacted,
        AgentStep::Message { .. } | AgentStep::Calls { .. } | AgentStep::Unknown => {
            EventVisibility::Visible
        }
    })
}

/// Like [`fold_steps_with_visibility`], allowing the caller to classify every step (including
/// tool calls and thinking blocks) as visible, compacted, or hidden.
#[must_use]
pub fn fold_steps_with_step_visibility(
    steps: Vec<AgentStep>,
    visibility: impl Fn(&AgentStep) -> EventVisibility,
) -> Vec<AgentStep> {
    let mut out: Vec<AgentStep> = Vec::new();
    let mut run: Vec<AgentStep> = Vec::new();
    let mut run_status: Option<String> = None;
    let mut start = 0usize;
    let mut last_end = 0usize;
    let close = |run: &mut Vec<AgentStep>,
                 run_status: &mut Option<String>,
                 start: usize,
                 at: usize,
                 out: &mut Vec<AgentStep>| {
        if run.is_empty() {
            return;
        }
        let mut tools: Vec<String> = Vec::new();
        for step in run.iter() {
            let name = match step {
                AgentStep::Tool { name, .. } => name.clone(),
                AgentStep::Event {
                    name, event_type, ..
                } => event_action_label(event_type, name),
                // The name the transcript gives a thinking block inside a run, so a run that only
                // thought reads as "1 action · thinking" rather than as a run of nothing.
                _ => "thinking".to_string(),
            };
            if !tools.contains(&name) {
                tools.push(name);
            }
        }
        let (preview, status) = AgentStep::head_of(run);
        out.push(AgentStep::Calls {
            from: start,
            to: at,
            count: run.len(),
            tools,
            preview,
            status,
            status_text: run_status.take(),
        });
        run.clear();
    };
    for (i, step) in steps.into_iter().enumerate() {
        match &step {
            AgentStep::Message { .. } => {
                close(&mut run, &mut run_status, start, last_end, &mut out);
                run_status = None;
                out.push(step);
            }
            AgentStep::Calls { .. } | AgentStep::Unknown => {
                close(&mut run, &mut run_status, start, last_end, &mut out);
                out.push(step);
            }
            AgentStep::Event {
                event_type, name, ..
            } if event_type == "session.status" => {
                let trimmed = name.trim();
                run_status = (!trimmed.is_empty()).then(|| trimmed.to_string());
            }
            AgentStep::Event { .. } | AgentStep::Tool { .. } | AgentStep::Thinking { .. } => {
                match visibility(&step) {
                    EventVisibility::Hidden => continue,
                    EventVisibility::Visible => {
                        close(&mut run, &mut run_status, start, last_end, &mut out);
                        out.push(step);
                    }
                    EventVisibility::Compacted => {
                        if run.is_empty() {
                            start = i;
                        }
                        run.push(step);
                        last_end = i + 1;
                    }
                }
            }
        }
    }
    close(&mut run, &mut run_status, start, last_end, &mut out);
    out
}

/// Per-turn telemetry. Cost is in micro-dollars (1e-6 USD) so the whole model stays integer-exact.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct AgentTurnMetrics {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub input_tokens: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub output_tokens: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cost_micro_usd: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub duration_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub num_turns: Option<u64>,
    #[serde(default)]
    pub permission_denials: Vec<String>,
    #[serde(default)]
    pub is_error: bool,
}

/// A backend's capability profile — the single source of truth the client renders from: which
/// container to show (pane / run history / chat) and which progress columns within it. Mirrors
/// `adi_agents::BackendCapabilities`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct AgentCapabilities {
    pub interactive: bool,
    pub history: bool,
    pub answerable: bool,
    pub live_text: bool,
    pub tool_steps: bool,
    pub thinking: bool,
    pub metrics: bool,
    /// Whether a run of this backend can stop and ask a person something. True wherever
    /// `answerable` is — asking is answering in reverse, and a backend with no thread to continue
    /// has nowhere to deliver an answer into.
    #[serde(default)]
    pub asks: bool,
    /// Whether a message to this backend may carry images — what decides whether the composer offers
    /// to attach one at all. False for engines handed their message as a command-line argument,
    /// where a picture has no representation.
    #[serde(default)]
    pub images: bool,
    /// Whether a conversation of this backend can be cut back to an earlier message and continued
    /// from there — what decides whether a sent message offers to be edited.
    #[serde(default)]
    pub rewind: bool,
    /// Whether messages that queue up behind an answer are asked together, in one turn, when it
    /// ends — rather than one per turn. True wherever `answerable` is on a server that does
    /// this at all; absent, and so false, from one too old to. What lets a client say "these will
    /// be sent together" only to somebody for whom it is true.
    #[serde(default)]
    pub batches: bool,
}

/// The richer lifecycle behind a plain `running` flag (ADI-MONO-101). Mirrors
/// `adi_agents::RunLifecycle`: `running` only ever answers "is the process behind the *current*
/// turn alive right now", and a turn ending is not the same as a run ending — a pending await (a
/// background job is one), a message queued behind the turn that just landed, or an unanswered
/// question all mean the conversation is going to speak again on its own.
///
/// Carried alongside `running` rather than in place of it, so an older client that has never heard
/// of this still reads exactly what it always did. Absent (`None`) from an older *server* — most
/// often an older fleet node reached through `/api/node/<node>/api/...` — which a caller must read
/// as "cannot tell waiting from finished here", not guess at: `running: false` from such a node is
/// the only thing it ever promised, and treating its absence as `finished` is exactly the bug this
/// field exists to fix.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RunState {
    Running,
    Waiting,
    Finished,
}

/// The value of [`AgentRunInfo::launched_by`] that means a person asked for the run.
///
/// Stated here because the page reads it and cannot link `adi_agents` — the launcher vocabulary is
/// native-only, and this is the one word of it that crosses the wire into a filter. Kept equal to
/// `adi_agents::launcher::HUMAN` by a test in `handlers::agents`, where both are in scope.
pub const LAUNCHED_BY_HUMAN: &str = "human";

/// The prefix on [`AgentRunInfo::launched_by`] that names which person started the run —
/// `human:<user>`. Mirrors `adi_agents::launcher::HUMAN_PREFIX` for the same reason
/// [`LAUNCHED_BY_HUMAN`] is restated here.
pub const LAUNCHED_BY_HUMAN_PREFIX: &str = "human:";

/// Separator before the originating machine id on a human launch (`human@<machine>` or
/// `human:<user>@<machine>`). Mirrors `adi_agents::launcher::HUMAN_MACHINE_SEP`.
pub const LAUNCHED_BY_HUMAN_MACHINE_SEP: char = '@';

/// Whether [`AgentRunInfo::launched_by`] reads as a person, named or not. Mirrors
/// `adi_agents::launcher::is_human`.
#[must_use]
pub fn launched_by_is_human(launched_by: &str) -> bool {
    launched_by == LAUNCHED_BY_HUMAN
        || launched_by.starts_with(LAUNCHED_BY_HUMAN_PREFIX)
        || launched_by
            .strip_prefix(LAUNCHED_BY_HUMAN)
            .is_some_and(|rest| rest.starts_with(LAUNCHED_BY_HUMAN_MACHINE_SEP))
}

/// The named person behind a human launch (stripping any `@<machine>` suffix), or `None` for a
/// bare [`LAUNCHED_BY_HUMAN`] or `human@<machine>` launch. Mirrors `adi_agents::launcher::human_user`.
#[must_use]
pub fn launched_by_user(launched_by: &str) -> Option<&str> {
    let rest = launched_by.strip_prefix(LAUNCHED_BY_HUMAN_PREFIX)?;
    let user = rest
        .split_once(LAUNCHED_BY_HUMAN_MACHINE_SEP)
        .map_or(rest, |(u, _)| u);
    (!user.is_empty()).then_some(user)
}

/// The originating machine id behind a human launch (`@<machine>`), or `None` when absent.
/// Mirrors `adi_agents::launcher::human_machine`.
#[must_use]
pub fn launched_by_machine(launched_by: &str) -> Option<&str> {
    if !launched_by_is_human(launched_by) {
        return None;
    }
    let (_, machine) = launched_by.split_once(LAUNCHED_BY_HUMAN_MACHINE_SEP)?;
    (!machine.is_empty()).then_some(machine)
}

/// Whether [`AgentDto::created_by`] counts as "mine" for the **Agents page's** Mine filter and the
/// agent pickers built on it.
///
/// Restated here, rather than only on the native side, for the same reason [`LAUNCHED_BY_HUMAN`]
/// is: the wasm frontend reads this field and cannot link `adi_agents`. Kept in step with
/// `adi_agents::launcher::is_mine` — the function this mirrors, and the one to read for *why* it
/// answers differently from a plain `== LAUNCHED_BY_HUMAN` — by a test in `handlers::agents`, where
/// both are in scope.
#[must_use]
pub fn created_by_is_mine(created_by: &str) -> bool {
    created_by != "automation" && !created_by.starts_with("agent:")
}

/// One entry in a headless agent's run history: an independent run spawned from the agent's settings.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AgentRunInfo {
    pub run_id: String,
    /// This run's own capability profile, derived from the backend pinned to its stored session.
    ///
    /// An agent can be repointed after a conversation starts, so the agent-level
    /// [`AgentRuns::caps`] describes the next run while this describes the historical row. `None`
    /// is an older server that did not carry per-run capabilities; clients should then fall back
    /// to the enclosing agent-level profile.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub caps: Option<AgentCapabilities>,
    /// Unix milliseconds the run started.
    pub started_at: u64,
    /// Unix milliseconds the run last *said* something — the moment on the last turn of its
    /// transcript, and what "recently active" is judged on. A chat being opened, read, or spooled
    /// into never moves it; only a message does. Never earlier than `started_at`; defaults to 0 only
    /// when an older server omits it, and a client should then read it as `started_at`.
    #[serde(default)]
    pub last_activity: u64,
    /// The task the run was launched with, **cut to a title** (300 characters) — a listing carries
    /// four hundred of these and a rail shows 72 characters of one. The whole message is the
    /// conversation's first turn, so a reader that wants it opens the chat.
    #[serde(default)]
    pub message: String,
    /// The display name for this conversation: the user's custom name (`POST /api/agents/run/rename`)
    /// when one has been set, otherwise the agent's own [`agent_title`](Self::agent_title). Absent
    /// when neither is set, so listings fall back to the opening `message`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    /// The agent's own name for this conversation (set via `adi-mono sessions self rename` or
    /// auto-title), kept independent from any user-set custom name so clearing the user's custom
    /// name reveals this one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent_title: Option<String>,
    pub running: bool,
    /// The richer lifecycle `running` alone cannot express — see [`RunState`]. `None` from a
    /// server too old to know about it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub state: Option<RunState>,
    /// Whether this session has been hidden from the chat rail (`POST /api/agents/run/hide`).
    ///
    /// `POST /api/agents/runs` (one agent, whole) always carries it either way — the open
    /// conversation, and a workbench that deliberately shows everything, both need the flag rather
    /// than its absence. `GET /api/agents/runs/all`'s `?hidden=` is what turns it into a filter,
    /// server-side, for the one reader that must never draw a hidden run: the rail's main listing
    /// (`?hidden=false`, kept anyway when [`Self::pending_question`] is set) and its Hidden band
    /// (`?hidden=true`, drops one already surfaced by a pending question). No `?hidden=` at all
    /// answers whole, exactly as every caller got before this flag existed.
    #[serde(default)]
    pub hidden: bool,
    /// Whether this conversation has been starred (`POST /api/agents/run/star`) — kept deliberately,
    /// out of a rail that is otherwise ordered by recency alone.
    ///
    /// Like `hidden` it is carried by the listing and applied by the client, but it means more than a
    /// view: a starred session is exempt from the per-agent session cap, so this is also the flag
    /// that says why a very old conversation is still here.
    #[serde(default)]
    pub starred: bool,
    /// Who asked for this run: `human` (a person, at the panel or a terminal), `agent:<name>`
    /// (another agent's run started it), `automation` (a trigger or a script), or empty for a
    /// session opened before the store began writing it down. Mirrors `adi_agents::launcher`.
    ///
    /// Carried by the *listing* because it is what the rail's "started by me" filter reads, and a
    /// rail cannot ask four hundred conversations one at a time. An empty value is deliberately
    /// **not** a person: a filter that swept in everything unattributed would show a year of
    /// agent-spawned history under a person's name.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub launched_by: String,
    /// How this run differs from its agent's definition, on one line — `model=opus`, `sandbox
    /// unset`. Empty for the overwhelming majority, which run the agent as defined.
    ///
    /// A sentence rather than the map, because this is what a *listing* needs: the values are the
    /// conversation's own business, and a rail is scanned for which row was run on something else.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub overrides: String,
    /// The question this conversation is waiting on a person for, if it is waiting on one.
    ///
    /// Carried by the *listing* and not only by the open chat, because "which of these needs me?"
    /// is the question a rail of forty conversations exists to answer. `running: false` alone
    /// cannot: finished and blocked-on-you look identical from there, and they are opposites.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pending_question: Option<AgentAsk>,
    /// What became of the run, once it has stopped — the engine's own verdict, carried by the
    /// listing for the same reason `pending_question` is: `running: false` says a run is over and
    /// nothing at all about whether it worked, and the alternative is opening every one to find out.
    /// `None` while it runs, and for runs that ended before the store began keeping this.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub outcome: Option<AgentRunOutcome>,
    /// The wakes this conversation has registered — what it is waiting on the world for.
    ///
    /// Carried by the *listing* for the third time and the same reason: a rail is scanned for which
    /// of forty rows is still alive, and a conversation that stopped with an await pending is alive
    /// in a way `running: false` cannot express. It is not the "needs you" band either — nobody has
    /// to do anything about one — which is why it is its own field beside `pending_question` rather
    /// than folded into it.
    ///
    /// Empty for the overwhelming majority of runs, and omitted from the wire when it is.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub awaits: Vec<AgentAwait>,
}

/// How a run ended, as reported by whatever engine ran it.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct AgentRunOutcome {
    /// The engine's own word for how it ended (`completed`, `api_error`, `aborted_tools`, …).
    /// Absent from an engine that reports no such thing.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub terminal_reason: Option<String>,
    /// Whether the engine called it a failure — the one field to branch on without knowing any
    /// particular engine's vocabulary.
    #[serde(default)]
    pub is_error: bool,
    /// Cost in micro-dollars (1e-6 USD).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cost_micro_usd: Option<u64>,
    /// How long the run actually took, wall clock (ADI-MONO-131) — not the engine's own figure,
    /// which is [`active_ms`](Self::active_ms).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub duration_ms: Option<u64>,
    /// What the engine itself reported for its own active time — `duration_ms`'s entire meaning
    /// before ADI-MONO-131.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub active_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub num_turns: Option<u64>,
    /// The opening of what the run answered.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub result_head: String,
    /// Unix milliseconds the ending was noticed — later than when it happened, for a run nobody
    /// was watching.
    #[serde(default)]
    pub noted_at: u64,
}

/// `POST /api/agents/runs` — a headless agent's run history, newest first. `interactive` is true for
/// pty backends, which keep no run history (their live session is the run) and so return `runs: []`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AgentRuns {
    pub name: String,
    #[serde(default)]
    pub interactive: bool,
    /// Whether these runs are *conversations* you can answer rather than one-shot runs — so the
    /// client shows a chat transcript + reply box instead of a plain log. Mirrors `caps.answerable`,
    /// kept for existing callers.
    #[serde(default)]
    pub answerable: bool,
    /// The backend's full capability profile — drives which container and progress columns to show.
    #[serde(default = "default_caps")]
    pub caps: AgentCapabilities,
    #[serde(default)]
    pub runs: Vec<AgentRunInfo>,
}

/// `GET /api/agents/runs/all` — the run history of **every** agent, in one round-trip, for the
/// cross-agent chat index. One [`AgentRuns`] per agent (same shape as `/api/agents/runs`), so the
/// client can flatten them into a single "all chats" list and open any conversation.
///
/// `?limit=N` asks for only the newest N sessions *across every agent* — the page the chat rail
/// opens on — plus every session that is running or blocked on a person, which is kept whatever
/// its age because those are inboxes rather than history. Every agent is still listed either way,
/// because an agent with no session left in the window is still one the client has to know the
/// shape of; it is the runs that are cut.
///
/// `?hidden=false` narrows the answer to what the rail's main list may draw — a hidden run stays
/// out unless it carries a [`AgentRunInfo::pending_question`], which stays wherever it would have
/// shown regardless; `?hidden=true` answers with the mirror of that (hidden and *not* asking a
/// question) for the rail's own Hidden band. Leave `hidden` off the request entirely and every run
/// comes back, exactly as before this parameter existed — what a workbench asks for, and what an
/// older client that has never heard of `?hidden=` still gets.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AllAgentRuns {
    pub agents: Vec<AgentRuns>,
    /// How many sessions exist in all — after the `?hidden=` narrowing, if any, but before the
    /// `?limit=` cut — what tells a paged client whether asking for more would bring anything
    /// back. Equal to the number carried when the answer is whole.
    #[serde(default)]
    pub total: usize,
    /// The username this request asked as — the mesh credential's own name, when the gateway
    /// attached one (`adi_mesh`'s `FLEET_USER_HEADER`, read into `handlers::agents::FleetSender`)
    /// — or `None` for a request that never left this machine. What `?filter=me` narrows the
    /// index by, and what the client reads to mirror that narrowing over `watch.runs`, which this
    /// parameter never touches.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub asking_user: Option<String>,
    /// The sessions rail's server-side grouping, worked out here rather than by the client:
    /// `?group=project` answers with one entry per project that still holds a session after every
    /// narrowing and the cut, in the order the rail draws them — projects by display name, then
    /// agents in no project last. `?group=agent` answers with one entry per agent that still holds
    /// a session, paged per agent. `&group_limit=N` makes that cut N sessions per group rather
    /// than `?limit=` across the index, and `&group_more=<key>:<n>,…` widens single groups
    /// (`<project>` or `~` for projects; `<agent>` for agents). Empty, and omitted from the wire,
    /// when the request did not ask; an older server that has never heard of `?group=` answers
    /// empty too, which the client reads as "this source could not say".
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub groups: Vec<RunGroup>,
}
