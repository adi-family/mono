# Agents

An agent is a definition — a backend (runtime), a model, a system prompt, allowed tools, and
optional secrets — stored under `~/.adi/mono/agents/`. `adi-agent` is the default one (this
environment's root agent); everything else is an ordinary definition.

## Backends (runtimes)
- `pty:claude` / `pty:codex` / `pty:antigravity` — the CLI in a live terminal session (uses your subscription/account login).
- `process:claude` — the Claude CLI headless, one `--print` turn.
- `process:codex` — the Codex CLI headless, with replies resuming the same thread.
- `process:antigravity` — the Google Antigravity (`agy`) CLI headless, with replies resuming the same conversation.
- `harness:claude-sdk` — `claude --print` under ADI's harness (a turn cap + scoped tools).
- `harness:adi` — ADI's own agent loop, multi-provider (needs a provider API key).

## Do it
- List: `{{cli}} agents list` (one line per agent) or `GET /api/agents`; one agent's full
  definition — chain, tools, secrets, memory, env — with `{{cli}} agents show <name>`. Panel: `/agents`.
- Create / update: `POST /api/agents/save` — the same call the onboarding and Meta page use. An
  update is `name` plus what changes: a field left out keeps what the agent has, a field sent
  replaces it whole. That goes for `arguments` too — the system prompt and the engine's settings —
  so to change one of them, send the others along; `{}` clears them all.
- Run: `POST /api/agents/run`; reply into a conversation with `/api/agents/run/reply`; peek at
  a live run with `/api/agents/run/peek`.
- Sessions land under `~/.adi/mono/sessions/{process,harness}/<agent>/`.

## Tools must be enabled per agent
Registering a tool does not hand it to anybody. Each agent carries its own enabled set —
`bin_tools`, the tool ids ticked on its definition — and only those become shims in the agent's
`.bin` (on its PATH) and only their help is folded into its prompt. Creating a tool and expecting
an agent to have it is the common mistake: create it, then enable it.

- Panel: `/agents` → the agent → tick the tool, save.
- CLI: `{{cli}} agents save <name> --backend <b> --tool <tool-id>` (repeatable / comma-separated).
- API: `POST /api/agents/save` with `"bin_tools": [...]` — a **top-level** field, not one of the
  backend `arguments`. Like `--tool`, it is the whole set, so list the tools the agent already has
  as well; a save that omits it keeps them.

The set is resolved at launch, so a running agent keeps the bin it started with; the next run
picks up the change. `adi-agent` is saved with every active tool enabled — it operates the whole
environment. See `tools.md`.

## The engine's own tools are off unless granted
The same rule, one layer down. A Claude backend's CLI ships a large built-in surface — file tools,
web, subagents, skills, cloud cron schedules, claude.ai trigger and design surfaces, a second task
tracker — and none of it is on. The agent's **`allowed_tools`** (a backend argument) is the whole
grant: what it names is what exists, `--tools`-scoped and pre-approved in one. An agent that names
nothing runs on ADI's own MCP tools alone — `Bash`, `Await`, `Ask`.

- Panel: `/agents` → the agent → tick the tools on **Allowed tools**, save.
- Scoped rules work in the same field: `Edit(src/**)` grants `Edit` and permits exactly that scope.
- `Bash` is not grantable and is not offered: a run's shell is always ADI's own — one shell per
  *conversation*, where a `cd` or an `export` outlives the command. Ticking the engine's would buy
  a second, forgetful one.

Widening this list is how an agent gets to read and edit files. Nothing you do not tick can be
called, so an agent that suddenly cannot read a file is telling you its grant is too narrow.

Naming one of ADI's own `mcp__adi__…` tools in `allowed_tools` does nothing (the server's whole
set always arrives, or none of it) — the CLI warns when it sees one there. To take back a single
tool while keeping the rest (`mcp__adi__Ask` for an unwatched run, say), use the `disallowed_tools`
argument instead: same list syntax, but it really withdraws the tool, built-in or `mcp__…` alike,
from the run's advertised set. `{{cli}} agents save <name> --argument disallowed_tools="mcp__adi__Ask mcp__adi__McpAuth"`.

## MCP servers
An agent may also be given one or more **MCP server** definitions — a second door, beside ADI's
own `Bash`/`Await`/`Ask`, onto whatever tools that server advertises (an n8n instance, a SaaS
product's own MCP server, …). Registering a server does not hand it to anybody either, the same
rule tools follow: create it with `{{cli}} mcp save`, then attach it to the agents that need it.

- Define: `{{cli}} mcp save <id> --url <url> --header "Authorization=bearer:TOKEN_NAME"` (http),
  or `--command <cmd> --arg <a> --env KEY=secret:TOKEN_NAME` (stdio). `secret:NAME` names a secret
  to resolve at launch instead of writing a literal value — the definition never stores one.
  `bearer:NAME` is the same thing with `Bearer ` glued onto the front at launch, the shape almost
  every bearer-auth API's `Authorization` header wants (n8n's own MCP server included) — the
  secret itself stores only the raw token, never the word `Bearer`.
  `{{cli}} mcp show <id>` says which secrets it still needs and whether each is set.
- Attach: `{{cli}} agents save <name> --backend <b> --mcp <id>` (repeatable; `--no-mcp` detaches
  all). API: `POST /api/agents/save` with `"mcp": [...]` — a top-level field, omit-to-keep like
  `bin_tools`. Panel: `/agents` → the agent → **MCP servers**.
- A secret a server's header/env names resolves only against *that agent's own* attached secrets
  (the same allowlist `env`/secrets already follow). A server naming one the agent never attached,
  or that has no value anywhere on this machine, is dropped **whole** at launch — never started
  half-authenticated — so a server you attached but see no tools from is usually a missing secret.
- Not every backend can reach one: `harness:claude-sdk`, `pty:claude`, `process:claude`,
  `process:codex`, and `process:antigravity` can; `harness:adi` (unless `code_only`), `pty:codex`,
  and `pty:antigravity` refuse to launch an agent that lists any, rather than silently dropping
  them.

## The run environment (`path` / `env`)
A run is started by the daemon, so it inherits launchd's minimal environment — a bare `PATH` like
`/usr/bin:/bin`. ADI rebuilds that `PATH` at launch (the agent's `.bin`, then the standard user and
system tool dirs), but it cannot guess a *project's* pinned toolchain. That is what these two
top-level fields are for; without them an agent ends up prefixing `export PATH=…` onto every shell
command it runs, which only works for as long as it remembers to.

```toml
# ~/.adi/mono/agents/<name>.toml
path = ["$HOME/.nvm/versions/node/v22.14.0/bin"]

[env]
NODE_ENV = "development"
```

- `path` — dirs searched **ahead of the machine's own**, so a project on node 22 beats the system
  node 26. `~` and `$HOME` are expanded at launch. The agent's own `.bin` still comes first.
- `env` — plain variables, injected under their literal names. An entry here wins over an attached
  secret of the same name. `PATH` cannot be set here: it is assembled at launch from `path`.
- Panel: `/agents` → the agent → **Extra PATH dirs** / **Extra environment** (one per line).
- CLI: `{{cli}} agents save <name> --backend <b> --path <dir> --env KEY=VALUE` (both repeatable;
  `--no-path` / `--no-env` clear them).
- API: `POST /api/agents/save` with `"path": [...]` / `"env": {...}`. As with `bin_tools`, **omitting
  these keeps what the agent has** — only the full agent form states them — so send `[]` / `{}` to
  clear.

## When a run needs you to decide something
A turn cannot sit and wait for a person: it ends, like every other turn. So a run that has hit a
real fork — which of two designs, whether to touch production, which reading of an ambiguous
request is the right one — calls the **`Ask`** tool, which writes the question down and ends the
turn. Nothing is held open: no child process, no provider context, no run slot. The answer arrives
as a new message with the whole transcript still in front of the run.

- The conversation shows a card at the top and moves into **Waiting on you** in the chat rail.
- Answer it there, or from anywhere else: `{{cli}} agents questions` lists what is waiting and
  `{{cli}} agents answer <agent> <conv> '<reply>' …` settles it. `GET /api/agents/questions` is the
  same list, for whatever forwards it to a phone; `POST /api/agents/run/answer` is the same answer.
  Typing an ordinary reply into the chat answers it too.
- Exactly one answer wins. A card left open in a second tab gets a 404 rather than starting a
  second turn on a question that has already moved on.
- `adi.agents.question.asked` and `.answered` are published on the bus — subscribe a trigger to
  them to be told (see `triggers.md`).

Two things worth knowing when you write an agent's prompt:

- **A judgement call beats a question.** A run that can proceed under a stated assumption should,
  and say what it assumed. `Ask` is for what genuinely cannot be decided without a person.
- **Unattended agents may not ask.** Tick `unattended` on an agent whose questions nobody would
  see — a trigger's agent, a scheduled sweep — and `Ask` refuses, telling the run to decide for
  itself. Otherwise a 3am run stops without failing and nobody finds out until morning. An agent
  that must ask but might not be watched should name `after_seconds` and `defaults` instead: the
  question waits that long, then takes its own assumption and carries on.

## Reporting in on purpose
`Ask` stops for a decision; **`Report`** does not stop anything — it hands whoever launched you an
interim line on purpose, at a natural checkpoint ("phase 1 done, starting phase 2"), without
waiting for the run itself to end. Reach for it when a person or another agent is going to be woken
when you finish (see below) and there is something worth telling them *now*, before that. It
publishes `adi.agents.run.reported` and changes nothing else — no await, no queue, no question.

## What became of a run
A run that ends says so, once, and the verdict is kept — so "did the overnight batch work?" is a
question you ask the store rather than a stack of logs.

```
{{cli}} agents runs --since 6h            # every agent, newest first, with how each one ended
{{cli}} agents runs --status failed       # just the ones that died, and what killed them
{{cli}} agents runs --agent <name> --json
```

- Each finished run carries its engine's own `terminal_reason` — `completed`, `api_error`,
  `aborted_tools` — plus how long it took, what it cost, and the opening of what it said. The
  status is flattened to `running` / `waiting` / `failed` / `done` / `unknown` so a filter works
  without knowing any engine's vocabulary.
- **A turn ending is not the same as a run ending** (ADI-MONO-101). A run that stopped holding a
  pending `Await` (a background job registers one the same way), a message queued behind its last
  turn, or an unanswered `Ask` is `waiting`, not `finished` — it is going to speak again on its own.
  `running: false` alone cannot tell the two apart; `GET /api/agents`, `POST /api/agents/run/peek`
  and this command all carry the richer `state` (`running` / `waiting` / `finished`) alongside the
  plain flag for exactly that reason. `adi.agents.run.finished` is not published, and the run's
  outcome is not recorded, until it is genuinely `finished` — a run that keeps re-arming an `Await`
  forever is `waiting` for as long as it does, and that is correct.
- `adi.agents.run.finished` is published on the bus the moment a run's real ending is noticed,
  carrying the verdict. Subscribe a trigger to it and a 3am failure reaches you without anything
  polling for one (see `triggers.md`). Note it is a *different* event from `adi.agents.run.stopped`,
  which means somebody stopped it.
- `adi.agents.run.idle` (ADI-MONO-129) is published when a turn ends and leaves the run `waiting`
  rather than `finished` — once per turn it stays that way, not on every poll that still finds it
  there. It carries what the run is waiting on (its pending awaits, in their own words) and the
  opening of what the turn said, so a subscriber can tell a run waiting on its own background job
  from one parked on an await that is never going to fire.
- Launching another agent (`{{cli}} agents run … --wait` aside, which blocks the turn) registers a
  wake for you automatically — see `awaits.md` / the `Await` tool. That wake fires on any of
  **four** events: `adi.agents.run.finished` (it really ended), `adi.agents.run.reported` (it told
  you something on purpose), `adi.agents.question.asked` (it needs a person, and you should relay
  the question rather than answer it yourself), or `adi.agents.run.idle` (a turn ended and left it
  waiting on something of its own). The event name carried in the wake says which.
- **Don't run it through `Bash`'s `background: true`.** `{{cli}} agents run` returns in about a
  second either way — it starts the run and hands back that wake itself — so backgrounding it buys
  nothing and costs a second, pointless wake when the launcher process exits almost immediately.
- The ending is noticed by whoever looks first — the panel's poll, this command, a trigger's child
  — and written down exactly once, so the event does not repeat. A run still being launched — its
  session opened, its engine not yet spawned — reads as running rather than finished for exactly
  that reason: a listing landing in that gap must not mistake "nothing to report yet" for "already
  over" (ADI-MONO-218). One that gives no sign of life there for three minutes, almost always
  because whatever was launching it died first, is recorded honestly as `launch_lost`.
- `unknown` means the run stopped without leaving anything an engine parser could read. That is the
  one case worth opening the log for.

## How many may run at once
Runs are launched from everywhere — a click, a trigger firing, a chat queue draining — and nothing
about a *definition* bounds how many exist. Two numbers do, both in
`~/.adi/mono/sessions/settings.toml`:

```toml
max_concurrent_runs = 3   # the ceiling, across every agent (0 lifts it)

[projects]
bugbounty = 2             # …and at most 2 of those may be this project's (0 = no cap of its own)
```

- The global number counts every live run, across agents and backends. A project's number counts
  the runs of the agents filed **directly** under it — a sub-project's runs weigh on that
  sub-project, which sets its own. A project cap narrows the global one; it never lifts it.
- **Automatic** launches wait: a queued chat turn stays queued, and a trigger's
  `adi-agents run` is refused (HTTP 429) rather than piling on. The refusal says *which* cap is
  full.
- **You** are never blocked, only told: run it anyway with `{{cli}} agents run <name> --force`, or
  the panel's **▶ Run anyway** — the Run button says so once a cap that binds this agent is full.
- Read or set: `{{cli}} agents limit [N] [--project <id>]`, `POST /api/agents/limit`
  (`{"max_concurrent_runs":N,"project":"<id>"?}`), the box in `/agents` (global) or in a project's
  **Agents** panel (that project's).

## Notes
- pty backends keep no run history — their live session *is* the run. Harness backends,
  `process:codex`, and `process:antigravity` produce answerable conversations; `process:claude`
  produces one finished turn.
  Only an answerable backend can ask you anything: a backend with no thread to continue has nowhere
  to deliver an answer into.
