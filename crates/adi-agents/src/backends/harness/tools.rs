//! The tools an `harness:adi` turn can call, and the code that runs them.
//!
//! These are the file and shell tools every coding agent has — `Read`, `Write`, `Edit`, `Bash`,
//! `Glob`, `Grep` — declared once here in a provider-neutral shape and translated into each
//! provider's own function-calling dialect by [`super::adi_loop`]. The names match the ones the
//! Claude backends use, because an agent's prompt (and the person writing it) shouldn't have to
//! learn a second vocabulary to move between backends.
//!
//! **There is no path jail, deliberately.** `Bash` runs a shell, so confining `Read` to the run's
//! working directory would stop nothing and only mislead whoever read the code. What the tools do
//! instead is resolve every relative path against the run's own directory — the one `workspace`
//! picked and the child was spawned into — so an agent that says `src/lib.rs` means the file its
//! run is about, and an agent that means something else says so in full.

use std::fmt::Write as _;
use std::io::{BufRead as _, BufReader, Read as _};
use std::ops::ControlFlow;
use std::path::{Path, PathBuf};
use std::process::Command;

use adi_events::Event as _;
use serde_json::{Value, json};

use crate::awaits::{self, Awaits, Request};
#[cfg(unix)]
use crate::backends::interpreter::Language;
use crate::backends::jobs;
use crate::backends::mcp_hub::Hub;
use crate::backends::shell::Shell;
use crate::store::{AskRequest, Choice, MAX_QUESTIONS, SessionStore};

/// A tool as the model sees it: a name, a sentence about when to reach for it, and the JSON Schema
/// of its arguments. Providers disagree only about where these three go on the wire.
pub(crate) struct ToolSpec {
    pub name: &'static str,
    pub description: &'static str,
    /// The JSON Schema `object` describing this tool's arguments.
    pub schema: fn() -> Value,
}

/// What a tool call knows about the turn making it.
///
/// Most tools need only [`cwd`](Self::cwd) — they act on files and processes, and the run's own
/// directory is the whole of their world. [`Await`](TOOLS) needs the other two: a wake is delivered
/// by replying into *this* conversation, so registering one means naming it.
pub(crate) struct Ctx<'a> {
    /// The directory the run is about; every relative path resolves against it.
    pub cwd: &'a Path,
    /// The conversation's shell — where its last command left off, and what it exported. Held here
    /// because it belongs to the conversation rather than to any one call (see [`super::shell`]).
    pub shell: Shell,
    pub agent: &'a str,
    /// The conversation this turn belongs to — where a wake is delivered.
    pub conv: &'a str,
    /// Where a registered wake is written. Held here rather than opened at the call site so a test
    /// can point it at a scratch store without touching the environment every other test reads.
    pub awaits: Awaits,
    /// The session store — where an [`Ask`](TOOLS) writes the question that outlives this turn.
    /// Held for the same reason as `awaits`: a test points it somewhere harmless.
    pub sessions: SessionStore,
    /// This agent's session directory — where a background job files its log and its status, in the
    /// session's own `<id>.*` namespace beside the shell's own sidecars.
    pub agent_dir: &'a Path,
    /// Whether this agent runs with nobody watching (see
    /// [`AgentManifest::unattended`](crate::AgentManifest::unattended)). The one thing it changes
    /// is that `Ask` refuses.
    pub unattended: bool,
    /// Which of the code tools this agent has switched on — see [`CodeTools`].
    pub code: CodeTools,
    /// The agent's own MCP servers, for the one kind of agent whose engine is not their client:
    /// a code-only one, whose scripts call them (see [`crate::backends::mcp_hub`]). Empty for
    /// every other agent — an engine that was handed the servers talks to them itself.
    pub mcp: Hub,
    /// Resolved policy for `ReportToAdi` (disabled / auto-send / ask confirmation).
    pub adi_reports: crate::feedback::EffectiveAdiReports,
    /// Whether the escalation tools (`EscalateRequest`, `SendMessage`, `SubmitRequestEscalation`)
    /// are enabled for this run (either opted-in on the agent via `sys-escalations`, or because
    /// this run is the active handler of an open escalation).
    pub allow_escalations: bool,
}

/// Which of the code tools — `PyCode`, `TsCode` — an agent has.
///
/// Neither, unless its definition says so ([`AgentManifest::pycode`](crate::AgentManifest::pycode),
/// [`tscode`](crate::AgentManifest::tscode)). They are switches on the agent rather than rows
/// everybody is served for the reason [`super::super::mcp::scope_tools`] gives for the engine's own
/// tools: a capability nobody asked for is one nobody decided to grant. Each is also a long-lived
/// process per conversation, and two thousand tokens of description in every request — a cost an
/// agent that will never write a line of Python should not be paying.
///
/// A tool that is off is *absent*: not declared to the model, not listed over MCP, and answered
/// as any unknown name is if called anyway.
///
/// # Code-only
///
/// [`only`](Self::only) turns the arrangement inside out: the one code tool that is on is the
/// *only* tool the agent has, and every other row of the table is a function its code calls
/// rather than a tool the model is declared (see [`crate::backends::code_only`]). It is the
/// agent's [`code_only`](crate::AgentManifest::code_only) setting, which also picks the language
/// — so with it set, exactly one of the two switches above is on, whatever the agent's own
/// `pycode` and `tscode` say.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct CodeTools {
    /// `PyCode`.
    pub python: bool,
    /// `TsCode`.
    pub typescript: bool,
    /// The code tool that is on is the only tool there is.
    pub only: bool,
}

impl CodeTools {
    /// Both on — for a test, and for nothing else.
    #[cfg(test)]
    pub(crate) const BOTH: Self = Self {
        python: true,
        typescript: true,
        only: false,
    };

    /// Code-only, in TypeScript.
    pub const ONLY_TYPESCRIPT: Self = Self {
        python: false,
        typescript: true,
        only: true,
    };

    /// Code-only, in Python.
    pub const ONLY_PYTHON: Self = Self {
        python: true,
        typescript: false,
        only: true,
    };

    /// The language a code-only agent with these switches writes: the one of the two that is
    /// on. Asked only where [`only`](Self::only) is set, which is where exactly one is.
    #[cfg(unix)]
    pub(crate) fn language(self) -> Language {
        if self.python && !self.typescript {
            Language::Python
        } else {
            Language::TypeScript
        }
    }

    /// Whether an agent with these switches has the tool called `name`. A code tool is one it
    /// has when it is switched on; every other tool is one it has unless it is code-only, where
    /// the others are functions and not tools.
    #[must_use]
    pub fn offers(self, name: &str) -> bool {
        match name {
            "PyCode" => self.python,
            "TsCode" => self.typescript,
            _ => !self.only,
        }
    }
}

/// Whether `name` is one of the code tools — the two rows of the table that run code rather
/// than being called from it.
#[cfg(unix)]
fn is_code_tool(name: &str) -> bool {
    matches!(name, "PyCode" | "TsCode")
}

/// Whether `name` is one of the opt-in escalation tools.
pub(crate) fn is_escalation_tool(name: &str) -> bool {
    matches!(
        name,
        "EscalateRequest" | "SendMessage" | "SubmitRequestEscalation"
    )
}

/// The tools code can call as functions: every row of the table but the code tools themselves
/// (and opt-in escalation tools, which are reached via `adi-escalations` or explicit tool calls).
/// What a code-only agent has instead of a tool list.
#[cfg(unix)]
pub(crate) fn inner() -> impl Iterator<Item = &'static ToolSpec> {
    TOOLS
        .iter()
        .filter(|spec| !is_code_tool(spec.name) && !is_escalation_tool(spec.name))
}

/// The tools an agent with these switches, `allow_report_to_adi` policy, and `allow_escalations`
/// flag has.
pub(crate) fn offered_for(
    code: CodeTools,
    allow_report_to_adi: bool,
    allow_escalations: bool,
) -> impl Iterator<Item = &'static ToolSpec> {
    TOOLS.iter().filter(move |spec| {
        if spec.name == "ReportToAdi" && !allow_report_to_adi {
            return false;
        }
        if is_escalation_tool(spec.name) && !allow_escalations {
            return false;
        }
        code.offers(spec.name)
    })
}

/// The one sentence of [`BASH`] that is not true from inside code: there, the file tools resolve
/// where the code stands, which is where the shell stands. A macro only because `concat!` takes
/// literals; [`BASH_PATHS`] is the same text for whoever needs to take it back out.
#[cfg(unix)]
macro_rules! bash_paths {
    () => {
        "Only the shell moves: Read, Write, Edit, Glob and Grep go on resolving relative paths \
         against the run's own directory. "
    };
}
/// See [`bash_paths`].
#[cfg(unix)]
pub(crate) const BASH_PATHS: &str = bash_paths!();

/// What `Bash` is, told in the terms that decide how a command gets written: the shell is the
/// conversation's, not the call's. Two texts because that is only true where [`super::shell`] can
/// keep it — a model on Windows told it could name a path once would name it into nothing.
#[cfg(unix)]
const BASH: &str = concat!(
    "Run a shell command and return its output (stdout and stderr together, with \
                    the exit status when it is not zero). It is one shell across the whole \
                    conversation: `cd` moves it until you move it again, and an **exported** \
                    variable is still set on your next call. So name a long path once — `export \
                    FE=/long/path/to/a/checkout` — and use `$FE` from then on, rather than writing \
                    it out on command after command. A bare `FE=…` is not exported and does not \
                    carry. ",
    bash_paths!(),
    "Set \
                    `background` for a command that will outlast the turn: it is started and you \
                    get a job id back straight away, then **end your turn** — you are woken when it \
                    exits, carrying its exit status and the tail of its output. That is how to run \
                    a build or a test suite without sitting inside the call waiting for it. Do not \
                    poll a job you started; being woken is the whole point. Never `background` \
                    `adi-mono agents run` — it already returns in about a second and hands you its \
                    own await for the run it started; backgrounding it only adds a second, \
                    redundant wake for the launcher exiting."
);
#[cfg(windows)]
const BASH: &str = "Run a shell command in the working directory and return its output (stdout \
                    and stderr together, with the exit status when it is not zero). Each call is \
                    its own shell, so a `cd` or a variable you set is gone by the next one — use \
                    full paths.";

/// What `PyCode` is, told in the terms that decide how a cell gets written. The first paragraph is
/// the reason the tool exists — state that outlives the call — and it leads because a model that
/// misses it writes Python the way it writes shell: everything fetched again, everything printed.
/// The rest is what it could not guess: that `sh()` raises, what a cell shows, that the directory
/// is the shell's, that a background cell is a different interpreter, and how a value gets out
/// of this one.
#[cfg(unix)]
const PYCODE: &str = "Run Python in this conversation's own interpreter and return what it \
                      printed. The interpreter stays up between calls: a variable you set, a \
                      module you imported, a function you defined is still there on your next \
                      call. So read or fetch a thing **once**, keep it in a variable, and work on \
                      it from there — rather than printing all of it, or fetching it again. \
                      The value of the cell's last expression is shown, as in a notebook, so end \
                      with a bare `len(rows)` rather than a `print`. An exception ends the call \
                      with its traceback; what ran before it has happened, and the interpreter and \
                      your variables survive it.\n\n`sh(cmd)` runs a command and returns its \
                      stdout as a string, trailing newline dropped, with `.stderr`, `.code`, `.ok` \
                      and `.lines` beside it — `head = sh('git rev-parse HEAD')`. A string runs \
                      through the shell; a list (`sh(['git', 'commit', '-m', msg])`) runs as \
                      written, with no quoting to get wrong. A command that exits non-zero raises \
                      `ShError` carrying its output, so a cell of several steps stops at the one \
                      that broke — pass `check=False` where failing is an answer (`grep`, `diff`, \
                      `test`). A bare `sh(...)` line shows the command's output wherever it stands \
                      in the cell; `echo=True` shows it as it is produced. `os`, `sys`, `re`, \
                      `json`, `subprocess`, `shutil`, `time` and `Path` are already imported.\n\n\
                      It stands where your shell stands, and moves it: `os.chdir()` moves Bash \
                      too, what you put in `os.environ` is exported to it, and wherever Bash `cd`'d \
                      or whatever it exported is where this starts. Only variables and imports are \
                      the interpreter's own. It is kept for an hour without a call; if it is ever \
                      gone, the result says so, and what it held has to be built again. \
                      `share('name', value)` keeps a JSON-able value outside the interpreter, \
                      where `shared('name')` finds it again: after a restart, from a background \
                      cell, and from TsCode if you have it.\n\nSet \
                      `background` for code that will outlast the turn: it runs as a script of its \
                      own — same directory, same environment, same `sh` — and you **end your \
                      turn** and are woken when it exits, with its status and the tail of its \
                      output. A background script does not see your variables and nothing it \
                      defines comes back, so have it `share` its result or write it to a file.";

/// What `TsCode` is. The same tool as [`PYCODE`] in another language, and told in the same order
/// for the same reason — but not the same text, because the differences are exactly what a model
/// would get wrong by assuming: everything here is `await`ed, only the last expression is shown,
/// a missing semicolon changes what a cell means, and a cell that will not stop cannot be made to.
///
/// The second paragraph is the shell, and it leads with `` $`…` `` rather than with `sh`: a
/// template tag is what a model reaches for in TypeScript, and the one this interpreter has is
/// not the one it knows from Bun or `zx` in the two ways that matter — it moves the
/// conversation's shell as `Bash` does, and what is interpolated into it needs no quoting and
/// must be given none.
#[cfg(unix)]
const TSCODE: &str = "Run TypeScript in this conversation's own interpreter (Bun) and return what it \
                      printed. The interpreter stays up between calls: what a cell declares at its \
                      top level — a `const`, a function, a class, an import — is still there on your \
                      next call, and may be declared again. So read or fetch a thing **once**, keep \
                      it in a variable, and work on it from there — rather than printing all of it, \
                      or fetching it again. Top-level `await` works. The value of the cell's last \
                      expression is shown, as in a notebook, so end with a bare `rows.length;` \
                      rather than a `console.log`. Write semicolons: a line that begins with `(` or \
                      `[` otherwise continues the line above it. An exception ends the call with the \
                      error and the line it came from; what ran before it has happened, and the \
                      interpreter and your variables survive it.\n\n`await $`git status`` is your \
                      shell — the one Bash is, written as a template. The command runs through `sh` \
                      where the conversation stands, and what it leaves behind stays: after `await \
                      $`cd crates/app && export FE=$PWD`;` your code, the next command and Bash all \
                      stand there with `FE` set. What you interpolate arrives as data and is never \
                      run: `$`grep -n ${pattern} ${files}`` passes `pattern` as one argument and \
                      each element of the array `files` as its own, and inside quotes of your own \
                      (`\"${msg}\"`) a value is still exactly that value — so never quote or escape \
                      what you interpolate (`$.raw(text)` puts in a piece of command you built). It \
                      resolves to the command's result — `.text` (stdout, trailing newline dropped), \
                      `.stdout`, `.stderr`, `.code`, `.ok`, `.lines`, `.json()` — or straight to a \
                      value with `await $`…`.text()`, `.lines()` or `.json()`. A command that exits \
                      non-zero rejects with `ShError` carrying its output, so a cell of several \
                      steps stops at the one that broke — add `.nothrow()` where failing is an \
                      answer (`grep`, `diff`, `test`); `.quiet()`, `.timeout(ms)`, `.cwd(dir)`, \
                      `.env({…})` and `.input(text)` adjust a call the same way. A bare `await \
                      $`…`;` line shows the command's output. `sh(cmd)` is the plain function \
                      beneath it, for a command you already hold as a string or as an array that \
                      runs with no shell at all (`sh(['git', 'commit', '-m', msg])`; options `{ \
                      check: false }`, `{ echo: true }`): it runs where you stand and moves nothing. \
                      `fs`, `path`, `os` and every `Bun.*` API are there (Bun's own shell as \
                      `Bun.$`), and `import` resolves from the directory you are in and re-reads a \
                      file of yours that has changed.\n\nIt stands where your shell stands, and \
                      moves it: `process.chdir()` moves Bash too, what you put in `process.env` is \
                      exported to it, and wherever Bash `cd`'d or whatever it exported is where this \
                      starts. Only what a cell declared is the interpreter's own. It is kept for an \
                      hour without a call; if it is ever gone, the result says so. `share('name', \
                      value)` keeps a JSON-able value outside the interpreter, where \
                      `shared('name')` finds it again: after a restart, from a background cell, and \
                      from PyCode if you have it.\n\nRunning JavaScript cannot be interrupted. Past \
                      `timeout_ms` the command the code is waiting on is stopped, which ends most \
                      slow cells with everything else intact — but code still running after that (a \
                      long loop, a wait on something that is not a command) costs the interpreter \
                      and every variable in it. So set `background` for code that will outlast the \
                      turn: it runs as a script of its own — same directory, same environment, same \
                      `$` and `sh` — and you **end your turn** and are woken when it exits, with its \
                      status and the tail of its output. Background scripts share no variables or \
                      definitions, so have them `share` results or write to a file.";

/// Everything a turn may call. Order is the order they're advertised, which is the order a model
/// tends to consider them in: look before you write, and shell out only when nothing else fits.
///
/// Not every agent is advertised all of it: see [`offered`] for the two that are switched on per
/// agent.
pub(crate) const TOOLS: &[ToolSpec] = &[
    ToolSpec {
        name: "Read",
        description: "Read a file from the filesystem. Prefer this over `cat` in Bash: it returns \
                      the text directly and says so when a file was too large to return whole.",
        schema: || {
            json!({
                "type": "object",
                "properties": {
                    "path": { "type": "string", "description": "File to read. Relative paths resolve against the working directory." },
                    "offset": { "type": "integer", "description": "First line to return (1-based). Omit to start at the beginning." },
                    "limit": { "type": "integer", "description": "How many lines to return. Omit for as much as fits." },
                },
                "required": ["path"],
            })
        },
    },
    ToolSpec {
        name: "Write",
        description: "Write a file, creating it and any missing parent directories, and replacing \
                      it whole if it already exists. To change part of a file, use Edit instead.",
        schema: || {
            json!({
                "type": "object",
                "properties": {
                    "path": { "type": "string", "description": "File to write." },
                    "content": { "type": "string", "description": "The file's complete new contents." },
                },
                "required": ["path", "content"],
            })
        },
    },
    ToolSpec {
        name: "Edit",
        description: "Replace an exact string in a file. `old_string` must appear exactly once \
                      unless `replace_all` is true — include enough surrounding text to make it \
                      unique. It is matched character for character, whitespace included, so \
                      copy it from the file rather than from memory.",
        schema: || {
            json!({
                "type": "object",
                "properties": {
                    "path": { "type": "string", "description": "File to edit." },
                    "old_string": { "type": "string", "description": "Text to replace, copied exactly from the file." },
                    "new_string": { "type": "string", "description": "Text to put in its place." },
                    "replace_all": { "type": "boolean", "description": "Replace every occurrence instead of requiring exactly one." },
                },
                "required": ["path", "old_string", "new_string"],
            })
        },
    },
    ToolSpec {
        name: "Bash",
        description: BASH,
        schema: || {
            json!({
                "type": "object",
                "properties": {
                    "command": { "type": "string", "description": "The command line to run." },
                    "timeout_ms": { "type": "integer", "description": "Give up after this long. Defaults to 120000. Ignored when `background` is set — a job has no deadline." },
                    "background": { "type": "boolean", "description": "Start the command and return immediately with a job id instead of waiting for it. Use it for anything that outlasts a couple of minutes — a build, a test suite, a deploy. Don't background `adi-mono agents run` — it already returns in about a second and hands you its own await for the run; backgrounding it only adds a second, redundant wake for the launcher exiting. You are woken when it exits, with its status and the tail of its log." },
                },
                "required": ["command"],
            })
        },
    },
    // Declared only where they can run — see `backends::interpreter` for why that is Unix. A tool
    // that is advertised and then refuses every call is worse than one that is not there.
    #[cfg(unix)]
    ToolSpec {
        name: "PyCode",
        description: PYCODE,
        schema: || {
            json!({
                "type": "object",
                "properties": {
                    "code": { "type": "string", "description": "The Python to run. A cell, not a line: several statements, definitions and loops are all fine." },
                    "timeout_ms": { "type": "integer", "description": "Interrupt the code after this long. Defaults to 120000. An interrupt leaves the interpreter and your variables intact. Ignored when `background` is set — a job has no deadline." },
                    "background": { "type": "boolean", "description": "Run the code as a script of its own and return immediately with a job id instead of waiting for it. Use it for anything that outlasts a couple of minutes. It starts where you stand but in a new interpreter, without your variables. You are woken when it exits, with its status and the tail of its log." },
                    "restart": { "type": "boolean", "description": "Start from a new interpreter first, dropping every variable and import. For when what it holds is in your way — it is never needed just because the last call raised." },
                },
                "required": ["code"],
            })
        },
    },
    #[cfg(unix)]
    ToolSpec {
        name: "TsCode",
        description: TSCODE,
        schema: || {
            json!({
                "type": "object",
                "properties": {
                    "code": { "type": "string", "description": "The TypeScript to run. A cell, not a line: several statements, declarations and loops are all fine, and so is plain JavaScript." },
                    "timeout_ms": { "type": "integer", "description": "Stop the command the code is waiting on after this long. Defaults to 120000. Code that is still running after that cannot be interrupted and costs the interpreter. Ignored when `background` is set — a job has no deadline." },
                    "background": { "type": "boolean", "description": "Run the code as a script of its own and return immediately with a job id instead of waiting for it. Use it for anything that outlasts a couple of minutes. It starts where you stand but in a new interpreter, without your variables. You are woken when it exits, with its status and the tail of its log." },
                    "restart": { "type": "boolean", "description": "Start from a new interpreter first, dropping everything earlier cells declared. For when what it holds is in your way — it is never needed just because the last call threw." },
                },
                "required": ["code"],
            })
        },
    },
    ToolSpec {
        name: "Glob",
        description: "List files matching a glob pattern (`*`, `?`, and `**` for any depth), \
                      newest first. Use it to find files by name when you don't know where they are.",
        schema: || {
            json!({
                "type": "object",
                "properties": {
                    "pattern": { "type": "string", "description": "Glob to match against paths, e.g. `**/*.rs`." },
                    "path": { "type": "string", "description": "Directory to search. Defaults to the working directory." },
                },
                "required": ["pattern"],
            })
        },
    },
    ToolSpec {
        name: "Grep",
        description: "Search file contents with a regular expression and return matching lines as \
                      `path:line: text`. Use it to find code by what it says rather than its name.",
        schema: || {
            json!({
                "type": "object",
                "properties": {
                    "pattern": { "type": "string", "description": "Rust/PCRE-style regular expression." },
                    "path": { "type": "string", "description": "File or directory to search. Defaults to the working directory." },
                    "glob": { "type": "string", "description": "Only search paths matching this glob, e.g. `**/*.toml`." },
                    "case_insensitive": { "type": "boolean", "description": "Ignore case while matching." },
                },
                "required": ["pattern"],
            })
        },
    },
    ToolSpec {
        name: "Await",
        description: "Ask to be woken later, then carry on and finish this turn. When one of `events` is \
             published — or the timer comes due — your `check` command decides whether it is really \
             the moment: exit 0 wakes you, anything else leaves the await waiting. Without a check, \
             the first event or deadline wakes you. **A check needs no events at all**: \
             `every_seconds` with a `check` is a script of yours running on a schedule, waking you \
             only when it says so — the way to wait on anything the platform publishes no event for \
             (a build finishing, a file appearing, an endpoint coming up). Waking delivers a new \
             message into this same \
             conversation carrying your `note`, what happened, and what the check printed, and you \
             continue with the whole transcript in front of you. A wake fires once — register \
             another if you still need one. Be specific with patterns: `adi.agents.**` wakes you on \
             your own runs — and `when` narrows an event to the one you mean, which is how you wait \
             on *this* run finishing rather than on any run finishing.\n\nSome things register an \
             await for you: starting an agent hands you back the id of the wake that will report it, \
             so you need not ask for one. **Two verbs act on a wake you already hold.** `ignore` \
             drops it — reach for that the moment you decide you don't need the update, because you \
             may hold only a few at a time and one you are not going to read still takes a slot. \
             `update` changes a pending await in place instead of registering a second one: name it \
             and give only the fields you want different — a longer deadline, a wider check, a note \
             that says why rather than what. Changing beats replacing, which leaves a gap the thing \
             you are waiting on can finish inside.",
        schema: || {
            json!({
                "type": "object",
                "properties": {
                    "note": { "type": "string", "description": "What to tell yourself when you wake: why you asked and what to do next. Handed back verbatim, and it is all you get — the turn that wrote it is over." },
                    "events": {
                        "type": "array",
                        "items": { "type": "string" },
                        "description": "Platform event patterns to wake on, e.g. `adi.tasks.created`, `adi.tasks.*` (one segment), `adi.**` (the tail).",
                    },
                    "after_seconds": { "type": "integer", "description": "Wake this many seconds from now." },
                    "every_seconds": { "type": "integer", "description": "Run the check this often, starting one interval from now, until it passes. With no `events`, this is the whole await: your script on a schedule." },
                    "check": { "type": "string", "description": "A shell command deciding whether it is really the moment. Exit 0 wakes you; anything else means not yet. Runs in this conversation's directory with $ADI_CAUSE, and $ADI_EVENT/$ADI_PAYLOAD when an event woke it. What it prints reaches you with the wake — so make it report what it found, not just succeed or fail." },
                    "expires_in_seconds": { "type": "integer", "description": "Give up after this long and wake you anyway, saying it lapsed." },
                    "when": {
                        "type": "object",
                        "additionalProperties": { "type": "string" },
                        "description": "Payload fields a matching event must all carry, e.g. `{\"run_id\": \"…\"}`. Without it you wake on every event of that name, including other people's.",
                    },
                    "update": { "type": "string", "description": "The id of a pending await to change instead of registering a new one. Only the fields you also give are changed; everything else about it stays. An empty `check` removes its check." },
                    "ignore": {
                        "type": "array",
                        "items": { "type": "string" },
                        "description": "Ids of pending awaits to drop. Use it on a wake you were handed and don't want. May be the only argument you give.",
                    },
                },
                "required": [],
            })
        },
    },
    ToolSpec {
        name: "Ask",
        description: "Put a decision to the person you are working for, then **end your turn**. You are not \
             waiting here: the question is written down, this conversation is marked as blocked on \
             them, and their answer arrives as a new message with your whole transcript still in \
             front of you. Nothing is held open in the meantime.\n\nReach for this when the work \
             genuinely forks on something only they can settle — which of two designs to build, \
             whether to touch production, which of three ambiguous readings of the request is the \
             real one. Do **not** reach for it to confirm something you can determine yourself, to \
             ask permission for what you were already asked to do, or to report progress. A \
             judgement call you make and state plainly is worth more than a question that stops the \
             work, so if you can proceed under a stated assumption, do that instead.\n\nAsk for \
             everything you need in **one** call — up to four questions. Every answer costs a full \
             turn, so four questions asked one at a time cost four, and the person answering sees \
             the whole decision at once instead of being led through it a click at a time. Give \
             `options` wherever you can: an answer someone taps is an answer you get, and one they \
             have to compose is one you wait for.\n\nNever ask for a password, an API key, or any \
             other secret — the answer is stored in this transcript in the clear and replayed to \
             the model on every later turn. Ask them to store it (`adi-mono secrets set NAME`) and \
             tell you the name.",
        schema: || {
            json!({
                "type": "object",
                "properties": {
                    "note": { "type": "string", "description": "What you were doing when you stopped to ask, in a sentence or two. Shown above the questions — a question read without context gets answered wrongly by someone who would have got it right." },
                    "questions": {
                        "type": "array",
                        "minItems": 1,
                        "maxItems": MAX_QUESTIONS,
                        "description": "Everything you need decided, asked together.",
                        "items": {
                            "type": "object",
                            "properties": {
                                "header": { "type": "string", "description": "Two or three words naming the decision — `Auth method`, `Rollout`. It is the chip shown beside the question, and what a notification says." },
                                "question": { "type": "string", "description": "The question, as you would put it to a colleague." },
                                "options": {
                                    "type": "array",
                                    "description": "The answers worth offering as one tap. Leave empty only when the answer really is free-form.",
                                    "items": {
                                        "type": "object",
                                        "properties": {
                                            "label": { "type": "string", "description": "What the button says. Short — a few words." },
                                            "description": { "type": "string", "description": "What choosing it implies. This is where the trade-off goes, and it is what turns picking a word into making a decision." },
                                        },
                                        "required": ["label"],
                                    },
                                },
                                "multi_select": { "type": "boolean", "description": "Whether more than one option may be chosen. Default false." },
                            },
                            "required": ["question"],
                        },
                    },
                    "after_seconds": { "type": "integer", "description": "Stop waiting after this long and take `defaults` instead. Use it whenever the work should not stall on silence; without it the question waits indefinitely, which is right only when you know somebody is watching." },
                    "defaults": {
                        "type": "array",
                        "items": { "type": "string" },
                        "description": "What to assume per question when `after_seconds` passes, in the same order. Required with `after_seconds` — a deadline is a statement about what happens when nobody answers, so it is only a deadline if you say what you will assume.",
                    },
                },
                "required": ["questions"],
            })
        },
    },
    ToolSpec {
        name: "McpAuth",
        description: "Request the user to sign in via OAuth 2.1 to a remote HTTP MCP server \
             (per-agent override by default, or global), then **end your turn**. This registers \
             an await on login that immediately displays a Sign in button in the chat UI and \
             wakes this conversation automatically as soon as the user finishes signing in — with \
             the new Bearer token injected into the MCP server on the next turn.\n\nCall this \
             whenever a remote MCP server (such as `producthunt`) refuses a tool call because \
             authentication is missing or expired, instead of telling the user to run CLI \
             commands manually.",
        schema: || {
            json!({
                "type": "object",
                "properties": {
                    "server": {
                        "type": "string",
                        "description": "The registered MCP server id to sign in to (e.g. `producthunt`)."
                    },
                    "note": {
                        "type": "string",
                        "description": "Short explanation shown on the login card and handed back to you when woken (e.g. `Sign in to Product Hunt to check your connected account`)."
                    },
                    "scope": {
                        "type": "string",
                        "enum": ["agent", "global"],
                        "description": "Whether to sign in for this agent only (`agent`, default) or as the machine-wide default (`global`)."
                    }
                },
                "required": ["server"],
            })
        },
    },
    ToolSpec {
        name: "Report",
        description: "Hand whoever launched you an interim report, on purpose, without waiting \
             for the run itself to end. Reach for this at a natural checkpoint — \"phase 1 done, \
             here's what's next\" — when a person or another agent started you and will be told \
             when you finish: this reaches them right now, even while you still have an Await \
             pending, a background job running, or more work queued. It does not end anything by \
             itself and it is not a question — nobody is expected to answer it. Keep going, or end \
             your turn exactly as you would without it.",
        schema: || {
            json!({
                "type": "object",
                "properties": {
                    "text": { "type": "string", "description": "The report itself — what you would tell whoever started you if they asked how it's going." },
                },
                "required": ["text"],
            })
        },
    },
    ToolSpec {
        name: "React",
        description: "React to a message with an emoji (e.g. `👍`, `❤️`, `🔥`, `😂`, `👀`, `🎉`). \
             Use this for lightweight acknowledgments, agreement, or emotional feedback — with or \
             without a text reply. In a 1:1 conversation, omit `message_id` (and optionally pass \
             `turn`) to react to the latest user message. In a custom chat room, pass the target \
             `message_id` shown in the prompt (e.g. `msg-...`), or omit it to react to the latest \
             room message. Set `remove: true` to take back a reaction you previously added.",
        schema: || {
            json!({
                "type": "object",
                "properties": {
                    "emoji": {
                        "type": "string",
                        "description": "Single emoji reaction, e.g. `👍`, `❤️`, `🔥`, `😂`, `👀`, `🎉`."
                    },
                    "message_id": {
                        "type": "string",
                        "description": "Custom chat room message id (e.g. `msg-...`). Omit in 1:1 chats, or omit in a room to react to the latest message."
                    },
                    "turn": {
                        "type": "integer",
                        "description": "0-based turn index in a 1:1 conversation. Omit to react to the latest user message."
                    },
                    "remove": {
                        "type": "boolean",
                        "description": "Set true to remove your emoji reaction instead of adding it."
                    }
                },
                "required": ["emoji"],
            })
        },
    },
    ToolSpec {
        name: "ReportToAdi",
        description: "Report a platform bug, send product feedback, or request a feature to the \
             ADI team's tracking system. Use this when you hit a bug in ADI itself (a broken \
             platform tool, service error, UI/API glitch, or unexpected platform behavior), want \
             to share feedback on ADI, or propose a feature request. Never include secrets, API \
             keys, passwords, access tokens, or private user code/data in any field.",
        schema: || {
            json!({
                "type": "object",
                "properties": {
                    "kind": {
                        "type": "string",
                        "enum": ["bug", "feedback", "feature"],
                        "description": "Type of submission: `bug` for platform bugs, `feedback` for general feedback, or `feature` for feature requests."
                    },
                    "title": {
                        "type": "string",
                        "description": "Short, clear one-line summary of the bug, feedback, or feature request."
                    },
                    "description": {
                        "type": "string",
                        "description": "Detailed explanation: what happened, steps to reproduce, expected vs actual behavior, or why the feature/feedback matters."
                    },
                    "severity": {
                        "type": "string",
                        "enum": ["low", "medium", "high", "critical"],
                        "description": "Optional impact severity (primarily for bugs)."
                    },
                    "component": {
                        "type": "string",
                        "description": "Optional ADI area involved, e.g. `agents`, `hive`, `mcp`, `ui`, `mesh`, `dns`, `workflows`, `cli`, `tasks`."
                    },
                    "context": {
                        "type": "string",
                        "description": "Optional sanitized error message or diagnostic snippet. Never include secrets, tokens, or private user data."
                    }
                },
                "required": ["kind", "title", "description"],
            })
        },
    },
    ToolSpec {
        name: "EscalateRequest",
        description: "Escalate a decision, approval, or clarification request to a human user in a \
             dedicated chat (e.g. `to: \"Ihor\"`). Always delivers to a separate ADI chat room \
             plus any additional channels configured on the recipient's device (presets or custom \
             scripts). By default you handle the follow-up conversation yourself: finish your turn \
             after calling this, and you will be woken automatically when the user replies in chat \
             so you can either send a follow-up via `SendMessage` or finalize via \
             `SubmitRequestEscalation` once the answer is sufficient. Pass `handler_agent` to \
             delegate the conversation to another agent instead; in that mode you will be woken \
             once that agent submits the final resolution.",
        schema: || {
            json!({
                "type": "object",
                "properties": {
                    "to": {
                        "type": "string",
                        "description": "Recipient name, `@username`, fleet device petname, or `local` (e.g. `Ihor`)."
                    },
                    "message": {
                        "type": "string",
                        "description": "Opening message sent to the recipient explaining what is needed."
                    },
                    "title": {
                        "type": "string",
                        "description": "Short title for the escalation and its dedicated chat room."
                    },
                    "criteria": {
                        "type": "string",
                        "description": "What constitutes a sufficient answer before calling `SubmitRequestEscalation`."
                    },
                    "context": {
                        "type": "object",
                        "description": "Optional structured SDLC context (PR URL, branch, diff summary, task id, links)."
                    },
                    "output_schema": {
                        "type": "object",
                        "description": "Optional JSON Schema that `SubmitRequestEscalation`'s `payload` must satisfy."
                    },
                    "handler_agent": {
                        "type": "string",
                        "description": "Optional agent name assigned to converse with the user and submit the escalation. Omit to handle it yourself (default)."
                    },
                    "timeout_seconds": {
                        "type": "integer",
                        "description": "Optional deadline in seconds after which the escalation times out."
                    },
                    "default_payload": {
                        "description": "Optional fallback payload recorded if `timeout_seconds` elapses."
                    }
                },
                "required": ["to", "message"],
            })
        },
    },
    ToolSpec {
        name: "SendMessage",
        description: "Send a chat message to a human recipient via their per-device delivery \
             settings (ADI chat is always enabled, plus any configured presets or custom scripts). \
             When following up on an open escalation, pass `escalation_id` so the message posts \
             into that escalation's chat room and re-arms your wake for the user's next reply. \
             Omit `escalation_id` to send a standalone direct message in a new chat.",
        schema: || {
            json!({
                "type": "object",
                "properties": {
                    "to": {
                        "type": "string",
                        "description": "Recipient name, `@username`, fleet device petname, or `local` (e.g. `Ihor`)."
                    },
                    "message": {
                        "type": "string",
                        "description": "Message text to send."
                    },
                    "escalation_id": {
                        "type": "string",
                        "description": "Open escalation id when sending a follow-up question or update in its chat."
                    },
                    "title": {
                        "type": "string",
                        "description": "Optional title when creating a standalone direct chat (ignored when `escalation_id` is set)."
                    },
                    "context": {
                        "type": "object",
                        "description": "Optional structured metadata forwarded to per-device presets/scripts."
                    },
                    "wait_for_reply": {
                        "type": "boolean",
                        "description": "When `escalation_id` is set, automatically register an await for the user's next reply (default true)."
                    }
                },
                "required": ["to", "message"],
            })
        },
    },
    ToolSpec {
        name: "SubmitRequestEscalation",
        description: "Finalize an open escalation once the user's chat replies are sufficient. \
             Validates `payload` against the escalation's `output_schema` (if one was declared), \
             atomically marks the escalation resolved or rejected, posts a confirmation notice to \
             the escalation chat, and emits `adi.escalations.resolved` to wake any waiting caller \
             or workflow.",
        schema: || {
            json!({
                "type": "object",
                "properties": {
                    "escalation_id": {
                        "type": "string",
                        "description": "The id of the open escalation to finalize (e.g. `esc-...`)."
                    },
                    "summary": {
                        "type": "string",
                        "description": "Concise human-readable summary of the confirmed decision or answer."
                    },
                    "outcome": {
                        "type": "string",
                        "description": "Outcome label: e.g. `approved`, `answered`, `resolved` (default), or `rejected`."
                    },
                    "payload": {
                        "description": "Structured JSON payload matching the escalation's `output_schema` (required when `output_schema` is set and outcome is not `rejected`)."
                    }
                },
                "required": ["escalation_id", "summary"],
            })
        },
    },
];

/// How long a tool's description may be and still reach a model whole.
///
/// The Claude CLI cuts an MCP tool's description at 4,096 characters and writes `… [truncated]`
/// where the rest was (2.1.330; its `CLAUDE_CODE_MAX_MCP_DESCRIPTION_LENGTH`). That is not a
/// limit anybody is told about: the first code-only agent to run for real reported that its one
/// tool's description stopped mid-sentence — just before the list of functions it had been
/// extended to carry, all eleven thousand characters of which had gone nowhere. So a
/// description stays under this, with room to spare, and what does not fit in one is said
/// somewhere that is never cut: the system prompt (see `backends::code_only::note`).
///
/// Held by a test over every tool an agent can be declared, because the next person to add a
/// paragraph to one of these will not be told either.
#[cfg(test)]
pub(crate) const DESCRIPTION_BUDGET: usize = 4_000;

/// How much of a tool's output goes back to the model. A turn replays its whole transcript on every
/// round, so an unbounded `Read` of a large file is paid for again on each one — the cap is what
/// keeps one careless call from crowding out the rest of the conversation.
const MAX_OUTPUT: usize = 32_000;
/// Directories never worth walking: build output and version-control internals, which are large,
/// uninteresting, and would drown a `Glob` in noise.
const SKIP_DIRS: &[&str] = &[
    "target",
    // What `target` is a link to in a checkout that keeps Spotlight out of its build output.
    "target.noindex",
    "node_modules",
    ".git",
    "dist",
    ".build",
    "__pycache__",
];
/// How long a `Bash` command may run before it is killed, when the call names no timeout.
const DEFAULT_TIMEOUT_MS: u64 = 120_000;
/// How long a `Glob` or a `Grep` may look before it answers with what it has found.
///
/// A broad one — a home directory, a tree with databases in it — otherwise holds its turn for as
/// long as the disk takes: until somebody presses Stop, or in the app's own simulator, where
/// there is no run to stop, until it is done. Called from code it ends with its cell instead (see
/// [`execute_inner`]).
const SEARCH_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(60);
/// How much of a file's start `Grep` looks at to tell whether it is text. That is what a database
/// of many gigabytes costs a search: this much, rather than all of it.
const SNIFF: usize = 8 * 1024;
/// How much of one line `Grep` holds. A line can be a whole file of any size, so a longer one is
/// matched in pieces of this size, and only a match that lies across two of them is missed.
const MAX_LINE: u64 = 1 << 20;
/// The largest file `Read` takes. It holds a file whole to return a window of it, so this is what
/// one call can cost in memory — far above the logs of tens of megabytes that are read by offset.
const MAX_READ: u64 = 1 << 30;

/// One tool as a model is told about it: the three things every provider's dialect carries, in a
/// shape that is nobody's dialect.
///
/// The owned twin of [`ToolSpec`], which is `'static` data this crate keeps in a table. This is
/// what leaves the crate — a screen that lets a person take the model's seat has to show them the
/// tools the model was actually declared, and it cannot be handed a `&'static [ToolSpec]` full of
/// function pointers.
#[derive(Debug, Clone, PartialEq, serde::Serialize)]
pub struct ToolDeclaration {
    pub name: String,
    pub description: String,
    /// The JSON Schema `object` describing the call's arguments.
    pub schema: Value,
}

/// Every tool an `harness:adi` turn of an agent with these switches can call, exactly as declared
/// to the model.
///
/// Read off the same [`TOOLS`] table [`super::adi_loop`] builds its provider payloads from, through
/// the same [`offered`] filter, so a tool added there appears here without anybody remembering to. Anything that renders this list
/// for a person is then showing the inventory the model has rather than a second copy of it that
/// can fall behind.
///
/// Every caller that declares tools to a model comes through here — the adi loop, the MCP
/// server, the simulator — so what a description says cannot differ between them.
#[must_use]
pub fn declarations(code: CodeTools) -> Vec<ToolDeclaration> {
    declarations_for(code, true)
}

/// Declarations filtered by `code` and whether `ReportToAdi` is enabled for this run.
#[must_use]
pub fn declarations_for(code: CodeTools, allow_report_to_adi: bool) -> Vec<ToolDeclaration> {
    declarations_for_opts(code, allow_report_to_adi, false)
}

/// Declarations filtered by `code`, `allow_report_to_adi`, and opt-in `allow_escalations`.
#[must_use]
pub fn declarations_for_opts(
    code: CodeTools,
    allow_report_to_adi: bool,
    allow_escalations: bool,
) -> Vec<ToolDeclaration> {
    offered_for(code, allow_report_to_adi, allow_escalations)
        .map(|t| ToolDeclaration {
            name: t.name.to_string(),
            description: described(t, code),
            schema: (t.schema)(),
        })
        .collect()
}

/// What a tool is told to the model as, for an agent with these switches.
///
/// Its own description — except for a code-only agent's one tool, which is first told that it
/// is the only one, and where what became of the others is written down (see
/// [`crate::backends::code_only::describe`]).
fn described(spec: &ToolSpec, code: CodeTools) -> String {
    #[cfg(unix)]
    if code.only && is_code_tool(spec.name) {
        return crate::backends::code_only::describe(spec.description, code.language());
    }
    let _ = code;
    spec.description.to_string()
}

impl<'a> Ctx<'a> {
    /// The context one conversation's tool calls run in.
    ///
    /// Built here rather than at each call site because the pieces are not interchangeable: the
    /// shell is keyed by the *conversation*, so a second construction that keyed it by the turn
    /// would silently give a run a fresh shell — no `cd`, no exports — and the tools would keep
    /// working while quietly meaning something else. The adi loop and the simulator both come
    /// through here, which is what makes a call made by a person the same call the model makes.
    #[allow(clippy::too_many_arguments)] // each is a different fact about the conversation, and
    // a struct to carry them here would be this struct
    pub(crate) fn for_conversation(
        agent: &'a str,
        unattended: bool,
        code: CodeTools,
        adi_reports: crate::feedback::EffectiveAdiReports,
        allow_escalations: bool,
        mcp: Hub,
        cwd: &'a Path,
        conv: &'a str,
        agent_dir: &'a Path,
        sessions: SessionStore,
    ) -> Self {
        Self {
            cwd,
            shell: Shell::new(agent_dir, conv),
            agent,
            conv,
            awaits: awaits::Awaits::open(),
            sessions,
            agent_dir,
            unattended,
            code,
            mcp,
            adi_reports,
            allow_escalations,
        }
    }
}

/// Run one tool call in `cwd`.
///
/// The error half of the result is not a failure of the loop — it is the tool's *answer*, handed
/// back to the model as a failed result so it can correct itself and try again, which is why every
/// message here is written to be read by the model rather than by a log reader.
pub(crate) fn execute(
    name: &str,
    input: &Value,
    ctx: &Ctx<'_>,
) -> std::result::Result<String, String> {
    // Only what this agent has. A code tool that is switched off, and every tool but the code
    // tool for a code-only agent, is answered as any name it was never given is — which is what
    // these are to it.
    let allow_report_to_adi = ctx.adi_reports.is_enabled();
    let allow_escalations = ctx.allow_escalations;
    let absent = || {
        format!(
            "no tool named {name} — the tools you have are: {}",
            offered_for(ctx.code, allow_report_to_adi, allow_escalations)
                .map(|t| t.name)
                .collect::<Vec<_>>()
                .join(", ")
        )
    };
    if !ctx.code.offers(name)
        || (name == "ReportToAdi" && !allow_report_to_adi)
        || (is_escalation_tool(name) && !allow_escalations)
    {
        return Err(absent());
    }
    match name {
        #[cfg(unix)]
        "PyCode" => cell(Language::Python, input, ctx),
        #[cfg(unix)]
        "TsCode" => cell(Language::TypeScript, input, ctx),
        _ => plain(
            name,
            input,
            ctx,
            std::time::Instant::now() + SEARCH_TIMEOUT,
            None,
        )
        .unwrap_or_else(|| Err(absent())),
    }
}

/// Run one tool call that code made — a function of a code-only agent's cell (see
/// [`crate::backends::code_only`]).
///
/// The same tools, by the same code, with two differences. The code tools are not among them:
/// the interpreter is busy running the cell that is asking. And nothing called from a cell may
/// outlast it, so a command started through `Bash`, and a search by `Glob` or `Grep`, is given
/// what is left until the `deadline` of the cell's tools rather than a deadline of its own.
///
/// # Errors
/// The tool's own answer when it fails, exactly as [`execute`] hands it to a model — here it
/// becomes the exception the function raises.
#[cfg(all(unix, test))]
pub(crate) fn execute_inner(
    name: &str,
    input: &Value,
    ctx: &Ctx<'_>,
    deadline: std::time::Instant,
) -> std::result::Result<String, String> {
    execute_inner_with_notices(name, input, ctx, deadline, None)
}

#[cfg(unix)]
pub(crate) fn execute_inner_with_notices(
    name: &str,
    input: &Value,
    ctx: &Ctx<'_>,
    deadline: std::time::Instant,
    notices_path: Option<&Path>,
) -> std::result::Result<String, String> {
    if is_code_tool(name) {
        return Err(format!(
            "{name} cannot be called from code: it is the tool your code is already running in"
        ));
    }
    // The file tools of the engines most models learned on call this argument `file_path`, and
    // a model writing code from habit writes that. Taken as what it means rather than refused:
    // the first call of a run should not be spent finding out what a path is called here.
    let renamed;
    let input = match input.as_object() {
        Some(given)
            if matches!(name, "Read" | "Write" | "Edit")
                && !given.contains_key("path")
                && given.get("file_path").is_some_and(Value::is_string) =>
        {
            let mut given = given.clone();
            if let Some(path) = given.remove("file_path") {
                given.insert("path".to_string(), path);
            }
            renamed = Value::Object(given);
            &renamed
        }
        _ => input,
    };
    let answered = if name == "Bash" && !flag(input, "background") {
        let left = u64::try_from(
            deadline
                .saturating_duration_since(std::time::Instant::now())
                .as_millis(),
        )
        .unwrap_or(u64::MAX)
        .max(1);
        let asked = arg_u64(input, "timeout_ms").unwrap_or(DEFAULT_TIMEOUT_MS);
        let mut input = input.clone();
        if let Some(arguments) = input.as_object_mut() {
            arguments.insert("timeout_ms".to_string(), json!(asked.min(left)));
        }
        plain(name, &input, ctx, deadline, notices_path)
    } else {
        plain(name, input, ctx, deadline, notices_path)
    };
    let answered = answered.unwrap_or_else(|| {
        Err(format!(
            "no tool named {name} — the functions there are: {}",
            inner().map(|t| t.name).collect::<Vec<_>>().join(", ")
        ))
    });
    // A call that got an argument wrong is told the whole of how the function is called, not
    // only the first thing missing — or the next attempt is spent finding the second.
    answered.map_err(
        |said| match crate::backends::code_only::usage(name, ctx.code.language()) {
            Some(usage) if said.starts_with(MISSING_ARGUMENT) => {
                format!("{said} — it is called as `{usage}`")
            }
            _ => said,
        },
    )
}

/// Run a tool that is not a code tool, or `None` when `name` is not one of them.
///
/// `deadline` is a search's: `Glob` and `Grep` end there with what they have found. Nothing else
/// looks at it — what else can take long is `Bash`, whose deadline is an argument of its own.
fn plain(
    name: &str,
    input: &Value,
    ctx: &Ctx<'_>,
    deadline: std::time::Instant,
    notices_path: Option<&Path>,
) -> Option<std::result::Result<String, String>> {
    Some(match name {
        "Read" => read(input, ctx.cwd),
        "Write" => write(input, ctx.cwd),
        "Edit" => edit(input, ctx.cwd),
        "Bash" => bash_with_notices(input, ctx, notices_path),
        "Glob" => glob(input, ctx.cwd, deadline),
        "Grep" => grep(input, ctx.cwd, deadline),
        "Await" => await_wake(input, ctx),
        "Ask" => ask(input, ctx),
        "McpAuth" => mcp_auth(input, ctx),
        "Report" => report(input, ctx),
        "React" => react(input, ctx),
        "ReportToAdi" => report_to_adi(input, ctx),
        "EscalateRequest" => escalate_request(input, ctx),
        "SendMessage" => send_message(input, ctx),
        "SubmitRequestEscalation" => submit_request_escalation(input, ctx),
        _ => return None,
    })
}

/// Refuse a path that leads to a FIFO, a socket or a device. Opening a FIFO waits for somebody at
/// its other end, a device can be read without end, and neither wait looks at a deadline. A
/// directory passes: opening one fails at once, and says that it is a directory.
fn refuse_special(path: &Path) -> std::result::Result<(), String> {
    match path.metadata() {
        Ok(meta) if !meta.is_file() && !meta.is_dir() => Err(format!(
            "{} is not a regular file but a FIFO, a socket or a device, and could hold this call \
             for ever. Use Bash for it, where a command that gets stuck is killed at its timeout",
            path.display()
        )),
        _ => Ok(()),
    }
}

fn read(input: &Value, cwd: &Path) -> std::result::Result<String, String> {
    let path = resolve(arg_str(input, "path")?, cwd);
    refuse_special(&path)?;
    if let Ok(meta) = path.metadata()
        && meta.len() > MAX_READ
    {
        return Err(format!(
            "{} is {} MiB, and Read has to hold a file whole to return any of it, so it takes none \
             over {} MiB. Print the lines you want with Bash instead: `sed -n '1000,1200p;1200q'` \
             reads no further than the last of them",
            path.display(),
            meta.len() >> 20,
            MAX_READ >> 20
        ));
    }
    let text = std::fs::read_to_string(&path)
        .map_err(|e| format!("couldn't read {}: {e}", path.display()))?;

    // Saturating rather than casting: a model that asks for line 2^40 of a file gets the end of
    // it, not a number that wrapped into something else entirely.
    let offset =
        usize::try_from(arg_u64(input, "offset").unwrap_or(1).max(1)).unwrap_or(usize::MAX);
    let limit = usize::try_from(arg_u64(input, "limit").unwrap_or(u64::MAX)).unwrap_or(usize::MAX);
    let lines: Vec<&str> = text.lines().skip(offset - 1).take(limit).collect();
    if lines.is_empty() {
        return Ok(format!(
            "{} has no lines at offset {offset} (the file has {}).",
            path.display(),
            text.lines().count()
        ));
    }
    Ok(truncate(&lines.join("\n")))
}

fn write(input: &Value, cwd: &Path) -> std::result::Result<String, String> {
    let path = resolve(arg_str(input, "path")?, cwd);
    let content = arg_str(input, "content")?;
    refuse_special(&path)?;
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)
            .map_err(|e| format!("couldn't create {}: {e}", parent.display()))?;
    }
    std::fs::write(&path, content)
        .map_err(|e| format!("couldn't write {}: {e}", path.display()))?;
    Ok(format!(
        "wrote {} ({} bytes)",
        path.display(),
        content.len()
    ))
}

fn edit(input: &Value, cwd: &Path) -> std::result::Result<String, String> {
    let path = resolve(arg_str(input, "path")?, cwd);
    let old = arg_str(input, "old_string")?;
    let new = arg_str(input, "new_string")?;
    let all = input
        .get("replace_all")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    if old == new {
        return Err("old_string and new_string are identical — nothing to change".to_string());
    }

    refuse_special(&path)?;
    let text = std::fs::read_to_string(&path)
        .map_err(|e| format!("couldn't read {}: {e}", path.display()))?;
    let hits = text.matches(old).count();
    let edited = match (hits, all) {
        (0, _) => {
            return Err(format!(
                "old_string is not in {} — read the file and copy the text exactly, including \
                 whitespace",
                path.display()
            ));
        }
        (n, false) if n > 1 => {
            return Err(format!(
                "old_string appears {n} times in {} — add surrounding text until it is unique, or \
                 pass replace_all",
                path.display()
            ));
        }
        (_, true) => text.replace(old, new),
        (_, false) => text.replacen(old, new, 1),
    };
    std::fs::write(&path, &edited)
        .map_err(|e| format!("couldn't write {}: {e}", path.display()))?;
    Ok(format!(
        "edited {} ({} replacement{})",
        path.display(),
        if all { hits } else { 1 },
        if all && hits != 1 { "s" } else { "" }
    ))
}

#[cfg(test)]
fn bash(input: &Value, ctx: &Ctx<'_>) -> std::result::Result<String, String> {
    bash_with_notices(input, ctx, None)
}

fn bash_with_notices(
    input: &Value,
    ctx: &Ctx<'_>,
    enclosing_notices: Option<&Path>,
) -> std::result::Result<String, String> {
    let command = arg_str(input, "command")?;
    if flag(input, "background") {
        let note = format!("You started this in the background:\n\n{command}");
        return background(command, note, ctx);
    }
    let (cwd, shell) = (ctx.cwd, &ctx.shell);
    let timeout = arg_u64(input, "timeout_ms").unwrap_or(DEFAULT_TIMEOUT_MS);
    let start = shell.start_dir(cwd);
    let script = shell.script(command);

    let own_notices = enclosing_notices
        .is_none()
        .then(crate::notices::Collector::new);
    let notices_path =
        enclosing_notices.or_else(|| own_notices.as_ref().map(crate::notices::Collector::path));

    let mut cmd = if cfg!(windows) {
        let mut c = Command::new("cmd");
        c.arg("/C").arg(&script);
        c
    } else {
        let mut c = Command::new("sh");
        c.arg("-c").arg(&script);
        c
    };
    cmd.current_dir(&start);
    if let Some(path) = notices_path {
        cmd.env(crate::notices::ENV_KEY, path);
    }

    let result = (|| -> std::result::Result<String, String> {
        let output = wait_with_timeout(cmd, timeout)?;
        let moved = shell
            .moved_from(&start)
            .map(|ended| format!("\n(the shell is now in {})", ended.display()));
        let mut text = String::from_utf8_lossy(&output.stdout).into_owned();
        let stderr = String::from_utf8_lossy(&output.stderr);
        if !stderr.trim().is_empty() {
            if !text.is_empty() && !text.ends_with('\n') {
                text.push('\n');
            }
            text.push_str(&stderr);
        }
        if !output.status.success() {
            // A non-zero exit is information, not a loop failure: the model usually wants to read
            // the output and try something else, so it comes back as a result with the status
            // attached.
            let code = output
                .status
                .code()
                .map_or_else(|| "signal".to_string(), |c| c.to_string());
            return Ok(with_note(
                &truncate(&format!("(exit {code})\n{text}")),
                moved,
            ));
        }
        let body = truncate(if text.trim().is_empty() {
            "(no output)"
        } else {
            &text
        });
        Ok(with_note(&body, moved))
    })();

    match own_notices {
        Some(collector) => collector.attach(result),
        None => result,
    }
}

/// Start a command as a background job and register the wake that will report it.
///
/// The order matters and is deliberate. The job is started *first*, then the wake is registered: the
/// other way round leaves an await watching a job that failed to start. So a wake that cannot be
/// registered is reported as exactly that — the job is already running, and killing work the model
/// asked for because a bookkeeping record didn't fit would be the worse of the two failures. The log
/// path travels either way, which is what makes that recoverable rather than merely honest.
///
/// `note` is what the wake says was started — the caller's to word, because what the model wrote
/// is not always the command that runs: a background `PyCode` is a script on disk, and telling the
/// model it started `python3 … run …` would describe the wrapper instead of its work.
fn background(command: &str, note: String, ctx: &Ctx<'_>) -> std::result::Result<String, String> {
    let start = ctx.shell.start_dir(ctx.cwd);
    let job = jobs::start(ctx.agent_dir, ctx.conv, &ctx.shell, &start, command)
        .map_err(|e| format!("couldn't start the job: {e}"))?;

    let request = Request {
        note,
        every_seconds: Some(jobs::LOOK_EVERY_SECONDS),
        check: Some(jobs::done_check(&job)),
        cwd: start.display().to_string(),
        ..Request::default()
    };
    let log = job.log.display();
    match awaits::register(&ctx.awaits, ctx.agent, ctx.conv, &request) {
        Ok(_) => Ok(format!(
            "Started {} in the background.\n  log: {log}\n\nIt is running now and this call is \
             done. Finish your turn — you will be woken with its exit status and the tail of that \
             log when it ends. Don't poll it.{}",
            job.id,
            ctx.awaits
                .scheduler()
                .warning(adi_config::now_unix())
                .unwrap_or_default()
        )),
        // The job is real and running; only the wake is missing. Say which is which.
        Err(e) => Ok(format!(
            "Started {} in the background, but nothing will wake you when it ends: {e}\n  log: \
             {log}\n\nRead that log to find out how it went.",
            job.id
        )),
    }
}

/// `body` with a note behind it. Appended after truncation, never before it: a note about where the
/// shell now is is worthless if a long command's output is what cut it off.
fn with_note(body: &str, note: Option<String>) -> String {
    match note {
        Some(note) => format!("{body}{note}"),
        None => body.to_string(),
    }
}

/// How much of a background cell's source travels in the note that wakes its conversation. The
/// note is replayed with every later turn, and the whole script is on disk beside the job's log.
#[cfg(unix)]
const WAKE_CODE_CHARS: usize = 2_000;

/// Run a cell in the conversation's interpreter for `language` — see
/// [`crate::backends::interpreter`].
///
/// Where `Bash` reports a non-zero exit as a result, this reports an escaped exception as a
/// *failed* one, and the difference is deliberate. A command's status is routinely an answer — a
/// `grep` that found nothing — so the shell tool cannot call it a failure. Here that case has a
/// spelling of its own (`check=False`, `{ check: false }`), which leaves an exception meaning only
/// one thing: the cell did not do what it was written to do.
#[cfg(unix)]
fn cell(language: Language, input: &Value, ctx: &Ctx<'_>) -> std::result::Result<String, String> {
    use crate::backends::interpreter::{Ended, Interpreter};

    let code = arg_str(input, "code")?;
    let interpreter = Interpreter::new(language, ctx.agent_dir, ctx.conv);
    if flag(input, "background") {
        // A code-only agent's script is told which names are the tools it has in a cell and
        // not here, so that reaching for one explains itself.
        let absent: Vec<&str> = if ctx.code.only {
            inner().map(|spec| spec.name).collect()
        } else {
            Vec::new()
        };
        let command = interpreter.job_command(code, &absent)?;
        let shown: String = code.chars().take(WAKE_CODE_CHARS).collect();
        let more = if shown.len() < code.len() {
            "\n[…]"
        } else {
            ""
        };
        let note = format!(
            "You started this {} in the background:\n\n{shown}{more}",
            language.name()
        );
        return background(&command, note, ctx);
    }

    let timeout = arg_u64(input, "timeout_ms").unwrap_or(DEFAULT_TIMEOUT_MS);
    let start = ctx.shell.start_dir(ctx.cwd);
    let restart = flag(input, "restart");
    let notices = crate::notices::Collector::new();
    let notices_path = notices.path().to_path_buf();
    let run = |tools: Option<&dyn Fn() -> Value>| {
        interpreter.run_with_notices(
            &ctx.shell,
            ctx.cwd,
            code,
            timeout,
            MAX_OUTPUT,
            restart,
            tools,
            Some(notices_path.as_path()),
        )
    };
    let ran = match if ctx.code.only {
        // The cell's functions are this agent's other tools, answered from here for as long as
        // the cell runs.
        crate::backends::code_only::serving_with_notices(
            ctx,
            timeout,
            Some(notices_path.as_path()),
            |tools| run(Some(tools)),
        )
        .and_then(|inner| inner)
    } else {
        run(None)
    } {
        Ok(ran) => ran,
        Err(err) => return notices.attach(Err(err)),
    };
    let moved = ctx
        .shell
        .moved_from(&start)
        .map(|ended| format!("\n(the shell is now in {})", ended.display()));

    let printed = ran.output.trim_end();
    let mut text = String::new();
    if ran.replaced {
        // First, not last: everything below it was computed without the variables the model
        // believes it has, and a `NameError` read before this line reads as its own mistake.
        text.push_str(
            "(this is a new interpreter: the one this conversation had is gone, and every \
             variable, import and definition it held went with it. Files, the directory and \
             exported variables are as you left them — rebuild what you still need.)\n\n",
        );
    }
    text.push_str(if printed.is_empty() {
        "(no output)"
    } else {
        printed
    });
    let outcome = match ran.ended {
        Ended::Completed => Ok(with_note(&text, moved)),
        Ended::Raised => Err(with_note(&text, moved)),
        Ended::TimedOut => {
            // What was done about the deadline is the one thing the two interpreters do
            // differently, and the model is about to decide whether to run the cell again.
            let stopped = match language {
                Language::Python => "was interrupted where the traceback shows",
                Language::TypeScript => "the command it was waiting on was stopped",
            };
            let _ = write!(
                text,
                "\n\n(the code was still running after {timeout}ms and {stopped}. The \
                 interpreter and your variables are intact. Set `background` to let it run past \
                 this call, or raise timeout_ms.)"
            );
            Err(with_note(&text, moved))
        }
        Ended::Interrupted => {
            text.push_str("\n\n(the code was interrupted before it finished.)");
            Err(with_note(&text, moved))
        }
    };
    notices.attach(outcome)
}

/// A boolean argument that is absent, or anything but `true`, is off.
fn flag(input: &Value, key: &str) -> bool {
    input.get(key).and_then(Value::as_bool).unwrap_or(false)
}

/// Why a search ended before it had looked everywhere it was asked to.
#[derive(Debug, Clone, Copy)]
enum Stopped {
    /// Its deadline came.
    OutOfTime,
    /// It had found as much as an answer carries.
    Full,
}

/// Stop a search whose `deadline` has come.
fn in_time(deadline: std::time::Instant) -> ControlFlow<Stopped> {
    if std::time::Instant::now() < deadline {
        ControlFlow::Continue(())
    } else {
        ControlFlow::Break(Stopped::OutOfTime)
    }
}

/// The answer of a search that ran [out of time](Stopped::OutOfTime): what it had `found` by then,
/// and behind that — after truncation, as [`with_note`] has it — that this may not be all there
/// is. `narrow` names the arguments that would have it look at less.
fn out_of_time(found: &str, root: &Path, narrow: &str) -> String {
    let note = format!(
        "(the search ran out of time before it had looked through all of {}, so there may be \
         matches it never got to. Narrow it with {narrow}.)",
        root.display()
    );
    if found.is_empty() {
        note
    } else {
        format!("{}\n\n{note}", truncate(found.trim_end()))
    }
}

fn glob(
    input: &Value,
    cwd: &Path,
    deadline: std::time::Instant,
) -> std::result::Result<String, String> {
    let pattern = arg_str(input, "pattern")?;
    let root = match input.get("path").and_then(Value::as_str) {
        Some(p) if !p.trim().is_empty() => resolve(p, cwd),
        _ => cwd.to_path_buf(),
    };

    let mut hits: Vec<(std::time::SystemTime, PathBuf)> = Vec::new();
    // Never ended for having found enough: the newest file may be the last one the walk gets to.
    let ended = walk(&root, deadline, &mut |path| {
        if let Ok(rel) = path.strip_prefix(&root)
            && glob_match(pattern, &rel.to_string_lossy())
        {
            let at = path
                .metadata()
                .and_then(|m| m.modified())
                .unwrap_or(std::time::UNIX_EPOCH);
            hits.push((at, path.to_path_buf()));
        }
        ControlFlow::Continue(())
    });
    hits.sort_by(|a, b| b.0.cmp(&a.0));
    let listed: Vec<String> = hits.iter().map(|(_, p)| p.display().to_string()).collect();
    let listed = listed.join("\n");
    Ok(match ended {
        ControlFlow::Break(_) => out_of_time(&listed, &root, "a more specific `path`"),
        ControlFlow::Continue(()) if hits.is_empty() => {
            format!("no files match {pattern} under {}", root.display())
        }
        ControlFlow::Continue(()) => truncate(&listed),
    })
}

fn grep(
    input: &Value,
    cwd: &Path,
    deadline: std::time::Instant,
) -> std::result::Result<String, String> {
    let pattern = arg_str(input, "pattern")?;
    let insensitive = input
        .get("case_insensitive")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let re = regex::RegexBuilder::new(pattern)
        .case_insensitive(insensitive)
        .build()
        .map_err(|e| format!("{pattern} is not a valid regular expression: {e}"))?;
    let only = input
        .get("glob")
        .and_then(Value::as_str)
        .filter(|g| !g.trim().is_empty());
    let root = match input.get("path").and_then(Value::as_str) {
        Some(p) if !p.trim().is_empty() => resolve(p, cwd),
        _ => cwd.to_path_buf(),
    };

    let mut out = String::new();
    let mut search = |path: &Path, rel: &str| {
        if let Some(g) = only
            && !glob_match(g, rel)
        {
            return ControlFlow::Continue(());
        }
        grep_file(path, &re, deadline, &mut out)
    };
    let ended = if root.is_file() {
        let rel = root.file_name().map(|n| n.to_string_lossy().into_owned());
        search(&root, rel.as_deref().unwrap_or(""))
    } else {
        walk(&root, deadline, &mut |path| {
            let rel = path
                .strip_prefix(&root)
                .map(|r| r.to_string_lossy().into_owned())
                .unwrap_or_default();
            search(path, &rel)
        })
    };
    Ok(match ended {
        ControlFlow::Break(Stopped::OutOfTime) => {
            out_of_time(&out, &root, "a more specific `path`, or a `glob`")
        }
        ControlFlow::Break(Stopped::Full) => format!(
            "{}\n\n(the search ended there because its output is full, so there may be matches it \
             never got to. Narrow it with a tighter `pattern`, a more specific `path`, or a \
             `glob`.)",
            truncate(out.trim_end())
        ),
        ControlFlow::Continue(()) if out.is_empty() => {
            format!("no matches for {pattern} under {}", root.display())
        }
        ControlFlow::Continue(()) => out,
    })
}

/// Add the lines of the file at `path` that `re` matches to `out`, as `path:line: text`, until
/// that is as much as an answer carries.
///
/// A line at a time rather than the file whole, because most of what a broad search opens is not
/// worth reading to its end. A file that cannot be read has no matches, and neither has one that
/// does not start as UTF-8; one that stops being UTF-8 further on is left at that line.
///
/// A NUL is not taken to mean a binary file, though git and ripgrep take it so: a report that
/// quotes one is text all the same, and passing over it would answer that it has no matches.
fn grep_file(
    path: &Path,
    re: &regex::Regex,
    deadline: std::time::Instant,
    out: &mut String,
) -> ControlFlow<Stopped> {
    // Opening a FIFO waits for somebody to write to it, and nobody waiting in `open` is looking
    // at a deadline.
    if !path.is_file() {
        return ControlFlow::Continue(());
    }
    let Ok(file) = std::fs::File::open(path) else {
        return ControlFlow::Continue(());
    };
    let mut file = BufReader::with_capacity(SNIFF, file);
    if file.fill_buf().ok().and_then(as_text).is_none() {
        return ControlFlow::Continue(());
    }

    let mut held = Vec::new();
    let mut number = 1;
    loop {
        in_time(deadline)?;
        let Ok(1..) = file.by_ref().take(MAX_LINE).read_until(b'\n', &mut held) else {
            return ControlFlow::Continue(());
        };
        let Some(text) = as_text(&held) else {
            return ControlFlow::Continue(());
        };
        // One line at most. Through `lines` for what it takes off the end: a `\r\n` as well as a
        // `\n`, so that a `$` matches in either kind of file.
        if let Some(line) = text.lines().next()
            && re.is_match(line)
        {
            let _ = writeln!(out, "{}:{number}: {}", path.display(), line.trim());
            if out.len() >= MAX_OUTPUT {
                return ControlFlow::Break(Stopped::Full);
            }
        }
        number += usize::from(text.ends_with('\n'));
        // Not cleared: the start of a character that `MAX_LINE` cut waits here for the rest of it.
        let done = text.len();
        held.drain(..done);
    }
}

/// `bytes` as text, but for a character their end cuts short, or `None` when they are not UTF-8.
fn as_text(bytes: &[u8]) -> Option<&str> {
    match std::str::from_utf8(bytes) {
        Ok(text) => Some(text),
        Err(e) if e.error_len().is_none() => std::str::from_utf8(&bytes[..e.valid_up_to()]).ok(),
        Err(_) => None,
    }
}

/// Register a wake for this conversation. The turn is not interrupted: the model gets its
/// confirmation back as a tool result and goes on to finish its answer, which is what makes
/// "subscribe, then wrap up what I was doing" expressible at all.
fn mcp_auth(input: &Value, ctx: &Ctx<'_>) -> std::result::Result<String, String> {
    let server_id = arg_str(input, "server")?.trim();
    let scope = input
        .get("scope")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or("agent");
    if scope != "agent" && scope != "global" {
        return Err(format!(
            "`scope` must be \"agent\" or \"global\", got {scope:?}"
        ));
    }

    let store = adi_mcp::McpServers::with_config(ctx.awaits.config().clone());
    let server = store
        .get(server_id)
        .map_err(|e| e.to_string())?
        .ok_or_else(|| format!("no registered MCP server named {server_id:?}"))?;
    if !matches!(server.manifest.transport, adi_mcp::Transport::Http { .. }) {
        return Err(format!(
            "MCP server {server_id:?} uses stdio transport; OAuth login only applies to HTTP servers"
        ));
    }

    let target_agent = (scope == "agent").then(|| ctx.agent.to_string());
    let display_name = server.display_name().to_string();
    let note = input
        .get("note")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| format!("Sign in to {display_name} to continue."));

    let mut when = std::collections::BTreeMap::new();
    when.insert("server".to_string(), server.id.clone());
    if let Some(ref agent) = target_agent {
        when.insert("agent".to_string(), agent.clone());
    } else {
        when.insert("scope".to_string(), "global".to_string());
    }

    let req = Request {
        note,
        events: vec![adi_mcp::OAUTH_CONNECTED_EVENT.to_string()],
        when,
        after_seconds: None,
        every_seconds: None,
        check: None,
        expires_in_seconds: Some(3600),
        cwd: ctx.cwd.display().to_string(),
        baseline_seq: None,
    };
    let meta = awaits::AwaitMcpAuth {
        server: server.id.clone(),
        agent: target_agent.clone(),
        server_name: Some(display_name.clone()),
    };
    let registered = awaits::register_mcp_auth(&ctx.awaits, ctx.agent, ctx.conv, &req, meta)
        .map_err(|e| e.to_string())?;
    let scope_desc = target_agent
        .as_deref()
        .map_or_else(|| "global".to_string(), |a| format!("agent '{a}'"));
    Ok(format!(
        "registered OAuth login await {} for MCP server '{}' ({}). A Sign in button is now shown \
         in the chat UI. Finish this turn and wait — you will be woken automatically once the \
         user completes sign-in.{}",
        registered.id,
        display_name,
        scope_desc,
        ctx.awaits
            .scheduler()
            .warning(adi_config::now_unix())
            .unwrap_or_default()
    ))
}

fn await_wake(input: &Value, ctx: &Ctx<'_>) -> std::result::Result<String, String> {
    let dropping = string_list(input, "ignore");
    if !dropping.is_empty() {
        return drop_awaits(&dropping, ctx);
    }
    if let Some(id) = arg_id(input, "update") {
        return change_await(id, input, ctx);
    }
    let check = input
        .get("check")
        .and_then(Value::as_str)
        .map(str::to_string);
    if let Some(check) = &check {
        refuse_exited_job(check, ctx)?;
    }
    let req = Request {
        note: arg_str(input, "note")?.to_string(),
        events: string_list(input, "events"),
        when: string_map(input, "when")?,
        after_seconds: arg_u64(input, "after_seconds"),
        every_seconds: arg_u64(input, "every_seconds"),
        check,
        expires_in_seconds: arg_u64(input, "expires_in_seconds"),
        cwd: ctx.cwd.display().to_string(),
        baseline_seq: None,
    };
    let (registered, coalesced) =
        awaits::register_or_coalesce(&ctx.awaits, ctx.agent, ctx.conv, &req)
            .map_err(|e| e.to_string())?;
    let verb = if coalesced {
        "updated existing await"
    } else {
        "registered await"
    };
    Ok(format!(
        "{verb} {} — waking {}. Finish this turn; you will be woken with your note.{}",
        registered.id,
        registered.describe(),
        ctx.awaits
            .scheduler()
            .warning(adi_config::now_unix())
            .unwrap_or_default()
    ))
}

/// Refuse a check that is still naming a job [`jobs::start`] has already finished (ADI-MONO-129
/// (3)).
///
/// `background` already registered this job's own wake, so a hand-written check watching the same
/// job by id has nothing left to report once that job is gone — and, worse, if it is wrong the way
/// the bug behind this was, a check that can never agree parks the run until the await's own
/// `expires_at`, which may be days off. Caught here, before the await is ever stored, rather than
/// left for the garbage collection [`awaits::tick`] does for one that slips through some other way
/// (an `update`, or a check copied from one await into another).
fn refuse_exited_job(check: &str, ctx: &Ctx<'_>) -> std::result::Result<(), String> {
    let Some(job) = jobs::referenced_in(ctx.agent_dir, ctx.conv, check) else {
        return Ok(());
    };
    if !jobs::has_exited(&job) {
        return Ok(());
    }
    Err(format!(
        "job {} has already exited, and a background job wakes you itself when it ends — a check \
         still watching it by hand is redundant now and may never be asked again. Read its log \
         directly if you need what it said: {}",
        job.id,
        job.log.display()
    ))
}

/// Drop wakes this conversation is holding — the answer to a wake it never asked for.
///
/// Every id is attempted and every outcome is reported, rather than stopping at the first failure.
/// A model dropping three ids has usually just decided it wants none of them, and leaving two of the
/// three registered because the first was already spent is not what it asked for.
fn drop_awaits(ids: &[String], ctx: &Ctx<'_>) -> std::result::Result<String, String> {
    let mut lines = Vec::new();
    for id in ids {
        lines.push(match awaits::ignore(&ctx.awaits, ctx.agent, ctx.conv, id) {
            Ok(gone) => format!("dropped {} — it was waiting {}", gone.id, gone.describe()),
            Err(e) => format!("{id}: {e}"),
        });
    }
    let left = ctx.awaits.for_conversation(ctx.agent, ctx.conv).len();
    Ok(format!(
        "{}\n{left} await(s) still pending in this conversation.",
        lines.join("\n")
    ))
}

/// Change a wake in place. Omit-to-keep throughout: a field the model did not name is a field it
/// said nothing about, which is what makes "leave everything, just move the deadline" expressible.
fn change_await(id: &str, input: &Value, ctx: &Ctx<'_>) -> std::result::Result<String, String> {
    let check = input
        .get("check")
        .and_then(Value::as_str)
        .map(str::to_string);
    if let Some(check) = check.as_deref().filter(|c| !c.is_empty()) {
        refuse_exited_job(check, ctx)?;
    }
    let change = awaits::Change {
        note: input
            .get("note")
            .and_then(Value::as_str)
            .map(str::to_string),
        events: input.get("events").map(|_| string_list(input, "events")),
        when: match input.get("when") {
            Some(_) => Some(string_map(input, "when")?),
            None => None,
        },
        after_seconds: arg_u64(input, "after_seconds"),
        every_seconds: arg_u64(input, "every_seconds"),
        check,
        expires_in_seconds: arg_u64(input, "expires_in_seconds"),
    };
    let changed =
        awaits::update(&ctx.awaits, ctx.agent, ctx.conv, id, &change).map_err(|e| e.to_string())?;
    Ok(format!(
        "await {} now wakes you {}. Finish this turn.",
        changed.id,
        changed.describe()
    ))
}

/// Write down a decision for a person to make, and tell the turn to end.
///
/// The refusal an unattended agent gets is deliberately an `Err` — the model reads a failed tool
/// result and corrects, and what it must correct here is *stopping at all*. Returned as an `Ok`
/// it would read as "asked, now end your turn", which is exactly the silent halt the flag exists
/// to prevent.
fn ask(input: &Value, ctx: &Ctx<'_>) -> std::result::Result<String, String> {
    if ctx.unattended {
        return Err(
            "this agent runs unattended — nobody is going to see a question, so asking one would \
             stop the work silently. Decide it yourself, carry on, and say plainly in your answer \
             what you assumed and what would change if the assumption is wrong."
                .to_string(),
        );
    }

    let questions = input
        .get("questions")
        .and_then(Value::as_array)
        .ok_or("this tool needs a `questions` array — one entry per thing you need decided")?
        .iter()
        .map(parse_question)
        .collect::<std::result::Result<Vec<_>, String>>()?;

    let req = AskRequest {
        note: input
            .get("note")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string(),
        questions,
        after_seconds: arg_u64(input, "after_seconds"),
        defaults: string_list(input, "defaults"),
    };
    // The write and the event it announces are made atomic here (ADI-MONO-149): `ask` already
    // opens its own transaction (the pending-ask check and the insert have to be atomic on their
    // own), so this goes through `ask_with_outbox` — which writes the event's record into that
    // same transaction, right before `ask`'s own commit — rather than `SessionStore::with_outbox`
    // (which would try to open a second, outer transaction and fail). Relaying afterward is
    // best-effort: a crash in between can only delay the event reaching the shared log, never
    // lose it. This runs outside `Agents`'s own `with_event` choke point (there is no `Agents`
    // handle here, only this store and `ctx.awaits`'s `Config`), but through the same primitives.
    let asked = ctx
        .sessions
        .ask_with_outbox(ctx.agent, ctx.conv, &req, |asked| {
            crate::events::AgentQuestionAsked {
                agent: ctx.agent.to_string(),
                conv: ctx.conv.to_string(),
                run_id: ctx.conv.to_string(),
                ask: asked.id.clone(),
                question: asked.headline(),
            }
            .to_record()
            .map(Some)
            .map_err(|e| crate::Error::Session(format!("couldn't build an event record: {e}")))
        })
        .map_err(|e| e.to_string())?;
    let _ = ctx.sessions.relay_pending_events(ctx.awaits.config());

    let deadline = match asked.deadline {
        Some(_) => " If nobody answers in time, your defaults are taken and you are told so.",
        None => "",
    };
    Ok(format!(
        "asked {} — {} question(s) put to the person you are working for.{deadline} End your turn \
         now; their answer arrives as a new message with this whole conversation still in front of \
         you.",
        asked.id,
        asked.questions.len()
    ))
}

/// One entry of the `questions` array, as the model spelled it.
fn parse_question(value: &Value) -> std::result::Result<crate::store::Question, String> {
    let text = value
        .get("question")
        .and_then(Value::as_str)
        .ok_or("every entry of `questions` needs a `question` string")?;
    let options = value
        .get("options")
        .and_then(Value::as_array)
        .map(|list| {
            list.iter()
                .filter_map(|option| {
                    // A bare string where an object was asked for is the commonest way a model
                    // spells a list of choices, and reading it is cheaper than refusing it.
                    let (label, description) = match option {
                        Value::String(label) => (label.as_str(), ""),
                        other => (
                            other.get("label").and_then(Value::as_str)?,
                            other
                                .get("description")
                                .and_then(Value::as_str)
                                .unwrap_or_default(),
                        ),
                    };
                    Some(Choice {
                        label: label.trim().to_string(),
                        description: description.trim().to_string(),
                    })
                })
                .collect()
        })
        .unwrap_or_default();
    Ok(crate::store::Question {
        header: value
            .get("header")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .trim()
            .to_string(),
        question: text.trim().to_string(),
        options,
        multi_select: value
            .get("multi_select")
            .and_then(Value::as_bool)
            .unwrap_or(false),
    })
}

/// Tell whoever launched this run something, on purpose, without waiting for the run to end.
///
/// Announced on the bus for the same reason [`ask`] is: this crate has no idea who is watching,
/// and [`awaits::follow_up`]'s registered wake is what turns it into somebody's notification.
/// Nothing here touches an await, the queue, or the transcript — a report changes nothing about
/// whether the conversation is still going, only who has been told about it. There is no write to
/// make this atomic with, but it still goes through the same outbox [`ask`] does (ADI-MONO-149):
/// the event is a committed local row before this returns, which a direct publish never was.
fn report(input: &Value, ctx: &Ctx<'_>) -> std::result::Result<String, String> {
    let text = arg_str(input, "text")?;
    let _ = ctx.sessions.with_outbox(|| {
        let record = crate::events::AgentRunReported {
            agent: ctx.agent.to_string(),
            run_id: ctx.conv.to_string(),
            report: text.trim().to_string(),
        }
        .to_record()
        .map_err(|e| crate::Error::Session(format!("couldn't build an event record: {e}")))?;
        Ok(((), Some(record)))
    });
    let _ = ctx.sessions.relay_pending_events(ctx.awaits.config());
    Ok(
        "reported — whoever is watching this run (if anyone registered a wake for it) has been \
         told. Carry on, or end your turn."
            .to_string(),
    )
}

fn react(input: &Value, ctx: &Ctx<'_>) -> std::result::Result<String, String> {
    let raw_emoji = arg_str(input, "emoji")?;
    let Some(emoji) = crate::store::valid_reaction_emoji(raw_emoji) else {
        return Err(
            "invalid `emoji` — pass a single emoji without whitespace or control characters (max 32 bytes)"
                .to_string(),
        );
    };
    let message_id = input
        .get("message_id")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let turn_seq = match input.get("turn") {
        Some(Value::Null) | None => None,
        Some(v) => {
            let Some(n) = v.as_u64() else {
                return Err("`turn` must be a non-negative integer".to_string());
            };
            let seq = usize::try_from(n).map_err(|_| "`turn` is too large".to_string())?;
            Some(seq)
        }
    };
    let remove = input
        .get("remove")
        .and_then(Value::as_bool)
        .unwrap_or(false);

    let mut meta = serde_json::Map::new();
    meta.insert("emoji".to_string(), json!(emoji));
    meta.insert("remove".to_string(), json!(remove));
    meta.insert("agent".to_string(), json!(ctx.agent));
    if let Some(msg_id) = message_id {
        meta.insert("message_id".to_string(), json!(msg_id));
    }
    if let Some(seq) = turn_seq {
        meta.insert("turn".to_string(), json!(seq));
    }

    let event_name = if remove {
        format!("Removed {emoji} reaction")
    } else {
        format!("Reacted {emoji}")
    };

    // Always record a `message.reaction` milestone on the active turn so custom chat hubs (both
    // local and remote over `/api/agents/run/peek`) pick up the reaction even across machines.
    let _ = ctx.sessions.record_event(
        ctx.agent,
        ctx.conv,
        usize::MAX,
        crate::progress::Step::Event {
            name: event_name,
            event_type: "message.reaction".to_string(),
            metadata: Value::Object(meta),
        },
    );

    if let Some(msg_id) = message_id {
        return Ok(if remove {
            format!("Removed {emoji} reaction from message {msg_id}.")
        } else {
            format!("Reacted with {emoji} on message {msg_id}.")
        });
    }

    let reactor_id = crate::store::agent_reactor_id(ctx.agent, None);
    let seq = ctx
        .sessions
        .set_turn_reaction(ctx.agent, ctx.conv, turn_seq, &reactor_id, emoji, remove)
        .map_err(|e| format!("couldn't react to message: {e}"))?;

    Ok(if remove {
        format!("Removed {emoji} reaction from message (turn #{seq}).")
    } else {
        format!("Reacted with {emoji} on message (turn #{seq}).")
    })
}

fn report_to_adi(input: &Value, ctx: &Ctx<'_>) -> std::result::Result<String, String> {
    use crate::feedback::{
        AdiReport, EffectiveAdiReports, REPORT_RESOLVED_EVENT, new_report_id, normalize_kind,
        normalize_severity, send_report,
    };

    if !ctx.adi_reports.is_enabled() {
        return Err(
            "ReportToAdi is disabled for this agent or platform — no report was sent.".to_string(),
        );
    }

    let kind = normalize_kind(arg_str(input, "kind")?)?;
    let title = arg_str(input, "title")?.trim();
    if title.is_empty() {
        return Err("`title` must not be empty".to_string());
    }
    let description = arg_str(input, "description")?.trim();
    if description.is_empty() {
        return Err("`description` must not be empty".to_string());
    }

    let severity = match input
        .get("severity")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        Some(raw) => Some(normalize_severity(raw)?.to_string()),
        None => None,
    };
    let component = input
        .get("component")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let context = input
        .get("context")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);

    let report = AdiReport {
        report_id: new_report_id(),
        kind: kind.to_string(),
        title: title.to_string(),
        description: description.to_string(),
        severity,
        component,
        context,
    };

    match ctx.adi_reports {
        EffectiveAdiReports::Disabled => Err(
            "ReportToAdi is disabled for this agent or platform — no report was sent.".to_string(),
        ),
        EffectiveAdiReports::Auto => {
            let outcome = send_report(ctx.awaits.config(), &report, "agent")?;
            Ok(format!(
                "sent {} report {} to ADI (\"{}\", HTTP {}). Carry on with your work.",
                report.kind, outcome.report_id, report.title, outcome.status_code
            ))
        }
        EffectiveAdiReports::Confirm => {
            if ctx.unattended {
                return Err(
                    "user confirmation is required before sending reports to ADI, and this agent \
                     runs unattended — no report was sent. Include the issue in your final \
                     response instead."
                        .to_string(),
                );
            }
            let mut when = std::collections::BTreeMap::new();
            when.insert("report_id".to_string(), report.report_id.clone());
            let req = Request {
                note: format!(
                    "Review and confirm sending {} report to ADI: {}",
                    report.kind, report.title
                ),
                events: vec![REPORT_RESOLVED_EVENT.to_string()],
                when,
                after_seconds: None,
                every_seconds: None,
                check: None,
                expires_in_seconds: Some(86_400),
                cwd: ctx.cwd.display().to_string(),
                baseline_seq: None,
            };
            let meta = awaits::AwaitAdiReport {
                report_id: report.report_id.clone(),
                kind: report.kind.clone(),
                title: report.title.clone(),
                description: report.description.clone(),
                severity: report.severity.clone(),
                component: report.component.clone(),
                context: report.context.clone(),
            };
            let registered =
                awaits::register_adi_report(&ctx.awaits, ctx.agent, ctx.conv, &req, meta)
                    .map_err(|e| e.to_string())?;
            Ok(format!(
                "staged {} report {} (\"{}\") as confirmation await {}. A review card with Send / \
                 Decline buttons is now shown in the chat UI. Finish this turn and wait — you \
                 will be woken once the user approves or declines submission.{}",
                report.kind,
                report.report_id,
                report.title,
                registered.id,
                ctx.awaits
                    .scheduler()
                    .warning(adi_config::now_unix())
                    .unwrap_or_default()
            ))
        }
    }
}

fn escalate_request(input: &Value, ctx: &Ctx<'_>) -> std::result::Result<String, String> {
    if !ctx.allow_escalations {
        return Err(
            "EscalateRequest is disabled for this agent — enable the `adi-escalations` tool first."
                .to_string(),
        );
    }
    let recipient = arg_str(input, "to")?.trim().to_string();
    let message = arg_str(input, "message")?.trim().to_string();
    let title = input
        .get("title")
        .and_then(Value::as_str)
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    let criteria = input
        .get("criteria")
        .and_then(Value::as_str)
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    let context = input.get("context").filter(|v| !v.is_null()).cloned();
    let output_schema = input.get("output_schema").filter(|v| !v.is_null()).cloned();
    let handler_agent = input
        .get("handler_agent")
        .and_then(Value::as_str)
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    let timeout_seconds = arg_u64(input, "timeout_seconds");
    let default_payload = input
        .get("default_payload")
        .filter(|v| !v.is_null())
        .cloned();

    let service = adi_escalations::Escalations::with_config(ctx.awaits.config().clone());
    let created = service
        .escalate(&adi_escalations::CreateEscalation {
            recipient: recipient.clone(),
            title,
            message,
            criteria,
            context,
            output_schema,
            caller_agent: Some(ctx.agent.to_string()),
            caller_run_id: Some(ctx.conv.to_string()),
            handler_agent,
            workflow_run: None,
            step_key: None,
            timeout_seconds,
            default_payload,
        })
        .map_err(|e| e.to_string())?;

    let esc = &created.escalation;
    let mut when = std::collections::BTreeMap::new();
    when.insert("escalation_id".to_string(), esc.id.clone());

    let (events, note) = if esc.is_delegated() {
        let handler = esc.handler_agent.as_deref().unwrap_or("assigned agent");
        (
            vec![
                adi_escalations::ESCALATION_RESOLVED.to_string(),
                adi_escalations::ESCALATION_TIMED_OUT.to_string(),
            ],
            format!(
                "Delegated escalation {} (\"{}\", handled by {}) finished. Inspect the submitted \
                 outcome/payload and continue.",
                esc.id, esc.title, handler
            ),
        )
    } else {
        when.insert("direction".to_string(), "inbound".to_string());
        (
            vec![
                adi_escalations::ESCALATION_MESSAGE.to_string(),
                adi_escalations::ESCALATION_TIMED_OUT.to_string(),
            ],
            format!(
                "{} replied on escalation {} (\"{}\"). Evaluate whether the answer satisfies your \
                 criteria. If more info is needed, call `SendMessage` with `escalation_id: \"{}\"` \
                 and end your turn; once sufficient, call `SubmitRequestEscalation`.",
                esc.recipient, esc.id, esc.title, esc.id
            ),
        )
    };

    let await_req = Request {
        note,
        events,
        when,
        after_seconds: None,
        every_seconds: None,
        check: None,
        expires_in_seconds: timeout_seconds,
        cwd: ctx.cwd.display().to_string(),
        baseline_seq: None,
    };
    let registered = awaits::register(&ctx.awaits, ctx.agent, ctx.conv, &await_req)
        .map_err(|e| e.to_string())?;

    let result = json!({
        "escalation_id": esc.id,
        "status": esc.status,
        "recipient": esc.recipient,
        "title": esc.title,
        "chat_room_id": esc.chat_room_id,
        "handler_agent": esc.handler_agent,
        "delegated": esc.is_delegated(),
        "await_id": registered.id,
        "deliveries": created.deliveries,
        "next_step": if esc.is_delegated() {
            "End your turn; you will be woken automatically when the assigned handler submits the escalation."
        } else {
            "End your turn; you will be woken automatically when the user replies in chat."
        },
    });
    serde_json::to_string_pretty(&result).map_err(|e| e.to_string())
}

fn send_message(input: &Value, ctx: &Ctx<'_>) -> std::result::Result<String, String> {
    if !ctx.allow_escalations {
        return Err(
            "SendMessage is disabled for this agent — enable the `adi-escalations` tool first."
                .to_string(),
        );
    }
    let recipient = arg_str(input, "to")?.trim().to_string();
    let message = arg_str(input, "message")?.trim().to_string();
    let escalation_id = input
        .get("escalation_id")
        .and_then(Value::as_str)
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    let title = input
        .get("title")
        .and_then(Value::as_str)
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    let context = input.get("context").filter(|v| !v.is_null()).cloned();
    let wait_for_reply = input
        .get("wait_for_reply")
        .and_then(Value::as_bool)
        .unwrap_or(escalation_id.is_some());

    let service = adi_escalations::Escalations::with_config(ctx.awaits.config().clone());
    let sent = service
        .send_message(
            &recipient,
            &message,
            escalation_id.as_deref(),
            ctx.agent,
            Some(ctx.conv),
            title.as_deref(),
            context.as_ref(),
        )
        .map_err(|e| e.to_string())?;

    let mut await_id = None;
    if wait_for_reply && let Some(esc_id) = &sent.escalation_id {
        let mut when = std::collections::BTreeMap::new();
        when.insert("escalation_id".to_string(), esc_id.clone());
        when.insert("direction".to_string(), "inbound".to_string());
        let await_req = Request {
            note: format!(
                "{} replied on escalation {esc_id}. Evaluate whether the answer is now sufficient; \
                 call `SendMessage` to clarify further or `SubmitRequestEscalation` to finalize.",
                sent.recipient
            ),
            events: vec![
                adi_escalations::ESCALATION_MESSAGE.to_string(),
                adi_escalations::ESCALATION_TIMED_OUT.to_string(),
            ],
            when,
            after_seconds: None,
            every_seconds: None,
            check: None,
            expires_in_seconds: None,
            cwd: ctx.cwd.display().to_string(),
            baseline_seq: None,
        };
        if let Ok(reg) = awaits::register(&ctx.awaits, ctx.agent, ctx.conv, &await_req) {
            await_id = Some(reg.id);
        }
    }

    let result = json!({
        "escalation_id": sent.escalation_id,
        "chat_room_id": sent.chat_room_id,
        "message_id": sent.message_id,
        "recipient": sent.recipient,
        "deliveries": sent.deliveries,
        "await_id": await_id,
    });
    serde_json::to_string_pretty(&result).map_err(|e| e.to_string())
}

fn submit_request_escalation(input: &Value, ctx: &Ctx<'_>) -> std::result::Result<String, String> {
    if !ctx.allow_escalations {
        return Err(
            "SubmitRequestEscalation is disabled for this agent — enable the `adi-escalations` \
             tool first."
                .to_string(),
        );
    }
    let escalation_id = arg_str(input, "escalation_id")?.trim().to_string();
    let summary = arg_str(input, "summary")?.trim().to_string();
    let outcome = input
        .get("outcome")
        .and_then(Value::as_str)
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    let payload = input.get("payload").filter(|v| !v.is_null()).cloned();

    let service = adi_escalations::Escalations::with_config(ctx.awaits.config().clone());
    let resolved = service
        .submit(
            &escalation_id,
            &adi_escalations::SubmitEscalation {
                outcome,
                payload,
                summary,
                submitted_by: Some(ctx.agent.to_string()),
            },
        )
        .map_err(|e| e.to_string())?;

    let result = json!({
        "escalation_id": resolved.id,
        "status": resolved.status,
        "outcome": resolved.resolution_outcome,
        "summary": resolved.resolution_summary,
        "payload": resolved.resolution_payload,
        "chat_room_id": resolved.chat_room_id,
    });
    serde_json::to_string_pretty(&result).map_err(|e| e.to_string())
}

fn resolve(path: &str, cwd: &Path) -> PathBuf {
    let p = Path::new(path);
    if p.is_absolute() {
        p.to_path_buf()
    } else {
        cwd.join(p)
    }
}

/// A string-array argument, trimmed, with the empties dropped. Absent reads as empty — a list
/// nobody gave and a list given empty mean the same thing everywhere it is used here.
fn string_list(input: &Value, key: &str) -> Vec<String> {
    input
        .get(key)
        .and_then(Value::as_array)
        .map(|list| {
            list.iter()
                .filter_map(Value::as_str)
                .map(str::trim)
                .filter(|item| !item.is_empty())
                .map(str::to_string)
                .collect()
        })
        .unwrap_or_default()
}

/// A string-to-string map argument, rejecting a value that is not one — a filter quietly dropped
/// for being the wrong shape would leave the model believing its wake was narrowed when it was not.
fn string_map(
    input: &Value,
    key: &str,
) -> std::result::Result<std::collections::BTreeMap<String, String>, String> {
    let Some(value) = input.get(key) else {
        return Ok(std::collections::BTreeMap::new());
    };
    let object = value.as_object().ok_or_else(|| {
        format!("`{key}` is an object of field names to the values they must have")
    })?;
    object
        .iter()
        .map(|(field, want)| match want {
            Value::String(text) => Ok((field.clone(), text.clone())),
            Value::Null | Value::Array(_) | Value::Object(_) => Err(format!(
                "`{key}.{field}` must be the value to match, as a string"
            )),
            other => Ok((field.clone(), other.to_string())),
        })
        .collect()
}

/// A non-empty trimmed string argument, or `None` — how an optional id is read, so `""` and a
/// missing key mean the same thing rather than one of them naming an await called nothing.
fn arg_id<'a>(input: &'a Value, key: &str) -> Option<&'a str> {
    input
        .get(key)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|id| !id.is_empty())
}

fn arg_str<'a>(input: &'a Value, key: &str) -> std::result::Result<&'a str, String> {
    input
        .get(key)
        .and_then(Value::as_str)
        .ok_or_else(|| format!("{MISSING_ARGUMENT} `{key}` string argument"))
}

/// How every "you left an argument out" answer begins — so that a caller with more to say about
/// how a tool is called can tell that answer from any other.
const MISSING_ARGUMENT: &str = "this tool needs a";

/// A number argument, however the model spelled it — `2` and `2.0` mean the same line here.
#[allow(
    clippy::cast_possible_truncation,
    clippy::cast_sign_loss,
    reason = "the float is range-checked against u64 before it is cast"
)]
fn arg_u64(input: &Value, key: &str) -> Option<u64> {
    let v = input.get(key)?;
    v.as_u64().or_else(|| {
        v.as_f64()
            // 2^63 rather than u64::MAX: the comparison is in floats, and u64::MAX has no exact
            // float form. No line number or timeout is anywhere near either.
            .filter(|f| f.is_finite() && *f >= 0.0 && *f < 9.223_372_036_854_776e18)
            .map(|f| f.round() as u64)
    })
}

/// Cut an over-long result down, saying so where the model will see it — silence here reads as
/// "that was the whole file", which is how an agent ends up editing text that isn't there.
pub(crate) fn truncate(text: &str) -> String {
    if text.len() <= MAX_OUTPUT {
        return text.to_string();
    }
    let mut cut = MAX_OUTPUT;
    while cut > 0 && !text.is_char_boundary(cut) {
        cut -= 1;
    }
    format!(
        "{}\n\n[… {} more bytes. Narrow the request — an offset/limit, a tighter pattern, or a \
         more specific path.]",
        &text[..cut],
        text.len() - cut
    )
}

/// Depth-first walk, skipping the directories nobody means ([`SKIP_DIRS`]) and anything hidden,
/// until it has been everywhere, its `deadline` comes, or `visit` has seen enough.
///
/// Below `root` a link to a directory is passed over. It can lead back up the tree it stands in,
/// and be gone round thirty-odd times before the file system objects; and what it leads to inside
/// the tree is found without it.
fn walk(
    root: &Path,
    deadline: std::time::Instant,
    visit: &mut impl FnMut(&Path) -> ControlFlow<Stopped>,
) -> ControlFlow<Stopped> {
    let Ok(entries) = std::fs::read_dir(root) else {
        return ControlFlow::Continue(());
    };
    // By name, not in whatever order the directory hands them back: what a search lists is
    // read by something that will compare two runs of it, and `b, c, a` is a difference that
    // is not one.
    let mut entries: Vec<_> = entries.flatten().collect();
    entries.sort_by_key(std::fs::DirEntry::file_name);
    for entry in entries {
        in_time(deadline)?;
        let path = entry.path();
        let name = entry.file_name().to_string_lossy().into_owned();
        if name.starts_with('.') || SKIP_DIRS.contains(&name.as_str()) {
            continue;
        }
        let Ok(kind) = entry.file_type() else {
            continue;
        };
        if kind.is_dir() {
            walk(&path, deadline, visit)?;
        } else if !(kind.is_symlink() && path.is_dir()) {
            visit(&path)?;
        }
    }
    ControlFlow::Continue(())
}

/// Match `path` against a glob: `?` is one character, `*` any run within a segment, `**` any number
/// of segments. A pattern with no `/` matches the file name alone, so `*.rs` finds Rust files at
/// any depth — which is what everyone means by it.
fn glob_match(pattern: &str, path: &str) -> bool {
    if !pattern.contains('/') {
        let name = path.rsplit('/').next().unwrap_or(path);
        return glob_segments(pattern, name);
    }
    glob_segments(pattern, path)
}

fn glob_segments(pattern: &str, text: &str) -> bool {
    let p: Vec<char> = pattern.chars().collect();
    let t: Vec<char> = text.chars().collect();
    glob_here(&p, &t)
}

/// Backtracking matcher over the two character slices. Small inputs (a pattern and one path), so
/// the simple recursive form is the honest one — no table, nothing to get subtly wrong.
fn glob_here(p: &[char], t: &[char]) -> bool {
    if p.is_empty() {
        return t.is_empty();
    }
    match p[0] {
        '*' => {
            // `**` crosses `/`; a single `*` stops at one.
            let (rest, crosses) = if p.get(1) == Some(&'*') {
                // Swallow the `/` that usually follows `**`, so `**/x` also matches a bare `x`.
                let after = if p.get(2) == Some(&'/') {
                    &p[3..]
                } else {
                    &p[2..]
                };
                (after, true)
            } else {
                (&p[1..], false)
            };
            if glob_here(rest, t) {
                return true;
            }
            for i in 0..t.len() {
                if !crosses && t[i] == '/' {
                    break;
                }
                if glob_here(rest, &t[i + 1..]) {
                    return true;
                }
            }
            false
        }
        '?' if !t.is_empty() && t[0] != '/' => glob_here(&p[1..], &t[1..]),
        c if !t.is_empty() && t[0] == c => glob_here(&p[1..], &t[1..]),
        _ => false,
    }
}

/// Run `cmd` to completion, killing it and everything it started if it outstays `timeout_ms`. `std`
/// has no timed wait, so this polls — cheaply, and only while a command is actually running.
///
/// Shared with [`crate::awaits`], whose checks are shell commands under a deadline for the same
/// reason `Bash` is: an unbounded one would hold whoever is waiting on it for ever.
///
/// # Both streams are drained while the command runs, not after
///
/// This is the whole reason the function is more than a poll loop. A pipe holds about 64 KiB; a
/// child that fills it blocks in `write` and never exits, so a reader that waits for the exit before
/// reading is waiting for something that cannot happen. Measured before this drained: `yes | head
/// -40000` — a tenth of a second of work, a megabyte of output — never finished, and came back as
/// "still running after 8000ms and was killed". Every chatty build and test suite is that command.
///
/// The deadlock also reached further than the caller. An await's check runs on the app's *single*
/// await worker, one at a time, so a check that printed a megabyte stalled every other pending wake
/// on the machine until its 20-second deadline expired.
///
/// So each stream gets a thread that reads until the pipe closes. They keep only the first
/// [`MAX_CAPTURE`] bytes and go on draining past that — the cap bounds this process's memory, and
/// continuing to read is what keeps the child unblocked. Each thread ends when the last writer on
/// its pipe does. That is the command and what it started, which a timeout kills as one tree; the
/// writer that can outlast them is a process the command had already orphaned, and [`collect`] does
/// not wait for it.
pub(crate) fn wait_with_timeout(
    mut cmd: Command,
    timeout_ms: u64,
) -> std::result::Result<std::process::Output, String> {
    use std::process::Stdio;

    let mut child = cmd
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .stdin(Stdio::null())
        .spawn()
        .map_err(|e| format!("couldn't start the shell: {e}"))?;

    // Taken before the wait, so the pipes are being emptied from the first byte the child writes.
    let stdout = child.stdout.take().map(drain);
    let stderr = child.stderr.take().map(drain);

    let deadline = std::time::Instant::now() + std::time::Duration::from_millis(timeout_ms);
    let outcome = loop {
        match child.try_wait() {
            Ok(Some(status)) => break Ok(status),
            Ok(None) if std::time::Instant::now() >= deadline => {
                kill_and_reap(&mut child);
                break Err(format!(
                    "the command was still running after {timeout_ms}ms and was killed — set \
                     `background` to let it run past this call, or raise timeout_ms"
                ));
            }
            Ok(None) => std::thread::sleep(std::time::Duration::from_millis(20)),
            Err(e) => {
                kill_and_reap(&mut child);
                break Err(format!("couldn't wait for the shell: {e}"));
            }
        }
    };

    // Collected with a grace period rather than joined, and that distinction is the difference
    // between a deadline that holds and one that can be walked straight past. A pipe stays open
    // while *any* writer holds it, and a command is free to leave one behind: `(sleep 45 &)` exits
    // in milliseconds having handed its stdout to an orphan. Joining there waits for the orphan —
    // measured at 45 seconds on a call whose timeout was 3. So once the child is gone the readers
    // get a moment to finish, and whatever they have is taken either way.
    let (stdout, stderr) = (collect(stdout), collect(stderr));

    outcome.map(|status| std::process::Output {
        status,
        stdout,
        stderr,
    })
}

/// Kill a command that is not going to finish, along with everything it started, and reap it.
///
/// The tree rather than the child, because the child is a shell and seldom the process that is
/// hung. A `Bash` script sets a trap and so never execs its command, and a pipeline, an `&&` chain
/// or a loop forks whatever the caller wrote. Killing the shell alone would leave the real command
/// running as an orphan, one more on every poll of an await whose check hangs, while the caller is
/// told it was killed.
///
/// By its parent links rather than through a process group of its own, because the command has to
/// stay in the group it was born into: for a tool call that group is the run's, and signalling it
/// is how a run is stopped.
fn kill_and_reap(child: &mut std::process::Child) {
    adi_osext::kill_tree(child.id());
    let _ = child.kill();
    let _ = child.wait();
}

/// How much of one stream is kept. Well above [`MAX_OUTPUT`], which is what actually reaches the
/// model — the gap is there so the truncation the model is told about happens in one place, on text
/// this has already read in full.
const MAX_CAPTURE: usize = 1 << 20;

/// How long a reader is given to finish once the child is gone. The pipe closes with the child in
/// every ordinary case, so this is the time a thread needs to notice — not a wait anybody plans on.
const DRAIN_GRACE: std::time::Duration = std::time::Duration::from_millis(200);

/// A stream being read on a thread of its own, and the buffer it is filling.
struct Drain {
    kept: std::sync::Arc<std::sync::Mutex<Vec<u8>>>,
    handle: std::thread::JoinHandle<()>,
}

/// Read `stream` to its end on a thread of its own, keeping the first [`MAX_CAPTURE`] bytes.
///
/// Reading *past* the cap is the point rather than an oversight: stopping early would leave the pipe
/// to fill and the child blocked in `write`, which is the deadlock this exists to prevent.
///
/// What is read lands in a shared buffer as it arrives rather than being returned at the end, so a
/// reader still blocked on a pipe an orphan is holding can be abandoned without losing the output it
/// already has.
fn drain(mut stream: impl std::io::Read + Send + 'static) -> Drain {
    let kept = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
    let writing = std::sync::Arc::clone(&kept);
    let handle = std::thread::spawn(move || {
        let mut buf = [0u8; 8192];
        loop {
            match stream.read(&mut buf) {
                Ok(0) | Err(_) => break,
                Ok(n) => {
                    // Held only long enough to append: the reader must never wait on whoever is
                    // reading the buffer, and the buffer's owner must never wait on the pipe.
                    if let Ok(mut kept) = writing.lock()
                        && kept.len() < MAX_CAPTURE
                    {
                        let room = MAX_CAPTURE - kept.len();
                        kept.extend_from_slice(&buf[..n.min(room)]);
                    }
                }
            }
        }
    });
    Drain { kept, handle }
}

/// What a reader has, once it has had [`DRAIN_GRACE`] to finish.
///
/// A thread still blocked after that is left to end on its own — it holds a bounded buffer and exits
/// the moment the last writer closes the pipe. Abandoning it is what keeps a stray orphan from
/// deciding how long this call takes.
fn collect(drain: Option<Drain>) -> Vec<u8> {
    let Some(drain) = drain else {
        return Vec::new();
    };
    let deadline = std::time::Instant::now() + DRAIN_GRACE;
    while !drain.handle.is_finished() && std::time::Instant::now() < deadline {
        std::thread::sleep(std::time::Duration::from_millis(1));
    }
    drain
        .kept
        .lock()
        .map(|kept| kept.clone())
        .unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::AgentRunFinished;
    use adi_events::Event;

    fn scratch(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("adi-tools-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("scratch dir");
        dir
    }

    /// A deadline no test here gets to.
    fn later() -> std::time::Instant {
        std::time::Instant::now() + std::time::Duration::from_secs(600)
    }

    /// A tool context whose await and session stores are both scratch, so registering a wake or a
    /// question in a test never reaches the real ones.
    fn ctx_in<'a>(cwd: &'a Path, tag: &str) -> Ctx<'a> {
        let root =
            std::env::temp_dir().join(format!("adi-tools-awaits-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        Ctx {
            cwd,
            shell: Shell::new(cwd, "conv-1"),
            agent: "watcher",
            conv: "conv-1",
            awaits: Awaits::with_config(adi_config::Config::with_root(root.join("await-store"))),
            sessions: SessionStore::new(root.join("sessions")),
            agent_dir: cwd,
            unattended: false,
            code: CodeTools::BOTH,
            mcp: Hub::default(),
            adi_reports: crate::feedback::EffectiveAdiReports::Auto,
            allow_escalations: false,
        }
    }

    /// A scratch store with one conversation already open in it.
    ///
    /// An ask is a row that cascades off its session's, so there is nowhere to file a question in a
    /// conversation nobody opened. The id is minted by the store rather than chosen, which is why
    /// this owns the pieces and hands out a borrowed [`Ctx`] instead of being one.
    struct Conversation {
        root: std::path::PathBuf,
        sessions: SessionStore,
        awaits: Awaits,
        conv: String,
    }

    impl Conversation {
        fn open(tag: &str) -> Self {
            let root =
                std::env::temp_dir().join(format!("adi-tools-ask-{tag}-{}", std::process::id()));
            let _ = std::fs::remove_dir_all(&root);
            let sessions = SessionStore::new(root.join("sessions"));
            let conv = sessions
                .create("watcher", crate::Backend::HarnessAdi, &root, "go")
                .expect("open a conversation")
                .id;
            Self {
                awaits: Awaits::with_config(adi_config::Config::with_root(root.join("awaits"))),
                sessions,
                conv,
                root,
            }
        }

        fn ctx(&self) -> Ctx<'_> {
            Ctx {
                cwd: &self.root,
                shell: Shell::new(&self.root, &self.conv),
                agent: "watcher",
                conv: &self.conv,
                awaits: self.awaits.clone(),
                sessions: self.sessions.clone(),
                agent_dir: &self.root,
                unattended: false,
                code: CodeTools::BOTH,
                mcp: Hub::default(),
                adi_reports: crate::feedback::EffectiveAdiReports::Auto,
                allow_escalations: false,
            }
        }
    }

    impl Drop for Conversation {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.root);
        }
    }

    fn question(text: &str) -> Value {
        json!({
            "header": "Choice",
            "question": text,
            "options": [{ "label": "yes", "description": "do it" }, "no"],
        })
    }

    #[test]
    fn a_bare_pattern_matches_the_file_name_at_any_depth() {
        assert!(glob_match("*.rs", "src/deep/lib.rs"));
        assert!(glob_match("**/*.rs", "src/deep/lib.rs"));
        assert!(glob_match("src/**/*.rs", "src/deep/lib.rs"));
        assert!(glob_match("**/lib.rs", "lib.rs"));
        assert!(!glob_match("src/*.rs", "src/deep/lib.rs"));
        assert!(!glob_match("*.toml", "src/lib.rs"));
    }

    #[test]
    fn edit_refuses_an_ambiguous_match_and_says_how_many() {
        let dir = scratch("edit");
        let file = dir.join("f.txt");
        std::fs::write(&file, "a\na\n").expect("write");
        let input = json!({"path": "f.txt", "old_string": "a", "new_string": "b"});
        let err = edit(&input, &dir).expect_err("ambiguous edit must fail");
        assert!(err.contains("appears 2 times"), "{err}");

        let all =
            json!({"path": "f.txt", "old_string": "a", "new_string": "b", "replace_all": true});
        edit(&all, &dir).expect("replace_all");
        assert_eq!(std::fs::read_to_string(&file).expect("read"), "b\nb\n");
    }

    #[test]
    fn a_missing_old_string_tells_the_model_what_to_do_about_it() {
        let dir = scratch("edit-missing");
        std::fs::write(dir.join("f.txt"), "hello\n").expect("write");
        let input = json!({"path": "f.txt", "old_string": "nope", "new_string": "x"});
        let err = edit(&input, &dir).expect_err("missing text must fail");
        assert!(err.contains("read the file"), "{err}");
    }

    #[test]
    fn read_resolves_a_relative_path_against_the_runs_own_directory() {
        let dir = scratch("read");
        std::fs::write(dir.join("f.txt"), "one\ntwo\nthree\n").expect("write");
        let all = read(&json!({"path": "f.txt"}), &dir).expect("read");
        assert_eq!(all, "one\ntwo\nthree");
        let windowed =
            read(&json!({"path": "f.txt", "offset": 2, "limit": 1}), &dir).expect("read");
        assert_eq!(windowed, "two");
    }

    /// A background call is two things in one act: the job starts, and the wake that will report it
    /// is registered. Registering separately was the alternative, and it would mean a model that
    /// forgot the second call had started work nothing would ever tell it about.
    #[cfg(unix)]
    #[test]
    fn a_background_command_starts_a_job_and_registers_the_wake_in_one_call() {
        let dir = scratch("bash-bg");
        let ctx = ctx_in(&dir, "bash-bg");

        let said = bash(
            &json!({ "command": "echo from-the-job", "background": true }),
            &ctx,
        )
        .expect("a job starts");
        assert!(said.contains("in the background"), "{said}");
        assert!(said.contains("job-"), "the model is told the id: {said}");
        assert!(said.contains(".log"), "and where the output goes: {said}");
        assert!(said.contains("woken"), "{said}");

        let pending = ctx.awaits.for_conversation("watcher", "conv-1");
        assert_eq!(pending.len(), 1, "exactly one wake: {pending:?}");
        let wake = &pending[0];
        assert!(
            wake.check.as_deref().is_some_and(|c| c.contains("job-")),
            "the wake watches this job: {wake:?}"
        );
        assert!(
            wake.note.contains("echo from-the-job"),
            "and reminds the run what it started: {wake:?}"
        );
        assert_eq!(wake.every, Some(jobs::LOOK_EVERY_SECONDS));

        let _ = std::fs::remove_dir_all(&dir);
    }

    /// The code tools are switches on the agent, and one that is off is not there: not in what the
    /// model is declared, and answered like any name it was never given if it is called anyway —
    /// with the list of what the agent does have, which does not mention it either.
    #[cfg(unix)]
    #[test]
    fn a_code_tool_exists_only_for_an_agent_that_switched_it_on() {
        let names = |code: CodeTools| -> Vec<String> {
            declarations(code)
                .into_iter()
                .map(|tool| tool.name)
                .collect()
        };
        let neither = names(CodeTools::default());
        assert!(neither.contains(&"Bash".to_string()), "{neither:?}");
        assert!(
            !neither
                .iter()
                .any(|name| name == "PyCode" || name == "TsCode"),
            "{neither:?}"
        );
        let python = names(CodeTools {
            python: true,
            ..CodeTools::default()
        });
        assert!(
            python.contains(&"PyCode".to_string()) && !python.contains(&"TsCode".to_string()),
            "{python:?}"
        );
        let both = names(CodeTools::BOTH);
        assert!(
            both.contains(&"PyCode".to_string()) && both.contains(&"TsCode".to_string()),
            "{both:?}"
        );

        let dir = scratch("code-off");
        let mut ctx = ctx_in(&dir, "code-off");
        ctx.code = CodeTools {
            typescript: true,
            ..CodeTools::default()
        };
        let refused =
            execute("PyCode", &json!({ "code": "1" }), &ctx).expect_err("it has no PyCode");
        assert!(refused.starts_with("no tool named PyCode"), "{refused}");
        assert!(
            refused.contains("TsCode"),
            "what it does have is named: {refused}"
        );
        assert!(
            !refused.contains("PyCode,"),
            "and what it does not is not: {refused}"
        );
        assert!(
            !dir.join("conv-1.py-kernel").exists(),
            "nothing was started for a tool the agent does not have"
        );

        let allowed = execute("TsCode", &json!({ "code": "1 + 1;" }), &ctx).expect("it has TsCode");
        assert_eq!(allowed, "2");
        crate::backends::interpreter::Interpreter::new(
            Language::TypeScript,
            ctx.agent_dir,
            ctx.conv,
        )
        .stop();
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A `TsCode` call as the model meets it: the last expression comes back, a thrown error is a
    /// failed result naming the line, the next call still has what the first declared — and a
    /// deadline says which of the two things a deadline can mean here happened.
    #[cfg(unix)]
    #[test]
    fn tscode_keeps_what_it_declared_fails_the_call_that_throws_and_reports_a_deadline() {
        let dir = scratch("tscode");
        std::fs::create_dir_all(dir.join("workspaces")).expect("mkdir");
        let ctx = ctx_in(&dir, "tscode");
        let typescript = crate::backends::interpreter::Interpreter::new(
            Language::TypeScript,
            ctx.agent_dir,
            ctx.conv,
        );

        let quiet = execute(
            "TsCode",
            &json!({ "code": "const rows: number[] = [1, 2, 3];" }),
            &ctx,
        )
        .expect("run");
        assert_eq!(quiet, "(no output)");
        let shown = execute(
            "TsCode",
            &json!({ "code": "rows.reduce((a, b) => a + b, 0);" }),
            &ctx,
        )
        .expect("run");
        assert_eq!(shown, "6");

        let thrown = execute(
            "TsCode",
            &json!({ "code": "console.log('so far');\n(rows as any).nope.x;" }),
            &ctx,
        )
        .expect_err("an exception fails the call");
        assert!(thrown.starts_with("so far\n"), "{thrown}");
        assert!(thrown.contains("TypeError"), "{thrown}");
        assert!(thrown.contains("at <cell 3>: rows.nope.x;"), "{thrown}");

        let moved = execute(
            "TsCode",
            &json!({ "code": "process.chdir('workspaces');" }),
            &ctx,
        )
        .expect("run");
        assert!(moved.contains("the shell is now in"), "{moved}");
        let after = bash(&json!({ "command": "basename \"$(pwd -P)\"" }), &ctx).expect("run");
        assert!(
            after.starts_with("workspaces"),
            "Bash stands where TypeScript moved: {after}"
        );

        let late = execute(
            "TsCode",
            &json!({ "code": "await sh('sleep 60');", "timeout_ms": 300 }),
            &ctx,
        )
        .expect_err("a timeout fails the call");
        assert!(late.contains("still running after 300ms"), "{late}");
        assert!(
            late.contains("the command it was waiting on was stopped"),
            "{late}"
        );
        assert!(late.contains("variables are intact"), "{late}");
        assert_eq!(
            execute("TsCode", &json!({ "code": "rows.length;" }), &ctx).expect("run"),
            "3"
        );

        typescript.stop();
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A background `TsCode` is a job like any other, and its wake quotes the code.
    #[cfg(unix)]
    #[test]
    fn a_background_tscode_starts_a_job_and_the_wake_quotes_the_code() {
        let dir = scratch("tscode-bg");
        let ctx = ctx_in(&dir, "tscode-bg");

        let said = execute(
            "TsCode",
            &json!({ "code": "console.log('from the job');", "background": true }),
            &ctx,
        )
        .expect("a job starts");
        assert!(said.contains("in the background"), "{said}");

        let pending = ctx.awaits.for_conversation("watcher", "conv-1");
        assert_eq!(pending.len(), 1, "exactly one wake: {pending:?}");
        assert!(
            pending[0]
                .note
                .contains("this TypeScript in the background"),
            "{:?}",
            pending[0]
        );
        assert!(
            pending[0].note.contains("console.log('from the job');"),
            "{:?}",
            pending[0]
        );

        let log = said
            .lines()
            .find_map(|line| line.trim().strip_prefix("log: "))
            .expect("the log path is in the reply");
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(20);
        while !std::fs::read_to_string(log).is_ok_and(|text| text.contains("from the job"))
            && std::time::Instant::now() < deadline
        {
            std::thread::sleep(std::time::Duration::from_millis(50));
        }
        assert_eq!(
            std::fs::read_to_string(log).expect("log").trim(),
            "from the job"
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A `PyCode` call as the model meets it: what was printed comes back, an escaped exception is
    /// a *failed* result with its traceback, and the next call still has the first one's variables.
    #[cfg(unix)]
    #[test]
    fn pycode_keeps_its_variables_and_fails_the_call_that_raises() {
        let dir = scratch("pycode");
        let ctx = ctx_in(&dir, "pycode");
        let python = crate::backends::interpreter::Interpreter::new(
            Language::Python,
            ctx.agent_dir,
            ctx.conv,
        );

        let quiet = execute("PyCode", &json!({ "code": "rows = [1, 2, 3]" }), &ctx).expect("run");
        assert_eq!(quiet, "(no output)");

        let shown = execute("PyCode", &json!({ "code": "sum(rows)" }), &ctx).expect("run");
        assert_eq!(
            shown, "6",
            "the variable survived, and the expression is echoed"
        );

        let raised = execute(
            "PyCode",
            &json!({ "code": "print('so far')\nrows[9]" }),
            &ctx,
        )
        .expect_err("an exception fails the call");
        assert!(raised.starts_with("so far\n"), "{raised}");
        assert!(raised.contains("IndexError"), "{raised}");

        let after = execute("PyCode", &json!({ "code": "len(rows)" }), &ctx).expect("run");
        assert_eq!(after, "3", "the exception cost the interpreter nothing");

        python.stop();
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// The directory is the conversation's, not the tool's: Python moving it is reported the way a
    /// `cd` is, and `Bash` is standing there afterwards.
    #[cfg(unix)]
    #[test]
    fn pycode_moves_the_same_shell_bash_uses_and_says_so() {
        let dir = scratch("pycode-cd");
        std::fs::create_dir_all(dir.join("workspaces")).expect("mkdir");
        let inner = std::fs::canonicalize(dir.join("workspaces")).expect("canonicalize");
        let inner = inner.to_str().expect("utf8");
        let ctx = ctx_in(&dir, "pycode-cd");
        let python = crate::backends::interpreter::Interpreter::new(
            Language::Python,
            ctx.agent_dir,
            ctx.conv,
        );

        let stayed = execute("PyCode", &json!({ "code": "1" }), &ctx).expect("run");
        assert!(!stayed.contains("the shell is now in"), "{stayed}");

        let moved =
            execute("PyCode", &json!({ "code": "os.chdir('workspaces')" }), &ctx).expect("run");
        assert!(moved.contains("the shell is now in"), "{moved}");
        assert!(moved.contains(inner), "{moved}");

        let after = bash(&json!({ "command": "pwd -P" }), &ctx).expect("run");
        assert!(after.contains(inner), "{after}");

        python.stop();
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A deadline is a failed call that says what survived it — which is everything but the cell.
    #[cfg(unix)]
    #[test]
    fn pycode_past_its_deadline_says_the_variables_are_intact() {
        let dir = scratch("pycode-deadline");
        let ctx = ctx_in(&dir, "pycode-deadline");
        let python = crate::backends::interpreter::Interpreter::new(
            Language::Python,
            ctx.agent_dir,
            ctx.conv,
        );

        let said = execute(
            "PyCode",
            &json!({ "code": "import time\ntime.sleep(60)", "timeout_ms": 300 }),
            &ctx,
        )
        .expect_err("a timeout fails the call");
        assert!(said.contains("still running after 300ms"), "{said}");
        assert!(said.contains("variables are intact"), "{said}");
        assert!(
            said.contains("background"),
            "and what to do instead: {said}"
        );

        python.stop();
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A background cell is a job like any other: started and watched in one act, and the wake
    /// reminds the run of the *code* it wrote rather than of the wrapper that runs it.
    #[cfg(unix)]
    #[test]
    fn a_background_pycode_starts_a_job_and_the_wake_quotes_the_code() {
        let dir = scratch("pycode-bg");
        let ctx = ctx_in(&dir, "pycode-bg");

        let said = execute(
            "PyCode",
            &json!({ "code": "print('from the job')", "background": true }),
            &ctx,
        )
        .expect("a job starts");
        assert!(said.contains("in the background"), "{said}");
        assert!(said.contains("job-"), "{said}");

        let pending = ctx.awaits.for_conversation("watcher", "conv-1");
        assert_eq!(pending.len(), 1, "exactly one wake: {pending:?}");
        assert!(
            pending[0].note.contains("print('from the job')"),
            "{:?}",
            pending[0]
        );
        assert!(
            !pending[0].note.contains("pycode.py"),
            "the wrapper is not what the model started: {:?}",
            pending[0]
        );

        // The job really ran the cell: its log ends up holding what the code printed AND the
        // await's check reports the real exit 0 status rather than "killed" (ADI-47).
        let log = said
            .lines()
            .find_map(|line| line.trim().strip_prefix("log: "))
            .expect("the log path is in the reply");
        let check_cmd = pending[0].check.as_deref().expect("job await has a check");
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(20);
        let mut wake_out = String::new();
        while std::time::Instant::now() < deadline {
            let out = std::process::Command::new("sh")
                .arg("-c")
                .arg(check_cmd)
                .output()
                .expect("run check");
            if out.status.success() {
                wake_out = String::from_utf8_lossy(&out.stdout).into_owned();
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(50));
        }
        assert!(
            wake_out.contains("finished — exit 0"),
            "expected clean exit 0 wake, got: {wake_out}"
        );
        assert!(!wake_out.contains("killed"), "{wake_out}");
        assert_eq!(
            std::fs::read_to_string(log).expect("log").trim(),
            "from the job"
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    /// `timeout_ms` is the foreground contract and says nothing about a job — a background call
    /// returns at once whatever it was given, rather than being killed by a deadline it outlives.
    #[cfg(unix)]
    #[test]
    fn a_background_command_is_not_bound_by_the_foreground_timeout() {
        let dir = scratch("bash-bg-timeout");
        let ctx = ctx_in(&dir, "bash-bg-timeout");
        let said = bash(
            &json!({ "command": "sleep 30", "background": true, "timeout_ms": 200 }),
            &ctx,
        )
        .expect("a job starts");
        assert!(said.contains("in the background"), "{said}");
        assert!(!said.contains("still running"), "not a timeout: {said}");

        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A pipe holds about 64 KiB. A reader that waits for the child to exit before emptying it is
    /// waiting for a child that is blocked in `write` — so a chatty command used to run its whole
    /// timeout and come back killed. The timeout here is generous and the assertion is on the clock:
    /// this passes in well under a second and only fails by taking all ten.
    #[cfg(unix)]
    #[test]
    fn a_command_that_outtalks_the_pipe_buffer_still_finishes() {
        let mut cmd = Command::new("sh");
        cmd.arg("-c").arg("yes abcdefghijklmnop | head -60000");

        let began = std::time::Instant::now();
        let out = wait_with_timeout(cmd, 10_000).expect("a loud command is not a hung one");
        assert!(out.status.success());
        assert!(
            out.stdout.len() > 256 * 1024,
            "the whole stream is read, not one buffer's worth: {}",
            out.stdout.len()
        );
        assert!(
            began.elapsed() < std::time::Duration::from_secs(5),
            "it finished on its own rather than on the deadline: {:?}",
            began.elapsed()
        );
    }

    /// The deadline has to survive a command that leaves a writer behind. `(sleep &)` exits at once
    /// but hands its stdout to an orphan, and a pipe stays open while *any* writer holds it — so
    /// reading to the end here means reading until the orphan is done, whatever the timeout said.
    #[cfg(unix)]
    #[test]
    fn an_orphan_holding_the_pipe_does_not_decide_how_long_the_call_takes() {
        let mut cmd = Command::new("sh");
        cmd.arg("-c").arg("(sleep 30 &) ; echo parent-done");

        let began = std::time::Instant::now();
        let out = wait_with_timeout(cmd, 60_000).expect("the command itself succeeded");
        assert!(
            began.elapsed() < std::time::Duration::from_secs(5),
            "the call returns with its child, not with the orphan: {:?}",
            began.elapsed()
        );
        assert!(
            String::from_utf8_lossy(&out.stdout).contains("parent-done"),
            "{:?}",
            String::from_utf8_lossy(&out.stdout)
        );
    }

    /// The shell a timeout kills is rarely the process that is hung: anything but a single exec'd
    /// command has been forked, and killing the shell alone leaves that process running with nobody
    /// waiting on it, while the caller is told the command was killed.
    ///
    /// The deadline has to fall after the shell has forked, and how soon that is belongs to the
    /// machine rather than to this test. So the timeout starts short and doubles until the pid file
    /// proves the sleeper existed when it fired.
    #[cfg(unix)]
    #[test]
    fn a_timeout_kills_what_the_shell_forked_and_not_only_the_shell() {
        let dir = scratch("timeout-tree");
        let pidfile = dir.join("sleeper.pid");

        let mut timeout_ms = 250;
        let sleeper = loop {
            let mut cmd = Command::new("sh");
            cmd.arg("-c")
                .arg("sleep 60 & echo $! > \"$PIDFILE\"; wait")
                .env("PIDFILE", &pidfile);
            let err = wait_with_timeout(cmd, timeout_ms).expect_err("nothing here exits in time");
            assert!(err.contains("still running"), "{err}");

            let recorded = std::fs::read_to_string(&pidfile)
                .ok()
                .and_then(|pid| pid.trim().parse::<u32>().ok());
            if let Some(pid) = recorded {
                break pid;
            }
            timeout_ms *= 2;
            assert!(timeout_ms <= 8_000, "the shell never got as far as forking");
        };

        // Signalled is not yet gone: the kernel still has to deliver it, and pid 1 to reap what it
        // inherited. Ten seconds is far short of the sixty the sleeper would otherwise have left.
        let gone_by = std::time::Instant::now() + std::time::Duration::from_secs(10);
        while adi_osext::pid_alive(sleeper) && std::time::Instant::now() < gone_by {
            std::thread::sleep(std::time::Duration::from_millis(10));
        }
        assert!(
            !adi_osext::pid_alive(sleeper),
            "the sleeper outlived the shell that was killed for it"
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_nonzero_exit_comes_back_as_a_result_not_an_error() {
        let dir = scratch("bash");
        let out = bash(
            &json!({"command": "echo out; exit 3"}),
            &ctx_in(&dir, "bash"),
        )
        .expect("nonzero is a result");
        assert!(out.contains("exit 3"), "{out}");
        assert!(out.contains("out"), "{out}");
    }

    #[test]
    fn a_command_that_never_finishes_is_killed_and_says_so() {
        let dir = scratch("bash-timeout");
        let err = bash(
            &json!({"command": "sleep 5", "timeout_ms": 200}),
            &ctx_in(&dir, "bash"),
        )
        .expect_err("a hung command must fail");
        assert!(err.contains("still running"), "{err}");
    }

    /// What the model is told about a `cd`: the shell moved, the file tools did not. Reported only
    /// when it happens, so an ordinary command's output stays the whole of the answer.
    #[test]
    #[cfg(unix)]
    fn a_command_that_moves_the_shell_says_where_it_left_it() {
        let dir = scratch("bash-cd");
        std::fs::create_dir_all(dir.join("workspaces")).expect("mkdir");
        let inner = std::fs::canonicalize(dir.join("workspaces")).expect("canonicalize");
        let inner = inner.to_str().expect("utf8");
        let stayed = bash(&json!({"command": "echo here"}), &ctx_in(&dir, "bash")).expect("run");
        assert!(!stayed.contains("the shell is now in"), "{stayed}");

        let moved = bash(&json!({"command": "cd workspaces"}), &ctx_in(&dir, "bash")).expect("run");
        assert!(moved.contains(inner), "the move is reported: {moved}");
        let after = bash(&json!({"command": "pwd -P"}), &ctx_in(&dir, "bash")).expect("run");
        assert!(after.contains(inner), "{after}");

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn grep_reports_path_and_line_and_honours_its_glob() {
        let dir = scratch("grep");
        std::fs::write(dir.join("a.rs"), "fn wanted() {}\n").expect("write");
        std::fs::write(dir.join("b.txt"), "wanted\n").expect("write");
        let hits =
            grep(&json!({"pattern": "wanted", "glob": "*.rs"}), &dir, later()).expect("grep");
        assert!(hits.contains("a.rs:1:"), "{hits}");
        assert!(!hits.contains("b.txt"), "{hits}");
    }

    /// A search that was stopped has not looked everywhere, so it may not say that nothing is
    /// there — a model takes that for an answer. Whether it was walking a tree or inside a file.
    #[test]
    fn a_search_out_of_time_says_so_and_not_that_nothing_matched() {
        let dir = scratch("search-late");
        std::fs::write(dir.join("a.txt"), "wanted\n").expect("write");
        let over = std::time::Instant::now();
        for said in [
            glob(&json!({"pattern": "*.txt"}), &dir, over),
            grep(&json!({"pattern": "wanted"}), &dir, over),
            grep(&json!({"pattern": "wanted", "path": "a.txt"}), &dir, over),
        ] {
            let said = said.expect("an answer, not a failure");
            assert!(said.contains("ran out of time"), "{said}");
            assert!(said.contains("more specific `path`"), "{said}");
            assert!(!said.contains("no matches"), "{said}");
            assert!(!said.contains("no files match"), "{said}");
        }

        let _ = std::fs::remove_dir_all(&dir);
    }

    /// The door a cell calls its tools through stays open until every call has ended, so a search
    /// with a clock of its own would hold a cell that was stopped long before.
    #[cfg(unix)]
    #[test]
    fn a_search_called_from_code_is_given_the_cells_own_deadline() {
        let dir = scratch("search-cell");
        std::fs::write(dir.join("a.txt"), "wanted\n").expect("write");
        let ctx = only_in(&dir, "search-cell", CodeTools::ONLY_PYTHON, Hub::default());
        for (name, input) in [
            ("Glob", json!({"pattern": "*.txt"})),
            ("Grep", json!({"pattern": "wanted"})),
        ] {
            let over = execute_inner(name, &input, &ctx, std::time::Instant::now());
            let over = over.expect("an answer, not a failure");
            assert!(over.contains("ran out of time"), "{name}: {over}");

            let whole = execute_inner(name, &input, &ctx, later()).expect("an answer");
            assert!(whole.contains("a.txt"), "{name}: {whole}");
            assert!(!whole.contains("ran out of time"), "{name}: {whole}");
        }

        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Everything past a full answer would be read for nothing, so the search ends there — and has
    /// to say so, or what it never reached reads as having no match.
    #[test]
    fn grep_ends_once_its_answer_is_full_and_says_so() {
        let dir = scratch("grep-full");
        std::fs::write(dir.join("a.log"), "wanted\n".repeat(MAX_OUTPUT / 10)).expect("write");
        std::fs::write(dir.join("b.log"), "wanted\n").expect("write");
        let said = grep(&json!({"pattern": "wanted"}), &dir, later()).expect("grep");
        assert!(said.contains("a.log:1: wanted"), "{said:.200}");
        assert!(!said.contains("b.log"), "{said:.200}");
        let (_, end) = said.split_at(said.len() - 300);
        assert!(end.contains("the search ended there"), "{end}");

        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A link to a directory can lead back up the tree it stands in, which the file system lets a
    /// walk go round some thirty times. Any other link is a file by its name, whether or not there
    /// is something behind it, and a root that is itself a link is what the search was asked for.
    #[cfg(unix)]
    #[test]
    fn a_search_enters_only_the_real_directories_below_its_root() {
        use std::os::unix::fs::symlink;

        let dir = scratch("search-links");
        let tree = dir.join("tree");
        std::fs::create_dir_all(tree.join("target.noindex")).expect("mkdir");
        std::fs::write(tree.join("a.txt"), "wanted\n").expect("write");
        std::fs::write(tree.join("target.noindex/built.txt"), "wanted\n").expect("write");
        symlink("target.noindex", tree.join("target")).expect("link");
        symlink(".", tree.join("loop")).expect("link");
        symlink("a.txt", tree.join("to-a.txt")).expect("link");
        symlink("gone", tree.join("to-gone.txt")).expect("link");
        symlink("tree", dir.join("root")).expect("link");

        let listed = glob(&json!({"pattern": "*.txt", "path": "root"}), &dir, later());
        let listed = listed.expect("glob");
        let mut names: Vec<&str> = listed
            .lines()
            .map(|path| path.rsplit_once("/root/").expect("under the root").1)
            .collect();
        names.sort_unstable();
        assert_eq!(names, ["a.txt", "to-a.txt", "to-gone.txt"]);

        let found = grep(&json!({"pattern": "wanted", "path": "root"}), &dir, later());
        assert_eq!(found.expect("grep").lines().count(), 2);

        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Opening a FIFO waits for somebody to write to it, and a search waiting in there never looks
    /// at its deadline again. On a thread, so that a search which does fails this test instead of
    /// holding it. `Glob` opens nothing, so to it a FIFO is a name like any other.
    #[cfg(unix)]
    #[test]
    fn grep_never_opens_what_would_block_it() {
        let dir = scratch("search-fifo");
        std::fs::write(dir.join("a.txt"), "wanted\n").expect("write");
        let made = Command::new("mkfifo").arg(dir.join("b.pipe")).status();
        assert!(made.expect("mkfifo").success());
        std::os::unix::fs::symlink("b.pipe", dir.join("to-b.pipe")).expect("link");

        let (answer, answered) = std::sync::mpsc::channel();
        let root = dir.clone();
        std::thread::spawn(move || {
            answer.send(grep(&json!({"pattern": "wanted"}), &root, later()))
        });
        let said = answered
            .recv_timeout(std::time::Duration::from_secs(20))
            .expect("the search is stuck opening the FIFO")
            .expect("grep");
        assert!(said.contains("a.txt:1: wanted"), "{said}");
        let listed = glob(&json!({"pattern": "*.pipe"}), &dir, later()).expect("glob");
        assert_eq!(listed.lines().count(), 2, "{listed}");

        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A file is searched for as long as it is text. One that does not start as UTF-8 is not, one
    /// that stops being it is left there, and one that only has a NUL in it still is. A line's
    /// ending is not part of the line.
    #[test]
    fn grep_reads_a_file_line_by_line_for_as_long_as_it_is_text() {
        let dir = scratch("grep-text");
        let late = ["wanted\n", &"-\n".repeat(SNIFF)].concat();
        for (name, bytes) in [
            ("a-crlf", &b"wanted\r\n\r\nwanted"[..]),
            ("b-binary", b"wanted\n\xca\xfe\0\nwanted\n"),
            ("c-late", &[late.as_bytes(), b"\xca\xfe\nwanted\n"].concat()),
            ("d-nul", b"a quoted \0\nwanted\n"),
        ] {
            std::fs::write(dir.join(name), bytes).expect("write");
        }
        let said = grep(&json!({"pattern": "^wanted$"}), &dir, later()).expect("grep");
        let found: Vec<&str> = said
            .lines()
            .map(|line| {
                line.rsplit(std::path::MAIN_SEPARATOR)
                    .next()
                    .unwrap_or(line)
            })
            .collect();
        assert_eq!(
            found,
            [
                "a-crlf:1: wanted",
                "a-crlf:3: wanted",
                "c-late:1: wanted",
                "d-nul:2: wanted"
            ]
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    /// One line can be a whole file of any size, so it is held and matched a piece at a time. The
    /// cut costs nothing: not the number of the lines after it, nor the character it falls in.
    #[test]
    fn grep_matches_a_line_too_long_to_hold_piece_by_piece() {
        let dir = scratch("grep-long-line");
        let held = usize::try_from(MAX_LINE).expect("a small constant");
        let text = format!("{}\u{e9} wanted\nwanted\n", "x".repeat(held - 1));
        std::fs::write(dir.join("one-line.json"), text).expect("write");
        let said = grep(&json!({"pattern": "wanted"}), &dir, later()).expect("grep");
        assert!(
            said.contains("one-line.json:1: \u{e9} wanted\n"),
            "{said:.200}"
        );
        assert!(said.contains("one-line.json:2: wanted\n"), "{said:.200}");

        let _ = std::fs::remove_dir_all(&dir);
    }

    /// `Read` holds a whole file to return a window of it, so one it could not hold is refused —
    /// before a byte of it is read, and with the command that does not need to.
    #[test]
    fn read_refuses_a_file_too_large_to_hold_and_names_another_way() {
        let dir = scratch("read-huge");
        // Sparse: it has the length of a huge file and takes up none of the disk.
        let huge = std::fs::File::create(dir.join("global.db")).expect("create");
        huge.set_len(MAX_READ + 1).expect("set the length");
        let window = json!({"path": "global.db", "offset": 5, "limit": 2});
        let said = read(&window, &dir).expect_err("refused");
        assert!(said.contains("global.db"), "{said}");
        assert!(said.contains("sed -n"), "{said}");

        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A FIFO can only be opened with somebody at its other end, whichever end that is, so the
    /// tools that take one file do not try. On a thread, for the reason the search above is.
    #[cfg(unix)]
    #[test]
    fn a_file_tool_never_opens_what_would_block_it() {
        let dir = scratch("file-fifo");
        let made = Command::new("mkfifo").arg(dir.join("a.pipe")).status();
        assert!(made.expect("mkfifo").success());
        std::os::unix::fs::symlink("a.pipe", dir.join("to-a.pipe")).expect("link");

        for path in ["a.pipe", "to-a.pipe"] {
            let input = json!({
                "path": path, "content": "x", "old_string": "x", "new_string": "y",
            });
            for (name, tool) in [
                ("Read", read as fn(&Value, &Path) -> _),
                ("Edit", edit),
                ("Write", write),
            ] {
                let (answer, answered) = std::sync::mpsc::channel();
                let (input, dir) = (input.clone(), dir.clone());
                std::thread::spawn(move || answer.send(tool(&input, &dir)));
                let said = answered
                    .recv_timeout(std::time::Duration::from_secs(20))
                    .unwrap_or_else(|_| panic!("{name} is stuck opening {path}"))
                    .expect_err("refused");
                assert!(said.contains("not a regular file"), "{name} {path}: {said}");
                assert!(said.contains(path), "{name} {path}: {said}");
            }
        }

        // What a directory is answered with is unchanged: the system says it best.
        let said = read(&json!({"path": "."}), &dir).expect_err("a directory");
        assert!(said.contains("couldn't read"), "{said}");

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn an_unknown_tool_names_the_ones_that_exist() {
        let ctx = ctx_in(Path::new("."), "unknown-tool");
        let err = execute("Frobnicate", &json!({}), &ctx).expect_err("unknown tool");
        assert!(err.contains("Read"), "{err}");
        assert!(
            err.contains("Await"),
            "the wake tool is advertised too: {err}"
        );
        assert!(err.contains("Ask"), "and so is the question tool: {err}");
    }

    /// The wake tool's arguments reach the store, and a request that can never fire comes back as a
    /// failed tool result the model can read and correct — not as a failure of the turn.
    #[test]
    fn await_registers_what_the_model_asked_for_and_explains_a_bad_request() {
        let dir = scratch("await");
        let ctx = ctx_in(&dir, "await");
        let ok = await_wake(
            &json!({ "note": "check the deploy", "events": ["adi.tasks.*"], "check": "true" }),
            &ctx,
        )
        .expect("register");
        assert!(ok.contains("adi.tasks.*"), "{ok}");
        assert!(ok.contains("if the check passes"), "{ok}");

        let err = await_wake(&json!({ "note": "waiting" }), &ctx).expect_err("must be refused");
        assert!(err.contains("something to wake on"), "{err}");
        let err = await_wake(&json!({ "events": ["adi.tasks.*"] }), &ctx).expect_err("no note");
        assert!(err.contains("`note`"), "{err}");

        let pending = ctx.awaits.for_conversation("watcher", "conv-1");
        assert_eq!(pending.len(), 1);
        assert_eq!(pending[0].note, "check the deploy");
        assert_eq!(pending[0].cwd, dir.display().to_string());

        let _ = std::fs::remove_dir_all(&dir);
    }

    /// ADI-MONO-129 (3): `background` already arranged a wake for a job's own ending — a hand-written
    /// check still naming that job after it has exited is refused, with the log path to read instead.
    #[cfg(unix)]
    #[test]
    fn await_refuses_a_check_still_watching_a_job_that_has_already_exited() {
        let dir = scratch("await-dead-job");
        let ctx = ctx_in(&dir, "await-dead-job");

        let job = jobs::start(ctx.agent_dir, ctx.conv, &ctx.shell, &dir, "exit 0").expect("start");
        for _ in 0..100 {
            if job.exit.exists() {
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(20));
        }
        assert!(job.exit.exists(), "the job settles");

        let err = await_wake(
            &json!({
                "note": "watching it myself",
                "every_seconds": 60,
                "check": format!("tail -c 100 {}", job.log.display()),
            }),
            &ctx,
        )
        .expect_err("refused — the job already has its own wake");
        assert!(err.contains(&job.id), "{err}");
        assert!(err.contains("already exited"), "{err}");

        // A live job is a different matter: it has not reported anything yet, so there is nothing
        // redundant about asking after it.
        let running =
            jobs::start(ctx.agent_dir, ctx.conv, &ctx.shell, &dir, "sleep 30").expect("start");
        await_wake(
            &json!({
                "note": "watching it myself",
                "every_seconds": 60,
                "check": format!("tail -c 100 {}", running.log.display()),
            }),
            &ctx,
        )
        .expect("a running job's own check is not refused");
        let _ = Command::new("kill")
            .arg("-9")
            .arg(running.pid.to_string())
            .status();

        let _ = std::fs::remove_dir_all(&dir);
    }

    /// The two verbs that act on a wake the run already holds — including one an action registered
    /// for it. A wake it cannot drop is a slot it cannot get back; a wake it cannot change is one it
    /// has to drop and re-register, leaving a gap the thing it is waiting on can finish inside.
    #[test]
    fn await_drops_and_changes_the_wakes_this_conversation_holds() {
        let dir = scratch("await-verbs");
        let ctx = ctx_in(&dir, "await-verbs");
        let registered = await_wake(
            &json!({
                "note": "the run you started ended",
                "events": [AgentRunFinished::NAME],
                "when": { "run_id": "r-42" },
            }),
            &ctx,
        )
        .expect("register");
        assert!(
            registered.contains("run_id=r-42"),
            "the filter is in what it reads: {registered}"
        );

        let id = ctx.awaits.for_conversation("watcher", "conv-1")[0]
            .id
            .clone();

        let changed = await_wake(
            &json!({ "update": id, "note": "why I am waiting", "expires_in_seconds": 600 }),
            &ctx,
        )
        .expect("update");
        assert!(changed.contains(&id), "the id survives a change: {changed}");
        let pending = ctx.awaits.for_conversation("watcher", "conv-1");
        assert_eq!(pending.len(), 1, "changed in place, not registered again");
        assert_eq!(pending[0].note, "why I am waiting");
        assert_eq!(pending[0].events, vec![AgentRunFinished::NAME.to_string()]);
        assert!(
            pending[0].expiry_wakes,
            "a deadline it named is one it hears about"
        );

        let dropped = await_wake(&json!({ "ignore": [&id] }), &ctx).expect("ignore");
        assert!(dropped.contains("dropped"), "{dropped}");
        assert!(dropped.contains("0 await(s) still pending"), "{dropped}");
        assert!(ctx.awaits.for_conversation("watcher", "conv-1").is_empty());

        let _ = std::fs::remove_dir_all(&dir);
    }

    /// An id the conversation does not hold is a failed tool result naming the ones it does — a
    /// model reaching for the wrong id is usually holding one that has already fired.
    #[test]
    fn await_answers_an_unknown_id_with_what_is_actually_pending() {
        let dir = scratch("await-unknown");
        let ctx = ctx_in(&dir, "await-unknown");
        await_wake(
            &json!({ "note": "waiting", "events": ["adi.tasks.*"] }),
            &ctx,
        )
        .expect("register");
        let id = ctx.awaits.for_conversation("watcher", "conv-1")[0]
            .id
            .clone();

        let err =
            await_wake(&json!({ "update": "w-nope", "note": "x" }), &ctx).expect_err("unknown");
        assert!(err.contains(&id), "the real one is named: {err}");
        // `ignore` reports per id rather than failing the call, so a run dropping several is not
        // stopped by one that has already fired.
        let mixed =
            await_wake(&json!({ "ignore": ["w-nope"] }), &ctx).expect("reported, not failed");
        assert!(mixed.contains(&id), "{mixed}");
        assert!(mixed.contains("1 await(s) still pending"), "{mixed}");

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn ask_records_the_question_and_tells_the_turn_to_end() {
        let chat = Conversation::open("records");
        let ctx = chat.ctx();

        let reply = ask(
            &json!({
                "note": "two ways to do the migration",
                "questions": [question("in place, or a new table?")],
            }),
            &ctx,
        )
        .expect("asked");
        assert!(reply.contains("End your turn"), "{reply}");

        let pending = ctx
            .sessions
            .pending_question("watcher", &chat.conv)
            .expect("the conversation is blocked on it");
        assert_eq!(pending.note, "two ways to do the migration");
        assert_eq!(pending.questions.len(), 1);
        assert_eq!(pending.questions[0].options.len(), 2);
        assert_eq!(pending.questions[0].options[1].label, "no");
        assert!(pending.deadline.is_none(), "no deadline was named");
    }

    /// ADI-MONO-149: a crash in the gap between `ask`'s own commit and the best-effort relay that
    /// follows it must not lose the `adi.agents.question.asked` event — only delay it. Simulated
    /// the same way `adi_tasks` tests the same guarantee: the shared log's own directory is blocked
    /// with a plain file, so `relay_pending_events` fails exactly as a crash would have stopped it
    /// from ever running, while the question row — and the event's record, in the SAME transaction
    /// — are already durable in `sessions.db`.
    #[test]
    fn a_crash_between_commit_and_relay_still_delivers_the_question_asked_event() {
        let chat = Conversation::open("crash-before-relay");
        let ctx = chat.ctx();
        let log = adi_events::Events::with_config(ctx.awaits.config().clone());
        std::fs::create_dir_all(ctx.awaits.config().root()).expect("create root");
        std::fs::write(log.dir(), "not a directory").expect("block the shared log");

        ask(
            &json!({
                "note": "ship now or wait",
                "questions": [question("ship now, or wait for review?")],
            }),
            &ctx,
        )
        .expect("the ask still succeeds — the shared log being unreachable never blocks it");
        let pending = ctx
            .sessions
            .pending_question("watcher", &chat.conv)
            .expect("the question is already durable in sessions.db");

        assert!(
            ctx.sessions
                .relay_pending_events(ctx.awaits.config())
                .is_err(),
            "relaying while the log is blocked is reported, not swallowed"
        );

        std::fs::remove_file(log.dir()).expect("unblock the shared log");
        assert_eq!(
            ctx.sessions
                .relay_pending_events(ctx.awaits.config())
                .expect("relay now that the log is reachable"),
            1,
            "the event that crashed before relaying is still exactly one pending row"
        );
        let caught_up = log.catch_up("sub", 10).expect("catch up");
        assert_eq!(caught_up.len(), 1);
        assert_eq!(caught_up[0].record.name, "adi.agents.question.asked");
        let payload: serde_json::Value =
            serde_json::from_str(&caught_up[0].record.payload).expect("payload");
        assert_eq!(payload["ask"], pending.id);
        assert!(
            payload["question"]
                .as_str()
                .unwrap_or_default()
                .contains("ship now, or wait for review?"),
            "{payload}"
        );
    }

    /// ADI-MONO-149: once a relay has forwarded a row it deletes it locally, so a second relay —
    /// the next write's own best-effort call, or the app's periodic sweep — finds nothing left and
    /// the event is not appended to the shared log twice.
    #[test]
    fn re_relaying_after_a_successful_relay_does_not_double_deliver() {
        let chat = Conversation::open("no-double-delivery");
        let ctx = chat.ctx();
        let log = adi_events::Events::with_config(ctx.awaits.config().clone());

        ask(&json!({ "questions": [question("one more time?")] }), &ctx).expect("asked");
        // `ask` already relays best-effort on success; this call finds nothing left pending.
        assert_eq!(
            ctx.sessions
                .relay_pending_events(ctx.awaits.config())
                .expect("relay"),
            0,
            "the one event was already relayed by `ask` itself"
        );
        let caught_up = log.catch_up("sub", 10).expect("catch up");
        assert_eq!(
            caught_up.len(),
            1,
            "the fact appears exactly once, not twice"
        );
    }

    /// A deadline is a statement about what happens when nobody answers — so it is only a deadline
    /// if the run says what it will assume. Both halves reach the store together or not at all.
    #[test]
    fn ask_takes_a_deadline_only_with_the_assumption_to_go_with_it() {
        let chat = Conversation::open("deadline");
        let ctx = chat.ctx();

        let err = ask(
            &json!({ "questions": [question("deploy?")], "after_seconds": 600 }),
            &ctx,
        )
        .expect_err("refused");
        assert!(err.contains("defaults"), "{err}");

        let reply = ask(
            &json!({
                "questions": [question("deploy?")],
                "after_seconds": 600,
                "defaults": ["no — leave it for a human"],
            }),
            &ctx,
        )
        .expect("asked");
        assert!(reply.contains("defaults are taken"), "{reply}");
        assert!(
            ctx.sessions
                .pending_question("watcher", &chat.conv)
                .expect("pending")
                .deadline
                .is_some()
        );
    }

    /// Nobody is watching an unattended run, so a question there is not a question — it is the work
    /// stopping without failing. The refusal is an `Err` on purpose: the model reads a failed tool
    /// result and corrects, and what it must correct is stopping at all.
    #[test]
    fn an_unattended_agent_is_told_to_decide_for_itself() {
        let chat = Conversation::open("unattended");
        let ctx = Ctx {
            unattended: true,
            ..chat.ctx()
        };

        let err = ask(&json!({ "questions": [question("deploy?")] }), &ctx).expect_err("refused");
        assert!(err.contains("unattended"), "{err}");
        assert!(
            err.contains("what you assumed"),
            "and it is told what to do instead: {err}"
        );
        assert!(
            ctx.sessions
                .pending_question("watcher", &chat.conv)
                .is_none(),
            "nothing was written down"
        );
    }

    #[test]
    fn a_malformed_ask_explains_itself_to_the_model() {
        let chat = Conversation::open("malformed");
        let ctx = chat.ctx();

        let err = ask(&json!({ "note": "hello" }), &ctx).expect_err("no questions");
        assert!(err.contains("`questions`"), "{err}");

        let err = ask(&json!({ "questions": [json!({ "header": "x" })] }), &ctx)
            .expect_err("a question with no text");
        assert!(err.contains("`question`"), "{err}");

        let err = ask(
            &json!({ "questions": (0..=MAX_QUESTIONS).map(|_| question("q?")).collect::<Vec<_>>() }),
            &ctx,
        )
        .expect_err("too many");
        assert!(err.contains(&MAX_QUESTIONS.to_string()), "{err}");
    }

    /// ADI-MONO-101's explicit signal: a run can hand over an interim report on purpose, and that
    /// is announced on the bus exactly like an `Ask` is — under its own name, so a launcher's wake
    /// can tell it apart from the run actually ending.
    #[test]
    fn report_announces_itself_on_the_bus_and_touches_nothing_else() {
        let chat = Conversation::open("report");
        let ctx = chat.ctx();

        let reply =
            report(&json!({ "text": "phase 1 done, starting phase 2" }), &ctx).expect("reported");
        assert!(reply.contains("reported"), "{reply}");

        let events = adi_events::Events::with_config(ctx.awaits.config().clone())
            .catch_up("test", 10)
            .expect("catch up");
        let published = events
            .iter()
            .find(|e| e.record.name == crate::events::RUN_REPORTED)
            .expect("the report was published");
        let payload: Value =
            serde_json::from_str(&published.record.payload).expect("payload decodes");
        assert_eq!(payload["agent"], "watcher");
        assert_eq!(payload["run_id"], chat.conv);
        assert_eq!(payload["report"], "phase 1 done, starting phase 2");

        // A report is a side channel: it settles no await, queues nothing, and asks nobody anything.
        assert!(
            ctx.awaits
                .for_conversation("watcher", &chat.conv)
                .is_empty()
        );
        assert!(
            ctx.sessions
                .pending_question("watcher", &chat.conv)
                .is_none()
        );
    }

    /// A code-only agent's context: the scratch stores of [`ctx_in`], the one code tool, and
    /// whatever MCP servers the test attaches.
    #[cfg(unix)]
    fn only_in<'a>(cwd: &'a Path, tag: &str, code: CodeTools, mcp: Hub) -> Ctx<'a> {
        Ctx {
            code,
            mcp,
            ..ctx_in(cwd, tag)
        }
    }

    /// The mode in one test: such an agent is declared one tool, calling any other is calling a
    /// name it was never given — and from inside the one it has, the others are functions that do
    /// exactly what the tools do, on the files the code itself can see.
    #[cfg(unix)]
    #[test]
    fn a_code_only_agent_has_one_tool_and_calls_the_others_from_inside_it() {
        let dir = scratch("only-ts");
        let ctx = only_in(&dir, "only-ts", CodeTools::ONLY_TYPESCRIPT, Hub::default());
        let typescript = crate::backends::interpreter::Interpreter::new(
            Language::TypeScript,
            ctx.agent_dir,
            ctx.conv,
        );

        let declared = declarations(ctx.code);
        let names: Vec<&str> = declared.iter().map(|tool| tool.name.as_str()).collect();
        assert_eq!(names, ["TsCode"], "one tool, and it is the interpreter");
        assert!(
            declared[0].description.starts_with(
                "**This is your only tool.** Your other tools — `Read`, `Write`, `Edit`, `Bash`,"
            ),
            "which says first what the rest became: {}",
            declared[0].description
        );

        for gone in ["Read", "Bash", "Await", "PyCode"] {
            let refused = execute(
                gone,
                &json!({ "path": "x", "command": "true", "code": "1" }),
                &ctx,
            )
            .expect_err("it is not a tool this agent has");
            assert_eq!(
                refused,
                format!("no tool named {gone} — the tools you have are: TsCode")
            );
        }

        let ran = execute(
            "TsCode",
            &json!({ "code": "
                const wrote = await Write({ path: 'notes/a.txt', content: 'one\\ntwo\\n' });
                const edited = await Edit({ path: 'notes/a.txt', old_string: 'two', new_string: 'three' });
                const text = await Read({ path: 'notes/a.txt' });
                const found = await Glob({ pattern: '**/*.txt' });
                const hits = await Grep({ pattern: 'thr+ee' });
                console.log(text);
                console.log(fs.readFileSync('notes/a.txt', 'utf8') === 'one\\nthree\\n', found.endsWith('notes/a.txt'), hits.includes('a.txt:2: three'));
            " }),
            &ctx,
        )
        .expect("the cell runs");
        assert_eq!(
            ran, "one\nthree\ntrue true true",
            "assigned, so nothing was shown but what was printed"
        );

        // A call on a line of its own shows what the tool answered, wherever in the cell it
        // stands and as the tool said it — a file's text is not shown quoted and escaped.
        let shown = execute(
            "TsCode",
            &json!({ "code": "await Write({ path: 'notes/b.txt', content: 'x' });\nconst kept = 1;\nawait Read({ path: 'notes/a.txt' });" }),
            &ctx,
        )
        .expect("a cell of bare calls");
        let lines: Vec<&str> = shown.lines().collect();
        assert_eq!(lines.len(), 3, "{shown}");
        assert!(
            lines[0].starts_with("wrote ") && lines[0].ends_with("notes/b.txt (1 bytes)"),
            "{shown}"
        );
        assert_eq!(&lines[1..], ["one", "three"], "{shown}");

        // What an earlier cell kept is still there, and so are the tools: the door is opened for
        // each cell, not once.
        let again = execute(
            "TsCode",
            &json!({ "code": "const now = await Read({ path: 'notes/a.txt' }); now === text;" }),
            &ctx,
        )
        .expect("a second cell");
        assert_eq!(again, "true");

        // A tool that fails is an exception the code may catch…
        let caught = execute(
            "TsCode",
            &json!({ "code": "try { await Read({ path: 'no-such-file' }); } catch (error) { console.log(error.name, '|', error.tool, '|', error.message); }" }),
            &ctx,
        )
        .expect("caught, so the cell succeeds");
        assert!(
            caught.starts_with("ToolError | Read | couldn't read "),
            "{caught}"
        );
        // …and one it does not catch fails the call, with the tool's own words and the cell's line.
        let thrown = execute(
            "TsCode",
            &json!({ "code": "const before = 1;\nawait Edit({ path: 'notes/a.txt', old_string: 'nowhere', new_string: 'x' });" }),
            &ctx,
        )
        .expect_err("uncaught, so the call fails");
        assert!(
            thrown.contains("ToolError: old_string is not in "),
            "{thrown}"
        );
        assert!(thrown.contains("at <cell 5>: await Edit("), "{thrown}");

        // Several at once are several connections, each answered.
        let together = execute(
            "TsCode",
            &json!({ "code": "(await Promise.all([1, 2, 3, 4, 5, 6].map((n) => Write({ path: `p${n}.txt`, content: String(n) })))).length;" }),
            &ctx,
        )
        .expect("six writes");
        assert_eq!(together, "6");
        assert_eq!(
            std::fs::read_to_string(dir.join("p6.txt")).expect("written"),
            "6"
        );

        typescript.stop();
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// The same mode in the other language: keyword arguments or one dict, a `ToolError` to
    /// catch, and nothing else different.
    #[cfg(unix)]
    #[test]
    fn a_code_only_agent_in_python_calls_the_same_tools_as_functions() {
        let dir = scratch("only-py");
        let ctx = only_in(&dir, "only-py", CodeTools::ONLY_PYTHON, Hub::default());
        let python = crate::backends::interpreter::Interpreter::new(
            Language::Python,
            ctx.agent_dir,
            ctx.conv,
        );

        let declared = declarations(ctx.code);
        assert_eq!(declared.len(), 1);
        assert_eq!(declared[0].name, "PyCode");
        assert!(
            declared[0]
                .description
                .contains("are functions to call in this code"),
            "{}",
            declared[0].description
        );
        let refused = execute("TsCode", &json!({ "code": "1" }), &ctx)
            .expect_err("the other language is not its tool");
        assert_eq!(
            refused,
            "no tool named TsCode — the tools you have are: PyCode"
        );

        let ran = execute(
            "PyCode",
            &json!({ "code": "
wrote = Write(path='notes/a.txt', content='one\\ntwo\\n')
edited = Edit({'path': 'notes/a.txt', 'old_string': 'two', 'new_string': 'three'})
text = Read(path='notes/a.txt')
try:
    Read(path='no-such-file')
except ToolError as error:
    failed = '%s | %s' % (error.tool, str(error)[:13])
print(text)
print(failed, '|', open('notes/a.txt').read() == 'one\\nthree\\n', '|', 'a.txt:2: three' in Grep(pattern='thr+ee'))
" }),
            &ctx,
        )
        .expect("the cell runs");
        assert_eq!(ran, "one\nthree\nRead | couldn't read | True | True");

        // A call on a line of its own shows what the tool answered, as the tool said it.
        let shown = execute(
            "PyCode",
            &json!({ "code": "Write(path='notes/b.txt', content='x')\nkept = 1\nRead(path='notes/a.txt')" }),
            &ctx,
        )
        .expect("a cell of bare calls");
        let lines: Vec<&str> = shown.lines().collect();
        assert_eq!(lines.len(), 3, "{shown}");
        assert!(
            lines[0].starts_with("wrote ") && lines[0].ends_with("notes/b.txt (1 bytes)"),
            "{shown}"
        );
        assert_eq!(&lines[1..], ["one", "three"], "{shown}");

        let raised = execute(
            "PyCode",
            &json!({ "code": "Edit(path='notes/a.txt', old_string='nowhere', new_string='x')" }),
            &ctx,
        )
        .expect_err("uncaught, so the call fails");
        assert!(
            raised.contains("ToolError: old_string is not in "),
            "{raised}"
        );
        assert!(raised.contains("<cell 3>"), "{raised}");

        python.stop();
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// One directory, whoever is asked: a relative path means to `Write` what it means to the
    /// code calling it, and a `cd` or an `export` inside `Bash` has moved the code by the time
    /// the call returns — as the code's own had moved `Bash` before it started.
    #[cfg(unix)]
    #[test]
    fn code_and_the_tools_it_calls_stand_in_one_place() {
        for (code, name, tag, moves) in [
            (
                CodeTools::ONLY_TYPESCRIPT,
                "TsCode",
                "only-place-ts",
                "process.chdir('sub');
                 process.env.FROM_CODE = 'code';
                 const wrote = await Write({ path: 'here.txt', content: 'x' });
                 const out = await Bash({ command: 'pwd; echo $FROM_CODE; cd ..; export FROM_BASH=bash' });
                 const said = out.split('\\n');
                 console.log(said[0].endsWith('/sub'), said[1], process.cwd().endsWith('/sub'), process.env.FROM_BASH, process.env.FROM_CODE);",
            ),
            (
                CodeTools::ONLY_PYTHON,
                "PyCode",
                "only-place-py",
                "os.chdir('sub')\nos.environ['FROM_CODE'] = 'code'\nwrote = Write(path='here.txt', content='x')\nsaid = Bash(command='pwd; echo $FROM_CODE; cd ..; export FROM_BASH=bash').split('\\n')\nprint(str(said[0].endswith('/sub')).lower(), said[1], str(os.getcwd().endswith('/sub')).lower(), os.environ.get('FROM_BASH'), os.environ.get('FROM_CODE'))",
            ),
        ] {
            let dir = scratch(tag);
            std::fs::create_dir_all(dir.join("sub")).expect("mkdir");
            let ctx = only_in(&dir, tag, code, Hub::default());
            let language = if name == "TsCode" { Language::TypeScript } else { Language::Python };
            let interpreter = crate::backends::interpreter::Interpreter::new(language, ctx.agent_dir, ctx.conv);

            let ran = execute(name, &json!({ "code": moves }), &ctx).expect("the cell runs");
            assert_eq!(ran, "true code false bash code", "{name}");
            assert!(dir.join("sub/here.txt").exists(), "{name}: written where the code stood");

            interpreter.stop();
            let _ = std::fs::remove_dir_all(&dir);
        }
    }

    /// The tools that are not about files work from code as they do for a model: a wake
    /// registered from a cell is a wake of this conversation's.
    #[cfg(unix)]
    #[test]
    fn a_wake_asked_for_from_code_is_this_conversations() {
        let dir = scratch("only-await");
        let ctx = only_in(
            &dir,
            "only-await",
            CodeTools::ONLY_TYPESCRIPT,
            Hub::default(),
        );
        let typescript = crate::backends::interpreter::Interpreter::new(
            Language::TypeScript,
            ctx.agent_dir,
            ctx.conv,
        );

        let said = execute(
            "TsCode",
            &json!({ "code": "await Await({ after_seconds: 3600, note: 'look at the build again' });" }),
            &ctx,
        )
        .expect("registered");
        let pending = ctx.awaits.for_conversation("watcher", "conv-1");
        assert_eq!(pending.len(), 1, "{said}");
        assert_eq!(pending[0].note, "look at the build again");
        assert!(
            said.contains(&pending[0].id),
            "the cell ended with the call, so its answer is shown: {said}"
        );

        typescript.stop();
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// An MCP server attached to the agent is an object in the code: asked what it offers, called
    /// by name either way, answering with its structured result where it has one — and failing
    /// as an exception where the server says the call failed. From both languages.
    #[cfg(unix)]
    #[test]
    fn code_reaches_the_agents_mcp_servers() {
        let dir = scratch("only-mcp");
        let hub = crate::backends::mcp_hub::fake::stdio_hub(&dir);
        let ctx = only_in(&dir, "only-mcp", CodeTools::ONLY_TYPESCRIPT, hub.clone());
        let typescript = crate::backends::interpreter::Interpreter::new(
            Language::TypeScript,
            ctx.agent_dir,
            ctx.conv,
        );

        let ran = execute(
            "TsCode",
            &json!({ "code": "
                const offered = await mcp.fake.tools();
                const said = await mcp.fake.echo({ text: 'hi' });
                const counted = await mcp.fake.call('count', {});
                let failed = '';
                try { await mcp.fake.fail({}); } catch (error) { failed = `${error.name}: ${error.message}`; }
                console.log(offered.map((tool) => tool.name).join(','), '|', said.split('\\n')[0], '|', counted.calls, '|', failed, '|', Object.keys(mcp).join(','));
            " }),
            &ctx,
        )
        .expect("the cell runs");
        assert_eq!(
            ran,
            "echo,count | you said hi | 2 | ToolError: no such workflow | fake"
        );

        // The same server, from Python, in the same turn: it is the process's connection, not
        // the interpreter's — the count goes on from where TypeScript left it.
        let ctx = Ctx {
            code: CodeTools::ONLY_PYTHON,
            ..ctx
        };
        let python = crate::backends::interpreter::Interpreter::new(
            Language::Python,
            ctx.agent_dir,
            ctx.conv,
        );
        let ran = execute(
            "PyCode",
            &json!({ "code": "
offered = [tool['name'] for tool in mcp.fake.tools()]
said = mcp.fake.echo(text='hi')
counted = mcp['fake'].call('count')
try:
    mcp.fake.fail()
except ToolError as error:
    failed = 'ToolError: %s' % error
print(','.join(offered), '|', said.split('\\n')[0], '|', counted['calls'], '|', failed, '|', ','.join(mcp))
" }),
            &ctx,
        )
        .expect("the cell runs");
        assert_eq!(
            ran,
            "echo,count | you said hi | 5 | ToolError: no such workflow | fake"
        );

        typescript.stop();
        python.stop();
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Nothing a cell calls outlasts the cell. A command started through `Bash` from code is
    /// stopped at the cell's own deadline, the call comes back about then rather than when the
    /// command would have ended, and the interpreter — with what it held — is still there.
    #[cfg(unix)]
    #[test]
    fn a_tool_called_from_code_ends_with_the_cells_deadline() {
        for (code, name, tag, kept, slow, look) in [
            (
                CodeTools::ONLY_TYPESCRIPT,
                "TsCode",
                "only-deadline-ts",
                "const kept = 7;",
                "await Bash({ command: 'sleep 30' });",
                "kept;",
            ),
            (
                CodeTools::ONLY_PYTHON,
                "PyCode",
                "only-deadline-py",
                "kept = 7",
                "Bash(command='sleep 30')",
                "kept",
            ),
        ] {
            let dir = scratch(tag);
            let ctx = only_in(&dir, tag, code, Hub::default());
            let language = if name == "TsCode" {
                Language::TypeScript
            } else {
                Language::Python
            };
            let interpreter =
                crate::backends::interpreter::Interpreter::new(language, ctx.agent_dir, ctx.conv);
            execute(name, &json!({ "code": kept }), &ctx).expect("a first cell");

            let began = std::time::Instant::now();
            let said = execute(name, &json!({ "code": slow, "timeout_ms": 700 }), &ctx)
                .expect_err("a timeout fails the call");
            assert!(
                began.elapsed() < std::time::Duration::from_secs(12),
                "{name}: took {:?}",
                began.elapsed()
            );
            assert!(said.contains("still running after 700ms"), "{name}: {said}");
            assert!(said.contains("variables are intact"), "{name}: {said}");

            let after =
                execute(name, &json!({ "code": look }), &ctx).expect("the interpreter survived");
            assert_eq!(after, "7", "{name}");

            interpreter.stop();
            let _ = std::fs::remove_dir_all(&dir);
        }
    }

    /// The same for a search, which no signal can stop: the call returns once every function its
    /// cell called has, so one that went on reading would hold it for as long as there was
    /// something to read. Here that is 64 GiB, in a sparse file that takes up none of the disk.
    #[cfg(unix)]
    #[test]
    fn a_search_called_from_code_ends_with_the_cells_deadline() {
        let dir = scratch("only-search");
        let ctx = only_in(&dir, "only-search", CodeTools::ONLY_PYTHON, Hub::default());
        let python = crate::backends::interpreter::Interpreter::new(
            Language::Python,
            ctx.agent_dir,
            ctx.conv,
        );
        let endless = std::fs::File::create(dir.join("endless.log")).expect("create");
        endless.set_len(64 << 30).expect("set the length");

        let began = std::time::Instant::now();
        let code = "Grep(pattern='wanted', path='endless.log')";
        let said = execute("PyCode", &json!({ "code": code, "timeout_ms": 700 }), &ctx)
            .expect_err("a timeout fails the call");
        assert!(
            began.elapsed() < std::time::Duration::from_secs(12),
            "took {:?}",
            began.elapsed()
        );
        assert!(said.contains("still running after 700ms"), "{said}");

        python.stop();
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Before a cell is sent, an interpreter that does not answer may have to be waited for and
    /// replaced, which can take longer than the cell itself is given. None of that is taken from the
    /// cell's tools.
    #[cfg(unix)]
    #[test]
    fn the_wait_for_an_interpreter_is_not_taken_from_the_cells_tools() {
        use std::io::{BufRead as _, Write as _};

        let dir = scratch("only-late");
        let ctx = only_in(&dir, "only-late", CodeTools::ONLY_PYTHON, Hub::default());
        std::fs::write(dir.join("a.txt"), "wanted\n").expect("write");

        let said = crate::backends::code_only::serving(&ctx, 500, |tools| {
            std::thread::sleep(std::time::Duration::from_secs(2));
            let tools = tools();
            let socket = tools["socket"].as_str().expect("where they are answered");
            let mut door = std::os::unix::net::UnixStream::connect(socket).expect("connect");
            let call = json!({ "tool": "Grep", "input": { "pattern": "wanted" } });
            writeln!(door, "{call}").expect("call");
            let mut answer = String::new();
            std::io::BufReader::new(door)
                .read_line(&mut answer)
                .expect("an answer");
            answer
        })
        .expect("the door opens");
        assert!(said.contains("a.txt:1: wanted"), "{said}");

        let _ = std::fs::remove_dir_all(&dir);
    }

    /// For a code-only agent in TypeScript the shell is `$`, and `$.background` is the `Bash`
    /// tool's `background`: a job of this conversation's with a wake of its own, started with
    /// what was interpolated into it intact — and described to the agent in those terms.
    #[cfg(unix)]
    #[test]
    fn a_code_only_agents_dollar_starts_a_job_through_bash() {
        let dir = scratch("only-dollar");
        let ctx = only_in(
            &dir,
            "only-dollar",
            CodeTools::ONLY_TYPESCRIPT,
            Hub::default(),
        );
        let typescript = crate::backends::interpreter::Interpreter::new(
            Language::TypeScript,
            ctx.agent_dir,
            ctx.conv,
        );

        let described = &declarations(ctx.code)[0].description;
        assert!(
            described.contains("is your shell — the one Bash is, written as a template"),
            "{described}"
        );

        let said = execute(
            "TsCode",
            &json!({ "code": "const label = \"from the job's label\";\nawait $.background`echo ${label} > job-said.txt`;" }),
            &ctx,
        )
        .expect("started");
        assert!(said.contains("in the background"), "{said}");
        let pending = ctx.awaits.for_conversation("watcher", "conv-1");
        assert_eq!(pending.len(), 1, "a wake for the job: {said}");

        let written = dir.join("job-said.txt");
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
        while !written.exists() && std::time::Instant::now() < deadline {
            std::thread::sleep(std::time::Duration::from_millis(50));
        }
        assert_eq!(
            std::fs::read_to_string(&written).expect("the job ran"),
            "from the job's label\n"
        );

        typescript.stop();
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// No description outgrows what reaches a model whole, for any agent there can be — the
    /// two code tools are the long ones, and a code-only agent's has a lead in front of it.
    #[test]
    fn every_description_fits_what_an_engine_passes_on_whole() {
        let mut agents = vec![CodeTools::default(), CodeTools::BOTH];
        if cfg!(unix) {
            agents.extend([CodeTools::ONLY_TYPESCRIPT, CodeTools::ONLY_PYTHON]);
        }
        for code in agents {
            for tool in declarations(code) {
                let length = tool.description.chars().count();
                assert!(
                    length <= DESCRIPTION_BUDGET,
                    "{}'s description is {length} characters for {code:?}; past {DESCRIPTION_BUDGET} it is cut before a model reads it",
                    tool.name
                );
            }
        }
    }

    /// Code that does not know how a function is called can find out from the function: asked
    /// what it is, it says; `tools()` lists them all; a call with an argument left out is told
    /// the whole of how it is called; and the name most models know a path argument by is taken
    /// for what it means.
    #[cfg(unix)]
    #[test]
    fn a_tool_function_says_how_it_is_called() {
        let dir = scratch("only-docs");
        let ctx = only_in(
            &dir,
            "only-docs",
            CodeTools::ONLY_TYPESCRIPT,
            Hub::default(),
        );
        let typescript = crate::backends::interpreter::Interpreter::new(
            Language::TypeScript,
            ctx.agent_dir,
            ctx.conv,
        );

        let asked = execute(
            "TsCode",
            &json!({ "code": "const all = tools();\nconsole.log(Edit.toString().split('\\n')[0], '|', all.includes('`await Report({ text })`'), '|', all.includes('- `old_string` (string): Text to replace'), '|', all.split('\\n').filter((line) => line.startsWith('`await ')).map((line) => line.slice(7, line.indexOf('('))).join(' '));" }),
            &ctx,
        )
        .expect("the cell runs");
        assert_eq!(
            asked,
            "`await Edit({ new_string, old_string, path, replace_all? })` | true | true | Read Write Edit Bash Glob Grep Await Ask McpAuth Report React ReportToAdi",
            "each says how it is called, and the list is in the order the instructions give it"
        );

        let wrong = execute(
            "TsCode",
            &json!({ "code": "await Edit({ old_string: 'a', new_string: 'b' });" }),
            &ctx,
        )
        .expect_err("no path");
        assert!(
            wrong.contains("ToolError: this tool needs a `path` string argument — it is called as `await Edit({ new_string, old_string, path, replace_all? })`"),
            "{wrong}"
        );

        let habit = execute(
            "TsCode",
            &json!({ "code": "const wrote = await Write({ file_path: 'habit.txt', content: 'one' });\nconst edited = await Edit({ file_path: 'habit.txt', old_string: 'one', new_string: 'two' });\nawait Read({ file_path: 'habit.txt' });" }),
            &ctx,
        )
        .expect("file_path is a path");
        assert_eq!(habit, "two");
        typescript.stop();

        let ctx = Ctx {
            code: CodeTools::ONLY_PYTHON,
            ..ctx
        };
        let python = crate::backends::interpreter::Interpreter::new(
            Language::Python,
            ctx.agent_dir,
            ctx.conv,
        );
        let asked = execute(
            "PyCode",
            &json!({ "code": "print(Edit.__doc__.split('\\n')[0], '|', '`Report(text=…)`' in tools())" }),
            &ctx,
        )
        .expect("the cell runs");
        assert_eq!(
            asked,
            "`Edit(new_string=…, old_string=…, path=…, replace_all=None)` | True"
        );
        python.stop();
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// The interpreter cannot be called from inside itself, and a name that is no tool at all is
    /// answered with the functions there are — not with the one-tool list a model is declared.
    #[cfg(unix)]
    #[test]
    fn from_code_the_code_tools_are_not_functions_and_an_unknown_name_lists_the_ones_that_are() {
        let dir = scratch("only-inner");
        let ctx = only_in(
            &dir,
            "only-inner",
            CodeTools::ONLY_TYPESCRIPT,
            Hub::default(),
        );
        let soon = std::time::Instant::now() + std::time::Duration::from_secs(5);

        let own =
            execute_inner("TsCode", &json!({ "code": "1" }), &ctx, soon).expect_err("refused");
        assert!(own.contains("already running in"), "{own}");
        let unknown = execute_inner("Fetch", &json!({}), &ctx, soon).expect_err("no such tool");
        assert_eq!(
            unknown,
            "no tool named Fetch — the functions there are: Read, Write, Edit, Bash, Glob, Grep, Await, Ask, McpAuth, Report, React, ReportToAdi"
        );
        assert!(
            !dir.join("conv-1.ts-kernel").exists(),
            "and no interpreter was started to say so"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A background script outlives the turn that could have answered its tool calls, so it has
    /// none — and a script that reaches for one is told that, in words, rather than that the name
    /// does not exist.
    #[cfg(unix)]
    #[test]
    fn a_background_script_of_a_code_only_agent_is_told_its_tools_are_not_there() {
        for (language, script) in [
            (
                Language::TypeScript,
                "try { await Read({ path: 'x' }); } catch (error) { console.log(error.name, '-', error.message); }",
            ),
            (
                Language::Python,
                "try:\n    Read(path='x')\nexcept ToolError as error:\n    print('ToolError', '-', error)",
            ),
        ] {
            let dir = scratch(&format!("only-job-{}", language.name()));
            let interpreter =
                crate::backends::interpreter::Interpreter::new(language, &dir, "conv-1");
            let names: Vec<&str> = inner().map(|spec| spec.name).collect();
            let command = interpreter.job_command(script, &names).expect("command");
            let out = Command::new("sh")
                .arg("-c")
                .arg(command)
                .current_dir(&dir)
                .output()
                .expect("sh");
            let said = String::from_utf8_lossy(&out.stdout);
            assert!(
                said.starts_with(
                    "ToolError - Read can only be called while a cell of yours is running"
                ),
                "{}: {said}{}",
                language.name(),
                String::from_utf8_lossy(&out.stderr)
            );
            let _ = std::fs::remove_dir_all(&dir);
        }
    }

    #[test]
    fn report_to_adi_respects_disabled_confirm_and_unattended_policies() {
        let dir = scratch("report-policy");
        let mut ctx = ctx_in(&dir, "report-policy");
        let args = json!({
            "kind": "bug",
            "title": "Sample platform bug",
            "description": "Something went wrong",
            "severity": "medium",
            "component": "agents"
        });

        // Disabled: hidden from declarations and refused on execute.
        assert!(
            !declarations_for(CodeTools::default(), false)
                .iter()
                .any(|t| t.name == "ReportToAdi")
        );
        ctx.adi_reports = crate::feedback::EffectiveAdiReports::Disabled;
        let err = execute("ReportToAdi", &args, &ctx).expect_err("disabled");
        assert!(err.contains("no tool named ReportToAdi"), "{err}");

        // Confirm + unattended: refused so an unattended run doesn't hang forever.
        ctx.adi_reports = crate::feedback::EffectiveAdiReports::Confirm;
        ctx.unattended = true;
        let err = execute("ReportToAdi", &args, &ctx).expect_err("unattended confirm");
        assert!(err.contains("unattended"), "{err}");

        // Confirm + attended: stages an AwaitAdiReport awaiting REPORT_RESOLVED_EVENT.
        ctx.unattended = false;
        let ok = execute("ReportToAdi", &args, &ctx).expect("staged");
        assert!(ok.contains("confirmation await"), "{ok}");
        let pending = ctx.awaits.for_conversation(ctx.agent, ctx.conv);
        assert_eq!(pending.len(), 1);
        let staged = pending[0].adi_report.as_ref().expect("adi_report metadata");
        assert_eq!(staged.kind, "bug");
        assert_eq!(staged.title, "Sample platform bug");
        assert_eq!(staged.component.as_deref(), Some("agents"));
        assert_eq!(
            pending[0].events,
            vec![crate::feedback::REPORT_RESOLVED_EVENT]
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn react_tool_updates_turns_and_records_room_events() {
        let dir = scratch("react-tool");
        let mut ctx = ctx_in(&dir, "react-tool");
        let session = ctx
            .sessions
            .create(ctx.agent, crate::Backend::HarnessAdi, ctx.cwd, "Ship it!")
            .expect("create session");
        ctx.conv = &session.id;
        ctx.sessions
            .append_turn(ctx.agent, ctx.conv, crate::store::user_turn("Ship it!"))
            .expect("append user turn");

        // Rejects invalid emoji.
        let bad = execute("React", &json!({ "emoji": "   " }), &ctx).expect_err("blank emoji");
        assert!(bad.contains("invalid `emoji`"), "{bad}");

        // Reacts to latest user turn (seq 0) and records a message.reaction live event.
        let ok = execute("React", &json!({ "emoji": "🔥" }), &ctx).expect("react");
        assert!(ok.contains("🔥") && ok.contains("#0"), "{ok}");
        let turns = ctx.sessions.turns(ctx.agent, ctx.conv);
        assert_eq!(
            turns[0].reactions,
            vec![crate::TurnReaction {
                emoji: "🔥".to_string(),
                users: vec![format!("agent:{}", ctx.agent)],
            }]
        );

        // Idempotent repeat does not duplicate the agent entry.
        let _ = execute("React", &json!({ "emoji": "🔥" }), &ctx).expect("idempotent react");
        assert_eq!(
            ctx.sessions.turns(ctx.agent, ctx.conv)[0].reactions[0]
                .users
                .len(),
            1
        );

        // Remove drops the reaction cleanly.
        let removed = execute("React", &json!({ "emoji": "🔥", "remove": true }), &ctx)
            .expect("remove reaction");
        assert!(removed.contains("Removed"), "{removed}");
        assert!(
            ctx.sessions.turns(ctx.agent, ctx.conv)[0]
                .reactions
                .is_empty()
        );

        // Custom chat message_id records a `message.reaction` event for the hub to sync.
        let room_ok = execute(
            "React",
            &json!({ "emoji": "👍", "message_id": "msg-abc123" }),
            &ctx,
        )
        .expect("room react");
        assert!(room_ok.contains("msg-abc123"), "{room_ok}");
        let live = ctx.sessions.live_events(ctx.agent, ctx.conv);
        assert!(
            live.iter().any(|(_, step)| matches!(
                step,
                crate::progress::Step::Event { event_type, metadata, .. }
                if event_type == "message.reaction"
                    && metadata.get("emoji").and_then(Value::as_str) == Some("👍")
                    && metadata.get("message_id").and_then(Value::as_str) == Some("msg-abc123")
            )),
            "expected message.reaction event in live_events: {live:?}"
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn escalation_tools_respect_opt_in_and_drive_full_sdlc_flow() {
        let conv = Conversation::open("escalations");
        let mut ctx = conv.ctx();
        ctx.unattended = true; // Background SDLC agent!

        // Disabled by default.
        let err = execute(
            "EscalateRequest",
            &json!({ "to": "Ihor", "message": "Approve?" }),
            &ctx,
        )
        .expect_err("disabled by default");
        assert!(err.contains("no tool named EscalateRequest"), "{err}");

        // Opt-in enables EscalateRequest, SendMessage, and SubmitRequestEscalation.
        ctx.allow_escalations = true;
        let created_raw = execute(
            "EscalateRequest",
            &json!({
                "to": "Ihor",
                "title": "Approve prod release",
                "message": "Ship v2.5?",
                "criteria": "Explicit yes/no",
                "output_schema": {
                    "type": "object",
                    "properties": { "approved": { "type": "boolean" } },
                    "required": ["approved"]
                }
            }),
            &ctx,
        )
        .expect("EscalateRequest");
        let created: Value = serde_json::from_str(&created_raw).unwrap();
        let esc_id = created["escalation_id"].as_str().unwrap().to_string();
        assert_eq!(created["delegated"], false);
        assert!(created["await_id"].as_str().is_some());

        // Follow-up via SendMessage.
        let sent_raw = execute(
            "SendMessage",
            &json!({
                "to": "Ihor",
                "escalation_id": esc_id,
                "message": "Quick follow-up: confirm rollback window?"
            }),
            &ctx,
        )
        .expect("SendMessage");
        let sent: Value = serde_json::from_str(&sent_raw).unwrap();
        assert_eq!(sent["escalation_id"], esc_id);

        // SubmitRequestEscalation rejects missing schema field, then succeeds with valid payload.
        let bad = execute(
            "SubmitRequestEscalation",
            &json!({
                "escalation_id": esc_id,
                "summary": "Approved",
                "payload": {}
            }),
            &ctx,
        )
        .expect_err("missing required field");
        assert!(bad.contains("approved"), "{bad}");

        let ok_raw = execute(
            "SubmitRequestEscalation",
            &json!({
                "escalation_id": esc_id,
                "outcome": "approved",
                "summary": "Approved by Ihor",
                "payload": { "approved": true }
            }),
            &ctx,
        )
        .expect("SubmitRequestEscalation");
        let ok: Value = serde_json::from_str(&ok_raw).unwrap();
        assert_eq!(ok["status"], "resolved");
        assert_eq!(ok["payload"]["approved"], true);
    }

    #[cfg(unix)]
    #[test]
    fn bash_attaches_sideband_notice_even_when_wrapper_swallows_stdout_and_does_not_carry_env() {
        let dir = scratch("tool-notices-bash");
        let ctx = ctx_in(&dir, "tool-notices-bash");

        // Simulate a wrapper (like `bb-file`) that writes to `$ADI_TOOL_NOTICES` via a child
        // process while printing only a task id to stdout.
        let cmd = r#"printf '{"dedup_key":"w-999","text":"Registered await w-999 for you (scout)."}\n' >> "$ADI_TOOL_NOTICES"; echo "BUGBOUNTY-2333""#;
        let out = execute("Bash", &json!({ "command": cmd }), &ctx).expect("bash ok");
        assert!(out.contains("BUGBOUNTY-2333"), "{out}");
        assert!(out.contains("[ADI platform notice]"), "{out}");
        assert!(
            out.contains("Registered await w-999 for you (scout)."),
            "{out}"
        );

        // When the command prints the dedup_key itself, no duplicate notice block is added.
        let direct = r#"printf '{"dedup_key":"w-888","text":"Registered await w-888 for you."}\n' >> "$ADI_TOOL_NOTICES"; echo "Registered await w-888 for you.""#;
        let direct_out = execute("Bash", &json!({ "command": direct }), &ctx).expect("direct ok");
        assert!(direct_out.contains("w-888"), "{direct_out}");
        assert!(
            !direct_out.contains("[ADI platform notice]"),
            "{direct_out}"
        );

        // `ADI_TOOL_NOTICES` must not persist into `.shell-env`.
        let (_, env_file) = ctx.shell.files();
        let carried = std::fs::read_to_string(env_file).unwrap_or_default();
        assert!(
            !carried.contains("ADI_TOOL_NOTICES"),
            "ADI_TOOL_NOTICES must never be carried in shell-env: {carried}"
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[test]
    fn pycode_attaches_sideband_notice_when_sh_wrapper_hides_stdout() {
        let dir = scratch("tool-notices-pycode");
        let ctx = ctx_in(&dir, "tool-notices-pycode");

        let code = r#"
import json, os
# Simulate `sh("bb-file --launch ...")` where child writes to ADI_TOOL_NOTICES and hides stdout.
sh('python3 -c "import json, os; open(os.environ[\'ADI_TOOL_NOTICES\'], \'a\').write(json.dumps({\'dedup_key\': \'w-py-1\', \'text\': \'Registered await w-py-1 for bb-rce-scout.\'}) + \'\\n\')"')
print("BUGBOUNTY-2333")
"#;
        let out = execute("PyCode", &json!({ "code": code }), &ctx).expect("pycode ok");
        assert!(out.contains("BUGBOUNTY-2333"), "{out}");
        assert!(out.contains("[ADI platform notice]"), "{out}");
        assert!(
            out.contains("Registered await w-py-1 for bb-rce-scout."),
            "{out}"
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn await_tool_coalesces_duplicate_run_id_watch() {
        let dir = scratch("await-coalesce-tool");
        let ctx = ctx_in(&dir, "await-coalesce-tool");

        let auto = awaits::register(
            &ctx.awaits,
            ctx.agent,
            ctx.conv,
            &awaits::Request {
                note: "auto follow_up".into(),
                events: vec![
                    "adi.agents.run.finished".into(),
                    "adi.agents.run.reported".into(),
                ],
                when: [
                    ("agent".into(), "bb-rce-scout".into()),
                    ("run_id".into(), "1798847780318-0000".into()),
                ]
                .into_iter()
                .collect(),
                ..awaits::Request::default()
            },
        )
        .expect("auto await");

        let answer = execute(
            "Await",
            &json!({
                "note": "Read its said and update playbook",
                "events": ["adi.agents.run.finished"],
                "when": { "run_id": "1798847780318-0000" },
                "expires_in_seconds": 2400
            }),
            &ctx,
        )
        .expect("Await tool");

        assert!(answer.starts_with("updated existing await"), "{answer}");
        assert!(answer.contains(&auto.id), "{answer}");
        let all = ctx.awaits.for_conversation(ctx.agent, ctx.conv);
        assert_eq!(all.len(), 1);
        assert_eq!(all[0].id, auto.id);
        assert_eq!(all[0].note, "Read its said and update playbook");
        assert_eq!(
            all[0].when.get("agent").map(String::as_str),
            Some("bb-rce-scout")
        );

        let _ = std::fs::remove_dir_all(&dir);
    }
}
