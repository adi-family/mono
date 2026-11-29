//! The chat — a transcript that reads **newest first**, and stays cheap however long it
//! gets.
//!
//! # Newest first
//!
//! Every chat you have used puts the newest message at the bottom and scrolls you there.
//! This one puts it at the top. The reason is what these transcripts *are*: an agent's run
//! is long, mostly tool calls, and you come back to it to find out what just happened —
//! not to re-read it from the beginning. Newest-first means the answer is where the eye
//! already is, no scroll anchoring to fight, and no jump when a message lands while you are
//! reading.
//!
//! It also removes the single worst thing about a live transcript: keeping the view pinned
//! to the bottom while content of unknown height streams in. At the top there is nothing to
//! pin — new content pushes down, away from you, and the thing you were reading does not
//! move.
//!
//! # Cheap at any length
//!
//! Three properties do the work, and none of them is a virtual list:
//!
//! - **A keyed list.** Turns arrive as [`Entry`]s carrying an identity, and are rendered
//!   through `<For>`. A key that has not changed is not re-rendered *at all* — Leptos'
//!   keyed diff only ever calls the view function for keys it has not seen — so a settled
//!   turn's DOM is untouched by the poll that lands the next one. This is the load-bearing
//!   one: see [`Entry`] for what goes wrong without it.
//! - **`content-visibility: auto`** on every said turn. The browser skips layout, paint and
//!   style for anything off screen — virtualisation done by the engine, with no windowing,
//!   no scroll maths, and no rows that pop in wrong.
//! - **`contain-intrinsic-size`** beside it, so a skipped turn still reserves a plausible
//!   height. That is what keeps the scrollbar honest and stops the page shuddering as turns
//!   enter and leave. It only tells the truth because the list is keyed: the size the
//!   browser remembers is remembered *per element*, so an element that keeps its identity
//!   keeps a size that still describes what is inside it.
//!
//! Every turn also carries `shrink-0`, and that one is not an optimisation — see [`LAZY`].
//!
//! Find-in-page, `Ctrl+F`, anchors and screen readers all still see everything, which is
//! what a JS virtual list takes away.
//!
//! # What it looks like
//!
//! The transcript is the product (`design/DESIGN.md` §2.1): it sits on the lightest surface,
//! in the largest body type, at the widest measure. The agent's words are plain paragraphs —
//! no bubble. A run of tool calls is a receipt, not a message: one collapsed line with a
//! hairline round it, opened on demand.

use leptos::prelude::*;

use crate::icon::{Icon, IconSize, Lucide};
use crate::{Markdown, merge};

/// Who said it.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum Role {
    /// You.
    User,
    /// The agent.
    #[default]
    Agent,
}

/// How a tool call ended, or that it has not.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum ToolState {
    /// Still going. At most one call in a transcript is, and it is the one worth showing
    /// without being asked. **Only while something is alive to finish it** — a call left
    /// live in a run that ended weeks ago is the transcript lying about the present.
    Running,
    /// It returned.
    #[default]
    Ok,
    /// It did not.
    Failed,
    /// Nothing came back: the run ended while this call was in flight. Amber rather than
    /// red, because the tool never got to fail — it was never answered.
    Unanswered,
}

impl ToolState {
    /// The 6px dot beside the call's name (§3: a state is a dot, never a fill).
    #[must_use]
    pub fn dot_classes(self) -> &'static str {
        match self {
            Self::Running => "bg-accent",
            Self::Ok => "bg-ink-3",
            Self::Failed => "bg-err",
            Self::Unanswered => "bg-warn",
        }
    }
}

/// One tool call, as the model wrote it.
///
/// `params` is a list rather than a map on purpose: the order the model wrote them in is
/// the order they are shown, because that is what it actually emitted.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ToolCall {
    pub name: String,
    pub params: Vec<(String, String)>,
    pub state: ToolState,
    /// What came back, if anything has. Shown as the result block the model is handed next.
    pub result: Option<String>,
    /// A DOM id for this one call, so something outside the transcript can send the reader to
    /// it. A failed call forty turns down a folded run is otherwise unreachable except by
    /// scrolling — the id is what makes a summary that counts failures able to point at one.
    pub anchor: Option<String>,
}

impl ToolCall {
    #[must_use]
    pub fn new(name: impl Into<String>) -> Self {
        Self {
            name: name.into(),
            params: Vec::new(),
            state: ToolState::default(),
            result: None,
            anchor: None,
        }
    }

    /// Add a parameter, in the order it was written.
    #[must_use]
    pub fn param(mut self, key: impl Into<String>, value: impl Into<String>) -> Self {
        self.params.push((key.into(), value.into()));
        self
    }

    #[must_use]
    pub fn state(mut self, state: ToolState) -> Self {
        self.state = state;
        self
    }

    #[must_use]
    pub fn result(mut self, result: impl Into<String>) -> Self {
        self.result = Some(result.into());
        self
    }

    /// Name this call in the DOM, so a link elsewhere can jump to it.
    #[must_use]
    pub fn anchor(mut self, anchor: impl Into<String>) -> Self {
        self.anchor = Some(anchor.into());
        self
    }

    /// A one-line preview: the call, flattened, with values cut short.
    #[must_use]
    pub fn summary(&self) -> String {
        let args = self
            .params
            .iter()
            .map(|(k, v)| {
                let flat = v.split_whitespace().collect::<Vec<_>>().join(" ");
                let short = if flat.chars().count() > 42 {
                    format!("{}…", flat.chars().take(42).collect::<String>())
                } else {
                    flat
                };
                format!("{k}={short}")
            })
            .collect::<Vec<_>>()
            .join(", ");
        format!("{}({args})", self.name)
    }

    /// What the receipt line shows of this call: its first argument, flattened — the command
    /// of a `Bash`, the path of a `Read`. The line is cut by the box it sits in, so nothing is
    /// truncated here; a call with no arguments shows nothing.
    #[must_use]
    pub fn preview(&self) -> String {
        self.params
            .first()
            .map(|(_, v)| v.split_whitespace().collect::<Vec<_>>().join(" "))
            .unwrap_or_default()
    }
}

/// One run of tool calls, as the transcript holds it: the receipt line, and the calls behind it
/// **if they are here**.
///
/// The split is the whole of lazy loading, and it is why the summary fields are stored rather than
/// derived. A closed run only ever shows four things — how many calls, which tools, one line of the
/// call worth showing, and how that call ended — so those four can arrive on their own, from a
/// server that left the calls (nine tenths of a transcript) on disk. [`calls`](Self::calls) is
/// `None` until a reader opens the run and whoever owns the data goes and gets them.
///
/// A caller that already holds the calls — a fixture, a finished run read whole, the simulator —
/// builds one with [`loaded`](Self::loaded), which derives the same four fields from them. There is
/// then no difference on screen between a run that was folded and one that never was, which is the
/// property that makes folding safe.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ToolRun {
    /// This run's DOM id, and what [`Chat`]'s `on_toggle` reports when it is opened. Whoever owns
    /// the transcript decides what it means — it is the address the calls are fetched by.
    pub id: String,
    /// How many calls the run holds. Not `calls.len()`: the point is that it is known before they
    /// are.
    pub count: usize,
    /// The tools used, deduped, in first-use order. Cut to three on the line.
    pub tools: Vec<String>,
    /// The one line the closed run shows — the first argument of the call worth showing.
    pub preview: String,
    /// That call's state: the dot and the word at the right of the closed line.
    pub state: ToolState,
    /// The calls themselves, once they are here. `None` draws the run as loading when opened.
    pub calls: Option<Vec<ToolCall>>,
    /// Whether it is open. Owned by the caller rather than left to the DOM, because a keyed list
    /// rebuilds an entry when its calls land and a `<details>` rebuilt from data that did not
    /// remember being open would snap shut in the reader's face.
    pub open: bool,
}

impl ToolRun {
    /// A run whose calls are already in hand: the summary is derived from them, so it reads exactly
    /// as the same run would if it had been folded.
    #[must_use]
    pub fn loaded(id: impl Into<String>, calls: Vec<ToolCall>) -> Self {
        let mut tools: Vec<String> = Vec::new();
        for call in &calls {
            if !tools.contains(&call.name) {
                tools.push(call.name.clone());
            }
        }
        let head = calls
            .iter()
            .find(|c| c.state == ToolState::Running)
            .or_else(|| calls.last());
        Self {
            id: id.into(),
            count: calls.len(),
            tools,
            preview: head.map(ToolCall::preview).unwrap_or_default(),
            state: head.map_or(ToolState::Ok, |c| c.state),
            calls: Some(calls),
            open: false,
        }
    }

    /// A run that is only its receipt line — the calls are somewhere else until somebody asks.
    #[must_use]
    pub fn folded(
        id: impl Into<String>,
        count: usize,
        tools: Vec<String>,
        preview: impl Into<String>,
        state: ToolState,
    ) -> Self {
        Self {
            id: id.into(),
            count,
            tools,
            preview: preview.into(),
            state,
            calls: None,
            open: false,
        }
    }

    /// Open it. What a caller sets on a run the reader has already opened, so it stays open through
    /// the rebuild that brings its calls.
    #[must_use]
    pub fn open(mut self, open: bool) -> Self {
        self.open = open;
        self
    }

    /// Its calls, when they have arrived.
    #[must_use]
    pub fn with_calls(mut self, calls: Vec<ToolCall>) -> Self {
        self.calls = Some(calls);
        self
    }
}

/// Something that was attached to a message: where to fetch it, what to call it, and whether it is
/// a picture at all.
///
/// A URL rather than bytes. A transcript is re-rendered on every poll, and the browser is already
/// the thing that caches a file by its address — handing it one is how a chat with a dozen
/// screenshots in it stays a chat rather than a download.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Attachment {
    pub url: String,
    /// The alt text, and what a reader sees on hover — the file's own name in this tree.
    pub name: String,
    pub kind: AttachmentKind,
}

/// Whether an attachment can be *shown* or only linked to.
///
/// The difference is not decoration: a PDF drawn as an `<img>` is a broken image with a filename
/// nobody can read, where the same row as a link is a thing you can open.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AttachmentKind {
    /// A picture the browser draws — the four types a message can carry into a model's request.
    Picture,
    /// Anything else: shown as a named link, and opened by whatever the reader has for it.
    File,
}

/// One entry in a transcript.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Turn {
    /// Something said, in Markdown, with whatever was attached to it.
    Said {
        role: Role,
        body: String,
        /// Attached images, drawn above the words. Only ever on a [`Role::User`] turn in this
        /// tree — pictures travel from the person to the model, not back.
        images: Vec<Attachment>,
        /// Which machine the conversation this was said in runs on. `None` says nothing, which
        /// is the right answer whenever there is only one machine to be on.
        from: Option<String>,
        /// Who said it, when the platform stamped a name on the message itself. Wins over
        /// [`from`](Self::Said::from) — see the `by` prop on [`Said`].
        by: Option<String>,
    },
    /// A run of tool calls with no words between them. **Text is the divider**: everything
    /// the agent did between one thing it said and the next folds into a single run, which
    /// is exactly the unit you want to open or ignore.
    Did(ToolRun),
    /// Something the **platform** put into the conversation rather than either speaker — a
    /// wake, a settled question, a nudge. See [`Note`].
    Noted(Note),
    /// A platform milestone recorded mid-turn (e.g. another agent launched, a workflow started).
    /// Rendered outside folded tool runs; clickable when `action` or `href` is set.
    Event(PlatformEvent),
}

/// One platform milestone on a turn's timeline (`Step::Event`).
///
/// Quiet by default; when [`action`](Self::action) or [`href`](Self::href) is set, the whole row
/// is clickable with a trailing `arrow-up-right` affordance (`DESIGN.md` §8 — no repeated "Open"
/// word per row).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PlatformEvent {
    pub icon: Lucide,
    pub name: String,
    /// Machine identifier beside the label (run id, task id, workflow run key), set in mono.
    pub detail: Option<String>,
    /// Opaque payload passed to [`Chat`]'s `on_event` callback for in-app navigation.
    pub action: Option<String>,
    /// Link destination when the event opens a page directly.
    pub href: Option<String>,
}

/// One run of a [`Note`]'s header: human words, or a machine string.
///
/// Split so the header can obey the mono rule (`design/DESIGN.md` §3) mid-sentence: an event
/// name is a string a machine produced and gets Geist Mono, while the words around it are
/// prose and do not. Each run is its own flex item, so nothing has to carry its own spaces.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Word {
    /// Prose — sans, in the header's own colour.
    Text(String),
    /// A path, an id, an event name: mono, `--code`.
    Code(String),
}

/// Something the platform said into a conversation: an [await](https://docs.rs/) firing, an
/// ask settling, a goal going unanswered.
///
/// **A third speaker.** The transcript has had two — you, on the raised surface, and the agent,
/// as plain paragraphs — and these are neither. Drawn as neither: the [`Ask`](crate::Ask) block's
/// shape (a 2px left rule and 18px of padding, §6), a 12px `--ink-3` header, and the body a
/// step quieter than the agent's words. It is narration about the conversation, so it reads
/// below the things being narrated.
///
/// The header is where the facts go — which await, what woke it, whether a check ran — because
/// they arrive as data (`adi_agents::marker`) and a header is where a reader looks for "what is
/// this block". The body is whatever prose came with it, unedited.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Note {
    /// The kind, at a glance. Paired with the words beside it, never alone (§9).
    pub icon: Lucide,
    /// The header line: what happened, in sentence case.
    pub head: Vec<Word>,
    /// The id this thing is addressed by — `a7f3` for an await, the ask's id. Set in mono at
    /// the far right, out of the sentence's way, because it is what you would type to look the
    /// thing up and not what you read the line for. `None` when there is nothing to name.
    pub id: Option<String>,
    /// Markdown, the same as anything else said. Empty draws no body at all.
    pub body: String,
}

/// A turn with the identity that keeps it still.
///
/// The key is why this type exists. A transcript is re-derived from a snapshot on every poll,
/// and the list is drawn newest-first — so **every** arriving turn shifts the position of
/// every turn already on screen. Diffed by position, that means each slot is rebuilt against
/// a different turn than it held a moment ago: markdown re-parsed and re-highlighted from
/// scratch for the whole transcript once a second, a `<details>` you had opened now standing
/// over somebody else's tool run, and the height the browser remembered for a skipped turn
/// now describing the wrong one. Diffed by key, none of that happens — an unchanged key is
/// not rendered again at all.
///
/// The key is also the entry's **DOM id** by default, so whatever names an entry can also
/// link to it. It therefore has to be unique within the transcript and valid as an id; the
/// caller picks it, because only the caller knows what an entry *is*.
///
/// # When the key has to move and the address must not
///
/// A keyed list is not re-rendered for a key it has already seen — that is the whole saving,
/// and it means an entry whose *content* changed under an unchanged key would simply never be
/// drawn again. A folded run of tool calls does exactly that: its calls arrive, from a fetch,
/// minutes after the entry was first built. So the key carries the fold state
/// ([`redrawn_as`](Self::redrawn_as)) while the id stays what everything links to — the
/// alternative being an anchor that goes dead the moment a reader opens the run it points into.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Entry {
    /// The list's identity for this entry: stable while the entry is unchanged, and different
    /// the moment it must be drawn again.
    pub key: String,
    /// Its address — the DOM id, unique in the transcript. Equal to the key unless the caller
    /// said otherwise.
    pub id: String,
    pub turn: Turn,
}

impl Entry {
    #[must_use]
    pub fn new(id: impl Into<String>, turn: Turn) -> Self {
        let id = id.into();
        Self {
            key: id.clone(),
            id,
            turn,
        }
    }

    /// Draw this entry again when `variant` changes, without moving where it lives.
    ///
    /// For content that changes outside the poll that keys the list — a run of calls that has
    /// been fetched, a block that has been opened. The variant is appended to the key, which
    /// makes it a different entry to the list and the same entry to every link.
    #[must_use]
    pub fn redrawn_as(mut self, variant: &str) -> Self {
        self.key = format!("{}#{variant}", self.id);
        self
    }
}

/// Key a list by position — for a transcript that is not going to change, which is what a
/// fixture and a finished run both are.
///
/// **Never for a live one.** A position is not an identity the moment anything is prepended,
/// and newest-first prepends every time: use it there and every key shifts onto the wrong
/// turn, which is the exact failure keying exists to prevent.
#[must_use]
pub fn by_position(turns: Vec<Turn>) -> Vec<Entry> {
    turns
        .into_iter()
        .enumerate()
        .map(|(i, turn)| Entry::new(format!("turn-{i}"), turn))
        .collect()
}

/// The transcript.
///
/// Hand it entries oldest-first — the order they happened, which is the order a store keeps
/// them — and it reverses them for the screen. Nothing else in the app has to think
/// backwards.
///
/// ```ignore
/// <Chat turns=settled live=streaming/>
/// ```
#[component]
pub fn Chat(
    /// The settled transcript, oldest first. The component flips it.
    ///
    /// Settled is the point: these are keyed, and a key that stays is a turn that is never
    /// re-rendered. Anything still being written belongs in `live` instead — left in here it
    /// would keep its key while its content changed, and a keyed list would simply never
    /// show the change.
    #[prop(into)]
    turns: Signal<Vec<Entry>>,
    /// The turn still being written, if there is one — the only part of a transcript whose
    /// content changes between polls.
    ///
    /// It is drawn outside the keyed list, in a reactive closure of its own, so a streaming
    /// answer costs one turn's worth of work per poll instead of the whole transcript's. Its
    /// entries are keyed too, so the moment it settles and moves into `turns` the list
    /// recognises it rather than treating it as new.
    #[prop(optional, into)]
    live: Signal<Vec<Entry>>,
    /// What sits at the head of the transcript — **inside** its scroll, above the newest turn.
    ///
    /// This exists because the alternative does not work. A block pinned *outside* the scroll (a
    /// pending question, say) is a flex item in a column with a height: the moment it is taller
    /// than the pane its bottom is simply cut off, and there is no scrollbar anywhere that
    /// reaches it. Put it in here and it is one more thing in the feed — it scrolls like a
    /// message, because it is where the messages are.
    #[prop(optional, into)]
    lead: Option<ViewFn>,
    /// What sits at the **foot** of the transcript, below the oldest turn — where "earlier
    /// messages" goes.
    ///
    /// Newest-first is what makes this the natural place for it: older turns arrive at the end of
    /// the list, away from the reader, so a transcript can grow backwards without a single thing
    /// on screen moving. That is the one hard problem of an infinite scroll, and this feed does
    /// not have it.
    #[prop(optional, into)]
    foot: Option<ViewFn>,
    /// Told each time a reader opens or closes a run of tool calls: `(the run's id, open)`.
    ///
    /// The transcript itself holds no calls it was not given — see [`ToolRun`] — so this is how a
    /// caller that fetches them lazily hears that it is time.
    #[prop(optional, into)]
    on_toggle: Option<Callback<(String, bool)>>,
    /// Told when a reader clicks a [`Turn::Event`] carrying an `action` payload.
    #[prop(optional, into)]
    on_event: Option<Callback<String>>,
    #[prop(optional, into)] class: String,
) -> impl IntoView {
    view! {
        <div class=merge("flex flex-col gap-4 overflow-y-auto bg-bg", class)>
            // `shrink-0` for exactly the reason every turn carries it (see [`LAZY`]): this is a
            // flex item in a column with a height, and a lead that can be squeezed is a lead with
            // its second half missing.
            {lead.map(|lead| view! {
                <div class="flex max-w-[80ch] shrink-0 flex-col gap-4">{lead.run()}</div>
            })}
            // Above the settled list, because it is the newest thing there is. Rebuilt in
            // place on every poll — which is affordable precisely because it is one turn.
            //
            // Reversed in CSS rather than in Rust, and that is the same argument as the keys
            // below, in miniature. A turn's parts are append-only, so in document order a new
            // one lands at the end and disturbs nothing before it, and the unkeyed diff here
            // rebuilds only what actually changed. Reverse the vector instead and every part
            // shifts by one — which would leave a tool run you had opened standing over a
            // different run's calls, once a second, for as long as the answer takes.
            {move || {
                let parts = live.get();
                (!parts.is_empty()).then(|| view! {
                    <div class="flex shrink-0 flex-col-reverse gap-4">
                        {parts.into_iter().map(|part| entry(part, on_toggle, on_event)).collect::<Vec<_>>()}
                    </div>
                })
            }}
            <For
                each=move || {
                    let mut turns = turns.get();
                    turns.reverse();
                    turns
                }
                key=|entry: &Entry| entry.key.clone()
                let:settled
            >
                {entry(settled, on_toggle, on_event)}
            </For>
            {foot.map(|foot| view! {
                <div class="flex max-w-[80ch] shrink-0 flex-col gap-4">{foot.run()}</div>
            })}
        </div>
    }
}

/// One entry, drawn at its own address — see [`Entry`] for why that is not always its key.
fn entry(
    entry: Entry,
    on_toggle: Option<Callback<(String, bool)>>,
    on_event: Option<Callback<String>>,
) -> AnyView {
    let Entry { id, turn, .. } = entry;
    match turn {
        Turn::Said {
            role,
            body,
            images,
            from,
            by,
        } => view! { <Said id=id role=role body=body images=images from=from by=by/> }.into_any(),
        Turn::Did(run) => view! { <Did id=id run=run on_toggle=on_toggle/> }.into_any(),
        Turn::Noted(note) => view! { <Noted id=id note=note/> }.into_any(),
        Turn::Event(event) => view! { <EventRow id=id event=event on_event=on_event/> }.into_any(),
    }
}

/// A platform milestone recorded onto a turn — clickable when it carries an action or href.
#[component]
fn EventRow(id: String, event: PlatformEvent, on_event: Option<Callback<String>>) -> impl IntoView {
    let PlatformEvent {
        icon,
        name,
        detail,
        action,
        href,
    } = event;
    let body = move |clickable: bool| {
        let detail = detail.clone();
        let name = name.clone();
        view! {
            <Icon icon=icon size=IconSize::Sm class="shrink-0 text-ink-3"/>
            <span class="truncate text-small text-ink-2 group-hover:text-ink">{name}</span>
            {detail.map(|code| view! {
                <span class="ml-auto shrink-0 pl-3 font-mono text-label text-code">{code}</span>
            })}
            {clickable.then(|| view! {
                <Icon icon=Lucide::ArrowUpRight size=IconSize::Sm class="shrink-0 text-ink-3 group-hover:text-ink-2"/>
            })}
        }
    };
    if let (Some(action), Some(cb)) = (action, on_event) {
        return view! {
            <button
                id=id
                type="button"
                class=format!(
                    "{LAZY} group flex w-full items-center gap-2 rounded-r border-l-2 border-line-strong py-1.5 pl-[18px] pr-2 text-left transition-colors hover:bg-hover"
                )
                on:click=move |_| cb.run(action.clone())
            >
                {body(true)}
            </button>
        }
        .into_any();
    }
    if let Some(href) = href {
        return view! {
            <a
                id=id
                href=href
                class=format!(
                    "{LAZY} group flex w-full items-center gap-2 rounded-r border-l-2 border-line-strong py-1.5 pl-[18px] pr-2 text-left no-underline transition-colors hover:bg-hover"
                )
            >
                {body(true)}
            </a>
        }
        .into_any();
    }
    view! {
        <div
            id=id
            class=format!(
                "{LAZY} flex items-center gap-2 border-l-2 border-line-strong py-1.5 pl-[18px] pr-2"
            )
        >
            {body(false)}
        </div>
    }
    .into_any()
}

/// A note the platform left in the conversation — see [`Note`] for what it is and why it looks
/// like neither speaker.
#[component]
fn Noted(id: String, note: Note) -> impl IntoView {
    let Note {
        icon,
        head,
        id: code,
        body,
    } = note;
    let said = !body.trim().is_empty();
    let words = head
        .into_iter()
        .map(|word| match word {
            Word::Text(text) => view! { <span>{text}</span> }.into_any(),
            Word::Code(code) => {
                view! { <span class="font-mono text-code">{code}</span> }.into_any()
            }
        })
        .collect::<Vec<_>>();
    view! {
        <div id=id class=format!("{LAZY} border-l-2 border-line-strong py-1 pl-[18px]")>
            <div class="flex items-center gap-1.5 text-label text-ink-3">
                <Icon icon=icon size=IconSize::Sm class="shrink-0"/>
                {words}
                // The id sits out at the right rather than in the sentence: it is what you would
                // type to address this thing, not what you read the line for.
                {code.map(|code| view! {
                    <span class="ml-auto shrink-0 pl-3 font-mono text-code">{code}</span>
                })}
            </div>
            {said.then(|| view! { <Markdown source=body class="mt-1.5 text-small text-ink-2"/> })}
        </div>
    }
}

/// What every top-level entry wears, and every half of it is load-bearing.
///
/// **`shrink-0`** first, because this is a flex column with a height: without it a turn is a
/// flex item that can be squeezed, and one that opens — a tool run — gets squeezed. Measured
/// in the browser: an opened run came out 343px tall around 607px of content, with the
/// second half of it simply gone.
///
/// **`content-visibility: auto`** second, with an intrinsic height beside it so a skipped
/// turn still reserves room and the scrollbar does not lie. That pair is the whole
/// virtualisation story: the engine skips what is off screen, and find-in-page, anchors and
/// screen readers keep seeing everything — which is what a JS virtual list takes away.
///
/// **`max-w-[80ch]`** last: the transcript's measure (§4). Wider than that and a line of
/// prose is a line nobody finishes.
const LAZY: &str =
    "max-w-[80ch] shrink-0 [content-visibility:auto] [contain-intrinsic-size:auto_120px]";

/// One thing said.
#[component]
fn Said(
    id: String,
    role: Role,
    body: String,
    #[prop(optional)] images: Vec<Attachment>,
    /// The machine this conversation is on, named above the words. `None` draws no line at all.
    ///
    /// Deciding *when* a machine is worth naming is the caller's, not this component's: on an app
    /// showing one machine's sessions every message is on it, and a label saying so on every block
    /// is a sentence repeated forty times. The panel's rule is in `chat_source_label`.
    // `optional_no_strip`, not `optional`: the caller has an `Option<String>` in hand (a
    // conversation either has a source worth naming or has not), and plain `optional` strips the
    // Option off the setter, so the only way to pass one through would be to unwrap it first.
    #[prop(optional_no_strip)]
    from: Option<String>,
    /// Who said it, when that is known rather than assumed — the sender the platform stamped on the
    /// message (`adi_agents::marker`), which a fleet peer's message carries and yours does not.
    ///
    /// It **replaces** the line [`from`] would have drawn rather than joining it, because the two
    /// answer the same question and this one answers it better: `from` can only say which machine
    /// the conversation is on, and prefixes "You" because on one machine that is a safe assumption.
    /// A stamped name is exactly the case where it is not — the message may be somebody else's.
    #[prop(optional_no_strip)]
    by: Option<String>,
) -> impl IntoView {
    let own = match role {
        // Your own words are on the raised surface so a stretch of work can be scanned for
        // where it began; a tone, not a bubble — no border, and never a card in a card.
        Role::User => "rounded-lg bg-raise px-4 py-3",
        Role::Agent => "",
    };
    // Your own words did not come *from* the far machine — you typed them here and they were
    // carried there — so yours reads as the sessions rail reads a row: you, then the source you
    // are acting on. The agent's answer really was produced there, and needs no such hedge.
    let source = by.or_else(|| {
        from.map(|from| match role {
            Role::User => format!("You \u{b7} {from}"),
            Role::Agent => from,
        })
    });
    let said = !body.trim().is_empty();
    view! {
        <div id=id class=format!("{LAZY} {own}")>
            {source.map(|source| view! { <div class="label mb-1 text-ink-3">{source}</div> })}
            {(!images.is_empty()).then(|| view! { <Pictures images=images said=said/> })}
            {said.then(|| view! { <Markdown source=body/> })}
        </div>
    }
}

/// What was attached to a message, above its words.
///
/// A picture is capped in height rather than shown whole: a screenshot of a full window is taller
/// than the transcript pane, and a message you have to scroll past to reach the reply is a message
/// that has taken over the conversation. The whole image is one click away — each opens in its own
/// tab, which is the browser's own zoom, pan and save rather than a lightbox that reimplements all
/// three.
///
/// Anything that is not a picture is a named link instead, for the same reason it reaches the model
/// as a path: there is nothing to draw. It opens in a tab too, where the browser shows a PDF and
/// downloads what it cannot.
#[component]
fn Pictures(images: Vec<Attachment>, said: bool) -> impl IntoView {
    let gap = if said { "mb-3" } else { "" };
    view! {
        <div class=format!("flex flex-wrap items-start gap-2 {gap}")>
            {images
                .into_iter()
                .map(|image| {
                    let Attachment { url, name, kind } = image;
                    match kind {
                        AttachmentKind::Picture => {
                            let title = format!("{name} — open full size");
                            let href = url.clone();
                            view! {
                                <a
                                    class="block max-w-full overflow-hidden rounded-md border \
                                           border-line"
                                    href=href
                                    target="_blank"
                                    rel="noreferrer"
                                    title=title
                                >
                                    <img
                                        class="max-h-64 max-w-full object-contain"
                                        src=url
                                        alt=name
                                        loading="lazy"
                                    />
                                </a>
                            }
                                .into_any()
                        }
                        AttachmentKind::File => {
                            let title = format!("{name} — open this file");
                            view! {
                                <a
                                    class="flex max-w-full items-center gap-2 rounded-md border \
                                           border-line bg-raise px-3 py-2 text-mini text-ink-2 \
                                           hover:text-ink"
                                    href=url
                                    target="_blank"
                                    rel="noreferrer"
                                    title=title
                                >
                                    <Icon
                                        icon=Lucide::Paperclip
                                        size=IconSize::Sm
                                        label="Attached file"
                                    />
                                    <span class="truncate">{name}</span>
                                </a>
                            }
                                .into_any()
                        }
                    }
                })
                .collect::<Vec<_>>()}
        </div>
    }
}

/// A message said but not yet asked: your own block, hollowed out.
///
/// It is not a [`Turn`], and deliberately so — a queue is not transcript. The turns a [`Chat`]
/// holds are things that happened; this is a thing that has not, and it sits *outside* the
/// transcript (below it on screen, where the newest-first order puts what comes next). Keeping
/// it out of `Vec<Turn>` is what stops a queued message from being indistinguishable from a
/// sent one the moment anything reads the list.
///
/// Same geometry as the user's block in [`Said`], then emptied: dashed hairline, no fill, dimmed
/// text — intent rather than history.
///
/// ```ignore
/// <Queued body=text on_unqueue=Callback::new(move |()| drop_from_queue(place))/>
/// ```
#[component]
pub fn Queued(
    /// Markdown, the same as anything else said.
    #[prop(into)]
    body: String,
    /// What was attached to it. A picture pasted while the agent was still answering waits in the
    /// queue with its message, and showing the words without it would misdescribe what is about to
    /// be sent.
    #[prop(optional)]
    images: Vec<Attachment>,
    /// Take it back before the agent ever sees it. With no handler the × is not drawn, which
    /// is the honest rendering of a queue you cannot edit.
    #[prop(optional, into)]
    on_unqueue: Option<Callback<()>>,
    /// The machine it is queued on — the same fact [`Said`] carries, and wanted more here than
    /// there: this one has not gone yet, so it is the last moment taking it back is free.
    // `optional_no_strip`, not `optional`: the caller has an `Option<String>` in hand (a
    // conversation either has a source worth naming or has not), and plain `optional` strips the
    // Option off the setter, so the only way to pass one through would be to unwrap it first.
    #[prop(optional_no_strip)]
    from: Option<String>,
    /// Who queued it, when the platform stamped a name on the message — a peer's typed message
    /// waits in the same line as yours, and "You" would be the wrong word for it. Replaces the
    /// machine above for the reason the `by` prop on [`Said`] gives.
    #[prop(optional_no_strip)]
    by: Option<String>,
    /// Whether this message asked to overtake the queue (`adi_agents::store::QueueMode::Asap`)
    /// rather than wait for the turn in flight to end. Said plainly rather than left to guesswork —
    /// a queue that can hold both is a queue whose order a reader cannot otherwise reconstruct.
    #[prop(optional)]
    asap: bool,
    #[prop(optional, into)] class: String,
) -> impl IntoView {
    let head = match (by, from) {
        (Some(by), _) => format!("{by} \u{b7} queued"),
        (None, Some(from)) => format!("You \u{b7} queued \u{b7} {from}"),
        (None, None) => "You \u{b7} queued".to_string(),
    };
    let head = if asap {
        format!("{head} \u{b7} asap")
    } else {
        head
    };
    view! {
        <div class=merge(
            &format!("{LAZY} rounded-lg border border-dashed border-line-strong px-4 py-3 text-ink-3"),
            class,
        )>
            <div class="label mb-1 flex items-center gap-1 text-ink-3">
                {head}
                {on_unqueue.map(|cb| view! {
                    <button
                        class="-my-0.5 ml-auto grid size-6 place-items-center rounded-md \
                               text-ink-3 hover:bg-hover hover:text-ink"
                        type="button"
                        title="don't send this after all"
                        on:click=move |_| cb.run(())
                    >
                        <Icon icon=Lucide::X size=IconSize::Sm label="Remove from queue"/>
                    </button>
                })}
            </div>
            {(!images.is_empty())
                .then(|| view! { <Pictures images=images said=!body.trim().is_empty()/> })}
            <Markdown source=body class="text-ink-3"/>
        </div>
    }
}

/// The tools a run used, for its receipt line: all of them when there are three or fewer, the
/// first three otherwise. A run that read, grepped and edited is "Read, Grep, Edit"; one that
/// only ran shell is "Bash".
///
/// The cut is here rather than where the list is built because it is a property of the line —
/// a folded run arrives carrying every tool it used, and how many of them fit is this
/// component's business.
fn tools_line(tools: &[String]) -> String {
    match tools.len() {
        0..=3 => tools.join(", "),
        _ => format!("{}, \u{2026}", tools[..3].join(", ")),
    }
}

/// A folded run of tool calls: a receipt, not a message (§6).
///
/// Closed by default, always: a run is what you skip. It is one `<details>` for the whole
/// run rather than one per call, so opening it shows the *sequence*, which is the thing
/// worth reading — a single call out of context rarely explains anything.
///
/// The line carries the count and the tool, and the one call worth seeing without opening:
/// whatever is running now, or the last one that ran. All four come off the [`ToolRun`]
/// rather than off its calls, which is what lets a run be drawn before its calls exist.
///
/// **Open is controlled, not the DOM's.** The summary's own click is swallowed and answered by
/// the caller, because the calls may have to be fetched before there is anything to show and
/// because a keyed list rebuilds this element when they land.
#[component]
fn Did(
    id: String,
    run: ToolRun,
    /// Told each time a reader opens or closes this run: `([`ToolRun::id`], open)` — the run's own
    /// id, not this element's. Where a caller starts the fetch for a run whose calls it does not
    /// have, and where it remembers the open state, since this element does not.
    // `optional_no_strip`: the caller is [`entry`], which has an `Option` in hand already.
    #[prop(optional_no_strip)]
    on_toggle: Option<Callback<(String, bool)>>,
) -> impl IntoView {
    let count = if run.count == 1 {
        "1 action".to_string()
    } else {
        format!("{} actions", run.count)
    };
    let tools = tools_line(&run.tools);
    // The one word the closed run says about its head call, when there is one worth saying.
    // "running" is a claim about right now and must be true; a run that ended on a call says
    // so instead, which is the honest version of the flag it used to leave behind.
    let note = match run.state {
        ToolState::Running => Some(("running", "bg-accent")),
        ToolState::Unanswered => Some(("no result", "bg-warn")),
        ToolState::Failed => Some(("failed", "bg-err")),
        ToolState::Ok => None,
    };
    let preview = (!run.preview.is_empty()).then(|| run.preview.clone());
    let open = RwSignal::new(run.open);
    let toggle = {
        // The **run's** id, not this element's: `id` is where the entry lives in the document
        // (what links point at), and `ToolRun::id` is what its calls are addressed by. They are
        // different vocabularies, and reporting the wrong one is a run that opens on nothing.
        let id = run.id.clone();
        move |ev: leptos::ev::MouseEvent| {
            // The browser's own toggle is refused so that this element's state is only ever the
            // one the caller holds: a run that opened here and closed on the next rebuild would
            // be a reader's click undone by a poll.
            ev.prevent_default();
            let now = !open.get_untracked();
            open.set(now);
            if let Some(cb) = on_toggle {
                cb.run((id.clone(), now));
            }
        }
    };

    view! {
        <details
            id=id
            open=move || open.get()
            class=format!("{LAZY} group rounded-lg border border-line text-ink-3")
        >
            <summary
                class="flex cursor-pointer list-none items-center gap-2.5 rounded-lg px-3 \
                       py-2 text-small select-none hover:bg-hover hover:text-ink-2 \
                       [&::-webkit-details-marker]:hidden"
                on:click=toggle
            >
                <Icon
                    icon=Lucide::ChevronRight
                    size=IconSize::Sm
                    class="transition-transform duration-100 group-open:rotate-90"
                />
                <span class="shrink-0 font-medium text-ink-2">{format!("{count} · {tools}")}</span>
                {preview.map(|p| view! {
                    <span class="min-w-0 truncate font-mono text-mini">{p}</span>
                })}
                {note.map(|(word, dot)| view! {
                    <span class="ml-auto flex shrink-0 items-center gap-1.5 text-label">
                        <span class=format!("size-1.5 rounded-full {dot}") aria-hidden="true"></span>
                        {word}
                    </span>
                })}
            </summary>
            <div class="flex flex-col gap-3 border-t border-line px-3 py-3">
                {match run.calls {
                    Some(calls) => calls
                        .into_iter()
                        .map(|c| view! { <Call call=c/> })
                        .collect::<Vec<_>>()
                        .into_any(),
                    // Said plainly rather than with a spinner: this is one small read of one run,
                    // and a thing that is briefly absent reads better as a sentence than as motion
                    // the reader did not ask for (§8).
                    None => view! {
                        <div class="text-small text-ink-3">"Fetching these calls\u{2026}"</div>
                    }
                        .into_any(),
                }}
            </div>
        </details>
    }
}

/// One call, written the way the model wrote it.
#[component]
fn Call(call: ToolCall) -> impl IntoView {
    let dot = call.state.dot_classes();
    view! {
        <div id=call.anchor.clone() class="flex flex-col gap-1.5">
            <div class="flex items-center gap-2">
                <span class=format!("size-1.5 shrink-0 rounded-full {dot}") aria-hidden="true">
                </span>
                <span class="text-small font-medium text-ink-2">{call.name.clone()}</span>
            </div>
            <Invoke name=call.name params=call.params/>
            {call.result.map(|r| view! {
                <pre class="m-0 shrink-0 overflow-x-auto rounded-lg border border-line \
                            bg-raise px-3.5 py-3 font-mono text-mono leading-[1.6] \
                            whitespace-pre-wrap [word-break:break-word] text-ink-2">
                    <span class="text-ink-3">"<result>\n"</span>
                    {r}
                    <span class="text-ink-3">"\n</result>"</span>
                </pre>
            })}
        </div>
    }
}

/// A call as the model actually emits it.
///
/// **Not JSON.** A tool call is not a JSON document to the model — it is a block of tagged
/// text it emits into its own stream, and the result comes back as another one. Showing the
/// wire format of some transport instead teaches the reader a shape the model never saw,
/// and then they debug against it.
///
/// So this is the block: an `invoke` with a `parameter` per argument, values verbatim on
/// their own lines. It is longer than JSON and it is what is actually there.
///
/// It lives here, shared, rather than once in the transcript and again in
/// [`TurnBlocks`](crate::TurnBlocks): a simulated call that rendered differently from a real
/// one would be teaching the reader the wrong shape in exactly the screen built to show them
/// the right one.
#[component]
pub(crate) fn Invoke(
    /// The tool's name, in the tag and beside it.
    name: String,
    /// The arguments, in the order they were written.
    params: Vec<(String, String)>,
    #[prop(optional, into)] class: String,
) -> impl IntoView {
    view! {
        <pre class=merge(
            "m-0 shrink-0 overflow-x-auto rounded-lg border border-line bg-raise px-3.5 py-3 \
             font-mono text-mono leading-[1.6] whitespace-pre-wrap [word-break:break-word] \
             text-code",
            class,
        )>
            <span class="text-ink-3">"<invoke name="</span>
            <span class="text-syn-str">{format!("\"{name}\"")}</span>
            <span class="text-ink-3">">\n"</span>
            {params.into_iter().map(|(k, v)| view! {
                <span class="text-ink-3">"  <parameter name="</span>
                <span class="text-syn-str">{format!("\"{k}\"")}</span>
                <span class="text-ink-3">">"</span>
                {v}
                <span class="text-ink-3">"</parameter>\n"</span>
            }).collect::<Vec<_>>()}
            <span class="text-ink-3">"</invoke>"</span>
        </pre>
    }
}

#[cfg(test)]
mod tests {
    use super::{ToolCall, ToolRun, ToolState, tools_line};

    #[test]
    fn a_receipt_names_its_tools() {
        let one = ToolRun::loaded("r", vec![ToolCall::new("Bash"), ToolCall::new("Bash")]);
        assert_eq!(tools_line(&one.tools), "Bash");
        let mixed = ToolRun::loaded(
            "r",
            vec![
                ToolCall::new("Read"),
                ToolCall::new("Grep"),
                ToolCall::new("Read"),
                ToolCall::new("Edit"),
                ToolCall::new("Bash"),
            ],
        );
        assert_eq!(mixed.count, 5, "every call counts, deduped or not");
        assert_eq!(tools_line(&mixed.tools), "Read, Grep, Edit, \u{2026}");
    }

    /// A run built from its calls and the same run folded to a header have to read identically,
    /// or folding a transcript would change what it says. These four fields are the whole of the
    /// closed line, so these four are what a server sends in place of the calls.
    #[test]
    fn a_loaded_run_summarizes_itself_the_way_a_folded_one_arrives() {
        let calls = vec![
            ToolCall::new("Read")
                .param("file_path", "/tmp/a")
                .state(ToolState::Ok),
            ToolCall::new("Bash")
                .param("command", "cargo  build\n  --all")
                .state(ToolState::Running),
            ToolCall::new("Edit")
                .param("file_path", "/tmp/b")
                .state(ToolState::Ok),
        ];
        let loaded = ToolRun::loaded("r", calls);
        // The running call is the head, not the last one: it is what is happening now.
        assert_eq!(loaded.preview, "cargo build --all");
        assert_eq!(loaded.state, ToolState::Running);
        assert_eq!(loaded.count, 3);
        assert_eq!(loaded.tools, ["Read", "Bash", "Edit"]);
    }

    /// The key moves so a keyed list redraws the entry; the address does not, so every link into
    /// it still lands. Getting this backwards is a dead anchor or a run that never opens.
    #[test]
    fn redrawing_an_entry_moves_its_key_and_not_its_address() {
        let e = super::Entry::new(
            "adi-run-3-0",
            super::Turn::Did(ToolRun::folded(
                "adi-run-3-0",
                2,
                vec!["Bash".to_string()],
                "ls",
                ToolState::Ok,
            )),
        );
        assert_eq!(e.key, e.id);
        let open = e.clone().redrawn_as("open");
        assert_eq!(open.id, "adi-run-3-0");
        assert_ne!(open.key, e.key);
    }

    #[test]
    fn the_preview_is_the_first_argument_flattened() {
        let call = ToolCall::new("Bash")
            .param("command", "cd /tmp &&\n  ls")
            .param("description", "list");
        assert_eq!(call.preview(), "cd /tmp && ls");
        assert_eq!(ToolCall::new("thinking").preview(), "");
    }
}
