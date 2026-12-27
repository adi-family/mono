//! The one place a run's system prompt is composed.
//!
//! A prompt is the agent's own instructions with three things appended, in a fixed order: where the
//! run is, what it knows, and what it can call. Every runner in this tree follows that order, and
//! [`compose`] is the whole of it — one function, so a screen that shows a person "the prompt the
//! model receives" is showing the same string the model receives, byte for byte.
//!
//! That is not a tidiness argument. The moment composition exists twice, the second copy renders a
//! prompt nobody is ever actually run under, and every conclusion drawn from reading it is about a
//! run that did not happen.
//!
//! # Why the pieces are still separate
//!
//! [`compose`] is the whole chain, and it is what an engine with a single prompt slot wants. Some
//! engines have two — the Claude CLI takes `--system-prompt` and `--append-system-prompt`
//! separately — and for those the agent's own words and the three appended blocks go to different
//! flags. So the steps stay callable on their own, and `compose` is their composition rather than a
//! fourth thing that reimplements them.

use crate::tool_help;

use super::RunSpec;

/// This run's system prompt, whole: the agent's own words, then where it is, then what it knows,
/// then what it can call.
///
/// `stored` is whatever the engine's saved arguments already carried, used only when the spec has
/// no prompt of its own.
///
/// `None` means there is genuinely nothing to say — no prompt, no workspace note, no knowledge, no
/// tools — which is different from an empty string and is why the type says so.
#[must_use]
pub fn compose(spec: &RunSpec, stored: Option<String>) -> Option<String> {
    with_tool_help(
        spec,
        with_markers(
            spec,
            with_spawn(
                spec,
                with_knowledge(spec, with_workspace(spec, own_prompt(spec, stored))),
            ),
        ),
    )
}

/// One stretch of a composed prompt, and what it is.
///
/// Borrowed from the prompt rather than copied, and the slices are contiguous and complete: joined
/// back together they are the prompt again, exactly. That is what lets a caller tokenize each piece
/// and end up with token *ranges* for the whole rather than an approximation of them.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Section<'a> {
    /// What this stretch is, for a reader: `instructions`, `where you are`, `what you know`,
    /// `your tools`.
    pub label: &'static str,
    /// The text, verbatim.
    pub text: &'a str,
}

/// The headings [`compose`] appends, in the order it appends them.
///
/// Here rather than in the modules that write them because this is the file that knows the
/// order — and a reader splitting the prompt back up needs the order, not the individual strings.
/// They are matched at the start of a line, so a prompt that merely *mentions* `# Your tools` in
/// prose does not split there.
const HEADINGS: [(&str, &str); 8] = [
    ("where you are", "# Where you are"),
    ("what you know", "# What you know"),
    ("what you can launch", "# What you can launch"),
    (
        "messages the platform stamps",
        "# Messages the platform stamps",
    ),
    ("live progress status", LIVE_STATUS_HEADING),
    ("interactive ui snippets", UI_SNIPPETS_HEADING),
    ("what your code can call", CODE_HEADING),
    ("your tools", "# Your tools"),
];

/// Heading for the live progress status guide appended to every run alongside platform markers.
const LIVE_STATUS_HEADING: &str = "# Live progress status";

const LIVE_STATUS_NOTE: &str = r#"# Live progress status

When working on a multi-step task, report what you are doing right now with:

```sh
adi-mono sessions self status "<short phrase>"
```

This replaces the collapsed actions header (`N actions · …`) with your phrase in real time.

- Use a short, plain phrase in the user's language (3–6 words, e.g. `"Checking auth middleware"`, `"Собираю adi-app"`).
- Update it when starting a new meaningful phase of work, not on every small command.
- Prefer chaining it with your next shell command (`adi-mono sessions self status "Running tests" && cargo test`) instead of spending a separate turn just to update status.
- Pass `--clear` to revert the header to the default action count."#;

/// Heading for the concise interactive UI snippet guide appended alongside platform markers.
const UI_SNIPPETS_HEADING: &str = "# Interactive UI snippets";

const UI_SNIPPETS_NOTE: &str = r#"# Interactive UI snippets

You can render sandboxed interactive HTML widgets (charts, forms, cards, pickers) inline in chat or from any tool output:

- In a reply, emit a fenced `adi-ui` block (optionally `title="..."`) containing HTML/CSS/JS, or a fenced `adi-snippet` JSON block (`{"title":"…","html":"…","data":{…}}` or `{"tool":"<tool-id>","data":{…}}`).
- From any CLI tool or script stdout, emit a fenced `adi-ui` / `adi-snippet` block or a single line `ADI_SNIPPET:{"title":"…","html":"…","data":{…}}`.
- Snippets run in an opaque sandbox with no network access and inherit ADI theme CSS variables. Forms with `<form data-adi-chat>`, buttons with `data-adi-send="…"`, inputs/selects with `data-adi-chat-on-change`, or `window.adiSnippet.sendMessage(text)` / `updateModelContext(text)` send user choices back to chat."#;

/// The heading a code-only agent's function list opens with (see [`code_note`]).
#[cfg(unix)]
const CODE_HEADING: &str = crate::backends::code_only::NOTE_HEADING;
#[cfg(not(unix))]
const CODE_HEADING: &str = "# What your code can call";

/// A composed prompt, cut back into the sections it was assembled from.
///
/// The point is a reader, not a parser: a person shown six thousand tokens of prompt needs to see
/// where the agent's own words stop and the machinery starts, and no amount of colour does that if
/// the boundaries are guessed at. So the boundaries come from here, where they were put in.
///
/// A prompt with nothing appended is one section. A section that is not there is not reported —
/// there is no empty `what you know` for an agent with no memory.
#[must_use]
pub fn sections(prompt: &str) -> Vec<Section<'_>> {
    // Where each heading starts, in the order they appear. Searched in composition order and each
    // from the end of the last, so a heading quoted *inside* a later section cannot pull a cut
    // backwards.
    let mut cuts: Vec<(&'static str, usize)> = Vec::new();
    let mut from = 0usize;
    for (label, heading) in HEADINGS {
        let Some(at) = find_heading(prompt, from, heading) else {
            continue;
        };
        cuts.push((label, at));
        from = at + heading.len();
    }

    let mut out = Vec::with_capacity(cuts.len() + 1);
    let head = cuts.first().map_or(prompt.len(), |(_, at)| *at);
    if head > 0 {
        out.push(Section {
            label: "instructions",
            text: &prompt[..head],
        });
    }
    for (i, (label, at)) in cuts.iter().enumerate() {
        let end = cuts.get(i + 1).map_or(prompt.len(), |(_, next)| *next);
        out.push(Section {
            label,
            text: &prompt[*at..end],
        });
    }
    out
}

/// Where `heading` starts a line at or after `from`, if it does.
fn find_heading(prompt: &str, from: usize, heading: &str) -> Option<usize> {
    let mut at = from;
    while let Some(hit) = prompt[at..].find(heading) {
        let start = at + hit;
        if start == 0 || prompt.as_bytes()[start - 1] == b'\n' {
            return Some(start);
        }
        at = start + heading.len();
    }
    None
}

/// The agent's own prompt for this run: the spec's when it carries one, else whatever the engine's
/// stored arguments already said. The spec's copy is the user's prompt *unmodified* — nothing above
/// this layer writes into it any more — so it wins where both exist.
pub(super) fn own_prompt(spec: &RunSpec, stored: Option<String>) -> Option<String> {
    spec.system_prompt
        .as_deref()
        .map(str::trim)
        .filter(|prompt| !prompt.is_empty())
        .map(ToString::to_string)
        .or(stored)
}

/// `existing` with the run's location behind it, or `existing` unchanged when there is none.
///
/// Applied before [`with_tool_help`] so the order the old decorator established survives: location
/// first — it is the shorter block, and it governs every path named in the sections around it.
pub(super) fn with_workspace(spec: &RunSpec, existing: Option<String>) -> Option<String> {
    behind(existing, spec.workspace_note.as_deref())
}

/// `existing` with what the run knows behind it, or `existing` unchanged when it knows nothing.
///
/// Between the location and the tool inventory, deliberately: knowing *where* you are governs the
/// paths in every section after it, and knowing *what you know* is worth reading before the list
/// of commands you could run to find out.
pub(super) fn with_knowledge(spec: &RunSpec, existing: Option<String>) -> Option<String> {
    behind(existing, spec.knowledge_note.as_deref())
}

/// `existing` with what the run may launch behind it, or `existing` unchanged when its
/// `can_spawn` is empty.
///
/// After knowledge and before the platform's own tags, for the same reason knowledge sits after
/// location: what a run *knows* and what it may *reach* both belong ahead of the mechanics of the
/// conversation it is having.
pub(super) fn with_spawn(spec: &RunSpec, existing: Option<String>) -> Option<String> {
    behind(existing, spec.spawn_note.as_deref())
}

/// `existing` with the platform's own message tags behind it, or `existing` unchanged when the
/// caller had nothing to say about them.
///
/// After the knowledge section and before the tools, where it reads as what it is: a fact about the
/// conversation this run is having, rather than about the machine or the equipment.
pub(super) fn with_markers(spec: &RunSpec, existing: Option<String>) -> Option<String> {
    let with_marker = behind(existing, spec.marker_note.as_deref());
    if spec
        .marker_note
        .as_deref()
        .is_some_and(|note| !note.trim().is_empty())
    {
        behind(
            behind(with_marker, Some(LIVE_STATUS_NOTE)),
            Some(UI_SNIPPETS_NOTE),
        )
    } else {
        with_marker
    }
}

/// `existing` with the run's tool help behind it, or `existing` unchanged when there are no tools.
///
/// Appended, never substituted: whatever the agent was told to be survives, with the inventory
/// after it — instructions are read before equipment.
///
/// A conversation past its first turn carries the section it opened with
/// ([`RunSpec::tool_help`]) and that is used verbatim; only a fresh run renders one.
///
/// For a code-only agent the functions its code can call come first ([`code_note`]): they are
/// what it has in place of tools, and the commands below are run through one of them. Here,
/// rather than as a step of its own, so that every chain that ends in the tools — [`compose`]
/// and the Claude runners' own — carries it without each having to remember to.
pub(super) fn with_tool_help(spec: &RunSpec, existing: Option<String>) -> Option<String> {
    let existing = behind(existing, code_note(spec).as_deref());
    let block = spec
        .tool_help
        .clone()
        .or_else(|| tool_help::block(&spec.tools));
    behind(existing, block.as_deref())
}

/// What a code-only agent's code can call — every other tool as a function, and its MCP servers
/// — or `None` for an agent with its ordinary tools.
///
/// In the prompt, and not only in the one tool's description, because a description is cut
/// short by at least one engine's CLI long before this list ends
/// (`backends::harness::tools::DESCRIPTION_BUDGET`), and a prompt is not. Rendered from the spec on
/// every turn: it is a function of the agent's definition and of nothing else, so it is the same
/// text each time.
fn code_note(spec: &RunSpec) -> Option<String> {
    #[cfg(unix)]
    if spec.code.only {
        let servers: Vec<String> = spec.mcp_servers.iter().map(|s| s.id.clone()).collect();
        return Some(crate::backends::code_only::note(
            spec.code.language(),
            &servers,
        ));
    }
    let _ = spec;
    None
}

/// `note` behind `existing`, with a blank line between them — and whichever one exists when only
/// one does.
///
/// The three appenders differ only in which field they read, so the joining rule lives once: a
/// section that started drifting between them (one trimming, another not) would show up as a
/// prompt that changes shape depending on which parts of it are set.
fn behind(existing: Option<String>, note: Option<&str>) -> Option<String> {
    let Some(note) = note.map(str::trim).filter(|n| !n.is_empty()) else {
        return existing;
    };
    match existing.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        Some(prompt) => Some(format!("{prompt}\n\n{note}")),
        None => Some(note.to_string()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn spec() -> RunSpec {
        RunSpec {
            credential: None,
            cwd: std::path::PathBuf::from("/tmp"),
            path: String::new(),
            env: Vec::new(),
            inherited_strip: Vec::new(),
            arguments: serde_json::Value::Null,
            tools: Vec::new(),
            tool_help: None,
            system_prompt: None,
            workspace_note: None,
            knowledge_note: None,
            spawn_note: None,
            marker_note: None,
            mcp_servers: Vec::new(),
            code: crate::CodeTools::default(),
            cli: None,
            image_paths: Vec::new(),
        }
    }

    /// The order is the contract: instructions, then where you are, then what you know, then what
    /// you can launch, then what you can call. A run whose prompt reordered itself between two
    /// turns would throw away every cached token it had, for no reason the model could see.
    #[test]
    fn the_sections_come_in_one_order() {
        let mut spec = spec();
        spec.system_prompt = Some("You review code.".into());
        spec.workspace_note = Some("# Where you are\n\n/tmp".into());
        spec.knowledge_note = Some("# What you know\n\nnothing".into());
        spec.spawn_note = Some("# What you can launch\n\nYou may launch: `b`.".into());
        spec.tool_help = Some("# Your tools\n\nBash".into());

        assert_eq!(
            compose(&spec, None).expect("a prompt"),
            "You review code.\n\n# Where you are\n\n/tmp\n\n# What you know\n\nnothing\n\n\
             # What you can launch\n\nYou may launch: `b`.\n\n# Your tools\n\nBash",
        );
    }

    /// Nothing to say is `None`, not an empty prompt — an engine handed `Some("")` sends a system
    /// message with no content in it, which is not the same as sending none.
    #[test]
    fn a_run_with_nothing_to_say_composes_nothing() {
        assert_eq!(compose(&spec(), None), None);

        let mut blank = spec();
        blank.system_prompt = Some("   ".into());
        assert_eq!(compose(&blank, None), None);
    }

    /// The stored prompt is the fallback, never an addition: an agent whose prompt was edited must
    /// not run under the old one and the new one stacked together.
    #[test]
    fn the_specs_own_prompt_replaces_the_stored_one() {
        let mut spec = spec();
        spec.system_prompt = Some("new".into());
        assert_eq!(compose(&spec, Some("old".into())).as_deref(), Some("new"));

        spec.system_prompt = None;
        assert_eq!(compose(&spec, Some("old".into())).as_deref(), Some("old"));
    }

    /// A missing section leaves no gap behind it. Blank lines are cheap but they are not free: two
    /// runs of the same agent, one with a memory and one without, must not differ by a stray break
    /// that invalidates the cache for every token after it.
    #[test]
    fn a_section_that_has_nothing_to_say_leaves_no_hole() {
        let mut spec = spec();
        spec.system_prompt = Some("You review code.".into());
        spec.knowledge_note = Some("   ".into());
        spec.tool_help = Some("# Your tools\n\nBash".into());

        assert_eq!(
            compose(&spec, None).expect("a prompt"),
            "You review code.\n\n# Your tools\n\nBash",
        );
    }

    #[test]
    fn an_agent_with_nothing_to_launch_gets_no_spawn_section() {
        let mut spec = spec();
        spec.system_prompt = Some("You review code.".into());
        spec.tool_help = Some("# Your tools\n\nBash".into());

        assert_eq!(
            compose(&spec, None).expect("a prompt"),
            "You review code.\n\n# Your tools\n\nBash",
        );
    }

    /// The cuts are exact: joined back together the sections are the prompt again. A reader
    /// shown "instructions: 1–240" against a split that lost a newline is being shown the wrong
    /// boundary, and the whole reason to draw one is that it can be trusted.
    #[test]
    fn the_sections_are_the_prompt_again() {
        let mut spec = spec();
        spec.system_prompt = Some("You review code.".into());
        spec.workspace_note = Some("# Where you are\n\n/tmp".into());
        spec.knowledge_note = Some("# What you know\n\nnothing".into());
        spec.spawn_note = Some("# What you can launch\n\nYou may launch: `b`.".into());
        spec.tool_help = Some("# Your tools\n\nBash".into());
        let prompt = compose(&spec, None).expect("a prompt");

        let cut = sections(&prompt);
        assert_eq!(
            cut.iter().map(|s| s.label).collect::<Vec<_>>(),
            [
                "instructions",
                "where you are",
                "what you know",
                "what you can launch",
                "your tools"
            ],
        );
        assert_eq!(cut.iter().map(|s| s.text).collect::<String>(), prompt);
        assert!(cut[0].text.starts_with("You review code."));
    }

    /// A code-only agent is told what its code can call in its prompt — every function, and its
    /// MCP servers — between the conversation's own sections and the commands on its PATH, and a
    /// reader cutting the prompt up finds that section by its heading like any other. An agent
    /// with its ordinary tools is told nothing of the kind.
    #[cfg(unix)]
    #[test]
    fn a_code_only_agents_prompt_says_what_its_code_can_call() {
        let mut spec = spec();
        spec.system_prompt = Some("You review code.".into());
        spec.workspace_note = Some("# Where you are\n\n/tmp".into());
        spec.tool_help = Some("# Your tools\n\nadi-knowledge".into());
        assert!(
            !compose(&spec, None)
                .expect("a prompt")
                .contains("What your code can call"),
            "nothing for an agent with its ordinary tools"
        );

        spec.code = crate::CodeTools::ONLY_TYPESCRIPT;
        spec.mcp_servers = vec![crate::mcp_servers::ResolvedMcpServer {
            id: "n8n".to_string(),
            transport: crate::mcp_servers::ResolvedTransport::Stdio {
                command: "npx".to_string(),
                args: Vec::new(),
                env: std::collections::BTreeMap::new(),
            },
        }];
        let prompt = compose(&spec, None).expect("a prompt");
        let cut = sections(&prompt);
        assert_eq!(
            cut.iter().map(|s| s.label).collect::<Vec<_>>(),
            [
                "instructions",
                "where you are",
                "what your code can call",
                "your tools"
            ],
        );
        assert_eq!(cut.iter().map(|s| s.text).collect::<String>(), prompt);
        let code = cut[2].text;
        assert!(
            code.starts_with("# What your code can call\n\n`TsCode` is the only tool you have."),
            "{code}"
        );
        assert!(
            code.contains("## `await Edit({ new_string, old_string, path, replace_all? })`"),
            "{code}"
        );
        assert!(code.contains("`mcp.n8n`"), "its servers are named: {code}");

        spec.code = crate::CodeTools::ONLY_PYTHON;
        let python = compose(&spec, None).expect("a prompt");
        assert!(
            python.contains("## `Edit(new_string=…, old_string=…, path=…, replace_all=None)`"),
            "{python}"
        );
    }

    /// A section that was never appended is not reported as an empty one, and a prompt with none of
    /// them is a single stretch of instructions.
    #[test]
    fn a_prompt_reports_only_the_sections_it_has() {
        let mut spec = spec();
        spec.system_prompt = Some("Just words.".into());
        let bare = compose(&spec, None).expect("a prompt");
        let cut = sections(&bare);
        assert_eq!(cut.len(), 1);
        assert_eq!(cut[0].label, "instructions");

        spec.tool_help = Some("# Your tools\n\nBash".into());
        let with_tools = compose(&spec, None).expect("a prompt");
        assert_eq!(
            sections(&with_tools)
                .iter()
                .map(|s| s.label)
                .collect::<Vec<_>>(),
            ["instructions", "your tools"],
        );
    }

    /// A heading an agent merely *writes about* is prose, not a seam. Splitting there would cut an
    /// agent's own instructions in half and label the back of them as machinery.
    #[test]
    fn a_heading_quoted_in_prose_is_not_a_cut() {
        let mut spec = spec();
        spec.system_prompt =
            Some("Never write a section called `# Your tools` in your reports.".into());
        let prompt = compose(&spec, None).expect("a prompt");
        let cut = sections(&prompt);
        assert_eq!(cut.len(), 1, "one section, not two: {cut:?}");
        assert_eq!(cut[0].label, "instructions");
    }

    /// The frozen section wins over re-rendering. `tool_help` exists precisely so a conversation's
    /// prompt does not change under it between turns; deriving it fresh when one is already
    /// recorded would undo that in the one place it is enforced.
    #[test]
    fn a_conversation_keeps_the_tool_section_it_opened_with() {
        let mut spec = spec();
        spec.tool_help = Some("# Your tools\n\nwhat this conversation opened with".into());
        spec.tools = vec![adi_tools::ToolHelp {
            name: "Something".into(),
            description: Some("else entirely".into()),
            help: None,
        }];

        let composed = compose(&spec, None).expect("a prompt");
        assert!(composed.contains("what this conversation opened with"));
        assert!(!composed.contains("else entirely"));
    }

    #[test]
    fn runs_with_platform_markers_receive_live_status_and_interactive_ui_snippet_instructions() {
        let mut spec = spec();
        spec.system_prompt = Some("You help users.".into());
        spec.marker_note = Some(crate::marker::block());
        spec.tool_help = Some("# Your tools\n\nBash".into());

        let prompt = compose(&spec, None).expect("a prompt");
        assert!(prompt.contains("# Live progress status"), "{prompt}");
        assert!(prompt.contains("adi-mono sessions self status"), "{prompt}");
        assert!(prompt.contains("# Interactive UI snippets"), "{prompt}");
        assert!(prompt.contains("`adi-ui`"), "{prompt}");
        assert!(prompt.contains("`adi-snippet`"), "{prompt}");
        assert!(prompt.contains("ADI_SNIPPET:"), "{prompt}");

        let cut = sections(&prompt);
        assert_eq!(
            cut.iter().map(|s| s.label).collect::<Vec<_>>(),
            [
                "instructions",
                "messages the platform stamps",
                "live progress status",
                "interactive ui snippets",
                "your tools"
            ],
        );
        assert_eq!(cut.iter().map(|s| s.text).collect::<String>(), prompt);
    }
}
