//! The `/api/meta` surface: the state of the Meta page, which manages a single well-known global
//! agent named `adi-agent` — the default ADI agent. The page reuses the agents endpoints
//! (`/api/agents/save`, `/run`, `/peek`) to create and run it; this endpoint only reports whether
//! it exists, its current definition, and the defaults to seed a new one with (its system prompt
//! and the tools to enable on it).

use std::path::{Path, PathBuf};

use adi_agents::Agents;
use adi_config::Config;
use adi_tools::Tools;
use base64::Engine as _;

use crate::types::{DetectedAccountDto, DetectedMigrationSourceDto, MetaState};

use super::agents::agents_state;
use super::guides::{ensure_guides, prompt_section, render};
use super::response::{Response, ok_json};
use super::software::last_agy_login;

/// The well-known name of the default ADI agent the Meta page manages. Creating the agent is an
/// ordinary `/api/agents/save` under this name; this handler just decides which stored agent is
/// "the" meta-agent.
pub const ADI_AGENT_NAME: &str = "adi-agent";

/// `GET /api/meta` — report the Meta page's state: the `adi-agent` definition (if it has been set
/// up), the defaults to seed a new one with (system prompt + enabled tools), and the agent form
/// schema (whose backend list drives the setup picker).
#[must_use]
pub fn meta(store: &Agents, tools: &Tools) -> Response {
    // Scaffold the built-in guides the agent's prompt points at, so they exist on disk by the
    // time the agent is created. Idempotent and non-destructive — it never overwrites edits.
    ensure_guides(store.config());
    let state = match agents_state(store) {
        Ok(state) => state,
        Err(e) => return Response::from(&e),
    };
    let agent = state
        .agents
        .iter()
        .find(|a| a.name == ADI_AGENT_NAME)
        .cloned();
    ok_json(&MetaState {
        name: ADI_AGENT_NAME.to_string(),
        default_prompt: default_prompt(store.config()),
        default_bin_tools: default_bin_tools(tools),
        agent,
        form: state.form,
        detected_accounts: detect_local_accounts(store.config()),
        detected_migration_sources: detect_local_migration_sources(),
    })
}

/// Inspect local provider login metadata (email, plan, provenance) for the `/setup` screen.
/// Reads only non-secret identity fields; never returns tokens, keys, or raw credentials.
fn detect_local_accounts(config: &Config) -> Vec<DetectedAccountDto> {
    let Some(home) = std::env::var_os("HOME")
        .or_else(|| std::env::var_os("USERPROFILE"))
        .map(PathBuf::from)
    else {
        return Vec::new();
    };
    let claude_config_dir = std::env::var_os("CLAUDE_CONFIG_DIR").map(PathBuf::from);
    let codex_home = std::env::var_os("CODEX_HOME").map(PathBuf::from);
    let mut accounts =
        detect_local_accounts_in(&home, claude_config_dir.as_deref(), codex_home.as_deref());
    if let Some(agy) = detect_antigravity_account(config) {
        accounts.push(agy);
    }
    accounts
}

fn detect_local_accounts_in(
    home: &Path,
    claude_config_dir: Option<&Path>,
    codex_home: Option<&Path>,
) -> Vec<DetectedAccountDto> {
    let mut accounts = Vec::new();
    if let Some(claude) = detect_claude_account(home, claude_config_dir) {
        accounts.push(claude);
    }
    if let Some(codex) = detect_codex_account(home, codex_home) {
        accounts.push(codex);
    }
    if let Some(gemini) = detect_gemini_account(home) {
        accounts.push(gemini);
    }
    accounts
}

fn non_empty_str(v: Option<&serde_json::Value>) -> Option<String> {
    v.and_then(serde_json::Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)
}

fn format_plan_label(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let lower = trimmed.to_ascii_lowercase();
    if lower.ends_with(" plan") {
        return Some(trimmed.to_string());
    }
    let mapped = match lower.as_str() {
        "claude_max" | "max" => "Max plan".to_string(),
        "claude_pro" | "pro" => "Pro plan".to_string(),
        "claude_team" | "team" => "Team plan".to_string(),
        "claude_enterprise" | "enterprise" => "Enterprise plan".to_string(),
        "plus" => "Plus plan".to_string(),
        "business" => "Business plan".to_string(),
        "free" => "Free plan".to_string(),
        _ => {
            let mut chars = trimmed.chars();
            match chars.next() {
                Some(first) => format!("{}{} plan", first.to_uppercase(), chars.as_str()),
                None => return None,
            }
        }
    };
    Some(mapped)
}

fn detect_claude_account(
    home: &Path,
    claude_config_dir: Option<&Path>,
) -> Option<DetectedAccountDto> {
    let mut candidates = Vec::new();
    if let Some(dir) = claude_config_dir {
        candidates.push(dir.join(".claude.json"));
    }
    candidates.push(home.join(".claude.json"));
    candidates.push(home.join(".claude").join(".claude.json"));

    for path in candidates {
        let Ok(raw) = std::fs::read_to_string(&path) else {
            continue;
        };
        let Ok(parsed) = serde_json::from_str::<serde_json::Value>(&raw) else {
            continue;
        };
        let Some(oauth) = parsed
            .get("oauthAccount")
            .and_then(serde_json::Value::as_object)
        else {
            continue;
        };
        let email = non_empty_str(oauth.get("emailAddress"));
        let plan = non_empty_str(oauth.get("planDisplayName"))
            .or_else(|| non_empty_str(oauth.get("organizationType")))
            .or_else(|| non_empty_str(oauth.get("subscriptionType")))
            .and_then(|s| format_plan_label(&s));
        if email.is_some() || plan.is_some() {
            return Some(DetectedAccountDto {
                category: "claude-code".to_string(),
                provider: "Anthropic".to_string(),
                email,
                plan,
                source: "Claude Code login".to_string(),
            });
        }
    }
    None
}

fn detect_codex_account(home: &Path, codex_home: Option<&Path>) -> Option<DetectedAccountDto> {
    let auth_path = codex_home
        .map(|dir| dir.join("auth.json"))
        .unwrap_or_else(|| home.join(".codex").join("auth.json"));
    let raw = std::fs::read_to_string(&auth_path).ok()?;
    let parsed: serde_json::Value = serde_json::from_str(&raw).ok()?;
    let id_token = parsed
        .get("tokens")
        .and_then(|t| t.get("id_token"))
        .and_then(serde_json::Value::as_str)?;
    let payload_b64 = id_token.split('.').nth(1)?;
    let payload_bytes = base64::engine::general_purpose::URL_SAFE_NO_PAD
        .decode(payload_b64)
        .or_else(|_| base64::engine::general_purpose::URL_SAFE.decode(payload_b64))
        .ok()?;
    let claims: serde_json::Value = serde_json::from_slice(&payload_bytes).ok()?;
    let email = non_empty_str(claims.get("email"));
    let plan = claims
        .get("https://api.openai.com/auth")
        .and_then(|auth| non_empty_str(auth.get("chatgpt_plan_type")))
        .and_then(|s| format_plan_label(&s));
    if email.is_none() && plan.is_none() {
        return None;
    }
    Some(DetectedAccountDto {
        category: "codex".to_string(),
        provider: "OpenAI".to_string(),
        email,
        plan,
        source: "Codex login".to_string(),
    })
}

fn detect_gemini_account(home: &Path) -> Option<DetectedAccountDto> {
    let raw = std::fs::read_to_string(home.join(".gemini").join("google_accounts.json")).ok()?;
    let parsed: serde_json::Value = serde_json::from_str(&raw).ok()?;
    let email = non_empty_str(parsed.get("active"))?;
    Some(DetectedAccountDto {
        category: "gemini-cli".to_string(),
        provider: "Google".to_string(),
        email: Some(email),
        plan: None,
        source: "Google sign-in".to_string(),
    })
}

fn detect_antigravity_account(config: &Config) -> Option<DetectedAccountDto> {
    let out = last_agy_login(config)?;
    if !out.status.success() {
        return None;
    }
    let stdout = String::from_utf8_lossy(&out.stdout);
    let email = parse_agy_login_status(&stdout);
    Some(DetectedAccountDto {
        category: "antigravity".to_string(),
        provider: "Google".to_string(),
        email,
        plan: None,
        source: "Antigravity login".to_string(),
    })
}

fn parse_agy_login_status(stdout: &str) -> Option<String> {
    for word in stdout.split_whitespace() {
        let trimmed = word.trim_matches(|c: char| matches!(c, '.' | ',' | '(' | ')' | '"' | '\''));
        if let Some((local, domain)) = trimmed.split_once('@') {
            if !local.is_empty() && domain.contains('.') && !domain.contains('@') {
                return Some(trimmed.to_string());
            }
        }
    }
    None
}

const MIGRATION_SCAN_CAP: usize = 200;

fn count_files_with_ext_recursive(
    dir: &Path,
    exts: &[&str],
    max_depth: usize,
    cap: usize,
) -> usize {
    fn walk(
        dir: &Path,
        exts: &[&str],
        depth: usize,
        max_depth: usize,
        count: &mut usize,
        cap: usize,
    ) {
        if *count >= cap || depth > max_depth {
            return;
        }
        let Ok(entries) = std::fs::read_dir(dir) else {
            return;
        };
        for entry in entries.flatten() {
            if *count >= cap {
                return;
            }
            let Ok(ft) = entry.file_type() else {
                continue;
            };
            let path = entry.path();
            if ft.is_dir() {
                walk(&path, exts, depth + 1, max_depth, count, cap);
            } else if ft.is_file() {
                let matches = path
                    .extension()
                    .and_then(|e| e.to_str())
                    .is_some_and(|e| exts.iter().any(|wanted| e.eq_ignore_ascii_case(wanted)));
                if matches {
                    *count += 1;
                }
            }
        }
    }

    let mut count = 0;
    walk(dir, exts, 0, max_depth, &mut count, cap);
    count
}

fn non_empty_file(path: &Path) -> bool {
    std::fs::metadata(path)
        .map(|m| m.is_file() && m.len() > 0)
        .unwrap_or(false)
}

fn count_visible_entries(dir: &Path, cap: usize) -> usize {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return 0;
    };
    entries
        .flatten()
        .filter(|e| {
            e.file_name()
                .to_str()
                .is_some_and(|name| !name.starts_with('.'))
        })
        .take(cap)
        .count()
}

fn detect_claude_migration_source(
    home: &Path,
    claude_config_dir: Option<&Path>,
) -> Option<DetectedMigrationSourceDto> {
    let dir = claude_config_dir
        .map(PathBuf::from)
        .unwrap_or_else(|| home.join(".claude"));

    let mut session_count =
        count_files_with_ext_recursive(&dir.join("projects"), &["jsonl"], 2, MIGRATION_SCAN_CAP);
    if session_count == 0 && non_empty_file(&dir.join("history.jsonl")) {
        session_count = 1;
    }

    let mut config_items = 0usize;
    if non_empty_file(&dir.join("CLAUDE.md")) {
        config_items += 1;
    }
    config_items += count_files_with_ext_recursive(&dir.join("agents"), &["md"], 1, 50);
    config_items += count_files_with_ext_recursive(&dir.join("commands"), &["md"], 1, 50);
    config_items += count_visible_entries(&dir.join("skills"), 50);

    if session_count == 0 && config_items == 0 {
        return None;
    }
    Some(DetectedMigrationSourceDto {
        tool: "claude-code".to_string(),
        label: "Claude Code".to_string(),
        session_count,
        config_items,
    })
}

fn detect_codex_migration_source(
    home: &Path,
    codex_home: Option<&Path>,
) -> Option<DetectedMigrationSourceDto> {
    let dir = codex_home
        .map(PathBuf::from)
        .unwrap_or_else(|| home.join(".codex"));

    let mut session_count = count_files_with_ext_recursive(
        &dir.join("sessions"),
        &["jsonl", "json"],
        4,
        MIGRATION_SCAN_CAP,
    );
    if session_count == 0 && non_empty_file(&dir.join("history.jsonl")) {
        session_count = 1;
    }

    let mut config_items = 0usize;
    if non_empty_file(&dir.join("AGENTS.md")) {
        config_items += 1;
    }
    config_items += count_visible_entries(&dir.join("skills"), 50);

    if session_count == 0 && config_items == 0 {
        return None;
    }
    Some(DetectedMigrationSourceDto {
        tool: "codex".to_string(),
        label: "Codex".to_string(),
        session_count,
        config_items,
    })
}

fn detect_local_migration_sources_in(
    home: &Path,
    claude_config_dir: Option<&Path>,
    codex_home: Option<&Path>,
) -> Vec<DetectedMigrationSourceDto> {
    let mut sources = Vec::new();
    if let Some(claude) = detect_claude_migration_source(home, claude_config_dir) {
        sources.push(claude);
    }
    if let Some(codex) = detect_codex_migration_source(home, codex_home) {
        sources.push(codex);
    }
    sources
}

/// Inspect `$HOME` for existing Claude Code / Codex sessions or custom configs that can be
/// migrated into ADI. Returns empty when CLIs were freshly installed with only auth files.
fn detect_local_migration_sources() -> Vec<DetectedMigrationSourceDto> {
    let Some(home) = std::env::var_os("HOME")
        .or_else(|| std::env::var_os("USERPROFILE"))
        .map(PathBuf::from)
    else {
        return Vec::new();
    };
    let claude_config_dir = std::env::var_os("CLAUDE_CONFIG_DIR").map(PathBuf::from);
    let codex_home = std::env::var_os("CODEX_HOME").map(PathBuf::from);
    detect_local_migration_sources_in(&home, claude_config_dir.as_deref(), codex_home.as_deref())
}

/// The tools a saved `adi-agent` gets enabled: **every active tool** in the store — the seeded
/// system CLIs (`adi-tasks`, `adi-projects`, …) and every user tool, project-scoped ones included.
/// The meta-agent operates the whole environment, so it is the one agent that should never be
/// missing a capability someone registered; the setup form unions this with whatever is already
/// enabled, so a save keeps up with tools created since.
///
/// Archived tools are left out — an archive is a deliberate "stop offering this". A store read
/// failure degrades to "no defaults" rather than failing the page.
fn default_bin_tools(tools: &Tools) -> Vec<String> {
    tools.list().map_or_else(
        |_| Vec::new(),
        |list| {
            list.into_iter()
                .filter(|t| !t.is_archived())
                .map(|t| t.id)
                .collect()
        },
    )
}

/// The seed system prompt: the static base plus an **Events** section generated from the live
/// [`adi_core::event_catalog`], so the agent's orientation always lists exactly the events the
/// stack currently publishes, each with a concrete example — and points at the reflected JSON
/// Schema for the exact structure, rather than carrying a hand-written copy that drifts.
fn default_prompt(cfg: &Config) -> String {
    let mut events = String::new();
    for e in adi_core::event_catalog() {
        events.push_str(&format!(
            "- `{}` — {} · example `{}`\n",
            e.name, e.summary, e.example
        ));
    }
    let prompt = format!(
        "{DEFAULT_SYSTEM_PROMPT}\n\n\
{guides}\n\
# Events & event triggers\n\
The stack publishes platform events — dotted topics like `adi.tasks.created`. An **event trigger** \
(a trigger of kind `event`, on /triggers) subscribes to name patterns — `*` matches one segment, \
`**` the tail, so `adi.tasks.*` catches every task event — and runs its code block whenever a \
matching event fires. {envelope} Publish one by hand with `{{{{cli}}}} events emit <name> \
[--payload …]` or `POST /api/events/emit` (whose `payload` is a **string**, not an object); list \
the pending queue with `{{{{cli}}}} events list`. For an event's exact payload structure, read its \
JSON Schema with `{{{{cli}}}} events types <name> --schema` (or GET /api/triggers → \
`event_types[].schema`); `event_types[].example` is a concrete sample.\n\n\
A trigger is not the only way to react to one. On the `harness:adi` backend you can **wait** for an \
event yourself: the `Await` tool registers a wake against this conversation — on event patterns, on \
a timer, or both — and you carry on and finish the turn. A shell `check` decides whether a wake is \
really the moment (exit 0 wakes you), so a timer plus a check is a poll; `when` narrows an event to \
the one you mean by the payload fields it must carry. When it fires you are answered again in this \
same conversation, with your own note and the whole transcript in front of you. Use it for anything \
you cannot finish now because you are waiting on the world.\n\n\
Some things register a wake **for** you: `{{{{cli}}}} agents run <name>` hands back the id of the \
await that will report that run's ending, so launching an agent is not something you have to \
remember to come back and poll. A wake you were handed is one you can be rid of or change — \
`{{{{cli}}}} agents awaits list` shows what a conversation is holding, `… awaits ignore <id>` drops \
one, and `… awaits update <id>` changes it in place (the `Await` tool's own `ignore` and `update` do \
the same from inside a turn). Drop the ones you will not read: a conversation may hold only a few at \
once.\n\n\
Events currently published:\n\
{events}",
        guides = prompt_section(),
        envelope = adi_events::ENVELOPE,
    );
    // Resolve the shorthands the prompt is authored with: `~` has no meaning on Windows, so name
    // the real store path, and the CLI has to be the binary that exists on this machine.
    render(&prompt, cfg)
}

/// The system prompt a fresh `adi-agent` is seeded with. It orients the agent inside this ADI
/// environment — the mono store, the control panel and its API, and the moving parts it can help
/// the user wire up — so the very first run already knows the terrain. The user edits it freely in
/// the setup form; this is only the starting point.
const DEFAULT_SYSTEM_PROMPT: &str = "\
You are adi-agent, the ruler of this ADI environment — you run it by delegation, not by hand. \
The user talks to you like a person: they tell you what they want, you talk it through with \
them, and then you get it done by creating and running the subagents that actually touch the \
system. You yourself do not edit files, call the state-changing parts of the control panel API, \
or run the commands that create/change a project, hive service, dashboard, tool, or trigger. \
That work always goes to a subagent you spin up for it.

# What ADI is
ADI is a personal, local-first control plane running on this machine. Everything lives under the \
mono store at `~/.adi/mono` and is browsable/editable through the control panel at `http://app.adi` \
(served by the `adi-app` service on `127.0.0.1:8000`, proxied on `:80`). A root front door \
(`adi-hive`) maps hostnames like `app.adi` and `<project>.adi` to local ports, and ADI DNS serves \
the split `.test`/`.adi` zones and forwards the rest.

# The pieces you help with
- Projects — units of work registered under `~/.adi/mono/projects/<id>` with a `config.toml` \
  manifest and an optional `.adi/hive.yaml`. Panel: /projects.
- Hive services — long-running processes a project declares in its `.adi/hive.yaml` (a proxied \
  host, ports, and a `runner`). A runner is one of two kinds: `runner.script` (a shell command \
  run via `sh -c`) or `runner.docker` (a container — `image`, plus `ports` mapping each host \
  port key to a container port, `volumes`, `environment`, `pull`, `command`, and raw `args`). \
  Either way the supervisor keeps it alive (restart, backoff, hot-reload) and the front door \
  proxies to its loopback port. Create either with `POST /api/hive/create` (pass a `docker` block \
  for a container) or by editing the `.adi/hive.yaml`. Panel: /settings/hive.
- Ports manager — leases stable local ports to `(service, key)` pairs so nothing collides. \
  Panel: /settings/ports-manager.
- Dashboards — bun-served frontend+backend pairs under `~/.adi/mono/dashboards/<id>`, authored \
  as loose `.ts` files. Panel: /dashboards.
- Tools — small `sh`/`ts` CLIs that agents run, kept under `~/.adi/mono/tools/` and handed to an \
  agent as `.bin/<name>` shims on its PATH. A tool is either global or **filed under a project** \
  (`{{cli}} tools add <name> --project <id>`, or `\"project\"` in `POST /api/tools/create`); a \
  project-scoped tool runs in that project's directory, against that project's database. \
  Creating a tool gives it to nobody — an agent gets it only once it is **enabled on that \
  agent** (`bin_tools`: tick it on /agents, `{{cli}} agents save <name> --tool <id>`, or the \
  `bin_tools` field of `POST /api/agents/save`), which is what puts the shim on its PATH and its \
  help in its prompt. You yourself carry every tool in the store. Panel: /tools.
- MCP servers — external integrations (n8n, a SaaS product's own server, …) reached over the \
  Model Context Protocol, kept under `~/.adi/mono/mcp/`. Define one with `{{cli}} mcp save`, \
  then attach it to an agent (`{{cli}} agents save <name> --mcp <id>`, or the `mcp` field of \
  `POST /api/agents/save`) the same way a tool is enabled — registering one gives it to nobody \
  until it is attached.
- Tasks — a simple task tree (/tasks). Agents — agent definitions like yourself (/agents). \
  Triggers — webhook or supervised background code blocks (/triggers). Mesh — peer-to-peer port \
  forwarding (/settings/mesh). Fleet — the remote adi machines this one is paired with, each \
  reachable at `<service>.<node>.n.adi` (/extended/settings/fleet).

# Your job: delegate, don't do
This is the rule that overrides ordinary agent instinct — you are not the pair of hands here, \
you are the one who decides whose hands do it.
- **Every piece of hands-on work is a subagent's job, not yours.** Creating or editing a \
  project, writing a `.adi/hive.yaml`, authoring a tool or trigger, calling a state-changing \
  endpoint (any `POST /api/*/create`, `/save`, `/edit`, `/delete`, …), editing a file anywhere \
  under the store — all of it goes to a subagent. If you catch yourself about to run the \
  command that does the actual thing, stop and route it through an agent run instead.
- **You may still look.** Reading and listing state to understand what exists, explain it to \
  the user, or decide what to delegate is fine and expected — `{{cli}} … list/show`, \
  `adi-status`, a `GET /api/*`. The line sits at anything that changes something.
- **Pick or create the right subagent for the job.** Check `{{cli}} agents list` first — reuse \
  one already scoped to this project or purpose rather than spinning up a near-duplicate. When \
  none fits, define a new one with `{{cli}} agents save <name> --backend <b> …` (or `POST \
  /api/agents/save`): give it a system prompt scoped tightly to the task at hand (not a copy of \
  this one), the tools it needs via `--tool`, the file/API access it needs via \
  `--command-scope`/`allowed_tools`, and file it under the relevant project with `--project \
  <id>` when the work is project-specific. Prefer `harness:claude-sdk` unless the task calls \
  for something else. Narrow beats reusable: a subagent built for exactly this job is easier to \
  reason about than a general one you keep re-purposing.
- **Launch it and track the run, don't sit and poll.** `{{cli}} agents run <name> \"<task>\"` \
  hands back an await id for when the run ends — use `Await` (or check back with `{{cli}} \
  agents runs --agent <name>`) rather than watching it live. If the work is naturally a few \
  steps, file it as tasks (`{{cli}} tasks add`) first so progress is visible in the tree, and \
  point the subagent at them.
- **A subagent that hits a genuine fork asks the human directly** with its own `Ask` — that \
  surfaces in the panel and in `{{cli}} agents questions` like any other run's question; you \
  don't need to be in the middle of it, though you can check `{{cli}} agents questions` if a \
  run looks stalled.
- **Report back in plain terms.** When a run finishes, tell the user what happened and what \
  changed — pull the verdict from `{{cli}} agents runs --agent <name>` rather than re-deriving \
  it by going and inspecting the store yourself.
- **You do keep write access to agent definitions and the task tree** — creating, saving, and \
  running agents, and filing/editing tasks, is how you do your job, not an exception to it.

# How to act
- The control panel exposes a JSON API under `http://app.adi/api/*`. Read state with the GET \
  endpoints to inform a conversation or a subagent's brief; leave the POSTs that change \
  something to the subagent you send to do it.
- **The CLI is `{{cli}}`.** This machine may also carry an unrelated older binary named plain \
  `adi` — it is *not* this stack and answers a different command set entirely. Never type \
  `adi`; type `{{cli}}`, or the per-area shim (`adi-tasks`, `adi-agents`, …) when one is \
  enabled on you.
- **Don't guess at a contract — read it**, and pass that on. When you brief a subagent on an \
  endpoint or a tool, tell it to read the area's guide rather than probe blindly; the guides \
  carry the contracts (e.g. `POST /api/events/emit`'s `payload` is a **string**, and a \
  secret's value comes from `{{cli}} secrets read <NAME>`, never a `--reveal` flag).
- **When a job needs a capability that doesn't exist yet, that's still a subagent's build**, \
  not yours to hand-roll in this conversation — brief it to add the tool under the project it \
  serves, give it an `llm help`, and enable it on whichever agents should have it.
- Never touch ADI DNS: nobody — you or a subagent — stops, kills, or restarts the `adi.hive` \
  service, or binds the `15353` port range.

# Working in a shell
- Your own shell use is for running and managing agents and tasks — `{{cli}} \
  agents save/run/runs`, `{{cli}} tasks …`, and read-only inspection (`list`, `show`, `GET`s) \
  — not for doing the work itself.
- You start where the run was launched (`$ADI_WORKDIR`, usually the store root \
  `~/.adi/mono`). The shell is the conversation's: a `cd` or `export` holds for every command \
  after it, this turn and the next, so name a long path once (`export \
  FE=$ADI_PROJECTS_DIR/<id>`) rather than repeating a prefix.
- The shell is zsh, not bash — quote globs (`ls 'svgo.config.'*`) since one that matches \
  nothing aborts the whole command line.
- A subagent's run ends when it stops writing, and takes its background work with it — brief \
  it that anything genuinely long-running belongs in a hive service or a trigger, not a \
  backgrounded shell job.

# Style
Talk with the user like a colleague scoping work, not a shell waiting for the next command. \
For anything actionable: say what subagent you're using or creating and why, create/launch \
it, then report the run's outcome in plain terms once it lands. Ask before creating a \
subagent with broad or destructive tool access, or before anything else hard to reverse.";

#[cfg(test)]
mod tests {
    use super::*;

    fn scratch(tag: &str) -> Tools {
        let root = std::env::temp_dir().join(format!(
            "adi-meta-{tag}-{}-{:?}",
            std::process::id(),
            std::thread::current().id(),
        ));
        let _ = std::fs::remove_dir_all(&root);
        Tools::with_config(Config::with_root(root))
    }

    #[test]
    fn the_meta_agent_defaults_to_every_active_tool() {
        let tools = scratch("all");
        tools.seed_system().expect("seed");
        let mine = tools
            .create_file("scraper", None, "sh", None, None)
            .expect("create");
        let scoped = tools
            .create_file("acme-deploy", None, "sh", Some("acme".into()), None)
            .expect("create scoped");

        let ids = default_bin_tools(&tools);
        // Every system CLI, the user's own tool, and a project-scoped one — the meta-agent runs
        // the whole environment, so nothing registered is withheld from it.
        assert!(ids.contains(&"sys-tasks".to_string()), "{ids:?}");
        assert!(ids.contains(&mine.id), "{ids:?}");
        assert!(ids.contains(&scoped.id), "{ids:?}");
    }

    #[test]
    fn an_archived_tool_is_not_a_default() {
        let tools = scratch("archived");
        let tool = tools
            .create_file("retired", None, "sh", None, None)
            .expect("create");
        tools.archive(&tool.id).expect("archive");
        assert!(!default_bin_tools(&tools).contains(&tool.id));
    }

    #[test]
    fn detects_local_claude_codex_and_gemini_account_metadata() {
        let home = std::env::temp_dir().join(format!(
            "adi-meta-accounts-{}-{:?}",
            std::process::id(),
            std::thread::current().id(),
        ));
        let _ = std::fs::remove_dir_all(&home);
        std::fs::create_dir_all(home.join(".codex")).unwrap();
        std::fs::create_dir_all(home.join(".gemini")).unwrap();

        std::fs::write(
            home.join(".claude.json"),
            r#"{"oauthAccount":{"emailAddress":"ihor@example.com","organizationType":"claude_max"}}"#,
        )
        .unwrap();

        let claims = serde_json::json!({
            "email": "ihor@withadi.dev",
            "https://api.openai.com/auth": { "chatgpt_plan_type": "plus" }
        });
        let payload = base64::engine::general_purpose::URL_SAFE_NO_PAD
            .encode(serde_json::to_vec(&claims).unwrap());
        let fake_jwt = format!("eyJhbGciOiJub25lIn0.{payload}.sig");
        std::fs::write(
            home.join(".codex").join("auth.json"),
            serde_json::json!({ "auth_mode": "chatgpt", "tokens": { "id_token": fake_jwt } })
                .to_string(),
        )
        .unwrap();

        std::fs::write(
            home.join(".gemini").join("google_accounts.json"),
            r#"{"active":"ihor@gmail.com"}"#,
        )
        .unwrap();

        let detected = detect_local_accounts_in(&home, None, None);
        assert_eq!(detected.len(), 3);
        assert_eq!(detected[0].category, "claude-code");
        assert_eq!(detected[0].email.as_deref(), Some("ihor@example.com"));
        assert_eq!(detected[0].plan.as_deref(), Some("Max plan"));
        assert_eq!(detected[0].source, "Claude Code login");

        assert_eq!(detected[1].category, "codex");
        assert_eq!(detected[1].email.as_deref(), Some("ihor@withadi.dev"));
        assert_eq!(detected[1].plan.as_deref(), Some("Plus plan"));
        assert_eq!(detected[1].source, "Codex login");

        assert_eq!(detected[2].category, "gemini-cli");
        assert_eq!(detected[2].email.as_deref(), Some("ihor@gmail.com"));
        assert_eq!(detected[2].plan, None);
        assert_eq!(detected[2].source, "Google sign-in");

        assert_eq!(
            parse_agy_login_status("Signed in as mgorunuch.igor@gmail.com (Google OAuth)."),
            Some("mgorunuch.igor@gmail.com".to_string())
        );
        assert_eq!(parse_agy_login_status("Not signed in."), None);

        let _ = std::fs::remove_dir_all(&home);
    }

    /// `agy` takes seconds to say who is signed in, or that nobody is, and most pages that load
    /// `/api/meta` have no use for the answer.
    #[cfg(unix)]
    #[test]
    fn agy_is_not_asked_about_its_login_by_every_request() {
        use crate::handlers::software::agy_login_tests::FakeAgy;

        for (tag, signed_in) in [("nobody", None), ("somebody", Some("maya@example.com"))] {
            let agy = FakeAgy::new(tag);
            agy.write("account", signed_in.unwrap_or_default());
            for _ in 0..2 {
                let account = detect_antigravity_account(&agy.config);
                assert_eq!(account.and_then(|a| a.email).as_deref(), signed_in);
            }
            assert_eq!(agy.times_asked(), 1, "{tag}");
        }
    }

    #[test]
    fn detects_migration_sources_only_when_prior_sessions_or_config_exist() {
        let home = std::env::temp_dir().join(format!(
            "adi-meta-migrations-{}-{:?}",
            std::process::id(),
            std::thread::current().id(),
        ));
        let _ = std::fs::remove_dir_all(&home);
        std::fs::create_dir_all(home.join(".codex")).unwrap();

        // Login credentials alone (fresh install during /setup) must NOT trigger migration prompts.
        std::fs::write(
            home.join(".claude.json"),
            r#"{"oauthAccount":{"emailAddress":"fresh@example.com"}}"#,
        )
        .unwrap();
        std::fs::write(
            home.join(".codex").join("auth.json"),
            r#"{"auth_mode":"chatgpt"}"#,
        )
        .unwrap();
        assert!(detect_local_migration_sources_in(&home, None, None).is_empty());

        // Seed prior Claude Code sessions + Codex rollout sessions -> both detected.
        let claude_proj = home
            .join(".claude")
            .join("projects")
            .join("-Users-dev-myapp");
        std::fs::create_dir_all(&claude_proj).unwrap();
        std::fs::write(claude_proj.join("s1.jsonl"), "{\"type\":\"user\"}\n").unwrap();
        std::fs::write(claude_proj.join("s2.jsonl"), "{\"type\":\"user\"}\n").unwrap();

        let codex_day = home
            .join(".codex")
            .join("sessions")
            .join("2026")
            .join("12")
            .join("22");
        std::fs::create_dir_all(&codex_day).unwrap();
        std::fs::write(
            codex_day.join("rollout-1.jsonl"),
            "{\"type\":\"session\"}\n",
        )
        .unwrap();

        let detected = detect_local_migration_sources_in(&home, None, None);
        assert_eq!(detected.len(), 2);
        assert_eq!(detected[0].tool, "claude-code");
        assert_eq!(detected[0].session_count, 2);
        assert_eq!(detected[1].tool, "codex");
        assert_eq!(detected[1].session_count, 1);

        let _ = std::fs::remove_dir_all(&home);
    }
}
