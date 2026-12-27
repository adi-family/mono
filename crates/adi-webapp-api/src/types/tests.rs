use super::*;

fn tool(name: &str, input: &str, status: AgentToolStatus) -> AgentStep {
    AgentStep::Tool {
        name: name.to_string(),
        input: input.to_string(),
        status,
        output: "…".to_string(),
    }
}

/// The fold's whole claim: a run becomes the line the transcript already drew for it. The four
/// fields here are what a closed `adi_ui::Did` renders, so if this is right the screen cannot
/// tell a folded conversation from an unfolded one.
#[test]
fn a_folded_run_carries_what_a_closed_one_shows() {
    let folded = fold_steps(vec![
        tool("Read", r#"{"file_path":"/tmp/a"}"#, AgentToolStatus::Ok),
        AgentStep::Thinking {
            text: "so the retry loop has no backoff".to_string(),
        },
        tool(
            "Bash",
            r#"{"command":"cargo  test\n  --all"}"#,
            AgentToolStatus::Running,
        ),
        tool("Read", r#"{"file_path":"/tmp/b"}"#, AgentToolStatus::Ok),
    ]);
    let [
        AgentStep::Calls {
            from,
            to,
            count,
            tools,
            preview,
            status,
            status_text,
        },
    ] = folded.as_slice()
    else {
        panic!("one run, folded to one header: {folded:?}");
    };
    assert_eq!(
        (*from, *to, *count),
        (0, 4, 4),
        "thinking is in the run, and counts"
    );
    assert_eq!(tools, &["Read", "thinking", "Bash"]);
    // The call still running is the head, not the last one — it is what is happening now.
    assert_eq!(preview, "cargo test --all");
    assert_eq!(*status, AgentToolStatus::Running);
    assert_eq!(*status_text, None);
}

/// Text is the divider, and always was: what the agent said mid-turn ends the run before it, so
/// a turn folds into the same sequence of receipts and paragraphs it drew unfolded.
#[test]
fn something_said_mid_turn_breaks_a_run_in_two() {
    let folded = fold_steps(vec![
        tool("Grep", "{}", AgentToolStatus::Ok),
        AgentStep::Message {
            text: "found it".to_string(),
        },
        tool("Edit", "{}", AgentToolStatus::Error),
        tool("Bash", "{}", AgentToolStatus::Ok),
    ]);
    let ranges: Vec<(usize, usize, usize)> = folded
        .iter()
        .filter_map(|s| match s {
            AgentStep::Calls {
                from, to, count, ..
            } => Some((*from, *to, *count)),
            _ => None,
        })
        .collect();
    assert_eq!(ranges, [(0, 1, 1), (2, 4, 2)]);
    assert!(
        matches!(folded[1], AgentStep::Message { .. }),
        "the words stay where they were said",
    );
}

/// A `Write` call's first argument is the whole file it wrote. Unclipped, that preview crossed
/// the wire in place of the calls it was standing in for — 12 KB to fill a line the box
/// truncates at a couple of hundred pixels.
#[test]
fn a_preview_is_cut_before_it_can_be_bigger_than_what_it_replaced() {
    let long = "x".repeat(10_000);
    let input = serde_json::json!({ "content": long }).to_string();
    let preview = AgentStep::preview_of(&input);
    assert!(
        preview.chars().count() <= AgentStep::PREVIEW + 1,
        "{}",
        preview.len()
    );
    assert!(preview.ends_with('\u{2026}'));
}

/// Counts are append-only, which is what lets a server watching a conversation count each turn
/// once instead of re-counting the lot every second. Adding in two goes must land where adding
/// in one does, or the incremental path quietly reports a different conversation.
#[test]
fn counting_a_transcript_in_two_halves_lands_where_counting_it_whole_does() {
    let turn = |seq: usize, role: &str, steps: Vec<AgentStep>| AgentTurn {
        role: role.to_string(),
        text: "said".to_string(),
        seq,
        at: 1_000 + seq as u64,
        pending: false,
        queued: false,
        mode: QueueMode::Regular,
        images: Vec::new(),
        steps,
        metrics: None,
        markers: Vec::new(),
        reactions: Vec::new(),
    };
    let turns = vec![
        turn(0, "user", Vec::new()),
        turn(
            1,
            "assistant",
            vec![
                tool("Bash", "{}", AgentToolStatus::Ok),
                tool("Edit", "{}", AgentToolStatus::Error),
            ],
        ),
        turn(2, "user", Vec::new()),
        turn(
            3,
            "assistant",
            vec![tool("Bash", "{}", AgentToolStatus::Ok)],
        ),
    ];

    let whole = AgentChatStats::of(&turns);
    let mut halves = AgentChatStats::default();
    halves.add(&turns[..2]);
    halves.add(&turns[2..]);
    halves.finish();

    assert_eq!(whole, halves);
    assert_eq!(whole.tools, 3);
    assert_eq!(whole.by_tool[0].tool, "Bash", "most used first");
    assert_eq!(whole.by_tool[0].calls, 2);
    assert_eq!(
        whole.failed.len(),
        1,
        "and the one that failed is somewhere to go"
    );
    assert_eq!((whole.failed[0].turn, whole.failed[0].step), (1, 1));
}

/// Everything the grant field shows an operator is a family something enforces.
///
/// Runs without the `server` feature — the wasm frontend builds this crate that way, and this
/// is the half of the pin that a bare `cargo test -p adi-webapp-api` can still make.
#[test]
fn the_grant_placeholder_only_offers_families_that_are_enforced() {
    let offered: Vec<&str> = GRANT_PLACEHOLDER
        .split(|c: char| c.is_whitespace() || c == ',')
        .filter(|word| word.contains(':'))
        .map(|word| word.split(':').next().unwrap_or_default())
        .collect();
    assert!(
        !offered.is_empty(),
        "{GRANT_PLACEHOLDER:?} offers no grant at all"
    );
    for family in &offered {
        assert!(
            ENFORCED_GRANT_FAMILIES.contains(family),
            "the grant field offers `{family}:`, which nothing enforces"
        );
    }
}

/// The other half: the list this crate advertises is exactly the list `adi-mesh` acts on.
///
/// Behind the `server` feature because that is where `adi-mesh` is in the graph at all. It
/// runs under `cargo test --workspace` (adi-app turns the feature on), which is the gate that
/// matters — a family that starts being enforced, or stops, fails here rather than drifting.
#[cfg(feature = "server")]
#[test]
fn the_advertised_families_are_the_ones_adi_mesh_enforces() {
    use adi_mesh::fleet::Grant;
    use std::str::FromStr as _;

    assert_eq!(
        ENFORCED_GRANT_FAMILIES,
        Grant::ENFORCED_FAMILIES,
        "the operator-facing list and the enforcement path disagree"
    );

    // Not a comparison of two constants that were copied from each other: ask real grants.
    for (raw, enforced) in [
        ("http:*", true),
        ("http:nosh", true),
        ("tcp:127.0.0.1:22", false),
        ("ctl:read", false),
    ] {
        let grant = Grant::from_str(raw).expect("a grant that must still parse");
        assert_eq!(grant.is_enforced(), enforced, "{raw}");
        assert_eq!(
            ENFORCED_GRANT_FAMILIES.contains(&grant.family()),
            enforced,
            "{raw} is advertised out of step with what enforces it"
        );
    }
}

#[test]
fn event_step_serializes_as_kind_event_and_compacts_into_tool_folds() {
    let ev = AgentStep::Event {
        name: "Agent reviewer started".into(),
        event_type: "agent.started".into(),
        metadata: serde_json::json!({ "agent": "reviewer", "run_id": "r1" }),
    };
    let wire = serde_json::to_value(&ev).expect("serialize");
    assert_eq!(wire["kind"], "event");
    assert_eq!(wire["name"], "Agent reviewer started");
    assert_eq!(wire["type"], "agent.started");
    assert_eq!(wire["metadata"]["agent"], "reviewer");
    assert_eq!(wire["metadata"]["run_id"], "r1");
    assert!(
        ev.in_run(),
        "non-hidden events compact into tool runs by default"
    );

    let steps = vec![
        AgentStep::Tool {
            name: "Bash".into(),
            input: "adi-mono agents run reviewer".into(),
            status: AgentToolStatus::Ok,
            output: String::new(),
        },
        ev.clone(),
        AgentStep::Tool {
            name: "Read".into(),
            input: "lib.rs".into(),
            status: AgentToolStatus::Ok,
            output: String::new(),
        },
    ];
    let folded = fold_steps(steps.clone());
    assert_eq!(folded.len(), 1, "single compacted run: {folded:?}");
    assert!(matches!(
        &folded[0],
        AgentStep::Calls { from: 0, to: 3, count: 3, tools, .. }
        if tools == &["Bash", "Agent", "Read"]
    ));

    // Explicit visible rule still splits the run into tool run, event, tool run.
    let split = fold_steps_with(steps, |event_type| event_type == "agent.started");
    assert_eq!(split.len(), 3, "tool run, event, tool run: {split:?}");
    assert!(matches!(split[0], AgentStep::Calls { count: 1, .. }));
    assert_eq!(split[1], ev);
    assert!(matches!(split[2], AgentStep::Calls { count: 1, .. }));
}

#[test]
fn non_hidden_events_compact_into_one_actions_group_by_default() {
    let ev = |name: &str, event_type: &str| AgentStep::Event {
        name: name.into(),
        event_type: event_type.into(),
        metadata: serde_json::Value::Null,
    };
    let turn_started = ev("Turn started", "turn.started");
    let agent_started = ev("Agent reviewer started", "agent.started");
    let task_created = ev("Task T-1 created", "task.created");
    let kb_created = ev("Knowledge note added", "knowledge.created");
    let kb_deleted = ev("Knowledge note deleted", "knowledge.deleted");

    let steps = vec![
        turn_started,
        tool("mcp__adi__PyCode", "{}", AgentToolStatus::Ok),
        tool("mcp__adi__PyCode", "{}", AgentToolStatus::Ok),
        ev("Waiting on adi.agents.run.finished", "await.registered"),
        agent_started,
        tool("Bash", "{}", AgentToolStatus::Ok),
        task_created,
        ev("Workflow nightly started", "workflow.started"),
        kb_created,
        kb_deleted,
    ];

    let folded = fold_steps(steps);
    assert_eq!(folded.len(), 1, "unexpected folded shape: {folded:?}");
    assert!(matches!(
        &folded[0],
        AgentStep::Calls { from: 0, to: 10, count: 10, tools, .. }
        if tools == &["Turn started", "mcp__adi__PyCode", "Waiting", "Agent", "Bash", "Task", "Workflow", "Knowledge"]
    ));
}

#[test]
fn fold_steps_with_honors_custom_visibility_selection() {
    let waiting = AgentStep::Event {
        name: "Waiting on build".into(),
        event_type: "await.registered".into(),
        metadata: serde_json::Value::Null,
    };
    let steps = vec![
        tool("Bash", "{}", AgentToolStatus::Ok),
        waiting.clone(),
        tool("Read", "{}", AgentToolStatus::Ok),
    ];
    // When the caller marks await.registered visible, it breaks the fold instead of compacting.
    let custom = fold_steps_with(steps, |event_type| event_type == "await.registered");
    assert_eq!(custom.len(), 3);
    assert_eq!(custom[1], waiting);

    let rules = vec!["agent.".to_string(), "await.registered".to_string()];
    assert!(matches_visible_events("agent.started", &rules));
    assert!(matches_visible_events("await.registered", &rules));
    assert!(!matches_visible_events("task.created", &rules));
    assert!(!matches_visible_events("await.other", &rules));
}

#[test]
fn hidden_events_are_omitted_without_splitting_runs_or_counting() {
    let ev = |name: &str, event_type: &str| AgentStep::Event {
        name: name.into(),
        event_type: event_type.into(),
        metadata: serde_json::Value::Null,
    };
    assert_eq!(
        default_event_visibility("agent.stopped"),
        EventVisibility::Hidden
    );
    assert_eq!(
        default_event_visibility("agent.updated"),
        EventVisibility::Hidden
    );
    assert_eq!(
        default_event_visibility("agent.started"),
        EventVisibility::Compacted
    );

    let steps = vec![
        ev("Agent helper updated", "agent.updated"),
        tool("mcp__adi__PyCode", "{}", AgentToolStatus::Ok),
        ev("Agent helper stopped", "agent.stopped"),
        tool("Bash", "{}", AgentToolStatus::Ok),
        ev("Agent helper stopped again", "agent.stopped"),
    ];
    let folded = fold_steps(steps);
    assert_eq!(
        folded.len(),
        1,
        "hidden events should not split runs: {folded:?}"
    );
    assert!(matches!(
        &folded[0],
        AgentStep::Calls { from: 1, to: 4, count: 2, tools, .. }
        if tools == &["mcp__adi__PyCode", "Bash"]
    ));

    // A turn containing only hidden events folds to empty.
    assert!(fold_steps(vec![ev("Agent stopped", "agent.stopped")]).is_empty());

    // Tool calls can also be hidden completely or shown standalone via visible/hidden rules.
    let hidden_tools = fold_steps_with_step_visibility(
        vec![
            tool("mcp__adi__PyCode", "{}", AgentToolStatus::Ok),
            ev("Waiting on build", "await.registered"),
        ],
        |step| resolve_step_visibility(step, None, Some(&["tool.call".to_string()])),
    );
    assert!(matches!(
        hidden_tools.as_slice(),
        [AgentStep::Calls { from: 1, to: 2, count: 1, tools, .. }]
        if tools == &["Waiting"]
    ));

    let visible_tools =
        fold_steps_with_step_visibility(vec![tool("Bash", "{}", AgentToolStatus::Ok)], |step| {
            resolve_step_visibility(step, Some(&["tool.call".to_string()]), None)
        });
    assert!(matches!(visible_tools.as_slice(), [AgentStep::Tool { name, .. }] if name == "Bash"));
}

#[test]
fn session_status_labels_folded_actions_without_inflating_count_and_resets_per_group() {
    let status = |text: &str| AgentStep::Event {
        name: text.into(),
        event_type: "session.status".into(),
        metadata: serde_json::Value::Null,
    };
    assert_eq!(
        default_event_visibility("session.status"),
        EventVisibility::Hidden
    );

    let steps = vec![
        status("Читаю код"),
        tool("Read", "{}", AgentToolStatus::Ok),
        status("Собираю adi-app"),
        tool("Bash", "{}", AgentToolStatus::Ok),
        AgentStep::Message {
            text: "Промежуточный ответ".into(),
        },
        tool("Bash", "{}", AgentToolStatus::Ok),
        status("Проверяю"),
        status(""),
        tool("Read", "{}", AgentToolStatus::Ok),
    ];

    let folded = fold_steps(steps);
    assert_eq!(folded.len(), 3, "unexpected folded shape: {folded:?}");
    assert!(matches!(
        &folded[0],
        AgentStep::Calls {
            from: 1,
            to: 4,
            count: 2,
            tools,
            status_text: Some(text),
            ..
        } if tools == &["Read", "Bash"] && text == "Собираю adi-app"
    ));
    assert!(matches!(&folded[1], AgentStep::Message { text } if text == "Промежуточный ответ"));
    assert!(matches!(
        &folded[2],
        AgentStep::Calls {
            from: 5,
            to: 9,
            count: 2,
            tools,
            status_text: None,
            ..
        } if tools == &["Bash", "Read"]
    ));

    // A status event with no preceding actions before a message does not leak past the message.
    let isolated = fold_steps(vec![
        status("Stale"),
        AgentStep::Message { text: "Hi".into() },
        tool("Bash", "{}", AgentToolStatus::Ok),
    ]);
    assert!(matches!(
        &isolated[1],
        AgentStep::Calls {
            status_text: None,
            ..
        }
    ));
}

#[test]
fn reply_to_run_defaults_mode_to_asap_and_honors_explicit_regular() {
    let omitted: ReplyToRun =
        serde_json::from_str(r#"{"name":"agent","run_id":"r1","message":"hi"}"#).unwrap();
    assert_eq!(omitted.mode, QueueMode::Asap);

    let regular: ReplyToRun =
        serde_json::from_str(r#"{"name":"agent","run_id":"r1","message":"hi","mode":"regular"}"#)
            .unwrap();
    assert_eq!(regular.mode, QueueMode::Regular);

    let asap: ReplyToRun =
        serde_json::from_str(r#"{"name":"agent","run_id":"r1","message":"hi","mode":"asap"}"#)
            .unwrap();
    assert_eq!(asap.mode, QueueMode::Asap);
}
